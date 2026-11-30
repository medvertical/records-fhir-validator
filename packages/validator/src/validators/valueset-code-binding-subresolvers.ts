import type {
  TerminologyServerAttempt,
  UnverifiedBindingDiagnostic,
} from '../issues/unverified-binding-diagnostic.js';
import { codeSystemCanonicalsEquivalent } from './code-system-canonical-aliases.js';
import { resolveCodeSystemVersion } from './terminology-config-snapshot.js';
import type { FhirVersion } from './valueset-expansion-cache-key.js';
import type { ValueSetPackageLoader } from './valueset-package-loader.js';
import type { TwoPhaseShadowEvaluator } from './valueset-two-phase-shadow.js';
import type { BindingStrength } from './valueset-display-utils.js';
import type {
  CodeBindingOutcome,
  TerminologyDiagnostics,
  TerminologyResolutionConfig,
  TerminologyServerOverride,
  TerminologyUnverifiedReason,
} from './valueset-types.js';
import { recordTerminologyDelegation, recordTerminologyReason } from './valueset-diagnostics.js';
import { canDelegateCodeValidation } from './valueset-delegation-policy.js';
import { isSnomedEditionRouteMissing } from './valueset-server-routing.js';
import type { LocalFilteredBinding } from './valueset-filtered-local-binding.js';
import { resolveVersionedLocalBinding, type LocalCodeSystemLookup } from './valueset-versioned-local-binding.js';
import type { TerminologyServerBindingValidationResult } from './valueset-terminology-server-validation.js';
import {
  splitValueSetCanonical,
  type BindingResolutionEvidence,
  type ValueSetExpansionProvenance,
} from './terminology-binding-evidence-context.js';
import {
  buildRemoteBindingEvidence,
  buildUnverifiedBindingEvidence,
  buildVersionedLocalBindingEvidence,
} from './valueset-binding-evidence-builder.js';

export interface CodeBindingResolutionDeps {
  getExpandedValueSet: (valueSetUrl: string, fhirVersion?: FhirVersion) => Promise<Set<string>>;
  getExpansionProvenance?: (valueSetUrl: string, fhirVersion?: FhirVersion) => ValueSetExpansionProvenance | undefined;
  wasExpansionCached?: (valueSetUrl: string, fhirVersion?: FhirVersion) => boolean;
  getSnapshotSha256?: () => string | undefined;
  hasTerminologyServer: (override?: { url: string }, fhirVersion?: FhirVersion) => boolean;
  packageLoader: ValueSetPackageLoader;
  resolutionConfig: TerminologyResolutionConfig;
  validateLocalCodeSystem?: LocalCodeSystemLookup;
  resolveServerForSystem: (
    system?: string,
    fhirVersion?: FhirVersion,
    codeSystemVersion?: string,
  ) => TerminologyServerOverride | undefined;
  terminologyDiagnostics: TerminologyDiagnostics;
  twoPhaseShadow: TwoPhaseShadowEvaluator;
  /** Receives the explanation whenever the outcome is `unverified`. */
  recordUnverifiedBinding?: (diagnostic: UnverifiedBindingDiagnostic) => void;
  /** Receives non-clinical binding evidence for valid, invalid, and unverified outcomes. */
  recordBindingEvidence?: (evidence: BindingResolutionEvidence) => void;
  validateViaServer: (
    code: string,
    system: string | undefined,
    valueSetUrl: string,
    bindingStrength: BindingStrength,
    override: TerminologyServerOverride | undefined,
    fhirVersion?: FhirVersion,
    codeSystemVersion?: string,
    attempts?: TerminologyServerAttempt[],
  ) => Promise<CodeBindingOutcome>;
  validateViaServerResult?: (
    code: string,
    system: string | undefined,
    valueSetUrl: string,
    bindingStrength: BindingStrength,
    override: TerminologyServerOverride | undefined,
    fhirVersion?: FhirVersion,
    codeSystemVersion?: string,
    attempts?: TerminologyServerAttempt[],
  ) => Promise<TerminologyServerBindingValidationResult>;
}

export interface UnverifiedContext {
  localExpansion: UnverifiedBindingDiagnostic['localExpansion'];
  attempts: TerminologyServerAttempt[];
  hasServer: boolean;
  canDelegate: boolean;
}

export function noteUnverified(
  deps: CodeBindingResolutionDeps,
  cause: TerminologyUnverifiedReason,
  context: UnverifiedContext,
  evidenceContext?: { valueSetUrl: string; system: string | undefined; requestedCodeSystemVersion?: string },
): 'unverified' {
  recordTerminologyReason(deps.terminologyDiagnostics.unverifiedBindings, cause);
  const serverSkipped = context.attempts.length > 0
    ? undefined
    : !context.canDelegate ? 'delegation-disabled' : !context.hasServer ? 'no-server' : 'not-needed';
  deps.recordUnverifiedBinding?.({
    cause,
    localExpansion: context.localExpansion,
    serverAttempts: context.attempts,
    ...(serverSkipped ? { serverSkipped } : {}),
    packageScope: deps.packageLoader.hasHostPackageScope?.() ? 'tenant' : 'none',
  });
  if (evidenceContext) {
    deps.recordBindingEvidence?.(buildUnverifiedBindingEvidence({
      ...evidenceContext,
      snapshotSha256: deps.getSnapshotSha256?.(),
      attemptedServerUrl: context.attempts.at(-1)?.url,
    }));
  }
  return 'unverified';
}

export async function runServerValidation(
  deps: CodeBindingResolutionDeps,
  code: string,
  system: string | undefined,
  valueSetUrl: string,
  bindingStrength: BindingStrength,
  override: TerminologyServerOverride | undefined,
  fhirVersion: FhirVersion | undefined,
  codeSystemVersion: string | undefined,
  attempts: TerminologyServerAttempt[],
): Promise<TerminologyServerBindingValidationResult> {
  if (deps.validateViaServerResult) {
    return deps.validateViaServerResult(
      code, system, valueSetUrl, bindingStrength, override, fhirVersion, codeSystemVersion, attempts,
    );
  }
  const outcome = await deps.validateViaServer(
    code, system, valueSetUrl, bindingStrength, override, fhirVersion, codeSystemVersion, attempts,
  );
  return {
    outcome,
    accepted: outcome === 'valid',
    ...(override?.url ? { serverUrl: override.url } : {}),
    ...(codeSystemVersion ? { requestedCodeSystemVersion: codeSystemVersion } : {}),
  };
}

export async function resolveFilteredCodeBinding(
  deps: CodeBindingResolutionDeps,
  local: Extract<LocalFilteredBinding, { kind: 'evaluated' }>,
  lookup: Awaited<ReturnType<TwoPhaseShadowEvaluator['lookup']>>,
  code: string, system: string | undefined, valueSetUrl: string,
  bindingStrength: BindingStrength, fhirVersion?: FhirVersion,
): Promise<CodeBindingOutcome> {
  const finish = (outcome: 'valid' | 'invalid') =>
    deps.twoPhaseShadow.finish(lookup, outcome === 'valid', { code, system, valueSetUrl }) ? 'valid' : 'invalid';
  const recordLocal = async (outcome: 'valid' | 'invalid') => {
    const split = splitValueSetCanonical(valueSetUrl);
    const loaded = await deps.packageLoader.loadValueSetResource(valueSetUrl, fhirVersion);
    const snapshotSha256 = deps.getSnapshotSha256?.();
    const origin = local.usedProvider ? 'built-in' : snapshotSha256 ? 'frozen-snapshot' : 'local-package';
    const evidenced = local.evidencedCodeSystemVersion;
    deps.recordBindingEvidence?.({
      outcome,
      valueSetUrl: split.valueSetUrl,
      ...(split.valueSetVersion ?? loaded?.version ? { valueSetVersion: split.valueSetVersion ?? loaded?.version } : {}),
      ...(system ? { codeSystemUrl: system } : {}),
      ...(evidenced ? { evidencedCodeSystemVersion: evidenced } : {}),
      editionState: evidenced ? 'confirmed' : 'unknown',
      origin,
      ...(origin === 'frozen-snapshot' && snapshotSha256 ? { snapshotSha256 } : {}),
    });
  };

  if (deps.resolutionConfig.strategy !== 'server-first' && local.outcome !== 'unverified') {
    const outcome = finish(local.outcome);
    await recordLocal(outcome);
    return outcome;
  }
  const override = deps.resolveServerForSystem(system, fhirVersion);
  const hasServer = !isSnomedEditionRouteMissing(system, undefined, override) && deps.hasTerminologyServer(override, fhirVersion);
  const canDelegate = canDelegateCodeValidation(deps.resolutionConfig);
  const attempts: TerminologyServerAttempt[] = [];
  if (hasServer && canDelegate) {
    recordTerminologyDelegation(deps.terminologyDiagnostics.delegatedBindings, 'server-validate-code');
    const remote = await runServerValidation(deps, code, system, valueSetUrl, bindingStrength, override, fhirVersion, undefined, attempts);
    if (remote.outcome !== 'unverified') {
      const outcome = finish(remote.outcome);
      deps.recordBindingEvidence?.(buildRemoteBindingEvidence({
        result: { ...remote, outcome },
        valueSetUrl,
        system,
        snapshotSha256: deps.getSnapshotSha256?.(),
      }));
      return outcome;
    }
  }
  if (local.outcome !== 'unverified') {
    const outcome = finish(local.outcome);
    await recordLocal(outcome);
    return outcome;
  }
  deps.twoPhaseShadow.finish(lookup, true, { code, system, valueSetUrl });
  return noteUnverified(deps, local.reason, { localExpansion: local.localExpansion, attempts, hasServer, canDelegate }, {
    valueSetUrl, system,
  });
}

export async function resolveBindingCodeSystemVersion(
  config: TerminologyResolutionConfig,
  packageLoader: ValueSetPackageLoader,
  system: string | undefined,
  valueSetUrl: string,
  fhirVersion: FhirVersion | undefined,
  requestedVersion?: string,
): Promise<string | undefined> {
  const selected = resolveCodeSystemVersion(config, system, requestedVersion);
  if (requestedVersion !== undefined || selected === undefined || !system) return selected;
  const valueSet = await packageLoader.loadValueSetResource(valueSetUrl, fhirVersion);
  const includes = valueSet?.compose?.include?.filter(entry => codeSystemCanonicalsEquivalent(entry.system, system)) ?? [];
  const versions = includes.map(entry => entry.version ?? entry.system?.split('|')[1]);
  if (versions.includes('*')) return undefined;
  const explicit = [...new Set(versions.filter((version): version is string => Boolean(version)))];
  // Alternative compose editions remain alternatives; the caller default cannot pick one on their behalf.
  if (explicit.length > 1 || explicit.length > 0 && versions.includes(undefined)) return undefined;
  return explicit[0] ?? selected;
}

export async function resolveVersionedCodeBinding(
  deps: CodeBindingResolutionDeps,
  code: string,
  system: string | undefined,
  valueSetUrl: string,
  bindingStrength: BindingStrength,
  fhirVersion: FhirVersion | undefined,
  codeSystemVersion: string,
): Promise<CodeBindingOutcome> {
  const snapshotSha256 = deps.getSnapshotSha256?.();
  const local = () => resolveVersionedLocalBinding(
    deps.packageLoader, code, system, codeSystemVersion, valueSetUrl, fhirVersion, deps.validateLocalCodeSystem,
  );
  if (deps.resolutionConfig.strategy !== 'server-first') {
    const outcome = await local();
    if (outcome !== 'unverified') {
      deps.recordBindingEvidence?.(await buildVersionedLocalBindingEvidence({
        outcome, valueSetUrl, system, codeSystemVersion, fhirVersion, packageLoader: deps.packageLoader, snapshotSha256,
      }));
      return outcome;
    }
  }
  const override = deps.resolveServerForSystem(system, fhirVersion, codeSystemVersion);
  const canDelegate = canDelegateCodeValidation(deps.resolutionConfig);
  const hasServer = !isSnomedEditionRouteMissing(system, codeSystemVersion, override)
    && deps.hasTerminologyServer(override, fhirVersion);
  const attempts: TerminologyServerAttempt[] = [];
  if (hasServer && canDelegate) {
    recordTerminologyDelegation(deps.terminologyDiagnostics.delegatedBindings, 'server-validate-code');
    const serverResult = await runServerValidation(
      deps, code, system, valueSetUrl, bindingStrength, override, fhirVersion, codeSystemVersion, attempts,
    );
    if (serverResult.outcome === 'valid' || serverResult.outcome === 'invalid') {
      deps.recordBindingEvidence?.(buildRemoteBindingEvidence({
        result: serverResult,
        valueSetUrl,
        system,
        requestedCodeSystemVersion: codeSystemVersion,
        snapshotSha256,
      }));
      return serverResult.outcome;
    }
  }
  if (deps.resolutionConfig.strategy === 'server-first') {
    const outcome = await local();
    if (outcome !== 'unverified') {
      deps.recordBindingEvidence?.(await buildVersionedLocalBindingEvidence({
        outcome, valueSetUrl, system, codeSystemVersion, fhirVersion, packageLoader: deps.packageLoader, snapshotSha256,
      }));
      return outcome;
    }
  }
  return noteUnverified(deps, 'versioned-binding-unverified', {
    localExpansion: 'none',
    attempts,
    hasServer,
    canDelegate,
  }, {
    valueSetUrl, system, requestedCodeSystemVersion: codeSystemVersion,
  });
}
