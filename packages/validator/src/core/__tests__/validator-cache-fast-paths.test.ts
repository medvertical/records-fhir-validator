import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_ENGINE_VALIDATION_SETTINGS_R4 as DEFAULT_VALIDATION_SETTINGS_R4,
  createDefaultEngineValidationSettings as createDefaultValidationSettings,
} from '@records-fhir/validation-types';
import { logger } from '../../logger.js';
import { setProfileSource, type ProfileSource } from '../../persistence/index.js';
import { recordProfilePackageProvenance } from '../../package/canonical-pin-provenance.js';
import { clearCanonicalPinCaches } from '../../package/canonical-pin-context.js';
import {
  currentPreparedPackageBasis,
  isPackageCatalogPreparationActive,
  preparedPackageCatalog,
  withPackageCatalogPreparation,
} from '../package-catalog-preparation.js';
import {
  isPreparedProfileDefinition,
  preparedProfileBasis,
} from '../prepared-profile-definitions.js';
import { SnapshotGenerator } from '../snapshot-generator.js';
import { StructureDefinitionLoader } from '../structure-definition-loader.js';
import { RecordsValidator } from '../validator-engine.js';
import type { StructureDefinition } from '../structure-definition-types.js';
import { validateRecordsBatch, type RecordsBatchValidationContext } from '../validator-batch-validation.js';
import { loadProfileForValidation } from '../profile-snapshot-loading.js';
import {
  createOfflineProfileConformanceReuse,
  createProfileConformanceCheck,
} from '../multi-aspect-profile-conformance.js';
import type { MultiAspectDeps } from '../multi-aspect-dependencies.js';
import type { ValidateOneFn } from '../multi-aspect-types.js';
import { ValueSetValidator } from '../../validators/valueset-validator.js';

const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  setProfileSource({});
  clearCanonicalPinCaches();
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function createTempPackageRoot(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'records-cache-fast-paths-'));
  tempDirs.push(root);
  return root;
}

function makeCorePatient(description = 'Core Patient'): StructureDefinition {
  return {
    resourceType: 'StructureDefinition',
    id: 'Patient',
    url: 'http://hl7.org/fhir/StructureDefinition/Patient',
    version: '4.0.1',
    fhirVersion: '4.0.1',
    name: 'Patient',
    status: 'active',
    kind: 'resource',
    abstract: false,
    type: 'Patient',
    description,
    snapshot: {
      element: [
        { id: 'Patient', path: 'Patient', min: 0, max: '*' },
        { id: 'Patient.active', path: 'Patient.active', min: 0, max: '1', type: [{ code: 'boolean' }] },
      ],
    },
  };
}

describe('validator cache fast paths', () => {
  it('reuses SnapshotGenerator results inside withPackageCatalogPreparation without reloading base profiles', async () => {
    const root = await createTempPackageRoot();
    const coreDir = path.join(root, 'hl7.fhir.r4.core#4.0.1', 'package');
    const igDir = path.join(root, 'example.ig#1.0.0', 'package');
    await mkdir(coreDir, { recursive: true });
    await mkdir(igDir, { recursive: true });
    const corePatient = makeCorePatient();
    const derivedUrl = 'https://example.test/StructureDefinition/DerivedPatient';
    const derived: StructureDefinition = {
      resourceType: 'StructureDefinition',
      id: 'DerivedPatient',
      url: derivedUrl,
      version: '1.0.0',
      fhirVersion: '4.0.1',
      name: 'DerivedPatient',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'Patient',
      baseDefinition: corePatient.url,
      differential: { element: [{ id: 'Patient.active', path: 'Patient.active', min: 1 }] },
    };
    await writeFile(path.join(coreDir, 'package.json'), JSON.stringify({ name: 'hl7.fhir.r4.core', version: '4.0.1', fhirVersions: ['4.0.1'] }));
    await writeFile(path.join(coreDir, 'StructureDefinition-Patient.json'), JSON.stringify(corePatient));
    await writeFile(path.join(igDir, 'package.json'), JSON.stringify({ name: 'example.ig', version: '1.0.0', fhirVersions: ['4.0.1'] }));
    await writeFile(path.join(igDir, 'StructureDefinition-DerivedPatient.json'), JSON.stringify(derived));

    const loader = new StructureDefinitionLoader(root, null, { autoDownload: false, prewarmProfileSource: false });
    await loader.waitForInitialization();
    loader.setPackageVersionPins({ 'hl7.fhir.r4.core': '4.0.1' });
    const generator = new SnapshotGenerator(loader);

    await withPackageCatalogPreparation(async () => {
      const loaded = await loader.loadProfile(`${derivedUrl}|1.0.0`, 'R4');
      expect(loaded).not.toBeNull();
      const loadRefSpy = vi.spyOn(loader, 'loadReferencedProfile');
      const first = await generator.generateSnapshot(loaded!, { fhirVersion: 'R4' });
      const second = await generator.generateSnapshot(loaded!, { fhirVersion: 'R4' });
      expect(first.find(el => el.path === 'Patient.active')?.min).toBe(1);
      expect(second.find(el => el.path === 'Patient.active')?.min).toBe(1);
      expect(second).not.toBe(first);
      expect(loadRefSpy).toHaveBeenCalledTimes(1);

      const materialized = await loadProfileForValidation(loader, generator, `${derivedUrl}|1.0.0`, 'R4');
      expect(materialized?.snapshot?.element?.length).toBeGreaterThan(0);
      expect(isPreparedProfileDefinition(materialized)).toBe(true);
      expect(preparedProfileBasis(materialized!)).toBe(currentPreparedPackageBasis());
    });
  });

  it('does not invalidate SDLoader scope on unrelated settings changes but does on profile-resolution changes', async () => {
    const root = await createTempPackageRoot();
    const loader = new StructureDefinitionLoader(root, null, { autoDownload: false, prewarmProfileSource: false });
    await loader.waitForInitialization();

    const first = structuredClone(DEFAULT_VALIDATION_SETTINGS_R4);
    first.performance.batchSize = 10;
    loader.setProfileResolutionContext({ organizationId: 1, serverId: 2 }, first);
    const scope1 = loader.getDependencyCaptureScope();

    const unrelated = structuredClone(first);
    unrelated.performance.batchSize = 50;
    unrelated.advisorRules = [{ id: 'r1', enabled: true, priority: 1, match: {}, action: 'suppress' }];
    loader.setProfileResolutionContext({ organizationId: 1, serverId: 2 }, unrelated);
    expect(loader.getDependencyCaptureScope()).toBe(scope1);

    const resolveProfile = vi.fn<NonNullable<ProfileSource['resolveProfile']>>(async (_url, _version, supplied) => {
      expect(supplied?.performance.batchSize).toBe(50);
      return null;
    });
    setProfileSource({ resolveProfile });
    await loader.loadProfile('https://example.test/StructureDefinition/TenantOnly', 'R4');
    expect(resolveProfile).toHaveBeenCalledTimes(1);

    const resolutionChange = structuredClone(unrelated);
    resolutionChange.mode = 'offline';
    loader.setProfileResolutionContext({ organizationId: 1, serverId: 2 }, resolutionChange);
    expect(loader.getDependencyCaptureScope()).not.toBe(scope1);
  });

  it('uses batch cache for core URLs while keeping tenant URLs on resolveProfile', async () => {
    const root = await createTempPackageRoot();
    const loader = new StructureDefinitionLoader(root, null, { autoDownload: false, prewarmProfileSource: false });
    await loader.waitForInitialization();
    const corePatient = makeCorePatient();
    loader.cacheProfile(corePatient.url, corePatient, 'R4');
    const tenantUrl = 'https://example.test/StructureDefinition/TenantPatient';
    const tenantProfile: StructureDefinition = { ...corePatient, url: tenantUrl, version: '1.0.0' };
    const resolveProfile = vi.fn<NonNullable<ProfileSource['resolveProfile']>>(async () => tenantProfile);
    setProfileSource({ resolveProfile });
    loader.setProfileResolutionContext({ organizationId: 42 }, structuredClone(DEFAULT_VALIDATION_SETTINGS_R4));

    const loadProfileSpy = vi.spyOn(loader, 'loadProfile');
    const batch = await loader.loadProfilesBatch([corePatient.url, tenantUrl], 'R4');
    expect(batch.get(corePatient.url)?.url).toBe(corePatient.url);
    expect(batch.get(tenantUrl)?.url).toBe(tenantUrl);
    expect(resolveProfile).toHaveBeenCalledTimes(1);
    expect(loadProfileSpy).toHaveBeenCalledTimes(1);
    expect(loadProfileSpy).toHaveBeenCalledWith(tenantUrl, 'R4');
  });

  it('avoids warm local package reloads for unchanged pinned core files and detects file overwrites', async () => {
    const root = await createTempPackageRoot();
    const coreDir = path.join(root, 'hl7.fhir.r4.core#4.0.1', 'package');
    await mkdir(coreDir, { recursive: true });
    const filePath = path.join(coreDir, 'StructureDefinition-Patient.json');
    await writeFile(path.join(coreDir, 'package.json'), JSON.stringify({ name: 'hl7.fhir.r4.core', version: '4.0.1', fhirVersions: ['4.0.1'] }));
    await writeFile(filePath, JSON.stringify(makeCorePatient('Initial')));

    const loader = new StructureDefinitionLoader(root, null, { autoDownload: false, prewarmProfileSource: false });
    await loader.waitForInitialization();
    loader.setPackageVersionPins({ 'hl7.fhir.r4.core': '4.0.1' });

    const infoSpy = vi.spyOn(logger, 'info');
    const first = await loader.loadProfile('http://hl7.org/fhir/StructureDefinition/Patient', 'R4');
    const second = await loader.loadProfile('http://hl7.org/fhir/StructureDefinition/Patient', 'R4');
    expect(first?.description).toBe('Initial');
    expect(second?.description).toBe('Initial');
    const localLoadLogs = () => infoSpy.mock.calls.filter(([msg]) => msg === '[SDLoader] Loaded profile from local package source').length;
    expect(localLoadLogs()).toBe(1);

    await writeFile(filePath, JSON.stringify(makeCorePatient('Updated on disk')));
    const third = await loader.loadProfile('http://hl7.org/fhir/StructureDefinition/Patient', 'R4');
    expect(third?.description).toBe('Updated on disk');
    expect(localLoadLogs()).toBe(2);
  });

  it('skips no-op ValueSetValidator.setResolutionConfig updates and logs only on real changes', () => {
    const validator = new ValueSetValidator();
    const infoSpy = vi.spyOn(logger, 'info');
    const config = { strategy: 'local-only' as const, servers: [] };
    validator.setResolutionConfig(config);
    validator.setResolutionConfig(config);
    validator.setResolutionConfig({ ...config });
    const updates = () => infoSpy.mock.calls.filter(([msg]) =>
      typeof msg === 'string' && msg.includes('[ValueSetValidator] Resolution config updated')).length;
    expect(updates()).toBe(1);

    validator.setResolutionConfig({ strategy: 'local-first', servers: [] });
    expect(updates()).toBe(2);
  });

  it('prepares package catalog per profiled resource in onResourceValidated batches and verifies before callback', async () => {
    const profileUrl = 'https://example.test/StructureDefinition/ObservedPatient';
    const structureDef = { ...makeCorePatient(), url: profileUrl };
    const read = vi.fn(async () => 'catalog-data');
    let activeDuringValidation = false;
    let activeDuringCallback: boolean | undefined;

    const ctx = {
      sdLoader: {
        loadProfile: vi.fn(async () => structureDef),
        loadProfilesBatch: vi.fn(async () => new Map([[profileUrl, structureDef]])),
        setProfileResolutionContext: vi.fn(),
      },
      profileCache: { get: vi.fn(), set: vi.fn() },
      snapshotGenerator: {},
      structuralExecutor: {
        validate: vi.fn(async () => {
          activeDuringValidation = isPackageCatalogPreparationActive();
          await preparedPackageCatalog('test-key', read);
          await preparedPackageCatalog('test-key', read);
          return [];
        }),
      },
      profileExecutor: { validate: vi.fn(async () => []) },
      terminologyExecutor: { validate: vi.fn(async () => []) },
      referenceExecutor: { validate: vi.fn(async () => []) },
      invariantExecutor: { validate: vi.fn(async () => []) },
      metadataExecutor: { validate: vi.fn(async () => []) },
      customRuleExecutor: { validate: vi.fn(async () => []) },
      terminologyResourceValidator: { validate: vi.fn(() => []) },
      bestPracticeValidator: { validate: vi.fn(() => []) },
      strictMode: false,
    } as unknown as RecordsBatchValidationContext;

    const onResourceValidated = vi.fn(() => {
      activeDuringCallback = isPackageCatalogPreparationActive();
    });

    await validateRecordsBatch(
      [{ resourceType: 'Patient', id: 'p1', meta: { profile: [profileUrl] } }],
      {
        fhirVersion: 'R4',
        aspects: ['structural', 'profile'],
        settings: createDefaultValidationSettings('R4'),
        onResourceValidated,
      },
      ctx,
    );

    expect(activeDuringValidation).toBe(true);
    expect(activeDuringCallback).toBe(false);
    expect(onResourceValidated).toHaveBeenCalledTimes(1);
    // 1 initial read + 1 end-of-preparation verification read (not 2 uncached reads)
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('enables ProfileConformanceReuse for all deterministic aspects within withPackageCatalogPreparation', async () => {
    const reuse = createOfflineProfileConformanceReuse({
      hasLiveInputs: false,
      executors: new Set(['structural', 'profile', 'terminology', 'reference', 'invariant', 'metadata', 'custom_rule']),
    });
    expect(reuse).toBeDefined();

    const profileUrl = 'https://example.test/StructureDefinition/PackagedPatient';
    const profile: StructureDefinition = { ...makeCorePatient(), url: profileUrl };
    recordProfilePackageProvenance(profile, 'example.pkg#1.0.0');
    const owner = {};
    const sdLoader = {
      loadProfile: vi.fn(async () => profile),
      getDependencyCaptureScope: () => owner,
    } as unknown as MultiAspectDeps['sdLoader'];
    const validateOne = vi.fn<ValidateOneFn>(async () => ({
      isValid: true,
      aspects: [{ aspect: 'profile', issues: [], validationTime: 0, isValid: true }],
    }));

    const patient = { resourceType: 'Patient', id: 'p-1' };
    await withPackageCatalogPreparation(async () => {
      const check = createProfileConformanceCheck({
        sdLoader,
        validateOne,
        fhirVersion: 'R4',
        recursionDepth: 0,
        reuse,
      })!;
      await expect(check(patient, profileUrl)).resolves.toBe(true);
      await expect(check(patient, profileUrl)).resolves.toBe(true);
    });
    expect(validateOne).toHaveBeenCalledTimes(1);

    // Separate preparation basis must re-evaluate rather than borrowing from a closed preparation.
    await withPackageCatalogPreparation(async () => {
      const check = createProfileConformanceCheck({
        sdLoader,
        validateOne,
        fhirVersion: 'R4',
        recursionDepth: 0,
        reuse,
      })!;
      await expect(check(patient, profileUrl)).resolves.toBe(true);
    });
    expect(validateOne).toHaveBeenCalledTimes(2);
  });

  it('coalesces and reuses verified-basis snapshots across separate SnapshotGenerator instances even with cacheResults: false', async () => {
    const root = await createTempPackageRoot();
    const coreDir = path.join(root, 'hl7.fhir.r4.core#4.0.1', 'package');
    const igDir = path.join(root, 'example.ext#1.0.0', 'package');
    await mkdir(coreDir, { recursive: true });
    await mkdir(igDir, { recursive: true });
    const coreExtension: StructureDefinition = {
      resourceType: 'StructureDefinition',
      id: 'Extension',
      url: 'http://hl7.org/fhir/StructureDefinition/Extension',
      version: '4.0.1',
      fhirVersion: '4.0.1',
      name: 'Extension',
      status: 'active',
      kind: 'complex-type',
      abstract: false,
      type: 'Extension',
      snapshot: {
        element: [
          { id: 'Extension', path: 'Extension', min: 0, max: '*' },
          { id: 'Extension.url', path: 'Extension.url', min: 1, max: '1', type: [{ code: 'uri' }] },
          { id: 'Extension.value[x]', path: 'Extension.value[x]', min: 0, max: '1', type: [{ code: 'string' }] },
        ],
      },
    };
    const extUrl = 'https://example.test/StructureDefinition/MyExtension';
    const extProfile: StructureDefinition = {
      resourceType: 'StructureDefinition',
      id: 'MyExtension',
      url: extUrl,
      version: '1.0.0',
      fhirVersion: '4.0.1',
      name: 'MyExtension',
      status: 'active',
      kind: 'complex-type',
      abstract: false,
      type: 'Extension',
      baseDefinition: coreExtension.url,
      differential: { element: [{ id: 'Extension.value[x]', path: 'Extension.value[x]', min: 1 }] },
    };
    await writeFile(path.join(coreDir, 'package.json'), JSON.stringify({ name: 'hl7.fhir.r4.core', version: '4.0.1', fhirVersions: ['4.0.1'] }));
    await writeFile(path.join(coreDir, 'StructureDefinition-Extension.json'), JSON.stringify(coreExtension));
    await writeFile(path.join(igDir, 'package.json'), JSON.stringify({ name: 'example.ext', version: '1.0.0', fhirVersions: ['4.0.1'] }));
    await writeFile(path.join(igDir, 'StructureDefinition-MyExtension.json'), JSON.stringify(extProfile));

    const loader = new StructureDefinitionLoader(root, null, { autoDownload: false, prewarmProfileSource: false });
    await loader.waitForInitialization();

    const infoSpy = vi.spyOn(logger, 'info');
    const generatingLogs = () => infoSpy.mock.calls.filter(([msg]) => msg === '[SnapshotGenerator] Generating snapshot').length;
    const localLoadLogs = () => infoSpy.mock.calls.filter(([msg]) => msg === '[SDLoader] Loaded profile from local package source').length;

    // First preparation: concurrent + sequential throwaway SnapshotGenerator(loader) with cacheResults: false
    await withPackageCatalogPreparation(async () => {
      const loaded = (await loader.loadProfile(`${extUrl}|1.0.0`, 'R4'))!;
      const genA = new SnapshotGenerator(loader);
      const genB = new SnapshotGenerator(loader);
      const [first, second] = await Promise.all([
        genA.generateSnapshot(loaded, { fhirVersion: 'R4', cacheResults: false }),
        genB.generateSnapshot(loaded, { fhirVersion: 'R4', cacheResults: false }),
      ]);
      expect(first.find(el => el.path === 'Extension.value[x]')?.min).toBe(1);
      expect(second.find(el => el.path === 'Extension.value[x]')?.min).toBe(1);
      expect(second).not.toBe(first);
      first.find(el => el.path === 'Extension.value[x]')!.min = 0;

      const third = await new SnapshotGenerator(loader).generateSnapshot(loaded, { fhirVersion: 'R4', cacheResults: false });
      expect(third.find(el => el.path === 'Extension.value[x]')?.min).toBe(1);
      expect(generatingLogs()).toBe(1);
      expect(genA.getCacheStats().size).toBe(0);
      expect(genB.getCacheStats().size).toBe(0);
    });

    const loadsAfterPrep1 = localLoadLogs();
    // Second preparation (unpinned core): base Extension refreshes basis via VerifiedLocalProfileCache with 0 disk reloads,
    // so Tier-1 verifiedBasis still reuses across throwaway SnapshotGenerator calls inside Prep 2.
    await withPackageCatalogPreparation(async () => {
      const loaded = (await loader.loadProfile(`${extUrl}|1.0.0`, 'R4'))!;
      await new SnapshotGenerator(loader).generateSnapshot(loaded, { fhirVersion: 'R4', cacheResults: false });
      await new SnapshotGenerator(loader).generateSnapshot(loaded, { fhirVersion: 'R4', cacheResults: false });
      expect(generatingLogs()).toBe(2);
    });
    expect(localLoadLogs()).toBe(loadsAfterPrep1);
  });

  it('shares stat-verified local profiles across separate scoped loaders and skips no-op allowlist reordering', async () => {
    const root = await createTempPackageRoot();
    const coreDir = path.join(root, 'hl7.fhir.r4.core#4.0.1', 'package');
    await mkdir(coreDir, { recursive: true });
    const filePath = path.join(coreDir, 'StructureDefinition-Patient.json');
    await writeFile(path.join(coreDir, 'package.json'), JSON.stringify({ name: 'hl7.fhir.r4.core', version: '4.0.1', fhirVersions: ['4.0.1'] }));
    await writeFile(filePath, JSON.stringify(makeCorePatient('Scoped V1')));

    const loaderA = new StructureDefinitionLoader(root, null, {
      autoDownload: false,
      prewarmProfileSource: false,
      preloadPackageInventory: false,
      allowedPackages: ['kbv.*', 'de.basisprofil.*'],
    });
    const loaderB = new StructureDefinitionLoader(root, null, {
      autoDownload: false,
      prewarmProfileSource: false,
      preloadPackageInventory: false,
      allowedPackages: ['kbv.*', 'de.basisprofil.*'],
    });
    await Promise.all([loaderA.waitForInitialization(), loaderB.waitForInitialization()]);

    const infoSpy = vi.spyOn(logger, 'info');
    const localLoadLogs = () => infoSpy.mock.calls.filter(([msg]) => msg === '[SDLoader] Loaded profile from local package source').length;
    const allowedLogs = () => infoSpy.mock.calls.filter(([msg]) => msg === '[SDLoader] Allowed packages updated').length;

    const fromA = await loaderA.loadProfile('http://hl7.org/fhir/StructureDefinition/Patient', 'R4');
    const fromB = await loaderB.loadProfile('http://hl7.org/fhir/StructureDefinition/Patient', 'R4');
    expect(fromA?.description).toBe('Scoped V1');
    expect(fromB?.description).toBe('Scoped V1');
    expect(localLoadLogs()).toBe(1);

    // Reordering / duplicating allowedPackages is a no-op and does not rotate capture scope.
    const scopeBefore = loaderA.getDependencyCaptureScope();
    loaderA.setAllowedPackages(['de.basisprofil.*', 'kbv.*', 'kbv.*']);
    expect(loaderA.getDependencyCaptureScope()).toBe(scopeBefore);
    expect(allowedLogs()).toBe(0);

    // Overwriting on disk invalidates the shared stat-verified cache immediately.
    await writeFile(filePath, JSON.stringify(makeCorePatient('Scoped V2')));
    const loaderC = new StructureDefinitionLoader(root, null, {
      autoDownload: false,
      prewarmProfileSource: false,
      preloadPackageInventory: false,
    });
    await loaderC.waitForInitialization();
    const fromC = await loaderC.loadProfile('http://hl7.org/fhir/StructureDefinition/Patient', 'R4');
    expect(fromC?.description).toBe('Scoped V2');
    expect(localLoadLogs()).toBe(2);

    // Lazy scoped validator avoids noisy unavailable/config info logs.
    infoSpy.mockClear();
    const lazyValidator = new RecordsValidator({
      packageCachePath: root,
      bundledProfilesPath: null,
      autoDownload: false,
      prewarmProfileSource: false,
      preloadPackageInventory: false,
    });
    await lazyValidator.waitForInitialization();
    expect(infoSpy.mock.calls.some(([msg]) =>
      typeof msg === 'string' && (msg.includes('Validator not available') || msg.includes('Package sources configured')))).toBe(false);
  });

  it('coalesces concurrent local package loads for the same profile across parallel callers', async () => {
    const root = await createTempPackageRoot();
    const coreDir = path.join(root, 'hl7.fhir.r4.core#4.0.1', 'package');
    await mkdir(coreDir, { recursive: true });
    await writeFile(path.join(coreDir, 'package.json'), JSON.stringify({ name: 'hl7.fhir.r4.core', version: '4.0.1', fhirVersions: ['4.0.1'] }));
    await writeFile(path.join(coreDir, 'StructureDefinition-Patient.json'), JSON.stringify(makeCorePatient('Concurrent V1')));

    const loader = new StructureDefinitionLoader(root, null, {
      autoDownload: false,
      prewarmProfileSource: false,
      preloadPackageInventory: false,
    });
    const loaderB = new StructureDefinitionLoader(root, null, {
      autoDownload: false,
      prewarmProfileSource: false,
      preloadPackageInventory: false,
    });
    await Promise.all([loader.waitForInitialization(), loaderB.waitForInitialization()]);

    const infoSpy = vi.spyOn(logger, 'info');
    const localLoadLogs = () => infoSpy.mock.calls.filter(([msg]) => msg === '[SDLoader] Loaded profile from local package source').length;

    const results = await Promise.all([
      ...Array.from({ length: 4 }, () => loader.loadProfile('http://hl7.org/fhir/StructureDefinition/Patient', 'R4')),
      ...Array.from({ length: 4 }, () => loaderB.loadProfile('http://hl7.org/fhir/StructureDefinition/Patient', 'R4')),
    ]);

    expect(results.every(profile => profile?.description === 'Concurrent V1')).toBe(true);
    expect(new Set(results).size).toBe(2);
    expect(localLoadLogs()).toBe(1);
  });
});
