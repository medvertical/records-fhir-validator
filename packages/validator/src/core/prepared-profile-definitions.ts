import { createHash } from 'node:crypto';
import { types } from 'node:util';
import { getCompiledProfilePlan, shareCompiledProfilePlan, type CompiledProfilePlan } from './compiled-profile-plan.js';
import { copyPreparedProfileRules } from './prepared-profile-rules.js';
import type { ElementDefinition, ElementType, StructureDefinition } from './structure-definition-types.js';
import { numberSource } from '../input/fhir-xml-node-converter.js';
import { copyElementTypeProfileSource, copyElementTypeTargetProfileSource, copyNestedElementProfileSources, copyProfilePackageProvenance, elementTypeProfileSource, elementTypeTargetProfileSource, lookupProfilePackageDirectory, lookupProfilePackageProvenance, type ProfileIdentity as ProfileReferenceSource } from '../package/canonical-pin-context.js';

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

export { getCompiledProfilePlan, type CompiledProfilePlan };

interface DefinitionView {
  bodyHash: string;
  bytes: number;
  fields: Array<[string, unknown]>;
  references: ElementType[];
  sealed: boolean;
}
const views = new WeakMap<StructureDefinition, DefinitionView>();
const leases = new WeakMap<StructureDefinition, object>();
const MAX_RETAINED_BYTES = 48 * 1024 * 1024;
const MAX_DEFINITIONS = 256;

/** Only owned immutable children can avoid another complete metadata traversal. */
export function preparedProfileDefinitionKey(profile: StructureDefinition): string | undefined {
  const view = definitionView(profile);
  if (!view) return undefined;
  const authority = definitionAuthority(profile, view.references);
  return authority === undefined ? undefined : combine(view.bodyHash, authority);
}

export function isPreparedProfileDefinition(profile: unknown): profile is StructureDefinition {
  return isDefinition(profile) && definitionView(profile) !== undefined;
}

export function preparedDefinitionMetadataKey(value: unknown): string | undefined {
  if (isDefinition(value)) return profileDefinitionMetadataKey(value);
  return definitionContentHash(value);
}

export function profileDefinitionMetadataKey(profile: StructureDefinition): string | undefined {
  if (!profile || typeof profile !== 'object' || types.isProxy(profile)) return undefined;
  const owned = preparedProfileDefinitionKey(profile);
  if (owned) return owned;
  const body = definitionContentHash(profile);
  if (!body) return undefined;
  const authority = definitionAuthority(profile);
  return authority === undefined ? undefined : combine(body, authority);
}

/** Intern metadata, never instance values or conformance verdicts. */
export class PreparedProfileDefinitions {
  private readonly definitions = new Map<string, {
    profile: StructureDefinition;
    preparedKey: string;
    bytes: number;
    plan: CompiledProfilePlan;
  }>();
  private bytes = 0;

  clear(): void {
    this.definitions.clear();
    this.bytes = 0;
  }

  owns(value: unknown): boolean {
    return isDefinition(value) && Object.isFrozen(value) && preparedProfileDefinitionKey(value) !== undefined;
  }

  getPlan(profile: StructureDefinition): CompiledProfilePlan {
    return getCompiledProfilePlan(profile);
  }

  /** Consumes plain JSON proved by the embedding decoder, rather than inspecting host objects. */
  prepareDecoded(value: unknown): unknown {
    return isDefinition(value) ? prepareFileProfileDefinition(value) : value;
  }

  prepare(profile: StructureDefinition): StructureDefinition;
  prepare(value: unknown): unknown;
  prepare(value: unknown): unknown {
    if (!isDefinition(value)) return value;
    const view = definitionView(value);
    const encoded = view ? undefined : encodeDefinitionMetadata(value);
    if (!view && !encoded) return value;
    const authority = definitionAuthority(value);
    if (authority === undefined) return value;
    const key = combine(view?.bodyHash ?? digest(encoded!), authority);
    const known = this.definitions.get(key);
    if (known && preparedProfileDefinitionKey(known.profile) === known.preparedKey) return known.profile;
    const prepared = ownDefinition(value, encoded);
    if (!prepared) return value;
    const preparedView = views.get(prepared)!;
    const preparedKey = preparedProfileDefinitionKey(prepared);
    if (!preparedKey) return value;
    if (known) { this.definitions.delete(key); this.bytes -= known.bytes; }
    while (this.definitions.size >= MAX_DEFINITIONS || this.bytes + preparedView.bytes > MAX_RETAINED_BYTES) {
      const oldest = this.definitions.entries().next().value;
      if (!oldest) break;
      this.definitions.delete(oldest[0]);
      this.bytes -= oldest[1].bytes;
    }
    const plan = getCompiledProfilePlan(prepared);
    this.definitions.set(key, { profile: prepared, preparedKey, bytes: preparedView.bytes, plan });
    this.bytes += preparedView.bytes;
    return prepared;
  }
}

/** A decoder can own one template per verified file while every lookup keeps its own reference origins. */
export function prepareFileProfileDefinition(profile: StructureDefinition): StructureDefinition {
  if (definitionView(profile)) return profile;
  try {
    const encoded = encodeDecodedDefinitionMetadata(profile);
    if (!encoded || definitionAuthority(profile) === undefined) return profile;
    freezeDefinition(profile);
    remember(profile, digest(encoded), encoded.byteLength);
    return profile;
  } catch { return profile; }
}

export function copyPreparedProfileDefinition(profile: StructureDefinition, basis?: object): StructureDefinition {
  const view = definitionView(profile);
  if (!view) {
    const copy = structuredClone(profile);
    copyProfilePackageProvenance(profile, copy);
    return copy;
  }
  const { copy, originalRefs, copiedRefs, replacedElements } = copyReferenceDeclarations(profile);
  copyProfilePackageProvenance(profile, copy);
  for (let i = 0; i < originalRefs.length; i++) {
    copyElementTypeProfileSource(originalRefs[i], copiedRefs[i], copySource);
    copyElementTypeTargetProfileSource(originalRefs[i], copiedRefs[i], copySource);
  }
  copyPreparedProfileRules(profile, copy);
  shareCompiledProfilePlan(profile, copy, replacedElements);
  remember(copy, view.bodyHash, view.bytes, copiedRefs);
  if (basis) leases.set(copy, basis);
  return copy;
}

/** Freeze a prepared definition so sealed O(1) view checks and read-only sharing avoid deep clones. */
export function sealPreparedProfileDefinition(profile: StructureDefinition, basis?: object): StructureDefinition {
  const view = definitionView(profile);
  if (!view) return profile;
  if (Object.isFrozen(profile) && basis === undefined) {
    view.sealed = true;
    return profile;
  }
  const copy = Object.freeze(copyPreparedProfileDefinition(profile, basis));
  shareCompiledProfilePlan(profile, copy);
  views.get(copy)!.sealed = true;
  return copy;
}

export function preparedProfileBasis(profile: StructureDefinition): object | undefined {
  return definitionView(profile) ? leases.get(profile) : undefined;
}

export function copyPreparedProfileDependency<T>(value: T, basis: object | undefined): T | undefined {
  return basis && isDefinition(value) && preparedProfileBasis(value) === basis
    ? copyPreparedProfileDefinition(value, basis) as T : undefined;
}

/** Preserve the verified file basis when the loader applies its existing deterministic corrections. */
export function transformedPreparedProfileDefinition(
  original: StructureDefinition, transformed: StructureDefinition,
): StructureDefinition {
  if (original === transformed || !definitionView(original)) return transformed;
  const prepared = ownDefinition(transformed);
  return prepared ? copyPreparedProfileDefinition(prepared, leases.get(original)) : transformed;
}

/** The embedding worker grants this only for a source whose outer operation verifies the basis. */
export function leasePreparedProfileDefinition(value: unknown, basis: object): unknown {
  if (!isDefinition(value) || !definitionView(value)) return value;
  const copy = Object.freeze(copyPreparedProfileDefinition(value, basis));
  views.get(copy)!.sealed = true;
  return copy;
}

function ownDefinition(profile: StructureDefinition, verifiedEncoding?: Buffer): StructureDefinition | undefined {
  try {
    const existing = definitionView(profile);
    if (existing) {
      const copy = copyPreparedProfileDefinition(profile);
      Object.freeze(copy);
      views.get(copy)!.sealed = true;
      return copy;
    }
    const encoded = verifiedEncoding ?? encodeDefinitionMetadata(profile);
    if (!encoded || definitionAuthority(profile) === undefined) return undefined;
    const copied = structuredClone(profile);
    copyProfilePackageProvenance(profile, copied);
    copyNestedElementProfileSources(profile, copied, copySource);
    const prepared = copied;
    const bodyHash = digest(encoded);
    freezeDefinition(prepared);
    remember(prepared, bodyHash, encoded.byteLength);
    return prepared;
  } catch { return undefined; }
}

function definitionView(profile: StructureDefinition): DefinitionView | undefined {
  if (types.isProxy(profile)) return undefined;
  const view = views.get(profile);
  if (!view || Object.getPrototypeOf(profile) !== Object.prototype) return undefined;
  if (view.sealed) return view;
  const keys = Reflect.ownKeys(profile);
  if (keys.filter(key => typeof key === 'string').length !== view.fields.length) return undefined;
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(profile, key);
    if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) return undefined;
  }
  return view.fields.every(([key, value]) => Object.getOwnPropertyDescriptor(profile, key)?.value === value)
    ? view : undefined;
}

function remember(profile: StructureDefinition, bodyHash: string, bytes: number, references?: ElementType[]): void {
  views.set(profile, { bodyHash, bytes, fields: Object.entries(profile), references: references ?? definitionReferences(profile) ?? [],
    sealed: Object.isFrozen(profile) });
}

function isDefinition(value: unknown): value is StructureDefinition {
  return value !== null && typeof value === 'object' && !types.isProxy(value)
    && Object.getOwnPropertyDescriptor(value, 'resourceType')?.value === 'StructureDefinition';
}

function combine(body: string, authority: string): string {
  return createHash('sha256').update(body).update(authority).digest('hex');
}

function copySource(source: ProfileReferenceSource): ProfileReferenceSource {
  const copy = { url: source.url, version: source.version };
  copyProfilePackageProvenance(source, copy);
  return Object.freeze(copy);
}

function copyReferenceDeclarations(profile: StructureDefinition): {
  copy: StructureDefinition;
  originalRefs: ElementType[];
  copiedRefs: ElementType[];
  replacedElements: Map<ElementDefinition, ElementDefinition>;
} {
  const copy = { ...profile };
  const originalRefs: ElementType[] = [];
  const copiedRefs: ElementType[] = [];
  const replacedElements = new Map<ElementDefinition, ElementDefinition>();
  for (const section of ['snapshot', 'differential'] as const) {
    const sectionElements = profile[section]?.element;
    if (!sectionElements) continue;
    let elements: ElementDefinition[] | undefined;
    for (let i = 0; i < sectionElements.length; i++) {
      const element = sectionElements[i];
      if (!element.type?.some(type => type.profile?.length || type.targetProfile?.length)) continue;
      if (!elements) elements = sectionElements.slice();
      const elementCopy: ElementDefinition = { ...element, type: element.type.map(type => {
        if (!type.profile?.length && !type.targetProfile?.length) return type;
        const typeCopy = { ...type };
        originalRefs.push(type);
        copiedRefs.push(typeCopy);
        return Object.freeze(typeCopy);
      }) };
      Object.freeze(elementCopy.type);
      const frozenElementCopy = Object.freeze(elementCopy);
      elements[i] = frozenElementCopy;
      replacedElements.set(element, frozenElementCopy);
    }
    if (elements) {
      Object.freeze(elements);
      copy[section] = Object.freeze({ ...profile[section], element: elements });
    }
  }
  return { copy, originalRefs, copiedRefs, replacedElements };
}

function freezeDefinition(value: unknown, visited = new WeakSet<object>()): void {
  if (!value || typeof value !== 'object' || visited.has(value)) return;
  visited.add(value);
  for (const child of Object.values(value)) freezeDefinition(child, visited);
  Object.freeze(value);
}

function digest(encoded: Buffer): string {
  return createHash('sha256').update(encoded).digest('hex');
}
