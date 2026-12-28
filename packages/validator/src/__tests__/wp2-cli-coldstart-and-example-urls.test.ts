import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { promises as fs } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createDefaultCliValidateRequest,
  disposeCliValidateRequest,
  runValidation,
  runValidationFromContent,
} from '../cli-runner.js';
import type { CliOptions } from '../cli-worker-pool.js';
import { RecordsValidator } from '../core/validator-engine.js';
import { recordsValidator } from '../index.js';
import {
  clearBoundedExampleUrlPackageCacheForTesting,
  unlessPackageDefined,
  validateExampleUrl,
  withExampleUrlPackageScope,
} from '../validators/type-validator.js';

const EXAMPLE_PATIENT = {
  resourceType: 'Patient',
  id: 'example-patient-1',
  identifier: [
    {
      system: 'http://hospital.example.org/patients',
      value: 'PAT-001',
    },
  ],
  name: [{ use: 'official', family: 'Mueller', given: ['Anna'] }],
  gender: 'female',
  birthDate: '1985-07-23',
};

function baseCliOptions(paths: string[], overrides: Partial<CliOptions> = {}): CliOptions {
  return {
    paths,
    fhirVersion: 'R4',
    failOn: 'error',
    format: 'json',
    summaryOnly: false,
    include: [],
    exclude: [],
    ...overrides,
  };
}

describe('WP-2: CLI cold-start laziness, bounded unlessPackageDefined, and developer-safe example.org default', () => {
  const tempDirs: string[] = [];

  async function createTempDir(prefix = 'records-wp2-'): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    clearBoundedExampleUrlPackageCacheForTesting();
    vi.restoreAllMocks();
    await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
  });

  describe('bounded unlessPackageDefined in type-validator.ts', () => {
    it('resolves example.org URLs from pinned packages and their transitive dependencies without scanning unrelated packages in large stores', async () => {
      const store = await createTempDir('records-wp2-large-store-');

      // Populate 24 unrelated decoy packages (exceeding the small-store threshold)
      // including one that defines a decoy example.org URL that must NOT be scanned.
      for (let i = 0; i < 24; i++) {
        const pkgDir = path.join(store, `example.decoy.pkg${i}#1.0.0`, 'package');
        await mkdir(pkgDir, { recursive: true });
        await writeFile(path.join(pkgDir, 'package.json'), JSON.stringify({
          name: `example.decoy.pkg${i}`,
          version: '1.0.0',
        }));
        await writeFile(path.join(pkgDir, '.index.json'), JSON.stringify({
          files: i === 0
            ? [{ filename: 'Questionnaire-decoy.json', resourceType: 'Questionnaire', url: 'http://example.org/decoy-unpinned-questionnaire', version: '1.0.0' }]
            : [],
        }));
      }

      // Add a pinned IG package (CDex-style) plus a transitive dependency with a NamingSystem.
      const depDir = path.join(store, 'example.dep.ns#1.2.0', 'package');
      await mkdir(depDir, { recursive: true });
      await writeFile(path.join(depDir, 'package.json'), JSON.stringify({
        name: 'example.dep.ns',
        version: '1.2.0',
      }));
      await writeFile(path.join(depDir, '.index.json'), JSON.stringify({
        files: [{ filename: 'NamingSystem-ex.json', resourceType: 'NamingSystem' }],
      }));
      await writeFile(path.join(depDir, 'NamingSystem-ex.json'), JSON.stringify({
        resourceType: 'NamingSystem',
        name: 'ExampleSystem',
        status: 'active',
        kind: 'identifier',
        date: '2025-01-01',
        uniqueId: [{ type: 'uri', value: 'http://example.org/dep-registered-system' }],
      }));

      const pinnedPkg = path.join(store, 'hl7.fhir.us.davinci-cdex#2.1.0', 'package');
      const pinnedExample = path.join(pinnedPkg, 'example');
      await mkdir(pinnedExample, { recursive: true });
      await writeFile(path.join(pinnedPkg, 'package.json'), JSON.stringify({
        name: 'hl7.fhir.us.davinci-cdex',
        version: '2.1.0',
        dependencies: { 'example.dep.ns': '1.2.0' },
      }));
      await writeFile(path.join(pinnedPkg, '.index.json'), JSON.stringify({ files: [] }));
      await writeFile(path.join(pinnedExample, '.index.json'), JSON.stringify({
        files: [
          { filename: 'Questionnaire-q.json', resourceType: 'Questionnaire', url: 'http://example.org/cdex-questionnaire-example2', version: '2.1.0' },
          { filename: 'Library-l.json', resourceType: 'Library', url: 'http://example.org/fhir/Library/quick' },
        ],
      }));

      const readdirSpy = vi.spyOn(fs, 'readdir');
      const checkScoped = (value: string) =>
        withExampleUrlPackageScope(
          {
            pinnedPackages: { 'hl7.fhir.us.davinci-cdex': '2.1.0' },
            packageDirectories: [store],
          },
          () => unlessPackageDefined(
            validateExampleUrl(value, 'canonical', 'Task.input[0].valueCanonical', 'Task'),
            value,
          ),
        );

      // Pinned IG example URL and major.minor match resolve cleanly.
      await expect(checkScoped('http://example.org/cdex-questionnaire-example2')).resolves.toBeNull();
      await expect(checkScoped('http://example.org/cdex-questionnaire-example2|2.1')).resolves.toBeNull();
      // Transitive dependency NamingSystem URI resolves cleanly.
      await expect(checkScoped('http://example.org/dep-registered-system')).resolves.toBeNull();
      // Knowledge artifacts and wrong versions stay errors.
      await expect(checkScoped('http://example.org/fhir/Library/quick')).resolves.toMatchObject({ code: 'structural-example-url' });
      await expect(checkScoped('http://example.org/cdex-questionnaire-example2|1.0.0')).resolves.toMatchObject({ code: 'structural-example-url' });
      // Decoy URL from an unpinned sibling package is NOT resolved (store was not eagerly scanned).
      await expect(checkScoped('http://example.org/decoy-unpinned-questionnaire')).resolves.toMatchObject({ code: 'structural-example-url' });

      // The 24+ decoy subdirectories were never read.
      const decoyReads = readdirSpy.mock.calls.filter(([dir]) => String(dir).includes('example.decoy.pkg'));
      expect(decoyReads).toHaveLength(0);
    });

    it('suppresses example URLs immediately when allowExampleUrls is enabled in scope', async () => {
      const value = 'http://hospital.example.org/patients';
      const issue = validateExampleUrl(value, 'uri', 'Patient.identifier[0].system', 'Patient');
      expect(issue).toMatchObject({ code: 'structural-example-url' });

      await expect(
        withExampleUrlPackageScope({ allowExampleUrls: true }, () => unlessPackageDefined(issue, value)),
      ).resolves.toBeNull();
    });
  });

  describe('developer-safe example.org default (forPublication: false vs true)', () => {
    it('allows example.org in CLI runs by default and rejects it when forPublication is true', async () => {
      const root = await createTempDir('records-wp2-cli-pub-');
      const file = path.join(root, 'patient-example.json');
      await writeFile(file, JSON.stringify(EXAMPLE_PATIENT));

      const defaultRun = await runValidation([file], baseCliOptions([file], { offline: true }));
      expect(defaultRun.summary.errors).toBe(0);
      expect(defaultRun.results[0].issues.some(i => i.code === 'structural-example-url')).toBe(false);

      const explicitFalseRun = await runValidation(
        [file],
        baseCliOptions([file], { offline: true, forPublication: false }),
      );
      expect(explicitFalseRun.summary.errors).toBe(0);
      expect(explicitFalseRun.results[0].issues.some(i => i.code === 'structural-example-url')).toBe(false);

      const publicationRun = await runValidation(
        [file],
        baseCliOptions([file], { offline: true, forPublication: true }),
      );
      expect(publicationRun.summary.errors).toBeGreaterThanOrEqual(1);
      expect(publicationRun.results[0].issues).toEqual(expect.arrayContaining([
        expect.objectContaining({
          code: 'structural-example-url',
          severity: 'error',
        }),
      ]));
    }, 30_000);

    it('applies forPublication policy consistently for runValidationFromContent (stdin path)', async () => {
      const json = JSON.stringify(EXAMPLE_PATIENT);

      const defaultRun = await runValidationFromContent(
        json,
        '<stdin>',
        baseCliOptions([], { stdin: true, offline: true }),
      );
      expect(defaultRun.summary.errors).toBe(0);
      expect(defaultRun.results[0].issues.some(i => i.code === 'structural-example-url')).toBe(false);

      const publicationRun = await runValidationFromContent(
        json,
        '<stdin>',
        baseCliOptions([], { stdin: true, offline: true, forPublication: true }),
      );
      expect(publicationRun.summary.errors).toBeGreaterThanOrEqual(1);
      expect(publicationRun.results[0].issues.some(i => i.code === 'structural-example-url')).toBe(true);
    }, 30_000);

    it('propagates forPublication through the multi-core worker pool (cli-worker-pool + cli-worker)', async () => {
      const root = await createTempDir('records-wp2-workers-');
      const fileA = path.join(root, 'a-patient.json');
      const fileB = path.join(root, 'b-patient.json');
      await writeFile(fileA, JSON.stringify({ ...EXAMPLE_PATIENT, id: 'p-a' }));
      await writeFile(fileB, JSON.stringify({ ...EXAMPLE_PATIENT, id: 'p-b' }));

      const defaultPool = await runValidation(
        [fileA, fileB],
        baseCliOptions([root], { offline: true, workers: 2 }),
      );
      expect(defaultPool.summary.files).toBe(2);
      expect(defaultPool.summary.errors).toBe(0);
      expect(defaultPool.results.every(r => !r.issues.some(i => i.code === 'structural-example-url'))).toBe(true);

      const publicationPool = await runValidation(
        [fileA, fileB],
        baseCliOptions([root], { offline: true, workers: 2, forPublication: true }),
      );
      expect(publicationPool.summary.files).toBe(2);
      expect(publicationPool.summary.errors).toBe(2);
      expect(publicationPool.results.every(r => r.issues.some(i => i.code === 'structural-example-url'))).toBe(true);
    }, 90_000);

    it('keeps library RecordsValidator.validate() backward-compatible by still emitting structural-example-url', async () => {
      const bundledPath = process.env.FHIR_BUNDLED_PROFILES_PATH;
      const validator = new RecordsValidator({
        autoDownload: false,
        preloadPackageInventory: false,
        prewarmProfileSource: false,
        ...(bundledPath ? { terminologyPackageDirectories: [bundledPath] } : {}),
        terminologyResolution: { strategy: 'local-only' },
      });
      const issues = await validator.validate(EXAMPLE_PATIENT, undefined, 'R4');
      expect(issues).toEqual(expect.arrayContaining([
        expect.objectContaining({
          code: 'structural-example-url',
          severity: 'error',
        }),
      ]));
    }, 30_000);
  });

  describe('lazy CLI runner runtime (never triggers eager global singleton)', () => {
    it('constructs a lazy runtime without calling recordsValidator.configureTerminologyResolution or validateRequest even when no --ig/--offline is passed', async () => {
      const singletonValidateSpy = vi.spyOn(recordsValidator, 'validateRequest');
      const singletonConfigSpy = vi.spyOn(recordsValidator, 'configureTerminologyResolution');

      const validateDefault = createDefaultCliValidateRequest(baseCliOptions([]));
      const validateOffline = createDefaultCliValidateRequest(baseCliOptions([], { offline: true }));
      try {
        const defaultIssues = await validateDefault({ resource: EXAMPLE_PATIENT, fhirVersion: 'R4' });
        const offlineIssues = await validateOffline({ resource: EXAMPLE_PATIENT, fhirVersion: 'R4' });

        expect(defaultIssues.some(i => i.code === 'structural-example-url')).toBe(false);
        expect(offlineIssues.some(i => i.code === 'structural-example-url')).toBe(false);
        expect(singletonValidateSpy).not.toHaveBeenCalled();
        expect(singletonConfigSpy).not.toHaveBeenCalled();
      } finally {
        disposeCliValidateRequest(validateDefault);
        disposeCliValidateRequest(validateOffline);
      }
    }, 30_000);

    it('completes single-file CLI runner validation quickly without scanning ~/.fhir/packages', async () => {
      const root = await createTempDir('records-wp2-timing-');
      const file = path.join(root, 'patient-valid-complete.json');
      await writeFile(file, JSON.stringify(EXAMPLE_PATIENT));

      const started = performance.now();
      const result = await runValidation([file], baseCliOptions([file]));
      const elapsedMs = performance.now() - started;

      expect(result.summary.errors).toBe(0);
      expect(elapsedMs).toBeLessThan(8_000);
    }, 30_000);
  });
});
