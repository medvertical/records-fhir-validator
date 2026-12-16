/**
 * Profile-load pipeline for StructureDefinitionLoader.
 *
 * The full loadProfile() flow — pinned-canonical resolution, negative caches,
 * in-memory + DB cache checks, and the known-source fallback (local package
 * filesystem then auto-download). Extracted from structure-definition-loader.ts;
 * the loader passes its mutable caches/maps by reference so updates propagate
 * back, plus a resolvePinnedCanonical callback for its private pin map.
 */

import type { PackageDownloader } from '../package/package-downloader.js';
import type { PackageRegistryClient } from '../package/package-registry-client.js';
import { logger } from '../logger.js';
import type { StructureDefinition } from './structure-definition-types.js';
import type { ProfileSourcesConfig, EngineValidationSettings as ValidationSettings } from '@records-fhir/validation-types';
import type { ProfileSourceContext } from '../persistence/index.js';
import { loadFromLocalCache, needsPreparationBasisRefresh } from './sd-loader-filesystem.js';
import { isPackageCatalogPreparationActive } from './package-catalog-preparation.js';
import { loadExampleFolderProfile } from './sd-loader-example-profiles.js';
import { checkDatabaseCache } from './sd-loader-db-cache.js';
import { attemptAutoDownload, isPublicProfile, type AutoDownloadState } from './sd-loader-auto-download.js';
import {
  cacheKeyForProfile,
  normalizeVersionedCoreStructureDefinitionUrl,
  resolveProfileRequest,
  urlMatchesRequestedFhirVersion,
} from './sd-loader-version-utils.js';
import { sanitizeProfile } from './sd-loader-profile-sanitizer.js';
import { FHIR_TYPE_TABLE_R4, FHIR_TYPE_TABLE_R5, FHIR_TYPE_TABLE_R6 } from '../input/fhir-type-table.generated.js';
import { validationFailureMetadata } from '../utils/validation-execution-failure.js';
import type { PackageProfileIndexCache } from './sd-loader-package-profile-index.js';
import type { BoundedLruCache } from '../cache/bounded-lru-cache.js';
import { clearMissingProfile, isRecentlyMissingProfile, recordMissingProfile } from './sd-loader-missing-cache.js';
import { profileCanonicalMetadata } from '../utils/sensitive-logging-metadata.js';
import { ProfileReferenceUnavailableError } from './profile-reference-authority.js';
import {
  isTenantScopedProfileRequest,
  resolvedProfileMatchesRequest,
  resolveTenantProfileFromSource,
} from './tenant-profile-source-resolution.js';

export interface LoadProfileContext {
  availableProfiles: Set<string>;
  lazyPackageLookup?: boolean;
  packageSources: string[];
  cache: Map<string, StructureDefinition>;
  profileLoadPromises: Map<string, Promise<StructureDefinition | null>>;
  autoDownload: boolean;
  registryClient: PackageRegistryClient;
  packageDownloader: PackageDownloader;
  allowedPackages: string[];
  packageVersionPins: Record<string, string>;
  selectedCorePackageId?: string;
  profileSourcesConfig: ProfileSourcesConfig;
  profileSourceContext?: ProfileSourceContext;
  profileResolutionSettings?: ValidationSettings;
  resolvePinnedCanonical(url: string): string;
  canCache?(): boolean;
  /** Unscoped references must read the host basis instead of borrowing a prior host result. */
  refreshHostProfile?: boolean;
  /** Legacy top-level loads keep null on failure; referenced definitions retain incomplete authority. */
  retainUnavailableFailures?: boolean;
  /** Tenant-owned module/pack runtimes with pinned package aliases resolve directly from their pinned package store. */
  bypassScopedLookup?: boolean;
  externalProfileCacheKeys?: ReadonlySet<string>;
  autoDownloadState: AutoDownloadState;
  missingProfileCache?: BoundedLruCache<string, number>;
  packageProfileIndexCache?: PackageProfileIndexCache;
}

const coreTypes = { R4: FHIR_TYPE_TABLE_R4, R5: FHIR_TYPE_TABLE_R5, R6: FHIR_TYPE_TABLE_R6 };

/**
 * Load a StructureDefinition by URL.
 */
export async function loadProfile(
  ctx: LoadProfileContext,
  url: string,
  fhirVersion: 'R4' | 'R5' | 'R6' = 'R4',
): Promise<StructureDefinition | null> {
  try {
    // Canonical pinning: if the URL is unversioned and we have a pinned
    // resolution, redirect to the versioned form. This makes runtime
    // resolution deterministic regardless of which packages are loaded.
    if (!urlMatchesRequestedFhirVersion(url, fhirVersion)) {
      logger.debug('[SDLoader] Skipping FHIR-version-incompatible profile', { ...profileCanonicalMetadata(url), fhirVersion });
      return null;
    }

    const lookupUrl = normalizeVersionedCoreStructureDefinitionUrl(url, fhirVersion);
    const resolvedUrl = resolveProfileRequest(url, fhirVersion, ctx.resolvePinnedCanonical.bind(ctx));
    if (!resolvedUrl) return null;
    const matchesRequest = (profile: StructureDefinition) =>
      resolvedProfileMatchesRequest(profile, url, fhirVersion, resolvedUrl);

    // Use version-specific cache key to avoid R4/R5 confusion
    const cacheKey = cacheKeyForProfile(resolvedUrl, fhirVersion);

    if (isRecentlyMissingProfile(ctx, cacheKey)) {
      logger.debug('[SDLoader] Skipping recently missing profile', profileCanonicalMetadata(url));
      return null;
    }

    // For a tenant-scoped validation, non-core profiles must be resolved by
    // the embedder before any shared memory/DB/filesystem cache is consulted.
    // A null result intentionally stops here: globally installed but inactive
    // packages are not valid inputs for this organization.
    const scopedProfile = await resolveScopedProfile(ctx, resolvedUrl, fhirVersion);
    if (scopedProfile !== undefined) {
      if (!scopedProfile || !matchesRequest(scopedProfile)) { recordMissingProfile(ctx, cacheKey); return null; }
      return cacheLoadedProfile(ctx, cacheKey, resolvedUrl, scopedProfile);
    }

    // A release pin owns core definitions. During prepared validation runs,
    // cache under a pin-scoped key so repeated core lookups hit memory cache
    // without colliding with mutable host entries; outside prepared runs,
    // VerifiedLocalProfileCache serves hits while still detecting disk edits.
    const corePackage = ctx.selectedCorePackageId ?? `hl7.fhir.${fhirVersion.toLowerCase()}.core`;
    const corePinVersion = ctx.packageVersionPins[corePackage];
    const hasExplicitExternal = ctx.externalProfileCacheKeys?.has(cacheKey) === true;
    if (corePinVersion && !hasExplicitExternal && lookupUrl.startsWith('http://hl7.org/fhir/StructureDefinition/')) {
      const corePinCacheKey = `${cacheKey}:core-pin:${corePackage}#${corePinVersion}`;
      const usePinnedMemCache = policyAllowsCaching(ctx) && isPackageCatalogPreparationActive();
      const cachedPinned = usePinnedMemCache ? ctx.cache.get(corePinCacheKey) : undefined;
      if (cachedPinned && matchesRequest(cachedPinned)
        && (!ctx.refreshHostProfile || ctx.externalProfileCacheKeys?.has(corePinCacheKey))) {
        return await refreshCachedProfileIfNeeded(ctx, cachedPinned, corePinCacheKey, resolvedUrl, fhirVersion, matchesRequest);
      }
      if (cachedPinned && usePinnedMemCache) ctx.cache.delete(corePinCacheKey);
      const fixed = await loadFromLocalCache(resolvedUrl, ctx.packageSources, fhirVersion,
        ctx.packageVersionPins, ctx.packageProfileIndexCache, ctx.selectedCorePackageId);
      if (fixed && matchesRequest(fixed)) {
        const sanitized = sanitizeProfile(fixed);
        if (usePinnedMemCache) ctx.cache.set(corePinCacheKey, sanitized);
        return sanitized;
      }
      const type = lookupUrl.split('/').at(-1)?.split('|')[0] ?? '';
      if (ctx.profileSourceContext?.terminologySnapshotSha256 && Object.hasOwn(coreTypes[fhirVersion], type)) return null;
    }

    // Check in-memory cache first (version-specific)
    const cached = policyAllowsCaching(ctx) ? ctx.cache.get(cacheKey) : undefined;
    if (cached && matchesRequest(cached) && (!ctx.refreshHostProfile || ctx.externalProfileCacheKeys?.has(cacheKey))) {
      return await refreshCachedProfileIfNeeded(ctx, cached, cacheKey, resolvedUrl, fhirVersion, matchesRequest);
    }
    if (cached && policyAllowsCaching(ctx)) ctx.cache.delete(cacheKey);

    // Check database cache (from ProfileResolver downloads); when a pinned module
    // or pack runtime bypasses scoped lookup, local package sources run first so
    // package provenance stays attached, falling back to ProfileSource if absent on disk.
    if (!ctx.bypassScopedLookup) {
      const dbCachedProfile = await checkDatabaseCache(resolvedUrl, fhirVersion, ctx.profileSourceContext);
      if (dbCachedProfile && matchesRequest(dbCachedProfile)) {
        const sanitized = sanitizeProfile(dbCachedProfile);
        if (policyAllowsCaching(ctx)) {
          ctx.cache.set(cacheKey, sanitized);
          ctx.availableProfiles.add(resolvedUrl);
          if (lookupUrl !== resolvedUrl) ctx.availableProfiles.add(lookupUrl);
        }
        return sanitized;
      }
    }

    const knownLocalProfile = [url, lookupUrl, resolvedUrl].some(canonical => ctx.availableProfiles.has(canonical));
    const publicProfile = isPublicProfile(lookupUrl);
    if (!publicProfile && !knownLocalProfile && !ctx.lazyPackageLookup) {
      return loadBypassDatabaseFallback(ctx, resolvedUrl, cacheKey, fhirVersion, matchesRequest);
    }

    // A legacy load may resolve failure as null; it cannot own a reference's completeness receipt.
    const pendingKey = ctx.retainUnavailableFailures ? `${cacheKey}:reference-authority` : cacheKey;
    const existingLoad = policyAllowsCaching(ctx) ? ctx.profileLoadPromises.get(pendingKey) : undefined;
    if (existingLoad) {
      const loaded = await existingLoad;
      return loaded && matchesRequest(loaded) ? loaded : null;
    }

    const loadPromise = loadProfileFromKnownSources(ctx, url, resolvedUrl, cacheKey, fhirVersion, { knownLocalProfile, publicProfile }).finally(() => {
      if (ctx.profileLoadPromises.get(pendingKey) === loadPromise) {
        ctx.profileLoadPromises.delete(pendingKey);
      }
    });

    if (policyAllowsCaching(ctx)) ctx.profileLoadPromises.set(pendingKey, loadPromise);
    const loaded = await loadPromise;
    if (loaded && matchesRequest(loaded)) { clearMissingProfile(ctx, cacheKey); return loaded; }
    return loadBypassDatabaseFallback(ctx, resolvedUrl, cacheKey, fhirVersion, matchesRequest);

  } catch (error: unknown) {
    if (ctx.retainUnavailableFailures && error instanceof ProfileReferenceUnavailableError) throw error;
    logger.error('[SDLoader] Profile load failed', validationFailureMetadata(error));
    return null;
  }
}

/** undefined = normal unscoped pipeline; null = scoped lookup was authoritative but missed. */
async function resolveScopedProfile(
  ctx: LoadProfileContext,
  url: string,
  fhirVersion: 'R4' | 'R5' | 'R6',
): Promise<StructureDefinition | null | undefined> {
  if (ctx.bypassScopedLookup) {
    return undefined;
  }
  const context = ctx.profileSourceContext;
  if (!isTenantScopedProfileRequest(url, context)) {
    return undefined;
  }

  const profile = await resolveTenantProfileFromSource(
    url,
    fhirVersion,
    context,
    ctx.profileResolutionSettings,
  );
  if (!profile) return null;
  return resolvedProfileMatchesRequest(profile, url, fhirVersion) ? profile : null;
}

function hasExplicitCanonicalVersion(url: string): boolean {
  const separatorIndex = url.indexOf('|');
  return separatorIndex > 0 && separatorIndex < url.length - 1;
}

async function loadProfileFromKnownSources(
  ctx: LoadProfileContext,
  url: string,
  resolvedUrl: string,
  cacheKey: string,
  fhirVersion: 'R4' | 'R5' | 'R6',
  { knownLocalProfile, publicProfile }: { knownLocalProfile: boolean; publicProfile: boolean },
): Promise<StructureDefinition | null> {
  // A cold module has no inventory entries until it looks up a canonical.
  if (ctx.lazyPackageLookup || knownLocalProfile || hasExplicitCanonicalVersion(resolvedUrl)) {
    logger.debug('[SDLoader] Loading profile from filesystem', profileCanonicalMetadata(url));
    const sd = await loadFromLocalCache(
      resolvedUrl,
      ctx.packageSources,
      fhirVersion,
      ctx.packageVersionPins,
      ctx.packageProfileIndexCache,
      ctx.selectedCorePackageId,
    );

    if (sd && resolvedProfileMatchesRequest(sd, url, fhirVersion, resolvedUrl)) {
      const sanitized = sanitizeProfile(sd);
      if (policyAllowsCaching(ctx)) ctx.cache.set(cacheKey, sanitized);
      return sanitized;
    }

    if (knownLocalProfile) logger.warn('[SDLoader] Available profile failed to load', profileCanonicalMetadata(url));
  }

  const exampleProfile = await loadExampleFolderProfile(resolvedUrl, ctx.packageSources, fhirVersion);
  if (exampleProfile && resolvedProfileMatchesRequest(exampleProfile, url, fhirVersion, resolvedUrl)) {
    const sanitized = sanitizeProfile(exampleProfile);
    if (policyAllowsCaching(ctx)) ctx.cache.set(cacheKey, sanitized);
    return sanitized;
  }

  if (publicProfile && ctx.autoDownload) {
    const downloadedProfile = await attemptAutoDownload(resolvedUrl, {
      registryClient: ctx.registryClient,
      packageDownloader: ctx.packageDownloader,
      allowedPackages: ctx.allowedPackages,
      packageVersionPins: ctx.packageVersionPins,
      selectedCorePackageId: ctx.selectedCorePackageId,
      packageSources: ctx.packageSources,
      cache: ctx.cache,
      availableProfiles: ctx.availableProfiles,
      profileSourcesConfig: ctx.profileSourcesConfig,
      fhirVersion,
      canCache: ctx.canCache,
      autoDownloadState: ctx.autoDownloadState,
      retainUnavailableFailures: ctx.retainUnavailableFailures,
      packageProfileIndexCache: ctx.packageProfileIndexCache,
    });

    if (downloadedProfile && resolvedProfileMatchesRequest(downloadedProfile, url, fhirVersion, resolvedUrl)) {
      const sanitized = sanitizeProfile(downloadedProfile);
      if (policyAllowsCaching(ctx)) ctx.cache.set(cacheKey, sanitized);
      return sanitized;
    }

    logger.warn('[SDLoader] Profile not found', profileCanonicalMetadata(url));
    logger.debug('[SDLoader] Auto-download was enabled');
    return null;
  }

  logger.warn('[SDLoader] Profile not found', profileCanonicalMetadata(url));
  logger.debug('[SDLoader] Auto-download was disabled');
  return null;
}

function cacheLoadedProfile(ctx: LoadProfileContext, cacheKey: string, resolvedUrl: string, profile: StructureDefinition): StructureDefinition {
  const sanitized = sanitizeProfile(profile);
  clearMissingProfile(ctx, cacheKey);
  if (policyAllowsCaching(ctx)) { ctx.cache.set(cacheKey, sanitized); ctx.availableProfiles.add(resolvedUrl); }
  return sanitized;
}

async function loadBypassDatabaseFallback(
  ctx: LoadProfileContext, resolvedUrl: string, cacheKey: string, fhirVersion: 'R4' | 'R5' | 'R6',
  matchesRequest: (profile: StructureDefinition) => boolean,
): Promise<StructureDefinition | null> {
  if (ctx.bypassScopedLookup) {
    const fallbackProfile = await checkDatabaseCache(resolvedUrl, fhirVersion, ctx.profileSourceContext);
    if (fallbackProfile && matchesRequest(fallbackProfile)) return cacheLoadedProfile(ctx, cacheKey, resolvedUrl, fallbackProfile);
  }
  recordMissingProfile(ctx, cacheKey);
  return null;
}

function policyAllowsCaching(ctx: LoadProfileContext): boolean {
  return ctx.canCache?.() ?? true;
}

async function refreshCachedProfileIfNeeded(
  ctx: LoadProfileContext,
  cached: StructureDefinition,
  cacheKey: string,
  resolvedUrl: string,
  fhirVersion: 'R4' | 'R5' | 'R6',
  matchesRequest: (profile: StructureDefinition) => boolean,
): Promise<StructureDefinition> {
  if (!ctx.externalProfileCacheKeys?.has(cacheKey) && needsPreparationBasisRefresh(cached)) {
    const refreshed = await loadFromLocalCache(
      resolvedUrl,
      ctx.packageSources,
      fhirVersion,
      ctx.packageVersionPins,
      ctx.packageProfileIndexCache,
      ctx.selectedCorePackageId,
    );
    if (refreshed && matchesRequest(refreshed)) {
      const sanitized = sanitizeProfile(refreshed);
      if (policyAllowsCaching(ctx)) ctx.cache.set(cacheKey, sanitized);
      return sanitized;
    }
  }
  logger.debug('[SDLoader] Loading profile from in-memory cache', profileCanonicalMetadata(resolvedUrl));
  return cached;
}
