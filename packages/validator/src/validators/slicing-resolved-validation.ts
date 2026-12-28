import type { ValidationIssue } from '@records-fhir/validation-types';
import type { FhirVersionFamily, SlicingDefinition, SlicingDiscriminator, StructureDefinition } from '../core/structure-definition-types.js';
import { createValidationIssue } from '../issues/index.js';
import type { ConstraintValidator } from './constraint-validator.js';
import { hasUnresolvedChildBindingDiscriminator, prepareSliceProfileTypes, resolvedCodeTargetIsUnavailable, usesDirectExistsDiscrimination, usesResolvedCodeDiscrimination } from './slice-discriminator-constraints.js';
import { sliceHasDiscriminatorEvidence } from './slice-fhirpath-function.js';
import { prepareDeclaredProfileAncestry } from './slice-info-inheritance.js';
import { prepareResolvedTypeEvidence } from './slice-info-input.js';
import type { ReferenceResolver, SliceDefinition, SliceMatchRecord } from './slice-preparation-scope.js';
import { candidateChildConstraintPaths, normalizeChildConstraintPath, normalizeDiscriminatorPath, splitResolveDiscriminatorPath } from './slice-type-shapes.js';
import { getValueAtPath } from './slice-utils.js';
import { prepareValidatedProfileConformance } from './slice-validated-conformance.js';
import { buildFiniteSliceMinimumIssues, buildInvalidSliceCardinalityIssues, hasAttestedUnconditionalGroup, resourceTypeFromPath, validateMatchedSlices } from './slicing-content-rules.js';
import { assignElementsToSlices, buildAmbiguousSliceMatchIssues, matchElementToSlice, referenceDiscriminatorCouldNotBeResolved, shouldSuppressUnresolvedBindingClosedUnmatched } from './slicing-match-policy.js';

interface SliceOrderingOptions {
  ordered?: boolean;
  rules?: SlicingDefinition['rules'];
  knownNonmemberIndices?: ReadonlySet<number>;
}

export function validateSliceOrdering(
  elements: unknown[],
  slices: SliceDefinition[],
  matchElementToSlice: (element: unknown) => SliceDefinition | null,
  elementPath: string,
  options: SliceOrderingOptions = { ordered: true },
): ValidationIssue[] {
  const sliceOrder = slices.map(s => s.sliceName);
  let lastSliceIndex = -1;
  let unmatchedElementSeen = false;

  for (const [index, element] of elements.entries()) {
    const matchedSlice = matchElementToSlice(element);
    if (!matchedSlice) {
      if (!options.knownNonmemberIndices || options.knownNonmemberIndices.has(index)) unmatchedElementSeen = true;
      continue;
    }

    const violatesOpenAtEnd = options.rules === 'openAtEnd' && unmatchedElementSeen;
    const currentSliceIndex = sliceOrder.indexOf(matchedSlice.sliceName);
    const violatesDeclaredOrder = options.ordered && currentSliceIndex < lastSliceIndex;
    if (violatesOpenAtEnd || violatesDeclaredOrder) {
      return [createValidationIssue({
        code: 'profile-slice-ordering-violation',
        path: elementPath,
        resourceType: resourceTypeFromPath(elementPath),
        messageParams: { path: elementPath, sliceName: matchedSlice.sliceName },
        details: {
          sliceName: matchedSlice.sliceName,
          reason: violatesOpenAtEnd
            ? 'known-slice-after-open-at-end-content'
            : 'declared-slice-order',
        },
      })];
    }

    lastSliceIndex = currentSliceIndex;
  }

  return [];
}

interface SlicingMatchSetValidationOptions {
  elements: unknown[];
  elementPath: string;
  slices: SliceDefinition[];
  slicing: SlicingDefinition;
  cardinalityMatches: ReadonlyMap<string, readonly unknown[]>;
  unmatchedElementCount: number;
  provedUnmatchedElements?: readonly { index: number }[] | null;
  hasUnresolvedReferenceDiscriminator: boolean;
  hasUnverifiedProfileConformance?: boolean;
  hasUnverifiedResolvedType?: boolean;
  unresolvedDiscriminatorReadsTarget: boolean;
  hasUnresolvedSliceIdentity: boolean;
  referenceResolver: ReferenceResolver | null;
}

export function validateSlicingMatchSet({
  elements,
  elementPath,
  slices,
  slicing,
  cardinalityMatches,
  unmatchedElementCount,
  provedUnmatchedElements,
  hasUnresolvedReferenceDiscriminator,
  hasUnverifiedProfileConformance,
  hasUnverifiedResolvedType,
  unresolvedDiscriminatorReadsTarget,
  hasUnresolvedSliceIdentity,
  referenceResolver,
}: SlicingMatchSetValidationOptions): ValidationIssue[] {
  const issues: ValidationIssue[] = [];

  // The reference validator counts a target it cannot read as matching no
  // slice. Records leaves the slice undecided instead: advice for a type
  // discriminator, whose type the reference itself usually names, but a
  // warning where the slice depends on the target's profile or content.
  if (
    hasUnresolvedReferenceDiscriminator && (
      unresolvedDiscriminatorReadsTarget
      || slices.some(slice => (cardinalityMatches.get(slice.sliceName)?.length ?? 0) < slice.min)
      || (slicing.rules === 'closed' && unmatchedElementCount > 0)
      || provedUnmatchedElements != null
    )
  ) {
    issues.push(createValidationIssue({
      code: 'profile-slice-validation-incomplete',
      path: elementPath,
      resourceType: resourceTypeFromPath(elementPath),
      severityOverride: unresolvedDiscriminatorReadsTarget ? 'warning' : 'information',
      customMessage:
        `Slicing at '${elementPath}' could not be verified because a reference used by its ` +
        'discriminator could not be resolved.',
      details: {
        reason: 'unresolved-reference-discriminator',
        validationComplete: false,
        validationStatus: 'incomplete',
      },
    }));
  }

  if (hasUnverifiedProfileConformance && !hasUnresolvedReferenceDiscriminator) {
    issues.push(createValidationIssue({
      code: 'profile-slice-validation-incomplete',
      path: elementPath,
      resourceType: resourceTypeFromPath(elementPath),
      severityOverride: 'warning',
      customMessage: `Slicing at '${elementPath}' could not be verified because target profile conformance is unknown.`,
      details: {
        reason: 'unverified-profile-conformance',
        validationComplete: false,
        validationStatus: 'incomplete',
      },
    }));
  }

  if (hasUnverifiedResolvedType && !hasUnresolvedReferenceDiscriminator) {
    issues.push(createValidationIssue({
      code: 'profile-slice-validation-incomplete',
      path: elementPath,
      resourceType: resourceTypeFromPath(elementPath),
      severityOverride: 'information',
      customMessage: `Slicing at '${elementPath}' could not be verified because the selected target type is unknown.`,
      details: { reason: 'unverified-target-type', validationComplete: false, validationStatus: 'incomplete' },
    }));
  }

  const closedUnmatchedCount = provedUnmatchedElements != null ? provedUnmatchedElements.length
    : !hasUnresolvedReferenceDiscriminator && !hasUnresolvedSliceIdentity
      && !shouldSuppressUnresolvedBindingClosedUnmatched(slices, slicing) ? unmatchedElementCount : 0;
  if (closedUnmatchedCount > 0 && slicing.rules === 'closed') {
    issues.push(createValidationIssue({
      code: 'profile-slice-closed-unmatched',
      path: elementPath,
      resourceType: resourceTypeFromPath(elementPath),
      messageParams: { path: elementPath, count: closedUnmatchedCount },
    }));
  }

  if (slicing.ordered || slicing.rules === 'openAtEnd') {
    issues.push(...validateSliceOrdering(
      elements,
      slices,
      element => matchElementToSlice(element, slices, slicing, referenceResolver),
      elementPath,
      {
        ordered: slicing.ordered,
        rules: slicing.rules,
        ...(provedUnmatchedElements != null ? { knownNonmemberIndices: new Set(provedUnmatchedElements.map(element => element.index)) } : {}),
      },
    ));
  }

  return issues;
}

export interface SlicingVerifiabilityAssessment {
  blockingIssues: ValidationIssue[];
  advisoryIssues: ValidationIssue[];
  unresolvedSliceNames: Set<string>;
}

export function assessSlicingVerifiability({
  slices,
  slicing,
  elementPath,
  profile,
}: {
  slices: SliceDefinition[];
  slicing: SlicingDefinition;
  elementPath: string;
  profile?: StructureDefinition;
}): SlicingVerifiabilityAssessment {
  const invalidCardinalities = buildInvalidSliceCardinalityIssues({ slices, profile, elementPath });
  const discriminators = slicing.discriminator ?? [];
  const completeness = { validationComplete: false, validationStatus: 'incomplete' };
  const everySliceUndiscriminated = slices.length > 0 && slices.every(slice => slice.undiscriminated);
  const missingDiscriminators = everySliceUndiscriminated ? [] : discriminators
    .filter(discriminator => !hasEvidenceInAnySlice(slices, discriminator));
  const unresolvedDiscriminators = missingDiscriminators
    .map(discriminator => `${discriminator.type}:${discriminator.path || '$this'}`);

  if (unresolvedDiscriminators.length > 0) {
    const unresolvedValueSets = unresolvedDiscriminatorBindings(slices, missingDiscriminators);
    return {
      blockingIssues: [...invalidCardinalities, createValidationIssue({
        code: 'profile-slice-validation-incomplete',
        path: elementPath,
        resourceType: resourceTypeFromPath(elementPath),
        severityOverride: 'information',
        customMessage: unresolvedValueSets.length > 0
          ? `Slicing at '${elementPath}' could not be verified because discriminator evidence is incomplete; required ValueSet membership remains unverified.`
          : `Slicing at '${elementPath}' could not be verified because the declared discriminators have no resolved matching evidence.`,
        details: {
          reason: unresolvedValueSets.length > 0 ? 'unresolved-discriminator-binding' : 'unresolved-discriminator-metadata',
          ...completeness,
          unresolvedDiscriminators,
          ...(unresolvedValueSets.length > 0 ? { unresolvedValueSets } : {}),
        },
      })],
      advisoryIssues: invalidCardinalities,
      unresolvedSliceNames: new Set(),
    };
  }

  const unresolvedSliceNames = new Set(
    slices
      .filter(slice => discriminators.some(discriminator => hasUnresolvedChildBindingDiscriminator(slice, discriminator))
        || !discriminators.some(discriminator => sliceHasDiscriminatorEvidence(slice, discriminator))
        || discriminators.some(discriminator => usesDirectExistsDiscrimination([discriminator])
          && !sliceHasDiscriminatorEvidence(slice, discriminator)))
      .map(slice => slice.sliceName),
  );
  // A slice the profile itself leaves undiscriminated is reported as an
  // error per element (slicing-undiscriminated-slices.ts), not as missing
  // inherited metadata.
  const unexplainedSliceNames = slices
    .filter(slice => unresolvedSliceNames.has(slice.sliceName) && !slice.undiscriminated)
    .map(slice => slice.sliceName);
  const unresolvedValueSets = unresolvedDiscriminatorBindings(
    slices.filter(slice => unexplainedSliceNames.includes(slice.sliceName)), discriminators,
  );
  const advisoryIssues = unexplainedSliceNames.length > 0
    ? [createValidationIssue({
        code: 'profile-slice-validation-incomplete',
        path: elementPath,
        resourceType: resourceTypeFromPath(elementPath),
        severityOverride: 'information',
        customMessage: unresolvedValueSets.length > 0
          ? `Slicing at '${elementPath}' could not be fully verified because discriminator evidence is incomplete; required ValueSet membership remains unverified for one or more slices.`
          : `Slicing at '${elementPath}' could not be fully verified because matching evidence was not resolved for one or more slices.`,
        details: {
          reason: unresolvedValueSets.length > 0 ? 'unresolved-slice-discriminator-binding' : 'unresolved-slice-discriminator-metadata',
          ...completeness,
          unresolvedSliceNames: unexplainedSliceNames,
          ...(unresolvedValueSets.length > 0 ? { unresolvedValueSets } : {}),
        },
      })]
    : [];

  return { blockingIssues: [], advisoryIssues: [...invalidCardinalities, ...advisoryIssues], unresolvedSliceNames };
}

function unresolvedDiscriminatorBindings(slices: SliceDefinition[], discriminators: SlicingDiscriminator[]): string[] {
  const valueSets = new Set<string>();
  for (const slice of slices) for (const discriminator of discriminators) {
    if (discriminator.type !== 'value' && discriminator.type !== 'pattern') continue;
    const path = normalizeChildConstraintPath(discriminator.path || '$this');
    if (path === '$this' && slice.bindingValueSet && !slice.bindingCodes?.size
      && !sliceHasDiscriminatorEvidence(slice, discriminator)) valueSets.add(slice.bindingValueSet);
    if (hasUnresolvedChildBindingDiscriminator(slice, discriminator)) {
      for (const candidate of candidateChildConstraintPaths(path)) {
        const binding = slice.childBindingValueSets?.get(candidate);
        if (binding && !slice.childBindingCodes?.get(candidate)?.size) valueSets.add(binding);
      }
    }
  }
  return [...valueSets].sort();
}

function hasEvidenceInAnySlice(
  slices: SliceDefinition[],
  discriminator: SlicingDiscriminator,
): boolean {
  return slices.some(slice => sliceHasDiscriminatorEvidence(slice, discriminator));
}

export function buildMissingDiscriminatorIssues(
  unmatchedElements: Array<{ element: unknown; index: number }>,
  slices: SliceDefinition[],
  slicingDef: SlicingDefinition,
  elementPath: string,
  profileSD: StructureDefinition,
): ValidationIssue[] {
  if (slices.length !== 1 || slicingDef.discriminator?.length !== 1) return [];
  const discriminator = slicingDef.discriminator[0];
  if (discriminator.type !== 'value' || !discriminator.path || discriminator.path === '$this') {
    return [];
  }

  const slice = slices[0];
  const expectedValue = slice.childFixed?.get(discriminator.path)
    ?? slice.childPatterns?.get(discriminator.path)
    ?? (slice.fixed ? getValueAtPath(slice.fixed, discriminator.path) : undefined)
    ?? (slice.pattern ? getValueAtPath(slice.pattern, discriminator.path) : undefined);
  if (expectedValue === undefined || expectedValue === null) return [];

  const evidencePaths = getRequiredSliceEvidencePaths(slice, discriminator.path, profileSD);
  if (evidencePaths.length === 0) return [];
  const issues: ValidationIssue[] = [];
  for (const { element, index } of unmatchedElements) {
    const discriminatorValue = getValueAtPath(element, discriminator.path);
    if (discriminatorValue !== undefined && discriminatorValue !== null) continue;
    const hasEvidence = evidencePaths.some(path => {
      const value = getValueAtPath(element, path);
      return value !== undefined && value !== null && (!Array.isArray(value) || value.length > 0);
    });
    if (!hasEvidence) continue;
    issues.push(createValidationIssue({
      code: 'profile-constraint-violation',
      path: `${elementPath}[${index}]`,
      resourceType: resourceTypeFromPath(elementPath),
      customMessage: `Slice '${slice.sliceName}' requires discriminator '${discriminator.path}' to be present`,
      severityOverride: 'info',
      ruleId: `slice-${slice.sliceName}-${discriminator.path}`,
      details: { sliceName: slice.sliceName, discriminatorPath: discriminator.path, expectedValue },
    }));
  }
  return issues;
}

function getRequiredSliceEvidencePaths(
  slice: SliceDefinition,
  discriminatorPath: string,
  profileSD: StructureDefinition,
): string[] {
  const snapshot = profileSD.snapshot?.element;
  if (!snapshot?.length) return [];
  const idPrefix = `${slice.path}:${slice.sliceName}.`;
  return snapshot.flatMap(elementDef => {
    const id = elementDef.id;
    if (!id?.startsWith(idPrefix)) return [];
    const relative = id.substring(idPrefix.length);
    if (relative.includes('.') || relative.includes(':')) return [];
    if (relative === discriminatorPath || (elementDef.min ?? 0) < 1) return [];
    return [relative];
  });
}

/**
 * A slice the profile leaves without a discriminating value cannot claim any
 * element, so the reference validator reports every element it has to slice
 * as an error ("Slicing cannot be evaluated"). The profile, not the instance,
 * is at fault; the slice's own cardinality is not checked.
 */
export function buildUndiscriminatedSliceIssues(
  elements: unknown[],
  slices: SliceDefinition[],
  elementPath: string,
  profileUrl: string | undefined,
): ValidationIssue[] {
  const undiscriminated = slices.filter(slice => slice.undiscriminated);
  return elements.flatMap((_, index) => undiscriminated.map(slice => createValidationIssue({
    code: 'profile-slice-validation-error',
    path: `${elementPath}[${index}]`,
    resourceType: resourceTypeFromPath(elementPath),
    profile: profileUrl,
    severityOverride: 'error',
    customMessage: `Slicing cannot be evaluated: slice '${slice.path}:${slice.sliceName}'`
      + `${profileUrl ? ` in profile ${profileUrl}` : ''} has no fixed value, pattern or required binding`
      + ' for its discriminator',
    details: {
      sliceName: slice.sliceName, reason: 'undiscriminated-slice',
      checkOutcome: 'unverified',
      validationComplete: false, validationStatus: 'incomplete',
    },
  })));
}

interface ResolvedSlicingValidationOptions {
  elements: unknown[];
  elementPath: string;
  /** The sliced element's path in the profile, when `elementPath` is its place in the instance. */
  definitionPath?: string;
  selectedSlicingElementId?: string;
  profile: StructureDefinition;
  slices: SliceDefinition[];
  slicing: SlicingDefinition;
  referenceResolver: ReferenceResolver | null;
  typeProfileResolver: ((profileUrl: string) => Promise<StructureDefinition | null>) | null;
  typeProfileConstraintValidator: ConstraintValidator;
  mustSupportSeverity: 'warning' | 'information';
  fhirVersion: FhirVersionFamily;
  rootResource?: unknown;
  profileConformance?: Parameters<typeof validateMatchedSlices>[0]['profileConformance'];
  onSliceMatches?: (matchesBySliceId: ReadonlyMap<string, readonly SliceMatchRecord[]>) => void;
}

/** Validate elements after slice metadata and FHIR-version compatibility are resolved. */
export async function validateResolvedSlicing(
  options: ResolvedSlicingValidationOptions,
): Promise<ValidationIssue[]> {
  options = withInvocationProfileResolution(options);
  const verifiability = assessSlicingVerifiability({
    slices: options.slices,
    slicing: options.slicing,
    elementPath: options.elementPath,
    profile: options.profile,
  });
  // With nothing present there is nothing to identify; required slices are
  // simply missing.
  if (verifiability.blockingIssues.length > 0 && options.elements.length > 0) {
    return validateSlicingWithMissingMetadata(options, verifiability);
  }

  const issues = [
    ...verifiability.advisoryIssues,
    ...buildUndiscriminatedSliceIssues(
      options.elements,
      options.slices,
      options.elementPath,
      options.profile?.url,
    ),
  ];
  const slices = await prepareResolvedSlices(options);
  options = { ...options, slices };
  const assignment = assignElementsToSlices(
    options.elements,
    options.slices,
    options.slicing,
    options.referenceResolver,
  );
  issues.push(...buildResolvedCodeMetadataIssues(assignment, verifiability, options.elementPath));
  const ambiguousIssues = buildAmbiguousSliceMatchIssues({
    elements: options.elements,
    slices: options.slices,
    slicing: options.slicing,
    referenceResolver: options.referenceResolver,
    elementPath: options.elementPath,
    profileUrl: options.profile.url,
  });
  issues.push(...ambiguousIssues);
  recordSlicingOutcome(options, verifiability.unresolvedSliceNames, assignment.sliceMatches, ambiguousIssues);
  issues.push(
    ...(await validateMatchedSlices({
      ...options, ...assignment,
      hasUnresolvedReferenceDiscriminator: assignment.hasUnresolvedReferenceDiscriminator
        || assignment.hasUnverifiedProfileConformance === true
        || assignment.hasUnverifiedResolvedType === true,
      definitionPath: options.definitionPath ?? options.elementPath,
      unresolvedSliceNames: verifiability.unresolvedSliceNames,
    })),
  );
  issues.push(
    ...validateSlicingMatchSet({
      elements: options.elements,
      elementPath: options.elementPath,
      slices: options.slices,
      slicing: options.slicing,
      cardinalityMatches: assignment.cardinalityMatches,
      unmatchedElementCount: assignment.unmatchedElements.length,
      provedUnmatchedElements: assignment.provedUnmatchedElements,
      hasUnverifiedProfileConformance: assignment.hasUnverifiedProfileConformance,
      hasUnverifiedResolvedType: assignment.hasUnverifiedResolvedType,
      hasUnresolvedReferenceDiscriminator: assignment.hasUnresolvedReferenceDiscriminator,
      unresolvedDiscriminatorReadsTarget: assignment.unresolvedDiscriminatorReadsTarget,
      hasUnresolvedSliceIdentity: verifiability.unresolvedSliceNames.size > 0,
      referenceResolver: options.referenceResolver,
    }),
  );

  // Open slicing permits unmatched elements, but the reference validator still
  // says so: an element nobody claimed is usually an unnoticed authoring slip,
  // and staying silent about it was a parity gap.
  const knownUnmatchedElements = assignment.provedUnmatchedElements ?? assignment.unmatchedElements.filter(({ element }) =>
    !(options.slicing.discriminator ?? []).some(discriminator =>
      referenceDiscriminatorCouldNotBeResolved(element, discriminator, options.referenceResolver)
      || resolvedCodeTargetIsUnavailable(element, discriminator, options.referenceResolver)));
  if (knownUnmatchedElements.length > 0 && options.slicing.rules !== 'closed') {
    for (const { index } of knownUnmatchedElements) {
      issues.push(createValidationIssue({
        code: 'profile-slice-open-unmatched',
        path: `${options.elementPath}[${index}]`,
        resourceType: resourceTypeFromPath(options.elementPath),
        profile: options.profile?.url,
        messageParams: { profile: options.profile?.url ?? '' },
        severityOverride: 'information',
      }));
    }
  }

  if (assignment.unmatchedElements.length > 0) {
    issues.push(
      ...buildMissingDiscriminatorIssues(
        assignment.unmatchedElements,
        options.slices,
        options.slicing,
        options.elementPath,
        options.profile,
      ),
    );
  }

  return issues;
}

async function validateSlicingWithMissingMetadata(
  options: ResolvedSlicingValidationOptions,
  verifiability: ReturnType<typeof assessSlicingVerifiability>,
): Promise<ValidationIssue[]> {
  if (!usesResolvedCodeDiscrimination(options.slicing.discriminator ?? [])
    && !usesDirectExistsDiscrimination(options.slicing.discriminator ?? [])) {
    recordSlicingOutcome(options, new Set(options.slices.map(slice => slice.sliceName)));
    return [...verifiability.blockingIssues, ...buildFiniteSliceMinimumIssues(options)];
  }
  const assignment = assignElementsToSlices(
    options.elements, options.slices, options.slicing, options.referenceResolver,
  );
  recordSlicingOutcome(options, verifiability.unresolvedSliceNames, assignment.sliceMatches);
  return [
    ...verifiability.blockingIssues,
    ...(await validateMatchedSlices({
      ...options, ...assignment, unresolvedSliceNames: verifiability.unresolvedSliceNames,
    })),
    ...validateSlicingMatchSet({
      ...options,
      cardinalityMatches: assignment.cardinalityMatches,
      unmatchedElementCount: assignment.unmatchedElements.length,
      provedUnmatchedElements: assignment.provedUnmatchedElements,
      hasUnverifiedProfileConformance: assignment.hasUnverifiedProfileConformance,
      hasUnverifiedResolvedType: assignment.hasUnverifiedResolvedType,
      hasUnresolvedReferenceDiscriminator: assignment.hasUnresolvedReferenceDiscriminator,
      unresolvedDiscriminatorReadsTarget: assignment.unresolvedDiscriminatorReadsTarget,
      hasUnresolvedSliceIdentity: true,
    }),
  ];
}

function withInvocationProfileResolution(options: ResolvedSlicingValidationOptions): ResolvedSlicingValidationOptions {
  const resolver = options.referenceResolver;
  const discriminator = options.slicing.discriminator?.[0];
  if (!resolver || options.slicing.discriminator?.length !== 1 || discriminator?.type !== 'profile') return options;
  const step = splitResolveDiscriminatorPath(normalizeDiscriminatorPath(discriminator.path || '$this'));
  if (!step || (step.remainder && step.remainder !== '$this')) return options;
  // Prepared profile receipts use object identity; every consumer must see the same resolution.
  const resolutions = new Map<string, { value: unknown } | { error: unknown }>();
  return { ...options, referenceResolver: reference => {
    let resolution = resolutions.get(reference);
    if (!resolution) {
      try { resolution = { value: resolver(reference) }; }
      catch (error) { resolution = { error }; }
      resolutions.set(reference, resolution);
    }
    if ('error' in resolution) throw resolution.error;
    return resolution.value;
  } };
}

async function prepareResolvedSlices(options: ResolvedSlicingValidationOptions): Promise<SliceDefinition[]> {
  await prepareDeclaredProfileAncestry(
    options.elements,
    options.slicing,
    options.typeProfileResolver,
    options.referenceResolver,
  );
  await prepareSliceProfileTypes(options.elements, options.slices, options.slicing, options.typeProfileResolver, {
    fhirVersion: options.fhirVersion, rootResource: options.rootResource, elementPath: options.elementPath,
  });
  const attestedGroup = hasAttestedUnconditionalGroup({ ...options, definitionPath: options.definitionPath ?? options.elementPath });
  const typeSlices = await prepareResolvedTypeEvidence({ ...options, attestedGroup });
  return prepareValidatedProfileConformance(
    options.elements, typeSlices, options.slicing, options.typeProfileResolver, options.profileConformance,
    options.referenceResolver,
    attestedGroup,
    options.fhirVersion,
  );
}

function buildResolvedCodeMetadataIssues(
  assignment: ReturnType<typeof assignElementsToSlices>,
  verifiability: ReturnType<typeof assessSlicingVerifiability>,
  elementPath: string,
): ValidationIssue[] {
  if (assignment.unresolvedCodeMetadataElements.length === 0
    || assignment.hasUnresolvedReferenceDiscriminator
    || verifiability.advisoryIssues.length > 0) return [];
  return [createValidationIssue({
    code: 'profile-slice-validation-incomplete',
    path: elementPath,
    resourceType: resourceTypeFromPath(elementPath),
    severityOverride: 'information',
    customMessage: `Slicing at '${elementPath}' could not be fully verified because `
      + 'code discriminator metadata was not resolved for one or more possible slices.',
    details: {
      reason: 'unresolved-slice-discriminator-metadata',
      validationComplete: false,
      validationStatus: 'incomplete',
      unresolvedElementIndices: assignment.unresolvedCodeMetadataElements.map(element => element.index),
    },
  })];
}

function recordSlicingOutcome(
  options: Pick<ResolvedSlicingValidationOptions, 'slices' | 'selectedSlicingElementId' | 'elementPath' | 'onSliceMatches'>,
  unresolvedSliceNames: ReadonlySet<string>,
  sliceMatches?: ReadonlyMap<string, readonly SliceMatchRecord[]>,
  ambiguousIssues?: readonly ValidationIssue[],
): void {
  if (!options.onSliceMatches) return;
  const ambiguousBySlice = collectAmbiguousIndicesBySlice(ambiguousIssues, options.elementPath);
  const recorded = new Map<string, readonly SliceMatchRecord[]>();
  for (const slice of options.slices) {
    const sliceId = slice.elementId ?? `${options.selectedSlicingElementId ?? slice.path}:${slice.sliceName}`;
    if (slice.undiscriminated || unresolvedSliceNames.has(slice.sliceName)) {
      recorded.set(sliceId, []);
      continue;
    }
    const ambiguousIndices = ambiguousBySlice.get(slice.sliceName);
    const matches = sliceMatches?.get(slice.sliceName) ?? [];
    recorded.set(sliceId, ambiguousIndices ? matches.filter(match => !ambiguousIndices.has(match.index)) : matches);
  }
  options.onSliceMatches(recorded);
}

function collectAmbiguousIndicesBySlice(
  issues: readonly ValidationIssue[] | undefined,
  elementPath: string,
): Map<string, Set<number>> {
  const bySlice = new Map<string, Set<number>>();
  if (!issues?.length) return bySlice;
  const prefix = `${elementPath}[`;
  for (const issue of issues) {
    if (issue.code !== 'profile-slice-ambiguous-match' || !issue.path?.startsWith(prefix) || !issue.path.endsWith(']')) continue;
    const index = Number(issue.path.slice(prefix.length, -1));
    if (!Number.isInteger(index) || !issue.details || typeof issue.details !== 'object') continue;
    const names = (issue.details as { sliceNames?: unknown }).sliceNames;
    if (!Array.isArray(names)) continue;
    for (const name of names) {
      if (typeof name !== 'string') continue;
      let set = bySlice.get(name);
      if (!set) { set = new Set(); bySlice.set(name, set); }
      set.add(index);
    }
  }
  return bySlice;
}
