import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearProfileReferencePackageIndexCache,
  readPackageReference,
  setProfileReferencePackageIndexCacheMaxEntriesForTesting,
} from '../profile-reference-package-inventory';
import { clearProfileReferenceFallbackCatalog } from '../profile-reference-fallback-catalog';
import type { StructureDefinition } from '../structure-definition-types';
import {
  createValidationDependencySnapshot,
  withBatchProfileMetadataCache,
  withProfileReferenceInventorySnapshot,
} from '../../validation-dependency-snapshot';
import { withPackageCatalogPreparation } from '../package-catalog-preparation';

const roots: string[] = [];
const firstUrl = 'https://index-cache.test/StructureDefinition/First';
const secondUrl = 'https://index-cache.test/StructureDefinition/Second';

function definition(url: string, min = 1, version = '1.0.0'): StructureDefinition {
  return {
    resourceType: 'StructureDefinition',
    url,
    version,
    fhirVersion: '4.0.1',
    name: 'IndexCachePatient',
    type: 'Patient',
    kind: 'resource',
    status: 'active',
    abstract: false,
    snapshot: {
      element: [
        { id: 'Patient', path: 'Patient', min: 0, max: '*' },
        { id: 'Patient.active', path: 'Patient.active', min, max: '1', type: [{ code: 'boolean' }] },
      ],
    },
  };
}

function activeMin(profile: StructureDefinition): number | undefined {
  return profile.snapshot?.element.find(element => element.path === 'Patient.active')?.min;
}

async function createTempRoot(): Promise<string> {
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'records-pkg-index-cache-')));
  roots.push(root);
  return root;
}

async function createPackageDir(
  root: string,
  name: string,
  entries: Array<{ resourceType: string; url?: string; version?: string; filename?: string }> | null,
  profiles: Array<{ filename: string; sd: StructureDefinition }> = [],
): Promise<string> {
  const folder = join(root, name, 'package');
  await fs.mkdir(folder, { recursive: true });
  for (const profile of profiles) {
    await fs.writeFile(join(folder, profile.filename), JSON.stringify(profile.sd));
  }
  if (entries !== null) {
    await fs.writeFile(join(folder, '.index.json'), JSON.stringify({ 'index-version': 2, files: entries }));
  }
  return folder;
}

function observeIndexOpens(targetIndexPath?: string): { count: () => number; paths: string[] } {
  const paths: string[] = [];
  const origOpen = fs.open.bind(fs);
  const expected = targetIndexPath ? resolve(targetIndexPath) : undefined;
  vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
    const file = resolve(String(args[0]));
    if (expected ? file === expected : file.endsWith(`${join('', '.index.json')}`)) {
      paths.push(file);
    }
    return origOpen(...args);
  });
  return { count: () => paths.length, paths };
}

afterEach(async () => {
  vi.restoreAllMocks();
  setProfileReferencePackageIndexCacheMaxEntriesForTesting();
  clearProfileReferencePackageIndexCache();
  clearProfileReferenceFallbackCatalog();
  await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});

describe('profile-reference-package-inventory .index.json cache and canonical index', () => {
  it('serves repeated lookups with zero repeated .index.json file opens and reloads after cache clear', async () => {
    const root = await createTempRoot();
    const folder = await createPackageDir(
      root,
      'example.cached#1.0.0',
      [
        { resourceType: 'StructureDefinition', url: firstUrl, version: '1.0.0', filename: 'SD-first.json' },
        { resourceType: 'StructureDefinition', url: secondUrl, version: '1.0.0', filename: 'SD-second.json' },
      ],
      [
        { filename: 'SD-first.json', sd: definition(firstUrl, 0) },
        { filename: 'SD-second.json', sd: definition(secondUrl, 1) },
      ],
    );

    const opens = observeIndexOpens(join(folder, '.index.json'));

    const first = await readPackageReference(folder, firstUrl, 'R4', undefined, false);
    expect(first.status).toBe('found');
    if (first.status === 'found') expect(activeMin(first.profile)).toBe(0);
    expect(opens.count()).toBe(1);

    // Repeated direct calls and separate per-resource inventory snapshots reuse the cached index.
    const second = await readPackageReference(folder, secondUrl, 'R4', undefined, false);
    expect(second.status).toBe('found');
    if (second.status === 'found') expect(activeMin(second.profile)).toBe(1);

    for (let i = 0; i < 5; i++) {
      const snapResult = await withProfileReferenceInventorySnapshot(() =>
        readPackageReference(folder, i % 2 === 0 ? firstUrl : secondUrl, 'R4', undefined, false),
      );
      expect(snapResult.status).toBe('found');
    }
    expect(opens.count()).toBe(1);

    clearProfileReferencePackageIndexCache();
    const afterClear = await readPackageReference(folder, firstUrl, 'R4', undefined, false);
    expect(afterClear.status).toBe('found');
    expect(opens.count()).toBe(2);
  });

  it('uses O(1) canonical URL map lookup without linear Array.prototype.filter scans and preserves multi-version selection', async () => {
    const root = await createTempRoot();
    const entries: Array<{ resourceType: string; url?: string; version?: string; filename?: string }> = [];
    for (let i = 0; i < 1500; i++) {
      entries.push({
        resourceType: i % 2 === 0 ? 'StructureDefinition' : 'ValueSet',
        url: `https://index-cache.test/Resource/Filler-${i}`,
        version: '1.0.0',
        filename: `Filler-${i}.json`,
      });
    }
    // Add two versions of the same canonical URL + a prototype-named URL + an entry missing filename.
    entries.push(
      { resourceType: 'StructureDefinition', url: firstUrl, version: '1.0.0', filename: 'SD-v1.json' },
      { resourceType: 'StructureDefinition', url: firstUrl, version: '2.0.0', filename: 'SD-v2.json' },
      { resourceType: 'StructureDefinition', url: 'https://index-cache.test/NoFile', version: '1.0.0' },
      { resourceType: 'ValueSet', url: firstUrl, version: '9.0.0', filename: 'VS-ignored.json' },
    );

    const folder = await createPackageDir(root, 'example.large#1.0.0', entries, [
      { filename: 'SD-v1.json', sd: definition(firstUrl, 0, '1.0.0') },
      { filename: 'SD-v2.json', sd: definition(firstUrl, 1, '2.0.0') },
    ]);

    // Warm the index cache.
    const warm = await readPackageReference(folder, firstUrl, 'R4', undefined, false);
    expect(warm.status).toBe('found');
    if (warm.status === 'found') {
      expect(warm.profile.version).toBe('2.0.0');
      expect(activeMin(warm.profile)).toBe(1);
    }

    // Verify O(1) map lookup does not scan index.files via Array.prototype.filter on hits.
    const filterSpy = vi.spyOn(Array.prototype, 'filter');
    const hitDirect = await readPackageReference(folder, `${firstUrl}|1.0.0`, 'R4', undefined, false);
    expect(hitDirect.status).toBe('found');
    if (hitDirect.status === 'found') {
      expect(hitDirect.profile.version).toBe('1.0.0');
      expect(activeMin(hitDirect.profile)).toBe(0);
    }

    const hitSnapshot = await withProfileReferenceInventorySnapshot(() =>
      readPackageReference(folder, firstUrl, 'R4', undefined, false),
    );
    expect(hitSnapshot.status).toBe('found');
    if (hitSnapshot.status === 'found') expect(hitSnapshot.profile.version).toBe('2.0.0');

    // No filter call should have iterated over the 1500+ index.files array.
    const largeFilterCalls = filterSpy.mock.contexts.filter(
      ctx => Array.isArray(ctx) && ctx.length >= 1500,
    );
    expect(largeFilterCalls).toHaveLength(0);
    filterSpy.mockRestore();

    // Missing filename on a declared StructureDefinition still returns index-unreadable.
    expect(
      await readPackageReference(folder, 'https://index-cache.test/NoFile', 'R4', undefined, false),
    ).toEqual({ status: 'unavailable', cause: 'index-unreadable' });

    // Prototype property names do not collide with Map lookups.
    expect(await readPackageReference(folder, 'constructor', 'R4', undefined, false)).toEqual({
      status: 'absent',
    });
  });

  it('invalidates cached .index.json immediately on in-place modification, corruption, or deletion', async () => {
    const root = await createTempRoot();
    const folder = await createPackageDir(
      root,
      'example.mutate#1.0.0',
      [{ resourceType: 'StructureDefinition', url: firstUrl, version: '1.0.0', filename: 'SD-a.json' }],
      [
        { filename: 'SD-a.json', sd: definition(firstUrl, 0) },
        { filename: 'SD-b.json', sd: definition(firstUrl, 1) },
      ],
    );
    const indexPath = join(folder, '.index.json');
    const opens = observeIndexOpens(indexPath);

    const initial = await readPackageReference(folder, firstUrl, 'R4', undefined, false);
    expect(initial.status).toBe('found');
    if (initial.status === 'found') expect(activeMin(initial.profile)).toBe(0);
    expect(opens.count()).toBe(1);

    // 1. In-place modification of .index.json to point at SD-b.json (same byte length!).
    await fs.writeFile(
      indexPath,
      JSON.stringify({
        'index-version': 2,
        files: [{ resourceType: 'StructureDefinition', url: firstUrl, version: '1.0.0', filename: 'SD-b.json' }],
      }),
    );
    const modified = await readPackageReference(folder, firstUrl, 'R4', undefined, false);
    expect(modified.status).toBe('found');
    if (modified.status === 'found') expect(activeMin(modified.profile)).toBe(1);
    expect(opens.count()).toBe(2);

    // Unchanged after modification -> hits cache again.
    expect((await readPackageReference(folder, firstUrl, 'R4', undefined, false)).status).toBe('found');
    expect(opens.count()).toBe(2);

    // 2. Corrupting .index.json invalidates cache and returns index-unreadable (never stale).
    await fs.writeFile(indexPath, '{corrupted');
    expect(await readPackageReference(folder, firstUrl, 'R4', undefined, false)).toEqual({
      status: 'unavailable',
      cause: 'index-unreadable',
    });
    expect(opens.count()).toBe(3);

    // 3. Restoring then deleting .index.json transitions cleanly to fallback read and caches absence.
    await fs.writeFile(
      indexPath,
      JSON.stringify({
        'index-version': 2,
        files: [{ resourceType: 'StructureDefinition', url: firstUrl, version: '1.0.0', filename: 'SD-a.json' }],
      }),
    );
    const restored = await readPackageReference(folder, firstUrl, 'R4', undefined, false);
    expect(restored.status).toBe('found');
    if (restored.status === 'found') expect(activeMin(restored.profile)).toBe(0);

    await fs.rm(indexPath);
    await fs.rm(join(folder, 'SD-a.json'));
    const afterDelete = await readPackageReference(folder, firstUrl, 'R4', undefined, false);
    expect(afterDelete.status).toBe('found');
    if (afterDelete.status === 'found') expect(activeMin(afterDelete.profile)).toBe(1);
  });

  it('rejects escaping and dangling .index.json symlinks even after a valid index was cached', async () => {
    const root = await createTempRoot();
    const foreign = join(root, 'foreign');
    await fs.mkdir(foreign, { recursive: true });
    const foreignIndex = join(foreign, '.index.json');
    await fs.writeFile(
      foreignIndex,
      JSON.stringify({
        'index-version': 2,
        files: [{ resourceType: 'StructureDefinition', url: firstUrl, version: '1.0.0', filename: 'SD-first.json' }],
      }),
    );

    const folder = await createPackageDir(
      root,
      'example.symlink#1.0.0',
      [{ resourceType: 'StructureDefinition', url: firstUrl, version: '1.0.0', filename: 'SD-first.json' }],
      [{ filename: 'SD-first.json', sd: definition(firstUrl, 1) }],
    );
    const indexPath = join(folder, '.index.json');

    // Warm the cache on a valid regular .index.json.
    expect((await readPackageReference(folder, firstUrl, 'R4', undefined, false)).status).toBe('found');

    // Replace .index.json with a symlink escaping outside the package boundary.
    await fs.rm(indexPath);
    await fs.symlink(foreignIndex, indexPath);
    expect(await readPackageReference(folder, firstUrl, 'R4', undefined, false)).toEqual({
      status: 'unavailable',
      cause: 'unsafe-file',
    });

    // Replace with a dangling symlink inside the package boundary.
    await fs.rm(indexPath);
    await fs.symlink(join(folder, 'nonexistent-index.json'), indexPath);
    expect(await readPackageReference(folder, firstUrl, 'R4', undefined, false)).toEqual({
      status: 'unavailable',
      cause: 'unsafe-file',
    });

    // Stable inner symlink inside the package boundary is accepted, cached, and invalidated when its target changes.
    await fs.rm(indexPath);
    const innerTarget = join(folder, 'real-index.json');
    await fs.writeFile(
      innerTarget,
      JSON.stringify({
        'index-version': 2,
        files: [{ resourceType: 'StructureDefinition', url: firstUrl, version: '1.0.0', filename: 'SD-first.json' }],
      }),
    );
    await fs.symlink(innerTarget, indexPath);
    const opens = observeIndexOpens(innerTarget);
    expect((await readPackageReference(folder, firstUrl, 'R4', undefined, false)).status).toBe('found');
    expect((await readPackageReference(folder, firstUrl, 'R4', undefined, false)).status).toBe('found');
    expect(opens.count()).toBe(1);

    // Mutating the inner symlink target invalidates the cache immediately.
    await fs.writeFile(join(folder, 'SD-second.json'), JSON.stringify(definition(secondUrl, 0)));
    await fs.writeFile(
      innerTarget,
      JSON.stringify({
        'index-version': 2,
        files: [{ resourceType: 'StructureDefinition', url: secondUrl, version: '1.0.0', filename: 'SD-second.json' }],
      }),
    );
    const updated = await readPackageReference(folder, secondUrl, 'R4', undefined, false);
    expect(updated.status).toBe('found');
    if (updated.status === 'found') expect(activeMin(updated.profile)).toBe(0);
    expect(opens.count()).toBe(2);
  });

  it('invalidates cached index when a directory symlink alias is retargeted or the directory is replaced in place', async () => {
    const root = await createTempRoot();
    const pkgA = await createPackageDir(
      root,
      'example.a#1.0.0',
      [{ resourceType: 'StructureDefinition', url: firstUrl, version: '1.0.0', filename: 'SD-a.json' }],
      [{ filename: 'SD-a.json', sd: definition(firstUrl, 0) }],
    );
    const pkgB = await createPackageDir(
      root,
      'example.b#1.0.0',
      [{ resourceType: 'StructureDefinition', url: firstUrl, version: '1.0.0', filename: 'SD-b.json' }],
      [{ filename: 'SD-b.json', sd: definition(firstUrl, 1) }],
    );
    const alias = join(root, 'package-alias');
    await fs.symlink(pkgA, alias, 'dir');

    const fromA = await readPackageReference(alias, firstUrl, 'R4', undefined, false);
    expect(fromA.status).toBe('found');
    if (fromA.status === 'found') expect(activeMin(fromA.profile)).toBe(0);

    // Retarget alias to pkgB -> cache must miss and read from pkgB.
    await fs.rm(alias);
    await fs.symlink(pkgB, alias, 'dir');
    const fromB = await readPackageReference(alias, firstUrl, 'R4', undefined, false);
    expect(fromB.status).toBe('found');
    if (fromB.status === 'found') expect(activeMin(fromB.profile)).toBe(1);

    // Same-path directory replacement (new inode at same path).
    const replaced = join(root, 'replaced-owner');
    await fs.rename(pkgB, replaced);
    await fs.mkdir(pkgB, { recursive: true });
    await fs.writeFile(join(pkgB, 'SD-c.json'), JSON.stringify(definition(firstUrl, 0)));
    await fs.writeFile(
      join(pkgB, '.index.json'),
      JSON.stringify({
        'index-version': 2,
        files: [{ resourceType: 'StructureDefinition', url: firstUrl, version: '1.0.0', filename: 'SD-c.json' }],
      }),
    );
    const afterReplace = await readPackageReference(alias, firstUrl, 'R4', undefined, false);
    expect(afterReplace.status).toBe('found');
    if (afterReplace.status === 'found') expect(activeMin(afterReplace.profile)).toBe(0);
  });

  it('caches absent .index.json results and invalidates immediately when .index.json appears or becomes a dangling link', async () => {
    const root = await createTempRoot();
    const folder = await createPackageDir(root, 'example.absent#1.0.0', null, [
      { filename: 'SD-first.json', sd: definition(firstUrl, 0) },
    ]);
    const indexPath = resolve(join(folder, '.index.json'));

    const origRealpath = fs.realpath.bind(fs);
    let indexRealpathProbes = 0;
    vi.spyOn(fs, 'realpath').mockImplementation(async (...args) => {
      if (resolve(String(args[0])) === indexPath) indexRealpathProbes++;
      return origRealpath(...args);
    });
    const opens = observeIndexOpens(indexPath);

    // First lookup misses the cache and probes .index.json through readStablePackageFile.
    const first = await readPackageReference(folder, firstUrl, 'R4', undefined, false);
    expect(first.status).toBe('found');
    if (first.status === 'found') expect(activeMin(first.profile)).toBe(0);
    expect(indexRealpathProbes).toBe(1);
    expect(opens.count()).toBe(0);

    // Subsequent lookups hit the cached absent entry without re-entering readStablePackageFile.
    for (let i = 0; i < 4; i++) {
      const again = await readPackageReference(folder, firstUrl, 'R4', undefined, false);
      expect(again.status).toBe('found');
    }
    expect(indexRealpathProbes).toBe(1);
    expect(opens.count()).toBe(0);

    // Creating a dangling symlink invalidates the absent cache and rejects as unsafe-file.
    await fs.symlink(join(folder, 'missing-target.json'), indexPath);
    expect(await readPackageReference(folder, firstUrl, 'R4', undefined, false)).toEqual({
      status: 'unavailable',
      cause: 'unsafe-file',
    });

    // Replacing with a real .index.json transitions cleanly to a cached read entry.
    await fs.rm(indexPath);
    await fs.writeFile(join(folder, 'SD-second.json'), JSON.stringify(definition(secondUrl, 1)));
    await fs.writeFile(
      indexPath,
      JSON.stringify({
        'index-version': 2,
        files: [{ resourceType: 'StructureDefinition', url: secondUrl, version: '1.0.0', filename: 'SD-second.json' }],
      }),
    );
    const created = await readPackageReference(folder, secondUrl, 'R4', undefined, false);
    expect(created.status).toBe('found');
    if (created.status === 'found') expect(activeMin(created.profile)).toBe(1);
    expect(opens.count()).toBe(1);

    // Subsequent lookup hits the newly cached read entry (0 extra opens).
    expect((await readPackageReference(folder, secondUrl, 'R4', undefined, false)).status).toBe('found');
    expect(opens.count()).toBe(1);
  });

  it('does not repopulate a cleared cache from an in-flight .index.json read', async () => {
    const root = await createTempRoot();
    const folder = await createPackageDir(
      root,
      'example.inflight#1.0.0',
      [{ resourceType: 'StructureDefinition', url: firstUrl, version: '1.0.0', filename: 'SD-first.json' }],
      [{ filename: 'SD-first.json', sd: definition(firstUrl, 1) }],
    );
    const indexPath = resolve(join(folder, '.index.json'));

    const origOpen = fs.open.bind(fs);
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>(resolveEntered => { enter = resolveEntered; });
    const blocked = new Promise<void>(resolveBlocked => { release = resolveBlocked; });
    let openCount = 0;

    vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      if (resolve(String(args[0])) === indexPath) {
        openCount++;
        if (openCount === 1) {
          enter();
          await blocked;
        }
      }
      return origOpen(...args);
    });

    const firstPromise = readPackageReference(folder, firstUrl, 'R4', undefined, false);
    await entered;
    clearProfileReferencePackageIndexCache();
    release();

    expect((await firstPromise).status).toBe('found');
    expect(openCount).toBe(1);

    // Because cache was cleared while the first read was in flight, the next call must re-read.
    expect((await readPackageReference(folder, firstUrl, 'R4', undefined, false)).status).toBe('found');
    expect(openCount).toBe(2);
    // And now it is cached for subsequent calls.
    expect((await readPackageReference(folder, firstUrl, 'R4', undefined, false)).status).toBe('found');
    expect(openCount).toBe(2);
  });

  it('enforces bounded LRU eviction and preserves dependency snapshot serialization parity', async () => {
    const root = await createTempRoot();

    // 1. Verify dependency snapshot serialization hash parity between cold and warm cache hits.
    const parityFolder = await createPackageDir(
      root,
      'example.parity#1.0.0',
      [
        { resourceType: 'StructureDefinition', url: firstUrl, version: '1.0.0', filename: 'SD-first.json' },
        { resourceType: 'StructureDefinition', url: secondUrl, version: '1.0.0', filename: 'SD-second.json' },
      ],
      [
        { filename: 'SD-first.json', sd: definition(firstUrl, 0) },
        { filename: 'SD-second.json', sd: definition(secondUrl, 1) },
      ],
    );

    clearProfileReferencePackageIndexCache();
    const coldSnapshot = createValidationDependencySnapshot();
    await coldSnapshot.run(async () => {
      expect((await readPackageReference(parityFolder, firstUrl, 'R4', undefined, false)).status).toBe('found');
      // Second lookup in the same snapshot replays the captured PackageIndex cleanly.
      expect((await readPackageReference(parityFolder, secondUrl, 'R4', undefined, false)).status).toBe('found');
    });

    const warmSnapshot = createValidationDependencySnapshot();
    await warmSnapshot.run(async () => {
      expect((await readPackageReference(parityFolder, firstUrl, 'R4', undefined, false)).status).toBe('found');
      expect((await readPackageReference(parityFolder, secondUrl, 'R4', undefined, false)).status).toBe('found');
    });

    const coldEvidence = coldSnapshot.evidence();
    const warmEvidence = warmSnapshot.evidence();
    expect(coldEvidence.status).toBe('captured');
    expect(warmEvidence.status).toBe('captured');
    expect(warmEvidence.hash).toBe(coldEvidence.hash);

    // 2. Verify bounded LRU eviction cleanly evicts the oldest entry when exceeding capacity.
    clearProfileReferencePackageIndexCache();
    setProfileReferencePackageIndexCacheMaxEntriesForTesting(16);
    const folders: string[] = [];
    for (let i = 0; i < 20; i++) {
      const folder = await createPackageDir(
        root,
        `lru-pkg-${i}#1.0.0`,
        [{ resourceType: 'StructureDefinition', url: firstUrl, version: '1.0.0', filename: 'SD-first.json' }],
        [{ filename: 'SD-first.json', sd: definition(firstUrl, 1) }],
      );
      folders.push(folder);
    }

    const opens = observeIndexOpens();
    for (const folder of folders) {
      expect((await readPackageReference(folder, firstUrl, 'R4', undefined, false)).status).toBe('found');
    }
    expect(opens.count()).toBe(20);

    // Most recently used entry (19) is still cached -> 0 new opens.
    expect((await readPackageReference(folders[19], firstUrl, 'R4', undefined, false)).status).toBe('found');
    expect(opens.count()).toBe(20);

    // Oldest entry (0) was evicted -> 1 new open.
    expect((await readPackageReference(folders[0], firstUrl, 'R4', undefined, false)).status).toBe('found');
    expect(opens.count()).toBe(21);
  });

  it('skips fallback scans on misses when .index.json accounts for all files, and falls back once an unlisted file appears', async () => {
    const root = await createTempRoot();
    const folder = await createPackageDir(
      root,
      'example.complete-index#1.0.0',
      [
        { resourceType: 'StructureDefinition', url: firstUrl, version: '1.0.0', filename: 'SD-first.json' },
        { resourceType: 'CodeSystem', url: 'https://index-cache.test/CodeSystem/cs', version: '1.0.0', filename: 'CS.json' },
      ],
      [
        { filename: 'SD-first.json', sd: definition(firstUrl, 0) },
        { filename: 'CS.json', sd: { resourceType: 'CodeSystem', url: 'https://index-cache.test/CodeSystem/cs' } as unknown as StructureDefinition },
      ],
    );

    const opens = observeIndexOpens(join(folder, 'CS.json'));
    const miss = await readPackageReference(folder, secondUrl, 'R4', undefined, false);
    expect(miss).toEqual({ status: 'absent' });
    expect(opens.count()).toBe(0);

    // Adding an unlisted file changes directorySignature, invalidates completeness, and discovers it via fallback.
    await fs.writeFile(join(folder, 'SD-unlisted.json'), JSON.stringify(definition(secondUrl, 1)));
    const added = await readPackageReference(folder, secondUrl, 'R4', undefined, false);
    expect(added.status).toBe('found');
    if (added.status === 'found') expect(activeMin(added.profile)).toBe(1);
    expect(opens.count()).toBeGreaterThanOrEqual(1);
  });

  it('preserves verified index completeness across snapshot, batch metadata, and prepared catalog clones without fallback scans', async () => {
    const root = await createTempRoot();
    const folder = await createPackageDir(
      root,
      'example.snapshot-complete#1.0.0',
      [
        { resourceType: 'StructureDefinition', url: firstUrl, version: '1.0.0', filename: 'SD-first.json' },
        { resourceType: 'CodeSystem', url: 'https://index-cache.test/CodeSystem/cs', version: '1.0.0', filename: 'CS.json' },
      ],
      [
        { filename: 'SD-first.json', sd: definition(firstUrl, 0) },
        { filename: 'CS.json', sd: { resourceType: 'CodeSystem', url: 'https://index-cache.test/CodeSystem/cs' } as unknown as StructureDefinition },
      ],
    );

    const thirdUrl = 'https://index-cache.test/StructureDefinition/Third';
    const fourthUrl = 'https://index-cache.test/StructureDefinition/Fourth';
    const csOpens = observeIndexOpens(join(folder, 'CS.json'));

    // 1. Multiple misses inside the same inventory snapshot (reusing cloned snapshot entry) must skip fallback scans.
    await withProfileReferenceInventorySnapshot(async () => {
      expect(await readPackageReference(folder, secondUrl, 'R4', undefined, false)).toEqual({ status: 'absent' });
      expect(await readPackageReference(folder, thirdUrl, 'R4', undefined, false)).toEqual({ status: 'absent' });
      expect(await readPackageReference(folder, fourthUrl, 'R4', undefined, false)).toEqual({ status: 'absent' });
    });
    expect(csOpens.count()).toBe(0);

    // 2. Full dependency snapshot replays preserve completeness and maintain cold/warm evidence hash parity.
    clearProfileReferencePackageIndexCache();
    const coldSnapshot = createValidationDependencySnapshot();
    await coldSnapshot.run(async () => {
      expect(await readPackageReference(folder, secondUrl, 'R4', undefined, false)).toEqual({ status: 'absent' });
      expect(await readPackageReference(folder, thirdUrl, 'R4', undefined, false)).toEqual({ status: 'absent' });
    });
    const warmSnapshot = createValidationDependencySnapshot();
    await warmSnapshot.run(async () => {
      expect(await readPackageReference(folder, secondUrl, 'R4', undefined, false)).toEqual({ status: 'absent' });
      expect(await readPackageReference(folder, thirdUrl, 'R4', undefined, false)).toEqual({ status: 'absent' });
    });
    expect(csOpens.count()).toBe(0);
    expect(warmSnapshot.evidence().hash).toBe(coldSnapshot.evidence().hash);

    // 3. Batch metadata cache and prepared package catalog clones also retain completeness across repeated misses.
    await withBatchProfileMetadataCache(async () => {
      expect(await readPackageReference(folder, secondUrl, 'R4', undefined, false)).toEqual({ status: 'absent' });
      expect(await readPackageReference(folder, thirdUrl, 'R4', undefined, false)).toEqual({ status: 'absent' });
    });
    await withPackageCatalogPreparation(async () => {
      expect(await readPackageReference(folder, secondUrl, 'R4', undefined, false)).toEqual({ status: 'absent' });
      expect(await readPackageReference(folder, thirdUrl, 'R4', undefined, false)).toEqual({ status: 'absent' });
    });
    expect(csOpens.count()).toBe(0);

    // 4. An incomplete index (unlisted JSON file) still falls back on repeated misses inside the same snapshot.
    await fs.writeFile(join(folder, 'SD-unlisted.json'), JSON.stringify(definition(thirdUrl, 1)));
    await withProfileReferenceInventorySnapshot(async () => {
      expect(await readPackageReference(folder, secondUrl, 'R4', undefined, false)).toEqual({ status: 'absent' });
      const found = await readPackageReference(folder, thirdUrl, 'R4', undefined, false);
      expect(found.status).toBe('found');
      if (found.status === 'found') expect(activeMin(found.profile)).toBe(1);
    });
    expect(csOpens.count()).toBeGreaterThanOrEqual(1);
  });
});
