import { getTerminologyHttpErrorResponse } from './terminology-http-transport.js';
import { getActiveTerminologyBrokerSlot } from './terminology-request-broker.js';

export const DEFAULT_MAX_RATE_LIMIT_RETRIES = 3;
export const MAX_RATE_LIMIT_RETRY_DELAY_MS = 5_000;

const RATE_LIMIT_BACKOFF_SCHEDULE_MS = [
  { baseMs: 300, jitterSpanMs: 200 },
  { baseMs: 800, jitterSpanMs: 300 },
  { baseMs: 1_600, jitterSpanMs: 400 },
] as const;

export function isTransientTerminologyFailure(error: unknown): boolean {
  const httpResponse = getTerminologyHttpErrorResponse(error);
  if (!httpResponse) return true;
  return httpResponse.status >= 500;
}

export function isRateLimitedTerminologyError(error: unknown): boolean {
  return getTerminologyHttpErrorResponse(error)?.status === 429;
}

function readRetryAfterHeader(headers: unknown): unknown {
  if (!headers || typeof headers !== 'object') return undefined;
  const maybeGetter = (headers as { get?: unknown }).get;
  if (typeof maybeGetter === 'function') {
    const val = (maybeGetter as (name: string) => unknown).call(headers, 'retry-after');
    if (val !== undefined && val !== null) return val;
  }
  for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
    if (key.toLowerCase() === 'retry-after') return value;
  }
  return undefined;
}

export function parseRetryAfterMs(
  rawHeader: unknown,
  nowMs = Date.now(),
  maxDelayMs = MAX_RATE_LIMIT_RETRY_DELAY_MS,
): number | undefined {
  const value = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.min(maxDelayMs, Math.max(0, Math.round(value * 1_000)));
  }
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number.parseFloat(trimmed);
    return Math.min(maxDelayMs, Math.max(0, Math.round(seconds * 1_000)));
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.min(maxDelayMs, Math.max(0, dateMs - nowMs));
  }
  return undefined;
}

export function computeRateLimitBackoffMs(
  error: unknown,
  retryIndex: number,
  options?: {
    maxDelayMs?: number;
    now?: () => number;
    random?: () => number;
  },
): number {
  const maxDelayMs = options?.maxDelayMs ?? MAX_RATE_LIMIT_RETRY_DELAY_MS;
  const nowMs = (options?.now ?? Date.now)();
  const headers = getTerminologyHttpErrorResponse(error)?.headers;
  const fromHeader = parseRetryAfterMs(readRetryAfterHeader(headers), nowMs, maxDelayMs);
  if (fromHeader !== undefined) return fromHeader;

  const rand = (options?.random ?? Math.random)();
  const normalizedIndex = Math.max(0, Math.floor(retryIndex));
  const step = RATE_LIMIT_BACKOFF_SCHEDULE_MS[normalizedIndex];
  const baseMs = step
    ? step.baseMs
    : 1_600 * (2 ** (normalizedIndex - (RATE_LIMIT_BACKOFF_SCHEDULE_MS.length - 1)));
  const jitterSpanMs = step ? step.jitterSpanMs : 400;
  const jittered = baseMs + Math.floor(Math.max(0, Math.min(0.999999, rand)) * jitterSpanMs);
  return Math.min(maxDelayMs, Math.max(0, jittered));
}

function defaultSleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise(resolve => setTimeout(resolve, ms));
}

export async function executeWithRateLimitRetry<T>(
  runAttempt: () => Promise<T>,
  options?: {
    maxRetries?: number;
    maxDelayMs?: number;
    onRateLimit?: (delayMs: number, attempt: number) => void;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
    random?: () => number;
  },
): Promise<{ response: T; startedAt: number }> {
  const maxRetries = options?.maxRetries ?? DEFAULT_MAX_RATE_LIMIT_RETRIES;
  const sleep = options?.sleep ?? defaultSleep;
  const now = options?.now ?? Date.now;

  for (let attempt = 0; ; attempt++) {
    const startedAt = now();
    try {
      const response = await runAttempt();
      return { response, startedAt };
    } catch (error: unknown) {
      if (!isRateLimitedTerminologyError(error)) {
        throw error;
      }
      const delayMs = computeRateLimitBackoffMs(error, attempt, {
        maxDelayMs: options?.maxDelayMs,
        now,
        random: options?.random,
      });
      options?.onRateLimit?.(delayMs, attempt);
      const activeBrokerSlot = getActiveTerminologyBrokerSlot();
      activeBrokerSlot?.noteRateLimit(delayMs);
      if (attempt >= maxRetries) {
        throw error;
      }
      if (activeBrokerSlot) {
        await activeBrokerSlot.yieldDuringRateLimit(() => sleep(delayMs));
      } else {
        await sleep(delayMs);
      }
    }
  }
}
