import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { observePackageFileReads } from './fixtures/package-file-read-observer';
import { loadFromLocalCache } from '../sd-loader-filesystem';
import { clearSharedPackageProfileIndexCaches, PackageProfileIndexCache } from '../sd-loader-package-profile-index';

function makeStructureDefinition(url: string, version = '1.0.0', type = 'Patient'): string {
  return JSON.stringify({
    resourceType: 'StructureDefinition',
    id: url.split('/').pop(),
    url,
    version,
    type,
    kind: 'resource',
    fhirVersion: '4.0.1',
    snapshot: { element: [{ path: type }] },
  });
}

describe('sd-loader unindexed package directory caching', () => {
  const roots: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    clearSharedPackageProfileIndexCaches();
    await Promise.all(roots.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
  });

  it('ignores parent package root files when package/ content directory exists', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'sd-parent-skip-'));
    roots.push(root);
    const pkgRoot = path.join(root, 'example.nested#1.0.0');
    const contentDir = path.join(pkgRoot, 'package');
    await mkdir(contentDir, { recursive: true });
    await writeFile(path.join(contentDir, 'package.json'), JSON.stringify({ name: 'example.nested', version: '1.0.0' }));
    await writeFile(
      path.join(contentDir, 'StructureDefinition-inside.json'),
      makeStructureDefinition('http://example.test/StructureDefinition/Inside'),
    );
    await writeFile(
      path.join(pkgRoot, 'StructureDefinition-parent-leak.json'),
      makeStructureDefinition('http://example.test/StructureDefinition/ParentLeak'),
    );
    await writeFile(path.join(pkgRoot, '.records-prepared-profiles.json'), '{"corrupt-parent":true}');

    const reads = observePackageFileReads();
    const indexCache = new PackageProfileIndexCache();

    await expect(
      loadFromLocalCache('http://example.test/StructureDefinition/ParentLeak', [root], 'R4', {}, indexCache),
    ).resolves.toBeNull();
    expect(reads.some(file => path.basename(file) === '.records-prepared-profiles.json')).toBe(false);
    expect(reads.some(file => path.basename(file) === 'StructureDefinition-parent-leak.json')).toBe(false);
  });

  it('caches unindexed directory canonicals across misses and invalidates on directory changes', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'sd-unindexed-cache-'));
    roots.push(root);
    const contentDir = path.join(root, 'example.unindexed#1.0.0', 'package');
    await mkdir(contentDir, { recursive: true });
    await writeFile(path.join(contentDir, 'package.json'), JSON.stringify({ name: 'example.unindexed', version: '1.0.0' }));
    await writeFile(
      path.join(contentDir, 'StructureDefinition-existing.json'),
      makeStructureDefinition('http://example.test/StructureDefinition/Existing'),
    );

    const indexCache = new PackageProfileIndexCache();
    const reads = observePackageFileReads();

    await expect(
      loadFromLocalCache('http://example.test/StructureDefinition/AbsentA', [root], 'R4', {}, indexCache),
    ).resolves.toBeNull();
    const readsAfterFirstMiss = reads.length;
    expect(reads.some(file => path.basename(file) === 'StructureDefinition-existing.json')).toBe(true);

    // Second miss for a different canonical must reuse the cached directory index (no re-read).
    await expect(
      loadFromLocalCache('http://example.test/StructureDefinition/AbsentB', [root], 'R4', {}, indexCache),
    ).resolves.toBeNull();
    expect(reads.length).toBe(readsAfterFirstMiss);

    // Adding a profile to the unindexed directory updates its stat signature and makes it discoverable.
    await writeFile(
      path.join(contentDir, 'StructureDefinition-added.json'),
      makeStructureDefinition('http://example.test/StructureDefinition/AbsentB'),
    );
    await expect(
      loadFromLocalCache('http://example.test/StructureDefinition/AbsentB', [root], 'R4', {}, indexCache),
    ).resolves.toMatchObject({ url: 'http://example.test/StructureDefinition/AbsentB' });
  });
});
