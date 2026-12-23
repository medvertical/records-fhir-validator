import type { ReferenceCircuitBreaker } from './reference-circuit-breaker.js';
import { CANONICAL_PATTERNS, getKnownFhirResourceTypes, isFhirVersionPathSegment, isOtherSchemeAbsoluteUri, KNOWN_FHIR_RESOURCE_TYPES, parseAbsoluteReference, parseCanonicalReference, type ReferenceParseResult, type ReferenceTypeExtractionOptions } from './reference-resource-types.js';

export type {
  ReferenceParseResult,
  ReferenceTypeExtractionOptions,
} from './reference-resource-types.js';

// ============================================================================
// Types
// ============================================================================

// ============================================================================
// Reference Type Extractor Class
// ============================================================================

export class ReferenceTypeExtractor {
  private options: Required<ReferenceTypeExtractionOptions>;

  constructor(options: ReferenceTypeExtractionOptions = {}) {
    this.options = {
      allowContained: options.allowContained ?? true,
      allowCanonical: options.allowCanonical ?? true,
      extractVersion: options.extractVersion ?? true,
      validateResourceType: options.validateResourceType ?? false,
    };
  }

  /**
   * Extract resource type from a reference string
   */
  extractResourceType(reference: string): string | null {
    const result = this.parseReference(reference);
    return result.resourceType;
  }

  /**
   * Parse a reference string and extract all components
   */
  parseReference(reference: string): ReferenceParseResult {
    if (!reference || typeof reference !== 'string') {
      return this.createInvalidResult(reference, 'Reference is not a valid string');
    }

    const trimmedRef = reference.trim();
    
    // Handle contained references (#resource-id)
    if (trimmedRef.startsWith('#')) {
      return this.parseContainedReference(trimmedRef);
    }

    // Handle canonical URLs (check BEFORE absolute URLs since canonical are also URLs)
    if (this.isCanonicalUrl(trimmedRef)) {
      return this.parseCanonicalReference(trimmedRef);
    }

    // Handle absolute URLs
    if (this.isAbsoluteUrl(trimmedRef)) {
      return this.parseAbsoluteReference(trimmedRef);
    }

    // Handle conditional references (ResourceType?search-params). These are
    // relative URLs used primarily in transaction bundles and still carry a
    // target resource type for type-constraint checks.
    if (this.isConditionalReference(trimmedRef)) {
      return this.parseConditionalReference(trimmedRef);
    }

    // Handle relative references (ResourceType/id)
    return this.parseRelativeReference(trimmedRef);
  }

  /**
   * Parse contained reference (#resource-id)
   */
  private parseContainedReference(reference: string): ReferenceParseResult {
    if (!this.options.allowContained) {
      return this.createInvalidResult(reference, 'Contained references not allowed');
    }

    const resourceId = reference.slice(1); // Remove #
    
    if (!resourceId) {
      return this.createInvalidResult(reference, 'Contained reference missing resource ID');
    }

    return {
      resourceType: null, // Contained resources don't have a type in the reference
      resourceId,
      referenceType: 'contained',
      isValid: true,
      originalReference: reference,
    };
  }

  /**
   * Parse absolute URL reference
   */
  private parseAbsoluteReference(reference: string): ReferenceParseResult {
    return parseAbsoluteReference(reference, this.options.validateResourceType);
  }

  private parseConditionalReference(reference: string): ReferenceParseResult {
    const [resourceType] = reference.split('?', 1);
    const isValidResourceType = this.isValidResourceType(resourceType);

    return {
      resourceType: isValidResourceType ? resourceType : null,
      resourceId: null,
      referenceType: isValidResourceType ? 'relative' : 'invalid',
      isValid: isValidResourceType,
      originalReference: reference,
      metadata: {
        isBundle: true,
      },
    };
  }

  /**
   * Parse canonical URL reference
   */
  private parseCanonicalReference(reference: string): ReferenceParseResult {
    return parseCanonicalReference(reference, {
      allowCanonical: this.options.allowCanonical,
      validateKnownResourceType: this.options.validateResourceType,
    });
  }

  /**
   * Parse relative reference (ResourceType/id)
   */
  private parseRelativeReference(reference: string): ReferenceParseResult {
    // Like the HL7 validator, read the type from the last segments of a
    // relative URL with a path before them (`/fhir/Patient/1/_history/1`).
    const prefixed = reference.match(/^\/?(?:[^/\s?#:]+\/)+?([A-Z][a-zA-Z]+\/[^/]+(?:\/_history\/[^/]+)?)$/);
    if (prefixed && this.isValidResourceType(prefixed[1].split('/')[0])) {
      return { ...this.parseRelativeReference(prefixed[1]), originalReference: reference };
    }

    // Handle version suffix (ResourceType/id/_history/version)
    const historyMatch = reference.match(/^([^/]+)\/([^/]+)\/_history\/(.+)$/);
    if (historyMatch) {
      const [, resourceType, resourceId, version] = historyMatch;
      const isValidResourceType = this.isValidResourceType(resourceType);
      
      return {
        resourceType: isValidResourceType ? resourceType : null,
        resourceId,
        referenceType: isValidResourceType ? 'relative' : 'invalid',
        isValid: isValidResourceType && !!resourceId,
        originalReference: reference,
        version,
        metadata: {
          isHistorical: true,
          hasVersion: true,
        },
      };
    }

    // Standard format: ResourceType/id
    const parts = reference.split('/');
    
    if (parts.length !== 2) {
      return this.createInvalidResult(reference, 'Relative reference must be in format ResourceType/id');
    }

    const [resourceType, resourceId] = parts;
    
    // Check if resource type starts with uppercase (FHIR requirement)
    if (!/^[A-Z]/.test(resourceType)) {
      return this.createInvalidResult(reference, 'Resource type must start with uppercase letter');
    }
    
    // Check if resource ID is empty
    if (!resourceId || resourceId.trim() === '') {
      return this.createInvalidResult(reference, 'Resource ID is required');
    }
    
    const isValidResourceType = this.isValidResourceType(resourceType);
    
    return {
      resourceType: isValidResourceType ? resourceType : null,
      resourceId,
      referenceType: isValidResourceType ? 'relative' : 'invalid',
      isValid: isValidResourceType,
      originalReference: reference,
    };
  }

  /**
   * Check if a string is an absolute URL
   */
  private isAbsoluteUrl(reference: string): boolean {
    return (/^https?:\/\//.test(reference) || isOtherSchemeAbsoluteUri(reference)) && !this.isCanonicalUrl(reference);
  }

  /**
   * Check if a string is a canonical URL
   * Canonical URLs reference conformance resources, not instance data
   */
  private isCanonicalUrl(reference: string): boolean {
    // Strip version if present (url|version)
    const baseRef = reference.split('|')[0];
    
    // Canonical URLs must match specific patterns
    const matchesPattern = CANONICAL_PATTERNS.some(pattern => pattern.test(baseRef));
    
    return matchesPattern;
  }

  private isConditionalReference(reference: string): boolean {
    return /^[A-Z][a-zA-Z]+\?.+$/.test(reference);
  }

  /**
   * Validate if a string is a known FHIR resource type
   */
  private isValidResourceType(resourceType: string): boolean {
    if (isFhirVersionPathSegment(resourceType)) {
      return false;
    }

    if (!this.options.validateResourceType) {
      // If validation is disabled, assume valid if it looks like a resource type
      return /^[A-Z][a-zA-Z0-9]*$/.test(resourceType);
    }
    
    return KNOWN_FHIR_RESOURCE_TYPES.has(resourceType);
  }

  /**
   * Create an invalid result object
   */
  private createInvalidResult(reference: string, reason: string): ReferenceParseResult {
    return {
      resourceType: null,
      resourceId: null,
      referenceType: 'invalid',
      isValid: false,
      originalReference: reference,
      metadata: { error: reason },
    };
  }

  /**
   * Batch extract resource types from multiple references
   */
  extractMultiple(references: string[]): ReferenceParseResult[] {
    return references.map(ref => this.parseReference(ref));
  }

  /**
   * Get only valid references from a list
   */
  getValidReferences(references: string[]): ReferenceParseResult[] {
    return this.extractMultiple(references).filter(result => result.isValid);
  }

  /**
   * Get unique resource types from a list of references
   */
  getUniqueResourceTypes(references: string[]): string[] {
    const resourceTypes = new Set<string>();
    
    for (const reference of references) {
      const result = this.parseReference(reference);
      if (result.isValid && result.resourceType) {
        resourceTypes.add(result.resourceType);
      }
    }
    
    return Array.from(resourceTypes);
  }

  /**
   * Check if a reference is of a specific resource type
   */
  isReferenceOfType(reference: string, resourceType: string): boolean {
    const result = this.parseReference(reference);
    return result.isValid && result.resourceType === resourceType;
  }

  /**
   * Filter references by resource type
   */
  filterByResourceType(references: string[], resourceType: string): string[] {
    return references.filter(ref => this.isReferenceOfType(ref, resourceType));
  }
}

// ============================================================================
// Utility Functions
// ============================================================================

const defaultExtractor = new ReferenceTypeExtractor();

/**
 * Static utility function for quick resource type extraction
 */
export function extractResourceType(reference: string): string | null {
  return defaultExtractor.extractResourceType(reference);
}

/**
 * Static utility function for parsing references
 */
export function parseReference(reference: string, options?: ReferenceTypeExtractionOptions): ReferenceParseResult {
  const extractor = options ? new ReferenceTypeExtractor(options) : defaultExtractor;
  return extractor.parseReference(reference);
}

/**
 * Check if a reference is valid
 */
export function isValidReference(reference: string): boolean {
  const result = parseReference(reference);
  return result.isValid;
}

/**
 * Get all known FHIR resource types
 */
export function getKnownResourceTypes(): string[] {
  return getKnownFhirResourceTypes();
}

// ============================================================================
// Export singleton instance
// ============================================================================

export { defaultExtractor as referenceTypeExtractor };

interface ReferenceProbeUrlConfig {
  baseUrl: string;
  allowExternalAbsoluteReferences: boolean;
  allowSameOriginAbsoluteReferences: boolean;
}

export function asSummaryUrl(url: string): string {
  const separator = url.includes('?') ? '&' : '?';
  return `${url}${separator}_summary=count`;
}

export function extractUrlHost(url: string): string | null {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return null;
  }
}

export function isSameOriginUrl(referenceUrl: string, baseUrl: string): boolean {
  try {
    return new URL(referenceUrl).origin === new URL(baseUrl).origin;
  } catch {
    return false;
  }
}

function parseHttpUrl(rawUrl: string): URL | null {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed : null;
  } catch {
    return null;
  }
}

function hasUnsafeRelativeSegment(reference: string): boolean {
  if (reference.includes('\\')) return true;
  const pathPart = reference.split(/[?#]/, 1)[0] ?? '';
  for (const segment of pathPart.split('/')) {
    if (segment === '.' || segment === '..') return true;
    try {
      const decoded = decodeURIComponent(segment);
      if (decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\')) return true;
    } catch {
      return true;
    }
  }
  return false;
}

export function buildReferenceProbeUrl(
  reference: string,
  parseResult: ReferenceParseResult,
  config: ReferenceProbeUrlConfig
): string | null {
  if (parseResult.referenceType === 'absolute') {
    const parsed = parseHttpUrl(reference);
    if (!parsed) return null;
    if (config.allowExternalAbsoluteReferences) {
      return parsed.href;
    }
    if (
      config.allowSameOriginAbsoluteReferences
      && config.baseUrl
      && isSameOriginUrl(parsed.href, config.baseUrl)
    ) {
      return parsed.href;
    }
    return null;
  }

  if (parseResult.referenceType === 'relative' && config.baseUrl) {
    if (hasUnsafeRelativeSegment(reference)) return null;
    const base = parseHttpUrl(config.baseUrl.endsWith('/') ? config.baseUrl : `${config.baseUrl}/`);
    if (!base) return null;
    const cleanRef = reference.startsWith('/') ? reference.slice(1) : reference;
    try {
      const resolved = new URL(cleanRef, base);
      if (resolved.origin !== base.origin || !resolved.pathname.startsWith(base.pathname)) {
        return null;
      }
      return resolved.href;
    } catch {
      return null;
    }
  }

  return null;
}

export interface BatchCheckConfig {
  /** Maximum concurrent requests (default: 5) */
  maxConcurrent?: number;
  /** Timeout per request in milliseconds (default: 5000) */
  timeoutMs?: number;
  /** Base URL for FHIR server */
  baseUrl?: string;
  /** Whether to use caching (default: true) */
  enableCache?: boolean;
  /** Cache TTL in milliseconds (default: 300000 = 5 minutes) */
  cacheTtlMs?: number;
  /** Custom headers for requests */
  headers?: Record<string, string>;
  /** Whether to follow redirects (default: false to prevent cross-origin SSRF bypass) */
  followRedirects?: boolean;
  /** Whether absolute references may call arbitrary external hosts (default: false). */
  allowExternalAbsoluteReferences?: boolean;
  /** Whether absolute references may call the configured FHIR server origin (default: true). */
  allowSameOriginAbsoluteReferences?: boolean;
}

export type ResolvedBatchCheckConfig = Required<BatchCheckConfig>;

export interface ReferenceHttpResponse {
  status: number;
}

export interface ReferenceHttpClient {
  head(url: string): Promise<ReferenceHttpResponse>;
  get(url: string): Promise<ReferenceHttpResponse>;
}

export function normalizeReferenceMaxConcurrent(value: number | undefined, fallback = 10): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1
    ? Math.trunc(value)
    : fallback;
}

export function resolveBatchCheckConfig(config?: Partial<BatchCheckConfig>): ResolvedBatchCheckConfig {
  return {
    maxConcurrent: normalizeReferenceMaxConcurrent(config?.maxConcurrent, 10),
    timeoutMs: typeof config?.timeoutMs === 'number' && Number.isFinite(config.timeoutMs) && config.timeoutMs > 0
      ? config.timeoutMs
      : 3000,
    baseUrl: config?.baseUrl || '',
    enableCache: config?.enableCache !== undefined ? config.enableCache : true,
    cacheTtlMs: typeof config?.cacheTtlMs === 'number' && Number.isFinite(config.cacheTtlMs) && config.cacheTtlMs >= 0
      ? config.cacheTtlMs
      : 900000,
    headers: config?.headers || {
      'Accept': 'application/fhir+json',
    },
    followRedirects: config?.followRedirects ?? false,
    allowExternalAbsoluteReferences: config?.allowExternalAbsoluteReferences ?? false,
    allowSameOriginAbsoluteReferences: config?.allowSameOriginAbsoluteReferences ?? true,
  };
}

function normalizeFetchFailure(error: unknown): unknown {
  if (!error || typeof error !== 'object') return error;
  const err = error as { name?: unknown; code?: unknown; cause?: { code?: unknown } };
  if (err.name === 'TimeoutError' || err.name === 'AbortError') {
    return Object.assign(new Error('Request timed out'), { code: 'ABORT_ERR', cause: error });
  }
  if (!err.code && typeof err.cause?.code === 'string') {
    return Object.assign(new Error('Reference request failed'), { code: err.cause.code, cause: error });
  }
  return error;
}

export function createReferenceHttpClient(config: ResolvedBatchCheckConfig): ReferenceHttpClient {
  const send = async (method: 'HEAD' | 'GET', url: string): Promise<ReferenceHttpResponse> => {
    try {
      const response = await fetch(url, {
        method,
        headers: config.headers,
        redirect: config.followRedirects ? 'follow' : 'manual',
        signal: AbortSignal.timeout(config.timeoutMs),
      });
      // Drain/cancel body to release keep-alive socket immediately.
      await response.body?.cancel().catch(() => undefined);
      return { status: response.status };
    } catch (error) {
      throw normalizeFetchFailure(error);
    }
  };

  return {
    head: (url: string) => send('HEAD', url),
    get: (url: string) => send('GET', url),
  };
}

export interface ReferenceCheckCacheEntry {
  exists: boolean;
  statusCode?: number;
  timestamp: number;
}

export interface ReferenceCheckCacheStats {
  size: number;
  entries: Array<{ reference: string; exists: boolean; age: number }>;
}

const DEFAULT_MAX_REFERENCE_CACHE_ENTRIES = 10_000;

export class ReferenceCheckCache {
  private entries = new Map<string, ReferenceCheckCacheEntry>();
  private readonly maxEntries: number;

  constructor(maxEntries = DEFAULT_MAX_REFERENCE_CACHE_ENTRIES) {
    this.maxEntries = Number.isFinite(maxEntries) ? Math.max(1, Math.trunc(maxEntries)) : DEFAULT_MAX_REFERENCE_CACHE_ENTRIES;
  }

  get(reference: string, ttlMs: number): ReferenceCheckCacheEntry | null {
    const entry = this.entries.get(reference);
    if (!entry) return null;

    const age = Date.now() - entry.timestamp;
    if (age > ttlMs) {
      this.entries.delete(reference);
      return null;
    }

    this.entries.delete(reference);
    this.entries.set(reference, entry);
    return entry;
  }

  set(reference: string, exists: boolean, statusCode?: number): void {
    this.entries.delete(reference);
    this.entries.set(reference, {
      exists,
      statusCode,
      timestamp: Date.now(),
    });
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
    }
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }

  getStats(): ReferenceCheckCacheStats {
    const now = Date.now();
    const entries = Array.from(this.entries.entries()).map(([reference, entry]) => ({
      reference,
      exists: entry.exists,
      age: now - entry.timestamp,
    }));

    return {
      size: this.entries.size,
      entries,
    };
  }
}

export interface ReferenceRequestFailure {
  message: string;
  metadata: {
    errorType: 'error' | 'non-error';
    errorCode?: string;
    status?: number;
  };
}

const timeoutCodes = new Set(['ETIMEDOUT', 'ECONNABORTED', 'ABORT_ERR']);

function extractHttpStatus(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const response = (error as { response?: unknown }).response;
  const raw = response && typeof response === 'object'
    ? (response as { status?: unknown }).status
    : (error as { status?: unknown }).status;
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= 100 && raw < 600
    ? raw
    : undefined;
}

/** Classify request failures without exposing exception messages or target URLs. */
export function classifyReferenceRequestFailure(error: unknown): ReferenceRequestFailure {
  const rawCode = error && typeof error === 'object'
    ? (error as { code?: unknown }).code
    : undefined;
  const errorCode = typeof rawCode === 'string' && /^[A-Z0-9_-]{1,64}$/.test(rawCode)
    ? rawCode
    : undefined;
  const status = extractHttpStatus(error);
  const message = timeoutCodes.has(errorCode ?? '')
    ? 'Reference target request timed out'
    : errorCode === 'ENOTFOUND'
      ? 'Reference target could not be resolved'
      : errorCode === 'ECONNREFUSED'
        ? 'Reference target refused the connection'
        : 'Reference target request failed';
  return {
    message,
    metadata: {
      errorType: error instanceof Error ? 'error' : 'non-error',
      ...(errorCode ? { errorCode } : {}),
      ...(status !== undefined ? { status } : {}),
    },
  };
}

export interface ParsedReferenceCheck {
  reference: string;
  parseResult: ReferenceParseResult;
}

export interface ReferenceExistenceCheck extends ParsedReferenceCheck {
  exists: boolean;
  statusCode?: number;
  errorMessage?: string;
  responseTimeMs?: number;
  fromCache?: boolean;
}

export interface BatchCheckResult {
  results: ReferenceExistenceCheck[];
  existCount: number;
  notExistCount: number;
  failedCount: number;
  cacheHitCount: number;
  totalTimeMs: number;
  averageResponseTimeMs: number;
}

interface ReferenceProbeOptions extends ParsedReferenceCheck {
  cacheKey?: string;
  cache: ReferenceCheckCache;
  circuitBreaker: ReferenceCircuitBreaker;
  config: ResolvedBatchCheckConfig;
  httpClient: ReferenceHttpClient;
}

export async function executeReferenceProbe({
  reference,
  cacheKey,
  parseResult,
  cache,
  circuitBreaker,
  config,
  httpClient,
}: ReferenceProbeOptions): Promise<ReferenceExistenceCheck> {
  const startTime = Date.now();
  const url = buildReferenceProbeUrl(reference, parseResult, config);
  if (!url) {
    return {
      reference,
      parseResult,
      exists: false,
      errorMessage: 'Cannot build URL for reference',
    };
  }

  const host = extractUrlHost(url);
  if (host && circuitBreaker.isOpen(host)) {
    return {
      reference,
      parseResult,
      exists: false,
      errorMessage: `Circuit breaker open for ${host} (degraded mode)`,
      responseTimeMs: Date.now() - startTime,
      fromCache: false,
    };
  }

  const useHead = circuitBreaker.supportsHead(host);
  try {
    const response = useHead
      ? await httpClient.head(url)
      : await httpClient.get(asSummaryUrl(url));
    let finalResponse = response;
    const responseTime = Date.now() - startTime;

    if (useHead && finalResponse.status === 405) {
      circuitBreaker.markHeadUnsupported(host);
      finalResponse = await httpClient.get(asSummaryUrl(url));
    }

    const isUnfollowedRedirect = !config.followRedirects
      && finalResponse.status >= 300
      && finalResponse.status < 400;
    const exists = !isUnfollowedRedirect
      && finalResponse.status >= 200
      && finalResponse.status < 400;
    const isServerReachable = finalResponse.status < 500;
    if (isServerReachable && host) {
      circuitBreaker.recordSuccess(host);
    } else if (!isServerReachable && host) {
      circuitBreaker.recordFailure(host);
    }

    if (config.enableCache && !isUnfollowedRedirect) {
      cache.set(cacheKey ?? (config.baseUrl ? `${config.baseUrl}|${reference}` : reference), exists, finalResponse.status);
    }

    return {
      reference,
      parseResult,
      exists,
      statusCode: finalResponse.status,
      ...(isUnfollowedRedirect
        ? { errorMessage: `HTTP ${finalResponse.status} redirect not followed` }
        : {}),
      responseTimeMs: responseTime,
      fromCache: false,
    };
  } catch (error) {
    const responseTime = Date.now() - startTime;
    const failure = classifyReferenceRequestFailure(error);
    if (host) circuitBreaker.recordFailure(host);

    return {
      reference,
      parseResult,
      exists: false,
      errorMessage: failure.message,
      responseTimeMs: responseTime,
      fromCache: false,
    };
  }
}
