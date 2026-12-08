import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_ENGINE_VALIDATION_SETTINGS_R4 as DEFAULT_VALIDATION_SETTINGS_R4 } from '@records-fhir/validation-types';
import { setProfileSource, type ProfileSource } from '../../persistence/index.js';
import { StructureDefinitionLoader } from '../structure-definition-loader.js';
import type { StructureDefinition } from '../structure-definition-types.js';

const canonical = 'http://hl7.org/fhir/StructureDefinition/Patient';
const context = { organizationId: 1, serverId: 2, terminologySnapshotSha256: 'a'.repeat(64) };
const profile: StructureDefinition = { resourceType: 'StructureDefinition', url: canonical,
  version: '4.0.1', fhirVersion: '4.0.1', type: 'Patient', kind: 'resource',
  snapshot: { element: [{ id: 'Patient', path: 'Patient', min: 0, max: '*' }] } };
const directories: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks(); setProfileSource({});
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

async function createLoader() {
  const root = await mkdtemp(join(tmpdir(), 'records-core-settings-')); directories.push(root);
  const directory = join(root, 'hl7.fhir.r4.core#4.0.1', 'package'); await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'package.json'), JSON.stringify({ name: 'hl7.fhir.r4.core', version: '4.0.1', fhirVersions: ['4.0.1'] }));
  await writeFile(join(directory, 'StructureDefinition-Patient.json'), JSON.stringify(profile));
  const loader = new StructureDefinitionLoader(root, null, { autoDownload: false, prewarmProfileSource: false });
  await loader.waitForInitialization(); loader.setPackageVersionPins({ 'hl7.fhir.r4.core': '4.0.1' });
  return loader;
}
const read = (loader: StructureDefinitionLoader, referenced: boolean, url: string) => referenced
  ? loader.loadReferencedProfile(url, null, 'R4') : loader.loadProfile(url, 'R4');

describe('core profile resolution settings isolation', () => {
  it.each([false, true])('retains scoped content checks without copying unused host settings (referenced=%s)', async referenced => {
    const loader = await createLoader();
    const assertSnapshotProfile = vi.fn<NonNullable<ProfileSource['assertSnapshotProfile']>>(async () => {});
    const resolveProfile = vi.fn<NonNullable<ProfileSource['resolveProfile']>>(async () => null);
    setProfileSource({ assertSnapshotProfile, resolveProfile, isSnapshotProfileUnavailable: async () => false });
    loader.setProfileResolutionContext(context, structuredClone(DEFAULT_VALIDATION_SETTINGS_R4));
    const clone = vi.spyOn(globalThis, 'structuredClone');
    await expect(read(loader, referenced, canonical)).resolves.toMatchObject({ url: canonical, version: '4.0.1' });
    expect(clone.mock.calls.filter(([value]) => value && typeof value === 'object' && Object.hasOwn(value, 'aspects'))).toHaveLength(0);
    expect(resolveProfile).not.toHaveBeenCalled();
    expect(assertSnapshotProfile).toHaveBeenCalledWith(canonical, expect.objectContaining({ url: canonical }), context, undefined);
  });

  it.each([false, true])('still rejects the host snapshot guard for core content (referenced=%s)', async referenced => {
    const loader = await createLoader();
    const failure = new Error('Snapshot profile content changed');
    const assertSnapshotProfile = vi.fn<NonNullable<ProfileSource['assertSnapshotProfile']>>(async () => { throw failure; });
    setProfileSource({ assertSnapshotProfile, isSnapshotProfileUnavailable: async () => false });
    loader.setProfileResolutionContext(context, structuredClone(DEFAULT_VALIDATION_SETTINGS_R4));
    await expect(read(loader, referenced, canonical)).rejects.toBe(failure);
    expect(assertSnapshotProfile).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])('keeps detached settings for every tenant-host lookup (referenced=%s)', async referenced => {
    const loader = await createLoader(), tenantCanonical = 'https://example.test/StructureDefinition/Patient';
    const settings = structuredClone(DEFAULT_VALIDATION_SETTINGS_R4), original = structuredClone(settings);
    const resolveProfile = vi.fn<NonNullable<ProfileSource['resolveProfile']>>(async (_url, _version, supplied, suppliedContext) => {
      expect(supplied).toEqual(original); expect(suppliedContext).toMatchObject({ organizationId: 1, serverId: 2 });
      supplied!.performance.batchSize = 789;
      return { ...profile, url: tenantCanonical };
    });
    setProfileSource({ resolveProfile });
    loader.setProfileResolutionContext({ organizationId: 1, serverId: 2 }, settings);
    settings.performance.batchSize = 123;
    await expect(read(loader, referenced, tenantCanonical)).resolves.toMatchObject({ url: tenantCanonical });
    await expect(read(loader, referenced, tenantCanonical)).resolves.toMatchObject({ url: tenantCanonical });
    expect(resolveProfile).toHaveBeenCalledTimes(2);
  });
});
