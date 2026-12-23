import { isConcreteChoiceProperty } from '../core/fhir-primitive-sidecar.js';
import { fhirVersionFamily, type ElementDefinition, type FhirVersionFamily, type SlicingDefinition, type StructureDefinition } from '../core/structure-definition-types.js';
import { KNOWN_FHIR_RESOURCE_TYPES } from '../reference/reference-resource-types.js';
import { matchesPattern } from './complies-with-slicing.js';
import type { ProfileConformanceCheck, ProfileConformanceVerdict } from './fhirpath-as-operator-rewrite.js';
import { localDatatypeConstraintsReject, partialDatatypeMembership, partialProfileMembership } from './slice-datatype-conformance.js';
import { extractFixedEntry, extractPatternEntry, type ReferenceResolver, type SliceDefinition } from './slice-preparation-scope.js';
import { getTypeSpecsForDiscriminator, matchTypeDiscriminator } from './slice-type-discriminator.js';
import { normalizeDiscriminatorPath, splitResolveDiscriminatorPath } from './slice-type-shapes.js';
import { canonicalValuesMatch, getValueAtPath, valueMatchesFixedConstraint } from './slice-utils.js';

interface ValidatedProfileNonmembers {
  nonmemberIndices: Set<number>;
  unverifiedIndices: Set<number>;
}

/** Negative receipts must not promote the synchronous declaration fallback to evidence. */
export function assessValidatedProfileNonmembers(
  elements: unknown[],
  slices: SliceDefinition[],
  slicing: SlicingDefinition,
  resolver: ReferenceResolver | null,
  legacyMatch: (element: unknown) => SliceDefinition | null,
): ValidatedProfileNonmembers | null {
  if (!resolver || slices.length === 0 || new Set(slices.map(slice => slice.sliceName)).size !== slices.length
    || !slices.every(slice => slice.validatedProfileConformanceEvidence)) return null;
  const discriminator = slicing.discriminator?.[0];
  if (slicing.discriminator?.length !== 1 || discriminator?.type !== 'profile') return null;
  const step = splitResolveDiscriminatorPath(normalizeDiscriminatorPath(discriminator.path || '$this'));
  if (!step || (step.remainder && step.remainder !== '$this')) return null;
  const nonmemberIndices = new Set<number>();
  const unverifiedIndices = new Set<number>();
  for (const [index, element] of elements.entries()) {
    const value = step.referencePath === '$this' ? element : getValueAtPath(element, step.referencePath);
    const target = resolveTarget(value, resolver);
    const states = new Map<string, boolean | undefined>();
    for (const slice of slices) {
      const profiles = getTypeSpecsForDiscriminator(slice, step.referencePath)
        .flatMap(spec => [...(spec.profile ?? []), ...(spec.targetProfile ?? [])]);
      const verdict = target && profiles.length > 0 ? slice.validatedProfileConformanceEvidence?.(target, profiles) : undefined;
      states.set(slice.sliceName, verdict);
    }
    const matched = legacyMatch(element);
    // Partial receipt consumption cannot safely keep an unproved positive match.
    // Leave the whole group on its existing policy until that fallback is reviewed.
    if (matched ? states.get(matched.sliceName) !== true
      : [...states.values()].some(state => state === true)) return null;
    if ([...states.values()].some(state => state === undefined)) unverifiedIndices.add(index);
    if ([...states.values()].every(state => state === false)) nonmemberIndices.add(index);
  }
  return { nonmemberIndices, unverifiedIndices };
}

function resolveTarget(value: unknown, resolver: ReferenceResolver): unknown | null {
  const reference = typeof value === 'string' ? value
    : value && typeof value === 'object' && !Array.isArray(value) && 'reference' in value ? value.reference : null;
  if (typeof reference !== 'string') return null;
  try { return resolver(reference) ?? null; } catch { return null; }
}

/** Consume the invocation's direct resource receipts without declaration fallback. */
export function directProfileSliceStates(
  element: unknown,
  slices: SliceDefinition[],
  slicing: SlicingDefinition,
): Map<SliceDefinition, boolean | undefined> | null {
  const partialDatatype = partialDatatypeMembership(element);
  const sole = slicing.discriminator?.[0];
  if (partialDatatype && slicing.discriminator?.length === 1 && sole?.type === 'profile'
    && normalizeDiscriminatorPath(sole.path || '$this') === '$this') {
    return new Map(slices.map(slice => {
      const state = partialDatatype.get(slice.sliceName);
      return [slice, state === undefined && violatesLocalSliceConstraints(element, slice) ? false : state];
    }));
  }
  const direct = directResourceProfileDiscrimination(slices, slicing);
  if (!direct || slices.length === 0
    || new Set(slices.map(slice => slice.sliceName)).size !== slices.length) return null;
  const { path } = direct;
  const target = path === '$this' ? element : getValueAtPath(element, path);
  const partial = partialProfileMembership(target);
  if (!partial && !slices.every(slice => slice.validatedProfileConformanceEvidence)) return null;
  return new Map(slices.map(slice => {
    const specs = getTypeSpecsForDiscriminator(slice, path);
    const profiles = specs
      .flatMap(spec => [...(spec.profile ?? []), ...(spec.targetProfile ?? [])]);
    // In a TYPE + PROFILE group, a concrete unprofiled alternative adds no
    // profile constraint. Its type still decides membership (e.g. EPS CarePlan).
    if (direct.requiresType && profiles.length === 0
      && specs.every(spec => spec.code !== 'Resource' && spec.code !== 'DomainResource')) {
      return [slice, matchTypeDiscriminator(element, slice, path)];
    }
    // A supplied conformance receipt, including U, owns membership before local preparation.
    const profileState = profiles.length === 0 ? undefined : slice.validatedProfileConformanceEvidence
      ? slice.validatedProfileConformanceEvidence(target, profiles)
      : slice.validatedProfileConformance?.(target, profiles) ?? partial?.get(slice.sliceName);
    // Conformance to the loaded profile cannot override an explicit TYPE constraint.
    return [slice, direct.requiresType && !matchTypeDiscriminator(element, slice, path) ? false : profileState];
  }));
}

function violatesLocalSliceConstraints(element: unknown, slice: SliceDefinition): boolean {
  const local = slice.localProfileDiscriminatorElements;
  return Boolean(local && localDatatypeConstraintsReject(element, local));
}

/** Only resource metadata can authorize the resource conformance receipt path. */
export function directResourceProfileDiscrimination(
  slices: SliceDefinition[],
  slicing: SlicingDefinition,
): { path: string; requiresType: boolean } | null {
  const discriminators = slicing.discriminator ?? [];
  const profile = discriminators.find(discriminator => discriminator.type === 'profile');
  const path = normalizeDiscriminatorPath(profile?.path || '$this');
  const type = discriminators.find(discriminator => discriminator.type === 'type');
  const requiresType = discriminators.length === 2;
  if (!profile || (path !== '$this' && path !== 'resource')
    || (discriminators.length !== 1 && !requiresType)
    || (requiresType && (!type || normalizeDiscriminatorPath(type.path || '$this') !== path))) return null;
  return slices.every(slice => {
    const specs = getTypeSpecsForDiscriminator(slice, path);
    return specs.length > 0 && specs.every(spec => KNOWN_FHIR_RESOURCE_TYPES.has(spec.code)
      && spec.code !== 'Element' && spec.code !== 'BackboneElement' && spec.code !== 'Narrative'
      && spec.code !== 'Signature');
  }) ? { path, requiresType } : null;
}

type ResolvedProfileDefinition = Pick<StructureDefinition, 'type'>
  & Partial<Pick<StructureDefinition, 'url' | 'version' | 'fhirVersion' | 'snapshot'>>;
type ProfileResolverFn = (profileUrl: string) => Promise<ResolvedProfileDefinition | null>;

const GENERIC_TYPES = new Set(['Resource', 'DomainResource']);
const CONFORMANCE_CONCURRENCY = 16;

/**
 * Places resources by profile discriminator via conformsTo() (ignoring meta.profile),
 * including resolve() targets. Fast-path rejects conclusive local constraint violations
 * and memoizes (resource, profile) verdicts per invocation.
 */
export async function prepareValidatedProfileConformance(
  elements: unknown[],
  slices: SliceDefinition[],
  slicing: SlicingDefinition,
  resolveProfile: ProfileResolverFn | null,
  conformsTo: ProfileConformanceCheck | undefined,
  referenceResolver: ReferenceResolver | null = null,
  allowNegativeProfileEvidence = false,
  requestedFhirVersion?: FhirVersionFamily,
): Promise<SliceDefinition[]> {
  const validatedSlicesByValue = new WeakMap<object, Map<string, boolean>>();
  const evidenceByValue = new WeakMap<object, Map<string, boolean | undefined>>();
  const discriminator = slicing.discriminator?.[0];
  const step = discriminator?.type === 'profile'
    ? splitResolveDiscriminatorPath(normalizeDiscriminatorPath(discriminator.path || '$this')) : null;
  const directResourceProfile = directResourceProfileDiscrimination(slices, slicing);
  const preparedEvidence = allowNegativeProfileEvidence && hasRequestFamily(requestedFhirVersion)
    && Boolean(resolveProfile && conformsTo)
    && (Boolean(directResourceProfile) || (slicing.discriminator?.length === 1
      && Boolean(step && (!step.remainder || step.remainder === '$this'))));
  const prepared = slices.map(slice => ({
    ...slice,
    validatedProfileConformance: (value: unknown, profiles: string[]) => isRecord(value)
      ? validatedSlicesByValue.get(value)?.get(verdictKey(slice.sliceName, profiles)) : undefined,
    ...(preparedEvidence ? { validatedProfileConformanceEvidence: (value: unknown, profiles: string[]) => isRecord(value)
      ? evidenceByValue.get(value)?.get(verdictKey(slice.sliceName, profiles)) : undefined } : {}),
  }));
  if (!resolveProfile || !conformsTo) return prepared;
  const resolvedProfiles = new Map<string, Promise<ResolvedProfileDefinition | null>>();
  const cachedResolveProfile: ProfileResolverFn = (profileUrl) => {
    let pending = resolvedProfiles.get(profileUrl);
    if (!pending) {
      pending = resolveProfile(profileUrl).catch(error => { resolvedProfiles.delete(profileUrl); throw error; });
      resolvedProfiles.set(profileUrl, pending);
    }
    return pending;
  };
  const conformanceByResource = new WeakMap<object, Map<string, Promise<ProfileConformanceVerdict>>>();
  const cachedConformsTo = (resource: Record<string, unknown>, profile: string): Promise<ProfileConformanceVerdict> => {
    let byProfile = conformanceByResource.get(resource);
    if (!byProfile) { byProfile = new Map(); conformanceByResource.set(resource, byProfile); }
    let pending = byProfile.get(profile);
    if (!pending) {
      pending = Promise.resolve().then(() => conformsTo(resource, profile)).catch(() => undefined);
      byProfile.set(profile, pending);
    }
    return pending;
  };
  const paths = (slicing.discriminator ?? [])
    .filter(discriminator => discriminator.type === 'profile')
    .map(discriminator => normalizeDiscriminatorPath(discriminator.path || '$this'));
  for (const path of paths) {
    const resolveStep = splitResolveDiscriminatorPath(path);
    if (resolveStep && (!referenceResolver || (resolveStep.remainder && resolveStep.remainder !== '$this'))) continue;
    const specPath = resolveStep ? resolveStep.referencePath : path;
    const valuePath = resolveStep ? resolveStep.referencePath : path;
    const resources = elements
      .flatMap(element => [!valuePath || valuePath === '$this' ? element : getValueAtPath(element, valuePath) ?? []].flat())
      .map(value => (resolveStep && referenceResolver ? resolveReferenceTarget(value, referenceResolver) : value))
      .filter((value): value is Record<string, unknown> => isRecord(value) && typeof value.resourceType === 'string');
    const uniqueResources = [...new Set(resources)];
    for (let offset = 0; offset < uniqueResources.length; offset += CONFORMANCE_CONCURRENCY) {
      await Promise.all(uniqueResources.slice(offset, offset + CONFORMANCE_CONCURRENCY).map(async resource => {
        const verdicts = validatedSlicesByValue.get(resource) ?? new Map<string, boolean>();
        const evidence = evidenceByValue.get(resource) ?? new Map<string, boolean | undefined>();
        for (const slice of slices) {
          const profiles = getTypeSpecsForDiscriminator(slice, specPath)
            .flatMap(spec => [...(spec.profile ?? []), ...(spec.targetProfile ?? [])]);
          const verdict = await sliceVerdict(resource, profiles, cachedResolveProfile, cachedConformsTo, requestedFhirVersion);
          if (verdict.value !== undefined) verdicts.set(verdictKey(slice.sliceName, profiles), verdict.value);
          evidence.set(verdictKey(slice.sliceName, profiles), verdict.evidence);
        }
        if (verdicts.size > 0) validatedSlicesByValue.set(resource, verdicts);
        evidenceByValue.set(resource, evidence);
      }));
    }
  }
  return prepared;
}

function verdictKey(sliceName: string, profiles: string[]): string {
  return `${sliceName}|${[...new Set(profiles)].sort().join(' ')}`;
}

async function sliceVerdict(
  resource: Record<string, unknown>,
  profiles: string[],
  resolveProfile: ProfileResolverFn,
  conformsTo: (resource: Record<string, unknown>, profile: string) => Promise<ProfileConformanceVerdict>,
  requestedFhirVersion: FhirVersionFamily | undefined,
): Promise<{ value: boolean | undefined; evidence: boolean | undefined }> {
  if (profiles.length === 0) return { value: undefined, evidence: undefined };
  let undecided = false;
  let evidenceUndecided = false;
  for (const profile of profiles) {
    let definition: ResolvedProfileDefinition | null = null;
    let type: unknown;
    let selectedCanonicalConfirmed = false;
    try {
      definition = await resolveProfile(profile);
      type = definition?.type;
      selectedCanonicalConfirmed = matchesRequestedDefinition(profile, definition, requestedFhirVersion);
    } catch { definition = null; type = undefined; }
    if (typeof type !== 'string' || GENERIC_TYPES.has(type)) { undecided = true; evidenceUndecided = true; continue; }
    const concreteResourceType = selectedCanonicalConfirmed && KNOWN_FHIR_RESOURCE_TYPES.has(type)
      && type !== 'Element' && type !== 'BackboneElement' && type !== 'Narrative';
    if (!concreteResourceType) evidenceUndecided = true;
    if (type !== resource.resourceType) continue;
    if (definition && canTrustDefinitionForLocalReject(profile, definition, requestedFhirVersion, selectedCanonicalConfirmed)
      && localProfileConstraintsReject(resource, definition)) continue;
    const conforms = await conformsTo(resource, profile);
    if (conforms === true) return { value: true, evidence: concreteResourceType ? true : undefined };
    if (conforms === undefined) { undecided = true; evidenceUndecided = true; }
  }
  return { value: undecided ? undefined : false, evidence: evidenceUndecided ? undefined : false };
}

function canTrustDefinitionForLocalReject(
  profile: string, definition: ResolvedProfileDefinition,
  requestedFhirVersion: FhirVersionFamily | undefined, selectedCanonicalConfirmed: boolean,
): boolean {
  if (!definition.snapshot?.element?.length) return false;
  if (hasRequestFamily(requestedFhirVersion)) return selectedCanonicalConfirmed;
  if (definition.url === undefined) return true;
  const [canonical, version, ...extra] = profile.split('|');
  return extra.length === 0 && definition.url === canonical
    && (version === undefined || (Boolean(version) && definition.version === version));
}

/**
 * Conclusive local rejection using unsliced cardinality, fixed/pattern values,
 * and direct required slices. Never skips conformsTo unless a local violation
 * guarantees non-conformance.
 */
function localProfileConstraintsReject(resource: Record<string, unknown>, definition: ResolvedProfileDefinition): boolean {
  const elements = definition.snapshot?.element;
  const root = elements?.[0]?.path;
  if (!elements?.length || !root || root !== resource.resourceType) return false;
  const requiredSlices = new Map<string, { min: number; path: string; sliceElement: ElementDefinition; children: ElementDefinition[] }>();
  for (let index = 0; index < elements.length; index++) {
    const element = elements[index];
    if (!element?.path || (element.path !== root && !element.path.startsWith(`${root}.`))) continue;
    const id = element.id ?? element.path;
    if (!id.includes(':')) {
      const segments = segmentsBelow(root, element.path);
      if (hasIntermediateChoice(segments)) continue;
      if ((index > 0 && violatesCardinality([resource], segments, element))
        || violatesFixedOrPattern([resource], segments, element)) return true;
      continue;
    }
    const directSlice = parseDirectSliceId(id, root);
    if (!directSlice) continue;
    if (directSlice.isSliceRoot) {
      if ((element.min ?? 0) >= 1) requiredSlices.set(id, { min: element.min!, path: element.path, sliceElement: element, children: [] });
    } else requiredSlices.get(directSlice.sliceRootId)?.children.push(element);
  }
  for (const slice of requiredSlices.values()) {
    const sliceSegments = segmentsBelow(root, slice.path);
    if (sliceSegments.length === 0 || hasIntermediateChoice(sliceSegments)) continue;
    const constrainedChildren = slice.children.filter(child =>
      Boolean(localConstraintOf(child)) || (child.min ?? 0) > 0 || isFiniteMax(child.max));
    if (!localConstraintOf(slice.sliceElement) && constrainedChildren.length === 0) continue;
    const sliceProp = sliceSegments[sliceSegments.length - 1];
    for (const parent of recordNodesAt([resource], sliceSegments.slice(0, -1))) {
      const items = children(parent, sliceProp);
      if (items.length === 0 && hasSidecarOnly(parent, sliceProp)) continue;
      let matching = 0;
      for (const item of items) {
        if (itemSatisfiesLocalSlice(item, slice.path, slice.sliceElement, constrainedChildren) && ++matching >= slice.min) break;
      }
      if (matching < slice.min) return true;
    }
  }
  return false;
}

function parseDirectSliceId(id: string, root: string): { isSliceRoot: boolean; sliceRootId: string } | null {
  if (!id.startsWith(`${root}.`)) return null;
  const parts = id.split('.');
  let sliceIndex = -1;
  for (let i = 1; i < parts.length; i++) {
    if (!parts[i].includes(':')) continue;
    if (sliceIndex !== -1) return null;
    sliceIndex = i;
  }
  return sliceIndex === -1 ? null : { isSliceRoot: sliceIndex === parts.length - 1, sliceRootId: parts.slice(0, sliceIndex + 1).join('.') };
}

function itemSatisfiesLocalSlice(
  item: unknown, slicePath: string, sliceElement: ElementDefinition, constrainedChildren: ElementDefinition[],
): boolean {
  const rootConstraint = localConstraintOf(sliceElement);
  if (rootConstraint && !valueMatchesLocalConstraint(item, rootConstraint)) return false;
  if (constrainedChildren.length === 0 || !isRecord(item)) return true;
  for (const child of constrainedChildren) {
    if (!child.path.startsWith(`${slicePath}.`)) continue;
    const relative = segmentsBelow(slicePath, child.path);
    if (relative.length === 0 || hasIntermediateChoice(relative)) continue;
    if (violatesCardinality([item], relative, child) || violatesFixedOrPattern([item], relative, child)) return false;
  }
  return true;
}

function localConstraintOf(element: ElementDefinition): { kind: 'fixed' | 'pattern'; key: string; value: unknown } | undefined {
  const fixed = extractFixedEntry(element);
  if (fixed) return { kind: 'fixed', key: fixed.key, value: fixed.value };
  const pattern = extractPatternEntry(element);
  return pattern ? { kind: 'pattern', key: pattern.key, value: pattern.value } : undefined;
}

function valueMatchesLocalConstraint(value: unknown, constraint: { kind: 'fixed' | 'pattern'; key: string; value: unknown }): boolean {
  if (constraint.kind === 'fixed') return valueMatchesFixedConstraint(value, constraint.value, constraint.key);
  return constraint.key === 'patternCanonical' ? canonicalValuesMatch(value, constraint.value) : matchesPattern(value, constraint.value);
}

function violatesCardinality(roots: Record<string, unknown>[], segments: string[], element: ElementDefinition): boolean {
  const min = element.min ?? 0;
  const max = element.max === undefined || element.max === '*' ? Infinity : Number(element.max);
  const checkMax = Number.isFinite(max);
  const name = segments[segments.length - 1];
  if ((min <= 0 && !checkMax) || !name) return false;
  return recordNodesAt(roots, segments.slice(0, -1)).some(parent => {
    const count = occurrences(parent, name);
    return count < min || (checkMax && count > max);
  });
}

function violatesFixedOrPattern(roots: Record<string, unknown>[], segments: string[], element: ElementDefinition): boolean {
  const constraint = localConstraintOf(element);
  if (!constraint) return false;
  const values = segments.length === 0
    ? roots
    : recordNodesAt(roots, segments.slice(0, -1)).flatMap(parent => children(parent, segments[segments.length - 1]));
  return values.some(value => !valueMatchesLocalConstraint(value, constraint));
}

function isFiniteMax(max: string | undefined): boolean {
  return max !== undefined && max !== '*' && Number.isFinite(Number(max));
}

function segmentsBelow(root: string, path: string): string[] {
  return path === root ? [] : path.slice(root.length + 1).split('.');
}

function hasIntermediateChoice(segments: string[]): boolean {
  return segments.slice(0, -1).some(segment => segment.endsWith('[x]'));
}

function recordNodesAt(roots: Record<string, unknown>[], segments: string[]): Record<string, unknown>[] {
  return segments.reduce<Record<string, unknown>[]>((current, segment) =>
    current.flatMap(parent => children(parent, segment).filter(isRecord)), roots);
}

function children(parent: Record<string, unknown>, name: string): unknown[] {
  if (name.endsWith('[x]')) {
    const base = name.slice(0, -'[x]'.length);
    return Object.entries(parent)
      .filter(([key, value]) => value != null && isConcreteChoiceProperty(key, base))
      .flatMap(([, value]) => (Array.isArray(value) ? value : [value]));
  }
  const value = parent[name];
  return value == null ? [] : Array.isArray(value) ? value : [value];
}

function hasSidecarOnly(parent: Record<string, unknown>, name: string): boolean {
  if (!name.endsWith('[x]')) return parent[`_${name}`] != null;
  const base = name.slice(0, -'[x]'.length);
  return Object.keys(parent).some(key => key.startsWith('_') && isConcreteChoiceProperty(key.slice(1), base) && parent[key] != null);
}

function occurrences(parent: Record<string, unknown>, name: string): number {
  if (!name.endsWith('[x]')) return propertyOccurrenceCount(parent, name);
  const base = name.slice(0, -'[x]'.length);
  const concreteKeys = new Set<string>();
  for (const key of Object.keys(parent)) {
    const candidate = key.startsWith('_') ? key.slice(1) : key;
    if (isConcreteChoiceProperty(candidate, base)) concreteKeys.add(candidate);
  }
  let count = 0;
  for (const key of concreteKeys) count += propertyOccurrenceCount(parent, key);
  return count;
}

function propertyOccurrenceCount(parent: Record<string, unknown>, key: string): number {
  const direct = parent[key], sidecar = parent[`_${key}`];
  return Math.max(
    direct == null ? 0 : Array.isArray(direct) ? direct.length : 1,
    sidecar == null ? 0 : Array.isArray(sidecar) ? sidecar.length : 1,
  );
}

export function matchesRequestedDefinition(
  profile: string, definition: Partial<Pick<StructureDefinition, 'url' | 'version' | 'fhirVersion'>> | null,
  requestedFhirVersion: FhirVersionFamily | undefined,
): boolean {
  try {
    const [canonical, version, ...extra] = profile.split('|');
    if (!hasRequestFamily(requestedFhirVersion) || definition?.url !== canonical || extra.length > 0
      || (version !== undefined && (!version || definition.version !== version))) return false;
    // Capture optional metadata once; injected resolvers may expose accessors.
    const publication = definition.fhirVersion;
    if (publication === undefined) return true;
    if (typeof publication !== 'string' || !/^[456]\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(publication)) return false;
    return fhirVersionFamily({ fhirVersion: publication } as unknown as StructureDefinition) === requestedFhirVersion;
  } catch { return false; }
}

function hasRequestFamily(version: FhirVersionFamily | undefined): version is FhirVersionFamily {
  return version === 'R4' || version === 'R5' || version === 'R6';
}

function resolveReferenceTarget(value: unknown, resolver: ReferenceResolver): unknown {
  const reference = isRecord(value) && typeof value.reference === 'string' ? value.reference : typeof value === 'string' ? value : null;
  if (!reference) return null;
  try { return resolver(reference) ?? null; } catch { return null; }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
