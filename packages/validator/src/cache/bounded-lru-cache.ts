export class BoundedLruCache<Key, Value> {
  private readonly entries = new Map<Key, Value>();
  private readonly maxEntries: number;

  constructor(maxEntries: number) {
    this.maxEntries = Number.isFinite(maxEntries)
      ? Math.max(1, Math.trunc(maxEntries))
      : 1;
  }

  has(key: Key): boolean {
    return this.entries.has(key);
  }

  get(key: Key): Value | undefined {
    const value = this.entries.get(key);
    if (value === undefined) return undefined;
    this.entries.delete(key);
    this.entries.set(key, value);
    return value;
  }

  set(key: Key, value: Value): void {
    this.entries.delete(key);
    this.entries.set(key, value);
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
    }
  }

  delete(key: Key): void {
    this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }

  keys(): IterableIterator<Key> {
    return this.entries.keys();
  }

  get size(): number {
    return this.entries.size;
  }
}

type Entry<T extends object> = { value: T | null } | { reference: WeakRef<T> };

/** Immutable source artifacts can be reloaded without keeping whole catalogs alive. */
export class CollectableDefinitionCache<T extends object> {
  private readonly entries: BoundedLruCache<string, Entry<T>>;

  constructor(maxEntries: number) {
    this.entries = new BoundedLruCache(maxEntries);
  }

  get(key: string): T | null | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if ('value' in entry) return entry.value;
    const value = entry.reference.deref();
    if (value === undefined) this.entries.delete(key);
    return value;
  }

  has(key: string): boolean { return this.get(key) !== undefined; }

  set(key: string, value: T | null, collectable = false): void {
    this.entries.set(key, collectable && value !== null
      ? { reference: new WeakRef(value) } : { value });
  }

  keys(): IterableIterator<string> { return this.entries.keys(); }
  delete(key: string): void { this.entries.delete(key); }
  clear(): void { this.entries.clear(); }
  get size(): number { return this.entries.size; }
}
