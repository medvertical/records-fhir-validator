import type { TerminologyServerAttempt } from '../issues/unverified-binding-diagnostic.js';
import type { BindingStrength } from './valueset-display-utils.js';
import type { FhirVersion } from './valueset-expansion-cache-key.js';
import type { TerminologyApiClient } from './terminology-api-client.js';
import type { RemoteValueSetValidationResult } from './terminology-api-types.js';
import type { ValueSetPackageLoader } from './valueset-package-loader.js';
import type {
  CodeBindingOutcome,
  TerminologyServerOverride,
} from './valueset-types.js';
import { loadInlineValueSet } from './valueset-inline-definition.js';

type ValidateCodeViaTerminologyServerOptions = {
  apiClient: TerminologyApiClient;
  packageLoader: ValueSetPackageLoader;
  hasTerminologyServer: (override?: { url: string }) => boolean;
  code: string;
  system: string | undefined;
  valueSetUrl: string;
  bindingStrength: BindingStrength | undefined;
  override: TerminologyServerOverride | undefined;
  fhirVersion?: FhirVersion;
  codeSystemVersion?: string;
  /** Other eligible servers, asked in order when the routed server cannot answer. */
  fallbackServers?: TerminologyServerOverride[];
  /** Receives one entry per server that left the check undecided. */
  attempts?: TerminologyServerAttempt[];
};

export interface TerminologyServerBindingValidationResult extends RemoteValueSetValidationResult {
  /** True when local compose metadata proved emptiness without consulting a remote server. */
  localEmptyCompose?: boolean;
}

const MAX_PROBED_KEYS_PER_CLIENT = 4_096;
type ProbeState = { probed: Set<string>; pending: Map<string, Promise<void>> };
const probeStateByClient = new WeakMap<object, ProbeState>();

function getProbeState(apiClient: object): ProbeState {
  let state = probeStateByClient.get(apiClient);
  if (!state) {
    state = { probed: new Set(), pending: new Map() };
    probeStateByClient.set(apiClient, state);
  }
  return state;
}

function recordProbedKey(probed: Set<string>, key: string): void {
  if (probed.has(key)) return;
  if (probed.size >= MAX_PROBED_KEYS_PER_CLIENT) {
    const oldest = probed.values().next().value;
    if (oldest !== undefined) probed.delete(oldest);
  }
  probed.add(key);
}

export async function validateCodeViaTerminologyServerResult({
  apiClient,
  packageLoader,
  code,
  system,
  valueSetUrl,
  bindingStrength,
  override,
  fhirVersion,
  codeSystemVersion,
  fallbackServers,
  attempts,
}: ValidateCodeViaTerminologyServerOptions): Promise<TerminologyServerBindingValidationResult> {
  const valueSet = await loadInlineValueSet(packageLoader, valueSetUrl, fhirVersion, system);
  if (system && valueSet?.compose?.include?.length === 0) {
    return {
      accepted: false,
      outcome: 'invalid',
      localEmptyCompose: true,
      ...(valueSet.version ? { valueSetVersion: valueSet.version } : {}),
    };
  }
  const resolvedCanonical = valueSet?.version && !valueSetUrl.includes('|')
    ? `${valueSetUrl}|${valueSet.version}` : valueSetUrl;
  const probeState = getProbeState(apiClient);
  const runServerAttempt = async (
    candidate: TerminologyServerOverride | undefined,
  ): Promise<RemoteValueSetValidationResult> => {
    const byCanonical = await apiClient.validateCodeAttempt(
      code,
      system,
      resolvedCanonical,
      bindingStrength,
      candidate,
      codeSystemVersion,
    );
    if (byCanonical.outcome !== 'unverified' || !valueSet) return byCanonical;
    return apiClient.validateCodeAttempt(code, system, resolvedCanonical, bindingStrength, candidate, codeSystemVersion, valueSet);
  };
  const validateOnServer = async (
    candidate: TerminologyServerOverride | undefined,
  ): Promise<RemoteValueSetValidationResult> => {
    const probeKey = JSON.stringify([candidate?.url ?? '', resolvedCanonical, system ?? '', codeSystemVersion ?? '', Boolean(valueSet)]);
    if (!probeState.probed.has(probeKey)) {
      while (!probeState.probed.has(probeKey)) {
        const activeProbe = probeState.pending.get(probeKey);
        if (!activeProbe) break;
        await activeProbe;
      }
      if (!probeState.probed.has(probeKey)) {
        const deferred = Promise.withResolvers<void>();
        probeState.pending.set(probeKey, deferred.promise);
        let markProbed = false;
        try {
          const outcome = await runServerAttempt(candidate);
          if (outcome.reason !== 'server-failure' && outcome.reason !== 'circuit-open') {
            markProbed = true;
          }
          return outcome;
        } finally {
          if (markProbed) recordProbedKey(probeState.probed, probeKey);
          if (probeState.pending.get(probeKey) === deferred.promise) probeState.pending.delete(probeKey);
          deferred.resolve();
        }
      }
    }
    return runServerAttempt(candidate);
  };
  // The routed server answers first. A server that cannot resolve the value
  // set, or fails, hands the check to the next eligible one instead of ending
  // it as unverified: a value set unknown to one public server is often known
  // to the next. Only the server that actually delivered the outcome provides
  // the evidence for the result.
  for (const candidate of [override, ...(fallbackServers ?? [])]) {
    const result = await validateOnServer(candidate);
    if (result.outcome !== 'unverified') {
      const valueSetVersion = result.valueSetVersion ?? valueSet?.version;
      return {
        ...result,
        ...(valueSetVersion ? { valueSetVersion } : {}),
      };
    }
    attempts?.push({
      url: result.serverUrl ?? candidate?.url ?? '',
      reason: result.reason ?? 'value-set-not-found',
    });
  }
  return {
    accepted: false,
    outcome: 'unverified',
    ...(codeSystemVersion ? { requestedCodeSystemVersion: codeSystemVersion } : {}),
  };
}

export async function validateCodeViaTerminologyServerWithFilters(
  options: ValidateCodeViaTerminologyServerOptions,
): Promise<CodeBindingOutcome> {
  return (await validateCodeViaTerminologyServerResult(options)).outcome;
}
