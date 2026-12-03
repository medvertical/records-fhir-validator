import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { observePackageFileReads } from './fixtures/package-file-read-observer';
import { scanPackageDirectory, walkPackageSource } from '../sd-loader-package-source-walker';
import { clearSharedCanonicalDirectoryCaches } from '../sd-loader-package-directory-index';

describe('sd-loader package source walker', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    clearSharedCanonicalDirectoryCaches();
    await Promise.all(tempDirs.map(dir => rm(dir, { recursive: true, force: true })));
    tempDirs.length = 0;
  });

  it('discovers versioned profiles from a complete package index without reading resource payloads', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'records-package-index-'));
    tempDirs.push(root);
    await addPackage(root, 'example.fhir#1.0.0', 'http://example.org/profile');
    const packageDir = path.join(root, 'example.fhir#1.0.0', 'package');
    await writeFile(path.join(packageDir, '.index.json'), JSON.stringify({ files: [{
      filename: 'StructureDefinition-test.json', resourceType: 'StructureDefinition',
      url: 'http://example.org/profile', version: '1.0.0',
    }] }));
    const reads = observePackageFileReads();
    const profiles = new Set<string>();

    await scanPackageDirectory(packageDir, profiles);

    expect(profiles).toEqual(new Set(['http://example.org/profile', 'http://example.org/profile|1.0.0']));
    expect(reads.map(file => path.basename(file)))
      .toEqual(['.index.json']);

    const onProfile = vi.fn();
    await scanPackageDirectory(packageDir, new Set(), onProfile);
    expect(onProfile).toHaveBeenCalledWith(expect.objectContaining({
      resourceType: 'StructureDefinition', url: 'http://example.org/profile', version: '1.0.0',
    }));
  });

  it.each([
    ['malformed', '{'],
    ['incomplete', JSON.stringify({ files: [] })],
    ['invalid profile', JSON.stringify({ files: [{ filename: 'StructureDefinition-test.json', resourceType: 'StructureDefinition' }] })],
  ])('falls back to resource files for a %s package index', async (_name, index) => {
    const root = await mkdtemp(path.join(tmpdir(), 'records-package-index-'));
    tempDirs.push(root);
    await addPackage(root, 'example.fhir#1.0.0', 'http://example.org/profile');
    const packageDir = path.join(root, 'example.fhir#1.0.0', 'package');
    await writeFile(path.join(packageDir, '.index.json'), index);
    const profiles = new Set<string>();

    await scanPackageDirectory(packageDir, profiles);

    expect(profiles).toEqual(new Set(['http://example.org/profile', 'http://example.org/profile|1.0.0']));
  });

  it('scans the newest release and keeps canonicals only an older release carries discoverable', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'records-package-source-walker-'));
    tempDirs.push(root);
    await addPackage(root, 'example.fhir#1.0.0', 'http://example.org/old');
    await addPackage(root, 'example.fhir#2.0.0', 'http://example.org/latest');
    const availableProfiles = new Set<string>(['http://example.org/external']);

    const result = await walkPackageSource(root, availableProfiles, {
      packageVersionPins: {},
      deduplicateEnabled: true,
    });

    expect(result.scannedCount).toBe(1);
    expect(result.skippedPackageCount).toBe(1);
    expect(result.packageDetails).toEqual([
      { name: 'example.fhir#2.0.0', profileCount: 2 },
    ]);
    expect(result.sourceProfiles).toEqual(new Set([
      'http://example.org/latest',
      'http://example.org/latest|2.0.0',
      'http://example.org/old',
      'http://example.org/old|1.0.0',
    ]));
    expect(availableProfiles).toEqual(new Set([
      'http://example.org/external',
      'http://example.org/latest',
      'http://example.org/latest|2.0.0',
      'http://example.org/old',
      'http://example.org/old|1.0.0',
    ]));
  });

  it('keeps an older release published under another package canonical discoverable', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'records-package-source-walker-'));
    tempDirs.push(root);
    await addPackage(root, 'example.fhir#1.0.0', 'http://example.org/v1/old', 'http://example.org/v1');
    await addPackage(root, 'example.fhir#2.0.0', 'http://example.org/latest');

    const result = await walkPackageSource(root, new Set<string>(), {
      packageVersionPins: {},
      deduplicateEnabled: true,
    });

    expect(result.sourceProfiles).toEqual(new Set([
      'http://example.org/latest',
      'http://example.org/latest|2.0.0',
      'http://example.org/v1/old',
      'http://example.org/v1/old|1.0.0',
    ]));
  });

  it('leaves a pinned package\'s other releases out', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'records-package-source-walker-'));
    tempDirs.push(root);
    await addPackage(root, 'example.fhir#1.0.0', 'http://example.org/old');
    await addPackage(root, 'example.fhir#2.0.0', 'http://example.org/latest');
    const availableProfiles = new Set<string>();

    const result = await walkPackageSource(root, availableProfiles, {
      packageVersionPins: { 'example.fhir': '2.0.0' },
      deduplicateEnabled: true,
    });

    expect(result.sourceProfiles).toEqual(new Set(['http://example.org/latest', 'http://example.org/latest|2.0.0']));
  });

  it('reuses unindexed directory canonical scan results across calls and invalidates when directory changes', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'records-walker-unindexed-'));
    tempDirs.push(root);
    await addPackage(root, 'example.unindexed#1.2.3', 'http://example.org/unindexed');
    const packageDir = path.join(root, 'example.unindexed#1.2.3', 'package');
    const reads = observePackageFileReads();

    const first = new Set<string>();
    await scanPackageDirectory(packageDir, first);
    expect(first).toEqual(new Set(['http://example.org/unindexed', 'http://example.org/unindexed|1.2.3']));
    const readsAfterFirst = reads.length;
    expect(readsAfterFirst).toBeGreaterThan(0);

    const second = new Set<string>();
    await scanPackageDirectory(packageDir, second);
    expect(second).toEqual(first);
    expect(reads.length).toBe(readsAfterFirst);

    // Updating the directory invalidates the stat signature so newly added profiles are found.
    await writeFile(
      path.join(packageDir, 'StructureDefinition-second.json'),
      JSON.stringify({ resourceType: 'StructureDefinition', url: 'http://example.org/second', version: '2.0.0' }),
    );
    const third = new Set<string>();
    await scanPackageDirectory(packageDir, third);
    expect(third).toEqual(new Set([
      'http://example.org/unindexed',
      'http://example.org/unindexed|1.2.3',
      'http://example.org/second',
      'http://example.org/second|2.0.0',
    ]));
  });
});

async function addPackage(
  root: string,
  packageName: string,
  profileUrl: string,
  canonical = 'http://example.org',
): Promise<void> {
  const packageDir = path.join(root, packageName, 'package');
  const version = packageName.split('#')[1];
  await mkdir(packageDir, { recursive: true });
  await writeFile(path.join(packageDir, 'package.json'), JSON.stringify({ name: packageName.split('#')[0], version, canonical }));
  await writeFile(
    path.join(packageDir, 'StructureDefinition-test.json'),
    JSON.stringify({
      resourceType: 'StructureDefinition',
      url: profileUrl,
      version,
    }),
  );
}
