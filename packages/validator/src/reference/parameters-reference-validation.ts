import type { ValidationIssue } from '@records-fhir/validation-types';
import type { ExtractedReference } from './reference-extracted-validation.js';
import type { ReferenceResourceFetcher } from './reference-fetch-deadline.js';
import { parseReference } from './reference-type-extractor.js';
import { createReferenceValidationIssue } from './reference-utils.js';

const PARAMETERS_FULL_URL_EXTENSION = 'http://hl7.org/fhir/StructureDefinition/parameters-fullUrl';

interface ParametersTargetIndex {
  hasEmbeddedResources: boolean;
  targets: Set<string>;
}

export interface ParametersReferenceContext {
  /** `Bundle.type` of the Bundle whose entry carries this Parameters, if any. */
  enclosingBundleType?: string;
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
  const relativeResolvesOnServer = context.enclosingBundleType !== undefined
    && SERVER_RESOLVED_BUNDLE_TYPES.has(context.enclosingBundleType);

  const issues: ValidationIssue[] = [];
  for (const { path, reference } of extractedReferences) {
    if (!reference || reference.startsWith('#')) continue;

    const isUrn = reference.startsWith('urn:uuid:') || reference.startsWith('urn:oid:');
    const parsed = parseReference(reference);
    const isRelative = parsed.referenceType === 'relative'
      && typeof parsed.resourceType === 'string'
      && typeof parsed.resourceId === 'string';

    if (!isUrn && (!isRelative || relativeResolvesOnServer)) continue;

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

function toRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}
