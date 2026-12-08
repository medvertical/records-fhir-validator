import { canonicalPinCacheKey } from '../package/canonical-pin-scope.js';
import { logger } from '../logger.js';
import type { FhirVersion } from './valueset-expansion-cache-key.js';
import type { ValueSet } from './valueset-types.js';
import { expandFiniteValueSet } from './finite-valueset-expansion.js';
import type { ValueSetPackageLoader } from './valueset-package-loader.js';
import { terminologyTargetMetadata } from '../utils/sensitive-logging-metadata.js';
import { codeSystemCanonicalCandidates } from './code-system-canonical-aliases.js';
import { v2YesNoAlternateSystem } from './v2-special-concepts.js';
import { BoundedLruCache } from '../cache/bounded-lru-cache.js';

export type TwoPhaseExpansionCoverage = 'complete' | 'partial' | 'none';

export interface TwoPhaseLookupResult {
  status: 'hit' | 'miss' | 'unknown';
  coverage: TwoPhaseExpansionCoverage;
  source: 'expansion' | 'compose' | 'none';
  codeCount: number;
  durationMs: number;
}

interface ExpansionBuildResult {
  codesBySystem: Map<string, Set<string>>;
  bareCodes: Set<string>;
  conceptCount: number;
  coverage: TwoPhaseExpansionCoverage;
  source: 'expansion' | 'compose' | 'none';
  valueSetVersion?: string;
}

interface CachedExpansion {
  codesBySystem: Map<string, Set<string>>;
  bareCodes: Set<string>;
  conceptCount: number;
  coverage: TwoPhaseExpansionCoverage;
  source: 'expansion' | 'compose' | 'none';
  valueSetVersion?: string;
}

export class TwoPhaseTerminologyExpansion {
  private readonly cache: BoundedLruCache<string, CachedExpansion>;
  private readonly pending = new Map<string, Promise<CachedExpansion>>();
  private readonly maxCachedCodesPerExpansion: number;
  private cacheRevision = 0;

  constructor(
    private packageLoader: ValueSetPackageLoader,
    maxCacheEntries = 256,
    maxCachedCodesPerExpansion = 100_000,
  ) {
    this.cache = new BoundedLruCache(maxCacheEntries);
    this.maxCachedCodesPerExpansion = normalizePositiveInteger(maxCachedCodesPerExpansion, 100_000);
  }

  clear(): void {
    this.cacheRevision++;
    this.cache.clear();
    this.pending.clear();
  }

  async lookup(
    code: string,
    system: string | undefined,
    valueSetUrl: string,
    fhirVersion?: FhirVersion,
  ): Promise<TwoPhaseLookupResult> {
    const startedAt = Date.now();
    const expansion = await this.getExpansion(valueSetUrl, fhirVersion);
    const durationMs = Date.now() - startedAt;

    if (expansion.coverage === 'none') {
      return {
        status: 'unknown',
        coverage: 'none',
        source: 'none',
        codeCount: 0,
        durationMs,
      };
    }

    let hit = false;
    if (system) {
      for (const candidate of codeSystemCanonicalCandidates(system)) {
        if (expansion.codesBySystem.get(candidate)?.has(code)) {
          hit = true;
          break;
        }
      }
      if (!hit) {
        const alternate = v2YesNoAlternateSystem(system, code, fhirVersion);
        if (alternate) {
          hit = expansion.codesBySystem.get(alternate)?.has(code) ?? false;
        }
      }
    } else {
      hit = expansion.bareCodes.has(code);
    }
    return {
      status: hit ? 'hit' : expansion.coverage === 'complete' ? 'miss' : 'unknown',
      coverage: expansion.coverage,
      source: expansion.source,
      codeCount: expansion.conceptCount,
      durationMs,
    };
  }

  getCompleteExpandedCodes(
    valueSetUrl: string,
    fhirVersion?: FhirVersion,
  ): { codes: Set<string>; valueSetVersion?: string } | undefined {
    const cacheKey = this.packageLoader.contextCacheKey?.(`${fhirVersion ?? 'any'}|${valueSetUrl}`)
      ?? canonicalPinCacheKey(`${fhirVersion ?? 'any'}|${valueSetUrl}`);
    const cached = this.cache.get(cacheKey);
    if (!cached || cached.coverage !== 'complete') return undefined;
    const codes = new Set<string>(cached.bareCodes);
    for (const [system, systemCodes] of cached.codesBySystem) {
      for (const code of systemCodes) {
        codes.add(`${system}|${code}`);
        const alternate = v2YesNoAlternateSystem(system, code, fhirVersion);
        if (alternate) codes.add(`${alternate}|${code}`);
      }
    }
    return { codes, valueSetVersion: cached.valueSetVersion };
  }

  private async getExpansion(valueSetUrl: string, fhirVersion?: FhirVersion): Promise<CachedExpansion> {
    const cacheKey = this.packageLoader.contextCacheKey?.(`${fhirVersion ?? 'any'}|${valueSetUrl}`) ?? canonicalPinCacheKey(`${fhirVersion ?? 'any'}|${valueSetUrl}`);
    const cached = this.cache.get(cacheKey);
    if (cached) return cached;

    const pending = this.pending.get(cacheKey);
    if (pending) return pending;

    const cacheRevision = this.cacheRevision;
    const request = this.buildAndCacheExpansion(
      cacheKey,
      valueSetUrl,
      fhirVersion,
      cacheRevision,
    ).finally(() => {
      if (this.pending.get(cacheKey) === request) this.pending.delete(cacheKey);
    });
    this.pending.set(cacheKey, request);
    return request;
  }

  private async buildAndCacheExpansion(
    cacheKey: string,
    valueSetUrl: string,
    fhirVersion: FhirVersion | undefined,
    cacheRevision: number,
  ): Promise<CachedExpansion> {
    const valueSet = typeof this.packageLoader.loadValueSetResource === 'function'
      ? await this.packageLoader.loadValueSetResource(valueSetUrl, fhirVersion)
      : null;
    const [requestedUrl, requestedVersion] = valueSetUrl.split('|');
    const matchesRequestedIdentity = Boolean(
      valueSet
      && valueSet.url === requestedUrl
      && (!requestedVersion || valueSet.version === requestedVersion),
    );
    const built = valueSet && matchesRequestedIdentity
      ? await this.buildExpansion(valueSet, new Set(), 0, fhirVersion)
      : {
          codesBySystem: new Map<string, Set<string>>(),
          bareCodes: new Set<string>(),
          conceptCount: 0,
          coverage: valueSet ? 'partial' as const : 'none' as const,
          source: 'none' as const,
        };

    if (
      this.cacheRevision === cacheRevision
      && built.conceptCount <= this.maxCachedCodesPerExpansion
    ) {
      this.cache.set(cacheKey, built);
    }
    if (built.coverage !== 'none') {
      logger.debug(
        '[TwoPhaseTerminology] Built local expansion',
        {
          ...terminologyTargetMetadata(valueSetUrl),
          coverage: built.coverage,
          codeCount: built.conceptCount,
          source: built.source,
        },
      );
    }
    return built;
  }

  private async buildExpansion(
    valueSet: ValueSet,
    visited: Set<string>,
    _depth: number,
    fhirVersion?: FhirVersion,
  ): Promise<ExpansionBuildResult> {
    let requiresAuthoritativePath = requiresInactiveCheck(valueSet) || requiresVersionedComposeCheck(valueSet);
    const result = await expandFiniteValueSet(valueSet, {
      valueSet: async reference => {
        const nested = typeof this.packageLoader.loadValueSetResource === 'function'
          ? await this.packageLoader.loadValueSetResource(reference, fhirVersion)
          : null;
        if (nested && (requiresInactiveCheck(nested) || requiresVersionedComposeCheck(nested))) {
          requiresAuthoritativePath = true;
        }
        return nested;
      },
      codeSystem: (system, version) =>
        typeof this.packageLoader.loadCodeSystemForValueSet === 'function'
          ? this.packageLoader.loadCodeSystemForValueSet(valueSet, system, fhirVersion, version)
          : typeof this.packageLoader.loadCodeSystem === 'function'
            ? this.packageLoader.loadCodeSystem(system, fhirVersionToMajor(fhirVersion), version)
            : Promise.resolve(null),
    }, this.maxCachedCodesPerExpansion, visited);
    const codesBySystem = new Map<string, Set<string>>();
    const bareCodes = new Set<string>();
    for (const concept of result.concepts) {
      if (concept.system != null) {
        let systemCodes = codesBySystem.get(concept.system);
        if (!systemCodes) {
          systemCodes = new Set<string>();
          codesBySystem.set(concept.system, systemCodes);
        }
        systemCodes.add(concept.code);
      }
      bareCodes.add(concept.code);
    }
    const coverage: TwoPhaseExpansionCoverage = requiresAuthoritativePath && result.coverage === 'complete'
      ? 'partial'
      : result.coverage;
    return {
      codesBySystem,
      bareCodes,
      conceptCount: result.concepts.length,
      coverage,
      source: result.concepts.length || coverage === 'complete' ? result.source : 'none',
      valueSetVersion: valueSet.version,
    };
  }
}

function requiresVersionedComposeCheck(valueSet: ValueSet): boolean {
  const entries = [...(valueSet.compose?.include ?? []), ...(valueSet.compose?.exclude ?? [])];
  return entries.some(entry => Boolean(entry.version) || Boolean(entry.system?.includes('|')));
}

function requiresInactiveCheck(valueSet: ValueSet): boolean {
  return valueSet.compose?.inactive !== undefined
    || hasInactiveExpansionEntry(valueSet.expansion?.contains);
}

function hasInactiveExpansionEntry(
  contains: ReadonlyArray<{ inactive?: boolean; contains?: ReadonlyArray<{ inactive?: boolean; contains?: unknown[] }> }> | undefined,
  depth = 0,
): boolean {
  if (!Array.isArray(contains) || depth > 30) return false;
  for (const entry of contains) {
    if (entry.inactive === true) return true;
    if (entry.contains && hasInactiveExpansionEntry(entry.contains as typeof contains, depth + 1)) return true;
  }
  return false;
}

function normalizePositiveInteger(value: number, fallback: number): number {
  return Number.isFinite(value) && value > 0
    ? Math.max(1, Math.trunc(value))
    : fallback;
}

function fhirVersionToMajor(fhirVersion?: FhirVersion): string | undefined {
  if (fhirVersion === 'R4') return '4';
  if (fhirVersion === 'R5') return '5';
  if (fhirVersion === 'R6') return '6';
  return undefined;
}
