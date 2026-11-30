import { createHash } from 'node:crypto';
import { stableStringify } from '@records-fhir/validation-types';
import { getProfileSourceCaptureScope } from '../persistence/profile-source.js';
import { TerminologyApiClient } from '../validators/terminology-api-client.js';
import { ValueSetCache } from '../validators/valueset-cache.js';
import type { TerminologyApiHost, TerminologyApiMethod, TerminologyApiRequest } from '../validators/terminology-api-host-dispatch.js';
import { withoutTerminologyApiHost } from '../validators/terminology-api-host-dispatch.js';
import { withPinnedCanonicalSource } from '../package/canonical-pin-scope.js';
import { isVerifiedCodeSystemResult, isRejectedCodeSystemDisplayResult,
  verifiedCodeSystemResult, rejectedCodeSystemDisplayResult } from '../validators/code-system-validation-evidence.js';
import type { CodeSystemValidationResult } from '../validators/terminology-api-types.js';

export { withTerminologyApiHost } from '../validators/terminology-api-host-dispatch.js';
export type { TerminologyApiHost, TerminologyApiMethod, TerminologyApiRequest, TerminologyApiResult } from '../validators/terminology-api-host-dispatch.js';

/** One host owns remote operation state across CPU workers; metadata scopes never share clients. */
export function createTerminologyApiHost(): TerminologyApiHost & { clear(organizationId?: number): void } {
  const clients = new Map<string, { api: TerminologyApiClient; cache: ValueSetCache; organizationId?: number }>();
  let source = getProfileSourceCaptureScope();
  const methods = new Set<TerminologyApiMethod>(['expandValueSet', 'expandValueSetResource', 'expandValueSetWithProvenance',
    'validateCode', 'validateCodeAttempt', 'validateCodeInCodeSystem', 'subsumes', 'isValueSetNotResolvable']);
  return {
    clear(organizationId) {
      if (organizationId === undefined) clients.clear();
      else for (const [key, client] of clients) if (client.organizationId === organizationId) clients.delete(key);
    },
    execute<M extends TerminologyApiMethod>(request: TerminologyApiRequest<M>): ReturnType<TerminologyApiClient[M]> {
      if (!methods.has(request.method)) throw new Error('Unsupported terminology operation');
      if (source !== getProfileSourceCaptureScope()) { clients.clear(); source = getProfileSourceCaptureScope(); }
      const key = createHash('sha256').update(stableStringify([request.config, request.context])).digest('hex');
      let client = clients.get(key);
      if (!client) {
        if (clients.size >= 32) clients.delete(clients.keys().next().value!);
        const cache = new ValueSetCache();
        client = { cache, api: new TerminologyApiClient(request.config, cache), organizationId: request.context?.organizationId };
        clients.set(key, client);
      }
      const { cache, api } = client;
      return cache.sourceContexts.runWith(request.context,
        () => withPinnedCanonicalSource(request.canonicalPin,
          () => withoutTerminologyApiHost(() => Reflect.apply(api[request.method], api, request.args)))) as ReturnType<TerminologyApiClient[M]>;
    },
  };
}

export interface TerminologyResultAuthority { verified: boolean; rejectedDisplay: boolean }

/** Preserve parser-issued evidence through a trusted host channel; JSON fields cannot establish it. */
export function captureTerminologyResultAuthority(result: CodeSystemValidationResult): TerminologyResultAuthority {
  return { verified: isVerifiedCodeSystemResult(result), rejectedDisplay: isRejectedCodeSystemDisplayResult(result) };
}

export function restoreTerminologyResultAuthority(result: unknown, authority: TerminologyResultAuthority): void {
  if (!result || typeof result !== 'object' || !('valid' in result) || typeof result.valid !== 'boolean'
    || typeof authority.verified !== 'boolean' || typeof authority.rejectedDisplay !== 'boolean') {
    throw new Error('Invalid terminology result authority');
  }
  const outcome = result as CodeSystemValidationResult;
  if (authority.verified) verifiedCodeSystemResult(outcome);
  if (authority.rejectedDisplay) rejectedCodeSystemDisplayResult(outcome);
}
