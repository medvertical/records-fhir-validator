import type { ValidationIssue } from '@records-fhir/validation-types';
import { validateCapabilityStatementSearchParams } from '../../validators/capability-statement-rules.js';
import { validateSearchParameter } from '../../validators/search-parameter-validator.js';
import { validateOperationDefinition } from '../../validators/operation-definition-validator.js';
import { validateCanonicalTargetProfiles } from '../../validators/sd-meta-rules.js';
import { validateSdContentReferenceProfiles } from '../../validators/content-reference-profile-validator.js';
import { validateSdDifferentialElementOrder } from '../../validators/structure-definition-element-path-rules.js';
import type { StructureDefinitionLoader } from '../structure-definition-loader.js';
import type { StructureDefinition } from '../structure-definition-types.js';

export async function validateStructureDefinitionMetaRules(
  sd: StructureDefinition,
  fhirVersion: 'R4' | 'R5' | 'R6',
  sdLoader: StructureDefinitionLoader,
): Promise<ValidationIssue[]> {
  const [canonicalTargets, crpIssues, diffOrderIssues] = await Promise.all([
    validateCanonicalTargetProfiles(sd, fhirVersion, sdLoader),
    validateSdContentReferenceProfiles(sd, fhirVersion, sdLoader),
    validateSdDifferentialElementOrder(sd, fhirVersion, sdLoader),
  ]);
  return [...canonicalTargets, ...crpIssues, ...diffOrderIssues];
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
