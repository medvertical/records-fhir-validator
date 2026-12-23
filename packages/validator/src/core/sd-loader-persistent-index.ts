import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { readProfileFileResult, scanUnindexedDirectoryCanonicals, selectPackageVersions } from './sd-loader-package-profile-reader.js';
import type { StructureDefinition } from './structure-definition-types.js';
import { logger } from '../logger.js';
import { packageErrorMetadata, packageTargetMetadata } from '../package/package-artifact-policy.js';
import { readStablePackageFile, SD_LOADER_INDEX_FILENAME } from '../package/package-profile-patterns.js';
import { sensitiveValueMetadata, validationFailureMetadata } from '../utils/sensitive-logging-metadata.js';

export const PERSISTENT_INDEX_VERSION = 8; // Bumped: v8 keeps canonicals of every older release discoverable
const MAX_INDEX_BYTES = 64 * 1024 * 1024;
const MAX_INDEX_PROFILES = 1_000_000;
const MANIFEST_READ_CONCURRENCY = 16;

interface PackageIndexEntry {
    name: string;
    profileCount: number;
    /** SHA-256 of package/package.json. */
    manifestHash: string | null;
}

interface SourcePackageIndexEntry {
    name: string;
    /** SHA-256 of package/package.json. */
    manifestHash: string | null;
}

interface ProfileIndex {
    version: number;
    generatedAt: number;
    options?: {
        deduplicatePackages?: boolean;
    };
    /** Packages whose StructureDefinitions were included in profileUrls. */
    packages: PackageIndexEntry[];
    /** All package directories observed under the source path, including deduped/skipped versions. */
    sourcePackages: SourcePackageIndexEntry[];
    profileUrls: string[];
}

export interface PersistentIndexOptions {
    deduplicatePackages?: boolean;
}

export interface ProfileIndexWriter {
    readonly sourcePath: string;
    save(
        profileUrls: Set<string>,
        packageDetails: Array<{ name: string; profileCount: number }>,
        options: PersistentIndexOptions,
    ): Promise<void>;
}

/** A lexical source binding, not a filesystem permission or symlink guarantee. */
export function createProfileIndexWriter(sourcePath: string): ProfileIndexWriter {
    const boundSourcePath = path.resolve(sourcePath);
    return Object.freeze({
        sourcePath: boundSourcePath,
        save: (profiles: Set<string>, packages: Array<{ name: string; profileCount: number }>, options: PersistentIndexOptions) =>
            saveToPersistentIndex(boundSourcePath, profiles, packages, options),
    });
}

/**
 * Get the path to the index file for a given source directory
 */
function getIndexPath(sourcePath: string): string {
    // Store index in the source directory itself
    return path.join(sourcePath, SD_LOADER_INDEX_FILENAME);
}

/**
 * Get stable identities for all package directories.
 *
 * FHIR packages are immutable and versioned by their package manifest. A
 * missing manifest is retained as a null identity so that the index is never
 * trusted for malformed or incomplete package directories.
 */
async function getPackageManifestHashes(sourcePath: string): Promise<Map<string, string | null>> {
    const manifestHashes = new Map<string, string | null>();

    try {
        const entries = (await fs.readdir(sourcePath, { withFileTypes: true }))
            .filter(entry => (entry.isDirectory() || entry.isSymbolicLink()) && entry.name !== 'node_modules');
        for (let offset = 0; offset < entries.length; offset += MANIFEST_READ_CONCURRENCY) {
            const batch = entries.slice(offset, offset + MANIFEST_READ_CONCURRENCY);
            const hashes = await Promise.all(batch.map(({ name }) => readManifestHash(sourcePath, name)));
            for (const [index, entry] of batch.entries()) {
                const hash = hashes[index];
                if (hash !== undefined) {
                    manifestHashes.set(entry.name, hash);
                }
            }
        }
    } catch (error: unknown) {
        logger.debug('[SDLoaderIndex] Could not read package source', packageErrorMetadata(error));
    }

    return manifestHashes;
}

async function readManifestHash(sourcePath: string, name: string): Promise<string | null | undefined> {
    const packageDir = path.join(sourcePath, name, 'package');
    try {
        const manifest = await fs.readFile(path.join(packageDir, 'package.json'));
        return createHash('sha256').update(manifest).digest('hex');
    } catch {
        // Only directories with a `package/` subdir are scanned by walkPackageSource;
        // omit nested-version parent dirs (e.g. `de.basisprofil.r4/1.5.4`) while
        // keeping `null` for incomplete packages that do have `package/` without a manifest.
        try {
            const stats = await fs.stat(packageDir);
            return stats.isDirectory() ? null : undefined;
        } catch (error: unknown) {
            const code = (error as NodeJS.ErrnoException)?.code;
            return code === 'ENOENT' || code === 'ENOTDIR' ? undefined : null;
        }
    }
}

/**
 * Check if the index is still valid (no package changes)
 */
async function isIndexValid(index: ProfileIndex, sourcePath: string, options: PersistentIndexOptions): Promise<boolean> {
    // Check version
    if (index.version !== PERSISTENT_INDEX_VERSION) {
        logger.debug('[SDLoaderIndex] Index version mismatch, will rescan');
        return false;
    }

    if ((index.options?.deduplicatePackages ?? true) !== (options.deduplicatePackages ?? true)) {
        logger.debug('[SDLoaderIndex] Package deduplication mode changed, will rescan');
        return false;
    }

    const currentManifestHashes = await getPackageManifestHashes(sourcePath);

    const indexedSourcePackages = index.sourcePackages ?? index.packages;
    const indexedManifestHashes = new Map(
        indexedSourcePackages.map(p => [p.name, p.manifestHash])
    );

    // Check if any packages were added
    for (const [name] of currentManifestHashes) {
        if (!indexedManifestHashes.has(name)) {
            logger.debug('[SDLoaderIndex] New package detected; will rescan', packageTargetMetadata(name));
            return false;
        }
    }

    // Check if any packages were removed or modified
    for (const [name, indexedManifestHash] of indexedManifestHashes) {
        const currentManifestHash = currentManifestHashes.get(name);
        if (currentManifestHash === undefined) {
            logger.debug('[SDLoaderIndex] Package removed; will rescan', packageTargetMetadata(name));
            return false;
        }
        if (currentManifestHash === null || indexedManifestHash === null) {
            logger.debug('[SDLoaderIndex] Package manifest missing; will rescan', packageTargetMetadata(name));
            return false;
        }
        if (currentManifestHash !== indexedManifestHash) {
            logger.debug('[SDLoaderIndex] Package manifest changed; will rescan', packageTargetMetadata(name));
            return false;
        }
    }

    return true;
}

/**
 * Load profile URLs from persistent index if valid
 * Returns null if index is missing, invalid, or outdated
 */
export async function loadFromPersistentIndex(
    sourcePath: string,
    options: PersistentIndexOptions = {}
): Promise<Set<string> | null> {
    const indexPath = getIndexPath(sourcePath);

    try {
        const stats = await fs.stat(indexPath);
        if (stats.size > MAX_INDEX_BYTES) {
            logger.warn('[SDLoaderIndex] Refusing oversized persistent index');
            return null;
        }
        const content = await fs.readFile(indexPath, 'utf-8');
        const index = parseProfileIndex(JSON.parse(content));
        if (!index) {
            logger.debug('[SDLoaderIndex] Persistent index schema is invalid');
            return null;
        }

        // Validate index
        if (!await isIndexValid(index, sourcePath, options)) {
            return null;
        }

        const age = Date.now() - index.generatedAt;
        const ageHours = Math.round(age / 3600000);
        logger.info(`[SDLoaderIndex] ✅ Loaded ${index.profileUrls.length} profiles from index (age: ${ageHours}h)`);

        return new Set(index.profileUrls);

    } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
            logger.debug('[SDLoaderIndex] Could not load index', packageErrorMetadata(error));
        }
        return null;
    }
}

/**
 * Save profile URLs to persistent index
 */
export async function saveToPersistentIndex(
    sourcePath: string,
    profileUrls: Set<string>,
    packageDetails: Array<{ name: string; profileCount: number }>,
    options: PersistentIndexOptions = {}
): Promise<void> {
    await writePersistentIndex(sourcePath, profileUrls, packageDetails, options, false);
}

/**
 * Best-effort runtime index persistence; tolerates read-only package stores.
 */
export async function saveToPersistentIndexBestEffort(
    sourcePath: string,
    profileUrls: Set<string>,
    packageDetails: Array<{ name: string; profileCount: number }>,
    options: PersistentIndexOptions = {}
): Promise<void> {
    await writePersistentIndex(sourcePath, profileUrls, packageDetails, options, true);
}

async function writePersistentIndex(
    sourcePath: string,
    profileUrls: Set<string>,
    packageDetails: Array<{ name: string; profileCount: number }>,
    options: PersistentIndexOptions,
    bestEffort: boolean,
): Promise<void> {
    const indexPath = getIndexPath(sourcePath);
    const temporaryPath = path.join(
        sourcePath,
        `.${SD_LOADER_INDEX_FILENAME}.${process.pid}.${randomUUID()}.tmp`,
    );

    try {
        const manifestHashes = await getPackageManifestHashes(sourcePath);

        // Build package entries
        const packages: PackageIndexEntry[] = packageDetails
            .map(p => ({
                name: p.name,
                profileCount: p.profileCount,
                manifestHash: manifestHashes.get(p.name) ?? null
            }))
            .sort((a, b) => a.name.localeCompare(b.name));
        const sourcePackages: SourcePackageIndexEntry[] = Array.from(manifestHashes.entries())
            .map(([name, manifestHash]) => ({ name, manifestHash }))
            .sort((a, b) => a.name.localeCompare(b.name));

        const index: ProfileIndex = {
            version: PERSISTENT_INDEX_VERSION,
            generatedAt: Date.now(),
            options,
            packages,
            sourcePackages,
            profileUrls: Array.from(profileUrls).sort()
        };

        await fs.writeFile(temporaryPath, JSON.stringify(index, null, 2), {
            encoding: 'utf-8',
            flag: 'wx',
            mode: 0o600,
        });
        await fs.rename(temporaryPath, indexPath);
        logger.info(`[SDLoaderIndex] ✅ Saved index with ${profileUrls.size} profiles from ${packages.length} packages`);

    } catch (error: unknown) {
        await fs.unlink(temporaryPath).catch(() => undefined);
        const code = (error as NodeJS.ErrnoException)?.code;
        if (bestEffort && (code === 'EACCES' || code === 'EROFS' || code === 'EPERM')) {
            logger.debug('[SDLoaderIndex] Skipping persistent index write on read-only package source', packageErrorMetadata(error));
            return;
        }
        logger.warn('[SDLoaderIndex] Could not save index', packageErrorMetadata(error));
        if (!bestEffort) throw error;
    }
}

function parseProfileIndex(value: unknown): ProfileIndex | null {
    if (!isRecord(value)) return null;
    const { version, generatedAt, options, packages, sourcePackages, profileUrls } = value;
    if (!Number.isSafeInteger(version) || typeof version !== 'number') return null;
    if (!Number.isSafeInteger(generatedAt) || typeof generatedAt !== 'number' || generatedAt <= 0) return null;
    if (!validOptions(options)) return null;
    if (!Array.isArray(packages) || !packages.every(validPackageEntry)) return null;
    if (!Array.isArray(sourcePackages) || !sourcePackages.every(validSourcePackageEntry)) return null;
    if (
        !Array.isArray(profileUrls)
        || profileUrls.length > MAX_INDEX_PROFILES
        || !profileUrls.every(validProfileCanonical)
    ) {
        return null;
    }
    return {
        version,
        generatedAt,
        ...(options ? { options } : {}),
        packages,
        sourcePackages,
        profileUrls,
    };
}

function validOptions(value: unknown): value is ProfileIndex['options'] {
    return value === undefined
        || (isRecord(value)
            && (value.deduplicatePackages === undefined
                || typeof value.deduplicatePackages === 'boolean'));
}

function validPackageEntry(value: unknown): value is PackageIndexEntry {
    return validSourcePackageEntry(value)
        && isRecord(value)
        && Number.isSafeInteger(value.profileCount)
        && Number(value.profileCount) >= 0;
}

function validSourcePackageEntry(value: unknown): value is SourcePackageIndexEntry {
    return isRecord(value)
        && typeof value.name === 'string'
        && value.name.length > 0
        && validManifestHash(value.manifestHash);
}

function validManifestHash(value: unknown): boolean {
    return value === null || (typeof value === 'string' && /^[a-f0-9]{64}$/.test(value));
}

function validProfileCanonical(value: unknown): value is string {
    return typeof value === 'string'
        && value.length > 0
        && value.length <= 8192
        && !value.includes('\0');
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Clear the persistent index (force rescan on next startup)
 */
export async function clearPersistentIndex(sourcePath: string): Promise<void> {
    const indexPath = getIndexPath(sourcePath);

    try {
        await fs.unlink(indexPath);
        logger.info('[SDLoaderIndex] Index cleared');
    } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
            logger.warn('[SDLoaderIndex] Could not clear index', packageErrorMetadata(error));
        }
    }
}

const MAX_PACKAGE_INDEX_BYTES = 8 * 1024 * 1024;
const STARTUP_SCAN_CONCURRENCY = 4;

export interface PackageSourceWalkOptions {
  packageVersionPins: Record<string, string>;
  deduplicateEnabled: boolean;
  forceRescan?: boolean;
}

export interface PackageSourceWalkResult {
  scannedCount: number;
  sourceProfiles: Set<string>;
  packageDetails: Array<{ name: string; profileCount: number }>;
  skippedPackageCount: number;
}

function parsePackageJson(content: string): unknown {
  return JSON.parse(content.replace(/^\uFEFF/, ''));
}

/** Parse `packageId#version`, using 0.0.0 for legacy unversioned folders. */
export function parsePackageName(packageName: string): { baseName: string; version: string } | null {
  const parts = packageName.split('#');
  if (parts.length === 2) {
    return parts[0] && parts[1] ? { baseName: parts[0], version: parts[1] } : null;
  }
  if (parts.length !== 1 || !packageName) return null;
  return { baseName: packageName, version: '0.0.0' };
}

export async function scanPackageDirectory(
  packagePath: string,
  availableProfiles: Set<string>,
  onProfile?: (profile: StructureDefinition) => void,
  forceRescan = false,
): Promise<void> {
  try {
    const files = (await fs.readdir(packagePath, { withFileTypes: true }))
      .filter(file => file.isFile() && file.name.endsWith('.json'))
      .sort((left, right) => left.name.localeCompare(right.name));

    // Inventory needs canonical identities only. Profile loading still reads
    // and validates the actual StructureDefinition when it is requested.
    const indexed = !onProfile && await readIndexedProfiles(packagePath, files.map(file => file.name));
    if (indexed) {
      for (const canonical of indexed) availableProfiles.add(canonical);
      return;
    }

    if (!onProfile) {
      const scanned = await scanUnindexedDirectoryCanonicals(packagePath, forceRescan);
      if (scanned) {
        for (const canonical of scanned.urls.keys()) availableProfiles.add(canonical);
        return;
      }
    }

    for (const file of files) {
      try {
        const read = await readProfileFileResult(packagePath, file.name);
        if (read.status === 'unavailable') {
          logger.debug('[SDLoader] Package profile file is unavailable', { cause: read.cause });
          continue;
        }
        if (read.status !== 'read') continue;
        const sd = read.profile;

        if (sd?.resourceType === 'StructureDefinition' && sd.url) {
          availableProfiles.add(sd.url);
          if (typeof sd.version === 'string' && sd.version.length > 0) {
            availableProfiles.add(`${sd.url}|${sd.version}`);
          }
          onProfile?.(sd);
        }
      } catch (error) {
        logger.debug(
          '[SDLoader] Package profile file could not be read',
          validationFailureMetadata(error),
        );
      }
    }
  } catch (error) {
    logger.debug(
      '[SDLoader] Package directory could not be scanned',
      validationFailureMetadata(error),
    );
  }
}

async function readIndexedProfiles(packagePath: string, files: string[]): Promise<Set<string> | null> {
  try {
    const read = await readStablePackageFile(packagePath, '.index.json', MAX_PACKAGE_INDEX_BYTES);
    if (read.status !== 'read') return null;
    const index = parsePackageJson(read.bytes.toString('utf8'));
    if (!index || typeof index !== 'object' || !('files' in index) || !Array.isArray(index.files)) return null;

    const indexedFiles = new Set<string>();
    const actualFiles = new Set(files);
    const profiles = new Set<string>();
    for (const entry of index.files as unknown[]) {
      if (!entry || typeof entry !== 'object' || !('filename' in entry)
        || typeof entry.filename !== 'string' || !('resourceType' in entry)
        || typeof entry.resourceType !== 'string') return null;
      indexedFiles.add(entry.filename);
      if (entry.resourceType !== 'StructureDefinition') continue;
      if (!('url' in entry) || typeof entry.url !== 'string' || !entry.url) return null;
      // Stale entries must not make a removed profile appear available.
      if (!actualFiles.has(entry.filename)) return null;
      profiles.add(entry.url);
      if ('version' in entry && typeof entry.version === 'string' && entry.version) {
        profiles.add(`${entry.url}|${entry.version}`);
      }
    }
    // Third-party packages may ship partial indexes; keep those discoverable.
    if (files.some(file => file !== 'package.json' && file !== '.index.json' && !indexedFiles.has(file))) return null;
    return profiles;
  } catch {
    return null;
  }
}

export async function walkPackageSource(
  sourcePath: string,
  availableProfiles: Set<string>,
  options: PackageSourceWalkOptions,
): Promise<PackageSourceWalkResult> {
  const entries = (await fs.readdir(sourcePath, { withFileTypes: true }))
    .sort((left, right) => left.name.localeCompare(right.name));
  logger.debug('[SDLoader] Scanning package-source entries', {
    entryCount: entries.length,
    ...sensitiveValueMetadata(sourcePath),
  });

  const packageVersions = new Map<string, Array<{ name: string; version: string }>>();
  for (const entry of entries) {
    if (!(entry.isDirectory() || entry.isSymbolicLink()) || entry.name === 'sdloader-profile-index.json') continue;
    const parsed = parsePackageName(entry.name);
    if (!parsed) continue;
    if (entry.isSymbolicLink() && !(await fs.stat(path.join(sourcePath, entry.name)).catch(() => null))?.isDirectory()) continue;
    const installedVersions = packageVersions.get(parsed.baseName) ?? [];
    installedVersions.push({ name: entry.name, version: parsed.version });
    packageVersions.set(parsed.baseName, installedVersions);
  }

  const { packagesToScan, skippedPackages } = await selectPackageVersions({
    sourcePath,
    packageVersions,
    packageVersionPins: options.packageVersionPins,
    deduplicateEnabled: options.deduplicateEnabled,
  });
  if (skippedPackages.length > 0) {
    logger.info(
      `[SDLoader] Skipped ${skippedPackages.length} duplicate package version(s) (deduplication enabled)`,
    );
  }

  const sourceProfiles = new Set<string>();
  const packageDetails: Array<{ name: string; profileCount: number }> = [];
  const totalPackages = packagesToScan.length;
  const showProgress = totalPackages > 10;
  let scannedCount = 0;

  if (showProgress) {
    logger.info(`[SDLoader] Scanning ${totalPackages} packages...`);
  }

  // Older unpinned releases can contain canonicals retired by a newer release.
  // Keep them after the selected releases, in the same order as the serial scan.
  const olderPackages = skippedPackages.filter(name => {
    const baseName = parsePackageName(name)?.baseName;
    return baseName && !Object.hasOwn(options.packageVersionPins, baseName);
  });
  const discoverablePackages = [...packagesToScan, ...olderPackages];
  for (let offset = 0; offset < discoverablePackages.length; offset += STARTUP_SCAN_CONCURRENCY) {
    const names = discoverablePackages.slice(offset, offset + STARTUP_SCAN_CONCURRENCY);
    const inventories = await Promise.all(names.map(name => scanPackageInventory(sourcePath, name, options.forceRescan)));
    for (const [index, profiles] of inventories.entries()) {
      if (!profiles) continue;
      for (const canonical of profiles) {
        sourceProfiles.add(canonical);
        availableProfiles.add(canonical);
      }
      if (offset + index >= totalPackages) continue;
      const packageName = names[index];
      packageDetails.push({ name: packageName, profileCount: profiles.size });
      logger.debug('[SDLoader] Scanned package', {
        profileCount: profiles.size,
        ...packageTargetMetadata(packageName),
      });
      scannedCount++;

      if (showProgress && (
        scannedCount % Math.ceil(totalPackages / 10) === 0
        || scannedCount === totalPackages
      )) {
        const percentage = Math.round((scannedCount / totalPackages) * 100);
        logger.info(`[SDLoader] Progress: ${scannedCount}/${totalPackages} packages (${percentage}%)`);
      }
    }
  }

  return {
    scannedCount,
    sourceProfiles,
    packageDetails,
    skippedPackageCount: skippedPackages.length,
  };
}

async function scanPackageInventory(sourcePath: string, packageName: string, forceRescan = false): Promise<Set<string> | undefined> {
  const packagePath = path.join(sourcePath, packageName, 'package');
  try {
    await fs.access(packagePath);
  } catch {
    return undefined;
  }
  const profiles = new Set<string>();
  await scanPackageDirectory(packagePath, profiles, undefined, forceRescan);
  return profiles;
}
