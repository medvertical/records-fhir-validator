import { afterEach, describe, expect, it, vi } from 'vitest';
import { setProfileSource } from '../persistence/index.js';
import { createValidatorCoreRuntime } from './validator-core-components.js';
import { resolveRecordsValidatorConfig } from './validator-engine-config.js';
import { versionedCacheKey } from '../validators/valueset-package-utils.js';

const TENANT_VS = 'https://example.org/ValueSet/tenant-slicing-codes';
const TENANT_CS = 'https://example.org/CodeSystem/tenant-slicing-codes';

describe('createValidatorCoreRuntime slicing ValueSet loader sharing', () => {
  afterEach(() => {
    setProfileSource({});
  });

  it('injects valuesetValidator packageLoader into SlicingValidator so tenant sourceContext and cache are shared', async () => {
    const findCanonicalResource = vi.fn(async (url: string, resourceType: string, _version?: string, context?: { organizationId?: number }) => {
      if (context?.organizationId === 77 && resourceType === 'ValueSet' && url === TENANT_VS) {
        return {
          resourceType: 'ValueSet',
          url: TENANT_VS,
          version: '1.0.0',
          status: 'active',
          compose: {
            include: [{ system: TENANT_CS, concept: [{ code: 'alpha' }, { code: 'beta' }] }],
          },
        };
      }
      return null;
    });
    setProfileSource({ findCanonicalResource });

    const runtime = createValidatorCoreRuntime(resolveRecordsValidatorConfig({
      autoDownload: false,
      prewarmProfileSource: false,
      terminologyPackageDirectories: [],
    }));
    const { valuesetValidator, slicingValidator } = runtime.components;
    valuesetValidator.setSourceContext({ organizationId: 77, fhirVersion: 'R4' });

    const first = await slicingValidator.loadValueSetCodes(TENANT_VS);
    expect(first).toEqual(expect.arrayContaining(['alpha', 'beta', `${TENANT_CS}|alpha`, `${TENANT_CS}|beta`]));
    expect(findCanonicalResource).toHaveBeenCalledTimes(1);

    // Verify the shared ValueSetCache was populated by SlicingValidator's lookup.
    const cachedFile = runtime.terminologyCache.sourceContexts.run('R4', () =>
      runtime.terminologyCache.getValueSetFile(versionedCacheKey(TENANT_VS, undefined, 'R4')));
    expect(cachedFile?.url).toBe(TENANT_VS);

    // Repeated lookup reuses the shared cache without hitting the tenant source again.
    const second = await slicingValidator.loadValueSetCodes(TENANT_VS);
    expect(second).toEqual(first);
    expect(findCanonicalResource).toHaveBeenCalledTimes(1);
  });
});
