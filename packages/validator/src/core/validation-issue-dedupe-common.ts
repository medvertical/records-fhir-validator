import type { ValidationIssue } from '@records-fhir/validation-types';

const INDEXED_BUNDLE_ENTRY_RESOURCE_PATH =
  /^Bundle\.entry\[\d+\]\.resource(?:\/\*[^*]*\*\/)?(?:\.|$)/i;

export function getDetailsRecord(issue: ValidationIssue): Record<string, unknown> | undefined {
  const details = issue.details;
  return details && typeof details === 'object' && !Array.isArray(details)
    ? details as Record<string, unknown>
    : undefined;
}

export function getIssuePath(issue: ValidationIssue): string {
  const details = getDetailsRecord(issue);
  const detailPath = details?.fieldPath ?? details?.element;
  return typeof detailPath === 'string' && detailPath.length > 0
    ? detailPath
    : issue.path ?? '';
}

export function getIssueResourceType(issue: ValidationIssue): string {
  const detailResourceType = getDetailsRecord(issue)?.resourceType;
  if (typeof issue.resourceType === 'string' && issue.resourceType.length > 0) {
    return issue.resourceType;
  }
  if (typeof detailResourceType === 'string' && detailResourceType.length > 0) {
    return detailResourceType;
  }
  return getIssuePath(issue).trim().match(/^([A-Z][A-Za-z0-9]+)\./)?.[1] ?? '';
}

export function isIndexedBundleEntryResourcePath(path: string): boolean {
  return INDEXED_BUNDLE_ENTRY_RESOURCE_PATH.test(path.trim());
}

export function hasBundleEntryResourceIdentity(path: string): boolean {
  return /^Bundle\.entry\[\d+\]\.resource\/\*[^*]*\*\//i.test(path.trim());
}

/** Entry index keeps resources distinct after removing the display-only identity annotation. */
export function normalizeIndexedBundleEntryResourcePath(path: string): string {
  return path.replace(
    /(Bundle\.entry\[\d+\]\.resource)\/\*[^*]*\*\//gi,
    '$1',
  );
}
