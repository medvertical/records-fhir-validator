import { describe, expect, it } from 'vitest';
import { collectCodesFromValueSet } from '../valueset-package-expansion.js';

describe('valueset ISO 3166-1 compose expansion', () => {
  it('expands compose.include for urn:iso:std:iso:3166 alongside local extension CodeSystems', async () => {
    const codes = await collectCodesFromValueSet(
      {
        resourceType: 'ValueSet',
        url: 'https://gematik.de/fhir/vsdm2/ValueSet/VSDMISO3166VS',
        compose: {
          include: [
            { system: 'urn:iso:std:iso:3166' },
            { system: 'https://gematik.de/fhir/vsdm2/CodeSystem/VSDMISO3166ErgaenzungCS' },
          ],
        },
      },
      {
        loadValueSetResource: async () => null,
        loadCodeSystem: async (systemUrl) => systemUrl.endsWith('VSDMISO3166ErgaenzungCS')
          ? {
            resourceType: 'CodeSystem',
            url: systemUrl,
            content: 'complete',
            concept: [{ code: 'XK' }, { code: 'CP' }],
          }
          : null,
      },
      new Set(),
      0,
      '4',
    );

    expect(codes).toContain('urn:iso:std:iso:3166|DE');
    expect(codes).toContain('urn:iso:std:iso:3166|DEU');
    expect(codes).toContain('https://gematik.de/fhir/vsdm2/CodeSystem/VSDMISO3166ErgaenzungCS|XK');
  });
});
