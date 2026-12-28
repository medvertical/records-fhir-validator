import { stableStringify, type ValidationIssue, type EngineValidationSettings as ValidationSettings } from '@records-fhir/validation-types';
import { createHash } from 'node:crypto';
import type { ProfileCache } from '../cache/profile-cache.js';
import { inferCodeBasedProfiles } from './code-inferred-profiles.js';
import { getFhirPathModel } from './fhirpath-context.js';
import { transformedPreparedProfileDefinition } from './prepared-profile-definitions.js';
import { suggestProfilesForUnresolvedCanonical } from './profile-conformance-reuse.js';
import { profileDefinitionSourceKey, ProfileReferenceUnavailableError, profileResolutionOwnerKey, selectedProfileIdentity } from './profile-reference-package-inventory.js';
import { profileMatchesCanonical, sameProfileDefinition } from './sd-loader-filesystem.js';
import { isTenantScopedProfileRequest, resolvedProfileMatchesRequest, resolveTenantProfileFromSource } from './sd-loader-load.js';
import { withSnapshotProfileLookup } from './snapshot-element-merger.js';
import type { SnapshotGenerator } from './snapshot-generator.js';
import type { StructureDefinitionLoader } from './structure-definition-loader.js';
import { matchesRequestedFhirVersion, parseProfileCanonical, type ElementDefinition, type StructureDefinition } from './structure-definition-types.js';
import { createValidationErrorIssue, createValidationWarningIssue, getDeclaredProfiles, getPrimaryDeclaredProfile } from './validation-utils.js';
import { createProfileUnreadable } from '../issues/issue-factory.js';
import { logger } from '../logger.js';
import { copyProfilePackageProvenance, lookupProfilePackageProvenance } from '../package/canonical-pin-context.js';
import { getProfileSource, type ProfileSourceContext } from '../persistence/index.js';
import { withProfileSourceSnapshot } from '../persistence/profile-source.js';
import { KNOWN_FHIR_RESOURCE_TYPES } from '../reference/reference-resource-types.js';
import { profileCanonicalMetadata, validationFailureMetadata } from '../utils/sensitive-logging-metadata.js';
import { captureValidationDependency, isFullValidationDependencySnapshotActive } from '../validation-dependency-snapshot.js';

export function getStructureDefinitionResourceType(
  structureDef: StructureDefinition | null | undefined,
): string | undefined {
  if (!structureDef) return undefined;

  if (typeof structureDef.type === 'string' && structureDef.type.length > 0) {
    return structureDef.type;
  }

  const rootPath = structureDef.snapshot?.element?.[0]?.path ??
    structureDef.differential?.element?.[0]?.path;
  if (typeof rootPath === 'string' && rootPath.length > 0) {
    return rootPath.split('.')[0];
  }

  return undefined;
}

export function getIncompatibleProfileResourceType(
  structureDef: StructureDefinition | null | undefined,
  resourceType: string,
  fhirVersion: 'R4' | 'R5' | 'R6',
): string | undefined {
  const profileResourceType = getStructureDefinitionResourceType(structureDef);
  if (!profileResourceType) return undefined;
  if (profileResourceType === 'Resource' || profileResourceType === 'DomainResource') {
    if (!structureDef) return undefined;
    const definition = structureDef.type === profileResourceType
      ? structureDef : { ...structureDef, type: profileResourceType };
    return profileResourceTypeApplicability(definition, resourceType, fhirVersion) === false
      ? profileResourceType : undefined;
  }
  return profileResourceType === resourceType ? undefined : profileResourceType;
}

export function isUsableResourceBaseProfile(
  structureDef: StructureDefinition | null | undefined,
  resourceType: string,
  fhirVersion: 'R4' | 'R5' | 'R6',
): structureDef is StructureDefinition {
  return structureDef?.kind === 'resource' && structureDef.abstract === false
    && structureDef.url === `http://hl7.org/fhir/StructureDefinition/${resourceType}`
    && getStructureDefinitionResourceType(structureDef) === resourceType
    && (structureDef.fhirVersion === undefined || typeof structureDef.fhirVersion === 'string')
    && matchesRequestedFhirVersion(structureDef, fhirVersion)
    && Array.isArray(structureDef.snapshot?.element) && structureDef.snapshot.element.length > 0;
}

export function createProfileResourceTypeMismatchIssue(
  profileUrl: string,
  resourceType: string,
  profileResourceType: string,
  validatedAgainstBase = true,
): ValidationIssue {
  return createValidationErrorIssue(
    'structural',
    'structural-resource-type-mismatch',
    (
      `Profile ${profileUrl} is for ${profileResourceType}, but the resource is ${resourceType}; ` +
      (validatedAgainstBase
        ? `validated against base ${resourceType} instead.`
        : `base ${resourceType} could not be validated.`)
    ),
    {
      profile: profileUrl,
      profileResourceType,
      resourceType,
      ...(!validatedAgainstBase ? { validatedAgainstBase: false, validationComplete: false } : {}),
    },
    'meta.profile',
  );
}

/** Ancestry permits evaluation; it is not evidence of profile conformance. */
export function profileResourceTypeApplicability(
  structureDef: StructureDefinition,
  resourceType: unknown,
  fhirVersion: 'R4' | 'R5' | 'R6',
): boolean | undefined {
  const profileType = structureDef.type;
  if (profileType !== resourceType && profileType !== 'Resource' && profileType !== 'DomainResource') return false;
  const concrete = concreteResourceAdmission(structureDef, resourceType, fhirVersion);
  if (concrete !== true) return concrete;
  if (profileType === resourceType) return true;
  // The available R6 FHIRPath model is an R5 fallback, not an R6 hierarchy.
  if (fhirVersion === 'R6' || structureDef.kind !== 'resource') return undefined;
  if (!hasCompatiblePublication(structureDef, fhirVersion)) return undefined;
  if (typeof resourceType !== 'string') return undefined;
  const parents = getFhirPathModel(fhirVersion).type2Parent;
  if (!Object.hasOwn(parents, resourceType)) return undefined;
  const visited = new Set<string>();
  let current: string | undefined = resourceType;
  while (current && !visited.has(current)) {
    if (current === profileType) return true;
    visited.add(current);
    current = parents[current];
  }
  return false;
}

/** Keep the selected source intact while applying its inherited rules to an instance. */
export function profileForConcreteResource(
  structureDef: StructureDefinition,
  resourceType: string,
  fhirVersion: 'R4' | 'R5' | 'R6',
): StructureDefinition {
  if (structureDef.type === resourceType
    || !['Resource', 'DomainResource'].includes(structureDef.type)
    || profileResourceTypeApplicability(structureDef, resourceType, fhirVersion) !== true) return structureDef;
  const mapElements = (elements: ElementDefinition[]) => elements.map(element => ({
    ...element,
    path: concreteElementAddress(element.path, structureDef.type, resourceType),
    ...(element.id === undefined ? {} : { id: concreteElementAddress(element.id, structureDef.type, resourceType) }),
    ...(element.contentReference?.startsWith('#') ? {
      contentReference: '#' + concreteElementAddress(element.contentReference.slice(1), structureDef.type, resourceType),
    } : {}),
  }));
  return {
    ...structureDef,
    ...(structureDef.snapshot ? { snapshot: { ...structureDef.snapshot, element: mapElements(structureDef.snapshot.element) } } : {}),
    ...(structureDef.differential ? { differential: {
      ...structureDef.differential, element: mapElements(structureDef.differential.element),
    } } : {}),
  };
}

function concreteResourceAdmission(
  structureDef: StructureDefinition,
  resourceType: unknown,
  fhirVersion: 'R4' | 'R5' | 'R6',
): boolean | undefined {
  if (resourceType === 'Resource' || resourceType === 'DomainResource') return false;
  if (typeof resourceType !== 'string') return undefined;
  // Exact selected resource-kind identity needs no borrowed R5 ancestry for R6.
  if (fhirVersion === 'R6') {
    return structureDef.type === resourceType && structureDef.kind === 'resource'
      && KNOWN_FHIR_RESOURCE_TYPES.has(resourceType) ? true : undefined;
  }
  const parents = getFhirPathModel(fhirVersion).type2Parent;
  if (!Object.hasOwn(parents, resourceType)) return undefined;
  const visited = new Set<string>();
  let current: string | undefined = resourceType;
  while (current && !visited.has(current)) {
    if (current === 'Resource') return KNOWN_FHIR_RESOURCE_TYPES.has(resourceType) ? true : undefined;
    visited.add(current);
    current = parents[current];
  }
  return false;
}

function concreteElementAddress(address: string, abstractType: string, resourceType: string): string {
  return address === abstractType || address.startsWith(abstractType + '.') || address.startsWith(abstractType + ':')
    ? resourceType + address.slice(abstractType.length) : address;
}

function hasCompatiblePublication(structureDef: StructureDefinition, fhirVersion: 'R4' | 'R5'): boolean {
  try {
    const publication = structureDef.fhirVersion;
    if (publication === undefined) return true;
    return typeof publication === 'string' && new RegExp(`^${fhirVersion === 'R4' ? '4' : '5'}\\.\\d+\\.\\d+$`).test(publication);
  } catch {
    return false;
  }
}

export interface FhirClientLike {
  getBaseUrl?(): string;
  baseUrl?: string;
  getResource?(resourceType: string, id: string, options?: { signal?: AbortSignal }): Promise<unknown>;
  getResourceVersion?(
    resourceType: string,
    id: string,
    versionId: string,
    options?: { signal?: AbortSignal },
  ): Promise<unknown>;
  searchResources?(
    resourceType: string,
    params: Record<string, string>,
    count?: number,
    options?: Record<string, unknown>,
  ): Promise<{ entry?: Array<{ resource: StructureDefinition }> }>;
}

export async function loadProfileWithSnapshot(
  sdLoader: StructureDefinitionLoader,
  profileCache: ProfileCache,
  snapshotGenerator: SnapshotGenerator,
  profileUrl: string,
  fhirVersion: 'R4' | 'R5' | 'R6',
  _fhirClient?: FhirClientLike,
): Promise<StructureDefinition | null> {
  const captureScope = sdLoader.getDependencyCaptureScope?.();
  return captureValidationDependency('profile', 'loadProfileWithSnapshot', [profileUrl, fhirVersion, sdLoader.getProfileResolutionContext?.(), selectedProfileIdentity(profileUrl, fhirVersion)?.key], () => withProfileSourceSnapshot(async () => {
    const cacheKey = `${profileUrl}:${fhirVersion}:snapshot`;
    const structureDef = await sdLoader.loadProfile(profileUrl, fhirVersion);
    if (!structureDef || !(sdLoader.matchesProfileRequest?.(structureDef, profileUrl, fhirVersion)
      ?? resolvedProfileMatchesRequest(structureDef, profileUrl, fhirVersion))) return null;
    return ensureSnapshot(structureDef, snapshotGenerator, profileCache, cacheKey, profileUrl, fhirVersion, profileResolutionOwnerKey(captureScope));
  }), captureScope, sdLoader.getDependencyCaptureScope ? () => sdLoader.getDependencyCaptureScope() : undefined);
}

export async function loadProfileForValidation(
  sdLoader: StructureDefinitionLoader,
  snapshotGenerator: SnapshotGenerator,
  profileUrl: string,
  fhirVersion: 'R4' | 'R5' | 'R6',
  profileCache?: ProfileCache,
  _fhirClient?: FhirClientLike,
  resolutionContext?: ProfileSourceContext,
  settings?: ValidationSettings,
): Promise<StructureDefinition | null> {
  const captureScope = sdLoader.getDependencyCaptureScope?.();
  const context = structuredClone(resolutionContext ?? sdLoader.getProfileResolutionContext?.());
  if (context && settings?.terminologyResolution?.snapshot) context.terminologySnapshotSha256 = settings.terminologyResolution.snapshot.sha256;
  const tenantScoped = isTenantScopedProfileRequest(profileUrl, context);
  // Only the tenant fallback or a full evidence capture consumes these settings.
  const capturedSettings = settings && (tenantScoped || isFullValidationDependencySnapshotActive())
    ? structuredClone(settings) : undefined;
  return captureValidationDependency('profile', 'loadProfileForValidation', [profileUrl, fhirVersion, context, capturedSettings, selectedProfileIdentity(profileUrl, fhirVersion)?.key], () => withProfileSourceSnapshot(async () => {
    const cacheKey = `${profileUrl}:${fhirVersion}:snapshot`;
    const effectiveUrl = sdLoader.resolveProfileUrl ? sdLoader.resolveProfileUrl(profileUrl, fhirVersion) : profileUrl;
    if (!effectiveUrl) return null;
    const loaderContext = sdLoader.getProfileResolutionContext?.();
    const loaderOwnsScope = loaderContext?.organizationId === context?.organizationId
      && loaderContext?.serverId === context?.serverId;

    // A scoped loader miss is authoritative. A caller supplying a different
    // scope resolves through that host source instead of a shared loader.
    const structureDef = tenantScoped && !loaderOwnsScope
      ? await withSnapshotProfileLookup(profileUrl, context, undefined,
        () => resolveTenantProfile(effectiveUrl, fhirVersion, context, capturedSettings))
      : await sdLoader.loadProfile(profileUrl, fhirVersion);
    if (!structureDef || !(sdLoader.matchesProfileRequest?.(structureDef, profileUrl, fhirVersion)
      ?? resolvedProfileMatchesRequest(structureDef, profileUrl, fhirVersion, effectiveUrl))) return null;
    return ensureSnapshot(structureDef, snapshotGenerator, profileCache, cacheKey, profileUrl, fhirVersion, profileResolutionOwnerKey(captureScope));
  }), captureScope, sdLoader.getDependencyCaptureScope ? () => sdLoader.getDependencyCaptureScope() : undefined);
}

async function resolveTenantProfile(
  profileUrl: string,
  fhirVersion: 'R4' | 'R5' | 'R6',
  context: ProfileSourceContext,
  settings?: ValidationSettings,
): Promise<StructureDefinition | null> {
  try {
    const profile = await resolveTenantProfileFromSource(
      profileUrl,
      fhirVersion,
      context,
      settings,
    );
    return profile
      && resolvedProfileMatchesRequest(profile, profileUrl, fhirVersion)
      ? profile
      : null;
  } catch (error: unknown) {
    logger.debug('[RecordsValidator] Tenant profile resolver fallback failed', validationFailureMetadata(error));
    return null;
  }
}

async function ensureSnapshot(
  structureDef: StructureDefinition,
  snapshotGenerator: SnapshotGenerator,
  profileCache: ProfileCache | undefined,
  cacheKey: string,
  profileUrl: string,
  fhirVersion: 'R4' | 'R5' | 'R6',
  ownerKey: string,
): Promise<StructureDefinition | null> {
  // The loader has already selected this package snapshot; only unissued profiles
  // or generated differential snapshots use the derived ProfileCache entry.
  if (structureDef.snapshot?.element?.length && lookupProfilePackageProvenance(structureDef)) {
    return structureDef;
  }
  if (ownerKey) cacheKey = `${cacheKey}:owner:${ownerKey}`;
  const sourceKey = profileDefinitionSourceKey(structureDef);
  if (sourceKey) cacheKey = `${cacheKey}:${sourceKey}`;
  if (structureDef.snapshot?.element?.length || !structureDef.baseDefinition) {
    profileCache?.set(cacheKey, structureDef);
    return structureDef;
  }
  const cached = profileCache?.get(cacheKey) as StructureDefinition | undefined;
  if (cached?.snapshot && sameProfileDefinition(cached, structureDef)) {
    return cached;
  }
  if (cached) profileCache?.delete(cacheKey);
  logger.info('[RecordsValidator] Profile has no snapshot; generating from base/differential');
  const snapshotElements = await snapshotGenerator.generateSnapshot(structureDef, { fhirVersion });
  if (!snapshotElements?.length) {
    logger.error('[RecordsValidator] Failed to generate profile snapshot', profileCanonicalMetadata(profileUrl));
    return null;
  }
  const materialized = { ...structureDef, snapshot: { element: snapshotElements } };
  copyProfilePackageProvenance(structureDef, materialized);
  const prepared = transformedPreparedProfileDefinition(structureDef, materialized);
  profileCache?.set(cacheKey, prepared);
  return prepared;
}

export { suggestProfilesForUnresolvedCanonical } from './profile-conformance-reuse.js';

export interface ProfileLoadResult {
  structureDef: StructureDefinition | null;
  declaredProfileUrl: string;
  usedBaseFallback: boolean;
  incompatibleProfileType?: string;
  baseLoadIssue?: ValidationIssue;
}

export async function loadProfileOrBase(
  sdLoader: StructureDefinitionLoader,
  snapshotGenerator: SnapshotGenerator,
  declaredProfileUrl: string,
  resourceType: string,
  fhirVersion: 'R4' | 'R5' | 'R6',
  profileCache?: ProfileCache,
  fhirClient?: FhirClientLike,
  resolutionContext?: ProfileSourceContext,
  settings?: ValidationSettings,
): Promise<ProfileLoadResult> {
  const load = (url: string) => loadProfileForValidation(
    sdLoader,
    snapshotGenerator,
    url,
    fhirVersion,
    profileCache,
    fhirClient,
    resolutionContext,
    settings,
  );
  let declared: StructureDefinition | null;
  let dependencyIssue: ValidationIssue | undefined;
  try { declared = await load(declaredProfileUrl); }
  catch (error: unknown) {
    if (!(error instanceof ProfileReferenceUnavailableError)) throw error;
    declared = null;
    dependencyIssue = { aspect: 'profile', severity: 'information', code: 'profile-reference-unavailable',
      message: 'A required profile dependency could not be verified; the requested profile was not fully checked.',
      path: 'meta.profile', profile: declaredProfileUrl,
      details: { validationComplete: false, validationStatus: 'incomplete', ...error.receipt } };
  }
  if (declared) {
    if (declared.kind === 'logical') {
      return { structureDef: declared, declaredProfileUrl, usedBaseFallback: false };
    }
    const incompatibleProfileType = getIncompatibleProfileResourceType(declared, resourceType, fhirVersion);
    if (!incompatibleProfileType) {
      return { structureDef: declared, declaredProfileUrl, usedBaseFallback: false };
    }
    let candidate: StructureDefinition | null = null;
    let baseLoadIssue: ValidationIssue | undefined;
    if (declaredProfileUrl !== baseProfileUrl(resourceType)) {
      try {
        candidate = await load(baseProfileUrl(resourceType));
      } catch (error: unknown) {
        baseLoadIssue = createProfileUnreadable({ profileUrl: baseProfileUrl(resourceType), resourceType,
          reason: 'structural-profile', error });
      }
    }
    const base = isUsableResourceBaseProfile(candidate, resourceType, fhirVersion) ? candidate : null;
    return {
      structureDef: base,
      declaredProfileUrl,
      usedBaseFallback: base !== null,
      incompatibleProfileType,
      ...(baseLoadIssue ? { baseLoadIssue } : {}),
    };
  }
  if (declaredProfileUrl === baseProfileUrl(resourceType)) {
    return { structureDef: null, declaredProfileUrl, usedBaseFallback: false, ...(dependencyIssue ? { baseLoadIssue: dependencyIssue } : {}) };
  }
  const base = await load(baseProfileUrl(resourceType));
  return { structureDef: base, declaredProfileUrl, usedBaseFallback: base !== null, ...(dependencyIssue ? { baseLoadIssue: dependencyIssue } : {}) };
}

export function createProfileFallbackIssue(
  profileUrl: string,
  resourceType: string,
  profileSource?: Pick<StructureDefinitionLoader, 'getAvailableProfiles'>,
): ValidationIssue {
  const baseProfile = baseProfileUrl(resourceType);
  const suggestedProfiles = suggestProfilesForUnresolvedCanonical(
    profileUrl,
    profileSource?.getAvailableProfiles?.() ?? [],
  );
  const details: Record<string, unknown> = {
    profile: profileUrl,
    resourceType,
    baseProfile,
    validatedAgainstBase: true,
    profileResolutionStatus: 'unresolved',
    profileApplicationStatus: 'not-applied',
    validationComplete: false,
    fixHint: suggestedProfiles.length > 0
      ? `Review the declared profile canonical and intended version. Available local references: ${suggestedProfiles.join(', ')}. `
        + 'Confirm the intended profile before changing the source declaration, then validate again.'
      : 'Provide the declared profile and its dependencies for the selected FHIR release, then validate again.',
    ...(suggestedProfiles.length > 0 ? { suggestedProfiles } : {}),
  };
  return {
    ...createValidationWarningIssue(
      'profile',
      'profile-not-resolved',
      `Profile ${profileUrl} could not be resolved; validated against base ${resourceType} instead`,
      details,
      'meta.profile',
    ),
    profile: profileUrl,
  };
}

function baseProfileUrl(resourceType: string): string {
  return `http://hl7.org/fhir/StructureDefinition/${resourceType}`;
}

export interface FhirResource extends Record<string, unknown> {
  resourceType: string;
}

export function isFhirResource(value: unknown): value is FhirResource {
  return isRecord(value) &&
    typeof value.resourceType === 'string' &&
    value.resourceType.length > 0;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function resourceTypeOf(value: unknown, fallback = 'Resource'): string {
  return isRecord(value) && typeof value.resourceType === 'string'
    ? value.resourceType
    : fallback;
}

export function resourceIdOf(value: unknown): string | undefined {
  return isRecord(value) && typeof value.id === 'string' ? value.id : undefined;
}

interface PreparationProfileSelection {
  profileUrl?: string;
  profileApplications?: readonly (readonly { profileUrl: string }[])[];
}

/** Base-only batches avoid preparation costs; this never changes which profiles are validated. */
export function shouldPrepareProfileBatch(
  resources: readonly unknown[],
  selection: PreparationProfileSelection = {},
): boolean {
  const pending = [...resources];
  const visited = new Set<unknown>();
  for (const [index, resource] of resources.entries()) {
    if (selection.profileUrl && !isBaseProfile(selection.profileUrl, resource)) return true;
    if (selection.profileApplications?.[index]?.some(profile => !isBaseProfile(profile.profileUrl, resource))) return true;
  }
  while (pending.length) {
    const resource = pending.pop();
    if (!isRecord(resource) || visited.has(resource)) continue;
    visited.add(resource);
    const profiles = [...getDeclaredProfiles(resource), ...inferCodeBasedProfiles(resource)];
    if (profiles.some(profile => !isBaseProfile(profile, resource))) return true;
    if (Array.isArray(resource.contained)) {
      for (const contained of resource.contained) pending.push(contained);
    }
    if (resource.resourceType === 'Bundle' && Array.isArray(resource.entry)) {
      for (const entry of resource.entry) if (isRecord(entry)) pending.push(entry.resource);
    }
  }
  return false;
}

function isBaseProfile(profile: string, resource: unknown): boolean {
  return profile.split('|', 1)[0] === `http://hl7.org/fhir/StructureDefinition/${resourceTypeOf(resource)}`;
}

export interface DeduplicationResult<T> {
  unique: T[];
  duplicateMap: Map<string, T[]>;
}

/** Deduplicate resources by a stable SHA-256 hash of their content. */
export function deduplicateResources<T>(
  resources: T[],
  profileSources?: readonly string[],
  profileApplications?: readonly unknown[],
): DeduplicationResult<T> {
  const hashMap = new Map<string, T[]>();

  for (const [index, resource] of resources.entries()) {
    const content = stableStringify(profileSources || profileApplications
      ? [resource, profileSources?.[index], profileApplications?.[index]] : resource);
    const hash = createHash('sha256').update(content).digest('hex');
    if (!hashMap.has(hash)) hashMap.set(hash, []);
    hashMap.get(hash)!.push(resource);
  }

  const unique = Array.from(hashMap.values()).map(group => group[0]);
  return { unique, duplicateMap: hashMap };
}

/** Group resources by an explicit, declared, inferred, or core profile. */
export function groupResourcesByProfile<T>(
  resources: T[],
  explicitProfileUrl?: string,
): Map<string, T[]> {
  const groups = new Map<string, T[]>();

  for (const resource of resources) {
    let profileUrl: string;
    if (explicitProfileUrl) {
      profileUrl = explicitProfileUrl;
    } else {
      profileUrl = getPrimaryDeclaredProfile(resource)
        ?? inferCodeBasedProfiles(resource)[0]
          ?? `http://hl7.org/fhir/StructureDefinition/${resourceTypeOf(resource)}`;
    }
    if (!groups.has(profileUrl)) groups.set(profileUrl, []);
    groups.get(profileUrl)!.push(resource);
  }

  return groups;
}

export function chunkArray<T>(array: T[], chunkSize: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < array.length; i += chunkSize) {
    chunks.push(array.slice(i, i + chunkSize));
  }
  return chunks;
}

export interface ProfileWarmupResult {
  warmedUp: number;
  timeMs: number;
}

/** Owns one validator graph's profile-warmup lifecycle and single-flight. */
export class ProfileWarmupCoordinator {
  private completed = false;
  private pending: Promise<ProfileWarmupResult> | null = null;
  private revision = 0;

  async runOnce(
    warmup: () => Promise<ProfileWarmupResult>,
  ): Promise<ProfileWarmupResult | null> {
    if (this.completed) return null;
    if (this.pending) return this.pending;

    const revision = this.revision;
    const pending = warmup();
    this.pending = pending;
    try {
      const result = await pending;
      if (this.revision === revision) this.completed = true;
      return result;
    } finally {
      if (this.pending === pending) this.pending = null;
    }
  }

  reset(): void {
    this.revision += 1;
    this.completed = false;
  }
}

/** @deprecated Reset the owning validator's coordinator through its administration API. */
export function resetWarmupState(
  coordinator: ProfileWarmupCoordinator = new ProfileWarmupCoordinator(),
): ProfileWarmupCoordinator {
  coordinator.reset();
  return coordinator;
}

/** Pre-load recently resolved profiles from the host's persistence source. */
export async function warmupProfileCacheFromDatabase(
  profileCache: ProfileCache,
  limit: number = 300,
  context?: ProfileSourceContext,
): Promise<{ warmedUp: number; timeMs: number }> {
  const startTime = Date.now();
  const source = getProfileSource();
  if (!source.warmupRecent) {
    return { warmedUp: 0, timeMs: Date.now() - startTime };
  }

  try {
    const result = await source.warmupRecent(
      (cacheKey, sd) => profileCache.set(cacheKey, sd),
      (cacheKey) => profileCache.get(cacheKey),
      limit,
      context,
    );
    logger.info(`[Warmup] ✅ Pre-loaded ${result.warmedUp} profiles into memory cache in ${result.timeMs}ms`);
    return result;
  } catch (error: unknown) {
    logger.warn('[Warmup] Failed to warm up profile cache', validationFailureMetadata(error));
    return { warmedUp: 0, timeMs: Date.now() - startTime };
  }
}

function splitVersionedCanonical(url: string): { canonicalUrl: string; version?: string } {
  const [canonicalUrl, version] = url.split('|');
  return version ? { canonicalUrl, version } : { canonicalUrl };
}

function isCoreStructureDefinition(url: string): boolean {
  return splitVersionedCanonical(url).canonicalUrl.startsWith(
    'http://hl7.org/fhir/StructureDefinition/',
  );
}

/** Preload requested profiles and generate missing snapshots for batch validation. */
export async function preloadProfiles(
  sdLoader: StructureDefinitionLoader,
  profileCache: ProfileCache,
  snapshotGenerator: SnapshotGenerator,
  profileUrls: string[],
  fhirVersion: 'R4' | 'R5' | 'R6',
  fhirClient?: FhirClientLike,
  settings?: ValidationSettings,
  context?: ProfileSourceContext,
  warmupCoordinator?: ProfileWarmupCoordinator,
): Promise<void> {
  const startTime = Date.now();
  const profilesMap = new Map<string, StructureDefinition>();

  await warmupOwnedProfileCache(warmupCoordinator, context, profileCache);
  logger.info(`[RecordsValidator] ⚡ Loading ${profileUrls.length} profiles (DB/Cache priority)...`);

  const source = getProfileSource();
  const scopedContext: ProfileSourceContext | undefined = context
    ? { ...context, fhirVersion }
    : undefined;
  const tenantUrls = context?.organizationId !== undefined
    ? profileUrls.filter(url => !isCoreStructureDefinition(url))
    : [];
  const tenantUrlSet = new Set(tenantUrls);
  const loaderUrls = profileUrls.filter(url => !tenantUrlSet.has(url));
  const sdLoaderResults = await sdLoader.loadProfilesBatch(loaderUrls, fhirVersion);

  for (const [url, sd] of sdLoaderResults.entries()) {
    const effectiveUrl = sdLoader.resolveProfileUrl ? sdLoader.resolveProfileUrl(url, fhirVersion) : url;
    if (effectiveUrl && (sdLoader.matchesProfileRequest?.(sd, url, fhirVersion)
      ?? (profileMatchesCanonical(sd, url, fhirVersion)
        && profileMatchesCanonical(sd, effectiveUrl, fhirVersion)))) profilesMap.set(url, sd);
  }

  const urlsToResolve: string[] = [...tenantUrls];
  for (const url of profileUrls) {
    if (!tenantUrlSet.has(url) && !profilesMap.has(url)) {
      urlsToResolve.push(url);
    }
  }

  logger.info(`[RecordsValidator] ✓ Loaded ${profilesMap.size}/${profileUrls.length} from cache. Need to resolve ${urlsToResolve.length} via ProfileResolver.`);

  if (urlsToResolve.length > 0 && source.resolveProfile) {
    const resolveProfile = source.resolveProfile.bind(source);
    try {
      logger.info(`[RecordsValidator] 🔄 Resolving ${urlsToResolve.length} profiles via ProfileSource...`);
      const chunks = chunkArray(urlsToResolve, 15);
      let resolvedCount = 0;

      for (const chunk of chunks) {
        await Promise.all(chunk.map(async (url) => {
          try {
            const effectiveUrl = sdLoader.resolveProfileUrl ? sdLoader.resolveProfileUrl(url, fhirVersion) : url;
            const request = effectiveUrl ? parseProfileCanonical(effectiveUrl) : null;
            if (!request) return;
            const { canonical: canonicalUrl, version } = request;
            const profile = await resolveProfile(canonicalUrl, version, settings, scopedContext);
            if (profile && profileMatchesCanonical(profile, url, fhirVersion) && profileMatchesCanonical(profile, effectiveUrl!, fhirVersion)) {
              profilesMap.set(url, profile);
              sdLoader.cacheProfile(url, profile, fhirVersion);
              resolvedCount++;
            }
          } catch {
            logger.debug(
              '[RecordsValidator] Failed to resolve profile',
              profileCanonicalMetadata(url),
            );
          }
        }));
      }

      logger.info(`[RecordsValidator] ✓ ProfileSource resolved ${resolvedCount} additional profiles.`);
    } catch {
      logger.warn('[RecordsValidator] ProfileSource resolveProfile threw, skipping advanced resolution.');
    }
  }

  logger.info(`[RecordsValidator] Loaded ${profilesMap.size}/${profileUrls.length} profiles in batch`);
  const snapshotPromises: Promise<void>[] = [];

  for (const [profileUrl, structureDef] of profilesMap.entries()) {
    if (!structureDef.snapshot?.element?.length && structureDef.baseDefinition) {
      const snapshotCacheKey = `${profileUrl}:${fhirVersion}:snapshot`;
      const cachedSnapshot = profileCache.get(snapshotCacheKey) as StructureDefinition | undefined;

      if (cachedSnapshot?.snapshot && sameProfileDefinition(cachedSnapshot, structureDef)) {
        logger.debug(
          '[RecordsValidator] Using cached snapshot',
          profileCanonicalMetadata(profileUrl),
        );
      } else {
        if (cachedSnapshot) profileCache.delete(snapshotCacheKey);
        snapshotPromises.push((async () => {
          try {
            const elements = await snapshotGenerator.generateSnapshot(structureDef, { fhirVersion });
            if (elements && elements.length > 0) {
              const withSnapshot: StructureDefinition = {
                ...structureDef,
                snapshot: { element: elements },
              };
              profileCache.set(snapshotCacheKey, withSnapshot);
              logger.debug(
                '[RecordsValidator] Cached generated snapshot',
                profileCanonicalMetadata(profileUrl),
              );
            }
          } catch (error) {
            logger.warn('[RecordsValidator] Failed to generate snapshot', {
              ...profileCanonicalMetadata(profileUrl),
              ...validationFailureMetadata(error),
            });
          }
        })());
      }
    } else if (structureDef) {
      const cacheKey = `${profileUrl}:${fhirVersion}:snapshot`;
      profileCache.set(cacheKey, structureDef);
    }
  }

  if (snapshotPromises.length > 0) {
    logger.info(`[RecordsValidator] Generating ${snapshotPromises.length} snapshot(s) in parallel...`);
    await Promise.all(snapshotPromises);
  }

  logger.info(`[RecordsValidator] Profile preloading complete in ${Date.now() - startTime}ms`);
}

async function warmupOwnedProfileCache(
  coordinator: ProfileWarmupCoordinator | undefined,
  context: ProfileSourceContext | undefined,
  profileCache: ProfileCache,
): Promise<void> {
  if (!coordinator || context?.organizationId !== undefined) return;
  const result = await coordinator.runOnce(() => warmupProfileCacheFromDatabase(profileCache));
  if (result && result.warmedUp > 0) {
    logger.info(`[RecordsValidator] 🔥 Warmup: ${result.warmedUp} profiles pre-loaded in ${result.timeMs}ms`);
  }
}
