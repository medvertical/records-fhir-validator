import { zipSync } from 'fflate';
import { spawn } from 'node:child_process';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SaxesParser } from 'saxes';
import * as tar from 'tar';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ensureInstalledIgPackages,
  parseArgs,
  resolveCliTxRuntimeConfig,
  usage,
} from '../cli-args.js';
import {
  loadAdvisorRulesFromFile,
  loadCliProfileFiles,
  loadCompiledPackArchive,
} from '../cli-config-loaders.js';
import { renderCliOutput, renderJunitOutput } from '../cli-renderer.js';
import { runValidation } from '../cli-runner.js';
import type { CliOptions, FileResult } from '../cli-worker-pool.js';
import { setTerminologyHttpTransport, type TerminologyHttpRequestConfig } from '../validators/terminology-http-transport.js';
import { clearTerminologyServerCapabilitiesCache } from '../validators/terminology-server-capabilities-probe.js';

interface CliRun {
  code: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
}

const testDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(testDir, '../../../..');
const tsxBin = join(repoRoot, 'node_modules/tsx/dist/cli.mjs');
const repoTsconfig = join(repoRoot, 'tsconfig.json');
const cliEntry = join(repoRoot, 'packages/validator/src/cli.ts');

function runCli(
  args: string[],
  options: { cwd?: string; env?: Record<string, string | undefined> } = {},
): Promise<CliRun> {
  const startedAt = Date.now();
  return new Promise((resolveRun, reject) => {
    const child = spawn(process.execPath, [
      tsxBin,
      '--tsconfig',
      repoTsconfig,
      cliEntry,
      ...args,
    ], {
      cwd: options.cwd ?? repoRoot,
      env: {
        ...process.env,
        NO_COLOR: '1',
        ...(options.env ?? {}),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', code => {
      resolveRun({ code, stdout, stderr, durationMs: Date.now() - startedAt });
    });
  });
}

function assertWellFormedXml(xml: string): void {
  const parser = new SaxesParser({ xmlns: false });
  const errors: string[] = [];
  parser.on('error', err => { errors.push(err.message); });
  parser.write(xml).close();
  expect(errors).toEqual([]);
}

async function createSyntheticPackageTgz(
  workDir: string,
  pkgId: string,
  version: string,
  files: Record<string, unknown>,
): Promise<Uint8Array> {
  const staging = join(workDir, `tgz-${pkgId}-${version}`);
  const pkgDir = join(staging, 'package');
  await mkdir(pkgDir, { recursive: true });
  await writeFile(join(pkgDir, 'package.json'), JSON.stringify({
    name: pkgId,
    version,
    fhirVersions: ['4.0.1'],
  }), 'utf8');
  for (const [filename, content] of Object.entries(files)) {
    await writeFile(join(pkgDir, filename), JSON.stringify(content), 'utf8');
  }
  const outTgz = join(workDir, `${pkgId}-${version}.tgz`);
  await tar.create({ gzip: true, file: outTgz, cwd: staging }, ['package']);
  return new Uint8Array(await readFile(outTgz));
}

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

describe('WP-4: Zero-friction CLI DX (--for-publication, --ig auto-install, --profile-file, --format=junit, --tx-header, refv.jar#, @mii-kds)', () => {
  const tempDirs: string[] = [];
  const savedBearerToken = process.env.FHIR_TX_BEARER_TOKEN;

  async function createTempDir(prefix = 'records-wp4-'): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    if (savedBearerToken === undefined) delete process.env.FHIR_TX_BEARER_TOKEN;
    else process.env.FHIR_TX_BEARER_TOKEN = savedBearerToken;
    clearTerminologyServerCapabilitiesCache();
    await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
  });

  describe('CLI argument parsing, usage docs, and header injection security', () => {
    it('parses --for-publication, repeatable --profile-file, repeatable --tx-header, --format=junit, --advisor @mii-kds, and --pack refv.jar#erp', () => {
      const parsed = parseArgs([
        'patient.json',
        '--for-publication',
        '--profile-file', './sd.json',
        '--profile-file=./terminology',
        '--tx-server', 'https://tx.example.test/fhir',
        '--tx-header', 'X-Tenant-Id: id-logik',
        '--tx-header=X-API-Key: key-123',
        '--advisor', '@mii-kds',
        '--pack', './referencevalidator-cli.jar#erp',
        '--format=junit',
      ]);

      expect(parsed).toMatchObject({
        paths: ['patient.json'],
        forPublication: true,
        profileFiles: ['./sd.json', './terminology'],
        txServer: 'https://tx.example.test/fhir',
        txHeaders: {
          'X-Tenant-Id': 'id-logik',
          'X-API-Key': 'key-123',
        },
        advisor: '@mii-kds',
        pack: './referencevalidator-cli.jar#erp',
        format: 'junit',
      });

      const helpText = usage();
      expect(helpText).toContain('--profile-file <path>');
      expect(helpText).toContain('--tx-header <Name: Value>');
      expect(helpText).toContain('--for-publication');
      expect(helpText).toContain('@mii-kds');
      expect(helpText).toContain('junit');
    });

    it('blocks CR/LF/NUL header injection and never echoes header/token values in errors', () => {
      const secret = 'SUPER-SECRET-TOKEN-9999';
      expect(() => parseArgs([
        'patient.json',
        '--tx-server', 'https://tx.example.test/fhir',
        '--tx-header', `Authorization: Bearer ${secret}\r\nX-Injected: evil`,
      ])).toThrow('CR, LF, or NUL');

      try {
        parseArgs([
          'patient.json',
          '--tx-server', 'https://tx.example.test/fhir',
          '--tx-header', `Authorization: Bearer ${secret}\nX-Evil: 1`,
        ]);
        expect.unreachable('should throw');
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        expect(message).not.toContain(secret);
        expect(message).not.toContain('X-Evil');
      }

      try {
        parseArgs([
          'patient.json',
          '--tx-server', 'https://tx.example.test/fhir',
          '--tx-header', secret,
        ]);
        expect.unreachable('should throw');
      } catch (err) {
        expect(err instanceof Error ? err.message : String(err)).not.toContain(secret);
      }

      expect(() => parseArgs([
        'patient.json',
        '--tx-header', 'X-API-Key: test',
      ])).toThrow('--tx-header requires --tx-server');

      expect(() => parseArgs([
        'patient.json',
        '--offline',
        '--tx-header', 'X-API-Key: test',
      ])).toThrow('--offline and --tx-header cannot be combined');

      expect(() => parseArgs([
        'patient.json',
        '--tx-server', 'https://tx.example.test/fhir',
        '--tx-header', '__proto__: polluted',
      ])).toThrow('invalid HTTP header name');

      process.env.FHIR_TX_BEARER_TOKEN = `${secret}\r\nInjected: bad`;
      try {
        resolveCliTxRuntimeConfig({ txServer: 'https://tx.example.test/fhir' });
        expect.unreachable('should throw');
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        expect(message).toContain('FHIR_TX_BEARER_TOKEN');
        expect(message).not.toContain(secret);
      }
    });
  });

  describe('WP-2 CLI --for-publication & lazy cold-start', () => {
    it('passes example.org URLs by default in CLI and rejects them when --for-publication is passed', async () => {
      const root = await createTempDir();
      const patientFile = join(root, 'patient.json');
      await writeFile(patientFile, JSON.stringify({
        resourceType: 'Patient',
        id: 'p1',
        identifier: [{ system: 'http://hospital.example.org/patients', value: 'PAT-1' }],
        name: [{ family: 'Mustermann', given: ['Erika'] }],
        gender: 'female',
        birthDate: '1990-01-15',
      }), 'utf8');

      const defaultRun = await runCli([patientFile, '--offline', '--format=json']);
      expect(defaultRun.code).toBe(0);
      const defaultReport = JSON.parse(defaultRun.stdout) as { summary: { errors: number }; results: FileResult[] };
      expect(defaultReport.summary.errors).toBe(0);
      expect(defaultReport.results[0].issues.some(i => i.code === 'structural-example-url')).toBe(false);

      const pubRun = await runCli([patientFile, '--offline', '--for-publication', '--format=json']);
      expect(pubRun.code).toBe(1);
      const pubReport = JSON.parse(pubRun.stdout) as { summary: { errors: number }; results: FileResult[] };
      expect(pubReport.summary.errors).toBeGreaterThan(0);
      expect(pubReport.results[0].issues.some(i => i.code === 'structural-example-url')).toBe(true);
    }, 30_000);
  });

  describe('WP-3 CLI wiring: --advisor @mii-kds and --pack referencevalidator-cli.jar#<module>', () => {
    it('loads built-in @mii-kds preset without filesystem lookup and rejects unknown @presets', async () => {
      const rules = loadAdvisorRulesFromFile('@mii-kds');
      expect(rules.length).toBeGreaterThanOrEqual(8);
      expect(rules.every(rule => rule.action !== 'suppress')).toBe(true);
      expect(() => loadAdvisorRulesFromFile('@does-not-exist')).toThrow('Available presets: @mii-kds');

      const root = await createTempDir();
      const patientFile = join(root, 'patient.json');
      await writeFile(patientFile, JSON.stringify({
        resourceType: 'Patient',
        id: 'mii-p1',
        name: [{ family: 'Weber', given: ['Max'] }],
      }), 'utf8');

      const okRun = await runCli([patientFile, '--offline', '--advisor', '@mii-kds', '--format=json']);
      expect(okRun.code).toBe(0);

      const badPresetRun = await runCli([patientFile, '--offline', '--advisor', '@unknown-preset']);
      expect(badPresetRun.code).toBe(2);
      expect(badPresetRun.stderr).toContain('@mii-kds');
    }, 30_000);

    it('compiles and executes a gematik referencevalidator-cli.jar#<module> archive via --pack', async () => {
      const root = await createTempDir();
      const profileUrl = 'https://example.test/erp/StructureDefinition/SyntheticErpPatient';
      const tgz = await createSyntheticPackageTgz(root, 'example.erp', '1.0.0', {
        'StructureDefinition-SyntheticErpPatient.json': {
          resourceType: 'StructureDefinition',
          id: 'SyntheticErpPatient',
          url: profileUrl,
          version: '1.0.0',
          name: 'SyntheticErpPatient',
          status: 'active',
          fhirVersion: '4.0.1',
          kind: 'resource',
          abstract: false,
          type: 'Patient',
          baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Patient',
          derivation: 'constraint',
          differential: {
            element: [
              { id: 'Patient', path: 'Patient' },
              { id: 'Patient.birthDate', path: 'Patient.birthDate', min: 1 },
            ],
          },
        },
      });
      const configYaml = [
        'id: erp-synthetic',
        'version: 1.0.0',
        'configSpecVersion: 1.0',
        'supportedProfiles:',
        `  "${profileUrl}":`,
        '    profileVersions:',
        '      "1.0.0":',
        '        dependencyLists:',
        '          - erp-1-0',
        'dependencyLists:',
        '  erp-1-0:',
        '    packages:',
        '      - example.erp-1.0.0.tgz',
      ].join('\n');

      const jarBytes = zipSync({
        'erp/config.yaml': new TextEncoder().encode(configYaml),
        'erp/package/example.erp-1.0.0.tgz': tgz,
      });
      const jarPath = join(root, 'referencevalidator-cli.jar');
      await writeFile(jarPath, jarBytes);

      const loaded = await loadCompiledPackArchive(`${jarPath}#erp`, join(root, 'cas'));
      expect(loaded.pack.id).toBe('erp-synthetic');
      expect(loaded.packageViewDir).toBeTruthy();

      await expect(loadCompiledPackArchive(jarPath)).rejects.toThrow('requires a #<module> specifier');

      const invalidPatient = join(root, 'patient-missing-birthdate.json');
      await writeFile(invalidPatient, JSON.stringify({
        resourceType: 'Patient',
        id: 'erp-1',
        meta: { profile: [`${profileUrl}|1.0.0`] },
        name: [{ family: 'Schmidt' }],
      }), 'utf8');

      const failRun = await runCli([
        invalidPatient,
        '--offline',
        '--pack', `${jarPath}#erp`,
        '--format=json',
      ]);
      expect(failRun.code).toBe(1);
      const report = JSON.parse(failRun.stdout) as { summary: { errors: number }; results: FileResult[] };
      expect(report.summary.errors).toBeGreaterThan(0);
      expect(report.results[0].issues.some(i => String(i.path).includes('birthDate'))).toBe(true);
    }, 30_000);
  });

  describe('Zero-ceremony --ig auto-install (online BFS vs --offline hint)', () => {
    it('auto-installs missing pinned IG and transitive package.json dependencies with stderr-only progress and cycle/cap guards', async () => {
      const root = await createTempDir();
      const cacheRoot = join(root, 'cache');
      await mkdir(cacheRoot, { recursive: true });

      const installedPaths = new Map<string, string>();
      const downloadOrder: string[] = [];
      const stderrLines: string[] = [];

      const store = {
        async findInstalledPackage(packageId: string, version?: string) {
          const key = `${packageId}#${version}`;
          const existing = installedPaths.get(key);
          return existing ? { packageId, version: version ?? '0.0.0', path: existing } : null;
        },
      };

      const manifests: Record<string, Record<string, string>> = {
        'example.root#1.0.0': {
          'example.dep#2.0.0': '2.0.0', // unused key shape check below
          'example.dep': '2.0.0',
          'example.floating': 'current',
        },
        'example.dep#2.0.0': {
          'example.leaf': '3.0.0',
          'example.root': '1.0.0', // cycle back to root
        },
        'example.leaf#3.0.0': {},
      };

      const downloader = {
        async downloadAndInstall(packageId: string, version?: string) {
          const key = `${packageId}#${version}`;
          downloadOrder.push(key);
          const pkgDir = join(cacheRoot, key, 'package');
          await mkdir(pkgDir, { recursive: true });
          const rawDeps = manifests[key] ?? {};
          const deps: Record<string, string> = {};
          for (const [depId, depVer] of Object.entries(rawDeps)) {
            if (!depId.includes('#')) deps[depId] = depVer;
          }
          await writeFile(join(pkgDir, 'package.json'), JSON.stringify({
            name: packageId,
            version,
            dependencies: deps,
          }), 'utf8');
          const installedDir = join(cacheRoot, key);
          installedPaths.set(key, installedDir);
          return { success: true, packageId, version: version ?? '0.0.0', path: installedDir, alreadyInstalled: false };
        },
      };

      const result = await ensureInstalledIgPackages(
        { 'example.root': '1.0.0' },
        { offline: false, cacheRoot },
        { store, downloader, logStderr: line => stderrLines.push(line) },
      );

      expect(downloadOrder).toEqual(['example.root#1.0.0', 'example.dep#2.0.0', 'example.leaf#3.0.0']);
      expect(result.installed).toEqual(['example.root#1.0.0', 'example.dep#2.0.0', 'example.leaf#3.0.0']);
      expect(stderrLines.some(line => line.includes('Installing FHIR IG package example.root#1.0.0'))).toBe(true);
      expect(stderrLines.some(line => line.includes('example.floating'))).toBe(false);
    });

    it('keeps exit 2 with an actionable install hint when --offline and pinned --ig is missing', async () => {
      const root = await createTempDir();
      const emptyCache = join(root, 'empty-cache');
      await mkdir(emptyCache, { recursive: true });
      const patientFile = join(root, 'patient.json');
      await writeFile(patientFile, JSON.stringify({ resourceType: 'Patient', id: 'p1' }), 'utf8');

      await expect(ensureInstalledIgPackages(
        { 'de.example.missing': '1.2.3' },
        { offline: true, cacheRoot: emptyCache },
      )).rejects.toThrow(/IG package is not installed: de\.example\.missing#1\.2\.3.*Re-run without --offline/);

      const cliRes = await runCli([
        patientFile,
        '--offline',
        '--package-cache', emptyCache,
        '--ig', 'de.example.missing#1.2.3',
      ]);
      expect(cliRes.code).toBe(2);
      expect(cliRes.stderr).toContain('IG package is not installed: de.example.missing#1.2.3');
      expect(cliRes.stderr).toContain('--offline');
    }, 20_000);
  });

  describe('Repeatable --profile-file (loose JSON/XML SD/VS/CS/Questionnaire + offline TX Bundle + multi-worker)', () => {
    it('loads loose StructureDefinition + offline terminology expansion Bundle and validates offline across 1 and 2 workers', async () => {
      const root = await createTempDir();
      const profileUrl = 'https://example.test/StructureDefinition/LooseCustomObservation';
      const csUrl = 'https://example.test/CodeSystem/custom-obs-codes';
      const vsUrl = 'https://example.test/ValueSet/custom-obs-codes-vs';

      // Loose JSON StructureDefinition (differential-only!) requiring Observation.code in custom ValueSet
      const sdFile = join(root, 'sd-loose-obs.json');
      await writeFile(sdFile, JSON.stringify({
        resourceType: 'StructureDefinition',
        id: 'LooseCustomObservation',
        url: profileUrl,
        version: '1.0.0',
        name: 'LooseCustomObservation',
        status: 'active',
        fhirVersion: '4.0.1',
        kind: 'resource',
        abstract: false,
        type: 'Observation',
        baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Observation',
        derivation: 'constraint',
        differential: {
          element: [
            { id: 'Observation', path: 'Observation' },
            {
              id: 'Observation.code',
              path: 'Observation.code',
              binding: { strength: 'required', valueSet: vsUrl },
            },
          ],
        },
      }), 'utf8');

      // Portable offline terminology expansion Bundle containing CodeSystem + pre-expanded ValueSet
      const txBundleFile = join(root, 'offline-tx-bundle.json');
      await writeFile(txBundleFile, JSON.stringify({
        resourceType: 'Bundle',
        type: 'collection',
        entry: [
          {
            resource: {
              resourceType: 'CodeSystem',
              url: csUrl,
              version: '1.0.0',
              status: 'active',
              content: 'complete',
              concept: [
                { code: 'OBS-OK', display: 'Valid custom code' },
              ],
            },
          },
          {
            resource: {
              resourceType: 'ValueSet',
              url: vsUrl,
              version: '1.0.0',
              status: 'active',
              expansion: {
                total: 1,
                contains: [
                  { system: csUrl, code: 'OBS-OK', display: 'Valid custom code' },
                ],
              },
            },
          },
        ],
      }), 'utf8');

      // Also test XML Questionnaire in a separate directory passed via second --profile-file
      const extraDir = join(root, 'extra-defs');
      await mkdir(extraDir, { recursive: true });
      await writeFile(join(extraDir, 'Questionnaire-intake.xml'), [
        '<Questionnaire xmlns="http://hl7.org/fhir">',
        '  <id value="intake"/>',
        '  <url value="https://example.test/Questionnaire/intake"/>',
        '  <status value="active"/>',
        '</Questionnaire>',
      ].join('\n'), 'utf8');
      await writeFile(join(extraDir, 'ignored-example-patient.json'), JSON.stringify({
        resourceType: 'Patient',
        id: 'ignored',
      }), 'utf8');

      const loaded = loadCliProfileFiles([sdFile, txBundleFile, extraDir], 'R4');
      expect(loaded.structureDefinitions).toHaveLength(1);
      expect(loaded.codeSystems).toHaveLength(1);
      expect(loaded.valueSets).toHaveLength(1);
      expect(loaded.questionnaires).toHaveLength(1);

      const validObs = join(root, 'obs-valid.json');
      await writeFile(validObs, JSON.stringify({
        resourceType: 'Observation',
        id: 'obs-1',
        meta: { profile: [profileUrl] },
        status: 'final',
        code: { coding: [{ system: csUrl, code: 'OBS-OK', display: 'Valid custom code' }] },
      }), 'utf8');

      const invalidObs = join(root, 'obs-invalid.json');
      await writeFile(invalidObs, JSON.stringify({
        resourceType: 'Observation',
        id: 'obs-2',
        meta: { profile: [profileUrl] },
        status: 'final',
        code: { coding: [{ system: csUrl, code: 'OBS-BAD' }] },
      }), 'utf8');

      const singleWorker = await runValidation(
        [validObs, invalidObs],
        baseCliOptions([validObs, invalidObs], {
          offline: true,
          profileFiles: [sdFile, txBundleFile, extraDir],
          workers: 1,
        }),
      );
      expect(singleWorker.results[0].issues.filter(i => i.severity === 'error')).toHaveLength(0);
      expect(singleWorker.results[1].issues.some(i => i.severity === 'error' && String(i.path).includes('code'))).toBe(true);

      // Multi-worker parity with --profile-file
      const multiWorker = await runValidation(
        [validObs, invalidObs],
        baseCliOptions([validObs, invalidObs], {
          offline: true,
          profileFiles: [sdFile, txBundleFile, extraDir],
          workers: 2,
        }),
      );
      expect(multiWorker.summary).toEqual(singleWorker.summary);
      expect(multiWorker.results[0].issues.filter(i => i.severity === 'error')).toHaveLength(0);
      expect(multiWorker.results[1].issues.some(i => i.severity === 'error' && String(i.path).includes('code'))).toBe(true);

      // Explicit single non-conformance file fails fast with clear error
      expect(() => loadCliProfileFiles([join(extraDir, 'ignored-example-patient.json')], 'R4'))
        .toThrow('did not contain a supported StructureDefinition');
    }, 45_000);
  });

  describe('CI-native --format=junit', () => {
    it('emits well-formed XML-escaped JUnit matching --fail-on exit thresholds and issue locations/codes', () => {
      const sampleResults: FileResult[] = [
        {
          file: 'fixtures/clean & "ok".json',
          resourceType: 'Patient',
          profileUrl: 'http://hl7.org/fhir/StructureDefinition/Patient',
          issues: [],
        },
        {
          file: 'fixtures/warn-only.json',
          resourceType: 'Patient',
          profileUrl: 'http://hl7.org/fhir/StructureDefinition/Patient',
          issues: [
            {
              severity: 'warning',
              code: 'best-practice-warn',
              path: 'Patient.name',
              message: 'Name <missing> & "quoted" \'text\'\u0007',
              sourceLocation: { line: 4, column: 3 },
            },
          ],
        },
        {
          file: 'fixtures/broken.json',
          resourceType: 'Observation',
          profileUrl: 'https://example.test/StructureDefinition/Obs',
          issues: [
            {
              severity: 'error',
              code: 'profile-min-cardinality',
              path: 'Observation.status',
              message: 'Element <status> is required & missing',
              sourceLocation: { line: 7, column: 2 },
            },
          ],
        },
        {
          file: 'fixtures/parse-err.json',
          error: 'Invalid JSON syntax <bad>',
          issues: [],
        },
      ];

      // failOn = error: 2 failing testcases (broken.json + parse-err.json); warn-only passes with <system-out>
      const errorModeXml = renderCliOutput(
        { files: 4, errors: 2, warnings: 1, issues: 2 },
        sampleResults,
        { format: 'junit', summaryOnly: false, failOn: 'error' },
      );
      assertWellFormedXml(errorModeXml);
      expect(errorModeXml).toContain('tests="4" failures="2" errors="0"');
      expect(errorModeXml).toContain('name="fixtures/clean &amp; &quot;ok&quot;.json"');
      expect(errorModeXml).toContain('type="profile-min-cardinality"');
      expect(errorModeXml).toContain('fixtures/broken.json:7:2 Observation.status profile-min-cardinality');
      expect(errorModeXml).toContain('&lt;missing&gt; &amp; &quot;quoted&quot; &apos;text&apos;');
      expect(errorModeXml).not.toContain('\u0007');
      expect(errorModeXml).toContain('<system-out>');

      // failOn = warning: warn-only also fails (3 failing testcases)
      const warnModeXml = renderJunitOutput(sampleResults, { failOn: 'warning' });
      assertWellFormedXml(warnModeXml);
      expect(warnModeXml).toContain('tests="4" failures="3" errors="0"');
      expect(warnModeXml).toContain('type="best-practice-warn"');

      // failOn = none: 0 failures (matching exit code 0)
      const noneModeXml = renderJunitOutput(sampleResults, { failOn: 'none' });
      assertWellFormedXml(noneModeXml);
      expect(noneModeXml).toContain('tests="4" failures="0" errors="0"');
      expect(noneModeXml).not.toContain('<failure');
    });

    it('emits valid JUnit XML end-to-end from CLI with matching exit codes', async () => {
      const root = await createTempDir();
      const invalidFile = join(root, 'invalid-patient.json');
      await writeFile(invalidFile, JSON.stringify({
        resourceType: 'Patient',
        id: 'p-bad',
        gender: 'not-a-valid-gender-code',
      }), 'utf8');

      const res = await runCli([invalidFile, '--offline', '--format=junit']);
      expect(res.code).toBe(1);
      assertWellFormedXml(res.stdout);
      expect(res.stdout).toContain('<testsuites name="@records-fhir/validator" tests="1" failures="1" errors="0">');
      expect(res.stdout).toContain('<failure ');
      expect(res.stdout).toContain('Patient.gender');
    }, 30_000);
  });

  describe('Authenticated TX server (--tx-header + FHIR_TX_BEARER_TOKEN)', () => {
    it('origin-scopes injected TX auth headers so foreign fallback hosts never receive credentials', async () => {
      const captured: Array<{ url: string; headers?: Record<string, string> }> = [];
      setTerminologyHttpTransport({
        async get<T = unknown>(url: string, config?: TerminologyHttpRequestConfig) {
          captured.push({ url, headers: config?.headers });
          return { data: {} as T, status: 200, statusText: 'OK', headers: {}, config };
        },
        async post<T = unknown>(url: string, _data?: unknown, config?: TerminologyHttpRequestConfig) {
          captured.push({ url, headers: config?.headers });
          return { data: {} as T, status: 200, statusText: 'OK', headers: {}, config };
        },
      });
      try {
        process.env.FHIR_TX_BEARER_TOKEN = 'origin-scoped-bearer-secret';
        const runtime = resolveCliTxRuntimeConfig({
          txServer: 'https://tx.example.test/fhir',
          txHeaders: { 'X-Tenant-Id': 'id-logik-ch' },
        });
        expect(runtime?.transport).toBeDefined();

        const sameOriginResp = await runtime!.transport!.post(
          'https://tx.example.test/fhir/ValueSet/$validate-code',
          { resourceType: 'Parameters' },
          { headers: { Accept: 'application/fhir+json' } },
        );
        expect(sameOriginResp.config).toBeUndefined();

        await runtime!.transport!.get('https://tx.fhir.org/r4/metadata', { headers: { Accept: 'application/fhir+json' } });
        await runtime!.transport!.post('https://tx.example.test:8443/fhir/ValueSet/$validate-code', {}, { headers: { Accept: 'application/fhir+json' } });

        expect(captured[0].headers).toEqual({
          Accept: 'application/fhir+json',
          'X-Tenant-Id': 'id-logik-ch',
          Authorization: 'Bearer origin-scoped-bearer-secret',
        });
        expect(captured[1].headers).toEqual({ Accept: 'application/fhir+json' });
        expect(captured[2].headers).toEqual({ Accept: 'application/fhir+json' });
      } finally {
        setTerminologyHttpTransport(null);
      }
    });

    it('forwards Authorization Bearer token and custom --tx-header to remote TX server without leaking secrets', async () => {
      const secretToken = 'id-logik-bearer-secret-42';
      const tenantHeader = 'id-logik-tenant-ch';
      const receivedRequests: Array<{ url: string; auth?: string; tenant?: string }> = [];

      const server = createServer((req: IncomingMessage, res: ServerResponse) => {
        const auth = typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined;
        const tenant = typeof req.headers['x-tenant-id'] === 'string' ? req.headers['x-tenant-id'] : undefined;
        receivedRequests.push({ url: req.url ?? '/', auth, tenant });

        if (auth !== `Bearer ${secretToken}` || tenant !== tenantHeader) {
          res.writeHead(401, { 'Content-Type': 'application/fhir+json' });
          res.end(JSON.stringify({ resourceType: 'OperationOutcome', issue: [{ severity: 'error', code: 'security' }] }));
          return;
        }

        if (req.url?.startsWith('/metadata')) {
          res.writeHead(200, { 'Content-Type': 'application/fhir+json' });
          res.end(JSON.stringify({
            resourceType: 'CapabilityStatement',
            fhirVersion: '4.0.1',
            rest: [{ mode: 'server', interaction: [] }],
          }));
          return;
        }

        res.writeHead(200, { 'Content-Type': 'application/fhir+json' });
        res.end(JSON.stringify({
          resourceType: 'Parameters',
          parameter: [{ name: 'result', valueBoolean: true }],
        }));
      });

      await new Promise<void>(resolveListen => {
        server.listen(0, '127.0.0.1', () => resolveListen());
      });
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Expected TCP port');
      const txUrl = `http://127.0.0.1:${address.port}`;

      try {
        const root = await createTempDir();
        const sdFile = join(root, 'sd-remote-tx.json');
        const remoteVs = 'https://example.test/ValueSet/remote-auth-vs';
        const remoteCs = 'https://example.test/CodeSystem/remote-auth-cs';
        await writeFile(sdFile, JSON.stringify({
          resourceType: 'StructureDefinition',
          id: 'RemoteTxObs',
          url: 'https://example.test/StructureDefinition/RemoteTxObs',
          version: '1.0.0',
          name: 'RemoteTxObs',
          status: 'active',
          fhirVersion: '4.0.1',
          kind: 'resource',
          abstract: false,
          type: 'Observation',
          baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Observation',
          derivation: 'constraint',
          differential: {
            element: [
              { id: 'Observation', path: 'Observation' },
              { id: 'Observation.code', path: 'Observation.code', binding: { strength: 'required', valueSet: remoteVs } },
            ],
          },
        }), 'utf8');

        const obsFile = join(root, 'obs.json');
        await writeFile(obsFile, JSON.stringify({
          resourceType: 'Observation',
          id: 'obs-tx-1',
          meta: { profile: ['https://example.test/StructureDefinition/RemoteTxObs'] },
          status: 'final',
          code: { coding: [{ system: remoteCs, code: 'AUTH-CODE-1' }] },
        }), 'utf8');

        const cliRes = await runCli([
          obsFile,
          '--profile-file', sdFile,
          '--tx-server', txUrl,
          '--tx-header', `X-Tenant-Id: ${tenantHeader}`,
          '--format=json',
        ], {
          env: { FHIR_TX_BEARER_TOKEN: secretToken },
        });

        expect(cliRes.code).toBe(0);
        expect(cliRes.stdout).not.toContain(secretToken);
        expect(cliRes.stderr).not.toContain(secretToken);
        expect(receivedRequests.length).toBeGreaterThan(0);
        expect(receivedRequests.every(req => req.auth === `Bearer ${secretToken}`)).toBe(true);
        expect(receivedRequests.every(req => req.tenant === tenantHeader)).toBe(true);
      } finally {
        await new Promise<void>(resolveClose => server.close(() => resolveClose()));
      }
    }, 30_000);
  });
});
