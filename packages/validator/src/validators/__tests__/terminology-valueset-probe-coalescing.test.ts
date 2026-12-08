import { afterEach, describe, expect, it } from 'vitest';
import type { TerminologyHttpResponse as AxiosResponse } from '../terminology-http-transport.js';
import { TerminologyApiClient } from '../terminology-api-client.js';
import { setTerminologyHttpTransport } from '../terminology-http-transport.js';
import type { ValueSetPackageLoader } from '../valueset-package-loader.js';
import { validateCodeViaTerminologyServerResult } from '../valueset-terminology-server-validation.js';

const stubPackageLoader = {
  loadValueSetResource: async () => null,
} as unknown as ValueSetPackageLoader;

describe('Terminology ValueSet probe coalescing', () => {
  afterEach(() => {
    setTerminologyHttpTransport(null);
  });

  it('coalesces concurrent codes behind a single probe when the ValueSet is unresolvable (HTTP 200)', async () => {
    const apiClient = new TerminologyApiClient({
      strategy: 'server-first',
      serverUrl: 'https://probe-coalesce.example/fhir',
      serverDelegation: { maxConcurrentRequests: 8 },
    });
    const valueSetUrl = 'http://example.org/ValueSet/unresolvable-ips';
    const system = 'http://snomed.info/sct';
    let calls = 0;

    setTerminologyHttpTransport({
      async get<T = unknown>(): Promise<AxiosResponse<T>> {
        calls++;
        await new Promise(resolve => setTimeout(resolve, 10));
        return {
          data: {
            resourceType: 'Parameters',
            parameter: [
              { name: 'result', valueBoolean: false },
              { name: 'message', valueString: `Unable to resolve value set '${valueSetUrl}'` },
            ],
          } as T,
        } as AxiosResponse<T>;
      },
      async post<T = unknown>(): Promise<AxiosResponse<T>> {
        throw new Error('unexpected POST');
      },
    });

    const attempts: Array<{ url: string; reason: string }> = [];
    const results = await Promise.all(
      ['1001', '1002', '1003', '1004', '1005'].map(code =>
        validateCodeViaTerminologyServerResult({
          apiClient,
          packageLoader: stubPackageLoader,
          hasTerminologyServer: () => true,
          code,
          system,
          valueSetUrl,
          bindingStrength: 'required',
          override: { url: 'https://probe-coalesce.example/fhir' },
          attempts,
        }),
      ),
    );

    expect(calls).toBe(1);
    expect(results.every(r => r.outcome === 'unverified')).toBe(true);
    expect(attempts).toHaveLength(5);
    expect(attempts.every(a => a.reason === 'value-set-not-found')).toBe(true);
  });

  it('runs remaining concurrent codes in parallel once the ValueSet probe confirms server support', async () => {
    const apiClient = new TerminologyApiClient({
      strategy: 'server-first',
      serverUrl: 'https://probe-coalesce-ok.example/fhir',
      serverDelegation: { maxConcurrentRequests: 8 },
    });
    const valueSetUrl = 'http://example.org/ValueSet/supported-vs';
    const system = 'http://loinc.org';
    let calls = 0;
    let inFlight = 0;
    let maxInFlight = 0;

    setTerminologyHttpTransport({
      async get<T = unknown>(): Promise<AxiosResponse<T>> {
        calls++;
        inFlight++;
        if (inFlight > maxInFlight) maxInFlight = inFlight;
        await new Promise(resolve => setTimeout(resolve, 15));
        inFlight--;
        return {
          data: {
            resourceType: 'Parameters',
            parameter: [{ name: 'result', valueBoolean: true }],
          } as T,
        } as AxiosResponse<T>;
      },
      async post<T = unknown>(): Promise<AxiosResponse<T>> {
        throw new Error('unexpected POST');
      },
    });

    const results = await Promise.all(
      ['2001', '2002', '2003', '2004', '2005'].map(code =>
        validateCodeViaTerminologyServerResult({
          apiClient,
          packageLoader: stubPackageLoader,
          hasTerminologyServer: () => true,
          code,
          system,
          valueSetUrl,
          bindingStrength: 'required',
          override: { url: 'https://probe-coalesce-ok.example/fhir' },
        }),
      ),
    );

    expect(calls).toBe(5);
    expect(maxInFlight).toBe(4); // 1 probe first, then remaining 4 concurrently
    expect(results.every(r => r.outcome === 'valid' && r.accepted === true)).toBe(true);
  });
});
