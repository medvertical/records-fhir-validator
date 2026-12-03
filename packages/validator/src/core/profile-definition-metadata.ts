import { createHash } from 'node:crypto';
import { types } from 'node:util';
import { lookupProfilePackageDirectory, lookupProfilePackageProvenance, type ProfileIdentity as ProfileReferenceSource } from '../package/canonical-pin-provenance.js';
import { elementTypeProfileSource, elementTypeTargetProfileSource } from '../package/element-profile-reference-provenance.js';
import type { ElementType, StructureDefinition } from './structure-definition-types.js';
import { numberSource } from '../input/number-source.js';

export const MAX_DEFINITION_BYTES = 2 * 1024 * 1024;
const sourceIdentities = new WeakMap<object, unknown>();
const MAX_NODES = 32_768;
const native = (value: object) => types.isDate(value) || types.isMap(value) || types.isSet(value)
  || types.isRegExp(value) || types.isAnyArrayBuffer(value) || types.isArrayBufferView(value) || types.isBoxedPrimitive(value)
  || types.isNativeError(value) || types.isWeakMap(value) || types.isWeakSet(value) || types.isPromise(value)
  || types.isArgumentsObject(value) || types.isGeneratorObject(value) || types.isMapIterator(value) || types.isSetIterator(value)
  || types.isModuleNamespaceObject(value) || types.isKeyObject(value) || types.isCryptoKey(value) || types.isExternal(value);

function encodeScalar(item: unknown): string | undefined {
  if (item === null) return 'n;';
  if (item === undefined) return 'u;';
  if (typeof item === 'boolean') return item ? 't;' : 'f;';
  if (typeof item === 'number') {
    if (!Number.isFinite(item)) return undefined;
    return Object.is(item, -0) ? 'd:-0;' : `d:${item};`;
  }
  if (typeof item === 'string') return `s:${item.length}:${item};`;
  return undefined;
}

function encodeStrictContainer(
  item: object,
  array: boolean,
  nullProto: boolean,
  depth: number,
  count: (len: number) => boolean,
  encode: (value: unknown, depth: number, owner?: object, key?: string) => string | undefined,
): string | undefined {
  const fields = Reflect.ownKeys(item);
  if (fields.length > MAX_NODES) return undefined;
  const prefix = array ? `a:${(item as unknown[]).length}:[` : (nullProto ? 'p:{' : 'o:{');
  if (!count(prefix.length + 1)) return undefined;
  let out = prefix;
  for (const field of fields) {
    const descriptor = Object.getOwnPropertyDescriptor(item, field);
    if (!descriptor || !('value' in descriptor)) return undefined;
    // Issued package symbols are separately represented by definitionAuthority.
    if (typeof field === 'symbol') continue;
    if (!descriptor.enumerable && !(array && field === 'length')) return undefined;
    if (array && field === 'length') continue;
    if (array && !/^(?:0|[1-9]\d*)$/.test(field)) return undefined;
    const keyTag = array ? `${field}=` : `s:${field.length}:${field}:=`;
    if (!count(keyTag.length + 1)) return undefined;
    const child = encode(descriptor.value, depth + 1, item, field);
    if (child === undefined) return undefined;
    out += `${keyTag}${child},`;
  }
  return `${out}${array ? ']' : '}'}`;
}

function encodeDecodedArray(
  item: unknown[],
  depth: number,
  count: (len: number) => boolean,
  encode: (value: unknown, depth: number) => string | undefined,
): string | undefined {
  if (item.length > MAX_NODES) return undefined;
  const prefix = `a:${item.length}:[`;
  if (!count(prefix.length + 1)) return undefined;
  let out = prefix;
  for (let i = 0; i < item.length; i++) {
    if (!Object.prototype.hasOwnProperty.call(item, i)) continue;
    const keyTag = `${i}=`;
    if (!count(keyTag.length + 1)) return undefined;
    const child = encode(item[i], depth + 1);
    if (child === undefined) return undefined;
    out += `${keyTag}${child},`;
  }
  return `${out}]`;
}

function encodeDecodedObject(
  item: Record<string, unknown>,
  nullProto: boolean,
  depth: number,
  count: (len: number) => boolean,
  encode: (value: unknown, depth: number) => string | undefined,
): string | undefined {
  const keys = Object.keys(item);
  if (keys.length > MAX_NODES) return undefined;
  const prefix = nullProto ? 'p:{' : 'o:{';
  if (!count(prefix.length + 1)) return undefined;
  let out = prefix;
  for (const field of keys) {
    const keyTag = `s:${field.length}:${field}:=`;
    if (!count(keyTag.length + 1)) return undefined;
    const child = encode(item[field], depth + 1);
    if (child === undefined) return undefined;
    out += `${keyTag}${child},`;
  }
  return `${out}}`;
}

function encodeMetadata(value: unknown, strict: boolean): Buffer | undefined {
  const memo = new WeakMap<object, string>();
  const active = new WeakSet<object>();
  let nodes = 0;
  let characters = 0;
  const count = (len: number): boolean => (characters += len) <= MAX_DEFINITION_BYTES;
  const encode = (item: unknown, depth: number, owner?: object, key?: string): string | undefined => {
    if (++nodes > MAX_NODES || depth > 80) return undefined;
    if (item === null || typeof item !== 'object') {
      if (strict && typeof item === 'number' && owner && key !== undefined && numberSource(owner, key, item) !== undefined) {
        return undefined;
      }
      const scalar = encodeScalar(item);
      return scalar !== undefined && count(scalar.length) ? scalar : undefined;
    }
    if (strict && (types.isProxy(item) || native(item))) return undefined;
    if (active.has(item)) return undefined;
    const cached = memo.get(item);
    if (cached !== undefined) return count(cached.length) ? cached : undefined;
    const prototype: unknown = Object.getPrototypeOf(item);
    const array = Array.isArray(item);
    if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) return undefined;
    active.add(item);
    const result = strict
      ? encodeStrictContainer(item, array, prototype === null, depth, count, encode)
      : array
        ? encodeDecodedArray(item, depth, count, encode)
        : encodeDecodedObject(item as Record<string, unknown>, prototype === null, depth, count, encode);
    active.delete(item);
    if (result !== undefined) memo.set(item, result);
    return result;
  };
  try {
    const out = encode(value, 0);
    if (out === undefined) return undefined;
    const encoded = Buffer.from(out, 'utf8');
    return encoded.byteLength <= MAX_DEFINITION_BYTES ? encoded : undefined;
  } catch { return undefined; }
}

/** Unsupported metadata retains the existing validator path without reading accessors. */
export function encodeDefinitionMetadata(value: unknown): Buffer | undefined {
  return encodeMetadata(value, true);
}

/** Fast canonical encoder for freshly JSON-decoded definitions without accessor/proxy checks. */
export function encodeDecodedDefinitionMetadata(value: unknown): Buffer | undefined {
  return encodeMetadata(value, false);
}

export function definitionContentHash(value: unknown): string | undefined {
  const encoded = encodeDefinitionMetadata(value);
  return encoded && createHash('sha256').update(encoded).digest('hex');
}

export function definitionAuthority(profile: StructureDefinition, references?: ElementType[]): string | undefined {
  try {
    const origins: unknown[] = [definitionSourceIdentity(profile)];
    const types = references ?? definitionReferences(profile);
    if (!types) return undefined;
    for (const type of types) {
      origins.push([definitionSourceIdentity(elementTypeProfileSource(type)),
        definitionSourceIdentity(elementTypeTargetProfileSource(type))]);
    }
    const encoded = JSON.stringify(origins);
    return encoded.length <= MAX_DEFINITION_BYTES ? encoded : undefined;
  } catch { return undefined; }
}

export function definitionReferences(profile: StructureDefinition): ElementType[] | undefined {
  const references: ElementType[] = [];
  for (const section of [profile.snapshot?.element, profile.differential?.element]) {
    if (section !== undefined && !Array.isArray(section)) return undefined;
    for (const element of section ?? []) {
      if (element.type !== undefined && !Array.isArray(element.type)) return undefined;
      for (const type of element.type ?? []) if (type.profile?.length || type.targetProfile?.length) references.push(type);
    }
  }
  return references;
}

export function definitionSourceIdentity(source: ProfileReferenceSource | undefined | null): unknown {
  if (!source) return source;
  if (types.isProxy(source)) throw new Error('Unsupported definition origin');
  const known = sourceIdentities.get(source);
  if (known) return known;
  const prototype: unknown = Object.getPrototypeOf(source);
  if (prototype !== Object.prototype && prototype !== null) throw new Error('Unsupported definition origin');
  for (const field of Reflect.ownKeys(source)) {
    if (!('value' in Object.getOwnPropertyDescriptor(source, field)!)) throw new Error('Unsupported definition origin');
  }
  const url: unknown = Object.getOwnPropertyDescriptor(source, 'url')?.value;
  const version: unknown = Object.getOwnPropertyDescriptor(source, 'version')?.value;
  if ((url !== undefined && (typeof url !== 'string' || url.length > 8_192))
    || (version !== undefined && (typeof version !== 'string' || version.length > 1_024))) throw new Error('Unsupported definition origin');
  const identity = Object.freeze([url, version, lookupProfilePackageProvenance(source), lookupProfilePackageDirectory(source)]);
  if (Object.isFrozen(source)) sourceIdentities.set(source, identity);
  return identity;
}
