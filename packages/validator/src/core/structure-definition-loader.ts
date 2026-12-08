/** Loads and caches FHIR StructureDefinitions from bundled, local, and remote sources. */

import { selectedProfileLookup, selectedProfileIdentity } from './profile-reference-authority.js';
import { isDeepStrictEqual } from 'node:util';
import type { StructureDefinition } from './structure-definition-types.js';
import type { ProfileSourcesConfig, EngineValidationSettings as ValidationSettings } from '@records-fhir/validation-types';
import type { ProfileSourceContext } from '../persistence/index.js';
import { captureValidationDependency } from '../validation-dependency-snapshot.js';
import { loadIGPackageIntoAvailableProfiles } from './sd-loader-ig-package.js';
import { cacheLoadedIGPackage } from './sd-loader-ig-package-cache.js';
import { loadProfilesBatchWithCache } from './sd-loader-batch-loader.js';
import { getCachedBaseResourceType } from './sd-loader-base-resource-type.js';
import { clearExternalProfiles, storeExternalProfile } from './sd-loader-external-profile-cache.js';
import type { PinnedCanonicalFingerprint } from './sd-loader-pinned-canonical.js';
import {
  StructureDefinitionLoaderRuntime,
  type StructureDefinitionLoaderOptions,
} from './sd-loader-runtime.js';
import { pinProfileReference, type ProfileReferenceSource } from './profile-reference-pins.js';
import { resolveProfileRequest } from './sd-loader-version-utils.js';
import { isTenantScopedProfileRequest, resolvedProfileMatchesRequest } from './tenant-profile-source-resolution.js';
import { loadPackageReferencedProfile } from './sd-loader-referenced-profile.js';
import { profileResolutionSettingsProjection } from './sd-loader-policy-cache.js';
import { ProfileVersionAliases } from './profile-version-aliases.js';
import { checkSnapshotProfile, withSnapshotProfileLookup } from './snapshot-profile-checks.js';
export { normalizeKnownStructureDefinitionCanonicalUrl } from './sd-loader-version-utils.js';

export type { Binding, Constraint, ElementDefinition, ElementType, StructureDefinition } from './structure-definition-types.js';
export type { ProfileReferenceSource } from './profile-reference-pins.js';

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
    const forceScoped = this.versionAliases.enabled || Boolean(this.profileSourceContext?.terminologySnapshotSha256);
    const scopedUrls = forceScoped ? urls
      : urls.filter(url => isTenantScopedProfileRequest(url, this.profileSourceContext) || selectedProfileIdentity(url, fhirVersion));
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
    return this.profileSourceContext
      ? { ...this.profileSourceContext }
      : undefined;
  }

  /** Private reuse identity; it does not attest package or host content. */
  getDependencyCaptureScope(): object {
    return this.runtime.getDependencyCaptureScope();
  }

  private usesTenantExactHost(url: string): boolean {
    return isTenantScopedProfileRequest(url, this.profileSourceContext)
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
    const context = this.profileSourceContext, settings = this.profileResolutionSettings;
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
    if (isTenantScopedProfileRequest(url, this.profileSourceContext)) return Promise.resolve(url);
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
      this.profileSourceContext, this.profileResolutionSettings);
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

  /**
   * Pin package versions used by auto-download.
   */
  setPackageVersionPins(pins: Record<string, string>): void {
    this.runtime.policy.setPackageVersionPins(pins);
  }

  getPackageVersionPins(): Record<string, string> {
    return this.runtime.policy.getPackageVersionPins();
  }

  setSelectedCorePackage(packageId: string | undefined): void {
    this.runtime.policy.setSelectedCorePackage(packageId);
  }

  getSelectedCorePackage(): string | undefined {
    return this.runtime.policy.selectedCorePackage;
  }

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
