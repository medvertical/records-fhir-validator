interface TimedCacheEntry<T> {
  result: T;
  cachedAt: number;
}

const DEFAULT_CACHE_TTL_MS = 120 * 60 * 1000;
const DEFAULT_MAX_CACHE_SIZE = 25_000;

export interface TerminologyTimedLruCacheOptions {
  ttlMs?: number;
  maxSize?: number;
}

export class TerminologyTimedLruCache<T> {
  private readonly entries = new Map<string, TimedCacheEntry<T>>();
  private readonly ttlMs: number;
  private readonly maxSize: number;

  constructor(options?: TerminologyTimedLruCacheOptions) {
    this.ttlMs = options?.ttlMs ?? DEFAULT_CACHE_TTL_MS;
    this.maxSize = options?.maxSize ?? DEFAULT_MAX_CACHE_SIZE;
  }

  get(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (Date.now() - entry.cachedAt > this.ttlMs) {
      this.entries.delete(key);
      return undefined;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.result;
  }

  set(key: string, result: T): void {
    if (this.entries.size >= this.maxSize) {
      const oldest = this.entries.keys().next().value;
      if (oldest) this.entries.delete(oldest);
    }
    this.entries.set(key, { result, cachedAt: Date.now() });
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }

  keys(): IterableIterator<string> {
    return this.entries.keys();
  }
}
