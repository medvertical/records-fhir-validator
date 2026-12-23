import { DEFAULT_ENGINE_VALIDATION_SETTINGS_R4 as DEFAULT_VALIDATION_SETTINGS_R4 } from '@records-fhir/validation-types';
import { promises as fs } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import * as tarStream from 'tar-stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BoundedLruCache } from '../cache/bounded-lru-cache';
import { withPackageCatalogPreparation } from './package-catalog-preparation';
import { ProfileReferenceUnavailableError } from './profile-reference-package-inventory';
import { attemptAutoDownload, AutoDownloadState, clearAllCaches, loadProfile, type LoadProfileContext } from './sd-loader-load';
import { compareVersions, parsePackageName, scanCacheDirectory, scanPackageDirectory } from './sd-loader-package-scanner';
import { createProfileIndexWriter, loadFromPersistentIndex, PERSISTENT_INDEX_VERSION, saveToPersistentIndex } from './sd-loader-persistent-index';
import { ProfileMemoryCache } from './sd-loader-runtime';
import { getCachedBaseResourceType, loadIGPackageIntoAvailableProfiles, StructureDefinitionLoader } from './structure-definition-loader';
import type { StructureDefinition } from './structure-definition-types';
import { clearCanonicalPinCaches, lookupProfilePackageProvenance } from '../package/canonical-pin-context';
import { PackageDownloader } from '../package/package-downloader';
import { PackageRegistryClient } from '../package/package-registry-client';
import { setProfileSource } from '../persistence';
import { createValidationDependencySnapshot } from '../validation-dependency-snapshot.js';
import { validateUniversalExtensionRules, type ExtensionValidationContext } from '../validators/extension-universal-rules';
import { ExtensionUrlResolver } from '../validators/extension-validator';

describe("sd-loader-auto-download", () => {
  describe('attemptAutoDownload package pins', () => {
    beforeEach(() => {
      clearAllCaches();
    });

    afterEach(() => {
      setProfileSource({});
      clearAllCaches();
      vi.useRealTimers();
    });

    it('passes pinned package versions to the downloader', async () => {
      let requestedVersion: string | undefined;

      const result = await attemptAutoDownload('https://example.org/fhir/StructureDefinition/PinnedProfile', {
        registryClient: {
          detectPackageForProfile: async () => 'de.medizininformatikinitiative.kerndatensatz.laborbefund'
        } as any,
        packageDownloader: {
          downloadAndInstall: async (_packageId: string, version?: string) => {
            requestedVersion = version;
            return {
              success: true,
              packageId: _packageId,
              version: version ?? 'latest',
              installedPath: '/tmp/records-fhir-validator-test'
            };
          }
        } as any,
        allowedPackages: ['de.medizininformatikinitiative.*'],
        packageVersionPins: {
          'de.medizininformatikinitiative.kerndatensatz.laborbefund': '2026.0.1'
        },
        packageSources: ['/tmp/records-fhir-validator-test'],
        cache: new Map(),
        availableProfiles: new Set(),
        profileSourcesConfig: {
          simplifier: false,
          packageRegistry: true
        },
        fhirVersion: 'R4'
      });

      expect(result).toBeNull();
      expect(requestedVersion).toBe('2026.0.1');
    });

    it('uses explicit canonical versions as the package version when no pin exists', async () => {
      let requestedVersion: string | undefined;

      const result = await attemptAutoDownload('https://fhir.kbv.de/StructureDefinition/KBV_PR_EAU_Bundle|1.1.0', {
        registryClient: {
          detectPackageForProfile: async () => 'kbv.ita.eau'
        } as any,
        packageDownloader: {
          downloadAndInstall: async (_packageId: string, version?: string) => {
            requestedVersion = version;
            return {
              success: true,
              packageId: _packageId,
              version: version ?? 'latest',
              installedPath: '/tmp/records-fhir-validator-test'
            };
          }
        } as any,
        allowedPackages: ['kbv.ita.eau'],
        packageSources: ['/tmp/records-fhir-validator-test'],
        cache: new Map(),
        availableProfiles: new Set(),
        profileSourcesConfig: {
          simplifier: false,
          packageRegistry: true
        },
        fhirVersion: 'R4'
      });

      expect(result).toBeNull();
      expect(requestedVersion).toBe('1.1.0');
    });

    it('does not auto-download FHIR-version-incompatible canonical URLs', async () => {
      let registryCalls = 0;

      const result = await attemptAutoDownload(
        'http://hl7.org/fhir/5.0/StructureDefinition/vitalsigns',
        {
          registryClient: {
            detectPackageForProfile: async () => {
              registryCalls++;
              return 'hl7.fhir.r5.core';
            },
          } as any,
          packageDownloader: {
            downloadAndInstall: async () => {
              throw new Error('should not download');
            },
          } as any,
          allowedPackages: ['hl7.fhir.r5.core'],
          packageSources: ['/tmp/records-fhir-validator-test'],
          cache: new Map(),
          availableProfiles: new Set(),
          profileSourcesConfig: {
            simplifier: false,
            packageRegistry: true,
          },
          fhirVersion: 'R4',
        },
      );

      expect(result).toBeNull();
      expect(registryCalls).toBe(0);
    });

    it('does not let a miss for one vendor profile suppress sibling canonicals', async () => {
      let registryCalls = 0;

      const context = {
        registryClient: {
          detectPackageForProfile: async () => {
            registryCalls++;
            return null;
          },
        } as any,
        packageDownloader: {
          downloadAndInstall: async () => {
            throw new Error('should not download');
          },
        } as any,
        allowedPackages: ['*'],
        packageSources: ['/tmp/records-fhir-validator-test'],
        cache: new Map(),
        availableProfiles: new Set(),
        profileSourcesConfig: {
          simplifier: false,
          packageRegistry: true,
        },
        fhirVersion: 'R4' as const,
      };

      await expect(attemptAutoDownload(
        'https://emr-core.beda.software/StructureDefinition/help-text',
        context,
      )).resolves.toBeNull();
      await expect(attemptAutoDownload(
        'https://emr-core.beda.software/StructureDefinition/inline-choice-direction',
        context,
      )).resolves.toBeNull();

      expect(registryCalls).toBe(2);
    });

    it('keeps known package namespaces out of generic scope caching', async () => {
      let registryCalls = 0;

      const context = {
        registryClient: {
          detectPackageForProfile: async () => {
            registryCalls++;
            return null;
          },
        } as any,
        packageDownloader: {
          downloadAndInstall: async () => {
            throw new Error('should not download');
          },
        } as any,
        allowedPackages: ['*'],
        packageSources: ['/tmp/records-fhir-validator-test'],
        cache: new Map(),
        availableProfiles: new Set(),
        profileSourcesConfig: {
          simplifier: false,
          packageRegistry: true,
        },
        fhirVersion: 'R4' as const,
      };

      await expect(attemptAutoDownload(
        'http://hl7.org/fhir/us/core/StructureDefinition/MissingA',
        context,
      )).resolves.toBeNull();
      await expect(attemptAutoDownload(
        'http://hl7.org/fhir/us/core/StructureDefinition/MissingB',
        context,
      )).resolves.toBeNull();

      expect(registryCalls).toBe(2);
    });

    it('does not scope-cache when a package candidate was detected', async () => {
      let registryCalls = 0;

      const context = {
        registryClient: {
          detectPackageForProfile: async () => {
            registryCalls++;
            return 'example.fhir.package';
          },
        } as any,
        packageDownloader: {
          downloadAndInstall: async (packageId: string) => ({
            success: true,
            packageId,
            version: '1.0.0',
            installedPath: '/tmp/records-fhir-validator-test',
          }),
        } as any,
        allowedPackages: ['*'],
        packageSources: ['/tmp/records-fhir-validator-test'],
        cache: new Map(),
        availableProfiles: new Set(),
        profileSourcesConfig: {
          simplifier: false,
          packageRegistry: true,
        },
        fhirVersion: 'R4' as const,
      };

      await expect(attemptAutoDownload(
        'https://example.org/fhir/StructureDefinition/MissingA',
        context,
      )).resolves.toBeNull();
      await expect(attemptAutoDownload(
        'https://example.org/fhir/StructureDefinition/MissingB',
        context,
      )).resolves.toBeNull();

      expect(registryCalls).toBe(2);
    });

    it('scopes per-profile misses to the active source policy', async () => {
      let registryCalls = 0;
      const baseContext = {
        registryClient: {
          detectPackageForProfile: async () => {
            registryCalls++;
            return null;
          },
        } as any,
        packageDownloader: {} as any,
        allowedPackages: ['*'],
        packageSources: ['/tmp/records-fhir-validator-test'],
        cache: new Map(),
        availableProfiles: new Set(),
        fhirVersion: 'R4' as const,
      };
      const url = 'https://example.org/fhir/StructureDefinition/Dynamic';

      await expect(attemptAutoDownload(url, {
        ...baseContext,
        profileSourcesConfig: {
          simplifier: false,
          packageRegistry: false,
        },
      })).resolves.toBeNull();
      await expect(attemptAutoDownload(url, {
        ...baseContext,
        profileSourcesConfig: {
          simplifier: false,
          packageRegistry: true,
        },
      })).resolves.toBeNull();

      expect(registryCalls).toBe(1);
    });

    it('retries a canonical after the embedder replaces its profile source', async () => {
      const url = 'https://example.org/fhir/StructureDefinition/Dynamic';
      const profile = {
        resourceType: 'StructureDefinition',
        id: 'dynamic',
        url,
        type: 'Patient',
        fhirVersion: '4.0.1',
      };
      const context = {
        registryClient: {} as any,
        packageDownloader: {} as any,
        allowedPackages: ['*'],
        packageSources: ['/tmp/records-fhir-validator-test'],
        cache: new Map(),
        availableProfiles: new Set(),
        profileSourcesConfig: {
          simplifier: true,
          packageRegistry: false,
        },
        fhirVersion: 'R4' as const,
      };

      setProfileSource({ fetchExternalProfile: async () => null });
      await expect(attemptAutoDownload(url, context)).resolves.toBeNull();

      setProfileSource({ fetchExternalProfile: async () => profile as any });
      await expect(attemptAutoDownload(url, context)).resolves.toMatchObject({
        id: 'dynamic',
        url,
      });
    });

    it('does not negative-cache a transient profile source failure', async () => {
      const url = 'https://example.org/fhir/StructureDefinition/Transient';
      const fetchExternalProfile = vi.fn().mockRejectedValue(new Error('temporary secret response'));
      const context = {
        registryClient: {} as any,
        packageDownloader: {} as any,
        allowedPackages: ['*'],
        packageSources: ['/tmp/records-fhir-validator-test'],
        cache: new Map(),
        availableProfiles: new Set(),
        profileSourcesConfig: {
          simplifier: true,
          packageRegistry: false,
        },
        fhirVersion: 'R4' as const,
      };
      setProfileSource({ fetchExternalProfile });

      await expect(attemptAutoDownload(url, context)).resolves.toBeNull();
      await expect(attemptAutoDownload(url, context)).resolves.toBeNull();

      expect(fetchExternalProfile).toHaveBeenCalledTimes(2);
    });

    it('rejects an external StructureDefinition for a different canonical', async () => {
      const requestedUrl = 'https://example.org/fhir/StructureDefinition/Requested';
      const context = {
        registryClient: {} as any,
        packageDownloader: {} as any,
        allowedPackages: ['*'],
        packageSources: ['/tmp/records-fhir-validator-test'],
        cache: new Map(),
        availableProfiles: new Set(),
        profileSourcesConfig: {
          simplifier: true,
          packageRegistry: false,
        },
        fhirVersion: 'R4' as const,
      };
      setProfileSource({
        fetchExternalProfile: async () => ({
          resourceType: 'StructureDefinition',
          id: 'other',
          url: 'https://example.org/fhir/StructureDefinition/Other',
          type: 'Patient',
          fhirVersion: '4.0.1',
        } as any),
      });

      await expect(attemptAutoDownload(requestedUrl, context)).resolves.toBeNull();
      expect(context.cache.size).toBe(0);
      expect(context.availableProfiles.size).toBe(0);
    });

    it('does not mutate caches when a timed-out external lookup resolves late', async () => {
      vi.useFakeTimers();
      const url = 'https://example.org/fhir/StructureDefinition/Late';
      let resolveExternal!: (profile: any) => void;
      const externalResult = new Promise<any>(resolve => {
        resolveExternal = resolve;
      });
      const context = {
        registryClient: {} as any,
        packageDownloader: {} as any,
        allowedPackages: ['*'],
        packageSources: ['/tmp/records-fhir-validator-test'],
        cache: new Map(),
        availableProfiles: new Set(),
        profileSourcesConfig: {
          simplifier: true,
          packageRegistry: false,
        },
        fhirVersion: 'R4' as const,
      };
      setProfileSource({ fetchExternalProfile: async () => externalResult });

      const result = attemptAutoDownload(url, context);
      await vi.advanceTimersByTimeAsync(20_001);
      await expect(result).resolves.toBeNull();

      resolveExternal({
        resourceType: 'StructureDefinition',
        id: 'late',
        url,
        type: 'Patient',
        fhirVersion: '4.0.1',
      });
      await Promise.resolve();
      expect(context.cache.size).toBe(0);
      expect(context.availableProfiles.size).toBe(0);
    });

    it('does not restore a cleared miss or delete the replacement pending request', async () => {
      const gates: Array<() => void> = [];
      let registryCalls = 0;
      const autoDownloadState = new AutoDownloadState();
      const context = {
        registryClient: {
          detectPackageForProfile: async () => {
            registryCalls++;
            await new Promise<void>(resolve => gates.push(resolve));
            return null;
          },
        } as any,
        packageDownloader: {} as any,
        allowedPackages: ['*'],
        packageSources: ['/tmp/records-fhir-validator-test'],
        cache: new Map(),
        availableProfiles: new Set(),
        profileSourcesConfig: {
          simplifier: false,
          packageRegistry: true,
        },
        fhirVersion: 'R4' as const,
        autoDownloadState,
      };
      const url = 'https://example.org/fhir/StructureDefinition/Cleared';

      const staleRequest = attemptAutoDownload(url, context);
      await vi.waitFor(() => expect(registryCalls).toBe(1));
      clearAllCaches(autoDownloadState);
      const replacementRequest = attemptAutoDownload(url, context);
      await vi.waitFor(() => expect(registryCalls).toBe(2));

      gates[0]?.();
      await expect(staleRequest).resolves.toBeNull();
      const joinedRequest = attemptAutoDownload(url, context);
      expect(registryCalls).toBe(2);
      gates[1]?.();
      await expect(Promise.all([replacementRequest, joinedRequest])).resolves.toEqual([null, null]);

      clearAllCaches(autoDownloadState);
      const retry = attemptAutoDownload(url, context);
      await vi.waitFor(() => expect(registryCalls).toBe(3));
      gates[2]?.();
      await expect(retry).resolves.toBeNull();
    });

    it('does not invalidate prepared package basis when downloadAndInstall reports alreadyInstalled: true', async () => {
      const context = {
        registryClient: {
          detectPackageForProfile: async () => 'hl7.fhir.uv.extensions',
        } as any,
        packageDownloader: {
          downloadAndInstall: async (packageId: string) => ({
            success: true,
            packageId,
            version: '5.4.0',
            path: '/tmp/records-fhir-validator-test',
            alreadyInstalled: true,
          }),
        } as any,
        allowedPackages: ['*'],
        packageSources: ['/tmp/records-fhir-validator-test'],
        cache: new Map(),
        availableProfiles: new Set(),
        profileSourcesConfig: {
          simplifier: false,
          packageRegistry: true,
        },
        fhirVersion: 'R4' as const,
      };

      const result = await withPackageCatalogPreparation(() =>
        attemptAutoDownload('http://hl7.org/fhir/StructureDefinition/MissingExtension', context),
      );
      expect(result).toBeNull();
    });

    it('invalidates prepared package basis with package-installed when a package is freshly installed', async () => {
      const context = {
        registryClient: {
          detectPackageForProfile: async () => 'hl7.fhir.uv.extensions',
        } as any,
        packageDownloader: {
          downloadAndInstall: async (packageId: string) => ({
            success: true,
            packageId,
            version: '5.4.0',
            path: '/tmp/records-fhir-validator-test',
            alreadyInstalled: false,
          }),
        } as any,
        allowedPackages: ['*'],
        packageSources: ['/tmp/records-fhir-validator-test'],
        cache: new Map(),
        availableProfiles: new Set(),
        profileSourcesConfig: {
          simplifier: false,
          packageRegistry: true,
        },
        fhirVersion: 'R4' as const,
      };

      await expect(
        withPackageCatalogPreparation(() =>
          attemptAutoDownload('http://hl7.org/fhir/StructureDefinition/MissingExtensionFresh', context),
        ),
      ).rejects.toMatchObject({
        name: 'PreparedProfileBasisChangedError',
        reason: 'package-installed',
      });
    });
  });
});

describe("sd-loader-base-resource-type", () => {
  const PROFILE = 'http://example.org/StructureDefinition/patient';

  function cacheWith(entries: Record<string, string>): ProfileMemoryCache {
    const cache = new ProfileMemoryCache();
    for (const [key, type] of Object.entries(entries)) cache.set(key, { type } as StructureDefinition);
    return cache;
  }

  describe('getCachedBaseResourceType', () => {
    it('reads a profile cached under its unversioned key', () => {
      expect(getCachedBaseResourceType(cacheWith({ [`${PROFILE}:R4`]: 'Patient' }), PROFILE)).toBe('Patient');
    });

    it('reads a profile that was only loaded at a pinned release', () => {
      expect(getCachedBaseResourceType(cacheWith({ [`${PROFILE}|1.4.0:R4`]: 'Patient' }), PROFILE)).toBe('Patient');
    });

    it('does not mistake a longer canonical for the requested one', () => {
      expect(getCachedBaseResourceType(cacheWith({ [`${PROFILE}-extra|1.0.0:R4`]: 'Observation' }), PROFILE))
        .toBeNull();
    });

    it('forgets a pinned release the cache evicted or cleared', () => {
      const cache = cacheWith({ [`${PROFILE}|1.4.0:R4`]: 'Patient', [`${PROFILE}|1.5.4:R4`]: 'Patient' });

      cache.delete(`${PROFILE}|1.4.0:R4`);
      expect(getCachedBaseResourceType(cache, PROFILE)).toBe('Patient');
      cache.delete(`${PROFILE}|1.5.4:R4`);
      expect(getCachedBaseResourceType(cache, PROFILE)).toBeNull();

      cache.set(`${PROFILE}|1.4.0:R4`, { type: 'Patient' } as StructureDefinition);
      cache.clear();
      expect(getCachedBaseResourceType(cache, PROFILE)).toBeNull();
    });
  });
});

describe("sd-loader-ig-package", () => {
  describe('loadIGPackageIntoAvailableProfiles', () => {
    const tempDirs: string[] = [];

    afterEach(async () => {
      await Promise.all(tempDirs.map(dir => rm(dir, { recursive: true, force: true })));
      tempDirs.length = 0;
    });

    it('loads an explicitly versioned package from the standard FHIR cache layout', async () => {
      const cacheRoot = await createCacheRoot();
      await writePackage(cacheRoot, 'example.fhir', '2.0.0', 'http://example.org/Profile/v2');
      await writePackage(cacheRoot, 'example.fhir', '1.0.0', 'http://example.org/Profile/v1');
      const profiles = new Set<string>();

      await loadIGPackageIntoAvailableProfiles(cacheRoot, profiles, 'example.fhir', '1.0.0');

      expect(profiles).toEqual(new Set(['http://example.org/Profile/v1']));
    });

    it('selects the newest stable installed version deterministically', async () => {
      const cacheRoot = await createCacheRoot();
      await writePackage(cacheRoot, 'example.fhir', '1.0.0', 'http://example.org/Profile/v1');
      await writePackage(cacheRoot, 'example.fhir', '3.0.0-ballot', 'http://example.org/Profile/ballot');
      await writePackage(cacheRoot, 'example.fhir', '2.0.0', 'http://example.org/Profile/v2');
      const profiles = new Set<string>();

      await loadIGPackageIntoAvailableProfiles(cacheRoot, profiles, 'example.fhir');

      expect(profiles).toEqual(new Set(['http://example.org/Profile/v2']));
    });

    it('does not substitute a different installed version for an explicit version', async () => {
      const cacheRoot = await createCacheRoot();
      await writePackage(cacheRoot, 'example.fhir', '2.0.0', 'http://example.org/Profile/v2');
      const profiles = new Set<string>();

      await loadIGPackageIntoAvailableProfiles(cacheRoot, profiles, 'example.fhir', '1.0.0');

      expect(profiles.size).toBe(0);
    });

    it('retains support for an unversioned legacy package directory', async () => {
      const cacheRoot = await createCacheRoot();
      const packageDir = path.join(cacheRoot, 'example.fhir', 'package');
      await mkdir(packageDir, { recursive: true });
      await writeStructureDefinition(packageDir, 'http://example.org/Profile/legacy');
      const profiles = new Set<string>();

      await loadIGPackageIntoAvailableProfiles(cacheRoot, profiles, 'example.fhir');

      expect(profiles).toEqual(new Set(['http://example.org/Profile/legacy']));
    });

    it.each([
      ['../outside', undefined],
      ['example.fhir/path', undefined],
      ['example.fhir', '../outside'],
    ])('rejects unsafe package references', async (packageId, version) => {
      const cacheRoot = await createCacheRoot();
      const profiles = new Set<string>();

      await loadIGPackageIntoAvailableProfiles(cacheRoot, profiles, packageId, version);

      expect(profiles.size).toBe(0);
    });

    async function createCacheRoot(): Promise<string> {
      const root = await mkdtemp(path.join(tmpdir(), 'records-ig-package-'));
      tempDirs.push(root);
      return root;
    }
  });

  async function writePackage(
    cacheRoot: string,
    packageId: string,
    version: string,
    profileUrl: string,
  ): Promise<void> {
    const packageDir = path.join(cacheRoot, `${packageId}#${version}`, 'package');
    await mkdir(packageDir, { recursive: true });
    await writeFile(
      path.join(packageDir, 'package.json'),
      JSON.stringify({ name: packageId, version }),
    );
    await writeStructureDefinition(packageDir, profileUrl);
  }

  async function writeStructureDefinition(packageDir: string, profileUrl: string): Promise<void> {
    await writeFile(
      path.join(packageDir, 'StructureDefinition-test.json'),
      JSON.stringify({
        resourceType: 'StructureDefinition',
        url: profileUrl,
        type: 'Patient',
      }),
    );
  }
});

describe("sd-loader-package-scanner", () => {
  describe('scanCacheDirectory package version pins', () => {
    const tempDirs: string[] = [];

    afterEach(async () => {
      vi.restoreAllMocks();
      await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
      tempDirs.length = 0;
    });

    /** Package releases the scan selected, as opposed to older ones it only indexes. */
    async function selectedPackages(root: string): Promise<string[]> {
      const index = JSON.parse(await readFile(join(root, 'sdloader-profile-index.json'), 'utf-8'));
      return index.packages.map((pkg: { name: string }) => pkg.name);
    }

    async function addPackage(root: string, packageName: string, profileUrl: string): Promise<void> {
      const packageDir = join(root, packageName, 'package');
      await mkdir(packageDir, { recursive: true });
      await writeFile(
        join(packageDir, 'StructureDefinition-test.json'),
        JSON.stringify({
          resourceType: 'StructureDefinition',
          url: profileUrl
        })
      );
    }

    it('rescans a missing index without attempting writes in the default runtime reader', async () => {
      const root = await mkdtemp(join(tmpdir(), 'records-sd-reader-'));
      tempDirs.push(root);
      await addPackage(root, 'example.fhir#1.0.0', 'http://example.org/reader');
      const write = vi.spyOn(fs, 'writeFile').mockRejectedValue(new Error('read-only source'));
      const rename = vi.spyOn(fs, 'rename');
      const unlink = vi.spyOn(fs, 'unlink');
      const profiles = new Set<string>();

      await scanCacheDirectory(root, profiles);

      expect(profiles.has('http://example.org/reader')).toBe(true);
      expect(write).not.toHaveBeenCalled();
      expect(rename).not.toHaveBeenCalled();
      expect(unlink).not.toHaveBeenCalled();
    });

    it('rebuilds an existing discovery index on explicit preparation', async () => {
      const root = await mkdtemp(join(tmpdir(), 'records-sd-explicit-rebuild-'));
      tempDirs.push(root);
      const packageName = 'example.fhir#1.0.0';
      await addPackage(root, packageName, 'http://example.org/old');
      await writeFile(join(root, packageName, 'package', 'package.json'), JSON.stringify({ name: 'example.fhir', version: '1.0.0' }));
      const indexWriter = createProfileIndexWriter(root);
      await scanCacheDirectory(root, new Set(), { indexWriter });
      expect(await loadFromPersistentIndex(root)).toEqual(new Set(['http://example.org/old']));

      await addPackage(root, packageName, 'http://example.org/new');
      await scanCacheDirectory(root, new Set(), { indexWriter });
      expect(await loadFromPersistentIndex(root)).toEqual(new Set(['http://example.org/new']));
    });

    it('rejects a foreign source writer before any source or index I/O', async () => {
      const root = await mkdtemp(join(tmpdir(), 'records-sd-boundary-'));
      tempDirs.push(root);
      const writer = createProfileIndexWriter(join(root, 'foreign'));
      const stat = vi.spyOn(fs, 'stat');
      const read = vi.spyOn(fs, 'readFile');
      const list = vi.spyOn(fs, 'readdir');
      const write = vi.spyOn(fs, 'writeFile');
      const profiles = new Set<string>();

      await expect(scanCacheDirectory(root, profiles, { indexWriter: writer }))
        .rejects.toThrow('bound to a different source');

      for (const operation of [stat, read, list, write]) expect(operation).not.toHaveBeenCalled();
      expect(profiles.size).toBe(0);
    });

    it('does not invoke an injected writer when package pins are active', async () => {
      const root = await mkdtemp(join(tmpdir(), 'records-sd-pinned-writer-'));
      tempDirs.push(root);
      await addPackage(root, 'example.fhir#1.0.0', 'http://example.org/pinned');
      const save = vi.fn();
      const profiles = new Set<string>();

      await scanCacheDirectory(root, profiles, {
        packageVersionPins: { 'example.fhir': '1.0.0' },
        indexWriter: { sourcePath: root, save },
      });

      expect(profiles.has('http://example.org/pinned')).toBe(true);
      expect(save).not.toHaveBeenCalled();
    });

    it('propagates explicit writer failure instead of reporting a successful build', async () => {
      const root = await mkdtemp(join(tmpdir(), 'records-sd-writer-failure-'));
      tempDirs.push(root);
      await addPackage(root, 'example.fhir#1.0.0', 'http://example.org/profile');
      const failure = new Error('index write failed');

      await expect(scanCacheDirectory(root, new Set(), {
        indexWriter: { sourcePath: root, save: vi.fn().mockRejectedValue(failure) },
      })).rejects.toBe(failure);
    });

    it('scans the pinned package version instead of the newest installed version', async () => {
      const root = await mkdtemp(join(tmpdir(), 'records-sd-scan-'));
      tempDirs.push(root);
      await addPackage(root, 'de.basisprofil.r4#1.5.4', 'http://example.org/pinned');
      await addPackage(root, 'de.basisprofil.r4#1.6.0-ballot2', 'http://example.org/latest');

      const availableProfiles = new Set<string>();
      const scanned = await scanCacheDirectory(root, availableProfiles, {
        packageVersionPins: {
          'de.basisprofil.r4': '1.5.4'
        }
      });

      expect(scanned).toBe(1);
      expect(availableProfiles.has('http://example.org/pinned')).toBe(true);
      expect(availableProfiles.has('http://example.org/latest')).toBe(false);
    });

    it('skips local unpinned versions when the pinned version is not installed', async () => {
      const root = await mkdtemp(join(tmpdir(), 'records-sd-scan-'));
      tempDirs.push(root);
      await addPackage(root, 'de.basisprofil.r4#1.6.0-ballot2', 'http://example.org/latest');

      const availableProfiles = new Set<string>();
      const scanned = await scanCacheDirectory(root, availableProfiles, {
        packageVersionPins: {
          'de.basisprofil.r4': '1.5.4'
        }
      });

      expect(scanned).toBe(0);
      expect(availableProfiles.size).toBe(0);
    });

    it('accepts package JSON files with a UTF-8 BOM', async () => {
      const root = await mkdtemp(join(tmpdir(), 'records-sd-scan-'));
      tempDirs.push(root);
      await writeFile(
        join(root, 'StructureDefinition-bom.json'),
        `\uFEFF${JSON.stringify({
          resourceType: 'StructureDefinition',
          url: 'http://example.org/bom-profile'
        })}`
      );

      const availableProfiles = new Set<string>();
      await scanPackageDirectory(root, availableProfiles);

      expect(availableProfiles.has('http://example.org/bom-profile')).toBe(true);
    });

    it('selects numeric prerelease identifiers deterministically', async () => {
      const root = await mkdtemp(join(tmpdir(), 'records-sd-scan-'));
      tempDirs.push(root);
      await addPackage(root, 'example.fhir#1.0.0-beta.2', 'http://example.org/beta-2');
      await addPackage(root, 'example.fhir#1.0.0-beta.10', 'http://example.org/beta-10');

      const availableProfiles = new Set<string>();
      await scanCacheDirectory(root, availableProfiles, { indexWriter: createProfileIndexWriter(root) });

      expect(compareVersions('1.0.0-beta.10', '1.0.0-beta.2')).toBeGreaterThan(0);
      expect(availableProfiles.has('http://example.org/beta-10')).toBe(true);
      await expect(selectedPackages(root)).resolves.toEqual(['example.fhir#1.0.0-beta.10']);
    });

    it('does not treat inherited object properties as package pins', async () => {
      const root = await mkdtemp(join(tmpdir(), 'records-sd-scan-'));
      tempDirs.push(root);
      await addPackage(root, 'example.fhir#1.0.0', 'http://example.org/old');
      await addPackage(root, 'example.fhir#2.0.0', 'http://example.org/latest');
      const inheritedPins = Object.create({ 'example.fhir': '1.0.0' }) as Record<string, string>;

      const availableProfiles = new Set<string>();
      await scanCacheDirectory(root, availableProfiles, { packageVersionPins: inheritedPins, indexWriter: createProfileIndexWriter(root) });

      expect(availableProfiles.has('http://example.org/latest')).toBe(true);
      await expect(selectedPackages(root)).resolves.toEqual(['example.fhir#2.0.0']);
    });

    it('rejects malformed package names and ignores oversized files and symlinks', async () => {
      expect(parsePackageName('example.fhir#')).toBeNull();
      expect(parsePackageName('#1.0.0')).toBeNull();
      expect(parsePackageName('example.fhir#1.0.0#extra')).toBeNull();

      const root = await mkdtemp(join(tmpdir(), 'records-sd-scan-'));
      const outside = await mkdtemp(join(tmpdir(), 'records-sd-outside-'));
      tempDirs.push(root, outside);
      const oversized = join(root, 'StructureDefinition-oversized.json');
      await writeFile(oversized, '');
      await truncate(oversized, 33 * 1024 * 1024);
      const outsideFile = join(outside, 'StructureDefinition-outside.json');
      await writeFile(outsideFile, JSON.stringify({
        resourceType: 'StructureDefinition',
        url: 'http://example.org/outside',
      }));
      await symlink(outsideFile, join(root, 'StructureDefinition-link.json'));

      const availableProfiles = new Set<string>();
      await scanPackageDirectory(root, availableProfiles);

      expect(availableProfiles.size).toBe(0);
    });
  });
});

describe("sd-loader-persistent-index", () => {
  describe('sd-loader persistent index safety', () => {
    const tempDirs: string[] = [];

    afterEach(async () => {
      vi.restoreAllMocks();
      await Promise.all(tempDirs.map(dir => rm(dir, { recursive: true, force: true })));
      tempDirs.length = 0;
    });

    it('writes a deterministic index atomically without leaving temporary files', async () => {
      const root = await createRoot();
      const profiles = new Set(['http://example.org/Profile/z', 'http://example.org/Profile/a']);

      await saveToPersistentIndex(root, profiles, []);

      await expect(loadFromPersistentIndex(root)).resolves.toEqual(new Set([
        'http://example.org/Profile/a',
        'http://example.org/Profile/z',
      ]));
      expect((await readdir(root)).filter(name => name.endsWith('.tmp'))).toEqual([]);
    });

    it('binds an immutable writer to its resolved source without filesystem I/O', async () => {
      const root = await createRoot();
      const read = vi.spyOn(fs, 'readFile');
      const list = vi.spyOn(fs, 'readdir');
      const writer = createProfileIndexWriter(path.join(root, 'nested', '..'));

      expect(writer.sourcePath).toBe(path.resolve(root));
      expect(Object.isFrozen(writer)).toBe(true);
      expect(read).not.toHaveBeenCalled();
      expect(list).not.toHaveBeenCalled();
      await writer.save(new Set(['http://example.org/Profile/a']), [], {});
      await expect(loadFromPersistentIndex(root)).resolves.toEqual(new Set(['http://example.org/Profile/a']));
    });

    it('preserves the original writer error when temporary-file cleanup also fails', async () => {
      const root = await createRoot();
      const failure = new Error('source is read-only');
      vi.spyOn(fs, 'writeFile').mockRejectedValue(failure);
      vi.spyOn(fs, 'unlink').mockRejectedValue(new Error('cleanup denied'));

      await expect(createProfileIndexWriter(root).save(new Set(), [], {})).rejects.toBe(failure);
    });

    it('cleans up its temporary file after rename failure without replacing an existing index', async () => {
      const root = await createRoot();
      await saveToPersistentIndex(root, new Set(['http://example.org/Profile/old']), []);
      const failure = new Error('rename denied');
      vi.spyOn(fs, 'rename').mockRejectedValue(failure);

      await expect(createProfileIndexWriter(root).save(
        new Set(['http://example.org/Profile/new']), [], {},
      )).rejects.toBe(failure);

      expect((await readdir(root)).filter(name => name.endsWith('.tmp'))).toEqual([]);
      await expect(loadFromPersistentIndex(root)).resolves.toEqual(new Set(['http://example.org/Profile/old']));
    });

    it.each([
      { version: PERSISTENT_INDEX_VERSION, generatedAt: 1, packages: [], sourcePackages: [], profileUrls: [42] },
      { version: PERSISTENT_INDEX_VERSION, generatedAt: -1, packages: [], sourcePackages: [], profileUrls: [] },
      { version: PERSISTENT_INDEX_VERSION, generatedAt: 1, packages: [], sourcePackages: 'invalid', profileUrls: [] },
      { version: PERSISTENT_INDEX_VERSION, generatedAt: 1, packages: [{ name: 'x', profileCount: -1, manifestHash: null }], sourcePackages: [], profileUrls: [] },
    ])('rejects a persistent index with an invalid schema', async invalidIndex => {
      const root = await createRoot();
      await writeFile(
        path.join(root, 'sdloader-profile-index.json'),
        JSON.stringify(invalidIndex),
      );

      await expect(loadFromPersistentIndex(root)).resolves.toBeNull();
    });

    it('loads only the validated index fields and ignores unknown persisted properties', async () => {
      const root = await createRoot();
      await writeFile(
        path.join(root, 'sdloader-profile-index.json'),
        JSON.stringify({
          version: PERSISTENT_INDEX_VERSION,
          generatedAt: Date.now(),
          options: { deduplicatePackages: true },
          packages: [],
          sourcePackages: [],
          profileUrls: ['http://example.org/Profile/a'],
          unexpected: { trusted: false },
        }),
      );

      await expect(loadFromPersistentIndex(root)).resolves.toEqual(
        new Set(['http://example.org/Profile/a']),
      );
    });

    it('ignores non-package directories without a package/ subdir while invalidating incomplete packages', async () => {
      const root = await createRoot();
      const validPkgDir = path.join(root, 'example.fhir#1.0.0', 'package');
      await mkdir(validPkgDir, { recursive: true });
      await writeFile(path.join(validPkgDir, 'package.json'), JSON.stringify({ name: 'example.fhir', version: '1.0.0' }));
      await writeFile(path.join(validPkgDir, 'StructureDefinition-p.json'), JSON.stringify({
        resourceType: 'StructureDefinition',
        url: 'http://example.org/Profile/valid',
      }));
      // Nested-version parent directory (e.g. Firely/SUSHI layout) has no direct `package/` subdir.
      await mkdir(path.join(root, 'de.basisprofil.r4', '1.5.4', 'package'), { recursive: true });

      const writer = createProfileIndexWriter(root);
      await scanCacheDirectory(root, new Set(), { indexWriter: writer });
      await expect(loadFromPersistentIndex(root)).resolves.toEqual(new Set(['http://example.org/Profile/valid']));

      // If that parent directory later gains a direct `package/` dir without package.json, the index must invalidate.
      await mkdir(path.join(root, 'de.basisprofil.r4', 'package'), { recursive: true });
      await expect(loadFromPersistentIndex(root)).resolves.toBeNull();
    });

    it('persists and reuses the index on cache miss when RECORDS_PERSIST_PROFILE_INDEX=true and handles read-only stores', async () => {
      const root = await createRoot();
      const pkgDir = path.join(root, 'example.fhir#1.0.0', 'package');
      await mkdir(pkgDir, { recursive: true });
      await writeFile(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'example.fhir', version: '1.0.0' }));
      const sdFile = path.join(pkgDir, 'StructureDefinition-p.json');
      await writeFile(sdFile, JSON.stringify({
        resourceType: 'StructureDefinition',
        url: 'http://example.org/Profile/cached',
      }));
      vi.stubEnv('RECORDS_PERSIST_PROFILE_INDEX', 'true');
      try {
        // Cold scan writes the persistent index.
        const firstProfiles = new Set<string>();
        await scanCacheDirectory(root, firstProfiles);
        expect(firstProfiles.has('http://example.org/Profile/cached')).toBe(true);
        await expect(loadFromPersistentIndex(root)).resolves.toEqual(new Set(['http://example.org/Profile/cached']));

        // Warm scan reuses the persisted index without rescanning package files.
        await rm(sdFile);
        const secondProfiles = new Set<string>();
        await scanCacheDirectory(root, secondProfiles);
        expect(secondProfiles.has('http://example.org/Profile/cached')).toBe(true);

        // Manifest change invalidates and refreshes the persisted index.
        await writeFile(sdFile, JSON.stringify({
          resourceType: 'StructureDefinition',
          url: 'http://example.org/Profile/refreshed',
        }));
        await writeFile(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'example.fhir', version: '1.0.0', description: 'v2' }));
        const thirdProfiles = new Set<string>();
        await scanCacheDirectory(root, thirdProfiles);
        expect(thirdProfiles.has('http://example.org/Profile/refreshed')).toBe(true);
        await expect(loadFromPersistentIndex(root)).resolves.toEqual(new Set(['http://example.org/Profile/refreshed']));

        // Pinned scans never overwrite the general persistent index.
        const writeSpy = vi.spyOn(fs, 'writeFile');
        await scanCacheDirectory(root, new Set(), { packageVersionPins: { 'example.fhir': '1.0.0' } });
        expect(writeSpy).not.toHaveBeenCalled();

        // Read-only stores degrade gracefully without failing startup scan.
        await rm(path.join(root, 'sdloader-profile-index.json'));
        const readonlyError = Object.assign(new Error('read-only file system'), { code: 'EROFS' });
        writeSpy.mockRejectedValueOnce(readonlyError);
        const readOnlyProfiles = new Set<string>();
        await expect(scanCacheDirectory(root, readOnlyProfiles)).resolves.toBe(1);
        expect(readOnlyProfiles.has('http://example.org/Profile/refreshed')).toBe(true);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    async function createRoot(): Promise<string> {
      const root = await mkdtemp(path.join(tmpdir(), 'records-sd-index-'));
      tempDirs.push(root);
      return root;
    }
  });
});

describe("structure-definition-loader", () => {
  describe('StructureDefinitionLoader - Package Deduplication', () => {
    // Helper class to test private methods via reflection
    class TestableStructureDefinitionLoader {
      parsePackageName(packageName: string): { baseName: string; version: string } | null {
        const parts = packageName.split('#');
        if (parts.length === 2) {
          return { baseName: parts[0], version: parts[1] };
        }
        return { baseName: packageName, version: '0.0.0' };
      }

      compareVersions(v1: string, v2: string): number {
        if (v1 === v2) return 0;
        
        const cleanV1 = v1.split('-')[0];
        const cleanV2 = v2.split('-')[0];
        
        const parts1 = cleanV1.split('.').map(p => parseInt(p) || 0);
        const parts2 = cleanV2.split('.').map(p => parseInt(p) || 0);
        
        const maxLength = Math.max(parts1.length, parts2.length);
        for (let i = 0; i < maxLength; i++) {
          const p1 = parts1[i] || 0;
          const p2 = parts2[i] || 0;
          if (p1 !== p2) {
            return p1 - p2;
          }
        }
        
        if (v1.includes('-') && !v2.includes('-')) return -1;
        if (!v1.includes('-') && v2.includes('-')) return 1;
        
        return 0;
      }
    }

    let loader: TestableStructureDefinitionLoader;

    beforeEach(() => {
      loader = new TestableStructureDefinitionLoader();
    });

    describe('parsePackageName', () => {
      it('should parse package name with version', () => {
        const result = loader.parsePackageName('hl7.terminology.r4#6.5.0');
        expect(result).toEqual({
          baseName: 'hl7.terminology.r4',
          version: '6.5.0'
        });
      });

      it('should handle package name without version', () => {
        const result = loader.parsePackageName('hl7.terminology.r4');
        expect(result).toEqual({
          baseName: 'hl7.terminology.r4',
          version: '0.0.0'
        });
      });

      it('should handle complex package names', () => {
        const result = loader.parsePackageName('de.medizininformatikinitiative.kerndatensatz.meta#2025.0.1');
        expect(result).toEqual({
          baseName: 'de.medizininformatikinitiative.kerndatensatz.meta',
          version: '2025.0.1'
        });
      });
    });

    describe('compareVersions', () => {
      it('should identify identical versions', () => {
        expect(loader.compareVersions('1.0.0', '1.0.0')).toBe(0);
      });

      it('should compare major versions correctly', () => {
        expect(loader.compareVersions('2.0.0', '1.0.0')).toBeGreaterThan(0);
        expect(loader.compareVersions('1.0.0', '2.0.0')).toBeLessThan(0);
      });

      it('should compare minor versions correctly', () => {
        expect(loader.compareVersions('1.2.0', '1.1.0')).toBeGreaterThan(0);
        expect(loader.compareVersions('1.1.0', '1.2.0')).toBeLessThan(0);
      });

      it('should compare patch versions correctly', () => {
        expect(loader.compareVersions('1.0.2', '1.0.1')).toBeGreaterThan(0);
        expect(loader.compareVersions('1.0.1', '1.0.2')).toBeLessThan(0);
      });

      it('should handle different length version strings', () => {
        expect(loader.compareVersions('1.0', '1.0.0')).toBe(0);
        expect(loader.compareVersions('1.0.1', '1.0')).toBeGreaterThan(0);
      });

      it('should prefer stable over pre-release versions', () => {
        expect(loader.compareVersions('1.0.0', '1.0.0-ballot')).toBeGreaterThan(0);
        expect(loader.compareVersions('1.0.0-ballot', '1.0.0')).toBeLessThan(0);
      });

      it('should handle pre-release version comparisons', () => {
        // Same base version with different pre-release tags are considered equal
        expect(loader.compareVersions('1.0.0-ballot', '1.0.0-snapshot')).toBe(0);
        // But different base versions should still compare correctly
        expect(loader.compareVersions('1.1.0-ballot', '1.0.0-snapshot')).toBeGreaterThan(0);
      });

      it('should correctly order real FHIR package versions', () => {
        const versions = ['5.0.0', '5.5.0', '6.0.2', '6.1.0', '6.2.0', '6.4.0', '6.5.0'];
        const sorted = [...versions].sort((a, b) => loader.compareVersions(b, a));
        expect(sorted[0]).toBe('6.5.0'); // Latest should be first
        expect(sorted[sorted.length - 1]).toBe('5.0.0'); // Oldest should be last
      });

      it('should handle hl7.terminology.r4 version progression', () => {
        // Real versions from startup logs
        expect(loader.compareVersions('6.5.0', '6.4.0')).toBeGreaterThan(0);
        expect(loader.compareVersions('6.4.0', '6.2.0')).toBeGreaterThan(0);
        expect(loader.compareVersions('6.2.0', '6.1.0')).toBeGreaterThan(0);
        expect(loader.compareVersions('6.1.0', '6.0.2')).toBeGreaterThan(0);
        expect(loader.compareVersions('6.0.2', '5.5.0')).toBeGreaterThan(0);
        expect(loader.compareVersions('5.5.0', '5.0.0')).toBeGreaterThan(0);
      });
    });

    describe('version deduplication logic', () => {
      it('should select latest version from duplicates', () => {
        const packages = [
          { name: 'hl7.terminology.r4#5.0.0', version: '5.0.0' },
          { name: 'hl7.terminology.r4#6.5.0', version: '6.5.0' },
          { name: 'hl7.terminology.r4#6.1.0', version: '6.1.0' },
        ];

        // Sort descending (latest first)
        packages.sort((a, b) => loader.compareVersions(b.version, a.version));
        
        expect(packages[0].name).toBe('hl7.terminology.r4#6.5.0');
        expect(packages[packages.length - 1].name).toBe('hl7.terminology.r4#5.0.0');
      });

      it('should handle mixed stable and pre-release versions', () => {
        const packages = [
          { name: 'hl7.fhir.uv.ips#1.1.0', version: '1.1.0' },
          { name: 'hl7.fhir.uv.ips#2.0.0-ballot', version: '2.0.0-ballot' },
        ];

        packages.sort((a, b) => loader.compareVersions(b.version, a.version));
        
        // 2.0.0-ballot should be considered newer than 1.1.0
        expect(packages[0].name).toBe('hl7.fhir.uv.ips#2.0.0-ballot');
      });
    });

    describe('deduplication integration', () => {
      it('should reduce package count for duplicate versions', () => {
        // Simulate the actual package list from startup logs
        const packageVersions = new Map<string, Array<{ name: string; version: string }>>();
        
        // Add real duplicates from logs
        packageVersions.set('hl7.terminology.r4', [
          { name: 'hl7.terminology.r4#5.0.0', version: '5.0.0' },
          { name: 'hl7.terminology.r4#5.5.0', version: '5.5.0' },
          { name: 'hl7.terminology.r4#6.0.2', version: '6.0.2' },
          { name: 'hl7.terminology.r4#6.1.0', version: '6.1.0' },
          { name: 'hl7.terminology.r4#6.2.0', version: '6.2.0' },
          { name: 'hl7.terminology.r4#6.4.0', version: '6.4.0' },
          { name: 'hl7.terminology.r4#6.5.0', version: '6.5.0' },
        ]);

        packageVersions.set('hl7.fhir.uv.ips', [
          { name: 'hl7.fhir.uv.ips#1.1.0', version: '1.1.0' },
          { name: 'hl7.fhir.uv.ips#2.0.0-ballot', version: '2.0.0-ballot' },
        ]);

        // Apply deduplication logic
        const packagesToScan: string[] = [];
        const skippedPackages: string[] = [];
        const deduplicateEnabled = true;

        for (const [_baseName, versions] of packageVersions.entries()) {
          if (deduplicateEnabled && versions.length > 1) {
            versions.sort((a, b) => loader.compareVersions(b.version, a.version));
            const latest = versions[0];
            packagesToScan.push(latest.name);
            
            for (let i = 1; i < versions.length; i++) {
              skippedPackages.push(versions[i].name);
            }
          } else {
            packagesToScan.push(...versions.map(v => v.name));
          }
        }

        // Assertions
        expect(packagesToScan).toHaveLength(2); // One per package family
        expect(skippedPackages).toHaveLength(7); // 6 older hl7.terminology.r4 + 1 older ips
        expect(packagesToScan).toContain('hl7.terminology.r4#6.5.0');
        expect(packagesToScan).toContain('hl7.fhir.uv.ips#2.0.0-ballot');
        expect(skippedPackages).toContain('hl7.terminology.r4#5.0.0');
      });

      it('should not skip packages when deduplication is disabled', () => {
        const packageVersions = new Map<string, Array<{ name: string; version: string }>>();
        
        packageVersions.set('hl7.terminology.r4', [
          { name: 'hl7.terminology.r4#6.4.0', version: '6.4.0' },
          { name: 'hl7.terminology.r4#6.5.0', version: '6.5.0' },
        ]);

        const packagesToScan: string[] = [];
        const deduplicateEnabled = false; // DISABLED

        for (const [_baseName, versions] of packageVersions.entries()) {
          if (deduplicateEnabled && versions.length > 1) {
            versions.sort((a, b) => loader.compareVersions(b.version, a.version));
            packagesToScan.push(versions[0].name);
          } else {
            packagesToScan.push(...versions.map(v => v.name));
          }
        }

        expect(packagesToScan).toHaveLength(2); // Both versions included
        expect(packagesToScan).toContain('hl7.terminology.r4#6.4.0');
        expect(packagesToScan).toContain('hl7.terminology.r4#6.5.0');
      });
    });
  });
});

describe("structure-definition-loader-download-authority", () => {
  const CANONICAL = 'https://example.test/fhir/StructureDefinition/extension';
  const PACKAGE = 'example.extensions';
  const VERSION = '1.0.0';
  const BASE_PROFILE: StructureDefinition = {
    resourceType: 'StructureDefinition', url: 'http://hl7.org/fhir/StructureDefinition/Patient',
    name: 'Patient', status: 'active', kind: 'resource', abstract: false, type: 'Patient',
    fhirVersion: '4.0.1', snapshot: { element: [{ id: 'Patient', path: 'Patient' }] },
  };
  const EXTENSION_PROFILE: StructureDefinition = {
    resourceType: 'StructureDefinition', id: 'example-extension', url: CANONICAL, version: VERSION,
    name: 'ExampleExtension', status: 'active', kind: 'complex-type', abstract: false, type: 'Extension',
    fhirVersion: '4.0.1', context: [{ type: 'element', expression: 'Patient' }],
    snapshot: { element: [{ id: 'Extension', path: 'Extension' }] },
  };

  const stores: string[] = [];
  beforeEach(() => setProfileSource({}));
  afterEach(async () => {
    setProfileSource({});
    clearCanonicalPinCaches();
    vi.restoreAllMocks();
    await Promise.all(stores.splice(0).map(store => rm(store, { recursive: true, force: true })));
  });

  async function packageArchive(manifestName = PACKAGE, includeDefinition = true): Promise<Buffer> {
    const pack = tarStream.pack();
    const chunks: Buffer[] = [];
    const complete = new Promise<Buffer>((resolve, reject) => {
      pack.on('data', (chunk: Buffer) => chunks.push(chunk));
      pack.on('end', () => resolve(gzipSync(Buffer.concat(chunks))));
      pack.on('error', reject);
    });
    pack.entry({ name: 'package/package.json' }, JSON.stringify({
      name: manifestName, version: VERSION, fhirVersions: ['4.0.1'],
    }));
    if (includeDefinition) {
      pack.entry({ name: 'package/StructureDefinition-example-extension.json' }, JSON.stringify(EXTENSION_PROFILE));
      pack.entry({ name: 'package/.index.json' }, JSON.stringify({ 'index-version': 2, files: [{
        filename: 'StructureDefinition-example-extension.json', resourceType: 'StructureDefinition',
        url: CANONICAL, version: VERSION,
      }] }));
    }
    pack.finalize();
    return complete;
  }

  async function harness() {
    const store = await mkdtemp(path.join(tmpdir(), 'records-download-authority-'));
    stores.push(store);
    const registry = new PackageRegistryClient();
    const detect = vi.spyOn(registry, 'detectPackageForProfile').mockResolvedValue(PACKAGE);
    vi.spyOn(registry, 'getPackageInfo').mockResolvedValue({
      packageId: PACKAGE, version: VERSION, tarballUrl: 'https://example.test/package.tgz',
    });
    const download = vi.spyOn(registry, 'downloadPackageTarball').mockResolvedValue(await packageArchive());
    const downloader = new PackageDownloader(store, registry);
    const loader = new StructureDefinitionLoader(store, store, {
      autoDownload: true, prewarmProfileSource: false, allowedPackages: [PACKAGE],
      profileSourcesConfig: { simplifier: false, packageRegistry: true },
      registryClient: registry, packageDownloader: downloader,
    });
    await loader.waitForInitialization();
    const resolver = new ExtensionUrlResolver(loader);
    return { loader, resolver, detect, download };
  }

  function extensionIssues(resolver: ExtensionUrlResolver, key: 'extension' | 'modifierExtension',
    extension: Record<string, unknown> = { url: CANONICAL, valueString: 'value' }) {
    const context: ExtensionValidationContext = {
      resource: { resourceType: 'Patient', [key]: [extension] }, profileSD: BASE_PROFILE,
      strictMode: false, fhirVersion: 'R4', profileUrl: BASE_PROFILE.url, getValueAtPath: () => undefined,
    };
    return validateUniversalExtensionRules({
      extension, extensionType: key, path: `Patient.${key}[0]`, knownUrls: new Set(), context,
      visited: new Set(), depth: 0, maxNestedExtensionDepth: 0,
      resolveExtensionUrl: (url, family) => resolver.resolveKnown(url, family, BASE_PROFILE),
      getDeclaredContexts: (url, family) => resolver.getDeclaredContexts(url, family, BASE_PROFILE),
      site: { resourceType: 'Patient', elementPath: 'Patient', attachment: 'resource-root' },
    });
  }

  function expectIncomplete(issues: Awaited<ReturnType<typeof extensionIssues>>) {
    expect(issues.some(issue => issue.code === 'profile-extension-not-found')).toBe(false);
    expect(issues).toContainEqual(expect.objectContaining({
      code: 'profile-reference-unavailable', severity: 'information',
      details: expect.objectContaining({ canonical: CANONICAL, cause: 'auto-download-source-unavailable',
        validationComplete: false, validationStatus: 'incomplete' }),
    }));
  }

  describe('referenced extension authority through actual auto-download fallback', () => {
    it.each(['extension', 'modifierExtension'] as const)('keeps a rejected package manifest incomplete for %s', async key => {
      const h = await harness();
      h.download.mockResolvedValue(await packageArchive('foreign.extensions'));

      expectIncomplete(await extensionIssues(h.resolver, key));
      expect(h.download).toHaveBeenCalled();
      await expect(h.loader.loadProfile(CANONICAL, 'R4')).resolves.toBeNull();
    });

    it('retains transport failure and independently invalid extension structure', async () => {
      const h = await harness();
      h.download.mockRejectedValue(new Error('private upstream response'));
      const issues = await extensionIssues(h.resolver, 'modifierExtension', { url: CANONICAL });

      expectIncomplete(issues);
      expect(issues).toContainEqual(expect.objectContaining({ code: 'profile-extension-no-value', severity: 'error' }));
      expect(JSON.stringify(issues)).not.toContain('private upstream response');
    });

    it('retains external source failure through the same reference fallback', async () => {
      const h = await harness();
      h.loader.setProfileSourcesConfig({ simplifier: true, packageRegistry: false });
      const fetchExternalProfile = vi.fn().mockRejectedValue(new Error('external source unavailable'));
      setProfileSource({ fetchExternalProfile });

      expectIncomplete(await extensionIssues(h.resolver, 'extension'));
      expect(fetchExternalProfile).toHaveBeenCalled();
      expect(h.download).not.toHaveBeenCalled();
    });

    it('does not negative-cache a failed installation and resolves a succeeding retry', async () => {
      const h = await harness();
      h.download.mockResolvedValueOnce(await packageArchive('foreign.extensions'));

      await expect(h.loader.loadReferencedProfile(CANONICAL, BASE_PROFILE, 'R4'))
        .rejects.toBeInstanceOf(ProfileReferenceUnavailableError);
      await expect(h.resolver.resolveKnown(CANONICAL, 'R4', BASE_PROFILE)).resolves.toBe('resolvable');
      expect(h.download).toHaveBeenCalledTimes(2);
    });

    it.each(['extension', 'modifierExtension'] as const)('accepts an installed available definition for %s', async key => {
      const h = await harness();
      const issues = await extensionIssues(h.resolver, key);

      expect(issues).toEqual([]);
      expect(h.download).toHaveBeenCalledTimes(1);
      await expect(h.loader.loadReferencedProfile(CANONICAL, BASE_PROFILE, 'R4')).resolves.toMatchObject({ url: CANONICAL });
    });

    it.each(['extension', 'modifierExtension'] as const)('keeps a definitive registry miss as an unresolved %s', async key => {
      const h = await harness();
      h.detect.mockResolvedValue(null);
      const issues = await extensionIssues(h.resolver, key);

      expect(issues).toEqual([expect.objectContaining({ code: 'profile-extension-not-found', severity: 'error' })]);
      expect(h.download).not.toHaveBeenCalled();
    });

    it('keeps an installed package without the requested definition as a definitive miss', async () => {
      const h = await harness();
      h.download.mockResolvedValue(await packageArchive(PACKAGE, false));

      const issues = await extensionIssues(h.resolver, 'modifierExtension');
      expect(issues).toEqual([expect.objectContaining({ code: 'profile-extension-not-found', severity: 'error' })]);
      expect(h.download).toHaveBeenCalledTimes(1);
    });

    it('does not let a concurrent legacy null erase a shared download failure', async () => {
      const h = await harness();
      let releaseDownload!: () => void;
      const blockedDownload = new Promise<void>(resolve => { releaseDownload = resolve; });
      h.download.mockImplementation(async () => {
        await blockedDownload;
        throw new Error('offline');
      });
      const legacy = h.loader.loadProfile(CANONICAL, 'R4');
      const reference = h.loader.loadReferencedProfile(CANONICAL, BASE_PROFILE, 'R4');
      const referenceResult = expect(reference).rejects.toBeInstanceOf(ProfileReferenceUnavailableError);
      await vi.waitFor(() => expect(h.download).toHaveBeenCalledTimes(1));
      releaseDownload();

      await expect(legacy).resolves.toBeNull();
      await referenceResult;
      expect(h.download).toHaveBeenCalledTimes(1);
    });
  });
});

describe("structure-definition-loader-ig-package", () => {
  describe('StructureDefinitionLoader manual IG packages', () => {
    const tempDirs: string[] = [];

    afterEach(async () => {
      await Promise.all(tempDirs.map(dir => rm(dir, { recursive: true, force: true })));
      tempDirs.length = 0;
    });

    it('keeps the manually selected package version active after a cache eviction', async () => {
      const cacheRoot = await mkdtemp(path.join(tmpdir(), 'records-loader-ig-'));
      tempDirs.push(cacheRoot);
      const canonical = 'http://example.org/fhir/StructureDefinition/example-patient';
      await writePackage(cacheRoot, 'example.fhir', '1.0.0', canonical, '1.0.0');
      await writePackage(cacheRoot, 'example.fhir', '2.0.0', canonical, '2.0.0');
      const loader = new StructureDefinitionLoader(cacheRoot, null, {
        autoDownload: false,
        prewarmProfileSource: false,
      });
      await loader.waitForInitialization();

      await loader.loadIGPackage('example.fhir', '1.0.0');
      await expect(loader.loadProfile(canonical, 'R4')).resolves.toMatchObject({
        url: canonical,
        version: '1.0.0',
      });

      loader.clearCache();
      await expect(loader.loadProfile(canonical, 'R4')).resolves.toMatchObject({
        url: canonical,
        version: '1.0.0',
      });
    });

    it('remembers the package a manually loaded profile came from', async () => {
      const cacheRoot = await mkdtemp(path.join(tmpdir(), 'records-loader-ig-'));
      tempDirs.push(cacheRoot);
      const canonical = 'http://example.org/fhir/StructureDefinition/example-patient';
      await writePackage(cacheRoot, 'example.fhir', '1.0.0', canonical, '1.0.0');
      const loader = new StructureDefinitionLoader(cacheRoot, null, {
        autoDownload: false,
        prewarmProfileSource: false,
      });
      await loader.waitForInitialization();

      await loader.loadIGPackage('example.fhir', '1.0.0');

      const resolved = await loader.loadProfile(canonical, 'R4');
      expect(lookupProfilePackageProvenance(resolved!)).toEqual({ name: 'example.fhir', version: '1.0.0' });
    });
  });

  async function writePackage(
    cacheRoot: string,
    packageId: string,
    packageVersion: string,
    canonical: string,
    profileVersion: string,
  ): Promise<void> {
    const packageDir = path.join(cacheRoot, `${packageId}#${packageVersion}`, 'package');
    await mkdir(packageDir, { recursive: true });
    await writeFile(
      path.join(packageDir, 'package.json'),
      JSON.stringify({ name: packageId, version: packageVersion, fhirVersions: ['4.0.1'] }),
    );
    await writeFile(
      path.join(packageDir, 'StructureDefinition-example.json'),
      JSON.stringify({
        resourceType: 'StructureDefinition',
        id: 'example-patient',
        url: canonical,
        version: profileVersion,
        fhirVersion: '4.0.1',
        type: 'Patient',
        kind: 'resource',
        derivation: 'constraint',
        snapshot: { element: [] },
      }),
    );
  }
});

describe("structure-definition-loader-policy", () => {
  describe('StructureDefinitionLoader policy changes', () => {
    const tempDirs: string[] = [];

    afterEach(async () => {
      setProfileSource({});
      await Promise.all(tempDirs.map(dir => rm(dir, { recursive: true, force: true })));
      tempDirs.length = 0;
    });

    it('evicts a profile cached under the previous package version pin', async () => {
      const cacheRoot = await createRoot();
      const canonical = 'https://example.org/fhir/StructureDefinition/pinned-patient';
      await writePackage(cacheRoot, 'example.fhir', '1.0.0', profile(canonical, '1.0.0'));
      await writePackage(cacheRoot, 'example.fhir', '2.0.0', profile(canonical, '2.0.0'));
      const loader = createLoader(cacheRoot);
      await loader.waitForInitialization();

      await expect(loader.loadProfile(canonical)).resolves.toMatchObject({ version: '2.0.0' });
      loader.setPackageVersionPins({ 'example.fhir': '1.0.0' });

      await expect(loader.loadProfile(canonical)).resolves.toMatchObject({ version: '1.0.0' });
    });

    it('evicts a core profile cached under the previous release selection', async () => {
      const cacheRoot = await createRoot();
      const canonical = 'http://hl7.org/fhir/StructureDefinition/Patient';
      await writePackage(cacheRoot, 'hl7.fhir.r4.core', '4.0.1', profile(canonical, '4.0.1'));
      await writePackage(cacheRoot, 'hl7.fhir.r4b.core', '4.3.0', profile(canonical, '4.3.0'));
      const loader = createLoader(cacheRoot);
      await loader.waitForInitialization();
      loader.setPackageVersionPins({
        'hl7.fhir.r4.core': '4.0.1',
        'hl7.fhir.r4b.core': '4.3.0',
      });
      loader.setSelectedCorePackage('hl7.fhir.r4.core');

      await expect(loader.loadProfile(canonical)).resolves.toMatchObject({ version: '4.0.1' });
      loader.setSelectedCorePackage('hl7.fhir.r4b.core');

      expect(loader.getSelectedCorePackage()).toBe('hl7.fhir.r4b.core');
      await expect(loader.loadProfile(canonical)).resolves.toMatchObject({ version: '4.3.0' });
    });

    it('does not let an old in-flight lookup overwrite the new policy cache', async () => {
      const cacheRoot = await createRoot();
      const canonical = 'https://example.org/fhir/StructureDefinition/dynamic-patient';
      const oldProfile = profile(canonical, '2.0.0');
      const newProfile = profile(canonical, '1.0.0');
      let releaseOldLookup!: (value: StructureDefinition) => void;
      const oldLookup = new Promise<StructureDefinition>(resolve => {
        releaseOldLookup = resolve;
      });
      let calls = 0;
      setProfileSource({
        findByUrl: async () => {
          calls++;
          return calls === 1 ? oldLookup : newProfile;
        },
      });
      const loader = createLoader(cacheRoot);
      await loader.waitForInitialization();

      const firstLoad = loader.loadProfile(canonical);
      await vi.waitFor(() => expect(calls).toBe(1));
      loader.setPackageVersionPins({ 'example.fhir': '1.0.0' });
      await expect(loader.loadProfile(canonical)).resolves.toMatchObject({ version: '1.0.0' });

      releaseOldLookup(oldProfile);
      await expect(firstLoad).resolves.toMatchObject({ version: '2.0.0' });
      await expect(loader.loadProfile(canonical)).resolves.toMatchObject({ version: '1.0.0' });
      expect(calls).toBe(2);
    });

    it('does not let an in-flight lookup repopulate an explicitly cleared cache', async () => {
      const cacheRoot = await createRoot();
      const canonical = 'https://example.org/fhir/StructureDefinition/cleared-patient';
      const staleProfile = profile(canonical, '1.0.0');
      const freshProfile = profile(canonical, '2.0.0');
      let releaseStaleLookup!: () => void;
      const staleLookup = new Promise<StructureDefinition>(resolve => {
        releaseStaleLookup = () => resolve(staleProfile);
      });
      let calls = 0;
      setProfileSource({
        findByUrl: async () => {
          calls++;
          return calls === 1 ? staleLookup : freshProfile;
        },
      });
      const loader = createLoader(cacheRoot);
      await loader.waitForInitialization();

      const firstLoad = loader.loadProfile(canonical);
      await vi.waitFor(() => expect(calls).toBe(1));
      loader.clearCache();
      await expect(loader.loadProfile(canonical)).resolves.toMatchObject({ version: '2.0.0' });

      releaseStaleLookup();
      await expect(firstLoad).resolves.toMatchObject({ version: '1.0.0' });
      await expect(loader.loadProfile(canonical)).resolves.toMatchObject({ version: '2.0.0' });
      expect(calls).toBe(2);
    });

    it('defensively copies mutable allowlist and canonical pin inputs', async () => {
      const cacheRoot = await createRoot();
      const loader = createLoader(cacheRoot);
      await loader.waitForInitialization();
      const allowedPackages = ['example.fhir'];
      const pinnedCanonicals = new Map([
        ['https://example.org/fhir/StructureDefinition/patient', 'https://example.org/fhir/StructureDefinition/patient|1.0.0'],
      ]);

      loader.setAllowedPackages(allowedPackages);
      loader.setPinnedCanonicals(pinnedCanonicals);
      const fingerprint = loader.getPinnedCanonicalFingerprint();
      allowedPackages.push('attacker.injected');
      pinnedCanonicals.set(
        'https://example.org/fhir/StructureDefinition/observation',
        'https://example.org/fhir/StructureDefinition/observation|9.9.9',
      );

      expect(loader.getAllowedPackages()).toEqual(['example.fhir']);
      expect(loader.getPinnedCanonicalCount()).toBe(1);
      expect(loader.getPinnedCanonicalFingerprint()).toEqual(fingerprint);
    });

    it('retains initiating tenant/settings for an in-flight reference and isolates host mutations', async () => {
      const loader = createLoader(await createRoot());
      await loader.waitForInitialization();
      const canonical = 'https://example.org/fhir/StructureDefinition/scoped-patient';
      let releaseOld!: () => void;
      const oldGate = new Promise<void>(resolve => { releaseOld = resolve; });
      setProfileSource({ resolveProfile: async (_url, _version, settings, context) => {
        if (context?.organizationId === 7) await oldGate;
        const selected = profile(canonical, String(settings!.performance.batchSize));
        settings!.performance.batchSize = 999;
        return selected;
      } });
      const originalSettings = structuredClone(DEFAULT_VALIDATION_SETTINGS_R4);
      originalSettings.performance.batchSize = 10;
      const originalContext = { organizationId: 7 };
      loader.setProfileResolutionContext(originalContext, originalSettings);
      const pending = createValidationDependencySnapshot().run(() => loader.loadReferencedProfile(canonical, null));
      originalContext.organizationId = 99;
      originalSettings.performance.batchSize = 99;
      const nextSettings = structuredClone(DEFAULT_VALIDATION_SETTINGS_R4);
      nextSettings.performance.batchSize = 20;
      loader.setProfileResolutionContext({ organizationId: 8 }, nextSettings);
      await expect(loader.loadReferencedProfile(canonical, null)).resolves.toMatchObject({ version: '20' });
      releaseOld();
      await expect(pending).resolves.toMatchObject({ version: '10' });
      loader.clearCache();
      await expect(loader.loadReferencedProfile(canonical, null)).resolves.toMatchObject({ version: '20' });
    });

    async function createRoot(): Promise<string> {
      const root = await mkdtemp(path.join(tmpdir(), 'records-loader-policy-'));
      tempDirs.push(root);
      return root;
    }
  });

  function createLoader(cacheRoot: string): StructureDefinitionLoader {
    return new StructureDefinitionLoader(cacheRoot, null, {
      autoDownload: false,
      prewarmProfileSource: false,
    });
  }

  function profile(canonical: string, version: string): StructureDefinition {
    return {
      resourceType: 'StructureDefinition',
      id: 'pinned-patient',
      url: canonical,
      version,
      fhirVersion: '4.0.1',
      type: 'Patient',
      kind: 'resource',
      derivation: 'constraint',
      snapshot: { element: [] },
    };
  }

  async function writePackage(
    cacheRoot: string,
    packageId: string,
    version: string,
    structureDefinition: StructureDefinition,
  ): Promise<void> {
    const packageDir = path.join(cacheRoot, `${packageId}#${version}`, 'package');
    await mkdir(packageDir, { recursive: true });
    await writeFile(
      path.join(packageDir, 'package.json'),
      JSON.stringify({ name: packageId, version, fhirVersions: ['4.0.1'] }),
    );
    await writeFile(
      path.join(packageDir, 'StructureDefinition-pinned-patient.json'),
      JSON.stringify(structureDefinition),
    );
  }
});

describe("structure-definition-loader-reference-pins", () => {
  const SOURCE = 'http://example.org/source/StructureDefinition/referrer';
  const TARGET = 'http://example.org/target/StructureDefinition/observation';

  describe('StructureDefinitionLoader profile references', () => {
    const tempDirs: string[] = [];

    afterEach(async () => {
      clearCanonicalPinCaches();
      await Promise.all(tempDirs.map(dir => rm(dir, { recursive: true, force: true })));
      tempDirs.length = 0;
    });

    // The referrer's package depends on target 1.0.0; 2.0.0 is the newest.
    async function loaderOverStore(options: { declaredTargetShipsFile: boolean }) {
      const store = await mkdtemp(path.join(tmpdir(), 'records-loader-reference-pins-'));
      tempDirs.push(store);
      await writePackage(store, 'example.source', '1.0.0', { 'example.target': '1.0.0' }, {
        url: SOURCE, version: '1.0.0', type: 'Patient',
      });
      await writePackage(store, 'example.target', '1.0.0', {}, {
        url: TARGET, version: '1.0.0', type: 'Observation',
      }, { withFile: options.declaredTargetShipsFile });
      await writePackage(store, 'example.target', '2.0.0', {}, {
        url: TARGET, version: '2.0.0', type: 'Observation',
      });
      const loader = new StructureDefinitionLoader(store, null, { autoDownload: false, prewarmProfileSource: false });
      await loader.waitForInitialization();
      // Reading the referrer from the store records the package it came from.
      const sourceProfile = await loader.loadProfile(SOURCE, 'R4');
      expect(sourceProfile).toMatchObject({ version: '1.0.0' });
      if (!sourceProfile) throw new Error('Fixture source unavailable');
      return { loader, sourceProfile, store };
    }

    it('hands a referenced canonical on at the release the referrer depends on', async () => {
      const { loader, sourceProfile } = await loaderOverStore({ declaredTargetShipsFile: true });

      await expect(loader.referencedProfileUrl(TARGET, sourceProfile, 'R4')).resolves.toBe(`${TARGET}|1.0.0`);
    });

    it('uses a workspace package version for direct lookup and the authored edition for references without an EHDS module', async () => {
      const { store, sourceProfile } = await loaderOverStore({ declaredTargetShipsFile: true });
      const loader = new StructureDefinitionLoader(store, null, {
        packageVersionPins: { 'example.target': '2.0.0' },
        profileRootPackagePins: ['example.target'],
        autoDownload: false, prewarmProfileSource: false,
      });
      await loader.waitForInitialization();
      await expect(loader.loadProfile(TARGET, 'R4')).resolves.toMatchObject({ version: '2.0.0' });
      await expect(loader.loadReferencedProfile(TARGET, sourceProfile, 'R4')).resolves.toMatchObject({ version: '1.0.0' });
      await expect(loader.pinProfileReference(TARGET, sourceProfile, 'R4')).resolves.toBe(`${TARGET}|1.0.0`);
    });

    it('keeps package authority when a host and SDK address the same store through different root aliases', async () => {
      const { sourceProfile, store } = await loaderOverStore({ declaredTargetShipsFile: true });
      const aliases = await mkdtemp(path.join(tmpdir(), 'records-profile-store-alias-'));
      tempDirs.push(aliases);
      const alias = path.join(aliases, 'bundled');
      await symlink(store, alias, 'dir');
      const loader = new StructureDefinitionLoader(alias, null, { autoDownload: false, prewarmProfileSource: false });
      await loader.waitForInitialization();
      await expect(loader.loadReferencedProfile(TARGET, sourceProfile, 'R4'))
        .resolves.toMatchObject({ url: TARGET, version: '1.0.0' });
    });

    it('retains an unavailable indexed file instead of handing a foreign canonical on', async () => {
      const { loader, sourceProfile } = await loaderOverStore({ declaredTargetShipsFile: false });

      await expect(loader.referencedProfileUrl(TARGET, sourceProfile, 'R4')).rejects.toMatchObject({ name: 'ProfileReferenceUnavailableError', receipt: { cause: 'resource-unreadable' } });
    });

    it('does not inspect unrelated referrer content when loading its dependency-pinned target', async () => {
      const { loader, sourceProfile } = await loaderOverStore({ declaredTargetShipsFile: true });
      Object.defineProperty(sourceProfile, 'description', { enumerable: true,
        get: () => { throw new Error('Unrelated referrer content must not be read'); } });

      await expect(loader.loadReferencedProfile(TARGET, sourceProfile, 'R4'))
        .resolves.toMatchObject({ url: TARGET, version: '1.0.0' });
    });

    it('reuses captured target authority when only large unrelated referrer content changes', async () => {
      const { loader, sourceProfile } = await loaderOverStore({ declaredTargetShipsFile: true });
      const snapshot = createValidationDependencySnapshot();
      sourceProfile.description = 'Synthetic referrer metadata'.repeat(20_000);
      await snapshot.run(async () => {
        const first = await loader.loadReferencedProfile(TARGET, sourceProfile, 'R4');
        expect(first?.version).toBe('1.0.0');
        const before = snapshot.evidence().profileCount;
        sourceProfile.description = 'Different synthetic referrer metadata'.repeat(20_000);
        first!.snapshot!.element[0].min = 9;
        const second = await loader.loadReferencedProfile(TARGET, sourceProfile, 'R4');
        expect(second?.version).toBe('1.0.0');
        expect(second?.snapshot?.element[0].min).not.toBe(9);
        expect(snapshot.evidence().profileCount).toBe(before);
      });
      expect(snapshot.evidence().status).toBe('captured');
    });

    it('captures issued referrer identity before a caller mutates it during the asynchronous lookup', async () => {
      const { loader, sourceProfile } = await loaderOverStore({ declaredTargetShipsFile: true });
      const pending = loader.loadReferencedProfile(TARGET, sourceProfile, 'R4');
      sourceProfile.url = 'http://example.org/changed/StructureDefinition/referrer';
      sourceProfile.version = 'changed';

      await expect(pending).resolves.toMatchObject({ url: TARGET, version: '1.0.0' });
    });

    it('knows the resource type of a profile loaded only at its pinned release', async () => {
      const { loader, sourceProfile } = await loaderOverStore({ declaredTargetShipsFile: true });

      await expect(loader.loadReferencedProfile(TARGET, sourceProfile, 'R4')).resolves.toMatchObject({ version: '1.0.0' });
      expect(loader.getBaseResourceType(TARGET)).toBe('Observation');
    });

    it('negative-caches definitive null misses when retainUnavailableFailures is true without caching ProfileReferenceUnavailableError', async () => {
      const store = await mkdtemp(path.join(tmpdir(), 'records-sd-retain-neg-'));
      tempDirs.push(store);
      const findProfile = vi.fn().mockResolvedValue(null);
      setProfileSource({ findByUrl: findProfile });

      const missingUrl = 'https://fhir.de/StructureDefinition/definitely-absent';
      const missingProfileCache = new BoundedLruCache<string, number>(64);
      const baseCtx = (): LoadProfileContext => ({
        availableProfiles: new Set<string>(),
        packageSources: [store],
        cache: new Map<string, StructureDefinition>(),
        profileLoadPromises: new Map<string, Promise<StructureDefinition | null>>(),
        autoDownload: false,
        registryClient: { detectPackageForProfile: vi.fn().mockResolvedValue(null) } as unknown as PackageRegistryClient,
        packageDownloader: { downloadAndInstall: vi.fn() } as unknown as PackageDownloader,
        allowedPackages: [],
        packageVersionPins: {},
        profileSourcesConfig: { simplifier: false, packageRegistry: false },
        resolvePinnedCanonical: url => url,
        autoDownloadState: new AutoDownloadState(),
        missingProfileCache,
        retainUnavailableFailures: true,
      });

      // Definitive miss with retainUnavailableFailures: true is negative-cached.
      const ctx = baseCtx();
      await expect(loadProfile(ctx, missingUrl, 'R4')).resolves.toBeNull();
      await expect(loadProfile(ctx, missingUrl, 'R4')).resolves.toBeNull();
      expect(findProfile).toHaveBeenCalledTimes(1);

      // Separate retain:0 key does not borrow the retain:1 negative cache entry.
      await expect(loadProfile({ ...ctx, retainUnavailableFailures: false }, missingUrl, 'R4')).resolves.toBeNull();
      expect(findProfile).toHaveBeenCalledTimes(2);

      // Transient download failure throwing ProfileReferenceUnavailableError is NOT negative-cached.
      const transientUrl = 'https://fhir.de/StructureDefinition/transient-unavailable';
      const downloadAndInstall = vi.fn()
        .mockRejectedValueOnce(new Error('registry timeout'))
        .mockRejectedValueOnce(new Error('registry timeout again'));
      const transientCtx: LoadProfileContext = {
        ...baseCtx(),
        autoDownload: true,
        allowedPackages: ['example.transient'],
        profileSourcesConfig: { simplifier: false, packageRegistry: true },
        registryClient: { detectPackageForProfile: vi.fn().mockResolvedValue('example.transient') } as unknown as PackageRegistryClient,
        packageDownloader: { downloadAndInstall } as unknown as PackageDownloader,
      };
      await expect(loadProfile(transientCtx, transientUrl, 'R4')).rejects.toBeInstanceOf(ProfileReferenceUnavailableError);
      await expect(loadProfile(transientCtx, transientUrl, 'R4')).rejects.toBeInstanceOf(ProfileReferenceUnavailableError);
      expect(downloadAndInstall).toHaveBeenCalledTimes(2);
    });
  });

  async function writePackage(
    store: string,
    name: string,
    version: string,
    dependencies: Record<string, string>,
    profile: { url: string; version: string; type: string },
    options: { withFile?: boolean } = {},
  ): Promise<void> {
    const packageDir = path.join(store, `${name}#${version}`, 'package');
    await mkdir(packageDir, { recursive: true });
    await writeFile(path.join(packageDir, 'package.json'), JSON.stringify({
      name,
      version,
      fhirVersions: ['4.0.1'],
      dependencies: { 'hl7.fhir.r4.core': '4.0.1', ...dependencies },
    }));
    const filename = 'StructureDefinition-profile.json';
    await writeFile(path.join(packageDir, '.index.json'), JSON.stringify({
      'index-version': 2,
      files: [{ filename, resourceType: 'StructureDefinition', url: profile.url, version: profile.version }],
    }));
    if (options.withFile === false) return;
    await writeFile(path.join(packageDir, filename), JSON.stringify({
      resourceType: 'StructureDefinition',
      id: `${name}-profile`,
      url: profile.url,
      version: profile.version,
      fhirVersion: '4.0.1',
      type: profile.type,
      kind: 'resource',
      derivation: 'constraint',
      snapshot: { element: [{ id: profile.type, path: profile.type }] },
    }));
  }
});
