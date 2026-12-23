import { BoundedLruCache } from '../cache/bounded-lru-cache.js';
import { logger } from '../logger.js';
import { canonicalPinCacheKey } from '../package/canonical-pin-context.js';
import { terminologyTargetMetadata } from '../utils/sensitive-logging-metadata.js';
import { codeSystemCanonicalCandidates, codeSystemIdentitiesEquivalent, normalizeCodeSystemIdentity } from './code-system-validation-evidence.js';
import type { FhirVersion } from './terminology-server-capabilities-probe.js';
import { v2YesNoAlternateSystem } from './valueset-package-expansion.js';
import type { ValueSetPackageLoader } from './valueset-package-loader.js';
import { createConceptFilterEvaluator, hasUnknownTerminologyModifiers, isImmutableTerminologyObject, supportsLocalFilter } from './valueset-package-search.js';
import type { CodeSystem, TerminologyResolutionConfig, ValueSet, ValueSetComposeInclude, ValueSetExpansionContains } from './valueset-types.js';

const record = (value: unknown): Record<string, unknown> | undefined => value && typeof value === 'object' && !Array.isArray(value)
  ? value as Record<string, unknown> : undefined;
const optionalText = (value: unknown) => value === undefined || typeof value === 'string' && value.length > 0;
const authorityCache = new WeakMap<object, Map<string, string | undefined>>();

/** A typed loader result still needs a trustworthy finite-set shape before absence can prove invalidity. */
export function finiteTerminologyAuthorityFailure(input: unknown, kind: 'CodeSystem' | 'ValueSet' | 'expansion', limit: number): string | undefined {
  const source = record(input);
  if (!source) return 'terminology-invalid-shape';
  if (isImmutableTerminologyObject(source)) {
    let byKey = authorityCache.get(source);
    const cacheKey = `${kind}:${limit}`;
    if (byKey?.has(cacheKey)) return byKey.get(cacheKey);
    const result = computeFiniteTerminologyAuthorityFailure(source, kind, limit);
    if (!byKey) {
      byKey = new Map();
      authorityCache.set(source, byKey);
    }
    byKey.set(cacheKey, result);
    return result;
  }
  return computeFiniteTerminologyAuthorityFailure(source, kind, limit);
}

function computeFiniteTerminologyAuthorityFailure(
  source: Record<string, unknown>,
  kind: 'CodeSystem' | 'ValueSet' | 'expansion',
  limit: number,
): string | undefined {
  if (hasUnknownTerminologyModifiers(source)) return 'terminology-modifiers-unsupported';
  if (!validExtensions(source.extension) || !validMetadataTags(source.meta)) return 'terminology-invalid-shape';
  if (kind === 'expansion' && source.parameter !== undefined && (!Array.isArray(source.parameter)
    || source.parameter.some(raw => {
      const parameter = record(raw);
      return !parameter || typeof parameter.name !== 'string' || hasUnknownTerminologyModifiers(parameter)
        || parameter.valueString !== undefined && typeof parameter.valueString !== 'string'
        || parameter.valueBoolean !== undefined && typeof parameter.valueBoolean !== 'boolean';
    }))) return 'terminology-invalid-shape';
  if (!Number.isSafeInteger(limit) || limit <= 0) return 'terminology-shape-budget';
  if (kind === 'CodeSystem' && (typeof source.url !== 'string' || !source.url || !optionalText(source.version)
    || ['caseSensitive', 'compositional'].some(key => source[key] !== undefined && typeof source[key] !== 'boolean'))) return 'terminology-invalid-shape';
  const tree = kind === 'CodeSystem' ? source.concept : kind === 'expansion' ? source.contains : undefined;
  if (tree !== undefined) {
    const failure = checkConceptTree(tree, kind === 'CodeSystem' ? 'concept' : 'contains', limit);
    if (failure) return failure;
  }
  if (kind !== 'ValueSet') return undefined;
  if (!optionalText(source.url) || !optionalText(source.version)) return 'terminology-invalid-shape';
  if (source.compose === undefined) return undefined;
  const compose = record(source.compose);
  if (!compose) return 'terminology-invalid-shape';
  if (hasUnknownTerminologyModifiers(compose)) return 'terminology-modifiers-unsupported';
  for (const key of ['include', 'exclude']) {
    const entries = compose[key];
    if (entries === undefined) continue;
    if (!Array.isArray(entries) || entries.length > limit) return 'terminology-invalid-shape';
    for (const raw of entries) {
      const entry = record(raw);
      if (!entry || !optionalText(entry.system) || !optionalText(entry.version)) return 'terminology-invalid-shape';
      if (hasUnknownTerminologyModifiers(entry)) return 'terminology-modifiers-unsupported';
      if (typeof entry.system === 'string' && entry.version && entry.system.includes('|')
        && entry.system.split('|')[1] !== entry.version) return 'compose-system-version-conflict';
      if (entry.concept !== undefined) {
        const failure = checkConceptTree(entry.concept, 'concept', limit);
        if (failure) return failure;
      }
      if (entry.valueSet !== undefined && (!Array.isArray(entry.valueSet) || entry.valueSet.some(value => typeof value !== 'string' || !value))) return 'terminology-invalid-shape';
      if (entry.filter !== undefined && (!Array.isArray(entry.filter) || entry.filter.some(rawFilter => {
        const filter = record(rawFilter);
        return !filter || hasUnknownTerminologyModifiers(filter) || ['property', 'op', 'value'].some(field => typeof filter[field] !== 'string');
      }))) return 'terminology-invalid-shape';
    }
  }
  return undefined;
}

function checkConceptTree(input: unknown, childKey: 'concept' | 'contains', limit: number): string | undefined {
  const pending = [input], seen = new WeakSet<object>();
  let visited = 0;
  while (pending.length) {
    const entries = pending.pop();
    if (!Array.isArray(entries)) return 'terminology-invalid-shape';
    for (const raw of entries) {
      const concept = record(raw);
      if (!concept || seen.has(concept) || !optionalText(concept.code) || (childKey === 'concept' && concept.code === undefined)
        || !optionalText(concept.system) || !optionalText(concept.version)
        || ['abstract', 'inactive'].some(key => concept[key] !== undefined && typeof concept[key] !== 'boolean')) return 'terminology-invalid-shape';
      if (hasUnknownTerminologyModifiers(concept)) return 'terminology-modifiers-unsupported';
      if (!validExtensions(concept.extension)) return 'terminology-invalid-shape';
      seen.add(concept);
      if (++visited > limit) return 'expansion-size-limit';
      if (concept[childKey] !== undefined) pending.push(concept[childKey]);
    }
  }
  return undefined;
}

function validExtensions(value: unknown): boolean {
  return value === undefined || Array.isArray(value) && value.every(extension => {
    const entry = record(extension); return !!entry && typeof entry.url === 'string' && entry.url.length > 0;
  });
}

function validMetadataTags(value: unknown): boolean {
  if (value === undefined) return true;
  const meta = record(value);
  return !!meta && (meta.tag === undefined || Array.isArray(meta.tag) && meta.tag.every(tag => {
    const entry = record(tag); return !!entry && optionalText(entry.code) && optionalText(entry.system);
  }));
}

export interface FiniteConcept { system?: string; version?: string; code: string }
export interface FiniteExpansion {
  concepts: FiniteConcept[];
  coverage: 'complete' | 'partial';
  reasons: string[];
  source: 'expansion' | 'compose';
}
export interface FiniteTerminologyResolver {
  valueSet(canonical: string): Promise<ValueSet | null>;
  codeSystem(canonical: string, version?: string): Promise<CodeSystem | null>;
  /** The resolver's supported concrete editions; a default selection cannot establish this scope. */
  codeSystemVersions?(canonical: string): Promise<readonly string[] | null>;
}

const identity = (c: FiniteConcept) => JSON.stringify([c.system ?? null, c.version ?? null, c.code]);
const grammarSystems = new Set(['http://snomed.info/sct', 'http://unitsofmeasure.org', 'http://varnomen.hgvs.org',
  'urn:ietf:bcp:47', 'urn:ietf:bcp:13', 'urn:ietf:rfc:3986', 'urn:dicom:uid']);
export const hasNonEnumerableCodeGrammar = (cs: Pick<CodeSystem, 'url' | 'compositional'>): boolean =>
  cs.compositional === true || grammarSystems.has(cs.url);
type CodeGrammar = Pick<CodeSystem, 'url' | 'version' | 'compositional'>;
const composeEntries = (valueSet: ValueSet) => [...(valueSet.compose?.include ?? []), ...(valueSet.compose?.exclude ?? [])];
const hasGrammarCompose = (valueSet: ValueSet, codeSystems: readonly CodeGrammar[] = []): boolean =>
  composeEntries(valueSet).some(entry => {
    if (!entry.system || entry.concept?.length) return false;
    const [system, pipedVersion] = entry.system.split('|');
    const version = entry.version ?? pipedVersion;
    return grammarSystems.has(system) || codeSystems.some(cs => codeSystemIdentitiesEquivalent(cs.url, system)
      && (!version || version === '*' || cs.version === version) && hasNonEnumerableCodeGrammar(cs));
  });
const subsetted = (r: Pick<CodeSystem, 'meta' | 'extension'>) => r.meta?.tag?.some(t => t.code === 'SUBSETTED')
  || r.extension?.some(e => e.url === 'http://health-samurai.io/extensions/excised-data');

export function assessFiniteCodeSystem(cs: CodeSystem, limit = 250_000) {
  const failure = finiteTerminologyAuthorityFailure(cs, 'CodeSystem', limit);
  if (failure) return { concepts: [] as FiniteConcept[], coverage: 'partial' as const, reasons: [failure] };
  const concepts = new Map<string, FiniteConcept>();
  const reasons = new Set<string>();
  const folded = new Set<string>();
  if (hasNonEnumerableCodeGrammar(cs)) reasons.add('codesystem-grammar-not-enumerable');
  if (subsetted(cs)) reasons.add('codesystem-declared-incomplete');
  if (cs.content !== 'complete' || !Array.isArray(cs.concept)
    || (!cs.concept.length && cs.count !== 0)) reasons.add('codesystem-inventory-unproven');
  const walk = (entries: NonNullable<CodeSystem['concept']>, depth: number) => {
    if (depth > 30) { reasons.add('codesystem-depth-limit'); return; }
    for (const c of entries) {
      if (!c.code || concepts.has(c.code)) reasons.add('codesystem-invalid-or-duplicate-concept');
      if (cs.caseSensitive !== true && folded.has(c.code.toLowerCase())) reasons.add('codesystem-invalid-or-duplicate-concept');
      folded.add(c.code.toLowerCase());
      if (concepts.size >= limit) { reasons.add('expansion-size-limit'); return; }
      concepts.set(c.code, { system: cs.url, version: cs.version, code: c.code });
      if (c.concept) walk(c.concept, depth + 1);
    }
  };
  walk(cs.concept ?? [], 0);
  if (cs.count !== undefined && (!Number.isSafeInteger(cs.count) || cs.count !== concepts.size)) reasons.add('codesystem-count-mismatch');
  return { concepts: [...concepts.values()], coverage: reasons.size ? 'partial' as const : 'complete' as const, reasons: [...reasons].sort() };
}

/** A closed finite expansion is evidence of absence; a partial list is not. */
export function assessStoredExpansion(valueSet: ValueSet, limit = 250_000,
  codeSystems: readonly CodeGrammar[] = []): FiniteExpansion | null {
  const expansion = valueSet.expansion;
  if (!expansion) return null;
  const failure = finiteTerminologyAuthorityFailure(valueSet, 'ValueSet', limit)
    ?? finiteTerminologyAuthorityFailure(expansion, 'expansion', limit);
  if (failure) return { concepts: [], coverage: 'partial', reasons: [failure], source: 'expansion' };
  const concepts = new Map<string, FiniteConcept>();
  const reasons = new Set<string>();
  const walk = (entries: ValueSetExpansionContains[], depth: number, parent?: FiniteConcept) => {
    if (depth > 30) { reasons.add('expansion-depth-limit'); return; }
    for (const entry of entries) {
      const system = entry.system ?? parent?.system;
      const version = entry.version ?? parent?.version;
      if (entry.code && !entry.abstract) {
        if (!system) reasons.add('expansion-system-missing');
        if (concepts.size >= limit) { reasons.add('expansion-size-limit'); return; }
        const concept = { system, version, code: entry.code };
        const key = identity(concept);
        if (concepts.has(key)) reasons.add('duplicate-expansion-concept');
        concepts.set(key, concept);
      }
      if (entry.contains) walk(entry.contains, depth + 1, { system, version, code: entry.code });
    }
  };
  walk(expansion.contains ?? [], 0);
  // Providers may enumerate every named concept without flagging the omitted expression space.
  if (hasGrammarCompose(valueSet, codeSystems)) reasons.add('codesystem-grammar-not-enumerable');
  if (subsetted(valueSet)) reasons.add('expansion-declared-incomplete');
  if (expansion.offset !== undefined && expansion.offset !== 0) reasons.add('expansion-offset');
  if (expansion.parameter?.some(p => (p.name === 'filter' && Boolean(p.valueString))
    || (['activeOnly', 'excludePostCoordinated'].includes(p.name) && p.valueBoolean !== false)
    || p.name === 'exclude-system' || p.name === 'force-system-version')) reasons.add('expansion-parameters-restrict-membership');
  if (!Number.isSafeInteger(expansion.total) || expansion.total !== concepts.size) reasons.add('expansion-total-unproven');
  if ([...(valueSet.extension ?? []), ...(expansion.extension ?? [])].some(e =>
    /(?:valueset-unclosed|valueset-toocostly|expansion-incomplete)$/.test(e.url) && e.valueBoolean !== false)) {
    reasons.add('expansion-declared-incomplete');
  }
  return { concepts: [...concepts.values()], reasons: [...reasons].sort(),
    coverage: reasons.size ? 'partial' : 'complete', source: 'expansion' };
}

function expansionSystemEditions(valueSet: ValueSet, expansion: FiniteExpansion) {
  const editions = new Map<string, Set<string | undefined>>();
  const add = (system: string, version?: string) => {
    const versions = editions.get(system) ?? new Set<string | undefined>();
    versions.add(version); editions.set(system, versions);
  };
  for (const concept of expansion.concepts) if (concept.system) add(concept.system, concept.version);
  for (const parameter of valueSet.expansion?.parameter ?? []) {
    if (!['system-version', 'check-system-version', 'used-codesystem', 'version'].includes(parameter.name)) continue;
    const [system, version, extra] = (parameter.valueUri ?? parameter.valueString ?? '').split('|');
    if (system && version && extra === undefined) {
      add(system, version);
      editions.get(system)!.delete(undefined);
    }
  }
  return editions;
}

async function storedExpansionGrammarFailure(valueSet: ValueSet, resolver: FiniteTerminologyResolver,
  limit: number, ancestors: Set<string>, editions: Map<string, Set<string | undefined>>,
  checked = new Map<string, string | null>()): Promise<string | null> {
  const canonical = `${valueSet.url}|${valueSet.version ?? ''}`;
  if (ancestors.size >= 20 || ancestors.has(canonical)) return 'composition-cycle-or-depth';
  if (checked.has(canonical)) return checked.get(canonical)!;
  const failure = finiteTerminologyAuthorityFailure(valueSet, 'ValueSet', limit);
  if (failure) return failure;
  const systems: CodeGrammar[] = [];
  const entries = composeEntries(valueSet);
  for (const entry of entries) {
    if (!entry.system || entry.concept?.length) continue;
    const [system, pipedVersion] = entry.system.split('|');
    const version = entry.version ?? pipedVersion;
    const versions = version && version !== '*' ? [version] : [...(editions.get(system) ?? [undefined])];
    for (const edition of versions) {
      const selected = await resolver.codeSystem(system, edition);
      if (selected && codeSystemIdentitiesEquivalent(selected.url, system) && (!edition || selected.version === edition)) systems.push(selected);
    }
  }
  if (hasGrammarCompose(valueSet, systems)) return 'codesystem-grammar-not-enumerable';
  const visited = new Set(ancestors).add(canonical);
  for (const reference of new Set(entries.flatMap(entry => entry.valueSet ?? []))) {
    const nested = await resolver.valueSet(reference);
    const [url, version] = reference.split('|');
    if (!nested || nested.url !== url || version && nested.version !== version) continue;
    const nestedFailure = await storedExpansionGrammarFailure(nested, resolver, limit, visited, editions, checked);
    if (nestedFailure) return nestedFailure;
  }
  checked.set(canonical, null);
  return null;
}

export async function expandFiniteValueSet(valueSet: ValueSet, resolver: FiniteTerminologyResolver,
  limit = 250_000, ancestors = new Set<string>()): Promise<FiniteExpansion> {
  const authorityFailure = finiteTerminologyAuthorityFailure(valueSet, 'ValueSet', limit);
  if (authorityFailure) return { concepts: [], coverage: 'partial', reasons: [authorityFailure], source: 'compose' };
  if (hasGrammarCompose(valueSet)) {
    return { concepts: [], coverage: 'partial', reasons: ['codesystem-grammar-not-enumerable'], source: 'compose' };
  }
  const stored = assessStoredExpansion(valueSet, limit);
  if (stored?.coverage === 'complete') {
    // Totals count returned concepts; selected and nested definitions still govern expression closure.
    const failure = await storedExpansionGrammarFailure(valueSet, resolver, limit, ancestors, expansionSystemEditions(valueSet, stored));
    return failure ? { ...stored, coverage: 'partial', reasons: [failure] } : stored;
  }
  const canonical = `${valueSet.url}|${valueSet.version ?? ''}`;
  const partial = (reason: string): FiniteExpansion => ({ concepts: [], coverage: 'partial', reasons: [reason], source: 'compose' });
  if (ancestors.size >= 20 || ancestors.has(canonical)) return partial('composition-cycle-or-depth');
  if (!valueSet.compose?.include?.length) return stored ?? partial('valueset-definition-missing');
  if (valueSet.compose.lockedDate || valueSet.compose.inactive !== undefined) return partial('compose-options-unsupported');
  const visited = new Set(ancestors).add(canonical);
  const reasons = new Set<string>();
  const concepts = new Map<string, FiniteConcept>();
  const evaluateFilter = createConceptFilterEvaluator();
  const casePolicies = new Map<string, boolean>();
  const policyKey = (system: string | undefined, version: string | undefined) =>
    JSON.stringify([system && normalizeCodeSystemIdentity(system), version]);
  const overlaps = (a: FiniteConcept, b: FiniteConcept) => {
    if (!codeSystemIdentitiesEquivalent(a.system, b.system) || a.version && b.version && a.version !== b.version) return false;
    if (a.code === b.code) return true;
    if (a.code.toLowerCase() !== b.code.toLowerCase()) return false;
    const policies = [a, b].map(c => casePolicies.get(policyKey(c.system, c.version)));
    if (policies.includes(undefined)) reasons.add('codesystem-case-policy-unavailable');
    return policies.every(policy => policy === false);
  };
  const entry = async (include: ValueSetComposeInclude): Promise<FiniteConcept[]> => {
    if (include.filter?.length && include.concept?.length) { reasons.add('compose-concepts-and-filters'); return []; }
    if ((include.filter?.length ?? 0) > 32) { reasons.add('filter-count-limit'); return []; }
    if (include.filter?.length && !include.system) { reasons.add('compose-system-missing'); return []; }
    const constraints: FiniteConcept[][] = [];
    if (include.system) {
      const [system, pipedVersion] = include.system.split('|');
      const version = include.version ?? pipedVersion;
      if (version === '*') {
        const versions = await resolver.codeSystemVersions?.(system);
        if (!versions?.length || versions.length > 256 || versions.some(edition =>
          typeof edition !== 'string' || !edition.trim() || edition === '*' || edition.includes('|'))) {
          reasons.add(`codesystem-supported-versions-unavailable:${system}`);
          return [];
        }
        const members: FiniteConcept[] = [];
        for (const edition of new Set(versions)) {
          for (const concept of await entry({ ...include, system, version: edition })) {
            if (members.length >= limit) { reasons.add('expansion-size-limit'); return members; }
            members.push(concept);
          }
        }
        return members;
      }
      const cs = await resolver.codeSystem(system, version);
      if (cs && codeSystemIdentitiesEquivalent(cs.url, system) && (!version || cs.version === version)
        && !finiteTerminologyAuthorityFailure({ ...cs, concept: [] }, 'CodeSystem', 1)) {
        casePolicies.set(policyKey(system, version), cs.caseSensitive === true);
        casePolicies.set(policyKey(system, cs.version), cs.caseSensitive === true);
      }
      if (include.concept?.length) {
        constraints.push(include.concept.map(c => ({ system, version, code: c.code })));
      } else {
        if (!cs || cs.content !== 'complete' || !codeSystemIdentitiesEquivalent(cs.url, system) || (version && cs.version !== version)) {
          reasons.add(`codesystem-unavailable-or-incomplete:${system}|${version ?? ''}`);
          constraints.push([]);
        } else {
          const inventory = assessFiniteCodeSystem(cs, limit);
          inventory.reasons.forEach(reason => reasons.add(reason));
          const filters = include.filter ?? [];
          if (filters.some(filter => !supportsLocalFilter(cs, filter))) {
            reasons.add('unsupported-filter');
            constraints.push([]);
          } else {
            const filtered = inventory.concepts.filter(concept => {
              const outcomes = filters.map(filter => evaluateFilter(cs, concept.code, filter));
              if (outcomes.some(outcome => outcome === null)) reasons.add('filter-membership-unproven');
              return outcomes.every(outcome => outcome === true);
            });
            constraints.push(filtered);
          }
        }
      }
    } else if (include.concept?.length) reasons.add('compose-system-missing');
    for (const reference of include.valueSet ?? []) {
      const nested = await resolver.valueSet(reference);
      const [url, version] = reference.split('|');
      if (!nested || nested.url !== url || (version && nested.version !== version)) {
        reasons.add(`valueset-unavailable:${reference}`); constraints.push([]); continue;
      }
      const result = await expandFiniteValueSet(nested, resolver, limit, visited);
      result.reasons.forEach(reason => reasons.add(reason));
      constraints.push(result.concepts);
    }
    if (!constraints.length) { reasons.add('compose-entry-unresolved'); return []; }
    return constraints.slice(1).reduce((left, right) => left.filter(a => right.some(b => overlaps(a, b))), constraints[0]);
  };
  for (const include of valueSet.compose.include) {
    for (const concept of await entry(include)) {
      if (concepts.size >= limit) { reasons.add('expansion-size-limit'); break; }
      concepts.set(identity({ ...concept, system: concept.system && normalizeCodeSystemIdentity(concept.system) }), concept);
    }
  }
  for (const exclude of valueSet.compose.exclude ?? []) {
    const excluded = await entry(exclude);
    for (const [key, concept] of concepts) if (excluded.some(c => overlaps(c, concept))) concepts.delete(key);
  }
  return { concepts: [...concepts.values()], coverage: reasons.size ? 'partial' : 'complete',
    reasons: [...reasons].sort(), source: 'compose' };
}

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

/**
 * Shadow/enforce evaluator for two-phase terminology expansion.
 *
 * Extracted from valueset-validator.ts. Owns the install-time expansion
 * instance plus the shadow-comparison statistics and mismatch logging. By
 * default (when no explicit `twoPhaseExpansion` override is configured),
 * strictly `coverage === 'complete'` local closed ValueSets use the fast-path
 * lookup while `partial`/`none` expansions always defer to authoritative
 * resolution. Explicit `off` (`enabled: false` / `mode: 'off'`), `shadow`,
 * and `enforce` overrides are always honored.
 */

export type TwoPhaseEffectiveMode = 'off' | 'shadow' | 'enforce';

export interface TwoPhaseShadowStats {
  lookups: number;
  hits: number;
  misses: number;
  unknown: number;
  mismatches: number;
  enforced: number;
}

type TwoPhaseConfig =
  | TerminologyResolutionConfig['twoPhaseExpansion']
  | {
    enabled?: boolean;
    mode?: TwoPhaseEffectiveMode;
    logMismatches?: boolean;
  };

export function resolveTwoPhaseMode(config: TwoPhaseConfig): TwoPhaseEffectiveMode {
  if (config === undefined) return 'enforce';
  if (config.enabled === false || config.mode === 'off') return 'off';
  if (config.mode === 'shadow') return 'shadow';
  return 'enforce';
}

export type CompleteExpansionPublisher = (
  valueSetUrl: string,
  fhirVersion: FhirVersion | undefined,
  materialize: () => { codes: Set<string>; valueSetVersion?: string } | undefined,
) => void;

export class TwoPhaseShadowEvaluator {
  private expansion: TwoPhaseTerminologyExpansion;
  private config: TwoPhaseConfig;
  private readonly publishCompleteExpansion?: CompleteExpansionPublisher;
  private stats: TwoPhaseShadowStats = {
    lookups: 0,
    hits: 0,
    misses: 0,
    unknown: 0,
    mismatches: 0,
    enforced: 0,
  };
  private mismatchLogs = 0;
  private static readonly MISMATCH_LOG_LIMIT = 20;

  constructor(
    packageLoader: ValueSetPackageLoader,
    config: TwoPhaseConfig,
    publishCompleteExpansion?: CompleteExpansionPublisher,
  ) {
    this.expansion = new TwoPhaseTerminologyExpansion(packageLoader);
    this.config = config;
    this.publishCompleteExpansion = publishCompleteExpansion;
  }

  setConfig(config: TwoPhaseConfig): void {
    this.config = config;
  }

  getEffectiveMode(): TwoPhaseEffectiveMode {
    return resolveTwoPhaseMode(this.config);
  }

  getStats(): TwoPhaseShadowStats {
    return { ...this.stats };
  }

  clearExpansion(): void {
    this.expansion.clear();
  }

  async lookup(
    code: string,
    system: string | undefined,
    valueSetUrl: string,
    fhirVersion?: FhirVersion,
  ): Promise<TwoPhaseLookupResult | undefined> {
    if (this.getEffectiveMode() === 'off') return undefined;

    const result = await this.expansion.lookup(code, system, valueSetUrl, fhirVersion);
    this.stats.lookups++;
    if (result.status === 'hit') this.stats.hits++;
    if (result.status === 'miss') this.stats.misses++;
    if (result.status === 'unknown') this.stats.unknown++;
    if (
      this.publishCompleteExpansion
      && this.getEffectiveMode() === 'enforce'
      && result.coverage === 'complete'
    ) {
      this.publishCompleteExpansion(
        valueSetUrl,
        fhirVersion,
        () => this.expansion.getCompleteExpandedCodes(valueSetUrl, fhirVersion),
      );
    }
    return result;
  }

  /**
   * In `enforce` mode (including the graduated default) with strictly complete
   * coverage, the install-time result is authoritative; returns the boolean to
   * use, or undefined to defer to the validator's own resolution.
   */
  getEnforcedResult(result: TwoPhaseLookupResult | undefined): boolean | undefined {
    if (!result) return undefined;
    if (this.getEffectiveMode() !== 'enforce') return undefined;
    if (result.coverage !== 'complete') return undefined;
    if (result.status !== 'hit' && result.status !== 'miss') return undefined;

    this.stats.enforced++;
    return result.status === 'hit';
  }

  /**
   * Records (and rate-limit-logs) a shadow mismatch between the two-phase
   * result and the validator's authoritative result, then returns the
   * authoritative result unchanged.
   */
  finish(
    result: TwoPhaseLookupResult | undefined,
    finalResult: boolean,
    context: { code: string; system?: string; valueSetUrl: string },
  ): boolean {
    if (!result || result.status === 'unknown') return finalResult;
    // A partial expansion cannot prove absence: a miss on partial coverage
    // intentionally defers to authoritative resolution and is not a mismatch
    // when that resolution validates or fails open.
    if (result.coverage === 'partial' && result.status === 'miss' && finalResult) {
      return finalResult;
    }
    const twoPhaseResult = result.status === 'hit';
    if (twoPhaseResult !== finalResult) {
      this.stats.mismatches++;
      const shouldLog = this.config === undefined ? false : this.config.logMismatches !== false;
      if (shouldLog) {
        if (this.mismatchLogs < TwoPhaseShadowEvaluator.MISMATCH_LOG_LIMIT) {
          logger.warn('[TwoPhaseTerminology] Shadow mismatch', {
            ...terminologyTargetMetadata(context.system, context.code, context.valueSetUrl),
            twoPhaseResult,
            validatorResult: finalResult,
            coverage: result.coverage,
            source: result.source,
          });
        } else if (this.mismatchLogs === TwoPhaseShadowEvaluator.MISMATCH_LOG_LIMIT) {
          logger.warn(
            `[TwoPhaseTerminology] Further shadow mismatches suppressed; ` +
            `current mismatch count=${this.stats.mismatches}`,
          );
        }
        this.mismatchLogs++;
      }
    }
    return finalResult;
  }
}
