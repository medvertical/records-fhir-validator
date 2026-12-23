import type { ProfileSourcesConfig, EngineValidationSettings as ValidationSettings } from '@records-fhir/validation-types';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { currentPreparedPackageBasis } from './package-catalog-preparation.js';
import { copyPreparedProfileDependency } from './prepared-profile-definitions.js';
import { profileDefinitionSourceKey, profileReferenceHasPackageAuthority, ProfileReferenceUnavailableError, resolveProfileReferenceAuthority, rethrowProfileReferenceCaptureFailure, selectedProfileIdentity, selectedProfileLookup, type ProfileReferenceCaptureOwner, type ProfileReferencePinScope, type ProfileReferenceSource } from './profile-reference-package-inventory.js';
import { loadProfilesBatchWithCache, profileMatchesCanonical, sanitizeProfile } from './sd-loader-filesystem.js';
import { isTenantScopedProfileRequest, resolvedProfileMatchesRequest } from './sd-loader-load.js';
import { scanPackageDirectory } from './sd-loader-package-scanner.js';
import { profileResolutionSettingsProjection, type PinnedCanonicalFingerprint } from './sd-loader-policy-state.js';
import { ProfileVersionAliases, StructureDefinitionLoaderRuntime, type ProfileMemoryCache, type StructureDefinitionLoaderOptions } from './sd-loader-runtime.js';
import { checkSnapshotProfile, withSnapshotProfileLookup } from './snapshot-element-merger.js';
import { cacheKeyForProfile, fhirVersionFamily, normalizeVersionedCoreStructureDefinitionUrl, resolveProfileRequest, urlMatchesRequestedFhirVersion, type FhirVersionFamily, type StructureDefinition } from './structure-definition-types.js';
import { logger } from '../logger.js';
import { copyProfilePackageProvenance, isPinExemptCanonical, lookupProfilePackageDirectory, lookupProfilePackageProvenance, recordProfilePackageProvenance } from '../package/canonical-pin-context.js';
import { isSafePackageId, isSafePackageVersion, packageErrorMetadata, packageReferenceMetadata } from '../package/package-artifact-policy.js';
import { PackageInstallationStore } from '../package/package-installation-store.js';
import type { ProfileSourceContext } from '../persistence/index.js';
import { withProfileSourceSnapshot } from '../persistence/profile-source.js';
import { cloneDependency, hashDependencyEncoding, serializeDependency } from '../validation-dependency-encoding.js';
import { captureValidationDependency } from '../validation-dependency-snapshot.js';

export interface LoadedIGPackage {
  packageId: string;
  version?: string;
  profiles: StructureDefinition[];
  packageDirectory?: string;
}

export async function loadIGPackageIntoAvailableProfiles(
  cachePath: string,
  availableProfiles: Set<string>,
  packageId: string,
  version?: string
): Promise<LoadedIGPackage | null> {
  const metadata = packageReferenceMetadata(packageId, version);
  if (!isSafePackageId(packageId) || (version !== undefined && !isSafePackageVersion(version))) {
    logger.warn('[SDLoader] Refusing to load an invalid IG package reference', metadata);
    return null;
  }

  try {
    logger.info('[SDLoader] Loading IG package', metadata);
    const installed = await new PackageInstallationStore(cachePath)
      .findInstalledPackage(packageId, version);
    const packagePath = installed
      ? path.join(installed.path, 'package')
      : await resolveLegacyPackagePath(cachePath, packageId, version);

    if (!packagePath) {
      logger.warn('[SDLoader] IG package is not installed', metadata);
      return null;
    }

    const profiles: StructureDefinition[] = [];
    await scanPackageDirectory(packagePath, availableProfiles, profile => profiles.push(profile));
    logger.info('[SDLoader] Loaded IG package', {
      ...packageReferenceMetadata(installed?.packageId ?? packageId, installed?.version ?? version),
      profiles: profiles.length,
    });
    return {
      packageId: installed?.packageId ?? packageId,
      version: installed?.version,
      profiles,
      packageDirectory: packagePath,
    };
  } catch (error: unknown) {
    logger.error('[SDLoader] Failed to load IG package', {
      ...metadata,
      ...packageErrorMetadata(error),
    });
    return null;
  }
}

async function resolveLegacyPackagePath(
  cachePath: string,
  packageId: string,
  version: string | undefined,
): Promise<string | null> {
  if (version !== undefined) return null;

  const cacheRoot = path.resolve(cachePath);
  const legacyRoot = path.resolve(cacheRoot, packageId);
  if (path.dirname(legacyRoot) !== cacheRoot) return null;

  for (const candidate of [path.join(legacyRoot, 'package'), legacyRoot]) {
    try {
      const stats = await fs.stat(candidate);
      if (stats.isDirectory()) return candidate;
    } catch {
      // Try the next supported legacy layout.
    }
  }
  return null;
}

const settingsFingerprints = new WeakMap<ValidationSettings, string>();

function profileSettingsFingerprint(settings: ValidationSettings | undefined): string | undefined {
  if (!settings) return undefined;
  let fingerprint = settingsFingerprints.get(settings);
  if (!fingerprint) {
    fingerprint = hashDependencyEncoding(serializeDependency(settings));
    settingsFingerprints.set(settings, fingerprint);
  }
  return fingerprint;
}

/** Keeps dependency closure selection, provenance, and snapshot capture under one authority. */
export function loadPackageReferencedProfile(
  runtime: StructureDefinitionLoaderRuntime, versionAliases: ProfileVersionAliases,
  url: string, source: ProfileReferenceSource | null | undefined, fhirVersion: 'R4' | 'R5' | 'R6',
  context?: ProfileSourceContext, settings?: ValidationSettings,
): Promise<StructureDefinition | null> {
  const originalUrl = url;
  const pins = runtime.policy.getPackageVersionPins();
  const bypassTenantHost = runtime.allowScopedProfileVersionAliases && versionAliases.enabled;
  const usesTenantHost = !bypassTenantHost && isTenantScopedProfileRequest(url, context);
  url = usesTenantHost ? url
    : versionAliases.resolve(url, fhirVersion, runtime.policy.packagePins);
  const captureScope = runtime.getDependencyCaptureScope();
  // Reference authority depends on issued package provenance and identity, not the referrer's full definition.
  const copiedSource = source && { url: source.url, version: source.version };
  copyProfilePackageProvenance(source, copiedSource);
  const scope = { storeDirs: [...runtime.packageSources], packageVersionPins: runtime.getProfileDependencyPins(),
    dependencyAliases: runtime.profileDependencyAliases };
  const inventoryEligible = !usesTenantHost && profileReferenceHasPackageAuthority(url, copiedSource);
  const settingsKey = usesTenantHost ? profileSettingsFingerprint(settings) : undefined;
  return withSnapshotProfileLookup(url, context, copiedSource ?? undefined, () => captureValidationDependency('profile', 'load-referenced-profile',
    [url, fhirVersion, context, settingsKey, copiedSource, copiedSource && lookupProfilePackageProvenance(copiedSource),
      copiedSource && lookupProfilePackageDirectory(copiedSource)], () => {
      // Capture policy synchronously on a real lookup, before its first await; dependency hits need no fallback copy.
      const fallback = runtime.captureProfileResolver(context, usesTenantHost ? settings : undefined, {
        refreshHostProfile: !isPinExemptCanonical(url.split('|')[0]),
        retainUnavailableFailures: true,
        ...(bypassTenantHost ? { bypassScopedLookup: true } : {}),
      });
      return withProfileSourceSnapshot(async () => {
        const authority = usesTenantHost
          ? { status: 'unscoped' as const } : await resolveProfileReferenceAuthority(url, copiedSource, scope, fhirVersion,
            { reuseScope: captureScope, currentScope: () => runtime.getDependencyCaptureScope() });
        if (authority.status === 'unavailable') throw new ProfileReferenceUnavailableError(authority.receipt);
        if (authority.status === 'selected') {
          if (captureScope === runtime.getDependencyCaptureScope()) {
            const basis = currentPreparedPackageBasis();
            const profile = (basis && copyPreparedProfileDependency(authority.profile, basis))
              ?? cloneDependency('profile', authority.profile, 'load-referenced-profile');
            runtime.cache.set(`${profile.url}|${profile.version ?? 'unversioned'}:${fhirVersion}@${profileDefinitionSourceKey(profile)}`, profile);
            runtime.pruneProfileCache();
          }
          return authority.profile;
        }
        if (originalUrl !== url && authority.status === 'exhausted') return null;
        return fallback(url, fhirVersion);
      });
     }, captureScope, () => runtime.getDependencyCaptureScope(), inventoryEligible)
    .catch(async error => {
      await checkSnapshotProfile(url, null, context, copiedSource ?? undefined);
      return rethrowProfileReferenceCaptureFailure(error, url, copiedSource);
    })).then(profile => originalUrl === url ? profile
      : profile && versionAliases.accepts(profile, originalUrl, fhirVersion, pins) ? profile : null);
}

export function storeExternalProfile(params: {
  url: string;
  profile: StructureDefinition;
  fhirVersion?: FhirVersionFamily;
  cache: Map<string, StructureDefinition>;
  externalProfileCacheKeys: Set<string>;
  availableProfiles: Set<string>;
  profileLoadPromises: Map<string, Promise<StructureDefinition | null>>;
}): boolean {
  const {
    url,
    profile,
    fhirVersion,
    cache,
    externalProfileCacheKeys,
    availableProfiles,
    profileLoadPromises,
  } = params;
  if (!url || !profile?.url) return false;

  const family = fhirVersion ?? fhirVersionFamily(profile) ?? 'R4';
  if (!profileMatchesCanonical(profile, url, family)) return false;
  const sanitized = sanitizeProfile(profile);
  const version = typeof sanitized.version === 'string'
    && sanitized.version.length > 0 && !/[\s|#]/.test(sanitized.version)
    ? sanitized.version : null;
  const normalizedUrl = normalizeVersionedCoreStructureDefinitionUrl(url, family);
  if (url.includes('|') && (!version || !urlMatchesRequestedFhirVersion(url, family)
    || !profileMatchesCanonical(sanitized, normalizedUrl, family))) return false;

  const urls = new Set([url]);
  const canonical = normalizedUrl.split('|')[0];
  if (version && profileMatchesCanonical(sanitized, canonical, family)) {
    // A caller's alias cannot attest an edition absent from the definition.
    urls.add(`${canonical}|${version}`);
    if (!url.includes('|')) urls.add(canonical);
  }
  for (const cachedUrl of urls) {
    const cacheKey = cacheKeyForProfile(cachedUrl, family);
    cache.set(cacheKey, sanitized);
    externalProfileCacheKeys.add(cacheKey);
    availableProfiles.add(cachedUrl);
    profileLoadPromises.delete(cacheKey);
  }
  return true;
}

/**
 * Drop every externally registered profile, leaving bundled and downloaded
 * content untouched. A host that feeds profiles in per unit of work — a
 * conformance case, a request scoped to one IG — needs each unit to see only
 * what it supplied, otherwise a profile registered earlier stays resolvable and
 * the result depends on execution order.
 */
export function clearExternalProfiles(params: {
  cache: Map<string, StructureDefinition>;
  externalProfileCacheKeys: Set<string>;
  availableProfiles: Set<string>;
  profileLoadPromises: Map<string, Promise<StructureDefinition | null>>;
}): number {
  const { cache, externalProfileCacheKeys, availableProfiles, profileLoadPromises } = params;
  let removed = 0;
  for (const cacheKey of externalProfileCacheKeys) {
    cache.delete(cacheKey);
    profileLoadPromises.delete(cacheKey);
    // The key is `${url}:${family}` — the family never contains a colon.
    availableProfiles.delete(cacheKey.slice(0, cacheKey.lastIndexOf(':')));
    removed += 1;
  }
  externalProfileCacheKeys.clear();
  return removed;
}

export function cacheLoadedIGPackage(params: {
  loaded: LoadedIGPackage;
  cache: Map<string, StructureDefinition>;
  availableProfiles: Set<string>;
  profileLoadPromises: Map<string, Promise<StructureDefinition | null>>;
}): void {
  const {
    loaded,
    cache,
    availableProfiles,
    profileLoadPromises,
  } = params;

  for (const profile of loaded.profiles) {
    const sanitized = sanitizeProfile(profile);
    // What the profile references resolves at the releases this package
    // depends on, as for a profile the loader reads from the store itself.
    if (loaded.version) {
      recordProfilePackageProvenance(sanitized, `${loaded.packageId}#${loaded.version}`, loaded.packageDirectory);
    }
    const family = fhirVersionFamily(sanitized) ?? 'R4';
    const canonicals = [
      sanitized.url,
      ...(sanitized.version ? [`${sanitized.url}|${sanitized.version}`] : []),
    ];
    for (const canonical of canonicals) {
      const cacheKey = cacheKeyForProfile(canonical, family);
      cache.set(cacheKey, sanitized);
      availableProfiles.add(canonical);
      profileLoadPromises.delete(cacheKey);
    }
  }
}

export type { ProfileReferenceSource, ProfileReferencePinScope } from './profile-reference-package-inventory.js';

/**
 * `canonicalUrl` versioned to the release the referencing profile's package
 * closure ships, or unchanged when the profile has no package provenance or
 * no package of its closure ships the canonical.
 */
export async function pinProfileReference(
  canonicalUrl: string,
  source: ProfileReferenceSource | null | undefined,
  scope: ProfileReferencePinScope,
  fhirVersion?: 'R4' | 'R5' | 'R6',
  owner?: ProfileReferenceCaptureOwner,
): Promise<string> {
  const result = await resolveProfileReferenceAuthority(canonicalUrl, source, scope, fhirVersion ?? 'R4', owner);
  if (result.status === 'unavailable') throw new ProfileReferenceUnavailableError(result.receipt);
  return result.status === 'selected' && result.profile.version && !canonicalUrl.includes('|')
    ? `${canonicalUrl}|${result.profile.version}` : canonicalUrl;
}

export function getCachedBaseResourceType(
  cache: ProfileMemoryCache,
  canonicalUrl: string,
): string | null {
  const types = new Set<string>();
  for (const suffix of [':R4', ':R5', ':R6', '']) {
    const profile = cache.get(canonicalUrl + suffix);
    if (profile?.type) types.add(profile.type);
  }
  for (const profile of cache.versionedProfiles(canonicalUrl)) if (profile.type) types.add(profile.type);
  return types.size === 1 ? [...types][0] : null;
}

export { normalizeKnownStructureDefinitionCanonicalUrl } from './structure-definition-types.js';

export type { Binding, Constraint, ElementDefinition, ElementType, StructureDefinition } from './structure-definition-types.js';

export class StructureDefinitionLoader {
  private readonly runtime: StructureDefinitionLoaderRuntime;
  private readonly versionAliases: ProfileVersionAliases;
  private profileSourceContext?: ProfileSourceContext;
  private profileResolutionSettings?: ValidationSettings;

  constructor(
    cachePath: string,
    bundledPath?: string | null,
    options?: StructureDefinitionLoaderOptions,
  ) {
    this.runtime = new StructureDefinitionLoaderRuntime(cachePath, bundledPath, options);
    this.versionAliases = new ProfileVersionAliases(options?.profileVersionAliases, options?.packageVersionPins);
  }

  async waitForInitialization(): Promise<void> {
    await this.runtime.waitForInitialization();
  }

  /** Package store directories this loader resolves profiles from. */
  getPackageSources(): string[] {
    return [...this.runtime.packageSources];
  }

  /** Pin unversioned canonical URLs before cache lookup. */
  setPinnedCanonicals(pinned: Map<string, string>): void {
    this.runtime.policy.setPinnedCanonicals(pinned);
  }

  getPinnedCanonicalCount(): number {
    return this.runtime.policy.getPinnedCanonicalCount();
  }

  getPinnedCanonicalFingerprint(): PinnedCanonicalFingerprint {
    return this.runtime.policy.getPinnedCanonicalFingerprint();
  }

  /** Load multiple definitions while retaining tenant-scoped resolution. */
  async loadProfilesBatch(urls: string[], fhirVersion: 'R4' | 'R5' | 'R6' = 'R4'): Promise<Map<string, StructureDefinition>> {
    const activeContext = this.runtime.policy.resolveScopedContext(this.profileSourceContext);
    const forceScoped = this.versionAliases.enabled || Boolean(activeContext?.terminologySnapshotSha256);
    const scopedUrls = forceScoped ? urls
      : urls.filter(url => isTenantScopedProfileRequest(url, activeContext) || selectedProfileIdentity(url, fhirVersion));
    const unscopedUrls = forceScoped ? [] : urls.filter(url => !scopedUrls.includes(url));
    const results = unscopedUrls.length > 0
      ? await loadProfilesBatchWithCache({
          urls: unscopedUrls, fhirVersion, cache: this.runtime.cache,
          resolvePinnedCanonical: url => this.runtime.policy.resolvePinnedCanonical(url),
          loadProfile: (url, version) => this.loadProfile(url, version),
        })
      : new Map<string, StructureDefinition>();
    await Promise.all(scopedUrls.map(async url => {
      const profile = await this.loadProfile(url, fhirVersion);
      if (profile) results.set(url, profile);
    }));
    if (unscopedUrls.length > 0) this.runtime.pruneProfileCache();
    return results;
  }

  /**
   * Bind subsequent profile loads to the current validation request. Scoped
   * validator instances make this stable for the duration of a tenant run.
   */
  setProfileResolutionContext(context?: ProfileSourceContext, settings?: ValidationSettings): void {
    // Request-scoped validations bind context/settings via AsyncLocalStorage;
    // avoid mutating shared instance state or invalidating concurrent requests.
    if (this.runtime.policy.hasScopedOverlay()) return;
    const effectiveContext = context && { ...context,
      terminologySnapshotSha256: settings?.terminologyResolution?.snapshot?.sha256 ?? context.terminologySnapshotSha256 };
    const unchanged = isDeepStrictEqual(this.profileSourceContext, effectiveContext)
      && isDeepStrictEqual(profileResolutionSettingsProjection(this.profileResolutionSettings), profileResolutionSettingsProjection(settings));
    if (unchanged) {
      if (!isDeepStrictEqual(this.profileResolutionSettings, settings)) this.profileResolutionSettings = settings && structuredClone(settings);
      return;
    }
    this.profileSourceContext = effectiveContext && structuredClone(effectiveContext);
    this.profileResolutionSettings = settings && structuredClone(settings);
    this.runtime.policy.invalidate(false);
  }

  getProfileResolutionContext(): ProfileSourceContext | undefined {
    const active = this.runtime.policy.resolveScopedContext(this.profileSourceContext);
    return active ? { ...active } : undefined;
  }

  withRequestPolicyScope<T>(
    overlay: import('./sd-loader-policy-state.js').LoaderRequestPolicyOverlay,
    run: () => T,
  ): T {
    return this.runtime.policy.runWithOverlay(overlay, run);
  }

  getDependencyCaptureScope(): object {
    return this.runtime.getDependencyCaptureScope();
  }

  private usesTenantExactHost(url: string): boolean {
    return isTenantScopedProfileRequest(url, this.runtime.policy.resolveScopedContext(this.profileSourceContext))
      && !(this.runtime.allowScopedProfileVersionAliases && this.versionAliases.enabled);
  }

  /** The current effective request, before any profile source or cache lookup. */
  resolveProfileUrl(url: string, fhirVersion: 'R4' | 'R5' | 'R6'): string | null {
    if (selectedProfileIdentity(url, fhirVersion)) return url;
    const effective = this.usesTenantExactHost(url) ? url
      : this.versionAliases.resolve(url, fhirVersion, this.runtime.policy.packagePins);
    return resolveProfileRequest(effective, fhirVersion, canonical => this.runtime.policy.resolvePinnedCanonical(canonical));
  }

  matchesProfileRequest(profile: StructureDefinition, url: string, family: 'R4' | 'R5' | 'R6'): boolean {
    const effective = this.resolveProfileUrl(url, family);
    return effective !== null && (resolvedProfileMatchesRequest(profile, url, family, effective)
      || (!this.usesTenantExactHost(url)
        && this.versionAliases.accepts(profile, url, family, this.runtime.policy.packagePins)));
  }

  loadProfile(
    url: string,
    fhirVersion: 'R4' | 'R5' | 'R6' = 'R4'
  ): Promise<StructureDefinition | null> {
    const pins = this.runtime.policy.getPackageVersionPins();
    const usesExactHost = this.usesTenantExactHost(url);
    const alias = !usesExactHost && this.versionAliases.binding(url, fhirVersion, pins);
    const bypassScopedLookup = this.runtime.allowScopedProfileVersionAliases && this.versionAliases.enabled;
    const effective = this.resolveProfileUrl(url, fhirVersion);
    if (!effective) return Promise.resolve(null);
    const selected = selectedProfileLookup(effective, fhirVersion);
    const captureScope = this.getDependencyCaptureScope();
    const context = this.runtime.policy.resolveScopedContext(this.profileSourceContext);
    const settings = this.runtime.policy.resolveScopedSettings(this.profileResolutionSettings);
    // Recursive conformance retains an already selected package edition rather than selecting globally again.
    const snapshotRequest = selected?.profile.version ? `${selected.profile.url}|${selected.profile.version}` : url;
    const load = (selectedRequest: string) => captureValidationDependency('profile', 'load-profile',
      [url, selectedRequest, fhirVersion, context, settings, selected?.key], () => selected ? Promise.resolve(selected.profile) : this.runtime.loadProfile(
      selectedRequest === snapshotRequest ? effective : selectedRequest,
      fhirVersion,
      context,
      settings,
      bypassScopedLookup ? { bypassScopedLookup: true } : undefined,
    ), captureScope, () => this.getDependencyCaptureScope());
    const lookup = selected ? load(snapshotRequest).then(profile => checkSnapshotProfile(snapshotRequest, profile, context))
      : withSnapshotProfileLookup(snapshotRequest, context, undefined, load);
    return lookup.then(profile => !alias ? profile
      : profile && this.versionAliases.accepts(profile, url, fhirVersion, pins) ? profile : null);
  }

  /** Pin before URL-keyed caches; tenant host definitions retain their own resolution authority. */
  pinProfileReference(
    url: string,
    source: ProfileReferenceSource | null | undefined,
    fhirVersion: 'R4' | 'R5' | 'R6' = 'R4',
  ): Promise<string> {
    if (isTenantScopedProfileRequest(url, this.runtime.policy.resolveScopedContext(this.profileSourceContext))) return Promise.resolve(url);
    const alias = this.versionAliases.binding(url, fhirVersion, this.runtime.policy.packagePins);
    if (alias) return this.loadReferencedProfile(url, source, fhirVersion).then(profile => profile ? alias.resolved : url);
    return pinProfileReference(url, source, {
      storeDirs: this.runtime.packageSources,
      packageVersionPins: this.runtime.getProfileDependencyPins(),
      dependencyAliases: this.runtime.profileDependencyAliases,
    }, fhirVersion, { reuseScope: this.getDependencyCaptureScope(), currentScope: () => this.getDependencyCaptureScope() });
  }

  /** Unavailable package-authoritative references cannot borrow a global definition. */
  async loadReferencedProfile(
    url: string,
    source: ProfileReferenceSource | null | undefined,
    fhirVersion: 'R4' | 'R5' | 'R6' = 'R4',
  ): Promise<StructureDefinition | null> {
    return loadPackageReferencedProfile(this.runtime, this.versionAliases, url, source, fhirVersion,
      this.runtime.policy.resolveScopedContext(this.profileSourceContext),
      this.runtime.policy.resolveScopedSettings(this.profileResolutionSettings));
  }

  /**
   * The canonical `loadReferencedProfile` would load, for a caller that hands
   * the reference on rather than the profile: the dependency-pinned release
   * when it loads, the unversioned canonical otherwise.
   */
  async referencedProfileUrl(
    url: string,
    source: ProfileReferenceSource | null | undefined,
    fhirVersion: 'R4' | 'R5' | 'R6' = 'R4',
  ): Promise<string> {
    const profile = await this.loadReferencedProfile(url, source, fhirVersion);
    return profile?.version && (!url.includes('|') || this.versionAliases.binding(url, fhirVersion, this.runtime.policy.packagePins))
      ? `${profile.url}|${profile.version}` : url;
  }

  async hasBaseProfiles(): Promise<boolean> {
    return this.runtime.hasBaseProfiles();
  }

  isLazyPackageLookupEnabled(): boolean {
    return this.runtime.isLazyPackageLookupEnabled();
  }

  /**
   * Synchronously resolve a profile canonical URL to its base FHIR resource type
   * (e.g. "http://fhir.de/StructureDefinition/ISiKPatient" → "Patient").
   * Returns null if the profile is not in the in-memory cache.
   */
  getBaseResourceType(canonicalUrl: string): string | null {
    for (const family of ['R4', 'R5', 'R6'] as const) {
      const selected = selectedProfileIdentity(canonicalUrl, family);
      if (selected?.type) return selected.type;
    }
    return getCachedBaseResourceType(this.runtime.cache, canonicalUrl);
  }

  isProfileAvailable(url: string): boolean {
    return this.runtime.availableProfiles.has(url) || this.runtime.cache.has(url);
  }

  getAvailableProfiles(): string[] {
    return Array.from(this.runtime.availableProfiles);
  }

  async loadIGPackage(packageId: string, version?: string): Promise<void> {
    await this.waitForInitialization();
    const loaded = await loadIGPackageIntoAvailableProfiles(
      this.runtime.cachePath,
      this.runtime.availableProfiles,
      packageId,
      version,
    );
    if (!loaded) return;
    if (loaded.version) {
      this.setPackageVersionPins({
        ...this.runtime.policy.packagePins,
        [loaded.packageId]: loaded.version,
      });
    }
    cacheLoadedIGPackage({
      loaded,
      cache: this.runtime.cache,
      availableProfiles: this.runtime.availableProfiles,
      profileLoadPromises: this.runtime.profileLoadPromises,
    });
    this.runtime.pruneProfileCache();
  }

  setAutoDownload(enabled: boolean): void {
    this.runtime.policy.setAutoDownload(enabled);
  }

  /**
   * Update which remote sources are allowed for profile resolution.
   */
  setProfileSourcesConfig(config: ProfileSourcesConfig): void {
    this.runtime.policy.setProfileSourcesConfig(config);
  }

  getProfileSourcesConfig(): ProfileSourcesConfig {
    return this.runtime.policy.getProfileSourcesConfig();
  }

  isAutoDownloadEnabled(): boolean {
    return this.runtime.policy.autoDownloadEnabled;
  }

  setAllowedPackages(packages: string[]): void {
    this.runtime.policy.setAllowedPackages(packages);
  }

  getAllowedPackages(): string[] {
    return this.runtime.policy.getAllowedPackages();
  }

  /** Pin package versions used by auto-download. */
  setPackageVersionPins(pins: Record<string, string>): void { this.runtime.policy.setPackageVersionPins(pins); }
  getPackageVersionPins(): Record<string, string> { return this.runtime.policy.getPackageVersionPins(); }
  setSelectedCorePackage(packageId: string | undefined): void { this.runtime.policy.setSelectedCorePackage(packageId); }
  getSelectedCorePackage(): string | undefined { return this.runtime.policy.selectedCorePackage; }

  cacheProfile(url: string, profile: StructureDefinition, fhirVersion?: 'R4' | 'R5' | 'R6'): void {
    const stored = storeExternalProfile({
      url, profile, fhirVersion,
      cache: this.runtime.cache,
      externalProfileCacheKeys: this.runtime.externalProfileCacheKeys,
      availableProfiles: this.runtime.availableProfiles,
      profileLoadPromises: this.runtime.profileLoadPromises,
    });
    if (stored) this.runtime.policy.invalidate(false);
  }

  registerExternalProfile(
    sd: StructureDefinition,
    fhirVersion?: 'R4' | 'R5' | 'R6'
  ): boolean {
    const stored = storeExternalProfile({
      url: sd?.url, profile: sd, fhirVersion,
      cache: this.runtime.cache,
      externalProfileCacheKeys: this.runtime.externalProfileCacheKeys,
      availableProfiles: this.runtime.availableProfiles,
      profileLoadPromises: this.runtime.profileLoadPromises,
    });
    if (stored) this.runtime.policy.invalidate(false);
    return stored;
  }

  /** Drop externally registered profiles only. Returns how many were removed. */
  clearExternalProfiles(): number {
    const removed = clearExternalProfiles({
      cache: this.runtime.cache,
      externalProfileCacheKeys: this.runtime.externalProfileCacheKeys,
      availableProfiles: this.runtime.availableProfiles,
      profileLoadPromises: this.runtime.profileLoadPromises,
    });
    if (removed) this.runtime.policy.invalidate(false);
    return removed;
  }

  clearCache(): void {
    this.runtime.clearCache();
  }
}
