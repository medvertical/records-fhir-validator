import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { logger } from '../logger.js';

export function resolveDefaultBundledProfilesPath(): string | null {
  const fromEnv =
    process.env.FHIR_BUNDLED_PROFILES_PATH ?? process.env.RECORDS_BUNDLED_PROFILES_PATH;
  if (fromEnv) {
    if (process.env.RECORDS_BUNDLED_PROFILES_PATH && !process.env.FHIR_BUNDLED_PROFILES_PATH) {
      logger.warn(
        '[SDLoader] RECORDS_BUNDLED_PROFILES_PATH is deprecated; rename to FHIR_BUNDLED_PROFILES_PATH (will be removed in 0.2.x).',
      );
    }
    return fromEnv;
  }

  try {
    const require = createRequire(import.meta.url);
    const pkgEntry = require.resolve('@records-fhir/bundled-profiles');
    return path.resolve(path.dirname(pkgEntry), 'storage', 'profiles', 'bundled');
  } catch {
    return null;
  }
}

export const UNINDEXED_DIR_CACHE_FILENAME = '.records-unindexed-profile-dirs.json';
const INDEX_VERSION = 2;
const MAX_INDEX_BYTES = 16 * 1024 * 1024;
const MAX_PERSISTED_ENTRIES = 2_048;
const WRITE_DEBOUNCE_MS = 50;

type StoredDirEntry = {
  signature: string;
  urls: Map<string, string[]>;
};

type SerializedDirStore = {
  version: number;
  entries: Array<[string, string, Array<[string, string[]]>]>;
};

type LoadedStore = {
  entries: Map<string, StoredDirEntry>;
  dirty: boolean;
  timer?: ReturnType<typeof setTimeout>;
  writing: Promise<void>;
};

const loadedStores = new Map<string, Promise<LoadedStore>>();

function defaultCacheFilePath(packagePath: string): string | null {
  const tempRoot = path.resolve(os.tmpdir());
  const resolvedPkg = path.resolve(packagePath);
  if (resolvedPkg === tempRoot || resolvedPkg.startsWith(`${tempRoot}${path.sep}`)) return null;
  return path.join(os.homedir(), '.fhir', 'packages', UNINDEXED_DIR_CACHE_FILENAME);
}

function getOrLoadStore(cacheFile: string): Promise<LoadedStore> {
  let pending = loadedStores.get(cacheFile);
  if (!pending) {
    pending = loadStoreFromDisk(cacheFile);
    loadedStores.set(cacheFile, pending);
  }
  return pending;
}

async function loadStoreFromDisk(cacheFile: string): Promise<LoadedStore> {
  const entries = new Map<string, StoredDirEntry>();
  try {
    const stats = await fs.stat(cacheFile);
    if (stats.isFile() && stats.size <= MAX_INDEX_BYTES) {
      const parsed = JSON.parse(await fs.readFile(cacheFile, 'utf8')) as SerializedDirStore;
      if (parsed?.version === INDEX_VERSION && Array.isArray(parsed.entries)) {
        for (const row of parsed.entries) {
          if (!Array.isArray(row) || row.length !== 3) continue;
          const [pkgPath, signature, pairs] = row;
          if (typeof pkgPath !== 'string' || typeof signature !== 'string' || !Array.isArray(pairs)) continue;
          const urls = new Map<string, string[]>();
          let valid = true;
          for (const pair of pairs) {
            if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || !Array.isArray(pair[1])
              || !pair[1].every(item => typeof item === 'string')) {
              valid = false;
              break;
            }
            urls.set(pair[0], pair[1]);
          }
          if (valid) entries.set(pkgPath, { signature, urls });
        }
      }
    }
  } catch { /* absent or unreadable cache starts empty */ }
  return { entries, dirty: false, writing: Promise.resolve() };
}

export async function readPersistedDirectoryCanonicals(
  packagePath: string,
  dirSignature: string,
  cacheFilePath?: string,
): Promise<Map<string, string[]> | null> {
  const resolved = path.resolve(packagePath);
  const targetFile = cacheFilePath ?? defaultCacheFilePath(resolved);
  if (!targetFile) return null;
  const store = await getOrLoadStore(targetFile);
  const entry = store.entries.get(resolved);
  if (!entry || entry.signature !== dirSignature) return null;
  // Return a fresh map copy so callers never share mutable arrays across invalidations.
  return new Map([...entry.urls.entries()].map(([url, files]) => [url, [...files]]));
}

export async function recordPersistedDirectoryCanonicals(
  packagePath: string,
  dirSignature: string,
  urls: ReadonlyMap<string, readonly string[]>,
  cacheFilePath?: string,
): Promise<void> {
  const resolved = path.resolve(packagePath);
  const targetFile = cacheFilePath ?? defaultCacheFilePath(resolved);
  if (!targetFile) return;
  const store = await getOrLoadStore(targetFile);
  store.entries.delete(resolved);
  store.entries.set(resolved, {
    signature: dirSignature,
    urls: new Map([...urls.entries()].map(([url, files]) => [url, [...files]])),
  });
  while (store.entries.size > MAX_PERSISTED_ENTRIES) {
    const oldest = store.entries.keys().next().value;
    if (oldest === undefined) break;
    store.entries.delete(oldest);
  }
  store.dirty = true;
  scheduleFlush(targetFile, store);
}

function scheduleFlush(cacheFile: string, store: LoadedStore): void {
  if (store.timer) return;
  store.timer = setTimeout(() => {
    store.timer = undefined;
    void flushStore(cacheFile, store);
  }, WRITE_DEBOUNCE_MS);
  store.timer.unref?.();
}

async function flushStore(cacheFile: string, store: LoadedStore): Promise<void> {
  store.writing = store.writing.then(async () => {
    if (!store.dirty) return;
    store.dirty = false;
    const serialized: SerializedDirStore = {
      version: INDEX_VERSION,
      entries: [...store.entries.entries()].map(([pkgPath, entry]) => [
        pkgPath,
        entry.signature,
        [...entry.urls.entries()],
      ]),
    };
    try {
      const parentStats = await fs.stat(path.dirname(cacheFile)).catch(() => null);
      if (!parentStats?.isDirectory()) return;
      const tmp = `${cacheFile}.${process.pid}.${randomUUID()}.tmp`;
      try {
        await fs.writeFile(tmp, JSON.stringify(serialized), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
        await fs.rename(tmp, cacheFile);
      } finally {
        await fs.unlink(tmp).catch(() => undefined);
      }
    } catch { /* read-only home or store */ }
  });
  return store.writing;
}

export async function invalidatePersistedDirectoryCanonicals(packagePath: string, cacheFilePath?: string): Promise<void> {
  const resolved = path.resolve(packagePath);
  const targetFile = cacheFilePath ?? defaultCacheFilePath(resolved);
  if (!targetFile || !loadedStores.has(targetFile)) return;
  const store = await loadedStores.get(targetFile)!;
  if (store.entries.delete(resolved)) {
    store.dirty = true;
    scheduleFlush(targetFile, store);
  }
}

export async function flushPersistedDirectoryCanonicals(): Promise<void> {
  for (const [cacheFile, pending] of loadedStores.entries()) {
    const store = await pending;
    if (store.timer) {
      clearTimeout(store.timer);
      store.timer = undefined;
    }
    if (store.dirty) await flushStore(cacheFile, store);
    await store.writing;
  }
}

export function clearPersistedDirectoryCanonicalsCacheForTesting(): void {
  loadedStores.clear();
}
