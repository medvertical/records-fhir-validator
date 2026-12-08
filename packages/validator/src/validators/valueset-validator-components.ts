import { TerminologyApiClient } from './terminology-api-client.js';
import type { TerminologyOperationCache } from './terminology-operation-cache.js';
import type { ValueSetCache } from './valueset-cache.js';
import { ValueSetCodeSystemOperations } from './valueset-code-system-operations.js';
import { ValueSetPackageLoader } from './valueset-package-loader.js';
import { ValueSetPackageResourceAccess } from './valueset-package-resource-access.js';
import { getScopedExpansionCacheKey } from './valueset-server-routing.js';
import { TwoPhaseShadowEvaluator } from './valueset-two-phase-shadow.js';
import type { TerminologyResolutionConfig } from './valueset-types.js';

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
  const apiClient = new TerminologyApiClient(config, cache, operationCache);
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
