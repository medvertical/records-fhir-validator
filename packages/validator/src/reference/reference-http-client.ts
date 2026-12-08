export interface BatchCheckConfig {
  /** Maximum concurrent requests (default: 5) */
  maxConcurrent?: number;
  /** Timeout per request in milliseconds (default: 5000) */
  timeoutMs?: number;
  /** Base URL for FHIR server */
  baseUrl?: string;
  /** Whether to use caching (default: true) */
  enableCache?: boolean;
  /** Cache TTL in milliseconds (default: 300000 = 5 minutes) */
  cacheTtlMs?: number;
  /** Custom headers for requests */
  headers?: Record<string, string>;
  /** Whether to follow redirects (default: true) */
  followRedirects?: boolean;
  /** Whether absolute references may call arbitrary external hosts (default: false). */
  allowExternalAbsoluteReferences?: boolean;
  /** Whether absolute references may call the configured FHIR server origin (default: true). */
  allowSameOriginAbsoluteReferences?: boolean;
}

export type ResolvedBatchCheckConfig = Required<BatchCheckConfig>;

export interface ReferenceHttpResponse {
  status: number;
}

export interface ReferenceHttpClient {
  head(url: string): Promise<ReferenceHttpResponse>;
  get(url: string): Promise<ReferenceHttpResponse>;
}

export function resolveBatchCheckConfig(config?: Partial<BatchCheckConfig>): ResolvedBatchCheckConfig {
  return {
    maxConcurrent: config?.maxConcurrent || 10,
    timeoutMs: config?.timeoutMs || 3000,
    baseUrl: config?.baseUrl || '',
    enableCache: config?.enableCache !== undefined ? config.enableCache : true,
    cacheTtlMs: config?.cacheTtlMs || 900000,
    headers: config?.headers || {
      'Accept': 'application/fhir+json',
    },
    followRedirects: config?.followRedirects !== undefined ? config.followRedirects : true,
    allowExternalAbsoluteReferences: config?.allowExternalAbsoluteReferences ?? false,
    allowSameOriginAbsoluteReferences: config?.allowSameOriginAbsoluteReferences ?? true,
  };
}

function normalizeFetchFailure(error: unknown): unknown {
  if (!error || typeof error !== 'object') return error;
  const err = error as { name?: unknown; code?: unknown; cause?: { code?: unknown } };
  if (err.name === 'TimeoutError' || err.name === 'AbortError') {
    return Object.assign(new Error('Request timed out'), { code: 'ABORT_ERR', cause: error });
  }
  if (!err.code && typeof err.cause?.code === 'string') {
    return Object.assign(new Error('Reference request failed'), { code: err.cause.code, cause: error });
  }
  return error;
}

export function createReferenceHttpClient(config: ResolvedBatchCheckConfig): ReferenceHttpClient {
  const send = async (method: 'HEAD' | 'GET', url: string): Promise<ReferenceHttpResponse> => {
    try {
      const response = await fetch(url, {
        method,
        headers: config.headers,
        redirect: config.followRedirects ? 'follow' : 'manual',
        signal: AbortSignal.timeout(config.timeoutMs),
      });
      // Drain/cancel body to release keep-alive socket immediately.
      await response.body?.cancel().catch(() => undefined);
      return { status: response.status };
    } catch (error) {
      throw normalizeFetchFailure(error);
    }
  };

  return {
    head: (url: string) => send('HEAD', url),
    get: (url: string) => send('GET', url),
  };
}
