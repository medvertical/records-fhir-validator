import fsSync, { promises as fs, type FSWatcher } from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';

export interface PackageRef {
  name: string;
  version: string;
}

export interface InstalledPackageManifest {
  ref: PackageRef;
  canonical: string | null;
  fhirVersions: string[];
  dependencies: PackageRef[];
  storeRank: number;
  packageDirectory?: string;
}

export interface UnavailablePackageManifest {
  ref: PackageRef;
  storeRank: number;
  packageDirectory: string;
  unavailableCause: 'manifest-unreadable' | 'manifest-invalid' | 'manifest-identity-mismatch';
}
export type PackageManifestCandidate = InstalledPackageManifest | UnavailablePackageManifest;

type CachedManifestBody =
  | Omit<InstalledPackageManifest, 'storeRank'>
  | Omit<UnavailablePackageManifest, 'storeRank'>;

interface CachedCandidateEntry {
  entry: string;
  ref: PackageRef;
  rootDirectory: string;
  packageDirectory: string;
  isSubdirPackage: boolean;
  rootDirSignature: string | null;
  packageDirSignature: string | null;
  manifestPath: string;
  manifestSignature: string | null;
  candidate: CachedManifestBody;
}

interface CachedStoreManifests {
  storeSignature: string;
  watchTarget: string;
  entries: CachedCandidateEntry[];
  watcher: FSWatcher | null;
  watcherDirty: boolean;
  watchUnavailable: boolean;
}

const MAX_PACKAGE_INDEX_BYTES = 8 * 1024 * 1024;
const STORE_MANIFEST_CACHE_LIMIT = 32;
const WATCH_FAST_PATH_MIN_PACKAGES = 16;
const storeManifestCache = new Map<string, CachedStoreManifests>();
let storeManifestCacheGeneration = 0;

/** Clears the stat-validated package.json manifest candidate cache and closes active watchers. */
export function clearInstalledManifestCandidateCache(): void {
  storeManifestCacheGeneration++;
  for (const cached of storeManifestCache.values()) closeStoreWatcher(cached);
  storeManifestCache.clear();
}

function closeStoreWatcher(cached: CachedStoreManifests): void {
  const watcher = cached.watcher;
  cached.watcher = null;
  if (!watcher) return;
  try { watcher.close(); } catch { /* ignore already-closed watchers */ }
}

function getCachedStore(storeDir: string): CachedStoreManifests | undefined {
  const cached = storeManifestCache.get(storeDir);
  if (!cached) return undefined;
  storeManifestCache.delete(storeDir);
  storeManifestCache.set(storeDir, cached);
  return cached;
}

function discardCachedStore(storeDir: string): void {
  const existing = storeManifestCache.get(storeDir);
  if (!existing) return;
  storeManifestCache.delete(storeDir);
  closeStoreWatcher(existing);
}

function retainCachedStore(storeDir: string, entry: CachedStoreManifests): void {
  discardCachedStore(storeDir);
  storeManifestCache.set(storeDir, entry);
  while (storeManifestCache.size > STORE_MANIFEST_CACHE_LIMIT) {
    const oldestKey = storeManifestCache.keys().next().value;
    if (oldestKey === undefined) break;
    discardCachedStore(oldestKey);
  }
}

function attachStoreWatcher(watchTarget: string, cached: CachedStoreManifests): void {
  if (cached.entries.length <= WATCH_FAST_PATH_MIN_PACKAGES || cached.watchUnavailable) return;
  closeStoreWatcher(cached);
  try {
    // Subdirectory package.json edits require recursive watching; if the host platform
    // does not support recursive fs.watch, catch falls back to synchronous stat validation.
    const options = { persistent: false, recursive: true };
    const invalidate = (unavailable: boolean): void => {
      cached.watcherDirty = true;
      if (unavailable) cached.watchUnavailable = true;
      if (cached.watcher === watcher) closeStoreWatcher(cached);
    };
    const watcher = fsSync.watch(watchTarget, options, () => invalidate(false));
    watcher.on('error', () => invalidate(true));
    cached.watcher = watcher;
    cached.watcherDirty = false;
  } catch {
    cached.watcher = null;
    cached.watcherDirty = true;
    cached.watchUnavailable = true;
  }
}

async function readStoreDirectorySignature(storeDir: string): Promise<string | null> {
  try {
    const stats = await fs.stat(storeDir, { bigint: true });
    return stats.isDirectory() ? `${stats.dev}:${stats.ino}:${stats.mtimeNs}:${stats.ctimeNs}` : null;
  } catch { return null; }
}

/** Required-resolution metadata is checked from actual files; unreadable copies retain their precedence. */
export async function readInstalledManifestCandidates(storeDirs: readonly string[]): Promise<PackageManifestCandidate[]> {
  const candidates: PackageManifestCandidate[] = [];
  const generation = storeManifestCacheGeneration;
  for (const [storeRank, storeDir] of storeDirs.entries()) {
    let storeSignature: string;
    try {
      const stats = await fs.stat(storeDir, { bigint: true });
      if (!stats.isDirectory()) { discardCachedStore(storeDir); await fs.readdir(storeDir); continue; }
      storeSignature = `${stats.dev}:${stats.ino}:${stats.mtimeNs}:${stats.ctimeNs}`;
    } catch (error: unknown) {
      discardCachedStore(storeDir);
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') continue;
      throw error;
    }

    const cached = getCachedStore(storeDir);
    if (cached && cached.storeSignature === storeSignature) {
      if (cached.watcher !== null && !cached.watcherDirty) {
        for (const item of cached.entries) candidates.push(materializeCandidate(item.candidate, storeRank));
        continue;
      }
      const validated = await revalidateCachedStore(cached);
      if (validated) {
        if (generation === storeManifestCacheGeneration && storeManifestCache.get(storeDir) === cached) {
          cached.entries = validated;
          if (cached.watcherDirty && !cached.watchUnavailable && validated.length > WATCH_FAST_PATH_MIN_PACKAGES) {
            const currentSignature = await readStoreDirectorySignature(storeDir);
            if (generation === storeManifestCacheGeneration && storeManifestCache.get(storeDir) === cached) {
              if (currentSignature === storeSignature) attachStoreWatcher(cached.watchTarget, cached);
              else discardCachedStore(storeDir);
            }
          }
        }
        for (const item of validated) candidates.push(materializeCandidate(item.candidate, storeRank));
        continue;
      }
      discardCachedStore(storeDir);
    }

    let entries: string[];
    try { entries = (await fs.readdir(storeDir)).sort(); }
    catch (error: unknown) {
      discardCachedStore(storeDir);
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') continue;
      throw error;
    }
    const cachedEntries: CachedCandidateEntry[] = [];
    for (let offset = 0; offset < entries.length; offset += 8) {
      const chunk = await Promise.all(entries.slice(offset, offset + 8).map(entry => readCandidateRecord(storeDir, entry)));
      for (const record of chunk) {
        if (!record) continue;
        cachedEntries.push(record);
        candidates.push(materializeCandidate(record.candidate, storeRank));
      }
    }
    if (generation === storeManifestCacheGeneration) {
      await cacheScannedStore(storeDir, storeSignature, cachedEntries, generation);
    }
  }
  return candidates;
}

async function cacheScannedStore(
  storeDir: string, storeSignature: string, entries: CachedCandidateEntry[], generation: number,
): Promise<void> {
  let watchTarget = storeDir;
  let finalSignature: string | null = storeSignature;
  if (entries.length > WATCH_FAST_PATH_MIN_PACKAGES) {
    try { watchTarget = await fs.realpath(storeDir); } catch { watchTarget = storeDir; }
    finalSignature = await readStoreDirectorySignature(storeDir);
  }
  if (generation !== storeManifestCacheGeneration || finalSignature !== storeSignature) {
    discardCachedStore(storeDir);
    return;
  }
  const record: CachedStoreManifests = {
    storeSignature, watchTarget, entries, watcher: null, watcherDirty: false, watchUnavailable: false,
  };
  attachStoreWatcher(watchTarget, record);
  retainCachedStore(storeDir, record);
}

async function revalidateCachedStore(cached: CachedStoreManifests): Promise<CachedCandidateEntry[] | null> {
  const updated: CachedCandidateEntry[] = new Array(cached.entries.length);
  for (let offset = 0; offset < cached.entries.length; offset += 16) {
    const chunk = cached.entries.slice(offset, offset + 16);
    const results = await Promise.all(chunk.map(async item => {
      const [packageDirSignature, manifestSignature] = await Promise.all([
        safeStatSignature(item.packageDirectory, true),
        safeStatSignature(item.manifestPath, false),
      ]);
      const rootDirSignature = item.isSubdirPackage ? item.rootDirSignature : packageDirSignature;
      if (packageDirSignature === item.packageDirSignature
        && manifestSignature === item.manifestSignature
        && rootDirSignature === item.rootDirSignature) {
        return item;
      }
      return await readCandidateRecord(path.dirname(item.rootDirectory), item.entry) ?? null;
    }));
    for (let idx = 0; idx < results.length; idx++) {
      const item = results[idx];
      if (!item) return null;
      updated[offset + idx] = item;
    }
  }
  return updated;
}

async function readCandidateRecord(storeDir: string, entry: string): Promise<CachedCandidateEntry | null> {
  const ref = parsePackageDirName(entry);
  if (!ref) return null;
  const rootDirectory = path.join(storeDir, entry);
  let packageDirectory = path.join(rootDirectory, 'package');
  let isSubdirPackage = true;
  let packageDirSignature = await safeStatSignature(packageDirectory, true);
  let rootDirSignature: string | null = null;
  if (packageDirSignature === null) {
    try {
      await fs.stat(packageDirectory);
    } catch (error: unknown) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
        packageDirectory = rootDirectory;
        isSubdirPackage = false;
        packageDirSignature = await safeStatSignature(packageDirectory, true);
        rootDirSignature = packageDirSignature;
      }
    }
  }
  const manifestPath = path.join(packageDirectory, 'package.json');
  const { candidate, manifestSignature } = await readVerifiedPackageManifest(packageDirectory, manifestPath, ref);
  return {
    entry,
    ref,
    rootDirectory,
    packageDirectory,
    isSubdirPackage,
    rootDirSignature,
    packageDirSignature,
    manifestPath,
    manifestSignature,
    candidate,
  };
}

function materializeCandidate(candidate: CachedManifestBody, storeRank: number): PackageManifestCandidate {
  if ('unavailableCause' in candidate) {
    return { ...candidate, ref: { ...candidate.ref }, storeRank };
  }
  return {
    ...candidate,
    ref: { ...candidate.ref },
    fhirVersions: [...candidate.fhirVersions],
    dependencies: candidate.dependencies.map(dependency => ({ ...dependency })),
    storeRank,
  };
}

async function safeStatSignature(targetPath: string, expectDirectory: boolean): Promise<string | null> {
  try {
    const stats = await fs.stat(targetPath, { bigint: true });
    if (expectDirectory ? !stats.isDirectory() : !stats.isFile()) return null;
    return `${stats.dev}:${stats.ino}:${stats.mtimeNs}:${stats.ctimeNs}:${stats.size}`;
  } catch {
    return null;
  }
}

async function readVerifiedPackageManifest(
  packageDirectory: string, file: string, ref: PackageRef,
): Promise<{ candidate: CachedManifestBody; manifestSignature: string | null }> {
  const unavailable = (unavailableCause: UnavailablePackageManifest['unavailableCause']): CachedManifestBody =>
    ({ ref, packageDirectory, unavailableCause });
  let parsed: unknown;
  let manifestSignature: string | null = null;
  try {
    const stat = await fs.stat(file, { bigint: true });
    if (!stat.isFile() || stat.size > BigInt(MAX_PACKAGE_INDEX_BYTES)) {
      return { candidate: unavailable('manifest-unreadable'), manifestSignature };
    }
    manifestSignature = `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}`;
    const bytes = await fs.readFile(file);
    if (bytes.length > MAX_PACKAGE_INDEX_BYTES) return { candidate: unavailable('manifest-unreadable'), manifestSignature };
    parsed = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
  } catch { return { candidate: unavailable('manifest-unreadable'), manifestSignature }; }
  if (!isManifestRecord(parsed)) return { candidate: unavailable('manifest-invalid'), manifestSignature };
  if (parsed.name !== ref.name || parsed.version !== ref.version) {
    return { candidate: unavailable('manifest-identity-mismatch'), manifestSignature };
  }
  const rawDependencies = parsed.dependencies;
  if (rawDependencies !== undefined && (!isManifestRecord(rawDependencies)
    || Object.entries(rawDependencies).some(([name, version]) => !name || typeof version !== 'string' || !version))) {
    return { candidate: unavailable('manifest-invalid'), manifestSignature };
  }
  if (parsed.fhirVersions !== undefined && (!Array.isArray(parsed.fhirVersions)
    || parsed.fhirVersions.some(version => typeof version !== 'string'))) {
    return { candidate: unavailable('manifest-invalid'), manifestSignature };
  }
  return {
    manifestSignature,
    candidate: {
      ref, packageDirectory,
      canonical: typeof parsed.canonical === 'string' && parsed.canonical ? parsed.canonical.replace(/\/+$/, '') : null,
      fhirVersions: (parsed.fhirVersions ?? []) as string[],
      dependencies: Object.entries(rawDependencies ?? {}).map(([name, version]) => ({ name, version: version as string })),
    },
  };
}
function isManifestRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parsePackageDirName(dirName: string): PackageRef | null {
  const separator = dirName.lastIndexOf('#');
  if (separator <= 0 || separator === dirName.length - 1) return null;
  return {
    name: dirName.slice(0, separator),
    version: dirName.slice(separator + 1),
  };
}

const identity = z.string().regex(/^[A-Za-z][A-Za-z0-9-]*(?:\.[A-Za-z][A-Za-z0-9-]*)+#\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/);
const aliasSchema = z.object({ source: identity, requested: identity, resolved: identity,
  reason: z.string().min(1) }).strict();
export type PackageDependencyAlias = z.infer<typeof aliasSchema>;

function ref(identity: string): PackageRef {
  const [name, version] = identity.split('#');
  return { name, version };
}
function key(source: string, requested: string): string { return `${source}\0${requested}`; }

/** Published metadata is retained; only explicitly named dependency edges can be rebound. */
export class PackageDependencyAliases {
  private readonly bindings = new Map<string, Readonly<PackageDependencyAlias>>();

  constructor(aliases: readonly PackageDependencyAlias[] = [], pins: Readonly<Record<string, string>> = {}) {
    for (const alias of z.array(aliasSchema).parse(aliases)) {
      const source = ref(alias.source), requested = ref(alias.requested), resolved = ref(alias.resolved);
      if (requested.name === resolved.name || requested.name.toLowerCase() !== resolved.name
        || resolved.name !== resolved.name.toLowerCase() || source.name !== source.name.toLowerCase()
        || requested.version !== resolved.version || pins[source.name] !== source.version
        || pins[resolved.name] !== resolved.version
        || (Object.hasOwn(pins, requested.name) && pins[requested.name] !== requested.version)) {
        throw new Error('Dependency alias requires a case-only package correction, exact source and unchanged pinned version');
      }
      const identity = key(alias.source, alias.requested);
      if (this.bindings.has(identity)) throw new Error('Duplicate package dependency alias');
      this.bindings.set(identity, Object.freeze(alias));
    }
  }

  resolve(source: PackageRef, dependency: PackageRef, pins: Readonly<Record<string, string>>): PackageRef | undefined {
    const alias = this.bindings.get(key(`${source.name}#${source.version}`, `${dependency.name}#${dependency.version}`));
    if (!alias) return undefined;
    const resolved = ref(alias.resolved);
    return pins[source.name] === source.version && pins[resolved.name] === resolved.version
      && (!Object.hasOwn(pins, dependency.name) || pins[dependency.name] === dependency.version) ? resolved : undefined;
  }
}
