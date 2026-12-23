import { createHash } from 'node:crypto';
import { logger } from '../logger.js';
import type { CircuitBreaker } from '../terminology/index.js';
import { getConfiguredTerminologyProvider } from '../terminology/terminology-provider.js';
import { terminologyTargetMetadata, validationFailureMetadata } from '../utils/sensitive-logging-metadata.js';
import { extractTerminologyIssues, getOperationOutcomeIssueValues, getParametersEntries, getSingleParameterValue, isTerminologyResponseRecord, mapOperationOutcomeIssues, normalizeCodeSystemIdentity, operationOutcomeCannotResolveBinding, operationOutcomeHasRejection, rejectedCodeSystemDisplayResult, verifiedCodeSystemResult, type CodeSystemValidationResult, type RemoteValueSetValidationResult, type SubsumptionOutcome } from './code-system-validation-evidence.js';
import { makeCodeSystemValidateCodeCacheKey, makeSubsumesCacheKey, makeValidateCodeCacheKey, makeValueSetNotResolvableCacheKey } from './terminology-api-cache.js';
import { DEFAULT_REMOTE_TERMINOLOGY_TIMEOUT_MS, getMaxConcurrentRemoteTerminologyRequests, getRemoteTerminologyTimeoutMs, recordTerminologyResponse, RemoteCodeSystemValidationBudget } from './terminology-api-remote-policy.js';
import { getTerminologyHttpErrorResponse, getTerminologyHttpTransport } from './terminology-http-transport.js';
import { TerminologyOperationCache } from './terminology-operation-cache.js';
import { getTerminologyServerScope, resolveRequestAuthForOverride, TerminologyRequestConfigBuilder } from './terminology-server-capabilities-probe.js';
import { executeSubsumesRequest, executeWithRateLimitRetry, expandValueSetResourceViaTerminologyServer, expandValueSetViaTerminologyServerWithProvenance, isHostUnreachableError, isRateLimitedTerminologyError, runSingleFlight, sharedTerminologyRequestBroker, TerminologyCircuitBreakerRegistry, type TerminologyRequestBroker } from './terminology-subsumes-request.js';
import { canDelegateCodeValidation, canDelegateValueSetExpansion, executeValueSetValidateCodeRequest, type RemoteValueSetExpansionWithProvenance } from './terminology-valueset-validate-code-request.js';
import { ValueSetCache } from './valueset-cache.js';
import type { TerminologyApiAuthConfig, TerminologyResolutionConfig, TerminologyServerDescriptor, TerminologyServerOverride, ValueSet } from './valueset-types.js';

const SNOMED_SYSTEM = 'http://snomed.info/sct';

function resolutionMessage(message: string | undefined, fallback: string): string {
    return message?.trim() || fallback;
}

export function isSnomedNationalExtensionCode(code: string): boolean {
    if (!/^\d{10,}$/.test(code)) return false;
    return /1000\d{3}|1002\d{3}/.test(code);
}

export function buildSnomedNationalExtensionUnverifiedResult(
    code: string,
    system: string,
): CodeSystemValidationResult {
    return {
        valid: true,
        reason: 'national-extension-unverified',
        message:
            `SNOMED national-extension code '${code}' in '${system}' was not verified because ` +
            'the configured terminology server does not provide the required national edition',
    };
}

export function parseCodeSystemValidationParameters(
    parameters: unknown,
    code: string,
    system: string,
    options: { authoritativeSnomedEdition?: boolean; requestedVersion?: string } = {},
): CodeSystemValidationResult {
    const entries = getParametersEntries(parameters);
    if (!entries) {
        return {
            valid: false,
            reason: 'server-failure',
            message: `Terminology server returned a malformed $validate-code response for '${code}' in '${system}'`,
        };
    }

    const valid = getSingleParameterValue(parameters, 'result', 'valueBoolean');
    if (typeof valid !== 'boolean') {
        return { valid: false, reason: 'server-failure',
            message: `Terminology server returned a malformed or ambiguous $validate-code result for '${code}' in '${system}'` };
    }
    const messageParam = entries.find(parameter => parameter.name === 'message');
    const issues = extractTerminologyIssues(parameters);
    if (operationOutcomeCannotResolveBinding(parameters)) {
        // The server's own account names what it lacked (an unknown SNOMED
        // release comes with the releases it does hold).
        const serverMessage = typeof messageParam?.valueString === 'string' && messageParam.valueString.trim()
            ? messageParam.valueString
            : undefined;
        return { valid: false, reason: 'system-unresolvable',
            message: resolutionMessage(
                serverMessage ?? issues[0]?.message,
                `Terminology server could not verify '${code}' in '${system}'`,
            ), ...(issues.length > 0 ? { issues } : {}) };
    }
    const inactiveParam = entries.find(parameter => parameter.name === 'inactive');
    const displayParam = entries.find(parameter => parameter.name === 'display');
    const hasDisplayMismatch = issues.some(issue => issue.code === 'invalid-display');
    const version = getSingleParameterValue(parameters, 'version', 'valueString');
    if (entries.some(parameter => parameter.name === 'version') && (typeof version !== 'string' || !version.trim())) {
        return { valid: false, reason: 'server-failure',
            message: `Terminology server returned a malformed or ambiguous CodeSystem version for '${system}'` };
    }
    if (typeof version === 'string' && options.requestedVersion && version !== options.requestedVersion) {
        return { valid: false, reason: 'server-failure',
            message: `Terminology server returned CodeSystem '${system}' version '${version}' instead of requested version '${options.requestedVersion}'; validation could not be completed.` };
    }

    if (valid) {
        logger.debug(
            '[TerminologyApiClient] CodeSystem validation succeeded',
            terminologyTargetMetadata(system, code),
        );
        const result: CodeSystemValidationResult = {
            valid: true,
            message: typeof messageParam?.valueString === 'string' ? messageParam.valueString : undefined,
            issues,
            inactive: inactiveParam?.valueBoolean === true,
            display: typeof displayParam?.valueString === 'string' ? displayParam.valueString : undefined,
            ...(typeof version === 'string' ? { codeSystemVersion: version } : {}),
        };
        return verifiedCodeSystemResult(result);
    }

    const errorMessage = typeof messageParam?.valueString === 'string'
        ? messageParam.valueString
        : `Unknown code '${code}' in CodeSystem '${system}'`;
    if (isSnomedNationalExtensionSystemCode(system, code)
        && options.authoritativeSnomedEdition !== true) {
        logger.debug(
            '[TerminologyApiClient] SNOMED national-extension code unverified; failing open',
            terminologyTargetMetadata(system, code),
        );
        return buildSnomedNationalExtensionUnverifiedResult(code, system);
    }
    logger.debug(
        '[TerminologyApiClient] CodeSystem validation failed',
        terminologyTargetMetadata(system, code),
    );
    const result: CodeSystemValidationResult = {
        valid: false,
        message: errorMessage,
        reason: hasDisplayMismatch ? 'display-mismatch' : 'code-unknown',
        issues,
        inactive: inactiveParam?.valueBoolean === true,
        display: typeof displayParam?.valueString === 'string' ? displayParam.valueString : undefined,
        ...(typeof version === 'string' ? { codeSystemVersion: version } : {}),
    };
    return verifiedCodeSystemResult(result);
}

export function isSnomedNationalExtensionSystemCode(system: string, code: string): boolean {
    return system === SNOMED_SYSTEM && isSnomedNationalExtensionCode(code);
}

export function operationOutcomeToCodeSystemResult(
    opOutcome: unknown,
    code: string,
    system: string,
): CodeSystemValidationResult {
    if (operationOutcomeCannotResolveBinding(opOutcome)) {
        const issues = mapOperationOutcomeIssues(opOutcome);
        return { valid: false, reason: 'system-unresolvable',
            message: resolutionMessage(issues[0]?.message, `Terminology server could not resolve CodeSystem '${system}'`),
            ...(issues.length > 0 ? { issues } : {}) };
    }
    const issueValues = getOperationOutcomeIssueValues(opOutcome);
    if (issueValues && operationOutcomeHasRejection(opOutcome, ['code-invalid', 'invalid-code', 'invalid-display'])) {
        const issues = mapOperationOutcomeIssues(opOutcome);
        const msg = issues[0]?.message || `Unknown code '${code}' in CodeSystem '${system}'`;
        const result: CodeSystemValidationResult = {
            valid: false,
            message: msg,
            reason: issues.some(issue => issue.code === 'invalid-display') ? 'display-mismatch' : 'code-unknown',
            issues,
        };
        const rejectsDisplay = isTerminologyResponseRecord(opOutcome) && opOutcome.resourceType === 'OperationOutcome'
            && issueValues.some((issue, index) => {
                if (issues[index]?.code !== 'invalid-display' || !isTerminologyResponseRecord(issue)
                    || (issue.severity !== 'error' && issue.severity !== 'warning' && issue.severity !== 'fatal')
                    || !isTerminologyResponseRecord(issue.details) || !Array.isArray(issue.details.coding)) return false;
                const codes = issue.details.coding.flatMap(coding => isTerminologyResponseRecord(coding)
                    && coding.system === 'http://hl7.org/fhir/tools/CodeSystem/tx-issue-type'
                    && typeof coding.code === 'string' ? [coding.code] : []);
                return codes.length > 0 && codes.every(code => code === 'invalid-display');
            });
        return rejectsDisplay ? rejectedCodeSystemDisplayResult(result) : result;
    }

    return { valid: false, reason: 'server-failure',
        message: resolutionMessage(mapOperationOutcomeIssues(opOutcome)[0]?.message,
            `Terminology server returned no usable $validate-code result for '${code}' in '${system}'`) };
}

interface CodeSystemValidationRequestOptions {
  cacheKey: string;
  circuitBreaker: CircuitBreaker;
  circuitBreakers?: TerminologyCircuitBreakerRegistry;
  code: string;
  codeSystemVersion?: string;
  config: TerminologyResolutionConfig;
  display?: string;
  displayLanguage?: string;
  override?: TerminologyServerOverride;
  operationCache: TerminologyOperationCache;
  requestConfigBuilder: TerminologyRequestConfigBuilder;
  serverScope?: string;
  serverUrl: string;
  system: string;
}

function isSemanticOutcomeStatus(status: number | undefined): boolean {
  return status === 400 || status === 404 || status === 422;
}

function handleCodeSystemValidationError(
  circuitBreaker: CircuitBreaker,
  error: unknown,
  code: string,
  system: string,
  authoritativeSnomedEdition: boolean,
  circuitBreakers?: TerminologyCircuitBreakerRegistry,
  serverScope?: string,
): CodeSystemValidationResult {
  const httpResponse = getTerminologyHttpErrorResponse(error);

  if (httpResponse && isSemanticOutcomeStatus(httpResponse.status)) {
    const result = operationOutcomeToCodeSystemResult(httpResponse.data, code, system);
    if (result.reason === 'server-failure') {
      circuitBreaker.recordFailure();
      if (serverScope) circuitBreakers?.releaseHostHalfOpenProbe?.(serverScope);
      return result;
    }
    circuitBreaker.recordSuccess();
    if (serverScope) circuitBreakers?.recordHostSuccess?.(serverScope);
    if (result.reason === 'code-unknown' && isSnomedNationalExtensionSystemCode(system, code) && !authoritativeSnomedEdition) {
      logger.debug(
        '[TerminologyApiClient] SNOMED national-extension code could not be verified; failing open',
        {
          ...terminologyTargetMetadata(system, code),
          status: httpResponse.status,
        },
      );
      return buildSnomedNationalExtensionUnverifiedResult(code, system);
    }
    return result;
  }

  if (!isRateLimitedTerminologyError(error)) {
    circuitBreaker.recordFailure();
    if (serverScope) {
      if (isHostUnreachableError(error)) circuitBreakers?.recordTransportFailure?.(serverScope);
      else circuitBreakers?.releaseHostHalfOpenProbe?.(serverScope);
    }
  } else if (serverScope) {
    circuitBreakers?.releaseHostHalfOpenProbe?.(serverScope);
  }
  logger.warn('[TerminologyApiClient] CodeSystem validation failed', {
    ...validationFailureMetadata(error),
    ...(typeof httpResponse?.status === 'number' ? { status: httpResponse.status } : {}),
  });
  return { valid: false, reason: 'server-failure',
    message: 'The terminology server request failed; CodeSystem validation could not be completed.' };
}

export async function executeCodeSystemValidateCodeRequest({
  cacheKey,
  circuitBreaker,
  circuitBreakers,
  code,
  codeSystemVersion,
  config,
  display,
  displayLanguage,
  override,
  operationCache,
  requestConfigBuilder,
  serverScope,
  serverUrl,
  system,
}: CodeSystemValidationRequestOptions): Promise<CodeSystemValidationResult> {
  try {
    const [canonicalSystem, pipedVersion] = system.split('|');
    const effectiveVersion = codeSystemVersion ?? (pipedVersion || undefined);
    const params = {
      url: canonicalSystem,
      code,
      ...(effectiveVersion ? { version: effectiveVersion } : {}),
      ...(display ? { display } : {}),
      ...(displayLanguage ? { displayLanguage } : {}),
      _format: 'json',
    };

    logger.debug(
      '[TerminologyApiClient] Validating code in CodeSystem',
      terminologyTargetMetadata(serverUrl, system, code),
    );

    const { response, startedAt } = await executeWithRateLimitRetry(async () =>
      getTerminologyHttpTransport().get(
        `${serverUrl}/CodeSystem/$validate-code`,
        await requestConfigBuilder.build(
          resolveRequestAuthForOverride(override, config.serverUrl),
          getRemoteTerminologyTimeoutMs(
            config,
            DEFAULT_REMOTE_TERMINOLOGY_TIMEOUT_MS,
          ),
          params,
        ),
      ),
    );

    const result = parseCodeSystemValidationParameters(
      response.data,
      code,
      system,
      { authoritativeSnomedEdition: override?.authoritativeSnomedEdition, requestedVersion: effectiveVersion },
    );
    if (result.reason === 'server-failure') {
      circuitBreaker.recordFailure();
      if (serverScope) circuitBreakers?.releaseHostHalfOpenProbe?.(serverScope);
    } else {
      recordTerminologyResponse(
        circuitBreaker,
        config,
        'CodeSystem/$validate-code',
        serverUrl,
        startedAt,
      );
      if (serverScope) circuitBreakers?.recordHostSuccess?.(serverScope);
    }
    if (result.reason !== 'server-failure') operationCache.storeCodeSystemValidateCode(cacheKey, result);
    return result;
  } catch (error: unknown) {
    const result = handleCodeSystemValidationError(
      circuitBreaker,
      error,
      code,
      system,
      override?.authoritativeSnomedEdition === true,
      circuitBreakers,
      serverScope,
    );
    const httpResponse = getTerminologyHttpErrorResponse(error);
    if (isSemanticOutcomeStatus(httpResponse?.status) && result.reason !== 'server-failure') {
      operationCache.storeCodeSystemValidateCode(cacheKey, result);
    }
    return result;
  }
}

export interface CodeSystemValidationOperationContext {
  config: TerminologyResolutionConfig;
  circuitBreakers: TerminologyCircuitBreakerRegistry;
  operationCache: TerminologyOperationCache;
  pendingRequests: Map<string, Promise<CodeSystemValidationResult>>;
  remoteBudget: RemoteCodeSystemValidationBudget;
  requestBroker: TerminologyRequestBroker;
  requestConfigBuilder: TerminologyRequestConfigBuilder;
}

export async function validateCodeSystemRemotely(
  context: CodeSystemValidationOperationContext,
  code: string,
  system: string,
  display?: string,
  override?: TerminologyServerOverride,
  codeSystemVersion?: string,
  displayLanguage?: string,
): Promise<CodeSystemValidationResult> {
  const serverUrl = override?.url ?? context.config.serverUrl;
  if (!serverUrl) {
    logger.debug(
      '[TerminologyApiClient] No terminology server configured; skipping direct CodeSystem validation',
      terminologyTargetMetadata(system),
    );
    return {
      valid: true,
      reason: 'no-server',
      message: 'CodeSystem membership was not verified because no terminology server is configured.',
    };
  }
  const serverScope = getTerminologyServerScope(serverUrl, override?.auth ?? context.config.auth);
  const cacheKey = makeCodeSystemValidateCodeCacheKey(
    serverScope,
    system,
    code,
    display,
    codeSystemVersion,
    override?.authoritativeSnomedEdition === true,
    displayLanguage,
  );
  const cached = context.operationCache.getCodeSystemValidateCode(cacheKey);
  if (cached) {
    logger.debug('[TerminologyApiClient] CodeSystem validate-code cache hit', terminologyTargetMetadata(system, code));
    return cached;
  }
  return runSingleFlight(
    context.pendingRequests,
    context.operationCache.contextKey?.(cacheKey) ?? cacheKey,
    () => logger.debug(
      '[TerminologyApiClient] CodeSystem validate-code in-flight hit',
      terminologyTargetMetadata(system, code),
    ),
    async () => {
      const circuitBreaker = context.circuitBreakers.get('codesystem-validate-code', serverScope);
      const allowed = typeof context.circuitBreakers.allowRequest === 'function'
        ? await context.circuitBreakers.allowRequest('codesystem-validate-code', serverScope)
        : await circuitBreaker.allowRequest();
      if (!allowed) {
        logger.debug(
          '[TerminologyApiClient] CodeSystem $validate-code circuit open',
          terminologyTargetMetadata(serverUrl, system),
        );
        return {
          valid: true,
          reason: 'circuit-open',
          message: 'CodeSystem membership was not verified because the terminology server circuit is open.',
        };
      }
      if (!context.remoteBudget.reserve(serverUrl, context.config)) {
        context.circuitBreakers.releaseHalfOpenProbe?.('codesystem-validate-code', serverScope);
        return {
          valid: true,
          reason: 'remote-budget-exhausted',
          message: 'Remote CodeSystem validation budget exhausted; code/display was not verified remotely.',
        };
      }
      return context.requestBroker.run(
        serverScope,
        'codesystem-validate-code',
        getMaxConcurrentRemoteTerminologyRequests(context.config),
        () => executeCodeSystemValidateCodeRequest({
          cacheKey,
          circuitBreaker,
          circuitBreakers: context.circuitBreakers,
          code,
          codeSystemVersion,
          config: context.config,
          display,
          displayLanguage,
          override,
          operationCache: context.operationCache,
          requestConfigBuilder: context.requestConfigBuilder,
          serverScope,
          serverUrl,
          system,
        }),
      );
    },
  );
}

function cloneAuth(auth: TerminologyApiAuthConfig | undefined): TerminologyApiAuthConfig | undefined {
  return auth ? { ...auth } : undefined;
}

function cloneServer(server: TerminologyServerDescriptor): TerminologyServerDescriptor {
  return {
    ...server,
    fhirVersions: [...server.fhirVersions],
    preferredSystems: server.preferredSystems ? [...server.preferredSystems] : undefined,
    snomedEditions: server.snomedEditions ? [...server.snomedEditions] : undefined,
    capabilities: server.capabilities
      ? {
          ...server.capabilities,
          notableSystems: server.capabilities.notableSystems
            ? [...server.capabilities.notableSystems]
            : undefined,
        }
      : undefined,
    authConfig: cloneAuth(server.authConfig),
  };
}

function snapshotCodeSystemDefaults(value: Record<string, string> | undefined): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== 'object' || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    throw new TypeError('CodeSystem default versions require a plain canonical-to-version map');
  }
  const keys = Reflect.ownKeys(value);
  if (keys.length > 64) throw new TypeError('CodeSystem default versions exceed 64 systems');
  const entries = new Map<string, string>();
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== 'string' || !descriptor || !Object.hasOwn(descriptor, 'value')
      || !/^[A-Za-z][A-Za-z0-9+.-]*:[!-~]+$/.test(key) || key.includes('|') || key.length > 2048
      || typeof descriptor.value !== 'string' || !/^[!-~]+$/.test(descriptor.value)
      || descriptor.value.includes('|') || descriptor.value.length > 512) {
      throw new TypeError('CodeSystem default versions require exact canonical and business version strings');
    }
    const canonical = normalizeCodeSystemIdentity(key);
    if (entries.has(canonical) && entries.get(canonical) !== descriptor.value) {
      throw new TypeError('Registered CodeSystem identifiers cannot select conflicting default versions');
    }
    entries.set(canonical, descriptor.value);
  }
  if (entries.size === 0) return undefined;
  return Object.freeze(Object.fromEntries([...entries].sort(([left], [right]) => left.localeCompare(right))));
}

export function resolveCodeSystemVersion(
  config: Pick<TerminologyResolutionConfig, 'defaultCodeSystemVersions'>,
  system: string | undefined,
  requestedVersion?: string,
): string | undefined {
  if (requestedVersion !== undefined || !system) return requestedVersion;
  const [canonical, pipedVersion] = system.split('|');
  if (pipedVersion !== undefined) return pipedVersion;
  const defaults = config.defaultCodeSystemVersions;
  const descriptor = defaults && Object.getOwnPropertyDescriptor(defaults, normalizeCodeSystemIdentity(canonical));
  return descriptor && Object.hasOwn(descriptor, 'value') && typeof descriptor.value === 'string'
    ? descriptor.value : undefined;
}

export function snapshotTerminologyConfig(
  config: TerminologyResolutionConfig,
): TerminologyResolutionConfig {
  return {
    ...config,
    defaultCodeSystemVersions: snapshotCodeSystemDefaults(config.defaultCodeSystemVersions),
    auth: cloneAuth(config.auth),
    servers: config.servers?.map(cloneServer),
    serverDelegation: config.serverDelegation ? { ...config.serverDelegation } : undefined,
    twoPhaseExpansion: config.twoPhaseExpansion ? { ...config.twoPhaseExpansion } : undefined,
  };
}

export function terminologyConfigsEqual(
  left: TerminologyResolutionConfig,
  right: TerminologyResolutionConfig,
): boolean {
  return getConfiguredTerminologyProvider(left) === getConfiguredTerminologyProvider(right)
    && JSON.stringify(left) === JSON.stringify(right);
}

export function terminologyAuthConfigsEqual(
  left: TerminologyApiAuthConfig | undefined,
  right: TerminologyApiAuthConfig | undefined,
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

export interface TerminologySubsumptionOperationContext {
  circuitBreakers: TerminologyCircuitBreakerRegistry;
  getConfig: () => TerminologyResolutionConfig;
  operationCache: TerminologyOperationCache;
  pendingRequests: Map<string, Promise<SubsumptionOutcome>>;
  requestBroker: TerminologyRequestBroker;
  requestConfigBuilder: TerminologyRequestConfigBuilder;
}

export async function executeRemoteSubsumption(
  context: TerminologySubsumptionOperationContext,
  input: {
    codeA: string;
    codeB: string;
    system: string;
    override?: TerminologyServerOverride;
  },
): Promise<SubsumptionOutcome> {
  const config = context.getConfig();
  if (!canDelegateCodeValidation(config)) return 'unknown';
  const serverUrl = input.override?.url ?? config.serverUrl;
  if (!serverUrl) return 'unknown';
  const serverScope = getTerminologyServerScope(
    serverUrl,
    input.override?.auth ?? config.auth,
  );

  const cacheKey = makeSubsumesCacheKey(
    serverScope,
    input.system,
    input.codeA,
    input.codeB,
  );
  const cached = context.operationCache.getSubsumes(cacheKey);
  if (cached !== undefined) {
    logger.debug('[TerminologyApiClient] $subsumes cache hit', {
      ...terminologyTargetMetadata(input.system, input.codeA, input.codeB),
      cachedResult: cached,
    });
    return cached;
  }

  return runSingleFlight(
    context.pendingRequests,
    context.operationCache.contextKey?.(cacheKey) ?? cacheKey,
    () => logger.debug(
      '[TerminologyApiClient] $subsumes in-flight hit',
      terminologyTargetMetadata(input.system, input.codeA, input.codeB),
    ),
    async () => {
      const circuitBreaker = context.circuitBreakers.get('subsumes', serverScope);
      const allowed = typeof context.circuitBreakers.allowRequest === 'function'
        ? await context.circuitBreakers.allowRequest('subsumes', serverScope)
        : await circuitBreaker.allowRequest();
      if (!allowed) {
        logger.debug(
          '[TerminologyApiClient] $subsumes circuit open',
          terminologyTargetMetadata(serverUrl, input.system, input.codeA, input.codeB),
        );
        return 'unknown';
      }
      const brokerConfig = context.getConfig();
      return context.requestBroker.run(
        serverScope,
        'codesystem-subsumes',
        getMaxConcurrentRemoteTerminologyRequests(brokerConfig),
        () => executeSubsumesRequest({
          cacheKey,
          circuitBreaker,
          circuitBreakers: context.circuitBreakers,
          codeA: input.codeA,
          codeB: input.codeB,
          config: context.getConfig(),
          override: input.override,
          operationCache: context.operationCache,
          requestConfigBuilder: context.requestConfigBuilder,
          serverScope,
          serverUrl,
          system: input.system,
        }),
      );
    },
  );
}

export interface TerminologyValueSetOperationsContext {
  cache: ValueSetCache;
  circuitBreakers: TerminologyCircuitBreakerRegistry;
  getConfig: () => TerminologyResolutionConfig;
  operationCache: TerminologyOperationCache;
  pendingValidateCodeRequests: Map<string, Promise<RemoteValueSetValidationResult>>;
  requestBroker: TerminologyRequestBroker;
  requestConfigBuilder: TerminologyRequestConfigBuilder;
}

function undecidedValueSetValidation(
  reason: RemoteValueSetValidationResult['reason'],
  serverUrl: string | undefined,
  accepted = false,
): RemoteValueSetValidationResult {
  return { accepted, outcome: 'unverified', reason, ...(serverUrl ? { serverUrl } : {}) };
}

export interface RemoteValueSetValidationInput {
  code: string;
  system?: string;
  valueSetUrl: string;
  bindingStrength?: 'required' | 'extensible' | 'preferred' | 'example';
  override?: TerminologyServerOverride;
  codeSystemVersion?: string;
  valueSet?: ValueSet;
}

export async function validateCodeAgainstRemoteValueSet(
  context: TerminologyValueSetOperationsContext,
  input: RemoteValueSetValidationInput,
): Promise<RemoteValueSetValidationResult> {
  const config = context.getConfig();
  const serverUrl = input.override?.url ?? config.serverUrl;
  if (!canDelegateCodeValidation(config)) return undecidedValueSetValidation('delegation-disabled', serverUrl);
  if (!serverUrl) return undecidedValueSetValidation('no-server', undefined);
  const serverScope = getTerminologyServerScope(
    serverUrl,
    input.override?.auth ?? config.auth,
  );

  const definitionKey = input.valueSet
    ? `${input.valueSetUrl}|definition:${createHash('sha256').update(JSON.stringify(input.valueSet)).digest('hex')}`
    : input.valueSetUrl;
  const valueSetNotResolvableKey = makeValueSetNotResolvableCacheKey(
    serverScope,
    definitionKey,
    input.system,
    input.codeSystemVersion,
  );
  if (context.operationCache.getValueSetNotResolvable(valueSetNotResolvableKey)) {
    logger.debug(
      '[TerminologyApiClient] validate-code ValueSet not-resolvable cache hit',
      terminologyTargetMetadata(input.valueSetUrl),
    );
    return undecidedValueSetValidation('value-set-not-found', serverUrl, true);
  }

  const cacheKey = makeValidateCodeCacheKey(
    serverScope,
    input.system,
    input.code,
    definitionKey,
    input.bindingStrength,
    input.codeSystemVersion,
  );
  const cached = context.operationCache.getValidateCode(cacheKey);
  if (cached !== undefined) {
    logger.debug('[TerminologyApiClient] validate-code cache hit', {
      ...terminologyTargetMetadata(input.system, input.code, input.valueSetUrl),
      cachedResult: cached,
    });
    return { ...cached, cacheHit: true };
  }

  return runSingleFlight(
    context.pendingValidateCodeRequests,
    context.operationCache.contextKey?.(cacheKey) ?? cacheKey,
    () => logger.debug(
      '[TerminologyApiClient] validate-code in-flight hit',
      terminologyTargetMetadata(input.system, input.code, input.valueSetUrl),
    ),
    async () => {
      const circuitBreaker = context.circuitBreakers.get(
        'valueset-validate-code',
        serverScope,
      );
      const allowed = typeof context.circuitBreakers.allowRequest === 'function'
        ? await context.circuitBreakers.allowRequest('valueset-validate-code', serverScope)
        : await circuitBreaker.allowRequest();
      if (!allowed) {
        logger.debug(
          '[TerminologyApiClient] $validate-code circuit open',
          terminologyTargetMetadata(serverUrl, input.system, input.code, input.valueSetUrl),
        );
        return undecidedValueSetValidation('circuit-open', serverUrl);
      }
      const requestConfig = context.getConfig();
      return executeValueSetValidateCodeRequest({
        bindingStrength: input.bindingStrength,
        cacheKey,
        circuitBreaker,
        circuitBreakers: context.circuitBreakers,
        code: input.code,
        codeSystemVersion: input.codeSystemVersion,
        config: requestConfig,
        fhirVersion: context.cache?.sourceContexts?.context?.()?.fhirVersion,
        override: input.override,
        requestConfigBuilder: context.requestConfigBuilder,
        operationCache: context.operationCache,
        serverScope,
        serverUrl,
        system: input.system,
        valueSetUrl: input.valueSetUrl,
        valueSet: input.valueSet,
        valueSetNotResolvableKey,
      }, context.requestBroker, getMaxConcurrentRemoteTerminologyRequests(requestConfig));
    },
  );
}

export async function executeRemoteValueSetExpansion(
  context: TerminologyValueSetOperationsContext,
  valueSetUrl: string,
  override?: TerminologyServerOverride,
): Promise<Set<string> | null> {
  return (await executeRemoteValueSetExpansionWithProvenance(context, valueSetUrl, override))?.codes ?? null;
}

export async function executeRemoteValueSetExpansionWithProvenance(
  context: TerminologyValueSetOperationsContext,
  valueSetUrl: string,
  override?: TerminologyServerOverride,
): Promise<RemoteValueSetExpansionWithProvenance | null> {
  const config = context.getConfig();
  if (!canDelegateValueSetExpansion(config)) return null;
  return expandValueSetViaTerminologyServerWithProvenance({
    broker: context.requestBroker,
    circuitBreakers: context.circuitBreakers,
    cache: context.cache,
    config,
    override,
    requestConfigBuilder: context.requestConfigBuilder,
    valueSetUrl,
  });
}

export function executeRemoteValueSetResourceExpansion(
  context: TerminologyValueSetOperationsContext,
  valueSetUrl: string,
): Promise<ValueSet | null> {
  return expandValueSetResourceViaTerminologyServer({
    broker: context.requestBroker,
    circuitBreakers: context.circuitBreakers,
    cache: context.cache,
    config: context.getConfig(),
    requestConfigBuilder: context.requestConfigBuilder,
    valueSetUrl,
  });
}

export function isRemoteValueSetNotResolvable(
  context: TerminologyValueSetOperationsContext,
  valueSetUrl: string,
  override?: TerminologyServerOverride,
  system?: string,
  codeSystemVersion?: string,
): boolean {
  const config = context.getConfig();
  const serverUrl = override?.url ?? config.serverUrl;
  if (!serverUrl) return false;
  const serverScope = getTerminologyServerScope(
    serverUrl,
    override?.auth ?? config.auth,
  );
  return context.operationCache.getValueSetNotResolvable(
    makeValueSetNotResolvableCacheKey(
      serverScope,
      valueSetUrl,
      system,
      codeSystemVersion,
    ),
  ) === true;
}

/** Owns mutable request state shared by terminology API operations. */
export class TerminologyApiClientRuntime {
  private config: TerminologyResolutionConfig;
  private readonly configGetter?: () => TerminologyResolutionConfig;
  private readonly requestConfigBuilder = new TerminologyRequestConfigBuilder(
    () => this.getConfig().auth,
  );
  private readonly remoteCodeSystemBudget = new RemoteCodeSystemValidationBudget();
  private readonly pendingValidateCodeRequests = new Map<
    string,
    Promise<RemoteValueSetValidationResult>
  >();
  private readonly pendingSubsumesRequests = new Map<string, Promise<SubsumptionOutcome>>();
  private readonly pendingCodeSystemValidateCodeRequests = new Map<
    string,
    Promise<CodeSystemValidationResult>
  >();

  constructor(
    config: TerminologyResolutionConfig | (() => TerminologyResolutionConfig),
    private readonly cache: ValueSetCache = new ValueSetCache(),
    private readonly operationCache: TerminologyOperationCache = new TerminologyOperationCache(),
    private readonly circuitBreakers = new TerminologyCircuitBreakerRegistry(),
    private readonly requestBroker: TerminologyRequestBroker = sharedTerminologyRequestBroker,
  ) {
    this.operationCache.bindSourceContexts(cache.sourceContexts);
    if (typeof config === 'function') {
      this.configGetter = config;
      this.config = snapshotTerminologyConfig(config());
    } else {
      this.config = snapshotTerminologyConfig(config);
    }
  }

  setConfig(config: TerminologyResolutionConfig): void {
    const nextConfig = snapshotTerminologyConfig(config);
    if (terminologyConfigsEqual(this.config, nextConfig)) return;
    const authChanged = !terminologyAuthConfigsEqual(this.config.auth, nextConfig.auth);
    this.config = nextConfig;
    if (authChanged) this.requestConfigBuilder.resetAuthCache();
    this.remoteCodeSystemBudget.reset();
  }

  getConfig(): TerminologyResolutionConfig {
    return this.configGetter ? this.configGetter() : this.config;
  }

  valueSetOperationsContext(): TerminologyValueSetOperationsContext {
    return {
      cache: this.cache,
      circuitBreakers: this.circuitBreakers,
      getConfig: () => this.getConfig(),
      operationCache: this.operationCache,
      pendingValidateCodeRequests: this.pendingValidateCodeRequests,
      requestBroker: this.requestBroker,
      requestConfigBuilder: this.requestConfigBuilder,
    };
  }

  codeSystemValidationContext(): CodeSystemValidationOperationContext {
    return {
      config: this.getConfig(),
      circuitBreakers: this.circuitBreakers,
      operationCache: this.operationCache,
      pendingRequests: this.pendingCodeSystemValidateCodeRequests,
      remoteBudget: this.remoteCodeSystemBudget,
      requestBroker: this.requestBroker,
      requestConfigBuilder: this.requestConfigBuilder,
    };
  }

  subsumptionContext(): TerminologySubsumptionOperationContext {
    return {
      circuitBreakers: this.circuitBreakers,
      getConfig: () => this.getConfig(),
      operationCache: this.operationCache,
      pendingRequests: this.pendingSubsumesRequests,
      requestBroker: this.requestBroker,
      requestConfigBuilder: this.requestConfigBuilder,
    };
  }
}
