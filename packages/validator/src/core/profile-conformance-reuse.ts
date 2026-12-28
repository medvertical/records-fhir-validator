import type { ValidationIssue } from '@records-fhir/validation-types';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { isProxy } from 'node:util/types';
import { BoundedLruCache } from '../cache/bounded-lru-cache.js';
import { currentPreparedPackageBasis } from './package-catalog-preparation.js';
import { numberSource } from '../input/fhir-xml-node-converter.js';
import { isIncompleteConformanceIssue } from '../issues/issue-factory.js';
import { capturedValidationDependencyBasis } from '../validation-dependency-snapshot.js';

const MAX_INPUT_NODES = 32_768;
const MAX_INPUT_CHARACTERS = 2_097_152;
const STREAM_CHUNK_THRESHOLD = 16_384;
const CONFORMANCE_VERDICT_CACHE_SIZE = 2_048;

interface CachedObjectDigest {
  digest: string;
  nodes: number;
  characters: number;
}

const frozenNumberFreeDigests = new WeakMap<object, CachedObjectDigest>();
let turnObjectDigests = new WeakMap<object, CachedObjectDigest>();
let turnResetScheduled = false;

interface BatchInputDigestScope {
  readonly roots: readonly unknown[];
  readonly settings: unknown;
  initialized: boolean;
  readonly digests: WeakMap<object, CachedObjectDigest>;
  readonly reachable: WeakSet<object>;
  readonly verifiedRoots: Array<{ obj: object; digest: string }>;
}

const batchInputDigestScope = new AsyncLocalStorage<BatchInputDigestScope | undefined>();

function ensureBatchInputDigestScopeInitialized(scope: BatchInputDigestScope): void {
  if (scope.initialized) return;
  scope.initialized = true;
  const seenRoots = new Set<object>();
  for (let i = 0; i < scope.roots.length; i++) {
    const root = scope.roots[i];
    if (root === null || typeof root !== 'object' || seenRoots.has(root)) continue;
    seenRoots.add(root);
    const rootReachable: object[] = [];
    const computed = computeSingleItemDigest(root, rootReachable);
    if (!computed) continue;
    // Only admit reachable sub-objects after the root itself succeeds and is verified on exit.
    for (let j = 0; j < rootReachable.length; j++) {
      scope.reachable.add(rootReachable[j]);
    }
    scope.digests.set(root, computed);
    scope.verifiedRoots.push({ obj: root, digest: computed.digest });
  }
}

/**
 * Memoize immutable-for-batch input digests lazily across async turns of one
 * batch run, then verify every tracked root cryptographically before returning.
 * If any caller mutates an input mid-flight, re-run without scoped caching.
 */
export async function withBatchInputDigestScope<T>(
  roots: readonly unknown[],
  run: () => Promise<T>,
  settings?: unknown,
): Promise<T> {
  if (batchInputDigestScope.getStore()) return run();
  const scope: BatchInputDigestScope = {
    roots,
    settings,
    initialized: false,
    digests: new WeakMap<object, CachedObjectDigest>(),
    reachable: new WeakSet<object>(),
    verifiedRoots: [],
  };
  const result = await batchInputDigestScope.run(scope, run);
  if (!scope.initialized || scope.verifiedRoots.length === 0) return result;
  for (let i = 0; i < scope.verifiedRoots.length; i++) {
    const entry = scope.verifiedRoots[i];
    const current = computeSingleItemDigest(entry.obj);
    if (!current || current.digest !== entry.digest) {
      return batchInputDigestScope.run(undefined, run);
    }
  }
  return result;
}

interface CachedBundleEntryConformanceResult {
  readonly owner: object;
  readonly bundle: Record<string, unknown>;
  readonly settings: unknown;
  readonly fingerprint: string;
  readonly result: unknown;
}

const MAX_CACHED_RESULTS_PER_ENTRY = 8;
const entryConformanceResultsByBasis = new WeakMap<
  object,
  WeakMap<object, Map<string, CachedBundleEntryConformanceResult>>
>();

/** Store a deterministic bundle-entry conformance result under the active batch/package basis. */
export function recordBundleEntryConformanceResult(params: {
  owner: object;
  bundle: Record<string, unknown>;
  resource: Record<string, unknown>;
  fhirVersion: string;
  profileUrl: string;
  settings: unknown;
  result: unknown;
}): void {
  const basis = activeConformanceBasis();
  const batchScope = batchInputDigestScope.getStore();
  if (!basis || !batchScope || batchScope.settings !== params.settings) return;
  const fingerprint = conformanceInputsFingerprint([params.resource, params.bundle, params.settings]);
  if (!fingerprint) return;
  let byResource = entryConformanceResultsByBasis.get(basis);
  if (!byResource) {
    byResource = new WeakMap();
    entryConformanceResultsByBasis.set(basis, byResource);
  }
  let byProfile = byResource.get(params.resource);
  if (!byProfile) {
    byProfile = new Map();
    byResource.set(params.resource, byProfile);
  }
  const key = `${params.fhirVersion}|${params.profileUrl}`;
  if (!byProfile.has(key) && byProfile.size >= MAX_CACHED_RESULTS_PER_ENTRY) return;
  byProfile.set(key, {
    owner: params.owner,
    bundle: params.bundle,
    settings: params.settings,
    fingerprint,
    result: params.result,
  });
}

/** Look up a previously verified bundle-entry conformance result within the same basis and batch scope. */
export function lookupBundleEntryConformanceResult<T>(params: {
  owner: object;
  bundle: Record<string, unknown>;
  resource: Record<string, unknown>;
  fhirVersion: string;
  profileUrl: string;
}): T | undefined {
  const basis = activeConformanceBasis();
  const batchScope = batchInputDigestScope.getStore();
  if (!basis || !batchScope) return undefined;
  const entry = entryConformanceResultsByBasis
    .get(basis)
    ?.get(params.resource)
    ?.get(`${params.fhirVersion}|${params.profileUrl}`);
  if (!entry || entry.owner !== params.owner || entry.bundle !== params.bundle || entry.settings !== batchScope.settings) {
    return undefined;
  }
  const fingerprint = conformanceInputsFingerprint([params.resource, params.bundle, batchScope.settings]);
  if (fingerprint !== entry.fingerprint) return undefined;
  return entry.result as T;
}

function scheduleTurnDigestReset(): void {
  if (turnResetScheduled) return;
  turnResetScheduled = true;
  queueMicrotask(() => {
    turnObjectDigests = new WeakMap<object, CachedObjectDigest>();
    turnResetScheduled = false;
  });
}

function encodeToken(tag: string, payload?: string): string {
  return payload === undefined ? `${tag};` : `${tag}:${payload.length}:${payload};`;
}

/** Fingerprint only bounded JSON inputs, including the source spelling of decimals. */
export function profileConformanceInputKey(inputs: readonly unknown[]): string | undefined {
  const hash = createHash('sha256');
  let buffer = '';
  const active = new WeakSet<object>();
  const seen = new WeakMap<object, number>();
  let nextId = 0;
  let nodes = 0;
  let characters = 0;

  const flush = () => {
    if (buffer.length > 0) {
      hash.update(buffer);
      buffer = '';
    }
  };
  const emit = (chunk: string, charCost: number): boolean => {
    characters += charCost;
    if (characters > MAX_INPUT_CHARACTERS) return false;
    buffer += chunk;
    if (buffer.length >= STREAM_CHUNK_THRESHOLD) flush();
    return true;
  };

  const visit = (value: unknown, depth: number, owner?: object, key?: string): boolean => {
    if (++nodes > MAX_INPUT_NODES || depth > 40) return false;
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) return false;
      const lexical = owner && key !== undefined ? numberSource(owner, key, value) : undefined;
      const str = Object.is(value, -0) ? '-0' : String(value);
      return emit(encodeToken('num', str), 1 + str.length)
        && emit(lexical === undefined ? 'lex0;' : encodeToken('lex1', lexical), lexical === undefined ? 1 : lexical.length);
    }
    if (value === null) return emit('null;', 2);
    if (value === undefined) return emit('undef;', 2);
    if (typeof value === 'boolean') return emit(value ? 'bool:1;' : 'bool:0;', 2);
    if (typeof value === 'string') return emit(encodeToken('str', value), 1 + value.length);
    if (typeof value !== 'object' || isProxy(value) || active.has(value)) return false;
    const seenId = seen.get(value);
    if (seenId !== undefined) return emit(`alias:${seenId};`, 2);
    const array = Array.isArray(value);
    const prototype: unknown = Object.getPrototypeOf(value);
    if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) return false;
    const fields = Reflect.ownKeys(value);
    if (fields.length > MAX_INPUT_NODES) return false;
    if (!emit(array ? 'arr[' : prototype === null ? 'nrec{' : 'rec{', 1)) return false;
    active.add(value);
    seen.set(value, nextId++);
    for (let i = 0; i < fields.length; i++) {
      const field = fields[i];
      if (typeof field !== 'string') return false;
      const descriptor = Object.getOwnPropertyDescriptor(value, field);
      if (!descriptor || !Object.hasOwn(descriptor, 'value')) return false;
      if (!emit(encodeToken(descriptor.enumerable ? 'f1' : 'f0', field), 2 + field.length)
        || !visit(descriptor.value, depth + 1, value, field)) {
        return false;
      }
    }
    active.delete(value);
    return emit('];', 1);
  };

  try {
    for (let i = 0; i < inputs.length; i++) {
      if (!emit(`item:${i}:`, 1) || !visit(inputs[i], 0)) return undefined;
    }
    flush();
    return hash.digest('hex');
  } catch {
    // Unsupported inputs still use the original validation path.
    return undefined;
  }
}

function singleItemDigest(item: unknown): CachedObjectDigest | undefined {
  const isObj = item !== null && typeof item === 'object';
  const batchScope = isObj ? batchInputDigestScope.getStore() : undefined;
  if (batchScope && !batchScope.initialized) {
    ensureBatchInputDigestScopeInitialized(batchScope);
  }
  if (isObj) {
    const frozenHit = frozenNumberFreeDigests.get(item);
    if (frozenHit) return frozenHit;
    const batchHit = batchScope?.digests.get(item);
    if (batchHit) return batchHit;
    const turnHit = turnObjectDigests.get(item);
    if (turnHit) return turnHit;
  }
  const computed = computeSingleItemDigest(item);
  if (!computed) return undefined;
  if (isObj) {
    if (computed.allFrozen && !computed.sawNumber) {
      frozenNumberFreeDigests.set(item, computed);
    } else if (batchScope && batchScope.reachable.has(item)) {
      batchScope.digests.set(item, computed);
    } else {
      scheduleTurnDigestReset();
      turnObjectDigests.set(item, computed);
    }
  }
  return computed;
}

function computeSingleItemDigest(
  item: unknown,
  recordReachable?: object[],
): (CachedObjectDigest & { allFrozen: boolean; sawNumber: boolean }) | undefined {
  const hash = createHash('sha256');
  let buffer = '';
  const active = new WeakSet<object>();
  const seen = new WeakMap<object, number>();
  let nextId = 0;
  let nodes = 0;
  let characters = 0;
  let allFrozen = true;
  let sawNumber = false;

  const flush = () => {
    if (buffer.length > 0) {
      hash.update(buffer);
      buffer = '';
    }
  };
  const emit = (chunk: string, charCost: number): boolean => {
    characters += charCost;
    if (characters > MAX_INPUT_CHARACTERS) return false;
    buffer += chunk;
    if (buffer.length >= STREAM_CHUNK_THRESHOLD) flush();
    return true;
  };

  const visit = (value: unknown, depth: number, owner?: object, key?: string): boolean => {
    if (++nodes > MAX_INPUT_NODES || depth > 40) return false;
    if (typeof value === 'number') {
      sawNumber = true;
      if (!Number.isFinite(value)) return false;
      const lexical = owner && key !== undefined ? numberSource(owner, key, value) : undefined;
      const str = Object.is(value, -0) ? '-0' : String(value);
      return emit(`num:${str.length}:${str};`, 1 + str.length)
        && emit(lexical === undefined ? 'lex0;' : `lex1:${lexical.length}:${lexical};`, lexical === undefined ? 1 : lexical.length);
    }
    if (value === null) return emit('null;', 2);
    if (value === undefined) return emit('undef;', 2);
    if (typeof value === 'boolean') return emit(value ? 'bool:1;' : 'bool:0;', 2);
    if (typeof value === 'string') return emit(`str:${value.length}:${value};`, 1 + value.length);
    if (typeof value !== 'object' || isProxy(value) || active.has(value)) return false;
    const seenId = seen.get(value);
    if (seenId !== undefined) return emit(`alias:${seenId};`, 2);
    if (allFrozen && !Object.isFrozen(value)) allFrozen = false;
    const array = Array.isArray(value);
    const prototype: unknown = Object.getPrototypeOf(value);
    if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) return false;
    const fields = Reflect.ownKeys(value);
    if (fields.length > MAX_INPUT_NODES) return false;
    if (!emit(array ? 'arr[' : prototype === null ? 'nrec{' : 'rec{', 1)) return false;
    active.add(value);
    seen.set(value, nextId++);
    recordReachable?.push(value);
    for (let i = 0; i < fields.length; i++) {
      const field = fields[i];
      if (typeof field !== 'string') return false;
      const descriptor = Object.getOwnPropertyDescriptor(value, field);
      if (!descriptor || !Object.hasOwn(descriptor, 'value')) return false;
      if (!emit(`${descriptor.enumerable ? 'f1' : 'f0'}:${field.length}:${field};`, 2 + field.length)
        || !visit(descriptor.value, depth + 1, value, field)) {
        return false;
      }
    }
    active.delete(value);
    return emit('];', 1);
  };

  try {
    if (!visit(item, 0)) return undefined;
    flush();
    return { digest: hash.digest('hex'), nodes, characters, allFrozen, sawNumber };
  } catch {
    return undefined;
  }
}

function conformanceInputsFingerprint(inputs: readonly unknown[]): string | undefined {
  let totalNodes = 0;
  let totalChars = 0;
  const parts: string[] = [];
  for (let i = 0; i < inputs.length; i++) {
    const entry = singleItemDigest(inputs[i]);
    if (!entry) return undefined;
    totalNodes += entry.nodes;
    totalChars += entry.characters;
    if (totalNodes > MAX_INPUT_NODES * 2 || totalChars > MAX_INPUT_CHARACTERS * 2) return undefined;
    parts.push(entry.digest);
  }
  return parts.join(':');
}

type Observation = {
  live: boolean;
  cycle: boolean;
  unsettledChildQuestions: Set<symbol>;
  parent?: Observation;
};
const observedInputs = new AsyncLocalStorage<Observation>();
const activeQuestionKeys = new AsyncLocalStorage<ReadonlySet<string>>();
const activeCycleKeys = new AsyncLocalStorage<ReadonlySet<string>>();

/** A nested evaluation also makes every enclosing verdict depend on the live input. */
export function observeLiveConformanceInput(): void {
  for (let observation = observedInputs.getStore(); observation; observation = observation.parent) {
    observation.live = true;
  }
}

function markCycleOnActiveObservations(): void {
  for (let observation = observedInputs.getStore(); observation; observation = observation.parent) {
    observation.cycle = true;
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

interface ObservedAspectLike {
  isValid?: boolean;
  issues?: ValidationIssue[];
  evidenceIssues?: ValidationIssue[];
}

function isExcludedByPackModulePolicy(issue: ValidationIssue): boolean {
  return Boolean(issue.advisoryApplications?.some(app =>
    typeof app.ruleId === 'string'
    && app.ruleId.startsWith('pack:')
    && app.action === 'suppress'
    && typeof app.reason === 'string'
    && app.reason.startsWith('excluded-by-module-policy')));
}

function isNonBlockingOptionalTerminology(issue: ValidationIssue): boolean {
  return issue.code === 'terminology-binding-unverified'
    && !['error', 'fatal'].includes(issue.severity)
    && typeof issue.details === 'object'
    && issue.details !== null
    && ['preferred', 'example'].includes(String(issue.details.strength));
}

function isBlockingConformanceError(issue: ValidationIssue): boolean {
  return (issue.severity === 'error' || issue.severity === 'fatal')
    && issue.code !== 'structural-example-url';
}

function extractCacheableObservedVerdict(
  result: unknown,
): { verdict: boolean; failureIssues: ValidationIssue[] } | undefined {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return undefined;
  const aspectsRaw = Reflect.get(result, 'aspects');
  if (!Array.isArray(aspectsRaw) || aspectsRaw.length === 0) return undefined;
  const aspects = aspectsRaw as ObservedAspectLike[];
  for (const aspect of aspects) {
    if (!aspect || typeof aspect !== 'object' || !Array.isArray(aspect.issues)) return undefined;
    const issues = aspect.issues;
    const evidence = Array.isArray(aspect.evidenceIssues)
      ? aspect.evidenceIssues.filter(issue => !isExcludedByPackModulePolicy(issue))
      : issues;
    if (aspect.isValid === false && !issues.some(issue => issue.severity === 'error' || issue.severity === 'fatal')) {
      return undefined;
    }
    if (issues.some(isIncompleteConformanceIssue) || evidence.some(isIncompleteConformanceIssue)) {
      return undefined;
    }
    if (issues.some(isNonBlockingOptionalTerminology) || evidence.some(isNonBlockingOptionalTerminology)) {
      return undefined;
    }
  }
  const failureIssues = aspects
    .flatMap(aspect => aspect.issues ?? [])
    .filter(issue => isBlockingConformanceError(issue) && !isIncompleteConformanceIssue(issue));
  return { verdict: failureIssues.length === 0, failureIssues };
}

function extractBaseCycleKey(resource: Record<string, unknown>, profileKey: string): string | undefined {
  if (typeof resource.resourceType !== 'string' || !resource.resourceType) return undefined;
  if (typeof resource.id !== 'string' || !resource.id) return undefined;
  try {
    const parsed: unknown = JSON.parse(profileKey);
    const profileUrl = Array.isArray(parsed) && typeof parsed[0] === 'string' ? parsed[0] : profileKey;
    const baseCanonical = profileUrl.split('|')[0];
    return baseCanonical ? `${resource.resourceType}/${resource.id}|${baseCanonical}` : undefined;
  } catch {
    const baseCanonical = profileKey.split('|')[0];
    return baseCanonical ? `${resource.resourceType}/${resource.id}|${baseCanonical}` : undefined;
  }
}

function resourceReferencesContainingAncestor(
  resource: Record<string, unknown>,
  containingResource: Record<string, unknown> | undefined,
): boolean {
  if (!containingResource || containingResource === resource) return false;
  if (typeof containingResource.resourceType !== 'string' || typeof containingResource.id !== 'string' || !containingResource.id) {
    return false;
  }
  const targetSuffix = `${containingResource.resourceType}/${containingResource.id}`;
  const stack: unknown[] = [resource];
  const seen = new WeakSet<object>();
  let visited = 0;
  while (stack.length > 0 && visited < 4_096) {
    const node = stack.pop();
    visited++;
    if (typeof node === 'string') {
      if (node === targetSuffix || node.endsWith(`/${targetSuffix}`)) return true;
      continue;
    }
    if (!node || typeof node !== 'object' || seen.has(node)) continue;
    seen.add(node);
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) stack.push(node[i]);
    } else {
      for (const val of Object.values(node)) stack.push(val);
    }
  }
  return false;
}

export interface CachedConformanceOutcome {
  verdict: boolean | undefined;
  failureIssues: ValidationIssue[];
  incompleteIssues?: ValidationIssue[];
}

function cloneOutcome(outcome: CachedConformanceOutcome): CachedConformanceOutcome {
  return {
    verdict: outcome.verdict,
    failureIssues: outcome.failureIssues.length > 0 ? structuredClone(outcome.failureIssues) : [],
    ...(outcome.incompleteIssues?.length ? { incompleteIssues: structuredClone(outcome.incompleteIssues) } : {}),
  };
}

/** Session-owned verdicts, with bounded coalescing for identical offline questions. */
export class ProfileConformanceReuse {
  private readonly verdicts = new BoundedLruCache<string, CachedConformanceOutcome>(
    CONFORMANCE_VERDICT_CACHE_SIZE,
  );
  private readonly resolvedProfiles = new BoundedLruCache<string, object>(512);
  private readonly pendingProfiles = new Map<string, Promise<object | null>>();
  private readonly pending = new Map<string, Promise<void>>();
  private readonly waitingOn = new Map<string, Set<string>>();

  private wouldCycleOnPending(activeKeys: ReadonlySet<string> | undefined, targetKey: string): boolean {
    if (!activeKeys?.size) return false;
    if (activeKeys.has(targetKey)) return true;
    const visited = new Set<string>();
    const stack = [targetKey];
    while (stack.length > 0) {
      const current = stack.pop()!;
      if (visited.has(current)) continue;
      visited.add(current);
      for (const dep of this.waitingOn.get(current) ?? []) {
        if (activeKeys.has(dep)) return true;
        if (!visited.has(dep)) stack.push(dep);
      }
    }
    return false;
  }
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

  /** Reuse a frozen prepared profile resolved under the same basis, owner, and referencing profile. */
  resolveReferencedProfile<T extends object>(
    currentOwner: () => object,
    fhirVersion: string,
    referencingSourceKey: string,
    profileUrl: string,
    load: () => Promise<T | null>,
    canCache: (loaded: T) => boolean,
  ): Promise<T | null> {
    const basis = activeConformanceBasis();
    if (!basis) return load();
    const owner = currentOwner();
    const cacheKey = `${this.id(basis)}|${this.id(owner)}|${fhirVersion}|${referencingSourceKey}|${profileUrl}`;
    const cached = this.resolvedProfiles.get(cacheKey);
    if (cached) return Promise.resolve(cached as T);
    const inflight = this.pendingProfiles.get(cacheKey);
    if (inflight) return inflight as Promise<T | null>;
    const task = load().then(loaded => {
      if (loaded && activeConformanceBasis() === basis && currentOwner() === owner && canCache(loaded)) {
        this.resolvedProfiles.set(cacheKey, loaded);
      }
      return loaded;
    }).finally(() => {
      if (this.pendingProfiles.get(cacheKey) === task) this.pendingProfiles.delete(cacheKey);
    });
    this.pendingProfiles.set(cacheKey, task);
    return task;
  }

  question(input: ConformanceQuestion) {
    const basis = activeConformanceBasis();
    if (!basis || input.profileKey.length > 2_048) return undefined;
    const owner = input.currentOwner();
    const resources = [input.resource, input.enclosingBundle, input.containingResource];
    const inputs = [...resources, input.settings];
    const fingerprint = conformanceInputsFingerprint(inputs);
    if (!fingerprint) return undefined;
    const key = JSON.stringify([this.id(basis), this.id(owner), input.profileKey, input.fhirVersion,
      ...resources.map(resource => this.id(resource)), fingerprint]);
    const cycleKey = extractBaseCycleKey(input.resource, input.profileKey);
    const parentObservation = observedInputs.getStore();
    const activeKeys = activeQuestionKeys.getStore();
    const activeCycles = activeCycleKeys.getStore();

    if (activeKeys?.has(key) || (cycleKey !== undefined && activeCycles?.has(cycleKey))) {
      markCycleOnActiveObservations();
    }

    const stillCurrent = () => activeConformanceBasis() === basis && input.currentOwner() === owner;
    const sameInputs = () => conformanceInputsFingerprint(inputs) === fingerprint;
    const completed = this.verdicts.get(key);
    const childToken = parentObservation && completed === undefined ? Symbol('conformance-question') : undefined;
    if (childToken && parentObservation) {
      parentObservation.unsettledChildQuestions.add(childToken);
    }
    const clearChildToken = () => {
      if (childToken && parentObservation) {
        parentObservation.unsettledChildQuestions.delete(childToken);
      }
    };

    const pendingWouldCycle = this.wouldCycleOnPending(activeKeys, key);
    if (pendingWouldCycle) markCycleOnActiveObservations();
    const inflightAtCheck = !completed && !activeKeys?.has(key) && !pendingWouldCycle ? this.pending.get(key) : undefined;
    const waitForPending = inflightAtCheck
      ? async (): Promise<CachedConformanceOutcome | undefined> => {
          clearChildToken();
          if (this.wouldCycleOnPending(activeKeys, key)) { markCycleOnActiveObservations(); return undefined; }
          const recorded: string[] = [];
          for (const heldKey of activeKeys ?? []) {
            let deps = this.waitingOn.get(heldKey);
            if (!deps) { deps = new Set<string>(); this.waitingOn.set(heldKey, deps); }
            if (!deps.has(key)) { deps.add(key); recorded.push(heldKey); }
          }
          try { await inflightAtCheck; } finally {
            for (const heldKey of recorded) {
              const deps = this.waitingOn.get(heldKey);
              deps?.delete(key);
              if (deps?.size === 0) this.waitingOn.delete(heldKey);
            }
          }
          const settled = this.verdicts.get(key);
          return settled && stillCurrent() && sameInputs() ? cloneOutcome(settled) : undefined;
        }
      : undefined;

    return {
      completed: completed?.verdict,
      cachedOutcome: completed ? cloneOutcome(completed) : undefined,
      failureIssues: completed && completed.failureIssues.length > 0
        ? structuredClone(completed.failureIssues)
        : (completed ? [] : undefined),
      waitForPending,
      observe: async <T>(run: () => Promise<T>) => {
        clearChildToken();
        const observation: Observation = {
          live: false,
          cycle: false,
          unsettledChildQuestions: new Set<symbol>(),
          parent: parentObservation,
        };
        const shouldTrackPending = !activeKeys?.has(key) && !this.pending.has(key);
        let settlePending: (() => void) | undefined;
        let finish: (() => void) | undefined;
        let rememberCalled = false;
        let runThrew = false;
        let observedResult: unknown;

        const nextActiveKeys = new Set(activeKeys);
        nextActiveKeys.add(key);
        const nextCycleKeys = new Set(activeCycles);
        if (cycleKey !== undefined) nextCycleKeys.add(cycleKey);

        const canStoreVerdict = () =>
          !observation.live
          && !observation.cycle
          && observation.unsettledChildQuestions.size === 0
          && stillCurrent()
          && sameInputs();

        if (shouldTrackPending) {
          let resolvePending!: () => void;
          const pendingPromise = new Promise<void>(resolve => {
            resolvePending = resolve;
          });
          this.pending.set(key, pendingPromise);
          let settled = false;
          settlePending = () => {
            if (settled) return;
            settled = true;
            if (this.pending.get(key) === pendingPromise) {
              this.pending.delete(key);
            }
            resolvePending();
          };
          let finishScheduled = false;
          finish = () => {
            if (finishScheduled) return;
            finishScheduled = true;
            // Defer pending release across the caller's cycle-wrapper unwrap so
            // remember() commits verdicts before coalesced waiters resume.
            queueMicrotask(() => queueMicrotask(() => {
              if (!rememberCalled && !runThrew
                && typeof input.resource.id === 'string' && input.resource.id.length > 0
                && !resourceReferencesContainingAncestor(input.resource, input.containingResource)
                && canStoreVerdict()) {
                const auto = extractCacheableObservedVerdict(observedResult);
                if (auto) {
                  this.verdicts.set(key, cloneOutcome(auto));
                }
              }
              settlePending?.();
            }));
          };
        }

        const runInContext = () => activeQuestionKeys.run(
          nextActiveKeys,
          () => activeCycleKeys.run(nextCycleKeys, () => observedInputs.run(observation, run)),
        );

        let result: T;
        try {
          result = await runInContext();
          observedResult = result;
        } catch (error) {
          runThrew = true;
          settlePending?.();
          throw error;
        } finally {
          if (observation.cycle || observation.unsettledChildQuestions.size > 0) {
            markCycleOnActiveObservations();
          }
        }
        const rememberOutcome = (outcome: CachedConformanceOutcome) => {
          rememberCalled = true;
          if (canStoreVerdict()) {
            this.verdicts.set(key, cloneOutcome(outcome));
          }
          settlePending?.();
        };
        return {
          result,
          finish,
          rememberOutcome,
          remember: (verdict: boolean, failureIssues: ValidationIssue[] = []) => {
            rememberOutcome({ verdict, failureIssues });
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
