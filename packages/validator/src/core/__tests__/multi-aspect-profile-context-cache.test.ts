import { describe, expect, it, vi } from 'vitest';
import type { ValidationIssue } from '@records-fhir/validation-types';
import { createProfileConformanceCheck } from '../multi-aspect-profile-conformance.js';
import { createValidationErrorIssue, createValidationInfoIssue } from '../core-validation-issue.js';
import { recordProfilePackageProvenance } from '../../package/canonical-pin-provenance.js';
import type { MultiAspectDeps } from '../multi-aspect-dependencies.js';
import type { ValidateOneFn } from '../multi-aspect-types.js';
import { ProfileConformanceReuse, observeFHIRPathConformanceInputs, observeLiveConformanceInput } from '../profile-conformance-reuse.js';
import { MetadataExecutor } from '../executors/metadata-executor.js';
import { profileConformanceInputKey } from '../profile-conformance-input.js';
import { ResourceSpecificConstraintsValidator } from '../../validators/resource-specific-constraints-validator.js';
import { createValidationDependencySnapshot, withProfileReferenceInventorySnapshot } from '../../validation-dependency-snapshot.js';
import { recordNumberSource } from '../../input/number-source.js';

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
