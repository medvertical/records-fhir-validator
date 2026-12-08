import { AsyncLocalStorage, AsyncResource } from 'node:async_hooks';
import { getActiveValidatorInstanceDiStore } from '../core/validator-instance-di-store.js';
import {
  TerminologyBatchCoalescer,
  type TerminologyBatchCoalescerOptions,
} from './terminology-batch-coalescer.js';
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
