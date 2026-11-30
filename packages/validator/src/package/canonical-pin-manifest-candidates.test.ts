import { promises as fs } from 'node:fs';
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
});
