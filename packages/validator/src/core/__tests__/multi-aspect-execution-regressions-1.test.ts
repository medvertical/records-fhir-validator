import { DEFAULT_ENGINE_VALIDATION_SETTINGS_R4 as DEFAULT_VALIDATION_SETTINGS_R4, type ValidationIssue, type EngineValidationSettings as ValidationSettings } from '@records-fhir/validation-types';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _beforeEach, afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { log } from './logger-helper';
import { createIsolatedConstraintStore, expectIsolatedConstraintProfilesLoaded } from './portable-core-constraint-profiles.js';
import { executeBatchValidation, type BatchValidationOptions, type BatchValidatorContext } from '../batch-validator';
import type { MultiAspectResourceContext } from '../multi-aspect-resource-preparation';
import { MetadataExecutor } from '../executors/metadata-executor.js';
import type { ProfileExecutor, ProfileValidationContext } from '../executors/profile-executor.js';
import { createBundleCanonicalResolver, createBundleReferenceResolver, type MultiAspectDeps } from '../multi-aspect-bundle-entry-validation';
import { createProfileConformanceCheck } from '../multi-aspect-profile-conformance.js';
import { validateReferenceTargetProfileConformance } from '../multi-aspect-target-profile-conformance';
import { createAspectIssueAttribution, MultiAspectSessionPolicy } from '../multi-aspect-validation-session';
import { observeFHIRPathConformanceInputs, observeLiveConformanceInput, profileConformanceInputKey, ProfileConformanceReuse } from '../profile-conformance-reuse.js';
import type { SnapshotGenerator } from '../snapshot-generator';
import type { ElementDefinition, StructureDefinition } from '../structure-definition-types.js';
import { createValidationErrorIssue, createValidationInfoIssue, type AspectResult, type ValidateOneFn } from '../validation-utils.js';
import { RecordsValidator } from '../validator-engine.js';
import { recordNumberSource } from '../../input/fhir-xml-node-converter.js';
import { recordProfilePackageProvenance } from '../../package/canonical-pin-context.js';
import { setProfileSource } from '../../persistence/profile-source.js';
import { createValidationDependencySnapshot, withProfileReferenceInventorySnapshot } from '../../validation-dependency-snapshot.js';
import { applyValidationPackIssuePolicies } from '../../validation-pack/validation-pack-routing';
import type { ProfileConformanceCheck } from '../../validators/fhirpath-as-operator-rewrite.js';
import { ReferenceTargetValidator } from '../../validators/reference-target-validator';
import { ResourceSpecificConstraintsValidator } from '../../validators/resource-specific-constraints-validator.js';

describe("batch-validator", () => {
  // ---------------------------------------------------------------------------
  // Minimal stubs — we're testing orchestration, not profile loading
  // ---------------------------------------------------------------------------

  function makeContext(validateFn?: (resource: unknown, profileUrl: string) => Promise<ValidationIssue[]>): BatchValidatorContext {
    const validate = validateFn ?? (async () => []);
    return {
      sdLoader: {
        hasBaseProfiles: vi.fn().mockResolvedValue(true),
        loadProfile: vi.fn().mockResolvedValue(null),
        loadProfilesBatch: vi.fn().mockResolvedValue(new Map()),
        isProfileAvailable: vi.fn().mockReturnValue(false),
        setProfileResolutionContext: vi.fn(),
      } as unknown as BatchValidatorContext['sdLoader'],
      profileCache: {
        get: vi.fn().mockReturnValue(null),
        set: vi.fn(),
      } as unknown as BatchValidatorContext['profileCache'],
      snapshotGenerator: {
        generateSnapshot: vi.fn().mockResolvedValue(null),
      } as unknown as BatchValidatorContext['snapshotGenerator'],
      validateResource: async (resource, profileUrl, _fhirVersion) =>
        validate(resource, profileUrl),
    };
  }

  function patient(id: string, name = 'Smith'): Record<string, unknown> {
    return {
      resourceType: 'Patient',
      id,
      name: [{ family: name, given: ['Test'] }],
      meta: { profile: ['http://hl7.org/fhir/StructureDefinition/Patient'] },
    };
  }

  function errorIssue(msg: string): ValidationIssue {
    return {
      id: `test-${Math.random()}`,
      aspect: 'structural',
      severity: 'error',
      code: 'test-error',
      message: msg,
      path: '',
      timestamp: new Date(),
    };
  }

  const BASE_OPTIONS: BatchValidationOptions = {
    fhirVersion: 'R4',
    maxConcurrency: 5,
  };

  // ---------------------------------------------------------------------------
  // Tests
  // ---------------------------------------------------------------------------

  describe('executeBatchValidation', () => {
    describe('Step 1 — Deduplication', () => {
      it('validates each unique resource exactly once', async () => {
        const callTracker = vi.fn().mockResolvedValue([]);
        const ctx = makeContext(callTracker);

        // p1 and p2 are structurally identical (same content → same hash)
        const p1 = patient('p1');
        const p2 = { ...p1, id: 'p1' }; // same content
        const p3 = patient('p3'); // different content

        const results = await executeBatchValidation([p1, p2, p3], BASE_OPTIONS, ctx);

        // validateResource called twice (one per unique resource), not three times
        expect(callTracker).toHaveBeenCalledTimes(2);
        // All three resources get a result
        expect(results.size).toBe(3);
      });

      it('fans out issues from the first duplicate to all copies', async () => {
        const issue = errorIssue('duplicate-fanout-test');
        const ctx = makeContext(async () => [issue]);

        const p1 = patient('p-same');
        const p2 = { ...p1 }; // identical content → duplicate

        const results = await executeBatchValidation([p1, p2], BASE_OPTIONS, ctx);

        const r1 = results.get(p1) as ValidationIssue[];
        const r2 = results.get(p2) as ValidationIssue[];
        expect(r1).toHaveLength(1);
        expect(r2).toHaveLength(1);
        expect(r2[0].message).toBe('duplicate-fanout-test');
      });
    });

    describe('Step 2 — Grouping by profile URL', () => {
      it('uses meta.profile when no profileUrl option is given', async () => {
        const capturedProfiles: string[] = [];
        const ctx = makeContext(async (_r, profileUrl) => {
          capturedProfiles.push(profileUrl);
          return [];
        });

        const p = patient('p1');
        await executeBatchValidation([p], BASE_OPTIONS, ctx);

        expect(capturedProfiles).toContain('http://hl7.org/fhir/StructureDefinition/Patient');
      });
    });

    describe('Step 4 — Validation execution', () => {
      it('returns a result entry for every input resource', async () => {
        const resources = [patient('a'), patient('b'), patient('c')];
        const ctx = makeContext(async () => []);

        const results = await executeBatchValidation(resources, BASE_OPTIONS, ctx);

        expect(results.size).toBe(3);
        for (const r of resources) {
          expect(results.has(r)).toBe(true);
        }
      });

      it('preserves validation issues from validateResource', async () => {
        const issue = errorIssue('missing-name');
        const ctx = makeContext(async () => [issue]);

        const p = patient('p1');
        const results = await executeBatchValidation([p], BASE_OPTIONS, ctx);

        const issues = results.get(p) as ValidationIssue[];
        expect(issues).toHaveLength(1);
        expect(issues[0].message).toBe('missing-name');
      });

      it('handles empty resource array', async () => {
        const ctx = makeContext();
        const results = await executeBatchValidation([], BASE_OPTIONS, ctx);
        expect(results.size).toBe(0);
      });

      it('propagates errors thrown by validateResource (batch fails fast)', async () => {
        const ctx = makeContext(async (resource) => {
          const r = resource as { id?: string };
          if (r.id === 'bad') throw new Error('validation-crash');
          return [];
        });

        const good = patient('good');
        const bad = patient('bad');

        // Batch validator does NOT silently swallow errors — it re-throws
        await expect(executeBatchValidation([good, bad], BASE_OPTIONS, ctx))
          .rejects.toThrow('validation-crash');
      });

      it('aborts before validating additional resources when shouldStop is set', async () => {
        let stopped = false;
        const callTracker = vi.fn().mockImplementation(async () => {
          stopped = true;
          return [];
        });
        const ctx = makeContext(callTracker);

        await expect(executeBatchValidation(
          [patient('p1'), patient('p2', 'Jones')],
          { ...BASE_OPTIONS, maxConcurrency: 1, shouldStop: () => stopped },
          ctx,
        )).rejects.toMatchObject({ name: 'BatchValidationAbortedError' });

        expect(callTracker).toHaveBeenCalledTimes(1);
      });
    });

    describe('Step 4 — Bounded worker pool', () => {
      it('processes all resources even when count exceeds maxConcurrency', async () => {
        const resources = Array.from({ length: 25 }, (_, i) => patient(`p${i}`, `Family${i}`));
        const ctx = makeContext(async () => []);

        const results = await executeBatchValidation(resources, { ...BASE_OPTIONS, maxConcurrency: 3 }, ctx);

        expect(results.size).toBe(25);
      });

      it('never exceeds maxConcurrency', async () => {
        let active = 0;
        let peak = 0;
        const resources = Array.from({ length: 12 }, (_, i) => patient(`p${i}`, `Family${i}`));
        const ctx = makeContext(async () => {
          active += 1;
          peak = Math.max(peak, active);
          await Promise.resolve();
          active -= 1;
          return [];
        });

        await executeBatchValidation(resources, { ...BASE_OPTIONS, maxConcurrency: 3 }, ctx);

        expect(peak).toBe(3);
      });

      it('routes every resource through the shared run scheduler', async () => {
        const resources = Array.from({ length: 4 }, (_, i) => patient(`p${i}`, `Family${i}`));
        const ctx = makeContext(async () => []);
        const scheduleValidation = vi.fn(async <T>(task: () => Promise<T>) => task());

        await executeBatchValidation(
          resources,
          { ...BASE_OPTIONS, scheduleValidation },
          ctx,
        );

        expect(scheduleValidation).toHaveBeenCalledTimes(resources.length);
      });

      it('does not serialize independent profile groups', async () => {
        let releaseSecondProfile!: () => void;
        const secondProfileStarted = new Promise<void>(resolve => {
          releaseSecondProfile = resolve;
        });
        const first = patient('first');
        const second = patient('second', 'Jones');
        second.meta = { profile: ['http://example.org/StructureDefinition/second'] };
        const ctx = makeContext(async (resource) => {
          if ((resource as { id?: string }).id === 'first') {
            await secondProfileStarted;
          } else {
            releaseSecondProfile();
          }
          return [];
        });

        const result = await Promise.race([
          executeBatchValidation([first, second], { ...BASE_OPTIONS, maxConcurrency: 2 }, ctx),
          new Promise<never>((_resolve, reject) => {
            setTimeout(() => reject(new Error('profile groups were serialized')), 250);
          }),
        ]);

        expect(result.size).toBe(2);
      });
    });

    describe('Multi-aspect mode (T = object)', () => {
      it('supports a generic T return type from validateResource', async () => {
        type MultiResult = { isValid: boolean; aspects: Array<{ aspect: string; issues: ValidationIssue[] }> };

        const mockMultiResult: MultiResult = {
          isValid: true,
          aspects: [{ aspect: 'structural', issues: [] }],
        };

        const base = makeContext();
        const ctx: BatchValidatorContext<MultiResult> = {
          sdLoader: base.sdLoader,
          profileCache: base.profileCache,
          snapshotGenerator: base.snapshotGenerator,
          validateResource: async () => mockMultiResult,
        };

        const p = patient('p1');
        const results = await executeBatchValidation<MultiResult>([p], BASE_OPTIONS, ctx);

        const result = results.get(p) as MultiResult;
        expect(result.isValid).toBe(true);
        expect(result.aspects).toHaveLength(1);
      });
    });
  });

  describe('batch worker lifecycle', () => {
    it('drains started workers after failure and emits no late completion callback', async () => {
      let finish!: () => void;
      const gate = new Promise<void>(resolve => { finish = resolve; });
      const validate = vi.fn(async (resource: unknown) => {
        if ((resource as { id: string }).id === 'slow') await gate;
        else throw new Error('synthetic executor failed');
        return [];
      });
      const callback = vi.fn();
      let settled = false;
      const pending = executeBatchValidation(
        [patient('bad', 'bad'), patient('slow', 'slow'), patient('never', 'never')],
        { ...BASE_OPTIONS, maxConcurrency: 2, onResourceValidated: callback },
        makeContext(validate),
      ).finally(() => { settled = true; });
      const rejection = expect(pending).rejects.toThrow('synthetic executor failed');
      await vi.waitFor(() => expect(validate).toHaveBeenCalledTimes(2));
      expect(settled).toBe(false);
      finish();
      await rejection;
      expect(validate).toHaveBeenCalledTimes(2);
      expect(callback).not.toHaveBeenCalled();
    });

    it('overlaps async onResourceValidated callbacks with validation and flushes remaining tail items before resolving', async () => {
      const resources = Array.from({ length: 11 }, (_, i) => patient(`p${i}`, `Family${i}`));
      const releaseCallbacks = Promise.withResolvers<void>();
      const callbackGateEntered = Promise.withResolvers<void>();
      const validatedIds: string[] = [];
      const callbackIds: string[] = [];

      const ctx = makeContext(async (resource) => {
        const id = (resource as { id: string }).id;
        validatedIds.push(id);
        return [];
      });

      const pending = executeBatchValidation(
        resources,
        {
          ...BASE_OPTIONS,
          maxConcurrency: 4,
          onResourceValidated: async (resource) => {
            callbackIds.push(String(resource.id));
            if (callbackIds.length === 1) callbackGateEntered.resolve();
            await releaseCallbacks.promise;
          },
        },
        ctx,
      );

      // Wait for the first flushed batch (at 8 resources) to enter the callback gate
      await callbackGateEntered.promise;
      // Validation workers must still finish all 11 resources without blocking on callback completion
      await vi.waitFor(() => expect(validatedIds).toHaveLength(11));

      releaseCallbacks.resolve();
      const results = await pending;
      expect(results.size).toBe(11);
      expect(callbackIds).toHaveLength(11);
      expect(new Set(callbackIds)).toEqual(new Set(resources.map(r => String(r.id))));
    });

    it('propagates errors thrown inside coalesced onResourceValidated callbacks', async () => {
      const resources = Array.from({ length: 10 }, (_, i) => patient(`err${i}`, `ErrFamily${i}`));
      const ctx = makeContext(async () => []);

      await expect(
        executeBatchValidation(
          resources,
          {
            ...BASE_OPTIONS,
            maxConcurrency: 2,
            onResourceValidated: async (resource) => {
              if (resource.id === 'err8') throw new Error('progress consumer failed');
            },
          },
          ctx,
        ),
      ).rejects.toThrow('progress consumer failed');
    });
  });
});

describe("executor-performance", () => {
  // ============================================================================
  // Test Resources - Generate test data
  // ============================================================================

  /**
   * Generate a valid Patient resource
   */
  function createValidPatient(id: string): any {
    return {
      resourceType: 'Patient',
      id: `patient-${id}`,
      meta: {
        profile: ['http://hl7.org/fhir/StructureDefinition/Patient'],
        lastUpdated: '2024-01-01T00:00:00Z'
      },
      name: [{
        family: `Family${id}`,
        given: [`Given${id}`]
      }],
      gender: 'male',
      birthDate: '1990-01-01',
      active: true
    };
  }

  /**
   * Generate a valid Observation resource
   */
  function createValidObservation(id: string, patientId: string): any {
    return {
      resourceType: 'Observation',
      id: `observation-${id}`,
      status: 'final',
      code: {
        coding: [{
          system: 'http://loinc.org',
          code: '33747-0',
          display: 'Temperature'
        }]
      },
      subject: {
        reference: `Patient/${patientId}`
      },
      valueQuantity: {
        value: 98.6,
        unit: '°F',
        system: 'http://unitsofmeasure.org',
        code: '[degF]'
      }
    };
  }

  /**
   * Generate multiple test resources
   */
  function generateTestResources(count: number, resourceType: 'Patient' | 'Observation' = 'Patient'): any[] {
    const resources: any[] = [];
    
    for (let i = 0; i < count; i++) {
      const id = `test-${i}`;
      if (resourceType === 'Patient') {
        resources.push(createValidPatient(id));
      } else {
        resources.push(createValidObservation(id, `patient-${i}`));
      }
    }
    
    return resources;
  }

  // ============================================================================
  // Performance Metrics
  // ============================================================================

  interface PerformanceMetrics {
    totalTime: number;
    averageTimePerResource: number;
    minTime: number;
    maxTime: number;
    throughput: number; // resources per second
    memoryUsage?: number; // MB (if available)
  }

  /**
   * Measure validation performance
   */
  async function measurePerformance(
    validator: RecordsValidator,
    resources: any[],
    profileUrl: string,
    fhirVersion: 'R4' | 'R5' | 'R6' = 'R4'
  ): Promise<PerformanceMetrics> {
    const startTime = Date.now();
    const times: number[] = [];
    
    // Measure individual resource validation times
    for (const resource of resources) {
      const resourceStart = Date.now();
      await validator.validate(resource, profileUrl, fhirVersion);
      const resourceTime = Date.now() - resourceStart;
      times.push(resourceTime);
    }
    
    const totalTime = Date.now() - startTime;
    const averageTime = totalTime / resources.length;
    const minTime = Math.min(...times);
    const maxTime = Math.max(...times);
    const throughput = (resources.length / totalTime) * 1000; // resources per second
    
    return {
      totalTime,
      averageTimePerResource: averageTime,
      minTime,
      maxTime,
      throughput
    };
  }

  /**
   * Measure batch validation performance
   */
  async function measureBatchPerformance(
    validator: RecordsValidator,
    resources: any[],
    profileUrl: string,
    fhirVersion: 'R4' | 'R5' | 'R6' = 'R4',
    maxConcurrency: number = 10
  ): Promise<PerformanceMetrics> {
    const startTime = Date.now();
    
    await validator.validateBatch(resources, {
      fhirVersion,
      profileUrl,
      maxConcurrency
    });
    
    const totalTime = Date.now() - startTime;
    const averageTime = totalTime / resources.length;
    const throughput = (resources.length / totalTime) * 1000; // resources per second
    
    return {
      totalTime,
      averageTimePerResource: averageTime,
      minTime: averageTime, // Batch doesn't track individual times
      maxTime: averageTime,
      throughput
    };
  }

  // ============================================================================
  // Performance Baselines
  // ============================================================================

  /**
   * Performance baselines (expected minimum performance)
   * These are conservative estimates - actual performance may be better
   */
  const PERFORMANCE_BASELINES = {
    singleResource: {
      maxMedianTime: 500, // Warmed median isolates executor cost from one-off graph loading
      maxAverageTime: 500, // 500ms per resource (conservative)
      minThroughput: 2 // 2 resources per second minimum
    },
    batchValidation: {
      maxAverageTime: 500, // 500ms per resource in batch (matches single-resource baseline; CI hosts vary)
      minThroughput: 2 // 2 resources per second minimum
    },
    batchSize10: {
      maxTotalTime: 2000, // 2 seconds for 10 resources
      minThroughput: 5
    },
    batchSize50: {
      maxTotalTime: 10000, // 10 seconds for 50 resources
      minThroughput: 5
    }
  };

  // ============================================================================
  // Test Suite
  // ============================================================================

  describe('Executor Performance Tests', () => {
    let validator: RecordsValidator;
    const baseProfileUrl = 'http://hl7.org/fhir/StructureDefinition';

    beforeAll(async () => {
      validator = new RecordsValidator({
        enableCaching: true,
        strictMode: false,
        timeout: 30000,
        autoDownload: false // Disable auto-download for faster tests
      });
      
      // Wait for validator initialization
      await validator.waitForInitialization();
      
      if (!validator.isAvailable()) {
        log.warn('Validator not available - performance tests may be limited');
      }

      // Load the shared Patient profile graph before timing executor work. The cold path
      // depends heavily on host filesystem contention and has its own bounded setup phase.
      await validator.validate(
        createValidPatient('executor-performance-warmup'),
        `${baseProfileUrl}/Patient`,
        'R4'
      );
    }, 120000); // 120 second timeout for initialization

    afterAll(() => {
      // Release heavy sub-validators to prevent OOM pressure on sibling workers
      validator = null as unknown as RecordsValidator;
    });

    describe('Single Resource Validation Performance', () => {
      it('should validate a warmed Patient resource within acceptable time', async () => {
        const profileUrl = `${baseProfileUrl}/Patient`;
        const durations: number[] = [];

        for (let sample = 0; sample < 7; sample++) {
          const startTime = performance.now();
          await validator.validate(createValidPatient(`perf-test-${sample}`), profileUrl, 'R4');
          durations.push(performance.now() - startTime);
        }

        const sortedDurations = [...durations].sort((left, right) => left - right);
        const medianDuration = sortedDurations[Math.floor(sortedDurations.length / 2)];

        // A median rejects scheduler pauses while still catching sustained executor regressions.
        expect(medianDuration).toBeLessThan(PERFORMANCE_BASELINES.singleResource.maxMedianTime);

        log.info(`Single Patient validation median: ${medianDuration.toFixed(2)}ms`);
      });

      it('should validate multiple single resources with consistent performance', async () => {
        const resources = generateTestResources(5, 'Patient');
        const profileUrl = `${baseProfileUrl}/Patient`;
        
        const metrics = await measurePerformance(validator, resources, profileUrl, 'R4');
        
        // Average time should be reasonable
        expect(metrics.averageTimePerResource).toBeLessThan(PERFORMANCE_BASELINES.singleResource.maxAverageTime);
        
        // Throughput should meet minimum
        expect(metrics.throughput).toBeGreaterThan(PERFORMANCE_BASELINES.singleResource.minThroughput);
        
        log.info(`Single resource performance (${resources.length} resources):`);
        log.info(`  Average: ${metrics.averageTimePerResource.toFixed(2)}ms/resource`);
        log.info(`  Total: ${metrics.totalTime}ms`);
        log.info(`  Throughput: ${metrics.throughput.toFixed(2)} resources/sec`);
        log.info(`  Min: ${metrics.minTime}ms, Max: ${metrics.maxTime}ms`);
      });
    });

    describe('Batch Validation Performance', () => {
      it('should validate small batch (10 resources) efficiently', async () => {
        const resources = generateTestResources(10, 'Patient');
        const profileUrl = `${baseProfileUrl}/Patient`;
        
        const metrics = await measureBatchPerformance(validator, resources, profileUrl, 'R4', 10);
        
        // Batch validation should be faster than individual
        expect(metrics.totalTime).toBeLessThan(PERFORMANCE_BASELINES.batchSize10.maxTotalTime);
        expect(metrics.throughput).toBeGreaterThan(PERFORMANCE_BASELINES.batchSize10.minThroughput);
        
        log.info(`Batch validation (10 resources):`);
        log.info(`  Total: ${metrics.totalTime}ms`);
        log.info(`  Average: ${metrics.averageTimePerResource.toFixed(2)}ms/resource`);
        log.info(`  Throughput: ${metrics.throughput.toFixed(2)} resources/sec`);
      });

      it('should validate medium batch (50 resources) efficiently', async () => {
        const resources = generateTestResources(50, 'Patient');
        const profileUrl = `${baseProfileUrl}/Patient`;
        
        const metrics = await measureBatchPerformance(validator, resources, profileUrl, 'R4', 10);
        
        // Should handle 50 resources efficiently
        expect(metrics.totalTime).toBeLessThan(PERFORMANCE_BASELINES.batchSize50.maxTotalTime);
        expect(metrics.throughput).toBeGreaterThan(PERFORMANCE_BASELINES.batchSize50.minThroughput);
        
        log.info(`Batch validation (50 resources):`);
        log.info(`  Total: ${metrics.totalTime}ms`);
        log.info(`  Average: ${metrics.averageTimePerResource.toFixed(2)}ms/resource`);
        log.info(`  Throughput: ${metrics.throughput.toFixed(2)} resources/sec`);
      });

      it('should scale batch validation with concurrency', async () => {
        const resources = generateTestResources(20, 'Patient');
        const profileUrl = `${baseProfileUrl}/Patient`;
        
        // Test with different concurrency levels
        const concurrencyLevels = [1, 5, 10];
        const results: Array<{ concurrency: number; metrics: PerformanceMetrics }> = [];
        
        for (const concurrency of concurrencyLevels) {
          const metrics = await measureBatchPerformance(
            validator,
            resources,
            profileUrl,
            'R4',
            concurrency
          );
          results.push({ concurrency, metrics });
        }
        
        // Higher concurrency should generally improve throughput
        // (though there are diminishing returns)
        log.info('Batch validation concurrency comparison:');
        results.forEach(({ concurrency, metrics }) => {
          log.info(`  Concurrency ${concurrency}: ${metrics.throughput.toFixed(2)} resources/sec`);
        });
        
        // At minimum, should meet baseline
        const maxConcurrencyResult = results[results.length - 1];
        expect(maxConcurrencyResult.metrics.throughput).toBeGreaterThan(
          PERFORMANCE_BASELINES.batchValidation.minThroughput
        );
      });
    });

    describe('Different Resource Types Performance', () => {
      it('should validate Patient resources efficiently', async () => {
        const resources = generateTestResources(10, 'Patient');
        const profileUrl = `${baseProfileUrl}/Patient`;
        
        const metrics = await measureBatchPerformance(validator, resources, profileUrl, 'R4', 10);
        
        expect(metrics.averageTimePerResource).toBeLessThan(
          PERFORMANCE_BASELINES.batchValidation.maxAverageTime
        );
        
        log.info(`Patient validation: ${metrics.throughput.toFixed(2)} resources/sec`);
      });

      it('should validate Observation resources efficiently', async () => {
        const resources = generateTestResources(10, 'Observation');
        const profileUrl = `${baseProfileUrl}/Observation`;
        
        const metrics = await measureBatchPerformance(validator, resources, profileUrl, 'R4', 10);
        
        expect(metrics.averageTimePerResource).toBeLessThan(
          PERFORMANCE_BASELINES.batchValidation.maxAverageTime
        );
        
        log.info(`Observation validation: ${metrics.throughput.toFixed(2)} resources/sec`);
      });
    });

    describe('Memory and Resource Usage', () => {
      it('should not leak memory during repeated validations', async () => {
        const resource = createValidPatient('memory-test');
        const profileUrl = `${baseProfileUrl}/Patient`;
        
        // Warmup: discard first 5 runs (JIT cold-start noise)
        for (let i = 0; i < 5; i++) {
          await validator.validate(resource, profileUrl, 'R4');
        }

        // Measure 20 warmed-up iterations
        const iterations = 20;
        const times: number[] = [];

        for (let i = 0; i < iterations; i++) {
          const start = Date.now();
          await validator.validate(resource, profileUrl, 'R4');
          times.push(Date.now() - start);
        }

        // Detect memory leaks via monotonic growth: last 5 should not be >5x slower than first 5
        const firstFive = times.slice(0, 5);
        const lastFive = times.slice(-5);
        const firstAvg = firstFive.reduce((a, b) => a + b, 0) / firstFive.length;
        const lastAvg = lastFive.reduce((a, b) => a + b, 0) / lastFive.length;

        // 5x headroom catches real memory leaks (10x+ degradation) without CI timing noise
        expect(lastAvg).toBeLessThan(firstAvg * 5);

        log.info(`Memory test (${iterations} warmed iterations):`);
        log.info(`  First-5 average: ${firstAvg.toFixed(2)}ms`);
        log.info(`  Last-5 average:  ${lastAvg.toFixed(2)}ms`);
      });
    });

    describe('Structural Validation Performance', () => {
      it('should validate structure efficiently', async () => {
        const resources = generateTestResources(10, 'Patient');
        
        const startTime = Date.now();
        for (const resource of resources) {
          await validator.validateStructure(resource, 'R4');
        }
        const totalTime = Date.now() - startTime;
        
        const averageTime = totalTime / resources.length;
        const throughput = (resources.length / totalTime) * 1000;
        
        expect(averageTime).toBeLessThan(PERFORMANCE_BASELINES.singleResource.maxAverageTime);
        expect(throughput).toBeGreaterThan(PERFORMANCE_BASELINES.singleResource.minThroughput);
        
        log.info(`Structural validation: ${throughput.toFixed(2)} resources/sec`);
      });
    });

    describe('Metadata Validation Performance', () => {
      it('should validate metadata efficiently', async () => {
        const resources = generateTestResources(10, 'Patient');
        
        const startTime = Date.now();
        for (const resource of resources) {
          await validator.validateMetadata(resource);
        }
        const totalTime = Date.now() - startTime;
        
        const averageTime = totalTime / resources.length;
        const throughput = (resources.length / totalTime) * 1000;
        
        // Metadata validation should be very fast
        expect(averageTime).toBeLessThan(100); // Should be < 100ms per resource
        
        log.info(`Metadata validation: ${throughput.toFixed(2)} resources/sec`);
      });
    });

    describe('Performance Regression Detection', () => {
      it('should maintain performance characteristics after executor refactoring', async () => {
        // This test ensures the executor refactoring didn't introduce performance regressions
        const resources = generateTestResources(20, 'Patient');
        const profileUrl = `${baseProfileUrl}/Patient`;
        
        // Measure current performance
        const metrics = await measureBatchPerformance(validator, resources, profileUrl, 'R4', 10);
        
        // Log performance metrics for comparison
        log.info('Performance baseline (post-executor refactoring):');
        log.info(`  Resources: ${resources.length}`);
        log.info(`  Total time: ${metrics.totalTime}ms`);
        log.info(`  Average per resource: ${metrics.averageTimePerResource.toFixed(2)}ms`);
        log.info(`  Throughput: ${metrics.throughput.toFixed(2)} resources/sec`);
        
        // Ensure performance meets baseline expectations
        expect(metrics.averageTimePerResource).toBeLessThan(
          PERFORMANCE_BASELINES.batchValidation.maxAverageTime
        );
        expect(metrics.throughput).toBeGreaterThan(
          PERFORMANCE_BASELINES.batchValidation.minThroughput
        );
        
        // Performance should be reasonable (not extremely slow)
        // If this fails, it indicates a performance regression
        expect(metrics.totalTime).toBeLessThan(10000); // 10 seconds for 20 resources max
      });
    });
  });
});

describe("multi-aspect-bundle-reference-resolver", () => {
  describe('multi-aspect bundle reference resolver', () => {
    it('resolves a bare hash to the containing resource', () => {
      const containingResource = {
        resourceType: 'Organization',
        id: 'owner',
        contained: [{ resourceType: 'OrganizationAffiliation', id: 'affiliation' }],
      };
      const resolver = createBundleReferenceResolver(undefined, containingResource);

      expect(resolver?.('#')).toBe(containingResource);
    });

    // Da Vinci RA submits a MeasureReport whose subject is the Patient beside it.
    it('resolves between the resources a Parameters groups', () => {
      const patient = { resourceType: 'Patient', id: 'ra-patient01' };
      const parameters = {
        resourceType: 'Parameters',
        parameter: [
          { name: 'MeasureReport', resource: { resourceType: 'MeasureReport', id: 'm1', subject: { reference: 'Patient/ra-patient01' } } },
          { name: 'resource', part: [{ name: 'item', resource: patient }] },
        ],
      };
      const resolver = createBundleReferenceResolver(undefined, parameters);

      expect(resolver?.('Patient/ra-patient01')).toBe(patient);
      expect(resolver?.('Patient/elsewhere')).toBeNull();
    });

    it('resolves exact fullUrl references before relative fallbacks', () => {
      const exactTarget = {
        resourceType: 'Patient',
        id: 'exact',
      };
      const relativeTarget = {
        resourceType: 'Patient',
        id: 'p1',
      };
      const bundle = {
        resourceType: 'Bundle',
        entry: [
          {
            fullUrl: 'https://server.example/fhir/Patient/p1',
            resource: exactTarget,
          },
          {
            fullUrl: 'https://other.example/fhir/Patient/p1',
            resource: relativeTarget,
          },
        ],
      };

      const resolver = createBundleReferenceResolver(bundle, bundle);

      expect(resolver?.('https://server.example/fhir/Patient/p1')).toBe(exactTarget);
    });

    it('resolves absolute server URLs to bundled resources by ResourceType/id', () => {
      const target = {
        resourceType: 'Condition',
        id: 'mii-exa-onko-colorectal-cancer-diagnosis',
        meta: {
          profile: [
            'https://www.medizininformatik-initiative.de/fhir/ext/modul-onko/StructureDefinition/mii-pr-onko-diagnose-primaertumor|2026.0.3',
          ],
        },
      };
      const bundle = {
        resourceType: 'Bundle',
        entry: [
          {
            fullUrl: 'https://www.medizininformatik-initiative.de/fhir/ext/modul-onko/Condition/mii-exa-onko-colorectal-cancer-diagnosis',
            resource: target,
          },
        ],
      };

      const resolver = createBundleReferenceResolver(bundle, bundle);

      expect(
        resolver?.('https://server.fire.ly/Condition/mii-exa-onko-colorectal-cancer-diagnosis'),
      ).toBe(target);
    });

    it('normalizes versioned absolute references to the bundled ResourceType/id key', () => {
      const target = {
        resourceType: 'Procedure',
        id: 'operation-1',
      };
      const bundle = {
        resourceType: 'Bundle',
        entry: [
          {
            fullUrl: 'https://example.org/fhir/Procedure/operation-1',
            resource: target,
          },
        ],
      };

      const resolver = createBundleReferenceResolver(bundle, bundle);

      expect(resolver?.('https://server.fire.ly/fhir/Procedure/operation-1/_history/3')).toBe(target);
    });

    it('keeps contained references scoped to the root resource', () => {
      const containedTarget = {
        resourceType: 'Observation',
        id: 'contained-1',
      };
      const bundleTarget = {
        resourceType: 'Observation',
        id: 'contained-1',
      };
      const rootResource = {
        resourceType: 'Patient',
        id: 'p1',
        contained: [containedTarget],
      };
      const bundle = {
        resourceType: 'Bundle',
        entry: [
          {
            fullUrl: 'https://example.org/fhir/Observation/contained-1',
            resource: bundleTarget,
          },
        ],
      };

      const resolver = createBundleReferenceResolver(bundle, rootResource);

      expect(resolver?.('#contained-1')).toBe(containedTarget);
    });

    it('skips malformed bundle and contained entries without aborting resolution', () => {
      const containedTarget = { resourceType: 'Observation', id: 'contained-1' };
      const bundleTarget = { resourceType: 'Patient', id: 'p1' };
      const rootResource = {
        resourceType: 'Patient',
        contained: [null, [], { id: 42 }, containedTarget],
      };
      const bundle = {
        resourceType: 'Bundle',
        entry: [
          null,
          [],
          { resource: null },
          { fullUrl: 'urn:uuid:invalid', resource: [] },
          { fullUrl: 'urn:uuid:p1', resource: bundleTarget },
        ],
      };

      const resolver = createBundleReferenceResolver(bundle, rootResource);

      expect(resolver?.('#contained-1')).toBe(containedTarget);
      expect(resolver?.('urn:uuid:p1')).toBe(bundleTarget);
      expect(resolver?.('urn:uuid:invalid')).toBeNull();
    });

    it('does not reuse an index across independent resolver sessions', () => {
      const bundle: Record<string, unknown> = { resourceType: 'Bundle', entry: [] };
      expect(createBundleReferenceResolver(bundle, bundle)).toBeNull();

      const patient = { resourceType: 'Patient', id: 'later' };
      bundle.entry = [{ fullUrl: 'urn:uuid:later', resource: patient }];

      expect(createBundleReferenceResolver(bundle, bundle)?.('urn:uuid:later')).toBe(patient);
    });
  });

  describe('multi-aspect bundle canonical resolver', () => {
    const questionnaireUrn = 'urn:uuid:bc52dbf4-fd67-52e3-ba75-731a76805872';
    const urnQuestionnaire = { resourceType: 'Questionnaire', status: 'active' };
    const urlQuestionnaire = {
      resourceType: 'Questionnaire',
      id: 'phq-9',
      url: 'https://example.org/Questionnaire/phq-9',
      version: '2.0.0',
      status: 'active',
    };
    const bundle = {
      resourceType: 'Bundle',
      type: 'transaction',
      entry: [
        { fullUrl: questionnaireUrn, resource: urnQuestionnaire },
        { fullUrl: 'urn:uuid:phq-9', resource: urlQuestionnaire },
        { fullUrl: 'urn:uuid:patient', resource: { resourceType: 'Patient', id: 'p1' } },
      ],
    };

    it('resolves a urn:uuid canonical against the entry fullUrl without a Questionnaire.url', () => {
      expect(createBundleCanonicalResolver(bundle)?.(questionnaireUrn, 'Questionnaire')).toBe(urnQuestionnaire);
    });

    it('resolves a literal canonical against the entry resource url and honours a pinned version', () => {
      const resolve = createBundleCanonicalResolver(bundle);

      expect(resolve?.(urlQuestionnaire.url, 'Questionnaire')).toBe(urlQuestionnaire);
      expect(resolve?.(`${urlQuestionnaire.url}|2.0.0`, 'Questionnaire')).toBe(urlQuestionnaire);
      expect(resolve?.(`${urlQuestionnaire.url}|1.0.0`, 'Questionnaire')).toBeNull();
    });

    it('resolves a relative Questionnaire/id canonical to the bundled resource', () => {
      expect(createBundleCanonicalResolver(bundle)?.('Questionnaire/phq-9', 'Questionnaire')).toBe(urlQuestionnaire);
    });

    it('refuses an entry of another resource type', () => {
      expect(createBundleCanonicalResolver(bundle)?.('urn:uuid:patient', 'Questionnaire')).toBeNull();
    });

    it('yields no resolver without a bundle or without entries', () => {
      expect(createBundleCanonicalResolver(undefined)).toBeNull();
      expect(createBundleCanonicalResolver({ resourceType: 'Bundle', entry: [] })).toBeNull();
    });
  });
});

describe("multi-aspect-profile-conformance", () => {
  // CH EPR asks every Organization to conform to IHE mCSD's Organization.
  const MCSD_ORGANIZATION = 'https://profiles.ihe.net/ITI/mCSD/StructureDefinition/IHE.mCSD.Organization';
  const sdLoader = {
    loadProfile: vi.fn(async (url: string) => (url === MCSD_ORGANIZATION ? { url, type: 'Organization' } : null)),
  } as unknown as MultiAspectDeps['sdLoader'];
  const issue = (severity: ValidationIssue['severity']) => ({ severity, code: 'x', message: 'x' }) as ValidationIssue;
  const validateOneReporting = (...issues: ValidationIssue[]) =>
    vi.fn<ValidateOneFn>(async () => ({ isValid: true, aspects: [{ aspect: 'profile', issues, validationTime: 0, isValid: true }] }));
  const scope = (validateOne: ValidateOneFn, recursionDepth = 0) =>
    ({ sdLoader, validateOne, fhirVersion: 'R4' as const, recursionDepth });

  describe('conformsTo() by validation against the profile', () => {
    it('holds a resource the profile raises no error for to conform', async () => {
      const validateOne = validateOneReporting(issue('warning'));
      const check = createProfileConformanceCheck(scope(validateOne))!;

      await expect(check({ resourceType: 'Organization' }, MCSD_ORGANIZATION)).resolves.toBe(true);
      expect(validateOne).toHaveBeenCalledWith(
        { resourceType: 'Organization' }, MCSD_ORGANIZATION, 'R4', 1, undefined, false, undefined, true,
      );
    });

    it('holds a resource with an error not to conform, and rechecks it in the same session', async () => {
      const validateOne = validateOneReporting(issue('error'));
      const check = createProfileConformanceCheck(scope(validateOne))!;
      const organization = { resourceType: 'Organization' };

      await expect(check(organization, MCSD_ORGANIZATION)).resolves.toBe(false);
      await expect(createProfileConformanceCheck(scope(validateOne))!(organization, MCSD_ORGANIZATION)).resolves.toBe(false);
      expect(validateOne).toHaveBeenCalledTimes(2);
    });

    it('distinguishes an inapplicable profile from one it cannot read', async () => {
      const validateOne = validateOneReporting();
      const check = createProfileConformanceCheck(scope(validateOne))!;

      await expect(check({ resourceType: 'Practitioner' }, MCSD_ORGANIZATION)).resolves.toBe('not-applicable');
      await expect(check({ resourceType: 'Organization' }, 'http://example.org/unknown')).resolves.toBeUndefined();
      expect(validateOne).not.toHaveBeenCalled();
    });

    // A Bundle entry is validated one level down; its target's target is reached still.
    it('stops where profiles that require each other would recurse', async () => {
      const validateOne = validateOneReporting();
      expect(createProfileConformanceCheck(scope(validateOne, 4))).toBeDefined();
      const check = createProfileConformanceCheck(scope(validateOne, 5))!;
      await expect(check({ resourceType: 'Organization' }, MCSD_ORGANIZATION)).resolves.toBeUndefined();
      expect(validateOne).not.toHaveBeenCalled();
    });

    it.each([5, 6])('reports a requested profile as unknown at depth %s without recursive work', async recursionDepth => {
      const onIncomplete = vi.fn();
      const loadProfile = vi.fn();
      const referencedProfileUrl = vi.fn();
      const validateOne = validateOneReporting(issue('error'));
      const check = createProfileConformanceCheck({
        ...scope(validateOne, recursionDepth), onIncomplete,
        sdLoader: { loadProfile, referencedProfileUrl } as unknown as MultiAspectDeps['sdLoader'],
        referencingProfile: { url: 'http://example.test/StructureDefinition/declaring' } as StructureDefinition,
      })!;
      expect(onIncomplete).not.toHaveBeenCalled();
      const resource = { resourceType: 'Organization' };
      for (const profile of [MCSD_ORGANIZATION, MCSD_ORGANIZATION, MCSD_ORGANIZATION + '|2']) {
        await expect(check(resource, profile)).resolves.toBeUndefined();
        expect(onIncomplete).toHaveBeenLastCalledWith(expect.objectContaining({
          severity: 'info', code: 'profile-conformance-incomplete',
          details: { validationComplete: false, profile, causes: ['profile-conformance-depth-limit'] },
        }));
      }
      expect(onIncomplete).toHaveBeenCalledTimes(3);
      expect(loadProfile).not.toHaveBeenCalled();
      expect(referencedProfileUrl).not.toHaveBeenCalled();
      expect(validateOne).not.toHaveBeenCalled();
    });

    it('leaves an unused depth-limited callback silent', () => {
      const onIncomplete = vi.fn();
      const validateOne = validateOneReporting();
      expect(createProfileConformanceCheck({ ...scope(validateOne, 6), onIncomplete })).toBeTypeOf('function');
      expect(onIncomplete).not.toHaveBeenCalled();
      expect(validateOne).not.toHaveBeenCalled();
    });

    it('keeps a depth-limited check unknown without an observer', async () => {
      const validateOne = validateOneReporting();
      const loadProfile = vi.fn();
      const check = createProfileConformanceCheck({ ...scope(validateOne, 5),
        sdLoader: { loadProfile } as unknown as MultiAspectDeps['sdLoader'] })!;
      await expect(check({ resourceType: 'Organization' }, MCSD_ORGANIZATION)).resolves.toBeUndefined();
      expect(validateOne).not.toHaveBeenCalled();
      expect(loadProfile).not.toHaveBeenCalled();
    });

    it('does not reuse depth-limited unknown as a completed verdict below the limit', async () => {
      const validateOne = validateOneReporting();
      const resource = { resourceType: 'Organization' };
      const loadProfile = vi.fn(async () => ({ url: MCSD_ORGANIZATION, type: 'Organization' }));
      const sdLoader = { loadProfile } as unknown as MultiAspectDeps['sdLoader'];
      await expect(createProfileConformanceCheck({ ...scope(validateOne, 5), sdLoader })!(resource, MCSD_ORGANIZATION))
        .resolves.toBeUndefined();
      const check = createProfileConformanceCheck({ ...scope(validateOne, 4), sdLoader })!;
      await expect(check(resource, MCSD_ORGANIZATION)).resolves.toBe(true);
      await expect(check(resource, MCSD_ORGANIZATION)).resolves.toBe(true);
      expect(validateOne).toHaveBeenCalledTimes(2);
      expect(loadProfile).toHaveBeenCalledTimes(2);
    });

    // A verdict reached deeper saw fewer of the resource's own targets.
    it('keeps verdicts apart by depth', async () => {
      const validateOne = validateOneReporting(issue('error'));
      const organization = { resourceType: 'Organization' };

      await createProfileConformanceCheck(scope(validateOne, 2))!(organization, MCSD_ORGANIZATION);
      await createProfileConformanceCheck(scope(validateOne, 1))!(organization, MCSD_ORGANIZATION);
      expect(validateOne).toHaveBeenCalledTimes(2);
    });
    it.each(['internal-error', 'validation-error', 'profile-not-found', 'profile-not-resolved'])(
      'rechecks incomplete %s evidence before the next verdict', async code => {
        const validateOne = validateOneReporting({ ...issue('error'), code });
        const check = createProfileConformanceCheck(scope(validateOne))!;
        const resource = { resourceType: 'Organization' };
        await expect(check(resource, MCSD_ORGANIZATION)).resolves.toBeUndefined();
        validateOne.mockImplementation(validateOneReporting());
        await expect(check(resource, MCSD_ORGANIZATION)).resolves.toBe(true);
        expect(validateOne).toHaveBeenCalledTimes(2);
      },
    );

    it('preserves operational failure evidence for the enclosing validation', async () => {
      const onIncomplete = vi.fn();
      const validateOne = validateOneReporting({ ...issue('error'), code: 'internal-error' });
      const check = createProfileConformanceCheck({ ...scope(validateOne), onIncomplete })!;
      await expect(check({ resourceType: 'Organization' }, MCSD_ORGANIZATION)).resolves.toBeUndefined();
      expect(onIncomplete).toHaveBeenCalledWith(expect.objectContaining({
        code: 'validation-error', details: { validationComplete: false, profile: MCSD_ORGANIZATION,
          causes: ['internal-error'], rootCauses: ['internal-error'] },
      }));
    });

    it.each(['preferred', 'example', 'required', 'extensible'])(
      'distinguishes incomplete %s terminology from a blocking conformance check', async strength => {
        const onIncomplete = vi.fn();
        const validateOne = validateOneReporting({
          ...issue('information'), code: 'terminology-binding-unverified',
          details: { validationStatus: 'incomplete', strength },
        });
        const check = createProfileConformanceCheck({ ...scope(validateOne), onIncomplete })!;
        const verdict = await check({ resourceType: 'Organization' }, MCSD_ORGANIZATION);
        expect(verdict).toBe(['preferred', 'example'].includes(strength) ? true : undefined);
        expect(onIncomplete).toHaveBeenCalledTimes(['preferred', 'example'].includes(strength) ? 0 : 1);
      },
    );

    it('does not turn incomplete warning evidence into successful conformance', async () => {
      const validateOne = validateOneReporting({ ...issue('warning'), details: { validationComplete: false } });
      const check = createProfileConformanceCheck(scope(validateOne))!;
      await expect(check({ resourceType: 'Organization' }, MCSD_ORGANIZATION)).resolves.toBeUndefined();
    });

    it.each(['structural-cardinality-min', 'reference-target-profile-noncompliant'])(
      'retains independently proved %s failure while reporting incomplete terminology', async code => {
        const onIncomplete = vi.fn();
        const validateOne = validateOneReporting(
          { ...issue('error'), code },
          { ...issue('information'), code: 'terminology-codesystem-unverified', details: { validationComplete: false } },
        );
        const check = createProfileConformanceCheck({ ...scope(validateOne), onIncomplete })!;
        const resource = { resourceType: 'Organization' };
        await expect(check(resource, MCSD_ORGANIZATION)).resolves.toBe(false);
        expect(onIncomplete).toHaveBeenCalledWith(expect.objectContaining({
          code: 'profile-conformance-incomplete', severity: 'info',
          details: expect.objectContaining({ validationComplete: false }),
        }));
        validateOne.mockImplementation(validateOneReporting());
        await expect(check(resource, MCSD_ORGANIZATION)).resolves.toBe(true);
        expect(validateOne).toHaveBeenCalledTimes(2);
      },
    );

    it('does not use the incomplete error itself to disprove conformance', async () => {
      const validateOne = validateOneReporting({ ...issue('error'), details: { validationStatus: 'incomplete' } });
      await expect(createProfileConformanceCheck(scope(validateOne))!({ resourceType: 'Organization' }, MCSD_ORGANIZATION))
        .resolves.toBeUndefined();
    });

    it('keeps governed warning findings from disproving conformance', async () => {
      const validateOne = vi.fn<ValidateOneFn>(async () => ({ isValid: true, aspects: [{
        aspect: 'profile', validationTime: 0, isValid: true,
        issues: [issue('warning')],
        evidenceIssues: [issue('error'), { ...issue('information'), details: { validationComplete: false } }],
      }] }));
      await expect(createProfileConformanceCheck(scope(validateOne))!({ resourceType: 'Organization' }, MCSD_ORGANIZATION))
        .resolves.toBeUndefined();
    });

    it('retains a definite fatal failure beside an operational failure', async () => {
      const validateOne = validateOneReporting(issue('fatal'), { ...issue('error'), code: 'internal-error' });
      await expect(createProfileConformanceCheck(scope(validateOne))!({ resourceType: 'Organization' }, MCSD_ORGANIZATION))
        .resolves.toBe(false);
    });

    it('preserves ordered incomplete causes and independent definitive failure evidence', async () => {
      const onIncomplete = vi.fn();
      const sourceUnavailable = { ...issue('information'), code: 'profile-reference-unavailable',
        details: { validationComplete: false } };
      const validateOne = vi.fn<ValidateOneFn>(async () => ({ isValid: false, aspects: [{
        aspect: 'profile', validationTime: 0, isValid: false,
        issues: [{ ...issue('error'), code: 'structural-cardinality-min' }],
        evidenceIssues: [sourceUnavailable,
          { ...issue('information'), code: 'terminology-binding-unverified', details: { validationComplete: false } },
          { ...issue('error'), code: 'internal-error' }, sourceUnavailable],
      }] }));
      const check = createProfileConformanceCheck({ ...scope(validateOne), onIncomplete })!;
      await expect(check({ resourceType: 'Organization' }, MCSD_ORGANIZATION)).resolves.toBe(false);
      expect(onIncomplete.mock.calls.map(([reported]) => reported.code)).toEqual([
        'profile-reference-unavailable', 'profile-reference-unavailable', 'validation-error',
      ]);
      expect(onIncomplete).toHaveBeenLastCalledWith(expect.objectContaining({ details: {
        validationComplete: false, profile: MCSD_ORGANIZATION,
        causes: ['profile-reference-unavailable', 'terminology-binding-unverified', 'internal-error'],
        rootCauses: ['profile-reference-unavailable', 'terminology-binding-unverified', 'internal-error'],
      } }));
    });


  });

  const operationalProfileUrl = 'http://example.test/StructureDefinition/conformance-load-patient';
  const operationalProfile: StructureDefinition = {
    resourceType: 'StructureDefinition', url: operationalProfileUrl, name: 'Patient', status: 'active',
    kind: 'resource', abstract: false, type: 'Patient', fhirVersion: '4.0.1',
    snapshot: { element: [{ path: 'Patient' }, { path: 'Patient.identifier', min: 1, max: '*', type: [{ code: 'Identifier' }] }] },
  };

  async function withActualProfileLoader(
    run: (loader: MultiAspectDeps['sdLoader'], validateOne: ReturnType<typeof vi.fn<ValidateOneFn>>,
      snapshotGenerator: SnapshotGenerator) => Promise<void>,
  ) {
    const directory = await mkdtemp(join(tmpdir(), 'profile-conformance-load-'));
    const validator = new RecordsValidator({ packageCachePath: directory, bundledProfilesPath: null,
      terminologyPackageDirectories: [], autoDownload: false, prewarmProfileSource: false });
    try {
      await validator.waitForInitialization();
      const loader = validator.getSdLoader();
      loader.registerExternalProfile(structuredClone(operationalProfile), 'R4');
      const settings = structuredClone(DEFAULT_VALIDATION_SETTINGS_R4);
      settings.profileSources = { simplifier: false, packageRegistry: false };
      settings.terminologyServers = [];
      settings.imposedProfiles = { enabled: false, policies: [] };
      const validateOne = vi.fn<ValidateOneFn>((resource, profileUrl, fhirVersion) => validator.validateAspects(
        resource, { profileUrl, fhirVersion, settings, aspects: ['structural', 'profile'] },
      ));
      const components = Reflect.get(validator, 'components') as { snapshotGenerator: SnapshotGenerator };
      await run(loader, validateOne, components.snapshotGenerator);
    } finally {
      vi.restoreAllMocks();
      await rm(directory, { recursive: true, force: true });
    }
  }

  describe('conformsTo() with the actual profile loader and aspect API', () => {
    it('keeps an absent definition unknown without inventing an operational error', async () => withActualProfileLoader(async (loader, validateOne) => {
      const onIncomplete = vi.fn();
      const reads = vi.spyOn(loader, 'loadProfile');
      const check = createProfileConformanceCheck({ ...scope(validateOne), sdLoader: loader, onIncomplete })!;
      const resource = { resourceType: 'Patient' };
      const missing = 'http://example.test/StructureDefinition/absent';
      await expect(check(resource, missing)).resolves.toBeUndefined();
      await expect(check(resource, missing)).resolves.toBeUndefined();
      expect(reads).toHaveBeenCalledTimes(2);
      expect(onIncomplete).toHaveBeenCalledTimes(2);
      expect(onIncomplete).toHaveBeenCalledWith(expect.objectContaining({
        severity: 'info', code: 'profile-conformance-incomplete',
        details: { validationComplete: false, profile: missing, causes: ['profile-not-found'] },
      }));
      expect(validateOne).not.toHaveBeenCalled();
    }));

    it.each(['promise rejection', 'synchronous throw'])(
      'retains a safe diagnosis for a loader %s and rechecks after recovery', async failure => withActualProfileLoader(async (loader, validateOne) => {
        const sensitiveException = 'Patient/clinical-marker <Patient><name>PHI</name></Patient> https://host.invalid?token=secret';
        const error = new TypeError(sensitiveException);
        const reads = vi.spyOn(loader, 'loadProfile');
        if (failure === 'promise rejection') reads.mockRejectedValue(error);
        else reads.mockImplementation(() => { throw error; });
        const onIncomplete = vi.fn();
        const check = createProfileConformanceCheck({ ...scope(validateOne), sdLoader: loader, onIncomplete })!;
        const resource = { resourceType: 'Patient', identifier: [{ value: 'fixture' }] };
        await expect(check(resource, operationalProfileUrl)).resolves.toBeUndefined();
        await expect(check(resource, operationalProfileUrl)).resolves.toBeUndefined();
        expect(reads).toHaveBeenCalledTimes(2);
        expect(validateOne).not.toHaveBeenCalled();
        expect(onIncomplete).toHaveBeenCalledTimes(2);
        expect(onIncomplete).toHaveBeenCalledWith(expect.objectContaining({
          aspect: 'profile', severity: 'error', code: 'validation-error',
          message: 'Profile conformance validation could not be completed because the validator encountered an operational error.',
          details: expect.objectContaining({ validationComplete: false, causes: ['profile-load-error'],
            failureKind: 'type', profileRef: expect.any(String) }),
        }));
        const published = JSON.stringify(onIncomplete.mock.calls);
        expect(published).not.toContain(sensitiveException);
        expect(published).not.toContain('clinical-marker');
        expect(published).not.toContain('token=secret');
        expect(published).not.toContain(operationalProfileUrl);
        reads.mockRestore();
        const recoveredReads = vi.spyOn(loader, 'loadProfile');
        await expect(check(resource, operationalProfileUrl)).resolves.toBe(true);
        const readCount = recoveredReads.mock.calls.length;
        await expect(check(resource, operationalProfileUrl)).resolves.toBe(true);
        expect(recoveredReads.mock.calls.slice(readCount)).toContainEqual([operationalProfileUrl, 'R4']);
        expect(validateOne).toHaveBeenCalledTimes(2);
        expect(onIncomplete).toHaveBeenCalledTimes(2);
      }),
    );

    it.each([{ identifier: true, verdict: true }, { identifier: false, verdict: false }])(
      'keeps the actual completed verdict $verdict while rechecking dependencies', async ({ identifier, verdict }) => withActualProfileLoader(async (loader, validateOne) => {
        const onIncomplete = vi.fn();
        const check = createProfileConformanceCheck({ ...scope(validateOne), sdLoader: loader, onIncomplete })!;
        const resource = { resourceType: 'Patient', ...(identifier ? { identifier: [{ value: 'fixture' }] } : {}) };
        await expect(check(resource, operationalProfileUrl)).resolves.toBe(verdict);
        await expect(check(resource, operationalProfileUrl)).resolves.toBe(verdict);
        expect(validateOne).toHaveBeenCalledTimes(2);
        expect(onIncomplete).not.toHaveBeenCalled();
      }),
    );

    it('does not turn a definition available only for R5 into a loaded R4 profile or a loader fault', async () => withActualProfileLoader(async (loader, validateOne) => {
      loader.clearExternalProfiles();
      loader.registerExternalProfile({ ...operationalProfile, fhirVersion: '5.0.0' }, 'R5');
      const onIncomplete = vi.fn();
      const reads = vi.spyOn(loader, 'loadProfile');
      const check = createProfileConformanceCheck({ ...scope(validateOne), sdLoader: loader, onIncomplete })!;
      await expect(check({ resourceType: 'Patient' }, operationalProfileUrl)).resolves.toBeUndefined();
      expect(reads).toHaveBeenCalledWith(operationalProfileUrl, 'R4');
      expect(onIncomplete).toHaveBeenCalledTimes(1);
      expect(onIncomplete).toHaveBeenCalledWith(expect.objectContaining({
        severity: 'info', code: 'profile-conformance-incomplete',
        details: { validationComplete: false, profile: operationalProfileUrl, causes: ['profile-not-found'] },
      }));
      expect(validateOne).not.toHaveBeenCalled();
    }));
  });

  describe('conformsTo() pinning and preparation execution faults', () => {
    it.each([
      { phase: 'pin', identifier: true, verdict: true },
      { phase: 'pin', identifier: false, verdict: false },
      { phase: 'prepare', identifier: true, verdict: true },
      { phase: 'prepare', identifier: false, verdict: false },
    ])('retains $phase operational evidence and recovers to $verdict', async ({ phase, identifier, verdict }) =>
      withActualProfileLoader(async (loader, validateOne, snapshotGenerator) => {
        const differentialProfile: StructureDefinition = {
          ...operationalProfile, snapshot: undefined,
          baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Patient',
          differential: { element: [{ path: 'Patient.identifier', min: 1 }] },
        };
        if (phase === 'prepare') loader.registerExternalProfile(differentialProfile, 'R4');
        const error = new TypeError('SYNTHETIC_SECRET <Patient><name>FAKE</name></Patient> https://example.invalid?token=synthetic');
        const failingOperation = phase === 'pin'
          ? vi.spyOn(loader, 'loadReferencedProfile').mockRejectedValue(error)
          : vi.spyOn(snapshotGenerator, 'generateSnapshot').mockRejectedValue(error);
        const onIncomplete = vi.fn();
        const check = createProfileConformanceCheck({
          ...scope(validateOne), sdLoader: loader, referencingProfile: operationalProfile, onIncomplete,
        })!;
        const resource = { resourceType: 'Patient', id: 'fixture',
          ...(identifier ? { identifier: [{ value: 'fixture' }] } : {}) };
        await expect(check(resource, operationalProfileUrl)).resolves.toBeUndefined();
        await expect(check(resource, operationalProfileUrl)).resolves.toBeUndefined();
        expect(onIncomplete).toHaveBeenCalledTimes(2);
        const declaringProfile: StructureDefinition = {
          ...operationalProfile, type: 'Composition',
          snapshot: { element: [{ path: 'Composition' }, { path: 'Composition.subject',
            type: [{ code: 'Reference', targetProfile: [operationalProfileUrl] }] }] },
        };
        const targetIssues = await validateReferenceTargetProfileConformance({
          resource: { resourceType: 'Composition', subject: { reference: 'Patient/fixture' } },
          structureDef: declaringProfile, referenceTargetValidator: new ReferenceTargetValidator(),
          resolveReference: () => resource, conformsTo: check,
        });
        expect(targetIssues).toEqual([]);
        expect(onIncomplete).toHaveBeenCalledTimes(3);
        expect(onIncomplete).toHaveBeenCalledWith(expect.objectContaining({
          aspect: 'profile', severity: 'error', code: 'validation-error',
          details: expect.objectContaining({ validationComplete: false,
            causes: [phase === 'pin' ? 'profile-load-error' : 'profile-evaluation-error'],
            failureKind: 'type', profileRef: expect.any(String) }),
        }));
        const diagnosis = JSON.stringify(onIncomplete.mock.calls);
        expect(diagnosis).not.toContain('SYNTHETIC_SECRET');
        expect(diagnosis).not.toContain('<Patient');
        expect(diagnosis).not.toContain('token=synthetic');
        expect(diagnosis).not.toContain(operationalProfileUrl);
        failingOperation.mockRestore();
        loader.registerExternalProfile(structuredClone(operationalProfile), 'R4');
        await expect(check(resource, operationalProfileUrl)).resolves.toBe(verdict);
        const callsAfterRecovery = validateOne.mock.calls.length;
        await expect(check(resource, operationalProfileUrl)).resolves.toBe(verdict);
        expect(validateOne).toHaveBeenCalledTimes(callsAfterRecovery + 1);
        expect(onIncomplete).toHaveBeenCalledTimes(3);
      }));
  });


  describe('unavailable profile definition evidence', () => {
    it.each(['warning', 'error'] as const)('reevaluates missing definitions and a later known %s verdict', async severity => {
      let available = false;
      const loadProfile = vi.fn(async () => available ? operationalProfile : null);
      const validateOne = validateOneReporting(issue(severity));
      const onIncomplete = vi.fn();
      const check = createProfileConformanceCheck({ ...scope(validateOne), onIncomplete,
        sdLoader: { loadProfile } as unknown as MultiAspectDeps['sdLoader'] })!;
      const resource = { resourceType: 'Patient' };
      await expect(check(resource, operationalProfileUrl)).resolves.toBeUndefined();
      expect(validateOne).not.toHaveBeenCalled();
      expect(onIncomplete).toHaveBeenCalledWith(expect.objectContaining({
        severity: 'info', code: 'profile-conformance-incomplete',
        details: { validationComplete: false, profile: operationalProfileUrl, causes: ['profile-not-found'] },
      }));
      available = true;
      await expect(check(resource, operationalProfileUrl)).resolves.toBe(severity === 'warning');
      await expect(check(resource, operationalProfileUrl)).resolves.toBe(severity === 'warning');
      expect(loadProfile).toHaveBeenCalledTimes(3);
      expect(validateOne).toHaveBeenCalledTimes(2);
      expect(onIncomplete).toHaveBeenCalledTimes(1);
    });

    it('keeps a loaded inapplicable resource type distinct from a missing definition', async () => {
      const loadProfile = vi.fn(async () => operationalProfile);
      const validateOne = validateOneReporting();
      const onIncomplete = vi.fn();
      const check = createProfileConformanceCheck({ ...scope(validateOne), onIncomplete,
        sdLoader: { loadProfile } as unknown as MultiAspectDeps['sdLoader'] })!;
      await expect(check({ resourceType: 'Organization' }, operationalProfileUrl)).resolves.toBe('not-applicable');
      expect(validateOne).not.toHaveBeenCalled();
      expect(onIncomplete).not.toHaveBeenCalled();
    });
  });

  describe('conformsTo() pack module-policy exclusions and honesty boundaries', () => {
    const erpMedicationProfileUrl = 'http://fhir.de/StructureDefinition/medication-abda-eRezept';
    const erpMedicationProfile = { url: erpMedicationProfileUrl, type: 'Medication' };
    recordProfilePackageProvenance(erpMedicationProfile, 'de.abda.erezeptabgabedaten#1.5.0');

    const excludedPznIssue: ValidationIssue = {
      aspect: 'terminology',
      severity: 'warning',
      rawSeverity: 'warning',
      disposition: 'suppressed',
      code: 'terminology-codesystem-unresolvable',
      message: 'Unresolvable system http://fhir.de/CodeSystem/ifa/pzn',
      details: { system: 'http://fhir.de/CodeSystem/ifa/pzn', validationComplete: false },
      advisoryApplications: [{
        ruleId: 'pack:abda-erp-2.22:ignored-code-system',
        action: 'suppress',
        priority: 1000,
        reason: 'excluded-by-module-policy (http://fhir.de/CodeSystem/ifa/pzn)',
        before: 'warning',
        after: 'suppressed',
      }],
    };

    const excludedOptionalBinding: ValidationIssue = {
      aspect: 'terminology',
      severity: 'information',
      disposition: 'suppressed',
      code: 'terminology-binding-unverified',
      message: 'Unverified preferred binding',
      details: { system: 'http://snomed.info/sct', strength: 'preferred', validationStatus: 'incomplete' },
      advisoryApplications: [{
        ruleId: 'pack:abda-erp-2.22:ignored-code-system',
        action: 'suppress',
        priority: 1000,
        reason: 'excluded-by-module-policy (http://snomed.info/sct)',
        before: 'information',
        after: 'suppressed',
      }],
    };

    const setupReuseScope = (validateOne: ValidateOneFn, onIncomplete = vi.fn()) => {
      const owner = {};
      const loader = {
        loadProfile: vi.fn(async (url: string) => (url === erpMedicationProfileUrl ? erpMedicationProfile : null)),
        getDependencyCaptureScope: () => owner,
      } as unknown as MultiAspectDeps['sdLoader'];
      return {
        onIncomplete,
        context: {
          sdLoader: loader,
          validateOne,
          fhirVersion: 'R4' as const,
          recursionDepth: 0,
          reuse: new ProfileConformanceReuse(),
          onIncomplete,
        },
      };
    };

    it.each([true, false])(
      'completes with %s and reuses cached verdicts when only pack excluded-by-module-policy findings exist',
      async expectedVerdict => {
        const activeError: ValidationIssue = {
          aspect: 'structural',
          severity: 'error',
          code: 'structural-cardinality-min',
          message: 'Missing required element',
        };
        const governed = applyValidationPackIssuePolicies(
          [{
            aspect: 'terminology',
            severity: 'warning',
            code: 'terminology-codesystem-unresolvable',
            message: 'Unknown http://fhir.de/CodeSystem/ifa/pzn',
            details: { system: 'http://fhir.de/CodeSystem/ifa/pzn', validationComplete: false },
          }],
          {
            packId: 'abda-erp-2.22',
            packVersion: '2.22.0',
            policy: {
              ignoredCodeSystems: ['http://fhir.de/CodeSystem/ifa/pzn'],
              ignoredValueSets: [],
              allowExampleUrls: false,
              unknownProfilePolicy: 'error',
              unknownExtensionPolicy: 'error',
              messageTransforms: [],
            },
          },
        );
        expect(governed.resultIssues).toEqual([]);
        expect(governed.evidenceIssues).toHaveLength(1);

        const validateOne = vi.fn<ValidateOneFn>(async () => ({
          isValid: expectedVerdict,
          aspects: [
            {
              aspect: 'terminology',
              issues: governed.resultIssues,
              evidenceIssues: [...governed.evidenceIssues, excludedOptionalBinding],
              validationTime: 0,
              isValid: true,
            },
            {
              aspect: 'structural',
              issues: expectedVerdict ? [] : [activeError],
              evidenceIssues: expectedVerdict ? [] : [activeError],
              validationTime: 0,
              isValid: expectedVerdict,
            },
          ],
        }));

        const { context, onIncomplete } = setupReuseScope(validateOne);
        const medication = { resourceType: 'Medication', id: 'med-1' };
        await createValidationDependencySnapshot().run(async () => {
          const check = createProfileConformanceCheck(context)!;
          await expect(check(medication, erpMedicationProfileUrl)).resolves.toBe(expectedVerdict);
          await expect(check(medication, erpMedicationProfileUrl)).resolves.toBe(expectedVerdict);
        });
        expect(validateOne).toHaveBeenCalledTimes(1);
        expect(onIncomplete).not.toHaveBeenCalled();
      },
    );

    it('still emits profile-conformance-incomplete and skips verdict caching for un-excluded TA1.abda.de', async () => {
      const unexcludedTa1: ValidationIssue = {
        aspect: 'terminology',
        severity: 'warning',
        disposition: 'active',
        code: 'terminology-codesystem-unresolvable',
        message: 'Unresolvable system http://TA1.abda.de',
        details: { system: 'http://TA1.abda.de', validationComplete: false },
      };
      const validateOne = vi.fn<ValidateOneFn>(async () => ({
        isValid: true,
        aspects: [{
          aspect: 'terminology',
          issues: [unexcludedTa1],
          evidenceIssues: [excludedPznIssue, unexcludedTa1],
          validationTime: 0,
          isValid: true,
        }],
      }));
      const { context, onIncomplete } = setupReuseScope(validateOne);
      const medication = { resourceType: 'Medication', id: 'med-ta1' };
      await createValidationDependencySnapshot().run(async () => {
        const check = createProfileConformanceCheck(context)!;
        await expect(check(medication, erpMedicationProfileUrl)).resolves.toBeUndefined();
        await expect(check(medication, erpMedicationProfileUrl)).resolves.toBeUndefined();
      });
      expect(validateOne).toHaveBeenCalledTimes(2);
      expect(onIncomplete).toHaveBeenCalledWith(expect.objectContaining({
        code: 'profile-conformance-incomplete',
        severity: 'info',
        details: {
          validationComplete: false,
          profile: erpMedicationProfileUrl,
          rootCauses: ['terminology-codesystem-unresolvable'],
          causes: ['terminology-codesystem-unresolvable'],
        },
      }));
    });

    it.each([
      {
        label: 'manual advisor suppression',
        aspect: {
          aspect: 'terminology',
          issues: [],
          evidenceIssues: [{
            aspect: 'terminology',
            severity: 'warning',
            disposition: 'suppressed',
            code: 'terminology-codesystem-unresolvable',
            message: 'Suppressed by manual rule',
            details: { system: 'http://TA1.abda.de', validationComplete: false },
            advisoryApplications: [{
              ruleId: 'advisor:local-waiver',
              action: 'suppress',
              priority: 100,
              reason: 'excluded-by-module-policy',
            }],
          }] as ValidationIssue[],
          validationTime: 0,
          isValid: true,
        },
        expectedCause: 'terminology-codesystem-unresolvable',
      },
      {
        label: 'non-exclusion pack message transform suppression',
        aspect: {
          aspect: 'terminology',
          issues: [],
          evidenceIssues: [{
            aspect: 'terminology',
            severity: 'warning',
            disposition: 'suppressed',
            code: 'terminology-codesystem-unresolvable',
            message: 'Suppressed by transform',
            details: { validationComplete: false },
            advisoryApplications: [{
              ruleId: 'pack:abda-erp-2.22:transform-1',
              action: 'suppress',
              priority: 800,
              reason: 'module-message-transformation',
            }],
          }] as ValidationIssue[],
          validationTime: 0,
          isValid: true,
        },
        expectedCause: 'terminology-codesystem-unresolvable',
      },
      {
        label: 'active aspect.issues carrying pack tags',
        aspect: {
          aspect: 'terminology',
          issues: [excludedPznIssue],
          evidenceIssues: [excludedPznIssue],
          validationTime: 0,
          isValid: true,
        },
        expectedCause: 'terminology-codesystem-unresolvable',
      },
      {
        label: 'profile-not-resolved',
        aspect: {
          aspect: 'profile',
          issues: [],
          evidenceIssues: [{
            aspect: 'profile',
            severity: 'warning',
            code: 'profile-not-resolved',
            message: 'Profile not resolved',
          }] as ValidationIssue[],
          validationTime: 0,
          isValid: true,
        },
        expectedCause: 'profile-not-resolved',
      },
      {
        label: 'DecimalSourceUnavailableError evaluation failure',
        aspect: {
          aspect: 'profile',
          issues: [{
            aspect: 'profile',
            severity: 'information',
            code: 'profile-constraint-evaluation-error',
            message: 'Decimal source unavailable',
            details: { reason: 'decimal-source-unavailable', validationComplete: false, validationStatus: 'incomplete' },
          }] as ValidationIssue[],
          validationTime: 0,
          isValid: true,
        },
        expectedCause: 'profile-constraint-evaluation-error',
      },
    ])('keeps $label incomplete and emits profile-conformance-incomplete', async ({ aspect, expectedCause }) => {
      const validateOne = vi.fn<ValidateOneFn>(async () => ({
        isValid: true,
        aspects: [aspect],
      }));
      const { context, onIncomplete } = setupReuseScope(validateOne);
      await createValidationDependencySnapshot().run(async () => {
        const check = createProfileConformanceCheck(context)!;
        await expect(check({ resourceType: 'Medication' }, erpMedicationProfileUrl)).resolves.toBeUndefined();
      });
      expect(onIncomplete).toHaveBeenCalledWith(expect.objectContaining({
        code: 'profile-conformance-incomplete',
        severity: 'info',
        details: expect.objectContaining({
          validationComplete: false,
          profile: erpMedicationProfileUrl,
          causes: expect.arrayContaining([expectedCause]),
        }),
      }));
    });
  });
});

describe("multi-aspect-profile-context-cache", () => {
  const profileUrl = 'https://example.test/StructureDefinition/ScopedPatient';
  const packageProfile = { url: profileUrl, type: 'Patient' };
  recordProfilePackageProvenance(packageProfile, 'example.fhir.package#1.0.0');
  const sdLoader = { loadProfile: vi.fn(async () => packageProfile) } as unknown as MultiAspectDeps['sdLoader'];
  const resource = () => ({ resourceType: 'Patient', id: 'synthetic-shared' });
  const failed = () => createValidationErrorIssue('profile', 'structural-cardinality-min', 'Synthetic required field.');
  const report = (issues: ValidationIssue[] = []) => ({ isValid: !issues.some(issue => ['error', 'fatal'].includes(issue.severity)),
    aspects: [{ aspect: 'profile', issues, validationTime: 0, isValid: !issues.some(issue => ['error', 'fatal'].includes(issue.severity)) }] });
  const scope = (validateOne: ValidateOneFn) => ({ sdLoader, validateOne, fhirVersion: 'R4' as const, recursionDepth: 0 });

  describe('profile conformance rechecks its current dependency scope', () => {
    it.each(['enclosingBundle', 'containingResource'] as const)('does not reuse false in another %s with the same id', async field => {
      const validateOne = vi.fn<ValidateOneFn>().mockResolvedValueOnce(report([failed()])).mockResolvedValueOnce(report());
      const patient = resource();
      const first = { resourceType: 'Bundle', id: 'same-id' };
      const second = { resourceType: 'Bundle', id: 'same-id' };
      await expect(createProfileConformanceCheck({ ...scope(validateOne), [field]: first })!(patient, profileUrl)).resolves.toBe(false);
      await expect(createProfileConformanceCheck({ ...scope(validateOne), [field]: second })!(patient, profileUrl)).resolves.toBe(true);
      expect(validateOne).toHaveBeenCalledTimes(2);
    });

    it.each(['enclosingBundle', 'containingResource'] as const)('does not reuse true in another %s with the same id', async field => {
      const validateOne = vi.fn<ValidateOneFn>().mockResolvedValueOnce(report()).mockResolvedValueOnce(report([failed()]));
      const patient = resource();
      await expect(createProfileConformanceCheck({ ...scope(validateOne), [field]: { id: 'same-id' } })!(patient, profileUrl)).resolves.toBe(true);
      await expect(createProfileConformanceCheck({ ...scope(validateOne), [field]: { id: 'same-id' } })!(patient, profileUrl)).resolves.toBe(false);
      expect(validateOne).toHaveBeenCalledTimes(2);
    });

    it.each([true, false])('rechecks the completed %s verdict for the same contextual objects', async verdict => {
      const validateOne = vi.fn<ValidateOneFn>(async () => report(verdict ? [] : [failed()]));
      const patient = resource();
      const context = { ...scope(validateOne), enclosingBundle: { id: 'bundle' }, containingResource: { id: 'container' } };
      await expect(createProfileConformanceCheck(context)!(patient, profileUrl)).resolves.toBe(verdict);
      await expect(createProfileConformanceCheck({ ...context })!(patient, profileUrl)).resolves.toBe(verdict);
      expect(validateOne).toHaveBeenCalledTimes(2);
    });

    it('rechecks unknown evidence and a later complete result in the same scope', async () => {
      const unknown = createValidationInfoIssue('profile', 'profile-conformance-incomplete', 'Unknown dependency.', { validationComplete: false });
      const validateOne = vi.fn<ValidateOneFn>().mockResolvedValueOnce(report([unknown])).mockResolvedValue(report());
      const onIncomplete = vi.fn();
      const patient = resource();
      const context = { ...scope(validateOne), enclosingBundle: { id: 'bundle' }, onIncomplete };
      await expect(createProfileConformanceCheck(context)!(patient, profileUrl)).resolves.toBeUndefined();
      await expect(createProfileConformanceCheck(context)!(patient, profileUrl)).resolves.toBe(true);
      await expect(createProfileConformanceCheck(context)!(patient, profileUrl)).resolves.toBe(true);
      expect(validateOne).toHaveBeenCalledTimes(3);
      expect(onIncomplete).toHaveBeenCalledTimes(1);
    });

    it('retains an independent fatal beside unknown evidence without caching the incomplete verdict', async () => {
      const unknown = createValidationInfoIssue('profile', 'profile-conformance-incomplete', 'Unknown dependency.', { validationComplete: false });
      const fatal = { ...failed(), severity: 'fatal' as const };
      const validateOne = vi.fn<ValidateOneFn>(async () => report([fatal, unknown]));
      const patient = resource();
      const context = { ...scope(validateOne), containingResource: { id: 'container' } };
      await expect(createProfileConformanceCheck(context)!(patient, profileUrl)).resolves.toBe(false);
      await expect(createProfileConformanceCheck(context)!(patient, profileUrl)).resolves.toBe(false);
      expect(validateOne).toHaveBeenCalledTimes(2);
    });

    it('rechecks context-free calls in the same session', async () => {
      const validateOne = vi.fn<ValidateOneFn>(async () => report());
      const patient = resource();
      await expect(createProfileConformanceCheck(scope(validateOne))!(patient, profileUrl)).resolves.toBe(true);
      await expect(createProfileConformanceCheck(scope(validateOne))!(patient, profileUrl)).resolves.toBe(true);
      expect(validateOne).toHaveBeenCalledTimes(2);
    });

    it('rechecks terminology after a complete packaged-profile result', async () => {
      const terminologyFailure = createValidationErrorIssue('terminology', 'code-invalid', 'Terminology changed.');
      const validateOne = vi.fn<ValidateOneFn>()
        .mockResolvedValueOnce(report())
        .mockResolvedValueOnce(report([terminologyFailure]));
      const patient = resource();
      const context = scope(validateOne);
      await expect(createProfileConformanceCheck(context)!(patient, profileUrl)).resolves.toBe(true);
      await expect(createProfileConformanceCheck(context)!(patient, profileUrl)).resolves.toBe(false);
      expect(validateOne).toHaveBeenCalledTimes(2);
    });

    it('rechecks an unscoped host profile after a complete result', async () => {
      const hostLoader = { loadProfile: vi.fn(async () => ({ url: profileUrl, type: 'Patient' })) } as unknown as MultiAspectDeps['sdLoader'];
      const validateOne = vi.fn<ValidateOneFn>().mockResolvedValueOnce(report()).mockResolvedValueOnce(report([failed()]));
      const patient = resource();
      const context = { ...scope(validateOne), sdLoader: hostLoader };
      await expect(createProfileConformanceCheck(context)!(patient, profileUrl)).resolves.toBe(true);
      await expect(createProfileConformanceCheck(context)!(patient, profileUrl)).resolves.toBe(false);
      expect(validateOne).toHaveBeenCalledTimes(2);
    });

    it('rechecks a packaged profile when its source content changes', async () => {
      const definition = { url: profileUrl, type: 'Patient', name: 'first' };
      recordProfilePackageProvenance(definition, 'example.fhir.package#1.0.0');
      const loader = { loadProfile: vi.fn(async () => definition) } as unknown as MultiAspectDeps['sdLoader'];
      const validateOne = vi.fn<ValidateOneFn>().mockResolvedValueOnce(report()).mockResolvedValueOnce(report([failed()]));
      const patient = resource();
      const context = { ...scope(validateOne), sdLoader: loader };
      await expect(createProfileConformanceCheck(context)!(patient, profileUrl)).resolves.toBe(true);
      definition.name = 'second';
      await expect(createProfileConformanceCheck(context)!(patient, profileUrl)).resolves.toBe(false);
      expect(validateOne).toHaveBeenCalledTimes(2);
    });
  });

  describe('profile conformance under a captured dependency basis', () => {
    const setup = (validateOne: ValidateOneFn) => {
      let owner = {};
      const loader = { loadProfile: vi.fn(async () => packageProfile), getDependencyCaptureScope: () => owner };
      const context = { ...scope(validateOne), sdLoader: loader as unknown as MultiAspectDeps['sdLoader'],
        reuse: new ProfileConformanceReuse(), enclosingBundle: { id: 'bundle' }, containingResource: { id: 'owner' } };
      return { context, loader, changeOwner: () => { owner = {}; } };
    };

    it.each([true, false])('reuses a complete %s decision within the same scope and checks cancellation', async verdict => {
      const validateOne = vi.fn<ValidateOneFn>(async () => report(verdict ? [] : [failed()]));
      const { context, loader } = setup(validateOne);
      const stop = vi.fn();
      const patient = resource();
      await createValidationDependencySnapshot().run(async () => {
        const check = createProfileConformanceCheck({ ...context, throwIfStopped: stop })!;
        await expect(check(patient, profileUrl)).resolves.toBe(verdict);
        await expect(check(patient, profileUrl)).resolves.toBe(verdict);
        stop.mockImplementationOnce(() => { throw new Error('stopped'); });
        await expect(check(patient, profileUrl)).rejects.toThrow('stopped');
      });
      expect(validateOne).toHaveBeenCalledTimes(1);
      expect(loader.loadProfile).toHaveBeenCalledTimes(3);
    });

    it('retains independent failure proof when another checker reuses a negative verdict', async () => {
      const proof = failed();
      const validateOne = vi.fn<ValidateOneFn>(async () => report([proof]));
      const { context } = setup(validateOne);
      const patient = resource();
      await createValidationDependencySnapshot().run(async () => {
        const first = createProfileConformanceCheck(context)!;
        await expect(first(patient, profileUrl)).resolves.toBe(false);
        expect(first.failureIssues?.(patient, profileUrl)).toEqual([proof]);
        const firstEvidence = first.failureIssues?.(patient, profileUrl);
        if (firstEvidence) firstEvidence.length = 0;
        const second = createProfileConformanceCheck(context)!;
        await expect(second(patient, profileUrl)).resolves.toBe(false);
        expect(second.failureIssues?.(patient, profileUrl)).toEqual([proof]);
        expect(validateOne).toHaveBeenCalledTimes(1);
      });
    });

    it('rechecks changed lexical input, containing resource, resolution owner and dependency capture', async () => {
      const validateOne = vi.fn<ValidateOneFn>(async () => report());
      const { context, changeOwner } = setup(validateOne);
      const check = createProfileConformanceCheck(context)!;
      const patient = { ...resource(), syntheticDecimal: 1 };
      const snapshot = createValidationDependencySnapshot();
      await snapshot.run(async () => {
        await check(patient, profileUrl);
        recordNumberSource(patient, 'syntheticDecimal', '1.0', 1);
        await check(patient, profileUrl);
        context.containingResource.id = 'changed';
        await check(patient, profileUrl);
        changeOwner();
        await check(patient, profileUrl);
        await check(patient, profileUrl);
      });
      await createValidationDependencySnapshot().run(() => check(patient, profileUrl));
      await withProfileReferenceInventorySnapshot(() => check(patient, profileUrl));
      expect(validateOne).toHaveBeenCalledTimes(6);
    });

    it('rechecks incomplete evidence, optional terminology and live FHIRPath inputs', async () => {
      const unknown = createValidationInfoIssue('profile', 'profile-conformance-incomplete', 'Unknown dependency.', { validationComplete: false });
      const optional = createValidationInfoIssue('terminology', 'terminology-binding-unverified', 'Optional terminology.',
        { validationComplete: false, strength: 'preferred' });
      const validateOne = vi.fn<ValidateOneFn>()
        .mockResolvedValueOnce(report([unknown]))
        .mockResolvedValueOnce(report([optional]))
        .mockImplementationOnce(async () => { observeFHIRPathConformanceInputs('birthDate < `today`()'); return report(); })
        .mockResolvedValue(report());
      const onIncomplete = vi.fn();
      const { context } = setup(validateOne);
      const check = createProfileConformanceCheck({ ...context, onIncomplete })!;
      const patient = resource();
      await createValidationDependencySnapshot().run(async () => {
        await expect(check(patient, profileUrl)).resolves.toBeUndefined();
        for (let index = 0; index < 4; index++) await expect(check(patient, profileUrl)).resolves.toBe(true);
      });
      expect(validateOne).toHaveBeenCalledTimes(4);
      expect(onIncomplete).toHaveBeenCalledTimes(1);
    });

    it('reuses complete verdicts under an immutable terminology snapshot while isolating snapshot hash changes and live inputs', async () => {
      let snapshotSha256 = 'a'.repeat(64);
      const owner = {};
      const loader = {
        loadProfile: vi.fn(async () => packageProfile),
        getDependencyCaptureScope: () => owner,
        getProfileResolutionContext: () => ({ terminologySnapshotSha256: snapshotSha256 }),
      } as unknown as MultiAspectDeps['sdLoader'];
      const validateOne = vi.fn<ValidateOneFn>()
        .mockResolvedValueOnce(report())
        .mockResolvedValueOnce(report([failed()]))
        .mockImplementationOnce(async () => { observeLiveConformanceInput(); return report(); })
        .mockResolvedValue(report());
      const stop = vi.fn();
      const patient = resource();
      const reuse = new ProfileConformanceReuse();
      await createValidationDependencySnapshot().run(async () => {
        const check = createProfileConformanceCheck({
          ...scope(validateOne),
          sdLoader: loader,
          reuse,
          throwIfStopped: stop,
        })!;
        await expect(check(patient, profileUrl)).resolves.toBe(true);
        await expect(check(patient, profileUrl)).resolves.toBe(true);
        expect(validateOne).toHaveBeenCalledTimes(1);

        // Stop check still fires on reused hits.
        stop.mockImplementationOnce(() => { throw new Error('stopped'); });
        await expect(check(patient, profileUrl)).rejects.toThrow('stopped');

        // Changing the terminology snapshot hash must re-evaluate.
        snapshotSha256 = 'b'.repeat(64);
        await expect(check(patient, profileUrl)).resolves.toBe(false);
        await expect(check(patient, profileUrl)).resolves.toBe(false);
        expect(validateOne).toHaveBeenCalledTimes(2);

        // Live terminology/external input observed during evaluation must not be cached.
        snapshotSha256 = 'c'.repeat(64);
        await expect(check(patient, profileUrl)).resolves.toBe(true);
        await expect(check(patient, profileUrl)).resolves.toBe(true);
        expect(validateOne).toHaveBeenCalledTimes(4);
      });
    });

    it('reuses bundle entry conformance across sibling containers and recursion depths', async () => {
      const reuse = new ProfileConformanceReuse();
      const patient = { resourceType: 'Patient', id: 'shared-patient' };
      const obsA = { resourceType: 'Observation', id: 'obs-a', subject: { reference: 'Patient/shared-patient' } };
      const obsB = { resourceType: 'Observation', id: 'obs-b', subject: { reference: 'Patient/shared-patient' } };
      const bundle = {
        resourceType: 'Bundle',
        type: 'collection',
        entry: [{ resource: obsA }, { resource: obsB }, { resource: patient }],
      };
      const validateOne = vi.fn<ValidateOneFn>(async () => report());
      const { context } = setup(validateOne);

      await createValidationDependencySnapshot().run(async () => {
        await expect(
          createProfileConformanceCheck({ ...context, reuse, enclosingBundle: bundle, containingResource: obsA, recursionDepth: 1 })!(patient, profileUrl),
        ).resolves.toBe(true);
        await expect(
          createProfileConformanceCheck({ ...context, reuse, enclosingBundle: bundle, containingResource: obsB, recursionDepth: 2 })!(patient, profileUrl),
        ).resolves.toBe(true);
      });
      expect(validateOne).toHaveBeenCalledTimes(1);
      expect(validateOne).toHaveBeenCalledWith(patient, profileUrl, 'R4', 2, bundle, false, undefined, true);
    });

    it('treats valid historical meta.lastUpdated as deterministic while flagging future timestamps live', async () => {
      const reuse = new ProfileConformanceReuse();
      const executor = new MetadataExecutor();
      const validateOne = vi.fn<ValidateOneFn>(async (res) => {
        await executor.validate({ resource: res, resourceType: 'Patient' });
        return report();
      });

      const historicalPatient = { resourceType: 'Patient', id: 'hist', meta: { lastUpdated: '2024-01-15T10:00:00Z' } };
      const historicalValidate = vi.fn<ValidateOneFn>(async (res) => {
        await executor.validate({ resource: res, resourceType: 'Patient' });
        return report();
      });
      const historicalSetup = setup(historicalValidate);
      const futureSetup = setup(validateOne);

      await createValidationDependencySnapshot().run(async () => {
        const historicalCheck = createProfileConformanceCheck({ ...historicalSetup.context, reuse })!;
        await expect(historicalCheck(historicalPatient, profileUrl)).resolves.toBe(true);
        await expect(historicalCheck(historicalPatient, profileUrl)).resolves.toBe(true);
        expect(historicalValidate).toHaveBeenCalledTimes(1);

        const futurePatient = { resourceType: 'Patient', id: 'future', meta: { lastUpdated: '2099-01-01T00:00:00Z' } };
        const futureCheck = createProfileConformanceCheck({ ...futureSetup.context, reuse })!;
        await expect(futureCheck(futurePatient, profileUrl)).resolves.toBe(true);
        await expect(futureCheck(futurePatient, profileUrl)).resolves.toBe(true);
        expect(validateOne).toHaveBeenCalledTimes(2);
      });
    });

    it('ignores regex backslashes inside single-quoted FHIRPath string literals while flagging escaped identifiers', async () => {
      const reuse = new ProfileConformanceReuse();
      const regexValidate = vi.fn<ValidateOneFn>(async () => {
        observeFHIRPathConformanceInputs("value.matches('^\\\\d+$')");
        return report();
      });
      const patient = resource();
      const regexSetup = setup(regexValidate);
      const escapedValidate = vi.fn<ValidateOneFn>(async () => {
        observeFHIRPathConformanceInputs('`\\u0074oday`()');
        return report();
      });
      const escapedSetup = setup(escapedValidate);

      await createValidationDependencySnapshot().run(async () => {
        const regexCheck = createProfileConformanceCheck({ ...regexSetup.context, reuse })!;
        await expect(regexCheck(patient, profileUrl)).resolves.toBe(true);
        await expect(regexCheck(patient, profileUrl)).resolves.toBe(true);
        expect(regexValidate).toHaveBeenCalledTimes(1);

        const escapedCheck = createProfileConformanceCheck({ ...escapedSetup.context, reuse })!;
        const secondPatient = { resourceType: 'Patient', id: 'escaped-id' };
        await expect(escapedCheck(secondPatient, profileUrl)).resolves.toBe(true);
        await expect(escapedCheck(secondPatient, profileUrl)).resolves.toBe(true);
        expect(escapedValidate).toHaveBeenCalledTimes(2);
      });
    });

    it('allows reuse for historical Patient.birthDate while flagging future Patient.birthDate live', async () => {
      const reuse = new ProfileConformanceReuse();
      const validator = new ResourceSpecificConstraintsValidator();
      const pastPatient = { resourceType: 'Patient', id: 'past-bd', birthDate: '1970-01-01' };
      const pastValidate = vi.fn<ValidateOneFn>(async (res) => {
        validator.validate(res, []);
        return report();
      });
      const futurePatient = { resourceType: 'Patient', id: 'future-bd', birthDate: '2099-01-01' };
      const futureValidate = vi.fn<ValidateOneFn>(async (res) => {
        validator.validate(res, []);
        return report();
      });
      const pastSetup = setup(pastValidate);
      const futureSetup = setup(futureValidate);

      await createValidationDependencySnapshot().run(async () => {
        const pastCheck = createProfileConformanceCheck({ ...pastSetup.context, reuse })!;
        await expect(pastCheck(pastPatient, profileUrl)).resolves.toBe(true);
        await expect(pastCheck(pastPatient, profileUrl)).resolves.toBe(true);
        expect(pastValidate).toHaveBeenCalledTimes(1);

        const futureCheck = createProfileConformanceCheck({ ...futureSetup.context, reuse })!;
        await expect(futureCheck(futurePatient, profileUrl)).resolves.toBe(true);
        await expect(futureCheck(futurePatient, profileUrl)).resolves.toBe(true);
        expect(futureValidate).toHaveBeenCalledTimes(2);
      });
    });

    it('coalesces concurrent conformance checks for the same target and prevents cyclic re-entry deadlocks', async () => {
      const reuse = new ProfileConformanceReuse();
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      let reentryCheck: ((res: Record<string, unknown>, url: string) => Promise<boolean | undefined>) | undefined;
      const validateOne = vi.fn<ValidateOneFn>(async (res, url) => {
        await gate;
        if (reentryCheck && validateOne.mock.calls.length === 1) {
          // Re-entering the exact same (resource, profileUrl) key from inside the leader must not deadlock.
          await reentryCheck(res, url);
        }
        return report();
      });
      const { context } = setup(validateOne);
      const patient = resource();

      await createValidationDependencySnapshot().run(async () => {
        const check = createProfileConformanceCheck({ ...context, reuse })!;
        reentryCheck = check;
        const concurrent = Promise.all(Array.from({ length: 6 }, () => check(patient, profileUrl)));
        await vi.waitFor(() => expect(validateOne).toHaveBeenCalledTimes(1));
        release();

        const verdicts = await concurrent;
        expect(verdicts).toEqual([true, true, true, true, true, true]);
      });
      expect(validateOne).toHaveBeenCalledTimes(2);
    });

    it('fingerprints Bundles larger than 70 KB without dropping cache eligibility', () => {
      const largeBundle = {
        resourceType: 'Bundle',
        type: 'collection',
        entry: Array.from({ length: 60 }, (_, index) => ({
          fullUrl: `urn:uuid:obs-${index}`,
          resource: {
            resourceType: 'Observation',
            id: `obs-${index}`,
            status: 'final',
            code: { coding: [{ system: 'http://loinc.org', code: `1000-${index}`, display: 'X'.repeat(1100) }] },
          },
        })),
      };
      expect(JSON.stringify(largeBundle).length).toBeGreaterThan(70_000);
      expect(profileConformanceInputKey([largeBundle.entry[0].resource, largeBundle])).toMatch(/^[0-9a-f]{64}$/);
    });
  });
});

describe("multi-aspect-profile-policy", () => {
  const profileUrl = 'http://hl7.org/fhir/StructureDefinition/bp';
  const settings = { validationStrictness: 'standard', aspects: {
    structural: { severity: 'information' }, profile: { severity: 'warning' },
  }, advisorRules: [{ id: 'profile-policy', enabled: true, action: 'suppress', match: { aspect: 'profile' } }] } as ValidationSettings;

  it.each(['declared', 'inferred', 'host-inferred'])('governs %s attribution once, after semantic ownership is known', async selection => {
    const context = { resource: { resourceType: 'Observation',
      code: { coding: [{ system: 'http://loinc.org', code: '8480-6' }] },
      ...(selection !== 'inferred' ? { meta: { profile: [profileUrl] } } : {}),
    }, profileUrl, structureDef: { snapshot: { element: [{ path: 'Observation.category', min: 1,
      base: { min: 0 } }] } } } as unknown as MultiAspectResourceContext;
    const policy = new MultiAspectSessionPolicy(settings);
    const collectedAspects: AspectResult[] = [];
    const run = policy.createRunner({ collectedAspects, profileUrl, fhirVersion: 'R4',
      attributeIssues: createAspectIssueAttribution(context, null,
        selection === 'host-inferred' ? 'code-inferred' : undefined), throwIfStopped() {} });
    await run('structural', async () => [{ aspect: 'structural', code: 'structural-cardinality-min',
      severity: 'error', message: 'Category missing', path: 'Observation.category' }]);
    await run('profile', async () => []);
    const profile = policy.buildResult(collectedAspects, context.structureDef, null).aspects.find(aspect => aspect.aspect === 'profile')!;
    expect(profile.issues).toEqual([]);
    expect(profile.evidenceIssues).toContainEqual(expect.objectContaining({ aspect: 'profile',
      severity: 'warning', rawSeverity: 'error', disposition: 'suppressed',
      advisoryApplications: [expect.objectContaining({ ruleId: 'profile-policy' })] }));
    if (selection !== 'declared') expect(profile.evidenceIssues).toContainEqual(expect.objectContaining({
      code: 'profile-code-inferred-signpost', disposition: 'suppressed',
      advisoryApplications: [expect.objectContaining({ ruleId: 'profile-policy' })],
    }));
  });

  describe('supplemental bundle issue policy', () => {
    it('preserves suppressed evidence with the declared semantic cap', () => {
      const result = new MultiAspectSessionPolicy(settings).applyProfileIssuePolicies([
        { aspect: 'structural', severity: 'error', message: 'Base constraint' },
        { aspect: 'profile', severity: 'error', message: 'Profile constraint' },
      ]);
      expect(result.resultIssues).toHaveLength(1);
      expect(result.resultIssues[0]).toMatchObject({ aspect: 'structural', severity: 'information' });
      expect(result.evidenceIssues[1]).toMatchObject({ aspect: 'profile', rawSeverity: 'error',
        severity: 'warning', disposition: 'suppressed', advisoryApplications: [expect.objectContaining({ ruleId: 'profile-policy' })] });
    });
  });
});

describe("single-resource-profile-conformance", () => {
  const rootUrl = 'http://example.test/StructureDefinition/';
  const bundleUrl = rootUrl + 'receipt-bundle';
  const compositionUrl = rootUrl + 'receipt-composition';
  const patientUrl = rootUrl + 'receipt-patient';

  function definition(url: string, type: string, elements: ElementDefinition[]): StructureDefinition {
    return { resourceType: 'StructureDefinition', url, name: type, status: 'active', kind: 'resource',
      abstract: false, type, version: '1', fhirVersion: '4.0.1',
      snapshot: { element: [{ id: type, path: type }, ...elements] } };
  }

  function profiles(): StructureDefinition[] {
    return [
      definition(bundleUrl, 'Bundle', [
        { id: 'Bundle.entry', path: 'Bundle.entry', min: 1, max: '*',
          slicing: { rules: 'open', discriminator: [{ type: 'profile', path: 'resource' }] } },
        { id: 'Bundle.entry:Composition', path: 'Bundle.entry', sliceName: 'Composition', min: 1, max: '1' },
        { id: 'Bundle.entry:Composition.resource', path: 'Bundle.entry.resource',
          type: [{ code: 'Composition', profile: [compositionUrl] }] },
      ]),
      definition(compositionUrl, 'Composition', [
        { path: 'Composition.subject', type: [{ code: 'Reference', targetProfile: [patientUrl] }] },
        { path: 'Composition.type', type: [{ code: 'CodeableConcept' }] },
      ]),
      definition(patientUrl, 'Patient', [{ path: 'Patient.identifier', min: 1, max: '*', type: [{ code: 'Identifier' }] }]),
    ];
  }

  function coreProfiles(): StructureDefinition[] {
    const field = (path: string, code: string, max = '1'): ElementDefinition => ({
      id: path, path, min: 0, max, type: [{ code }],
    });
    const children: Record<string, ElementDefinition[]> = {
      Bundle: [field('Bundle.type', 'code'), field('Bundle.entry', 'BackboneElement', '*'),
        field('Bundle.entry.fullUrl', 'uri'), field('Bundle.entry.resource', 'Resource')],
      Composition: [field('Composition.status', 'code'), field('Composition.subject', 'Reference'),
        field('Composition.type', 'CodeableConcept')],
      Patient: [field('Patient.identifier', 'Identifier', '*')],
      List: [field('List.status', 'code'), field('List.mode', 'code'), field('List.entry', 'BackboneElement', '*'),
        field('List.entry.item', 'Reference')],
      Observation: [field('Observation.status', 'code')],
      Parameters: [field('Parameters.parameter', 'BackboneElement', '*'),
        field('Parameters.parameter.name', 'string'), field('Parameters.parameter.resource', 'Resource')],
    };
    return Object.entries(children).map(([type, elements]) => ({
      ...definition(`http://hl7.org/fhir/StructureDefinition/${type}`, type, elements), version: '4.0.1',
    }));
  }

  function fixture(identifier: boolean, incompleteTerminology = true) {
    const patient = { resourceType: 'Patient', id: 'p1', ...(identifier ? { identifier: [{ value: 'p1' }] } : {}) };
    const composition = { resourceType: 'Composition', id: 'c1', status: 'final', meta: { profile: [compositionUrl] },
      subject: { reference: 'Patient/p1' }, type: incompleteTerminology ? { coding: [{ system: 'http://snomed.info/sct', code: '721912009' }] } : { text: 'Fixture' } };
    const bundle = { resourceType: 'Bundle', type: 'collection', entry: [
      { fullUrl: 'https://example.test/fhir/Composition/c1', resource: composition }, { fullUrl: 'https://example.test/fhir/Patient/p1', resource: patient },
    ] };
    return { bundle, composition, patient };
  }

  async function withValidator(
    test: (validator: RecordsValidator, settings: typeof DEFAULT_VALIDATION_SETTINGS_R4) => Promise<void>,
  ) {
    const core = coreProfiles();
    const directory = await createIsolatedConstraintStore(core);
    try {
      const validator = new RecordsValidator({ packageCachePath: directory, bundledProfilesPath: directory,
        terminologyPackageDirectories: [], autoDownload: false, prewarmProfileSource: false });
      await validator.waitForInitialization();
      await expectIsolatedConstraintProfilesLoaded(validator, core);
      for (const profile of profiles()) validator.getSdLoader().registerExternalProfile(profile, 'R4');
      const settings = structuredClone(DEFAULT_VALIDATION_SETTINGS_R4);
      settings.profileSources = { simplifier: false, packageRegistry: false };
      settings.packageDownload = { ...settings.packageDownload, autoDownload: false };
      settings.terminologyServers = [];
      settings.terminologyResolution = { ...settings.terminologyResolution, strategy: 'local-only',
        serverDelegation: { ...settings.terminologyResolution?.serverDelegation, validateCodes: false, expandValueSets: false,
          cacheResults: true, cacheTTLSeconds: 60 } };
      settings.imposedProfiles = { enabled: false, policies: [] };
      settings.aspects.custom_rule.enabled = false;
      settings.bestPracticeSeverity = 'warning';
      await test(validator, settings);
    } finally { vi.restoreAllMocks(); setProfileSource({}); await rm(directory, { recursive: true, force: true }); }
  }

  function observe(validator: RecordsValidator, root: unknown) {
    const components = Reflect.get(validator, 'components') as { profileExecutor: ProfileExecutor };
    const executor = components.profileExecutor;
    const execute = executor.validate.bind(executor);
    const verdicts: Array<{ resource: unknown; profile: string; verdict: unknown }> = [];
    const evaluations: unknown[] = [];
    let rootCheck: ProfileConformanceCheck | undefined;
    vi.spyOn(executor, 'validate').mockImplementation(async (context: ProfileValidationContext) => {
      evaluations.push(context.resource);
      const check = context.profileConformance;
      if (context.resource === root) rootCheck = check;
      return execute({ ...context, profileConformance: check && (async (resource, profile) => {
        const verdict = await check(resource, profile);
        verdicts.push({ resource, profile, verdict });
        return verdict;
      }) });
    });
    return { verdicts, evaluations, check: () => rootCheck };
  }


  function siblingProfiles() {
    const listUrl = rootUrl + 'sibling-list';
    const observationUrl = rootUrl + 'sibling-observation';
    const list = { resourceType: 'List', id: 'list', meta: { profile: [listUrl] }, status: 'current', mode: 'working',
      entry: [{ item: { reference: '#observation' } }] };
    const observation = { resourceType: 'Observation', id: 'observation', status: 'final',
      meta: { profile: [observationUrl] } };
    const definitions = [
      definition(listUrl, 'List', [
        { id: 'List.entry', path: 'List.entry', min: 1, max: '*', slicing: {
          rules: 'open', discriminator: [{ type: 'profile', path: 'item.resolve()' }],
        } },
        { id: 'List.entry:observation', path: 'List.entry', sliceName: 'observation', min: 1, max: '1' },
        { id: 'List.entry:observation.item', path: 'List.entry.item',
          type: [{ code: 'Reference', targetProfile: [observationUrl] }] },
      ]),
      definition(observationUrl, 'Observation', [{ path: 'Observation.status', min: 1, type: [{ code: 'code' }] }]),
    ];
    return { list, observation, definitions };
  }

  function observeSiblingResolver(validator: RecordsValidator, list: unknown) {
    const components = Reflect.get(validator, 'components') as { profileExecutor: ProfileExecutor };
    const execute = components.profileExecutor.validate.bind(components.profileExecutor);
    const resolved: unknown[] = [];
    vi.spyOn(components.profileExecutor, 'validate').mockImplementation(context => {
      if (context.resource === list) resolved.push(context.referenceResolver?.('#observation'));
      return execute(context);
    });
    return resolved;
  }
  describe('single-resource recursive profile conformance', () => {
    it('retains the admitted immutable snapshot through the single-resource aspect orchestrator', async () => withValidator(async (validator, settings) => {
      const sha256 = 'a'.repeat(64), scopes: unknown[] = [];
      settings.terminologyResolution = { ...settings.terminologyResolution, snapshot: { sha256 } };
      setProfileSource({
        assertTerminologySnapshot: async (_settings, context) => {
          expect(context).toMatchObject({ organizationId: 7, serverId: 11, terminologySnapshotSha256: sha256 });
        },
        assertSnapshotProfile: async () => {}, assertSnapshotProfileClaims: async () => {},
        isSnapshotProfileUnavailable: async () => false,
        resolveProfile: async url => [...profiles(), ...coreProfiles()].find(profile => profile.url === url.split('|')[0]) ?? null,
      });
      const components = Reflect.get(validator, 'components') as { terminologyExecutor: {
        withSourceContext: (scope: unknown, run: () => unknown) => unknown;
      } };
      const execute = components.terminologyExecutor.withSourceContext.bind(components.terminologyExecutor);
      vi.spyOn(components.terminologyExecutor, 'withSourceContext').mockImplementation((scope, run) => {
        scopes.push(scope); return execute(scope, run);
      });
      await expect(validator.validate({ resourceType: 'Patient', identifier: [{ value: 'synthetic' }] }, patientUrl, 'R4', settings,
        undefined, undefined, 7, 11)).resolves.toEqual(expect.any(Array));
      expect(scopes.length).toBeGreaterThan(0);
      expect(scopes.every(scope => scope && typeof scope === 'object'
        && Reflect.get(scope, 'terminologySnapshotSha256') === sha256)).toBe(true);
    }));

    it('proves a nested target failure despite independently incomplete terminology', async () => withValidator(async (validator, settings) => {
      const { bundle, patient, composition } = fixture(false);
      const observed = observe(validator, bundle);
      const issues = await validator.validate(bundle, bundleUrl, 'R4', settings);
      expect(observed.check()).toBeTypeOf('function');
      await expect(observed.check()!(patient, patientUrl)).resolves.toBe(false);
      expect(observed.verdicts).toContainEqual({ resource: composition, profile: compositionUrl, verdict: false });
      expect(issues).toContainEqual(expect.objectContaining({ code: 'reference-target-profile-noncompliant' }));
      expect(issues).toContainEqual(expect.objectContaining({ code: 'profile-slice-min-cardinality' }));
      expect(issues).toContainEqual(expect.objectContaining({ code: 'profile-conformance-incomplete', severity: 'info',
        details: expect.objectContaining({ validationComplete: false }) }));
    }));

    it('keeps an identifier-positive Composition unknown while terminology is incomplete', async () => withValidator(async (validator, settings) => {
      const { bundle, patient, composition } = fixture(true);
      const observed = observe(validator, bundle);
      const issues = await validator.validate(bundle, bundleUrl, 'R4', settings);
      expect(observed.check()).toBeTypeOf('function');
      await expect(observed.check()!(patient, patientUrl)).resolves.toBe(true);
      expect(observed.verdicts).toContainEqual({ resource: composition, profile: compositionUrl, verdict: undefined });
      expect(issues.some(issue => issue.code === 'reference-target-profile-noncompliant')).toBe(false);
    }));

    it('keeps an unavailable target profile unknown on the exact original target object', async () => withValidator(async (validator, settings) => {
      const { bundle, patient } = fixture(true);
      const loader = validator.getSdLoader();
      const load = loader.loadReferencedProfile.bind(loader);
      vi.spyOn(loader, 'loadReferencedProfile').mockImplementation((url, source, version) => url.split('|')[0] === patientUrl
        ? Promise.resolve(null) : load(url, source, version));
      const observed = observe(validator, bundle);
      const issues = await validator.validate(bundle, bundleUrl, 'R4', settings);
      expect(observed.check()).toBeTypeOf('function');
      await expect(observed.check()!(patient, patientUrl)).resolves.toBeUndefined();
      expect(issues.some(issue => issue.code === 'reference-target-profile-noncompliant')).toBe(false);
    }));

    it('rechecks an unavailable profile and later completed verdict in the same callback', async () => withValidator(async (validator, settings) => {
      const { bundle, patient } = fixture(true);
      const observed = observe(validator, bundle);
      await validator.validate(bundle, bundleUrl, 'R4', settings);
      const probe = { ...patient };
      const check = observed.check();
      expect(check).toBeTypeOf('function');
      const loader = validator.getSdLoader();
      const load = loader.loadReferencedProfile.bind(loader);
      let unavailable = true;
      const reads = vi.spyOn(loader, 'loadReferencedProfile').mockImplementation((url, source, version) => url.split('|')[0] === patientUrl && unavailable
        ? Promise.resolve(null) : load(url, source, version));
      await expect(check!(probe, patientUrl)).resolves.toBeUndefined();
      unavailable = false;
      await expect(check!(probe, patientUrl)).resolves.toBe(true);
      const count = reads.mock.calls.length;
      await expect(check!(probe, patientUrl)).resolves.toBe(true);
      expect(reads).toHaveBeenCalledTimes(count + 1);
      expect(observed.evaluations.filter(resource => resource === probe)).toHaveLength(2);
    }));

    it('uses governed findings rather than suppressed raw errors to disprove conformance', async () => withValidator(async (validator, settings) => {
      const { bundle, patient, composition } = fixture(false);
      settings.advisorRules = [{ id: 'suppress-fixture-identifier', enabled: true, action: 'suppress',
        match: { code: 'structural-cardinality-min' } }];
      const observed = observe(validator, bundle);
      await validator.validate(bundle, bundleUrl, 'R4', settings);
      expect(observed.check()).toBeTypeOf('function');
      await expect(observed.check()!(patient, patientUrl)).resolves.toBe(true);
      expect(observed.verdicts).toContainEqual({ resource: composition, profile: compositionUrl, verdict: undefined });
    }));

    it('retains initiating source scope and the conformance recursion bound', async () => withValidator(async (validator, settings) => {
      const { bundle, patient } = fixture(true);
      const selected = profiles();
      const scopes: unknown[] = [];
      setProfileSource({ resolveProfile: async (url, _version, _settings, context) => {
        scopes.push(context);
        return selected.find(profile => profile.url === url) ?? null;
      } });
      const observed = observe(validator, bundle);
      await validator.validate(bundle, bundleUrl, 'R4', settings, undefined, undefined, 17, 23);
      expect(observed.check()).toBeTypeOf('function');
      expect(scopes).not.toContainEqual(expect.objectContaining({ organizationId: undefined }));
      expect(scopes).toContainEqual({ organizationId: 17, serverId: 23, fhirVersion: 'R4' });
      const limitedIssues = await validator.validate(bundle, bundleUrl, 'R4', settings, undefined, undefined, 17, 23, 5);
      expect(observed.check()).toBeTypeOf('function');
      const readsAtLimit = scopes.length;
      await expect(observed.check()!(patient, patientUrl)).resolves.toBeUndefined();
      expect(scopes).toHaveLength(readsAtLimit);
      expect(limitedIssues).toContainEqual(expect.objectContaining({
        severity: 'info', code: 'profile-conformance-incomplete',
        details: expect.objectContaining({ validationComplete: false, causes: ['profile-conformance-depth-limit'] }),
      }));
    }));
    it('accepts complete conformance and reevaluates the same content under publication policy', async () => withValidator(async (validator, settings) => {
      const { bundle, composition } = fixture(true, false);
      const observed = observe(validator, bundle);
      const issues = await validator.validate(bundle, bundleUrl, 'R4', settings);
      expect(issues.filter(issue => ['profile-unreadable', 'profile-not-found', 'profile-not-resolved'].includes(issue.code))).toEqual([]);
      expect(observed.verdicts).toContainEqual({ resource: composition, profile: compositionUrl, verdict: true });
      expect(issues.some(issue => issue.code === 'profile-slice-min-cardinality')).toBe(false);
      settings.forPublication = true;
      await validator.validate(bundle, bundleUrl, 'R4', settings);
      expect(observed.verdicts.at(-1)).toEqual({ resource: composition, profile: compositionUrl, verdict: false });
    }));

    it('does not borrow a target definition registered for R5 during R4 conformance', async () => withValidator(async (validator, settings) => {
      const { bundle, patient } = fixture(true);
      const loader = validator.getSdLoader();
      loader.clearExternalProfiles();
      for (const profile of profiles()) loader.registerExternalProfile(
        profile.url === patientUrl ? { ...profile, fhirVersion: '5.0.0' } : profile,
        profile.url === patientUrl ? 'R5' : 'R4',
      );
      const observed = observe(validator, bundle);
      const issues = await validator.validate(bundle, bundleUrl, 'R4', settings);
      expect(observed.check()).toBeTypeOf('function');
      await expect(observed.check()!(patient, patientUrl)).resolves.toBeUndefined();
      expect(issues.some(issue => issue.code === 'reference-target-profile-noncompliant')).toBe(false);
    }));

    it('pins recursive references relative to the selected declaring profile', async () => withValidator(async (validator, settings) => {
      const { bundle } = fixture(true);
      const loader = validator.getSdLoader();
      const pins = vi.spyOn(loader, 'loadReferencedProfile');
      await validator.validate(bundle, bundleUrl, 'R4', settings);
      expect(pins).toHaveBeenCalledWith(patientUrl, expect.objectContaining({
        url: compositionUrl, version: '1', fhirVersion: '4.0.1',
      }), 'R4');
    }));

    it('revalidates an incomplete known failure without treating it as completed false', async () => withValidator(async (validator, settings) => {
      const { bundle, composition } = fixture(false);
      const observed = observe(validator, bundle);
      await validator.validate(bundle, bundleUrl, 'R4', settings);
      expect(observed.check()).toBeTypeOf('function');
      const reads = vi.spyOn(validator.getSdLoader(), 'loadReferencedProfile');
      await expect(observed.check()!(composition, compositionUrl)).resolves.toBe(false);
      const count = reads.mock.calls.length;
      await expect(observed.check()!(composition, compositionUrl)).resolves.toBe(false);
      expect(reads.mock.calls.length).toBeGreaterThan(count);
    }));

    it('resolves a contained sibling for real profile slicing in the parent container', async () => withValidator(async (validator, settings) => {
      const { list, observation, definitions } = siblingProfiles();
      const parentUrl = rootUrl + 'containing-patient';
      for (const profile of [...definitions, definition(parentUrl, 'Patient', [])]) {
        validator.getSdLoader().registerExternalProfile(profile, 'R4');
      }
      const parent = { resourceType: 'Patient', id: 'parent', contained: [list, observation] };
      const resolved = observeSiblingResolver(validator, list);
      const issues = await validator.validate(parent, parentUrl, 'R4', settings);
      expect(resolved).toContain(observation);
      expect(issues.filter(issue => issue.code?.startsWith('profile-slice-'))).toEqual([]);
    }));

    it('uses the Parameters embedded resource as its own contained-reference container', async () => withValidator(async (validator, settings) => {
      const { list, observation, definitions } = siblingProfiles();
      const payload = { ...list, contained: [observation] };
      const parametersUrl = rootUrl + 'receipt-parameters';
      const envelopeUrl = rootUrl + 'parameter-envelope';
      for (const profile of [...definitions, definition(parametersUrl, 'Parameters', []), definition(envelopeUrl, 'Bundle', [])]) {
        validator.getSdLoader().registerExternalProfile(profile, 'R4');
      }
      const parameters = { resourceType: 'Parameters', id: 'parameters', meta: { profile: [parametersUrl] },
        parameter: [{ name: 'payload', resource: payload }] };
      const envelope = { resourceType: 'Bundle', type: 'collection', entry: [
        { fullUrl: 'https://example.test/fhir/Parameters/parameters', resource: parameters },
      ] };
      const resolved = observeSiblingResolver(validator, payload);
      const issues = await validator.validate(envelope, envelopeUrl, 'R4', settings);
      expect(resolved).toContain(observation);
      expect(issues.filter(issue => issue.code?.startsWith('profile-slice-'))).toEqual([]);
    }));

  });
});
