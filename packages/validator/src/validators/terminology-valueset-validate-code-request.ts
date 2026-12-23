import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { logger } from '../logger.js';
import { currentPinnedCanonicalSource } from '../package/canonical-pin-context.js';
import type { ProfileSourceContext } from '../persistence/profile-source.js';
import type { CircuitBreaker } from '../terminology/index.js';
import { createTerminologyProviderHost, getConfiguredTerminologyProvider, type TerminologyProvider } from '../terminology/terminology-provider.js';
import { terminologyTargetMetadata, validationFailureMetadata } from '../utils/sensitive-logging-metadata.js';
import { extractValueSetValidateCodeEvidence, operationOutcomeCannotResolveBinding, operationOutcomeHasRejection, valueSetValidationOutcome, type RemoteValueSetExpansionWithProvenance, type RemoteValueSetValidationResult, type TerminologyApiHost, type TerminologyApiMethod, type TerminologyApiOperations, type TerminologyApiRequest, type TerminologyApiResult } from './code-system-validation-evidence.js';
import { makeValidateCodeCacheKey, makeValueSetNotResolvableCacheKey } from './terminology-api-cache.js';
import { buildValidateCodeParametersResource, DEFAULT_REMOTE_TERMINOLOGY_TIMEOUT_MS, getMaxConcurrentRemoteTerminologyRequests, getRemoteTerminologyTimeoutMs, recordTerminologyResponse, shouldCoalesceValidateCodeRequest } from './terminology-api-remote-policy.js';
import { getTerminologyHttpErrorResponse, getTerminologyHttpTransport } from './terminology-http-transport.js';
import type { TerminologyOperationCache } from './terminology-operation-cache.js';
import { getCachedTerminologyServerCapabilities, getTerminologyServerScope, maybeAutoProbeTerminologyServerCapabilities, probeTerminologyServerCapabilities, resolveRequestAuthForOverride, versionedExpansionCacheKey, type FhirVersion, type TerminologyRequestConfigBuilder } from './terminology-server-capabilities-probe.js';
import { executeWithRateLimitRetry, isHostUnreachableError, isRateLimitedTerminologyError, runSingleFlight, type TerminologyCircuitBreakerRegistry, type TerminologyRequestBroker } from './terminology-subsumes-request.js';
import type { ValueSetCache } from './valueset-cache.js';
import type { TerminologyResolutionConfig, TerminologyServerDescriptor, TerminologyServerOverride, ValueSet } from './valueset-types.js';

export type {
  RemoteValueSetExpansionWithProvenance,
  TerminologyApiHost,
  TerminologyApiMethod,
  TerminologyApiOperations,
  TerminologyApiRequest,
  TerminologyApiResult,
};

const host = new AsyncLocalStorage<TerminologyApiHost>();
const providerHosts = new WeakMap<TerminologyProvider, TerminologyApiHost>();

export function hasTerminologyApiHost(): boolean {
  return host.getStore() !== undefined;
}

/** CPU isolates share the embedding process's remote budgets, caches and failure state. */
export function withTerminologyApiHost<T>(adapter: TerminologyApiHost, run: () => T): T {
  return host.run(adapter, run);
}

export function withoutTerminologyApiHost<T>(run: () => T): T { return host.exit(run); }

export function dispatchTerminologyApi<M extends TerminologyApiMethod>(
  method: M, config: TerminologyResolutionConfig, context: Readonly<ProfileSourceContext> | undefined,
  args: Parameters<TerminologyApiOperations[M]>,
): { value: TerminologyApiResult<M> } | undefined {
  let adapter = host.getStore();
  if (!adapter) {
    const provider = getConfiguredTerminologyProvider(config);
    if (provider) {
      adapter = providerHosts.get(provider);
      if (!adapter) {
        adapter = createTerminologyProviderHost(provider);
        providerHosts.set(provider, adapter);
      }
    }
  }
  return adapter ? { value: adapter.execute({ method, config, context, args, canonicalPin: currentPinnedCanonicalSource() }) } : undefined;
}

export function canDelegateValueSetExpansion(config: TerminologyResolutionConfig): boolean {
  return config.serverDelegation?.expandValueSets !== false;
}

export function canDelegateCodeValidation(config: TerminologyResolutionConfig): boolean {
  return config.strategy !== 'local-only' && config.serverDelegation?.validateCodes !== false;
}

function mergeProbedCapabilities(server: TerminologyServerDescriptor): TerminologyServerDescriptor {
  const probed = getCachedTerminologyServerCapabilities(server.url, server.authConfig);
  if (!probed) return server;
  const needsFhirVersions = !server.fhirVersions || server.fhirVersions.length === 0;
  const needsSnomedEditions = server.snomedEditions === undefined;
  const needsCapabilities = server.capabilities === undefined && probed.notableSystems.length > 0;
  if (!needsFhirVersions && !needsSnomedEditions && !needsCapabilities) return server;
  return {
    ...server,
    fhirVersions: needsFhirVersions && probed.fhirVersions.length > 0 ? probed.fhirVersions : server.fhirVersions,
    snomedEditions: needsSnomedEditions ? probed.snomedEditions : server.snomedEditions,
    capabilities: server.capabilities ?? (probed.notableSystems.length > 0
      ? { notableSystems: probed.notableSystems, supportsValidateCode: probed.supportsValidateCode, supportsExpansion: probed.supportsExpansion }
      : undefined),
  };
}

function getEffectiveServers(config: TerminologyResolutionConfig): TerminologyServerDescriptor[] {
  const servers = (config.servers ?? []).map(mergeProbedCapabilities);
  if (config.serverUrl && !servers.some(server => server.url === config.serverUrl)) {
    const probed = getCachedTerminologyServerCapabilities(config.serverUrl, config.auth);
    if (probed) {
      servers.push(mergeProbedCapabilities({
        id: 'default-probed-server',
        url: config.serverUrl,
        enabled: true,
        fhirVersions: [],
        authConfig: config.auth,
      }));
    }
  }
  return servers;
}

export function resolveTerminologyServerForSystem(
  config: TerminologyResolutionConfig,
  system?: string,
  codeSystemVersion?: string,
  fhirVersion?: FhirVersion,
): TerminologyServerOverride | undefined {
  if (!system) return undefined;
  const servers = getEffectiveServers(config);
  if (servers.length === 0) return undefined;

  const canonicalSystem = system.split('|')[0];
  const requestedSnomedEdition = canonicalSystem === 'http://snomed.info/sct'
    ? extractSnomedEditionIdentifier(codeSystemVersion)
    : undefined;
  const editionMatch = requestedSnomedEdition
    ? servers.find(server =>
        isTerminologyServerEligible(server, fhirVersion)
        && server.snomedEditions?.some(edition =>
          extractSnomedEditionIdentifier(edition) === requestedSnomedEdition))
    : undefined;
  const preferredMatch = requestedSnomedEdition
    ? editionMatch
    : servers.find(s =>
        isTerminologyServerEligible(s, fhirVersion)
        && s.preferredSystems
        && s.preferredSystems.includes(canonicalSystem));
  const genericMatch = preferredMatch
    ? undefined
    : (requestedSnomedEdition
        ? undefined
        : findCapabilityMatchedServer(servers, canonicalSystem, fhirVersion)
          ?? findGenericReleaseFallback(config, fhirVersion));
  const match = preferredMatch ?? genericMatch;
  if (!match) return undefined;

  logger.debug('[ValueSetValidator] Scope-routed terminology request', {
    ...terminologyTargetMetadata(canonicalSystem, match.url),
    serverId: match.id,
    ...(requestedSnomedEdition ? { snomedEdition: requestedSnomedEdition } : {}),
  });
  return {
    url: match.url,
    auth: match.authConfig,
    ...(editionMatch === match ? { authoritativeSnomedEdition: true } : {}),
    ...(genericMatch === match ? { isGenericRoute: true } : {}),
  };
}

export function isSnomedEditionRouteMissing(
  system?: string,
  codeSystemVersion?: string,
  override?: TerminologyServerOverride,
): boolean {
  return system?.split('|')[0] === 'http://snomed.info/sct'
    && extractSnomedEditionIdentifier(codeSystemVersion) !== undefined
    && override?.authoritativeSnomedEdition !== true;
}

function isBfarmSystemUri(canonicalSystem: string): boolean {
  const normalized = canonicalSystem.toLowerCase();
  return normalized.includes('/bfarm/') || normalized.includes('terminologien.bfarm.de');
}

function serverSupportsTerminologyOps(server: TerminologyServerDescriptor): boolean {
  const caps = server.capabilities;
  if (!caps) return true;
  if (caps.supportsValidateCode === false && caps.supportsExpansion === false) return false;
  return true;
}

function findCapabilityMatchedServer(
  servers: TerminologyServerDescriptor[],
  canonicalSystem: string,
  fhirVersion?: FhirVersion,
): TerminologyServerDescriptor | undefined {
  const bfarmSystem = isBfarmSystemUri(canonicalSystem);
  return servers.find(server => {
    if (!isTerminologyServerEligible(server, fhirVersion) || !serverSupportsTerminologyOps(server)) {
      return false;
    }
    const caps = server.capabilities;
    if (!caps) return false;
    if (caps.notableSystems?.includes(canonicalSystem)) return true;
    return bfarmSystem && (caps.bfarmSystemCount ?? 0) > 0;
  });
}

function findGenericReleaseFallback(
  config: TerminologyResolutionConfig,
  fhirVersion?: FhirVersion,
): TerminologyServerDescriptor | undefined {
  if (!fhirVersion) return undefined;
  const servers = getEffectiveServers(config);
  const defaultDescriptor = config.serverUrl
    ? servers.find(server => server.url === config.serverUrl)
    : undefined;
  if (config.serverUrl && (!defaultDescriptor || isTerminologyServerEligible(defaultDescriptor, fhirVersion))) {
    return undefined;
  }
  const exactMatch = servers.find(server =>
    isTerminologyServerEligible(server, fhirVersion)
    && serverSupportsTerminologyOps(server)
    && (server.preferredSystems?.length ?? 0) === 0)
    ?? servers.find(server =>
      isTerminologyServerEligible(server, fhirVersion)
      && (server.preferredSystems?.length ?? 0) === 0);
  if (exactMatch) return exactMatch;
  if (fhirVersion === 'R5' || fhirVersion === 'R6') {
    return servers.find(server =>
      isTerminologyServerEligible(server, 'R4')
      && serverSupportsTerminologyOps(server)
      && (server.preferredSystems?.length ?? 0) === 0);
  }
  return undefined;
}

/**
 * Every other eligible server for the release, in settings order, for a
 * check the routed server could not answer. Coverage differs per server: a
 * licensed VSAC value set is unknown to one public server and known to the
 * next. A SNOMED edition request only falls back to servers declaring that
 * edition, so an authoritative answer never comes from another edition.
 */
export function listFallbackTerminologyServers(
  config: TerminologyResolutionConfig,
  primary: { url: string } | undefined,
  system?: string,
  codeSystemVersion?: string,
  fhirVersion?: FhirVersion,
): TerminologyServerOverride[] {
  const skippedUrls = new Set<string>();
  if (primary?.url) {
    skippedUrls.add(primary.url);
  } else if (config.serverUrl) {
    skippedUrls.add(config.serverUrl);
  }

  const requestedEdition = system?.split('|')[0] === 'http://snomed.info/sct'
    ? extractSnomedEditionIdentifier(codeSystemVersion)
    : undefined;
  return getEffectiveServers(config)
    .filter(server => isTerminologyServerEligible(server, fhirVersion) && Boolean(server.url))
    .filter(server => !skippedUrls.has(server.url))
    .filter(server => !requestedEdition || server.snomedEditions?.some(edition =>
      extractSnomedEditionIdentifier(edition) === requestedEdition))
    .map(server => ({
      url: server.url,
      auth: server.authConfig,
      ...(requestedEdition ? { authoritativeSnomedEdition: true } : {}),
    }));
}

export function extractSnomedEditionIdentifier(value?: string): string | undefined {
  const normalized = value?.trim();
  if (!normalized) return undefined;
  if (/^\d+$/.test(normalized)) return normalized;
  return normalized.match(/^https?:\/\/snomed\.info\/sct\/(\d+)(?:\/version\/\d{8})?\/?$/i)?.[1];
}

export function isTerminologyServerEligible(
  server: TerminologyServerDescriptor,
  fhirVersion?: FhirVersion,
): boolean {
  return server.enabled
    && !server.circuitOpen
    && (!fhirVersion || server.fhirVersions?.includes(fhirVersion) === true);
}

export function hasTerminologyServer(
  config: TerminologyResolutionConfig,
  override?: { url: string },
  fhirVersion?: FhirVersion,
): boolean {
  if (hasTerminologyApiHost() || getConfiguredTerminologyProvider(config)) return true;
  const serverUrl = override?.url ?? config.serverUrl;
  if (!serverUrl) return Boolean(findGenericReleaseFallback(config, fhirVersion));
  if (!fhirVersion) return true;

  const descriptor = getEffectiveServers(config).find(server => server.url === serverUrl);
  if (!descriptor || isTerminologyServerEligible(descriptor, fhirVersion)) return true;
  if (!override && findGenericReleaseFallback(config, fhirVersion)) return true;
  return (fhirVersion === 'R5' || fhirVersion === 'R6') && isTerminologyServerEligible(descriptor, 'R4');
}

export function getScopedExpansionCacheKey(
  valueSetUrl: string,
  config: TerminologyResolutionConfig,
  fhirVersion?: FhirVersion,
): string {
  const baseKey = versionedExpansionCacheKey(valueSetUrl, fhirVersion);
  const provider = getConfiguredTerminologyProvider(config);
  const defaultServerScope = provider
    ? `provider:${provider.id ?? 'custom'}`
    : config.serverUrl
      ? getTerminologyServerScope(config.serverUrl, config.auth)
      : 'no-server';
  const serverScope = [
    config.strategy,
    defaultServerScope,
    canDelegateValueSetExpansion(config) ? 'expand-on' : 'expand-off',
    ...(config.servers ?? []).map(server => [
      server.id,
      getTerminologyServerScope(server.url, server.authConfig),
      server.enabled ? 'on' : 'off',
      [...(server.fhirVersions ?? [])].sort().join(','),
      [...(server.preferredSystems ?? [])].sort().join(','),
      [...(server.snomedEditions ?? [])].sort().join(','),
      [...(server.capabilities?.notableSystems ?? [])].sort().join(','),
      String(server.capabilities?.bfarmSystemCount ?? ''),
    ].join(':')),
  ].join('|');

  return `${baseKey}|${serverScope}`;
}

interface ValueSetValidateCodeRequest {
  bindingStrength?: 'required' | 'extensible' | 'preferred' | 'example';
  cacheKey: string;
  circuitBreaker: CircuitBreaker;
  circuitBreakers?: TerminologyCircuitBreakerRegistry;
  code: string;
  codeSystemVersion?: string;
  config: TerminologyResolutionConfig;
  enableBatch?: boolean;
  fhirVersion?: FhirVersion;
  override?: TerminologyServerOverride;
  operationCache: TerminologyOperationCache;
  requestConfigBuilder: TerminologyRequestConfigBuilder;
  serverScope: string;
  serverUrl: string;
  system?: string;
  valueSetUrl: string;
  valueSet?: ValueSet;
  valueSetNotResolvableKey: string;
}

type ContainedValueSet = ValueSet & { id?: string; contained?: ContainedValueSet[] };

function buildInlineValueSetParameters(valueSet: ValueSet): Array<{ name: 'tx-resource' | 'valueSet'; resource: ValueSet }> {
  const withContained = valueSet as ContainedValueSet;
  if (!Array.isArray(withContained.contained) || withContained.contained.length === 0) {
    return [{ name: 'valueSet', resource: valueSet }];
  }
  const byFragment = new Map<string, { canonical: string; resource: ContainedValueSet }>();
  for (const item of withContained.contained) {
    if (item && typeof item === 'object' && typeof item.id === 'string' && item.id && typeof item.url === 'string' && item.url) {
      const canonical = item.version ? `${item.url}|${item.version}` : item.url;
      byFragment.set(`#${item.id}`, { canonical, resource: item });
    }
  }
  if (byFragment.size === 0) {
    return [{ name: 'valueSet', resource: valueSet }];
  }
  const referencedFragments = new Set<string>();
  const rewriteReferences = (target: ContainedValueSet): ValueSet => {
    const { id: _id, contained: _contained, ...rest } = structuredClone(target);
    for (const entry of [...(rest.compose?.include ?? []), ...(rest.compose?.exclude ?? [])]) {
      if (!entry.valueSet) continue;
      entry.valueSet = entry.valueSet.map(ref => {
        const mapped = byFragment.get(ref);
        if (!mapped) return ref;
        referencedFragments.add(ref);
        return mapped.canonical;
      });
    }
    return rest;
  };
  const rootResource = rewriteReferences(withContained);
  const txResources: Array<{ name: 'tx-resource'; resource: ValueSet }> = [];
  const emitted = new Set<string>();
  const queue = [...referencedFragments];
  while (queue.length > 0) {
    const fragment = queue.shift()!;
    if (emitted.has(fragment)) continue;
    const entry = byFragment.get(fragment);
    if (!entry) continue;
    emitted.add(fragment);
    const beforeSize = referencedFragments.size;
    const rewritten = rewriteReferences(entry.resource);
    if (referencedFragments.size > beforeSize) {
      for (const discovered of referencedFragments) {
        if (!emitted.has(discovered)) queue.push(discovered);
      }
    }
    txResources.push({ name: 'tx-resource', resource: rewritten });
  }
  const unmappedContained = withContained.contained.filter(
    item => !item?.id || !byFragment.has(`#${item.id}`),
  );
  if (unmappedContained.length > 0) {
    (rootResource as ContainedValueSet).contained = structuredClone(unmappedContained);
  }
  return [...txResources, { name: 'valueSet', resource: rootResource }];
}

function isSemanticOutcomeStatus(status: number | undefined): boolean {
  return status === 400 || status === 404 || status === 422;
}

const R5_ONLY_METADATA_FIELDS = [
  'versionAlgorithmString', '_versionAlgorithmString', 'versionAlgorithmCoding',
  'copyrightLabel', '_copyrightLabel', 'approvalDate', '_approvalDate',
  'lastReviewDate', '_lastReviewDate', 'effectivePeriod', 'topic',
  'author', 'editor', 'reviewer', 'endorser', 'relatedArtifact',
] as const;

const R5_ONLY_FILTER_OPS = new Set(['child-of', 'descendent-leaf']);

function hasR5OnlyComposeFeatures(valueSet: ValueSet): boolean {
  const compose = valueSet.compose as (NonNullable<ValueSet['compose']> & { property?: unknown[] }) | undefined;
  if (!compose) return false;
  if (Array.isArray(compose.property) && compose.property.length > 0) return true;
  for (const entry of [...(compose.include ?? []), ...(compose.exclude ?? [])]) {
    for (const filter of entry.filter ?? []) {
      if (filter.op && R5_ONLY_FILTER_OPS.has(filter.op)) return true;
    }
  }
  return false;
}

function stripR5OnlyMetadata(valueSet: ContainedValueSet): void {
  const record = valueSet as unknown as Record<string, unknown>;
  for (const field of R5_ONLY_METADATA_FIELDS) {
    delete record[field];
  }
  if (Array.isArray(valueSet.contained)) {
    for (const item of valueSet.contained) {
      if (item && typeof item === 'object') stripR5OnlyMetadata(item);
    }
  }
}

function prepareInlineValueSetForR4Server(
  valueSet: ValueSet,
): { incompatible: true } | { incompatible: false; valueSet: ValueSet } {
  const withContained = valueSet as ContainedValueSet;
  if (hasR5OnlyComposeFeatures(withContained)) {
    return { incompatible: true };
  }
  if (Array.isArray(withContained.contained)) {
    for (const item of withContained.contained) {
      if (item && typeof item === 'object' && hasR5OnlyComposeFeatures(item)) {
        return { incompatible: true };
      }
    }
  }
  const copy = structuredClone(withContained);
  stripR5OnlyMetadata(copy);
  return { incompatible: false, valueSet: copy };
}

async function resolveTargetServerVersions(
  request: ValueSetValidateCodeRequest,
): Promise<FhirVersion[]> {
  const descriptor = request.config.servers?.find(server => server.url === request.serverUrl);
  if (descriptor?.fhirVersions && descriptor.fhirVersions.length > 0) {
    return descriptor.fhirVersions;
  }
  const probed = await probeTerminologyServerCapabilities({
    serverUrl: request.serverUrl,
    auth: resolveRequestAuthForOverride(request.override, request.config.serverUrl),
    requestConfigBuilder: request.requestConfigBuilder,
    timeoutMs: getRemoteTerminologyTimeoutMs(request.config, DEFAULT_REMOTE_TERMINOLOGY_TIMEOUT_MS),
  });
  return probed.fhirVersions;
}

async function resolveEffectiveInlineValueSet(
  request: ValueSetValidateCodeRequest,
): Promise<{ valueSet?: ValueSet; incompatibleResult?: RemoteValueSetValidationResult }> {
  const { valueSet, fhirVersion, serverUrl, codeSystemVersion, cacheKey, operationCache } = request;
  if (!valueSet || (fhirVersion !== 'R5' && fhirVersion !== 'R6')) {
    return { valueSet };
  }
  const serverVersions = await resolveTargetServerVersions(request);
  if (!serverVersions.includes('R4') || serverVersions.includes(fhirVersion)) {
    return { valueSet };
  }
  const prepared = prepareInlineValueSetForR4Server(valueSet);
  if (!prepared.incompatible) {
    return { valueSet: prepared.valueSet };
  }
  const incompatibleResult: RemoteValueSetValidationResult = {
    accepted: false,
    outcome: 'unverified',
    reason: 'release-incompatible-valueset',
    serverUrl,
    ...(codeSystemVersion ? { requestedCodeSystemVersion: codeSystemVersion } : {}),
  };
  operationCache.storeValidateCode(cacheKey, incompatibleResult);
  return { incompatibleResult };
}

async function dispatchValidateCodeHttp(
  request: ValueSetValidateCodeRequest,
  effectiveValueSet: ValueSet | undefined,
  broker: TerminologyRequestBroker,
  maxConcurrency: number,
) {
  const { code, codeSystemVersion, config, override, requestConfigBuilder, serverScope, serverUrl, system, valueSetUrl } = request;
  const [canonical, valueSetVersion] = valueSetUrl.split('|');
  const [canonicalSystem, pipedSystemVersion] = system ? system.split('|') : [undefined, undefined];
  const effectiveSystemVersion = codeSystemVersion ?? (pipedSystemVersion || undefined);
  const params: Record<string, string> = { url: canonical, code, _format: 'json' };
  if (valueSetVersion) params.valueSetVersion = valueSetVersion;
  // A binding on a string or code element carries no system. The server
  // infers it from the value set; without the flag it rejects the request
  // as incomplete instead of answering.
  if (canonicalSystem) params.system = canonicalSystem;
  else params.inferSystem = 'true';
  if (effectiveSystemVersion) params.systemVersion = effectiveSystemVersion;
  const requestAuth = resolveRequestAuthForOverride(override, config.serverUrl);
  const capabilityAuth = requestAuth ?? config.auth;
  const timeoutMs = getRemoteTerminologyTimeoutMs(config, DEFAULT_REMOTE_TERMINOLOGY_TIMEOUT_MS);
  const inlineParameters = effectiveValueSet ? buildInlineValueSetParameters(effectiveValueSet) : undefined;
  const executeSingle = () => broker.run(
    serverScope, 'valueset-validate-code', maxConcurrency,
    () => executeWithRateLimitRetry(async () => {
      if (inlineParameters) {
        const requestConfig = await requestConfigBuilder.build(requestAuth, timeoutMs);
        return getTerminologyHttpTransport().post(
          `${serverUrl}/ValueSet/$validate-code`,
          buildValidateCodeParametersResource({ code, canonicalSystem, effectiveSystemVersion, inlineParameters }),
          { ...requestConfig, headers: { ...requestConfig.headers, 'Content-Type': 'application/fhir+json' } },
        );
      }
      return getTerminologyHttpTransport().get(`${serverUrl}/ValueSet/$validate-code`, {
        ...(await requestConfigBuilder.build(requestAuth, timeoutMs, params)),
      });
    }),
  );
  if (!shouldCoalesceValidateCodeRequest(serverUrl, capabilityAuth, config, request.enableBatch)) {
    maybeAutoProbeTerminologyServerCapabilities({
      serverUrl, auth: capabilityAuth, config, explicitBatchOption: request.enableBatch, requestConfigBuilder, timeoutMs,
    });
    return executeSingle();
  }
  return broker.getBatchCoalescer().enqueue({
    serverUrl, serverScope, auth: capabilityAuth,
    requestConfig: await requestConfigBuilder.build(requestAuth, timeoutMs),
    parametersResource: buildValidateCodeParametersResource({
      code, canonicalValueSetUrl: canonical, valueSetVersion, canonicalSystem, effectiveSystemVersion, inlineParameters,
    }),
    runBatchRequest: task => broker.run(
      serverScope, 'valueset-validate-code', maxConcurrency, () => executeWithRateLimitRetry(task),
    ),
    executeSingle,
  });
}

export async function executeValueSetValidateCodeRequest(
  request: ValueSetValidateCodeRequest,
  broker: TerminologyRequestBroker,
  maxConcurrency: number,
): Promise<RemoteValueSetValidationResult> {
  const { bindingStrength, cacheKey, circuitBreaker, circuitBreakers, codeSystemVersion, config, operationCache, serverScope, serverUrl, system, valueSetUrl } = request;
  const resolvedInline = await resolveEffectiveInlineValueSet(request);
  if (resolvedInline.incompatibleResult) {
    if (typeof circuitBreakers?.releaseHalfOpenProbe === 'function') {
      circuitBreakers.releaseHalfOpenProbe('valueset-validate-code', serverScope);
    } else {
      circuitBreaker.releaseHalfOpenProbe?.();
    }
    return resolvedInline.incompatibleResult;
  }
  try {
    const { response, startedAt } = await dispatchValidateCodeHttp(request, resolvedInline.valueSet, broker, maxConcurrency);

    const outcome = valueSetValidationOutcome(response.data);
    const responseEvidence = outcome !== 'unverified'
      ? extractValueSetValidateCodeEvidence(response.data, { system, valueSetUrl })
      : {};
    const result: RemoteValueSetValidationResult = {
      accepted: outcome === 'valid',
      outcome,
      serverUrl,
      ...(codeSystemVersion ? { requestedCodeSystemVersion: codeSystemVersion } : {}),
      ...(responseEvidence.codeSystemVersion ? { codeSystemVersion: responseEvidence.codeSystemVersion } : {}),
      ...(responseEvidence.codeSystemUrl ? { codeSystemUrl: responseEvidence.codeSystemUrl } : {}),
      ...(responseEvidence.valueSetVersion ? { valueSetVersion: responseEvidence.valueSetVersion } : {}),
      ...(outcome === 'unverified' ? { reason: operationOutcomeCannotResolveBinding(response.data, Boolean(resolvedInline.valueSet))
        ? 'value-set-not-found' as const : 'server-failure' as const } : {}),
    };
    if (result.reason === 'server-failure') {
      circuitBreaker.recordFailure();
      circuitBreakers?.releaseHostHalfOpenProbe?.(serverScope);
    } else {
      recordTerminologyResponse(
        circuitBreaker,
        config,
        'ValueSet/$validate-code',
        serverUrl,
        startedAt,
      );
      circuitBreakers?.recordHostSuccess?.(serverScope);
    }
    if (result.reason === 'value-set-not-found') {
      operationCache.storeValueSetNotResolvable(request.valueSetNotResolvableKey);
    }
    if (result.reason !== 'server-failure') operationCache.storeValidateCode(cacheKey, result);
    return result;
  } catch (error: unknown) {
    const httpResponse = getTerminologyHttpErrorResponse(error);
    logger.debug('[TerminologyApiClient] Server $validate-code failed', {
      ...validationFailureMetadata(error),
      ...(typeof httpResponse?.status === 'number' ? { status: httpResponse.status } : {}),
      hasResponseData: httpResponse?.data !== undefined,
    });
    if (httpResponse && isSemanticOutcomeStatus(httpResponse.status)) {
      const cannotResolve = operationOutcomeCannotResolveBinding(httpResponse.data, Boolean(resolvedInline.valueSet));
      if (!cannotResolve && !operationOutcomeHasRejection(httpResponse.data, ['code-invalid', 'invalid-code', 'not-in-vs'])) {
        circuitBreaker.recordFailure();
        circuitBreakers?.releaseHostHalfOpenProbe?.(serverScope);
        return { accepted: false, outcome: 'unverified', reason: 'server-failure', serverUrl };
      }
      circuitBreaker.recordSuccess();
      circuitBreakers?.recordHostSuccess?.(serverScope);
      const failOpen = cannotResolve || bindingStrength !== 'required';
      if (cannotResolve) {
        operationCache.storeValueSetNotResolvable(
          request.valueSetNotResolvableKey,
        );
      }
      const result: RemoteValueSetValidationResult = {
        accepted: failOpen,
        outcome: cannotResolve ? 'unverified' : 'invalid',
        serverUrl,
        ...(codeSystemVersion ? { requestedCodeSystemVersion: codeSystemVersion } : {}),
        ...(cannotResolve ? { reason: 'value-set-not-found' as const } : {}),
      };
      operationCache.storeValidateCode(cacheKey, result);
      return result;
    }
    if (!isRateLimitedTerminologyError(error)) {
      circuitBreaker.recordFailure();
      if (isHostUnreachableError(error)) circuitBreakers?.recordTransportFailure?.(serverScope);
      else circuitBreakers?.releaseHostHalfOpenProbe?.(serverScope);
    } else {
      circuitBreakers?.releaseHostHalfOpenProbe?.(serverScope);
    }
    return { accepted: false, outcome: 'unverified', reason: 'server-failure', serverUrl };
  }
}
