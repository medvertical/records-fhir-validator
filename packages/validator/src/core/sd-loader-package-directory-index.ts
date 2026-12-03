import { promises as fs } from 'node:fs';
import path from 'node:path';
import { BoundedLruCache } from '../cache/bounded-lru-cache.js';
import {
  clearPersistedDirectoryCanonicalsCacheForTesting,
  invalidatePersistedDirectoryCanonicals,
  readPersistedDirectoryCanonicals,
  recordPersistedDirectoryCanonicals,
} from './sd-loader-package-directory-store.js';
import {
  canonicalKeys,
  loadCanonicalUrlsFromPackageIndex,
  readProfileFileIdentityResult,
} from './sd-loader-package-profile-reader.js';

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
