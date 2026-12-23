import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import { BoundedLruCache } from '../cache/bounded-lru-cache.js';
import type { TerminologyServerAttempt, UnverifiedBindingDiagnostic } from '../issues/issue-factory.js';
import { logger } from '../logger.js';
import type { ProfileSourceContext } from '../persistence/index.js';
import { codeSystemCanonicalsEquivalent, normalizeKnownCodeSystemCanonical, splitValueSetCanonical, type BindingResolutionEvidence, type CodeSystemValidationResult, type ValueSetExpansionProvenance } from './code-system-validation-evidence.js';
import { findImportedInventoryConcept, isImportedNamedCodeRejection } from './imported-terminology-inventory.js';
import type { BindingStrength } from './terminology-api-cache.js';
import { resolveCodeSystemVersion, snapshotTerminologyConfig } from './terminology-api-client-runtime.js';
import { codeSystemCodesEquivalent, fhirVersionToPackageMajor, isAssertableCodeSystem, TerminologyApiClient } from './terminology-api-client.js';
import { TerminologyOperationCache } from './terminology-operation-cache.js';
import type { FhirVersion } from './terminology-server-capabilities-probe.js';
import { TwoPhaseShadowEvaluator } from './terminology-two-phase-expansion.js';
import { canDelegateCodeValidation, getScopedExpansionCacheKey, isSnomedEditionRouteMissing } from './terminology-valueset-validate-code-request.js';
import { ValueSetCache } from './valueset-cache.js';
import { assessLocalCodeSystemAuthority, qualifiedExpansionMembership, ValueSetCodeSystemOperations, type LocalFilteredBinding } from './valueset-code-system-operations.js';
import { findConceptInCodeSystem, isConceptInactive, isV2YesNoSystemEquivalent } from './valueset-package-expansion.js';
import { ValueSetPackageLoader } from './valueset-package-loader.js';
import { KNOWN_VALUE_SET_EXPANSIONS, ValueSetPackageResourceAccess } from './valueset-package-resource-access.js';
import { createConceptFilterEvaluator, hasUnknownTerminologyModifiers, type ConceptMembership } from './valueset-package-search.js';
import { buildRemoteBindingEvidence, buildUnverifiedBindingEvidence, buildVersionedLocalBindingEvidence, type TerminologyServerBindingValidationResult } from './valueset-terminology-server-validation.js';
import { DEFAULT_RESOLUTION_CONFIG, type CodeBindingOutcome, type CodeSystem, type TerminologyDelegationCounters, type TerminologyDelegationReason, type TerminologyDiagnostics, type TerminologyReasonCounters, type TerminologyResolutionConfig, type TerminologyServerOverride, type TerminologyUnverifiedReason, type ValueSet, type ValueSetComposeInclude } from './valueset-types.js';

type Membership = ConceptMembership;
type Loader = Pick<ValueSetPackageLoader, 'loadCodeSystem' | 'loadValueSetResource'>;
export type LocalCodeSystemLookup = (code: string, system: string, fhirVersion?: FhirVersion, requestedVersion?: string) => Promise<CodeSystemValidationResult | null>;

/**
 * Versionless expansion caches cannot establish membership for Coding.version.
 * Without the exact release, an include that pins its release and lists its
 * concepts still vouches for them (KBV pins SNOMED CT and LOINC releases no
 * terminology server still serves); a list without a release does not speak
 * for the version the coding claims. A code missing from the lists stays
 * unverified: the value set version this lookup found may not be the one the
 * profile was built on (eu base 2.0.0 dropped a laterality its ballot listed).
 * An absent code in a qualified complete exact CodeSystem is a separate
 * negative witness; edition alternatives cannot make that code exist.
 * A Coding.version that differs from the include's is reported on its own.
 */
export async function resolveVersionedLocalBinding(
  loader: Loader, code: string, system: string | undefined, version: string,
  valueSetUrl: string, fhirVersion?: FhirVersion, validateLocalCodeSystem?: LocalCodeSystemLookup,
): Promise<CodeBindingOutcome> {
  if (!system) return 'unverified';
  const evaluateFilter = createConceptFilterEvaluator();
  const canonical = normalizeKnownCodeSystemCanonical(system);
  const codeSystem = await loader.loadCodeSystem(canonical, fhirVersionToPackageMajor(fhirVersion), version);
  const exact = Boolean(codeSystem && normalizeKnownCodeSystemCanonical(codeSystem.url) === canonical
    && codeSystem.version === version && isAssertableCodeSystem(codeSystem) && !hasUnknownTerminologyModifiers(codeSystem));
  let namedRejected = false;
  let completeRejected = false;
  if (exact) {
    const imported = findImportedInventoryConcept(codeSystem!, code);
    const assessment = imported === undefined ? assessLocalCodeSystemAuthority(codeSystem!, code) : null;
    if (assessment?.kind === 'unverified') return 'unverified';
    if (assessment?.kind === 'present') code = assessment.concept.code;
    completeRejected = assessment?.kind === 'absent' && assessment.complete;
    if (!(imported === undefined ? assessment?.kind === 'present' : imported)) {
      if (!completeRejected) {
        const result = await validateLocalCodeSystem?.(code, canonical, fhirVersion, version);
        namedRejected = Boolean(result && isImportedNamedCodeRejection(result, code, canonical, fhirVersion, version));
      }
      if (!namedRejected && !completeRejected) return 'unverified';
    }
  }

  let explicitlyExcluded = false;
  const membership = await matchesValueSet(valueSetUrl, new Set(), true);
  if (explicitlyExcluded) return 'invalid';
  if (membership === null) return 'unverified';
  return membership ? 'valid' : exact || hasVersionedCanonical(valueSetUrl) ? 'invalid' : 'unverified';

  async function matchesValueSet(reference: string, visited: Set<string>, isRoot = false): Promise<Membership> {
    if (visited.has(reference) || visited.size >= 20) return null;
    const valueSet = await loader.loadValueSetResource(reference, fhirVersion);
    const [url, requestedVersion] = reference.split('|');
    const pinnedValueSet = Boolean(requestedVersion);
    if (!valueSet || valueSet.url !== url || (requestedVersion && valueSet.version !== requestedVersion)
      || hasUnknownTerminologyModifiers(valueSet as unknown as Record<string, unknown>)
      || hasUnknownTerminologyModifiers(valueSet.compose as unknown as Record<string, unknown>)) return null;
    if (!valueSet.compose?.include?.length) return null;
    if (valueSet.compose.inactive === false && codeSystem) {
      const concept = findConceptInCodeSystem(codeSystem.concept, code);
      if (concept && isConceptInactive(concept, codeSystem)) return false;
    }
    // Named-code absence closes simple compose clauses, not unresolved filters or edition alternatives.
    if (namedRejected && [...valueSet.compose.include, ...(valueSet.compose.exclude ?? [])].some(entry => {
      const pinned = entry.version ?? entry.system?.split('|')[1];
      return hasUnknownTerminologyModifiers(entry) || entry.filter?.length || entry.valueSet?.length
        || pinned && pinned !== version;
    })) return null;
    const next = new Set(visited).add(reference);
    const included = union(await Promise.all(valueSet.compose.include.map(entry => matchesEntry(entry, next, pinnedValueSet, false))));
    if (included === false) return exact || pinnedValueSet ? false : null;
    const excluded = union(await Promise.all((valueSet.compose.exclude ?? []).map(entry => matchesEntry(entry, next, pinnedValueSet, true))));
    if (excluded === true) {
      if (isRoot) explicitlyExcluded = true;
      return false;
    }
    if (included === true && excluded === false) return true;
    return exact && codeSystem ? qualifiedExpansionMembership(valueSet, codeSystem, code, version) : null;
  }

  async function matchesEntry(
    entry: ValueSetComposeInclude,
    visited: Set<string>,
    pinnedValueSet: boolean,
    isExclude: boolean,
  ): Promise<Membership> {
    if (hasUnknownTerminologyModifiers(entry)) return null;
    const piped = entry.system?.split('|')[1];
    if (piped && entry.version && piped !== entry.version) return null;
    const constraints: Membership[] = [];
    if (entry.system) {
      const [entrySystem, pipedVersion] = entry.system.split('|');
      const directSystemMatch = normalizeKnownCodeSystemCanonical(entrySystem) === canonical;
      const v2BridgeMatch = !directSystemMatch && isV2YesNoSystemEquivalent(entrySystem, canonical, code, fhirVersion);
      constraints.push(directSystemMatch || v2BridgeMatch);
      if (namedRejected || completeRejected) constraints.push(false);
      if ((exact || isExclude) && directSystemMatch && (entry.version || pipedVersion)) {
        const entryVersion = entry.version ?? pipedVersion;
        if (entryVersion === '*') constraints.push(true);
        else if (version !== undefined) constraints.push(entryVersion === version);
        else constraints.push(exact ? false : null);
      }
      const listed = entry.concept?.length ? entry.concept.some(concept =>
        codeSystemCodesEquivalent(concept.code, code, exact && codeSystem ? codeSystem.caseSensitive : true, canonical)) : undefined;
      if (listed !== undefined && (exact || entry.version || pipedVersion || (isExclude && listed))) constraints.push(listed);
      else if (listed === false && pinnedValueSet && !entry.concept!.some(concept =>
        codeSystemCodesEquivalent(concept.code, code, false, canonical))) constraints.push(false);
      else if (!exact) constraints.push(null);
    } else if (entry.concept?.length || entry.version) {
      return null;
    }
    if (constraints.includes(false)) return false;
    for (const filter of entry.filter ?? []) constraints.push(entry.system && exact && codeSystem
      ? evaluateFilter(codeSystem, code, filter) : null);
    for (const nested of entry.valueSet ?? []) constraints.push(await matchesValueSet(nested, visited, false));
    if (constraints.includes(false)) return false;
    return !constraints.length || constraints.includes(null) ? null : true;
  }
}

function hasVersionedCanonical(reference: string): boolean {
  const pipe = reference.indexOf('|');
  return pipe > 0 && pipe < reference.length - 1;
}

function union(values: Membership[]): Membership {
  if (values.includes(true)) return true;
  return values.includes(null) ? null : false;
}

function createEmptyTerminologyReasonCounters(): TerminologyReasonCounters {
  return {
    total: 0,
    byReason: {
      'empty-expansion': 0,
      'unsupported-filter': 0,
      'unenumerable-system-include': 0,
      'incomplete-expansion': 0,
      'unresolvable-snomed-extension-filter': 0,
      'versioned-binding-unverified': 0,
      'validation-error': 0,
    },
  };
}

function createEmptyTerminologyDelegationCounters(): TerminologyDelegationCounters {
  return {
    total: 0,
    byReason: {
      'server-validate-code': 0,
    },
  };
}

export function createEmptyTerminologyDiagnostics(): TerminologyDiagnostics {
  return {
    unverifiedBindings: createEmptyTerminologyReasonCounters(),
    delegatedBindings: createEmptyTerminologyDelegationCounters(),
    failOpenMembershipChecks: createEmptyTerminologyReasonCounters(),
  };
}

function cloneTerminologyReasonCounters(counters: TerminologyReasonCounters): TerminologyReasonCounters {
  return {
    total: counters.total,
    byReason: { ...counters.byReason },
  };
}

function cloneTerminologyDelegationCounters(
  counters: TerminologyDelegationCounters,
): TerminologyDelegationCounters {
  return {
    total: counters.total,
    byReason: { ...counters.byReason },
  };
}

export function cloneTerminologyDiagnostics(diagnostics: TerminologyDiagnostics): TerminologyDiagnostics {
  return {
    unverifiedBindings: cloneTerminologyReasonCounters(diagnostics.unverifiedBindings),
    delegatedBindings: cloneTerminologyDelegationCounters(diagnostics.delegatedBindings),
    failOpenMembershipChecks: cloneTerminologyReasonCounters(diagnostics.failOpenMembershipChecks),
  };
}

export function recordTerminologyReason(
  counters: TerminologyReasonCounters,
  reason: TerminologyUnverifiedReason,
): void {
  counters.total += 1;
  counters.byReason[reason] += 1;
}

export function recordTerminologyDelegation(
  counters: TerminologyDelegationCounters,
  reason: TerminologyDelegationReason,
): void {
  counters.total += 1;
  counters.byReason[reason] += 1;
}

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

/** Deduplicates identical asynchronous work within one mutable configuration epoch. */
export class EpochSingleflight<Result> {
  private epoch = 0;
  private readonly pending = new Map<string, Promise<Result>>();

  advanceEpoch(): void {
    this.epoch += 1;
  }

  clear(): void {
    this.pending.clear();
    this.advanceEpoch();
  }

  async run(keyParts: unknown[], resolve: () => Promise<Result>): Promise<Result> {
    const key = JSON.stringify([this.epoch, ...keyParts]);
    const current = this.pending.get(key);
    if (current) return current;
    const pending = resolve();
    this.pending.set(key, pending);
    try {
      return await pending;
    } finally {
      if (this.pending.get(key) === pending) this.pending.delete(key);
    }
  }
}

export function cloneTerminologyResolutionConfig(
  config: TerminologyResolutionConfig,
): TerminologyResolutionConfig {
  return snapshotTerminologyConfig(config);
}

export function mergeTerminologyResolutionConfig(
  current: TerminologyResolutionConfig,
  update: Partial<TerminologyResolutionConfig>,
): TerminologyResolutionConfig {
  return cloneTerminologyResolutionConfig({
    ...current,
    ...update,
    // A default is an explicit policy for this configuration, never an inherited earlier request.
    defaultCodeSystemVersions: update.defaultCodeSystemVersions,
    serverDelegation: update.serverDelegation === undefined
      ? current.serverDelegation
      : {
        ...current.serverDelegation,
        ...update.serverDelegation,
      },
  });
}

/** Owns mutable ValueSet resolution state independently from runtime components. */
export class ValueSetRuntimeState {
  private currentResolutionConfig = cloneTerminologyResolutionConfig(
    DEFAULT_RESOLUTION_CONFIG,
  );
  private readonly scopedResolutionConfig = new AsyncLocalStorage<TerminologyResolutionConfig>();
  private currentTerminologyDiagnostics = createEmptyTerminologyDiagnostics();

  readonly bindingResolutions = new EpochSingleflight<CodeBindingOutcome>();

  /**
   * Why recent bindings stayed unverified, keyed by binding identity. The
   * resolver only returns a tri-state outcome; the issue builder reads the
   * explanation from here when it reports the skip.
   */
  readonly unverifiedBindingDiagnostics = new BoundedLruCache<string, UnverifiedBindingDiagnostic>(2_048);
  readonly bindingResolutionEvidence = new BoundedLruCache<string, BindingResolutionEvidence>(4_096);

  get resolutionConfig(): TerminologyResolutionConfig {
    return this.scopedResolutionConfig.getStore() ?? this.currentResolutionConfig;
  }

  runWithResolutionConfig<T>(
    config: Partial<TerminologyResolutionConfig> | undefined,
    run: () => T,
  ): T {
    const effective = config
      ? mergeTerminologyResolutionConfig(this.currentResolutionConfig, config)
      : this.currentResolutionConfig;
    return this.scopedResolutionConfig.run(effective, run);
  }

  get terminologyDiagnostics(): TerminologyDiagnostics {
    return this.currentTerminologyDiagnostics;
  }

  updateResolutionConfig(
    config: Partial<TerminologyResolutionConfig>,
  ): { config: TerminologyResolutionConfig; changed: boolean } {
    const next = mergeTerminologyResolutionConfig(
      this.currentResolutionConfig,
      config,
    );
    if (isDeepStrictEqual(this.currentResolutionConfig, next)) {
      return { config: this.currentResolutionConfig, changed: false };
    }
    this.currentResolutionConfig = next;
    return { config: this.currentResolutionConfig, changed: true };
  }

  getResolutionConfigSnapshot(): TerminologyResolutionConfig {
    return cloneTerminologyResolutionConfig(this.resolutionConfig);
  }

  advanceBindingResolutionEpoch(): void {
    this.bindingResolutions.advanceEpoch();
  }

  resetTerminologyDiagnostics(): void {
    this.currentTerminologyDiagnostics = createEmptyTerminologyDiagnostics();
    this.unverifiedBindingDiagnostics.clear();
    this.bindingResolutionEvidence.clear();
  }
}

export interface ValueSetValidatorComponents {
  apiClient: TerminologyApiClient;
  packageLoader: ValueSetPackageLoader;
  twoPhaseShadow: TwoPhaseShadowEvaluator;
  codeSystems: ValueSetCodeSystemOperations;
}

export function createValueSetValidatorComponents(
  cache: ValueSetCache,
  operationCache: TerminologyOperationCache,
  getResolutionConfig: () => TerminologyResolutionConfig,
  packageDirectories?: string[],
): ValueSetValidatorComponents {
  const config = getResolutionConfig();
  const apiClient = new TerminologyApiClient(getResolutionConfig, cache, operationCache);
  const packageLoader = new ValueSetPackageLoader(cache, new ValueSetPackageResourceAccess(packageDirectories));
  return {
    apiClient,
    packageLoader,
    twoPhaseShadow: new TwoPhaseShadowEvaluator(
      packageLoader,
      config.twoPhaseExpansion,
      (valueSetUrl, fhirVersion, materialize) => {
        const currentConfig = getResolutionConfig();
        if (currentConfig.strategy === 'server-first') return;
        const effectiveFhirVersion = fhirVersion ?? cache.sourceContexts.context()?.fhirVersion;
        const cacheKey = getScopedExpansionCacheKey(valueSetUrl, currentConfig, effectiveFhirVersion);
        if (cache.hasExpandedCodes(cacheKey)) return;
        const expanded = materialize();
        if (!expanded) return;
        const snapshotSha256 = cache.sourceContexts.context()?.terminologySnapshotSha256;
        cache.setExpandedCodes(cacheKey, expanded.codes, {
          origin: snapshotSha256 ? 'frozen-snapshot' : 'local-package',
          ...(snapshotSha256 ? { snapshotSha256 } : {}),
          ...(expanded.valueSetVersion ? { valueSetVersion: expanded.valueSetVersion } : {}),
        });
      },
    ),
    codeSystems: new ValueSetCodeSystemOperations({
      apiClient,
      cache,
      getResolutionConfig,
      packageLoader,
    }),
  };
}

interface CacheOperationDeps {
  bindingResolutions: EpochSingleflight<CodeBindingOutcome>;
  cache: ValueSetCache;
  packageLoader: ValueSetPackageLoader;
  operationCache: TerminologyOperationCache;
  terminologyDiagnostics: TerminologyDiagnostics;
  twoPhaseShadow: TwoPhaseShadowEvaluator;
}

export function clearValueSetValidatorCaches(deps: CacheOperationDeps): void {
  deps.cache.clear();
  deps.packageLoader.clearLookupState();
  deps.operationCache.clear();
  deps.twoPhaseShadow.clearExpansion();
  deps.bindingResolutions.clear();
}

export function getValueSetValidatorCacheStats(deps: CacheOperationDeps) {
  const stats = deps.cache.getStats();
  const operationStats = deps.operationCache.getStats();
  return {
    valueSetCount: stats.valueSetCount,
    codeSystemCount: stats.codeSystemCount,
    validateCodeResultCount: operationStats.validateCodeResultCount,
    subsumesResultCount: operationStats.subsumesResultCount,
    terminologyDiagnostics: cloneTerminologyDiagnostics(deps.terminologyDiagnostics),
    twoPhaseExpansion: deps.twoPhaseShadow.getStats(),
  };
}

export async function preloadCommonValueSets(
  expand: (valueSetUrl: string) => Promise<Set<string>>,
): Promise<void> {
  const urls = Object.keys(KNOWN_VALUE_SET_EXPANSIONS);
  for (const url of urls) await expand(url);
  logger.info(`[ValueSetValidator] Preloaded ${urls.length} common value sets`);
}

function terminologyResourceIdentity(resource: unknown): {
  resourceType: 'ValueSet' | 'CodeSystem';
  url: string;
  version?: string;
} | null {
  if (!resource || typeof resource !== 'object' || Array.isArray(resource)) return null;
  const candidate = resource as Record<string, unknown>;
  if (candidate.resourceType !== 'ValueSet' && candidate.resourceType !== 'CodeSystem') return null;
  if (typeof candidate.url !== 'string' || !candidate.url) return null;
  return {
    resourceType: candidate.resourceType,
    url: candidate.url,
    version: typeof candidate.version === 'string' ? candidate.version : undefined,
  };
}

export function registerExternalTerminologyResourceInCache(
  cache: ValueSetCache,
  resource: unknown,
  fhirVersion: FhirVersion,
  onRegistered?: () => void,
): boolean {
  const identity = terminologyResourceIdentity(resource);
  if (!identity) return false;

  cache.registerResource(identity.resourceType, identity.url, identity.version, fhirVersion,
    resource as ValueSet | CodeSystem);
  onRegistered?.();
  return true;
}

/** Owns the mutable terminology state and its coordinated invalidation rules. */
export class ValueSetValidatorRuntime {
  private readonly state = new ValueSetRuntimeState();

  readonly cache: ValueSetCache;
  readonly operationCache: TerminologyOperationCache;
  readonly apiClient: TerminologyApiClient;
  readonly packageLoader: ValueSetPackageLoader;
  readonly twoPhaseShadow: TwoPhaseShadowEvaluator;
  readonly codeSystems: ValueSetCodeSystemOperations;

  constructor(
    cache: ValueSetCache = new ValueSetCache(),
    operationCache: TerminologyOperationCache = new TerminologyOperationCache(),
    packageDirectories?: string[],
  ) {
    this.cache = cache;
    this.operationCache = operationCache;
    this.operationCache.bindSourceContexts(cache.sourceContexts);
    this.cache.setExpansionKeyResolver(url => getScopedExpansionCacheKey(
      url, this.resolutionConfig, this.cache.sourceContexts.context()?.fhirVersion,
    ));
    const components = createValueSetValidatorComponents(
      cache,
      operationCache,
      () => this.state.resolutionConfig,
      packageDirectories,
    );
    this.apiClient = components.apiClient;
    this.packageLoader = components.packageLoader;
    this.twoPhaseShadow = components.twoPhaseShadow;
    this.codeSystems = components.codeSystems;
  }

  get resolutionConfig(): TerminologyResolutionConfig {
    return this.state.resolutionConfig;
  }

  get terminologyDiagnostics(): TerminologyDiagnostics {
    return this.state.terminologyDiagnostics;
  }

  get bindingResolutions(): ValueSetRuntimeState['bindingResolutions'] {
    return this.state.bindingResolutions;
  }

  get unverifiedBindingDiagnostics(): ValueSetRuntimeState['unverifiedBindingDiagnostics'] {
    return this.state.unverifiedBindingDiagnostics;
  }

  get bindingResolutionEvidence(): ValueSetRuntimeState['bindingResolutionEvidence'] {
    return this.state.bindingResolutionEvidence;
  }

  setResolutionConfig(config: Partial<import('../terminology/terminology-provider.js').TerminologyResolutionWithProviderConfig>): void {
    const { config: resolutionConfig, changed } = this.state.updateResolutionConfig(config);
    if (!changed) return;
    this.apiClient.setConfig(resolutionConfig);
    this.twoPhaseShadow.setConfig(resolutionConfig.twoPhaseExpansion);
    this.state.advanceBindingResolutionEpoch();
    const twoPhase = this.twoPhaseShadow.getEffectiveMode();
    logger.info(
      `[ValueSetValidator] Resolution config updated: strategy=${resolutionConfig.strategy}, twoPhase=${twoPhase}`,
    );
  }

  withResolutionConfig<T>(
    config: Partial<import('../terminology/terminology-provider.js').TerminologyResolutionWithProviderConfig> | undefined,
    run: () => T,
  ): T {
    return this.state.runWithResolutionConfig(config, run);
  }

  getResolutionConfig(): TerminologyResolutionConfig {
    return this.state.getResolutionConfigSnapshot();
  }

  /**
   * Bind package lookups to the host tenant scope. A changed selection discards
   * misses and in-flight binding decisions. Positive entries remain confined
   * to their original request identity; registration belongs to this runtime.
   */
  setSourceContext(context: ProfileSourceContext | undefined): void {
    if (!this.packageLoader.setSourceContext(context)) return;
    this.cache.clearNegativeEntries();
    this.twoPhaseShadow.clearExpansion();
    this.state.advanceBindingResolutionEpoch();
    logger.debug('[ValueSetValidator] Package lookups bound to the host tenant scope');
  }

  registerExternalTerminologyResource(
    resource: unknown,
    fhirVersion: FhirVersion,
  ): boolean {
    return registerExternalTerminologyResourceInCache(
      this.cache,
      resource,
      fhirVersion,
      () => {
        this.packageLoader.clearLookupState();
        this.twoPhaseShadow.clearExpansion();
        this.state.advanceBindingResolutionEpoch();
      },
    );
  }

  clearCache(): void {
    clearValueSetValidatorCaches(this.cacheOperationDeps());
    this.state.resetTerminologyDiagnostics();
    logger.debug('[ValueSetValidator] Cache cleared');
  }

  getCacheStats() {
    return getValueSetValidatorCacheStats(this.cacheOperationDeps());
  }

  private cacheOperationDeps() {
    return {
      bindingResolutions: this.bindingResolutions,
      cache: this.cache,
      operationCache: this.operationCache,
      packageLoader: this.packageLoader,
      terminologyDiagnostics: this.state.terminologyDiagnostics,
      twoPhaseShadow: this.twoPhaseShadow,
    };
  }
}
