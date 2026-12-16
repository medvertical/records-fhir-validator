import { describe, expect, it } from 'vitest';
import type { StructureDefinition } from '../../core/structure-definition-types';
import { normalizeDiscriminatorPath } from '../slice-discriminator-path';
import { extractSlicingInfo } from '../slice-info-extractor';
import { matchDiscriminator } from '../slice-discriminator-matcher';
import { SlicingValidator } from '../slicing-validator';
import { codingMatchesBindingCodes, matchesPattern } from '../slice-utils';
import type { SliceDefinition } from '../slice-types';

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
