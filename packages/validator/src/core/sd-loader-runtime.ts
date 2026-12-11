import { getBoundProfileSourceRevision, getProfileSourceCaptureScope, withProfileSourceSnapshot } from '../persistence/profile-source.js';
import type { PackageDownloader } from '../package/package-downloader.js';
import type { PackageRegistryClient } from '../package/package-registry-client.js';
import { logger } from '../logger.js';
import { getProfileSourceRevision, type ProfileSourceContext } from '../persistence/index.js';
import type { EngineValidationSettings as ValidationSettings } from '@records-fhir/validation-types';
import { sensitiveValueMetadata } from '../utils/sensitive-logging-metadata.js';
import { AutoDownloadState } from './sd-loader-auto-download.js';
import {
  hasRequiredBaseProfiles,
  initializeStructureDefinitionCache,
  pruneReloadableProfileCache,
} from './sd-loader-cache-runtime.js';
import {
  loadProfile as loadStructureDefinitionProfile,
  type LoadProfileContext,
} from './sd-loader-load.js';
import {
  resolveStructureDefinitionLoaderOptions,
  type StructureDefinitionLoaderOptions,
} from './sd-loader-options.js';
import { BoundedLruCache } from '../cache/bounded-lru-cache.js';
import { PackageProfileIndexCache } from './sd-loader-package-profile-index.js';
import { ProfileMemoryCache } from './sd-loader-profile-memory-cache.js';
import { clearProfileLookupCaches, invalidateProfilePolicyCaches } from './sd-loader-policy-cache.js';
import { StructureDefinitionLoaderPolicyState } from './sd-loader-policy-state.js';
import type { StructureDefinition } from './structure-definition-types.js';
import { PackageDependencyAliases } from '../package/package-dependency-aliases.js';
import { isTenantScopedProfileRequest } from './tenant-profile-source-resolution.js';

export type { StructureDefinitionLoaderOptions } from './sd-loader-options.js';

/** Mutable state and lifecycle shared by the StructureDefinitionLoader facade. */
export class StructureDefinitionLoaderRuntime {
  readonly profileDependencyAliases: PackageDependencyAliases;
  readonly allowScopedProfileVersionAliases: boolean;
  private readonly profileRootPackagePins: ReadonlySet<string>;
  readonly cache = new ProfileMemoryCache();
  readonly availableProfiles: Set<string> = new Set();
  readonly profileLoadPromises = new Map<string, Promise<StructureDefinition | null>>();
  readonly externalProfileCacheKeys = new Set<string>();
  readonly autoDownloadState = new AutoDownloadState();
  readonly missingProfileCache = new BoundedLruCache<string, number>(2_000);
  readonly packageProfileIndexCache = new PackageProfileIndexCache();
  readonly packageSources: string[];
  readonly packageDownloader: PackageDownloader;
  readonly registryClient: PackageRegistryClient;
  readonly policy: StructureDefinitionLoaderPolicyState;

  private readonly capturedScopes = new WeakMap<object, { policyRevision: number; scope: object }>();
  private cachedPolicySnapshot?: {
    revision: number;
    autoDownload: boolean;
    allowedPackages: string[];
    packageVersionPins: Record<string, string>;
    selectedCorePackageId: string | undefined;
    profileSourcesConfig: ReturnType<StructureDefinitionLoaderPolicyState['getProfileSourcesConfig']>;
    resolvePinnedCanonical: (url: string) => string;
  };
  private profileSourceRevision = getProfileSourceRevision();
  private readonly maxCacheEntries: number;
  private readonly lazyPackageLookup: boolean;
  private readonly initializationPromise: Promise<void>;

  constructor(
    readonly cachePath: string,
    bundledPath?: string | null,
    options?: StructureDefinitionLoaderOptions,
  ) {
    const resolved = resolveStructureDefinitionLoaderOptions(cachePath, bundledPath, options);
    this.allowScopedProfileVersionAliases = options?.allowScopedProfileVersionAliases === true;
    this.profileRootPackagePins = new Set(options?.profileRootPackagePins);
    this.profileDependencyAliases = new PackageDependencyAliases(options?.profileDependencyAliases, resolved.packageVersionPins);
    this.registryClient = resolved.registryClient;
    this.packageDownloader = resolved.packageDownloader;
    this.maxCacheEntries = resolved.maxCacheEntries;
    this.lazyPackageLookup = !resolved.preloadPackageInventory;
    this.packageSources = resolved.packageSources;
    this.policy = new StructureDefinitionLoaderPolicyState(resolved, (clearReloadableCache, clearLocalIndexes) => {
      this.autoDownloadState.clear();
      this.missingProfileCache.clear();
      if (clearLocalIndexes) this.packageProfileIndexCache.clear();
      invalidateProfilePolicyCaches({
        cache: this.cache,
        externalProfileCacheKeys: this.externalProfileCacheKeys,
        profileLoadPromises: this.profileLoadPromises,
      }, clearReloadableCache);
    });

    logLoaderConfiguration(this.packageSources, this.policy, this.lazyPackageLookup);
    this.initializationPromise = initializeStructureDefinitionCache({
      packageSources: this.packageSources,
      availableProfiles: this.availableProfiles,
      packageVersionPins: this.policy.getPackageVersionPins(),
      prewarmProfileSource: resolved.prewarmProfileSource,
      preloadPackageInventory: resolved.preloadPackageInventory,
      cache: this.cache,
      maxCacheEntries: this.maxCacheEntries,
      externalProfileCacheKeys: this.externalProfileCacheKeys,
    });
  }

  getProfileDependencyPins(): Record<string, string> {
    const pins = this.policy.getPackageVersionPins();
    for (const id of this.profileRootPackagePins) delete pins[id];
    return pins;
  }

  async waitForInitialization(): Promise<void> {
    await this.initializationPromise;
  }

  getDependencyCaptureScope(): object {
    const sourceRevision = getProfileSourceRevision();
    if (sourceRevision !== this.profileSourceRevision) {
      this.profileSourceRevision = sourceRevision;
      this.policy.invalidate(true);
    }
    const hostScope = getProfileSourceCaptureScope();
    let captured = this.capturedScopes.get(hostScope);
    if (captured?.policyRevision !== this.policy.revision) {
      captured = { policyRevision: this.policy.revision, scope: {} };
      this.capturedScopes.set(hostScope, captured);
    }
    return captured.scope;
  }

  loadProfile(
    url: string,
    fhirVersion: 'R4' | 'R5' | 'R6',
    profileSourceContext?: ProfileSourceContext,
    profileResolutionSettings?: ValidationSettings,
    options?: { bypassScopedLookup?: boolean },
  ): Promise<StructureDefinition | null> {
    return this.captureProfileResolver(
      profileSourceContext,
      isTenantScopedProfileRequest(url, profileSourceContext) ? profileResolutionSettings : undefined,
      options,
    )(url, fhirVersion);
  }

  captureProfileResolver(profileSourceContext?: ProfileSourceContext, profileResolutionSettings?: ValidationSettings,
    options: { refreshHostProfile?: boolean; retainUnavailableFailures?: boolean; bypassScopedLookup?: boolean } = {}) {
    const context = { ...this.loadContext(profileSourceContext, profileResolutionSettings), ...options };
    return (url: string, fhirVersion: 'R4' | 'R5' | 'R6') => withProfileSourceSnapshot(() => loadStructureDefinitionProfile(
      context,
      url,
      fhirVersion,
    )).finally(() => {
      this.pruneProfileCache();
    });
  }

  pruneProfileCache(): void {
    pruneReloadableProfileCache(
      this.cache,
      this.maxCacheEntries,
      this.externalProfileCacheKeys,
    );
  }

  hasBaseProfiles(): boolean {
    return hasRequiredBaseProfiles(this.availableProfiles);
  }

  isLazyPackageLookupEnabled(): boolean {
    return this.lazyPackageLookup;
  }

  clearCache(): void {
    this.policy.invalidate();
    this.missingProfileCache.clear();
    clearProfileLookupCaches({ cache: this.cache, externalProfileCacheKeys: this.externalProfileCacheKeys,
      profileLoadPromises: this.profileLoadPromises });
    logger.info('[SDLoader] Cache cleared');
  }

  private getPolicySnapshot(policyRevision: number) {
    if (this.cachedPolicySnapshot?.revision === policyRevision) {
      return this.cachedPolicySnapshot;
    }
    const snapshot = {
      revision: policyRevision,
      autoDownload: this.policy.autoDownloadEnabled,
      allowedPackages: Object.freeze(this.policy.getAllowedPackages()) as string[],
      packageVersionPins: Object.freeze(this.policy.getPackageVersionPins()),
      selectedCorePackageId: this.policy.selectedCorePackage,
      profileSourcesConfig: Object.freeze(this.policy.getProfileSourcesConfig()),
      resolvePinnedCanonical: this.policy.capturePinnedCanonicalResolver(),
    };
    this.cachedPolicySnapshot = snapshot;
    return snapshot;
  }

  private loadContext(
    profileSourceContext?: ProfileSourceContext,
    profileResolutionSettings?: ValidationSettings,
  ): LoadProfileContext {
    this.getDependencyCaptureScope();
    const policyRevision = this.policy.revision;
    const sourceRevision = getBoundProfileSourceRevision();
    const policySnapshot = this.getPolicySnapshot(policyRevision);
    const clonedSourceContext = profileSourceContext
      ? (Object.isFrozen(profileSourceContext) ? profileSourceContext : Object.freeze({ ...profileSourceContext }))
      : undefined;
    const clonedResolutionSettings = profileSourceContext?.organizationId !== undefined && profileResolutionSettings
      ? (Object.isFrozen(profileResolutionSettings) ? profileResolutionSettings : structuredClone(profileResolutionSettings))
      : undefined;
    return {
      availableProfiles: this.availableProfiles,
      lazyPackageLookup: this.lazyPackageLookup,
      externalProfileCacheKeys: this.externalProfileCacheKeys,
      packageSources: this.packageSources,
      cache: this.cache,
      profileLoadPromises: this.profileLoadPromises,
      autoDownload: policySnapshot.autoDownload,
      registryClient: this.registryClient,
      packageDownloader: this.packageDownloader,
      allowedPackages: policySnapshot.allowedPackages,
      packageVersionPins: policySnapshot.packageVersionPins,
      selectedCorePackageId: policySnapshot.selectedCorePackageId,
      profileSourcesConfig: policySnapshot.profileSourcesConfig,
      profileSourceContext: clonedSourceContext,
      // Only tenant profile resolution passes settings to a host source; unscoped package loads never read them.
      profileResolutionSettings: clonedResolutionSettings,
      resolvePinnedCanonical: policySnapshot.resolvePinnedCanonical,
      canCache: () => this.policy.revision === policyRevision && getProfileSourceRevision() === sourceRevision,
      autoDownloadState: this.autoDownloadState,
      missingProfileCache: this.missingProfileCache,
      packageProfileIndexCache: this.packageProfileIndexCache,
    };
  }
}

function logLoaderConfiguration(
  packageSources: readonly string[],
  policy: StructureDefinitionLoaderPolicyState,
  lazyPackageLookup: boolean,
): void {
  const log = lazyPackageLookup ? logger.debug.bind(logger) : logger.info.bind(logger);
  log('[SDLoader] Package sources configured', {
    sourceCount: packageSources.length,
    ...sensitiveValueMetadata(...packageSources),
  });
  log(`[SDLoader] Auto-download: ${policy.autoDownloadEnabled ? 'enabled' : 'disabled'}`);
  if (policy.autoDownloadEnabled) {
    logger.debug('[SDLoader] Allowed packages configured', {
      packageCount: policy.allowedPackageList.length,
      ...sensitiveValueMetadata(...policy.allowedPackageList),
    });
  }
}
