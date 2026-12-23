import type { StructureDefinition } from '../core/structure-definition-types';
import { recordsValidator, resolveFhirReleaseContext, toInternalFhirVersion, type PublicFhirVersion, type RecordsValidatorSingleton } from '../index';
import { ReferenceValidator } from '../reference/reference-validator-refactored';
import { SDFHIRPathExecutor } from '../validators/sd-fhirpath-executor';
import { afterEach, describe, expect, it, vi } from 'vitest';

describe("logger", () => {
  const ENV_KEYS = [
    'RECORDS_FHIR_VALIDATOR_LOG_LEVEL',
    'RECORDS_VALIDATOR_LOG_LEVEL',
  ] as const;

  const originalEnv = Object.fromEntries(
    ENV_KEYS.map((key) => [key, process.env[key]]),
  ) as Record<typeof ENV_KEYS[number], string | undefined>;

  function restoreEnv(): void {
    for (const key of ENV_KEYS) {
      const value = originalEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }

  describe('engine logger default console implementation', () => {
    afterEach(() => {
      restoreEnv();
      vi.restoreAllMocks();
      vi.resetModules();
    });

    it('suppresses lower-level console output by default', async () => {
      for (const key of ENV_KEYS) delete process.env[key];
      vi.resetModules();

      const { logger } = await import('../logger');
      const debug = vi.spyOn(console, 'debug').mockImplementation(() => undefined);
      const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

      logger.debug('debug message');
      logger.info('info message');
      logger.warn('warn message');
      logger.error('error message');

      expect(debug).not.toHaveBeenCalled();
      expect(info).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalledWith('error message');
    });

    it('honors an explicit validator log level for direct package use', async () => {
      process.env.RECORDS_VALIDATOR_LOG_LEVEL = 'debug';
      vi.resetModules();

      const { logger } = await import('../logger');
      const debug = vi.spyOn(console, 'debug').mockImplementation(() => undefined);
      const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

      logger.debug('debug message');
      logger.info('info message');
      logger.warn('warn message');
      logger.error('error message');

      expect(debug).toHaveBeenCalledWith('debug message');
      expect(info).toHaveBeenCalledWith('info message');
      expect(warn).toHaveBeenCalledWith('warn message');
      expect(error).toHaveBeenCalledWith('error message');
    });

    it('lets embedders replace the default logger', async () => {
      for (const key of ENV_KEYS) delete process.env[key];
      vi.resetModules();

      const { logger, setEngineLogger } = await import('../logger');
      const calls: string[] = [];
      setEngineLogger({
        debug: () => calls.push('debug'),
        info: () => calls.push('info'),
        warn: () => calls.push('warn'),
        error: () => calls.push('error'),
      });

      logger.debug('debug message');
      logger.info('info message');
      logger.warn('warn message');
      logger.error('error message');

      expect(calls).toEqual(['debug', 'info', 'warn', 'error']);
    });
  });
});

describe("r4b-public-api", () => {
  describe('R4B public release context', () => {
    it('preserves the R4B package identity and exposes the R4 maintenance adapter', () => {
      expect(toInternalFhirVersion('R4B')).toBe('R4');
      expect(resolveFhirReleaseContext('R4B')).toEqual({
        publicVersion: 'R4B',
        engineVersion: 'R4',
        corePackage: 'hl7.fhir.r4b.core#4.3.0',
        fhirPathModel: 'r4',
        compatibilityMode: 'r4b-maintenance-adapter',
      });
    });

    it('passes R4 / R5 / R6 through unchanged', () => {
      const cases: Array<[PublicFhirVersion, 'R4' | 'R5' | 'R6']> = [
        ['R4', 'R4'],
        ['R5', 'R5'],
        ['R6', 'R6'],
      ];
      for (const [input, expected] of cases) {
        expect(toInternalFhirVersion(input)).toBe(expected);
      }
      expect(resolveFhirReleaseContext('R4').corePackage)
        .toBe('hl7.fhir.r4.core#4.0.1');
      expect(resolveFhirReleaseContext('R5').corePackage)
        .toBe('hl7.fhir.r5.core#5.0.0');
      expect(resolveFhirReleaseContext('R6').corePackage)
        .toBe('hl7.fhir.r6.core#6.0.0-ballot4');
    });

    it('compiles when callers pin the input type to PublicFhirVersion', () => {
      // Pure type-level smoke: the call site below must type-check with
      // 'R4B' as a literal because PublicFhirVersion includes it.
      const v: PublicFhirVersion = 'R4B';
      expect(toInternalFhirVersion(v)).toBe('R4');
    });

    it('exports a typed singleton facade without eager initialization', () => {
      const singleton: RecordsValidatorSingleton = recordsValidator;
      const validateRequest: RecordsValidatorSingleton['validateRequest'] = singleton.validateRequest.bind(singleton);
      const validate: RecordsValidatorSingleton['validate'] = singleton.validate.bind(singleton);
      const validateAll: RecordsValidatorSingleton['validateAll'] = singleton.validateAll.bind(singleton);

      expect(singleton.isCreated()).toBe(false);
      expect(typeof validateRequest).toBe('function');
      expect(typeof validate).toBe('function');
      expect(typeof validateAll).toBe('function');
    });
  });
});

describe("r6-support", () => {
  const sdFHIRPathExecutor = new SDFHIRPathExecutor();

  describe('R6 reference validation', () => {
    it('emits the partial-support warning for an R6 resource', async () => {
      const issues = await new ReferenceValidator().validateInternal(
        { resourceType: 'Observation', id: 'o1', subject: { reference: 'Patient/p1' } },
        'Observation',
        'R6',
      );

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'r6-reference-limited',
        severity: 'info',
        aspect: 'reference',
      }));
    });

    it('does not emit the R6 warning for an R4 resource', async () => {
      const issues = await new ReferenceValidator().validateInternal(
        { resourceType: 'Observation', id: 'o1', subject: { reference: 'Patient/p1' } },
        'Observation',
        'R4',
      );

      expect(issues.some(i => i.code?.startsWith('r6-'))).toBe(false);
    });
  });

  describe('R6 FHIRPath constraint evaluation (via R5 model)', () => {
    const patientProfile: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'http://example.org/StructureDefinition/r6-patient',
      name: 'R6Patient',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'Patient',
      snapshot: {
        element: [
          {
            id: 'Patient',
            path: 'Patient',
            constraint: [{
              key: 'r6-active',
              severity: 'error',
              human: 'Patient must be active',
              expression: 'active = true',
            }],
          },
        ],
      },
    };

    it('flags a constraint violation on an R6 resource without crashing', async () => {
      const issues = await sdFHIRPathExecutor.execute({
        resource: { resourceType: 'Patient', id: 'inactive', active: false },
        resourceType: 'Patient',
        structureDef: patientProfile,
        fhirVersion: 'R6',
      });

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'constraint-violation-r6-active',
      }));
    });

    it('passes a conforming R6 resource', async () => {
      const issues = await sdFHIRPathExecutor.execute({
        resource: { resourceType: 'Patient', id: 'active', active: true },
        resourceType: 'Patient',
        structureDef: patientProfile,
        fhirVersion: 'R6',
      });

      expect(issues.filter(i => i.code === 'constraint-violation-r6-active')).toHaveLength(0);
    });
  });
});
