import { computeValidationIssueId, type ValidationIssue } from '@records-fhir/validation-types';
import { HL7_ISSUE_TYPE_SYSTEM, mapToHl7IssueType, normalizeToHl7Severity, RECORDS_CODE_SYSTEM } from './operation-outcome-issue-mapping.js';
import { getCodeMetadata } from '../issues/message-templates.js';

/** Metadata format only; these extensions do not authenticate a validator or its evidence. */
const METADATA_URL = 'https://records.medvertical.com/fhir/StructureDefinition/validation-issue-metadata';
const TEXT_FIELDS = ['id', 'aspect', 'profile', 'definitionProfile', 'ruleId', 'rawSeverity', 'disposition'] as const;
const DETAIL_FIELDS = ['constraintKey', 'profileUrl', 'targetProfile', 'validationStatus'] as const;
const RAW_SEVERITIES = new Set(['fatal', 'error', 'warning', 'information', 'info', 'inherit']);

export type FhirIssueMetadataValue = { url: string } & (
  { valueString: string } | { valueBoolean: boolean }
);
export interface FhirIssueMetadataExtension {
  url: string;
  extension: FhirIssueMetadataValue[];
}

export interface OperationOutcomeIssueMetadata {
  id?: string;
  aspect?: string;
  profile?: string;
  definitionProfile?: string;
  ruleId?: string;
  rawSeverity?: ValidationIssue['rawSeverity'];
  disposition?: ValidationIssue['disposition'];
  details?: Record<string, unknown>;
}

/** Only bounded identity/completeness fields cross this boundary, never arbitrary details. */
export function selectIssueMetadata(value: Record<string, unknown>): OperationOutcomeIssueMetadata {
  const selected: OperationOutcomeIssueMetadata = {};
  for (const field of TEXT_FIELDS) {
    const text = metadataText(value[field]);
    if (text && validTextField(field, text)) Object.assign(selected, { [field]: text });
  }
  const details = record(value.details);
  const selectedDetails: Record<string, unknown> = {};
  for (const field of DETAIL_FIELDS) {
    const text = metadataText(details?.[field]);
    if (text && validTextField(field, text)) selectedDetails[field] = text;
  }
  if (typeof details?.validationComplete === 'boolean') selectedDetails.validationComplete = details.validationComplete;
  else if (details && Object.hasOwn(details, 'validationComplete')) {
    selectedDetails.validationComplete = false;
    selectedDetails.validationStatus = 'incomplete';
  }
  if (details && Object.hasOwn(details, 'validationStatus')
    && details.validationStatus !== 'complete' && details.validationStatus !== 'incomplete') {
    selectedDetails.validationComplete = false;
    selectedDetails.validationStatus = 'incomplete';
  }
  if (selectedDetails.validationStatus === 'incomplete') selectedDetails.validationComplete = false;
  if (Object.keys(selectedDetails).length) selected.details = selectedDetails;
  return selected;
}

export function encodeIssueMetadata(issue: ValidationIssue): FhirIssueMetadataExtension[] | undefined {
  const metadata = selectIssueMetadata(issue as unknown as Record<string, unknown>);
  const values: FhirIssueMetadataValue[] = [];
  for (const field of TEXT_FIELDS) {
    const text = metadata[field];
    if (typeof text === 'string') values.push({ url: field, valueString: text });
  }
  for (const field of DETAIL_FIELDS) {
    const text = metadata.details?.[field];
    if (typeof text === 'string') values.push({ url: field, valueString: text });
  }
  const complete = metadata.details?.validationComplete;
  if (typeof complete === 'boolean') values.push({ url: 'validationComplete', valueBoolean: complete });
  return values.length ? [{ url: METADATA_URL, extension: values }] : undefined;
}

/** Malformed recognized metadata stays unverified; no annotation can replace FHIR severity. */
export function decodeIssueMetadata(value: unknown, recordsCode?: string): OperationOutcomeIssueMetadata {
  if (!Array.isArray(value)) return record(value)?.url === METADATA_URL ? incompleteMetadata() : {};
  const containers = value.filter(candidate => record(candidate)?.url === METADATA_URL);
  if (!containers.length) return {};
  const container = record(containers[0]);
  if (containers.length !== 1 || !container || !Array.isArray(container.extension)
    || Object.keys(container).some(key => key.startsWith('value')) || !container.extension.length || container.extension.length > 32) return incompleteMetadata();
  const fields: Record<string, unknown> = {};
  const details: Record<string, unknown> = {};
  const seen = new Set<string>();
  for (const candidate of container.extension) {
    const entry = record(candidate);
    const field = metadataText(entry?.url);
    if (!entry || !field || seen.has(field)) return incompleteMetadata();
    seen.add(field);
    if (!recognizedField(field)) return incompleteMetadata();
    if (Object.hasOwn(entry, 'extension')) return incompleteMetadata();
    const valueKeys = Object.keys(entry).filter(key => key.startsWith('value'));
    const expected = field === 'validationComplete' ? 'valueBoolean' : 'valueString';
    if (valueKeys.length !== 1 || valueKeys[0] !== expected) return incompleteMetadata();
    if (field === 'validationComplete') {
      if (typeof entry.valueBoolean !== 'boolean') return incompleteMetadata();
      details.validationComplete = entry.valueBoolean;
    } else {
      const text = metadataText(entry.valueString);
      if (!text || !validTextField(field, text)) return incompleteMetadata();
      if (DETAIL_FIELDS.some(candidate => candidate === field)) details[field] = text;
      else fields[field] = text;
    }
  }
  if (details.validationStatus === 'incomplete') details.validationComplete = false;
  if (details.validationComplete === true && (!fields.aspect || !recordsCode)) return incompleteMetadata();
  if (!Object.keys(fields).length && !Object.keys(details).length) return incompleteMetadata();
  return selectIssueMetadata({ ...fields, details });
}

export function createUnknownOutcomeIssue(message: string): ValidationIssue {
  return { aspect: 'structural', severity: 'information', code: 'informational', message,
    details: { validationComplete: false, validationStatus: 'incomplete' } };
}

function incompleteMetadata(): OperationOutcomeIssueMetadata {
  return { details: { validationComplete: false, validationStatus: 'incomplete' } };
}

function recognizedField(field: string): boolean {
  return field === 'validationComplete' || [...TEXT_FIELDS, ...DETAIL_FIELDS].some(candidate => candidate === field);
}

function validTextField(field: string, text: string): boolean {
  if (field === 'rawSeverity') return RAW_SEVERITIES.has(text);
  if (field === 'disposition') return text === 'active' || text === 'suppressed';
  if (field === 'validationStatus') return text === 'complete' || text === 'incomplete';
  if (field === 'aspect') return /^[a-z][a-z0-9_-]{0,63}$/.test(text);
  return true;
}

function metadataText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 4096
    && !Array.from(value).some(character => {
      const code = character.charCodeAt(0);
      return code < 32 && ![9, 10, 13].includes(code);
    }) ? value : undefined;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

export { mapToHl7IssueType, normalizeToHl7Severity } from './operation-outcome-issue-mapping.js';

// ============================================================================
// FHIR OperationOutcome Types (minimal, spec-conformant)
// ============================================================================

export interface FhirOperationOutcome {
  resourceType: 'OperationOutcome';
  issue: FhirOperationOutcomeIssue[];
}

export interface FhirOperationOutcomeIssue {
  extension?: FhirIssueMetadataExtension[];
  severity: 'fatal' | 'error' | 'warning' | 'information';
  code: string;
  details?: {
    coding?: Array<{
      system: string;
      code: string;
      display?: string;
    }>;
    text?: string;
  };
  diagnostics?: string;
  location?: string[];
  expression?: string[];
}

/**
 * Convert a single ValidationIssue to an HL7 OperationOutcome.issue entry.
 */
export function issueToOperationOutcomeIssue(
  issue: ValidationIssue
): FhirOperationOutcomeIssue {
  const constraintKey = issue.details && typeof issue.details === 'object' && !Array.isArray(issue.details)
    ? (issue.details as Record<string, unknown>).constraintKey
    : undefined;
  // Java reports dom-3 as an invalid contained-resource relationship rather
  // than as the generic invariant category used for most FHIRPath failures.
  const hl7Code = constraintKey === 'dom-3'
    || issue.ruleId === 'dom-3'
    || issue.code === 'constraint-violation-dom-3'
    ? 'invalid'
    : mapToHl7IssueType(issue.code);

  const result: FhirOperationOutcomeIssue = {
    severity: normalizeToHl7Severity(issue.severity),
    code: hl7Code,
  };

  // details.coding — both HL7 issue-type and Records-specific code
  const codings: FhirOperationOutcomeIssue['details'] = {
    coding: [
      {
        system: HL7_ISSUE_TYPE_SYSTEM,
        code: hl7Code,
      },
    ],
  };

  // Add Records-specific code as second coding for traceability
  if (issue.code) {
    codings.coding!.push({
      system: RECORDS_CODE_SYSTEM,
      code: issue.code,
    });
  }

  // details.text — human-readable message
  if (issue.humanReadable || issue.message) {
    codings.text = issue.humanReadable || issue.message;
  }

  result.details = codings;

  // diagnostics — technical message
  if (issue.message) {
    result.diagnostics = issue.message;
  }

  // expression — FHIRPath (preferred by HL7)
  const fhirPath = issue.expression || issue.path;
  if (fhirPath) {
    result.expression = [fhirPath];
  }

  // location — deprecated but still expected by some consumers
  if (issue.path) {
    result.location = [issue.path];
  }

  result.extension = encodeIssueMetadata(issue);
  return result;
}

/**
 * Convert Records ValidationIssue[] to a FHIR OperationOutcome resource.
 *
 * This is the main entry point for HL7-conformant output. The resulting
 * OperationOutcome can be:
 * - Returned from a $validate endpoint
 * - Diffed against fhir-test-cases java baseline
 * - Consumed by HL7 tooling (IG Publisher, Inferno, etc.)
 */
export function toOperationOutcome(
  issues: ValidationIssue[]
): FhirOperationOutcome {
  return {
    resourceType: 'OperationOutcome',
    issue: (issues.length ? issues : [createUnknownOutcomeIssue(
      'No findings were reported; validation completeness is unknown.',
    )]).map(issueToOperationOutcomeIssue),
  };
}

/**
 * Convert a FHIR OperationOutcome back to ValidationIssue[].
 * Inverse of toOperationOutcome() — used for parsing external validator output.
 */
export function fromOperationOutcome(
  outcome: unknown,
): ValidationIssue[] {
  const outcomeRecord = asRecord(outcome);
  if (outcomeRecord?.resourceType !== 'OperationOutcome' || !Array.isArray(outcomeRecord.issue)) {
    return [createUnknownOutcomeIssue('No usable OperationOutcome was supplied; validation completeness is unknown.')];
  }

  const imported = outcomeRecord.issue.flatMap(candidate => {
    const ooIssue = asRecord(candidate);
    if (!ooIssue) return [];
    return [operationOutcomeIssueToValidationIssue(ooIssue)];
  });
  if (outcomeRecord.issue.some(candidate => !asRecord(candidate))) {
    for (const issue of imported) issue.details = {
      ...asRecord(issue.details), validationComplete: false, validationStatus: 'incomplete',
    };
  }
  return imported.length ? imported : [createUnknownOutcomeIssue(
    'No usable findings were supplied; validation completeness is unknown.',
  )];
}

/**
 * Convert a DetailedValidationResult (from the service layer) to OperationOutcome.
 *
 * Accepts any object with an `issues` array of ValidationIssue-compatible items.
 * This decouples from the concrete type to avoid import-chain issues between
 * the schema and service layer DetailedValidationResult variants.
 */
export function detailedResultToOperationOutcome(
  result: unknown,
): FhirOperationOutcome {
  const resultRecord = asRecord(result);
  if (!resultRecord || !Array.isArray(resultRecord.issues)) {
    return toOperationOutcome([]);
  }

  const discarded = resultRecord.issues.some(candidate => !asRecord(candidate));
  const mapped: ValidationIssue[] = resultRecord.issues.flatMap(candidate => {
    const issue = asRecord(candidate);
    if (!issue) return [];
    const metadata = selectIssueMetadata(issue);
    if (discarded || !isImportedSeverity(issue.severity) || !metadata.aspect) {
      metadata.details = { ...metadata.details, validationComplete: false, validationStatus: 'incomplete' };
    }
    return [{
      aspect: stringValue(issue.aspect) ?? 'structural',
      severity: normalizeImportedSeverity(issue.severity),
      message: stringValue(issue.message) ?? '',
      path: stringValue(issue.path),
      code: stringValue(issue.code),
      expression: stringValue(issue.expression),
      humanReadable: stringValue(issue.humanReadable),
      ...metadata,
    }];
  });

  return toOperationOutcome(mapped);
}

function operationOutcomeIssueToValidationIssue(
  ooIssue: Record<string, unknown>,
): ValidationIssue {
  const details = asRecord(ooIssue.details);
  const trace = recordsCodeEvidence(details?.coding);
  const recordsCode = trace.code;
  const hl7Code = stringValue(ooIssue.code) ?? 'processing';
  const metadata = decodeIssueMetadata(ooIssue.extension, recordsCode);
  if (trace.ambiguous) metadata.details = {
    ...metadata.details, validationComplete: false, validationStatus: 'incomplete',
  };
  const aspect = metadata.aspect ?? (recordsCode
    ? mapRecordsCodeToAspect(recordsCode, hl7Code)
    : mapHl7CodeToAspect(hl7Code));
  const severity = normalizeImportedSeverity(ooIssue.severity);
  const message = stringValue(ooIssue.diagnostics) ?? stringValue(details?.text) ?? '';
  const expression = firstString(ooIssue.expression);
  const path = metadata.aspect
    ? firstString(ooIssue.location) ?? expression ?? ''
    : expression ?? firstString(ooIssue.location) ?? '';
  const code = recordsCode ?? hl7Code;
  const humanReadable = stringValue(details?.text);
  const malformedIssue = !isImportedSeverity(ooIssue.severity) || ooIssue.severity === 'info' || !stringValue(ooIssue.code)?.trim();
  if (malformedIssue) metadata.details = { ...metadata.details, validationComplete: false, validationStatus: 'incomplete' };

  return {
    ...metadata,
    id: metadata.id ?? computeValidationIssueId({
      aspect,
      severity,
      code,
      message,
      path,
      profile: metadata.profile,
      ruleId: metadata.ruleId,
    }),
    aspect,
    severity,
    code,
    message,
    path,
    expression,
    humanReadable,
    timestamp: new Date(),
  };
}

function recordsCodeEvidence(codingValue: unknown): { code?: string; ambiguous: boolean } {
  if (!Array.isArray(codingValue)) {
    return { ambiguous: asRecord(codingValue)?.system === RECORDS_CODE_SYSTEM };
  }
  const codings = codingValue.map(asRecord).filter(coding => coding?.system === RECORDS_CODE_SYSTEM);
  if (!codings.length) return { ambiguous: false };
  const code = codings[0]?.code;
  if (codings.length !== 1 || typeof code !== 'string' || !code.trim() || code.length > 4096
    || [...code].some(character => character.charCodeAt(0) < 32)) return { ambiguous: true };
  return { code, ambiguous: false };
}

function mapRecordsCodeToAspect(code: string, hl7Code: string): string {
  const catalogAspect = getCodeMetadata(code)?.aspect;
  if (catalogAspect) return catalogAspect;
  if (/^(profile|constraint|slice|extension)-/.test(code)) return 'profile';
  if (/^(terminology|binding|valueset|codesystem)-/.test(code)) return 'terminology';
  if (code.startsWith('reference-')) return 'reference';
  if (code.startsWith('metadata-')) return 'metadata';
  if (/^(business|custom-rule)-/.test(code)) return 'custom_rule';
  if (code.startsWith('invariant-')) return 'invariant';
  if (/^(structural|bundle)-/.test(code)) return 'structural';
  return mapHl7CodeToAspect(hl7Code);
}

function isImportedSeverity(value: unknown): boolean {
  return typeof value === 'string' && ['fatal', 'error', 'warning', 'information', 'info'].includes(value);
}

function normalizeImportedSeverity(value: unknown): ValidationIssue['severity'] {
  switch (value) {
    case 'fatal':
    case 'error':
    case 'warning':
    case 'info':
      return value;
    case 'information':
    default:
      return 'info';
  }
}

function firstString(value: unknown): string | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.find(candidate => typeof candidate === 'string') as string | undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

/**
 * Map HL7 issue-type code to Records aspect (best effort).
 */
function mapHl7CodeToAspect(code: string): string {
  switch (code) {
    case 'structure':
    case 'required':
      return 'structural';
    case 'invariant':
      return 'invariant';
    case 'code-invalid':
      return 'terminology';
    case 'not-found':
    case 'timeout':
      return 'reference';
    case 'extension':
      return 'profile';
    case 'business-rule':
      return 'custom_rule';
    case 'value':
    case 'invalid':
    default:
      return 'structural';
  }
}
