import { createHash } from 'node:crypto';
import { types } from 'node:util';
import { serialize } from 'node:v8';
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

/** Unsupported metadata retains the existing validator path without reading accessors. */
export function encodeDefinitionMetadata(value: unknown): Buffer | undefined {
  const visited = new WeakSet<object>();
  const active = new WeakSet<object>();
  let nodes = 0;
  let characters = 0;
  const visit = (item: unknown, depth: number, owner?: object, key?: string): boolean => {
    if (++nodes > MAX_NODES || depth > 80) return false;
    if (typeof item === 'string') return (characters += item.length) <= MAX_DEFINITION_BYTES;
    if (typeof item === 'number') return Number.isFinite(item)
      && !(owner && key !== undefined && numberSource(owner, key, item) !== undefined);
    if (item === null || item === undefined || typeof item === 'boolean') return true;
    if (typeof item !== 'object' || types.isProxy(item) || native(item) || active.has(item)) return false;
    if (visited.has(item)) return true;
    const prototype: unknown = Object.getPrototypeOf(item);
    const array = Array.isArray(item);
    if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) return false;
    const fields = Reflect.ownKeys(item);
    if (fields.length > MAX_NODES) return false;
    visited.add(item);
    active.add(item);
    for (const field of fields) {
      const descriptor = Object.getOwnPropertyDescriptor(item, field);
      if (!descriptor || !('value' in descriptor)) return false;
      // Issued package symbols are separately represented by definitionAuthority.
      if (typeof field === 'symbol') continue;
      if (!descriptor.enumerable && !(array && field === 'length')) return false;
      if (array && field !== 'length' && !/^(?:0|[1-9]\d*)$/.test(field)) return false;
      if ((characters += field.length) > MAX_DEFINITION_BYTES || !visit(descriptor.value, depth + 1, item, field)) return false;
    }
    active.delete(item);
    return true;
  };
  try {
    if (!visit(value, 0)) return undefined;
    const encoded = serialize(value);
    return encoded.byteLength <= MAX_DEFINITION_BYTES ? encoded : undefined;
  } catch { return undefined; }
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
