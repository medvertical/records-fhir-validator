import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Zero-dependency leaf store for per-instance AsyncLocalStorage DI overrides.
 *
 * Kept separate from `validator-instance-di.ts` (which imports concrete host
 * interfaces) so `logger.ts`, `profile-source.ts`, `custom-rules-source.ts`,
 * `terminology-http-transport.ts`, and `terminology-request-broker.ts` can read
 * active overrides without introducing circular module dependencies.
 */
export interface ValidatorInstanceDiStoreRecord {
  readonly profileSource?: unknown;
  readonly profileSourceCaptureScope?: object;
  readonly profileSourceRevision?: number;
  readonly customRulesSource?: unknown;
  readonly logger?: unknown;
  readonly terminologyHttpTransport?: unknown;
  readonly terminologyBrokerObserver?: unknown;
}

export const validatorInstanceDiStorage = new AsyncLocalStorage<ValidatorInstanceDiStoreRecord | undefined>();

export function getActiveValidatorInstanceDiStore(): ValidatorInstanceDiStoreRecord | undefined {
  return validatorInstanceDiStorage.getStore();
}
