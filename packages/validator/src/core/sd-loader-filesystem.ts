import type { ProfileSourcesConfig } from '@records-fhir/validation-types';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { notifyPreparedPackageInstalled, preparedPackageCatalog, withoutPackageCatalogPreparation } from './package-catalog-preparation.js';
import { isPreparedProfileDefinition, preparedProfileBasis, sealPreparedProfileDefinition, transformedPreparedProfileDefinition } from './prepared-profile-definitions.js';
import { buildLocalProfileCacheKey, loadPackageProfileIndex, loadProfilesForCanonical, needsPreparationBasisRefresh, packageIndexMayContainCanonical, PackageProfileIndexCache, parsePackageName, resolveCachedLocalProfile, selectBetterUnversionedProfile, selectExactProfile, selectUnversionedCandidate, type IndexedProfile, type LocalProfileMatch } from './sd-loader-package-scanner.js';
import { cacheKeyForProfile, canonicalVersionMatches, crossVersionExtensionSourceRelease, fhirVersionFamily, isPartialCanonicalVersion, matchesRequestedFhirVersion, normalizeVersionedCoreStructureDefinitionUrl, parseProfileCanonical, urlMatchesRequestedFhirVersion, type Constraint, type ElementDefinition, type FhirVersionFamily, type StructureDefinition } from './structure-definition-types.js';
import { FHIR_TYPE_TABLE_R4, FHIR_TYPE_TABLE_R5, FHIR_TYPE_TABLE_R6 } from '../input/fhir-type-table.generated.js';
import { logger } from '../logger.js';
import { compareVersions } from '../package-resolver/canonical-pinner.js';
import { dependencyClosureEntries, lookupProfilePackageProvenance, recordProfilePackageProvenance, sharedPinStore } from '../package/canonical-pin-context.js';
import { reportUnreadablePackageStore } from '../package/canonical-pin-store.js';
import { packageTargetMetadata } from '../package/package-artifact-policy.js';
import type { PackageDownloader } from '../package/package-downloader.js';
import type { PackageRegistryClient } from '../package/package-registry-client.js';
import { getProfileSource } from '../persistence/index.js';
import { profileCanonicalMetadata, validationFailureMetadata } from '../utils/sensitive-logging-metadata.js';

function unslicedIdentity(identity: string): string {
  return identity.split('.').map(segment => segment.split(':')[0]).join('.');
}

function isOwnedSlice(
  element: ElementDefinition,
  resourceType: string,
  identities: ReadonlyMap<string, number>,
): boolean {
  return typeof element.id === 'string' && identities.get(element.id) === 1
    && typeof element.sliceName === 'string' && element.sliceName.length > 0
    && element.id.startsWith(`${resourceType}.`)
    && element.id.endsWith(`:${element.sliceName}`)
    && unslicedIdentity(element.id) === element.path;
}

function legacyIdentityMatchesBranch(
  element: ElementDefinition,
  branch: readonly ElementDefinition[],
): boolean {
  const identity = element.id!;
  const separator = identity.indexOf('.');
  if (separator < 1) return false;
  const legacyType = identity.slice(0, separator);
  const childPath = unslicedIdentity(identity.slice(separator + 1));
  if (legacyType === 'Element' && (childPath === 'id' || childPath === 'extension')) {
    return element.path.endsWith(`.${childPath}`);
  }
  return branch.some(parent => parent.type?.some(type => type.code === legacyType)
    && element.path === `${parent.path}.${childPath}`);
}

/** Older snapshots retain datatype IDs inside slices; order supplies the missing owner. */
export function normalizeLegacySnapshotSliceChildren(
  elements: ElementDefinition[],
  resourceType: string,
): ElementDefinition[] {
  const identities = new Map<string, number>();
  for (const element of elements) {
    if (element?.id) identities.set(element.id, (identities.get(element.id) ?? 0) + 1);
  }
  const branch: ElementDefinition[] = [];
  let normalized: ElementDefinition[] | undefined;
  for (const [index, element] of elements.entries()) {
    if (!element || typeof element.path !== 'string') { branch.length = 0; continue; }
    while (branch.length && !element.path.startsWith(`${branch.at(-1)!.path}.`)) branch.pop();
    const owners = branch.filter(parent => parent.sliceName);
    const owner = owners.at(-1);
    const coherentOwners = owners.every((parent, ownerIndex) => isOwnedSlice(parent, resourceType, identities)
      && (!ownerIndex || parent.id!.startsWith(`${owners[ownerIndex - 1].id}.`)));
    const coherentBranch = !owner || branch.every(parent => !parent.id?.startsWith(`${resourceType}.`)
      || parent.path.length <= owner.path.length || parent.id.startsWith(`${owner.id}.`));
    if (owner && coherentOwners && coherentBranch && typeof element.id === 'string'
      && !element.id.startsWith(`${resourceType}.`) && !element.sliceName
      && legacyIdentityMatchesBranch(element, branch)) {
      const identity = `${owner.id}${element.path.slice(owner.path.length)}`;
      if (!identities.has(identity)) {
        normalized ??= elements.slice();
        normalized[index] = { ...element, id: identity };
        identities.set(identity, 1);
      }
    }
    branch.push(normalized?.[index] ?? element);
  }
  return normalized ?? elements;
}

const sanitizedSealedProfiles = new WeakMap<StructureDefinition, StructureDefinition>();

const VITAL_SIGNS_PROFILE = 'http://hl7.org/fhir/StructureDefinition/vitalsigns';
const R4_VITAL_SIGNS_UNITS_VALUESET = 'http://hl7.org/fhir/ValueSet/ucum-vitals-common|4.0.1';

/**
 * The reference validator's correction of vs-1 (StructureDefinitionHacker),
 * applied to the core vital signs profile and the profiles derived from it
 * directly. The published `($this as dateTime).toString().length() >= 8` is
 * empty for an `effectivePeriod`, so it would fail every vital sign measured
 * over a period.
 */
const VITAL_SIGNS_VS_1 = '$this is dateTime implies $this.toString().length() >= 10';

function isVitalSignsProfileFamily(sd: StructureDefinition): boolean {
  return sd.url === VITAL_SIGNS_PROFILE || sd.baseDefinition?.split('|')[0] === VITAL_SIGNS_PROFILE;
}

export function sanitizeProfile(sd: StructureDefinition): StructureDefinition {
  if (!sd || !sd.snapshot || !sd.snapshot.element) return sd;
  const cacheableSealed = isPreparedProfileDefinition(sd) && Object.isFrozen(sd) && preparedProfileBasis(sd) === undefined;
  if (cacheableSealed) {
    const cached = sanitizedSealedProfiles.get(sd);
    if (cached) return cached;
  }
  const original = sd;

  const elements = normalizeLegacySnapshotSliceChildren(sd.snapshot.element, sd.type);
  if (elements !== sd.snapshot.element) sd = { ...sd, snapshot: { ...sd.snapshot, element: elements } };

  const vitalSigns = isVitalSignsProfileFamily(sd);
  const snapshot = patchVitalSignsAndConstraints(elements, vitalSigns);
  const differential = patchVitalSignsAndConstraints(sd.differential?.element ?? [], vitalSigns);
  const patched = snapshot.patched || differential.patched;
  if (snapshot.elements !== elements) sd = { ...sd, snapshot: { ...sd.snapshot, element: snapshot.elements } };
  if (sd.differential?.element && differential.elements !== sd.differential.element)
    sd = { ...sd, differential: { ...sd.differential, element: differential.elements } };

  if (patched) {
    logger.debug(
      '[SDLoader] Patched constraints in profile',
      profileCanonicalMetadata(sd.url ?? ''),
    );
  }

  const transformed = transformedPreparedProfileDefinition(original, sd);
  const result = cacheableSealed && isPreparedProfileDefinition(transformed) && !Object.isFrozen(transformed)
    ? sealPreparedProfileDefinition(transformed, preparedProfileBasis(transformed))
    : transformed;
  if (cacheableSealed) sanitizedSealedProfiles.set(original, result);
  return result;
}

function patchedExpression(constraint: Constraint, vitalSigns: boolean): string | undefined {
  if (constraint.expression && constraint.key === 'pd-1'
    && constraint.expression.includes('telecom or endpoint') && !constraint.expression.includes('exists()')) {
    return 'telecom.exists() or endpoint.exists()';
  }
  return vitalSigns && constraint.key === 'vs-1' && constraint.expression !== VITAL_SIGNS_VS_1
    ? VITAL_SIGNS_VS_1 : undefined;
}

/**
 * R4.0.1 vital-signs profiles published `Observation.component.value[x]` with
 * a `required` binding to `ucum-vitals-common|4.0.1` even though the choice
 * type allows CodeableConcept and non-listed UCUM units (corrected in R5 by
 * slicing `valueQuantity`). The HL7 reference validator treats this R4.0.1
 * binding as `extensible` (warning) rather than `required` (error).
 */
function shouldRelaxR4VitalSignsUnitsBinding(element: ElementDefinition, vitalSigns: boolean): boolean {
  return vitalSigns
    && element.path === 'Observation.component.value[x]'
    && element.binding?.strength === 'required'
    && element.binding.valueSet === R4_VITAL_SIGNS_UNITS_VALUESET;
}

function patchVitalSignsAndConstraints(elements: ElementDefinition[], vitalSigns: boolean) {
  let result = elements;
  let patched = false;
  for (const [index, element] of elements.entries()) {
    let updatedElement = element;
    if (element.constraint) {
      let constraints = element.constraint;
      for (const [position, constraint] of element.constraint.entries()) {
        const expression = patchedExpression(constraint, vitalSigns);
        if (expression === undefined) continue;
        patched = true;
        if (Object.isFrozen(constraint)) {
          if (constraints === element.constraint) constraints = [...constraints];
          constraints[position] = { ...constraint, expression };
        } else constraint.expression = expression;
      }
      if (constraints !== element.constraint) {
        updatedElement = { ...updatedElement, constraint: constraints };
      }
    }
    if (shouldRelaxR4VitalSignsUnitsBinding(element, vitalSigns) && element.binding) {
      patched = true;
      if (Object.isFrozen(element.binding) || Object.isFrozen(updatedElement)) {
        updatedElement = { ...updatedElement, binding: { ...element.binding, strength: 'extensible' } };
      } else {
        element.binding.strength = 'extensible';
      }
    }
    if (updatedElement !== element) {
      if (result === elements) result = [...elements];
      result[index] = updatedElement;
    }
  }
  return { elements: result, patched };
}

export function profileMatchesCanonical(
  profile: { resourceType: 'StructureDefinition'; url: string; version?: string; fhirVersion?: unknown },
  requestedUrl: string,
  family: FhirVersionFamily = fhirVersionFamily(profile) ?? 'R4',
): boolean {
  const request = parseProfileCanonical(requestedUrl);
  if (!request || profile.resourceType !== 'StructureDefinition' || typeof profile.url !== 'string') return false;
  if (!urlMatchesRequestedFhirVersion(requestedUrl, family) || !matchesRequestedFhirVersion(profile, family)) return false;
  // Release-qualified core URLs are defined by FHIR. Spelling aliases of IG
  // canonicals do not establish the identity of the requested definition.
  const requestedCanonical = normalizeVersionedCoreStructureDefinitionUrl(request.canonical, family);
  if (profile.url !== request.canonical && profile.url !== requestedCanonical) return false;
  return request.version === undefined || canonicalVersionMatches(profile.version, request.version, family);
}

/** A cached generated snapshot belongs to the selected source definition. */
export function sameProfileDefinition(left: StructureDefinition, right: StructureDefinition): boolean {
  const { snapshot: _leftSnapshot, ...leftSource } = left;
  const { snapshot: _rightSnapshot, ...rightSource } = right;
  return JSON.stringify(lookupProfilePackageProvenance(left)) === JSON.stringify(lookupProfilePackageProvenance(right))
    && JSON.stringify(leftSource) === JSON.stringify(rightSource);
}

export async function warmUpProfilesFromDatabase(params: {
  cache: Map<string, StructureDefinition>;
  availableProfiles: Set<string>;
}): Promise<void> {
  const { cache, availableProfiles } = params;
  const source = getProfileSource();

  if (!source.loadAllForWarmup) {
    return;
  }

  try {
    logger.info('[SDLoader] 🔥 Starting ProfileSource warm-up...');
    const warmupStart = Date.now();

    const loadedProfiles = await source.loadAllForWarmup();

    for (const [, result] of loadedProfiles.entries()) {
      if (!result.profile) continue;
      const requestedCanonical = result.version
        ? `${result.canonicalUrl}|${result.version}`
        : result.canonicalUrl;
      if (!profileMatchesCanonical(result.profile, requestedCanonical)) continue;

      const sanitized = sanitizeProfile(result.profile);
      const family = fhirVersionFamily(sanitized);
      if (family) {
        cache.set(cacheKeyForProfile(result.canonicalUrl, family), sanitized);
        if (result.version && result.version !== 'unknown') {
          const versionedCanonical = `${result.canonicalUrl}|${result.version}`;
          cache.set(cacheKeyForProfile(versionedCanonical, family), sanitized);
          availableProfiles.add(versionedCanonical);
        }
      }
      availableProfiles.add(result.canonicalUrl);
    }

    const warmupTime = Date.now() - warmupStart;
    logger.info(`[SDLoader] 🔥 Warm-up complete: ${loadedProfiles.size} profiles loaded in ${warmupTime}ms`);
  } catch (error: unknown) {
    logger.warn(
      '[SDLoader] ProfileSource warm-up failed',
      validationFailureMetadata(error),
    );
  }
}

interface LoadProfilesBatchArgs {
  urls: string[];
  fhirVersion: 'R4' | 'R5' | 'R6';
  cache: Map<string, StructureDefinition>;
  resolvePinnedCanonical: (url: string) => string;
  loadProfile: (url: string, fhirVersion: 'R4' | 'R5' | 'R6') => Promise<StructureDefinition | null>;
}

export async function loadProfilesBatchWithCache({
  urls,
  fhirVersion,
  cache,
  resolvePinnedCanonical,
  loadProfile,
}: LoadProfilesBatchArgs): Promise<Map<string, StructureDefinition>> {
  const startTime = Date.now();
  const results = new Map<string, StructureDefinition>();

  logger.info(`[SDLoader] Batch loading ${urls.length} profile(s)`);

  try {
    const uniqueUrls = Array.from(new Set(urls));
    logger.debug(`[SDLoader] Deduplicated: ${urls.length} → ${uniqueUrls.length} unique URLs`);

    const uncachedUrls = collectUncachedUrls(uniqueUrls, fhirVersion, cache, resolvePinnedCanonical, results);
    logger.info(`[SDLoader] Cache hits: ${results.size}/${uniqueUrls.length}, need to load: ${uncachedUrls.length}`);

    await Promise.all(uncachedUrls.map(async url => {
      try {
        const sd = await loadProfileWithTimeout(url, fhirVersion, loadProfile);
        const resolvedUrl = resolvePinnedCanonical(normalizeVersionedCoreStructureDefinitionUrl(url, fhirVersion));
        if (sd && profileMatchesCanonical(sd, url, fhirVersion) && profileMatchesCanonical(sd, resolvedUrl, fhirVersion)) {
          results.set(url, sd);
        }
      } catch (error: unknown) {
        logger.warn(
          '[SDLoader] Batch profile load failed',
          validationFailureMetadata(error),
        );
      }
    }));

    const totalTime = Date.now() - startTime;
    const avgTime = totalTime / urls.length;
    logger.info(
      `[SDLoader] Batch load complete in ${totalTime}ms ` +
      `(avg ${avgTime.toFixed(2)}ms/profile, ${results.size}/${uniqueUrls.length} loaded)`
    );

    return results;
  } catch (error) {
    logger.error('[SDLoader] Batch load failed', validationFailureMetadata(error));
    return results;
  }
}

function collectUncachedUrls(
  uniqueUrls: string[],
  fhirVersion: 'R4' | 'R5' | 'R6',
  cache: Map<string, StructureDefinition>,
  resolvePinnedCanonical: (url: string) => string,
  results: Map<string, StructureDefinition>
): string[] {
  const uncachedUrls: string[] = [];

  for (const url of uniqueUrls) {
    if (!urlMatchesRequestedFhirVersion(url, fhirVersion)) {
      uncachedUrls.push(url);
      continue;
    }

    const lookupUrl = normalizeVersionedCoreStructureDefinitionUrl(url, fhirVersion);
    const resolvedUrl = resolvePinnedCanonical(lookupUrl);
    const cacheKey = cacheKeyForProfile(resolvedUrl, fhirVersion);
    const cached = cache.get(cacheKey);
    if (cached && profileMatchesCanonical(cached, url, fhirVersion) && profileMatchesCanonical(cached, resolvedUrl, fhirVersion)) {
      results.set(url, cached);
    } else {
      if (cached) cache.delete(cacheKey);
      uncachedUrls.push(url);
    }
  }

  return uncachedUrls;
}

async function loadProfileWithTimeout(
  url: string,
  fhirVersion: 'R4' | 'R5' | 'R6',
  loadProfile: (url: string, fhirVersion: 'R4' | 'R5' | 'R6') => Promise<StructureDefinition | null>
): Promise<StructureDefinition | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      loadProfile(url, fhirVersion),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Profile load timeout after 30s: ${url}`)), 30000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export { needsPreparationBasisRefresh };

/** Cross-version and other-release extension packages never serve this release. */
function releaseAdmitsPackage(packageName: string, fhirVersion: 'R4' | 'R5' | 'R6'): boolean {
  return !(packageName.includes('xver') || packageName.includes('extensions.r5'))
    || packageName.startsWith(`hl7.fhir.uv.extensions.${fhirVersion.toLowerCase()}`);
}

/** Canonicals whose package is fixed by the release, not merely preferred by name. */
function hasDefinitiveOwner(url: string): boolean {
  return url.includes('hl7.org/fhir/StructureDefinition/') || crossVersionExtensionSourceRelease(url) !== null;
}

function hl7UvPackagePrefix(url: string): string | null {
  const match = url.toLowerCase().match(/^https?:\/\/hl7\.org\/fhir\/uv\/([^/]+)\//);
  return match ? `hl7.fhir.uv.${match[1]}` : null;
}

const XVER_RELEASE_PACKAGE_SUFFIX: Record<string, string> = {
  '1.0': 'r2', '1.4': 'r2b', '3.0': 'r3', '4.0': 'r4', '4.3': 'r4b', '5.0': 'r5', '6.0': 'r6',
};

export function isRelevantPackage(
  packageName: string,
  url: string,
  fhirVersion: 'R4' | 'R5' | 'R6',
  selectedCorePackageId?: string,
): boolean {
  const versionLower = fhirVersion.toLowerCase();

  const sourceRelease = crossVersionExtensionSourceRelease(url);
  if (sourceRelease) {
    const suffix = XVER_RELEASE_PACKAGE_SUFFIX[sourceRelease];
    return Boolean(suffix) && packageName.startsWith(`hl7.fhir.uv.xver-${suffix}.${versionLower}#`);
  }

  if (!releaseAdmitsPackage(packageName, fhirVersion)) return false;

  if (url.includes('hl7.org/fhir/StructureDefinition/')) {
    const corePackage = selectedCorePackageId ?? `hl7.fhir.${versionLower}.core`;
    return packageName.startsWith(corePackage) ||
      packageName.startsWith(`hl7.fhir.uv.extensions.${versionLower}`);
  }

  if (url.includes('hl7.org/fhir/us/core')) {
    return packageName.startsWith('hl7.fhir.us.core');
  }

  const uvPackagePrefix = hl7UvPackagePrefix(url);
  if (uvPackagePrefix) {
    return packageName.toLowerCase().startsWith(uvPackagePrefix);
  }

  if (url.includes('fhir.de') || url.includes('basisprofil')) {
    return packageName.startsWith('de.basisprofil') ||
      packageName.startsWith('de.einwilligungsmanagement');
  }

  if (url.includes('fhir.kbv.de')) {
    if (url.includes('KBV_') && url.includes('_EAU_')) {
      return packageName.startsWith('kbv.ita.eau');
    }
    if (url.includes('KBV_') && url.includes('_FOR_')) {
      return packageName.startsWith('kbv.ita.for');
    }
    return packageName.startsWith('kbv.');
  }

  if (url.includes('hl7.eu/fhir/eps')) {
    return packageName.startsWith('hl7.fhir.eu.eps');
  }

  if (url.includes('hl7.eu/fhir/base')) {
    return packageName.startsWith('hl7.fhir.eu.base');
  }

  if (url.includes('hl7.eu/fhir') || url.includes('hl7.eu/')) {
    return packageName.startsWith('hl7.fhir.eu.');
  }

  if (url.includes('profiles.ihe.net/PHARM/MPD')) {
    return packageName.startsWith('ihe.pharm.mpd.r4');
  }

  if (url.includes('gematik.de') && url.includes('/fhir/isip/')) {
    return packageName.startsWith('de.gematik.isip');
  }

  if (url.includes('gematik.de') && url.includes('/fhir/isik/')) {
    return packageName.startsWith('de.gematik.isik') || packageName.startsWith('de.gematik.isip');
  }

  if (url.includes('medizininformatikinitiative') || url.includes('medizininformatik-initiative') || url.includes('mii')) {
    return packageName.startsWith('de.medizininformatikinitiative');
  }

  if (url.includes('fhir.uk') || url.includes('uk.core') || url.includes('hl7.org.uk')) {
    return packageName.startsWith('UK.Core') ||
      packageName.startsWith('uk.core') ||
      packageName.startsWith('fhir.r4.ukcore') ||
      packageName.startsWith('uk.nhsdigital');
  }

  return true;
}

export async function loadFromLocalCache(
  url: string,
  packageSources: string[],
  fhirVersion: 'R4' | 'R5' | 'R6' = 'R4',
  packageVersionPins: Record<string, string> = {},
  indexCache: PackageProfileIndexCache = new PackageProfileIndexCache(),
  selectedCorePackageId?: string,
): Promise<StructureDefinition | null> {
  try {
    const parsed = parseProfileCanonical(url);
    if (!parsed) return null;
    const { canonical: targetUrl, version: targetVersion } = parsed;
    const resourceType = targetUrl.split('/').pop();
    if (!resourceType) return null;
    const request: CanonicalRequest = {
      targetUrl, targetVersion, resourceType, fhirVersion, packageVersionPins, indexCache, selectedCorePackageId,
    };
    const preferred = (packageName: string) =>
      isRelevantPackage(packageName, targetUrl, fhirVersion, selectedCorePackageId);
    const localKey = buildLocalProfileCacheKey(url, fhirVersion, selectedCorePackageId, packageVersionPins, packageSources);
    return await resolveCachedLocalProfile(
      localKey,
      indexCache.verifiedLocalProfiles,
      packageSources,
      () => searchPackageSources(packageSources, request, preferred, url),
      packageDirectory => indexCache.invalidateDirectory(packageDirectory),
    );
  } catch (error) {
    logger.error(
      '[SDLoader] Local profile cache load failed',
      validationFailureMetadata(error),
    );
    return null;
  }
}

async function searchPackageSources(
  packageSources: string[],
  request: CanonicalRequest,
  preferred: (packageName: string) => boolean,
  url: string,
): Promise<LocalProfileMatch | null> {
  const sourceEntries: Array<{ source: string; entries: Array<{ name: string }> }> = [];
  for (const source of packageSources) {
    try {
      const entries = await preparedPackageCatalog(`directory:${path.resolve(source)}`, async () =>
        (await fs.readdir(source, { withFileTypes: true }))
          .filter(entry => entry.isDirectory() || entry.isSymbolicLink())
          .map(entry => ({ name: entry.name })));
      sourceEntries.push({ source, entries });
    } catch (error) {
      reportUnreadablePackageStore('SDLoader', source, error);
    }
  }

  const latestExtensionsPack = request.targetVersion
    ? undefined
    : selectLatestUnpinnedExtensionsPack(sourceEntries, request.fhirVersion, request.packageVersionPins);

  // HL7 Extensions Pack overrides core only when no IG closure is pinned,
  // uv.extensions is in the pinned dependency closure, or the extension is absent from core (e.g. _datatype).
  if (!request.targetVersion && isCoreExtensionCanonical(request.targetUrl, request.fhirVersion)) {
    const extensionsPackName = `hl7.fhir.uv.extensions.${request.fhirVersion.toLowerCase()}`;
    const policy = await resolveExtensionsPackClosurePolicy(packageSources, request.fhirVersion, request.packageVersionPins);
    if (policy.allowOverrideCore) {
      const effectiveRequest = policy.closureVersion && !Object.hasOwn(request.packageVersionPins, extensionsPackName)
        ? { ...request, packageVersionPins: { ...request.packageVersionPins, [extensionsPackName]: policy.closureVersion } }
        : request;
      const extensionMatch = await findCoreExtensionInExtensionsPack(
        sourceEntries, policy.closureVersion ? undefined : latestExtensionsPack, effectiveRequest,
      );
      if (extensionMatch) {
        logger.info('[SDLoader] Loaded profile from local package source', profileCanonicalMetadata(url, extensionMatch.sd.version));
        recordProfilePackageProvenance(extensionMatch.sd, extensionMatch.packageName, extensionMatch.packageDirectory);
        return extensionMatch;
      }
    } else {
      const corePackage = request.selectedCorePackageId ?? `hl7.fhir.${request.fhirVersion.toLowerCase()}.core`;
      const isCoreOnly = (packageName: string) => packageName === corePackage || packageName.startsWith(`${corePackage}#`);
      for (const { source, entries } of sourceEntries) {
        const coreMatch = await findInPackages(source, entries, isCoreOnly, request);
        if (coreMatch) {
          logger.info('[SDLoader] Loaded profile from local package source', profileCanonicalMetadata(url, coreMatch.sd.version));
          recordProfilePackageProvenance(coreMatch.sd, coreMatch.packageName, coreMatch.packageDirectory);
          return coreMatch;
        }
      }
      const absentFromCoreMatch = await findCoreExtensionInExtensionsPack(sourceEntries, latestExtensionsPack, request);
      if (absentFromCoreMatch) {
        logger.info('[SDLoader] Loaded profile from local package source', profileCanonicalMetadata(url, absentFromCoreMatch.sd.version));
        recordProfilePackageProvenance(absentFromCoreMatch.sd, absentFromCoreMatch.packageName, absentFromCoreMatch.packageDirectory);
        return absentFromCoreMatch;
      }
    }
  }

  let best: LocalProfileMatch | null = null;
  for (const { source, entries } of sourceEntries) {
    const scopedEntries = latestExtensionsPack
      ? entries.filter(entry => !isOlderExtensionsPack(entry.name, latestExtensionsPack))
      : entries;
    // The name heuristics route a canonical to the package that owns it;
    // one they send elsewhere (ig.fhir.de/igs/medication is not
    // de.basisprofil) is still found in whichever package declares it.
    // Core and cross-version canonicals only ever come from their owner.
    const match = await findInPackages(source, scopedEntries, preferred, request)
      ?? (hasDefinitiveOwner(request.targetUrl) ? null : await findInPackages(
        source,
        scopedEntries,
        packageName => !preferred(packageName) && releaseAdmitsPackage(packageName, request.fhirVersion),
        request,
      ));
    if (match) {
      logger.info(
        '[SDLoader] Loaded profile from local package source',
        profileCanonicalMetadata(url, match.sd.version),
      );
      if (!isPartialCanonicalVersion(request.targetVersion, request.fhirVersion)) {
        recordProfilePackageProvenance(match.sd, match.packageName, match.packageDirectory);
        return match;
      }
      const selected = selectBetterUnversionedProfile(
        best ? { sd: best.sd, sourceName: best.packageName } : null,
        { sd: match.sd, sourceName: match.packageName },
      );
      if (selected?.sd === match.sd) best = match;
    }
  }
  if (best) recordProfilePackageProvenance(best.sd, best.packageName, best.packageDirectory);
  return best;
}

const CORE_FHIR_TYPES = { R4: FHIR_TYPE_TABLE_R4, R5: FHIR_TYPE_TABLE_R5, R6: FHIR_TYPE_TABLE_R6 };
const CORE_OR_TERMINOLOGY_PIN = /^(?:hl7\.fhir\.r[456][ab]?\.(?:core|examples)|hl7\.terminology\.r[456][ab]?)$/i;
const CORE_CLOSURE_EXCLUDED = /^hl7\.fhir\.r[456][ab]?\.(?:core|examples)$/i;

async function resolveExtensionsPackClosurePolicy(
  packageSources: string[],
  fhirVersion: 'R4' | 'R5' | 'R6',
  packageVersionPins: Record<string, string>,
): Promise<{ allowOverrideCore: boolean; closureVersion?: string }> {
  const extensionsPackName = `hl7.fhir.uv.extensions.${fhirVersion.toLowerCase()}`;
  if (Object.hasOwn(packageVersionPins, extensionsPackName)) {
    return { allowOverrideCore: true, closureVersion: packageVersionPins[extensionsPackName] };
  }
  const nonCoreIgPins = Object.entries(packageVersionPins).filter(([name]) => !CORE_OR_TERMINOLOGY_PIN.test(name));
  if (nonCoreIgPins.length === 0) return { allowOverrideCore: true };
  try {
    const manifests = await sharedPinStore.listInstalledManifestCandidates(packageSources);
    let anyInstalled = false;
    let closureVersion: string | undefined;
    let included = false;
    for (const [name, version] of nonCoreIgPins) {
      const hasInstalled = manifests.some(m => !('unavailableCause' in m) && m.ref.name === name && m.ref.version === version);
      if (!hasInstalled) continue;
      anyInstalled = true;
      for (const entry of dependencyClosureEntries(manifests, { name, version }, packageVersionPins, dep => CORE_CLOSURE_EXCLUDED.test(dep))) {
        const ref = entry.status === 'available' ? entry.manifest.ref : entry.ref;
        if (ref.name !== extensionsPackName) continue;
        included = true;
        if (entry.status === 'available' && (!closureVersion || compareVersions(ref.version, closureVersion) > 0)) {
          closureVersion = ref.version;
        }
      }
    }
    if (!anyInstalled || included) return { allowOverrideCore: true, ...(closureVersion ? { closureVersion } : {}) };
    return { allowOverrideCore: false };
  } catch {
    return { allowOverrideCore: true };
  }
}

function isCoreExtensionCanonical(url: string, fhirVersion: 'R4' | 'R5' | 'R6'): boolean {
  const match = /^https?:\/\/hl7\.org\/fhir\/StructureDefinition\/([^/|]+)$/.exec(url);
  return Boolean(match && !Object.hasOwn(CORE_FHIR_TYPES[fhirVersion], match[1]));
}

async function findCoreExtensionInExtensionsPack(
  sourceEntries: Array<{ source: string; entries: Array<{ name: string }> }>,
  latestExtensionsPack: { baseName: string; version: string } | undefined,
  request: CanonicalRequest,
): Promise<LocalProfileMatch | null> {
  const extensionsPackName = `hl7.fhir.uv.extensions.${request.fhirVersion.toLowerCase()}`;
  const isExtensionsPack = (packageName: string) =>
    packageName === extensionsPackName || packageName.startsWith(`${extensionsPackName}#`);
  let best: LocalProfileMatch | null = null;
  for (const { source, entries } of sourceEntries) {
    const scopedEntries = latestExtensionsPack
      ? entries.filter(entry => !isOlderExtensionsPack(entry.name, latestExtensionsPack))
      : entries;
    const match = await findInPackages(source, scopedEntries, isExtensionsPack, request);
    if (!match || match.sd.type !== 'Extension') continue;
    const selected = selectBetterUnversionedProfile(
      best ? { sd: best.sd, sourceName: best.packageName } : null,
      { sd: match.sd, sourceName: match.packageName },
    );
    if (selected?.sd === match.sd) best = match;
  }
  return best;
}

function selectLatestUnpinnedExtensionsPack(
  sourceEntries: Array<{ entries: Array<{ name: string }> }>,
  fhirVersion: 'R4' | 'R5' | 'R6',
  packageVersionPins: Record<string, string>,
): { baseName: string; version: string } | undefined {
  const baseName = `hl7.fhir.uv.extensions.${fhirVersion.toLowerCase()}`;
  if (Object.hasOwn(packageVersionPins, baseName)) return undefined;
  const prefix = `${baseName}#`;
  let latest: string | undefined;
  for (const { entries } of sourceEntries) {
    for (const entry of entries) {
      if (!entry.name.startsWith(prefix)) continue;
      const version = entry.name.slice(prefix.length);
      if (version && (!latest || compareVersions(version, latest) > 0)) latest = version;
    }
  }
  return latest ? { baseName, version: latest } : undefined;
}

function isOlderExtensionsPack(
  packageName: string,
  latest: { baseName: string; version: string },
): boolean {
  if (packageName === latest.baseName) return true;
  const prefix = `${latest.baseName}#`;
  return packageName.startsWith(prefix) && packageName.slice(prefix.length) !== latest.version;
}

interface CanonicalRequest {
  targetUrl: string;
  targetVersion: string | undefined;
  resourceType: string;
  fhirVersion: 'R4' | 'R5' | 'R6';
  packageVersionPins: Record<string, string>;
  indexCache: PackageProfileIndexCache;
  selectedCorePackageId?: string;
}

const FIND_IN_PACKAGES_CONCURRENCY = 8;

async function findInPackages(
  source: string,
  entries: Array<{ name: string }>,
  accepts: (packageName: string) => boolean,
  request: CanonicalRequest,
): Promise<LocalProfileMatch | null> {
  const { targetUrl, targetVersion, resourceType, fhirVersion, packageVersionPins, indexCache } = request;
  const eligible = entries.filter(
    entry => matchesPackageVersionPin(entry.name, packageVersionPins) && accepts(entry.name),
  );
  if (eligible.length === 0) return null;

  let sourceMatch: IndexedProfile | null = null;
  let sourceMatchDirectory = "";
  const exactShortCircuit = Boolean(targetVersion && !isPartialCanonicalVersion(targetVersion, fhirVersion));

  for (let offset = 0; offset < eligible.length; offset += FIND_IN_PACKAGES_CONCURRENCY) {
    const chunk = eligible.slice(offset, offset + FIND_IN_PACKAGES_CONCURRENCY);
    const evaluated = await Promise.all(chunk.map(async entry => {
      const contentDirectories = await resolvePackageContentDirectories(source, entry.name);
      const hits: Array<{ packagePath: string; exact: IndexedProfile | null; unversioned: IndexedProfile | null }> = [];
      for (const packagePath of contentDirectories) {
        try {
          if (!await packageIndexMayContainCanonical(packagePath, targetUrl, indexCache)) continue;
          const index = await loadProfilesForCanonical(packagePath, entry.name, targetUrl, indexCache)
            ?? await loadPackageProfileIndex(packagePath, entry.name, resourceType, indexCache);
          const exact = selectExactProfile(index, targetUrl, targetVersion, fhirVersion, packageVersionPins);
          const unversioned = !targetVersion && !exact
            ? selectUnversionedCandidate(index, targetUrl, fhirVersion, packageVersionPins)
            : null;
          if (exact || unversioned) hits.push({ packagePath, exact, unversioned });
        } catch (error) {
          reportUnreadablePackageStore('SDLoader', packagePath, error);
        }
      }
      return { name: entry.name, hits };
    }));

    for (const { name, hits } of evaluated) {
      for (const { packagePath, exact, unversioned } of hits) {
        if (exact) {
          if (exactShortCircuit) {
            return {
              sd: exact.sd,
              packageName: name,
              packageDirectory: packagePath,
              filename: exact.sourceName.slice(name.length + 1),
              sha256: exact.sha256,
            };
          }
          const selected: IndexedProfile | null = selectBetterUnversionedProfile(sourceMatch, exact);
          if (selected !== sourceMatch) sourceMatchDirectory = packagePath;
          sourceMatch = selected;
        }
        if (!targetVersion && !sourceMatch && unversioned) {
          sourceMatch = unversioned;
          sourceMatchDirectory = packagePath;
        }
      }
    }
  }
  if (!sourceMatch) return null;
  const packageName = sourceMatch.sourceName.split('/')[0];
  return {
    sd: sourceMatch.sd,
    packageName,
    packageDirectory: sourceMatchDirectory,
    filename: sourceMatch.sourceName.slice(packageName.length + 1),
    sha256: sourceMatch.sha256,
  };
}

async function resolvePackageContentDirectories(source: string, packageName: string): Promise<string[]> {
  const nested = path.join(source, packageName, 'package');
  try {
    if ((await fs.stat(nested)).isDirectory()) return [nested];
  } catch { /* fall back to legacy flat package layout */ }
  return [path.join(source, packageName)];
}

function matchesPackageVersionPin(packageName: string, packageVersionPins: Record<string, string>): boolean {
  const parsed = parsePackageName(packageName);
  if (!parsed) return false;
  const pinnedVersion = packageVersionPins[parsed.baseName];
  return pinnedVersion === undefined || parsed.version === pinnedVersion;
}

/**
 * StructureDefinition Loader - Package Configuration
 * 
 * Utilities for managing package download permissions.
 * Extracted from structure-definition-loader.ts to comply with global.mdc guidelines.
 */

/**
 * Parse allowed packages from environment variable
 */
export function parseAllowedPackages(): string[] {
  const envValue = process.env.FHIR_ALLOWED_PACKAGES;

  if (!envValue) {
    // Default: allow common packages
    return [
      'hl7.fhir.us.core',
      'hl7.fhir.us.qicore',
      'hl7.fhir.r4.core',
      'hl7.fhir.r5.core',
      'hl7.fhir.uv.sdc',
      'hl7.eu.*',
      'hl7.fhir.eu.*',
      'de.basisprofil.r4',
      'de.einwilligungsmanagement',
      'de.gematik.isik-basismodul',
      'kbv.basis',
      'kbv.ita.eau',
      'kbv.ita.for',
      'uk.core',
      'hl7.fhir.au.*',
      'hl7.fhir.ca.baseline'
    ];
  }

  // Special case: * = allow all
  if (envValue.trim() === '*') {
    return ['*'];
  }

  // Parse comma-separated list
  return envValue
    .split(',')
    .map(pkg => pkg.trim())
    .filter(pkg => pkg.length > 0);
}

/**
 * Check if a package is allowed to be downloaded
 */
export function isPackageAllowed(packageId: string, allowedPackages: string[]): boolean {
  // If '*' is in allowed list, allow all
  if (allowedPackages.includes('*')) {
    return true;
  }

  // Check exact match
  if (allowedPackages.includes(packageId)) {
    return true;
  }

  // Check prefix match (e.g., 'de.gematik.*' matches 'de.gematik.isik-basismodul')
  return allowedPackages.some(allowed => {
    if (allowed.endsWith('*')) {
      const prefix = allowed.slice(0, -1);
      return packageId.startsWith(prefix);
    }
    return false;
  });
}

/** Shared dependencies and cache ownership exposed to remote profile sources. */
export interface AutoDownloadSourceContext {
  registryClient: PackageRegistryClient;
  packageDownloader: PackageDownloader;
  allowedPackages: string[];
  packageVersionPins?: Record<string, string>;
  /** Explicit release-selected core package; never infer R4B from a mixed lock. */
  selectedCorePackageId?: string;
  packageSources: string[];
  cache: Map<string, StructureDefinition>;
  availableProfiles: Set<string>;
  /** Profile sources settings (optional - defaults to all enabled) */
  profileSourcesConfig?: ProfileSourcesConfig;
  /** FHIR version for package filtering (defaults to R4) */
  fhirVersion?: 'R4' | 'R5' | 'R6';
  /** Prevent late writes after the loader's resolution policy changes. */
  canCache?: () => boolean;
  packageProfileIndexCache?: PackageProfileIndexCache;
}

/** Sanitize and commit a remotely resolved profile to all canonical cache keys. */
export function cacheDownloadedProfile(
  url: string,
  profile: StructureDefinition,
  context: AutoDownloadSourceContext,
): StructureDefinition | null {
  const family = context.fhirVersion || 'R4';
  if (!profileMatchesCanonical(profile, url, family)) return null;
  const sanitized = sanitizeProfile(profile);
  if (context.canCache && !context.canCache()) return sanitized;
  const canonicals = new Set([
    url,
    sanitized.url,
    ...(sanitized.version ? [`${sanitized.url}|${sanitized.version}`] : []),
  ]);
  for (const canonical of canonicals) {
    context.cache.set(cacheKeyForProfile(canonical, family), sanitized);
    context.availableProfiles.add(canonical);
  }
  return sanitized;
}

/** Resolve a profile by detecting, installing, and reading its FHIR package. */
export async function tryPackageRegistrySource(
  url: string,
  context: AutoDownloadSourceContext,
  requestedFhirVersion: 'R4' | 'R5' | 'R6',
): Promise<StructureDefinition | null> {
  const packageId = await context.registryClient.detectPackageForProfile(url);
  if (!packageId) return null;
  if (!isPackageAllowed(packageId, context.allowedPackages)) {
    logger.warn(
      '[SDLoader] Package is not in allowed list',
      packageTargetMetadata(packageId),
    );
    return null;
  }

  const packageVersion = context.packageVersionPins?.[packageId] ?? getCanonicalVersion(url);
  const downloadResult = await context.packageDownloader.downloadAndInstall(packageId, packageVersion);
  if (!downloadResult.success) {
    logger.warn('[SDLoader] Package download failed');
    throw new Error('Profile package download failed');
  }

  if (!downloadResult.alreadyInstalled) {
    notifyPreparedPackageInstalled();
  }
  const profile = await withoutPackageCatalogPreparation(() => loadFromLocalCache(
    url,
    context.packageSources,
    requestedFhirVersion,
    {
      ...context.packageVersionPins,
      [downloadResult.packageId]: downloadResult.version,
    },
    context.packageProfileIndexCache,
    context.selectedCorePackageId,
  ));
  if (!profile) {
    logger.warn('[SDLoader] Profile still not found after downloading package', profileCanonicalMetadata(url));
    return null;
  }
  logger.info('[SDLoader] Profile loaded from package', profileCanonicalMetadata(url));
  return cacheDownloadedProfile(url, profile, context);
}

function getCanonicalVersion(url: string): string | undefined {
  const separatorIndex = url.indexOf('|');
  if (separatorIndex < 0) return undefined;
  const version = url.slice(separatorIndex + 1).trim();
  return version.length > 0 ? version : undefined;
}
