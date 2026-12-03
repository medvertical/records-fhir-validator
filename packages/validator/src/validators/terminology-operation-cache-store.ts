import { randomUUID } from 'node:crypto';
import * as fsSync from 'node:fs';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export const TERMINOLOGY_OPERATION_CACHE_FILENAME = '.records-tx-operation-cache.json';
const STORE_VERSION = 3;
const MAX_STORE_BYTES = 16 * 1024 * 1024;
const MAX_ENTRIES_PER_NAMESPACE = 5_000;
const WRITE_DEBOUNCE_MS = 100;
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const NOT_RESOLVABLE_TTL_MS = 15 * 60 * 1000;

export type TerminologyCacheNamespace =
  | 'validateCode'
  | 'codeSystemValidateCode'
  | 'subsumes'
  | 'valueSetNotResolvable'
  | 'loinc'
  | 'snomed'
  | 'lateralizable';

const ALL_NAMESPACES: readonly TerminologyCacheNamespace[] = [
  'validateCode',
  'codeSystemValidateCode',
  'subsumes',
  'valueSetNotResolvable',
  'loinc',
  'snomed',
  'lateralizable',
];

type StoredEntry = { cachedAt: number; value: unknown };
type NamespaceMap = Map<string, StoredEntry>;
type LoadedStore = {
  namespaces: Record<TerminologyCacheNamespace, NamespaceMap>;
  dirty: boolean;
  timer?: ReturnType<typeof setTimeout>;
  writing: Promise<void>;
};

let explicitOverride: string | null | undefined;
const loadedStores = new Map<string, LoadedStore>();

function createEmptyNamespaces(): Record<TerminologyCacheNamespace, NamespaceMap> {
  return {
    validateCode: new Map(),
    codeSystemValidateCode: new Map(),
    subsumes: new Map(),
    valueSetNotResolvable: new Map(),
    loinc: new Map(),
    snomed: new Map(),
    lateralizable: new Map(),
  };
}

function ttlFor(namespace: TerminologyCacheNamespace): number {
  return namespace === 'valueSetNotResolvable' ? NOT_RESOLVABLE_TTL_MS : DEFAULT_TTL_MS;
}

function isInsideTmpDir(targetPath: string): boolean {
  const tempRoot = path.resolve(os.tmpdir());
  const resolved = path.resolve(targetPath);
  return resolved === tempRoot || resolved.startsWith(`${tempRoot}${path.sep}`);
}

export function configurePersistentTerminologyOperationCache(filePath: string | null): void {
  explicitOverride = filePath === null ? null : path.resolve(filePath);
  if (explicitOverride) hydrateStoreSync(explicitOverride);
}

export function resetPersistentTerminologyOperationCacheConfigurationForTesting(): void {
  explicitOverride = undefined;
  for (const store of loadedStores.values()) {
    if (store.timer) {
      clearTimeout(store.timer);
      store.timer = undefined;
    }
  }
  loadedStores.clear();
}

export function getPersistentTerminologyOperationCachePath(): string | null {
  if (explicitOverride !== undefined) return explicitOverride;
  if (process.env.RECORDS_PERSIST_TERMINOLOGY_CACHE === 'false') return null;
  const envPath = process.env.RECORDS_PERSIST_TERMINOLOGY_CACHE_PATH?.trim();
  if (envPath) return path.resolve(envPath);
  if (process.env.RECORDS_PERSIST_TERMINOLOGY_CACHE === 'true') {
    const candidate = path.join(os.homedir(), '.fhir', 'packages', TERMINOLOGY_OPERATION_CACHE_FILENAME);
    return isInsideTmpDir(candidate) ? null : candidate;
  }
  return null;
}

function hydrateStoreSync(cacheFile: string): LoadedStore {
  const existing = loadedStores.get(cacheFile);
  if (existing) return existing;

  const namespaces = createEmptyNamespaces();
  const now = Date.now();
  let replaceLegacyStore = false;
  try {
    const stats = fsSync.statSync(cacheFile);
    if (stats.isFile() && stats.size <= MAX_STORE_BYTES) {
      const parsed = JSON.parse(fsSync.readFileSync(cacheFile, 'utf8')) as {
        version?: unknown;
        entries?: Partial<Record<TerminologyCacheNamespace, unknown>>;
      };
      // Older versions could write raw resource display text to disk.
      replaceLegacyStore = parsed?.version === 2;
      if (parsed?.version === STORE_VERSION && parsed.entries && typeof parsed.entries === 'object') {
        for (const namespace of ALL_NAMESPACES) {
          const rows = parsed.entries[namespace];
          if (!Array.isArray(rows)) continue;
          const ttl = ttlFor(namespace);
          const target = namespaces[namespace];
          for (const row of rows) {
            if (!Array.isArray(row) || row.length !== 3) continue;
            const [key, cachedAt, value] = row;
            if (typeof key !== 'string' || typeof cachedAt !== 'number' || !Number.isFinite(cachedAt)) continue;
            if (now - cachedAt > ttl) continue;
            if (target.size >= MAX_ENTRIES_PER_NAMESPACE) {
              const oldest = target.keys().next().value;
              if (oldest !== undefined) target.delete(oldest);
            }
            target.set(key, { cachedAt, value });
          }
        }
      }
    }
  } catch { /* absent or unreadable cache starts empty */ }

  const store: LoadedStore = { namespaces, dirty: replaceLegacyStore, writing: Promise.resolve() };
  loadedStores.set(cacheFile, store);
  if (replaceLegacyStore) scheduleFlush(cacheFile, store);
  return store;
}

export function readPersistentTerminologyEntry<T>(
  namespace: TerminologyCacheNamespace,
  key: string,
): T | undefined {
  const cacheFile = getPersistentTerminologyOperationCachePath();
  if (!cacheFile) return undefined;
  const store = hydrateStoreSync(cacheFile);
  const map = store.namespaces[namespace];
  const entry = map.get(key);
  if (!entry) return undefined;
  if (Date.now() - entry.cachedAt > ttlFor(namespace)) {
    map.delete(key);
    store.dirty = true;
    scheduleFlush(cacheFile, store);
    return undefined;
  }
  map.delete(key);
  map.set(key, entry);
  return entry.value as T;
}

export function writePersistentTerminologyEntry(
  namespace: TerminologyCacheNamespace,
  key: string,
  value: unknown,
): void {
  const cacheFile = getPersistentTerminologyOperationCachePath();
  if (!cacheFile) return;
  const store = hydrateStoreSync(cacheFile);
  const map = store.namespaces[namespace];
  map.delete(key);
  while (map.size >= MAX_ENTRIES_PER_NAMESPACE) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  map.set(key, { cachedAt: Date.now(), value });
  store.dirty = true;
  scheduleFlush(cacheFile, store);
}

export async function clearPersistentTerminologyOperationCache(
  keyPrefix?: string,
  targetNamespaces: readonly TerminologyCacheNamespace[] = ALL_NAMESPACES,
): Promise<void> {
  const cacheFile = getPersistentTerminologyOperationCachePath();
  if (!cacheFile) return;
  const store = hydrateStoreSync(cacheFile);
  let modified = false;
  for (const namespace of targetNamespaces) {
    const map = store.namespaces[namespace];
    if (keyPrefix === undefined) {
      if (map.size > 0) {
        map.clear();
        modified = true;
      }
      continue;
    }
    for (const key of [...map.keys()]) {
      if (key.startsWith(keyPrefix)) {
        map.delete(key);
        modified = true;
      }
    }
  }
  if (modified) {
    store.dirty = true;
    scheduleFlush(cacheFile, store);
  }
}

function scheduleFlush(cacheFile: string, store: LoadedStore): void {
  if (store.timer) return;
  store.timer = setTimeout(() => {
    store.timer = undefined;
    void flushStore(cacheFile, store);
  }, WRITE_DEBOUNCE_MS);
  store.timer.unref?.();
}

function serializeStore(store: LoadedStore): string {
  const now = Date.now();
  const entries = {} as Record<TerminologyCacheNamespace, Array<[string, number, unknown]>>;
  for (const namespace of ALL_NAMESPACES) {
    const ttl = ttlFor(namespace);
    const list: Array<[string, number, unknown]> = [];
    for (const [key, entry] of store.namespaces[namespace].entries()) {
      if (now - entry.cachedAt <= ttl) list.push([key, entry.cachedAt, entry.value]);
    }
    entries[namespace] = list;
  }
  return JSON.stringify({ version: STORE_VERSION, entries });
}

async function flushStore(cacheFile: string, store: LoadedStore): Promise<void> {
  store.writing = store.writing.then(async () => {
    if (!store.dirty) return;
    store.dirty = false;
    const payload = serializeStore(store);
    if (Buffer.byteLength(payload, 'utf8') > MAX_STORE_BYTES) return;
    try {
      const parentStats = await fs.stat(path.dirname(cacheFile)).catch(() => null);
      if (!parentStats?.isDirectory()) return;
      const tmp = `${cacheFile}.${process.pid}.${randomUUID()}.tmp`;
      try {
        await fs.writeFile(tmp, payload, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
        await fs.rename(tmp, cacheFile);
      } finally {
        await fs.unlink(tmp).catch(() => undefined);
      }
    } catch { /* read-only home or cache directory */ }
  });
  return store.writing;
}

export async function flushPersistentTerminologyOperationCache(): Promise<void> {
  for (const [cacheFile, store] of loadedStores.entries()) {
    if (store.timer) {
      clearTimeout(store.timer);
      store.timer = undefined;
    }
    if (store.dirty) await flushStore(cacheFile, store);
    await store.writing;
  }
}
