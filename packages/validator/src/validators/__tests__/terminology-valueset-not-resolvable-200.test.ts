import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TerminologyApiClient } from '../terminology-api-client.js';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('axios', async importOriginal => {
  const actual = await importOriginal<typeof import('axios')>();
  return { ...actual, default: { ...actual.default, get } };
});

describe('HTTP 200 unresolvable ValueSet caching', () => {
  beforeEach(() => {
    get.mockReset();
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
