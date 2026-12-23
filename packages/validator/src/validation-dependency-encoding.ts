import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { types } from 'node:util';
import { currentPreparedPackageBasis } from './core/package-catalog-preparation.js';
import { copyPreparedProfileDependency, definitionContentHash, profileDefinitionMetadataKey } from './core/prepared-profile-definitions.js';
import type { StructureDefinition } from './core/structure-definition-types.js';
import { copyProfilePackageProvenance } from './package/canonical-pin-context.js';
import type { PackageManifestCandidate } from './package/canonical-pin-manifest-candidates.js';

/** Only share captured copies with identical content and profile package authority. */
export function capturedProfileContentKey(value: unknown, operation: string): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  if ('resourceType' in value && value.resourceType === 'StructureDefinition') {
    const key = profileDefinitionMetadataKey(value as StructureDefinition);
    return key && `definition:${key}`;
  }
  if (operation === 'profile-reference-installed-manifests' || operation === 'profile-reference-package-index'
    || operation === 'profile-reference-fallback-inventory' || operation === 'profile-reference-example-directory') {
    const key = definitionContentHash(value);
    return key && `${operation}:${key}`;
  }
  return undefined;
}

/** Keep immutable profile ownership and mutable caller isolation behind one copy boundary. */
export function cloneDependency<T>(kind: 'profile' | 'terminology', value: T, operation?: string): T {
  const basis = kind === 'profile' ? currentPreparedPackageBasis() : undefined;
  if (basis) {
    const prepared = copyPreparedProfileDependency(value, basis);
    if (prepared !== undefined) return prepared;
    if (operation === 'profile-reference-fallback-definition'
      && value && typeof value === 'object' && 'status' in value && value.status === 'found' && 'profile' in value) {
      const copiedProfile = copyPreparedProfileDependency(value.profile, basis);
      if (copiedProfile !== undefined) return { ...value, profile: copiedProfile } as T;
    }
  }
  if (kind === 'profile' && operation === 'profile-reference-installed-manifests' && Array.isArray(value)) {
    // These reader-owned records contain only shallow metadata; copying each nested field retains caller isolation.
    return (value as PackageManifestCandidate[]).map(candidate => 'dependencies' in candidate
      ? { ...candidate, ref: { ...candidate.ref }, fhirVersions: [...candidate.fhirVersions],
        dependencies: candidate.dependencies.map(dependency => ({ ...dependency })) }
      : { ...candidate, ref: { ...candidate.ref } }) as T;
  }
  if (kind === 'profile' && operation === 'profile-reference-package-index'
    && value && typeof value === 'object' && 'status' in value && value.status === 'read'
    && 'files' in value && Array.isArray(value.files)) {
    return { ...value, files: value.files.map((file: object) => ({ ...file })) } as T;
  }
  if (kind === 'profile' && operation === 'profile-reference-fallback-inventory'
    && value && typeof value === 'object' && 'status' in value && value.status === 'read'
    && 'profiles' in value && Array.isArray(value.profiles)) {
    return {
      ...value,
      profiles: value.profiles.map((entry: { sd: object; filename: string; sha256: string }) => ({
        ...entry,
        sd: { ...entry.sd },
      })),
    } as T;
  }
  const detached = cloneMutableValue(value, 0);
  if (kind === 'profile') copyProfilePackageProvenance(value, detached);
  return detached;
}

const MAX_PLAIN_CLONE_DEPTH = 64;

function cloneMutableValue<T>(value: T, depth: number): T {
  if (value === null || typeof value !== 'object') return value;
  if (depth >= MAX_PLAIN_CLONE_DEPTH) return structuredClone(value);
  if (Array.isArray(value)) {
    const out = new Array<unknown>(value.length);
    for (let i = 0; i < value.length; i++) {
      out[i] = cloneMutableValue(value[i], depth + 1);
    }
    return out as unknown as T;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return structuredClone(value);
  const record = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(record)) {
    const cloned = cloneMutableValue(record[key], depth + 1);
    if (key === '__proto__') Object.defineProperty(out, key, { value: cloned, enumerable: true, configurable: true, writable: true });
    else out[key] = cloned;
  }
  return out as T;
}

const MAX_IMMUTABLE_INSPECT_NODES = 250_000;
const MAX_IMMUTABLE_INSPECT_DEPTH = 128;

export function isDeeplyFrozenPlainJson(root: object): boolean {
  if (!Object.isFrozen(root) || types.isProxy(root)) return false;
  const seen = new Set<object>();
  const pending: Array<{ value: unknown; depth: number }> = [{ value: root, depth: 0 }];
  let nodes = 0;
  while (pending.length) {
    const { value, depth } = pending.pop()!;
    if (value === null || value === undefined) continue;
    const type = typeof value;
    if (type === 'string' || type === 'boolean') continue;
    if (type === 'number') {
      if (!Number.isFinite(value)) return false;
      continue;
    }
    if (type !== 'object') return false;
    const obj = value as object;
    if (seen.has(obj)) return false;
    if (types.isProxy(obj) || !Object.isFrozen(obj) || depth > MAX_IMMUTABLE_INSPECT_DEPTH) return false;
    const prototype: unknown = Object.getPrototypeOf(obj);
    const isArray = Array.isArray(obj);
    if (isArray ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) return false;
    seen.add(obj);
    if (++nodes > MAX_IMMUTABLE_INSPECT_NODES) return false;
    for (const key of Reflect.ownKeys(obj)) {
      if (typeof key !== 'string' || key === 'toJSON') return false;
      const descriptor = Object.getOwnPropertyDescriptor(obj, key);
      if (!descriptor || !('value' in descriptor) || (!descriptor.enumerable && !(isArray && key === 'length'))) {
        return false;
      }
      if (isArray && key === 'length') continue;
      pending.push({ value: descriptor.value, depth: depth + 1 });
    }
  }
  return true;
}

export function cloneCacheHitValue<T>(value: T, isImmutable: (obj: object) => boolean): T {
  if (value === null || typeof value !== 'object') return value;
  if (isImmutable(value)) return value;
  if (Object.getPrototypeOf(value) === Set.prototype) {
    const set = value as unknown as Set<unknown>;
    for (const item of set) {
      if (item !== null && typeof item === 'object') return structuredClone(value);
    }
    return new Set(set) as unknown as T;
  }
  return cloneDependency('terminology', value);
}

const compareKeys = new Intl.Collator().compare;
const provenDeeplyFrozen = new WeakSet<object>();
const frozenBytesCache = new WeakMap<object, number>();
const frozenCanonicalCache = new WeakMap<object, string>();
const hashCache = new Map<string, string>();
const keyOrderCache = new Map<string, readonly string[]>();

const MAX_CACHED_CANONICAL_BYTES = 2 * 1024 * 1024;
const SINGLE_CHILD_CANONICAL_CACHE_LIMIT = 256;
const MAX_HASH_CACHE_ENTRIES = 512;
const MAX_HASH_CACHE_STRING_LENGTH = 512;
const MAX_KEY_ORDER_CACHE = 512;

export function serializeDependency(value: unknown): string {
  return encodeCanonicalValue(value, undefined, 0, canUseFrozenCache()) as string;
}

export function serializedDependencyBytes(value: unknown): number {
  const bytes = measureDependencyValue(value, undefined, canUseFrozenCache());
  // Key and set order do not affect the byte budget; implicit inventory captures have no evidence reader.
  return bytes < 0 ? 0 : bytes;
}

export function preparedMetadataKey(operation: string, arguments_: unknown): string {
  return typeof arguments_ === 'string'
    ? `dependency:${JSON.stringify([operation, arguments_])}`
    : `dependency:${serializeDependency([operation, arguments_])}`;
}

export function hashDependencyEncoding(value: string): string {
  if (value.length > MAX_HASH_CACHE_STRING_LENGTH) {
    return createHash('sha256').update(value).digest('hex');
  }
  const cached = hashCache.get(value);
  if (cached !== undefined) return cached;
  const digest = createHash('sha256').update(value).digest('hex');
  if (hashCache.size >= MAX_HASH_CACHE_ENTRIES) {
    const oldest = hashCache.keys().next().value;
    if (oldest !== undefined) hashCache.delete(oldest);
  }
  hashCache.set(value, digest);
  return digest;
}

function canUseFrozenCache(): boolean {
  return typeof (Object.prototype as { toJSON?: unknown }).toJSON !== 'function'
    && typeof (Array.prototype as { toJSON?: unknown }).toJSON !== 'function';
}

function isPlainFrozenContainer(obj: object): boolean {
  if (!Object.isFrozen(obj) || types.isProxy(obj)) return false;
  const proto: unknown = Object.getPrototypeOf(obj);
  if (Array.isArray(obj)) {
    if (proto !== Array.prototype || Object.getOwnPropertyDescriptor(obj, 'toJSON') !== undefined) return false;
    for (let i = 0; i < obj.length; i++) {
      const desc = Object.getOwnPropertyDescriptor(obj, i);
      if (!desc || !('value' in desc)) return false;
    }
    return true;
  }
  return (proto === Object.prototype || proto === null)
    && Object.getOwnPropertyDescriptor(obj, 'toJSON') === undefined;
}

const NEED_UTF8_OR_ESCAPE = /[^ -~]|["\\]/;
const NEED_JSON_ESCAPE = /[^ -~\u0080-\ud7ff\ue000-\uffff]|["\\]/;

function jsonStringUtf8Bytes(str: string): number {
  const len = str.length;
  if (len >= 16 && !NEED_UTF8_OR_ESCAPE.test(str)) return len + 2;
  let bytes = 2 + len;
  for (let i = 0; i < len; i++) {
    const c = str.charCodeAt(i);
    if (c >= 0x20 && c <= 0x7f) {
      if (c === 0x22 || c === 0x5c) bytes += 1;
    } else if (c < 0x20) {
      bytes += (c === 0x08 || c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d) ? 1 : 5;
    } else if (c < 0x800) {
      bytes += 1;
    } else if (c < 0xd800 || c > 0xdfff) {
      bytes += 2;
    } else if (c <= 0xdbff && i + 1 < len) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) { bytes += 2; i++; }
      else bytes += 5;
    } else {
      bytes += 5;
    }
  }
  return bytes;
}

function numberUtf8Bytes(value: number): number {
  if (!Number.isFinite(value)) return 4;
  if (Number.isInteger(value) && value >= -999_999_999 && value <= 999_999_999) {
    if (value === 0) return 1;
    const neg = value < 0 ? 1 : 0;
    const abs = neg ? -value : value;
    const digits = abs < 10 ? 1 : abs < 100 ? 2 : abs < 1_000 ? 3 : abs < 10_000 ? 4
      : abs < 100_000 ? 5 : abs < 1_000_000 ? 6 : abs < 10_000_000 ? 7 : abs < 100_000_000 ? 8 : 9;
    return neg + digits;
  }
  return String(value).length;
}

function fastJsonString(str: string): string {
  const len = str.length;
  if (len >= 16) return NEED_JSON_ESCAPE.test(str) ? JSON.stringify(str) : `"${str}"`;
  for (let i = 0; i < len; i++) {
    const c = str.charCodeAt(i);
    if (c < 0x20 || c === 0x22 || c === 0x5c || (c >= 0xd800 && c <= 0xdfff)) {
      return JSON.stringify(str);
    }
  }
  return `"${str}"`;
}

function sortCanonicalKeys(keys: string[]): readonly string[] {
  const len = keys.length;
  if (len <= 1) return keys;
  if (len === 2) {
    if (compareKeys(keys[0], keys[1]) > 0) { const tmp = keys[0]; keys[0] = keys[1]; keys[1] = tmp; }
    return keys;
  }
  let sorted = true;
  for (let i = 1; i < len; i++) {
    if (compareKeys(keys[i - 1], keys[i]) > 0) { sorted = false; break; }
  }
  if (sorted) return keys;
  if (len <= 64 && !keys.some(key => key.includes('\0'))) {
    const shapeKey = keys.join('\0');
    const cached = keyOrderCache.get(shapeKey);
    if (cached !== undefined) return cached;
    keys.sort(compareKeys);
    if (keyOrderCache.size >= MAX_KEY_ORDER_CACHE) {
      const oldest = keyOrderCache.keys().next().value;
      if (oldest !== undefined) keyOrderCache.delete(oldest);
    }
    keyOrderCache.set(shapeKey, keys);
    return keys;
  }
  keys.sort(compareKeys);
  return keys;
}

function measureDependencyValue(
  value: unknown, seen: Set<object> | undefined, allowFrozenCache: boolean,
): number {
  if (value === undefined || value === null) return 4;
  const type = typeof value;
  if (type === 'string') return jsonStringUtf8Bytes(value as string);
  if (type === 'number') return numberUtf8Bytes(value as number);
  if (type === 'boolean') return (value as boolean) ? 4 : 5;
  if (type !== 'object') return -1;

  const obj = value as object;
  const toJson = (obj as { toJSON?: unknown }).toJSON;
  if (typeof toJson === 'function') {
    return measureDependencyValue((toJson as () => unknown).call(obj), seen, allowFrozenCache);
  }
  if (allowFrozenCache) {
    const cached = frozenBytesCache.get(obj);
    if (cached !== undefined) return cached;
  }
  if (seen?.has(obj)) throw new TypeError('Converting circular structure to JSON');

  let childSeen = seen;
  let addedToSeen = false;
  try {
    if (Array.isArray(obj)) {
      const len = obj.length;
      let canCache = allowFrozenCache && (provenDeeplyFrozen.has(obj) || isPlainFrozenContainer(obj));
      if (len === 0) {
        if (canCache) { provenDeeplyFrozen.add(obj); frozenBytesCache.set(obj, 2); }
        return 2;
      }
      let bytes = len + 1;
      for (let i = 0; i < len; i++) {
        const item = obj[i];
        const isObj = item !== null && typeof item === 'object';
        if (isObj && !addedToSeen) { childSeen ??= new Set<object>(); childSeen.add(obj); addedToSeen = true; }
        const itemBytes = measureDependencyValue(item, childSeen, allowFrozenCache);
        if (canCache && isObj && !provenDeeplyFrozen.has(item)) canCache = false;
        bytes += itemBytes < 0 ? 4 : itemBytes;
      }
      if (canCache) { provenDeeplyFrozen.add(obj); frozenBytesCache.set(obj, bytes); }
      return bytes;
    }

    if (obj instanceof Set) {
      let bytes = 2;
      let count = 0;
      for (const item of obj) {
        if (count > 0) bytes += 1;
        if (item !== null && typeof item === 'object' && !addedToSeen) {
          childSeen ??= new Set<object>(); childSeen.add(obj); addedToSeen = true;
        }
        const itemBytes = measureDependencyValue(item, childSeen, allowFrozenCache);
        bytes += itemBytes < 0 ? 4 : itemBytes;
        count++;
      }
      return bytes;
    }

    const record = obj as Record<string, unknown>;
    const keys = Object.keys(record);
    const alreadyProven = allowFrozenCache && provenDeeplyFrozen.has(obj);
    let canCache = allowFrozenCache && (alreadyProven || isPlainFrozenContainer(obj));
    if (keys.length === 0) {
      if (canCache) { provenDeeplyFrozen.add(obj); frozenBytesCache.set(obj, 2); }
      return 2;
    }
    let bytes = 2;
    let emitted = 0;
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      let propValue: unknown;
      if (canCache && !alreadyProven) {
        const desc = Object.getOwnPropertyDescriptor(record, key);
        if (!desc || !('value' in desc)) { canCache = false; propValue = record[key]; }
        else propValue = desc.value;
      } else {
        propValue = record[key];
      }
      const isObj = propValue !== null && typeof propValue === 'object';
      if (isObj && !addedToSeen) { childSeen ??= new Set<object>(); childSeen.add(obj); addedToSeen = true; }
      const valBytes = measureDependencyValue(propValue, childSeen, allowFrozenCache);
      if (canCache && isObj && !provenDeeplyFrozen.has(propValue as object)) canCache = false;
      if (valBytes >= 0) {
        if (emitted > 0) bytes += 1;
        bytes += jsonStringUtf8Bytes(key) + 1 + valBytes;
        emitted++;
      }
    }
    if (canCache) { provenDeeplyFrozen.add(obj); frozenBytesCache.set(obj, bytes); }
    return bytes;
  } finally {
    if (addedToSeen) childSeen!.delete(obj);
  }
}

function cacheCanonical(obj: object, encoded: string, depth: number, childCount: number): void {
  provenDeeplyFrozen.add(obj);
  if (
    encoded.length <= MAX_CACHED_CANONICAL_BYTES
    && (depth === 0 || childCount !== 1 || encoded.length <= SINGLE_CHILD_CANONICAL_CACHE_LIMIT)
  ) {
    frozenCanonicalCache.set(obj, encoded);
  }
}

function encodeCanonicalValue(
  value: unknown, seen: Set<object> | undefined, depth: number, allowFrozenCache: boolean,
): string | undefined {
  if (value === undefined || value === null) return 'null';
  const type = typeof value;
  if (type === 'string') return fastJsonString(value as string);
  if (type === 'number') return Number.isFinite(value as number) ? String(value) : 'null';
  if (type === 'boolean') return (value as boolean) ? 'true' : 'false';
  if (type !== 'object') return undefined;

  const obj = value as object;
  const toJson = (obj as { toJSON?: unknown }).toJSON;
  if (typeof toJson === 'function') {
    return encodeCanonicalValue((toJson as () => unknown).call(obj), seen, depth, allowFrozenCache);
  }
  if (allowFrozenCache) {
    const cached = frozenCanonicalCache.get(obj);
    if (cached !== undefined) return cached;
  }
  if (seen?.has(obj)) throw new TypeError('Converting circular structure to JSON');

  let childSeen = seen;
  let addedToSeen = false;
  try {
    if (Array.isArray(obj)) {
      const len = obj.length;
      let canCache = allowFrozenCache && (provenDeeplyFrozen.has(obj) || isPlainFrozenContainer(obj));
      if (len === 0) { if (canCache) cacheCanonical(obj, '[]', depth, 0); return '[]'; }
      let out = '[';
      for (let i = 0; i < len; i++) {
        if (i > 0) out += ',';
        const item = obj[i];
        const isObj = item !== null && typeof item === 'object';
        if (isObj && !addedToSeen) { childSeen ??= new Set<object>(); childSeen.add(obj); addedToSeen = true; }
        const encoded = encodeCanonicalValue(item, childSeen, depth + 1, allowFrozenCache);
        if (canCache && isObj && !provenDeeplyFrozen.has(item)) canCache = false;
        out += encoded ?? 'null';
      }
      out += ']';
      if (canCache) cacheCanonical(obj, out, depth, len);
      return out;
    }

    if (obj instanceof Set) {
      const items = [...obj];
      items.sort();
      if (items.length === 0) return '[]';
      let out = '[';
      for (let i = 0; i < items.length; i++) {
        if (i > 0) out += ',';
        const item = items[i];
        if (item !== null && typeof item === 'object' && !addedToSeen) {
          childSeen ??= new Set<object>(); childSeen.add(obj); addedToSeen = true;
        }
        out += encodeCanonicalValue(item, childSeen, depth + 1, allowFrozenCache) ?? 'null';
      }
      return `${out}]`;
    }

    const record = obj as Record<string, unknown>;
    const rawKeys = Object.keys(record);
    const alreadyProven = allowFrozenCache && provenDeeplyFrozen.has(obj);
    let canCache = allowFrozenCache && (alreadyProven || isPlainFrozenContainer(obj));
    if (rawKeys.length === 0) { if (canCache) cacheCanonical(obj, '{}', depth, 0); return '{}'; }
    const keys = sortCanonicalKeys(rawKeys);
    let out = '{';
    let emitted = 0;
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      let propValue: unknown;
      if (canCache && !alreadyProven) {
        const desc = Object.getOwnPropertyDescriptor(record, key);
        if (!desc || !('value' in desc)) { canCache = false; propValue = record[key]; }
        else propValue = desc.value;
      } else {
        propValue = record[key];
      }
      const isObj = propValue !== null && typeof propValue === 'object';
      if (isObj && !addedToSeen) { childSeen ??= new Set<object>(); childSeen.add(obj); addedToSeen = true; }
      const encoded = encodeCanonicalValue(propValue, childSeen, depth + 1, allowFrozenCache);
      if (canCache && isObj && !provenDeeplyFrozen.has(propValue as object)) canCache = false;
      if (encoded !== undefined) {
        if (emitted > 0) out += ',';
        out += `${fastJsonString(key)}:${encoded}`;
        emitted++;
      }
    }
    out += '}';
    if (canCache) cacheCanonical(obj, out, depth, keys.length);
    return out;
  } finally {
    if (addedToSeen) childSeen!.delete(obj);
  }
}

interface BatchMetadataEntry {
  value: Promise<unknown>;
  bytes: number;
}

export interface BatchMetadataCache {
  entries: Map<string, BatchMetadataEntry>;
  scopes: WeakMap<object, number>;
  nextScope: number;
  bytes: number;
}

const batchMetadataCache = new AsyncLocalStorage<BatchMetadataCache>();

export const isBatchProfileMetadataCacheActive = () => batchMetadataCache.getStore() !== undefined;
export const getBatchMetadataCache = (): BatchMetadataCache | undefined => batchMetadataCache.getStore();

export function withBatchProfileMetadataCache<T>(operation: () => Promise<T>): Promise<T> {
  return batchMetadataCache.run(newBatchMetadataCache(), operation);
}

export function newBatchMetadataCache(): BatchMetadataCache {
  return { entries: new Map(), scopes: new WeakMap(), nextScope: 0, bytes: 0 };
}

/** The caller admits an immutable basis; selected definition bytes still pass their normal checks. */
export class ImmutableProfileMetadataScope {
  private owner: object | undefined;
  private metadata: BatchMetadataCache | undefined;

  run<T>(owner: object, operation: () => Promise<T>): Promise<T> {
    if (this.owner !== owner || !this.metadata) {
      this.owner = owner;
      this.metadata = newBatchMetadataCache();
    }
    const metadata = this.metadata;
    return batchMetadataCache.run(metadata, operation).catch((error: unknown) => {
      if (this.metadata === metadata) this.clear();
      throw error;
    });
  }

  clear(): void {
    this.owner = undefined;
    this.metadata = undefined;
  }
}

export function usablePreparedMetadata(value: unknown): boolean {
  if (value == null) return false;
  if (Array.isArray(value)) return value.every(usablePreparedMetadata);
  return typeof value !== 'object'
    || (!('unavailableCause' in value) && (!('status' in value) || value.status !== 'unavailable'));
}

const MAX_BATCH_METADATA_BYTES = 16 * 1024 * 1024;
const MAX_BATCH_METADATA_ENTRIES = 128;

export async function readBatchMetadata<T>(
  cache: BatchMetadataCache,
  operation: string,
  arguments_: unknown,
  resolve: () => Promise<T>,
  reuseScope?: object,
  currentScope?: () => object,
  detachForCaller = true,
): Promise<T> {
  const lookupIdentity = hashDependencyEncoding(serializeDependency([operation, arguments_]));
  let scopeId = reuseScope && cache.scopes.get(reuseScope);
  if (reuseScope && scopeId === undefined) {
    scopeId = cache.nextScope++;
    cache.scopes.set(reuseScope, scopeId);
  }
  const key = reuseScope ? `${lookupIdentity}:${scopeId}` : lookupIdentity;
  let entry = cache.entries.get(key);
  if (!entry) {
    const pending: BatchMetadataEntry = { value: Promise.resolve(undefined), bytes: 0 };
    pending.value = resolve().then(value => {
      const detached = cloneDependency('profile', value, operation);
      if (detached && typeof detached === 'object' && 'status' in detached && detached.status === 'unavailable') {
        if (cache.entries.get(key) === pending) cache.entries.delete(key);
        return detached;
      }
      if (currentScope && currentScope() !== reuseScope) {
        if (cache.entries.get(key) === pending) cache.entries.delete(key);
        return detached;
      }
      if (cache.entries.get(key) !== pending) {
        return detached;
      }
      const bytes = serializedDependencyBytes(detached);
      if (bytes > MAX_BATCH_METADATA_BYTES) {
        cache.entries.delete(key);
        return detached;
      }
      pending.bytes = bytes;
      cache.bytes += bytes;
      while (cache.bytes > MAX_BATCH_METADATA_BYTES || cache.entries.size > MAX_BATCH_METADATA_ENTRIES) {
        const oldest = cache.entries.keys().next().value;
        if (oldest === undefined) break;
        const discarded = cache.entries.get(oldest)!;
        cache.entries.delete(oldest);
        cache.bytes -= discarded.bytes;
      }
      return detached;
    }, error => { if (cache.entries.get(key) === pending) cache.entries.delete(key); throw error; });
    cache.entries.set(key, pending);
    entry = pending;
  } else {
    cache.entries.delete(key);
    cache.entries.set(key, entry);
  }
  const value = await entry.value as T;
  return detachForCaller ? cloneDependency('profile', value, operation) : value;
}
