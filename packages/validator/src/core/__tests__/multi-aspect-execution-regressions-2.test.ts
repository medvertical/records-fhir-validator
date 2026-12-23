import { createDefaultEngineValidationSettings as createDefaultValidationSettings, type ValidationIssue, type EngineValidationSettings as ValidationSettings } from '@records-fhir/validation-types';
import { setImmediate } from 'node:timers/promises';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { BatchValidationAbortedError, chunkArray, deduplicateResources, groupResourcesByProfile, preloadProfiles, resetWarmupState } from '../batch-validator';
import { StructuralExecutor } from '../executors/structural-executor';
import { createMultiAspectRunner, executeSelectedAspects } from '../multi-aspect-aspect-execution';
import { appendBundleEntryValidationResults, type MultiAspectDeps } from '../multi-aspect-bundle-entry-validation';
import { buildMultiAspectValidateCallback } from '../multi-aspect-validate-callback';
import { appendMandatedProfileValidationResults, MultiAspectSessionPolicy } from '../multi-aspect-validation-session.js';
import { currentPreparedPackageBasis, notifyPreparedPackageInstalled, preparedPackageCatalog, PreparedProfileBasisChangedError } from '../package-catalog-preparation.js';
import { shouldPrepareProfileBatch } from '../profile-loader-utils.js';
import type { StructureDefinitionLoader } from '../structure-definition-loader.js';
import type { StructureDefinition } from '../structure-definition-types.js';
import { normalizeIssuesByAspect, type AspectResult, type MultiAspectValidateResult, type ValidateOneFn } from '../validation-utils';
import { RecordsValidator, validateRecordsAspects, validateRecordsBatch, type RecordsBatchValidationContext } from '../validator-engine';
import { collectSingleResourceValidationIssues, executeRecordsResourceValidation, prepareSingleResourceProfile, shouldValidateBestPractices, shouldValidateBundleEntryResources, validateBundleEntryResources, type BundleEntryValidationDeps, type RecordsSingleResourceValidationContext } from '../validator-initialization';
import { setProfileSource } from '../../persistence';
import { createValidationDependencySnapshot } from '../../validation-dependency-snapshot.js';
import { BestPracticeValidator, validateBestPractices } from '../../validators/best-practice-validator';
import type { ReferenceResolver } from '../../validators/slicing-validator.js';

describe("batch-profile-preparation-admission", () => {
  const patient = { resourceType: 'Patient', id: 'synthetic' };
  const baseProfile = 'http://hl7.org/fhir/StructureDefinition/Patient';
  const profile = 'https://example.test/StructureDefinition/Patient';

  describe('profile preparation admission', () => {
    it('keeps plain and explicitly selected versioned base profiles on the live path', () => {
      expect(shouldPrepareProfileBatch([patient])).toBe(false);
      expect(shouldPrepareProfileBatch([patient], { profileUrl: `${baseProfile}|4.0.1` })).toBe(false);
      expect(shouldPrepareProfileBatch([{ ...patient, meta: { profile: [baseProfile] } }])).toBe(false);
    });
    it('admits every declared profile, explicit selection and effective application', () => {
      expect(shouldPrepareProfileBatch([{ ...patient, meta: { profile: [baseProfile, profile] } }])).toBe(true);
      expect(shouldPrepareProfileBatch([patient], { profileUrl: profile })).toBe(true);
      expect(shouldPrepareProfileBatch([patient], { profileApplications: [[{ profileUrl: profile }]] })).toBe(true);
    });
    it('admits inferred core constraints beyond the base resource definition', () => {
      expect(shouldPrepareProfileBatch([{ resourceType: 'Observation',
        code: { coding: [{ system: 'http://loinc.org', code: '8867-4' }] } }])).toBe(true);
    });
    it('finds profile work inside Bundle entries and contained resources', () => {
      const nested = { ...patient, meta: { profile: [profile] } };
      expect(shouldPrepareProfileBatch([{ resourceType: 'Bundle', entry: [{ resource: nested }] }])).toBe(true);
      expect(shouldPrepareProfileBatch([{ ...patient, contained: [nested] }])).toBe(true);
    });
    it('does not traverse unrelated clinical objects and terminates on repeated resources', () => {
      const bundle: { resourceType: string; entry: Array<{ resource: unknown }> } = { resourceType: 'Bundle', entry: [] };
      bundle.entry.push({ resource: bundle });
      expect(shouldPrepareProfileBatch([bundle, { ...patient, unrelated: { meta: { profile: [profile] } } }])).toBe(false);
    });
  });
});

describe("batch-profile-source", () => {
  const profileUrl = 'http://hl7.org/fhir/StructureDefinition/bp';
  const resource = {
    resourceType: 'Observation',
    code: { coding: [{ system: 'http://loinc.org', code: '8480-6' }] },
    meta: { profile: [profileUrl] },
  };

  function context(selectedProfile = profileUrl): RecordsBatchValidationContext {
    const structureDef = {
      resourceType: 'StructureDefinition', url: selectedProfile, type: 'Observation',
      snapshot: { element: [{ path: 'Observation' }] },
    };
    return {
      sdLoader: {
        loadProfile: vi.fn(async () => structureDef),
        loadProfilesBatch: vi.fn(async () => new Map([[selectedProfile, structureDef]])),
        setProfileResolutionContext: vi.fn(),
      },
      profileCache: { get: vi.fn(), set: vi.fn() },
      snapshotGenerator: {},
      structuralExecutor: { validate: vi.fn(async () => [{
        aspect: 'structural', severity: 'error', code: 'structural-cardinality-min',
        message: 'Required category', path: 'Observation.category',
      }]) },
      profileExecutor: { validate: vi.fn(async () => []) },
      terminologyExecutor: { validate: vi.fn(async () => []) },
      referenceExecutor: { validate: vi.fn(async () => []) },
      invariantExecutor: { validate: vi.fn(async () => []) },
      metadataExecutor: { validate: vi.fn(async () => []) },
      customRuleExecutor: { validate: vi.fn(async () => []) },
      terminologyResourceValidator: { validate: vi.fn(() => []) },
      bestPracticeValidator: { validate: vi.fn(() => []) },
      strictMode: false,
    } as unknown as RecordsBatchValidationContext;
  }

  const options = {
    fhirVersion: 'R4' as const,
    aspects: ['structural', 'profile'] as Array<'structural' | 'profile'>,
    settings: createDefaultValidationSettings('R4'),
  };

  describe('materialized profile provenance', () => {
    it('preserves inferred and declared attribution for identical batch payloads', async () => {
      const declared = structuredClone(resource);
      const results = await validateRecordsBatch([resource, declared], {
        ...options, profileSources: ['code-inferred', 'resource-meta'],
      }, context()) as Map<unknown, MultiAspectValidateResult>;

      const inferredIssues = results.get(resource)!.aspects.flatMap(aspect => aspect.issues);
      const declaredIssues = results.get(declared)!.aspects.flatMap(aspect => aspect.issues);
      expect(inferredIssues).toContainEqual(expect.objectContaining({
        code: 'profile-code-inferred-signpost',
        details: expect.objectContaining({ profileSource: 'code-inferred' }),
      }));
      expect(inferredIssues).toContainEqual(expect.objectContaining({
        code: 'structural-cardinality-min', aspect: 'profile',
      }));
      expect(declaredIssues.some(issue => issue.code === 'profile-code-inferred-signpost')).toBe(false);
    });

    it('does not deduplicate identical resources with different applied-profile provenance', async () => {
      const declared = structuredClone(resource);
      const results = await validateRecordsBatch([resource, declared], { ...options,
        profileApplications: [[{ profileUrl, source: 'code-inferred' }], [{ profileUrl, source: 'resource-meta' }]],
      }, context()) as Map<unknown, MultiAspectValidateResult>;
      expect(results.get(resource)!.aspects.flatMap(aspect => aspect.issues)
        .some(issue => issue.code === 'profile-code-inferred-signpost')).toBe(true);
      expect(results.get(declared)!.aspects.flatMap(aspect => aspect.issues)
        .some(issue => issue.code === 'profile-code-inferred-signpost')).toBe(false);
    });

    it.each(['code-inferred', 'explicit-run'] as const)('retains %s selection in direct aspect validation', async source => {
      const result = await validateRecordsAspects(resource, {
        ...options, profileUrl, profileSources: [source],
      }, context());
      const signposts = result.aspects.flatMap(aspect => aspect.issues)
        .filter(issue => issue.code === 'profile-code-inferred-signpost');
      expect(signposts).toHaveLength(source === 'code-inferred' ? 1 : 0);
    });
  });

  describe('direct aspect profile preparation', () => {
    function readingContext(read: () => Promise<string>, afterRead?: () => void, selectedProfile?: string) {
      const dependencies = context(selectedProfile);
      const validate = dependencies.structuralExecutor.validate;
      dependencies.structuralExecutor.validate = vi.fn(async (...args) => {
        for (let i = 0; i < 3; i++) await preparedPackageCatalog('profile-file', read);
        afterRead?.();
        return validate(...args);
      });
      return dependencies;
    }

    it('shares package reads, verifies before returning and preserves all findings', async () => {
      const read = vi.fn(async () => 'profile-content');
      const dependencies = readingContext(read);
      const prepared = await validateRecordsAspects(resource, options, dependencies);
      expect(read).toHaveBeenCalledTimes(2);
      expect(currentPreparedPackageBasis()).toBeUndefined();
      const live = await validateRecordsAspects(resource, { ...options, onResourceValidated: vi.fn() }, dependencies);
      const issues = (result: MultiAspectValidateResult) => result.aspects.map(({ aspect, issues }) => ({ aspect, issues }));
      expect(issues(prepared)).toEqual(issues(live));
      expect(read).toHaveBeenCalledTimes(5);
    });

    it('reports a changed package basis and returns findings from a verified fresh attempt', async () => {
      let content = 'before';
      const read = vi.fn(async () => content);
      const result = await validateRecordsAspects(resource, options, readingContext(read, () => { content = 'after'; }));
      expect(read).toHaveBeenCalledTimes(4);
      expect(result.aspects.flatMap(aspect => aspect.issues)).toContainEqual(expect.objectContaining({
        code: 'profile-unreadable',
        details: expect.objectContaining({ validationComplete: false, reason: 'source-changed' }),
      }));
      expect(currentPreparedPackageBasis()).toBeUndefined();
    });

    it('rejects results if the profile basis also changes during the retry', async () => {
      let edition = 0;
      const read = vi.fn(async () => String(edition));
      await expect(validateRecordsAspects(resource, options, readingContext(read, () => { edition++; })))
        .rejects.toBeInstanceOf(PreparedProfileBasisChangedError);
      expect(read).toHaveBeenCalledTimes(4);
      expect(currentPreparedPackageBasis()).toBeUndefined();
    });

    it.each(['onResourceValidated', 'onEmbeddedResourceValidated'] as const)('keeps %s callers on live reads', async callback => {
      const read = vi.fn(async () => {
        expect(currentPreparedPackageBasis()).toBeUndefined();
        return 'profile-content';
      });
      await validateRecordsAspects(resource, { ...options, [callback]: vi.fn() }, readingContext(read));
      expect(read).toHaveBeenCalledTimes(3);
    });

    it('does not share prepared reads between requests', async () => {
      let content = 'first';
      const read = vi.fn(async () => content);
      await validateRecordsAspects(resource, options, readingContext(read));
      content = 'second';
      await validateRecordsAspects(resource, options, readingContext(read));
      expect(read).toHaveBeenCalledTimes(4);
    });

    it('leaves full dependency captures and base-only resources on their existing paths', async () => {
      const read = vi.fn(async () => {
        expect(currentPreparedPackageBasis()).toBeUndefined();
        return 'profile-content';
      });
      const capture = createValidationDependencySnapshot({ requireProfileLookup: false });
      await capture.run(() => validateRecordsAspects(resource, options, readingContext(read)));
      await validateRecordsAspects({ resourceType: 'Observation' }, options,
        readingContext(read, undefined, 'http://hl7.org/fhir/StructureDefinition/Observation'));
      expect(read).toHaveBeenCalledTimes(6);
    });

    it('honors cancellation during final basis verification', async () => {
      let stopped = false;
      let reads = 0;
      const read = async () => { if (++reads === 2) stopped = true; return 'profile-content'; };
      await expect(validateRecordsAspects(resource, { ...options, shouldStop: () => stopped }, readingContext(read)))
        .rejects.toBeInstanceOf(BatchValidationAbortedError);
      expect(currentPreparedPackageBasis()).toBeUndefined();
    });

    it('retries cleanly without a profile-unreadable warning when auto-download installs a package', async () => {
      let installed = false;
      const read = vi.fn(async () => (installed ? 'installed-pkg' : 'empty-dir'));
      const result = await validateRecordsAspects(resource, options, readingContext(read, () => {
        if (!installed) {
          installed = true;
          notifyPreparedPackageInstalled();
        }
      }));
      expect(read).toHaveBeenCalledTimes(3);
      expect(result.aspects.flatMap(aspect => aspect.issues).some(issue => issue.code === 'profile-unreadable')).toBe(false);
      expect(currentPreparedPackageBasis()).toBeUndefined();
    });
  });
});

describe("batch-utils", () => {
  // ============================================================================
  // deduplicateResources
  // ============================================================================

  describe('deduplicateResources', () => {
    it('keeps identical payloads separate when profile selection changes their findings', () => {
      const resource = { resourceType: 'Observation', meta: { profile: ['http://hl7.org/fhir/StructureDefinition/bp'] } };
      const resources = [resource, structuredClone(resource), structuredClone(resource)];
      const { unique } = deduplicateResources(resources, ['code-inferred', 'resource-meta', 'code-inferred']);
      expect(unique).toEqual(resources.slice(0, 2));
      expect(unique[1]).toBe(resources[1]);
    });
    it('returns a single unique for a list with no duplicates', () => {
      const resources = [
        { resourceType: 'Patient', id: '1' },
        { resourceType: 'Patient', id: '2' },
      ];

      const { unique, duplicateMap } = deduplicateResources(resources);

      expect(unique).toHaveLength(2);
      expect(duplicateMap.size).toBe(2);
    });

    it('deduplicates identical objects (same JSON content)', () => {
      const r1 = { resourceType: 'Patient', id: '1', name: [{ family: 'Smith' }] };
      const r2 = { resourceType: 'Patient', id: '1', name: [{ family: 'Smith' }] };

      const { unique, duplicateMap } = deduplicateResources([r1, r2]);

      expect(unique).toHaveLength(1);
      // Both originals land in the same hash bucket
      expect(Array.from(duplicateMap.values())[0]).toHaveLength(2);
    });

    it('returns first occurrence as the canonical unique', () => {
      const first = { resourceType: 'Patient', id: 'A' };
      const second = { resourceType: 'Patient', id: 'A' };

      const { unique } = deduplicateResources([first, second]);

      expect(unique[0]).toBe(first);
    });

    it('handles an empty array', () => {
      const { unique, duplicateMap } = deduplicateResources([]);

      expect(unique).toHaveLength(0);
      expect(duplicateMap.size).toBe(0);
    });

    it('treats objects with different property order as identical', () => {
      const r1 = { id: '1', resourceType: 'Patient' };
      const r2 = { resourceType: 'Patient', id: '1' };

      const { unique } = deduplicateResources([r1, r2]);

      expect(unique).toHaveLength(1);
    });

    it('handles cyclic object graphs without crashing the batch boundary', () => {
      const resource: Record<string, unknown> = { resourceType: 'Patient', id: '1' };
      resource.self = resource;

      expect(deduplicateResources([resource]).unique).toEqual([resource]);
    });

    it('returns all resources as unique when none are duplicates', () => {
      const resources = [
        { resourceType: 'Patient', id: '1' },
        { resourceType: 'Observation', id: '2' },
        { resourceType: 'Condition', id: '3' },
      ];

      const { unique } = deduplicateResources(resources);

      expect(unique).toHaveLength(3);
    });
  });

  // ============================================================================
  // groupResourcesByProfile
  // ============================================================================

  describe('groupResourcesByProfile', () => {
    it('groups by explicit profileUrl when provided', () => {
      const resources = [
        { resourceType: 'Patient', id: '1' },
        { resourceType: 'Patient', id: '2' },
      ];

      const groups = groupResourcesByProfile(resources, 'http://example.org/Patient');

      expect(groups.size).toBe(1);
      expect(groups.get('http://example.org/Patient')).toHaveLength(2);
    });

    it('groups by meta.profile[0] when no explicit url', () => {
      const resources = [
        {
          resourceType: 'Patient',
          meta: { profile: ['http://example.org/Patient'] },
        },
        {
          resourceType: 'Patient',
          meta: { profile: ['http://example.org/OtherPatient'] },
        },
      ];

      const groups = groupResourcesByProfile(resources);

      expect(groups.size).toBe(2);
      expect(groups.get('http://example.org/Patient')).toHaveLength(1);
      expect(groups.get('http://example.org/OtherPatient')).toHaveLength(1);
    });

    it('groups by a scalar meta.profile canonical without using its first character', () => {
      const canonical = 'http://example.org/ScalarPatient';
      const resource = {
        resourceType: 'Patient',
        meta: { profile: canonical },
      };

      const groups = groupResourcesByProfile([resource]);

      expect(groups.get(canonical)).toEqual([resource]);
      expect(groups.has(canonical[0])).toBe(false);
    });

    it('falls back to base FHIR definition when no meta.profile declared', () => {
      const resource = { resourceType: 'Observation', id: 'obs1' };

      const groups = groupResourcesByProfile([resource]);

      const expectedUrl = 'http://hl7.org/fhir/StructureDefinition/Observation';
      expect(groups.get(expectedUrl)).toHaveLength(1);
    });

    it('puts resources with same profile URL in the same group', () => {
      const profileUrl = 'http://example.org/MyProfile';
      const resources = [
        { resourceType: 'Patient', id: '1', meta: { profile: [profileUrl] } },
        { resourceType: 'Patient', id: '2', meta: { profile: [profileUrl] } },
        { resourceType: 'Patient', id: '3', meta: { profile: [profileUrl] } },
      ];

      const groups = groupResourcesByProfile(resources);

      expect(groups.get(profileUrl)).toHaveLength(3);
    });

    it('handles empty resource list', () => {
      const groups = groupResourcesByProfile([]);
      expect(groups.size).toBe(0);
    });

    it('explicit profileUrl overrides meta.profile', () => {
      const resource = {
        resourceType: 'Patient',
        meta: { profile: ['http://example.org/OtherProfile'] },
      };

      const groups = groupResourcesByProfile([resource], 'http://example.org/ExplicitProfile');

      expect(groups.has('http://example.org/OtherProfile')).toBe(false);
      expect(groups.get('http://example.org/ExplicitProfile')).toHaveLength(1);
    });
  });

  // ============================================================================
  // chunkArray
  // ============================================================================

  describe('chunkArray', () => {
    it('splits array into equal-sized chunks', () => {
      const chunks = chunkArray([1, 2, 3, 4, 5, 6], 2);

      expect(chunks).toHaveLength(3);
      expect(chunks[0]).toEqual([1, 2]);
      expect(chunks[1]).toEqual([3, 4]);
      expect(chunks[2]).toEqual([5, 6]);
    });

    it('last chunk contains remaining items when not evenly divisible', () => {
      const chunks = chunkArray([1, 2, 3, 4, 5], 3);

      expect(chunks).toHaveLength(2);
      expect(chunks[0]).toEqual([1, 2, 3]);
      expect(chunks[1]).toEqual([4, 5]);
    });

    it('returns single chunk when chunkSize >= array length', () => {
      const chunks = chunkArray([1, 2, 3], 10);

      expect(chunks).toHaveLength(1);
      expect(chunks[0]).toEqual([1, 2, 3]);
    });

    it('returns empty array for empty input', () => {
      const chunks = chunkArray([], 5);
      expect(chunks).toHaveLength(0);
    });

    it('handles chunk size of 1', () => {
      const chunks = chunkArray(['a', 'b', 'c'], 1);

      expect(chunks).toHaveLength(3);
      expect(chunks[0]).toEqual(['a']);
      expect(chunks[1]).toEqual(['b']);
      expect(chunks[2]).toEqual(['c']);
    });
  });

  // ============================================================================
  // resetWarmupState
  // ============================================================================

  describe('resetWarmupState', () => {
    beforeEach(() => {
      resetWarmupState();
    });

    it('is callable without errors', () => {
      expect(() => resetWarmupState()).not.toThrow();
    });

    it('can be called multiple times', () => {
      resetWarmupState();
      resetWarmupState();
      expect(true).toBe(true); // No exception thrown
    });
  });

  // ============================================================================
  // preloadProfiles
  // ============================================================================

  describe('preloadProfiles', () => {
    beforeEach(() => {
      resetWarmupState();
    });

    afterEach(() => {
      setProfileSource({});
    });

    it('passes explicit canonical versions to the profile resolver', async () => {
      const resolveProfile = vi.fn().mockResolvedValue({
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/Profile',
        version: '1.1.0',
        fhirVersion: '4.0.1',
        type: 'Patient',
        snapshot: { element: [{ id: 'Patient', path: 'Patient' }] },
      });

      setProfileSource({ resolveProfile });

      const sdLoader = {
        loadProfilesBatch: vi.fn().mockResolvedValue(new Map()),
        cacheProfile: vi.fn(),
      };
      const profileCache = {
        get: vi.fn(),
        set: vi.fn(),
      };
      const snapshotGenerator = {
        generateSnapshot: vi.fn(),
      };

      await preloadProfiles(
        sdLoader as any,
        profileCache as any,
        snapshotGenerator as any,
        ['http://example.org/StructureDefinition/Profile|1.1.0'],
        'R4',
      );

      expect(resolveProfile).toHaveBeenCalledWith(
        'http://example.org/StructureDefinition/Profile',
        '1.1.0',
        undefined,
        undefined,
      );
      expect(sdLoader.cacheProfile).toHaveBeenCalledWith(
        'http://example.org/StructureDefinition/Profile|1.1.0',
        expect.objectContaining({ version: '1.1.0' }),
        'R4',
      );
    });

    it('re-resolves tenant profiles instead of trusting an unscoped loader hit', async () => {
      const canonical = 'http://hl7.org/fhir/us/core/StructureDefinition/us-core-body-height';
      const globalProfile = {
        resourceType: 'StructureDefinition',
        url: canonical,
        version: '8.0.0',
        snapshot: { element: [{ path: 'Observation' }] },
      };
      const organizationProfile = { ...globalProfile, version: '7.0.0' };
      const resolveProfile = vi.fn().mockResolvedValue(organizationProfile);
      setProfileSource({ resolveProfile });
      const sdLoader = {
        loadProfilesBatch: vi.fn().mockResolvedValue(new Map([[canonical, globalProfile]])),
        cacheProfile: vi.fn(),
      };

      await preloadProfiles(
        sdLoader as any,
        { get: vi.fn(), set: vi.fn() } as any,
        { generateSnapshot: vi.fn() } as any,
        [canonical],
        'R4',
        undefined,
        { packageDownload: { autoDownload: true } },
        { organizationId: 17 },
      );

      expect(resolveProfile).toHaveBeenCalledWith(
        canonical,
        undefined,
        expect.objectContaining({ packageDownload: { autoDownload: true } }),
        { organizationId: 17, fhirVersion: 'R4' },
      );
      expect(sdLoader.cacheProfile).toHaveBeenCalledWith(
        canonical,
        organizationProfile,
        'R4',
      );
    });
  });
});

describe("multi-aspect-best-practice-parity", () => {
  // identifier + name present so only the narrative recommendation fires
  const narrativelessPatient = {
    resourceType: 'Patient',
    id: 'patient-1',
    identifier: [{ system: 'urn:example', value: '123' }],
    name: [{ family: 'Tester' }],
  };

  /** Code+severity is the surface both execution paths must agree on. */
  function signature(issues: ValidationIssue[]): string[] {
    return issues.map(issue => `${issue.code}:${issue.severity}`).sort();
  }

  /** The shared mapping the server single-aspect fallback also calls. */
  function sharedHelperIssues(settings: ValidationSettings | undefined): ValidationIssue[] {
    return validateBestPractices(new BestPracticeValidator(), {
      resource: narrativelessPatient,
      resourceType: 'Patient',
      profileUrl: 'http://hl7.org/fhir/StructureDefinition/Patient',
    }, settings);
  }

  /**
   * Drives the REAL structural aspect (executeSelectedAspects behind the session
   * policy runner) with a stubbed structural executor, so every issue collected
   * here originates from the best-practice branch.
   */
  async function runMultiAspectStructural(
    settings: ValidationSettings | undefined,
  ): Promise<AspectResult | undefined> {
    const profileUrl = 'http://hl7.org/fhir/StructureDefinition/Patient';
    const collectedAspects: AspectResult[] = [];
    const throwIfStopped = (): void => {};
    const runAspect = new MultiAspectSessionPolicy(settings).createRunner({
      collectedAspects,
      fhirVersion: 'R4',
      profileUrl,
      throwIfStopped,
    });
    await executeSelectedAspects({
      deps: {
        structuralExecutor: { validate: vi.fn().mockResolvedValue([]) },
        bestPracticeValidator: new BestPracticeValidator(),
      } as unknown as MultiAspectDeps,
      selectedAspects: new Set(['structural']),
      settings,
      profileSourceContext: {},
      profileFallbackIssue: null,
      runCustomRules: false,
      context: {
        resource: narrativelessPatient,
        resourceType: 'Patient',
        profileUrl,
        fhirVersion: 'R4',
        structureDef: { resourceType: 'StructureDefinition' },
        strictMode: false,
        settings,
      } as Parameters<typeof executeSelectedAspects>[0]['context'],
      collectedAspects,
      runAspect,
      validateOne: vi.fn(),
      targetProfileValidator: {} as Parameters<typeof executeSelectedAspects>[0]['targetProfileValidator'],
      recursionDepth: 0,
      throwIfStopped,
      sdFHIRPathExecutor: {} as Parameters<typeof executeSelectedAspects>[0]['sdFHIRPathExecutor'],
    });
    return collectedAspects.find(aspect => aspect.aspect === 'structural');
  }

  describe('multi-aspect structural best-practice parity with the shared mapping', () => {
    // The reference validator reports dom-6 as a warning; Records does on request.
    it('emits dom-6 at information for default settings, and at warning on request', async () => {
      for (const [settings, severity] of [
        [{ aspects: {} } as ValidationSettings, 'information'],
        [{ aspects: {}, bestPracticeSeverity: 'warning' } as ValidationSettings, 'warning'],
      ] as const) {
        const structural = await runMultiAspectStructural(settings);

        expect(signature(structural?.issues ?? [])).toEqual(signature(sharedHelperIssues(settings)));
        expect(structural?.issues.find(issue => issue.code === 'dom-6')?.severity).toBe(severity);
      }
    });

    it('emits dom-6 at warning for bestPracticeSeverity=warning', async () => {
      const settings = { aspects: {}, bestPracticeSeverity: 'warning' } as ValidationSettings;

      const structural = await runMultiAspectStructural(settings);

      expect(signature(structural?.issues ?? [])).toEqual(signature(sharedHelperIssues(settings)));
      expect(structural?.issues.find(issue => issue.code === 'dom-6')?.severity).toBe('warning');
    });

    it('suppresses best-practice findings for enableBestPracticeChecks=false', async () => {
      const settings = { aspects: {}, enableBestPracticeChecks: false } as ValidationSettings;

      const structural = await runMultiAspectStructural(settings);

      expect(sharedHelperIssues(settings)).toHaveLength(0);
      expect(structural?.issues).toHaveLength(0);
    });
  });
});

describe("multi-aspect-bundle-entry-policy", () => {
  function deps() {
    return {
      sdLoader: {},
      snapshotGenerator: {},
      profileCache: {},
      structuralExecutor: { validate: vi.fn().mockResolvedValue([]) },
      profileExecutor: { validate: vi.fn().mockResolvedValue([]) },
      terminologyExecutor: { validate: vi.fn().mockResolvedValue([]) },
      referenceExecutor: { validate: vi.fn().mockResolvedValue([]) },
      invariantExecutor: { validate: vi.fn().mockResolvedValue([]) },
      customRuleExecutor: { validate: vi.fn().mockResolvedValue([]) },
      metadataExecutor: { validate: vi.fn().mockResolvedValue([]) },
      bestPracticeValidator: { validate: vi.fn().mockReturnValue([]) },
      strictMode: false,
    } as any;
  }

  function bundle() {
    return {
      resourceType: 'Bundle',
      type: 'collection',
      entry: [{ resource: { resourceType: 'Patient', id: 'p1' } }],
    };
  }

  async function loadCallbackWithAppendMock(appendBundleEntryValidationResults: ReturnType<typeof vi.fn>) {
    vi.resetModules();
    vi.doMock('../multi-aspect-bundle-entry-validation', async () => {
      const actual = await vi.importActual<typeof import('../multi-aspect-bundle-entry-validation')>('../multi-aspect-bundle-entry-validation');
      return { ...actual, appendBundleEntryValidationResults };
    });
    vi.doMock('../profile-loader-utils', async () => {
      const actual = await vi.importActual<typeof import('../profile-loader-utils')>('../profile-loader-utils');
      return {
        ...actual,
        loadProfileOrBase: vi.fn().mockResolvedValue({
          structureDef: {
            resourceType: 'StructureDefinition',
            url: 'http://hl7.org/fhir/StructureDefinition/Bundle',
            type: 'Bundle',
            snapshot: { element: [] },
          },
          declaredProfileUrl: 'http://hl7.org/fhir/StructureDefinition/Bundle',
          usedBaseFallback: false,
        }),
      };
    });

    const { buildMultiAspectValidateCallback } = await import('../multi-aspect-validate-callback');
    return buildMultiAspectValidateCallback;
  }

  describe('multi-aspect Bundle entry validation policy', () => {
    it('appends Bundle entry validation results by default', async () => {
      const appendBundleEntryValidationResults = vi.fn().mockResolvedValue(undefined);
      const buildMultiAspectValidateCallback = await loadCallbackWithAppendMock(appendBundleEntryValidationResults);
      const validate = buildMultiAspectValidateCallback(deps(), ['structural'], {}, undefined);

      await validate(bundle(), 'http://hl7.org/fhir/StructureDefinition/Bundle', 'R4');

      expect(appendBundleEntryValidationResults).toHaveBeenCalledOnce();
    });

    it('skips Bundle entry validation when disabled by settings', async () => {
      const appendBundleEntryValidationResults = vi.fn().mockResolvedValue(undefined);
      const buildMultiAspectValidateCallback = await loadCallbackWithAppendMock(appendBundleEntryValidationResults);
      const validate = buildMultiAspectValidateCallback(
        deps(),
        ['structural'],
        { recursiveReferenceValidation: { validateBundleEntries: false } },
        undefined,
      );

      await validate(bundle(), 'http://hl7.org/fhir/StructureDefinition/Bundle', 'R4');

      expect(appendBundleEntryValidationResults).not.toHaveBeenCalled();
    });
  });
});

describe("multi-aspect-custom-rules", () => {
  const PATIENT_PROFILE = 'http://hl7.org/fhir/StructureDefinition/Patient';

  function createPatientStructureDefinition(): StructureDefinition {
    return {
      resourceType: 'StructureDefinition',
      url: PATIENT_PROFILE,
      name: 'Patient',
      status: 'active',
      kind: 'resource',
      type: 'Patient',
      snapshot: {
        element: [
          { id: 'Patient', path: 'Patient', min: 0, max: '*' },
        ],
      },
    } as StructureDefinition;
  }

  function createDeps(customRuleValidate = vi.fn().mockResolvedValue([])) {
    const structureDef = createPatientStructureDefinition();
    const cache = new Map<string, unknown>();

    return {
      sdLoader: {
        loadProfile: vi.fn().mockResolvedValue(structureDef),
      },
      snapshotGenerator: {
        generateSnapshot: vi.fn(),
      },
      profileCache: {
        get: vi.fn((key: string) => cache.get(key)),
        set: vi.fn((key: string, value: unknown) => {
          cache.set(key, value);
        }),
      },
      structuralExecutor: { validate: vi.fn().mockResolvedValue([]) },
      profileExecutor: { validate: vi.fn().mockResolvedValue([]) },
      terminologyExecutor: { validate: vi.fn().mockResolvedValue([]) },
      referenceExecutor: { validate: vi.fn().mockResolvedValue([]) },
      invariantExecutor: { validate: vi.fn().mockResolvedValue([]) },
      customRuleExecutor: { validate: customRuleValidate },
      metadataExecutor: { validate: vi.fn().mockResolvedValue([]) },
      bestPracticeValidator: { validate: vi.fn().mockReturnValue([]) },
      strictMode: false,
    };
  }

  describe('multi-aspect custom rule execution', () => {
    it.each([{ autoApplyCustomRules: false, aspects: {} }, { aspects: {} }, undefined])('does not call the custom rule source without explicit auto-apply: %s', async settings => {
      const customRuleValidate = vi.fn().mockResolvedValue([]);
      const deps = createDeps(customRuleValidate);
      const validate = buildMultiAspectValidateCallback(
        deps as never,
        ['custom_rule', 'metadata'],
        settings,
        1,
      );

      const result = await validate({ resourceType: 'Patient', id: 'p1' }, PATIENT_PROFILE, 'R4');

      expect(result.aspects.find(aspect => aspect.aspect === 'custom_rule')).toMatchObject({ issues: [], evidenceIssues: [], isValid: true });
      expect(customRuleValidate).not.toHaveBeenCalled();
    });

    it('calls custom rules when auto-apply is enabled', async () => {
      const customRuleValidate = vi.fn().mockResolvedValue([]);
      const deps = createDeps(customRuleValidate);
      const validate = buildMultiAspectValidateCallback(
        deps as never,
        ['custom_rule', 'metadata'],
        { autoApplyCustomRules: true, aspects: {} },
        7,
      );

      await validate({ resourceType: 'Patient', id: 'p1' }, PATIENT_PROFILE, 'R4');

      expect(customRuleValidate).toHaveBeenCalledWith(expect.objectContaining({
        organizationId: 7,
        resource: expect.objectContaining({ resourceType: 'Patient' }),
      }));
    });
  });
});

describe("multi-aspect-evidence-buckets", () => {
  const structuralIssue = { aspect: 'structural' as const, severity: 'error' as const,
    rawSeverity: 'error' as const, message: 'Constraint', code: 'ref-1-violation', path: 'Patient.reference' };

  describe('multi-aspect semantic evidence ownership', () => {
    it('rebuckets suppressed raw evidence even when no visible finding survives', () => {
      const suppressed = { ...structuralIssue, disposition: 'suppressed' as const };
      const result = normalizeIssuesByAspect([{ aspect: 'profile', issues: [], evidenceIssues: [suppressed],
        validationTime: 1, isValid: true }]);
      expect(result.find(entry => entry.aspect === 'profile')?.evidenceIssues).toEqual([]);
      expect(result.find(entry => entry.aspect === 'structural')).toMatchObject({
        issues: [], evidenceIssues: [suppressed], isValid: true,
      });
    });

    it('caps a structural finding produced by profile with structural policy', async () => {
      const policy = new MultiAspectSessionPolicy({
        validationStrictness: 'standard', aspects: { structural: { severity: 'warning' }, profile: { severity: 'information' } },
        advisorRules: [{ id: 'suppress-ref', enabled: true, action: 'suppress', match: { code: 'ref-1-violation' } }],
      } as ValidationSettings);
      const collectedAspects: AspectResult[] = [];
      const run = policy.createRunner({ collectedAspects, fhirVersion: 'R4', profileUrl: 'http://example.test/Profile', throwIfStopped() {} });
      await run('profile', async () => [structuralIssue]);
      const result = normalizeIssuesByAspect(collectedAspects);
      expect(result.find(entry => entry.aspect === 'structural')?.evidenceIssues).toEqual([
        expect.objectContaining({ severity: 'warning', rawSeverity: 'error', disposition: 'suppressed',
          advisoryApplications: [expect.objectContaining({ ruleId: 'suppress-ref' })] }),
      ]);
    });
  });
});

describe("multi-aspect-execution-drain", () => {
  function deferred() {
    let resolve!: (issues: ValidationIssue[]) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<ValidationIssue[]>((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
  }

  function executionOptions(deps: MultiAspectDeps, aspects: string[]) {
    const collectedAspects: AspectResult[] = [];
    const context = { resource: { resourceType: 'Patient' }, resourceType: 'Patient',
      profileUrl: 'http://hl7.org/fhir/StructureDefinition/Patient', fhirVersion: 'R4' as const,
      structureDef: { resourceType: 'StructureDefinition' as const, type: 'Patient' },
      strictMode: false, settings: undefined };
    const policy = new MultiAspectSessionPolicy(undefined);
    return {
      deps, selectedAspects: new Set(aspects), context, collectedAspects,
      profileSourceContext: { fhirVersion: 'R4' as const }, profileFallbackIssue: null,
      runCustomRules: true, recursionDepth: 0, throwIfStopped() {},
      runAspect: policy.createRunner({ collectedAspects, fhirVersion: 'R4',
        profileUrl: context.profileUrl, throwIfStopped() {} }),
      validateOne: vi.fn(), targetProfileValidator: {} as never, sdFHIRPathExecutor: {} as never,
    } as Parameters<typeof executeSelectedAspects>[0];
  }

  describe('multi-aspect admitted work drainage', () => {
    it('starts reference reads during profile validation but publishes them after the prerequisite', async () => {
      const profile = deferred();
      const reference = deferred();
      const referenceExecutor = vi.fn(() => reference.promise);
      const deps = {
        sdLoader: {},
        profileExecutor: { validate: vi.fn(() => profile.promise) },
        terminologyExecutor: { getFHIRPathTerminologyResolver: () => undefined },
        referenceExecutor: { validate: referenceExecutor },
        invariantExecutor: { validate: vi.fn(async () => []) },
      } as unknown as MultiAspectDeps;
      const options = executionOptions(deps, ['profile', 'reference', 'invariant']);
      options.skipTargetProfileConformance = true;

      const execution = executeSelectedAspects(options);
      expect(referenceExecutor).toHaveBeenCalledOnce();
      reference.resolve([]);
      await setImmediate();
      expect(options.collectedAspects.map(aspect => aspect.aspect)).not.toContain('reference');

      profile.resolve([]);
      await execution;
      expect(options.collectedAspects.map(aspect => aspect.aspect).sort()).toEqual(['invariant', 'profile', 'reference']);
    });

    it('drains an early reference read when the profile prerequisite is aborted', async () => {
      const profile = deferred();
      const reference = deferred();
      const deps = {
        sdLoader: {},
        profileExecutor: { validate: () => profile.promise },
        terminologyExecutor: { getFHIRPathTerminologyResolver: () => undefined },
        referenceExecutor: { validate: () => reference.promise },
        invariantExecutor: { validate: vi.fn(async () => []) },
      } as unknown as MultiAspectDeps;
      const options = executionOptions(deps, ['profile', 'reference', 'invariant']);
      options.skipTargetProfileConformance = true;
      let settled = false;
      const execution = executeSelectedAspects(options);
      void execution.finally(() => { settled = true; }).catch(() => undefined);

      profile.reject(new BatchValidationAbortedError());
      await setImmediate();
      expect(settled).toBe(false);
      reference.resolve([]);
      await expect(execution).rejects.toBeInstanceOf(BatchValidationAbortedError);
    });

    it('routes an early reference failure through the existing aspect policy', async () => {
      const profile = deferred();
      const reference = deferred();
      const deps = {
        sdLoader: {},
        profileExecutor: { validate: () => profile.promise },
        terminologyExecutor: { getFHIRPathTerminologyResolver: () => undefined },
        referenceExecutor: { validate: () => reference.promise },
        invariantExecutor: { validate: vi.fn(async () => []) },
      } as unknown as MultiAspectDeps;
      const options = executionOptions(deps, ['profile', 'reference', 'invariant']);
      options.skipTargetProfileConformance = true;
      const execution = executeSelectedAspects(options);

      reference.reject(new Error('read failed'));
      await setImmediate();
      expect(options.collectedAspects.map(aspect => aspect.aspect)).not.toContain('reference');
      profile.resolve([]);
      await execution;
      expect(options.collectedAspects.find(aspect => aspect.aspect === 'reference')?.issues)
        .toEqual([expect.objectContaining({ code: 'internal-error' })]);
    });

    it('routes a synchronous early reference failure through the existing aspect policy', async () => {
      const profile = deferred();
      const deps = {
        sdLoader: {},
        profileExecutor: { validate: () => profile.promise },
        terminologyExecutor: { getFHIRPathTerminologyResolver: () => undefined },
        referenceExecutor: { validate: () => { throw new Error('read failed immediately'); } },
        invariantExecutor: { validate: vi.fn(async () => []) },
      } as unknown as MultiAspectDeps;
      const options = executionOptions(deps, ['profile', 'reference', 'invariant']);
      options.skipTargetProfileConformance = true;
      const execution = executeSelectedAspects(options);

      expect(options.collectedAspects.map(aspect => aspect.aspect)).not.toContain('reference');
      profile.resolve([]);
      await execution;
      expect(options.collectedAspects.find(aspect => aspect.aspect === 'reference')?.issues)
        .toEqual([expect.objectContaining({ code: 'internal-error' })]);
    });

    it.each(['before-invariant', 'parallel'] as const)(
      'retains the resource until a sibling settles after %s cancellation', async phase => {
        const failing = deferred();
        const sibling = deferred();
        const invariant = vi.fn(async () => []);
        const firstExecutor = vi.fn(() => failing.promise);
        const siblingExecutor = vi.fn(() => sibling.promise);
        const deps = phase === 'before-invariant'
          ? { sdLoader: {}, profileExecutor: { validate: firstExecutor }, terminologyExecutor: { validate: siblingExecutor },
            terminologyResourceValidator: { validate: () => [] }, invariantExecutor: { validate: invariant } }
          : { referenceExecutor: { validate: firstExecutor }, customRuleExecutor: { validate: siblingExecutor } };
        const aspects = phase === 'before-invariant'
          ? ['profile', 'terminology', 'invariant'] : ['reference', 'custom_rule'];
        let settled = false;
        const execution = executeSelectedAspects(executionOptions(deps as unknown as MultiAspectDeps, aspects));
        const observed = execution.then(() => { settled = true; }, () => { settled = true; });
        expect(firstExecutor).toHaveBeenCalledOnce();
        expect(siblingExecutor).toHaveBeenCalledOnce();

        failing.reject(new BatchValidationAbortedError());
        await setImmediate();
        const releasedBeforeSibling = settled;
        sibling.resolve([]);
        await expect(execution).rejects.toBeInstanceOf(BatchValidationAbortedError);
        await observed;

        expect(releasedBeforeSibling).toBe(false);
        expect(invariant).not.toHaveBeenCalled();
      },
    );
  });
});

describe("multi-aspect-mandated-profile", () => {
  const systolicObservation = {
    resourceType: 'Observation',
    status: 'final',
    meta: { profile: ['http://hl7.org/fhir/StructureDefinition/vitalsigns'] },
    code: { coding: [{ system: 'http://loinc.org', code: '8480-6' }] },
    valueQuantity: { value: 133, unit: 'mm[Hg]', system: 'http://unitsofmeasure.org', code: 'mm[Hg]' },
  };

  function aspect(issues: AspectResult['issues']): AspectResult {
    return { aspect: 'structural', issues, validationTime: 0, isValid: issues.length === 0 };
  }

  describe('mandated profile validation', () => {
    it('preserves governed warnings and suppressed evidence without reapplying policy', async () => {
      const warning = { severity: 'warning' as const, rawSeverity: 'error' as const,
        code: 'structural-cardinality-min', path: 'Observation.component', message: 'Missing components',
        aspect: 'structural' as const };
      const suppressed = { ...warning, path: 'Observation.category', disposition: 'suppressed' as const };
      const collected: AspectResult[] = [{ ...aspect([]), evidenceIssues: [] }];
      const containing = { resourceType: 'Patient' };
      const validate = vi.fn(async () => ({ isValid: true, aspects: [{
        ...aspect([warning]), isValid: true, evidenceIssues: [warning, suppressed],
      }] }));

      await appendMandatedProfileValidationResults(systolicObservation, 'urn:declared', 'R4', 0,
        validate, collected, undefined, undefined, containing);

      expect(collected[0].issues).toMatchObject([{ severity: 'warning', rawSeverity: 'error' }]);
      expect(collected[0].evidenceIssues).toMatchObject([warning, suppressed]);
      expect(collected[0].isValid).toBe(true);
      expect(validate).toHaveBeenCalledWith(systolicObservation,
        'http://hl7.org/fhir/StructureDefinition/bp', 'R4', 0, undefined, true, containing, true);
    });

    it('keeps an audit-only finding when the mandated result was suppressed', async () => {
      const suppressed = { severity: 'error' as const, rawSeverity: 'error' as const,
        code: 'structural-cardinality-min', path: 'Observation.component', message: 'Missing components',
        aspect: 'structural' as const, disposition: 'suppressed' as const };
      const collected: AspectResult[] = [];
      await appendMandatedProfileValidationResults(systolicObservation, 'urn:declared', 'R4', 0,
        async () => ({ isValid: true, aspects: [{ ...aspect([]), evidenceIssues: [suppressed] }] }),
        collected, undefined, undefined);
      expect(collected[0].issues).toEqual([]);
      expect(collected[0].evidenceIssues).toMatchObject([suppressed]);
      expect(collected[0].isValid).toBe(true);
    });

    it('does not turn a failed mandated-profile evaluation into successful validation', async () => {
      const failure = new Error('validator unavailable');
      await expect(appendMandatedProfileValidationResults(systolicObservation, 'urn:declared', 'R4', 0,
        async () => { throw failure; }, [], undefined, undefined)).rejects.toBe(failure);
    });

    it('validates a vital-sign Observation against the profile its code mandates', async () => {
      const seen: string[] = [];
      const collected: AspectResult[] = [aspect([])];
      await appendMandatedProfileValidationResults(
        systolicObservation,
        'http://hl7.org/fhir/StructureDefinition/vitalsigns',
        'R4',
        0,
        async (_resource, profileUrl) => {
          seen.push(profileUrl);
          return {
            isValid: false,
            aspects: [aspect([{
              severity: 'error', code: 'structural-cardinality-min', path: 'Observation.component',
              message: 'Element Observation.component has too few values: expected at least 2, found 0',
              aspect: 'structural',
            } as never])],
          } as MultiAspectValidateResult;
        },
        collected,
        undefined,
        undefined,
      );
      expect(seen).toEqual(['http://hl7.org/fhir/StructureDefinition/bp']);
      expect(collected[0].issues.map(issue => issue.code)).toEqual(['structural-cardinality-min']);
      expect(collected[0].isValid).toBe(false);
    });

    it('does not run a second pass when the applied profile is the mandated one', async () => {
      const seen: string[] = [];
      await appendMandatedProfileValidationResults(
        systolicObservation,
        'http://hl7.org/fhir/StructureDefinition/bp|4.0.1',
        'R4',
        0,
        async (_resource, profileUrl) => {
          seen.push(profileUrl);
          return { isValid: true, aspects: [] } as MultiAspectValidateResult;
        },
        [],
        undefined,
        undefined,
      );
      expect(seen).toEqual([]);
    });

    it('keeps a finding the declared pass already made out of the merge', async () => {
      const duplicate = {
        severity: 'error', code: 'terminology-code-invalid', path: 'Observation.valueQuantity.code',
        message: "Invalid UCUM code 'x'", aspect: 'terminology',
      } as never;
      const collected: AspectResult[] = [aspect([duplicate])];
      await appendMandatedProfileValidationResults(
        systolicObservation,
        'http://hl7.org/fhir/StructureDefinition/vitalsigns',
        'R4',
        0,
        async () => ({ isValid: false, aspects: [aspect([duplicate])] }) as MultiAspectValidateResult,
        collected,
        undefined,
        undefined,
      );
      expect(collected[0].issues).toHaveLength(1);
    });

    // Finland's kanta-document-metadata-profile imposes the agent roles of
    // kanta-document-other-metadata-profile on the Provenance declaring it.
    it('validates a resource against the profiles its applied profile imposes', async () => {
      const FI = 'https://hl7.fi/fhir/finnish-base-profiles/StructureDefinition/';
      const provenance = { resourceType: 'Provenance', agent: [{ who: { display: 'Pirkanmaa' } }] };
      const applied = { extension: [
        { url: 'http://hl7.org/fhir/StructureDefinition/structuredefinition-imposeProfile', valueCanonical: `${FI}kanta-document-other-metadata-profile` },
        { url: 'http://hl7.org/fhir/StructureDefinition/structuredefinition-imposeProfile', valueCanonical: `${FI}kanta-document-metadata-profile` },
      ] };
      const seen: string[] = [];
      const collected: AspectResult[] = [aspect([])];

      await appendMandatedProfileValidationResults(provenance, `${FI}kanta-document-metadata-profile`, 'R4', 0,
        async (_resource, profileUrl) => {
          seen.push(profileUrl);
          return { isValid: false, aspects: [aspect([{
            severity: 'error', code: 'structural-cardinality-min', path: 'Provenance.agent[0].role',
            message: 'Element Provenance.agent[0].role has too few values: expected at least 1, found 0', aspect: 'structural',
          } as never])] } as MultiAspectValidateResult;
        },
        collected, undefined, undefined, undefined, applied);

      expect(seen).toEqual([`${FI}kanta-document-other-metadata-profile`]);
      expect(collected[0].issues).toMatchObject([{ path: 'Provenance.agent[0].role', profile: `${FI}kanta-document-other-metadata-profile` }]);
    });

    it('merges mandated terminology binding warnings when primary pass used base Observation, not a specialized profile', async () => {
      const heartRateObs = {
        resourceType: 'Observation',
        status: 'final',
        meta: { profile: ['http://hl7.org/fhir/uv/phd/StructureDefinition/PhdNumericObservation'] },
        code: { coding: [{ system: 'http://loinc.org', code: '8867-4' }] },
      };
      const bindingWarning = {
        severity: 'warning',
        code: 'terminology-binding-extensible',
        path: 'Observation.component[0].code',
        message: 'Code not in Vital Signs value set',
        aspect: 'terminology',
      } as never;
      const validateOne = async () => ({
        isValid: true,
        aspects: [{ aspect: 'terminology', issues: [bindingWarning], validationTime: 1, isValid: true }],
      }) as MultiAspectValidateResult;

      const fromBase: AspectResult[] = [];
      await appendMandatedProfileValidationResults(
        heartRateObs,
        'http://hl7.org/fhir/uv/phd/StructureDefinition/PhdNumericObservation',
        'R4',
        0,
        validateOne,
        fromBase,
        undefined,
        undefined,
        undefined,
        { url: 'http://hl7.org/fhir/StructureDefinition/Observation' },
      );
      expect(fromBase).toHaveLength(1);
      expect(fromBase[0].issues).toMatchObject([{
        code: 'terminology-binding-extensible',
        profile: 'http://hl7.org/fhir/StructureDefinition/heartrate',
      }]);

      const fromResolvedPhd: AspectResult[] = [];
      await appendMandatedProfileValidationResults(
        heartRateObs,
        'http://hl7.org/fhir/uv/phd/StructureDefinition/PhdNumericObservation',
        'R4',
        0,
        validateOne,
        fromResolvedPhd,
        undefined,
        undefined,
        undefined,
        { url: 'http://hl7.org/fhir/uv/phd/StructureDefinition/PhdNumericObservation', version: '2.0.0' },
      );
      expect(fromResolvedPhd).toEqual([]);
    });
  });
});

describe("multi-aspect-runner-timing", () => {
  describe('multi-aspect elapsed time', () => {
    it.each([false, true])('stays non-negative across a wall-clock rollback; validator failure=%s', async fails => {
      let wallClock = 2_000;
      vi.spyOn(Date, 'now').mockImplementation(() => wallClock);
      const collectedAspects: AspectResult[] = [];
      const run = createMultiAspectRunner({
        advisorRules: [], aspectSeverityFor: () => undefined,
        bestPracticeSeverity: 'warning', collectedAspects, fhirVersion: 'R4',
        forPublication: false, profileUrl: 'http://hl7.org/fhir/StructureDefinition/Patient',
        strictness: 'standard', throwIfStopped: () => {},
      });
      try {
        await run('structural', async () => {
          wallClock = 1_000;
          if (fails) throw new Error('Synthetic validator failure');
          return [{ aspect: 'structural', severity: 'warning', code: 'timing-control', message: 'Timing control' }];
        });

        expect(Date.now()).toBe(1_000);
        expect(collectedAspects).toHaveLength(1);
        const result = collectedAspects[0];
        expect(Number.isFinite(result.validationTime)).toBe(true);
        expect(result.validationTime).toBeGreaterThanOrEqual(0);
        expect(result.isValid).toBe(!fails);
        expect(result.issues).toEqual(expect.arrayContaining([expect.objectContaining(fails
          ? { code: 'internal-error', severity: 'error', message: 'Synthetic validator failure' }
          : { code: 'timing-control', severity: 'warning', message: 'Timing control' })]));
      } finally {
        vi.restoreAllMocks();
      }
    });
  });
});

describe("single-bundle-context-reconciliation", () => {
  const bundleProfile = 'https://example.test/StructureDefinition/Document';
  const compositionProfile = 'https://example.test/StructureDefinition/Composition';
  const conditionProfile = 'https://example.test/StructureDefinition/Condition';

  function definition(url: string, type: string): StructureDefinition {
    return { resourceType: 'StructureDefinition', url, type, snapshot: { element: [{ path: type }] } };
  }
  function minimum(sliceName: string): ValidationIssue {
    return { aspect: 'profile', severity: 'error', code: 'profile-slice-min-cardinality',
      path: 'Bundle.entry', message: `Missing ${sliceName} slice`, details: { sliceName } };
  }
  const unknown: ValidationIssue = { aspect: 'profile', severity: 'information', code: 'profile-reference-unavailable',
    path: 'Bundle.meta.profile', message: 'Independent profile dependency unavailable',
    details: { validationComplete: false, validationStatus: 'incomplete', cause: 'dependency-missing' } };
  const missingStatus: ValidationIssue = { aspect: 'structural', severity: 'error', code: 'structural-cardinality-min',
    path: 'Condition.clinicalStatus', message: 'Missing clinical status' };
  const nestedContext: ValidationIssue = { aspect: 'profile', severity: 'error', code: 'profile-slice-min-cardinality',
    ruleId: 'slice-min-composition-conformance', path: 'Bundle', message: 'Nested Composition is not conformant',
    details: { sliceName: 'composition' } };

  function fixture(mode: 'invalid' | 'unknown' | 'nested') {
    const condition = { resourceType: 'Condition', id: 'condition', meta: { profile: [conditionProfile] } };
    const composition = { resourceType: 'Composition', id: 'composition', meta: { profile: [compositionProfile] },
      section: [{ entry: [{ reference: 'Condition/condition' }] }] };
    const bundle = { resourceType: 'Bundle', type: 'document', meta: { profile: [bundleProfile] }, entry: mode === 'nested'
      ? [{ resource: { resourceType: 'Bundle', id: 'nested', type: 'document' } }]
      : [{ resource: composition }, { resource: condition }] };
    const compositionDefinition = definition(compositionProfile, 'Composition');
    compositionDefinition.snapshot!.element.push({ path: 'Composition.section.entry',
      type: [{ code: 'Reference', targetProfile: [conditionProfile] }] });
    const definitions = new Map([
      [bundleProfile, definition(bundleProfile, 'Bundle')],
      [compositionProfile, compositionDefinition],
      [conditionProfile, definition(conditionProfile, 'Condition')],
      ['http://hl7.org/fhir/StructureDefinition/Bundle', definition('http://hl7.org/fhir/StructureDefinition/Bundle', 'Bundle')],
    ]);
    const childIssues = (resourceType: string): ValidationIssue[] => resourceType === 'Bundle' ? [nestedContext]
      : resourceType !== 'Condition' ? [] : mode === 'invalid' ? [missingStatus]
      : [{ ...unknown, path: 'Condition.meta.profile' }];
    const sdLoader = { loadProfile: vi.fn(async (url: string) => definitions.get(url) ?? null),
      setProfileResolutionContext: vi.fn(), getAvailableProfiles: () => [...definitions.keys()] };
    const parentIssues = [minimum('composition'), minimum('patient'), unknown];
    const empty = { validate: async () => [] };
    const entryDependencies = { sdLoader, profileCache: undefined, snapshotGenerator: {}, maxDepth: 0,
      structuralExecutor: { validateResourceIdAndArrays: () => [] },
      validateResource: async (resource: { resourceType: string }) => childIssues(resource.resourceType),
      validateNestedBundleEntries: async () => [] } as unknown as BundleEntryValidationDeps;
    const context = { sdLoader, profileCache: undefined, snapshotGenerator: {}, strictMode: false,
      structuralExecutor: empty, profileExecutor: { validate: async () => parentIssues },
      terminologyExecutor: empty, invariantExecutor: empty, customRuleExecutor: empty, metadataExecutor: empty,
      referenceExecutor: empty, bestPracticeValidator: { validate: () => [] }, terminologyResourceValidator: { validate: () => [] },
      validateBundleEntriesIfNeeded: (resource, version) => validateBundleEntryResources(resource, version, 0, entryDependencies),
      validateContainedResourcesIfNeeded: async () => [], validateParametersResourcesIfNeeded: async () => [],
      validateAgainstProfile: async () => [] } as RecordsSingleResourceValidationContext;
    const validateOne: ValidateOneFn = async (resource, profileUrl) => {
      const resourceType = (resource as { resourceType: string }).resourceType;
      const issues = childIssues(resourceType);
      return { isValid: !issues.some(issue => issue.severity === 'error'), structureDef: definitions.get(profileUrl),
        aspects: [{ aspect: 'profile', issues, evidenceIssues: issues, validationTime: 0,
          isValid: !issues.some(issue => issue.severity === 'error') }] };
    };
    return { bundle, context, parentIssues, validateOne, definitions };
  }

  async function validateBoth(mode: 'invalid' | 'unknown' | 'nested') {
    const fixtureInputs = fixture(mode);
    const single = await executeRecordsResourceValidation({ resource: fixtureInputs.bundle, profileUrl: bundleProfile,
      fhirVersion: 'R4' }, fixtureInputs.context, Date.now());
    const aspects: AspectResult[] = [{ aspect: 'profile', issues: [...fixtureInputs.parentIssues],
      evidenceIssues: [...fixtureInputs.parentIssues], validationTime: 0, isValid: false }];
    await appendBundleEntryValidationResults(fixtureInputs.bundle, 'R4', 0, fixtureInputs.validateOne, aspects,
      fixtureInputs.definitions.get(bundleProfile), issues => ({ resultIssues: issues, evidenceIssues: issues }));
    return { single, multi: aspects.flatMap(aspect => aspect.issues), evidence: aspects.flatMap(aspect => aspect.evidenceIssues ?? []) };
  }
  const identities = (issues: ValidationIssue[]) => issues.map(issue =>
    [issue.code, issue.ruleId ?? '', issue.severity, issue.path, issue.message].join('|')).sort();

  function expectFinding(issues: ValidationIssue[], expected: ValidationIssue) {
    const issue = issues.find(candidate => candidate.code === expected.code
      && candidate.path === expected.path && candidate.message === expected.message);
    expect(issue).toMatchObject(expected);
    const { causalEvidence: _causalEvidence, ...details } = typeof issue?.details === 'object' ? issue.details : {};
    expect(details).toEqual(expected.details);
  }

  function expectIndependentFindings(issues: ValidationIssue[]) {
    expectFinding(issues, minimum('patient'));
    expectFinding(issues, unknown);
  }

  describe('single and multi Bundle document-context reconciliation', () => {
    it('returns the causal Composition minimum once while retaining the child defect, another slice and Unknown', async () => {
      const { single, multi, evidence } = await validateBoth('invalid');
      expect(identities(single)).toEqual(identities(multi));
      for (const issues of [single, multi, evidence]) {
        expect(issues.filter(issue => issue.code === 'profile-slice-min-cardinality' && issue.path === 'Bundle.entry'
          && issue.details?.sliceName === 'composition')).toEqual([]);
        expect(issues.filter(issue => issue.ruleId === 'slice-min-composition-conformance')).toHaveLength(1);
        expect(issues).toContainEqual(expect.objectContaining({ ruleId: 'profile-targetprofile-match-failed',
          details: expect.objectContaining({ causeIssueCodes: ['structural-cardinality-min'] }) }));
        expect(issues).toContainEqual(expect.objectContaining({ code: missingStatus.code, path: expect.stringContaining('Condition/condition') }));
        expectIndependentFindings(issues);
      }
    });

    it('retains the minimum when an unverified child supplies no causal document-context finding', async () => {
      const { single, multi } = await validateBoth('unknown');
      expect(identities(single)).toEqual(identities(multi));
      for (const issues of [single, multi]) {
        expectFinding(issues, minimum('composition'));
        expect(issues.some(issue => issue.ruleId === 'slice-min-composition-conformance')).toBe(false);
        expect(issues.filter(issue => issue.code === unknown.code)).toHaveLength(2);
        expectIndependentFindings(issues);
      }
    });

    it('does not let a nested Bundle context replace the independent outer Composition minimum', async () => {
      const { single, multi } = await validateBoth('nested');
      expect(identities(single)).toEqual(identities(multi));
      for (const issues of [single, multi]) {
        expectFinding(issues, minimum('composition'));
        expect(issues).toContainEqual(expect.objectContaining({ ruleId: nestedContext.ruleId,
          path: expect.stringContaining('Bundle/nested') }));
        expectIndependentFindings(issues);
      }
    });
  });
});

describe("single-resource-contained-reference-resolver", () => {
  const LIST_PROFILE_URL = 'http://hl7.org/fhir/StructureDefinition/List';

  function listProfile(): StructureDefinition {
    return {
      resourceType: 'StructureDefinition',
      url: LIST_PROFILE_URL,
      name: 'List',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'List',
      snapshot: { element: [{ path: 'List' }] },
    };
  }

  function pipelineContext(profileValidate: ReturnType<typeof vi.fn>): RecordsSingleResourceValidationContext {
    const sdLoader = {
      loadProfile: vi.fn(async (url: string) => (url === LIST_PROFILE_URL ? listProfile() : null)),
      setProfileResolutionContext: vi.fn(),
      getAvailableProfiles: () => [LIST_PROFILE_URL],
    } as unknown as StructureDefinitionLoader;
    return {
      sdLoader,
      profileCache: undefined as never,
      snapshotGenerator: {} as never,
      structuralExecutor: { validate: vi.fn(async () => []) } as never,
      profileExecutor: { validate: profileValidate } as never,
      terminologyExecutor: { validate: vi.fn(async () => []) } as never,
      invariantExecutor: { validate: vi.fn(async () => []) } as never,
      customRuleExecutor: { validate: vi.fn(async () => []) } as never,
      metadataExecutor: { validate: vi.fn(async () => []) } as never,
      referenceExecutor: { validate: vi.fn(async () => []) } as never,
      bestPracticeValidator: { validate: vi.fn(() => []) } as never,
      terminologyResourceValidator: { validate: vi.fn(() => []) } as never,
      strictMode: false,
      validateBundleEntriesIfNeeded: vi.fn(async () => []),
      validateContainedResourcesIfNeeded: vi.fn(async () => []),
      validateParametersResourcesIfNeeded: vi.fn(async () => []),
    };
  }

  const listWithContained = {
    resourceType: 'List',
    status: 'current',
    mode: 'working',
    contained: [{ resourceType: 'Condition', id: 'i1', subject: { reference: 'Patient/example' } }],
    entry: [{ item: { reference: '#i1' } }],
  };

  async function resolverSeenByProfileExecutor(
    externalResolver?: ReferenceResolver,
  ): Promise<ReferenceResolver | null | undefined> {
    const profileValidate = vi.fn(async () => []);
    await executeRecordsResourceValidation(
      { resource: listWithContained, fhirVersion: 'R4', referenceResolver: externalResolver },
      pipelineContext(profileValidate),
      Date.now(),
    );
    expect(profileValidate).toHaveBeenCalledOnce();
    const [context] = profileValidate.mock.calls[0] as [{ referenceResolver?: ReferenceResolver | null }];
    return context.referenceResolver;
  }

  describe('single-resource pipeline reference resolver', () => {
    it('resolves contained resources of a top-level resource without a caller-supplied resolver', async () => {
      // The batch path and bundle-entry recursion already do this; a resolve()
      // discriminator on a plain resource must not see its own contained targets
      // as unresolvable.
      const resolver = await resolverSeenByProfileExecutor();

      expect(resolver?.('#i1')).toMatchObject({ resourceType: 'Condition', id: 'i1' });
      expect(resolver?.('#missing')).toBeNull();
    });

    it('keeps a caller-supplied resolver as the fallback for everything not contained', async () => {
      const remoteCondition = { resourceType: 'Condition', id: 'remote' };
      const external = vi.fn((reference: string) => (reference === 'Condition/remote' ? remoteCondition : null));

      const resolver = await resolverSeenByProfileExecutor(external);

      expect(resolver?.('#i1')).toMatchObject({ id: 'i1' });
      expect(resolver?.('Condition/remote')).toBe(remoteCondition);
      expect(external).not.toHaveBeenCalledWith('#i1');
    });
  });
});

describe("single-resource-embedded-traversal", () => {
  const base = 'http://hl7.org/fhir/StructureDefinition/';
  const bundle = (resource: unknown) => ({ resourceType: 'Bundle', type: 'collection', entry: [{ resource }] });

  describe('single-resource embedded traversal', () => {
    let validator: RecordsValidator;

    beforeAll(async () => {
      validator = new RecordsValidator({ autoDownload: false, enableCaching: true, strictMode: false });
      await validator.waitForInitialization();
    }, 120_000);

    afterEach(() => vi.restoreAllMocks());

    it.each(['contained', 'parameters', 'bundle'])('visits descendants once across additional %s profiles', async kind => {
      const leaf = { resourceType: 'Patient', id: 'leaf', identifier: [{ system: 'urn:oid:1', value: 'test' }] };
      const child = { resourceType: 'Parameters', id: 'parent',
        meta: { profile: [`${base}Parameters`, `${base}Parameters|4.0.1`] },
        parameter: [{ name: 'patient', resource: leaf }],
      };
      const resource = kind === 'contained' ? { resourceType: 'Patient', contained: [child] }
        : kind === 'parameters' ? { resourceType: 'Parameters', parameter: [{ name: 'group', resource: child }] }
          : bundle(child);
      const structural = vi.spyOn(StructuralExecutor.prototype, 'validate');

      const issues = await validator.validate(resource);

      expect(structural.mock.calls.filter(([target]) => target === leaf)).toHaveLength(1);
      expect(issues).toContainEqual(expect.objectContaining({ code: 'structural-invalid-uri' }));
      expect(issues.some(issue => issue.code === 'validation-error')).toBe(false);
    }, 120_000);

    it('retains code-inferred attribution for an unprofiled Bundle entry', async () => {
      const issues = await validator.validate(bundle({ resourceType: 'Observation', status: 'final',
        code: { coding: [{ system: 'http://loinc.org', code: '8480-6' }] },
      }));

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'profile-code-inferred-signpost', path: expect.stringContaining('Bundle.entry[0].resource'),
        details: expect.objectContaining({ profileSource: 'code-inferred' }),
      }));
      expect(issues).toContainEqual(expect.objectContaining({
        code: 'structural-cardinality-min', aspect: 'profile', profile: `${base}bp`,
        details: expect.objectContaining({ profileSource: 'code-inferred' }),
      }));
    }, 120_000);

    it('visits nested Bundle children once and stops at the embedding depth limit', async () => {
      const withinLimit = { resourceType: 'Patient', id: 'depth-three' };
      const beyondLimit = { resourceType: 'Patient', id: 'depth-four' };
      const structural = vi.spyOn(StructuralExecutor.prototype, 'validate');

      await validator.validate(bundle(bundle(bundle(withinLimit))));
      await validator.validate(bundle(bundle(bundle(bundle(beyondLimit)))));

      expect(structural.mock.calls.filter(([target]) => target === withinLimit)).toHaveLength(1);
      expect(structural.mock.calls.filter(([target]) => target === beyondLimit)).toHaveLength(0);
    }, 120_000);
  });
});

describe("single-resource-profile-preparation", () => {
  function profile(url: string, type: string): StructureDefinition {
    return {
      resourceType: 'StructureDefinition',
      url,
      name: type,
      status: 'active',
      kind: 'resource',
      abstract: false,
      type,
      snapshot: { element: [{ path: type }] },
    };
  }

  function loader(profiles: StructureDefinition[]): {
    value: StructureDefinitionLoader;
    loadProfile: ReturnType<typeof vi.fn>;
    setProfileResolutionContext: ReturnType<typeof vi.fn>;
  } {
    const byUrl = new Map(profiles.map(candidate => [candidate.url, candidate]));
    const loadProfile = vi.fn(async (url: string) => byUrl.get(url) ?? null);
    const setProfileResolutionContext = vi.fn();
    return {
      value: {
        loadProfile,
        setProfileResolutionContext,
        getAvailableProfiles: () => [...byUrl.keys()],
      } as unknown as StructureDefinitionLoader,
      loadProfile,
      setProfileResolutionContext,
    };
  }

  describe('single resource profile preparation', () => {
    it('loads the base profile and reports an unresolved explicit profile', async () => {
      const baseUrl = 'http://hl7.org/fhir/StructureDefinition/Observation';
      const unresolvedUrl = 'https://example.test/StructureDefinition/missing';
      const sdLoader = loader([profile(baseUrl, 'Observation')]);
      const settings = { profileResolution: { strategy: 'local-only' } } as never;
      const profileSourceContext = { organizationId: 7, serverId: 9, fhirVersion: 'R4' as const };

      const result = await prepareSingleResourceProfile(
        {
          resource: { resourceType: 'Observation' },
          explicitProfileUrl: unresolvedUrl,
          fhirVersion: 'R4',
          settings,
          profileSourceContext,
        },
        {
          sdLoader: sdLoader.value,
          snapshotGenerator: {} as never,
        },
      );

      expect(result.structureDef?.url).toBe(baseUrl);
      expect(result.declaredProfileUrl).toBe(unresolvedUrl);
      expect(result.profileFallbackIssue).toMatchObject({
        code: 'profile-not-resolved',
        profile: unresolvedUrl,
      });
      expect(sdLoader.setProfileResolutionContext).toHaveBeenCalledWith(
        profileSourceContext,
        settings,
      );
    });

    it('uses a code-inferred profile before the resource base profile', async () => {
      const inferredUrl = 'http://hl7.org/fhir/StructureDefinition/vitalspanel';
      const sdLoader = loader([profile(inferredUrl, 'Observation')]);

      const result = await prepareSingleResourceProfile(
        {
          resource: {
            resourceType: 'Observation',
            code: { coding: [{ system: 'http://loinc.org', code: '85353-1' }] },
          },
          fhirVersion: 'R4',
          profileSourceContext: { fhirVersion: 'R4' },
        },
        {
          sdLoader: sdLoader.value,
          snapshotGenerator: {} as never,
        },
      );

      expect(result.declaredProfileUrl).toBe(inferredUrl);
      expect(result.structureDef?.url).toBe(inferredUrl);
      expect(result.profileFallbackIssue).toBeNull();
      expect(result.codeInferredProfile).toEqual({
        profileUrl: inferredUrl,
        system: 'http://loinc.org',
        code: '85353-1',
      });
      expect(sdLoader.loadProfile).toHaveBeenCalledTimes(1);
    });

    it('does not report code inference for a declared profile, even with a triggering code', async () => {
      const declaredUrl = 'http://hl7.org/fhir/StructureDefinition/bp';
      const sdLoader = loader([profile(declaredUrl, 'Observation')]);

      const result = await prepareSingleResourceProfile(
        {
          resource: {
            resourceType: 'Observation',
            meta: { profile: [declaredUrl] },
            code: { coding: [{ system: 'http://loinc.org', code: '8480-6' }] },
          },
          fhirVersion: 'R4',
          profileSourceContext: { fhirVersion: 'R4' },
        },
        {
          sdLoader: sdLoader.value,
          snapshotGenerator: {} as never,
        },
      );

      expect(result.declaredProfileUrl).toBe(declaredUrl);
      expect(result.codeInferredProfile).toBeNull();
    });

    it('withdraws code inference when the inferred profile falls back to the base SD', async () => {
      const baseUrl = 'http://hl7.org/fhir/StructureDefinition/Observation';
      const sdLoader = loader([profile(baseUrl, 'Observation')]);

      const result = await prepareSingleResourceProfile(
        {
          resource: {
            resourceType: 'Observation',
            code: { coding: [{ system: 'http://loinc.org', code: '8480-6' }] },
          },
          fhirVersion: 'R4',
          profileSourceContext: { fhirVersion: 'R4' },
        },
        {
          sdLoader: sdLoader.value,
          snapshotGenerator: {} as never,
        },
      );

      expect(result.structureDef?.url).toBe(baseUrl);
      expect(result.profileFallbackIssue).toMatchObject({ code: 'profile-not-resolved' });
      expect(result.codeInferredProfile).toBeNull();
    });

    it('resolves a registered Questionnaire for QuestionnaireResponse validation', async () => {
      const baseUrl = 'http://hl7.org/fhir/StructureDefinition/QuestionnaireResponse';
      const sdLoader = loader([profile(baseUrl, 'QuestionnaireResponse')]);
      const questionnaire = { resourceType: 'Questionnaire', id: 'registered' };
      const resolveForResponse = vi.fn(() => questionnaire);

      const result = await prepareSingleResourceProfile(
        {
          resource: { resourceType: 'QuestionnaireResponse' },
          fhirVersion: 'R4',
          profileSourceContext: { fhirVersion: 'R4' },
        },
        {
          sdLoader: sdLoader.value,
          snapshotGenerator: {} as never,
          questionnaireRegistry: { resolveForResponse } as never,
        },
      );

      expect(result.contextQuestionnaire).toBe(questionnaire);
      expect(resolveForResponse).toHaveBeenCalledWith({
        resourceType: 'QuestionnaireResponse',
      });
    });
  });
});

describe("single-resource-validation", () => {
  function issue(overrides: Partial<ValidationIssue> = {}): ValidationIssue {
    return {
      id: 'bundle-entry-issue',
      aspect: 'terminology',
      severity: 'error',
      code: 'terminology-code-invalid',
      message: 'Invalid embedded issue',
      path: 'Bundle.entry[0].resource/*Observation/o1*/.valueQuantity.code',
      timestamp: new Date(),
      ...overrides,
    };
  }

  function deps(validateBundleEntriesIfNeeded = vi.fn().mockResolvedValue([issue()])) {
    return {
      structuralExecutor: { validate: vi.fn().mockResolvedValue([]) },
      profileExecutor: { validate: vi.fn().mockResolvedValue([]) },
      terminologyExecutor: { validate: vi.fn().mockResolvedValue([]) },
      invariantExecutor: { validate: vi.fn().mockResolvedValue([]) },
      customRuleExecutor: { validate: vi.fn().mockResolvedValue([]) },
      metadataExecutor: { validate: vi.fn().mockResolvedValue([]) },
      referenceExecutor: { validate: vi.fn().mockResolvedValue([]) },
      bestPracticeValidator: { validate: vi.fn().mockReturnValue([]) },
      terminologyResourceValidator: { validate: vi.fn().mockReturnValue([]) },
      validateBundleEntriesIfNeeded,
    } as any;
  }

  function input(settings?: any) {
    return {
      resource: { resourceType: 'Bundle', type: 'collection', entry: [] },
      profileUrl: 'http://hl7.org/fhir/StructureDefinition/Bundle',
      fhirVersion: 'R4' as const,
      strictMode: false,
      settings,
      structureDef: {
        resourceType: 'StructureDefinition',
        url: 'http://hl7.org/fhir/StructureDefinition/Bundle',
        type: 'Bundle',
        snapshot: { element: [] },
      } as any,
    };
  }

  function settings(overrides: Record<string, unknown> = {}) {
    return {
      aspects: {
        structural: { enabled: true, severity: 'inherit' },
        profile: { enabled: true, severity: 'inherit' },
        terminology: { enabled: true, severity: 'inherit' },
        reference: { enabled: true, severity: 'inherit' },
        invariant: { enabled: true, severity: 'inherit' },
        custom_rule: { enabled: true, severity: 'inherit' },
        metadata: { enabled: true, severity: 'inherit' },
      },
      ...overrides,
    };
  }

  describe('single-resource bundle entry validation policy', () => {
    it('validates Bundle entry resources by default', async () => {
      const validateBundleEntriesIfNeeded = vi.fn().mockResolvedValue([issue()]);
      const issues = await collectSingleResourceValidationIssues(
        input(),
        deps(validateBundleEntriesIfNeeded),
      );

      expect(validateBundleEntriesIfNeeded).toHaveBeenCalledOnce();
      expect(issues.map(i => i.code)).toContain('terminology-code-invalid');
    });

    it('skips Bundle entry resources when recursiveReferenceValidation.validateBundleEntries is false', async () => {
      const validateBundleEntriesIfNeeded = vi.fn().mockResolvedValue([issue()]);
      const issues = await collectSingleResourceValidationIssues(
        input({ recursiveReferenceValidation: { validateBundleEntries: false } }),
        deps(validateBundleEntriesIfNeeded),
      );

      expect(validateBundleEntriesIfNeeded).not.toHaveBeenCalled();
      expect(issues).toEqual([]);
    });

    it('exposes the settings decision for callers and focused tests', () => {
      expect(shouldValidateBundleEntryResources()).toBe(true);
      expect(shouldValidateBundleEntryResources({} as any)).toBe(true);
      expect(shouldValidateBundleEntryResources({
        recursiveReferenceValidation: { validateBundleEntries: true },
      } as any)).toBe(true);
      expect(shouldValidateBundleEntryResources({
        recursiveReferenceValidation: { validateBundleEntries: false },
      } as any)).toBe(false);
    });
  });

  describe('single-resource aspect settings policy', () => {
    it('does not execute disabled aspects or disabled best-practice checks', async () => {
      const validationDeps = deps(vi.fn().mockResolvedValue([]));
      const scopedSettings = settings({
        enableBestPracticeChecks: false,
        aspects: {
          structural: { enabled: true, severity: 'inherit' },
          profile: { enabled: true, severity: 'inherit' },
          terminology: { enabled: false, severity: 'inherit' },
          reference: { enabled: false, severity: 'inherit' },
          invariant: { enabled: false, severity: 'inherit' },
          custom_rule: { enabled: false, severity: 'inherit' },
          metadata: { enabled: false, severity: 'inherit' },
        },
      });

      await collectSingleResourceValidationIssues(
        input(scopedSettings),
        validationDeps,
      );

      expect(validationDeps.structuralExecutor.validate).toHaveBeenCalledOnce();
      expect(validationDeps.profileExecutor.validate).toHaveBeenCalledOnce();
      expect(validationDeps.terminologyExecutor.validate).not.toHaveBeenCalled();
      expect(validationDeps.referenceExecutor.validate).not.toHaveBeenCalled();
      // The base-spec invariants report as `structural` and run with it; the
      // retired `invariant` switch no longer holds them back.
      expect(validationDeps.invariantExecutor.validate).toHaveBeenCalledOnce();
      expect(validationDeps.customRuleExecutor.validate).not.toHaveBeenCalled();
      expect(validationDeps.metadataExecutor.validate).not.toHaveBeenCalled();
      expect(validationDeps.bestPracticeValidator.validate).not.toHaveBeenCalled();
    });

    it('holds the base-spec invariants back when structural is off', async () => {
      const validationDeps = deps(vi.fn().mockResolvedValue([]));
      const scopedSettings = settings({
        aspects: {
          structural: { enabled: false, severity: 'inherit' },
          profile: { enabled: false, severity: 'inherit' },
          terminology: { enabled: false, severity: 'inherit' },
          reference: { enabled: false, severity: 'inherit' },
          invariant: { enabled: true, severity: 'inherit' },
          custom_rule: { enabled: false, severity: 'inherit' },
          metadata: { enabled: false, severity: 'inherit' },
        },
      });

      await collectSingleResourceValidationIssues(input(scopedSettings), validationDeps);

      expect(validationDeps.structuralExecutor.validate).not.toHaveBeenCalled();
      expect(validationDeps.invariantExecutor.validate).not.toHaveBeenCalled();
    });

    it('exposes the best-practice settings decision for callers', () => {
      expect(shouldValidateBestPractices()).toBe(true);
      expect(shouldValidateBestPractices({} as any)).toBe(true);
      expect(shouldValidateBestPractices({ enableBestPracticeChecks: true } as any)).toBe(true);
      expect(shouldValidateBestPractices({ enableBestPracticeChecks: false } as any)).toBe(false);
    });
  });

  describe('single-resource universal element constraints', () => {
    function patientInput() {
      return {
        ...input(),
        resource: {
          resourceType: 'Patient',
          id: 'pat-good',
          _implicitRules: { id: 'i1' },
          language: 'en-AU',
        },
        profileUrl: 'http://hl7.org/fhir/StructureDefinition/Patient',
        structureDef: {
          resourceType: 'StructureDefinition',
          url: 'http://hl7.org/fhir/StructureDefinition/Patient',
          type: 'Patient',
          snapshot: { element: [] },
        } as any,
      };
    }

    // invariant-registry.ts hands ele-1 to universal-constraints-validator.ts and
    // the FHIRPath plan builders skip it on that basis, so if this path stops
    // calling the owner, ele-1 is evaluated by nobody and the finding disappears
    // from validate() without any suppression rule to point at.
    it('reports ele-1 for a primitive that carries only an id', async () => {
      const issues = await collectSingleResourceValidationIssues(
        patientInput(),
        deps(vi.fn().mockResolvedValue([])),
      );

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'ele-1-violation',
        severity: 'error',
        path: 'Patient.implicitRules',
      }));
    });

    // The reference aspect already owns ref-1 and the reference-format rules, so
    // pulling in the whole universal validator here double-reports them.
    it('leaves reference constraints to the reference aspect', async () => {
      const issues = await collectSingleResourceValidationIssues(
        {
          ...patientInput(),
          resource: {
            resourceType: 'Patient',
            id: 'pat-good',
            managingOrganization: { reference: 'something' },
          },
        },
        deps(vi.fn().mockResolvedValue([])),
      );

      expect(issues.map(i => i.code)).not.toContain('ref-1-violation');
    });
  });
});
