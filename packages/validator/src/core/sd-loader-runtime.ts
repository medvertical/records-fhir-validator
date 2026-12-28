import { normalizeProfileSourcesConfig, type ProfileSourcesConfig, type ValidationIssue, type EngineValidationSettings as ValidationSettings } from '@records-fhir/validation-types';
import { promises as fs } from 'node:fs';
import { z } from 'zod';
import { BoundedLruCache } from '../cache/bounded-lru-cache.js';
import { resolveDefaultBundledProfilesPath } from './sd-loader-bundled-path.js';
import { parseAllowedPackages, profileMatchesCanonical, warmUpProfilesFromDatabase } from './sd-loader-filesystem.js';
import { AutoDownloadState, isTenantScopedProfileRequest, loadProfile as loadStructureDefinitionProfile, type LoadProfileContext } from './sd-loader-load.js';
import { PackageProfileIndexCache, scanCacheDirectory } from './sd-loader-package-scanner.js';
import { clearProfileLookupCaches, invalidateProfilePolicyCaches, StructureDefinitionLoaderPolicyState } from './sd-loader-policy-state.js';
import { parseProfileCanonical, type FhirVersionFamily, type StructureDefinition } from './structure-definition-types.js';
import { createValidationIssue } from '../issues/issue-factory.js';
import { logger } from '../logger.js';
import { isPinExemptCanonical, lookupProfilePackageProvenance } from '../package/canonical-pin-context.js';
import { PackageDependencyAliases, type PackageDependencyAlias } from '../package/canonical-pin-manifest-candidates.js';
import { PackageDownloader } from '../package/package-downloader.js';
import { PackageRegistryClient } from '../package/package-registry-client.js';
import { getProfileSourceRevision, type ProfileSourceContext } from '../persistence/index.js';
import { getBoundProfileSourceRevision, getProfileSourceCaptureScope, withProfileSourceSnapshot } from '../persistence/profile-source.js';
import { sensitiveValueMetadata, validationFailureMetadata } from '../utils/sensitive-logging-metadata.js';

export async function scanProfileSources(params: {
  packageSources: string[];
  availableProfiles: Set<string>;
  packageVersionPins: Record<string, string>;
}): Promise<number> {
  const { packageSources, availableProfiles, packageVersionPins } = params;
  const scanOne = async (source: string): Promise<boolean> => {
    try {
      await fs.access(source);
      logger.info('[SDLoader] Scanning package source', sensitiveValueMetadata(source));
      await scanCacheDirectory(source, availableProfiles, { packageVersionPins });
      return true;
    } catch (error) {
      logger.debug('[SDLoader] Package source unavailable', {
        ...sensitiveValueMetadata(source),
        ...validationFailureMetadata(error),
      });
      return false;
    }
  };

  const results = packageSources.length <= 1
    ? [packageSources.length === 1 ? await scanOne(packageSources[0]) : false]
    : await Promise.all(packageSources.map(scanOne));
  const sourcesFound = results.filter(Boolean).length;

  if (sourcesFound === 0) {
    logger.warn('[SDLoader] No package sources found! Validator will have limited functionality.');
  }

  return sourcesFound;
}

interface StructureDefinitionCacheInitialization {
  packageSources: string[];
  availableProfiles: Set<string>;
  packageVersionPins: Record<string, string>;
  prewarmProfileSource: boolean;
  preloadPackageInventory?: boolean;
  cache: Map<string, StructureDefinition>;
  maxCacheEntries: number;
  externalProfileCacheKeys: Set<string>;
}

export async function initializeStructureDefinitionCache(
  input: StructureDefinitionCacheInitialization,
): Promise<void> {
  const startTime = Date.now();
  try {
    const tasks: Array<Promise<unknown>> = [];
    if (input.preloadPackageInventory !== false) {
      tasks.push(scanProfileSources({
        packageSources: input.packageSources,
        availableProfiles: input.availableProfiles,
        packageVersionPins: input.packageVersionPins,
      }));
    }
    if (input.prewarmProfileSource) {
      tasks.push(warmUpProfilesFromDatabase({
        cache: input.cache,
        availableProfiles: input.availableProfiles,
      }));
    }
    await Promise.all(tasks);
    pruneReloadableProfileCache(
      input.cache,
      input.maxCacheEntries,
      input.externalProfileCacheKeys,
    );
    const elapsed = Date.now() - startTime;
    logger.info(`[SDLoader] ✅ Initialization complete in ${elapsed}ms (bundled: ${input.availableProfiles.size}, cached: ${input.cache.size})`);
  } catch (error) {
    logger.warn('[SDLoader] Cache initialization failed', validationFailureMetadata(error));
  }
}

export function pruneReloadableProfileCache(
  cache: Map<string, StructureDefinition>,
  maxCacheEntries: number,
  externalProfileCacheKeys: Set<string>,
): void {
  while (cache.size > maxCacheEntries) {
    const oldestEvictableKey = [...cache.keys()]
      .find(cacheKey => !externalProfileCacheKeys.has(cacheKey));
    if (oldestEvictableKey === undefined) break;
    cache.delete(oldestEvictableKey);
  }
}

export function hasRequiredBaseProfiles(availableProfiles: Set<string>): boolean {
  return [
    'http://hl7.org/fhir/StructureDefinition/Patient',
    'http://hl7.org/fhir/StructureDefinition/Observation',
  ].some(profileUrl => availableProfiles.has(profileUrl));
}

const aliasSchema = z.object({
  requested: z.string(), resolved: z.string(), packageId: z.string().regex(/^[^#\s]+#[^#\s]+$/),
  fhirVersion: z.enum(['R4', 'R5', 'R6']), reason: z.string().min(1),
}).strict();
export type ProfileVersionAlias = z.infer<typeof aliasSchema>;

/** Explicit edition bindings retain the real definition identity and issued package provenance. */
export class ProfileVersionAliases {
  private readonly aliases = new Map<string, Readonly<ProfileVersionAlias>>();

  constructor(aliases: readonly ProfileVersionAlias[] = [], pins: Readonly<Record<string, string>> = {}) {
    for (const alias of z.array(aliasSchema).parse(aliases)) {
      const requested = parseProfileCanonical(alias.requested), resolved = parseProfileCanonical(alias.resolved);
      const [name, version] = alias.packageId.split('#');
      if (!requested?.version || !resolved?.version || requested.canonical !== resolved.canonical
        || !/^\d+(?:\.\d+)?$/.test(requested.version) || !resolved.version.startsWith(`${requested.version}.`)
        || isPinExemptCanonical(requested.canonical) || pins[name] !== version) {
        throw new Error('Profile version alias must name a partial edition, its exact pinned package and the same canonical');
      }
      const key = `${alias.fhirVersion}:${alias.requested}`;
      if (this.aliases.has(key)) throw new Error('Duplicate profile version alias');
      this.aliases.set(key, Object.freeze(alias));
    }
  }

  get enabled(): boolean { return this.aliases.size > 0; }

  binding(url: string, family: FhirVersionFamily, pins: Readonly<Record<string, string>>): Readonly<ProfileVersionAlias> | undefined {
    const alias = this.aliases.get(`${family}:${url}`);
    const [name, version] = alias?.packageId.split('#') ?? [];
    return alias && pins[name] === version ? alias : undefined;
  }

  resolve(url: string, family: FhirVersionFamily, pins: Readonly<Record<string, string>>): string {
    return this.binding(url, family, pins)?.resolved ?? url;
  }

  accepts(profile: StructureDefinition | null, original: string, family: FhirVersionFamily,
    pins: Readonly<Record<string, string>>): boolean {
    const alias = this.binding(original, family, pins);
    if (!profile || !alias || !profileMatchesCanonical(profile, alias.resolved, family)) return false;
    const origin = lookupProfilePackageProvenance(profile);
    return origin !== null && `${origin.name}#${origin.version}` === alias.packageId;
  }
}

export function profileVersionAliasIssue(profile: StructureDefinition, requested: string,
  family: FhirVersionFamily, resourceType: string): ValidationIssue | undefined {
  const canonical = parseProfileCanonical(requested), origin = lookupProfilePackageProvenance(profile);
  if (family !== 'R4' || !origin || !canonical?.version || canonical.canonical !== profile.url
    || !profile.version?.startsWith(`${canonical.version}.`)) return undefined;
  return createValidationIssue({ code: 'profile-version-alias', path: `${resourceType}.meta.profile`,
    resourceType, profile: requested, severityOverride: 'information', aspectOverride: 'profile',
    customMessage: 'The declared partial profile edition was evaluated against an explicitly selected package definition',
    details: { requested, resolved: `${profile.url}|${profile.version}`, packageId: `${origin.name}#${origin.version}` } });
}

/**
 * The loader's in-memory profile cache, keyed `canonical[|version]:<release>`.
 * A reference pinned to its referencing profile's dependency release is cached
 * under its versioned key only, and the reference-target check asks for such
 * a profile by its bare canonical for every targetProfile of every validated
 * resource. The versioned keys are therefore also tracked by canonical, so
 * that question never walks the whole cache.
 */
export class ProfileMemoryCache extends Map<string, StructureDefinition> {
  private readonly versionedKeys = new Map<string, Set<string>>();

  // Map's constructor would call the overridden set() before the index exists.
  constructor() {
    super();
  }

  override set(key: string, profile: StructureDefinition): this {
    super.set(key, profile);
    const canonical = versionedCanonicalOf(key);
    if (canonical) {
      const keys = this.versionedKeys.get(canonical) ?? new Set<string>();
      keys.add(key);
      this.versionedKeys.set(canonical, keys);
    }
    return this;
  }

  override delete(key: string): boolean {
    const canonical = versionedCanonicalOf(key);
    const keys = canonical ? this.versionedKeys.get(canonical) : undefined;
    if (canonical && keys?.delete(key) && keys.size === 0) this.versionedKeys.delete(canonical);
    return super.delete(key);
  }

  override clear(): void {
    super.clear();
    this.versionedKeys.clear();
  }

  /** Profiles cached under a versioned key of `canonicalUrl`. */
  versionedProfiles(canonicalUrl: string): StructureDefinition[] {
    const profiles: StructureDefinition[] = [];
    for (const key of this.versionedKeys.get(canonicalUrl) ?? []) {
      const profile = this.get(key);
      if (profile) profiles.push(profile);
    }
    return profiles;
  }
}

function versionedCanonicalOf(key: string): string | null {
  const separator = key.indexOf('|');
  return separator > 0 ? key.slice(0, separator) : null;
}

export interface StructureDefinitionLoaderOptions {
  profileDependencyAliases?: readonly PackageDependencyAlias[];
  profileVersionAliases?: readonly ProfileVersionAlias[];
  allowScopedProfileVersionAliases?: boolean;
  autoDownload?: boolean;
  profileSourcesConfig?: ProfileSourcesConfig;
  allowedPackages?: string[];
  packageVersionPins?: Record<string, string>;
  profileRootPackagePins?: readonly string[];
  packageDownloader?: PackageDownloader;
  registryClient?: PackageRegistryClient;
  maxCacheEntries?: number;
  prewarmProfileSource?: boolean;
  preloadPackageInventory?: boolean;
}

export function resolveStructureDefinitionLoaderOptions(
  cachePath: string,
  bundledPath: string | null | undefined,
  options?: StructureDefinitionLoaderOptions,
) {
  const resolvedBundledPath = bundledPath === undefined ? resolveDefaultBundledProfilesPath() : bundledPath;
  const registryClient = options?.registryClient ?? new PackageRegistryClient();
  return {
    bundledPath: resolvedBundledPath,
    autoDownload: options?.autoDownload ?? process.env.FHIR_AUTO_DOWNLOAD_PACKAGES === 'true',
    profileSourcesConfig: normalizeProfileSourcesConfig(options?.profileSourcesConfig),
    allowedPackages: [...(options?.allowedPackages ?? parseAllowedPackages())],
    packageVersionPins: { ...(options?.packageVersionPins ?? {}) },
    packageDownloader: options?.packageDownloader ?? new PackageDownloader(cachePath, registryClient),
    registryClient,
    maxCacheEntries: Math.max(1, Math.trunc(options?.maxCacheEntries ?? 192)),
    prewarmProfileSource: options?.prewarmProfileSource !== false,
    preloadPackageInventory: options?.preloadPackageInventory !== false,
    packageSources: [...(resolvedBundledPath ? [resolvedBundledPath] : []), cachePath],
  };
}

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
    const hasOverlay = this.policy.hasScopedOverlay();
    if (!hasOverlay && this.cachedPolicySnapshot?.revision === policyRevision) {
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
    if (!hasOverlay) this.cachedPolicySnapshot = snapshot;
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
