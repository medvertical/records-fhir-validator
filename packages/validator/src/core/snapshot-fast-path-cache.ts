import { copyProfilePackageProvenance } from '../package/canonical-pin-provenance.js';
import { currentPreparedPackageBasis } from './package-catalog-preparation.js';
import { capturedValidationDependencyBasis } from '../validation-dependency-snapshot.js';
import {
  preparedProfileBasis,
  preparedProfileDefinitionKey,
  profileDefinitionMetadataKey,
} from './prepared-profile-definitions.js';
import { BoundedLruCache } from '../cache/bounded-lru-cache.js';
import { cloneSnapshotElements } from './snapshot-type-profile-authority.js';
import { ProfileReferenceUnavailableError, type ProfileReferenceSource } from './profile-reference-authority.js';
import type { ElementDefinition, StructureDefinition } from './structure-definition-types.js';

export interface FastVerifyTypeDependency {
  url: string;
  definer: ProfileReferenceSource;
  recursionKey: string;
  expectedKey: string | null;
}

interface FastVerifyEntry {
  cacheKey: string;
  basisKey: string;
  typeDeps: FastVerifyTypeDependency[];
}

interface VerifiedBasisEntry {
  elements: ElementDefinition[];
  resultKey: string;
}

export interface VerifiedBasisOutcome {
  elements: ElementDefinition[];
  resultKey?: string;
  basisVerified: boolean;
}

const DEFAULT_VERIFIED_BASIS_MAX_ENTRIES = 1024;
const sharedVerifiedBasisCache = new WeakMap<object, BoundedLruCache<string, VerifiedBasisEntry>>();
const sharedVerifiedBasisInFlight = new WeakMap<object, Map<string, Promise<VerifiedBasisOutcome>>>();

/**
 * Two-tier fast path for SnapshotGenerator:
 * - Tier 1 skips base/type loading inside a verified preparation or dependency basis
 *   and shares/coalesces across all SnapshotGenerator instances within that basis.
 * - Tier 2 skips intermediate merges and full-snapshot JSON hashing once base/type keys match.
 */
export class SnapshotFastPathCache {
  private readonly fastVerifyCache: BoundedLruCache<string, FastVerifyEntry>;
  private readonly maxEntries: number;

  constructor(maxEntries: number) {
    this.maxEntries = Math.max(1, Math.trunc(maxEntries));
    this.fastVerifyCache = new BoundedLruCache<string, FastVerifyEntry>(this.maxEntries);
  }

  getVerifiedBasisHit(
    verifiedBasis: object,
    basisCacheKey: string,
  ): { elements: ElementDefinition[]; resultKey: string } | undefined {
    const hit = sharedVerifiedBasisCache.get(verifiedBasis)?.get(basisCacheKey);
    return hit ? { elements: cloneSnapshotElements(hit.elements), resultKey: hit.resultKey } : undefined;
  }

  storeVerifiedBasisHit(
    verifiedBasis: object,
    basisCacheKey: string,
    elements: ElementDefinition[],
    resultKey: string,
  ): void {
    if (activeVerifiedBasis() !== verifiedBasis) return;
    let cache = sharedVerifiedBasisCache.get(verifiedBasis);
    if (!cache) {
      cache = new BoundedLruCache<string, VerifiedBasisEntry>(
        Math.max(this.maxEntries, DEFAULT_VERIFIED_BASIS_MAX_ENTRIES),
      );
      sharedVerifiedBasisCache.set(verifiedBasis, cache);
    }
    cache.set(basisCacheKey, { elements: cloneSnapshotElements(elements), resultKey });
  }

  async coalesceVerifiedBasis(
    verifiedBasis: object,
    basisCacheKey: string,
    compute: () => Promise<VerifiedBasisOutcome>,
  ): Promise<VerifiedBasisOutcome> {
    let pendingMap = sharedVerifiedBasisInFlight.get(verifiedBasis);
    if (!pendingMap) {
      pendingMap = new Map();
      sharedVerifiedBasisInFlight.set(verifiedBasis, pendingMap);
    }
    const existing = pendingMap.get(basisCacheKey);
    if (existing) {
      const outcome = await existing;
      return { ...outcome, elements: cloneSnapshotElements(outcome.elements) };
    }
    const promise = compute().finally(() => {
      if (pendingMap.get(basisCacheKey) === promise) {
        pendingMap.delete(basisCacheKey);
      }
    });
    pendingMap.set(basisCacheKey, promise);
    const outcome = await promise;
    return { ...outcome, elements: cloneSnapshotElements(outcome.elements) };
  }

  setFastVerify(fastVerifyKey: string, cacheKey: string, basisKey: string, typeDeps: FastVerifyTypeDependency[]): void {
    this.fastVerifyCache.set(fastVerifyKey, { cacheKey, basisKey, typeDeps });
  }

  async verifyFastPath(
    fastVerifyKey: string,
    loadTypeProfile: (dep: FastVerifyTypeDependency) => Promise<StructureDefinition | null>,
    resolveTypeOutcome: (
      profile: StructureDefinition,
      recursionKey: string,
    ) => Promise<{ resultKey?: string; basisVerified: boolean }>,
    getSnapshot: (cacheKey: string) => ElementDefinition[] | undefined,
  ): Promise<{ elements: ElementDefinition[]; basisKey: string; typeDepsBasisVerified: boolean } | undefined> {
    const entry = this.fastVerifyCache.get(fastVerifyKey);
    if (!entry) return undefined;
    let typeDepsBasisVerified = true;
    for (const dep of entry.typeDeps) {
      try {
        const profile = await loadTypeProfile(dep);
        if (dep.expectedKey === null) {
          if (profile !== null) return undefined;
          typeDepsBasisVerified = false;
          continue;
        }
        if (!profile) return undefined;
        const outcome = await resolveTypeOutcome(profile, dep.recursionKey);
        if (outcome.resultKey !== dep.expectedKey) return undefined;
        if (!outcome.basisVerified) typeDepsBasisVerified = false;
      } catch (error: unknown) {
        if (error instanceof ProfileReferenceUnavailableError) throw error;
        return undefined;
      }
    }
    const cachedSnapshot = getSnapshot(entry.cacheKey);
    if (!cachedSnapshot) {
      this.fastVerifyCache.delete(fastVerifyKey);
      return undefined;
    }
    return { elements: cachedSnapshot, basisKey: entry.basisKey, typeDepsBasisVerified };
  }

  clear(): void {
    this.fastVerifyCache.clear();
    const basis = activeVerifiedBasis();
    if (basis) {
      sharedVerifiedBasisCache.delete(basis);
      sharedVerifiedBasisInFlight.delete(basis);
    }
  }
}

export function activeVerifiedBasis(): object | undefined {
  return capturedValidationDependencyBasis() ?? currentPreparedPackageBasis();
}

export function isBasisVerifiedProfile(profile: StructureDefinition): boolean {
  if (capturedValidationDependencyBasis()) return true;
  const preparedBasis = currentPreparedPackageBasis();
  return preparedBasis !== undefined && preparedProfileBasis(profile) === preparedBasis;
}

export function profileKeyOf(profile: StructureDefinition): string | undefined {
  return preparedProfileDefinitionKey(profile) ?? profileDefinitionMetadataKey(profile);
}

export function freezeDefiner(source: ProfileReferenceSource): ProfileReferenceSource {
  const copied: ProfileReferenceSource = { url: source.url, version: source.version };
  copyProfilePackageProvenance(source, copied);
  return Object.freeze(copied);
}
