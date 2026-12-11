import { parseReference, type ReferenceParseResult } from './reference-type-extractor.js';
import type { ReferenceResourceFetcher } from './reference-fetch-deadline.js';

interface SharedRead {
  controller: AbortController;
  promise: Promise<unknown>;
  consumers: number;
  settled: boolean;
}

interface CacheEntry {
  resource: unknown;
  bytes: number;
}

interface ReferenceReadClient {
  getResource?: (resourceType: string, id: string, options?: { signal?: AbortSignal }) => Promise<unknown>;
  getResourceVersion?: (
    resourceType: string,
    id: string,
    versionId: string,
    options?: { signal?: AbortSignal },
  ) => Promise<unknown>;
  getBaseUrl?: () => string;
  baseUrl?: string;
}

const TERMINAL_NOT_FOUND_STATUSES = new Set([404, 410]);
const MAX_CACHE_ENTRIES = 5_000;
const MAX_CACHE_BYTES = 32 * 1024 * 1024;
const NEGATIVE_ENTRY_BYTES = 64;

function isTerminalNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { status?: unknown; statusCode?: unknown; response?: { status?: unknown } };
  const status = Number(candidate.status ?? candidate.statusCode ?? candidate.response?.status);
  return TERMINAL_NOT_FOUND_STATUSES.has(status);
}

function normalizeBaseUrl(raw: string | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    const pathname = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.origin}${pathname}`.toLowerCase();
  } catch {
    return trimmed.replace(/\/+$/, '').toLowerCase();
  }
}

function resolveClientBaseUrl(client: ReferenceReadClient): string | null {
  if (typeof client.getBaseUrl === 'function') {
    return normalizeBaseUrl(client.getBaseUrl());
  }
  return normalizeBaseUrl(client.baseUrl);
}

function matchesClientBaseUrl(parsed: ReferenceParseResult, clientBaseUrl: string | null): boolean {
  if (!clientBaseUrl) return false;
  if (parsed.baseUrl && normalizeBaseUrl(parsed.baseUrl) === clientBaseUrl) return true;
  if (!parsed.resourceType || !parsed.resourceId) return false;
  try {
    const refUrl = new URL(parsed.originalReference.split('|')[0]);
    const normalizedFull = `${refUrl.origin}${refUrl.pathname.replace(/\/+$/, '')}`.toLowerCase();
    const expectedPrefix = `${clientBaseUrl}/${parsed.resourceType.toLowerCase()}/${parsed.resourceId.toLowerCase()}`;
    return normalizedFull === expectedPrefix || normalizedFull.startsWith(`${expectedPrefix}/_history/`);
  } catch {
    return false;
  }
}

function estimatePayloadBytes(value: unknown): number {
  if (value === null || value === undefined) return NEGATIVE_ENTRY_BYTES;
  try {
    return Buffer.byteLength(JSON.stringify(value), 'utf8');
  } catch {
    return 1024;
  }
}

/** Payloads live only as long as this validation session, with a bounded entry + byte cache. */
export function createReferenceResourceFetcher(client: unknown): ReferenceResourceFetcher | undefined {
  if (!client || typeof client !== 'object') return undefined;
  const typedClient = client as ReferenceReadClient;
  const getResource = typedClient.getResource;
  if (typeof getResource !== 'function') return undefined;
  const getResourceVersion = typeof typedClient.getResourceVersion === 'function'
    ? typedClient.getResourceVersion
    : undefined;
  const clientBaseUrl = resolveClientBaseUrl(typedClient);
  const completed = new Map<string, CacheEntry>();
  const pending = new Map<string, SharedRead>();
  let cachedBytes = 0;

  const setCacheEntry = (key: string, resource: unknown): void => {
    const bytes = estimatePayloadBytes(resource);
    if (bytes > MAX_CACHE_BYTES) return;
    const existing = completed.get(key);
    if (existing) {
      cachedBytes -= existing.bytes;
      completed.delete(key);
    }
    while (completed.size >= MAX_CACHE_ENTRIES || (cachedBytes + bytes > MAX_CACHE_BYTES && completed.size > 0)) {
      const oldestKey = completed.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = completed.get(oldestKey);
      if (oldest) cachedBytes -= oldest.bytes;
      completed.delete(oldestKey);
    }
    completed.set(key, { resource, bytes });
    cachedBytes += bytes;
  };

  return async (reference, options) => {
    options?.signal?.throwIfAborted();
    const parsed = parseReference(reference);
    if (!parsed.isValid || !parsed.resourceType || !parsed.resourceId) return null;

    if (parsed.referenceType === 'absolute' || parsed.referenceType === 'canonical') {
      if (!matchesClientBaseUrl(parsed, clientBaseUrl)) return null;
      if (parsed.referenceType === 'canonical' && parsed.version) return null;
    }

    const isHistorical = Boolean(parsed.metadata?.isHistorical || (parsed.referenceType !== 'canonical' && parsed.version));
    if (isHistorical && (!parsed.version || !getResourceVersion)) {
      return null;
    }

    const cacheKey = isHistorical
      ? `${parsed.resourceType}/${parsed.resourceId}/_history/${parsed.version}`
      : `${parsed.resourceType}/${parsed.resourceId}`;

    const cached = completed.get(cacheKey);
    if (cached) {
      completed.delete(cacheKey);
      completed.set(cacheKey, cached);
      return cached.resource;
    }

    let read = pending.get(cacheKey);
    if (!read) {
      const controller = new AbortController();
      const resourceType = parsed.resourceType;
      const resourceId = parsed.resourceId;
      const version = parsed.version;
      const created: SharedRead = {
        controller,
        consumers: 0,
        settled: false,
        promise: Promise.resolve().then(() => {
          controller.signal.throwIfAborted();
          if (isHistorical && version && getResourceVersion) {
            return getResourceVersion.call(client, resourceType, resourceId, version, { signal: controller.signal });
          }
          return getResource.call(client, resourceType, resourceId, { signal: controller.signal });
        }).then(resource => {
          if (!controller.signal.aborted && resource && typeof resource === 'object') {
            setCacheEntry(cacheKey, resource);
          }
          return resource;
        }, (error: unknown) => {
          if (!controller.signal.aborted && isTerminalNotFoundError(error)) {
            setCacheEntry(cacheKey, null);
            return null;
          }
          throw error;
        }).finally(() => {
          created.settled = true;
          if (pending.get(cacheKey) === created) pending.delete(cacheKey);
        }),
      };
      pending.set(cacheKey, created);
      read = created;
    }
    return joinRead(read, options?.signal, () => {
      if (pending.get(cacheKey) === read) pending.delete(cacheKey);
    });
  };
}

function joinRead(read: SharedRead, signal: AbortSignal | undefined, release: () => void): Promise<unknown> {
  read.consumers++;
  return new Promise((resolve, reject) => {
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      signal?.removeEventListener('abort', abort);
      read.consumers--;
      if (read.consumers === 0 && !read.settled) {
        release();
        read.controller.abort(signal?.reason);
      }
    };
    const abort = () => {
      finish();
      reject(signal?.reason);
    };
    signal?.addEventListener('abort', abort, { once: true });
    read.promise.then(resource => {
      finish();
      resolve(resource);
    }, (error: unknown) => {
      finish();
      reject(error);
    });
    if (signal?.aborted) abort();
  });
}
