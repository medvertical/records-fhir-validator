import { AsyncLocalStorage } from 'node:async_hooks';
import type { ProfileSourceContext } from '../persistence/profile-source.js';
import type { TerminologyResolutionConfig } from './valueset-types.js';
import { currentPinnedCanonicalSource } from '../package/canonical-pin-scope.js';
import {
  createTerminologyProviderHost,
  getConfiguredTerminologyProvider,
  type TerminologyProvider,
} from '../terminology/terminology-provider.js';
import type {
  RemoteValueSetExpansionWithProvenance,
  TerminologyApiHost,
  TerminologyApiMethod,
  TerminologyApiOperations,
  TerminologyApiRequest,
  TerminologyApiResult,
} from './terminology-api-host-types.js';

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
