import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { BoundedLruCache } from '../cache/bounded-lru-cache.js';
import { currentPreparedPackageBasis, isPackageCatalogPreparationActive, preparedPackageCatalog, preparedPackageCatalogBasis } from './package-catalog-preparation.js';
import { copyPreparedProfileDefinition, isPreparedProfileDefinition, preparedProfileBasis, prepareFileProfileDefinition, sealPreparedProfileDefinition } from './prepared-profile-definitions.js';
import { addProfileToIndex, clearSharedCanonicalDirectoryCaches, currentPackageCanonicalSignature, invalidateSharedCanonicalDirectory, packageDirectorySignature, readPackageCanonicalFilenames, readProfileFileResult, type IndexedProfile, type PackageProfileIndex } from './sd-loader-package-profile-reader.js';
import { clearFastPackageHeaderCaches, invalidateFastPackageHeaderDirectory, loadFromPersistentIndex, parsePackageName, resolveDedicatedIndexCachePath, saveToPersistentIndexBestEffort, walkPackageSource, type ProfileIndexWriter } from './sd-loader-persistent-index.js';
import { compareVersions } from '../package-resolver/canonical-pinner.js';
import { canonicalVersionMatches, isPartialCanonicalVersion, matchesRequestedFhirVersion, type FhirVersionFamily, type StructureDefinition } from './structure-definition-types.js';
import { logger } from '../logger.js';
import { lookupProfilePackageDirectory, lookupProfilePackageProvenance, recordProfilePackageProvenance } from '../package/canonical-pin-context.js';
import { readStablePackageFile } from '../package/package-profile-patterns.js';
import { sensitiveValueMetadata, validationFailureMetadata } from '../utils/sensitive-logging-metadata.js';

export { compareVersions } from '../package-resolver/canonical-pinner.js';
export {
  parsePackageName,
  scanPackageDirectory,
} from './sd-loader-persistent-index.js';

export interface ScanCacheDirectoryOptions {
  packageVersionPins?: Record<string, string>;
  indexWriter?: ProfileIndexWriter;
}

/**
 * Scan cache directory for available StructureDefinitions
 * Reuses valid indexes; persistence requires an explicit source-bound writer.
 */
export async function scanCacheDirectory(
  sourcePath: string,
  availableProfiles: Set<string>,
  options: ScanCacheDirectoryOptions = {}
): Promise<number> {
  if (options.indexWriter && options.indexWriter.sourcePath !== path.resolve(sourcePath)) {
    throw new Error('Profile index writer is bound to a different source');
  }
  try {
    const startTime = Date.now();
    const startProfileCount = availableProfiles.size;
    const packageVersionPins = options.packageVersionPins ?? {};
    const hasVersionPins = Object.keys(packageVersionPins).length > 0;
    const deduplicateEnabled = process.env.FHIR_DEDUPLICATE_PACKAGES !== 'false';

    // 1. Try to load from persistent index first
    if (!hasVersionPins && !options.indexWriter) {
      const cachedProfiles = await loadFromPersistentIndex(sourcePath, { deduplicatePackages: deduplicateEnabled });
      if (cachedProfiles) {
        // Index is valid - use cached profiles
        for (const url of cachedProfiles) {
          availableProfiles.add(url);
        }
        const elapsed = Date.now() - startTime;
        const profilesAdded = availableProfiles.size - startProfileCount;
        logger.info(`[SDLoader] ⚡ Loaded ${profilesAdded} profiles from persistent index in ${elapsed}ms`);
        return cachedProfiles.size; // Return approximate package count
      }
    } else if (hasVersionPins) {
      logger.info(
        '[SDLoader] Skipping persistent index; package version pins are active',
        sensitiveValueMetadata(sourcePath),
      );
    }

    // 2. Index is invalid or missing - do full scan
    logger.info(`[SDLoader] Performing full package scan (index invalid or missing)...`);

    const walkResult = await walkPackageSource(sourcePath, availableProfiles, {
      packageVersionPins,
      deduplicateEnabled,
      forceRescan: Boolean(options.indexWriter),
    });

    const elapsed = Date.now() - startTime;
    const profilesAdded = availableProfiles.size - startProfileCount;
    logger.info(
      `[SDLoader] ✓ Found ${profilesAdded} profiles from ${walkResult.scannedCount} packages in ${elapsed}ms`,
    );

    // Runtime scans stay read-only by default. Explicit builds may persist via
    // indexWriter, and server hosts may opt into best-effort cache-through
    // persistence via RECORDS_PERSIST_PROFILE_INDEX=true. Pinned scans never
    // replace the general source index.
    if (!hasVersionPins && options.indexWriter) {
      await options.indexWriter.save(
        walkResult.sourceProfiles,
        walkResult.packageDetails,
        { deduplicatePackages: deduplicateEnabled },
      );
    } else if (
      !hasVersionPins
      && (
        process.env.RECORDS_PERSIST_PROFILE_INDEX === 'true'
        || Boolean(resolveDedicatedIndexCachePath('sdloader-profile-index', path.resolve(sourcePath)))
      )
      && (walkResult.sourceProfiles.size > 0 || walkResult.packageDetails.length > 0)
    ) {
      await saveToPersistentIndexBestEffort(
        sourcePath,
        walkResult.sourceProfiles,
        walkResult.packageDetails,
        { deduplicatePackages: deduplicateEnabled },
      );
    }

    return walkResult.scannedCount;

  } catch (error) {
    logger.warn(
      '[SDLoader] Package source scan failed',
      validationFailureMetadata(error),
    );
    if (options.indexWriter) throw error;
    return 0;
  }
}

export interface LocalProfileMatch {
  sd: StructureDefinition;
  packageName: string;
  packageDirectory: string;
  filename: string;
  sha256?: string;
}

interface VerifiedLocalProfileEntry {
  packageName: string;
  packageDirectory: string;
  filename: string;
  filePath: string;
  fileSignature: string;
  indexPath?: string;
  indexSignature?: string;
  sourceDirSignatures: Array<{ dir: string; signature: string | null }>;
  sha256: string;
  sd: StructureDefinition;
}

const MAX_VERIFIED_LOCAL_PROFILES = 1024;

/** Stat-validated cache for local package profiles to avoid warm disk/JSON churn. */
export class VerifiedLocalProfileCache {
  private readonly entries = new BoundedLruCache<string, VerifiedLocalProfileEntry>(MAX_VERIFIED_LOCAL_PROFILES);
  private readonly pending = new Map<string, Promise<LocalProfileMatch | null>>();

  constructor(private readonly onStalePackageDirectory?: (packageDirectory: string) => void) {}

  runSingleFlight(
    key: string,
    loader: () => Promise<LocalProfileMatch | null>,
  ): Promise<LocalProfileMatch | null> {
    const existing = this.pending.get(key);
    if (existing) return existing;
    const promise = loader().finally(() => {
      if (this.pending.get(key) === promise) {
        this.pending.delete(key);
      }
    });
    this.pending.set(key, promise);
    return promise;
  }

  async get(
    key: string,
    onStale?: (packageDirectory: string) => void,
    options?: { copy?: boolean },
  ): Promise<LocalProfileMatch | null> {
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (await safeStatSignature(entry.filePath) !== entry.fileSignature) {
      this.entries.delete(key);
      this.onStalePackageDirectory?.(entry.packageDirectory);
      onStale?.(entry.packageDirectory);
      return null;
    }
    if (entry.indexPath && await safeStatSignature(entry.indexPath) !== entry.indexSignature) {
      this.entries.delete(key);
      this.onStalePackageDirectory?.(entry.packageDirectory);
      onStale?.(entry.packageDirectory);
      return null;
    }
    for (const sourceDir of entry.sourceDirSignatures) {
      if (await safeStatSignature(sourceDir.dir) !== sourceDir.signature) {
        this.entries.delete(key);
        return null;
      }
    }
    const sd = options?.copy === false ? entry.sd : copyPreparedProfileDefinition(entry.sd);
    if (!lookupProfilePackageProvenance(sd)) {
      recordProfilePackageProvenance(sd, entry.packageName, entry.packageDirectory);
    }
    return {
      sd,
      packageName: entry.packageName,
      packageDirectory: entry.packageDirectory,
      filename: entry.filename,
      sha256: entry.sha256,
    };
  }

  async set(
    key: string,
    match: LocalProfileMatch & { sha256: string },
    packageSources: readonly string[],
  ): Promise<StructureDefinition | undefined> {
    const filePath = path.join(match.packageDirectory, match.filename);
    const fileSignature = await safeStatSignature(filePath);
    if (!fileSignature) return undefined;
    const indexPath = path.join(match.packageDirectory, '.index.json');
    const indexSignature = await safeStatSignature(indexPath);
    const sourceDirSignatures = await Promise.all(
      packageSources.map(async dir => ({ dir, signature: await safeStatSignature(dir) })),
    );
    const prepared = prepareCachedProfileDefinition(match.sd, match.packageName, match.packageDirectory);
    this.entries.set(key, {
      packageName: match.packageName,
      packageDirectory: match.packageDirectory,
      filename: match.filename,
      filePath,
      fileSignature,
      ...(indexSignature ? { indexPath, indexSignature } : {}),
      sourceDirSignatures,
      sha256: match.sha256,
      sd: prepared,
    });
    return prepared;
  }

  clear(): void {
    this.pending.clear();
    this.entries.clear();
  }
}

export function needsPreparationBasisRefresh(profile: StructureDefinition): boolean {
  if (!isPackageCatalogPreparationActive()) return false;
  if (!lookupProfilePackageDirectory(profile)) return false;
  const basis = currentPreparedPackageBasis();
  return basis !== undefined && preparedProfileBasis(profile) !== basis;
}

export function buildLocalProfileCacheKey(
  url: string,
  fhirVersion: 'R4' | 'R5' | 'R6',
  selectedCorePackageId: string | undefined,
  packageVersionPins: Record<string, string>,
  packageSources: readonly string[],
): string {
  const sortedPins = Object.entries(packageVersionPins).sort(([left], [right]) => left.localeCompare(right));
  return JSON.stringify([url, fhirVersion, selectedCorePackageId ?? '', sortedPins, packageSources.map(src => path.resolve(src))]);
}

export async function resolveCachedLocalProfile(
  localKey: string,
  verifiedCache: VerifiedLocalProfileCache,
  packageSources: readonly string[],
  search: () => Promise<LocalProfileMatch | null>,
  onStalePackageDirectory?: (packageDirectory: string) => void,
): Promise<StructureDefinition | null> {
  const resolveRawMatch = async (): Promise<LocalProfileMatch | null> => {
    return verifiedCache.runSingleFlight(localKey, async () => {
      const cached = await verifiedCache.get(localKey, onStalePackageDirectory, { copy: false });
      if (cached) return cached;
      const loaded = await search();
      if (loaded?.sha256) {
        const prepared = await verifiedCache.set(localKey, { ...loaded, sha256: loaded.sha256 }, packageSources);
        if (prepared) return { ...loaded, sd: prepared };
      }
      return loaded;
    });
  };

  if (!isPackageCatalogPreparationActive()) {
    const match = await resolveRawMatch();
    if (!match) return null;
    if (!isPreparedProfileDefinition(match.sd)) return match.sd;
    const copy = copyPreparedProfileDefinition(match.sd);
    if (!lookupProfilePackageProvenance(copy)) {
      recordProfilePackageProvenance(copy, match.packageName, match.packageDirectory);
    }
    return copy;
  }

  const prepKey = `local-cache:${localKey}`;
  let resolvedMatch: LocalProfileMatch | null = null;
  const entry = await preparedPackageCatalog(
    prepKey,
    async () => {
      resolvedMatch = await resolveRawMatch();
      if (!resolvedMatch?.sha256) return resolvedMatch;
      return {
        ...resolvedMatch,
        sd: prepareCachedProfileDefinition(
          resolvedMatch.sd,
          resolvedMatch.packageName,
          resolvedMatch.packageDirectory,
        ),
      };
    },
    {
      admit: value => Boolean(value?.sha256),
      fingerprint: value => value?.sha256,
      verifyFingerprint: async () => {
        if (!resolvedMatch) return undefined;
        const current = await readStablePackageFile(resolvedMatch.packageDirectory, resolvedMatch.filename, 32 * 1024 * 1024);
        return current.status === 'read' ? createHash('sha256').update(current.bytes).digest('hex') : undefined;
      },
    },
  );
  if (!entry) return null;
  const copy = copyPreparedProfileDefinition(entry.sd, preparedPackageCatalogBasis(prepKey, entry));
  if (!lookupProfilePackageProvenance(copy)) {
    recordProfilePackageProvenance(copy, entry.packageName, entry.packageDirectory);
  }
  return copy;
}

function prepareCachedProfileDefinition(
  sd: StructureDefinition,
  packageName: string,
  packageDirectory: string,
): StructureDefinition {
  if (isPreparedProfileDefinition(sd)) {
    const origin = lookupProfilePackageProvenance(sd);
    if (
      Object.isFrozen(sd)
      && origin
      && lookupProfilePackageDirectory(sd) === packageDirectory
      && `${origin.name}#${origin.version}` === packageName
    ) {
      return sealPreparedProfileDefinition(sd);
    }
    const copy = copyPreparedProfileDefinition(sd);
    recordProfilePackageProvenance(copy, packageName, packageDirectory);
    return sealPreparedProfileDefinition(copy);
  }
  const cloned = structuredClone(sd);
  recordProfilePackageProvenance(cloned, packageName, packageDirectory);
  return prepareFileProfileDefinition(cloned);
}

async function safeStatSignature(targetPath: string): Promise<string | null> {
  try {
    const stats = await fs.stat(targetPath, { bigint: true });
    return `${stats.dev}:${stats.ino}:${stats.mtimeNs}:${stats.ctimeNs}:${stats.size}`;
  } catch {
    return null;
  }
}

export type { IndexedProfile, PackageProfileIndex } from './sd-loader-package-profile-reader.js';

type CachedPackageProfileIndex = {
  signature: string;
  promise: Promise<PackageProfileIndex>;
};

const MAX_PACKAGE_PROFILE_INDEX_ENTRIES = 1024;
const PROFILE_INDEX_BUILD_CONCURRENCY = 16;

const sharedVerifiedLocalProfiles = new VerifiedLocalProfileCache(packageDirectory => {
  invalidateSharedCanonicalDirectory(packageDirectory);
  invalidateFastPackageHeaderDirectory(packageDirectory);
});

export function clearSharedPackageProfileIndexCaches(): void {
  clearSharedCanonicalDirectoryCaches();
  clearFastPackageHeaderCaches();
  sharedVerifiedLocalProfiles.clear();
}

export class PackageProfileIndexCache {
  private readonly profileIndexes = new BoundedLruCache<string, CachedPackageProfileIndex>(
    MAX_PACKAGE_PROFILE_INDEX_ENTRIES,
  );
  readonly verifiedLocalProfiles = sharedVerifiedLocalProfiles;

  async mayContainCanonical(packagePath: string, targetUrl: string): Promise<boolean> {
    return (await this.canonicalFilenames(packagePath))?.has(targetUrl) ?? true;
  }

  /**
   * The profiles a package declares for one canonical, read from the files the
   * package index names. Building the whole package index instead reads every
   * JSON file in it — 4 583 files and 37 MB for `hl7.fhir.r4.core`, to return
   * one profile — while the 1.2 MB index beside them already carries the URL,
   * version and filename of all 658 StructureDefinitions.
   *
   * Returns null when the package ships no usable index or the index names no
   * file for this canonical, so the caller falls back to the full build and a
   * profile that the index happens to omit is still found.
   */
  async loadProfilesForCanonical(
    packagePath: string,
    packageName: string,
    targetUrl: string,
  ): Promise<PackageProfileIndex | null> {
    const filenames = (await this.canonicalFilenames(packagePath))?.get(targetUrl);
    if (!filenames || filenames.length === 0) return null;

    const index: PackageProfileIndex = { byUrl: new Map(), byVersionedUrl: new Map() };
    for (const filename of filenames) {
      const result = await readProfileFileResult(packagePath, filename);
      if (result.status === 'read') addProfileToIndex(index, result.profile, packageName, filename, result.sha256);
    }
    return index.byUrl.size === 0 ? null : index;
  }

  private async canonicalFilenames(packagePath: string): Promise<Map<string, string[]> | null> {
    const resolved = path.resolve(packagePath);
    const entry = await preparedPackageCatalog(
      `index:${resolved}`,
      () => readPackageCanonicalFilenames(packagePath),
      {
        fingerprint: value => value?.signature,
        verifyFingerprint: () => currentPackageCanonicalSignature(packagePath),
      },
    );
    return entry?.urls ?? null;
  }

  async loadProfileIndex(
    packagePath: string,
    packageName: string,
    preferredResourceType: string,
  ): Promise<PackageProfileIndex> {
    const signature = await packageDirectorySignature(packagePath);
    const existing = this.profileIndexes.get(packagePath);
    if (existing?.signature === signature) return existing.promise;

    const entry: CachedPackageProfileIndex = {
      signature,
      promise: buildPackageProfileIndex(packagePath, packageName, preferredResourceType),
    };
    this.profileIndexes.set(packagePath, entry);

    try {
      return await entry.promise;
    } catch (error) {
      if (this.profileIndexes.get(packagePath) === entry) {
        this.profileIndexes.delete(packagePath);
      }
      throw error;
    }
  }

  invalidateDirectory(packageDirectory: string): void {
    this.profileIndexes.delete(packageDirectory);
    invalidateSharedCanonicalDirectory(packageDirectory);
    invalidateFastPackageHeaderDirectory(packageDirectory);
  }

  clear(): void {
    this.profileIndexes.clear();
  }
}

/**
 * Use the standard FHIR package index as a cheap negative lookup. A missing,
 * oversized, or malformed index is treated as unknown so third-party package
 * layouts still fall back to the complete filesystem scan.
 */
export async function packageIndexMayContainCanonical(
  packagePath: string,
  targetUrl: string,
  indexCache: PackageProfileIndexCache = new PackageProfileIndexCache(),
): Promise<boolean> {
  return indexCache.mayContainCanonical(packagePath, targetUrl);
}

/**
 * The profiles one package declares for a canonical, read from the files its
 * index names, or null when there is no usable index for it.
 */
export async function loadProfilesForCanonical(
  packagePath: string,
  packageName: string,
  targetUrl: string,
  indexCache: PackageProfileIndexCache = new PackageProfileIndexCache(),
): Promise<PackageProfileIndex | null> {
  return indexCache.loadProfilesForCanonical(packagePath, packageName, targetUrl);
}


export async function loadPackageProfileIndex(
  packagePath: string,
  packageName: string,
  preferredResourceType: string,
  indexCache: PackageProfileIndexCache = new PackageProfileIndexCache(),
): Promise<PackageProfileIndex> {
  return indexCache.loadProfileIndex(packagePath, packageName, preferredResourceType);
}

export function selectExactProfile(
  index: PackageProfileIndex,
  targetUrl: string,
  targetVersion: string | undefined,
  fhirVersion: FhirVersionFamily,
  packageVersionPins: Readonly<Record<string, string>> = {},
): IndexedProfile | null {
  if (targetVersion) {
    const exact = index.byVersionedUrl.get(`${targetUrl}|${targetVersion}`);
    if (exact && !isPartialCanonicalVersion(targetVersion, fhirVersion) && matchesRequestedFhirVersion(exact.sd, fhirVersion)) return exact;

    let best: IndexedProfile | null = null;
    for (const candidate of index.byUrl.get(targetUrl) ?? []) {
      if (!matchesRequestedFhirVersion(candidate.sd, fhirVersion)) continue;
      if (!canonicalVersionMatches(candidate.sd.version, targetVersion, fhirVersion)) continue;
      best = selectBetterUnversionedProfile(best, candidate);
    }
    return best;
  }

  return selectUnversionedCandidate(index, targetUrl, fhirVersion, packageVersionPins);
}

/**
 * Picks between two candidates that the per-package selectors already found
 * acceptable, so it needs no canonical, FHIR version or pin: those decided
 * acceptability, this decides precedence.
 */
export function selectBetterUnversionedProfile<T extends { sd: { version?: string } }>(
  current: T | null,
  candidate: T,
): T | null {
  if (!current) return candidate;

  // Release beats pre-release regardless of the numbers: 1.0.0-ballot sorts
  // above 0.9.0 but is still the draft of a canonical that has a published
  // answer. Only within one maturity does the version decide.
  const candidateIsPreRelease = isPreReleaseVersion(candidate.sd.version);
  const currentIsPreRelease = isPreReleaseVersion(current.sd.version);
  if (candidateIsPreRelease !== currentIsPreRelease) {
    return candidateIsPreRelease ? current : candidate;
  }

  const candidateVersion = candidate.sd.version || '0.0.0';
  const currentVersion = current.sd.version || '0.0.0';
  return compareVersions(candidateVersion, currentVersion) > 0 ? candidate : current;
}

export function selectUnversionedCandidate(
  index: PackageProfileIndex,
  targetUrl: string,
  fhirVersion: FhirVersionFamily,
  packageVersionPins: Readonly<Record<string, string>> = {},
): IndexedProfile | null {
  let preferred: IndexedProfile | null = null;
  let preRelease: IndexedProfile | null = null;
  for (const candidate of index.byUrl.get(targetUrl) ?? []) {
    if (!matchesRequestedFhirVersion(candidate.sd, fhirVersion)) continue;
    if (isPreReleaseVersion(candidate.sd.version)
      && !allowsUnversionedPreRelease(targetUrl, candidate, fhirVersion, packageVersionPins)) {
      preRelease = selectBetterUnversionedProfile(preRelease, candidate);
    } else {
      preferred = selectBetterUnversionedProfile(preferred, candidate);
    }
  }
  return preferred ?? preRelease;
}

async function buildPackageProfileIndex(
  packagePath: string,
  packageName: string,
  preferredResourceType: string,
): Promise<PackageProfileIndex> {
  const index: PackageProfileIndex = {
    byUrl: new Map(),
    byVersionedUrl: new Map(),
  };
  const preferredFile = `StructureDefinition-${preferredResourceType}.json`;
  const jsonFiles = (await fs.readdir(packagePath))
    .filter(file => file.endsWith('.json') && !file.startsWith('.') && file !== 'package.json')
    .sort((left, right) => {
      if (left === preferredFile) return -1;
      if (right === preferredFile) return 1;
      return left.localeCompare(right);
    });

  for (let offset = 0; offset < jsonFiles.length; offset += PROFILE_INDEX_BUILD_CONCURRENCY) {
    const chunk = jsonFiles.slice(offset, offset + PROFILE_INDEX_BUILD_CONCURRENCY);
    const reads = await Promise.all(
      chunk.map(async file => ({ file, result: await readProfileFileResult(packagePath, file) })),
    );
    for (const { file, result } of reads) {
      if (result.status === 'read') addProfileToIndex(index, result.profile, packageName, file, result.sha256);
    }
  }
  return index;
}

function isPreReleaseVersion(version: string | undefined): boolean {
  return typeof version === 'string' && version.includes('-');
}

/**
 * Whether a pre-release may be taken *ahead of* a released profile. It is not
 * what decides a ballot IG's fate: when the cache holds no released version of
 * a canonical, the selectors fall back to the pre-release anyway. Refusing it
 * there would not reach a safer profile — there is none — it would validate
 * against the base resource and report the profile as unresolvable while it
 * sits in the package the reader installed on purpose.
 */
function allowsUnversionedPreRelease(
  targetUrl: string,
  candidate: IndexedProfile,
  fhirVersion?: FhirVersionFamily,
  packageVersionPins: Readonly<Record<string, string>> = {},
): boolean {
  const sourcePackage = parsePackageName(candidate.sourceName.split('/')[0]);
  // An explicit package pin selects that release even when its SD version differs.
  if (sourcePackage && packageVersionPins[sourcePackage.baseName] === sourcePackage.version) return true;
  return fhirVersion === 'R6'
    && /^https?:\/\/hl7\.org\/fhir\/StructureDefinition\//.test(targetUrl)
    && candidate.sourceName.toLowerCase().startsWith('hl7.fhir.r6.core#');
}
