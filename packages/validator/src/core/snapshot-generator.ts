import { createHash } from 'node:crypto';
import { activeVerifiedBasis, cloneSnapshotElements, freezeDefiner, isBasisVerifiedProfile, profileDefinitionSourceKey, profileKeyOf, ProfileReferenceUnavailableError, profileResolutionOwnerKey, qualifyInheritedContentReferences, recordSnapshotTypeSources, SnapshotFastPathCache, snapshotTargetProfileSource, snapshotTypeProfileKey, snapshotTypeRecursionKey, snapshotTypeSource, type FastVerifyTypeDependency } from './profile-reference-package-inventory.js';
import { profileMatchesCanonical } from './sd-loader-filesystem.js';
import { SnapshotElementMerger } from './snapshot-element-merger.js';
import { StructureDefinitionLoader } from './structure-definition-loader.js';
import type { ElementDefinition, StructureDefinition } from './structure-definition-types.js';
import { logger } from '../logger.js';
import { profileCanonicalMetadata, validationFailureMetadata } from '../utils/sensitive-logging-metadata.js';

/** Bounded insertion-ordered cache for generated profile snapshots. */
export class SnapshotCache {
  private readonly entries = new Map<string, ElementDefinition[]>();
  private readonly maxEntries: number;

  constructor(maxEntries = 1024) {
    this.maxEntries = Math.max(1, Math.trunc(maxEntries));
  }

  get(key: string): ElementDefinition[] | undefined {
    const elements = this.entries.get(key);
    return elements && cloneSnapshotElements(elements);
  }

  set(key: string, snapshot: ElementDefinition[]): void {
    this.entries.delete(key);
    while (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
    }
    this.entries.set(key, cloneSnapshotElements(snapshot));
  }

  clear(): void {
    this.entries.clear();
  }

  evict(profileUrl: string): boolean {
    let deleted = this.entries.delete(profileUrl);
    const prefix = `${profileUrl}|`;
    for (const key of [...this.entries.keys()]) {
      if (key.startsWith(prefix)) deleted = this.entries.delete(key) || deleted;
    }
    return deleted;
  }

  stats(): { size: number; profiles: string[] } {
    return { size: this.entries.size, profiles: [...this.entries.keys()] };
  }

  keyFor(profile: StructureDefinition, ownerKey?: string, requestedFamily?: 'R4' | 'R5' | 'R6', basisKey?: string): string {
    const version = (profile as { version?: string }).version ?? 'unversioned';
    const fhirVersion = requestedFamily ?? profile.fhirVersion ?? 'fhir-any';
    const source = profileDefinitionSourceKey(profile);
    return `${profile.url}|${version}|${fhirVersion}${source ? `|${source}` : ''}${ownerKey ? `|owner:${ownerKey}` : ''}${basisKey ? `|basis:${basisKey}` : ''}`;
  }
}

export interface SnapshotGenerationOptions {
  includeBaseElements?: boolean;
  applyConstraints?: boolean;
  cacheResults?: boolean;
  /** Rebuild constraints from the differential and require an effective snapshot. */
  requireComplete?: boolean;
  /**
   * Release whose core definitions the base profile is resolved from. Without
   * it every base resolved as R4, so a profile validated under R5 inherited R4
   * cardinality — `Encounter.class` is `1..1` in R4 and `0..*` in R5.
   */
  fhirVersion?: 'R4' | 'R5' | 'R6';
}

export interface SnapshotGenerationResult { elements: ElementDefinition[]; resultKey?: string; ownerKey: string }
interface GenerationOutcome { elements: ElementDefinition[]; resultKey?: string; basisVerified: boolean; ownerKey?: string }
class SnapshotBasisUnavailableError extends Error {}

const sharedSnapshotGenerators = new WeakMap<StructureDefinitionLoader, SnapshotGenerator>();

export function registerSharedSnapshotGenerator(sdLoader: StructureDefinitionLoader, generator: SnapshotGenerator): void {
  if (typeof sdLoader === 'object' && sdLoader !== null) sharedSnapshotGenerators.set(sdLoader, generator);
}

export function getOrCreateSharedSnapshotGenerator(sdLoader: StructureDefinitionLoader): SnapshotGenerator {
  let generator = sharedSnapshotGenerators.get(sdLoader);
  if (!generator) {
    generator = new SnapshotGenerator(sdLoader);
    if (typeof sdLoader === 'object' && sdLoader !== null) sharedSnapshotGenerators.set(sdLoader, generator);
  }
  return generator;
}

export class SnapshotGenerator {
  private sdLoader: StructureDefinitionLoader;
  private readonly snapshotCache: SnapshotCache;
  private readonly fastPaths: SnapshotFastPathCache;
  private readonly elementMerger = new SnapshotElementMerger();

  constructor(sdLoader: StructureDefinitionLoader, maxCacheEntries: number = 1024) {
    this.sdLoader = sdLoader;
    this.snapshotCache = new SnapshotCache(maxCacheEntries);
    this.fastPaths = new SnapshotFastPathCache(maxCacheEntries);
  }

  async generateSnapshot(profileSD: StructureDefinition, options: SnapshotGenerationOptions = {}): Promise<ElementDefinition[]> {
    return (await this.generate(profileSD, options, new Set())).elements;
  }

  async generateSnapshotWithKey(profileSD: StructureDefinition, options: SnapshotGenerationOptions = {}): Promise<SnapshotGenerationResult> {
    const outcome = await this.generate(profileSD, options, new Set());
    return {
      elements: outcome.elements,
      resultKey: outcome.resultKey,
      ownerKey: outcome.ownerKey ?? profileResolutionOwnerKey(this.sdLoader.getDependencyCaptureScope?.()),
    };
  }

  /**
   * `expanding` holds the type profiles this generation is already inside,
   * so a profile reached through itself stops; concurrent generations keep
   * their own, or one would cache another's unexpanded result.
   */
  private async generate(
    profileSD: StructureDefinition,
    options: SnapshotGenerationOptions,
    expanding: ReadonlySet<string>,
  ): Promise<GenerationOutcome> {
    const owner = this.sdLoader.getDependencyCaptureScope?.();
    const ownerKey = profileResolutionOwnerKey(owner);
    const cacheResults = options.cacheResults !== false;
    const family = options.fhirVersion ?? 'R4';
    const applyConstraints = options.applyConstraints !== false;
    const strict = options.requireComplete === true;
    const rebuild = strict && Boolean(profileSD.differential?.element?.length) && profileSD.derivation !== 'specialization';
    try {
      if (!rebuild && profileSD.snapshot?.element?.length) {
        recordSnapshotTypeSources(profileSD.snapshot.element, profileSD);
        logger.debug('[SnapshotGenerator] Snapshot already exists', profileCanonicalMetadata(profileSD.url));
        return {
          elements: profileSD.snapshot.element,
          resultKey: profileKeyOf(profileSD),
          basisVerified: isBasisVerifiedProfile(profileSD),
        };
      }

      const verifiedBasis = activeVerifiedBasis();
      const profileKey = (cacheResults || verifiedBasis) ? profileKeyOf(profileSD) : undefined;
      const expandingKey = expanding.size > 0 ? [...expanding].sort() : undefined;
      const basisCacheKey = verifiedBasis && profileKey
        ? JSON.stringify([profileSD.url, profileKey, ownerKey, family, applyConstraints, strict, expandingKey])
        : undefined;
      if (verifiedBasis && basisCacheKey) {
        const hit = this.fastPaths.getVerifiedBasisHit(verifiedBasis, basisCacheKey);
        if (hit) return { elements: hit.elements, resultKey: hit.resultKey, basisVerified: true, ownerKey };
        const coalesced = await this.fastPaths.coalesceVerifiedBasis(verifiedBasis, basisCacheKey, () =>
          this.generateUncached(
            profileSD, options, expanding, owner, ownerKey, cacheResults, family, applyConstraints,
            verifiedBasis, profileKey, expandingKey, basisCacheKey,
          ));
        return { ...coalesced, ownerKey };
      }

      const generated = await this.generateUncached(
        profileSD, options, expanding, owner, ownerKey, cacheResults, family, applyConstraints,
        verifiedBasis, profileKey, expandingKey, basisCacheKey,
      );
      return { ...generated, ownerKey };
    } catch (error: unknown) {
      if (strict || error instanceof ProfileReferenceUnavailableError) throw error;
      logger.error(
        '[SnapshotGenerator] Snapshot generation failed',
        validationFailureMetadata(error),
      );
      return { elements: profileSD.differential?.element || [], basisVerified: false };
    }
  }

  private async generateUncached(
    profileSD: StructureDefinition, options: SnapshotGenerationOptions, expanding: ReadonlySet<string>,
    owner: object | undefined, ownerKey: string, cacheResults: boolean, family: 'R4' | 'R5' | 'R6',
    applyConstraints: boolean, verifiedBasis: object | undefined, profileKey: string | undefined,
    expandingKey: string[] | undefined, basisCacheKey: string | undefined,
  ): Promise<GenerationOutcome> {
    const strict = options.requireComplete === true;
    const baseProfile = await this.loadBaseProfile(profileSD, options.fhirVersion);
    if (!baseProfile || (strict && !profileMatchesCanonical(baseProfile, profileSD.baseDefinition ?? '', family))) {
      if (strict) throw new SnapshotBasisUnavailableError('Base profile unavailable');
      logger.warn('[SnapshotGenerator] No base profile found; using differential', profileCanonicalMetadata(profileSD.url));
      return { elements: profileSD.differential?.element || [], basisVerified: false };
    }

    let baseSnapshot = baseProfile.snapshot?.element || [];
    let baseResultKey: string | undefined;
    let baseBasisVerified = isBasisVerifiedProfile(baseProfile);
    if (strict || (baseSnapshot.length === 0 && (baseProfile.differential || baseProfile.baseDefinition))) {
      const baseKey = snapshotTypeRecursionKey(baseProfile.url, baseProfile, family);
      if (expanding.has(baseKey) || expanding.size >= 64) {
        throw new SnapshotBasisUnavailableError('Base profile chain did not terminate');
      }
      const generatedBase = await this.generate(baseProfile, options, new Set([...expanding, baseKey]));
      baseSnapshot = generatedBase.elements;
      baseResultKey = generatedBase.resultKey;
      baseBasisVerified = baseBasisVerified && generatedBase.basisVerified;
    } else {
      baseResultKey = cacheResults ? profileKeyOf(baseProfile) : undefined;
    }

    const fastVerifyKey = !strict && cacheResults && profileKey && baseResultKey
      ? JSON.stringify([profileSD.url, profileKey, ownerKey, family, applyConstraints, baseResultKey, expandingKey])
      : undefined;
    if (fastVerifyKey) {
      const fastHit = await this.fastPaths.verifyFastPath(
        fastVerifyKey,
        dep => this.sdLoader.loadReferencedProfile(dep.url, dep.definer, family),
        (profile, recursionKey) => this.generate(profile, options, new Set([...expanding, recursionKey])),
        key => this.snapshotCache.get(key),
      );
      if (fastHit) {
        const allBasisVerified = baseBasisVerified && fastHit.typeDepsBasisVerified;
        if (verifiedBasis && basisCacheKey && allBasisVerified && owner === this.sdLoader.getDependencyCaptureScope?.()) {
          this.fastPaths.storeVerifiedBasisHit(verifiedBasis, basisCacheKey, fastHit.elements, fastHit.basisKey);
        }
        return { elements: fastHit.elements, resultKey: fastHit.basisKey, basisVerified: allBasisVerified };
      }
    }

    logger.info('[SnapshotGenerator] Generating snapshot', profileCanonicalMetadata(profileSD.url));

    const differential = this.elementMerger.normalizeDifferential(profileSD.differential?.element || []);
    const qualifiedBaseSnapshot = qualifyInheritedContentReferences(baseSnapshot, baseProfile.url, profileSD);
    recordSnapshotTypeSources(qualifiedBaseSnapshot, baseProfile);
    recordSnapshotTypeSources(differential, profileSD);
    const effectiveElements = this.elementMerger.merge(qualifiedBaseSnapshot, differential, false);
    const { profiles: typeProfiles, deps: typeDeps, complete: typeDepsComplete, basisVerified: typeDepsBasisVerified } =
      await this.loadTypeProfiles(effectiveElements, differential, options, profileSD, expanding);
    const allBasisVerified = baseBasisVerified && typeDepsBasisVerified;
    const sources = (elements: readonly ElementDefinition[], fallback: StructureDefinition) => [...new Set(elements.flatMap(element =>
      (element.type ?? []).flatMap(type => [
        snapshotTypeRecursionKey('', snapshotTypeSource(type, fallback), family),
        snapshotTypeRecursionKey('', snapshotTargetProfileSource(type, fallback), family),
      ])))];
    // A stable host installation does not attest unchanged parent/type-profile bytes.
    const needBasisKey = cacheResults || Boolean(verifiedBasis && basisCacheKey && allBasisVerified);
    const basisKey = needBasisKey ? createHash('sha256').update(JSON.stringify([
      profileSD, profileDefinitionSourceKey(baseProfile), baseSnapshot, differential, [...typeProfiles], applyConstraints,
      sources(baseSnapshot, baseProfile), sources(differential, profileSD),
      [...typeProfiles.values()].flatMap(elements => sources(elements, profileSD)),
    ])).digest('hex') : undefined;
    const cacheKey = cacheResults ? this.snapshotCache.keyFor(profileSD, ownerKey, family, basisKey) : undefined;
    const cachedSnapshot = cacheKey ? this.snapshotCache.get(cacheKey) : undefined;
    if (cachedSnapshot) {
      this.rememberFastPaths(owner, cacheKey, basisKey, fastVerifyKey, typeDepsComplete ? typeDeps : undefined,
        verifiedBasis, basisCacheKey, allBasisVerified, cachedSnapshot);
      return { elements: cachedSnapshot, resultKey: basisKey, basisVerified: allBasisVerified };
    }
    const snapshot = this.elementMerger.merge(qualifiedBaseSnapshot, differential, applyConstraints, typeProfiles);

    if (owner === this.sdLoader.getDependencyCaptureScope?.()) {
      if (cacheKey) this.snapshotCache.set(cacheKey, snapshot);
      this.rememberFastPaths(owner, cacheKey, basisKey, fastVerifyKey, typeDepsComplete ? typeDeps : undefined,
        verifiedBasis, basisCacheKey, allBasisVerified, snapshot);
    }

    logger.info('[SnapshotGenerator] Snapshot generated', {
      ...profileCanonicalMetadata(profileSD.url),
      elementCount: snapshot.length,
    });
    return { elements: snapshot, resultKey: basisKey, basisVerified: allBasisVerified };
  }

  private rememberFastPaths(
    owner: object | undefined, cacheKey: string | undefined, basisKey: string | undefined,
    fastVerifyKey: string | undefined, typeDeps: FastVerifyTypeDependency[] | undefined,
    verifiedBasis: object | undefined, basisCacheKey: string | undefined, allBasisVerified: boolean,
    snapshot: ElementDefinition[],
  ): void {
    if (owner !== this.sdLoader.getDependencyCaptureScope?.()) return;
    if (cacheKey && basisKey && fastVerifyKey && typeDeps) {
      this.fastPaths.setFastVerify(fastVerifyKey, cacheKey, basisKey, typeDeps);
    }
    if (verifiedBasis && basisCacheKey && basisKey && allBasisVerified) {
      this.fastPaths.storeVerifiedBasisHit(verifiedBasis, basisCacheKey, snapshot, basisKey);
    }
  }

  /**
   * The snapshots of the profiled types the differential walks into, which
   * the merge hangs below the constrained element.
   */
  private async loadTypeProfiles(
    elements: ElementDefinition[],
    differential: ElementDefinition[],
    options: SnapshotGenerationOptions,
    source: StructureDefinition,
    expanding: ReadonlySet<string>,
  ): Promise<{
    profiles: Map<string, ElementDefinition[]>;
    deps: FastVerifyTypeDependency[];
    complete: boolean;
    basisVerified: boolean;
  }> {
    const touchedInDifferential = (element: ElementDefinition) => {
      const id = element.id ?? element.path;
      return Boolean(id && differential.some(entry => {
        const entryId = entry.id ?? entry.path ?? '';
        return entryId === id || entryId.startsWith(`${id}.`);
      }));
    };
    const profiles = new Map<string, ElementDefinition[]>();
    const deps: FastVerifyTypeDependency[] = [];
    let complete = true;
    let basisVerified = true;
    const family = options.fhirVersion ?? 'R4';
    for (const element of elements) {
      const key = snapshotTypeProfileKey(element);
      const type = element.type?.[0];
      const url = type?.profile?.[0];
      if (!key || !type || !url || !element.path?.includes('.') || !touchedInDifferential(element)) continue;
      const definer = snapshotTypeSource(type, source);
      const recursionKey = snapshotTypeRecursionKey(url, definer, family);
      const [canonical, edition] = url.split('|');
      if ((canonical === definer.url && (!edition || edition === definer.version)) || expanding.has(recursionKey) || expanding.size >= 64) {
        if (options.requireComplete) throw new SnapshotBasisUnavailableError('Type profile chain did not terminate');
        continue;
      }
      try {
        const profile = await this.sdLoader.loadReferencedProfile(url, definer, family);
        if (profile && (!options.requireComplete || profileMatchesCanonical(profile, url, family))) {
          const generated = await this.generate(profile, options, new Set([...expanding, recursionKey]));
          profiles.set(key, generated.elements);
          if (generated.resultKey) {
            deps.push({ url, definer: freezeDefiner(definer), recursionKey, expectedKey: generated.resultKey });
          } else {
            complete = false;
          }
          if (!generated.basisVerified) basisVerified = false;
        } else {
          if (options.requireComplete) throw new SnapshotBasisUnavailableError('Type profile unavailable');
          deps.push({ url, definer: freezeDefiner(definer), recursionKey, expectedKey: null });
          basisVerified = false;
        }
      } catch (error: unknown) {
        if (options.requireComplete || error instanceof ProfileReferenceUnavailableError) throw error;
        complete = false;
        basisVerified = false;
        // An unreadable type profile leaves the element as its base defines it.
      }
    }
    return { profiles, deps, complete, basisVerified };
  }

  private async loadBaseProfile(profileSD: StructureDefinition, fhirVersion: 'R4' | 'R5' | 'R6' = 'R4'): Promise<StructureDefinition | null> {
    if (!profileSD.baseDefinition) return null;
    try {
      logger.debug('[SnapshotGenerator] Loading base profile', profileCanonicalMetadata(profileSD.baseDefinition));
      return await this.sdLoader.loadReferencedProfile(profileSD.baseDefinition, profileSD, fhirVersion);
    } catch (error: unknown) {
      if (error instanceof ProfileReferenceUnavailableError) throw error;
      logger.warn('[SnapshotGenerator] Base profile load failed', validationFailureMetadata(error));
      return null;
    }
  }

  clearCache(): void {
    this.snapshotCache.clear();
    this.fastPaths.clear();
    logger.debug('[SnapshotGenerator] Cache cleared');
  }

  evict(profileUrl: string): boolean {
    this.fastPaths.clear();
    return this.snapshotCache.evict(profileUrl);
  }

  getCacheStats(): { size: number; profiles: string[] } {
    return this.snapshotCache.stats();
  }
}
