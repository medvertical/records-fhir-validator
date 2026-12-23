import { isErrorValidationSeverity } from '@records-fhir/validation-types';
import { validateBundleFullUrls } from './bundle-fullurl-validation.js';
import { extractBundleEntries, extractBundleEntries as extractEntriesFromBundle, findAllBundleReferences, findAllBundleReferences as findBundleReferences, type BundleEntry, type BundleIssue, type BundleReference, type BundleReferenceResolutionResult, type BundleStatistics, type BundleValidationResult, type FhirResourceRecord } from './bundle-reference-finder.js';
import { extractResourceType as _extractResourceType, parseReference } from './reference-type-extractor.js';

export function isTransactionOrBatchBundle(bundle: unknown): boolean {
  const type = getBundleType(bundle);
  return type === 'transaction' || type === 'batch';
}

export function getBundleType(bundle: unknown): string | null {
  const value = toRecord(bundle)?.type;
  return typeof value === 'string' ? value : null;
}

export function validateBundleStructure(bundle: unknown): BundleIssue[] {
  const issues: BundleIssue[] = [];
  const bundleRecord = toRecord(bundle);

  if (!getBundleType(bundle)) {
    issues.push({
      severity: 'error',
      code: 'bundle-missing-type',
      message: 'Bundle.type is required',
    });
  }

  if (bundleRecord?.entry !== undefined && !Array.isArray(bundleRecord.entry)) {
    issues.push({
      severity: 'error',
      code: 'bundle-invalid-entries',
      message: 'Bundle.entry must be an array',
    });
  }

  if (isTransactionOrBatchBundle(bundle)) {
    addTransactionEntryIssues(bundle, issues);
  }

  return issues;
}

export function getBundleStatistics(bundle: unknown): BundleStatistics {
  const entries = extractBundleEntries(bundle);
  const allReferences = findAllBundleReferences(bundle);
  const resourceTypeCounts = new Map<string, number>();

  entries.forEach(entry => {
    if (entry.resource?.resourceType) {
      const type = String(entry.resource.resourceType);
      resourceTypeCounts.set(type, (resourceTypeCounts.get(type) ?? 0) + 1);
    }
  });

  const resourceTypes = Object.fromEntries(resourceTypeCounts);

  return {
    totalEntries: entries.length,
    resourceTypes,
    hasFullUrls: entries.filter(entry => entry.fullUrl).length,
    hasUuidReferences: allReferences.filter(ref => ref.reference.startsWith('urn:uuid:')).length,
    hasRelativeReferences: allReferences.filter(ref => parseReference(ref.reference).referenceType === 'relative').length,
    hasExternalReferences: allReferences.filter(ref => {
      const parsed = parseReference(ref.reference);
      return parsed.referenceType === 'absolute' || parsed.referenceType === 'canonical';
    }).length,
  };
}

function addTransactionEntryIssues(bundle: unknown, issues: BundleIssue[]): void {
  const entries = extractBundleEntries(bundle);

  entries.forEach((entry, index) => {
    if (!entry.request) {
      issues.push({
        severity: 'error',
        code: 'bundle-entry-missing-request',
        message: `Transaction/batch Bundle entry[${index}] missing required 'request' element`,
      });
      return;
    }

    if (!entry.request.method) {
      issues.push({
        severity: 'error',
        code: 'bundle-request-missing-method',
        message: `Entry[${index}] request missing required 'method'`,
        path: `Bundle.entry[${index}].request.method`,
        entryIndex: index,
      });
    }

    if (!entry.request.url) {
      issues.push({
        severity: 'error',
        code: 'bundle-request-missing-url',
        message: `Entry[${index}] request missing required 'url'`,
        path: `Bundle.entry[${index}].request.url`,
        entryIndex: index,
      });
    }
  });
}

function toRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export function getAllBundleResources(bundle: unknown): FhirResourceRecord[] {
  return extractBundleEntries(bundle)
    .flatMap(entry => entry.resource ? [entry.resource] : []);
}

export function findEntryByFullUrl(bundle: unknown, fullUrl: string): BundleEntry | null {
  return extractBundleEntries(bundle).find(entry => entry.fullUrl === fullUrl) || null;
}

export function findEntryByResourceTypeAndId(
  bundle: unknown,
  resourceType: string,
  resourceId: string
): BundleEntry | null {
  return extractBundleEntries(bundle).find(entry =>
    getString(entry.resource, 'resourceType') === resourceType &&
    getString(entry.resource, 'id') === resourceId
  ) || null;
}

export function buildFullUrlIndex(bundle: unknown): Map<string, BundleEntry> {
  const index = new Map<string, BundleEntry>();

  extractBundleEntries(bundle).forEach(entry => {
    if (entry.fullUrl) {
      index.set(entry.fullUrl, entry);
    }

    const resourceType = getString(entry.resource, 'resourceType');
    const resourceId = getString(entry.resource, 'id');
    if (resourceType && resourceId) {
      const relativeUrl = `${resourceType}/${resourceId}`;
      index.set(relativeUrl, entry);
    }
  });

  return index;
}

function getString(resource: FhirResourceRecord | undefined, key: string): string | undefined {
  const value = resource?.[key];
  return typeof value === 'string' ? value : undefined;
}

export class BundleReferenceResolver {
  extractBundleEntries(bundle: unknown): BundleEntry[] {
    return extractEntriesFromBundle(bundle);
  }

  resolveBundleReference(
    reference: string,
    bundle: unknown
  ): BundleReferenceResolutionResult {
    const entries = this.extractBundleEntries(bundle);

    if (entries.length === 0) {
      return {
        resolved: false,
        originalReference: reference,
        errorMessage: 'Bundle has no entries',
      };
    }

    const parseResult = parseReference(reference);

    const fullUrlMatch = this.resolveByFullUrl(reference, entries);
    if (fullUrlMatch.resolved) {
      return { ...fullUrlMatch, originalReference: reference, resolutionMethod: 'fullUrl' };
    }

    if (reference.startsWith('urn:uuid:')) {
      const uuidMatch = this.resolveByUuid(reference, entries);
      if (uuidMatch.resolved) {
        return { ...uuidMatch, originalReference: reference, resolutionMethod: 'uuid' };
      }
    }

    if (parseResult.referenceType === 'relative' && parseResult.resourceType && parseResult.resourceId) {
      const relativeMatch = this.resolveByRelativeReference(
        parseResult.resourceType,
        parseResult.resourceId,
        entries
      );
      if (relativeMatch.resolved) {
        return { ...relativeMatch, originalReference: reference, resolutionMethod: 'relative' };
      }
    }

    if (parseResult.referenceType === 'contained') {
      return {
        resolved: false,
        originalReference: reference,
        errorMessage: 'Contained references should be resolved against parent resource, not Bundle',
        resolutionMethod: 'contained',
      };
    }

    if (parseResult.referenceType === 'absolute' || parseResult.referenceType === 'canonical') {
      return {
        resolved: false,
        originalReference: reference,
        errorMessage: 'External references cannot be resolved within Bundle',
        resolutionMethod: 'external',
      };
    }

    return {
      resolved: false,
      originalReference: reference,
      errorMessage: `Reference '${reference}' not found in Bundle entries`,
    };
  }

  private resolveByFullUrl(reference: string, entries: BundleEntry[]): BundleReferenceResolutionResult {
    for (const entry of entries) {
      if (entry.fullUrl === reference && entry.resource) {
        return {
          resolved: true,
          resource: entry.resource,
          entry,
          originalReference: reference,
        };
      }
    }

    return {
      resolved: false,
      originalReference: reference,
    };
  }

  private resolveByUuid(reference: string, entries: BundleEntry[]): BundleReferenceResolutionResult {
    for (const entry of entries) {
      if (entry.fullUrl === reference && entry.resource) {
        return {
          resolved: true,
          resource: entry.resource,
          entry,
          originalReference: reference,
        };
      }
    }

    return {
      resolved: false,
      originalReference: reference,
    };
  }

  private resolveByRelativeReference(
    resourceType: string,
    resourceId: string,
    entries: BundleEntry[]
  ): BundleReferenceResolutionResult {
    for (const entry of entries) {
      const resource = entry.resource;

      if (resource &&
        resource.resourceType === resourceType &&
        resource.id === resourceId) {
        return {
          resolved: true,
          resource,
          entry,
          originalReference: `${resourceType}/${resourceId}`,
        };
      }

      const targetSuffix = `${resourceType}/${resourceId}`;
      if (resource && entry.fullUrl && (entry.fullUrl === targetSuffix || entry.fullUrl.endsWith(`/${targetSuffix}`))) {
        return {
          resolved: true,
          resource,
          entry,
          originalReference: `${resourceType}/${resourceId}`,
        };
      }
    }

    return {
      resolved: false,
      originalReference: `${resourceType}/${resourceId}`,
    };
  }

  findAllBundleReferences(bundle: unknown): BundleReference[] {
    return findBundleReferences(bundle);
  }

  validateBundleReferences(bundle: unknown): BundleValidationResult {
    const issues: Array<{
      severity: 'error' | 'warning' | 'info';
      code: string;
      message: string;
      entryIndex?: number;
      reference?: string;
    }> = [];

    const entries = this.extractBundleEntries(bundle);
    const allReferences = this.findAllBundleReferences(bundle);

    const entriesWithIssues = new Set<number>();

    for (const { reference, entryIndex, fieldPath, sourceResourceType: _sourceResourceType } of allReferences) {
      const parseResult = parseReference(reference);

      if (
        parseResult.referenceType === 'absolute'
        || parseResult.referenceType === 'canonical'
        || parseResult.referenceType === 'contained'
      ) {
        continue;
      }

      const resolution = this.resolveBundleReference(reference, bundle);

      if (!resolution.resolved && resolution.resolutionMethod !== 'external') {
        issues.push({
          severity: 'error',
          code: 'unresolved-bundle-reference',
          message: `Reference '${reference}' in entry[${entryIndex}].${fieldPath} cannot be resolved within Bundle`,
          entryIndex,
          reference,
        });
        entriesWithIssues.add(entryIndex);
      }
    }

    issues.push(...validateBundleFullUrls(entries));

    return {
      isValid: !issues.some(i => isErrorValidationSeverity(i.severity)),
      issues,
      totalEntries: entries.length,
      entriesWithIssues: entriesWithIssues.size,
    };
  }

  getAllBundleResources(bundle: unknown): FhirResourceRecord[] {
    return getAllBundleResources(bundle);
  }

  findEntryByFullUrl(bundle: unknown, fullUrl: string): BundleEntry | null {
    return findEntryByFullUrl(bundle, fullUrl);
  }

  findEntryByResourceTypeAndId(bundle: unknown, resourceType: string, resourceId: string): BundleEntry | null {
    return findEntryByResourceTypeAndId(bundle, resourceType, resourceId);
  }

  buildFullUrlIndex(bundle: unknown): Map<string, BundleEntry> {
    return buildFullUrlIndex(bundle);
  }

  validateBundleReferencesOptimized(bundle: unknown): BundleValidationResult {
    const issues: Array<{
      severity: 'error' | 'warning' | 'info';
      code: string;
      message: string;
      entryIndex?: number;
      reference?: string;
    }> = [];

    const entries = this.extractBundleEntries(bundle);
    const fullUrlIndex = this.buildFullUrlIndex(bundle);
    const allReferences = this.findAllBundleReferences(bundle);
    const entriesWithIssues = new Set<number>();

    const bundleType = this.getBundleType(bundle);
    const isClosedBundle = bundleType === 'document' || bundleType === 'message';

    for (const { reference, entryIndex, fieldPath } of allReferences) {
      const parseResult = parseReference(reference);

      if (
        parseResult.referenceType === 'absolute'
        || parseResult.referenceType === 'canonical'
        || parseResult.referenceType === 'contained'
      ) {
        continue;
      }

      const exists = fullUrlIndex.has(reference) ||
        (parseResult.resourceType && parseResult.resourceId &&
          fullUrlIndex.has(`${parseResult.resourceType}/${parseResult.resourceId}`));

      const shouldReportUnresolved =
        isClosedBundle ||
        reference.startsWith('urn:uuid:') ||
        reference.startsWith('urn:oid:');

      if (shouldReportUnresolved && !exists && (parseResult.referenceType as string) !== 'external') {
        issues.push({
          severity: isClosedBundle ? 'error' : 'warning',
          code: 'unresolved-bundle-reference',
          message: `Reference '${reference}' in entry[${entryIndex}].${fieldPath} not found in Bundle`,
          entryIndex,
          reference,
        });
        entriesWithIssues.add(entryIndex);
      }
    }

    issues.push(...validateBundleFullUrls(entries));

    return {
      isValid: !issues.some(i => isErrorValidationSeverity(i.severity)),
      issues,
      totalEntries: entries.length,
      entriesWithIssues: entriesWithIssues.size,
    };
  }

  isTransactionOrBatchBundle(bundle: unknown): boolean {
    return isTransactionOrBatchBundle(bundle);
  }

  getBundleType(bundle: unknown): string | null {
    return getBundleType(bundle);
  }

  validateBundleStructure(bundle: unknown): BundleIssue[] {
    return validateBundleStructure(bundle);
  }

  getBundleStatistics(bundle: unknown): BundleStatistics {
    return getBundleStatistics(bundle);
  }
}

export function getBundleReferenceResolver(): BundleReferenceResolver {
  return new BundleReferenceResolver();
}

export function resetBundleReferenceResolver(): void {
  // Compatibility no-op: resolver instances are caller-owned.
}
