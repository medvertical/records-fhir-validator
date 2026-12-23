import { AsyncLocalStorage, AsyncResource } from 'node:async_hooks';
import { BoundedLruCache } from '../cache/bounded-lru-cache.js';
import { getActiveValidatorInstanceDiStore } from '../core/validator-instance-di-store.js';
import { logger } from '../logger.js';
import { CircuitBreaker } from '../terminology/index.js';
import { terminologyTargetMetadata, validationFailureMetadata } from '../utils/sensitive-logging-metadata.js';
import { extractRemoteExpansionCodeSystemVersions, extractSubsumptionOutcome, redactTerminologyServerUrl, type SubsumptionOutcome, type ValueSetExpansionProvenance } from './code-system-validation-evidence.js';
import { DEFAULT_REMOTE_TERMINOLOGY_TIMEOUT_MS, DEFAULT_VALUESET_EXPAND_TIMEOUT_MS, getMaxConcurrentRemoteTerminologyRequests, getRemoteTerminologyTimeoutMs, recordTerminologyResponse, TerminologyBatchCoalescer, type TerminologyBatchCoalescerOptions } from './terminology-api-remote-policy.js';
import { getTerminologyHttpErrorResponse, getTerminologyHttpTransport } from './terminology-http-transport.js';
import type { TerminologyOperationCache } from './terminology-operation-cache.js';
import { getTerminologyServerScope, resolveRequestAuthForOverride, type TerminologyRequestConfigBuilder } from './terminology-server-capabilities-probe.js';
import type { ValueSetCache } from './valueset-cache.js';
import type { TerminologyResolutionConfig, TerminologyServerOverride, ValueSet } from './valueset-types.js';

export type TerminologyRemoteOperation =
  | 'codesystem-subsumes'
  | 'codesystem-validate-code'
  | 'valueset-expand'
  | 'valueset-validate-code';

export interface TerminologyBrokerObservation {
  operation: TerminologyRemoteOperation;
  queueDepth: number;
  queueWaitMs: number;
}

export type TerminologyBrokerObserver = (
  observation: TerminologyBrokerObservation,
) => void;

export interface ActiveTerminologyBrokerSlot {
  noteRateLimit: (delayMs: number) => void;
  yieldDuringRateLimit: (wait: () => Promise<void>) => Promise<void>;
}

interface PendingWaiter {
  enqueuedAt: number;
  operation: TerminologyRemoteOperation;
  grant: (queue: ServerQueue) => void;
}

interface ServerQueue {
  active: number;
  maxConcurrency: number;
  pending: PendingWaiter[];
  cooldownTimer: ReturnType<typeof setTimeout> | undefined;
  cooldownTimerUntilMs: number;
}

interface ActiveBrokerSlotFrame {
  broker: TerminologyRequestBroker;
  serverScope: string;
  operation: TerminologyRemoteOperation;
  maxConcurrency: number;
  queue: ServerQueue | undefined;
}

const MAX_TRACKED_COOLDOWN_SCOPES = 512;

let activeObserver: TerminologyBrokerObserver | undefined;
const activeBrokerSlotStorage = new AsyncLocalStorage<ActiveBrokerSlotFrame>();

/**
 * Install an embedder-owned observer without coupling the validator package to
 * a particular metrics SDK. Later calls replace the previous observer.
 */
export function setTerminologyBrokerObserver(
  observer: TerminologyBrokerObserver | undefined,
): void {
  activeObserver = observer;
}

export function getTerminologyBrokerObserver(): TerminologyBrokerObserver | undefined {
  return (getActiveValidatorInstanceDiStore()?.terminologyBrokerObserver as TerminologyBrokerObserver | undefined) ?? activeObserver;
}

/**
 * Expose the active broker slot when a remote operation runs inside
 * `broker.run(...)` so rate-limit retries can signal shared per-server
 * cooldown and release/re-acquire their concurrency slot around sleep.
 */
export function getActiveTerminologyBrokerSlot(): ActiveTerminologyBrokerSlot | undefined {
  const frame = activeBrokerSlotStorage.getStore();
  if (!frame) return undefined;
  return {
    noteRateLimit: (delayMs: number) => {
      frame.broker.noteRateLimit(frame.serverScope, delayMs);
    },
    yieldDuringRateLimit: (wait: () => Promise<void>) =>
      frame.broker.yieldFrameSlotForRateLimit(frame, wait),
  };
}

/**
 * Process-wide, per-server concurrency boundary for remote terminology I/O.
 * The interface deliberately stays small: callers submit work, while queueing,
 * per-server rate-limit cooldown, fairness and metrics remain local to this deep module.
 */
export class TerminologyRequestBroker {
  private readonly queues = new Map<string, ServerQueue>();
  private readonly cooldownUntilByScope = new Map<string, number>();
  private readonly batchCoalescer: TerminologyBatchCoalescer;

  constructor(options?: { batchCoalescer?: TerminologyBatchCoalescer; batchOptions?: TerminologyBatchCoalescerOptions }) {
    this.batchCoalescer = options?.batchCoalescer ?? new TerminologyBatchCoalescer(options?.batchOptions);
  }

  getBatchCoalescer(): TerminologyBatchCoalescer {
    return this.batchCoalescer;
  }

  async run<T>(
    serverScope: string,
    operation: TerminologyRemoteOperation,
    maxConcurrency: number,
    task: () => Promise<T>,
  ): Promise<T> {
    const invokeWithFrame = AsyncResource.bind(
      (frame: ActiveBrokerSlotFrame) => activeBrokerSlotStorage.run(frame, task),
    );
    const initialQueue = await this.acquireSlot(serverScope, operation, maxConcurrency);
    const frame: ActiveBrokerSlotFrame = {
      broker: this,
      serverScope,
      operation,
      maxConcurrency,
      queue: initialQueue,
    };
    try {
      return await invokeWithFrame(frame);
    } finally {
      this.releaseFrameSlot(frame);
    }
  }

  /**
   * Record a rate-limit cooldown window for `serverScope` so queued dispatches
   * pause until the shared cooldown expires instead of hammering in parallel.
   */
  noteRateLimit(serverScope: string, delayMs: number): void {
    if (!Number.isFinite(delayMs) || delayMs <= 0) return;
    const now = Date.now();
    const until = now + Math.ceil(delayMs);
    const previous = this.cooldownUntilByScope.get(serverScope) ?? 0;
    if (until > previous) {
      this.cooldownUntilByScope.set(serverScope, until);
      this.pruneExpiredCooldowns(now);
    }
    const queue = this.queues.get(serverScope);
    if (queue && queue.pending.length > 0) {
      const remainingMs = this.getCooldownRemainingMs(serverScope, now);
      if (remainingMs > 0) {
        this.scheduleCooldownDrain(serverScope, queue, remainingMs);
      }
    }
  }

  getCooldownRemainingMs(serverScope: string, now = Date.now()): number {
    const until = this.cooldownUntilByScope.get(serverScope);
    if (until === undefined) return 0;
    const remaining = until - now;
    if (remaining <= 0) {
      this.cooldownUntilByScope.delete(serverScope);
      return 0;
    }
    return remaining;
  }

  getStats(serverScope: string): { active: number; queued: number } {
    const queue = this.queues.get(serverScope);
    return queue
      ? { active: queue.active, queued: queue.pending.length }
      : { active: 0, queued: 0 };
  }

  /** @internal */
  async yieldFrameSlotForRateLimit(
    frame: ActiveBrokerSlotFrame,
    wait: () => Promise<void>,
  ): Promise<void> {
    this.releaseFrameSlot(frame);
    await wait();
    frame.queue = await this.acquireSlot(
      frame.serverScope,
      frame.operation,
      frame.maxConcurrency,
    );
  }

  private acquireSlot(
    serverScope: string,
    operation: TerminologyRemoteOperation,
    maxConcurrency: number,
  ): Promise<ServerQueue> {
    const queue = this.getQueue(serverScope, maxConcurrency);
    return new Promise<ServerQueue>((resolve) => {
      queue.pending.push({
        enqueuedAt: Date.now(),
        operation,
        grant: resolve,
      });
      this.drain(serverScope, queue);
    });
  }

  private releaseFrameSlot(frame: ActiveBrokerSlotFrame): void {
    const heldQueue = frame.queue;
    if (!heldQueue) return;
    frame.queue = undefined;
    heldQueue.active--;
    this.drain(frame.serverScope, heldQueue);
    this.cleanupQueueIfIdle(frame.serverScope, heldQueue);
  }

  private getQueue(serverScope: string, maxConcurrency: number): ServerQueue {
    const normalizedMax = Math.max(1, Math.min(64, Math.floor(maxConcurrency)));
    const existing = this.queues.get(serverScope);
    if (existing) {
      existing.maxConcurrency = normalizedMax;
      return existing;
    }
    const queue: ServerQueue = {
      active: 0,
      maxConcurrency: normalizedMax,
      pending: [],
      cooldownTimer: undefined,
      cooldownTimerUntilMs: 0,
    };
    this.queues.set(serverScope, queue);
    return queue;
  }

  private drain(serverScope: string, queue: ServerQueue): void {
    while (queue.active < queue.maxConcurrency && queue.pending.length > 0) {
      const cooldownMs = this.getCooldownRemainingMs(serverScope);
      if (cooldownMs > 0) {
        this.scheduleCooldownDrain(serverScope, queue, cooldownMs);
        return;
      }
      this.clearCooldownTimer(queue);
      const waiter = queue.pending.shift();
      if (!waiter) break;
      queue.active++;
      this.observe({
        operation: waiter.operation,
        queueDepth: queue.pending.length,
        queueWaitMs: Date.now() - waiter.enqueuedAt,
      });
      waiter.grant(queue);
    }
  }

  private scheduleCooldownDrain(
    serverScope: string,
    queue: ServerQueue,
    cooldownMs: number,
  ): void {
    const targetUntilMs = this.cooldownUntilByScope.get(serverScope) ?? 0;
    if (queue.cooldownTimer && queue.cooldownTimerUntilMs >= targetUntilMs) {
      return;
    }
    this.clearCooldownTimer(queue);
    queue.cooldownTimerUntilMs = targetUntilMs;
    queue.cooldownTimer = setTimeout(() => {
      queue.cooldownTimer = undefined;
      queue.cooldownTimerUntilMs = 0;
      this.drain(serverScope, queue);
      this.cleanupQueueIfIdle(serverScope, queue);
    }, cooldownMs);
  }

  private clearCooldownTimer(queue: ServerQueue): void {
    if (!queue.cooldownTimer) return;
    clearTimeout(queue.cooldownTimer);
    queue.cooldownTimer = undefined;
    queue.cooldownTimerUntilMs = 0;
  }

  private cleanupQueueIfIdle(serverScope: string, queue: ServerQueue): void {
    if (queue.active === 0 && queue.pending.length === 0 && !queue.cooldownTimer) {
      if (this.queues.get(serverScope) === queue) {
        this.queues.delete(serverScope);
      }
    }
  }

  private pruneExpiredCooldowns(now: number): void {
    if (this.cooldownUntilByScope.size <= MAX_TRACKED_COOLDOWN_SCOPES) return;
    for (const [scope, until] of this.cooldownUntilByScope.entries()) {
      if (until <= now) this.cooldownUntilByScope.delete(scope);
    }
  }

  private observe(observation: TerminologyBrokerObservation): void {
    try {
      getTerminologyBrokerObserver()?.(observation);
    } catch {
      // Metrics must never alter validation behavior.
    }
  }
}

export const sharedTerminologyRequestBroker = new TerminologyRequestBroker();

export const DEFAULT_MAX_RATE_LIMIT_RETRIES = 3;
export const MAX_RATE_LIMIT_RETRY_DELAY_MS = 5_000;

const RATE_LIMIT_BACKOFF_SCHEDULE_MS = [
  { baseMs: 300, jitterSpanMs: 200 },
  { baseMs: 800, jitterSpanMs: 300 },
  { baseMs: 1_600, jitterSpanMs: 400 },
] as const;

const HOST_UNREACHABLE_ERROR_CODES = new Set([
  'ETIMEDOUT',
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'ECONNABORTED',
  'ECONNRESET',
  'EPIPE',
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'ERR_SOCKET_TIMEOUT',
]);

const HOST_UNREACHABLE_ERROR_NAMES = new Set(['AbortError', 'TimeoutError']);

const HOST_UNREACHABLE_MESSAGE_PATTERN =
  /\b(?:etimedout|econnrefused|ehostunreach|enetunreach|enotfound|econnaborted|econnreset|eai_again|timeout)\b|timed out|fetch failed/i;

function matchesHostUnreachableError(error: unknown, depth: number): boolean {
  if (!error || typeof error !== 'object' || depth > 5) return false;
  const candidate = error as {
    code?: unknown;
    name?: unknown;
    message?: unknown;
    cause?: unknown;
    errors?: unknown;
  };
  if (typeof candidate.code === 'string' && HOST_UNREACHABLE_ERROR_CODES.has(candidate.code.toUpperCase())) {
    return true;
  }
  if (typeof candidate.name === 'string' && HOST_UNREACHABLE_ERROR_NAMES.has(candidate.name)) {
    return true;
  }
  if (typeof candidate.message === 'string' && HOST_UNREACHABLE_MESSAGE_PATTERN.test(candidate.message)) {
    return true;
  }
  if (candidate.cause !== undefined && matchesHostUnreachableError(candidate.cause, depth + 1)) {
    return true;
  }
  if (Array.isArray(candidate.errors)) {
    return candidate.errors.some(nested => matchesHostUnreachableError(nested, depth + 1));
  }
  return false;
}

/** True for network/transport reachability and connect/request timeouts (never HTTP status responses). */
export function isHostUnreachableError(error: unknown): boolean {
  if (getTerminologyHttpErrorResponse(error)) return false;
  return matchesHostUnreachableError(error, 0);
}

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

interface SubsumesRequestOptions {
  cacheKey: string;
  circuitBreaker: CircuitBreaker;
  circuitBreakers?: TerminologyCircuitBreakerRegistry;
  codeA: string;
  codeB: string;
  config: TerminologyResolutionConfig;
  override?: TerminologyServerOverride;
  operationCache: TerminologyOperationCache;
  requestConfigBuilder: TerminologyRequestConfigBuilder;
  serverScope?: string;
  serverUrl: string;
  system: string;
}

export async function executeSubsumesRequest({
  cacheKey,
  circuitBreaker,
  circuitBreakers,
  codeA,
  codeB,
  config,
  override,
  operationCache,
  requestConfigBuilder,
  serverScope,
  serverUrl,
  system,
}: SubsumesRequestOptions): Promise<SubsumptionOutcome> {
  try {
    const { response, startedAt } = await executeWithRateLimitRetry(async () =>
      getTerminologyHttpTransport().get(
        `${serverUrl}/CodeSystem/$subsumes`,
        await requestConfigBuilder.build(
          resolveRequestAuthForOverride(override, config.serverUrl),
          getRemoteTerminologyTimeoutMs(
            config,
            DEFAULT_REMOTE_TERMINOLOGY_TIMEOUT_MS,
          ),
          {
            system,
            codeA,
            codeB,
            _format: 'json',
          },
        ),
      ),
    );

    const outcome = extractSubsumptionOutcome(response.data);
    if (outcome) {
      recordTerminologyResponse(
        circuitBreaker,
        config,
        'CodeSystem/$subsumes',
        serverUrl,
        startedAt,
      );
      if (serverScope) circuitBreakers?.recordHostSuccess?.(serverScope);
      operationCache.storeSubsumes(cacheKey, outcome);
      return outcome;
    }
    recordTerminologyResponse(
      circuitBreaker,
      config,
      'CodeSystem/$subsumes',
      serverUrl,
      startedAt,
    );
    if (serverScope) circuitBreakers?.recordHostSuccess?.(serverScope);
  } catch (error: unknown) {
    if (!isRateLimitedTerminologyError(error)) {
      if (isTransientTerminologyFailure(error)) {
        circuitBreaker.recordFailure();
        if (serverScope) {
          if (isHostUnreachableError(error)) circuitBreakers?.recordTransportFailure?.(serverScope);
          else circuitBreakers?.releaseHostHalfOpenProbe?.(serverScope);
        }
      } else {
        circuitBreaker.recordSuccess();
        if (serverScope) circuitBreakers?.recordHostSuccess?.(serverScope);
      }
    } else if (serverScope) {
      circuitBreakers?.releaseHostHalfOpenProbe?.(serverScope);
    }
    logger.debug(
      '[TerminologyApiClient] Server $subsumes failed',
      validationFailureMetadata(error),
    );
  }

  return 'unknown';
}

type TerminologyOperation =
  | 'codesystem-validate-code'
  | 'subsumes'
  | 'valueset-expand'
  | 'valueset-validate-code';

export const HOST_REACHABILITY_BREAKER_CONFIG = {
  failureThreshold: 2,
  resetTimeout: 120_000,
  successThreshold: 1,
} as const;

export class TerminologyCircuitBreakerRegistry {
  private readonly breakers = new Map<
    TerminologyOperation,
    BoundedLruCache<string, CircuitBreaker>
  >();
  private readonly hostBreakers = new BoundedLruCache<string, CircuitBreaker>(512);

  /** Return the graph-local breaker for one terminology operation and server scope. */
  get(operation: TerminologyOperation, serverScope: string): CircuitBreaker {
    let operationBreakers = this.breakers.get(operation);
    if (!operationBreakers) {
      operationBreakers = new BoundedLruCache(512);
      this.breakers.set(operation, operationBreakers);
    }
    const existing = operationBreakers.get(serverScope);
    if (existing) return existing;
    const breaker = new CircuitBreaker(`${operation}:${serverScope}`, {
      failureThreshold: 3,
      resetTimeout: 30_000,
      successThreshold: 1,
    });
    operationBreakers.set(serverScope, breaker);
    return breaker;
  }

  /** Return the shared host-level reachability breaker for a server scope. */
  getHostBreaker(serverScope: string): CircuitBreaker {
    const existing = this.hostBreakers.get(serverScope);
    if (existing) return existing;
    const breaker = new CircuitBreaker(`host-reachability:${serverScope}`, HOST_REACHABILITY_BREAKER_CONFIG);
    this.hostBreakers.set(serverScope, breaker);
    return breaker;
  }

  async allowHostRequest(serverScope: string): Promise<boolean> {
    const existing = this.hostBreakers.get(serverScope);
    if (!existing) return true;
    return existing.allowRequest();
  }

  /** Check both the shared host reachability breaker and the per-operation breaker without leaking HALF_OPEN probes. */
  async allowRequest(operation: TerminologyOperation, serverScope: string): Promise<boolean> {
    const hostBreaker = this.hostBreakers.get(serverScope);
    if (hostBreaker?.isOpen()) return false;
    const opBreaker = this.get(operation, serverScope);
    if (opBreaker.isOpen()) return false;
    if (hostBreaker && !(await hostBreaker.allowRequest())) return false;
    if (!(await opBreaker.allowRequest())) {
      hostBreaker?.releaseHalfOpenProbe();
      return false;
    }
    return true;
  }

  recordTransportFailure(serverScope: string): void {
    this.getHostBreaker(serverScope).recordFailure();
  }

  recordHostSuccess(serverScope: string): void {
    this.hostBreakers.get(serverScope)?.recordSuccess();
  }

  releaseHostHalfOpenProbe(serverScope: string): void {
    this.hostBreakers.get(serverScope)?.releaseHalfOpenProbe();
  }

  releaseHalfOpenProbe(operation: TerminologyOperation, serverScope: string): void {
    this.hostBreakers.get(serverScope)?.releaseHalfOpenProbe();
    this.breakers.get(operation)?.get(serverScope)?.releaseHalfOpenProbe();
  }
}

export async function runSingleFlight<T>(
    pendingRequests: Map<string, Promise<T>>,
    cacheKey: string,
    onPendingHit: () => void,
    createRequest: () => Promise<T>,
): Promise<T> {
    const pending = pendingRequests.get(cacheKey);
    if (pending) {
        onPendingHit();
        return pending;
    }

    const request = createRequest();
    pendingRequests.set(cacheKey, request);
    try {
        return await request;
    } finally {
        if (pendingRequests.get(cacheKey) === request) pendingRequests.delete(cacheKey);
    }
}

const FAILED_EXPAND_NEGATIVE_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_FAILED_EXPAND_CACHE_ENTRIES = 512;

const pendingExpandsByCache = new WeakMap<ValueSetCache, Map<string, Promise<ExpandedRemoteValueSet | null>>>();
const pendingResourceExpandsByCache = new WeakMap<ValueSetCache, Map<string, Promise<ValueSet | null>>>();
const failedExpandsByCache = new WeakMap<ValueSetCache, Map<string, number>>();

function getPendingMap<T>(store: WeakMap<ValueSetCache, Map<string, Promise<T>>>, cache: ValueSetCache): Map<string, Promise<T>> {
  let map = store.get(cache);
  if (!map) {
    map = new Map();
    store.set(cache, map);
  }
  return map;
}

function getFailedExpandMap(cache: ValueSetCache): Map<string, number> {
  let map = failedExpandsByCache.get(cache);
  if (!map) {
    map = new Map();
    failedExpandsByCache.set(cache, map);
  }
  return map;
}

function isExpandNegativeCached(cache: ValueSetCache, key: string): boolean {
  const failedMap = getFailedExpandMap(cache);
  const expiresAt = failedMap.get(key);
  if (expiresAt === undefined) return false;
  if (expiresAt > Date.now()) return true;
  failedMap.delete(key);
  return false;
}

function recordExpandNegativeCache(cache: ValueSetCache, key: string): void {
  const failedMap = getFailedExpandMap(cache);
  if (failedMap.size >= MAX_FAILED_EXPAND_CACHE_ENTRIES && !failedMap.has(key)) {
    const oldest = failedMap.keys().next().value;
    if (oldest !== undefined) failedMap.delete(oldest);
  }
  failedMap.set(key, Date.now() + FAILED_EXPAND_NEGATIVE_CACHE_TTL_MS);
}

interface ValueSetExpandRequest {
  broker: TerminologyRequestBroker;
  circuitBreakers: TerminologyCircuitBreakerRegistry;
  cache: ValueSetCache;
  config: TerminologyResolutionConfig;
  override?: TerminologyServerOverride;
  requestConfigBuilder: TerminologyRequestConfigBuilder;
  valueSetUrl: string;
}

export interface ExpandedRemoteValueSet {
  codes: Set<string>;
  provenance?: ValueSetExpansionProvenance;
}

export async function expandValueSetViaTerminologyServer(
  request: ValueSetExpandRequest,
): Promise<Set<string> | null> {
  return (await expandValueSetViaTerminologyServerWithProvenance(request))?.codes ?? null;
}

export async function expandValueSetViaTerminologyServerWithProvenance(
  request: ValueSetExpandRequest,
): Promise<ExpandedRemoteValueSet | null> {
  const { cache, config, override, valueSetUrl } = request;
  const serverUrl = override?.url ?? config.serverUrl;
  if (!serverUrl) return null;
  const serverScope = getTerminologyServerScope(serverUrl, override?.auth ?? config.auth);
  const ttlSeconds = config.serverDelegation?.cacheTTLSeconds ?? 3_600;
  const cacheKey = JSON.stringify([serverScope, valueSetUrl]);
  const cached = cache.getServerExpansion(cacheKey, ttlSeconds);
  if (cached) {
    const cachedProvenance = cache.getServerExpansionProvenance(cacheKey, ttlSeconds);
    return { codes: cached, ...(cachedProvenance ? { provenance: cachedProvenance } : {}) };
  }
  if (config.serverDelegation?.cacheResults !== false && isExpandNegativeCached(cache, cacheKey)) {
    logger.debug('[TerminologyApiClient] Server $expand negative-cache hit', terminologyTargetMetadata(serverUrl, valueSetUrl));
    return null;
  }

  return runSingleFlight(
    getPendingMap(pendingExpandsByCache, cache),
    cacheKey,
    () => logger.debug('[TerminologyApiClient] Server $expand in-flight hit', terminologyTargetMetadata(serverUrl, valueSetUrl)),
    async () => {
      const [canonicalUrl, requestedVersion, extra] = valueSetUrl.split('|');
      if (!canonicalUrl || canonicalUrl.startsWith('#') || extra !== undefined || requestedVersion === '') return null;
      const data = await requestValueSetExpansion(
        request,
        { url: canonicalUrl, ...(requestedVersion ? { valueSetVersion: requestedVersion } : {}), _format: 'json' },
        undefined,
        cacheKey,
      );
      const expansion = objectRecord(data?.expansion);
      const valueSetVersion = typeof data?.version === 'string' && data.version.trim()
        ? data.version.trim() : undefined;
      if (requestedVersion && valueSetVersion && valueSetVersion !== requestedVersion) {
        return null;
      }
      const collected = collectExpansionCodes(expansion?.contains);
      if (!collected) return null;
      if (isIncompleteRemoteExpansion(expansion, collected.conceptCount)) {
        logger.debug('[TerminologyApiClient] Declining incomplete remote $expand so $validate-code can decide', {
          ...terminologyTargetMetadata(serverUrl, valueSetUrl),
          conceptCount: collected.conceptCount,
        });
        return null;
      }
      const { codes } = collected;

      const codeSystemVersions = extractRemoteExpansionCodeSystemVersions(expansion as Record<string, unknown> | undefined);
      const redactedUrl = redactTerminologyServerUrl(serverUrl);
      const provenance: ValueSetExpansionProvenance = {
        origin: 'live-expand',
        ...(redactedUrl ? { serverUrl: redactedUrl } : {}),
        ...(valueSetVersion ? { valueSetVersion } : {}),
        ...(codeSystemVersions ? { codeSystemVersions } : {}),
      };
      if (config.serverDelegation?.cacheResults !== false) {
        cache.setServerExpansion(cacheKey, codes, provenance);
      }
      logger.debug('[TerminologyApiClient] Server $expand succeeded', {
        ...terminologyTargetMetadata(serverUrl, valueSetUrl),
        codeCount: codes.size,
      });
      return { codes, provenance };
    },
  );
}

/** Subset proof needs the expansion metadata and the identity of the requested edition. */
export async function expandValueSetResourceViaTerminologyServer(
  request: ValueSetExpandRequest,
): Promise<ValueSet | null> {
  const [url, version, extra] = request.valueSetUrl.split('|');
  if (!url || url.startsWith('#') || extra !== undefined || version === '') return null;
  const serverUrl = request.override?.url ?? request.config.serverUrl;
  if (!serverUrl) return null;
  const serverScope = getTerminologyServerScope(serverUrl, request.override?.auth ?? request.config.auth);
  const cacheKey = JSON.stringify([serverScope, request.valueSetUrl]);
  if (request.config.serverDelegation?.cacheResults !== false && isExpandNegativeCached(request.cache, cacheKey)) {
    logger.debug('[TerminologyApiClient] Server $expand resource negative-cache hit', terminologyTargetMetadata(serverUrl, request.valueSetUrl));
    return null;
  }

  return runSingleFlight(
    getPendingMap(pendingResourceExpandsByCache, request.cache),
    cacheKey,
    () => logger.debug('[TerminologyApiClient] Server $expand resource in-flight hit', terminologyTargetMetadata(serverUrl, request.valueSetUrl)),
    async () => {
      const resource = await requestValueSetExpansion(request, {
        url, ...(version ? { valueSetVersion: version } : {}), _format: 'json',
      }, 8 * 1024 * 1024, cacheKey);
      if (resource?.resourceType !== 'ValueSet' || resource.url !== url
        || (version && resource.version !== version) || !objectRecord(resource.expansion)) return null;
      return resource as unknown as ValueSet;
    },
  );
}

async function requestValueSetExpansion(
  { broker, cache, circuitBreakers, config, override, requestConfigBuilder, valueSetUrl }: ValueSetExpandRequest,
  parameters: Record<string, string>,
  maxContentLength?: number,
  negativeCacheKey?: string,
): Promise<Record<string, unknown> | null> {
  const serverUrl = override?.url ?? config.serverUrl;
  if (!serverUrl) return null;
  const serverScope = getTerminologyServerScope(serverUrl, override?.auth ?? config.auth);
  const circuitBreaker = circuitBreakers.get('valueset-expand', serverScope);
  const allowed = typeof circuitBreakers.allowRequest === 'function'
    ? await circuitBreakers.allowRequest('valueset-expand', serverScope)
    : await circuitBreaker.allowRequest();
  if (!allowed) {
    logger.debug(
      '[TerminologyApiClient] $expand circuit open',
      terminologyTargetMetadata(serverUrl, valueSetUrl),
    );
    return null;
  }

  try {
    const { response, startedAt } = await broker.run(
      serverScope,
      'valueset-expand',
      getMaxConcurrentRemoteTerminologyRequests(config),
      () => executeWithRateLimitRetry(async () =>
        getTerminologyHttpTransport().get<Record<string, unknown>>(`${serverUrl}/ValueSet/$expand`, {
          ...(await requestConfigBuilder.build(
            resolveRequestAuthForOverride(override, config.serverUrl),
            getRemoteTerminologyTimeoutMs(config, DEFAULT_VALUESET_EXPAND_TIMEOUT_MS),
            parameters,
          )),
          ...(maxContentLength === undefined ? {} : { maxContentLength }),
        }),
      ),
    );
    recordTerminologyResponse(circuitBreaker, config, '$expand', serverUrl, startedAt);
    circuitBreakers.recordHostSuccess?.(serverScope);
    return objectRecord(response.data);
  } catch (error: unknown) {
    const status = getTerminologyHttpErrorResponse(error)?.status;
    const isAuthFailure = status === 401 || status === 403;
    if (!isRateLimitedTerminologyError(error) && !isAuthFailure) {
      if (isTransientTerminologyFailure(error)) {
        circuitBreaker.recordFailure();
        if (isHostUnreachableError(error)) circuitBreakers.recordTransportFailure?.(serverScope);
        else circuitBreakers.releaseHostHalfOpenProbe?.(serverScope);
      } else {
        circuitBreaker.recordSuccess();
        circuitBreakers.recordHostSuccess?.(serverScope);
        if (negativeCacheKey && config.serverDelegation?.cacheResults !== false) {
          recordExpandNegativeCache(cache, negativeCacheKey);
        }
      }
    } else {
      circuitBreakers.releaseHostHalfOpenProbe?.(serverScope);
    }
    logger.debug('[TerminologyApiClient] Server $expand failed', {
      ...terminologyTargetMetadata(serverUrl, valueSetUrl),
      ...validationFailureMetadata(error),
    });
    return null;
  }
}

const RESTRICTING_EXPANSION_PARAMS = new Set(['filter', 'activeOnly', 'exclude-system']);

function isIncompleteRemoteExpansion(
  expansion: Record<string, unknown> | null,
  conceptCount: number,
): boolean {
  if (!expansion) return true;
  if (typeof expansion.offset === 'number' && expansion.offset > 0) return true;
  if (typeof expansion.total === 'number' && expansion.total > conceptCount) return true;
  const params = Array.isArray(expansion.parameter) ? expansion.parameter : [];
  for (const entry of params) {
    const param = objectRecord(entry);
    const name = typeof param?.name === 'string' ? param.name : '';
    if (name === 'limitedExpansion' && param?.valueBoolean === true) return true;
    if (RESTRICTING_EXPANSION_PARAMS.has(name) && (param?.valueBoolean === true || typeof param?.valueString === 'string' || typeof param?.valueUri === 'string')) {
      return true;
    }
  }
  const extensions = Array.isArray(expansion.extension) ? expansion.extension : [];
  for (const entry of extensions) {
    const ext = objectRecord(entry);
    const url = typeof ext?.url === 'string' ? ext.url : '';
    if (
      url.includes('valueset-unclosed')
      || url.includes('valueset-toocostly')
      || url.includes('expansion-incomplete')
    ) {
      if (ext?.valueBoolean !== false) return true;
    }
  }
  return false;
}

function collectExpansionCodes(contains: unknown): { codes: Set<string>; conceptCount: number } | null {
  if (!Array.isArray(contains)) return null;
  const codes = new Set<string>();
  let conceptCount = 0;
  const pending: Array<{ item: unknown; parentSystem?: string }> = contains.map(item => ({ item }));
  while (pending.length > 0) {
    const next = pending.pop()!;
    if (!next.item || typeof next.item !== 'object') continue;
    const concept = next.item as { code?: unknown; contains?: unknown; system?: unknown; abstract?: unknown };
    const effectiveSystem = typeof concept.system === 'string' ? concept.system : next.parentSystem;
    if (typeof concept.code === 'string' && concept.abstract !== true) {
      conceptCount += 1;
      codes.add(concept.code);
      if (effectiveSystem) codes.add(`${effectiveSystem}|${concept.code}`);
    }
    if (Array.isArray(concept.contains)) {
      for (const child of concept.contains) {
        pending.push({ item: child, parentSystem: effectiveSystem });
      }
    }
  }
  return { codes, conceptCount };
}

function objectRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}
