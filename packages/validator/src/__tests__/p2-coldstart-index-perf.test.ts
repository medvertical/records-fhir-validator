import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearProfileReferencePackageIndexCache,
  readPackageReference,
} from '../core/profile-reference-package-inventory.js';
import {
  clearSharedPackageProfileIndexCaches,
  scanCacheDirectory,
} from '../core/sd-loader-package-scanner.js';
import {
  createProfileIndexWriter,
  loadFromPersistentIndex,
  readRegularFileNoFollow,
  saveToPersistentIndex,
  scanFhirJsonHeaderSync,
  scanPackageDirectory,
  scanPackageUnifiedSync,
  writeAtomicJsonFileNoFollow,
} from '../core/sd-loader-persistent-index.js';
import { RecordsValidator } from '../core/validator-engine.js';
import { ValueSetCache } from '../validators/valueset-cache.js';
import {
  clearFastTerminologyStoreIndex,
  ValueSetPackageLoader,
} from '../validators/valueset-package-loader.js';
import { ValueSetPackageResourceAccess } from '../validators/valueset-package-resource-access.js';

const TARGET_TYPES: ReadonlySet<string> = new Set(['StructureDefinition', 'ValueSet', 'CodeSystem']);

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  clearSharedPackageProfileIndexCaches();
  clearProfileReferencePackageIndexCache();
  clearFastTerminologyStoreIndex();
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function writeSyntheticPackage(
  storeRoot: string,
  pkgId: string,
  version: string,
  options: {
    withIndex?: boolean;
    partialIndex?: boolean;
    sortedLargeCodeSystem?: boolean;
    splitTailVersion?: boolean;
    extraUnlistedProfile?: string;
    extraUnlistedValueSet?: string;
    dependencies?: Record<string, string>;
  } = {},
): Promise<string> {
  const pkgDir = path.join(storeRoot, `${pkgId}#${version}`, 'package');
  await mkdir(pkgDir, { recursive: true });
  await writeFile(
    path.join(pkgDir, 'package.json'),
    JSON.stringify({
      name: pkgId,
      version,
      fhirVersions: ['4.0.1'],
      ...(options.dependencies ? { dependencies: options.dependencies } : {}),
    }),
  );

  const sdUrl = `https://example.test/${pkgId}/StructureDefinition/patient`;
  const sdFile = 'StructureDefinition-patient.json';
  const fillerElements = Array.from({ length: 40 }, (_, i) => ({
    id: `Patient.extension:e${i}`,
    path: 'Patient.extension',
    sliceName: `e${i}`,
    short: 'x'.repeat(250),
  }));
  const sdPayload = {
    resourceType: 'StructureDefinition',
    id: `${pkgId}-patient`,
    url: sdUrl,
    version,
    fhirVersion: '4.0.1',
    name: 'TestPatient',
    status: 'active',
    kind: 'resource',
    abstract: false,
    type: 'Patient',
    baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Patient',
    derivation: 'constraint',
    snapshot: { element: [{ id: 'Patient', path: 'Patient' }, ...fillerElements] },
  };
  await writeFile(path.join(pkgDir, sdFile), JSON.stringify(sdPayload));

  const csUrl = `https://example.test/${pkgId}/CodeSystem/codes`;
  const csFile = 'CodeSystem-codes.json';
  const largeConcepts = Array.from({ length: 180 }, (_, i) => ({
    code: `C${i}`,
    display: `Concept display ${i} ${'d'.repeat(120)}`,
  }));
  if (options.sortedLargeCodeSystem) {
    // Alphabetical key order (like BfArM ICD-10-GM): huge `concept[]` precedes `resourceType`/`url`/`version`.
    const body = JSON.stringify({
      caseSensitive: true,
      concept: largeConcepts,
      content: 'complete',
      resourceType: 'CodeSystem',
      status: 'active',
      url: csUrl,
      version,
    });
    await writeFile(path.join(pkgDir, csFile), body);
  } else if (options.splitTailVersion) {
    // Split head+tail order (like JP-FHIR): `resourceType`+`url` at head, `version` after huge `concept[]`.
    const body = JSON.stringify({
      resourceType: 'CodeSystem',
      status: 'active',
      content: 'complete',
      url: csUrl,
      concept: largeConcepts,
      version,
    });
    await writeFile(path.join(pkgDir, csFile), body);
  } else {
    await writeFile(
      path.join(pkgDir, csFile),
      JSON.stringify({
        resourceType: 'CodeSystem',
        url: csUrl,
        version,
        status: 'active',
        content: 'complete',
        concept: [{ code: 'active', display: 'Active' }, { code: 'inactive', display: 'Inactive' }],
      }),
    );
  }

  const vsUrl = `https://example.test/${pkgId}/ValueSet/codes`;
  const vsFile = 'ValueSet-codes.json';
  await writeFile(
    path.join(pkgDir, vsFile),
    JSON.stringify({
      resourceType: 'ValueSet',
      url: vsUrl,
      version,
      status: 'active',
      compose: { include: [{ system: csUrl, concept: [{ code: options.sortedLargeCodeSystem || options.splitTailVersion ? 'C0' : 'active' }] }] },
    }),
  );

  // Add a large non-target Observation fixture to exercise fast header rejection.
  await writeFile(
    path.join(pkgDir, 'Observation-example.json'),
    JSON.stringify({
      resourceType: 'Observation',
      id: 'obs-1',
      status: 'final',
      note: [{ text: 'n'.repeat(16_000) }],
      code: { text: 'Example' },
    }),
  );

  const indexEntries = [
    { filename: sdFile, resourceType: 'StructureDefinition', url: sdUrl, version },
    { filename: csFile, resourceType: 'CodeSystem', url: csUrl, version },
    { filename: vsFile, resourceType: 'ValueSet', url: vsUrl, version },
    { filename: 'Observation-example.json', resourceType: 'Observation' },
  ];

  if (options.extraUnlistedProfile) {
    await writeFile(
      path.join(pkgDir, 'StructureDefinition-unlisted.json'),
      JSON.stringify({
        resourceType: 'StructureDefinition',
        url: options.extraUnlistedProfile,
        version,
        fhirVersion: '4.0.1',
        type: 'Patient',
        kind: 'resource',
        snapshot: { element: [{ id: 'Patient', path: 'Patient' }] },
      }),
    );
  }
  if (options.extraUnlistedValueSet) {
    await writeFile(
      path.join(pkgDir, 'ValueSet-unlisted.json'),
      JSON.stringify({
        resourceType: 'ValueSet',
        url: options.extraUnlistedValueSet,
        version,
        status: 'active',
        expansion: { contains: [{ system: csUrl, code: 'unlisted-code' }] },
      }),
    );
  }

  if (options.withIndex || options.partialIndex) {
    await writeFile(
      path.join(pkgDir, '.index.json'),
      JSON.stringify({ 'index-version': 2, files: indexEntries }),
    );
  }

  return pkgDir;
}

describe('p2-coldstart-index-perf', () => {
  describe('compact head+tail header scanner and symlink/size safety', () => {
    it('classifies standard, alphabetically-sorted tail, split head+tail, BOM, and non-target large JSON files accurately', async () => {
      const store = await makeTempDir('records-p2-header-');
      const pkgSorted = await writeSyntheticPackage(store, 'test.sorted', '2.1.0', {
        sortedLargeCodeSystem: true,
      });
      const pkgSplit = await writeSyntheticPackage(store, 'test.split', '3.4.5', {
        splitTailVersion: true,
      });

      const sortedResult = scanFhirJsonHeaderSync(pkgSorted, 'CodeSystem-codes.json', TARGET_TYPES);
      expect(sortedResult).toMatchObject({
        status: 'match',
        header: {
          resourceType: 'CodeSystem',
          url: 'https://example.test/test.sorted/CodeSystem/codes',
          version: '2.1.0',
        },
      });

      const splitResult = scanFhirJsonHeaderSync(pkgSplit, 'CodeSystem-codes.json', TARGET_TYPES);
      expect(splitResult).toMatchObject({
        status: 'match',
        header: {
          resourceType: 'CodeSystem',
          url: 'https://example.test/test.split/CodeSystem/codes',
          version: '3.4.5',
        },
      });

      const nonTarget = scanFhirJsonHeaderSync(pkgSorted, 'Observation-example.json', TARGET_TYPES);
      expect(nonTarget.status).toBe('not-target');

      // UTF-8 BOM + escaped quotes inside string values.
      await writeFile(
        path.join(pkgSorted, 'StructureDefinition-bom.json'),
        `\uFEFF${JSON.stringify({
          resourceType: 'StructureDefinition',
          url: 'https://example.test/bom/SD',
          version: '1.0.0',
          title: 'Quoted \\"title\\" value',
          description: 'z'.repeat(12_000),
        })}`,
      );
      const bomResult = scanFhirJsonHeaderSync(pkgSorted, 'StructureDefinition-bom.json', TARGET_TYPES);
      expect(bomResult).toMatchObject({
        status: 'match',
        header: {
          resourceType: 'StructureDefinition',
          url: 'https://example.test/bom/SD',
          version: '1.0.0',
        },
      });

      // Invalid non-string version rejected as identity-mismatch.
      await writeFile(
        path.join(pkgSorted, 'StructureDefinition-badver.json'),
        JSON.stringify({
          resourceType: 'StructureDefinition',
          url: 'https://example.test/bad/SD',
          version: 42,
          description: 'z'.repeat(12_000),
        }),
      );
      expect(scanFhirJsonHeaderSync(pkgSorted, 'StructureDefinition-badver.json', TARGET_TYPES)).toEqual({
        status: 'unavailable',
        cause: 'identity-mismatch',
      });
    });

    it('rejects escaping symlinks, dangling symlinks, and oversized files while allowing inner symlinks', async () => {
      const store = await makeTempDir('records-p2-symlink-');
      const outside = await makeTempDir('records-p2-outside-');
      const pkgDir = await writeSyntheticPackage(store, 'test.sec', '1.0.0');

      const outsideFile = path.join(outside, 'StructureDefinition-escape.json');
      await writeFile(outsideFile, JSON.stringify({ resourceType: 'StructureDefinition', url: 'https://evil.test/sd' }));
      await symlink(outsideFile, path.join(pkgDir, 'escape.json'));
      await symlink(path.join(pkgDir, 'missing.json'), path.join(pkgDir, 'dangling.json'));
      await symlink(path.join(pkgDir, 'StructureDefinition-patient.json'), path.join(pkgDir, 'inner-link.json'));

      const hugePath = path.join(pkgDir, 'oversized.json');
      await writeFile(hugePath, '');
      await truncate(hugePath, 33 * 1024 * 1024);

      const boundary = await realpath(pkgDir);
      expect(scanFhirJsonHeaderSync(boundary, 'escape.json', TARGET_TYPES)).toEqual({
        status: 'unavailable',
        cause: 'unsafe-file',
      });
      expect(scanFhirJsonHeaderSync(boundary, 'dangling.json', TARGET_TYPES)).toEqual({
        status: 'unavailable',
        cause: 'unsafe-file',
      });
      expect(scanFhirJsonHeaderSync(boundary, 'oversized.json', TARGET_TYPES)).toEqual({
        status: 'unavailable',
        cause: 'resource-too-large',
      });
      expect(scanFhirJsonHeaderSync(boundary, 'inner-link.json', TARGET_TYPES)).toMatchObject({
        status: 'match',
        header: {
          resourceType: 'StructureDefinition',
          url: 'https://example.test/test.sec/StructureDefinition/patient',
        },
      });
    });

    it('augments partial .index.json files by scanning only unlisted files and rejects stale deleted entries', async () => {
      const store = await makeTempDir('records-p2-partial-');
      const unlistedProfile = 'https://example.test/test.partial/StructureDefinition/unlisted';
      const unlistedVs = 'https://example.test/test.partial/ValueSet/unlisted';
      const pkgDir = await writeSyntheticPackage(store, 'test.partial', '1.0.0', {
        partialIndex: true,
        extraUnlistedProfile: unlistedProfile,
        extraUnlistedValueSet: unlistedVs,
      });

      const discovered = new Set<string>();
      await scanPackageDirectory(pkgDir, discovered);
      expect(discovered.has('https://example.test/test.partial/StructureDefinition/patient')).toBe(true);
      expect(discovered.has(unlistedProfile)).toBe(true);

      const vsLoader = new ValueSetPackageLoader(new ValueSetCache(), new ValueSetPackageResourceAccess([store]));
      const unlistedCodes = await vsLoader.loadValueSet(unlistedVs, 'R4');
      expect(unlistedCodes).toContain('unlisted-code');

      // Delete a profile still referenced by .index.json -> stale entry must NOT remain discoverable.
      await rm(path.join(pkgDir, 'StructureDefinition-patient.json'));
      const afterDelete = new Set<string>();
      await scanPackageDirectory(pkgDir, afterDelete, undefined, true);
      expect(afterDelete.has('https://example.test/test.partial/StructureDefinition/patient')).toBe(false);
      expect(afterDelete.has(unlistedProfile)).toBe(true);
    });
  });

  describe('CWE-59 symlink-safe persistent index and dedicated cache dir', () => {
    it('refuses to read or overwrite a symlinked persistent index file without touching the symlink target', async () => {
      const store = await makeTempDir('records-p2-cwe59-store-');
      const victimDir = await makeTempDir('records-p2-cwe59-victim-');
      await writeSyntheticPackage(store, 'test.safe', '1.0.0', { withIndex: true });

      const victimFile = path.join(victimDir, 'victim.json');
      const originalVictimContent = '{"protected":true}';
      await writeFile(victimFile, originalVictimContent);

      // Symlink at sdloader-profile-index.json pointing to victimFile
      const indexPath = path.join(store, 'sdloader-profile-index.json');
      await symlink(victimFile, indexPath);

      await expect(loadFromPersistentIndex(store)).resolves.toBeNull();
      await expect(
        saveToPersistentIndex(store, new Set(['https://example.test/sd']), []),
      ).rejects.toThrow(/symlink/i);

      // Victim file untouched and zero temp files left behind
      await expect(readFile(victimFile, 'utf8')).resolves.toBe(originalVictimContent);
      expect((await readdir(store)).filter(name => name.endsWith('.tmp'))).toEqual([]);

      // Direct atomic helper also refuses symlink targets on read and write
      const directLink = path.join(store, 'direct-link.json');
      await symlink(victimFile, directLink);
      await expect(readRegularFileNoFollow(directLink, 1024 * 1024)).resolves.toBeNull();
      await expect(writeAtomicJsonFileNoFollow(directLink, '{"x":1}')).rejects.toThrow(/symlink/i);
      await expect(readFile(victimFile, 'utf8')).resolves.toBe(originalVictimContent);
    });

    it('persists profile, terminology, and fallback indexes into RECORDS_INDEX_CACHE_DIR without mutating a read-only store and invalidates on change', async () => {
      const store = await makeTempDir('records-p2-ro-store-');
      const cacheDir = await makeTempDir('records-p2-dedicated-cache-');
      const pkgDir = await writeSyntheticPackage(store, 'test.cached', '1.0.0', {
        sortedLargeCodeSystem: true,
      });

      vi.stubEnv('RECORDS_INDEX_CACHE_DIR', cacheDir);

      // Cold scan populates RECORDS_INDEX_CACHE_DIR without creating sdloader-profile-index.json inside store.
      const firstProfiles = new Set<string>();
      await scanCacheDirectory(store, firstProfiles);
      expect(firstProfiles.has('https://example.test/test.cached/StructureDefinition/patient')).toBe(true);
      expect((await readdir(store)).includes('sdloader-profile-index.json')).toBe(false);
      expect((await readdir(cacheDir)).some(name => name.startsWith('sdloader-profile-index-'))).toBe(true);

      // Warm load hits dedicated cache dir cleanly.
      const loaded = await loadFromPersistentIndex(store);
      expect(loaded?.has('https://example.test/test.cached/StructureDefinition/patient')).toBe(true);

      // ValueSetPackageLoader populates terminology-store-index in dedicated cache dir.
      const vsLoader1 = new ValueSetPackageLoader(new ValueSetCache(), new ValueSetPackageResourceAccess([store]));
      const codes1 = await vsLoader1.loadValueSet('https://example.test/test.cached/ValueSet/codes', 'R4');
      expect(codes1).toContain('C0');
      expect((await readdir(cacheDir)).some(name => name.startsWith('terminology-store-index-'))).toBe(true);

      // Fallback inventory persists cleanly to dedicated cache dir for unindexed package references.
      const ref1 = await readPackageReference(pkgDir, 'https://example.test/test.cached/StructureDefinition/patient', 'R4', undefined, false);
      expect(ref1.status).toBe('found');
      await new Promise(resolve => setTimeout(resolve, 20));
      clearProfileReferencePackageIndexCache();
      const ref2 = await readPackageReference(pkgDir, 'https://example.test/test.cached/StructureDefinition/patient', 'R4', undefined, false);
      expect(ref2.status).toBe('found');

      // Modifying package.json (even within 1s racy-clean window) invalidates persisted profile & terminology indexes.
      await writeFile(
        path.join(pkgDir, 'package.json'),
        JSON.stringify({ name: 'test.cached', version: '1.0.0', description: 'updated-manifest' }),
      );
      await expect(loadFromPersistentIndex(store)).resolves.toBeNull();

      // Clear in-memory caches and verify updated ValueSet code is picked up immediately.
      await writeFile(
        path.join(pkgDir, 'ValueSet-codes.json'),
        JSON.stringify({
          resourceType: 'ValueSet',
          url: 'https://example.test/test.cached/ValueSet/codes',
          version: '1.0.0',
          status: 'active',
          compose: { include: [{ system: 'https://example.test/test.cached/CodeSystem/codes', concept: [{ code: 'C1' }] }] },
        }),
      );
      vsLoader1.clearLookupState();
      const vsLoader2 = new ValueSetPackageLoader(new ValueSetCache(), new ValueSetPackageResourceAccess([store]));
      const codes2 = await vsLoader2.loadValueSet('https://example.test/test.cached/ValueSet/codes', 'R4');
      expect(codes2).toContain('C1');
      expect(codes2).not.toContain('C0');
    });
  });

  describe('multi-IG cold vs warm performance and zero behavioral drift', () => {
    it('cold-builds and warm-loads a 30-IG store with identical validation results and sub-1s warm startup', async () => {
      const store = await makeTempDir('records-p2-multi-ig-');
      const cacheDir = await makeTempDir('records-p2-multi-ig-cache-');

      // Seed minimal R4 base Patient + 30 synthetic IGs mixing indexed, partial-indexed, and unindexed packages.
      const coreDir = path.join(store, 'hl7.fhir.r4.core#4.0.1', 'package');
      await mkdir(coreDir, { recursive: true });
      await writeFile(path.join(coreDir, 'package.json'), JSON.stringify({ name: 'hl7.fhir.r4.core', version: '4.0.1', fhirVersions: ['4.0.1'] }));
      await writeFile(
        path.join(coreDir, 'StructureDefinition-Patient.json'),
        JSON.stringify({
          resourceType: 'StructureDefinition',
          id: 'Patient',
          url: 'http://hl7.org/fhir/StructureDefinition/Patient',
          version: '4.0.1',
          name: 'Patient',
          status: 'active',
          kind: 'resource',
          abstract: false,
          type: 'Patient',
          fhirVersion: '4.0.1',
          snapshot: {
            element: [
              { id: 'Patient', path: 'Patient', min: 0, max: '*' },
              { id: 'Patient.id', path: 'Patient.id', min: 0, max: '1', type: [{ code: 'id' }] },
              { id: 'Patient.active', path: 'Patient.active', min: 0, max: '1', type: [{ code: 'boolean' }] },
            ],
          },
        }),
      );
      await writeFile(
        path.join(coreDir, '.index.json'),
        JSON.stringify({
          'index-version': 2,
          files: [{ filename: 'StructureDefinition-Patient.json', resourceType: 'StructureDefinition', url: 'http://hl7.org/fhir/StructureDefinition/Patient', version: '4.0.1' }],
        }),
      );

      for (let i = 0; i < 30; i++) {
        await writeSyntheticPackage(store, `ig.synthetic.pkg${i}`, '1.0.0', {
          withIndex: i % 3 === 0,
          partialIndex: i % 3 === 1,
          sortedLargeCodeSystem: i % 3 === 2,
          ...(i % 3 === 1 ? { extraUnlistedProfile: `https://example.test/ig.synthetic.pkg${i}/StructureDefinition/extra` } : {}),
        });
      }

      const samplePatient = {
        resourceType: 'Patient',
        id: 'p1',
        active: true,
      };

      // 1. Cold run without persisted index
      const tCold = performance.now();
      const coldValidator = new RecordsValidator({
        packageCachePath: store,
        bundledProfilesPath: null,
        terminologyPackageDirectories: [store],
        autoDownload: false,
        prewarmProfileSource: false,
      });
      await coldValidator.waitForInitialization();
      const coldIssues = await coldValidator.validate(samplePatient, undefined, 'R4');
      const coldMs = performance.now() - tCold;

      // 2. Populate persistent indexes cleanly via dedicated cache dir + writer
      vi.stubEnv('RECORDS_INDEX_CACHE_DIR', cacheDir);
      await scanCacheDirectory(store, new Set(), { indexWriter: createProfileIndexWriter(store) });
      const warmupVs = new ValueSetPackageLoader(new ValueSetCache(), new ValueSetPackageResourceAccess([store]));
      await warmupVs.loadValueSet('https://example.test/ig.synthetic.pkg2/ValueSet/codes', 'R4');

      // 3. Clear all in-memory caches to simulate a fresh process warm-index startup
      clearSharedPackageProfileIndexCaches();
      clearProfileReferencePackageIndexCache();
      clearFastTerminologyStoreIndex();

      const tWarm = performance.now();
      const warmValidator = new RecordsValidator({
        packageCachePath: store,
        bundledProfilesPath: null,
        terminologyPackageDirectories: [store],
        autoDownload: false,
        prewarmProfileSource: false,
      });
      await warmValidator.waitForInitialization();
      const warmIssues = await warmValidator.validate(samplePatient, undefined, 'R4');
      const warmMs = performance.now() - tWarm;

      const stripTimestamp = (issues: typeof coldIssues) =>
        issues.map(({ timestamp: _ts, ...rest }) => rest);
      expect(warmValidator.isAvailable()).toBe(true);
      expect(coldValidator.isAvailable()).toBe(true);
      expect(stripTimestamp(warmIssues)).toEqual(stripTimestamp(coldIssues));
      expect(warmMs).toBeLessThan(1_000);
      expect(coldMs).toBeLessThan(5_000);

      // Verify unified scan catalog returns both profile and terminology entries cleanly.
      const unified = scanPackageUnifiedSync(path.join(store, 'ig.synthetic.pkg2#1.0.0', 'package'));
      expect(unified?.profileUrls.has('https://example.test/ig.synthetic.pkg2/StructureDefinition/patient')).toBe(true);
      expect(unified?.terminology?.some(t => t.key === 'CodeSystem|https://example.test/ig.synthetic.pkg2/CodeSystem/codes')).toBe(true);
    });

    it('preserves strict store-precedence tie-breaking, refuses escaping ValueSet symlinks, and detects new files inside <pkg>/package/', async () => {
      const storeA = await makeTempDir('records-p2-tie-a-');
      const storeB = await makeTempDir('records-p2-tie-b-');
      const outside = await makeTempDir('records-p2-vs-outside-');
      const vsUrl = 'https://example.test/tie/ValueSet/unversioned';
      const writeUnversionedVs = async (store: string, code: string) => {
        const pkgDir = path.join(store, 'example.tie#1.0.0', 'package');
        await mkdir(pkgDir, { recursive: true });
        await writeFile(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'example.tie', version: '1.0.0', fhirVersions: ['4.0.1'] }));
        await writeFile(path.join(pkgDir, 'ValueSet-tie.json'), JSON.stringify({
          resourceType: 'ValueSet',
          url: vsUrl,
          status: 'active',
          expansion: { contains: [{ system: 'https://example.test/tie/cs', code }] },
        }));
        return pkgDir;
      };
      const pkgA = await writeUnversionedVs(storeA, 'from-store-a');
      await writeUnversionedVs(storeB, 'from-store-b');

      // Earlier store must always win ties (antisymmetric comparator).
      const loaderAB = new ValueSetPackageLoader(new ValueSetCache(), new ValueSetPackageResourceAccess([storeA, storeB]));
      const codesAB = await loaderAB.loadValueSet(vsUrl, 'R4');
      expect(codesAB).toContain('from-store-a');
      expect(codesAB).not.toContain('from-store-b');

      const loaderBA = new ValueSetPackageLoader(new ValueSetCache(), new ValueSetPackageResourceAccess([storeB, storeA]));
      const codesBA = await loaderBA.loadValueSet(vsUrl, 'R4');
      expect(codesBA).toContain('from-store-b');
      expect(codesBA).not.toContain('from-store-a');

      // Adding a new file directly inside <pkg>/package/ must invalidate in-memory directory signature automatically.
      const addedVsUrl = 'https://example.test/tie/ValueSet/newly-added';
      await writeFile(path.join(pkgA, 'ValueSet-added.json'), JSON.stringify({
        resourceType: 'ValueSet',
        url: addedVsUrl,
        status: 'active',
        expansion: { contains: [{ system: 'https://example.test/tie/cs', code: 'added-live' }] },
      }));
      const addedCodes = await loaderAB.loadValueSet(addedVsUrl, 'R4');
      expect(addedCodes).toContain('added-live');

      // Escaping symlink inside a package (even if named in .index.json) must be refused.
      const escapedVsUrl = 'https://example.test/tie/ValueSet/escaped';
      const outsideVs = path.join(outside, 'ValueSet-escaped.json');
      await writeFile(outsideVs, JSON.stringify({
        resourceType: 'ValueSet',
        url: escapedVsUrl,
        status: 'active',
        expansion: { contains: [{ system: 'https://example.test/tie/cs', code: 'secret-leak' }] },
      }));
      await symlink(outsideVs, path.join(pkgA, 'ValueSet-escaped.json'));
      await writeFile(path.join(pkgA, '.index.json'), JSON.stringify({
        'index-version': 2,
        files: [
          { filename: 'ValueSet-tie.json', resourceType: 'ValueSet', url: vsUrl },
          { filename: 'ValueSet-added.json', resourceType: 'ValueSet', url: addedVsUrl },
          { filename: 'ValueSet-escaped.json', resourceType: 'ValueSet', url: escapedVsUrl },
        ],
      }));
      const freshLoader = new ValueSetPackageLoader(new ValueSetCache(), new ValueSetPackageResourceAccess([storeA]));
      await expect(freshLoader.loadValueSet(escapedVsUrl, 'R4')).resolves.toBeNull();
    });
  });
});
