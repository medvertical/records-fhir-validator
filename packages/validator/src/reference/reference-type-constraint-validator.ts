import type { ValidationIssue } from '@records-fhir/validation-types';
import { createValidationIssue } from '../issues/index.js';
import { BatchedReferenceChecker } from './batched-reference-checker.js';
import { extractBundleEntries, findReferencesInResource } from './bundle-reference-finder.js';
import { BundleReferenceResolver } from './bundle-reference-resolver.js';
import { CanonicalReferenceValidator, checkVersionConsistency, compareReferenceVersions, getLatestVersion, parseVersionedReference, stripReferenceVersion, toVersionedReference, validateVersionedReference, type VersionAvailabilityCheckResult, type VersionConsistencyCheckResult, type VersionedReferenceInfo, type VersionIntegrityCheckResult } from './canonical-reference-validator.js';
import { CircularReferenceDetector } from './circular-reference-detector.js';
import { ContainedReferenceResolver } from './contained-reference-resolver.js';
import { RecursiveReferenceValidator, type RecursiveValidationResult } from './recursive-reference-validator.js';
import { extractResourceType as _extractResourceType, classifyReferenceRequestFailure, parseReference, type ReferenceParseResult } from './reference-type-extractor.js';

export type VersionReferenceHttpClient = (
  url: string,
) => Promise<{ status: number; data?: unknown }>;

export async function checkVersionAvailability(
  reference: string,
  httpClient?: VersionReferenceHttpClient,
): Promise<VersionAvailabilityCheckResult> {
  const versionInfo = parseVersionedReference(reference);
  if (!versionInfo.isVersioned) {
    return { isAvailable: false, errorMessage: 'Reference is not versioned' };
  }
  if (!httpClient) {
    return { isAvailable: false, errorMessage: 'No HTTP client provided for availability check' };
  }

  try {
    const response = await httpClient(buildAvailabilityUrl(reference));
    if (response.status === 200) {
      const actualVersion = getVersionId(response.data);
      return actualVersion && actualVersion !== versionInfo.versionId
        ? {
          isAvailable: true,
          httpStatus: response.status,
          actualVersion,
          errorMessage: `Version mismatch: requested ${versionInfo.versionId}, received ${actualVersion}`,
        }
        : { isAvailable: true, httpStatus: response.status, actualVersion };
    }
    return response.status === 404
      ? {
        isAvailable: false,
        httpStatus: response.status,
        errorMessage: `Version ${versionInfo.versionId} not found`,
      }
      : { isAvailable: false, httpStatus: response.status, errorMessage: `HTTP ${response.status}` };
  } catch (error) {
    return { isAvailable: false, errorMessage: classifyReferenceRequestFailure(error).message };
  }
}

function buildAvailabilityUrl(reference: string): string {
  return reference.includes('|') ? stripReferenceVersion(reference) : reference.trim();
}

function getVersionId(resource: unknown): string | undefined {
  const resourceRecord = toRecord(resource);
  const meta = toRecord(resourceRecord?.meta);
  return typeof meta?.versionId === 'string' ? meta.versionId : undefined;
}

function toRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export type {
  VersionedReferenceInfo,
  VersionIntegrityCheckResult,
  VersionConsistencyCheckResult,
  VersionAvailabilityCheckResult,
} from './canonical-reference-validator.js';

export class VersionSpecificReferenceValidator {
  parseVersionedReference(reference: string): VersionedReferenceInfo {
    return parseVersionedReference(reference);
  }

  validateVersionedReference(reference: string): VersionIntegrityCheckResult {
    return validateVersionedReference(reference);
  }

  checkVersionConsistency(references: string[]): VersionConsistencyCheckResult {
    return checkVersionConsistency(references);
  }

  async checkVersionAvailability(
    reference: string,
    httpClient?: (url: string) => Promise<{ status: number; data?: unknown }>
  ): Promise<VersionAvailabilityCheckResult> {
    return checkVersionAvailability(reference, httpClient);
  }

  extractVersionedReferences(resource: unknown): VersionedReferenceInfo[] {
    return findReferencesInResource(resource, '', { includeContained: true })
      .flatMap(({ reference }) => {
        const versionInfo = this.parseVersionedReference(reference);
        if (versionInfo.isVersioned) {
          return [versionInfo];
        }
        return [];
      });
  }

  validateResourceVersionedReferences(resource: unknown): VersionIntegrityCheckResult[] {
    const versionedRefs = this.extractVersionedReferences(resource);
    return versionedRefs.map(versionInfo => 
      this.validateVersionedReference(versionInfo.reference)
    );
  }

  compareVersions(version1: string, version2: string): number {
    return compareReferenceVersions(version1, version2);
  }

  getLatestVersion(references: string[]): VersionedReferenceInfo | null {
    return getLatestVersion(references);
  }

  isLatestVersion(reference: string, allReferences: string[]): boolean {
    const versionInfo = this.parseVersionedReference(reference);
    if (!versionInfo.isVersioned || !versionInfo.versionId) {
      return false;
    }

    const latest = this.getLatestVersion(allReferences);
    if (!latest || !latest.versionId) {
      return false;
    }

    return versionInfo.versionId === latest.versionId;
  }

  toVersionedReference(reference: string, versionId: string): string {
    return toVersionedReference(reference, versionId);
  }

  stripVersion(reference: string): string {
    return stripReferenceVersion(reference);
  }

  validateBundleVersionIntegrity(bundle: unknown): {
    isValid: boolean;
    issues: VersionIntegrityCheckResult[];
    consistencyCheck: VersionConsistencyCheckResult;
  } {
    const issues: VersionIntegrityCheckResult[] = [];
    const allReferences: string[] = [];

    extractBundleEntries(bundle).forEach((entry) => {
      if (entry.resource) {
        const versionedRefs = this.extractVersionedReferences(entry.resource);
        versionedRefs.forEach(versionInfo => {
          allReferences.push(versionInfo.reference);
          const validationResult = this.validateVersionedReference(versionInfo.reference);
          if (!validationResult.isValid) {
            issues.push(validationResult);
          }
        });
      }
    });

    const consistencyCheck = this.checkVersionConsistency(allReferences);

    return {
      isValid: issues.length === 0 && consistencyCheck.isConsistent,
      issues,
      consistencyCheck,
    };
  }
}

export function getVersionSpecificReferenceValidator(): VersionSpecificReferenceValidator {
  return new VersionSpecificReferenceValidator();
}

export function resetVersionSpecificReferenceValidator(): void {
  // Compatibility no-op: validator instances are caller-owned.
}

export interface ReferenceTypeConstraint {
  targetTypes: string[];
  targetProfiles?: string[];
  requireType?: boolean;
  fieldPath: string;
  required?: boolean;
}

export const REFERENCE_TYPE_CONSTRAINTS: Record<string, Record<string, ReferenceTypeConstraint>> = {
  Patient: {
    generalPractitioner: {
      fieldPath: 'generalPractitioner',
      targetTypes: ['Practitioner', 'PractitionerRole', 'Organization'],
      required: false,
    },
    managingOrganization: {
      fieldPath: 'managingOrganization',
      targetTypes: ['Organization'],
      required: false,
    },
    'link.other': {
      fieldPath: 'link.other',
      targetTypes: ['Patient', 'RelatedPerson'],
      required: false,
    },
  },
  Observation: {
    subject: {
      fieldPath: 'subject',
      targetTypes: ['Patient', 'Group', 'Device', 'Location'],
      required: false,
    },
    encounter: { fieldPath: 'encounter', targetTypes: ['Encounter'], required: false },
    performer: {
      fieldPath: 'performer',
      targetTypes: ['Practitioner', 'PractitionerRole', 'Organization', 'CareTeam', 'Patient', 'RelatedPerson'],
      required: false,
    },
    specimen: { fieldPath: 'specimen', targetTypes: ['Specimen'], required: false },
    device: { fieldPath: 'device', targetTypes: ['Device', 'DeviceMetric'], required: false },
    hasMember: {
      fieldPath: 'hasMember',
      targetTypes: ['Observation', 'QuestionnaireResponse', 'MolecularSequence'],
      required: false,
    },
    derivedFrom: {
      fieldPath: 'derivedFrom',
      targetTypes: ['DocumentReference', 'ImagingStudy', 'Media', 'QuestionnaireResponse', 'Observation', 'MolecularSequence'],
      required: false,
    },
    focus: { fieldPath: 'focus', targetTypes: ['Resource'], required: false },
  },
  Condition: {
    subject: { fieldPath: 'subject', targetTypes: ['Patient', 'Group'], required: true },
    encounter: { fieldPath: 'encounter', targetTypes: ['Encounter'], required: false },
    recorder: {
      fieldPath: 'recorder',
      targetTypes: ['Practitioner', 'PractitionerRole', 'Patient', 'RelatedPerson'],
      required: false,
    },
    asserter: {
      fieldPath: 'asserter',
      targetTypes: ['Practitioner', 'PractitionerRole', 'Patient', 'RelatedPerson'],
      required: false,
    },
    'stage.assessment': {
      fieldPath: 'stage.assessment',
      targetTypes: ['ClinicalImpression', 'DiagnosticReport', 'Observation'],
      required: false,
    },
    'evidence.detail': { fieldPath: 'evidence.detail', targetTypes: ['Resource'], required: false },
  },
  Encounter: {
    subject: { fieldPath: 'subject', targetTypes: ['Patient', 'Group'], required: false },
    episodeOfCare: { fieldPath: 'episodeOfCare', targetTypes: ['EpisodeOfCare'], required: false },
    basedOn: { fieldPath: 'basedOn', targetTypes: ['ServiceRequest'], required: false },
    'participant.individual': {
      fieldPath: 'participant.individual',
      targetTypes: ['Practitioner', 'PractitionerRole', 'RelatedPerson'],
      required: false,
    },
    appointment: { fieldPath: 'appointment', targetTypes: ['Appointment'], required: false },
    reasonReference: {
      fieldPath: 'reasonReference',
      targetTypes: ['Condition', 'Procedure', 'Observation', 'ImmunizationRecommendation'],
      required: false,
    },
    account: { fieldPath: 'account', targetTypes: ['Account'], required: false },
    serviceProvider: { fieldPath: 'serviceProvider', targetTypes: ['Organization'], required: false },
    partOf: { fieldPath: 'partOf', targetTypes: ['Encounter'], required: false },
  },
  DiagnosticReport: {
    subject: {
      fieldPath: 'subject',
      targetTypes: ['Patient', 'Group', 'Device', 'Location'],
      required: false,
    },
    encounter: { fieldPath: 'encounter', targetTypes: ['Encounter'], required: false },
    performer: {
      fieldPath: 'performer',
      targetTypes: ['Practitioner', 'PractitionerRole', 'Organization', 'CareTeam'],
      required: false,
    },
    resultsInterpreter: {
      fieldPath: 'resultsInterpreter',
      targetTypes: ['Practitioner', 'PractitionerRole', 'Organization', 'CareTeam'],
      required: false,
    },
    specimen: { fieldPath: 'specimen', targetTypes: ['Specimen'], required: false },
    result: { fieldPath: 'result', targetTypes: ['Observation'], required: false },
    imagingStudy: { fieldPath: 'imagingStudy', targetTypes: ['ImagingStudy'], required: false },
    'media.link': { fieldPath: 'media.link', targetTypes: ['Media'], required: false },
  },
};

export interface ReferenceTypeValidationResult {
  isValid: boolean;
  message: string;
  severity: 'error' | 'warning' | 'info';
  code?: string;
  expectedTypes?: string[];
  actualType?: string | null;
  parseResult?: ReferenceParseResult;
}

const UNSAFE_CONSTRAINT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isSafeConstraintKey(key: string): boolean {
  return key.length > 0 && !UNSAFE_CONSTRAINT_KEYS.has(key);
}

function getOwnConstraintMap(constraints: Record<string, Record<string, ReferenceTypeConstraint>>, resourceType: string): Record<string, ReferenceTypeConstraint> | undefined {
  if (!isSafeConstraintKey(resourceType)) return undefined;
  return Object.prototype.hasOwnProperty.call(constraints, resourceType) ? constraints[resourceType] : undefined;
}

export class ReferenceTypeConstraintValidator {
  private constraints: Record<string, Record<string, ReferenceTypeConstraint>>;

  constructor(customConstraints?: Record<string, Record<string, ReferenceTypeConstraint>>) {
    this.constraints = customConstraints || REFERENCE_TYPE_CONSTRAINTS;
  }

  validateReferenceType(
    reference: string,
    resourceType: string,
    fieldPath: string
  ): ReferenceTypeValidationResult {
    const resourceConstraints = getOwnConstraintMap(this.constraints, resourceType);
    if (!resourceConstraints) {
      return {
        isValid: true,
        message: `No type constraints defined for ${resourceType}`,
        severity: 'info',
      };
    }

    const fieldConstraints = isSafeConstraintKey(fieldPath)
      && Object.prototype.hasOwnProperty.call(resourceConstraints, fieldPath)
      ? resourceConstraints[fieldPath]
      : undefined;
    if (!fieldConstraints) {
      return {
        isValid: true,
        message: `No type constraints defined for ${resourceType}.${fieldPath}`,
        severity: 'info',
      };
    }

    const parseResult = parseReference(reference);
    
    if (!parseResult.isValid) {
      return {
        isValid: false,
        message: `Invalid reference format: ${reference}`,
        severity: 'error',
        code: 'invalid-reference-format',
        parseResult,
      };
    }

    if (parseResult.referenceType === 'contained') {
      return {
        isValid: true,
        message: 'Contained reference - type validation requires resource resolution',
        severity: 'info',
        code: 'contained-reference-type-unknown',
        parseResult,
      };
    }

    const actualType = parseResult.resourceType;
    if (!actualType) {
      if (parseResult.referenceType === 'absolute') {
        return {
          isValid: true,
          message: `Absolute reference target type cannot be inferred for ${resourceType}.${fieldPath}`,
          severity: 'info',
          code: 'absolute-reference-type-unknown',
          parseResult,
        };
      }

      return {
        isValid: false,
        message: `Could not extract resource type from reference: ${reference}`,
        severity: 'warning',
        code: 'unknown-reference-type',
        parseResult,
      };
    }

    const isTypeAllowed = fieldConstraints.targetTypes.includes(actualType) ||
                          fieldConstraints.targetTypes.includes('Resource');

    if (!isTypeAllowed) {
      return {
        isValid: false,
        message: `Reference type '${actualType}' not allowed for ${resourceType}.${fieldPath}. Expected: ${fieldConstraints.targetTypes.join(', ')}`,
        severity: 'error',
        code: 'reference-type-mismatch',
        expectedTypes: fieldConstraints.targetTypes,
        actualType,
        parseResult,
      };
    }

    return {
      isValid: true,
      message: `Reference type '${actualType}' is valid for ${resourceType}.${fieldPath}`,
      severity: 'info',
      expectedTypes: fieldConstraints.targetTypes,
      actualType,
      parseResult,
    };
  }

  validateReferenceObject(
    referenceObject: { reference: string; type?: string; display?: string },
    resourceType: string,
    fieldPath: string
  ): ReferenceTypeValidationResult {
    const { reference, type: declaredType } = referenceObject;

    const referenceValidation = this.validateReferenceType(reference, resourceType, fieldPath);
    
    if (!referenceValidation.isValid) {
      return referenceValidation;
    }

    if (declaredType && referenceValidation.actualType) {
      if (declaredType !== referenceValidation.actualType) {
        return {
          isValid: false,
          message: `Reference.type '${declaredType}' does not match extracted type '${referenceValidation.actualType}' from reference '${reference}'`,
          severity: 'error',
          code: 'reference-type-mismatch',
          expectedTypes: [declaredType],
          actualType: referenceValidation.actualType,
          parseResult: referenceValidation.parseResult,
        };
      }
    }

    return referenceValidation;
  }

  getConstraintsForField(resourceType: string, fieldPath: string): ReferenceTypeConstraint | null {
    if (!isSafeConstraintKey(fieldPath)) return null;
    const resourceConstraints = getOwnConstraintMap(this.constraints, resourceType);
    return resourceConstraints && Object.prototype.hasOwnProperty.call(resourceConstraints, fieldPath)
      ? resourceConstraints[fieldPath]
      : null;
  }

  hasConstraints(resourceType: string, fieldPath: string): boolean {
    return this.getConstraintsForField(resourceType, fieldPath) !== null;
  }

  getConstrainedFields(resourceType: string): string[] {
    const resourceConstraints = getOwnConstraintMap(this.constraints, resourceType);
    return resourceConstraints ? Object.keys(resourceConstraints) : [];
  }

  setConstraints(resourceType: string, fieldPath: string, constraints: ReferenceTypeConstraint): void {
    if (!isSafeConstraintKey(resourceType) || !isSafeConstraintKey(fieldPath)) {
      throw new TypeError('Constraint keys must not modify object prototypes');
    }
    if (!Object.prototype.hasOwnProperty.call(this.constraints, resourceType)) {
      this.constraints[resourceType] = {};
    }
    this.constraints[resourceType][fieldPath] = constraints;
  }

  validateMultipleReferences(
    references: Array<{ reference: string; fieldPath: string }>,
    resourceType: string
  ): ReferenceTypeValidationResult[] {
    return references.map(({ reference, fieldPath }) =>
      this.validateReferenceType(reference, resourceType, fieldPath)
    );
  }
}

export function getReferenceTypeConstraintValidator(): ReferenceTypeConstraintValidator {
  return new ReferenceTypeConstraintValidator();
}

export function resetReferenceTypeConstraintValidator(): void {
  // Retained as a compatibility no-op now that validators are request-local.
}

export interface ReferenceValidatorDependencies {
  batchedChecker: BatchedReferenceChecker;
  bundleResolver: BundleReferenceResolver;
  canonicalValidator: CanonicalReferenceValidator;
  circularDetector: CircularReferenceDetector;
  constraintValidator: ReferenceTypeConstraintValidator;
  containedResolver: ContainedReferenceResolver;
  recursiveValidator: RecursiveReferenceValidator;
  versionValidator: VersionSpecificReferenceValidator;
}

export function createReferenceValidatorDependencies(
  overrides: Partial<ReferenceValidatorDependencies> = {},
): ReferenceValidatorDependencies {
  return {
    batchedChecker: overrides.batchedChecker ?? new BatchedReferenceChecker(),
    bundleResolver: overrides.bundleResolver ?? new BundleReferenceResolver(),
    canonicalValidator: overrides.canonicalValidator ?? new CanonicalReferenceValidator(),
    circularDetector: overrides.circularDetector ?? new CircularReferenceDetector(10),
    constraintValidator: overrides.constraintValidator ?? new ReferenceTypeConstraintValidator(),
    containedResolver: overrides.containedResolver ?? new ContainedReferenceResolver(),
    recursiveValidator: overrides.recursiveValidator ?? new RecursiveReferenceValidator(),
    versionValidator: overrides.versionValidator ?? new VersionSpecificReferenceValidator(),
  };
}

// ============================================================================
// Utility Functions
// ============================================================================

/**
 * Get field value from resource using dot notation path
 */
export function getFieldValue(resource: unknown, fieldPath: string): unknown {
  const parts = fieldPath.split('.');
  let value: unknown = resource;
  
  for (const part of parts) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const record = value as Record<string, unknown>;
    value = record[part];
  }
  
  return value;
}

/**
 * Parse error location from field path
 */
export function parseErrorLocation(fieldPath: string): { line: string; column: number } {
  const parts = fieldPath.split('.');
  return {
    line: parts.join('.'),
    column: 0
  };
}

/**
 * Create validation issue for reference validation
 */
export function createReferenceValidationIssue(params: {
  code: string;
  severity: 'error' | 'warning' | 'info';
  message: string;
  humanReadable: string;
  path?: string;
  details?: Record<string, unknown>;
  resourceType?: string;
  schemaVersion?: string;
  definitionProfile?: ValidationIssue['definitionProfile'];
}): ValidationIssue {
  const issue = createValidationIssue({
    code: params.code,
    path: params.path ?? '',
    resourceType: params.resourceType ?? 'Unknown',
    severityOverride: params.severity,
    aspectOverride: 'reference',
    customMessage: params.message,
    details: params.details,
  });
  return {
    ...issue,
    humanReadable: params.humanReadable,
    validationMethod: 'reference-validation',
    schemaVersion: params.schemaVersion ?? 'R4',
    ...(params.definitionProfile ? { definitionProfile: params.definitionProfile } : {}),
  };
}

/**
 * Check if a reference is required based on field definition
 */
export function isRequiredReferenceField(
  fieldPath: string,
  referenceFieldDefinitions: Array<{path: string, required?: boolean}>
): boolean {
  const definition = referenceFieldDefinitions.find(def => 
    fieldPath.includes(def.path)
  );
  return definition?.required || false;
}

/**
 * Get target resource types for a reference field
 */
export function getTargetResourceTypes(
  fieldPath: string,
  referenceFieldDefinitions: Array<{path: string, targetTypes?: string[]}>
): string[] | undefined {
  const definition = referenceFieldDefinitions.find(def => 
    fieldPath.includes(def.path)
  );
  return definition?.targetTypes;
}

interface ExtractedReference {
  path: string;
  reference: string;
}

export function buildReferencePathsByValue(
  extractedRefs: ExtractedReference[],
): Map<string, string[]> {
  const referencePathsByValue = new Map<string, string[]>();
  for (const { path, reference } of extractedRefs) {
    const paths = referencePathsByValue.get(reference) ?? [];
    paths.push(path);
    referencePathsByValue.set(reference, paths);
  }
  return referencePathsByValue;
}

export function getReferenceFieldName(path: string): string {
  const pathParts = path.split('.');
  return pathParts.length > 1
    ? pathParts[pathParts.length - 1].replace(/\[\d+\]$/, '')
    : path;
}

export function buildRecursiveReferenceIssues(
  recursiveResult: RecursiveValidationResult,
  timeoutMs: number | undefined,
  resourceType: string,
  referencePathsByValue: Map<string, string[]>,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];

  for (const { chain, relationship, sourcePath } of recursiveResult.hierarchicalCircularReferences ?? []) {
    const referencePath = sourcePath
      ? `${resourceType}.${sourcePath}`
      : chain.flatMap(reference => referencePathsByValue.get(reference) ?? [])[0] ?? resourceType;
    issues.push(createReferenceValidationIssue({
      code: 'reference-circular',
      severity: 'warning',
      message: `Reference cycle violates the strict hierarchy ${relationship}: ${chain.join(' → ')}`,
      humanReadable: `The strict hierarchy ${relationship} returns to the same resource: ${chain.join(' → ')}`,
      path: referencePath,
      details: { chain, relationship, referencePath, resourceType },
      resourceType,
    }));
  }

  for (const ref of recursiveResult.unresolvedReferences) {
    const referencePath = referencePathsByValue.get(ref)?.[0] ?? '';
    issues.push(createReferenceValidationIssue({
      code: 'reference-unresolved',
      severity: 'info',
      message: `Referenced resource could not be resolved: ${ref}`,
      humanReadable: `Could not resolve reference: ${ref}`,
      path: referencePath || resourceType,
      details: { reference: ref, referencePath, resourceType },
      resourceType,
    }));
  }

  if (recursiveResult.timedOut) {
    issues.push(createReferenceValidationIssue({
      code: 'reference-recursive-timeout',
      severity: 'warning',
      message: `Recursive reference validation timed out after ${recursiveResult.validationTimeMs}ms`,
      humanReadable: `Recursive validation timed out (limit: ${timeoutMs}ms)`,
      path: '',
      details: { timeoutMs, resourceType },
      resourceType,
    }));
  }

  return issues;
}
