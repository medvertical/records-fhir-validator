import * as http from 'node:http';
import * as https from 'node:https';
import { getActiveValidatorInstanceDiStore } from '../core/validator-instance-di-store.js';

export interface TerminologyHttpRequestConfig {
  params?: Record<string, unknown>;
  headers?: Record<string, string>;
  timeout?: number;
  maxRedirects?: number;
  maxContentLength?: number;
  maxBodyLength?: number;
  httpAgent?: unknown;
  httpsAgent?: unknown;
  signal?: AbortSignal;
  validateStatus?: (status: number) => boolean;
}

export interface TerminologyHttpResponse<T = unknown> {
  data: T;
  status: number;
  statusText: string;
  headers: Record<string, unknown>;
  config?: unknown;
}

export interface TerminologyHttpErrorResponse {
  status: number;
  statusText?: string;
  data: unknown;
  headers?: unknown;
}

export class TerminologyHttpError extends Error {
  readonly isHttpError = true;
  readonly isAxiosError = true;
  readonly code?: string;
  readonly response?: TerminologyHttpErrorResponse;

  constructor(message: string, options?: { code?: string; response?: TerminologyHttpErrorResponse; cause?: unknown }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'TerminologyHttpError';
    this.code = options?.code;
    this.response = options?.response;
  }
}

export function getTerminologyHttpErrorResponse(error: unknown): TerminologyHttpErrorResponse | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const candidate = error as {
    isHttpError?: unknown;
    isAxiosError?: unknown;
    response?: unknown;
  };
  if (candidate.isHttpError !== true && candidate.isAxiosError !== true) return undefined;
  if (!candidate.response || typeof candidate.response !== 'object') return undefined;
  const response = candidate.response as {
    status?: unknown;
    statusText?: unknown;
    data?: unknown;
    headers?: unknown;
  };
  if (typeof response.status !== 'number') return undefined;
  return {
    status: response.status,
    ...(typeof response.statusText === 'string' ? { statusText: response.statusText } : {}),
    data: response.data,
    ...(response.headers !== undefined ? { headers: response.headers } : {}),
  };
}

export interface TerminologyHttpTransport {
  get<T = unknown>(url: string, config?: TerminologyHttpRequestConfig): Promise<TerminologyHttpResponse<T>>;
  post<T = unknown>(url: string, data?: unknown, config?: TerminologyHttpRequestConfig): Promise<TerminologyHttpResponse<T>>;
}

function appendQueryParams(rawUrl: string, params?: Record<string, unknown>): string {
  if (!params) return rawUrl;
  const url = new URL(rawUrl);
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item !== undefined && item !== null) url.searchParams.append(key, String(item));
      }
    } else {
      url.searchParams.append(key, String(value));
    }
  }
  return url.toString();
}

function normalizeHeaders(headers?: Record<string, unknown>): Record<string, string> {
  const result: Record<string, string> = {};
  if (!headers) return result;
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined || value === null) continue;
    result[key] = Array.isArray(value) ? value.map(String).join(', ') : String(value);
  }
  return result;
}

function serializeBody(data: unknown, headers: Record<string, string>): string | Uint8Array | undefined {
  if (data === undefined || data === null) return undefined;
  if (typeof data === 'string' || data instanceof Uint8Array) return data;
  if (data instanceof URLSearchParams) return data.toString();
  const hasContentType = Object.keys(headers).some(key => key.toLowerCase() === 'content-type');
  if (!hasContentType) headers['Content-Type'] = 'application/json';
  return JSON.stringify(data);
}

function parseResponseBody(text: string): unknown {
  if (!text) return '';
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function buildAbortSignal(config?: TerminologyHttpRequestConfig): AbortSignal | undefined {
  const timeoutMs = config?.timeout;
  const hasTimeout = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0;
  if (hasTimeout && config?.signal) {
    return AbortSignal.any([config.signal, AbortSignal.timeout(timeoutMs)]);
  }
  if (hasTimeout) return AbortSignal.timeout(timeoutMs);
  return config?.signal;
}

async function executeFetchRequest<T>(
  method: 'GET' | 'POST',
  rawUrl: string,
  data: unknown,
  config?: TerminologyHttpRequestConfig,
): Promise<TerminologyHttpResponse<T>> {
  const url = appendQueryParams(rawUrl, config?.params);
  const headers = normalizeHeaders(config?.headers);
  const body = method === 'POST' ? serializeBody(data, headers) : undefined;
  const redirect: NonNullable<RequestInit['redirect']> = config?.maxRedirects === 0 ? 'manual' : 'follow';
  const signal = buildAbortSignal(config);

  const response = await fetch(url, {
    method,
    headers,
    ...(body !== undefined ? { body: body as RequestInit['body'] } : {}),
    redirect,
    ...(signal ? { signal } : {}),
  });

  const text = await response.text();
  const parsed = parseResponseBody(text);
  const responseHeaders: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    responseHeaders[key] = value;
  });

  const isOk = config?.validateStatus ? config.validateStatus(response.status) : response.ok;
  if (!isOk) {
    throw new TerminologyHttpError(`Request failed with status code ${response.status}`, {
      response: {
        status: response.status,
        statusText: response.statusText,
        data: parsed,
        headers: responseHeaders,
      },
    });
  }

  return {
    data: parsed as T,
    status: response.status,
    statusText: response.statusText,
    headers: responseHeaders,
    config,
  };
}

function executeNodeAgentRequest<T>(
  method: 'GET' | 'POST',
  rawUrl: string,
  data: unknown,
  config: TerminologyHttpRequestConfig,
): Promise<TerminologyHttpResponse<T>> {
  const url = new URL(appendQueryParams(rawUrl, config.params));
  const headers = normalizeHeaders(config.headers);
  const body = method === 'POST' ? serializeBody(data, headers) : undefined;
  const isHttps = url.protocol === 'https:';
  const transport = isHttps ? https : http;
  const agent = (isHttps ? config.httpsAgent : config.httpAgent) as http.Agent | https.Agent | undefined;

  return new Promise<TerminologyHttpResponse<T>>((resolve, reject) => {
    const req = transport.request(
      url,
      {
        method,
        headers,
        ...(agent ? { agent } : {}),
        ...(typeof config.timeout === 'number' && config.timeout > 0 ? { timeout: config.timeout } : {}),
      },
      res => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const parsed = parseResponseBody(text);
          const status = res.statusCode ?? 0;
          const statusText = res.statusMessage ?? '';
          const responseHeaders = res.headers as Record<string, unknown>;
          const isOk = config.validateStatus
            ? config.validateStatus(status)
            : status >= 200 && status < 300;
          if (!isOk) {
            reject(new TerminologyHttpError(`Request failed with status code ${status}`, {
              response: { status, statusText, data: parsed, headers: responseHeaders },
            }));
            return;
          }
          resolve({
            data: parsed as T,
            status,
            statusText,
            headers: responseHeaders,
            config,
          });
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(new TerminologyHttpError('Request timed out', { code: 'ECONNABORTED' }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function sendDefaultRequest<T>(
  method: 'GET' | 'POST',
  url: string,
  data: unknown,
  config?: TerminologyHttpRequestConfig,
): Promise<TerminologyHttpResponse<T>> {
  if (config?.httpsAgent || config?.httpAgent) {
    return executeNodeAgentRequest<T>(method, url, data, config);
  }
  return executeFetchRequest<T>(method, url, data, config);
}

const defaultGet: TerminologyHttpTransport['get'] = <T = unknown>(
  url: string,
  config?: TerminologyHttpRequestConfig,
) => sendDefaultRequest<T>('GET', url, undefined, config);

const defaultTransport: TerminologyHttpTransport = {
  get: defaultGet,
  post: <T = unknown>(url: string, data?: unknown, config?: TerminologyHttpRequestConfig) =>
    sendDefaultRequest<T>('POST', url, data, config),
};

let activeTransport: TerminologyHttpTransport | null = null;

export function setTerminologyHttpTransport(transport: TerminologyHttpTransport | null | undefined): void {
  activeTransport = transport ?? null;
}

export function getTerminologyHttpTransport(): TerminologyHttpTransport {
  return (getActiveValidatorInstanceDiStore()?.terminologyHttpTransport as TerminologyHttpTransport | undefined) ?? activeTransport ?? defaultTransport;
}

export function isDefaultTerminologyHttpTransport(
  transport: TerminologyHttpTransport = getTerminologyHttpTransport(),
): boolean {
  return transport === defaultTransport && transport.get === defaultGet;
}
