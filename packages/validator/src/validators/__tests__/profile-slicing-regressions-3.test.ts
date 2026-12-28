import contracts from '../__fixtures__/resolved-type-singleton-contracts.json';
import metadata from '../__fixtures__/slicing-exists-mii-document-metadata.json';
import type { ValidationIssue } from '@records-fhir/validation-types';
import { describe, expect, it, vi } from 'vitest';
import { createBundleEntryDiscriminatedProfileResolver } from '../../core/bundle-entry-slice-definitions';
import { ProfileSlicingValidation } from '../../core/executors/profile-slicing-validation.js';
import type { MultiAspectDeps } from '../../core/multi-aspect-bundle-entry-validation.js';
import { createProfileConformanceCheck, projectSemanticAspectResult, resolveSemanticAspectPlan } from '../../core/multi-aspect-profile-conformance.js';
import type { ElementDefinition, SlicingDefinition, SlicingDiscriminator, StructureDefinition } from '../../core/structure-definition-types.js';
import { dedupeIssues, getValueAtPath, type ValidateOneFn } from '../../core/validation-utils.js';
import { testStructureDefinition } from './slicing-test-builders.js';
import type { ProfileConformanceVerdict } from '../fhirpath-as-operator-rewrite.js';
import { SDFHIRPathExecutor } from '../sd-fhirpath-executor.js';
import { datatypeConformingSlices, partialDatatypeMembership, prepareDatatypeProfileConformance, prepareResourceProfileConformance, withSliceInstanceEvidence } from '../slice-datatype-conformance.js';
import { prepareSliceProfileTypes } from '../slice-discriminator-constraints.js';
import { evaluateSliceFhirPathFunction, matchDiscriminator, sliceHasDiscriminatorEvidence } from '../slice-fhirpath-function.js';
import { extractSlicingInfo } from '../slice-info-extractor';
import { declaredProfileAncestryContains, prepareDeclaredProfileAncestry } from '../slice-info-inheritance';
import { prepareResolvedTypeEvidence } from '../slice-info-input.js';
import type { SliceDefinition } from '../slice-preparation-scope.js';
import { matchTypeDiscriminator } from '../slice-type-discriminator';
import { codingMatchesBindingCodes, matchesPattern } from '../slice-utils.js';
import { prepareValidatedProfileConformance } from '../slice-validated-conformance.js';
import { validateSliceContentConstraints } from '../slicing-content-rules';
import { referenceDiscriminatorCouldNotBeResolved } from '../slicing-match-policy.js';
import { assessSlicingVerifiability, validateSlicingMatchSet } from '../slicing-resolved-validation.js';
import { SlicingValidator } from '../slicing-validator.js';
import { validateUriFormat } from '../uri-format-validator.js';

describe("slice-fhirpath-function", () => {
  const SLICE_PROFILE_URL = 'http://hl7.org/fhir/test/StructureDefinition/slice-profile';

  function makeTelecomSliceProfile(): StructureDefinition {
    return {
      resourceType: 'StructureDefinition',
      url: SLICE_PROFILE_URL,
      name: 'SliceTestProfile',
      status: 'draft',
      kind: 'resource',
      abstract: false,
      type: 'Patient',
      snapshot: {
        element: [
          { id: 'Patient', path: 'Patient', min: 0, max: '*' },
          {
            id: 'Patient.telecom',
            path: 'Patient.telecom',
            min: 0,
            max: '*',
            slicing: {
              discriminator: [{ type: 'value', path: 'system' }],
              rules: 'open',
            },
            constraint: [
              {
                key: 'spt-1',
                severity: 'error',
                human: 'Phone numbers must have a use',
                expression: "slice(%profile, 'phone').all(use.exists())",
              },
            ],
          },
          { id: 'Patient.telecom:phone', path: 'Patient.telecom', sliceName: 'phone', min: 0, max: '*' },
          { id: 'Patient.telecom:phone.system', path: 'Patient.telecom.system', min: 0, max: '1', fixedCode: 'phone' } as never,
          { id: 'Patient.telecom:email', path: 'Patient.telecom', sliceName: 'email', min: 0, max: '*' },
          { id: 'Patient.telecom:email.system', path: 'Patient.telecom.system', min: 0, max: '1', fixedCode: 'email' } as never,
        ],
      },
    };
  }

  describe('FHIRPath slice(%profile, name) and canonical trailing-pipe rules', () => {
    it('filters items matching the named slice in evaluateSliceFhirPathFunction', () => {
      const profile = makeTelecomSliceProfile();
      const telecom = [
        { system: 'phone', value: '+1 555 111 1111', use: 'home' },
        { system: 'email', value: 'one@one.com' },
        { system: 'phone', value: '+1 555 222 2222' },
      ];

      const phoneItems = evaluateSliceFhirPathFunction(
        telecom,
        SLICE_PROFILE_URL,
        'phone',
        { structureDef: profile },
        'Patient.telecom[0]',
      );
      expect(phoneItems).toEqual([telecom[0], telecom[2]]);

      expect(
        evaluateSliceFhirPathFunction(telecom, 'http://example.org/other', 'phone', { structureDef: profile }),
      ).toEqual([]);
    });

    it('disambiguates identical slice names across distinct element paths using elementPath', () => {
      const profile: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/sd/dual-slice',
        name: 'DualSlice',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Patient',
        snapshot: {
          element: [
            { id: 'Patient', path: 'Patient', min: 0, max: '*' },
            {
              id: 'Patient.telecom',
              path: 'Patient.telecom',
              slicing: { discriminator: [{ type: 'value', path: 'system' }], rules: 'open' },
            },
            { id: 'Patient.telecom:primary', path: 'Patient.telecom', sliceName: 'primary' },
            { id: 'Patient.telecom:primary.system', path: 'Patient.telecom.system', fixedCode: 'phone' } as never,
            {
              id: 'Patient.contact.telecom',
              path: 'Patient.contact.telecom',
              slicing: { discriminator: [{ type: 'value', path: 'system' }], rules: 'open' },
            },
            { id: 'Patient.contact.telecom:primary', path: 'Patient.contact.telecom', sliceName: 'primary' },
            { id: 'Patient.contact.telecom:primary.system', path: 'Patient.contact.telecom.system', fixedCode: 'email' } as never,
          ],
        },
      };
      const emailEntry = { system: 'email', value: 'a@b.test' };
      expect(
        evaluateSliceFhirPathFunction([emailEntry], profile.url, 'primary', { structureDef: profile }, 'Patient.telecom[0]'),
      ).toEqual([]);
      expect(
        evaluateSliceFhirPathFunction([emailEntry], profile.url, 'primary', { structureDef: profile }, 'Patient.contact[0].telecom[0]'),
      ).toEqual([emailEntry]);
    });

    it('reports constraint violation only on phone telecom missing use via SDFHIRPathExecutor', async () => {
      const executor = new SDFHIRPathExecutor();
      const patient = {
        resourceType: 'Patient',
        id: 'slice-instance',
        telecom: [
          { system: 'phone', value: '+1 555 111 1111', use: 'home' },
          { system: 'email', value: 'one@one.com' },
          { system: 'phone', value: '+1 555 222 2222' },
          { system: 'email', value: 'two@two.com', use: 'home' },
        ],
      };

      const issues = await executor.execute({
        resource: patient,
        resourceType: 'Patient',
        structureDef: makeTelecomSliceProfile(),
        fhirVersion: 'R5',
      });

      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({
        severity: 'error',
        path: 'Patient.telecom[2]',
        message: 'Phone numbers must have a use',
      });
    });

    it('rejects canonical URLs ending in "|" while accepting versioned canonicals', () => {
      const issue = validateUriFormat(
        'http://somewhere.org/fhir/uv/myig-data/ImplementationGuide/example|',
        'ImplementationGuide.dependsOn[0].uri',
        'ImplementationGuide',
        undefined,
        'canonical',
      );
      expect(issue).toMatchObject({
        severity: 'error',
        code: 'business-rule-canonical-trailing-pipe',
        path: 'ImplementationGuide.dependsOn[0].uri',
        message: "The canonical URL cannot end in '|'",
      });

      expect(
        validateUriFormat(
          'http://somewhere.org/fhir/uv/myig-data/ImplementationGuide/example|1.0.0',
          'ImplementationGuide.dependsOn[0].uri',
          'ImplementationGuide',
          undefined,
          'canonical',
        ),
      ).toBeNull();
    });
  });
});

describe("slice-profile-ancestry", () => {
  const MINIMAL_FOLDER = 'https://profiles.ihe.net/ITI/MHD/StructureDefinition/IHE.MHD.Minimal.Folder';
  const COMPREHENSIVE_FOLDER = 'https://profiles.ihe.net/ITI/MHD/StructureDefinition/IHE.MHD.Comprehensive.Folder';
  const MHD_LIST = 'https://profiles.ihe.net/ITI/MHD/StructureDefinition/IHE.MHD.List';

  const baseByUrl: Record<string, string> = {
    [COMPREHENSIVE_FOLDER]: MINIMAL_FOLDER,
    [MINIMAL_FOLDER]: MHD_LIST,
    [MHD_LIST]: 'http://hl7.org/fhir/StructureDefinition/List',
  };

  const resolveProfile = async (url: string) => {
    const baseDefinition = baseByUrl[url];
    return baseDefinition ? { baseDefinition } : null;
  };

  const slicing: SlicingDefinition = {
    discriminator: [
      { type: 'profile', path: 'resource' },
      { type: 'value', path: 'request.method' },
    ],
    rules: 'closed',
  };

  // MHD Comprehensive.ProvideBundle requires Minimal.Folder on the Folders
  // slice while its examples declare the derived Comprehensive.Folder; a
  // derived profile conforms to its base, so the slice must match.
  const foldersSlice: SliceDefinition = {
    sliceName: 'Folders',
    path: 'Bundle.entry',
    min: 0,
    max: '*',
    discriminator: slicing.discriminator,
    childTypes: new Map([
      ['resource', [{ code: 'List', profile: [MINIMAL_FOLDER] }]],
    ]),
  };

  function folderEntry(profile: string): Record<string, unknown> {
    return {
      resource: {
        resourceType: 'List',
        meta: { profile: [profile] },
        status: 'current',
        mode: 'working',
      },
      request: { method: 'POST', url: 'List' },
    };
  }

  describe('prepareDeclaredProfileAncestry', () => {
    it('lets a declared derived profile match a slice requiring its base', async () => {
      const entry = folderEntry(COMPREHENSIVE_FOLDER);
      await prepareDeclaredProfileAncestry([entry], slicing, resolveProfile);

      expect(declaredProfileAncestryContains(entry.resource, [MINIMAL_FOLDER])).toBe(true);
      expect(matchDiscriminator(
        entry,
        foldersSlice,
        { type: 'profile', path: 'resource' },
        null,
        matchesPattern,
        codingMatchesBindingCodes,
        [foldersSlice],
      )).toBe(true);
    });

    it('does not match profiles outside the declared derivation chain', async () => {
      const entry = folderEntry('https://example.org/fhir/StructureDefinition/UnrelatedList');
      await prepareDeclaredProfileAncestry([entry], slicing, resolveProfile);

      expect(declaredProfileAncestryContains(entry.resource, [MINIMAL_FOLDER])).toBe(false);
      expect(matchDiscriminator(
        entry,
        foldersSlice,
        { type: 'profile', path: 'resource' },
        null,
        matchesPattern,
        codingMatchesBindingCodes,
        [foldersSlice],
      )).toBe(false);
    });

    it('leaves matching unchanged when no resolver is available', async () => {
      const entry = folderEntry(COMPREHENSIVE_FOLDER);
      await prepareDeclaredProfileAncestry([entry], slicing, null);

      expect(matchDiscriminator(
        entry,
        foldersSlice,
        { type: 'profile', path: 'resource' },
        null,
        matchesPattern,
        codingMatchesBindingCodes,
        [foldersSlice],
      )).toBe(false);
    });

    it('terminates on cyclic baseDefinition chains', async () => {
      const cyclicResolver = async (url: string) => (
        url.endsWith('A')
          ? { baseDefinition: url.slice(0, -1) + 'B' }
          : { baseDefinition: url.slice(0, -1) + 'A' }
      );
      const entry = folderEntry('https://example.org/fhir/StructureDefinition/CycleA');
      await prepareDeclaredProfileAncestry([entry], slicing, cyclicResolver);

      expect(declaredProfileAncestryContains(entry.resource, [MINIMAL_FOLDER])).toBe(false);
    });
  });
});

describe("slice-profile-conformance-context", () => {
  type Profile = Pick<StructureDefinition, 'type' | 'snapshot'>;
  const canonical = 'http://fhir.ch/ig/ch-epr-fhir/StructureDefinition/ch-epr-fhir-humanname';
  const byProfile: SlicingDefinition = { discriminator: [{ type: 'profile', path: '$this' }], rules: 'closed' };
  const nameSlice: SliceDefinition = { sliceName: 'HumanName', path: 'Patient.name', min: 1, max: '1', type: [{ code: 'HumanName', profile: [canonical] }] };
  const nameValue = () => ({ family: 'Muster', given: ['Franz'] });
  const constraint = (expression: string) => [{ key: 'owned-context-1', severity: 'error' as const, expression }];
  const nameProfile = (expression: string): Profile => ({ type: 'HumanName', snapshot: { element: [
    { id: 'HumanName', path: 'HumanName', constraint: constraint(expression) },
  ] } });
  const resolve = (profile: Profile) => async () => profile;
  const nameState = (value: unknown) => {
    const partial = partialDatatypeMembership(value);
    return partial ? partial.get('HumanName') : datatypeConformingSlices(value)?.has('HumanName');
  };
  const listCanonical = 'https://profiles.ihe.net/ITI/MHD/StructureDefinition/IHE.MHD.Comprehensive.SubmissionSet';
  const listSlice: SliceDefinition = { sliceName: 'SubmissionSet', path: 'Parameters.parameter', min: 1, max: '1', childTypes: new Map([
    ['resource', [{ code: 'List', profile: [listCanonical] }]],
  ]) };
  const listEntry = () => ({ resource: { resourceType: 'List', code: { coding: [{ code: 'submissionset' }] } } });
  const listProfile = (expression: string): Profile => ({ type: 'List', snapshot: { element: [
    { id: 'List', path: 'List', constraint: constraint(expression) },
    { id: 'List.code', path: 'List.code', min: 1, max: '1', patternCodeableConcept: { coding: [{ code: 'submissionset' }] } },
  ] } });
  const fullProfile = (url: string, profile: Profile, family: 'R4' | 'R5' = 'R4'): StructureDefinition => ({
    resourceType: 'StructureDefinition', url, name: 'ContextControl', status: 'active', kind: 'complex-type', abstract: false,
    fhirVersion: family === 'R4' ? '4.0.1' : '5.0.0', ...profile,
  });

  describe('profile prepass receives the actual FHIR version and resource context', () => {
    it.each([
      ['resource', { resourceType: 'Patient', gender: 'other' }, true],
      ['resource', { resourceType: 'Patient', gender: 'male' }, false],
      ['resource', undefined, undefined],
      ['rootResource', { resourceType: 'Patient', gender: 'other' }, true],
      ['rootResource', { resourceType: 'Patient', gender: 'male' }, false],
      ['rootResource', undefined, undefined],
    ] as const)('keeps datatype %s with supplied root %j as P/N/U', async (variable, rootResource, expected) => {
      const value = nameValue();
      await withSliceInstanceEvidence(async () => {
        await prepareDatatypeProfileConformance([value], [nameSlice], byProfile,
          resolve(nameProfile(`%${variable}.where(gender='other').exists()`)), { fhirVersion: 'R4', rootResource });
        expect(nameState(value)).toBe(expected);
        if (expected === undefined) {
          expect(datatypeConformingSlices(value)).toBeUndefined();
          expect(partialDatatypeMembership(value)!.has('HumanName')).toBe(true);
        }
      });
    });

    it('does not bind a malformed supplied context as a FHIR resource', async () => {
      const value = nameValue();
      await withSliceInstanceEvidence(async () => {
        await prepareDatatypeProfileConformance([value], [nameSlice], byProfile,
          resolve(nameProfile("%resource.gender='other'")), { fhirVersion: 'R4', rootResource: { gender: 'other' } });
        expect(partialDatatypeMembership(value)!.has('HumanName')).toBe(true);
        expect(nameState(value)).toBeUndefined();
      });
    });

    it.each([
      ["%resource.resourceType='List'", { resourceType: 'Parameters' }, true],
      ["%resource.resourceType='List'", undefined, true],
      ["%rootResource.resourceType='Parameters'", { resourceType: 'Parameters' }, true],
      ["%rootResource.resourceType='Parameters'", { resourceType: 'Bundle' }, false],
      ["%rootResource.resourceType='List'", undefined, undefined],
    ] as const)('binds embedded %s only from actual context %j', async (expression, rootResource, expected) => {
      const entry = listEntry();
      await withSliceInstanceEvidence(async () => {
        await prepareResourceProfileConformance([entry], [listSlice], 'resource', resolve(listProfile(expression)), { fhirVersion: 'R4', rootResource });
        const membership = datatypeConformingSlices(entry.resource);
        if (expected === undefined) expect(membership).toBeUndefined();
        else { expect(membership).toBeDefined(); expect(membership!.has('SubmissionSet')).toBe(expected); }
      });
    });

    it.each(['R4', 'R5'] as const)('uses the actual %s Encounter.class model through prepareSliceProfileTypes', async fhirVersion => {
      const encounterCanonical = 'https://example.test/StructureDefinition/DerivedEncounter';
      const slice: SliceDefinition = { sliceName: 'Encounter', path: 'Bundle.entry', min: 1, max: '1', childTypes: new Map([
        ['resource', [{ code: 'Encounter', profile: [encounterCanonical] }]],
      ]) };
      const entry = { resource: { resourceType: 'Encounter', class: [{ coding: [{ code: 'IMP' }] }] } };
      const profile: Profile = { type: 'Encounter', snapshot: { element: [{ id: 'Encounter', path: 'Encounter',
        constraint: constraint('class.ofType(CodeableConcept).exists()'),
      }] } };
      await withSliceInstanceEvidence(async () => {
        await prepareSliceProfileTypes([entry], [slice], { discriminator: [{ type: 'profile', path: 'resource' }], rules: 'closed' },
          resolve(profile), { fhirVersion, rootResource: { resourceType: 'Bundle', entry: [entry] } });
        expect(datatypeConformingSlices(entry.resource)).toBeDefined();
        expect(datatypeConformingSlices(entry.resource)!.has('Encounter')).toBe(fhirVersion === 'R5');
      });
    });

    it.each([
      ['P', { resourceType: 'Patient', gender: 'other' }, false, false],
      ['N', { resourceType: 'Patient', gender: 'male' }, true, false],
      ['U', undefined, false, true],
    ] as const)('forwards actual caller context through SlicingValidator as %s', async (_state, rootResource, negative, incomplete) => {
      const profile: StructureDefinition = { resourceType: 'StructureDefinition', url: 'https://example.test/StructureDefinition/AlternativeSource',
        name: 'NameContextHost', status: 'active', kind: 'resource', abstract: false, type: 'Patient', snapshot: { element: [
          { id: 'Patient', path: 'Patient' },
          { id: 'Patient.name', path: 'Patient.name', min: 0, max: '*', type: [{ code: 'HumanName' }], slicing: byProfile },
          { id: 'Patient.name:HumanName', path: 'Patient.name', sliceName: 'HumanName', min: 1, max: '1',
            type: [{ code: 'HumanName', profile: [canonical] }] },
        ] } };
      const validator = new SlicingValidator({ valueSetLoader: { loadValueSet: async () => null } });
      validator.setTypeProfileResolver(async () => fullProfile(canonical, nameProfile("%resource.where(gender='other').exists()")));
      const value = nameValue();
      const containing = rootResource ? { ...rootResource, name: [value] } : undefined;
      const issues = await validator.validateSlicing([value], 'Patient.name', profile, null, 'Patient.name', 'R4', containing);
      expect(issues.some(issue => issue.code === 'profile-slice-min-cardinality')).toBe(negative);
      expect(issues.some(issue => issue.code === 'profile-slice-closed-unmatched')).toBe(negative);
      expect(issues.some(issue => typeof issue.details === 'object' && issue.details?.validationComplete === false)).toBe(incomplete);
      expect(issues.some(issue => issue.code === 'profile-constraint-violation')).toBe(false);
    });

    it.each(['R4', 'R5'] as const)('forwards request %s from SlicingValidator to the resource model', async fhirVersion => {
      const targetCanonical = 'https://example.test/StructureDefinition/DerivedEncounter';
      const slicing: SlicingDefinition = { discriminator: [{ type: 'profile', path: 'resource' }], rules: 'closed' };
      const host: StructureDefinition = { resourceType: 'StructureDefinition', url: 'https://example.test/StructureDefinition/AlternativeSource',
        name: 'EncounterContextHost', status: 'active', kind: 'resource', abstract: false, type: 'Bundle', snapshot: { element: [
          { id: 'Bundle', path: 'Bundle' },
          { id: 'Bundle.entry', path: 'Bundle.entry', min: 0, max: '*', type: [{ code: 'BackboneElement' }], slicing },
          { id: 'Bundle.entry:Encounter', path: 'Bundle.entry', sliceName: 'Encounter', min: 1, max: '1', type: [{ code: 'BackboneElement' }] },
          { id: 'Bundle.entry:Encounter.resource', path: 'Bundle.entry.resource', min: 1, max: '1', type: [{ code: 'Encounter', profile: [targetCanonical] }] },
        ] } };
      const entry = { resource: { resourceType: 'Encounter', class: [{ coding: [{ code: 'IMP' }] }] } };
      const target = { ...fullProfile(targetCanonical, { type: 'Encounter', snapshot: { element: [{
        id: 'Encounter', path: 'Encounter', constraint: constraint('class.ofType(CodeableConcept).exists()'),
      }] } }, fhirVersion), kind: 'resource' as const };
      const validator = new SlicingValidator({ valueSetLoader: { loadValueSet: async () => null } });
      validator.setTypeProfileResolver(async () => target);
      const issues = await validator.validateSlicing([entry], 'Bundle.entry', host, null, 'Bundle.entry', fhirVersion, { resourceType: 'Bundle', entry: [entry] });
      expect(issues.some(issue => issue.code === 'profile-slice-min-cardinality')).toBe(fhirVersion === 'R4');
      expect(issues.some(issue => issue.code === 'profile-slice-closed-unmatched')).toBe(fhirVersion === 'R4');
      expect(issues.some(issue => typeof issue.details === 'object' && issue.details?.validationComplete === false)).toBe(false);
    });
  });
});

describe("slice-profile-invariant-conformance", () => {
  type Profile = Pick<StructureDefinition, 'type' | 'snapshot'>;
  const byProfile: SlicingDefinition = { discriminator: [{ type: 'profile', path: '$this' }], rules: 'closed' };
  const resourceSlicing: SlicingDefinition = { discriminator: [{ type: 'profile', path: 'resource' }], rules: 'closed' };
  const datatypeSlice = (sliceName: string, type: string, ...profiles: string[]): SliceDefinition => ({
    sliceName, path: type === 'HumanName' ? 'Patient.name' : 'MedicationStatement.dosage', min: 0, max: '*', type: [{ code: type, profile: profiles }],
  });
  const listSlice = (sliceName: string, ...profiles: string[]): SliceDefinition => ({
    sliceName, path: 'Bundle.entry', min: 0, max: '*', childTypes: new Map([['resource', [{ code: 'List', profile: profiles }]]]),
  });
  const rootConstraint = (expression: string) => [{ key: 'owned-root-1', severity: 'error' as const, expression }];
  const listProfile = (code: string, expression?: string): Profile => ({ type: 'List', snapshot: { element: [
    { id: 'List', path: 'List', ...(expression ? { constraint: rootConstraint(expression) } : {}) },
    { id: 'List.code', path: 'List.code', min: 1, max: '1', patternCodeableConcept: { coding: [{ code }] } },
  ] } });
  const submissionEntry = () => ({ resource: { resourceType: 'List', code: { coding: [{
    system: 'https://profiles.ihe.net/ITI/MHD/CodeSystem/MHDlistTypes', code: 'submissionset',
  }] } } });
  const resolve = (profiles: Record<string, Profile>) => async (url: string) => profiles[url] ?? null;
  const matched = (value: unknown, slices: SliceDefinition[], slicing: SlicingDefinition) => slices.filter(slice =>
    matchDiscriminator(value, slice, slicing.discriminator![0], null, matchesPattern, codingMatchesBindingCodes, slices))
    .map(slice => slice.sliceName);

  describe("profile conformance keeps each alternative's constraints and invariants together", () => {
    it('joins constraints and invariants from the same CH eMed datatype alternative', async () => {
      const EMED = 'http://fhir.ch/ig/ch-emed/StructureDefinition/';
      const base = `${EMED}ch-emed-dosage`;
      const split = `${EMED}ch-emed-dosage-split`;
      const profiles: Record<string, Profile> = {
        [base]: { type: 'Dosage', snapshot: { element: [
          { id: 'Dosage', path: 'Dosage' },
          { id: 'Dosage.sequence', path: 'Dosage.sequence', min: 0, max: '1', constraint: [{
            key: 'ch-dosage-1', severity: 'error', expression: '$this.count() = 0 or $this = 1',
          }] },
        ] } },
        [split]: { type: 'Dosage', snapshot: { element: [
          { id: 'Dosage', path: 'Dosage' },
          { id: 'Dosage.sequence', path: 'Dosage.sequence', min: 1, max: '1' },
          { id: 'Dosage.route', path: 'Dosage.route', min: 0, max: '0' },
        ] } },
      };
      const slices = [datatypeSlice('owned', 'Dosage', base, split), datatypeSlice('base', 'Dosage', base)];
      const value = { sequence: 2, route: { text: 'oral' }, doseAndRate: [{ doseQuantity: { value: 1 } }] };
      await withSliceInstanceEvidence(async () => {
        await prepareDatatypeProfileConformance([value], slices, byProfile, resolve(profiles));
        expect([...datatypeConformingSlices(value)!]).toEqual([]);
        expect(matched(value, slices, byProfile)).toEqual([]);
      });
    });

    it.each(['single', 'all-rejected'] as const)('requires the root invariant for %s resource candidates', async scenario => {
      const canonical = 'https://profiles.ihe.net/ITI/MHD/StructureDefinition/IHE.MHD.Comprehensive.SubmissionSet';
      const slices = [listSlice('SubmissionSet', canonical), ...(scenario === 'all-rejected' ? [listSlice('OtherSubmissionSet', canonical)] : [])];
      const entry = submissionEntry();
      await withSliceInstanceEvidence(async () => {
        await prepareSliceProfileTypes([entry], slices, resourceSlicing, resolve({ [canonical]: listProfile('submissionset', 'false') }));
        expect(datatypeConformingSlices(entry.resource), 'readable matching type must decide root invariant rejection').toBeDefined();
        expect([...datatypeConformingSlices(entry.resource)!]).toEqual([]);
        expect(matched(entry, slices, resourceSlicing)).toEqual([]);
      });
    });

    it('keeps an accepted resource root invariant positive', async () => {
      const canonical = 'https://profiles.ihe.net/ITI/MHD/StructureDefinition/IHE.MHD.Comprehensive.SubmissionSet';
      const slices = [listSlice('SubmissionSet', canonical)];
      const entry = submissionEntry();
      await withSliceInstanceEvidence(async () => {
        await prepareSliceProfileTypes([entry], slices, resourceSlicing, resolve({ [canonical]: listProfile('submissionset', 'true') }));
        expect([...datatypeConformingSlices(entry.resource)!]).toEqual(['SubmissionSet']);
        expect(matched(entry, slices, resourceSlicing)).toEqual(['SubmissionSet']);
      });
    });

    it('joins constraints and invariants from the same MHD resource alternative', async () => {
      const MHD = 'https://profiles.ihe.net/ITI/MHD/StructureDefinition/';
      const submission = `${MHD}IHE.MHD.Comprehensive.SubmissionSet`;
      const folder = `${MHD}IHE.MHD.Minimal.Folder`;
      const slices = [listSlice('owned', submission, folder), listSlice('base', submission)];
      const entry = submissionEntry();
      await withSliceInstanceEvidence(async () => {
        await prepareResourceProfileConformance([entry], slices, 'resource', resolve({
          [submission]: listProfile('submissionset', 'false'), [folder]: listProfile('folder', 'true'),
        }));
        expect([...datatypeConformingSlices(entry.resource)!]).toEqual([]);
        expect(matched(entry, slices, resourceSlicing)).toEqual([]);
      });
    });

    it('keeps an existing prepared resource Pattern N despite a contradictory meta.profile claim', async () => {
      const canonical = 'https://profiles.ihe.net/ITI/MHD/StructureDefinition/IHE.MHD.Minimal.Folder';
      const slices = [listSlice('Folders', canonical), listSlice('OtherFolders', canonical)];
      const entry = { resource: { ...submissionEntry().resource, meta: { profile: [canonical] } } };
      await withSliceInstanceEvidence(async () => {
        await prepareResourceProfileConformance([entry], slices, 'resource', resolve({ [canonical]: listProfile('folder') }));
        expect([...datatypeConformingSlices(entry.resource)!]).toEqual([]);
        expect(matched(entry, slices, resourceSlicing)).toEqual([]);
      });
    });

    it.each(['unsupportedOwnedFunction()', "'metadata-only'"])(
      'keeps unknown datatype invariant evaluation %s as U', async expression => {
        const canonical = 'http://fhir.ch/ig/ch-epr-fhir/StructureDefinition/ch-epr-fhir-humanname';
        const value = { family: 'Muster', given: ['Franz'] };
        const slices = [datatypeSlice('HumanName', 'HumanName', canonical)];
        await withSliceInstanceEvidence(async () => {
          await prepareDatatypeProfileConformance([value], slices, byProfile, resolve({
            [canonical]: { type: 'HumanName', snapshot: { element: [{ id: 'HumanName', path: 'HumanName', constraint: rootConstraint(expression) }] } },
          }));
          expect(datatypeConformingSlices(value)).toBeUndefined();
          const states = partialDatatypeMembership(value);
          expect(states).toBeDefined();
          expect(states!.has('HumanName')).toBe(true);
          expect(states!.get('HumanName')).toBeUndefined();
        });
      },
    );

    it('keeps an unreadable datatype alternative U beside a known rejection', async () => {
      const canonical = 'http://fhir.ch/ig/ch-epr-fhir/StructureDefinition/ch-epr-fhir-humanname';
      const value = { family: 'Muster', given: ['Franz'] };
      const slices = [datatypeSlice('HumanName', 'HumanName', canonical, `${canonical}-unavailable`)];
      await withSliceInstanceEvidence(async () => {
        await prepareDatatypeProfileConformance([value], slices, byProfile, resolve({
          [canonical]: { type: 'HumanName', snapshot: { element: [{ id: 'HumanName', path: 'HumanName', constraint: rootConstraint('false') }] } },
        }));
        expect(datatypeConformingSlices(value)).toBeUndefined();
        expect(partialDatatypeMembership(value)!.has('HumanName')).toBe(true);
        expect(partialDatatypeMembership(value)!.get('HumanName')).toBeUndefined();
      });
    });

    it('keeps a readable P despite an unreadable datatype alternative', async () => {
      const canonical = 'http://fhir.ch/ig/ch-epr-fhir/StructureDefinition/ch-epr-fhir-humanname';
      const value = { family: 'Muster', given: ['Franz'] };
      const slices = [datatypeSlice('HumanName', 'HumanName', canonical, `${canonical}-unavailable`)];
      await withSliceInstanceEvidence(async () => {
        await prepareDatatypeProfileConformance([value], slices, byProfile, resolve({
          [canonical]: { type: 'HumanName', snapshot: { element: [{ id: 'HumanName', path: 'HumanName', constraint: rootConstraint('true') }] } },
        }));
        const state = partialDatatypeMembership(value)?.get('HumanName') ?? datatypeConformingSlices(value)?.has('HumanName');
        expect(state).toBe(true);
      });
    });

    it('keeps independently false datatype cardinality N beside an unknown invariant', async () => {
      const canonical = 'http://fhir.ch/ig/ch-emed/StructureDefinition/ch-emed-dosage-split';
      const value = { sequence: 2, route: { text: 'oral' } };
      const slices = [datatypeSlice('additionalEntry', 'Dosage', canonical)];
      await withSliceInstanceEvidence(async () => {
        await prepareDatatypeProfileConformance([value], slices, byProfile, resolve({ [canonical]: { type: 'Dosage', snapshot: { element: [
          { id: 'Dosage', path: 'Dosage', constraint: rootConstraint('unsupportedOwnedFunction()') },
          { id: 'Dosage.sequence', path: 'Dosage.sequence', min: 1, max: '1' },
          { id: 'Dosage.route', path: 'Dosage.route', min: 0, max: '0' },
        ] } } }));
        expect([...datatypeConformingSlices(value)!]).toEqual([]);
        expect(partialDatatypeMembership(value)).toBeUndefined();
      });
    });

    it('does not publish full resource membership when its root invariant evaluation is U', async () => {
      const canonical = 'https://profiles.ihe.net/ITI/MHD/StructureDefinition/IHE.MHD.Comprehensive.SubmissionSet';
      const slices = [listSlice('SubmissionSet', canonical), listSlice('OtherSubmissionSet', canonical)];
      const entry = submissionEntry();
      await withSliceInstanceEvidence(async () => {
        await prepareResourceProfileConformance([entry], slices, 'resource', resolve({ [canonical]: listProfile('submissionset', 'unsupportedOwnedFunction()') }));
        expect(datatypeConformingSlices(entry.resource)).toBeUndefined();
      });
    });
  });
});

describe("slice-type-discriminator-complex-shapes", () => {
  // eu.laboratory Observation.value[x] uses a CLOSED type-discriminated
  // slicing ($this). Complex datatypes carry no runtime type marker, so the
  // matcher must recognise them by shape or every Ratio/Range/SampledData
  // value falsely fails the whole closed slicing.
  const slice = (sliceName: string, code: string): SliceDefinition =>
    ({ sliceName, type: [{ code }] } as SliceDefinition);

  describe('type discriminator: complex datatype shapes', () => {
    it('matches a Ratio value against a Ratio slice', () => {
      const ratio = {
        numerator: { value: 15, unit: 'mg', system: 'http://unitsofmeasure.org', code: 'mg' },
        denominator: { value: 24, unit: 'h', system: 'http://unitsofmeasure.org', code: 'h' },
      };
      expect(matchTypeDiscriminator(ratio, slice('valueRatio', 'Ratio'), '$this')).toBe(true);
    });

    it('matches a Range value against a Range slice', () => {
      const range = { low: { value: 1, unit: 'mg' }, high: { value: 2, unit: 'mg' } };
      expect(matchTypeDiscriminator(range, slice('valueRange', 'Range'), '$this')).toBe(true);
    });

    it('matches a SampledData value against a SampledData slice', () => {
      const sampled = {
        origin: { value: 0 },
        period: 100,
        dimensions: 1,
        data: '1 2 3',
      };
      expect(matchTypeDiscriminator(sampled, slice('valueSampledData', 'SampledData'), '$this')).toBe(true);
    });

    it('does not match a Ratio value against a Quantity slice', () => {
      const ratio = { numerator: { value: 1 }, denominator: { value: 2 } };
      expect(matchTypeDiscriminator(ratio, slice('valueQuantity', 'Quantity'), '$this')).toBe(false);
    });

    it('does not match a foreign-shaped object against a Ratio slice', () => {
      const period = { start: '2020-01-01', end: '2020-01-02' };
      expect(matchTypeDiscriminator(period, slice('valueRatio', 'Ratio'), '$this')).toBe(false);
    });
  });

  // PoCD MdsDevice slices extension value[x] by type with a single closed
  // valueUnsignedInt slice; the instance value is a bare JSON number, so the
  // integer family must match by value shape.
  describe('type discriminator: numeric primitive shapes', () => {
    it('matches a non-negative integer against an unsignedInt slice', () => {
      expect(matchTypeDiscriminator(8760, slice('valueUnsignedInt', 'unsignedInt'), '$this')).toBe(true);
      expect(matchTypeDiscriminator(0, slice('valueUnsignedInt', 'unsignedInt'), '$this')).toBe(true);
    });

    it('does not match a negative or fractional number against an unsignedInt slice', () => {
      expect(matchTypeDiscriminator(-1, slice('valueUnsignedInt', 'unsignedInt'), '$this')).toBe(false);
      expect(matchTypeDiscriminator(1.5, slice('valueUnsignedInt', 'unsignedInt'), '$this')).toBe(false);
    });

    it('matches a positive integer against a positiveInt slice but rejects zero', () => {
      expect(matchTypeDiscriminator(156, slice('valuePositiveInt', 'positiveInt'), '$this')).toBe(true);
      expect(matchTypeDiscriminator(0, slice('valuePositiveInt', 'positiveInt'), '$this')).toBe(false);
    });

    it('matches a whole number against a decimal slice', () => {
      expect(matchTypeDiscriminator(5, slice('valueDecimal', 'decimal'), '$this')).toBe(true);
    });

    it('does not match a number against a string slice', () => {
      expect(matchTypeDiscriminator(5, slice('valueString', 'string'), '$this')).toBe(false);
    });
  });

  // BALP ihe-otherId slices Extension.value[x] CLOSED with a single
  // valueIdentifier slice; real identifiers legally carry only type+value
  // (no system), so Identifier must be recognisable by shape.
  describe('type discriminator: Identifier shape', () => {
    it('matches a type+value identifier against an Identifier slice', () => {
      const identifier = {
        type: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/v2-0203', code: 'NPI' }] },
        value: '1234567@myNPIregistry.example.org',
      };
      expect(matchTypeDiscriminator(identifier, slice('valueIdentifier', 'Identifier'), '$this')).toBe(true);
    });

    it('matches a system+value identifier against an Identifier slice', () => {
      const identifier = { system: 'urn:ietf:rfc:3986', value: 'urn:oid:1.2.3' };
      expect(matchTypeDiscriminator(identifier, slice('valueIdentifier', 'Identifier'), '$this')).toBe(true);
    });

    it('does not match a Quantity-shaped value against an Identifier slice', () => {
      expect(matchTypeDiscriminator({ value: 5 }, slice('valueIdentifier', 'Identifier'), '$this')).toBe(false);
    });

    it('does not match a CodeableConcept against an Identifier slice', () => {
      const concept = { coding: [{ system: 'http://loinc.org', code: '1234-5' }] };
      expect(matchTypeDiscriminator(concept, slice('valueIdentifier', 'Identifier'), '$this')).toBe(false);
    });
  });
});

describe("slicing-absent-required-element", () => {
  function bpProfileWithRequiredSlices(): StructureDefinition {
    return {
      resourceType: 'StructureDefinition',
      url: 'http://hl7.org/fhir/StructureDefinition/bp',
      version: '4.0.1',
      name: 'observation-bp',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'Observation',
      snapshot: {
        element: [
          { id: 'Observation', path: 'Observation', min: 0, max: '*' },
          {
            id: 'Observation.category',
            path: 'Observation.category',
            min: 1,
            max: '*',
            slicing: {
              discriminator: [{ type: 'value', path: 'coding.code' }],
              ordered: false,
              rules: 'open',
            },
          },
          {
            id: 'Observation.category:VSCat',
            path: 'Observation.category',
            sliceName: 'VSCat',
            min: 1,
            max: '1',
          },
          {
            id: 'Observation.category:VSCat.coding.code',
            path: 'Observation.category.coding.code',
            min: 1,
            max: '1',
            fixedCode: 'vital-signs',
          },
          {
            id: 'Observation.component',
            path: 'Observation.component',
            min: 2,
            max: '*',
            slicing: {
              discriminator: [{ type: 'value', path: 'code.coding.code' }],
              ordered: false,
              rules: 'open',
            },
          },
          {
            id: 'Observation.component:SystolicBP',
            path: 'Observation.component',
            sliceName: 'SystolicBP',
            min: 1,
            max: '1',
          },
          {
            id: 'Observation.component:SystolicBP.code.coding.code',
            path: 'Observation.component.code.coding.code',
            min: 1,
            max: '1',
            fixedCode: '8480-6',
          },
          {
            id: 'Observation.component:DiastolicBP',
            path: 'Observation.component',
            sliceName: 'DiastolicBP',
            min: 1,
            max: '1',
          },
          {
            id: 'Observation.component:DiastolicBP.code.coding.code',
            path: 'Observation.component.code.coding.code',
            min: 1,
            max: '1',
            fixedCode: '8462-4',
          },
        ],
      },
    };
  }

  describe('absent required sliced elements', () => {
    it('emits profile-slice-min-cardinality for required slices even when the parent element has min > 0 and is absent', async () => {
      const profile = bpProfileWithRequiredSlices();
      const observation = { resourceType: 'Observation', status: 'final' };
      const issues = await new ProfileSlicingValidation(new SlicingValidator({ valueSetLoader: null })).validate({
        extensionIssues: [],
        resource: observation,
        structureDef: profile,
        getValueAtPath,
        fhirVersion: 'R4',
      });

      const missingSlices = issues
        .filter(issue => issue.code === 'profile-slice-min-cardinality')
        .map(issue => ({ path: issue.path, sliceName: (issue.details as { sliceName?: string } | undefined)?.sliceName }));
      expect(missingSlices).toEqual([
        { path: 'Observation.category', sliceName: 'VSCat' },
        { path: 'Observation.component', sliceName: 'SystolicBP' },
        { path: 'Observation.component', sliceName: 'DiastolicBP' },
      ]);
    });

    it('keeps structural-cardinality-min beside multiple missing required slices or min > 1, while deduping single-slice min=1', () => {
      const multiMinAndSlices: ValidationIssue[] = [
        {
          aspect: 'structural',
          severity: 'error',
          code: 'structural-cardinality-min',
          path: 'Observation.component',
          message: 'Element Observation.component has too few values: expected at least 2, found 0',
        },
        {
          aspect: 'profile',
          severity: 'error',
          code: 'profile-slice-min-cardinality',
          path: 'Observation.component',
          message: "Slice 'SystolicBP' minimum cardinality not met: expected at least 1, found 0",
          details: { sliceName: 'SystolicBP' },
        },
        {
          aspect: 'profile',
          severity: 'error',
          code: 'profile-slice-min-cardinality',
          path: 'Observation.component',
          message: "Slice 'DiastolicBP' minimum cardinality not met: expected at least 1, found 0",
          details: { sliceName: 'DiastolicBP' },
        },
      ];
      expect(dedupeIssues(multiMinAndSlices).map(issue => issue.code)).toEqual([
        'structural-cardinality-min',
        'profile-slice-min-cardinality',
        'profile-slice-min-cardinality',
      ]);

      const singleSliceMinOne: ValidationIssue[] = [
        {
          aspect: 'structural',
          severity: 'error',
          code: 'structural-cardinality-min',
          path: 'Observation.category',
          message: 'Element Observation.category has too few values: expected at least 1, found 0',
        },
        {
          aspect: 'profile',
          severity: 'error',
          code: 'profile-slice-min-cardinality',
          path: 'Observation.category',
          message: "Slice 'VSCat' minimum cardinality not met: expected at least 1, found 0",
          details: { sliceName: 'VSCat' },
        },
      ];
      expect(dedupeIssues(singleSliceMinOne).map(issue => issue.code)).toEqual([
        'profile-slice-min-cardinality',
      ]);
    });
  });
});

describe("slicing-binding-strength", () => {
  const CATEGORY_SET = 'https://example.org/synthetic/ValueSet/consent-category';
  const MII_SYSTEM = 'https://example.org/synthetic/CodeSystem/consent-modules';
  const NON_IDENTIFYING_STRENGTHS = ['extensible', 'preferred', 'example', undefined] as const;
  type BindingStrength = NonNullable<ElementDefinition['binding']>['strength'] | undefined;

  function syntheticBinding(strength: BindingStrength): NonNullable<ElementDefinition['binding']> {
    // Profiles are external input; missing strength must not become required.
    return { ...(strength ? { strength } : {}), valueSet: CATEGORY_SET } as NonNullable<ElementDefinition['binding']>;
  }

  function consentProfile(strength: BindingStrength): StructureDefinition {
    return {
      resourceType: 'StructureDefinition', url: 'https://example.org/synthetic/StructureDefinition/consent',
      name: 'SyntheticConsentSlicing', type: 'Consent', status: 'active', kind: 'resource', abstract: false,
      snapshot: { element: [
        { id: 'Consent.category', path: 'Consent.category', min: 2, max: '*',
          slicing: { discriminator: [{ type: 'pattern', path: '$this' }], rules: 'open' } },
        { id: 'Consent.category:general', path: 'Consent.category', sliceName: 'general', min: 1, max: '*',
          binding: syntheticBinding(strength) },
        { id: 'Consent.category:loinc', path: 'Consent.category', sliceName: 'loinc', min: 1, max: '1',
          patternCodeableConcept: { coding: [{ system: 'http://loinc.org', code: '57016-8' }] } },
        { id: 'Consent.category:mii', path: 'Consent.category', sliceName: 'mii', min: 1, max: '1',
          patternCodeableConcept: { coding: [{ system: MII_SYSTEM, code: 'module' }] } },
      ] },
    };
  }

  function category(system: string, code: string) {
    return { coding: [{ system, code }] };
  }

  function childBindingProfile(strength: BindingStrength): StructureDefinition {
    return {
      resourceType: 'StructureDefinition', url: 'https://example.org/synthetic/StructureDefinition/observation',
      name: 'SyntheticChildBinding', type: 'Observation', status: 'active', kind: 'resource', abstract: false,
      snapshot: { element: [
        { id: 'Observation.component', path: 'Observation.component',
          slicing: { discriminator: [{ type: 'value', path: 'code' }], rules: 'open' } },
        { id: 'Observation.component:general', path: 'Observation.component', sliceName: 'general', min: 1, max: '*' },
        { id: 'Observation.component:general.code', path: 'Observation.component.code',
          binding: syntheticBinding(strength) },
        { id: 'Observation.component:loinc', path: 'Observation.component', sliceName: 'loinc', min: 1, max: '1' },
        { id: 'Observation.component:loinc.code', path: 'Observation.component.code',
          patternCodeableConcept: { coding: [{ system: 'http://loinc.org', code: '57016-8' }] } },
      ] },
    };
  }

  describe('terminology binding strength as slice identity', () => {
    it.each(NON_IDENTIFYING_STRENGTHS)('does not let a %s root binding steal an explicit Consent pattern', async strength => {
      const loadValueSet = vi.fn(async () => ['http://loinc.org|57016-8']);
      const issues = await new SlicingValidator({ valueSetLoader: { loadValueSet } }).validateSlicing([
        category('http://loinc.org', '57016-8'), category(MII_SYSTEM, 'module'),
      ], 'Consent.category', consentProfile(strength));

      expect(loadValueSet).not.toHaveBeenCalled();
      expect(issues.filter(issue => issue.severity === 'error')).toEqual([0, 1].map(index => expect.objectContaining({
        code: 'profile-slice-validation-error', severity: 'error',
        path: `Consent.category[${index}]`,
        details: expect.objectContaining({ reason: 'undiscriminated-slice', sliceName: 'general' }),
      })));
      expect(issues.filter(issue => ['profile-slice-min-cardinality', 'profile-slice-max-cardinality'].includes(issue.code))).toEqual([]);
    });

    it('still reports the exact required LOINC slice when its code is absent', async () => {
      const issues = await new SlicingValidator({ valueSetLoader: { loadValueSet: async () => ['http://loinc.org|57016-8'] } })
        .validateSlicing([category('http://loinc.org', '57017-6'), category(MII_SYSTEM, 'module')],
          'Consent.category', consentProfile('extensible'));
      // HAPI Validation_VAL_Profile_NoCheckMin downgrades min-cardinality to information when an undiscriminated sibling slice is present.
      expect(issues.filter(issue => issue.code === 'profile-slice-min-cardinality')).toEqual([
        expect.objectContaining({
          severity: 'information',
          details: expect.objectContaining({ sliceName: 'loinc', reason: 'undiscriminated-sibling-slice' }),
        }),
      ]);
    });

    it('still enforces maximum cardinality on an explicit pattern slice', async () => {
      const issues = await new SlicingValidator({ valueSetLoader: { loadValueSet: async () => [] } }).validateSlicing([
        category('http://loinc.org', '57016-8'), category('http://loinc.org', '57016-8'), category(MII_SYSTEM, 'module'),
      ], 'Consent.category', consentProfile('extensible'));
      expect(issues.filter(issue => issue.code === 'profile-slice-max-cardinality')).toEqual([
        expect.objectContaining({ severity: 'error', details: expect.objectContaining({ sliceName: 'loinc' }) }),
      ]);
    });

    it('retains required enumerated root bindings as discriminator evidence', async () => {
      const loadValueSet = vi.fn(async () => ['https://example.org/synthetic/CodeSystem/category|general']);
      const issues = await new SlicingValidator({ valueSetLoader: { loadValueSet } }).validateSlicing([
        category('https://example.org/synthetic/CodeSystem/category', 'general'),
        category('http://loinc.org', '57016-8'), category(MII_SYSTEM, 'module'),
      ], 'Consent.category', consentProfile('required'));
      expect(loadValueSet).toHaveBeenCalledWith(CATEGORY_SET);
      expect(issues).toEqual([]);
    });

    it.each(NON_IDENTIFYING_STRENGTHS)('does not use a %s child binding for discriminator identity', async strength => {
      const loadValueSet = vi.fn(async () => ['http://loinc.org|57016-8']);
      const profile = childBindingProfile(strength);
      const extracted = await extractSlicingInfo('Observation.component', profile, null, { loadValueSet });
      expect(extracted?.slices[0].childBindingCodes).toBeUndefined();
      expect(extracted?.slices[0].childBindingValueSets).toBeUndefined();
      expect(loadValueSet).not.toHaveBeenCalled();

      const issues = await new SlicingValidator({ valueSetLoader: { loadValueSet } }).validateSlicing([
        { code: category('http://loinc.org', '57016-8') },
      ], 'Observation.component', profile);
      expect(extracted?.slices[0].undiscriminated).toBe(true);
      expect(issues.filter(issue => issue.severity === 'error')).toEqual([expect.objectContaining({
        code: 'profile-slice-validation-error', severity: 'error', path: 'Observation.component[0]',
        details: expect.objectContaining({ reason: 'undiscriminated-slice', sliceName: 'general' }),
      })]);
      expect(issues.filter(issue => ['profile-slice-min-cardinality', 'profile-slice-max-cardinality'].includes(issue.code))).toEqual([]);
    });

    it('retains required child binding evidence and detects a missing matching child slice', async () => {
      const loadValueSet = vi.fn(async () => ['https://example.org/synthetic/CodeSystem/category|general']);
      const profile = childBindingProfile('required');
      const extracted = await extractSlicingInfo('Observation.component', profile, null, { loadValueSet });
      expect(extracted?.slices[0].childBindingCodes?.get('code')).toEqual(new Set([
        'https://example.org/synthetic/CodeSystem/category|general',
      ]));
      const issues = await new SlicingValidator({ valueSetLoader: { loadValueSet } }).validateSlicing([
        { code: category('http://loinc.org', '57016-8') },
      ], 'Observation.component', profile);
      expect(issues.filter(issue => issue.code === 'profile-slice-min-cardinality')).toEqual([
        expect.objectContaining({ severity: 'error', details: expect.objectContaining({ sliceName: 'general' }) }),
      ]);
    });
  });
});

describe("slicing-bundle-entry-oftype", () => {
  const SUMMARY_PROFILE = 'http://example.org/fhir/StructureDefinition/cgm-summary';
  const READING_PROFILE = 'http://example.org/fhir/StructureDefinition/cgm-reading';
  const REPORT_PROFILE = 'http://example.org/fhir/StructureDefinition/cgm-report';
  const CGM_SYSTEM = 'http://hl7.org/fhir/uv/cgm/CodeSystem/cgm-summary-codes-temporary';

  const summaryProfile: StructureDefinition = {
    resourceType: 'StructureDefinition',
    url: SUMMARY_PROFILE,
    name: 'CgmSummary',
    type: 'Observation',
    status: 'active',
    kind: 'resource',
    abstract: false,
    snapshot: {
      element: [
        { id: 'Observation', path: 'Observation' },
        {
          id: 'Observation.code',
          path: 'Observation.code',
          min: 1,
          patternCodeableConcept: { coding: [{ system: CGM_SYSTEM, code: 'cgm-summary' }] },
        },
      ],
    },
  };

  const readingProfile: StructureDefinition = {
    resourceType: 'StructureDefinition',
    url: READING_PROFILE,
    name: 'CgmReading',
    type: 'Observation',
    status: 'active',
    kind: 'resource',
    abstract: false,
    snapshot: {
      element: [
        { id: 'Observation', path: 'Observation' },
        {
          id: 'Observation.code',
          path: 'Observation.code',
          min: 1,
          patternCodeableConcept: { coding: [{ system: 'http://loinc.org', code: '99504-3' }] },
        },
      ],
    },
  };

  const reportProfile: StructureDefinition = {
    resourceType: 'StructureDefinition',
    url: REPORT_PROFILE,
    name: 'CgmReport',
    type: 'DiagnosticReport',
    status: 'active',
    kind: 'resource',
    abstract: false,
    snapshot: {
      element: [
        { id: 'DiagnosticReport', path: 'DiagnosticReport' },
        {
          id: 'DiagnosticReport.code',
          path: 'DiagnosticReport.code',
          min: 1,
          patternCodeableConcept: { coding: [{ system: CGM_SYSTEM, code: 'cgm-summary' }] },
        },
      ],
    },
  };

  const bundleProfile: StructureDefinition = {
    resourceType: 'StructureDefinition',
    url: 'http://example.org/fhir/StructureDefinition/cgm-bundle',
    name: 'CgmBundle',
    type: 'Bundle',
    status: 'active',
    kind: 'resource',
    abstract: false,
    snapshot: {
      element: [
        {
          id: 'Bundle.entry',
          path: 'Bundle.entry',
          min: 1,
          max: '*',
          slicing: {
            discriminator: [
              { type: 'type', path: 'resource' },
              { type: 'value', path: 'resource.ofType(Observation).code' },
            ],
            rules: 'open',
          },
        },
        { id: 'Bundle.entry:observation', path: 'Bundle.entry', sliceName: 'observation', min: 0, max: '*' },
        { id: 'Bundle.entry:observation.resource', path: 'Bundle.entry.resource', type: [{ code: 'Resource' }] },
        { id: 'Bundle.entry:observation/cgmSummary', path: 'Bundle.entry', sliceName: 'observation/cgmSummary', min: 0, max: '*' },
        { id: 'Bundle.entry:observation/cgmSummary.resource', path: 'Bundle.entry.resource', type: [{ code: 'Observation', profile: [SUMMARY_PROFILE] }] },
        { id: 'Bundle.entry:observation/device', path: 'Bundle.entry', sliceName: 'observation/device', min: 0, max: '*' },
        { id: 'Bundle.entry:observation/device.resource', path: 'Bundle.entry.resource', type: [{ code: 'Resource' }] },
        { id: 'Bundle.entry:observation/reading', path: 'Bundle.entry', sliceName: 'observation/reading', min: 0, max: '*' },
        { id: 'Bundle.entry:observation/reading.resource', path: 'Bundle.entry.resource', type: [{ code: 'Observation', profile: [READING_PROFILE] }] },
        { id: 'Bundle.entry:diagnosticReport', path: 'Bundle.entry', sliceName: 'diagnosticReport', min: 0, max: '*' },
        { id: 'Bundle.entry:diagnosticReport.resource', path: 'Bundle.entry.resource', type: [{ code: 'DiagnosticReport', profile: [REPORT_PROFILE] }] },
      ],
    },
  };

  const profiles = new Map<string, StructureDefinition>([
    [SUMMARY_PROFILE, summaryProfile],
    [READING_PROFILE, readingProfile],
    [REPORT_PROFILE, reportProfile],
  ]);

  const resolveProfile = async (url: string) => profiles.get(url) ?? null;

  describe('Bundle.entry resource.ofType() discriminators and wildcard Resource ambiguity', () => {
    it('flags ambiguous matches between wildcard Resource leaf slices and specific Observation/DiagnosticReport slices', async () => {
      const validator = new SlicingValidator();
      validator.setTypeProfileResolver(resolveProfile);

      const entries = [
        { resource: { resourceType: 'DiagnosticReport', code: { coding: [{ system: CGM_SYSTEM, code: 'cgm-summary' }] } } },
        { resource: { resourceType: 'Observation', code: { coding: [{ system: CGM_SYSTEM, code: 'cgm-summary' }] } } },
        { resource: { resourceType: 'Observation', code: { coding: [{ system: 'http://loinc.org', code: '97507-8' }] } } },
        { resource: { resourceType: 'Observation', code: { coding: [{ system: 'http://loinc.org', code: '99504-3' }] } } },
      ];

      const issues = await validator.validateSlicing(entries, 'Bundle.entry', bundleProfile, null, 'Bundle.entry', 'R4');
      const ambiguous = issues.filter(i => i.code === 'profile-slice-ambiguous-match');
      expect(ambiguous.map(i => ({ path: i.path, msg: i.message }))).toEqual([
        { path: 'Bundle.entry[0]', msg: 'Element matches more than one slice - observation/device, diagnosticReport' },
        { path: 'Bundle.entry[1]', msg: 'Element matches more than one slice - observation/cgmSummary, observation/device' },
        { path: 'Bundle.entry[3]', msg: 'Element matches more than one slice - observation/device, observation/reading' },
      ]);
    });

    it('resolves the matched profiled leaf slice for Bundle.entry resources with value discriminators', async () => {
      const resolve = await createBundleEntryDiscriminatedProfileResolver(bundleProfile, resolveProfile);
      expect(resolve).toBeDefined();

      expect(resolve!(
        { resource: { resourceType: 'Observation', code: { coding: [{ system: CGM_SYSTEM, code: 'cgm-summary' }] } } },
        'Observation',
      )).toBe(SUMMARY_PROFILE);
      expect(resolve!(
        { resource: { resourceType: 'Observation', code: { coding: [{ system: 'http://loinc.org', code: '99504-3' }] } } },
        'Observation',
      )).toBe(READING_PROFILE);
      expect(resolve!(
        { resource: { resourceType: 'Observation', code: { coding: [{ system: 'http://loinc.org', code: '97507-8' }] } } },
        'Observation',
      )).toBeUndefined();
    });
  });
});

describe("slicing-child-reference-discriminator", () => {
  const CONDITION = 'http://hl7.org/fhir/StructureDefinition/Condition';
  const OBSERVATION = 'http://hl7.org/fhir/StructureDefinition/Observation';

  // Mirrors fhir-test-cases/validator/profile-slicing-type-resolve.xml: List.entry
  // is sliced closed by the type of whatever `item` points at. The discriminator
  // evidence sits on the child `item`, not on the slice root, and the reference
  // to resolve is read at `item` rather than at the sliced element itself.
  const listProfile = testStructureDefinition({
    url: 'http://hl7.org/fhir/test/StructureDefinition/profile-slicing-type-resolve',
    name: 'TestProfileTypeResolve',
    type: 'List',
    snapshot: {
      element: [
        {
          id: 'List.entry',
          path: 'List.entry',
          min: 0,
          max: '*',
          type: [{ code: 'BackboneElement' }],
          slicing: {
            discriminator: [{ type: 'type', path: 'item.resolve()' }],
            ordered: false,
            rules: 'closed',
          },
        },
        {
          id: 'List.entry:slice1',
          path: 'List.entry',
          sliceName: 'slice1',
          min: 1,
          max: '1',
          type: [{ code: 'BackboneElement' }],
        },
        {
          id: 'List.entry:slice1.item',
          path: 'List.entry.item',
          min: 1,
          max: '1',
          type: [{ code: 'Reference', targetProfile: [CONDITION] }],
        },
        {
          id: 'List.entry:slice2',
          path: 'List.entry',
          sliceName: 'slice2',
          min: 1,
          max: '3',
          type: [{ code: 'BackboneElement' }],
        },
        {
          id: 'List.entry:slice2.item',
          path: 'List.entry.item',
          min: 1,
          max: '1',
          type: [{ code: 'Reference', targetProfile: [OBSERVATION] }],
        },
      ] as any,
    },
  });

  const contained: Record<string, Record<string, unknown>> = {
    '#i1': { resourceType: 'Condition', id: 'i1', subject: { reference: 'Patient/example' } },
    '#i2': { resourceType: 'Observation', id: 'i2', status: 'final', code: { text: 'final' } },
    '#i3': { resourceType: 'Condition', id: 'i3', subject: { reference: 'Patient/example' } },
  };
  const resolveContained = (reference: string): unknown => contained[reference] ?? null;

  const entry = (reference: string) => ({ item: { reference } });

  function errorCodes(issues: ValidationIssue[]): Array<string | undefined> {
    return issues.filter(issue => issue.severity === 'error').map(issue => issue.code);
  }

  describe('type discriminator through a child reference (item.resolve())', () => {
    it('assigns each entry to the slice whose item targetProfile matches the resolved resource', async () => {
      const issues = await new SlicingValidator().validateSlicing(
        [entry('#i1'), entry('#i2')],
        'List.entry',
        listProfile,
        resolveContained,
      );

      expect(errorCodes(issues)).toEqual([]);
    });

    it('reports slice cardinality from the resolved targets instead of failing the closed slicing', async () => {
      const issues = await new SlicingValidator().validateSlicing(
        [entry('#i1'), entry('#i3')],
        'List.entry',
        listProfile,
        resolveContained,
      );

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'profile-slice-max-cardinality',
        details: expect.objectContaining({ sliceName: 'slice1' }),
      }));
      expect(issues).toContainEqual(expect.objectContaining({
        code: 'profile-slice-min-cardinality',
        details: expect.objectContaining({ sliceName: 'slice2' }),
      }));
      expect(errorCodes(issues)).not.toContain('profile-slice-closed-unmatched');
    });

    it('withholds cardinality errors while the child reference cannot be resolved', async () => {
      const issues = await new SlicingValidator().validateSlicing(
        [entry('Condition/remote'), entry('Observation/remote')],
        'List.entry',
        listProfile,
        resolveContained,
      );

      expect(errorCodes(issues)).toEqual([]);
      expect(issues).toContainEqual(expect.objectContaining({
        code: 'profile-slice-validation-incomplete',
        severity: 'information',
        details: expect.objectContaining({ reason: 'unresolved-reference-discriminator' }),
      }));
    });

    it('matches the discriminator against the resource the child reference resolves to', () => {
      const conditionSlice: SliceDefinition = {
        sliceName: 'slice1',
        path: 'List.entry',
        min: 1,
        max: '1',
        type: [{ code: 'BackboneElement' }],
        childTypes: new Map([['item', [{ code: 'Reference', targetProfile: [CONDITION] }]]]),
      };
      const observationSlice: SliceDefinition = {
        ...conditionSlice,
        sliceName: 'slice2',
        childTypes: new Map([['item', [{ code: 'Reference', targetProfile: [OBSERVATION] }]]]),
      };
      const discriminator = { type: 'type', path: 'item.resolve()' } as const;
      const slices = [conditionSlice, observationSlice];

      const matches = (element: unknown, slice: SliceDefinition) => matchDiscriminator(
        element, slice, discriminator, resolveContained, matchesPattern, codingMatchesBindingCodes, slices,
      );

      expect(matches(entry('#i1'), conditionSlice)).toBe(true);
      expect(matches(entry('#i1'), observationSlice)).toBe(false);
      expect(matches(entry('#i2'), observationSlice)).toBe(true);
      expect(matches(entry('#i2'), conditionSlice)).toBe(false);
    });

    it('reads the reference at the child path when deciding whether resolution failed', () => {
      const discriminator = { type: 'type', path: 'item.resolve()' } as const;

      expect(referenceDiscriminatorCouldNotBeResolved(entry('#i1'), discriminator, resolveContained)).toBe(false);
      expect(referenceDiscriminatorCouldNotBeResolved(entry('Condition/remote'), discriminator, resolveContained)).toBe(true);
    });
  });

  // MedMorph slices Library.relatedArtifact by the profile of what its
  // canonical `resource` resolves to; a canonical Records cannot read leaves the
  // slicing undecided, as an unreadable Reference does.
  describe('canonical targets of a resolve() discriminator', () => {
    const byTargetProfile = { type: 'profile' as const, path: 'resource.resolve()' };
    const artifact = { type: 'composed-of', resource: 'http://hl7.org/fhir/us/medmorph/ValueSet/us-ph-valueset-chlamydia-example' };

    it('counts a canonical nothing resolves as unresolved', () => {
      expect(referenceDiscriminatorCouldNotBeResolved(artifact, byTargetProfile, () => null)).toBe(true);
      expect(referenceDiscriminatorCouldNotBeResolved(artifact, byTargetProfile, () => ({ resourceType: 'ValueSet' }))).toBe(false);
    });
  });
});

describe("slicing-content-rules", () => {
  const practitionerProfile: StructureDefinition = {
    resourceType: 'StructureDefinition',
    url: 'https://gematik.de/fhir/isik/StructureDefinition/ISiKPersonImGesundheitsberuf',
    name: 'ISiKPersonImGesundheitsberuf',
    status: 'active',
    kind: 'resource',
    abstract: false,
    type: 'Practitioner',
    snapshot: {
      element: [
        {
          id: 'Practitioner.identifier:Arztnummer.assigner.identifier.system',
          path: 'Practitioner.identifier.assigner.identifier.system',
          min: 1,
          max: '1',
          type: [{ code: 'uri' }],
          fixedUri: 'http://fhir.de/sid/arge-ik/iknr',
        },
      ],
    },
  };

  const practitionerIdentifierSlice: SliceDefinition = {
    sliceName: 'Arztnummer',
    path: 'Practitioner.identifier',
    min: 0,
    max: '1',
    childMin: new Map([['assigner.identifier.system', 1]]),
  };

  describe('slice content rules', () => {
    it('does not require descendants of an absent optional ancestor', () => {
      const issues = validateSliceContentConstraints(
        { system: 'https://fhir.kbv.de/NamingSystem/KBV_NS_Base_ANR', value: '123456789' },
        practitionerIdentifierSlice,
        'Practitioner.identifier[0]',
        practitionerProfile,
      );

      expect(issues).toHaveLength(0);
    });

    it('requires a fixed child when all optional ancestors are present', () => {
      const issues = validateSliceContentConstraints(
        {
          system: 'https://fhir.kbv.de/NamingSystem/KBV_NS_Base_ANR',
          value: '123456789',
          assigner: { identifier: {} },
        },
        practitionerIdentifierSlice,
        'Practitioner.identifier[0]',
        practitionerProfile,
      );

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'structural-cardinality-min',
        path: 'Practitioner.identifier[0].assigner.identifier.system',
      }));
      expect(issues.filter(issue => issue.code === 'structural-cardinality-min')).toHaveLength(1);
    });

    it('checks a required child independently for every repeated parent', () => {
      const profile: StructureDefinition = {
        ...practitionerProfile,
        type: 'Observation',
        snapshot: {
          element: [{
            id: 'Observation.code:test.coding.code',
            path: 'Observation.code.coding.code',
            min: 1,
            max: '1',
          }],
        },
      };
      const slice: SliceDefinition = {
        sliceName: 'test',
        path: 'Observation.code',
        min: 0,
        max: '1',
        childMin: new Map([['coding.code', 1]]),
      };

      const issues = validateSliceContentConstraints(
        { coding: [{ code: 'valid' }, { system: 'https://example.org/system' }] },
        slice,
        'Observation.code',
        profile,
      );

      expect(issues).toEqual([
        expect.objectContaining({
          code: 'structural-cardinality-min',
          path: 'Observation.code.coding[1].code',
        }),
      ]);
    });

    it('checks fixed constraints against every repeated value', () => {
      const profile: StructureDefinition = {
        ...practitionerProfile,
        type: 'Observation',
        snapshot: {
          element: [{
            id: 'Observation.code:test.coding.system',
            path: 'Observation.code.coding.system',
            min: 0,
            max: '1',
            fixedUri: 'https://example.org/expected',
          }],
        },
      };
      const slice: SliceDefinition = {
        sliceName: 'test',
        path: 'Observation.code',
        min: 0,
        max: '1',
      };

      const issues = validateSliceContentConstraints(
        {
          coding: [
            { system: 'https://example.org/expected' },
            { system: 'https://example.org/other' },
          ],
        },
        slice,
        'Observation.code',
        profile,
      );

      expect(issues).toEqual([
        expect.objectContaining({
          code: 'profile-slice-fixed-value-mismatch',
          path: 'Observation.code.coding[1].system',
        }),
      ]);
    });
    // CH EPR's BirthName requires the BR qualifier on the primitive family,
    // which the name carries in its `_family` sidecar.
    it('counts the extensions of a primitive in its sidecar', () => {
      const birthNameProfile = {
        ...practitionerProfile,
        type: 'Patient',
        snapshot: { element: [{ id: 'Patient.name:BirthName.family.extension', path: 'Patient.name.family.extension', min: 1, max: '2' }] },
      } as StructureDefinition;
      const birthName: SliceDefinition = { sliceName: 'BirthName', path: 'Patient.name', min: 0, max: '1' };
      const qualifier = { url: 'http://hl7.org/fhir/StructureDefinition/iso21090-EN-qualifier', valueCode: 'BR' };

      expect(validateSliceContentConstraints(
        { family: 'Muster', _family: { extension: [qualifier] } }, birthName, 'Patient.name[1]', birthNameProfile,
      )).toEqual([]);
      expect(validateSliceContentConstraints(
        { family: 'Muster' }, birthName, 'Patient.name[1]', birthNameProfile,
      )).toContainEqual(expect.objectContaining({ code: 'structural-cardinality-min', path: 'Patient.name[1].family.extension' }));
    });

    // KBV's Mutterpass allows one entry in section:Epikrise.section:Schwangerschaft;
    // the slice's children are named by their nested element ids.
    it('holds the children of a nested slice to their maximum', () => {
      const schwangerschaft: SliceDefinition = {
        sliceName: 'Schwangerschaft',
        path: 'Composition.section.section.section',
        min: 0,
        max: '1',
        childMax: new Map([['entry', 1]]),
      };
      const section = { title: 'Schwangerschaft', entry: [1, 2, 3].map(index => ({ reference: `Observation/${index}` })) };

      expect(validateSliceContentConstraints(section, schwangerschaft, 'Composition.section[2].section[0].section[0]', practitionerProfile))
        .toContainEqual(expect.objectContaining({
          code: 'structural-cardinality-max',
          path: 'Composition.section[2].section[0].section[0].entry',
          message: expect.stringContaining('expected at most 1, found 3'),
        }));
    });
  });
});

describe("slicing-direct-composite-profile-evidence", () => {
  const canonical = (key: string) => `https://example.org/StructureDefinition/composite-${key}`;
  interface Control {
    order?: 'profile-first';
    path?: '$this';
    targetType?: string;
    sliceType?: string;
    verdict?: ProfileConformanceVerdict;
    claim?: boolean;
    family?: string;
    edition?: string;
    alternative?: 'true' | 'missing';
    requestedEdition?: string;
    unprofiled?: boolean;
  }

  async function run(control: Control) {
    const thisPath = control.path === '$this';
    const groupPath = thisPath ? 'Patient.contained' : 'Bundle.entry';
    const hostType = thisPath ? 'Patient' : 'Bundle';
    const discriminatorPath = thisPath ? '$this' : 'resource';
    const type = { type: 'type' as const, path: discriminatorPath };
    const profile = { type: 'profile' as const, path: discriminatorPath };
    const profiles = [canonical('A') + (control.requestedEdition ? `|${control.requestedEdition}` : ''), ...(control.alternative ? [canonical('B')] : [])];
    const typeSpec = [{ code: control.sliceType ?? 'Composition', ...(control.unprofiled ? {} : { profile: profiles }) }];
    const definition: StructureDefinition = { resourceType: 'StructureDefinition', url: canonical('host'), name: 'CompositeHost', status: 'active', kind: 'resource', abstract: false, type: hostType, snapshot: { element: [
      { id: hostType, path: hostType, min: 0, max: '*' },
      { id: groupPath, path: groupPath, min: 0, max: '*', type: [{ code: thisPath ? 'Resource' : 'BackboneElement' }], slicing: { discriminator: control.order === 'profile-first' ? [profile, type] : [type, profile], rules: 'closed' } },
      { id: `${groupPath}:A`, path: groupPath, sliceName: 'A', min: 1, max: '1', ...(thisPath ? { type: typeSpec } : {}) },
      ...(!thisPath ? [{ id: `${groupPath}:A.resource`, path: `${groupPath}.resource`, min: 1, max: '1', type: typeSpec }] : []),
      ...(control.unprofiled ? [
        { id: `${groupPath}:B`, path: groupPath, sliceName: 'B', min: 0, max: '*',
          ...(thisPath ? { type: [{ code: 'Organization', profile: [canonical('B')] }] } : {}) },
        ...(!thisPath ? [{ id: `${groupPath}:B.resource`, path: `${groupPath}.resource`, min: 1, max: '1',
          type: [{ code: 'Organization', profile: [canonical('B')] }] }] : []),
      ] : []),
    ] } };
    const target = { resourceType: control.targetType ?? 'Composition', ...(control.claim ? { meta: { profile: [canonical('A')] } } : {}) };
    const elements = thisPath ? [target] : [{ resource: target }];
    const resource = thisPath ? { resourceType: hostType, contained: elements } : { resourceType: hostType, entry: elements };
    const calls: { sameTarget: boolean; canonical: string }[] = [];
    const resolve = async (url: string): Promise<StructureDefinition | null> => {
      if (url === canonical('B') && control.alternative === 'missing') return null;
      const resourceType = control.unprofiled && url === canonical('B') ? 'Organization' : target.resourceType;
      return { resourceType: 'StructureDefinition', url: url.split('|')[0], version: control.edition ?? '2', name: 'CompositeTarget', status: 'active', kind: 'resource', abstract: false, type: resourceType, fhirVersion: control.family ?? '4.0.1', snapshot: { element: [{ id: resourceType, path: resourceType, min: 0, max: '*' }] } };
    };
    const validator = new SlicingValidator({ valueSetLoader: { loadValueSet: async () => null } });
    validator.setTypeProfileResolver(resolve);
    const issues = await validator.validateSlicing(elements, groupPath, definition, null, groupPath, 'R4', resource, groupPath, async (actual, url) => {
      calls.push({ sameTarget: actual === target, canonical: url });
      return url === canonical('B') && control.alternative === 'true' ? true : control.verdict;
    });
    return {
      min: issues.some(issue => issue.code === 'profile-slice-min-cardinality'),
      closed: issues.some(issue => issue.code === 'profile-slice-closed-unmatched'),
      incomplete: issues.some(issue => typeof issue.details === 'object' && issue.details?.validationComplete === false),
      samePhysicalTarget: calls.every(call => call.sameTarget),
    };
  }

  describe('same-path direct TYPE and PROFILE conjunction', () => {
    it.each([
      ['type before unknown profile', {}, { min: false, closed: false, incomplete: true }],
      ['unknown profile before type', { order: 'profile-first' }, { min: false, closed: false, incomplete: true }],
      ['known true and matching type', { verdict: true }, { min: false, closed: false, incomplete: false }],
      ['known false and matching type', { verdict: false }, { min: true, closed: true, incomplete: false }],
      ['type mismatch defeats matching profile definition and true callback', { targetType: 'Patient', verdict: true }, { min: true, closed: true, incomplete: false }],
      ['type mismatch is definitive beside unknown profile', { targetType: 'Patient' }, { min: true, closed: true, incomplete: false }],
      ['unknown defeats meta claim', { claim: true }, { min: false, closed: false, incomplete: true }],
      ['false defeats meta claim', { claim: true, verdict: false }, { min: true, closed: true, incomplete: false }],
      ['resource this positive', { path: '$this', verdict: true }, { min: false, closed: false, incomplete: false }],
      ['resource this unknown', { path: '$this' }, { min: false, closed: false, incomplete: true }],
      ['wrong publication remains unknown', { family: '5.0.0', verdict: true }, { min: false, closed: false, incomplete: true }],
      ['wrong business edition remains unknown', { requestedEdition: '2', edition: '1', verdict: true }, { min: false, closed: false, incomplete: true }],
      ['OR true then type conjunction', { alternative: 'true', verdict: false }, { min: false, closed: false, incomplete: false }],
      ['OR false plus unavailable then type conjunction', { alternative: 'missing', verdict: false }, { min: false, closed: false, incomplete: true }],
      ['concrete unprofiled type needs no profile verdict', { unprofiled: true }, { min: false, closed: false, incomplete: false }],
      ['unprofiled type with reversed discriminators', { unprofiled: true, order: 'profile-first' }, { min: false, closed: false, incomplete: false }],
      ['unprofiled contained resource type', { unprofiled: true, path: '$this' }, { min: false, closed: false, incomplete: false }],
      ['unprofiled type still rejects another resource kind', { unprofiled: true, targetType: 'Patient' }, { min: true, closed: true, incomplete: false }],
    ] as const)('%s', async (_name, control, expected) => {
      expect(await run(control)).toMatchObject({ ...expected, samePhysicalTarget: true });
    });

    it.each([
      { discriminators: [{ type: 'type', path: 'resource' }, { type: 'profile', path: 'resource.subject' }] },
      { discriminators: [{ type: 'type', path: 'resource.subject' }, { type: 'profile', path: 'resource.subject' }] },
      { discriminators: [{ type: 'type', path: 'resource' }, { type: 'profile', path: 'resource' }, { type: 'exists', path: 'flag' }] },
    ] as const)('keeps unsupported discriminator shapes opaque: %j', async ({ discriminators }) => {
      const target = { resourceType: 'Composition' };
      const slices = [{ sliceName: 'A', path: 'Bundle.entry', min: 0, max: '*', type: [{ code: 'Resource', profile: [canonical('A')] }] }];
      const prepared = await prepareValidatedProfileConformance([target], slices, { discriminator: [...discriminators], rules: 'open' }, async () => ({ type: 'Composition', url: canonical('A'), fhirVersion: '4.0.1' }), async () => true, null, true, 'R4');
      expect(prepared[0].validatedProfileConformanceEvidence).toBeUndefined();
    });
  });
});

describe("slicing-direct-profile-evidence", () => {
  const canonical = (name: string) => `https://example.org/StructureDefinition/direct-${name}`;
  interface Control {
    verdict?: ProfileConformanceVerdict;
    sequence?: string[];
    perOccurrence?: Record<string, ProfileConformanceVerdict>;
    perProfile?: Record<string, Record<string, ProfileConformanceVerdict>>;
    claim?: boolean;
    missing?: boolean;
    publication?: unknown;
    canonical?: string;
    requestedEdition?: string;
    loadedEdition?: string;
    missingEdition?: boolean;
    alternatives?: boolean;
    missingAlternative?: boolean;
    twoSlices?: boolean;
    min?: number;
    minB?: number;
    max?: string;
    rules?: 'open' | 'closed' | 'openAtEnd';
    ordered?: boolean;
    scope?: 'subset' | 'clone';
  }

  async function run(control: Control) {
    const path = 'Bundle.entry';
    const elements: StructureDefinition['snapshot'] = { element: [
      {id:'Bundle',path:'Bundle',min:0,max:'*'},
      {id:path,path,min:0,max:'*',type:[{code:'BackboneElement'}],slicing:{discriminator:[{type:'profile',path:'resource'}],rules:control.rules??'open',ordered:control.ordered??false}},
      {id:path+':A',path,sliceName:'A',min:control.min??1,max:control.max??'1',type:[{code:'BackboneElement'}]},
      {id:path+':A.resource',path:path+'.resource',min:1,max:'1',type:[{code:'Observation',profile:[canonical('A')+(control.requestedEdition?'|'+control.requestedEdition:''),...(control.alternatives?[canonical('alternative')]:[])]}]},
    ]};
    if(control.twoSlices)elements.element.push(
      {id:path+':B',path,sliceName:'B',min:control.minB??0,max:'*',type:[{code:'BackboneElement'}]},
      {id:path+':B.resource',path:path+'.resource',min:1,max:'1',type:[{code:'Observation',profile:[canonical('B')]}]},
    );
    const profile: StructureDefinition = {resourceType:'StructureDefinition',url:canonical('host'),name:'DirectHost',status:'active',kind:'resource',abstract:false,type:'Bundle',snapshot:elements};
    const entries = (control.sequence??['observation']).map(label=>({resource:label==='patient'?{resourceType:'Patient'}:{resourceType:'Observation',status:'final',code:{text:'normative contract'},...(control.claim?{meta:{profile:[canonical('A')]}}:{})}}));
    if(control.sequence?.includes('duplicate'))entries[1]=entries[0];
    const resource={resourceType:'Bundle',entry:entries};
    const group=control.scope==='subset'?entries.slice(0,1):control.scope==='clone'?structuredClone(entries):entries;
    const callbacks: {index:number;profile:string;verdict:ProfileConformanceVerdict}[]=[];
    const resolve=async(url:string):Promise<StructureDefinition|null>=>{
      if(control.missing||(control.missingAlternative&&url===canonical('alternative')))return null;
      return {resourceType:'StructureDefinition',url:control.canonical??url.split('|')[0],name:'DirectTarget',status:'active',kind:'resource',abstract:false,type:'Observation',
        ...(control.missingEdition?{}:{version:control.loadedEdition??'1'}),
        ...(Object.hasOwn(control,'publication')?{fhirVersion:control.publication as string}:{fhirVersion:'4.0.1'})};
    };
    const validator=new SlicingValidator({valueSetLoader:{loadValueSet:async()=>null}});
    validator.setTypeProfileResolver(resolve);
    const issues=await validator.validateSlicing(group,path,profile,null,path,'R4',resource,path,async(target,url)=>{
      const index=group.findIndex(entry=>entry.resource===target);
      const key=url===canonical('B')?'B':'A';
      const verdict=control.perProfile?control.perProfile[key]?.[String(index)]:control.perOccurrence?control.perOccurrence[String(index)]:control.verdict;
      callbacks.push({index,profile:url,verdict});return verdict;
    });
    const has=(code:string)=>issues.some(issue=>issue.code===code);
    return {issues,callbacks,min:has('profile-slice-min-cardinality'),max:has('profile-slice-max-cardinality'),closed:has('profile-slice-closed-unmatched'),ordering:has('profile-slice-ordering-violation'),ambiguous:has('profile-slice-ambiguous-match'),incomplete:issues.some(issue=>typeof issue.details==='object'&&issue.details?.validationComplete===false)};
  }

  describe('direct resource profile evidence',()=>{
    it.each([
      ['confirmed true',{verdict:true},{min:false,incomplete:false}],
      ['confirmed false',{verdict:false},{min:true,incomplete:false}],
      ['unknown',{verdict:undefined},{min:false,incomplete:true}],
      ['unknown with declaration',{verdict:undefined,claim:true},{min:false,incomplete:true}],
      ['false with declaration',{verdict:false,claim:true},{min:true,incomplete:false}],
      ['missing definition',{missing:true},{min:false,incomplete:true}],
      ['foreign definition',{verdict:false,canonical:canonical('foreign')},{min:false,incomplete:true}],
      ['contradictory family',{verdict:false,publication:'5.0.0'},{min:false,incomplete:true}],
      ['same R4B family',{verdict:false,publication:'4.3.0'},{min:true,incomplete:false}],
      ['malformed publication',{verdict:false,publication:['4.0.1']},{min:false,incomplete:true}],
      ['matching business edition',{verdict:false,requestedEdition:'2',loadedEdition:'2'},{min:true,incomplete:false}],
      ['wrong business edition',{verdict:false,requestedEdition:'2',loadedEdition:'1'},{min:false,incomplete:true}],
      ['missing business edition',{verdict:false,requestedEdition:'2',missingEdition:true},{min:false,incomplete:true}],
      ['OR false plus unknown',{verdict:false,alternatives:true,missingAlternative:true},{min:false,incomplete:true}],
      ['OR all false',{verdict:false,alternatives:true},{min:true,incomplete:false}],
      ['OR true plus unknown',{verdict:true,alternatives:true,missingAlternative:true},{min:false,incomplete:false}],
    ] as const)('%s',async(_name,control,expected)=>{expect(await run(control)).toMatchObject(expected);});

    it('keeps a finite impossible minimum as an upper bound beside uncertainty',async()=>{
      const result=await run({sequence:['observation','observation'],min:3,max:'*'});
      expect(result).toMatchObject({min:true,max:false,incomplete:true});
      expect(result.issues.find(issue=>issue.code==='profile-slice-min-cardinality')?.details).toMatchObject({cardinalityUpperBound:2,occurrenceCount:2});
    });
    it('keeps empty applicable minima complete',async()=>{expect(await run({sequence:[]})).toMatchObject({min:true,incomplete:false});});
    it('counts duplicate physical occurrences for known maxima',async()=>{expect(await run({sequence:['observation','duplicate'],verdict:true})).toMatchObject({min:false,max:true,incomplete:false});});
    it.each(['subset','clone'] as const)('leaves unsupported %s on existing fallback',async(scope)=>{expect(await run({sequence:['observation','patient'],scope})).toMatchObject({min:true,incomplete:false});});
    it('does not close an unknown occurrence as a nonmember',async()=>{expect(await run({rules:'closed'})).toMatchObject({min:false,closed:false,incomplete:true});});
    it('retains an independently known closed nonmember beside unknown',async()=>{expect(await run({sequence:['observation','patient'],rules:'closed'})).toMatchObject({min:false,closed:true,incomplete:true});});
    it('keeps all confirmed failures definitive',async()=>{expect(await run({verdict:false,rules:'closed'})).toMatchObject({min:true,closed:true,incomplete:false});});
    it('does not turn an unknown gap into open-at-end content',async()=>{expect(await run({sequence:['observation','observation'],perOccurrence:{'1':true},rules:'openAtEnd'})).toMatchObject({min:false,max:false,ordering:false,incomplete:true});});
    it('retains known open-at-end ordering with its established warning severity',async()=>{
      const result=await run({sequence:['patient','observation'],verdict:true,rules:'openAtEnd'});
      expect(result).toMatchObject({ordering:true,incomplete:false});
      expect(result.issues.find(issue=>issue.code==='profile-slice-ordering-violation')?.severity).toBe('warning');
    });
    it('retains a known reversal through an unknown occurrence',async()=>{expect(await run({sequence:['observation','observation','observation'],max:'*',twoSlices:true,ordered:true,perProfile:{A:{'0':false,'2':true},B:{'0':true,'2':false}}})).toMatchObject({min:false,ordering:true,incomplete:true});});
    it('keeps a known A member while B stays unknown',async()=>{expect(await run({twoSlices:true,minB:1,perProfile:{A:{'0':true},B:{}}})).toMatchObject({min:false,incomplete:true});});
    it('proves an A minimum beside unknown B',async()=>{expect(await run({twoSlices:true,minB:1,perProfile:{A:{'0':false},B:{}}})).toMatchObject({min:true,incomplete:true});});
    it('does not arbitrarily assign two confirmed sibling profiles',async()=>{expect(await run({twoSlices:true,minB:1,verdict:true})).toMatchObject({min:false,max:false,ambiguous:true,incomplete:false});});
  });
});

describe("slicing-exists-discriminator", () => {
  interface SliceFixture {
    name: string;
    min?: number;
    max?: string;
    urlMin?: number;
    urlMax?: string;
    dataMin?: number;
    dataMax?: string;
    title?: string;
  }
  const url = { attachment: { url: 'https://records-canary.invalid/control.txt' } };
  const binary = { attachment: { data: 'QQ==' } };
  const absentReason = { extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason', valueCode: 'unknown' }] };
  const binarySlice: SliceFixture = { name: 'binary', urlMax: '0', dataMin: 1 };
  const urlSlice: SliceFixture = { name: 'url', urlMin: 1, urlMax: '1', dataMax: '0' };

  function fixture(slices: SliceFixture[], composite = false): StructureDefinition {
    const path = 'DocumentReference.content';
    const element: ElementDefinition[] = [{ id: path, path, min: 1, max: '*', slicing: {
      discriminator: [{ type: 'exists', path: 'attachment.url' }, ...(composite ? [{ type: 'pattern' as const, path: 'attachment.title' }] : [])],
      rules: 'open', ordered: false,
    } }];
    for (const slice of slices) {
      const id = `${path}:${slice.name}`;
      element.push({ id, path, sliceName: slice.name, min: slice.min ?? 0, max: slice.max ?? '*', type: [{ code: 'BackboneElement' }] });
      element.push({ id: `${id}.attachment`, path: `${path}.attachment`, min: 1, max: '1' });
      element.push({ id: `${id}.attachment.url`, path: `${path}.attachment.url`, min: slice.urlMin, max: slice.urlMax });
      element.push({ id: `${id}.attachment.data`, path: `${path}.attachment.data`, min: slice.dataMin, max: slice.dataMax });
      if (slice.title !== undefined) element.push({ id: `${id}.attachment.title`, path: `${path}.attachment.title`, patternString: slice.title });
    }
    return { resourceType: 'StructureDefinition', name: 'ExistsFixture', status: 'active', kind: 'resource', abstract: false, url: 'https://independent.test/StructureDefinition/exists-unit-contract', type: 'DocumentReference', snapshot: { element } };
  }
  async function validate(profile: StructureDefinition, elements: unknown[]): Promise<ValidationIssue[]> {
    const validator = new SlicingValidator({ valueSetLoader: { loadValueSet: async () => { throw new Error('No terminology dependency in exists contract'); } } });
    return validator.validateSlicing(elements, 'DocumentReference.content', profile, null, 'DocumentReference.content');
  }
  const errors = (issues: ValidationIssue[]) => issues.filter(issue => ['error', 'fatal'].includes(issue.severity));
  const incomplete = (issues: ValidationIssue[]) => issues.some(issue => typeof issue.details === 'object' && issue.details?.validationComplete === false);
  const cardinality = (issues: ValidationIssue[], code: string, name: string) => issues.some(issue => issue.code === code && typeof issue.details === 'object' && issue.details?.sliceName === name);

  describe('exists slicing uses the exact element cardinality', () => {
    for (const reverse of [false, true]) {
      it(`accepts the actual MII URL slice with reverse=${reverse}`, async () => {
        const element = metadata.element as ElementDefinition[];
        const profile: StructureDefinition = { resourceType: 'StructureDefinition', name: 'ExistsFixture', status: 'active', kind: 'resource', abstract: false, url: metadata.canonical, version: metadata.version, type: 'DocumentReference', snapshot: { element: reverse ? [...element].reverse() : element } };
        expect(errors(await validate(profile, [url]))).toEqual([]);
      });
      it(`recognizes the actual MII binary slice with reverse=${reverse}`, async () => {
        const element = metadata.element as ElementDefinition[];
        const profile: StructureDefinition = { resourceType: 'StructureDefinition', name: 'ExistsFixture', status: 'active', kind: 'resource', abstract: false, url: metadata.canonical, version: metadata.version, type: 'DocumentReference', snapshot: { element: reverse ? [...element].reverse() : element } };
        const issues = await validate(profile, [binary]);
        expect(errors(issues)).toEqual([]);
        expect(issues.some(issue => issue.code === 'profile-slice-open-unmatched')).toBe(false);
      });
    }
    it('keeps the known binary data minimum when the discriminator proves absence of URL', async () => {
      expect((await validate(fixture([binarySlice, urlSlice]), [{ attachment: { title: 'missing' } }])).some(issue => issue.code === 'structural-cardinality-min')).toBe(true);
    });
    it('counts a meaningful primitive sidecar as present', async () => {
      expect(errors(await validate(fixture([binarySlice, urlSlice]), [{ attachment: { _url: absentReason } }]))).toEqual([]);
    });
    it('does not treat an empty sidecar as an existing URL', async () => {
      const issues = await validate(fixture([binarySlice, urlSlice]), [{ attachment: { data: 'QQ==', _url: {} } }]);
      expect(errors(issues)).toEqual([]);
      expect(issues.some(issue => issue.code === 'profile-slice-open-unmatched')).toBe(false);
    });
    it('keeps a genuine matched URL maximum', async () => {
      expect(cardinality(await validate(fixture([binarySlice, { ...urlSlice, max: '1' }]), [url, url]), 'profile-slice-max-cardinality', 'url')).toBe(true);
    });
    it('keeps a genuine unrelated URL minimum', async () => {
      expect(cardinality(await validate(fixture([binarySlice, { ...urlSlice, min: 1 }]), [binary]), 'profile-slice-min-cardinality', 'url')).toBe(true);
    });
    it('leaves optional discriminator metadata unverified', async () => {
      const issues = await validate(fixture([{ name: 'optional', urlMin: 0, urlMax: '1' }]), [url]);
      expect(errors(issues)).toEqual([]);
      expect(incomplete(issues)).toBe(true);
    });
    it('does not infer existence from a required ancestor', async () => {
      const issues = await validate(fixture([{ name: 'ancestor' }]), [url]);
      expect(errors(issues)).toEqual([]);
      expect(incomplete(issues)).toBe(true);
    });
    it('retains a possible minimum1 occurrence instead of reporting actual0', async () => {
      const issues = await validate(fixture([urlSlice, { name: 'unknown', min: 1, urlMin: 0, urlMax: '1' }]), [url]);
      expect(cardinality(issues, 'profile-slice-min-cardinality', 'unknown')).toBe(false);
      expect(incomplete(issues)).toBe(true);
    });
    it('retains the proved upper bound1 below minimum2', async () => {
      const issues = await validate(fixture([{ name: 'unknown', min: 2, urlMin: 0, urlMax: '1' }]), [url]);
      expect(cardinality(issues, 'profile-slice-min-cardinality', 'unknown')).toBe(true);
      expect(incomplete(issues)).toBe(true);
    });
    it('does not assign unknown exists metadata through a matching composite title', async () => {
      const issues = await validate(fixture([{ name: 'unknown', min: 1, urlMin: 0, urlMax: '1', title: 'match', dataMin: 1 }], true), [{ attachment: { title: 'match' } }]);
      expect(errors(issues)).toEqual([]);
      expect(incomplete(issues)).toBe(true);
    });
    it('keeps an independent composite mismatch despite unknown exists metadata', async () => {
      const issues = await validate(fixture([{ name: 'unknown', min: 1, urlMin: 0, urlMax: '1', title: 'match' }], true), [{ attachment: { title: 'different' } }]);
      expect(cardinality(issues, 'profile-slice-min-cardinality', 'unknown')).toBe(true);
      expect(incomplete(issues)).toBe(true);
    });
    it('reports ambiguous proved membership without arbitrarily applying child minima', async () => {
      const issues = await validate(fixture([{ ...urlSlice, name: 'first', min: 1, dataMin: 1, dataMax: undefined }, { ...urlSlice, name: 'second', min: 1 }]), [url]);
      expect(issues.some(issue => issue.code?.includes('ambiguous'))).toBe(true);
      expect(issues.some(issue => issue.code === 'structural-cardinality-min')).toBe(false);
      expect(cardinality(issues, 'profile-slice-min-cardinality', 'second')).toBe(false);
    });
  });

  describe('resolve()-based exists slicing discriminator (#1.5)', () => {
    const discriminator = { type: 'exists' as const, path: 'item.resolve().specimen' };
    const absentSlice: SliceDefinition = {
      sliceName: 'withoutSpecimen',
      path: 'List.entry',
      min: 0,
      max: '*',
      childMax: new Map([['specimen', 0]]),
    };
    const presentSlice: SliceDefinition = {
      sliceName: 'withSpecimen',
      path: 'List.entry',
      min: 0,
      max: '*',
      childMin: new Map([['specimen', 1]]),
    };
    const optionalSlice: SliceDefinition = {
      sliceName: 'optionalSpecimen',
      path: 'List.entry',
      min: 0,
      max: '*',
      childMin: new Map([['specimen', 0]]),
      childMax: new Map([['specimen', 1]]),
    };
    const targets: Record<string, unknown> = {
      'Observation/with-specimen': { resourceType: 'Observation', specimen: { reference: 'Specimen/1' } },
      'Observation/without-specimen': { resourceType: 'Observation', status: 'final' },
    };
    const resolver = (ref: string) => targets[ref] ?? null;

    it('matches absence (max: 0) slices only when the resolved child is absent', () => {
      expect(matchDiscriminator({ item: { reference: 'Observation/without-specimen' } }, absentSlice, discriminator, resolver, () => false, () => false)).toBe(true);
      expect(matchDiscriminator({ item: { reference: 'Observation/with-specimen' } }, absentSlice, discriminator, resolver, () => false, () => false)).toBe(false);
      expect(sliceHasDiscriminatorEvidence(absentSlice, discriminator)).toBe(true);
    });

    it('matches presence (min: 1) slices only when the resolved child is present', () => {
      expect(matchDiscriminator({ item: { reference: 'Observation/with-specimen' } }, presentSlice, discriminator, resolver, () => false, () => false)).toBe(true);
      expect(matchDiscriminator({ item: { reference: 'Observation/without-specimen' } }, presentSlice, discriminator, resolver, () => false, () => false)).toBe(false);
      expect(sliceHasDiscriminatorEvidence(presentSlice, discriminator)).toBe(true);
    });

    it('does not match optional (min: 0, max: 1) resolved exists slices', () => {
      expect(matchDiscriminator({ item: { reference: 'Observation/with-specimen' } }, optionalSlice, discriminator, resolver, () => false, () => false)).toBe(false);
      expect(matchDiscriminator({ item: { reference: 'Observation/without-specimen' } }, optionalSlice, discriminator, resolver, () => false, () => false)).toBe(false);
    });

    it('respects slice.max=0 when resolve() has no remainder path', () => {
      const prohibitedWholeSlice: SliceDefinition = { sliceName: 'prohibited', path: 'List.entry', min: 0, max: '0' };
      expect(matchDiscriminator(
        { item: { reference: 'Observation/without-specimen' } },
        prohibitedWholeSlice,
        { type: 'exists', path: 'item.resolve()' },
        resolver,
        () => false,
        () => false,
      )).toBe(false);
    });
  });
});

describe("slicing-extension-reslicing", () => {
  const ALT_ID_URL = 'http://hl7.org/fhir/StructureDefinition/auditevent-AlternativeUserID';
  const US_NPI_SYSTEM = 'http://hl7.org/fhir/sid/us-npi';
  const US_SSN_SYSTEM = 'http://hl7.org/fhir/sid/us-ssn';

  function buildExtensionResliceProfile(options: {
    discriminators?: Array<{ type: 'value' | 'pattern'; path: string }>;
    parentMin?: number;
  } = {}): StructureDefinition {
    return {
      resourceType: 'StructureDefinition',
      url: 'http://example.org/reslicedextension/StructureDefinition/MyAuditEventProfile',
      version: '0.1.0',
      name: 'MyAuditEventProfile',
      type: 'AuditEvent',
      status: 'active',
      kind: 'resource',
      abstract: false,
      snapshot: {
        element: [
          {
            id: 'AuditEvent.agent.extension',
            path: 'AuditEvent.agent.extension',
            min: 0,
            max: '*',
            slicing: {
              discriminator: options.discriminators ?? [{ type: 'value', path: 'url' }],
              rules: 'open',
              ordered: false,
            },
          },
          {
            id: 'AuditEvent.agent.extension:altid',
            path: 'AuditEvent.agent.extension',
            sliceName: 'altid',
            min: options.parentMin ?? 0,
            max: '*',
            type: [{ code: 'Extension', profile: [ALT_ID_URL] }],
          },
          {
            id: 'AuditEvent.agent.extension:altid/npi',
            path: 'AuditEvent.agent.extension',
            sliceName: 'altid/npi',
            min: 0,
            max: '1',
          },
          {
            id: 'AuditEvent.agent.extension:altid/npi.valueIdentifier',
            path: 'AuditEvent.agent.extension.valueIdentifier',
            min: 1,
            max: '1',
          },
          {
            id: 'AuditEvent.agent.extension:altid/npi.valueIdentifier.system',
            path: 'AuditEvent.agent.extension.valueIdentifier.system',
            min: 1,
            patternUri: US_NPI_SYSTEM,
          },
          {
            id: 'AuditEvent.agent.extension:altid/ssn',
            path: 'AuditEvent.agent.extension',
            sliceName: 'altid/ssn',
            min: 0,
            max: '1',
          },
          {
            id: 'AuditEvent.agent.extension:altid/ssn.valueIdentifier',
            path: 'AuditEvent.agent.extension.valueIdentifier',
            min: 1,
            max: '1',
          },
          {
            id: 'AuditEvent.agent.extension:altid/ssn.valueIdentifier.system',
            path: 'AuditEvent.agent.extension.valueIdentifier.system',
            min: 1,
            patternUri: US_SSN_SYSTEM,
          },
        ],
      },
    };
  }

  function altIdExtension(system: string, value: string): Record<string, unknown> {
    return {
      url: ALT_ID_URL,
      valueIdentifier: { system, value },
    };
  }

  describe('extension reslicing inheritance and cardinality', () => {
    const validator = new SlicingValidator();

    it('inherits parent extension url into reslices and reports ambiguity, max-cardinality, and pattern mismatch', async () => {
      const profile = buildExtensionResliceProfile({ parentMin: 2 });
      const elements = [
        altIdExtension(US_NPI_SYSTEM, '12345'),
        altIdExtension(US_SSN_SYSTEM, '67890'),
      ];

      const issues = await validator.validateSlicing(
        elements,
        'AuditEvent.agent.extension',
        profile,
        null,
        'AuditEvent.agent.extension',
        'R5',
        undefined,
        'AuditEvent.agent[0].extension',
      );

      const errors = issues.filter(issue => issue.severity === 'error');
      expect(errors.filter(issue => issue.code === 'profile-slice-ambiguous-match')).toHaveLength(2);
      expect(errors.filter(issue => issue.code === 'profile-slice-max-cardinality')).toEqual([
        expect.objectContaining({
          path: 'AuditEvent.agent[0].extension',
          details: expect.objectContaining({ sliceName: 'altid/npi' }),
        }),
      ]);
      expect(errors.filter(issue => issue.code === 'profile-slice-pattern-mismatch')).toEqual([
        expect.objectContaining({
          path: 'AuditEvent.agent[0].extension[1].valueIdentifier.system',
          details: expect.objectContaining({ sliceName: 'altid/npi' }),
        }),
      ]);
      // Reslice occurrences also satisfy the parent slice's min cardinality (min: 2).
      expect(errors.filter(issue => issue.code === 'profile-slice-min-cardinality')).toHaveLength(0);
      expect(errors).toHaveLength(4);
    });

    it('matches distinguishable leaf reslices without falling back to the parent slice and enforces reslice max', async () => {
      const profile = buildExtensionResliceProfile({
        discriminators: [
          { type: 'value', path: 'url' },
          { type: 'pattern', path: 'valueIdentifier.system' },
        ],
        parentMin: 2,
      });

      const validIssues = await validator.validateSlicing(
        [
          altIdExtension(US_NPI_SYSTEM, '12345'),
          altIdExtension(US_SSN_SYSTEM, '67890'),
        ],
        'AuditEvent.agent.extension',
        profile,
        null,
        'AuditEvent.agent.extension',
        'R5',
      );
      expect(validIssues.filter(issue => issue.severity === 'error')).toHaveLength(0);

      const duplicateNpiIssues = await validator.validateSlicing(
        [
          altIdExtension(US_NPI_SYSTEM, '12345'),
          altIdExtension(US_NPI_SYSTEM, '99999'),
        ],
        'AuditEvent.agent.extension',
        profile,
        null,
        'AuditEvent.agent.extension',
        'R5',
      );
      expect(duplicateNpiIssues.filter(issue => issue.code === 'profile-slice-max-cardinality')).toEqual([
        expect.objectContaining({
          details: expect.objectContaining({ sliceName: 'altid/npi' }),
        }),
      ]);
    });
  });
});

describe("slicing-generic-completeness", () => {
  const profile = 'https://example.test/StructureDefinition/synthetic-list';
  const definition: StructureDefinition = { resourceType: 'StructureDefinition', url: profile, name: 'SyntheticList',
    status: 'active', kind: 'resource', abstract: false, type: 'List' };
  const slice = (sliceName = 'A'): SliceDefinition => ({ sliceName, path: `List.entry:${sliceName}`, min: 1, max: '*' });
  const sdLoader = { loadProfile: async () => definition } as unknown as MultiAspectDeps['sdLoader'];
  const completeIssues = (severity: ValidationIssue['severity']): ValidationIssue[] => [{ aspect: 'profile', severity,
    code: severity === 'warning' ? 'constraint-violation-dom-6' : 'synthetic-complete-diagnostic', message: 'Synthetic complete diagnostic' }];
  function collected(issues: ValidationIssue[], evidenceIssues = issues) {
    const accepted = !issues.some(issue => ['error', 'fatal'].includes(issue.severity));
    return { isValid: accepted, structureDef: definition,
      aspects: [{ aspect: 'profile', isValid: accepted, issues, evidenceIssues, validationTime: 0 }] };
  }
  const unknownReferenceIssues = (discriminator: SlicingDiscriminator) => validateSlicingMatchSet({
    elements: [{ item: { reference: 'urn:uuid:synthetic-unreadable' } }], elementPath: 'List.entry', slices: [slice()],
    slicing: { rules: 'closed', discriminator: [discriminator] }, cardinalityMatches: new Map(), unmatchedElementCount: 1,
    hasUnresolvedReferenceDiscriminator: true, unresolvedDiscriminatorReadsTarget: discriminator.type !== 'type',
    hasUnresolvedSliceIdentity: false, referenceResolver: () => null,
  });
  async function assertUnknownThenRecovery(issues: ValidationIssue[]) {
    expect(issues[0]?.details).toMatchObject({ validationComplete: false, validationStatus: 'incomplete' });
    expect(projectSemanticAspectResult(collected(issues), resolveSemanticAspectPlan(['profile'])).isValid).toBe(false);
    let calls = 0; let recovered = false;
    const validateOne: ValidateOneFn = async () => { calls++; return collected(recovered ? completeIssues('warning') : issues); };
    const incomplete: ValidationIssue[] = [];
    const check = createProfileConformanceCheck({ sdLoader, validateOne, onIncomplete: issue => incomplete.push(issue), fhirVersion: 'R4', recursionDepth: 0 })!;
    const resource = { resourceType: 'List' };
    await expect(check(resource, profile)).resolves.toBeUndefined();
    await expect(check(resource, profile)).resolves.toBeUndefined();
    expect(calls).toBe(2); expect(incomplete).toHaveLength(2);
    recovered = true;
    await expect(check(resource, profile)).resolves.toBe(true);
    await expect(check(resource, profile)).resolves.toBe(true);
    expect(calls).toBe(4);
  }

  describe('Generic unresolved slicing preserves explicit completeness', () => {
    const cases: Array<[string, SlicingDiscriminator, ValidationIssue['severity']]> = [
      ['profile', { type: 'profile', path: 'item.resolve()' }, 'warning'],
      ['type', { type: 'type', path: 'item.resolve()' }, 'information'],
      ['value-status', { type: 'value', path: 'item.resolve().status' }, 'warning'],
      ['pattern-status', { type: 'pattern', path: 'item.resolve().status' }, 'warning'],
    ];
    it.each(cases)('%s reference remains unknown without changing severity', async (_name, discriminator, severity) => {
      const issues = unknownReferenceIssues(discriminator);
      expect(issues).toHaveLength(1); expect(issues[0]).toMatchObject({ code: 'profile-slice-validation-incomplete', severity,
        details: { reason: 'unresolved-reference-discriminator' } });
      await assertUnknownThenRecovery(issues);
    });
    it.each([
      ['resolved-exists', { type: 'exists', path: 'item.resolve().specimen' }],
      ['generic-value', { type: 'value', path: 'status' }],
    ] as const)('%s unresolved metadata cannot establish conformance', async (_name, discriminator) => {
      const assessed = assessSlicingVerifiability({ elementPath: 'List.entry', slices: [slice()],
        slicing: { rules: 'closed', discriminator: [discriminator] } });
      expect(assessed.blockingIssues).toHaveLength(1);
      expect(assessed.blockingIssues[0]).toMatchObject({ severity: 'information', details: { reason: 'unresolved-discriminator-metadata' } });
      await assertUnknownThenRecovery(assessed.blockingIssues);
    });
    it('partial slice metadata remains incomplete despite other loaded evidence', async () => {
      const assessed = assessSlicingVerifiability({ elementPath: 'List.entry', slices: [
        { ...slice(), childFixed: new Map([['status', 'final']]) }, slice('B'),
      ], slicing: { rules: 'closed', discriminator: [{ type: 'value', path: 'status' }] } });
      expect(assessed.blockingIssues).toEqual([]); expect(assessed.advisoryIssues).toHaveLength(1);
      expect(assessed.advisoryIssues[0]).toMatchObject({ severity: 'information', details: { reason: 'unresolved-slice-discriminator-metadata' } });
      await assertUnknownThenRecovery(assessed.advisoryIssues);
    });
  });

  describe('Completeness flags do not redefine ordinary findings or conformance scope', () => {
    it.each(['warning', 'information', 'error'] as const)('complete %s retains its known severity verdict', async severity => {
      let calls = 0; const issues = completeIssues(severity);
      const validateOne: ValidateOneFn = async () => { calls++; return collected(issues); };
      const check = createProfileConformanceCheck({ sdLoader, validateOne, fhirVersion: 'R4', recursionDepth: 0 })!;
      const resource = { resourceType: 'List' };
      await expect(check(resource, profile)).resolves.toBe(severity !== 'error');
      await expect(check(resource, profile)).resolves.toBe(severity !== 'error'); expect(calls).toBe(2);
      expect(issues[0].details).toBeUndefined();
    });
    it('suppressed unknown evidence still prevents complete true', async () => {
      let calls = 0; const evidence = unknownReferenceIssues({ type: 'type', path: 'item.resolve()' });
      const validateOne: ValidateOneFn = async () => { calls++; return collected([], evidence); };
      const check = createProfileConformanceCheck({ sdLoader, validateOne, fhirVersion: 'R4', recursionDepth: 0 })!;
      const resource = { resourceType: 'List' };
      await expect(check(resource, profile)).resolves.toBeUndefined(); await expect(check(resource, profile)).resolves.toBeUndefined(); expect(calls).toBe(2);
    });
    it('FHIR context does not reuse an unrelated complete verdict', async () => {
      let calls = 0;
      const validateOne: ValidateOneFn = async (_resource, _profile, version) => { calls++;
        return collected(version === 'R4' ? completeIssues('information') : unknownReferenceIssues({ type: 'type', path: 'item.resolve()' })); };
      const r4 = createProfileConformanceCheck({ sdLoader, validateOne, fhirVersion: 'R4', recursionDepth: 0 })!;
      const r5 = createProfileConformanceCheck({ sdLoader, validateOne, fhirVersion: 'R5', recursionDepth: 0 })!;
      const resource = { resourceType: 'List' };
      await expect(r4(resource, profile)).resolves.toBe(true); await expect(r4(resource, profile)).resolves.toBe(true);
      await expect(r5(resource, profile)).resolves.toBeUndefined(); await expect(r5(resource, profile)).resolves.toBeUndefined(); expect(calls).toBe(4);
    });
    it('nested depth does not reuse an unrelated complete verdict', async () => {
      let calls = 0;
      const validateOne: ValidateOneFn = async (_resource, _profile, _version, depth) => { calls++;
        return collected(depth === 1 ? completeIssues('information') : unknownReferenceIssues({ type: 'type', path: 'item.resolve()' })); };
      const shallow = createProfileConformanceCheck({ sdLoader, validateOne, fhirVersion: 'R4', recursionDepth: 0 })!;
      const deeper = createProfileConformanceCheck({ sdLoader, validateOne, fhirVersion: 'R4', recursionDepth: 1 })!;
      const resource = { resourceType: 'List' };
      await expect(shallow(resource, profile)).resolves.toBe(true); await expect(deeper(resource, profile)).resolves.toBeUndefined(); await expect(deeper(resource, profile)).resolves.toBeUndefined(); expect(calls).toBe(3);
    });
  });
});

describe("slicing-optional-fixed-child", () => {
  describe('optional fixed slice children', () => {
    it('does not require an optional fixed child', async () => {
      const profile: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/optional-fixed-child',
        name: 'OptionalFixedChild',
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
              },
            } as any,
            {
              id: 'Patient.identifier:test',
              path: 'Patient.identifier',
              sliceName: 'test',
              min: 0,
              max: '1',
              patternIdentifier: { system: 'http://example.org/id' },
            } as any,
            {
              id: 'Patient.identifier:test.use',
              path: 'Patient.identifier.use',
              min: 0,
              max: '1',
              fixedCode: 'official',
            } as any,
          ],
        },
      };

      const issues = await new SlicingValidator().validateSlicing(
        [{ system: 'http://example.org/id', value: '123' }],
        'Patient.identifier',
        profile,
      );

      expect(issues.filter(issue => issue.path?.endsWith('.use'))).toHaveLength(0);
    });

    it('does not require nested children below an absent optional ancestor', async () => {
      const profile: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/optional-ancestor',
        name: 'OptionalAncestor',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Practitioner',
        snapshot: {
          element: [
            {
              id: 'Practitioner.identifier',
              path: 'Practitioner.identifier',
              slicing: {
                discriminator: [{ type: 'value', path: 'system' }],
                rules: 'open',
              },
            } as any,
            {
              id: 'Practitioner.identifier:lanr',
              path: 'Practitioner.identifier',
              sliceName: 'lanr',
              min: 0,
              max: '1',
              patternIdentifier: { system: 'http://example.org/lanr' },
            } as any,
            {
              id: 'Practitioner.identifier:lanr.assigner',
              path: 'Practitioner.identifier.assigner',
              min: 0,
            } as any,
            {
              id: 'Practitioner.identifier:lanr.assigner.identifier.system',
              path: 'Practitioner.identifier.assigner.identifier.system',
              min: 1,
            } as any,
            {
              id: 'Practitioner.identifier:lanr.assigner.identifier.value',
              path: 'Practitioner.identifier.assigner.identifier.value',
              min: 1,
            } as any,
            {
              id: 'Practitioner.identifier:lanr.assigner.display',
              path: 'Practitioner.identifier.assigner.display',
              min: 1,
            } as any,
          ],
        },
      };

      const issues = await new SlicingValidator().validateSlicing(
        [{ system: 'http://example.org/lanr', value: '123456789' }],
        'Practitioner.identifier',
        profile,
      );

      expect(issues.filter(issue => issue.code === 'structural-cardinality-min')).toEqual([]);
    });
  });
});

describe("slicing-referenced-binding", () => {
  const path = 'Organization.extension';
  const libraryUrl = 'https://example.org/extension-library';
  const countryUrl = 'https://example.org/country';
  const bindingUrl = 'https://example.org/countries';
  const elementReference = {
    extension: [{
      url: 'http://hl7.org/fhir/StructureDefinition/elementdefinition-profile-element',
      valueString: 'Extension.extension:country',
    }],
  };
  const referencedType = { code: 'Extension', profile: [libraryUrl], _profile: [elementReference] };
  const library: StructureDefinition = {
    resourceType: 'StructureDefinition', url: libraryUrl, name: 'ExtensionLibrary',
    status: 'active', kind: 'complex-type', abstract: false, type: 'Extension',
    differential: { element: [
      { path: 'Extension.extension', sliceName: 'country' },
      { path: 'Extension.extension.url', fixedUri: countryUrl },
      { path: 'Extension.extension.value[x]', type: [{ code: 'Coding' }],
        binding: { strength: 'required', valueSet: bindingUrl } },
      { path: 'Extension.extension', sliceName: 'sibling' },
      { path: 'Extension.extension.value[x]', type: [{ code: 'Coding' }],
        binding: { strength: 'required', valueSet: 'https://example.org/sibling-codes' } },
    ] },
  };
  const profile: StructureDefinition = {
    ...library, url: 'https://example.org/organization', name: 'Organization',
    kind: 'resource', type: 'Organization', differential: undefined,
    snapshot: { element: [
      { id: path, path, slicing: { discriminator: [
        { type: 'value', path: 'url' }, { type: 'value', path: 'value.ofType(Coding)' },
      ], rules: 'closed' } },
      { id: `${path}:country`, path, sliceName: 'country', min: 0, max: '1',
        type: [referencedType],
      },
    ] },
  };

  function createValidator(resolveBinding = true, bindingStrength: 'required' | 'extensible' = 'required') {
    const validator = new SlicingValidator({ valueSetLoader: {
      loadValueSet: async url => resolveBinding && url === bindingUrl ? ['urn:country|DE'] : null,
    } });
    validator.setTypeProfileResolver(async url => url === libraryUrl ? {
      ...library, differential: { element: library.differential!.element.map(element => ({
        ...element, ...(element.binding ? { binding: { ...element.binding, strength: bindingStrength } } : {}),
      })) },
    } : null);
    return validator;
  }

  describe('required bindings from referenced profile elements', () => {
    const valid = { url: countryUrl, valueCoding: { system: 'urn:country', code: 'DE' } };

    it('uses the named slice binding relative to its own root', async () => {
      expect(await createValidator().validateSlicing([valid], path, profile)).toEqual([]);
    });

    it('rejects a code outside the referenced binding', async () => {
      const issues = await createValidator().validateSlicing([
        { url: countryUrl, valueCoding: { system: 'urn:country', code: 'XX' } },
      ], path, profile);
      expect(issues.some(issue => issue.code === 'profile-slice-closed-unmatched')).toBe(true);
      expect(issues.some(issue => issue.code === 'profile-slice-validation-error')).toBe(false);
    });

    it('enforces cardinality after matching the referenced slice', async () => {
      const issues = await createValidator().validateSlicing([valid, valid], path, profile);
      expect(issues.some(issue => issue.severity === 'error')).toBe(true);
      expect(issues.some(issue => issue.code === 'profile-slice-validation-error')).toBe(false);
    });

    it('reports incomplete slicing if the referenced binding cannot be loaded', async () => {
      const issues = await createValidator(false).validateSlicing([valid], path, profile);
      expect(issues).toContainEqual(expect.objectContaining({ code: 'profile-slice-validation-incomplete',
        details: expect.objectContaining({ validationComplete: false }) }));
      expect(issues.some(issue => issue.code === 'profile-slice-closed-unmatched')).toBe(false);
    });

    it('does not use extensible bindings as discriminator evidence', async () => {
      const issues = await createValidator(true, 'extensible').validateSlicing([valid], path, profile);
      expect(issues).toContainEqual(expect.objectContaining({ code: 'profile-slice-validation-incomplete',
        details: expect.objectContaining({ validationComplete: false }) }));
      expect(issues.some(issue => issue.code === 'profile-slice-closed-unmatched')).toBe(false);
    });
  });
});

describe("slicing-resolved-type-singleton", () => {
  interface Contract {
    id: string; types: (string | null)[]; min: number; max?: string; family?: string;
    requestVersion: string | null; duplicate?: boolean; displayMin?: number;
    targetMetaMatches?: boolean; referenceMetaMatches?: boolean;
    definition: { type: string; version?: string; fhirVersion?: string; foreignUrl?: boolean;
      fhirVersionGetterThrows?: boolean; versionGetterThrows?: boolean } | null;
    expected: { minErrors: number; closedErrors: number; incomplete: boolean;
      minActual?: number; maxErrors?: number; maxActual?: number; upperBound?: number; childRequiredErrors?: number };
  }

  const url = 'https://example.test/StructureDefinition/G6Target';
  function host(contract: Contract, canonical: string): StructureDefinition {
    return { resourceType: 'StructureDefinition', url: url + '-host', name: 'Host', status: 'active',
      kind: 'resource', abstract: false, type: 'List', snapshot: { element: [
        { id: 'List', path: 'List', min: 0, max: '1' },
        { id: 'List.entry', path: 'List.entry', min: 0, max: '*', type: [{ code: 'BackboneElement' }],
          slicing: { rules: 'closed', discriminator: [{ type: 'type', path: 'item.resolve()' }] } },
        { id: 'List.entry:A', path: 'List.entry', sliceName: 'A', min: contract.min,
          max: contract.max ?? '*', type: [{ code: 'BackboneElement' }] },
        { id: 'List.entry:A.item', path: 'List.entry.item', min: 1, max: '1',
          type: [{ code: 'Reference', targetProfile: [canonical] }] },
        ...(contract.displayMin ? [{ id: 'List.entry:A.item.display', path: 'List.entry.item.display',
          min: contract.displayMin, max: '1', type: [{ code: 'string' }] }] : []),
      ] } };
  }

  function definition(contract: Contract): StructureDefinition | null {
    if (!contract.definition) return null;
    const result: StructureDefinition = { resourceType: 'StructureDefinition',
      url: contract.definition.foreignUrl ? url + '-foreign' : url, name: 'Target', status: 'active',
      kind: 'resource', abstract: false, ...contract.definition };
    if (contract.definition.fhirVersionGetterThrows) Object.defineProperty(result, 'fhirVersion', {
      get() { throw new Error('Declared publication getter'); },
    });
    if (contract.definition.versionGetterThrows) Object.defineProperty(result, 'version', {
      get() { throw new Error('Declared business getter'); },
    });
    return result;
  }

  describe('Request-bound singleton post-resolve TYPE evidence', () => {
    it.each(contracts as Contract[])('$id', async contract => {
      const canonical = contract.requestVersion === null ? url : `${url}|${contract.requestVersion}`;
      const profile = host(contract, canonical), selected = definition(contract);
      const entries = contract.types.map((_type, index) => ({ item: { reference: `urn:g6:${index}`,
        ...(contract.referenceMetaMatches ? { meta: { profile: [canonical] } } : {}) } }));
      if (contract.duplicate) entries[1] = entries[0];
      const resource = { resourceType: 'List', entry: entries };
      const family = contract.family === 'R5' ? 'R5' : 'R4';
      const lookups: unknown[][] = []; let conformanceCalls = 0;
      const validator = new SlicingValidator({ valueSetLoader: { loadValueSet: async () => null } });
      validator.setTypeProfileResolver(async (requested, requestFamily, source) => {
        lookups.push([requested, requestFamily, source?.url]); return selected;
      });
      const issues = await validator.validateSlicing(entries, 'List.entry', profile, reference => {
        const type = contract.types[Number(reference.split(':').at(-1))];
        return type ? { resourceType: type,
          ...(contract.targetMetaMatches ? { meta: { profile: [canonical] } } : {}) } : null;
      }, 'List.entry', family, resource, 'List.entry', async () => {
        conformanceCalls++; throw new Error('TYPE must not establish PROFILE conformance');
      });
      const minimum = issues.filter(issue => issue.code === 'profile-slice-min-cardinality');
      const maximum = issues.filter(issue => issue.code === 'profile-slice-max-cardinality');
      const details = (issue: typeof issues[number] | undefined) => typeof issue?.details === 'object'
        && issue.details !== null ? issue.details : {};
      expect({ minErrors: minimum.length,
        closedErrors: issues.filter(issue => issue.code === 'profile-slice-closed-unmatched').length,
        incomplete: issues.some(issue => details(issue).validationComplete === false),
        minActual: details(minimum[0]).actual, maxErrors: maximum.length,
        maxActual: details(maximum[0]).actual, upperBound: details(minimum[0]).cardinalityUpperBound,
        childRequiredErrors: issues.filter(issue => issue.code === 'structural-cardinality-min'
          && details(issue).relativePath === 'item.display').length,
      }).toMatchObject(contract.expected);
      expect(conformanceCalls).toBe(0);
      expect(lookups.every(([requested, requestFamily, source]) => requested === canonical
        && requestFamily === family && source === profile.url)).toBe(true);
      expect(lookups.length).toBe(contract.types.some(Boolean) ? 1 : 0);
    });

    it.each([0, 1, 2])('does not prepare opaque or mismatched scope %s', async variant => {
      const contract = contracts[0] as Contract, profile = host(contract, url);
      const slice: SliceDefinition = { sliceName: 'A', path: 'List.entry',
        min: variant === 2 ? 0 : contract.min, max: '*',
        childTypes: new Map([['item', [{ code: 'Reference', targetProfile: [variant === 1 ? url + '-foreign' : url] }]]]) };
      let lookups = 0;
      const slices = [slice];
      expect(await prepareResolvedTypeEvidence({ elements: [{ item: { reference: 'urn:g6:0' } }], slices,
        slicing: { discriminator: [{ type: 'type', path: 'item.resolve()' }] }, referenceResolver: () => ({ resourceType: 'Observation' }),
        typeProfileResolver: async () => { lookups++; return definition(contract); },
        attestedGroup: variant !== 0, profile, elementPath: 'List.entry', fhirVersion: 'R4',
      })).toBe(slices);
      expect(lookups).toBe(0);
    });
  });
});

describe("slicing-snapshot-proof", () => {
  const field = 'List.entry';
  const core = 'http://hl7.org/fhir/StructureDefinition/';

  function profile(min = 2, discriminator: 'type' | 'profile' = 'type'): StructureDefinition {
    return {
      resourceType: 'StructureDefinition', url: 'https://synthetic.records.example/snapshot-proof',
      name: 'SnapshotProof', status: 'active', kind: 'resource', abstract: false, type: 'List',
      snapshot: { element: [
        { id: 'List', path: 'List', min: 0, max: '*' },
        { id: field, path: field, min: 0, max: '*', slicing: { discriminator: [{ type: discriminator, path: 'item.resolve()' }], rules: 'closed' } },
        ...(['Observation', 'Patient'] as const).flatMap((type, index) => {
          const sliceName = index === 0 ? 'A' : 'B';
          return [
            { id: `${field}:${sliceName}`, path: field, sliceName, min: index === 0 ? min : 0, max: '*' },
            { id: `${field}:${sliceName}.item`, path: `${field}.item`, min: 1, max: '1', type: [{ code: 'Reference', targetProfile: [`${core}${type}`] }] },
          ];
        }),
      ] },
    };
  }

  async function validate(definition: StructureDefinition, targetType?: 'Observation' | 'Patient') {
    const elements = [{ item: { reference: 'urn:uuid:snapshot-control' } }];
    const validator = new SlicingValidator({ valueSetLoader: { loadValueSet: async () => null } });
    validator.setTypeProfileResolver(async canonical => ({
      ...definition, url: canonical, type: canonical.slice(core.length),
      snapshot: { element: [] }, differential: undefined,
    }));
    return validator.validateSlicing(elements, field, definition,
      () => targetType ? { resourceType: targetType } : null,
      field, 'R4', { resourceType: 'List', entry: elements }, field);
  }

  const finiteMinimum = (issues: Awaited<ReturnType<typeof validate>>) => issues.filter(issue =>
    issue.code === 'profile-slice-min-cardinality' && typeof issue.details === 'object'
    && issue.details.cardinalityUpperBound !== undefined);

  describe('Finite slice bounds require snapshot metadata', () => {
    describe.each(['type', 'profile'] as const)('%s discriminator', discriminator => {
      it.each([
        { name: 'empty', elements: [] },
        { name: 'all-invalid', elements: [null, {}, 7, [], { path: '' }] },
      ])('$name snapshot cannot borrow a complete differential', async ({ elements }) => {
        const definition = profile(2, discriminator);
        definition.differential = definition.snapshot;
        (definition as unknown as Record<string, unknown>).snapshot = { element: elements };
        const issues = await validate(definition);
        expect(finiteMinimum(issues)).toEqual([]);
        expect(issues.some(issue => typeof issue.details === 'object'
          && issue.details.validationComplete === false)).toBe(true);
      });
    });

    it.each(['absent', 'missing-element', 'nonarray', 'root-only'] as const)('%s snapshot remains outside the finite proof', async mode => {
      const definition = profile();
      definition.differential = definition.snapshot;
      if (mode === 'absent') delete definition.snapshot;
      else (definition as unknown as Record<string, unknown>).snapshot = {
        element: mode === 'root-only' ? [definition.snapshot!.element![0]]
          : mode === 'nonarray' ? { id: 'List' } : undefined,
      };
      expect(finiteMinimum(await validate(definition))).toEqual([]);
    });

    it.each(['absent', 'conflicting', 'invalid'] as const)('%s differential cannot change a complete snapshot minimum', async mode => {
      const definition = profile();
      if (mode === 'conflicting') definition.differential = {
        element: definition.snapshot!.element!.map(element => ({ ...element, min: 0 })),
      };
      if (mode === 'invalid') (definition as unknown as Record<string, unknown>).differential = { element: [null, {}] };
      expect(finiteMinimum(await validate(definition))).toMatchObject([
        { severity: 'error', details: { cardinalityUpperBound: 1, occurrenceCount: 1 } },
      ]);
    });

    it.each([false, true])('feasible unknown membership stays incomplete with empty snapshot=%s', async empty => {
      const definition = profile(1);
      if (empty) { definition.differential = definition.snapshot; definition.snapshot = { element: [] }; }
      const issues = await validate(definition);
      expect(finiteMinimum(issues)).toEqual([]);
      expect(issues.some(issue => typeof issue.details === 'object'
        && issue.details.validationComplete === false)).toBe(true);
    });

    it('known membership remains accepted', async () => {
      expect((await validate(profile(1), 'Observation')).filter(issue => issue.severity === 'error')).toEqual([]);
    });

    it('known nonmembership retains its ordinary minimum', async () => {
      const issues = await validate(profile(1), 'Patient');
      expect(issues.filter(issue => issue.code === 'profile-slice-min-cardinality')).toHaveLength(1);
      expect(finiteMinimum(issues)).toEqual([]);
    });
  });
});
