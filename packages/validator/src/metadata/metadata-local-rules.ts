import { computeValidationIssueId, type ValidationIssue } from '@records-fhir/validation-types';
import { isValid, parseISO } from 'date-fns';
import { logger } from '../logger.js';
import { getMetadataEngine, getStringField, isObjectRecord, ProfileValidator, SecurityValidator, TagValidator, type FhirObject } from './profile-validators.js';
import { LastUpdatedValidator } from './validators/last-updated-validator.js';
import { VersionIdValidator } from './validators/version-id-validator.js';
import { SourceValidator } from './validators/source-validator.js';
import { validateReferenceFormat } from '../reference/reference-contained-validation.js';
import { validationFailureMetadata } from '../utils/sensitive-logging-metadata.js';

export interface MetadataIssueInput {
  code: string;
  severity: 'error' | 'warning' | 'info';
  message: string;
  path: string;
  humanReadable: string;
  resourceType: string;
  validationMethod: string;
  schemaVersion?: 'R4' | 'R5' | 'R6';
  details?: Record<string, unknown>;
}

export function createMetadataIssue(input: MetadataIssueInput): ValidationIssue {
  const details = {
    fieldPath: input.path,
    resourceType: input.resourceType,
    validationType: input.validationMethod,
    ...input.details,
  };
  return {
    id: computeValidationIssueId({
      aspect: 'metadata',
      severity: input.severity,
      code: input.code,
      message: input.message,
      path: input.path,
      resourceType: input.resourceType,
      details,
    }),
    aspect: 'metadata',
    severity: input.severity,
    code: input.code,
    message: input.message,
    path: input.path,
    humanReadable: input.humanReadable,
    details,
    validationMethod: input.validationMethod,
    timestamp: new Date().toISOString(),
    resourceType: input.resourceType,
    schemaVersion: input.schemaVersion ?? 'R4',
  };
}

export interface ProvenanceResource {
  resourceType: 'Provenance';
  id?: unknown;
  target?: unknown;
  recorded?: unknown;
  agent?: unknown;
  occurredDateTime?: unknown;
  occurredPeriod?: unknown;
}

export function isProvenance(resource: unknown): resource is ProvenanceResource {
  return typeof resource === 'object'
    && resource !== null
    && (resource as { resourceType?: unknown }).resourceType === 'Provenance';
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

interface ProvenanceIssueInput {
  resource: ProvenanceResource;
  severity: 'error' | 'warning' | 'info';
  code: string;
  path: string;
  message: string;
  humanReadable?: string;
}

export function createProvenanceIssue({
  resource,
  severity,
  code,
  path,
  message,
  humanReadable,
}: ProvenanceIssueInput): ValidationIssue {
  const resourceId = typeof resource.id === 'string' && resource.id.length > 0
    ? resource.id
    : undefined;
  return createMetadataIssue({
    severity,
    code,
    message,
    path,
    humanReadable: humanReadable ?? message,
    resourceType: 'Provenance',
    validationMethod: 'provenance-chain-check',
    details: resourceId ? { resourceId } : {},
    schemaVersion: 'R4',
  });
}

const FHIR_INSTANT_RE =
  /^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:([0-5][0-9]|60)(?:\.[0-9]+)?(?:Z|[+-](?:(?:0[0-9]|1[0-3]):[0-5][0-9]|14:00))$/;

export function validateProvenanceRecorded(
  resource: ProvenanceResource,
  issues: ValidationIssue[],
): void {
  if (resource.recorded === undefined || resource.recorded === null || resource.recorded === '') {
    issues.push(createProvenanceIssue({
      resource,
      severity: 'error',
      code: 'provenance-missing-recorded',
      path: 'Provenance.recorded',
      message: 'Provenance.recorded is required.',
      humanReadable: 'Provenance records must capture when the authoring activity was recorded.',
    }));
    return;
  }
  if (parseFhirInstant(resource.recorded) === undefined) {
    issues.push(createProvenanceIssue({
      resource,
      severity: 'error',
      code: 'provenance-invalid-recorded',
      path: 'Provenance.recorded',
      message: 'Provenance.recorded is not a valid FHIR instant.',
      humanReadable: 'Use an ISO 8601 instant with timezone, e.g. 2026-04-08T10:15:30Z',
    }));
  }
}

export function validateProvenanceOccurredOrder(
  resource: ProvenanceResource,
  issues: ValidationIssue[],
): void {
  const recordedTimestamp = parseFhirInstant(resource.recorded);
  if (recordedTimestamp === undefined) return;
  const eventTimestamp = getOccurredTimestamp(resource);
  if (eventTimestamp === undefined || eventTimestamp <= recordedTimestamp) return;
  issues.push(createProvenanceIssue({
    resource,
    severity: 'warning',
    code: 'provenance-recorded-before-event',
    path: 'Provenance.recorded',
    message: 'Provenance.recorded precedes the occurred date/time of the described activity.',
    humanReadable: 'The recording timestamp should be at or after the described event.',
  }));
}

function getOccurredTimestamp(resource: ProvenanceResource): number | undefined {
  if (typeof resource.occurredDateTime === 'string') {
    return parseDateTime(resource.occurredDateTime);
  }
  const period = asRecord(resource.occurredPeriod);
  if (!period) return undefined;
  if (typeof period.end === 'string') return parseDateTime(period.end);
  return typeof period.start === 'string' ? parseDateTime(period.start) : undefined;
}

function parseFhirInstant(value: unknown): number | undefined {
  if (typeof value !== 'string' || !FHIR_INSTANT_RE.test(value)) return undefined;
  return parseDateTime(value);
}

function parseDateTime(value: string): number | undefined {
  const hasLeapSecond = /T\d{2}:\d{2}:60(?:\.|Z|[+-])/.test(value);
  const normalized = hasLeapSecond ? value.replace(/:60(?=\.|Z|[+-])/, ':59') : value;
  const parsed = parseISO(normalized);
  if (!isValid(parsed)) return undefined;
  return parsed.getTime() + (hasLeapSecond ? 1_000 : 0);
}

export function validateProvenanceTargets(
  resource: ProvenanceResource,
  issues: ValidationIssue[],
): void {
  const targets = resource.target;
  if (!Array.isArray(targets) || targets.length === 0) {
    issues.push(createProvenanceIssue({
      resource,
      severity: 'error',
      code: 'provenance-missing-target',
      path: 'Provenance.target',
      message: 'Provenance.target is required and must reference at least one resource.',
      humanReadable: 'Every Provenance resource must point to the resource(s) it describes.',
    }));
    return;
  }

  targets.forEach((target, index) => {
    const path = `Provenance.target[${index}]`;
    const targetRecord = asRecord(target);
    if (!targetRecord) {
      issues.push(createProvenanceIssue({
        resource,
        severity: 'error',
        code: 'provenance-target-invalid',
        path,
        message: `Provenance.target[${index}] must be an object with a reference.`,
      }));
      return;
    }

    const reference = typeof targetRecord.reference === 'string'
      ? targetRecord.reference.trim()
      : '';
    if (!reference) {
      if (!isMeaningfulIdentifier(targetRecord.identifier)) {
        issues.push(createProvenanceIssue({
          resource,
          severity: 'error',
          code: 'provenance-target-missing-reference',
          path: `${path}.reference`,
          message: `Provenance.target[${index}] must have a reference or identifier.`,
        }));
      }
      return;
    }

    if (!isWellFormedReference(reference, `${path}.reference`)) {
      issues.push(createProvenanceIssue({
        resource,
        severity: 'error',
        code: 'provenance-target-malformed-reference',
        path: `${path}.reference`,
        message: `Provenance.target[${index}].reference "${reference}" is not a well-formed FHIR reference.`,
        humanReadable: 'References must be of the form ResourceType/id, an absolute URL, or a urn:uuid: placeholder.',
      }));
    }
  });
}

export function validateProvenanceAgents(
  resource: ProvenanceResource,
  issues: ValidationIssue[],
): void {
  const agents = resource.agent;
  if (!Array.isArray(agents) || agents.length === 0) {
    issues.push(createProvenanceIssue({
      resource,
      severity: 'error',
      code: 'provenance-missing-agent',
      path: 'Provenance.agent',
      message: 'Provenance.agent requires at least one entry.',
      humanReadable: 'Every Provenance resource must record who performed the activity.',
    }));
    return;
  }

  agents.forEach((agent, index) => {
    const path = `Provenance.agent[${index}]`;
    const who = asRecord(asRecord(agent)?.who);
    const reference = typeof who?.reference === 'string' && who.reference.trim()
      ? who.reference.trim()
      : undefined;
    if (!who || (!reference && !isMeaningfulIdentifier(who.identifier))) {
      issues.push(createProvenanceIssue({
        resource,
        severity: 'warning',
        code: 'provenance-agent-missing-who',
        path: `${path}.who`,
        message: `Provenance.agent[${index}].who should have a reference or identifier.`,
        humanReadable: 'Agents should identify a specific actor (via reference or identifier) rather than a free-text display.',
      }));
      return;
    }
    if (reference && !isWellFormedReference(reference, `${path}.who.reference`)) {
      issues.push(createProvenanceIssue({
        resource,
        severity: 'error',
        code: 'provenance-agent-malformed-reference',
        path: `${path}.who.reference`,
        message: `Provenance.agent[${index}].who.reference "${reference}" is not a well-formed FHIR reference.`,
      }));
    }
  });
}

function isMeaningfulIdentifier(value: unknown): boolean {
  const identifier = asRecord(value);
  return identifier !== null && Object.keys(identifier).length > 0;
}

function isWellFormedReference(reference: string, path: string): boolean {
  const result = validateReferenceFormat(reference, { path, resourceType: 'Provenance' });
  return result.isValid && (result.referenceType !== 'relative' || Boolean(result.resourceType));
}

/** Returns no issues for resources other than Provenance. */
export function validateProvenanceChain(resource: unknown): ValidationIssue[] {
  if (!isProvenance(resource)) return [];
  const issues: ValidationIssue[] = [];
  validateProvenanceTargets(resource, issues);
  validateProvenanceRecorded(resource, issues);
  validateProvenanceAgents(resource, issues);
  validateProvenanceOccurredOrder(resource, issues);
  return issues;
}

/**
 * Metadata Validation Types and Constants
 * 
 * Shared types and configuration for metadata validation.
 */

/**
 * Required metadata rules by resource type
 */
export interface MetadataRequirement {
  field: 'versionId' | 'lastUpdated' | 'profile' | 'security' | 'tag' | 'source';
  severity: 'error' | 'warning' | 'info';
  reason: string;
}

/**
 * Metadata requirements per resource type
 * 
 * Defines metadata fields that can be generically expected from server-managed
 * resources. Security labels are intentionally not required here: they are
 * policy/profile-specific, and absent labels should not be reported by the
 * universal validator unless a concrete policy says so.
 */
export const RESOURCE_METADATA_REQUIREMENTS: Record<string, MetadataRequirement[]> = {
  // Clinical resources that should track provenance
  // Note: All demoted to 'info' because HAPI doesn't validate metadata completeness
  'Patient': [
    { field: 'lastUpdated', severity: 'info', reason: 'Patient resources should track last modification time' },
    { field: 'versionId', severity: 'info', reason: 'Version tracking recommended for audit purposes' },
  ],
  'Observation': [
    { field: 'lastUpdated', severity: 'info', reason: 'Observation resources should track last modification time' },
  ],
  'Condition': [
    { field: 'lastUpdated', severity: 'info', reason: 'Condition resources should track last modification time' },
    { field: 'versionId', severity: 'info', reason: 'Version tracking recommended for clinical accuracy' },
  ],
  'MedicationRequest': [
    { field: 'lastUpdated', severity: 'info', reason: 'Medication orders should track last modification time' },
    { field: 'versionId', severity: 'info', reason: 'Version tracking important for medication safety' },
  ],
  'AllergyIntolerance': [
    { field: 'lastUpdated', severity: 'info', reason: 'Allergy records should track last modification time' },
    { field: 'versionId', severity: 'info', reason: 'Version tracking critical for patient safety' },
  ],
  'Immunization': [
    { field: 'lastUpdated', severity: 'info', reason: 'Immunization records should track last modification time' },
    { field: 'versionId', severity: 'info', reason: 'Version tracking recommended for immunization history' },
  ],
  'Procedure': [
    { field: 'lastUpdated', severity: 'info', reason: 'Procedure records should track last modification time' },
    { field: 'versionId', severity: 'info', reason: 'Version tracking recommended for audit purposes' },
  ],
  'DiagnosticReport': [
    { field: 'lastUpdated', severity: 'info', reason: 'Diagnostic reports should track last modification time' },
    { field: 'versionId', severity: 'info', reason: 'Version tracking recommended for report history' },
  ],

  // Infrastructure resources
  'Bundle': [
    { field: 'lastUpdated', severity: 'info', reason: 'Bundle modification time helps track freshness' },
  ],
  'Provenance': [
    { field: 'lastUpdated', severity: 'info', reason: 'Provenance resources should track when they were created' },
  ],
  'AuditEvent': [
    { field: 'lastUpdated', severity: 'info', reason: 'Audit events must track creation time' },
  ],
  'Consent': [
    { field: 'lastUpdated', severity: 'info', reason: 'Consent records must track last modification time' },
    { field: 'versionId', severity: 'info', reason: 'Version tracking critical for legal compliance' },
  ],

  // Financial resources
  'Claim': [
    { field: 'lastUpdated', severity: 'info', reason: 'Claims should track last modification time' },
    { field: 'versionId', severity: 'info', reason: 'Version tracking important for billing accuracy' },
  ],
  'Coverage': [
    { field: 'lastUpdated', severity: 'info', reason: 'Coverage records should track last modification time' },
    { field: 'versionId', severity: 'info', reason: 'Version tracking recommended for coverage changes' },
  ],
};

/**
 * Known FHIR security label systems and their common codes
 */
export const KNOWN_SECURITY_SYSTEMS: Record<string, { name: string; commonCodes: string[] }> = {
  'http://terminology.hl7.org/CodeSystem/v3-Confidentiality': {
    name: 'Confidentiality',
    commonCodes: ['U', 'L', 'M', 'N', 'R', 'V'],
  },
  'http://terminology.hl7.org/CodeSystem/v3-ActCode': {
    name: 'ActCode',
    commonCodes: ['ETHUD', 'GDIS', 'HIV', 'PSY', 'SCA', 'SDV', 'SEX', 'STD', 'TBOO'],
  },
  'http://terminology.hl7.org/CodeSystem/v3-ObservationValue': {
    name: 'ObservationValue',
    commonCodes: ['ABSTRED', 'AGGRED', 'ANONYED', 'MAPPED', 'MASKED', 'PSEUDED', 'REDACTED', 'SUBSETTED', 'SYNTAC', 'TRSLT'],
  },
};

/**
 * Common FHIR resource types for profile URL extraction
 * Sorted by length descending to match longer types first
 */
export const COMMON_RESOURCE_TYPES = [
  'MedicationRequest', 'AllergyIntolerance', 'DiagnosticReport', 'DocumentReference',
  'Observation', 'Condition', 'Procedure', 'Medication', 'Encounter',
  'Organization', 'Practitioner', 'Immunization', 'CarePlan',
  'Bundle', 'Composition', 'Provenance', 'Patient',
];

/**
 * Validate required metadata based on resource type
 */
export function validateRequiredMetadata(resource: unknown, resourceType: string): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const meta = isObjectRecord(resource) && isObjectRecord(resource.meta)
    ? resource.meta
    : null;

  // Get requirements for this resource type
  const requirements = RESOURCE_METADATA_REQUIREMENTS[resourceType];
  
  if (!requirements || requirements.length === 0) {
    // No specific requirements for this resource type
    return issues;
  }

  // Check each requirement
  for (const requirement of requirements) {
    const { field, severity, reason } = requirement;
    
    // Check if the required metadata field is present
    let isPresent = false;
    
    switch (field) {
      case 'versionId':
        isPresent = !!(meta && 'versionId' in meta && meta.versionId);
        break;
      case 'lastUpdated':
        isPresent = !!meta?.lastUpdated;
        break;
      case 'profile':
        isPresent = !!(meta?.profile && Array.isArray(meta.profile) && meta.profile.length > 0);
        break;
      case 'security':
        isPresent = !!(meta?.security && Array.isArray(meta.security) && meta.security.length > 0);
        break;
      case 'tag':
        isPresent = !!(meta?.tag && Array.isArray(meta.tag) && meta.tag.length > 0);
        break;
      case 'source':
        isPresent = !!meta?.source;
        break;
    }

    if (!isPresent) {
      issues.push(createMetadataIssue({
        code: `required-metadata-missing-${field}`,
        severity,
        message: `${resourceType} resource is missing recommended metadata field: meta.${field}`,
        path: `meta.${field}`,
        humanReadable: reason,
        resourceType,
        validationMethod: 'required-metadata-check',
        details: {
          requiredField: field,
          severity,
          reason,
        },
      }));
    }
  }

  return issues;
}

/**
 * Field Validators for Metadata
 * 
 * Specialized validators for individual meta fields:
 * - lastUpdated (timestamp validation)
 * - versionId (format and consistency)
 * - source (URI validation)
 * 
 * These validators check format, consistency, and best practices
 * for metadata fields.
 * 
 * This file now acts as a barrel file, re-exporting validators from
 * the validators/ subdirectory to comply with global.mdc guidelines.
 */

export { LastUpdatedValidator } from './validators/last-updated-validator.js';
export { VersionIdValidator } from './validators/version-id-validator.js';
export { SourceValidator } from './validators/source-validator.js';

/** Applies format and consistency rules for fields within a resource's meta object. */
export class MetadataFieldRuleSet {
  private readonly lastUpdatedValidator = new LastUpdatedValidator();
  private readonly versionIdValidator = new VersionIdValidator();
  private readonly sourceValidator = new SourceValidator();
  private readonly profileValidator = new ProfileValidator();
  private readonly securityValidator = new SecurityValidator();
  private readonly tagValidator = new TagValidator();

  validate(
    resource: FhirObject,
    meta: Record<string, unknown>,
    resourceType: string,
    profileUrl?: string,
  ): ValidationIssue[] {
    const issues: ValidationIssue[] = [];

    if (meta.lastUpdated) {
      issues.push(...this.lastUpdatedValidator.validate(
        meta.lastUpdated,
        resourceType,
        profileUrl,
      ));
    }

    if (meta.versionId !== undefined && meta.versionId !== null) {
      issues.push(...this.versionIdValidator.validateFormat(
        meta.versionId,
        resourceType,
        profileUrl,
      ));
      issues.push(...this.versionIdValidator.validateConsistency(
        resource,
        resourceType,
        profileUrl,
      ));
    }

    if (meta.profile !== undefined && meta.profile !== null) {
      issues.push(...this.profileValidator.validateUrls(meta.profile, resourceType, meta._profile));
    }

    if (meta.security !== undefined && meta.security !== null) {
      issues.push(...this.securityValidator.validate(meta.security, resourceType));
    }

    if (meta.tag !== undefined && meta.tag !== null) {
      issues.push(...this.tagValidator.validate(meta.tag, resourceType));
    }

    if (meta.source !== undefined && meta.source !== null) {
      issues.push(...this.sourceValidator.validate(meta.source, resourceType));
    }

    return issues;
  }
}

export interface MetaFieldValidationOptions {
  missingSeverity: 'warning' | 'info';
  schemaVersion?: 'R4' | 'R5' | 'R6';
}

export function validateMetaField(
  resource: unknown,
  resourceType: string,
  options: MetaFieldValidationOptions,
): ValidationIssue[] {
  const record = isObjectRecord(resource) ? resource : null;
  const meta = record?.meta;
  if (meta === undefined || meta === null) {
    return [createMetadataIssue({
      code: 'missing-meta',
      severity: options.missingSeverity,
      message: 'Resource should have a meta field',
      path: 'meta',
      humanReadable: 'The resource should include metadata information',
      resourceType,
      validationMethod: 'metadata-field-validation',
      schemaVersion: options.schemaVersion,
    })];
  }

  if (!isObjectRecord(meta)) {
    return [createMetadataIssue({
      code: 'invalid-meta-type',
      severity: 'error',
      message: 'Meta field must be an object',
      path: 'meta',
      humanReadable: 'The meta field must be an object containing metadata information',
      resourceType,
      validationMethod: 'metadata-field-validation',
      schemaVersion: options.schemaVersion,
      details: {
        actualValue: meta,
        expectedType: 'object',
      },
    })];
  }
  return [];
}

type FhirVersion = 'R4' | 'R5' | 'R6';

/** Runs the local metadata rules after external-engine and coordinator resolution. */
export class LocalMetadataRulePipeline {
  private readonly fieldRules = new MetadataFieldRuleSet();

  validate(
    resource: FhirObject,
    resourceType: string,
    fhirVersion: FhirVersion | undefined,
    profileUrl: string | undefined,
    startedAt: number,
  ): ValidationIssue[] {
    const issues: ValidationIssue[] = [];
    issues.push(...validateMetaField(resource, resourceType, {
      missingSeverity: 'warning',
      schemaVersion: fhirVersion,
    }));
    issues.push(...validateRequiredMetadata(resource, resourceType));

    if (resourceType === 'Provenance') {
      issues.push(...validateProvenanceChain(resource));
    }

    const meta = isObjectRecord(resource.meta) ? resource.meta : null;
    if (!meta) return issues;

    issues.push(...this.fieldRules.validate(resource, meta, resourceType, profileUrl));

    const validationTime = Date.now() - startedAt;
    logger.info(
      `[MetadataValidator] Validated ${resourceType} metadata in ${validationTime}ms, found ${issues.length} issues`,
    );
    return issues;
  }
}
