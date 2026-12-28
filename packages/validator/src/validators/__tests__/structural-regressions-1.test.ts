import { describe, expect, it, vi } from 'vitest';
import { resolveFhirSegmentValue } from '../../core/fhir-primitive-sidecar';
import { mapToHl7IssueType } from '../../core/operation-outcome-issue-mapping.js';
import { ProfileReferenceUnavailableError } from '../../core/profile-reference-package-inventory.js';
import type { StructureDefinitionLoader } from '../../core/structure-definition-loader.js';
import type { ElementDefinition, ElementType, StructureDefinition } from '../../core/structure-definition-types.js';
import { CardinalityValidator } from '../cardinality-validator';
import { ComplexTypeValidator } from '../complex-type-validator.js';
import { isProfiledCanonical, prepareTargetProfileTypes } from '../extension-value-profile-validation.js';
import { DatatypeInvariantEvaluator } from '../invariant-registry';
import { validateSdChildElementTypes } from '../structure-definition-child-type-rules.js';
import { validateSdConstraints } from '../structure-definition-constraint-rules.js';
import { validateSdElementProperties } from '../structure-definition-element-property-rules.js';
import { validateSdObligationProfiles } from '../structure-definition-obligation-rules.js';
import { resolveNormalizedContainedProfile, validateSdTargetProfileNarrowing } from '../structure-definition-target-profile-rules.js';
import { validateSdSlicingDiscriminators } from '../structure-definition-type-rules.js';
import { TypeValidator } from '../type-validator';

describe("cardinality-validator", () => {
  describe('CardinalityValidator', () => {
    it('does not require Observation.dataAbsentReason when value[x] is present', () => {
      const validator = new CardinalityValidator();
      const elementDef = {
        path: 'Observation.dataAbsentReason',
        min: 0,
        max: '1',
        mustSupport: true,
      } satisfies ElementDefinition;

      const issues = validator.validate(
        undefined,
        elementDef,
        'Observation.dataAbsentReason',
        'http://example.org/StructureDefinition/observation',
        {
          resourceType: 'Observation',
          valueQuantity: { value: 7.4, system: 'http://unitsofmeasure.org', code: '[pH]' },
        },
      );

      expect(issues).not.toContainEqual(expect.objectContaining({
        code: 'profile-mustsupport-missing',
      }));
    });

    it('does not report mustSupport as missing on conformance resources', () => {
      const validator = new CardinalityValidator();
      const elementDef = {
        path: 'ValueSet.extensible',
        min: 1,
        max: '1',
        mustSupport: true,
      } satisfies ElementDefinition;

      const issues = validator.validate(
        undefined,
        elementDef,
        'ValueSet.extensible',
        'http://hl7.org/fhir/us/sdc/StructureDefinition/sdc-valueset',
        {
          resourceType: 'ValueSet',
          compose: {
            include: [{ system: 'http://loinc.org' }],
          },
        },
      );

      expect(issues).not.toContainEqual(expect.objectContaining({
        code: 'profile-mustsupport-missing',
      }));
    });

    it('does not require Observation.component.dataAbsentReason when each component has a value[x]', () => {
      const validator = new CardinalityValidator();
      const elementDef = {
        path: 'Observation.component.dataAbsentReason',
        min: 0,
        max: '1',
        mustSupport: true,
      } satisfies ElementDefinition;

      const issues = validator.validate(
        [],
        elementDef,
        'Observation.component.dataAbsentReason',
        'http://hl7.org/fhir/us/core/StructureDefinition/us-core-blood-pressure',
        {
          resourceType: 'Observation',
          component: [
            { valueQuantity: { value: 120, system: 'http://unitsofmeasure.org', code: 'mm[Hg]' } },
            { valueQuantity: { value: 80, system: 'http://unitsofmeasure.org', code: 'mm[Hg]' } },
          ],
        },
      );

      expect(issues).not.toContainEqual(expect.objectContaining({
        code: 'profile-mustsupport-missing',
      }));
    });

    it('does not require component value[x] when every component has dataAbsentReason', () => {
      const validator = new CardinalityValidator();
      const elementDef = {
        path: 'Observation.component.value[x]',
        min: 0,
        max: '1',
        mustSupport: true,
      } satisfies ElementDefinition;

      const issues = validator.validate(
        [],
        elementDef,
        'Observation.component.value[x]',
        'http://hl7.org/fhir/us/core/StructureDefinition/us-core-blood-pressure',
        {
          resourceType: 'Observation',
          component: [
            { dataAbsentReason: { coding: [{ code: 'unknown' }] } },
            { dataAbsentReason: { coding: [{ code: 'not-performed' }] } },
          ],
        },
      );

      expect(issues).not.toContainEqual(expect.objectContaining({
        code: 'profile-mustsupport-missing',
      }));
    });

    it('does not require Observation.dataAbsentReason for component panel observations', () => {
      const validator = new CardinalityValidator();
      const elementDef = {
        path: 'Observation.dataAbsentReason',
        min: 0,
        max: '1',
        mustSupport: true,
      } satisfies ElementDefinition;

      const issues = validator.validate(
        undefined,
        elementDef,
        'Observation.dataAbsentReason',
        'http://hl7.org/fhir/us/core/StructureDefinition/us-core-blood-pressure',
        {
          resourceType: 'Observation',
          component: [
            { valueQuantity: { value: 120, system: 'http://unitsofmeasure.org', code: 'mm[Hg]' } },
            { valueQuantity: { value: 80, system: 'http://unitsofmeasure.org', code: 'mm[Hg]' } },
          ],
        },
      );

      expect(issues).not.toContainEqual(expect.objectContaining({
        code: 'profile-mustsupport-missing',
      }));
    });

    it('does not require Observation.value[x] for component panel observations', () => {
      const validator = new CardinalityValidator();
      const elementDef = {
        path: 'Observation.value[x]',
        min: 0,
        max: '1',
        mustSupport: true,
      } satisfies ElementDefinition;

      const issues = validator.validate(
        undefined,
        elementDef,
        'Observation.value[x]',
        'http://hl7.org/fhir/us/core/StructureDefinition/us-core-blood-pressure',
        {
          resourceType: 'Observation',
          component: [
            { valueQuantity: { value: 120, system: 'http://unitsofmeasure.org', code: 'mm[Hg]' } },
            { valueQuantity: { value: 80, system: 'http://unitsofmeasure.org', code: 'mm[Hg]' } },
          ],
        },
      );

      expect(issues).not.toContainEqual(expect.objectContaining({
        code: 'profile-mustsupport-missing',
      }));
    });

    it('does not require Observation.component for simple observations with value[x]', () => {
      const validator = new CardinalityValidator();
      const elementDef = {
        path: 'Observation.component',
        min: 0,
        max: '*',
        mustSupport: true,
      } satisfies ElementDefinition;

      const issues = validator.validate(
        undefined,
        elementDef,
        'Observation.component',
        'http://hl7.org/fhir/us/core/StructureDefinition/us-core-heart-rate',
        {
          resourceType: 'Observation',
          valueQuantity: { value: 72, system: 'http://unitsofmeasure.org', code: '/min' },
        },
      );

      expect(issues).not.toContainEqual(expect.objectContaining({
        code: 'profile-mustsupport-missing',
      }));
    });

    it('does not require Encounter.hospitalization for ambulatory encounters', () => {
      const validator = new CardinalityValidator();
      const elementDef = {
        path: 'Encounter.hospitalization',
        min: 0,
        max: '1',
        mustSupport: true,
      } satisfies ElementDefinition;

      const issues = validator.validate(
        undefined,
        elementDef,
        'Encounter.hospitalization',
        'http://hl7.org/fhir/us/core/StructureDefinition/us-core-encounter',
        {
          resourceType: 'Encounter',
          class: {
            system: 'http://terminology.hl7.org/CodeSystem/v3-ActCode',
            code: 'AMB',
          },
        },
      );

      expect(issues).not.toContainEqual(expect.objectContaining({
        code: 'profile-mustsupport-missing',
      }));
    });

    it('still requires Encounter.hospitalization for inpatient encounters', () => {
      const validator = new CardinalityValidator();
      const elementDef = {
        path: 'Encounter.hospitalization',
        min: 0,
        max: '1',
        mustSupport: true,
      } satisfies ElementDefinition;

      const issues = validator.validate(
        undefined,
        elementDef,
        'Encounter.hospitalization',
        'http://hl7.org/fhir/us/core/StructureDefinition/us-core-encounter',
        {
          resourceType: 'Encounter',
          class: {
            system: 'http://terminology.hl7.org/CodeSystem/v3-ActCode',
            code: 'IMP',
          },
        },
      );

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'profile-mustsupport-missing',
        path: 'Encounter.hospitalization',
      }));
    });

    it('does not require Encounter.reasonCode when a typed encounter already has visit context', () => {
      const validator = new CardinalityValidator();
      const elementDef = {
        path: 'Encounter.reasonCode',
        min: 0,
        max: '*',
        mustSupport: true,
      } satisfies ElementDefinition;

      const issues = validator.validate(
        undefined,
        elementDef,
        'Encounter.reasonCode',
        'http://hl7.org/fhir/us/core/StructureDefinition/us-core-encounter',
        {
          resourceType: 'Encounter',
          type: [{
            coding: [{
              system: 'http://snomed.info/sct',
              code: '162673000',
              display: 'General examination of patient',
            }],
          }],
        },
      );

      expect(issues).not.toContainEqual(expect.objectContaining({
        code: 'profile-mustsupport-missing',
      }));
    });

    it('still requires Encounter.reasonCode when no encounter reason context is present', () => {
      const validator = new CardinalityValidator();
      const elementDef = {
        path: 'Encounter.reasonCode',
        min: 0,
        max: '*',
        mustSupport: true,
      } satisfies ElementDefinition;

      const issues = validator.validate(
        undefined,
        elementDef,
        'Encounter.reasonCode',
        'http://hl7.org/fhir/us/core/StructureDefinition/us-core-encounter',
        {
          resourceType: 'Encounter',
          status: 'finished',
        },
      );

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'profile-mustsupport-missing',
        path: 'Encounter.reasonCode',
      }));
    });

    it('does not treat malformed empty arrays as encounter reason context', () => {
      const validator = new CardinalityValidator();
      const elementDef = {
        path: 'Encounter.reasonCode',
        min: 0,
        max: '*',
        mustSupport: true,
      } satisfies ElementDefinition;

      const issues = validator.validate(
        undefined,
        elementDef,
        'Encounter.reasonCode',
        'http://hl7.org/fhir/us/core/StructureDefinition/us-core-encounter',
        {
          resourceType: 'Encounter',
          type: [null, {}],
          reasonReference: [],
        },
      );

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'profile-mustsupport-missing',
        path: 'Encounter.reasonCode',
      }));
    });

    it('does not require Patient.address.period for current addresses', () => {
      const validator = new CardinalityValidator();
      const elementDef = {
        path: 'Patient.address.period',
        min: 0,
        max: '1',
        mustSupport: true,
      } satisfies ElementDefinition;

      const issues = validator.validate(
        undefined,
        elementDef,
        'Patient.address.period',
        'http://hl7.org/fhir/us/core/StructureDefinition/us-core-patient',
        {
          resourceType: 'Patient',
          address: [{ city: 'Boston', state: 'MA', postalCode: '02210' }],
        },
      );

      expect(issues).not.toContainEqual(expect.objectContaining({
        code: 'profile-mustsupport-missing',
      }));
    });

    it('still requires Patient.address.period for old addresses', () => {
      const validator = new CardinalityValidator();
      const elementDef = {
        path: 'Patient.address.period',
        min: 0,
        max: '1',
        mustSupport: true,
      } satisfies ElementDefinition;

      const issues = validator.validate(
        undefined,
        elementDef,
        'Patient.address.period',
        'http://hl7.org/fhir/us/core/StructureDefinition/us-core-patient',
        {
          resourceType: 'Patient',
          address: [{ use: 'old', city: 'Boston', state: 'MA' }],
        },
      );

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'profile-mustsupport-missing',
        path: 'Patient.address.period',
      }));
    });

    it('still reports Observation.component.dataAbsentReason when a component has no value[x]', () => {
      const validator = new CardinalityValidator();
      const elementDef = {
        path: 'Observation.component.dataAbsentReason',
        min: 0,
        max: '1',
        mustSupport: true,
      } satisfies ElementDefinition;

      const issues = validator.validate(
        [],
        elementDef,
        'Observation.component.dataAbsentReason',
        'http://hl7.org/fhir/us/core/StructureDefinition/us-core-blood-pressure',
        {
          resourceType: 'Observation',
          component: [
            { code: { coding: [{ system: 'http://loinc.org', code: '8480-6' }] } },
          ],
        },
      );

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'profile-mustsupport-missing',
        details: expect.objectContaining({ resourceType: 'Observation' }),
      }));
    });

    it('sets resourceType on structural cardinality issues', () => {
      const validator = new CardinalityValidator();
      const elementDef = {
        path: 'Observation.value[x]',
        min: 1,
        max: '1',
      } satisfies ElementDefinition;

      const issues = validator.validate(
        undefined,
        elementDef,
        'Observation.value[x]',
        'http://hl7.org/fhir/us/core/StructureDefinition/us-core-smokingstatus',
        { resourceType: 'Observation' },
      );

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'structural-cardinality-min',
        details: expect.objectContaining({
          resourceType: 'Observation',
          fixHint: expect.stringContaining("Observation.value[x]"),
        }),
      }));
    });

    it('explains PlanDefinition relatedAction targetId when id carries the workflow reference', () => {
      const validator = new CardinalityValidator();
      const elementDef = {
        path: 'PlanDefinition.action.relatedAction.targetId',
        min: 1,
        max: '1',
      } satisfies ElementDefinition;

      const issues = validator.validate(
        undefined,
        elementDef,
        'PlanDefinition.action[0].relatedAction[0].targetId',
        'http://hl7.org/fhir/StructureDefinition/PlanDefinition',
        {
          resourceType: 'PlanDefinition',
          action: [{
            id: 'StartEvent_1',
            relatedAction: [{
              id: 'Flow_1',
              relationship: 'after',
            }],
          }],
        },
        { parentExists: true },
      );

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'structural-cardinality-min',
        details: expect.objectContaining({
          fixHint: expect.stringContaining("Move the workflow reference from id to targetId"),
        }),
      }));
      expect(issues[0]?.details?.fixHint).toContain('Flow_1');
    });
  });
});

describe("complex-type-profile-choice", () => {
  function makeSd(url: string, type: string, snapshotElements: StructureDefinition['snapshot']): StructureDefinition {
    return {
      resourceType: 'StructureDefinition',
      url,
      version: '1.0.0',
      name: url.split('/').pop() || type,
      status: 'draft',
      kind: 'complex-type',
      abstract: false,
      type,
      snapshot: snapshotElements,
    };
  }

  function makeStubLoader(profiles: Record<string, StructureDefinition>): StructureDefinitionLoader {
    return {
      loadProfile: async (url: string) => profiles[url.split('|')[0]] ?? null,
      loadReferencedProfile: async (url: string) => profiles[url.split('|')[0]] ?? null,
    } as unknown as StructureDefinitionLoader;
  }

  describe('ComplexTypeValidator multi-type.profile choice validation', () => {
    const addressBase = makeSd('http://hl7.org/fhir/StructureDefinition/Address', 'Address', {
      element: [
        { id: 'Address', path: 'Address' },
        { id: 'Address.use', path: 'Address.use', min: 0, max: '1', type: [{ code: 'code' }] },
        { id: 'Address.type', path: 'Address.type', min: 0, max: '1', type: [{ code: 'code' }] },
        { id: 'Address.text', path: 'Address.text', min: 0, max: '1', type: [{ code: 'string' }] },
        { id: 'Address.extension', path: 'Address.extension', min: 0, max: '*', type: [{ code: 'Extension' }] },
      ],
    });

    const addressUseRequired = makeSd('http://example.org/StructureDefinition/addr-use', 'Address', {
      element: [
        { id: 'Address', path: 'Address' },
        { id: 'Address.use', path: 'Address.use', min: 1, max: '1', type: [{ code: 'code' }] },
        { id: 'Address.type', path: 'Address.type', min: 0, max: '1', type: [{ code: 'code' }] },
      ],
    });

    const addressTypeRequired = makeSd('http://example.org/StructureDefinition/addr-type', 'Address', {
      element: [
        { id: 'Address', path: 'Address' },
        { id: 'Address.use', path: 'Address.use', min: 0, max: '1', type: [{ code: 'code' }] },
        { id: 'Address.type', path: 'Address.type', min: 1, max: '1', type: [{ code: 'code' }] },
      ],
    });

    const elementDef = {
      id: 'Patient.address',
      path: 'Patient.address',
      type: [{
        code: 'Address',
        profile: [addressUseRequired.url, addressTypeRequired.url],
      }],
    };

    it('passes when value conforms to either alternative profile', async () => {
      const loader = makeStubLoader({
        [addressBase.url]: addressBase,
        [addressUseRequired.url]: addressUseRequired,
        [addressTypeRequired.url]: addressTypeRequired,
      });
      const validator = new ComplexTypeValidator(loader);

      expect(await validator.validateComplexTypeSubElements({ use: 'home' }, elementDef, 'Patient.address[0]', 'http://example.org/p', undefined, 'R4')).toEqual([]);
      expect(await validator.validateComplexTypeSubElements({ type: 'both' }, elementDef, 'Patient.address[0]', 'http://example.org/p', undefined, 'R4')).toEqual([]);
    });

    it('reports choice summary plus candidate errors when neither cardinality choice matches', async () => {
      const loader = makeStubLoader({
        [addressBase.url]: addressBase,
        [addressUseRequired.url]: addressUseRequired,
        [addressTypeRequired.url]: addressTypeRequired,
      });
      const validator = new ComplexTypeValidator(loader);

      const issues = await validator.validateComplexTypeSubElements({ text: 'No use or type' }, elementDef, 'Patient.address[0]', 'http://example.org/p', undefined, 'R4');
      const errors = issues.filter(i => i.severity === 'error');
      expect(errors).toHaveLength(3);
      expect(errors[0].code).toBe('profile-type-profile-choice-unmatched');
      expect(errors[0].path).toBe('Patient.address[0]');
      expect(mapToHl7IssueType(errors[0].code)).toBe('structure');
      expect(errors[1].message).toContain('Address.use: minimum required = 1');
      expect(errors[2].message).toContain('Address.type: minimum required = 1');
    });

    it('evaluates datatype slicing constraints across alternative profiles', async () => {
      const extProfile = makeSd('http://example.org/StructureDefinition/simple-ext', 'Extension', {
        element: [
          { id: 'Extension', path: 'Extension' },
          { id: 'Extension.url', path: 'Extension.url', fixedUri: 'http://example.org/StructureDefinition/simple-ext' },
        ],
      });
      const makeSlicedAddress = (url: string) => makeSd(url, 'Address', {
        element: [
          { id: 'Address', path: 'Address' },
          {
            id: 'Address.extension',
            path: 'Address.extension',
            slicing: { discriminator: [{ type: 'value', path: 'url' }], rules: 'open' },
          },
          {
            id: 'Address.extension:simpleExtension',
            path: 'Address.extension',
            sliceName: 'simpleExtension',
            min: 0,
            max: '1',
            type: [{ code: 'Extension', profile: [extProfile.url] }],
          },
        ],
      });

      const p1 = makeSlicedAddress('http://example.org/StructureDefinition/addr-slice-1');
      const p2 = makeSlicedAddress('http://example.org/StructureDefinition/addr-slice-2');
      const loader = makeStubLoader({
        [addressBase.url]: addressBase,
        [extProfile.url]: extProfile,
        [p1.url]: p1,
        [p2.url]: p2,
      });
      const validator = new ComplexTypeValidator(loader);

      const badAddress = {
        extension: [
          { url: extProfile.url, valueString: 'a' },
          { url: extProfile.url, valueString: 'b' },
        ],
      };
      const issues = await validator.validateComplexTypeSubElements(
        badAddress,
        { id: 'Person.address', path: 'Person.address', type: [{ code: 'Address', profile: [p1.url, p2.url] }] },
        'Person.address[0]',
        'http://example.org/person',
        undefined,
        'R4',
      );
      const errors = issues.filter(i => i.severity === 'error');
      expect(errors.length).toBeGreaterThanOrEqual(3);
      expect(errors[0].code).toBe('profile-type-profile-choice-unmatched');
      expect(errors[0].path).toBe('Person.address[0]');
      expect(errors.slice(1).every(e => e.path === 'Person.address[0]')).toBe(true);
    });

    it('evaluates datatype invariants across alternative profiles at child path', async () => {
      const humanNameBase = makeSd('http://hl7.org/fhir/StructureDefinition/HumanName', 'HumanName', {
        element: [
          { id: 'HumanName', path: 'HumanName' },
          { id: 'HumanName.given', path: 'HumanName.given', min: 0, max: '*', type: [{ code: 'string' }] },
        ],
      });
      const name1 = makeSd('http://example.org/StructureDefinition/inv-name1', 'HumanName', {
        element: [
          { id: 'HumanName', path: 'HumanName' },
          {
            id: 'HumanName.given',
            path: 'HumanName.given',
            constraint: [
              { key: 'test1', severity: 'error', human: 'Always fail', expression: 'false' },
            ],
          },
        ],
      });
      const name2 = makeSd('http://example.org/StructureDefinition/inv-name2', 'HumanName', {
        element: [
          { id: 'HumanName', path: 'HumanName' },
          {
            id: 'HumanName.given',
            path: 'HumanName.given',
            constraint: [
              { key: 'test2', severity: 'error', human: 'Always fail', expression: 'false or false' },
            ],
          },
        ],
      });
      const loader = makeStubLoader({
        [humanNameBase.url]: humanNameBase,
        [name1.url]: name1,
        [name2.url]: name2,
      });
      const validator = new ComplexTypeValidator(loader);

      const issues = await validator.validateComplexTypeSubElements(
        { family: 'Doe', given: ['Jane'] },
        { id: 'Patient.name', path: 'Patient.name', type: [{ code: 'HumanName', profile: [name1.url, name2.url] }] },
        'Patient.name[0]',
        'http://example.org/patient',
        undefined,
        'R4',
      );
      const errors = issues.filter(i => i.severity === 'error');
      expect(errors).toHaveLength(3);
      expect(errors[0].code).toBe('profile-type-profile-choice-unmatched');
      expect(errors[0].path).toBe('Patient.name[0]');
      expect(errors[1].path).toBe('Patient.name[0].given[0]');
      expect(errors[2].path).toBe('Patient.name[0].given[0]');
    });

    it('fails open when any alternative profile cannot be loaded', async () => {
      const loader = makeStubLoader({
        [addressBase.url]: addressBase,
        [addressUseRequired.url]: addressUseRequired,
      });
      const validator = new ComplexTypeValidator(loader);

      const issues = await validator.validateComplexTypeSubElements(
        { text: 'Missing use and missing second profile' },
        elementDef,
        'Patient.address[0]',
        'http://example.org/p',
        undefined,
        'R4',
      );
      expect(issues.filter(i => i.severity === 'error')).toEqual([]);
    });

    it('generates snapshots for differential-only alternative profiles and warns on multiple matches', async () => {
      const diffUse: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/diff-addr-use',
        version: '1.0.0',
        name: 'DiffAddrUse',
        status: 'draft',
        kind: 'complex-type',
        abstract: false,
        type: 'Address',
        baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Address',
        derivation: 'constraint',
        differential: { element: [{ id: 'Address.use', path: 'Address.use', min: 1 }] },
      };
      const diffType: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/diff-addr-type',
        version: '1.0.0',
        name: 'DiffAddrType',
        status: 'draft',
        kind: 'complex-type',
        abstract: false,
        type: 'Address',
        baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Address',
        derivation: 'constraint',
        differential: { element: [{ id: 'Address.type', path: 'Address.type', min: 1 }] },
      };
      const loader = makeStubLoader({
        [addressBase.url]: addressBase,
        [diffUse.url]: diffUse,
        [diffType.url]: diffType,
      });
      const validator = new ComplexTypeValidator(loader);
      const diffElementDef = {
        id: 'Patient.address',
        path: 'Patient.address',
        type: [{ code: 'Address', profile: [diffUse.url, diffType.url] }],
      };

      const neitherIssues = await validator.validateComplexTypeSubElements(
        { text: 'Neither' },
        diffElementDef,
        'Patient.address[0]',
        'http://example.org/p',
        undefined,
        'R4',
      );
      const neitherErrors = neitherIssues.filter(i => i.severity === 'error');
      expect(neitherErrors).toHaveLength(3);
      expect(neitherErrors[0].code).toBe('profile-type-profile-choice-unmatched');

      const bothIssues = await validator.validateComplexTypeSubElements(
        { use: 'home', type: 'postal' },
        diffElementDef,
        'Patient.address[0]',
        'http://example.org/p',
        undefined,
        'R4',
      );
      expect(bothIssues.filter(i => i.severity === 'error')).toEqual([]);
      const warnings = bothIssues.filter(i => i.severity === 'warning');
      expect(warnings).toHaveLength(1);
      expect(warnings[0].code).toBe('profile-type-profile-choice-multiple');
      expect(warnings[0].path).toBe('Patient.address[0]');
      expect(mapToHl7IssueType(warnings[0].code)).toBe('structure');
    });

    it('reports Unknown profile for an unresolved non-core single type.profile on a complex element (Fix #58)', async () => {
      const loader = makeStubLoader({
        'http://hl7.org/fhir/StructureDefinition/Meta': makeSd(
          'http://hl7.org/fhir/StructureDefinition/Meta', 'Meta', { element: [{ id: 'Meta', path: 'Meta' }] },
        ),
        'http://example.org/StructureDefinition/known-meta': makeSd(
          'http://example.org/StructureDefinition/known-meta', 'Meta', { element: [{ id: 'Meta', path: 'Meta' }] },
        ),
      });
      const validator = new ComplexTypeValidator(loader);

      const unresolvedIssues = await validator.validateComplexTypeSubElements(
        { profile: ['http://example.org/StructureDefinition/missing-meta'] },
        { id: 'Organization.meta', path: 'Organization.meta', type: [{ code: 'Meta', profile: ['http://example.org/StructureDefinition/missing-meta'] }] },
        'Organization.meta',
        'http://example.org/org',
        undefined,
        'R4',
      );
      const errors = unresolvedIssues.filter(i => i.severity === 'error');
      expect(errors).toHaveLength(1);
      expect(errors[0].code).toBe('profile-type-profile-not-found');
      expect(errors[0].path).toBe('Organization.meta');
      expect(mapToHl7IssueType(errors[0].code)).toBe('structure');

      const resolvedIssues = await validator.validateComplexTypeSubElements(
        { profile: ['http://example.org/StructureDefinition/known-meta'] },
        { id: 'Organization.meta', path: 'Organization.meta', type: [{ code: 'Meta', profile: ['http://example.org/StructureDefinition/known-meta'] }] },
        'Organization.meta',
        'http://example.org/org',
        undefined,
        'R4',
      );
      expect(resolvedIssues.filter(i => i.code === 'profile-type-profile-not-found')).toEqual([]);
    });

    it('resolves single type.profile through the owning parent StructureDefinition and skips HL7 base profiles', async () => {
      const parentSd = makeSd('http://example.org/StructureDefinition/parent-org', 'Organization', {
        element: [{ id: 'Organization', path: 'Organization' }],
      });
      const loadProfileCalls: string[] = [];
      const loadReferencedCalls: Array<{ url: string; parentUrl?: string }> = [];
      const loader = {
        loadProfile: async (url: string) => {
          loadProfileCalls.push(url);
          return null;
        },
        loadReferencedProfile: async (url: string, parent: StructureDefinition) => {
          loadReferencedCalls.push({ url, parentUrl: parent.url });
          if (url === 'http://example.org/StructureDefinition/scoped-meta|2.0.0') {
            return makeSd('http://example.org/StructureDefinition/scoped-meta', 'Meta', {
              element: [{ id: 'Meta', path: 'Meta' }],
            });
          }
          return null;
        },
      } as unknown as StructureDefinitionLoader;

      const validator = new ComplexTypeValidator(loader);

      const parentScopedIssues = await validator.validateComplexTypeSubElements(
        { profile: ['http://example.org/StructureDefinition/scoped-meta'] },
        {
          id: 'Organization.meta',
          path: 'Organization.meta',
          type: [{ code: 'Meta', profile: ['http://example.org/StructureDefinition/scoped-meta|2.0.0'] }],
        },
        'Organization.meta',
        parentSd.url,
        parentSd,
        'R4',
      );
      expect(parentScopedIssues.filter(i => i.code === 'profile-type-profile-not-found')).toEqual([]);
      expect(loadReferencedCalls).toEqual([{
        url: 'http://example.org/StructureDefinition/scoped-meta|2.0.0',
        parentUrl: parentSd.url,
      }]);

      const missingParentScopedIssues = await validator.validateComplexTypeSubElements(
        { profile: ['http://example.org/StructureDefinition/unknown-scoped-meta'] },
        {
          id: 'Organization.meta',
          path: 'Organization.meta',
          type: [{ code: 'Meta', profile: ['http://example.org/StructureDefinition/unknown-scoped-meta|2.0.0'] }],
        },
        'Organization.meta',
        parentSd.url,
        parentSd,
        'R4',
      );
      expect(missingParentScopedIssues).toEqual([
        expect.objectContaining({
          code: 'profile-type-profile-not-found',
          path: 'Organization.meta',
          resourceType: 'Organization',
          severity: 'error',
          message: 'Unknown profile http://example.org/StructureDefinition/unknown-scoped-meta|2.0.0',
        }),
      ]);

      loadProfileCalls.length = 0;
      loadReferencedCalls.length = 0;
      const baseIssues = await validator.validateComplexTypeSubElements(
        {},
        {
          id: 'Organization.meta',
          path: 'Organization.meta',
          type: [{ code: 'Meta', profile: ['http://hl7.org/fhir/StructureDefinition/Meta'] }],
        },
        'Organization.meta',
        parentSd.url,
        parentSd,
        'R4',
      );
      expect(baseIssues.filter(i => i.code === 'profile-type-profile-not-found')).toEqual([]);
      expect(loadReferencedCalls).toEqual([]);
    });

    it('preserves profile-reference-unavailable when single type.profile fails due to a missing dependency', async () => {
      const parentSd = makeSd('http://example.org/StructureDefinition/parent-org', 'Organization', {
        element: [{ id: 'Organization', path: 'Organization' }],
      });
      const loader = {
        loadProfile: async () => null,
        loadReferencedProfile: async (url: string) => {
          throw new ProfileReferenceUnavailableError({
            canonical: url,
            source: { name: 'example.parent', version: '1.0.0' },
            dependency: { name: 'example.missing-dep', version: '1.0.0' },
            cause: 'dependency-missing',
          });
        },
      } as unknown as StructureDefinitionLoader;

      const validator = new ComplexTypeValidator(loader);
      const issues = await validator.validateComplexTypeSubElements(
        { profile: ['http://example.org/StructureDefinition/dep-meta'] },
        {
          id: 'Organization.meta',
          path: 'Organization.meta',
          type: [{ code: 'Meta', profile: ['http://example.org/StructureDefinition/dep-meta'] }],
        },
        'Organization.meta',
        parentSd.url,
        parentSd,
        'R4',
      );

      expect(issues.filter(i => i.code === 'profile-type-profile-not-found')).toEqual([]);
      expect(issues).toEqual([
        expect.objectContaining({
          code: 'profile-reference-unavailable',
          severity: 'information',
          path: 'Organization.meta',
          details: expect.objectContaining({
            validationComplete: false,
            validationStatus: 'incomplete',
            cause: 'dependency-missing',
          }),
        }),
      ]);
    });
  });
});

describe("datatype-invariant-evaluator", () => {
  function datatypeSd(
    type: string,
    elements: Array<Record<string, unknown>>,
  ): StructureDefinition {
    return {
      resourceType: 'StructureDefinition',
      url: `http://hl7.org/fhir/StructureDefinition/${type}`,
      name: type,
      status: 'active',
      kind: 'complex-type',
      abstract: false,
      type,
      snapshot: { element: [{ path: type }, ...elements] as never },
    } as StructureDefinition;
  }

  const rangeSd = datatypeSd('Range', [
    {
      path: 'Range',
      constraint: [{
        key: 'rng-2',
        severity: 'error',
        human: 'If present, low SHALL have a lower value than high',
        expression: 'low.empty() or high.empty() or (low <= high)',
      }],
    },
    { path: 'Range.low', min: 0, max: '1', type: [{ code: 'Quantity' }] },
    { path: 'Range.high', min: 0, max: '1', type: [{ code: 'Quantity' }] },
  ]);

  const quantitySd = datatypeSd('Quantity', [
    {
      path: 'Quantity',
      constraint: [{
        key: 'qty-3',
        severity: 'error',
        human: 'If a code for the unit is present, the system SHALL also be present',
        expression: 'code.empty() or system.exists()',
      }],
    },
    { path: 'Quantity.value', min: 0, max: '1', type: [{ code: 'decimal' }] },
    { path: 'Quantity.system', min: 0, max: '1', type: [{ code: 'uri' }] },
    { path: 'Quantity.code', min: 0, max: '1', type: [{ code: 'code' }] },
  ]);

  const ratioSd = datatypeSd('Ratio', [
    {
      path: 'Ratio',
      constraint: [{
        key: 'rat-1',
        severity: 'error',
        human: 'Numerator and denominator SHALL both be present, or both are absent. If both are absent, there SHALL be some extension present',
        expression: '(numerator.empty() xor denominator.exists()) and (numerator.exists() or extension.exists())',
      }],
    },
    { path: 'Ratio.numerator', min: 0, max: '1', type: [{ code: 'Quantity' }] },
    { path: 'Ratio.denominator', min: 0, max: '1', type: [{ code: 'Quantity' }] },
  ]);

  const timingSd = datatypeSd('Timing', [
    { path: 'Timing.event', min: 0, max: '*', type: [{ code: 'dateTime' }] },
    {
      path: 'Timing.repeat',
      min: 0,
      max: '1',
      type: [{ code: 'Element' }],
      constraint: [{
        key: 'tim-1',
        severity: 'error',
        human: 'if there\'s a duration, there needs to be duration units',
        expression: 'duration.empty() or durationUnit.exists()',
      }],
    },
  ]);

  function loaderFor(definitions: StructureDefinition[]) {
    return {
      loadProfile: vi.fn().mockImplementation(async (url: string) => (
        definitions.find(sd => sd.url === url) ?? null
      )),
    };
  }

  function invariantIssues(issues: Array<{ code: string; details?: unknown }>, key: string) {
    return issues.filter(issue =>
      issue.code === 'profile-constraint-violation' &&
      (issue.details as { constraintKey?: string } | undefined)?.constraintKey === key,
    );
  }

  describe('DatatypeInvariantEvaluator through ComplexTypeValidator', () => {
    it('reports rng-2 when Range.low exceeds Range.high', async () => {
      const validator = new ComplexTypeValidator(loaderFor([rangeSd, quantitySd]) as never);
      const issues = await validator.validateComplexTypeSubElements(
        {
          low: { value: 10, system: 'http://unitsofmeasure.org', code: 'mg' },
          high: { value: 2, system: 'http://unitsofmeasure.org', code: 'mg' },
        },
        { path: 'Observation.valueRange', type: [{ code: 'Range' }] },
        'Observation.valueRange',
        'http://hl7.org/fhir/StructureDefinition/Observation',
      );

      const violations = invariantIssues(issues, 'rng-2');
      expect(violations).toHaveLength(1);
      expect(violations[0]).toMatchObject({
        severity: 'error',
        path: 'Observation.valueRange',
        // rng-2 is answered by the dedicated bounds check rather than the
        // generic FHIRPath path, so the message names the two values.
        message: expect.stringContaining('is greater than Range.high'),
      });
    });

    it('passes rng-2 for an ordered Range', async () => {
      const validator = new ComplexTypeValidator(loaderFor([rangeSd, quantitySd]) as never);
      const issues = await validator.validateComplexTypeSubElements(
        {
          low: { value: 1, system: 'http://unitsofmeasure.org', code: 'mg' },
          high: { value: 2, system: 'http://unitsofmeasure.org', code: 'mg' },
        },
        { path: 'Observation.valueRange', type: [{ code: 'Range' }] },
        'Observation.valueRange',
        'http://hl7.org/fhir/StructureDefinition/Observation',
      );

      expect(invariantIssues(issues, 'rng-2')).toHaveLength(0);
    });

    it('reports qty-3 when a Quantity has a code but no system', async () => {
      const validator = new ComplexTypeValidator(loaderFor([quantitySd]) as never);
      const issues = await validator.validateComplexTypeSubElements(
        { value: 5, code: 'mg' },
        { path: 'Observation.valueQuantity', type: [{ code: 'Quantity' }] },
        'Observation.valueQuantity',
        'http://hl7.org/fhir/StructureDefinition/Observation',
      );

      expect(invariantIssues(issues, 'qty-3')).toHaveLength(1);
    });

    it('reports qty-3 on a nested Quantity inside a Range', async () => {
      const validator = new ComplexTypeValidator(loaderFor([rangeSd, quantitySd]) as never);
      const issues = await validator.validateComplexTypeSubElements(
        { low: { value: 1, code: 'mg' } },
        { path: 'Observation.valueRange', type: [{ code: 'Range' }] },
        'Observation.valueRange',
        'http://hl7.org/fhir/StructureDefinition/Observation',
      );

      const violations = invariantIssues(issues, 'qty-3');
      expect(violations).toHaveLength(1);
      expect(violations[0].path).toBe('Observation.valueRange.low');
    });

    it('reports rat-1 when only a numerator is present', async () => {
      const validator = new ComplexTypeValidator(loaderFor([ratioSd, quantitySd]) as never);
      const issues = await validator.validateComplexTypeSubElements(
        { numerator: { value: 1 } },
        { path: 'Observation.valueRatio', type: [{ code: 'Ratio' }] },
        'Observation.valueRatio',
        'http://hl7.org/fhir/StructureDefinition/Observation',
      );

      expect(invariantIssues(issues, 'rat-1')).toHaveLength(1);
    });

    it('evaluates nested-element constraints such as tim-1 on Timing.repeat', async () => {
      const elementSd = datatypeSd('Element', []);
      const validator = new ComplexTypeValidator(loaderFor([timingSd, elementSd]) as never);
      const issues = await validator.validateComplexTypeSubElements(
        { repeat: { duration: 2 } },
        { path: 'MedicationRequest.dosageInstruction.timing', type: [{ code: 'Timing' }] },
        'MedicationRequest.dosageInstruction[0].timing',
        'http://hl7.org/fhir/StructureDefinition/MedicationRequest',
      );

      const violations = invariantIssues(issues, 'tim-1');
      expect(violations).toHaveLength(1);
      expect(violations[0].path).toBe('MedicationRequest.dosageInstruction[0].timing.repeat');
    });
  });

  describe('DatatypeInvariantEvaluator ownership and exclusions', () => {
    const evaluate = (structureDef: StructureDefinition, value: Record<string, unknown>) =>
      new DatatypeInvariantEvaluator().evaluate({
        value,
        structureDef,
        basePath: 'Observation.component[0].valueX',
        profileUrl: '',
        fhirVersion: 'R4',
      });

    it('leaves per-1 to the dedicated Period reporter', () => {
      const periodSd = datatypeSd('Period', [{
        path: 'Period',
        constraint: [{
          key: 'per-1',
          severity: 'error',
          human: 'If present, start SHALL have a lower value than end',
          expression: 'start.hasValue().not() or end.hasValue().not() or (start <= end)',
        }],
      }]);

      expect(evaluate(periodSd, { start: '2024-02-01', end: '2024-01-01' })).toHaveLength(0);
    });

    it('leaves att-1 to the attachment validator', () => {
      const attachmentSd = datatypeSd('Attachment', [{
        path: 'Attachment',
        constraint: [{
          key: 'att-1',
          severity: 'error',
          human: 'If the Attachment has data, it SHALL have a contentType',
          expression: 'data.empty() or contentType.exists()',
        }],
      }]);

      expect(evaluate(attachmentSd, { data: 'AAAA' })).toHaveLength(0);
    });

    it('leaves txt-1 and txt-2 to NarrativeValidator on root and Composition.section text', () => {
      const narrativeSd = datatypeSd('Narrative', [{
        path: 'Narrative.div',
        constraint: [
          {
            key: 'txt-1',
            severity: 'error',
            human: 'The narrative SHALL contain only basic html',
            expression: 'htmlChecks()',
          },
          {
            key: 'txt-2',
            severity: 'error',
            human: 'The narrative SHALL have some non-whitespace content',
            expression: 'htmlChecks()',
          },
        ],
      }]);

      for (const basePath of ['Patient.text', 'Composition.section[0].text', 'Composition.section[0].section[1].text']) {
        const issues = new DatatypeInvariantEvaluator().evaluate({
          value: { status: 'generated', div: '<div/>' },
          structureDef: narrativeSd,
          basePath,
          profileUrl: '',
          fhirVersion: 'R4',
        });
        expect(issues).toHaveLength(0);
      }
    });

    it('evaluates txt-1 and txt-2 independently on non-owned nested Narratives', () => {
      const narrativeSd = datatypeSd('Narrative', [{
        path: 'Narrative.div',
        constraint: [
          {
            key: 'txt-1',
            severity: 'error',
            human: 'The narrative SHALL contain only basic html',
            expression: 'htmlChecks()',
          },
          {
            key: 'txt-2',
            severity: 'error',
            human: 'The narrative SHALL have some non-whitespace content',
            expression: 'htmlChecks()',
          },
        ],
      }]);
      const evalNested = (div: string) => new DatatypeInvariantEvaluator().evaluate({
        value: { status: 'generated', div },
        structureDef: narrativeSd,
        basePath: 'EvidenceReport.section[0].text',
        profileUrl: '',
        fhirVersion: 'R5',
      });

      expect(evalNested('<div xmlns="http://www.w3.org/1999/xhtml"><p>Valid summary</p></div>')).toHaveLength(0);

      const scriptIssues = evalNested('<div xmlns="http://www.w3.org/1999/xhtml"><script>alert(1)</script></div>');
      expect(scriptIssues.map(i => (i.details as { constraintKey?: string })?.constraintKey)).toEqual(['txt-1']);

      const emptyIssues = evalNested('<div xmlns="http://www.w3.org/1999/xhtml">   </div>');
      expect(emptyIssues.map(i => (i.details as { constraintKey?: string })?.constraintKey)).toEqual(['txt-2']);
    });

    it('evaluates R5 lowBoundary() and highBoundary() on Quantity in datatype constraints', () => {
      const customRangeSd = datatypeSd('Range', [
        {
          path: 'Range',
          constraint: [{
            key: 'custom-rng-boundary',
            severity: 'error',
            human: 'low boundary must not exceed high boundary',
            expression: 'low.empty() or high.empty() or (low.lowBoundary() <= high.highBoundary())',
          }],
        },
        { path: 'Range.low', min: 0, max: '1', type: [{ code: 'Quantity' }] },
        { path: 'Range.high', min: 0, max: '1', type: [{ code: 'Quantity' }] },
      ]);
      const evalR5 = (value: Record<string, unknown>) => new DatatypeInvariantEvaluator().evaluate({
        value,
        structureDef: customRangeSd,
        basePath: 'Observation.valueRange',
        profileUrl: '',
        fhirVersion: 'R5',
      });

      // Precision intervals touch: 1.5 -> [1.45, 1.55], 1.4 -> [1.35, 1.45]
      expect(evalR5({
        low: { value: 1.5, system: 'http://unitsofmeasure.org', code: 'mg' },
        high: { value: 1.4, system: 'http://unitsofmeasure.org', code: 'mg' },
      })).toHaveLength(0);

      // Inverted beyond precision boundary: 1.5 lowBoundary (1.45) > 1.3 highBoundary (1.35)
      expect(evalR5({
        low: { value: 1.5, system: 'http://unitsofmeasure.org', code: 'mg' },
        high: { value: 1.3, system: 'http://unitsofmeasure.org', code: 'mg' },
      })).toHaveLength(1);

      // Cross-unit UCUM conversion: 5000 mg > 1 g
      expect(evalR5({
        low: { value: 5000, system: 'http://unitsofmeasure.org', code: 'mg' },
        high: { value: 1, system: 'http://unitsofmeasure.org', code: 'g' },
      })).toHaveLength(1);

      // Cross-unit UCUM conversion valid: 500 mg <= 1 g
      expect(evalR5({
        low: { value: 500, system: 'http://unitsofmeasure.org', code: 'mg' },
        high: { value: 1, system: 'http://unitsofmeasure.org', code: 'g' },
      })).toHaveLength(0);
    });

    it('evaluates constraints declared on [x] choice elements with concrete type context', () => {
      const xhtmlExtensionSd = datatypeSd('Extension', [
        {
          path: 'Extension.value[x]',
          type: [{ code: 'string' }],
          constraint: [{
            key: 'xhtml-ext-1',
            severity: 'error',
            human: 'string value must be valid XHTML fragment',
            expression: 'htmlChecks()',
          }],
        },
      ]);

      expect(evaluate(xhtmlExtensionSd, { url: 'http://example.org/ext', valueString: '<p>Hello</p>' })).toHaveLength(0);

      const badHtml = evaluate(xhtmlExtensionSd, { url: 'http://example.org/ext', valueString: '<script>x()</script>' });
      expect(badHtml).toHaveLength(1);
      expect(badHtml[0].path).toBe('Observation.component[0].valueX.valueString');
      expect(badHtml[0].details).toMatchObject({ constraintKey: 'xhtml-ext-1' });

      const timingChoiceSd = datatypeSd('Timing', [
        { path: 'Timing.repeat', min: 0, max: '1', type: [{ code: 'Element' }] },
        {
          path: 'Timing.repeat.bounds[x]',
          type: [{ code: 'Duration' }, { code: 'Range' }, { code: 'Period' }],
          constraint: [{
            key: 'bounds-check',
            severity: 'error',
            human: 'bounds low must not exceed high when Range',
            expression: 'low.empty() or high.empty() or (low <= high)',
          }],
        },
      ]);

      expect(evaluate(timingChoiceSd, {
        repeat: {
          boundsRange: {
            low: { value: 500, system: 'http://unitsofmeasure.org', code: 'mg' },
            high: { value: 1, system: 'http://unitsofmeasure.org', code: 'g' },
          },
        },
      })).toHaveLength(0);

      const badBounds = evaluate(timingChoiceSd, {
        repeat: {
          boundsRange: {
            low: { value: 5000, system: 'http://unitsofmeasure.org', code: 'mg' },
            high: { value: 1, system: 'http://unitsofmeasure.org', code: 'g' },
          },
        },
      });
      expect(badBounds).toHaveLength(1);
      expect(badBounds[0].path).toBe('Observation.component[0].valueX.repeat.boundsRange');
      expect(badBounds[0].details).toMatchObject({ constraintKey: 'bounds-check' });
    });

    it('evaluates warning-severity rows as profile-constraint-warning', () => {
      const warnSd = datatypeSd('Range', [{
        path: 'Range',
        constraint: [{
          key: 'rng-x',
          severity: 'warning',
          human: 'advisory only',
          expression: 'false',
        }],
      }]);

      const issues = evaluate(warnSd, { low: { value: 1 } });
      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({
        code: 'profile-constraint-warning',
        severity: 'warning',
        ruleId: 'rng-x',
      });
    });

    it('treats evaluation errors as unevaluated instead of failing', () => {
      const brokenSd = datatypeSd('Range', [{
        path: 'Range',
        constraint: [{
          key: 'rng-broken',
          severity: 'error',
          human: 'broken expression',
          expression: 'this is not fhirpath((',
        }],
      }]);

      expect(evaluate(brokenSd, { low: { value: 1 } })).toHaveLength(0);
    });

    it('evaluates R5 sdd-1 with the R5 model', () => {
      const sampledDataSd = datatypeSd('SampledData', [{
        path: 'SampledData',
        constraint: [{
          key: 'sdd-1',
          severity: 'error',
          human: 'A SampledData SHALL have either an interval or offsets but not both',
          expression: 'interval.exists().not() xor offsets.exists().not()',
        }],
      }]);
      const issues = new DatatypeInvariantEvaluator().evaluate({
        value: { interval: 1, offsets: '1 2 3' },
        structureDef: sampledDataSd,
        basePath: 'Observation.valueSampledData',
        profileUrl: '',
        fhirVersion: 'R5',
      });

      expect(issues).toHaveLength(1);
      expect(issues[0].details).toMatchObject({ constraintKey: 'sdd-1' });
    });
  });
});

describe("structure-definition-meta-rules", () => {
  function makeLoader(defs: Record<string, StructureDefinition>): StructureDefinitionLoader {
    const byUrl = new Map<string, StructureDefinition>(Object.entries(defs));
    return {
      loadProfile: async (url: string) => byUrl.get(url) ?? byUrl.get(url.split('|')[0] ?? url) ?? null,
      loadReferencedProfile: async (url: string) => byUrl.get(url) ?? byUrl.get(url.split('|')[0] ?? url) ?? null,
    } as unknown as StructureDefinitionLoader;
  }

  describe('StructureDefinition meta-validation rules', () => {
    const coreBase: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'http://hl7.org/fhir/StructureDefinition/Base',
      name: 'Base',
      status: 'active',
      kind: 'complex-type',
      abstract: true,
      type: 'Base',
      snapshot: { element: [{ id: 'Base', path: 'Base' }] },
    };
    const coreElement: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'http://hl7.org/fhir/StructureDefinition/Element',
      name: 'Element',
      status: 'active',
      kind: 'complex-type',
      abstract: true,
      type: 'Element',
      baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Base',
      snapshot: {
        element: [
          {
            id: 'Element',
            path: 'Element',
            constraint: [{ key: 'ele-1', severity: 'error', human: 'ele-1', expression: 'hasValue() or (children().count() > id.count())' }],
          },
          { id: 'Element.id', path: 'Element.id', type: [{ code: 'string' }] },
          { id: 'Element.extension', path: 'Element.extension', type: [{ code: 'Extension' }] },
        ],
      },
    };
    const codeableConcept: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'http://hl7.org/fhir/StructureDefinition/CodeableConcept',
      name: 'CodeableConcept',
      status: 'active',
      kind: 'complex-type',
      abstract: false,
      type: 'CodeableConcept',
      baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Element',
      snapshot: { element: [{ id: 'CodeableConcept', path: 'CodeableConcept', isModifier: false }] },
    };
    const codingSd: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'http://hl7.org/fhir/StructureDefinition/Coding',
      name: 'Coding',
      status: 'active',
      kind: 'complex-type',
      abstract: false,
      type: 'Coding',
      baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Element',
      snapshot: {
        element: [
          { id: 'Coding', path: 'Coding' },
          { id: 'Coding.system', path: 'Coding.system', type: [{ code: 'uri' }] },
          { id: 'Coding.code', path: 'Coding.code', type: [{ code: 'code' }] },
        ],
      },
    };
    const quantitySd: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'http://hl7.org/fhir/StructureDefinition/Quantity',
      name: 'Quantity',
      status: 'active',
      kind: 'complex-type',
      abstract: false,
      type: 'Quantity',
      baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Element',
      snapshot: {
        element: [
          { id: 'Quantity', path: 'Quantity' },
          { id: 'Quantity.unit', path: 'Quantity.unit', type: [{ code: 'string' }] },
        ],
      },
    };
    const stringSd: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'http://hl7.org/fhir/StructureDefinition/string',
      name: 'string',
      status: 'active',
      kind: 'primitive-type',
      abstract: false,
      type: 'string',
      baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Element',
      snapshot: {
        element: [
          { id: 'string', path: 'string' },
          { id: 'string.value', path: 'string.value' },
        ],
      },
    };
    const backboneSd: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'http://hl7.org/fhir/StructureDefinition/BackboneElement',
      name: 'BackboneElement',
      status: 'active',
      kind: 'complex-type',
      abstract: true,
      type: 'BackboneElement',
    };
    const identifierSd: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'http://hl7.org/fhir/StructureDefinition/Identifier',
      version: '5.0.0',
      name: 'Identifier',
      status: 'active',
      kind: 'complex-type',
      abstract: false,
      type: 'Identifier',
      snapshot: {
        element: [
          {
            id: 'Identifier',
            path: 'Identifier',
            constraint: [{ key: 'ident-1', severity: 'warning', human: 'ident-1', expression: 'value.exists()' }],
          },
        ],
      },
    };
    const patientSd: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'http://hl7.org/fhir/StructureDefinition/Patient',
      version: '5.0.0',
      name: 'Patient',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'Patient',
      snapshot: {
        element: [
          {
            id: 'Patient',
            path: 'Patient',
            constraint: [
              { key: 'dom-2', severity: 'error', human: 'dom-2', expression: 'contained.contained.empty()' },
              { key: 'dom-3', severity: 'error', human: 'dom-3', expression: 'contained.exists()' },
            ],
          },
          { id: 'Patient.identifier', path: 'Patient.identifier', type: [{ code: 'Identifier' }] },
          { id: 'Patient.name', path: 'Patient.name', type: [{ code: 'HumanName' }] },
          { id: 'Patient.telecom', path: 'Patient.telecom', type: [{ code: 'ContactPoint' }] },
          { id: 'Patient.address', path: 'Patient.address', type: [{ code: 'Address' }] },
        ],
      },
    };

    it('rejects forbidden profile/root properties while allowing valid logical-model root properties (Fix #84)', async () => {
      const loader = makeLoader({ 'http://hl7.org/fhir/StructureDefinition/CodeableConcept': codeableConcept });

      const rootProfileIssues = await validateSdElementProperties({
        resourceType: 'StructureDefinition',
        url: 'http://example.org/sd-root-profile',
        name: 'SdRootProfile',
        status: 'draft',
        kind: 'complex-type',
        abstract: false,
        type: 'CodeableConcept',
        baseDefinition: 'http://hl7.org/fhir/StructureDefinition/CodeableConcept',
        derivation: 'constraint',
        differential: {
          element: [{
            path: 'CodeableConcept',
            contentReference: '#CodeableConcept',
            meaningWhenMissing: 'means nothing',
            orderMeaning: 'ordered',
            condition: ['ele-1'],
            isModifier: true,
            isModifierReason: 'because',
            isSummary: true,
          }],
        },
        snapshot: {
          element: [{ path: 'Patient.active', meaningWhenMissing: 'inherited snapshot property should be ignored' }],
        },
      }, 'R5', loader);

      expect(rootProfileIssues.map(i => i.code)).toEqual([
        'sd-profile-meaning-when-missing',
        'sd-root-property-content-reference',
        'sd-root-property-condition',
        'sd-root-property-order-meaning',
        'sd-root-property-is-modifier',
        'sd-root-property-is-modifier-reason',
        'sd-root-property-is-summary',
      ]);
      expect(mapToHl7IssueType('sd-profile-meaning-when-missing')).toBe('not-found');
      expect(mapToHl7IssueType('sd-root-property-order-meaning')).toBe('invalid');

      const rootLogicalIssues = await validateSdElementProperties({
        resourceType: 'StructureDefinition',
        url: 'http://example.org/sd-root-logical',
        name: 'SdRootLogical',
        status: 'draft',
        kind: 'logical',
        abstract: false,
        type: 'RootTestLogical',
        derivation: 'specialization',
        differential: {
          element: [{
            path: 'RootTestLogical',
            contentReference: '#RootTestLogical',
            meaningWhenMissing: 'allowed in logical',
            orderMeaning: 'allowed in logical',
            condition: ['ele-1'],
            isModifier: true,
            isModifierReason: 'allowed in logical',
            isSummary: true,
          }],
        },
      }, 'R5', loader);
      expect(rootLogicalIssues.map(i => i.code)).toEqual([
        'sd-root-property-content-reference',
        'sd-root-property-condition',
      ]);

      const extensionBase: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://hl7.org/fhir/StructureDefinition/Extension',
        name: 'Extension',
        status: 'active',
        kind: 'complex-type',
        abstract: false,
        type: 'Extension',
        snapshot: { element: [{ id: 'Extension', path: 'Extension', isModifier: false }] },
      };
      const extLoader = makeLoader({
        'http://hl7.org/fhir/StructureDefinition/Extension': extensionBase,
      });
      const modifierExtensionIssues = await validateSdElementProperties({
        resourceType: 'StructureDefinition',
        url: 'http://example.org/sd-root-extension',
        name: 'SdRootExtension',
        status: 'draft',
        kind: 'complex-type',
        abstract: false,
        type: 'Extension',
        baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Extension',
        derivation: 'constraint',
        differential: {
          element: [{
            path: 'Extension',
            meaningWhenMissing: 'the default applies',
            isModifier: true,
            isModifierReason: 'because the root says so',
          }],
        },
      }, 'R5', extLoader);
      expect(modifierExtensionIssues).toEqual([]);
    });

    it('checks concrete vs abstract parent element types in logical models and specializations (Fix #85)', async () => {
      const childTypeTarget: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/ChildTypeTarget',
        name: 'ChildTypeTarget',
        status: 'draft',
        kind: 'logical',
        abstract: false,
        type: 'http://example.org/ChildTypeTarget',
        baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Base',
        derivation: 'specialization',
        differential: {
          element: [
            { path: 'ChildTypeTarget' },
            { path: 'ChildTypeTarget.name', type: [{ code: 'string' }] },
          ],
        },
      };
      const loader = makeLoader({
        'http://hl7.org/fhir/StructureDefinition/Base': coreBase,
        'http://hl7.org/fhir/StructureDefinition/Element': coreElement,
        'http://hl7.org/fhir/StructureDefinition/Coding': codingSd,
        'http://hl7.org/fhir/StructureDefinition/Quantity': quantitySd,
        'http://hl7.org/fhir/StructureDefinition/string': stringSd,
        'http://hl7.org/fhir/StructureDefinition/BackboneElement': backboneSd,
        'http://example.org/ChildTypeTarget': childTypeTarget,
      });

      const issues = await validateSdChildElementTypes({
        resourceType: 'StructureDefinition',
        url: 'http://example.org/ChildType',
        name: 'ChildType',
        status: 'draft',
        kind: 'logical',
        abstract: false,
        type: 'http://example.org/ChildType',
        derivation: 'specialization',
        differential: {
          element: [
            { path: 'ChildType' },
            { path: 'ChildType.group', type: [{ code: 'BackboneElement' }] },
            { path: 'ChildType.group.anything', type: [{ code: 'string' }] },
            { path: 'ChildType.code', type: [{ code: 'Coding' }] },
            { path: 'ChildType.code.system' },
            { path: 'ChildType.code.priority', type: [{ code: 'integer' }] },
            { path: 'ChildType.value[x]', type: [{ code: 'Quantity' }, { code: 'string' }] },
            { path: 'ChildType.value[x].extension' },
            { path: 'ChildType.value[x].unit' },
            { path: 'ChildType.other', type: [{ code: 'http://example.org/ChildTypeTarget' }] },
            { path: 'ChildType.other.name' },
            { path: 'ChildType.other.bogus', type: [{ code: 'string' }] },
          ],
        },
      }, 'R5', loader);

      expect(issues.map(i => [i.path, i.code])).toEqual([
        ['StructureDefinition.differential.element[5]', 'sd-concrete-parent-unknown-child'],
        ['StructureDefinition.differential.element[8]', 'sd-concrete-parent-unknown-child'],
        ['StructureDefinition.differential.element[11]', 'sd-concrete-parent-unknown-child'],
      ]);
      expect(issues[0].message).toContain('ChildType.code.priority');
      expect(issues[1].message).toContain('type string of its parent element ChildType.value[x]');
      expect(issues[2].message).toContain('ChildTypeTarget');
      expect(mapToHl7IssueType('sd-concrete-parent-unknown-child')).toBe('invalid');
    });

    it('detects constraint key expression conflicts and validates imposed constraint sources (Fix #86)', async () => {
      const imposeTarget: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/impose-target',
        name: 'ImposeTarget',
        status: 'draft',
        kind: 'resource',
        abstract: false,
        type: 'Patient',
        differential: {
          element: [
            {
              path: 'Patient.identifier',
              constraint: [{ key: 'imp-1', severity: 'error', human: 'sys', expression: 'system.exists()', source: 'http://example.org/impose-target' }],
            },
            {
              path: 'Patient.address',
              constraint: [{ key: 'imp-3', severity: 'error', human: 'country', expression: 'country.exists()', source: 'http://example.org/impose-target' }],
            },
          ],
        },
      };
      const loader = makeLoader({
        'http://hl7.org/fhir/StructureDefinition/Patient': patientSd,
        'http://hl7.org/fhir/StructureDefinition/Identifier': identifierSd,
        'http://hl7.org/fhir/StructureDefinition/Element': coreElement,
        'http://example.org/impose-target': imposeTarget,
      });

      const dupIssues = await validateSdConstraints({
        resourceType: 'StructureDefinition',
        url: 'http://example.org/profile-multiple-inv',
        name: 'ProfileMultipleInv',
        status: 'draft',
        kind: 'resource',
        abstract: false,
        type: 'Patient',
        baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Patient',
        derivation: 'constraint',
        differential: {
          element: [
            {
              path: 'Patient',
              constraint: [
                { key: 'dom-2', severity: 'error', human: 'copied', expression: 'contained.contained.empty()' },
                { key: 'dom-3', severity: 'error', human: 'changed', expression: 'contained.something()' },
              ],
            },
            {
              path: 'Patient.identifier',
              constraint: [
                {
                  key: 'ele-1',
                  severity: 'error',
                  human: 'copied',
                  expression: 'hasValue() or (children().count() > id.count())',
                  source: 'http://example.org/profile-multiple-inv',
                },
                {
                  key: 'ident-1',
                  severity: 'warning',
                  human: 'changed',
                  expression: 'value.exists() and value.hasValue()',
                  source: 'http://example.org/profile-multiple-inv',
                },
              ],
            },
            {
              path: 'Patient.name',
              constraint: [{ key: 'e-1', severity: 'warning', human: 'first', expression: 'family.exists()' }],
            },
            {
              path: 'Patient.address',
              constraint: [{ key: 'e-1', severity: 'warning', human: 'second', expression: 'country.exists()' }],
            },
          ],
        },
      }, 'R5', loader);

      expect(dupIssues.map(i => [i.path, i.code])).toEqual([
        ['StructureDefinition.differential.element[0].constraint[1]', 'sd-constraint-key-conflict'],
        ['StructureDefinition.differential.element[1].constraint[1]', 'sd-constraint-key-conflict'],
        ['StructureDefinition.differential.element[3].constraint[0]', 'sd-constraint-key-conflict'],
      ]);

      const imposeIssues = await validateSdConstraints({
        resourceType: 'StructureDefinition',
        url: 'http://example.org/impose-source',
        name: 'ImposeSource',
        status: 'draft',
        kind: 'resource',
        abstract: false,
        type: 'Patient',
        baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Patient',
        derivation: 'constraint',
        extension: [
          { url: 'http://hl7.org/fhir/StructureDefinition/structuredefinition-imposeProfile', valueCanonical: 'http://example.org/impose-target' },
          { url: 'http://hl7.org/fhir/StructureDefinition/structuredefinition-imposeProfile', valueCanonical: 'http://example.org/impose-missing' },
        ],
        differential: {
          element: [
            { path: 'Patient.identifier', constraint: [{ key: 'imp-1', severity: 'error', human: 'sys', expression: 'system.exists()', source: 'http://example.org/impose-target' }] },
            { path: 'Patient.name', constraint: [{ key: 'imp-2', severity: 'error', human: 'text', expression: 'text.exists()', source: 'http://example.org/impose-other' }] },
            { path: 'Patient.telecom', constraint: [{ key: 'imp-4', severity: 'error', human: 'sys', expression: 'system.exists()', source: 'http://example.org/impose-missing' }] },
            { path: 'Patient.address', constraint: [{ key: 'imp-3', severity: 'error', human: 'country', expression: 'city.exists()', source: 'http://example.org/impose-target' }] },
          ],
        },
      }, 'R5', loader);

      expect(imposeIssues.map(i => [i.path, i.code, i.severity])).toEqual([
        ['StructureDefinition.differential.element[1].constraint[0]', 'sd-constraint-source-invalid', 'error'],
        ['StructureDefinition.differential.element[2].constraint[0]', 'sd-constraint-impose-source-not-found', 'warning'],
        ['StructureDefinition.differential.element[3].constraint[0]', 'sd-constraint-impose-source-mismatch', 'error'],
      ]);
      expect(mapToHl7IssueType('sd-constraint-key-conflict')).toBe('invalid');
      expect(mapToHl7IssueType('sd-constraint-source-invalid')).toBe('invalid');
      expect(mapToHl7IssueType('sd-constraint-impose-source-not-found')).toBe('not-found');
      expect(mapToHl7IssueType('sd-constraint-impose-source-mismatch')).toBe('invalid');
    });

    it('emits R5+ pattern discriminator deprecation warnings without affecting R4 (Fix #87)', () => {
      const sd: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/pattern-slice',
        name: 'PatternSlice',
        status: 'draft',
        kind: 'resource',
        abstract: false,
        type: 'Patient',
        differential: {
          element: [
            { path: 'Patient' },
            { path: 'Patient.identifier', slicing: { discriminator: [{ type: 'pattern', path: 'type' }], rules: 'open' } },
          ],
        },
      };
      const r5Issues = validateSdSlicingDiscriminators(sd, 'R5');
      expect(r5Issues.map(i => [i.severity, i.path, mapToHl7IssueType(i.code)])).toEqual([
        ['warning', 'StructureDefinition.differential.element[1].slicing.discriminator[0].type', 'business-rule'],
        ['warning', 'StructureDefinition.differential.element[1].slicing.discriminator[0]', 'business-rule'],
      ]);
      expect(validateSdSlicingDiscriminators(sd, 'R4')).toEqual([]);
    });

    it('validates targetProfile narrowing against base profile derivation, imposition, and compliance (Fix #88)', async () => {
      const miDefnBase: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://hl7.org/fhir/test/StructureDefinition/mi-defn-base',
        name: 'BaseDefn',
        status: 'draft',
        kind: 'resource',
        abstract: false,
        type: 'Patient',
        baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Patient',
        derivation: 'constraint',
      };
      const miDefnDerived: StructureDefinition = {
        ...miDefnBase,
        url: 'http://hl7.org/fhir/test/StructureDefinition/mi-defn-derived',
        name: 'DerivedDefn',
        baseDefinition: miDefnBase.url,
      };
      const miDefnImposed: StructureDefinition = {
        ...miDefnBase,
        url: 'http://hl7.org/fhir/test/StructureDefinition/mi-defn-imposed',
        name: 'ImposedDefn',
        extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/structuredefinition-imposeProfile', valueCanonical: miDefnBase.url }],
      };
      const miDefnComplies: StructureDefinition = {
        ...miDefnBase,
        url: 'http://hl7.org/fhir/test/StructureDefinition/mi-defn-complies',
        name: 'CompliesDefn',
        extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/structuredefinition-compliesWithProfile', valueCanonical: miDefnBase.url }],
      };
      const miDefnDistinct: StructureDefinition = {
        ...miDefnBase,
        url: 'http://hl7.org/fhir/test/StructureDefinition/mi-defn-distinct',
        name: 'DistinctDefn',
      };
      const miUseBase: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://hl7.org/fhir/test/StructureDefinition/mi-use-base',
        name: 'UseBase',
        status: 'draft',
        kind: 'resource',
        abstract: false,
        type: 'Observation',
        baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Observation',
        derivation: 'constraint',
        differential: {
          element: [{ path: 'Observation.subject', type: [{ code: 'Reference', targetProfile: [miDefnBase.url] }] }],
        },
      };
      const loader = makeLoader({
        'http://hl7.org/fhir/StructureDefinition/Patient': patientSd,
        [miDefnBase.url]: miDefnBase,
        [miDefnDerived.url]: miDefnDerived,
        [miDefnImposed.url]: miDefnImposed,
        [miDefnComplies.url]: miDefnComplies,
        [miDefnDistinct.url]: miDefnDistinct,
        [miUseBase.url]: miUseBase,
      });

      const makeUseProfile = (targetUrl: string): StructureDefinition => ({
        resourceType: 'StructureDefinition',
        url: 'http://hl7.org/fhir/test/StructureDefinition/mi-use-test',
        name: 'UseTest',
        status: 'draft',
        kind: 'resource',
        abstract: false,
        type: 'Observation',
        baseDefinition: miUseBase.url,
        derivation: 'constraint',
        differential: {
          element: [{ path: 'Observation.subject', type: [{ code: 'Reference', targetProfile: [targetUrl] }] }],
        },
      });

      const distinctIssues = await validateSdTargetProfileNarrowing(makeUseProfile(miDefnDistinct.url), 'R5', loader);
      expect(distinctIssues.map(i => [i.code, i.severity, mapToHl7IssueType(i.code)])).toEqual([
        ['sd-snapshot-error-incompatible-target-profile', 'error', 'exception'],
      ]);
      expect(await validateSdTargetProfileNarrowing(makeUseProfile(miDefnDerived.url), 'R5', loader)).toEqual([]);
      expect(await validateSdTargetProfileNarrowing(makeUseProfile(miDefnImposed.url), 'R5', loader)).toEqual([]);
      expect(await validateSdTargetProfileNarrowing(makeUseProfile(miDefnComplies.url), 'R5', loader)).toEqual([]);
      expect(await validateSdTargetProfileNarrowing(makeUseProfile('http://example.org/unresolved'), 'R5', loader)).toEqual([]);
    });

    it('resolves contained #id StructureDefinition targetProfiles (Fix #89)', async () => {
      const parentProfile: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/patient-contained-org-profile',
        name: 'PatientContainedOrgProfile',
        status: 'draft',
        kind: 'resource',
        abstract: false,
        type: 'Patient',
        contained: [{
          resourceType: 'StructureDefinition',
          id: 'gp',
          url: 'http://example.org/org-gp',
          name: 'OrgGp',
          status: 'draft',
          kind: 'resource',
          abstract: false,
          type: 'Organization',
        }] as never,
        snapshot: {
          element: [{
            id: 'Patient.generalPractitioner',
            path: 'Patient.generalPractitioner',
            type: [{ code: 'Reference', targetProfile: ['#gp'] }],
          }],
        },
      };
      expect(isProfiledCanonical('#gp')).toBe(true);
      const resolved = resolveNormalizedContainedProfile('#gp', parentProfile, parentProfile);
      expect(resolved?.type).toBe('Organization');
      const resolver = await prepareTargetProfileTypes(parentProfile, 'R5', async () => null);
      const refType = parentProfile.snapshot!.element![0].type![0];
      expect(resolver('#gp', refType)).toBe('Organization');
    });
  });
});

describe("structure-definition-obligation-rules", () => {
  function makeStubLoader(defs: Record<string, Partial<StructureDefinition>>): StructureDefinitionLoader {
    return {
      loadProfile: async (url: string) => (defs[url] as StructureDefinition | undefined) ?? null,
      loadReferencedProfile: async (url: string) => (defs[url] as StructureDefinition | undefined) ?? null,
    } as unknown as StructureDefinitionLoader;
  }

  describe('structure-definition-obligation-rules (Fix #56)', () => {
    it('flags disallowed extensions, changed binding strengths, and binding properties on obligation profiles', async () => {
      const loader = makeStubLoader({
        'http://example.org/StructureDefinition/patient-op-base': {
          resourceType: 'StructureDefinition',
          url: 'http://example.org/StructureDefinition/patient-op-base',
          baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Patient',
          snapshot: {
            element: [
              {
                id: 'Patient.maritalStatus',
                path: 'Patient.maritalStatus',
                binding: { strength: 'extensible', valueSet: 'http://hl7.org/fhir/ValueSet/marital-status' },
              },
            ],
          },
        },
      });

      const opProfile = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/patient-op2',
        status: 'draft',
        kind: 'resource',
        abstract: false,
        type: 'Patient',
        baseDefinition: 'http://example.org/StructureDefinition/patient-op-base',
        derivation: 'constraint',
        extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/obligation-profile', valueBoolean: true }],
        differential: {
          element: [
            {
              id: 'Patient.birthDate',
              path: 'Patient.birthDate',
              extension: [{ url: 'http://hl7.org/fhir/tools/StructureDefinition/obligation', valueCode: 'can-send' }],
            },
            {
              id: 'Patient.deceased[x]',
              path: 'Patient.deceased[x]',
              extension: [{ url: 'http://something', valueString: 'something' }],
            },
            {
              id: 'Patient.maritalStatus',
              path: 'Patient.maritalStatus',
              binding: { strength: 'example', description: 'something' },
            },
          ],
        },
      } as unknown as StructureDefinition;

      const issues = await validateSdObligationProfiles(opProfile, 'R4', loader);
      expect(issues.map(i => ({ code: i.code, severity: i.severity, path: i.path, hl7: mapToHl7IssueType(i.code) }))).toEqual([
        {
          code: 'sd-obligation-disallowed-property',
          severity: 'error',
          path: 'StructureDefinition.differential.element[1].extension[0]',
          hl7: 'invalid',
        },
        {
          code: 'sd-obligation-binding-strength-changed',
          severity: 'error',
          path: 'StructureDefinition.differential.element[2].binding.strength',
          hl7: 'invalid',
        },
        {
          code: 'sd-obligation-disallowed-binding-property',
          severity: 'error',
          path: 'StructureDefinition.differential.element[2].binding.description',
          hl7: 'invalid',
        },
      ]);
    });

    it('validates inherit-obligations target markers and matching base definitions', async () => {
      const loader = makeStubLoader({
        'http://example.org/StructureDefinition/op1': {
          resourceType: 'StructureDefinition',
          url: 'http://example.org/StructureDefinition/op1',
          baseDefinition: 'http://example.org/StructureDefinition/patient-op-base',
          extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/obligation-profile', valueBoolean: true }],
        } as Partial<StructureDefinition>,
        'http://example.org/StructureDefinition/not-op': {
          resourceType: 'StructureDefinition',
          url: 'http://example.org/StructureDefinition/not-op',
          baseDefinition: 'http://example.org/StructureDefinition/patient-op-base',
        } as Partial<StructureDefinition>,
        'http://example.org/StructureDefinition/op2a': {
          resourceType: 'StructureDefinition',
          url: 'http://example.org/StructureDefinition/op2a',
          baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Patient',
          extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/obligation-profile', valueBoolean: true }],
        } as Partial<StructureDefinition>,
      });

      const inheriting = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/patient-op3',
        status: 'draft',
        kind: 'resource',
        abstract: false,
        type: 'Patient',
        baseDefinition: 'http://example.org/StructureDefinition/patient-op-base',
        extension: [
          { url: 'http://hl7.org/fhir/StructureDefinition/inherit-obligations', valueCanonical: 'http://example.org/StructureDefinition/op1' },
          { url: 'http://hl7.org/fhir/StructureDefinition/inherit-obligations', valueCanonical: 'http://example.org/StructureDefinition/not-op' },
          { url: 'http://hl7.org/fhir/StructureDefinition/inherit-obligations', valueCanonical: 'http://example.org/StructureDefinition/op2a' },
        ],
      } as unknown as StructureDefinition;

      const issues = await validateSdObligationProfiles(inheriting, 'R4', loader);
      expect(issues.map(i => ({ code: i.code, path: i.path, hl7: mapToHl7IssueType(i.code) }))).toEqual([
        {
          code: 'sd-inherit-obligations-not-obligation-profile',
          path: 'StructureDefinition.extension[1]',
          hl7: 'invalid',
        },
        {
          code: 'sd-inherit-obligations-different-base',
          path: 'StructureDefinition.extension[2]',
          hl7: 'invalid',
        },
      ]);
    });
  });
});

describe("type-validator", () => {
  describe('TypeValidator', () => {
    let validator: TypeValidator;

    beforeEach(() => {
      validator = new TypeValidator();
    });

    describe('Primitive Type Validation', () => {
      it('should validate string values', async () => {
        const types: ElementType[] = [{ code: 'string' }];
        const issues = await validator.validate('hello', types, 'Patient.id');
        expect(issues).toHaveLength(0);
      });

      it('should validate integer values', async () => {
        const types: ElementType[] = [{ code: 'integer' }];
        const issues = await validator.validate(42, types, 'Patient.age');
        expect(issues).toHaveLength(0);
      });

      it('should validate boolean values', async () => {
        const types: ElementType[] = [{ code: 'boolean' }];
        const issues = await validator.validate(true, types, 'Patient.active');
        expect(issues).toHaveLength(0);
      });

      it('should reject mismatched primitive types', async () => {
        const types: ElementType[] = [{ code: 'integer' }];
        const issues = await validator.validate('not-a-number', types, 'Patient.age');
        expect(issues).toHaveLength(1);
        expect(issues[0].code).toBe('structural-primitive-type-mismatch');
        expect(issues[0].resourceType).toBe('Patient');
      });

      it('accepts primitive sidecar-only values resolved from underscore siblings', async () => {
        const patient = {
          _birthDate: {
            extension: [{
              url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason',
              valueCode: 'masked',
            }],
          },
        };
        const sidecar = resolveFhirSegmentValue(patient, 'birthDate');

        const issues = await validator.validate(sidecar, [{ code: 'date' }], 'Patient.birthDate');

        expect(issues).toHaveLength(0);
      });

      it('accepts frozen primitive sidecar-only values resolved from underscore siblings', async () => {
        const patient = {
          _birthDate: Object.freeze({
            extension: [{
              url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason',
              valueCode: 'masked',
            }],
          }),
        };
        const sidecar = resolveFhirSegmentValue(patient, 'birthDate');

        const issues = await validator.validate(sidecar, [{ code: 'date' }], 'Patient.birthDate');

        expect(issues).toHaveLength(0);
      });

      it('still rejects unmarked objects in primitive slots', async () => {
        const issues = await validator.validate(
          { extension: [{ url: 'http://example.org/not-a-sidecar' }] },
          [{ code: 'date' }],
          'Patient.birthDate',
        );

        expect(issues).toHaveLength(1);
        expect(issues[0].code).toBe('structural-primitive-type-mismatch');
      });

      it('reports malformed instant strings as format errors, not type mismatches', async () => {
        const types: ElementType[] = [{ code: 'instant' }];
        const issues = await validator.validate('2026-06-05T09:00:00', types, 'Appointment.start');

        expect(issues).toHaveLength(1);
        expect(issues[0].code).toBe('structural-invalid-format');
        expect(issues[0].resourceType).toBe('Appointment');
        expect(issues[0].message).toContain('timezone');
        expect(issues[0].details).toEqual(expect.objectContaining({
          value: '2026-06-05T09:00:00',
          expectedType: 'instant',
          suggestedValue: '2026-06-05T09:00:00Z',
          fixHint: expect.stringContaining('2026-06-05T09:00:00Z'),
        }));
        expect(issues.some(issue => issue.code === 'structural-type-mismatch')).toBe(false);
      });

      it('reports malformed date strings as format errors, not type mismatches', async () => {
        const types: ElementType[] = [{ code: 'date' }];
        const issues = await validator.validate('2026-02-31', types, 'Patient.birthDate');

        expect(issues).toHaveLength(1);
        expect(issues[0].code).toBe('structural-invalid-format');
        expect(issues.some(issue => issue.code === 'structural-type-mismatch')).toBe(false);
      });

      it('reports malformed time strings as format errors, not type mismatches', async () => {
        const types: ElementType[] = [{ code: 'time' }];
        const issues = await validator.validate('25:61:00', types, 'Observation.effectiveTime');

        expect(issues).toHaveLength(1);
        expect(issues[0].code).toBe('structural-invalid-format');
        expect(issues.some(issue => issue.code === 'structural-type-mismatch')).toBe(false);
      });

      it('reports malformed base64 strings as format errors, not type mismatches', async () => {
        const types: ElementType[] = [{ code: 'base64Binary' }];
        const issues = await validator.validate('not base64!', types, 'Binary.data');

        expect(issues).toContainEqual(expect.objectContaining({
          code: 'structural-invalid-base64-format',
          resourceType: 'Binary',
          severity: 'error',
        }));
        expect(issues).toContainEqual(expect.objectContaining({
          code: 'structural-base64-whitespace',
          resourceType: 'Binary',
          severity: 'warning',
        }));
        expect(issues.some(issue => issue.code === 'structural-type-mismatch')).toBe(false);
      });

      // Core example Binary/example wraps its base64 with spaces.
      it('discourages whitespace in base64 as warning for R4 and R5', async () => {
        const types: ElementType[] = [{ code: 'base64Binary' }];
        const wrapped = 'PFBh cmFt\nZXRl';

        const r4 = await validator.validate(wrapped, types, 'Binary.data');
        const r5 = await validator.validate(wrapped, types, 'Binary.data', undefined, 'R5');

        expect(r4).toEqual([expect.objectContaining({ code: 'structural-base64-whitespace', severity: 'warning' })]);
        expect(r5).toEqual([expect.objectContaining({ code: 'structural-base64-whitespace', severity: 'warning' })]);
        expect(await validator.validate('PFBh cmF', types, 'Binary.data'))
          .toEqual([expect.objectContaining({ code: 'structural-invalid-base64-format' })]);
      });

      it('uses the path resource type for invalid URI format issues', async () => {
        const types: ElementType[] = [{ code: 'uri' }];
        const issues = await validator.validate(
          'test purl ingredient',
          types,
          'Ingredient.identifier.system',
        );

        expect(issues).toHaveLength(1);
        expect(issues[0]).toEqual(expect.objectContaining({
          code: 'structural-invalid-uri',
          resourceType: 'Ingredient',
        }));
      });

      it('redacts invalid base64Binary payloads in issue details and hints while preserving length metadata', async () => {
        const types: ElementType[] = [{ code: 'base64Binary' }];
        const invalidValue = `${'A'.repeat(5000)}!`;
        const issues = await validator.validate(invalidValue, types, 'Media.content.data');

        expect(issues).toHaveLength(1);
        expect(issues[0].code).toBe('structural-invalid-base64-format');

        const details = issues[0].details as Record<string, unknown>;
        expect(details.value).toBeUndefined();
        expect(details.valuePreview).toBeUndefined();
        expect(details.valueLength).toBe(invalidValue.length);
        expect(String(details.fixHint)).not.toContain('AAAA');
        expect(String(details.fixHint)).not.toContain(invalidValue);
      });
    });

    describe('FHIRPath Type System Support', () => {
      it('should validate string with System.String', async () => {
        const types: ElementType[] = [{ code: 'http://hl7.org/fhirpath/System.String' }];
        const issues = await validator.validate('test-value', types, 'Patient.id');
        expect(issues).toHaveLength(0);
      });

      it('should validate integer with System.Integer', async () => {
        const types: ElementType[] = [{ code: 'http://hl7.org/fhirpath/System.Integer' }];
        const issues = await validator.validate(123, types, 'Patient.multipleBirthInteger');
        expect(issues).toHaveLength(0);
      });

      it('should validate boolean with System.Boolean', async () => {
        const types: ElementType[] = [{ code: 'http://hl7.org/fhirpath/System.Boolean' }];
        const issues = await validator.validate(false, types, 'Patient.active');
        expect(issues).toHaveLength(0);
      });

      it('should validate decimal with System.Decimal', async () => {
        const types: ElementType[] = [{ code: 'http://hl7.org/fhirpath/System.Decimal' }];
        const issues = await validator.validate(98.6, types, 'Observation.valueDecimal');
        expect(issues).toHaveLength(0);
      });

      it('should validate dateTime with System.DateTime', async () => {
        const types: ElementType[] = [{ code: 'http://hl7.org/fhirpath/System.DateTime' }];
        const issues = await validator.validate('2025-11-03T19:00:00Z', types, 'Patient.birthDate');
        expect(issues).toHaveLength(0);
      });
    });

    describe('Real-World Bug Fix: Patient.id', () => {
      it('should NOT error when Patient.id is string and type is System.String', async () => {
        // This is the exact scenario from the bug report
        const patientId = '425da12d-6344-408b-b6c9-48123ed10eec';
        const types: ElementType[] = [{ code: 'http://hl7.org/fhirpath/System.String' }];
        
        const issues = await validator.validate(patientId, types, 'Patient.id', 'https://fhir.hl7.org.uk/StructureDefinition/UKCore-Patient');
        
        expect(issues).toHaveLength(0);
      });

      it('should NOT error when identifier.system is uri and type is System.String', async () => {
        const systemUrl = 'https://fhir.nhs.uk/Id/nhs-number';
        const types: ElementType[] = [{ code: 'http://hl7.org/fhirpath/System.String' }];
        
        const issues = await validator.validate(systemUrl, types, 'Patient.identifier.system');
        
        expect(issues).toHaveLength(0);
      });

      it('should still catch actual type mismatches', async () => {
        // String value where integer is expected - should still error
        const types: ElementType[] = [{ code: 'http://hl7.org/fhirpath/System.Integer' }];
        const issues = await validator.validate('not-a-number', types, 'Patient.age');
        
        expect(issues).toHaveLength(1);
        expect(issues[0].code).toBe('structural-primitive-type-mismatch');
      });
    });

    describe('FHIR Primitive Category Equivalence', () => {
      it('should accept id value for string type', async () => {
        // id is string-like, should match string type
        const types: ElementType[] = [{ code: 'string' }];
        const issues = await validator.validate('patient-id-123', types, 'Patient.id');
        expect(issues).toHaveLength(0);
      });

      it('should accept code value for string type', async () => {
        const types: ElementType[] = [{ code: 'string' }];
        const issues = await validator.validate('male', types, 'Patient.gender');
        expect(issues).toHaveLength(0);
      });

      it('should accept positiveInt for integer type', async () => {
        const types: ElementType[] = [{ code: 'integer' }];
        const issues = await validator.validate(5, types, 'Patient.multipleBirthInteger');
        expect(issues).toHaveLength(0);
      });
    });

    describe('Complex Type Validation', () => {
      it('should validate CodeableConcept', async () => {
        const types: ElementType[] = [{ code: 'CodeableConcept' }];
        const codeableConcept = {
          coding: [{ system: 'http://example.com', code: 'test' }]
        };
        const issues = await validator.validate(codeableConcept, types, 'Patient.maritalStatus');
        expect(issues).toHaveLength(0);
      });

      it('should validate Reference', async () => {
        const types: ElementType[] = [{ code: 'Reference' }];
        const reference = { reference: 'Patient/123' };
        const issues = await validator.validate(reference, types, 'Observation.subject');
        expect(issues).toHaveLength(0);
      });

      it('should validate Identifier', async () => {
        const types: ElementType[] = [{ code: 'Identifier' }];
        const identifier = { system: 'http://example.com', value: '123' };
        const issues = await validator.validate(identifier, types, 'Patient.identifier');
        expect(issues).toHaveLength(0);
      });
    });

    describe('Array Validation', () => {
      it('should validate arrays of values', async () => {
        const types: ElementType[] = [{ code: 'string' }];
        const values = ['John', 'Jane', 'Bob'];
        const issues = await validator.validate(values, types, 'Patient.name.given');
        expect(issues).toHaveLength(0);
      });

      it('should detect type mismatch in array elements', async () => {
        const types: ElementType[] = [{ code: 'integer' }];
        const values = [1, 2, 'three', 4];
        const issues = await validator.validate(values, types, 'Patient.multipleBirth');
        
        // Should error on the string element
        expect(issues.length).toBeGreaterThan(0);
        expect(issues.some(i => i.code === 'structural-primitive-type-mismatch')).toBe(true);
      });
    });

    describe('Multiple Allowed Types (Choice Types)', () => {
      it('should accept any matching type from choices', async () => {
        const types: ElementType[] = [
          { code: 'string' },
          { code: 'integer' },
          { code: 'boolean' }
        ];
        
        const stringIssues = await validator.validate('test', types, 'Element.value');
        expect(stringIssues).toHaveLength(0);
        
        const integerIssues = await validator.validate(42, types, 'Element.value');
        expect(integerIssues).toHaveLength(0);
        
        const booleanIssues = await validator.validate(true, types, 'Element.value');
        expect(booleanIssues).toHaveLength(0);
      });

      it('accepts dateTime strings in choice slots and reports format separately', async () => {
        const types: ElementType[] = [
          { code: 'dateTime' },
          { code: 'Period' },
          { code: 'Timing' },
          { code: 'instant' },
        ];

        const issues = await validator.validate(
          '2024-01-01T12:00:00',
          types,
          'Observation.effective[x]'
        );

        expect(issues).toHaveLength(1);
        expect(issues[0].code).toBe('structural-invalid-format');
        expect(issues[0].message).toBe('If a date has a time, it must have a timezone');
        expect(issues[0].details).toEqual(expect.objectContaining({
          value: '2024-01-01T12:00:00',
          suggestedValue: '2024-01-01T12:00:00Z',
          fixHint: expect.stringContaining('timezone'),
        }));
      });

      it('narrows concrete choice paths before primitive string format validation', async () => {
        const types: ElementType[] = [
          { code: 'dateTime' },
          { code: 'Age' },
          { code: 'Period' },
          { code: 'Range' },
          { code: 'string' },
        ];

        const issues = await validator.validate(
          'around April 9, 2013',
          types,
          'Condition.abatementString',
        );

        expect(issues).toHaveLength(0);
      });

      it('prefers dateTime over the overlapping time suffix for concrete choice paths', async () => {
        const types: ElementType[] = [
          { code: 'time' },
          { code: 'dateTime' },
        ];

        const issues = await validator.validate(
          '2020-01-01',
          types,
          'Observation.valueDateTime',
        );

        expect(issues).toHaveLength(0);
      });

      it('suggests adding seconds for dateTime values with hour and minute precision plus timezone', async () => {
        const types: ElementType[] = [{ code: 'dateTime' }];
        const issues = await validator.validate('2021-01-01T09:41Z', types, 'Observation.effective[x]');

        expect(issues).toHaveLength(1);
        expect(issues[0]).toEqual(expect.objectContaining({
          code: 'structural-invalid-format',
          details: expect.objectContaining({
            value: '2021-01-01T09:41Z',
            suggestedValue: '2021-01-01T09:41:00Z',
            fixHint: expect.stringContaining('2021-01-01T09:41:00Z'),
          }),
        }));
      });

      it('should reject if none of the types match', async () => {
        const types: ElementType[] = [
          { code: 'integer' },
          { code: 'boolean' }
        ];
        
        const issues = await validator.validate('string-value', types, 'Element.value');
        expect(issues).toHaveLength(1);
        expect(issues[0].code).toBe('structural-primitive-type-mismatch');
      });

      it('accepts extension-only complex values in choice slots', async () => {
        const types: ElementType[] = [{ code: 'dateTime' }, { code: 'Period' }];
        const value = {
          extension: [{
            url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason',
            valueCode: 'unknown',
          }],
        };

        const issues = await validator.validate(value, types, 'MedicationStatement.effective[x]');

        expect(issues).toHaveLength(0);
      });
    });

    describe('Mixed Type Systems', () => {
      it('should handle mix of FHIR and FHIRPath types', async () => {
        const types: ElementType[] = [
          { code: 'string' },
          { code: 'http://hl7.org/fhirpath/System.Integer' }
        ];

        const stringIssues = await validator.validate('test', types, 'Element.value');
        expect(stringIssues).toHaveLength(0);

        const integerIssues = await validator.validate(123, types, 'Element.value');
        expect(integerIssues).toHaveLength(0);
      });
    });

    describe('Non-polymorphic slot fallback', () => {
      // Regression: FHIR R4 Patient/example has telecom[0] = {use: "home"}.
      // isContactPoint's heuristic rejected this sparse object; getActualType
      // then claimed "HumanName" because isHumanName treated `use` as a
      // HumanName-plausible field. The declared-single-type slot should just
      // trust the schema for plain objects.
      it('accepts a sparse ContactPoint {use: "home"} in a single-type slot', async () => {
        const types: ElementType[] = [{ code: 'ContactPoint' }];
        const issues = await validator.validate({ use: 'home' }, types, 'Patient.telecom[0]');
        expect(issues).toHaveLength(0);
      });

      it('still rejects a string in a declared ContactPoint slot', async () => {
        const types: ElementType[] = [{ code: 'ContactPoint' }];
        const issues = await validator.validate('not-an-object', types, 'Patient.telecom[0]');
        expect(issues).toHaveLength(1);
        expect(issues[0].code).toBe('structural-type-mismatch');
      });

      it('still rejects a primitive type mismatch in a single-type slot', async () => {
        const types: ElementType[] = [{ code: 'integer' }];
        const issues = await validator.validate({ not: 'an-integer' }, types, 'Patient.multipleBirthInteger');
        expect(issues).toHaveLength(1);
        expect(issues[0].code).toBe('structural-primitive-type-mismatch');
      });
    });
  });
});
