import { describe, expect, it, vi } from 'vitest';
import { currentSlicingMustSupportSeverity } from '../../../validators/slice-preparation-scope.js';
import type { ExtensionValidator } from '../../../validators/extension-validator.js';
import type { SlicingValidator } from '../../../validators/slicing-validator.js';
import type { ConstraintValidator } from '../../../validators/constraint-validator.js';
import type { StructureDefinitionLoader } from '../../structure-definition-loader.js';
import type { StructureDefinition } from '../../structure-definition-types.js';
import { createStructuralValidatorComponents } from '../structural-validator-components.js';
import { StructuralValidationPipeline } from '../structural-validation-pipeline.js';
import { ProfileExecutor } from '../profile-executor.js';

describe('mustSupportSeverity concurrency isolation', () => {
  it('isolates strict vs lenient mustSupport severities across overlapping StructuralValidationPipeline calls', async () => {
    const profileSd: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'https://example.test/StructureDefinition/strict-vs-lenient-patient',
      name: 'StrictVsLenientPatient',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'Patient',
      snapshot: {
        element: [
          { id: 'Patient', path: 'Patient', min: 0, max: '*' },
          { id: 'Patient.name', path: 'Patient.name', min: 0, max: '*', mustSupport: true },
        ],
      },
    };

    let releaseFirstLoad!: () => void;
    const firstLoadGate = new Promise<void>(resolve => { releaseFirstLoad = resolve; });
    let calls = 0;

    const sdLoader = {
      loadProfile: vi.fn(async () => {
        calls += 1;
        if (calls === 1) await firstLoadGate;
        return profileSd;
      }),
      getBaseResourceType: vi.fn(() => undefined),
    } as unknown as StructureDefinitionLoader;

    const components = createStructuralValidatorComponents(sdLoader, {});
    const setSeveritySpy = vi.spyOn(components.mustSupport, 'setMustSupportSeverity');
    const setCardSeveritySpy = vi.spyOn(components.cardinality, 'setMustSupportSeverity');
    const pipeline = new StructuralValidationPipeline(sdLoader, components);

    const strictPromise = pipeline.validate({
      resource: { resourceType: 'Patient', id: 'p-strict' },
      resourceType: 'Patient',
      profileUrl: profileSd.url,
      fhirVersion: 'R4',
      settings: { validationStrictness: 'strict' },
    });

    // Yield so strictPromise awaits loadProfile while lenient runs to completion
    await Promise.resolve();

    const lenientIssues = await pipeline.validate({
      resource: { resourceType: 'Patient', id: 'p-lenient' },
      resourceType: 'Patient',
      profileUrl: profileSd.url,
      fhirVersion: 'R4',
      settings: { validationStrictness: 'lenient' },
    });

    releaseFirstLoad();
    const strictIssues = await strictPromise;

    const strictMissing = strictIssues.find(issue => issue.code === 'profile-mustsupport-missing');
    const lenientMissing = lenientIssues.find(issue => issue.code === 'profile-mustsupport-missing');
    expect(strictMissing?.severity).toBe('warning');
    expect(lenientMissing?.severity).toBe('info');
    expect(setSeveritySpy).not.toHaveBeenCalled();
    expect(setCardSeveritySpy).not.toHaveBeenCalled();
  });

  it('threads strictMode per call to SlicingValidator without mutating shared mustSupportSeverity state', async () => {
    let releaseFirstExtensions!: () => void;
    const firstExtensionsGate = new Promise<void>(resolve => { releaseFirstExtensions = resolve; });
    let extensionCalls = 0;

    const extensionValidator = {
      validateExtensions: vi.fn(async () => {
        extensionCalls += 1;
        if (extensionCalls === 1) await firstExtensionsGate;
        return [];
      }),
    } as unknown as ExtensionValidator;

    const observedSeverities: Array<'warning' | 'information' | undefined> = [];
    const slicingValidator = {
      setMustSupportSeverity: vi.fn(),
      loadValueSetCodes: vi.fn().mockResolvedValue(null),
      validateSlicing: vi.fn(async () => {
        const beforeAwait = currentSlicingMustSupportSeverity();
        await Promise.resolve();
        const afterAwait = currentSlicingMustSupportSeverity();
        expect(afterAwait).toBe(beforeAwait);
        observedSeverities.push(afterAwait);
        return [];
      }),
    } as unknown as SlicingValidator;

    const constraintValidator = {
      validate: vi.fn().mockResolvedValue([]),
    } as unknown as ConstraintValidator;

    const executor = new ProfileExecutor(extensionValidator, slicingValidator, constraintValidator);
    const structureDef: StructureDefinition = {
      url: 'https://example.test/StructureDefinition/sliced-patient',
      type: 'Patient',
      snapshot: {
        element: [
          { path: 'Patient' },
          { path: 'Patient.identifier', id: 'Patient.identifier', slicing: { rules: 'open' } },
        ],
      },
    };

    const strictPromise = executor.validate({
      resource: { resourceType: 'Patient', identifier: [{ value: '1' }] },
      resourceType: 'Patient',
      profileUrl: structureDef.url!,
      fhirVersion: 'R4',
      structureDef,
      strictMode: true,
      getValueAtPath: (_r, path) => (path === 'Patient.identifier' ? [{ value: '1' }] : undefined),
    });

    await Promise.resolve();

    await executor.validate({
      resource: { resourceType: 'Patient', identifier: [{ value: '2' }] },
      resourceType: 'Patient',
      profileUrl: structureDef.url!,
      fhirVersion: 'R4',
      structureDef,
      strictMode: false,
      getValueAtPath: (_r, path) => (path === 'Patient.identifier' ? [{ value: '2' }] : undefined),
    });

    releaseFirstExtensions();
    await strictPromise;

    const calls = vi.mocked(slicingValidator.validateSlicing).mock.calls;
    expect(calls).toHaveLength(2);
    expect(observedSeverities).toEqual(['information', 'warning']);
    expect(currentSlicingMustSupportSeverity()).toBeUndefined();
    expect(slicingValidator.setMustSupportSeverity).not.toHaveBeenCalled();
  });
});
