import { logger } from '../logger.js';
import type { CircuitBreaker } from '../terminology/index.js';
import { terminologyTargetMetadata, validationFailureMetadata } from '../utils/sensitive-logging-metadata.js';
import { getTerminologyHttpErrorResponse, getTerminologyHttpTransport, TerminologyHttpError, type TerminologyHttpRequestConfig, type TerminologyHttpResponse } from './terminology-http-transport.js';
import { isTerminologyServerBatchSupported, isTerminologyServerBatchUnsupported, markTerminologyServerBatchUnsupported } from './terminology-server-capabilities-probe.js';
import type { TerminologyApiAuthConfig, TerminologyResolutionConfig, ValueSet } from './valueset-types.js';

export const DEFAULT_VALUESET_EXPAND_TIMEOUT_MS = 10000;
export const DEFAULT_REMOTE_TERMINOLOGY_TIMEOUT_MS = 5000;

export const DEFAULT_SLOW_RESPONSE_THRESHOLD_MS = 5000;
// Concurrency, request timeouts and the circuit breaker bound remote load.
// A lifetime quota silently stops checking every later resource in a warm runtime.
const DEFAULT_MAX_REMOTE_CODE_SYSTEM_VALIDATIONS = Number.POSITIVE_INFINITY;

function positiveNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function positiveEnvNumber(name: string, fallback: number): number {
  const raw = typeof process !== 'undefined' ? process.env[name] : undefined;
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

export function getRemoteTerminologyTimeoutMs(
  config: TerminologyResolutionConfig,
  fallback: number,
): number {
  return positiveNumber(
    config.serverDelegation?.requestTimeoutMs,
    positiveEnvNumber('VALIDATION_TERMINOLOGY_REQUEST_TIMEOUT_MS', fallback),
  );
}

function getSlowResponseThresholdMs(config: TerminologyResolutionConfig): number {
  return positiveNumber(
    config.serverDelegation?.slowResponseThresholdMs,
    positiveEnvNumber('VALIDATION_TERMINOLOGY_SLOW_RESPONSE_MS', DEFAULT_SLOW_RESPONSE_THRESHOLD_MS),
  );
}

export function getMaxRemoteCodeSystemValidations(config: TerminologyResolutionConfig): number {
  return positiveNumber(
    config.serverDelegation?.maxRemoteCodeSystemValidations,
    positiveEnvNumber(
      'VALIDATION_MAX_REMOTE_CODE_SYSTEM_VALIDATIONS',
      DEFAULT_MAX_REMOTE_CODE_SYSTEM_VALIDATIONS,
    ),
  );
}

export function getMaxConcurrentRemoteTerminologyRequests(
  config: TerminologyResolutionConfig,
): number {
  const configured = Number(
    config.serverDelegation?.maxConcurrentRequests
      ?? process.env.RECORDS_VALIDATOR_TERMINOLOGY_CONCURRENCY
      ?? 8,
  );
  return Number.isFinite(configured)
    ? Math.max(1, Math.min(64, Math.floor(configured)))
    : 8;
}

export function recordTerminologyResponse(
  circuitBreaker: CircuitBreaker,
  config: TerminologyResolutionConfig,
  operation: string,
  serverUrl: string,
  startedAt: number,
): void {
  const durationMs = Date.now() - startedAt;
  const slowThresholdMs = getSlowResponseThresholdMs(config);
  if (slowThresholdMs > 0 && durationMs >= slowThresholdMs) {
    logger.warn('[TerminologyApiClient] Slow terminology response', {
      ...terminologyTargetMetadata(serverUrl),
      operation,
      durationMs,
      slowThresholdMs,
    });
  }

  circuitBreaker.recordSuccess();
}

export class RemoteCodeSystemValidationBudget {
  private validationCount = 0;
  private exhaustionWarningLogged = false;

  reset(): void {
    this.validationCount = 0;
    this.exhaustionWarningLogged = false;
  }

  reserve(serverUrl: string, config: TerminologyResolutionConfig): boolean {
    const maxValidations = getMaxRemoteCodeSystemValidations(config);
    if (this.validationCount >= maxValidations) {
      if (!this.exhaustionWarningLogged) {
        logger.warn(
          '[TerminologyApiClient] Remote CodeSystem validation budget exhausted',
          {
            ...terminologyTargetMetadata(serverUrl),
            validationCount: this.validationCount,
            maxValidations,
          },
        );
        this.exhaustionWarningLogged = true;
      }
      return false;
    }

    this.validationCount++;
    return true;
  }
}

export const DEFAULT_TERMINOLOGY_BATCH_WINDOW_MS = 5;
export const DEFAULT_TERMINOLOGY_MAX_BATCH_SIZE = 20;
export const DEFAULT_TERMINOLOGY_MIN_BATCH_SIZE = 2;

export interface TerminologyBatchCoalescerOptions {
  windowMs?: number;
  maxBatchSize?: number;
  minBatchSize?: number;
}

export interface TimedTerminologyHttpResponse {
  response: TerminologyHttpResponse;
  startedAt: number;
}

export interface ValidateCodeBatchEntryInput {
  serverUrl: string;
  serverScope: string;
  auth?: TerminologyApiAuthConfig;
  requestConfig: TerminologyHttpRequestConfig;
  parametersResource: Record<string, unknown>;
  runBatchRequest?: (
    task: () => Promise<TerminologyHttpResponse>,
  ) => Promise<TimedTerminologyHttpResponse>;
  executeSingle: () => Promise<TimedTerminologyHttpResponse>;
}

interface QueuedBatchItem {
  input: ValidateCodeBatchEntryInput;
  normalizedServerUrl: string;
  resolve: (value: TimedTerminologyHttpResponse) => void;
  reject: (reason: unknown) => void;
}

interface PendingBatchBucket {
  key: string;
  items: QueuedBatchItem[];
  timer: ReturnType<typeof setTimeout> | undefined;
}

interface ParsedBatchEntryResponse {
  status: number;
  statusText: string;
  data: unknown;
}

export function buildValidateCodeParametersResource(input: {
  code: string;
  canonicalValueSetUrl?: string;
  valueSetVersion?: string;
  canonicalSystem?: string;
  effectiveSystemVersion?: string;
  inlineParameters?: Array<{ name: 'tx-resource' | 'valueSet'; resource: ValueSet }>;
}): Record<string, unknown> {
  const parameter: Array<Record<string, unknown>> = [];
  if (!input.inlineParameters && input.canonicalValueSetUrl) {
    parameter.push({ name: 'url', valueUri: input.canonicalValueSetUrl });
    if (input.valueSetVersion) {
      parameter.push({ name: 'valueSetVersion', valueString: input.valueSetVersion });
    }
  }
  parameter.push({ name: 'code', valueCode: input.code });
  if (input.canonicalSystem) {
    parameter.push({ name: 'system', valueUri: input.canonicalSystem });
  } else {
    parameter.push({ name: 'inferSystem', valueBoolean: true });
  }
  if (input.effectiveSystemVersion) {
    parameter.push({ name: 'systemVersion', valueString: input.effectiveSystemVersion });
  }
  if (input.inlineParameters) {
    parameter.push(...input.inlineParameters);
  }
  return { resourceType: 'Parameters', parameter };
}

export function shouldCoalesceValidateCodeRequest(
  serverUrl: string,
  auth: TerminologyApiAuthConfig | undefined,
  config: TerminologyResolutionConfig,
  explicitBatchOption?: boolean,
): boolean {
  if (explicitBatchOption === false) return false;
  const normalizedUrl = serverUrl.replace(/\/+$/, '');
  if (isTerminologyServerBatchUnsupported(normalizedUrl, auth)) return false;
  if (explicitBatchOption === true) return true;

  const descriptor = config.servers?.find(
    server => server.url.replace(/\/+$/, '') === normalizedUrl,
  );
  const descriptorBatch = descriptor?.capabilities?.supportsBatch;
  if (descriptorBatch === false) return false;
  if (descriptorBatch === true) return true;

  return isTerminologyServerBatchSupported(normalizedUrl, auth);
}

const transportBucketIds = new WeakMap<object, number>();
let nextTransportBucketId = 1;

function computeBatchBucketKey(normalizedServerUrl: string, serverScope: string, requestConfig: TerminologyHttpRequestConfig): string {
  const transport = getTerminologyHttpTransport();
  let transportId = transportBucketIds.get(transport);
  if (!transportId) { transportId = nextTransportBucketId++; transportBucketIds.set(transport, transportId); }
  const headerEntries = Object.entries(requestConfig.headers ?? {})
    .filter(([key]) => key.toLowerCase() !== 'content-type')
    .map(([key, value]) => [key.toLowerCase(), value] as const)
    .sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify([normalizedServerUrl, serverScope, transportId, headerEntries]);
}

function extractBatchResponseEntries(data: unknown, expectedLength: number): unknown[] | null {
  if (!data || typeof data !== 'object') return null;
  const bundle = data as { resourceType?: unknown; type?: unknown; entry?: unknown };
  if (bundle.resourceType !== 'Bundle' || bundle.type !== 'batch-response') return null;
  if (!Array.isArray(bundle.entry) || bundle.entry.length !== expectedLength) return null;
  return bundle.entry;
}

function parseBatchEntryResponse(entry: unknown): ParsedBatchEntryResponse | null {
  if (!entry || typeof entry !== 'object') return null;
  const record = entry as {
    resource?: unknown;
    response?: { status?: unknown; outcome?: unknown };
  };
  if (!record.response || typeof record.response !== 'object') return null;
  if (typeof record.response.status !== 'string') return null;
  const match = /^(\d{3})(?:\s+(.*))?$/.exec(record.response.status.trim());
  if (!match) return null;
  const status = Number.parseInt(match[1], 10);
  const statusText = match[2] ?? '';
  const data = status >= 200 && status < 300
    ? (record.resource ?? record.response.outcome)
    : (record.response.outcome ?? record.resource);
  return { status, statusText, data };
}

function buildBatchRequestConfig(items: QueuedBatchItem[]): TerminologyHttpRequestConfig {
  const base = items[0].input.requestConfig;
  const timeouts = items
    .map(item => item.input.requestConfig.timeout)
    .filter((value): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0);
  const timeout = timeouts.length > 0 ? Math.max(...timeouts) : base.timeout;
  return {
    ...base,
    ...(timeout !== undefined ? { timeout } : {}),
    headers: {
      ...base.headers,
      'Content-Type': 'application/fhir+json',
    },
  };
}

function defaultRunBatchRequest(
  task: () => Promise<TerminologyHttpResponse>,
): Promise<TimedTerminologyHttpResponse> {
  const startedAt = Date.now();
  return task().then(response => ({ response, startedAt }));
}

export class TerminologyBatchCoalescer {
  private readonly windowMs: number;
  private readonly maxBatchSize: number;
  private readonly minBatchSize: number;
  private readonly buckets = new Map<string, PendingBatchBucket>();

  constructor(options?: TerminologyBatchCoalescerOptions) {
    this.windowMs = normalizeNonNegativeInt(options?.windowMs, DEFAULT_TERMINOLOGY_BATCH_WINDOW_MS);
    this.maxBatchSize = normalizePositiveInt(options?.maxBatchSize, DEFAULT_TERMINOLOGY_MAX_BATCH_SIZE);
    this.minBatchSize = Math.min(
      this.maxBatchSize,
      normalizePositiveInt(options?.minBatchSize, DEFAULT_TERMINOLOGY_MIN_BATCH_SIZE),
    );
  }

  enqueue(input: ValidateCodeBatchEntryInput): Promise<TimedTerminologyHttpResponse> {
    const normalizedServerUrl = input.serverUrl.replace(/\/+$/, '');
    const key = computeBatchBucketKey(normalizedServerUrl, input.serverScope, input.requestConfig);
    return new Promise<TimedTerminologyHttpResponse>((resolve, reject) => {
      let bucket = this.buckets.get(key);
      if (!bucket) {
        bucket = { key, items: [], timer: undefined };
        this.buckets.set(key, bucket);
      }
      bucket.items.push({ input, normalizedServerUrl, resolve, reject });
      if (bucket.items.length >= this.maxBatchSize) {
        this.detachAndFlush(bucket);
      } else if (!bucket.timer) {
        bucket.timer = setTimeout(() => {
          this.detachAndFlush(bucket!);
        }, this.windowMs);
      }
    });
  }

  clear(): void {
    for (const bucket of this.buckets.values()) {
      if (bucket.timer) clearTimeout(bucket.timer);
    }
    this.buckets.clear();
  }

  private detachAndFlush(bucket: PendingBatchBucket): void {
    if (bucket.timer) {
      clearTimeout(bucket.timer);
      bucket.timer = undefined;
    }
    if (this.buckets.get(bucket.key) === bucket) {
      this.buckets.delete(bucket.key);
    }
    void this.flushBucket(bucket.items);
  }

  private async flushBucket(items: QueuedBatchItem[]): Promise<void> {
    if (items.length === 0) return;
    const first = items[0];
    if (
      items.length < this.minBatchSize
      || isTerminologyServerBatchUnsupported(first.normalizedServerUrl, first.input.auth)
    ) {
      await this.fallbackAllToSingle(items);
      return;
    }

    const bundle = {
      resourceType: 'Bundle',
      type: 'batch',
      entry: items.map(item => ({
        resource: item.input.parametersResource,
        request: {
          method: 'POST',
          url: 'ValueSet/$validate-code',
        },
      })),
    };
    const batchConfig = buildBatchRequestConfig(items);
    const runner = first.input.runBatchRequest ?? defaultRunBatchRequest;

    try {
      const { response: batchResponse, startedAt } = await runner(() =>
        getTerminologyHttpTransport().post(first.normalizedServerUrl, bundle, batchConfig),
      );
      const entries = extractBatchResponseEntries(batchResponse.data, items.length);
      if (!entries) {
        markTerminologyServerBatchUnsupported(first.normalizedServerUrl, first.input.auth);
        logger.debug('[TerminologyBatchCoalescer] Malformed batch response; falling back to individual requests', {
          entryCount: items.length,
        });
        await this.fallbackAllToSingle(items);
        return;
      }
      this.dispatchBatchEntries(items, entries, batchResponse.headers, startedAt);
    } catch (error: unknown) {
      const status = getTerminologyHttpErrorResponse(error)?.status;
      if (status === 429 || (status !== undefined && status >= 502)) {
        for (const item of items) item.reject(error);
        return;
      }
      markTerminologyServerBatchUnsupported(first.normalizedServerUrl, first.input.auth);
      logger.debug('[TerminologyBatchCoalescer] Batch POST failed; caching unsupported and falling back', {
        ...validationFailureMetadata(error),
        entryCount: items.length,
      });
      await this.fallbackAllToSingle(items);
    }
  }

  private dispatchBatchEntries(
    items: QueuedBatchItem[],
    entries: unknown[],
    batchHeaders: Record<string, unknown>,
    startedAt: number,
  ): void {
    for (let index = 0; index < items.length; index++) {
      const item = items[index];
      const parsed = parseBatchEntryResponse(entries[index]);
      if (!parsed || parsed.status === 429) {
        void this.fallbackOneToSingle(item);
        continue;
      }
      if (parsed.status >= 200 && parsed.status < 300) {
        item.resolve({
          response: {
            data: parsed.data,
            status: parsed.status,
            statusText: parsed.statusText,
            headers: batchHeaders,
          },
          startedAt,
        });
        continue;
      }
      item.reject(new TerminologyHttpError(`Request failed with status code ${parsed.status}`, {
        response: {
          status: parsed.status,
          statusText: parsed.statusText,
          data: parsed.data,
          headers: batchHeaders,
        },
      }));
    }
  }

  private async fallbackAllToSingle(items: QueuedBatchItem[]): Promise<void> {
    await Promise.all(items.map(item => this.fallbackOneToSingle(item)));
  }

  private async fallbackOneToSingle(item: QueuedBatchItem): Promise<void> {
    try {
      item.resolve(await item.input.executeSingle());
    } catch (error: unknown) {
      item.reject(error);
    }
  }
}

function normalizePositiveInt(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1
    ? Math.trunc(value)
    : fallback;
}

function normalizeNonNegativeInt(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : fallback;
}
