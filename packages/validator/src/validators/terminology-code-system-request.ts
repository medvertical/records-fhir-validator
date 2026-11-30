import { isAxiosError } from 'axios';
import { getTerminologyHttpTransport } from './terminology-http-transport.js';
import type { CircuitBreaker } from '../terminology/index.js';
import { logger } from '../logger.js';
import {
  executeWithRateLimitRetry,
  isRateLimitedTerminologyError,
} from './terminology-api-error-policy.js';
import {
  buildSnomedNationalExtensionUnverifiedResult,
  isSnomedNationalExtensionSystemCode,
  operationOutcomeToCodeSystemResult,
  parseCodeSystemValidationParameters,
} from './terminology-code-system-result.js';
import {
  DEFAULT_REMOTE_TERMINOLOGY_TIMEOUT_MS,
  getRemoteTerminologyTimeoutMs,
  recordTerminologyResponse,
} from './terminology-api-remote-policy.js';
import {
  resolveRequestAuthForOverride,
  type TerminologyRequestConfigBuilder,
} from './terminology-api-request-config.js';
import type { CodeSystemValidationResult } from './terminology-api-types.js';
import type {
  TerminologyResolutionConfig,
  TerminologyServerOverride,
} from './valueset-types.js';
import type { TerminologyOperationCache } from './terminology-operation-cache.js';
import { validationFailureMetadata } from '../utils/validation-execution-failure.js';
import { terminologyTargetMetadata } from '../utils/sensitive-logging-metadata.js';

interface CodeSystemValidationRequestOptions {
  cacheKey: string;
  circuitBreaker: CircuitBreaker;
  code: string;
  codeSystemVersion?: string;
  config: TerminologyResolutionConfig;
  display?: string;
  displayLanguage?: string;
  override?: TerminologyServerOverride;
  operationCache: TerminologyOperationCache;
  requestConfigBuilder: TerminologyRequestConfigBuilder;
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
): CodeSystemValidationResult {
  const axiosResponse = isAxiosError(error) ? error.response : undefined;

  if (axiosResponse && isSemanticOutcomeStatus(axiosResponse.status)) {
    const result = operationOutcomeToCodeSystemResult(axiosResponse.data, code, system);
    if (result.reason === 'server-failure') {
      circuitBreaker.recordFailure();
      return result;
    }
    circuitBreaker.recordSuccess();
    if (result.reason === 'code-unknown' && isSnomedNationalExtensionSystemCode(system, code) && !authoritativeSnomedEdition) {
      logger.debug(
        '[TerminologyApiClient] SNOMED national-extension code could not be verified; failing open',
        {
          ...terminologyTargetMetadata(system, code),
          status: axiosResponse.status,
        },
      );
      return buildSnomedNationalExtensionUnverifiedResult(code, system);
    }
    return result;
  }

  if (!isRateLimitedTerminologyError(error)) {
    circuitBreaker.recordFailure();
  }
  logger.warn('[TerminologyApiClient] CodeSystem validation failed', {
    ...validationFailureMetadata(error),
    ...(typeof axiosResponse?.status === 'number' ? { status: axiosResponse.status } : {}),
  });
  return { valid: false, reason: 'server-failure',
    message: 'The terminology server request failed; CodeSystem validation could not be completed.' };
}

export async function executeCodeSystemValidateCodeRequest({
  cacheKey,
  circuitBreaker,
  code,
  codeSystemVersion,
  config,
  display,
  displayLanguage,
  override,
  operationCache,
  requestConfigBuilder,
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
      { authoritativeSnomedEdition: override?.authoritativeSnomedEdition, requestedVersion: codeSystemVersion },
    );
    if (result.reason === 'server-failure') circuitBreaker.recordFailure();
    else recordTerminologyResponse(
      circuitBreaker,
      config,
      'CodeSystem/$validate-code',
      serverUrl,
      startedAt,
    );
    if (result.reason !== 'server-failure') operationCache.storeCodeSystemValidateCode(cacheKey, result);
    return result;
  } catch (error: unknown) {
    const result = handleCodeSystemValidationError(
      circuitBreaker,
      error,
      code,
      system,
      override?.authoritativeSnomedEdition === true,
    );
    const axiosResponse = isAxiosError(error) ? error.response : undefined;
    if (isSemanticOutcomeStatus(axiosResponse?.status) && result.reason !== 'server-failure') {
      operationCache.storeCodeSystemValidateCode(cacheKey, result);
    }
    return result;
  }
}
