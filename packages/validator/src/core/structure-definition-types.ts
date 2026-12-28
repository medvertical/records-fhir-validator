import type { ValidationIssue } from '@records-fhir/validation-types';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createValidationIssue } from '../issues/index.js';

export interface ValidationCanonicalAliases {
  profiles?: Readonly<Record<string, string>>;
  codeSystems?: Readonly<Record<string, string>>;
}
interface AliasContext { profiles: ReadonlyMap<string, string>; codeSystems: ReadonlyMap<string, string> }
const current = new AsyncLocalStorage<AliasContext>();

export function createValidationCanonicalAliasContext(aliases: ValidationCanonicalAliases = {}): AliasContext {
  const compile = (entries: Readonly<Record<string, string>> = {}) => {
    if (Object.keys(entries).length > 256) throw new Error('Canonical alias budget exceeded');
    const result = new Map<string, string>();
    for (const [source, target] of Object.entries(entries)) {
      if (!source || !target || /[\s|]/.test(source + target) || source.length > 2000 || target.length > 2000
        || source === target || Object.hasOwn(entries, target)) throw new Error('Invalid or chained canonical alias');
      result.set(source, target);
    }
    return result;
  };
  return { profiles: compile(aliases.profiles), codeSystems: compile(aliases.codeSystems) };
}

/** Every engine invocation establishes its own scope, including a neutral engine nested in a module run. */
export function withValidationCanonicalAliases<T>(context: AliasContext, run: () => T): T {
  return current.run(context, run);
}

export function selectedCanonicalAlias(kind: keyof AliasContext, canonical: string): string {
  return current.getStore()?.[kind].get(canonical) ?? canonical;
}

export type FhirVersionFamily = 'R4' | 'R5' | 'R6';

export function fhirVersionFamily(sd: { resourceType: unknown; fhirVersion?: unknown }): FhirVersionFamily | null {
  const sdFhirVersion = sd.fhirVersion;
  if (typeof sdFhirVersion !== 'string' || !/^[456]\.\d+\.\d+(?:-[^\s|]+)?$/.test(sdFhirVersion)) return null;
  if (sdFhirVersion.startsWith('4.')) return 'R4';
  if (sdFhirVersion.startsWith('5.')) return 'R5';
  if (sdFhirVersion.startsWith('6.')) return 'R6';
  return null;
}

export function matchesRequestedFhirVersion(
  sd: { resourceType: unknown; fhirVersion?: unknown },
  fhirVersion: FhirVersionFamily
): boolean {
  const family = fhirVersionFamily(sd);
  return sd.fhirVersion === undefined || family === fhirVersion;
}

/**
 * `http://hl7.org/fhir/5.0/StructureDefinition/extension-AuditEvent.category`
 * carries an element of FHIR 5.0 into another release. Its definition is
 * published for the release that uses it (`hl7.fhir.uv.xver-r5.r4` for R4),
 * so the version in the URL says nothing about where it may be used.
 */
const CROSS_VERSION_EXTENSION_URL = /^https?:\/\/hl7\.org\/fhir\/(\d\.\d)(?:\.\d+)?\/StructureDefinition\/extension-/;
const CROSS_VERSION_PROFILE_URL = /^https?:\/\/hl7\.org\/fhir\/[456]\.0(?:\.\d+)?\/StructureDefinition\/profile-/;

export function crossVersionExtensionSourceRelease(url: string): string | null {
  return url.match(CROSS_VERSION_EXTENSION_URL)?.[1] ?? null;
}

export function urlFhirVersionFamily(url: string): FhirVersionFamily | null {
  if (crossVersionExtensionSourceRelease(url) || CROSS_VERSION_PROFILE_URL.test(url)) return null;
  const match = url.match(/\/fhir\/([456])\.0(?:\.\d+)?\/StructureDefinition\//);
  if (!match) return null;
  if (match[1] === '4') return 'R4';
  if (match[1] === '5') return 'R5';
  if (match[1] === '6') return 'R6';
  return null;
}

export function urlMatchesRequestedFhirVersion(
  url: string,
  fhirVersion: FhirVersionFamily
): boolean {
  if (!parseProfileCanonical(url)) return false;
  const family = urlFhirVersionFamily(url);
  return !family || family === fhirVersion;
}

export function normalizeVersionedCoreStructureDefinitionUrl(
  url: string,
  fhirVersion: FhirVersionFamily
): string {
  if (!urlMatchesRequestedFhirVersion(url, fhirVersion) || crossVersionExtensionSourceRelease(url)
    || CROSS_VERSION_PROFILE_URL.test(url)) return url;

  const [canonicalUrl, version] = url.split('|');
  const match = canonicalUrl.match(/^http:\/\/hl7\.org\/fhir\/[456]\.0(?:\.\d+)?\/StructureDefinition\/(.+)$/);
  if (!match) return url;

  const normalized = `http://hl7.org/fhir/StructureDefinition/${match[1]}`;
  return version ? `${normalized}|${version}` : normalized;
}

/** Preserve the original canonical when a policy adds an edition pin. */
export function resolveProfileRequest(
  url: string,
  family: FhirVersionFamily,
  resolvePinnedCanonical: (canonical: string) => string,
): string | null {
  if (!urlMatchesRequestedFhirVersion(url, family)) return null;
  const lookup = normalizeVersionedCoreStructureDefinitionUrl(url, family);
  const resolved = resolvePinnedCanonical(lookup);
  if (!urlMatchesRequestedFhirVersion(resolved, family)
    || parseProfileCanonical(resolved)?.canonical !== parseProfileCanonical(lookup)?.canonical) return null;
  return resolved;
}

export function parseProfileCanonical(url: string): { canonical: string; version?: string } | null {
  const parts = url.split('|');
  if (parts.length > 2 || !parts[0] || /\s/.test(parts[0])) return null;
  if (parts.length === 2 && (!parts[1] || /\s/.test(parts[1]))) return null;
  return { canonical: parts[0], ...(parts.length === 2 ? { version: parts[1] } : {}) };
}

/** R5/R6 partial canonical versions name a selection range, not a patch alias. */
export function isPartialCanonicalVersion(version: string | undefined, family: FhirVersionFamily): boolean {
  return family !== 'R4' && typeof version === 'string' && /^\d+(?:\.\d+)?$/.test(version);
}

export function canonicalVersionMatches(actual: string | undefined, requested: string, family: FhirVersionFamily): boolean {
  if (actual === requested) return true;
  if (typeof actual !== 'string' || !isPartialCanonicalVersion(requested, family)) return false;
  return actual.startsWith(`${requested}.`) && /^\d+(?:\.\d+){1,2}(?:[-+][^\s|]+)?$/.test(actual);
}

/** US Core canonicals whose id is not all lower case; a case alias resolves to them. */
const US_CORE_MIXED_CASE_IDS = new Map(['us-core-genderIdentity'].map(id => [id.toLowerCase(), id]));

export function normalizeKnownStructureDefinitionCanonicalUrl(url: string): string {
  const [canonicalUrl, version] = url.split('|');
  const normalizedUsCore = canonicalUrl.replace(
    /^(https?:\/\/hl7\.org\/fhir\/us\/core\/StructureDefinition\/)(us-core-[^/|]+)$/i,
    (_match, prefix: string, profileId: string) =>
      `${prefix}${US_CORE_MIXED_CASE_IDS.get(profileId.toLowerCase()) ?? profileId.toLowerCase()}`,
  );
  const normalizedDaVinci = normalizedUsCore.replace(
    /^https?:\/\/hl7\.org\/fhir\/us\/davinci-crd(?:\/R4)?\/StructureDefinition\/profile-devicerequest-r4$/i,
    'http://hl7.org/fhir/us/davinci-crd/StructureDefinition/profile-devicerequest',
  );
  const normalized = selectedCanonicalAlias('profiles', normalizedDaVinci);
  return version ? `${normalized}|${version}` : normalized;
}

export function cacheKeyForProfile(
  url: string,
  fhirVersion: FhirVersionFamily
): string {
  return `${url}:${fhirVersion}`;
}

/**
 * StructureDefinition Types
 * 
 * Type definitions for StructureDefinition and related types.
 * Extracted from structure-definition-loader.ts to break circular dependencies.
 */

export interface StructureDefinition {
  [key: string]: unknown;
  resourceType: 'StructureDefinition';
  id?: string;
  url: string;
  version?: string;
  name: string;
  title?: string;
  status: string;
  kind: string;
  abstract: boolean;
  type: string;
  baseDefinition?: string;
  contextInvariant?: string[];
  extension?: StructureDefinitionExtension[];
  differential?: {
    element: ElementDefinition[];
  };
  snapshot?: {
    element: ElementDefinition[];
  };
}

export interface StructureDefinitionExtension {
  url?: string;
  valueCanonical?: string;
  [key: string]: unknown;
}

export interface ElementDefinition {
  [key: string]: unknown;
  id?: string;
  path: string;
  short?: string;
  definition?: string;
  min?: number;
  max?: string;
  type?: ElementType[];
  contentReference?: string;
  constraint?: Constraint[];
  extension?: Array<Record<string, unknown>>;
  binding?: Binding;
  mustHaveValue?: boolean;
  valueAlternatives?: string[];
  mustSupport?: boolean;
  isModifier?: boolean;
  sliceName?: string; // Name of the slice (if this element is part of a slice)
  slicing?: SlicingDefinition; // Slicing definition for this element
  // Additional properties used by deep-profile-validator
  maxLength?: number;
  // Fixed values (polymorphic - fixedString, fixedCode, etc.)
  [key: `fixed${string}`]: unknown;
  // Pattern values (polymorphic - patternCodeableConcept, etc.)
  [key: `pattern${string}`]: unknown;
  // Min/max values (polymorphic - minValueInteger, maxValueDecimal, etc.)
  [key: `minValue${string}`]: unknown;
  [key: `maxValue${string}`]: unknown;
}

export interface SlicingDefinition {
  discriminator?: SlicingDiscriminator[];
  rules?: 'closed' | 'open' | 'openAtEnd';
  ordered?: boolean;
  description?: string;
}

export interface SlicingDiscriminator {
  type: 'value' | 'pattern' | 'type' | 'profile' | 'exists';
  path: string;
}

export interface ElementType {
  code: string;
  profile?: string[];
  _profile?: Array<Record<string, unknown> | null>;
  targetProfile?: string[];
  _targetProfile?: Array<Record<string, unknown> | null>;
  aggregation?: string[];
}

export interface Constraint {
  key: string;
  severity: 'error' | 'warning';
  human: string;
  expression?: string; // FHIRPath expression
  xpath?: string;
  source?: string;
}

export interface Binding {
  strength: 'required' | 'extensible' | 'preferred' | 'example';
  valueSet?: string;
  description?: string;
  extension?: Array<Record<string, unknown>>;
  additional?: Array<Record<string, unknown>>;
}

/**
 * A misspelt canonical that Records resolves through a known alias (US Core's
 * `us-core-Coverage`) is validated against the profile it means, but no
 * published profile carries that url, so any other consumer fails to find it.
 */
export function profileCanonicalAliasIssue(
  resource: unknown,
  resourceType: string,
  profileUrl: string,
  structureDef: StructureDefinition,
): ValidationIssue | null {
  const declaredCanonical = profileUrl.split('|')[0];
  if (!structureDef.url || declaredCanonical === structureDef.url) return null;
  if (normalizeKnownStructureDefinitionCanonicalUrl(declaredCanonical) !== structureDef.url) return null;
  const index = declaredProfiles(resource).indexOf(profileUrl);
  return createValidationIssue({
    code: 'profile-canonical-alias',
    path: `${resourceType}.meta.profile${index >= 0 ? `[${index}]` : ''}`,
    resourceType,
    profile: profileUrl,
    customMessage:
      `Profile reference '${profileUrl}' does not match a published canonical; validated against ${structureDef.url}`,
    details: { profile: profileUrl, resolvedProfile: structureDef.url },
  });
}

function declaredProfiles(resource: unknown): unknown[] {
  if (typeof resource !== 'object' || resource === null) return [];
  const meta = (resource as { meta?: unknown }).meta;
  const profiles = typeof meta === 'object' && meta !== null ? (meta as { profile?: unknown }).profile : undefined;
  return Array.isArray(profiles) ? profiles : [];
}

export interface StructuralPlainElementMeta {
  readonly rootType: string;
  readonly parentPath: string;
  readonly isOptionalPlain: boolean;
}

/**
 * Pre-compiled O(1) lookup tables over a StructureDefinition's elements.
 * Cached per StructureDefinition via WeakMap for automatic GC and zero
 * repeated O(N) scans across validations of the same profile.
 */
export interface CompiledProfilePlan {
  readonly hasSnapshot: boolean;
  readonly hasContentReferences: boolean;
  readonly isFrozen: boolean;
  readonly idsIndexable: boolean;
  readonly elements: readonly ElementDefinition[];
  readonly elementsByPath: ReadonlyMap<string, ElementDefinition>;
  readonly elementsListByPath: ReadonlyMap<string, readonly ElementDefinition[]>;
  readonly elementsById: ReadonlyMap<string, ElementDefinition>;
  readonly directChildrenByParent: ReadonlyMap<string, readonly ElementDefinition[]>;
  readonly choicePropertyMap: ReadonlyMap<string, ReadonlyMap<string, ElementDefinition>>;
  readonly slicesByPath: ReadonlyMap<string, readonly ElementDefinition[]>;
  readonly slicingRoots: ReadonlyMap<string, ElementDefinition>;
  readonly slicingElements: readonly ElementDefinition[];
  readonly requiredElements: readonly ElementDefinition[];
  readonly unslicedElements: readonly ElementDefinition[];
  readonly structuralMetaByElement: ReadonlyMap<ElementDefinition, StructuralPlainElementMeta>;
  readonly constrainedPaths: ReadonlySet<string>;
  getSliceDescendants(slicePrefix: string): readonly ElementDefinition[];
  getAncestorsById(id: string | undefined): readonly ElementDefinition[];
}

function remapElement(
  el: ElementDefinition,
  replaced: ReadonlyMap<ElementDefinition, ElementDefinition>,
): ElementDefinition {
  return replaced.get(el) ?? el;
}

function remapArray(
  items: readonly ElementDefinition[],
  replaced: ReadonlyMap<ElementDefinition, ElementDefinition>,
): readonly ElementDefinition[] {
  let changed = false;
  for (let i = 0; i < items.length; i++) {
    if (replaced.has(items[i])) {
      changed = true;
      break;
    }
  }
  if (!changed) return items;
  return items.map(item => remapElement(item, replaced));
}

function remapValueMap(
  source: ReadonlyMap<string, ElementDefinition>,
  replaced: ReadonlyMap<ElementDefinition, ElementDefinition>,
): ReadonlyMap<string, ElementDefinition> {
  let copy: Map<string, ElementDefinition> | undefined;
  for (const [key, value] of source) {
    const next = replaced.get(value);
    if (next) {
      if (!copy) copy = new Map(source);
      copy.set(key, next);
    }
  }
  return copy ?? source;
}

function remapListMap(
  source: ReadonlyMap<string, readonly ElementDefinition[]>,
  replaced: ReadonlyMap<ElementDefinition, ElementDefinition>,
): ReadonlyMap<string, readonly ElementDefinition[]> {
  let copy: Map<string, readonly ElementDefinition[]> | undefined;
  for (const [key, list] of source) {
    const remapped = remapArray(list, replaced);
    if (remapped !== list) {
      if (!copy) copy = new Map(source);
      copy.set(key, remapped);
    }
  }
  return copy ?? source;
}

function remapChoiceMap(
  source: ReadonlyMap<string, ReadonlyMap<string, ElementDefinition>>,
  replaced: ReadonlyMap<ElementDefinition, ElementDefinition>,
): ReadonlyMap<string, ReadonlyMap<string, ElementDefinition>> {
  let copy: Map<string, ReadonlyMap<string, ElementDefinition>> | undefined;
  for (const [parentPath, inner] of source) {
    const remapped = remapValueMap(inner, replaced);
    if (remapped !== inner) {
      if (!copy) copy = new Map(source);
      copy.set(parentPath, remapped);
    }
  }
  return copy ?? source;
}

function remapStructuralMeta(
  source: ReadonlyMap<ElementDefinition, StructuralPlainElementMeta>,
  replaced: ReadonlyMap<ElementDefinition, ElementDefinition>,
): ReadonlyMap<ElementDefinition, StructuralPlainElementMeta> {
  let copy: Map<ElementDefinition, StructuralPlainElementMeta> | undefined;
  for (const [orig, next] of replaced) {
    const meta = source.get(orig);
    if (meta) {
      if (!copy) copy = new Map(source);
      copy.delete(orig);
      copy.set(next, meta);
    }
  }
  return copy ?? source;
}

/**
 * Reuse an existing CompiledProfilePlan when `copyReferenceDeclarations` only
 * shallow-copied a subset of ElementDefinitions to isolate ElementType provenance.
 */
export function remapCompiledProfilePlan(
  plan: CompiledProfilePlan,
  isFrozen: boolean,
  replaced: ReadonlyMap<ElementDefinition, ElementDefinition>,
): CompiledProfilePlan {
  if (replaced.size === 0) {
    return plan.isFrozen === isFrozen ? plan : { ...plan, isFrozen };
  }
  const elements = remapArray(plan.elements, replaced);
  const elementsByPath = remapValueMap(plan.elementsByPath, replaced);
  const elementsListByPath = remapListMap(plan.elementsListByPath, replaced);
  const elementsById = remapValueMap(plan.elementsById, replaced);
  const directChildrenByParent = remapListMap(plan.directChildrenByParent, replaced);
  const choicePropertyMap = remapChoiceMap(plan.choicePropertyMap, replaced);
  const slicesByPath = remapListMap(plan.slicesByPath, replaced);
  const slicingRoots = remapValueMap(plan.slicingRoots, replaced);
  const slicingElements = remapArray(plan.slicingElements, replaced);
  const requiredElements = remapArray(plan.requiredElements, replaced);
  const unslicedElements = remapArray(plan.unslicedElements, replaced);
  const structuralMetaByElement = remapStructuralMeta(plan.structuralMetaByElement, replaced);
  const sliceCache = new Map<string, readonly ElementDefinition[]>();

  return {
    hasSnapshot: plan.hasSnapshot,
    hasContentReferences: plan.hasContentReferences,
    isFrozen,
    idsIndexable: plan.idsIndexable,
    elements,
    elementsByPath,
    elementsListByPath,
    elementsById,
    directChildrenByParent,
    choicePropertyMap,
    slicesByPath,
    slicingRoots,
    slicingElements,
    requiredElements,
    unslicedElements,
    structuralMetaByElement,
    constrainedPaths: plan.constrainedPaths,
    getSliceDescendants(slicePrefix: string): readonly ElementDefinition[] {
      const cached = sliceCache.get(slicePrefix);
      if (cached) return cached;
      const remapped = remapArray(plan.getSliceDescendants(slicePrefix), replaced);
      sliceCache.set(slicePrefix, remapped);
      return remapped;
    },
    getAncestorsById(id: string | undefined): readonly ElementDefinition[] {
      return remapArray(plan.getAncestorsById(id), replaced);
    },
  };
}

/**
 * Snapshots of the definitions an absolute contentReference names, other than
 * the one being expanded (for most profiles: the base resource).
 */
export interface ContentReferenceSources {
  ownUrl?: string;
  elementsOf(url: string): ElementDefinition[] | undefined;
}

export class ContentReferenceElementsCache {
  private readonly expanded = new WeakMap<ElementDefinition[], Map<string, ElementDefinition[]>>();

  get(elements: ElementDefinition[], variant: string): ElementDefinition[] | undefined {
    return this.expanded.get(elements)?.get(variant);
  }

  set(elements: ElementDefinition[], variant: string, expanded: ElementDefinition[]): void {
    const variants = this.expanded.get(elements) ?? new Map<string, ElementDefinition[]>();
    variants.set(variant, expanded);
    this.expanded.set(elements, variants);
  }
}

/**
 * The element paths present in `value`, rooted at its resource type and
 * without indices (`Questionnaire.item.item`), primitive sidecars folded in.
 */
export function instanceElementPaths(value: unknown): Set<string> {
  const paths = new Set<string>();
  const root = value && typeof value === 'object' ? (value as { resourceType?: unknown }).resourceType : undefined;
  if (typeof root !== 'string') return paths;
  // A value that contains itself adds no path beyond its first visit on that branch.
  const ancestors = new Set<object>();
  const pending: Array<[unknown, string] | [object, null]> = [[value, root]];
  while (pending.length > 0) {
    const [node, path] = pending.pop()!;
    if (path === null) { ancestors.delete(node as object); continue; }
    if (!node || typeof node !== 'object' || ancestors.has(node)) continue;
    ancestors.add(node);
    pending.push([node, null]);
    if (Array.isArray(node)) {
      for (const item of node) pending.push([item, path]);
    } else {
      for (const [key, child] of Object.entries(node)) {
        if (key === 'resourceType') continue;
        const childPath = `${path}.${key.startsWith('_') ? key.slice(1) : key}`;
        paths.add(childPath);
        pending.push([child, childPath]);
      }
    }
  }
  return paths;
}

/** Loads the snapshots the absolute contentReferences of `structureDef` name. */
export async function loadContentReferenceSources(
  structureDef: StructureDefinition,
  load: (url: string) => Promise<StructureDefinition | null | undefined>,
): Promise<ContentReferenceSources> {
  const ownUrl = typeof structureDef.url === 'string' ? structureDef.url : undefined;
  const urls = new Set<string>();
  for (const element of structureDef.snapshot?.element ?? []) {
    const url = parseContentReference(element)?.url;
    if (url && !sameCanonical(url, ownUrl)) urls.add(url);
  }
  const loaded = new Map<string, ElementDefinition[]>();
  for (const url of urls) {
    const definition = await load(url).catch(() => null);
    const elements = definition?.snapshot?.element;
    if (Array.isArray(elements)) loaded.set(url, elements);
  }
  return { ownUrl, elementsOf: url => loaded.get(url) };
}

/**
 * Copies the referenced content model to every contentReference element
 * (`Questionnaire.item.item` → `#Questionnaire.item`). A local reference names
 * an element of the same snapshot; an absolute one, as IG-publisher profiles
 * write it, names the element in that definition — usually the base resource,
 * so a nested Composition.section follows the base rules, not the profile's
 * top-level ones (ProfileUtilities.getChildMap in the reference validator).
 * Without `sources` every reference resolves locally.
 *
 * A recursive model has no depth of its own. The snapshot's own recursion
 * points are always expanded; deeper ones only where `instancePaths` shows
 * the instance at hand reaches them.
 */
const MAX_CONTENT_REFERENCE_DEPTH = 12;

export function expandContentReferenceElements(
  elements: ElementDefinition[],
  cache: ContentReferenceElementsCache = new ContentReferenceElementsCache(),
  instancePaths?: ReadonlySet<string>,
  sources?: ContentReferenceSources,
): ElementDefinition[] {
  const variant = sources ? 'sourced' : 'local';
  let snapshotLevel = cache.get(elements, variant);
  if (!snapshotLevel) {
    const result = expandWithMeta(elements, sources);
    snapshotLevel = result.expanded;
    if (!sources || !result.hasUnresolvedForeign) {
      cache.set(elements, variant, snapshotLevel);
    }
  }
  const reachesDeeper = instancePaths !== undefined && snapshotLevel.some((element, index) =>
    index >= elements.length && element.contentReference !== undefined && instancePaths.has(element.path));
  return reachesDeeper ? expandWithMeta(elements, sources, instancePaths).expanded : snapshotLevel;
}

function expandWithMeta(
  elements: ElementDefinition[],
  sources?: ContentReferenceSources,
  instancePaths?: ReadonlySet<string>,
): { expanded: ElementDefinition[]; hasUnresolvedForeign: boolean } {
  const expanded: ElementDefinition[] = [...elements];
  const seen = new Set(elements.map(element => element.id ?? element.path));
  const recursionPoints: Array<{ element: ElementDefinition; depth: number }> = elements.map(element => ({ element, depth: 0 }));
  let hasUnresolvedForeign = false;

  for (let index = 0; index < recursionPoints.length; index += 1) {
    const { element, depth } = recursionPoints[index];
    if (depth >= MAX_CONTENT_REFERENCE_DEPTH) continue;
    const reference = parseContentReference(element);
    if (!reference || reference.path === element.path || isSliceScoped(element)) continue;
    let foreign: ElementDefinition[] | undefined;
    if (reference.url && !sameCanonical(reference.url, sources?.ownUrl)) {
      foreign = sources?.elementsOf(reference.url);
      if (foreign === undefined) hasUnresolvedForeign = true;
    }

    const referenceChildPrefix = `${reference.path}.`;
    for (const referenceChild of foreign ?? elements) {
      if (!referenceChild.path.startsWith(referenceChildPrefix)) continue;
      // Slice-scoped constraints (binding, fixed values) apply only where the
      // discriminator matched; copying them to the recursion point would make
      // them fire on every nested occurrence. Only the unsliced tree carries
      // the referenced content model.
      if (isSliceScoped(referenceChild)) continue;

      const suffix = referenceChild.path.slice(reference.path.length);
      const path = `${element.path}${suffix}`;
      const id = rewriteContentReferenceId(referenceChild.id, reference.path, element.id ?? element.path, path);
      const key = id ?? path;
      if (seen.has(key)) continue;

      const copy = { ...referenceChild, id, path };
      // A nested local reference of the foreign definition stays in it.
      if (foreign && copy.contentReference?.startsWith('#')) {
        copy.contentReference = `${reference.url}${copy.contentReference}`;
      }
      expanded.push(copy);
      seen.add(key);
      if (copy.contentReference && instancePaths?.has(path)) {
        recursionPoints.push({ element: copy, depth: depth + 1 });
      }
    }
  }
  return { expanded, hasUnresolvedForeign };
}

function isSliceScoped(element: ElementDefinition): boolean {
  return typeof element.id === 'string' && element.id.includes(':');
}

/** Base-spec snapshots use the local form "#Type.path", IG-publisher profiles "<sd-url>#Type.path". */
function parseContentReference(element: ElementDefinition): { url?: string; path: string } | null {
  const { contentReference } = element;
  if (typeof contentReference !== 'string') return null;
  const fragmentIndex = contentReference.indexOf('#');
  if (fragmentIndex < 0) return null;
  const path = contentReference.slice(fragmentIndex + 1);
  if (path.length === 0) return null;
  return fragmentIndex > 0 ? { url: contentReference.slice(0, fragmentIndex), path } : { path };
}

function sameCanonical(left: string, right: string | undefined): boolean {
  return right !== undefined && left.split('|')[0] === right.split('|')[0];
}

function rewriteContentReferenceId(
  referenceId: string | undefined,
  referencePath: string,
  targetBase: string,
  fallbackPath: string,
): string {
  return referenceId?.startsWith(referencePath)
    ? `${targetBase}${referenceId.slice(referencePath.length)}`
    : fallbackPath;
}
