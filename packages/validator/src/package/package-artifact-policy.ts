import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { homedir } from 'node:os';
import * as path from 'node:path';
import { compareVersions } from '../package-resolver/canonical-pinner.js';

const PACKAGE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9.-]{0,254}$/;
const PACKAGE_VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,99}$/;

const ALLOWED_TARBALL_HOSTS = new Set([
  'packages.fhir.org',
  'packages.simplifier.net',
  'registry.npmjs.org',
]);

export const DEFAULT_MAX_PACKAGE_BYTES = 500 * 1024 * 1024;
export const HARD_MAX_PACKAGE_BYTES = 1024 * 1024 * 1024;
export const MAX_ARCHIVE_ENTRY_BYTES = 256 * 1024 * 1024;
export const MAX_ARCHIVE_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;
export const MAX_ARCHIVE_ENTRIES = 100_000;

const SAFE_ERROR_CODE_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;

export function isSafePackageId(value: string): boolean {
  return PACKAGE_ID_PATTERN.test(value)
    && !value.includes('..')
    && !value.endsWith('.')
    && !value.includes('#');
}

export function isSafePackageVersion(value: string): boolean {
  return PACKAGE_VERSION_PATTERN.test(value)
    && !value.includes('..')
    && !value.includes('#');
}

export function isAllowedPackageTarballUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:'
      && !parsed.username
      && !parsed.password
      && (parsed.port === '' || parsed.port === '443')
      && ALLOWED_TARBALL_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function isSafePackageArchivePath(value: string): boolean {
  if (!value || value.includes('\0')) return false;
  const normalized = value.replaceAll('\\', '/');
  if (normalized.startsWith('/') || /^[A-Za-z]:\//.test(normalized)) return false;
  const segments = normalized.split('/').filter(Boolean);
  if (segments.some(segment => segment === '.' || segment === '..')) return false;
  return segments[0] === 'package';
}

export function isSafePackageArchiveEntry(
  entryPath: string,
  entryType: string | undefined,
  entrySize: number | undefined,
): boolean {
  const normalizedType = entryType?.toLowerCase();
  return isSafePackageArchivePath(entryPath)
    && normalizedType !== 'symboliclink'
    && normalizedType !== 'symlink'
    && normalizedType !== 'link'
    && normalizedType !== 'hardlink'
    && (entrySize === undefined
      || (Number.isSafeInteger(entrySize) && entrySize >= 0 && entrySize <= MAX_ARCHIVE_ENTRY_BYTES));
}

/**
 * Some registry packages created on macOS contain AppleDouble metadata files.
 * They are not FHIR package content, but can be safely filtered instead of
 * rejecting the otherwise valid package. Keep the allowance narrow and never
 * extract these entries.
 */
export function isIgnorablePackageArchiveMetadata(
  entryPath: string,
  entryType: string | undefined,
  entrySize: number | undefined,
): boolean {
  if (!entryPath || entryPath.includes('\0')) return false;
  const normalized = entryPath.replaceAll('\\', '/');
  if (normalized.startsWith('/') || /^[A-Za-z]:\//.test(normalized)) return false;
  const segments = normalized.split('/').filter(Boolean);
  if (segments.some(segment => segment === '.' || segment === '..')) return false;
  const normalizedType = entryType?.toLowerCase();
  if (normalizedType && normalizedType !== 'file') return false;
  if (
    entrySize !== undefined
    && (!Number.isSafeInteger(entrySize) || entrySize < 0 || entrySize > 1024 * 1024)
  ) {
    return false;
  }
  const basename = segments.at(-1) ?? '';
  return basename.startsWith('._') || segments[0] === '__MACOSX';
}

export function resolvePackageSizeLimit(value?: number): number | null {
  if (value === undefined) return DEFAULT_MAX_PACKAGE_BYTES;
  return Number.isSafeInteger(value) && value > 0 && value <= HARD_MAX_PACKAGE_BYTES
    ? value
    : null;
}

/**
 * Package identifiers and Canonicals can be tenant-specific in enterprise
 * deployments. Keep them out of logs while retaining a stable correlation
 * key that is useful during incident analysis.
 */
export function packageReferenceMetadata(packageId: string, version?: string): {
  packageRef: string;
} {
  return {
    packageRef: fingerprint(`${packageId}#${version ?? 'latest'}`),
  };
}

export function packageTargetMetadata(value: string): { targetRef: string } {
  return { targetRef: fingerprint(value) };
}

/**
 * Never forward arbitrary exception text or stacks from registry responses,
 * archive parsers, or filesystem operations. Those values may contain URLs,
 * local paths, credentials, or attacker-controlled archive metadata.
 */
export function packageErrorMetadata(error: unknown): {
  kind: 'abort' | 'filesystem' | 'network' | 'syntax' | 'unknown';
  code?: string;
} {
  if (error instanceof SyntaxError) return { kind: 'syntax' };
  if (error instanceof TypeError) return { kind: 'network' };

  if (error && typeof error === 'object') {
    const candidate = error as { name?: unknown; code?: unknown };
    if (candidate.name === 'AbortError') return { kind: 'abort' };
    if (typeof candidate.code === 'string' && SAFE_ERROR_CODE_PATTERN.test(candidate.code)) {
      return { kind: 'filesystem', code: candidate.code };
    }
  }

  return { kind: 'unknown' };
}

function fingerprint(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

export interface PackageManifest {
  name: string;
  'dist-tags': {
    latest?: string;
    [key: string]: string | undefined;
  };
  versions: Record<string, PackageVersion>;
}

export interface PackageVersion {
  name: string;
  version: string;
  description?: string;
  dist: {
    tarball: string;
    shasum?: string;
  };
  fhirVersion?: string | string[];
  dependencies?: Record<string, string>;
}

export interface PackageInfo {
  packageId: string;
  version: string;
  tarballUrl: string;
  fhirVersion?: string | string[];
}

export async function readResponseBodyBounded(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Buffer | null> {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const onAbort = () => {
    void reader.cancel(signal?.reason).catch(() => undefined);
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    if (signal?.aborted) throw signal.reason ?? new Error('Response body read aborted');
    while (true) {
      const { done, value } = await reader.read();
      if (signal?.aborted) throw signal.reason ?? new Error('Response body read aborted');
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }

  return Buffer.concat(chunks.map(chunk => Buffer.from(chunk)), total);
}

export function isPackageManifestFor(value: unknown, packageId: string): value is PackageManifest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const manifest = value as Partial<PackageManifest>;
  return manifest.name === packageId
    && Boolean(manifest['dist-tags'])
    && typeof manifest['dist-tags'] === 'object'
    && !Array.isArray(manifest['dist-tags'])
    && Boolean(manifest.versions)
    && typeof manifest.versions === 'object'
    && !Array.isArray(manifest.versions);
}

interface CachedManifest {
  data: PackageManifest;
  timestamp: number;
}

export interface PackageManifestCacheStats {
  size: number;
  maxSize: number;
  packageIds: string[];
  hits: number;
  misses: number;
  evictions: number;
  staleEvictions: number;
}

export class PackageManifestCache {
  private readonly cache = new Map<string, CachedManifest>();
  private readonly maxCacheEntries: number;
  private readonly cacheTTL: number;
  private cacheHits = 0;
  private cacheMisses = 0;
  private cacheEvictions = 0;
  private staleEvictions = 0;

  constructor(maxCacheEntries = 128, cacheTTL = 60 * 60 * 1000) {
    this.maxCacheEntries = normalizePositiveInteger(maxCacheEntries, 128, 4096);
    this.cacheTTL = normalizePositiveInteger(cacheTTL, 60 * 60 * 1000, 24 * 60 * 60 * 1000);
  }

  get(packageId: string): PackageManifest | null {
    const cached = this.cache.get(packageId);
    if (cached && Date.now() - cached.timestamp < this.cacheTTL) {
      this.cache.delete(packageId);
      this.cache.set(packageId, cached);
      this.cacheHits++;
      return structuredClone(cached.data);
    }

    if (cached) {
      this.cache.delete(packageId);
      this.staleEvictions++;
    }
    this.cacheMisses++;
    return null;
  }

  set(packageId: string, manifest: PackageManifest): void {
    this.cache.delete(packageId);
    while (this.cache.size >= this.maxCacheEntries) {
      const oldestKey = this.cache.keys().next().value;
      if (!oldestKey) break;
      this.cache.delete(oldestKey);
      this.cacheEvictions++;
    }
    this.cache.set(packageId, { data: structuredClone(manifest), timestamp: Date.now() });
  }

  clear(): void {
    this.cache.clear();
  }

  getStats(): PackageManifestCacheStats {
    return {
      size: this.cache.size,
      maxSize: this.maxCacheEntries,
      packageIds: Array.from(this.cache.keys()),
      hits: this.cacheHits,
      misses: this.cacheMisses,
      evictions: this.cacheEvictions,
      staleEvictions: this.staleEvictions,
    };
  }
}

function normalizePositiveInteger(value: number, fallback: number, maximum: number): number {
  return Number.isSafeInteger(value) && value > 0
    ? Math.min(value, maximum)
    : fallback;
}

function getLatestManifestVersion(manifest: PackageManifest): string | null {
  const versions = Object.keys(manifest.versions)
    .filter(version => isManifestVersion(manifest, version));
  if (versions.length === 0) return null;

  const stableVersions = versions.filter(version => !version.includes('-'));
  const candidates = stableVersions.length > 0 ? stableVersions : versions;
  return candidates.sort((left, right) => compareVersions(right, left))[0];
}

function normalizeShortSemverVersion(version: string): string {
  const match = version.match(/^(\d+)\.(\d+)$/);
  return match ? `${match[1]}.${match[2]}.0` : version;
}

export function resolvePackageManifestVersion(
  manifest: PackageManifest,
  requestedVersion?: string,
): string | null {
  if (requestedVersion) {
    if (isManifestVersion(manifest, requestedVersion)) return requestedVersion;

    const normalizedVersion = normalizeShortSemverVersion(requestedVersion);
    if (
      normalizedVersion !== requestedVersion
      && isManifestVersion(manifest, normalizedVersion)
    ) {
      return normalizedVersion;
    }
    return null;
  }

  const taggedLatest = manifest['dist-tags'].latest;
  if (
    taggedLatest
    && isManifestVersion(manifest, taggedLatest)
  ) {
    return taggedLatest;
  }
  return getLatestManifestVersion(manifest);
}

function isManifestVersion(manifest: PackageManifest, version: string): boolean {
  const entry = manifest.versions[version];
  return isSafePackageVersion(version)
    && entry?.name === manifest.name
    && entry.version === version;
}

interface ActiveOperation {
  force: boolean;
  shareable: boolean;
  promise: Promise<unknown>;
}

export class ForceAwareOperationLocks {
  private readonly active = new Map<string, ActiveOperation>();

  async run<T>(
    key: string,
    force: boolean,
    operation: () => Promise<T>,
  ): Promise<T> {
    const pending = this.active.get(key);
    if (pending) {
      if (pending.shareable && (!force || pending.force)) {
        return pending.promise as Promise<T>;
      }
      await pending.promise.catch(() => undefined);
      if (this.active.get(key) === pending) this.active.delete(key);
      return this.run(key, force, operation);
    }

    const current: ActiveOperation = {
      force,
      shareable: true,
      promise: Promise.resolve().then(operation),
    };
    this.active.set(key, current);
    try {
      return await current.promise as T;
    } finally {
      if (this.active.get(key) === current) this.active.delete(key);
    }
  }

  async runExclusive<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const pending = this.active.get(key);
    if (pending) {
      await pending.promise.catch(() => undefined);
      if (this.active.get(key) === pending) this.active.delete(key);
      return this.runExclusive(key, operation);
    }

    const current: ActiveOperation = {
      force: true,
      shareable: false,
      promise: Promise.resolve().then(operation),
    };
    this.active.set(key, current);
    try {
      return await current.promise as T;
    } finally {
      if (this.active.get(key) === current) this.active.delete(key);
    }
  }
}

/**
 * Conformance resources an installed package ships among its examples: CPG
 * keeps the code systems and profiles its examples use (`chf-codes`,
 * `chf-egfr`) in `package/example` only. The reference validator loads every
 * folder of a package it installs, so these definitions exist for it. Callers
 * consult them only for a canonical that no package root declares.
 */
export type ExampleFolderDeclaration = { file: string; resourceType: string; url: string; version?: string };

const INDEXED_TYPES = new Set(['CodeSystem', 'ValueSet', 'StructureDefinition']);
const MAX_CACHED_DIRECTORY_SETS = 16;
const PACKAGE_READ_CONCURRENCY = 32;

const cachedIndexes = new Map<string, Promise<Map<string, ExampleFolderDeclaration[]>>>();

export async function exampleFolderDeclarations(
  directories: readonly string[],
  resourceType: string,
  canonical: string,
): Promise<ExampleFolderDeclaration[]> {
  return (await exampleFolderIndex(directories)).get(`${resourceType}|${canonical.split('|')[0]}`) ?? [];
}

export async function readExampleFolderResource<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

/** Rebuilt when a store gains or loses a package, which changes its mtime. */
async function exampleFolderIndex(directories: readonly string[]): Promise<Map<string, ExampleFolderDeclaration[]>> {
  const normalized = [...new Set(directories.map(directory => path.resolve(directory)))].sort();
  const stamps = await Promise.all(normalized.map(directory =>
    fs.stat(directory).then(stat => `${directory}@${stat.mtimeMs}`, () => `${directory}@-`)));
  const key = stamps.join('\n');
  const existing = cachedIndexes.get(key);
  if (existing) {
    cachedIndexes.delete(key);
    cachedIndexes.set(key, existing);
    return existing;
  }
  const index = buildIndex(normalized);
  cachedIndexes.set(key, index);
  while (cachedIndexes.size > MAX_CACHED_DIRECTORY_SETS) {
    const oldest = cachedIndexes.keys().next().value;
    if (oldest === undefined) break;
    cachedIndexes.delete(oldest);
  }
  return index;
}

async function buildIndex(directories: readonly string[]): Promise<Map<string, ExampleFolderDeclaration[]>> {
  const index = new Map<string, ExampleFolderDeclaration[]>();
  const folders: string[] = [];
  for (const directory of directories) {
    const packages = await fs.readdir(directory).catch(() => [] as string[]);
    for (const packageName of packages.sort()) {
      folders.push(path.join(directory, packageName, 'package', 'example'));
    }
  }
  for (let offset = 0; offset < folders.length; offset += PACKAGE_READ_CONCURRENCY) {
    const chunk = folders.slice(offset, offset + PACKAGE_READ_CONCURRENCY);
    const results = await Promise.all(chunk.map(readFolderIndex));
    for (const declarations of results) {
      for (const declaration of declarations) {
        const key = `${declaration.resourceType}|${declaration.url}`;
        const existing = index.get(key);
        if (existing) existing.push(declaration);
        else index.set(key, [declaration]);
      }
    }
  }
  return index;
}

async function readFolderIndex(folder: string): Promise<ExampleFolderDeclaration[]> {
  const parsed = await readExampleFolderResource<{ files?: Array<Record<string, unknown>> }>(
    path.join(folder, '.index.json'),
  );
  return (parsed?.files ?? []).flatMap(entry => {
    const { filename, resourceType, url, version } = entry;
    return typeof filename === 'string' && typeof url === 'string'
      && typeof resourceType === 'string' && INDEXED_TYPES.has(resourceType)
      ? [{ file: path.join(folder, filename), resourceType, url, ...(typeof version === 'string' ? { version } : {}) }]
      : [];
  });
}

export function isPreReleasePackageVersion(version: string | undefined): boolean {
  return typeof version === 'string' && version.includes('-');
}

export function isSafeInstalledPackageDirectoryName(value: string): boolean {
  const parts = value.split('#');
  return parts.length === 2
    && isSafePackageId(parts[0])
    && isSafePackageVersion(parts[1]);
}

export function resolveContainedPackagePath(cachePath: string, packageId: string, version: string): string {
  const root = path.resolve(cachePath);
  const target = path.resolve(root, `${packageId}#${version}`);
  if (path.dirname(target) !== root) throw new Error('Package path escapes the cache root');
  return target;
}

export function resolveContainedTemporaryPath(cachePath: string, packageId: string): string {
  const root = path.resolve(cachePath);
  const target = path.resolve(root, `.temp-${packageId}-`);
  if (path.dirname(target) !== root) throw new Error('Temporary package path escapes the cache root');
  return target;
}

export interface PackageDownloadOptions {
  /** @deprecated Configure the cache path on PackageDownloader instead. */
  cachePath?: string;
  force?: boolean;
  maxPackageSize?: number;
}

export interface ResolvedPackageDownloadOptions {
  force: boolean;
  maxPackageSize: number;
}

export type PackageDownloadRequestResolution =
  | {
    accepted: true;
    lockKey: string;
    options: ResolvedPackageDownloadOptions;
  }
  | {
    accepted: false;
    error: string;
  };

export function resolvePackageDownloadRequest(
  packageId: string,
  version: string | undefined,
  configuredCachePath: string,
  options: PackageDownloadOptions,
): PackageDownloadRequestResolution {
  if (!isValidPackageReference(packageId, version)) {
    return { accepted: false, error: 'Invalid package identifier or version' };
  }
  if (!matchesConfiguredCachePath(options.cachePath, configuredCachePath)) {
    return {
      accepted: false,
      error: 'Per-call cache path does not match downloader cache path',
    };
  }

  const maxPackageSize = resolvePackageSizeLimit(options.maxPackageSize);
  if (maxPackageSize === null) {
    return { accepted: false, error: 'Invalid package size limit' };
  }

  return {
    accepted: true,
    lockKey: `${packageId}#${version || 'latest'}`,
    options: {
      force: options.force === true,
      maxPackageSize,
    },
  };
}

export function isValidPackageReference(
  packageId: string,
  version?: string,
): boolean {
  return isSafePackageId(packageId)
    && (version === undefined || isSafePackageVersion(version));
}

export function resolvePackageInstallationTarget(
  configuredCachePath: string,
  requestedPackageId: string,
  registryPackageId: string,
  targetVersion: string,
): string {
  if (
    registryPackageId !== requestedPackageId
    || !isSafePackageId(registryPackageId)
    || !isSafePackageVersion(targetVersion)
  ) {
    throw new Error('Registry returned an invalid package identity');
  }
  return resolveContainedPackagePath(
    configuredCachePath,
    requestedPackageId,
    targetVersion,
  );
}

export function getDefaultPackageCachePath(): string {
  const home = homedir();
  return home ? path.join(home, '.fhir', 'packages') : '/tmp/fhir-packages';
}

function matchesConfiguredCachePath(
  requestedCachePath: string | undefined,
  configuredCachePath: string,
): boolean {
  return requestedCachePath === undefined
    || (
      typeof requestedCachePath === 'string'
      && path.resolve(requestedCachePath) === path.resolve(configuredCachePath)
    );
}
