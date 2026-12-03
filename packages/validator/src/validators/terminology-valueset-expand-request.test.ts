import { afterEach, describe, expect, it, vi } from 'vitest';
import { setTerminologyHttpTransport, type TerminologyHttpTransport } from './terminology-http-transport.js';
import { TerminologyRequestConfigBuilder } from './terminology-api-request-config.js';
import { TerminologyCircuitBreakerRegistry } from './terminology-circuit-breakers.js';
import { TerminologyRequestBroker } from './terminology-request-broker.js';
import { expandValueSetViaTerminologyServerWithProvenance } from './terminology-valueset-expand-request.js';
import { ValueSetCache } from './valueset-cache.js';
import type { TerminologyResolutionConfig } from './valueset-types.js';

afterEach(() => {
  setTerminologyHttpTransport(undefined);
  vi.restoreAllMocks();
});

function createExpandRequest(valueSetUrl: string, cache: ValueSetCache) {
  return {
    broker: new TerminologyRequestBroker(),
    circuitBreakers: new TerminologyCircuitBreakerRegistry(),
    cache,
    config: {
      strategy: 'server-first',
      serverUrl: 'https://tx.example.test/fhir',
      serverDelegation: { cacheResults: true, maxConcurrentRequests: 4 },
    } as TerminologyResolutionConfig,
    requestConfigBuilder: new TerminologyRequestConfigBuilder(() => undefined),
    valueSetUrl,
  };
}

describe('expandValueSetViaTerminologyServerWithProvenance', () => {
  it('coalesces concurrent $expand requests for the same server scope and ValueSet URL', async () => {
    let resolveGet!: (value: unknown) => void;
    const get = vi.fn().mockImplementation(
      () => new Promise(resolve => { resolveGet = resolve; }),
    );
    setTerminologyHttpTransport({ get, post: vi.fn() } as unknown as TerminologyHttpTransport);

    const cache = new ValueSetCache();
    const request = createExpandRequest('http://example.test/ValueSet/shared', cache);
    const pending = Promise.all([
      expandValueSetViaTerminologyServerWithProvenance(request),
      expandValueSetViaTerminologyServerWithProvenance(request),
      expandValueSetViaTerminologyServerWithProvenance(request),
    ]);

    await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    resolveGet({
      status: 200,
      data: {
        resourceType: 'ValueSet',
        version: '1.0.0',
        expansion: {
          contains: [{ system: 'http://example.test/cs', code: 'abc' }],
        },
      },
    });

    const results = await pending;
    expect(get).toHaveBeenCalledTimes(1);
    expect(results).toHaveLength(3);
    for (const entry of results) {
      expect(entry?.codes.has('http://example.test/cs|abc')).toBe(true);
    }
  });

  it('negative-caches non-transient 404 failures without caching transient 503 failures', async () => {
    const get = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('Not Found'), { isAxiosError: true, response: { status: 404 } }))
      .mockRejectedValueOnce(Object.assign(new Error('Service Unavailable'), { isAxiosError: true, response: { status: 503 } }))
      .mockResolvedValueOnce({
        status: 200,
        data: {
          resourceType: 'ValueSet',
          expansion: { contains: [{ system: 'http://example.test/cs', code: 'recovered' }] },
        },
      });
    setTerminologyHttpTransport({ get, post: vi.fn() } as unknown as TerminologyHttpTransport);

    const cache = new ValueSetCache();
    const missingReq = createExpandRequest('http://example.test/ValueSet/missing', cache);
    await expect(expandValueSetViaTerminologyServerWithProvenance(missingReq)).resolves.toBeNull();
    await expect(expandValueSetViaTerminologyServerWithProvenance(missingReq)).resolves.toBeNull();
    expect(get).toHaveBeenCalledTimes(1);

    const transientReq = createExpandRequest('http://example.test/ValueSet/transient', cache);
    await expect(expandValueSetViaTerminologyServerWithProvenance(transientReq)).resolves.toBeNull();
    const recovered = await expandValueSetViaTerminologyServerWithProvenance(transientReq);
    expect(recovered?.codes.has('http://example.test/cs|recovered')).toBe(true);
    expect(get).toHaveBeenCalledTimes(3);
  });
});
