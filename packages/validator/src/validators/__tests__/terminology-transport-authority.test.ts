import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TerminologyApiClient } from '../terminology-api-client.js';
import { setTerminologyHttpTransport, type TerminologyHttpTransport } from '../terminology-http-transport.js';
import {
  computeRateLimitBackoffMs,
  executeWithRateLimitRetry,
  parseRetryAfterMs,
} from '../terminology-api-error-policy.js';
import { buildCodeSystemResultIssues } from '../../core/executors/terminology-code-system-result-issues.js';

const get = vi.fn();

const system = 'http://snomed.info/sct';
const code = '53741008';
const version = `${system}/900000000000207008/version/20260701`;
const valueSet = 'https://example.org/ValueSet/synthetic';
const positive = { resourceType: 'Parameters', parameter: [{ name: 'result', valueBoolean: true }] };
const outcome = (issue: unknown[]) => ({ resourceType: 'OperationOutcome', issue });
const client = () => new TerminologyApiClient({ strategy: 'server-first', serverUrl: 'https://synthetic.example/fhir' });
const broken = [
  ['HTML proxy error', '<html>Not found</html>'],
  ['no response body', null],
  ['empty outcome', outcome([])],
  ['malformed issue', outcome([null])],
  ['missing issue code', outcome([{ severity: 'error', diagnostics: 'Unknown code' }])],
  ['operation failure', outcome([{ severity: 'error', code: 'exception', diagnostics: 'Index unavailable' }])],
  ['request error', outcome([{ severity: 'error', code: 'invalid', diagnostics: 'Malformed request' }])],
  ['information only', outcome([{ severity: 'information', code: 'code-invalid' }])],
  ['modified outcome', { ...outcome([{ severity: 'error', code: 'code-invalid' }]),
    implicitRules: 'https://example.org/unknown' }],
  ['modified issue', outcome([{ severity: 'error', code: 'code-invalid',
    modifierExtension: [{ url: 'https://example.org/unknown' }] }])],
  ['malformed sibling', outcome([{ severity: 'error', code: 'code-invalid' }, null])],
  ['untyped display claim', outcome([{ severity: 'error', code: 'invalid-display' }])],
  ['conflicting issue codes', outcome([{ severity: 'error', code: 'invalid', details: { coding: [
    { system: 'http://hl7.org/fhir/tools/CodeSystem/tx-issue-type', code: 'invalid-display' },
    { system: 'http://hl7.org/fhir/tools/CodeSystem/tx-issue-type', code: 'code-comment' },
  ] } }])],
] as const;

describe('terminology transport responses cannot invent code authority', () => {
  beforeEach(() => {
    get.mockReset();
    setTerminologyHttpTransport({ get, post: vi.fn() } as unknown as TerminologyHttpTransport);
  });
  afterEach(() => {
    setTerminologyHttpTransport(undefined);
  });

  describe.each([400, 404, 422])('HTTP %s', status => {
    it.each(broken)('reports %s as a retryable execution failure in both operations', async (_name, body) => {
      const error = { isAxiosError: true, response: { status, data: body } };
      const api = client();
      get.mockRejectedValueOnce(error).mockResolvedValueOnce({ data: positive })
        .mockRejectedValueOnce(error).mockResolvedValueOnce({ data: positive });
      const cs = await api.validateCodeInCodeSystem(code, system, undefined, undefined, version);
      expect(cs).toMatchObject({ valid: false, reason: 'server-failure' });
      expect(buildCodeSystemResultIssues({ code, system, version }, cs, 'Observation.code.coding', 0, true))
        .toEqual([expect.objectContaining({ code: 'terminology-server-failure', severity: 'warning',
          details: expect.objectContaining({ validationComplete: false, checkOutcome: 'execution-failure' }),
        })]);
      expect(await api.validateCodeInCodeSystem(code, system, undefined, undefined, version))
        .toMatchObject({ valid: true });
      expect(await api.validateCodeAttempt(code, system, valueSet, 'required', undefined, version))
        .toMatchObject({ accepted: false, outcome: 'unverified', reason: 'server-failure' });
      expect(api.isValueSetNotResolvable(valueSet, undefined, system, version)).toBe(false);
      expect(await api.validateCodeAttempt(code, system, valueSet, 'required', undefined, version))
        .toMatchObject({ accepted: true, outcome: 'valid' });
      expect(get).toHaveBeenCalledTimes(4);
    });

    it('preserves a typed code rejection and an explicit missing definition separately', async () => {
      get.mockRejectedValue({ isAxiosError: true, response: { status,
        data: outcome([{ severity: 'error', code: 'code-invalid', diagnostics: 'Code rejected in requested edition' }]),
      } });
      const api = client();
      expect(await api.validateCodeInCodeSystem(code, system, undefined, undefined, version))
        .toMatchObject({ valid: false, reason: 'code-unknown' });
      expect(await api.validateCodeAttempt(code, system, valueSet, 'required', undefined, version))
        .toMatchObject({ accepted: false, outcome: 'invalid' });
      get.mockRejectedValue({ isAxiosError: true, response: { status,
        data: outcome([{ severity: 'error', code: 'not-found', diagnostics: 'CodeSystem could not be found' }]),
      } });
      const unavailable = client();
      expect(await unavailable.validateCodeInCodeSystem(code, system, undefined, undefined, version))
        .toMatchObject({ valid: false, reason: 'system-unresolvable' });
      expect(await unavailable.validateCodeAttempt(code, system, valueSet, 'required', undefined, version))
        .toMatchObject({ outcome: 'unverified', reason: 'value-set-not-found' });
      expect(unavailable.isValueSetNotResolvable(valueSet, undefined, system, version)).toBe(true);
    });
  });

  it('does not trip the circuit breaker on repeated Blaze HTTP 400 missing ValueSet and CodeSystem outcomes', async () => {
    const api = client();
    const blazeMissingVs = {
      isAxiosError: true,
      response: {
        status: 400,
        data: outcome([{
          severity: 'error',
          code: 'not-found',
          details: {
            coding: [{ system: 'http://hl7.org/fhir/tools/CodeSystem/tx-issue-type', code: 'not-found' }],
            text: 'A definition for the value Set `https://www.medizininformatik-initiative.de/fhir/core/modul-diagnose/ValueSet/diagnoses-icd-10-gm` could not be found.',
          },
        }]),
      },
    };
    const blazeMissingCs = {
      isAxiosError: true,
      response: {
        status: 400,
        data: outcome([{
          severity: 'error',
          code: 'not-found',
          diagnostics: 'The code system `http://snomed.info/sct` was not found.',
        }]),
      },
    };

    get.mockRejectedValue(blazeMissingVs);
    for (const i of [1, 2, 3, 4]) {
      const attempt = await api.validateCodeAttempt('I10', 'http://fhir.de/CodeSystem/bfarm/icd-10-gm', `https://example.org/vs/${i}`, 'required');
      expect(attempt).toMatchObject({ accepted: true, outcome: 'unverified', reason: 'value-set-not-found' });
      expect(api.isValueSetNotResolvable(`https://example.org/vs/${i}`, undefined, 'http://fhir.de/CodeSystem/bfarm/icd-10-gm')).toBe(true);
    }
    // Cached not-resolvable hit does not issue another HTTP request
    expect(await api.validateCodeAttempt('I11', 'http://fhir.de/CodeSystem/bfarm/icd-10-gm', 'https://example.org/vs/1', 'required'))
      .toMatchObject({ accepted: true, outcome: 'unverified', reason: 'value-set-not-found' });
    expect(get).toHaveBeenCalledTimes(4);

    get.mockReset();
    get.mockRejectedValue(blazeMissingCs);
    for (const c of ['404684003', '53741008', '386661006', '22298006']) {
      const cs = await api.validateCodeInCodeSystem(c, system);
      expect(cs).toMatchObject({ valid: false, reason: 'system-unresolvable' });
    }
    // Circuit stays closed so a known CodeSystem still validates via the server
    get.mockResolvedValueOnce({ data: positive });
    expect(await api.validateCodeInCodeSystem('718-7', 'http://loinc.org'))
      .toMatchObject({ valid: true });
  });

  it('does not cache an ambiguous HTTP 200 or misdiagnose a missing definition', async () => {
    const ambiguous = { resourceType: 'Parameters', parameter: [
      { name: 'result', valueBoolean: true }, { name: 'result', valueBoolean: false },
    ] };
    get.mockResolvedValueOnce({ data: ambiguous }).mockResolvedValueOnce({ data: positive })
      .mockResolvedValueOnce({ data: ambiguous }).mockResolvedValueOnce({ data: positive });
    const api = client();
    expect(await api.validateCodeInCodeSystem(code, system, undefined, undefined, version))
      .toMatchObject({ valid: false, reason: 'server-failure' });
    expect(await api.validateCodeInCodeSystem(code, system, undefined, undefined, version))
      .toMatchObject({ valid: true });
    expect(await api.validateCodeAttempt(code, system, valueSet, 'required', undefined, version))
      .toMatchObject({ outcome: 'unverified', reason: 'server-failure' });
    expect(await api.validateCodeAttempt(code, system, valueSet, 'required', undefined, version))
      .toMatchObject({ outcome: 'valid' });
    expect(get).toHaveBeenCalledTimes(4);
  });

  it('clamps Retry-After headers and falls back to bounded exponential jittered backoff on HTTP 429', async () => {
    expect(parseRetryAfterMs('1', 10_000)).toBe(1_000);
    expect(parseRetryAfterMs('0.3', 10_000)).toBe(300);
    expect(parseRetryAfterMs('60', 10_000)).toBe(5_000);
    expect(parseRetryAfterMs(new Date(11_000).toUTCString(), 9_800)).toBe(1_200);
    expect(parseRetryAfterMs(new Date(30_000).toUTCString(), 10_000)).toBe(5_000);
    expect(parseRetryAfterMs('invalid-header', 10_000)).toBeUndefined();

    const jitter0 = computeRateLimitBackoffMs(
      { isAxiosError: true, response: { status: 429, headers: {} } },
      0,
      { random: () => 0.5 },
    );
    expect(jitter0).toBeGreaterThanOrEqual(300);
    expect(jitter0).toBeLessThan(500);

    const jitter1 = computeRateLimitBackoffMs(
      { isAxiosError: true, response: { status: 429, headers: {} } },
      1,
      { random: () => 0.5 },
    );
    expect(jitter1).toBeGreaterThanOrEqual(800);
    expect(jitter1).toBeLessThan(1_100);

    const jitter2 = computeRateLimitBackoffMs(
      { isAxiosError: true, response: { status: 429, headers: {} } },
      2,
      { random: () => 0.5 },
    );
    expect(jitter2).toBeGreaterThanOrEqual(1_600);
    expect(jitter2).toBeLessThan(2_000);

    const sleeps: number[] = [];
    let calls = 0;
    const recovered = await executeWithRateLimitRetry(
      async () => {
        calls++;
        if (calls < 4) {
          throw { isAxiosError: true, response: { status: 429, headers: { 'Retry-After': '10' } } };
        }
        return 'ok';
      },
      { sleep: async ms => { sleeps.push(ms); } },
    );
    expect(recovered.response).toBe('ok');
    expect(calls).toBe(4);
    expect(sleeps).toEqual([5_000, 5_000, 5_000]);
  });

  it('retries HTTP 429 bursts without tripping the outage circuit breaker, even when retries exhaust', async () => {
    const rateLimited = {
      isAxiosError: true,
      response: { status: 429, headers: { 'retry-after': '0' } },
    };
    const api = client();

    // 4 consecutive operations each hit HTTP 429 three times then succeed on the 3rd retry -> 0 server-failure, circuit stays closed
    for (const i of [1, 2, 3, 4]) {
      get.mockRejectedValueOnce(rateLimited)
        .mockRejectedValueOnce(rateLimited)
        .mockRejectedValueOnce(rateLimited)
        .mockResolvedValueOnce({ data: positive });
      const vsAttempt = await api.validateCodeAttempt(`C${i}`, system, `${valueSet}/${i}`, 'required');
      expect(vsAttempt).toMatchObject({ accepted: true, outcome: 'valid' });
    }

    for (const c of ['A1', 'A2', 'A3', 'A4']) {
      get.mockRejectedValueOnce(rateLimited)
        .mockResolvedValueOnce({ data: positive });
      const csAttempt = await api.validateCodeInCodeSystem(c, system);
      expect(csAttempt).toMatchObject({ valid: true });
    }

    // $expand and $subsumes also recover from HTTP 429 without tripping their circuits
    get.mockRejectedValueOnce(rateLimited).mockResolvedValueOnce({
      data: { resourceType: 'ValueSet', expansion: { contains: [{ system, code: '53741008' }] } },
    });
    expect(await api.expandValueSet('https://example.org/ValueSet/expand-429')).toEqual(
      new Set(['53741008', `${system}|53741008`]),
    );

    get.mockRejectedValueOnce(rateLimited).mockResolvedValueOnce({
      data: { resourceType: 'Parameters', parameter: [{ name: 'outcome', valueCode: 'subsumes' }] },
    });
    expect(await api.subsumes(system, '404684003', '53741008')).toBe('subsumes');

    // Exhausted 429s (initial + 3 retries = 4 HTTP calls per logical check) return server-failure
    // WITHOUT opening the outage circuit breaker across all 4 operations.
    get.mockReset();
    get.mockRejectedValue(rateLimited);
    for (const c of ['F1', 'F2', 'F3']) {
      const failed = await api.validateCodeInCodeSystem(c, system);
      expect(failed).toMatchObject({ valid: false, reason: 'server-failure' });
    }
    expect(get).toHaveBeenCalledTimes(12);
    // Once rate limiting clears, the next check still hits the server (circuit remained closed)
    get.mockResolvedValueOnce({ data: positive });
    expect(await api.validateCodeInCodeSystem('F4', system)).toMatchObject({ valid: true });
    expect(get).toHaveBeenCalledTimes(13);

    get.mockReset();
    get.mockRejectedValue(rateLimited);
    for (const i of [1, 2, 3]) {
      const failed = await api.validateCodeAttempt(`V${i}`, system, `${valueSet}/exhaust/${i}`, 'required');
      expect(failed).toMatchObject({ accepted: false, outcome: 'unverified', reason: 'server-failure' });
    }
    get.mockResolvedValueOnce({ data: positive });
    expect(await api.validateCodeAttempt('V4', system, `${valueSet}/exhaust/4`, 'required'))
      .toMatchObject({ accepted: true, outcome: 'valid' });
  });

  it('recovers a concurrent 429 burst with shared per-server cooldown without opening the breaker', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-28T10:00:00.000Z'));
    try {
      const api = new TerminologyApiClient({
        strategy: 'server-first',
        serverUrl: 'https://burst-429.example/fhir',
        serverDelegation: { maxConcurrentRequests: 4 },
      });
      const requestTimes: number[] = [];
      let callCount = 0;
      get.mockImplementation(async () => {
        requestTimes.push(Date.now());
        callCount++;
        if (callCount <= 4) {
          throw { isAxiosError: true, response: { status: 429, headers: { 'retry-after': '0.5' } } };
        }
        return { data: positive };
      });

      const burstPromise = Promise.all(
        ['B1', 'B2', 'B3', 'B4', 'B5', 'B6'].map(c =>
          api.validateCodeAttempt(c, system, `${valueSet}/burst`, 'required'),
        ),
      );

      await vi.advanceTimersByTimeAsync(0);
      // Initial 4 slots fire immediately; queued B5/B6 are paused by the shared 500ms cooldown
      expect(callCount).toBe(4);
      await vi.advanceTimersByTimeAsync(499);
      expect(callCount).toBe(4);

      await vi.advanceTimersByTimeAsync(1);
      const results = await burstPromise;
      expect(results).toHaveLength(6);
      expect(results.every(r => r.accepted && r.outcome === 'valid')).toBe(true);
      expect(requestTimes[4]! - requestTimes[0]!).toBeGreaterThanOrEqual(500);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not open the circuit breaker on slow HTTP 200 responses, while genuine 5xx outages still trip it', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-28T10:00:00.000Z'));
    try {
      const api = new TerminologyApiClient({
        strategy: 'server-first',
        serverUrl: 'https://slow-and-5xx.example/fhir',
        serverDelegation: { slowResponseThresholdMs: 100 },
      });
      get.mockImplementation(async () => {
        await vi.advanceTimersByTimeAsync(250);
        return { data: positive };
      });

      for (const c of ['S1', 'S2', 'S3', 'S4']) {
        expect(await api.validateCodeAttempt(c, system, `${valueSet}/slow`, 'required'))
          .toMatchObject({ accepted: true, outcome: 'valid' });
      }
      expect(get).toHaveBeenCalledTimes(4);

      // Genuine HTTP 503 outage still trips the breaker after 3 failures
      get.mockReset();
      get.mockRejectedValue({ isAxiosError: true, response: { status: 503 } });
      for (const c of ['E1', 'E2', 'E3']) {
        expect(await api.validateCodeAttempt(c, system, `${valueSet}/outage`, 'required'))
          .toMatchObject({ accepted: false, outcome: 'unverified', reason: 'server-failure' });
      }
      expect(get).toHaveBeenCalledTimes(3);
      expect(await api.validateCodeAttempt('E4', system, `${valueSet}/outage`, 'required'))
        .toMatchObject({ accepted: false, outcome: 'unverified', reason: 'circuit-open' });
      expect(get).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });
});
