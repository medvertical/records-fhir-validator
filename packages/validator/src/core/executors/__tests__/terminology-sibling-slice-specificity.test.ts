import { describe, expect, it } from 'vitest';
import type { ElementDefinition, StructureDefinition } from '../../structure-definition-types.js';
import { selectSliceScopedValues } from '../terminology-binding-selection.js';
import { TerminologySlicePlanCache } from '../terminology-slice-plan-cache.js';

const CODED_STRING_EXT = 'http://hl7.org/fhir/StructureDefinition/iso21090-codedString';
const ANLAGE8_SYSTEM = 'http://fhir.de/CodeSystem/deuev/anlage-8-laenderkennzeichen';

function buildVsdmCountrySliceProfile(): {
  structureDef: StructureDefinition;
  countryCodeValue: ElementDefinition;
  anlage8Value: ElementDefinition;
} {
  const countryCodeValue: ElementDefinition = {
    id: 'Patient.address:StrassenAdresse.country.extension:countryCode.value[x]',
    path: 'Patient.address.country.extension.value[x]',
    binding: { strength: 'required', valueSet: 'https://gematik.de/fhir/vsdm2/ValueSet/VSDMISO3166VS' },
  };
  const anlage8Value: ElementDefinition = {
    id: 'Patient.address:StrassenAdresse.country.extension:anlage8.value[x]',
    path: 'Patient.address.country.extension.value[x]',
    binding: { strength: 'required', valueSet: 'https://fhir.kbv.de/ValueSet/KBV_VS_Base_Deuev_Anlage_8' },
  };
  const structureDef = {
    resourceType: 'StructureDefinition',
    type: 'Patient',
    url: 'https://gematik.de/fhir/vsdm2/StructureDefinition/VSDMPatient',
    snapshot: {
      element: [
        {
          id: 'Patient.address:StrassenAdresse',
          path: 'Patient.address',
          sliceName: 'StrassenAdresse',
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
        },
        {
          id: 'Patient.address:StrassenAdresse.country.extension:countryCode.url',
          path: 'Patient.address.country.extension.url',
          fixedUri: CODED_STRING_EXT,
        },
        countryCodeValue,
        {
          id: 'Patient.address:StrassenAdresse.country.extension:anlage8',
          path: 'Patient.address.country.extension',
          sliceName: 'anlage8',
          min: 0,
        },
        {
          id: 'Patient.address:StrassenAdresse.country.extension:anlage8.url',
          path: 'Patient.address.country.extension.url',
          fixedUri: CODED_STRING_EXT,
        },
        anlage8Value,
        {
          id: 'Patient.address:StrassenAdresse.country.extension:anlage8.value[x].system',
          path: 'Patient.address.country.extension.value[x].system',
          fixedUri: ANLAGE8_SYSTEM,
        },
      ],
    },
  } as StructureDefinition;
  return { structureDef, countryCodeValue, anlage8Value };
}

describe('terminology sibling slice specificity', () => {
  it('excludes extension instances matching a more-specific sibling slice sharing the same URL', () => {
    const { structureDef, countryCodeValue, anlage8Value } = buildVsdmCountrySliceProfile();
    const planCache = new TerminologySlicePlanCache();
    const isoExtension = { url: CODED_STRING_EXT, valueCoding: { system: 'urn:iso:std:iso:3166', code: 'DE' } };
    const anlage8Extension = { url: CODED_STRING_EXT, valueCoding: { system: ANLAGE8_SYSTEM, code: 'D' } };
    const patient = {
      resourceType: 'Patient',
      address: [{
        type: 'both',
        _country: { extension: [isoExtension, anlage8Extension] },
      }],
    };
    const getValueAtPath = (_res: unknown, _path: string) => undefined;

    const isoSelected = selectSliceScopedValues(patient, countryCodeValue, structureDef, getValueAtPath, planCache);
    expect(isoSelected?.values).toEqual([{ system: 'urn:iso:std:iso:3166', code: 'DE' }]);

    const anlage8Selected = selectSliceScopedValues(patient, anlage8Value, structureDef, getValueAtPath, planCache);
    expect(anlage8Selected?.values).toEqual([{ system: ANLAGE8_SYSTEM, code: 'D' }]);
  });
});
