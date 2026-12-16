import type { ValidationIssue } from '@records-fhir/validation-types';
import { validateCapabilityStatementSearchParams } from '../../validators/capability-statement-rules.js';
import { validateSearchParameter } from '../../validators/search-parameter-validator.js';
import { validateOperationDefinition } from '../../validators/operation-definition-validator.js';
import { validateCanonicalTargetProfiles } from '../../validators/sd-meta-rules.js';
import { validateSdContentReferenceProfiles } from '../../validators/content-reference-profile-validator.js';
import { validateSdDifferentialElementOrder } from '../../validators/structure-definition-element-path-rules.js';
import {
  validateSdSlicingDiscriminators,
  validateSdTargetProfileResolution,
  validateSdTypeProfileCompatibility,
} from '../../validators/structure-definition-type-rules.js';
import { validateSdObligationProfiles } from '../../validators/structure-definition-obligation-rules.js';
import { validateSdElementProperties } from '../../validators/structure-definition-element-property-rules.js';
import { validateSdChildElementTypes } from '../../validators/structure-definition-child-type-rules.js';
import { validateSdConstraints } from '../../validators/structure-definition-constraint-rules.js';
import { validateSdTargetProfileNarrowing } from '../../validators/structure-definition-target-profile-rules.js';
import type { StructureDefinitionLoader } from '../structure-definition-loader.js';
import type { StructureDefinition } from '../structure-definition-types.js';

export async function validateStructureDefinitionMetaRules(
  sd: StructureDefinition,
  fhirVersion: 'R4' | 'R5' | 'R6',
  sdLoader: StructureDefinitionLoader,
): Promise<ValidationIssue[]> {
  const [
    canonicalTargets,
    crpIssues,
    diffOrderIssues,
    typeCompatIssues,
    targetProfileIssues,
    obligationIssues,
    elementPropertyIssues,
    childTypeIssues,
    constraintIssues,
    targetNarrowingIssues,
  ] = await Promise.all([
    validateCanonicalTargetProfiles(sd, fhirVersion, sdLoader),
    validateSdContentReferenceProfiles(sd, fhirVersion, sdLoader),
    validateSdDifferentialElementOrder(sd, fhirVersion, sdLoader),
    validateSdTypeProfileCompatibility(sd, fhirVersion, sdLoader),
    validateSdTargetProfileResolution(sd, fhirVersion, sdLoader),
    validateSdObligationProfiles(sd, fhirVersion, sdLoader),
    validateSdElementProperties(sd, fhirVersion, sdLoader),
    validateSdChildElementTypes(sd, fhirVersion, sdLoader),
    validateSdConstraints(sd, fhirVersion, sdLoader),
    validateSdTargetProfileNarrowing(sd, fhirVersion, sdLoader),
  ]);
  return [
    ...canonicalTargets,
    ...crpIssues,
    ...diffOrderIssues,
    ...validateSdSlicingDiscriminators(sd, fhirVersion),
    ...typeCompatIssues,
    ...targetProfileIssues,
    ...obligationIssues,
    ...elementPropertyIssues,
    ...childTypeIssues,
    ...constraintIssues,
    ...targetNarrowingIssues,
  ];
}

export async function validateSpecializedConformanceResources(
  resource: Record<string, unknown>,
  fhirVersion: 'R4' | 'R5' | 'R6',
  sdLoader: StructureDefinitionLoader,
): Promise<ValidationIssue[]> {
  const [capabilityIssues, searchParamIssues, opDefIssues] = await Promise.all([
    validateCapabilityStatementSearchParams(resource, fhirVersion),
    validateSearchParameter(resource, fhirVersion, sdLoader),
    validateOperationDefinition(resource, fhirVersion, sdLoader),
  ]);
  return [...capabilityIssues, ...searchParamIssues, ...opDefIssues];
}
