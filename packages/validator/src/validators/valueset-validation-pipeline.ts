import type { ValidationIssue } from '@records-fhir/validation-types';
import type { Binding } from '../core/structure-definition-types.js';
import { unverifiedBindingKey, type TerminologyServerAttempt, type UnverifiedBindingDiagnostic } from '../issues/issue-factory.js';
import { logger } from '../logger.js';
import { terminologyTargetMetadata, validationFailureMetadata } from '../utils/sensitive-logging-metadata.js';
import { bindingEvidenceKey, codeSystemCanonicalCandidates, redactTerminologyServerUrl, type BindingResolutionEvidence, type SubsumptionOutcome, type ValueSetExpansionProvenance } from './code-system-validation-evidence.js';
import type { BindingStrength } from './terminology-api-cache.js';
import { resolveCodeSystemVersion } from './terminology-api-client-runtime.js';
import type { CodeSystemValidationResult, TerminologyApiClient } from './terminology-api-client.js';
import { getTerminologyServerScope, type FhirVersion } from './terminology-server-capabilities-probe.js';
import type { TwoPhaseShadowEvaluator } from './terminology-two-phase-expansion.js';
import { canDelegateCodeValidation, canDelegateValueSetExpansion, getScopedExpansionCacheKey, hasTerminologyServer, listFallbackTerminologyServers, resolveTerminologyServerForSystem } from './terminology-valueset-validate-code-request.js';
import { validateBinding as validateBindingFlow, type BindingValidationDeps, type ValidateBindingOptions } from './valueset-binding-validator.js';
import type { ValueSetCache } from './valueset-cache.js';
import { preloadCommonValueSets, recordTerminologyDelegation, recordTerminologyReason, type ValueSetValidatorRuntime } from './valueset-code-binding-subresolvers.js';
import { resolveUnversionedLocalFilteredBinding, type ValueSetCodeSystemOperations } from './valueset-code-system-operations.js';
import { classifyUnverifiableFilterReason, expansionHasCaseVariant, isLanguageBinding, resolveBindingCodeSystemVersion, resolveValueSetCasePolicy, resolveValueSetCodeBinding, validateBCP47 } from './valueset-compose-filter-validator.js';
import type { ValueSetPackageLoader } from './valueset-package-loader.js';
import { getKnownValueSetExpansion } from './valueset-package-resource-access.js';
import { validateCodeViaTerminologyServerWithFilters } from './valueset-terminology-server-validation.js';
import type { CodeBindingOutcome, TerminologyDiagnostics, TerminologyResolutionConfig, TerminologyServerOverride } from './valueset-types.js';

/**
 * ValueSet → code-set expansion, extracted from valueset-validator.ts.
 *
 * Resolves a ValueSet URL to its set of `system|code` (and bare `code`)
 * strings following the configured strategy: server-first delegation, then
 * known built-in expansions, local IG packages, and (local-first) a server
 * fallback. Results — including empty ones — are cached under a scope-aware
 * key so routing/strategy changes do not serve stale expansions.
 */

export interface ExpansionDeps {
  cache: ValueSetCache;
  apiClient: TerminologyApiClient;
  packageLoader: ValueSetPackageLoader;
  resolutionConfig: TerminologyResolutionConfig;
}

export async function expandValueSet(
  deps: ExpansionDeps,
  valueSetUrl: string,
  fhirVersion?: FhirVersion,
): Promise<Set<string>> {
  return deps.cache.sourceContexts.run(fhirVersion, async () => {
  const { cache, apiClient, packageLoader, resolutionConfig } = deps;

  // Check cache first
  const cacheKey = getScopedExpansionCacheKey(valueSetUrl, resolutionConfig, fhirVersion ?? cache.sourceContexts.context()?.fhirVersion);
  const cached = cache.getExpandedCodes(cacheKey);
  if (cached) {
    return cached;
  }

  const baseUrl = valueSetUrl.split('|')[0];
  const expandedCodes = new Set<string>();
  const strategy = resolutionConfig.strategy;
  const canDelegate = canDelegateValueSetExpansion(resolutionConfig);

  const readServerExpansionProvenance = (overrideUrl?: string): ValueSetExpansionProvenance => {
    const serverUrl = overrideUrl ?? resolutionConfig.serverUrl;
    if (serverUrl) {
      const serverScope = getTerminologyServerScope(serverUrl, resolutionConfig.auth);
      const ttlSeconds = resolutionConfig.serverDelegation?.cacheTTLSeconds ?? 3_600;
      const recorded = cache.getServerExpansionProvenance(JSON.stringify([serverScope, valueSetUrl]), ttlSeconds)
        ?? cache.getServerExpansionProvenance(JSON.stringify([serverScope, baseUrl]), ttlSeconds);
      if (recorded) return recorded;
    }
    const redacted = redactTerminologyServerUrl(serverUrl);
    return { origin: 'live-expand', ...(redacted ? { serverUrl: redacted } : {}) };
  };

  let remoteDelegationMissed = false;
  const fetchServerExpansion = async (): Promise<{ codes: Set<string>; provenance: ValueSetExpansionProvenance } | null> => {
    const tryServer = async (
      override?: { url: string; auth?: typeof resolutionConfig.auth },
    ): Promise<{ codes: Set<string>; provenance: ValueSetExpansionProvenance } | null> => {
      if (typeof apiClient.expandValueSetWithProvenance === 'function') {
        const result = override
          ? await apiClient.expandValueSetWithProvenance(valueSetUrl, override)
          : await apiClient.expandValueSetWithProvenance(valueSetUrl);
        if (!result || result.codes.size === 0) return null;
        return { codes: result.codes, provenance: result.provenance ?? readServerExpansionProvenance(override?.url) };
      }
      const codes = override
        ? await apiClient.expandValueSet(valueSetUrl, override)
        : await apiClient.expandValueSet(valueSetUrl);
      if (!codes || codes.size === 0) return null;
      return { codes, provenance: readServerExpansionProvenance(override?.url) };
    };

    const primary = await tryServer();
    if (primary) return primary;
    const fallbacks = listFallbackTerminologyServers(resolutionConfig, undefined, undefined, undefined, fhirVersion);
    for (const fallback of fallbacks) {
      const candidate = await tryServer(fallback);
      if (candidate) return candidate;
    }
    remoteDelegationMissed = true;
    return null;
  };

  let expansionFailed = false;
  try {
    if (strategy === 'server-first' && canDelegate) {
      const serverExpansion = await fetchServerExpansion();
      if (serverExpansion) {
        serverExpansion.codes.forEach(code => expandedCodes.add(code));
        cache.setExpandedCodes(cacheKey, expandedCodes, serverExpansion.provenance);
        logger.debug('[ValueSetValidator] Server-first expansion succeeded', {
          ...terminologyTargetMetadata(valueSetUrl),
          codeCount: expandedCodes.size,
        });
        return expandedCodes;
      }
      logger.debug(
        '[ValueSetValidator] Server-first expansion unavailable; falling back to local',
        terminologyTargetMetadata(valueSetUrl),
      );
    }

    // 1. Try known expansions
    const knownExpansion = getKnownValueSetExpansion(baseUrl, fhirVersion);
    if (knownExpansion) {
      knownExpansion.forEach(code => expandedCodes.add(code));
      cache.setExpandedCodes(cacheKey, expandedCodes, { origin: 'built-in' });
      return expandedCodes;
    }

    // 2. Try local packages (pass full URL with version for version-aware loading)
    const packageExpansion = await packageLoader.loadValueSet(valueSetUrl, fhirVersion);
    if (packageExpansion && packageExpansion.length > 0) {
      packageExpansion.forEach(code => expandedCodes.add(code));
      const snapshotSha256 = cache.sourceContexts.context()?.terminologySnapshotSha256;
      const loadedVs = await packageLoader.loadValueSetResource(valueSetUrl, fhirVersion);
      cache.setExpandedCodes(cacheKey, expandedCodes, {
        origin: snapshotSha256 ? 'frozen-snapshot' : 'local-package',
        ...(snapshotSha256 ? { snapshotSha256 } : {}),
        ...(loadedVs?.version ? { valueSetVersion: loadedVs.version } : {}),
      });
      return expandedCodes;
    }

    // 3. Local-First only: Try server as fallback
    if (strategy === 'local-first' && canDelegate) {
      const serverExpansion = await fetchServerExpansion();
      if (serverExpansion) {
        serverExpansion.codes.forEach(code => expandedCodes.add(code));
        cache.setExpandedCodes(cacheKey, expandedCodes, serverExpansion.provenance);
        logger.debug('[ValueSetValidator] Local-first server fallback succeeded', {
          ...terminologyTargetMetadata(valueSetUrl),
          codeCount: expandedCodes.size,
        });
        return expandedCodes;
      }
    }

    logger.debug('[ValueSetValidator] ValueSet not found', {
      ...terminologyTargetMetadata(valueSetUrl),
      strategy,
    });

  } catch (error: unknown) {
    expansionFailed = true;
    logger.warn(
      '[ValueSetValidator] Failed to expand ValueSet',
      validationFailureMetadata(error),
    );
  }

  // Only cache empty results when no transient error or remote delegation miss occurred.
  if (!expansionFailed && !remoteDelegationMissed) {
    cache.setExpandedCodes(cacheKey, expandedCodes);
  }
  return expandedCodes;
  });
}

interface ValueSetMembershipServerDelegationDeps {
  apiClient: TerminologyApiClient;
  packageLoader: ValueSetPackageLoader;
  resolutionConfig: TerminologyResolutionConfig;
  terminologyDiagnostics: TerminologyDiagnostics;
}

interface ValueSetMembershipServerDelegationRequest {
  code: string;
  system: string | undefined;
  valueSetUrl: string;
  localExpansionIsEmpty: boolean;
  fhirVersion?: FhirVersion;
}

/**
 * Tries the optional terminology-server fallback for a direct membership check.
 * Preserve rejection separately from unavailable authority until the caller
 * applies the boolean API's fail-open policy.
 */
export async function tryValidateValueSetMembershipViaServer(
  deps: ValueSetMembershipServerDelegationDeps,
  request: ValueSetMembershipServerDelegationRequest,
): Promise<CodeBindingOutcome> {
  const { code, system, valueSetUrl, localExpansionIsEmpty, fhirVersion } = request;
  const override = resolveTerminologyServerForSystem(
    deps.resolutionConfig,
    system,
    undefined,
    fhirVersion,
  );
  const canUseServer = hasTerminologyServer(deps.resolutionConfig, override, fhirVersion)
    && canDelegateCodeValidation(deps.resolutionConfig)
    && (
      localExpansionIsEmpty
      || deps.resolutionConfig.serverDelegation?.validateCodes === true
    );
  if (!canUseServer) return 'unverified';

  logger.debug(
    '[ValueSetValidator] Code not found in local expansion; attempting server validation',
    terminologyTargetMetadata(system, code, valueSetUrl),
  );
  recordTerminologyDelegation(
    deps.terminologyDiagnostics.delegatedBindings,
    'server-validate-code',
  );
  const outcome = await validateCodeViaTerminologyServerWithFilters({
    apiClient: deps.apiClient,
    packageLoader: deps.packageLoader,
    hasTerminologyServer: candidate => hasTerminologyServer(
      deps.resolutionConfig,
      candidate,
      fhirVersion,
    ),
    code,
    system,
    valueSetUrl,
    bindingStrength: undefined,
    override,
    fhirVersion,
    fallbackServers: listFallbackTerminologyServers(
      deps.resolutionConfig,
      override,
      system,
      undefined,
      fhirVersion,
    ),
  });
  return outcome;
}

interface ValueSetMembershipValidationDeps {
  apiClient: TerminologyApiClient;
  getExpandedValueSet: (
    valueSetUrl: string,
    fhirVersion?: FhirVersion,
  ) => Promise<Set<string>>;
  packageLoader: ValueSetPackageLoader;
  resolutionConfig: TerminologyResolutionConfig;
  terminologyDiagnostics: TerminologyDiagnostics;
  twoPhaseShadow: TwoPhaseShadowEvaluator;
}

export async function validateValueSetMembership(
  deps: ValueSetMembershipValidationDeps,
  code: string,
  system: string | undefined,
  valueSetUrl: string,
  fhirVersion?: FhirVersion,
): Promise<boolean> {
  const {
    apiClient,
    getExpandedValueSet,
    packageLoader,
    resolutionConfig,
    terminologyDiagnostics,
    twoPhaseShadow,
  } = deps;

  try {
    if (await isLanguageBinding(valueSetUrl, system, packageLoader, fhirVersion,
      resolveCodeSystemVersion(resolutionConfig, system ?? 'urn:ietf:bcp:47'))) {
      return validateBCP47(code);
    }

    const context = { code, system, valueSetUrl };
    const twoPhaseLookup = await twoPhaseShadow.lookup(
      code,
      system,
      valueSetUrl,
      fhirVersion,
    );
    const enforcedTwoPhaseResult = resolutionConfig.strategy === 'server-first'
      ? undefined
      : twoPhaseShadow.getEnforcedResult(twoPhaseLookup);
    if (enforcedTwoPhaseResult === true) return twoPhaseShadow.finish(twoPhaseLookup, true, context);
    const filtered = await resolveUnversionedLocalFilteredBinding(packageLoader, code, system, valueSetUrl, fhirVersion);
    if (filtered.kind === 'evaluated') {
      if (resolutionConfig.strategy !== 'server-first' && filtered.outcome !== 'unverified') {
        return twoPhaseShadow.finish(twoPhaseLookup, filtered.outcome === 'valid', context);
      }
      const remote = await tryValidateValueSetMembershipViaServer(deps, {
        code, system, valueSetUrl, fhirVersion, localExpansionIsEmpty: true,
      });
      if (remote !== 'unverified') return twoPhaseShadow.finish(twoPhaseLookup, remote === 'valid', context);
      if (filtered.outcome === 'unverified') recordTerminologyReason(terminologyDiagnostics.failOpenMembershipChecks, filtered.reason);
      return twoPhaseShadow.finish(twoPhaseLookup, filtered.outcome !== 'invalid', context);
    }

    let casePolicy = enforcedTwoPhaseResult === false ? await resolveValueSetCasePolicy(packageLoader, system, valueSetUrl, fhirVersion) : undefined;
    if (enforcedTwoPhaseResult === false && casePolicy === 'sensitive') {
      return twoPhaseShadow.finish(twoPhaseLookup, false, context);
    }

    const expandedCodes = await getExpandedValueSet(valueSetUrl, fhirVersion);
    const fullCodes = system
      ? codeSystemCanonicalCandidates(system).map(candidate => `${candidate}|${code}`)
      : [code];
    if (fullCodes.some(fullCode => expandedCodes.has(fullCode))) {
      return twoPhaseShadow.finish(twoPhaseLookup, true, context);
    }
    casePolicy ??= await resolveValueSetCasePolicy(packageLoader, system, valueSetUrl, fhirVersion);
    if (casePolicy === 'insensitive' && expansionHasCaseVariant(expandedCodes, code, system)) {
      return twoPhaseShadow.finish(twoPhaseLookup, true, context);
    }

    const serverOutcome = await tryValidateValueSetMembershipViaServer({
      apiClient,
      packageLoader,
      resolutionConfig,
      terminologyDiagnostics,
    }, {
      code,
      system,
      valueSetUrl,
      localExpansionIsEmpty: expandedCodes.size === 0,
      fhirVersion,
    });
    if (serverOutcome !== 'unverified') {
      return twoPhaseShadow.finish(twoPhaseLookup, serverOutcome === 'valid', context);
    }

    const filteredIncludes = await packageLoader.getIncludeConceptFilters(
      valueSetUrl,
      fhirVersion,
    );
    const unverifiableReason = (casePolicy === 'unknown' && expansionHasCaseVariant(expandedCodes, code, system)
      ? 'incomplete-expansion' : undefined) ?? classifyUnverifiableFilterReason(
      system,
      code,
      filteredIncludes,
    ) ?? (await packageLoader.hasIncompleteExpansion(valueSetUrl, fhirVersion) ? 'incomplete-expansion' : undefined);
    if (unverifiableReason) {
      logger.debug('[ValueSetValidator] ValueSet membership cannot be verified locally', {
        ...terminologyTargetMetadata(system, code, valueSetUrl),
        reason: unverifiableReason,
      });
      recordTerminologyReason(
        terminologyDiagnostics.failOpenMembershipChecks,
        unverifiableReason,
      );
      return twoPhaseShadow.finish(twoPhaseLookup, true, context);
    }

    return twoPhaseShadow.finish(twoPhaseLookup, false, context);
  } catch (error: unknown) {
    logger.warn(
      '[ValueSetValidator] Could not validate code against ValueSet',
      validationFailureMetadata(error),
    );
    recordTerminologyReason(
      terminologyDiagnostics.failOpenMembershipChecks,
      'validation-error',
    );
    return true;
  }
}

type ResolveCodeBinding = (
  code: string,
  system: string | undefined,
  valueSetUrl: string,
  bindingStrength: BindingStrength,
  fhirVersion?: FhirVersion,
  elementPath?: string,
  codeSystemVersion?: string,
) => Promise<CodeBindingOutcome>;

/** Executes ValueSet validation use cases against one mutable runtime. */
export class ValueSetValidationPipeline {
  constructor(
    private readonly runtime: ValueSetValidatorRuntime,
    private readonly getApiClient: () => TerminologyApiClient,
    private readonly getCodeSystems: () => ValueSetCodeSystemOperations,
    private readonly resolveCodeBindingSeam: ResolveCodeBinding,
  ) {}

  async prewarmValueSet(valueSetUrl: string, fhirVersion?: FhirVersion): Promise<void> {
    await this.runtime.packageLoader.loadValueSet(valueSetUrl, fhirVersion);
  }

  isExternalCodeSystem(system: string): boolean {
    return this.getCodeSystems().isExternal(system);
  }

  async validateBinding(
    code: unknown,
    binding: Binding | undefined,
    elementPath: string,
    options?: ValidateBindingOptions,
  ): Promise<ValidationIssue[]> {
    return validateBindingFlow(this.bindingValidationDeps(), code, binding, elementPath, options);
  }

  async isValueSetAvailable(
    valueSetUrl: string,
    fhirVersion?: FhirVersion,
  ): Promise<boolean> {
    return resolveValueSetAvailability({
      getExpandedValueSet: this.getExpandedValueSet.bind(this),
      packageLoader: this.runtime.packageLoader,
    }, valueSetUrl, fhirVersion);
  }

  async isCodeValidForBinding(
    code: string,
    system: string | undefined,
    valueSetUrl: string,
    bindingStrength: BindingStrength,
    fhirVersion?: FhirVersion,
  ): Promise<boolean> {
    return (await this.resolveCodeBindingForBinding(
      code, system, valueSetUrl, bindingStrength, fhirVersion,
    )) !== 'invalid';
  }

  async resolveCodeBindingForBinding(
    code: string,
    system: string | undefined,
    valueSetUrl: string,
    bindingStrength: BindingStrength,
    fhirVersion?: FhirVersion,
    elementPath?: string,
    codeSystemVersion?: string,
  ): Promise<CodeBindingOutcome> {
    const configuredVersion = resolveCodeSystemVersion(this.runtime.resolutionConfig, system, codeSystemVersion);
    const selectedVersion = codeSystemVersion === undefined && configuredVersion !== undefined
      ? await resolveBindingCodeSystemVersion(this.runtime.resolutionConfig,
        this.runtime.packageLoader, system, valueSetUrl, fhirVersion, codeSystemVersion)
      : codeSystemVersion;
    const outcome = await this.runtime.bindingResolutions.run([
      this.runtime.cache.contextKey(''),
      fhirVersion ?? '',
      bindingStrength,
      valueSetUrl,
      system ?? '',
      code,
      selectedVersion ?? '',
      elementPath ?? '',
    ], () => this.resolveCodeBindingSafely(
      code,
      system,
      valueSetUrl,
      bindingStrength,
      fhirVersion,
      elementPath,
      selectedVersion,
    ));
    if (selectedVersion !== codeSystemVersion) {
      if (outcome === 'unverified') {
        const key = (version?: string) => this.runtime.cache.contextKey(unverifiedBindingKey(code, system, valueSetUrl, fhirVersion, version));
        const diagnostic = this.runtime.unverifiedBindingDiagnostics.get(key(selectedVersion));
        // Publication reads the caller's original request, paired with this same completed resolution.
        if (diagnostic) this.runtime.unverifiedBindingDiagnostics.set(key(codeSystemVersion), diagnostic);
      }
      const evidenceKey = (version?: string) => this.runtime.cache.contextKey(bindingEvidenceKey(code, system, valueSetUrl, fhirVersion, version));
      const evidence = this.runtime.bindingResolutionEvidence.get(evidenceKey(selectedVersion));
      if (evidence) this.runtime.bindingResolutionEvidence.set(evidenceKey(codeSystemVersion), evidence);
    }
    return outcome;
  }

  async validateCodeInCodeSystem(
    code: string,
    system: string,
    display?: string,
    fhirVersion?: FhirVersion,
    codeSystemVersion?: string,
    displayLanguage?: string,
  ): Promise<CodeSystemValidationResult> {
    return this.getCodeSystems().validate(
      code,
      system,
      display,
      fhirVersion,
      codeSystemVersion,
      displayLanguage,
    );
  }

  async validateCodeInLocalCodeSystemOnly(
    code: string,
    system: string,
    display?: string,
    fhirVersion?: FhirVersion,
    codeSystemVersion?: string,
  ): Promise<CodeSystemValidationResult | null> {
    return this.validateCodeInLocalCodeSystemWithLanguage(code, system, display, fhirVersion, codeSystemVersion);
  }

  async validateCodeInLocalCodeSystemWithLanguage(
    code: string,
    system: string,
    display?: string,
    fhirVersion?: FhirVersion,
    codeSystemVersion?: string,
    displayLanguage?: string,
  ): Promise<CodeSystemValidationResult | null> {
    return this.getCodeSystems().validateLocal(code, system, display, fhirVersion, codeSystemVersion, displayLanguage);
  }

  async isCodeInValueSet(
    code: string,
    system: string | undefined,
    valueSetUrl: string,
    fhirVersion?: FhirVersion,
  ): Promise<boolean> {
    return validateValueSetMembership(
      {
        apiClient: this.getApiClient(),
        getExpandedValueSet: this.getExpandedValueSet.bind(this),
        packageLoader: this.runtime.packageLoader,
        resolutionConfig: this.runtime.resolutionConfig,
        terminologyDiagnostics: this.runtime.terminologyDiagnostics,
        twoPhaseShadow: this.runtime.twoPhaseShadow,
      },
      code,
      system,
      valueSetUrl,
      fhirVersion,
    );
  }

  async resolveCodeMembership(
    code: string,
    system: string | undefined,
    valueSetUrl: string,
    fhirVersion: FhirVersion,
  ): Promise<CodeBindingOutcome> {
    return this.resolveCodeBindingForBinding(code, system, valueSetUrl, 'required', fhirVersion);
  }

  async resolveSubsumption(
    system: string,
    codeA: string,
    codeB: string,
  ): Promise<SubsumptionOutcome> {
    return this.getCodeSystems().resolveSubsumption(system, codeA, codeB);
  }

  async preloadCommonValueSets(): Promise<void> {
    await preloadCommonValueSets(this.getExpandedValueSet.bind(this));
  }

  private bindingValidationDeps(): BindingValidationDeps {
    return {
      resolutionConfig: this.runtime.resolutionConfig,
      cache: this.runtime.cache,
      packageLoader: this.runtime.packageLoader,
      resolveCodeBindingForBinding: this.resolveCodeBindingForBinding.bind(this),
      isValueSetAvailable: this.isValueSetAvailable.bind(this),
      getUnverifiedBindingDiagnostic: (code, system, valueSetUrl, fhirVersion, codeSystemVersion) =>
        this.runtime.unverifiedBindingDiagnostics.get(
          this.runtime.cache.contextKey(unverifiedBindingKey(code, system, valueSetUrl, fhirVersion, codeSystemVersion)),
        ),
      getBindingResolutionEvidence: (code, system, valueSetUrl, fhirVersion, codeSystemVersion) =>
        this.runtime.bindingResolutionEvidence.get(
          this.runtime.cache.contextKey(bindingEvidenceKey(code, system, valueSetUrl, fhirVersion, codeSystemVersion)),
        ),
    };
  }

  private resolveServerForSystem(system?: string, fhirVersion?: FhirVersion, codeSystemVersion?: string): TerminologyServerOverride | undefined {
    return this.getCodeSystems().resolveServer(system, fhirVersion, codeSystemVersion);
  }

  private hasTerminologyServer(override?: { url: string }, fhirVersion?: FhirVersion): boolean {
    return this.getCodeSystems().hasServer(override, fhirVersion);
  }

  private async validateCodeViaTerminologyServer(
    code: string, system: string | undefined, valueSetUrl: string,
    bindingStrength: 'required' | 'extensible' | 'preferred' | 'example' | undefined,
    override: TerminologyServerOverride | undefined, fhirVersion?: FhirVersion,
    codeSystemVersion?: string, attempts?: TerminologyServerAttempt[],
  ): Promise<CodeBindingOutcome> {
    return this.getCodeSystems().validateViaServer({ code, system, valueSetUrl, bindingStrength, override, fhirVersion, codeSystemVersion, attempts });
  }

  private rememberUnverifiedBinding(
    code: string, system: string | undefined, valueSetUrl: string, fhirVersion: FhirVersion | undefined,
    codeSystemVersion: string | undefined, diagnostic: UnverifiedBindingDiagnostic,
  ): void {
    this.runtime.unverifiedBindingDiagnostics.set(
      this.runtime.cache.contextKey(unverifiedBindingKey(code, system, valueSetUrl, fhirVersion, codeSystemVersion)),
      diagnostic,
    );
  }

  private rememberBindingEvidence(
    code: string, system: string | undefined, valueSetUrl: string, fhirVersion: FhirVersion | undefined,
    codeSystemVersion: string | undefined, evidence: BindingResolutionEvidence,
  ): void {
    this.runtime.bindingResolutionEvidence.set(
      this.runtime.cache.contextKey(bindingEvidenceKey(code, system, valueSetUrl, fhirVersion, codeSystemVersion)),
      evidence,
    );
  }

  private async resolveCodeBindingSafely(
    code: string, system: string | undefined, valueSetUrl: string, bindingStrength: BindingStrength,
    fhirVersion?: FhirVersion, elementPath?: string, codeSystemVersion?: string,
  ): Promise<CodeBindingOutcome> {
    return runSafeBindingResolution(
      () => this.resolveCodeBindingSeam(code, system, valueSetUrl, bindingStrength, fhirVersion, elementPath, codeSystemVersion),
      this.runtime.terminologyDiagnostics,
      () => this.rememberUnverifiedBinding(code, system, valueSetUrl, fhirVersion, codeSystemVersion, {
        cause: 'validation-error', localExpansion: 'none', serverAttempts: [],
        packageScope: this.runtime.packageLoader.hasHostPackageScope() ? 'tenant' : 'none',
      }),
    );
  }

  async resolveCodeBinding(
    code: string, system: string | undefined, valueSetUrl: string, bindingStrength: BindingStrength,
    fhirVersion?: FhirVersion, elementPath?: string, codeSystemVersion?: string,
  ): Promise<CodeBindingOutcome> {
    return resolveValueSetCodeBinding({
      getExpandedValueSet: this.getExpandedValueSet.bind(this),
      getExpansionProvenance: (url, version) => this.runtime.cache.getExpansionProvenance(
        getScopedExpansionCacheKey(url, this.runtime.resolutionConfig, version ?? this.runtime.cache.sourceContexts.context()?.fhirVersion),
      ),
      wasExpansionCached: (url, version) => this.runtime.cache.hasExpandedCodes(
        getScopedExpansionCacheKey(url, this.runtime.resolutionConfig, version ?? this.runtime.cache.sourceContexts.context()?.fhirVersion),
      ),
      getSnapshotSha256: () => this.runtime.cache.sourceContexts.context()?.terminologySnapshotSha256,
      hasTerminologyServer: this.hasTerminologyServer.bind(this),
      packageLoader: this.runtime.packageLoader,
      resolutionConfig: this.runtime.resolutionConfig,
      validateLocalCodeSystem: (c, s, family, version) => this.getCodeSystems().validateLocal(c, s, undefined, family, version),
      resolveServerForSystem: this.resolveServerForSystem.bind(this),
      terminologyDiagnostics: this.runtime.terminologyDiagnostics,
      twoPhaseShadow: this.runtime.twoPhaseShadow,
      recordUnverifiedBinding: diagnostic => this.rememberUnverifiedBinding(code, system, valueSetUrl, fhirVersion, codeSystemVersion, diagnostic),
      recordBindingEvidence: evidence => this.rememberBindingEvidence(code, system, valueSetUrl, fhirVersion, codeSystemVersion, evidence),
      validateViaServer: this.validateCodeViaTerminologyServer.bind(this),
      validateViaServerResult: (c, s, vs, strength, ov, family, ver, att) => this.getCodeSystems().validateViaServerResult({
        code: c, system: s, valueSetUrl: vs, bindingStrength: strength, override: ov, fhirVersion: family, codeSystemVersion: ver, attempts: att,
      }),
    }, code, system, valueSetUrl, bindingStrength, fhirVersion, elementPath, codeSystemVersion);
  }

  private getExpandedValueSet(
    valueSetUrl: string,
    fhirVersion?: FhirVersion,
  ): Promise<Set<string>> {
    return expandValueSet(
      {
        cache: this.runtime.cache,
        apiClient: this.getApiClient(),
        packageLoader: this.runtime.packageLoader,
        resolutionConfig: this.runtime.resolutionConfig,
      },
      valueSetUrl,
      fhirVersion,
    );
  }
}

async function runSafeBindingResolution(
  resolve: () => Promise<CodeBindingOutcome>,
  terminologyDiagnostics: TerminologyDiagnostics,
  onValidationError?: () => void,
): Promise<CodeBindingOutcome> {
  try {
    return await resolve();
  } catch (error: unknown) {
    logger.warn(
      '[ValueSetValidator] Binding validation failed, treating as unverified',
      validationFailureMetadata(error),
    );
    recordTerminologyReason(terminologyDiagnostics.unverifiedBindings, 'validation-error');
    onValidationError?.();
    return 'unverified';
  }
}

async function resolveValueSetAvailability(
  deps: {
    getExpandedValueSet: (valueSetUrl: string, fhirVersion?: FhirVersion) => Promise<Set<string>>;
    packageLoader: ValueSetPackageLoader;
  },
  valueSetUrl: string,
  fhirVersion?: FhirVersion,
): Promise<boolean> {
  try {
    if (await deps.packageLoader.loadValueSetResource(valueSetUrl, fhirVersion)) return true;
    return (await deps.getExpandedValueSet(valueSetUrl, fhirVersion)).size > 0;
  } catch (error: unknown) {
    logger.warn('[ValueSetValidator] Could not resolve ValueSet', {
      ...terminologyTargetMetadata(valueSetUrl),
      ...validationFailureMetadata(error),
    });
    return false;
  }
}
