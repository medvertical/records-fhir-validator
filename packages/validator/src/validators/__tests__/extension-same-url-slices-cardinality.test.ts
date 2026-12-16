import { describe, expect, it } from 'vitest';
import type { StructureDefinition } from '../../core/structure-definition-types.js';
import { validateProfileScopedExtensionInstances } from '../extension-profile-scope-validation.js';
import { extractExtensionDefinitions } from '../extension-definition-extractor.js';
import type { ExtensionValidationContext } from '../extension-types.js';

const CODED_STRING_EXT = 'http://hl7.org/fhir/StructureDefinition/iso21090-codedString';

function buildContext(resource: unknown): ExtensionValidationContext {
  return {
    resource,
    fhirVersion: 'R4',
    profileUrl: 'https://example.test/StructureDefinition/CountryOrg',
    getValueAtPath: () => undefined,
  };
}

describe('same-URL sibling extension slice cardinality aggregation', () => {
  it('sums max cardinalities across unsliced sibling slices sharing one canonical extension URL', async () => {
    const profile: StructureDefinition = {
      resourceType: 'StructureDefinition',
      type: 'Organization',
      url: 'https://example.test/StructureDefinition/CountryOrg',
      snapshot: {
        element: [
          {
            id: 'Organization.address.country.extension:countryCode',
            path: 'Organization.address.country.extension',
            sliceName: 'countryCode',
            min: 1,
            max: '1',
            type: [{ code: 'Extension', profile: [CODED_STRING_EXT] }],
          },
          {
            id: 'Organization.address.country.extension:anlage8',
            path: 'Organization.address.country.extension',
            sliceName: 'anlage8',
            min: 0,
            max: '1',
            type: [{ code: 'Extension', profile: [CODED_STRING_EXT] }],
          },
        ],
      },
    };
    const definitionContext = extractExtensionDefinitions(profile);

    const validOrg = {
      resourceType: 'Organization',
      address: [{
        _country: {
          extension: [
            { url: CODED_STRING_EXT, valueCoding: { system: 'urn:iso:std:iso:3166', code: 'DE' } },
            { url: CODED_STRING_EXT, valueCoding: { system: 'http://fhir.de/CodeSystem/deuev/anlage-8-laenderkennzeichen', code: 'D' } },
          ],
        },
      }],
    };
    const validIssues = await validateProfileScopedExtensionInstances({
      resource: validOrg,
      definitionContext,
      context: buildContext(validOrg),
      validateInstance: async () => [],
    });
    expect(validIssues).toEqual([]);

    const overflowOrg = {
      resourceType: 'Organization',
      address: [{
        _country: {
          extension: [
            { url: CODED_STRING_EXT, valueCoding: { code: 'DE' } },
            { url: CODED_STRING_EXT, valueCoding: { code: 'D' } },
            { url: CODED_STRING_EXT, valueCoding: { code: 'FR' } },
          ],
        },
      }],
    };
    const overflowIssues = await validateProfileScopedExtensionInstances({
      resource: overflowOrg,
      definitionContext,
      context: buildContext(overflowOrg),
      validateInstance: async () => [],
    });
    expect(overflowIssues).toContainEqual(expect.objectContaining({
      code: 'profile-extension-max-cardinality',
      path: 'Organization.address.country.extension',
    }));
  });

  it('sums max cardinalities across sliced-parent sibling slices sharing one canonical extension URL', async () => {
    const profile: StructureDefinition = {
      resourceType: 'StructureDefinition',
      type: 'Patient',
      url: 'https://example.test/StructureDefinition/CountryPatient',
      snapshot: {
        element: [
          {
            id: 'Patient.address:StrassenAdresse',
            path: 'Patient.address',
            sliceName: 'StrassenAdresse',
            min: 1,
            max: '1',
          },
          {
            id: 'Patient.address:StrassenAdresse.type',
            path: 'Patient.address.type',
            fixedCode: 'both',
          },
          {
            id: 'Patient.address:StrassenAdresse.country.extension:countryCode',
            path: 'Patient.address.country.extension',
            sliceName: 'countryCode',
            min: 1,
            max: '1',
            type: [{ code: 'Extension', profile: [CODED_STRING_EXT] }],
          },
          {
            id: 'Patient.address:StrassenAdresse.country.extension:anlage8',
            path: 'Patient.address.country.extension',
            sliceName: 'anlage8',
            min: 0,
            max: '1',
            type: [{ code: 'Extension', profile: [CODED_STRING_EXT] }],
          },
        ],
      },
    };
    const definitionContext = extractExtensionDefinitions(profile);

    const validPatient = {
      resourceType: 'Patient',
      address: [{
        type: 'both',
        _country: {
          extension: [
            { url: CODED_STRING_EXT, valueCoding: { system: 'urn:iso:std:iso:3166', code: 'DE' } },
            { url: CODED_STRING_EXT, valueCoding: { system: 'http://fhir.de/CodeSystem/deuev/anlage-8-laenderkennzeichen', code: 'D' } },
          ],
        },
      }],
    };
    const issues = await validateProfileScopedExtensionInstances({
      resource: validPatient,
      definitionContext,
      context: buildContext(validPatient),
      validateInstance: async () => [],
    });
    expect(issues).toEqual([]);
  });
});
