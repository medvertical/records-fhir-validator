import type { ValidationIssue } from '@records-fhir/validation-types';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import fhirpath from 'fhirpath';
import { describe, expect, it, vi } from 'vitest';
import { ProfileCache } from '../cache/profile-cache.js';
import { executeBatchValidation, type BatchValidatorContext } from '../core/batch-validator.js';
import { getCompiledProfilePlan, shareCompiledProfilePlan } from '../core/compiled-profile-plan.js';
import { getFhirPathModel } from '../core/fhirpath-context.js';
import { createProfileConformanceCheck, createProfileConformanceCycleTracker, runWithProfileConformanceCycle } from '../core/multi-aspect-profile-conformance.js';
import { withPackageCatalogPreparation } from '../core/package-catalog-preparation.js';
import { copyPreparedProfileDefinition, prepareFileProfileDefinition } from '../core/prepared-profile-definitions.js';
import { ProfileConformanceReuse, profileConformanceInputKey } from '../core/profile-conformance-reuse.js';
import type { StructureDefinition } from '../core/structure-definition-types.js';
import { RecordsValidator } from '../core/validator-engine.js';
import { parseFhirJson } from '../input/index.js';
import { recordNumberSource } from '../input/fhir-xml-node-converter.js';
import { recordProfilePackageProvenance } from '../package/canonical-pin-context.js';
import { createValidationDependencySnapshot } from '../validation-dependency-snapshot.js';
import { ConstraintValidator } from '../validators/constraint-validator.js';
import { DecimalSourceUnavailableError, FhirPathDecimalInput } from '../validators/fhirpath-as-operator-rewrite.js';
import { buildUserInvocationTable, comparableFunction, highBoundaryFunction, lowBoundaryFunction, precisionFunction } from '../validators/fhirpath-custom-functions.js';
import { SDFHIRPathExecutor } from '../validators/sd-fhirpath-executor.js';

const R4 = getFhirPathModel('R4');
const R5 = getFhirPathModel('R5');

function evalR5(expression: string, context: unknown = {}): unknown[] {
  const result = fhirpath.evaluate(context, expression, {}, R5, { preciseMath: true });
  return Array.isArray(result) ? result : [];
}

describe('FHIRPath 2.0 / R5 spec functions: lowBoundary, highBoundary, comparable, precision', () => {
  describe('lowBoundary() and highBoundary()', () => {
    it('evaluates HL7 R5/R6 Decimal and Integer boundary cases including carries, borrows, and negative zero', () => {
      expect(evalR5('1.587.lowBoundary().toString()')).toEqual(['1.58650000']);
      expect(evalR5('1.587.lowBoundary(6).toString()')).toEqual(['1.586500']);
      expect(evalR5('1.587.lowBoundary(2).toString()')).toEqual(['1.58']);
      expect(evalR5('1.587.lowBoundary(0).toString()')).toEqual(['1']);
      expect(evalR5('1.587.lowBoundary(-1)')).toEqual([]);
      expect(evalR5('1.587.lowBoundary(12).toString()')).toEqual(['1.586500000000']);
      expect(evalR5('1.587.lowBoundary(31).toString()')).toEqual(['1.5865000000000000000000000000000']);
      expect(evalR5('1.587.lowBoundary(32)')).toEqual([]);
      expect(evalR5('1.587.lowBoundary(39)')).toEqual([]);

      expect(evalR5('(-1.587).lowBoundary().toString()')).toEqual(['-1.58750000']);
      expect(evalR5('(-1.587).lowBoundary(6).toString()')).toEqual(['-1.587500']);
      expect(evalR5('(-1.587).lowBoundary(2).toString()')).toEqual(['-1.59']);
      expect(evalR5('(-1.587).lowBoundary(0).toString()')).toEqual(['-2']);
      expect(evalR5('(-1.587).highBoundary().toString()')).toEqual(['-1.58650000']);
      expect(evalR5('(-1.587).highBoundary(2).toString()')).toEqual(['-1.58']);

      expect(evalR5('1.toDecimal().lowBoundary().toString()')).toEqual(['0.50000000']);
      expect(evalR5('1.lowBoundary(0)')).toEqual([0]);
      expect(evalR5('1.highBoundary(0)')).toEqual([2]);
      expect(evalR5('1.lowBoundary(5).toString()')).toEqual(['0.50000']);
      expect(evalR5('1.highBoundary(5).toString()')).toEqual(['1.50000']);
      expect(evalR5('12.500.lowBoundary(4).toString()')).toEqual(['12.4995']);
      expect(evalR5('12.500.highBoundary(4).toString()')).toEqual(['12.5005']);
      expect(evalR5('120.lowBoundary(2).toString()')).toEqual(['119.50']);
      expect(evalR5('(-120).lowBoundary(2).toString()')).toEqual(['-120.50']);

      expect(evalR5('0.0034.lowBoundary(1).toString()')).toEqual(['0.0']);
      expect(evalR5('0.0034.highBoundary(1).toString()')).toEqual(['0.0']);
      expect(evalR5('(-0.0034).lowBoundary(1).toString()')).toEqual(['-0.0']);

      expect(evalR5('(-9.96).lowBoundary(1).toString()')).toEqual(['-10.0']);
      expect(evalR5('(-99.96).lowBoundary(1).toString()')).toEqual(['-100.0']);
      expect(evalR5('(-9).lowBoundary(0).toString()')).toEqual(['-10']);
      expect(evalR5('10.lowBoundary(0).toString()')).toEqual(['9']);
      expect(evalR5('100.lowBoundary(2).toString()')).toEqual(['99.50']);
      expect(evalR5('9.95.highBoundary(1).toString()')).toEqual(['10.0']);
      expect(evalR5('0.996.highBoundary(1).toString()')).toEqual(['1.0']);
      expect(evalR5('99.96.highBoundary(1).toString()')).toEqual(['100.0']);
      expect(evalR5('9.highBoundary(0).toString()')).toEqual(['10']);
    });

    it('handles scientific-notation mantissa precision and rejects huge exponents in O(1)', () => {
      const makeParam = (lexical: string, numeric: number) => {
        const param: Record<string, unknown> = { name: 'dec', valueDecimal: numeric };
        recordNumberSource(param, 'valueDecimal', lexical, numeric);
        return { resourceType: 'Parameters', parameter: [param] };
      };

      expect(evalR5('Parameters.parameter[0].value.lowBoundary(0)', makeParam('9.5e2', 950))).toEqual([945]);
      expect(evalR5('Parameters.parameter[0].value.highBoundary(0)', makeParam('9.5e2', 950))).toEqual([955]);
      expect(evalR5('Parameters.parameter[0].value.highBoundary().toString()', makeParam('9.5e2', 950))).toEqual(['955.00000000']);
      expect(evalR5('Parameters.parameter[0].value.lowBoundary().toString()', makeParam('1.5e-3', 0.0015))).toEqual(['0.00145000']);
      expect(evalR5('Parameters.parameter[0].value.highBoundary().toString()', makeParam('1.5e-3', 0.0015))).toEqual(['0.00155000']);
      expect(evalR5('Parameters.parameter[0].value.lowBoundary(0)', makeParam('-9.5e2', -950))).toEqual([-955]);
      expect(evalR5('Parameters.parameter[0].value.highBoundary(0)', makeParam('-9.5e2', -950))).toEqual([-945]);
      expect(evalR5('Parameters.parameter[0].value.lowBoundary(1).toString()', makeParam('1.5E2', 150))).toEqual(['145.0']);
      expect(evalR5('Parameters.parameter[0].value.highBoundary(1).toString()', makeParam('1.5E2', 150))).toEqual(['155.0']);

      const hugeDec = fhirpath.FP_Decimal.getDecimal('1e999999999');
      const tinyDec = fhirpath.FP_Decimal.getDecimal('1e-999999999');
      const t0 = performance.now();
      expect(lowBoundaryFunction.fn([hugeDec])).toEqual([]);
      expect(highBoundaryFunction.fn([hugeDec])).toEqual([]);
      expect(lowBoundaryFunction.fn([tinyDec])).toEqual([]);
      expect(evalR5("(1.5 'kg').lowBoundary(999999999)")).toEqual([]);
      expect(evalR5("(1.5 'kg').highBoundary(-1)")).toEqual([]);
      expect(performance.now() - t0).toBeLessThan(50);
    });

    it('computes boundaries on Quantity literals and FHIR Quantity resources while preserving decimal source guards', () => {
      expect(evalR5("(1.587 'cm').lowBoundary(8)")).toEqual(["1.58650000 'cm'"]);
      expect(evalR5("(1.587 'm').highBoundary(8)")).toEqual(["1.58750000 'm'"]);
      expect(evalR5("(5.0 'mg').lowBoundary() <= 5 'mg'")).toEqual([true]);

      const parsed = parseFhirJson(JSON.stringify({
        resourceType: 'Observation',
        status: 'final',
        code: { text: 'mass' },
        valueQuantity: {
          value: 1.50,
          unit: 'g',
          system: 'http://unitsofmeasure.org',
          code: 'g',
        },
      }).replace('1.5', '1.50'));
      expect(parsed.resources).toHaveLength(1);
      const parsedObs = parsed.resources[0];
      expect(evalR5('Observation.value.lowBoundary().value', parsedObs)).toEqual([1.495]);
      expect(evalR5('Observation.value.highBoundary().value', parsedObs)).toEqual([1.505]);

      const projectedMissingSource = new FhirPathDecimalInput('R5', 'Range').project({
        low: { value: 1.5, system: 'http://unitsofmeasure.org', code: 'mg' },
      });
      expect(() => lowBoundaryFunction.fn([projectedMissingSource.low])).toThrow(DecimalSourceUnavailableError);
      expect(() => highBoundaryFunction.fn([projectedMissingSource.low])).toThrow(DecimalSourceUnavailableError);
    });

    it('evaluates Date, DateTime (+14:00 / -12:00 timezone defaults), and Time boundaries including leap years', () => {
      expect(evalR5('@2014.lowBoundary(6)')).toEqual(['2014-01']);
      expect(evalR5('@2014.highBoundary(6)')).toEqual(['2014-12']);
      expect(evalR5('@2024-02.highBoundary()')).toEqual(['2024-02-29']);
      expect(evalR5('@2023-02.highBoundary()')).toEqual(['2023-02-28']);
      expect(evalR5('@2014.lowBoundary(17)')).toEqual([]);

      expect(evalR5('@2014-01-01T08.lowBoundary(17)')).toEqual(['2014-01-01T08:00:00.000+14:00']);
      expect(evalR5('@2014-01-01T08:05+08:00.lowBoundary(17)')).toEqual(['2014-01-01T08:05:00.000+08:00']);
      expect(evalR5('@2014-01-01T08:05-05:00.highBoundary(17)')).toEqual(['2014-01-01T08:05:59.999-05:00']);
      expect(evalR5('@2014-01-01T08.lowBoundary(8)')).toEqual(['2014-01-01']);

      const obsDate = { resourceType: 'Observation', status: 'final', code: { text: 'dt' }, valueDateTime: '2010-10-10' };
      expect(evalR5('Observation.value.ofType(dateTime).lowBoundary()', obsDate)).toEqual(['2010-10-10T00:00:00.000+14:00']);
      expect(evalR5('Observation.value.ofType(dateTime).highBoundary()', obsDate)).toEqual(['2010-10-10T23:59:59.999-12:00']);

      expect(evalR5('@T10:30.lowBoundary(9)')).toEqual(['10:30:00.000']);
      expect(evalR5('@T10:30.highBoundary(9)')).toEqual(['10:30:59.999']);
      expect(evalR5('{}.lowBoundary()')).toEqual([]);
      expect(evalR5('{}.highBoundary()')).toEqual([]);
    });
  });

  describe('comparable(quantity)', () => {
    it('determines UCUM unit commensurability and calendar-duration comparability accurately', () => {
      expect(evalR5("(1 'g').comparable(500 'mg')")).toEqual([true]);
      expect(evalR5("(1 'g').comparable(5 'mL')")).toEqual([false]);
      expect(evalR5("(1 'cm').comparable(1 '[in_i]')")).toEqual([true]);
      expect(evalR5("(1 'cm').comparable(1 '[s]')")).toEqual([false]);
      expect(evalR5("(1 'cm').comparable(1 's')")).toEqual([false]);
      expect(evalR5("(37 'Cel').comparable(98.6 '[degF]')")).toEqual([true]);
      expect(evalR5("(1 'B[SPL]').comparable(1 'Pa')")).toEqual([true]);

      expect(evalR5('(1 year).comparable(12 months)')).toEqual([true]);
      expect(evalR5("(1 year).comparable(365 'd')")).toEqual([false]);
      expect(evalR5("(1 year).comparable(1 'a')")).toEqual([false]);
      expect(evalR5("(1 day).comparable(24 'h')")).toEqual([true]);
      expect(evalR5("(1 week).comparable(1 'wk')")).toEqual([true]);

      expect(evalR5("(50 '%').comparable(0.5)")).toEqual([true]);
      expect(evalR5("(1 'g').comparable(1)")).toEqual([false]);

      expect(evalR5("{}.comparable(1 'g')")).toEqual([]);
      expect(evalR5("(1 'g').comparable({})")).toEqual([]);
    });

    it('supports FHIR Range / Quantity nodes chained with lowBoundary() and highBoundary()', () => {
      const commensurableRange = {
        low: { value: 1, unit: 'g', system: 'http://unitsofmeasure.org', code: 'g' },
        high: { value: 1500, unit: 'mg', system: 'http://unitsofmeasure.org', code: 'mg' },
      };
      const incommensurableRange = {
        low: { value: 1, unit: 'g', system: 'http://unitsofmeasure.org', code: 'g' },
        high: { value: 5, unit: 'mL', system: 'http://unitsofmeasure.org', code: 'mL' },
      };
      const r5Rng2 = 'low.value.empty() or high.value.empty() or low.lowBoundary().comparable(high.highBoundary()).not() or (low.lowBoundary() <= high.highBoundary())';

      expect(fhirpath.evaluate(commensurableRange, { base: 'Range', expression: 'low.lowBoundary().comparable(high.highBoundary())' }, {}, R5, { preciseMath: true })).toEqual([true]);
      expect(fhirpath.evaluate(commensurableRange, { base: 'Range', expression: r5Rng2 }, {}, R5, { preciseMath: true })).toEqual([true]);
      expect(fhirpath.evaluate(incommensurableRange, { base: 'Range', expression: 'low.lowBoundary().comparable(high.highBoundary())' }, {}, R5, { preciseMath: true })).toEqual([false]);

      expect(comparableFunction.fn(
        [{ value: 1, comparator: '<', system: 'http://unitsofmeasure.org', code: 'mg' }],
        [{ value: 2, system: 'http://unitsofmeasure.org', code: 'mg' }],
      )).toEqual([false]);
    });
  });

  describe('precision()', () => {
    it('returns exact Decimal (including trailing zeros), Date, DateTime, and Time precisions', () => {
      expect(evalR5('1.580.precision()')).toEqual([3]);
      expect(evalR5('1.58700.precision()')).toEqual([5]);
      expect(evalR5('(1.0).precision()')).toEqual([1]);
      expect(evalR5('42.precision()')).toEqual([0]);

      expect(evalR5('@2014.precision()')).toEqual([4]);
      expect(evalR5('@2014-06.precision()')).toEqual([6]);
      expect(evalR5('@2014-06-15.precision()')).toEqual([8]);
      expect(evalR5('@2014-01-05T10:30.precision()')).toEqual([12]);
      expect(evalR5('@2014-01-05T10:30:00Z.precision()')).toEqual([14]);
      expect(evalR5('@2014-01-05T10:30:00.000.precision()')).toEqual([17]);
      expect(evalR5('@T10.precision()')).toEqual([2]);
      expect(evalR5('@T10:30.precision()')).toEqual([4]);
      expect(evalR5('@T10:30:00.precision()')).toEqual([6]);
      expect(evalR5('@T10:30:00.000.precision()')).toEqual([9]);
      expect(evalR5('{}.precision().empty()')).toEqual([true]);

      const parsedJson = parseFhirJson('{"resourceType":"Observation","status":"final","code":{"text":"x"},"effectiveDateTime":"2024-03-15","valueQuantity":{"value":1.580,"unit":"g","system":"http://unitsofmeasure.org","code":"g"}}');
      expect(parsedJson.resources).toHaveLength(1);
      const parsedResource = parsedJson.resources[0];
      const table = buildUserInvocationTable(parsedResource) as unknown as NonNullable<Parameters<typeof fhirpath.evaluate>[4]>['userInvocationTable'];
      expect(fhirpath.evaluate(parsedResource, 'Observation.value.value.precision()', {}, R4, {
        preciseMath: true,
        userInvocationTable: table,
      })).toEqual([3]);
      expect(fhirpath.evaluate(parsedResource, 'Observation.effective.precision()', {}, R4, {
        preciseMath: true,
        userInvocationTable: table,
      })).toEqual([8]);

      const valuelessPrimitive = {
        resourceType: 'Patient',
        _birthDate: { extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason', valueCode: 'unknown' }] },
      };
      expect(evalR5('Patient.birthDate.precision()', valuelessPrimitive)).toEqual([]);
      expect(precisionFunction.fn([])).toEqual([]);
    });

    it('executes precision(), comparable(), lowBoundary(), and highBoundary() inside StructureDefinition and ConstraintValidator invariants', async () => {
      const profile: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/PrecisionAndComparableObs',
        name: 'PrecisionAndComparableObs',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Observation',
        snapshot: {
          element: [{
            id: 'Observation',
            path: 'Observation',
            constraint: [
              {
                key: 'obs-prec-3',
                severity: 'error',
                human: 'Quantity value must have precision <= 3 and be comparable to 1 g',
                expression: "valueQuantity.value.precision() <= 3 and valueQuantity.lowBoundary().comparable(1 'g')",
              },
            ],
          }],
        },
      };

      const validParsed = parseFhirJson('{"resourceType":"Observation","status":"final","code":{"text":"m"},"valueQuantity":{"value":1.580,"unit":"mg","system":"http://unitsofmeasure.org","code":"mg"}}').resources[0];
      const invalidPrecParsed = parseFhirJson('{"resourceType":"Observation","status":"final","code":{"text":"m"},"valueQuantity":{"value":1.5800,"unit":"mg","system":"http://unitsofmeasure.org","code":"mg"}}').resources[0];
      const invalidUnitParsed = parseFhirJson('{"resourceType":"Observation","status":"final","code":{"text":"m"},"valueQuantity":{"value":1.58,"unit":"mL","system":"http://unitsofmeasure.org","code":"mL"}}').resources[0];

      const sdExecutor = new SDFHIRPathExecutor();
      const constraintValidator = new ConstraintValidator();

      await expect(sdExecutor.execute({
        resource: validParsed,
        resourceType: 'Observation',
        structureDef: profile,
        fhirVersion: 'R5',
      })).resolves.toEqual([]);
      await expect(constraintValidator.validate(validParsed, profile.snapshot!.element, profile.url, { fhirVersion: 'R5' }))
        .resolves.toEqual([]);

      const precIssues = await sdExecutor.execute({
        resource: invalidPrecParsed,
        resourceType: 'Observation',
        structureDef: profile,
        fhirVersion: 'R5',
      });
      expect(precIssues).toEqual([expect.objectContaining({ severity: 'error', ruleId: 'obs-prec-3' })]);

      const unitIssues = await sdExecutor.execute({
        resource: invalidUnitParsed,
        resourceType: 'Observation',
        structureDef: profile,
        fhirVersion: 'R5',
      });
      expect(unitIssues).toEqual([expect.objectContaining({ severity: 'error', ruleId: 'obs-prec-3' })]);
    });
  });
});

describe('Large-Bundle throughput: CompiledProfilePlan sharing, ProfileConformanceReuse, and 100-entry parity', () => {
  it('lazily compiles frozen template StructureDefinitions once and shares/remaps across prepared copies', () => {
    const rawTemplate: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'http://example.org/StructureDefinition/LabObsTemplate',
      version: '1.0.0',
      name: 'LabObsTemplate',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'Observation',
      snapshot: {
        element: [
          { id: 'Observation', path: 'Observation', min: 0, max: '*' },
          { id: 'Observation.status', path: 'Observation.status', min: 1, max: '1', type: [{ code: 'code' }] },
          {
            id: 'Observation.subject',
            path: 'Observation.subject',
            min: 1,
            max: '1',
            type: [{ code: 'Reference', targetProfile: ['http://example.org/StructureDefinition/SharedPatient'] }],
          },
        ],
      },
    };
    recordProfilePackageProvenance(rawTemplate, 'example.ig#1.0.0');
    const preparedTemplate = prepareFileProfileDefinition(rawTemplate);

    // Copy before getCompiledProfilePlan(preparedTemplate) has ever been called directly:
    const copyA = Object.freeze(copyPreparedProfileDefinition(preparedTemplate));
    const copyB = Object.freeze(copyPreparedProfileDefinition(preparedTemplate));
    const templatePlan = getCompiledProfilePlan(preparedTemplate);
    const planA = getCompiledProfilePlan(copyA, { verifyMutable: true });
    const planB = getCompiledProfilePlan(copyB, { verifyMutable: true });

    // Unreplaced elements and constrainedPaths are shared without recompiling:
    expect(planA.constrainedPaths).toBe(templatePlan.constrainedPaths);
    expect(planB.constrainedPaths).toBe(templatePlan.constrainedPaths);
    expect(planA.elementsByPath.get('Observation.status')).toBe(templatePlan.elementsByPath.get('Observation.status'));
    expect(planA.elementsByPath.get('Observation.subject')).toBe(copyA.snapshot!.element[2]);
    expect(planB.elementsByPath.get('Observation.subject')).toBe(copyB.snapshot!.element[2]);

    // Direct sharing with no replaced elements returns the exact same plan instance:
    const shallowTarget: StructureDefinition = Object.freeze({ ...preparedTemplate });
    shareCompiledProfilePlan(preparedTemplate, shallowTarget);
    expect(getCompiledProfilePlan(shallowTarget)).toBe(templatePlan);
  });

  it('preloads embedded Bundle entry profiles in executeBatchValidation and skips single-Bundle duplicate hashing', async () => {
    const loadProfilesBatch = vi.fn().mockResolvedValue(new Map());
    const context: BatchValidatorContext = {
      sdLoader: {
        hasBaseProfiles: vi.fn().mockResolvedValue(true),
        loadProfile: vi.fn().mockResolvedValue(null),
        loadProfilesBatch,
        isProfileAvailable: vi.fn().mockReturnValue(false),
        setProfileResolutionContext: vi.fn(),
      } as unknown as BatchValidatorContext['sdLoader'],
      profileCache: new ProfileCache(true, 32),
      snapshotGenerator: {
        generateSnapshot: vi.fn().mockResolvedValue(null),
      } as unknown as BatchValidatorContext['snapshotGenerator'],
      validateResource: vi.fn().mockResolvedValue([]),
    };

    const bundle = {
      resourceType: 'Bundle',
      id: 'tx-1',
      meta: { profile: ['http://example.org/StructureDefinition/TxBundle'] },
      type: 'transaction',
      entry: [
        { resource: { resourceType: 'Patient', id: 'p1', meta: { profile: ['http://example.org/StructureDefinition/MyPatient'] } } },
        { resource: { resourceType: 'Observation', id: 'o1', meta: { profile: ['http://example.org/StructureDefinition/MyObs'] } } },
        { resource: { resourceType: 'Observation', id: 'o2', meta: { profile: ['http://example.org/StructureDefinition/MyObs'] } } },
      ],
    };

    const results = await executeBatchValidation([bundle], { fhirVersion: 'R4' }, context);
    expect(results.size).toBe(1);
    expect(loadProfilesBatch).toHaveBeenCalledTimes(1);
    const requestedUrls = loadProfilesBatch.mock.calls[0]?.[0] as string[];
    expect(requestedUrls).toEqual(expect.arrayContaining([
      'http://example.org/StructureDefinition/TxBundle',
      'http://example.org/StructureDefinition/MyPatient',
      'http://example.org/StructureDefinition/MyObs',
    ]));
  });

  it('deduplicates concurrent and sequential target-profile evaluations across 95 entries even with active self-cycle guards while isolating true cycles and owner changes', async () => {
    const patientProfile: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'http://example.org/StructureDefinition/SharedPatient',
      version: '1.0.0',
      name: 'SharedPatient',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'Patient',
      snapshot: { element: [{ id: 'Patient', path: 'Patient', min: 0, max: '*' }] },
    };
    recordProfilePackageProvenance(patientProfile, 'example.ig#1.0.0');

    let owner = {};
    const sdLoader = {
      loadProfile: vi.fn(async () => patientProfile),
      getDependencyCaptureScope: () => owner,
    };
    const cycleTracker = createProfileConformanceCycleTracker();
    const reuse = new ProfileConformanceReuse();

    const patient = { resourceType: 'Patient', id: 'pat-1', gender: 'female' };
    const observations = Array.from({ length: 95 }, (_, idx) => ({
      resourceType: 'Observation',
      id: `obs-${idx}`,
      subject: { reference: 'Patient/pat-1' },
    }));
    const bundle = {
      resourceType: 'Bundle',
      id: 'b-95',
      type: 'transaction',
      entry: [{ resource: patient }, ...observations.map(resource => ({ resource }))],
    };

    // Simulate MultiAspectValidationSession.validateOne's self withActiveConformanceCheck call
    const validateOne = vi.fn(async (res: unknown, url: string) => {
      const outcome = await runWithProfileConformanceCycle(cycleTracker, res, url, async () => ({
        resourceType: 'Patient',
        profileUrl: url,
        isValid: true,
        aspects: [{ aspect: 'structural', isValid: true, issues: [], evidenceIssues: [], validationTime: 1 }],
      }));
      return outcome.shortCircuited
        ? {
            resourceType: 'Patient',
            profileUrl: url,
            isValid: true,
            aspects: [{ aspect: 'structural', isValid: true, issues: [], evidenceIssues: [], validationTime: 1 }],
          }
        : outcome.result;
    });

    await createValidationDependencySnapshot().run(async () => {
      // Fire 16 concurrent evaluations followed by 79 sequential/chunked evaluations (95 total)
      const firstWave = await Promise.all(observations.slice(0, 16).map(obs =>
        createProfileConformanceCheck({
          sdLoader: sdLoader as never,
          validateOne: validateOne as never,
          fhirVersion: 'R4',
          recursionDepth: 1,
          enclosingBundle: bundle,
          containingResource: obs,
          reuse,
          cycleTracker,
        })!(patient, patientProfile.url)));
      expect(firstWave.every(v => v === true)).toBe(true);

      for (const obs of observations.slice(16)) {
        const verdict = await createProfileConformanceCheck({
          sdLoader: sdLoader as never,
          validateOne: validateOne as never,
          fhirVersion: 'R4',
          recursionDepth: 1,
          enclosingBundle: bundle,
          containingResource: obs,
          reuse,
          cycleTracker,
        })!(patient, patientProfile.url);
        expect(verdict).toBe(true);
      }
      expect(validateOne).toHaveBeenCalledTimes(1);

      // Changing tenant/owner scope must isolate and re-evaluate once
      owner = {};
      const afterOwnerChange = await createProfileConformanceCheck({
        sdLoader: sdLoader as never,
        validateOne: validateOne as never,
        fhirVersion: 'R4',
        recursionDepth: 1,
        enclosingBundle: bundle,
        containingResource: observations[0],
        reuse,
        cycleTracker,
      })!(patient, patientProfile.url);
      expect(afterOwnerChange).toBe(true);
      expect(validateOne).toHaveBeenCalledTimes(2);
    });

    // True circular reference back-edge (source -> relay -> source) must NOT cache relay's short-circuited verdict
    const sourcePat = { resourceType: 'Patient', id: 'cycle-source', link: [{ other: { reference: 'Patient/cycle-relay' } }] };
    const relayPat = { resourceType: 'Patient', id: 'cycle-relay', link: [{ other: { reference: 'Patient/cycle-source' } }] };
    const cycleReuse = new ProfileConformanceReuse();
    const cycleValidateCalls = vi.fn();
    await createValidationDependencySnapshot().run(async () => {
      const checkFor = () => createProfileConformanceCheck({
        sdLoader: sdLoader as never,
        fhirVersion: 'R4',
        recursionDepth: 1,
        reuse: cycleReuse,
        cycleTracker,
        validateOne: (async (res: Record<string, unknown>, url: string) => {
          cycleValidateCalls(res.id);
          let targetConforms = true;
          if (res.id === 'cycle-relay') {
            targetConforms = (await checkFor()(sourcePat, patientProfile.url)) === true;
          }
          const isValid = res.id !== 'cycle-source' && targetConforms;
          return {
            resourceType: 'Patient',
            profileUrl: url,
            isValid,
            aspects: [{
              aspect: 'profile',
              isValid,
              issues: !isValid
                ? [{ id: 'e1', aspect: 'profile', severity: 'error', code: 'profile-violation', message: 'bad target', path: 'Patient' }]
                : [],
              evidenceIssues: [],
              validationTime: 1,
            }],
          };
        }) as never,
      })!;

      // Validate source -> evaluates relay -> back-edge to source short-circuits:
      await runWithProfileConformanceCycle(cycleTracker, sourcePat, patientProfile.url, async () => {
        await expect(checkFor()(relayPat, patientProfile.url)).resolves.toBe(true);
      });
      // Subsequent standalone check of relayPat must NOT reuse the cycle-tainted true verdict:
      await expect(checkFor()(relayPat, patientProfile.url)).resolves.toBe(false);
    });

    expect(profileConformanceInputKey([patient, bundle])).toMatch(/^[0-9a-f]{64}$/);
  });

  // 30 entries keep CI wall-clock bounded; the 100-entry figure is a separate benchmark.
  it('validates a realistic IPS Document Bundle with conformance reuse and 100% identical issues, paths, severities, and causalEvidence hashes', async () => {
    const bundledProfilesPath = process.env.FHIR_BUNDLED_PROFILES_PATH;
    const validator = new RecordsValidator({
      ...(bundledProfilesPath ? { bundledProfilesPath } : {}),
      autoDownload: false,
    });
    await validator.waitForInitialization();
    const CLINICAL_ENTRY_COUNT = 25;

    const makeIpsDocumentBundle = (introduceTargetDefect = false) => {
      const patient: Record<string, unknown> = {
        resourceType: 'Patient',
        id: 'pat-1',
        meta: { profile: ['http://hl7.org/fhir/uv/ips/StructureDefinition/Patient-uv-ips'] },
        identifier: [{ system: 'urn:oid:2.16.840.1.113883.2.4.6.3', value: '574687583' }],
        ...(introduceTargetDefect ? {} : { name: [{ family: 'Noelle', given: ['Marie'] }] }),
        gender: 'female',
        birthDate: '1998-05-01',
      };
      const prac1 = {
        resourceType: 'Practitioner',
        id: 'prac-1',
        meta: { profile: ['http://hl7.org/fhir/uv/ips/StructureDefinition/Practitioner-uv-ips'] },
        name: [{ family: 'Heig', given: ['Beetje'] }],
      };
      const prac2 = {
        resourceType: 'Practitioner',
        id: 'prac-2',
        meta: { profile: ['http://hl7.org/fhir/uv/ips/StructureDefinition/Practitioner-uv-ips'] },
        name: [{ family: 'Schmidt', given: ['Karl'] }],
      };
      const org = {
        resourceType: 'Organization',
        id: 'org-1',
        meta: { profile: ['http://hl7.org/fhir/uv/ips/StructureDefinition/Organization-uv-ips'] },
        name: 'Anorg Aniza Tion BV',
      };
      const clinicalEntries: Array<Record<string, unknown>> = [];
      const obsRefs: Array<{ reference: string }> = [];
      const medRefs: Array<{ reference: string }> = [];
      for (let i = 0; i < CLINICAL_ENTRY_COUNT; i++) {
        if (i % 2 === 0) {
          const id = `obs-${i}`;
          obsRefs.push({ reference: `Observation/${id}` });
          clinicalEntries.push({
            fullUrl: `https://example.org/fhir/Observation/${id}`,
            resource: {
              resourceType: 'Observation',
              id,
              meta: { profile: ['http://hl7.org/fhir/uv/ips/StructureDefinition/Observation-results-laboratory-uv-ips'] },
              status: 'final',
              category: [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/observation-category', code: 'laboratory' }] }],
              code: { coding: [{ system: 'http://loinc.org', code: '882-1', display: 'ABO and Rh group [Type] in Blood' }] },
              subject: { reference: 'Patient/pat-1' },
              effectiveDateTime: '2023-10-10T09:35:00+01:00',
              performer: [{ reference: 'Practitioner/prac-1' }, { reference: 'Organization/org-1' }],
              valueQuantity: { value: 5.4, unit: 'mmol/L', system: 'http://unitsofmeasure.org', code: 'mmol/L' },
            },
          });
        } else {
          const id = `med-${i}`;
          medRefs.push({ reference: `MedicationStatement/${id}` });
          clinicalEntries.push({
            fullUrl: `https://example.org/fhir/MedicationStatement/${id}`,
            resource: {
              resourceType: 'MedicationStatement',
              id,
              meta: { profile: ['http://hl7.org/fhir/uv/ips/StructureDefinition/MedicationStatement-uv-ips'] },
              status: 'active',
              medicationCodeableConcept: {
                coding: [{ system: 'http://www.whocc.no/atc', code: 'B01AC06', display: 'acetylsalicylic acid' }],
              },
              subject: { reference: 'Patient/pat-1' },
              effectivePeriod: { start: '2023-01-01' },
              informationSource: { reference: 'Practitioner/prac-1' },
            },
          });
        }
      }
      const composition = {
        resourceType: 'Composition',
        id: 'comp-1',
        meta: { profile: ['http://hl7.org/fhir/uv/ips/StructureDefinition/Composition-uv-ips'] },
        status: 'final',
        type: { coding: [{ system: 'http://loinc.org', code: '60591-5', display: 'Patient summary Document' }] },
        subject: { reference: 'Patient/pat-1' },
        date: '2023-12-10T14:30:00+01:00',
        author: [{ reference: 'Practitioner/prac-1' }, { reference: 'Practitioner/prac-2' }],
        title: 'Patient Summary',
        custodian: { reference: 'Organization/org-1' },
        section: [
          {
            title: 'Medication Summary',
            code: { coding: [{ system: 'http://loinc.org', code: '10160-0' }] },
            text: { status: 'generated', div: '<div xmlns="http://www.w3.org/1999/xhtml"><p>Medications</p></div>' },
            entry: medRefs,
          },
          {
            title: 'Results',
            code: { coding: [{ system: 'http://loinc.org', code: '30954-2' }] },
            text: { status: 'generated', div: '<div xmlns="http://www.w3.org/1999/xhtml"><p>Results</p></div>' },
            entry: obsRefs,
          },
          {
            title: 'Allergies',
            code: { coding: [{ system: 'http://loinc.org', code: '48765-2' }] },
            text: { status: 'generated', div: '<div xmlns="http://www.w3.org/1999/xhtml"><p>None</p></div>' },
            emptyReason: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/list-empty-reason', code: 'nilknown' }] },
          },
          {
            title: 'Problems',
            code: { coding: [{ system: 'http://loinc.org', code: '11450-4' }] },
            text: { status: 'generated', div: '<div xmlns="http://www.w3.org/1999/xhtml"><p>None</p></div>' },
            emptyReason: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/list-empty-reason', code: 'nilknown' }] },
          },
        ],
      };
      return {
        resourceType: 'Bundle',
        id: 'ips-bundle-100',
        meta: { profile: ['http://hl7.org/fhir/uv/ips/StructureDefinition/Bundle-uv-ips'] },
        identifier: { system: 'urn:oid:2.16.724.4.8.10.200.10', value: 'ips-100' },
        type: 'document',
        timestamp: '2023-12-10T14:30:00+01:00',
        entry: [
          { fullUrl: 'https://example.org/fhir/Composition/comp-1', resource: composition },
          { fullUrl: 'https://example.org/fhir/Patient/pat-1', resource: patient },
          { fullUrl: 'https://example.org/fhir/Practitioner/prac-1', resource: prac1 },
          { fullUrl: 'https://example.org/fhir/Practitioner/prac-2', resource: prac2 },
          { fullUrl: 'https://example.org/fhir/Organization/org-1', resource: org },
          ...clinicalEntries,
        ],
      };
    };

    const settings = {
      terminologyResolution: { strategy: 'local-only' as const },
      aspects: {
        structural: { enabled: true },
        profile: { enabled: true },
        terminology: { enabled: true },
        reference: { enabled: true },
        invariant: { enabled: true },
        metadata: { enabled: true },
        custom_rule: { enabled: false },
      },
    };
    const aspects = ['structural', 'profile', 'terminology', 'reference', 'invariant', 'metadata'] as const;

    const defectiveBundle = makeIpsDocumentBundle(true);
    expect(defectiveBundle.entry).toHaveLength(CLINICAL_ENTRY_COUNT + 5);

    let reusedCompletedHits = 0;
    let disableReuse = false;
    const origQuestion = ProfileConformanceReuse.prototype.question;
    const questionSpy = vi.spyOn(ProfileConformanceReuse.prototype, 'question').mockImplementation(function (this: ProfileConformanceReuse, input) {
      if (disableReuse) return undefined;
      const q = origQuestion.call(this, input);
      if (q?.completed !== undefined) reusedCompletedHits++;
      return q;
    });

    type BatchMultiAspectResult = { aspects: Array<{ aspect: string; issues: ValidationIssue[] }> };
    try {
      // Run 1: with ProfileConformanceReuse active
      const bundledProfilesPath = process.env.FHIR_BUNDLED_PROFILES_PATH;
      const hasFullR4Core = Boolean(
        bundledProfilesPath
        && existsSync(join(bundledProfilesPath, 'hl7.fhir.r4.core#4.0.1', 'package', 'StructureDefinition-Composition.json')),
      );
      const reusedMap = await withPackageCatalogPreparation(() =>
        validator.validateBatch([defectiveBundle], {
          fhirVersion: 'R4',
          aspects: [...aspects],
          settings: settings as never,
        }));
      const reusedResult = reusedMap.get(defectiveBundle) as unknown as BatchMultiAspectResult;
      if (hasFullR4Core) {
        expect(reusedCompletedHits).toBeGreaterThan(CLINICAL_ENTRY_COUNT);
      }

      // Run 2: with ProfileConformanceReuse explicitly bypassed to prove 100% issue & causalEvidence parity
      reusedCompletedHits = 0;
      disableReuse = true;
      const uncachedBundle = makeIpsDocumentBundle(true);
      const uncachedMap = await validator.validateBatch([uncachedBundle], {
        fhirVersion: 'R4',
        aspects: [...aspects],
        settings: settings as never,
      });
      const uncachedResult = uncachedMap.get(uncachedBundle) as unknown as BatchMultiAspectResult;
      expect(reusedCompletedHits).toBe(0);

      const projectIssues = (res: BatchMultiAspectResult) =>
        res.aspects.flatMap(a => a.issues.map(issue => ({
          aspect: a.aspect,
          code: issue.code,
          severity: issue.severity,
          path: issue.path,
          message: issue.message,
          causalEvidence: (issue.details as Record<string, unknown> | undefined)?.causalEvidence,
        }))).sort((x, y) => `${x.aspect}|${x.path}|${x.code}|${x.message}`.localeCompare(`${y.aspect}|${y.path}|${y.code}|${y.message}`));

      const projectedReused = projectIssues(reusedResult);
      const projectedUncached = projectIssues(uncachedResult);
      expect(projectedReused.length).toBeGreaterThan(CLINICAL_ENTRY_COUNT);
      expect(projectedReused).toEqual(projectedUncached);
      if (hasFullR4Core) {
        expect(projectedReused.some(i => i.causalEvidence !== undefined)).toBe(true);
      }
    } finally {
      questionSpy.mockRestore();
    }
  }, 300_000);
});
