import type { ValidationIssue } from '@records-fhir/validation-types';
import { validateReferenceFormat } from './reference-contained-validation.js';
import type { ReferenceResourceFetcher } from './reference-resource-fetcher.js';
import { createReferenceValidationIssue, getReferenceFieldName } from './reference-type-constraint-validator.js';
import { parseReference } from './reference-type-extractor.js';

interface ReferenceTypeConstraintValidator {
  validateReferenceType(reference: string, resourceType: string, fieldPath: string): {
    isValid: boolean;
    severity?: 'fatal' | 'error' | 'warning' | 'info' | 'information' | 'inherit';
    code?: string;
    message: string;
    actualType?: string | null;
    expectedTypes?: string[];
  };
}

export interface ExtractedReference {
  path: string;
  reference: string;
}

export function validateExtractedReferences(
  extractedRefs: ExtractedReference[],
  resourceType: string,
  constraintValidator: ReferenceTypeConstraintValidator,
  options?: { allowConditionalReferences?: boolean },
): ValidationIssue[] {
  return extractedRefs.flatMap(({ path, reference }) => {
    const formatResult = validateReferenceFormat(reference, {
      path: `${path}.reference`,
      resourceType,
      allowConditionalReferences: options?.allowConditionalReferences,
    });
    if (!formatResult.isValid || !formatResult.resourceType) {
      return annotateReferenceFormatIssues(formatResult.issues, path, reference, resourceType);
    }

    return [
      ...annotateReferenceFormatIssues(formatResult.issues, path, reference, resourceType),
      ...validateReferenceTypeConstraintIssue(reference, path, resourceType, constraintValidator),
    ];
  });
}

function annotateReferenceFormatIssues(
  issues: ValidationIssue[],
  path: string,
  reference: string,
  resourceType: string,
): ValidationIssue[] {
  return issues.map(issue => {
    const details = issue.details && typeof issue.details === 'object'
      ? issue.details as Record<string, unknown>
      : {};

    return {
      ...issue,
      path: issue.path || `${path}.reference`,
      resourceType: issue.resourceType && issue.resourceType !== 'Unknown'
        ? issue.resourceType
        : resourceType,
      details: {
        ...details,
        reference,
        fieldPath: path,
      },
    };
  });
}

function validateReferenceTypeConstraintIssue(
  reference: string,
  path: string,
  resourceType: string,
  constraintValidator: ReferenceTypeConstraintValidator,
): ValidationIssue[] {
  const fieldName = getReferenceFieldName(path);
  const constraintResult = constraintValidator.validateReferenceType(reference, resourceType, fieldName);

  if (
    constraintResult.isValid ||
    (constraintResult.severity !== 'error' && constraintResult.severity !== 'warning')
  ) {
    return [];
  }

  return [createReferenceValidationIssue({
    code: constraintResult.code || 'reference-type-mismatch',
    severity: constraintResult.severity,
    message: constraintResult.message,
    humanReadable: `Reference at ${path} points to ${constraintResult.actualType || 'unknown'} but expected ${constraintResult.expectedTypes?.join(' or ') || 'different type'}`,
    path,
    details: {
      reference,
      actualType: constraintResult.actualType,
      expectedTypes: constraintResult.expectedTypes,
      fieldPath: fieldName,
    },
    resourceType,
  })];
}

const PARAMETERS_FULL_URL_EXTENSION = 'http://hl7.org/fhir/StructureDefinition/parameters-fullUrl';

interface ParametersTargetIndex {
  hasEmbeddedResources: boolean;
  targets: Set<string>;
}

export interface ParametersReferenceContext {
  /** `Bundle.type` of the Bundle whose entry carries this Parameters, if any. */
  enclosingBundleType?: string;
  /**
   * Element paths with explicit local-only aggregation (`['bundled']` / `['contained']`),
   * where unresolved relative references remain errors even in operation Parameters.
   */
  requiredLocalPaths?: ReadonlySet<string>;
}

// Entries of these Bundles are operation requests/responses against a server, so
// relative references in their payloads legitimately target server-held resources.
// URN placeholders must still resolve inside the Bundle.
const SERVER_RESOLVED_BUNDLE_TYPES = new Set([
  'batch',
  'transaction',
  'batch-response',
  'transaction-response',
]);

/**
 * Validates that relative and URN references inside a Parameters resource
 * carrying embedded resources resolve to an embedded sibling resource, an
 * embedded Bundle entry, a parameters-fullUrl target, or an external fetcher.
 */
export async function validateParametersReferenceIssues(
  resource: unknown,
  resourceType: string,
  extractedReferences: ExtractedReference[],
  resourceFetcher?: ReferenceResourceFetcher,
  context: ParametersReferenceContext = {},
): Promise<ValidationIssue[]> {
  if (resourceType !== 'Parameters') return [];
  const index = buildParametersTargetIndex(resource);
  if (!index.hasEmbeddedResources) return [];
  const inBundle = context.enclosingBundleType !== undefined;
  const relativeResolvesOnServer = inBundle
    ? SERVER_RESOLVED_BUNDLE_TYPES.has(context.enclosingBundleType!)
    : hasDeclaredProfile(resource);

  const issues: ValidationIssue[] = [];
  for (const { path, reference } of extractedReferences) {
    if (!reference || reference.startsWith('#')) continue;

    const isUrn = reference.startsWith('urn:uuid:') || reference.startsWith('urn:oid:');
    const parsed = parseReference(reference);
    const isRelative = parsed.referenceType === 'relative'
      && typeof parsed.resourceType === 'string'
      && typeof parsed.resourceId === 'string';
    const isVersionedHistoryRelative = isRelative && /\/_history\/[^/?#]+$/.test(reference);
    const mustResolveLocally = Boolean(context.requiredLocalPaths?.has(path));

    if (
      !isUrn
      && !mustResolveLocally
      && (!isRelative || relativeResolvesOnServer || (!inBundle && isVersionedHistoryRelative))
    ) {
      continue;
    }

    if (
      index.targets.has(reference)
      || (isRelative && index.targets.has(`${parsed.resourceType}/${parsed.resourceId}`))
    ) {
      continue;
    }

    if (resourceFetcher && await resolvesViaFetcher(resourceFetcher, reference)) {
      continue;
    }

    issues.push(createReferenceValidationIssue({
      code: 'reference-parameters-unresolved',
      severity: 'error',
      message: `Unable to resolve resource with reference '${reference}'`,
      humanReadable: `The referenced resource '${reference}' could not be resolved within the Parameters resource`,
      path,
      details: { reference },
      resourceType,
    }));
  }

  return issues;
}

function buildParametersTargetIndex(resource: unknown): ParametersTargetIndex {
  const targets = new Set<string>();
  const record = toRecord(resource);
  if (!record || !Array.isArray(record.parameter)) {
    return { hasEmbeddedResources: false, targets };
  }

  let hasEmbeddedResources = false;
  const pending: unknown[] = [...record.parameter];
  const visited = new WeakSet<object>();

  while (pending.length > 0) {
    const entry = toRecord(pending.pop());
    if (!entry || visited.has(entry)) continue;
    visited.add(entry);

    addParameterFullUrlExtensions(entry, targets);

    const embedded = toRecord(entry.resource);
    if (embedded && typeof embedded.resourceType === 'string') {
      hasEmbeddedResources = true;
      addResourceTarget(embedded, targets);
      if (embedded.resourceType === 'Bundle') {
        addBundleTargets(embedded, targets);
      }
    }

    if (Array.isArray(entry.part)) {
      for (const part of entry.part) {
        pending.push(part);
      }
    }
  }

  return { hasEmbeddedResources, targets };
}

function addParameterFullUrlExtensions(entry: Record<string, unknown>, targets: Set<string>): void {
  if (!Array.isArray(entry.extension)) return;
  for (const ext of entry.extension) {
    const extRecord = toRecord(ext);
    if (extRecord?.url !== PARAMETERS_FULL_URL_EXTENSION) continue;
    const value = extRecord.valueUri ?? extRecord.valueUrl ?? extRecord.valueString;
    if (typeof value === 'string' && value.length > 0) {
      targets.add(value);
    }
  }
}

function addResourceTarget(resource: Record<string, unknown>, targets: Set<string>): void {
  if (typeof resource.resourceType === 'string' && typeof resource.id === 'string' && resource.id.length > 0) {
    targets.add(`${resource.resourceType}/${resource.id}`);
  }
}

function addBundleTargets(bundle: Record<string, unknown>, targets: Set<string>): void {
  if (!Array.isArray(bundle.entry)) return;
  for (const entry of bundle.entry) {
    const entryRecord = toRecord(entry);
    if (!entryRecord) continue;
    if (typeof entryRecord.fullUrl === 'string' && entryRecord.fullUrl.length > 0) {
      targets.add(entryRecord.fullUrl);
    }
    const entryResource = toRecord(entryRecord.resource);
    if (entryResource) {
      addResourceTarget(entryResource, targets);
    }
  }
}

async function resolvesViaFetcher(
  resourceFetcher: ReferenceResourceFetcher,
  reference: string,
): Promise<boolean> {
  try {
    const fetched = await resourceFetcher(reference);
    return fetched !== null && fetched !== undefined;
  } catch {
    return false;
  }
}

function hasDeclaredProfile(resource: unknown): boolean {
  const record = toRecord(resource);
  const meta = toRecord(record?.meta);
  return Array.isArray(meta?.profile)
    && meta.profile.some(profile => typeof profile === 'string' && profile.trim().length > 0);
}

function toRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}
