import { getScopedExpansionCacheKey } from './valueset-server-routing.js';
import { logger } from '../logger.js';
import type { ProfileSourceContext } from '../persistence/index.js';
import type { TerminologyApiClient } from './terminology-api-client.js';
import { TerminologyOperationCache } from './terminology-operation-cache.js';
import { ValueSetCache } from './valueset-cache.js';
import {
  clearValueSetValidatorCaches,
  getValueSetValidatorCacheStats,
} from './valueset-cache-operations.js';
import type { ValueSetCodeSystemOperations } from './valueset-code-system-operations.js';
import { registerExternalTerminologyResourceInCache } from './valueset-external-resource-registration.js';
import type { FhirVersion } from './valueset-expansion-cache-key.js';
import type { ValueSetPackageLoader } from './valueset-package-loader.js';
import { ValueSetRuntimeState } from './valueset-runtime-state.js';
import type { TwoPhaseShadowEvaluator } from './valueset-two-phase-shadow.js';
import {
  type TerminologyDiagnostics,
  type TerminologyResolutionConfig,
} from './valueset-types.js';
import { createValueSetValidatorComponents } from './valueset-validator-components.js';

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
    const twoPhase = resolutionConfig.twoPhaseExpansion?.enabled
      ? resolutionConfig.twoPhaseExpansion.mode
      : 'off';
    logger.info(
      `[ValueSetValidator] Resolution config updated: strategy=${resolutionConfig.strategy}, twoPhase=${twoPhase}`,
    );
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
