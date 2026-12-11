import { afterEach, describe, expect, it, vi } from 'vitest';
import { createReferenceResourceFetcher } from './reference-resource-fetcher';
import { fetchReferenceWithinDeadline, ReferenceFetchTimeoutError } from './reference-fetch-deadline';

afterEach(() => vi.useRealTimers());

describe('session reference reads', () => {
  it('shares in-flight reads and reuses successful reads only within the session', async () => {
    const patient = { resourceType: 'Patient', id: 'synthetic' };
    const client = { getResource: vi.fn(async () => patient) };
    const firstSession = createReferenceResourceFetcher(client)!;
    expect(await Promise.all([firstSession('Patient/synthetic'), firstSession('Patient/synthetic')]))
      .toEqual([patient, patient]);
    expect(await firstSession('Patient/synthetic')).toBe(patient);
    expect(client.getResource).toHaveBeenCalledTimes(1);
    await createReferenceResourceFetcher(client)!('Patient/synthetic');
    expect(client.getResource).toHaveBeenCalledTimes(2);
  });

  it('keeps another consumer alive when one deadline expires', async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const getResource = vi.fn(async (_type, _id, options) => {
      signal = options.signal;
      await new Promise(resolve => setTimeout(resolve, 50));
      return { resourceType: 'Patient', id: 'synthetic' };
    });
    const fetcher = createReferenceResourceFetcher({ getResource })!;
    const start = Date.now();
    const impatient = fetchReferenceWithinDeadline(fetcher, 'Patient/synthetic', start, 10);
    const patient = fetchReferenceWithinDeadline(fetcher, 'Patient/synthetic', start, 100);
    const timeout = expect(impatient).rejects.toBeInstanceOf(ReferenceFetchTimeoutError);
    await vi.advanceTimersByTimeAsync(10);
    await timeout;
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(40);
    await expect(patient).resolves.toMatchObject({ resourceType: 'Patient' });
    expect(getResource).toHaveBeenCalledTimes(1);
  });

  it('aborts the source read when all consumers expire and permits a later retry', async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    const getResource = vi.fn((_type, _id, options) => new Promise((_resolve, reject) => {
      signals.push(options.signal);
      options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
    }));
    const fetcher = createReferenceResourceFetcher({ getResource })!;
    for (let attempt = 0; attempt < 2; attempt++) {
      const pending = fetchReferenceWithinDeadline(fetcher, 'Patient/synthetic', Date.now(), 10);
      const timeout = expect(pending).rejects.toBeInstanceOf(ReferenceFetchTimeoutError);
      await vi.advanceTimersByTimeAsync(10);
      await timeout;
      expect(signals[attempt].aborted).toBe(true);
    }
    expect(getResource).toHaveBeenCalledTimes(2);
  });

  it('never caches a late response from an aborted read', async () => {
    vi.useFakeTimers();
    const getResource = vi.fn(async () => {
      await new Promise(resolve => setTimeout(resolve, 30));
      return { resourceType: 'Patient', id: 'synthetic' };
    });
    const fetcher = createReferenceResourceFetcher({ getResource })!;
    const timedOut = fetchReferenceWithinDeadline(fetcher, 'Patient/synthetic', Date.now(), 10);
    const timeout = expect(timedOut).rejects.toBeInstanceOf(ReferenceFetchTimeoutError);
    await vi.advanceTimersByTimeAsync(30);
    await timeout;
    const retry = fetcher('Patient/synthetic');
    await vi.advanceTimersByTimeAsync(30);
    await retry;
    expect(getResource).toHaveBeenCalledTimes(2);
  });

  it('does not retain failed or missing reads as successful reference evidence', async () => {
    const getResource = vi.fn().mockRejectedValueOnce(new Error('temporary')).mockResolvedValueOnce(null)
      .mockResolvedValue({ resourceType: 'Patient', id: 'synthetic' });
    const fetcher = createReferenceResourceFetcher({ getResource })!;
    await expect(fetcher('Patient/synthetic')).rejects.toThrow('temporary');
    expect(await fetcher('Patient/synthetic')).toBeNull();
    expect(await fetcher('Patient/synthetic')).toMatchObject({ resourceType: 'Patient' });
    expect(getResource).toHaveBeenCalledTimes(3);
  });

  it('negatively caches terminal HTTP 404/410 responses within the session without caching transient 500s', async () => {
    const notFoundError = Object.assign(new Error('Not Found'), { response: { status: 404 } });
    const serverError = Object.assign(new Error('Server Error'), { response: { status: 500 } });
    const getResource = vi.fn()
      .mockRejectedValueOnce(notFoundError)
      .mockRejectedValueOnce(serverError)
      .mockResolvedValueOnce({ resourceType: 'Organization', id: 'recovered' });
    const fetcher = createReferenceResourceFetcher({ getResource })!;

    expect(await fetcher('Organization/missing')).toBeNull();
    expect(await fetcher('Organization/missing')).toBeNull();
    expect(getResource).toHaveBeenCalledTimes(1);

    await expect(fetcher('Organization/recovered')).rejects.toThrow('Server Error');
    expect(await fetcher('Organization/recovered')).toMatchObject({ id: 'recovered' });
    expect(getResource).toHaveBeenCalledTimes(3);
  });

  it('bounds retained payloads and reloads evicted references', async () => {
    const getResource = vi.fn(async (_type: string, id: string) => ({ resourceType: 'Patient', id }));
    const fetcher = createReferenceResourceFetcher({ getResource })!;
    for (let index = 0; index <= 5_000; index++) await fetcher(`Patient/synthetic-${index}`);
    await fetcher('Patient/synthetic-5000');
    expect(getResource).toHaveBeenCalledTimes(5_001);
    await fetcher('Patient/synthetic-0');
    expect(getResource).toHaveBeenCalledTimes(5_002);
  });

  it('does not start an already-expired read and cleans timers after synchronous failure', async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn(() => { throw new Error('sync failure'); });
    await expect(fetchReferenceWithinDeadline(fetcher, 'Patient/synthetic', Date.now() - 20, 10))
      .rejects.toBeInstanceOf(ReferenceFetchTimeoutError);
    expect(fetcher).not.toHaveBeenCalled();
    await expect(fetchReferenceWithinDeadline(fetcher, 'Patient/synthetic', Date.now(), 10))
      .rejects.toThrow('sync failure');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('refuses versioned _history references unless the client supports getResourceVersion', async () => {
    const getResource = vi.fn(async () => ({ resourceType: 'Patient', id: '123' }));
    const unversionedFetcher = createReferenceResourceFetcher({ getResource })!;
    expect(await unversionedFetcher('Patient/123/_history/1')).toBeNull();
    expect(getResource).not.toHaveBeenCalled();

    const getResourceVersion = vi.fn(async (_t: string, _id: string, version: string) => ({
      resourceType: 'Patient',
      id: '123',
      meta: { versionId: version },
    }));
    const versionedFetcher = createReferenceResourceFetcher({ getResource, getResourceVersion })!;
    expect(await versionedFetcher('Patient/123/_history/1')).toMatchObject({ meta: { versionId: '1' } });
    expect(await versionedFetcher('Patient/123/_history/1')).toMatchObject({ meta: { versionId: '1' } });
    expect(await versionedFetcher('Patient/123/_history/2')).toMatchObject({ meta: { versionId: '2' } });
    expect(getResourceVersion).toHaveBeenCalledTimes(2);
    expect(getResource).not.toHaveBeenCalled();
  });

  it('refuses external absolute and canonical URLs and normalizes same-server URLs to type/id', async () => {
    const patient = { resourceType: 'Patient', id: '123' };
    const getResource = vi.fn(async () => patient);

    const noBaseFetcher = createReferenceResourceFetcher({ getResource })!;
    expect(await noBaseFetcher('https://other-hospital.org/fhir/Patient/123')).toBeNull();
    expect(await noBaseFetcher('http://hl7.org/fhir/StructureDefinition/Patient|4.0.1')).toBeNull();
    expect(getResource).not.toHaveBeenCalled();

    const scopedFetcher = createReferenceResourceFetcher({
      getBaseUrl: () => 'https://my-hospital.org/baseR4/',
      getResource,
    })!;
    expect(await scopedFetcher('https://other-hospital.org/baseR4/Patient/123')).toBeNull();
    expect(await scopedFetcher('https://my-hospital.org/otherR4/Patient/123')).toBeNull();
    expect(await scopedFetcher('https://my-hospital.org/baseR4/Patient/123')).toBe(patient);
    expect(await scopedFetcher('Patient/123')).toBe(patient);
    expect(getResource).toHaveBeenCalledTimes(1);
  });

  it('evicts entries when the session byte budget is exceeded', async () => {
    const bigPayload = 'x'.repeat(2 * 1024 * 1024);
    const getResource = vi.fn(async (_type: string, id: string) => ({
      resourceType: 'DocumentReference',
      id,
      description: bigPayload,
    }));
    const fetcher = createReferenceResourceFetcher({ getResource })!;
    for (let i = 0; i < 18; i++) {
      await fetcher(`DocumentReference/doc-${i}`);
    }
    expect(getResource).toHaveBeenCalledTimes(18);
    // doc-0 should have been evicted once cumulative bytes exceeded 32 MiB
    await fetcher('DocumentReference/doc-0');
    expect(getResource).toHaveBeenCalledTimes(19);
  });
});
