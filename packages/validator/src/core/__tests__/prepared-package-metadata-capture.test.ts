import { describe, expect, it, vi } from 'vitest';
import { captureValidationDependency, withBatchProfileMetadataCache } from '../../validation-dependency-snapshot.js';
import { PreparedProfileBasisChangedError, withPackageCatalogPreparation } from '../package-catalog-preparation.js';

const operation = 'profile-reference-installed-manifests';
const manifest = (version: string) => [{ ref: { name: 'example.ig', version: '1' }, canonical: 'https://example.test',
  fhirVersions: ['4.0.1'], dependencies: [{ name: 'example.dependency', version }], storeRank: 0 }];

describe('prepared dependency metadata capture', () => {
  it('checks package dependency metadata before accepting a batch', async () => {
    let current = manifest('1');
    const read = vi.fn(async () => structuredClone(current));
    await expect(withBatchProfileMetadataCache(() => withPackageCatalogPreparation(async () => {
      const original = await captureValidationDependency('profile', operation, ['/packages'], read);
      current = manifest('2');
      expect(await captureValidationDependency('profile', operation, ['/packages'], read)).toEqual(original);
      expect(read).toHaveBeenCalledTimes(1);
    }))).rejects.toBeInstanceOf(PreparedProfileBasisChangedError);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('keeps unavailable manifest candidates fresh', async () => {
    const unavailable = [{ ref: { name: 'example.ig', version: '1' }, storeRank: 0,
      packageDirectory: '/packages/example.ig#1', unavailableCause: 'manifest-unreadable' }];
    const read = vi.fn(async () => unavailable);
    await withBatchProfileMetadataCache(() => withPackageCatalogPreparation(async () => {
      await captureValidationDependency('profile', operation, ['/packages'], read);
      await captureValidationDependency('profile', operation, ['/packages'], read);
    }));
    expect(read).toHaveBeenCalledTimes(2);
  });
});
