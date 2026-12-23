import { promises as fsPromises } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { observePackageFileReads } from './fixtures/package-file-read-observer';
import { clearPersistedDirectoryCanonicalsCacheForTesting, flushPersistedDirectoryCanonicals, invalidatePersistedDirectoryCanonicals, readPersistedDirectoryCanonicals, recordPersistedDirectoryCanonicals } from '../sd-loader-bundled-path';
import { isPackageAllowed, isRelevantPackage, loadFromLocalCache, loadProfilesBatchWithCache, parseAllowedPackages, sanitizeProfile, warmUpProfilesFromDatabase } from '../sd-loader-filesystem';
import { checkDatabaseCache, loadExampleFolderProfile, loadProfile, type LoadProfileContext } from '../sd-loader-load';
import { selectPackageVersions } from '../sd-loader-package-profile-reader';
import { clearSharedPackageProfileIndexCaches, PackageProfileIndexCache, scanCacheDirectory, scanPackageDirectory, selectExactProfile, selectUnversionedCandidate, type IndexedProfile, type PackageProfileIndex } from '../sd-loader-package-scanner';
import { createProfileIndexWriter } from '../sd-loader-persistent-index';
import { fingerprintPinnedCanonicals } from '../sd-loader-policy-state';
import { clearExternalProfiles, storeExternalProfile, StructureDefinitionLoader } from '../structure-definition-loader';
import { normalizeKnownStructureDefinitionCanonicalUrl, normalizeVersionedCoreStructureDefinitionUrl, urlMatchesRequestedFhirVersion, type StructureDefinition } from '../structure-definition-types';
import { logger } from '../../logger';
import { resetPackageStoreDiagnostics } from '../../package/canonical-pin-store';
import { setProfileSource } from '../../persistence';

describe("sd-loader-cache-version", () => {
  const CORE_URL = 'http://hl7.org/fhir/StructureDefinition/MedicationRequest';
  const PROFILE_URL = 'http://example.org/fhir/StructureDefinition/PatientProfile';
  const US_CORE_COVERAGE_URL = 'http://hl7.org/fhir/us/core/StructureDefinition/us-core-coverage';
  const US_CORE_COVERAGE_ALIAS_URL = 'http://hl7.org/fhir/us/core/StructureDefinition/us-core-Coverage';
  const CRD_DEVICE_REQUEST_URL = 'http://hl7.org/fhir/us/davinci-crd/StructureDefinition/profile-devicerequest';
  const CRD_DEVICE_REQUEST_R4_ALIAS_URL = 'http://hl7.org/fhir/us/davinci-crd/R4/StructureDefinition/profile-devicerequest-r4';
  const CRD_DEVICE_REQUEST_LEGACY_ALIAS_URL = 'http://hl7.org/fhir/us/davinci-crd/StructureDefinition/profile-devicerequest-r4';
  const MII_MOLGEN_GENOMIC_STUDY_ANALYSIS_URL = 'https://www.medizininformatik-initiative.de/fhir/ext/modul-molgen/StructureDefinition/mii-pr-molgen-genomic-study-analysis';
  const MII_MOLGEN_GENOMIC_STUDY_ANALYSIS_ALIAS_URL = 'https://www.medizininformatik-initiative.de/fhir/ext/modul-molgen/StructureDefinition/genomic-study-analysis|2026.0.4';
  const MII_ICU_EXTRACORPOREAL_PROCEDURE_URL = 'https://www.medizininformatik-initiative.de/fhir/ext/modul-icu/StructureDefinition/mii-pr-icu-extrakorporales-verfahren';
  const MII_ICU_ECT_EXTRACORPOREAL_PROCEDURE_ALIAS_URL = 'https://www.medizininformatik-initiative.de/fhir/ext/modul-icu/StructureDefinition/mii-pr-icu-ect-extrakorporales-verfahren';
  const MII_MTB_IN_SITU_HYBRIDIZATION_URL = 'https://www.medizininformatik-initiative.de/fhir/ext/modul-mtb/StructureDefinition/mii-pr-mtb-insituhybridization';
  const MII_MTB_IN_SITU_HYBRIDIZATION_ALIAS_URL = 'https://www.medizininformatik-initiative.de/fhir/ext/modul-mtb/StructureDefinition/mii-pr-mtb-biomarker-insituhybridization|2026.0.1';
  const MII_MTB_MSI_URL = 'https://www.medizininformatik-initiative.de/fhir/ext/modul-mtb/StructureDefinition/mii-pr-mtb-msi';
  const MII_MTB_MSI_ALIAS_URL = 'https://www.medizininformatik-initiative.de/fhir/ext/modul-mtb/StructureDefinition/mii-pr-mtb-immunohistochemistry-msi';
  const MII_MTB_SYSTEMIC_THERAPY_MEDICATION_URL = 'https://www.medizininformatik-initiative.de/fhir/ext/modul-mtb/StructureDefinition/mii-pr-mtb-systemtherapie-medication-statement';
  const MII_MTB_SYSTEMIC_THERAPY_MEDICATION_ALIAS_URL = 'https://www.medizininformatik-initiative.de/fhir/ext/modul-mtb/StructureDefinition/mii-pr-mtb-systemische-therapie-medication-statement';

  function makeSd(id: string, fhirVersion: string): StructureDefinition {
    return {
      resourceType: 'StructureDefinition',
      id,
      url: CORE_URL,
      name: id,
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'MedicationRequest',
      fhirVersion,
      snapshot: {
        element: [{ id: 'MedicationRequest', path: 'MedicationRequest' }],
      },
    } as unknown as StructureDefinition;
  }

  function makeVersionedProfileSd(version: string): StructureDefinition {
    return {
      resourceType: 'StructureDefinition',
      id: `patient-profile-${version}`,
      url: PROFILE_URL,
      version,
      name: `PatientProfile${version.replace(/\W/g, '')}`,
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'Patient',
      baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Patient',
      derivation: 'constraint',
      fhirVersion: '4.0.1',
      snapshot: {
        element: [{ id: 'Patient', path: 'Patient' }],
      },
    } as unknown as StructureDefinition;
  }

  function makeUsCoreCoverageSd(): StructureDefinition {
    return {
      resourceType: 'StructureDefinition',
      id: 'us-core-coverage',
      url: US_CORE_COVERAGE_URL,
      version: '8.0.0',
      name: 'USCoreCoverageProfile',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'Coverage',
      baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Coverage',
      derivation: 'constraint',
      fhirVersion: '4.0.1',
      snapshot: {
        element: [{ id: 'Coverage', path: 'Coverage' }],
      },
    } as unknown as StructureDefinition;
  }

  function makeCrdDeviceRequestSd(): StructureDefinition {
    return {
      resourceType: 'StructureDefinition',
      id: 'profile-devicerequest',
      url: CRD_DEVICE_REQUEST_URL,
      version: '2.2.1',
      name: 'CRDDeviceRequestProfile',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'DeviceRequest',
      baseDefinition: 'http://hl7.org/fhir/StructureDefinition/DeviceRequest',
      derivation: 'constraint',
      fhirVersion: '4.0.1',
      snapshot: {
        element: [{ id: 'DeviceRequest', path: 'DeviceRequest' }],
      },
    } as unknown as StructureDefinition;
  }

  function makeProfileSd(
    id: string,
    url: string,
    version: string,
    type: string,
  ): StructureDefinition {
    return {
      resourceType: 'StructureDefinition',
      id,
      url,
      version,
      name: id.replace(/\W/g, ''),
      status: 'active',
      kind: 'resource',
      abstract: false,
      type,
      baseDefinition: `http://hl7.org/fhir/StructureDefinition/${type}`,
      derivation: 'constraint',
      fhirVersion: '4.0.1',
      snapshot: {
        element: [{ id: type, path: type }],
      },
    } as unknown as StructureDefinition;
  }

  async function writePackageProfile(
    source: string,
    packageName: string,
    fileName: string,
    sd: StructureDefinition,
  ): Promise<void> {
    const packageDir = join(source, packageName, 'package');
    await mkdir(packageDir, { recursive: true });
    await writeFile(join(packageDir, fileName), JSON.stringify(sd));
  }

  async function makeLoader(
    options: { maxCacheEntries?: number; prewarmProfileSource?: boolean } = {},
  ): Promise<{ loader: StructureDefinitionLoader; dir: string }> {
    const dir = await mkdtemp(join(tmpdir(), 'records-sd-loader-'));
    await writePackageProfile(dir, 'hl7.fhir.r4.core#4.0.1',
      'StructureDefinition-MedicationRequest.json', makeSd('medicationrequest-r4', '4.0.1'));
    // These cache contracts need one R4 fallback, not the installed IG catalog.
    const loader = new StructureDefinitionLoader(dir, '', { autoDownload: false, ...options });
    await loader.waitForInitialization();
    return { loader, dir };
  }

  beforeEach(() => {
    setProfileSource({});
  });

  afterEach(() => {
    setProfileSource({});
  });

  describe('StructureDefinitionLoader versioned cache', () => {
    it('can skip eager ProfileSource warmup while preserving on-demand loading', async () => {
      const loadAllForWarmup = vi.fn().mockResolvedValue(new Map());
      const profile = makeVersionedProfileSd('1.1.0');
      const findByUrl = vi.fn().mockResolvedValue(profile);
      setProfileSource({ loadAllForWarmup, findByUrl });

      const { loader, dir } = await makeLoader({ prewarmProfileSource: false });
      try {
        expect(loadAllForWarmup).not.toHaveBeenCalled();
        await expect(loader.loadProfile(PROFILE_URL, 'R4')).resolves.toBe(profile);
        expect(findByUrl).toHaveBeenCalled();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('uses the loader cache path for the default package downloader', async () => {
      const { loader, dir } = await makeLoader();
      try {
        expect((loader as any).runtime.packageDownloader.cachePath).toBe(dir);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('normalizes versioned HL7 core StructureDefinition aliases for the matching FHIR family', async () => {
      const { loader, dir } = await makeLoader();
      try {
        const r5 = makeSd('medicationrequest-r5', '5.0.0');
        loader.registerExternalProfile(r5, 'R5');

        await expect(
          loader.loadProfile('http://hl7.org/fhir/5.0/StructureDefinition/MedicationRequest', 'R5')
        ).resolves.toBe(r5);

        const batch = await loader.loadProfilesBatch([
          'http://hl7.org/fhir/5.0/StructureDefinition/MedicationRequest',
        ], 'R5');
        expect(batch.get('http://hl7.org/fhir/5.0/StructureDefinition/MedicationRequest')).toBe(r5);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('does not normalize versioned HL7 core aliases across FHIR families', async () => {
      const { loader, dir } = await makeLoader();
      try {
        const r4 = makeSd('medicationrequest-r4', '4.0.1');
        loader.registerExternalProfile(r4, 'R4');

        await expect(
          loader.loadProfile('http://hl7.org/fhir/5.0/StructureDefinition/MedicationRequest', 'R4')
        ).resolves.toBeNull();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('does not attest US Core casing aliases while retaining the published canonical', async () => {
      const { loader, dir } = await makeLoader();
      try {
        const sd = makeUsCoreCoverageSd();
        loader.registerExternalProfile(sd, 'R4');

        await expect(
          loader.loadProfile(US_CORE_COVERAGE_ALIAS_URL, 'R4')
        ).resolves.toBeNull();

        const batch = await loader.loadProfilesBatch([US_CORE_COVERAGE_ALIAS_URL], 'R4');
        expect(batch.has(US_CORE_COVERAGE_ALIAS_URL)).toBe(false);
        await expect(loader.loadProfile(sd.url, 'R4')).resolves.toBe(sd);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('does not attest Da Vinci spelling aliases while retaining the published canonical', async () => {
      const { loader, dir } = await makeLoader();
      try {
        const sd = makeCrdDeviceRequestSd();
        loader.registerExternalProfile(sd, 'R4');

        await expect(
          loader.loadProfile(CRD_DEVICE_REQUEST_R4_ALIAS_URL, 'R4')
        ).resolves.toBeNull();
        await expect(
          loader.loadProfile(CRD_DEVICE_REQUEST_LEGACY_ALIAS_URL, 'R4')
        ).resolves.toBeNull();

        const batch = await loader.loadProfilesBatch([CRD_DEVICE_REQUEST_R4_ALIAS_URL], 'R4');
        expect(batch.has(CRD_DEVICE_REQUEST_R4_ALIAS_URL)).toBe(false);
        await expect(loader.loadProfile(sd.url, 'R4')).resolves.toBe(sd);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('does not attest MII spelling aliases while retaining every published canonical', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'records-sd-loader-'));
      try {
        await writePackageProfile(
          dir,
          'de.medizininformatikinitiative.kerndatensatz.molgen#2026.0.4',
          'StructureDefinition-mii-pr-molgen-genomic-study-analysis.json',
          makeProfileSd(
            'mii-pr-molgen-genomic-study-analysis',
            MII_MOLGEN_GENOMIC_STUDY_ANALYSIS_URL,
            '2026.0.4',
            'Procedure',
          ),
        );
        await writePackageProfile(
          dir,
          'de.medizininformatikinitiative.kerndatensatz.icu#2026.0.2',
          'StructureDefinition-mii-pr-icu-ect-extrakorporales-verfahren.json',
          makeProfileSd(
            'mii-pr-icu-ect-extrakorporales-verfahren',
            MII_ICU_EXTRACORPOREAL_PROCEDURE_URL,
            '2026.0.2',
            'Procedure',
          ),
        );
        await writePackageProfile(
          dir,
          'de.medizininformatikinitiative.kerndatensatz.mtb#2026.0.1',
          'StructureDefinition-mii-pr-mtb-insituhybridization.json',
          makeProfileSd(
            'mii-pr-mtb-insituhybridization',
            MII_MTB_IN_SITU_HYBRIDIZATION_URL,
            '2026.0.1',
            'Observation',
          ),
        );
        await writePackageProfile(
          dir,
          'de.medizininformatikinitiative.kerndatensatz.mtb#2026.0.1',
          'StructureDefinition-mii-pr-mtb-msi.json',
          makeProfileSd(
            'mii-pr-mtb-msi',
            MII_MTB_MSI_URL,
            '2026.0.1',
            'Observation',
          ),
        );
        await writePackageProfile(
          dir,
          'de.medizininformatikinitiative.kerndatensatz.mtb#2026.0.1',
          'StructureDefinition-mii-pr-mtb-systemtherapie-medication-statement.json',
          makeProfileSd(
            'mii-pr-mtb-systemtherapie-medication-statement',
            MII_MTB_SYSTEMIC_THERAPY_MEDICATION_URL,
            '2026.0.1',
            'MedicationStatement',
          ),
        );

        const loader = new StructureDefinitionLoader(dir, '', { autoDownload: false });
        await loader.waitForInitialization();

        await expect(
          loader.loadProfile(MII_MOLGEN_GENOMIC_STUDY_ANALYSIS_ALIAS_URL, 'R4')
        ).resolves.toBeNull();
        await expect(loader.loadProfile(MII_MOLGEN_GENOMIC_STUDY_ANALYSIS_URL, 'R4')).resolves.toMatchObject({ url: MII_MOLGEN_GENOMIC_STUDY_ANALYSIS_URL, version: '2026.0.4' });
        await expect(
          loader.loadProfile(MII_ICU_ECT_EXTRACORPOREAL_PROCEDURE_ALIAS_URL, 'R4')
        ).resolves.toBeNull();
        await expect(loader.loadProfile(MII_ICU_EXTRACORPOREAL_PROCEDURE_URL, 'R4')).resolves.toMatchObject({ url: MII_ICU_EXTRACORPOREAL_PROCEDURE_URL, version: '2026.0.2' });
        await expect(
          loader.loadProfile(MII_MTB_IN_SITU_HYBRIDIZATION_ALIAS_URL, 'R4')
        ).resolves.toBeNull();
        await expect(loader.loadProfile(MII_MTB_IN_SITU_HYBRIDIZATION_URL, 'R4')).resolves.toMatchObject({ url: MII_MTB_IN_SITU_HYBRIDIZATION_URL, version: '2026.0.1' });
        await expect(
          loader.loadProfile(MII_MTB_MSI_ALIAS_URL, 'R4')
        ).resolves.toBeNull();
        await expect(loader.loadProfile(MII_MTB_MSI_URL, 'R4')).resolves.toMatchObject({ url: MII_MTB_MSI_URL, version: '2026.0.1' });
        await expect(
          loader.loadProfile(MII_MTB_SYSTEMIC_THERAPY_MEDICATION_ALIAS_URL, 'R4')
        ).resolves.toBeNull();
        await expect(loader.loadProfile(MII_MTB_SYSTEMIC_THERAPY_MEDICATION_URL, 'R4')).resolves.toMatchObject({ url: MII_MTB_SYSTEMIC_THERAPY_MEDICATION_URL, version: '2026.0.1' });

        const batch = await loader.loadProfilesBatch([
          MII_MOLGEN_GENOMIC_STUDY_ANALYSIS_ALIAS_URL,
          MII_ICU_ECT_EXTRACORPOREAL_PROCEDURE_ALIAS_URL,
          MII_MTB_IN_SITU_HYBRIDIZATION_ALIAS_URL,
          MII_MTB_MSI_ALIAS_URL,
          MII_MTB_SYSTEMIC_THERAPY_MEDICATION_ALIAS_URL,
        ], 'R4');
        expect(batch.has(MII_MOLGEN_GENOMIC_STUDY_ANALYSIS_ALIAS_URL)).toBe(false);
        expect(batch.has(MII_ICU_ECT_EXTRACORPOREAL_PROCEDURE_ALIAS_URL)).toBe(false);
        expect(batch.has(MII_MTB_IN_SITU_HYBRIDIZATION_ALIAS_URL)).toBe(false);
        expect(batch.has(MII_MTB_MSI_ALIAS_URL)).toBe(false);
        expect(batch.has(MII_MTB_SYSTEMIC_THERAPY_MEDICATION_ALIAS_URL)).toBe(false);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('does not return bare or R5 cached profiles for R4 batch loading', async () => {
      const { loader, dir } = await makeLoader();
      try {
        const r4 = makeSd('medicationrequest-r4', '4.0.1');
        const r5 = makeSd('medicationrequest-r5', '5.0.0');

        (loader as any).runtime.cache.set(CORE_URL, r5);
        (loader as any).runtime.cache.set(`${CORE_URL}:R5`, r5);

        const r4Result = await loader.loadProfilesBatch([CORE_URL], 'R4');
        expect((r4Result.get(CORE_URL) as any)?.fhirVersion).toMatch(/^4\./);

        (loader as any).runtime.cache.set(`${CORE_URL}:R4`, r4);
        const r4Hit = await loader.loadProfilesBatch([CORE_URL], 'R4');
        expect(r4Hit.get(CORE_URL)?.id).toBe('medicationrequest-r4');

        const r5Hit = await loader.loadProfilesBatch([CORE_URL], 'R5');
        expect(r5Hit.get(CORE_URL)?.id).toBe('medicationrequest-r5');
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('stores ProfileSource warmup entries under their FHIR version family', async () => {
      const r5 = makeSd('medicationrequest-r5', '5.0.0');
      setProfileSource({
        async loadAllForWarmup() {
          return new Map([
            [CORE_URL, { canonicalUrl: CORE_URL, profile: r5 }],
          ]);
        },
      });

      const { loader, dir } = await makeLoader();
      try {
        const r4Result = await loader.loadProfilesBatch([CORE_URL], 'R4');
        expect((r4Result.get(CORE_URL) as any)?.fhirVersion).toMatch(/^4\./);

        const r5Hit = await loader.loadProfilesBatch([CORE_URL], 'R5');
        expect(r5Hit.get(CORE_URL)?.id).toBe('medicationrequest-r5');
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it.each([
      ['registerExternalProfile', (loader: StructureDefinitionLoader, profile: StructureDefinition) => {
        loader.registerExternalProfile(profile, 'R4');
      }],
      ['cacheProfile', (loader: StructureDefinitionLoader, profile: StructureDefinition) => {
        loader.cacheProfile(profile.url, profile, 'R4');
      }],
    ] as const)('preserves profiles added through %s when pruning reloadable entries', async (_method, addProfile) => {
      const { loader, dir } = await makeLoader({ maxCacheEntries: 1 });
      try {
        const externalProfile = makeVersionedProfileSd('1.1.0');
        const reloadableProfile = makeUsCoreCoverageSd();
        addProfile(loader, externalProfile);
        (loader as any).runtime.cache.set(`${reloadableProfile.url}:R4`, reloadableProfile);

        await expect(loader.loadProfile(externalProfile.url, 'R4'))
          .resolves.toMatchObject({ url: externalProfile.url });
        await expect(loader.loadProfile(externalProfile.url, 'R4'))
          .resolves.toMatchObject({ url: externalProfile.url });

        expect((loader as any).runtime.cache.has(`${externalProfile.url}:R4`)).toBe(true);
        expect((loader as any).runtime.cache.has(`${reloadableProfile.url}:R4`)).toBe(false);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  });

  describe('checkDatabaseCache', () => {
    it('rejects ProfileSource entries from the wrong FHIR version', async () => {
      const r5 = makeSd('medicationrequest-r5', '5.0.0');
      setProfileSource({
        async findByUrl() {
          return r5;
        },
      });

      await expect(checkDatabaseCache(CORE_URL, 'R4')).resolves.toBeNull();
      await expect(checkDatabaseCache(CORE_URL, 'R5')).resolves.toBe(r5);
    });

    it('rechecks a wrong explicit canonical version on the next source lookup', async () => {
      const wrongVersion = makeVersionedProfileSd('1.3.1');
      const exactVersion = makeVersionedProfileSd('1.1.0');
      let calls = 0;
      setProfileSource({
        async findByUrl() {
          return calls++ === 0 ? wrongVersion : exactVersion;
        },
      });

      const requested = `${PROFILE_URL}|1.1.0`;
      await expect(checkDatabaseCache(requested, 'R4')).resolves.toBeNull();
      await expect(checkDatabaseCache(requested, 'R4')).resolves.toBe(exactVersion);
    });

    it('accepts ProfileSource entries for the requested explicit canonical version', async () => {
      const exactVersion = makeVersionedProfileSd('1.1.0');
      setProfileSource({
        async findByUrl() {
          return exactVersion;
        },
      });

      await expect(checkDatabaseCache(`${PROFILE_URL}|1.1.0`, 'R4')).resolves.toBe(exactVersion);
    });

    it('rejects a ProfileSource entry for a different canonical URL', async () => {
      const wrongProfile = {
        ...makeVersionedProfileSd('1.1.0'),
        url: 'http://example.org/fhir/StructureDefinition/OtherProfile',
      };
      setProfileSource({ findByUrl: async () => wrongProfile });

      await expect(checkDatabaseCache(`${PROFILE_URL}|1.1.0`, 'R4')).resolves.toBeNull();
    });
  });

  describe('warmUpProfilesFromDatabase', () => {
    it('stores versioned ProfileSource warmup entries under exact loader keys', async () => {
      const profile = makeVersionedProfileSd('1.1.0');
      setProfileSource({
        async loadAllForWarmup() {
          return new Map([
            [`${PROFILE_URL}|1.1.0`, {
              canonicalUrl: PROFILE_URL,
              version: '1.1.0',
              profile,
            }],
          ]);
        },
      });

      const cache = new Map<string, StructureDefinition>();
      const availableProfiles = new Set<string>();

      await warmUpProfilesFromDatabase({ cache, availableProfiles });

      expect(cache.get(`${PROFILE_URL}:R4`)).toMatchObject({ version: '1.1.0' });
      expect(cache.get(`${PROFILE_URL}|1.1.0:R4`)).toMatchObject({ version: '1.1.0' });
      expect(availableProfiles.has(PROFILE_URL)).toBe(true);
      expect(availableProfiles.has(`${PROFILE_URL}|1.1.0`)).toBe(true);
    });

    it('does not create a versioned warmup alias for unknown versions', async () => {
      const profile = makeVersionedProfileSd('1.1.0');
      setProfileSource({
        async loadAllForWarmup() {
          return new Map([
            [PROFILE_URL, {
              canonicalUrl: PROFILE_URL,
              version: 'unknown',
              profile,
            }],
          ]);
        },
      });

      const cache = new Map<string, StructureDefinition>();
      const availableProfiles = new Set<string>();

      await warmUpProfilesFromDatabase({ cache, availableProfiles });

      expect(cache.has(`${PROFILE_URL}|unknown:R4`)).toBe(false);
      expect(availableProfiles.has(`${PROFILE_URL}|unknown`)).toBe(false);
    });

    it('does not warm a profile whose content belongs to another canonical', async () => {
      const wrongProfile = {
        ...makeVersionedProfileSd('1.1.0'),
        url: 'http://example.org/fhir/StructureDefinition/OtherProfile',
      };
      setProfileSource({
        async loadAllForWarmup() {
          return new Map([
            [PROFILE_URL, {
              canonicalUrl: PROFILE_URL,
              version: '1.1.0',
              profile: wrongProfile,
            }],
          ]);
        },
      });
      const cache = new Map<string, StructureDefinition>();
      const availableProfiles = new Set<string>();

      await warmUpProfilesFromDatabase({ cache, availableProfiles });

      expect(cache.size).toBe(0);
      expect(availableProfiles.size).toBe(0);
    });
  });
});

describe("sd-loader-example-profiles", () => {
  // CPG's example observations declare chf-egfr, a profile the package ships
  // in package/example only.
  const CHF_EGFR = 'http://hl7.org/fhir/uv/cpg/StructureDefinition/chf-egfr';
  const roots: string[] = [];

  async function cpgStore(version = '1.0.0'): Promise<string> {
    const root = await mkdtemp(path.join(tmpdir(), 'sd-loader-example-'));
    roots.push(root);
    const folder = path.join(root, 'hl7.fhir.uv.cpg#1.0.0', 'package', 'example');
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, '.index.json'), JSON.stringify({
      'index-version': 2,
      files: [{ filename: 'StructureDefinition-chf-egfr.json', resourceType: 'StructureDefinition', id: 'chf-egfr', url: CHF_EGFR, version }],
    }));
    await writeFile(path.join(folder, 'StructureDefinition-chf-egfr.json'), JSON.stringify({
      resourceType: 'StructureDefinition', id: 'chf-egfr', url: CHF_EGFR, version, fhirVersion: '4.0.1',
      kind: 'resource', type: 'Observation', derivation: 'constraint',
    }));
    return root;
  }

  describe('profiles in a package example folder', () => {
    afterEach(async () => {
      await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
    });

    it('loads a profile that only an example folder defines', async () => {
      const root = await cpgStore();
      await expect(loadExampleFolderProfile(CHF_EGFR, [root], 'R4')).resolves.toMatchObject({ url: CHF_EGFR, version: '1.0.0' });
      await expect(loadExampleFolderProfile(`${CHF_EGFR}|1.0.0`, [root], 'R4')).resolves.toMatchObject({ version: '1.0.0' });
      await expect(loadExampleFolderProfile(`${CHF_EGFR}|1.0.2`, [root], 'R4')).resolves.toBeNull();
      await expect(loadExampleFolderProfile(`${CHF_EGFR}|2.0.0`, [root], 'R4')).resolves.toBeNull();
    });

    it('keeps a profile of another release out', async () => {
      const root = await cpgStore();
      await expect(loadExampleFolderProfile(CHF_EGFR, [root], 'R5')).resolves.toBeNull();
    });
  });
});

describe("sd-loader-external-profile-editions", () => {
  const canonical = 'https://synthetic.records.example/StructureDefinition/edition';
  function definition(version: string, fhirVersion = '4.0.1'): StructureDefinition {
    return {
      resourceType: 'StructureDefinition', url: canonical, version, fhirVersion,
      name: 'Edition', status: 'active', kind: 'resource', abstract: false,
      type: 'Patient', snapshot: { element: [{ id: 'Patient', path: 'Patient' }] },
    };
  }
  function state() {
    return {
      cache: new Map<string, StructureDefinition>(), externalProfileCacheKeys: new Set<string>(),
      availableProfiles: new Set<string>(), profileLoadPromises: new Map<string, Promise<StructureDefinition | null>>(),
    };
  }

  describe('externally registered business editions', () => {
    it('keeps each attested edition while the bare canonical selects the newest registration', () => {
      const current = state(); const first = definition('1'); const second = definition('2');
      storeExternalProfile({ url: canonical, profile: first, ...current });
      storeExternalProfile({ url: canonical, profile: second, ...current });
      expect(current.cache.get(`${canonical}|1:R4`)).toBe(first);
      expect(current.cache.get(`${canonical}|2:R4`)).toBe(second);
      expect(current.cache.get(`${canonical}:R4`)).toBe(second);
      expect(current.cache.has(`${canonical}|3:R4`)).toBe(false);
    });

    it('uses the actual publication family for an opaque business version', () => {
      const current = state(); const profile = definition('R4', '5.0.0');
      expect(storeExternalProfile({ url: canonical, profile, fhirVersion: 'R4', ...current })).toBe(false);
      storeExternalProfile({ url: canonical, profile, ...current });
      expect(current.cache.get(`${canonical}|R4:R5`)).toBe(profile);
      expect(current.cache.has(`${canonical}|R4:R4`)).toBe(false);
    });

    it('retains the existing R4B family mapping', () => {
      const current = state(); const profile = definition('edition', '4.3.0');
      expect(storeExternalProfile({ url: canonical, profile, fhirVersion: 'R5', ...current })).toBe(false);
      storeExternalProfile({ url: canonical, profile, ...current });
      expect(current.cache.get(`${canonical}|edition:R4`)).toBe(profile);
      expect(current.cache.has(`${canonical}|edition:R5`)).toBe(false);
    });

    it('clears every registered edition and pending alias without removing bundled content', () => {
      const current = state(); const profile = definition('2');
      current.cache.set('bundled:R4', definition('core')); current.availableProfiles.add('bundled');
      current.profileLoadPromises.set(`${canonical}|2:R4`, Promise.resolve(null));
      storeExternalProfile({ url: canonical, profile, ...current });
      expect(current.profileLoadPromises.has(`${canonical}|2:R4`)).toBe(false);
      expect(clearExternalProfiles(current)).toBe(2);
      expect([...current.cache.keys()]).toEqual(['bundled:R4']);
      expect([...current.availableProfiles]).toEqual(['bundled']);
      expect(current.externalProfileCacheKeys.size).toBe(0);
    });

    it('does not let a caller supply an unattested explicit edition', () => {
      const current = state();
      expect(storeExternalProfile({ url: `${canonical}|3`, profile: definition('2'), ...current })).toBe(false);
      expect(current.cache.size).toBe(0);
      expect(current.availableProfiles.size).toBe(0);
    });

    it('rejects a bare opaque alias without changing any cache keys', () => {
      const current = state(); const profile = definition('2'); const alias = `${canonical}-alias`;
      expect(storeExternalProfile({ url: alias, profile, ...current })).toBe(false);
      expect(current.cache.size).toBe(0);
      expect(current.availableProfiles.size).toBe(0);
      expect(current.cache.has(`${alias}|2:R4`)).toBe(false);
    });

    it.each(['', ' ', '2|3', '2#part'])('does not derive an edition key from malformed metadata %j', version => {
      const current = state(); const profile = definition(version);
      expect(storeExternalProfile({ url: canonical, profile, ...current })).toBe(true);
      expect([...current.cache.keys()]).toEqual([`${canonical}:R4`]);
    });

    it.each([`${canonical}|`, `${canonical}|2|3`, `${canonical}| 2`])('rejects an ambiguous request before normalization %s', url => {
      expect(urlMatchesRequestedFhirVersion(url, 'R4')).toBe(false);
    });
  });
});

describe("sd-loader-filesystem", () => {
  describe('sd-loader-filesystem', () => {
    const tempDirs: string[] = [];

    afterEach(async () => {
      await Promise.all(tempDirs.map(dir => rm(dir, { recursive: true, force: true })));
      tempDirs.length = 0;
    });

    it('binds core selection to the requested public release when the lock pins R4 and R4B', async () => {
      const source = await mkdtemp(path.join(tmpdir(), 'sd-loader-r4b-'));
      tempDirs.push(source);
      const profileUrl = 'http://hl7.org/fhir/StructureDefinition/Patient';
      await writeStructureDefinition(
        source,
        'hl7.fhir.r4.core#4.0.1',
        'StructureDefinition-Patient.json',
        profileUrl,
        '4.0.1',
        'Patient',
      );
      await writeStructureDefinition(
        source,
        'hl7.fhir.r4b.core#4.3.0',
        'StructureDefinition-Patient.json',
        profileUrl,
        '4.3.0',
        'Patient',
      );

      const pins = {
        'hl7.fhir.r4.core': '4.0.1',
        'hl7.fhir.r4b.core': '4.3.0',
      };
      const indexCache = new PackageProfileIndexCache();
      await expect(loadFromLocalCache(
        profileUrl,
        [source],
        'R4',
        pins,
        indexCache,
        'hl7.fhir.r4b.core',
      )).resolves.toMatchObject({ version: '4.3.0' });
      await expect(loadFromLocalCache(
        profileUrl,
        [source],
        'R4',
        pins,
        indexCache,
        'hl7.fhir.r4.core',
      )).resolves.toMatchObject({ version: '4.0.1' });
      expect(isRelevantPackage(
        'hl7.fhir.r4.core#4.0.1', profileUrl, 'R4', 'hl7.fhir.r4b.core',
      )).toBe(false);
      expect(isRelevantPackage(
        'hl7.fhir.r4b.core#4.3.0', profileUrl, 'R4', 'hl7.fhir.r4.core',
      )).toBe(false);
    });

    it('honors package version pins when the same canonical exists in multiple package versions', async () => {
      const source = await mkdtemp(path.join(tmpdir(), 'sd-loader-source-'));
      tempDirs.push(source);
      const profileUrl = 'http://example.org/fhir/StructureDefinition/pinned-profile';
      await writeStructureDefinition(
        source,
        'example.fhir#1.0.0',
        'StructureDefinition-pinned-v1.json',
        profileUrl,
        '1.0.0',
      );
      await writeStructureDefinition(
        source,
        'example.fhir#2.0.0',
        'StructureDefinition-pinned-v2.json',
        profileUrl,
        '2.0.0',
      );

      await expect(loadFromLocalCache(
        profileUrl,
        [source],
        'R4',
        { 'example.fhir': '1.0.0' },
      )).resolves.toMatchObject({ version: '1.0.0' });
    });

    it('does not fall back to an unpinned package version when the pin is absent locally', async () => {
      const source = await mkdtemp(path.join(tmpdir(), 'sd-loader-source-'));
      tempDirs.push(source);
      const profileUrl = 'http://example.org/fhir/StructureDefinition/pinned-profile';
      await writeStructureDefinition(
        source,
        'example.fhir#2.0.0',
        'StructureDefinition-pinned-v2.json',
        profileUrl,
        '2.0.0',
      );

      await expect(loadFromLocalCache(
        profileUrl,
        [source],
        'R4',
        { 'example.fhir': '1.0.0' },
      )).resolves.toBeNull();
    });

    it('uses a package index to skip files that cannot match the requested canonical', async () => {
      const source = await mkdtemp(path.join(tmpdir(), 'sd-loader-index-'));
      tempDirs.push(source);
      const packageDir = path.join(source, 'example.fhir#1.0.0', 'package');
      await mkdir(packageDir, { recursive: true });
      await writeFile(path.join(packageDir, '.index.json'), JSON.stringify({
        files: [{
          resourceType: 'StructureDefinition',
          url: 'http://example.org/fhir/StructureDefinition/indexed-profile',
        }],
      }));
      await writeFile(
        path.join(packageDir, 'StructureDefinition-unindexed-profile.json'),
        '{ invalid json that must not be read',
      );

      await expect(loadFromLocalCache(
        'http://example.org/fhir/StructureDefinition/missing-profile',
        [source],
        'R4',
      )).resolves.toBeNull();
    });

    async function writeProfile(source: string, packageName: string, version: string): Promise<void> {
      const packageDir = path.join(source, packageName, 'package');
      await mkdir(packageDir, { recursive: true });
      await writeFile(
        path.join(packageDir, 'StructureDefinition-qicore-procedure.json'),
        JSON.stringify({
          resourceType: 'StructureDefinition',
          url: 'http://hl7.org/fhir/us/qicore/StructureDefinition/qicore-procedure',
          version,
          fhirVersion: '4.0.1',
          type: 'Procedure',
        }),
      );
    }

    async function writeStructureDefinition(
      source: string,
      packageName: string,
      fileName: string,
      url: string,
      version: string,
      type = 'PlanDefinition',
    ): Promise<void> {
      const packageDir = path.join(source, packageName, 'package');
      await mkdir(packageDir, { recursive: true });
      await writeFile(
        path.join(packageDir, fileName),
        JSON.stringify({
          resourceType: 'StructureDefinition',
          url,
          version,
          fhirVersion: '4.0.1',
          type,
        }),
      );
    }

    it('prefers the released profile over a pre-release of the same canonical', async () => {
      const source = await mkdtemp(path.join(tmpdir(), 'sd-loader-'));
      tempDirs.push(source);

      await writeProfile(source, 'hl7.fhir.us.qicore#8.0.0-ballot', '8.0.0-ballot');
      await writeProfile(source, 'hl7.fhir.us.qicore#7.0.0', '7.0.0');

      const sd = await loadFromLocalCache(
        'http://hl7.org/fhir/us/qicore/StructureDefinition/qicore-procedure',
        [source],
        'R4',
      );

      // The ballot sorts above 7.0.0 by version, and is still the draft of a
      // canonical that has a published answer.
      expect(sd?.version).toBe('7.0.0');
    });

    // Refusing the ballot here reaches no safer profile — there is none. It
    // validates against the base resource and reports the profile as
    // unresolvable while it sits in the package the reader installed.
    it('falls back to the pre-release when no release of the canonical is installed', async () => {
      const source = await mkdtemp(path.join(tmpdir(), 'sd-loader-'));
      tempDirs.push(source);

      await writeProfile(source, 'hl7.fhir.us.qicore#8.0.0-ballot', '8.0.0-ballot');

      const sd = await loadFromLocalCache(
        'http://hl7.org/fhir/us/qicore/StructureDefinition/qicore-procedure',
        [source],
        'R4',
      );

      expect(sd?.version).toBe('8.0.0-ballot');
    });

    it('still resolves explicitly version-pinned pre-release canonicals', async () => {
      const source = await mkdtemp(path.join(tmpdir(), 'sd-loader-'));
      tempDirs.push(source);

      await writeProfile(source, 'hl7.fhir.us.qicore#8.0.0-ballot', '8.0.0-ballot');

      const sd = await loadFromLocalCache(
        'http://hl7.org/fhir/us/qicore/StructureDefinition/qicore-procedure|8.0.0-ballot',
        [source],
        'R4',
      );

      expect(sd?.version).toBe('8.0.0-ballot');
    });

    it('resolves the explicitly selected R6 ballot core for unversioned base canonicals', async () => {
      const source = await mkdtemp(path.join(tmpdir(), 'sd-loader-r6-'));
      tempDirs.push(source);
      const packageDir = path.join(source, 'hl7.fhir.r6.core#6.0.0-ballot4', 'package');
      await mkdir(packageDir, { recursive: true });
      await writeFile(
        path.join(packageDir, 'StructureDefinition-Patient.json'),
        JSON.stringify({
          resourceType: 'StructureDefinition',
          url: 'http://hl7.org/fhir/StructureDefinition/Patient',
          version: '6.0.0-ballot4',
          fhirVersion: '6.0.0-ballot4',
          type: 'Patient',
        }),
      );

      await expect(loadFromLocalCache(
        'http://hl7.org/fhir/StructureDefinition/Patient',
        [source],
        'R6',
      )).resolves.toMatchObject({ version: '6.0.0-ballot4' });
      await expect(loadFromLocalCache(
        'http://hl7.org/fhir/StructureDefinition/Patient',
        [source],
        'R4',
      )).resolves.toBeNull();
    });

    it('resolves unversioned canonicals to the latest stable local StructureDefinition version', async () => {
      const source = await mkdtemp(path.join(tmpdir(), 'sd-loader-'));
      tempDirs.push(source);

      const profileUrl = 'http://hl7.org/fhir/us/core/StructureDefinition/us-core-coverage';
      await writeStructureDefinition(
        source,
        'hl7.fhir.us.core#6.1.0',
        'StructureDefinition-us-core-coverage.json',
        profileUrl,
        '6.1.0',
        'Coverage',
      );
      await writeStructureDefinition(
        source,
        'hl7.fhir.us.core#9.0.0',
        'StructureDefinition-us-core-coverage.json',
        profileUrl,
        '9.0.0',
        'Coverage',
      );
      await writeStructureDefinition(
        source,
        'hl7.fhir.us.core#10.0.0-ballot',
        'StructureDefinition-us-core-coverage.json',
        profileUrl,
        '10.0.0-ballot',
        'Coverage',
      );

      const sd = await loadFromLocalCache(profileUrl, [source], 'R4');
      expect(sd?.version).toBe('9.0.0');
    });

    it('does not resolve an explicitly versioned canonical to a different cached version', async () => {
      const source = await mkdtemp(path.join(tmpdir(), 'sd-loader-'));
      tempDirs.push(source);

      await writeProfile(source, 'hl7.fhir.us.qicore#8.0.0', '8.0.0');

      await expect(
        loadFromLocalCache(
          'http://hl7.org/fhir/us/qicore/StructureDefinition/qicore-procedure|7.0.0',
          [source],
          'R4',
        ),
      ).resolves.toBeNull();
    });

    it('keeps R4 author-managed short versions distinct from full editions', async () => {
      const source = await mkdtemp(path.join(tmpdir(), 'sd-loader-'));
      tempDirs.push(source);

      const profileUrl = 'http://hl7.org/fhir/uv/sdc/StructureDefinition/sdc-questionnaire';
      await writeStructureDefinition(
        source,
        'hl7.fhir.uv.sdc#2.7.0',
        'StructureDefinition-sdc-questionnaire.json',
        profileUrl,
        '2.7.0',
        'Questionnaire',
      );

      const sd = await loadFromLocalCache(`${profileUrl}|2.7`, [source], 'R4');
      expect(sd).toBeNull();
      await expect(loadFromLocalCache(`${profileUrl}|2.7.0`, [source], 'R4')).resolves.toMatchObject({ version: '2.7.0' });
    });

    it('resolves unversioned EPS canonicals to the only installed pre-release package', async () => {
      const source = await mkdtemp(path.join(tmpdir(), 'sd-loader-'));
      tempDirs.push(source);

      const packageDir = path.join(source, 'hl7.fhir.eu.eps.r4#1.0.0-xtehr', 'package');
      await mkdir(packageDir, { recursive: true });
      await writeFile(
        path.join(packageDir, 'StructureDefinition-bundle-eu-eps.json'),
        JSON.stringify({
          resourceType: 'StructureDefinition',
          url: 'http://hl7.eu/fhir/eps/StructureDefinition/bundle-eu-eps',
          version: '1.0.0-xtehr',
          fhirVersion: '4.0.1',
          type: 'Bundle',
        }),
      );

      const sd = await loadFromLocalCache(
        'http://hl7.eu/fhir/eps/StructureDefinition/bundle-eu-eps',
        [source],
        'R4',
      );

      expect(sd?.version).toBe('1.0.0-xtehr');
    });

    it('resolves HL7 core extension StructureDefinitions from the matching extension package', async () => {
      const source = await mkdtemp(path.join(tmpdir(), 'sd-loader-'));
      tempDirs.push(source);

      const packageDir = path.join(source, 'hl7.fhir.uv.extensions.r4#5.3.0', 'package');
      await mkdir(packageDir, { recursive: true });
      await writeFile(
        path.join(packageDir, 'StructureDefinition-itemWeight.json'),
        JSON.stringify({
          resourceType: 'StructureDefinition',
          url: 'http://hl7.org/fhir/StructureDefinition/itemWeight',
          version: '5.3.0',
          fhirVersion: '4.0.1',
          kind: 'complex-type',
          type: 'Extension',
        }),
      );
      await writeFile(
        path.join(packageDir, 'StructureDefinition-preferredTerminologyServer.json'),
        JSON.stringify({
          resourceType: 'StructureDefinition',
          url: 'http://hl7.org/fhir/StructureDefinition/preferredTerminologyServer',
          version: '5.3.0',
          fhirVersion: '4.0.1',
          kind: 'complex-type',
          type: 'Extension',
        }),
      );

      expect(isRelevantPackage(
        'hl7.fhir.uv.extensions.r4#5.3.0',
        'http://hl7.org/fhir/StructureDefinition/itemWeight',
        'R4',
      )).toBe(true);
      expect(isRelevantPackage(
        'hl7.fhir.uv.extensions.r5#5.3.0',
        'http://hl7.org/fhir/StructureDefinition/itemWeight',
        'R4',
      )).toBe(false);

      await expect(loadFromLocalCache(
        'http://hl7.org/fhir/StructureDefinition/itemWeight',
        [source],
        'R4',
      )).resolves.toMatchObject({
        url: 'http://hl7.org/fhir/StructureDefinition/itemWeight',
        type: 'Extension',
      });

      await expect(loadFromLocalCache(
        'http://hl7.org/fhir/StructureDefinition/preferredTerminologyServer',
        [source],
        'R4',
      )).resolves.toMatchObject({
        url: 'http://hl7.org/fhir/StructureDefinition/preferredTerminologyServer',
        type: 'Extension',
      });
    });

    it('resolves a cross-version extension from the xver package for the release that uses it', async () => {
      const source = await mkdtemp(path.join(tmpdir(), 'sd-loader-xver-'));
      tempDirs.push(source);
      const url = 'http://hl7.org/fhir/5.0/StructureDefinition/extension-AuditEvent.category';
      await writeStructureDefinition(
        source,
        'hl7.fhir.uv.xver-r5.r4#0.1.0',
        'StructureDefinition-ext-R5-AuditEvent.category.json',
        url,
        '0.1.0',
        'Extension',
      );

      expect(isRelevantPackage('hl7.fhir.uv.xver-r5.r4#0.1.0', url, 'R4')).toBe(true);
      expect(isRelevantPackage('hl7.fhir.uv.xver-r5.r4b#0.1.0', url, 'R4')).toBe(false);
      expect(isRelevantPackage('hl7.fhir.uv.extensions.r4#5.3.0', url, 'R4')).toBe(false);
      expect(urlMatchesRequestedFhirVersion(url, 'R4')).toBe(true);
      expect(normalizeVersionedCoreStructureDefinitionUrl(url, 'R4')).toBe(url);
      await expect(loadFromLocalCache(url, [source], 'R4')).resolves.toMatchObject({ url, version: '0.1.0' });
    });

    it('keeps spelling suggestions separate from core lookup normalization', () => {
      const base = 'http://hl7.org/fhir/us/core/StructureDefinition/';
      for (const id of ['us-core-Patient', 'us-core-genderIdentity', 'us-core-genderidentity|6.1.0']) {
        expect(normalizeVersionedCoreStructureDefinitionUrl(`${base}${id}`, 'R4')).toBe(`${base}${id}`);
      }
      expect(normalizeKnownStructureDefinitionCanonicalUrl(`${base}us-core-Patient`)).toBe(`${base}us-core-patient`);
      expect(normalizeKnownStructureDefinitionCanonicalUrl(`${base}us-core-genderidentity|6.1.0`))
        .toBe(`${base}us-core-genderIdentity|6.1.0`);
    });

    it('routes HL7 UV canonicals only through their owning IG package', async () => {
      const source = await mkdtemp(path.join(tmpdir(), 'sd-loader-'));
      tempDirs.push(source);

      const vulcanUrl = 'http://hl7.org/fhir/uv/vulcan-schedule/StructureDefinition/StudyVisitSoa';

      await writeStructureDefinition(
        source,
        'hl7.fhir.uv.vulcan-schedule.r4#1.0.0-ballot',
        'StructureDefinition-StudyVisitSoa.json',
        vulcanUrl,
        '1.0.0-ballot',
      );
      await writeStructureDefinition(
        source,
        'hl7.fhir.uv.ips#2.0.0',
        'StructureDefinition-StudyVisitSoa.json',
        vulcanUrl,
        '2.0.0',
      );

      expect(isRelevantPackage(
        'hl7.fhir.uv.vulcan-schedule.r4#1.0.0-ballot',
        vulcanUrl,
        'R4',
      )).toBe(true);
      expect(isRelevantPackage(
        'hl7.fhir.uv.ips#2.0.0',
        vulcanUrl,
        'R4',
      )).toBe(false);

      // The ips package ships a file with the same canonical at a higher
      // version. Routing, not the version, decides which one answers.
      await expect(loadFromLocalCache(vulcanUrl, [source], 'R4'))
        .resolves.toMatchObject({ url: vulcanUrl, version: '1.0.0-ballot' });
    });

    it('does not resolve local profiles from a different FHIR version family', async () => {
      const source = await mkdtemp(path.join(tmpdir(), 'sd-loader-'));
      tempDirs.push(source);

      const profileUrl = 'http://hl7.org/fhir/uv/vulcan-schedule/StructureDefinition/SOA-PlanDefinition';
      await writeStructureDefinition(
        source,
        'hl7.fhir.uv.vulcan-schedule#1.0.0',
        'StructureDefinition-SOA-PlanDefinition.json',
        profileUrl,
        '1.0.0',
      );

      await expect(loadFromLocalCache(profileUrl, [source], 'R5')).resolves.toBeNull();
      await expect(loadFromLocalCache(profileUrl, [source], 'R4')).resolves.toMatchObject({
        url: profileUrl,
        fhirVersion: '4.0.1',
      });
    });

    it('does not misroute MII polygener risiko profiles through the ISiK package filter', async () => {
      const source = await mkdtemp(path.join(tmpdir(), 'sd-loader-'));
      tempDirs.push(source);

      const packageDir = path.join(
        source,
        'de.medizininformatikinitiative.kerndatensatz.molgen#2026.0.4',
        'package',
      );
      await mkdir(packageDir, { recursive: true });
      await writeFile(
        path.join(packageDir, 'StructureDefinition-mii-pr-molgen-polygener-risiko-score.json'),
        JSON.stringify({
          resourceType: 'StructureDefinition',
          url: 'https://www.medizininformatik-initiative.de/fhir/ext/modul-molgen/StructureDefinition/polygener-risiko-score',
          version: '2026.0.4',
          fhirVersion: '4.0.1',
          type: 'RiskAssessment',
        }),
      );

      const profileUrl =
        'https://www.medizininformatik-initiative.de/fhir/ext/modul-molgen/StructureDefinition/polygener-risiko-score|2026.0.4';

      expect(isRelevantPackage(
        'de.medizininformatikinitiative.kerndatensatz.molgen#2026.0.4',
        profileUrl,
        'R4',
      )).toBe(true);
      expect(isRelevantPackage(
        'de.gematik.isik-basismodul#4.0.3',
        profileUrl,
        'R4',
      )).toBe(false);

      const sd = await loadFromLocalCache(profileUrl, [source], 'R4');
      expect(sd?.type).toBe('RiskAssessment');
    });

    it('restricts European and IHE Pharmacy canonicals to their owning packages', () => {
      expect(isRelevantPackage(
        'hl7.fhir.eu.eps#1.0.0-xtehr',
        'http://hl7.eu/fhir/eps/StructureDefinition/bundle-eu-eps',
        'R4',
      )).toBe(true);
      expect(isRelevantPackage(
        'de.medizininformatikinitiative.kerndatensatz.medikation#2026.0.1',
        'http://hl7.eu/fhir/eps/StructureDefinition/bundle-eu-eps',
        'R4',
      )).toBe(false);

      expect(isRelevantPackage(
        'hl7.fhir.eu.base#current',
        'http://hl7.eu/fhir/base/StructureDefinition/medication-eu-core',
        'R4',
      )).toBe(true);
      expect(isRelevantPackage(
        'hl7.fhir.us.qicore#8.0.0-ballot',
        'http://hl7.eu/fhir/base/StructureDefinition/medication-eu-core',
        'R4',
      )).toBe(false);

      expect(isRelevantPackage(
        'ihe.pharm.mpd.r4#1.0.0-comment-2',
        'https://profiles.ihe.net/PHARM/MPD/StructureDefinition/ihe-ext-medication-productname',
        'R4',
      )).toBe(true);
      expect(isRelevantPackage(
        'hl7.fhir.uv.ips#2.0.0',
        'https://profiles.ihe.net/PHARM/MPD/StructureDefinition/ihe-ext-medication-productname',
        'R4',
      )).toBe(false);
    });

    it('restricts KBV EAU and FOR canonicals to their owning packages', () => {
      expect(isRelevantPackage(
        'kbv.ita.eau#1.1.0',
        'https://fhir.kbv.de/StructureDefinition/KBV_PR_EAU_Bundle|1.1.0',
        'R4',
      )).toBe(true);
      expect(isRelevantPackage(
        'kbv.basis#1.1.0',
        'https://fhir.kbv.de/StructureDefinition/KBV_PR_EAU_Bundle|1.1.0',
        'R4',
      )).toBe(false);

      expect(isRelevantPackage(
        'kbv.ita.for#1.1.0',
        'https://fhir.kbv.de/StructureDefinition/KBV_PR_FOR_Practitioner|1.1.0',
        'R4',
      )).toBe(true);
      expect(isRelevantPackage(
        'kbv.ita.eau#1.1.0',
        'https://fhir.kbv.de/StructureDefinition/KBV_PR_FOR_Practitioner|1.1.0',
        'R4',
      )).toBe(false);

      expect(isRelevantPackage(
        'kbv.ita.eau#1.1.0',
        'https://fhir.kbv.de/StructureDefinition/KBV_EX_EAU_7_weeks',
        'R4',
      )).toBe(true);
    });

    it('invalidates a local package index when profiles are added or removed', async () => {
      const source = await mkdtemp(path.join(tmpdir(), 'sd-loader-'));
      tempDirs.push(source);

      const packageDir = path.join(source, 'kbv.ita.eau#1.1.0', 'package');
      await mkdir(packageDir, { recursive: true });
      const indexCache = new PackageProfileIndexCache();
      await writeFile(
        path.join(packageDir, 'StructureDefinition-KBV_PR_EAU_Bundle.json'),
        JSON.stringify({
          resourceType: 'StructureDefinition',
          url: 'https://fhir.kbv.de/StructureDefinition/KBV_PR_EAU_Bundle',
          version: '1.1.0',
          fhirVersion: '4.0.1',
          type: 'Bundle',
        }),
      );
      await expect(loadFromLocalCache(
        'https://fhir.kbv.de/StructureDefinition/KBV_PR_EAU_Bundle|1.1.0',
        [source],
        'R4',
        {},
        indexCache,
      )).resolves.toMatchObject({ type: 'Bundle' });

      const compositionPath = path.join(packageDir, 'StructureDefinition-KBV_PR_EAU_Composition.json');
      await writeFile(
        compositionPath,
        JSON.stringify({
          resourceType: 'StructureDefinition',
          url: 'https://fhir.kbv.de/StructureDefinition/KBV_PR_EAU_Composition',
          version: '1.1.0',
          fhirVersion: '4.0.1',
          type: 'Composition',
        }),
      );

      await expect(loadFromLocalCache(
        'https://fhir.kbv.de/StructureDefinition/KBV_PR_EAU_Composition|1.1.0',
        [source],
        'R4',
        {},
        indexCache,
      )).resolves.toMatchObject({ type: 'Composition' });

      await rm(compositionPath);
      await expect(loadFromLocalCache(
        'https://fhir.kbv.de/StructureDefinition/KBV_PR_EAU_Composition|1.1.0',
        [source],
        'R4',
        {},
        indexCache,
      )).resolves.toBeNull();
    });

    // de.fhir.medication publishes under ig.fhir.de, which the name routing
    // sends to de.basisprofil; ePA Medication's examples use its extensions.
    it('finds a canonical the package routing sends elsewhere in the package that declares it', async () => {
      const source = await mkdtemp(path.join(tmpdir(), 'sd-loader-routing-'));
      tempDirs.push(source);
      const extensionUrl = 'http://ig.fhir.de/igs/medication/StructureDefinition/GeneratedDosageInstructionsMeta';
      const identifierUrl = 'http://fhir.de/StructureDefinition/identifier-iknr';
      await writeStructureDefinition(source, 'de.basisprofil.r4#1.5.4', 'StructureDefinition-identifier-iknr.json', identifierUrl, '1.5.4', 'Identifier');
      await writeStructureDefinition(source, 'de.fhir.medication#1.0.7', 'StructureDefinition-GeneratedDosageInstructionsMeta.json', extensionUrl, '1.0.7', 'Extension');
      await writeStructureDefinition(source, 'de.fhir.medication#1.0.7', 'StructureDefinition-identifier-iknr.json', identifierUrl, '9.9.9', 'Identifier');

      expect(isRelevantPackage('de.fhir.medication#1.0.7', extensionUrl, 'R4')).toBe(false);
      await expect(loadFromLocalCache(extensionUrl, [source], 'R4')).resolves.toMatchObject({ url: extensionUrl, version: '1.0.7' });
      // The package the routing prefers still wins where it declares the canonical.
      await expect(loadFromLocalCache(identifierUrl, [source], 'R4')).resolves.toMatchObject({ version: '1.5.4' });
    });

    it('never takes a core canonical from a package other than the core package', async () => {
      const source = await mkdtemp(path.join(tmpdir(), 'sd-loader-core-owner-'));
      tempDirs.push(source);
      const coreUrl = 'http://hl7.org/fhir/StructureDefinition/Patient';
      await writeStructureDefinition(source, 'example.copies#1.0.0', 'StructureDefinition-Patient.json', coreUrl, '4.0.1', 'Patient');

      await expect(loadFromLocalCache(coreUrl, [source], 'R4')).resolves.toBeNull();
    });

    // ePA Medication's examples claim epa-medication-request|1.3.0; the package
    // installs 1.3.2 of it.
    it('leaves a missing explicit patch unresolved while retaining installed editions', async () => {
      const source = await mkdtemp(path.join(tmpdir(), 'sd-loader-same-minor-'));
      tempDirs.push(source);
      const url = 'https://gematik.de/fhir/epa-medication/StructureDefinition/epa-medication-request';
      await writeStructureDefinition(source, 'de.gematik.epa.medication#1.3.4', 'StructureDefinition-epa-medication-request.json', url, '1.3.2', 'MedicationRequest');
      await writeStructureDefinition(source, 'de.gematik.epa.medication#1.2.0', 'StructureDefinition-epa-medication-request.json', url, '1.2.0', 'MedicationRequest');

      await expect(loadFromLocalCache(`${url}|1.3.0`, [source], 'R4')).resolves.toBeNull();
      await expect(loadFromLocalCache(`${url}|1.3.2`, [source], 'R4')).resolves.toMatchObject({ version: '1.3.2' });
      await expect(loadFromLocalCache(`${url}|1.2.0`, [source], 'R4')).resolves.toMatchObject({ version: '1.2.0' });
      await expect(loadFromLocalCache(`${url}|1.4.0`, [source], 'R4')).resolves.toBeNull();
      await expect(loadFromLocalCache(`${url}|1.3.0-ballot`, [source], 'R4')).resolves.toBeNull();
    });
  });
});

describe("sd-loader-load", () => {
  describe('sd-loader loadProfile fallback behavior', () => {
    const tempDirs: string[] = [];

    afterEach(async () => {
      setProfileSource({});
      await Promise.all(tempDirs.map(dir => rm(dir, { recursive: true, force: true })));
      tempDirs.length = 0;
    });

    it('loads an unversioned local profile from the pinned edition without preloading the inventory', async () => {
      const canonical = 'https://profiles.example.test/StructureDefinition/ImagingPatient';
      const packageId = 'example.imaging';
      const source = await mkdtemp(path.join(tmpdir(), 'records-lazy-profile-'));
      tempDirs.push(source);
      for (const version of ['1.0.0', '2.0.0']) {
        const folder = path.join(source, `${packageId}#${version}`, 'package');
        await mkdir(folder, { recursive: true });
        await writeFile(path.join(folder, 'StructureDefinition-ImagingPatient.json'), JSON.stringify({
          resourceType: 'StructureDefinition', id: 'ImagingPatient', url: canonical, version,
          fhirVersion: '4.0.1', name: 'ImagingPatient', status: 'active',
          kind: 'resource', abstract: false, type: 'Patient',
        }));
      }
      const loader = new StructureDefinitionLoader(source, null, {
        autoDownload: false, preloadPackageInventory: false, prewarmProfileSource: false,
        packageVersionPins: { [packageId]: '1.0.0' },
      });
      await loader.waitForInitialization();
      await expect(loader.loadProfile(canonical, 'R4')).resolves.toMatchObject({ url: canonical, version: '1.0.0' });

      const resolveProfile = vi.fn().mockResolvedValue(null);
      setProfileSource({ resolveProfile });
      loader.setProfileResolutionContext({ organizationId: 17, serverId: 23 });
      await expect(loader.loadProfile(canonical, 'R4')).resolves.toBeNull();
      expect(resolveProfile).toHaveBeenCalledExactlyOnceWith(canonical, undefined, undefined,
        { organizationId: 17, serverId: 23, fhirVersion: 'R4' });
    });

    it('uses the pinned core artifact before a different host or memory projection of the same edition', async () => {
      const canonical = 'http://hl7.org/fhir/StructureDefinition/Meta';
      const fixed = { resourceType: 'StructureDefinition', id: 'Meta', url: canonical,
        version: '4.0.1', fhirVersion: '4.0.1', name: 'Meta', status: 'active',
        kind: 'complex-type', abstract: false, type: 'Meta',
        snapshot: { element: [{ id: 'Meta', path: 'Meta', min: 0, max: '*' }] },
      } satisfies StructureDefinition;
      const changed = { ...fixed, description: 'Mutable host projection' };
      const host = vi.fn().mockResolvedValue(changed);
      setProfileSource({ findByUrl: host });
      const source = await mkdtemp(path.join(tmpdir(), 'records-fixed-core-'));
      tempDirs.push(source);
      const folder = path.join(source, 'hl7.fhir.r4.core#4.0.1', 'package');
      await mkdir(folder, { recursive: true });
      await writeFile(path.join(folder, 'StructureDefinition-Meta.json'), JSON.stringify(fixed));
      const ctx = { ...makeScopedContext(canonical, changed), packageSources: [source],
        packageVersionPins: { 'hl7.fhir.r4.core': '4.0.1' } };
      expect(JSON.parse(JSON.stringify(await loadProfile(ctx, canonical, 'R4')))).toEqual(fixed);
      expect(host).not.toHaveBeenCalled();
      const revised = { ...fixed, description: 'Changed artifact' };
      await writeFile(path.join(folder, 'StructureDefinition-Meta.json'), JSON.stringify(revised));
      expect(JSON.parse(JSON.stringify(await loadProfile(ctx, canonical, 'R4')))).toEqual(revised);
    });

    it('cannot replace an absent pinned core artifact with mutable host content in snapshot mode', async () => {
      const canonical = 'http://hl7.org/fhir/StructureDefinition/Meta';
      const profile = { resourceType: 'StructureDefinition', url: canonical, version: '4.0.1',
        fhirVersion: '4.0.1', type: 'Meta' } as StructureDefinition;
      const host = vi.fn().mockResolvedValue(profile);
      setProfileSource({ findByUrl: host });
      const ctx = makeScopedContext(canonical, profile);
      ctx.packageVersionPins = { 'hl7.fhir.r4.core': '4.0.1' };
      ctx.profileSourceContext = { ...ctx.profileSourceContext, terminologySnapshotSha256: 'a'.repeat(64) };
      expect(await loadProfile(ctx, canonical, 'R4')).toBeNull();
      expect(host).not.toHaveBeenCalled();
    });

    it('retains a guarded host lookup for a versioned HL7 extension outside the core type catalog', async () => {
      const canonical = 'http://hl7.org/fhir/StructureDefinition/alternate-reference|5.2.0';
      const profile = { resourceType: 'StructureDefinition', url: canonical.split('|')[0], version: '5.2.0',
        fhirVersion: '4.0.1', type: 'Extension' } as StructureDefinition;
      const host = vi.fn().mockResolvedValue(profile);
      setProfileSource({ findByUrl: host });
      const ctx = makeScopedContext(canonical, profile);
      ctx.cache.clear();
      ctx.packageVersionPins = { 'hl7.fhir.r4.core': '4.0.1' };
      ctx.profileSourceContext = { ...ctx.profileSourceContext, terminologySnapshotSha256: 'a'.repeat(64) };
      expect(await loadProfile(ctx, canonical, 'R4')).toEqual(profile);
      expect(host).toHaveBeenCalledWith(canonical, 'R4', ctx.profileSourceContext);
    });

    it('resolves tenant profiles before trusting a shared in-memory cache hit', async () => {
      const canonical = 'http://hl7.org/fhir/us/core/StructureDefinition/us-core-body-height';
      const globalProfile = {
        resourceType: 'StructureDefinition',
        id: 'global-v8',
        url: canonical,
        version: '8.0.0',
        type: 'Observation',
        fhirVersion: '4.0.1',
      } as StructureDefinition;
      const tenantProfile = { ...globalProfile, id: 'tenant-v7', version: '7.0.0' };
      const resolveProfile = vi.fn().mockResolvedValue(tenantProfile);
      setProfileSource({ resolveProfile });
      const ctx = makeScopedContext(canonical, globalProfile);

      await expect(loadProfile(ctx, canonical, 'R4')).resolves.toMatchObject({
        id: 'tenant-v7',
        version: '7.0.0',
      });
      expect(resolveProfile).toHaveBeenCalledWith(
        canonical,
        undefined,
        ctx.profileResolutionSettings,
        { organizationId: 17, serverId: 23, fhirVersion: 'R4' },
      );
    });

    it('fails the tenant lookup closed when only a shared cached profile exists', async () => {
      const canonical = 'http://hl7.org/fhir/us/core/StructureDefinition/us-core-body-height';
      const globalProfile = {
        resourceType: 'StructureDefinition',
        id: 'global-v8',
        url: canonical,
        version: '8.0.0',
        type: 'Observation',
        fhirVersion: '4.0.1',
      } as StructureDefinition;
      setProfileSource({ resolveProfile: vi.fn().mockResolvedValue(null) });

      await expect(loadProfile(makeScopedContext(canonical, globalProfile), canonical, 'R4'))
        .resolves.toBeNull();
    });

    it('fails the tenant lookup closed when the host has no scoped resolver capability', async () => {
      const canonical = 'http://hl7.org/fhir/us/core/StructureDefinition/us-core-body-height';
      const globalProfile = {
        resourceType: 'StructureDefinition',
        id: 'global-v8',
        url: canonical,
        version: '8.0.0',
        type: 'Observation',
        fhirVersion: '4.0.1',
      } as StructureDefinition;
      setProfileSource({});

      await expect(loadProfile(makeScopedContext(canonical, globalProfile), canonical, 'R4'))
        .resolves.toBeNull();
    });

    it('rejects a centrally resolved tenant profile from the wrong FHIR family', async () => {
      const canonical = 'http://hl7.org/fhir/us/core/StructureDefinition/us-core-body-height';
      const r5Profile = {
        resourceType: 'StructureDefinition',
        id: 'wrong-r5',
        url: canonical,
        version: '8.0.0',
        type: 'Observation',
        fhirVersion: '5.0.0',
      } as StructureDefinition;
      setProfileSource({ resolveProfile: vi.fn().mockResolvedValue(r5Profile) });

      await expect(loadProfile(makeScopedContext(canonical, r5Profile), canonical, 'R4'))
        .resolves.toBeNull();
    });

    it('rejects a centrally resolved tenant profile for another canonical', async () => {
      const canonical = 'http://hl7.org/fhir/us/core/StructureDefinition/us-core-body-height';
      const wrongProfile = {
        resourceType: 'StructureDefinition',
        id: 'wrong-canonical',
        url: 'http://hl7.org/fhir/us/core/StructureDefinition/us-core-patient',
        type: 'Patient',
        fhirVersion: '4.0.1',
      } as StructureDefinition;
      setProfileSource({ resolveProfile: vi.fn().mockResolvedValue(wrongProfile) });

      await expect(loadProfile(makeScopedContext(canonical, wrongProfile), canonical, 'R4'))
        .resolves.toBeNull();
    });

    it('rechecks an earlier public-source miss so newly synchronized profiles load', async () => {
      const canonical = 'https://example.test/fhir/StructureDefinition/DynamicPatient';
      const profile = {
        resourceType: 'StructureDefinition',
        id: 'dynamic-patient',
        url: canonical,
        type: 'Patient',
        fhirVersion: '4.0.1',
      } as StructureDefinition;
      const findByUrl = vi.fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(profile);
      setProfileSource({ findByUrl });
      const ctx: LoadProfileContext = {
        availableProfiles: new Set(),
        packageSources: [],
        cache: new Map(),
        profileLoadPromises: new Map(),
        autoDownload: false,
        registryClient: {} as any,
        packageDownloader: {} as any,
        allowedPackages: [],
        packageVersionPins: {},
        profileSourcesConfig: {
          simplifier: false,
          packageRegistry: false,
        },
        resolvePinnedCanonical: url => url,
      };

      await expect(loadProfile(ctx, canonical, 'R4')).resolves.toBeNull();
      await expect(loadProfile(ctx, canonical, 'R4')).resolves.toMatchObject({
        id: 'dynamic-patient',
        url: canonical,
      });
      expect(findByUrl).toHaveBeenCalledTimes(2);
    });

    it('continues to auto-download when an availableProfiles filesystem hit cannot be loaded', async () => {
      const source = await mkdtemp(path.join(tmpdir(), 'records-sd-loader-'));
      tempDirs.push(source);
      await mkdir(source, { recursive: true });

      const profileUrl = 'https://fhir.kbv.de/StructureDefinition/KBV_PR_FOR_Practitioner|1.1.0';
      const sd: StructureDefinition = {
        resourceType: 'StructureDefinition',
        id: 'KBV-PR-FOR-Practitioner',
        url: 'https://fhir.kbv.de/StructureDefinition/KBV_PR_FOR_Practitioner',
        version: '1.1.0',
        name: 'KBV_PR_FOR_Practitioner',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Practitioner',
        baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Practitioner',
        derivation: 'constraint',
        fhirVersion: '4.0.1',
      };

      setProfileSource({
        fetchExternalProfile: async () => sd,
      });

      const ctx: LoadProfileContext = {
        availableProfiles: new Set([profileUrl]),
        packageSources: [source],
        cache: new Map(),
        profileLoadPromises: new Map(),
        autoDownload: true,
        registryClient: {
          detectPackageForProfile: async () => {
            throw new Error('registry should not be needed when external fallback succeeds');
          },
        } as any,
        packageDownloader: {
          downloadAndInstall: async () => {
            throw new Error('package download should not be needed when external fallback succeeds');
          },
        } as any,
        allowedPackages: ['kbv.ita.for'],
        packageVersionPins: {},
        profileSourcesConfig: {
          simplifier: true,
          packageRegistry: true,
        },
        resolvePinnedCanonical: url => url,
      };

      await expect(loadProfile(ctx, profileUrl, 'R4')).resolves.toMatchObject({
        url: sd.url,
        version: '1.1.0',
      });
    });

    it('loads explicitly versioned local profiles even when the deduped index only lists another package version', async () => {
      const source = await mkdtemp(path.join(tmpdir(), 'records-sd-loader-'));
      tempDirs.push(source);

      const requestedUrl = 'http://fhir.de/StructureDefinition/CodingICD10GM|1.3.2';
      const packageDir = path.join(source, 'de.basisprofil.r4#1.3.2', 'package');
      await mkdir(packageDir, { recursive: true });
      await writeFile(
        path.join(packageDir, 'StructureDefinition-CodingICD10GM.json'),
        JSON.stringify({
          resourceType: 'StructureDefinition',
          id: 'coding-icd10gm',
          url: 'http://fhir.de/StructureDefinition/CodingICD10GM',
          version: '1.3.2',
          name: 'CodingICD10GM',
          status: 'active',
          kind: 'complex-type',
          abstract: false,
          type: 'Coding',
          baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Coding',
          derivation: 'constraint',
          fhirVersion: '4.0.1',
        } satisfies StructureDefinition),
      );

      const ctx: LoadProfileContext = {
        availableProfiles: new Set([
          'http://fhir.de/StructureDefinition/CodingICD10GM',
          'http://fhir.de/StructureDefinition/CodingICD10GM|1.6.0',
        ]),
        packageSources: [source],
        cache: new Map(),
        profileLoadPromises: new Map(),
        autoDownload: false,
        registryClient: {} as any,
        packageDownloader: {} as any,
        allowedPackages: [],
        packageVersionPins: {},
        profileSourcesConfig: {
          simplifier: false,
          packageRegistry: false,
        },
        resolvePinnedCanonical: url => url,
      };

      await expect(loadProfile(ctx, requestedUrl, 'R4')).resolves.toMatchObject({
        url: 'http://fhir.de/StructureDefinition/CodingICD10GM',
        version: '1.3.2',
      });
    });
  });

  function makeScopedContext(
    canonical: string,
    globalProfile: StructureDefinition,
  ): LoadProfileContext {
    return {
      availableProfiles: new Set([canonical]),
      packageSources: [],
      cache: new Map([[`${canonical}:R4`, globalProfile]]),
      profileLoadPromises: new Map(),
      autoDownload: true,
      registryClient: {} as any,
      packageDownloader: {} as any,
      allowedPackages: [],
      packageVersionPins: {},
      profileSourcesConfig: { simplifier: true, packageRegistry: true },
      profileSourceContext: { organizationId: 17, serverId: 23, fhirVersion: 'R4' },
      profileResolutionSettings: { packageDownload: { autoDownload: true } } as any,
      resolvePinnedCanonical: url => url,
    };
  }
});

describe("sd-loader-package-config", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe('SD loader package allowlist', () => {
    it('allows the HL7 SDC package by default', () => {
      vi.stubEnv('FHIR_ALLOWED_PACKAGES', '');

      const allowed = parseAllowedPackages();

      expect(allowed).toContain('hl7.fhir.uv.sdc');
      expect(isPackageAllowed('hl7.fhir.uv.sdc', allowed)).toBe(true);
    });

    it('allows the KBV EAU package by default', () => {
      vi.stubEnv('FHIR_ALLOWED_PACKAGES', '');

      const allowed = parseAllowedPackages();

      expect(allowed).toContain('kbv.ita.eau');
      expect(isPackageAllowed('kbv.ita.eau', allowed)).toBe(true);
    });

    it('allows the KBV FOR package by default', () => {
      vi.stubEnv('FHIR_ALLOWED_PACKAGES', '');

      const allowed = parseAllowedPackages();

      expect(allowed).toContain('kbv.ita.for');
      expect(isPackageAllowed('kbv.ita.for', allowed)).toBe(true);
    });

    it('still honors explicit package restrictions', () => {
      vi.stubEnv('FHIR_ALLOWED_PACKAGES', 'hl7.fhir.us.core');

      const allowed = parseAllowedPackages();

      expect(isPackageAllowed('hl7.fhir.us.core', allowed)).toBe(true);
      expect(isPackageAllowed('hl7.fhir.uv.sdc', allowed)).toBe(false);
    });
  });
});

describe("sd-loader-package-directory-store", () => {
  describe('sd-loader-package-directory-store', () => {
    const dirs: string[] = [];

    afterEach(async () => {
      await flushPersistedDirectoryCanonicals();
      clearPersistedDirectoryCanonicalsCacheForTesting();
      await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
    });

    it('persists directory canonical maps across cold reloads and invalidates on signature change', async () => {
      const tempDir = await mkdtemp(path.join(tmpdir(), 'sd-dir-store-'));
      dirs.push(tempDir);
      const cacheFile = path.join(tempDir, 'dir-cache.json');
      const pkgDir = path.join(tempDir, 'pkg#1.0.0', 'package');
      const canonicals = new Map<string, string[]>([
        ['http://example.org/StructureDefinition/A', ['SD-A.json']],
      ]);

      await recordPersistedDirectoryCanonicals(pkgDir, 'sig-v1', canonicals, cacheFile);
      await flushPersistedDirectoryCanonicals();
      clearPersistedDirectoryCanonicalsCacheForTesting();

      const loaded = await readPersistedDirectoryCanonicals(pkgDir, 'sig-v1', cacheFile);
      expect(loaded?.get('http://example.org/StructureDefinition/A')).toEqual(['SD-A.json']);

      // Mutated signature misses cleanly instead of serving stale filenames.
      await expect(readPersistedDirectoryCanonicals(pkgDir, 'sig-v2', cacheFile)).resolves.toBeNull();

      // Explicit invalidation deletes and persists removal.
      await invalidatePersistedDirectoryCanonicals(pkgDir, cacheFile);
      await flushPersistedDirectoryCanonicals();
      clearPersistedDirectoryCanonicalsCacheForTesting();
      await expect(readPersistedDirectoryCanonicals(pkgDir, 'sig-v1', cacheFile)).resolves.toBeNull();
    });
  });
});

describe("sd-loader-package-scanner", () => {
  describe('sd-loader-package-scanner', () => {
    const tempDirs: string[] = [];

    afterEach(async () => {
      await Promise.all(tempDirs.map(dir => rm(dir, { recursive: true, force: true })));
      tempDirs.length = 0;
    });

    it('indexes versioned canonical aliases for local StructureDefinitions', async () => {
      const packageDir = await mkdtemp(path.join(tmpdir(), 'sd-loader-package-'));
      tempDirs.push(packageDir);

      await mkdir(packageDir, { recursive: true });
      await writeFile(
        path.join(packageDir, 'StructureDefinition-mii-pr-patho-attached-image.json'),
        JSON.stringify({
          resourceType: 'StructureDefinition',
          url: 'https://www.medizininformatik-initiative.de/fhir/ext/modul-patho/StructureDefinition/mii-pr-patho-attached-image',
          version: '2026.0.0',
          fhirVersion: '4.0.1',
          type: 'Media',
        }),
      );

      const availableProfiles = new Set<string>();
      await scanPackageDirectory(packageDir, availableProfiles);

      expect(availableProfiles.has(
        'https://www.medizininformatik-initiative.de/fhir/ext/modul-patho/StructureDefinition/mii-pr-patho-attached-image',
      )).toBe(true);
      expect(availableProfiles.has(
        'https://www.medizininformatik-initiative.de/fhir/ext/modul-patho/StructureDefinition/mii-pr-patho-attached-image|2026.0.0',
      )).toBe(true);
    });

    it('keeps the persistent index valid for deduplicated skipped package versions', async () => {
      const root = await mkdtemp(path.join(tmpdir(), 'sd-loader-cache-'));
      tempDirs.push(root);

      const oldProfile = 'http://example.org/fhir/StructureDefinition/old-profile';
      const latestProfile = 'http://example.org/fhir/StructureDefinition/latest-profile';
      await writeStructureDefinition(root, 'example.fhir.package#1.0.0', 'StructureDefinition-old.json', oldProfile);
      const latestFile = await writeStructureDefinition(
        root,
        'example.fhir.package#2.0.0',
        'StructureDefinition-latest.json',
        latestProfile,
      );

      const externalProfile = 'http://example.org/fhir/StructureDefinition/external-profile';
      const firstProfiles = new Set<string>([externalProfile]);
      const firstScanned = await scanCacheDirectory(root, firstProfiles, {
        indexWriter: createProfileIndexWriter(root),
      });

      expect(firstScanned).toBe(1);
      expect(firstProfiles.has(latestProfile)).toBe(true);
      // Deduplication scans the newest release; the older one stays indexed.
      expect(firstProfiles.has(oldProfile)).toBe(true);

      const index = JSON.parse(await readFile(path.join(root, 'sdloader-profile-index.json'), 'utf-8'));
      expect(index.packages.map((pkg: { name: string }) => pkg.name)).toEqual(['example.fhir.package#2.0.0']);
      expect(index.sourcePackages.map((pkg: { name: string }) => pkg.name).sort()).toEqual([
        'example.fhir.package#1.0.0',
        'example.fhir.package#2.0.0',
      ]);
      expect(index.sourcePackages.every((pkg: { manifestHash: string }) => (
        /^[a-f0-9]{64}$/.test(pkg.manifestHash)
      ))).toBe(true);
      expect(index.profileUrls).toContain(latestProfile);
      expect(index.profileUrls).not.toContain(externalProfile);

      await rm(latestFile);

      const secondProfiles = new Set<string>();
      await scanCacheDirectory(root, secondProfiles);

      expect(secondProfiles.has(latestProfile)).toBe(true);
      expect(secondProfiles.has(oldProfile)).toBe(true);
    });

    it('keeps a build-time index valid after packages are copied with new mtimes', async () => {
      const buildRoot = await mkdtemp(path.join(tmpdir(), 'sd-loader-build-cache-'));
      const runtimeRoot = await mkdtemp(path.join(tmpdir(), 'sd-loader-runtime-cache-'));
      tempDirs.push(buildRoot, runtimeRoot);

      const profile = 'http://example.org/fhir/StructureDefinition/copied-profile';
      await writeStructureDefinition(
        buildRoot,
        'example.fhir.package#1.0.0',
        'StructureDefinition-copied.json',
        profile,
      );
      await scanCacheDirectory(buildRoot, new Set<string>(), {
        indexWriter: createProfileIndexWriter(buildRoot),
      });
      await cp(buildRoot, runtimeRoot, { recursive: true });

      const runtimePackageDir = path.join(runtimeRoot, 'example.fhir.package#1.0.0');
      await utimes(runtimePackageDir, new Date('2030-01-01'), new Date('2030-01-01'));
      const indexPath = path.join(runtimeRoot, 'sdloader-profile-index.json');
      const index = JSON.parse(await readFile(indexPath, 'utf-8'));
      await writeFile(indexPath, JSON.stringify({ ...index, generatedAt: 123 }, null, 2));

      const runtimeProfiles = new Set<string>();
      await scanCacheDirectory(runtimeRoot, runtimeProfiles);

      const unchangedIndex = JSON.parse(await readFile(indexPath, 'utf-8'));
      expect(unchangedIndex.generatedAt).toBe(123);
      expect(runtimeProfiles.has(profile)).toBe(true);
    });

    it('invalidates the persistent index when a package manifest changes', async () => {
      const root = await mkdtemp(path.join(tmpdir(), 'sd-loader-manifest-cache-'));
      tempDirs.push(root);

      await writeStructureDefinition(
        root,
        'example.fhir.package#1.0.0',
        'StructureDefinition-first.json',
        'http://example.org/fhir/StructureDefinition/first-profile',
      );
      await scanCacheDirectory(root, new Set<string>(), {
        indexWriter: createProfileIndexWriter(root),
      });

      const secondProfile = 'http://example.org/fhir/StructureDefinition/second-profile';
      await writeStructureDefinition(
        root,
        'example.fhir.package#1.0.0',
        'StructureDefinition-second.json',
        secondProfile,
      );
      await writePackageManifest(root, 'example.fhir.package#1.0.0', 'updated package metadata');
      const indexPath = path.join(root, 'sdloader-profile-index.json');
      const staleIndexBytes = await readFile(indexPath, 'utf-8');

      const rescannedProfiles = new Set<string>();
      await scanCacheDirectory(root, rescannedProfiles);

      expect(rescannedProfiles.has(secondProfile)).toBe(true);
      expect(await readFile(indexPath, 'utf-8')).toBe(staleIndexBytes);
    });
  });

  async function writeStructureDefinition(
    root: string,
    packageName: string,
    fileName: string,
    url: string,
  ): Promise<string> {
    const packageDir = path.join(root, packageName, 'package');
    await mkdir(packageDir, { recursive: true });
    await writePackageManifest(root, packageName);
    const filePath = path.join(packageDir, fileName);
    await writeFile(
      filePath,
      JSON.stringify({
        resourceType: 'StructureDefinition',
        url,
        version: '1.0.0',
        fhirVersion: '4.0.1',
        type: 'Patient',
      }),
    );
    return filePath;
  }

  async function writePackageManifest(
    root: string,
    packageName: string,
    description = 'test package',
  ): Promise<void> {
    const packageDir = path.join(root, packageName, 'package');
    const [name, version = '0.0.0'] = packageName.split('#');
    await mkdir(packageDir, { recursive: true });
    await writeFile(
      path.join(packageDir, 'package.json'),
      JSON.stringify({ name, version, description }),
    );
  }
});

describe("sd-loader-pinned-canonical", () => {
  describe('pinned canonical fingerprint', () => {
    it('is stable across insertion order and changes when a resolution changes', () => {
      const first = fingerprintPinnedCanonicals(new Map([
        ['http://example.org/Profile/A', 'http://example.org/Profile/A|1.0.0'],
        ['http://example.org/Profile/B', 'http://example.org/Profile/B|2.0.0'],
      ]));
      const reordered = fingerprintPinnedCanonicals(new Map([
        ['http://example.org/Profile/B', 'http://example.org/Profile/B|2.0.0'],
        ['http://example.org/Profile/A', 'http://example.org/Profile/A|1.0.0'],
      ]));
      const changed = fingerprintPinnedCanonicals(new Map([
        ['http://example.org/Profile/A', 'http://example.org/Profile/A|1.0.1'],
        ['http://example.org/Profile/B', 'http://example.org/Profile/B|2.0.0'],
      ]));

      expect(first).toEqual(reordered);
      expect(first.count).toBe(2);
      expect(first.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(changed.sha256).not.toBe(first.sha256);
    });
  });
});

describe("sd-loader-prerelease-package-pin", () => {
  describe('explicit pre-release package selection', () => {
    const directories: string[] = [];
    const canonical = 'http://hl7.eu/fhir/hdr/StructureDefinition/bundle-eu-hdr';
    const packageId = 'hl7.fhir.eu.hdr';

    afterEach(async () => {
      await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
    });

    async function fixture() {
      const source = await mkdtemp(path.join(tmpdir(), 'records-hdr-pin-'));
      directories.push(source);
      const directory = path.join(source, `${packageId}#0.1.0-ballot`, 'package');
      await mkdir(directory, { recursive: true });
      await writeFile(path.join(directory, 'StructureDefinition-bundle-eu-hdr.json'), JSON.stringify({
        resourceType: 'StructureDefinition', url: canonical, version: '0.1.0-draft',
        fhirVersion: '4.0.1', type: 'Bundle',
      }));
      return source;
    }

    // The package is 0.1.0-ballot while the StructureDefinition inside calls
    // itself 0.1.0-draft. A pin names the package, so the mismatch must not
    // make the pin miss.
    it('honors a package pin independently of the StructureDefinition version', async () => {
      const source = await fixture();
      const cache = new PackageProfileIndexCache();
      const pinned = { [packageId]: '0.1.0-ballot' };
      await expect(loadFromLocalCache(canonical, [source], 'R4', pinned, cache))
        .resolves.toMatchObject({ url: canonical, version: '0.1.0-draft' });
      // Reading the same index again through the shared cache must not change
      // the answer.
      await expect(loadFromLocalCache(canonical, [source], 'R4', pinned, cache))
        .resolves.toMatchObject({ url: canonical, version: '0.1.0-draft' });
    });

    it('does not substitute another release, canonical version, or FHIR version', async () => {
      const source = await fixture();
      const pins = { [packageId]: '0.1.0-ballot' };
      await expect(loadFromLocalCache(canonical, [source], 'R4', {
        [packageId]: '0.2.0-ballot',
      })).resolves.toBeNull();
      await expect(loadFromLocalCache(`${canonical}|0.1.0-ballot`, [source], 'R4', pins)).resolves.toBeNull();
      await expect(loadFromLocalCache(canonical, [source], 'R5', pins)).resolves.toBeNull();
    });
  });
});

describe("sd-loader-prerelease-selection", () => {
  const url = 'https://example.test/Profile';
  function candidate(version: string): IndexedProfile {
    return { sourceName: 'example.package#3.0.0', sd: { resourceType: 'StructureDefinition', url, version,
      fhirVersion: '4.0.1', type: 'Patient', name: 'Patient', status: 'draft', kind: 'resource', abstract: false } };
  }
  function index(versions: string[]): PackageProfileIndex {
    return { byUrl: new Map([[url, versions.map(candidate)]]), byVersionedUrl: new Map() };
  }

  describe('within-package prerelease selection', () => {
    it.each([['1.0.0-ballot', '2.0.0-ballot'], ['2.0.0-ballot', '1.0.0-ballot']])('selects the newest prerelease independent of file order (%s, %s)', (first, second) => {
      const profiles = index([first, second]);
      expect(selectExactProfile(profiles, url, undefined, 'R4')?.sd.version).toBe('2.0.0-ballot');
      expect(selectUnversionedCandidate(profiles, url, 'R4')?.sd.version).toBe('2.0.0-ballot');
    });
    it('keeps the release preferred over a newer ballot', () => {
      const profiles = index(['2.0.0-ballot', '1.0.0']);
      expect(selectExactProfile(profiles, url, undefined, 'R4')?.sd.version).toBe('1.0.0');
      expect(selectUnversionedCandidate(profiles, url, 'R4')?.sd.version).toBe('1.0.0');
    });
  });
});

describe("sd-loader-profile-sanitizer", () => {
  const PUBLISHED_VS_1 = '($this as dateTime).toString().length() >= 8';

  function vitalSignsProfile(url: string, baseDefinition: string): StructureDefinition {
    return {
      resourceType: 'StructureDefinition',
      url,
      baseDefinition,
      type: 'Observation',
      snapshot: {
        element: [{
          id: 'Observation.effective[x]',
          path: 'Observation.effective[x]',
          constraint: [{ key: 'vs-1', severity: 'error', human: 'precise to the day', expression: PUBLISHED_VS_1 }],
        }],
      },
    } as unknown as StructureDefinition;
  }

  function vs1Expression(sd: StructureDefinition): string | undefined {
    return sd.snapshot?.element[0].constraint?.[0].expression;
  }

  describe('sanitizeProfile', () => {
    it('corrects vs-1 in vital signs profiles like the reference validator, so a period passes', () => {
      const bodytemp = sanitizeProfile(vitalSignsProfile(
        'http://hl7.org/fhir/StructureDefinition/bodytemp',
        'http://hl7.org/fhir/StructureDefinition/vitalsigns',
      ));
      const vitalsigns = sanitizeProfile(vitalSignsProfile(
        'http://hl7.org/fhir/StructureDefinition/vitalsigns',
        'http://hl7.org/fhir/StructureDefinition/Observation',
      ));

      expect(vs1Expression(bodytemp)).toBe('$this is dateTime implies $this.toString().length() >= 10');
      expect(vs1Expression(vitalsigns)).toBe('$this is dateTime implies $this.toString().length() >= 10');
    });

    it('leaves vs-1 of profiles further down the derivation chain as published', () => {
      const derived = sanitizeProfile(vitalSignsProfile(
        'http://hl7.org/fhir/us/core/StructureDefinition/us-core-blood-pressure',
        'http://hl7.org/fhir/us/core/StructureDefinition/us-core-vital-signs',
      ));

      expect(vs1Expression(derived)).toBe(PUBLISHED_VS_1);
    });

    it('downgrades R4.0.1 ucum-vitals-common required binding on Observation.component.value[x] to extensible', () => {
      const heartrate = {
        resourceType: 'StructureDefinition',
        url: 'http://hl7.org/fhir/StructureDefinition/heartrate',
        baseDefinition: 'http://hl7.org/fhir/StructureDefinition/vitalsigns',
        type: 'Observation',
        snapshot: {
          element: Object.freeze([Object.freeze({
            id: 'Observation.component.value[x]',
            path: 'Observation.component.value[x]',
            binding: Object.freeze({
              strength: 'required',
              valueSet: 'http://hl7.org/fhir/ValueSet/ucum-vitals-common|4.0.1',
            }),
          })]),
        },
      } as unknown as StructureDefinition;

      const sanitized = sanitizeProfile(heartrate);
      expect(sanitized.snapshot?.element[0].binding?.strength).toBe('extensible');
    });

    it('keeps R5 ucum-vitals-common bindings and non-vitalsigns profiles unchanged', () => {
      const r5Heartrate = {
        resourceType: 'StructureDefinition',
        url: 'http://hl7.org/fhir/StructureDefinition/heartrate',
        baseDefinition: 'http://hl7.org/fhir/StructureDefinition/vitalsigns',
        type: 'Observation',
        snapshot: {
          element: [{
            id: 'Observation.component.value[x]:valueQuantity',
            path: 'Observation.component.value[x]',
            sliceName: 'valueQuantity',
            binding: {
              strength: 'required',
              valueSet: 'http://hl7.org/fhir/ValueSet/ucum-vitals-common',
            },
          }],
        },
      } as unknown as StructureDefinition;

      expect(sanitizeProfile(r5Heartrate).snapshot?.element[0].binding?.strength).toBe('required');
    });
  });
});

describe("sd-loader-targeted-profile-read", () => {
  const PROFILE_URL = 'http://example.test/StructureDefinition/Target';

  function structureDefinition(url: string, version: string, type = 'Patient') {
      return JSON.stringify({
          resourceType: 'StructureDefinition', id: 'x', url, version, type,
          kind: 'resource', fhirVersion: '4.0.1',
          snapshot: { element: [{ path: type }] },
      });
  }

  describe('profile lookup reads the files the package index names', () => {
      const roots: string[] = [];

      afterEach(async () => {
          vi.restoreAllMocks();
          await Promise.all(roots.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
      });

      async function packageWith(files: Record<string, string>, index?: unknown): Promise<string> {
          const root = await mkdtemp(path.join(tmpdir(), 'sd-targeted-'));
          roots.push(root);
          const packageDir = path.join(root, 'example#1.0.0', 'package');
          await mkdir(packageDir, { recursive: true });
          for (const [name, body] of Object.entries(files)) {
              await writeFile(path.join(packageDir, name), body);
          }
          if (index !== undefined) await writeFile(path.join(packageDir, '.index.json'), JSON.stringify(index));
          return root;
      }

      // The point of the change: one profile out of a package used to cost a read
      // of every JSON file in it.
      it('opens only the named profile, not the whole package', async () => {
          const noise = Object.fromEntries(Array.from({ length: 20 }, (_, i) =>
              [`StructureDefinition-noise${i}.json`, structureDefinition(`http://example.test/StructureDefinition/N${i}`, '1.0.0')]));
          const root = await packageWith(
              { ...noise, 'StructureDefinition-Target.json': structureDefinition(PROFILE_URL, '2.0.0') },
              {
                  files: [
                      { filename: 'StructureDefinition-Target.json', resourceType: 'StructureDefinition', url: PROFILE_URL, version: '2.0.0' },
                      ...Array.from({ length: 20 }, (_, i) => ({
                          filename: `StructureDefinition-noise${i}.json`, resourceType: 'StructureDefinition',
                          url: `http://example.test/StructureDefinition/N${i}`, version: '1.0.0',
                      })),
                  ],
              },
          );
          const reads = observePackageFileReads();

          await expect(loadFromLocalCache(PROFILE_URL, [root], 'R4', {}, new PackageProfileIndexCache()))
              .resolves.toMatchObject({ url: PROFILE_URL, version: '2.0.0' });

          expect(reads.map(file => path.basename(file))).toContain('StructureDefinition-Target.json');
          expect(reads.map(file => path.basename(file)).filter(name => name.startsWith('StructureDefinition-noise'))).toEqual([]);
      });

      // An index that omits a profile must not make it unreachable.
      it('falls back to the full read when the index names no file for it', async () => {
          const root = await packageWith(
              { 'oddly-named.json': structureDefinition(PROFILE_URL, '3.0.0') },
              { files: [{ filename: 'other.json', resourceType: 'StructureDefinition', url: 'http://example.test/StructureDefinition/Other' }] },
          );

          await expect(loadFromLocalCache(PROFILE_URL, [root], 'R4', {}, new PackageProfileIndexCache()))
              .resolves.toBeNull();
      });

      it('still finds a profile in a package that ships no index', async () => {
          const root = await packageWith({ 'oddly-named.json': structureDefinition(PROFILE_URL, '3.0.0') });

          await expect(loadFromLocalCache(PROFILE_URL, [root], 'R4', {}, new PackageProfileIndexCache()))
              .resolves.toMatchObject({ url: PROFILE_URL, version: '3.0.0' });
      });

      it('picks the requested version from the files the index names', async () => {
          const root = await packageWith(
              {
                  'StructureDefinition-Target-1.json': structureDefinition(PROFILE_URL, '1.0.0'),
                  'StructureDefinition-Target-2.json': structureDefinition(PROFILE_URL, '2.0.0'),
              },
              {
                  files: [
                      { filename: 'StructureDefinition-Target-1.json', resourceType: 'StructureDefinition', url: PROFILE_URL, version: '1.0.0' },
                      { filename: 'StructureDefinition-Target-2.json', resourceType: 'StructureDefinition', url: PROFILE_URL, version: '2.0.0' },
                  ],
              },
          );

          await expect(loadFromLocalCache(`${PROFILE_URL}|1.0.0`, [root], 'R4', {}, new PackageProfileIndexCache()))
              .resolves.toMatchObject({ version: '1.0.0' });
      });

      it('releases the preload deadline once the requested profile returns', async () => {
          vi.useFakeTimers();
          try {
              const results = await loadProfilesBatchWithCache({
                  urls: [PROFILE_URL], fhirVersion: 'R4', cache: new Map(), resolvePinnedCanonical: url => url,
                  loadProfile: async () => JSON.parse(structureDefinition(PROFILE_URL, '1.0.0')),
              });
              expect(results.get(PROFILE_URL)).toMatchObject({ url: PROFILE_URL, version: '1.0.0' });
              expect(vi.getTimerCount()).toBe(0);
          } finally {
              vi.useRealTimers();
          }
      });
  });
});

describe("sd-loader-unindexed-cache", () => {
  function makeStructureDefinition(url: string, version = '1.0.0', type = 'Patient'): string {
    return JSON.stringify({
      resourceType: 'StructureDefinition',
      id: url.split('/').pop(),
      url,
      version,
      type,
      kind: 'resource',
      fhirVersion: '4.0.1',
      snapshot: { element: [{ path: type }] },
    });
  }

  describe('sd-loader unindexed package directory caching', () => {
    const roots: string[] = [];

    afterEach(async () => {
      vi.restoreAllMocks();
      clearSharedPackageProfileIndexCaches();
      await Promise.all(roots.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
    });

    it('ignores parent package root files when package/ content directory exists', async () => {
      const root = await mkdtemp(path.join(tmpdir(), 'sd-parent-skip-'));
      roots.push(root);
      const pkgRoot = path.join(root, 'example.nested#1.0.0');
      const contentDir = path.join(pkgRoot, 'package');
      await mkdir(contentDir, { recursive: true });
      await writeFile(path.join(contentDir, 'package.json'), JSON.stringify({ name: 'example.nested', version: '1.0.0' }));
      await writeFile(
        path.join(contentDir, 'StructureDefinition-inside.json'),
        makeStructureDefinition('http://example.test/StructureDefinition/Inside'),
      );
      await writeFile(
        path.join(pkgRoot, 'StructureDefinition-parent-leak.json'),
        makeStructureDefinition('http://example.test/StructureDefinition/ParentLeak'),
      );
      await writeFile(path.join(pkgRoot, '.records-prepared-profiles.json'), '{"corrupt-parent":true}');

      const reads = observePackageFileReads();
      const indexCache = new PackageProfileIndexCache();

      await expect(
        loadFromLocalCache('http://example.test/StructureDefinition/ParentLeak', [root], 'R4', {}, indexCache),
      ).resolves.toBeNull();
      expect(reads.some(file => path.basename(file) === '.records-prepared-profiles.json')).toBe(false);
      expect(reads.some(file => path.basename(file) === 'StructureDefinition-parent-leak.json')).toBe(false);
    });

    it('caches unindexed directory canonicals across misses and invalidates on directory changes', async () => {
      const root = await mkdtemp(path.join(tmpdir(), 'sd-unindexed-cache-'));
      roots.push(root);
      const contentDir = path.join(root, 'example.unindexed#1.0.0', 'package');
      await mkdir(contentDir, { recursive: true });
      await writeFile(path.join(contentDir, 'package.json'), JSON.stringify({ name: 'example.unindexed', version: '1.0.0' }));
      await writeFile(
        path.join(contentDir, 'StructureDefinition-existing.json'),
        makeStructureDefinition('http://example.test/StructureDefinition/Existing'),
      );

      const indexCache = new PackageProfileIndexCache();
      const reads = observePackageFileReads();

      await expect(
        loadFromLocalCache('http://example.test/StructureDefinition/AbsentA', [root], 'R4', {}, indexCache),
      ).resolves.toBeNull();
      const readsAfterFirstMiss = reads.length;
      expect(reads.some(file => path.basename(file) === 'StructureDefinition-existing.json')).toBe(true);

      // Second miss for a different canonical must reuse the cached directory index (no re-read).
      await expect(
        loadFromLocalCache('http://example.test/StructureDefinition/AbsentB', [root], 'R4', {}, indexCache),
      ).resolves.toBeNull();
      expect(reads.length).toBe(readsAfterFirstMiss);

      // Adding a profile to the unindexed directory updates its stat signature and makes it discoverable.
      await writeFile(
        path.join(contentDir, 'StructureDefinition-added.json'),
        makeStructureDefinition('http://example.test/StructureDefinition/AbsentB'),
      );
      await expect(
        loadFromLocalCache('http://example.test/StructureDefinition/AbsentB', [root], 'R4', {}, indexCache),
      ).resolves.toMatchObject({ url: 'http://example.test/StructureDefinition/AbsentB' });
    });
  });
});

describe("sd-loader-unreadable-store", () => {
  const PROFILE_URL = 'http://hl7.org/fhir/StructureDefinition/Patient';

  describe('sd-loader read failures', () => {
    const tempDirs: string[] = [];

    beforeEach(() => resetPackageStoreDiagnostics());

    afterEach(async () => {
      vi.restoreAllMocks();
      await Promise.all(tempDirs.map(dir => rm(dir, { recursive: true, force: true })));
      tempDirs.length = 0;
    });

    // A store that cannot be listed used to answer exactly like an empty one, so
    // every profile it holds resolved as "not found" with nothing said anywhere.
    // The permission failure is injected rather than made with chmod, which a
    // root-owned CI container would not feel.
    it('names a package store it could not list', async () => {
      const source = await mkdtemp(path.join(tmpdir(), 'sd-loader-unreadable-'));
      tempDirs.push(source);
      vi.spyOn(fsPromises, 'readdir').mockRejectedValue(
        Object.assign(new Error('permission denied'), { code: 'EACCES' }),
      );
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined as never);

      await expect(loadFromLocalCache(PROFILE_URL, [source], 'R4')).resolves.toBeNull();

      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('treated as empty'),
        expect.objectContaining({ failureCode: 'EACCES' }),
      );
    });

    // A package directory that cannot be listed answers "holds no JSON", which
    // drops the package from the scan entirely — an installed IG simply stops
    // resolving, with nothing said anywhere.
    it('names a package directory it could not list', async () => {
      const source = await mkdtemp(path.join(tmpdir(), 'sd-loader-package-unreadable-'));
      tempDirs.push(source);
      vi.spyOn(fsPromises, 'readdir').mockRejectedValue(
        Object.assign(new Error('permission denied'), { code: 'EACCES' }),
      );
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined as never);

      await selectPackageVersions({
        sourcePath: source,
        packageVersions: new Map([['hl7.fhir.r4.core', [
          { name: 'hl7.fhir.r4.core#4.0.1', version: '4.0.1' },
          { name: 'hl7.fhir.r4.core#4.0.0', version: '4.0.0' },
        ]]]),
        packageVersionPins: {},
        deduplicateEnabled: true,
      });

      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('treated as empty'),
        expect.objectContaining({ failureCode: 'EACCES' }),
      );
    });

    it('stays silent for a store that is simply not installed', async () => {
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined as never);

      await expect(
        loadFromLocalCache(PROFILE_URL, [path.join(tmpdir(), 'sd-loader-absent-store')], 'R4'),
      ).resolves.toBeNull();

      expect(warn).not.toHaveBeenCalled();
    });

    // The listing found the file, so a parse failure means an installed profile
    // is being dropped from the index rather than one that was never there.
    it('names a profile file it could not parse', async () => {
      const source = await mkdtemp(path.join(tmpdir(), 'sd-loader-broken-'));
      tempDirs.push(source);
      const packageDir = path.join(source, 'hl7.fhir.r4.core#4.0.1', 'package');
      await mkdir(packageDir, { recursive: true });
      await writeFile(path.join(packageDir, 'StructureDefinition-Patient.json'), '{ not json');
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined as never);

      await expect(
        loadFromLocalCache(PROFILE_URL, [source], 'R4', {}, new PackageProfileIndexCache()),
      ).resolves.toBeNull();

      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('being skipped'),
        expect.objectContaining({ failureCode: 'unknown' }),
      );
    });
  });
});
