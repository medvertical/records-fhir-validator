import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, promises as fs, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync, type BigIntStats } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { BoundedLruCache } from '../cache/bounded-lru-cache.js';
import { canonicalKeys, packageDirectorySignature, readProfileFileResult, selectPackageVersions } from './sd-loader-package-profile-reader.js';
import type { StructureDefinition } from './structure-definition-types.js';
import { logger } from '../logger.js';
import { packageErrorMetadata, packageTargetMetadata } from '../package/package-artifact-policy.js';
import { packageFileSignature, readStablePackageFile, SD_LOADER_INDEX_FILENAME } from '../package/package-profile-patterns.js';
import { sensitiveValueMetadata, validationFailureMetadata } from '../utils/sensitive-logging-metadata.js';

export const PERSISTENT_INDEX_VERSION = 8; // Bumped: v8 keeps canonicals of every older release discoverable
const MAX_INDEX_BYTES = 64 * 1024 * 1024;
const MAX_INDEX_PROFILES = 1_000_000;
const MANIFEST_READ_CONCURRENCY = 32;
const RACY_CLEAN_WINDOW_MS = 1_000;
const HEADER_READ_BYTES = 8_192;
const MAX_RESOURCE_FILE_BYTES = 32 * 1024 * 1024;
const MAX_PACKAGE_INDEX_BYTES = 8 * 1024 * 1024;
const MAX_UNINDEXED_TERMINOLOGY_FILES = 4_000;
const UNIFIED_RESOURCE_TYPES: ReadonlySet<string> = new Set(['StructureDefinition', 'ValueSet', 'CodeSystem']);
const SHARED_HEADER_BUFFER = Buffer.allocUnsafe(HEADER_READ_BYTES);
const SHARED_TAIL_BUFFER = Buffer.allocUnsafe(HEADER_READ_BYTES);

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
    /** Optional stat stamp for fast warm validation outside the racy-clean window. */
    manifestMtimeNs?: string;
    manifestSize?: number;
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

function getIndexPath(sourcePath: string): string {
    return path.join(sourcePath, SD_LOADER_INDEX_FILENAME);
}

/**
 * Resolve an optional dedicated cache file path under `RECORDS_INDEX_CACHE_DIR`.
 * Returns null unless the caller explicitly configured a dedicated cache directory.
 */
export function resolveDedicatedIndexCachePath(namespace: string, sourceKey: string): string | null {
    const raw = process.env.RECORDS_INDEX_CACHE_DIR?.trim();
    if (!raw) return null;
    const digest = createHash('sha256').update(sourceKey).digest('hex').slice(0, 24);
    return path.join(path.resolve(raw), `${namespace}-${digest}.json`);
}

/** Returns true when `targetDir` points at the user's shared `~/.fhir/packages` cache. */
export function isGlobalUserFhirPackagesDir(targetDir: string): boolean {
    const userPackages = path.resolve(path.join(os.homedir(), '.fhir', 'packages'));
    return path.resolve(targetDir) === userPackages;
}

/** CWE-59 symlink-safe regular-file reader bounded by `maxBytes`. */
export async function readRegularFileNoFollow(filePath: string, maxBytes: number): Promise<Buffer | null> {
    let linkStats: BigIntStats;
    try {
        linkStats = await fs.lstat(filePath, { bigint: true });
    } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
        throw error;
    }
    if (linkStats.isSymbolicLink() || !linkStats.isFile()) {
        logger.warn('[SDLoaderIndex] Refusing symlink or non-regular index file');
        return null;
    }
    if (linkStats.size > BigInt(maxBytes)) {
        logger.warn('[SDLoaderIndex] Refusing oversized persistent index');
        return null;
    }
    const handle = await fs.open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
        const stats = await handle.stat({ bigint: true });
        if (!stats.isFile() || stats.size > BigInt(maxBytes)) return null;
        if (stats.dev !== linkStats.dev || stats.ino !== linkStats.ino) return null;
        return await handle.readFile();
    } finally {
        await handle.close();
    }
}

/** Refuse to overwrite an existing symlink or non-regular file at `targetPath` (CWE-59). */
export async function assertSafeIndexWriteTarget(targetPath: string): Promise<void> {
    try {
        const stats = await fs.lstat(targetPath);
        if (stats.isSymbolicLink() || !stats.isFile()) {
            throw Object.assign(new Error('Refusing to overwrite symlink or non-regular index file'), { code: 'EPERM' });
        }
    } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return;
        throw error;
    }
}

/** Atomically write a JSON cache file without following symlinks (CWE-59). */
export async function writeAtomicJsonFileNoFollow(targetPath: string, content: string): Promise<void> {
    const dir = path.dirname(targetPath);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    await assertSafeIndexWriteTarget(targetPath);
    const temporaryPath = path.join(dir, `.${path.basename(targetPath)}.${process.pid}.${randomUUID()}.tmp`);
    try {
        await fs.writeFile(temporaryPath, content, { encoding: 'utf-8', flag: 'wx', mode: 0o600 });
        await assertSafeIndexWriteTarget(targetPath);
        await fs.rename(temporaryPath, targetPath);
    } catch (error: unknown) {
        await fs.unlink(temporaryPath).catch(() => undefined);
        throw error;
    }
}

interface ManifestIdentity {
    hash: string | null;
    mtimeNs?: string;
    size?: number;
}

async function getPackageManifestIdentities(
    sourcePath: string,
    indexedByName?: ReadonlyMap<string, SourcePackageIndexEntry>,
): Promise<Map<string, ManifestIdentity>> {
    const manifestIdentities = new Map<string, ManifestIdentity>();
    const nowMs = Date.now();
    try {
        const entries = (await fs.readdir(sourcePath, { withFileTypes: true }))
            .filter(entry => (entry.isDirectory() || entry.isSymbolicLink()) && entry.name !== 'node_modules');
        for (let offset = 0; offset < entries.length; offset += MANIFEST_READ_CONCURRENCY) {
            const batch = entries.slice(offset, offset + MANIFEST_READ_CONCURRENCY);
            const results = await Promise.all(
                batch.map(({ name }) => readManifestIdentity(sourcePath, name, indexedByName?.get(name), nowMs)),
            );
            for (const [index, entry] of batch.entries()) {
                const identity = results[index];
                if (identity !== undefined) manifestIdentities.set(entry.name, identity);
            }
        }
    } catch (error: unknown) {
        logger.debug('[SDLoaderIndex] Could not read package source', packageErrorMetadata(error));
    }
    return manifestIdentities;
}

async function readManifestIdentity(
    sourcePath: string, name: string, expected: SourcePackageIndexEntry | undefined, nowMs: number,
): Promise<ManifestIdentity | undefined> {
    const packageDir = path.join(sourcePath, name, 'package');
    const manifestPath = path.join(packageDir, 'package.json');
    try {
        const stats = await fs.stat(manifestPath, { bigint: true });
        if (!stats.isFile()) return { hash: null };
        const mtimeNs = stats.mtimeNs.toString(), size = Number(stats.size);
        if (expected && expected.manifestHash !== null && expected.manifestMtimeNs === mtimeNs
            && expected.manifestSize === size && nowMs - Number(stats.mtimeMs) > RACY_CLEAN_WINDOW_MS) {
            return { hash: expected.manifestHash, mtimeNs, size };
        }
        return { hash: createHash('sha256').update(await fs.readFile(manifestPath)).digest('hex'), mtimeNs, size };
    } catch {
        try { return (await fs.stat(packageDir)).isDirectory() ? { hash: null } : undefined; } catch (error: unknown) {
            const code = (error as NodeJS.ErrnoException)?.code;
            return code === 'ENOENT' || code === 'ENOTDIR' ? undefined : { hash: null };
        }
    }
}

async function isIndexValid(index: ProfileIndex, sourcePath: string, options: PersistentIndexOptions): Promise<boolean> {
    if (index.version !== PERSISTENT_INDEX_VERSION) { logger.debug('[SDLoaderIndex] Index version mismatch, will rescan'); return false; }
    if ((index.options?.deduplicatePackages ?? true) !== (options.deduplicatePackages ?? true)) {
        logger.debug('[SDLoaderIndex] Package deduplication mode changed, will rescan'); return false;
    }
    const indexedByName = new Map((index.sourcePackages ?? index.packages).map(p => [p.name, p]));
    const current = await getPackageManifestIdentities(sourcePath, indexedByName);
    for (const [name] of current) {
        if (!indexedByName.has(name)) { logger.debug('[SDLoaderIndex] New package detected; will rescan', packageTargetMetadata(name)); return false; }
    }
    for (const [name, indexedEntry] of indexedByName) {
        const cur = current.get(name);
        if (cur === undefined) { logger.debug('[SDLoaderIndex] Package removed; will rescan', packageTargetMetadata(name)); return false; }
        if (cur.hash === null || indexedEntry.manifestHash === null) { logger.debug('[SDLoaderIndex] Package manifest missing; will rescan', packageTargetMetadata(name)); return false; }
        if (cur.hash !== indexedEntry.manifestHash) { logger.debug('[SDLoaderIndex] Package manifest changed; will rescan', packageTargetMetadata(name)); return false; }
    }
    return true;
}

/** Load profile URLs from persistent index if valid; returns null if missing, invalid, or outdated. */
export async function loadFromPersistentIndex(
    sourcePath: string,
    options: PersistentIndexOptions = {},
): Promise<Set<string> | null> {
    const candidatePaths = [getIndexPath(sourcePath)];
    const dedicated = resolveDedicatedIndexCachePath('sdloader-profile-index', path.resolve(sourcePath));
    if (dedicated) candidatePaths.push(dedicated);

    for (const indexPath of candidatePaths) {
        try {
            const raw = await readRegularFileNoFollow(indexPath, MAX_INDEX_BYTES);
            if (!raw) continue;
            const index = parseProfileIndex(JSON.parse(raw.toString('utf-8')));
            if (!index) {
                logger.debug('[SDLoaderIndex] Persistent index schema is invalid');
                continue;
            }
            if (!await isIndexValid(index, sourcePath, options)) continue;
            const ageHours = Math.round((Date.now() - index.generatedAt) / 3600000);
            logger.info(`[SDLoaderIndex] ✅ Loaded ${index.profileUrls.length} profiles from index (age: ${ageHours}h)`);
            return new Set(index.profileUrls);
        } catch (error: unknown) {
            if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
                logger.debug('[SDLoaderIndex] Could not load index', packageErrorMetadata(error));
            }
        }
    }
    return null;
}

export async function saveToPersistentIndex(
    sourcePath: string,
    profileUrls: Set<string>,
    packageDetails: Array<{ name: string; profileCount: number }>,
    options: PersistentIndexOptions = {},
): Promise<void> {
    await writePersistentIndex(sourcePath, profileUrls, packageDetails, options, false, false);
}

/** Best-effort runtime index persistence; uses `RECORDS_INDEX_CACHE_DIR` when configured and never writes into `~/.fhir/packages`. */
export async function saveToPersistentIndexBestEffort(
    sourcePath: string,
    profileUrls: Set<string>,
    packageDetails: Array<{ name: string; profileCount: number }>,
    options: PersistentIndexOptions = {},
): Promise<void> {
    await writePersistentIndex(sourcePath, profileUrls, packageDetails, options, true, true);
}

async function writePersistentIndex(
    sourcePath: string,
    profileUrls: Set<string>,
    packageDetails: Array<{ name: string; profileCount: number }>,
    options: PersistentIndexOptions,
    bestEffort: boolean,
    allowDedicatedCacheDir: boolean,
): Promise<void> {
    const dedicatedPath = allowDedicatedCacheDir
        ? resolveDedicatedIndexCachePath('sdloader-profile-index', path.resolve(sourcePath))
        : null;
    if (bestEffort && !dedicatedPath && isGlobalUserFhirPackagesDir(sourcePath)) {
        logger.debug('[SDLoaderIndex] Skipping persistent index write into shared ~/.fhir/packages without RECORDS_INDEX_CACHE_DIR');
        return;
    }
    const indexPath = dedicatedPath ?? getIndexPath(sourcePath);
    const targetDir = path.dirname(indexPath);
    const temporaryPath = path.join(targetDir, `.${path.basename(indexPath)}.${process.pid}.${randomUUID()}.tmp`);

    try {
        if (dedicatedPath) await fs.mkdir(targetDir, { recursive: true, mode: 0o700 });
        await assertSafeIndexWriteTarget(indexPath);
        const manifestIdentities = await getPackageManifestIdentities(sourcePath);
        const packages: PackageIndexEntry[] = packageDetails
            .map(p => ({ name: p.name, profileCount: p.profileCount, manifestHash: manifestIdentities.get(p.name)?.hash ?? null }))
            .sort((a, b) => a.name.localeCompare(b.name));
        const sourcePackages: SourcePackageIndexEntry[] = Array.from(manifestIdentities.entries())
            .map(([name, identity]) => ({
                name,
                manifestHash: identity.hash,
                ...(identity.mtimeNs !== undefined ? { manifestMtimeNs: identity.mtimeNs } : {}),
                ...(identity.size !== undefined ? { manifestSize: identity.size } : {}),
            }))
            .sort((a, b) => a.name.localeCompare(b.name));

        const index: ProfileIndex = {
            version: PERSISTENT_INDEX_VERSION,
            generatedAt: Date.now(),
            options,
            packages,
            sourcePackages,
            profileUrls: Array.from(profileUrls).sort(),
        };

        await fs.writeFile(temporaryPath, JSON.stringify(index), { encoding: 'utf-8', flag: 'wx', mode: 0o600 });
        await assertSafeIndexWriteTarget(indexPath);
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
    if (!Array.isArray(profileUrls) || profileUrls.length > MAX_INDEX_PROFILES || !profileUrls.every(validProfileCanonical)) {
        return null;
    }
    return { version, generatedAt, ...(options ? { options } : {}), packages, sourcePackages, profileUrls };
}

function validOptions(value: unknown): value is ProfileIndex['options'] {
    return value === undefined || (isRecord(value) && (value.deduplicatePackages === undefined || typeof value.deduplicatePackages === 'boolean'));
}

function validPackageEntry(value: unknown): value is PackageIndexEntry {
    return validSourcePackageEntry(value) && isRecord(value) && Number.isSafeInteger(value.profileCount) && Number(value.profileCount) >= 0;
}

function validSourcePackageEntry(value: unknown): value is SourcePackageIndexEntry {
    if (!isRecord(value) || typeof value.name !== 'string' || value.name.length === 0 || !validManifestHash(value.manifestHash)) {
        return false;
    }
    if (value.manifestMtimeNs !== undefined && (typeof value.manifestMtimeNs !== 'string' || !/^\d+$/.test(value.manifestMtimeNs))) return false;
    if (value.manifestSize !== undefined && (!Number.isSafeInteger(value.manifestSize) || (value.manifestSize as number) < 0)) return false;
    return true;
}

function validManifestHash(value: unknown): boolean {
    return value === null || (typeof value === 'string' && /^[a-f0-9]{64}$/.test(value));
}

function validProfileCanonical(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0 && value.length <= 8192 && !value.includes('\0');
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Clear the persistent index (force rescan on next startup). */
export async function clearPersistentIndex(sourcePath: string): Promise<void> {
    const paths = [getIndexPath(sourcePath)];
    const dedicated = resolveDedicatedIndexCachePath('sdloader-profile-index', path.resolve(sourcePath));
    if (dedicated) paths.push(dedicated);
    for (const indexPath of paths) {
        try {
            await fs.unlink(indexPath);
            logger.info('[SDLoaderIndex] Index cleared');
        } catch (error: unknown) {
            if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
                logger.warn('[SDLoaderIndex] Could not clear index', packageErrorMetadata(error));
            }
        }
    }
}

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

function isWithinBoundary(boundary: string, target: string): boolean {
  const relative = path.relative(boundary, target);
  return Boolean(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export interface FhirJsonHeader {
  resourceType: string;
  url: string;
  version?: string;
  fhirVersion?: string;
}

export type FhirJsonHeaderScanResult =
  | { status: 'match'; header: FhirJsonHeader; signature: string; sha256?: string }
  | { status: 'not-target'; signature: string }
  | { status: 'unavailable'; cause: 'unsafe-file' | 'resource-unreadable' | 'resource-too-large' | 'identity-mismatch' };

/** Linear-time, ReDoS-free depth-1 JSON field extractor for FHIR header classification. */
function scanTopLevelHeaderPrefix(text: string): {
  resourceType?: string; url?: string; version?: string; fhirVersion?: string;
  invalidIdentity?: boolean; completeObject?: boolean;
} {
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const len = text.length;
  const skipWs = () => { while (i < len && (text.charCodeAt(i) === 32 || text.charCodeAt(i) === 9 || text.charCodeAt(i) === 10 || text.charCodeAt(i) === 13)) i++; };
  const readString = (): string | null => {
    if (i >= len || text.charCodeAt(i) !== 34) return null;
    const start = i++;
    let hasEscape = false;
    while (i < len) {
      const c = text.charCodeAt(i);
      if (c === 92) { hasEscape = true; i += 2; continue; }
      if (c === 34) {
        const raw = text.slice(start + 1, i++);
        if (!hasEscape) return raw;
        try { return JSON.parse(text.slice(start, i)) as string; } catch { return null; }
      }
      if (c < 32) return null;
      i++;
    }
    return null;
  };
  skipWs();
  if (i >= len || text.charCodeAt(i) !== 123) return {};
  i++;
  let depth = 1;
  const out: { resourceType?: string; url?: string; version?: string; fhirVersion?: string; invalidIdentity?: boolean; completeObject?: boolean } = {};
  while (i < len && depth > 0) {
    skipWs();
    if (i >= len) break;
    const ch = text.charCodeAt(i);
    if (ch === 125) { depth--; i++; if (depth === 0) out.completeObject = true; continue; }
    if (ch === 44) { i++; continue; }
    if (depth === 1 && ch === 34) {
      const key = readString();
      if (key === null) break;
      skipWs();
      if (i >= len || text.charCodeAt(i) !== 58) break;
      i++; skipWs();
      if (i >= len) break;
      const valCh = text.charCodeAt(i);
      const tracked = key === 'resourceType' || key === 'url' || key === 'version' || key === 'fhirVersion';
      if (valCh === 34) {
        const val = readString();
        if (val === null) break;
        if (tracked) out[key] = val;
      } else {
        if (tracked) out.invalidIdentity = true;
        if (valCh === 123 || valCh === 91) { depth++; i++; }
        else { while (i < len && ![44, 125, 93, 32, 9, 10, 13].includes(text.charCodeAt(i))) i++; }
      }
      continue;
    }
    if (ch === 34) {
      i++;
      while (i < len) { const sc = text.charCodeAt(i); if (sc === 92) { i += 2; continue; } if (sc === 34) { i++; break; } i++; }
    } else if (ch === 123 || ch === 91) { depth++; i++; }
    else if (ch === 93) { depth--; i++; }
    else { i++; }
  }
  return out;
}

/** Linear-time backwards depth-1 JSON field extractor for the tail chunk of large files (e.g. alphabetically sorted CodeSystems where `concept[]` precedes `resourceType`/`url`/`version`). */
function scanTopLevelTailSuffix(text: string): {
  resourceType?: string; url?: string; version?: string; fhirVersion?: string; invalidIdentity?: boolean;
} {
  let i = text.length - 1;
  const skipWsBack = () => { while (i >= 0 && (text.charCodeAt(i) === 32 || text.charCodeAt(i) === 9 || text.charCodeAt(i) === 10 || text.charCodeAt(i) === 13)) i--; };
  const isEscaped = (q: number): boolean => { let s = 0; for (let k = q - 1; k >= 0 && text.charCodeAt(k) === 92; k--) s++; return (s & 1) === 1; };
  const readStringBack = (): string | null => {
    if (i < 0 || text.charCodeAt(i) !== 34) return null;
    const end = i--;
    let hasEscape = false;
    while (i >= 0) {
      if (text.charCodeAt(i) === 34) {
        if (isEscaped(i)) { hasEscape = true; i--; continue; }
        const raw = text.slice(i + 1, end), rawQuoted = text.slice(i, end + 1);
        i--;
        if (!hasEscape && !raw.includes('\\')) return raw;
        try { return JSON.parse(rawQuoted) as string; } catch { return null; }
      }
      i--;
    }
    return null;
  };
  const skipBalancedBack = (closeCh: number, openCh: number): boolean => {
    let depth = 1; i--;
    while (i >= 0 && depth > 0) {
      const c = text.charCodeAt(i);
      if (c === 34) { if (readStringBack() === null) return false; continue; }
      if (c === closeCh) depth++; else if (c === openCh) depth--;
      i--;
    }
    return depth === 0;
  };
  skipWsBack();
  if (i < 0 || text.charCodeAt(i) !== 125) return {};
  i--;
  const out: { resourceType?: string; url?: string; version?: string; fhirVersion?: string; invalidIdentity?: boolean } = {};
  while (i >= 0) {
    skipWsBack();
    if (i < 0 || text.charCodeAt(i) === 123) break;
    let stringVal: string | null = null;
    const valCh = text.charCodeAt(i);
    if (valCh === 34) { stringVal = readStringBack(); if (stringVal === null) break; }
    else if (valCh === 125) { if (!skipBalancedBack(125, 123)) break; }
    else if (valCh === 93) { if (!skipBalancedBack(93, 91)) break; }
    else { while (i >= 0 && ![58, 44, 123, 91, 32, 9, 10, 13].includes(text.charCodeAt(i))) i--; }
    skipWsBack();
    if (i < 0 || text.charCodeAt(i) !== 58) break;
    i--; skipWsBack();
    const key = readStringBack();
    if (key === null) break;
    if (key === 'resourceType' || key === 'url' || key === 'version' || key === 'fhirVersion') {
      if (stringVal !== null) out[key] = stringVal; else out.invalidIdentity = true;
    }
    skipWsBack();
    if (i >= 0 && text.charCodeAt(i) === 44) { i--; continue; }
    break;
  }
  return out;
}

function openPackageFileSync(
  boundary: string,
  filename: string,
  maxBytes: number,
): { status: 'open'; fd: number; stats: BigIntStats; resolvedFile: string }
  | { status: 'absent' }
  | { status: 'unavailable'; cause: 'unsafe-file' | 'resource-too-large' | 'resource-unreadable' } {
  const candidate = path.resolve(boundary, filename);
  if (!isWithinBoundary(boundary, candidate)) return { status: 'unavailable', cause: 'unsafe-file' };
  let resolvedFile = candidate;
  let fd: number;
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  try {
    fd = openSync(candidate, flags);
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return { status: 'absent' };
    if (code === 'ELOOP') {
      try { resolvedFile = realpathSync(candidate); } catch (linkErr: unknown) {
        return (linkErr as NodeJS.ErrnoException)?.code === 'ENOENT'
          ? { status: 'unavailable', cause: 'unsafe-file' }
          : { status: 'unavailable', cause: 'resource-unreadable' };
      }
      if (!isWithinBoundary(boundary, resolvedFile)) return { status: 'unavailable', cause: 'unsafe-file' };
      try { fd = openSync(resolvedFile, flags); } catch { return { status: 'unavailable', cause: 'resource-unreadable' }; }
    } else {
      return { status: 'unavailable', cause: 'resource-unreadable' };
    }
  }
  try {
    const stats = fstatSync(fd, { bigint: true });
    if (!stats.isFile()) { closeSync(fd); return { status: 'unavailable', cause: 'unsafe-file' }; }
    if (stats.size > BigInt(maxBytes)) { closeSync(fd); return { status: 'unavailable', cause: 'resource-too-large' }; }
    return { status: 'open', fd, stats, resolvedFile };
  } catch {
    try { closeSync(fd); } catch { /* ignore */ }
    return { status: 'unavailable', cause: 'resource-unreadable' };
  }
}

function readAllSync(fd: number, target: Buffer, fileOffset: number, count: number): number {
  let done = 0;
  while (done < count) {
    const n = readSync(fd, target, done, count - done, fileOffset + done);
    if (n === 0) break;
    done += n;
  }
  return done;
}

/** Synchronous symlink-safe compact FHIR JSON header+tail scanner reusing shared 8 KiB buffers. */
export function scanFhirJsonHeaderSync(
  boundary: string,
  filename: string,
  targetResourceTypes: ReadonlySet<string>,
): FhirJsonHeaderScanResult {
  const opened = openPackageFileSync(boundary, filename, MAX_RESOURCE_FILE_BYTES);
  if (opened.status === 'absent') return { status: 'unavailable', cause: 'resource-unreadable' };
  if (opened.status !== 'open') return opened;
  const { fd, stats, resolvedFile } = opened;
  const signature = packageFileSignature(resolvedFile, stats);
  const fileSize = Number(stats.size);
  try {
    const headLen = Math.min(fileSize, HEADER_READ_BYTES);
    const bytesRead = readAllSync(fd, SHARED_HEADER_BUFFER, 0, headLen);
    if (fileSize <= HEADER_READ_BYTES) {
      return classifyFullJsonBuffer(SHARED_HEADER_BUFFER.subarray(0, bytesRead), targetResourceTypes, signature);
    }
    const prefix = scanTopLevelHeaderPrefix(SHARED_HEADER_BUFFER.toString('utf8', 0, bytesRead));
    if (prefix.invalidIdentity) return { status: 'unavailable', cause: 'identity-mismatch' };
    if (prefix.resourceType !== undefined && !targetResourceTypes.has(prefix.resourceType)) {
      return { status: 'not-target', signature };
    }
    let { resourceType, url, version, fhirVersion } = prefix;
    const isResolved = () =>
      resourceType !== undefined && targetResourceTypes.has(resourceType)
      && url !== undefined && (version !== undefined || prefix.completeObject === true);

    if (!isResolved()) {
      const tailStart = Math.max(bytesRead, fileSize - HEADER_READ_BYTES);
      const tailLen = fileSize - tailStart;
      if (tailLen > 0) {
        const tailRead = readAllSync(fd, SHARED_TAIL_BUFFER, tailStart, tailLen);
        const suffix = scanTopLevelTailSuffix(SHARED_TAIL_BUFFER.toString('utf8', 0, tailRead));
        if (suffix.invalidIdentity) return { status: 'unavailable', cause: 'identity-mismatch' };
        resourceType ??= suffix.resourceType;
        url ??= suffix.url;
        version ??= suffix.version;
        fhirVersion ??= suffix.fhirVersion;
        if (resourceType !== undefined && !targetResourceTypes.has(resourceType)) {
          return { status: 'not-target', signature };
        }
      }
    }
    if (isResolved()) {
      return { status: 'match', signature, header: { resourceType: resourceType!, url: url!, ...(version !== undefined ? { version } : {}), ...(fhirVersion !== undefined ? { fhirVersion } : {}) } };
    }
    const full = Buffer.allocUnsafe(fileSize);
    SHARED_HEADER_BUFFER.copy(full, 0, 0, bytesRead);
    const restRead = readAllSync(fd, full.subarray(bytesRead), bytesRead, fileSize - bytesRead);
    return classifyFullJsonBuffer(full.subarray(0, bytesRead + restRead), targetResourceTypes, signature);
  } catch { return { status: 'unavailable', cause: 'resource-unreadable' }; } finally {
    try { closeSync(fd); } catch { /* ignore */ }
  }
}

function classifyFullJsonBuffer(bytes: Buffer, targetResourceTypes: ReadonlySet<string>, signature: string): FhirJsonHeaderScanResult {
  let parsed: unknown;
  try { parsed = parsePackageJson(bytes.toString('utf8')); } catch { return { status: 'unavailable', cause: 'resource-unreadable' }; }
  if (!isRecord(parsed) || typeof parsed.resourceType !== 'string') return { status: 'unavailable', cause: 'identity-mismatch' };
  if (!targetResourceTypes.has(parsed.resourceType)) return { status: 'not-target', signature };
  if (typeof parsed.url !== 'string' || (parsed.version !== undefined && typeof parsed.version !== 'string') || (parsed.fhirVersion !== undefined && typeof parsed.fhirVersion !== 'string')) {
    return { status: 'unavailable', cause: 'identity-mismatch' };
  }
  return { status: 'match', signature, header: { resourceType: parsed.resourceType, url: parsed.url, ...(parsed.version !== undefined ? { version: parsed.version } : {}), ...(parsed.fhirVersion !== undefined ? { fhirVersion: parsed.fhirVersion } : {}) } };
}

export interface UnifiedTerminologyEntry {
  key: string;
  filename: string;
  version?: string;
}

export interface UnifiedPackageCatalog {
  signature: string;
  profileUrls: Map<string, string[]>;
  terminology: UnifiedTerminologyEntry[] | null;
}

const unifiedPackageCatalogCache = new BoundedLruCache<string, UnifiedPackageCatalog>(2_048);

export function clearFastPackageHeaderCaches(): void {
  unifiedPackageCatalogCache.clear();
}

export function invalidateFastPackageHeaderDirectory(packageDirectory: string): void {
  unifiedPackageCatalogCache.delete(path.resolve(packageDirectory));
}

function addCanonicalFilename(urls: Map<string, string[]>, canonical: string, version: string | undefined, filename: string): void {
  const keys = new Set(canonicalKeys(canonical));
  if (version && version.length > 0) keys.add(`${canonical.split('|')[0]}|${version}`);
  for (const key of keys) {
    const list = urls.get(key);
    if (list) list.push(filename);
    else urls.set(key, [filename]);
  }
}

function readPackageIndexSync(boundary: string): { status: 'read'; files: unknown[]; signature: string } | { status: 'absent' } | { status: 'invalid' } {
  const opened = openPackageFileSync(boundary, '.index.json', MAX_PACKAGE_INDEX_BYTES);
  if (opened.status === 'absent') return { status: 'absent' };
  if (opened.status !== 'open') return { status: 'invalid' };
  try {
    const buf = readFileSync(opened.fd);
    const parsed = parsePackageJson(buf.toString('utf8'));
    if (!isRecord(parsed) || !Array.isArray(parsed.files)) return { status: 'invalid' };
    return { status: 'read', files: parsed.files, signature: packageFileSignature(opened.resolvedFile, opened.stats) };
  } catch {
    return { status: 'invalid' };
  } finally {
    try { closeSync(opened.fd); } catch { /* ignore */ }
  }
}

function statPackageIndexSignatureSync(boundary: string): string | null {
  const indexPath = path.join(boundary, '.index.json');
  try {
    const ls = lstatSync(indexPath, { bigint: true });
    if (ls.isFile() && ls.size <= BigInt(MAX_PACKAGE_INDEX_BYTES)) return packageFileSignature(indexPath, ls);
    if (ls.isSymbolicLink()) {
      const resolved = realpathSync(indexPath);
      if (isWithinBoundary(boundary, resolved)) {
        const st = statSync(resolved, { bigint: true });
        if (st.isFile() && st.size <= BigInt(MAX_PACKAGE_INDEX_BYTES)) return packageFileSignature(resolved, st);
      }
    }
  } catch { /* absent or unreadable .index.json */ }
  return null;
}

function recordMatchedHeader(
  header: FhirJsonHeader, filename: string, profileUrls: Map<string, string[]>,
  terminology: UnifiedTerminologyEntry[], terminologyOpaque: boolean,
): void {
  if (header.resourceType === 'StructureDefinition') {
    addCanonicalFilename(profileUrls, header.url, header.version, filename);
  } else if (!terminologyOpaque) {
    terminology.push({ key: `${header.resourceType}|${header.url.split('|')[0]}`, filename, ...(header.version ? { version: header.version } : {}) });
  }
}

function applyPackageIndexEntries(
  entries: readonly unknown[], fileNames: readonly string[],
  profileUrls: Map<string, string[]>, terminology: UnifiedTerminologyEntry[],
): string[] {
  const filesToScan = fileNames.filter(name => name !== 'package.json' && name !== '.index.json');
  const indexedFiles = new Set<string>();
  const actualFiles = new Set(fileNames);
  for (const entry of entries) {
    if (!isRecord(entry) || typeof entry.filename !== 'string' || typeof entry.resourceType !== 'string') {
      profileUrls.clear(); terminology.length = 0; return filesToScan;
    }
    indexedFiles.add(entry.filename);
    if (!UNIFIED_RESOURCE_TYPES.has(entry.resourceType)) continue;
    if (typeof entry.url !== 'string' || !entry.url) {
      if (entry.resourceType === 'StructureDefinition') { profileUrls.clear(); terminology.length = 0; return filesToScan; }
      continue;
    }
    const version = typeof entry.version === 'string' && entry.version ? entry.version : undefined;
    if (entry.resourceType === 'StructureDefinition') {
      if (actualFiles.has(entry.filename)) addCanonicalFilename(profileUrls, entry.url, version, entry.filename);
    } else {
      terminology.push({ key: `${entry.resourceType}|${entry.url.split('|')[0]}`, filename: entry.filename, ...(version ? { version } : {}) });
    }
  }
  return filesToScan.filter(name => !indexedFiles.has(name));
}

/** Single-pass unified package catalog extracting StructureDefinition URLs and ValueSet/CodeSystem declarations. */
export function scanPackageUnifiedSync(packagePath: string, forceRescan = false): UnifiedPackageCatalog | null {
  let boundary: string, dirSignature: string;
  try {
    boundary = realpathSync(packagePath);
    const st = statSync(boundary, { bigint: true });
    if (!st.isDirectory()) return null;
    dirSignature = `${st.dev}:${st.ino}:${st.mtimeNs}:${st.ctimeNs}:${st.size}`;
  } catch { return null; }
  const resolved = path.resolve(packagePath);
  const idxSig = statPackageIndexSignatureSync(boundary);
  const preSignature = idxSig ? `idx:${idxSig}|dir:${dirSignature}` : `dir:${dirSignature}`;
  if (!forceRescan) {
    const cached = unifiedPackageCatalogCache.get(resolved);
    if (cached?.signature === preSignature) return cached;
  }
  const indexRead = idxSig ? readPackageIndexSync(boundary) : { status: 'absent' as const };
  const signature = indexRead.status === 'read' ? `idx:${indexRead.signature}|dir:${dirSignature}` : `dir:${dirSignature}`;
  let fileNames: string[];
  try { fileNames = readdirSync(boundary).filter(name => name.endsWith('.json')).sort((a, b) => a.localeCompare(b)); }
  catch { return null; }
  const profileUrls = new Map<string, string[]>();
  const terminology: UnifiedTerminologyEntry[] = [];
  const filesToScan = indexRead.status === 'read'
    ? applyPackageIndexEntries(indexRead.files, fileNames, profileUrls, terminology)
    : fileNames.filter(name => name !== 'package.json' && name !== '.index.json');
  const terminologyOpaque = filesToScan.length > MAX_UNINDEXED_TERMINOLOGY_FILES;
  for (const filename of filesToScan) {
    const result = scanFhirJsonHeaderSync(boundary, filename, UNIFIED_RESOURCE_TYPES);
    if (result.status === 'match') recordMatchedHeader(result.header, filename, profileUrls, terminology, terminologyOpaque);
  }
  const catalog: UnifiedPackageCatalog = { signature, profileUrls, terminology: terminologyOpaque ? null : terminology };
  unifiedPackageCatalogCache.set(resolved, catalog);
  return catalog;
}

/** Parse `packageId#version`, using 0.0.0 for legacy unversioned folders. */
export function parsePackageName(packageName: string): { baseName: string; version: string } | null {
  const parts = packageName.split('#');
  if (parts.length === 2) return parts[0] && parts[1] ? { baseName: parts[0], version: parts[1] } : null;
  return parts.length === 1 && packageName ? { baseName: packageName, version: '0.0.0' } : null;
}

async function scanPackageDirectoryCanonicalsAsync(packagePath: string, forceRescan: boolean): Promise<Map<string, string[]> | null> {
  let boundary: string, dirSignature: string;
  try { boundary = await fs.realpath(packagePath); dirSignature = await packageDirectorySignature(boundary); }
  catch { return null; }
  const resolved = path.resolve(packagePath);
  const idxSig = statPackageIndexSignatureSync(boundary);
  const preSignature = idxSig ? `idx:${idxSig}|dir:${dirSignature}` : `dir:${dirSignature}`;
  if (!forceRescan) {
    const cached = unifiedPackageCatalogCache.get(resolved);
    if (cached?.signature === preSignature) return cached.profileUrls;
  }
  let fileNames: string[];
  try { fileNames = (await fs.readdir(boundary)).filter(name => name.endsWith('.json')).sort((a, b) => a.localeCompare(b)); }
  catch { return null; }
  const profileUrls = new Map<string, string[]>();
  const terminology: UnifiedTerminologyEntry[] = [];
  let filesToScan = fileNames.filter(name => name !== 'package.json' && name !== '.index.json');
  let signature = `dir:${dirSignature}`;
  if (idxSig) {
    const idxRead = await readStablePackageFile(boundary, '.index.json', MAX_PACKAGE_INDEX_BYTES);
    if (idxRead.status === 'read') {
      try {
        const parsed = parsePackageJson(idxRead.bytes.toString('utf8'));
        if (isRecord(parsed) && Array.isArray(parsed.files)) {
          signature = preSignature;
          filesToScan = applyPackageIndexEntries(parsed.files, fileNames, profileUrls, terminology);
        }
      } catch { /* fall back to directory scan */ }
    }
  }
  const terminologyOpaque = filesToScan.length > MAX_UNINDEXED_TERMINOLOGY_FILES;
  for (const filename of filesToScan) {
    const read = await readStablePackageFile(boundary, filename, MAX_RESOURCE_FILE_BYTES);
    if (read.status !== 'read') continue;
    const classified = classifyFullJsonBuffer(read.bytes, UNIFIED_RESOURCE_TYPES, filename);
    if (classified.status === 'match') recordMatchedHeader(classified.header, filename, profileUrls, terminology, terminologyOpaque);
  }
  unifiedPackageCatalogCache.set(resolved, { signature, profileUrls, terminology: terminologyOpaque ? null : terminology });
  return profileUrls;
}

export async function scanPackageDirectory(
  packagePath: string,
  availableProfiles: Set<string>,
  onProfile?: (profile: StructureDefinition) => void,
  forceRescan = false,
): Promise<void> {
  try {
    if (!onProfile) {
      const scanned = await scanPackageDirectoryCanonicalsAsync(packagePath, forceRescan);
      if (scanned) {
        for (const canonical of scanned.keys()) availableProfiles.add(canonical);
        return;
      }
    }

    const files = (await fs.readdir(packagePath, { withFileTypes: true }))
      .filter(file => file.isFile() && file.name.endsWith('.json'))
      .sort((left, right) => left.name.localeCompare(right.name));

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
          if (typeof sd.version === 'string' && sd.version.length > 0) availableProfiles.add(`${sd.url}|${sd.version}`);
          onProfile?.(sd);
        }
      } catch (error) {
        logger.debug('[SDLoader] Package profile file could not be read', validationFailureMetadata(error));
      }
    }
  } catch (error) {
    logger.debug('[SDLoader] Package directory could not be scanned', validationFailureMetadata(error));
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
    logger.info(`[SDLoader] Skipped ${skippedPackages.length} duplicate package version(s) (deduplication enabled)`);
  }

  const sourceProfiles = new Set<string>();
  const packageDetails: Array<{ name: string; profileCount: number }> = [];
  const totalPackages = packagesToScan.length;
  const showProgress = totalPackages > 10;
  let scannedCount = 0;

  if (showProgress) logger.info(`[SDLoader] Scanning ${totalPackages} packages...`);

  const olderPackages = skippedPackages.filter(name => {
    const baseName = parsePackageName(name)?.baseName;
    return baseName && !Object.hasOwn(options.packageVersionPins, baseName);
  });
  const discoverablePackages = [...packagesToScan, ...olderPackages];
  for (let i = 0; i < discoverablePackages.length; i++) {
    const packageName = discoverablePackages[i];
    const packagePath = path.join(sourcePath, packageName, 'package');
    const catalog = scanPackageUnifiedSync(packagePath, options.forceRescan);
    if (i > 0 && i % 16 === 0) await new Promise<void>(resolve => setImmediate(resolve));
    if (!catalog) continue;
    for (const canonical of catalog.profileUrls.keys()) {
      sourceProfiles.add(canonical);
      availableProfiles.add(canonical);
    }
    if (i >= totalPackages) continue;
    packageDetails.push({ name: packageName, profileCount: catalog.profileUrls.size });
    logger.debug('[SDLoader] Scanned package', { profileCount: catalog.profileUrls.size, ...packageTargetMetadata(packageName) });
    scannedCount++;
    if (showProgress && (scannedCount % Math.ceil(totalPackages / 10) === 0 || scannedCount === totalPackages)) {
      logger.info(`[SDLoader] Progress: ${scannedCount}/${totalPackages} packages (${Math.round((scannedCount / totalPackages) * 100)}%)`);
    }
  }

  return { scannedCount, sourceProfiles, packageDetails, skippedPackageCount: skippedPackages.length };
}
