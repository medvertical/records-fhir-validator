import { createHash } from 'node:crypto';
import { types } from 'node:util';
import { copyProfilePackageProvenance, type ProfileIdentity as ProfileReferenceSource } from '../package/canonical-pin-provenance.js';
import {
  copyElementTypeProfileSource,
  copyElementTypeTargetProfileSource,
  copyNestedElementProfileSources,
} from '../package/element-profile-reference-provenance.js';
import {
  definitionAuthority,
  definitionContentHash,
  definitionReferences,
  encodeDecodedDefinitionMetadata,
  encodeDefinitionMetadata,
} from './profile-definition-metadata.js';
import type { ElementDefinition, ElementType, StructureDefinition } from './structure-definition-types.js';
import { copyPreparedProfileRules } from './prepared-profile-rules.js';
import { getCompiledProfilePlan, shareCompiledProfilePlan, type CompiledProfilePlan } from './compiled-profile-plan.js';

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
