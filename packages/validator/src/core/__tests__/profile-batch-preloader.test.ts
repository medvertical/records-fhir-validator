import { describe, expect, it, vi } from 'vitest';
import type { ProfileCache } from '../../cache/profile-cache.js';
import { preloadProfiles } from '../profile-batch-preloader.js';
import type { SnapshotGenerator } from '../snapshot-generator.js';
import type { StructureDefinitionLoader } from '../structure-definition-loader.js';
import type { StructureDefinition } from '../structure-definition-types.js';

describe('preloadProfiles', () => {
  it('reuses cached snapshots on repeat batch runs without mutating frozen StructureDefinitions', async () => {
    const profileUrl = 'https://example.test/fhir/StructureDefinition/FrozenDiffProfile';
    const frozenDiffProfile: StructureDefinition = Object.freeze({
      resourceType: 'StructureDefinition',
      id: 'FrozenDiffProfile',
      url: profileUrl,
      name: 'FrozenDiffProfile',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'Encounter',
      baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Encounter',
      differential: Object.freeze({
        element: Object.freeze([Object.freeze({ id: 'Encounter', path: 'Encounter' })]),
      }),
    }) as StructureDefinition;

    const cacheStore = new Map<string, unknown>();
    const profileCache = {
      get: (key: string) => cacheStore.get(key),
      set: (key: string, value: unknown) => {
        cacheStore.set(key, value);
      },
      delete: (key: string) => cacheStore.delete(key),
    } as unknown as ProfileCache;

    const sdLoader = {
      resolveProfileUrl: (url: string) => url,
      matchesProfileRequest: () => true,
      loadProfilesBatch: vi.fn(async () => new Map([[profileUrl, frozenDiffProfile]])),
      cacheProfile: vi.fn(),
    } as unknown as StructureDefinitionLoader;

    const snapshotGenerator = {
      generateSnapshot: vi.fn(async () => [
        { id: 'Encounter', path: 'Encounter', min: 0, max: '*' },
      ]),
    } as unknown as SnapshotGenerator;

    await expect(
      preloadProfiles(sdLoader, profileCache, snapshotGenerator, [profileUrl], 'R4'),
    ).resolves.toBeUndefined();
    expect(snapshotGenerator.generateSnapshot).toHaveBeenCalledTimes(1);

    await expect(
      preloadProfiles(sdLoader, profileCache, snapshotGenerator, [profileUrl], 'R4'),
    ).resolves.toBeUndefined();
    expect(snapshotGenerator.generateSnapshot).toHaveBeenCalledTimes(1);
  });
});
