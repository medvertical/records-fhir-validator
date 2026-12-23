import type { ValidationIssue } from '@records-fhir/validation-types';
import { createValidationIssue } from '../issues/index.js';
import { logger } from '../logger.js';
import { BundleReferenceResolver } from '../reference/index.js';
import { KNOWN_FHIR_RESOURCE_TYPES } from '../reference/reference-resource-types.js';
import { createSafeValidationFailureMessage } from '../utils/sensitive-logging-metadata.js';
import { validateBundleCrossEntryReferences } from './bundle-cross-entry-references.js';
import { bundleHasDuplicateEntryIds, detectDuplicateBundleEntries, extractReferencesWithPaths, validateBundleEntryIdConsistency, validateBundleFullUrls, validateBundleLinkRelations } from './bundle-entry-rules.js';
import { validateBundleReachability } from './bundle-reachability.js';

export function validateSearchsetBundle(bundle: unknown, entries: unknown[]): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const bundleRecord = asRecord(bundle) ?? {};

  if (bundleRecord.total === undefined) {
    issues.push(createValidationIssue({
      code: 'bundle-searchset-missing-total',
      path: 'Bundle',
      resourceType: 'Bundle',
      customMessage: 'Searchset Bundle should have total element',
      severityOverride: 'warning',
    }));
  }

  const links = Array.isArray(bundleRecord.link) ? bundleRecord.link : [];
  const selfLink = links.map(asRecord).find(link => link?.relation === 'self');
  if (!selfLink) {
    issues.push(createValidationIssue({
      code: 'bundle-searchset-missing-self-link',
      path: 'Bundle',
      resourceType: 'Bundle',
      customMessage: 'SearchSet Bundles should have a self link that specifies what the search was',
      severityOverride: 'warning',
    }));

    if (entries.some(entry => !asRecord(asRecord(entry)?.search)?.mode)) {
      issues.push(createValidationIssue({
        code: 'bundle-searchset-missing-search-mode',
        path: 'Bundle',
        resourceType: 'Bundle',
        customMessage: 'SearchSet bundles should have search modes on the entries',
        severityOverride: 'warning',
      }));
    }
  }

  const expectedTypes = parseSearchSelfLinkTypes(typeof selfLink?.url === 'string' ? selfLink.url : '');

  for (let i = 0; i < entries.length; i++) {
    const entry = asRecord(entries[i]);
    const mode = asRecord(entry?.search)?.mode;
    const res = asRecord(entry?.resource);
    if (!res) continue;
    const resourceType = typeof res.resourceType === 'string' ? res.resourceType : undefined;

    if ((mode === 'match' || mode === 'include') && !res.id) {
      issues.push(createValidationIssue({
        code: 'bundle-searchset-entry-missing-id',
        path: `Bundle.entry[${i}].resource`,
        resourceType: 'Bundle',
        customMessage: 'Search results must have ids',
        severityOverride: 'error',
      }));
    }

    if (mode === 'outcome' && resourceType && resourceType !== 'OperationOutcome') {
      issues.push(createValidationIssue({
        code: 'bundle-searchset-outcome-wrong-type',
        path: `Bundle.entry[${i}].resource`,
        resourceType: 'Bundle',
        customMessage: `This is not an OperationOutcome (${resourceType})`,
        severityOverride: 'error',
      }));
    }

    issues.push(...checkEntryTypeMatchesSearch(expectedTypes, resourceType, mode, i));
  }

  return issues;
}

/**
 * Per FHIR search semantics only `mode=match` entries must be of the searched
 * type — `_include`/`_revinclude` entries (mode=include) may be any resource
 * type. An absent mode leaves the entry's role unknown, so the mismatch is
 * only a warning (HL7 validator parity: BUNDLE_SEARCH_ENTRY_WRONG_RESOURCE_TYPE_NO_MODE).
 */
function checkEntryTypeMatchesSearch(
  expectedTypes: string[],
  resourceType: string | undefined,
  mode: unknown,
  entryIndex: number,
): ValidationIssue[] {
  if (expectedTypes.length === 0 || !resourceType || expectedTypes.includes(resourceType)) {
    return [];
  }
  if (mode !== 'match' && mode !== undefined) return [];

  const modeHint = mode === undefined ? '(is a search mode needed?) ' : '';
  return [createValidationIssue({
    code: 'bundle-searchset-entry-wrong-type',
    path: `Bundle.entry[${entryIndex}].resource`,
    resourceType: 'Bundle',
    customMessage:
      `This is not a matching resource type for the specified search ` +
      `${modeHint}(${resourceType} expecting [${expectedTypes.join(', ')}])`,
    severityOverride: mode === 'match' ? 'error' : 'warning',
  })];
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function parseSearchSelfLinkTypes(url: string): string[] {
  if (!url) return [];
  const queryIdx = url.indexOf('?');
  const path = queryIdx >= 0 ? url.slice(0, queryIdx) : url;
  const query = queryIdx >= 0 ? url.slice(queryIdx + 1) : '';

  // As in the reference validator, the path names the searched type only when
  // it ends in a resource type (`…/Bundle/MATCHOperationResponse` does not);
  // otherwise `_type` may name it.
  const pathSegments = path.split('/').filter(Boolean);
  const last = pathSegments[pathSegments.length - 1];
  if (last && KNOWN_FHIR_RESOURCE_TYPES.has(last)) return [last];

  const types: string[] = [];
  for (const part of query.split('&')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const key = part.slice(0, eq);
    if (key !== '_type') continue;
    const rawValue = part.slice(eq + 1);
    let value: string;
    try {
      value = decodeURIComponent(rawValue);
    } catch {
      value = rawValue;
    }
    for (const t of value.split(',')) {
      const trimmed = t.trim();
      if (KNOWN_FHIR_RESOURCE_TYPES.has(trimmed) && !types.includes(trimmed)) {
        types.push(trimmed);
      }
    }
  }

  return types;
}

export function getBundleEntries(bundle: Record<string, unknown>): unknown[] {
  return Array.isArray(bundle.entry) ? bundle.entry : [];
}

export function toBundleRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export function displayValue(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.length > 0 ? value : fallback;
}

export function validateBundleTypeRules(
  bundle: Record<string, unknown>,
  bundleType: string,
): ValidationIssue[] {
  const entries = getBundleEntries(bundle);
  const firstResource = toBundleRecord(toBundleRecord(entries[0])?.resource);
  if (bundleType === 'searchset') return validateSearchsetBundle(bundle, entries);
  if (bundleType === 'history' && bundle.total === undefined) {
    return [issue('bundle-history-missing-total', 'Bundle', 'History Bundle should have total element', 'warning')];
  }
  if (bundleType === 'message' && firstResource?.resourceType !== 'MessageHeader') {
    return [issue(
      'bundle-message-first-entry-not-messageheader',
      'Bundle.entry[0].resource',
      `Message Bundle SHALL have a MessageHeader as the first entry (R4 bdl-12). Found ${displayValue(firstResource?.resourceType, '(no resource)')} instead.`,
    )];
  }
  if (bundleType !== 'document') return [];

  const issues: ValidationIssue[] = [];
  const identifier = toBundleRecord(bundle.identifier);
  if (!isNonEmptyString(identifier?.system) || !isNonEmptyString(identifier?.value)) {
    issues.push(issue(
      'bdl-9-violation',
      'Bundle.identifier',
      'bdl-9: Document Bundle SHALL have an identifier with both system and value',
    ));
  }
  if (!isNonEmptyString(bundle.timestamp)) {
    issues.push(issue('bdl-10-violation', 'Bundle.timestamp', 'bdl-10: Document Bundle SHALL have a timestamp'));
  }
  if (firstResource?.resourceType !== 'Composition') {
    issues.push(issue(
      'bundle-document-first-entry-not-composition',
      'Bundle.entry[0].resource',
      `Document Bundle SHALL have a Composition as the first entry (R4 bdl-11). Found ${displayValue(firstResource?.resourceType, '(no resource)')} instead.`,
    ));
  }
  return issues;
}

const RESPONSE_BUNDLE_TYPES = new Set(['batch-response', 'transaction-response']);
const QUERY_RESULT_BUNDLE_TYPES = new Set(['searchset', 'history']);

export function validateBundleFullUrlPresence(
  bundle: Record<string, unknown>,
  bundleType: string | null,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const isResponse = bundleType !== null && RESPONSE_BUNDLE_TYPES.has(bundleType);
  // "The fullUrl element SHALL have a value" in R4 and R5 alike. R5 exempts
  // the results of a search or history, so those only draw a warning; the
  // reference validator requires no fullUrl in a transaction or batch
  // response, whose entries report their outcome instead.
  const mandatory = bundleType !== null && !QUERY_RESULT_BUNDLE_TYPES.has(bundleType);
  // The reference validator resolves references against the entry's fullUrl
  // in every Bundle; only responses may carry unanchored relative references.
  const anchorsReferences = bundleType !== null && !isResponse;
  for (const [index, value] of getBundleEntries(bundle).entries()) {
    const entry = toBundleRecord(value);
    const resource = toBundleRecord(entry?.resource);
    if (!entry || !resource || (entry.fullUrl !== undefined && entry.fullUrl !== null)) continue;
    const resourceType = displayValue(resource.resourceType, 'unknown');
    // "The fullUrl element SHALL have a value except that: fullUrl can be
    // empty on a POST" — the entry creates the resource, so there is no URL
    // for it yet. A relative reference inside it is still unanchored, which is
    // reported below on its own.
    if (!isResponse && !createsTheResource(entry)) {
      issues.push(issue(
        'bundle-entry-missing-fullurl',
        `Bundle.entry[${index}].fullUrl`,
        mandatory
          ? `Entry[${index}] (${resourceType}) must have a fullUrl in a ${bundleType} Bundle`
          : `Entry[${index}] (${resourceType}) should have a fullUrl`,
        mandatory ? 'error' : 'warning',
      ));
    }
    if (anchorsReferences) issues.push(...relativeReferenceIssues(resource, index));
  }
  if (anchorsReferences) issues.push(...bundleLevelRelativeReferenceIssues(bundle));
  return issues;
}

/**
 * A reference on the Bundle itself (Bundle.identifier.assigner) sits in no
 * entry, so it has no fullUrl to resolve against either; the reference
 * validator reports it like one inside an entry without fullUrl. Signatures
 * are exempt there.
 */
function bundleLevelRelativeReferenceIssues(bundle: Record<string, unknown>): ValidationIssue[] {
  const { entry: _entries, signature: _signature, ...ownElements } = bundle;
  const references: Array<{ reference: string; path: string }> = [];
  extractReferencesWithPaths(ownElements, '', references);
  return references
    .filter(({ reference }) => isUnanchoredRelativeReference(reference))
    .map(({ path }) => issue(
      'bundle-entry-missing-fullurl-relative-ref',
      `Bundle.${path}`,
      'Relative Reference appears inside Bundle whose entry is missing a fullUrl',
    ));
}

function isUnanchoredRelativeReference(reference: string): boolean {
  return Boolean(reference)
    && !reference.startsWith('#')
    && !reference.startsWith('urn:')
    && !/^https?:\/\//.test(reference)
    && !reference.includes('?');
}

function createsTheResource(entry: Record<string, unknown>): boolean {
  const request = toBundleRecord(entry.request);
  return typeof request?.method === 'string' && request.method.toUpperCase() === 'POST';
}

function relativeReferenceIssues(resource: Record<string, unknown>, entryIndex: number): ValidationIssue[] {
  const references: Array<{ reference: string; path: string }> = [];
  extractReferencesWithPaths(resource, '', references);
  return references
    .filter(({ reference }) => isUnanchoredRelativeReference(reference))
    .map(({ path }) => issue(
      'bundle-entry-missing-fullurl-relative-ref',
      path ? `Bundle.entry[${entryIndex}].resource.${path}` : `Bundle.entry[${entryIndex}].resource`,
      'Relative Reference appears inside Bundle whose entry is missing a fullUrl',
    ));
}

function issue(
  code: string,
  path: string,
  message: string,
  severity: 'error' | 'warning' = 'error',
): ValidationIssue {
  return createValidationIssue({
    code,
    path,
    resourceType: 'Bundle',
    customMessage: message,
    severityOverride: severity,
  });
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

const NARRATIVE_LINK_URL = 'http://hl7.org/fhir/StructureDefinition/narrativeLink';

/** Validate resource-to-narrative fragment links across Bundle entries. */
export function validateBundleNarrativeLinks(bundle: unknown): ValidationIssue[] {
  if (!isRecord(bundle) || !Array.isArray(bundle.entry)) return [];
  const entries = bundle.entry;
  const resourcesByFullUrl = new Map<string, Record<string, unknown>>();
  for (const entry of entries) {
    if (!isRecord(entry) || typeof entry.fullUrl !== 'string' || !isRecord(entry.resource)) continue;
    resourcesByFullUrl.set(entry.fullUrl, entry.resource);
  }

  const issues: ValidationIssue[] = [];
  for (const entry of entries) {
    if (!isRecord(entry) || !isRecord(entry.resource) || !Array.isArray(entry.resource.extension)) continue;
    for (const extension of entry.resource.extension) {
      if (!isRecord(extension) || extension.url !== NARRATIVE_LINK_URL) continue;
      const link = typeof extension.valueUrl === 'string'
        ? extension.valueUrl
        : typeof extension.valueUri === 'string'
          ? extension.valueUri
          : undefined;
      if (!link) continue;
      const separator = link.lastIndexOf('#');
      if (separator <= 0 || separator === link.length - 1) continue;
      const targetUrl = link.slice(0, separator);
      const fragment = link.slice(separator + 1);
      const targetResource = resourcesByFullUrl.get(targetUrl);
      const matches = targetResource ? countNarrativeIdMatches(targetResource, fragment) : 0;

      if (matches === 0) {
        issues.push(createValidationIssue({
          code: 'bundle-narrative-link-target-not-found',
          path: 'Bundle',
          resourceType: 'Bundle',
          customMessage: `Can't find narrative fragment '${fragment}' in bundle resource '${targetUrl}'`,
          severityOverride: 'error',
          details: { link, targetUrl, fragment },
        }));
      } else if (matches > 1) {
        issues.push(createValidationIssue({
          code: 'bundle-narrative-link-target-ambiguous',
          path: 'Bundle',
          resourceType: 'Bundle',
          customMessage: `Found ${matches} matches for narrative fragment '${fragment}' in bundle resource '${targetUrl}'`,
          severityOverride: 'error',
          details: { link, targetUrl, fragment, matchCount: matches },
        }));
      }
    }
  }
  return issues;
}

function countNarrativeIdMatches(resource: Record<string, unknown>, targetId: string): number {
  let matches = 0;
  const visited = new WeakSet<object>();
  const stack: unknown[] = [resource];
  while (stack.length > 0 && matches <= 1) {
    const value = stack.pop();
    if (!value || typeof value !== 'object' || visited.has(value)) continue;
    visited.add(value);
    if (Array.isArray(value)) {
      stack.push(...value);
      continue;
    }
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (key === 'div' && typeof child === 'string') {
        matches += countIdAttributes(child, targetId);
      } else if (child && typeof child === 'object') {
        stack.push(child);
      }
    }
  }
  return matches;
}

function countIdAttributes(div: string, targetId: string): number {
  let matches = 0;
  const scannable = div
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '');
  const tagPattern = /<(?!\/|!|\?)[A-Za-z][A-Za-z0-9:.-]*\b[^>]*>/g;
  for (const tag of scannable.match(tagPattern) ?? []) {
    const id = tag.match(/\bid\s*=\s*(["'])([^"']+)\1/i)?.[2];
    if (id === targetId) matches++;
  }
  return matches;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export type EntryResourceValidator = (
  resource: Record<string, unknown>,
  entryIndex: number,
) => Promise<ValidationIssue[]>;

export async function validateBundleEntryResources(
  bundle: Record<string, unknown>,
  validator: EntryResourceValidator,
): Promise<ValidationIssue[]> {
  const issues: ValidationIssue[] = [];
  for (const [index, entry] of getBundleEntries(bundle).entries()) {
    const resource = toBundleRecord(toBundleRecord(entry)?.resource);
    if (typeof resource?.resourceType !== 'string') continue;
    try {
      const entryIssues = await validator(resource, index);
      if (!Array.isArray(entryIssues)) throw new Error('Entry validator returned a malformed issue list');
      issues.push(...entryIssues.map(issue => ({
        ...issue,
        path: issue.path
          ? `Bundle.entry[${index}].resource.${issue.path}`
          : `Bundle.entry[${index}].resource`,
      })));
    } catch {
      logger.warn('[BundleValidator] Bundle entry validation failed', {
        entryIndex: index,
        entryResourceType: resource.resourceType,
      });
      issues.push(createValidationIssue({
        code: 'bundle-entry-validation-error',
        path: `Bundle.entry[${index}].resource`,
        resourceType: 'Bundle',
        aspectOverride: 'profile',
        customMessage: createSafeValidationFailureMessage(`Bundle entry[${index}] validation`),
        severityOverride: 'error',
        details: { entryIndex: index, entryResourceType: resource.resourceType },
      }));
    }
  }
  return issues;
}

interface BundleStructureIssue {
  code: string;
  message: string;
  severity: 'error' | 'warning' | 'info';
  path?: string;
  entryIndex?: number;
}

export interface BundleValidationResolver {
  getBundleType(bundle: unknown): string | null;
  validateBundleStructure(bundle: unknown): BundleStructureIssue[];
}

export async function validateBundleRules(
  bundle: Record<string, unknown>,
  resolver: BundleValidationResolver,
  entryValidator?: EntryResourceValidator,
  fhirVersion: 'R4' | 'R5' | 'R6' = 'R4',
): Promise<ValidationIssue[]> {
  const issues = structureIssues(bundle, resolver);
  const bundleType = resolver.getBundleType(bundle);
  if (bundleType) issues.push(...validateBundleTypeRules(bundle, bundleType));
  const strictReferences = bundleHasDuplicateEntryIds(bundle);
  if (bundleType === 'document' || bundleType === 'message') {
    issues.push(...validateBundleReachability(bundle, bundleType, strictReferences, fhirVersion));
  }
  issues.push(
    ...validateBundleCrossEntryReferences(bundle, bundleType, strictReferences),
    ...detectDuplicateBundleEntries(bundle),
    ...validateBundleFullUrlPresence(bundle, bundleType),
    ...validateBundleFullUrls(bundle, bundleType),
    ...validateBundleEntryIdConsistency(bundle),
    ...validateBundleLinkRelations(bundle),
    ...validateBundleNarrativeLinks(bundle),
  );
  if (entryValidator) issues.push(...await validateBundleEntryResources(bundle, entryValidator));
  return issues;
}

function structureIssues(
  bundle: Record<string, unknown>,
  resolver: BundleValidationResolver,
): ValidationIssue[] {
  return resolver.validateBundleStructure(bundle).map(issue => createValidationIssue({
    code: issue.code,
    path: issue.path ?? (issue.entryIndex !== undefined ? `Bundle.entry[${issue.entryIndex}]` : 'Bundle'),
    resourceType: 'Bundle',
    customMessage: issue.message,
    severityOverride: issue.severity,
  }));
}

export class BundleValidator {
  constructor(
    private readonly bundleResolver: BundleValidationResolver = new BundleReferenceResolver(),
  ) {}

  async validateBundle(
    resource: unknown,
    entryValidator?: EntryResourceValidator,
    fhirVersion: 'R4' | 'R5' | 'R6' = 'R4',
  ): Promise<ValidationIssue[]> {
    const bundle = toBundleRecord(resource);
    if (bundle?.resourceType !== 'Bundle') return [];
    const issues: ValidationIssue[] = [];
    logger.debug('[BundleValidator] Validating Bundle structure and references');
    try {
      issues.push(...await validateBundleRules(bundle, this.bundleResolver, entryValidator, fhirVersion));
      logger.debug(`[BundleValidator] Found ${issues.length} issues in Bundle`);
    } catch {
      issues.push(handleBundleValidationFailure());
    }
    return issues;
  }
}

function handleBundleValidationFailure(): ValidationIssue {
  logger.error('[BundleValidator] Bundle validation failed');
  return createValidationIssue({
    code: 'bundle-validation-error',
    path: 'Bundle',
    resourceType: 'Bundle',
    customMessage: createSafeValidationFailureMessage('Bundle validation'),
    severityOverride: 'error',
  });
}
