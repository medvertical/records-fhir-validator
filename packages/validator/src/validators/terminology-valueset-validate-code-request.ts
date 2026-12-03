import { isAxiosError } from 'axios';
import { getTerminologyHttpTransport } from './terminology-http-transport.js';

import { logger } from '../logger.js';
import type { CircuitBreaker } from '../terminology/index.js';
import {
  executeWithRateLimitRetry,
  isRateLimitedTerminologyError,
} from './terminology-api-error-policy.js';
import {
  DEFAULT_REMOTE_TERMINOLOGY_TIMEOUT_MS,
  getRemoteTerminologyTimeoutMs,
  recordTerminologyResponse,
} from './terminology-api-remote-policy.js';
import {
  resolveRequestAuthForOverride,
  type TerminologyRequestConfigBuilder,
} from './terminology-api-request-config.js';
import {
  extractValueSetValidateCodeEvidence,
  operationOutcomeCannotResolveBinding,
  valueSetValidationOutcome,
} from './terminology-parameters.js';
import type { TerminologyResolutionConfig, TerminologyServerOverride, ValueSet } from './valueset-types.js';
import type { TerminologyOperationCache } from './terminology-operation-cache.js';
import { validationFailureMetadata } from '../utils/validation-execution-failure.js';
import type { TerminologyRequestBroker } from './terminology-request-broker.js';
import type { RemoteValueSetValidationResult } from './terminology-api-types.js';
import { operationOutcomeHasRejection } from './terminology-api-outcome.js';
import type { FhirVersion } from './valueset-expansion-cache-key.js';
import { probeTerminologyServerCapabilities } from './terminology-server-capabilities-probe.js';

interface ValueSetValidateCodeRequest {
  bindingStrength?: 'required' | 'extensible' | 'preferred' | 'example';
  cacheKey: string;
  circuitBreaker: CircuitBreaker;
  code: string;
  codeSystemVersion?: string;
  config: TerminologyResolutionConfig;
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
  'versionAlgorithmString',
  '_versionAlgorithmString',
  'versionAlgorithmCoding',
  'copyrightLabel',
  '_copyrightLabel',
  'approvalDate',
  '_approvalDate',
  'lastReviewDate',
  '_lastReviewDate',
  'effectivePeriod',
  'topic',
  'author',
  'editor',
  'reviewer',
  'endorser',
  'relatedArtifact',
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

export async function executeValueSetValidateCodeRequest(
  request: ValueSetValidateCodeRequest,
  broker: TerminologyRequestBroker,
  maxConcurrency: number,
): Promise<RemoteValueSetValidationResult> {
  const {
    bindingStrength, cacheKey, circuitBreaker, code, codeSystemVersion, config,
    override, operationCache, requestConfigBuilder, serverScope, serverUrl, system, valueSetUrl,
  } = request;
  const resolvedInline = await resolveEffectiveInlineValueSet(request);
  if (resolvedInline.incompatibleResult) return resolvedInline.incompatibleResult;
  const effectiveValueSet = resolvedInline.valueSet;
  try {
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
    const { response, startedAt } = await broker.run(
      serverScope,
      'valueset-validate-code',
      maxConcurrency,
      () => executeWithRateLimitRetry(async () => {
        if (effectiveValueSet) {
          const requestConfig = await requestConfigBuilder.build(
            resolveRequestAuthForOverride(override, config.serverUrl),
            getRemoteTerminologyTimeoutMs(config, DEFAULT_REMOTE_TERMINOLOGY_TIMEOUT_MS),
          );
          return getTerminologyHttpTransport().post(`${serverUrl}/ValueSet/$validate-code`, {
            resourceType: 'Parameters', parameter: [
              { name: 'code', valueCode: code },
              ...(canonicalSystem ? [{ name: 'system', valueUri: canonicalSystem }] : [{ name: 'inferSystem', valueBoolean: true }]),
              ...(effectiveSystemVersion ? [{ name: 'systemVersion', valueString: effectiveSystemVersion }] : []),
              ...buildInlineValueSetParameters(effectiveValueSet),
            ],
          }, { ...requestConfig, headers: { ...requestConfig.headers, 'Content-Type': 'application/fhir+json' } });
        }
        return getTerminologyHttpTransport().get(`${serverUrl}/ValueSet/$validate-code`, {
          ...(await requestConfigBuilder.build(
            resolveRequestAuthForOverride(override, config.serverUrl),
            getRemoteTerminologyTimeoutMs(config, DEFAULT_REMOTE_TERMINOLOGY_TIMEOUT_MS),
            params,
          )),
        });
      }),
    );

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
      ...(outcome === 'unverified' ? { reason: operationOutcomeCannotResolveBinding(response.data)
        ? 'value-set-not-found' as const : 'server-failure' as const } : {}),
    };
    if (result.reason === 'server-failure') circuitBreaker.recordFailure();
    else recordTerminologyResponse(
      circuitBreaker,
      config,
      'ValueSet/$validate-code',
      serverUrl,
      startedAt,
    );
    if (result.reason === 'value-set-not-found') {
      operationCache.storeValueSetNotResolvable(request.valueSetNotResolvableKey);
    }
    if (result.reason !== 'server-failure') operationCache.storeValidateCode(cacheKey, result);
    return result;
  } catch (error: unknown) {
    const axiosResponse = isAxiosError(error) ? error.response : undefined;
    logger.debug('[TerminologyApiClient] Server $validate-code failed', {
      ...validationFailureMetadata(error),
      ...(typeof axiosResponse?.status === 'number' ? { status: axiosResponse.status } : {}),
      hasResponseData: axiosResponse?.data !== undefined,
    });
    if (axiosResponse && isSemanticOutcomeStatus(axiosResponse.status)) {
      const cannotResolve = operationOutcomeCannotResolveBinding(axiosResponse.data);
      if (!cannotResolve && !operationOutcomeHasRejection(axiosResponse.data, ['code-invalid', 'invalid-code', 'not-in-vs'])) {
        circuitBreaker.recordFailure();
        return { accepted: false, outcome: 'unverified', reason: 'server-failure', serverUrl };
      }
      circuitBreaker.recordSuccess();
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
    }
    return { accepted: false, outcome: 'unverified', reason: 'server-failure', serverUrl };
  }
}
