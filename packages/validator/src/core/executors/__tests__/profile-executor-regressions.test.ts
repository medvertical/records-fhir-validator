import { describe, expect, it } from 'vitest';
import { findFunctionPathConstraint, hasFunctionPathSegments, resolveFunctionPathValue, splitFunctionPathSegments } from '../profile-nested-slice-function-paths';
import { prepareNestedSliceBindings, resolveNestedSliceParentItems, scopeParentItemsToNestedSlice } from '../profile-nested-slice-scoping';
import { ProfileSlicingValidation } from '../profile-slicing-validation';
import type { StructureDefinition } from '../../structure-definition-types';
import { getValueAtPath } from '../../validation-utils';
import { SlicingValidator } from '../../../validators/slicing-validator';

describe("profile-nested-slice-bindings", () => {
  // CH Lab's CBC slices Observation.component by code: most slices fix a LOINC
  // code, the RDW slice only binds one, and each fixes its own unit.
  const RDW_VALUE_SET = 'http://fhir.ch/ig/ch-lab-report/ValueSet/observation-code-entsvol-ratio';
  const componentSlice = (name: string, code: Record<string, unknown>, unit: string) => [
    { id: `Observation.component:${name}`, path: 'Observation.component', sliceName: name },
    { id: `Observation.component:${name}.code`, path: 'Observation.component.code', ...code },
    {
      id: `Observation.component:${name}.value[x]`,
      path: 'Observation.component.value[x]',
      slicing: { discriminator: [{ type: 'type', path: '$this' }], rules: 'closed' },
    },
    {
      id: `Observation.component:${name}.value[x]:valueQuantity.code`,
      path: 'Observation.component.value[x].code',
      fixedCode: unit,
    },
  ];
  const cbc = {
    resourceType: 'StructureDefinition',
    url: 'http://fhir.ch/ig/ch-lab-report/StructureDefinition/ch-lab-observation-cbc',
    type: 'Observation',
    snapshot: {
      element: [
        { id: 'Observation', path: 'Observation' },
        {
          id: 'Observation.component',
          path: 'Observation.component',
          slicing: { discriminator: [{ type: 'value', path: 'code' }], rules: 'open' },
        },
        ...componentSlice('WhiteBloodCellCount', {
          patternCodeableConcept: { coding: [{ system: 'http://loinc.org', code: '6690-2' }] },
        }, '10*9/L'),
        ...componentSlice('ErythrocyteDistWidth', {
          binding: { strength: 'required', valueSet: RDW_VALUE_SET },
        }, 'fL'),
      ],
    },
  } as unknown as StructureDefinition;
  const whiteCells = { code: { coding: [{ system: 'http://loinc.org', code: '6690-2' }] }, valueQuantity: { code: '10*9/L' } };
  const distWidth = { code: { coding: [{ system: 'http://loinc.org', code: '788-0' }] }, valueQuantity: { code: 'fL' } };
  const rdwTypeSlicing = cbc.snapshot!.element.find(element => element.id === 'Observation.component:ErythrocyteDistWidth.value[x]')!;

  describe('enclosing slices told apart by a required binding', () => {
    it('scopes nested slicing to the components whose code is in the value set', async () => {
      const bindings = await prepareNestedSliceBindings(cbc, async valueSet => (valueSet === RDW_VALUE_SET ? ['http://loinc.org|788-0'] : null));

      expect(scopeParentItemsToNestedSlice([whiteCells, distWidth], rdwTypeSlicing, cbc, bindings)).toEqual([distWidth]);
    });

    it('leaves the slice undecided when the value set cannot be expanded', async () => {
      const bindings = await prepareNestedSliceBindings(cbc, async () => {
        throw new Error('not in any package');
      });

      expect(scopeParentItemsToNestedSlice([whiteCells, distWidth], rdwTypeSlicing, cbc, bindings)).toBeNull();
    });

    it('keeps concurrent terminology contexts separate for the same profile definition', async () => {
      const [first, second] = await Promise.all([
        prepareNestedSliceBindings(cbc, async () => ['http://loinc.org|788-0']),
        prepareNestedSliceBindings(cbc, async () => ['http://loinc.org|6690-2']),
      ]);
      expect(scopeParentItemsToNestedSlice([whiteCells, distWidth], rdwTypeSlicing, cbc, first)).toEqual([distWidth]);
      expect(scopeParentItemsToNestedSlice([whiteCells, distWidth], rdwTypeSlicing, cbc, second)).toEqual([whiteCells]);
    });

    // FR Core slices Practitioner.qualification by code.coding and names each
    // slice only through bound reslices of that coding.
    const TYPE_DIPLOME = 'https://mos.esante.gouv.fr/NOS/JDV_J81-TypeDiplome-RASS/FHIR/JDV-J81-TypeDiplome-RASS|20230526120000';
    const byCoding = { discriminator: [{ type: 'value', path: '$this' }], rules: 'closed' };
    const practitioner = {
      resourceType: 'StructureDefinition',
      url: 'https://hl7.fr/ig/fhir/core/StructureDefinition/fr-core-practitioner',
      type: 'Practitioner',
      snapshot: {
        element: [
          { id: 'Practitioner', path: 'Practitioner' },
          {
            id: 'Practitioner.qualification',
            path: 'Practitioner.qualification',
            slicing: { discriminator: [{ type: 'value', path: 'code.coding' }], rules: 'open' },
          },
          { id: 'Practitioner.qualification:degree', path: 'Practitioner.qualification', sliceName: 'degree' },
          { id: 'Practitioner.qualification:degree.code.coding', path: 'Practitioner.qualification.code.coding', slicing: byCoding },
          {
            id: 'Practitioner.qualification:degree.code.coding:degreeType',
            path: 'Practitioner.qualification.code.coding',
            sliceName: 'degreeType',
            binding: { strength: 'required', valueSet: TYPE_DIPLOME },
          },
        ],
      },
    } as unknown as StructureDefinition;
    const diplome = { system: 'https://mos.esante.gouv.fr/NOS/TRE_R14-TypeDiplome/FHIR/TRE-R14-TypeDiplome', code: 'DE' };
    const categorie = { system: 'https://mos.esante.gouv.fr/NOS/TRE_R09-CategorieProfessionnelle/FHIR/TRE-R09-CategorieProfessionnelle', code: 'C' };
    const codingSlicing = practitioner.snapshot!.element.find(element => element.id === 'Practitioner.qualification:degree.code.coding')!;

    it('reads the binding from the first reslice and matches a single coding only', async () => {
      const bindings = await prepareNestedSliceBindings(practitioner, async valueSet => (valueSet === TYPE_DIPLOME ? [`${diplome.system}|DE`] : null));
      const single = { code: { coding: [diplome] } };
      const twoCodings = { code: { coding: [diplome, { ...diplome, code: 'DE11' }] } };
      const other = { code: { coding: [categorie] } };

      expect(scopeParentItemsToNestedSlice([single, twoCodings, other], codingSlicing, practitioner, bindings)).toEqual([single]);
    });
  });
});

describe("profile-nested-slice-function-paths", () => {
  const CARE_TEAM_SCOPE_URL =
    'http://hl7.org/fhir/us/davinci-pas/StructureDefinition/extension-careTeamClaimScope';
  const DISCRIMINATOR_PATH = `extension('${CARE_TEAM_SCOPE_URL}').value.ofType(boolean)`;

  // PAS profile-claim shape: careTeam re-sliced by a boolean extension value,
  // where the distinguishing fixed lives on the nested extension slice.
  function buildPasCareTeamProfile(): StructureDefinition {
    return {
      resourceType: 'StructureDefinition',
      url: 'http://hl7.org/fhir/us/davinci-pas/StructureDefinition/profile-claim',
      name: 'PASClaim',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'Claim',
      snapshot: {
        element: [
          {
            id: 'Claim.careTeam',
            path: 'Claim.careTeam',
            slicing: {
              discriminator: [{ type: 'value', path: DISCRIMINATOR_PATH }],
              rules: 'open',
            },
          },
          {
            id: 'Claim.careTeam:ItemClaimMember',
            path: 'Claim.careTeam',
            sliceName: 'ItemClaimMember',
          },
          {
            id: 'Claim.careTeam:ItemClaimMember.extension',
            path: 'Claim.careTeam.extension',
            slicing: { discriminator: [{ type: 'value', path: 'url' }], rules: 'open' },
          },
          {
            id: 'Claim.careTeam:ItemClaimMember.extension:careTeamClaimScope',
            path: 'Claim.careTeam.extension',
            sliceName: 'careTeamClaimScope',
            type: [{ code: 'Extension', profile: [CARE_TEAM_SCOPE_URL] }],
          },
          {
            id: 'Claim.careTeam:ItemClaimMember.extension:careTeamClaimScope.url',
            path: 'Claim.careTeam.extension.url',
            fixedUri: CARE_TEAM_SCOPE_URL,
          },
          {
            id: 'Claim.careTeam:ItemClaimMember.extension:careTeamClaimScope.value[x]',
            path: 'Claim.careTeam.extension.value[x]',
            fixedBoolean: false,
          },
        ],
      },
    };
  }

  describe('splitFunctionPathSegments', () => {
    it('keeps dotted URLs inside extension() as one segment', () => {
      expect(splitFunctionPathSegments(DISCRIMINATOR_PATH)).toEqual([
        `extension('${CARE_TEAM_SCOPE_URL}')`,
        'value',
        'ofType(boolean)',
      ]);
    });

    it('detects function segments only when parentheses are present', () => {
      expect(hasFunctionPathSegments(DISCRIMINATOR_PATH)).toBe(true);
      expect(hasFunctionPathSegments('code.coding.system')).toBe(false);
    });
  });

  describe('resolveFunctionPathValue', () => {
    const segments = splitFunctionPathSegments(DISCRIMINATOR_PATH);

    it('resolves the choice value of the URL-matched extension', () => {
      const careTeamEntry = {
        extension: [
          { url: 'http://example.org/other', valueBoolean: false },
          { url: CARE_TEAM_SCOPE_URL, valueBoolean: true },
        ],
        sequence: 1,
      };
      expect(resolveFunctionPathValue(careTeamEntry, segments)).toBe(true);
    });

    it('returns undefined when the discriminating extension is absent', () => {
      expect(resolveFunctionPathValue({ sequence: 1 }, segments)).toBeUndefined();
    });
  });

  describe('findFunctionPathConstraint', () => {
    it('locates the fixed value under the nested extension slice', () => {
      const profile = buildPasCareTeamProfile();
      const parentSlice = profile.snapshot!.element[1];
      const constraint = findFunctionPathConstraint(
        parentSlice,
        splitFunctionPathSegments(DISCRIMINATOR_PATH),
        profile,
      );
      expect(constraint?.id).toBe('Claim.careTeam:ItemClaimMember.extension:careTeamClaimScope.value[x]');
      expect(constraint?.fixedBoolean).toBe(false);
    });

    it('returns undefined when the extension URL does not match any slice', () => {
      const profile = buildPasCareTeamProfile();
      const parentSlice = profile.snapshot!.element[1];
      const constraint = findFunctionPathConstraint(
        parentSlice,
        splitFunctionPathSegments("extension('http://example.org/unrelated').value.ofType(boolean)"),
        profile,
      );
      expect(constraint).toBeUndefined();
    });
  });
});

describe("profile-nested-slice-scoping", () => {
  describe('nested slice scoping', () => {
    it('uses all parent discriminators when fixed values live below a child slice label', () => {
      const systolic = { code: { coding: [{ system: 'http://loinc.org', code: '8480-6' }] } };
      const diastolic = { code: { coding: [{ system: 'http://loinc.org', code: '8462-4' }] } };
      const profile: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://hl7.org/fhir/StructureDefinition/bp-test',
        name: 'BloodPressureTest',
        type: 'Observation',
        status: 'active',
        kind: 'resource',
        abstract: false,
        snapshot: {
          element: [
            {
              id: 'Observation.component',
              path: 'Observation.component',
              slicing: {
                discriminator: [
                  { type: 'value', path: 'code.coding.code' },
                  { type: 'value', path: 'code.coding.system' },
                ],
                rules: 'open',
              },
            },
            {
              id: 'Observation.component:SystolicBP',
              path: 'Observation.component',
              sliceName: 'SystolicBP',
            },
            {
              id: 'Observation.component:SystolicBP.code.coding',
              path: 'Observation.component.code.coding',
              slicing: {
                discriminator: [{ type: 'value', path: 'code' }],
                rules: 'open',
              },
            },
            {
              id: 'Observation.component:SystolicBP.code.coding:SBPCode.code',
              path: 'Observation.component.code.coding.code',
              fixedCode: '8480-6',
            },
            {
              id: 'Observation.component:SystolicBP.code.coding:SBPCode.system',
              path: 'Observation.component.code.coding.system',
              fixedUri: 'http://loinc.org',
            },
          ],
        },
      };

      const scoped = resolveNestedSliceParentItems(
        { resourceType: 'Observation', component: [systolic, diastolic] },
        profile.snapshot!.element[2],
        profile,
        getValueAtPath,
      );

      expect(scoped).toEqual([systolic.code]);
    });

    it('unions discriminator constraints when the parent slice reslices the repeat', () => {
      // AU Core blood pressure: SystolicBP fixes code.coding.code once per
      // sub-slice (LOINC 8480-6 + SNOMED 271649006); any of them identifies
      // membership — conflicting values must not disable scoping.
      const systolic = {
        code: {
          coding: [
            { system: 'http://loinc.org', code: '8480-6' },
            { system: 'http://snomed.info/sct', code: '271649006' },
          ],
        },
      };
      const diastolic = {
        code: {
          coding: [
            { system: 'http://loinc.org', code: '8462-4' },
            { system: 'http://snomed.info/sct', code: '271650006' },
          ],
        },
      };
      const profile: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://hl7.org/fhir/StructureDefinition/bp-union-test',
        name: 'BloodPressureUnionTest',
        type: 'Observation',
        status: 'active',
        kind: 'resource',
        abstract: false,
        snapshot: {
          element: [
            {
              id: 'Observation.component',
              path: 'Observation.component',
              slicing: {
                discriminator: [
                  { type: 'value', path: 'code.coding.code' },
                  { type: 'value', path: 'code.coding.system' },
                ],
                rules: 'open',
              },
            },
            {
              id: 'Observation.component:SystolicBP',
              path: 'Observation.component',
              sliceName: 'SystolicBP',
            },
            {
              id: 'Observation.component:SystolicBP.code.coding',
              path: 'Observation.component.code.coding',
              slicing: {
                discriminator: [{ type: 'value', path: 'code' }],
                rules: 'open',
              },
            },
            {
              id: 'Observation.component:SystolicBP.code.coding:SBPCode.code',
              path: 'Observation.component.code.coding.code',
              fixedCode: '8480-6',
            },
            {
              id: 'Observation.component:SystolicBP.code.coding:SBPCode.system',
              path: 'Observation.component.code.coding.system',
              fixedUri: 'http://loinc.org',
            },
            {
              id: 'Observation.component:SystolicBP.code.coding:snomedSBP.code',
              path: 'Observation.component.code.coding.code',
              fixedCode: '271649006',
            },
            {
              id: 'Observation.component:SystolicBP.code.coding:snomedSBP.system',
              path: 'Observation.component.code.coding.system',
              fixedUri: 'http://snomed.info/sct',
            },
          ],
        },
      };

      const scoped = resolveNestedSliceParentItems(
        { resourceType: 'Observation', component: [systolic, diastolic] },
        profile.snapshot!.element[2],
        profile,
        getValueAtPath,
      );

      expect(scoped).toEqual([systolic.code]);
    });

    it('matches discriminator values found after an earlier array entry', () => {
      const matchingCode = {
        coding: [
          { system: 'http://snomed.info/sct', code: 'wrong' },
          { system: 'http://loinc.org', code: '8480-6' },
        ],
      };
      const profile: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://hl7.org/fhir/StructureDefinition/bp-array-test',
        name: 'BloodPressureArrayTest',
        type: 'Observation',
        status: 'active',
        kind: 'resource',
        abstract: false,
        snapshot: {
          element: [
            {
              id: 'Observation.component',
              path: 'Observation.component',
              slicing: {
                discriminator: [
                  { type: 'value', path: 'code.coding.code' },
                  { type: 'value', path: 'code.coding.system' },
                ],
                rules: 'open',
              },
            },
            {
              id: 'Observation.component:SystolicBP',
              path: 'Observation.component',
              sliceName: 'SystolicBP',
            },
            {
              id: 'Observation.component:SystolicBP.code.coding',
              path: 'Observation.component.code.coding',
            },
            {
              id: 'Observation.component:SystolicBP.code.coding:SBPCode.code',
              path: 'Observation.component.code.coding.code',
              fixedCode: '8480-6',
            },
            {
              id: 'Observation.component:SystolicBP.code.coding:SBPCode.system',
              path: 'Observation.component.code.coding.system',
              fixedUri: 'http://loinc.org',
            },
          ],
        },
      };

      const scoped = resolveNestedSliceParentItems(
        { resourceType: 'Observation', component: [{ code: matchingCode }] },
        profile.snapshot!.element[2],
        profile,
        getValueAtPath,
      );

      expect(scoped).toEqual([matchingCode]);
    });

    it('scopes by declared slice type when the parent slicing discriminates by type on $this', () => {
      // Mirrors PHD PhdCompoundObservation: coding is sliced (MdcType, min 1)
      // inside value[x]:valueCodeableConcept; sibling Quantity/string values
      // must stay out of scope or the coding minimum misfires on them.
      const codeableValue = { coding: [{ system: 'urn:iso:std:iso:11073:10101', code: '8417872' }] };
      const profile: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/compound-test',
        name: 'CompoundTest',
        type: 'Observation',
        status: 'active',
        kind: 'resource',
        abstract: false,
        snapshot: {
          element: [
            {
              id: 'Observation.component',
              path: 'Observation.component',
            },
            {
              id: 'Observation.component:measurement',
              path: 'Observation.component',
              sliceName: 'measurement',
            },
            {
              id: 'Observation.component:measurement.value[x]',
              path: 'Observation.component.value[x]',
              slicing: {
                discriminator: [{ type: 'type', path: '$this' }],
                rules: 'open',
              },
            },
            {
              id: 'Observation.component:measurement.value[x]:valueCodeableConcept',
              path: 'Observation.component.value[x]',
              sliceName: 'valueCodeableConcept',
              type: [{ code: 'CodeableConcept' }],
            },
            {
              id: 'Observation.component:measurement.value[x]:valueCodeableConcept.coding',
              path: 'Observation.component.value[x].coding',
              slicing: {
                discriminator: [{ type: 'value', path: 'system' }],
                rules: 'open',
              },
            },
            {
              id: 'Observation.component:measurement.value[x]:valueCodeableConcept.coding:MdcType',
              path: 'Observation.component.value[x].coding',
              sliceName: 'MdcType',
              min: 1,
            },
            {
              id: 'Observation.component:measurement.value[x]:valueCodeableConcept.coding:MdcType.system',
              path: 'Observation.component.value[x].coding.system',
              fixedUri: 'urn:iso:std:iso:11073:10101',
            },
          ],
        },
      };

      const scoped = resolveNestedSliceParentItems(
        {
          resourceType: 'Observation',
          component: [
            { valueQuantity: { value: 6.3, unit: 'mmol/l', system: 'http://unitsofmeasure.org', code: 'mmol/L' } },
            { valueCodeableConcept: codeableValue },
            { valueString: 'Somewhere on the body.' },
          ],
        },
        profile.snapshot!.element[4],
        profile,
        getValueAtPath,
      );

      expect(scoped).toEqual([codeableValue]);
    });

    it('scopes by an extension() function discriminator instead of leaking sibling-slice fixed values', () => {
      const scopeUrl = 'http://hl7.org/fhir/us/davinci-pas/StructureDefinition/extension-careTeamClaimScope';
      const overallMember = { extension: [{ url: scopeUrl, valueBoolean: true }], sequence: 1 };
      const itemMember = { extension: [{ url: scopeUrl, valueBoolean: false }], sequence: 2 };
      const profile: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://hl7.org/fhir/us/davinci-pas/StructureDefinition/profile-claim',
        name: 'PASClaim',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Claim',
        snapshot: {
          element: [
            {
              id: 'Claim.careTeam',
              path: 'Claim.careTeam',
              slicing: {
                discriminator: [{ type: 'value', path: `extension('${scopeUrl}').value.ofType(boolean)` }],
                rules: 'open',
              },
            },
            {
              id: 'Claim.careTeam:ItemClaimMember',
              path: 'Claim.careTeam',
              sliceName: 'ItemClaimMember',
            },
            {
              id: 'Claim.careTeam:ItemClaimMember.extension',
              path: 'Claim.careTeam.extension',
              slicing: { discriminator: [{ type: 'value', path: 'url' }], rules: 'open' },
            },
            {
              id: 'Claim.careTeam:ItemClaimMember.extension:careTeamClaimScope',
              path: 'Claim.careTeam.extension',
              sliceName: 'careTeamClaimScope',
              type: [{ code: 'Extension', profile: [scopeUrl] }],
            },
            {
              id: 'Claim.careTeam:ItemClaimMember.extension:careTeamClaimScope.value[x]',
              path: 'Claim.careTeam.extension.value[x]',
              fixedBoolean: false,
            },
          ],
        },
      };

      const scoped = resolveNestedSliceParentItems(
        { resourceType: 'Claim', careTeam: [overallMember, itemMember] },
        profile.snapshot!.element[2],
        profile,
        getValueAtPath,
      );

      expect(scoped).toEqual([itemMember]);
    });

    it('scopes through a pathed type discriminator on the parent slice', () => {
      // PDQm MatchParametersOut slices Bundle.entry by resource TYPE
      // (discriminator type=type, path=resource); the patient slice's
      // search.extension slicing must only see Patient entries, or the
      // MatchGrade minimum misfires on the OperationOutcome entry.
      const patientEntry = {
        resource: { resourceType: 'Patient', id: 'p1' },
        search: { mode: 'match', score: 0.9, extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/match-grade', valueCode: 'probable' }] },
      };
      const outcomeEntry = {
        resource: { resourceType: 'OperationOutcome', id: 'o1' },
        search: { mode: 'outcome' },
      };
      const profile: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'https://profiles.ihe.net/ITI/PDQm/StructureDefinition/IHE.PDQm.MatchParametersOut',
        name: 'MatchParametersOutTest',
        type: 'Bundle',
        status: 'active',
        kind: 'resource',
        abstract: false,
        snapshot: {
          element: [
            {
              id: 'Bundle.entry',
              path: 'Bundle.entry',
              slicing: { discriminator: [{ type: 'type', path: 'resource' }], rules: 'open' },
            },
            {
              id: 'Bundle.entry:patient',
              path: 'Bundle.entry',
              sliceName: 'patient',
            },
            {
              id: 'Bundle.entry:patient.resource',
              path: 'Bundle.entry.resource',
              type: [{ code: 'Patient' }],
            },
            {
              id: 'Bundle.entry:patient.search.extension',
              path: 'Bundle.entry.search.extension',
              slicing: { discriminator: [{ type: 'value', path: 'url' }], rules: 'open' },
            },
            {
              id: 'Bundle.entry:patient.search.extension:MatchGrade',
              path: 'Bundle.entry.search.extension',
              sliceName: 'MatchGrade',
              min: 1,
              max: '1',
              type: [{ code: 'Extension', profile: ['http://hl7.org/fhir/StructureDefinition/match-grade'] }],
            },
          ],
        },
      };

      const scoped = resolveNestedSliceParentItems(
        { resourceType: 'Bundle', type: 'searchset', entry: [patientEntry, outcomeEntry] },
        profile.snapshot!.element[3],
        profile,
        getValueAtPath,
      );

      expect(scoped).toEqual([patientEntry.search]);
    });

    const OTHER_ID_URL = 'https://profiles.ihe.net/ITI/BALP/StructureDefinition/ihe-otherId';

    function buildResliceValueProfile(npiUrl: string = OTHER_ID_URL): StructureDefinition {
      return {
        resourceType: 'StructureDefinition',
        url: 'https://profiles.ihe.net/ITI/BALP/StructureDefinition/IHE.BasicAudit.SAMLaccessTokenUse.Comprehensive',
        name: 'SamlResliceValueTest',
        type: 'AuditEvent',
        status: 'active',
        kind: 'resource',
        abstract: false,
        snapshot: {
          element: [
            {
              id: 'AuditEvent.agent:user.extension',
              path: 'AuditEvent.agent.extension',
              slicing: { discriminator: [{ type: 'value', path: 'url' }], rules: 'open' },
            },
            {
              id: 'AuditEvent.agent:user.extension:otherId/subject-id',
              path: 'AuditEvent.agent.extension',
              sliceName: 'otherId/subject-id',
              type: [{ code: 'Extension', profile: [OTHER_ID_URL] }],
            },
            {
              id: 'AuditEvent.agent:user.extension:otherId/subject-id.url',
              path: 'AuditEvent.agent.extension.url',
              fixedUri: OTHER_ID_URL,
            },
            {
              id: 'AuditEvent.agent:user.extension:otherId/subject-id.value[x]',
              path: 'AuditEvent.agent.extension.value[x]',
              slicing: { discriminator: [{ type: 'type', path: '$this' }], rules: 'closed' },
            },
            {
              id: 'AuditEvent.agent:user.extension:otherId/npi',
              path: 'AuditEvent.agent.extension',
              sliceName: 'otherId/npi',
              type: [{ code: 'Extension', profile: [npiUrl] }],
            },
            {
              id: 'AuditEvent.agent:user.extension:otherId/npi.url',
              path: 'AuditEvent.agent.extension.url',
              fixedUri: npiUrl,
            },
          ],
        },
      };
    }

    it('excludes items that also satisfy a sibling reslice with identical discriminator evidence', () => {
      // BALP reslices all fix the same extension url, so no item can be
      // attributed to one of them — validating nested content anyway invents
      // pattern mismatches the Java validator replaces with ambiguity errors.
      const profile = buildResliceValueProfile();
      const extension = { url: OTHER_ID_URL, valueIdentifier: { value: 'JohnDoe' } };

      const scoped = resolveNestedSliceParentItems(
        { resourceType: 'AuditEvent', agent: [{ extension: [extension] }] },
        profile.snapshot!.element[3],
        profile,
        getValueAtPath,
      );

      expect(scoped).toEqual([]);
    });

    it('keeps items whose reslice discriminators are distinguishable', () => {
      const npiUrl = 'https://example.org/fhir/StructureDefinition/npi-id';
      const profile = buildResliceValueProfile(npiUrl);
      const subjectExtension = { url: OTHER_ID_URL, valueIdentifier: { value: 'JohnDoe' } };
      const npiExtension = { url: npiUrl, valueIdentifier: { value: '12345' } };

      const scoped = resolveNestedSliceParentItems(
        { resourceType: 'AuditEvent', agent: [{ extension: [subjectExtension, npiExtension] }] },
        profile.snapshot!.element[3],
        profile,
        getValueAtPath,
      );

      expect(scoped).toEqual([subjectExtension]);
    });
  });

  describe('nested slices below other slices', () => {
    // KBV's Mutterpass fixes the German display of component:SystolicBP's
    // coding; the sub-extension slice below cannot tell its items apart by
    // itself, but the slices around it keep the diastolic component out.
    it('scopes by every enclosing slice where the innermost cannot', () => {
      const GERMAN_DISPLAY = 'https://fhir.kbv.de/StructureDefinition/KBV_EX_Base_Terminology_German';
      const component = (code: string, german: string) => ({ code: { coding: [{
        code,
        display: german,
        _display: { extension: [{ url: GERMAN_DISPLAY, extension: [{ url: 'content', valueString: german }] }] },
      }] } });
      const byUrl = { discriminator: [{ type: 'value', path: 'url' }], rules: 'open' };
      const extensionPath = 'Observation.component.code.coding.display.extension';
      const systolic = 'Observation.component:SystolicBP';
      const profile = {
        resourceType: 'StructureDefinition',
        url: 'https://fhir.kbv.de/StructureDefinition/KBV_PR_MIO_MR_Observation_Blood_Pressure',
        type: 'Observation',
        snapshot: { element: [
          { id: 'Observation.component', path: 'Observation.component', slicing: { discriminator: [{ type: 'value', path: 'code.coding.code' }], rules: 'open' } },
          { id: systolic, path: 'Observation.component', sliceName: 'SystolicBP' },
          { id: `${systolic}.code.coding.code`, path: 'Observation.component.code.coding.code', fixedCode: '8480-6' },
          { id: `${systolic}.code.coding.display.extension`, path: extensionPath, slicing: byUrl },
          { id: `${systolic}.code.coding.display.extension:german`, path: extensionPath, sliceName: 'german' },
          { id: `${systolic}.code.coding.display.extension:german.url`, path: `${extensionPath}.url`, fixedUri: GERMAN_DISPLAY },
          { id: `${systolic}.code.coding.display.extension:german.extension`, path: `${extensionPath}.extension`, slicing: byUrl },
          { id: `${systolic}.code.coding.display.extension:german.extension:content`, path: `${extensionPath}.extension`, sliceName: 'content' },
          {
            id: `${systolic}.code.coding.display.extension:german.extension:content.value[x]`,
            path: `${extensionPath}.extension.value[x]`,
            slicing: { discriminator: [{ type: 'type', path: '$this' }], rules: 'closed' },
          },
        ] },
      } as unknown as StructureDefinition;
      const resource = { resourceType: 'Observation', component: [component('8480-6', 'systolischer Blutdruck'), component('8462-4', 'diastolischer Blutdruck')] };
      const valueSlicing = profile.snapshot!.element!.at(-1)!;

      expect(resolveNestedSliceParentItems(resource, valueSlicing, profile, getValueAtPath))
        .toEqual([{ url: 'content', valueString: 'systolischer Blutdruck' }]);
    });
  });

  describe('reusing parent slice membership for nested slicing', () => {
    const ELEMENT_PROFILE = 'http://oncofair-ig.kereval.cloud/StructureDefinition/oncofair-medicationrequest-element';
    const PRESCRIPTION_PROFILE = 'http://oncofair-ig.kereval.cloud/StructureDefinition/oncofair-medicationrequest-prescription';
    const CAREPLAN_PROFILE = 'http://oncofair-ig.kereval.cloud/StructureDefinition/oncofair-careplan';
    const LINK_TYPE_EXT = 'http://oncofair-ig.kereval.cloud/StructureDefinition/oncofair-mr-element-link-type';

    const buildOncoFairProfile = (): StructureDefinition => ({
      resourceType: 'StructureDefinition',
      url: ELEMENT_PROFILE,
      name: 'OncoFAIRMedicationRequestElement',
      type: 'MedicationRequest',
      status: 'active',
      kind: 'resource',
      abstract: false,
      fhirVersion: '5.0.0',
      snapshot: {
        element: [
          { id: 'MedicationRequest', path: 'MedicationRequest' },
          {
            id: 'MedicationRequest.basedOn',
            path: 'MedicationRequest.basedOn',
            min: 1,
            max: '*',
            slicing: { discriminator: [{ type: 'profile', path: 'resolve()' }], rules: 'open' },
            type: [{ code: 'Reference' }],
          },
          {
            id: 'MedicationRequest.basedOn:prescription',
            path: 'MedicationRequest.basedOn',
            sliceName: 'prescription',
            min: 1,
            max: '1',
            type: [{ code: 'Reference', targetProfile: [PRESCRIPTION_PROFILE] }],
          },
          {
            id: 'MedicationRequest.basedOn:element',
            path: 'MedicationRequest.basedOn',
            sliceName: 'element',
            min: 0,
            max: '*',
            type: [{ code: 'Reference', targetProfile: [ELEMENT_PROFILE] }],
          },
          {
            id: 'MedicationRequest.basedOn:element.extension',
            path: 'MedicationRequest.basedOn.extension',
            min: 1,
            max: '*',
            slicing: { discriminator: [{ type: 'value', path: 'url' }], rules: 'open' },
            type: [{ code: 'Extension' }],
          },
          {
            id: 'MedicationRequest.basedOn:element.extension:oncofair-mr-element-link-type',
            path: 'MedicationRequest.basedOn.extension',
            sliceName: 'oncofair-mr-element-link-type',
            min: 1,
            max: '1',
            type: [{ code: 'Extension', profile: [LINK_TYPE_EXT] }],
          },
          {
            id: 'MedicationRequest.basedOn:protocol',
            path: 'MedicationRequest.basedOn',
            sliceName: 'protocol',
            min: 0,
            max: '1',
            type: [{ code: 'Reference', targetProfile: [CAREPLAN_PROFILE] }],
          },
        ],
      },
    });

    const targetProfiles = new Map<string, StructureDefinition>([
      [ELEMENT_PROFILE, buildOncoFairProfile()],
      [PRESCRIPTION_PROFILE, {
        resourceType: 'StructureDefinition', url: PRESCRIPTION_PROFILE, name: 'Prescription',
        type: 'MedicationRequest', status: 'active', kind: 'resource', abstract: false, fhirVersion: '5.0.0',
        snapshot: { element: [{ id: 'MedicationRequest', path: 'MedicationRequest' }] },
      }],
      [CAREPLAN_PROFILE, {
        resourceType: 'StructureDefinition', url: CAREPLAN_PROFILE, name: 'CarePlan',
        type: 'CarePlan', status: 'active', kind: 'resource', abstract: false, fhirVersion: '5.0.0',
        snapshot: { element: [{ id: 'CarePlan', path: 'CarePlan' }] },
      }],
    ]);

    function createProfileSlicingValidation(): ProfileSlicingValidation {
      const slicingValidator = new SlicingValidator({ valueSetLoader: { loadValueSet: async () => null } });
      slicingValidator.setTypeProfileResolver(async canonical => targetProfiles.get(canonical.split('|')[0]) ?? null);
      return new ProfileSlicingValidation(slicingValidator);
    }

    it('enforces nested extension slicing only on references matched to the profile/resolve() slice', async () => {
      const profile = buildOncoFairProfile();
      const resource = {
        resourceType: 'MedicationRequest',
        id: 'Element',
        meta: { profile: [ELEMENT_PROFILE] },
        basedOn: [
          { reference: 'MedicationRequest/Prescription' },
          {
            reference: 'MedicationRequest/Element',
            extension: [{ url: LINK_TYPE_EXT, valueCodeableConcept: { coding: [{ code: 'COMP' }] } }],
          },
          { reference: 'CarePlan/ExampleOncoFAIRCarePlan' },
        ],
      };
      const targets = new Map<string, Record<string, unknown>>([
        ['MedicationRequest/Prescription', { resourceType: 'MedicationRequest', id: 'Prescription', meta: { profile: [PRESCRIPTION_PROFILE] } }],
        ['MedicationRequest/Element', resource],
        ['CarePlan/ExampleOncoFAIRCarePlan', { resourceType: 'CarePlan', id: 'ExampleOncoFAIRCarePlan', meta: { profile: [CAREPLAN_PROFILE] } }],
      ]);

      const issues = await createProfileSlicingValidation().validate({
        extensionIssues: [],
        resource,
        structureDef: profile,
        getValueAtPath,
        referenceResolver: ref => targets.get(ref) ?? null,
        fhirVersion: 'R5',
        profileConformance: async (target, profileUrl) => {
          const declared = (target as { meta?: { profile?: string[] } }).meta?.profile ?? [];
          return declared.includes(profileUrl);
        },
      });

      expect(issues.filter(issue => issue.severity === 'error')).toEqual([]);
    });

    it('reports missing nested extension only on the matched element slice, not on sibling references', async () => {
      const profile = buildOncoFairProfile();
      const resource = {
        resourceType: 'MedicationRequest',
        id: 'Element',
        meta: { profile: [ELEMENT_PROFILE] },
        basedOn: [
          { reference: 'MedicationRequest/Prescription' },
          { reference: 'MedicationRequest/Element' },
          { reference: 'CarePlan/ExampleOncoFAIRCarePlan' },
        ],
      };
      const targets = new Map<string, Record<string, unknown>>([
        ['MedicationRequest/Prescription', { resourceType: 'MedicationRequest', id: 'Prescription', meta: { profile: [PRESCRIPTION_PROFILE] } }],
        ['MedicationRequest/Element', resource],
        ['CarePlan/ExampleOncoFAIRCarePlan', { resourceType: 'CarePlan', id: 'ExampleOncoFAIRCarePlan', meta: { profile: [CAREPLAN_PROFILE] } }],
      ]);

      const issues = await createProfileSlicingValidation().validate({
        extensionIssues: [],
        resource,
        structureDef: profile,
        getValueAtPath,
        referenceResolver: ref => targets.get(ref) ?? null,
        fhirVersion: 'R5',
        profileConformance: async (target, profileUrl) => {
          const declared = (target as { meta?: { profile?: string[] } }).meta?.profile ?? [];
          return declared.includes(profileUrl);
        },
      });

      const sliceMinIssues = issues.filter(issue => issue.code === 'profile-slice-min-cardinality');
      expect(sliceMinIssues).toHaveLength(1);
      expect(sliceMinIssues[0]).toMatchObject({
        path: 'MedicationRequest.basedOn[1].extension',
        details: { sliceName: 'oncofair-mr-element-link-type' },
      });
    });

    it('does not fabricate nested slice cardinality errors when profile/resolve() targets cannot be resolved', async () => {
      const profile = buildOncoFairProfile();
      const resource = {
        resourceType: 'MedicationRequest',
        id: 'Element',
        meta: { profile: [ELEMENT_PROFILE] },
        basedOn: [
          { reference: 'MedicationRequest/Prescription' },
          {
            reference: 'MedicationRequest/Element',
            extension: [{ url: LINK_TYPE_EXT, valueCodeableConcept: { coding: [{ code: 'COMP' }] } }],
          },
          { reference: 'CarePlan/ExampleOncoFAIRCarePlan' },
        ],
      };

      const issues = await createProfileSlicingValidation().validate({
        extensionIssues: [],
        resource,
        structureDef: profile,
        getValueAtPath,
        fhirVersion: 'R5',
      });

      expect(issues.filter(issue => issue.code === 'profile-slice-min-cardinality')).toEqual([]);
      expect(issues).toContainEqual(expect.objectContaining({
        code: 'profile-slice-validation-incomplete',
        path: 'MedicationRequest.basedOn',
      }));
    });

    it('does not leak nested extension slicing onto a single non-matching reference in basedOn', async () => {
      const profile = buildOncoFairProfile();
      const resource = {
        resourceType: 'MedicationRequest',
        id: 'Element',
        basedOn: [{ reference: 'MedicationRequest/Prescription' }],
      };
      const prescription = { resourceType: 'MedicationRequest', id: 'Prescription', meta: { profile: [PRESCRIPTION_PROFILE] } };

      const issues = await createProfileSlicingValidation().validate({
        extensionIssues: [],
        resource,
        structureDef: profile,
        getValueAtPath,
        referenceResolver: ref => (ref === 'MedicationRequest/Prescription' ? prescription : null),
        fhirVersion: 'R5',
        profileConformance: async (target, profileUrl) => {
          const declared = (target as { meta?: { profile?: string[] } }).meta?.profile ?? [];
          return declared.includes(profileUrl);
        },
      });

      expect(issues.filter(issue => issue.severity === 'error')).toEqual([]);
    });

    it('scopes nested slicing on Bundle.entry discriminated by profile on resource', async () => {
      const PATIENT_PROFILE = 'http://example.org/StructureDefinition/special-patient';
      const OTHER_PATIENT_PROFILE = 'http://example.org/StructureDefinition/other-patient';
      const ENTRY_EXT = 'http://example.org/StructureDefinition/entry-tag';
      const bundleProfile: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/profiled-bundle',
        name: 'ProfiledBundle',
        type: 'Bundle',
        status: 'active',
        kind: 'resource',
        abstract: false,
        fhirVersion: '4.0.1',
        snapshot: {
          element: [
            { id: 'Bundle', path: 'Bundle' },
            {
              id: 'Bundle.entry',
              path: 'Bundle.entry',
              slicing: { discriminator: [{ type: 'profile', path: 'resource' }], rules: 'open' },
            },
            { id: 'Bundle.entry:special', path: 'Bundle.entry', sliceName: 'special' },
            { id: 'Bundle.entry:special.resource', path: 'Bundle.entry.resource', type: [{ code: 'Patient', profile: [PATIENT_PROFILE] }] },
            {
              id: 'Bundle.entry:special.extension',
              path: 'Bundle.entry.extension',
              slicing: { discriminator: [{ type: 'value', path: 'url' }], rules: 'open' },
            },
            {
              id: 'Bundle.entry:special.extension:tag',
              path: 'Bundle.entry.extension',
              sliceName: 'tag',
              min: 1,
              max: '1',
              type: [{ code: 'Extension', profile: [ENTRY_EXT] }],
            },
            { id: 'Bundle.entry:other', path: 'Bundle.entry', sliceName: 'other' },
            { id: 'Bundle.entry:other.resource', path: 'Bundle.entry.resource', type: [{ code: 'Patient', profile: [OTHER_PATIENT_PROFILE] }] },
          ],
        },
      };
      const slicingValidator = new SlicingValidator({ valueSetLoader: { loadValueSet: async () => null } });
      slicingValidator.setTypeProfileResolver(async canonical => ({
        resourceType: 'StructureDefinition',
        url: canonical,
        name: 'PatientProfile',
        type: 'Patient',
        status: 'active',
        kind: 'resource',
        abstract: false,
        fhirVersion: '4.0.1',
        snapshot: { element: [{ id: 'Patient', path: 'Patient' }] },
      }));
      const bundle = {
        resourceType: 'Bundle',
        type: 'collection',
        entry: [
          { resource: { resourceType: 'Patient', id: 'p1', meta: { profile: [PATIENT_PROFILE] } }, extension: [{ url: ENTRY_EXT, valueString: 'ok' }] },
          { resource: { resourceType: 'Patient', id: 'p2', meta: { profile: [OTHER_PATIENT_PROFILE] } } },
        ],
      };

      const issues = await new ProfileSlicingValidation(slicingValidator).validate({
        extensionIssues: [],
        resource: bundle,
        structureDef: bundleProfile,
        getValueAtPath,
        fhirVersion: 'R4',
        profileConformance: async (target, profileUrl) =>
          ((target as { meta?: { profile?: string[] } }).meta?.profile ?? []).includes(profileUrl),
      });

      expect(issues.filter(issue => issue.severity === 'error')).toEqual([]);
    });

    it('preserves primitive sidecar extensions when reusing recorded choice-slice membership', async () => {
      const DAR_URL = 'http://hl7.org/fhir/StructureDefinition/data-absent-reason';
      const profile: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/primitive-choice-nested-ext',
        name: 'PrimitiveChoiceNestedExt',
        type: 'Observation',
        status: 'active',
        kind: 'resource',
        abstract: false,
        fhirVersion: '4.0.1',
        snapshot: {
          element: [
            { id: 'Observation', path: 'Observation' },
            {
              id: 'Observation.value[x]',
              path: 'Observation.value[x]',
              slicing: { discriminator: [{ type: 'type', path: '$this' }], rules: 'open' },
            },
            {
              id: 'Observation.value[x]:valueString',
              path: 'Observation.value[x]',
              sliceName: 'valueString',
              type: [{ code: 'string' }],
            },
            {
              id: 'Observation.value[x]:valueString.extension',
              path: 'Observation.value[x].extension',
              slicing: { discriminator: [{ type: 'value', path: 'url' }], rules: 'open' },
            },
            {
              id: 'Observation.value[x]:valueString.extension:dar',
              path: 'Observation.value[x].extension',
              sliceName: 'dar',
              min: 1,
              max: '1',
              type: [{ code: 'Extension', profile: [DAR_URL] }],
            },
          ],
        },
      };
      const psv = new ProfileSlicingValidation(new SlicingValidator({ valueSetLoader: { loadValueSet: async () => null } }));

      const withSidecar = await psv.validate({
        extensionIssues: [],
        resource: {
          resourceType: 'Observation',
          valueString: 'note',
          _valueString: { extension: [{ url: DAR_URL, valueCode: 'unknown' }] },
        },
        structureDef: profile,
        getValueAtPath,
        fhirVersion: 'R4',
      });
      expect(withSidecar.filter(issue => issue.code === 'profile-slice-min-cardinality')).toEqual([]);

      const withoutSidecar = await psv.validate({
        extensionIssues: [],
        resource: { resourceType: 'Observation', valueString: 'note' },
        structureDef: profile,
        getValueAtPath,
        fhirVersion: 'R4',
      });
      expect(withoutSidecar.filter(issue => issue.code === 'profile-slice-min-cardinality')).toHaveLength(1);
    });

    it('excludes ambiguous reslice items from nested slicing when reusing parent slice membership', async () => {
      const OTHER_ID_URL = 'https://profiles.ihe.net/ITI/BALP/StructureDefinition/ihe-otherId';
      const SUB_EXT_URL = 'http://example.org/StructureDefinition/sub-tag';
      const profile: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/ambiguous-reslice-nested',
        name: 'AmbiguousResliceNested',
        type: 'AuditEvent',
        status: 'active',
        kind: 'resource',
        abstract: false,
        fhirVersion: '4.0.1',
        snapshot: {
          element: [
            { id: 'AuditEvent', path: 'AuditEvent' },
            {
              id: 'AuditEvent.extension',
              path: 'AuditEvent.extension',
              slicing: { discriminator: [{ type: 'value', path: 'url' }], rules: 'open' },
            },
            {
              id: 'AuditEvent.extension:otherId/subject-id',
              path: 'AuditEvent.extension',
              sliceName: 'otherId/subject-id',
              type: [{ code: 'Extension', profile: [OTHER_ID_URL] }],
            },
            { id: 'AuditEvent.extension:otherId/subject-id.url', path: 'AuditEvent.extension.url', fixedUri: OTHER_ID_URL },
            {
              id: 'AuditEvent.extension:otherId/subject-id.extension',
              path: 'AuditEvent.extension.extension',
              slicing: { discriminator: [{ type: 'value', path: 'url' }], rules: 'open' },
            },
            {
              id: 'AuditEvent.extension:otherId/subject-id.extension:sub',
              path: 'AuditEvent.extension.extension',
              sliceName: 'sub',
              min: 1,
              max: '1',
              type: [{ code: 'Extension', profile: [SUB_EXT_URL] }],
            },
            {
              id: 'AuditEvent.extension:otherId/npi',
              path: 'AuditEvent.extension',
              sliceName: 'otherId/npi',
              type: [{ code: 'Extension', profile: [OTHER_ID_URL] }],
            },
            { id: 'AuditEvent.extension:otherId/npi.url', path: 'AuditEvent.extension.url', fixedUri: OTHER_ID_URL },
          ],
        },
      };

      const issues = await new ProfileSlicingValidation(
        new SlicingValidator({ valueSetLoader: { loadValueSet: async () => null } }),
      ).validate({
        extensionIssues: [],
        resource: { resourceType: 'AuditEvent', extension: [{ url: OTHER_ID_URL, valueString: 'JohnDoe' }] },
        structureDef: profile,
        getValueAtPath,
        fhirVersion: 'R4',
      });

      expect(issues.some(issue => issue.code === 'profile-slice-ambiguous-match')).toBe(true);
      expect(issues.filter(issue => issue.code === 'profile-slice-min-cardinality')).toEqual([]);
    });
  });
});
