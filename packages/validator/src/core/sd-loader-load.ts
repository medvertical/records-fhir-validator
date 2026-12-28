import { normalizeProfileSourcesConfig, type ProfileSourcesConfig, type EngineValidationSettings as ValidationSettings } from '@records-fhir/validation-types';
import { BoundedLruCache } from '../cache/bounded-lru-cache.js';
import { isPackageCatalogPreparationActive } from './package-catalog-preparation.js';
import { ProfileReferenceUnavailableError } from './profile-reference-package-inventory.js';
import { cacheDownloadedProfile, loadFromLocalCache, needsPreparationBasisRefresh, profileMatchesCanonical, sanitizeProfile, tryPackageRegistrySource, type AutoDownloadSourceContext } from './sd-loader-filesystem.js';
import { selectBetterUnversionedProfile, type IndexedProfile, type PackageProfileIndexCache } from './sd-loader-package-scanner.js';
import { cacheKeyForProfile, matchesRequestedFhirVersion, normalizeVersionedCoreStructureDefinitionUrl, parseProfileCanonical, resolveProfileRequest, urlMatchesRequestedFhirVersion, type FhirVersionFamily, type StructureDefinition } from './structure-definition-types.js';
import { FHIR_TYPE_TABLE_R4, FHIR_TYPE_TABLE_R5, FHIR_TYPE_TABLE_R6 } from '../input/fhir-type-table.generated.js';
import { logger } from '../logger.js';
import { exampleFolderDeclarations, readExampleFolderResource } from '../package/package-artifact-policy.js';
import type { PackageDownloader } from '../package/package-downloader.js';
import type { PackageRegistryClient } from '../package/package-registry-client.js';
import { getProfileSource, getProfileSourceRevision, type ProfileSourceContext } from '../persistence/index.js';
import { profileCanonicalMetadata, validationFailureMetadata } from '../utils/sensitive-logging-metadata.js';

export function isPublicProfileUrl(value: string): boolean {
  const canonical = value.split('|', 1)[0];
  try {
    const parsed = new URL(canonical);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
    return hostname.length > 0 && !isPrivateHostname(hostname);
  } catch {
    return false;
  }
}

function isPrivateHostname(hostname: string): boolean {
  const isIpv6 = hostname.includes(':');
  if (
    hostname === 'localhost'
    || hostname.endsWith('.localhost')
    || hostname.endsWith('.local')
    || hostname.endsWith('.internal')
    || (isIpv6 && (
      hostname === '::'
      || hostname === '::1'
      || hostname.startsWith('fc')
      || hostname.startsWith('fd')
      || /^fe[89ab]/.test(hostname)
    ))
  ) {
    return true;
  }

  const ipv4 = parseIpv4(hostname) ?? parseMappedIpv4(hostname);
  return ipv4 ? isPrivateIpv4(ipv4) : false;
}

function parseIpv4(hostname: string): number[] | null {
  const parts = hostname.split('.');
  if (parts.length !== 4 || parts.some(part => !/^\d{1,3}$/.test(part))) return null;
  const octets = parts.map(Number);
  return octets.every(octet => octet >= 0 && octet <= 255) ? octets : null;
}

function parseMappedIpv4(hostname: string): number[] | null {
  const match = hostname.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
  return match ? parseIpv4(match[1]) : null;
}

function isPrivateIpv4([first, second]: number[]): boolean {
  return first === 0
    || first === 10
    || first === 127
    || (first === 100 && second >= 64 && second <= 127)
    || (first === 169 && second === 254)
    || (first === 172 && second >= 16 && second <= 31)
    || (first === 192 && second === 168)
    || (first === 198 && (second === 18 || second === 19))
    || first >= 224;
}

/** Resolve a profile through the embedder-provided external source. */
export async function tryExternalProfileSource(
  url: string,
  context: AutoDownloadSourceContext,
  requestedFhirVersion: 'R4' | 'R5' | 'R6',
): Promise<StructureDefinition | null> {
  const fetchExternal = getProfileSource().fetchExternalProfile;
  if (!fetchExternal) return null;

  try {
    logger.info('[SDLoader] Trying external-fetch fallback', profileCanonicalMetadata(url));
    const profile = await settleWithin(fetchExternal(url), 20_000);
    if (!profile) return null;
    if (
      !profileMatchesCanonical(profile, url, requestedFhirVersion)
      || !matchesRequestedFhirVersion(profile, requestedFhirVersion)
    ) {
      logger.warn('[SDLoader] Ignoring mismatched external profile', profileCanonicalMetadata(url));
      return null;
    }
    logger.info('[SDLoader] Profile fetched via external fallback', profileCanonicalMetadata(url));
    return cacheDownloadedProfile(url, profile, context);
  } catch (error: unknown) {
    logger.debug(
      '[SDLoader] External-fetch fallback unavailable',
      validationFailureMetadata(error),
    );
    throw error;
  }
}

async function settleWithin<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error('External profile lookup timed out')), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export type { AutoDownloadSourceContext } from './sd-loader-filesystem.js';

export interface AutoDownloadAttemptResult {
  profile: StructureDefinition | null;
  cacheableMiss: boolean;
}

/** Try configured remote sources and classify the result for miss caching. */
export async function executeAutoDownload(
  url: string,
  context: AutoDownloadSourceContext,
): Promise<AutoDownloadAttemptResult> {
  const requestedFhirVersion = context.fhirVersion || 'R4';
  if (!urlMatchesRequestedFhirVersion(url, requestedFhirVersion)) {
    logger.info('[SDLoader] Skipping auto-download for FHIR-version-incompatible profile', {
      ...profileCanonicalMetadata(url),
      fhirVersion: requestedFhirVersion,
    });
    return { profile: null, cacheableMiss: true };
  }

  const config = normalizeProfileSourcesConfig(context.profileSourcesConfig);
  logger.info('[SDLoader] Profile not found locally, trying remote sources', profileCanonicalMetadata(url));
  logger.debug(`[SDLoader] Enabled sources: Simplifier=${config.simplifier}, Registry=${config.packageRegistry}`);

  try {
    if (config.simplifier) {
      const externalProfile = await tryExternalProfileSource(url, context, requestedFhirVersion);
      if (externalProfile) return { profile: externalProfile, cacheableMiss: false };
    }
    if (config.packageRegistry) {
      const packageProfile = await tryPackageRegistrySource(url, context, requestedFhirVersion);
      if (packageProfile) return { profile: packageProfile, cacheableMiss: false };
    }
    return { profile: null, cacheableMiss: true };
  } catch (error: unknown) {
    logger.warn(
      '[SDLoader] Auto-download source unavailable',
      validationFailureMetadata(error),
    );
    return { profile: null, cacheableMiss: false };
  }
}

export interface AutoDownloadContext extends AutoDownloadSourceContext {
  /** Mutable deduplication/miss state owned by one StructureDefinitionLoader. */
  autoDownloadState?: AutoDownloadState;
  /** Referenced definitions retain unavailable authority instead of returning an absence. */
  retainUnavailableFailures?: boolean;
}

// ============================================================================
// Request Deduplication and Negative Caching
// ============================================================================

/** Short per-resolution-policy miss cache; request batches still avoid repeated remote calls. */
const NOT_FOUND_CACHE_TTL_MS = 30 * 1000;

export class AutoDownloadState {
  private readonly pendingRequests = new Map<string, Promise<AutoDownloadAttemptResult>>();
  private readonly notFoundCache = new BoundedLruCache<string, number>(2_000);
  private cacheRevision = 0;

  get revision(): number {
    return this.cacheRevision;
  }

  getPending(key: string): Promise<AutoDownloadAttemptResult> | undefined {
    return this.pendingRequests.get(key);
  }

  setPending(key: string, request: Promise<AutoDownloadAttemptResult>): void {
    this.pendingRequests.set(key, request);
  }

  deletePending(key: string, request: Promise<AutoDownloadAttemptResult>): void {
    if (this.pendingRequests.get(key) === request) this.pendingRequests.delete(key);
  }

  getMiss(key: string): number | undefined {
    return this.notFoundCache.get(key);
  }

  setMiss(key: string, timestamp: number): void {
    this.notFoundCache.set(key, timestamp);
  }

  deleteMiss(key: string): void {
    this.notFoundCache.delete(key);
  }

  clearEntry(url: string): void {
    this.cacheRevision += 1;
    for (const key of this.notFoundCache.keys()) {
      if (key.startsWith(`${url}\n`)) this.notFoundCache.delete(key);
    }
    for (const key of this.pendingRequests.keys()) {
      if (key.startsWith(`${url}\n`)) this.pendingRequests.delete(key);
    }
  }

  clear(): void {
    this.cacheRevision += 1;
    this.pendingRequests.clear();
    this.notFoundCache.clear();
  }
}

/**
 * Clear negative cache for a specific URL (for testing or manual refresh)
 */
export function clearNotFoundCacheEntry(url: string, state?: AutoDownloadState): void {
  state?.clearEntry(url);
}

/**
 * Clear all caches (for testing)
 */
export function clearAllCaches(state?: AutoDownloadState): void {
  state?.clear();
}

/**
 * Attempt to auto-download a package for a profile URL
 * Implements request deduplication and negative caching to improve performance
 */
export async function attemptAutoDownload(
  url: string,
  context: AutoDownloadContext
): Promise<StructureDefinition | null> {
  const state = context.autoDownloadState ??= new AutoDownloadState();
  const requestKey = autoDownloadRequestKey(url, context);
  const requestRevision = state.revision;

  // 1. Check negative cache first - skip profiles we already know don't exist
  const notFoundTimestamp = state.getMiss(requestKey);
  if (notFoundTimestamp && Date.now() - notFoundTimestamp < NOT_FOUND_CACHE_TTL_MS) {
    logger.debug('[SDLoader] Skipping cached not-found profile', profileCanonicalMetadata(url));
    return null;
  }

  // 2. Deduplicate in-flight requests - wait for existing request instead of duplicating
  const pending = state.getPending(requestKey);
  if (pending) {
    logger.debug('[SDLoader] Waiting for pending profile request', profileCanonicalMetadata(url));
    return resolvedAutoDownloadProfile(url, await pending, context);
  }

  // 3. Execute actual download
  const promise = executeAutoDownload(url, context);
  state.setPending(requestKey, promise);

  try {
    const result = await promise;

    // 4. Cache negative result to avoid repeated lookups
    if (state.revision === requestRevision) {
      if (result.profile === null && result.cacheableMiss) {
        state.setMiss(requestKey, Date.now());
      } else {
        state.deleteMiss(requestKey);
      }
    }

    return resolvedAutoDownloadProfile(url, result, context);
  } finally {
    state.deletePending(requestKey, promise);
  }
}

function resolvedAutoDownloadProfile(
  url: string, result: AutoDownloadAttemptResult, context: AutoDownloadContext,
): StructureDefinition | null {
  if (context.retainUnavailableFailures && result.profile === null && !result.cacheableMiss) {
    throw new ProfileReferenceUnavailableError({ canonical: url, cause: 'auto-download-source-unavailable' });
  }
  return result.profile;
}

function autoDownloadRequestKey(
  url: string,
  context: AutoDownloadContext,
): string {
  const config = normalizeProfileSourcesConfig(context.profileSourcesConfig);
  const policy = {
    fhirVersion: context.fhirVersion ?? 'R4',
    simplifier: config.simplifier,
    packageRegistry: config.packageRegistry,
    profileSourceRevision: getProfileSourceRevision(),
    allowedPackages: [...context.allowedPackages].sort(),
    packageSources: [...context.packageSources].sort(),
    packageVersionPins: Object.entries(context.packageVersionPins ?? {})
      .sort(([left], [right]) => left.localeCompare(right)),
    selectedCorePackageId: context.selectedCorePackageId,
  };
  return `${url}\n${JSON.stringify(policy)}`;
}

/**
 * Check if a profile URL is public (eligible for auto-download)
 * 
 * Returns true for any https:// URL - these can be fetched via Simplifier or direct HTTP.
 * Returns false for internal/urn:uuid: style URLs.
 */
export function isPublicProfile(url: string): boolean {
  return isPublicProfileUrl(url);
}

/**
 * Look up a profile in the embedder-provided ProfileSource.
 * @param url - Profile canonical URL
 * @param fhirVersion - FHIR version to filter by (prevents R5 defs being returned for R4 validation)
 */
export async function checkDatabaseCache(
  url: string,
  fhirVersion: 'R4' | 'R5' | 'R6' = 'R4',
  context?: ProfileSourceContext,
): Promise<StructureDefinition | null> {
  const source = getProfileSource();
  if (!source.findByUrl) {
    return null;
  }

  logger.debug('[SDLoader] Checking ProfileSource', {
    ...profileCanonicalMetadata(url),
    fhirVersion,
  });
  try {
    const sd = await source.findByUrl(url, fhirVersion, context);
    if (sd) {
      if (!profileMatchesCanonical(sd, url, fhirVersion)) {
        logger.debug('[SDLoader] ProfileSource result has mismatched canonical', profileCanonicalMetadata(url));
        return null;
      }
      logger.debug('[SDLoader] Found in ProfileSource', profileCanonicalMetadata(url));
      return sd;
    }

    logger.debug(`[SDLoader] Not found in ProfileSource`);
    return null;
  } catch (error: unknown) {
    logger.debug(
      '[SDLoader] ProfileSource lookup failed',
      validationFailureMetadata(error),
    );
    // Don't negative-cache errors — might be transient.
    return null;
  }
}

type FhirVersion = 'R4' | 'R5' | 'R6';

export function isTenantScopedProfileRequest(
  profileUrl: string,
  context: ProfileSourceContext | undefined,
): context is ProfileSourceContext & { organizationId: number } {
  return context?.organizationId !== undefined
    && !profileUrl.split('|')[0].startsWith('http://hl7.org/fhir/StructureDefinition/');
}

/** A host result must fulfill both the original request and its effective pin. */
export function resolvedProfileMatchesRequest(
  profile: StructureDefinition,
  originalUrl: string,
  fhirVersion: FhirVersion,
  effectiveUrl: string = originalUrl,
): boolean {
  return profileMatchesCanonical(profile, originalUrl, fhirVersion)
    && profileMatchesCanonical(profile, effectiveUrl, fhirVersion);
}

/**
 * Resolve a canonical-exact tenant profile through the host-provided source.
 * Callers retain their existing FHIR-release and failure-handling policies.
 */
export async function resolveTenantProfileFromSource(
  profileUrl: string,
  fhirVersion: FhirVersion,
  context: ProfileSourceContext,
  settings?: ValidationSettings,
): Promise<StructureDefinition | null> {
  if (!isTenantScopedProfileRequest(profileUrl, context)) return null;

  const source = getProfileSource();
  if (!source.resolveProfile) return null;

  const [canonicalUrl, explicitVersion] = profileUrl.split('|');
  const profile = await source.resolveProfile(
    canonicalUrl,
    explicitVersion || undefined,
    settings,
    { ...context, fhirVersion },
  );
  return profile && resolvedProfileMatchesRequest(profile, profileUrl, fhirVersion)
    ? profile
    : null;
}

export interface MissingProfileCacheContext {
  missingProfileCache?: BoundedLruCache<string, number>;
  profileSourceContext?: ProfileSourceContext;
  autoDownload: boolean;
  bypassScopedLookup?: boolean;
  retainUnavailableFailures?: boolean;
  refreshHostProfile?: boolean;
  canCache?(): boolean;
}

const MISSING_PROFILE_NEGATIVE_CACHE_TTL_MS = 30_000;

function allowsMissingProfileCache(ctx: MissingProfileCacheContext): boolean {
  return Boolean(
    ctx.missingProfileCache
    && (ctx.canCache?.() ?? true)
    && !ctx.refreshHostProfile,
  );
}

function missingProfileCacheKey(ctx: MissingProfileCacheContext, cacheKey: string): string {
  const scope = ctx.profileSourceContext;
  return `${cacheKey}|org:${scope?.organizationId ?? ''}|srv:${scope?.serverId ?? ''}|snap:${scope?.terminologySnapshotSha256 ?? ''}|auto:${ctx.autoDownload ? 1 : 0}|bypass:${ctx.bypassScopedLookup ? 1 : 0}|retain:${ctx.retainUnavailableFailures ? 1 : 0}`;
}

export function isRecentlyMissingProfile(ctx: MissingProfileCacheContext, cacheKey: string): boolean {
  if (!allowsMissingProfileCache(ctx)) return false;
  const key = missingProfileCacheKey(ctx, cacheKey);
  const recordedAt = ctx.missingProfileCache!.get(key);
  if (recordedAt === undefined) return false;
  if (Date.now() - recordedAt <= MISSING_PROFILE_NEGATIVE_CACHE_TTL_MS) return true;
  ctx.missingProfileCache!.delete(key);
  return false;
}

export function recordMissingProfile(ctx: MissingProfileCacheContext, cacheKey: string): void {
  if (!allowsMissingProfileCache(ctx)) return;
  ctx.missingProfileCache!.set(missingProfileCacheKey(ctx, cacheKey), Date.now());
}

export function clearMissingProfile(ctx: MissingProfileCacheContext, cacheKey: string): void {
  ctx.missingProfileCache?.delete(missingProfileCacheKey(ctx, cacheKey));
}

/**
 * A profile an installed package ships only among its examples (CPG's
 * `chf-egfr`, which its example observations declare), for a canonical no
 * package root declares. Candidates must fulfill the requested identity.
 */
export async function loadExampleFolderProfile(
  url: string,
  packageSources: readonly string[],
  fhirVersion: FhirVersionFamily,
): Promise<StructureDefinition | null> {
  const request = parseProfileCanonical(url);
  if (!request) return null;
  const targetUrl = request.canonical;
  let best: IndexedProfile | null = null;
  for (const declaration of await exampleFolderDeclarations(packageSources, 'StructureDefinition', targetUrl)) {
    const sd = await readExampleFolderResource<StructureDefinition>(declaration.file);
    if (!sd || !profileMatchesCanonical(sd, url, fhirVersion)) continue;
    best = selectBetterUnversionedProfile(best, { sd, sourceName: declaration.file });
  }
  return best?.sd ?? null;
}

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
      const extensionsPackage = `hl7.fhir.uv.extensions.${fhirVersion.toLowerCase()}`;
      const extensionsPinVersion = ctx.packageVersionPins[extensionsPackage];
      const corePinCacheKey = extensionsPinVersion
        ? `${cacheKey}:core-pin:${corePackage}#${corePinVersion}:${extensionsPackage}#${extensionsPinVersion}`
        : `${cacheKey}:core-pin:${corePackage}#${corePinVersion}`;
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
