import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';

interface PreparedEntry {
  value: unknown; fingerprint: string; bytes: number;
  verify: () => Promise<string | undefined>; verificationRequired: boolean;
}
interface Preparation {
  entries: Map<string, PreparedEntry>; owners: WeakMap<object, number>; nextOwner: number;
  token: object; cleanups: Set<() => void>; bytes: number; generation: number;
  closed: boolean; changed: boolean; packageInstalled: boolean;
}
interface PreparationOptions<T> {
  admit?: (value: T) => boolean; verifyIfUsed?: boolean;
  fingerprint?: (value: T) => string | undefined; verifyFingerprint?: () => Promise<string | undefined>;
  copy?: (value: T) => T; scope?: object; currentScope?: () => object;
}

const active = new AsyncLocalStorage<Preparation | undefined>();
const MAX_ENTRIES = 1024;
const MAX_BYTES = 32 * 1024 * 1024;
const MAX_ENTRY_BYTES = 2 * 1024 * 1024;
const VERIFY_CONCURRENCY = 32;
let generation = 0;

export type PreparedProfileBasisChangeReason = 'source-changed' | 'package-installed';

export class PreparedProfileBasisChangedError extends Error {
  readonly reason: PreparedProfileBasisChangeReason;
  constructor(reason: PreparedProfileBasisChangeReason = 'source-changed') {
    super('The local profile basis changed during validation');
    this.name = 'PreparedProfileBasisChangedError';
    this.reason = reason;
  }
}

export function clearPreparedPackageDefinitions(): void { generation++; }

/** Records an intentional local package install so callers can re-run on a fresh verified basis. */
export function notifyPreparedPackageInstalled(): void {
  const preparation = active.getStore();
  if (!preparation || preparation.closed) return;
  preparation.changed = preparation.packageInstalled = true;
}

export function withoutPackageCatalogPreparation<T>(operation: () => Promise<T>): Promise<T> { return active.run(undefined, operation); }

export function isPackageCatalogPreparationActive(): boolean {
  const preparation = active.getStore();
  return preparation !== undefined && !preparation.closed;
}

export function currentPreparedPackageBasis(): object | undefined {
  const preparation = active.getStore();
  return preparation && !preparation.closed && !preparation.changed && preparation.generation === generation
    ? preparation.token : undefined;
}

export function preparedPackageCatalogBasis(key: string, value: unknown): object | undefined {
  return active.getStore()?.entries.get(key)?.value === value ? currentPreparedPackageBasis() : undefined;
}

export function requirePreparedPackageCatalogVerification(key: string, scope?: object): void {
  const preparation = active.getStore();
  if (!preparation || preparation.closed) return;
  const owner = scope && preparation.owners.get(scope);
  if (scope && owner === undefined) return;
  const entry = preparation.entries.get(scope ? `${owner}:${key}` : key);
  if (entry) entry.verificationRequired = true;
}

export function onPreparedPackageBasisClosed(cleanup: () => void): void {
  const preparation = active.getStore();
  if (preparation && !preparation.closed) preparation.cleanups.add(cleanup);
  else cleanup();
}

/** Positive local reads form a temporary basis; no result escapes before fresh verification. */
export async function withPackageCatalogPreparation<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  if (active.getStore()) return operation();
  const preparation: Preparation = { entries: new Map(), owners: new WeakMap(), nextOwner: 0,
    token: Object.freeze({}), cleanups: new Set(), bytes: 0, generation, closed: false, changed: false, packageInstalled: false };
  const task = active.run(preparation, async () => {
    try {
      const result = await operation();
      close(preparation);
      signal?.throwIfAborted();
      if (preparation.packageInstalled) throw new PreparedProfileBasisChangedError('package-installed');
      await active.run(undefined, () => verify(preparation, signal));
      if (preparation.changed || preparation.generation !== generation) throw new PreparedProfileBasisChangedError();
      return result;
    } finally {
      close(preparation);
      preparation.entries.clear();
    }
  });
  if (!signal) return task;
  const interrupted = Promise.withResolvers<never>();
  const stop = () => {
    close(preparation);
    preparation.entries.clear();
    interrupted.reject(signal.reason);
  };
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) stop();
  return Promise.race([task, interrupted.promise]).finally(() => signal.removeEventListener('abort', stop));
}

function close(preparation: Preparation): void {
  preparation.closed = true;
  for (const cleanup of preparation.cleanups) cleanup();
  preparation.cleanups.clear();
}

/** Callers supply metadata only and retain ownership of detaching mutable return values. */
export async function preparedPackageCatalog<T>(
  key: string, read: () => Promise<T>, options: PreparationOptions<T> = {},
): Promise<T> {
  const preparation = active.getStore();
  if (!preparation || preparation.closed || Buffer.byteLength(key) > 16_384) return read();
  if (options.scope) {
    let owner = preparation.owners.get(options.scope);
    if (owner === undefined) {
      owner = preparation.nextOwner++;
      preparation.owners.set(options.scope, owner);
    }
    key = `${owner}:${key}`;
  }
  const previous = preparation.entries.get(key);
  if (previous) return options.copy ? options.copy(previous.value as T) : previous.value as T;

  // Reserve only completed, usable reads. Concurrent unknowns retain independent source lookups.
  const value = await read();
  if (options.currentScope && options.currentScope() !== options.scope) preparation.changed = true;
  if (preparation.closed || !(options.admit?.(value) ?? value != null)) return value;
  if (!preparation.entries.has(key) && (preparation.entries.size >= MAX_ENTRIES || preparation.bytes >= MAX_BYTES)) return options.copy ? options.copy(value) : value;
  const keyBytes = Buffer.byteLength(key);
  let fingerprint: string | undefined;
  let valueBytes: number | undefined;
  if (options.fingerprint) {
    fingerprint = options.fingerprint(value);
    if (fingerprint === undefined) return value;
    valueBytes = measureEncodedBytes(value, MAX_ENTRY_BYTES - keyBytes);
  } else {
    const raw = encode(value);
    if (raw === undefined) return value;
    fingerprint = hashEncoded(raw);
    valueBytes = Buffer.byteLength(raw);
  }
  if (valueBytes === undefined || valueBytes + keyBytes > MAX_ENTRY_BYTES) return value;
  const bytes = valueBytes + keyBytes;
  const verifyFingerprintOf = options.fingerprint ?? ((item: T) => { const raw = encode(item); return raw === undefined ? undefined : hashEncoded(raw); });
  const concurrent = preparation.entries.get(key);
  if (concurrent) {
    if (concurrent.fingerprint !== fingerprint) preparation.changed = true;
    else return options.copy ? options.copy(concurrent.value as T) : concurrent.value as T;
  } else if (preparation.entries.size < MAX_ENTRIES && preparation.bytes + bytes <= MAX_BYTES) {
    preparation.entries.set(key, { value, fingerprint, bytes, verificationRequired: !options.verifyIfUsed, verify: async () => {
      if (options.currentScope && options.currentScope() !== options.scope) throw new PreparedProfileBasisChangedError();
      const current = options.verifyFingerprint ? await options.verifyFingerprint() : verifyFingerprintOf(await read());
      if (options.currentScope && options.currentScope() !== options.scope) throw new PreparedProfileBasisChangedError();
      return current;
    } });
    preparation.bytes += bytes;
  }
  return options.copy ? options.copy(value) : value;
}

async function verify(preparation: Preparation, signal?: AbortSignal): Promise<void> {
  const entries = [...preparation.entries.values()].filter(entry => entry.verificationRequired);
  for (let offset = 0; offset < entries.length; offset += VERIFY_CONCURRENCY) {
    signal?.throwIfAborted();
    const outcomes = await Promise.allSettled(entries.slice(offset, offset + VERIFY_CONCURRENCY).map(async entry => {
      if (await entry.verify() !== entry.fingerprint) throw new PreparedProfileBasisChangedError();
    }));
    signal?.throwIfAborted();
    if (outcomes.some(outcome => outcome.status === 'rejected')) throw new PreparedProfileBasisChangedError();
  }
}

function encode(value: unknown): string | undefined {
  try { return JSON.stringify(value, (_key, item: unknown) => item instanceof Map ? [...item] : item); }
  catch { return undefined; }
}

function hashEncoded(encoded: string): string { return createHash('sha256').update(encoded).digest('hex'); }

const frozenJsonBytesCache = new WeakMap<object, number>();
const isProxyCheck = ((getBuiltin: unknown) => {
  const util = typeof getBuiltin === 'function'
    ? (getBuiltin as (id: string) => { types?: { isProxy?: (value: unknown) => boolean } } | undefined)('node:util') : undefined;
  return typeof util?.types?.isProxy === 'function' ? util.types.isProxy : undefined;
})((process as { getBuiltinModule?: unknown }).getBuiltinModule);

function measureEncodedBytes(value: unknown, budget: number): number | undefined {
  if (budget < 0) return undefined;
  const allowFrozenCache = isProxyCheck !== undefined
    && typeof (Object.prototype as { toJSON?: unknown }).toJSON !== 'function'
    && typeof (Array.prototype as { toJSON?: unknown }).toJSON !== 'function';
  try {
    const measured = measureJsonNode(value, '', undefined, budget, allowFrozenCache);
    return measured < 0 ? undefined : measured;
  } catch { return undefined; }
}

function isPlainFrozenJsonNode(obj: object, proto: unknown): boolean {
  if (!Object.isFrozen(obj) || isProxyCheck === undefined || isProxyCheck(obj)) return false;
  if (Array.isArray(obj)) {
    if (proto !== Array.prototype || Object.getOwnPropertyDescriptor(obj, 'toJSON') !== undefined) return false;
    for (let i = 0; i < obj.length; i++) {
      const desc = Object.getOwnPropertyDescriptor(obj, i);
      if (!desc || !('value' in desc)) return false;
    }
    return true;
  }
  return (proto === Object.prototype || proto === null) && Object.getOwnPropertyDescriptor(obj, 'toJSON') === undefined;
}

function measureJsonNode(
  value: unknown, key: string, seen: Set<object> | undefined, remaining: number, allowFrozenCache: boolean,
): number {
  let current: unknown = value;
  let transformed = false;
  if (current !== null && (typeof current === 'object' || typeof current === 'bigint')) {
    const toJson = (current as { toJSON?: unknown }).toJSON;
    if (typeof toJson === 'function') { current = (toJson as (k: string) => unknown).call(current, key); transformed = true; }
  }
  if (current === null) return 4 > remaining ? -2 : 4;
  const type = typeof current;
  if (type === 'string') { const b = jsonStringUtf8Bytes(current as string); return b > remaining ? -2 : b; }
  if (type === 'number') { const b = jsonNumberUtf8Bytes(current as number); return b > remaining ? -2 : b; }
  if (type === 'boolean') { const b = (current as boolean) ? 4 : 5; return b > remaining ? -2 : b; }
  if (type === 'undefined' || type === 'function' || type === 'symbol') return -1;
  if (type === 'bigint') return -2;

  const obj = current as object;
  const proto: unknown = Object.getPrototypeOf(obj);
  if (proto !== Object.prototype && proto !== Array.prototype && proto !== null) {
    if (obj instanceof Map) return measureMapNode(obj, seen, remaining, allowFrozenCache);
    if (obj instanceof Number) { const b = jsonNumberUtf8Bytes(Number(obj)); return b > remaining ? -2 : b; }
    if (obj instanceof String) { const b = jsonStringUtf8Bytes(String(obj)); return b > remaining ? -2 : b; }
    if (obj instanceof Boolean) { const b = Boolean.prototype.valueOf.call(obj) ? 4 : 5; return b > remaining ? -2 : b; }
    if (obj instanceof BigInt) return -2;
  }

  if (!transformed && allowFrozenCache) {
    const cached = frozenJsonBytesCache.get(obj);
    if (cached !== undefined) return cached > remaining ? -2 : cached;
  }
  if (seen?.has(obj)) return -2;

  let canCache = !transformed && allowFrozenCache
    && (proto === Object.prototype || proto === Array.prototype || proto === null) && isPlainFrozenJsonNode(obj, proto);
  let childSeen = seen, addedToSeen = false;
  try {
    if (Array.isArray(obj)) {
      const len = obj.length;
      if (len === 0) { if (canCache) frozenJsonBytesCache.set(obj, 2); return 2 > remaining ? -2 : 2; }
      let bytes = len + 1;
      if (bytes > remaining) return -2;
      for (let i = 0; i < len; i++) {
        const item = obj[i];
        const needsKey = item !== null && (typeof item === 'object' || typeof item === 'bigint');
        if (needsKey && !addedToSeen) { childSeen ??= new Set<object>(); childSeen.add(obj); addedToSeen = true; }
        const itemBytes = measureJsonNode(item, needsKey ? String(i) : '', childSeen, remaining - bytes, allowFrozenCache);
        if (canCache && item !== null && typeof item === 'object' && !frozenJsonBytesCache.has(item)) canCache = false;
        if (itemBytes === -2) return -2;
        bytes += itemBytes === -1 ? 4 : itemBytes;
        if (bytes > remaining) return -2;
      }
      if (canCache) frozenJsonBytesCache.set(obj, bytes);
      return bytes;
    }
    const record = obj as Record<string, unknown>;
    const keys = Object.keys(record);
    if (keys.length === 0) { if (canCache) frozenJsonBytesCache.set(obj, 2); return 2 > remaining ? -2 : 2; }
    let bytes = 2, emitted = 0;
    if (bytes > remaining) return -2;
    for (let i = 0; i < keys.length; i++) {
      const propKey = keys[i];
      const desc = canCache ? Object.getOwnPropertyDescriptor(record, propKey) : undefined;
      if (canCache && (!desc || !('value' in desc))) canCache = false;
      const propVal: unknown = desc && 'value' in desc ? desc.value : record[propKey];
      const keyOverhead = (emitted > 0 ? 1 : 0) + jsonStringUtf8Bytes(propKey) + 1;
      if (propVal !== null && (typeof propVal === 'object' || typeof propVal === 'bigint') && !addedToSeen) {
        childSeen ??= new Set<object>(); childSeen.add(obj); addedToSeen = true;
      }
      const valBytes = measureJsonNode(propVal, propKey, childSeen, remaining - bytes - keyOverhead, allowFrozenCache);
      if (canCache && propVal !== null && typeof propVal === 'object' && !frozenJsonBytesCache.has(propVal)) canCache = false;
      if (valBytes === -2) return -2;
      if (valBytes >= 0) { bytes += keyOverhead + valBytes; emitted++; if (bytes > remaining) return -2; }
    }
    if (canCache) frozenJsonBytesCache.set(obj, bytes);
    return bytes;
  } finally { if (addedToSeen) childSeen!.delete(obj); }
}

function measureMapNode(
  map: Map<unknown, unknown>, seen: Set<object> | undefined, remaining: number, allowFrozenCache: boolean,
): number {
  if (seen?.has(map)) return -2;
  if (map.size === 0) return 2 > remaining ? -2 : 2;
  const childSeen = seen ?? new Set<object>();
  childSeen.add(map);
  try {
    let bytes = 2, first = true;
    for (const [k, v] of map) {
      if (!first) bytes += 1;
      first = false;
      if (bytes + 3 > remaining) return -2;
      const kb = measureJsonNode(k, '0', childSeen, remaining - bytes - 3, allowFrozenCache);
      if (kb === -2) return -2;
      const keyPart = kb === -1 ? 4 : kb;
      const vb = measureJsonNode(v, '1', childSeen, remaining - bytes - 3 - keyPart, allowFrozenCache);
      if (vb === -2) return -2;
      bytes += 3 + keyPart + (vb === -1 ? 4 : vb);
      if (bytes > remaining) return -2;
    }
    return bytes;
  } finally { childSeen.delete(map); }
}

const NEED_UTF8_OR_ESCAPE = /[^ -~]|["\\]/;

function jsonStringUtf8Bytes(str: string): number {
  const len = str.length;
  if (len >= 16 && !NEED_UTF8_OR_ESCAPE.test(str)) return len + 2;
  let bytes = 2 + len;
  for (let i = 0; i < len; i++) {
    const c = str.charCodeAt(i);
    if (c >= 0x20 && c <= 0x7f) { if (c === 0x22 || c === 0x5c) bytes += 1; }
    else if (c < 0x20) bytes += (c === 0x08 || c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d) ? 1 : 5;
    else if (c < 0x800) bytes += 1;
    else if (c < 0xd800 || c > 0xdfff) bytes += 2;
    else if (c <= 0xdbff && i + 1 < len && str.charCodeAt(i + 1) >= 0xdc00 && str.charCodeAt(i + 1) <= 0xdfff) { bytes += 2; i++; }
    else bytes += 5;
  }
  return bytes;
}

function jsonNumberUtf8Bytes(value: number): number {
  if (!Number.isFinite(value)) return 4;
  if (!Number.isInteger(value) || value < -999_999_999 || value > 999_999_999) return String(value).length;
  if (value === 0) return 1;
  const abs = value < 0 ? -value : value;
  return (value < 0 ? 1 : 0) + (abs < 10 ? 1 : abs < 100 ? 2 : abs < 1_000 ? 3 : abs < 10_000 ? 4
    : abs < 100_000 ? 5 : abs < 1_000_000 ? 6 : abs < 10_000_000 ? 7 : abs < 100_000_000 ? 8 : 9);
}
