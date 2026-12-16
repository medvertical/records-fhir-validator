import { afterEach, describe, expect, it } from 'vitest';
import { recordsValidator } from '../../validator-singleton.js';
import {
  filterExpansionAuthorizedDisplayIssues,
  matchesValueSetExpansionDisplay,
  resolveContainedValueSet,
  validateContainedValueSetMembership,
} from '../valueset-contained-resolver.js';

const CONT_PROFILE_URL = 'http://example.test/StructureDefinition/patient-translated-codes-unit';
const V2_0131 = 'http://terminology.hl7.org/CodeSystem/v2-0131';

const containedVs = {
  resourceType: 'ValueSet' as const,
  id: 'relationships',
  url: 'http://example.test/ValueSet/contained-relationships',
  status: 'draft',
  expansion: {
    contains: [
      {
        system: V2_0131,
        code: 'C',
        display: 'alt-display',
      },
      {
        system: V2_0131,
        code: 'N',
        designation: [{ value: 'alt-designation' }],
      },
    ],
  },
};

const sdWithContained = {
  resourceType: 'StructureDefinition',
  id: 'patient-translated-codes-unit',
  url: CONT_PROFILE_URL,
  name: 'PatientTranslatedCodesUnit',
  status: 'draft',
  fhirVersion: '4.0.1',
  kind: 'resource',
  abstract: false,
  type: 'Patient',
  baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Patient',
  derivation: 'constraint',
  contained: [containedVs],
  differential: {
    element: [
      {
        id: 'Patient.contact.relationship',
        path: 'Patient.contact.relationship',
        binding: {
          strength: 'required',
          valueSet: '#relationships',
        },
      },
    ],
  },
};

describe('valueset-contained-resolver (Fix #50)', () => {
  const registeredProfiles: string[] = [];

  afterEach(async () => {
    const sdLoader = await recordsValidator.getSdLoader('R4');
    for (const url of registeredProfiles.splice(0)) {
      sdLoader?.evictProfile?.(url, 'R4');
    }
  });

  it('resolves #id contained ValueSets and authorizes expansion display and designation labels', () => {
    const resolved = resolveContainedValueSet(sdWithContained as never, '#relationships');
    expect(resolved?.id).toBe('relationships');
    expect(validateContainedValueSetMembership(resolved!, { system: V2_0131, code: 'C' })).toBe('valid');
    expect(validateContainedValueSetMembership(resolved!, { system: V2_0131, code: 'UNKNOWN' })).toBe('invalid');
    expect(matchesValueSetExpansionDisplay(resolved!, { system: V2_0131, code: 'C', display: 'alt-display' })).toBe(true);
    expect(matchesValueSetExpansionDisplay(resolved!, { system: V2_0131, code: 'N', display: 'alt-designation' })).toBe(true);
    expect(matchesValueSetExpansionDisplay(resolved!, { system: V2_0131, code: 'C', display: 'wrong-display' })).toBe(false);

    const remaining = filterExpansionAuthorizedDisplayIssues(
      [
        {
          id: '1',
          aspect: 'terminology',
          severity: 'error',
          code: 'terminology-display-mismatch',
          message: 'Wrong display',
          path: 'Patient.contact[0].relationship[0].coding[0].display',
          timestamp: new Date(),
          details: { system: V2_0131, code: 'C', display: 'alt-display' },
        },
        {
          id: '2',
          aspect: 'terminology',
          severity: 'error',
          code: 'terminology-display-mismatch',
          message: 'Wrong display',
          path: 'Patient.contact[0].relationship[0].coding[0].display',
          timestamp: new Date(),
          details: { system: V2_0131, code: 'C', display: 'completely-wrong' },
        },
      ],
      resolved,
    );
    expect(remaining).toHaveLength(1);
    expect(remaining[0].details?.display).toBe('completely-wrong');
  });

  it('validates a resource against a profile with a #id contained ValueSet without false display/binding errors', async () => {
    const sdLoader = await recordsValidator.getSdLoader('R4');
    sdLoader?.registerExternalProfile?.(sdWithContained as never, 'R4');
    registeredProfiles.push(CONT_PROFILE_URL);

    const validIssues = await recordsValidator.validateRequest({
      resource: {
        resourceType: 'Patient',
        id: 'ptc-ok',
        contact: [
          {
            relationship: [
              { coding: [{ system: V2_0131, code: 'C', display: 'alt-display' }] },
              { coding: [{ system: V2_0131, code: 'N', display: 'alt-designation' }] },
            ],
            name: { text: 'Someone' },
          },
        ],
      },
      profileUrl: CONT_PROFILE_URL,
      fhirVersion: 'R4',
    });

    expect(validIssues.filter(i => i.severity === 'error' || i.severity === 'warning')).toEqual([]);

    const invalidIssues = await recordsValidator.validateRequest({
      resource: {
        resourceType: 'Patient',
        id: 'ptc-bad',
        contact: [
          {
            relationship: [
              { coding: [{ system: V2_0131, code: 'NOT_IN_VS', display: 'alt-display' }] },
            ],
            name: { text: 'Someone' },
          },
        ],
      },
      profileUrl: CONT_PROFILE_URL,
      fhirVersion: 'R4',
    });
    expect(invalidIssues.some(i => i.severity === 'error' && i.code === 'terminology-binding-required')).toBe(true);
  });
});
