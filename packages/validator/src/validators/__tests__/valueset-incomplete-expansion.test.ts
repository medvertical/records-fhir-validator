import { describe, expect, it, vi } from 'vitest';
import { hasIncompleteComposeOrExpansion } from '../valueset-incomplete-expansion.js';
import type { ValueSet } from '../valueset-types.js';

describe('hasIncompleteComposeOrExpansion', () => {
  it('flags stored expansions whose total exceeds locally assembled codes', async () => {
    const valueSet: ValueSet = {
      resourceType: 'ValueSet',
      url: 'https://example.test/vs/truncated',
      status: 'active',
      expansion: { total: 43, contains: [{ system: 'urn:oid:2.16.840.1.113883.6.238', code: '2135-2' }] },
    };

    const result = await hasIncompleteComposeOrExpansion({
      valueSet,
      fhirVersion: 'R4',
      loadValueSetResource: vi.fn(async () => null),
      countAssembledCodes: vi.fn(async () => 1),
    });

    expect(result).toBe(true);
  });

  it('flags unexpanded compose imports when an imported ValueSet is missing or incomplete', async () => {
    const parent: ValueSet = {
      resourceType: 'ValueSet',
      url: 'http://hl7.org/fhir/us/core/ValueSet/omb-ethnicity-category',
      version: '7.0.0',
      status: 'active',
      compose: {
        include: [
          { valueSet: ['http://cts.nlm.nih.gov/fhir/ValueSet/2.16.840.1.114222.4.11.837'] },
        ],
      },
    };

    const missingNested = await hasIncompleteComposeOrExpansion({
      valueSet: parent,
      fhirVersion: 'R4',
      loadValueSetResource: vi.fn(async () => null),
      countAssembledCodes: vi.fn(async () => 0),
    });
    expect(missingNested).toBe(true);

    const incompleteNestedVs: ValueSet = {
      resourceType: 'ValueSet',
      url: 'http://cts.nlm.nih.gov/fhir/ValueSet/2.16.840.1.114222.4.11.837',
      status: 'active',
      expansion: { total: 43, contains: [{ system: 'urn:oid:2.16.840.1.113883.6.238', code: '2135-2' }] },
    };
    const truncatedNested = await hasIncompleteComposeOrExpansion({
      valueSet: parent,
      fhirVersion: 'R4',
      loadValueSetResource: vi.fn(async () => incompleteNestedVs),
      countAssembledCodes: vi.fn(async vs => vs.expansion?.contains?.length ?? 0),
    });
    expect(truncatedNested).toBe(true);
  });

  it('returns false when imported ValueSets resolve completely and handle cycles safely', async () => {
    const leaf: ValueSet = {
      resourceType: 'ValueSet',
      url: 'https://example.test/vs/leaf',
      status: 'active',
      expansion: { total: 1, contains: [{ system: 'https://example.test/cs', code: 'ok' }] },
    };
    const root: ValueSet = {
      resourceType: 'ValueSet',
      url: 'https://example.test/vs/root',
      status: 'active',
      compose: {
        include: [{ valueSet: ['https://example.test/vs/leaf', 'https://example.test/vs/root'] }],
      },
    };

    const result = await hasIncompleteComposeOrExpansion({
      valueSet: root,
      fhirVersion: 'R4',
      loadValueSetResource: vi.fn(async ref => (ref.endsWith('/leaf') ? leaf : root)),
      countAssembledCodes: vi.fn(async vs => vs.expansion?.contains?.length ?? 0),
    });
    expect(result).toBe(false);
  });
});
