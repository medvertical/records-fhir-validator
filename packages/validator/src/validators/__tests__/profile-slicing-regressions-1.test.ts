import { describe, expect, it } from 'vitest';
import type { StructureDefinition } from '../../core/structure-definition-types';
import { testStructureDefinition } from './slicing-test-builders';
import { ConstraintValidator } from '../constraint-validator';
import { hasDirectDiscriminatorEvidence } from '../slice-discriminator-constraints';
import { matchDiscriminator } from '../slice-fhirpath-function';
import { extractSlicingInfo } from '../slice-info-extractor.js';
import type { SliceDefinition } from '../slice-preparation-scope';
import { codingMatchesBindingCodes, getValueAtPath, matchesPattern, splitCanonicalReference, valuesMatch } from '../slice-utils';
import { prepareValidatedProfileConformance } from '../slice-validated-conformance.js';
import * as cardinality from '../slicing-content-rules';
import { emitMatchedSliceChildIssues, validateSliceTypeProfileConstraints } from '../slicing-content-rules';
import { assignElementsToSlices } from '../slicing-match-policy.js';
import { SlicingValidator } from '../slicing-validator.js';

describe("slice-discriminator-matcher", () => {
  describe('getValueAtPath', () => {
    it('continues resolving after array and choice-type segments', () => {
      const extension = {
        extension: [
          {
            url: 'fieldStrength',
            valueQuantity: {
              value: 3,
              unit: 'tesla',
              system: 'http://unitsofmeasure.org',
              code: 'T',
            },
          },
        ],
      };

      expect(getValueAtPath(extension, 'extension.value[x].unit')).toBe('tesla');
      expect(getValueAtPath(extension, 'extension.value[x].system')).toBe('http://unitsofmeasure.org');
      expect(getValueAtPath(extension, 'extension.value[x].code')).toBe('T');
    });

    it('uses the first array element that resolves the complete path', () => {
      const extension = {
        extension: [
          {
            url: 'withoutSystem',
            valueQuantity: {
              value: 3,
              unit: 'tesla',
            },
          },
          {
            url: 'withSystem',
            valueQuantity: {
              value: 5,
              system: 'http://unitsofmeasure.org',
            },
          },
        ],
      };

      expect(getValueAtPath(extension, 'extension.value[x].system')).toBe('http://unitsofmeasure.org');
    });

    it('returns all values when several array entries resolve the complete path', () => {
      expect(getValueAtPath({
        extension: [
          { valueString: 'first' },
          { valueString: 'second' },
        ],
      }, 'extension.value[x]')).toEqual(['first', 'second']);
    });

    it('terminates cyclic arrays while retaining later resolvable values', () => {
      const extensions: unknown[] = [];
      extensions.push(extensions, { valueString: 'resolved' });

      expect(getValueAtPath({ extension: extensions }, 'extension.value[x]')).toBe('resolved');
    });
  });

  describe('slice value utilities', () => {
    it('compares cyclic values without recursion failure', () => {
      const first: Record<string, unknown> = {};
      first.self = first;
      const second: Record<string, unknown> = {};
      second.self = second;

      expect(valuesMatch(first, second)).toBe(true);
      second.extra = true;
      expect(valuesMatch(first, second)).toBe(false);
    });

    it('matches cyclic patterns without recursion failure', () => {
      const pattern: Record<string, unknown> = {};
      pattern.self = pattern;
      const actual: Record<string, unknown> = {};
      actual.self = actual;

      expect(matchesPattern(actual, pattern)).toBe(true);
    });

    it('rejects malformed canonical version separators', () => {
      expect(splitCanonicalReference('http://example.org/StructureDefinition/x|')).toBeNull();
      expect(splitCanonicalReference('http://example.org/StructureDefinition/x|1|extra')).toBeNull();
    });

    it('continues through malformed cyclic coding members', () => {
      const codings: unknown[] = [];
      codings.push(codings, { system: 'http://loinc.org', code: '1234-5' });

      expect(codingMatchesBindingCodes(
        { coding: codings },
        new Set(['http://loinc.org|1234-5']),
      )).toBe(true);
    });

    it('matches a bare Coding array as resolved by repeating discriminator paths', () => {
      expect(codingMatchesBindingCodes(
        [{ system: 'urn:iso:std:iso:11073:10101', code: '528457' }],
        new Set(['urn:iso:std:iso:11073:10101|528457', '528457']),
      )).toBe(true);
      expect(codingMatchesBindingCodes(
        [{ system: 'urn:iso:std:iso:11073:10101', code: '999999' }],
        new Set(['urn:iso:std:iso:11073:10101|528457', '528457']),
      )).toBe(false);
    });

    it('terminates cyclic bare arrays without matching', () => {
      const codings: unknown[] = [];
      codings.push(codings);

      expect(codingMatchesBindingCodes(codings, new Set(['528457']))).toBe(false);
    });
  });

  describe('matchDiscriminator', () => {
    it('matches value discriminators via child binding codes when the path ends at a repeating coding', () => {
      // PHD PhgDevice/PhdDevice: Device.specialization slice MDCType discriminates
      // on `systemType.coding` through a required binding, not fixed/pattern.
      const element = {
        systemType: {
          coding: [{ system: 'urn:iso:std:iso:11073:10101', code: '528457' }],
          text: 'Generic 11073 device',
        },
        version: '2',
      };
      const slice: SliceDefinition = {
        sliceName: 'MDCType',
        path: 'Device.specialization',
        min: 1,
        max: '*',
        discriminator: [{ type: 'value', path: 'systemType.coding' }],
        childBindingValueSets: new Map([
          ['systemType.coding', 'http://hl7.org/fhir/uv/phd/ValueSet/DeviceTypes11073MDC'],
        ]),
        childBindingCodes: new Map([
          ['systemType.coding', new Set(['urn:iso:std:iso:11073:10101|528457', '528457'])],
        ]),
      };

      expect(matchDiscriminator(
        element,
        slice,
        { type: 'value', path: 'systemType.coding' },
        null,
        matchesPattern,
        codingMatchesBindingCodes,
      )).toBe(true);

      expect(matchDiscriminator(
        { systemType: { coding: [{ system: 'urn:iso:std:iso:11073:10101', code: '999999' }] } },
        slice,
        { type: 'value', path: 'systemType.coding' },
        null,
        matchesPattern,
        codingMatchesBindingCodes,
      )).toBe(false);
    });

    it('lets a required binding decide a $this pattern slice whatever its optional sub-extensions fix', () => {
      // gematik Directory slices HealthcareService.characteristic by pattern on
      // $this; physicalFeatures binds a value set and allows an optional note
      // extension, whose fixed url holds only where the note is present.
      const physicalFeatures: SliceDefinition = {
        sliceName: 'physicalFeatures',
        path: 'HealthcareService.characteristic',
        min: 0,
        max: '*',
        bindingValueSet: 'https://gematik.de/fhir/directory/ValueSet/PhysicalFeaturesHealthCareServiceVS',
        bindingCodes: new Set(['https://gematik.de/fhir/directory/CodeSystem/physicalFeatures|oepnv', 'oepnv']),
        childFixed: new Map([
          ['extension:additionalNote.url', 'https://gematik.de/fhir/directory/StructureDefinition/PhysicalFeaturesAdditionalNoteEX'],
        ]),
      };
      const withoutNote = { coding: [{ system: 'https://gematik.de/fhir/directory/CodeSystem/physicalFeatures', code: 'oepnv' }] };

      expect(matchDiscriminator(
        withoutNote, physicalFeatures, { type: 'pattern', path: '$this' }, null, matchesPattern, codingMatchesBindingCodes,
      )).toBe(true);
    });

    it('lets a fixed value pick out a pattern-discriminated slice as a pattern would', () => {
      // Dental Data Exchange fixes the dental category on a slice of a slicing
      // discriminated by pattern on $this; the problem-list category is not in it.
      const dental: SliceDefinition = {
        sliceName: 'dental', path: 'Condition.category', min: 1, max: '1',
        fixed: { coding: [{ system: 'http://hl7.org/fhir/us/dental-data-exchange/CodeSystem/dental-category', code: 'dental', display: 'Dental' }] },
      };
      const byPattern = { type: 'pattern' as const, path: '$this' };
      const problem = { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/condition-category', code: 'problem-list-item' }], text: 'Problem' };
      const category = { coding: [{ system: 'http://hl7.org/fhir/us/dental-data-exchange/CodeSystem/dental-category', code: 'dental', display: 'Dental' }] };

      expect(matchDiscriminator(problem, dental, byPattern, null, matchesPattern, codingMatchesBindingCodes)).toBe(false);
      expect(matchDiscriminator(category, dental, byPattern, null, matchesPattern, codingMatchesBindingCodes)).toBe(true);
    });

    it('types a Quantity-shaped choice value as the Quantity specialization a slice names', () => {
      // MedMorph type-slices relatedAction.offset[x]; offsetDuration carries no type marker.
      const offsetDuration: SliceDefinition = {
        sliceName: 'offsetDuration', path: 'PlanDefinition.action.relatedAction.offset[x]', min: 0, max: '1', type: [{ code: 'Duration' }],
      };
      const duration = { value: 60, system: 'http://unitsofmeasure.org', code: 's' };

      expect(matchDiscriminator(duration, offsetDuration, { type: 'type', path: '$this' }, null, matchesPattern, codingMatchesBindingCodes)).toBe(true);
    });

    it('tests a pathed type discriminator against the type of the child it names', () => {
      // Radiation Dose Summary slices Observation.performer by type at `reference`,
      // which the reference validator reads as `reference is string`.
      const person: SliceDefinition = {
        sliceName: 'irradiationAuthorizingPerson', path: 'Observation.performer', min: 1, max: '1',
        type: [{ code: 'Reference', targetProfile: ['http://hl7.org/fhir/StructureDefinition/Practitioner'] }],
      };

      expect(matchDiscriminator({ reference: 'Practitioner/33' }, person, { type: 'type', path: 'reference' }, null, matchesPattern, codingMatchesBindingCodes, [person])).toBe(true);
    });

    it('matches value $this slices by binding codes', () => {
      const element = {
        coding: [{
          system: 'http://terminology.hl7.org/CodeSystem/condition-category',
          code: 'problem-list-item',
        }],
      };
      const slice: SliceDefinition = {
        sliceName: 'us-core',
        path: 'Condition.category',
        min: 1,
        max: '*',
        discriminator: [{ type: 'value', path: '$this' }],
        bindingCodes: new Set([
          'http://terminology.hl7.org/CodeSystem/condition-category|problem-list-item',
        ]),
      };

      expect(matchDiscriminator(
        element,
        slice,
        { type: 'value', path: '$this' },
        null,
        matchesPattern,
        codingMatchesBindingCodes,
      )).toBe(true);
    });

    it('does not match system-qualified codings against bare duplicate codes from another system', () => {
      const element = {
        coding: [{
          system: 'http://terminology.hl7.org/CodeSystem/condition-category',
          code: 'problem-list-item',
        }],
      };
      const slice: SliceDefinition = {
        sliceName: 'screening-assessment',
        path: 'Condition.category',
        min: 0,
        max: '*',
        discriminator: [{ type: 'value', path: '$this' }],
        bindingCodes: new Set([
          'http://terminology.hl7.org/CodeSystem/observation-category|survey',
          'problem-list-item',
        ]),
      };

      expect(matchDiscriminator(
        element,
        slice,
        { type: 'value', path: '$this' },
        null,
        matchesPattern,
        codingMatchesBindingCodes,
      )).toBe(false);
    });

    it('keeps bare-code matching for legacy binding expansions without systems', () => {
      const element = {
        coding: [{
          system: 'http://loinc.org',
          code: '76531-3',
        }],
      };
      const slice: SliceDefinition = {
        sliceName: 'loinc',
        path: 'Observation.code.coding',
        min: 1,
        max: '*',
        discriminator: [{ type: 'value', path: '$this' }],
        bindingCodes: new Set(['76531-3']),
      };

      expect(matchDiscriminator(
        element,
        slice,
        { type: 'value', path: '$this' },
        null,
        matchesPattern,
        codingMatchesBindingCodes,
      )).toBe(true);
    });

    it('does not let unresolved binding-only pattern slices match everything', () => {
      const slice: SliceDefinition = {
        sliceName: 'screening-assessment',
        path: 'Condition.category',
        min: 0,
        max: '*',
        discriminator: [{ type: 'pattern', path: '$this' }],
        bindingValueSet: 'http://hl7.org/fhir/us/core/ValueSet/us-core-simple-observation-category',
      };

      expect(matchDiscriminator(
        {
          coding: [{
            system: 'http://terminology.hl7.org/CodeSystem/condition-category',
            code: 'problem-list-item',
          }],
        },
        slice,
        { type: 'pattern', path: '$this' },
        null,
        matchesPattern,
        codingMatchesBindingCodes,
      )).toBe(false);
    });

    it('uses Coding system and code as a stable identity for whole-Coding pattern slices', () => {
      const element = {
        system: 'http://loinc.org',
        code: '8867-4',
        version: '2.81',
        display: 'Heart rate',
      };
      const slice: SliceDefinition = {
        sliceName: 'loinc',
        path: 'Observation.code.coding',
        min: 1,
        max: '1',
        discriminator: [{ type: 'pattern', path: '$this' }],
        patternKind: 'patternCoding',
        pattern: {
          system: 'http://loinc.org',
          code: '8867-4',
          version: '2.77',
        },
      };

      expect(matchDiscriminator(
        element,
        slice,
        { type: 'pattern', path: '$this' },
        null,
        matchesPattern,
        codingMatchesBindingCodes,
        [slice],
      )).toBe(true);
    });

    it('does not use the Coding identity fallback when another slice matches exactly', () => {
      const element = {
        system: 'http://loinc.org',
        code: '8867-4',
        version: '2.81',
      };
      const oldVersionSlice: SliceDefinition = {
        sliceName: 'loinc-old',
        path: 'Observation.code.coding',
        min: 1,
        max: '1',
        discriminator: [{ type: 'pattern', path: '$this' }],
        patternKind: 'patternCoding',
        pattern: {
          system: 'http://loinc.org',
          code: '8867-4',
          version: '2.77',
        },
      };
      const currentVersionSlice: SliceDefinition = {
        ...oldVersionSlice,
        sliceName: 'loinc-current',
        pattern: {
          system: 'http://loinc.org',
          code: '8867-4',
          version: '2.81',
        },
      };
      const slices = [oldVersionSlice, currentVersionSlice];

      expect(matchDiscriminator(
        element,
        oldVersionSlice,
        { type: 'pattern', path: '$this' },
        null,
        matchesPattern,
        codingMatchesBindingCodes,
        slices,
      )).toBe(false);
      expect(matchDiscriminator(
        element,
        currentVersionSlice,
        { type: 'pattern', path: '$this' },
        null,
        matchesPattern,
        codingMatchesBindingCodes,
        slices,
      )).toBe(true);
    });

    it('matches resolve().ofType() discriminators against the resolved resource type', () => {
      const slice: SliceDefinition = {
        sliceName: 'observation',
        path: 'DiagnosticReport.result',
        min: 0,
        max: '*',
        discriminator: [{ type: 'type', path: 'resolve().ofType(Observation)' }],
      };

      expect(matchDiscriminator(
        { reference: 'Observation/obs-1' },
        slice,
        { type: 'type', path: 'resolve().ofType(Observation)' },
        () => ({ resourceType: 'Observation', id: 'obs-1' }),
        matchesPattern,
        codingMatchesBindingCodes,
      )).toBe(true);
    });

    it('applies value discriminators to the resolved root instead of treating them as profiles', () => {
      const resolved = { resourceType: 'Observation', status: 'final' };
      const slice: SliceDefinition = {
        sliceName: 'final-observation',
        path: 'DiagnosticReport.result',
        min: 0,
        max: '*',
        discriminator: [{ type: 'value', path: 'resolve()' }],
        fixed: resolved,
      };

      expect(matchDiscriminator(
        { reference: 'Observation/obs-1' },
        slice,
        { type: 'value', path: 'resolve()' },
        () => resolved,
        matchesPattern,
        codingMatchesBindingCodes,
      )).toBe(true);
    });

    it('applies pattern discriminators to the resolved root', () => {
      const slice: SliceDefinition = {
        sliceName: 'final-observation',
        path: 'DiagnosticReport.result',
        min: 0,
        max: '*',
        discriminator: [{ type: 'pattern', path: 'resolve()' }],
        pattern: { status: 'final' },
      };

      expect(matchDiscriminator(
        { reference: 'Observation/obs-1' },
        slice,
        { type: 'pattern', path: 'resolve()' },
        () => ({ resourceType: 'Observation', status: 'final', id: 'obs-1' }),
        matchesPattern,
        codingMatchesBindingCodes,
      )).toBe(true);
    });

    it('treats empty arrays as absent for exists discriminators', () => {
      const slice: SliceDefinition = {
        sliceName: 'without-category',
        path: 'Observation.category',
        min: 0,
        max: '*',
        discriminator: [{ type: 'exists', path: '$this' }],
      };

      expect(matchDiscriminator(
        [],
        slice,
        { type: 'exists', path: '$this' },
        null,
        matchesPattern,
        codingMatchesBindingCodes,
      )).toBe(false);
    });

    it('rejects malformed resolved values without throwing', () => {
      const slice: SliceDefinition = {
        sliceName: 'observation',
        path: 'DiagnosticReport.result',
        min: 0,
        max: '*',
        discriminator: [{ type: 'profile', path: 'resolve()' }],
        type: [{ code: 'Reference', targetProfile: ['https://example.org/Observation'] }],
      };

      expect(matchDiscriminator(
        { reference: 'Observation/obs-1' },
        slice,
        { type: 'profile', path: 'resolve()' },
        () => 42,
        matchesPattern,
        codingMatchesBindingCodes,
      )).toBe(false);
    });

    it('matches $this.resolve() profile discriminators against resolved targetProfile references', () => {
      const targetProfile = 'https://www.medizininformatik-initiative.de/fhir/ext/modul-onko/StructureDefinition/mii-pr-onko-diagnose-primaertumor';
      const slice: SliceDefinition = {
        sliceName: 'Primaertumor',
        path: 'MedicationRequest.reasonReference',
        min: 1,
        max: '1',
        discriminator: [{ type: 'profile', path: '$this.resolve()' }],
        type: [{ code: 'Reference', targetProfile: [targetProfile] }],
      };

      expect(matchDiscriminator(
        { reference: 'Condition/mii-exa-onko-colorectal-cancer-diagnosis' },
        slice,
        { type: 'profile', path: '$this.resolve()' },
        () => ({
          resourceType: 'Condition',
          id: 'mii-exa-onko-colorectal-cancer-diagnosis',
          meta: { profile: [`${targetProfile}|2026.0.3`] },
        }),
        matchesPattern,
        codingMatchesBindingCodes,
      )).toBe(true);
    });

    it('applies value discriminator paths after resolve() to the resolved resource', () => {
      const slice: SliceDefinition = {
        sliceName: 'final-observation',
        path: 'DiagnosticReport.result',
        min: 0,
        max: '*',
        discriminator: [{ type: 'value', path: 'resolve().status' }],
        childFixed: new Map([['status', 'final']]),
      };

      expect(matchDiscriminator(
        { reference: 'Observation/obs-1' },
        slice,
        { type: 'value', path: 'resolve().status' },
        () => ({ resourceType: 'Observation', id: 'obs-1', status: 'final' }),
        matchesPattern,
        codingMatchesBindingCodes,
      )).toBe(true);

      expect(matchDiscriminator(
        { reference: 'Observation/obs-2' },
        slice,
        { type: 'value', path: 'resolve().status' },
        () => ({ resourceType: 'Observation', id: 'obs-2', status: 'preliminary' }),
        matchesPattern,
        codingMatchesBindingCodes,
      )).toBe(false);
    });

    it('does not treat a target profile claim as resolve().code value evidence', () => {
      const targetProfile = 'https://www.medizininformatik-initiative.de/fhir/ext/modul-patho/StructureDefinition/mii-pr-patho-diagnostic-conclusion-grouper';
      const slice: SliceDefinition = {
        sliceName: 'diagnostic-conclusion',
        path: 'DiagnosticReport.result',
        min: 1,
        max: '1',
        discriminator: [{ type: 'value', path: 'resolve().code' }],
        type: [{ code: 'Reference', targetProfile: [targetProfile] }],
      };

      expect(matchDiscriminator(
        { reference: 'Observation/mii-exa-patho-diagnostic-conclusion-grouper' },
        slice,
        { type: 'value', path: 'resolve().code' },
        () => ({
          resourceType: 'Observation',
          id: 'mii-exa-patho-diagnostic-conclusion-grouper',
          meta: { profile: [`${targetProfile}|2026.0.0`] },
          code: { coding: [{ system: 'http://loinc.org', code: '22637-3' }] },
        }),
        matchesPattern,
        codingMatchesBindingCodes,
      )).toBe(false);
    });

    it('does not match resolve() value discriminators by targetProfile when the resolved resource declares another profile', () => {
      const targetProfile = 'https://www.medizininformatik-initiative.de/fhir/ext/modul-patho/StructureDefinition/mii-pr-patho-diagnostic-conclusion-grouper';
      const slice: SliceDefinition = {
        sliceName: 'diagnostic-conclusion',
        path: 'DiagnosticReport.result',
        min: 1,
        max: '1',
        discriminator: [{ type: 'value', path: 'resolve().code' }],
        type: [{ code: 'Reference', targetProfile: [targetProfile] }],
      };

      expect(matchDiscriminator(
        { reference: 'Observation/other' },
        slice,
        { type: 'value', path: 'resolve().code' },
        () => ({
          resourceType: 'Observation',
          id: 'other',
          meta: { profile: ['https://example.org/fhir/StructureDefinition/other'] },
          code: { coding: [{ system: 'http://loinc.org', code: '22637-3' }] },
        }),
        matchesPattern,
        codingMatchesBindingCodes,
      )).toBe(false);
    });

    it('matches profile $this discriminators on datatypes via merged type-profile patterns', () => {
      // SDC sdc-questionnaire-modular-library: useContext sliced by profile on
      // $this against a UsageContext datatype profile. Datatypes carry no
      // meta.profile, so membership comes from the profile's pattern
      // constraints merged into the slice's child maps.
      const slice: SliceDefinition = {
        sliceName: 'library',
        path: 'Questionnaire.useContext',
        min: 1,
        max: '1',
        discriminator: [{ type: 'profile', path: '$this' }],
        type: [{
          code: 'UsageContext',
          profile: ['http://hl7.org/fhir/uv/sdc/StructureDefinition/sdc-usagecontext-questionnaire-library'],
        }],
        childPatterns: new Map<string, unknown>([
          ['code', { system: 'http://terminology.hl7.org/CodeSystem/usage-context-type', code: 'workflow' }],
          ['value[x]:valueCodeableConcept', {
            coding: [{ system: 'http://hl7.org/fhir/uv/sdc/CodeSystem/temp', code: 'question-library' }],
          }],
        ]),
      };
      const discriminator = { type: 'profile', path: '$this' } as const;

      expect(matchDiscriminator(
        {
          code: { system: 'http://terminology.hl7.org/CodeSystem/usage-context-type', code: 'workflow' },
          valueCodeableConcept: {
            coding: [{ system: 'http://hl7.org/fhir/uv/sdc/CodeSystem/temp', code: 'question-library' }],
          },
        },
        slice,
        discriminator,
        null,
        matchesPattern,
        codingMatchesBindingCodes,
      )).toBe(true);

      expect(matchDiscriminator(
        {
          code: { system: 'http://terminology.hl7.org/CodeSystem/usage-context-type', code: 'task' },
          valueCodeableConcept: {
            coding: [{ system: 'http://hl7.org/fhir/uv/sdc/CodeSystem/temp', code: 'other' }],
          },
        },
        slice,
        discriminator,
        null,
        matchesPattern,
        codingMatchesBindingCodes,
      )).toBe(false);
    });

    it('matches value discriminators crossing a resliced repeat via the sub-slice union', () => {
      // AU Core blood pressure: Observation.component sliced on code.coding.code
      // + code.coding.system while SystolicBP reslices code.coding (LOINC 8480-6
      // and SNOMED 271649006, one fixed pair per sub-slice).
      const slice: SliceDefinition = {
        sliceName: 'SystolicBP',
        path: 'Observation.component',
        min: 1,
        max: '1',
        discriminator: [
          { type: 'value', path: 'code.coding.code' },
          { type: 'value', path: 'code.coding.system' },
        ],
        childFixed: new Map<string, unknown>([
          ['code.coding:SBPCode.system', 'http://loinc.org'],
          ['code.coding:SBPCode.code', '8480-6'],
          ['code.coding:snomedSBP.system', 'http://snomed.info/sct'],
          ['code.coding:snomedSBP.code', '271649006'],
        ]),
      };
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

      for (const discriminator of slice.discriminator!) {
        expect(matchDiscriminator(
          systolic, slice, discriminator, null, matchesPattern, codingMatchesBindingCodes,
        )).toBe(true);
      }
      expect(matchDiscriminator(
        diastolic,
        slice,
        { type: 'value', path: 'code.coding.code' },
        null,
        matchesPattern,
        codingMatchesBindingCodes,
      )).toBe(false);
    });

    it('recognizes unsliced $this child constraints as discriminator evidence without masking unresolved root bindings or sub-extensions', () => {
      const gcsLoinc: SliceDefinition = {
        sliceName: 'loinc',
        path: 'Observation.code.coding',
        min: 1,
        max: '1',
        childPatterns: new Map<string, unknown>([
          ['system', 'http://loinc.org'],
          ['code', '9269-2'],
          ['display', 'Glasgow coma score total'],
        ]),
        childMin: new Map<string, number>([
          ['system', 1],
          ['code', 1],
        ]),
      };
      const byThisPattern = { type: 'pattern' as const, path: '$this' };
      expect(hasDirectDiscriminatorEvidence(gcsLoinc, '$this')).toBe(true);
      // Matches when required system+code match even if optional display is omitted
      expect(matchDiscriminator(
        { system: 'http://loinc.org', code: '9269-2' },
        gcsLoinc, byThisPattern, null, matchesPattern, codingMatchesBindingCodes,
      )).toBe(true);
      // Rejects when required code mismatches
      expect(matchDiscriminator(
        { system: 'http://loinc.org', code: '9999-9' },
        gcsLoinc, byThisPattern, null, matchesPattern, codingMatchesBindingCodes,
      )).toBe(false);
      // Rejects when optional display is present with a mismatched value
      expect(matchDiscriminator(
        { system: 'http://loinc.org', code: '9269-2', display: 'Wrong display' },
        gcsLoinc, byThisPattern, null, matchesPattern, codingMatchesBindingCodes,
      )).toBe(false);

      // Child binding codes on $this count as evidence and match accurately
      const childBound: SliceDefinition = {
        sliceName: 'boundChild',
        path: 'Observation.code',
        min: 0,
        max: '1',
        childBindingCodes: new Map([['coding', new Set(['http://loinc.org|9269-2'])]]),
      };
      expect(hasDirectDiscriminatorEvidence(childBound, '$this')).toBe(true);
      expect(matchDiscriminator(
        { coding: [{ system: 'http://loinc.org', code: '9269-2' }] },
        childBound, byThisPattern, null, matchesPattern, codingMatchesBindingCodes,
      )).toBe(true);
      expect(matchDiscriminator(
        { coding: [{ system: 'http://loinc.org', code: '0000-0' }] },
        childBound, byThisPattern, null, matchesPattern, codingMatchesBindingCodes,
      )).toBe(false);

      // Optional sub-extension url alone is NOT whole-element $this discriminator evidence
      const subExtOnly: SliceDefinition = {
        sliceName: 'subExt',
        path: 'HealthcareService.characteristic',
        min: 0,
        max: '*',
        childFixed: new Map([['extension:additionalNote.url', 'https://example.test/ext']]),
      };
      expect(hasDirectDiscriminatorEvidence(subExtOnly, '$this')).toBe(false);

      // Unresolved root required binding must not be masked by child constraints
      const unresolvedRootBinding: SliceDefinition = {
        sliceName: 'unresolved',
        path: 'Observation.code.coding',
        min: 0,
        max: '1',
        bindingValueSet: 'https://example.test/ValueSet/missing',
        childFixed: new Map([['system', 'http://loinc.org']]),
      };
      expect(hasDirectDiscriminatorEvidence(unresolvedRootBinding, '$this')).toBe(false);
    });
  });
});

describe("slicing-confirmed-profile-nonmembers", () => {
  const canonical=(key:string)=>`https://example.org/StructureDefinition/g3a-${key}`;
  async function run(c:any){
   const path='List.entry',rows:any[]=[{id:'List',path:'List',min:0,max:'*'},{id:path,path,type:[{code:'BackboneElement'}],min:0,max:'*',slicing:{discriminator:[{type:'profile',path:c.path??'item.resolve()'},...(c.andDiscriminator?[{type:'exists',path:'flag'}]:[])],rules:c.rules??'closed',ordered:!!c.ordered}}];
   for(const name of ['A','B']){rows.push({id:`${path}:${name}`,path,sliceName:name,min:name==='B'?(c.minB??0):0,max:'*',type:[{code:'BackboneElement'}]});rows.push({id:`${path}:${name}.item`,path:`${path}.item`,min:1,max:'1',type:[{code:'Reference',targetProfile:(name==='A'?(c.aProfiles??['A']):['B']).map(canonical)}]});if(c.andDiscriminator)rows.push({id:`${path}:${name}.flag`,path:`${path}.flag`,min:1,max:'1'});}
   if(c.duplicateSliceName)rows.find(e=>e.id===`${path}:B`).sliceName='A';
   if(c.scope==='conditional')rows.push({id:`${path}:conditional.child`,path,slicing:{discriminator:[{type:'profile',path:'item.resolve()'}],rules:'closed'}});
   const profile:any={resourceType:'StructureDefinition',url:canonical('host'),name:'G3aHost',status:'active',kind:'resource',abstract:false,type:'List',snapshot:{element:rows}};
   const calls:any={profiles:[],conformance:[],references:[]};const targets=new Map<string,any>();const entries:any[]=[];
   for(const [index,label]of c.sequence.entries()){
    if(label==='duplicate'){entries.push(structuredClone(entries[0]));continue;}
    if(label==='same-object'){entries.push(entries[0]);continue;}
    const unavailable=label.startsWith('unavailable'),mode=label.startsWith('true-B')?'true-B':label.startsWith('true-A')?'true-A':label==='unknown-meta'?'unknown':'false';
    const ref=`urn:uuid:g3a-${index}`;const target:any={resourceType:mode==='true-B'?'Patient':'Observation',id:`target-${index}`,status:'final',code:{text:'synthetic norm'}};
    if(label.includes('meta'))target.meta={profile:[canonical('A')]};if(!unavailable)targets.set(ref,{...target,_mode:mode});
    const item:any={reference:ref};if(label==='unavailable-meta')item.meta={profile:[canonical('A')]};entries.push({item});
   }
   const resource={resourceType:'List',entry:entries};let elements=entries,source:any=resource;if(c.scope==='subset')elements=entries.slice(0,1);if(c.scope==='clone')elements=structuredClone(entries);if(c.scope==='no-source')source=undefined;
   const provider=async(url:string)=>{calls.profiles.push(url);const key=url.split('-').at(-1)!;const t=key==='A'?(Object.hasOwn(c,'aType')?c.aType:'Observation'):key==='B'?(Object.hasOwn(c,'bType')?c.bType:'Patient'):Object.hasOwn(c,'cType')?c.cType:'Observation';if(t===null)return null;const definitionUrl=key==='A'&&c.aDefinitionUrl?(c.aDefinitionUrl==='missing'?undefined:canonical('foreign')):url;return {resourceType:'StructureDefinition',url:definitionUrl,kind:'resource',status:'active',abstract:false,type:t,snapshot:{element:[{id:t,path:t,min:0,max:'*'}]}} as any;};
   const resolver=(ref:string)=>{calls.references.push(ref);return targets.get(ref)??null;};
   const conforms=async(target:any,url:string)=>{calls.conformance.push({id:target.id,profile:url});const key=url.split('-').at(-1)!;let verdict=c.verdicts[key];if(c.perTargetVerdicts&&target._mode==='false')verdict=false;return verdict==='unknown'?undefined:verdict;};
   const validator=new SlicingValidator({valueSetLoader:{loadValueSet:async()=>null}});validator.setTypeProfileResolver(provider);
   const issues=await validator.validateSlicing(elements,path,profile,resolver,path,'R4',source,path,c.callbackAbsent?undefined:conforms);
   const info=await extractSlicingInfo(path,profile,provider,{loadValueSet:async()=>null},path);
   const guard=(cardinality as any).hasAttestedUnconditionalGroup;const scope=typeof guard==='function'?guard({elements,slices:info!.slices,profile,definitionPath:path,elementPath:path,selectedSlicingElementId:(info as any).selectedSlicingElementId,rootResource:source}):false;
   const prepared=await (prepareValidatedProfileConformance as any)(elements,info!.slices,info!.slicing,provider,c.callbackAbsent?undefined:conforms,resolver,scope,'R4');const assignment=assignElementsToSlices(elements,prepared,info!.slicing,resolver);
   const indices=(map:Map<string,any[]>)=>[...map].map(([slice,values])=>({slice,indices:values.map(v=>v.index)}));
   return {issues,calls,scopeReceipt:scope,assignment:{known:indices(assignment.cardinalityMatches),matched:indices(assignment.sliceMatches),possible:indices(assignment.possibleCardinalityMatches),nonmembers:assignment.provedUnmatchedElements?.map(v=>v.index)??null,unresolvedReference:assignment.hasUnresolvedReferenceDiscriminator,unverifiedProfile:(assignment as any).hasUnverifiedProfileConformance??null},definition:profile,resource,physicalDuplicate:c.sequence.includes('same-object')&&entries[0]===entries[1]};
  }

  const cases: any[] = [
    {
      "name": "known false only",
      "sequence": [
        "false"
      ],
      "verdicts": {
        "A": false,
        "B": false
      },
      "closedCount": 1
    },
    {
      "name": "known false plus matching meta declaration",
      "sequence": [
        "false-meta"
      ],
      "verdicts": {
        "A": false,
        "B": false
      },
      "closedCount": 1
    },
    {
      "name": "known false beside unknown target",
      "sequence": [
        "false",
        "unavailable"
      ],
      "verdicts": {
        "A": false,
        "B": false
      },
      "closedCount": 1,
      "incomplete": true
    },
    {
      "name": "known false meta contradiction beside unknown target",
      "sequence": [
        "false-meta",
        "unavailable"
      ],
      "verdicts": {
        "A": false,
        "B": false
      },
      "closedCount": 1,
      "incomplete": true
    },
    {
      "name": "true A unknown B available target",
      "sequence": [
        "true-A"
      ],
      "verdicts": {
        "A": true,
        "B": "unknown"
      },
      "bType": "Observation",
      "closedCount": 0,
      "incomplete": true
    },
    {
      "name": "false A unknown B available target",
      "sequence": [
        "false"
      ],
      "verdicts": {
        "A": false,
        "B": "unknown"
      },
      "bType": "Observation",
      "closedCount": 0,
      "incomplete": true
    },
    {
      "name": "OR false plus unverified alternative",
      "sequence": [
        "false"
      ],
      "verdicts": {
        "A": false,
        "C": "unknown",
        "B": false
      },
      "aProfiles": [
        "A",
        "C"
      ],
      "cType": "Observation",
      "closedCount": 0,
      "incomplete": true
    },
    {
      "name": "OR false plus confirmed true alternative",
      "sequence": [
        "false"
      ],
      "verdicts": {
        "A": false,
        "C": true,
        "B": false
      },
      "aProfiles": [
        "A",
        "C"
      ],
      "cType": "Observation",
      "closedCount": 0
    },
    {
      "name": "OR false plus missing SD alternative",
      "sequence": [
        "false"
      ],
      "verdicts": {
        "A": false,
        "C": false,
        "B": false
      },
      "aProfiles": [
        "A",
        "C"
      ],
      "cType": null,
      "closedCount": 0,
      "incomplete": true
    },
    {
      "name": "all target SDs missing",
      "sequence": [
        "false"
      ],
      "verdicts": {
        "A": true,
        "B": true
      },
      "aType": null,
      "bType": null,
      "closedCount": 0,
      "incomplete": true
    },
    {
      "name": "no conformance callback unsupported",
      "sequence": [
        "false-meta"
      ],
      "verdicts": {},
      "callbackAbsent": true,
      "unchangedOutsideScope": true
    },
    {
      "name": "one unknown target",
      "sequence": [
        "unavailable"
      ],
      "verdicts": {
        "A": false,
        "B": false
      },
      "closedCount": 0,
      "incomplete": true
    },
    {
      "name": "unknown reference with matching meta declaration",
      "sequence": [
        "unavailable-meta"
      ],
      "verdicts": {
        "A": false,
        "B": false
      },
      "closedCount": 0,
      "incomplete": true
    },
    {
      "name": "duplicate referent false plus unknown",
      "sequence": [
        "false",
        "duplicate",
        "unavailable"
      ],
      "verdicts": {
        "A": false,
        "B": false
      },
      "closedCount": 2,
      "incomplete": true
    },
    {
      "name": "duplicate physical object occurrences false",
      "sequence": [
        "false",
        "same-object"
      ],
      "verdicts": {
        "A": false,
        "B": false
      },
      "closedCount": 2
    },
    {
      "name": "open known false beside unknown",
      "sequence": [
        "false",
        "unavailable"
      ],
      "verdicts": {
        "A": false,
        "B": false
      },
      "rules": "open",
      "closedCount": 0,
      "incomplete": true,
      "openAdviceIndices": [
        0
      ]
    },
    {
      "name": "open meta false beside unknown",
      "sequence": [
        "false-meta",
        "unavailable"
      ],
      "verdicts": {
        "A": false,
        "B": false
      },
      "rules": "open",
      "closedCount": 0,
      "incomplete": true,
      "openAdviceIndices": [
        0
      ]
    },
    {
      "name": "open only unknown",
      "sequence": [
        "unavailable"
      ],
      "verdicts": {
        "A": false,
        "B": false
      },
      "rules": "open",
      "closedCount": 0,
      "incomplete": true,
      "openAdviceIndices": []
    },
    {
      "name": "openAtEnd known false before A",
      "sequence": [
        "false",
        "true-A",
        "unavailable"
      ],
      "verdicts": {
        "A": true,
        "B": false
      },
      "rules": "openAtEnd",
      "perTargetVerdicts": true,
      "orderingError": true,
      "incomplete": true
    },
    {
      "name": "openAtEnd unknown before A",
      "sequence": [
        "unavailable",
        "true-A"
      ],
      "verdicts": {
        "A": true,
        "B": false
      },
      "rules": "openAtEnd",
      "orderingError": false,
      "incomplete": true
    },
    {
      "name": "openAtEnd A unknown false tail",
      "sequence": [
        "true-A",
        "unavailable",
        "false"
      ],
      "verdicts": {
        "A": true,
        "B": false
      },
      "rules": "openAtEnd",
      "perTargetVerdicts": true,
      "orderingError": false,
      "incomplete": true
    },
    {
      "name": "ordered B then A",
      "sequence": [
        "true-B",
        "true-A"
      ],
      "verdicts": {
        "A": true,
        "B": true
      },
      "rules": "open",
      "ordered": true,
      "orderingError": true
    },
    {
      "name": "ordered A unknown B",
      "sequence": [
        "true-A",
        "unavailable",
        "true-B"
      ],
      "verdicts": {
        "A": true,
        "B": true
      },
      "rules": "open",
      "ordered": true,
      "orderingError": false,
      "incomplete": true
    },
    {
      "name": "tighter B min remains separate",
      "sequence": [
        "true-A",
        "unavailable"
      ],
      "verdicts": {
        "A": true,
        "B": false
      },
      "minB": 2,
      "noG2bMinimum": true,
      "incomplete": true
    },
    {
      "name": "conditional nested group unsupported",
      "sequence": [
        "false",
        "unavailable"
      ],
      "verdicts": {
        "A": false,
        "B": false
      },
      "scope": "conditional",
      "unchangedOutsideScope": true
    },
    {
      "name": "caller subset unsupported",
      "sequence": [
        "false",
        "unavailable"
      ],
      "verdicts": {
        "A": false,
        "B": false
      },
      "scope": "subset",
      "unchangedOutsideScope": true
    },
    {
      "name": "cloned array unsupported",
      "sequence": [
        "false",
        "unavailable"
      ],
      "verdicts": {
        "A": false,
        "B": false
      },
      "scope": "clone",
      "unchangedOutsideScope": true
    },
    {
      "name": "rest after resolve unsupported",
      "sequence": [
        "false",
        "unavailable"
      ],
      "verdicts": {
        "A": false,
        "B": false
      },
      "path": "item.resolve().status",
      "unchangedOutsideScope": true
    },
    {
      "name": "mixed discriminator AND unsupported",
      "sequence": [
        "false",
        "unavailable"
      ],
      "verdicts": {
        "A": false,
        "B": false
      },
      "andDiscriminator": true,
      "unchangedOutsideScope": true
    },
    {
      "name": "missing source resource unsupported",
      "sequence": [
        "false",
        "unavailable"
      ],
      "verdicts": {
        "A": false,
        "B": false
      },
      "scope": "no-source",
      "unchangedOutsideScope": true
    },
    {
      "name": "unverified target matching meta cannot become positive proof",
      "sequence": [
        "unknown-meta",
        "unavailable"
      ],
      "verdicts": {
        "A": "unknown",
        "B": false
      },
      "unchangedOutsideScope": true
    },
    {
      "name": "duplicate slice labels remain opaque",
      "sequence": [
        "false"
      ],
      "verdicts": {
        "A": "unknown",
        "B": false
      },
      "duplicateSliceName": true,
      "unchangedOutsideScope": true
    },
    {
      "name": "malformed empty target SD type is unverified",
      "sequence": [
        "false"
      ],
      "verdicts": {
        "A": false,
        "B": false
      },
      "aType": "",
      "closedCount": 0,
      "incomplete": true
    },
    {
      "name": "unrecognized target SD type is unverified",
      "sequence": [
        "false"
      ],
      "verdicts": {
        "A": false,
        "B": false
      },
      "aType": "InventedResourceType",
      "closedCount": 0,
      "incomplete": true
    },
    {
      "name": "foreign target-definition URL remains unknown",
      "sequence": [
        "false",
        "unavailable"
      ],
      "aType": "Patient",
      "aDefinitionUrl": "foreign",
      "verdicts": {
        "A": false,
        "B": false
      },
      "closedCount": 0,
      "incomplete": true,
      "sourceContract": "Mismatch of concrete type is negative evidence only for the actual requested loaded definition. Legacy Boolean output remains unchanged; unknown cannot be converted to confirmed negative from unavailable canonical identity."
    },
    {
      "name": "missing target-definition URL remains unknown",
      "sequence": [
        "false",
        "unavailable"
      ],
      "aType": "Patient",
      "aDefinitionUrl": "missing",
      "verdicts": {
        "A": false,
        "B": false
      },
      "closedCount": 0,
      "incomplete": true,
      "sourceContract": "Mismatch of concrete type is negative evidence only for the actual requested loaded definition. Legacy Boolean output remains unchanged; unknown cannot be converted to confirmed negative from unavailable canonical identity."
    }
  ];

  describe('Scoped confirmed profile nonmembers preserve unknown neighbors', () => {
    it.each(cases)('$name', async c => {
      const result = await run(c);
      const details = (issue: any): Record<string, unknown> => issue && typeof issue.details === 'object' && issue.details !== null ? issue.details : {};
      const closed = result.issues.find(issue => issue.code === 'profile-slice-closed-unmatched');
      if (c.closedCount !== undefined) {
        if (c.closedCount === 0) expect(closed).toBeUndefined();
        else expect(details(closed).count).toBe(c.closedCount);
      }
      if (c.incomplete !== undefined) expect(result.issues.some(issue => details(issue).validationComplete === false)).toBe(c.incomplete);
      if (c.orderingError !== undefined) expect(result.issues.some(issue => issue.code === 'profile-slice-ordering-violation')).toBe(c.orderingError);
      if (c.openAdviceIndices !== undefined) expect(result.issues.filter(issue => issue.code === 'profile-slice-open-unmatched')
        .map(issue => Number(issue.path?.match(/\[(\d+)\]$/)?.[1]))).toEqual(c.openAdviceIndices);
      if (c.noG2bMinimum) expect(result.issues.some(issue => issue.code === 'profile-slice-min-cardinality' && details(issue).sliceName === 'B')).toBe(false);
      if (c.unchangedOutsideScope) {
        if (c.andDiscriminator) expect(result.assignment.unverifiedProfile).toBeNull();
        else expect(result.assignment.nonmembers).toBeNull();
      }
      for (const index of result.assignment.nonmembers ?? []) {
        expect(result.assignment.known.some(slice => slice.indices.includes(index))).toBe(false);
        expect(result.assignment.matched.some(slice => slice.indices.includes(index))).toBe(false);
      }
    });
  });
});

describe("slicing-type-profile-root-context", () => {
  // Modelled on de.basisprofil.r4 gender-amtlich-de: the extension profile's
  // invariant reads the CONTAINING resource through %resource. Regression for
  // the profiled-precision FP where the slice value itself was bound as
  // %resource and `%resource.where(gender='other')` came back empty.
  const genderExtensionProfile: StructureDefinition = {
    resourceType: 'StructureDefinition',
    url: 'http://example.org/StructureDefinition/gender-amtlich-de',
    name: 'GenderAmtlichDe',
    status: 'active',
    kind: 'complex-type',
    abstract: false,
    type: 'Extension',
    snapshot: {
      element: [
        { id: 'Extension', path: 'Extension' },
        {
          id: 'Extension.value[x]',
          path: 'Extension.value[x]',
          constraint: [{
            key: 'gender-amtlich-1',
            severity: 'error',
            human: 'The extension may only be populated when gender is other',
            expression: "%resource.where(gender='other').exists()",
          }],
        },
      ],
    },
  } as StructureDefinition;

  const genderSlice: SliceDefinition = {
    sliceName: 'Geschlecht-administrativ',
    path: 'Patient.gender.extension',
    min: 0,
    max: '1',
    type: [{
      code: 'Extension',
      profile: ['http://example.org/StructureDefinition/gender-amtlich-de'],
    }],
  };

  const genderExtensionInstance = {
    url: 'http://example.org/StructureDefinition/gender-amtlich-de',
    valueCoding: { system: 'http://fhir.de/CodeSystem/gender-amtlich-de', code: 'D' },
  };

  function validateWithPatient(gender: string) {
    return validateSliceTypeProfileConstraints(
      genderExtensionInstance,
      genderSlice,
      'Patient.gender.extension[0]',
      'R4',
      async () => genderExtensionProfile,
      new ConstraintValidator(),
      { resourceType: 'Patient', id: 'example', gender },
    );
  }

  describe('validateSliceTypeProfileConstraints %resource binding', () => {
    // Da Vinci DTR Parameters/QuestionnairePackageOutputParamsExample carries a
    // collection Bundle in parameter:PackageBundle.resource.
    it('binds %resource to a slice value that is a resource itself', async () => {
      const bundleProfile = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/package-bundle',
        type: 'Bundle',
        snapshot: { element: [{
          id: 'Bundle',
          path: 'Bundle',
          constraint: [{
            key: 'bdl-3',
            severity: 'error',
            human: 'entry.request mandatory for batch/transaction/history, otherwise prohibited',
            expression: "entry.all(request.exists() = (%resource.type = 'batch' or %resource.type = 'transaction' or %resource.type = 'history'))",
          }],
        }] },
      } as unknown as StructureDefinition;
      const parameterSlice: SliceDefinition = {
        sliceName: 'PackageBundle',
        path: 'Parameters.parameter',
        min: 1,
        max: '1',
        childTypes: new Map([['resource', [{ code: 'Bundle', profile: [bundleProfile.url] }]]]),
      };
      const parameter = {
        name: 'PackageBundle',
        resource: { resourceType: 'Bundle', type: 'collection', entry: [{ resource: { resourceType: 'Patient', id: 'p' } }] },
      };

      const issues = await validateSliceTypeProfileConstraints(
        parameter,
        parameterSlice,
        'Parameters.parameter[0]',
        'R4',
        async () => bundleProfile,
        new ConstraintValidator(),
        { resourceType: 'Parameters', parameter: [parameter] },
      );

      expect(issues.filter(issue => issue.ruleId === 'bdl-3')).toEqual([]);
    });

    it('binds %resource to the containing resource, not the slice value', async () => {
      const issues = await validateWithPatient('other');

      expect(issues.find(issue => issue.ruleId === 'gender-amtlich-1')).toBeUndefined();
    });

    it('still reports the violation when the containing resource fails the invariant', async () => {
      const issues = await validateWithPatient('male');

      const violation = issues.find(issue => issue.ruleId === 'gender-amtlich-1');
      expect(violation).toBeDefined();
      expect(violation?.severity).toBe('error');
      expect(violation?.path).toBe('Patient.gender.extension[0].valueCoding');
    });

    it('uses a child type profile for slice identity and invariant validation', async () => {
      const sorCanonical = 'http://example.org/StructureDefinition/sor-identifier';
      const sorIdentifierProfile: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: sorCanonical,
        name: 'SorIdentifier',
        status: 'active',
        kind: 'complex-type',
        abstract: false,
        type: 'Identifier',
        snapshot: {
          element: [
            { id: 'Identifier', path: 'Identifier' },
            { id: 'Identifier.system', path: 'Identifier.system', fixedUri: 'urn:oid:1.2.3.4' } as any,
            {
              id: 'Identifier.value',
              path: 'Identifier.value',
              constraint: [{
                key: 'min-digits-sor',
                severity: 'warning',
                human: 'SOR identifiers must contain at least 15 digits',
                expression: "matches('^([0-9]){15,}$')",
              }],
            },
          ],
        },
      } as StructureDefinition;
      const patientProfile: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/patient-sor',
        name: 'PatientSor',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Patient',
        snapshot: {
          element: [
            {
              id: 'Patient.generalPractitioner',
              path: 'Patient.generalPractitioner',
              slicing: {
                discriminator: [{ type: 'value', path: 'identifier.system' }],
                rules: 'closed',
              },
            } as any,
            {
              id: 'Patient.generalPractitioner:sor',
              path: 'Patient.generalPractitioner',
              sliceName: 'sor',
              min: 0,
              max: '*',
              type: [{ code: 'Reference' }],
            } as any,
            {
              id: 'Patient.generalPractitioner:sor.identifier',
              path: 'Patient.generalPractitioner.identifier',
              min: 1,
              max: '1',
              type: [{ code: 'Identifier', profile: [sorCanonical] }],
            } as any,
          ],
        },
      } as StructureDefinition;
      const slicingValidator = new SlicingValidator();
      slicingValidator.setTypeProfileResolver(async url => (
        url.split('|')[0] === sorCanonical ? sorIdentifierProfile : null
      ));

      const issues = await slicingValidator.validateSlicing(
        [{ identifier: { system: 'urn:oid:1.2.3.4', value: '73456' } }],
        'Patient.generalPractitioner',
        patientProfile,
        null,
        undefined,
        'R4',
        { resourceType: 'Patient' },
      );

      expect(issues).toContainEqual(expect.objectContaining({
        ruleId: 'min-digits-sor',
        // A constraint authored as severity 'warning' is reported as a warning
        // since the severity fix in this release; it is no longer demoted.
        severity: 'warning',
        path: 'Patient.generalPractitioner[0].identifier.value',
      }));
      expect(issues.find(issue => ['profile-slice-validation-error', 'profile-slice-validation-incomplete'].includes(issue.code ?? ''))).toBeUndefined();
      expect(issues.find(issue => issue.code === 'profile-slice-closed-unmatched')).toBeUndefined();
    });

    it('does not treat multiple child profile candidates as cumulative constraints', async () => {
      const candidateProfiles = [
        {
          resourceType: 'StructureDefinition',
          url: 'http://example.org/StructureDefinition/patient-name',
          type: 'Patient',
          differential: { element: [{ path: 'Patient.name', min: 1 }] },
        },
        {
          resourceType: 'StructureDefinition',
          url: 'http://example.org/StructureDefinition/patient-birth-date',
          type: 'Patient',
          differential: { element: [{ path: 'Patient.birthDate', min: 1 }] },
        },
      ] as StructureDefinition[];
      const multipleCandidateSlice: SliceDefinition = {
        sliceName: 'one',
        path: 'Parameters.parameter',
        min: 1,
        max: '1',
        childTypes: new Map([['resource', [{
          code: 'Resource',
          profile: candidateProfiles.map(profile => profile.url!),
        }]]]),
      };

      const issues = await validateSliceTypeProfileConstraints(
        { name: 'one', resource: { resourceType: 'Patient', id: '1' } },
        multipleCandidateSlice,
        'Parameters.parameter[0]',
        'R4',
        async url => candidateProfiles.find(profile => profile.url === url) ?? null,
        new ConstraintValidator(),
      );

      expect(issues).toEqual([]);
    });
  });
});

describe("slicing-validator-discriminator-regressions", () => {
  const validator = new SlicingValidator();

  describe("SlicingValidator discriminator regressions", () => {
    it("does not match a max-zero empty-pattern placeholder slice as a wildcard", async () => {
      const profile: StructureDefinition = {
        resourceType: "StructureDefinition",
        url: "http://example.org/StructureDefinition/closed-coding-slices",
        name: "ClosedCodingSlices",
        status: "active",
        kind: "resource",
        abstract: false,
        type: "Observation",
        snapshot: {
          element: [
            {
              id: "Observation.code.coding",
              path: "Observation.code.coding",
              slicing: {
                discriminator: [{ type: "pattern", path: "$this" }],
                rules: "closed",
              },
            } as any,
            {
              id: "Observation.code.coding:prohibited",
              path: "Observation.code.coding",
              sliceName: "prohibited",
              min: 0,
              max: "0",
              patternCoding: {},
            } as any,
            {
              id: "Observation.code.coding:loinc",
              path: "Observation.code.coding",
              sliceName: "loinc",
              min: 1,
              max: "1",
              patternCoding: { system: "http://loinc.org", code: "9217-1" },
            } as any,
          ],
        },
      };

      const issues = await new SlicingValidator().validateSlicing(
        [{ system: "http://snomed.info/sct", code: "251849009" }],
        "Observation.code.coding",
        profile,
      );

      expect(issues).toContainEqual(
        expect.objectContaining({
          code: "profile-slice-min-cardinality",
          details: expect.objectContaining({ sliceName: "loinc" }),
        }),
      );
      expect(issues).toContainEqual(
        expect.objectContaining({
          code: "profile-slice-closed-unmatched",
        }),
      );
      expect(
        issues.filter((issue) => issue.code === "profile-slice-max-cardinality"),
      ).toHaveLength(0);
    });

    it("matches parent slices whose discriminator values live in nested coding slices", async () => {
      const profile = testStructureDefinition({
        url: "http://hl7.org/fhir/StructureDefinition/bp-test",
        name: "BloodPressureTest",
        type: "Observation",
        snapshot: {
          element: [
            {
              id: "Observation.component",
              path: "Observation.component",
              slicing: {
                discriminator: [
                  { type: "value", path: "code.coding.code" },
                  { type: "value", path: "code.coding.system" },
                ],
                rules: "open",
              },
            },
            {
              id: "Observation.component:SystolicBP",
              path: "Observation.component",
              sliceName: "SystolicBP",
              min: 1,
              max: "1",
            },
            {
              id: "Observation.component:SystolicBP.code.coding:SBPCode.code",
              path: "Observation.component.code.coding.code",
              fixedCode: "8480-6",
            },
            {
              id: "Observation.component:SystolicBP.code.coding:SBPCode.system",
              path: "Observation.component.code.coding.system",
              fixedUri: "http://loinc.org",
            },
            {
              id: "Observation.component:DiastolicBP",
              path: "Observation.component",
              sliceName: "DiastolicBP",
              min: 1,
              max: "1",
            },
            {
              id: "Observation.component:DiastolicBP.code.coding:DBPCode.code",
              path: "Observation.component.code.coding.code",
              fixedCode: "8462-4",
            },
            {
              id: "Observation.component:DiastolicBP.code.coding:DBPCode.system",
              path: "Observation.component.code.coding.system",
              fixedUri: "http://loinc.org",
            },
          ],
        },
      });

      const issues = await validator.validateSlicing(
        [
          { code: { coding: [{ system: "http://loinc.org", code: "8480-6" }] } },
          { code: { coding: [{ system: "http://loinc.org", code: "8462-4" }] } },
        ],
        "Observation.component",
        profile,
        undefined,
        "Observation.component",
      );

      expect(
        issues.filter((issue) => issue.code === "profile-slice-min-cardinality"),
      ).toEqual([]);
    });

    it("enforces required children inherited from a Coding type profile", async () => {
      const profileUrl =
        "https://gematik.de/fhir/isik/StructureDefinition/ISiKICD10GMCoding";
      const validatorWithResolver = new SlicingValidator();
      validatorWithResolver.setTypeProfileResolver(async (url) =>
        url === profileUrl
          ? ({
              resourceType: "StructureDefinition",
              url: profileUrl,
              name: "ISiKICD10GMCoding",
              status: "active",
              kind: "complex-type",
              abstract: false,
              type: "Coding",
              snapshot: {
                element: [
                  { id: "Coding", path: "Coding" },
                  {
                    id: "Coding.system",
                    path: "Coding.system",
                    min: 1,
                    patternUri: "http://fhir.de/CodeSystem/bfarm/icd-10-gm",
                  },
                  { id: "Coding.version", path: "Coding.version", min: 1 },
                ],
              },
            } as any)
          : null,
      );

      const diagnosisProfile: StructureDefinition = {
        resourceType: "StructureDefinition",
        url: "https://gematik.de/fhir/isik/StructureDefinition/ISiKDiagnose",
        name: "ISiKDiagnose",
        status: "active",
        kind: "resource",
        abstract: false,
        type: "Condition",
        snapshot: {
          element: [
            {
              id: "Condition.code.coding",
              path: "Condition.code.coding",
              slicing: {
                discriminator: [{ type: "pattern", path: "$this" }],
                rules: "open",
              },
            },
            {
              id: "Condition.code.coding:ICD-10-GM",
              path: "Condition.code.coding",
              sliceName: "ICD-10-GM",
              min: 0,
              max: "1",
              type: [{ code: "Coding", profile: [profileUrl] }],
              patternCoding: {
                system: "http://fhir.de/CodeSystem/bfarm/icd-10-gm",
              },
            },
          ],
        },
      } as any;

      const issues = await validatorWithResolver.validateSlicing(
        [{ system: "http://fhir.de/CodeSystem/bfarm/icd-10-gm", code: "M17.0" }],
        "Condition.code.coding",
        diagnosisProfile,
      );

      expect(issues).toContainEqual(
        expect.objectContaining({
          code: "structural-cardinality-min",
          severity: "error",
          path: "Condition.code.coding[0].version",
        }),
      );
    });

    it("enforces FHIRPath constraints inherited from a matched Coding type profile", async () => {
      const profileUrl =
        "https://gematik.de/fhir/isik/StructureDefinition/ISiKSnomedCTCoding";
      const validatorWithResolver = new SlicingValidator();
      validatorWithResolver.setTypeProfileResolver(async (url) =>
        url === profileUrl
          ? ({
              resourceType: "StructureDefinition",
              url: profileUrl,
              name: "ISiKSnomedCTCoding",
              status: "active",
              kind: "complex-type",
              abstract: false,
              type: "Coding",
              snapshot: {
                element: [
                  { id: "Coding", path: "Coding" },
                  {
                    id: "Coding.system",
                    path: "Coding.system",
                    patternUri: "http://snomed.info/sct",
                  },
                  {
                    id: "Coding.version",
                    path: "Coding.version",
                    constraint: [
                      {
                        key: "sct-version-de",
                        severity: "error",
                        human: "The SNOMED CT version must be a German edition",
                        expression:
                          "startsWith('http://snomed.info/sct/11000274103')",
                      },
                    ],
                  },
                ],
              },
              differential: {
                element: [
                  {
                    id: "Coding.version",
                    path: "Coding.version",
                    constraint: [
                      {
                        key: "sct-version-de",
                        severity: "error",
                        human: "The SNOMED CT version must be a German edition",
                        expression:
                          "startsWith('http://snomed.info/sct/11000274103')",
                      },
                    ],
                  },
                ],
              },
            } as any)
          : null,
      );

      const observationProfile: StructureDefinition = {
        resourceType: "StructureDefinition",
        url: "https://gematik.de/fhir/isik/StructureDefinition/TestObservation",
        name: "TestObservation",
        status: "active",
        kind: "resource",
        abstract: false,
        type: "Observation",
        snapshot: {
          element: [
            {
              id: "Observation.code.coding",
              path: "Observation.code.coding",
              slicing: {
                discriminator: [{ type: "pattern", path: "system" }],
                rules: "open",
              },
            },
            {
              id: "Observation.code.coding:snomed-ct",
              path: "Observation.code.coding",
              sliceName: "snomed-ct",
              min: 0,
              max: "*",
              type: [{ code: "Coding", profile: [profileUrl] }],
            },
          ],
        },
      } as any;

      const issues = await validatorWithResolver.validateSlicing(
        [
          {
            system: "http://snomed.info/sct",
            code: "404684003",
            version: "http://snomed.info/sct/900000000000207008/version/20250101",
          },
        ],
        "Observation.code.coding",
        observationProfile,
      );

      expect(issues).toContainEqual(
        expect.objectContaining({
          code: "profile-constraint-violation",
          path: "Observation.code.coding[0].version",
          details: expect.objectContaining({ constraintKey: "sct-version-de" }),
        }),
      );
    });

    it("matches an incomplete Quantity slice and reports its child constraints", async () => {
      const observationProfile: StructureDefinition = {
        resourceType: "StructureDefinition",
        url: "http://hl7.org/fhir/StructureDefinition/resprate",
        name: "RespRate",
        status: "active",
        kind: "resource",
        abstract: false,
        type: "Observation",
        snapshot: {
          element: [
            {
              id: "Observation.value[x]",
              path: "Observation.value[x]",
              min: 0,
              max: "1",
              slicing: {
                discriminator: [{ type: "type", path: "$this" }],
                rules: "closed",
                ordered: false,
              },
            } as any,
            {
              id: "Observation.value[x]:valueQuantity",
              path: "Observation.value[x]",
              sliceName: "valueQuantity",
              min: 0,
              max: "1",
              type: [{ code: "Quantity" }],
            } as any,
            {
              id: "Observation.value[x]:valueQuantity.unit",
              path: "Observation.value[x].unit",
              min: 1,
              max: "1",
            } as any,
            {
              id: "Observation.value[x]:valueQuantity.code",
              path: "Observation.value[x].code",
              min: 1,
              max: "1",
              fixedCode: "/min",
            } as any,
          ],
        },
      };

      const localValidator = new SlicingValidator();
      const issues = await localValidator.validateSlicing(
        [
          {
            value: 12,
            system: "http://unitsofmeasure.org",
            code: "{Breaths}/min",
          },
        ],
        "Observation.value[x]",
        observationProfile,
      );

      expect(
        issues.find((i) => i.code === "profile-slice-closed-unmatched"),
      ).toBeUndefined();
      expect(issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: "structural-cardinality-min",
            path: "Observation.valueQuantity.unit",
          }),
          expect.objectContaining({
            code: "profile-slice-fixed-value-mismatch",
            path: "Observation.valueQuantity.code",
          }),
        ]),
      );
    });

    it("does not create resource errors from differential-only slices whose inherited discriminator metadata is missing", async () => {
      const incompleteProfile: StructureDefinition = {
        resourceType: "StructureDefinition",
        url: "https://fhir.kbv.de/StructureDefinition/KBV_PR_FOR_Practitioner",
        version: "1.1.0",
        name: "IncompleteKbvPractitioner",
        status: "active",
        kind: "resource",
        abstract: false,
        type: "Practitioner",
        snapshot: {
          element: [
            {
              id: "Practitioner.identifier",
              path: "Practitioner.identifier",
              slicing: {
                discriminator: [{ type: "pattern", path: "type" }],
                rules: "closed",
              },
            } as any,
            {
              id: "Practitioner.identifier:ANR",
              path: "Practitioner.identifier",
              sliceName: "ANR",
              min: 0,
              max: "1",
            } as any,
            {
              id: "Practitioner.identifier:Telematik-ID",
              path: "Practitioner.identifier",
              sliceName: "Telematik-ID",
              min: 0,
              max: "1",
            } as any,
          ],
        },
      };

      const issues = await validator.validateSlicing(
        [
          { type: { coding: [{ code: "LANR" }] }, value: "838382202" },
          { type: { coding: [{ code: "PRN" }] }, value: "1-838382202" },
        ],
        "Practitioner.identifier",
        incompleteProfile,
      );

      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({
        code: "profile-slice-validation-incomplete",
        severity: "information",
        details: { reason: "unresolved-discriminator-metadata" },
      });
      expect(issues.some((issue) => issue.severity === "error")).toBe(false);
    });

    it("does not treat a slice with no evidence for its only discriminator as a wildcard", async () => {
      const partiallyResolvedProfile: StructureDefinition = {
        resourceType: "StructureDefinition",
        url: "https://example.org/StructureDefinition/partially-resolved-organization",
        name: "PartiallyResolvedOrganization",
        status: "active",
        kind: "resource",
        abstract: false,
        type: "Organization",
        snapshot: {
          element: [
            {
              id: "Organization.identifier",
              path: "Organization.identifier",
              slicing: {
                discriminator: [{ type: "pattern", path: "type" }],
                rules: "open",
              },
            } as any,
            {
              id: "Organization.identifier:Institutionskennzeichen",
              path: "Organization.identifier",
              sliceName: "Institutionskennzeichen",
              min: 0,
              max: "1",
            } as any,
            {
              id: "Organization.identifier:Betriebsstaettennummer",
              path: "Organization.identifier",
              sliceName: "Betriebsstaettennummer",
              min: 0,
              max: "1",
            } as any,
            {
              id: "Organization.identifier:Betriebsstaettennummer.type",
              path: "Organization.identifier.type",
              patternCodeableConcept: {
                coding: [
                  {
                    system: "http://terminology.hl7.org/CodeSystem/v2-0203",
                    code: "BSNR",
                  },
                ],
              },
            } as any,
          ],
        },
      };

      const issues = await validator.validateSlicing(
        [
          {
            type: {
              coding: [
                {
                  system: "http://terminology.hl7.org/CodeSystem/v2-0203",
                  code: "BSNR",
                },
              ],
            },
          },
          {
            type: {
              coding: [
                {
                  system: "http://terminology.hl7.org/CodeSystem/v2-0203",
                  code: "PRN",
                },
              ],
            },
          },
        ],
        "Organization.identifier",
        partiallyResolvedProfile,
      );

      expect(
        issues.find((issue) => issue.code === "profile-slice-max-cardinality"),
      ).toBeUndefined();
      expect(
        issues.find((issue) => issue.code === "profile-slice-closed-unmatched"),
      ).toBeUndefined();
      expect(issues).toContainEqual(
        expect.objectContaining({
          code: "profile-slice-validation-incomplete",
          severity: "information",
          details: expect.objectContaining({
            reason: "unresolved-slice-discriminator-metadata",
            unresolvedSliceNames: ["Institutionskennzeichen"],
          }),
        }),
      );
    });

    it("does not report a required primitive child missing when only its sidecar is present", () => {
      const profile = testStructureDefinition({
        url: "http://example.org/StructureDefinition/patient",
        name: "PatientProfile",
        type: "Patient",
        snapshot: {
          element: [
            {
              id: "Patient.identifier:MaskierterVersichertenIdentifer",
              path: "Patient.identifier",
              sliceName: "MaskierterVersichertenIdentifer",
            },
            {
              id: "Patient.identifier:MaskierterVersichertenIdentifer.value",
              path: "Patient.identifier.value",
              min: 1,
            },
          ],
        },
      });

      const issues = emitMatchedSliceChildIssues(
        {
          system: "http://fhir.de/sid/gkv/kvid-10",
          _value: {
            extension: [
              {
                url: "http://hl7.org/fhir/StructureDefinition/data-absent-reason",
                valueCode: "masked",
              },
            ],
          },
        },
        {
          path: "Patient.identifier",
          sliceName: "MaskierterVersichertenIdentifer",
        } as any,
        "Patient.identifier[0]",
        profile,
      );

      expect(issues).toHaveLength(0);
    });

    it("preserves profile context for missing mustSupport slice children", () => {
      const profile = testStructureDefinition({
        url: "http://example.org/StructureDefinition/patient-slice",
        name: "PatientSliceProfile",
        type: "Patient",
        snapshot: {
          element: [
            {
              id: "Patient.name:name",
              path: "Patient.name",
              sliceName: "name",
            },
            {
              id: "Patient.name:name.prefix",
              path: "Patient.name.prefix",
              mustSupport: true,
            },
          ],
        },
      });

      const issues = emitMatchedSliceChildIssues(
        { family: "Example" },
        { path: "Patient.name", sliceName: "name" } as any,
        "Patient.name[0]",
        profile,
      );

      expect(issues).toContainEqual(
        expect.objectContaining({
          code: "profile-mustsupport-missing",
          path: "Patient.name[0]:name.prefix",
          profile: "http://example.org/StructureDefinition/patient-slice",
        }),
      );
    });

    it("honors the configured severity for missing mustSupport slice children", () => {
      const profile = testStructureDefinition({
        url: "http://example.org/StructureDefinition/patient-slice",
        name: "PatientSliceProfile",
        type: "Patient",
        snapshot: {
          element: [
            {
              id: "Patient.name:name",
              path: "Patient.name",
              sliceName: "name",
            },
            {
              id: "Patient.name:name.prefix",
              path: "Patient.name.prefix",
              mustSupport: true,
            },
          ],
        },
      });

      const issues = emitMatchedSliceChildIssues(
        { family: "Example" },
        { path: "Patient.name", sliceName: "name" } as any,
        "Patient.name[0]",
        profile,
        "information",
      );

      expect(issues).toContainEqual(
        expect.objectContaining({
          code: "profile-mustsupport-missing",
          severity: "information",
        }),
      );
    });

    it("matches value $this slices that constrain the whole Coding with patternCoding", async () => {
      const bodyTemperatureProfile = testStructureDefinition({
        url: "http://nictiz.nl/fhir/StructureDefinition/zib-BodyTemperature",
        name: "ZibBodyTemperature",
        type: "Observation",
        snapshot: {
          element: [
            {
              id: "Observation.code.coding",
              path: "Observation.code.coding",
              min: 1,
              max: "*",
              type: [{ code: "Coding" }],
              slicing: {
                discriminator: [{ type: "value", path: "$this" }],
                rules: "open",
              },
            },
            {
              id: "Observation.code.coding:BodyTempCode",
              path: "Observation.code.coding",
              sliceName: "BodyTempCode",
              min: 1,
              max: "1",
              type: [{ code: "Coding" }],
              patternCoding: {
                system: "http://loinc.org",
                code: "8310-5",
              },
            },
          ],
        },
      });

      const issues = await validator.validateSlicing(
        [
          {
            system: "http://loinc.org",
            code: "8310-5",
            display: "Body temperature",
          },
        ],
        "Observation.code.coding",
        bodyTemperatureProfile,
      );

      expect(issues.some((i) => i.code === "profile-slice-min-cardinality")).toBe(
        false,
      );
    });

    it("does not enforce required slices whose type profile is for another FHIR version", async () => {
      const r4ProfileWithR5ExtensionSlice: StructureDefinition = {
        resourceType: "StructureDefinition",
        url: "http://example.org/StructureDefinition/r4-procedure",
        name: "R4Procedure",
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
              slicing: {
                discriminator: [{ type: "value", path: "url" }],
                rules: "open",
              },
            },
            {
              id: "Procedure.extension:recorded",
              path: "Procedure.extension",
              sliceName: "recorded",
              min: 1,
              max: "1",
              type: [
                {
                  code: "Extension",
                  profile: [
                    "http://hl7.org/fhir/5.0/StructureDefinition/procedure-recorded",
                  ],
                },
              ],
            },
          ],
        },
      } as any;

      const issues = await validator.validateSlicing(
        [],
        "Procedure.extension",
        r4ProfileWithR5ExtensionSlice,
        null,
        "Procedure.extension",
        "R4",
      );

      expect(
        issues.filter((i) => i.code === "profile-slice-min-cardinality"),
      ).toHaveLength(0);
    });

    it("matches primitive fixedCanonical slices on meta.profile", async () => {
      const kbvPatientProfile: StructureDefinition = {
        resourceType: "StructureDefinition",
        url: "https://fhir.kbv.de/StructureDefinition/KBV_PR_FOR_Patient",
        name: "KBV_PR_FOR_Patient",
        status: "active",
        kind: "resource",
        abstract: false,
        type: "Patient",
        snapshot: {
          element: [
            {
              id: "Patient.meta.profile",
              path: "Patient.meta.profile",
              min: 1,
              max: "*",
              slicing: {
                discriminator: [{ type: "value", path: "$this" }],
                rules: "open",
              },
            },
            {
              id: "Patient.meta.profile:forProfile",
              path: "Patient.meta.profile",
              sliceName: "forProfile",
              min: 1,
              max: "1",
              fixedCanonical:
                "https://fhir.kbv.de/StructureDefinition/KBV_PR_FOR_Patient|1.3",
            },
          ],
        },
      } as any;

      const issues = await validator.validateSlicing(
        ["https://fhir.kbv.de/StructureDefinition/KBV_PR_FOR_Patient|1.3"],
        "Patient.meta.profile",
        kbvPatientProfile,
      );

      expect(
        issues.filter((i) => i.code === "profile-slice-min-cardinality"),
      ).toHaveLength(0);
      expect(issues.filter((i) => i.code?.includes("fixed-value"))).toHaveLength(
        0,
      );
    });

    it("reports a concrete fixedCanonical version mismatch instead of a missing meta.profile slice", async () => {
      const kbvPatientProfile: StructureDefinition = {
        resourceType: "StructureDefinition",
        url: "https://fhir.kbv.de/StructureDefinition/KBV_PR_FOR_Patient",
        name: "KBV_PR_FOR_Patient",
        status: "active",
        kind: "resource",
        abstract: false,
        type: "Patient",
        snapshot: {
          element: [
            {
              id: "Patient.meta.profile",
              path: "Patient.meta.profile",
              min: 1,
              max: "*",
              slicing: {
                discriminator: [{ type: "value", path: "$this" }],
                rules: "open",
              },
            },
            {
              id: "Patient.meta.profile:forProfile",
              path: "Patient.meta.profile",
              sliceName: "forProfile",
              min: 1,
              max: "1",
              fixedCanonical:
                "https://fhir.kbv.de/StructureDefinition/KBV_PR_FOR_Patient|1.3",
            },
          ],
        },
      } as any;

      const issues = await validator.validateSlicing(
        ["https://fhir.kbv.de/StructureDefinition/KBV_PR_FOR_Patient|1.1.0"],
        "Patient.meta.profile",
        kbvPatientProfile,
      );

      expect(
        issues.filter((i) => i.code === "profile-slice-min-cardinality"),
      ).toHaveLength(0);
      expect(issues).toContainEqual(
        expect.objectContaining({
          code: "profile-slice-fixed-value-mismatch",
          path: "Patient.meta.profile[0]",
          details: expect.objectContaining({
            sliceName: "forProfile",
            expectedValue:
              "https://fhir.kbv.de/StructureDefinition/KBV_PR_FOR_Patient|1.3",
            actualValueType: "string",
          }),
        }),
      );
      const fixedIssue = issues.find((i) => i.code === "profile-slice-fixed-value-mismatch");
      expect(fixedIssue?.details?.actualValue).toBeUndefined();
    });

    it("matches value $this slices using child patterns from a Coding type profile", async () => {
      const profileUrl = "http://example.org/StructureDefinition/BodyTempCoding";
      const validatorWithResolver = new SlicingValidator();
      validatorWithResolver.setTypeProfileResolver(async (url) =>
        url === profileUrl
          ? ({
              resourceType: "StructureDefinition",
              url: profileUrl,
              name: "BodyTempCoding",
              status: "draft",
              kind: "complex-type",
              abstract: false,
              type: "Coding",
              snapshot: {
                element: [
                  { id: "Coding", path: "Coding" },
                  {
                    id: "Coding.system",
                    path: "Coding.system",
                    patternUri: "http://loinc.org",
                  },
                  {
                    id: "Coding.code",
                    path: "Coding.code",
                    patternCode: "8310-5",
                  },
                ],
              },
            } as any)
          : null,
      );

      const bodyTemperatureProfile: StructureDefinition = {
        resourceType: "StructureDefinition",
        url: "http://nictiz.nl/fhir/StructureDefinition/zib-BodyTemperature",
        name: "ZibBodyTemperature",
        status: "draft",
        kind: "resource",
        abstract: false,
        type: "Observation",
        snapshot: {
          element: [
            {
              id: "Observation.code.coding",
              path: "Observation.code.coding",
              min: 1,
              max: "*",
              type: [{ code: "Coding" }],
              slicing: {
                discriminator: [{ type: "value", path: "$this" }],
                rules: "open",
              },
            },
            {
              id: "Observation.code.coding:BodyTempCode",
              path: "Observation.code.coding",
              sliceName: "BodyTempCode",
              min: 1,
              max: "1",
              type: [{ code: "Coding", profile: [profileUrl] }],
            },
          ],
        },
      } as any;

      const issues = await validatorWithResolver.validateSlicing(
        [
          {
            system: "http://loinc.org",
            code: "8310-5",
            display: "Body temperature",
          },
        ],
        "Observation.code.coding",
        bodyTemperatureProfile,
      );

      expect(issues.some((i) => i.code === "profile-slice-min-cardinality")).toBe(
        false,
      );
    });
  });
});
