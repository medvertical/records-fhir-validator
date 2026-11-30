import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';

interface PreparedEntry {
  value: unknown;
  fingerprint: string;
  bytes: number;
  verify: () => Promise<string | undefined>;
  verificationRequired: boolean;
}
interface Preparation {
  entries: Map<string, PreparedEntry>;
  owners: WeakMap<object, number>;
  nextOwner: number;
  token: object;
  cleanups: Set<() => void>;
  bytes: number;
  generation: number;
  closed: boolean;
  changed: boolean;
}
interface PreparationOptions<T> {
  admit?: (value: T) => boolean;
  verifyIfUsed?: boolean;
  fingerprint?: (value: T) => string | undefined;
  verifyFingerprint?: () => Promise<string | undefined>;
  copy?: (value: T) => T;
  scope?: object;
  currentScope?: () => object;
}

const active = new AsyncLocalStorage<Preparation | undefined>();
const MAX_ENTRIES = 256;
const MAX_BYTES = 32 * 1024 * 1024;
const MAX_ENTRY_BYTES = 2 * 1024 * 1024;
const VERIFY_CONCURRENCY = 32;
let generation = 0;

export class PreparedProfileBasisChangedError extends Error {
  constructor() {
    super('The local profile basis changed during validation');
    this.name = 'PreparedProfileBasisChangedError';
  }
}

export function clearPreparedPackageDefinitions(): void {
  generation++;
}

export function isPackageCatalogPreparationActive(): boolean {
  const preparation = active.getStore();
  return preparation !== undefined && !preparation.closed;
}

export function currentPreparedPackageBasis(): object | undefined {
  const preparation = active.getStore();
  return preparation && !preparation.closed && !preparation.changed && preparation.generation === generation
    ? preparation.token : undefined;
}

export function preparedPackageCatalogBasis(key: string, value: unknown): object | undefined {
  return active.getStore()?.entries.get(key)?.value === value ? currentPreparedPackageBasis() : undefined;
}

export function requirePreparedPackageCatalogVerification(key: string, scope?: object): void {
  const preparation = active.getStore();
  if (!preparation || preparation.closed) return;
  const owner = scope && preparation.owners.get(scope);
  if (scope && owner === undefined) return;
  const entry = preparation.entries.get(scope ? `${owner}:${key}` : key);
  if (entry) entry.verificationRequired = true;
}

export function onPreparedPackageBasisClosed(cleanup: () => void): void {
  const preparation = active.getStore();
  if (preparation && !preparation.closed) preparation.cleanups.add(cleanup);
  else cleanup();
}

/** Positive local reads form a temporary basis; no result escapes before fresh verification. */
export async function withPackageCatalogPreparation<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  if (active.getStore()) return operation();
  const preparation: Preparation = { entries: new Map(), owners: new WeakMap(), nextOwner: 0,
    token: Object.freeze({}), cleanups: new Set(), bytes: 0, generation, closed: false, changed: false };
  const task = active.run(preparation, async () => {
    try {
      const result = await operation();
      close(preparation);
      await active.run(undefined, () => verify(preparation, signal));
      if (preparation.changed || preparation.generation !== generation) throw new PreparedProfileBasisChangedError();
      return result;
    } finally {
      close(preparation);
      preparation.entries.clear();
    }
  });
  if (!signal) return task;
  const interrupted = Promise.withResolvers<never>();
  const stop = () => {
    close(preparation);
    preparation.entries.clear();
    interrupted.reject(signal.reason);
  };
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) stop();
  return Promise.race([task, interrupted.promise]).finally(() => signal.removeEventListener('abort', stop));
}

function close(preparation: Preparation): void {
  preparation.closed = true;
  for (const cleanup of preparation.cleanups) cleanup();
  preparation.cleanups.clear();
}

/** Callers supply metadata only and retain ownership of detaching mutable return values. */
export async function preparedPackageCatalog<T>(
  key: string, read: () => Promise<T>, options: PreparationOptions<T> = {},
): Promise<T> {
  const preparation = active.getStore();
  if (!preparation || preparation.closed || Buffer.byteLength(key) > 16_384) return read();
  if (options.scope) {
    let owner = preparation.owners.get(options.scope);
    if (owner === undefined) {
      owner = preparation.nextOwner++;
      preparation.owners.set(options.scope, owner);
    }
    key = `${owner}:${key}`;
  }
  const previous = preparation.entries.get(key);
  if (previous) return options.copy ? options.copy(previous.value as T) : previous.value as T;

  // Reserve only completed, usable reads. Concurrent unknowns retain independent source lookups.
  const value = await read();
  if (options.currentScope && options.currentScope() !== options.scope) preparation.changed = true;
  if (preparation.closed || !(options.admit?.(value) ?? value != null)) return value;
  let encoded: string | undefined;
  const encodeOnce = () => {
    if (encoded === undefined) encoded = encode(value);
    return encoded;
  };
  const fingerprintOf = options.fingerprint ?? ((item: T) => {
    const raw = item === value ? encodeOnce() : encode(item);
    return raw === undefined ? undefined : hashEncoded(raw);
  });
  const verifyFingerprintOf = options.fingerprint ?? ((item: T) => {
    const raw = encode(item);
    return raw === undefined ? undefined : hashEncoded(raw);
  });
  const fingerprint = fingerprintOf(value);
  if (fingerprint === undefined) return value;
  const raw = encodeOnce();
  if (raw === undefined) return value;
  const bytes = Buffer.byteLength(raw) + Buffer.byteLength(key);
  if (bytes > MAX_ENTRY_BYTES) return value;
  const concurrent = preparation.entries.get(key);
  if (concurrent) {
    if (concurrent.fingerprint !== fingerprint) preparation.changed = true;
    else return options.copy ? options.copy(concurrent.value as T) : concurrent.value as T;
  } else if (preparation.entries.size < MAX_ENTRIES && preparation.bytes + bytes <= MAX_BYTES) {
    preparation.entries.set(key, { value, fingerprint, bytes, verificationRequired: !options.verifyIfUsed, verify: async () => {
      if (options.currentScope && options.currentScope() !== options.scope) throw new PreparedProfileBasisChangedError();
      const current = options.verifyFingerprint ? await options.verifyFingerprint() : verifyFingerprintOf(await read());
      if (options.currentScope && options.currentScope() !== options.scope) throw new PreparedProfileBasisChangedError();
      return current;
    } });
    preparation.bytes += bytes;
  }
  return options.copy ? options.copy(value) : value;
}

async function verify(preparation: Preparation, signal?: AbortSignal): Promise<void> {
  const entries = [...preparation.entries.values()].filter(entry => entry.verificationRequired);
  for (let offset = 0; offset < entries.length; offset += VERIFY_CONCURRENCY) {
    signal?.throwIfAborted();
    const outcomes = await Promise.allSettled(entries.slice(offset, offset + VERIFY_CONCURRENCY).map(async entry => {
      if (await entry.verify() !== entry.fingerprint) throw new PreparedProfileBasisChangedError();
    }));
    signal?.throwIfAborted();
    if (outcomes.some(outcome => outcome.status === 'rejected')) throw new PreparedProfileBasisChangedError();
  }
}

function encode(value: unknown): string | undefined {
  try {
    return JSON.stringify(value, (_key, item: unknown) => item instanceof Map ? [...item] : item);
  } catch {
    return undefined;
  }
}

function hashEncoded(encoded: string): string {
  return createHash('sha256').update(encoded).digest('hex');
}
