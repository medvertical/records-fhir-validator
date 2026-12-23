import type { ValidationIssue, EngineValidationSettings as ValidationSettings } from '@records-fhir/validation-types';
import { logger } from '../logger.js';
import { validateExtractedReferences, validateParametersReferenceIssues, type ParametersReferenceContext } from './parameters-reference-validation.js';
import { extractReferences, normalizeReferenceValidationArgs, validateContainedReferenceIssues, type ReferenceFieldDefinition, type ReferenceFieldMap } from './reference-contained-validation.js';
import type { ReferenceResourceFetcher } from './reference-resource-fetcher.js';
import type { ReferenceValidatorDependencies } from './reference-type-constraint-validator.js';
import { createReferenceFailureIssue, referenceFailureMetadata, ReferenceValidationRuntime } from './reference-validation-runtime.js';
import { addR6WarningIfNeeded } from '../utils/r6-support-warnings.js';

// ============================================================================
// Reference Field Initialization
// ============================================================================

export function initializeReferenceFields(): ReferenceFieldMap {
  const fields: ReferenceFieldMap = new Map();

  // Patient references
  fields.set('Patient', [
    { path: 'generalPractitioner', type: 'Reference', required: false },
    { path: 'managingOrganization', type: 'Reference', required: false },
    { path: 'link.other', type: 'Reference', required: false },
  ]);

  // Observation references
  fields.set('Observation', [
    { path: 'subject', type: 'Reference', required: true, targetTypes: ['Patient', 'Group', 'Device', 'Location'] },
    { path: 'encounter', type: 'Reference', required: false, targetTypes: ['Encounter'] },
    { path: 'performer', type: 'Reference', required: false },
    { path: 'basedOn', type: 'Reference', required: false },
    { path: 'partOf', type: 'Reference', required: false },
    { path: 'focus', type: 'Reference', required: false },
    { path: 'hasMember', type: 'Reference', required: false },
    { path: 'derivedFrom', type: 'Reference', required: false },
  ]);

  // Condition references
  fields.set('Condition', [
    { path: 'subject', type: 'Reference', required: true, targetTypes: ['Patient', 'Group'] },
    { path: 'encounter', type: 'Reference', required: false, targetTypes: ['Encounter'] },
    { path: 'recorder', type: 'Reference', required: false },
    { path: 'asserter', type: 'Reference', required: false },
    { path: 'stage.assessment', type: 'Reference', required: false },
    { path: 'evidence.detail', type: 'Reference', required: false },
  ]);

  // Encounter references
  fields.set('Encounter', [
    { path: 'subject', type: 'Reference', required: true, targetTypes: ['Patient', 'Group'] },
    { path: 'episodeOfCare', type: 'Reference', required: false },
    { path: 'basedOn', type: 'Reference', required: false },
    { path: 'participant.individual', type: 'Reference', required: false },
    { path: 'appointment', type: 'Reference', required: false },
    { path: 'reasonReference', type: 'Reference', required: false },
    { path: 'diagnosis.condition', type: 'Reference', required: false },
    { path: 'account', type: 'Reference', required: false },
    { path: 'hospitalization.origin', type: 'Reference', required: false },
    { path: 'hospitalization.destination', type: 'Reference', required: false },
    { path: 'location.location', type: 'Reference', required: false },
    { path: 'serviceProvider', type: 'Reference', required: false },
    { path: 'partOf', type: 'Reference', required: false },
  ]);

  // MedicationRequest references
  fields.set('MedicationRequest', [
    { path: 'subject', type: 'Reference', required: true, targetTypes: ['Patient', 'Group'] },
    { path: 'encounter', type: 'Reference', required: false },
    { path: 'medication', type: 'Reference', required: false, targetTypes: ['Medication'] },
    { path: 'requester', type: 'Reference', required: false },
    { path: 'performer', type: 'Reference', required: false },
    { path: 'recorder', type: 'Reference', required: false },
    { path: 'reasonReference', type: 'Reference', required: false },
    { path: 'basedOn', type: 'Reference', required: false },
    { path: 'insurance', type: 'Reference', required: false },
    { path: 'dispenseRequest.performer', type: 'Reference', required: false },
    { path: 'priorPrescription', type: 'Reference', required: false },
    { path: 'detectedIssue', type: 'Reference', required: false },
    { path: 'eventHistory', type: 'Reference', required: false },
  ]);

  // Procedure references
  fields.set('Procedure', [
    { path: 'subject', type: 'Reference', required: true, targetTypes: ['Patient', 'Group'] },
    { path: 'encounter', type: 'Reference', required: false },
    { path: 'recorder', type: 'Reference', required: false },
    { path: 'asserter', type: 'Reference', required: false },
    { path: 'performer.actor', type: 'Reference', required: false },
    { path: 'performer.onBehalfOf', type: 'Reference', required: false },
    { path: 'location', type: 'Reference', required: false },
    { path: 'reasonReference', type: 'Reference', required: false },
    { path: 'basedOn', type: 'Reference', required: false },
    { path: 'partOf', type: 'Reference', required: false },
    { path: 'complicationDetail', type: 'Reference', required: false },
    { path: 'report', type: 'Reference', required: false },
    { path: 'usedReference', type: 'Reference', required: false },
  ]);

  // DiagnosticReport references
  fields.set('DiagnosticReport', [
    { path: 'subject', type: 'Reference', required: true },
    { path: 'encounter', type: 'Reference', required: false },
    { path: 'performer', type: 'Reference', required: false },
    { path: 'resultsInterpreter', type: 'Reference', required: false },
    { path: 'specimen', type: 'Reference', required: false },
    { path: 'result', type: 'Reference', required: false },
    { path: 'imagingStudy', type: 'Reference', required: false },
    { path: 'media.link', type: 'Reference', required: false },
    { path: 'basedOn', type: 'Reference', required: false },
  ]);

  // Organization references
  fields.set('Organization', [
    { path: 'partOf', type: 'Reference', required: false, targetTypes: ['Organization'] },
    { path: 'endpoint', type: 'Reference', required: false },
  ]);

  // Practitioner references
  fields.set('Practitioner', [
    { path: 'qualification.issuer', type: 'Reference', required: false, targetTypes: ['Organization'] },
  ]);

  // ServiceRequest references
  fields.set('ServiceRequest', [
    { path: 'subject', type: 'Reference', required: true },
    { path: 'encounter', type: 'Reference', required: false },
    { path: 'requester', type: 'Reference', required: false },
    { path: 'performer', type: 'Reference', required: false },
    { path: 'locationReference', type: 'Reference', required: false },
    { path: 'reasonReference', type: 'Reference', required: false },
    { path: 'insurance', type: 'Reference', required: false },
    { path: 'supportingInfo', type: 'Reference', required: false },
    { path: 'specimen', type: 'Reference', required: false },
    { path: 'relevantHistory', type: 'Reference', required: false },
  ]);

  return fields;
}

/**
 * Get reference fields for a resource type
 */
export function getReferenceFields(resourceType: string): ReferenceFieldDefinition[] {
  const fields = initializeReferenceFields();
  return fields.get(resourceType) || [];
}

/**
 * Check if a field is a reference field for a given resource type
 */
export function isReferenceField(resourceType: string, fieldPath: string): boolean {
  const fields = getReferenceFields(resourceType);
  return fields.some(f => f.path === fieldPath);
}

/**
 * Get target types for a reference field
 */
export function getTargetTypes(resourceType: string, fieldPath: string): string[] | undefined {
  const fields = getReferenceFields(resourceType);
  const field = fields.find(f => f.path === fieldPath);
  return field?.targetTypes;
}

/**
 * Check if a reference field is required
 */
export function isRequiredReference(resourceType: string, fieldPath: string): boolean {
  const fields = getReferenceFields(resourceType);
  const field = fields.find(f => f.path === fieldPath);
  return field?.required || false;
}

export type { ReferenceResourceFetcher } from './reference-validation-runtime.js';

export class ReferenceValidationWorkflow {
  private readonly runtime: ReferenceValidationRuntime;

  constructor(
    private readonly constraintValidator: ReferenceValidatorDependencies['constraintValidator'],
    recursiveValidator: ReferenceValidatorDependencies['recursiveValidator'],
  ) {
    this.runtime = new ReferenceValidationRuntime(recursiveValidator);
  }

  async validate(
    resource: unknown,
    resourceType: string,
    fhirClientOrVersion?: unknown,
    fhirVersionOrSettings?: 'R4' | 'R5' | 'R6' | ValidationSettings,
    settings?: ValidationSettings,
    resourceFetcher?: ReferenceResourceFetcher,
    parametersContext?: ParametersReferenceContext,
  ): Promise<ValidationIssue[]> {
    let issues: ValidationIssue[] = [];
    const startedAt = Date.now();
    if (!resource) {
      logger.warn('[ReferenceValidator] Null resource provided');
      return issues;
    }

    const { fhirVersion, actualSettings } = normalizeReferenceValidationArgs(
      fhirClientOrVersion,
      fhirVersionOrSettings,
      settings,
    );
    const effectiveResourceType = resourceType
      || getResourceString(resource, 'resourceType')
      || 'Unknown';
    logger.debug(`[ReferenceValidator] Validating ${effectiveResourceType} references...`);

    try {
      if (fhirVersion === 'R6') {
        issues = addR6WarningIfNeeded(issues, fhirVersion, 'reference');
      }
      const extractedReferences = extractReferences(resource, effectiveResourceType);
      if (extractedReferences.length === 0) {
        logger.debug(`[ReferenceValidator] No references found in ${effectiveResourceType}`);
        return issues;
      }

      logger.debug(
        `[ReferenceValidator] Found ${extractedReferences.length} references to validate`,
      );
      const allowConditionalReferences =
        (effectiveResourceType === 'Bundle' && getResourceString(resource, 'type') === 'transaction')
        || parametersContext?.enclosingBundleType === 'transaction';
      issues.push(...validateExtractedReferences(
        extractedReferences,
        effectiveResourceType,
        this.constraintValidator,
        { allowConditionalReferences },
      ));
      issues.push(...await validateContainedReferenceIssues(resource, effectiveResourceType));
      issues.push(...await validateParametersReferenceIssues(
        resource,
        effectiveResourceType,
        extractedReferences,
        resourceFetcher,
        parametersContext,
      ));
      issues.push(...await this.runtime.validateRecursiveReferences(
        resource,
        effectiveResourceType,
        actualSettings,
        extractedReferences,
        fhirClientOrVersion,
        resourceFetcher,
      ));

      logValidationResult(effectiveResourceType, issues.length, Date.now() - startedAt);
      return issues;
    } catch (error: unknown) {
      logger.error(
        '[ReferenceValidator] Reference validation failed',
        referenceFailureMetadata(error),
      );
      issues.push(createReferenceFailureIssue(effectiveResourceType, 'reference'));
      return issues;
    }
  }
}

function logValidationResult(resourceType: string, issueCount: number, elapsedMs: number): void {
  const log = elapsedMs > 100 ? logger.info.bind(logger) : logger.debug.bind(logger);
  log(
    `[ReferenceValidator] Validated ${resourceType} references in ${elapsedMs}ms `
    + `(${issueCount} issues)`,
  );
}

function getResourceString(resource: unknown, key: string): string | undefined {
  if (!resource || typeof resource !== 'object' || Array.isArray(resource)) return undefined;
  const value = (resource as Record<string, unknown>)[key];
  return typeof value === 'string' ? value : undefined;
}
