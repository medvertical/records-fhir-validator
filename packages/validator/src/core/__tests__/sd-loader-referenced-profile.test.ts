import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_ENGINE_VALIDATION_SETTINGS_R4 as DEFAULT_VALIDATION_SETTINGS_R4 } from '@records-fhir/validation-types';
import { clearCanonicalPinCaches } from '../../package/canonical-pin-context.js';
import { setProfileSource } from '../../persistence/profile-source.js';
import {
  createValidationDependencySnapshot,
  withProfileReferenceInventorySnapshot,
} from '../../validation-dependency-snapshot.js';
import * as dependencyEncoding from '../../validation-dependency-encoding.js';
import { withPackageCatalogPreparation } from '../package-catalog-preparation.js';
import { StructureDefinitionLoader } from '../structure-definition-loader.js';
import type { StructureDefinition } from '../structure-definition-types.js';

const roots: string[] = [];
const parentUrl = 'https://example.test/StructureDefinition/Parent';
const childUrl = 'https://example.test/StructureDefinition/Child';

function makeSd(url: string, min = 1): StructureDefinition {
  return {
    resourceType: 'StructureDefinition',
    id: url.split('/').pop()!,
    url,
    version: '1.0.0',
    fhirVersion: '4.0.1',
    name: 'Profile',
    status: 'active',
    kind: 'resource',
    abstract: false,
    type: 'Patient',
    snapshot: {
      element: [
        { id: 'Patient', path: 'Patient', min: 0, max: '*' },
        { id: 'Patient.active', path: 'Patient.active', min, max: '1', type: [{ code: 'boolean' }] },
      ],
    },
  };
}

async function createPackageFixture() {
  const root = await mkdtemp(join(tmpdir(), 'records-sd-ref-profile-'));
  roots.push(root);
  const writePkg = async (name: string, version: string, sd: StructureDefinition, dependencies: Record<string, string> = {}) => {
    const dir = join(root, `${name}#${version}`, 'package');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name, version, fhirVersions: ['4.0.1'], dependencies }));
    await writeFile(join(dir, '.index.json'), JSON.stringify({
      'index-version': 2,
      files: [{ filename: 'sd.json', resourceType: 'StructureDefinition', url: sd.url, version: sd.version }],
    }));
    await writeFile(join(dir, 'sd.json'), JSON.stringify(sd));
  };
  await writePkg('example.parent', '1.0.0', makeSd(parentUrl), { 'example.child': '1.0.0' });
  await writePkg('example.child', '1.0.0', makeSd(childUrl));
  const loader = new StructureDefinitionLoader(root, null, { autoDownload: false, prewarmProfileSource: false });
  await loader.waitForInitialization();
  const parent = await loader.loadProfile(`${parentUrl}|1.0.0`, 'R4');
  if (!parent) throw new Error('Expected parent profile');
  return { loader, parent };
}

afterEach(async () => {
  vi.restoreAllMocks();
  setProfileSource({});
  clearCanonicalPinCaches();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

describe('loadPackageReferencedProfile fast paths', () => {
  it('omits full ValidationSettings from dependency keys when not tenant-host scoped and memoizes tenant fingerprints', async () => {
    const { loader, parent } = await createPackageFixture();
    const serializeSpy = vi.spyOn(dependencyEncoding, 'serializeDependency');

    const settingsA = structuredClone(DEFAULT_VALIDATION_SETTINGS_R4);
    settingsA.advisorRules = [{ id: 'rule-a', enabled: true, priority: 1, match: {}, action: 'suppress' }];
    settingsA.performance.batchSize = 11;
    loader.setProfileResolutionContext(undefined, settingsA);

    const snapshotA = createValidationDependencySnapshot();
    await snapshotA.run(() => loader.loadReferencedProfile(childUrl, parent, 'R4'));
    // Settings should never be passed to serializeDependency when !usesTenantHost.
    expect(serializeSpy.mock.calls.some(([arg]) =>
      arg && typeof arg === 'object' && ('advisorRules' in arg || (Array.isArray(arg) && JSON.stringify(arg).includes('rule-a')))))
      .toBe(false);

    const settingsB = structuredClone(settingsA);
    settingsB.advisorRules = [{ id: 'rule-b', enabled: true, priority: 2, match: {}, action: 'suppress' }];
    settingsB.performance.batchSize = 99;
    loader.setProfileResolutionContext(undefined, settingsB);
    const snapshotB = createValidationDependencySnapshot();
    await snapshotB.run(() => loader.loadReferencedProfile(childUrl, parent, 'R4'));
    expect(snapshotB.evidence().hash).toBe(snapshotA.evidence().hash);

    // When usesTenantHost IS true, the WeakMap fingerprint caches per settings instance across repeated lookups.
    const tenantUrl = 'https://tenant.test/StructureDefinition/Custom';
    setProfileSource({
      resolveProfile: async (_url, _version, supplied) => ({ ...makeSd(tenantUrl), version: String(supplied?.performance.batchSize) }),
    });
    loader.setProfileResolutionContext({ organizationId: 5 }, settingsA);
    serializeSpy.mockClear();
    await createValidationDependencySnapshot().run(async () => {
      const first = await loader.loadReferencedProfile(tenantUrl, null, 'R4');
      const second = await loader.loadReferencedProfile(`${tenantUrl}|11`, null, 'R4');
      expect(first?.version).toBe('11');
      expect(second?.version).toBe('11');
    });
    const settingsSerializations = serializeSpy.mock.calls.filter(([arg]) =>
      arg && typeof arg === 'object' && !Array.isArray(arg) && 'advisorRules' in arg);
    expect(settingsSerializations).toHaveLength(1);
  });

  it('leases prepared StructureDefinitions without deep structuredClone inside withPackageCatalogPreparation', async () => {
    const { loader, parent } = await createPackageFixture();
    const cloneSpy = vi.spyOn(globalThis, 'structuredClone');

    await withPackageCatalogPreparation(() => withProfileReferenceInventorySnapshot(async () => {
      const first = await loader.loadReferencedProfile(childUrl, parent, 'R4');
      const second = await loader.loadReferencedProfile(childUrl, parent, 'R4');
      const third = await loader.loadReferencedProfile(childUrl, parent, 'R4');

      expect(first).not.toBeNull();
      expect(second).not.toBeNull();
      expect(third).not.toBeNull();
      expect(second!.snapshot!.element[0]).toBe(first!.snapshot!.element[0]);
      expect(third!.snapshot!.element[0]).toBe(first!.snapshot!.element[0]);

      first!.url = 'https://mutated.test/StructureDefinition/Child';
      expect(second!.url).toBe(childUrl);
    }));

    const clonedSds = cloneSpy.mock.calls.filter(([arg]) =>
      arg && typeof arg === 'object' && 'resourceType' in arg && arg.resourceType === 'StructureDefinition');
    expect(clonedSds).toHaveLength(0);
  });
});
