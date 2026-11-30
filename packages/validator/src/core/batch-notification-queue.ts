const PROGRESS_NOTIFICATION_BATCH_SIZE = 8;
const PROGRESS_NOTIFICATION_FLUSH_MS = 100;

export interface BatchedNotificationQueue<T> {
  enqueue: (resource: Record<string, unknown>, result: T) => void;
  drain: () => Promise<void>;
  cancel: () => Promise<void>;
  getFailure: () => unknown;
}

/** Coalesce async per-resource callbacks so worker loops do not stall on per-item round-trips. */
export function createBatchedNotificationQueue<T>(
  notify: (resource: Record<string, unknown>, result: T) => void | Promise<void>,
  shouldSkip: () => boolean,
  onFailure: (error: unknown) => void,
): BatchedNotificationQueue<T> {
  const pending: Array<{ resource: Record<string, unknown>; result: T }> = [];
  const inFlight = new Set<Promise<void>>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let failure: unknown;

  const clearTimer = () => {
    if (timer === undefined) return;
    clearTimeout(timer);
    timer = undefined;
  };

  const flush = () => {
    clearTimer();
    if (pending.length === 0 || failure !== undefined || shouldSkip()) return;
    const batch = pending.splice(0, pending.length);
    const task = Promise.all(
      batch.map(async ({ resource, result }) => {
        if (failure !== undefined || shouldSkip()) return;
        await notify(resource, result);
      }),
    )
      .then(() => undefined, (error: unknown) => {
        if (failure === undefined) failure = error;
        onFailure(error);
      })
      .finally(() => {
        inFlight.delete(task);
      });
    inFlight.add(task);
  };

  return {
    enqueue(resource, result) {
      if (failure !== undefined) throw failure;
      pending.push({ resource, result });
      if (pending.length >= PROGRESS_NOTIFICATION_BATCH_SIZE) {
        flush();
      } else if (timer === undefined) {
        timer = setTimeout(() => {
          timer = undefined;
          flush();
        }, PROGRESS_NOTIFICATION_FLUSH_MS);
        timer.unref?.();
      }
    },
    async drain() {
      while (pending.length > 0 || inFlight.size > 0) {
        if (pending.length > 0) flush();
        if (inFlight.size > 0) await Promise.all(Array.from(inFlight));
        if (failure !== undefined) throw failure;
        if (shouldSkip()) {
          pending.length = 0;
          break;
        }
      }
    },
    async cancel() {
      clearTimer();
      pending.length = 0;
      if (inFlight.size > 0) await Promise.allSettled(Array.from(inFlight));
    },
    getFailure: () => failure,
  };
}
