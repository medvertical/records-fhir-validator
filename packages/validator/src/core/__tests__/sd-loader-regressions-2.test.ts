import { DEFAULT_ENGINE_VALIDATION_SETTINGS_R4 as DEFAULT_VALIDATION_SETTINGS_R4 } from '@records-fhir/validation-types';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { observePackageFileReads } from './fixtures/package-file-read-observer';
import { withPackageCatalogPreparation } from '../package-catalog-preparation.js';
import { clearSharedCanonicalDirectoryCaches } from '../sd-loader-package-profile-reader';
import { scanPackageDirectory, walkPackageSource } from '../sd-loader-persistent-index';
import { StructureDefinitionLoader } from '../structure-definition-loader.js';
import type { StructureDefinition } from '../structure-definition-types.js';
import { clearCanonicalPinCaches } from '../../package/canonical-pin-context.js';
import { setProfileSource } from '../../persistence/profile-source.js';
import * as dependencyEncoding from '../../validation-dependency-encoding.js';
import { createValidationDependencySnapshot, withProfileReferenceInventorySnapshot } from '../../validation-dependency-snapshot.js';

describe("sd-loader-package-source-walker", () => {
  describe('sd-loader package source walker', () => {
    const tempDirs: string[] = [];

    afterEach(async () => {
      vi.restoreAllMocks();
      clearSharedCanonicalDirectoryCaches();
      await Promise.all(tempDirs.map(dir => rm(dir, { recursive: true, force: true })));
      tempDirs.length = 0;
    });

    it('discovers versioned profiles from a complete package index without reading resource payloads', async () => {
      const root = await mkdtemp(path.join(tmpdir(), 'records-package-index-'));
      tempDirs.push(root);
      await addPackage(root, 'example.fhir#1.0.0', 'http://example.org/profile');
      const packageDir = path.join(root, 'example.fhir#1.0.0', 'package');
      await writeFile(path.join(packageDir, '.index.json'), JSON.stringify({ files: [{
        filename: 'StructureDefinition-test.json', resourceType: 'StructureDefinition',
        url: 'http://example.org/profile', version: '1.0.0',
      }] }));
      const reads = observePackageFileReads();
      const profiles = new Set<string>();

      await scanPackageDirectory(packageDir, profiles);

      expect(profiles).toEqual(new Set(['http://example.org/profile', 'http://example.org/profile|1.0.0']));
      expect(reads.map(file => path.basename(file)))
        .toEqual(['.index.json']);

      const onProfile = vi.fn();
      await scanPackageDirectory(packageDir, new Set(), onProfile);
      expect(onProfile).toHaveBeenCalledWith(expect.objectContaining({
        resourceType: 'StructureDefinition', url: 'http://example.org/profile', version: '1.0.0',
      }));
    });

    it.each([
      ['malformed', '{'],
      ['incomplete', JSON.stringify({ files: [] })],
      ['invalid profile', JSON.stringify({ files: [{ filename: 'StructureDefinition-test.json', resourceType: 'StructureDefinition' }] })],
    ])('falls back to resource files for a %s package index', async (_name, index) => {
      const root = await mkdtemp(path.join(tmpdir(), 'records-package-index-'));
      tempDirs.push(root);
      await addPackage(root, 'example.fhir#1.0.0', 'http://example.org/profile');
      const packageDir = path.join(root, 'example.fhir#1.0.0', 'package');
      await writeFile(path.join(packageDir, '.index.json'), index);
      const profiles = new Set<string>();

      await scanPackageDirectory(packageDir, profiles);

      expect(profiles).toEqual(new Set(['http://example.org/profile', 'http://example.org/profile|1.0.0']));
    });

    it('scans the newest release and keeps canonicals only an older release carries discoverable', async () => {
      const root = await mkdtemp(path.join(tmpdir(), 'records-package-source-walker-'));
      tempDirs.push(root);
      await addPackage(root, 'example.fhir#1.0.0', 'http://example.org/old');
      await addPackage(root, 'example.fhir#2.0.0', 'http://example.org/latest');
      const availableProfiles = new Set<string>(['http://example.org/external']);

      const result = await walkPackageSource(root, availableProfiles, {
        packageVersionPins: {},
        deduplicateEnabled: true,
      });

      expect(result.scannedCount).toBe(1);
      expect(result.skippedPackageCount).toBe(1);
      expect(result.packageDetails).toEqual([
        { name: 'example.fhir#2.0.0', profileCount: 2 },
      ]);
      expect(result.sourceProfiles).toEqual(new Set([
        'http://example.org/latest',
        'http://example.org/latest|2.0.0',
        'http://example.org/old',
        'http://example.org/old|1.0.0',
      ]));
      expect(availableProfiles).toEqual(new Set([
        'http://example.org/external',
        'http://example.org/latest',
        'http://example.org/latest|2.0.0',
        'http://example.org/old',
        'http://example.org/old|1.0.0',
      ]));
    });

    it('keeps an older release published under another package canonical discoverable', async () => {
      const root = await mkdtemp(path.join(tmpdir(), 'records-package-source-walker-'));
      tempDirs.push(root);
      await addPackage(root, 'example.fhir#1.0.0', 'http://example.org/v1/old', 'http://example.org/v1');
      await addPackage(root, 'example.fhir#2.0.0', 'http://example.org/latest');

      const result = await walkPackageSource(root, new Set<string>(), {
        packageVersionPins: {},
        deduplicateEnabled: true,
      });

      expect(result.sourceProfiles).toEqual(new Set([
        'http://example.org/latest',
        'http://example.org/latest|2.0.0',
        'http://example.org/v1/old',
        'http://example.org/v1/old|1.0.0',
      ]));
    });

    it('leaves a pinned package\'s other releases out', async () => {
      const root = await mkdtemp(path.join(tmpdir(), 'records-package-source-walker-'));
      tempDirs.push(root);
      await addPackage(root, 'example.fhir#1.0.0', 'http://example.org/old');
      await addPackage(root, 'example.fhir#2.0.0', 'http://example.org/latest');
      const availableProfiles = new Set<string>();

      const result = await walkPackageSource(root, availableProfiles, {
        packageVersionPins: { 'example.fhir': '2.0.0' },
        deduplicateEnabled: true,
      });

      expect(result.sourceProfiles).toEqual(new Set(['http://example.org/latest', 'http://example.org/latest|2.0.0']));
    });

    it('reuses unindexed directory canonical scan results across calls and invalidates when directory changes', async () => {
      const root = await mkdtemp(path.join(tmpdir(), 'records-walker-unindexed-'));
      tempDirs.push(root);
      await addPackage(root, 'example.unindexed#1.2.3', 'http://example.org/unindexed');
      const packageDir = path.join(root, 'example.unindexed#1.2.3', 'package');
      const reads = observePackageFileReads();

      const first = new Set<string>();
      await scanPackageDirectory(packageDir, first);
      expect(first).toEqual(new Set(['http://example.org/unindexed', 'http://example.org/unindexed|1.2.3']));
      const readsAfterFirst = reads.length;
      expect(readsAfterFirst).toBeGreaterThan(0);

      const second = new Set<string>();
      await scanPackageDirectory(packageDir, second);
      expect(second).toEqual(first);
      expect(reads.length).toBe(readsAfterFirst);

      // Updating the directory invalidates the stat signature so newly added profiles are found.
      await writeFile(
        path.join(packageDir, 'StructureDefinition-second.json'),
        JSON.stringify({ resourceType: 'StructureDefinition', url: 'http://example.org/second', version: '2.0.0' }),
      );
      const third = new Set<string>();
      await scanPackageDirectory(packageDir, third);
      expect(third).toEqual(new Set([
        'http://example.org/unindexed',
        'http://example.org/unindexed|1.2.3',
        'http://example.org/second',
        'http://example.org/second|2.0.0',
      ]));
    });
  });

  async function addPackage(
    root: string,
    packageName: string,
    profileUrl: string,
    canonical = 'http://example.org',
  ): Promise<void> {
    const packageDir = path.join(root, packageName, 'package');
    const version = packageName.split('#')[1];
    await mkdir(packageDir, { recursive: true });
    await writeFile(path.join(packageDir, 'package.json'), JSON.stringify({ name: packageName.split('#')[0], version, canonical }));
    await writeFile(
      path.join(packageDir, 'StructureDefinition-test.json'),
      JSON.stringify({
        resourceType: 'StructureDefinition',
        url: profileUrl,
        version,
      }),
    );
  }
});

describe("sd-loader-referenced-profile", () => {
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
});
