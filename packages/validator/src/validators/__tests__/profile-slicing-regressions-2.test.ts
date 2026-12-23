import { describe, expect, it, vi } from 'vitest';
import { ProfileSlicingValidation } from '../../core/executors/profile-slicing-validation.js';
import { attachAppliedProfile } from '../../core/multi-aspect-aspect-execution';
import type { ElementDefinition, SlicingDefinition, SlicingDiscriminator, StructureDefinition } from '../../core/structure-definition-types.js';
import { getValueAtPath } from '../../core/validation-utils.js';
import { testStructureDefinition } from './slicing-test-builders';
import { prepareSliceProfileTypes, sliceTypedByProfile } from '../slice-discriminator-constraints';
import { matchDiscriminator } from '../slice-fhirpath-function';
import { extractSlicingInfo } from '../slice-info-extractor.js';
import type { SliceDefinition } from '../slice-preparation-scope.js';
import { normalizeDiscriminatorPath } from '../slice-type-shapes';
import { codingMatchesBindingCodes, matchesPattern } from '../slice-utils';
import { prepareValidatedProfileConformance } from '../slice-validated-conformance';
import { assessElementSliceMembership, assessReferenceTypeElementMatch, matchElementToSlice } from '../slicing-match-policy.js';
import { buildUndiscriminatedSliceIssues } from '../slicing-resolved-validation';
import { SlicingValidator } from '../slicing-validator.js';

describe("slice-info-extractor-safety", () => {
  function profile(
    snapshotElements: unknown[],
    differentialElements: unknown[] = [],
  ): StructureDefinition {
    return {
      resourceType: 'StructureDefinition',
      id: 'test',
      url: 'https://example.test/StructureDefinition/Test',
      name: 'Test',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'Patient',
      snapshot: { element: snapshotElements as ElementDefinition[] },
      differential: { element: differentialElements as ElementDefinition[] },
    };
  }

  describe('slice info extractor safety', () => {
    it('falls back to differential elements when snapshot is empty', async () => {
      const result = await extractSlicingInfo(
        'Patient.identifier',
        profile([], [
          {
            id: 'Patient.identifier',
            path: 'Patient.identifier',
            slicing: {
              discriminator: [{ type: 'value', path: 'system' }],
              rules: 'open',
            },
          },
          {
            id: 'Patient.identifier:mrn',
            path: 'Patient.identifier',
            sliceName: 'mrn',
            fixedIdentifier: { system: 'https://example.test/mrn' },
          },
        ]),
        null,
        null,
      );

      expect(result?.slices).toEqual([
        expect.objectContaining({
          sliceName: 'mrn',
          fixed: { system: 'https://example.test/mrn' },
        }),
      ]);
    });

    it('keeps inferred slices inside an explicit slicing element scope', async () => {
      const result = await extractSlicingInfo(
        'Patient.identifier',
        profile([], [
          {
            id: 'Patient.identifier:official:mrn',
            path: 'Patient.identifier',
            sliceName: 'mrn',
            fixedIdentifier: { system: 'https://example.test/mrn' },
          },
          {
            id: 'Patient.identifier:secondary:ssn',
            path: 'Patient.identifier',
            sliceName: 'ssn',
            fixedIdentifier: { system: 'https://example.test/ssn' },
          },
        ]),
        null,
        null,
        'Patient.identifier:official',
      );

      expect(result?.slices.map(slice => slice.sliceName)).toEqual(['mrn']);
    });

    it('does not treat fixedBoolean false as a missing root constraint', async () => {
      const loadValueSet = vi.fn().mockResolvedValue(['yes', 'no']);
      const result = await extractSlicingInfo(
        'Patient.active',
        profile([
          {
            id: 'Patient.active',
            path: 'Patient.active',
            slicing: {
              discriminator: [{ type: 'value', path: '$this' }],
              rules: 'open',
            },
          },
          {
            id: 'Patient.active:inactive',
            path: 'Patient.active',
            sliceName: 'inactive',
            fixedBoolean: false,
            binding: {
              strength: 'required',
              valueSet: 'https://example.test/ValueSet/boolean',
            },
          },
        ]),
        null,
        { loadValueSet },
      );

      expect(result?.slices[0].fixed).toBe(false);
      expect(loadValueSet).not.toHaveBeenCalled();
    });

    it('skips malformed elements and normalizes malformed slicing metadata', async () => {
      const result = await extractSlicingInfo(
        'Patient.identifier',
        profile([
          null,
          42,
          { path: Symbol('Patient.identifier') },
          {
            id: 'Patient.identifier',
            path: 'Patient.identifier',
            slicing: {
              discriminator: {},
              rules: Symbol('open'),
            },
          },
          {
            id: 'Patient.identifier:mrn',
            path: 'Patient.identifier',
            sliceName: 'mrn',
            type: [{ code: Symbol('Identifier') }],
          },
        ]),
        null,
        null,
      );

      expect(result).toMatchObject({
        slicing: {
          discriminator: undefined,
          rules: undefined,
        },
        slices: [{
          sliceName: 'mrn',
          type: [],
        }],
      });
    });

    it('ignores malformed ValueSet loader results instead of splitting strings', async () => {
      const loader = {
        loadValueSet: vi.fn().mockResolvedValue('AB'),
      };
      const result = await extractSlicingInfo(
        'Patient.identifier',
        profile([
          {
            id: 'Patient.identifier',
            path: 'Patient.identifier',
            slicing: {
              discriminator: [{ type: 'pattern', path: '$this' }],
              rules: 'open',
            },
          },
          {
            id: 'Patient.identifier:test',
            path: 'Patient.identifier',
            sliceName: 'test',
            binding: {
              strength: 'required',
              valueSet: 'https://example.test/ValueSet/test',
            },
          },
        ]),
        null,
        loader,
      );

      expect(result?.slices[0].bindingValueSet)
        .toBe('https://example.test/ValueSet/test');
      expect(result?.slices[0].bindingCodes).toBeUndefined();
    });
  });
});

describe("slice-profile-child-discriminator", () => {
  const PROFILES: Record<string, StructureDefinition> = {
    'http://example.org/sd/coding-2': {
      resourceType: 'StructureDefinition',
      url: 'http://example.org/sd/coding-2',
      name: 'Coding2',
      status: 'draft',
      kind: 'complex-type',
      abstract: false,
      type: 'Coding',
      snapshot: {
        element: [
          { id: 'Coding', path: 'Coding' },
          { id: 'Coding.system', path: 'Coding.system', fixedUri: 'http://example.org/profile2' },
        ],
      },
    },
    'http://example.org/sd/coding-3': {
      resourceType: 'StructureDefinition',
      url: 'http://example.org/sd/coding-3',
      name: 'Coding3',
      status: 'draft',
      kind: 'complex-type',
      abstract: false,
      type: 'Coding',
      snapshot: {
        element: [
          { id: 'Coding', path: 'Coding' },
          { id: 'Coding.system', path: 'Coding.system', fixedUri: 'http://example.org/profile3' },
        ],
      },
    },
    'http://example.org/sd/string-text-2': {
      resourceType: 'StructureDefinition',
      url: 'http://example.org/sd/string-text-2',
      name: 'StringText2',
      status: 'draft',
      kind: 'primitive-type',
      abstract: false,
      type: 'string',
      snapshot: {
        element: [
          { id: 'string', path: 'string', fixedString: 'Some Text' },
        ],
      },
    },
    'http://example.org/sd/string-text-3': {
      resourceType: 'StructureDefinition',
      url: 'http://example.org/sd/string-text-3',
      name: 'StringText3',
      status: 'draft',
      kind: 'primitive-type',
      abstract: false,
      type: 'string',
      snapshot: {
        element: [
          { id: 'string', path: 'string', fixedString: 'Some Text 2' },
        ],
      },
    },
  };

  function observationProfile(): StructureDefinition {
    return {
      resourceType: 'StructureDefinition',
      url: 'http://example.org/sd/obs-sliced',
      name: 'ObsSliced',
      status: 'draft',
      kind: 'resource',
      abstract: false,
      type: 'Observation',
      snapshot: {
        element: [
          { id: 'Observation', path: 'Observation' },
          {
            id: 'Observation.category',
            path: 'Observation.category',
            min: 0,
            max: '*',
            slicing: {
              discriminator: [
                { type: 'profile', path: 'coding' },
                { type: 'profile', path: 'text' },
              ],
              rules: 'open',
            },
          },
          { id: 'Observation.category:slice1', path: 'Observation.category', sliceName: 'slice1', min: 1, max: '1' },
          {
            id: 'Observation.category:slice1.coding',
            path: 'Observation.category.coding',
            min: 1,
            type: [{ code: 'Coding', profile: ['http://example.org/sd/coding-2'] }],
          },
          { id: 'Observation.category:slice2', path: 'Observation.category', sliceName: 'slice2', min: 1, max: '1' },
          {
            id: 'Observation.category:slice2.coding',
            path: 'Observation.category.coding',
            min: 1,
            type: [{ code: 'Coding', profile: ['http://example.org/sd/coding-3'] }],
          },
          {
            id: 'Observation.category:slice2.text',
            path: 'Observation.category.text',
            type: [{ code: 'string', profile: ['http://example.org/sd/string-text-2'] }],
          },
          { id: 'Observation.category:slice3', path: 'Observation.category', sliceName: 'slice3', min: 1, max: '1' },
          {
            id: 'Observation.category:slice3.text',
            path: 'Observation.category.text',
            min: 1,
            type: [{ code: 'string', profile: ['http://example.org/sd/string-text-3'] }],
          },
        ],
      },
    };
  }

  describe('slice profile child discriminators', () => {
    it('merges root primitive profile constraints and matches complex/primitive profile child discriminators', async () => {
      const profileSD = observationProfile();
      const result = await extractSlicingInfo(
        'Observation.category',
        profileSD,
        async (url) => PROFILES[url] ?? null,
        null,
      );
      const slices = result?.slices ?? [];

      expect(slices.find(slice => slice.sliceName === 'slice2')?.childFixed?.get('text')).toBe('Some Text');
      expect(slices.find(slice => slice.sliceName === 'slice3')?.childFixed?.get('text')).toBe('Some Text 2');

      const validator = new SlicingValidator();
      validator.setTypeProfileResolver(async (url) => PROFILES[url] ?? null);

      const categories = [
        { coding: [{ system: 'http://example.org/profile2', code: 'code2' }] },
        { coding: [{ system: 'http://example.org/profile3', code: 'code3' }], text: 'Some Text' },
        { text: 'Some Text 2' },
        { text: 'something else' },
      ];

      const issues = await validator.validateSlicing(categories, 'Observation.category', profileSD);
      expect(issues.filter(issue => issue.severity === 'error')).toEqual([]);
    });

    it('scopes child profile constraints to the discriminated child without bleeding into sibling fields', () => {
      const slice: SliceDefinition = {
        sliceName: 'codingSlice',
        path: 'Observation.category',
        min: 1,
        max: '1',
        childTypes: new Map([['coding', [{ code: 'Coding', profile: ['http://example.org/sd/coding-3'] }]]]),
        childFixed: new Map<string, unknown>([
          ['coding.system', 'http://example.org/profile3'],
          ['text', 'Some Text'],
        ]),
      };

      // Matching the `coding` profile discriminator checks `coding.*` constraints,
      // even if `text` is evaluated separately by the `text` discriminator.
      expect(matchDiscriminator(
        { coding: [{ system: 'http://example.org/profile3', code: 'code3' }], text: 'Wrong Text' },
        slice,
        { type: 'profile', path: 'coding' },
        null,
        matchesPattern,
        codingMatchesBindingCodes,
        [slice],
      )).toBe(true);

      // Multi-coding element: one Coding element must satisfy all `coding.*` constraints together.
      const multiFieldSlice: SliceDefinition = {
        sliceName: 'pairSlice',
        path: 'Observation.category',
        min: 1,
        childTypes: new Map([['coding', [{ code: 'Coding', profile: ['http://example.org/sd/coding-pair'] }]]]),
        childFixed: new Map<string, unknown>([
          ['coding.system', 'http://example.org/s1'],
          ['coding.code', 'c1'],
        ]),
      };
      expect(matchDiscriminator(
        { coding: [{ system: 'http://example.org/s1', code: 'other' }, { system: 'http://example.org/other', code: 'c1' }] },
        multiFieldSlice,
        { type: 'profile', path: 'coding' },
        null,
        matchesPattern,
        codingMatchesBindingCodes,
        [multiFieldSlice],
      )).toBe(false);
    });

    it('preserves whole-element fallback when a primitive profile discriminator has no direct constraint at path', () => {
      const identifierSlice: SliceDefinition = {
        sliceName: 'studyInstanceUid',
        path: 'ImagingStudy.identifier',
        min: 1,
        childTypes: new Map([['system', [{ code: 'uri', profile: ['http://hl7.eu/fhir/imaging/StructureDefinition/uri'] }]]]),
        fixed: undefined,
        childFixed: new Map<string, unknown>([['type.coding.code', 'ACSN']]),
      };

      expect(matchDiscriminator(
        { system: 'urn:dicom:uid', type: { coding: [{ code: 'ACSN' }] } },
        identifierSlice,
        { type: 'profile', path: 'system' },
        null,
        matchesPattern,
        codingMatchesBindingCodes,
        [identifierSlice],
      )).toBe(true);

      expect(matchDiscriminator(
        { system: 'urn:dicom:uid', type: { coding: [{ code: 'OTHER' }] } },
        identifierSlice,
        { type: 'profile', path: 'system' },
        null,
        matchesPattern,
        codingMatchesBindingCodes,
        [identifierSlice],
      )).toBe(false);
    });

    it('strips leading $this. from all discriminator paths and validates $this.resource Bundle entry slicing', async () => {
      expect(normalizeDiscriminatorPath('$this')).toBe('$this');
      expect(normalizeDiscriminatorPath('$this.resource')).toBe('resource');
      expect(normalizeDiscriminatorPath('$this.resolve().code')).toBe('resolve().code');

      const bundleProfile: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/sd/bundle-this-resource',
        name: 'BundleThisResource',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Bundle',
        snapshot: {
          element: [
            { id: 'Bundle', path: 'Bundle' },
            {
              id: 'Bundle.entry',
              path: 'Bundle.entry',
              min: 0,
              max: '*',
              slicing: {
                discriminator: [{ type: 'profile', path: '$this.resource' }],
                rules: 'closed',
              },
            },
            { id: 'Bundle.entry:Pat', path: 'Bundle.entry', sliceName: 'Pat', min: 1, max: '1' },
            {
              id: 'Bundle.entry:Pat.resource',
              path: 'Bundle.entry.resource',
              min: 1,
              type: [{ code: 'Resource', profile: ['http://hl7.org/fhir/StructureDefinition/Patient'] }],
            },
            { id: 'Bundle.entry:Proc', path: 'Bundle.entry', sliceName: 'Proc', min: 1, max: '1' },
            {
              id: 'Bundle.entry:Proc.resource',
              path: 'Bundle.entry.resource',
              min: 1,
              type: [{ code: 'Resource', profile: ['http://hl7.org/fhir/StructureDefinition/Procedure'] }],
            },
          ],
        },
      };

      const validator = new SlicingValidator();
      validator.setTypeProfileResolver(async (url) => {
        if (url.endsWith('/Patient')) return { resourceType: 'StructureDefinition', url, name: 'Patient', status: 'active', kind: 'resource', abstract: false, type: 'Patient' };
        if (url.endsWith('/Procedure')) return { resourceType: 'StructureDefinition', url, name: 'Procedure', status: 'active', kind: 'resource', abstract: false, type: 'Procedure' };
        return null;
      });

      const issues = await validator.validateSlicing(
        [
          { resource: { resourceType: 'Patient', id: 'p1' } },
          { resource: { resourceType: 'Patient', id: 'p2' } },
        ],
        'Bundle.entry',
        bundleProfile,
      );
      expect(issues.map(issue => issue.code)).toEqual(
        expect.arrayContaining(['profile-slice-max-cardinality', 'profile-slice-min-cardinality']),
      );
    });
  });
});

describe("slice-profile-types", () => {
  // CH Core document: every entry slice is typed `Resource` and told apart
  // only by the profile its resource must conform to.
  const CH = 'http://fhir.ch/ig/ch-core/StructureDefinition/';
  const typeByProfile: Record<string, string> = {
    [`${CH}ch-core-composition`]: 'Composition',
    [`${CH}ch-core-patient`]: 'Patient',
    [`${CH}ch-core-patient-epr`]: 'Patient',
  };
  const resolveProfile = async (url: string) => (typeByProfile[url] ? { type: typeByProfile[url] } : null);

  const slicing: SlicingDefinition = { discriminator: [{ type: 'profile', path: 'resource' }], rules: 'open' };
  const entrySlice = (sliceName: string, ...profiles: string[]): SliceDefinition => ({
    sliceName,
    path: 'Bundle.entry',
    min: 0,
    max: '*',
    childTypes: new Map([['resource', [{ code: 'Resource', profile: profiles }]]]),
  });
  const composition = entrySlice('Composition', `${CH}ch-core-composition`);

  describe('slice profile types', () => {
    it('places an entry that declares no profile in the one slice its type admits', async () => {
      const entry = { resource: { resourceType: 'Composition', id: 'c' } };
      const slices = [composition, entrySlice('Patient', `${CH}ch-core-patient`)];

      await prepareSliceProfileTypes([entry], slices, slicing, resolveProfile);

      expect(sliceTypedByProfile(entry.resource)).toBe('Composition');
      expect(matchDiscriminator(entry, composition, slicing.discriminator![0], null, matchesPattern, codingMatchesBindingCodes, slices))
        .toBe(true);
    });

    it('decides nothing for a type two slices admit', async () => {
      const entry = { resource: { resourceType: 'Patient', id: 'p' } };
      const slices = [composition, entrySlice('Patient', `${CH}ch-core-patient`), entrySlice('EprPatient', `${CH}ch-core-patient-epr`)];

      await prepareSliceProfileTypes([entry], slices, slicing, resolveProfile);

      expect(sliceTypedByProfile(entry.resource)).toBeUndefined();
    });

    it('decides nothing while a slice profile cannot be read', async () => {
      const entry = { resource: { resourceType: 'Composition', id: 'c' } };
      const slices = [composition, entrySlice('Unknown', 'http://example.org/StructureDefinition/unknown')];

      await prepareSliceProfileTypes([entry], slices, slicing, resolveProfile);

      expect(sliceTypedByProfile(entry.resource)).toBeUndefined();
    });

    // IHE MHD's ProvideBundle holds a SubmissionSet and Folders, Lists told
    // apart by the code their profiles fix; the entries declare neither.
    it('places a resource of a type two slices admit by the profile it conforms to', async () => {
      const MHD = 'https://profiles.ihe.net/ITI/MHD/StructureDefinition/';
      const listProfile = (code: string) => ({ type: 'List', snapshot: { element: [
        { id: 'List', path: 'List' },
        { id: 'List.code', path: 'List.code', min: 1, max: '1', patternCodeableConcept: { coding: [{ code }] } },
      ] } });
      const listProfiles: Record<string, unknown> = {
        [`${MHD}IHE.MHD.Comprehensive.SubmissionSet`]: listProfile('submissionset'),
        [`${MHD}IHE.MHD.Minimal.Folder`]: listProfile('folder'),
      };
      const listSlice = (sliceName: string, profile: string): SliceDefinition => ({
        sliceName, path: 'Bundle.entry', min: 0, max: '*', childTypes: new Map([['resource', [{ code: 'List', profile: [profile] }]]]),
      });
      const slices = [listSlice('SubmissionSet', `${MHD}IHE.MHD.Comprehensive.SubmissionSet`), listSlice('Folders', `${MHD}IHE.MHD.Minimal.Folder`)];
      const entry = { resource: { resourceType: 'List', code: { coding: [{ system: 'https://profiles.ihe.net/ITI/MHD/CodeSystem/MHDlistTypes', code: 'submissionset' }] } } };

      await prepareSliceProfileTypes([entry], slices, slicing, async url => listProfiles[url] as never ?? null);

      expect(slices.filter(slice =>
        matchDiscriminator(entry, slice, slicing.discriminator![0], null, matchesPattern, codingMatchesBindingCodes, slices))
        .map(slice => slice.sliceName)).toEqual(['SubmissionSet']);
    });
  });

  // eu.imaging ImagingStudyEuImaging slices identifier by profile at `system`;
  // the slice's Identifier profile fixes the system and the DICOM type.
  describe('profile discriminator on a primitive below the slice', () => {
    const discriminator = { type: 'profile' as const, path: 'system' };
    const studyInstanceUid: SliceDefinition = {
      sliceName: 'studyInstanceUid',
      path: 'ImagingStudy.identifier',
      min: 1,
      max: '1',
      type: [{ code: 'Identifier', profile: ['http://hl7.eu/fhir/imaging/StructureDefinition/StudyInstanceUidIdentifierEuImaging'] }],
      childPatterns: new Map<string, unknown>([['system', 'urn:dicom:uid']]),
    };
    const matches = (identifier: Record<string, unknown>) =>
      matchDiscriminator(identifier, studyInstanceUid, discriminator, null, matchesPattern, codingMatchesBindingCodes, [studyInstanceUid]);

    it('decides by the constraints of the slice\'s datatype profile', () => {
      expect(matches({ system: 'urn:dicom:uid', value: 'urn:oid:1.3.46.670589' })).toBe(true);
      expect(matches({ system: 'urn:ietf:rfc:3986', value: 'urn:oid:1.3.46.670589' })).toBe(false);
    });
  });


  // CH eMed slices MedicationStatement.dosage by two Dosage profiles: a split
  // entry needs a sequence and has no route, and only the base entry's
  // invariant (ch-dosage-1) keeps a split entry out of it.
  describe('profile discriminator on a datatype', () => {
    const EMED = 'http://fhir.ch/ig/ch-emed/StructureDefinition/';
    const dosageProfile = (...elements: Array<Record<string, unknown>>) => ({
      type: 'Dosage',
      snapshot: { element: [{ id: 'Dosage', path: 'Dosage' }, ...elements] },
    });
    const profiles: Record<string, ReturnType<typeof dosageProfile>> = {
      [`${EMED}ch-emed-dosage`]: dosageProfile({
        id: 'Dosage.sequence', path: 'Dosage.sequence', min: 0, max: '1',
        constraint: [{ key: 'ch-dosage-1', severity: 'error', expression: '$this.count() = 0 or $this = 1' }],
      }),
      [`${EMED}ch-emed-dosage-split`]: dosageProfile(
        { id: 'Dosage.sequence', path: 'Dosage.sequence', min: 1, max: '1' },
        { id: 'Dosage.route', path: 'Dosage.route', min: 0, max: '0' },
      ),
    };
    const dosageSlice = (sliceName: string, profile: string): SliceDefinition => ({
      sliceName, path: 'MedicationStatement.dosage', min: 0, max: '*', type: [{ code: 'Dosage', profile: [profile] }],
    });
    const slices = [dosageSlice('baseEntry', `${EMED}ch-emed-dosage`), dosageSlice('additionalEntry', `${EMED}ch-emed-dosage-split`)];
    const byProfile: SlicingDefinition = { discriminator: [{ type: 'profile', path: '$this' }], rules: 'closed' };

    it('places a value in the slice whose datatype profile it conforms to', async () => {
      const base = { route: { text: 'oral' }, doseAndRate: [{ doseQuantity: { value: 1 } }] };
      const split = { sequence: 2, doseAndRate: [{ doseQuantity: { value: 1 } }] };

      await prepareSliceProfileTypes([base, split], slices, byProfile, async url => profiles[url] as never ?? null);

      const matches = (value: unknown) => slices.filter(slice =>
        matchDiscriminator(value, slice, byProfile.discriminator![0], null, matchesPattern, codingMatchesBindingCodes, slices));
      expect(matches(base).map(slice => slice.sliceName)).toEqual(['baseEntry']);
      expect(matches(split).map(slice => slice.sliceName)).toEqual(['additionalEntry']);
    });

    // ISiP slices Organization.identifier by Identifier profiles that differ
    // only in the system each one fixes.
    it('holds a value to the fixed values of the profile', async () => {
      const identifierProfile = (system: string) => ({
        type: 'Identifier',
        snapshot: { element: [
          { id: 'Identifier', path: 'Identifier' },
          { id: 'Identifier.system', path: 'Identifier.system', min: 1, max: '1', fixedUri: system },
          { id: 'Identifier.value', path: 'Identifier.value', min: 1, max: '1' },
        ] },
      });
      const identifierProfiles: Record<string, ReturnType<typeof identifierProfile>> = {
        'http://fhir.de/StructureDefinition/identifier-iknr': identifierProfile('http://fhir.de/sid/arge-ik/iknr'),
        'http://fhir.de/StructureDefinition/identifier-telematik-id': identifierProfile('https://gematik.de/fhir/sid/telematik-id'),
      };
      const identifierSlice = (sliceName: string, profile: string): SliceDefinition => ({
        sliceName, path: 'Organization.identifier', min: 0, max: '1', type: [{ code: 'Identifier', profile: [profile] }],
      });
      const identifierSlices = [
        identifierSlice('Institutionskennzeichen', 'http://fhir.de/StructureDefinition/identifier-iknr'),
        identifierSlice('TelematikId', 'http://fhir.de/StructureDefinition/identifier-telematik-id'),
      ];
      const telematikId = { system: 'https://gematik.de/fhir/sid/telematik-id', value: '1234567890' };

      await prepareSliceProfileTypes([telematikId], identifierSlices, byProfile, async url => identifierProfiles[url] as never ?? null);

      expect(identifierSlices.filter(slice =>
        matchDiscriminator(telematikId, slice, byProfile.discriminator![0], null, matchesPattern, codingMatchesBindingCodes, identifierSlices))
        .map(slice => slice.sliceName)).toEqual(['TelematikId']);
    });

    // CH EPR tells a birth name from any other by the BR qualifier on the
    // primitive family, which the name carries in its `_family` sidecar.
    it('reads the extensions of a primitive from its sidecar', async () => {
      const EPR = 'http://fhir.ch/ig/ch-epr-fhir/StructureDefinition/';
      const QUALIFIER = 'http://hl7.org/fhir/StructureDefinition/iso21090-EN-qualifier';
      const nameProfiles: Record<string, unknown> = {
        [`${EPR}ch-epr-fhir-humanname`]: { type: 'HumanName', snapshot: { element: [{
          id: 'HumanName',
          path: 'HumanName',
          constraint: [{ key: 'ch-epr-fhir-1', severity: 'error', expression: `family.extension.where(url='${QUALIFIER}' and value='BR').exists()=false` }],
        }] } },
        [`${EPR}ch-epr-fhir-birthname`]: { type: 'HumanName', snapshot: { element: [
          { id: 'HumanName', path: 'HumanName' },
          { id: 'HumanName.family', path: 'HumanName.family', min: 1, max: '1' },
          { id: 'HumanName.family.extension', path: 'HumanName.family.extension', min: 1, max: '2' },
        ] } },
      };
      const nameSlice = (sliceName: string, profile: string): SliceDefinition => ({
        sliceName, path: 'Patient.name', min: 0, max: '*', type: [{ code: 'HumanName', profile: [profile] }],
      });
      const nameSlices = [nameSlice('HumanName', `${EPR}ch-epr-fhir-humanname`), nameSlice('BirthName', `${EPR}ch-epr-fhir-birthname`)];
      const name = { family: 'Muster', given: ['Franz'] };
      const birthName = { family: 'Muster', _family: { extension: [{ url: QUALIFIER, valueCode: 'BR' }] } };

      await prepareSliceProfileTypes([name, birthName], nameSlices, byProfile, async url => nameProfiles[url] as never ?? null);

      const matches = (value: unknown) => nameSlices.filter(slice =>
        matchDiscriminator(value, slice, byProfile.discriminator![0], null, matchesPattern, codingMatchesBindingCodes, nameSlices))
        .map(slice => slice.sliceName);
      expect(matches(name)).toEqual(['HumanName']);
      expect(matches(birthName)).toEqual(['BirthName']);
    });
  });

  // CH eMed slices Composition.author by the profile its target conforms to;
  // the device slice names the base Device definition, which no entry declares.
  describe('profile discriminator naming a base definition', () => {
    const device: SliceDefinition = {
      sliceName: 'device', path: 'Composition.author', min: 0, max: '*',
      type: [{ code: 'Reference', targetProfile: ['http://hl7.org/fhir/StructureDefinition/Device'] }],
    };
    const byTargetProfile = { type: 'profile' as const, path: 'resolve()' };
    const resolve = (reference: string) => (reference === 'Device/ExampleDevice' ? { resourceType: 'Device', id: 'ExampleDevice' } : null);

    it('takes any resource of the type as conforming to it', () => {
      const matches = (reference: string) =>
        matchDiscriminator({ reference }, device, byTargetProfile, resolve, matchesPattern, codingMatchesBindingCodes, [device]);
      expect(matches('Device/ExampleDevice')).toBe(true);
      expect(matches('Device/unknown')).toBe(false);
    });
  });
});

describe("slice-undiscriminated", () => {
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
});

describe("slice-validated-conformance", () => {
  // IPS 2.0.0 slices Bundle.entry by the profile each resource conforms to;
  // its pregnancy observations overlap, so one Observation can match two.
  const IPS = 'http://hl7.org/fhir/uv/ips/StructureDefinition/';
  const typeByProfile: Record<string, string> = {
    [`${IPS}Observation-pregnancy-edd-uv-ips`]: 'Observation',
    [`${IPS}Observation-pregnancy-outcome-uv-ips`]: 'Observation',
    [`${IPS}Patient-uv-ips`]: 'Patient',
  };
  const resolveProfile = async (url: string) => (typeByProfile[url] ? { type: typeByProfile[url] } : null);

  const slicing: SlicingDefinition = { discriminator: [{ type: 'profile', path: 'resource' }], rules: 'open' };
  const entrySlice = (sliceName: string, ...profiles: string[]): SliceDefinition => ({
    sliceName,
    path: 'Bundle.entry',
    min: 0,
    max: '*',
    childTypes: new Map([['resource', [{ code: 'Resource', profile: profiles }]]]),
  });
  const edd = entrySlice('observation-pregnancy-edd', `${IPS}Observation-pregnancy-edd-uv-ips`);
  const outcome = entrySlice('observation-pregnancy-outcome', `${IPS}Observation-pregnancy-outcome-uv-ips`);
  const patient = entrySlice('patient', `${IPS}Patient-uv-ips`);
  const slices = [edd, outcome, patient];
  const matches = (entry: unknown, slice: SliceDefinition) =>
    matchDiscriminator(entry, slice, slicing.discriminator![0], null, matchesPattern, codingMatchesBindingCodes, slices);

  describe('slices placed by validation against their profiles', () => {
    it('match every slice whose profile the resource conforms to, whatever it declares', async () => {
      const observation = { resourceType: 'Observation', meta: { profile: [`${IPS}Observation-pregnancy-edd-uv-ips`] } };
      const entry = { resource: observation };

      const prepared = await prepareValidatedProfileConformance([entry], slices, slicing, resolveProfile, async () => true);

      expect(matches(entry, prepared[0])).toBe(true);
      expect(matches(entry, prepared[1])).toBe(true);
      expect(matches(entry, prepared[2])).toBe(false);
    });

    it('match no slice whose profile the resource fails, even the one it declares', async () => {
      const observation = { resourceType: 'Observation', meta: { profile: [`${IPS}Observation-pregnancy-edd-uv-ips`] } };
      const entry = { resource: observation };

      const prepared = await prepareValidatedProfileConformance([entry], slices, slicing, resolveProfile, async () => false);

      expect(matches(entry, prepared[0])).toBe(false);
      expect(prepared[0].validatedProfileConformance?.(observation, [`${IPS}Observation-pregnancy-edd-uv-ips`])).toBe(false);
    });

    it('keeps parallel evaluations of the same resource and slice independent', async () => {
      const resource = { resourceType: 'Observation' };
      const entry = { resource };
      const [accepting, rejecting, unavailable] = await Promise.all([
        prepareValidatedProfileConformance([entry], slices, slicing, resolveProfile, async () => true),
        prepareValidatedProfileConformance([entry], slices, slicing, resolveProfile, async () => false),
        prepareValidatedProfileConformance([entry], slices, slicing, resolveProfile, undefined),
      ]);
      expect(matches(entry, accepting[0])).toBe(true);
      expect(matches(entry, rejecting[0])).toBe(false);
      expect(unavailable[0].validatedProfileConformance?.(resource, [`${IPS}Observation-pregnancy-edd-uv-ips`])).toBeUndefined();
      expect(edd.validatedProfileConformance).toBeUndefined();
    });


    it('leave a slice to the declaration where validation cannot decide', async () => {
      const observation = { resourceType: 'Observation', meta: { profile: [`${IPS}Observation-pregnancy-edd-uv-ips`] } };
      const entry = { resource: observation };

      const prepared = await prepareValidatedProfileConformance([entry], slices, slicing, resolveProfile, async () => undefined);

      expect(prepared[0].validatedProfileConformance?.(observation, [`${IPS}Observation-pregnancy-edd-uv-ips`])).toBeUndefined();
      expect(matches(entry, prepared[0])).toBe(true);
    });
  });

  describe('slices placed by validating the resource a reference resolves to', () => {
    // CH Lab-Order: Composition.section.entry is sliced by the profile of what
    // each entry resolves to.
    const CH = 'http://fhir.ch/ig/ch-lab-order/StructureDefinition/';
    const resolveProfile = async (url: string) => (url === `${CH}ch-lab-order-servicerequest` ? { type: 'ServiceRequest' } : null);
    const resolveSlicing: SlicingDefinition = { discriminator: [{ type: 'profile', path: 'resolve()' }], rules: 'open' };
    const serviceRequestSlice: SliceDefinition = {
      sliceName: 'ServiceRequest', path: 'Composition.section.entry', min: 1, max: '*',
      type: [{ code: 'Reference', targetProfile: [`${CH}ch-lab-order-servicerequest`] }],
    };
    const serviceRequest = { resourceType: 'ServiceRequest', id: 'sr-0', meta: { profile: [`${CH}ch-lab-order-servicerequest`] } };
    const resolver = (reference: string) => (reference === 'ServiceRequest/sr-0' ? serviceRequest : null);
    const matchesSlice = (entry: unknown, slice: SliceDefinition) => matchDiscriminator(entry, slice, resolveSlicing.discriminator![0],
      resolver, matchesPattern, codingMatchesBindingCodes, [serviceRequestSlice]);

    it('leaves out an entry whose target fails the profile it declares', async () => {
      const entry = { reference: 'ServiceRequest/sr-0' };
      const prepared = await prepareValidatedProfileConformance([entry], [serviceRequestSlice], resolveSlicing, resolveProfile, async () => false, resolver);

      expect(matchesSlice(entry, prepared[0])).toBe(false);
    });
  });

  describe('fast-path local rejection and within-invocation deduplication', () => {
    const eddProfile = `${IPS}Observation-pregnancy-edd-uv-ips`;
    const outcomeProfile = `${IPS}Observation-pregnancy-outcome-uv-ips`;
    const eddSd: Pick<StructureDefinition, 'type' | 'url' | 'fhirVersion' | 'snapshot'> = {
      type: 'Observation',
      url: eddProfile,
      fhirVersion: '4.0.1',
      snapshot: {
        element: [
          { id: 'Observation', path: 'Observation', min: 0, max: '*' },
          { id: 'Observation.status', path: 'Observation.status', min: 1, max: '1', fixedCode: 'final' },
          {
            id: 'Observation.code',
            path: 'Observation.code',
            min: 1,
            max: '1',
            patternCodeableConcept: { coding: [{ system: 'http://loinc.org', code: '11778-8' }] },
          },
          { id: 'Observation.value[x]', path: 'Observation.value[x]', min: 1, max: '1' },
          { id: 'Observation.component', path: 'Observation.component', min: 0, max: '0' },
        ],
      },
    };
    const sliceConstrainedSd: Pick<StructureDefinition, 'type' | 'url' | 'fhirVersion' | 'snapshot'> = {
      type: 'Observation',
      url: outcomeProfile,
      fhirVersion: '4.0.1',
      snapshot: {
        element: [
          { id: 'Observation', path: 'Observation', min: 0, max: '*' },
          { id: 'Observation.code', path: 'Observation.code', min: 1, max: '1' },
          { id: 'Observation.code.coding', path: 'Observation.code.coding', min: 1, max: '*' },
          { id: 'Observation.code.coding:loinc', path: 'Observation.code.coding', sliceName: 'loinc', min: 1, max: '1' },
          { id: 'Observation.code.coding:loinc.system', path: 'Observation.code.coding.system', min: 1, max: '1', fixedUri: 'http://loinc.org' },
          { id: 'Observation.code.coding:loinc.code', path: 'Observation.code.coding.code', min: 1, max: '1', fixedCode: '63893-2' },
        ],
      },
    };
    const resolveWithSnapshots = async (url: string) =>
      url === eddProfile ? eddSd : url === outcomeProfile ? sliceConstrainedSd : null;

    it('skips conformsTo when unsliced pattern, fixed, or cardinality constraints conclusively reject', async () => {
      const wrongCode = { resourceType: 'Observation', status: 'final', code: { coding: [{ system: 'http://loinc.org', code: '99999-9' }] }, valueDateTime: '2026-01-01' };
      const wrongStatus = { resourceType: 'Observation', status: 'preliminary', code: { coding: [{ system: 'http://loinc.org', code: '11778-8' }] }, valueDateTime: '2026-01-01' };
      const missingValue = { resourceType: 'Observation', status: 'final', code: { coding: [{ system: 'http://loinc.org', code: '11778-8' }] } };
      const forbiddenComponent = { resourceType: 'Observation', status: 'final', code: { coding: [{ system: 'http://loinc.org', code: '11778-8' }] }, valueDateTime: '2026-01-01', component: [{ code: { text: 'extra' } }] };
      const conformsTo = vi.fn(async () => true);

      const entries = [wrongCode, wrongStatus, missingValue, forbiddenComponent].map(resource => ({ resource }));
      const prepared = await prepareValidatedProfileConformance(
        entries, [edd], slicing, resolveWithSnapshots, conformsTo, null, true, 'R4',
      );

      expect(conformsTo).not.toHaveBeenCalled();
      for (const resource of [wrongCode, wrongStatus, missingValue, forbiddenComponent]) {
        expect(prepared[0].validatedProfileConformance?.(resource, [eddProfile])).toBe(false);
        expect(prepared[0].validatedProfileConformanceEvidence?.(resource, [eddProfile])).toBe(false);
      }
    });

    it('skips conformsTo when a required direct slice constraint is conclusively violated', async () => {
      const wrongSliceCode = { resourceType: 'Observation', code: { coding: [{ system: 'http://loinc.org', code: '11778-8' }] } };
      const matchingSliceCode = { resourceType: 'Observation', code: { coding: [{ system: 'http://loinc.org', code: '63893-2' }] } };
      const conformsTo = vi.fn(async () => true);

      const prepared = await prepareValidatedProfileConformance(
        [{ resource: wrongSliceCode }, { resource: matchingSliceCode }],
        [outcome], slicing, resolveWithSnapshots, conformsTo, null, true, 'R4',
      );

      expect(conformsTo).toHaveBeenCalledTimes(1);
      expect(conformsTo).toHaveBeenCalledWith(matchingSliceCode, outcomeProfile);
      expect(prepared[0].validatedProfileConformance?.(wrongSliceCode, [outcomeProfile])).toBe(false);
      expect(prepared[0].validatedProfileConformance?.(matchingSliceCode, [outcomeProfile])).toBe(true);
    });

    it('does not skip conformsTo when local constraints pass (including primitive sidecar presence)', async () => {
      const validWithSidecarValue = {
        resourceType: 'Observation',
        status: 'final',
        code: { coding: [{ system: 'http://loinc.org', code: '11778-8', display: 'EDD' }] },
        _valueDateTime: { extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason', valueCode: 'unknown' }] },
      };
      const conformsTo = vi.fn(async () => true);

      const prepared = await prepareValidatedProfileConformance(
        [{ resource: validWithSidecarValue }],
        [edd], slicing, resolveWithSnapshots, conformsTo, null, true, 'R4',
      );

      expect(conformsTo).toHaveBeenCalledTimes(1);
      expect(prepared[0].validatedProfileConformance?.(validWithSidecarValue, [eddProfile])).toBe(true);
    });

    it('deduplicates identical (resource, profile) conformsTo checks within one invocation while isolating separate invocations', async () => {
      const matchingObs = {
        resourceType: 'Observation',
        status: 'final',
        code: { coding: [{ system: 'http://loinc.org', code: '11778-8' }] },
        valueDateTime: '2026-01-01',
      };
      const eddDuplicate = entrySlice('observation-pregnancy-edd-copy', eddProfile);
      const conformsTo = vi.fn(async () => true);

      // Same resource appears twice AND two slices reference the same profile URL.
      const first = await prepareValidatedProfileConformance(
        [{ resource: matchingObs }, { resource: matchingObs }],
        [edd, eddDuplicate], slicing, resolveWithSnapshots, conformsTo, null, true, 'R4',
      );

      expect(conformsTo).toHaveBeenCalledTimes(1);
      expect(first[0].validatedProfileConformance?.(matchingObs, [eddProfile])).toBe(true);
      expect(first[1].validatedProfileConformance?.(matchingObs, [eddProfile])).toBe(true);

      // A separate invocation does not reuse verdicts from the first invocation.
      const secondConformsTo = vi.fn(async () => false);
      const second = await prepareValidatedProfileConformance(
        [{ resource: matchingObs }],
        [edd], slicing, resolveWithSnapshots, secondConformsTo, null, true, 'R4',
      );

      expect(secondConformsTo).toHaveBeenCalledTimes(1);
      expect(second[0].validatedProfileConformance?.(matchingObs, [eddProfile])).toBe(false);
    });
  });
});

describe("slicing-ambiguous-matches", () => {
  const OTHER_ID_URL = 'https://profiles.ihe.net/ITI/BALP/StructureDefinition/ihe-otherId';

  function buildResliceProfile(npiUrl: string = OTHER_ID_URL): StructureDefinition {
    return {
      resourceType: 'StructureDefinition',
      url: 'https://profiles.ihe.net/ITI/BALP/StructureDefinition/IHE.BasicAudit.SAMLaccessTokenUse.Comprehensive',
      name: 'SamlComprehensiveTest',
      type: 'AuditEvent',
      status: 'active',
      kind: 'resource',
      abstract: false,
      snapshot: {
        element: [
          {
            id: 'AuditEvent.agent:user.extension',
            path: 'AuditEvent.agent.extension',
            min: 0,
            max: '*',
            slicing: {
              discriminator: [{ type: 'value', path: 'url' }],
              rules: 'open',
              ordered: false,
            },
          },
          {
            id: 'AuditEvent.agent:user.extension:otherId',
            path: 'AuditEvent.agent.extension',
            sliceName: 'otherId',
            min: 0,
            max: '*',
            type: [{ code: 'Extension', profile: [OTHER_ID_URL] }],
          },
          {
            id: 'AuditEvent.agent:user.extension:otherId/subject-id',
            path: 'AuditEvent.agent.extension',
            sliceName: 'otherId/subject-id',
            min: 0,
            max: '*',
            type: [{ code: 'Extension', profile: [OTHER_ID_URL] }],
          },
          {
            id: 'AuditEvent.agent:user.extension:otherId/subject-id.url',
            path: 'AuditEvent.agent.extension.url',
            min: 1,
            max: '1',
            fixedUri: OTHER_ID_URL,
          },
          {
            id: 'AuditEvent.agent:user.extension:otherId/npi',
            path: 'AuditEvent.agent.extension',
            sliceName: 'otherId/npi',
            min: 0,
            max: '*',
            type: [{ code: 'Extension', profile: [npiUrl] }],
          },
          {
            id: 'AuditEvent.agent:user.extension:otherId/npi.url',
            path: 'AuditEvent.agent.extension.url',
            min: 1,
            max: '1',
            fixedUri: npiUrl,
          },
        ],
      },
    };
  }

  function otherIdExtension(typeCode: string): Record<string, unknown> {
    return {
      url: OTHER_ID_URL,
      valueIdentifier: {
        type: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/v2-0203', code: typeCode }] },
        value: `id-${typeCode}`,
      },
    };
  }

  describe('ambiguous multi-slice matches', () => {
    const validator = new SlicingValidator();

    it('reports Java-parity ambiguity errors when reslices share identical discriminator evidence', async () => {
      const elements = [otherIdExtension('NPI'), otherIdExtension('PRN')];

      const issues = await validator.validateSlicing(
        elements,
        'AuditEvent.agent.extension',
        buildResliceProfile(),
        undefined,
        'AuditEvent.agent:user.extension',
      );

      const ambiguity = issues.filter(issue => issue.code === 'profile-slice-ambiguous-match');
      expect(ambiguity).toHaveLength(2);
      for (const [index, issue] of ambiguity.entries()) {
        expect(issue.severity).toBe('error');
        expect(issue.path).toBe(`AuditEvent.agent.extension[${index}]`);
        expect(issue.message).toBe(
          'Element matches more than one slice - otherId/subject-id, otherId/npi',
        );
      }
    });

    it('stays silent when reslice discriminator evidence differs', async () => {
      const distinguishable = buildResliceProfile('https://example.org/fhir/StructureDefinition/npi-id');

      const issues = await validator.validateSlicing(
        [otherIdExtension('NPI')],
        'AuditEvent.agent.extension',
        distinguishable,
        undefined,
        'AuditEvent.agent:user.extension',
      );

      expect(issues.filter(issue => issue.code === 'profile-slice-ambiguous-match')).toHaveLength(0);
    });

    it('treats a reslice and its parent slice as hierarchy, not ambiguity', async () => {
      const profile = buildResliceProfile();
      profile.snapshot!.element = profile.snapshot!.element!.filter(element =>
        !String(element.id).includes('otherId/npi'),
      );

      const issues = await validator.validateSlicing(
        [otherIdExtension('NPI')],
        'AuditEvent.agent.extension',
        profile,
        undefined,
        'AuditEvent.agent:user.extension',
      );

      expect(issues.filter(issue => issue.code === 'profile-slice-ambiguous-match')).toHaveLength(0);
    });

    it('does not flag ordinary sibling slices whose distinct patterns overlap on one element', async () => {
      const profile: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/fhir/StructureDefinition/overlap-test',
        name: 'OverlapTest',
        type: 'Observation',
        status: 'active',
        kind: 'resource',
        abstract: false,
        snapshot: {
          element: [
            {
              id: 'Observation.category',
              path: 'Observation.category',
              slicing: {
                discriminator: [{ type: 'pattern', path: '$this' }],
                rules: 'open',
              },
            },
            {
              id: 'Observation.category:byCode',
              path: 'Observation.category',
              sliceName: 'byCode',
              min: 0,
              max: '*',
              patternCodeableConcept: { coding: [{ code: 'vital-signs' }] },
            },
            {
              id: 'Observation.category:bySystem',
              path: 'Observation.category',
              sliceName: 'bySystem',
              min: 0,
              max: '*',
              patternCodeableConcept: {
                coding: [{ system: 'http://terminology.hl7.org/CodeSystem/observation-category' }],
              },
            },
          ],
        },
      };
      // The element satisfies both patterns, but the patterns themselves differ,
      // so the discriminator can still separate correctly authored instances.
      const element = {
        coding: [{
          system: 'http://terminology.hl7.org/CodeSystem/observation-category',
          code: 'vital-signs',
        }],
      };

      const issues = await validator.validateSlicing(
        [element],
        'Observation.category',
        profile,
      );

      expect(issues.filter(issue => issue.code === 'profile-slice-ambiguous-match')).toHaveLength(0);
    });
  });
});

describe("slicing-edge-cases", () => {
  describe('SlicingValidator — edge cases', () => {
    const validator = new SlicingValidator();

    // ================================================================
    // 1. Multiple discriminators — both must match
    // ================================================================

    describe('multiple discriminators (system + use)', () => {
      const profileMultiDisc: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/Patient-multi-disc',
        name: 'MultiDiscTest',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Patient',
        snapshot: {
          element: [
            {
              id: 'Patient.identifier',
              path: 'Patient.identifier',
              min: 0,
              max: '*',
              slicing: {
                discriminator: [
                  { type: 'value', path: 'system' },
                  { type: 'value', path: 'use' },
                ],
                rules: 'open',
                ordered: false,
              },
            } as any,
            {
              id: 'Patient.identifier:officialNHS',
              path: 'Patient.identifier',
              sliceName: 'officialNHS',
              min: 0,
              max: '1',
              type: [{ code: 'Identifier' }],
              pattern: {
                system: 'https://fhir.nhs.uk/Id/nhs-number',
                use: 'official',
              },
            } as any,
          ],
        },
      };

      it('matches when BOTH discriminator values are present', async () => {
        const identifiers = [
          { system: 'https://fhir.nhs.uk/Id/nhs-number', use: 'official', value: '1234567890' },
        ];
        const issues = await validator.validateSlicing(identifiers, 'Patient.identifier', profileMultiDisc);
        const sliceErrors = issues.filter(i => i.severity === 'error');
        expect(sliceErrors).toHaveLength(0);
      });

      it('does NOT match when only one discriminator matches (system yes, use wrong)', async () => {
        const identifiers = [
          { system: 'https://fhir.nhs.uk/Id/nhs-number', use: 'temp', value: '1234567890' },
        ];
        const issues = await validator.validateSlicing(identifiers, 'Patient.identifier', profileMultiDisc);
        // Element should not match officialNHS slice — that's fine for open slicing (no error).
        // We just verify it didn't wrongly match.
        const matchedSlice = issues.find(i => i.message?.includes('officialNHS'));
        expect(matchedSlice).toBeUndefined();
      });
    });

    // ================================================================
    // 2. Extension slicing by URL
    // ================================================================

    describe('extension slicing by URL discriminator', () => {
      const profileExtSlice: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/Patient-ext-slice',
        name: 'ExtSliceTest',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Patient',
        snapshot: {
          element: [
            {
              id: 'Patient.extension',
              path: 'Patient.extension',
              min: 0,
              max: '*',
              slicing: {
                discriminator: [{ type: 'value', path: 'url' }],
                rules: 'open',
                ordered: false,
              },
            } as any,
            {
              id: 'Patient.extension:birthPlace',
              path: 'Patient.extension',
              sliceName: 'birthPlace',
              min: 0,
              max: '1',
              type: [{ code: 'Extension', profile: ['http://hl7.org/fhir/StructureDefinition/patient-birthPlace'] }],
              pattern: {
                url: 'http://hl7.org/fhir/StructureDefinition/patient-birthPlace',
              },
            } as any,
          ],
        },
      };

      it('matches extension by url discriminator', async () => {
        const extensions = [
          {
            url: 'http://hl7.org/fhir/StructureDefinition/patient-birthPlace',
            valueAddress: { city: 'London' },
          },
        ];
        const issues = await validator.validateSlicing(extensions, 'Patient.extension', profileExtSlice);
        const sliceErrors = issues.filter(i => i.severity === 'error');
        expect(sliceErrors).toHaveLength(0);
      });

      it('unmatched extension in open slicing does NOT error', async () => {
        const extensions = [
          { url: 'http://example.org/custom-extension', valueString: 'test' },
        ];
        const issues = await validator.validateSlicing(extensions, 'Patient.extension', profileExtSlice);
        const sliceErrors = issues.filter(i => i.severity === 'error');
        expect(sliceErrors).toHaveLength(0);
      });
    });

    // ================================================================
    // 3. Closed slicing — unmatched element is an error
    // ================================================================

    describe('closed slicing', () => {
      const profileClosed: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/Patient-closed',
        name: 'ClosedSliceTest',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Patient',
        snapshot: {
          element: [
            {
              id: 'Patient.identifier',
              path: 'Patient.identifier',
              min: 0,
              max: '*',
              slicing: {
                discriminator: [{ type: 'value', path: 'system' }],
                rules: 'closed',
                ordered: false,
              },
            } as any,
            {
              id: 'Patient.identifier:nhsNumber',
              path: 'Patient.identifier',
              sliceName: 'nhsNumber',
              min: 1,
              max: '1',
              type: [{ code: 'Identifier' }],
              pattern: { system: 'https://fhir.nhs.uk/Id/nhs-number' },
            } as any,
          ],
        },
      };

      it('errors when required slice (min=1) is absent', async () => {
        const identifiers: any[] = [];
        const issues = await validator.validateSlicing(identifiers, 'Patient.identifier', profileClosed);
        const minErrors = issues.filter(i => i.code === 'profile-slice-min-cardinality');
        expect(minErrors.length).toBeGreaterThan(0);
      });

      it('errors when unmatched element in closed slicing', async () => {
        const identifiers = [
          { system: 'https://fhir.nhs.uk/Id/nhs-number', value: '123' },
          { system: 'http://example.org/unknown-system', value: '456' },
        ];
        const issues = await validator.validateSlicing(identifiers, 'Patient.identifier', profileClosed);
        const unmatchedErrors = issues.filter(i =>
          i.code === 'profile-slice-not-allowed' || i.message?.includes('closed')
        );
        expect(unmatchedErrors.length).toBeGreaterThan(0);
      });
    });

    // ================================================================
    // 4. Open slicing — unmatched element is NOT an error
    // ================================================================

    describe('open slicing — unmatched is fine', () => {
      const profileOpen: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/Patient-open',
        name: 'OpenSliceTest',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Patient',
        snapshot: {
          element: [
            {
              id: 'Patient.identifier',
              path: 'Patient.identifier',
              min: 0,
              max: '*',
              slicing: {
                discriminator: [{ type: 'value', path: 'system' }],
                rules: 'open',
                ordered: false,
              },
            } as any,
            {
              id: 'Patient.identifier:nhsNumber',
              path: 'Patient.identifier',
              sliceName: 'nhsNumber',
              min: 0,
              max: '1',
              type: [{ code: 'Identifier' }],
              pattern: { system: 'https://fhir.nhs.uk/Id/nhs-number' },
            } as any,
          ],
        },
      };

      it('allows unmatched identifiers in open slicing without errors', async () => {
        const identifiers = [
          { system: 'http://example.org/mrn', value: 'MRN-001' },
          { system: 'http://example.org/other', value: 'OTHER-002' },
        ];
        const issues = await validator.validateSlicing(identifiers, 'Patient.identifier', profileOpen);
        const sliceErrors = issues.filter(i => i.severity === 'error');
        expect(sliceErrors).toHaveLength(0);
      });
    });

    // ================================================================
    // 5. Max cardinality on slice
    // ================================================================

    describe('max cardinality violation', () => {
      const profileMaxOne: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/Patient-max1',
        name: 'Max1Test',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Patient',
        snapshot: {
          element: [
            {
              id: 'Patient.identifier',
              path: 'Patient.identifier',
              min: 0,
              max: '*',
              slicing: {
                discriminator: [{ type: 'value', path: 'system' }],
                rules: 'open',
                ordered: false,
              },
            } as any,
            {
              id: 'Patient.identifier:nhsNumber',
              path: 'Patient.identifier',
              sliceName: 'nhsNumber',
              min: 0,
              max: '1',
              type: [{ code: 'Identifier' }],
              pattern: { system: 'https://fhir.nhs.uk/Id/nhs-number' },
            } as any,
          ],
        },
      };

      it('errors when max=1 slice has 2 matching elements', async () => {
        const identifiers = [
          { system: 'https://fhir.nhs.uk/Id/nhs-number', value: '111' },
          { system: 'https://fhir.nhs.uk/Id/nhs-number', value: '222' },
        ];
        const issues = await validator.validateSlicing(identifiers, 'Patient.identifier', profileMaxOne);
        const maxErrors = issues.filter(i => i.code === 'profile-slice-max-cardinality');
        expect(maxErrors.length).toBeGreaterThan(0);
      });
    });
  });
});

describe("slicing-finite-applicable-minimum", () => {
  const baseUrl = 'http://hl7.org/fhir/StructureDefinition/';
  const path = 'List.entry';
  const unknown = { item: { reference: 'urn:uuid:unavailable' } };
  const known = { item: { reference: 'urn:uuid:available' } };
  function fixture(min: number, discriminator: SlicingDiscriminator = { type: 'type', path: 'item.resolve()' }, field = path): StructureDefinition {
    const target = (sliceName: string, required: number, type: string): ElementDefinition[] => [
      { id: `${field}:${sliceName}`, path: field, sliceName, min: required, max: '*', type: [{ code: 'BackboneElement' }] },
      { id: `${field}:${sliceName}.item`, path: `${field}.item`, min: 1, max: '1', type: [{ code: 'Reference', targetProfile: [`${baseUrl}${type}`] }] },
    ];
    return { resourceType: 'StructureDefinition', url: 'https://synthetic.records.example/finite-list', name: 'FiniteList', status: 'active', kind: 'resource', abstract: false, type: 'List', fhirVersion: '4.0.1',
      snapshot: { element: [{ id: 'List', path: 'List', min: 0, max: '*' },
        { id: field, path: field, min: 0, max: '*', type: [{ code: 'BackboneElement' }], slicing: { discriminator: [discriminator], rules: 'closed' } },
        ...field.split('.').slice(1, -1).map((_, index) => { const prefix = field.split('.').slice(0, index + 2).join('.'); return { id: prefix, path: prefix, min: 0, max: prefix.endsWith('.entry') ? '*' : '1', type: [{ code: prefix.endsWith('.entry') ? 'BackboneElement' : 'Reference' }] }; }),
        ...target('A', min, 'Observation'), ...target('B', 0, 'Patient')] } };
  }
  function validatorFor(definition: StructureDefinition) {
    const validator = new SlicingValidator({ valueSetLoader: { loadValueSet: async () => null } });
    validator.setTypeProfileResolver(async canonical => ({ ...definition, url: canonical, type: canonical.slice(baseUrl.length), snapshot: { element: [] } }));
    return validator;
  }
  const resolveReference = (ref: string) => ref === 'urn:uuid:available' ? { resourceType: 'Observation' } : null;
  function sourceGroup(elements: unknown[], field: string) {
    return field === path ? { resource: { resourceType: 'List', entry: elements }, instancePath: field }
      : { resource: { resourceType: 'List', entry: [{ item: { extension: elements } }] }, instancePath: 'List.entry[0].item.extension' };
  }
  async function run(definition: StructureDefinition, elements: unknown[], field = path, selectedId: string | undefined = field) {
    const context = sourceGroup(elements, field);
    return validatorFor(definition).validateSlicing(elements, field, definition, resolveReference, selectedId, 'R4', context.resource, context.instancePath);
  }
  const minimum = (issues: Awaited<ReturnType<typeof run>>) => issues.filter(i => i.code === 'profile-slice-min-cardinality');
  const issueDetails = (issue: Awaited<ReturnType<typeof run>>[number] | undefined) => typeof issue?.details === 'object' ? issue.details : undefined;
  const unresolved = (issues: Awaited<ReturnType<typeof run>>) => issues.find(i => issueDetails(i)?.validationComplete === false);

  describe('Finite minimum uses definition and complete source-group evidence', () => {
    it.each(['type', 'profile'] as const)('%s impossible min2 retains upper-bound evidence', async type => {
      const issues = await run(fixture(2, { type, path: 'item.resolve()' }), [unknown]);
      expect(minimum(issues)).toHaveLength(1);
      expect(minimum(issues)[0]).toMatchObject({ severity: 'error', ruleId: 'slice-min-A', path, target: { elementId: `${path}:A`, sliceName: 'A' }, details: { cardinalityUpperBound: 1, occurrenceCount: 1 } });
      expect(minimum(issues)[0].message).toContain('no more than 1');
      expect(minimum(issues)[0].message).not.toContain('found 0');
      expect(unresolved(issues)?.details).toMatchObject({ validationComplete: false, validationStatus: 'incomplete' });
      expect(issues.some(i => i.code === 'profile-slice-closed-unmatched')).toBe(false);
    });
    it.each(['type', 'profile'] as const)('%s feasible min1 stays unknown without a min error', async type => {
      const issues = await run(fixture(1, { type, path: 'item.resolve()' }), [unknown]);
      expect(minimum(issues)).toEqual([]); expect(unresolved(issues)).toBeDefined();
    });
    it('unavailable reference retains a finite min independently of identity', async () => {
      const issues = await run(fixture(2, { type: 'exists', path: 'item.resolve().specimen' }), [unknown]);
      expect(minimum(issues)).toHaveLength(1); expect(issueDetails(minimum(issues)[0])?.cardinalityUpperBound).toBe(1);
      expect(issueDetails(unresolved(issues))?.reason).toBe('unresolved-reference-discriminator');
    });
    it('feasible blocked metadata cannot create a false min', async () => {
      const issues = await run(fixture(1, { type: 'exists', path: 'item.resolve().specimen' }), [unknown]);
      expect(minimum(issues)).toEqual([]); expect(unresolved(issues)).toBeDefined();
    });
    it('unsliced ancestor has an independently applicable local child group', async () => {
      const field = 'List.entry.item.extension';
      const issues = await run(fixture(2, { type: 'exists', path: 'item.resolve().specimen' }, field), [unknown], field);
      expect(minimum(issues)).toHaveLength(1); expect(minimum(issues)[0].target?.elementId).toBe(`${field}:A`);
    });
    it('empty group retains the existing known zero minimum diagnostic', async () => {
      const issues = await run(fixture(1), []); expect(minimum(issues)).toHaveLength(1);
      expect(issueDetails(minimum(issues)[0])?.cardinalityUpperBound).toBeUndefined();
    });
    it('known member remains accepted', async () => { expect((await run(fixture(1), [known])).filter(i => i.severity === 'error')).toEqual([]); });
    it('duplicate referent occurrences retain known max without deduplication', async () => {
      const definition = fixture(0); definition.snapshot!.element!.find(e => e.sliceName === 'A')!.max = '1';
      const issues = await run(definition, [known, known]); expect(issues.filter(i => i.code === 'profile-slice-max-cardinality')).toHaveLength(1);
      expect(minimum(issues)).toEqual([]);
    });
    it('actual extractor carries default selected identity', async () => {
      const extracted = await extractSlicingInfo(path, fixture(2), async () => null, null);
      expect(extracted).toMatchObject({ selectedSlicingElementId: path });
    });
    it('explicit selected identity is preserved without a public override', async () => {
      const field = 'List.entry.item.extension'; const definition = fixture(2, { type: 'exists', path: 'item.resolve().specimen' }, field);
      const base = definition.snapshot!.element!.find(e => e.id === field)!; base.id = 'List.entry:A.item.extension';
      for (const e of definition.snapshot!.element!) if (e.id?.startsWith(`${field}:`)) e.id = e.id.replace(field, base.id);
      const extracted = await extractSlicingInfo(field, definition, async () => null, null, base.id);
      expect(extracted).toMatchObject({ selectedSlicingElementId: base.id });
      expect(minimum(await run(definition, [unknown], field, base.id))).toEqual([]);
    });
    it.each(['known-A', 'known-not-A', 'unknown'] as const)('conditional %s parent cannot attest child minimum from its ID', async () => {
      const field = 'List.entry.item.extension'; const definition = fixture(2, { type: 'exists', path: 'item.resolve().specimen' }, field);
      const selected = 'List.entry:A.item.extension';
      for (const e of definition.snapshot!.element!) if (e.id?.startsWith(field)) e.id = e.id.replace(field, selected);
      expect(minimum(await run(definition, [unknown], field, selected))).toEqual([]);
    });
    it('a bare selected path cannot erase an alternative conditional declaration', async () => {
      const field = 'List.entry.item.extension'; const definition = fixture(2, { type: 'exists', path: 'item.resolve().specimen' }, field);
      definition.snapshot!.element!.push({ ...definition.snapshot!.element!.find(e => e.id === field)!, id: 'List.entry:A.item.extension' });
      expect(minimum(await run(definition, [unknown], field, field))).toEqual([]);
    });
    it('conditional same-path child metadata remains opaque even without its own slicing declaration', async () => {
      const field = 'List.entry.item.extension'; const definition = fixture(2, { type: 'exists', path: 'item.resolve().specimen' }, field);
      definition.snapshot!.element!.push({ id: 'List.entry:A.item.extension:X', path: field, sliceName: 'X', min: 2, max: '*' });
      expect(minimum(await run(definition, [unknown], field, field))).toEqual([]);
    });
    it('reslicing at the selected root is outside the new finite-bound subset', async () => {
      const definition = fixture(2); definition.snapshot!.element!.find(e => e.sliceName === 'A')!.slicing = { discriminator: [{ type: 'type', path: 'item.resolve()' }], rules: 'closed' };
      expect(minimum(await run(definition, [unknown]))).toEqual([]);
    });
    it('inferred slicing cannot manufacture selected-definition evidence', async () => {
      const definition = fixture(2); delete definition.snapshot!.element!.find(e => e.id === path)!.slicing;
      const extracted = await extractSlicingInfo(path, definition, async () => null, null, path);
      expect(extracted && 'selectedSlicingElementId' in extracted ? extracted.selectedSlicingElementId : undefined).toBeUndefined();
      expect(minimum(await run(definition, [unknown]))).toEqual([]);
    });
    it('legacy injected extractor without selected evidence remains compatible and opaque', async () => {
      const definition = fixture(2);
      const validator = new SlicingValidator({ valueSetLoader: { loadValueSet: async () => null }, extractSlicingInfo: async () => ({ slicing: { discriminator: [{ type: 'exists', path: 'item.resolve().specimen' }], rules: 'closed' }, slices: [{ sliceName: 'A', path, min: 2, max: '*' }] }) });
      expect(minimum(await validator.validateSlicing([unknown], path, definition, () => null, path))).toEqual([]);
    });
    it('a differential alone does not attest a full snapshot group', async () => {
      const definition = fixture(2); definition.differential = definition.snapshot; delete definition.snapshot;
      expect(minimum(await run(definition, [unknown]))).toEqual([]);
    });

    it('a direct array without a source group stays opaque', async () => {
      const definition = fixture(2);
      const issues = await validatorFor(definition).validateSlicing([unknown], path, definition, resolveReference, path);
      expect(minimum(issues)).toEqual([]); expect(unresolved(issues)).toBeDefined();
    });
    it('a caller subset cannot claim the source collection upper bound', async () => {
      const definition = fixture(2); const elements = [unknown, unknown];
      const issues = await validatorFor(definition).validateSlicing(elements.slice(0, 1), path, definition, resolveReference, path, 'R4', { resourceType: 'List', entry: elements });
      expect(minimum(issues)).toEqual([]); expect(unresolved(issues)).toBeDefined();
    });
    it('cloned values cannot invent occurrence identity in the original source', async () => {
      const definition = fixture(2); const elements = [unknown];
      const issues = await validatorFor(definition).validateSlicing(structuredClone(elements), path, definition, resolveReference, path, 'R4', { resourceType: 'List', entry: elements });
      expect(minimum(issues)).toEqual([]);
    });
    it('a mismatched resource type cannot attest the group', async () => {
      const definition = fixture(2);
      expect(minimum(await validatorFor(definition).validateSlicing([unknown], path, definition, resolveReference, path, 'R4', { resourceType: 'Patient', entry: [unknown] }))).toEqual([]);
    });
    it('a bare selected child path cannot erase a conditional ancestor', async () => {
      const field = 'List.entry.item.extension'; const definition = fixture(2, { type: 'exists', path: 'item.resolve().specimen' }, field);
      definition.snapshot!.element!.find(e => e.id === path)!.slicing = { discriminator: [{ type: 'type', path: 'item.resolve()' }], rules: 'open' };
      definition.snapshot!.element!.push({ id: `${path}:outer`, path, sliceName: 'outer', min: 0, max: '*' });
      expect(minimum(await run(definition, [unknown], field))).toEqual([]);
    });
    it('missing ancestor metadata cannot attest unconditional applicability', async () => {
      const field = 'List.entry.item.extension'; const definition = fixture(2, { type: 'exists', path: 'item.resolve().specimen' }, field);
      definition.snapshot!.element = definition.snapshot!.element!.filter(e => e.id !== 'List.entry.item');
      expect(minimum(await run(definition, [unknown], field))).toEqual([]);
    });
    it('an unindexed projection of multiple parents is not one local group', async () => {
      const field = 'List.entry.item.extension'; const definition = fixture(2, { type: 'exists', path: 'item.resolve().specimen' }, field);
      const resource = { resourceType: 'List', entry: [{ item: { extension: [unknown] } }, { item: { extension: [unknown] } }] };
      expect(minimum(await validatorFor(definition).validateSlicing([unknown], field, definition, resolveReference, field, 'R4', resource, field))).toEqual([]);
    });
    it('a different parent cannot attest the supplied occurrence identity', async () => {
      const field = 'List.entry.item.extension'; const definition = fixture(2, { type: 'exists', path: 'item.resolve().specimen' }, field);
      const first = [unknown]; const second = [structuredClone(unknown)]; const resource = { resourceType: 'List', entry: [{ item: { extension: first } }, { item: { extension: second } }] };
      expect(minimum(await validatorFor(definition).validateSlicing(first, field, definition, resolveReference, field, 'R4', resource, 'List.entry[1].item.extension'))).toEqual([]);
    });
    it.each([['valid', 2, [known, known], [known, known], 0], ['invalid', 2, [known, known], [known], 1], ['unknown', 1, [unknown], [unknown], 0], ['mixed', 2, [known, known], [unknown], 1]] as const)('actual repeated parent caller retains %s local groups', async (_, required, first, second, expectedMin) => {
      const field = 'List.entry.item.extension'; const definition = fixture(required, { type: 'type', path: 'item.resolve()' }, field);
      const resource = { resourceType: 'List', entry: [{ item: { extension: [...first] } }, { item: { extension: [...second] } }] };
      const issues = await new ProfileSlicingValidation(validatorFor(definition)).validate({ extensionIssues: [], resource, structureDef: definition, getValueAtPath, referenceResolver: resolveReference, fhirVersion: 'R4', elementPaths: new Set([field]) });
      expect(minimum(issues)).toHaveLength(expectedMin);
      if (expectedMin) expect(minimum(issues)[0].path).toBe('List.entry[1].item.extension');
      if (second.includes(unknown)) expect(unresolved(issues)).toBeDefined();
    });
    it('a filtered caller getter cannot omit source occurrences and assert a new minimum', async () => {
      const field = 'List.entry.item.extension'; const definition = fixture(2, { type: 'type', path: 'item.resolve()' }, field);
      const resource = { resourceType: 'List', entry: [{ item: { extension: [unknown, unknown] } }] };
      const getter = (root: unknown, requested: string) => { const value = getValueAtPath(root, requested); return requested === field && Array.isArray(value) ? value.slice(0, 1) : value; };
      const issues = await new ProfileSlicingValidation(validatorFor(definition)).validate({ extensionIssues: [], resource, structureDef: definition, getValueAtPath: getter, referenceResolver: resolveReference, fhirVersion: 'R4', elementPaths: new Set([field]) });
      expect(minimum(issues)).toEqual([]); expect(unresolved(issues)).toBeDefined();
    });
    it('an absent optional unsliced parent does not create a child minimum', async () => {
      const field = 'List.entry.item.extension'; const definition = fixture(2, { type: 'type', path: 'item.resolve()' }, field);
      const issues = await new ProfileSlicingValidation(validatorFor(definition)).validate({ extensionIssues: [], resource: { resourceType: 'List', entry: [] }, structureDef: definition, getValueAtPath, referenceResolver: resolveReference, fhirVersion: 'R4', elementPaths: new Set([field]) });
      expect(minimum(issues)).toEqual([]);
    });

    it('a duplicate selected definition identity cannot attest its applicability', async () => {
      const definition = fixture(2); const base = definition.snapshot!.element!.find(e => e.id === path)!;
      definition.snapshot!.element!.push({ ...base, slicing: undefined });
      expect(minimum(await run(definition, [unknown]))).toEqual([]);
    });
    it('duplicate slice identities cannot attest an extracted minimum', async () => {
      const definition = fixture(2); const slice = definition.snapshot!.element!.find(e => e.sliceName === 'A')!;
      definition.snapshot!.element!.push({ ...slice, min: 0 });
      expect(minimum(await run(definition, [unknown]))).toEqual([]);
    });

    it.each([1.5, Number.NaN, Number.POSITIVE_INFINITY, -1, '2', 2147483648, null, undefined])('malformed external minimum %s cannot create a new finite bound', async untrustedMinimum => {
      const definition = fixture(0); const slice = definition.snapshot!.element!.find(e => e.sliceName === 'A')!;
      (slice as unknown as Record<string, unknown>).min = untrustedMinimum;
      const issues = await run(definition, [unknown]);
      expect(minimum(issues)).toEqual([]); expect(unresolved(issues)).toBeDefined();
    });
    it('injected extracted metadata cannot change the actual snapshot minimum', async () => {
      const definition = fixture(0); const elements = [unknown];
      const validator = new SlicingValidator({ valueSetLoader: { loadValueSet: async () => null }, extractSlicingInfo: async (...args) => {
        const actual = await extractSlicingInfo(...args);
        return actual ? { ...actual, selectedSlicingElementId: path, slices: actual.slices.map(slice => slice.sliceName === 'A' ? { ...slice, min: 2 } : slice) } : null;
      } });
      const issues = await validator.validateSlicing(elements, path, definition, () => null, path, 'R4', { resourceType: 'List', entry: elements });
      expect(minimum(issues)).toEqual([]); expect(unresolved(issues)).toBeDefined();
    });

    it('a definition type disagreeing with its selected snapshot root stays opaque', async () => {
      const definition = fixture(2); definition.type = 'Patient';
      const issues = await run(definition, [unknown]);
      expect(minimum(issues)).toEqual([]); expect(unresolved(issues)).toBeDefined();
    });
  });
});

describe("slicing-identifier-provenance", () => {
  const profile = testStructureDefinition({
    url: 'https://example.org/StructureDefinition/PatientNumber', version: '1.2.3', name: 'PatientNumber', type: 'Patient',
    snapshot: { element: [
      { id: 'Patient.identifier', path: 'Patient.identifier', slicing: { discriminator: [{ type: 'pattern', path: '$this' }], rules: 'open' } },
      { id: 'Patient.identifier:Patientennummer', path: 'Patient.identifier', sliceName: 'Patientennummer', min: 1, max: '1',
        patternIdentifier: { type: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/v2-0203', code: 'MR' }] } } },
    ] },
  });
  const identifier = { system: 'https://example.org/patients', value: 'DEMO-001' };
  const typedIdentifier = { ...identifier, type: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/v2-0203', code: 'MR' }] } };

  describe('patient-number slice provenance', () => {
    it('retains the versioned rule profile and slice target through applied-context attribution', async () => {
      const issues = await new SlicingValidator().validateSlicing([identifier], 'Patient.identifier', profile);
      const missing = issues.find(issue => issue.code === 'profile-slice-min-cardinality');
      expect(missing).toMatchObject({ profile: `${profile.url}|1.2.3`, details: { elementId: 'Patient.identifier:Patientennummer' } });
      expect(attachAppliedProfile(missing!, 'https://example.org/another-context').details).not.toMatchObject({ profileAttribution: 'validation-context' });
      const corrected = await new SlicingValidator().validateSlicing([typedIdentifier], 'Patient.identifier', profile);
      expect(corrected.some(issue => issue.code === 'profile-slice-min-cardinality')).toBe(false);
    });
    it('also attributes an excess matching identifier to the versioned rule profile', async () => {
      const issues = await new SlicingValidator().validateSlicing([typedIdentifier, { ...typedIdentifier, value: 'DEMO-002' }], 'Patient.identifier', profile);
      expect(issues.find(issue => issue.code === 'profile-slice-max-cardinality')).toMatchObject({ profile: `${profile.url}|1.2.3` });
    });
  });
});

describe("slicing-reference-type-discriminator", () => {
  const LUNG_BASE =
    'https://www.medizininformatik-initiative.de/fhir/ext/modul-lungenfunktion/StructureDefinition';
  const CONDITION_BASE = 'http://hl7.org/fhir/StructureDefinition/Condition';
  const OBSERVATION_BASE = 'http://hl7.org/fhir/StructureDefinition/Observation';

  interface RefSliceSpec {
    name: string;
    min: number;
    max: string;
    targetProfiles?: string[];
  }

  function buildDiagnosticReportResultProfile(
    slices: RefSliceSpec[],
    rules: 'open' | 'closed' | 'openAtEnd' = 'open',
  ): StructureDefinition {
    return {
      resourceType: 'StructureDefinition',
      url: `${LUNG_BASE}/mii-pr-lungenfunktion-test`,
      name: 'LungenfunktionTest',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'DiagnosticReport',
      snapshot: {
        element: [
          { id: 'DiagnosticReport', path: 'DiagnosticReport', min: 0, max: '*' },
          {
            id: 'DiagnosticReport.result',
            path: 'DiagnosticReport.result',
            min: 0,
            max: '*',
            slicing: {
              discriminator: [{ type: 'type', path: '$this' }],
              rules,
              ordered: false,
            },
            type: [{ code: 'Reference', targetProfile: [OBSERVATION_BASE] }],
          },
          ...slices.map(slice => ({
            id: `DiagnosticReport.result:${slice.name}`,
            path: 'DiagnosticReport.result',
            sliceName: slice.name,
            min: slice.min,
            max: slice.max,
            type: [
              {
                code: 'Reference',
                ...(slice.targetProfiles ? { targetProfile: slice.targetProfiles } : {}),
              },
            ],
          })),
        ],
      },
    } as unknown as StructureDefinition;
  }

  const bodyplethysmographieSlices: RefSliceSpec[] = [
    { name: 'BF', min: 0, max: '1', targetProfiles: [`${LUNG_BASE}/mii-pr-lungenfunktion-bf`] },
    { name: 'FEV_FVC', min: 0, max: '*', targetProfiles: [`${LUNG_BASE}/mii-pr-lungenfunktion-fev-fvc`] },
    { name: 'FEV', min: 0, max: '*', targetProfiles: [`${LUNG_BASE}/mii-pr-lungenfunktion-fev`] },
    { name: 'FVC', min: 0, max: '*', targetProfiles: [`${LUNG_BASE}/mii-pr-lungenfunktion-fvc`] },
    { name: 'IC', min: 0, max: '1', targetProfiles: [`${LUNG_BASE}/mii-pr-lungenfunktion-ic`] },
    { name: 'FRC', min: 0, max: '1', targetProfiles: [`${LUNG_BASE}/mii-pr-lungenfunktion-frc`] },
  ];

  const provokationstestSlices: RefSliceSpec[] = [
    { name: 'Dosis_Schwellwert', min: 1, max: '1', targetProfiles: [`${LUNG_BASE}/mii-pr-lungenfunktion-dosis`] },
    { name: 'Dosis_kumuliert', min: 1, max: '1', targetProfiles: [`${LUNG_BASE}/mii-pr-lungenfunktion-dosis`] },
    { name: 'FEV', min: 1, max: '*', targetProfiles: [`${LUNG_BASE}/mii-pr-lungenfunktion-fev`] },
    { name: 'PEF', min: 1, max: '*', targetProfiles: [`${LUNG_BASE}/mii-pr-lungenfunktion-pef`] },
    { name: 'R_tot', min: 1, max: '*', targetProfiles: [`${LUNG_BASE}/mii-pr-lungenfunktion-r`] },
    { name: 'sR_tot', min: 1, max: '*', targetProfiles: [`${LUNG_BASE}/mii-pr-lungenfunktion-r-spezifisch`] },
    { name: 'FRC', min: 1, max: '*', targetProfiles: [`${LUNG_BASE}/mii-pr-lungenfunktion-frc`] },
  ];

  describe('multi-Reference type:$this slicing', () => {
    const validator = new SlicingValidator({ valueSetLoader: { loadValueSet: async () => null } });

    it('does not dump 16 unresolved references into slices[0] (bodyplethysmographie BF max=1)', async () => {
      const profile = buildDiagnosticReportResultProfile(bodyplethysmographieSlices);
      const results = Array.from({ length: 16 }, (_, i) => ({ reference: `Observation/obs-${i}` }));
      const resource = { resourceType: 'DiagnosticReport', result: results };

      const issues = await validator.validateSlicing(
        results,
        'DiagnosticReport.result',
        profile,
        null,
        'DiagnosticReport.result',
        'R4',
        resource,
        'DiagnosticReport.result',
      );

      expect(issues.filter(i => i.severity === 'error' || i.severity === 'warning')).toEqual([]);
      expect(issues.some(i => i.code === 'profile-slice-max-cardinality')).toBe(false);
      expect(issues.some(i => i.code === 'profile-slice-ambiguous-match')).toBe(false);
      expect(issues.some(i => i.code === 'profile-slice-open-unmatched')).toBe(false);
      expect(issues).toContainEqual(
        expect.objectContaining({
          code: 'profile-slice-validation-incomplete',
          severity: 'information',
          details: expect.objectContaining({
            reason: 'unresolved-reference-discriminator',
            validationComplete: false,
          }),
        }),
      );
    });

    it('prevents false max=1 and 6 cascading min=1 errors on provokationstest while enforcing empty/short minima', async () => {
      const profile = buildDiagnosticReportResultProfile(provokationstestSlices);
      const results = Array.from({ length: 8 }, (_, i) => ({ reference: `Observation/obs-${i}` }));
      const resource = { resourceType: 'DiagnosticReport', result: results };

      const issues = await validator.validateSlicing(
        results,
        'DiagnosticReport.result',
        profile,
        null,
        'DiagnosticReport.result',
        'R4',
        resource,
        'DiagnosticReport.result',
      );

      expect(issues.filter(i => i.severity === 'error' || i.severity === 'warning')).toEqual([]);
      expect(issues.some(i => i.code === 'profile-slice-max-cardinality')).toBe(false);
      expect(issues.some(i => i.code === 'profile-slice-min-cardinality')).toBe(false);

      // When 0 occurrences are present, all 7 required slices must still report min cardinality errors.
      const emptyIssues = await validator.validateSlicing(
        [],
        'DiagnosticReport.result',
        profile,
        null,
        'DiagnosticReport.result',
        'R4',
        { resourceType: 'DiagnosticReport', result: [] },
        'DiagnosticReport.result',
      );
      expect(emptyIssues.filter(i => i.code === 'profile-slice-min-cardinality')).toHaveLength(7);

      // Finite impossible minimum (min=2 with only 1 occurrence) is still enforced on an attested group.
      const minTwoProfile = buildDiagnosticReportResultProfile([
        { name: 'BF', min: 2, max: '*', targetProfiles: [`${LUNG_BASE}/mii-pr-lungenfunktion-bf`] },
        { name: 'FEV', min: 0, max: '*', targetProfiles: [`${LUNG_BASE}/mii-pr-lungenfunktion-fev`] },
      ]);
      const singleRef = [{ reference: 'Observation/obs-0' }];
      const finiteIssues = await validator.validateSlicing(
        singleRef,
        'DiagnosticReport.result',
        minTwoProfile,
        null,
        'DiagnosticReport.result',
        'R4',
        { resourceType: 'DiagnosticReport', result: singleRef },
        'DiagnosticReport.result',
      );
      expect(finiteIssues).toContainEqual(
        expect.objectContaining({
          code: 'profile-slice-min-cardinality',
          details: expect.objectContaining({ sliceName: 'BF', cardinalityUpperBound: 1 }),
        }),
      );
    });

    it('disambiguates via resolved target meta.profile and enforces genuine max=1 / min=1 violations', async () => {
      const profile = buildDiagnosticReportResultProfile(bodyplethysmographieSlices);
      const targets: Record<string, unknown> = {
        'Observation/bf-1': {
          resourceType: 'Observation',
          meta: { profile: [`${LUNG_BASE}/mii-pr-lungenfunktion-bf|2027.0.0-ballot.rc2`] },
        },
        'Observation/bf-2': {
          resourceType: 'Observation',
          meta: { profile: [`${LUNG_BASE}/mii-pr-lungenfunktion-bf`] },
        },
        'Observation/fev-1': {
          resourceType: 'Observation',
          meta: { profile: [`${LUNG_BASE}/mii-pr-lungenfunktion-fev`] },
        },
      };
      const resolver = (ref: string) => targets[ref] ?? null;

      const validIssues = await validator.validateSlicing(
        [{ reference: 'Observation/bf-1' }, { reference: 'Observation/fev-1' }],
        'DiagnosticReport.result',
        profile,
        resolver,
      );
      expect(validIssues).toEqual([]);

      const duplicateBfIssues = await validator.validateSlicing(
        [{ reference: 'Observation/bf-1' }, { reference: 'Observation/bf-2' }],
        'DiagnosticReport.result',
        profile,
        resolver,
      );
      expect(duplicateBfIssues).toContainEqual(
        expect.objectContaining({
          code: 'profile-slice-max-cardinality',
          details: expect.objectContaining({ sliceName: 'BF', max: '1', actual: 2 }),
        }),
      );
    });

    it('leaves resolved targets without distinguishing meta.profile or with shared targetProfile unverified rather than dumping into slices[0]', async () => {
      const profile = buildDiagnosticReportResultProfile(provokationstestSlices);
      const bareResolver = () => ({ resourceType: 'Observation' });
      const bareIssues = await validator.validateSlicing(
        [{ reference: 'Observation/1' }, { reference: 'Observation/2' }],
        'DiagnosticReport.result',
        profile,
        bareResolver,
      );
      expect(bareIssues.filter(i => i.severity === 'error')).toEqual([]);
      expect(bareIssues).toContainEqual(
        expect.objectContaining({
          code: 'profile-slice-validation-incomplete',
          severity: 'information',
          details: expect.objectContaining({ reason: 'unverified-target-type', validationComplete: false }),
        }),
      );

      const sharedDosisResolver = () => ({
        resourceType: 'Observation',
        meta: { profile: [`${LUNG_BASE}/mii-pr-lungenfunktion-dosis`] },
      });
      const sharedIssues = await validator.validateSlicing(
        [{ reference: 'Observation/d1' }, { reference: 'Observation/d2' }],
        'DiagnosticReport.result',
        profile,
        sharedDosisResolver,
      );
      expect(sharedIssues.some(i => i.code === 'profile-slice-max-cardinality')).toBe(false);
      expect(sharedIssues).toContainEqual(
        expect.objectContaining({
          code: 'profile-slice-validation-incomplete',
          severity: 'information',
          details: expect.objectContaining({ reason: 'unverified-target-type', validationComplete: false }),
        }),
      );
    });

    it('disambiguates Reference slices by base target resource type without needing a resolver', async () => {
      const profile = buildDiagnosticReportResultProfile(
        [
          { name: 'conditionResult', min: 1, max: '1', targetProfiles: [CONDITION_BASE] },
          { name: 'observationResult', min: 1, max: '*', targetProfiles: [OBSERVATION_BASE] },
        ],
        'closed',
      );

      const validIssues = await validator.validateSlicing(
        [
          { reference: 'https://fhir.example.org/r4/Condition/c1/_history/2' },
          { reference: 'Observation/o1' },
        ],
        'DiagnosticReport.result',
        profile,
        null,
      );
      expect(validIssues).toEqual([]);

      const typeHintIssues = await validator.validateSlicing(
        [
          { type: 'Condition', display: 'Diagnosis' },
          { type: OBSERVATION_BASE, display: 'Lab' },
        ],
        'DiagnosticReport.result',
        profile,
        null,
      );
      expect(typeHintIssues).toEqual([]);

      const violationIssues = await validator.validateSlicing(
        [{ reference: 'Condition/c1' }, { reference: 'Condition/c2' }],
        'DiagnosticReport.result',
        profile,
        null,
      );
      expect(violationIssues).toContainEqual(
        expect.objectContaining({
          code: 'profile-slice-max-cardinality',
          details: expect.objectContaining({ sliceName: 'conditionResult', max: '1', actual: 2 }),
        }),
      );
      expect(violationIssues).toContainEqual(
        expect.objectContaining({
          code: 'profile-slice-min-cardinality',
          details: expect.objectContaining({ sliceName: 'observationResult', min: 1, actual: 0 }),
        }),
      );

      const unmatchedIssues = await validator.validateSlicing(
        [{ reference: 'Condition/c1' }, { reference: 'Observation/o1' }, { reference: 'Patient/p1' }],
        'DiagnosticReport.result',
        profile,
        null,
      );
      expect(unmatchedIssues).toContainEqual(
        expect.objectContaining({ code: 'profile-slice-closed-unmatched' }),
      );
    });

    it('preserves genuine single-Reference-slice min/max cardinality enforcement', async () => {
      const singleSliceProfile = buildDiagnosticReportResultProfile([
        { name: 'onlyObservation', min: 1, max: '1', targetProfiles: [`${LUNG_BASE}/mii-pr-lungenfunktion-bf`] },
      ]);

      const maxIssues = await validator.validateSlicing(
        [{ reference: 'Observation/1' }, { reference: 'Observation/2' }],
        'DiagnosticReport.result',
        singleSliceProfile,
        null,
      );
      expect(maxIssues).toContainEqual(
        expect.objectContaining({
          code: 'profile-slice-max-cardinality',
          details: expect.objectContaining({ sliceName: 'onlyObservation', max: '1', actual: 2 }),
        }),
      );

      const minIssues = await validator.validateSlicing([], 'DiagnosticReport.result', singleSliceProfile, null);
      expect(minIssues).toContainEqual(
        expect.objectContaining({
          code: 'profile-slice-min-cardinality',
          details: expect.objectContaining({ sliceName: 'onlyObservation', min: 1, actual: 0 }),
        }),
      );
    });

    it('returns unknown (not slices[0]) from policy helpers for undecidable multi-Reference type:$this slices', () => {
      const slices: SliceDefinition[] = [
        {
          sliceName: 'BF',
          path: 'DiagnosticReport.result',
          min: 0,
          max: '1',
          type: [{ code: 'Reference', targetProfile: [`${LUNG_BASE}/mii-pr-lungenfunktion-bf`] }],
        },
        {
          sliceName: 'FEV',
          path: 'DiagnosticReport.result',
          min: 0,
          max: '*',
          type: [{ code: 'Reference', targetProfile: [`${LUNG_BASE}/mii-pr-lungenfunktion-fev`] }],
        },
      ];
      const slicing = { discriminator: [{ type: 'type' as const, path: '$this' }], rules: 'open' as const };
      const element = { reference: 'Observation/1' };

      expect(assessReferenceTypeElementMatch(element, slices, slicing, null)).toEqual({
        state: 'unknown',
        slice: null,
        hasUnresolvedCodeMetadata: false,
        unknownSlices: slices,
      });
      expect(matchElementToSlice(element, slices, slicing, null)).toBeNull();
      expect(assessElementSliceMembership(element, slices, slicing, null).state).toBe('unknown');
    });
  });
});
