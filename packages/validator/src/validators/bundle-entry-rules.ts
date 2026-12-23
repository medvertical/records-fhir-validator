import type { ValidationIssue } from '@records-fhir/validation-types';
import { createValidationIssue } from '../issues/index.js';
import { KNOWN_FHIR_RESOURCE_TYPES } from '../reference/reference-resource-types.js';

export interface BundleReferencePath {
    reference: string;
    path: string;
}

export function extractReferencesWithPaths(
    obj: unknown,
    currentPath: string,
    refs: BundleReferencePath[],
): void {
    extractReferencesWithPathsInternal(
        obj,
        currentPath,
        refs,
        new WeakSet<object>(),
    );
}

function extractReferencesWithPathsInternal(
    obj: unknown,
    currentPath: string,
    refs: BundleReferencePath[],
    ancestors: WeakSet<object>,
): void {
    if (!obj || typeof obj !== 'object' || ancestors.has(obj)) return;
    ancestors.add(obj);
    try {
        if (Array.isArray(obj)) {
            for (let i = 0; i < obj.length; i++) {
                extractReferencesWithPathsInternal(
                    obj[i],
                    `${currentPath}[${i}]`,
                    refs,
                    ancestors,
                );
            }
            return;
        }
        const record = obj as Record<string, unknown>;
        if (typeof record.reference === 'string' && record.reference.length > 0) {
            refs.push({ reference: record.reference, path: currentPath });
        }
        for (const key of Object.keys(record)) {
            if (key === 'contained') continue;
            const childPath = currentPath ? `${currentPath}.${key}` : key;
            extractReferencesWithPathsInternal(
                record[key],
                childPath,
                refs,
                ancestors,
            );
        }
    } finally {
        ancestors.delete(obj);
    }
}

/**
 * Collect Attachment.url values (e.g. DiagnosticReport.presentedForm,
 * DocumentReference.content.attachment). The HL7 validator counts these as
 * links when checking that document-bundle entries are interlinked, so a
 * Binary carried in the bundle and referenced only via an attachment URL is
 * still reachable. The walker is type-blind, so attachments are recognised
 * by shape: a `url` string next to at least one Attachment-only sibling —
 * Extension nodes can never carry those siblings, which keeps extension
 * canonical URLs out of the link graph.
 */
export function extractAttachmentUrls(obj: unknown, urls: string[] = []): string[] {
    extractAttachmentUrlsInternal(obj, urls, new WeakSet<object>());
    return urls;
}

const ATTACHMENT_ONLY_SIBLINGS = ['contentType', 'data', 'title', 'creation', 'size', 'hash', 'language'];

function extractAttachmentUrlsInternal(
    obj: unknown,
    urls: string[],
    ancestors: WeakSet<object>,
): void {
    if (!obj || typeof obj !== 'object' || ancestors.has(obj)) return;
    ancestors.add(obj);
    try {
        if (Array.isArray(obj)) {
            for (const item of obj) extractAttachmentUrlsInternal(item, urls, ancestors);
            return;
        }
        const record = obj as Record<string, unknown>;
        if (
            typeof record.url === 'string' && record.url.length > 0 &&
            ATTACHMENT_ONLY_SIBLINGS.some(key => record[key] !== undefined)
        ) {
            urls.push(record.url);
        }
        for (const key of Object.keys(record)) {
            if (key === 'contained') continue;
            extractAttachmentUrlsInternal(record[key], urls, ancestors);
        }
    } finally {
        ancestors.delete(obj);
    }
}

export function extractReferences(obj: unknown, refs: string[] = []): string[] {
    const hits: BundleReferencePath[] = [];
    extractReferencesWithPaths(obj, '', hits);
    refs.push(...hits.map(hit => hit.reference));
    return refs;
}

export function deriveBundleBaseUrl(fullUrl: string): string | null {
    if (!fullUrl || fullUrl.startsWith('urn:')) return null;

    const match = fullUrl.match(/^(https?:\/\/.+\/)[A-Z][a-zA-Z]+\/[^/]+$/);
    if (match) return match[1];

    const lastSlash = fullUrl.lastIndexOf('/');
    if (lastSlash <= 0) return null;
    const secondLast = fullUrl.lastIndexOf('/', lastSlash - 1);
    if (secondLast <= 0) return null;
    return fullUrl.substring(0, secondLast + 1);
}

export function validateBundleFullUrls(
    bundle: unknown,
    bundleType: string | null,
): ValidationIssue[] {
    const issues: ValidationIssue[] = [];
    const entries = getEntries(bundle);
    const seen = new Map<string, number>();

    for (let index = 0; index < entries.length; index++) {
        const entry = toRecord(entries[index]);
        const fullUrl = entry?.fullUrl;
        if (fullUrl === undefined || fullUrl === null) continue;

        const path = `Bundle.entry[${index}].fullUrl`;
        if (typeof fullUrl !== 'string' || fullUrl.length === 0) {
            issues.push(createValidationIssue({
                code: 'structural-bundle-fullurl-invalid',
                path,
                resourceType: 'Bundle',
                customMessage: `${path} must be a non-empty string`,
                severityOverride: 'error',
            }));
            if (fullUrl === '') {
                issues.push(createValidationIssue({
                    code: 'ele-1-violation',
                    path,
                    resourceType: 'Bundle',
                    customMessage: "Constraint failed: ele-1: 'All FHIR elements must have a @value or children'",
                    severityOverride: 'error',
                }));
            }
            continue;
        }

        if (!hasAbsoluteUriScheme(fullUrl)) {
            issues.push(createValidationIssue({
                code: 'structural-bundle-fullurl-not-absolute',
                path,
                resourceType: 'Bundle',
                customMessage: `The fullUrl must be an absolute URL (not '${fullUrl}')`,
                severityOverride: 'error',
            }));
            continue;
        }

        if (fullUrl.includes('/_history/')) {
            issues.push(createValidationIssue({
                code: 'bdl-8-violation',
                path,
                resourceType: 'Bundle',
                customMessage: `bdl-8: fullUrl cannot be a version-specific reference (${fullUrl})`,
                severityOverride: 'error',
            }));
        }

        if (fullUrl.includes('#')) {
            issues.push(createValidationIssue({
                code: 'structural-bundle-fullurl-invalid',
                path,
                resourceType: 'Bundle',
                customMessage: `The fullUrl cannot contain a '#' fragment (${fullUrl})`,
                severityOverride: 'error',
            }));
        }

        if (bundleType === 'history') continue;

        const resource = toRecord(entry?.resource);
        const meta = toRecord(resource?.meta);
        const versionId = getNonEmptyString(meta?.versionId);
        const key = JSON.stringify([fullUrl, versionId ?? null]);
        const firstIndex = seen.get(key);
        if (firstIndex !== undefined) {
            issues.push(createValidationIssue({
                code: 'structural-bundle-fullurl-duplicate',
                path,
                resourceType: 'Bundle',
                customMessage:
                    `Duplicate fullUrl "${fullUrl}" — also appears at ` +
                    `Bundle.entry[${firstIndex}].fullUrl. ` +
                    'fullUrl values must be unique within a Bundle.',
                severityOverride: 'error',
            }));
        } else {
            seen.set(key, index);
        }
    }

    return issues;
}

export function validateBundleEntryIdConsistency(bundle: unknown): ValidationIssue[] {
    const issues: ValidationIssue[] = [];
    const entries = getEntries(bundle);

    for (let index = 0; index < entries.length; index++) {
        const entry = toRecord(entries[index]);
        const fullUrl = getNonEmptyString(entry?.fullUrl);
        const resource = toRecord(entry?.resource);
        const resourceType = getNonEmptyString(resource?.resourceType);
        const resourceId = getNonEmptyString(resource?.id);
        if (!fullUrl || !resourceType) continue;

        const identity = parseRestfulFullUrlIdentity(fullUrl);
        if (!identity) continue;
        if (!resourceId) {
            issues.push(createValidationIssue({
                code: 'bundle-entry-fullurl-id-mismatch',
                path: `Bundle.entry[${index}]`,
                resourceType: 'Bundle',
                customMessage:
                    `The fullUrl '${fullUrl}' looks like a RESTful server URL, ` +
                    'but the resource has no id',
                severityOverride: 'error',
            }));
            continue;
        }
        if (identity.resourceType === resourceType && identity.id === resourceId) continue;

        issues.push(createValidationIssue({
            code: 'bundle-entry-fullurl-id-mismatch',
            path: `Bundle.entry[${index}].fullUrl`,
            resourceType: 'Bundle',
            customMessage:
                `The fullUrl '${fullUrl}' looks like a RESTful server URL, ` +
                'so it must end with the correct type and id ' +
                `(/${resourceType}/${resourceId})`,
            severityOverride: 'error',
        }));
    }

    return issues;
}

// Paging relations describe a position in a result set, so they only mean
// anything where there is one. `searchset` and `history` are paged; every other
// bundle type is a single self-contained payload, and the reference validator
// rejects a paging link there.
const PAGING_LINK_RELATIONS = new Set(['first', 'previous', 'prev', 'next', 'last']);
const UNIQUE_LINK_RELATIONS = new Set(['self', ...PAGING_LINK_RELATIONS]);
const PAGED_BUNDLE_TYPES = new Set(['searchset', 'history']);
const HL7_CANONICAL_STYLESHEET_URL = 'https://hl7.org/fhir/fhir.css';

export function validateBundleLinkRelations(bundle: unknown): ValidationIssue[] {
    const issues: ValidationIssue[] = [];
    const links = getArrayProperty(bundle, 'link');
    const seen = new Map<string, number>();
    const bundleType = getNonEmptyString(toRecord(bundle)?.type);
    // With no declared type there is nothing to judge the relation against, and
    // the missing required element is reported on its own. Stay quiet rather
    // than guess.
    const checkPaging = bundleType !== undefined && !PAGED_BUNDLE_TYPES.has(bundleType);
    const entries = bundleType === 'document' ? getEntries(bundle) : [];

    for (let index = 0; index < links.length; index++) {
        const linkRecord = toRecord(links[index]);
        const relation = getNonEmptyString(linkRecord?.relation);
        if (!relation) continue;

        if (checkPaging && PAGING_LINK_RELATIONS.has(relation)) {
            issues.push(createValidationIssue({
                code: 'bundle-link-relation-prohibited',
                path: `Bundle.link[${index}].relation`,
                resourceType: 'Bundle',
                customMessage:
                    `The link relationship type '${relation}' used in search sets ` +
                    'is prohibited in this context',
                severityOverride: 'error',
            }));
        }

        if (UNIQUE_LINK_RELATIONS.has(relation)) {
            const firstIndex = seen.get(relation);
            if (firstIndex !== undefined) {
                issues.push(createValidationIssue({
                    code: 'bundle-link-relation-duplicate',
                    path: `Bundle.link[${index}].relation`,
                    resourceType: 'Bundle',
                    customMessage:
                        `The link relationship type '${relation}' can only occur once ` +
                        `(first used at Bundle.link[${firstIndex}].relation)`,
                    severityOverride: 'error',
                }));
            } else {
                seen.set(relation, index);
            }
        }

        if (bundleType === 'document' && relation === 'stylesheet') {
            issues.push(...validateDocumentStylesheetLink(linkRecord?.url, index, entries));
        }
    }

    return issues;
}

function validateDocumentStylesheetLink(
    rawUrl: unknown,
    index: number,
    entries: unknown[],
): ValidationIssue[] {
    const url = getNonEmptyString(rawUrl);
    if (!url) return [];
    const path = `Bundle.link[${index}].url`;
    if (/^https?:\/\//i.test(url)) {
        if (url === HL7_CANONICAL_STYLESHEET_URL) return [];
        const issues: ValidationIssue[] = [createValidationIssue({
            code: 'bundle-stylesheet-external',
            path,
            resourceType: 'Bundle',
            customMessage: `External Stylesheets other than ${HL7_CANONICAL_STYLESHEET_URL} SHOULD not be used`,
            severityOverride: 'warning',
        })];
        if (!/^https:\/\//i.test(url)) {
            issues.push(createValidationIssue({
                code: 'bundle-stylesheet-insecure',
                path,
                resourceType: 'Bundle',
                customMessage: 'The stylesheet reference is not secure',
                severityOverride: 'warning',
            }));
        }
        return issues;
    }

    const firstFullUrl = getNonEmptyString(toRecord(entries[0])?.fullUrl);
    const base = firstFullUrl && !firstFullUrl.startsWith('urn:') ? deriveBundleBaseUrl(firstFullUrl) : undefined;
    const resolvedUrl = base ? `${base}${url}` : undefined;
    const resolvesInBundle = entries.some(entry => {
        const entryRecord = toRecord(entry);
        const fullUrl = getNonEmptyString(entryRecord?.fullUrl);
        if (fullUrl && (fullUrl === url || (resolvedUrl !== undefined && fullUrl === resolvedUrl))) {
            return true;
        }
        const resource = toRecord(entryRecord?.resource);
        const resourceType = getNonEmptyString(resource?.resourceType);
        const resourceId = getNonEmptyString(resource?.id);
        return Boolean(resourceType && resourceId && `${resourceType}/${resourceId}` === url);
    });
    if (resolvesInBundle) return [];
    return [createValidationIssue({
        code: 'bundle-stylesheet-not-found',
        path,
        resourceType: 'Bundle',
        customMessage: 'The stylesheet reference could not be resolved in this bundle',
        severityOverride: 'error',
    })];
}

export function bundleHasDuplicateEntryIds(bundle: unknown): boolean {
    const seen = new Set<string>();
    for (const value of getEntries(bundle)) {
        const id = getNonEmptyString(toRecord(value)?.id);
        if (!id) continue;
        if (seen.has(id)) return true;
        seen.add(id);
    }
    return false;
}

export function detectDuplicateBundleEntries(bundle: unknown): ValidationIssue[] {
    const issues: ValidationIssue[] = [];
    const entries = getEntries(bundle);
    const seen = new Map<string, number>();

    for (let index = 0; index < entries.length; index++) {
        const entry = toRecord(entries[index]);
        const resource = toRecord(entry?.resource);
        const resourceType = getNonEmptyString(resource?.resourceType);
        const resourceId = getNonEmptyString(resource?.id);
        if (!resourceType || !resourceId) continue;

        const fullUrl = getNonEmptyString(entry?.fullUrl);
        const versionId = getNonEmptyString(toRecord(resource?.meta)?.versionId);
        const logical = `${resourceType}/${resourceId}`;
        // Entries with distinct fullUrls identify distinct server-base resources even if id matches.
        const key = JSON.stringify([fullUrl ?? null, logical, versionId ?? null]);
        const firstIndex = seen.get(key);
        if (firstIndex !== undefined) {
            issues.push(createValidationIssue({
                code: 'bundle-duplicate-entry',
                path: `Bundle.entry[${index}]`,
                resourceType: 'Bundle',
                customMessage:
                    `Duplicate entry: ${logical} appears at entry[${firstIndex}] ` +
                    `and entry[${index}].`,
                severityOverride: 'error',
            }));
        } else {
            seen.set(key, index);
        }
    }

    return issues;
}

function getEntries(bundle: unknown): unknown[] {
    return getArrayProperty(bundle, 'entry');
}

function getArrayProperty(value: unknown, key: string): unknown[] {
    const property = toRecord(value)?.[key];
    return Array.isArray(property) ? property : [];
}

function toRecord(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown>
        : undefined;
}

function getNonEmptyString(value: unknown): string | undefined {
    return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function hasAbsoluteUriScheme(value: string): boolean {
    return /^[a-z][a-z0-9+.-]*:/i.test(value);
}

// Java parity (BUNDLE_ENTRY_URL_MATCHES_TYPE_ID): a fullUrl only "looks
// RESTful" when its final segments are a known resource type followed by a
// syntactically valid FHIR id. Anything else — IG page links such as
// https://profiles.ihe.net/ITI/PDQm/Patient-ex-patient.html, or ids with
// characters outside the FHIR id grammar — is out of scope for the check.
const FHIR_ID_SEGMENT_PATTERN = /^[A-Za-z0-9\-.]{1,64}$/;

function parseRestfulFullUrlIdentity(
    fullUrl: string,
): { resourceType: string; id: string } | null {
    if (!fullUrl.startsWith('http://') && !fullUrl.startsWith('https://')) {
        return null;
    }

    const match = fullUrl.match(/\/([A-Z][a-zA-Z]+)\/([^/?#]+)$/);
    if (!match) return null;
    if (!KNOWN_FHIR_RESOURCE_TYPES.has(match[1])) return null;
    if (!FHIR_ID_SEGMENT_PATTERN.test(match[2])) return null;

    return {
        resourceType: match[1],
        id: match[2],
    };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function createVersionedTypeIdWarnings(params: {
  matches: string[];
  matchCount: number;
  ref: string;
  unversioned: string;
  sourceFullUrl: string | undefined;
  fullTarget: string;
  issuePath: string;
}): ValidationIssue[] {
  const { matches, matchCount, ref, unversioned, sourceFullUrl, fullTarget, issuePath } = params;
  const issues: ValidationIssue[] = [];

  issues.push(createValidationIssue({
    code: 'required',
    path: issuePath,
    resourceType: 'Bundle',
    customMessage:
      `The bundle contains no match for ${fullTarget} ` +
      'by the rules of Bundle reference resolution, but it has multiple resources ' +
      `that match ${ref} by resource type and id`,
    severityOverride: 'warning',
  }));

  const count = Math.max(matches.length, matchCount || 0);
  for (let matchIndex = 0; matchIndex < count; matchIndex++) {
    const matchedFullUrl = matches[matchIndex] || `${unversioned} (source: ${sourceFullUrl ?? ''})`;
    issues.push(createValidationIssue({
      code: 'required',
      path: issuePath,
      resourceType: 'Bundle',
      customMessage:
        `Entry ${matchIndex + 1} matches the reference ${ref} by type and id ` +
        `but its fullUrl ${matchedFullUrl} does not match the full target URL ` +
        `${fullTarget} by Bundle resolution rules`,
      severityOverride: 'warning',
    }));
  }

  return issues;
}

export function createAmbiguousTypeIdWarnings(params: {
  entries: unknown[];
  matches: number[];
  ref: string;
  issuePath: string;
  fullTarget: string;
}): ValidationIssue[] {
  const { entries, matches, ref, issuePath, fullTarget } = params;
  const issues: ValidationIssue[] = [
    createValidationIssue({
      code: 'required',
      path: issuePath,
      resourceType: 'Bundle',
      customMessage:
        `The bundle contains no match for ${fullTarget} ` +
        'by the rules of Bundle reference resolution, but it has multiple resources ' +
        `that match ${ref} by resource type and id`,
      details: {
        ambiguityKind: 'summary',
        matchedCount: matches.length,
        targetUrl: fullTarget,
      },
      severityOverride: 'warning',
    }),
  ];

  for (let i = 0; i < matches.length; i++) {
    const matchedEntryIndex = matches[i];
    const entry = entries[matchedEntryIndex];
    const matchedFullUrl = isRecord(entry) && typeof entry.fullUrl === 'string' && entry.fullUrl.length > 0
      ? entry.fullUrl
      : '(no fullUrl)';
    issues.push(createValidationIssue({
      code: 'required',
      path: issuePath,
      resourceType: 'Bundle',
      customMessage:
        `Entry ${i + 1} matches the reference ${ref} by type and id ` +
        `but its fullUrl ${matchedFullUrl} does not match the full target URL ` +
        `${fullTarget} by Bundle resolution rules`,
      details: {
        ambiguityKind: 'entry',
        matchedEntryIndex,
        matchedFullUrl,
      },
      severityOverride: 'warning',
    }));
  }

  return issues;
}
