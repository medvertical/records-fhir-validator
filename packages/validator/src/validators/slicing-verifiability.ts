import { buildInvalidSliceCardinalityIssues } from './slice-cardinality-authority.js';
import type {
  StructureDefinition,
  SlicingDefinition,
  SlicingDiscriminator,
} from '../core/structure-definition-types.js';
import { createValidationIssue } from '../issues/index.js';
import type { ValidationIssue } from '@records-fhir/validation-types';
import { sliceHasDiscriminatorEvidence } from './slice-discriminator-matcher.js';
import { hasUnresolvedChildBindingDiscriminator, usesDirectExistsDiscrimination } from './slice-discriminator-constraints.js';
import { candidateChildConstraintPaths, normalizeChildConstraintPath } from './slice-discriminator-path.js';
import type { SliceDefinition } from './slice-types.js';
import { resourceTypeFromPath } from './slicing-content-rules.js';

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
