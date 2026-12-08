import { KNOWN_FHIR_RESOURCE_TYPES } from '../reference/reference-resource-types.js';
import { directProfileSliceStates } from './slice-profile-nonmember-proof.js';
import { assessResolvedTypeElementMatch } from './slice-resolved-type-evidence.js';
import type { SlicingDefinition, SlicingDiscriminator } from '../core/structure-definition-types.js';
import { urlMatchesRequestedFhirVersion, type FhirVersionFamily } from '../core/sd-loader-version-utils.js';
import {
  matchDiscriminator,
  sliceHasDiscriminatorEvidence,
} from './slice-discriminator-matcher.js';
import { usesDirectExistsDiscrimination } from './slice-discriminator-constraints.js';
import { isRelaxedCodingIdentityCardinalityMatch } from './slicing-cardinality-relaxation.js';
import { normalizeDiscriminatorPath, splitResolveDiscriminatorPath } from './slice-discriminator-path.js';
import {
  getTypeSpecsForDiscriminator,
  matchTypeDiscriminator,
  profileListContains,
  stripCanonicalVersion,
  toProfileArray,
} from './slice-type-discriminator.js';
import type { ReferenceResolver, ResolvedCodeElementMatch, SliceDefinition } from './slice-types.js';
import { codingMatchesBindingCodes, getValueAtPath, matchesPattern } from './slice-utils.js';
import { assessResolvedCodeDiscriminator, requiredReferencePrecludesSlice, resolvedCodeDiscriminatorHasEvidence, usesResolvedCodeDiscrimination } from './slice-resolved-code-discriminator.js';

export function matchElementToSlice(
  element: unknown,
  slices: SliceDefinition[],
  slicingDef: SlicingDefinition,
  resolver: ReferenceResolver | null,
): SliceDefinition | null {
  const proof = assessDirectProfileElementMatch(element, slices, slicingDef, resolver)
    ?? assessResolvedCodeElementMatch(element, slices, slicingDef, resolver)
    ?? assessDirectExistsElementMatch(element, slices, slicingDef, resolver)
    ?? assessResolvedTypeElementMatch(element, slices)
    ?? assessReferenceTypeElementMatch(element, slices, slicingDef, resolver);
  if (proof?.state === 'ambiguous') return proof.certainAncestorSlices[0] ?? null;
  if (proof) return proof.slice;
  const matching = slices.filter(slice => elementMatchesSlice(
    element,
    slice,
    slicingDef.discriminator ?? [],
    slices,
    resolver,
  ));
  return matching.length === 0 ? null : leafSlices(matching)[0] ?? matching[0];
}

/** Binding selection requires every competing slice to have a conclusive membership result. */
export function assessElementSliceMembership(
  element: unknown,
  slices: SliceDefinition[],
  slicing: SlicingDefinition,
  resolver: ReferenceResolver | null,
): ResolvedCodeElementMatch {
  const profileProof = assessDirectProfileElementMatch(element, slices, slicing, resolver);
  if (profileProof) return profileProof;
  if (slicing.discriminator?.some(discriminator => discriminator.type === 'profile')) {
    return { state: 'unknown', slice: null, hasUnresolvedCodeMetadata: false, unknownSlices: slices };
  }
  const referenceTypeProof = assessReferenceTypeElementMatch(element, slices, slicing, resolver);
  if (referenceTypeProof) return referenceTypeProof;
  return assessDiscriminatorElementMatch(element, slices, slicing, resolver);
}

export type { ResolvedCodeElementMatch } from './slice-types.js';

/** Only post-resolve code slicing uses complete per-occurrence identity evidence. */
export function assessResolvedCodeElementMatch(
  element: unknown,
  slices: SliceDefinition[],
  slicing: SlicingDefinition,
  resolver: ReferenceResolver | null,
): ResolvedCodeElementMatch | null {
  if (!usesResolvedCodeDiscrimination(slicing.discriminator ?? [])) return null;
  return assessDiscriminatorElementMatch(element, slices, slicing, resolver);
}

/** Exact direct exists metadata supplies the same positive, negative and unknown identity facts. */
export function assessDirectExistsElementMatch(
  element: unknown,
  slices: SliceDefinition[],
  slicing: SlicingDefinition,
  resolver: ReferenceResolver | null,
): ResolvedCodeElementMatch | null {
  if (!usesDirectExistsDiscrimination(slicing.discriminator ?? [])) return null;
  return assessDiscriminatorElementMatch(element, slices, slicing, resolver);
}

/** The same match policy consumes source-confirmed direct profile verdicts. */
export function assessDirectProfileElementMatch(
  element: unknown,
  slices: SliceDefinition[],
  slicing: SlicingDefinition,
  resolver: ReferenceResolver | null,
): ResolvedCodeElementMatch | null {
  const states = directProfileSliceStates(element, slices, slicing);
  if (!states) return null;
  return assessDiscriminatorElementMatch(element, slices, slicing, resolver,
    slice => states.get(slice) === true ? 'matched' : states.get(slice) === false ? 'nonmember' : 'unknown');
}

function assessDiscriminatorElementMatch(
  element: unknown,
  slices: SliceDefinition[],
  slicing: SlicingDefinition,
  resolver: ReferenceResolver | null,
  preparedState?: (slice: SliceDefinition) => 'matched' | 'nonmember' | 'unknown',
): ResolvedCodeElementMatch {
  const discriminators = slicing.discriminator ?? [];
  let unknown = false;
  let hasUnresolvedCodeMetadata = false;
  const possibleSlices: SliceDefinition[] = [];
  const unknownSlices: SliceDefinition[] = [];
  for (const slice of slices) {
    const state = preparedState ? preparedState(slice)
      : resolvedCodeSliceMatchState(element, slice, discriminators, slices, resolver);
    if (state === 'matched') possibleSlices.push(slice);
    if (state === 'unknown') {
      unknown = true;
      unknownSlices.push(slice);
      hasUnresolvedCodeMetadata ||= discriminators.some(discriminator =>
        (discriminator.type === 'value' || discriminator.type === 'pattern')
        && resolvedCodeDiscriminatorHasEvidence(slice, discriminator.path) === false);
    }
  }
  const conflictingSlices = possibleSlices.filter(slice => !possibleSlices.some(other =>
    other !== slice && other.sliceName.startsWith(`${slice.sliceName}/`)));
  if (conflictingSlices.length > 1) return {
    state: 'ambiguous', slice: null, possibleSlices, conflictingSlices, hasUnresolvedCodeMetadata, unknownSlices,
    certainAncestorSlices: possibleSlices.filter(slice => conflictingSlices.every(other =>
      other.sliceName.startsWith(`${slice.sliceName}/`))),
  };
  if (possibleSlices.length > 0) return {
    state: 'matched', slice: possibleSlices[0], matchedSlices: possibleSlices, hasUnresolvedCodeMetadata, unknownSlices,
  };
  return { state: unknown ? 'unknown' : 'nonmember', slice: null, hasUnresolvedCodeMetadata, unknownSlices };
}

function resolvedCodeSliceMatchState(
  element: unknown,
  slice: SliceDefinition,
  discriminators: SlicingDiscriminator[],
  allSlices: SliceDefinition[],
  resolver: ReferenceResolver | null,
): 'matched' | 'nonmember' | 'unknown' {
  if (requiredReferencePrecludesSlice(element, slice)) return 'nonmember';
  let unknown = discriminators.length === 0;
  for (const discriminator of discriminators) {
    const codeState = assessResolvedCodeDiscriminator(element, slice, discriminator, resolver, matchesPattern);
    if (codeState === 'nonmember') return 'nonmember';
    if (codeState === 'unknown') { unknown = true; continue; }
    if (codeState === 'matched') continue;
    if (!sliceHasDiscriminatorEvidence(slice, discriminator)
      || referenceDiscriminatorCouldNotBeResolved(element, discriminator, resolver)) { unknown = true; continue; }
    if (!matchDiscriminator(element, slice, discriminator, resolver, matchesPattern, codingMatchesBindingCodes, allSlices)) return 'nonmember';
  }
  return unknown ? 'unknown' : 'matched';
}

export function shouldSuppressUnresolvedBindingOnlyMin(slice: SliceDefinition, elements: unknown[]): boolean {
  if (elements.length === 0 || !isUnresolvedBindingOnlySlice(slice)) return false;
  const discriminators = slice.discriminator ?? [];
  return discriminators.length > 0 && discriminators.every(d => (d.type === 'pattern' || d.type === 'value') && (!d.path || d.path === '$this'));
}

export function referenceDiscriminatorCouldNotBeResolved(
  element: unknown,
  discriminator: SlicingDiscriminator,
  resolver: ReferenceResolver | null,
): boolean {
  const rawPath = discriminator.path || '$this';
  const resolveStep = splitResolveDiscriminatorPath(rawPath);
  if (!resolveStep && discriminator.type !== 'profile') return false;
  // `item.resolve()` resolves the Reference held by `item`; reading the sliced
  // element instead never finds a reference and every failure looks resolved.
  const referencePath = resolveStep?.referencePath ?? rawPath;
  const referenceValue = referencePath === '$this' ? element : getValueAtPath(element, referencePath);
  const candidates = Array.isArray(referenceValue) ? referenceValue : [referenceValue];
  return candidates.some(candidate => referenceCannotBeResolved(candidate, resolver, Boolean(resolveStep)));
}

function referenceCannotBeResolved(referenceValue: unknown, resolver: ReferenceResolver | null, resolvesTarget: boolean): boolean {
  // A canonical names its target as a Reference does (MedMorph's
  // relatedArtifact.resource.resolve()); one Records cannot read leaves the
  // slice undecided rather than unmatched.
  if (resolvesTarget && typeof referenceValue === 'string') return targetCannotBeResolved(referenceValue, resolver);
  if (!isRecord(referenceValue)) return false;
  const meta = isRecord(referenceValue.meta) ? referenceValue.meta : null;
  if (meta?.profile) return false;
  const reference = referenceValue.reference;
  if (typeof reference !== 'string') return false;
  return targetCannotBeResolved(reference, resolver);
}

function targetCannotBeResolved(reference: string, resolver: ReferenceResolver | null): boolean {
  if (!resolver) return true;
  try { return resolver(reference) == null; } catch { return true; }
}

export function shouldSuppressUnresolvedBindingClosedUnmatched(slices: SliceDefinition[], slicingDef: SlicingDefinition): boolean {
  const discriminators = slicingDef.discriminator ?? [];
  if (slices.length === 0 || discriminators.length === 0) return false;
  if (!discriminators.every(d => (d.type === 'pattern' || d.type === 'value') && (!d.path || d.path === '$this'))) return false;
  return slices.some(isUnresolvedBindingOnlySlice);
}

function isUnresolvedBindingOnlySlice(slice: SliceDefinition): boolean {
  return Boolean(slice.bindingValueSet) && !slice.bindingCodes?.size && slice.pattern === undefined && slice.fixed === undefined
    && (slice.childPatterns?.size ?? 0) === 0 && (slice.childFixed?.size ?? 0) === 0;
}

export function isSliceCompatibleWithFhirVersion(slice: SliceDefinition, fhirVersion: FhirVersionFamily): boolean {
  const urls: string[] = [];
  for (const typeSpec of slice.type ?? []) urls.push(...(typeSpec.profile ?? []), ...(typeSpec.targetProfile ?? []));
  for (const typeSpecs of slice.childTypes?.values() ?? []) {
    for (const typeSpec of typeSpecs) urls.push(...(typeSpec.profile ?? []), ...(typeSpec.targetProfile ?? []));
  }
  return urls.every(url => urlMatchesRequestedFhirVersion(url, fhirVersion));
}

export function elementCountsForSliceCardinality(
  element: unknown, slice: SliceDefinition, discriminators: SlicingDiscriminator[],
  allSlices: SliceDefinition[], resolver: ReferenceResolver | null, slicingRules?: string,
): boolean {
  if (slicingRules !== 'closed') return true;
  return !isRelaxedCodingIdentityCardinalityMatch(element, slice, discriminators, (candidate, candidateSlice, discriminator) =>
    matchDiscriminator(candidate, candidateSlice, discriminator, resolver, matchesPattern, codingMatchesBindingCodes, allSlices));
}

function elementMatchesSlice(
  element: unknown, slice: SliceDefinition, discriminators: SlicingDiscriminator[],
  allSlices: SliceDefinition[], resolver: ReferenceResolver | null,
): boolean {
  if (discriminators.length === 0) return false;
  const resolvedDiscriminatorCount = discriminators.filter(d => sliceHasDiscriminatorEvidence(slice, d)).length;
  if (resolvedDiscriminatorCount === 0) return false;
  return discriminators.every(d => !sliceHasDiscriminatorEvidence(slice, d)
    || matchDiscriminator(element, slice, d, resolver, matchesPattern, codingMatchesBindingCodes, allSlices));
}

const BASE_RESOURCE_PROFILE = /^http:\/\/hl7\.org\/fhir\/StructureDefinition\/([A-Z][A-Za-z]+)$/;
const REST_REFERENCE_TYPE = /(?:^|\/)([A-Z][A-Za-z]+)\/[^/]+(?:\/_history\/[^/]+)?$/;
type RefSliceKind = 'profile-matched' | 'base-matched' | 'unrestricted' | 'nonmember' | 'unknown';

function getMultiReferenceTypeDiscriminatorPath(slices: SliceDefinition[], slicing: SlicingDefinition): string | null {
  const discriminators = slicing.discriminator ?? [];
  if (discriminators.length !== 1 || discriminators[0].type !== 'type') return null;
  const path = normalizeDiscriminatorPath(discriminators[0].path);
  if (splitResolveDiscriminatorPath(path)) return null;
  const refSlices = slices.filter(slice => getTypeSpecsForDiscriminator(slice, path).some(spec => spec.code === 'Reference'));
  return leafSlices(refSlices).length >= 2 ? path : null;
}

/** Multi-Reference `type` slicings disambiguate via targetProfile/type and leave undecidable peers unknown. */
export function assessReferenceTypeElementMatch(
  element: unknown, slices: SliceDefinition[], slicing: SlicingDefinition, resolver: ReferenceResolver | null,
): ResolvedCodeElementMatch | null {
  const path = getMultiReferenceTypeDiscriminatorPath(slices, slicing);
  if (!path) return null;
  const discriminator = slicing.discriminator![0];
  const matched = slices.filter(slice => sliceHasDiscriminatorEvidence(slice, discriminator) && matchTypeDiscriminator(element, slice, path));
  if (matched.length === 0) return { state: 'nonmember', slice: null, hasUnresolvedCodeMetadata: false, unknownSlices: [] };
  if (matched.length === 1) return { state: 'matched', slice: matched[0], matchedSlices: matched, hasUnresolvedCodeMetadata: false, unknownSlices: [] };
  const raw = path === '$this' ? element : getValueAtPath(element, path);
  const refs = (Array.isArray(raw) ? raw : [raw]).filter(isRecord);
  const states = new Map(matched.map(slice => [slice, classifyReferenceTypeSlice(slice, path, refs, resolver)]));
  const profileMatched = matched.filter(slice => states.get(slice) === 'profile-matched');
  if (profileMatched.length > 0) {
    const leaves = leafSlices(profileMatched);
    return leaves.length === 1
      ? { state: 'matched', slice: leaves[0], matchedSlices: profileMatched, hasUnresolvedCodeMetadata: false, unknownSlices: [] }
      : { state: 'unknown', slice: null, hasUnresolvedCodeMetadata: false, unknownSlices: profileMatched };
  }
  const surviving = matched.filter(slice => states.get(slice) !== 'nonmember');
  if (surviving.length === 0) return { state: 'nonmember', slice: null, hasUnresolvedCodeMetadata: false, unknownSlices: [] };
  const leaves = leafSlices(surviving);
  if (leaves.length === 1 && (states.get(leaves[0]) === 'base-matched' || states.get(leaves[0]) === 'unrestricted')) {
    return { state: 'matched', slice: leaves[0], matchedSlices: surviving, hasUnresolvedCodeMetadata: false, unknownSlices: [] };
  }
  return { state: 'unknown', slice: null, hasUnresolvedCodeMetadata: false, unknownSlices: surviving };
}

export function referenceTypeTargetCouldNotBeResolved(
  element: unknown, slicing: SlicingDefinition, resolver: ReferenceResolver | null,
): boolean {
  const discriminator = slicing.discriminator?.[0];
  if (slicing.discriminator?.length !== 1 || discriminator?.type !== 'type') return false;
  const path = normalizeDiscriminatorPath(discriminator.path);
  const value = path === '$this' ? element : getValueAtPath(element, path);
  return (Array.isArray(value) ? value : [value]).some(candidate => referenceCannotBeResolved(candidate, resolver, true));
}

function classifyReferenceTypeSlice(
  slice: SliceDefinition, path: string, refs: Record<string, unknown>[], resolver: ReferenceResolver | null,
): RefSliceKind {
  const refSpecs = getTypeSpecsForDiscriminator(slice, path).filter(spec => spec.code === 'Reference');
  if (refSpecs.length === 0) return 'unknown';
  if (refSpecs.some(spec => !spec.targetProfile?.length)) return 'unrestricted';
  const targetProfiles = refSpecs.flatMap(spec => spec.targetProfile ?? []);
  const targets = refs.map(ref => inspectReferenceTarget(ref, resolver));
  if (targets.some(target => target.profiles.some(profile => profileListContains(targetProfiles, profile)))) return 'profile-matched';
  const baseTypes = targetProfiles.map(baseResourceTypeFromProfile);
  if (!baseTypes.every((type): type is string => type !== null)) return 'unknown';
  if (baseTypes.includes('Resource') || baseTypes.includes('DomainResource')) {
    return targets.some(target => target.resourceType !== null) ? 'base-matched' : 'unknown';
  }
  if (targets.some(target => target.resourceType !== null && baseTypes.includes(target.resourceType))) return 'base-matched';
  if (targets.length > 0 && targets.every(target => target.resourceType !== null && !baseTypes.includes(target.resourceType))) return 'nonmember';
  return 'unknown';
}

function inspectReferenceTarget(ref: Record<string, unknown>, resolver: ReferenceResolver | null): { resourceType: string | null; profiles: string[] } {
  const reference = typeof ref.reference === 'string' ? ref.reference : '';
  if (reference && resolver) {
    try {
      const resolved = resolver(reference);
      if (isRecord(resolved)) {
        const meta = isRecord(resolved.meta) ? resolved.meta : null;
        return { resourceType: typeof resolved.resourceType === 'string' ? resolved.resourceType : null, profiles: toProfileArray(meta?.profile) };
      }
    } catch { /* fall through to reference syntax */ }
  }
  const declared = typeof ref.type === 'string' ? ref.type.replace(/^http:\/\/hl7\.org\/fhir\/StructureDefinition\//, '') : '';
  if (KNOWN_FHIR_RESOURCE_TYPES.has(declared)) return { resourceType: declared, profiles: [] };
  if (reference && !reference.startsWith('#') && !reference.startsWith('urn:')) {
    const match = reference.split(/[?#]/)[0]?.match(REST_REFERENCE_TYPE);
    if (match && KNOWN_FHIR_RESOURCE_TYPES.has(match[1])) return { resourceType: match[1], profiles: [] };
  }
  return { resourceType: null, profiles: [] };
}

function baseResourceTypeFromProfile(url: string): string | null {
  const type = stripCanonicalVersion(url).match(BASE_RESOURCE_PROFILE)?.[1];
  return type && (KNOWN_FHIR_RESOURCE_TYPES.has(type) || type === 'Resource' || type === 'DomainResource') ? type : null;
}

function leafSlices(slices: SliceDefinition[]): SliceDefinition[] {
  return slices.filter(slice => !slices.some(other => other !== slice && other.sliceName.startsWith(`${slice.sliceName}/`)));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
