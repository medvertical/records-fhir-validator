import type { FhirResourceRecord } from '../reference/bundle-reference-types.js';
import { validateContainedResourceTree } from './validator-contained-issues.js';
import { validateParametersResourceTree } from './parameters-resource-validation.js';
import type { ValidationIssue } from '@records-fhir/validation-types';
import { logger } from '../logger.js';
import { createValidationErrorIssue } from './validation-utils.js';
import { withIssuesSchemaVersion } from './issue-schema-version.js';
import { governValidationIssues } from '../strictness/index.js';
import { carryPatientNarrativeOrigins } from './patient-narrative-issue-reconciliation.js';
import type { StructureDefinition } from './structure-definition-types.js';
import { isCustomRuleReleaseModelCoherent, normalizeCustomRuleSelectedRelease } from '../custom-rules/applicability.js';
import { createCustomRuleApplicabilityUnknownIssue } from '../custom-rules/applicability-issue.js';
import { isFhirResource, resourceTypeOf } from './fhir-resource.js';
import { getDeclaredProfiles } from './declared-profile-utils.js';
import { mergeDeclaredProfileIssues } from './validation-issue-dedupe.js';
import {
  createSafeValidationFailureMessage,
  validationFailureMetadata,
} from '../utils/validation-execution-failure.js';
import {
  executeRecordsResourceValidation,
  finalizeGovernedResourceIssues,
  type RecordsSingleResourceValidationContext,
  type RecordsSingleResourceValidationInput,
} from './validator-single-resource-pipeline.js';
import { evaluateTopLevelPackPrecheck } from '../validation-pack/validation-pack-routing.js';

export async function validateRecordsResource(
  input: RecordsSingleResourceValidationInput,
  context: RecordsSingleResourceValidationContext,
): Promise<ValidationIssue[]> {
  const {
    resource,
    profileUrl,
    fhirVersion,
    selectedRelease,
    settings,
    fhirClient,
    referenceResourceFetcher,
    referenceResolver,
    bundleCanonicalResolver,
    enclosingBundle,
    containingResource,
    launchContext,
    organizationId,
    serverId,
  } = input;
  if (!isCustomRuleReleaseModelCoherent(selectedRelease, fhirVersion)) {
    return withIssuesSchemaVersion([createCustomRuleApplicabilityUnknownIssue(
      resourceTypeOf(resource), undefined, normalizeCustomRuleSelectedRelease(selectedRelease), 'release-model-mismatch',
    )], fhirVersion);
  }
  const startTime = Date.now();
  const executionInput: RecordsSingleResourceValidationInput = {
    resource,
    profileUrl,
    fhirVersion,
    selectedRelease: selectedRelease === undefined ? fhirVersion : selectedRelease,
    settings,
    fhirClient,
    referenceResourceFetcher,
    referenceResolver,
    bundleCanonicalResolver,
    enclosingBundle,
    containingResource,
    launchContext,
    organizationId,
    serverId,
  };

  try {
    if (context.validationPackPolicy && isFhirResource(resource) && !containingResource && !enclosingBundle) {
      const effectiveProfile = profileUrl ?? getDeclaredProfiles(resource)[0] ?? `http://hl7.org/fhir/StructureDefinition/${resource.resourceType}`;
      const precheck = evaluateTopLevelPackPrecheck(resource, effectiveProfile, context.validationPackPolicy);
      if (precheck) {
        const resultIssues = context.skipGovernance
          ? [precheck.issue]
          : governValidationIssues([precheck.issue], {
            settings,
            fallbackAspect: precheck.fallbackAspect,
            validationPackPolicy: context.validationPackPolicy,
          }).resultIssues;
        return withIssuesSchemaVersion(resultIssues, fhirVersion);
      }
    }
    // Recursive child passes run with skipGovernance=true so full 5-stage
    // governance (best-practice, strictness, pack policies, advisor rules,
    // publication escalation) runs exactly once at the top-level boundary.
    let resolvedStructureDef: StructureDefinition | undefined;
    const issues = await executeRecordsResourceValidation(executionInput, {
      ...context,
      onStructureDef: sd => { resolvedStructureDef = sd; },
    }, startTime);
    if (profileUrl == null && isFhirResource(resource)) {
      for (const profile of getDeclaredProfiles(resource).slice(1)) {
        mergeDeclaredProfileIssues(issues, await context.validateAgainstProfile(resource, profile, fhirVersion));
      }
    }
    if (context.skipGovernance) {
      return carryPatientNarrativeOrigins([issues], withIssuesSchemaVersion(issues, fhirVersion));
    }
    const governed = governValidationIssues(issues, {
      settings,
      fallbackAspect: 'profile',
      validationPackPolicy: context.validationPackPolicy,
    });
    return withIssuesSchemaVersion(
      finalizeGovernedResourceIssues(issues, governed.resultIssues, resolvedStructureDef, fhirVersion),
      fhirVersion,
    );
  } catch (error) {
    logger.error(
      '[RecordsValidator] Validation failed',
      validationFailureMetadata(error),
    );
    return withIssuesSchemaVersion([createValidationErrorIssue(
      'profile',
      'validation-error',
      createSafeValidationFailureMessage('Validation'),
    )], fhirVersion);
  }
}

export function createSingleResourceRecursiveValidation(
  input: RecordsSingleResourceValidationInput,
  context: {
    recursionDepth: number;
    maxDepth: number;
    skipEmbeddedValidation?: boolean;
    validate(input: RecordsSingleResourceValidationInput, recursionDepth: number, skipEmbeddedValidation?: boolean): Promise<ValidationIssue[]>;
  },
): Pick<RecordsSingleResourceValidationContext,
  'validateContainedResourcesIfNeeded' | 'validateParametersResourcesIfNeeded' | 'validateAgainstProfile'> {
  const validateEmbedded = (
    resource: FhirResourceRecord, profileUrl: string, recursionDepth: number,
    containingResource: Record<string, unknown>, skipEmbeddedValidation = false,
  ) => context.validate({ ...input, resource, profileUrl, containingResource }, recursionDepth, skipEmbeddedValidation);
  return {
    validateContainedResourcesIfNeeded: target => context.skipEmbeddedValidation ? Promise.resolve([]) : validateContainedResourceTree(target, {
      recursionDepth: context.recursionDepth, maxDepth: context.maxDepth,
      validate: (embedded, profile, nextDepth, skipEmbeddedValidation = false) =>
        validateEmbedded(embedded, profile, nextDepth, target, skipEmbeddedValidation),
    }),
    validateParametersResourcesIfNeeded: (target, structureDef) => context.skipEmbeddedValidation ? Promise.resolve([]) : validateParametersResourceTree(target, {
      recursionDepth: context.recursionDepth, maxDepth: context.maxDepth, structureDef,
      validate: (embedded, profile, nextDepth, skipEmbeddedValidation = false) =>
        validateEmbedded(embedded, profile, nextDepth, embedded, skipEmbeddedValidation),
    }),
    validateAgainstProfile: (target, profile) =>
      validateEmbedded(target, profile, context.recursionDepth, input.containingResource ?? target, true),
  };
}
