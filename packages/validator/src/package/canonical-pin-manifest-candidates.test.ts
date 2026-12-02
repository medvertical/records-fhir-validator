import { EventEmitter } from 'node:events';
import fsSync, { promises as fs, type FSWatcher } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearInstalledManifestCandidateCache,
  readInstalledManifestCandidates,
} from './canonical-pin-manifest-candidates.js';

const roots: string[] = [];

async function createStore(): Promise<string> {
  const root = await fs.mkdtemp(join(tmpdir(), 'records-manifest-cache-'));
  roots.push(root);
  return root;
}

async function writePkg(storeDir: string, name: string, version: string, dependencies: Record<string, string> = {}, flat = false) {
  const pkgDir = flat ? join(storeDir, `${name}#${version}`) : join(storeDir, `${name}#${version}`, 'package');
  await fs.mkdir(pkgDir, { recursive: true });
  await fs.writeFile(
    join(pkgDir, 'package.json'),
    JSON.stringify({ name, version, canonical: `https://example.test/${name}`, fhirVersions: ['4.0.1'], dependencies }),
  );
  return pkgDir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  clearInstalledManifestCandidateCache();
  await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});

describe('readInstalledManifestCandidates stat-validated cache', () => {
  it('avoids repeated fs.readdir and fs.readFile on warm stores and isolates returned copies', async () => {
    const store = await createStore();
    await writePkg(store, 'example.alpha', '1.0.0', { 'example.beta': '2.0.0' });
    await writePkg(store, 'example.beta', '2.0.0');

    const readdirSpy = vi.spyOn(fs, 'readdir');
    const readFileSpy = vi.spyOn(fs, 'readFile');

    const first = await readInstalledManifestCandidates([store]);
    expect(first).toHaveLength(2);
    expect(readdirSpy).toHaveBeenCalledTimes(1);
    expect(readFileSpy).toHaveBeenCalledTimes(2);

    first[0].ref.name = 'mutated';
    if (!('unavailableCause' in first[0])) {
      first[0].fhirVersions.push('5.0.0');
      first[0].dependencies[0].version = '9.9.9';
    }

    readdirSpy.mockClear();
    readFileSpy.mockClear();

    const second = await readInstalledManifestCandidates([store]);
    expect(readdirSpy).not.toHaveBeenCalled();
    expect(readFileSpy).not.toHaveBeenCalled();
    expect(second[0]).toMatchObject({
      ref: { name: 'example.alpha', version: '1.0.0' },
      fhirVersions: ['4.0.1'],
      dependencies: [{ name: 'example.beta', version: '2.0.0' }],
      storeRank: 0,
    });
  });

  it('invalidates automatically when package.json or store directory changes and on explicit clear', async () => {
    const storeA = await createStore();
    const storeB = await createStore();
    const pkgDir = await writePkg(storeA, 'example.alpha', '1.0.0', { 'example.dep': '1.0.0' });
    await writePkg(storeB, 'example.beta', '1.0.0');

    const initial = await readInstalledManifestCandidates([storeA, storeB]);
    expect(initial.map(item => [item.ref.name, item.storeRank])).toEqual([
      ['example.alpha', 0],
      ['example.beta', 1],
    ]);

    // Reordering stores updates storeRank without reading package.json again.
    const readFileSpy = vi.spyOn(fs, 'readFile');
    const reordered = await readInstalledManifestCandidates([storeB, storeA]);
    expect(reordered.map(item => [item.ref.name, item.storeRank])).toEqual([
      ['example.beta', 0],
      ['example.alpha', 1],
    ]);
    expect(readFileSpy).not.toHaveBeenCalled();

    // Overwriting package.json invalidates just the changed package manifest.
    await new Promise(resolve => setTimeout(resolve, 15));
    await fs.writeFile(join(pkgDir, 'package.json'), '{broken');
    const broken = await readInstalledManifestCandidates([storeA]);
    expect(broken[0]).toMatchObject({
      ref: { name: 'example.alpha', version: '1.0.0' },
      unavailableCause: 'manifest-unreadable',
    });

    // Adding a new package directory changes storeDir mtime and picks it up.
    await new Promise(resolve => setTimeout(resolve, 15));
    await writePkg(storeA, 'example.gamma', '3.0.0', {}, true);
    const withGamma = await readInstalledManifestCandidates([storeA]);
    expect(withGamma.map(item => item.ref.name)).toEqual(['example.alpha', 'example.gamma']);

    // Explicit clear forces fresh reads on the next call.
    readFileSpy.mockClear();
    clearInstalledManifestCandidateCache();
    await readInstalledManifestCandidates([storeA]);
    expect(readFileSpy).toHaveBeenCalledTimes(2);
  });

  it('skips per-package stat storm on warm large watched stores and synchronously detects store mutations and symlink swaps', async () => {
    const storeA = await createStore();
    const storeB = await createStore();
    for (let i = 0; i < 20; i++) {
      await writePkg(storeA, `example.pkg-${String(i).padStart(2, '0')}`, '1.0.0');
    }
    for (let i = 0; i < 18; i++) {
      await writePkg(storeB, `example.alt-${String(i).padStart(2, '0')}`, '2.0.0');
    }

    const watchSpy = vi.spyOn(fsSync, 'watch');
    const first = await readInstalledManifestCandidates([storeA]);
    expect(first).toHaveLength(20);
    expect(watchSpy).toHaveBeenCalledTimes(1);
    expect(watchSpy.mock.calls[0]?.[1]).toMatchObject({ persistent: false });

    const statSpy = vi.spyOn(fs, 'stat');
    const readdirSpy = vi.spyOn(fs, 'readdir');
    const readFileSpy = vi.spyOn(fs, 'readFile');

    const second = await readInstalledManifestCandidates([storeA]);
    expect(second).toHaveLength(20);
    expect(statSpy).toHaveBeenCalledTimes(1);
    expect(readdirSpy).not.toHaveBeenCalled();
    expect(readFileSpy).not.toHaveBeenCalled();

    // Package addition updates storeDir signature synchronously.
    await new Promise(resolve => setTimeout(resolve, 15));
    await writePkg(storeA, 'example.added', '1.0.0');
    const afterAdd = await readInstalledManifestCandidates([storeA]);
    expect(afterAdd).toHaveLength(21);
    expect(afterAdd.some(item => item.ref.name === 'example.added')).toBe(true);

    // Package rename updates storeDir signature synchronously.
    await new Promise(resolve => setTimeout(resolve, 15));
    await fs.rename(join(storeA, 'example.added#1.0.0'), join(storeA, 'example.renamed#1.0.0'));
    const afterRename = await readInstalledManifestCandidates([storeA]);
    expect(afterRename).toHaveLength(21);
    expect(afterRename.some(item => item.ref.name === 'example.added')).toBe(false);
    expect(afterRename.find(item => item.ref.name === 'example.renamed')).toMatchObject({
      unavailableCause: 'manifest-identity-mismatch',
    });

    // Package deletion updates storeDir signature synchronously.
    await new Promise(resolve => setTimeout(resolve, 15));
    await fs.rm(join(storeA, 'example.renamed#1.0.0'), { recursive: true, force: true });
    const afterDelete = await readInstalledManifestCandidates([storeA]);
    expect(afterDelete).toHaveLength(20);
    expect(afterDelete.some(item => item.ref.name === 'example.renamed')).toBe(false);

    // Store symlink swap changes target inode synchronously.
    const linkParent = await createStore();
    const storeLink = join(linkParent, 'active-store');
    await fs.symlink(storeA, storeLink);
    const linkedFirst = await readInstalledManifestCandidates([storeLink]);
    expect(linkedFirst).toHaveLength(20);

    statSpy.mockClear();
    const linkedWarm = await readInstalledManifestCandidates([storeLink]);
    expect(linkedWarm).toHaveLength(20);
    expect(statSpy).toHaveBeenCalledTimes(1);

    await fs.rm(storeLink);
    await fs.symlink(storeB, storeLink);
    const linkedSwapped = await readInstalledManifestCandidates([storeLink]);
    expect(linkedSwapped).toHaveLength(18);
    expect(linkedSwapped[0]?.ref.name).toBe('example.alt-00');
  });

  it('revalidates and re-arms on watcher invalidation and falls back safely on watcher errors', async () => {
    const store = await createStore();
    const pkgDirs: string[] = [];
    for (let i = 0; i < 18; i++) {
      pkgDirs.push(await writePkg(store, `example.watched-${String(i).padStart(2, '0')}`, '1.0.0'));
    }

    const fakeWatchers: Array<{
      emitter: EventEmitter;
      trigger: () => void;
      close: ReturnType<typeof vi.fn>;
    }> = [];
    vi.spyOn(fsSync, 'watch').mockImplementation(((_target: unknown, _options: unknown, listener?: unknown) => {
      const emitter = new EventEmitter();
      const close = vi.fn();
      const watcher = Object.assign(emitter, { close, ref: vi.fn(), unref: vi.fn() }) as unknown as FSWatcher;
      fakeWatchers.push({
        emitter,
        trigger: () => { if (typeof listener === 'function') listener('change', 'package.json'); },
        close,
      });
      return watcher;
    }) as typeof fsSync.watch);

    const first = await readInstalledManifestCandidates([store]);
    expect(first).toHaveLength(18);
    expect(fakeWatchers).toHaveLength(1);

    const statSpy = vi.spyOn(fs, 'stat');
    const warm = await readInstalledManifestCandidates([store]);
    expect(warm).toHaveLength(18);
    expect(statSpy).toHaveBeenCalledTimes(1);

    // Watcher change event invalidates the watched fast path, revalidates the edited manifest, and re-arms.
    await new Promise(resolve => setTimeout(resolve, 15));
    await fs.writeFile(join(pkgDirs[0], 'package.json'), '{broken');
    fakeWatchers[0].trigger();
    expect(fakeWatchers[0].close).toHaveBeenCalledTimes(1);

    const afterEdit = await readInstalledManifestCandidates([store]);
    expect(afterEdit[0]).toMatchObject({
      ref: { name: 'example.watched-00', version: '1.0.0' },
      unavailableCause: 'manifest-unreadable',
    });
    expect(fakeWatchers).toHaveLength(2);

    // Re-armed watcher returns to single-stat warm hits.
    statSpy.mockClear();
    const rearmedWarm = await readInstalledManifestCandidates([store]);
    expect(rearmedWarm[0]).toMatchObject({ unavailableCause: 'manifest-unreadable' });
    expect(statSpy).toHaveBeenCalledTimes(1);

    // Watcher error closes watcher and falls back to synchronous stat validation without retrying watch.
    fakeWatchers[1].emitter.emit('error', new Error('ENOSPC'));
    expect(fakeWatchers[1].close).toHaveBeenCalledTimes(1);

    await new Promise(resolve => setTimeout(resolve, 15));
    await fs.writeFile(
      join(pkgDirs[0], 'package.json'),
      JSON.stringify({ name: 'example.watched-00', version: '1.0.0', fhirVersions: ['4.0.1'], dependencies: {} }),
    );
    const recovered = await readInstalledManifestCandidates([store]);
    expect(recovered[0]).toMatchObject({ ref: { name: 'example.watched-00', version: '1.0.0' } });
    expect('unavailableCause' in recovered[0]).toBe(false);
    expect(fakeWatchers).toHaveLength(2);
  });

  it('closes watchers cleanly on LRU eviction, store deletion, clear, and handles fs.watch throws', async () => {
    const baseStore = await createStore();
    for (let i = 0; i < 18; i++) {
      await writePkg(baseStore, `example.evict-${String(i).padStart(2, '0')}`, '1.0.0');
    }
    const linksRoot = await createStore();
    const storeLinks: string[] = [];
    for (let i = 0; i < 33; i++) {
      const linkPath = join(linksRoot, `store-${i}`);
      await fs.symlink(baseStore, linkPath);
      storeLinks.push(linkPath);
    }

    const closeFns: Array<ReturnType<typeof vi.fn>> = [];
    const watchSpy = vi.spyOn(fsSync, 'watch').mockImplementation((() => {
      const emitter = new EventEmitter();
      const close = vi.fn();
      closeFns.push(close);
      return Object.assign(emitter, { close, ref: vi.fn(), unref: vi.fn() }) as unknown as FSWatcher;
    }) as typeof fsSync.watch);

    // Fill cache to capacity (32): no evictions yet.
    for (let i = 0; i < 32; i++) {
      await readInstalledManifestCandidates([storeLinks[i]]);
    }
    expect(closeFns).toHaveLength(32);
    expect(closeFns.filter(fn => fn.mock.calls.length > 0)).toHaveLength(0);

    // Adding the 33rd store evicts the oldest entry and closes its watcher.
    await readInstalledManifestCandidates([storeLinks[32]]);
    expect(closeFns).toHaveLength(33);
    expect(closeFns[0]).toHaveBeenCalledTimes(1);

    // Removing a cached store closes its watcher on next lookup.
    await fs.rm(storeLinks[1]);
    await readInstalledManifestCandidates([storeLinks[1]]);
    expect(closeFns[1]).toHaveBeenCalledTimes(1);

    // Explicit clear closes all remaining watchers.
    clearInstalledManifestCandidateCache();
    expect(closeFns.every(fn => fn.mock.calls.length === 1)).toBe(true);

    // Synchronous fs.watch failure falls back safely without throwing or retrying on warm hits.
    watchSpy.mockImplementation(() => { throw new Error('EMFILE'); });
    const fallbackFirst = await readInstalledManifestCandidates([baseStore]);
    expect(fallbackFirst).toHaveLength(18);
    const watchCallsAfterFirst = watchSpy.mock.calls.length;
    const fallbackSecond = await readInstalledManifestCandidates([baseStore]);
    expect(fallbackSecond).toHaveLength(18);
    expect(watchSpy.mock.calls.length).toBe(watchCallsAfterFirst);
  });
});
