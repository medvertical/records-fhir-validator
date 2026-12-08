import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TerminologyApiClient } from '../terminology-api-client.js';
import { setTerminologyHttpTransport, type TerminologyHttpTransport } from '../terminology-http-transport.js';

const get = vi.fn();

describe('HTTP 200 unresolvable ValueSet caching', () => {
  beforeEach(() => {
    get.mockReset();
    setTerminologyHttpTransport({ get, post: vi.fn() } as unknown as TerminologyHttpTransport);
  });
  afterEach(() => {
    setTerminologyHttpTransport(undefined);
  });

  it('caches value-set-not-found from HTTP 200 Outcomes and skips repeat lookups across codes', async () => {
    const api = new TerminologyApiClient({
      strategy: 'server-first',
      serverUrl: 'https://synthetic.example/fhir',
    });
    const unresolvableParameters = {
      resourceType: 'Parameters',
      parameter: [
        { name: 'result', valueBoolean: false },
        {
          name: 'message',
          valueString: "Unable to resolve value set 'http://hl7.org/fhir/uv/ips/ValueSet/problems-uv-ips'",
        },
        {
          name: 'issues',
          resource: {
            resourceType: 'OperationOutcome',
            issue: [
              {
                severity: 'error',
                code: 'not-found',
                details: {
                  text: "A definition for ValueSet 'http://hl7.org/fhir/uv/ips/ValueSet/problems-uv-ips' could not be found.",
                },
              },
            ],
          },
        },
      ],
    };

    get.mockResolvedValue({ data: unresolvableParameters });
    const valueSet = 'http://hl7.org/fhir/uv/ips/ValueSet/problems-uv-ips';
    const system = 'http://snomed.info/sct';

    const first = await api.validateCodeAttempt('55822004', system, valueSet, 'required');
    expect(first).toMatchObject({ outcome: 'unverified', reason: 'value-set-not-found' });
    expect(api.isValueSetNotResolvable(valueSet, undefined, system)).toBe(true);

    // Second lookup for a different code against the same (server, ValueSet, system)
    // must hit the cached valueSetNotResolvable entry with 0 extra HTTP calls.
    const second = await api.validateCodeAttempt('185086009', system, valueSet, 'required');
    expect(second).toMatchObject({ accepted: true, outcome: 'unverified', reason: 'value-set-not-found' });
    expect(get).toHaveBeenCalledTimes(1);
  });
});
