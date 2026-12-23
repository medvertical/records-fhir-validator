import type { ValidationIssue } from '@records-fhir/validation-types';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTerminologyValidationPortMock } from './terminology-validation-port.test-support.js';
import { validateCodingHygiene } from '../terminology-binding-dependency-pins';
import { applyValueSetSliceMembershipPolicy, selectSliceScopedValues, TerminologySlicePlanCache } from '../terminology-binding-selection';
import { CodeSystemReferenceLookupCache, validateCodeSystemReference, validateExternalCodeSystems, validateExternalCodeSystems as validateExternalWithCache, validateLocalCodeSystemCoding } from '../terminology-code-system-reference-rules';
import { anyDisplayEquivalent, buildCodeSystemResultIssues, extractAcceptedDisplays, extractExpectedDisplay, uniqueAcceptedDisplays, validateKnownLoincDisplays } from '../terminology-code-system-result-issues.js';
import { TerminologyExecutor } from '../terminology-executor.js';
import { createTerminologyEvidencePort, validateLocalWithInvocationEvidence } from '../terminology-translation-rules.js';
import { validateDeepLocalCodings } from '../terminology-validation-pipeline.js';
import { fromOperationOutcome, toOperationOutcome } from '../../operation-outcome-converter.js';
import type { ElementDefinition, StructureDefinition } from '../../structure-definition-types.js';
import { getValueAtPath } from '../../validation-utils.js';
import { TerminologyCodes } from '../../../issues/codes/profile-codes.js';
import { setProfileSource } from '../../../persistence';
import type { CodeSystemValidationResult } from '../../../validators/code-system-validation-evidence.js';
import { parseCodeSystemValidationParameters } from '../../../validators/terminology-api-client-runtime.js';
import { UcumCodeValidator } from '../../../validators/ucum-validator';
import { ValueSetCache } from '../../../validators/valueset-cache.js';
import type { CodeSystemConceptProperty } from '../../../validators/valueset-types.js';
import { ValueSetValidator } from '../../../validators/valueset-validator.js';

describe("terminology-binding-selection", () => {
  // Mirrors us-core Condition.category: sibling slices told apart only by
  // their required bindings ("slicing by value sets"), slicing rules open.
  function buildValueSetSlicedProfile(): {
    structureDef: StructureDefinition;
    sliceElement: ElementDefinition;
  } {
    const sliceElement: ElementDefinition = {
      id: 'Condition.category:us-core',
      path: 'Condition.category',
      sliceName: 'us-core',
      min: 1,
      binding: {
        strength: 'required',
        valueSet: 'http://hl7.org/fhir/us/core/ValueSet/us-core-problem-or-health-concern',
      },
    };
    const structureDef = {
      resourceType: 'StructureDefinition',
      snapshot: {
        element: [
          sliceElement,
          {
            id: 'Condition.category:screening-assessment',
            path: 'Condition.category',
            sliceName: 'screening-assessment',
            binding: {
              strength: 'required',
              valueSet: 'http://hl7.org/fhir/us/core/ValueSet/us-core-screening-assessment-condition-category',
            },
          },
        ],
      },
    } as StructureDefinition;
    return { structureDef, sliceElement };
  }

  function membershipViolation(path: string): ValidationIssue {
    return {
      id: `issue-${path}`,
      aspect: 'terminology',
      severity: 'error',
      code: 'terminology-binding-required',
      message: 'not in value set',
      path,
      timestamp: new Date(),
    } as ValidationIssue;
  }

  describe('applyValueSetSliceMembershipPolicy', () => {
    it('drops membership violations when another repeat satisfies the slice value set', () => {
      const { structureDef, sliceElement } = buildValueSetSlicedProfile();
      const kept = applyValueSetSliceMembershipPolicy(
        sliceElement,
        structureDef,
        [[], [membershipViolation('Condition.category')]],
        new TerminologySlicePlanCache(),
      );
      expect(kept).toEqual([]);
    });

    it('keeps membership violations when no repeat satisfies the slice value set', () => {
      const { structureDef, sliceElement } = buildValueSetSlicedProfile();
      const violations = [
        [membershipViolation('Condition.category')],
        [membershipViolation('Condition.category')],
      ];
      const kept = applyValueSetSliceMembershipPolicy(
        sliceElement,
        structureDef,
        violations,
        new TerminologySlicePlanCache(),
      );
      expect(kept).toHaveLength(2);
    });

    it('leaves non-value-set-discriminated slice bindings untouched', () => {
      const sliceElement: ElementDefinition = {
        id: 'Observation.category:vital',
        path: 'Observation.category',
        sliceName: 'vital',
        min: 1,
        binding: { strength: 'required', valueSet: 'http://example.org/vs' },
      };
      const structureDef = {
        resourceType: 'StructureDefinition',
        snapshot: { element: [sliceElement] },
      } as StructureDefinition;

      const kept = applyValueSetSliceMembershipPolicy(
        sliceElement,
        structureDef,
        [[], [membershipViolation('Observation.category')]],
        new TerminologySlicePlanCache(),
      );
      expect(kept).toHaveLength(1);
    });
  });

  describe('selectSliceScopedValues on choice type slices', () => {
    // CARIN BB binds ExplanationOfBenefit.item.location[x]:locationCodeableConcept.
    const sliceElement: ElementDefinition = {
      id: 'ExplanationOfBenefit.item.location[x]:locationCodeableConcept',
      path: 'ExplanationOfBenefit.item.location[x]',
      sliceName: 'locationCodeableConcept',
      type: [{ code: 'CodeableConcept' }],
      binding: { strength: 'required', valueSet: 'http://hl7.org/fhir/us/carin-bb/ValueSet/CMSPlaceofServiceCodes' },
    };
    const structureDef = {
      resourceType: 'StructureDefinition',
      snapshot: {
        element: [
          {
            id: 'ExplanationOfBenefit.item.location[x]',
            path: 'ExplanationOfBenefit.item.location[x]',
            slicing: { discriminator: [{ type: 'type', path: '$this' }], rules: 'closed' },
            type: [{ code: 'CodeableConcept' }],
          },
          sliceElement,
        ],
      },
    } as StructureDefinition;
    const location = { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/ex-serviceplace', code: '12' }] };
    const getValueAtPath = (_resource: unknown, path: string) =>
      path === 'ExplanationOfBenefit.item.locationCodeableConcept' ? [location] : undefined;

    it('selects the value whose JSON key carries the slice type, where the instance holds it', () => {
      const selection = selectSliceScopedValues(
        { resourceType: 'ExplanationOfBenefit', item: [{ sequence: 1 }, { sequence: 2, locationCodeableConcept: location }] },
        sliceElement,
        structureDef,
        getValueAtPath,
        new TerminologySlicePlanCache(),
      );

      expect(selection).toEqual({
        hasMatchingSliceElements: true,
        values: [location],
        paths: ['ExplanationOfBenefit.item[1].locationCodeableConcept'],
      });
    });
  });

  describe('selectSliceScopedValues below a pattern slice', () => {
    // CARIN BB: adjudication:benefitpaymentstatus is told apart by its category.
    const category = { coding: [{ system: 'http://hl7.org/fhir/us/carin-bb/CodeSystem/C4BBAdjudicationDiscriminator', code: 'benefitpaymentstatus' }] };
    const slice: ElementDefinition = {
      id: 'ExplanationOfBenefit.item.adjudication:benefitpaymentstatus',
      path: 'ExplanationOfBenefit.item.adjudication',
      sliceName: 'benefitpaymentstatus',
    };
    const reason: ElementDefinition = {
      id: 'ExplanationOfBenefit.item.adjudication:benefitpaymentstatus.reason',
      path: 'ExplanationOfBenefit.item.adjudication.reason',
      binding: { strength: 'required', valueSet: 'http://hl7.org/fhir/us/carin-bb/ValueSet/C4BBPayerBenefitPaymentStatus' },
    };
    const structureDef = {
      resourceType: 'StructureDefinition',
      snapshot: {
        element: [
          { id: 'ExplanationOfBenefit.item.adjudication', path: 'ExplanationOfBenefit.item.adjudication',
            slicing: { discriminator: [{ type: 'pattern', path: 'category' }], rules: 'open' } },
          slice,
          { id: `${slice.id}.category`, path: 'ExplanationOfBenefit.item.adjudication.category', patternCodeableConcept: category },
          reason,
        ],
      },
    } as StructureDefinition;
    const x12 = { coding: [{ system: 'https://x12.org/codes/claim-adjustment-reason-codes', code: 'other' }] };
    const resource = {
      resourceType: 'ExplanationOfBenefit',
      item: [
        { adjudication: [{ category: { coding: [{ code: 'submitted' }] } }] },
        { adjudication: [{ category: { coding: [{ code: 'paidtoprovider' }] } }, { category, reason: x12 }] },
      ],
    };
    const getValueAtPath = (_resource: unknown, path: string) =>
      path === 'ExplanationOfBenefit.item.adjudication' ? resource.item.flatMap(item => item.adjudication) : undefined;

    it('locates the bound element of each matching repeat', () => {
      const selection = selectSliceScopedValues(resource, reason, structureDef, getValueAtPath, new TerminologySlicePlanCache());

      expect(selection).toEqual({
        hasMatchingSliceElements: true,
        values: [x12],
        paths: ['ExplanationOfBenefit.item[1].adjudication[1].reason'],
      });
    });
  });

  describe('selectSliceScopedValues with fixed values inside a nested slice', () => {
    // KBV MIO Impfpass: code.coding is sliced by system, and each coding slice
    // fixes the URL of an extension slice on its display.
    const base = 'Observation.code.coding';
    const loinc: ElementDefinition = {
      id: `${base}:loinc`, path: base, sliceName: 'loinc',
      binding: { strength: 'required', valueSet: 'https://fhir.kbv.de/ValueSet/KBV_VS_MIO_Vaccination_Lab_ImmuneReaction_Test_Presence|1.1.0' },
    };
    const structureDef = {
      resourceType: 'StructureDefinition',
      snapshot: {
        element: [
          { id: base, path: base, slicing: { discriminator: [{ type: 'value', path: 'system' }], rules: 'closed' } },
          loinc,
          { id: `${loinc.id}.system`, path: `${base}.system`, fixedUri: 'http://loinc.org' },
          { id: `${loinc.id}.display.extension`, path: `${base}.display.extension`,
            slicing: { discriminator: [{ type: 'value', path: 'url' }], rules: 'open' } },
          { id: `${loinc.id}.display.extension:anzeigenameCodeLoinc`, path: `${base}.display.extension`, sliceName: 'anzeigenameCodeLoinc' },
          { id: `${loinc.id}.display.extension:anzeigenameCodeLoinc.url`, path: `${base}.display.extension.url`,
            fixedUri: 'https://fhir.kbv.de/StructureDefinition/KBV_EX_Base_Terminology_German' },
        ],
      },
    } as StructureDefinition;
    const coding = { system: 'http://loinc.org', version: '2.67', code: '22600-1', display: 'Varicella zoster virus Ab' };
    const resource = { resourceType: 'Observation', code: { coding: [coding] } };
    const getValueAtPath = (_resource: unknown, path: string) => (path === base ? resource.code.coding : undefined);

    it('places a coding by its discriminator, not by what the nested slice fixes', () => {
      const selection = selectSliceScopedValues(resource, loinc, structureDef, getValueAtPath, new TerminologySlicePlanCache());

      expect(selection).toEqual({ hasMatchingSliceElements: true, values: [coding], paths: ['Observation.code.coding[0]'] });
    });

    it('matches nested-slice fixed values when they sit on the parent discriminator path', () => {
      const bp = {
        resourceType: 'StructureDefinition',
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
            { id: 'Observation.component:SystolicBP', path: 'Observation.component', sliceName: 'SystolicBP' },
            { id: 'Observation.component:SystolicBP.code.coding:SBPCode', path: 'Observation.component.code.coding', sliceName: 'SBPCode' },
            { id: 'Observation.component:SystolicBP.code.coding:SBPCode.system', path: 'Observation.component.code.coding.system', fixedUri: 'http://loinc.org' },
            { id: 'Observation.component:SystolicBP.code.coding:SBPCode.code', path: 'Observation.component.code.coding.code', fixedCode: '8480-6' },
            {
              id: 'Observation.component:SystolicBP.value[x]',
              path: 'Observation.component.value[x]',
              type: [{ code: 'Quantity' }],
              binding: { strength: 'extensible', valueSet: 'http://hl7.org/fhir/ValueSet/ucum-vitals-common|4.0.1' },
            },
            { id: 'Observation.component:SystolicBP.value[x].code', path: 'Observation.component.value[x].code', fixedCode: 'mm[Hg]' },
            { id: 'Observation.component:DiastolicBP', path: 'Observation.component', sliceName: 'DiastolicBP' },
            { id: 'Observation.component:DiastolicBP.code.coding:DBPCode', path: 'Observation.component.code.coding', sliceName: 'DBPCode' },
            { id: 'Observation.component:DiastolicBP.code.coding:DBPCode.system', path: 'Observation.component.code.coding.system', fixedUri: 'http://loinc.org' },
            { id: 'Observation.component:DiastolicBP.code.coding:DBPCode.code', path: 'Observation.component.code.coding.code', fixedCode: '8462-4' },
            {
              id: 'Observation.component:DiastolicBP.value[x]',
              path: 'Observation.component.value[x]',
              type: [{ code: 'Quantity' }],
              binding: { strength: 'extensible', valueSet: 'http://hl7.org/fhir/ValueSet/ucum-vitals-common|4.0.1' },
            },
            { id: 'Observation.component:DiastolicBP.value[x].code', path: 'Observation.component.value[x].code', fixedCode: 'mm[Hg]' },
          ],
        },
      } as StructureDefinition;
      const systolicValue = { value: 107, system: 'http://unitsofmeasure.org', code: 'mm[Hg]{hg}' };
      const diastolicValue = { value: 60, system: 'http://unitsofmeasure.org', code: 'fmm[Hg]' };
      const bpObs = {
        resourceType: 'Observation',
        component: [
          { code: { coding: [{ system: 'http://loinc.org', code: '8480-6' }] }, valueQuantity: systolicValue },
          { code: { coding: [{ system: 'http://loinc.org', code: '8462-4' }] }, valueQuantity: diastolicValue },
        ],
      };
      const cache = new TerminologySlicePlanCache();
      const sbpSelection = selectSliceScopedValues(
        bpObs,
        bp.snapshot!.element[5],
        bp,
        (_r, p) => (p === 'Observation.component' ? bpObs.component : undefined),
        cache,
      );
      expect(sbpSelection).toEqual({
        hasMatchingSliceElements: true,
        values: [systolicValue],
        paths: ['Observation.component[0].valueQuantity'],
      });

      const dbpSelection = selectSliceScopedValues(
        bpObs,
        bp.snapshot!.element[11],
        bp,
        (_r, p) => (p === 'Observation.component' ? bpObs.component : undefined),
        cache,
      );
      expect(dbpSelection).toEqual({
        hasMatchingSliceElements: true,
        values: [diastolicValue],
        paths: ['Observation.component[1].valueQuantity'],
      });
    });
  });
});

describe("terminology-code-system-reference-rules", () => {
  describe('terminology CodeSystem reference rules', () => {
    afterEach(() => {
      setProfileSource({});
    });

    it('leaves a non-string Coding.system to structural type validation', async () => {
      await expect(
        validateCodeSystemReference(
          { system: { invalidType: true }, code: 'x' },
          'Observation.code.coding',
          0,
          true,
          'syntax',
          'R4',
        ),
      ).resolves.toEqual([]);
    });

    it('reports a relative Coding.system as an absolute-reference error and keeps resolution evidence separate', async () => {
      const coding = { system: 'Location1', code: 'Location' };

      const syntaxIssues = await validateCodeSystemReference(
        coding,
        'Measure.subjectCodeableConcept.coding',
        0,
        false,
        'syntax',
        'R4',
      );
      const resolutionIssues = await validateCodeSystemReference(
        coding,
        'Measure.subjectCodeableConcept.coding',
        0,
        false,
        'not-found',
        'R4',
      );

      expect(syntaxIssues).toContainEqual(
        expect.objectContaining({
          severity: 'error',
          code: 'terminology-codesystem-url-not-absolute',
          path: 'Measure.subjectCodeableConcept.coding.system',
        }),
      );
      expect(resolutionIssues).toContainEqual(
        expect.objectContaining({
          severity: 'warning',
          code: 'terminology-codesystem-unresolvable',
          path: 'Measure.subjectCodeableConcept.coding.system',
          details: expect.objectContaining({ validationComplete: false, validationStatus: 'incomplete' }),
        }),
      );
    });

    it('rejects a Coding.system that resolves to a ValueSet', async () => {
      const issues = await validateCodeSystemReference(
        { system: 'http://hl7.org/fhir/ValueSet/communication-category', code: 'alert' },
        'Communication.category[0].coding',
        0,
        true,
        'syntax',
        'R4',
      );

      expect(issues).toContainEqual(expect.objectContaining({
        severity: 'error',
        code: 'terminology-coding-system-valueset',
        path: 'Communication.category[0].coding[0].system',
      }));
    });

    it('accepts a CodeSystem canonical that merely contains a ValueSet path segment', async () => {
      // R4 core's formatcodes ValueSet includes exactly this IHE CodeSystem URL.
      const coding = {
        system: 'http://ihe.net/fhir/ValueSet/IHE.FormatCode.codesystem',
        code: 'urn:ihe:iti:xds:2017:mimeTypeSufficient',
      };

      const issues = [
        ...await validateCodeSystemReference(coding, 'DocumentReference.content[0].format', 0, false, 'syntax', 'R4'),
        ...await validateCodeSystemReference(coding, 'DocumentReference.content[0].format', 0, false, 'not-found', 'R4'),
      ];

      expect(issues.filter(issue => issue.severity === 'error')).toEqual([]);
    });

    it('does not pass malformed Coding fields into CodeSystem resolution', async () => {
      const valueSetValidator = {
        validateCodeInCodeSystem: () => {
          throw new Error('must not be called for malformed Coding fields');
        },
      };

      await expect(
        validateExternalCodeSystems(
          { system: { invalidType: true }, code: 'x' },
          'Observation.code.coding',
          valueSetValidator,
          'R4',
        ),
      ).resolves.toEqual([]);
    });

    it('uses the tenant-scoped host package source before reporting an unknown canonical', async () => {
      const hasCodeSystem = vi.fn().mockResolvedValue(true);
      setProfileSource({ hasCodeSystem });

      const issues = await validateCodeSystemReference(
        {
          system: 'https://www.medizininformatik-initiative.de/fhir/ext/modul-mtb/CodeSystem/mii-cs-mtb-follow-up-status',
          code: 'completed',
        },
        'Task.code.coding',
        0,
        false,
        'not-found',
        'R4',
        { organizationId: 7, serverId: 314, fhirVersion: 'R4' },
      );

      expect(issues).toEqual([]);
      expect(hasCodeSystem).toHaveBeenCalledWith(
        'https://www.medizininformatik-initiative.de/fhir/ext/modul-mtb/CodeSystem/mii-cs-mtb-follow-up-status',
        undefined,
        { organizationId: 7, serverId: 314, fhirVersion: 'R4' },
      );
    });

    it('uses the cache owned by the calling terminology executor', async () => {
      const cache = new ValueSetCache();
      const system = 'http://example.test/CodeSystem/owned';
      cache.setCodeSystem(system, {
        resourceType: 'CodeSystem',
        url: system,
        status: 'active',
        content: 'complete',
        concept: [{ code: 'A' }],
      });

      const issues = await validateCodeSystemReference(
        { system, code: 'A' },
        'Observation.code.coding',
        0,
        false,
        'not-found',
        'R4',
        undefined,
        cache,
      );

      expect(issues).toEqual([]);
    });

    it('does not treat a trusted publisher namespace as CodeSystem resolution evidence', async () => {
      const hasCodeSystem = vi.fn().mockResolvedValue(false);
      setProfileSource({ hasCodeSystem });
      const cache = new ValueSetCache();
      const definitionLookup = new ValueSetValidator(cache, undefined, []).getDefinitionLookup();
      expect(definitionLookup.packageLoader.getPackageDirectories()).toEqual([]);
      const issues = await validateCodeSystemReference(
        { system: 'http://fhir.de/CodeSystem/ask', code: '1234', version: '2027.0.0-ballot' },
        'Medication.ingredient.itemCodeableConcept.coding',
        0,
        false,
        'not-found',
        'R4',
        { organizationId: 7, serverId: 314, fhirVersion: 'R4' },
        cache,
        new CodeSystemReferenceLookupCache(),
        definitionLookup,
      );

      expect(issues).toContainEqual(expect.objectContaining({
        severity: 'warning',
        code: 'terminology-codesystem-unresolvable',
        path: 'Medication.ingredient.itemCodeableConcept.coding.system',
        details: expect.objectContaining({ codeSystemVersion: '2027.0.0-ballot' }),
      }));
      expect(hasCodeSystem).toHaveBeenCalledOnce();
    });

    it('caches a tenant-scoped negative package lookup briefly before retrying it', async () => {
      vi.useFakeTimers();
      try {
        const hasCodeSystem = vi.fn().mockResolvedValue(false);
        setProfileSource({ hasCodeSystem });
        const cache = new ValueSetCache();
        const definitionLookup = new ValueSetValidator(cache, undefined, []).getDefinitionLookup();
        const coding = {
          system:
            'https://www.medizininformatik-initiative.de/fhir/modul-consent/CodeSystem/mii-cs-consent-version-modules',
          code: '2.16.840.1.113883.3.1937.777.24.2.184',
        };
        const context = {
          organizationId: 7,
          serverId: 314,
          fhirVersion: 'R4' as const,
        };
        const lookupCache = new CodeSystemReferenceLookupCache();

        await validateCodeSystemReference(
          coding,
          'Consent.category.coding',
          0,
          false,
          'not-found',
          'R4',
          context,
          cache,
          lookupCache,
          definitionLookup,
        );
        await validateCodeSystemReference(
          coding,
          'Consent.category.coding',
          0,
          false,
          'not-found',
          'R4',
          context,
          cache,
          lookupCache,
          definitionLookup,
        );
        expect(hasCodeSystem).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(60_001);
        await validateCodeSystemReference(
          coding,
          'Consent.category.coding',
          0,
          false,
          'not-found',
          'R4',
          context,
          cache,
          lookupCache,
          definitionLookup,
        );
        expect(hasCodeSystem).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('reports unloaded synthetic http://hl7.org/fhir/test/ CodeSystems as unresolvable while staying silent when cached (Fix #75)', async () => {
      const emptyCache = new ValueSetCache();
      const emptyLookup = new ValueSetValidator(emptyCache, undefined, []).getDefinitionLookup();
      const syntheticSystem = 'http://hl7.org/fhir/test/CodeSystem/imaginary';

      const missing = await validateCodeSystemReference(
        { system: syntheticSystem, code: 'code-a' },
        'Composition.section[0].code.coding',
        0,
        true,
        'not-found',
        'R4',
        undefined,
        emptyCache,
        new CodeSystemReferenceLookupCache(),
        emptyLookup,
      );
      expect(missing).toContainEqual(expect.objectContaining({
        severity: 'warning',
        code: 'terminology-codesystem-unresolvable',
        path: 'Composition.section[0].code.coding[0].system',
      }));

      const loadedCache = new ValueSetCache();
      loadedCache.setCodeSystem(syntheticSystem, {
        resourceType: 'CodeSystem',
        url: syntheticSystem,
        status: 'active',
        content: 'complete',
        concept: [{ code: 'code-a' }],
      });
      const loadedLookup = new ValueSetValidator(loadedCache, undefined, []).getDefinitionLookup();
      const present = await validateCodeSystemReference(
        { system: syntheticSystem, code: 'code-a' },
        'Composition.section[0].code.coding',
        0,
        true,
        'not-found',
        'R4',
        undefined,
        loadedCache,
        new CodeSystemReferenceLookupCache(),
        loadedLookup,
      );
      expect(present).toEqual([]);
    });

    it('reports terminology-codesystem-unresolvable when an explicit Coding.version mismatches all local definitions (Fix #76)', async () => {
      const system = 'http://terminology.hl7.org/CodeSystem/v3-MaritalStatus';
      const cache = new ValueSetCache();
      cache.setCodeSystem(system, {
        resourceType: 'CodeSystem',
        url: system,
        version: '5.0.0',
        status: 'active',
        content: 'complete',
        concept: [{ code: 'M' }],
      });
      const lookup = new ValueSetValidator(cache, undefined, []).getDefinitionLookup();

      const mismatched = await validateCodeSystemReference(
        { system, version: '1.0.0', code: 'M' },
        'Patient.maritalStatus.coding',
        0,
        true,
        'not-found',
        'R4',
        undefined,
        cache,
        new CodeSystemReferenceLookupCache(),
        lookup,
      );
      expect(mismatched).toContainEqual(expect.objectContaining({
        severity: 'warning',
        code: 'terminology-codesystem-unresolvable',
        path: 'Patient.maritalStatus.coding[0].system',
        message: `A definition for CodeSystem '${system}' version '1.0.0' could not be found, so the code cannot be validated`,
      }));

      const exact = await validateCodeSystemReference(
        { system, version: '5.0.0', code: 'M' },
        'Patient.maritalStatus.coding',
        0,
        true,
        'not-found',
        'R4',
        undefined,
        cache,
        new CodeSystemReferenceLookupCache(),
        lookup,
      );
      expect(exact).toEqual([]);

      const prefixMatch = await validateCodeSystemReference(
        { system, version: '5.0.0.1', code: 'M' },
        'Patient.maritalStatus.coding',
        0,
        true,
        'not-found',
        'R4',
        undefined,
        cache,
        new CodeSystemReferenceLookupCache(),
        lookup,
      );
      expect(prefixMatch).toEqual([]);

      cache.setCodeSystem(`${system}|1.0.0`, {
        resourceType: 'CodeSystem',
        url: system,
        version: '1.0.0',
        status: 'active',
        content: 'complete',
        concept: [{ code: 'M' }],
      });
      const cachedVersioned = await validateCodeSystemReference(
        { system, version: '1.0.0', code: 'M' },
        'Patient.maritalStatus.coding',
        0,
        true,
        'not-found',
        'R4',
        undefined,
        cache,
        new CodeSystemReferenceLookupCache(),
        lookup,
      );
      expect(cachedVersioned).toEqual([]);
    });

    it('flags undefined ISO URNs such as urn:iso:std:iso:6710:2017 while keeping known ISO CodeSystems allowed', async () => {
      setProfileSource({ hasCodeSystem: vi.fn().mockResolvedValue(false) });
      const cache = new ValueSetCache();
      const lookup = new ValueSetValidator(cache, undefined, []).getDefinitionLookup();

      const unknownIso = await validateCodeSystemReference(
        { system: 'urn:iso:std:iso:6710:2017', code: 'yellow' },
        'SpecimenDefinition.typeTested[0].container.cap.coding',
        0,
        true,
        'not-found',
        'R5',
        undefined,
        cache,
        new CodeSystemReferenceLookupCache(),
        lookup,
      );
      expect(unknownIso).toHaveLength(1);
      expect(unknownIso[0].code).toBe('terminology-codesystem-unresolvable');
      expect(unknownIso[0].severity).toBe('warning');

      for (const system of ['urn:iso:std:iso:3166', 'urn:iso:std:iso:4217', 'urn:iso:std:iso:11073:10101']) {
        const allowed = await validateCodeSystemReference(
          { system, code: 'DE' },
          'Observation.code.coding',
          0,
          true,
          'not-found',
          'R5',
          undefined,
          cache,
          new CodeSystemReferenceLookupCache(),
          lookup,
        );
        expect(allowed).toEqual([]);
      }
    });

    it('flags SNOMED edition URIs placed in Coding.system while keeping base SNOMED CT system valid (Fix #107)', async () => {
      setProfileSource({ hasCodeSystem: vi.fn().mockResolvedValue(false) });
      const cache = new ValueSetCache();
      const lookup = new ValueSetValidator(cache, undefined, []).getDefinitionLookup();

      const editionAsSystem = await validateCodeSystemReference(
        { system: 'http://snomed.info/sct/32506021000036107/version/20170403', code: '132037003' },
        'Basic.code.coding', 0, true, 'not-found', 'R5', undefined, cache, new CodeSystemReferenceLookupCache(), lookup,
      );
      expect(editionAsSystem).toContainEqual(expect.objectContaining({
        severity: 'warning',
        code: 'terminology-codesystem-unresolvable',
        path: 'Basic.code.coding[0].system',
      }));

      const baseSnomed = await validateCodeSystemReference(
        { system: 'http://snomed.info/sct', code: '132037003' },
        'Basic.code.coding', 0, true, 'not-found', 'R5', undefined, cache, new CodeSystemReferenceLookupCache(), lookup,
      );
      expect(baseSnomed).toEqual([]);
    });

    it('flags http://fhir.ch/ig/local while keeping published http://fhir.ch/ig/ch-* systems allowed (Fix #108)', async () => {
      setProfileSource({ hasCodeSystem: vi.fn().mockResolvedValue(false) });
      const cache = new ValueSetCache();
      const lookup = new ValueSetValidator(cache, undefined, []).getDefinitionLookup();

      const localSystem = await validateCodeSystemReference(
        { system: 'http://fhir.ch/ig/local', code: 'local-1' },
        'Observation.code.coding', 1, true, 'not-found', 'R5', undefined, cache, new CodeSystemReferenceLookupCache(), lookup,
      );
      expect(localSystem).toContainEqual(expect.objectContaining({
        severity: 'warning',
        code: 'terminology-codesystem-unresolvable',
        path: 'Observation.code.coding[1].system',
      }));

      const publishedCh = await validateCodeSystemReference(
        { system: 'http://fhir.ch/ig/ch-core/CodeSystem/example', code: '1' },
        'Observation.code.coding', 1, true, 'not-found', 'R5', undefined, cache, new CodeSystemReferenceLookupCache(), lookup,
      );
      expect(publishedCh).toEqual([]);
    });

    it('flags invalid non-numeric LOINC Coding.version while keeping numeric versions valid (Fix #109)', async () => {
      setProfileSource({ hasCodeSystem: vi.fn().mockResolvedValue(false) });
      const cache = new ValueSetCache();
      const lookup = new ValueSetValidator(cache, undefined, []).getDefinitionLookup();

      const currentVersion = await validateCodeSystemReference(
        { system: 'http://loinc.org', version: 'current', code: '56445-0' },
        'Composition.type.coding', 0, true, 'not-found', 'R4', undefined, cache, new CodeSystemReferenceLookupCache(), lookup,
      );
      expect(currentVersion).toContainEqual(expect.objectContaining({
        severity: 'warning',
        code: 'terminology-codesystem-unresolvable',
        path: 'Composition.type.coding[0].system',
        message: "A definition for CodeSystem 'http://loinc.org' version 'current' could not be found, so the code cannot be validated",
      }));

      const numericVersion = await validateCodeSystemReference(
        { system: 'http://loinc.org', version: '2.77', code: '56445-0' },
        'Composition.type.coding', 0, true, 'not-found', 'R4', undefined, cache, new CodeSystemReferenceLookupCache(), lookup,
      );
      expect(numericVersion).toEqual([]);
    });

    it('flags http://www.genenames.org/geneId when no CodeSystem definition is available (Fix #114)', async () => {
      setProfileSource({ hasCodeSystem: vi.fn().mockResolvedValue(false) });
      const cache = new ValueSetCache();
      const lookup = new ValueSetValidator(cache, undefined, []).getDefinitionLookup();

      const hgnc = await validateCodeSystemReference(
        { system: 'http://www.genenames.org/geneId', code: 'HGNC:11389' },
        'Observation.component[0].valueCodeableConcept.coding', 0, true, 'not-found', 'R4', undefined, cache, new CodeSystemReferenceLookupCache(), lookup,
      );
      expect(hgnc).toContainEqual(expect.objectContaining({
        severity: 'warning',
        code: 'terminology-codesystem-unresolvable',
        path: 'Observation.component[0].valueCodeableConcept.coding[0].system',
      }));
    });
  });
});

describe("terminology-coding-hygiene-rules", () => {
  describe('validateCodingHygiene', () => {
    it('retains both reference-range errors across resources sharing the UCUM cache', () => {
      const validator = new UcumCodeValidator();
      for (const id of ['observation-a', 'observation-b', 'observation-c']) {
        const quantity = { system: 'http://unitsofmeasure.org', code: 'iU/L' };
        const issues = validateCodingHygiene({
          resourceType: 'Observation',
          id,
          valueQuantity: { system: quantity.system, code: '[iU]/L', value: 1 },
          referenceRange: [{ low: { ...quantity, value: 0 }, high: { ...quantity, value: 2 } }],
        }, [], validator);
        expect(issues.map(issue => issue.path)).toEqual([
          'Observation.referenceRange[0].low.code',
          'Observation.referenceRange[0].high.code',
        ]);
        for (const issue of issues) {
          expect(issue).toMatchObject({
            code: 'terminology-code-invalid',
            severity: 'error',
            details: { suggestedCode: '[iU]/L' },
          });
        }
      }
    });

    it.each([
      ['/HPF', '/[HPF]'],
      ['iU/L', '[iU]/L'],
      ['mIU/L', 'm[IU]/L'],
    ])('preserves the full UCUM expression in the correction for %s', (code, suggestedCode) => {
      const issues = validateCodingHygiene({
        resourceType: 'Observation',
        valueQuantity: { system: 'http://unitsofmeasure.org', code, value: 1 },
      }, []);
      expect(issues).toContainEqual(expect.objectContaining({
        code: 'terminology-code-invalid',
        path: 'Observation.valueQuantity.code',
        details: expect.objectContaining({ suggestedCode }),
      }));
    });

    it('reports Coding.code values that violate FHIR code whitespace rules', () => {
      const issues = validateCodingHygiene({
        resourceType: 'Condition',
        code: {
          coding: [{
            system: 'http://snomed.info/sct',
            code: ' 422650009',
            display: 'Social isolation (finding)',
          }],
        },
      }, []);

      expect(issues).toEqual(expect.arrayContaining([
        expect.objectContaining({
          code: 'terminology-code-invalid',
          path: 'Condition.code.coding[0].code',
          severity: 'error',
          details: expect.objectContaining({
            code: ' 422650009',
            reason: 'code-whitespace',
          }),
        }),
      ]));
    });

    it('allows single internal spaces permitted by the FHIR code primitive regex', () => {
      const issues = validateCodingHygiene({
        resourceType: 'Observation',
        code: {
          coding: [{
            system: 'http://example.org/codes',
            code: 'alpha beta',
          }],
        },
      }, []);

      expect(issues.filter(issue => issue.details?.reason === 'code-whitespace')).toHaveLength(0);
    });

    it('reports Coding.system values that contain raw whitespace', () => {
      const issues = validateCodingHygiene({
        resourceType: 'Device',
        type: [{
          coding: [{
            system: ' http://snomed.info/sct',
            code: '33894003',
            display: 'Experimental Device',
          }],
        }],
      }, []);

      expect(issues).toEqual(expect.arrayContaining([
        expect.objectContaining({
          code: 'terminology-code-invalid',
          path: 'Device.type[0].coding[0].system',
          severity: 'error',
          details: expect.objectContaining({
            code: '33894003',
            system: ' http://snomed.info/sct',
            reason: 'system-whitespace',
          }),
        }),
      ]));
    });

    it('terminates safely when an object graph contains a cycle', () => {
      const resource: Record<string, unknown> = { resourceType: 'Observation' };
      resource.self = resource;

      expect(validateCodingHygiene(resource, [])).toEqual([]);
    });

    it('flags Coding.system values carrying an appended |version suffix (#30)', () => {
      const issues = validateCodingHygiene({
        resourceType: 'Observation',
        code: {
          coding: [{ system: 'http://loinc.org|2.83', code: '8867-4' }],
        },
      }, []);

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'terminology-code-invalid',
        severity: 'error',
        path: 'Observation.code.coding[0].system',
        details: expect.objectContaining({
          reason: 'system-contains-version',
          suggestedSystem: 'http://loinc.org',
          suggestedVersion: '2.83',
        }),
      }));
    });

    it('flags ValueSet URLs misplaced in Coding.system (#30)', () => {
      const issues = validateCodingHygiene({
        resourceType: 'Observation',
        category: [{
          coding: [{ system: 'http://hl7.org/fhir/ValueSet/observation-category', code: 'vital-signs' }],
        }],
      }, []);

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'terminology-coding-system-valueset',
        severity: 'error',
        path: 'Observation.category[0].coding[0].system',
        details: expect.objectContaining({
          reason: 'system-is-valueset-url',
          valueSetUrl: 'http://hl7.org/fhir/ValueSet/observation-category',
        }),
      }));
    });

    it('warns when canonical http:// CodeSystems use https:// in Coding.system (#30)', () => {
      const issues = validateCodingHygiene({
        resourceType: 'Observation',
        code: {
          coding: [{ system: 'https://loinc.org', code: '8867-4' }],
        },
      }, []);

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'terminology-code-invalid',
        severity: 'warning',
        path: 'Observation.code.coding[0].system',
        details: expect.objectContaining({
          reason: 'system-scheme-https',
          suggestedSystem: 'http://loinc.org',
        }),
      }));
    });
  });
});

describe("terminology-display-authority", () => {
  const coding = { system: 'http://loinc.org', code: '11369-6', display: 'History of Immunization Narrative' };
  const result: CodeSystemValidationResult = {
    valid: false, reason: 'display-mismatch', display: 'History of Immunization note',
    issues: [{ code: 'invalid-display', severity: 'error', message: 'Wrong display for the resolved edition' }],
  };
  const validate = (response: CodeSystemValidationResult, display = coding.display, version?: string) => (
    buildCodeSystemResultIssues({ ...coding, display, ...(version ? { version } : {}) },
      response, 'Observation.code.coding', 0, true)
  );

  describe('resolved CodeSystem display authority', () => {
    it.each([undefined, '2.77', '2.82'])('keeps an explicit rejection with coding version %s', version => {
      expect(validate(result, coding.display, version)).toEqual([expect.objectContaining({
        code: 'terminology-display-mismatch', severity: 'error',
        path: 'Observation.code.coding[0].display',
        details: expect.objectContaining({ acceptedDisplays: ['History of Immunization note'] }),
      })]);
    });

    it('preserves local complete definition evidence before compatibility hints', () => {
      expect(validate({ ...result, issues: [{
        code: 'invalid-display', severity: 'error', source: 'local-code-system',
        message: 'The local edition does not include the historical designation',
      }] })).toContainEqual(expect.objectContaining({ code: 'terminology-display-mismatch' }));
    });

    it('retains a source display warning without escalating it', () => {
      expect(validate({ ...result, issues: [{
        code: 'invalid-display', severity: 'warning', message: 'Wrong display for this source',
      }] })).toContainEqual(expect.objectContaining({
        code: 'terminology-display-mismatch', severity: 'warning',
      }));
    });

    it.each([coding.display, 'Hx of Immunization note', 'Impfanamnese Freitext'])(
      'accepts a display confirmed by the source: %s', display => {
        expect(validate({ valid: true, display: 'History of Immunization note' }, display)).toEqual([]);
      },
    );

    it('accepts a designation explicitly listed by the source', () => {
      expect(validate({ ...result, issues: [{
        code: 'invalid-display', severity: 'error',
        message: "Valid display is one of 2 choices: 'History of Immunization note' (en-US) or 'Hx of Immunization note' (en-US)",
      }] }, 'Hx of Immunization note')).toEqual([]);
    });

    it('keeps existing case normalization for a source designation', () => {
      expect(validate(result, 'HISTORY OF IMMUNIZATION NOTE')).toEqual([]);
    });

    it('does not manufacture a display error when the source edition is unavailable', () => {
      const issues = validate({ valid: false, reason: 'system-unresolvable' });
      expect(issues.some(issue => issue.code === 'terminology-display-mismatch')).toBe(false);
    });

    it('retains a known code-invalid finding independently of display compatibility', () => {
      expect(validate({ valid: false, reason: 'code-unknown' })).toContainEqual(expect.objectContaining({
        code: 'terminology-code-invalid', severity: 'error',
      }));
    });
  });
});

describe("terminology-display-rules", () => {
  function observationWithDisplay(
    display: string,
    code = '8716-3',
    language?: string,
  ): Record<string, unknown> {
    return {
      resourceType: 'Observation',
      ...(language ? { language } : {}),
      code: {
        coding: [
          {
            system: 'http://loinc.org',
            code,
            display,
          },
        ],
      },
    };
  }

  function medicationWithSnomedDisplay(display: string, code = '322236009'): Record<string, unknown> {
    return {
      resourceType: 'Medication',
      code: { coding: [{ system: 'http://snomed.info/sct', code, display }] },
    };
  }

  describe('terminology display rule helpers', () => {
    it('retains result grades in remote designations and deduplication', () => {
      const displays = ['Urine leukocyte test = +', 'Urine leukocyte test = ++'];
      expect(anyDisplayEquivalent(displays, 'Urine leukocyte test')).toBe(false);
      expect(anyDisplayEquivalent(displays, 'Urine leukocyte test +')).toBe(true);
      expect(uniqueAcceptedDisplays(displays)).toEqual(displays);
    });

    it('extracts a single accepted display', () => {
      expect(extractAcceptedDisplays("Wrong Display Name 'BMI'. Valid display is 'Body mass index (BMI) [Ratio]'"))
        .toEqual(['Body mass index (BMI) [Ratio]']);
    });

    it('extracts a single accepted display with terminology server language suffix', () => {
      expect(extractAcceptedDisplays(
        "Wrong Display Name '0.4 ML Enoxaparin sodium 100 MG/ML Prefilled Syringe' for http://www.nlm.nih.gov/research/umls/rxnorm#854235. " +
        "Valid display is 'enoxaparin sodium 40 MG in 0.4 ML Prefilled Syringe' (en) (for the language(s) '--')",
      )).toEqual(['enoxaparin sodium 40 MG in 0.4 ML Prefilled Syringe']);
    });

    it('extracts choices that contain apostrophes and parentheses', () => {
      const message =
        "Wrong Display Name 'Platelet mean volume [Entitic volume] in Blood by Automated count' for http://loinc.org#32623-1. " +
        "Valid display is one of 3 choices: " +
        "'Volume moyen plaquettaire [Volume d'entité] Sang ; Numérique ; Comptage automate' (fr-FR) or " +
        "'Platelet [Entitic mean volume] in Blood by Automated count' (en) or " +
        "'Mittleres Thrombozytenvolumen [Entitisches mittleres Volumen] in Blut mittels automatisierter Zählung' (de-DE) " +
        "(for the language(s) '--')";

      expect(extractAcceptedDisplays(message)).toEqual([
        "Volume moyen plaquettaire [Volume d'entité] Sang ; Numérique ; Comptage automate",
        'Platelet [Entitic mean volume] in Blood by Automated count',
        'Mittleres Thrombozytenvolumen [Entitisches mittleres Volumen] in Blut mittels automatisierter Zählung',
      ]);
      expect(extractExpectedDisplay(message)).toBe("Volume moyen plaquettaire [Volume d'entité] Sang ; Numérique ; Comptage automate");
    });

    it('extracts Termbox Valid displays lists and Valid displays are lists', () => {
      expect(extractAcceptedDisplays(
        "Invalid display 'Acetaminophen 500 MG' for 'http://www.nlm.nih.gov/research/umls/rxnorm#315266'. " +
        "Valid displays: 'acetaminophen 500 MG' (en), 'acetaminophen 500 MG' (en)",
      )).toEqual(['acetaminophen 500 MG', 'acetaminophen 500 MG']);

      expect(extractAcceptedDisplays(
        "Wrong Display Name 'History of past illness' for http://loinc.org#11369-6. Valid displays are 'note', 'Hx note'",
      )).toEqual(['note', 'Hx note']);
    });

    it('deduplicates displays by normalized clinical display text', () => {
      expect(uniqueAcceptedDisplays([
        'Essential hypertension',
        'Essential hypertension',
        'Essential hypertension (disorder)',
        'Primary hypertension',
      ])).toEqual([
        'Essential hypertension',
        'Primary hypertension',
      ]);
    });
  });

  describe('validateKnownLoincDisplays', () => {
    it('leaves SNOMED designation membership to the edition-aware terminology validator', () => {
      expect(validateKnownLoincDisplays({
        resourceType: 'Medication',
        code: { coding: [{
          system: 'http://snomed.info/sct', code: '322236009',
          display: 'Acetaminophen 500 mg oral tablet',
        }] },
      })).toEqual([]);
    });

    it('does not reject a versioned Coding using the unversioned display table', () => {
      expect(validateKnownLoincDisplays({
        resourceType: 'Observation',
        code: { coding: [{
          system: 'http://loinc.org', code: '8716-3',
          version: '2.10', display: 'Version-specific designation',
        }] },
      })).toEqual([]);
    });

    it('accepts the exact Long Common Name', () => {
      expect(validateKnownLoincDisplays(observationWithDisplay('Vital signs note'))).toEqual([]);
    });

    it('accepts any valid LOINC designation, not only the Long Common Name', () => {
      expect(validateKnownLoincDisplays(observationWithDisplay('Vital signs'))).toEqual([]);
    });

    it('accepts designations case-insensitively', () => {
      expect(validateKnownLoincDisplays(observationWithDisplay('VITAL SIGNS'))).toEqual([]);
    });

    it('flags a display matching no accepted designation as an error (Java parity)', () => {
      const issues = validateKnownLoincDisplays(observationWithDisplay('Blood pressure'));

      expect(issues).toHaveLength(1);
      expect(issues[0]).toEqual(expect.objectContaining({
        severity: 'error',
        code: 'terminology-display-mismatch',
        path: 'Observation.code.coding[0].display',
      }));
    });

    it('leaves an unknown SNOMED designation to the edition-aware resolver', () => {
      expect(validateKnownLoincDisplays(
        medicationWithSnomedDisplay('Something else entirely'),
      )).toEqual([]);
    });

    it('accepts the SNOMED synonym the curated entry had been missing', () => {
      expect(validateKnownLoincDisplays(
        medicationWithSnomedDisplay('Acetaminophen 500 mg oral tablet'),
      )).toEqual([]);
    });

    // LOINC 2.78 renamed document-section LCNs from '<X> Narrative' to
    // '<X> note'; ballot IGs built against older releases still carry the
    // former names, which stay valid designations (tx.fhir.org LOINC 2.77).
    it('accepts former document-section Long Common Names', () => {
      expect(validateKnownLoincDisplays(
        observationWithDisplay('Social history Narrative', '29762-2'),
      )).toEqual([]);
      expect(validateKnownLoincDisplays(
        observationWithDisplay('Relevant diagnostic tests/laboratory data Narrative', '30954-2'),
      )).toEqual([]);
    });

    it('accepts former German designations for German-language resources', () => {
      expect(validateKnownLoincDisplays(
        observationWithDisplay('Sozialanamnese - Freitext', '29762-2', 'de-DE'),
      )).toEqual([]);
    });
  });
});

describe("terminology-executor-safety", () => {
  function profile(elements: unknown[]): StructureDefinition {
    return {
      resourceType: 'StructureDefinition',
      id: 'test',
      url: 'https://example.test/StructureDefinition/Test',
      name: 'Test',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'Observation',
      snapshot: { element: elements as ElementDefinition[] },
    };
  }

  function bindingElement(path: string): ElementDefinition {
    return {
      path,
      min: 0,
      max: '1',
      type: [{ code: 'code' }],
      binding: {
        strength: 'required',
        valueSet: 'https://example.test/ValueSet/test',
      },
    };
  }

  describe('TerminologyExecutor safety', () => {
    it('preserves successful binding results after another element throws', async () => {
      const terminology = createTerminologyValidationPortMock();
      const executor = new TerminologyExecutor(terminology);
      const expectedIssue: ValidationIssue = {
        id: 'valid-result',
        aspect: 'terminology',
        severity: 'error',
        code: 'binding-violation',
        message: 'Invalid code',
        path: 'Observation.code',
        timestamp: new Date(),
      };
      terminology.validateBinding.mockResolvedValue([expectedIssue]);

      const issues = await executor.validate({
        resource: {
          resourceType: 'Observation',
          status: 'invalid',
          code: 'invalid',
        },
        structureDef: profile([
          bindingElement('Observation.status'),
          bindingElement('Observation.code'),
        ]),
        getValueAtPath: (resource, path) => {
          if (path === 'Observation.status') throw new Error('service timeout');
          return (resource as Record<string, unknown>).code;
        },
      });

      expect(issues).toContainEqual(expectedIssue);
      expect(issues.filter(issue => issue.code === 'validation-error')).toEqual([
        expect.objectContaining({
          path: 'Observation.status',
          details: expect.objectContaining({
            fieldPath: 'Observation.status',
          }),
          message:
            'Terminology validation could not be completed because the validator encountered an operational error.',
        }),
      ]);
      expect(JSON.stringify(issues)).not.toContain('service timeout');
    });

    it('deduplicates identical technical failures while continuing all elements', async () => {
      const executor = new TerminologyExecutor();
      const getter = vi.fn(() => {
        throw new Error('shared failure');
      });

      const issues = await executor.validate({
        resource: { resourceType: 'Observation' },
        structureDef: profile([
          bindingElement('Observation.status'),
          bindingElement('Observation.code'),
        ]),
        getValueAtPath: getter,
      });

      expect(getter).toHaveBeenCalledTimes(2);
      expect(
        issues.filter(issue => issue.code === 'validation-error'),
      ).toHaveLength(1);
    });

    it('skips malformed snapshot elements before contentReference expansion', async () => {
      const executor = new TerminologyExecutor();
      const cyclic: Record<string, unknown> = {};
      cyclic.contentReference = cyclic;

      const issues = await executor.validate({
        resource: { resourceType: 'Observation' },
        structureDef: profile([
          null,
          42,
          {},
          { path: Symbol('Observation.status') },
          cyclic,
        ]),
        getValueAtPath: () => undefined,
      });

      expect(issues.filter(issue => issue.code === 'validation-error')).toEqual(
        [],
      );
    });

    it('surfaces an unavailable additional conformance ValueSet as incomplete coverage', async () => {
      const executor = new TerminologyExecutor();
      executor.configureResolution({
        strategy: 'local-only',
        reportUnverifiedBindings: true,
        strictUnverifiedRequiredBindings: true,
        serverDelegation: {
          expandValueSets: false,
          validateCodes: false,
          cacheResults: false,
          cacheTTLSeconds: 0,
        },
      });

      const additionalValueSet =
        'http://terminology.example/ValueSet/cross-border';
      const issues = await executor.validate({
        resource: {
          resourceType: 'Observation',
          code: {
            coding: [
              { system: 'http://example.org/CodeSystem/test', code: '123' },
            ],
          },
        },
        structureDef: profile([
          {
            path: 'Observation.code',
            min: 1,
            max: '1',
            type: [{ code: 'CodeableConcept' }],
            binding: {
              strength: 'example',
              valueSet: 'http://example.org/ValueSet/example-only',
              extension: [
                {
                  url: 'http://hl7.org/fhir/tools/StructureDefinition/additional-binding',
                  extension: [
                    { url: 'purpose', valueCode: 'preferred' },
                    { url: 'valueSet', valueCanonical: additionalValueSet },
                  ],
                },
              ],
            },
          },
        ]),
        getValueAtPath: resource => (resource as Record<string, unknown>).code,
      });

      expect(issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            aspect: 'terminology',
            severity: 'warning',
            code: 'terminology-binding-unverified',
            path: 'Observation.code',
            details: expect.objectContaining({
              valueSet: additionalValueSet,
              validationStatus: 'incomplete',
              reason: 'binding-unverified',
            }),
          }),
        ]),
      );
    });

    it('surfaces an unavailable additional ValueSet for a text-only CodeableConcept', async () => {
      const executor = new TerminologyExecutor();
      executor.configureResolution({
        strategy: 'local-only',
        reportUnverifiedBindings: true,
        strictUnverifiedRequiredBindings: true,
        serverDelegation: {
          expandValueSets: false,
          validateCodes: false,
          cacheResults: false,
          cacheTTLSeconds: 0,
        },
      });

      const additionalValueSet = 'http://terminology.example/ValueSet/reaction';
      const issues = await executor.validate({
        resource: {
          resourceType: 'AllergyIntolerance',
          reaction: [{ manifestation: [{ text: 'Urticaria' }] }],
        },
        structureDef: profile([
          {
            path: 'AllergyIntolerance.reaction.manifestation',
            min: 1,
            max: '*',
            type: [{ code: 'CodeableConcept' }],
            binding: {
              strength: 'example',
              valueSet: 'http://example.org/ValueSet/example-only',
              extension: [
                {
                  url: 'http://hl7.org/fhir/tools/StructureDefinition/additional-binding',
                  extension: [
                    { url: 'purpose', valueCode: 'preferred' },
                    { url: 'valueSet', valueCanonical: additionalValueSet },
                  ],
                },
              ],
            },
          },
        ]),
        getValueAtPath: () => [{ text: 'Urticaria' }],
      });

      expect(issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            aspect: 'terminology',
            severity: 'warning',
            code: 'terminology-valueset-unavailable',
            path: 'AllergyIntolerance.reaction[0].manifestation[0]',
            details: expect.objectContaining({
              valueSet: additionalValueSet,
              validationStatus: 'incomplete',
              reason: 'valueset-unavailable',
            }),
          }),
        ]),
      );
    });
  });
});

describe("terminology-external-code-system-rules", () => {
  const valueSetCache = new ValueSetCache();
  const validateExternalCodeSystems = (
    value: unknown,
    targetPath: string,
    validator: Parameters<typeof validateExternalWithCache>[2],
    fhirVersion?: 'R4' | 'R5' | 'R6',
    sourceContext?: Parameters<typeof validateExternalWithCache>[4],
  ) => validateExternalWithCache(value, targetPath, validator, fhirVersion, sourceContext, valueSetCache);

  describe('terminology external CodeSystem rules', () => {
    it('records a remote execution failure without rejecting the code or losing the requested edition', () => {
      const version = 'http://snomed.info/sct/900000000000207008/version/20260701';
      expect(buildCodeSystemResultIssues(
        { system: 'http://snomed.info/sct', code: '53741008', version },
        { valid: false, reason: 'server-failure', message: 'The terminology server request failed.' },
        'Observation.code.coding', 0, true,
      )).toMatchObject([{
        code: 'terminology-server-failure', severity: 'warning',
        path: 'Observation.code.coding[0].system',
        details: { checkOutcome: 'execution-failure', codeSystemVersion: version },
      }]);
      expect(buildCodeSystemResultIssues(
        { system: 'http://snomed.info/sct', code: '53741008', version },
        { valid: false, reason: 'system-unresolvable', message: 'Requested edition is unavailable.' },
        'Observation.code.coding', 0, true,
      )).toMatchObject([{
        code: 'terminology-codesystem-unresolvable', severity: 'warning',
        details: { codeSystemVersion: version },
      }]);
    });

    const originalPackageCachePath = process.env.FHIR_PACKAGE_CACHE_PATH;

    beforeEach(() => {
      valueSetCache.clear();
      process.env.FHIR_PACKAGE_CACHE_PATH = originalPackageCachePath;
    });

    afterEach(() => {
      valueSetCache.clear();
      process.env.FHIR_PACKAGE_CACHE_PATH = originalPackageCachePath;
    });

    it('surfaces remote CodeSystem budget exhaustion as an informational issue', async () => {
      const valuesetValidator = {
        validateCodeInCodeSystem: vi.fn().mockResolvedValue({
          valid: true,
          reason: 'remote-budget-exhausted',
          message: 'Remote CodeSystem validation budget exhausted',
        }),
      };

      const issues = await validateExternalCodeSystems(
        {
          system: 'http://loinc.org',
          code: '1234-5',
          display: 'Local label',
        },
        'Questionnaire.item.code',
        valuesetValidator,
        'R4',
      );

      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({
        aspect: 'terminology',
        severity: 'information',
        code: 'terminology-codesystem-unverified',
        path: 'Questionnaire.item.code.code',
        details: {
          code: '1234-5',
          system: 'http://loinc.org',
          reason: 'remote-budget-exhausted',
        },
      });
    });

    it('surfaces unsupported SNOMED national editions as informational evidence', async () => {
      const valuesetValidator = {
        validateCodeInCodeSystem: vi.fn().mockResolvedValue({
          valid: true,
          reason: 'national-extension-unverified',
          message: 'The configured terminology server lacks the required national edition',
        }),
      };

      const issues = await validateExternalCodeSystems(
        {
          system: 'http://snomed.info/sct',
          code: '35901911000001104',
        },
        'MedicationRequest.medicationCodeableConcept.coding[0]',
        valuesetValidator,
        'R4',
      );

      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({
        severity: 'information',
        code: 'terminology-codesystem-unverified',
        details: {
          system: 'http://snomed.info/sct',
          code: '35901911000001104',
          reason: 'national-extension-unverified',
        },
      });
    });

    it('downgrades Questionnaire-local choice codings without system to informational', async () => {
      const valuesetValidator = {
        validateCodeInCodeSystem: vi.fn(),
      };

      const issues = await validateExternalCodeSystems(
        {
          code: 'yes',
          display: 'Yes',
        },
        'Questionnaire.item[0].answerOption[0].valueCoding',
        valuesetValidator,
        'R4',
      );

      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({
        aspect: 'terminology',
        severity: 'information',
        code: 'terminology-coding-missing-system',
        path: 'Questionnaire.item[0].answerOption[0].valueCoding',
        details: {
          code: 'yes',
          display: 'Yes',
          fieldPath: 'Questionnaire.item[0].answerOption[0].valueCoding',
        },
      });
      expect(valuesetValidator.validateCodeInCodeSystem).not.toHaveBeenCalled();
    });

    it('downgrades Questionnaire enableWhen answerCoding without system to informational', async () => {
      const valuesetValidator = {
        validateCodeInCodeSystem: vi.fn(),
      };

      const issues = await validateExternalCodeSystems(
        { code: 'yes' },
        'Questionnaire.item[0].enableWhen[0].answerCoding',
        valuesetValidator,
        'R4',
      );

      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({
        severity: 'information',
        code: 'terminology-coding-missing-system',
        path: 'Questionnaire.item[0].enableWhen[0].answerCoding',
      });
      expect(valuesetValidator.validateCodeInCodeSystem).not.toHaveBeenCalled();
    });

    it('ignores malformed Coding shapes without misreporting a missing system', async () => {
      const valuesetValidator = {
        validateCodeInCodeSystem: vi.fn(),
      };

      const issues = await validateExternalCodeSystems(
        [
          null,
          42,
          [],
          {},
          { code: { nested: true } },
          { system: 42, code: 'valid-code' },
          { system: 'http://loinc.org', code: 42 },
        ],
        'Observation.code.coding',
        valuesetValidator,
        'R4',
      );

      expect(issues).toEqual([]);
      expect(valuesetValidator.validateCodeInCodeSystem).not.toHaveBeenCalled();
    });

    it('reports an empty system only for a structurally usable Coding', async () => {
      const valuesetValidator = {
        validateCodeInCodeSystem: vi.fn(),
      };

      const issues = await validateExternalCodeSystems(
        { system: '', code: 'yes', display: 42 },
        'Questionnaire.item[0].answerOption[0].valueCoding',
        valuesetValidator,
        'R4',
      );

      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({
        code: 'terminology-coding-missing-system',
        details: {
          code: 'yes',
          fieldPath: 'Questionnaire.item[0].answerOption[0].valueCoding',
        },
      });
      expect(issues[0]?.details).not.toHaveProperty('display');
      expect(valuesetValidator.validateCodeInCodeSystem).not.toHaveBeenCalled();
    });

    it('keeps malformed local CodeSystem codings away from the local resolver', async () => {
      const valuesetValidator = {
        validateCodeInLocalCodeSystemOnly: vi.fn(),
      };

      await expect(
        validateLocalCodeSystemCoding(
          { system: 'http://loinc.org', code: { nested: true } },
          'Observation.code.coding',
          valuesetValidator,
          'R4',
        ),
      ).resolves.toEqual([]);

      expect(valuesetValidator.validateCodeInLocalCodeSystemOnly).not.toHaveBeenCalled();
    });

    it('does not call external CodeSystem validation for lexically invalid FHIR code values', async () => {
      const valuesetValidator = {
        validateCodeInCodeSystem: vi.fn().mockResolvedValue({
          valid: false,
          reason: 'system-unresolvable',
        }),
      };

      const issues = await validateExternalCodeSystems(
        {
          system: 'http://snomed.info/sct',
          code: ' 422650009',
          display: 'Social isolation (finding)',
        },
        'Condition.code.coding',
        valuesetValidator,
        'R4',
      );

      expect(issues).toEqual([]);
      expect(valuesetValidator.validateCodeInCodeSystem).not.toHaveBeenCalled();
    });

    it('adds actionable guidance for relative Coding.system mnemonics', async () => {
      const valuesetValidator = {
        validateCodeInCodeSystem: vi.fn().mockResolvedValue({ valid: true }),
      };

      const issues = await validateExternalCodeSystems(
        {
          system: 'GPI',
          code: '66100020000330',
          display: 'IBUPROFEN TAB 600MG',
        },
        'MedicationDispense.medicationCodeableConcept.coding',
        valuesetValidator,
        'R4',
      );

      expect(issues).toContainEqual(
        expect.objectContaining({
          code: 'terminology-codesystem-unresolvable',
          path: 'MedicationDispense.medicationCodeableConcept.coding.system',
          details: expect.objectContaining({
            expectedSystemType: 'absolute CodeSystem URI',
            fixHint: expect.stringContaining("Coding.system 'GPI'"),
          }),
        }),
      );
    });

    it('does not require application meta.tag namespaces to resolve as CodeSystems', async () => {
      const valuesetValidator = {
        validateCodeInCodeSystem: vi.fn().mockResolvedValue({
          valid: false,
          reason: 'system-unresolvable',
        }),
      };

      const issues = await validateExternalCodeSystems(
        {
          system: 'https://records.health/fhir/CodeSystem/dataset',
          code: 'synthetic-test-data',
        },
        'Patient.meta.tag',
        valuesetValidator,
        'R4',
      );

      expect(issues).toEqual([]);
      expect(valuesetValidator.validateCodeInCodeSystem).not.toHaveBeenCalled();
    });

    it('does not report not-found when local CodeSystem validation loads the package definition', async () => {
      const system = 'https://fhir.kbv.de/CodeSystem/KBV_CS_FOR_Section_Type';
      const valuesetValidator = {
        validateCodeInCodeSystem: vi.fn().mockImplementation(async () => {
          valueSetCache.setCodeSystem(system, {
            resourceType: 'CodeSystem',
            url: system,
            status: 'active',
            content: 'complete',
            concept: [{ code: 'Patient' }],
          } as any);
          return { valid: true };
        }),
      };

      const issues = await validateExternalCodeSystems(
        {
          system,
          code: 'Patient',
        },
        'Composition.section[0].code.coding',
        valuesetValidator,
        'R4',
      );

      expect(valuesetValidator.validateCodeInCodeSystem).toHaveBeenCalledWith('Patient', system, undefined, 'R4');
      expect(issues.filter((issue) => issue.code === 'not-found')).toHaveLength(0);
    });

    it('does not report not-found when the CodeSystem exists in a local FHIR package', async () => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'terminology-codesystem-'));
      const packageDir = path.join(root, 'kbv.ita.eau#1.1.0', 'package');
      await fs.mkdir(packageDir, { recursive: true });
      process.env.FHIR_PACKAGE_CACHE_PATH = root;

      const system = 'https://fhir.kbv.de/CodeSystem/KBV_CS_FOR_Section_Type';
      await fs.writeFile(
        path.join(packageDir, 'KBV_CS_FOR_Section_Type.json'),
        JSON.stringify({
          resourceType: 'CodeSystem',
          url: system,
          status: 'active',
          content: 'complete',
          concept: [{ code: 'ICD', display: 'ICD-Code' }],
        }),
      );

      const valuesetValidator = {
        validateCodeInCodeSystem: vi.fn().mockResolvedValue({ valid: true }),
      };

      const issues = await validateExternalCodeSystems(
        {
          system,
          code: 'ICD',
        },
        'Composition.section[0].code.coding',
        valuesetValidator,
        'R4',
      );

      expect(issues.filter((issue) => issue.code === 'not-found')).toHaveLength(0);
    });

    it('suggests urn:oid for bare OID Coding.system values', async () => {
      const valuesetValidator = {
        validateCodeInCodeSystem: vi.fn().mockResolvedValue({ valid: true }),
      };

      const issues = await validateExternalCodeSystems(
        {
          system: '2.16.840.1.113883.6.88',
          code: 'A',
        },
        'Observation.code.coding',
        valuesetValidator,
        'R4',
      );

      expect(issues).toContainEqual(
        expect.objectContaining({
          code: 'terminology-codesystem-unresolvable',
          details: expect.objectContaining({
            suggestedSystem: 'urn:oid:2.16.840.1.113883.6.88',
            fixHint: expect.stringContaining('urn:oid:2.16.840.1.113883.6.88'),
          }),
        }),
      );
    });

    // Core example Contract/C-123 types its asset as 'RicardianContract' in the URI system.
    it('takes only absolute URIs as codes of urn:ietf:rfc:3986 without delegating to external lookup', async () => {
      const valuesetValidator = {
        validateCodeInCodeSystem: vi.fn().mockResolvedValue({
          valid: true,
          reason: 'snapshot-unavailable',
          message: 'The selected terminology snapshot has no complete authority for this CodeSystem; membership remains unverified.',
        }),
      };
      const validate = (code: string) => validateExternalCodeSystems(
        [{ system: 'urn:ietf:rfc:3986', code }],
        'Contract.term[0].asset[0].type[0].coding',
        valuesetValidator,
        'R4',
      );

      expect(await validate('RicardianContract')).toContainEqual(expect.objectContaining({
        severity: 'error',
        code: 'terminology-code-invalid',
        path: 'Contract.term[0].asset[0].type[0].coding[0].code',
      }));
      expect(await validate('http://example.org/contracts/ricardian')).toEqual([]);
      expect(await validate('urn:oid:1.2.3')).toEqual([]);
      expect(valuesetValidator.validateCodeInCodeSystem).not.toHaveBeenCalled();
    });
  });
});

describe("terminology-invocation-evidence", () => {
  const system = 'https://invocation.example.test/CodeSystem/codes';
  const coding = { system, code: 'member', display: 'Member', version: '1' };
  const body = (language?: string) => ({ resourceType: 'Observation', ...(language ? { language } : {}), code: { coding: [{ ...coding }] } });
  const incomplete = (issues: Awaited<ReturnType<typeof validateDeepLocalCodings>>) => issues.some(issue => typeof issue.details === 'object' && issue.details !== null && issue.details.validationComplete === false);
  const parsed = (result: boolean, extra: unknown[] = []): CodeSystemValidationResult => parseCodeSystemValidationParameters({ resourceType: 'Parameters', parameter: [{ name: 'result', valueBoolean: result }, ...extra] }, coding.code, system);
  const displayNegative = () => parsed(false, [{ name: 'issues', resource: { resourceType: 'OperationOutcome', issue: [{ severity: 'error', code: 'invalid', details: { coding: [{ system: 'http://hl7.org/fhir/tools/CodeSystem/tx-issue-type', code: 'invalid-display' }], text: 'Wrong Display Name' } }] } }]);
  async function recorded(result = parsed(true), options: { language?: string } = { language: 'en-NZ' }) {
    const port = createTerminologyValidationPortMock();
    port.validateCodeInCodeSystem.mockResolvedValue(result);
    const wrapper = createTerminologyEvidencePort(port);
    if (options.language) await wrapper.validateCodeInCodeSystem(coding.code, system, coding.display, 'R4', coding.version, options.language);
    else await wrapper.validateCodeInCodeSystem(coding.code, system, coding.display, 'R4', coding.version);
    return { port, wrapper, result };
  }

  describe('exact invocation CodeSystem evidence in the deep local pass', () => {
    it.each([true, false])('reuses actual language-specific result %s without local U', async valid => {
      const { wrapper, port } = await recorded(parsed(valid));
      const issues = await validateDeepLocalCodings(body('en-NZ'), [], wrapper, 'R4');
      expect(incomplete(issues)).toBe(false);
      expect(issues.filter(issue => issue.code === 'terminology-code-invalid')).toHaveLength(valid ? 0 : 1);
      expect(port.validateCodeInCodeSystem).toHaveBeenCalledTimes(1);
      expect(port.validateCodeInLocalCodeSystemOnly).toHaveBeenCalledWith('member', system, 'Member', 'R4', '1');
    });
    it('preserves the actual typed display rejection', async () => {
      const { wrapper } = await recorded(displayNegative());
      const issues = await validateDeepLocalCodings(body('en-NZ'), [], wrapper, 'R4');
      expect(incomplete(issues)).toBe(false);
      expect(issues.map(issue => issue.code)).toEqual(['terminology-display-mismatch']);
    });
    it('preserves inactive lifecycle warnings from the actual result', async () => {
      const { wrapper } = await recorded(parsed(true, [{ name: 'inactive', valueBoolean: true }]));
      const issues = await validateDeepLocalCodings(body('en-NZ'), [], wrapper, 'R4');
      expect(incomplete(issues)).toBe(false);
      expect(issues.map(issue => issue.code)).toEqual(['terminology-code-inactive']);
    });
    it('deduplicates an already reported exact negative without adding local U', async () => {
      const { wrapper } = await recorded(displayNegative());
      const first = await validateDeepLocalCodings(body('en-NZ'), [], wrapper, 'R4');
      expect(first.map(issue => issue.code)).toEqual(['terminology-display-mismatch']);
      expect(await validateDeepLocalCodings(body('en-NZ'), first, wrapper, 'R4')).toEqual([]);
    });
    it.each([undefined, 'de-CH', 'en-US'])('does not reuse another own resource language %s', async language => {
      const { wrapper } = await recorded();
      expect(incomplete(await validateDeepLocalCodings(body(language), [], wrapper, 'R4'))).toBe(true);
    });
    it.each(['code', 'system', 'display', 'version'] as const)('does not reuse changed %s', async key => {
      const { wrapper } = await recorded();
      const changed = { ...body('en-NZ'), code: { coding: [{ ...coding, [key]: key === 'system' ? 'https://other.example.test/CodeSystem/codes' : 'other' }] } };
      expect(incomplete(await validateDeepLocalCodings(changed, [], wrapper, 'R4'))).toBe(true);
    });
    it('does not reuse a different FHIR release', async () => {
      const { wrapper } = await recorded();
      expect(incomplete(await validateDeepLocalCodings(body('en-NZ'), [], wrapper, 'R5'))).toBe(true);
    });
    it('never overrides a non-null actual local negative', async () => {
      const { wrapper, port } = await recorded();
      port.validateCodeInLocalCodeSystemOnly.mockResolvedValue(parsed(false));
      const issues = await validateDeepLocalCodings(body('en-NZ'), [], wrapper, 'R4');
      expect(issues.map(issue => issue.code)).toEqual(['terminology-code-invalid']);
    });
    it('never overrides a non-null actual local display negative', async () => {
      const { wrapper, port } = await recorded();
      port.validateCodeInLocalCodeSystemOnly.mockResolvedValue(displayNegative());
      expect((await validateDeepLocalCodings(body('en-NZ'), [], wrapper, 'R4')).map(issue => issue.code)).toEqual(['terminology-display-mismatch']);
    });
    it.each(['no-server', 'circuit-open', 'remote-budget-exhausted', 'national-extension-unverified', 'delegation-disabled'] as const)('does not turn %s into evidence', async reason => {
      const { wrapper } = await recorded({ valid: true, reason });
      expect(incomplete(await validateDeepLocalCodings(body('en-NZ'), [], wrapper, 'R4'))).toBe(true);
    });
    it('does not trust a bare unmarked acceptance object', async () => {
      const { wrapper } = await recorded({ valid: true });
      expect(incomplete(await validateDeepLocalCodings(body('en-NZ'), [], wrapper, 'R4'))).toBe(true);
    });
    it('does not trust malformed actual Parameters', async () => {
      const { wrapper } = await recorded(parseCodeSystemValidationParameters({ resourceType: 'Parameters', parameter: [] }, coding.code, system));
      expect(incomplete(await validateDeepLocalCodings(body('en-NZ'), [], wrapper, 'R4'))).toBe(true);
    });
    it('a second invocation must obtain its own result even with the same host port', async () => {
      const { wrapper, port } = await recorded();
      const next = createTerminologyEvidencePort(port);
      expect(incomplete(await validateDeepLocalCodings(body('en-NZ'), [], next, 'R4'))).toBe(true);
      expect(incomplete(await validateDeepLocalCodings(body('en-NZ'), [], wrapper, 'R4'))).toBe(false);
    });
    it('an actual marked warm-cache result returned in a new invocation is usable', async () => {
      const { port, result } = await recorded();
      const next = createTerminologyEvidencePort(port);
      expect(await next.validateCodeInCodeSystem('member', system, 'Member', 'R4', '1', 'en-NZ')).toBe(result);
      expect(incomplete(await validateDeepLocalCodings(body('en-NZ'), [], next, 'R4'))).toBe(false);
      expect(port.validateCodeInCodeSystem).toHaveBeenCalledTimes(2);
    });
    it.each(['contained', 'parameter'] as const)('does not reuse parent evidence below %s resource boundaries', async location => {
      const { wrapper } = await recorded();
      const nested = body('en-NZ');
      const parent = location === 'contained' ? { ...body('en-NZ'), contained: [nested] } : { ...body('en-NZ'), parameter: [{ name: 'nested', resource: nested }] };
      const issues = await validateDeepLocalCodings(parent, [], wrapper, 'R4');
      expect(issues.filter(issue => issue.code === 'terminology-codesystem-unverified').map(issue => issue.path)).toEqual([location === 'contained' ? 'Observation.contained[0].code.coding[0].code' : 'Observation.parameter[0].resource.code.coding[0].code']);
    });
    it('does not reuse omitted-language legacy parent evidence in a contained child', async () => {
      const { wrapper } = await recorded(parsed(true), {});
      const issues = await validateDeepLocalCodings({ ...body(), contained: [body()] }, [], wrapper, 'R4');
      expect(issues.filter(issue => issue.code === 'terminology-codesystem-unverified').map(issue => issue.path)).toEqual(['Observation.contained[0].code.coding[0].code']);
    });
    it('a bundle parent does not walk an entry resource using its receipt', async () => {
      const { wrapper } = await recorded();
      const bundle = { resourceType: 'Bundle', language: 'en-NZ', entry: [{ resource: body('en-NZ') }] };
      expect(await validateDeepLocalCodings(bundle, [], wrapper, 'R4')).toEqual([]);
      const child = createTerminologyEvidencePort(createTerminologyValidationPortMock());
      expect(incomplete(await validateDeepLocalCodings(body('en-NZ'), [], child, 'R4'))).toBe(true);
    });
    it('a complete local positive wins over a remote negative', async () => {
      const { wrapper, port } = await recorded(parsed(false));
      port.validateCodeInLocalCodeSystemOnly.mockResolvedValue(parsed(true));
      expect(await validateDeepLocalCodings(body('en-NZ'), [], wrapper, 'R4')).toEqual([]);
    });
    it('a nested wrapper cannot treat an earlier wrapper receipt as actual local authority', async () => {
      const { wrapper } = await recorded(parsed(true), {});
      const nested = createTerminologyEvidencePort(wrapper);
      expect(incomplete(await validateDeepLocalCodings(body(), [], nested, 'R4'))).toBe(true);
    });
    it('does not admit extra runtime arguments into exact evidence', async () => {
      const port = createTerminologyValidationPortMock();
      port.validateCodeInCodeSystem.mockResolvedValue(parsed(true));
      const wrapper = createTerminologyEvidencePort(port);
      await Reflect.apply(wrapper.validateCodeInCodeSystem, wrapper, ['member', system, 'Member', 'R4', '1', 'en-NZ', 'extra']);
      expect(incomplete(await validateDeepLocalCodings(body('en-NZ'), [], wrapper, 'R4'))).toBe(true);
    });
    it('does not trust conflicting typed result booleans', async () => {
      const { wrapper } = await recorded(parsed(true, [{ name: 'result', valueBoolean: false }]));
      expect(incomplete(await validateDeepLocalCodings(body('en-NZ'), [], wrapper, 'R4'))).toBe(true);
    });
    it.each([6, 7])('does not truncate a %s-argument actual local request into evidence', async length => {
      const { wrapper, port } = await recorded();
      const arguments_ = ['member', system, 'Member', 'R4', '1', ...Array.from({ length: length - 5 }, () => 'extra')];
      expect(await Reflect.apply(validateLocalWithInvocationEvidence, undefined, [wrapper, arguments_, 'en-NZ', true])).toBeNull();
      expect(port.validateCodeInLocalCodeSystemOnly).toHaveBeenCalledWith(...arguments_);
    });
    it('preserves a non-null incomplete local fragment against remote acceptance', async () => {
      const { wrapper, port } = await recorded();
      port.validateCodeInLocalCodeSystemOnly.mockResolvedValue({ valid: false, incompleteCodeSystem: true, message: 'Absent from local fragment' });
      const issues = await validateDeepLocalCodings(body('en-NZ'), [], wrapper, 'R4');
      expect(incomplete(issues)).toBe(true);
      expect(issues.map(issue => [issue.code, issue.severity])).toEqual([['terminology-code-invalid', 'warning']]);
    });
    it.each([2, 4, 5])('does not admit a null optional at remote position %s', async index => {
      const port = createTerminologyValidationPortMock();
      port.validateCodeInCodeSystem.mockResolvedValue(parsed(true));
      const wrapper = createTerminologyEvidencePort(port);
      const arguments_: unknown[] = ['member', system, 'Member', 'R4', '1', 'en-NZ'];
      arguments_[index] = null;
      await Reflect.apply(wrapper.validateCodeInCodeSystem, wrapper, arguments_);
      expect(incomplete(await validateDeepLocalCodings(body('en-NZ'), [], wrapper, 'R4'))).toBe(true);
    });
    it('preserves omitted-language legacy local API behavior independently', async () => {
      const { wrapper, result } = await recorded();
      expect(await wrapper.validateCodeInLocalCodeSystemOnly('member', system, 'Member', 'R4', '1')).toBeNull();
      await wrapper.validateCodeInCodeSystem('member', system, 'Member', 'R4', '1');
      expect(await wrapper.validateCodeInLocalCodeSystemOnly('member', system, 'Member', 'R4', '1')).toBe(result);
    });

    it('delegates unverified non-imported local external CodeSystem rejections in deep codings', async () => {
      const port = createTerminologyValidationPortMock();
      const loincCoding = { system: 'http://loinc.org', code: 'LA29518-0', display: 'he/him/his/his/himself' };
      port.getResolutionConfig.mockReturnValue({
        mode: 'online',
        servers: [{ id: 'tx', name: 'Termbox', url: 'https://tx.example/r4', enabled: true, fhirVersions: ['R4'] }],
        serverDelegation: { enabled: true, validateCodes: true, expandValueSets: true },
      });
      port.validateCodeInLocalCodeSystemOnly.mockResolvedValue({
        valid: false,
        reason: 'code-unknown',
        incompleteCodeSystem: false,
        message: "Unknown code 'LA29518-0' in CodeSystem 'http://loinc.org' version '3.1.0'",
      });
      port.validateCodeInCodeSystem.mockResolvedValue(
        parseCodeSystemValidationParameters({
          resourceType: 'Parameters',
          parameter: [{ name: 'result', valueBoolean: true }],
        }, loincCoding.code, loincCoding.system),
      );
      const wrapper = createTerminologyEvidencePort(port);
      const patient = {
        resourceType: 'Patient',
        extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/individual-pronouns', extension: [{ url: 'value', valueCodeableConcept: { coding: [loincCoding] } }] }],
      };
      const issues = await validateDeepLocalCodings(patient, [], wrapper, 'R4');
      expect(port.validateCodeInCodeSystem).toHaveBeenCalledWith(
        'LA29518-0', 'http://loinc.org', 'he/him/his/his/himself', 'R4', undefined, undefined,
      );
      expect(issues.filter(issue => issue.severity === 'error')).toEqual([]);
      expect(incomplete(issues)).toBe(false);
    });

    it('retains authoritative remote rejection and avoids false local errors when an unverified external stub cannot delegate', async () => {
      const port = createTerminologyValidationPortMock();
      const loincCoding = { system: 'http://loinc.org', code: '788-0', display: 'Erythrocyte [DistWidth] in Blood by Automated count' };
      port.getResolutionConfig.mockReturnValue({
        mode: 'online',
        servers: [{ id: 'tx', name: 'Termbox', url: 'https://tx.example/r4', enabled: true, fhirVersions: ['R4'] }],
        serverDelegation: { enabled: true, validateCodes: true, expandValueSets: true },
      });
      port.validateCodeInLocalCodeSystemOnly.mockResolvedValue({
        valid: false,
        reason: 'display-mismatch',
        display: 'Old Display',
        message: "Wrong Display Name 'Erythrocyte [DistWidth] in Blood by Automated count' for http://loinc.org#788-0",
      });
      port.validateCodeInCodeSystem.mockResolvedValue({ valid: true, reason: 'no-server' });
      const offlineWrapper = createTerminologyEvidencePort(port);
      const patient = {
        resourceType: 'Patient',
        extension: [{ url: 'http://example.org/ext', valueCodeableConcept: { coding: [loincCoding] } }],
      };
      const offlineIssues = await validateDeepLocalCodings(patient, [], offlineWrapper, 'R4');
      expect(offlineIssues.some(issue => issue.severity === 'error')).toBe(false);
      expect(incomplete(offlineIssues)).toBe(true);

      port.validateCodeInCodeSystem.mockResolvedValue(
        parseCodeSystemValidationParameters({
          resourceType: 'Parameters',
          parameter: [{ name: 'result', valueBoolean: false }],
        }, loincCoding.code, loincCoding.system),
      );
      const invalidWrapper = createTerminologyEvidencePort(port);
      const invalidIssues = await validateDeepLocalCodings(patient, [], invalidWrapper, 'R4');
      expect(invalidIssues.map(issue => issue.code)).toContain('terminology-code-invalid');
    });
  });
});

describe("terminology-local-coding-rules", () => {
  describe('validateDeepLocalCodings', () => {
    it('terminates safely when an object graph contains a cycle', async () => {
      const resource: Record<string, unknown> = { resourceType: 'Observation' };
      resource.self = resource;

      const issues = await validateDeepLocalCodings(
        resource,
        [],
        {} as ValueSetValidator,
        'R4',
      );

      expect(issues).toEqual([]);
    });
  });

  describe('validateDeepLocalCodings datatype Coding children', () => {
    const validator = {
      validateCodeInLocalCodeSystemOnly: async (code: string, system: string) => (
        code === 'facility'
          ? { valid: false, issues: [{ severity: 'error', code: 'code-invalid', message: `Unknown code '${code}' in CodeSystem '${system}'` }] }
          : { valid: true, issues: [] }
      ),
    } as unknown as ValueSetValidator;

    it('checks UsageContext.code, which is a Coding not named coding', async () => {
      const issues = await validateDeepLocalCodings(
        {
          resourceType: 'PlanDefinition',
          useContext: [{
            code: { system: 'http://terminology.hl7.org/CodeSystem/usage-context-type', code: 'facility' },
            valueCodeableConcept: { text: 'x' },
          }],
        },
        [],
        validator,
        'R4',
      );

      expect(issues).toEqual([
        expect.objectContaining({ severity: 'error', path: expect.stringContaining('PlanDefinition.useContext[0].code') }),
      ]);
    });

    it('checks a Quantity code from a local code system wherever the Quantity sits', async () => {
      const orderableDrugForm = 'http://terminology.hl7.org/CodeSystem/v3-orderableDrugForm';
      const issues = await validateDeepLocalCodings(
        {
          resourceType: 'MedicationStatement',
          dosage: [{ doseAndRate: [{ doseQuantity: { value: 1, unit: 'tab', system: orderableDrugForm, code: 'facility' } }] }],
          extension: [{ url: 'http://example.test/ext', valueQuantity: { value: 2, system: 'http://unitsofmeasure.org', code: 'facility' } }],
        },
        [],
        validator,
        'R4',
      );

      expect(issues).toEqual([
        expect.objectContaining({
          severity: 'error',
          path: expect.stringContaining('MedicationStatement.dosage[0].doseAndRate[0].doseQuantity'),
        }),
      ]);
    });

    it('checks the system of a tag or security label, but not its code', async () => {
      const issues = await validateDeepLocalCodings(
        {
          resourceType: 'Practitioner',
          meta: {
            tag: [{ system: '#migrated-from', code: 'STU3' }, { system: 'http://example.org/tags', code: 'facility' }],
            security: [{ system: 'http://hl7.org/fhir/v3/ActReason', code: 'HTEST' }],
          },
        },
        [],
        validator,
        'R4',
      );

      expect(issues.map(issue => [issue.code, issue.severity, issue.path])).toEqual([
        ['terminology-codesystem-url-not-absolute', 'error', 'Practitioner.meta.tag[0].system'],
        ['terminology-codesystem-undefined', 'error', 'Practitioner.meta.security[0].system'],
        ['terminology-codesystem-unresolvable', 'warning', 'Practitioner.meta.security[0].system'],
      ]);
    });

    it('reports a local-label system in a Coding nested below items', async () => {
      const issues = await validateDeepLocalCodings(
        {
          resourceType: 'QuestionnaireResponse',
          item: [{ linkId: '1', item: [{ linkId: '1.1', answer: [{ valueCoding: { system: 'local-codes', code: 'facility' } }] }] }],
        },
        [],
        validator,
        'R4',
      );

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'terminology-codesystem-url-not-absolute',
        path: 'QuestionnaireResponse.item[0].item[0].answer[0].valueCoding.system',
      }));
    });

    it('leaves Meta.tag to the application tagging rules', async () => {
      const issues = await validateDeepLocalCodings(
        { resourceType: 'Patient', meta: { tag: [{ system: 'http://example.org/tags', code: 'facility' }] } },
        [],
        validator,
        'R4',
      );

      expect(issues).toEqual([]);
    });
  });

  describe('validateDeepLocalCodings core-namespace systems', () => {
    const noLocalCodeSystem = {
      validateCodeInLocalCodeSystemOnly: async () => null,
    } as unknown as ValueSetValidator;

    it('reports a retired core system in an extension value, which no package defines', async () => {
      const issues = await validateDeepLocalCodings(
        {
          resourceType: 'Patient',
          extension: [{
            url: 'http://example.test/ext',
            valueCoding: { system: 'http://hl7.org/fhir/v3/ParticipationMode', code: 'ELECTRONIC' },
          }],
        },
        [],
        noLocalCodeSystem,
        'R4',
      );

      expect(issues.map(issue => [issue.code, issue.severity, issue.path])).toEqual([
        ['terminology-codesystem-undefined', 'error', 'Patient.extension[0].valueCoding.system'],
        ['terminology-codesystem-unresolvable', 'warning', 'Patient.extension[0].valueCoding.system'],
      ]);
    });

    it('leaves systems outside the core namespace to the unresolvable-system rules', async () => {
      const issues = await validateDeepLocalCodings(
        {
          resourceType: 'Patient',
          extension: [{ url: 'http://example.test/ext', valueCoding: { system: 'http://example.test/codes', code: 'a' } }],
        },
        [],
        noLocalCodeSystem,
        'R4',
      );

      expect(issues).toEqual([expect.objectContaining({
        code: 'terminology-codesystem-unverified',
        severity: 'information',
        details: expect.objectContaining({ validationComplete: false, validationStatus: 'incomplete' }),
      })]);
    });

    it('suppresses overlapping terminology-codesystem-undefined when canonical mismatch already fired on the same path', async () => {
      const issues = await validateDeepLocalCodings(
        {
          resourceType: 'Observation',
          category: [{
            coding: [{ system: 'http://hl7.org/fhir/observation-category', code: 'vital-signs' }],
          }],
        },
        [{
          id: 'existing-canonical-mismatch',
          aspect: 'terminology',
          severity: 'error',
          code: 'terminology-code-system-canonical-mismatch',
          message: 'Legacy observation-category canonical mismatch',
          path: 'Observation.category[0].coding[0].system',
          timestamp: new Date(),
        }],
        noLocalCodeSystem,
        'R4',
      );

      expect(issues.some(issue => issue.code === 'terminology-codesystem-undefined')).toBe(false);
    });

    const unresolvableLookupValidator = {
      validateCodeInLocalCodeSystemOnly: async () => null,
      getDefinitionLookup: () => ({
        cache: new ValueSetCache(),
        packageLoader: {
          loadCodeSystem: async () => null,
          loadValueSetResource: async () => null,
          getPackageDirectories: () => [],
        },
      }),
    } as unknown as ValueSetValidator;

    it('reports terminology-codesystem-unresolvable on nested extension codings when definitionLookup is available', async () => {
      const issues = await validateDeepLocalCodings(
        {
          resourceType: 'Patient',
          extension: [{
            url: 'http://hl7.org/fhir/StructureDefinition/patient-animal',
            extension: [{
              url: 'breed',
              valueCodeableConcept: {
                coding: [{ system: 'http://example.org/fhir/animal-breed', code: 'gret', display: 'Great Dane' }],
              },
            }],
          }],
        },
        [],
        unresolvableLookupValidator,
        'R4',
      );

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'terminology-codesystem-unresolvable',
        severity: 'warning',
        path: 'Patient.extension[0].extension[0].valueCodeableConcept.coding[0].system',
      }));
    });

    it('does not duplicate terminology-codesystem-unresolvable when existingIssues already carries the concrete path', async () => {
      const path = 'Claim.item[0].extension[0].valueCodeableConcept.coding[0].system';
      const issues = await validateDeepLocalCodings(
        {
          resourceType: 'Claim',
          item: [{
            extension: [{
              url: 'http://example.org/fhir/StructureDefinition/service-item',
              valueCodeableConcept: {
                coding: [{ system: 'http://example.org/fhir/service-codes', code: 'A' }],
              },
            }],
          }],
        },
        [{
          id: 'existing-unresolvable',
          aspect: 'terminology',
          severity: 'warning',
          code: 'terminology-codesystem-unresolvable',
          message: 'Existing unresolvable warning',
          path,
          timestamp: new Date(),
        }],
        unresolvableLookupValidator,
        'R4',
      );

      expect(issues.some((issue) => issue.code === 'terminology-codesystem-unresolvable' && issue.path === path)).toBe(false);
    });
  });
});

describe("terminology-local-lifecycle", () => {
  const system = 'https://example.test/CodeSystem/identifier-lifecycle';
  const valueSet = 'https://example.test/ValueSet/identifier-types';
  const codingPath = 'Patient.identifier[0].type.coding[0]';
  const structureDef: StructureDefinition = {
    resourceType: 'StructureDefinition', id: 'Patient',
    url: 'https://example.test/StructureDefinition/Patient', name: 'Patient',
    status: 'active', kind: 'resource', abstract: false, type: 'Patient', derivation: 'constraint',
    snapshot: { element: [
      { id: 'Patient', path: 'Patient' },
      { id: 'Patient.identifier.type', path: 'Patient.identifier.type', min: 0, max: '1', type: [{ code: 'CodeableConcept' }] },
    ] },
  };

  function valuesHolding(properties: CodeSystemConceptProperty[]) {
    const values = new ValueSetValidator(new ValueSetCache(), undefined, []);
    values.setResolutionConfig({
      strategy: 'local-only', servers: [],
      serverDelegation: { expandValueSets: false, validateCodes: false, cacheResults: true, cacheTTLSeconds: 3600 },
    });
    values.registerExternalTerminologyResource({
      resourceType: 'CodeSystem', url: system, status: 'active', content: 'complete',
      concept: [{ code: 'member', display: 'Member', property: properties }],
    }, 'R4');
    return values;
  }

  async function execute(values: ValueSetValidator, display?: string, profile: StructureDefinition = structureDef) {
    return new TerminologyExecutor(values).validate({
      resource: {
        resourceType: 'Patient', identifier: [{ type: { coding: [{ system, code: 'member', ...(display ? { display } : {}) }] } }],
      },
      structureDef: profile, getValueAtPath, fhirVersion: 'R4',
    });
  }

  describe('TerminologyExecutor local lifecycle propagation', () => {
    it('publishes SDK-derived inactive and retired separately without invalidating membership', async () => {
      const values = valuesHolding([{ code: 'status', valueCode: 'retired' }]);
      const result = await values.validateCodeInLocalCodeSystemOnly('member', system, undefined, 'R4');
      const issues = await execute(values);

      expect(result?.valid).toBe(true);
      expect(result?.inactive).toBe(true);
      expect(issues).toEqual([expect.objectContaining({
        code: 'terminology-code-inactive',
        severity: 'warning',
        path: codingPath,
        message: "The concept 'member' has a status of retired and inactive and its use should be reviewed",
        details: expect.objectContaining({
          terminologySource: 'local-code-system', lifecyclePolicy: 'fhir-validator-6.9.11-properties',
          conceptPropertyPaths: ['property[0].valueCode'],
        }),
      })]);
    });

    it('publishes consolidated retired+inactive business-rule warning with Records identity and paths', async () => {
      const issues = await execute(valuesHolding([{ code: 'status', valueCode: 'retired' }]));
      const provenance = JSON.parse(JSON.stringify(issues.map(issue => issue.details)));
      const outcome = toOperationOutcome(issues);
      const recovered = fromOperationOutcome(outcome);

      expect(outcome.issue).toEqual([
        expect.objectContaining({ severity: 'warning', code: 'business-rule', location: [codingPath],
          diagnostics: "The concept 'member' has a status of retired and inactive and its use should be reviewed" }),
      ]);
      expect(recovered.map(issue => [issue.id, issue.code, issue.path])).toEqual(
        issues.map(issue => [issue.id, issue.code, issue.path]),
      );
      expect(new Set(recovered.map(issue => issue.id)).size).toBe(1);
      expect(issues.map(issue => issue.details)).toEqual(provenance);
      expect(issues.every(issue => typeof issue.details === 'object'
        && issue.details?.lifecyclePolicy === 'fhir-validator-6.9.11-properties')).toBe(true);
      expect(TerminologyCodes['terminology-code-retired']).toMatchObject({ aspect: 'terminology', severity: 'warning' });
    });

    it('uses explicit inactive evidence without reclassifying it as retired', async () => {
      const issues = await execute(valuesHolding([{ code: 'inactive', valueBoolean: true }]));

      expect(issues).toEqual([expect.objectContaining({
        code: 'terminology-code-inactive', severity: 'warning', path: codingPath,
        message: "The concept 'member' has a status of inactive and its use should be reviewed",
      })]);
    });

    it('preserves the legacy code path for remote and result-only inactive evidence', () => {
      const coding = { system, code: 'member' };
      for (const result of [
        { valid: true, inactive: true },
        { valid: true, issues: [{ severity: 'warning' as const, code: 'code-comment',
          message: 'Inactive server concept', source: 'terminology-server' as const }] },
      ]) {
        expect(buildCodeSystemResultIssues(coding, result, codingPath, 0, false)).toEqual([
          expect.objectContaining({ code: 'terminology-code-inactive', path: `${codingPath}.code` }),
        ]);
      }
    });

    it('keeps existing deprecated semantics and leaves active concepts quiet', async () => {
      expect(await execute(valuesHolding([{ code: 'status', valueCode: 'active' }]))).toEqual([]);
      expect(await execute(valuesHolding([{ code: 'inactive', valueBoolean: false }]))).toEqual([]);
      const deprecated = await execute(valuesHolding([{ code: 'status', valueCode: 'deprecated' }]));
      expect(deprecated).toEqual([
        expect.objectContaining({ code: 'terminology-code-deprecated', severity: 'warning', path: codingPath }),
      ]);
      expect(toOperationOutcome(deprecated).issue).toEqual([
        expect.objectContaining({ severity: 'warning', code: 'business-rule' }),
      ]);
    });

    it.each([
      { name: 'active status before explicit true', properties: [{ code: 'status', valueCode: 'active' }, { code: 'inactive', valueBoolean: true }] },
      { name: 'explicit false before retired', properties: [{ code: 'inactive', valueBoolean: false }, { code: 'status', valueCode: 'retired' }] },
      { name: 'empty status before true and retired', properties: [{ code: 'status', valueCode: '' }, { code: 'inactive', valueBoolean: true }, { code: 'status', valueCode: 'retired' }] },
    ])('does not publish warnings when $name decides inactivity', async ({ properties }) => {
      const values = valuesHolding(properties);
      expect((await values.validateCodeInLocalCodeSystemOnly('member', system, undefined, 'R4'))?.valid).toBe(true);
      expect(await execute(values)).toEqual([]);
    });

    it('keeps a first retired status authoritative over a later explicit false', async () => {
      const issues = await execute(valuesHolding([
        { code: 'status', valueCode: 'retired' }, { code: 'inactive', valueBoolean: false },
      ]));
      expect(issues.map(issue => issue.code)).toEqual(['terminology-code-inactive']);
    });

    it('publishes lifecycle and display findings independently', async () => {
      const issues = await execute(valuesHolding([
        { code: 'inactive', valueBoolean: true }, { code: 'status', valueCode: 'retired' },
      ]), 'Wrong');

      expect(issues.map(issue => issue.code).sort()).toEqual([
        'terminology-code-inactive', 'terminology-display-mismatch',
      ].sort());
      expect(issues.find(issue => issue.code === 'terminology-code-inactive')?.message)
        .toBe("The concept 'member' has a status of retired and inactive and its use should be reviewed");
      expect(issues.some(issue => issue.code === 'terminology-code-invalid')).toBe(false);
    });

    it('does not let lifecycle acceptance replace extensible ValueSet membership', async () => {
      const values = valuesHolding([{ code: 'status', valueCode: 'retired' }]);
      values.registerExternalTerminologyResource({
        resourceType: 'ValueSet', url: valueSet, status: 'active',
        compose: { include: [{ system, concept: [{ code: 'other' }] }] },
      }, 'R4');

      const bindingIssues = await values.validateBinding(
        { coding: [{ system, code: 'member' }] }, { strength: 'extensible', valueSet },
        'Patient.identifier[0].type', { fhirVersion: 'R4' },
      );
      const boundProfile: StructureDefinition = {
        ...structureDef,
        snapshot: { element: (structureDef.snapshot?.element ?? []).map(element => (
          element.path === 'Patient.identifier.type'
            ? { ...element, binding: { strength: 'extensible' as const, valueSet } }
            : element
        )) },
      };
      const combinedIssues = await execute(values, undefined, boundProfile);

      expect(bindingIssues).toContainEqual(expect.objectContaining({ code: 'terminology-binding-extensible', severity: 'warning' }));
      expect(combinedIssues.map(issue => issue.code).sort()).toEqual([
        'terminology-binding-extensible', 'terminology-code-inactive',
      ].sort());
      expect(combinedIssues).toContainEqual(expect.objectContaining({ code: 'terminology-code-inactive', severity: 'warning', path: codingPath }));
      expect(combinedIssues.some(issue => issue.code === 'terminology-code-invalid')).toBe(false);
      expect(toOperationOutcome(combinedIssues).issue.map(issue => issue.code).sort()).toEqual([
        'business-rule', 'code-invalid',
      ].sort());
    });
  });
});
