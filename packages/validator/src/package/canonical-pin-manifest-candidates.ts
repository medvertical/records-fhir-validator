import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { BoundedLruCache } from '../cache/bounded-lru-cache.js';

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
  entries: CachedCandidateEntry[];
}

const MAX_PACKAGE_INDEX_BYTES = 8 * 1024 * 1024;
const STORE_MANIFEST_CACHE_LIMIT = 32;
const storeManifestCache = new BoundedLruCache<string, CachedStoreManifests>(STORE_MANIFEST_CACHE_LIMIT);

/** Clears the stat-validated package.json manifest candidate cache. */
export function clearInstalledManifestCandidateCache(): void {
  storeManifestCache.clear();
}

/** Required-resolution metadata is checked from actual files; unreadable copies retain their precedence. */
export async function readInstalledManifestCandidates(storeDirs: readonly string[]): Promise<PackageManifestCandidate[]> {
  const candidates: PackageManifestCandidate[] = [];
  for (const [storeRank, storeDir] of storeDirs.entries()) {
    let storeSignature: string;
    try {
      const stats = await fs.stat(storeDir, { bigint: true });
      if (!stats.isDirectory()) {
        await fs.readdir(storeDir);
        continue;
      }
      storeSignature = `${stats.dev}:${stats.ino}:${stats.mtimeNs}:${stats.ctimeNs}`;
    } catch (error: unknown) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') continue;
      throw error;
    }

    const cached = storeManifestCache.get(storeDir);
    if (cached && cached.storeSignature === storeSignature) {
      const validated = await revalidateCachedStore(cached);
      if (validated) {
        for (const item of validated) candidates.push(materializeCandidate(item.candidate, storeRank));
        continue;
      }
    }

    let entries: string[];
    try { entries = (await fs.readdir(storeDir)).sort(); }
    catch (error: unknown) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') continue;
      throw error;
    }
    const cachedEntries: CachedCandidateEntry[] = [];
    for (let offset = 0; offset < entries.length; offset += 8) {
      const chunk = await Promise.all(entries.slice(offset, offset + 8).map(entry =>
        readCandidateRecord(storeDir, entry)));
      for (const record of chunk) {
        if (!record) continue;
        cachedEntries.push(record);
        candidates.push(materializeCandidate(record.candidate, storeRank));
      }
    }
    storeManifestCache.set(storeDir, { storeSignature, entries: cachedEntries });
  }
  return candidates;
}

async function revalidateCachedStore(cached: CachedStoreManifests): Promise<CachedCandidateEntry[] | null> {
  const updated: CachedCandidateEntry[] = new Array(cached.entries.length);
  for (let offset = 0; offset < cached.entries.length; offset += 16) {
    const chunk = cached.entries.slice(offset, offset + 16);
    const results = await Promise.all(chunk.map(async item => {
      const [packageDirSignature, manifestSignature, rootDirSignature] = await Promise.all([
        safeStatSignature(item.packageDirectory, true),
        safeStatSignature(item.manifestPath, false),
        item.isSubdirPackage ? Promise.resolve(item.rootDirSignature) : safeStatSignature(item.rootDirectory, true),
      ]);
      if (packageDirSignature === item.packageDirSignature
        && manifestSignature === item.manifestSignature
        && rootDirSignature === item.rootDirSignature) {
        return item;
      }
      const refreshed = await readCandidateRecord(path.dirname(item.rootDirectory), item.entry);
      return refreshed ?? null;
    }));
    for (let idx = 0; idx < results.length; idx++) {
      const item = results[idx];
      if (!item) return null;
      updated[offset + idx] = item;
    }
  }
  cached.entries = updated;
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
