import { AsyncLocalStorage } from 'node:async_hooks';
import { isConcreteChoiceProperty } from '../core/fhir-primitive-sidecar.js';
import type { ElementDefinition, SlicingDefinition, StructureDefinition } from '../core/structure-definition-types.js';
import { matchesPattern } from './complies-with-slicing.js';
import { satisfiesProfileInvariants, type SliceProfileConformanceContext } from './fhirpath-expression-fixer.js';
import { extractFixedEntry, extractPatternEntry, type SliceDefinition } from './slice-preparation-scope.js';
import { getTypeSpecsForDiscriminator, typeCodeMatchesValue } from './slice-type-discriminator.js';
import { getValueAtPath } from './slice-type-shapes.js';
import { valueMatchesFixedConstraint } from './slice-utils.js';

interface SliceInstanceEvidence {
  ancestry: WeakMap<object, ReadonlySet<string>>;
  conformingSlices: WeakMap<object, ReadonlySet<string>>;
  typedSlice: WeakMap<object, string>;
  partialProfileMembership: WeakMap<object, ReadonlyMap<string, boolean | undefined>>;
}
const scopes = new AsyncLocalStorage<SliceInstanceEvidence>();
const standalone = createEvidence();
function createEvidence(): SliceInstanceEvidence {
  return { ancestry: new WeakMap(), conformingSlices: new WeakMap(), typedSlice: new WeakMap(), partialProfileMembership: new WeakMap() };
}
/** A shared instance object may be validated concurrently under different selected definitions. */
export function withSliceInstanceEvidence<T>(run: () => T): T {
  return scopes.run(createEvidence(), run);
}
export function sliceInstanceEvidence(): SliceInstanceEvidence {
  return scopes.getStore() ?? standalone;
}

type ResolvedProfile = Pick<StructureDefinition, 'type' | 'snapshot'> & { url?: string };
type ProfileResolverFn = (profileUrl: string) => Promise<ResolvedProfile | null>;

const MAX_NESTED_DATATYPE_PROFILE_DEPTH = 12;
const QUANTITY_SPECIALIZATIONS = new Set([
  'Age', 'Count', 'Distance', 'Duration', 'MoneyQuantity', 'SimpleQuantity',
]);

export type { SliceProfileConformanceContext };

/**
 * Datatypes carry no meta.profile. Each profile alternative must hold its
 * own cardinalities, fixed/pattern values, and invariants; an unavailable
 * alternative remains unknown. The slicing invocation isolates this evidence.
 */

export async function prepareDatatypeProfileConformance(
  elements: unknown[],
  slices: SliceDefinition[],
  slicing: SlicingDefinition,
  resolveProfile: ProfileResolverFn | null,
  context: SliceProfileConformanceContext = {},
): Promise<void> {
  const byProfileAtThis = (slicing.discriminator ?? [])
    .some(discriminator => discriminator.type === 'profile' && (discriminator.path || '$this') === '$this');
  const values = elements.filter((element): element is Record<string, unknown> =>
    isRecord(element) && typeof element.resourceType !== 'string');
  if (!resolveProfile || !byProfileAtThis || values.length === 0) return;

  const unavailableSlices = new Set<string>();
  const profilesBySlice = new Map<string, Array<Pick<StructureDefinition, 'snapshot'> & { url?: string }>>();
  const nestedProfileLookup = new Map<string, ResolvedProfile | null>();
  for (const slice of slices) {
    const urls = getTypeSpecsForDiscriminator(slice, '$this').flatMap(spec => spec.profile ?? []);
    if (urls.length === 0) { unavailableSlices.add(slice.sliceName); continue; }
    const profiles = await Promise.all(urls.map(url => resolveProfile(url).catch(() => null)));
    if (profiles.some(profile => !profile?.snapshot?.element?.length)) unavailableSlices.add(slice.sliceName);
    const resolved = profiles.filter((profile): profile is ResolvedProfile => Boolean(profile?.snapshot?.element?.length));
    profilesBySlice.set(slice.sliceName, resolved);
    for (const profile of resolved) {
      await preloadNestedDatatypeProfiles(profile, resolveProfile, nestedProfileLookup, 1);
    }
  }
  for (const value of values) {
    const memberships = new Map(slices.map(slice => [slice.sliceName, profileConformance(
      value, profilesBySlice.get(slice.sliceName) ?? [], context, unavailableSlices.has(slice.sliceName),
      nestedProfileLookup,
    )]));
    const evidence = sliceInstanceEvidence();
    evidence.conformingSlices.delete(value);
    evidence.partialProfileMembership.delete(value);
    if ([...memberships.values()].some(state => state === undefined)) {
      evidence.partialProfileMembership.set(value, memberships);
    } else evidence.conformingSlices.set(value, new Set([...memberships]
      .filter(([, state]) => state === true).map(([sliceName]) => sliceName)));
  }
}

/**
 * A resource that declares none of the slices' profiles is placed the same
 * way where two slices admit its type: IHE MHD's SubmissionSet and Folder
 * entries are both Lists, told apart by the code each profile fixes. A slice
 * that admits the type without a readable profile decides nothing.
 */
export async function prepareResourceProfileConformance(
  elements: unknown[],
  slices: SliceDefinition[],
  path: string,
  resolveProfile: ProfileResolverFn,
  context: SliceProfileConformanceContext = {},
): Promise<void> {
  const resources = elements
    .flatMap(element => [getValueAtPath(element, path) ?? []].flat())
    .filter((value): value is Record<string, unknown> => isRecord(value) && typeof value.resourceType === 'string');
  if (resources.length === 0) return;

  const admitting = await Promise.all(slices.map(async slice => {
    const specs = getTypeSpecsForDiscriminator(slice, path);
    const urls = specs.flatMap(spec => spec.profile ?? []);
    const profiles = await Promise.all(urls.map(url => resolveProfile(url).catch(() => null)));
    return { sliceName: slice.sliceName, codes: specs.map(spec => spec.code), profiles };
  }));
  if (admitting.some(slice => slice.profiles.some(profile => !profile?.snapshot?.element?.length))) return;

  for (const resource of resources) {
    const candidates = admitting.filter(slice => slice.codes.includes(resource.resourceType as string)
      || slice.profiles.some(profile => profile?.type === resource.resourceType));
    if (candidates.length === 0 || candidates.some(slice => slice.profiles.length === 0)) continue;
    const ofType = (slice: typeof candidates[number]) =>
      slice.profiles.filter((profile): profile is ResolvedProfile => profile?.type === resource.resourceType);
    const memberships = candidates.map(slice => [slice.sliceName, profileConformance(
      resource, ofType(slice), context, slice.profiles.some(profile =>
        !profile?.type || profile.type === 'Resource' || profile.type === 'DomainResource'),
    )] as const);
    const evidence = sliceInstanceEvidence();
    evidence.conformingSlices.delete(resource);
    evidence.partialProfileMembership.delete(resource);
    if (memberships.some(([, state]) => state === undefined)) {
      const partial = new Map<string, boolean | undefined>(memberships);
      for (const slice of admitting) {
        if (!partial.has(slice.sliceName) && slice.profiles.length > 0 && slice.profiles.every(profile =>
          typeof profile?.type === 'string' && profile.type !== resource.resourceType
          && typeCodeMatchesValue('Resource', profile.type, { resourceType: profile.type }))) {
          partial.set(slice.sliceName, false);
        }
      }
      evidence.partialProfileMembership.set(resource, partial);
      continue;
    }
    evidence.conformingSlices.set(resource, new Set(memberships
      .filter(([, state]) => state === true).map(([sliceName]) => sliceName)));
  }
}

/** The slices whose datatype profile this value conforms to, when that could be decided. */
export function datatypeConformingSlices(value: unknown): ReadonlySet<string> | undefined {
  return isRecord(value) ? sliceInstanceEvidence().conformingSlices.get(value) : undefined;
}

export function localDatatypeConstraintsReject(value: unknown, elements: ElementDefinition[]): boolean {
  return isRecord(value) && !conformsTo(value, { snapshot: { element: elements } });
}

function conformsTo(value: Record<string, unknown>, profile: Pick<StructureDefinition, 'snapshot'>): boolean {
  const elements = profile.snapshot?.element ?? [];
  const root = elements[0]?.path ?? '';
  return elements.every((element, index) => element.id?.includes(':')
    || ((index === 0 || (withinCardinality(value, element, root) && holdsAllowedChoiceType(value, element, root)))
      && holdsFixedValue(value, element, root)));
}

function holdsAllowedChoiceType(value: Record<string, unknown>, element: ElementDefinition, root: string): boolean {
  if (!element.path.endsWith('[x]') || !Array.isArray(element.type) || element.type.length === 0) return true;
  const segments = segmentsBelow(root, element.path);
  const choiceName = segments.pop() ?? '';
  const base = choiceName.slice(0, -'[x]'.length);
  const allowedCodes = element.type
    .map(t => t.code)
    .filter((code): code is string => typeof code === 'string' && code.length > 0);
  if (allowedCodes.length === 0) return true;
  return nodesAt([value], segments).every(parent => {
    if (!isRecord(parent)) return true;
    for (const key of Object.keys(parent)) {
      const logicalKey = key.startsWith('_') ? key.slice(1) : key;
      if (!isConcreteChoiceProperty(logicalKey, base)) continue;
      if (parent[key] === undefined || parent[key] === null) continue;
      const suffix = logicalKey.slice(base.length);
      if (!allowedCodes.some(code => choiceCodeMatchesSuffix(code, suffix))) return false;
    }
    return true;
  });
}

function choiceCodeMatchesSuffix(code: string, suffix: string): boolean {
  if (code.toLowerCase() === suffix.toLowerCase()) return true;
  return suffix === 'Quantity' && QUANTITY_SPECIALIZATIONS.has(code);
}

function withinCardinality(value: Record<string, unknown>, element: ElementDefinition, root: string): boolean {
  const segments = segmentsBelow(root, element.path);
  const name = segments.pop() ?? '';
  const max = element.max === undefined || element.max === '*' ? Infinity : Number(element.max);
  return nodesAt([value], segments).every(parent => {
    const count = occurrences(parent, name);
    return count >= (element.min ?? 0) && count <= max;
  });
}

/** One alternative must satisfy its basic constraints, invariants, and nested datatype profiles. */
function profileConformance(
  value: Record<string, unknown>,
  profiles: Array<Pick<StructureDefinition, 'snapshot'> & { url?: string }>,
  context: SliceProfileConformanceContext,
  unavailable = false,
  nestedProfileLookup?: ReadonlyMap<string, ResolvedProfile | null>,
  depth = 0,
  visited: ReadonlySet<string> = new Set(),
  relPrefix = '$this',
): boolean | undefined {
  if (depth > MAX_NESTED_DATATYPE_PROFILE_DEPTH) return true;
  let unknown = unavailable;
  for (const profile of profiles) {
    const canonical = typeof profile.url === 'string' ? profile.url.split('|')[0] : '';
    const visitKey = canonical ? `${relPrefix}|${canonical}` : '';
    if (visitKey && visited.has(visitKey)) return true;
    if (!conformsTo(value, profile)) continue;
    const invariantState = satisfiesProfileInvariants(
      value,
      profile,
      context,
      (projectedValue, root, elementPath) => valuesAt([projectedValue], segmentsBelow(root, elementPath)),
    );
    if (invariantState === false) continue;
    const nextVisited = visitKey ? new Set([...visited, visitKey]) : visited;
    const nestedState = nestedProfileLookup
      ? evaluateNestedDatatypeProfiles(value, profile, context, nestedProfileLookup, depth + 1, nextVisited, relPrefix)
      : true;
    if (nestedState === false) continue;
    if (invariantState === true && nestedState === true) return true;
    unknown = true;
  }
  return unknown ? undefined : false;
}

async function preloadNestedDatatypeProfiles(
  profile: Pick<StructureDefinition, 'snapshot'>,
  resolveProfile: ProfileResolverFn,
  lookup: Map<string, ResolvedProfile | null>,
  depth: number,
): Promise<void> {
  if (depth > MAX_NESTED_DATATYPE_PROFILE_DEPTH) return;
  const elements = profile.snapshot?.element ?? [];
  const root = elements[0]?.path ?? '';
  for (const element of elements) {
    if (!element.path || element.path === root || element.sliceName || element.id?.includes(':')) continue;
    for (const url of collectNestedComplexDatatypeProfileUrls(element)) {
      if (lookup.has(url)) continue;
      const loaded = await resolveProfile(url).catch(() => null);
      const usable = loaded?.snapshot?.element?.length ? loaded : null;
      lookup.set(url, usable);
      if (usable) {
        await preloadNestedDatatypeProfiles(usable, resolveProfile, lookup, depth + 1);
      }
    }
  }
}

function collectNestedComplexDatatypeProfileUrls(element: ElementDefinition): string[] {
  if (!Array.isArray(element.type) || element.type.length === 0) return [];
  const urls: string[] = [];
  for (const typeSpec of element.type) {
    if (!typeSpec?.code || typeSpec.code === 'Extension' || typeSpec.code === 'Reference' || typeSpec.code === 'canonical') {
      continue;
    }
    for (const rawUrl of typeSpec.profile ?? []) {
      if (typeof rawUrl !== 'string' || !rawUrl) continue;
      if (rawUrl.split('|')[0] === `http://hl7.org/fhir/StructureDefinition/${typeSpec.code}`) continue;
      urls.push(rawUrl);
    }
  }
  return urls;
}

function evaluateNestedDatatypeProfiles(
  value: Record<string, unknown>,
  profile: Pick<StructureDefinition, 'snapshot'>,
  context: SliceProfileConformanceContext,
  nestedProfileLookup: ReadonlyMap<string, ResolvedProfile | null>,
  depth: number,
  visited: ReadonlySet<string>,
  relPrefix: string,
): boolean | undefined {
  if (depth > MAX_NESTED_DATATYPE_PROFILE_DEPTH) return true;
  const elements = profile.snapshot?.element ?? [];
  const root = elements[0]?.path ?? '';
  let unknown = false;
  for (const element of elements) {
    if (!element.path || element.path === root || element.sliceName || element.id?.includes(':')) continue;
    const candidateSpecs = (element.type ?? []).filter(t =>
      t?.code && t.code !== 'Extension' && t.code !== 'Reference' && t.code !== 'canonical');
    if (candidateSpecs.length === 0 || !candidateSpecs.some(t => t.profile?.length)) continue;
    const segments = segmentsBelow(root, element.path);
    const childOccurrences = resolveTypedChildOccurrences(value, segments);
    for (const child of childOccurrences) {
      const matchingSpecs = element.path.endsWith('[x]') && child.choiceSuffix
        ? candidateSpecs.filter(t => choiceCodeMatchesSuffix(t.code, child.choiceSuffix!))
        : candidateSpecs;
      if (matchingSpecs.length === 0) return false;
      if (matchingSpecs.some(t => !t.profile?.length
        || t.profile.some(u => u.split('|')[0] === `http://hl7.org/fhir/StructureDefinition/${t.code}`))) {
        continue;
      }
      const urls = [...new Set(matchingSpecs.flatMap(t => t.profile ?? []))];
      const resolvedCandidates: Array<Pick<StructureDefinition, 'snapshot'> & { url?: string }> = [];
      let hasUnavailable = false;
      for (const url of urls) {
        const loaded = nestedProfileLookup.get(url);
        if (!loaded?.snapshot?.element?.length) hasUnavailable = true;
        else resolvedCandidates.push(loaded);
      }
      const childContext: SliceProfileConformanceContext = context.elementPath
        ? { ...context, elementPath: `${context.elementPath}.${segments.join('.')}` }
        : context;
      const childState = profileConformance(
        child.value,
        resolvedCandidates,
        childContext,
        hasUnavailable,
        nestedProfileLookup,
        depth,
        visited,
        `${relPrefix}.${child.relPath}`,
      );
      if (childState === false) return false;
      if (childState === undefined) unknown = true;
    }
  }
  return unknown ? undefined : true;
}

function resolveTypedChildOccurrences(
  rootValue: Record<string, unknown>,
  segments: string[],
): Array<{ value: Record<string, unknown>; relPath: string; choiceSuffix?: string }> {
  if (segments.length === 0) return [];
  const leaf = segments[segments.length - 1];
  const parents = nodesAt([rootValue], segments.slice(0, -1));
  const results: Array<{ value: Record<string, unknown>; relPath: string; choiceSuffix?: string }> = [];
  parents.forEach((parent, pIdx) => {
    if (!isRecord(parent)) return;
    if (leaf.endsWith('[x]')) {
      const base = leaf.slice(0, -'[x]'.length);
      for (const [key, child] of Object.entries(parent)) {
        if (!isConcreteChoiceProperty(key, base)) continue;
        const suffix = key.slice(base.length);
        [child].flat().forEach((item, idx) => {
          if (isRecord(item) && typeof item.resourceType !== 'string') {
            results.push({ value: item, relPath: `${pIdx}.${key}[${idx}]`, choiceSuffix: suffix });
          }
        });
      }
      return;
    }
    [parent[leaf] ?? []].flat().forEach((item, idx) => {
      if (isRecord(item) && typeof item.resourceType !== 'string') {
        results.push({ value: item, relPath: `${pIdx}.${leaf}[${idx}]` });
      }
    });
  });
  return results;
}

/** A value the profile fixes or patterns holds wherever the element occurs. */
function holdsFixedValue(value: Record<string, unknown>, element: ElementDefinition, root: string): boolean {
  const fixed = extractFixedEntry(element);
  const pattern = fixed ? undefined : extractPatternEntry(element);
  if (!fixed && !pattern) return true;
  return valuesAt([value], segmentsBelow(root, element.path)).every(instance => (fixed
    ? valueMatchesFixedConstraint(instance, fixed.value, fixed.key)
    : matchesPattern(instance, pattern!.value)));
}

function segmentsBelow(root: string, path: string): string[] {
  return path === root ? [] : path.slice(root.length + 1).split('.');
}

function valuesAt(values: unknown[], segments: string[]): unknown[] {
  if (segments.length === 0) return values;
  return nodesAt(values, segments.slice(0, -1)).flatMap(node => children(node, segments[segments.length - 1]));
}

/**
 * The elements a path passes through. A primitive's own children (`id`,
 * `extension`) sit in its `_name` sidecar: CH EPR tells BirthName from
 * HumanName by the qualifier extension in `_family`.
 */
function nodesAt(values: unknown[], segments: string[]): unknown[] {
  return segments.reduce<unknown[]>((current, segment) => current.flatMap(value => elementNodes(value, segment)), values);
}

function elementNodes(value: unknown, name: string): unknown[] {
  if (!isRecord(value)) return [];
  const keys = name.endsWith('[x]')
    ? Object.keys(value).filter(key => isConcreteChoiceProperty(key, name.slice(0, -'[x]'.length)))
    : [name];
  return keys.flatMap(key => {
    const direct = [value[key] ?? []].flat();
    const sidecars = [value[`_${key}`] ?? []].flat();
    return Array.from({ length: Math.max(direct.length, sidecars.length) }, (_, index) =>
      isRecord(direct[index]) ? direct[index] : (sidecars[index] ?? {}));
  });
}

function children(value: unknown, name: string): unknown[] {
  if (!isRecord(value)) return [];
  if (name.endsWith('[x]')) {
    const base = name.slice(0, -'[x]'.length);
    return Object.entries(value).filter(([key]) => isConcreteChoiceProperty(key, base)).flatMap(([, child]) => [child].flat());
  }
  return [value[name] ?? []].flat();
}

/** A primitive carried only by its sidecar (`_sequence`) is present. */
function occurrences(parent: unknown, name: string): number {
  if (!isRecord(parent)) return 0;
  const present = children(parent, name).length;
  if (present > 0 || name.endsWith('[x]')) return present;
  return [parent[`_${name}`] ?? []].flat().length;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Only this invocation's incomplete datatype preparation supplies these possible memberships. */
export function partialDatatypeMembership(value: unknown): ReadonlyMap<string, boolean | undefined> | undefined {
  return isRecord(value) && typeof value.resourceType !== 'string' ? partialProfileMembership(value) : undefined;
}

/** Incomplete local profile preparation leaves possible membership in this invocation. */
export function partialProfileMembership(value: unknown): ReadonlyMap<string, boolean | undefined> | undefined {
  return isRecord(value) ? sliceInstanceEvidence().partialProfileMembership.get(value) : undefined;
}
