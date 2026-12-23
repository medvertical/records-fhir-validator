import type { ValidationIssue } from '@records-fhir/validation-types';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { isProxy } from 'node:util/types';
import { BoundedLruCache } from '../cache/bounded-lru-cache.js';
import { currentPreparedPackageBasis } from './package-catalog-preparation.js';
import { numberSource } from '../input/fhir-xml-node-converter.js';
import { capturedValidationDependencyBasis } from '../validation-dependency-snapshot.js';

const MAX_INPUT_NODES = 32_768;
const MAX_INPUT_CHARACTERS = 2_097_152;

/** Fingerprint only bounded JSON inputs, including the source spelling of decimals. */
export function profileConformanceInputKey(inputs: readonly unknown[]): string | undefined {
  const tokens: (string | number | boolean | null | undefined)[] = [];
  const active = new WeakSet<object>();
  const seen = new WeakMap<object, number>();
  let nextId = 0;
  let nodes = 0;
  let characters = 0;
  const append = (value: string | number | boolean | null | undefined) => {
    tokens.push(value);
    characters += typeof value === 'string' ? value.length : 1;
    return characters <= MAX_INPUT_CHARACTERS;
  };
  const visit = (value: unknown, depth: number, owner?: object, key?: string): boolean => {
    if (++nodes > MAX_INPUT_NODES || depth > 40) return false;
    if (typeof value === 'number') {
      const lexical = owner && key !== undefined ? numberSource(owner, key, value) : undefined;
      return Number.isFinite(value) && append('number')
        && append(Object.is(value, -0) ? '-0' : String(value)) && append(lexical ?? null);
    }
    if (value === null || value === undefined || typeof value === 'string' || typeof value === 'boolean') {
      return append(typeof value) && append(value);
    }
    if (typeof value !== 'object' || isProxy(value) || active.has(value)) return false;
    const seenId = seen.get(value);
    if (seenId !== undefined) return append('alias') && append(seenId);
    const array = Array.isArray(value);
    const prototype = Object.getPrototypeOf(value);
    if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) return false;
    const fields = Reflect.ownKeys(value);
    if (fields.length > MAX_INPUT_NODES || !append(array ? 'array' : prototype === null ? 'null-record' : 'record')) return false;
    active.add(value);
    seen.set(value, nextId++);
    for (const field of fields) {
      if (typeof field !== 'string') return false;
      const descriptor = Object.getOwnPropertyDescriptor(value, field);
      if (!descriptor || !Object.hasOwn(descriptor, 'value') || !append('field') || !append(field)
        || !append(descriptor.enumerable) || !visit(descriptor.value, depth + 1, value, field)) return false;
    }
    active.delete(value);
    return append('end');
  };
  try {
    if (!inputs.every(input => visit(input, 0))) return undefined;
    return createHash('sha256').update(JSON.stringify(tokens)).digest('hex');
  } catch {
    // Unsupported inputs still use the original validation path.
    return undefined;
  }
}

type Observation = { live: boolean; parent?: Observation };
const observedInputs = new AsyncLocalStorage<Observation>();
const activeQuestionKeys = new AsyncLocalStorage<ReadonlySet<string>>();

/** A nested evaluation also makes every enclosing verdict depend on the live input. */
export function observeLiveConformanceInput(): void {
  for (let observation = observedInputs.getStore(); observation; observation = observation.parent) {
    observation.live = true;
  }
}

export function observeFHIRPathConformanceInputs(expression: string): void {
  const withoutStrings = expression.replace(/'(?:\\.|[^'\\])*'/g, "''");
  if (observedInputs.getStore()
    && /\\|\b(?:now|today|timeOfDay|memberOf|subsumes|subsumedBy|translate)\b/u.test(withoutStrings)) {
    observeLiveConformanceInput();
  }
}

interface ConformanceQuestion {
  profileKey: string;
  fhirVersion: string;
  recursionDepth?: number;
  resource: Record<string, unknown>;
  enclosingBundle?: Record<string, unknown>;
  containingResource?: Record<string, unknown>;
  settings?: unknown;
  currentOwner(): object;
}

/** Session-owned verdicts, with bounded coalescing for identical offline questions. */
export class ProfileConformanceReuse {
  private readonly verdicts = new BoundedLruCache<string, { verdict: boolean; failureIssues: ValidationIssue[] }>(512);
  private readonly pending = new Map<string, Promise<void>>();
  private readonly identities = new WeakMap<object, number>();
  private nextIdentity = 1;

  private id(value: object | undefined): number {
    if (!value) return 0;
    const known = this.identities.get(value);
    if (known !== undefined) return known;
    const next = this.nextIdentity++;
    this.identities.set(value, next);
    return next;
  }

  question(input: ConformanceQuestion) {
    const basis = activeConformanceBasis();
    if (!basis || input.profileKey.length > 2_048) return undefined;
    const owner = input.currentOwner();
    const resources = [input.resource, input.enclosingBundle, input.containingResource];
    const inputs = [...resources, input.settings];
    const fingerprint = profileConformanceInputKey(inputs);
    if (!fingerprint) return undefined;
    const key = JSON.stringify([this.id(basis), this.id(owner), input.profileKey, input.fhirVersion,
      ...resources.map(resource => this.id(resource)), fingerprint]);
    const stillCurrent = () => activeConformanceBasis() === basis && input.currentOwner() === owner;
    const completed = this.verdicts.get(key);
    const activeKeys = activeQuestionKeys.getStore();
    const waitForPending = !completed && this.pending.has(key) && !activeKeys?.has(key)
      ? async (): Promise<{ completed: boolean; failureIssues: ValidationIssue[] } | undefined> => {
          while (true) {
            const inflight = this.pending.get(key);
            if (!inflight) break;
            await inflight;
            const settled = this.verdicts.get(key);
            if (settled && stillCurrent() && profileConformanceInputKey(inputs) === fingerprint) {
              return { completed: settled.verdict, failureIssues: structuredClone(settled.failureIssues) };
            }
            if (!stillCurrent() || profileConformanceInputKey(inputs) !== fingerprint) {
              return undefined;
            }
          }
          return undefined;
        }
      : undefined;
    return {
      completed: completed?.verdict,
      failureIssues: completed ? structuredClone(completed.failureIssues) : undefined,
      waitForPending,
      observe: async <T>(run: () => Promise<T>) => {
        const observation = { live: false, parent: observedInputs.getStore() };
        const shouldTrackPending = !activeKeys?.has(key) && !this.pending.has(key);
        let finish: (() => void) | undefined;
        let runPromise: Promise<T>;
        if (shouldTrackPending) {
          let resolvePending!: () => void;
          const pendingPromise = new Promise<void>(resolve => {
            resolvePending = resolve;
          });
          this.pending.set(key, pendingPromise);
          const nextActiveKeys = new Set(activeKeys);
          nextActiveKeys.add(key);
          let finished = false;
          finish = () => {
            if (finished) return;
            finished = true;
            if (this.pending.get(key) === pendingPromise) {
              this.pending.delete(key);
            }
            resolvePending();
          };
          runPromise = activeQuestionKeys.run(nextActiveKeys, () => observedInputs.run(observation, run));
        } else {
          runPromise = observedInputs.run(observation, run);
        }
        let result: T;
        try {
          result = await runPromise;
        } catch (error) {
          finish?.();
          throw error;
        }
        return {
          result,
          finish,
          remember: (verdict: boolean, failureIssues: ValidationIssue[] = []) => {
            if (!observation.live && stillCurrent() && profileConformanceInputKey(inputs) === fingerprint) {
              this.verdicts.set(key, { verdict, failureIssues: structuredClone(failureIssues) });
            }
          },
        };
      },
    };
  }
}

function activeConformanceBasis(): object | undefined {
  return capturedValidationDependencyBasis() ?? currentPreparedPackageBasis();
}

interface ParsedCanonical {
  canonical: string;
  version?: string;
  prefix: string;
  suffix: string;
}

interface IndexedCandidate {
  candidate: string;
  canonical: string;
  version?: string;
  suffix: string;
  tokens: Set<string>;
}

interface IndexedCatalog {
  raw: string[];
  byPrefix: Map<string, IndexedCandidate[]>;
  suggestions: BoundedLruCache<string, string[]>;
}

const MAX_INDEXED_CATALOGS = 8;
const MAX_SUGGESTION_CACHE_ENTRIES = 256;
const SIMILARITY_THRESHOLD = 0.7;
const FLOAT_EPSILON = 1e-12;

const catalogByArrayRef = new WeakMap<string[], IndexedCatalog>();
const catalogByContentKey = new BoundedLruCache<string, IndexedCatalog>(MAX_INDEXED_CATALOGS);

export function clearProfileCanonicalSuggestionCache(): void {
  catalogByContentKey.clear();
}

export function suggestProfilesForUnresolvedCanonical(
  profileUrl: string,
  availableProfiles: string[],
  limit = 3,
): string[] {
  const normalizedLimit = Math.max(0, limit);
  if (normalizedLimit === 0 || availableProfiles.length === 0) return [];
  const target = splitStructureDefinitionCanonical(profileUrl);
  if (!target) return [];

  const catalog = resolveCatalog(availableProfiles);
  const cacheKey = `${profileUrl}\0${normalizedLimit}`;
  const cached = catalog.suggestions.get(cacheKey);
  if (cached) return [...cached];

  const candidates = catalog.byPrefix.get(target.prefix);
  if (!candidates || candidates.length === 0) {
    catalog.suggestions.set(cacheKey, []);
    return [];
  }

  const targetTokens = tokenizeProfileTail(target.suffix);
  const scored: Array<{ candidate: string; score: number }> = [];
  for (const entry of candidates) {
    if (entry.canonical === target.canonical
      && !(target.version && entry.version && entry.version !== target.version)) {
      continue;
    }
    const score = profileTailSimilarity(target.suffix, targetTokens, entry.suffix, entry.tokens);
    if (score >= SIMILARITY_THRESHOLD) {
      scored.push({ candidate: entry.candidate, score });
    }
  }

  scored.sort((left, right) => right.score - left.score || left.candidate.localeCompare(right.candidate));
  const result = scored.slice(0, normalizedLimit).map(item => item.candidate);
  catalog.suggestions.set(cacheKey, result);
  return [...result];
}

function resolveCatalog(availableProfiles: string[]): IndexedCatalog {
  const byRef = catalogByArrayRef.get(availableProfiles);
  if (byRef && arraysEqual(byRef.raw, availableProfiles)) return byRef;

  const contentKey = computeCatalogKey(availableProfiles);
  const byContent = catalogByContentKey.get(contentKey);
  if (byContent && arraysEqual(byContent.raw, availableProfiles)) {
    catalogByArrayRef.set(availableProfiles, byContent);
    return byContent;
  }

  const built = buildCatalog(availableProfiles);
  catalogByArrayRef.set(availableProfiles, built);
  catalogByContentKey.set(contentKey, built);
  return built;
}

function arraysEqual(left: readonly string[], right: readonly string[]): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function computeCatalogKey(profiles: readonly string[]): string {
  let hash1 = 0x811c9dc5;
  let hash2 = 0x9e3779b9;
  for (let i = 0; i < profiles.length; i++) {
    const s = profiles[i];
    hash1 = Math.imul(hash1 ^ s.length, 0x01000193);
    hash2 = Math.imul(hash2 ^ i, 0x85ebca6b);
    for (let j = 0; j < s.length; j++) {
      const code = s.charCodeAt(j);
      hash1 = Math.imul(hash1 ^ code, 0x01000193);
      hash2 = Math.imul(hash2 ^ code, 0xc2b2ae35);
    }
  }
  return `${profiles.length}:${hash1 >>> 0}:${hash2 >>> 0}`;
}

function buildCatalog(availableProfiles: readonly string[]): IndexedCatalog {
  const seen = new Set<string>();
  const byPrefix = new Map<string, IndexedCandidate[]>();
  const raw = [...availableProfiles];
  for (let i = 0; i < raw.length; i++) {
    const candidate = raw[i];
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    const parsed = splitStructureDefinitionCanonical(candidate);
    if (!parsed) continue;
    let bucket = byPrefix.get(parsed.prefix);
    if (!bucket) {
      bucket = [];
      byPrefix.set(parsed.prefix, bucket);
    }
    bucket.push({
      candidate,
      canonical: parsed.canonical,
      version: parsed.version,
      suffix: parsed.suffix,
      tokens: new Set(tokenizeProfileTail(parsed.suffix)),
    });
  }
  return { raw, byPrefix, suggestions: new BoundedLruCache<string, string[]>(MAX_SUGGESTION_CACHE_ENTRIES) };
}

function splitStructureDefinitionCanonical(url: string): ParsedCanonical | null {
  const sep = url.indexOf('|');
  const canonical = sep < 0 ? url : url.slice(0, sep);
  const marker = '/StructureDefinition/';
  const index = canonical.indexOf(marker);
  if (index < 0) return null;
  return {
    canonical,
    version: sep < 0 ? undefined : url.slice(sep + 1),
    prefix: canonical.slice(0, index + marker.length).toLowerCase(),
    suffix: canonical.slice(index + marker.length).toLowerCase(),
  };
}

function profileTailSimilarity(
  left: string, leftTokens: readonly string[], right: string, rightTokens: ReadonlySet<string>,
): number {
  if (!left || !right) return 0;
  if (left === right) return 1;
  let shared = 0;
  for (let i = 0; i < leftTokens.length; i++) {
    if (rightTokens.has(leftTokens[i])) shared++;
  }
  const tokenScore = shared === 0 ? 0 : (2 * shared) / (leftTokens.length + rightTokens.size);
  const maxLen = Math.max(left.length, right.length);
  const minRequiredScore = Math.max(SIMILARITY_THRESHOLD, tokenScore);
  // Edit distance is at least |left.length - right.length|, bounding editScore from above.
  const lenDiff = Math.abs(left.length - right.length);
  if (1 - lenDiff / maxLen < minRequiredScore - FLOAT_EPSILON) return tokenScore;
  const maxAllowedDist = Math.floor((1 - minRequiredScore + FLOAT_EPSILON) * maxLen);
  const dist = levenshteinDistance(left, right, maxAllowedDist);
  if (dist > maxAllowedDist) return tokenScore;
  const editScore = 1 - dist / maxLen;
  return Math.max(tokenScore, editScore);
}

function tokenizeProfileTail(value: string): string[] {
  return value.split(/[^a-z0-9]+/).filter(token => token.length > 1);
}

function levenshteinDistance(left: string, right: string, maxDist: number): number {
  let start = 0;
  let leftEnd = left.length;
  let rightEnd = right.length;
  while (start < leftEnd && start < rightEnd && left[start] === right[start]) start++;
  while (leftEnd > start && rightEnd > start && left[leftEnd - 1] === right[rightEnd - 1]) {
    leftEnd--;
    rightEnd--;
  }
  const n = leftEnd - start;
  const m = rightEnd - start;
  if (n === 0) return m;
  if (m === 0) return n;
  if (Math.abs(n - m) > maxDist) return maxDist + 1;

  let previous = Array.from({ length: m + 1 }, (_, index) => index);
  let current = new Array<number>(m + 1);
  for (let i = 1; i <= n; i++) {
    current[0] = i;
    let rowMin = i;
    const leftChar = left[start + i - 1];
    for (let j = 1; j <= m; j++) {
      const substitutionCost = leftChar === right[start + j - 1] ? 0 : 1;
      const cell = Math.min(current[j - 1] + 1, previous[j] + 1, previous[j - 1] + substitutionCost);
      current[j] = cell;
      if (cell < rowMin) rowMin = cell;
    }
    if (rowMin > maxDist) return maxDist + 1;
    const swap = previous;
    previous = current;
    current = swap;
  }
  return previous[m];
}
