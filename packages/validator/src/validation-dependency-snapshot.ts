import { AsyncLocalStorage } from 'node:async_hooks';
import { isPackageCatalogPreparationActive, preparedPackageCatalog } from './core/package-catalog-preparation.js';
import { capturedProfileContentKey, cloneCacheHitValue, cloneDependency, getBatchMetadataCache, hashDependencyEncoding, ImmutableProfileMetadataScope, isBatchProfileMetadataCacheActive, isDeeplyFrozenPlainJson, preparedMetadataKey, readBatchMetadata, withBatchProfileMetadataCache as runWithBatchProfileMetadataCache, serializedDependencyBytes, serializeDependency, usablePreparedMetadata } from './validation-dependency-encoding.js';

type Kind = 'profile' | 'terminology';

/** Hash consumed definitions, excluding the cache-dependent reads that materialized them. */
export function createDependencyComparison() {
  const activeKinds = new AsyncLocalStorage<ReadonlySet<Kind>>();
  const contents = new Map<Kind, Set<string>>([['profile', new Set()], ['terminology', new Set()]]);
  function record(kind: Kind, value: unknown) {
    if (value && typeof value === 'object' && 'codeSystem' in value && 'blocked' in value && value.blocked === false) value = value.codeSystem;
    contents.get(kind)!.add(hashDependencyEncoding(serializeDependency(value) ?? 'null'));
  }
  return {
    capture<T>(kind: Kind, resolve: () => T): T {
      const parents = activeKinds.getStore() ?? new Set<Kind>();
      if (parents.has(kind)) return resolve();
      const result = activeKinds.run(new Set([...parents, kind]), resolve);
      if (result instanceof Promise) return result.then(value => { record(kind, value); return value; }) as T;
      record(kind, result);
      return result;
    },
    evidence() {
      const entries = [...contents].flatMap(([kind, hashes]) => [...hashes].map(hash => `${kind}:${hash}`)).sort();
      return { hash: hashDependencyEncoding(JSON.stringify(entries)), profileCount: contents.get('profile')!.size,
        terminologyCount: contents.get('terminology')!.size };
    },
  };
}

export { ImmutableProfileMetadataScope, isBatchProfileMetadataCacheActive };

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
  comparisonRecorded: Set<string>;
  scopes: WeakMap<object, number>;
  nextScope: number;
  bytes: number;
  unattested: Set<string>;
}
const activeSnapshot = new AsyncLocalStorage<DependencySnapshot>();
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
export const PROFILE_REFERENCE_FALLBACK_INVENTORY = 'profile-reference-fallback-inventory';
const inventoryOperations = new Set(['load-referenced-profile', 'profile-reference-installed-manifests',
  'profile-reference-package-index', PROFILE_REFERENCE_FALLBACK_INVENTORY,
  'profile-reference-fallback-definition', 'profile-reference-example-directory']);
const batchMetadataOperations = new Set(['profile-reference-installed-manifests',
  'profile-reference-package-index', PROFILE_REFERENCE_FALLBACK_INVENTORY,
  'profile-reference-example-directory']);

/** Keep only bounded package metadata across callback-bearing batches; resource captures remain separate. */
export function withBatchProfileMetadataCache<T>(operation: () => Promise<T>): Promise<T> {
  if (isValidationDependencySnapshotActive() || getBatchMetadataCache()) return operation();
  return runWithBatchProfileMetadataCache(operation);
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
    entries: new Map(), cachedValues: new Map(), comparisonRecorded: new Set(),
    scopes: new WeakMap(), nextScope: 0, bytes: 0, unattested: new Set(),
  };
}

function stopAtSnapshotLimit(snapshot: DependencySnapshot, reason: string): void {
  snapshot.unattested.add(reason);
  if (!snapshot.retainResultsOnLimit) throw new ValidationDependencySnapshotLimitError();
  snapshot.captureStopped = true;
}

const MAX_TERMINOLOGY_IDENTITY_ENTRIES = 4096;

interface ImmutableCacheHitMetadata {
  bytes: number;
  hash: string;
}

const immutableCacheHitMetadata = new WeakMap<object, ImmutableCacheHitMetadata>();
const activeTerminologyComparison = new AsyncLocalStorage<boolean>();
const terminologyIdentityCache = new Map<string, Map<string, string>>();

function terminologyLookupIdentity(operation: string, key: string): string {
  let byKey = terminologyIdentityCache.get(operation);
  const cached = byKey?.get(key);
  if (cached !== undefined) return cached;
  const encoded = typeof operation === 'string' && typeof key === 'string'
    ? `["terminology",${JSON.stringify(operation)},${JSON.stringify(key)}]`
    : serializeDependency(['terminology', operation, key]);
  const identity = hashDependencyEncoding(encoded);
  if (typeof operation === 'string' && typeof key === 'string') {
    if (!byKey) {
      byKey = new Map();
      terminologyIdentityCache.set(operation, byKey);
    }
    if (byKey.size >= MAX_TERMINOLOGY_IDENTITY_ENTRIES) {
      const oldest = byKey.keys().next().value;
      if (oldest !== undefined) byKey.delete(oldest);
    }
    byKey.set(key, identity);
  }
  return identity;
}

function getOrComputeImmutableMetadata(value: object): ImmutableCacheHitMetadata | undefined {
  const cached = immutableCacheHitMetadata.get(value);
  if (cached !== undefined) return cached;
  if (!isDeeplyFrozenPlainJson(value)) return undefined;
  const encoded = serializeDependency(value);
  const metadata: ImmutableCacheHitMetadata = {
    bytes: Buffer.byteLength(encoded),
    hash: hashDependencyEncoding(encoded),
  };
  immutableCacheHitMetadata.set(value, metadata);
  return metadata;
}

const isKnownImmutable = (obj: object) => immutableCacheHitMetadata.has(obj);

/** Only cache hits are captured: an initial cache miss may be filled by its owning loader. */
export function captureValidationDependencyCacheHit<T>(
  operation: string, key: string, resolve: () => T,
): T {
  const snapshot = activeSnapshot.getStore();
  if (!snapshot || snapshot.operations || snapshot.captureStopped) return resolve();
  const identity = terminologyLookupIdentity(operation, key);
  if (snapshot.cachedValues.has(identity) && snapshot.comparisonRecorded.has(identity)) {
    return cloneCacheHitValue(snapshot.cachedValues.get(identity), isKnownImmutable) as T;
  }
  if (activeTerminologyComparison.getStore()) {
    return captureDependencyCacheHitWithIdentity(snapshot, identity, resolve);
  }
  const result = snapshot.comparison.capture('terminology', () =>
    activeTerminologyComparison.run(true, () => captureDependencyCacheHitWithIdentity(snapshot, identity, resolve)));
  if (snapshot.cachedValues.has(identity)) {
    snapshot.comparisonRecorded.add(identity);
  }
  return result;
}

function captureDependencyCacheHitWithIdentity<T>(
  snapshot: DependencySnapshot, identity: string, resolve: () => T,
): T {
  if (snapshot.cachedValues.has(identity)) {
    return cloneCacheHitValue(snapshot.cachedValues.get(identity), isKnownImmutable) as T;
  }
  const value = resolve();
  if (value === undefined || value === null) return value;
  const immutableMeta = typeof value === 'object' ? getOrComputeImmutableMetadata(value) : undefined;
  if (immutableMeta) {
    if (snapshot.bytes + immutableMeta.bytes > MAX_SNAPSHOT_BYTES || snapshot.entries.size >= MAX_SNAPSHOT_ENTRIES) {
      stopAtSnapshotLimit(snapshot, 'Dependency snapshot exceeded its memory or entry limit.');
      return value;
    }
    snapshot.bytes += immutableMeta.bytes;
    snapshot.cachedValues.set(identity, value);
    snapshot.entries.set(identity, {
      kind: 'terminology',
      lookupIdentity: identity,
      value: Promise.resolve(value),
      hash: immutableMeta.hash,
    });
    return value;
  }
  const detached = cloneCacheHitValue(value, isKnownImmutable);
  const encoded = serializeDependency(detached);
  const bytes = Buffer.byteLength(encoded);
  if (snapshot.bytes + bytes > MAX_SNAPSHOT_BYTES || snapshot.entries.size >= MAX_SNAPSHOT_ENTRIES) {
    stopAtSnapshotLimit(snapshot, 'Dependency snapshot exceeded its memory or entry limit.');
    return value;
  }
  snapshot.bytes += bytes;
  snapshot.cachedValues.set(identity, detached);
  snapshot.entries.set(identity, {
    kind: 'terminology',
    lookupIdentity: identity,
    value: Promise.resolve(detached),
    hash: hashDependencyEncoding(encoded),
  });
  return cloneCacheHitValue(detached, isKnownImmutable);
}

/** Capture lookup results before mutable caches; return detached values to every caller. */
export async function captureValidationDependency<T>(
  kind: DependencyKind, operation: string, arguments_: unknown, resolve: () => Promise<T>, reuseScope?: object, currentScope?: () => object, inventoryEligible = true,
): Promise<T> {
  const read = () => captureDependency(kind, operation, arguments_, resolve, reuseScope, currentScope, inventoryEligible);
  const snapshot = activeSnapshot.getStore();
  if (!snapshot || snapshot.operations || snapshot.captureStopped) return read();
  if (kind === 'terminology') {
    return snapshot.comparison.capture(kind, () => activeTerminologyComparison.run(true, read));
  }
  return snapshot.comparison.capture(kind, read);
}

async function captureDependency<T>(
  kind: DependencyKind, operation: string, arguments_: unknown, resolve: () => Promise<T>, reuseScope?: object, currentScope?: () => object, inventoryEligible = true,
): Promise<T> {
  const snapshot = activeSnapshot.getStore();
  const metadata = getBatchMetadataCache();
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
