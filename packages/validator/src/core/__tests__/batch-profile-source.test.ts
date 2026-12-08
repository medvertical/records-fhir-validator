import { describe, expect, it, vi } from 'vitest';
import { createDefaultEngineValidationSettings as createDefaultValidationSettings } from '@records-fhir/validation-types';
import { validateRecordsAspects, validateRecordsBatch, type RecordsBatchValidationContext } from '../validator-batch-validation';
import type { MultiAspectValidateResult } from '../multi-aspect-types';
import { currentPreparedPackageBasis, notifyPreparedPackageInstalled, preparedPackageCatalog, PreparedProfileBasisChangedError } from '../package-catalog-preparation.js';
import { BatchValidationAbortedError } from '../batch-validator.js';
import { createValidationDependencySnapshot } from '../../validation-dependency-snapshot.js';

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
