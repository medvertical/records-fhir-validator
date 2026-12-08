import { afterEach, describe, expect, it } from 'vitest';
import type { TerminologyHttpResponse as AxiosResponse } from '../../terminology-http-transport.js';
import { setTerminologyHttpTransport } from '../../terminology-http-transport.js';
import type { TerminologyResolutionConfig } from '../../valueset-types.js';
import { TxKnowledgeLookupClient } from '../tx-knowledge-lookup.js';

describe('TxKnowledgeLookupClient single-flight and broker throttling', () => {
  afterEach(() => {
    setTerminologyHttpTransport(null);
  });

  it('deduplicates concurrent identical lookups and bounds total in-flight HTTP calls via the broker', async () => {
    const client = new TxKnowledgeLookupClient();
    const config: TerminologyResolutionConfig = {
      strategy: 'server-first',
      serverUrl: 'https://tx.knowledge.test/r4',
      serverDelegation: { maxConcurrentRequests: 2 },
    };

    let httpCalls = 0;
    let inFlight = 0;
    let maxInFlight = 0;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });

    setTerminologyHttpTransport({
      async get<T = unknown>(url: string): Promise<AxiosResponse<T>> {
        httpCalls++;
        inFlight++;
        if (inFlight > maxInFlight) maxInFlight = inFlight;
        await gate;
        inFlight--;
        const code = new URL(url).searchParams.get('code') ?? '';
        const data = {
          resourceType: 'Parameters',
          parameter: [{ name: 'display', valueString: `Code ${code}` }],
        };
        return { data: data as T } as AxiosResponse<T>;
      },
      async post<T = unknown>(): Promise<AxiosResponse<T>> {
        throw new Error('unexpected POST');
      },
    });

    // 4 concurrent SNOMED lookups for the same code ("55822004") + 2 other distinct codes.
    const promises = [
      client.lookupSnomed('55822004', config, 'R4'),
      client.lookupSnomed('55822004', config, 'R4'),
      client.lookupSnomed('55822004', config, 'R4'),
      client.lookupSnomed('185086009', config, 'R4'),
      client.lookupSnomed('414545008', config, 'R4'),
    ];

    // Give microtasks a turn so broker queues up to maxConcurrentRequests (2)
    await Promise.resolve();
    await Promise.resolve();
    release();

    const results = await Promise.all(promises);
    expect(httpCalls).toBe(3); // 55822004 deduplicated to 1 HTTP call + 185086009 + 414545008
    expect(maxInFlight).toBeLessThanOrEqual(2);
    expect(results[0]?.display).toBe('Code 55822004');
    expect(results[1]?.display).toBe('Code 55822004');
    expect(results[3]?.display).toBe('Code 185086009');
  });
});
