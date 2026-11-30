import { describe, expect, it, vi } from 'vitest';

import type {
  ElementDefinition,
  StructureDefinition,
} from '../../core/structure-definition-types';
import { ProfileSlicingValidation } from '../../core/executors/profile-slicing-validation';
import { getValueAtPath } from '../../core/validation-utils';
import { extractSlicingInfo } from '../slice-info-extractor';
import { buildUndiscriminatedSliceIssues } from '../slicing-undiscriminated-slices';
import { SlicingValidator } from '../slicing-validator';

const PROFILE_URL = 'https://example.test/StructureDefinition/Consent';
const CATEGORY_VALUE_SET = 'http://hl7.org/fhir/ValueSet/consent-category';
const LOINC_PRIVACY_POLICY = 'http://loinc.org|57016-8';

function consentProfile(categorySlices: unknown[]): StructureDefinition {
  return {
    resourceType: 'StructureDefinition',
    id: 'consent',
    url: PROFILE_URL,
    name: 'Consent',
    status: 'active',
    kind: 'resource',
    abstract: false,
    type: 'Consent',
    snapshot: {
      element: [
        {
          id: 'Consent.category',
          path: 'Consent.category',
          slicing: { discriminator: [{ type: 'pattern', path: '$this' }], rules: 'open' },
        },
        ...categorySlices,
      ] as ElementDefinition[],
    },
  };
}

const loader = { loadValueSet: vi.fn().mockResolvedValue([LOINC_PRIVACY_POLICY]) };

describe('slices without a discriminating value', () => {
  it('does not let an extensible binding claim elements, as the reference validator does not', async () => {
    const result = await extractSlicingInfo('Consent.category', consentProfile([
      {
        id: 'Consent.category:consentCategory',
        path: 'Consent.category',
        sliceName: 'consentCategory',
        min: 1,
        binding: { strength: 'extensible', valueSet: CATEGORY_VALUE_SET },
      },
      {
        id: 'Consent.category:loinc',
        path: 'Consent.category',
        sliceName: 'loinc',
        min: 1,
        patternCodeableConcept: { coding: [{ system: 'http://loinc.org', code: '57016-8' }] },
      },
    ]), null, loader);

    const [consentCategory, loinc] = result?.slices ?? [];
    expect(consentCategory.bindingCodes).toBeUndefined();
    expect(consentCategory.undiscriminated).toBe(true);
    expect(loinc.undiscriminated).toBeUndefined();
  });

  it('keeps a required binding as the discriminator of a slice without a pattern', async () => {
    const result = await extractSlicingInfo('Consent.category', consentProfile([{
      id: 'Consent.category:resultType',
      path: 'Consent.category',
      sliceName: 'resultType',
      binding: { strength: 'required', valueSet: CATEGORY_VALUE_SET },
    }]), null, loader);

    expect(result?.slices[0].bindingCodes).toEqual(new Set([LOINC_PRIVACY_POLICY]));
    expect(result?.slices[0].undiscriminated).toBeUndefined();
  });

  it('reports each element it cannot slice, once per undiscriminated slice', async () => {
    const result = await extractSlicingInfo('Consent.category', consentProfile([
      {
        id: 'Consent.category:consentCategory',
        path: 'Consent.category',
        sliceName: 'consentCategory',
        binding: { strength: 'extensible', valueSet: CATEGORY_VALUE_SET },
      },
      {
        // The pattern sits on the child Coding only, which a `$this`
        // discriminator does not look at.
        id: 'Consent.category:sct',
        path: 'Consent.category',
        sliceName: 'sct',
      },
      {
        id: 'Consent.category:sct.coding',
        path: 'Consent.category.coding',
        patternCoding: { system: 'http://snomed.info/sct', code: '248326004' },
      },
    ]), null, loader);

    const issues = buildUndiscriminatedSliceIssues(
      [{ text: 'first' }, { text: 'second' }],
      result?.slices ?? [],
      'Consent.category',
      PROFILE_URL,
    );

    expect(issues.map(issue => [issue.path, issue.severity, issue.details?.sliceName])).toEqual([
      ['Consent.category[0]', 'error', 'consentCategory'],
      ['Consent.category[0]', 'error', 'sct'],
      ['Consent.category[1]', 'error', 'consentCategory'],
      ['Consent.category[1]', 'error', 'sct'],
    ]);
    expect(issues[0].message).toContain('Slicing cannot be evaluated');
    expect(issues).toEqual(expect.arrayContaining([expect.objectContaining({
      severity: 'error',
      details: expect.objectContaining({ validationComplete: false, validationStatus: 'incomplete' }),
    })]));
  });

  it.each(['fixedUri', 'patternUri', 'required-binding', 'unresolved-profile', 'missing-child', 'unconstrained-child'])(
    'distinguishes child discriminator evidence: %s', async kind => {
      const profile = consentProfile([{
        id: 'Consent.category:system', path: 'Consent.category', sliceName: 'system',
        ...(kind === 'unresolved-profile' ? { type: [{ code: 'Coding', profile: ['https://example.test/missing'] }] } : {}),
      }, ...(kind === 'missing-child' ? [] : [{
        id: 'Consent.category:system.system', path: 'Consent.category.system',
        ...(kind === 'fixedUri' || kind === 'patternUri' ? { [kind]: 'http://loinc.org' } : {}),
        ...(kind === 'required-binding' ? { binding: { strength: 'required', valueSet: CATEGORY_VALUE_SET } } : {}),
      }])]);
      profile.snapshot!.element![0].slicing!.discriminator = [{ type: 'value', path: 'system' }];
      const result = await extractSlicingInfo('Consent.category', profile, null, null);
      expect(Boolean(result?.slices[0].undiscriminated)).toBe(kind === 'unconstrained-child');
    },
  );

  it('recognizes unsliced descendant constraints under a child discriminator path (MMR & GCS)', async () => {
    const mmrProfile: StructureDefinition = {
      resourceType: 'StructureDefinition',
      id: 'mmr',
      url: 'https://example.test/StructureDefinition/mii-pr-mtb-immunohistochemistry-mmr',
      name: 'MMR',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'Observation',
      snapshot: {
        element: [
          {
            id: 'Observation.component',
            path: 'Observation.component',
            slicing: { discriminator: [{ type: 'value', path: 'code' }], rules: 'open' },
          },
          {
            id: 'Observation.component:mmr-msh6',
            path: 'Observation.component',
            sliceName: 'mmr-msh6',
            min: 0,
            max: '1',
          },
          {
            id: 'Observation.component:mmr-msh6.code',
            path: 'Observation.component.code',
          },
          {
            id: 'Observation.component:mmr-msh6.code.coding',
            path: 'Observation.component.code.coding',
            patternCoding: { system: 'http://loinc.org', code: '81693-4' },
          },
        ] as ElementDefinition[],
      },
    };
    const mmrInfo = await extractSlicingInfo('Observation.component', mmrProfile, null, null);
    expect(mmrInfo?.slices[0].undiscriminated).toBeUndefined();

    const validator = new SlicingValidator({ valueSetLoader: null });
    const mmrValidIssues = await validator.validateSlicing(
      [{ code: { coding: [{ system: 'http://loinc.org', code: '81693-4' }] } }],
      'Observation.component',
      mmrProfile,
    );
    expect(mmrValidIssues).toEqual([]);

    const mmrWrongIssues = await validator.validateSlicing(
      [{ code: { coding: [{ system: 'http://loinc.org', code: '99999-9' }] } }],
      'Observation.component',
      mmrProfile,
    );
    expect(mmrWrongIssues.some(i => i.code === 'profile-slice-validation-error')).toBe(false);
    expect(mmrWrongIssues.some(i => i.code === 'profile-slice-open-unmatched')).toBe(true);

    const gcsProfile: StructureDefinition = {
      resourceType: 'StructureDefinition',
      id: 'gcs',
      url: 'https://example.test/StructureDefinition/mii-pr-icu-score-gcs',
      name: 'GCS',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'Observation',
      snapshot: {
        element: [
          {
            id: 'Observation.component',
            path: 'Observation.component',
            slicing: { discriminator: [{ type: 'pattern', path: 'code' }], rules: 'open' },
          },
          {
            id: 'Observation.component:GCSeyes',
            path: 'Observation.component',
            sliceName: 'GCSeyes',
            min: 0,
            max: '1',
          },
          {
            id: 'Observation.component:GCSeyes.code',
            path: 'Observation.component.code',
          },
          {
            id: 'Observation.component:GCSeyes.code.coding',
            path: 'Observation.component.code.coding',
          },
          {
            id: 'Observation.component:GCSeyes.code.coding.system',
            path: 'Observation.component.code.coding.system',
            patternUri: 'http://loinc.org',
          },
          {
            id: 'Observation.component:GCSeyes.code.coding.code',
            path: 'Observation.component.code.coding.code',
            patternCode: '9267-6',
          },
        ] as ElementDefinition[],
      },
    };
    const gcsInfo = await extractSlicingInfo('Observation.component', gcsProfile, null, null);
    expect(gcsInfo?.slices[0].undiscriminated).toBeUndefined();

    const gcsValidIssues = await validator.validateSlicing(
      [{ code: { coding: [{ system: 'http://loinc.org', code: '9267-6' }] } }],
      'Observation.component',
      gcsProfile,
    );
    expect(gcsValidIssues).toEqual([]);
  });

  it('does not mark a $this slice with a datatype type.profile as undiscriminated', async () => {
    const profile = consentProfile([{
      id: 'Consent.category:profiled',
      path: 'Consent.category',
      sliceName: 'profiled',
      type: [{ code: 'CodeableConcept', profile: ['https://example.test/StructureDefinition/ProfiledCategory'] }],
    }]);
    const result = await extractSlicingInfo('Consent.category', profile, null, null);
    expect(result?.slices[0].undiscriminated).toBeUndefined();
  });

  it('retains bindingValueSet on a required root binding even when no ValueSet loader is supplied', async () => {
    const result = await extractSlicingInfo('Consent.category', consentProfile([{
      id: 'Consent.category:resultType',
      path: 'Consent.category',
      sliceName: 'resultType',
      binding: { strength: 'required', valueSet: CATEGORY_VALUE_SET },
    }]), null, null);
    expect(result?.slices[0].bindingValueSet).toBe(CATEGORY_VALUE_SET);
    expect(result?.slices[0].bindingCodes).toBeUndefined();
    expect(result?.slices[0].undiscriminated).toBeUndefined();
  });

  it('does not flag a max="0" prohibited empty slice as undiscriminated (ISiK sd-mii-icu-koerpertemperatur-kern)', async () => {
    const profile: StructureDefinition = {
      resourceType: 'StructureDefinition',
      id: 'sd-mii-icu-koerpertemperatur-kern',
      url: 'https://gematik.de/fhir/isik/StructureDefinition/sd-mii-icu-koerpertemperatur-kern',
      name: 'SD_MII_ICU_Koerpertemperatur_Kern',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'Observation',
      snapshot: {
        element: [
          {
            id: 'Observation.code.coding',
            path: 'Observation.code.coding',
            min: 1,
            max: '*',
            slicing: { discriminator: [{ type: 'pattern', path: '$this' }], rules: 'open' },
          },
          {
            id: 'Observation.code.coding:snomed',
            path: 'Observation.code.coding',
            sliceName: 'snomed',
            min: 1,
            max: '1',
            patternCoding: { system: 'http://snomed.info/sct', code: '276885007' },
          },
          {
            id: 'Observation.code.coding:specific-IEEE-11073',
            path: 'Observation.code.coding',
            sliceName: 'specific-IEEE-11073',
            min: 0,
            max: '0',
            mustSupport: true,
          },
        ] as ElementDefinition[],
      },
    };

    const info = await extractSlicingInfo('Observation.code.coding', profile, null, null);
    const prohibited = info?.slices.find(slice => slice.sliceName === 'specific-IEEE-11073');
    expect(prohibited?.undiscriminated).toBeUndefined();

    const validator = new SlicingValidator({ valueSetLoader: null });
    const codings = [
      { system: 'http://snomed.info/sct', code: '276885007' },
      { system: 'http://loinc.org', code: '8329-5' },
      { system: 'urn:iso:std:iso:11073:10101', code: '150368' },
      { system: 'http://loinc.org', code: '8310-5' },
    ];
    const issues = await validator.validateSlicing(codings, 'Observation.code.coding', profile);

    expect(issues.filter(i => i.code === 'profile-slice-validation-error')).toEqual([]);
    expect(issues.filter(i => i.code === 'profile-slice-validation-incomplete')).toEqual([]);
    expect(issues.filter(i => i.code === 'profile-slice-max-cardinality')).toEqual([]);
  });

  it('still reports a sibling max="1" undiscriminated slice alongside a max="0" prohibited slice', async () => {
    const profile: StructureDefinition = {
      resourceType: 'StructureDefinition',
      id: 'prohibited-and-undiscriminated',
      url: 'https://example.test/StructureDefinition/prohibited-and-undiscriminated',
      name: 'ProhibitedAndUndiscriminated',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'Observation',
      snapshot: {
        element: [
          {
            id: 'Observation.code.coding',
            path: 'Observation.code.coding',
            min: 1,
            max: '*',
            slicing: { discriminator: [{ type: 'pattern', path: '$this' }], rules: 'open' },
          },
          {
            id: 'Observation.code.coding:specific-IEEE-11073',
            path: 'Observation.code.coding',
            sliceName: 'specific-IEEE-11073',
            min: 0,
            max: '0',
          },
          {
            id: 'Observation.code.coding:broken',
            path: 'Observation.code.coding',
            sliceName: 'broken',
            min: 0,
            max: '1',
          },
        ] as ElementDefinition[],
      },
    };

    const info = await extractSlicingInfo('Observation.code.coding', profile, null, null);
    expect(info?.slices.find(slice => slice.sliceName === 'specific-IEEE-11073')?.undiscriminated).toBeUndefined();
    expect(info?.slices.find(slice => slice.sliceName === 'broken')?.undiscriminated).toBe(true);

    const validator = new SlicingValidator({ valueSetLoader: null });
    const codings = [
      { system: 'http://snomed.info/sct', code: '276885007' },
      { system: 'http://loinc.org', code: '8329-5' },
    ];
    const issues = await validator.validateSlicing(codings, 'Observation.code.coding', profile);

    const errors = issues.filter(i => i.code === 'profile-slice-validation-error');
    expect(errors.map(issue => [issue.path, issue.details?.sliceName])).toEqual([
      ['Observation.code.coding[0]', 'broken'],
      ['Observation.code.coding[1]', 'broken'],
    ]);
  });

  it('skips nested slicing descent inside an undiscriminated parent slice without affecting top-level or discriminated siblings', async () => {
    const profile: StructureDefinition = {
      resourceType: 'StructureDefinition',
      id: 'mii-pr-lungenfunktion-gewicht-like',
      url: 'https://example.test/StructureDefinition/mii-pr-lungenfunktion-gewicht-like',
      name: 'LungenfunktionGewichtLike',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'Observation',
      snapshot: {
        element: [
          { id: 'Observation', path: 'Observation', min: 0, max: '*' },
          {
            id: 'Observation.code.coding',
            path: 'Observation.code.coding',
            min: 0,
            max: '*',
            slicing: { discriminator: [{ type: 'value', path: '$this' }], rules: 'open' },
          },
          {
            id: 'Observation.code.coding:loinc',
            path: 'Observation.code.coding',
            sliceName: 'loinc',
            min: 0,
            max: '1',
            binding: { strength: 'preferred', valueSet: 'https://example.test/ValueSet/lnc' },
          },
          {
            id: 'Observation.component',
            path: 'Observation.component',
            min: 0,
            max: '*',
            slicing: { discriminator: [{ type: 'value', path: '$this' }], rules: 'open' },
          },
          {
            id: 'Observation.component:predicted',
            path: 'Observation.component',
            sliceName: 'predicted',
            min: 0,
            max: '1',
          },
          {
            id: 'Observation.component:predicted.code.coding',
            path: 'Observation.component.code.coding',
            min: 0,
            max: '*',
            slicing: { discriminator: [{ type: 'value', path: '$this' }], rules: 'open' },
          },
          {
            id: 'Observation.component:predicted.code.coding:sct',
            path: 'Observation.component.code.coding',
            sliceName: 'sct',
            min: 0,
            max: '1',
            binding: { strength: 'preferred', valueSet: 'https://example.test/ValueSet/sct' },
          },
          {
            id: 'Observation.component:predicted.code.coding:loinc',
            path: 'Observation.component.code.coding',
            sliceName: 'loinc',
            min: 0,
            max: '1',
            binding: { strength: 'preferred', valueSet: 'https://example.test/ValueSet/lnc' },
          },
          {
            id: 'Observation.component:discriminated',
            path: 'Observation.component',
            sliceName: 'discriminated',
            min: 0,
            max: '1',
            patternBackboneElement: {
              code: { coding: [{ system: 'http://loinc.org', code: 'matched-comp' }] },
            },
          },
          {
            id: 'Observation.component:discriminated.code.coding',
            path: 'Observation.component.code.coding',
            min: 0,
            max: '*',
            slicing: { discriminator: [{ type: 'pattern', path: '$this' }], rules: 'open' },
          },
          {
            id: 'Observation.component:discriminated.code.coding:requiredCoding',
            path: 'Observation.component.code.coding',
            sliceName: 'requiredCoding',
            min: 1,
            max: '1',
            patternCoding: { system: 'http://snomed.info/sct', code: 'required-nested' },
          },
        ] as ElementDefinition[],
      },
    };

    const resource = {
      resourceType: 'Observation',
      code: { coding: [{ system: 'http://loinc.org', code: '29463-7' }] },
      component: [
        { code: { coding: [{ system: 'http://loinc.org', code: 'matched-comp' }] } },
      ],
    };

    const issues = await new ProfileSlicingValidation(new SlicingValidator({ valueSetLoader: null })).validate({
      extensionIssues: [],
      resource,
      structureDef: profile,
      getValueAtPath,
      fhirVersion: 'R4',
    });

    const evalErrors = issues.filter(i => i.code === 'profile-slice-validation-error');
    expect(evalErrors.map(issue => [issue.path, issue.details?.sliceName])).toEqual([
      ['Observation.code.coding[0]', 'loinc'],
      ['Observation.component[0]', 'predicted'],
    ]);
    // Nested slicing under the discriminated sibling still ran and caught the missing requiredCoding slice.
    expect(issues.filter(i => i.code === 'profile-slice-min-cardinality').map(i => i.details?.sliceName)).toEqual([
      'requiredCoding',
    ]);
  });

  it('treats multi-discriminator slices as discriminated when at least one discriminator is constrained (AU Patient MRN)', async () => {
    const profile: StructureDefinition = {
      resourceType: 'StructureDefinition',
      id: 'au-patient-like',
      url: 'http://hl7.org.au/fhir/StructureDefinition/au-patient',
      name: 'AUBasePatient',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'Patient',
      snapshot: {
        element: [
          {
            id: 'Patient.identifier',
            path: 'Patient.identifier',
            slicing: {
              discriminator: [
                { type: 'value', path: 'system' },
                { type: 'value', path: 'type' },
              ],
              rules: 'open',
            },
          },
          { id: 'Patient.identifier:medicalRecordNumber', path: 'Patient.identifier', sliceName: 'medicalRecordNumber', min: 0, max: '*' },
          { id: 'Patient.identifier:medicalRecordNumber.system', path: 'Patient.identifier.system', min: 1, max: '1', type: [{ code: 'uri' }] },
          {
            id: 'Patient.identifier:medicalRecordNumber.type',
            path: 'Patient.identifier.type',
            min: 1,
            max: '1',
            binding: { strength: 'required', valueSet: 'http://hl7.org.au/fhir/ValueSet/au-hl7v2-0203' },
          },
          { id: 'Patient.identifier:unconstrained', path: 'Patient.identifier', sliceName: 'unconstrained', min: 0, max: '*' },
          { id: 'Patient.identifier:unconstrained.system', path: 'Patient.identifier.system', min: 0, max: '1', type: [{ code: 'uri' }] },
          { id: 'Patient.identifier:unconstrained.type', path: 'Patient.identifier.type', min: 0, max: '1', type: [{ code: 'CodeableConcept' }] },
        ] as ElementDefinition[],
      },
    };

    const info = await extractSlicingInfo('Patient.identifier', profile, null, null);
    expect(info?.slices.find(slice => slice.sliceName === 'medicalRecordNumber')?.undiscriminated).toBeUndefined();
    expect(info?.slices.find(slice => slice.sliceName === 'unconstrained')?.undiscriminated).toBe(true);
  });

});
