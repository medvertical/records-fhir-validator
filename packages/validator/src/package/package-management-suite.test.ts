import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fsSync, { promises as fs, readFileSync, type FSWatcher } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';
import tarStream from 'tar-stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withPackageCatalogPreparation } from '../core/package-catalog-preparation.js';
import { copyPreparedProfileDefinition } from '../core/prepared-profile-definitions.js';
import { constrainedProfileElements } from '../core/prepared-profile-rules.js';
import { clearPackageProfileIdentityCache, readProfileFileIdentityResult, readProfileFileResult } from '../core/sd-loader-package-profile-reader.js';
import { StructureDefinitionLoader } from '../core/structure-definition-loader';
import { logger } from '../logger';
import { assertPackageSensitiveLoggingBoundary } from './__tests__/package-sensitive-logging-contracts';
import { applyProfilePinToCanonical, applyResourcePinToCanonical, buildDependencyClosure, clearCanonicalPinCaches, copyProfilePackageProvenance, dependencyClosureEntries, derivePackagePinContext, deriveResourcePinContext, lookupProfilePackageProvenance, recordProfilePackageProvenance, resolvePinnedCanonicalSource, resolvePinnedVersionForCanonical, selectStandInRelease, withPinnedCanonicalSource } from './canonical-pin-context';
import { clearInstalledManifestCandidateCache, PackageDependencyAliases, readInstalledManifestCandidates, type PackageDependencyAlias } from './canonical-pin-manifest-candidates.js';
import { isAbsentPathError, reportUnreadablePackageResource, reportUnreadablePackageStore, resetPackageStoreDiagnostics, type InstalledPackageManifest } from './canonical-pin-store';
import { DEFAULT_MAX_PACKAGE_BYTES, isAllowedPackageTarballUrl, isIgnorablePackageArchiveMetadata, isSafePackageArchiveEntry, isSafePackageArchivePath, isSafePackageId, isSafePackageVersion, packageErrorMetadata, PackageManifestCache, packageReferenceMetadata, packageTargetMetadata, resolvePackageDownloadRequest, resolvePackageInstallationTarget, resolvePackageManifestVersion, resolvePackageSizeLimit, type PackageManifest, type PackageVersion } from './package-artifact-policy.js';
import { PackageDownloader } from './package-downloader';
import { detectPackageForProfile } from './package-profile-detector';
import { detectKnownPackageForProfile, replaceInstalledPackageDirectory, type PackageDirectoryOperations } from './package-profile-patterns';
import { PackageRegistryClient } from './package-registry-client';
import { prepareInstalledProfileMetadata, readPreparedProfileMetadata } from './prepared-profile-artifact.js';
import { setProfileSource } from '../persistence';
import { sensitiveValueMetadata } from '../utils/sensitive-logging-metadata';
import { rankedDeclarationsForCanonical } from '../validators/valueset-package-resource-access';
import { clearPackageCanonicalIndex, findResourceInPackages } from '../validators/valueset-package-search';

describe("canonical-pin-context", () => {
  const IG_CANONICAL = 'http://example.org/fhir/igx';
  const DEP_PROFILE = 'http://example.org/fhir/dep/StructureDefinition/dep-profile';
  const OWN_PROFILE = `${IG_CANONICAL}/StructureDefinition/own-profile`;
  const SHARED_PROFILE = 'http://example.org/fhir/shared/StructureDefinition/shared-profile';

  const igxSample = { url: `${IG_CANONICAL}/Questionnaire/sample`, version: '1.0.0' };

  describe('canonical pin context', () => {
    const tempDirs: string[] = [];

    afterEach(async () => {
      await Promise.all(tempDirs.map(dir => rm(dir, { recursive: true, force: true })));
      tempDirs.length = 0;
    });

    async function createStore(): Promise<string> {
      const dir = await mkdtemp(path.join(tmpdir(), 'canonical-pins-'));
      tempDirs.push(dir);
      return dir;
    }

    it('resolves an unversioned canonical to the version the owning IG pins', async () => {
      const store = await createStore();
      await writeIgxPackage(store, { 'example.dep': '1.0.0' });
      await writePackage(store, 'example.dep', '1.0.0', [{ url: DEP_PROFILE, version: '1.0.0' }]);
      await writePackage(store, 'example.dep', '2.0.0', [{ url: DEP_PROFILE, version: '2.0.0' }]);

      await expect(applyResourcePinToCanonical([store], igxSample, DEP_PROFILE))
        .resolves.toBe(`${DEP_PROFILE}|1.0.0`);
    });

    it('keeps current behavior when the owning IG declares no matching pin', async () => {
      const store = await createStore();
      await writeIgxPackage(store, {});
      await writePackage(store, 'example.dep', '2.0.0', [{ url: DEP_PROFILE, version: '2.0.0' }]);

      await expect(applyResourcePinToCanonical([store], igxSample, DEP_PROFILE))
        .resolves.toBe(DEP_PROFILE);
    });

    it('keeps current behavior when the pinned package version is not installed', async () => {
      const store = await createStore();
      await writeIgxPackage(store, { 'example.dep': '3.0.0' });
      await writePackage(store, 'example.dep', '2.0.0', [{ url: DEP_PROFILE, version: '2.0.0' }]);

      await expect(applyResourcePinToCanonical([store], igxSample, DEP_PROFILE))
        .resolves.toBe(DEP_PROFILE);
    });

    it('prefers the owning IG itself over a pinned dependency shipping the same canonical', async () => {
      const store = await createStore();
      await writeIgxPackage(store, { 'example.dep': '1.0.0' }, [
        { url: OWN_PROFILE, version: '1.0.0' },
      ]);
      await writePackage(store, 'example.dep', '1.0.0', [{ url: OWN_PROFILE, version: '9.9.9' }]);

      await expect(applyResourcePinToCanonical([store], igxSample, OWN_PROFILE))
        .resolves.toBe(`${OWN_PROFILE}|1.0.0`);
    });

    it('resolves multi-IG conflicts in the declared dependency order', async () => {
      const store = await createStore();
      await writeIgxPackage(store, { 'example.first': '1.0.0', 'example.second': '1.0.0' });
      await writePackage(store, 'example.first', '1.0.0', [{ url: SHARED_PROFILE, version: '1.1.0' }]);
      await writePackage(store, 'example.second', '1.0.0', [{ url: SHARED_PROFILE, version: '1.2.0' }]);

      await expect(applyResourcePinToCanonical([store], igxSample, SHARED_PROFILE))
        .resolves.toBe(`${SHARED_PROFILE}|1.1.0`);
    });

    it('never rewrites core FHIR canonicals or already-versioned canonicals', async () => {
      const store = await createStore();
      await writeIgxPackage(store, { 'example.dep': '1.0.0' });
      await writePackage(store, 'example.dep', '1.0.0', [{ url: DEP_PROFILE, version: '1.0.0' }]);

      await expect(applyResourcePinToCanonical(
        [store], igxSample, 'http://hl7.org/fhir/StructureDefinition/Questionnaire',
      )).resolves.toBe('http://hl7.org/fhir/StructureDefinition/Questionnaire');
      await expect(applyResourcePinToCanonical([store], igxSample, `${DEP_PROFILE}|2.0.0`))
        .resolves.toBe(`${DEP_PROFILE}|2.0.0`);
    });

    it('derives no context for resources without a canonical identity', async () => {
      const store = await createStore();
      await writeIgxPackage(store, { 'example.dep': '1.0.0' });

      await expect(deriveResourcePinContext([store], { resourceType: 'Patient', id: 'p1' }))
        .resolves.toBeNull();
      await expect(deriveResourcePinContext([store], { url: igxSample.url }))
        .resolves.toBeNull();
    });

    it('requires the artifact version to match the owning package version', async () => {
      const store = await createStore();
      await writeIgxPackage(store, { 'example.dep': '1.0.0' });

      await expect(deriveResourcePinContext(
        [store], { url: igxSample.url, version: '9.0.0' },
      )).resolves.toBeNull();
    });

    it('skips pinned packages of a different FHIR version family', async () => {
      const store = await createStore();
      await writeIgxPackage(store, { 'example.dep': '1.0.0' });
      await writePackage(store, 'example.dep', '1.0.0', [{ url: DEP_PROFILE, version: '1.0.0' }], {
        fhirVersions: ['5.0.0'],
      });
      const context = await deriveResourcePinContext([store], igxSample);

      expect(context).not.toBeNull();
      await expect(resolvePinnedVersionForCanonical([store], context!, DEP_PROFILE, 'R4'))
        .resolves.toBeNull();
    });

    async function writeIgxPackage(
      store: string,
      dependencies: Record<string, string>,
      extraIndexEntries: Array<{ url: string; version: string }> = [],
    ): Promise<void> {
      await writePackage(store, 'example.igx', '1.0.0', [
        { url: igxSample.url, version: igxSample.version },
        ...extraIndexEntries,
      ], { canonical: IG_CANONICAL, dependencies });
    }
  });

  async function writePackage(
    store: string,
    name: string,
    version: string,
    indexEntries: Array<{ url: string; version: string }>,
    manifestExtras: Record<string, unknown> = {},
  ): Promise<void> {
    const packageDir = path.join(store, `${name}#${version}`, 'package');
    await mkdir(packageDir, { recursive: true });
    await writeFile(path.join(packageDir, 'package.json'), JSON.stringify({
      name,
      version,
      fhirVersions: ['4.0.1'],
      ...manifestExtras,
    }));
    await writeFile(path.join(packageDir, '.index.json'), JSON.stringify({
      'index-version': 2,
      files: indexEntries.map((entry, position) => ({
        filename: `resource-${position}.json`,
        resourceType: 'StructureDefinition',
        url: entry.url,
        version: entry.version,
      })),
    }));
  }
});

describe("canonical-pin-dependency-closure", () => {
  function manifest(
    name: string,
    version: string,
    dependencies: Record<string, string> = {},
    storeRank = 0,
  ): InstalledPackageManifest {
    return {
      ref: { name, version },
      canonical: null,
      fhirVersions: ['4.0.1'],
      dependencies: Object.entries(dependencies).map(([dependency, release]) => ({
        name: dependency,
        version: release,
      })),
      storeRank,
    };
  }

  const isCore = (name: string) => name === 'hl7.fhir.r4.core';

  describe('selectStandInRelease', () => {
    it('takes the declared release when it is installed', () => {
      expect(selectStandInRelease(['1.4.0', '1.5.4'], '1.4.0')).toBe('1.4.0');
    });

    it('does not substitute an unavailable literal patch', () => {
      expect(selectStandInRelease(['2.0.0', '4.0.3'], '2.0.4')).toBeNull();
      expect(selectStandInRelease(['2.0.0', '2.0.5', '2.1.4'], '2.0.4')).toBeNull();
    });

    it('keeps an unavailable literal opaque despite equally near patches', () => {
      expect(selectStandInRelease(['2.0.3', '2.0.5'], '2.0.4')).toBeNull();
    });

    it('never crosses a minor or major version', () => {
      expect(selectStandInRelease(['1.5.0', '1.5.4', '1.6.0'], '1.4.0')).toBeNull();
      expect(selectStandInRelease(['3.0.0'], '2.0.4')).toBeNull();
    });

    it('does not substitute the maturity of an unavailable literal', () => {
      expect(selectStandInRelease(['1.0.0-ballot', '1.0.1'], '1.0.0')).toBeNull();
      expect(selectStandInRelease(['1.0.0', '1.0.0-ballot2'], '1.0.0-ballot')).toBeNull();
    });

    it('reads a short or wildcard patch', () => {
      expect(selectStandInRelease(['1.4.0'], '1.4')).toBe('1.4.0');
      expect(selectStandInRelease(['1.4.1', '1.4.3', '1.4.4-ballot'], '1.4.x')).toBe('1.4.3');
    });

    it('matches versions that are not numeric releases only exactly', () => {
      expect(selectStandInRelease(['current'], 'current')).toBe('current');
      expect(selectStandInRelease(['1.0.0'], 'current')).toBeNull();
    });
  });

  describe('buildDependencyClosure', () => {
    it('orders the source first, then its dependencies breadth-first', () => {
      const closure = buildDependencyClosure([
        manifest('de.gematik.isip', '1.0.2', {
          'de.gematik.isik-basismodul': '2.0.4',
          'kbv.mio.ueberleitungsbogen': '1.0.0',
        }),
        manifest('de.gematik.isik-basismodul', '2.0.0', {
          'de.basisprofil.r4': '1.4.0',
          'hl7.fhir.r4.core': '4.0.1',
        }),
        manifest('de.gematik.isik-basismodul', '4.0.3', { 'de.basisprofil.r4': '1.5.2' }),
        manifest('kbv.mio.ueberleitungsbogen', '1.0.0', { 'de.basisprofil.r4': '1.3.2' }),
        manifest('de.basisprofil.r4', '1.3.2'),
        manifest('de.basisprofil.r4', '1.4.0'),
        manifest('de.basisprofil.r4', '1.5.4'),
        manifest('hl7.fhir.r4.core', '4.0.1'),
      ], { name: 'de.gematik.isip', version: '1.0.2' }, {}, isCore);

      expect(closure).toEqual([
        { name: 'de.gematik.isip', version: '1.0.2' },
        { name: 'kbv.mio.ueberleitungsbogen', version: '1.0.0' },
        { name: 'de.basisprofil.r4', version: '1.3.2' },
      ]);
    });

    it('ends a branch at a dependency with no installed stand-in', () => {
      const closure = buildDependencyClosure([
        manifest('example.ig', '1.0.0', { 'example.base': '2.0.0' }),
        manifest('example.base', '3.0.0', { 'example.deep': '1.0.0' }),
        manifest('example.deep', '1.0.0'),
      ], { name: 'example.ig', version: '1.0.0' }, {}, isCore);

      expect(closure).toEqual([{ name: 'example.ig', version: '1.0.0' }]);
    });

    it('resolves a host-pinned package only at its pinned release', () => {
      const manifests = [
        manifest('example.ig', '1.0.0', { 'example.base': '1.4.0' }),
        manifest('example.base', '1.4.0'),
        manifest('example.base', '1.5.4'),
      ];

      expect(buildDependencyClosure(manifests, { name: 'example.ig', version: '1.0.0' }, {
        'example.base': '1.5.4',
      }, isCore)).toEqual([
        { name: 'example.ig', version: '1.0.0' },
        { name: 'example.base', version: '1.5.4' },
      ]);
      expect(buildDependencyClosure(manifests, { name: 'example.ig', version: '1.0.0' }, {
        'example.base': '9.9.9',
      }, isCore)).toEqual([{ name: 'example.ig', version: '1.0.0' }]);
    });

    it('visits each installed release once, whatever cycle the manifests declare', () => {
      const closure = buildDependencyClosure([
        manifest('example.a', '1.0.0', { 'example.b': '1.0.0' }),
        manifest('example.b', '1.0.0', { 'example.a': '1.0.0' }),
      ], { name: 'example.a', version: '1.0.0' }, {}, isCore);

      expect(closure).toEqual([
        { name: 'example.a', version: '1.0.0' },
        { name: 'example.b', version: '1.0.0' },
      ]);
    });

    it('is empty when the source package is not installed', () => {
      expect(buildDependencyClosure([], { name: 'example.ig', version: '1.0.0' }, {}, isCore))
        .toEqual([]);
    });
  });

  describe('Authority-sensitive closure boundaries', () => {
    it.each([64, 65])('retains the exact boundary at %s packages', count => {
      const manifests = Array.from({ length: count }, (_, index) => manifest(`example.${index}`, '1.0.0',
        index + 1 < count ? { [`example.${index + 1}`]: '1.0.0' } : { 'example.0': '1.0.0' }));
      const entries = dependencyClosureEntries(manifests, { name: 'example.0', version: '1.0.0' }, {}, isCore);
      expect(entries.filter(entry => entry.status === 'available')).toHaveLength(64);
      expect(entries.filter(entry => entry.status === 'unavailable')).toEqual(count === 64 ? [] : [
        { status: 'unavailable', ref: { name: 'example.64', version: '1.0.0' }, cause: 'closure-limit' }]);
    });
    it('retains an unavailable earlier direct dependency before a later direct hit', () => {
      const entries = dependencyClosureEntries([manifest('example.source', '1.0.0', {
        'example.opaque': '1.0.4', 'example.target': '1.0.0' }), manifest('example.opaque', '1.0.0'),
        manifest('example.target', '1.0.0')], { name: 'example.source', version: '1.0.0' }, {}, isCore);
      expect(entries.map(entry => entry.status)).toEqual(['available', 'unavailable', 'available']);
      expect(entries[1]).toEqual({ status: 'unavailable', ref: { name: 'example.opaque', version: '1.0.4' }, cause: 'dependency-missing' });
    });
  });
});

describe("canonical-pin-manifest-candidates", () => {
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
      // Linux Node 26 emulates recursive fs.watch via internal non-recursive fs.watch calls per directory.
      const expectedWatchTargets = new Set([storeA, fsSync.realpathSync(storeA)]);
      const storeWatchCalls = watchSpy.mock.calls.filter(call => {
        const options = call[1] as { recursive?: boolean; persistent?: boolean } | undefined;
        return expectedWatchTargets.has(String(call[0]))
          && typeof options === 'object'
          && options !== null
          && options.recursive === true;
      });
      expect(storeWatchCalls).toHaveLength(1);
      expect(storeWatchCalls[0]?.[1]).toMatchObject({ persistent: false, recursive: true });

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
});

describe("canonical-pin-provenance", () => {
  const url = 'http://example.org/StructureDefinition/Parent';

  describe('profile package origin', () => {
    it('does not infer origin from equal FHIR content or canonical identity', () => {
      const loaded = { url, version: '1' };
      const host = { url, version: '1' };
      recordProfilePackageProvenance(loaded, 'example.owner#2.0.0');
      expect(lookupProfilePackageProvenance(loaded)).toEqual({ name: 'example.owner', version: '2.0.0' });
      expect(lookupProfilePackageProvenance(host)).toBeNull();
      expect(JSON.stringify(loaded)).toBe(JSON.stringify(host));
    });

    it.each([{ url: `${url}-other` }, { version: '2' }])('rejects a copied origin after an identity change: %j', mutation => {
      const loaded = { url, version: '1' };
      recordProfilePackageProvenance(loaded, 'example.owner#1.0.0');
      expect(lookupProfilePackageProvenance({ ...loaded, ...mutation })).toBeNull();
      expect(lookupProfilePackageProvenance(loaded)).toEqual({ name: 'example.owner', version: '1.0.0' });
    });

    it('retains known origin for a profile without a business version', () => {
      const loaded = { url };
      recordProfilePackageProvenance(loaded, 'example.owner#1.0.0');
      expect(lookupProfilePackageProvenance({ ...loaded })).toEqual({ name: 'example.owner', version: '1.0.0' });
      expect(lookupProfilePackageProvenance({ ...loaded, version: '1' })).toBeNull();
    });

    it('does not invent provenance from a malformed package or missing canonical', () => {
      const malformed = { url, version: '1' };
      const unnamed = { version: '1' };
      recordProfilePackageProvenance(malformed, 'not-a-versioned-package');
      recordProfilePackageProvenance(unnamed, 'example.owner#1.0.0');
      expect(lookupProfilePackageProvenance(malformed)).toBeNull();
      expect(lookupProfilePackageProvenance(unnamed)).toBeNull();
    });
  });


  describe('detached issued origin copies', () => {
    it('copies the same authentic authority across both detachments without changing FHIR content', () => {
      const original = { url, version: '7.0.0' };
      recordProfilePackageProvenance(original, 'example.owner#3.0.0');
      const first = structuredClone(original), second = structuredClone(first);
      copyProfilePackageProvenance(original, first); copyProfilePackageProvenance(first, second);
      expect(lookupProfilePackageProvenance(second)).toBe(lookupProfilePackageProvenance(original));
      expect(JSON.stringify(second)).toBe(JSON.stringify(original));
      expect(Object.keys(second)).toEqual(Object.keys(original));
    });

    it.each([false, true])('preserves an authentic versionless origin (%s)', versionless => {
      const original = { url, ...(versionless ? {} : { version: '7.0.0' }) };
      recordProfilePackageProvenance(original, 'example.owner#3.0.0');
      const copy = structuredClone(original); copyProfilePackageProvenance(original, copy);
      expect(lookupProfilePackageProvenance(copy)).toBe(lookupProfilePackageProvenance(original));
    });

    it.each([
      ['original', { url: `${url}-foreign` }], ['original', { version: 'foreign' }],
      ['copy', { url: `${url}-foreign` }], ['copy', { version: 'foreign' }],
    ])('rejects a changed %s identity %j', (side, mutation) => {
      const original = { url, version: '7.0.0' };
      recordProfilePackageProvenance(original, 'example.owner#3.0.0');
      const copy = structuredClone(original);
      Object.assign(side === 'original' ? original : copy, mutation);
      copyProfilePackageProvenance(original, copy);
      expect(lookupProfilePackageProvenance(copy)).toBeNull();
    });

    it('does not transfer a forged origin, host identity or serialized origin', () => {
      const original = { url, version: '7.0.0' };
      recordProfilePackageProvenance(original, 'example.owner#3.0.0');
      const symbol = Object.getOwnPropertySymbols(original)[0];
      const forged = { url, version: '7.0.0', [symbol]: { url, version: '7.0.0',
        packageRef: { name: 'example.owner', version: '3.0.0' } } };
      for (const source of [forged, { url, version: '7.0.0' }, JSON.parse(JSON.stringify(original))]) {
        const copy = structuredClone(original); copyProfilePackageProvenance(source, copy);
        expect(lookupProfilePackageProvenance(copy)).toBeNull();
      }
    });

    it.each([null, undefined, 'profile', 7, []])('does not interpret nonprofile values as issued authority: %j', value => {
      const profile = { url, version: '7.0.0' };
      recordProfilePackageProvenance(profile, 'example.owner#3.0.0');
      expect(() => copyProfilePackageProvenance(value, {})).not.toThrow();
      expect(() => copyProfilePackageProvenance(profile, value)).not.toThrow();
    });
  });
});

describe("canonical-pinned-source", () => {
  // ISiK binds IHE-D's format codes. IHE-D's terminology package ships no
  // .index.json, and old de.basisprofil releases carry a stale copy of the same
  // ValueSet under the same url and version.
  const PROFILE = 'https://gematik.de/fhir/isik/StructureDefinition/ISiKDokumentenMetadaten';
  const sourceProfile = { url: PROFILE, version: '5.1.0' };
  const FORMAT_CODES = 'http://ihe-d.de/ValueSets/IHEXDSformatCodeDE';
  const VERSION = '2018-12-14T17:07:12';

  describe('the package a dependency pin chose', () => {
    let store: string;

    beforeEach(async () => {
      clearPackageCanonicalIndex();
      store = await mkdtemp(path.join(tmpdir(), 'pinned-source-'));
      await writePackage('de.gematik.isik', '5.1.0', { 'de.ihe-d.terminology': '3.0.1' }, [
        { file: 'StructureDefinition-ISiKDokumentenMetadaten.json', resource: { resourceType: 'StructureDefinition', url: PROFILE, version: '5.1.0' } },
      ]);
      await writePackage('de.basisprofil.r4', '1.4.0', {}, [
        { file: 'ValueSet-1.2.276.0.76.11.35.json', resource: valueSet('stale') },
      ]);
      await writePackage('de.ihe-d.terminology', '3.0.1', {}, [
        { file: 'IHEXDSformatCodeDE.json', resource: valueSet('current') },
      ], false);
      recordProfilePackageProvenance(sourceProfile, 'de.gematik.isik#5.1.0');
    });

    afterEach(async () => {
      clearCanonicalPinCaches();
      clearPackageCanonicalIndex();
      await rm(store, { recursive: true, force: true });
    });

    it('pins a canonical that a dependency without an index ships', async () => {
      await expect(applyProfilePinToCanonical([store], sourceProfile, FORMAT_CODES, 'R4'))
        .resolves.toBe(`${FORMAT_CODES}|${VERSION}`);
    });

    it('reads that package’s copy of a url and version other packages ship too', async () => {
      const context = await derivePackagePinContext([store], { name: 'de.gematik.isik', version: '5.1.0' });
      const pin = await resolvePinnedCanonicalSource([store], context!, FORMAT_CODES, 'R4');
      await withPinnedCanonicalSource(pin!, async () => {

      const ranked = await rankedDeclarationsForCanonical([store], 'ValueSet', FORMAT_CODES, undefined, VERSION);
      expect(ranked?.[0]?.declaration.packageName).toBe('de.ihe-d.terminology#3.0.1');
      await expect(findResourceInPackages<{ url?: string; version?: string; title?: string }>(
        [store], FORMAT_CODES, ['ValueSet-1.2.276.0.76.11.35.json', 'IHEXDSformatCodeDE.json'], undefined, VERSION,
      )).resolves.toMatchObject({ title: 'current' });
      });
    });

    function valueSet(title: string): Record<string, unknown> {
      return { resourceType: 'ValueSet', url: FORMAT_CODES, version: VERSION, title };
    }

    async function writePackage(
      name: string,
      version: string,
      dependencies: Record<string, string>,
      files: Array<{ file: string; resource: Record<string, unknown> }>,
      indexed = true,
    ): Promise<void> {
      const packageDir = path.join(store, `${name}#${version}`, 'package');
      await mkdir(packageDir, { recursive: true });
      await writeFile(path.join(packageDir, 'package.json'), JSON.stringify({ name, version, fhirVersions: ['4.0.1'], dependencies }));
      for (const { file, resource } of files) await writeFile(path.join(packageDir, file), JSON.stringify(resource));
      if (indexed) {
        await writeFile(path.join(packageDir, '.index.json'), JSON.stringify({
          'index-version': 2,
          files: files.map(({ file, resource }) => ({ filename: file, resourceType: resource.resourceType, url: resource.url, version: resource.version })),
        }));
      }
    }
  });
});

describe("package-artifact-policy", () => {
  describe('package artifact policy', () => {
    it('accepts FHIR package identifiers and rejects path/control syntax', () => {
      expect(isSafePackageId('hl7.fhir.uv.ips')).toBe(true);
      expect(isSafePackageId('UK.Core.r4-v2')).toBe(true);
      expect(isSafePackageId('../outside')).toBe(false);
      expect(isSafePackageId('package/name')).toBe(false);
      expect(isSafePackageId('package#1.0.0')).toBe(false);
      expect(isSafePackageId('package..name')).toBe(false);
    });

    it('recognizes bounded AppleDouble metadata without allowing arbitrary root files', () => {
      expect(isIgnorablePackageArchiveMetadata('._package', 'File', 163)).toBe(true);
      expect(isIgnorablePackageArchiveMetadata('package/._package.json', 'File', 512)).toBe(true);
      expect(isIgnorablePackageArchiveMetadata('__MACOSX/package/._profile.json', 'File', 512)).toBe(true);
      expect(isIgnorablePackageArchiveMetadata('profile.json', 'File', 512)).toBe(false);
      expect(isIgnorablePackageArchiveMetadata('../._package', 'File', 512)).toBe(false);
    });

    it('accepts exact package versions and rejects path/control syntax', () => {
      expect(isSafePackageVersion('1.0.0-xtehr+build.1')).toBe(true);
      expect(isSafePackageVersion('current')).toBe(true);
      expect(isSafePackageVersion('../outside')).toBe(false);
      expect(isSafePackageVersion('1.0.0/path')).toBe(false);
      expect(isSafePackageVersion('1.0.0#other')).toBe(false);
    });

    it('allows only trusted HTTPS package tarball origins', () => {
      expect(isAllowedPackageTarballUrl('https://packages.fhir.org/pkg/1.0.0')).toBe(true);
      expect(isAllowedPackageTarballUrl('https://packages.simplifier.net/pkg/-/pkg-1.0.0.tgz')).toBe(true);
      expect(isAllowedPackageTarballUrl('https://registry.npmjs.org/pkg/-/pkg-1.0.0.tgz')).toBe(true);
      expect(isAllowedPackageTarballUrl('http://packages.fhir.org/pkg/1.0.0')).toBe(false);
      expect(isAllowedPackageTarballUrl('https://packages.fhir.org.evil.test/pkg.tgz')).toBe(false);
      expect(isAllowedPackageTarballUrl('https://127.0.0.1/pkg.tgz')).toBe(false);
      expect(isAllowedPackageTarballUrl('https://user:pass@packages.fhir.org/pkg.tgz')).toBe(false);
    });

    it('restricts archive entries to non-traversing package paths', () => {
      expect(isSafePackageArchivePath('package/package.json')).toBe(true);
      expect(isSafePackageArchivePath('package/StructureDefinition-a.json')).toBe(true);
      expect(isSafePackageArchivePath('../outside')).toBe(false);
      expect(isSafePackageArchivePath('package/../../outside')).toBe(false);
      expect(isSafePackageArchivePath('/package/package.json')).toBe(false);
      expect(isSafePackageArchivePath('other/package.json')).toBe(false);
      expect(isSafePackageArchivePath('package\\..\\outside')).toBe(false);
      expect(isSafePackageArchiveEntry('package/link', 'SymbolicLink', 0)).toBe(false);
      expect(isSafePackageArchiveEntry('package/link', 'symlink', 0)).toBe(false);
      expect(isSafePackageArchiveEntry('package/link', 'link', 0)).toBe(false);
      expect(isSafePackageArchiveEntry('package/large.bin', 'File', 257 * 1024 * 1024)).toBe(false);
    });

    it('bounds caller-configured package sizes', () => {
      expect(resolvePackageSizeLimit()).toBe(500 * 1024 * 1024);
      expect(resolvePackageSizeLimit(1)).toBe(1);
      expect(resolvePackageSizeLimit(0)).toBeNull();
      expect(resolvePackageSizeLimit(Number.POSITIVE_INFINITY)).toBeNull();
      expect(resolvePackageSizeLimit(1024 * 1024 * 1024 + 1)).toBeNull();
    });

    it('uses opaque stable references for package and profile logging', () => {
      const packageMetadata = packageReferenceMetadata('private.enterprise.package', '1.2.3');
      const targetMetadata = packageTargetMetadata('https://tenant.example/StructureDefinition/private');

      expect(packageMetadata.packageRef).toMatch(/^[a-f0-9]{16}$/);
      expect(targetMetadata.targetRef).toMatch(/^[a-f0-9]{16}$/);
      expect(JSON.stringify({ packageMetadata, targetMetadata })).not.toContain('private');
      expect(packageReferenceMetadata('private.enterprise.package', '1.2.3')).toEqual(packageMetadata);
    });

    it('reduces arbitrary errors to bounded operational metadata', () => {
      const filesystemError = Object.assign(new Error('/secret/cache/path'), { code: 'ENOENT' });

      expect(packageErrorMetadata(filesystemError)).toEqual({ kind: 'filesystem', code: 'ENOENT' });
      expect(packageErrorMetadata(new SyntaxError('secret registry body'))).toEqual({ kind: 'syntax' });
      expect(packageErrorMetadata(new Error('https://user:pass@example.test'))).toEqual({ kind: 'unknown' });
    });
  });
});

describe("package-dependency-aliases", () => {
  const alias: PackageDependencyAlias = { source: 'example.source#1.0.0', requested: 'example.Target#1.5.0',
    resolved: 'example.target#1.5.0', reason: 'Published dependency spelling differs from issued manifest' };
  const pins = { 'example.source': '1.0.0', 'example.target': '1.5.0' };
  const ref = (name: string, version: string) => ({ name, version });
  const source: InstalledPackageManifest = { ref: ref('example.source', '1.0.0'), canonical: null,
    fhirVersions: ['4.0.1'], dependencies: [ref('example.Target', '1.5.0')], storeRank: 0 };
  const target: InstalledPackageManifest = { ...source, ref: ref('example.target', '1.5.0'), dependencies: [] };
  const folders: string[] = [];
  afterEach(async () => { clearCanonicalPinCaches();await Promise.all(folders.splice(0).map(p => rm(p, { recursive: true, force: true }))); });

  describe('explicit package dependency aliases', () => {
    it('keeps generic dependency identity exact and retains the original declared metadata', () => {
      const snapshot = structuredClone(source);
      expect(dependencyClosureEntries([source, target], source.ref, pins, () => false)).toContainEqual({
        status: 'unavailable', ref: ref('example.Target', '1.5.0'), cause: 'dependency-missing',
      });
      const entries = dependencyClosureEntries([source, target], source.ref, pins, () => false, new PackageDependencyAliases([alias], pins));
      expect(entries).toEqual([{ status: 'available', manifest: source }, { status: 'available', manifest: target }]);
      expect(source).toEqual(snapshot);
    });
    it('does not apply an alias to a different source release or dependency release', () => {
      const aliases = new PackageDependencyAliases([alias], pins);
      expect(aliases.resolve(ref('example.source', '2.0.0'), source.dependencies[0], pins)).toBeUndefined();
      expect(aliases.resolve(source.ref, ref('example.Target', '1.5.1'), pins)).toBeUndefined();
      expect(aliases.resolve(ref('example.other', '1.0.0'), source.dependencies[0], pins)).toBeUndefined();
    });
    it('deactivates the binding when live package pins no longer match', () => {
      const aliases = new PackageDependencyAliases([alias], pins);
      expect(aliases.resolve(source.ref, source.dependencies[0], { ...pins, 'example.target': '1.5.1' })).toBeUndefined();
      expect(aliases.resolve(source.ref, source.dependencies[0], { ...pins, 'example.source': '2.0.0' })).toBeUndefined();
    });
    it('refuses an ambiguous store that also contains the declared case variant', () => {
      expect(dependencyClosureEntries([source, target, { ...target, ref: source.dependencies[0] }], source.ref, pins,
        () => false, new PackageDependencyAliases([alias], pins))).toContainEqual({
        status: 'unavailable', ref: source.dependencies[0], cause: 'dependency-alias-ambiguous',
      });
    });
    it('retains an unreadable or identity-mismatched selected manifest as unavailable', () => {
      const broken = { ref: target.ref, storeRank: 0, packageDirectory: '/unavailable', unavailableCause: 'manifest-identity-mismatch' as const };
      expect(dependencyClosureEntries([source, broken], source.ref, pins, () => false,
        new PackageDependencyAliases([alias], pins))).toContainEqual({ status: 'unavailable', ref: target.ref, cause: 'manifest-identity-mismatch' });
    });
    it('retains the configured exact version when only another patch is installed', () => {
      const newer = { ...target, ref: ref('example.target', '1.5.1') };
      expect(dependencyClosureEntries([source, newer], source.ref, pins, () => false,
        new PackageDependencyAliases([alias], pins))).toContainEqual({ status: 'unavailable', ref: target.ref, cause: 'dependency-missing' });
    });
    it('detaches caller-owned bindings and rejects duplicate edges', () => {
      const configured = { ...alias };const aliases = new PackageDependencyAliases([configured], pins);
      configured.resolved = 'example.target#9.0.0';
      expect(aliases.resolve(source.ref, source.dependencies[0], pins)).toEqual(target.ref);
      expect(() => new PackageDependencyAliases([alias, alias], pins)).toThrow('Duplicate');
    });
    it.each([
      { ...alias, resolved: 'example.foreign#1.5.0' }, { ...alias, resolved: 'example.target#1.5.1' },
      { ...alias, source: '../example.source#1.0.0' }, { ...alias, requested: 'example.Target#1.5.x' },
      { ...alias, resolved: 'example.Target#1.5.0' }, { ...alias, source: 'example.other#1.0.0' },
    ])('refuses non-case, unpinned, version-changing or unsafe bindings: $resolved', configured => {
      expect(() => new PackageDependencyAliases([configured], pins)).toThrow();
    });
    it('resolves the actual issued definition through loader lookup and URL pinning', async () => {
      const root = await mkdtemp(join(tmpdir(), 'records-dependency-alias-'));folders.push(root);
      for (const manifest of [source, target]) {
        const directory = join(root, `${manifest.ref.name}#${manifest.ref.version}`, 'package');await mkdir(directory, { recursive: true });
        await writeFile(join(directory, 'package.json'), JSON.stringify({ ...manifest.ref, fhirVersions: manifest.fhirVersions,
          dependencies: Object.fromEntries(manifest.dependencies.map(d => [d.name, d.version])) }));
        await writeFile(join(directory, 'patient.json'), JSON.stringify({ resourceType: 'StructureDefinition',
          url: `http://example.org/${manifest.ref.name}`, version: manifest.ref.version, name: 'PatientProfile', type: 'Patient',
          status: 'active', kind: 'resource', abstract: false, fhirVersion: '4.0.1',
          snapshot: { element: [{ path: 'Patient' }] } }));
      }
      const options = { packageVersionPins: pins, autoDownload: false, prewarmProfileSource: false, preloadPackageInventory: false };
      const loader = new StructureDefinitionLoader(root, null, { ...options, profileDependencyAliases: [alias] });
      const issued = await loader.loadProfile('http://example.org/example.source|1.0.0');expect(issued).not.toBeNull();
      const selected = await loader.loadReferencedProfile('http://example.org/example.target', issued);
      expect(selected).toMatchObject({ version: '1.5.0' });
      expect(lookupProfilePackageProvenance(selected!)).toEqual(target.ref);
      expect(await loader.pinProfileReference('http://example.org/example.target', issued)).toBe('http://example.org/example.target|1.5.0');
      const strict = new StructureDefinitionLoader(root, null, options);
      await expect(strict.loadReferencedProfile('http://example.org/example.target', issued)).rejects.toMatchObject({
        receipt: expect.objectContaining({ cause: 'dependency-missing' }),
      });
    });
  });
});

describe("package-directory-replacement", () => {
  describe('replaceInstalledPackageDirectory', () => {
    const cachePath = '/tmp/records-package-replacement';
    const packageId = 'example.fhir';
    const version = '1.0.0';
    const targetPath = path.join(cachePath, `${packageId}#${version}`);
    const replacementPath = path.join(cachePath, `.temp-${packageId}-replacement`);
    const backupPath = path.join(cachePath, `.temp-${packageId}-backup-existing`);

    it('restores the previous package when activating the replacement fails', async () => {
      const operations = createOperations();
      operations.rename
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(Object.assign(new Error('rename failed'), { code: 'EIO' }))
        .mockResolvedValueOnce(undefined);

      await expect(replaceInstalledPackageDirectory({
        cachePath,
        packageId,
        version,
        replacementPath,
        operations,
      })).rejects.toMatchObject({ code: 'EIO' });

      expect(operations.rename.mock.calls).toEqual([
        [targetPath, backupPath],
        [replacementPath, targetPath],
        [backupPath, targetPath],
      ]);
    });

    it('reports a stable error if both replacement and rollback fail', async () => {
      const operations = createOperations();
      operations.rename
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error('rename failed'))
        .mockRejectedValueOnce(new Error('rollback failed'));

      await expect(replaceInstalledPackageDirectory({
        cachePath,
        packageId,
        version,
        replacementPath,
        operations,
      })).rejects.toThrow('Package replacement and rollback failed');
    });

    it('moves directly into place when no previous package exists', async () => {
      const operations = createOperations();
      operations.access.mockRejectedValueOnce(Object.assign(new Error('missing'), { code: 'ENOENT' }));

      await replaceInstalledPackageDirectory({
        cachePath,
        packageId,
        version,
        replacementPath,
        operations,
      });

      expect(operations.mkdtemp).not.toHaveBeenCalled();
      expect(operations.rename).toHaveBeenCalledWith(replacementPath, targetPath);
    });

    function createOperations() {
      return {
        access: vi.fn<PackageDirectoryOperations['access']>().mockResolvedValue(undefined),
        mkdtemp: vi.fn<PackageDirectoryOperations['mkdtemp']>().mockResolvedValue(backupPath),
        rename: vi.fn<PackageDirectoryOperations['rename']>().mockResolvedValue(undefined),
        rm: vi.fn<PackageDirectoryOperations['rm']>().mockResolvedValue(undefined),
      };
    }
  });
});

describe("package-download-request-policy", () => {
  describe('package download request policy', () => {
    it('resolves a valid forced request with a normalized matching cache path', () => {
      expect(resolvePackageDownloadRequest(
        'hl7.fhir.r4.core',
        '4.0.1',
        '/tmp/records-packages',
        {
          cachePath: '/tmp/records-packages/./',
          force: true,
        },
      )).toEqual({
        accepted: true,
        lockKey: 'hl7.fhir.r4.core#4.0.1',
        options: {
          force: true,
          maxPackageSize: DEFAULT_MAX_PACKAGE_BYTES,
        },
      });
    });

    it.each([
      ['../outside', '4.0.1'],
      ['hl7.fhir.r4.core', '../outside'],
      ['hl7.fhir.r4.core/path', '4.0.1'],
    ])('rejects unsafe package references', (packageId, version) => {
      expect(resolvePackageDownloadRequest(
        packageId,
        version,
        '/tmp/records-packages',
        {},
      )).toEqual({
        accepted: false,
        error: 'Invalid package identifier or version',
      });
    });

    it('rejects mismatched cache paths and invalid package-size limits', () => {
      expect(resolvePackageDownloadRequest(
        'hl7.fhir.r4.core',
        '4.0.1',
        '/tmp/records-packages',
        { cachePath: '/tmp/other-packages' },
      )).toEqual({
        accepted: false,
        error: 'Per-call cache path does not match downloader cache path',
      });
      expect(resolvePackageDownloadRequest(
        'hl7.fhir.r4.core',
        '4.0.1',
        '/tmp/records-packages',
        { maxPackageSize: 0 },
      )).toEqual({
        accepted: false,
        error: 'Invalid package size limit',
      });
    });

    it('resolves only registry identities matching the requested safe target', () => {
      expect(resolvePackageInstallationTarget(
        '/tmp/records-packages',
        'hl7.fhir.r4.core',
        'hl7.fhir.r4.core',
        '4.0.1',
      )).toBe('/tmp/records-packages/hl7.fhir.r4.core#4.0.1');

      expect(() => resolvePackageInstallationTarget(
        '/tmp/records-packages',
        'hl7.fhir.r4.core',
        'other.fhir.package',
        '4.0.1',
      )).toThrow('Registry returned an invalid package identity');
      expect(() => resolvePackageInstallationTarget(
        '/tmp/records-packages',
        'hl7.fhir.r4.core',
        'hl7.fhir.r4.core',
        '../outside',
      )).toThrow('Registry returned an invalid package identity');
    });
  });
});

describe("package-downloader", () => {
  describe('PackageDownloader local cache resolution', () => {
    const tempDirs: string[] = [];

    afterEach(async () => {
      await Promise.all(tempDirs.map(dir => rm(dir, { recursive: true, force: true })));
      tempDirs.length = 0;
    });

    async function writeInstalledPackage(cacheRoot: string, packageDirName: string, manifestName: string): Promise<void> {
      const packageDir = path.join(cacheRoot, packageDirName, 'package');
      await mkdir(packageDir, { recursive: true });
      await writeFile(
        path.join(packageDir, 'package.json'),
        JSON.stringify({
          name: manifestName,
          version: packageDirName.split('#')[1],
          fhirVersions: ['4.0.1'],
        }),
      );
    }

    it('uses an already installed exact package before querying registries', async () => {
      const cacheRoot = await mkdtemp(path.join(tmpdir(), 'records-packages-'));
      tempDirs.push(cacheRoot);
      await writeInstalledPackage(cacheRoot, 'hl7.fhir.eu.eps.r4#1.0.0-xtehr', 'hl7.fhir.eu.eps.r4');

      const downloader = new PackageDownloader(cacheRoot, {
        getPackageInfo: async () => {
          throw new Error('registry should not be queried');
        },
      } as any);

      const result = await downloader.downloadAndInstall('hl7.fhir.eu.eps.r4', '1.0.0-xtehr');

      expect(result).toMatchObject({
        success: true,
        packageId: 'hl7.fhir.eu.eps.r4',
        version: '1.0.0-xtehr',
        alreadyInstalled: true,
      });
      expect(result.path).toContain('hl7.fhir.eu.eps.r4#1.0.0-xtehr');
    });

    it('uses an installed FHIR-version-suffixed package for the unsuffixed IG id', async () => {
      const cacheRoot = await mkdtemp(path.join(tmpdir(), 'records-packages-'));
      tempDirs.push(cacheRoot);
      await writeInstalledPackage(cacheRoot, 'hl7.fhir.eu.eps.r4#1.0.0-xtehr', 'hl7.fhir.eu.eps.r4');

      const downloader = new PackageDownloader(cacheRoot, {
        getPackageInfo: async () => {
          throw new Error('registry should not be queried');
        },
      } as any);

      const result = await downloader.downloadAndInstall('hl7.fhir.eu.eps', '1.0.0-xtehr');

      expect(result).toMatchObject({
        success: true,
        packageId: 'hl7.fhir.eu.eps.r4',
        version: '1.0.0-xtehr',
        alreadyInstalled: true,
      });
    });

    it('uses an installed stable FHIR-version-suffixed package for an unversioned IG id', async () => {
      const cacheRoot = await mkdtemp(path.join(tmpdir(), 'records-packages-'));
      tempDirs.push(cacheRoot);
      await writeInstalledPackage(cacheRoot, 'hl7.fhir.uv.vulcan-schedule.r4#1.0.0', 'hl7.fhir.uv.vulcan-schedule.r4');

      const downloader = new PackageDownloader(cacheRoot, {
        getPackageInfo: async () => {
          throw new Error('registry should not be queried');
        },
      } as any);

      const result = await downloader.downloadAndInstall('hl7.fhir.uv.vulcan-schedule');

      expect(result).toMatchObject({
        success: true,
        packageId: 'hl7.fhir.uv.vulcan-schedule.r4',
        version: '1.0.0',
      });
    });

    it('selects the newest stable exact package independently of directory order', async () => {
      const cacheRoot = await mkdtemp(path.join(tmpdir(), 'records-packages-'));
      tempDirs.push(cacheRoot);
      await writeInstalledPackage(cacheRoot, 'example.fhir#1.0.0', 'example.fhir');
      await writeInstalledPackage(cacheRoot, 'example.fhir#3.0.0-ballot', 'example.fhir');
      await writeInstalledPackage(cacheRoot, 'example.fhir#2.0.0', 'example.fhir');

      const downloader = new PackageDownloader(cacheRoot, {
        getPackageInfo: async () => {
          throw new Error('registry should not be queried');
        },
      } as any);

      await expect(downloader.downloadAndInstall('example.fhir')).resolves.toMatchObject({
        success: true,
        packageId: 'example.fhir',
        version: '2.0.0',
      });
    });

    it('prefers the exact package id over an FHIR-version-suffixed fallback', async () => {
      const cacheRoot = await mkdtemp(path.join(tmpdir(), 'records-packages-'));
      tempDirs.push(cacheRoot);
      await writeInstalledPackage(cacheRoot, 'example.fhir.r4#3.0.0', 'example.fhir.r4');
      await writeInstalledPackage(cacheRoot, 'example.fhir#2.0.0', 'example.fhir');

      const downloader = new PackageDownloader(cacheRoot, {
        getPackageInfo: async () => {
          throw new Error('registry should not be queried');
        },
      } as any);

      await expect(downloader.downloadAndInstall('example.fhir')).resolves.toMatchObject({
        success: true,
        packageId: 'example.fhir',
        version: '2.0.0',
      });
    });

    it('does not treat an unrelated package namespace as an FHIR-version alias', async () => {
      const cacheRoot = await mkdtemp(path.join(tmpdir(), 'records-packages-'));
      tempDirs.push(cacheRoot);
      await writeInstalledPackage(cacheRoot, 'example.fhir.unrelated#1.0.0', 'example.fhir.unrelated');
      const getPackageInfo = vi.fn().mockResolvedValue(null);
      const downloader = new PackageDownloader(cacheRoot, { getPackageInfo } as any);

      await expect(downloader.downloadAndInstall('example.fhir')).resolves.toMatchObject({
        success: false,
        packageId: 'example.fhir',
        error: 'Package not found in registry',
      });
      expect(getPackageInfo).toHaveBeenCalledTimes(1);
    });

    it('invalidates the persistent profile index after installing a package', async () => {
      const cacheRoot = await mkdtemp(path.join(tmpdir(), 'records-packages-'));
      tempDirs.push(cacheRoot);
      await writeFile(path.join(cacheRoot, 'sdloader-profile-index.json'), '{}');
      const archive = await createArchive([
        {
          name: 'package/package.json',
          content: JSON.stringify({ name: 'example.fhir', version: '1.0.0' }),
        },
      ]);
      const downloader = new PackageDownloader(cacheRoot, {
        getPackageInfo: async () => ({
          packageId: 'example.fhir',
          version: '1.0.0',
          tarballUrl: 'https://packages.fhir.org/example.fhir/1.0.0',
        }),
        downloadPackageTarball: async () => archive,
      } as any);

      await expect(downloader.downloadAndInstall(
        'example.fhir',
        '1.0.0',
        { force: true },
      )).resolves.toMatchObject({ success: true });
      expect(await readFile(path.join(cacheRoot, 'example.fhir#1.0.0', 'package.tgz'))).toEqual(archive);
      await expect(access(path.join(cacheRoot, 'sdloader-profile-index.json'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    });

    it('invalidates the persistent profile index before removing a package', async () => {
      const cacheRoot = await mkdtemp(path.join(tmpdir(), 'records-packages-'));
      tempDirs.push(cacheRoot);
      await writeInstalledPackage(cacheRoot, 'example.fhir#1.0.0', 'example.fhir');
      await writeFile(path.join(cacheRoot, 'sdloader-profile-index.json'), '{}');
      const downloader = new PackageDownloader(cacheRoot);

      await expect(downloader.removePackage('example.fhir', '1.0.0')).resolves.toBe(true);
      await expect(access(path.join(cacheRoot, 'sdloader-profile-index.json'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    });

    it('does not treat installed pre-release packages as latest for unversioned IG ids', async () => {
      const cacheRoot = await mkdtemp(path.join(tmpdir(), 'records-packages-'));
      tempDirs.push(cacheRoot);
      await writeInstalledPackage(cacheRoot, 'hl7.fhir.uv.vulcan-schedule.r4#1.0.0-ballot', 'hl7.fhir.uv.vulcan-schedule.r4');
      let registryCalls = 0;

      const downloader = new PackageDownloader(cacheRoot, {
        getPackageInfo: async () => {
          registryCalls++;
          return null;
        },
      } as any);

      const result = await downloader.downloadAndInstall('hl7.fhir.uv.vulcan-schedule');

      expect(registryCalls).toBe(1);
      expect(result).toMatchObject({
        success: false,
        packageId: 'hl7.fhir.uv.vulcan-schedule',
        version: 'unknown',
        error: 'Package not found in registry',
      });
    });

    it('shares concurrent downloads of the same package instead of returning in-progress errors', async () => {
      const cacheRoot = await mkdtemp(path.join(tmpdir(), 'records-packages-'));
      tempDirs.push(cacheRoot);
      let registryCalls = 0;

      const downloader = new PackageDownloader(cacheRoot, {
        getPackageInfo: async () => {
          registryCalls++;
          await new Promise(resolve => setTimeout(resolve, 25));
          return null;
        },
      } as any);

      const [first, second] = await Promise.all([
        downloader.downloadAndInstall('kbv.ita.for', '1.1.0'),
        downloader.downloadAndInstall('kbv.ita.for', '1.1.0'),
      ]);

      expect(registryCalls).toBe(1);
      expect(first).toMatchObject({
        success: false,
        packageId: 'kbv.ita.for',
        version: '1.1.0',
        error: 'Package not found in registry',
      });
      expect(second).toEqual(first);
    });

    it('runs a concurrent force request after an in-progress non-force request', async () => {
      const cacheRoot = await mkdtemp(path.join(tmpdir(), 'records-packages-'));
      tempDirs.push(cacheRoot);
      const archive = await createArchive([
        {
          name: 'package/package.json',
          content: JSON.stringify({ name: 'hl7.fhir.test', version: '1.0.0' }),
        },
      ]);
      let releaseFirstMetadata!: () => void;
      const firstMetadataGate = new Promise<void>(resolve => {
        releaseFirstMetadata = resolve;
      });
      let registryCalls = 0;
      let downloadCalls = 0;
      const downloader = new PackageDownloader(cacheRoot, {
        getPackageInfo: async () => {
          registryCalls++;
          if (registryCalls === 1) await firstMetadataGate;
          return {
            packageId: 'hl7.fhir.test',
            version: '1.0.0',
            tarballUrl: 'https://packages.fhir.org/hl7.fhir.test/1.0.0',
          };
        },
        downloadPackageTarball: async () => {
          downloadCalls++;
          return archive;
        },
      } as any);

      const regularDownload = downloader.downloadAndInstall('hl7.fhir.test', '1.0.0');
      await vi.waitFor(() => expect(registryCalls).toBe(1));
      const forcedDownload = downloader.downloadAndInstall(
        'hl7.fhir.test',
        '1.0.0',
        { force: true },
      );
      releaseFirstMetadata();

      await expect(Promise.all([regularDownload, forcedDownload])).resolves.toEqual([
        expect.objectContaining({ success: true }),
        expect.objectContaining({ success: true }),
      ]);
      expect(registryCalls).toBe(2);
      expect(downloadCalls).toBe(2);
    });

    it('serializes latest and explicit requests that resolve to the same package target', async () => {
      const cacheRoot = await mkdtemp(path.join(tmpdir(), 'records-packages-'));
      tempDirs.push(cacheRoot);
      const archive = await createArchive([
        {
          name: 'package/package.json',
          content: JSON.stringify({ name: 'hl7.fhir.test', version: '1.0.0' }),
        },
      ]);
      let releaseDownload!: () => void;
      const downloadGate = new Promise<void>(resolve => {
        releaseDownload = resolve;
      });
      const getPackageInfo = vi.fn(async () => ({
        packageId: 'hl7.fhir.test',
        version: '1.0.0',
        tarballUrl: 'https://packages.fhir.org/hl7.fhir.test/1.0.0',
      }));
      const downloadPackageTarball = vi.fn(async () => {
        await downloadGate;
        return archive;
      });
      const downloader = new PackageDownloader(cacheRoot, {
        getPackageInfo,
        downloadPackageTarball,
      } as any);

      const latest = downloader.downloadAndInstall('hl7.fhir.test');
      await vi.waitFor(() => expect(downloadPackageTarball).toHaveBeenCalledTimes(1));
      const explicit = downloader.downloadAndInstall('hl7.fhir.test', '1.0.0');
      await vi.waitFor(() => expect(getPackageInfo).toHaveBeenCalledTimes(2));
      releaseDownload();

      await expect(Promise.all([latest, explicit])).resolves.toEqual([
        expect.objectContaining({ success: true, version: '1.0.0' }),
        expect.objectContaining({ success: true, version: '1.0.0' }),
      ]);
      expect(downloadPackageTarball).toHaveBeenCalledTimes(1);
    });

    it('runs removal after an in-progress installation of the same target', async () => {
      const cacheRoot = await mkdtemp(path.join(tmpdir(), 'records-packages-'));
      tempDirs.push(cacheRoot);
      const packageDir = path.join(cacheRoot, 'hl7.fhir.test#1.0.0');
      const archive = await createArchive([
        {
          name: 'package/package.json',
          content: JSON.stringify({ name: 'hl7.fhir.test', version: '1.0.0' }),
        },
      ]);
      let releaseDownload!: () => void;
      const downloadGate = new Promise<void>(resolve => {
        releaseDownload = resolve;
      });
      const downloadPackageTarball = vi.fn(async () => {
        await downloadGate;
        return archive;
      });
      const downloader = new PackageDownloader(cacheRoot, {
        getPackageInfo: async () => ({
          packageId: 'hl7.fhir.test',
          version: '1.0.0',
          tarballUrl: 'https://packages.fhir.org/hl7.fhir.test/1.0.0',
        }),
        downloadPackageTarball,
      } as any);

      const installation = downloader.downloadAndInstall('hl7.fhir.test', '1.0.0');
      await vi.waitFor(() => expect(downloadPackageTarball).toHaveBeenCalledTimes(1));
      const removal = downloader.removePackage('hl7.fhir.test', '1.0.0');
      releaseDownload();

      await expect(installation).resolves.toMatchObject({ success: true });
      await expect(removal).resolves.toBe(true);
      await expect(access(packageDir)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('rejects a per-call cache path that differs from the configured store', async () => {
      const cacheRoot = await mkdtemp(path.join(tmpdir(), 'records-packages-'));
      tempDirs.push(cacheRoot);
      const getPackageInfo = vi.fn();
      const downloader = new PackageDownloader(cacheRoot, { getPackageInfo } as any);

      await expect(downloader.downloadAndInstall('hl7.fhir.test', '1.0.0', {
        cachePath: path.join(cacheRoot, 'other'),
      })).resolves.toMatchObject({
        success: false,
        error: 'Per-call cache path does not match downloader cache path',
      });
      expect(getPackageInfo).not.toHaveBeenCalled();
    });

    it('rejects registry metadata for another package identity', async () => {
      const cacheRoot = await mkdtemp(path.join(tmpdir(), 'records-packages-'));
      tempDirs.push(cacheRoot);
      const downloadPackageTarball = vi.fn();
      const downloader = new PackageDownloader(cacheRoot, {
        getPackageInfo: async () => ({
          packageId: 'other.fhir',
          version: '1.0.0',
          tarballUrl: 'https://packages.fhir.org/other.fhir/1.0.0',
        }),
        downloadPackageTarball,
      } as any);

      await expect(downloader.downloadAndInstall(
        'hl7.fhir.test',
        '1.0.0',
      )).resolves.toMatchObject({
        success: false,
        error: 'Package installation failed',
      });
      expect(downloadPackageTarball).not.toHaveBeenCalled();
    });

    it.each([
      ['../outside', '1.0.0'],
      ['hl7.fhir.test', '../outside'],
      ['hl7.fhir.test/path', '1.0.0'],
    ])('rejects unsafe package references before registry access', async (packageId, version) => {
      const cacheRoot = await mkdtemp(path.join(tmpdir(), 'records-packages-'));
      tempDirs.push(cacheRoot);
      const getPackageInfo = vi.fn();
      const downloader = new PackageDownloader(cacheRoot, { getPackageInfo } as any);

      await expect(downloader.downloadAndInstall(packageId, version)).resolves.toMatchObject({
        success: false,
        error: 'Invalid package identifier or version',
      });
      expect(getPackageInfo).not.toHaveBeenCalled();
    });

    it('rejects registry versions that cannot be contained in the package cache', async () => {
      const cacheRoot = await mkdtemp(path.join(tmpdir(), 'records-packages-'));
      tempDirs.push(cacheRoot);
      const downloadPackageTarball = vi.fn();
      const downloader = new PackageDownloader(cacheRoot, {
        getPackageInfo: async () => ({
          packageId: 'hl7.fhir.test',
          version: '../outside',
          tarballUrl: 'https://packages.fhir.org/test',
        }),
        downloadPackageTarball,
      } as any);

      const result = await downloader.downloadAndInstall('hl7.fhir.test', '1.0.0');
      expect(result.success).toBe(false);
      expect(downloadPackageTarball).not.toHaveBeenCalled();
    });

    it.each([
      {
        label: 'malformed',
        manifest: '{broken json',
      },
      {
        label: 'mismatched',
        manifest: JSON.stringify({ name: 'other.package', version: '1.0.0' }),
      },
    ])('repairs a $label installed-package manifest from the registry', async ({ manifest }) => {
      const cacheRoot = await mkdtemp(path.join(tmpdir(), 'records-packages-'));
      tempDirs.push(cacheRoot);
      const packageDir = path.join(cacheRoot, 'hl7.fhir.test#1.0.0', 'package');
      await mkdir(packageDir, { recursive: true });
      await writeFile(path.join(packageDir, 'package.json'), manifest);
      const archive = await createArchive([
        {
          name: 'package/package.json',
          content: JSON.stringify({ name: 'hl7.fhir.test', version: '1.0.0' }),
        },
      ]);
      let registryCalls = 0;
      const downloader = new PackageDownloader(cacheRoot, {
        getPackageInfo: async () => {
          registryCalls++;
          return {
            packageId: 'hl7.fhir.test',
            version: '1.0.0',
            tarballUrl: 'https://packages.fhir.org/hl7.fhir.test/1.0.0',
          };
        },
        downloadPackageTarball: async () => archive,
      } as any);

      const result = await downloader.downloadAndInstall('hl7.fhir.test', '1.0.0');

      expect(result.success).toBe(true);
      expect(registryCalls).toBe(1);
      await expect(readFile(path.join(packageDir, 'package.json'), 'utf8'))
        .resolves.toContain('"name":"hl7.fhir.test"');
    });

    it('rejects archives whose manifest identity differs from the registry request', async () => {
      const cacheRoot = await mkdtemp(path.join(tmpdir(), 'records-packages-'));
      tempDirs.push(cacheRoot);
      const archive = await createArchive([
        {
          name: 'package/package.json',
          content: JSON.stringify({ name: 'other.package', version: '1.0.0' }),
        },
      ]);
      const downloader = packageDownloaderForArchive(cacheRoot, archive);

      const result = await downloader.downloadAndInstall('hl7.fhir.test', '1.0.0');
      expect(result.success).toBe(false);
      await expect(access(path.join(cacheRoot, 'hl7.fhir.test#1.0.0'))).rejects.toThrow();
    });

    it('ignores bounded macOS AppleDouble metadata in otherwise valid registry packages', async () => {
      const cacheRoot = await mkdtemp(path.join(tmpdir(), 'records-packages-'));
      tempDirs.push(cacheRoot);
      const archive = await createArchive([
        { name: '._package', content: 'appledouble metadata' },
        { name: 'package/._package.json', content: 'appledouble metadata' },
        {
          name: 'package/package.json',
          content: JSON.stringify({ name: 'hl7.fhir.test', version: '1.0.0' }),
        },
      ]);
      const downloader = packageDownloaderForArchive(cacheRoot, archive);

      await expect(downloader.downloadAndInstall('hl7.fhir.test', '1.0.0'))
        .resolves.toMatchObject({ success: true, alreadyInstalled: false });
    });

    it('rejects archive traversal entries and leaves the parent directory untouched', async () => {
      const cacheRoot = await mkdtemp(path.join(tmpdir(), 'records-packages-'));
      tempDirs.push(cacheRoot);
      const escapeName = `records-package-escape-${Date.now()}.txt`;
      const escapePath = path.join(path.dirname(cacheRoot), escapeName);
      const archive = await createArchive([
        { name: `../${escapeName}`, content: 'escape' },
        {
          name: 'package/package.json',
          content: JSON.stringify({ name: 'hl7.fhir.test', version: '1.0.0' }),
        },
      ]);
      const downloader = packageDownloaderForArchive(cacheRoot, archive);

      const result = await downloader.downloadAndInstall('hl7.fhir.test', '1.0.0');
      expect(result.success).toBe(false);
      await expect(access(escapePath)).rejects.toThrow();
    });
  });

  function packageDownloaderForArchive(cacheRoot: string, archive: Buffer): PackageDownloader {
    return new PackageDownloader(cacheRoot, {
      getPackageInfo: async () => ({
        packageId: 'hl7.fhir.test',
        version: '1.0.0',
        tarballUrl: 'https://packages.fhir.org/hl7.fhir.test/1.0.0',
      }),
      downloadPackageTarball: async () => archive,
    } as any);
  }

  async function createArchive(entries: Array<{ name: string; content: string }>): Promise<Buffer> {
    interface TarPackStream extends NodeJS.ReadableStream {
      entry(header: { name: string }, content: string): void;
      finalize(): void;
    }
    const pack = (tarStream as unknown as { pack(): TarPackStream }).pack();
    const chunks: Buffer[] = [];
    const complete = new Promise<Buffer>((resolve, reject) => {
      pack.on('data', (chunk: Buffer) => chunks.push(chunk));
      pack.on('end', () => resolve(gzipSync(Buffer.concat(chunks))));
      pack.on('error', reject);
    });
    for (const entry of entries) pack.entry({ name: entry.name }, entry.content);
    pack.finalize();
    return complete;
  }
});

describe("package-manifest-cache", () => {
  describe('PackageManifestCache', () => {
    it('normalizes invalid bounds instead of creating an unbounded cache', () => {
      const cache = new PackageManifestCache(Number.NaN, Number.POSITIVE_INFINITY);

      for (let index = 0; index < 140; index++) {
        cache.set(`package-${index}`, manifest(`package-${index}`));
      }

      expect(cache.getStats()).toMatchObject({
        size: 128,
        maxSize: 128,
        evictions: 12,
      });
    });

    it('isolates cached manifests from mutations by callers', () => {
      const cache = new PackageManifestCache(2);
      const original = manifest('example.fhir');
      cache.set('example.fhir', original);
      original.versions['1.0.0'].dist.tarball = 'https://attacker.invalid/changed';

      const firstRead = cache.get('example.fhir')!;
      expect(firstRead.versions['1.0.0'].dist.tarball).toBe('https://packages.fhir.org/example.fhir/1.0.0');
      firstRead.versions['1.0.0'].dist.tarball = 'https://attacker.invalid/changed-again';

      expect(cache.get('example.fhir')!.versions['1.0.0'].dist.tarball)
        .toBe('https://packages.fhir.org/example.fhir/1.0.0');
    });
  });

  function manifest(packageId: string): PackageManifest {
    return {
      name: packageId,
      'dist-tags': { latest: '1.0.0' },
      versions: {
        '1.0.0': {
          name: packageId,
          version: '1.0.0',
          dist: { tarball: `https://packages.fhir.org/${packageId}/1.0.0` },
        },
      },
    };
  }
});

describe("package-manifest-version", () => {
  describe('resolvePackageManifestVersion', () => {
    it('chooses the highest stable valid version when the latest tag is unusable', () => {
      const packageManifest = manifest({
        '1.0.0': version('1.0.0'),
        '3.0.0-ballot': version('3.0.0-ballot'),
        '2.0.0': version('2.0.0'),
        '../unsafe': version('../unsafe'),
      }, '../unsafe');

      expect(resolvePackageManifestVersion(packageManifest)).toBe('2.0.0');
    });

    it('rejects missing requested versions instead of returning a phantom version', () => {
      expect(resolvePackageManifestVersion(
        manifest({ '1.0.0': version('1.0.0') }, '1.0.0'),
        '2.0.0',
      )).toBeNull();
    });

    it('ignores version entries whose identity does not match the manifest', () => {
      const mismatched = version('2.0.0');
      mismatched.name = 'other.fhir';

      expect(resolvePackageManifestVersion(
        manifest({ '2.0.0': mismatched, '1.0.0': version('1.0.0') }),
      )).toBe('1.0.0');
    });
  });

  function manifest(
    versions: Record<string, PackageVersion>,
    latest?: string,
  ): PackageManifest {
    return {
      name: 'example.fhir',
      'dist-tags': { latest },
      versions,
    };
  }

  function version(value: string): PackageVersion {
    return {
      name: 'example.fhir',
      version: value,
      dist: { tarball: `https://packages.fhir.org/example.fhir/${value}` },
    };
  }
});

describe("package-profile-detector", () => {
  afterEach(() => {
    setProfileSource({});
  });

  describe('detectPackageForProfile generic discovery', () => {
    it('uses the configured mapper for profiles outside the known pattern catalog', async () => {
      const findPackageForProfile = vi.fn(async () => ({
        packageId: 'example.fhir.dynamic',
        confidenceScore: 0.94,
      }));
      setProfileSource({ findPackageForProfile });

      await expect(detectPackageForProfile(
        'https://profiles.example.test/fhir/StructureDefinition/DynamicPatient',
      )).resolves.toBe('example.fhir.dynamic');
      expect(findPackageForProfile).toHaveBeenCalledWith(
        'https://profiles.example.test/fhir/StructureDefinition/DynamicPatient',
      );
    });

    it('does not pass known matches through the generic mapper', async () => {
      const findPackageForProfile = vi.fn();
      setProfileSource({ findPackageForProfile });

      await expect(detectPackageForProfile(
        'https://fhir.de/StructureDefinition/Patient',
      )).resolves.toBe('de.basisprofil.r4');
      expect(findPackageForProfile).not.toHaveBeenCalled();
    });

    it('rejects unsafe package ids returned by the configured mapper', async () => {
      setProfileSource({
        findPackageForProfile: async () => ({ packageId: 'example.fhir.safe\nforged' }),
      });

      await expect(detectPackageForProfile(
        'https://profiles.example.test/fhir/StructureDefinition/Unknown',
      )).resolves.toBeNull();
    });

    it('does not pass malformed canonicals or credential-bearing URLs to the mapper', async () => {
      const findPackageForProfile = vi.fn();
      setProfileSource({ findPackageForProfile });

      await expect(detectPackageForProfile('not a canonical')).resolves.toBeNull();
      await expect(detectPackageForProfile(
        'https://user:secret@profiles.example.test/StructureDefinition/Patient',
      )).resolves.toBeNull();
      expect(findPackageForProfile).not.toHaveBeenCalled();
    });

    it('uses generic discovery for unknown MII modules instead of guessing Person', async () => {
      const findPackageForProfile = vi.fn(async () => ({
        packageId: 'de.medizininformatikinitiative.kerndatensatz.future',
      }));
      setProfileSource({ findPackageForProfile });
      const canonical = 'https://www.medizininformatik-initiative.de/fhir/ext/modul-future/StructureDefinition/Future';

      await expect(detectPackageForProfile(canonical))
        .resolves.toBe('de.medizininformatikinitiative.kerndatensatz.future');
      expect(findPackageForProfile).toHaveBeenCalledWith(canonical);
    });
  });
});

describe("package-profile-patterns", () => {
  describe('detectKnownPackageForProfile', () => {
    it('matches known packages from canonical host and path boundaries', () => {
      expect(detectKnownPackageForProfile(
        'HTTPS://FHIR.KBV.DE/StructureDefinition/KBV_PR_EAU_Bundle|1.1.0',
      )).toEqual({
        packageId: 'kbv.ita.eau',
        pattern: 'KBV eAU',
      });
      expect(detectKnownPackageForProfile(
        'http://hl7.org/fhir/uv/ips/StructureDefinition/Bundle-uv-ips',
      )).toEqual({
        packageId: 'hl7.fhir.uv.ips',
        pattern: 'generic HL7 UV',
      });
    });

    it('does not trust known-looking text on an unrelated host', () => {
      expect(detectKnownPackageForProfile(
        'https://attacker.example/fhir.de/StructureDefinition/Patient',
      )).toBeNull();
      expect(detectKnownPackageForProfile(
        'https://attacker.example/hl7.org/fhir/us/core/StructureDefinition/Patient',
      )).toBeNull();
      expect(detectKnownPackageForProfile(
        'https://medizininformatik-initiative.de.attacker.example/fhir/core/Patient',
      )).toBeNull();
    });

    it('maps MII module and 2026 canonicals without falling back to a bundle', () => {
      expect(detectKnownPackageForProfile(
        'https://www.medizininformatik-initiative.de/fhir/core/modul-labor/StructureDefinition/Laborbefund',
      )?.packageId).toBe('de.medizininformatikinitiative.kerndatensatz.laborbefund');
      expect(detectKnownPackageForProfile(
        'https://www.medizininformatik-initiative.de/fhir/core/modul-person/StructureDefinition/Patient|2026.0.0',
      )?.packageId).toBe('de.medizininformatikinitiative.kerndatensatz.base');
      expect(detectKnownPackageForProfile(
        'https://www.medizininformatik-initiative.de/fhir/ext/modul-onko/StructureDefinition/mii-pr-onko-diagnose-primaertumor|2026.0.3',
      )?.packageId).toBe('de.medizininformatikinitiative.kerndatensatz.onkologie');
      expect(detectKnownPackageForProfile(
        'https://www.medizininformatik-initiative.de/fhir/ext/modul-pro/StructureDefinition/mii-pr-pro-questionnaire|2026.3.0',
      )?.packageId).toBe('de.medizininformatikinitiative.kerndatensatz.pros');
      expect(detectKnownPackageForProfile(
        'https://www.medizininformatik-initiative.de/fhir/core/modul-fall/StructureDefinition/Fall|2025.0.1',
      )?.packageId).toBe('de.medizininformatikinitiative.kerndatensatz.fall');
    });

    it('maps ISiP canonicals to the package that is actually published', () => {
      expect(detectKnownPackageForProfile(
        'https://gematik.de/fhir/isip/v1/Basismodul/StructureDefinition/ISiPPflegeempfaenger',
      )?.packageId).toBe('de.gematik.isip');
    });

    it('maps DACH (DE, CH, AT) canonicals accurately with specific-before-generic precedence', () => {
      // DE: KBV eRezept before KBV Basis
      expect(detectKnownPackageForProfile(
        'https://fhir.kbv.de/StructureDefinition/KBV_PR_ERP_Prescription|1.4.3',
      )?.packageId).toBe('kbv.ita.erp');
      expect(detectKnownPackageForProfile(
        'https://fhir.kbv.de/StructureDefinition/KBV_EX_ERP_BVG',
      )?.packageId).toBe('kbv.ita.erp');
      expect(detectKnownPackageForProfile(
        'https://fhir.kbv.de/StructureDefinition/KBV_PR_Base_Patient',
      )?.packageId).toBe('kbv.basis');

      // DE: ig.fhir.de Medication IG before generic fhir.de Basisprofile
      expect(detectKnownPackageForProfile(
        'http://ig.fhir.de/igs/medication/StructureDefinition/DosageDgMP|1.0.7',
      )?.packageId).toBe('de.fhir.medication');
      expect(detectKnownPackageForProfile(
        'http://fhir.de/StructureDefinition/IdentifierKvid10',
      )?.packageId).toBe('de.basisprofil.r4');

      // DE: Unified ISiK 5+ vs legacy ISiK Stufe 1-4 modules
      expect(detectKnownPackageForProfile(
        'https://gematik.de/fhir/isik/StructureDefinition/ISiKPatient',
      )?.packageId).toBe('de.gematik.isik');
      expect(detectKnownPackageForProfile(
        'https://gematik.de/fhir/isik/StructureDefinition/ISiKPatient|5.1.2',
      )?.packageId).toBe('de.gematik.isik');
      expect(detectKnownPackageForProfile(
        'https://gematik.de/fhir/isik/StructureDefinition/ISiKPatient|4.0.3',
      )?.packageId).toBe('de.gematik.isik-basismodul');
      expect(detectKnownPackageForProfile(
        'https://gematik.de/fhir/isik/v2/Basismodul/StructureDefinition/ISiKPatient',
      )?.packageId).toBe('de.gematik.isik-basismodul');
      expect(detectKnownPackageForProfile(
        'https://gematik.de/fhir/isik/v3/Vitalparameter/StructureDefinition/ISiKKoerpergewicht',
      )?.packageId).toBe('de.gematik.isik-vitalparameter');

      // DE: gematik eRezept, ePA, TI, Directory, VSDM2, ABDA, GKV-SV, MII 2026+ extensions
      expect(detectKnownPackageForProfile(
        'https://gematik.de/fhir/erp/StructureDefinition/GEM_ERP_PR_Bundle|1.6.4',
      )?.packageId).toBe('de.gematik.erezept-workflow.r4');
      expect(detectKnownPackageForProfile(
        'https://gematik.de/fhir/erpchrg/StructureDefinition/GEM_ERPCHRG_PR_ChargeItem',
      )?.packageId).toBe('de.gematik.erezept-patientenrechnung.r4');
      expect(detectKnownPackageForProfile(
        'https://gematik.de/fhir/erp-eu/StructureDefinition/GEM_ERPEU_PR_Consent',
      )?.packageId).toBe('de.gematik.erezept-eu.r4');
      expect(detectKnownPackageForProfile(
        'https://gematik.de/fhir/epa-medication/StructureDefinition/emp-medication-request',
      )?.packageId).toBe('de.gematik.epa.medication');
      expect(detectKnownPackageForProfile(
        'https://gematik.de/fhir/epa/StructureDefinition/epa-patient',
      )?.packageId).toBe('de.gematik.epa');
      expect(detectKnownPackageForProfile(
        'https://gematik.de/fhir/ti/StructureDefinition/ti-organization',
      )?.packageId).toBe('de.gematik.ti');
      expect(detectKnownPackageForProfile(
        'https://gematik.de/fhir/directory/StructureDefinition/HealthcareServiceDirectory',
      )?.packageId).toBe('de.gematik.fhir.directory');
      expect(detectKnownPackageForProfile(
        'https://gematik.de/fhir/vsdm2/StructureDefinition/VSDMBundle',
      )?.packageId).toBe('de.gematik.vsdm2');
      expect(detectKnownPackageForProfile(
        'http://fhir.abda.de/eRezeptAbgabedaten/StructureDefinition/DAV-PKV-PR-ERP-AbgabedatenBundle',
      )?.packageId).toBe('de.abda.erezeptabgabedatenpkv');
      expect(detectKnownPackageForProfile(
        'http://fhir.abda.de/eRezeptAbgabedaten/StructureDefinition/DAV-PR-ERP-AbgabedatenBundle',
      )?.packageId).toBe('de.abda.erezeptabgabedaten');
      expect(detectKnownPackageForProfile(
        'https://fhir.gkvsv.de/StructureDefinition/GKVSV_EX_ERP_Import',
      )?.packageId).toBe('de.gkvsv.erezeptabrechnungsdaten');
      expect(detectKnownPackageForProfile(
        'https://www.medizininformatik-initiative.de/fhir/ext/modul-kardio/StructureDefinition/mii-pr-kardio-device',
      )?.packageId).toBe('de.medizininformatikinitiative.kerndatensatz.kardiologie');

      // CH: HL7 Switzerland / eHealth Suisse IGs
      expect(detectKnownPackageForProfile(
        'http://fhir.ch/ig/ch-core/StructureDefinition/ch-core-patient',
      )).toEqual({ packageId: 'ch.fhir.ig.ch-core', pattern: 'Swiss FHIR IG' });
      expect(detectKnownPackageForProfile(
        'http://fhir.ch/ig/ch-emed/StructureDefinition/ch-emed-medicationstatement',
      )?.packageId).toBe('ch.fhir.ig.ch-emed');
      expect(detectKnownPackageForProfile(
        'http://fhir.ch/ig/ch-epr-fhir/StructureDefinition/ch-epr-fhir-bundle',
      )?.packageId).toBe('ch.fhir.ig.ch-epr-fhir');
      expect(detectKnownPackageForProfile(
        'http://fhir.ch/ig/ch-term/ValueSet/DocumentEntry.typeCode',
      )?.packageId).toBe('ch.fhir.ig.ch-term');
      expect(detectKnownPackageForProfile(
        'http://fhir.ch/ig/ch-ips/StructureDefinition/ch-ips-composition',
      )?.packageId).toBe('ch.fhir.ig.ch-ips');
      expect(detectKnownPackageForProfile(
        'http://fhir.ch/ig/ch-vacd/StructureDefinition/ch-vacd-immunization',
      )?.packageId).toBe('ch.fhir.ig.ch-vacd');
      expect(detectKnownPackageForProfile(
        'http://fhir.ch/ig/forged%0Apkg/StructureDefinition/bad',
      )).toBeNull();

      // AT: HL7 Austria Core & ELGA IGs
      expect(detectKnownPackageForProfile(
        'http://hl7.at/fhir/HL7ATCoreProfiles/4.0.1/StructureDefinition/at-core-patient',
      )?.packageId).toBe('hl7.at.fhir.core.r4');
      expect(detectKnownPackageForProfile(
        'https://fhir.hl7.at/core/r4/StructureDefinition/at-core-patient',
      )?.packageId).toBe('hl7.at.fhir.core.r4');
      expect(detectKnownPackageForProfile(
        'https://fhir.hl7.at/core/r5/StructureDefinition/at-core-patient',
      )?.packageId).toBe('hl7.at.fhir.core.r5');
      expect(detectKnownPackageForProfile(
        'https://fhir.hl7.at/elga/aps/r4/StructureDefinition/at-aps-device',
      )).toEqual({ packageId: 'hl7.at.fhir.elga.aps.r4', pattern: 'Austrian ELGA IG' });
      expect(detectKnownPackageForProfile(
        'https://fhir.hl7.at/elga/emed/r4/StructureDefinition/at-elga-emed-organization',
      )?.packageId).toBe('hl7.at.fhir.elga.emed.r4');
    });

    it('maps ConsentManagement before the generic fhir.de basis profile', () => {
      expect(detectKnownPackageForProfile(
        'http://fhir.de/ConsentManagement/StructureDefinition/Patient',
      )).toEqual({
        packageId: 'de.einwilligungsmanagement',
        pattern: 'German Consent Management',
      });
    });

    it('does not guess the Person package for unknown MII extension modules', () => {
      expect(detectKnownPackageForProfile(
        'https://www.medizininformatik-initiative.de/fhir/ext/modul-unknown/StructureDefinition/Unknown',
      )).toBeNull();
    });

    it('ignores malformed and non-http profile references', () => {
      expect(detectKnownPackageForProfile('not a canonical')).toBeNull();
      expect(detectKnownPackageForProfile('file:///fhir.de/StructureDefinition/Patient')).toBeNull();
      expect(detectKnownPackageForProfile(
        'https://user:secret@fhir.de/StructureDefinition/Patient',
      )).toBeNull();
      expect(detectKnownPackageForProfile(
        'https://fhir.de:8443/StructureDefinition/Patient',
      )).toBeNull();
      expect(detectKnownPackageForProfile(
        'https://fhir.de/StructureDefinition/Patient|1.0.0|forged',
      )).toBeNull();
    });
  });
});

describe("package-registry-client", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('PackageRegistryClient package detection', () => {
    it('maps Da Vinci PDEX Plan-Net canonicals to the Plan-Net package id', async () => {
      const client = new PackageRegistryClient();

      await expect(
        client.detectPackageForProfile('http://hl7.org/fhir/us/davinci-pdex-plan-net/StructureDefinition/plannet-PractitionerRole'),
      ).resolves.toBe('hl7.fhir.us.davinci-pdex-plan-net');
    });

    it('maps Da Vinci PDEX canonicals to the PDEX package id', async () => {
      const client = new PackageRegistryClient();

      await expect(
        client.detectPackageForProfile('http://hl7.org/fhir/us/davinci-pdex/StructureDefinition/pdex-device'),
      ).resolves.toBe('hl7.fhir.us.davinci-pdex');
    });

    it('maps Da Vinci CRD canonicals to the CRD package id', async () => {
      const client = new PackageRegistryClient();

      await expect(
        client.detectPackageForProfile('http://hl7.org/fhir/us/davinci-crd/R4/StructureDefinition/profile-devicerequest-r4'),
      ).resolves.toBe('hl7.fhir.us.davinci-crd');
    });

    it('maps HL7 SDC canonicals to the SDC package id', async () => {
      const client = new PackageRegistryClient();

      await expect(
        client.detectPackageForProfile('http://hl7.org/fhir/uv/sdc/StructureDefinition/sdc-questionnaireresponse'),
      ).resolves.toBe('hl7.fhir.uv.sdc');
    });

    it('maps generic HL7 UV canonicals to their IG package id', async () => {
      const client = new PackageRegistryClient();

      await expect(
        client.detectPackageForProfile('http://hl7.org/fhir/uv/vulcan-schedule/StructureDefinition/SOA-PlanDefinition'),
      ).resolves.toBe('hl7.fhir.uv.vulcan-schedule');

      await expect(
        client.detectPackageForProfile('http://hl7.org/fhir/uv/ips/StructureDefinition/Bundle-uv-ips'),
      ).resolves.toBe('hl7.fhir.uv.ips');
    });

    it('rejects an unsafe package id derived from an untrusted profile URL', async () => {
      const client = new PackageRegistryClient();

      await expect(
        client.detectPackageForProfile('http://hl7.org/fhir/uv/private%0Aforged/StructureDefinition/example'),
      ).resolves.toBeNull();
    });

    it('resolves short canonical package versions to published SemVer package versions', async () => {
      const fetchMock = vi.fn(async () => new Response(JSON.stringify({
        name: 'hl7.fhir.uv.sdc',
        'dist-tags': { latest: '4.0.0' },
        versions: {
          '2.7.0': {
            name: 'hl7.fhir.uv.sdc',
            version: '2.7.0',
            fhirVersion: '4.0.1',
            dist: { tarball: 'https://example.test/hl7.fhir.uv.sdc-2.7.0.tgz' },
          },
        },
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }));
      vi.stubGlobal('fetch', fetchMock);
      const client = new PackageRegistryClient();

      await expect(
        client.getPackageInfo('hl7.fhir.uv.sdc', '2.7'),
      ).resolves.toMatchObject({
        packageId: 'hl7.fhir.uv.sdc',
        version: '2.7.0',
        tarballUrl: 'https://example.test/hl7.fhir.uv.sdc-2.7.0.tgz',
      });
    });

    it('maps Nictiz NL R4 canonicals to the nl-core package id', async () => {
      const client = new PackageRegistryClient();

      await expect(
        client.detectPackageForProfile('http://nictiz.nl/fhir/StructureDefinition/zib-BodyTemperature'),
      ).resolves.toBe('nictiz.fhir.nl.r4.nl-core');
    });

    it('maps KBV EAU canonicals to the EAU package before the KBV basis fallback', async () => {
      const client = new PackageRegistryClient();

      await expect(
        client.detectPackageForProfile('https://fhir.kbv.de/StructureDefinition/KBV_PR_EAU_Bundle|1.1.0'),
      ).resolves.toBe('kbv.ita.eau');

      await expect(
        client.detectPackageForProfile('https://fhir.kbv.de/StructureDefinition/KBV_EX_EAU_7_weeks'),
      ).resolves.toBe('kbv.ita.eau');
    });

    it('maps KBV FOR canonicals to the FOR package before the KBV basis fallback', async () => {
      const client = new PackageRegistryClient();

      await expect(
        client.detectPackageForProfile('https://fhir.kbv.de/StructureDefinition/KBV_PR_FOR_Practitioner|1.1.0'),
      ).resolves.toBe('kbv.ita.for');
    });

    it('maps Australian eRequesting canonicals before the AU base fallback', async () => {
      const client = new PackageRegistryClient();

      await expect(
        client.detectPackageForProfile('http://hl7.org.au/fhir/ereq/StructureDefinition/au-erequesting-displaysequence'),
      ).resolves.toBe('hl7.fhir.au.ereq');
    });

    it('maps HL7 Europe EPS canonicals to the published ballot package id', async () => {
      const client = new PackageRegistryClient();

      await expect(
        client.detectPackageForProfile('http://hl7.eu/fhir/eps/StructureDefinition/bundle-eu-eps'),
      ).resolves.toBe('hl7.fhir.eu.eps');
    });

    it('maps HL7 Europe base canonicals to the EU base package id', async () => {
      const client = new PackageRegistryClient();

      await expect(
        client.detectPackageForProfile('http://hl7.eu/fhir/base/StructureDefinition/flag-patient-eu-core'),
      ).resolves.toBe('hl7.fhir.eu.base');
    });
  });

  describe('PackageRegistryClient manifest cache', () => {
    it('shares concurrent requests for the same package manifest', async () => {
      let releaseRequest!: () => void;
      const gate = new Promise<void>(resolve => {
        releaseRequest = resolve;
      });
      const fetchMock = vi.fn(async () => {
        await gate;
        return new Response(JSON.stringify({
          name: 'example.fhir',
          'dist-tags': { latest: '1.0.0' },
          versions: {
            '1.0.0': {
              name: 'example.fhir',
              version: '1.0.0',
              dist: { tarball: 'https://packages.fhir.org/example.fhir/1.0.0' },
            },
          },
        }), { status: 200 });
      });
      vi.stubGlobal('fetch', fetchMock);
      const client = new PackageRegistryClient();

      const first = client.fetchPackageManifest('example.fhir');
      const second = client.fetchPackageManifest('example.fhir');
      releaseRequest();

      await expect(Promise.all([first, second])).resolves.toEqual([
        expect.objectContaining({ name: 'example.fhir' }),
        expect.objectContaining({ name: 'example.fhir' }),
      ]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('bounds manifest cache size and refreshes recently used entries', async () => {
      const fetchMock = vi.fn(async (url: string) => {
        const packageId = url.split('/').pop() || 'unknown';
        return new Response(JSON.stringify({
          name: packageId,
          'dist-tags': { latest: '1.0.0' },
          versions: {
            '1.0.0': {
              name: packageId,
              version: '1.0.0',
              dist: { tarball: `https://example.test/${packageId}.tgz` },
            },
          },
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      });
      vi.stubGlobal('fetch', fetchMock);
      const client = new PackageRegistryClient(1000, 2);

      await client.fetchPackageManifest('package-a');
      await client.fetchPackageManifest('package-b');
      await client.fetchPackageManifest('package-a');
      await client.fetchPackageManifest('package-c');

      expect(client.getCacheStats()).toEqual(expect.objectContaining({
        size: 2,
        maxSize: 2,
        packageIds: ['package-a', 'package-c'],
        hits: 1,
        misses: 3,
        evictions: 1,
        staleEvictions: 0,
      }));

      await client.fetchPackageManifest('package-b');

      expect(fetchMock).toHaveBeenCalledTimes(4);
    });

    it('does not repopulate a cleared cache from an older manifest request', async () => {
      let releaseRequest!: () => void;
      const gate = new Promise<void>(resolve => {
        releaseRequest = resolve;
      });
      const fetchMock = vi.fn(async () => {
        await gate;
        return new Response(JSON.stringify({
          name: 'example.fhir',
          'dist-tags': { latest: '1.0.0' },
          versions: {
            '1.0.0': {
              name: 'example.fhir',
              version: '1.0.0',
              dist: { tarball: 'https://packages.fhir.org/example.fhir/1.0.0' },
            },
          },
        }), { status: 200 });
      });
      vi.stubGlobal('fetch', fetchMock);
      const client = new PackageRegistryClient();

      const staleRequest = client.fetchPackageManifest('example.fhir');
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      client.clearCache();
      releaseRequest();
      await expect(staleRequest).resolves.toEqual(
        expect.objectContaining({ name: 'example.fhir' }),
      );
      expect(client.getCacheStats().size).toBe(0);

      await client.fetchPackageManifest('example.fhir');
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
  });

  describe('PackageRegistryClient download boundary', () => {
    it('rejects untrusted tarball origins before issuing the tarball request', async () => {
      const fetchMock = vi.fn(async () => new Response(JSON.stringify({
        name: 'hl7.fhir.test',
        'dist-tags': { latest: '1.0.0' },
        versions: {
          '1.0.0': {
            name: 'hl7.fhir.test',
            version: '1.0.0',
            dist: { tarball: 'https://127.0.0.1/private.tgz' },
          },
        },
      }), { status: 200 }));
      vi.stubGlobal('fetch', fetchMock);
      const client = new PackageRegistryClient();

      await expect(client.downloadPackageTarball('hl7.fhir.test', '1.0.0')).resolves.toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('disables redirects and bounds streamed tarball responses', async () => {
      const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
        expect(init?.redirect).toBe('error');
        if (url === 'https://packages.fhir.org/hl7.fhir.test') {
          return new Response(JSON.stringify({
            name: 'hl7.fhir.test',
            'dist-tags': { latest: '1.0.0' },
            versions: {
              '1.0.0': {
                name: 'hl7.fhir.test',
                version: '1.0.0',
                dist: { tarball: 'https://packages.fhir.org/hl7.fhir.test/1.0.0' },
              },
            },
          }), { status: 200 });
        }
        return new Response(new Uint8Array([1, 2, 3, 4, 5]), { status: 200 });
      });
      vi.stubGlobal('fetch', fetchMock);
      const client = new PackageRegistryClient();

      await expect(client.downloadPackageTarball('hl7.fhir.test', '1.0.0', 4)).resolves.toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
  });
});

describe("package-sensitive-logging-boundary", () => {
  const paths = [
    'packages/validator/src/package/package-registry-client.ts',
    'packages/validator/src/package/package-registry-http.ts',
    'packages/validator/src/package/package-downloader.ts',
    'packages/validator/src/package/package-installation-store.ts',
    'packages/validator/src/package/package-profile-detector.ts',
  ];

  describe('package artifact sensitive logging boundary', () => {
    it.each(paths)('%s emits fixed events with bounded metadata', (path) => {
      const source = readFileSync(path, 'utf8');
      assertPackageSensitiveLoggingBoundary(path, source);
    });
  });
});

describe("package-store-diagnostics", () => {
  function fsError(code: string): NodeJS.ErrnoException {
    return Object.assign(new Error('boom'), { code });
  }

  describe('package store read diagnostics', () => {
    beforeEach(() => {
      resetPackageStoreDiagnostics();
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('treats a missing store as absent rather than unreadable', () => {
      expect(isAbsentPathError(fsError('ENOENT'))).toBe(true);
      expect(isAbsentPathError(fsError('EACCES'))).toBe(false);
      expect(isAbsentPathError(new Error('no code'))).toBe(false);
    });

    it('stays silent for a store that simply is not there', () => {
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined as never);
      reportUnreadablePackageStore('Store', '/packages', fsError('ENOENT'));
      expect(warn).not.toHaveBeenCalled();
    });

    it('names the directory and the errno when the store cannot be read', () => {
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined as never);

      reportUnreadablePackageStore('Store', '/packages', fsError('EACCES'));

      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('treated as empty'),
        { ...sensitiveValueMetadata('/packages'), failureCode: 'EACCES' },
      );
    });

    it('does not leak an unrecognised errno into the log', () => {
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined as never);

      reportUnreadablePackageStore('Store', '/packages', fsError('ESOMETHINGELSE'));

      expect(warn).toHaveBeenCalledWith(expect.any(String), {
        ...sensitiveValueMetadata('/packages'),
        failureCode: 'unknown',
      });
      expect(JSON.stringify(warn.mock.calls)).not.toContain('/packages');
    });

    it('reports each directory once, not once per lookup', () => {
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined as never);

      reportUnreadablePackageStore('Store', '/packages', fsError('EIO'));
      reportUnreadablePackageStore('Store', '/packages', fsError('EIO'));
      reportUnreadablePackageStore('Store', '/other', fsError('EIO'));

      expect(warn).toHaveBeenCalledTimes(2);
    });

    // A file reaches the reporter only after a listing said it was there, so
    // ENOENT is a race or a broken link — not the "nothing installed" answer a
    // missing store gives.
    it('reports an unreadable package file even when it has just gone missing', () => {
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined as never);

      reportUnreadablePackageResource('SDLoader', '/packages/p/package/sd.json', fsError('ENOENT'));

      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('being skipped'),
        { ...sensitiveValueMetadata('/packages/p/package/sd.json'), failureCode: 'unknown' },
      );
    });

    it('caps how many paths one broken store can report', () => {
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined as never);

      for (let index = 0; index < 100; index++) {
        reportUnreadablePackageResource('SDLoader', `/packages/p/package/${index}.json`, fsError('EIO'));
      }

      expect(warn).toHaveBeenCalledTimes(64);
    });
  });
});

describe("prepared-profile-artifact", () => {
  const roots: string[] = [];
  afterEach(async () => { clearPackageProfileIdentityCache(); await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
  async function fixture() {
    const root = await mkdtemp(path.join(tmpdir(), 'records-prepared-')); roots.push(root);
    const installed = path.join(root, 'example.profiles#1.0.0'); const content = path.join(installed, 'package');
    await mkdir(content, { recursive: true });
    await writeFile(path.join(content, 'package.json'), JSON.stringify({ name: 'example.profiles', version: '1.0.0', dependencies: { 'hl7.fhir.r4.core': '4.0.1' } }));
    const profile = { resourceType: 'StructureDefinition', url: 'https://example.test/Profile', version: '1', fhirVersion: '4.0.1',
      snapshot: { element: [{ path: 'Patient', constraint: [{ key: 'test-1', severity: 'error', human: 'A name exists', expression: 'name.exists()' }] },
        { path: 'Patient.name', min: 1, base: { min: 0 } }] } };
    const bytes = JSON.stringify(profile);
    await writeFile(path.join(content, 'profile.json'), bytes);
    return { root, installed, content, bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
  }

  describe('installed profile preparation', () => {
    it('consumes the persisted profile rule index in a new Node process', async () => {
      const f = await fixture(); await prepareInstalledProfileMetadata(f.installed);
      const script = `
        const {readProfileFileResult} = await import('./packages/validator/src/core/sd-loader-package-profile-reader.ts');
        const {withPackageCatalogPreparation} = await import('./packages/validator/src/core/package-catalog-preparation.ts');
        const {constrainedProfileElements} = await import('./packages/validator/src/core/prepared-profile-rules.ts');
        const result = await withPackageCatalogPreparation(async () => {
          const loaded = await readProfileFileResult(process.argv[1], 'profile.json');
          if (loaded.status !== 'read') throw new Error('Profile unavailable');
          const elements = loaded.profile.snapshot.element;
          return {url:loaded.profile.url, elements:elements.length, planned:constrainedProfileElements(elements).length};
        });
        process.stdout.write(JSON.stringify(result));
      `;
      const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script, f.content],
        { cwd: process.cwd(), timeout: 15_000, encoding: 'utf8' });
      expect(JSON.parse(stdout)).toEqual({ url: 'https://example.test/Profile', elements: 2, planned: 1 });
    });

    it('reuses only source-bound metadata and carries rule selection through owned copies', async () => {
      const f = await fixture(); expect(await prepareInstalledProfileMetadata(f.installed)).toBe(1);
      expect(await readPreparedProfileMetadata(f.content, 'profile.json', f.sha256)).toMatchObject({
        rules: { snapshot: [0], declaredMinimums: [['patient.name', 1]] },
      });
      await withPackageCatalogPreparation(async () => {
        const loaded = await readProfileFileResult(f.content, 'profile.json');
        expect(loaded.status).toBe('read'); if (loaded.status !== 'read') throw new Error('Profile unavailable');
        const elements = loaded.profile.snapshot!.element;
        expect(constrainedProfileElements(elements)).toEqual([elements[0]]);
        const copy = copyPreparedProfileDefinition(loaded.profile);
        expect(constrainedProfileElements(copy.snapshot!.element)).toEqual([copy.snapshot!.element[0]]);
      });
      expect(await readProfileFileIdentityResult(f.content, 'profile.json')).toMatchObject({ status: 'read', profile: { url: 'https://example.test/Profile' } });
      const artifact = await readFile(path.join(f.installed, '.records-prepared-profiles.json'), 'utf8');
      expect(artifact).not.toContain('name.exists()'); expect(artifact).not.toContain('A name exists');
    });

    it('falls back after artifact tampering, a changed source, or changed dependency manifest', async () => {
      const f = await fixture(); await prepareInstalledProfileMetadata(f.installed);
      const artifact = path.join(f.installed, '.records-prepared-profiles.json'); const original = await readFile(artifact, 'utf8');
      await writeFile(artifact, original.replace('example.test', 'attacker.test'));
      expect(await readPreparedProfileMetadata(f.content, 'profile.json', f.sha256)).toBeUndefined();
      await writeFile(artifact, original);
      expect(await readPreparedProfileMetadata(f.content, 'profile.json', '0'.repeat(64))).toBeUndefined();
      await writeFile(path.join(f.content, 'package.json'), JSON.stringify({ name: 'example.profiles', version: '1.0.0', dependencies: { 'hl7.fhir.r4.core': '4.0.2' } }));
      expect(await readPreparedProfileMetadata(f.content, 'profile.json', f.sha256)).toBeUndefined();
      clearPackageProfileIdentityCache();
      expect(await readProfileFileIdentityResult(f.content, 'profile.json')).toMatchObject({ status: 'read', profile: { url: 'https://example.test/Profile' } });
    });

    it('rejects moved artifacts from an independently installed store and unsafe artifact links', async () => {
      const f = await fixture(); const other = await fixture(); await prepareInstalledProfileMetadata(f.installed); await prepareInstalledProfileMetadata(other.installed);
      const artifact = '.records-prepared-profiles.json';
      await writeFile(path.join(other.installed, artifact), await readFile(path.join(f.installed, artifact)));
      expect(await readPreparedProfileMetadata(other.content, 'profile.json', other.sha256)).toBeUndefined();
      await rm(path.join(f.installed, artifact)); await symlink(path.join(other.installed, artifact), path.join(f.installed, artifact));
      expect(await readPreparedProfileMetadata(f.content, 'profile.json', f.sha256)).toBeUndefined();
      expect(await readPreparedProfileMetadata(f.content, '../profile.json', f.sha256)).toBeUndefined();
    });

    it('does not publish a canceled preparation or create artifacts while reading', async () => {
      const f = await fixture();
      expect(await readProfileFileIdentityResult(f.content, 'profile.json')).toMatchObject({ status: 'read' });
      await expect(readFile(path.join(f.root, '.records-profile-preparation-key'))).rejects.toMatchObject({ code: 'ENOENT' });
      const controller = new AbortController(); controller.abort();
      await expect(prepareInstalledProfileMetadata(f.installed, controller.signal)).rejects.toThrow();
      await expect(readFile(path.join(f.installed, '.records-prepared-profiles.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });
});
