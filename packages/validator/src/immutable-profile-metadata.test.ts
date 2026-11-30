import { describe, expect, it, vi } from 'vitest';
import { captureValidationDependency, ImmutableProfileMetadataScope,
  withBatchProfileMetadataCache, withProfileReferenceInventorySnapshot } from './validation-dependency-snapshot.js';

describe('metadata reuse for an admitted immutable profile basis', () => {
  it('reuses package metadata across batches while returning independent values', async () => {
    const generation = new ImmutableProfileMetadataScope(), owner = {};
    const read = vi.fn(async () => ({ status: 'read', files: [{ filename: 'profile.json' }] }));
    const batch = () => generation.run(owner, () => withBatchProfileMetadataCache(() => withProfileReferenceInventorySnapshot(() =>
      captureValidationDependency('profile', 'profile-reference-package-index', '/synthetic/package', read, owner))));
    const first = await batch();
    first.files[0].filename = 'caller-mutation';
    expect((await batch()).files[0].filename).toBe('profile.json');
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('keeps dynamic batches fresh without an immutable generation', async () => {
    let revision = 0;
    const read = vi.fn(async () => ({ generation: ++revision }));
    const batch = () => withBatchProfileMetadataCache(() => captureValidationDependency(
      'profile', 'profile-reference-package-index', '/synthetic/package', read));
    await batch(); await batch();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('refreshes metadata after an owner/settings/tenant generation change or explicit clear', async () => {
    const generation = new ImmutableProfileMetadataScope(), first = {}, second = {};
    const read = vi.fn(async () => ({ files: [] }));
    const batch = (owner: object) => generation.run(owner, () => captureValidationDependency(
      'profile', 'profile-reference-fallback-inventory', '/synthetic/package', read, owner));
    await batch(first); await batch(first); await batch(second);
    generation.clear(); await batch(second);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('does not reuse selected definition bytes or conformance decisions between resource captures', async () => {
    const generation = new ImmutableProfileMetadataScope(), owner = {};
    let revision = 0;
    const read = vi.fn(async () => ({ revision: ++revision }));
    const batch = () => generation.run(owner, () => withProfileReferenceInventorySnapshot(() => captureValidationDependency(
      'profile', 'profile-reference-fallback-definition', '/synthetic/profile', read, owner)));
    expect((await batch()).revision).toBe(1);
    expect((await batch()).revision).toBe(2);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('retries unavailable inventories instead of preserving a transient failure across batches', async () => {
    const generation = new ImmutableProfileMetadataScope(), owner = {};
    const read = vi.fn().mockResolvedValueOnce({ status: 'unavailable', cause: 'resource-unreadable' })
      .mockResolvedValue({ status: 'read', profiles: [] });
    const batch = () => generation.run(owner, () => captureValidationDependency(
      'profile', 'profile-reference-fallback-inventory', '/synthetic/package', read, owner));
    expect(await batch()).toMatchObject({ status: 'unavailable' });
    expect(await batch()).toMatchObject({ status: 'read' });
    expect(await batch()).toMatchObject({ status: 'read' });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('discards a failed operation generation before a retry', async () => {
    const generation = new ImmutableProfileMetadataScope(), owner = {};
    const read = vi.fn(async () => ({ files: [] }));
    const lookup = () => captureValidationDependency('profile', 'profile-reference-package-index', '/synthetic/package', read, owner);
    await expect(generation.run(owner, async () => { await lookup(); throw new Error('admission failed'); }))
      .rejects.toThrow('admission failed');
    await generation.run(owner, lookup);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('keeps two concurrent immutable owners isolated', async () => {
    const generation = new ImmutableProfileMetadataScope();
    const reads = [vi.fn(async () => 'first'), vi.fn(async () => 'second')];
    const batch = (owner: object, index: number) => generation.run(owner, async () => {
      await Promise.resolve();
      return captureValidationDependency('profile', 'profile-reference-package-index', '/synthetic/package', reads[index], owner);
    });
    expect(await Promise.all([batch({}, 0), batch({}, 1)])).toEqual(['first', 'second']);
    expect(reads.map(read => read.mock.calls.length)).toEqual([1, 1]);
  });
});
