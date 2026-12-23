import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { BoundedLruCache } from '../cache/bounded-lru-cache.js';
import { isPackageCatalogPreparationActive, preparedPackageCatalog, preparedPackageCatalogBasis } from './package-catalog-preparation.js';
import { copyPreparedProfileDefinition, prepareFileProfileDefinition } from './prepared-profile-definitions.js';
import { bindPreparedProfileRules } from './prepared-profile-rules.js';
import { clearPersistedDirectoryCanonicalsCacheForTesting, invalidatePersistedDirectoryCanonicals, readPersistedDirectoryCanonicals, recordPersistedDirectoryCanonicals } from './sd-loader-bundled-path.js';
import type { StructureDefinition } from './structure-definition-types.js';
import { logger } from '../logger.js';
import { compareVersions } from '../package-resolver/canonical-pinner.js';
import { reportUnreadablePackageResource, reportUnreadablePackageStore } from '../package/canonical-pin-store.js';
import { packageTargetMetadata } from '../package/package-artifact-policy.js';
import { readStablePackageFile } from '../package/package-profile-patterns.js';
import { readPreparedProfileMetadata } from '../package/prepared-profile-artifact.js';

export type IndexedProfile = {
  sd: StructureDefinition;
  sourceName: string;
  sha256?: string;
};

export type PackageProfileIndex = {
  byUrl: Map<string, IndexedProfile[]>;
  byVersionedUrl: Map<string, IndexedProfile>;
};

/**
 * Reading a package's profiles.
 *
 * The standard `.index.json` carries the URL, version and filename of every
 * resource a package ships, so a lookup can open the one profile it wants
 * instead of parsing the package. Both the targeted read and the full build
 * share the file reader here, so the diagnostics for a broken profile file
 * cannot drift between them.
 */

export async function loadCanonicalUrlsFromPackageIndex(indexPath: string): Promise<Map<string, string[]> | null> {
  try {
    const result = await readStablePackageFile(path.dirname(indexPath), path.basename(indexPath), 8 * 1024 * 1024);
    if (result.status !== 'read') return null;
    const parsed = JSON.parse(result.bytes.toString('utf8')) as { files?: unknown };
    if (!Array.isArray(parsed.files)) return null;

    const urls = new Map<string, string[]>();
    for (const entry of parsed.files) {
      if (!entry || typeof entry !== 'object') continue;
      const resource = entry as { resourceType?: unknown; url?: unknown; filename?: unknown };
      if (resource.resourceType !== 'StructureDefinition' || typeof resource.url !== 'string') continue;
      const filename = typeof resource.filename === 'string' ? resource.filename : null;
      // An index may carry `url|version`; the bare form is what callers ask
      // for, and keeping both can only widen the "may contain" answer.
      for (const key of canonicalKeys(resource.url)) {
        const filenames = urls.get(key);
        if (filenames) { if (filename) filenames.push(filename); continue; }
        urls.set(key, filename ? [filename] : []);
      }
    }
    return urls;
  } catch {
    return null;
  }
}

export function canonicalKeys(url: string): string[] {
  const separator = url.indexOf('|');
  return separator < 0 ? [url] : [url, url.slice(0, separator)];
}

export type ProfileFileResult =
  | { status: 'read'; profile: StructureDefinition; sha256: string }
  | { status: 'not-profile' }
  | { status: 'unavailable'; cause: 'unsafe-file' | 'resource-unreadable' | 'resource-too-large' | 'identity-mismatch' | 'source-changed' };

export interface ProfileFileIdentity { resourceType: 'StructureDefinition'; url: string; version?: string; fhirVersion?: unknown }
type ParsedIdentityResult = Exclude<ProfileFileResult, { status: 'read' }>
  | { status: 'read'; profile: ProfileFileIdentity; sha256: string };
type ProfileIdentityResult = Exclude<ParsedIdentityResult, { status: 'read' | 'not-profile' }>
  | { status: 'read'; profile: ProfileFileIdentity; sha256: string; signature: string }
  | { status: 'not-profile'; signature: string };
const parsedIdentities = new BoundedLruCache<string, ParsedIdentityResult>(16_384);
export function clearPackageProfileIdentityCache(): void { parsedIdentities.clear(); }

/** Memoize syntax projection by actual bytes, never the availability or ownership of a file. */
export async function readProfileFileIdentityResult(packagePath: string, filename: string, expectedBoundary?: string): Promise<ParsedIdentityResult> {
  const result = await readProfileFileIdentityWithSignature(packagePath, filename, expectedBoundary);
  if (result.status === 'read') return { status: 'read', sha256: result.sha256, profile: result.profile };
  if (result.status === 'not-profile') return { status: 'not-profile' };
  return result;
}

/** A catalog retains the verified file identity as well as its parsed profile identity. */
export async function readProfileFileIdentityWithSignature(packagePath: string, filename: string, expectedBoundary?: string): Promise<ProfileIdentityResult> {
  try {
    const result = await readStablePackageFile(packagePath, filename, 32 * 1024 * 1024, expectedBoundary);
    if (result.status === 'absent') return { status: 'unavailable', cause: 'resource-unreadable' };
    if (result.status !== 'read') return result;
    const sha256 = createHash('sha256').update(result.bytes).digest('hex');
    let identity = parsedIdentities.get(sha256);
    if (!identity) {
      const prepared = await readPreparedProfileMetadata(packagePath, filename, sha256);
      const parsed = prepared ? { status: 'read' as const, sha256, profile: prepared.identity } : parseProfileBytes(result.bytes, sha256);
      if (parsed.status === 'read') {
        const { resourceType, url, version, fhirVersion } = parsed.profile;
        identity = { status: 'read', sha256, profile: { resourceType, url,
          ...(version !== undefined ? { version } : {}), ...(fhirVersion !== undefined ? { fhirVersion } : {}) } };
      } else identity = parsed;
      // Bound attacker-controlled metadata as well as the number of retained hashes.
      if (identity.status !== 'unavailable' && Buffer.byteLength(JSON.stringify(identity)) <= 2_048) parsedIdentities.set(sha256, identity);
    }
    return identity.status === 'read' ? { ...identity, signature: result.signature, profile: { ...identity.profile } }
      : identity.status === 'not-profile' ? { ...identity, signature: result.signature } : { ...identity };
  } catch (error: unknown) {
    reportUnreadablePackageResource('SDLoader', path.join(packagePath, filename), error);
    return { status: 'unavailable', cause: 'resource-unreadable' };
  }
}

export async function readProfileFileResult(packagePath: string, filename: string, expectedBoundary?: string): Promise<ProfileFileResult> {
  const read = () => readUncachedProfileFileResult(packagePath, filename, expectedBoundary);
  if (!isPackageCatalogPreparationActive()) return read();
  const key = `profile:${JSON.stringify([path.resolve(packagePath), filename, expectedBoundary])}`;
  const value = await preparedPackageCatalog(key,
    async () => {
      const value = await read();
      return value.status === 'read' && isPackageCatalogPreparationActive()
        ? { ...value, profile: prepareFileProfileDefinition(value.profile) } : value;
    }, {
      admit: value => value.status === 'read',
      fingerprint: value => value.status === 'read' ? value.sha256 : undefined,
      verifyFingerprint: async () => {
        const current = await readStablePackageFile(packagePath, filename, 32 * 1024 * 1024, expectedBoundary);
        return current.status === 'read' ? createHash('sha256').update(current.bytes).digest('hex') : undefined;
      },
    });
  return value.status === 'read'
    ? { ...value, profile: copyPreparedProfileDefinition(value.profile, preparedPackageCatalogBasis(key, value)) }
    : value;
}

async function readUncachedProfileFileResult(packagePath: string, filename: string, expectedBoundary?: string): Promise<ProfileFileResult> {
  try {
    const result = await readStablePackageFile(packagePath, filename, 32 * 1024 * 1024, expectedBoundary);
    if (result.status === 'absent') return { status: 'unavailable', cause: 'resource-unreadable' };
    if (result.status !== 'read') return result;
    const parsed = parseProfileBytes(result.bytes);
    if (parsed.status === 'read' && isPackageCatalogPreparationActive()) {
      const prepared = await readPreparedProfileMetadata(packagePath, filename, parsed.sha256);
      if (prepared) {
        parsed.profile = prepareFileProfileDefinition(parsed.profile);
        bindPreparedProfileRules(parsed.profile, prepared.rules);
      }
    }
    return parsed;
  } catch (error: unknown) {
    reportUnreadablePackageResource('SDLoader', path.join(packagePath, filename), error);
    return { status: 'unavailable', cause: 'resource-unreadable' };
  }
}

function parseProfileBytes(bytes: Buffer, sha256?: string): ProfileFileResult {
  const profile = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')) as StructureDefinition;
  if (typeof profile?.resourceType !== 'string') return { status: 'unavailable', cause: 'identity-mismatch' };
  if (profile.resourceType !== 'StructureDefinition') return { status: 'not-profile' };
  if ((profile.version !== undefined && typeof profile.version !== 'string')
    || (profile.fhirVersion !== undefined && typeof profile.fhirVersion !== 'string')) {
    return { status: 'unavailable', cause: 'identity-mismatch' };
  }
  return typeof profile.url === 'string' ? { status: 'read', profile,
    sha256: sha256 ?? createHash('sha256').update(bytes).digest('hex') } : { status: 'unavailable', cause: 'identity-mismatch' };
}

export async function readProfileFile(packagePath: string, filename: string): Promise<StructureDefinition | null> {
  const result = await readProfileFileResult(packagePath, filename);
  return result.status === 'read' ? result.profile : null;
}

export function addProfileToIndex(
  index: PackageProfileIndex,
  profile: StructureDefinition,
  packageName: string,
  filename: string,
  sha256?: string,
): void {
  const indexed: IndexedProfile = { sd: profile, sourceName: `${packageName}/${filename}`, ...(sha256 ? { sha256 } : {}) };
  const candidates = index.byUrl.get(profile.url) ?? [];
  candidates.push(indexed);
  index.byUrl.set(profile.url, candidates);
  if (typeof profile.version === 'string' && profile.version.length > 0) {
    index.byVersionedUrl.set(`${profile.url}|${profile.version}`, indexed);
  }
}

export interface InstalledPackageVersion {
  name: string;
  version: string;
}

export interface PackageSelectionResult {
  packagesToScan: string[];
  skippedPackages: string[];
}

interface PackageSelectionInput {
  sourcePath: string;
  packageVersions: Map<string, InstalledPackageVersion[]>;
  packageVersionPins: Record<string, string>;
  deduplicateEnabled: boolean;
}

async function hasPackageContent(packageDir: string): Promise<boolean> {
  try {
    const files = await fs.readdir(packageDir, { withFileTypes: true });
    return files.some(file => file.isFile() && file.name.endsWith('.json'));
  } catch (error) {
    // Answering "no content" for a directory that could not be read drops the
    // package from the scan entirely, so an installed IG stops resolving and
    // nothing says why.
    reportUnreadablePackageStore('SDLoader', packageDir, error);
    return false;
  }
}

export async function selectPackageVersions({
  sourcePath,
  packageVersions,
  packageVersionPins,
  deduplicateEnabled,
}: PackageSelectionInput): Promise<PackageSelectionResult> {
  const packagesToScan: string[] = [];
  const skippedPackages: string[] = [];

  for (const [baseName, installedVersions] of packageVersions.entries()) {
    const versions = [...installedVersions].sort((left, right) => {
      const byVersion = compareVersions(right.version, left.version);
      return byVersion !== 0 ? byVersion : left.name.localeCompare(right.name);
    });
    const pinnedVersion = Object.hasOwn(packageVersionPins, baseName)
      ? packageVersionPins[baseName]
      : undefined;

    if (pinnedVersion) {
      const selected = versions.find(version => version.version === pinnedVersion) ?? null;
      if (!selected) {
        skippedPackages.push(...versions.map(version => version.name));
        logger.warn('[SDLoader] Pinned package is not installed; skipping local unpinned versions', {
          skippedVersionCount: versions.length,
          ...packageTargetMetadata(`${baseName}#${pinnedVersion}`),
        });
        continue;
      }

      const packageDir = path.join(sourcePath, selected.name, 'package');
      if (!(await hasPackageContent(packageDir))) {
        skippedPackages.push(...versions.map(version => version.name));
        logger.warn(
          '[SDLoader] Pinned package has no package content; skipping local versions',
          packageTargetMetadata(selected.name),
        );
        continue;
      }

      packagesToScan.push(selected.name);
      skippedPackages.push(...versions
        .filter(version => version.name !== selected.name)
        .map(version => version.name));
      logger.debug('[SDLoader] Using pinned package', {
        skippedVersionCount: versions.length - 1,
        ...packageTargetMetadata(selected.name),
      });
      continue;
    }

    if (!deduplicateEnabled || versions.length === 1) {
      packagesToScan.push(...versions.map(version => version.name));
      continue;
    }

    let selected: InstalledPackageVersion | null = null;
    const emptyVersions: string[] = [];
    for (const version of versions) {
      const packageDir = path.join(sourcePath, version.name, 'package');
      if (await hasPackageContent(packageDir)) {
        selected = version;
        break;
      }
      emptyVersions.push(version.name);
      logger.warn(
        '[SDLoader] Package has empty package directory; trying older version',
        packageTargetMetadata(version.name),
      );
    }

    if (!selected) {
      packagesToScan.push(versions[0].name);
      logger.warn('[SDLoader] All package versions have empty package directories', {
        versionCount: versions.length,
        ...packageTargetMetadata(baseName),
      });
      continue;
    }

    packagesToScan.push(selected.name);
    const selectedName = selected.name;
    skippedPackages.push(...versions
      .filter(version => version.name !== selectedName)
      .map(version => version.name));
    if (emptyVersions.length > 0) {
      logger.warn('[SDLoader] Deduplicated package with empty versions', {
        emptyVersionCount: emptyVersions.length,
        ...packageTargetMetadata(selected.name),
      });
    } else {
      logger.debug('[SDLoader] Deduplicated package versions', {
        skippedVersionCount: versions.length - 1,
        ...packageTargetMetadata(selected.name),
      });
    }
  }

  return { packagesToScan, skippedPackages };
}

const DIRECTORY_SCAN_CONCURRENCY = 32;
const MAX_SHARED_CANONICAL_INDEX_ENTRIES = 2048;
const MAX_PACKAGE_INDEX_BYTES = 8 * 1024 * 1024;

type CachedCanonicalMap = {
  signature: string;
  promise: Promise<Map<string, string[]> | null>;
};

const sharedCanonicalIndexes = new BoundedLruCache<string, CachedCanonicalMap>(
  MAX_SHARED_CANONICAL_INDEX_ENTRIES,
);
const sharedDirectoryCanonicalIndexes = new BoundedLruCache<string, CachedCanonicalMap>(
  MAX_SHARED_CANONICAL_INDEX_ENTRIES,
);

export function clearSharedCanonicalDirectoryCaches(): void {
  sharedCanonicalIndexes.clear();
  sharedDirectoryCanonicalIndexes.clear();
  clearPersistedDirectoryCanonicalsCacheForTesting();
}

export function invalidateSharedCanonicalDirectory(packageDirectory: string): void {
  sharedCanonicalIndexes.delete(path.join(packageDirectory, '.index.json'));
  sharedDirectoryCanonicalIndexes.delete(path.resolve(packageDirectory));
  void invalidatePersistedDirectoryCanonicals(packageDirectory);
}

export async function packageDirectorySignature(packagePath: string): Promise<string> {
  const stats = await fs.stat(packagePath, { bigint: true });
  return `${stats.dev}:${stats.ino}:${stats.mtimeNs}:${stats.ctimeNs}:${stats.size}`;
}

async function readValidIndexUrls(
  packagePath: string,
): Promise<{ signature: string; urls: Map<string, string[]> } | null> {
  const indexPath = path.join(packagePath, '.index.json');
  try {
    const stats = await fs.stat(indexPath, { bigint: true });
    if (!stats.isFile() || stats.size > BigInt(MAX_PACKAGE_INDEX_BYTES)) return null;
    const signature = `${stats.dev}:${stats.ino}:${stats.mtimeNs}:${stats.ctimeNs}:${stats.size}`;
    let cached = sharedCanonicalIndexes.get(indexPath);
    if (cached?.signature !== signature) {
      cached = { signature, promise: loadCanonicalUrlsFromPackageIndex(indexPath) };
      sharedCanonicalIndexes.set(indexPath, cached);
    }
    const urls = await cached.promise;
    return urls ? { signature: `index:${signature}`, urls } : null;
  } catch {
    return null;
  }
}

export async function currentPackageCanonicalSignature(packagePath: string): Promise<string | undefined> {
  const indexEntry = await readValidIndexUrls(packagePath);
  if (indexEntry) return indexEntry.signature;
  try {
    return `dir:${await packageDirectorySignature(packagePath)}`;
  } catch {
    return undefined;
  }
}

export async function scanUnindexedDirectoryCanonicals(
  packagePath: string,
  forceRescan = false,
): Promise<{ dirSignature: string; urls: Map<string, string[]> } | null> {
  let dirSignature: string;
  try {
    dirSignature = await packageDirectorySignature(packagePath);
  } catch {
    return null;
  }
  const resolved = path.resolve(packagePath);
  let cached = forceRescan ? undefined : sharedDirectoryCanonicalIndexes.get(resolved);
  if (cached?.signature !== dirSignature) {
    const entry: CachedCanonicalMap = {
      signature: dirSignature,
      promise: (async () => {
        const persisted = forceRescan ? null : await readPersistedDirectoryCanonicals(resolved, dirSignature);
        if (persisted) return persisted;
        const scanned = await loadCanonicalUrlsFromPackageDirectory(packagePath);
        void recordPersistedDirectoryCanonicals(resolved, dirSignature, scanned);
        return scanned;
      })().catch(error => {
        if (sharedDirectoryCanonicalIndexes.get(resolved) === entry) {
          sharedDirectoryCanonicalIndexes.delete(resolved);
        }
        throw error;
      }),
    };
    sharedDirectoryCanonicalIndexes.set(resolved, entry);
    cached = entry;
  }
  const urls = await cached.promise;
  return urls ? { dirSignature, urls } : null;
}

/**
 * Load canonical-to-filenames map from `.index.json`, or fall back to a
 * stat-validated scan of the directory via compact identity reads.
 */
export async function readPackageCanonicalFilenames(
  packagePath: string,
): Promise<{ signature: string; urls: Map<string, string[]> } | null> {
  const indexEntry = await readValidIndexUrls(packagePath);
  if (indexEntry) return indexEntry;

  const unindexed = await scanUnindexedDirectoryCanonicals(packagePath);
  return unindexed ? { signature: `dir:${unindexed.dirSignature}`, urls: unindexed.urls } : null;
}

/**
 * Scan an unindexed package folder for declared StructureDefinition canonicals.
 * Reads compact identities in bounded parallel chunks so missing `.index.json`
 * packages participate in `mayContainCanonical` / `loadProfilesForCanonical`
 * without retaining full StructureDefinitions or thrashing `preparedPackageCatalog`.
 */
export async function loadCanonicalUrlsFromPackageDirectory(
  packagePath: string,
): Promise<Map<string, string[]>> {
  const files = (await fs.readdir(packagePath))
    .filter(file => file.endsWith('.json') && !file.startsWith('.') && file !== 'package.json')
    .sort();
  const urls = new Map<string, string[]>();
  for (let offset = 0; offset < files.length; offset += DIRECTORY_SCAN_CONCURRENCY) {
    const chunk = files.slice(offset, offset + DIRECTORY_SCAN_CONCURRENCY);
    const results = await Promise.all(
      chunk.map(async filename => ({
        filename,
        result: await readProfileFileIdentityResult(packagePath, filename),
      })),
    );
    for (const { filename, result } of results) {
      if (result.status !== 'read') continue;
      const keys = new Set(canonicalKeys(result.profile.url));
      if (typeof result.profile.version === 'string' && result.profile.version.length > 0) {
        keys.add(`${result.profile.url.split('|')[0]}|${result.profile.version}`);
      }
      for (const key of keys) {
        const filenames = urls.get(key);
        if (filenames) {
          filenames.push(filename);
        } else {
          urls.set(key, [filename]);
        }
      }
    }
  }
  return urls;
}
