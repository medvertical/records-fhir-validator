import { getTerminologyHttpTransport } from './terminology-http-transport.js';
import { logger } from '../logger.js';
import type { ValueSetCache } from './valueset-cache.js';
import {
  executeWithRateLimitRetry,
  isRateLimitedTerminologyError,
  isTransientTerminologyFailure,
} from './terminology-api-error-policy.js';
import {
  DEFAULT_VALUESET_EXPAND_TIMEOUT_MS,
  getMaxConcurrentRemoteTerminologyRequests,
  getRemoteTerminologyTimeoutMs,
  recordTerminologyResponse,
} from './terminology-api-remote-policy.js';
import {
  resolveRequestAuthForOverride,
  type TerminologyRequestConfigBuilder,
} from './terminology-api-request-config.js';
import type { TerminologyCircuitBreakerRegistry } from './terminology-circuit-breakers.js';
import { getTerminologyServerScope } from './terminology-server-scope.js';
import type { TerminologyResolutionConfig, TerminologyServerOverride, ValueSet } from './valueset-types.js';
import { validationFailureMetadata } from '../utils/validation-execution-failure.js';
import { terminologyTargetMetadata } from '../utils/sensitive-logging-metadata.js';
import type { TerminologyRequestBroker } from './terminology-request-broker.js';
import {
  extractRemoteExpansionCodeSystemVersions,
  redactTerminologyServerUrl,
  type ValueSetExpansionProvenance,
} from './terminology-binding-evidence-context.js';
import { runSingleFlight } from './terminology-pending-requests.js';

const FAILED_EXPAND_NEGATIVE_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_FAILED_EXPAND_CACHE_ENTRIES = 512;

const pendingExpandsByCache = new WeakMap<ValueSetCache, Map<string, Promise<ExpandedRemoteValueSet | null>>>();
const pendingResourceExpandsByCache = new WeakMap<ValueSetCache, Map<string, Promise<ValueSet | null>>>();
const failedExpandsByCache = new WeakMap<ValueSetCache, Map<string, number>>();

function getPendingMap<T>(store: WeakMap<ValueSetCache, Map<string, Promise<T>>>, cache: ValueSetCache): Map<string, Promise<T>> {
  let map = store.get(cache);
  if (!map) {
    map = new Map();
    store.set(cache, map);
  }
  return map;
}

function getFailedExpandMap(cache: ValueSetCache): Map<string, number> {
  let map = failedExpandsByCache.get(cache);
  if (!map) {
    map = new Map();
    failedExpandsByCache.set(cache, map);
  }
  return map;
}

function isExpandNegativeCached(cache: ValueSetCache, key: string): boolean {
  const failedMap = getFailedExpandMap(cache);
  const expiresAt = failedMap.get(key);
  if (expiresAt === undefined) return false;
  if (expiresAt > Date.now()) return true;
  failedMap.delete(key);
  return false;
}

function recordExpandNegativeCache(cache: ValueSetCache, key: string): void {
  const failedMap = getFailedExpandMap(cache);
  if (failedMap.size >= MAX_FAILED_EXPAND_CACHE_ENTRIES && !failedMap.has(key)) {
    const oldest = failedMap.keys().next().value;
    if (oldest !== undefined) failedMap.delete(oldest);
  }
  failedMap.set(key, Date.now() + FAILED_EXPAND_NEGATIVE_CACHE_TTL_MS);
}

interface ValueSetExpandRequest {
  broker: TerminologyRequestBroker;
  circuitBreakers: TerminologyCircuitBreakerRegistry;
  cache: ValueSetCache;
  config: TerminologyResolutionConfig;
  override?: TerminologyServerOverride;
  requestConfigBuilder: TerminologyRequestConfigBuilder;
  valueSetUrl: string;
}

export interface ExpandedRemoteValueSet {
  codes: Set<string>;
  provenance?: ValueSetExpansionProvenance;
}

export async function expandValueSetViaTerminologyServer(
  request: ValueSetExpandRequest,
): Promise<Set<string> | null> {
  return (await expandValueSetViaTerminologyServerWithProvenance(request))?.codes ?? null;
}

export async function expandValueSetViaTerminologyServerWithProvenance(
  request: ValueSetExpandRequest,
): Promise<ExpandedRemoteValueSet | null> {
  const { cache, config, override, valueSetUrl } = request;
  const serverUrl = override?.url ?? config.serverUrl;
  if (!serverUrl) return null;
  const serverScope = getTerminologyServerScope(serverUrl, override?.auth ?? config.auth);
  const ttlSeconds = config.serverDelegation?.cacheTTLSeconds ?? 3_600;
  const cacheKey = JSON.stringify([serverScope, valueSetUrl]);
  const cached = cache.getServerExpansion(cacheKey, ttlSeconds);
  if (cached) {
    const cachedProvenance = cache.getServerExpansionProvenance(cacheKey, ttlSeconds);
    return { codes: cached, ...(cachedProvenance ? { provenance: cachedProvenance } : {}) };
  }
  if (config.serverDelegation?.cacheResults !== false && isExpandNegativeCached(cache, cacheKey)) {
    logger.debug('[TerminologyApiClient] Server $expand negative-cache hit', terminologyTargetMetadata(serverUrl, valueSetUrl));
    return null;
  }

  return runSingleFlight(
    getPendingMap(pendingExpandsByCache, cache),
    cacheKey,
    () => logger.debug('[TerminologyApiClient] Server $expand in-flight hit', terminologyTargetMetadata(serverUrl, valueSetUrl)),
    async () => {
      const data = await requestValueSetExpansion(request, { url: valueSetUrl, _format: 'json' }, undefined, cacheKey);
      const expansion = objectRecord(data?.expansion);
      const codes = collectExpansionCodes(expansion?.contains);
      if (!codes) return null;

      const codeSystemVersions = extractRemoteExpansionCodeSystemVersions(expansion as Record<string, unknown> | undefined);
      const valueSetVersion = typeof data?.version === 'string' && data.version.trim()
        ? data.version.trim() : undefined;
      const redactedUrl = redactTerminologyServerUrl(serverUrl);
      const provenance: ValueSetExpansionProvenance = {
        origin: 'live-expand',
        ...(redactedUrl ? { serverUrl: redactedUrl } : {}),
        ...(valueSetVersion ? { valueSetVersion } : {}),
        ...(codeSystemVersions ? { codeSystemVersions } : {}),
      };
      if (config.serverDelegation?.cacheResults !== false) {
        cache.setServerExpansion(cacheKey, codes, provenance);
      }
      logger.debug('[TerminologyApiClient] Server $expand succeeded', {
        ...terminologyTargetMetadata(serverUrl, valueSetUrl),
        codeCount: codes.size,
      });
      return { codes, provenance };
    },
  );
}

/** Subset proof needs the expansion metadata and the identity of the requested edition. */
export async function expandValueSetResourceViaTerminologyServer(
  request: ValueSetExpandRequest,
): Promise<ValueSet | null> {
  const [url, version, extra] = request.valueSetUrl.split('|');
  if (!url || url.startsWith('#') || extra !== undefined || version === '') return null;
  const serverUrl = request.override?.url ?? request.config.serverUrl;
  if (!serverUrl) return null;
  const serverScope = getTerminologyServerScope(serverUrl, request.override?.auth ?? request.config.auth);
  const cacheKey = JSON.stringify([serverScope, request.valueSetUrl]);
  if (request.config.serverDelegation?.cacheResults !== false && isExpandNegativeCached(request.cache, cacheKey)) {
    logger.debug('[TerminologyApiClient] Server $expand resource negative-cache hit', terminologyTargetMetadata(serverUrl, request.valueSetUrl));
    return null;
  }

  return runSingleFlight(
    getPendingMap(pendingResourceExpandsByCache, request.cache),
    cacheKey,
    () => logger.debug('[TerminologyApiClient] Server $expand resource in-flight hit', terminologyTargetMetadata(serverUrl, request.valueSetUrl)),
    async () => {
      const resource = await requestValueSetExpansion(request, {
        url, ...(version ? { valueSetVersion: version } : {}), _format: 'json',
      }, 8 * 1024 * 1024, cacheKey);
      if (resource?.resourceType !== 'ValueSet' || resource.url !== url
        || (version && resource.version !== version) || !objectRecord(resource.expansion)) return null;
      return resource as unknown as ValueSet;
    },
  );
}

async function requestValueSetExpansion(
  { broker, cache, circuitBreakers, config, override, requestConfigBuilder, valueSetUrl }: ValueSetExpandRequest,
  parameters: Record<string, string>,
  maxContentLength?: number,
  negativeCacheKey?: string,
): Promise<Record<string, unknown> | null> {
  const serverUrl = override?.url ?? config.serverUrl;
  if (!serverUrl) return null;
  const serverScope = getTerminologyServerScope(serverUrl, override?.auth ?? config.auth);
  const circuitBreaker = circuitBreakers.get('valueset-expand', serverScope);
  if (!(await circuitBreaker.allowRequest())) {
    logger.debug(
      '[TerminologyApiClient] $expand circuit open',
      terminologyTargetMetadata(serverUrl, valueSetUrl),
    );
    return null;
  }

  try {
    const { response, startedAt } = await broker.run(
      serverScope,
      'valueset-expand',
      getMaxConcurrentRemoteTerminologyRequests(config),
      () => executeWithRateLimitRetry(async () =>
        getTerminologyHttpTransport().get<Record<string, unknown>>(`${serverUrl}/ValueSet/$expand`, {
          ...(await requestConfigBuilder.build(
            resolveRequestAuthForOverride(override, config.serverUrl),
            getRemoteTerminologyTimeoutMs(config, DEFAULT_VALUESET_EXPAND_TIMEOUT_MS),
            parameters,
          )),
          ...(maxContentLength === undefined ? {} : { maxContentLength }),
        }),
      ),
    );
    recordTerminologyResponse(circuitBreaker, config, '$expand', serverUrl, startedAt);
    return objectRecord(response.data);
  } catch (error: unknown) {
    if (!isRateLimitedTerminologyError(error)) {
      if (isTransientTerminologyFailure(error)) circuitBreaker.recordFailure();
      else {
        circuitBreaker.recordSuccess();
        if (negativeCacheKey && config.serverDelegation?.cacheResults !== false) {
          recordExpandNegativeCache(cache, negativeCacheKey);
        }
      }
    }
    logger.debug('[TerminologyApiClient] Server $expand failed', {
      ...terminologyTargetMetadata(serverUrl, valueSetUrl),
      ...validationFailureMetadata(error),
    });
    return null;
  }
}

function collectExpansionCodes(contains: unknown): Set<string> | null {
  if (!Array.isArray(contains)) return null;
  const codes = new Set<string>();
  const pending: unknown[] = [...contains];
  while (pending.length > 0) {
    const item = pending.pop();
    if (!item || typeof item !== 'object') continue;
    const concept = item as { code?: unknown; contains?: unknown; system?: unknown };
    if (typeof concept.code === 'string') {
      codes.add(concept.code);
      if (typeof concept.system === 'string') codes.add(`${concept.system}|${concept.code}`);
    }
    if (Array.isArray(concept.contains)) pending.push(...concept.contains);
  }
  return codes;
}

function objectRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}
