import { createHash } from 'node:crypto';
import { types } from 'node:util';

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
