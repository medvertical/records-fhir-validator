import { describe, expect, it, vi } from 'vitest';
import type { StructureDefinition } from '../../core/structure-definition-types.js';
import { getValueAtPath } from '../../core/validation-utils.js';
import { ExtensionUrlResolver } from '../extension-url-resolver.js';
import { ExtensionValidationRuntime } from '../extension-validation-runtime.js';

const EMPTY_EXT_URL = 'http://example.org/fhir/StructureDefinition/empty-ext';

const patientProfile: StructureDefinition = {
  resourceType: 'StructureDefinition',
  url: 'http://hl7.org/fhir/StructureDefinition/Patient',
  name: 'Patient',
  status: 'active',
  kind: 'resource',
  abstract: false,
  type: 'Patient',
  snapshot: {
    element: [{ id: 'Patient', path: 'Patient', min: 0, max: '*' }],
  },
};

function createRuntime(loadProfile: ReturnType<typeof vi.fn>) {
  return new ExtensionValidationRuntime({
    sdLoader: { loadProfile } as never,
    typeValidator: { validate: vi.fn().mockResolvedValue([]) } as never,
    valueSetValidator: {
      validate: vi.fn().mockResolvedValue([]),
      validateBinding: vi.fn().mockResolvedValue([]),
    } as never,
    elementRulesValidator: { validate: vi.fn().mockReturnValue([]) } as never,
    sdFHIRPathExecutor: { execute: vi.fn().mockResolvedValue([]) } as never,
  });
}

describe('ExtensionUrlResolver and ExtensionValidationRuntime lookup deduplication', () => {
  it('coalesces concurrent ExtensionUrlResolver loads onto one in-flight sdLoader call', async () => {
    let finish!: (value: StructureDefinition | null) => void;
    const loadProfile = vi.fn(() => new Promise<StructureDefinition | null>(resolve => { finish = resolve; }));
    const resolver = new ExtensionUrlResolver({ loadProfile } as never);

    const knownCall = resolver.resolveKnown(EMPTY_EXT_URL, 'R4');
    const contextCall = resolver.getDeclaredContexts(EMPTY_EXT_URL, 'R4');

    expect(loadProfile).toHaveBeenCalledTimes(1);
    finish(null);

    await expect(knownCall).resolves.toBe('unresolvable');
    await expect(contextCall).resolves.toBeNull();
  });

  it('invokes sdLoader.loadProfile only once per unresolvable extension across an entire validate() run', async () => {
    const loadProfile = vi.fn().mockResolvedValue(null);
    const runtime = createRuntime(loadProfile);
    const resource = {
      resourceType: 'Patient',
      id: 'gen-pat-ext1-violation',
      extension: [
        { url: EMPTY_EXT_URL },
        { url: EMPTY_EXT_URL, valueString: 'repeated' },
      ],
    };

    const result = await runtime.validate(resource, patientProfile, {
      resource,
      profileSD: patientProfile,
      strictMode: false,
      fhirVersion: 'R4',
      profileUrl: patientProfile.url,
      getValueAtPath,
    });

    expect(result.status).toBe('completed');
    expect(loadProfile).toHaveBeenCalledTimes(1);
    expect(loadProfile).toHaveBeenCalledWith(EMPTY_EXT_URL, 'R4');
    expect(result.issues.filter(i => i.code === 'profile-extension-not-found')).toHaveLength(2);
  });

  it('does not cache transient sdLoader errors inside a validation run or across runs', async () => {
    const loadProfile = vi.fn()
      .mockRejectedValueOnce(new Error('transient loader failure'))
      .mockResolvedValue(null);
    const runtime = createRuntime(loadProfile);
    const resource = {
      resourceType: 'Patient',
      id: 'transient-test',
      extension: [{ url: EMPTY_EXT_URL, valueString: 'v' }],
    };

    const result = await runtime.validate(resource, patientProfile, {
      resource,
      profileSD: patientProfile,
      strictMode: false,
      fhirVersion: 'R4',
      profileUrl: patientProfile.url,
      getValueAtPath,
    });

    expect(result.status).toBe('completed');
    // First call failed transiently (undetermined), so subsequent step was allowed to retry
    // and then memoized the definitive null miss (avoiding 3rd/4th redundant loads).
    expect(loadProfile).toHaveBeenCalledTimes(2);
    expect(result.issues.some(i => i.code === 'profile-extension-validation-error')).toBe(true);
  });
});
