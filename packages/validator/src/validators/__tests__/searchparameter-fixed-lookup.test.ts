import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { withPinnedCanonicalSource } from '../../package/canonical-pin-scope.js';
import { fixedPackageFileLookup, findResourceInPackages } from '../valueset-package-search.js';

it('retains canonical, version, pin, store and symlink selection', async () => {
  const temp = await fs.mkdtemp(join(tmpdir(), 'searchparameter-index-'));
  const roots = [join(temp, 'first'), join(temp, 'second')];
  const url = 'http://hl7.org/fhir/SearchParameter/Patient-demo';
  const file = 'SearchParameter-Patient-demo.json';
  async function publish(root: string, name: string, canonical: string, version: string, marker: string) {
    const directory = join(root, name, 'package');
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(join(directory, file), JSON.stringify({ url: canonical, version, marker }));
  }
  try {
    await publish(roots[0], 'a.wrong#1', url + '-other', '6.0', 'wrong');
    await publish(roots[0], 'hl7.fhir.r4.core#4', url, '4.0', 'r4');
    await publish(roots[0], 'hl7.fhir.r6.core#6', url, '6.0', 'r6');
    await publish(roots[1], 'alternate#6', url, '6.0', 'alt');
    await fs.symlink(join(roots[1], 'alternate#6'), join(roots[1], 'linked#6'));
    await fs.mkdir(join(roots[1], 'unrelated', 'package'), { recursive: true });
    const index = await fixedPackageFileLookup(roots, '6');
    const read = vi.spyOn(fs, 'readFile');
    for (const version of [undefined, '4.0', '6.0', '6.2', '7.0', '*']) {
      const live = await findResourceInPackages(roots, url, [file], '6', version);
      read.mockClear();
      expect(await index(url, file, version)).toEqual(live);
    }
    expect(await index(url, 'SearchParameter-missing.json')).toBeNull();
    await withPinnedCanonicalSource({ canonical: url, version: '6.0', packageDirName: 'linked#6' }, async () => {
      expect(await index(url, file, '6.0'))
        .toMatchObject({ marker: 'alt' });
    });
    await publish(roots[1], 'unrelated', url, '7.0', 'new');
    const next = await fixedPackageFileLookup(roots, '6');
    expect(await next(url, file, '7.0'))
      .toMatchObject({ marker: 'new' });
  } finally {
    vi.restoreAllMocks();
    await fs.rm(temp, { recursive: true, force: true });
  }
});

it('keeps authoritative copies, pins and fallback packages in their original precedence order', async () => {
  const root = await fs.mkdtemp(join(tmpdir(), 'records-ranked-'));
  const roots = [join(root, 'first'), join(root, 'second')];
  const canonical = 'http://hl7.org/fhir/SearchParameter/sample';
  const filename = 'SearchParameter-sample.json';
  async function publish(store: string, name: string, url: string, version: string, tag: string) {
    const dir = join(store, name, 'package');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(join(dir, filename), JSON.stringify({ url, version, tag }));
  }
  try {
    await publish(roots[0], 'hl7.fhir.r4.core#4', canonical, '4', 'r4');
    await publish(roots[0], 'hl7.fhir.r6.core#6', canonical + '-other', '6', 'wrong-url');
    await publish(roots[0], 'a.guide#9', canonical, '6', 'pinned');
    await publish(roots[1], 'hl7.fhir.r4.core#4', canonical, '4', 'later-store');
    const lookup = await fixedPackageFileLookup<{ url: string; version: string; tag: string }>(roots, '6');
    const live = (version?: string) => findResourceInPackages(roots, canonical, [filename], '6', version);
    const expected = await live();
    const original = fs.readFile.bind(fs);
    const read = vi.spyOn(fs, 'readFile');
    expect(await lookup(canonical, filename)).toEqual(expected);
    expect(expected).toMatchObject({ tag: 'r4' });
    expect(read.mock.calls.some(([file]) => String(file).includes('a.guide'))).toBe(false);

    // A transient read error must not reopen the same authority copy during fallback.
    read.mockImplementation((...args: Parameters<typeof fs.readFile>) => {
      if (String(args[0]).includes('hl7.fhir.')) throw new Error('transient');
      return original(...args);
    });
    read.mockClear();
    expect(await lookup(canonical, filename)).toMatchObject({ tag: 'pinned' });
    const attempted = read.mock.calls.map(([file]) => String(file));
    expect(attempted.length).toBe(new Set(attempted).size);
    read.mockRestore();

    await withPinnedCanonicalSource({ canonical, version: '6', packageDirName: 'a.guide#9' }, async () => {
      expect(await lookup(canonical, filename, '6')).toEqual(await live('6'));
    });
    for (const version of [undefined, '4', '6', '8', '*']) {
      expect(await lookup(canonical, filename, version)).toEqual(await live(version));
    }

    await publish(roots[0], 'hl7.fhir.r6.core#6', canonical, '6', 'new-r6');
    const next = await fixedPackageFileLookup(roots, '6');
    expect(await next(canonical, filename)).toMatchObject({ tag: 'new-r6' });
  } finally {
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('retries package lookup after a transient root listing failure', async () => {
  const root = await fs.mkdtemp(join(tmpdir(), 'searchparameter-retry-'));
  const directory = join(root, 'local#1', 'package');
  const url = 'https://example.org/SearchParameter/sample';
  const filename = 'SearchParameter-sample.json';
  try {
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(join(directory, filename), JSON.stringify({ url, type: 'token' }));
    vi.spyOn(fs, 'readdir').mockRejectedValueOnce(Object.assign(new Error('interrupted'), { code: 'EIO' }));
    const lookup = await fixedPackageFileLookup([root], '4');
    await lookup(url + '-missing', 'SearchParameter-missing.json');
    expect(await lookup(url, filename)).toMatchObject({ type: 'token' });
  } finally {
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
  }
});
