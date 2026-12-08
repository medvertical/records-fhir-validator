import { afterEach, describe, expect, it, vi } from 'vitest';

describe('TerminologyApiClient ValueSet expansion', () => {
  afterEach(() => {
    vi.doUnmock('../terminology-http-transport');
    vi.resetModules();
  });

  it('collects codes recursively from hierarchical server expansions', async () => {
    vi.doMock('../terminology-http-transport', async () => {
      const actual = await vi.importActual<typeof import('../terminology-http-transport')>('../terminology-http-transport');
      const transport = { ...actual.getTerminologyHttpTransport(),
          get: vi.fn().mockResolvedValue({
            data: {
              resourceType: 'ValueSet',
              expansion: {
                contains: [{
                  system: 'http://hl7.org/fhir/item-type',
                  code: 'question',
                  contains: [{
                    system: 'http://hl7.org/fhir/item-type',
                    code: 'decimal',
                  }],
                }],
              },
            },
          }),
         };
      return { ...actual, getTerminologyHttpTransport: () => transport };
    });

    const { TerminologyApiClient } = await import('../terminology-api-client');
    const client = new TerminologyApiClient({
      serverUrl: 'https://tx.example.com/r4',
      strategy: 'server-first',
    });

    const expansion = await client.expandValueSet('http://hl7.org/fhir/ValueSet/item-type');

    expect(expansion).toEqual(new Set([
      'question',
      'http://hl7.org/fhir/item-type|question',
      'decimal',
      'http://hl7.org/fhir/item-type|decimal',
    ]));
  });
});
