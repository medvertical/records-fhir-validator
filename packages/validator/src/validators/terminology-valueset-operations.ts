import { makeValueSetNotResolvableCacheKey } from './terminology-api-cache.js';
import type { RemoteValueSetExpansionWithProvenance } from './terminology-api-host-dispatch.js';
import { getTerminologyServerScope } from './terminology-server-scope.js';
import {
  expandValueSetResourceViaTerminologyServer,
  expandValueSetViaTerminologyServerWithProvenance,
} from './terminology-valueset-expand-request.js';
import type { TerminologyValueSetOperationsContext } from './terminology-valueset-operation-context.js';
import { canDelegateValueSetExpansion } from './valueset-delegation-policy.js';
import type { TerminologyServerOverride, ValueSet } from './valueset-types.js';

export type { TerminologyValueSetOperationsContext } from './terminology-valueset-operation-context.js';
export { validateCodeAgainstRemoteValueSet } from './terminology-valueset-validation-operation.js';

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
