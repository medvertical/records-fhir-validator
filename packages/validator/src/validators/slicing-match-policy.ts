import type { ValidationIssue } from '@records-fhir/validation-types';
import { urlMatchesRequestedFhirVersion, type FhirVersionFamily, type SlicingDefinition, type SlicingDiscriminator } from '../core/structure-definition-types.js';
import { createValidationIssue } from '../issues/index.js';
import { KNOWN_FHIR_RESOURCE_TYPES } from '../reference/reference-resource-types.js';
import { assessResolvedCodeDiscriminator, getChildConstraints, requiredReferencePrecludesSlice, resolvedCodeDiscriminatorHasEvidence, resolvedCodeTargetIsUnavailable, usesDirectExistsDiscrimination, usesResolvedCodeDiscrimination } from './slice-discriminator-constraints.js';
import { matchDiscriminator, sliceHasDiscriminatorEvidence } from './slice-fhirpath-function.js';
import { assessResolvedTypeElementMatch } from './slice-info-input.js';
import type { ReferenceResolver, ResolvedCodeElementMatch, SliceDefinition } from './slice-preparation-scope.js';
import { getTypeSpecsForDiscriminator, matchTypeDiscriminator, profileListContains, stripCanonicalVersion, toProfileArray } from './slice-type-discriminator.js';
import { normalizeChildConstraintPath, normalizeDiscriminatorPath, splitResolveDiscriminatorPath } from './slice-type-shapes.js';
import { codingMatchesBindingCodes, getValueAtPath, isRelaxedCodingIdentityCardinalityMatch, matchesPattern, valueMatchesFixedConstraint, valuesMatch } from './slice-utils.js';
import { assessValidatedProfileNonmembers, directProfileSliceStates } from './slice-validated-conformance.js';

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

export type { ResolvedCodeElementMatch } from './slice-preparation-scope.js';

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

export interface SliceElementMatch {
  element: unknown;
  index: number;
}

export interface SlicingMatchAssignment {
  sliceMatches: Map<string, SliceElementMatch[]>;
  cardinalityMatches: Map<string, SliceElementMatch[]>;
  /** Ambiguous and unverified occurrences bound possible minima without assignment. */
  possibleCardinalityMatches: Map<string, SliceElementMatch[]>;
  unresolvedCodeMetadataElements: SliceElementMatch[];
  unmatchedElements: SliceElementMatch[];
  /** Null retains the existing policy when no supported per-occurrence receipt exists. */
  provedUnmatchedElements: SliceElementMatch[] | null;
  hasUnresolvedReferenceDiscriminator: boolean;
  hasUnverifiedProfileConformance?: boolean;
  hasDirectProfileConformanceEvidence?: boolean;
  hasUnverifiedResolvedType?: boolean;
  /** An unresolved discriminator reads the target itself, not just its type. */
  unresolvedDiscriminatorReadsTarget: boolean;
}

export function assignElementsToSlices(
  elements: unknown[],
  slices: SliceDefinition[],
  slicing: SlicingDefinition,
  referenceResolver: ReferenceResolver | null,
): SlicingMatchAssignment {
  const sliceMatches = new Map<string, SliceElementMatch[]>();
  const cardinalityMatches = new Map<string, SliceElementMatch[]>();
  const possibleCardinalityMatches = new Map<string, SliceElementMatch[]>();
  const unresolvedCodeMetadataElements: SliceElementMatch[] = [];
  const unmatchedElements: SliceElementMatch[] = [];
  let hasUnverifiedResolvedType = false;
  let hasUnresolvedReferenceTypeMatch = false;
  let hasUnverifiedReferenceTypeMatch = false;
  const discriminators = slicing.discriminator ?? [];
  const profileProof = assessValidatedProfileNonmembers(elements, slices, slicing, referenceResolver,
    element => matchElementToSlice(element, slices, slicing, referenceResolver));
  let hasDirectProfileConformanceEvidence = assessDirectProfileElementMatch(undefined, slices, slicing, referenceResolver) !== null;
  let hasUnverifiedDirectProfile = false;
  let provedUnmatchedElements: SliceElementMatch[] | null = profileProof ? [] : null;
  const unknownElementIndices = new Set<number>(profileProof?.unverifiedIndices);

  for (let index = 0; index < elements.length; index++) {
    const element = elements[index];
    const typeProof = assessResolvedTypeElementMatch(element, slices);
    hasUnverifiedResolvedType ||= typeProof?.state === 'unknown';
    const directProfileProof = assessDirectProfileElementMatch(element, slices, slicing, referenceResolver);
    hasDirectProfileConformanceEvidence ||= directProfileProof !== null;
    hasUnverifiedDirectProfile ||= (directProfileProof?.unknownSlices.length ?? 0) > 0;
    const resolvedCodeProof = directProfileProof ? null : assessResolvedCodeElementMatch(element, slices, slicing, referenceResolver);
    const directExistsProof = directProfileProof || resolvedCodeProof ? null : assessDirectExistsElementMatch(element, slices, slicing, referenceResolver);
    const referenceTypeProof = directProfileProof || resolvedCodeProof || directExistsProof || typeProof
      ? null
      : assessReferenceTypeElementMatch(element, slices, slicing, referenceResolver);
    if (referenceTypeProof?.state === 'unknown') {
      if (referenceTypeTargetCouldNotBeResolved(element, slicing, referenceResolver)) {
        hasUnresolvedReferenceTypeMatch = true;
      } else {
        hasUnverifiedReferenceTypeMatch = true;
      }
    }
    const proof = directProfileProof ?? resolvedCodeProof ?? directExistsProof ?? typeProof ?? referenceTypeProof;
    if (proof?.hasUnresolvedCodeMetadata) unresolvedCodeMetadataElements.push({ element, index });
    for (const slice of proof?.unknownSlices ?? []) {
      appendMatch(possibleCardinalityMatches, slice.sliceName, { element, index });
    }
    if (proof && provedUnmatchedElements === null) provedUnmatchedElements = [];
    if (proof?.state === 'unknown') unknownElementIndices.add(index);
    if (proof?.state === 'ambiguous') {
      for (const slice of proof.possibleSlices) {
        if (proof.certainAncestorSlices.includes(slice)) {
          appendKnownMembership(sliceMatches, cardinalityMatches, { element, index }, slice, slices, slicing, referenceResolver);
        } else appendMatch(possibleCardinalityMatches, slice.sliceName, { element, index });
      }
      continue;
    }
    const profileNonmember = profileProof?.nonmemberIndices.has(index) === true;
    const matchedSlice = profileNonmember ? null
      : proof ? proof.slice : matchElementToSlice(element, slices, slicing, referenceResolver);
    if (!matchedSlice) {
      unmatchedElements.push({ element, index });
      if (proof?.state === 'nonmember' || profileNonmember) provedUnmatchedElements?.push({ element, index });
      continue;
    }

    // A reslice occurrence also belongs to its ancestor slices.
    const members = proof?.state === 'matched' ? proof.matchedSlices : matchedSliceWithAncestors(matchedSlice, slices);
    for (const member of members) {
      appendKnownMembership(sliceMatches, cardinalityMatches, { element, index }, member, slices, slicing, referenceResolver);
    }
  }

  const unresolvedDiscriminators = discriminators.filter(discriminator => elements.some((element, index) => (
    (provedUnmatchedElements === null || unknownElementIndices.has(index)) && (
      referenceDiscriminatorCouldNotBeResolved(element, discriminator, referenceResolver)
      || resolvedCodeTargetIsUnavailable(element, discriminator, referenceResolver)
    )
  )));
  return {
    sliceMatches,
    cardinalityMatches,
    possibleCardinalityMatches,
    unresolvedCodeMetadataElements,
    unmatchedElements,
    provedUnmatchedElements,
    hasUnresolvedReferenceDiscriminator: unresolvedDiscriminators.length > 0 || hasUnresolvedReferenceTypeMatch,
    ...(profileProof || hasDirectProfileConformanceEvidence ? {
      hasUnverifiedProfileConformance: hasUnverifiedDirectProfile || (profileProof?.unverifiedIndices.size ?? 0) > 0,
    } : {}),
    ...(hasDirectProfileConformanceEvidence ? { hasDirectProfileConformanceEvidence } : {}),
    ...(slices.some(slice => slice.resolvedTypeEvidence) || hasUnverifiedReferenceTypeMatch ? {
      hasUnverifiedResolvedType: hasUnverifiedResolvedType || hasUnverifiedReferenceTypeMatch,
    } : {}),
    unresolvedDiscriminatorReadsTarget: unresolvedDiscriminators.some(discriminator => discriminator.type !== 'type'),
  };
}

function appendKnownMembership(
  sliceMatches: Map<string, SliceElementMatch[]>,
  cardinalityMatches: Map<string, SliceElementMatch[]>,
  occurrence: SliceElementMatch,
  slice: SliceDefinition,
  slices: SliceDefinition[],
  slicing: SlicingDefinition,
  resolver: ReferenceResolver | null,
): void {
  appendMatch(sliceMatches, slice.sliceName, occurrence);
  if (elementCountsForSliceCardinality(
    occurrence.element, slice, slicing.discriminator ?? [], slices, resolver, slicing.rules,
  )) appendMatch(cardinalityMatches, slice.sliceName, occurrence);
}

function matchedSliceWithAncestors(matchedSlice: SliceDefinition, slices: SliceDefinition[]): SliceDefinition[] {
  if (!matchedSlice.sliceName.includes('/')) return [matchedSlice];
  const ancestors = slices.filter(candidate =>
    candidate !== matchedSlice && matchedSlice.sliceName.startsWith(`${candidate.sliceName}/`));
  return [...ancestors, matchedSlice];
}

function appendMatch(
  matches: Map<string, SliceElementMatch[]>,
  sliceName: string,
  match: SliceElementMatch,
): void {
  const existing = matches.get(sliceName);
  if (existing) existing.push(match);
  else matches.set(sliceName, [match]);
}

export function resourceTypeFromPath(path: string): string {
  const firstSegment = path.split(".")[0]?.replace(/\[[^\]]+\]/g, "");
  return firstSegment || "Unknown";
}

export function formatConstraintValue(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

interface AmbiguousSliceMatchOptions {
  elements: unknown[];
  slices: SliceDefinition[];
  slicing: SlicingDefinition;
  referenceResolver: ReferenceResolver | null;
  elementPath: string;
  profileUrl?: string;
}

/**
 * Complete resolved-code and direct-exists sibling matches are reported even when the target
 * patterns differ. Other discriminators retain the existing signature policy.
 * HL7-Java-validator parity for indistinguishable slices: when an element
 * fully matches several sibling slices whose discriminator evidence is
 * byte-identical (e.g. BALP reslices otherId/subject-id, otherId/npi,
 * otherId/provider-id all fixing the same extension url), the discriminator
 * cannot decide membership and the Java validator reports one "matches more
 * than one slice" error per additional match instead of validating content
 * against an arbitrary slice. Reslice parents (`otherId` vs `otherId/x`)
 * are hierarchical, not ambiguous, and slices whose evidence differs are
 * genuinely distinguishable — both stay excluded so the error only fires
 * where no discriminator value could ever separate the candidates.
 */
export function buildAmbiguousSliceMatchIssues(
  options: AmbiguousSliceMatchOptions,
): ValidationIssue[] {
  const discriminators = options.slicing.discriminator ?? [];
  if (discriminators.length === 0 || options.slices.length < 2) return [];

  const issues: ValidationIssue[] = [];
  for (let index = 0; index < options.elements.length; index++) {
    const ambiguous = findIndistinguishableMatches(
      options.elements[index],
      options.slices,
      options.slicing,
      options.referenceResolver,
    );
    for (let position = 1; position < ambiguous.length; position++) {
      issues.push(createAmbiguousMatchIssue(
        options.elementPath,
        index,
        ambiguous[0],
        ambiguous[position],
        options.profileUrl,
      ));
    }
  }
  return issues;
}

function findIndistinguishableMatches(
  element: unknown,
  slices: SliceDefinition[],
  slicing: SlicingDefinition,
  resolver: ReferenceResolver | null,
): string[] {
  const proof = assessDirectProfileElementMatch(element, slices, slicing, resolver)
    ?? assessResolvedCodeElementMatch(element, slices, slicing, resolver)
    ?? assessDirectExistsElementMatch(element, slices, slicing, resolver);
  if (proof) return proof.state === 'ambiguous' ? proof.conflictingSlices.map(slice => slice.sliceName) : [];
  const discriminators = slicing.discriminator ?? [];
  const wildcardMatch = findWildcardResourceTypeAmbiguity(element, slices, discriminators, resolver);
  if (wildcardMatch.length >= 2) return wildcardMatch;
  const signatures = new Map<string, string>();
  for (const slice of slices) {
    const signature = fullEvidenceMatchSignature(element, slice, discriminators, slices, resolver);
    if (signature !== null) signatures.set(slice.sliceName, signature);
  }
  if (signatures.size < 2) return [];

  const candidates = Array.from(signatures.keys()).filter(sliceName =>
    !isResliceParentOfAny(sliceName, signatures),
  );
  const groups = new Map<string, string[]>();
  for (const sliceName of candidates) {
    const signature = signatures.get(sliceName)!;
    const group = groups.get(signature);
    if (group) group.push(sliceName);
    else groups.set(signature, [sliceName]);
  }
  for (const group of groups.values()) {
    if (group.length >= 2) return group;
  }
  return [];
}

function fullEvidenceMatchSignature(
  element: unknown,
  slice: SliceDefinition,
  discriminators: SlicingDiscriminator[],
  allSlices: SliceDefinition[],
  resolver: ReferenceResolver | null,
): string | null {
  const parts: string[] = [];
  for (const discriminator of discriminators) {
    const evidence = concreteDiscriminatorEvidence(slice, discriminator);
    if (evidence === null) return null;
    if (!sliceHasDiscriminatorEvidence(slice, discriminator)) return null;
    if (!matchDiscriminator(
      element,
      slice,
      discriminator,
      resolver,
      matchesPattern,
      codingMatchesBindingCodes,
      allSlices,
    )) return null;
    parts.push(evidence);
  }
  return parts.join('\u0000');
}

function concreteDiscriminatorEvidence(
  slice: SliceDefinition,
  discriminator: SlicingDiscriminator,
): string | null {
  const path = normalizeChildConstraintPath(normalizeDiscriminatorPath(discriminator.path));
  const values: unknown[] = [];
  if (slice.childFixed) values.push(...getChildConstraints(slice.childFixed, path));
  if (slice.childPatterns) values.push(...getChildConstraints(slice.childPatterns, path));
  for (const root of [slice.fixed, slice.pattern]) {
    if (root === undefined) continue;
    const rootValue = path === '' || path === '$this' ? root : getValueAtPath(root, path);
    if (rootValue !== undefined) values.push(rootValue);
  }
  if (path === 'url') {
    for (const typeSpec of slice.type ?? []) {
      if (typeSpec.code !== 'Extension') continue;
      values.push(...(typeSpec.profile ?? []).map(stripCanonicalVersion));
    }
  }
  if (values.length === 0) return null;
  return canonicalJson(Array.from(new Set(values.map(canonicalJson))).sort());
}

function findWildcardResourceTypeAmbiguity(
  element: unknown,
  slices: SliceDefinition[],
  discriminators: SlicingDiscriminator[],
  resolver: ReferenceResolver | null,
): string[] {
  const typeDisc = discriminators.find(d => d.type === 'type');
  if (!typeDisc) return [];
  const typePath = normalizeDiscriminatorPath(typeDisc.path);
  const matching = slices.filter(slice => {
    const resolved = discriminators.filter(d => sliceHasDiscriminatorEvidence(slice, d));
    return resolved.length > 0 && resolved.every(d => matchDiscriminator(
      element, slice, d, resolver, matchesPattern, codingMatchesBindingCodes, slices,
    ));
  });
  const leaves = matching.filter(slice => !matching.some(other =>
    other !== slice && other.sliceName.startsWith(`${slice.sliceName}/`)));
  if (leaves.length < 2) return [];
  const hasWildcard = leaves.some(slice => {
    const specs = getTypeSpecsForDiscriminator(slice, typePath);
    return specs.some(spec => spec.code === 'Resource' || spec.code === 'DomainResource')
      && discriminators.every(d => d === typeDisc || !sliceHasDiscriminatorEvidence(slice, d));
  });
  return hasWildcard ? leaves.map(slice => slice.sliceName) : [];
}

function isResliceParentOfAny(
  sliceName: string,
  signatures: Map<string, string>,
): boolean {
  const reslicePrefix = `${sliceName}/`;
  for (const otherName of signatures.keys()) {
    if (otherName !== sliceName && otherName.startsWith(reslicePrefix)) return true;
  }
  return false;
}

function createAmbiguousMatchIssue(
  elementPath: string,
  index: number,
  firstSliceName: string,
  otherSliceName: string,
  profileUrl?: string,
): ValidationIssue {
  return createValidationIssue({
    code: 'profile-slice-ambiguous-match',
    path: `${elementPath}[${index}]`,
    resourceType: resourceTypeFromPath(elementPath),
    profile: profileUrl,
    customMessage: `Element matches more than one slice - ${firstSliceName}, ${otherSliceName}`,
    // Without a pair-specific rule id, semantic dedupe folds the per-pair
    // reports at one element into a single row and drops the Java-parity
    // listing of every conflicting slice.
    ruleId: `slice-ambiguous-${firstSliceName}-${otherSliceName}`,
    details: { sliceNames: [firstSliceName, otherSliceName] },
  });
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const body = Object.keys(record)
      .sort()
      .filter(key => record[key] !== undefined)
      .map(key => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(',');
    return `{${body}}`;
  }
  return JSON.stringify(value) ?? 'undefined';
}

function describeActualValueType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

export function validateSliceRootConstraints(
  element: unknown,
  slice: SliceDefinition,
  elementPath: string,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];

  if (slice.fixed !== undefined && !valueMatchesFixedConstraint(element, slice.fixed, slice.fixedKind)) {
    const fieldIssues = validateRootFixedValueFields(element, slice, elementPath);
    if (fieldIssues.length > 0) {
      issues.push(...fieldIssues);
    } else {
      issues.push(
        createValidationIssue({
          code: "profile-slice-fixed-value-mismatch",
          path: elementPath,
          resourceType: resourceTypeFromPath(elementPath),
          customMessage: `Slice '${slice.sliceName}' requires fixed value '${formatConstraintValue(slice.fixed)}'`,
          details: {
            sliceName: slice.sliceName,
            relativePath: "$this",
            expectedValue: slice.fixed,
            actualValueType: describeActualValueType(element),
          },
        }),
      );
    }
  }

  if (slice.pattern !== undefined && !matchesPattern(element, slice.pattern)) {
    issues.push(
      createValidationIssue({
        code: "profile-slice-pattern-mismatch",
        path: elementPath,
        resourceType: resourceTypeFromPath(elementPath),
        customMessage: `Slice '${slice.sliceName}' pattern mismatch`,
        details: {
          sliceName: slice.sliceName,
          relativePath: "$this",
          expectedPattern: slice.pattern,
          actualValueType: describeActualValueType(element),
        },
      }),
    );
  }

  return issues;
}

function validateRootFixedValueFields(
  actualValue: unknown,
  slice: SliceDefinition,
  elementPath: string,
): ValidationIssue[] {
  const fixedValue = slice.fixed;
  if (!isPlainObject(actualValue) || !isPlainObject(fixedValue)) return [];

  const issues: ValidationIssue[] = [];
  const fixedKeys = new Set(Object.keys(fixedValue));
  for (const key of Object.keys(actualValue)) {
    if (fixedKeys.has(key)) continue;
    issues.push(
      createRootFixedFieldIssue(
        slice,
        `${elementPath}.${key}`,
        key,
        undefined,
        actualValue[key],
        `The element ${key} is present in the instance but not allowed in the applicable fixed value specified in profile`,
      ),
    );
  }

  for (const key of fixedKeys) {
    const expected = fixedValue[key];
    const actual = actualValue[key];
    if (valuesMatch(actual, expected)) continue;
    issues.push(
      createRootFixedFieldIssue(
        slice,
        `${elementPath}.${key}`,
        key,
        expected,
        actual,
        `Slice '${slice.sliceName}' requires '${key}' to match fixed value '${formatConstraintValue(expected)}'`,
      ),
    );
  }

  return issues;
}

function createRootFixedFieldIssue(
  slice: SliceDefinition,
  path: string,
  relativePath: string,
  expectedValue: unknown,
  actualValue: unknown,
  customMessage: string,
): ValidationIssue {
  return createValidationIssue({
    code: "profile-fixed-value-mismatch",
    path,
    resourceType: resourceTypeFromPath(path),
    customMessage,
    details: {
      sliceName: slice.sliceName,
      relativePath,
      expectedValue,
      actualValueType: describeActualValueType(actualValue),
    },
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
