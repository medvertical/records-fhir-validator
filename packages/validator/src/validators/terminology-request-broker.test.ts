import { afterEach, describe, expect, it, vi } from 'vitest';

import { executeWithRateLimitRetry } from './terminology-api-error-policy';
import {
  setTerminologyBrokerObserver,
  TerminologyRequestBroker,
} from './terminology-request-broker';

afterEach(() => {
  setTerminologyBrokerObserver(undefined);
  vi.useRealTimers();
});

describe('TerminologyRequestBroker', () => {
  it('bounds concurrency per server and preserves FIFO start order', async () => {
    const broker = new TerminologyRequestBroker();
    const releases: Array<() => void> = [];
    const started: number[] = [];
    let active = 0;
    let peakActive = 0;

    const requests = Array.from({ length: 5 }, (_, index) => broker.run(
      'server-a',
      'valueset-validate-code',
      2,
      async () => {
        started.push(index);
        active++;
        peakActive = Math.max(peakActive, active);
        await new Promise<void>(resolve => releases.push(resolve));
        active--;
        return index;
      },
    ));

    await vi.waitFor(() => expect(started).toEqual([0, 1]));
    releases.shift()?.();
    await vi.waitFor(() => expect(started).toEqual([0, 1, 2]));
    releases.shift()?.();
    await vi.waitFor(() => expect(started).toEqual([0, 1, 2, 3]));
    releases.shift()?.();
    await vi.waitFor(() => expect(started).toEqual([0, 1, 2, 3, 4]));
    while (releases.length > 0) releases.shift()?.();

    await expect(Promise.all(requests)).resolves.toEqual([0, 1, 2, 3, 4]);
    expect(peakActive).toBe(2);
    expect(broker.getStats('server-a')).toEqual({ active: 0, queued: 0 });
  });

  it('does not let one server consume another server concurrency budget', async () => {
    const broker = new TerminologyRequestBroker();
    let releaseA: (() => void) | undefined;
    let startedB = false;

    const requestA = broker.run('server-a', 'valueset-expand', 1, async () => {
      await new Promise<void>(resolve => { releaseA = resolve; });
      return 'a';
    });
    const requestB = broker.run('server-b', 'valueset-expand', 1, async () => {
      startedB = true;
      return 'b';
    });

    await expect(requestB).resolves.toBe('b');
    expect(startedB).toBe(true);
    releaseA?.();
    await expect(requestA).resolves.toBe('a');
  });

  it('reports queue wait and remaining depth without exposing server identity', async () => {
    const broker = new TerminologyRequestBroker();
    const observations: Array<{ queueDepth: number; queueWaitMs: number }> = [];
    setTerminologyBrokerObserver(({ queueDepth, queueWaitMs }) => {
      observations.push({ queueDepth, queueWaitMs });
    });
    let release: (() => void) | undefined;

    const first = broker.run('secret-server-scope', 'codesystem-subsumes', 1, async () => {
      await new Promise<void>(resolve => { release = resolve; });
    });
    const second = broker.run('secret-server-scope', 'codesystem-subsumes', 1, async () => undefined);

    await vi.waitFor(() => expect(broker.getStats('secret-server-scope').queued).toBe(1));
    release?.();
    await Promise.all([first, second]);

    expect(observations).toHaveLength(2);
    expect(observations[1]?.queueDepth).toBe(0);
    expect(observations[1]?.queueWaitMs).toBeGreaterThanOrEqual(0);
  });

  it('pauses queued dispatches for a rate-limited serverScope without blocking other servers', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-28T10:00:00.000Z'));

    const broker = new TerminologyRequestBroker();
    const started: string[] = [];

    broker.noteRateLimit('server-a', 400);
    expect(broker.getCooldownRemainingMs('server-a')).toBe(400);

    const requestA1 = broker.run('server-a', 'valueset-validate-code', 4, async () => {
      started.push(`a1@${Date.now()}`);
      return 'a1';
    });
    const requestA2 = broker.run('server-a', 'valueset-validate-code', 4, async () => {
      started.push(`a2@${Date.now()}`);
      return 'a2';
    });
    const requestB = broker.run('server-b', 'valueset-validate-code', 4, async () => {
      started.push('b');
      return 'b';
    });

    await expect(requestB).resolves.toBe('b');
    expect(started).toEqual(['b']);
    expect(broker.getStats('server-a')).toEqual({ active: 0, queued: 2 });

    await vi.advanceTimersByTimeAsync(200);
    // Extend cooldown before expiry -> still paused
    broker.noteRateLimit('server-a', 400);
    await vi.advanceTimersByTimeAsync(250);
    expect(started).toEqual(['b']);

    await vi.advanceTimersByTimeAsync(150);
    await expect(Promise.all([requestA1, requestA2])).resolves.toEqual(['a1', 'a2']);
    expect(started).toHaveLength(3);
    expect(broker.getCooldownRemainingMs('server-a')).toBe(0);
    expect(broker.getStats('server-a')).toEqual({ active: 0, queued: 0 });
  });

  it('releases the broker slot during rate-limit backoff and pauses queued siblings', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-28T10:00:00.000Z'));

    const broker = new TerminologyRequestBroker();
    const activeDuringSleep: number[] = [];
    const dispatchTimes: number[] = [];
    let firstAttempts = 0;

    const first = broker.run('blaze-scope', 'codesystem-validate-code', 1, () =>
      executeWithRateLimitRetry(
        async () => {
          dispatchTimes.push(Date.now());
          firstAttempts++;
          if (firstAttempts === 1) {
            throw { isAxiosError: true, response: { status: 429, headers: { 'retry-after': '0.5' } } };
          }
          return 'first-ok';
        },
        {
          sleep: async ms => {
            activeDuringSleep.push(broker.getStats('blaze-scope').active);
            await new Promise(resolve => setTimeout(resolve, ms));
          },
        },
      ),
    );

    const sibling = broker.run('blaze-scope', 'codesystem-validate-code', 1, async () => {
      dispatchTimes.push(Date.now());
      return 'sibling-ok';
    });

    // Advance just enough for first attempt to throw 429 and enter sleep
    await vi.advanceTimersByTimeAsync(0);
    expect(activeDuringSleep).toEqual([0]);
    expect(dispatchTimes).toHaveLength(1);
    expect(broker.getStats('blaze-scope')).toEqual({ active: 0, queued: 1 });

    // Before 500ms cooldown expires, neither sibling nor retry should dispatch
    await vi.advanceTimersByTimeAsync(499);
    expect(dispatchTimes).toHaveLength(1);

    // At 500ms cooldown expires -> both finish cleanly
    await vi.advanceTimersByTimeAsync(1);
    const [firstResult, siblingResult] = await Promise.all([first, sibling]);
    expect(firstResult.response).toBe('first-ok');
    expect(siblingResult).toBe('sibling-ok');
    expect(dispatchTimes).toHaveLength(3);
    expect(dispatchTimes[1]! - dispatchTimes[0]!).toBeGreaterThanOrEqual(500);
    expect(broker.getStats('blaze-scope')).toEqual({ active: 0, queued: 0 });
  });
});
