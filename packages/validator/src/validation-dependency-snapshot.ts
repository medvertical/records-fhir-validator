import { AsyncLocalStorage } from 'node:async_hooks';
import { isPackageCatalogPreparationActive, preparedPackageCatalog } from './core/package-catalog-preparation.js';
import { createDependencyComparison } from './validation-dependency-comparison.js';
import { capturedProfileContentKey, cloneDependency } from './validation-dependency-copy.js';
import { hashDependencyEncoding, preparedMetadataKey, serializeDependency, serializedDependencyBytes } from './validation-dependency-encoding.js';

export class ValidationDependencySnapshotLimitError extends Error {
  constructor() { super('Validation dependency snapshot is too large'); this.name = 'ValidationDependencySnapshotLimitError'; }
}

type DependencyKind = 'profile' | 'terminology';
interface CapturedDependency { kind: DependencyKind; lookupIdentity: string; value: Promise<unknown>; hash?: string }
interface DependencySnapshot {
  comparison: ReturnType<typeof createDependencyComparison>;
  operations?: ReadonlySet<string>;
  retainResultsOnLimit: boolean;
  sharedProfiles?: Map<string, { value: unknown; hash: string }>;
  captureStopped: boolean;
  entries: Map<string, CapturedDependency>;
  cachedValues: Map<string, unknown>;
  scopes: WeakMap<object, number>;
  nextScope: number;
  bytes: number;
  unattested: Set<string>;
}
const activeSnapshot = new AsyncLocalStorage<DependencySnapshot>();
interface BatchMetadataEntry { value: Promise<unknown>; bytes: number }
interface BatchMetadataCache {
  entries: Map<string, BatchMetadataEntry>;
  scopes: WeakMap<object, number>;
  nextScope: number;
  bytes: number;
}
const batchMetadataCache = new AsyncLocalStorage<BatchMetadataCache>();
export const isValidationDependencySnapshotActive = (options?: { evidenceOnly?: boolean }) => {
  const snapshot = activeSnapshot.getStore();
  return Boolean(snapshot && (!options?.evidenceOnly || !snapshot.operations));
};

/** A full evidence capture includes loader inputs outside the implicit package inventory. */
export function isFullValidationDependencySnapshotActive(): boolean {
  const snapshot = activeSnapshot.getStore();
  return snapshot !== undefined && snapshot.operations === undefined;
}
/** An implicit inventory and an unattested capture cannot bind a conformance verdict. */
export function capturedValidationDependencyBasis(): object | undefined {
  const snapshot = activeSnapshot.getStore();
  return snapshot && !snapshot.operations && !snapshot.unattested.size ? snapshot : undefined;
}
export const isBatchProfileMetadataCacheActive = () => batchMetadataCache.getStore() !== undefined;

export const PROFILE_REFERENCE_FALLBACK_INVENTORY = 'profile-reference-fallback-inventory';
const inventoryOperations = new Set(['load-referenced-profile', 'profile-reference-installed-manifests',
  'profile-reference-package-index', PROFILE_REFERENCE_FALLBACK_INVENTORY,
  'profile-reference-fallback-definition', 'profile-reference-example-directory']);
const batchMetadataOperations = new Set(['profile-reference-installed-manifests',
  'profile-reference-package-index', PROFILE_REFERENCE_FALLBACK_INVENTORY,
  'profile-reference-example-directory']);

/** The caller admits an immutable basis; selected definition bytes still pass their normal checks. */
export class ImmutableProfileMetadataScope {
  private owner: object | undefined;
  private metadata: BatchMetadataCache | undefined;

  run<T>(owner: object, operation: () => Promise<T>): Promise<T> {
    if (this.owner !== owner || !this.metadata) {
      this.owner = owner;
      this.metadata = newBatchMetadataCache();
    }
    const metadata = this.metadata;
    return batchMetadataCache.run(metadata, operation).catch((error: unknown) => {
      if (this.metadata === metadata) this.clear();
      throw error;
    });
  }

  clear(): void {
    this.owner = undefined;
    this.metadata = undefined;
  }
}

function newBatchMetadataCache(): BatchMetadataCache {
  return { entries: new Map(), scopes: new WeakMap(), nextScope: 0, bytes: 0 };
}

/** Keep only bounded package metadata across callback-bearing batches; resource captures remain separate. */
export function withBatchProfileMetadataCache<T>(operation: () => Promise<T>): Promise<T> {
  if (isValidationDependencySnapshotActive() || batchMetadataCache.getStore()) return operation();
  return batchMetadataCache.run(newBatchMetadataCache(), operation);
}

/** Reuse actual package reads per resource without activating unrelated terminology/host capture budgets. */
export function withProfileReferenceInventorySnapshot<T>(operation: () => Promise<T>): Promise<T> {
  if (isValidationDependencySnapshotActive()) return operation();
  return activeSnapshot.run({ ...newSnapshot(), operations: inventoryOperations }, operation);
}

/** Share package reads for one batch; large batches retain the existing per-resource path. */
export async function withProfileReferenceBatchSnapshot<T>(operation: () => Promise<T>): Promise<T> {
  if (isValidationDependencySnapshotActive()) return operation();
  const snapshot = { ...newSnapshot(), operations: inventoryOperations };
  try {
    const result = await activeSnapshot.run(snapshot, operation);
    if (!snapshot.unattested.has('Dependency snapshot exceeded its memory limit.')
      && !snapshot.unattested.has('Dependency snapshot exceeded its entry limit.')
      && !snapshot.unattested.has('The profile resolution owner changed during a dependency lookup.')) {
      return result;
    }
  } catch (error: unknown) {
    if (!(error instanceof ValidationDependencySnapshotLimitError)) throw error;
  }
  return operation();
}
const MAX_SNAPSHOT_BYTES = 64 * 1024 * 1024;
const MAX_SNAPSHOT_ENTRIES = 4096;

function newSnapshot(retainResultsOnLimit = false): DependencySnapshot {
  return {
    comparison: createDependencyComparison(), retainResultsOnLimit, captureStopped: false,
    sharedProfiles: retainResultsOnLimit ? new Map() : undefined,
    entries: new Map(), cachedValues: new Map(), scopes: new WeakMap(), nextScope: 0, bytes: 0, unattested: new Set(),
  };
}

function stopAtSnapshotLimit(snapshot: DependencySnapshot, reason: string): void {
  snapshot.unattested.add(reason);
  if (!snapshot.retainResultsOnLimit) throw new ValidationDependencySnapshotLimitError();
  snapshot.captureStopped = true;
}

/** Only cache hits are captured: an initial cache miss may be filled by its owning loader. */
export function captureValidationDependencyCacheHit<T>(
  operation: string, key: string, resolve: () => T,
): T {
  const snapshot = activeSnapshot.getStore();
  const comparison = snapshot && !snapshot.operations && !snapshot.captureStopped ? snapshot.comparison : undefined;
  return comparison ? comparison.capture('terminology', () => captureDependencyCacheHit(operation, key, resolve))
    : captureDependencyCacheHit(operation, key, resolve);
}

function captureDependencyCacheHit<T>(
  operation: string, key: string, resolve: () => T,
): T {
  const snapshot = activeSnapshot.getStore();
  if (!snapshot || snapshot.operations || snapshot.captureStopped) return resolve();
  const identity = hashDependencyEncoding(serializeDependency(['terminology', operation, key]));
  if (snapshot.cachedValues.has(identity)) return structuredClone(snapshot.cachedValues.get(identity)) as T;
  const value = resolve();
  if (value === undefined || value === null) return value;
  const detached = structuredClone(value);
  const encoded = serializeDependency(detached);
  const bytes = Buffer.byteLength(encoded);
  if (snapshot.bytes + bytes > MAX_SNAPSHOT_BYTES || snapshot.entries.size >= MAX_SNAPSHOT_ENTRIES) {
    stopAtSnapshotLimit(snapshot, 'Dependency snapshot exceeded its memory or entry limit.');
    return value;
  }
  snapshot.bytes += bytes;
  snapshot.cachedValues.set(identity, detached);
  snapshot.entries.set(identity, { kind: 'terminology', lookupIdentity: identity, value: Promise.resolve(detached), hash: hashDependencyEncoding(encoded) });
  return structuredClone(detached);
}

/** Capture lookup results before mutable caches; return detached values to every caller. */
export async function captureValidationDependency<T>(
  kind: DependencyKind, operation: string, arguments_: unknown, resolve: () => Promise<T>, reuseScope?: object, currentScope?: () => object, inventoryEligible = true,
): Promise<T> {
  const read = () => captureDependency(kind, operation, arguments_, resolve, reuseScope, currentScope, inventoryEligible);
  const snapshot = activeSnapshot.getStore();
  return snapshot && !snapshot.operations && !snapshot.captureStopped ? snapshot.comparison.capture(kind, read) : read();
}

async function captureDependency<T>(
  kind: DependencyKind, operation: string, arguments_: unknown, resolve: () => Promise<T>, reuseScope?: object, currentScope?: () => object, inventoryEligible = true,
): Promise<T> {
  const snapshot = activeSnapshot.getStore();
  const metadata = batchMetadataCache.getStore();
  const prepared = isPackageCatalogPreparationActive() && (!snapshot || snapshot.operations)
    && kind === 'profile' && inventoryEligible && batchMetadataOperations.has(operation);
  const read = prepared ? () => preparedPackageCatalog(preparedMetadataKey(operation, arguments_),
    async () => cloneDependency('profile', await resolve(), operation), {
      scope: reuseScope, currentScope, admit: usablePreparedMetadata,
      verifyIfUsed: operation === PROFILE_REFERENCE_FALLBACK_INVENTORY,
      copy: value => cloneDependency('profile', value, operation),
    }) : metadata && kind === 'profile' && inventoryEligible && batchMetadataOperations.has(operation)
    && (!snapshot || snapshot.operations)
    ? () => readBatchMetadata(metadata, operation, arguments_, resolve, reuseScope, currentScope, !snapshot)
    : resolve;
  if (!snapshot || snapshot.captureStopped
    || (snapshot.operations && (!inventoryEligible || kind !== 'profile' || !snapshot.operations.has(operation)))) return read();
  const lookupIdentity = hashDependencyEncoding(serializeDependency([kind, operation, arguments_]));
  let scopeId = reuseScope && snapshot.scopes.get(reuseScope);
  if (reuseScope && scopeId === undefined) {
    scopeId = snapshot.nextScope++;
    snapshot.scopes.set(reuseScope, scopeId);
  }
  const key = reuseScope ? `${lookupIdentity}:${scopeId}` : lookupIdentity;
  let entry = snapshot.entries.get(key);
  if (!entry) {
    if (snapshot.entries.size >= MAX_SNAPSHOT_ENTRIES) {
      stopAtSnapshotLimit(snapshot, 'Dependency snapshot exceeded its entry limit.');
      return read();
    }
    let complete!: (value: T | PromiseLike<T>) => void;
    let fail!: (reason: unknown) => void;
    const lookup = new Promise<T>((resolveValue, rejectValue) => { complete = resolveValue; fail = rejectValue; });
    const captured: CapturedDependency = { kind, lookupIdentity, value: lookup.then(value => {
      if (snapshot.captureStopped) {
        snapshot.entries.delete(key);
        return value;
      }
      if (currentScope && currentScope() !== reuseScope) {
        snapshot.unattested.add('The profile resolution owner changed during a dependency lookup.');
      }
      const detached = cloneDependency(kind, value, operation);
      const profileKey = snapshot.sharedProfiles && kind === 'profile'
        ? capturedProfileContentKey(detached, operation) : undefined;
      const shared = profileKey ? snapshot.sharedProfiles?.get(profileKey) : undefined;
      if (shared) {
        captured.hash = shared.hash;
        return shared.value;
      }
      const encoded = snapshot.operations ? undefined : serializeDependency(detached);
      const bytes = encoded === undefined ? serializedDependencyBytes(detached) : Buffer.byteLength(encoded);
      if (snapshot.bytes + bytes > MAX_SNAPSHOT_BYTES) {
        stopAtSnapshotLimit(snapshot, 'Dependency snapshot exceeded its memory limit.');
        snapshot.entries.delete(key);
        return detached;
      }
      snapshot.bytes += bytes;
      if (encoded !== undefined) {
        captured.hash = hashDependencyEncoding(encoded);
        if (profileKey) snapshot.sharedProfiles?.set(profileKey, { value: detached, hash: captured.hash });
      }
      return detached;
    }) };
    snapshot.entries.set(key, captured);
    entry = captured;
    // Reserve first, then bind actual lookup inputs in the initiating call.
    // Deferring resolve lets mutable owner settings change under this key.
    try { complete(read()); } catch (error) { fail(error); }
  }
  try {
    return cloneDependency(kind, await entry.value, operation) as T;
  } catch (error) {
    snapshot.unattested.add('A validation dependency could not be captured.');
    throw error;
  }
}

function usablePreparedMetadata(value: unknown): boolean {
  if (value == null) return false;
  if (Array.isArray(value)) return value.every(usablePreparedMetadata);
  return typeof value !== 'object'
    || (!('unavailableCause' in value) && (!('status' in value) || value.status !== 'unavailable'));
}

const MAX_BATCH_METADATA_BYTES = 16 * 1024 * 1024;
const MAX_BATCH_METADATA_ENTRIES = 128;

async function readBatchMetadata<T>(
  cache: BatchMetadataCache, operation: string, arguments_: unknown, resolve: () => Promise<T>,
  reuseScope?: object, currentScope?: () => object, detachForCaller = true,
): Promise<T> {
  const lookupIdentity = hashDependencyEncoding(serializeDependency([operation, arguments_]));
  let scopeId = reuseScope && cache.scopes.get(reuseScope);
  if (reuseScope && scopeId === undefined) {
    scopeId = cache.nextScope++;
    cache.scopes.set(reuseScope, scopeId);
  }
  const key = reuseScope ? `${lookupIdentity}:${scopeId}` : lookupIdentity;
  let entry = cache.entries.get(key);
  if (!entry) {
    const pending: BatchMetadataEntry = { value: Promise.resolve(undefined), bytes: 0 };
    pending.value = resolve().then(value => {
      const detached = cloneDependency('profile', value, operation);
      if (detached && typeof detached === 'object' && 'status' in detached && detached.status === 'unavailable') {
        if (cache.entries.get(key) === pending) cache.entries.delete(key);
        return detached;
      }
      if (currentScope && currentScope() !== reuseScope) {
        if (cache.entries.get(key) === pending) cache.entries.delete(key);
        return detached;
      }
      if (cache.entries.get(key) !== pending) {
        return detached;
      }
      const bytes = serializedDependencyBytes(detached);
      if (bytes > MAX_BATCH_METADATA_BYTES) {
        cache.entries.delete(key);
        return detached;
      }
      pending.bytes = bytes;
      cache.bytes += bytes;
      while (cache.bytes > MAX_BATCH_METADATA_BYTES || cache.entries.size > MAX_BATCH_METADATA_ENTRIES) {
        const oldest = cache.entries.keys().next().value;
        if (oldest === undefined) break;
        const discarded = cache.entries.get(oldest)!;
        cache.entries.delete(oldest);
        cache.bytes -= discarded.bytes;
      }
      return detached;
    }, error => { if (cache.entries.get(key) === pending) cache.entries.delete(key); throw error; });
    cache.entries.set(key, pending);
    entry = pending;
  } else {
    cache.entries.delete(key);
    cache.entries.set(key, entry);
  }
  const value = await entry.value as T;
  return detachForCaller ? cloneDependency('profile', value, operation) : value;
}

/** Online query responses cannot attest the terminology dataset behind different queries. */
export function markValidationDependencyUnattested(reason: string): void {
  activeSnapshot.getStore()?.unattested.add(reason);
}

export function createValidationDependencySnapshot({
  requireProfileLookup = true,
  retainResultsOnLimit = false,
}: { requireProfileLookup?: boolean; retainResultsOnLimit?: boolean } = {}) {
  const snapshot = newSnapshot(retainResultsOnLimit);
  function evidence() {
      const entries = [...snapshot.entries.entries()].sort(([left], [right]) => left.localeCompare(right));
      const profileCount = entries.filter(([, entry]) => entry.kind === 'profile').length;
      const terminologyCount = entries.length - profileCount;
      const reasons = [...snapshot.unattested];
      if (requireProfileLookup && profileCount === 0) reasons.push('The runtime did not capture its profile dependencies.');
      if (entries.some(([, entry]) => !entry.hash)) reasons.push('Some dependency lookups are incomplete.');
      return {
        status: reasons.length ? 'unattested' as const : 'captured' as const,
        hash: hashDependencyEncoding(serializeDependency(entries.map(([, entry]) => [entry.lookupIdentity, entry.hash]).sort((left, right) =>
          serializeDependency(left).localeCompare(serializeDependency(right))))),
        profileCount, terminologyCount,
        ...(reasons.length ? { reason: reasons.join(' ') } : {}),
      };
  }
  return {
    run: <T>(operation: () => Promise<T>): Promise<T> => activeSnapshot.run(snapshot, operation),
    markUnattested: (reason: string) => { snapshot.unattested.add(reason); },
    evidence,
    comparisonEvidence() {
      const trace = evidence(), comparison = snapshot.comparison.evidence();
      return { ...trace, ...comparison, ...(requireProfileLookup && !comparison.profileCount
        ? { status: 'unattested' as const, reason: 'The runtime did not capture consumed profile definitions.' } : {}) };
    },
  };
}
