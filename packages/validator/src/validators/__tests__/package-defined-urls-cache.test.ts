import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearPackageDefinedUrlCachesForTesting,
  isPackageDefinedUrl,
} from '../package-defined-urls';
import { DEFINED_URLS_INDEX_FILENAME } from '../package-defined-urls-store';

const roots: string[] = [];

async function makeStore(packages: Array<{ dir: string; entries: unknown[]; files?: Record<string, unknown> }>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'records-pkg-urls-'));
  roots.push(root);
  for (const pkg of packages) {
    const folder = path.join(root, pkg.dir, 'package');
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(path.join(folder, '.index.json'), JSON.stringify({ files: pkg.entries }));
    for (const [name, body] of Object.entries(pkg.files ?? {})) {
      await fs.writeFile(path.join(folder, name), JSON.stringify(body));
    }
  }
  return root;
}

describe('package-defined-urls multi-store LRU caching', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    clearPackageDefinedUrlCachesForTesting();
    await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
  });

  it('retains both overlapping and alternating directory scopes without re-reading NamingSystem or index files', async () => {
    const namingUrl = 'https://naming.test/NamingSystem/system-a';
    const namingId = 'https://naming.test/sid/local-a';
    const storeA = await makeStore([
      {
        dir: 'example.alpha#1.0.0',
        entries: [
          { resourceType: 'NamingSystem', filename: 'NamingSystem-a.json' },
          { resourceType: 'CodeSystem', url: 'https://alpha.test/CodeSystem/cs', version: '1.0.0', filename: 'CS.json' },
        ],
        files: {
          'NamingSystem-a.json': {
            resourceType: 'NamingSystem',
            extension: [{ url: 'http://hl7.org/fhir/5.0/StructureDefinition/extension-NamingSystem.url', valueUri: namingUrl }],
            uniqueId: [{ type: 'uri', value: namingId }],
          },
        },
      },
    ]);
    const storeB = await makeStore([
      {
        dir: 'example.beta#1.0.0',
        entries: [{ resourceType: 'StructureDefinition', url: 'https://beta.test/StructureDefinition/B', filename: 'SD-b.json' }],
      },
    ]);

    const readSpy = vi.spyOn(fs, 'readFile');
    expect(await isPackageDefinedUrl(namingId, undefined, [storeA])).toBe(true);
    expect(await isPackageDefinedUrl('https://naming.test/absent', undefined, [storeA, storeB])).toBe(false);
    const readsAfterCold = readSpy.mock.calls.length;

    // Alternating repeatedly between [storeA] and [storeA, storeB] must stay cached (0 additional file reads).
    for (let i = 0; i < 6; i++) {
      expect(await isPackageDefinedUrl(namingUrl, undefined, i % 2 === 0 ? [storeA] : [storeA, storeB])).toBe(true);
      expect(await isPackageDefinedUrl('https://naming.test/missing', undefined, i % 2 === 0 ? [storeA, storeB] : [storeA])).toBe(false);
    }
    expect(readSpy.mock.calls.length).toBe(readsAfterCold);
  });

  it('persists defined URLs and NamingSystems on disk and invalidates when package contents change', async () => {
    const namingUrl = 'https://naming.test/NamingSystem/persisted-a';
    const unindexedUrl = 'https://unindexed.test/CodeSystem/local';
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'records-pkg-urls-persist-'));
    roots.push(root);

    // Build 20 package directories (>= MIN_PERSISTED_DEFINED_URL_FOLDERS) with mixed indexed/unindexed/NamingSystem packages.
    for (let i = 0; i < 18; i++) {
      const folder = path.join(root, `example.idx${i}#1.0.0`, 'package');
      await fs.mkdir(folder, { recursive: true });
      await fs.writeFile(path.join(folder, '.index.json'), JSON.stringify({
        files: [{ resourceType: 'StructureDefinition', url: `https://example.test/StructureDefinition/P${i}`, filename: `SD-${i}.json` }],
      }));
    }
    const namingFolder = path.join(root, 'example.naming#1.0.0', 'package');
    await fs.mkdir(namingFolder, { recursive: true });
    await fs.writeFile(path.join(namingFolder, '.index.json'), JSON.stringify({
      files: [{ resourceType: 'NamingSystem', filename: 'NamingSystem-persisted.json' }],
    }));
    await fs.writeFile(path.join(namingFolder, 'NamingSystem-persisted.json'), JSON.stringify({
      resourceType: 'NamingSystem',
      uniqueId: [{ type: 'uri', value: namingUrl }],
    }));
    const unindexedFolder = path.join(root, 'example.unindexed#1.0.0', 'package');
    await fs.mkdir(unindexedFolder, { recursive: true });
    await fs.writeFile(path.join(unindexedFolder, 'CodeSystem-local.json'), JSON.stringify({
      resourceType: 'CodeSystem',
      url: unindexedUrl,
      version: '1.0.0',
    }));

    expect(await isPackageDefinedUrl(unindexedUrl, undefined, [root])).toBe(true);
    expect(await isPackageDefinedUrl(namingUrl, undefined, [root])).toBe(true);
    await expect(fs.stat(path.join(root, DEFINED_URLS_INDEX_FILENAME))).resolves.toBeDefined();

    // Simulate a cold start by clearing in-memory caches and spying on reads.
    clearPackageDefinedUrlCachesForTesting();
    const readSpy = vi.spyOn(fs, 'readFile');
    expect(await isPackageDefinedUrl(unindexedUrl, undefined, [root])).toBe(true);
    expect(await isPackageDefinedUrl(namingUrl, undefined, [root])).toBe(true);
    expect(await isPackageDefinedUrl('https://naming.test/absent-url', undefined, [root])).toBe(false);

    const readTargets = readSpy.mock.calls.map(call => String(call[0]));
    expect(readTargets.every(target => path.basename(target) === DEFINED_URLS_INDEX_FILENAME)).toBe(true);

    // Modifying an unindexed folder invalidates its folder stamp and surfaces newly added URLs.
    const addedUrl = 'https://unindexed.test/CodeSystem/added-after';
    await fs.writeFile(path.join(unindexedFolder, 'CodeSystem-added.json'), JSON.stringify({
      resourceType: 'CodeSystem',
      url: addedUrl,
      version: '1.0.0',
    }));
    clearPackageDefinedUrlCachesForTesting();
    expect(await isPackageDefinedUrl(addedUrl, undefined, [root])).toBe(true);
  });
});
