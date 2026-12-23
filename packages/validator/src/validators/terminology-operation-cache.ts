import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import * as fsSync from 'node:fs';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { recordSnapshotExecutionFailure } from '../core/snapshot-element-merger.js';
import { getProfileSource, getProfileSourceRevision, type ProfileSource, type ProfileSourceContext } from '../persistence/index.js';
import { isRejectedCodeSystemDisplayResult, isVerifiedCodeSystemResult, rejectedCodeSystemDisplayResult, verifiedCodeSystemResult, type CodeSystemValidationResult, type RemoteValueSetValidationResult, type SubsumptionOutcome } from './code-system-validation-evidence.js';
import type { FhirVersion } from './terminology-server-capabilities-probe.js';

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

export interface TerminologySourceSnapshot {
  readonly context: Readonly<ProfileSourceContext> | undefined;
  readonly source: ProfileSource;
  readonly sourceRevision: number;
  readonly resolutionRevision: number;
  readonly packageDirectories: readonly string[] | undefined;
}

/** One terminology graph owns its bound default and its asynchronous request snapshots. */
export class TerminologySourceContexts {
  private readonly active = new AsyncLocalStorage<TerminologySourceSnapshot>();
  private resolutionRevision = 0;
  advanceResolutionRevision(): void { this.resolutionRevision++; }

  private boundContext: Readonly<ProfileSourceContext> | undefined;

  set(context: ProfileSourceContext | undefined): boolean {
    const next = context ? Object.freeze({ ...context }) : undefined;
    const changed = JSON.stringify(next) !== JSON.stringify(this.boundContext);
    this.boundContext = next;
    return changed;
  }

  current(): TerminologySourceSnapshot | undefined { return this.active.getStore(); }

  context(): Readonly<ProfileSourceContext> | undefined {
    const snapshot = this.current();
    return snapshot ? snapshot.context : this.boundContext;
  }

  run<T>(fhirVersion: FhirVersion | undefined, run: () => T): T {
    const parent = this.current();
    if (parent?.context?.terminologySnapshotSha256 && fhirVersion && parent.context.fhirVersion !== fhirVersion) {
      rejectSnapshotScopeChange(parent.context);
    }
    if (parent && (!fhirVersion || parent.context?.fhirVersion === fhirVersion)) return run();
    const context = parent?.context ?? this.boundContext;
    return this.active.run(Object.freeze({
      context: context || fhirVersion ? Object.freeze({ ...context, ...(fhirVersion ? { fhirVersion } : {}) }) : undefined,
      ...this.sourceSnapshot(parent),
    }), run);
  }

  runWith<T>(context: ProfileSourceContext | undefined, run: () => T): T {
    const parent = this.current();
    const bound = parent?.context;
    if (bound?.terminologySnapshotSha256 && (context?.terminologySnapshotSha256 !== bound.terminologySnapshotSha256
      || context?.organizationId !== bound.organizationId || context?.serverId !== bound.serverId
      || context?.fhirVersion !== bound.fhirVersion)) {
      rejectSnapshotScopeChange(bound);
    }
    if (parent && JSON.stringify(context) === JSON.stringify(parent.context)) return run();
    return this.active.run(Object.freeze({
      context: context ? Object.freeze({ ...context }) : undefined,
      ...this.sourceSnapshot(parent),
    }), run);
  }

  private sourceSnapshot(parent?: TerminologySourceSnapshot) {
    const source = parent?.source ?? getProfileSource();
    return {
      source, sourceRevision: parent?.sourceRevision ?? getProfileSourceRevision(),
      resolutionRevision: parent?.resolutionRevision ?? this.resolutionRevision,
      packageDirectories: parent ? parent.packageDirectories
        : source.packageDirectories ? Object.freeze([...source.packageDirectories]) : undefined,
    };
  }

  permitsPlainCache(): boolean {
    const snapshot = this.current();
    return !snapshot || (snapshot.context?.organizationId === undefined
      && !snapshot.source.findCanonicalResource);
  }

  key(key: string): string {
    const snapshot = this.current();
    if (!snapshot) return key;
    const context = snapshot.context;
    return JSON.stringify([snapshot.sourceRevision, snapshot.resolutionRevision, context?.organizationId ?? null,
      context?.serverId ?? null, context?.fhirVersion ?? null, context?.terminologySnapshotSha256 ?? null]) + ':' + key;
  }
}

function rejectSnapshotScopeChange(context: ProfileSourceContext): never {
  const error = Object.assign(new Error('Immutable terminology snapshot scope cannot change during validation'),
    { code: 'TERMINOLOGY_SNAPSHOT_SCOPE_CHANGED' });
  recordSnapshotExecutionFailure(error, context);
  throw error;
}

interface TimedCacheEntry<T> {
  result: T;
  cachedAt: number;
}

const DEFAULT_CACHE_TTL_MS = 120 * 60 * 1000;
const DEFAULT_MAX_CACHE_SIZE = 25_000;

export interface TerminologyTimedLruCacheOptions {
  ttlMs?: number;
  maxSize?: number;
}

export class TerminologyTimedLruCache<T> {
  private readonly entries = new Map<string, TimedCacheEntry<T>>();
  private readonly ttlMs: number;
  private readonly maxSize: number;

  constructor(options?: TerminologyTimedLruCacheOptions) {
    this.ttlMs = options?.ttlMs ?? DEFAULT_CACHE_TTL_MS;
    this.maxSize = options?.maxSize ?? DEFAULT_MAX_CACHE_SIZE;
  }

  get(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (Date.now() - entry.cachedAt > this.ttlMs) {
      this.entries.delete(key);
      return undefined;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.result;
  }

  set(key: string, result: T): void {
    if (this.entries.size >= this.maxSize) {
      const oldest = this.entries.keys().next().value;
      if (oldest) this.entries.delete(oldest);
    }
    this.entries.set(key, { result, cachedAt: Date.now() });
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }

  keys(): IterableIterator<string> {
    return this.entries.keys();
  }
}

type CachedSubsumption = Exclude<SubsumptionOutcome, 'unknown'>;
type PersistedCodeSystemEnvelope = {
  value: CodeSystemValidationResult;
  verified?: boolean;
  rejectedDisplay?: boolean;
};

function wrapCodeSystemEntry(result: CodeSystemValidationResult): PersistedCodeSystemEnvelope {
  return {
    value: result,
    verified: isVerifiedCodeSystemResult(result),
    rejectedDisplay: isRejectedCodeSystemDisplayResult(result),
  };
}

function unwrapCodeSystemEntry(envelope: PersistedCodeSystemEnvelope | undefined): CodeSystemValidationResult | undefined {
  const value = envelope?.value;
  if (!value || typeof value.valid !== 'boolean') return undefined;
  if (envelope.verified === true) verifiedCodeSystemResult(value);
  if (envelope.rejectedDisplay === true) rejectedCodeSystemDisplayResult(value);
  return value;
}

/** Mutable remote-operation cache owned by one terminology client graph. */
export class TerminologyOperationCache {
  private sourceContexts: TerminologySourceContexts | undefined;
  bindSourceContexts(contexts: TerminologySourceContexts): void { this.sourceContexts = contexts; }
  contextKey(key: string): string { return this.key(key); }
  private key(key: string): string { return this.sourceContexts?.key(key) ?? key; }

  private persistentKey(key: string): string | null {
    const snapshot = this.sourceContexts?.current();
    const context = snapshot ? snapshot.context : this.sourceContexts?.context();
    if (context?.terminologySnapshotSha256) return null;
    return `${JSON.stringify([
      context?.organizationId ?? null,
      context?.serverId ?? null,
      context?.fhirVersion ?? null,
    ])}:${createHash('sha256').update(key).digest('hex')}`;
  }

  private readonly codeSystemValidateCode = new TerminologyTimedLruCache<CodeSystemValidationResult>();
  private readonly subsumes = new TerminologyTimedLruCache<{ outcome: CachedSubsumption; scope: string }>();
  private readonly validateCode = new TerminologyTimedLruCache<RemoteValueSetValidationResult>();
  private readonly valueSetNotResolvable = new TerminologyTimedLruCache<boolean>({ ttlMs: 15 * 60 * 1000, maxSize: 5_000 });

  getCodeSystemValidateCode(key: string): CodeSystemValidationResult | undefined {
    const scopedKey = this.key(key);
    const cached = this.codeSystemValidateCode.get(scopedKey);
    if (cached !== undefined) return cached;
    const pKey = this.persistentKey(key);
    if (!pKey) return undefined;
    const persisted = readPersistentTerminologyEntry<PersistedCodeSystemEnvelope>('codeSystemValidateCode', pKey);
    const unwrapped = unwrapCodeSystemEntry(persisted);
    if (unwrapped !== undefined) this.codeSystemValidateCode.set(scopedKey, unwrapped);
    return unwrapped;
  }

  storeCodeSystemValidateCode(key: string, result: CodeSystemValidationResult): void {
    this.codeSystemValidateCode.set(this.key(key), result);
    // Keep responses carrying input-derived diagnostics or displays in memory.
    const outcomeFields = ['valid', 'reason', 'inactive', 'incompleteCodeSystem'];
    if (result.reason === 'server-failure' || !Object.keys(result).every(field => outcomeFields.includes(field))) return;
    const pKey = this.persistentKey(key);
    if (pKey) writePersistentTerminologyEntry('codeSystemValidateCode', pKey, wrapCodeSystemEntry(result));
  }

  getSubsumes(key: string): SubsumptionOutcome | undefined {
    const scopedKey = this.key(key);
    const cached = this.subsumes.get(scopedKey)?.outcome;
    if (cached !== undefined) return cached;
    const pKey = this.persistentKey(key);
    if (!pKey) return undefined;
    const persisted = readPersistentTerminologyEntry<CachedSubsumption>('subsumes', pKey);
    if (persisted !== undefined) this.subsumes.set(scopedKey, { outcome: persisted, scope: this.key('') });
    return persisted;
  }

  storeSubsumes(key: string, result: SubsumptionOutcome): void {
    if (result !== 'unknown') {
      this.subsumes.set(this.key(key), { outcome: result, scope: this.key('') });
      const pKey = this.persistentKey(key);
      if (pKey) writePersistentTerminologyEntry('subsumes', pKey, result);
    }
  }

  findSubsumesBySuffix(suffix: string): SubsumptionOutcome | undefined {
    for (const key of this.subsumes.keys()) {
      if (!key.startsWith(this.key('')) || !key.endsWith(suffix)) continue;
      const cached = this.subsumes.get(key);
      if (cached?.scope === this.key('')) return cached.outcome;
    }
    return undefined;
  }

  getValidateCode(key: string): RemoteValueSetValidationResult | undefined {
    const scopedKey = this.key(key);
    const cached = this.validateCode.get(scopedKey);
    if (cached !== undefined) return cached;
    const pKey = this.persistentKey(key);
    if (!pKey) return undefined;
    const persisted = readPersistentTerminologyEntry<RemoteValueSetValidationResult>('validateCode', pKey);
    if (persisted !== undefined) this.validateCode.set(scopedKey, persisted);
    return persisted;
  }

  storeValidateCode(key: string, result: RemoteValueSetValidationResult | boolean): void {
    const normalized: RemoteValueSetValidationResult = typeof result === 'boolean'
      ? { accepted: result, outcome: result ? 'valid' : 'invalid' }
      : result;
    // The dedicated ValueSet-wide entry owns this negative result and its TTL.
    if (normalized.reason === 'value-set-not-found') return;
    this.validateCode.set(this.key(key), normalized);
    if (normalized.outcome === 'unverified') return;
    const pKey = this.persistentKey(key);
    if (pKey) writePersistentTerminologyEntry('validateCode', pKey, normalized);
  }

  getValueSetNotResolvable(key: string): boolean | undefined {
    const scopedKey = this.key(key);
    const cached = this.valueSetNotResolvable.get(scopedKey);
    if (cached !== undefined) return cached;
    const pKey = this.persistentKey(key);
    if (!pKey) return undefined;
    return readPersistentTerminologyEntry<boolean>('valueSetNotResolvable', pKey);
  }

  storeValueSetNotResolvable(key: string): void {
    this.valueSetNotResolvable.set(this.key(key), true);
    const pKey = this.persistentKey(key);
    if (pKey) writePersistentTerminologyEntry('valueSetNotResolvable', pKey, true);
  }

  clearCodeSystemValidateCode(): void {
    this.codeSystemValidateCode.clear();
    void clearPersistentTerminologyOperationCache(undefined, ['codeSystemValidateCode']);
  }

  clearSubsumes(): void {
    this.subsumes.clear();
    void clearPersistentTerminologyOperationCache(undefined, ['subsumes']);
  }

  clearValidateCode(): void {
    this.validateCode.clear();
    this.valueSetNotResolvable.clear();
    void clearPersistentTerminologyOperationCache(undefined, ['validateCode', 'valueSetNotResolvable']);
  }

  clear(): void {
    this.clearCodeSystemValidateCode();
    this.clearSubsumes();
    this.clearValidateCode();
  }

  getStats(): { subsumesResultCount: number; validateCodeResultCount: number } {
    return {
      subsumesResultCount: this.subsumes.size,
      validateCodeResultCount: this.validateCode.size,
    };
  }
}
