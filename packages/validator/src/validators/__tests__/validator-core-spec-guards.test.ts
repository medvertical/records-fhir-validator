import { describe, expect, it } from 'vitest';
import { TypeValidator } from '../type-validator';
import { validateChoiceTypeProperties } from '../choice-type-property-validator';
import { validateBundleFullUrls } from '../bundle-entry-rules';
import {
  validateNoNullValues,
  validatePrimitiveSidecarArrayAlignment,
} from '../../core/executors/structural-primitive-sanity-rules';
import type { StructureDefinition } from '../../core/structure-definition-types';

describe('core FHIR validator spec guards', () => {
  describe('integer / unsignedInt / positiveInt / integer64 range bounds', () => {
    const typeValidator = new TypeValidator();

    it('enforces 32-bit signed range for integer', async () => {
      expect(await typeValidator.validate(-2147483648, [{ code: 'integer' }], 'Observation.valueInteger')).toEqual([]);
      expect(await typeValidator.validate(2147483647, [{ code: 'integer' }], 'Observation.valueInteger')).toEqual([]);

      const overflow = await typeValidator.validate(9999999999, [{ code: 'integer' }], 'Observation.valueInteger');
      expect(overflow).toEqual([expect.objectContaining({
        code: 'structural-invalid-format',
        severity: 'error',
        path: 'Observation.valueInteger',
      })]);

      const underflow = await typeValidator.validate(-2147483649, [{ code: 'integer' }], 'Observation.valueInteger');
      expect(underflow).toEqual([expect.objectContaining({
        code: 'structural-invalid-format',
        severity: 'error',
        path: 'Observation.valueInteger',
      })]);
    });

    it('enforces [0, 2147483647] for unsignedInt and [1, 2147483647] for positiveInt', async () => {
      expect(await typeValidator.validate(0, [{ code: 'unsignedInt' }], 'Bundle.total')).toEqual([]);
      expect(await typeValidator.validate(-1, [{ code: 'unsignedInt' }], 'Bundle.total')).toEqual([
        expect.objectContaining({ code: 'structural-invalid-format', severity: 'error', path: 'Bundle.total' }),
      ]);

      expect(await typeValidator.validate(1, [{ code: 'positiveInt' }], 'Timing.repeat.count')).toEqual([]);
      expect(await typeValidator.validate(0, [{ code: 'positiveInt' }], 'Timing.repeat.count')).toEqual([
        expect.objectContaining({ code: 'structural-invalid-format', severity: 'error', path: 'Timing.repeat.count' }),
      ]);
      expect(await typeValidator.validate(-5, [{ code: 'positiveInt' }], 'Timing.repeat.count')).toEqual([
        expect.objectContaining({ code: 'structural-invalid-format', severity: 'error', path: 'Timing.repeat.count' }),
      ]);
    });

    it('enforces 64-bit signed range for integer64', async () => {
      expect(await typeValidator.validate('9223372036854775807', [{ code: 'integer64' }], 'Observation.valueInteger64')).toEqual([]);
      expect(await typeValidator.validate('-9223372036854775808', [{ code: 'integer64' }], 'Observation.valueInteger64')).toEqual([]);
      expect(await typeValidator.validate(42, [{ code: 'integer64' }], 'Observation.valueInteger64')).toEqual([]);

      expect(await typeValidator.validate('9223372036854775808', [{ code: 'integer64' }], 'Observation.valueInteger64')).toEqual([
        expect.objectContaining({ code: 'structural-invalid-format', severity: 'error', path: 'Observation.valueInteger64' }),
      ]);
      expect(await typeValidator.validate('-9223372036854775809', [{ code: 'integer64' }], 'Observation.valueInteger64')).toEqual([
        expect.objectContaining({ code: 'structural-invalid-format', severity: 'error', path: 'Observation.valueInteger64' }),
      ]);
      expect(await typeValidator.validate(1e25, [{ code: 'integer64' }], 'Observation.valueInteger64')).toEqual([
        expect.objectContaining({ code: 'structural-invalid-format', severity: 'error', path: 'Observation.valueInteger64' }),
      ]);
    });
  });

  describe('JSON null value prohibition', () => {
    it('rejects null property values and unpaired null array entries', () => {
      const issues = validateNoNullValues(
        {
          resourceType: 'Patient',
          id: 'p1',
          active: null,
          name: [null, { given: [null] }],
        },
        'Patient',
      );

      expect(issues.map(i => [i.code, i.severity, i.path])).toEqual([
        ['structural-empty-value', 'error', 'Patient.active'],
        ['structural-empty-value', 'error', 'Patient.name[0]'],
        ['structural-empty-value', 'error', 'Patient.name[1].given[0]'],
      ]);
    });

    it('allows null placeholders paired with a non-null primitive or sidecar array counterpart', () => {
      const issues = validateNoNullValues(
        {
          resourceType: 'Patient',
          id: 'p1',
          name: [
            {
              given: [null, 'Anna'],
              _given: [{ extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason', valueCode: 'masked' }] }, null],
            },
          ],
        },
        'Patient',
      );

      expect(issues).toEqual([]);
    });

    it('defers excess sidecar null entries to alignment validation (patient-hs-1)', () => {
      const patient = {
        resourceType: 'Patient',
        name: [{ given: ['a'], _given: [{ id: 'test' }, null] }],
      };
      expect(validateNoNullValues(patient, 'Patient')).toEqual([]);
      expect(validatePrimitiveSidecarArrayAlignment(patient, 'Patient')).toEqual([
        expect.objectContaining({
          code: 'structural-primitive-array-alignment',
          severity: 'error',
          path: 'Patient.name[0].given',
        }),
      ]);
    });
  });

  describe('multiple choice[x] variants inside complex datatypes', () => {
    const dosageSD: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'http://hl7.org/fhir/StructureDefinition/Dosage',
      name: 'Dosage',
      status: 'active',
      kind: 'complex-type',
      abstract: false,
      type: 'Dosage',
      snapshot: {
        element: [
          { id: 'Dosage', path: 'Dosage', min: 0, max: '*' },
          {
            id: 'Dosage.asNeeded[x]',
            path: 'Dosage.asNeeded[x]',
            min: 0,
            max: '1',
            type: [{ code: 'boolean' }, { code: 'CodeableConcept' }],
          },
        ],
      },
    };

    const timingSD: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'http://hl7.org/fhir/StructureDefinition/Timing',
      name: 'Timing',
      status: 'active',
      kind: 'complex-type',
      abstract: false,
      type: 'Timing',
      snapshot: {
        element: [
          { id: 'Timing', path: 'Timing', min: 0, max: '*' },
          { id: 'Timing.repeat', path: 'Timing.repeat', min: 0, max: '1', type: [{ code: 'Element' }] },
          {
            id: 'Timing.repeat.bounds[x]',
            path: 'Timing.repeat.bounds[x]',
            min: 0,
            max: '1',
            type: [{ code: 'Duration' }, { code: 'Range' }, { code: 'Period' }],
          },
        ],
      },
    };

    it('reports multiple choice variants on Dosage.asNeeded[x] and Timing.repeat.bounds[x] at rebased paths', () => {
      const dosageIssues = validateChoiceTypeProperties(
        { asNeededBoolean: true, asNeededCodeableConcept: { text: 'pain' } },
        dosageSD,
        { basePath: 'MedicationRequest.dosageInstruction[0]', resourceType: 'MedicationRequest', multipleOnly: true },
      );
      expect(dosageIssues).toEqual([expect.objectContaining({
        code: 'structural-choice-type-multiple',
        severity: 'error',
        path: 'MedicationRequest.dosageInstruction[0].asNeeded[x]',
      })]);

      const timingIssues = validateChoiceTypeProperties(
        { repeat: { boundsDuration: { value: 5 }, boundsPeriod: { start: '2025-01-01' } } },
        timingSD,
        { basePath: 'MedicationRequest.dosageInstruction[0].timing', resourceType: 'MedicationRequest', multipleOnly: true },
      );
      expect(timingIssues).toEqual([expect.objectContaining({
        code: 'structural-choice-type-multiple',
        severity: 'error',
        path: 'MedicationRequest.dosageInstruction[0].timing.repeat.bounds[x]',
      })]);
    });
  });

  describe('Bundle.entry.fullUrl fragment prohibition', () => {
    it('rejects fullUrl containing a # fragment', () => {
      const issues = validateBundleFullUrls(
        {
          resourceType: 'Bundle',
          type: 'collection',
          entry: [{ fullUrl: 'https://example.org/fhir/Patient/1#frag', resource: { resourceType: 'Patient', id: '1' } }],
        },
        'collection',
      );

      expect(issues).toEqual([expect.objectContaining({
        code: 'structural-bundle-fullurl-invalid',
        severity: 'error',
        path: 'Bundle.entry[0].fullUrl',
      })]);
    });
  });
});
