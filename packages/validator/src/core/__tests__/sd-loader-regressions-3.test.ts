import type { StructureDefinition } from '../../types';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadFromLocalCache } from '../sd-loader-filesystem';
import { AutoDownloadState, loadProfile } from '../sd-loader-load';
import { ProfileMemoryCache } from '../sd-loader-runtime';
import { clearExternalProfiles, storeExternalProfile } from '../structure-definition-loader';
import { PackageDownloader } from '../../package/package-downloader';
import { PackageRegistryClient } from '../../package/package-registry-client';

describe("sd-loader-extensions-pack-selection", () => {
  const tempDirs: string[] = [];

  function createPackageStore(): string {
    const dir = mkdtempSync(path.join(tmpdir(), 'sd-ext-pack-'));
    tempDirs.push(dir);
    return dir;
  }

  function writeExtensionPackage(
    storeDir: string,
    packageFolder: string,
    profiles: Array<{ file: string; url: string; version: string; fhirVersion: string }>,
  ): void {
    const pkgDir = path.join(storeDir, packageFolder, 'package');
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(path.join(pkgDir, '.index.json'), JSON.stringify({
      'index-version': 1,
      files: profiles.map(p => ({
        filename: p.file,
        resourceType: 'StructureDefinition',
        url: p.url,
        version: p.version,
      })),
    }));
    for (const p of profiles) {
      writeFileSync(path.join(pkgDir, p.file), JSON.stringify({
        resourceType: 'StructureDefinition',
        id: p.file.replace(/^StructureDefinition-|\.json$/g, ''),
        url: p.url,
        version: p.version,
        fhirVersion: p.fhirVersion,
        status: 'active',
        kind: 'complex-type',
        abstract: false,
        type: 'Extension',
      }));
    }
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  describe('loadFromLocalCache HL7 extensions pack version selection', () => {
    const retiredUrl = 'http://hl7.org/fhir/StructureDefinition/valueset-system';
    const activeUrl = 'http://hl7.org/fhir/StructureDefinition/valueset-systemName';

    it('ignores retired extensions from older unpinned hl7.fhir.uv.extensions.r5 versions across stores', async () => {
      const bundledStore = createPackageStore();
      const userStore = createPackageStore();

      writeExtensionPackage(bundledStore, 'hl7.fhir.uv.extensions.r5#5.3.0', [
        { file: 'StructureDefinition-valueset-systemName.json', url: activeUrl, version: '5.3.0', fhirVersion: '5.0.0' },
      ]);
      writeExtensionPackage(userStore, 'hl7.fhir.uv.extensions.r5#1.0.0', [
        { file: 'StructureDefinition-valueset-system.json', url: retiredUrl, version: '1.0.0', fhirVersion: '5.0.0' },
        { file: 'StructureDefinition-valueset-systemName.json', url: activeUrl, version: '1.0.0', fhirVersion: '5.0.0' },
      ]);

      const retired = await loadFromLocalCache(retiredUrl, [bundledStore, userStore], 'R5');
      expect(retired).toBeNull();

      const active = await loadFromLocalCache(activeUrl, [bundledStore, userStore], 'R5');
      expect(active?.version).toBe('5.3.0');

      // Explicit versioned canonical and explicit package pin still resolve 1.0.0.
      const explicitVersion = await loadFromLocalCache(`${retiredUrl}|1.0.0`, [bundledStore, userStore], 'R5');
      expect(explicitVersion?.version).toBe('1.0.0');

      const pinned = await loadFromLocalCache(retiredUrl, [bundledStore, userStore], 'R5', {
        'hl7.fhir.uv.extensions.r5': '1.0.0',
      });
      expect(pinned?.version).toBe('1.0.0');
    });
  });
});

describe("sd-loader-external-profile-cache", () => {
  function makeState() {
    return {
      cache: new Map<string, StructureDefinition>(),
      externalProfileCacheKeys: new Set<string>(),
      availableProfiles: new Set<string>(),
      profileLoadPromises: new Map<string, Promise<StructureDefinition | null>>(),
    };
  }

  const profile = (url: string) =>
    ({ resourceType: 'StructureDefinition', url, fhirVersion: '4.0.1' } as unknown as StructureDefinition);

  describe('external profile cache', () => {
    it('removes every externally registered profile', () => {
      const state = makeState();
      storeExternalProfile({ url: 'http://example.org/a', profile: profile('http://example.org/a'), ...state });
      storeExternalProfile({ url: 'http://example.org/b', profile: profile('http://example.org/b'), ...state });

      expect(clearExternalProfiles(state)).toBe(2);
      expect(state.cache.size).toBe(0);
      expect(state.externalProfileCacheKeys.size).toBe(0);
      expect(state.availableProfiles.size).toBe(0);
    });

    it('leaves content the host did not register externally', () => {
      const state = makeState();
      // A bundled profile reaches the cache without going through
      // storeExternalProfile, so it carries no external key and must survive.
      state.cache.set('http://hl7.org/fhir/StructureDefinition/Patient:R4', profile('bundled'));
      state.availableProfiles.add('http://hl7.org/fhir/StructureDefinition/Patient');
      storeExternalProfile({ url: 'http://example.org/a', profile: profile('http://example.org/a'), ...state });

      expect(clearExternalProfiles(state)).toBe(1);
      expect(state.cache.has('http://hl7.org/fhir/StructureDefinition/Patient:R4')).toBe(true);
      expect(state.availableProfiles.has('http://hl7.org/fhir/StructureDefinition/Patient')).toBe(true);
    });

    it('recovers the url from a key whose profile url contains a colon', () => {
      const state = makeState();
      storeExternalProfile({ url: 'urn:oid:1.2.3', profile: profile('urn:oid:1.2.3'), ...state });

      clearExternalProfiles(state);
      expect(state.availableProfiles.has('urn:oid:1.2.3')).toBe(false);
    });

    it('prefers an explicitly registered external core profile over a core package version pin (Fix #117)', async () => {
      const url = 'http://hl7.org/fhir/StructureDefinition/bp';
      const externalBp = { resourceType: 'StructureDefinition', url, title: 'External BP' } as unknown as StructureDefinition;
      const state = {
        cache: new ProfileMemoryCache(),
        externalProfileCacheKeys: new Set<string>(),
        availableProfiles: new Set<string>(),
        profileLoadPromises: new Map<string, Promise<StructureDefinition | null>>(),
      };
      expect(storeExternalProfile({ url, profile: externalBp, fhirVersion: 'R5', ...state })).toBe(true);

      const ctx = {
        availableProfiles: state.availableProfiles,
        externalProfileCacheKeys: state.externalProfileCacheKeys,
        packageSources: [],
        cache: state.cache,
        profileLoadPromises: state.profileLoadPromises,
        autoDownload: false,
        registryClient: new PackageRegistryClient(),
        packageDownloader: new PackageDownloader(),
        allowedPackages: [],
        packageVersionPins: { 'hl7.fhir.r5.core': '5.0.0' },
        profileSourcesConfig: { simplifier: false, packageRegistry: false },
        resolvePinnedCanonical: (u: string) => u,
        autoDownloadState: new AutoDownloadState(),
      };

      const loaded = await loadProfile(ctx, url, 'R5');
      expect(loaded?.title).toBe('External BP');

      clearExternalProfiles(state);
      expect(await loadProfile(ctx, url, 'R5')).toBeNull();
    });
  });
});
