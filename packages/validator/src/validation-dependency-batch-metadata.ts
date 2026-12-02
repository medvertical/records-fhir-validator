import { AsyncLocalStorage } from 'node:async_hooks';
import { cloneDependency } from './validation-dependency-copy.js';
import { hashDependencyEncoding, serializeDependency, serializedDependencyBytes } from './validation-dependency-encoding.js';

interface BatchMetadataEntry {
  value: Promise<unknown>;
  bytes: number;
}

export interface BatchMetadataCache {
  entries: Map<string, BatchMetadataEntry>;
  scopes: WeakMap<object, number>;
  nextScope: number;
  bytes: number;
}

const batchMetadataCache = new AsyncLocalStorage<BatchMetadataCache>();

export const isBatchProfileMetadataCacheActive = () => batchMetadataCache.getStore() !== undefined;
export const getBatchMetadataCache = (): BatchMetadataCache | undefined => batchMetadataCache.getStore();

export function withBatchProfileMetadataCache<T>(operation: () => Promise<T>): Promise<T> {
  return batchMetadataCache.run(newBatchMetadataCache(), operation);
}

export function newBatchMetadataCache(): BatchMetadataCache {
  return { entries: new Map(), scopes: new WeakMap(), nextScope: 0, bytes: 0 };
}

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

export function usablePreparedMetadata(value: unknown): boolean {
  if (value == null) return false;
  if (Array.isArray(value)) return value.every(usablePreparedMetadata);
  return typeof value !== 'object'
    || (!('unavailableCause' in value) && (!('status' in value) || value.status !== 'unavailable'));
}

const MAX_BATCH_METADATA_BYTES = 16 * 1024 * 1024;
const MAX_BATCH_METADATA_ENTRIES = 128;

export async function readBatchMetadata<T>(
  cache: BatchMetadataCache,
  operation: string,
  arguments_: unknown,
  resolve: () => Promise<T>,
  reuseScope?: object,
  currentScope?: () => object,
  detachForCaller = true,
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
