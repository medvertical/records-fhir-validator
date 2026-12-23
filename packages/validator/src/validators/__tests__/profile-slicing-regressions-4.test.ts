import metadata from '../__fixtures__/slicing-resolved-code-mii-patho-metadata.json';
import type { ValidationIssue } from '@records-fhir/validation-types';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProfileSlicingValidation } from '../../core/executors/profile-slicing-validation.js';
import { resolveFhirSegmentValue } from '../../core/fhir-primitive-sidecar.js';
import { createProfileConformanceCheck, projectSemanticAspectResult, resolveSemanticAspectPlan } from '../../core/multi-aspect-profile-conformance.js';
import type { ElementDefinition, FhirVersionFamily, SlicingDefinition, SlicingDiscriminator, StructureDefinition } from '../../core/structure-definition-types.js';
import { getValueAtPath, type MultiAspectValidateResult } from '../../core/validation-utils.js';
import { createValidatorCoreRuntime } from '../../core/validator-engine-components';
import { copyProfilePackageProvenance, recordProfilePackageProvenance } from '../../package/canonical-pin-context.js';
import { testStructureDefinition } from './slicing-test-builders.js';
import { matchesPattern } from '../complies-with-slicing.js';
import { ConstraintValidator } from '../constraint-validator';
import { ElementRulesValidator } from '../deep-profile-validator.js';
import { datatypeConformingSlices, partialDatatypeMembership, prepareDatatypeProfileConformance, withSliceInstanceEvidence } from '../slice-datatype-conformance.js';
import { matchValueDiscriminator } from '../slice-discriminator-value-matchers.js';
import { extractSlicingInfo } from '../slice-info-extractor.js';
import { collectReferencedSliceChildren, mergeChildTypeProfileConstraints } from '../slice-info-inheritance';
import { createSliceElementIndex } from '../slice-info-input.js';
import type { SliceDefinition } from '../slice-preparation-scope.js';
import { matchResolvedTypeDiscriminator, matchTypeDiscriminator, typeCodeMatchesValue } from '../slice-type-discriminator.js';
import { inferType, valueCanIdentifyFixedSlice, valueMatchesFixedConstraint } from '../slice-utils.js';
import { prepareValidatedProfileConformance } from '../slice-validated-conformance.js';
import { validateSliceTypeProfileConstraints } from '../slicing-content-rules';
import { assignElementsToSlices } from '../slicing-match-policy.js';
import { assessSlicingVerifiability } from '../slicing-resolved-validation.js';
import { createIsolatedSlicingValueSetLoader, SlicingValidator } from '../slicing-validator.js';

describe("slice-child-type-profile-constraints", () => {
  // A Bundle entry slice whose `resource` child declares a Composition profile.
  // That profile slices its own `section` by code; those patterns describe the
  // section slices, not `resource.section` as a whole.
  const compositionProfile = {
    resourceType: 'StructureDefinition',
    url: 'http://example.org/StructureDefinition/composition-sliced',
    type: 'Composition',
    snapshot: {
      element: [
        { id: 'Composition', path: 'Composition' },
        { id: 'Composition.status', path: 'Composition.status', fixedCode: 'final' },
        { id: 'Composition.section', path: 'Composition.section' },
        { id: 'Composition.section:problems', path: 'Composition.section', sliceName: 'problems' },
        {
          id: 'Composition.section:problems.code',
          path: 'Composition.section.code',
          patternCodeableConcept: { coding: [{ system: 'http://loinc.org', code: '11450-4' }] },
        },
        { id: 'Composition.section:allergies', path: 'Composition.section', sliceName: 'allergies' },
        {
          id: 'Composition.section:allergies.code',
          path: 'Composition.section.code',
          patternCodeableConcept: { coding: [{ system: 'http://loinc.org', code: '48765-2' }] },
        },
      ],
    },
  } as unknown as StructureDefinition;

  describe('mergeChildTypeProfileConstraints', () => {
    it('keeps a slice-scoped pattern off the unsliced path', async () => {
      const childPatterns = new Map<string, unknown>();
      const childFixed = new Map<string, unknown>();
      await mergeChildTypeProfileConstraints(
        new Map([['resource', [{ code: 'Composition', profile: [compositionProfile.url] }]]]),
        childPatterns,
        childFixed,
        async () => compositionProfile,
      );

      expect(childPatterns.has('resource.section.code')).toBe(false);
      expect(childFixed.get('resource.status')).toBe('final');
    });

    it('merges nothing when the child declares alternative profiles', async () => {
      const childPatterns = new Map<string, unknown>();
      const childFixed = new Map<string, unknown>();
      await mergeChildTypeProfileConstraints(
        new Map([['resource', [
          { code: 'Composition', profile: [compositionProfile.url, 'http://example.org/other'] },
        ]]]),
        childPatterns,
        childFixed,
        async () => compositionProfile,
      );

      expect(childFixed.size).toBe(0);
    });
  });
});

describe("slice-element-index", () => {
  const path = 'Patient.identifier';
  const profile = (elements: ElementDefinition[]): StructureDefinition => ({
    resourceType: 'StructureDefinition', url: 'https://example.test/Patient', type: 'Patient',
    name: 'PatientPreparation', status: 'active', kind: 'resource', abstract: false,
    snapshot: { element: elements },
  });

  describe('slice element lookup preserves definition identity and order', () => {
    it.each([0, 12])('keeps duplicate-child precedence and sibling/reslice identity with %s extra slices', async extraSlices => {
      const elements: ElementDefinition[] = [
        { id: path, path, slicing: { rules: 'open', discriminator: [{ type: 'value', path: 'system' }] } },
        { id: `${path}:a`, path, sliceName: 'a' },
        { id: `${path}:ab`, path, sliceName: 'ab' },
        { id: `${path}:a/sub`, path, sliceName: 'a/sub' },
        { id: `${path}:a.system`, path: `${path}.system`, fixedUri: 'FIRST' },
        { id: `${path}:ab.system`, path: `${path}.system`, fixedUri: 'SIBLING' },
        { id: `${path}:a/sub.system`, path: `${path}.system`, fixedUri: 'RESLICE' },
        { id: `${path}:a.system`, path: `${path}.system`, fixedUri: 'LAST' },
      ];
      elements.push(...Array.from({ length: extraSlices }, (_, index) => ({
        id: `${path}:extra-${index}`, path, sliceName: `extra-${index}`,
      })));
      if (extraSlices) elements.push(...Array.from({ length: 300 }, (_, index) => ({
        id: `Patient.unrelated${index}`, path: `Patient.unrelated${index}`,
      })));
      const definition = profile(elements);
      if (extraSlices) recordProfilePackageProvenance(definition, 'example.fhir.package#1.0.0');
      const before = structuredClone(definition);
      copyProfilePackageProvenance(definition, before);
      const extract = () => extractSlicingInfo(path, definition, null, null, path);
      const result = await extract();
      expect(result?.slices.slice(0, 3).map(slice => [slice.sliceName, slice.childFixed?.get('system')]))
        .toEqual([['a', 'LAST'], ['ab', 'SIBLING'], ['a/sub', 'RESLICE']]);
      expect(result?.slices[0].localProfileDiscriminatorElements?.filter(element => element.path === `${path}.system`))
        .toHaveLength(2);
      expect(definition).toEqual(before);
      elements[7].fixedUri = 'UPDATED';
      expect((await extract())?.slices[0].childFixed?.get('system')).toBe('UPDATED');
      elements[7].id = `${path}:ab.system`;
      expect((await extract())?.slices.slice(0, 2).map(slice => slice.childFixed?.get('system')))
        .toEqual(['FIRST', 'UPDATED']);
    });

    it('retains deepest-first ancestor resolution and duplicate ancestor order', async () => {
      const target = 'Patient.contact.identifier';
      const ancestorId = 'Patient.contact:official';
      const elements: ElementDefinition[] = [
        { id: 'Patient', path: 'Patient', type: [{ code: 'Patient', profile: ['root'] }] },
        { id: ancestorId, path: 'Patient.contact', type: [{ code: 'BackboneElement', profile: ['deep-first'] }] },
        { id: `${ancestorId}.identifier`, path: target, slicing: { rules: 'open', discriminator: [{ type: 'value', path: 'system' }] } },
        { id: ancestorId, path: 'Patient.contact', type: [{ code: 'BackboneElement', profile: ['deep-second'] }] },
        { id: `${ancestorId}.identifier:mrn`, path: target, sliceName: 'mrn' },
        ...Array.from({ length: 11 }, (_, index) => ({
          id: `${ancestorId}.identifier:extra-${index}`, path: target, sliceName: `extra-${index}`,
        })),
        ...Array.from({ length: 200 }, (_, index) => ({ id: `Patient.unrelated${index}`, path: `Patient.unrelated${index}` })),
      ];
      const resolve = vi.fn(async (url: string): Promise<StructureDefinition> => ({
        resourceType: 'StructureDefinition', url, type: 'BackboneElement',
        name: 'AncestorPreparation', status: 'active', kind: 'complex-type', abstract: false, snapshot: { element: [
          { id: 'BackboneElement.identifier:mrn', path: 'BackboneElement.identifier', sliceName: 'mrn' },
          { id: 'BackboneElement.identifier:mrn.system', path: 'BackboneElement.identifier.system', fixedUri: url },
        ] },
      }));
      const result = await extractSlicingInfo(target, profile(elements), resolve, null);
      expect(resolve.mock.calls.map(([url]) => url)).toEqual(Array.from({ length: 12 }, () => ['deep-first', 'deep-second', 'root']).flat());
      expect(result?.slices[0].childFixed?.get('system')).toBe('deep-first');
    });

    it('falls back without dropping descendants when malformed ID nesting exceeds the index bound', () => {
      const elements = Array.from({ length: 370 }, (_, depth) => ({
        id: `Patient.identifier${'.nested'.repeat(depth)}`, path, sliceName: `slice-${depth}`,
      }));
      const index = createSliceElementIndex(elements, elements)!;
      expect(index.descendants(`${path}.`)).toEqual(elements.slice(1));
      expect(index.descendants(`${path}.nested.`)).toEqual(elements.slice(2));
    });

    it('does not silently discard malformed IDs at the constraint-projection boundary', async () => {
      const definition = profile([
        { id: path, path, slicing: { rules: 'open', discriminator: [{ type: 'value', path: 'system' }] } },
        { id: `${path}:mrn`, path, sliceName: 'mrn' },
        ...Array.from({ length: 11 }, (_, index) => ({ id: `${path}:extra-${index}`, path, sliceName: `extra-${index}` })),
        ...Array.from({ length: 200 }, (_, index) => ({ id: `Patient.unrelated${index}`, path: `Patient.unrelated${index}` })),
        { id: 42 as unknown as string, path: 'Patient.unrelated' },
      ]);
      await expect(extractSlicingInfo(path, definition, null, null)).rejects.toThrow();
    });
  });
});

describe("slice-fixed-value-matching", () => {
  describe('slice-fixed-value-matching and ElementRulesValidator fixed decomposition', () => {
    it('identifies fixedCodeableConcept/fixedCoding slices when extra fields are present while still failing exact fixed validation', () => {
      const fixedCodeableConcept = { coding: [{ system: 'http://loinc.org', code: '48765-2' }] };
      const actualWithExtras = {
        coding: [{
          system: 'http://loinc.org',
          version: 'current',
          code: '48765-2',
          display: 'Allergies and adverse reactions',
        }],
        text: 'Allergies',
      };
      const wrongCode = { coding: [{ system: 'http://loinc.org', code: '99999-9' }] };

      expect(valueCanIdentifyFixedSlice(actualWithExtras, fixedCodeableConcept, 'fixedCodeableConcept')).toBe(true);
      expect(valueCanIdentifyFixedSlice(wrongCode, fixedCodeableConcept, 'fixedCodeableConcept')).toBe(false);
      expect(valueMatchesFixedConstraint(actualWithExtras, fixedCodeableConcept, 'fixedCodeableConcept')).toBe(false);

      const fixedCoding = { system: 'http://loinc.org', code: '48765-2' };
      expect(valueCanIdentifyFixedSlice({ ...fixedCoding, display: 'Allergies' }, fixedCoding, 'fixedCoding')).toBe(true);
      expect(valueMatchesFixedConstraint({ ...fixedCoding, display: 'Allergies' }, fixedCoding, 'fixedCoding')).toBe(false);
    });

    it('emits per-leaf profile-fixed-value-mismatch paths in ElementRulesValidator for complex fixed objects', () => {
      const validator = new ElementRulesValidator();
      const issues = validator.validate(
        {
          coding: [{
            system: 'http://loinc.org',
            version: 'current',
            code: '56445-0',
            display: 'Medication summary Doc',
          }],
          text: 'Meds doc',
        },
        {
          id: 'Composition.type',
          path: 'Composition.type',
          type: [{ code: 'CodeableConcept' }],
          fixedCodeableConcept: {
            coding: [{ system: 'http://loinc.org', code: '56445-0' }],
          },
        },
        'Composition.type',
        'http://example.org/fhir/StructureDefinition/demo-profile-1',
      );

      expect(issues.map(i => [i.code, i.path])).toEqual([
        ['profile-fixed-value-mismatch', 'Composition.type.coding[0].version'],
        ['profile-fixed-value-mismatch', 'Composition.type.coding[0].display'],
        ['profile-fixed-value-mismatch', 'Composition.type.text'],
      ]);
    });

    it('identifies value-discriminated slices with coded fixed child constraints even when extra fields are present', () => {
      const slice: SliceDefinition = {
        sliceName: 'allergies',
        path: 'Composition.section',
        min: 0,
        max: '*',
        childFixed: new Map<string, unknown>([
          ['code', { coding: [{ system: 'http://loinc.org', code: '48765-2' }] }],
        ]),
      };

      const matchingSection = {
        code: {
          coding: [{
            system: 'http://loinc.org',
            version: 'current',
            code: '48765-2',
            display: 'Allergies and adverse reactions',
          }],
          text: 'Allergies',
        },
      };
      const wrongSection = {
        code: { coding: [{ system: 'http://loinc.org', code: '99999-9' }] },
      };

      expect(matchValueDiscriminator(matchingSection, slice, 'code', matchesPattern, () => false)).toBe(true);
      expect(matchValueDiscriminator(wrongSection, slice, 'code', matchesPattern, () => false)).toBe(false);
    });
  });
});

describe("slice-profile-nested-resource-context", () => {
  const canonical = 'http://fhir.ch/ig/ch-epr-fhir/StructureDefinition/ch-epr-fhir-humanname';
  const path = 'Bundle.entry.resource.name';
  const slicing = { discriminator: [{ type: 'profile' as const, path: '$this' }], rules: 'closed' as const };
  const slice: SliceDefinition = { sliceName: 'HumanName', path, min: 1, max: '1', type: [{ code: 'HumanName', profile: [canonical] }] };
  const profile = (expression: string): StructureDefinition => ({
    resourceType: 'StructureDefinition', url: canonical, name: 'OwnedNameContext', status: 'active', kind: 'complex-type', abstract: false,
    type: 'HumanName', snapshot: { element: [{ id: 'HumanName', path: 'HumanName', constraint: [{
      key: 'owned-nested-1', severity: 'error', human: 'The name belongs to the permitted containing resource context', expression,
    }] }] },
  });
  function fixture() {
    const permitted = { family: 'Muster', given: ['Franz'] };
    const rejected = { family: 'Muster', given: ['Franz'] };
    const patientP = { resourceType: 'Patient', gender: 'other', name: [permitted] };
    const patientN = { resourceType: 'Patient', gender: 'male', name: [rejected] };
    const bundle = { resourceType: 'Bundle', entry: [{ resource: patientP }, { resource: patientN }] };
    return { permitted, rejected, bundle };
  }
  const membership = (value: unknown) => partialDatatypeMembership(value)?.get('HumanName')
    ?? datatypeConformingSlices(value)?.has('HumanName');
  const host: StructureDefinition = { resourceType: 'StructureDefinition', url: 'https://example.test/StructureDefinition/AlternativeSource',
    name: 'NestedNameHost', status: 'active', kind: 'resource', abstract: false, type: 'Bundle', snapshot: { element: [
      { id: 'Bundle', path: 'Bundle' },
      { id: 'Bundle.entry', path: 'Bundle.entry', min: 0, max: '*', type: [{ code: 'BackboneElement' }] },
      { id: 'Bundle.entry.resource', path: 'Bundle.entry.resource', min: 1, max: '1', type: [{ code: 'Resource' }] },
      { id: path, path, min: 0, max: '*', type: [{ code: 'HumanName' }], slicing },
      { id: `${path}:HumanName`, path, sliceName: 'HumanName', min: 1, max: '1', type: [{ code: 'HumanName', profile: [canonical] }] },
    ] } };

  describe('nested datatype slice context follows its actual containing resource', () => {
    it('resolves two exact name identities to their own Patient P/N instead of Bundle', async () => {
      const { permitted, rejected, bundle } = fixture();
      await withSliceInstanceEvidence(async () => {
        await prepareDatatypeProfileConformance([permitted, rejected], [slice], slicing,
          async () => profile("%resource.where(gender='other').exists()"), { fhirVersion: 'R4', rootResource: bundle, elementPath: path });
        expect(membership(permitted)).toBe(true);
        expect(membership(rejected)).toBe(false);
      });
    });

    it('retains the actual outer Bundle as rootResource beside the nearest Patient', async () => {
      const { permitted, rejected, bundle } = fixture();
      await withSliceInstanceEvidence(async () => {
        await prepareDatatypeProfileConformance([permitted, rejected], [slice], slicing,
          async () => profile("%rootResource.resourceType='Bundle'"), { fhirVersion: 'R4', rootResource: bundle, elementPath: path });
        expect(membership(permitted)).toBe(true);
        expect(membership(rejected)).toBe(true);
      });
    });

    it('keeps a datum not located by identity at the supplied root path U', async () => {
      const { bundle } = fixture();
      const orphan = { family: 'Muster', given: ['Franz'] };
      await withSliceInstanceEvidence(async () => {
        await prepareDatatypeProfileConformance([orphan], [slice], slicing,
          async () => profile("%resource.where(gender='other').exists()"), { fhirVersion: 'R4', rootResource: bundle, elementPath: path });
        expect(datatypeConformingSlices(orphan)).toBeUndefined();
        expect(partialDatatypeMembership(orphan)!.has('HumanName')).toBe(true);
        expect(partialDatatypeMembership(orphan)!.get('HumanName')).toBeUndefined();
      });
    });

    it('keeps the real ProfileSlicingValidation caller and matched constraint stage in the same Patient/Bundle context', async () => {
      const { bundle } = fixture();
      const validator = new SlicingValidator({ valueSetLoader: { loadValueSet: async () => null } });
      validator.setTypeProfileResolver(async () => profile("%resource.where(gender='other').exists() and %rootResource.resourceType='Bundle'"));
      const issues = await new ProfileSlicingValidation(validator).validate({ extensionIssues: [], resource: bundle,
        structureDef: host, fhirVersion: 'R4', getValueAtPath });
      expect(issues.filter(issue => issue.path?.startsWith('Bundle.entry[0].resource.name') && issue.severity === 'error')).toEqual([]);
      expect(issues.filter(issue => issue.code === 'profile-slice-min-cardinality').map(issue => issue.path)).toEqual(['Bundle.entry[1].resource.name']);
      expect(issues.some(issue => typeof issue.details === 'object' && issue.details?.validationComplete === false)).toBe(false);
    });
  });
});

describe("slice-resolved-base-target-type", () => {
  describe('matchResolvedTypeDiscriminator base targetProfile matching', () => {
    it('matches a single closed slice targeting a core FHIR resource base URL without requiring meta.profile', () => {
      const slice: SliceDefinition = {
        sliceName: 'prosthesis',
        element: {
          id: 'Appointment.supportingInformation:prosthesis',
          path: 'Appointment.supportingInformation',
          sliceName: 'prosthesis',
          min: 0,
          max: '1',
          type: [{
            code: 'Reference',
            targetProfile: ['http://hl7.org/fhir/StructureDefinition/Device'],
          }],
        },
        min: 0,
        max: '1',
        type: [{
          code: 'Reference',
          targetProfile: ['http://hl7.org/fhir/StructureDefinition/Device'],
        }],
      };

      expect(
        matchResolvedTypeDiscriminator(
          { resourceType: 'Device', id: 'DeviceExample' },
          slice,
          '',
          [slice],
          '$this.resolve()',
        ),
      ).toBe(true);

      expect(
        matchResolvedTypeDiscriminator(
          { resourceType: 'Patient', id: 'PatientExample' },
          slice,
          '',
          [slice],
          '$this.resolve()',
        ),
      ).toBe(false);
    });

    it('does not blindly match a single slice targeting a custom profile URL when meta.profile is absent', () => {
      const slice: SliceDefinition = {
        sliceName: 'customDevice',
        element: {
          id: 'Appointment.supportingInformation:customDevice',
          path: 'Appointment.supportingInformation',
          sliceName: 'customDevice',
          min: 0,
          max: '1',
          type: [{
            code: 'Reference',
            targetProfile: ['http://example.org/StructureDefinition/CustomDevice'],
          }],
        },
        min: 0,
        max: '1',
        type: [{
          code: 'Reference',
          targetProfile: ['http://example.org/StructureDefinition/CustomDevice'],
        }],
      };

      expect(
        matchResolvedTypeDiscriminator(
          { resourceType: 'Device', id: 'DeviceExample' },
          slice,
          '',
          [slice],
          '$this.resolve()',
        ),
      ).toBe(false);
    });
  });
});

describe("slice-resource-kind-partial-conformance", () => {
  const path = 'Bundle.entry';
  const canonical = (name: string) => `https://example.test/StructureDefinition/OwnedResourceKind${name}`;
  const host: StructureDefinition = {
    resourceType: 'StructureDefinition', url: canonical('Host'), name: 'OwnedResourceKindHost',
    status: 'active', kind: 'resource', abstract: false, type: 'Bundle', fhirVersion: '4.0.1', snapshot: { element: [
      { id: 'Bundle', path: 'Bundle' },
      { id: path, path, min: 0, max: '*', type: [{ code: 'BackboneElement' }],
        slicing: { discriminator: [{ type: 'profile', path: 'resource' }], rules: 'closed' } },
      ...['ListU', 'PatientRequired'].flatMap(name => [
        { id: `${path}:${name}`, path, sliceName: name, min: 1, max: '1', type: [{ code: 'BackboneElement' }] },
        { id: `${path}:${name}.resource`, path: `${path}.resource`, min: 1, max: '1',
          type: [{ code: 'Resource', profile: [canonical(name)] }] },
      ]),
    ] },
  };
  const list: StructureDefinition = {
    resourceType: 'StructureDefinition', url: canonical('ListU'), name: 'OwnedResourceKindList', status: 'active',
    kind: 'resource', abstract: false, type: 'List', fhirVersion: '4.0.1', snapshot: { element: [
      { id: 'List', path: 'List', constraint: [{ key: 'own-kind-unknown-1', severity: 'error',
        human: 'This owned List invariant must be evaluated before membership is known', expression: 'thisFunctionIsNotDefined()' }] },
      { id: 'List.code', path: 'List.code', min: 1, max: '1', patternCodeableConcept: { coding: [{ code: 'submissionset' }] } },
    ] },
  };
  const patient: StructureDefinition = {
    resourceType: 'StructureDefinition', url: canonical('PatientRequired'), name: 'OwnedResourceKindPatient', status: 'active',
    kind: 'resource', abstract: false, type: 'Patient', fhirVersion: '4.0.1', snapshot: { element: [
      { id: 'Patient', path: 'Patient', min: 0, max: '1' },
      { id: 'Patient.active', path: 'Patient.active', min: 0, max: '1', type: [{ code: 'boolean' }] },
    ] },
  };
  async function run(knownPatientType: boolean | 'Resource' | 'DomainResource', suppliedCallback: boolean, concreteListSpec = false) {
    const value = { resourceType: 'List', code: { coding: [{ code: 'submissionset' }] } };
    const entries = [{ resource: value }];
    const bundle = { resourceType: 'Bundle', entry: entries };
    const unresolved = { ...patient, type: undefined } as unknown as StructureDefinition;
    const generic = typeof knownPatientType === 'string' ? {
      ...patient, type: knownPatientType, abstract: true,
      snapshot: { element: [{ id: knownPatientType, path: knownPatientType, min: 0, max: '1' }] },
    } : undefined;
    const validator = new SlicingValidator({ valueSetLoader: { loadValueSet: async () => null } });
    validator.setTypeProfileResolver(async requested => requested === list.url ? list
      : requested === patient.url ? generic ?? (knownPatientType ? patient : unresolved) : null);
    const selectedHost = concreteListSpec ? { ...host, snapshot: { element: host.snapshot!.element.map(element =>
      element.id === `${path}:PatientRequired.resource` ? { ...element, type: [{ code: 'List', profile: [patient.url] }] } : element,
    ) } } : host;
    const issues = await validator.validateSlicing(entries, path, selectedHost, null, path, 'R4', bundle, path,
      suppliedCallback ? async () => undefined : undefined);
    return { issues,
      incomplete: issues.some(issue => typeof issue.details === 'object' && issue.details?.validationComplete === false),
    };
  }
  function expectPatientMinimum(result: Awaited<ReturnType<typeof run>>) {
    const minima = result.issues.filter(issue => issue.code === 'profile-slice-min-cardinality');
    expect(minima).toHaveLength(1);
    expect(minima[0].ruleId).toBe('slice-min-PatientRequired');
    expect(result.incomplete).toBe(true);
    expect(result.issues.some(issue => issue.code === 'profile-slice-closed-unmatched')).toBe(false);
  }

  describe('Independent Resource-kind rejection beside local profile U', () => {
    it('retains Patient-min1 N from the loaded different SD.type without a callback or TYPE discriminator', async () => {
      expectPatientMinimum(await run(true, false));
    });

    it('retains the same independent kind N with a supplied callback U', async () => {
      expectPatientMinimum(await run(true, true));
    });

    it.each([false, true])('keeps an owner without declared SD.type U, suppliedCallback=%s', async suppliedCallback => {
      const result = await run(false, suppliedCallback);
      expect(result.issues.filter(issue => issue.code === 'profile-slice-min-cardinality')).toEqual([]);
      expect(result.incomplete).toBe(true);
      expect(result.issues.some(issue => issue.code === 'profile-slice-closed-unmatched')).toBe(false);
    });
    it.each(['Resource', 'DomainResource'] as const)('keeps a loaded generic %s SD.type U beside List U', async generic => {
      const result = await run(generic, false);
      expect(result.issues.filter(issue => issue.code === 'profile-slice-min-cardinality')).toEqual([]);
      expect(result.incomplete).toBe(true);
      expect(result.issues.some(issue => issue.code === 'profile-slice-closed-unmatched')).toBe(false);
    });
    it.each(['Resource', 'DomainResource'] as const)('keeps loaded generic %s U when a concrete List element type admits the value', async generic => {
      const result = await run(generic, false, true);
      expect(result.issues.filter(issue => issue.code === 'profile-slice-min-cardinality')).toEqual([]);
      expect(result.incomplete).toBe(true);
      expect(result.issues.some(issue => issue.code === 'profile-slice-closed-unmatched')).toBe(false);
    });
  });
});

describe("slice-resource-type-inheritance", () => {
  const resourceSlice: SliceDefinition = {
    sliceName: 'admitted', path: 'Bundle.entry', min: 1, max: '*', type: [{ code: 'BackboneElement' }],
    childTypes: new Map([['resource', [{ code: 'Resource' }]]]),
  };
  const elementOnly = { id: 'synthetic', extension: [{ url: 'http://example.test/ext', valueString: 'synthetic' }] };

  describe('Resource type discriminator inheritance', () => {
    it.each(['Patient', 'Bundle', 'Parameters', 'Binary'])('admits concrete %s as Resource', resourceType => {
      const value = { resourceType };
      expect(typeCodeMatchesValue('Resource', inferType(value), value)).toBe(true);
      expect(matchTypeDiscriminator({ resource: value }, resourceSlice, 'resource')).toBe(true);
    });

    it.each(['Signature', 'Identifier', 'Resource', 'DomainResource', 'CanonicalResource', 'MetadataResource', 'UnknownSyntheticType', 'patient'])('does not certify marker %s as a concrete Resource', resourceType => {
      const value = { resourceType };
      expect(typeCodeMatchesValue('Resource', inferType(value), value)).toBe(false);
      expect(matchTypeDiscriminator({ resource: value }, resourceSlice, 'resource')).toBe(false);
    });

    it.each([null, 'Patient', [{ resourceType: 'Patient' }], { meta: { profile: ['http://hl7.org/fhir/StructureDefinition/Patient'] } }])('does not certify non-resource value %j', value => {
      expect(typeCodeMatchesValue('Resource', inferType(value), value)).toBe(false);
    });

    it.each(['Resource', 'DomainResource'])('does not admit id/extension-only elements as %s', expectedType => {
      expect(typeCodeMatchesValue(expectedType, inferType(elementOnly), elementOnly)).toBe(false);
    });

    it.each(['Identifier', 'Quantity'])('keeps extension-only datatype %s membership', expectedType => {
      expect(typeCodeMatchesValue(expectedType, inferType(elementOnly), elementOnly)).toBe(true);
    });

    it('retains stronger choice type evidence against a contradictory resource marker', () => {
      const value = resolveFhirSegmentValue({ valueCoding: { resourceType: 'Patient' } }, 'value[x]');
      expect(inferType(value)).toBe('Coding');
      expect(typeCodeMatchesValue('Resource', inferType(value), value)).toBe(false);
      expect(matchTypeDiscriminator({ resource: value }, resourceSlice, 'resource')).toBe(false);
    });

    it('keeps concrete resource type comparisons', () => {
      const value = { resourceType: 'Patient' };
      expect(typeCodeMatchesValue('Patient', inferType(value), value)).toBe(true);
      expect(typeCodeMatchesValue('Observation', inferType(value), value)).toBe(false);
    });
  });
});

describe("slice-resource-unknown-conformance", () => {
  const canonical = 'https://profiles.ihe.net/ITI/MHD/StructureDefinition/IHE.MHD.Minimal.SubmissionSet';
  const path = 'Bundle.entry';
  const host: StructureDefinition = {
    resourceType: 'StructureDefinition', url: 'https://example.test/StructureDefinition/Loop90ResourceUnknownHost',
    name: 'ResourceUnknownHost', status: 'active', kind: 'resource', abstract: false, type: 'Bundle', fhirVersion: '4.0.1',
    snapshot: { element: [
      { id: 'Bundle', path: 'Bundle' },
      { id: path, path, min: 0, max: '*', type: [{ code: 'BackboneElement' }],
        slicing: { discriminator: [{ type: 'profile', path: 'resource' }], rules: 'closed' } },
      { id: `${path}:SubmissionSet`, path, sliceName: 'SubmissionSet', min: 1, max: '1', type: [{ code: 'BackboneElement' }] },
      { id: `${path}:SubmissionSet.resource`, path: `${path}.resource`, min: 1, max: '1',
        type: [{ code: 'Resource', profile: [canonical] }] },
    ] },
  };
  const readable = (expression: string): StructureDefinition => ({
    resourceType: 'StructureDefinition', url: canonical, name: 'ReadableUnknownList', status: 'active',
    kind: 'resource', abstract: false, type: 'List', fhirVersion: '4.0.1', snapshot: { element: [
      { id: 'List', path: 'List', constraint: [{ key: 'own-unknown-1', severity: 'error',
        human: 'The imported root invariant must be evaluated before conformance can be known', expression }] },
      { id: 'List.code', path: 'List.code', min: 1, max: '1',
        patternCodeableConcept: { coding: [{ code: 'submissionset' }] } },
    ] },
  });
  async function run(count: number, expression: string, claimProfile: boolean, suppliedCallback: boolean | 'P' | 'N') {
    const entries = Array.from({ length: count }, () => ({ resource: {
      resourceType: 'List', code: { coding: [{ code: 'submissionset' }] },
      ...(claimProfile ? { meta: { profile: [canonical] } } : {}),
    } }));
    const bundle = { resourceType: 'Bundle', entry: entries };
    let callbackCalls = 0;
    const validator = new SlicingValidator({ valueSetLoader: { loadValueSet: async () => null } });
    validator.setTypeProfileResolver(async requested => requested === canonical ? readable(expression) : null);
    const issues = await validator.validateSlicing(entries, path, host, null, path, 'R4', bundle, path,
      suppliedCallback ? async () => { callbackCalls++; return suppliedCallback === 'P' ? true : suppliedCallback === 'N' ? false : undefined; } : undefined);
    return { issues, callbackCalls };
  }
  const incomplete = (issues: Awaited<ReturnType<typeof run>>['issues']) =>
    issues.some(issue => typeof issue.details === 'object' && issue.details?.validationComplete === false);
  const sliceErrors = (issues: Awaited<ReturnType<typeof run>>['issues']) => issues.filter(issue =>
    issue.severity === 'error' && ['profile-slice-min-cardinality', 'profile-slice-max-cardinality',
      'profile-slice-closed-unmatched'].includes(issue.code ?? ''));

  describe('Resource profile unknown conformance', () => {
    it('keeps supplied callback U authoritative over a claimed meta.profile and sole admitted type', async () => {
      const result = await run(1, 'thisFunctionIsNotDefined()', true, true);
      expect(result.callbackCalls).toBeGreaterThan(0);
      expect(incomplete(result.issues)).toBe(true);
      expect(sliceErrors(result.issues)).toEqual([]);
    });

    it('does not count two supplied callback-U Resources as two proved slice members', async () => {
      const result = await run(2, 'thisFunctionIsNotDefined()', true, true);
      expect(result.callbackCalls).toBeGreaterThan(0);
      expect(incomplete(result.issues)).toBe(true);
      expect(sliceErrors(result.issues)).toEqual([]);
    });

    it('keeps a single readable local profile with an unsupported invariant U without an external callback', async () => {
      const result = await run(1, 'thisFunctionIsNotDefined()', false, false);
      expect(result.callbackCalls).toBe(0);
      expect(incomplete(result.issues)).toBe(true);
      expect(sliceErrors(result.issues)).toEqual([]);
    });

    it('does not turn two local invariant-U Resources into a proved maximum violation through type fallback', async () => {
      const result = await run(2, 'thisFunctionIsNotDefined()', false, false);
      expect(incomplete(result.issues)).toBe(true);
      expect(sliceErrors(result.issues)).toEqual([]);
    });

    it('does not turn an evaluation-error U into a proved maximum violation through meta.profile', async () => {
      const result = await run(2, '%undefinedLoop90Variable', true, false);
      expect(incomplete(result.issues)).toBe(true);
      expect(sliceErrors(result.issues)).toEqual([]);
    });
    it('keeps a proved callback P maximum violation despite local invariant U', async () => {
      const result = await run(2, 'thisFunctionIsNotDefined()', true, 'P');
      expect(result.callbackCalls).toBeGreaterThan(0);
      expect(sliceErrors(result.issues).map(issue => issue.code)).toEqual(['profile-slice-max-cardinality']);
    });

    it('keeps a proved callback N minimum and closed rejection despite local invariant U', async () => {
      const result = await run(1, 'thisFunctionIsNotDefined()', true, 'N');
      expect(result.callbackCalls).toBeGreaterThan(0);
      expect(incomplete(result.issues)).toBe(false);
      expect(sliceErrors(result.issues).map(issue => issue.code).sort()).toEqual([
        'profile-slice-closed-unmatched', 'profile-slice-min-cardinality',
      ]);
    });
  });
});

describe("slice-validated-conformance-concurrency", () => {
  describe('prepareValidatedProfileConformance concurrency', () => {
    it('evaluates multiple distinct resources concurrently and preserves per-resource verdicts', async () => {
      const profileUrl = 'http://hl7.org/fhir/uv/ips/StructureDefinition/Condition-uv-ips';
      const slicing: SlicingDefinition = {
        discriminator: [{ type: 'profile', path: 'resource' }],
        rules: 'open',
      };
      const slices: SliceDefinition[] = [{
        sliceName: 'condition',
        path: 'Bundle.entry',
        min: 0,
        max: '*',
        childTypes: new Map([['resource', [{ code: 'Resource', profile: [profileUrl] }]]]),
      }];

      const c1 = { resourceType: 'Condition', id: 'c1' };
      const c2 = { resourceType: 'Condition', id: 'c2' };
      const c3 = { resourceType: 'Condition', id: 'c3' };
      const entries = [{ resource: c1 }, { resource: c2 }, { resource: c3 }, { resource: c1 }];

      let inFlight = 0;
      let maxInFlight = 0;
      let calls = 0;
      let releaseWave!: () => void;
      const waveGate = new Promise<void>(resolve => { releaseWave = resolve; });

      const prepared = await prepareValidatedProfileConformance(
        entries,
        slices,
        slicing,
        async () => ({ type: 'Condition', url: profileUrl }),
        async (resource) => {
          calls++;
          inFlight++;
          if (inFlight > maxInFlight) maxInFlight = inFlight;
          if (inFlight === 3) releaseWave();
          await waveGate;
          inFlight--;
          return (resource as { id?: string }).id !== 'c2';
        },
      );

      expect(maxInFlight).toBe(3);
      expect(calls).toBe(3); // c1 deduplicated across 2 entries -> 3 distinct resources
      expect(prepared[0].validatedProfileConformance?.(c1, [profileUrl])).toBe(true);
      expect(prepared[0].validatedProfileConformance?.(c2, [profileUrl])).toBe(false);
      expect(prepared[0].validatedProfileConformance?.(c3, [profileUrl])).toBe(true);
    });
  });
});

describe("slicing-binding-diagnostic", () => {
  const valueSet = 'https://example.test/ValueSet/report-codes|1';
  const elementPath = 'DiagnosticReport.code.coding';
  const profile = testStructureDefinition({ type: 'DiagnosticReport', snapshot: { element: [
    { id: elementPath, path: elementPath, slicing: { discriminator: [{ type: 'value', path: '$this' }], rules: 'closed' } },
    { id: `${elementPath}:procedure`, path: elementPath, sliceName: 'procedure', min: 1, max: '1',
      binding: { strength: 'required', valueSet } },
  ] } });
  const coding = { system: 'https://example.test/CodeSystem/procedures', code: 'known' };

  describe('Slicing diagnostics distinguish unresolved bindings from missing metadata', () => {
    it.each(['null', 'empty', 'failure'] as const)('names the declared ValueSet when its lookup returns %s', async kind => {
      const before = structuredClone(profile);
      const validator = new SlicingValidator({ valueSetLoader: { loadValueSet: async () => {
        if (kind === 'failure') throw new Error('Synthetic source failure');
        return kind === 'null' ? null : [];
      } } });
      const issues = await validator.validateSlicing([coding], elementPath, profile);
      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({ code: 'profile-slice-validation-incomplete', severity: 'information',
        details: { reason: 'unresolved-discriminator-binding', validationComplete: false,
          unresolvedDiscriminators: ['value:$this'], unresolvedValueSets: [valueSet] } });
      expect(issues[0].message).toContain('ValueSet membership');
      expect(issues[0].message).not.toContain('inherited');
      expect(profile).toEqual(before);
    });

    it('recovers when the declared binding is available and still reports genuine nonmembers', async () => {
      let available = false;
      const validator = new SlicingValidator({ valueSetLoader: {
        loadValueSet: async () => available ? [`${coding.system}|${coding.code}`] : null,
      } });
      expect((await validator.validateSlicing([coding], elementPath, profile))[0].details)
        .toMatchObject({ reason: 'unresolved-discriminator-binding', validationComplete: false });
      available = true;
      expect(await validator.validateSlicing([coding], elementPath, profile)).toEqual([]);
      const rejected = await validator.validateSlicing([{ ...coding, code: 'outside' }], elementPath, profile);
      expect(rejected.some(issue => issue.code === 'profile-slice-closed-unmatched')).toBe(true);
      expect(rejected.some(issue => issue.code === 'profile-slice-validation-incomplete')).toBe(false);
    });

    it('identifies unresolved child bindings only on the discriminator path', () => {
      const slice: SliceDefinition = { sliceName: 'bound', path: 'Observation.component', min: 0, max: '*',
        childBindingValueSets: new Map([['code', valueSet], ['unrelated', 'https://example.test/unrelated']]) };
      const assessment = assessSlicingVerifiability({ elementPath: slice.path, slices: [slice],
        slicing: { rules: 'open', discriminator: [{ type: 'value', path: '$this.code' }] } });
      expect(assessment.blockingIssues[0].details).toMatchObject({ reason: 'unresolved-discriminator-binding',
        unresolvedValueSets: [valueSet], validationComplete: false });
    });

    it('keeps a partial match usable while reporting the unresolved sibling binding', () => {
      const slices: SliceDefinition[] = [
        { sliceName: 'known', path: elementPath, min: 0, max: '1', fixed: coding },
        { sliceName: 'unverified', path: elementPath, min: 0, max: '1', bindingValueSet: valueSet },
      ];
      const assessment = assessSlicingVerifiability({ elementPath, slices,
        slicing: { rules: 'open', discriminator: [{ type: 'value', path: '$this' }] } });
      expect(assessment.blockingIssues).toEqual([]);
      expect([...assessment.unresolvedSliceNames]).toEqual(['unverified']);
      expect(assessment.advisoryIssues[0].details).toMatchObject({ reason: 'unresolved-slice-discriminator-binding',
        unresolvedValueSets: [valueSet], validationComplete: false });
    });

    it('does not blame unrelated bindings or bindings overridden by a fixed discriminator', () => {
      const slices: SliceDefinition[] = [{ sliceName: 'missing', path: 'Observation.component', min: 0, max: '*',
        childBindingValueSets: new Map([['unrelated', valueSet]]) }];
      const options = { elementPath: slices[0].path, slices,
        slicing: { rules: 'open' as const, discriminator: [{ type: 'value' as const, path: 'code' }] } };
      const missing = assessSlicingVerifiability(options);
      expect(missing.blockingIssues[0].details).toMatchObject({ reason: 'unresolved-discriminator-metadata' });
      expect(missing.blockingIssues[0].details?.unresolvedValueSets).toBeUndefined();
      slices[0].childBindingValueSets!.set('code', valueSet);
      slices[0].childFixed = new Map([['code', 'fixed']]);
      expect(assessSlicingVerifiability(options).blockingIssues).toEqual([]);
      expect(assessSlicingVerifiability(options).advisoryIssues).toEqual([]);
    });
  });
});

describe("slicing-choice-binding", () => {
  const path = 'Organization.address.country.extension';
  const boundUrl = 'https://example.org/country';
  const genericUrl = 'http://hl7.org/fhir/StructureDefinition/iso21090-codedString';
  const bindingUrl = 'https://example.org/countries';
  const profile: StructureDefinition = {
    resourceType: 'StructureDefinition', url: 'https://example.org/organization', name: 'Organization',
    status: 'active', kind: 'resource', abstract: false, type: 'Organization',
    snapshot: { element: [
      { id: path, path, slicing: { discriminator: [{ type: 'value', path: 'url' }, { type: 'value', path: 'value.ofType(Coding)' }], rules: 'closed' } },
      ...[boundUrl, genericUrl].map((url, index) => ({ id: `${path}:country${index}`, path, sliceName: `country${index}`,
        min: 0, max: '1', type: [{ code: 'Extension', profile: [url] }],
      })),
    ] },
  };

  function createValidator(resolveBinding = true) {
    const validator = new SlicingValidator({ valueSetLoader: { loadValueSet: async () => resolveBinding ? ['urn:country|DE'] : null } });
    validator.setTypeProfileResolver(async url => ({
      ...profile, type: 'Extension', url,
      snapshot: { element: [
        { id: 'Extension', path: 'Extension' },
        { id: 'Extension.url', path: 'Extension.url', fixedUri: url },
        { id: 'Extension.value[x]', path: 'Extension.value[x]', type: [{ code: 'Coding' }],
          ...(url === boundUrl ? { binding: { strength: 'required', valueSet: bindingUrl } } : {}),
        },
      ] },
    }));
    return validator;
  }

  describe('choice-cast discriminators with inherited bindings', () => {
    const valid = { url: boundUrl, valueCoding: { system: 'urn:country', code: 'DE' } };
    it('uses required bindings from extension profiles and preserves the URL-only slice', async () => {
      const issues = await createValidator().validateSlicing([valid,
        { url: genericUrl, valueCoding: { system: 'urn:iso:std:iso:3166', code: 'DE' } },
      ], path, profile);
      expect(issues).toEqual([]);
    });
    it.each([
      { url: boundUrl, valueCoding: { system: 'urn:country', code: 'XX' } },
      { url: boundUrl, valueString: 'DE' },
    ])('does not match the wrong code or choice type', async element => {
      const issues = await createValidator().validateSlicing([element], path, profile);
      expect(issues.some(issue => issue.code === 'profile-slice-closed-unmatched')).toBe(true);
    });
    it('enforces slice cardinality after resolving the inherited binding', async () => {
      const issues = await createValidator().validateSlicing([valid, valid], path, profile);
      expect(issues.some(issue => issue.severity === 'error')).toBe(true);
      expect(issues.some(issue => issue.code === 'profile-slice-validation-error')).toBe(false);
    });
    it('reports incomplete slicing when the inherited binding cannot be resolved', async () => {
      const issues = await createValidator(false).validateSlicing([valid], path, profile);
      expect(issues).toContainEqual(expect.objectContaining({ code: 'profile-slice-validation-incomplete',
        details: expect.objectContaining({ validationComplete: false }) }));
      expect(issues.some(issue => issue.code === 'profile-slice-closed-unmatched')).toBe(false);
    });
  });
});

describe("slicing-confirmed-profile-editions", () => {
  const TARGET = 'https://example.org/StructureDefinition/edition-target';

  function hostProfile(requested: string, publication = '4.0.1'): StructureDefinition {
    return {
      resourceType: 'StructureDefinition', url: 'https://example.org/StructureDefinition/edition-host',
      name: 'EditionHost', status: 'active', kind: 'resource', abstract: false, type: 'List', fhirVersion: publication,
      snapshot: { element: [
        { id: 'List', path: 'List', min: 0, max: '1' },
        { id: 'List.entry', path: 'List.entry', min: 0, max: '*',
          slicing: { discriminator: [{ type: 'profile', path: 'item.resolve()' }], rules: 'closed' } },
        { id: 'List.entry:A', path: 'List.entry', sliceName: 'A', min: 0, max: '*' },
        { id: 'List.entry:A.item', path: 'List.entry.item', min: 1, max: '1',
          type: [{ code: 'Reference', targetProfile: [requested] }] },
      ] },
    } as unknown as StructureDefinition;
  }

  function loadedDefinition(version: unknown): StructureDefinition {
    return {
      resourceType: 'StructureDefinition', url: TARGET, name: 'EditionTarget',
      status: 'active', kind: 'resource', abstract: false, type: 'Patient',
      ...(version === undefined ? {} : { version }),
      snapshot: { element: [{ id: 'Patient', path: 'Patient', min: 0, max: '1' }] },
    } as unknown as StructureDefinition;
  }

  const editions: { name: string; requested: string; loaded: unknown; closed: number }[] = [
    { name: 'matching business edition', requested: `${TARGET}|2`, loaded: '2', closed: 1 },
    { name: 'conflicting business edition', requested: `${TARGET}|2`, loaded: '1', closed: 0 },
    { name: 'missing business edition', requested: `${TARGET}|2`, loaded: undefined, closed: 0 },
    { name: 'empty business edition', requested: `${TARGET}|2`, loaded: '', closed: 0 },
    { name: 'malformed business edition', requested: `${TARGET}|2`, loaded: 2, closed: 0 },
    { name: 'different business edition in same major', requested: `${TARGET}|2`, loaded: '2.0', closed: 0 },
    { name: 'opaque matching business edition', requested: `${TARGET}|release-blue`, loaded: 'release-blue', closed: 1 },
    { name: 'chosen unversioned edition', requested: TARGET, loaded: '1', closed: 1 },
    { name: 'unversioned definition without edition', requested: TARGET, loaded: undefined, closed: 1 },
  ];

  describe('confirmed profile nonmember edition authority', () => {
    it.each(editions)('retains only edition-attested negatives: $name', async ({ requested, loaded, closed }) => {
      const profile = hostProfile(requested);
      const known = { resourceType: 'Observation', id: 'known' };
      const entries = [{ item: { reference: 'urn:uuid:known' } }, { item: { reference: 'urn:uuid:unknown' } }];
      const source = { resourceType: 'List', entry: entries };
      const validator = new SlicingValidator({ valueSetLoader: { loadValueSet: async () => null } });
      validator.setTypeProfileResolver(async canonical => {
        expect(canonical).toBe(requested);
        return loadedDefinition(loaded);
      });
      const issues = await validator.validateSlicing(entries, 'List.entry', profile,
        reference => reference === 'urn:uuid:known' ? known : null, 'List.entry', 'R4', source, 'List.entry', async () => false);
      expect(issues.filter(issue => issue.code === 'profile-slice-closed-unmatched' && issue.severity === 'error')).toHaveLength(closed);
      expect(issues.some(issue => typeof issue.details === 'object' && issue.details?.validationComplete === false)).toBe(true);
      expect(issues.some(issue => issue.code === 'profile-slice-min-cardinality')).toBe(false);
    });

    it.each([
      { family: 'R4' as const, publication: '4.0.1', business: '5.0.0' },
      { family: 'R4' as const, publication: '4.3.0', business: '2' },
      { family: 'R5' as const, publication: '5.0.0', business: '4.0.1' },
      { family: 'R6' as const, publication: '6.0.0', business: '2' },
    ])('preserves $family context independently of business edition', async ({ family, publication, business }) => {
      const requested = `${TARGET}|${business}`, profile = hostProfile(requested, publication);
      const known = { resourceType: 'Observation', id: 'known' };
      const entries = [{ item: { reference: 'urn:uuid:known' } }, { item: { reference: 'urn:uuid:unknown' } }];
      const source = { resourceType: 'List', entry: entries };
      const validator = new SlicingValidator({ valueSetLoader: { loadValueSet: async () => null } });
      validator.setTypeProfileResolver(async (canonical, actualFamily, actualHost) => {
        expect(canonical).toBe(requested);
        expect(actualFamily).toBe(family);
        expect(actualHost?.url).toBe(profile.url);
        return { ...loadedDefinition(business), fhirVersion: publication };
      });
      const issues = await validator.validateSlicing(entries, 'List.entry', profile,
        reference => reference === 'urn:uuid:known' ? known : null, 'List.entry', family, source, 'List.entry', async () => false);
      expect(issues.filter(issue => issue.code === 'profile-slice-closed-unmatched' && issue.severity === 'error')).toHaveLength(1);
      expect(issues.some(issue => typeof issue.details === 'object' && issue.details?.validationComplete === false)).toBe(true);
    });

    it('keeps the legacy Boolean result while the selected edition is unverified', async () => {
      const requested = `${TARGET}|2`, target = { resourceType: 'Observation', id: 'known' };
      const slice: SliceDefinition = { sliceName: 'A', path: 'List.entry', min: 0, max: '*',
        childTypes: new Map([['item', [{ code: 'Reference', targetProfile: [requested] }]]]) };
      const prepared = await prepareValidatedProfileConformance([{ item: { reference: 'urn:uuid:known' } }], [slice],
        { discriminator: [{ type: 'profile', path: 'item.resolve()' }], rules: 'closed' },
        async () => ({ ...loadedDefinition('1'), type: 'Observation' }), async () => true, () => target, true);
      expect(prepared[0].validatedProfileConformance?.(target, [requested])).toBe(true);
      expect(prepared[0].validatedProfileConformanceEvidence?.(target, [requested])).toBeUndefined();
    });
  });
});

describe("slicing-confirmed-profile-publication", () => {
  const canonical = 'https://example.org/StructureDefinition/publication-target';
  const requested = `${canonical}|2`;
  const target = { resourceType: 'Observation', id: 'known' };
  const elements = [{ item: { reference: 'urn:uuid:known' } }];
  const slicing: SlicingDefinition = { discriminator: [{ type: 'profile', path: 'item.resolve()' }], rules: 'closed' };

  function slice(profile = requested): SliceDefinition {
    return { sliceName: 'A', path: 'List.entry', min: 0, max: '*',
      childTypes: new Map([['item', [{ code: 'Reference', targetProfile: [profile] }]]]) };
  }

  async function prepare(publication: unknown, family: FhirVersionFamily | undefined = 'R4') {
    const [prepared] = await prepareValidatedProfileConformance(elements, [slice()], slicing,
      async () => ({ url: canonical, version: '2', type: 'Patient', fhirVersion: publication }),
      async () => false, () => target, true, family);
    return prepared;
  }

  describe('request-bound publication authority for profile nonmembers', () => {
    it.each([
      { name: 'same R4 publication', publication: '4.0.1', expected: false },
      { name: 'same Records R4 family with R4B', publication: '4.3.0', expected: false },
      { name: 'optional publication absent under explicit request', publication: undefined, expected: false },
      { name: 'contradictory R5 publication', publication: '5.0.0', expected: undefined },
      { name: 'malformed recognizable prefix', publication: '4.broken', expected: undefined },
      { name: 'unknown release', publication: '7.0.0', expected: undefined },
      { name: 'empty publication', publication: '', expected: undefined },
      { name: 'null publication', publication: null, expected: undefined },
      { name: 'numeric publication', publication: 4, expected: undefined },
      { name: 'array publication', publication: ['4.0.1'], expected: undefined },
    ])('$name does not alter the legacy Boolean', async ({ publication, expected }) => {
      const prepared = await prepare(publication);
      expect(prepared.validatedProfileConformance?.(target, [requested])).toBe(false);
      expect(prepared.validatedProfileConformanceEvidence?.(target, [requested])).toBe(expected);
    });

    it('keeps direct preparation without actual request context opaque', async () => {
      const [prepared] = await prepareValidatedProfileConformance(elements, [slice()], slicing,
        async () => ({ url: canonical, version: '2', type: 'Patient', fhirVersion: '4.0.1' }),
        async () => false, () => target, true);
      expect(prepared.validatedProfileConformance?.(target, [requested])).toBe(false);
      expect(prepared.validatedProfileConformanceEvidence).toBeUndefined();
    });

    it('does not let a throwing publication accessor reset the legacy verdict', async () => {
      const [prepared] = await prepareValidatedProfileConformance(elements, [slice()], slicing,
        async () => ({ url: canonical, version: '2', type: 'Patient', get fhirVersion(): string { throw Error('unavailable'); } }),
        async () => false, () => target, true, 'R4');
      expect(prepared.validatedProfileConformance?.(target, [requested])).toBe(false);
      expect(prepared.validatedProfileConformanceEvidence?.(target, [requested])).toBeUndefined();
    });

    it('keeps receipts invocation-local when the same physical target changes request family', async () => {
      const first = await prepare('4.0.1', 'R4');
      const second = await prepare('4.0.1', 'R5');
      expect(first.validatedProfileConformanceEvidence?.(target, [requested])).toBe(false);
      expect(second.validatedProfileConformanceEvidence?.(target, [requested])).toBeUndefined();
      expect(first.validatedProfileConformanceEvidence?.(target, [requested])).toBe(false);
    });

    it('preserves an unversioned chosen edition without reading its optional business version', async () => {
      let reads = 0;
      const [prepared] = await prepareValidatedProfileConformance(elements, [slice(canonical)], slicing,
        async () => ({ url: canonical, type: 'Patient', fhirVersion: '4.0.1', get version(): string { reads++; throw Error('unavailable'); } }),
        async () => false, () => target, true, 'R4');
      expect(prepared.validatedProfileConformanceEvidence?.(target, [canonical])).toBe(false);
      expect(reads).toBe(0);
    });

    it('does not mint positive evidence from a confirmed Boolean under contradictory publication', async () => {
      const [prepared] = await prepareValidatedProfileConformance(elements, [slice()], slicing,
        async () => ({ url: canonical, version: '2', type: 'Observation', fhirVersion: '5.0.0' }),
        async () => true, () => target, true, 'R4');
      expect(prepared.validatedProfileConformance?.(target, [requested])).toBe(true);
      expect(prepared.validatedProfileConformanceEvidence?.(target, [requested])).toBeUndefined();
    });
  });
});

describe("slicing-inlined-resource-constraints", () => {
  const expression = 'lineItem.sequence.first() = 1 and lineItem.sequence.last() = lineItem.sequence.count() and lineItem.sequence.isDistinct() and lineItem.sequence.all($this <= %resource.lineItem.sequence.count())';
  const rule = { key: 'line-item-seq', severity: 'error' as const, human: 'Consecutive line items', expression };
  const invoiceUrl = 'https://example.test/invoice';
  const bundleProfile: StructureDefinition = {
    resourceType: 'StructureDefinition', url: 'https://example.test/invoice-bundle', name: 'InvoiceBundle',
    status: 'active', type: 'Bundle', kind: 'resource', abstract: false,
    snapshot: { element: [
      { id: 'Bundle', path: 'Bundle' },
      { id: 'Bundle.entry.resource', path: 'Bundle.entry.resource',
        type: [{ code: 'Resource', profile: [invoiceUrl] }], constraint: [rule] },
    ] },
  };
  const invoiceProfile: StructureDefinition = { ...bundleProfile, url: invoiceUrl, type: 'Invoice',
    snapshot: { element: [{ id: 'Invoice', path: 'Invoice', constraint: [{ ...rule }] }] },
  };
  const slice: SliceDefinition = { sliceName: 'Invoices', path: 'Bundle.entry.resource', min: 0, max: '*',
    type: [{ code: 'Resource', profile: [bundleProfile.url] }],
  };

  async function validate(sequence: number, declaredOnParent = false) {
    const value = { resourceType: 'Bundle', type: 'collection', entry: [
      { resource: { resourceType: 'Invoice', status: 'issued', lineItem: [{ sequence }] } },
    ] };
    const root = { resourceType: 'Bundle', type: 'collection', entry: [{ resource: value }] };
    const parent = declaredOnParent ? { ...bundleProfile, differential: bundleProfile.snapshot } : bundleProfile;
    return validateSliceTypeProfileConstraints(value, slice, 'Bundle.entry[0].resource', 'R4',
      async canonical => canonical === invoiceUrl ? invoiceProfile : parent,
      new ConstraintValidator(), root, undefined, true);
  }

  describe('inlined resource rules through a slice type profile', () => {
    it('validates the embedded Invoice in a nested Bundle using its verified root-rule owner', async () => {
      await expect(validate(1)).resolves.toEqual([]);
    });

    it('still rejects nonconsecutive Invoice line items', async () => {
      await expect(validate(2)).resolves.toEqual([expect.objectContaining({
        severity: 'error', ruleId: 'line-item-seq', path: 'Bundle.entry[0].resource.entry[0].resource',
      })]);
    });

    it('keeps an explicitly declared parent rule in the parent context', async () => {
      await expect(validate(1, true)).resolves.toEqual([expect.objectContaining({
        severity: 'error', ruleId: 'line-item-seq',
      })]);
    });
  });
});

describe("slicing-invalid-cardinality", () => {
  function profile(unresolved = false): StructureDefinition {
    return {
      resourceType: 'StructureDefinition', url: 'https://example.test/invalid-slice', version: '1',
      name: 'InvalidSlice', status: 'active', kind: 'resource', abstract: false, type: 'Patient',
      snapshot: { element: [
        { id: 'Patient', path: 'Patient', min: 0, max: '*' },
        { id: 'Patient.identifier', path: 'Patient.identifier', min: 0, max: '*',
          slicing: { discriminator: [{ type: 'pattern', path: '$this' }], rules: 'open' } },
        { id: 'Patient.identifier:broken', path: 'Patient.identifier', sliceName: 'broken', min: 3, max: '1',
          ...(unresolved ? { type: [{ code: 'Identifier', profile: ['https://example.test/missing'] }] }
            : { patternIdentifier: { system: 'https://example.test/broken' } }) },
        { id: 'Patient.identifier:required', path: 'Patient.identifier', sliceName: 'required', min: 1, max: '1',
          ...(unresolved ? { type: [{ code: 'Identifier', profile: ['https://example.test/missing'] }] }
            : { patternIdentifier: { system: 'https://example.test/required' } }) },
      ] },
    };
  }

  describe('inconsistent slice cardinality', () => {
    it('exposes a contradictory orphan slice even when its missing slicing declaration prevents instance traversal', async () => {
      const selected = profile();
      delete selected.snapshot!.element[1].slicing;
      const issues = await new ProfileSlicingValidation(new SlicingValidator()).validate({
        resource: { resourceType: 'Patient' }, structureDef: selected, extensionIssues: [],
        getValueAtPath: () => undefined, fhirVersion: 'R4',
      });
      expect(issues).toEqual([expect.objectContaining({ code: 'profile-slice-validation-error',
        details: expect.objectContaining({ reason: 'inconsistent-slice-cardinality', checkOutcome: 'unverified' }) })]);
    });

    it.each([0, 1, 3])('reports the profile defect without asserting a data cardinality error for %i occurrences', async count => {
      const elements = Array.from({ length: count }, () => ({ system: 'https://example.test/broken', value: 'control' }));
      const source = { resourceType: 'Patient', identifier: elements };
      const issues = await new SlicingValidator().validateSlicing(elements, 'Patient.identifier', profile(),
        undefined, 'Patient.identifier', 'R4', source);
      expect(issues).toContainEqual(expect.objectContaining({
        code: 'profile-slice-validation-error', severity: 'information', profile: 'https://example.test/invalid-slice|1',
        details: expect.objectContaining({ reason: 'inconsistent-slice-cardinality', checkOutcome: 'unverified', sliceName: 'broken' }),
      }));
      expect(issues.filter(issue => issue.code === 'profile-slice-min-cardinality' || issue.code === 'profile-slice-max-cardinality'))
        .toEqual([expect.objectContaining({ code: 'profile-slice-min-cardinality', details: expect.objectContaining({ sliceName: 'required' }) })]);
    });

    it.each([0, 1])('retains the profile defect with unresolved discriminators and %i occurrences', async count => {
      const elements = Array.from({ length: count }, () => ({ system: 'https://example.test/control' }));
      const issues = await new SlicingValidator().validateSlicing(elements, 'Patient.identifier', profile(true),
        undefined, 'Patient.identifier', 'R4', { resourceType: 'Patient', identifier: elements });
      expect(issues).toContainEqual(expect.objectContaining({ code: 'profile-slice-validation-error',
        details: expect.objectContaining({ reason: 'inconsistent-slice-cardinality', sliceName: 'broken' }) }));
      expect(issues.some(issue => issue.code === 'profile-slice-min-cardinality' && issue.details?.sliceName === 'broken')).toBe(false);
    });

    it.each(['1', '*'])('preserves a valid minimum with maximum %s', async max => {
      const valid = profile();
      Object.assign(valid.snapshot!.element[2], { min: 1, max });
      const issues = await new SlicingValidator().validateSlicing([], 'Patient.identifier', valid);
      expect(issues.some(issue => issue.details?.reason === 'inconsistent-slice-cardinality')).toBe(false);
      expect(issues).toContainEqual(expect.objectContaining({ code: 'profile-slice-min-cardinality',
        details: expect.objectContaining({ sliceName: 'broken' }) }));
    });
  });
});

describe("slicing-open-at-end", () => {
  const OFFICIAL_SYSTEM = 'urn:identifier:official';
  const ADDITIONAL_SYSTEM = 'urn:identifier:additional';

  function patientIdentifierProfile(rules: SlicingDefinition['rules']): StructureDefinition {
    return {
      resourceType: 'StructureDefinition',
      url: `http://example.org/StructureDefinition/patient-identifiers-${rules}`,
      name: 'PatientIdentifierSlicing',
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
              rules,
              ordered: false,
            },
          },
          {
            id: 'Patient.identifier:official',
            path: 'Patient.identifier',
            sliceName: 'official',
            min: 0,
            max: '*',
            pattern: { system: OFFICIAL_SYSTEM },
          },
        ],
      },
    };
  }

  describe('SlicingValidator openAtEnd ordering', () => {
    const validator = new SlicingValidator();

    it('accepts unmatched content after all named slices', async () => {
      const issues = await validator.validateSlicing(
        [
          { system: OFFICIAL_SYSTEM, value: 'known' },
          { system: ADDITIONAL_SYSTEM, value: 'additional' },
        ],
        'Patient.identifier',
        patientIdentifierProfile('openAtEnd'),
      );

      expect(issues).not.toContainEqual(expect.objectContaining({
        code: 'profile-slice-ordering-violation',
      }));
    });

    it('rejects a named slice after unmatched content', async () => {
      const issues = await validator.validateSlicing(
        [
          { system: ADDITIONAL_SYSTEM, value: 'additional' },
          { system: OFFICIAL_SYSTEM, value: 'known' },
        ],
        'Patient.identifier',
        patientIdentifierProfile('openAtEnd'),
      );

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'profile-slice-ordering-violation',
        details: expect.objectContaining({
          reason: 'known-slice-after-open-at-end-content',
          sliceName: 'official',
        }),
      }));
    });

    it('still permits unmatched content before a named slice for open slicing', async () => {
      const issues = await validator.validateSlicing(
        [
          { system: ADDITIONAL_SYSTEM, value: 'additional' },
          { system: OFFICIAL_SYSTEM, value: 'known' },
        ],
        'Patient.identifier',
        patientIdentifierProfile('open'),
      );

      expect(issues).not.toContainEqual(expect.objectContaining({
        code: 'profile-slice-ordering-violation',
      }));
    });
  });
});

describe("slicing-open-reference-uncertainty", () => {
  const rootCanonical = 'https://example.test/StructureDefinition/report';
  const targetCanonical = 'https://example.test/StructureDefinition/result';
  const resultPath = 'DiagnosticReport.result';
  const profile: StructureDefinition = {
    resourceType: 'StructureDefinition', url: rootCanonical,
    name: 'SyntheticReport', status: 'active', kind: 'resource', abstract: false,
    type: 'DiagnosticReport', fhirVersion: '4.0.1',
    snapshot: { element: [
      { id: 'DiagnosticReport', path: 'DiagnosticReport', min: 0, max: '*' },
      { id: resultPath, path: resultPath, min: 0, max: '*', type: [{ code: 'Reference' }],
        slicing: { discriminator: [{ type: 'profile', path: 'resolve()' }], rules: 'open' } },
      { id: `${resultPath}:selected`, path: resultPath, sliceName: 'selected', min: 0, max: '*',
        type: [{ code: 'Reference', targetProfile: [targetCanonical] }] },
    ] },
  };
  const targetProfile: StructureDefinition = {
    resourceType: 'StructureDefinition', url: targetCanonical,
    name: 'SyntheticResult', status: 'active', kind: 'resource', abstract: false,
    type: 'Observation', fhirVersion: '4.0.1',
    snapshot: { element: [
      { id: 'Observation', path: 'Observation', min: 0, max: '*' },
    ] },
  };

  async function validateReferenceSlices(
    references: string[],
    targets: Map<string, { resourceType: string; id: string; accepted: boolean }>,
    resolverPresent: boolean,
    conformancePresent: boolean,
    rules: 'open' | 'openAtEnd' | 'closed' = 'open',
  ) {
    const validator = new SlicingValidator({ valueSetLoader: { loadValueSet: async () => null } });
    validator.setTypeProfileResolver(async canonical => canonical === targetCanonical ? targetProfile : null);
    const definition = structuredClone(profile);
    definition.snapshot!.element[1].slicing!.rules = rules;
    const elements = references.map(reference => ({ reference }));
    const resource = { resourceType: 'DiagnosticReport', result: elements };
    return validator.validateSlicing(
      elements, resultPath, definition,
      resolverPresent ? reference => targets.get(reference) ?? null : null,
      resultPath, 'R4', resource, resultPath,
      conformancePresent ? async target => {
        if (!target || typeof target !== 'object' || !('accepted' in target)) return undefined;
        return target.accepted === true;
      } : undefined,
    );
  }

  describe('open target-profile slices preserve missing-reference uncertainty', () => {
    it.each([false, true])('does not turn an unread target into an open-slice nonmember (resolver %s)', async resolverPresent => {
      const issues = await validateReferenceSlices(['Observation/missing'], new Map(), resolverPresent, true);
      expect(issues.some(issue => issue.code === 'profile-slice-open-unmatched')).toBe(false);
      expect(issues).toEqual(expect.arrayContaining([expect.objectContaining({
        code: 'profile-slice-validation-incomplete',
        details: expect.objectContaining({ validationComplete: false, reason: 'unresolved-reference-discriminator' }),
      })]));
      expect(issues.some(issue => issue.code === 'profile-slice-min-cardinality')).toBe(false);
    });

    it('retains the missing-target state when a conformance callback is unavailable', async () => {
      const issues = await validateReferenceSlices(['Observation/missing'], new Map(), false, false);
      expect(issues.some(issue => issue.code === 'profile-slice-open-unmatched')).toBe(false);
      expect(issues.some(issue => issue.code === 'profile-slice-validation-incomplete')).toBe(true);
    });

    it.each(['open', 'openAtEnd', 'closed'] as const)('keeps proved nonmembers beside unknown targets for %s slicing', async rules => {
      const targets = new Map([['Observation/rejected', {
        resourceType: 'Observation', id: 'rejected', accepted: false,
      }]]);
      const issues = await validateReferenceSlices(['Observation/rejected', 'Observation/missing'], targets, true, true, rules);
      expect(issues.some(issue => issue.code === 'profile-slice-validation-incomplete')).toBe(true);
      const openAdvice = issues.filter(issue => issue.code === 'profile-slice-open-unmatched');
      expect(openAdvice.map(issue => issue.path)).toEqual(rules === 'closed' ? [] : [`${resultPath}[0]`]);
      expect(issues.some(issue => issue.code === 'profile-slice-closed-unmatched')).toBe(rules === 'closed');
    });

    it.each([false, true])('keeps a complete target conformance verdict when the target is available (accepted %s)', async accepted => {
      const targets = new Map([['Observation/available', {
        resourceType: 'Observation', id: 'available', accepted,
      }]]);
      const issues = await validateReferenceSlices(['Observation/available'], targets, true, true);
      expect(issues.some(issue => issue.code === 'profile-slice-validation-incomplete')).toBe(false);
      expect(issues.filter(issue => issue.code === 'profile-slice-open-unmatched')).toHaveLength(accepted ? 0 : 1);
    });
  });
});

describe("slicing-referenced-slice-children", () => {
  describe('slices defined by reference into another profile', () => {
    it('resolves a named slice in a referenced profile down to its children', () => {
      // The slice carries no inline pattern; it delegates to a named slice in a
      // library profile. Without following that reference the discriminator is
      // unresolvable and required slices are never checked.
      const elements = [
        { path: 'Composition' },
        { path: 'Composition.section', slicing: { discriminator: [{ type: 'pattern', path: 'code' }], rules: 'open' } },
        { path: 'Composition.section', sliceName: 'codeA' },
        { path: 'Composition.section.code', patternCodeableConcept: { coding: [{ code: 'A' }] } },
      ] as unknown as Parameters<typeof collectReferencedSliceChildren>[0];

      const resolved = collectReferencedSliceChildren(elements, 'Composition.section:codeA');
      expect(resolved?.map(([relativePath]) => relativePath)).toEqual(['code']);
    });

    it('stops at the next sibling slice rather than swallowing it', () => {
      const elements = [
        { path: 'Composition.section', sliceName: 'codeB' },
        { path: 'Composition.section.code', patternCodeableConcept: { text: 'B' } },
        { path: 'Composition.section', sliceName: 'codeA' },
        { path: 'Composition.section.code', patternCodeableConcept: { text: 'A' } },
      ] as unknown as Parameters<typeof collectReferencedSliceChildren>[0];

      const resolved = collectReferencedSliceChildren(elements, 'Composition.section:codeB');
      expect(resolved).toHaveLength(1);
      expect((resolved?.[0][1] as { patternCodeableConcept: { text: string } }).patternCodeableConcept.text).toBe('B');
    });

    it('returns undefined when the referenced slice is absent', () => {
      const elements = [{ path: 'Composition.section', sliceName: 'other' }] as unknown as
        Parameters<typeof collectReferencedSliceChildren>[0];
      expect(collectReferencedSliceChildren(elements, 'Composition.section:codeA')).toBeUndefined();
    });
  });
});

describe("slicing-resolve-target-profile", () => {
  const GROUPER = 'http://example.org/StructureDefinition/diagnostic-conclusion-grouper';
  const MACRO = 'http://example.org/StructureDefinition/macroscopic-grouper';
  const ELEMENT_PATH = 'DiagnosticReport.result';

  /**
   * Synthetic Reference availability controls use the original target code
   * metadata. Genuine, unmodified Patho slice definitions have their own suite.
   */
  function targetProfileOnlyProfile(): StructureDefinition {
    return {
      resourceType: 'StructureDefinition',
      url: 'http://example.org/StructureDefinition/patho-report',
      name: 'PathoReport',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'DiagnosticReport',
      snapshot: {
        element: [
          {
            id: ELEMENT_PATH,
            path: ELEMENT_PATH,
            min: 1,
            max: '*',
            slicing: {
              discriminator: [{ type: 'value', path: 'resolve().code' }],
              rules: 'closed',
            },
          },
          {
            id: `${ELEMENT_PATH}:macroscopic-observations`,
            path: ELEMENT_PATH,
            sliceName: 'macroscopic-observations',
            min: 0,
            max: '1',
            type: [{ code: 'Reference', targetProfile: [MACRO] }],
          },
          {
            id: `${ELEMENT_PATH}:diagnostic-conclusion`,
            path: ELEMENT_PATH,
            sliceName: 'diagnostic-conclusion',
            min: 1,
            max: '1',
            type: [{ code: 'Reference', targetProfile: [GROUPER] }],
          },
        ],
      },
    } as unknown as StructureDefinition;
  }

  function targetDefinition(canonical: string): StructureDefinition | null {
    const source = canonical === GROUPER ? metadata.targets[4]
      : canonical === MACRO ? metadata.targets[1] : null;
    return source ? { ...structuredClone(source), url: canonical } as unknown as StructureDefinition : null;
  }

  function createValidator(): SlicingValidator {
    const validator = new SlicingValidator({ valueSetLoader: { loadValueSet: async () => null } });
    validator.setTypeProfileResolver(async canonical => targetDefinition(canonical));
    return validator;
  }

  function resolverFor(profiles: Record<string, string>) {
    return (reference: string): unknown | null => {
      const profile = profiles[reference];
      return profile === undefined
        ? null
        : { resourceType: 'Observation', id: reference.split('/')[1],
            code: structuredClone(targetDefinition(profile)?.snapshot?.element[0].patternCodeableConcept),
            meta: { profile: [`${profile}|1.0.0`] } };
    };
  }

  describe('slicing whose discriminator traverses resolve()', () => {
    it('matches slices from the resolved targets code metadata', async () => {
      const issues = await createValidator().validateSlicing(
        [{ reference: 'Observation/macro' }, { reference: 'Observation/conclusion' }],
        ELEMENT_PATH,
        targetProfileOnlyProfile(),
        resolverFor({ 'Observation/macro': MACRO, 'Observation/conclusion': GROUPER }),
      );

      expect(issues).toEqual([]);
    });

    it('reports the required slice when the resolved target has the other slice code', async () => {
      const issues = await createValidator().validateSlicing(
        [{ reference: 'Observation/macro' }],
        ELEMENT_PATH,
        targetProfileOnlyProfile(),
        resolverFor({ 'Observation/macro': MACRO }),
      );

      expect(issues).toContainEqual(
        expect.objectContaining({
          code: 'profile-slice-min-cardinality',
          details: expect.objectContaining({ sliceName: 'diagnostic-conclusion' }),
        }),
      );
    });

    it('warns that the slicing is unverifiable rather than reporting when the target cannot be resolved', async () => {
      const issues = await createValidator().validateSlicing(
        [{ reference: 'Observation/macro' }],
        ELEMENT_PATH,
        targetProfileOnlyProfile(),
        resolverFor({}),
      );

      expect(issues).toContainEqual(
        expect.objectContaining({
          code: 'profile-slice-validation-incomplete',
          severity: 'warning',
          details: expect.objectContaining({ reason: 'unresolved-reference-discriminator' }),
        }),
      );
      expect(issues.filter(issue => issue.code === 'profile-slice-min-cardinality')).toEqual([]);
      expect(issues.filter(issue => issue.code === 'profile-slice-closed-unmatched')).toEqual([]);
    });

    it('warns that the slicing is unverifiable when no resolver is supplied at all', async () => {
      const issues = await createValidator().validateSlicing(
        [{ reference: 'Observation/macro' }],
        ELEMENT_PATH,
        targetProfileOnlyProfile(),
        null,
      );

      expect(issues).toContainEqual(
        expect.objectContaining({
          code: 'profile-slice-validation-incomplete',
          severity: 'warning',
          details: expect.objectContaining({ reason: 'unresolved-reference-discriminator' }),
        }),
      );
      expect(issues.filter(issue => issue.code === 'profile-slice-min-cardinality')).toEqual([]);
      expect(issues.filter(issue => issue.code === 'profile-slice-closed-unmatched')).toEqual([]);
    });

    it('warns instead of failing closed slicing for an element whose target cannot be resolved', async () => {
      const issues = await createValidator().validateSlicing(
        [{ reference: 'Observation/conclusion' }, { reference: 'Observation/unknown' }],
        ELEMENT_PATH,
        targetProfileOnlyProfile(),
        resolverFor({ 'Observation/conclusion': GROUPER }),
      );

      expect(issues).toContainEqual(
        expect.objectContaining({
          code: 'profile-slice-validation-incomplete',
          severity: 'warning',
          details: expect.objectContaining({ reason: 'unresolved-reference-discriminator' }),
        }),
      );
      expect(issues.filter(issue => issue.code === 'profile-slice-closed-unmatched')).toEqual([]);
    });
  });
});

describe("slicing-resolved-code-ambiguity", () => {
  const original = metadata.report as unknown as StructureDefinition;
  const definitions = metadata.targets as unknown as StructureDefinition[];
  const names = ['intraoperative-observations', 'macroscopic-observations'];
  const elementPath = 'DiagnosticReport.result';
  type Code = { coding: Array<{ system: string; code: string }> };
  const code = (index: number) => structuredClone(definitions[index].snapshot!.element.find(element => element.path === 'Observation.code')!.patternCodeableConcept) as Code;

  function profile(): StructureDefinition {
    const result = structuredClone(original);
    result.snapshot!.element = result.snapshot!.element.filter(element =>
      !element.id?.startsWith(`${elementPath}:`) || names.some(name => element.id?.startsWith(`${elementPath}:${name}`)),
    );
    for (const element of result.snapshot!.element) if (element.path === elementPath) element.min = 0;
    return result;
  }
  const slicing = (definition: StructureDefinition) => definition.snapshot!.element.find(element => element.id === elementPath)!.slicing as SlicingDefinition;

  async function check(definition: StructureDefinition, references: unknown[], values: ReadonlyMap<string, unknown>) {
    const validator = new SlicingValidator({ valueSetLoader: { loadValueSet: async () => null } });
    validator.setTypeProfileResolver(async canonical => structuredClone(definitions.find(target => target.url === canonical) ?? null));
    return validator.validateSlicing(references, elementPath, definition, reference => values.get(reference) ?? null, elementPath, 'R4');
  }

  describe('resolved-code slice evidence boundaries', () => {
    it.each(['unknown', 'resolve().identifier.value', 'resolve().code.coding'].flatMap(path =>
      (['open', 'openAtEnd'] as const).map(rules => ({ path, rules })),
    ))('retains blocked metadata policy outside code: $path/$rules', async ({ path, rules }) => {
      const definition = profile();
      slicing(definition).rules = rules;
      slicing(definition).ordered = true;
      slicing(definition).discriminator = [{ type: 'value', path }, { type: 'value', path: 'display' }];
      for (const element of definition.snapshot!.element) if (element.sliceName) element.type![0].targetProfile = [];
      for (const [index, name] of names.entries()) definition.snapshot!.element.push({
        id: `${elementPath}:${name}.display`, path: `${elementPath}.display`, min: 1, max: '1', fixedString: index === 0 ? 'first' : 'second',
      });
      const references = [{ reference: 'Observation/second', display: 'second' }, { reference: 'Observation/first', display: 'first' }];
      const values = new Map(references.map(reference => [reference.reference, { resourceType: 'Observation', code: code(4) }]));
      const issues = await check(definition, references, values);
      expect(issues.some(issue => (issue.details as Record<string, unknown> | undefined)?.reason === 'unresolved-discriminator-metadata')).toBe(true);
      expect(issues.some(issue => issue.code === 'profile-slice-ordering-violation')).toBe(false);
    });

    it.each((['two-original-patterns', 'same-target-pattern'] as const).flatMap(kind =>
      (['optional-one', 'both-required-one', 'duplicate-optional-max-one'] as const).map(cardinality => ({ kind, cardinality })),
    ))('reports actual multiple matches without arbitrary counts: $kind/$cardinality', async ({ kind, cardinality }) => {
      const definition = profile();
      slicing(definition).ordered = false;
      slicing(definition).rules = 'closed';
      if (kind === 'same-target-pattern') definition.snapshot!.element.find(element => element.sliceName === names[1])!.type![0].targetProfile = [definitions[0].url];
      for (const element of definition.snapshot!.element) if (element.sliceName) {
        element.min = cardinality === 'both-required-one' ? 1 : 0;
        element.max = '1';
      }
      const combined = code(0);
      if (kind === 'two-original-patterns') combined.coding.push(...code(1).coding);
      const references = Array.from({ length: cardinality === 'duplicate-optional-max-one' ? 2 : 1 }, (_, index) => ({ reference: `Observation/both-${index}` }));
      const values = new Map(references.map(reference => [reference.reference, { resourceType: 'Observation', code: combined }]));
      const issues = await check(definition, references, values);
      const ambiguity = issues.filter(issue => issue.code === 'profile-slice-ambiguous-match');
      expect(ambiguity).toHaveLength(references.length);
      for (const [index, issue] of ambiguity.entries()) {
        expect(issue.severity).toBe('error');
        expect(issue.path).toBe(`${elementPath}[${index}]`);
        expect((issue.details as Record<string, unknown> | undefined)?.sliceNames).toEqual(names);
      }
      expect(issues.some(issue => /slice-(?:min|max)-cardinality|slice-closed-unmatched/.test(issue.code!))).toBe(false);
    });

    it.each([0, 1])('keeps an individual original code uniquely assigned: $0', async index => {
      const definition = profile();
      slicing(definition).ordered = false;
      const references = [{ reference: 'Observation/one' }];
      const values = new Map([['Observation/one', { resourceType: 'Observation', code: code(index) }]]);
      const issues = await check(definition, references, values);
      expect(issues.some(issue => issue.severity === 'error' || issue.severity === 'fatal')).toBe(false);
    });

    it('keeps a proved maximum violation beside an ambiguous occurrence', async () => {
      const definition = profile();
      slicing(definition).ordered = false;
      const combined = code(0); combined.coding.push(...code(1).coding);
      const references = ['unique-a', 'both', 'unique-b'].map(id => ({ reference: `Observation/${id}` }));
      const values = new Map(references.map(reference => [reference.reference, {
        resourceType: 'Observation', code: reference.reference.endsWith('/both') ? combined : code(0),
      }]));
      const issues = await check(definition, references, values);
      expect(issues.filter(issue => issue.code === 'profile-slice-ambiguous-match')).toHaveLength(1);
      const maximum = issues.filter(issue => issue.code === 'profile-slice-max-cardinality');
      expect(maximum).toHaveLength(1);
      expect((maximum[0].details as Record<string, unknown> | undefined)?.sliceName).toBe(names[0]);
    });

    it('keeps a definitely absent required slice beside ambiguous other slices', async () => {
      const definition = profile();
      slicing(definition).ordered = false;
      const third = original.snapshot!.element.filter(element => element.id?.startsWith(`${elementPath}:diagnostic-conclusion`));
      definition.snapshot!.element.push(...structuredClone(third));
      const combined = code(0); combined.coding.push(...code(1).coding);
      const references = [{ reference: 'Observation/both' }];
      const values = new Map([['Observation/both', { resourceType: 'Observation', code: combined }]]);
      const issues = await check(definition, references, values);
      expect(issues.filter(issue => issue.code === 'profile-slice-ambiguous-match')).toHaveLength(1);
      const minimum = issues.filter(issue => issue.code === 'profile-slice-min-cardinality');
      expect(minimum).toHaveLength(1);
      expect((minimum[0].details as Record<string, unknown> | undefined)?.sliceName).toBe('diagnostic-conclusion');
    });
  });
});

describe("slicing-resolved-code-completeness-hierarchy", () => {
  const original = metadata.report as unknown as StructureDefinition;
  const targets = metadata.targets as unknown as StructureDefinition[];
  const elementPath = 'DiagnosticReport.result';
  const names = ['intraoperative-observations', 'macroscopic-observations'];
  const code = (index: number) => structuredClone(targets[index].snapshot!.element[0].patternCodeableConcept) as { coding: Array<{ system: string; code: string }> };
  const slicing = (profile: StructureDefinition) => profile.snapshot!.element.find(element => element.id === elementPath)!.slicing as SlicingDefinition;
  function profile(): StructureDefinition {
    const result = structuredClone(original);
    result.snapshot!.element = result.snapshot!.element.filter(element => !element.id?.startsWith(`${elementPath}:`)
      || names.some(name => element.id?.startsWith(`${elementPath}:${name}`)));
    for (const element of result.snapshot!.element) {
      if (element.id === elementPath) element.min = 0;
      if (element.sliceName) { element.min = 0; element.max = '1'; }
    }
    slicing(result).ordered = false;
    return result;
  }
  function composite(profile: StructureDefinition, display = ['same', 'same']): void {
    slicing(profile).discriminator!.push({ type: 'value', path: 'display' });
    for (const [index, name] of names.entries()) profile.snapshot!.element.push({
      id: `${elementPath}:${name}.display`, path: `${elementPath}.display`, min: 1, max: '1', fixedString: display[index],
    });
  }
  function combined() { const result = code(0); result.coding.push(...code(1).coding); return result; }
  async function validate(profile: StructureDefinition, indices: number[], display?: string[]) {
    const references = indices.map((_, index) => ({ reference: `Observation/${index}`, ...(display ? { display: display[index] } : {}) }));
    const values = new Map(indices.map((target, index) => [`Observation/${index}`, { resourceType: 'Observation', code: target === -1 ? combined() : code(target) }]));
    const validator = new SlicingValidator({ valueSetLoader: { loadValueSet: async () => null } });
    validator.setTypeProfileResolver(async canonical => structuredClone(targets.find(target => target.url === canonical) ?? null));
    return validator.validateSlicing(references, elementPath, profile, reference => values.get(reference) ?? null, elementPath, 'R4');
  }
  function missingAlternative(profile: StructureDefinition): void {
    profile.snapshot!.element.find(element => element.sliceName === names[1])!.type![0].targetProfile = ['http://example.test/unavailable-code-definition'];
  }
  function hierarchy(twoChildren = false): StructureDefinition {
    const result = profile(), replacements = new Map([[names[0], 'observations'], [names[1], 'observations/intraoperative']]);
    for (const element of result.snapshot!.element) {
      for (const [previous, replacement] of replacements) if (element.id?.startsWith(`${elementPath}:${previous}`)) {
        element.id = element.id.replace(`${elementPath}:${previous}`, `${elementPath}:${replacement}`);
        if (element.sliceName) element.sliceName = replacement;
      }
      if (element.sliceName) { element.type![0].targetProfile = [targets[0].url]; element.max = '*'; }
    }
    result.snapshot!.element.find(element => element.sliceName === 'observations')!.slicing = {
      discriminator: [{ type: 'value', path: 'resolve().code' }], rules: 'open', ordered: false,
    };
    if (twoChildren) {
      const children = structuredClone(result.snapshot!.element.filter(element => element.id?.startsWith(`${elementPath}:observations/intraoperative`)));
      for (const element of children) {
        element.id = element.id!.replace(':observations/intraoperative', ':observations/macroscopic');
        if (element.sliceName) { element.sliceName = 'observations/macroscopic'; element.type![0].targetProfile = [targets[1].url]; }
      }
      result.snapshot!.element.push(...children);
    }
    return result;
  }
  const unresolved = (issues: Awaited<ReturnType<typeof validate>>) => issues.filter(issue => String((issue.details as Record<string, unknown> | undefined)?.reason).startsWith('unresolved-'));
  const cardinality = (issues: Awaited<ReturnType<typeof validate>>, kind: 'min' | 'max') => issues.filter(issue => issue.code === `profile-slice-${kind}-cardinality`);

  describe('resolved-code metadata and hierarchical membership', () => {
    it.each([0, 4])('reports unavailable composite code metadata with available target %s', async index => {
      const definition = profile(); missingAlternative(definition); composite(definition);
      const issues = await validate(definition, [index], ['same']);
      expect(unresolved(issues)).toHaveLength(1); expect(unresolved(issues)[0].severity).toBe('information');
      expect(issues.some(issue => issue.severity === 'error')).toBe(false);
    });
    it('retains one existing code-only advisory instead of duplicating it', async () => {
      const definition = profile(); missingAlternative(definition);
      expect(unresolved(await validate(definition, [0]))).toHaveLength(1);
    });
    it('retains a proved closed negative beside available-target metadata uncertainty', async () => {
      const definition = profile(); missingAlternative(definition); composite(definition);
      const issues = await validate(definition, [0, 4], ['neither', 'same']);
      expect(issues.filter(issue => issue.code === 'profile-slice-closed-unmatched')).toHaveLength(1);
      expect(unresolved(issues)).toHaveLength(1); expect((unresolved(issues)[0].details as Record<string, unknown> | undefined)?.unresolvedElementIndices).toEqual([1]);
    });
    it('keeps visible metadata uncertainty beside the retained known-match max policy', async () => {
      const definition = profile(); missingAlternative(definition); composite(definition);
      expect(unresolved(await validate(definition, [0, 0], ['same', 'same']))).toHaveLength(1);
    });
    it.each(['observations', 'observations/intraoperative'])('counts one known chain occurrence for required %s', async sliceName => {
      const definition = hierarchy(); definition.snapshot!.element.find(element => element.sliceName === sliceName)!.min = 1;
      const issues = await validate(definition, [0]); expect(cardinality(issues, 'min')).toHaveLength(0);
      expect(issues.some(issue => issue.code === 'profile-slice-ambiguous-match')).toBe(false);
    });
    it.each(['observations', 'observations/intraoperative'])('retains a proved chain maximum for %s', async sliceName => {
      const definition = hierarchy(); definition.snapshot!.element.find(element => element.sliceName === sliceName)!.max = '1';
      const maximum = cardinality(await validate(definition, [0, 0]), 'max');
      expect(maximum).toHaveLength(1); expect((maximum[0].details as Record<string, unknown> | undefined)?.sliceName).toBe(sliceName); expect((maximum[0].details as Record<string, unknown> | undefined)?.actual).toBe(2);
    });
    it('counts a proved common ancestor maximum beside ambiguous children', async () => {
      const definition = hierarchy(true); definition.snapshot!.element.find(element => element.sliceName === 'observations')!.max = '1';
      const issues = await validate(definition, [-1, -1]);
      expect(issues.filter(issue => issue.code === 'profile-slice-ambiguous-match')).toHaveLength(2);
      const maximum = cardinality(issues, 'max'); expect(maximum).toHaveLength(1);
      expect((maximum[0].details as Record<string, unknown> | undefined)?.sliceName).toBe('observations'); expect((maximum[0].details as Record<string, unknown> | undefined)?.actual).toBe(2);
    });
    it('does not double-count definite ancestor membership as possible membership', async () => {
      const definition = hierarchy(true); definition.snapshot!.element.find(element => element.sliceName === 'observations')!.min = 2;
      const minimum = cardinality(await validate(definition, [-1]), 'min');
      expect(minimum).toHaveLength(1); expect((minimum[0].details as Record<string, unknown> | undefined)?.actual).toBe(1);
    });
    it('retains proved root ordering beside child ambiguity', async () => {
      const definition = hierarchy(true), other = structuredClone(original.snapshot!.element.filter(element => element.id?.startsWith(`${elementPath}:diagnostic-conclusion`)));
      for (const element of other) if (element.sliceName) { element.min = 0; element.max = '*'; }
      definition.snapshot!.element.push(...other); slicing(definition).ordered = true;
      const issues = await validate(definition, [4, -1]);
      expect(issues.some(issue => issue.code === 'profile-slice-ordering-violation')).toBe(true);
      expect(issues.filter(issue => issue.code === 'profile-slice-ambiguous-match')).toHaveLength(1);
    });
    it('does not apply root order to unordered reslices within the same parent', async () => {
      const definition = hierarchy(); definition.snapshot!.element.find(element => element.sliceName === 'observations/intraoperative')!.type![0].targetProfile = [targets[1].url];
      slicing(definition).ordered = true;
      expect((await validate(definition, [-1, 0])).some(issue => issue.code === 'profile-slice-ordering-violation')).toBe(false);
    });
  });
});

describe("slicing-resolved-code-evidence", () => {
  const path = 'DiagnosticReport.result';
  const targets = metadata.targets as unknown as StructureDefinition[];
  const names = ['intraoperative-observations', 'macroscopic-observations', 'microscopic-observations', 'additional-observations', 'diagnostic-conclusion'];
  const code = (index: number) => structuredClone(targets[index].snapshot!.element[0].patternCodeableConcept);
  interface Options { rules?: 'open' | 'closed' | 'openAtEnd'; ordered?: boolean; composite?: boolean; missingMetadata?: boolean; literalMin?: number; shape?: 'display' | 'identifier'; claim?: boolean }
  async function check(labels: string[], options: Options = {}, discriminatorType: 'value' | 'pattern' = 'value') {
    const report = structuredClone(metadata.report) as unknown as StructureDefinition;
    const selected = options.rules === 'open' || options.rules === 'openAtEnd' ? [0, 1] : [4];
    report.snapshot!.element = report.snapshot!.element.filter(element => !element.id?.includes(':')
      || selected.some(index => element.id!.startsWith(`${path}:${names[index]}`)));
    for (const element of report.snapshot!.element) {
      if (element.path === path) element.min = 0;
      if (element.path === `${path}.reference`) element.min = options.literalMin ?? 1;
    }
    report.snapshot!.element[0].slicing = {
      rules: options.rules ?? 'closed', ordered: options.ordered ?? true,
      discriminator: [{ type: discriminatorType, path: 'resolve().code' }],
    };
    if (options.composite) {
      report.snapshot!.element[0].slicing!.discriminator!.push({ type: 'value', path: 'display' });
      for (const [index, label] of ['first', 'second'].entries()) report.snapshot!.element.push({
        id: `${path}:${names[index]}.display`, path: `${path}.display`, min: 1, max: '1', fixedString: label,
      });
    }
    const references = labels.map(label => options.shape === 'identifier'
      ? { identifier: { system: 'http://example.test/reference', value: label } }
      : options.shape === 'display' ? { display: label }
        : { reference: `Observation/${label}`, ...(options.composite ? { display: label } : {}),
          ...(options.claim ? { meta: { profile: [targets[4].url] } } : {}) });
    const validator = new SlicingValidator({ valueSetLoader: { loadValueSet: async () => null } });
    validator.setTypeProfileResolver(async canonical => options.missingMetadata ? null
      : structuredClone(targets.find(target => target.url === canonical) ?? null));
    const issues = await validator.validateSlicing(references, path, report, reference => {
      const label = reference.substring('Observation/'.length);
      if (label === 'unknown') return null;
      if (label === 'missing-code') return { resourceType: 'Observation' };
      const targetCode = label === 'bad' ? { coding: [{ system: 'http://loinc.org', code: 'known-nonmember' }] }
        : code(label === 'first' ? 0 : label === 'second' ? 1 : 4);
      return { resourceType: 'Observation', code: targetCode };
    }, path, 'R4');
    return issues;
  }
  const has = (issues: Awaited<ReturnType<typeof check>>, code: string) => issues.some(issue => issue.code === code);
  const unknown = (issues: Awaited<ReturnType<typeof check>>) => issues.some(issue => issue.code === 'profile-slice-validation-incomplete'
    && String((issue.details as Record<string, unknown> | undefined)?.reason).startsWith('unresolved'));

  describe.each(['value', 'pattern'] as const)('post-resolve code %s occurrence evidence', discriminatorType => {
    it.each(['bad', 'missing-code'].flatMap(negative => [
      ['diagnostic', negative, 'unknown'], ['unknown', 'diagnostic', negative], [negative, 'unknown', 'diagnostic'],
    ]))('keeps the proved closed negative beside unknown: %j', async (...labels) => {
      const issues = await check(labels, {}, discriminatorType);
      expect(issues.filter(issue => issue.code === 'profile-slice-closed-unmatched')).toHaveLength(1);
      expect(unknown(issues)).toBe(true);
    });

    it('does not use conditional display membership to order unknown code identities', async () => {
      const issues = await check(['second', 'first'], { rules: 'open', composite: true, missingMetadata: true }, discriminatorType);
      expect(has(issues, 'profile-slice-ordering-violation')).toBe(false);
      expect(issues.some(issue => issue.severity === 'error')).toBe(false);
      expect(unknown(issues)).toBe(true);
    });

    it.each([['second', 'unknown', 'first'], ['unknown', 'second', 'first'], ['second', 'first', 'unknown']])(
      'retains proved reversed ordering with unknown: %j', async (...labels) => {
        const issues = await check(labels, { rules: 'open' }, discriminatorType);
        expect(has(issues, 'profile-slice-ordering-violation')).toBe(true);
        expect(unknown(issues)).toBe(true);
      },
    );

    it.each([
      { labels: ['unknown', 'first'], warning: false }, { labels: ['first', 'unknown', 'second'], warning: false },
      { labels: ['bad', 'unknown', 'first'], warning: true }, { labels: ['first', 'bad', 'unknown', 'second'], warning: true },
    ])('openAtEnd gap proof: $labels', async ({ labels, warning }) => {
      const issues = await check(labels, { rules: 'openAtEnd', ordered: false }, discriminatorType);
      expect(has(issues, 'profile-slice-ordering-violation')).toBe(warning);
      expect(unknown(issues)).toBe(true);
      expect(issues.filter(issue => issue.code === 'profile-slice-open-unmatched')).toHaveLength(warning ? 1 : 0);
    });
  });

  it.each(['display', 'identifier'] as const)('optional literal %s reference remains unknown, required literal remains rejected', async shape => {
    for (const missingMetadata of [false, true]) {
      const optional = await check(['opaque'], { shape, literalMin: 0, missingMetadata });
      expect(optional.some(issue => issue.severity === 'error')).toBe(false);
      expect(unknown(optional)).toBe(true);
      const required = await check(['opaque'], { shape, literalMin: 1, missingMetadata });
      expect(has(required, 'profile-slice-closed-unmatched')).toBe(true);
    }
  });

  it('a profile claim on an unreadable Reference cannot prove a code match or nonmatch', async () => {
    const issues = await check(['unknown'], { claim: true });
    expect(has(issues, 'profile-slice-closed-unmatched')).toBe(false);
    expect(unknown(issues)).toBe(true);
  });
});

describe("slicing-resolved-code-mii", () => {
  const report = metadata.report as unknown as StructureDefinition;
  const targets = metadata.targets as unknown as StructureDefinition[];
  const diagnostic = targets[4];
  const names = ['intraoperative-observations', 'macroscopic-observations', 'microscopic-observations', 'additional-observations', 'diagnostic-conclusion'];
  const path = 'DiagnosticReport.result';
  const code = (definition: StructureDefinition) => definition.snapshot!.element.find(element => element.path === 'Observation.code')!.patternCodeableConcept;

  type Target = { resourceType: string; id: string; code?: unknown; meta?: { profile: string[] } };
  type Mode = 'available' | 'missing' | 'throws' | 'no-pattern' | 'wrong-canonical' | 'partial-alternatives' | 'wrong-version';

  async function check(
    target: Target | null,
    discriminatorType: 'value' | 'pattern',
    mode: Mode = 'available',
    reference: unknown = { reference: 'Observation/ap6-target' },
    requiredReference = true,
  ) {
    const definition = structuredClone(report);
    definition.snapshot!.element[0].slicing!.discriminator = [{ type: discriminatorType, path: 'resolve().code' }];
    if (!requiredReference) definition.snapshot!.element.filter(element => element.path === `${path}.reference`).forEach(element => { element.min = 0; });
    const diagnosticSlice = definition.snapshot!.element.find(element => element.sliceName === 'diagnostic-conclusion')!;
    if (mode === 'partial-alternatives') diagnosticSlice.type![0].targetProfile!.push('http://example.test/ap6/unavailable-alternative');
    if (mode === 'wrong-version') diagnosticSlice.type![0].targetProfile = [`${diagnostic.url}|2026.0.2`];
    const calls: Array<{ canonical: string; family?: string; source?: string }> = [];
    const resolver = async (canonical: string, family?: string, source?: { url?: string }) => {
      calls.push({ canonical, family, source: source?.url });
      if (mode === 'throws') throw new Error('isolated metadata failure');
      if (mode === 'missing') return null;
      const found = targets.find(candidate => candidate.url === canonical.split('|')[0]);
      if (!found) return null;
      const result = structuredClone(found);
      if (mode === 'no-pattern') result.snapshot!.element.forEach(element => { delete element.patternCodeableConcept; });
      if (mode === 'wrong-canonical') result.url = 'http://example.test/ap6/another-definition';
      return result;
    };
    const slicing = await extractSlicingInfo(path, definition, resolver, { loadValueSet: async () => null }, path);
    const assignment = assignElementsToSlices([reference], slicing!.slices, slicing!.slicing, () => target);
    const validator = new SlicingValidator({ valueSetLoader: { loadValueSet: async () => null } });
    validator.setTypeProfileResolver(resolver);
    const issues = await validator.validateSlicing([reference], path, definition, () => target, path, 'R4');
    return { issues, identities: [...assignment.sliceMatches.keys()], calls, slicing };
  }

  const summary = (issues: Awaited<ReturnType<typeof check>>['issues']) => issues.map(issue => ({ code: issue.code, severity: issue.severity, reason: (issue.details as Record<string, unknown> | undefined)?.reason }));

  describe.each(['value', 'pattern'] as const)('resolved code %s discriminator using original Patho metadata', discriminatorType => {
    it.each(targets.flatMap((target, index) => ['none', 'matching', 'other'].map(claim => ({ index, target, claim }))))(
      'identifies code from target $index with $claim profile claim', async ({ index, target, claim }) => {
        const resource: Target = { resourceType: 'Observation', id: 'ap6-target', code: structuredClone(code(target)) };
        if (claim !== 'none') resource.meta = { profile: [(claim === 'matching' ? target : targets[(index + 1) % targets.length]).url] };
        const result = await check(resource, discriminatorType);
        expect(result.identities).toEqual([names[index]]);
        const codes = result.issues.map(issue => issue.code);
        expect(codes.includes('profile-slice-closed-unmatched')).toBe(false);
        expect(codes.includes('profile-slice-min-cardinality')).toBe(index !== 4);
        // Slice identity never attests other target-profile constraints or a false claim.
      },
    );

    it.each(['wrong-system', 'nonmember', 'missing', 'text-only'].flatMap(kind => [false, true].map(claim => ({ kind, claim }))))(
      'rejects known $kind code nonmatch with claim=$claim', async ({ kind, claim }) => {
        const target: Target = { resourceType: 'Observation', id: 'ap6-target' };
        if (kind === 'wrong-system') target.code = { coding: [{ system: 'http://example.test/ap6/not-loinc', code: '22637-3' }] };
        if (kind === 'nonmember') target.code = { coding: [{ system: 'http://loinc.org', code: 'AP6-known-pattern-nonmatch' }] };
        if (kind === 'text-only') target.code = { text: 'Transient synthetic label' };
        if (claim) target.meta = { profile: [diagnostic.url] };
        const result = await check(target, discriminatorType);
        expect(result.identities).toEqual([]);
        expect(result.issues.map(issue => issue.code)).toContain('profile-slice-closed-unmatched');
        expect(result.issues.some(issue => String((issue.details as Record<string, unknown> | undefined)?.reason).startsWith('unresolved-'))).toBe(false);
      },
    );

    it.each(['missing', 'throws', 'no-pattern', 'wrong-canonical', 'partial-alternatives', 'wrong-version'] as const)(
      'retains unresolved %s definition evidence despite a positive profile claim', async mode => {
        const result = await check({ resourceType: 'Observation', id: 'ap6-target', code: structuredClone(code(diagnostic)), meta: { profile: [diagnostic.url] } }, discriminatorType, mode);
        expect(summary(result.issues).some(issue => String(issue.reason).startsWith('unresolved-'))).toBe(true);
        expect(result.issues.some(issue => issue.severity === 'error' || issue.severity === 'fatal')).toBe(false);
        expect(result.identities).toEqual([]);
      },
    );

    it('keeps target availability distinct from discriminator metadata availability', async () => {
      for (const mode of ['available', 'missing'] as const) {
        const result = await check(null, discriminatorType, mode);
        expect(summary(result.issues)).toContainEqual({ code: 'profile-slice-validation-incomplete', severity: 'warning', reason: 'unresolved-reference-discriminator' });
        expect(result.issues.some(issue => issue.code === 'profile-slice-closed-unmatched')).toBe(false);
      }
    });

    it.each([{ identifier: { value: 'opaque-target' } }, { display: 'Transient target' }, {}])(
      'keeps known required-reference profile rejection when code definitions are unavailable (%j)', async reference => {
        const result = await check(null, discriminatorType, 'missing', reference);
        expect(result.issues.map(issue => issue.code)).toContain('profile-slice-closed-unmatched');
        expect(result.issues.some(issue => String((issue.details as Record<string, unknown> | undefined)?.reason).startsWith('unresolved-'))).toBe(true);
      },
    );

    it.each([{ identifier: { value: 'opaque-target' } }, { display: 'Transient target' }])(
      'does not infer a base structural error from missing literal URI (%j)', async reference => {
        const result = await check(null, discriminatorType, 'missing', reference, false);
        expect(result.issues.some(issue => issue.severity === 'error' || issue.severity === 'fatal')).toBe(false);
        expect(result.issues.some(issue => String((issue.details as Record<string, unknown> | undefined)?.reason).startsWith('unresolved-'))).toBe(true);
      },
    );

    it('does not treat a primitive sidecar as proof that the required element is absent', async () => {
      const result = await check(null, discriminatorType, 'missing', { _reference: { extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason', valueCode: 'unknown' }] } });
      expect(result.issues.some(issue => issue.severity === 'error' || issue.severity === 'fatal')).toBe(false);
      expect(result.issues.some(issue => String((issue.details as Record<string, unknown> | undefined)?.reason).startsWith('unresolved-'))).toBe(true);
    });

    it('forwards the bound FHIR family and referencing-profile context to real target lookup', async () => {
      const result = await check({ resourceType: 'Observation', id: 'ap6-target', code: structuredClone(code(diagnostic)) }, discriminatorType);
      expect(result.calls.filter(call => call.family !== undefined)).toEqual(targets.map(target => ({ canonical: target.url, family: 'R4', source: report.url })));
      const slices = result.slicing!.slices;
      expect(slices.flatMap(slice => [...slice.childPatterns?.keys() ?? []])).not.toContain('code');
      expect(slices.flatMap(slice => [...slice.childFixed?.keys() ?? []])).not.toContain('code');
      expect(slices.map(slice => slice.childMin?.get('reference'))).toEqual([1, 1, 1, 1, 1]);
    });
  });

  it('pins original definition and package metadata provenance without asserting SDK selection', () => {
    expect(metadata.originalSources.map(source => source.sha256)).toEqual([
      'fbdaf8a57d9fc7ffae4bb01ee0b156c764e59ed4c902ae64b26d7875ff67a650',
      '25f9021e935256931de7f97807259c3e6b134cf239b79c70f8b0076c067a0664',
      '3441d1a0046f5ae2984e6597467f532825b7e83cbd95321cbbb1dd31ed29a286',
      '69cda786a72166b0d7e36c1f5de4733cbc614298a9b171cbaf1be13bcae9dd5a',
      '141f579e0b10333c49c632bbf2e9570a1f646a0c90d290e6f37e01b6634e5ac9',
      '0f66e0b787e7eca5890e984ab252b0574d5477a4980a78cd2bdbd17cb435526c',
    ]);
    expect(metadata.packageSource.manifestSha256).toBe('436183138e6d6a80dc64bcd064266ed9f047a3171f4dfe6e21e830879033b6ec');
    expect(metadata.packageSource.directoryInventorySha256).toBe('eacc6dc4506afb4ea2ed069bf55eed1fc45c3704b793f15ccc8b1b7979bb19e3');
  });

  describe('explicit synthetic fixed-code definition contract', () => {
    it.each((['value', 'pattern'] as const).flatMap(discriminatorType => ['exact', 'wrong-system', 'missing'].map(kind => ({ discriminatorType, kind }))))(
      'uses fixed code evidence with $discriminatorType/$kind', async ({ discriminatorType, kind }) => {
        const fixedTarget = structuredClone(diagnostic);
        fixedTarget.url = 'http://example.test/ap6/synthetic-fixed-code';
        const codeElement = fixedTarget.snapshot!.element[0];
        const fixedCode = structuredClone(codeElement.patternCodeableConcept);
        delete codeElement.patternCodeableConcept;
        codeElement.fixedCodeableConcept = fixedCode;
        const definition = structuredClone(report);
        definition.snapshot!.element = definition.snapshot!.element.filter(element => !element.sliceName || element.sliceName === 'diagnostic-conclusion');
        definition.snapshot!.element = definition.snapshot!.element.filter(element => element.path !== `${path}.reference` || element.id === `${path}:diagnostic-conclusion.reference`);
        definition.snapshot!.element[0].slicing!.discriminator = [{ type: discriminatorType, path: 'resolve().code' }];
        definition.snapshot!.element.find(element => element.sliceName)!.type![0].targetProfile = [fixedTarget.url];
        const target: Target = { resourceType: 'Observation', id: 'ap6-target' };
        if (kind === 'exact') target.code = structuredClone(fixedCode);
        if (kind === 'wrong-system') target.code = { coding: [{ system: 'http://example.test/ap6/not-loinc', code: '22637-3' }] };
        const validator = new SlicingValidator({ valueSetLoader: { loadValueSet: async () => null } });
        validator.setTypeProfileResolver(async () => fixedTarget);
        const issues = await validator.validateSlicing([{ reference: 'Observation/ap6-target' }], path, definition, () => target);
        expect(issues.some(issue => issue.code === 'profile-slice-closed-unmatched')).toBe(kind !== 'exact');
        expect(issues.some(issue => String((issue.details as Record<string, unknown> | undefined)?.reason).startsWith('unresolved-'))).toBe(false);
      },
    );
  });
});

describe("slicing-resolved-code-unknown-bounds", () => {
  const original = metadata.report as unknown as StructureDefinition;
  const targets = metadata.targets as unknown as StructureDefinition[];
  const field = 'DiagnosticReport.result';
  const names = ['intraoperative-observations', 'macroscopic-observations', 'diagnostic-conclusion'];
  const unavailable = 'https://example.test/StructureDefinition/unavailable-code';
  const code = (index: number) => structuredClone(targets[index].snapshot!.element
    .find(element => element.path === 'Observation.code')!.patternCodeableConcept);
  function profile(type: 'value' | 'pattern', composite = true, third = false): StructureDefinition {
    const result = structuredClone(original);
    result.url = 'https://example.test/StructureDefinition/unknown-code-bounds';
    result.snapshot!.element = result.snapshot!.element.filter(element => !element.id?.startsWith(`${field}:`)
      || names.slice(0, third ? 3 : 2).some(name => element.id?.startsWith(`${field}:${name}`)));
    for (const element of result.snapshot!.element) {
      if (element.id === field) {
        element.min = 0;
        element.slicing = { discriminator: [{ type, path: 'resolve().code' }], rules: 'closed', ordered: false };
        if (composite) element.slicing.discriminator!.push({ type: 'value', path: 'display' });
      }
      if (element.sliceName) { element.min = 0; element.max = '*'; }
    }
    result.snapshot!.element.find(element => element.sliceName === names[1])!.type![0].targetProfile = [unavailable];
    if (composite) for (const name of names.slice(0, third ? 3 : 2)) result.snapshot!.element.push({
      id: `${field}:${name}.display`, path: `${field}.display`, min: 1, max: '1', fixedString: name === names[2] ? 'other' : 'same',
    });
    return result;
  }
  async function run(definition: StructureDefinition, indices: number[], otherDisplay = false, omitReference = false) {
    const references = indices.map((index, occurrence) => ({
      ...(omitReference ? {} : { reference: `Observation/${occurrence}` }), display: otherDisplay && index === 4 ? 'other' : 'same',
    }));
    const values = new Map(indices.map((index, occurrence) => [`Observation/${occurrence}`, { resourceType: 'Observation', code: code(index) }]));
    const resolver = (reference: string) => values.get(reference) ?? null;
    const validator = new SlicingValidator({ valueSetLoader: { loadValueSet: async () => null } });
    validator.setTypeProfileResolver(async canonical => structuredClone(targets.find(target => target.url === canonical) ?? null));
    const resource = { resourceType: 'DiagnosticReport', result: references };
    const issues = await new ProfileSlicingValidation(validator).validate({
      extensionIssues: [], resource, structureDef: definition, getValueAtPath, referenceResolver: resolver, fhirVersion: 'R4',
    });
    return { issues, resource };
  }
  const details = (issue: Awaited<ReturnType<typeof run>>['issues'][number]) =>
    typeof issue.details === 'object' && issue.details ? issue.details : {};
  function profileLoader(definition: StructureDefinition): Parameters<typeof createProfileConformanceCheck>[0]['sdLoader'] {
    return { loadProfile: async () => definition } as unknown as Parameters<typeof createProfileConformanceCheck>[0]['sdLoader'];
  }
  function collected(issues: Awaited<ReturnType<typeof run>>['issues'], definition: StructureDefinition): MultiAspectValidateResult {
    const isValid = !issues.some(issue => ['error', 'fatal'].includes(issue.severity));
    return { structureDef: definition, isValid, aspects: [{ aspect: 'profile', issues, evidenceIssues: issues, validationTime: 0, isValid }] };
  }

  for (const type of ['value', 'pattern'] as const) describe(`resolved-code unknown bounds (${type})`, () => {
    it.each([0, 4])('does not claim an unknown slice minimum absent beside known code %s', async index => {
      const definition = profile(type); definition.snapshot!.element.find(element => element.sliceName === names[1])!.min = 1;
      const { issues } = await run(definition, [index]);
      expect(issues.some(issue => issue.code === 'profile-slice-min-cardinality')).toBe(false);
      expect(issues.some(issue => details(issue).validationComplete === false)).toBe(true);
    });
    it.each([0, 4])('retains the proved missing bound when one occurrence cannot fill minimum2 beside code %s', async index => {
      const definition = profile(type); definition.snapshot!.element.find(element => element.sliceName === names[1])!.min = 2;
      const { issues } = await run(definition, [index]);
      expect(issues.filter(issue => issue.code === 'profile-slice-min-cardinality')).toHaveLength(1);
    });
    it('does not claim an unknown parent absent when its known child is present', async () => {
      const definition = profile(type);
      for (const element of definition.snapshot!.element) for (const [from, to] of [[names[0], 'observations/known-child'], [names[1], 'observations']]) {
        if (element.id?.startsWith(`${field}:${from}`)) { element.id = element.id.replace(`:${from}`, `:${to}`); if (element.sliceName) element.sliceName = to; }
      }
      const parent = definition.snapshot!.element.find(element => element.sliceName === 'observations')!;
      parent.min = 1; parent.slicing = { discriminator: [{ type, path: 'resolve().code' }, { type: 'value', path: 'display' }], rules: 'open', ordered: false };
      expect((await run(definition, [0])).issues.some(issue => issue.code === 'profile-slice-min-cardinality')).toBe(false);
    });
    it('retains unrelated proved minima and maxima beside unknown membership', async () => {
      const definition = profile(type, true, true), other = definition.snapshot!.element.find(element => element.sliceName === names[2])!;
      other.min = 1;
      const minimum = (await run(definition, [0])).issues.filter(issue => issue.code === 'profile-slice-min-cardinality');
      expect(minimum).toHaveLength(1); expect(details(minimum[0]).sliceName).toBe(names[2]);
      other.min = 0; other.max = '1';
      const maximum = (await run(definition, [4, 4, 0], true)).issues.filter(issue => issue.code === 'profile-slice-max-cardinality');
      expect(maximum).toHaveLength(1); expect(details(maximum[0]).sliceName).toBe(names[2]); expect(details(maximum[0]).actual).toBe(2);
    });
    it('retains empty and required-literal negative minima', async () => {
      const definition = profile(type); definition.snapshot!.element.find(element => element.sliceName === names[1])!.min = 1;
      expect((await run(definition, [])).issues.filter(issue => issue.code === 'profile-slice-min-cardinality')).toHaveLength(1);
      const issues = (await run(definition, [0], false, true)).issues;
      expect(issues.filter(issue => issue.code === 'profile-slice-min-cardinality')).toHaveLength(1);
      expect(issues.some(issue => issue.code === 'profile-slice-closed-unmatched')).toBe(true);
    });
    it.each(['composite', 'advisory', 'blocking'])('keeps %s metadata uncertainty incomplete through semantic projection and conformance', async kind => {
      const definition = profile(type, kind === 'composite');
      if (kind === 'blocking') definition.snapshot!.element.find(element => element.sliceName === names[0])!.type![0].targetProfile = [unavailable];
      const { resource, issues } = await run(definition, [0]);
      const result = collected(issues, definition);
      expect(issues.some(issue => details(issue).validationComplete === false)).toBe(true);
      expect(projectSemanticAspectResult(result, resolveSemanticAspectPlan(['profile'])).isValid).toBe(false);
      let calls = 0;
      const conforms = createProfileConformanceCheck({ sdLoader: profileLoader(definition),
        validateOne: async () => { calls++; return result; }, fhirVersion: 'R4', recursionDepth: 0 })!;
      expect(await conforms(resource, definition.url!)).toBeUndefined(); expect(await conforms(resource, definition.url!)).toBeUndefined(); expect(calls).toBe(2);
    });
    it.each(['advisory', 'blocking', 'required-literal'])('retains proved code-only %s cardinality bounds', async kind => {
      const definition = profile(type, false);
      definition.snapshot!.element.find(element => element.sliceName === names[1])!.min = kind === 'required-literal' ? 1 : 2;
      if (kind === 'blocking') definition.snapshot!.element.find(element => element.sliceName === names[0])!.type![0].targetProfile = [unavailable];
      const { issues } = await run(definition, [0], false, kind === 'required-literal');
      expect(issues.some(issue => issue.code === 'profile-slice-min-cardinality' && details(issue).sliceName === names[1])).toBe(true);
    });
    it('retains complete known conformance while rechecking its dependencies', async () => {
      const definition = profile(type);
      definition.snapshot!.element.find(element => element.sliceName === names[1])!.type![0].targetProfile = [targets[1].url!];
      const { resource, issues } = await run(definition, [0]);
      expect(issues.some(issue => details(issue).validationComplete === false)).toBe(false);
      const result = collected(issues, definition); expect(projectSemanticAspectResult(result, resolveSemanticAspectPlan(['profile'])).isValid).toBe(true);
      let calls = 0;
      const conforms = createProfileConformanceCheck({ sdLoader: profileLoader(definition),
        validateOne: async () => { calls++; return result; }, fhirVersion: 'R4', recursionDepth: 0 })!;
      expect(await conforms(resource, definition.url!)).toBe(true); expect(await conforms(resource, definition.url!)).toBe(true); expect(calls).toBe(2);
    });
  });
});

describe("slicing-resolved-reference-completeness", () => {
  const original = metadata.report as unknown as StructureDefinition;
  const targets = metadata.targets as unknown as StructureDefinition[];
  const field = 'DiagnosticReport.result';
  const names = ['intraoperative-observations', 'macroscopic-observations'];
  const code = (index: number) => structuredClone(targets[index].snapshot!.element
    .find(element => element.path === 'Observation.code')!.patternCodeableConcept);
  const kinds = ['unknown-min1', 'unknown-min2', 'two-unknown-min2', 'literal-beside-unknown-min2',
    'other-slice-proved-min', 'other-slice-proved-max', 'known-max-beside-unknown', 'known-closed-beside-unknown',
    'primitive-sidecar-unknown', 'literal-only-invalid', 'complete-valid', 'complete-invalid'] as const;
  type Kind = typeof kinds[number];
  function profile(type: 'value' | 'pattern', kind: Kind): StructureDefinition {
    const result = structuredClone(original); result.url = 'https://example.test/StructureDefinition/reference-completeness';
    result.snapshot!.element = result.snapshot!.element.filter(element => !element.id?.startsWith(`${field}:`)
      || names.some(name => element.id?.startsWith(`${field}:${name}`)));
    for (const element of result.snapshot!.element) {
      if (element.id === field) { element.min = 0; element.slicing = {
        discriminator: [{ type, path: 'resolve().code' }], rules: 'closed', ordered: false,
      }; }
      if (element.sliceName) { element.min = 0; element.max = '*'; }
    }
    const second = result.snapshot!.element.find(element => element.sliceName === names[1])!;
    if (kind.includes('min2')) second.min = 2;
    if (kind === 'unknown-min1' || kind === 'primitive-sidecar-unknown' || kind === 'literal-only-invalid') second.min = 1;
    if (kind === 'known-max-beside-unknown') result.snapshot!.element.find(element => element.sliceName === names[0])!.max = '1';
    if (kind === 'other-slice-proved-min' || kind === 'other-slice-proved-max') {
      if (kind === 'other-slice-proved-min') second.min = 1;
      else second.max = '1';
      result.snapshot!.element.find(element => element.id === field)!.slicing!.discriminator!.push({ type: 'value', path: 'display' });
      for (const [index, name] of names.entries()) result.snapshot!.element.push({
        id: `${field}:${name}.display`, path: `${field}.display`, min: 1, max: '1', fixedString: index === 0 ? 'left' : 'right',
      });
    }
    return result;
  }
  const details = (issue: Awaited<ReturnType<SlicingValidator['validateSlicing']>>[number]) =>
    typeof issue.details === 'object' && issue.details ? issue.details : {};
  for (const type of ['value', 'pattern'] as const) describe(`resolved Reference truth (${type})`, () => {
    it.each(kinds)('%s retains proved findings and actual caller completeness', async kind => {
      const definition = profile(type, kind);
      const indices: Array<number | null> = kind === 'complete-valid' ? [0] : kind === 'complete-invalid' ? [4]
        : kind === 'known-max-beside-unknown' ? [0, 0, null]
        : kind === 'other-slice-proved-max' ? [1, 1, null]
        : kind === 'known-closed-beside-unknown' ? [4, null]
        : kind === 'two-unknown-min2' || kind === 'literal-beside-unknown-min2' ? [null, null] : [null];
      const references = indices.map((index, occurrence) => ({ reference: `Observation/${occurrence}`,
        display: kind === 'other-slice-proved-max' && index === 1 ? 'right' : 'left' }));
      const literals = kind === 'literal-only-invalid' ? [{ display: 'literal-absent' }]
        : kind === 'primitive-sidecar-unknown' ? [{ _reference: { extension: [{ url: 'https://example.test/missing', valueBoolean: true }] } }]
        : kind === 'literal-beside-unknown-min2' ? [{ display: 'literal-absent' }, references[1]] : references;
      const observations = new Map<string, { resourceType: string; code: ReturnType<typeof code> }>(indices.flatMap((index, occurrence) => index === null ? [] : [[`Observation/${occurrence}`, {
        resourceType: 'Observation', code: code(index),
      }] as const]));
      const validator = new SlicingValidator({ valueSetLoader: { loadValueSet: async () => null } });
      validator.setTypeProfileResolver(async canonical => structuredClone(targets.find(target => target.url === canonical) ?? null));
      const resource = { resourceType: 'DiagnosticReport', result: literals };
      const issues = await new ProfileSlicingValidation(validator).validate({
        extensionIssues: [], resource, structureDef: definition, getValueAtPath,
        referenceResolver: reference => observations.get(reference) ?? null, fhirVersion: 'R4',
      });
      const minima = issues.filter(issue => issue.code === 'profile-slice-min-cardinality');
      const provedMin = ['unknown-min2', 'literal-beside-unknown-min2', 'other-slice-proved-min', 'literal-only-invalid'].includes(kind);
      expect(minima.filter(issue => details(issue).sliceName === names[1])).toHaveLength(provedMin ? 1 : 0);
      const maxima = issues.filter(issue => issue.code === 'profile-slice-max-cardinality');
      const provedMax = kind === 'known-max-beside-unknown' || kind === 'other-slice-proved-max';
      expect(maxima).toHaveLength(provedMax ? 1 : 0);
      if (provedMax) expect(details(maxima[0]).sliceName).toBe(names[kind === 'other-slice-proved-max' ? 1 : 0]);
      const closed = ['known-closed-beside-unknown', 'literal-beside-unknown-min2', 'literal-only-invalid', 'complete-invalid'].includes(kind);
      expect(issues.some(issue => issue.code === 'profile-slice-closed-unmatched')).toBe(closed);
      const incomplete = !['literal-only-invalid', 'complete-valid', 'complete-invalid'].includes(kind);
      expect(issues.some(issue => details(issue).validationComplete === false)).toBe(incomplete);
      const isValid = !issues.some(issue => ['error', 'fatal'].includes(issue.severity));
      const result: MultiAspectValidateResult = { structureDef: definition, isValid,
        aspects: [{ aspect: 'profile', issues, evidenceIssues: issues, validationTime: 0, isValid }] };
      expect(projectSemanticAspectResult(result, resolveSemanticAspectPlan(['profile'])).isValid).toBe(kind === 'complete-valid');
      let calls = 0;
      const sdLoader = { loadProfile: async () => definition } as unknown as Parameters<typeof createProfileConformanceCheck>[0]['sdLoader'];
      const onIncomplete = vi.fn<(issue: ValidationIssue) => void>();
      const conforms = createProfileConformanceCheck({ sdLoader, onIncomplete, validateOne: async () => { calls++; return result; }, fhirVersion: 'R4', recursionDepth: 0 })!;
      const expected = provedMin || provedMax || closed ? false : incomplete ? undefined : true;
      expect(await conforms(resource, definition.url!)).toBe(expected);
      expect(await conforms(resource, definition.url!)).toBe(expected);
      expect(calls).toBe(2);
      expect(onIncomplete).toHaveBeenCalledTimes(incomplete ? 2 : 0);
      for (const [receipt] of onIncomplete.mock.calls) expect(receipt).toMatchObject({
        aspect: 'profile', code: 'profile-conformance-incomplete', severity: 'info', details: {
          validationComplete: false, profile: definition.url,
          causes: [...new Set(issues.map(issue => issue.code).filter(Boolean))],
        },
      });
    });
  });
});

describe("slicing-unverifiable-binding", () => {
  const clockProfile = {
    resourceType: 'StructureDefinition',
    url: 'http://hl7.org/fhir/uv/phd/StructureDefinition/PhdCoincidentTimeStampObservation',
    name: 'PhdCoincidentTimeStampObservation',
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
          slicing: { discriminator: [{ type: 'value', path: '$this' }], rules: 'open' },
        },
        {
          id: 'Observation.code.coding:MDCType',
          path: 'Observation.code.coding',
          sliceName: 'MDCType',
          min: 1,
          max: '1',
          type: [{ code: 'Coding' }],
          binding: { strength: 'required', valueSet: 'http://hl7.org/fhir/uv/phd/ValueSet/MDCClockTypes' },
        },
      ],
    },
  } as unknown as StructureDefinition;

  describe('SlicingValidator binding slices without a local expansion', () => {
    const validator = new SlicingValidator({ valueSetLoader: { loadValueSet: vi.fn(async () => null) } });

    it('does not claim a missing slice it cannot evaluate, as the reference validator does offline', async () => {
      const issues = await validator.validateSlicing(
        [{ system: 'urn:iso:std:iso:11073:10101', code: '68225' }],
        'Observation.code.coding',
        clockProfile,
      );

      expect(issues.filter(issue => issue.severity === 'error')).toEqual([]);
      expect(issues).toContainEqual(expect.objectContaining({ code: 'profile-slice-validation-incomplete', severity: 'information' }));
    });

    it('still reports the required slice when nothing is present', async () => {
      const issues = await validator.validateSlicing([], 'Observation.code.coding', clockProfile);

      expect(issues).toContainEqual(expect.objectContaining({ code: 'profile-slice-min-cardinality' }));
    });
  });
});

describe("slicing-validator-cross-version-extension", () => {
  const validator = new SlicingValidator();

  describe("SlicingValidator cross-version extension slices", () => {
    it("enforces a required slice of a cross-version extension, which is defined for R4 itself", async () => {
      const r4ProfileWithXverSlice: StructureDefinition = {
        resourceType: "StructureDefinition",
        url: "http://example.org/StructureDefinition/r4-procedure-xver",
        name: "R4ProcedureXver",
        status: "draft",
        kind: "resource",
        abstract: false,
        type: "Procedure",
        snapshot: {
          element: [
            {
              id: "Procedure.extension",
              path: "Procedure.extension",
              min: 0,
              max: "*",
              slicing: { discriminator: [{ type: "value", path: "url" }], rules: "open" },
            },
            {
              id: "Procedure.extension:recorded",
              path: "Procedure.extension",
              sliceName: "recorded",
              min: 1,
              max: "1",
              type: [{
                code: "Extension",
                profile: ["http://hl7.org/fhir/5.0/StructureDefinition/extension-Procedure.recorded"],
              }],
            },
          ],
        },
      } as any;

      const issues = await validator.validateSlicing(
        [],
        "Procedure.extension",
        r4ProfileWithXverSlice,
        null,
        "Procedure.extension",
        "R4",
      );

      expect(
        issues.filter((i) => i.code === "profile-slice-min-cardinality"),
      ).toHaveLength(1);
    });
  });
});

describe("slicing-validator-type-profile-version", () => {
  const extensionUrl = 'http://example.test/StructureDefinition/therapy-position';

  const procedureProfile: StructureDefinition = {
    resourceType: 'StructureDefinition',
    url: 'http://example.test/StructureDefinition/ProcedureWithPosition',
    name: 'ProcedureWithPosition',
    status: 'active',
    kind: 'resource',
    abstract: false,
    type: 'Procedure',
    snapshot: {
      element: [
        { id: 'Procedure', path: 'Procedure', min: 0, max: '*' },
        {
          id: 'Procedure.extension',
          path: 'Procedure.extension',
          min: 0,
          max: '*',
          slicing: { discriminator: [{ type: 'value', path: 'url' }], rules: 'open' },
        },
        {
          id: 'Procedure.extension:therapyPosition',
          path: 'Procedure.extension',
          sliceName: 'therapyPosition',
          min: 0,
          max: '*',
          type: [{ code: 'Extension', profile: [extensionUrl] }],
        },
      ] as never,
    },
  } as StructureDefinition;

  describe('slice type profile resolution release', () => {
    it('asks the type profile resolver for the release of the validated resource', async () => {
      const resolver = vi.fn(async () => null);
      const validator = new SlicingValidator();
      validator.setTypeProfileResolver(resolver);

      await validator.validateSlicing([{ url: extensionUrl }], 'Procedure.extension', procedureProfile, null, undefined, 'R5');

      expect(resolver).toHaveBeenCalledWith(extensionUrl, 'R5', procedureProfile);
      expect(resolver.mock.calls.every(call => call[1] === 'R5')).toBe(true);
    });

    it('defaults to R4 when the caller names no release', async () => {
      const resolver = vi.fn(async () => null);
      const validator = new SlicingValidator();
      validator.setTypeProfileResolver(resolver);

      await validator.validateSlicing([{ url: extensionUrl }], 'Procedure.extension', procedureProfile);

      expect(resolver).toHaveBeenCalledWith(extensionUrl, 'R4', procedureProfile);
    });

    it('loads and snapshots the type profile for that release in the engine wiring', async () => {
      const runtime = createValidatorCoreRuntime({ enableCaching: false, autoDownload: false });
      const loadProfile = vi.spyOn(runtime.components.sdLoader, 'loadReferencedProfile').mockResolvedValue({
        resourceType: 'StructureDefinition',
        url: extensionUrl,
        name: 'TherapyPosition',
        status: 'active',
        kind: 'complex-type',
        abstract: false,
        type: 'Extension',
        differential: { element: [] },
      } as StructureDefinition);
      const generateSnapshot = vi.spyOn(runtime.components.snapshotGenerator, 'generateSnapshot').mockResolvedValue([]);
      const resolver = (runtime.components.slicingValidator as unknown as {
        typeProfileResolver: (url: string, fhirVersion?: 'R4' | 'R5' | 'R6') => Promise<unknown>;
      }).typeProfileResolver;

      await resolver(extensionUrl, 'R6');

      expect(loadProfile).toHaveBeenCalledWith(extensionUrl, undefined, 'R6');
      expect(generateSnapshot).toHaveBeenCalledWith(expect.objectContaining({ url: extensionUrl }), { fhirVersion: 'R6' });
    });
  });
});

describe("slicing-valueset-loader", () => {
  const originalCachePath = process.env.FHIR_PACKAGE_CACHE_PATH;

  describe('slicing ValueSet loader boundary', () => {
    afterEach(() => {
      if (originalCachePath === undefined) {
        delete process.env.FHIR_PACKAGE_CACHE_PATH;
      } else {
        process.env.FHIR_PACKAGE_CACHE_PATH = originalCachePath;
      }
    });

    // The user package cache ranks last: it supplements the repo-bundled
    // stores but must never shadow them (see defaultPackageDirectories).
    it('uses the real home directory when dotenv left a literal $HOME path', () => {
      process.env.FHIR_PACKAGE_CACHE_PATH = '$HOME/.fhir/packages';

      const loader = createIsolatedSlicingValueSetLoader();

      expect(process.env.FHIR_PACKAGE_CACHE_PATH).toBe('$HOME/.fhir/packages');
      expect(loader.getPackageDirectories()).toContain(join(homedir(), '.fhir', 'packages'));
    });

    it('preserves explicit non-placeholder package cache paths', () => {
      const explicitPath = resolve('/tmp/records-fhir-cache');
      process.env.FHIR_PACKAGE_CACHE_PATH = explicitPath;

      const loader = createIsolatedSlicingValueSetLoader();

      expect(process.env.FHIR_PACKAGE_CACHE_PATH).toBe(explicitPath);
      const directories = loader.getPackageDirectories();
      expect(directories[directories.length - 1]).toBe(explicitPath);
    });

    it('searches the current bundled profile package directory for slicing ValueSets', () => {
      const loader = createIsolatedSlicingValueSetLoader();

      expect(loader.getPackageDirectories()).toContain(
        join(process.cwd(), 'packages', 'bundled-profiles', 'storage', 'profiles', 'bundled'),
      );
    });

    it('does not mutate the process-wide path while creating multiple loaders', () => {
      process.env.FHIR_PACKAGE_CACHE_PATH = '$HOME/.fhir/packages';

      const first = createIsolatedSlicingValueSetLoader();
      const second = createIsolatedSlicingValueSetLoader();

      expect(process.env.FHIR_PACKAGE_CACHE_PATH).toBe('$HOME/.fhir/packages');
      expect(first).not.toBe(second);
    });
  });
});

describe("slicing-verifiability", () => {
  const elementPath = 'Observation.component';
  const discriminator: SlicingDiscriminator = { type: 'value', path: 'code' };
  const slicing: SlicingDefinition = {
    discriminator: [discriminator],
    rules: 'open',
  };

  function slice(sliceName: string, code?: string): SliceDefinition {
    return {
      sliceName,
      path: elementPath,
      min: 0,
      max: '*',
      childFixed: code === undefined ? undefined : new Map([['code', code]]),
    };
  }

  describe('assessSlicingVerifiability', () => {
    it('blocks matching when no slice resolves a discriminator', () => {
      const assessment = assessSlicingVerifiability({
        slices: [slice('systolic'), slice('diastolic')],
        slicing,
        elementPath,
      });

      expect(assessment.blockingIssues).toHaveLength(1);
      expect(assessment.blockingIssues[0]).toMatchObject({
        code: 'profile-slice-validation-incomplete',
        severity: 'information',
        path: elementPath,
        details: {
          reason: 'unresolved-discriminator-metadata',
          unresolvedDiscriminators: ['value:code'],
        },
      });
      expect(assessment.advisoryIssues).toEqual([]);
      expect(assessment.unresolvedSliceNames.size).toBe(0);
    });

    it('keeps matching possible while identifying unresolved slice identities', () => {
      const assessment = assessSlicingVerifiability({
        slices: [slice('systolic'), slice('diastolic', '8462-4')],
        slicing,
        elementPath,
      });

      expect(assessment.blockingIssues).toEqual([]);
      expect(Array.from(assessment.unresolvedSliceNames)).toEqual(['systolic']);
      expect(assessment.advisoryIssues).toHaveLength(1);
      expect(assessment.advisoryIssues[0]).toMatchObject({
        severity: 'information',
        details: {
          reason: 'unresolved-slice-discriminator-metadata',
          unresolvedSliceNames: ['systolic'],
        },
      });
    });

    it('reports a fully verifiable slicing definition without issues', () => {
      const assessment = assessSlicingVerifiability({
        slices: [slice('systolic', '8480-6'), slice('diastolic', '8462-4')],
        slicing,
        elementPath,
      });

      expect(assessment).toEqual({
        blockingIssues: [],
        advisoryIssues: [],
        unresolvedSliceNames: new Set(),
      });
    });
  });
});
