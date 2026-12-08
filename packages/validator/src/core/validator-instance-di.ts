import { validatorInstanceDiStorage } from './validator-instance-di-store.js';
import type { EngineLogger } from '../logger.js';
import type { CustomRulesSource } from '../persistence/custom-rules-source.js';
import type { ProfileSource } from '../persistence/profile-source.js';
import type { TerminologyHttpTransport } from '../validators/terminology-http-transport.js';
import type { TerminologyBrokerObserver } from '../validators/terminology-request-broker.js';

/** Optional per-instance dependency overrides accepted by `RecordsValidatorConfig`. */
export interface ValidatorInstanceDiOptions {
  /** Instance-scoped profile source; overrides module-global `setProfileSource()`. */
  profileSource?: ProfileSource;
  /** Instance-scoped custom rules source; overrides module-global `setCustomRulesSource()`. */
  customRulesSource?: CustomRulesSource;
  /** Instance-scoped engine logger; overrides module-global `setEngineLogger()`. */
  logger?: EngineLogger;
  /** Instance-scoped HTTP transport for terminology calls; overrides `setTerminologyHttpTransport()`. */
  terminologyHttpTransport?: TerminologyHttpTransport;
  /** Instance-scoped terminology broker observer; overrides `setTerminologyBrokerObserver()`. */
  terminologyBrokerObserver?: TerminologyBrokerObserver;
}

/** Immutable ALS payload bound for the lifetime of a `RecordsValidator` instance call. */
export interface ValidatorInstanceDiContext extends ValidatorInstanceDiOptions {
  readonly profileSourceCaptureScope?: object;
  readonly profileSourceRevision?: number;
}

let nextInstanceProfileSourceRevisionId = -1;

/** Build an instance DI scope when at least one override is configured; otherwise `undefined`. */
export function createValidatorInstanceDiContext(
  options: ValidatorInstanceDiOptions,
): ValidatorInstanceDiContext | undefined {
  const {
    profileSource,
    customRulesSource,
    logger,
    terminologyHttpTransport,
    terminologyBrokerObserver,
  } = options;

  if (
    profileSource === undefined
    && customRulesSource === undefined
    && logger === undefined
    && terminologyHttpTransport === undefined
    && terminologyBrokerObserver === undefined
  ) {
    return undefined;
  }

  return {
    ...(profileSource !== undefined
      ? {
          profileSource,
          profileSourceCaptureScope: {},
          profileSourceRevision: nextInstanceProfileSourceRevisionId--,
        }
      : {}),
    ...(customRulesSource !== undefined ? { customRulesSource } : {}),
    ...(logger !== undefined ? { logger } : {}),
    ...(terminologyHttpTransport !== undefined ? { terminologyHttpTransport } : {}),
    ...(terminologyBrokerObserver !== undefined ? { terminologyBrokerObserver } : {}),
  };
}

/** Return the active instance-scoped DI context, or `undefined` when using module-global defaults. */
export function getActiveValidatorInstanceDi(): ValidatorInstanceDiContext | undefined {
  return validatorInstanceDiStorage.getStore() as ValidatorInstanceDiContext | undefined;
}

/**
 * Execute `operation` inside the validator instance's DI scope.
 *
 * When `context` is `undefined` and no outer instance scope is active, runs directly
 * with zero AsyncLocalStorage overhead. When an outer scope IS active, binds `undefined`
 * so an unconfigured instance still resolves module-global defaults cleanly.
 */
export function runWithValidatorInstanceDi<T>(
  context: ValidatorInstanceDiContext | undefined,
  operation: () => T,
): T {
  if (context === undefined && validatorInstanceDiStorage.getStore() === undefined) {
    return operation();
  }
  return validatorInstanceDiStorage.run(context, operation);
}
