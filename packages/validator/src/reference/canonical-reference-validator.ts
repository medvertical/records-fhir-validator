import { classifyReferenceRequestFailure, parseReference } from './reference-type-extractor.js';

export type CanonicalResourceType =
  | 'StructureDefinition'
  | 'ValueSet'
  | 'CodeSystem'
  | 'ConceptMap'
  | 'SearchParameter'
  | 'CapabilityStatement'
  | 'OperationDefinition'
  | 'NamingSystem'
  | 'ImplementationGuide'
  | 'Questionnaire'
  | 'PlanDefinition'
  | 'Measure'
  | 'Library'
  | 'ActivityDefinition'
  | 'ChargeItemDefinition'
  | 'EventDefinition'
  | 'MessageDefinition'
  | 'CompartmentDefinition'
  | 'GraphDefinition'
  | 'ExampleScenario'
  | 'ObservationDefinition'
  | 'SpecimenDefinition'
  | 'StructureMap'
  | 'TerminologyCapabilities'
  | 'TestPlan';

export const CANONICAL_RESOURCE_TYPES = new Set<CanonicalResourceType>([
  'StructureDefinition',
  'ValueSet',
  'CodeSystem',
  'ConceptMap',
  'SearchParameter',
  'CapabilityStatement',
  'OperationDefinition',
  'NamingSystem',
  'ImplementationGuide',
  'Questionnaire',
  'PlanDefinition',
  'Measure',
  'Library',
  'ActivityDefinition',
  'ChargeItemDefinition',
  'EventDefinition',
  'MessageDefinition',
  'CompartmentDefinition',
  'GraphDefinition',
  'ExampleScenario',
  'ObservationDefinition',
  'SpecimenDefinition',
  'StructureMap',
  'TerminologyCapabilities',
  'TestPlan',
]);

export function isCanonicalResourceType(
  value: string,
): value is CanonicalResourceType {
  return CANONICAL_RESOURCE_TYPES.has(value as CanonicalResourceType);
}

export const CANONICAL_URL_PATTERN = /^https?:\/\/.+/;
export const CANONICAL_URN_PATTERN = /^urn:[a-z0-9][a-z0-9-]{0,31}:.+/i;

export const CANONICAL_FIELDS = [
  'url',
  'profile',
  'targetProfile',
  'system',
  'valueSet',
  'instantiatesCanonical',
  'instantiatesUri',
  'derivedFrom',
  'basedOn',
  'partOf',
];

export const COMMON_CANONICAL_BASE_URLS: Record<string, string> = {
  'hl7.org': 'http://hl7.org/fhir',
  'fhir.org': 'http://fhir.org',
  'nictiz.nl': 'http://nictiz.nl/fhir',
  'simplifier.net': 'http://simplifier.net',
  'medizininformatik-initiative.de': 'https://www.medizininformatik-initiative.de/fhir',
  'gematik.de': 'https://gematik.de/fhir',
  'kbv.de': 'https://fhir.kbv.de',
};

export interface CanonicalReferenceInfo {
  canonical: string;
  baseUrl: string;
  version?: string;
  expectedResourceType?: CanonicalResourceType;
  isValidFormat: boolean;
  isConformanceResource: boolean;
}

export function parseCanonicalReference(canonical: string): CanonicalReferenceInfo {
  const trimmed = canonical.trim();
  const separator = trimmed.indexOf('|');
  const hasMultipleSeparators = separator >= 0 && trimmed.indexOf('|', separator + 1) >= 0;
  const baseUrl = separator >= 0 ? trimmed.slice(0, separator) : trimmed;
  const version = separator >= 0 ? trimmed.slice(separator + 1) : undefined;
  const hasValidVersion = separator < 0 || Boolean(version && !/\s/.test(version));

  return {
    canonical: trimmed,
    baseUrl,
    version: version || undefined,
    isValidFormat:
      !hasMultipleSeparators && hasValidVersion && isValidCanonicalFormat(baseUrl),
    isConformanceResource: isConformanceResourceUrl(baseUrl),
  };
}

export function extractCanonicalResourceType(url: string): CanonicalResourceType | null {
  for (const resourceType of CANONICAL_RESOURCE_TYPES) {
    if (url.includes(`/${resourceType}/`)) return resourceType;
  }
  return null;
}

export function matchesCanonicalPattern(canonicalBase: string, pattern: string): boolean {
  if (!pattern.includes('*')) return canonicalBase.includes(pattern);

  const segments = pattern.split('*');
  const first = segments[0];
  if (first && !canonicalBase.startsWith(first)) return false;

  let cursor = first.length;
  for (let index = 1; index < segments.length - 1; index += 1) {
    const segment = segments[index];
    if (!segment) continue;
    const matchIndex = canonicalBase.indexOf(segment, cursor);
    if (matchIndex < 0) return false;
    cursor = matchIndex + segment.length;
  }

  const last = segments.at(-1) ?? '';
  return !last || (
    canonicalBase.endsWith(last)
    && canonicalBase.length - last.length >= cursor
  );
}

function isValidCanonicalFormat(url: string): boolean {
  if (!url || /\s/.test(url)) return false;
  if (CANONICAL_URN_PATTERN.test(url)) return true;

  try {
    const parsed = new URL(url);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:')
      && Boolean(parsed.hostname)
      && !parsed.username
      && !parsed.password;
  } catch {
    return false;
  }
}

function isConformanceResourceUrl(url: string): boolean {
  if (extractCanonicalResourceType(url)) return true;
  const normalized = url.toLowerCase();
  return normalized.includes('/fhir/') && (
    normalized.includes('profile')
    || normalized.includes('extension')
    || normalized.includes('valueset')
    || normalized.includes('codesystem')
  );
}

interface CanonicalReferenceInfoLike {
  isValidFormat: boolean;
}

export function extractCanonicalUrlsFromResource<T extends CanonicalReferenceInfoLike>(
  resource: unknown,
  parseCanonicalUrl: (canonical: string) => T,
): T[] {
  const canonicals: T[] = [];
  extractFromObject(resource, parseCanonicalUrl, canonicals);
  return canonicals;
}

function extractFromObject<T extends CanonicalReferenceInfoLike>(
  obj: unknown,
  parseCanonicalUrl: (canonical: string) => T,
  canonicals: T[],
): void {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return;
  }
  const record = obj as Record<string, unknown>;

  for (const field of CANONICAL_FIELDS) {
    const value = record[field];

    if (value && typeof value === 'string') {
      addCanonicalIfValid(value, parseCanonicalUrl, canonicals);
    }

    if (Array.isArray(value)) {
      value.forEach((item) => {
        if (typeof item === 'string') {
          addCanonicalIfValid(item, parseCanonicalUrl, canonicals);
        }
      });
    }
  }

  for (const value of Object.values(record)) {
    if (Array.isArray(value)) {
      value.forEach((item) => extractFromObject(item, parseCanonicalUrl, canonicals));
    } else if (value && typeof value === 'object') {
      extractFromObject(value, parseCanonicalUrl, canonicals);
    }
  }
}

function addCanonicalIfValid<T extends CanonicalReferenceInfoLike>(
  value: string,
  parseCanonicalUrl: (canonical: string) => T,
  canonicals: T[],
): void {
  const canonicalInfo = parseCanonicalUrl(value);
  if (canonicalInfo.isValidFormat) {
    canonicals.push(canonicalInfo);
  }
}

export interface CanonicalValidationResult {
  isValid: boolean;
  severity: 'error' | 'warning' | 'info';
  message: string;
  canonicalInfo?: CanonicalReferenceInfo;
  details?: Record<string, unknown>;
}

export interface CanonicalResolutionResult {
  found: boolean;
  resource?: unknown;
  errorMessage?: string;
  source?: 'local' | 'registry' | 'remote';
}

export class CanonicalReferenceValidator {
  parseCanonicalUrl(canonical: string): CanonicalReferenceInfo {
    return parseCanonicalReference(canonical);
  }

  validateCanonicalUrl(
    canonical: string,
    expectedResourceType?: CanonicalResourceType
  ): CanonicalValidationResult {
    const canonicalInfo = this.parseCanonicalUrl(canonical);

    if (!canonicalInfo.isValidFormat) {
      return {
        isValid: false,
        severity: 'error',
        message: `Invalid canonical URL format: ${canonical}`,
        canonicalInfo,
        details: {
          expectedFormat: 'http://example.com/path or urn:...',
        },
      };
    }

    if (!canonicalInfo.isConformanceResource) {
      return {
        isValid: false,
        severity: 'warning',
        message: `URL does not appear to reference a conformance resource: ${canonical}`,
        canonicalInfo,
        details: {
          hint: 'Canonical URLs typically reference StructureDefinition, ValueSet, CodeSystem, etc.',
        },
      };
    }

    if (expectedResourceType) {
      const actualType = this.extractResourceTypeFromUrl(canonicalInfo.baseUrl);
      if (actualType && actualType !== expectedResourceType) {
        return {
          isValid: false,
          severity: 'error',
          message: `Expected ${expectedResourceType} but URL references ${actualType}`,
          canonicalInfo,
          details: {
            expected: expectedResourceType,
            actual: actualType,
          },
        };
      }
    }

    return {
      isValid: true,
      severity: 'info',
      message: 'Valid canonical URL',
      canonicalInfo,
    };
  }

  extractResourceTypeFromUrl(url: string): CanonicalResourceType | null {
    return extractCanonicalResourceType(url);
  }

  validateProfileCanonical(canonical: string): CanonicalValidationResult {
    return this.validateCanonicalUrl(canonical, 'StructureDefinition');
  }

  validateValueSetCanonical(canonical: string): CanonicalValidationResult {
    return this.validateCanonicalUrl(canonical, 'ValueSet');
  }

  validateCodeSystemCanonical(canonical: string): CanonicalValidationResult {
    return this.validateCanonicalUrl(canonical, 'CodeSystem');
  }

  extractCanonicalUrls(resource: unknown): CanonicalReferenceInfo[] {
    return extractCanonicalUrlsFromResource(resource, canonical => this.parseCanonicalUrl(canonical));
  }

  validateResourceCanonicals(resource: unknown): CanonicalValidationResult[] {
    const canonicals = this.extractCanonicalUrls(resource);
    return canonicals.map(info => this.validateCanonicalUrl(info.canonical));
  }

  async resolveCanonical(
    canonical: string,
    resourceFetcher?: (url: string, resourceType?: string) => Promise<unknown>
  ): Promise<CanonicalResolutionResult> {
    const canonicalInfo = this.parseCanonicalUrl(canonical);

    if (!canonicalInfo.isValidFormat) {
      return {
        found: false,
        errorMessage: 'Invalid canonical URL format',
      };
    }

    if (!resourceFetcher) {
      return {
        found: false,
        errorMessage: 'No resource fetcher provided',
      };
    }

    try {
      const resourceType = this.extractResourceTypeFromUrl(canonicalInfo.baseUrl);
      const resource = await resourceFetcher(canonicalInfo.baseUrl, resourceType || undefined);

      if (resource) {
        const resourceRecord = toRecord(resource);
        const resourceUrl = getStringProperty(resourceRecord, 'url');
        const resourceVersion = getStringProperty(resourceRecord, 'version');
        if (resourceUrl && resourceUrl !== canonicalInfo.baseUrl) {
          return {
            found: true,
            resource,
            errorMessage: `Canonical URL mismatch: expected ${canonicalInfo.baseUrl}, found ${resourceUrl}`,
            source: 'remote',
          };
        }

        if (canonicalInfo.version && resourceVersion && resourceVersion !== canonicalInfo.version) {
          return {
            found: true,
            resource,
            errorMessage: `Version mismatch: expected ${canonicalInfo.version}, found ${resourceVersion}`,
            source: 'remote',
          };
        }

        return {
          found: true,
          resource,
          source: 'remote',
        };
      }

      return {
        found: false,
        errorMessage: `Canonical resource not found: ${canonical}`,
      };
    } catch (error) {
      const failure = classifyReferenceRequestFailure(error);
      return {
        found: false,
        errorMessage: failure.message,
      };
    }
  }

  areEquivalent(canonical1: string, canonical2: string): boolean {
    const info1 = this.parseCanonicalUrl(canonical1);
    const info2 = this.parseCanonicalUrl(canonical2);

    return info1.baseUrl === info2.baseUrl;
  }

  matchesPattern(canonical: string, pattern: string): boolean {
    const info = this.parseCanonicalUrl(canonical);
    return matchesCanonicalPattern(info.baseUrl, pattern);
  }

  stripVersion(canonical: string): string {
    return canonical.split('|')[0];
  }

  withVersion(canonical: string, version: string): string {
    const baseUrl = this.stripVersion(canonical);
    return `${baseUrl}|${version}`;
  }

  validateBundleCanonicals(bundle: unknown): {
    isValid: boolean;
    results: CanonicalValidationResult[];
    duplicateCanonicals?: Array<{
      canonical: string;
      count: number;
      entries: number[];
    }>;
  } {
    const results: CanonicalValidationResult[] = [];
    const canonicalMap = new Map<string, number[]>();
    const entries = toRecord(bundle)?.entry;

    if (Array.isArray(entries)) {
      entries.forEach((entry, index) => {
        const resource = toRecord(entry)?.resource;
        if (resource) {
          const canonicals = this.extractCanonicalUrls(resource);

          canonicals.forEach(info => {
            const validationResult = this.validateCanonicalUrl(info.canonical);
            results.push(validationResult);

            if (!canonicalMap.has(info.canonical)) {
              canonicalMap.set(info.canonical, []);
            }
            canonicalMap.get(info.canonical)!.push(index);
          });
        }
      });
    }

    const duplicates = Array.from(canonicalMap.entries())
      .filter(([_, entries]) => entries.length > 1)
      .map(([canonical, entries]) => ({
        canonical,
        count: entries.length,
        entries,
      }));

    return {
      isValid: results.every(r => r.isValid) && duplicates.length === 0,
      results,
      duplicateCanonicals: duplicates.length > 0 ? duplicates : undefined,
    };
  }

  getCommonBaseUrls(): Record<string, string> {
    return { ...COMMON_CANONICAL_BASE_URLS };
  }

  detectOrganization(canonical: string): string | null {
    const info = this.parseCanonicalUrl(canonical);
    const commonUrls = this.getCommonBaseUrls();

    for (const [org, baseUrl] of Object.entries(commonUrls)) {
      if (info.baseUrl.includes(baseUrl)) {
        return org;
      }
    }

    return null;
  }
}

export function getCanonicalReferenceValidator(): CanonicalReferenceValidator {
  return new CanonicalReferenceValidator();
}

export function resetCanonicalReferenceValidator(): void {
  // Compatibility no-op: validator instances are caller-owned.
}

function toRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function getStringProperty(
  record: Record<string, unknown> | null,
  key: string,
): string | undefined {
  const value = record?.[key];
  return typeof value === 'string' ? value : undefined;
}

/**
 * Version-Specific Reference Types
 *
 * Result and info types for validating references that include version
 * information (e.g., Patient/123/_history/2).
 */

// ============================================================================
// Types
// ============================================================================

export interface VersionedReferenceInfo {
  /** Original reference string */
  reference: string;
  /** Resource type */
  resourceType?: string;
  /** Resource ID */
  resourceId?: string;
  /** Version number */
  versionId?: string;
  /** Whether this is a versioned reference */
  isVersioned: boolean;
  /** Whether version format is valid */
  isValidVersionFormat: boolean;
}

export interface VersionIntegrityCheckResult {
  /** Whether the version reference is valid */
  isValid: boolean;
  /** Validation severity */
  severity: 'error' | 'warning' | 'info';
  /** Validation message */
  message: string;
  /** Version info */
  versionInfo?: VersionedReferenceInfo;
  /** Details */
  details?: Record<string, unknown>;
}

export interface VersionConsistencyCheckResult {
  /** Whether versions are consistent */
  isConsistent: boolean;
  /** Issues found */
  issues: Array<{
    reference1: string;
    reference2: string;
    issue: string;
    severity: 'error' | 'warning';
  }>;
}

export interface VersionAvailabilityCheckResult {
  /** Whether the versioned resource is available */
  isAvailable: boolean;
  /** HTTP status if checked */
  httpStatus?: number;
  /** Error message if unavailable */
  errorMessage?: string;
  /** Actual version found (if different) */
  actualVersion?: string;
}

const VERSIONED_REFERENCE_PATTERN = /^(.+)\/_history\/([^/]+)$/;
const VERSION_ID_PATTERN = /^[0-9]+$/;

export function parseVersionedReference(reference: string): VersionedReferenceInfo {
  const trimmed = reference.trim();
  const canonicalSeparator = trimmed.indexOf('|');
  if (canonicalSeparator >= 0) {
    const baseUrl = trimmed.slice(0, canonicalSeparator);
    const rawVersion = trimmed.slice(canonicalSeparator + 1);
    const versionId = rawVersion.trim();
    const parseResult = parseReference(baseUrl);
    return {
      reference: trimmed,
      resourceType: parseResult.resourceType ?? undefined,
      resourceId: parseResult.resourceId ?? undefined,
      versionId,
      isVersioned: true,
      isValidVersionFormat: versionId.length > 0 && !rawVersion.includes('|'),
    };
  }

  const historyMatch = trimmed.match(VERSIONED_REFERENCE_PATTERN);
  if (historyMatch) {
    const baseParseResult = parseReference(historyMatch[1]);
    return {
      reference: trimmed,
      resourceType: baseParseResult.resourceType ?? undefined,
      resourceId: baseParseResult.resourceId ?? undefined,
      versionId: historyMatch[2],
      isVersioned: true,
      isValidVersionFormat: isValidVersionId(historyMatch[2]),
    };
  }

  const parseResult = parseReference(trimmed);
  return {
    reference: trimmed,
    resourceType: parseResult.resourceType ?? undefined,
    resourceId: parseResult.resourceId ?? undefined,
    isVersioned: false,
    isValidVersionFormat: false,
  };
}

export function validateVersionedReference(reference: string): VersionIntegrityCheckResult {
  const versionInfo = parseVersionedReference(reference);
  if (!versionInfo.isVersioned) {
    return { isValid: true, severity: 'info', message: 'Reference is not versioned', versionInfo };
  }
  if (!versionInfo.isValidVersionFormat) {
    return {
      isValid: false,
      severity: 'error',
      message: `Invalid version format: '${versionInfo.versionId}'`,
      versionInfo,
      details: {
        expectedFormat: reference.includes('|')
          ? 'Non-empty canonical version without additional pipe separators'
          : 'Numeric version ID for _history references',
      },
    };
  }
  if (!versionInfo.resourceType || !versionInfo.resourceId) {
    return {
      isValid: false,
      severity: 'error',
      message: 'Versioned reference missing resource type or ID',
      versionInfo,
    };
  }
  return {
    isValid: true,
    severity: 'info',
    message: `Valid versioned reference: ${versionInfo.resourceType}/${versionInfo.resourceId}/_history/${versionInfo.versionId}`,
    versionInfo,
  };
}

export function checkVersionConsistency(references: string[]): VersionConsistencyCheckResult {
  const issues: VersionConsistencyCheckResult['issues'] = [];
  const referenceMap = new Map<string, VersionedReferenceInfo[]>();
  for (const reference of references) {
    const info = parseVersionedReference(reference);
    if (!info.resourceType || !info.resourceId) continue;
    const key = `${info.resourceType}/${info.resourceId}`;
    referenceMap.set(key, [...(referenceMap.get(key) ?? []), info]);
  }

  for (const [resourceKey, infos] of referenceMap) {
    const versioned = infos.filter((info) => info.isVersioned);
    const nonVersioned = infos.filter((info) => !info.isVersioned);
    if (versioned.length > 0 && nonVersioned.length > 0) {
      issues.push({
        reference1: versioned[0].reference,
        reference2: nonVersioned[0].reference,
        issue: `Resource ${resourceKey} has both versioned and non-versioned references`,
        severity: 'warning',
      });
    }
    const versionIds = new Set(versioned.map((info) => info.versionId).filter(Boolean));
    if (versionIds.size > 1) {
      issues.push({
        reference1: versioned[0].reference,
        reference2: versioned[1].reference,
        issue: `Resource ${resourceKey} referenced with different versions: ${Array.from(versionIds).join(', ')}`,
        severity: 'warning',
      });
    }
  }
  return { isConsistent: issues.length === 0, issues };
}

export function compareReferenceVersions(version1: string, version2: string): number {
  if (!isValidVersionId(version1) || !isValidVersionId(version2)) {
    return version1.localeCompare(version2);
  }
  const left = BigInt(version1);
  const right = BigInt(version2);
  return left === right ? 0 : left > right ? 1 : -1;
}

export function getLatestVersion(references: string[]): VersionedReferenceInfo | null {
  const versioned = references
    .map(parseVersionedReference)
    .filter((info): info is VersionedReferenceInfo & { versionId: string } => info.isVersioned && Boolean(info.versionId));
  if (versioned.length === 0) return null;
  return versioned.reduce((latest, current) =>
    compareReferenceVersions(current.versionId, latest.versionId) > 0 ? current : latest,
  );
}

export function toVersionedReference(reference: string, versionId: string): string {
  const unversioned = stripReferenceVersion(reference);
  const parseResult = parseReference(unversioned);
  if (
    parseResult.referenceType === 'canonical'
    || (parseResult.resourceType !== null
      && isCanonicalResourceType(parseResult.resourceType))
  ) {
    return `${unversioned}|${versionId}`;
  }
  if (parseResult.referenceType === 'absolute') {
    const url = new URL(unversioned);
    url.search = '';
    url.hash = '';
    return `${url.toString().replace(/\/$/, '')}/_history/${versionId}`;
  }
  if (parseResult.referenceType === 'relative' && parseResult.resourceType && parseResult.resourceId) {
    return `${parseResult.resourceType}/${parseResult.resourceId}/_history/${versionId}`;
  }
  return reference;
}

export function stripReferenceVersion(reference: string): string {
  const trimmed = reference.trim();
  const canonicalSeparator = trimmed.indexOf('|');
  if (canonicalSeparator >= 0) return trimmed.slice(0, canonicalSeparator);
  return trimmed.replace(VERSIONED_REFERENCE_PATTERN, '$1');
}

function isValidVersionId(versionId: string): boolean {
  return VERSION_ID_PATTERN.test(versionId);
}
