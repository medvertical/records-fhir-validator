import { zipSync } from 'fflate';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path, { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as tar from 'tar';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOutsideValidityIssue, globToRegExp, parseArgs, shouldIncludeFile, splitPatterns, usage, walkFhirInput } from '../cli-args.js';
import { extractPackAdvisorRules, extractPackPackagePins, loadAdvisorRulesFromFile, loadCompiledPackArchive, loadCompiledPackFromFile, loadLockfilePackagePins, streamFhirNdjsonFile } from '../cli-config-loaders.js';
import { issueMessage, issuePath, renderCliOutput, severityOf } from '../cli-renderer.js';
import { findInputFiles, runValidation, runValidationFromContent } from '../cli-runner.js';
import type { CliOptions, CliSummary, FileResult } from '../cli-worker-pool';
import { numberSource } from '../input/fhir-xml-node-converter';
import { parseCompiledValidationPack } from '../validation-pack/compiled-validation-pack-schema.js';
import { extractZipEntries } from '../validation-pack/minimal-zip-reader.js';
import { resolveCandidateDependencyLists } from '../validation-pack/validation-pack-routing.js';

describe("cli", () => {
  interface CliRun {
    code: number | null;
    stdout: string;
    stderr: string;
  }

  const testDir = dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(testDir, '../../../..');
  const tsxBin = join(repoRoot, 'node_modules/tsx/dist/cli.mjs');
  const repoTsconfig = join(repoRoot, 'tsconfig.json');
  const cliEntry = join(repoRoot, 'packages/validator/src/cli.ts');
  const tempDirs: string[] = [];

  async function createTempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'records-validator-cli-'));
    tempDirs.push(dir);
    return dir;
  }

  function runCli(args: string[], cwd = repoRoot): Promise<CliRun> {
    return new Promise((resolveRun, reject) => {
      const child = spawn(process.execPath, [
        tsxBin,
        '--tsconfig',
        repoTsconfig,
        cliEntry,
        ...args,
      ], {
        cwd,
        env: {
          ...process.env,
          NO_COLOR: '1',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', chunk => {
        stdout += chunk;
      });
      child.stderr.on('data', chunk => {
        stderr += chunk;
      });
      child.on('error', reject);
      child.on('close', code => {
        resolveRun({ code, stdout, stderr });
      });
    });
  }

  async function writeJsonFixture(root: string, relativePath: string, contents: string): Promise<void> {
    const file = join(root, relativePath);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, contents, 'utf8');
  }

  describe('records-fhir-validator CLI', () => {
    afterEach(async () => {
      await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
    });

    it('prints documented production options in help output', async () => {
      const result = await runCli(['--help']);

      expect(result.code).toBe(0);
      expect(result.stderr).toBe('');
      expect(result.stdout).toContain('--output <file>');
      expect(result.stdout).toContain('--summary-only');
      expect(result.stdout).toContain('--include <glob>');
      expect(result.stdout).toContain('--exclude <glob>');
      expect(result.stdout).toContain('Exit codes:');
    });

    it('writes summary-only JSON output after applying include and exclude filters', async () => {
      const root = await createTempDir();
      await writeJsonFixture(root, 'fixtures/selected/patient.fhir.json', '{');
      await writeJsonFixture(root, 'fixtures/drafts/skipped.fhir.json', '{');
      await writeJsonFixture(root, 'fixtures/selected/ignored.txt', '{');

      const result = await runCli([
        'fixtures',
        '--include',
        '**/*.fhir.json',
        '--exclude',
        '**/drafts/**',
        '--format=json',
        '--summary-only',
        '--output',
        'reports/validation.json',
        '--fail-on=none',
      ], root);

      expect(result.code).toBe(0);
      expect(result.stdout).toBe('');
      expect(result.stderr).toBe('');

      const report = JSON.parse(await readFile(join(root, 'reports/validation.json'), 'utf8'));
      expect(report).toEqual({
        summary: {
          files: 1,
          errors: 1,
          warnings: 0,
          issues: 0,
        },
      });
    });

    it('exits with code 2 when include and exclude filters leave no FHIR inputs', async () => {
      const root = await createTempDir();
      await writeJsonFixture(root, 'fixtures/drafts/skipped.json', '{}');

      const result = await runCli([
        'fixtures',
        '--include',
        '**/*.json',
        '--exclude',
        '**/drafts/**',
      ], root);

      expect(result.code).toBe(2);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('No FHIR input files matched the include/exclude filters.');
    });

    it('exits with code 2 for invalid CLI options before validation starts', async () => {
      const result = await runCli(['--fail-on=critical', 'fixtures']);

      expect(result.code).toBe(2);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('--fail-on must be one of: error, warning, none');
      expect(result.stderr).toContain('Usage:');
    });

    it('reports an unresolved exact claim next to a checked claim from a linked package', async () => {
      const root = await createTempDir();
      const url = 'http://example.test/StructureDefinition/target';
      const extension = 'http://hl7.org/fhir/StructureDefinition/structuredefinition-compliesWithProfile';
      const profile = {
        resourceType: 'StructureDefinition', url, version: '1.0.0', name: 'PatientProfile',
        type: 'Patient', status: 'active', kind: 'resource', abstract: false, derivation: 'constraint',
        baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Patient',
        snapshot: { element: [{ id: 'Patient', path: 'Patient' }, { id: 'Patient.name', path: 'Patient.name', min: 1, max: '1' }] },
      };
      await writeJsonFixture(root, 'target/package/package.json', JSON.stringify({
        name: 'example.ig', version: '1.0.0', fhirVersions: ['4.0.1'],
      }));
      await writeJsonFixture(root, 'target/package/StructureDefinition-target.json', JSON.stringify(profile));
      await mkdir(join(root, 'cache'));
      await symlink(join(root, 'target'), join(root, 'cache', 'example.ig#1.0.0'), 'dir');
      await writeJsonFixture(root, 'source.json', JSON.stringify({
        ...profile, url: 'http://example.test/StructureDefinition/source',
        extension: [url, `${url}|9.9.9`].map(valueCanonical => ({ url: extension, valueCanonical })),
        snapshot: { element: [{ id: 'Patient', path: 'Patient' }, { id: 'Patient.name', path: 'Patient.name', min: 0, max: '*' }] },
      }));
      const core = 'cache/hl7.fhir.r4.core#4.0.1/package';
      await writeJsonFixture(root, `${core}/package.json`, JSON.stringify({
        name: 'hl7.fhir.r4.core', version: '4.0.1', fhirVersions: ['4.0.1'],
      }));
      await writeJsonFixture(root, `${core}/StructureDefinition-StructureDefinition.json`, JSON.stringify({
        ...profile, url: 'http://hl7.org/fhir/StructureDefinition/StructureDefinition',
        name: 'StructureDefinition', version: '4.0.1', type: 'StructureDefinition', derivation: 'specialization',
        baseDefinition: 'http://hl7.org/fhir/StructureDefinition/DomainResource',
        snapshot: { element: [{ id: 'StructureDefinition', path: 'StructureDefinition', min: 0, max: '*' }] },
      }));
      const result = await runCli(['source.json', '--format=json', '--fail-on=none', '--offline',
        '--package-cache', 'cache', '--ig', 'example.ig#1.0.0'], root);
      expect(result.code).toBe(0);
      const report = JSON.parse(result.stdout);
      expect(report.results[0].profileCompliance).toEqual([
        { claimedCanonical: url, status: 'fail' },
        { claimedCanonical: `${url}|9.9.9`, status: 'unresolved' },
      ]);
      expect(report.results[0].issues).toEqual(expect.arrayContaining([
        expect.objectContaining({ code: 'sd-complies-with-violation', claimedCanonical: url, details: expect.objectContaining({
          reasons: [
            expect.objectContaining({ code: 'cw-cardinality-loosened-min', path: 'Patient.name' }),
            expect.objectContaining({ code: 'cw-cardinality-widened-max', path: 'Patient.name' }),
          ],
        }) }),
        expect.objectContaining({ code: 'sd-complies-with-unresolved', claimedCanonical: `${url}|9.9.9`,
          details: expect.objectContaining({ complianceStatus: 'unresolved' }) }),
      ]));
      expect((await readdir(join(root, 'cache'))).sort()).toEqual(['example.ig#1.0.0', 'hl7.fhir.r4.core#4.0.1']);
    }, 30_000);

    it('exits with code 2 when the output target cannot be written', async () => {
      const root = await createTempDir();
      await writeJsonFixture(root, 'fixtures/bad.json', '{');
      await mkdir(join(root, 'reports'), { recursive: true });

      const result = await runCli([
        'fixtures',
        '--format=json',
        '--output',
        'reports',
        '--fail-on=none',
      ], root);

      expect(result.code).toBe(2);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('Could not write output file:');
    });

    it('flushes >64KB piped JSON error output completely before exiting with code 1', async () => {
      const root = await createTempDir();
      const fileCount = 600;
      const fixturesDir = join(root, 'fixtures');
      await mkdir(fixturesDir, { recursive: true });
      await Promise.all(
        Array.from({ length: fileCount }, (_, index) =>
          writeFile(join(fixturesDir, `broken-${String(index).padStart(4, '0')}.json`), '{', 'utf8')),
      );

      const result = spawnSync(process.execPath, [
        tsxBin,
        '--tsconfig',
        repoTsconfig,
        cliEntry,
        'fixtures',
        '--format=json',
      ], {
        cwd: root,
        env: {
          ...process.env,
          NO_COLOR: '1',
        },
        encoding: 'utf8',
        maxBuffer: 4 * 1024 * 1024,
      });

      expect(result.error).toBeUndefined();
      expect(result.status).toBe(1);
      expect(result.stderr).toBe('');
      expect(Buffer.byteLength(result.stdout, 'utf8')).toBeGreaterThan(65_536);

      const report = JSON.parse(result.stdout) as {
        summary: { files: number; errors: number; warnings: number; issues: number };
        results: Array<{ file: string; error?: string }>;
      };
      expect(report.summary).toEqual({
        files: fileCount,
        errors: fileCount,
        warnings: 0,
        issues: 0,
      });
      expect(report.results).toHaveLength(fileCount);
      expect(report.results[fileCount - 1]?.file.replace(/\\/g, '/')).toMatch(
        new RegExp(`fixtures/broken-${String(fileCount - 1).padStart(4, '0')}\\.json$`),
      );
    });

    it('exits cleanly with code 1 when piped stdout closes early (EPIPE)', async () => {
      const root = await createTempDir();
      const fixturesDir = join(root, 'fixtures');
      await mkdir(fixturesDir, { recursive: true });
      await Promise.all(
        Array.from({ length: 600 }, (_, index) =>
          writeFile(join(fixturesDir, `broken-${String(index).padStart(4, '0')}.json`), '{', 'utf8')),
      );

      const run = await new Promise<{ code: number | null; stderr: string }>((resolveRun, reject) => {
        const child = spawn(process.execPath, [
          tsxBin,
          '--tsconfig',
          repoTsconfig,
          cliEntry,
          'fixtures',
          '--format=json',
        ], {
          cwd: root,
          env: {
            ...process.env,
            NO_COLOR: '1',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });

        let stderr = '';
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', chunk => {
          stderr += chunk;
        });
        child.stdout.once('data', () => {
          child.stdout.destroy();
        });
        child.on('error', reject);
        child.on('close', code => resolveRun({ code, stderr }));
      });

      expect(run.code).toBe(1);
      expect(run.stderr).toBe('');
    });
  });
});

describe("cli-args", () => {
  describe('CLI argument parsing', () => {
    it('parses defaults and repeatable filters', () => {
      expect(parseArgs([
        'fixtures',
        '--profile-url=http://example.test/Profile',
        '--fhir-version',
        'R4B',
        '--fail-on=warning',
        '--format=json',
        '--output',
        'report.json',
        '--summary-only',
        '--include',
        '**/*.fhir.json,extra/*.json',
        '--exclude',
        '**/drafts/**',
      ])).toEqual({
        paths: ['fixtures'],
        profileUrl: 'http://example.test/Profile',
        fhirVersion: 'R4B',
        failOn: 'warning',
        format: 'json',
        output: 'report.json',
        summaryOnly: true,
        include: ['**/*.fhir.json', 'extra/*.json'],
        exclude: ['**/drafts/**'],
      });
    });

    it('requires at least one input path', () => {
      expect(() => parseArgs(['--format=json'])).toThrow('At least one file or folder path is required');
    });

    it.each([
      ['--tx-server', 'http://localhost:8080/fhir/r4/'],
      ['--tx-server=http://localhost:8080/fhir/r4'],
    ])('accepts a FHIR terminology base URL via %s', (...args) => {
      expect(parseArgs(['fixtures', ...args]).txServer).toBe('http://localhost:8080/fhir/r4');
    });

    it.each(['', 'none', '--format=json', 'file:///tmp/fhir', 'https://user:token@example.org/fhir',
      'https://example.org/fhir?key=secret', 'https://example.org/fhir#anchor'])('rejects an invalid terminology endpoint', value => {
      expect(() => parseArgs(['fixtures', '--tx-server', value])).toThrow('--tx-server requires an HTTP(S) base URL');
    });

    it('rejects invalid enum options', () => {
      expect(() => parseArgs(['fixtures', '--fhir-version=R3'])).toThrow('--fhir-version must be one of: R4, R4B, R5, R6');
      expect(() => parseArgs(['fixtures', '--fail-on=critical'])).toThrow('--fail-on must be one of: error, warning, none');
      expect(() => parseArgs(['fixtures', '--format=yaml'])).toThrow('--format must be one of: text, json');
    });

    it('parses offline validation with repeatable installed package pins', () => {
      expect(parseArgs(['examples', '--offline', '--package-cache', 'cache', '--ig', 'example.one#1.0.0',
        '--ig=example.two#2.0.0', '--persist-terminology-index'])).toMatchObject({
        packageCache: 'cache', offline: true, igs: { 'example.one': '1.0.0', 'example.two': '2.0.0' },
        persistTerminologyIndex: true,
      });
      expect(() => parseArgs(['examples', '--ig', 'example.one'])).toThrow('id#version');
      expect(() => parseArgs(['examples', '--ig', 'example.one#1.0.0', '--ig', 'example.one#2.0.0'])).toThrow('Conflicting --ig');
      expect(() => parseArgs(['examples', '--offline', '--tx-server', 'https://example.com/fhir'])).toThrow('cannot be combined');
    });

    it('prints help and exits for help flags', () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
        throw new Error('exit');
      }) as never);

      try {
        expect(() => parseArgs(['--help'])).toThrow('exit');
        expect(logSpy).toHaveBeenCalledWith(usage());
        expect(exitSpy).toHaveBeenCalledWith(0);
      } finally {
        logSpy.mockRestore();
        exitSpy.mockRestore();
      }
    });
  });
});

describe("cli-file-matching", () => {
  const tempDirs: string[] = [];

  async function createTempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'records-cli-files-'));
    tempDirs.push(dir);
    return dir;
  }

  async function writeFixture(root: string, relativePath: string): Promise<string> {
    const file = join(root, relativePath);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, '{}', 'utf8');
    return file;
  }

  describe('CLI file matching helpers', () => {
    afterEach(async () => {
      await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
    });

    it('splits comma-separated include and exclude patterns', () => {
      expect(splitPatterns('**/*.json, fixtures/*.fhir.json, ,')).toEqual([
        '**/*.json',
        'fixtures/*.fhir.json',
      ]);
    });

    it('supports ** globs across zero or more directories', () => {
      const pattern = globToRegExp('fixtures/**/*.json');

      expect(pattern.test('fixtures/patient.json')).toBe(true);
      expect(pattern.test('fixtures/nested/patient.json')).toBe(true);
      expect(pattern.test('fixtures/nested/patient.xml')).toBe(false);
    });

    it('walks JSON, XML, and NDJSON FHIR inputs from nested folders', async () => {
      const root = await createTempDir();
      const patient = await writeFixture(root, 'fixtures/patient.json');
      const observation = await writeFixture(root, 'fixtures/nested/observation.json');
      const patientXml = await writeFixture(root, 'fixtures/patient.xml');
      const bulk = await writeFixture(root, 'fixtures/bulk.ndjson');
      await writeFixture(root, 'fixtures/notes.txt');

      expect(Array.from(walkFhirInput(join(root, 'fixtures'))).sort()).toEqual([
        bulk,
        observation,
        patient,
        patientXml,
      ].sort());
    });

    it('applies include defaults and explicit excludes', async () => {
      const root = await createTempDir();
      const selected = await writeFixture(root, 'fixtures/patient.json');
      const draft = await writeFixture(root, 'fixtures/drafts/patient.json');

      const originalCwd = process.cwd();
      process.chdir(root);
      try {
        expect(shouldIncludeFile(selected, { include: [], exclude: ['**/drafts/**'] })).toBe(true);
        expect(shouldIncludeFile(draft, { include: [], exclude: ['**/drafts/**'] })).toBe(false);
        expect(shouldIncludeFile(selected, { include: ['**/*.fhir.json'], exclude: [] })).toBe(false);
      } finally {
        process.chdir(originalCwd);
      }
    });
  });
});

describe("cli-pack-execution", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function createMinimalPack(overrides: Record<string, unknown> = {}) {
    return parseCompiledValidationPack({
      schemaVersion: '1.0',
      id: 'gematik-cli-test',
      version: '1.0.0',
      sourceFormat: 'records-pack',
      sourceSha256: 'a'.repeat(64),
      fhirVersion: 'R4',
      timeZone: 'Europe/Berlin',
      packageRefs: [{
        id: 'de.gematik.test',
        version: '1.0.0',
        sha256: 'b'.repeat(64),
        source: 'embedded-tgz',
        filename: 'de.gematik.test-1.0.0.tgz',
      }],
      dependencyLists: [{
        id: 'dep-2026',
        packages: ['de.gematik.test#1.0.0'],
        validFrom: '2026-01-01',
        validTill: '2026-12-31',
      }],
      supportedProfiles: {
        'https://example.org/StructureDefinition/TestPatient': {
          profileVersions: {
            '1.0.0': {
              dependencyLists: ['dep-2026'],
              creationDateLocator: 'Patient.birthDate',
            },
          },
        },
      },
      selector: {
        profileCanonicals: ['https://example.org/StructureDefinition/TestPatient'],
      },
      policy: {
        unknownProfilePolicy: 'unsupported',
        unknownExtensionPolicy: 'allow',
        requireDeclaredProfile: false,
        ignoredCodeSystems: ['http://fhir.de/CodeSystem/bfarm/icd-10-gm'],
        acceptedEncodings: ['xml', 'json'],
        messageTransforms: [],
      },
      ...overrides,
    });
  }

  describe('CLI pack execution, minimal ZIP reader, and --validation-date (P2)', () => {
    it('extracts ZIP entries safely and rejects path traversal', () => {
      const validZip = zipSync({
        'pack.json': new TextEncoder().encode('{"ok":true}'),
      });
      const entries = extractZipEntries(validZip);
      expect(entries.get('pack.json')).toBeDefined();

      const traversalZip = zipSync({
        '../evil.txt': new TextEncoder().encode('nope'),
      });
      expect(() => extractZipEntries(traversalZip)).toThrow(/Unsafe ZIP entry path/);
    });

    it('parses --validation-date and rejects malformed calendar dates', () => {
      const opts = parseArgs(['--stdin', '--validation-date', '2027-05-31']);
      expect(opts.validationDate).toBe('2027-05-31');
      expect(() => parseArgs(['--stdin', '--validation-date', '2027-02-30']))
        .toThrow(/--validation-date requires a valid YYYY-MM-DD/);
    });

    it('overrides creationDateLocator when validationDateOverride is supplied', () => {
      const pack = createMinimalPack();
      const patient = {
        resourceType: 'Patient',
        meta: { profile: ['https://example.org/StructureDefinition/TestPatient|1.0.0'] },
        birthDate: '2026-06-15',
      };
      expect(resolveCandidateDependencyLists(pack, patient).status).toBe('matched');
      const future = resolveCandidateDependencyLists(pack, patient, { validationDateOverride: '2027-06-01' });
      expect(future.status).toBe('outside-validity');
      expect(future.businessDate).toBe('2027-06-01');
    });

    it('loads a compiled pack .zip archive with embedded .tgz into CAS and executes full pack policies in CLI', async () => {
      const root = mkdtempSync(path.join(tmpdir(), 'records-cli-pack-zip-'));
      tempDirs.push(root);

      const src = path.join(root, 'pkg-src');
      const pkgDir = path.join(src, 'package');
      mkdirSync(pkgDir, { recursive: true });
      writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({
        name: 'de.gematik.test',
        version: '1.0.0',
        canonical: 'https://example.org',
      }));
      writeFileSync(path.join(pkgDir, '.index.json'), JSON.stringify({
        'index-version': 1,
        files: [{
          filename: 'StructureDefinition-TestPatient.json',
          resourceType: 'StructureDefinition',
          id: 'TestPatient',
          url: 'https://example.org/StructureDefinition/TestPatient',
          version: '1.0.0',
        }],
      }));
      writeFileSync(path.join(pkgDir, 'StructureDefinition-TestPatient.json'), JSON.stringify({
        resourceType: 'StructureDefinition',
        id: 'TestPatient',
        url: 'https://example.org/StructureDefinition/TestPatient',
        version: '1.0.0',
        type: 'Patient',
        kind: 'resource',
        abstract: false,
        baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Patient',
        derivation: 'constraint',
      }));
      const tgzPath = path.join(root, 'de.gematik.test-1.0.0.tgz');
      await tar.create({ gzip: true, cwd: src, file: tgzPath }, ['package']);
      const tgzBytes = new Uint8Array(readFileSync(tgzPath));

      const { createHash } = await import('node:crypto');
      const tgzSha = createHash('sha256').update(tgzBytes).digest('hex');
      const pack = createMinimalPack({
        packageRefs: [{
          id: 'de.gematik.test',
          version: '1.0.0',
          sha256: tgzSha,
          source: 'embedded-tgz',
          filename: 'de.gematik.test-1.0.0.tgz',
        }],
        policy: {
          unknownProfilePolicy: 'unsupported',
          unknownExtensionPolicy: 'allow',
          requireDeclaredProfile: false,
          ignoredCodeSystems: ['http://fhir.de/CodeSystem/bfarm/icd-10-gm'],
          acceptedEncodings: ['xml'],
          messageTransforms: [],
        },
      });
      const zipBytes = zipSync({
        'pack.json': new TextEncoder().encode(JSON.stringify(pack)),
        'package/de.gematik.test-1.0.0.tgz': tgzBytes,
      });
      const zipPath = path.join(root, 'test-pack.zip');
      writeFileSync(zipPath, zipBytes);

      const cacheDir = path.join(root, 'cas');
      mkdirSync(cacheDir, { recursive: true });
      const loaded = await loadCompiledPackArchive(zipPath, cacheDir);
      expect(loaded.pack.id).toBe('gematik-cli-test');
      expect(loaded.packageViewDir).toBeTruthy();

      // JSON input rejected by acceptedEncodings: ['xml']
      const mockValidate = vi.fn().mockResolvedValue([
        {
          aspect: 'terminology',
          severity: 'error',
          code: 'terminology-code-system-not-found',
          path: 'Condition.code',
          message: 'Unknown codeSystem',
          details: { codeSystem: 'http://fhir.de/CodeSystem/bfarm/icd-10-gm' },
        },
      ]);
      const jsonRes = await runValidationFromContent(
        JSON.stringify({
          resourceType: 'Patient',
          meta: { profile: ['https://example.org/StructureDefinition/TestPatient|1.0.0'] },
          birthDate: '2026-06-15',
        }),
        '<stdin>',
        parseArgs(['--stdin', '--pack', zipPath, '--package-cache', cacheDir]),
        mockValidate,
      );
      expect(jsonRes.results[0].issues.some(i => i.code === 'validation-pack-encoding-not-accepted')).toBe(true);
      // Ignored CodeSystem error suppressed by Dual-Ledger policy
      expect(jsonRes.results[0].issues.some(i => i.code === 'terminology-code-system-not-found')).toBe(false);

      // XML file accepted + --validation-date outside validity caught
      const xmlPath = path.join(root, 'patient.xml');
      writeFileSync(
        xmlPath,
        '<Patient xmlns="http://hl7.org/fhir"><meta><profile value="https://example.org/StructureDefinition/TestPatient|1.0.0"/></meta><birthDate value="2026-06-15"/></Patient>',
      );
      const outOfDate = await runValidation(
        [xmlPath],
        parseArgs([xmlPath, '--pack', zipPath, '--package-cache', cacheDir, '--validation-date', '2027-01-15']),
        mockValidate,
      );
      expect(outOfDate.results[0].issues.some(i => i.code === 'validation-pack-encoding-not-accepted')).toBe(false);
      expect(outOfDate.results[0].issues.some(i => i.code === 'validation-pack-outside-validity')).toBe(true);
      expect(JSON.stringify(outOfDate)).not.toContain('2026-06-15');
      expect(JSON.stringify(outOfDate)).not.toContain('2027-01-15');
    });

    it('never echoes clinical dates or malformed payload excerpts in CLI pack/config errors', async () => {
      const pack = createMinimalPack();
      const issue = createOutsideValidityIssue({ resourceType: 'Patient', birthDate: '1984-07-19' }, pack, '1984-07-19');
      expect(JSON.stringify(issue)).not.toContain('1984-07-19');
      expect(typeof issue.details === 'object' ? issue.details?.businessDateResolved : undefined).toBe(true);

      const root = mkdtempSync(path.join(tmpdir(), 'records-cli-no-echo-'));
      tempDirs.push(root);
      const phi = 'SSN-444-55-6666-Max-Mustermann';
      const brokenJsonPath = path.join(root, 'accidental-patient.json');
      writeFileSync(brokenJsonPath, `{"resourceType":"Patient","name":[{"text":"${phi}"}`);

      expect(() => loadCompiledPackFromFile(brokenJsonPath)).toThrow(/Invalid JSON syntax/);
      try {
        loadCompiledPackFromFile(brokenJsonPath);
      } catch (err) {
        expect(String(err)).not.toContain(phi);
      }
      try {
        loadAdvisorRulesFromFile(brokenJsonPath);
      } catch (err) {
        expect(String(err)).not.toContain(phi);
      }

      const badZipPath = path.join(root, 'broken-manifest.zip');
      writeFileSync(badZipPath, zipSync({
        'pack.json': new TextEncoder().encode(`{"id":"${phi}"`),
      }));
      await expect(loadCompiledPackArchive(badZipPath, root)).rejects.toThrow(/^((?!SSN-444-55-6666).)*$/);

      const brokenYamlPath = path.join(root, 'accidental-patient.yaml');
      writeFileSync(brokenYamlPath, `resourceType: Patient\nname: "${phi}\n  unterminated`);
      try {
        loadAdvisorRulesFromFile(brokenYamlPath);
        expect.unreachable('Expected YAML advisor parse failure');
      } catch (err) {
        expect(String(err)).not.toContain(phi);
      }
      try {
        loadCompiledPackFromFile(brokenYamlPath);
        expect.unreachable('Expected YAML pack parse failure');
      } catch (err) {
        expect(String(err)).not.toContain(phi);
      }
    });

    it('compiles an unmodified gematik RefV plugin .zip (config.yaml + package/*.tgz) via --pack and loads YAML --advisor files', async () => {
      const root = mkdtempSync(path.join(tmpdir(), 'records-cli-gematik-refv-zip-'));
      tempDirs.push(root);

      const src = path.join(root, 'pkg-src');
      const pkgDir = path.join(src, 'package');
      mkdirSync(pkgDir, { recursive: true });
      writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({
        name: 'de.gematik.isik',
        version: '5.1.3',
        canonical: 'https://gematik.de/fhir/isik',
      }));
      writeFileSync(path.join(pkgDir, 'StructureDefinition-ISiKPatient.json'), JSON.stringify({
        resourceType: 'StructureDefinition',
        id: 'ISiKPatient',
        url: 'https://gematik.de/fhir/isik/StructureDefinition/ISiKPatient',
        version: '5.1.3',
        type: 'Patient',
        kind: 'resource',
        abstract: false,
        baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Patient',
        derivation: 'constraint',
      }));
      const tgzPath = path.join(root, 'de.gematik.isik-5.1.3.tgz');
      await tar.create({ gzip: true, cwd: src, file: tgzPath }, ['package']);
      const tgzBytes = new Uint8Array(readFileSync(tgzPath));

      const gematikConfigYaml = `---
configSpecVersion: "2.0"
id: "isik5"
version: "1.0.4"
description: "Referenzvalidator-Plugin für\\
  \\ ISiK Stufe 5"
validation:
  validationOptions:
    profileValidityPeriodCheckStrategy: "IGNORE"
  dependencyLists:
  - fhirPackage: "de.gematik.isik-5.1.3.tgz"
    validFrom: "2025-01-01"
    validTill: "2025-12-31"
    validationMessageTransformations:
    - severityLevelFrom: "error"
      severityLevelTo: "information"
      locatorString: "urn:ihe:iti:xds:2017:mimeTypeSufficient"
      messageId: "Terminology_TX_Confirm_4a"
  errorOnUnknownProfile: "true"
  anyExtensionsAllowed: "true"
  ignoredCodeSystems:
  - "http://snomed.info/sct"
`;
      const refvZipPath = path.join(root, 'isik5-1.0.4.zip');
      writeFileSync(refvZipPath, zipSync({
        'config.yaml': new TextEncoder().encode(gematikConfigYaml),
        'package/de.gematik.isik-5.1.3.tgz': tgzBytes,
      }));

      const cacheDir = path.join(root, 'cas');
      mkdirSync(cacheDir, { recursive: true });
      const loaded = await loadCompiledPackArchive(refvZipPath, cacheDir);
      expect(loaded.pack.id).toBe('isik5');
      expect(loaded.pack.sourceFormat).toBe('gematik-refv-v2');
      expect(loaded.pack.policy.profileValidityPeriodCheckStrategy).toBe('ignore');
      expect(loaded.packageViewDir).toBeTruthy();
      expect(extractPackPackagePins(loaded.pack)).toEqual({ 'de.gematik.isik': '5.1.3' });
      expect(extractPackAdvisorRules(loaded.pack)).toHaveLength(1);

      // Load gematik config.yaml directly as --advisor YAML
      const gematikAdvisorPath = path.join(root, 'gematik-config.yaml');
      writeFileSync(gematikAdvisorPath, gematikConfigYaml);
      const gematikRules = loadAdvisorRulesFromFile(gematikAdvisorPath);
      expect(gematikRules).toHaveLength(1);
      expect(gematikRules[0]).toMatchObject({
        action: 'override-severity',
        transform: { severity: 'information' },
      });

      // Load native AdvisorRuleSet YAML (folded >- block scalars & array matchers like mii-kds.yaml)
      const advisorYamlPath = path.join(root, 'mii-advisor.yml');
      writeFileSync(advisorYamlPath, `
version: '1.0'
rules:
  - id: mii-kds-patientennummer-assigner-missing
    action: override-severity
    match:
      code:
        - profile-slice-min-cardinality
        - profile-extension-min-cardinality
      path: Patient.identifier
      profile: 'https://www.medizininformatik-initiative.de/fhir/core/modul-person/'
    transform:
      severity: information
    reason: >-
      MII KDS Person — Patientennummer assigner
      often missing in legacy DE-source data.
    enabled: true
`);
      const yamlAdvisorRules = loadAdvisorRulesFromFile(advisorYamlPath);
      expect(yamlAdvisorRules).toHaveLength(1);
      expect(yamlAdvisorRules[0]).toMatchObject({
        id: 'mii-kds-patientennummer-assigner-missing',
        action: 'override-severity',
        reason: 'MII KDS Person — Patientennummer assigner often missing in legacy DE-source data.',
      });

      const mockValidate = vi.fn().mockResolvedValue([
        {
          aspect: 'terminology',
          severity: 'error',
          code: 'terminology-code-system-not-found',
          path: 'Patient.communication[0].language',
          message: 'Unknown system http://snomed.info/sct',
          details: { system: 'http://snomed.info/sct' },
        },
      ]);
      const cliRun = await runValidationFromContent(
        JSON.stringify({
          resourceType: 'Patient',
          meta: { profile: ['https://gematik.de/fhir/isik/StructureDefinition/ISiKPatient|5.1.3'] },
        }),
        '<stdin>',
        parseArgs(['--stdin', '--pack', refvZipPath, '--package-cache', cacheDir, '--validation-date', '2029-01-01']),
        mockValidate,
      );
      expect(cliRun.results[0].issues.some(i => i.code === 'validation-pack-outside-validity')).toBe(false);
      expect(cliRun.results[0].issues.some(i => i.code === 'terminology-code-system-not-found')).toBe(false);
    });
  });
});

describe("cli-renderer", () => {
  const baseOptions: Pick<CliOptions, 'format' | 'summaryOnly'> = {
    format: 'text',
    summaryOnly: false,
  };

  const summary: CliSummary = {
    files: 2,
    errors: 1,
    warnings: 1,
    issues: 2,
  };

  const results: FileResult[] = [
    {
      file: 'fixtures/patient.json',
      resourceType: 'Patient',
      profileUrl: 'http://hl7.org/fhir/StructureDefinition/Patient',
      issues: [
        {
          severity: 'warning',
          path: 'Patient.name[0]',
          code: 'business-rule',
          message: 'Name is incomplete',
        },
        {
          severity: 'error',
          code: 'required',
        },
      ],
    },
    {
      file: 'fixtures/bad.json',
      error: 'Could not parse JSON: Unexpected end of JSON input',
      issues: [],
    },
  ];

  describe('CLI renderer', () => {
    it('renders full text output with issue fallbacks and parse errors', () => {
      expect(renderCliOutput(summary, results, baseOptions)).toBe([
        'WARNING fixtures/patient.json Patient.name[0] business-rule: Name is incomplete',
        'ERROR fixtures/patient.json <resource> required: required',
        'ERROR fixtures/bad.json: Could not parse JSON: Unexpected end of JSON input',
        'Validated 2 file(s): 1 error(s), 1 warning(s), 2 issue(s).',
      ].join('\n'));
    });

    it('renders summary-only text output', () => {
      expect(renderCliOutput(summary, results, { ...baseOptions, summaryOnly: true })).toBe(
        'Validated 2 file(s): 1 error(s), 1 warning(s), 2 issue(s).',
      );
    });

    it('renders summary-only JSON without per-file results', () => {
      const rendered = renderCliOutput(summary, results, { format: 'json', summaryOnly: true });

      expect(JSON.parse(rendered)).toEqual({ summary });
      expect(rendered).not.toContain('fixtures/patient.json');
    });

    it('renders full JSON output with per-file results', () => {
      expect(JSON.parse(renderCliOutput(summary, results, { format: 'json', summaryOnly: false }))).toEqual({
        summary,
        results,
      });
    });

    it('normalizes issue fields from validator-like objects', () => {
      expect(severityOf({})).toBe('information');
      expect(issuePath({ path: '' })).toBe('<resource>');
      expect(issueMessage({ code: 'unknown' })).toBe('unknown');
    });
  });
});

describe("cli-runner", () => {
  const tempDirs: string[] = [];

  async function createTempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'records-cli-runner-'));
    tempDirs.push(dir);
    return dir;
  }

  async function writeFixture(root: string, relativePath: string, contents = '{}'): Promise<string> {
    const file = join(root, relativePath);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, contents, 'utf8');
    return file;
  }

  describe('CLI runner input discovery', () => {
    afterEach(async () => {
      await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
    });

    it.each([
      { declared: undefined, requested: undefined, reported: 'http://hl7.org/fhir/StructureDefinition/heartrate' },
      { declared: 'https://example.org/declared', requested: undefined, reported: 'https://example.org/declared' },
      { declared: 'https://example.org/declared', requested: 'https://example.org/explicit', reported: 'https://example.org/explicit' },
    ])('lets the engine select a profile unless the caller explicitly requests $requested', async ({ declared, requested, reported }) => {
      const root = await createTempDir();
      const resource = { resourceType: 'Observation',
        code: { coding: [{ system: 'http://loinc.org', code: '8867-4' }] },
        ...(declared ? { meta: { profile: [declared] } } : {}) };
      const file = await writeFixture(root, 'observation.json', JSON.stringify(resource));
      const validateRequest = vi.fn(async () => []);
      const result = await runValidation([file], {
        paths: [root], fhirVersion: 'R4', failOn: 'none', format: 'json',
        summaryOnly: false, include: [], exclude: [], profileUrl: requested,
      }, validateRequest);

      expect(validateRequest).toHaveBeenCalledWith({ resource, fhirVersion: 'R4',
        ...(requested ? { profileUrl: requested } : {}) });
      expect(result.results[0].profileUrl).toBe(reported);
    });

    it('excludes the output report when it is inside a validated directory', async () => {
      const root = await createTempDir();
      await writeFixture(root, 'patient.json');
      await writeFixture(root, 'validation-report.json', 'Validated 1 file(s): 0 error(s), 0 warning(s), 0 issue(s).');

      const originalCwd = process.cwd();
      process.chdir(root);
      try {
        const files = findInputFiles({
          paths: ['.'],
          include: [],
          exclude: [],
          output: 'validation-report.json',
        });

        expect(files).toHaveLength(1);
        expect(files[0].endsWith('/patient.json')).toBe(true);
      } finally {
        process.chdir(originalCwd);
      }
    });

    it('reports a declared claim as unknown when validation stops before assessment', async () => {
      const root = await createTempDir();
      const claimedCanonical = 'https://example.org/StructureDefinition/claimed';
      const file = await writeFixture(root, 'profile.json', JSON.stringify({
        resourceType: 'StructureDefinition',
        extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/structuredefinition-compliesWithProfile',
          valueCanonical: claimedCanonical }],
      }));
      const result = await runValidation([file], {
        paths: [file], fhirVersion: 'R4', failOn: 'none', format: 'json',
        summaryOnly: false, include: [], exclude: [],
      }, async () => []);
      expect(result.results[0].profileCompliance).toEqual([{ claimedCanonical, status: 'unknown' }]);
    });

    it('excludes an absolute output report path from recursive input discovery', async () => {
      const root = await createTempDir();
      await writeFixture(root, 'fixtures/patient.json');
      const report = await writeFixture(root, 'fixtures/report.json', '{}');

      const files = findInputFiles({
        paths: [join(root, 'fixtures')],
        include: [],
        exclude: [],
        output: report,
      });

      expect(files).toHaveLength(1);
      expect(files[0].endsWith('/fixtures/patient.json')).toBe(true);
    });

    it('discovers XML and NDJSON inputs with the default filter', async () => {
      const root = await createTempDir();
      await writeFixture(root, 'patient.xml', '<Patient xmlns="http://hl7.org/fhir"/>');
      await writeFixture(root, 'bulk.ndjson', '{"resourceType":"Observation"}');
      await writeFixture(root, 'notes.txt', 'not FHIR');

      expect(findInputFiles({
        paths: [root],
        include: [],
        exclude: [],
      }).map(file => file.slice(root.length + 1))).toEqual([
        'bulk.ndjson',
        'patient.xml',
      ]);
    });

    it('normalizes XML and every NDJSON record before validation', async () => {
      const root = await createTempDir();
      const patientXml = await writeFixture(
        root,
        'patient.xml',
        '<Patient xmlns="http://hl7.org/fhir"><id value="xml-1"/></Patient>',
      );
      const bulk = await writeFixture(root, 'bulk.ndjson', [
        '{"resourceType":"Patient","id":"ndjson-1"}',
        '{"resourceType":"Observation","id":"ndjson-2","status":"final","code":{"text":"demo"}}',
      ].join('\n'));
      const validateRequest = vi.fn(async () => []);
      const options: CliOptions = {
        paths: [root],
        fhirVersion: 'R4',
        failOn: 'none',
        format: 'json',
        summaryOnly: true,
        include: [],
        exclude: [],
      };

      const result = await runValidation([patientXml, bulk], options, validateRequest);

      expect(validateRequest).toHaveBeenCalledTimes(3);
      expect(validateRequest).toHaveBeenNthCalledWith(1, expect.objectContaining({
        resource: { resourceType: 'Patient', id: 'xml-1' },
      }));
      expect(validateRequest).toHaveBeenNthCalledWith(2, expect.objectContaining({
        resource: { resourceType: 'Patient', id: 'ndjson-1' },
      }));
      expect(validateRequest).toHaveBeenNthCalledWith(3, expect.objectContaining({
        resource: expect.objectContaining({ resourceType: 'Observation', id: 'ndjson-2' }),
      }));
      expect(result.summary).toEqual({ files: 3, errors: 0, warnings: 0, issues: 0 });
    });

    it('shares a batch profile metadata cache across files in one CLI invocation', async () => {
      const { isBatchProfileMetadataCacheActive } = await import('../validation-dependency-snapshot.js');
      const root = await createTempDir();
      const first = await writeFixture(root, 'a.json', '{"resourceType":"Patient","id":"a"}');
      const second = await writeFixture(root, 'b.json', '{"resourceType":"Patient","id":"b"}');
      const activeFlags: boolean[] = [];
      const validateRequest = vi.fn(async () => {
        activeFlags.push(isBatchProfileMetadataCacheActive());
        return [];
      });
      const options: CliOptions = {
        paths: [root],
        fhirVersion: 'R4',
        failOn: 'none',
        format: 'json',
        summaryOnly: true,
        include: [],
        exclude: [],
      };

      expect(isBatchProfileMetadataCacheActive()).toBe(false);
      await runValidation([first, second], options, validateRequest);
      expect(activeFlags).toEqual([true, true]);
      expect(isBatchProfileMetadataCacheActive()).toBe(false);
    });
  });
});

describe("cli-sarif-and-power-flags", () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'records-cli-flags-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('CLI SARIF, OperationOutcome, and power flags', () => {
    it('parses --format sarif, --format operation-outcome, --lockfile, --advisor, --pack, and --stdin/-', () => {
      const opts = parseArgs([
        '-',
        '--format=sarif',
        '--lockfile', '.records-lock.json',
        '--advisor', 'advisor.json',
        '--pack', 'pack.json',
      ]);
      expect(opts.stdin).toBe(true);
      expect(opts.paths).toEqual([]);
      expect(opts.format).toBe('sarif');
      expect(opts.lockfile).toBe('.records-lock.json');
      expect(opts.advisor).toBe('advisor.json');
      expect(opts.pack).toBe('pack.json');

      const ooOpts = parseArgs(['--stdin', '--format', 'operation-outcome']);
      expect(ooOpts.stdin).toBe(true);
      expect(ooOpts.format).toBe('operation-outcome');
    });

    it('renders SARIF 2.1.0 with exact 1-based line/column regions and FHIR properties', async () => {
      const json = [
        '{',
        '  "resourceType": "Patient",',
        '  "birthDate": "not-a-date"',
        '}',
      ].join('\n');
      const mockValidate = vi.fn().mockResolvedValue([
        {
          aspect: 'structural',
          severity: 'error',
          code: 'invalid-date',
          path: 'Patient.birthDate',
          message: 'Invalid FHIR date format',
        },
      ]);

      const { summary, results } = await runValidationFromContent(
        json,
        'fixtures/patient.json',
        parseArgs(['--stdin', '--format=sarif']),
        mockValidate,
      );

      expect(summary.errors).toBe(1);
      expect(results[0].issues[0].sourceLocation).toEqual({
        line: 3,
        column: 16,
        endLine: 3,
        endColumn: 28,
      });

      const sarif = JSON.parse(renderCliOutput(summary, results, { format: 'sarif', summaryOnly: false }));
      expect(sarif.version).toBe('2.1.0');
      expect(sarif.runs[0].tool.driver.name).toBe('@records-fhir/validator');
      expect(sarif.runs[0].results[0]).toMatchObject({
        ruleId: 'invalid-date',
        level: 'error',
        locations: [{
          physicalLocation: {
            artifactLocation: { uri: 'fixtures/patient.json' },
            region: { startLine: 3, startColumn: 16, endLine: 3, endColumn: 28 },
          },
        }],
        properties: { fhirPath: 'Patient.birthDate', resourceType: 'Patient' },
      });

      const text = renderCliOutput(summary, results, { format: 'text', summaryOnly: false });
      expect(text).toContain('ERROR fixtures/patient.json:3:16 Patient.birthDate invalid-date: Invalid FHIR date format');

      const oo = JSON.parse(renderCliOutput(summary, results, { format: 'operation-outcome', summaryOnly: false }));
      expect(oo.resourceType).toBe('OperationOutcome');
      expect(oo.issue[0]).toMatchObject({
        severity: 'error',
        code: 'invalid',
        details: {
          coding: [{ code: 'invalid-date' }],
        },
        expression: ['Patient.birthDate'],
        location: ['fixtures/patient.json:3:16'],
      });
    });

    it('loads lockfile pins, HL7 advisor.json suppressions, Firely QC rules, and CompiledValidationPacks', async () => {
      const dir = makeTempDir();

      const lockPath = join(dir, '.records-lock.json');
      writeFileSync(lockPath, JSON.stringify({
        packages: [{ id: 'de.basisprofil.r4', version: '1.5.0' }],
      }));
      expect(loadLockfilePackagePins(lockPath)).toEqual({ 'de.basisprofil.r4': '1.5.0' });

      const hl7AdvisorPath = join(dir, 'advisor.json');
      writeFileSync(hl7AdvisorPath, JSON.stringify({
        suppress: ['Invalid FHIR date'],
      }));
      const hl7Rules = loadAdvisorRulesFromFile(hl7AdvisorPath);
      expect(hl7Rules).toHaveLength(1);
      expect(hl7Rules[0].action).toBe('suppress');

      const firelyPath = join(dir, 'firely-qc.json');
      writeFileSync(firelyPath, JSON.stringify([
        { action: 'suppress', issue: 'invalid-date' },
      ]));
      expect(loadAdvisorRulesFromFile(firelyPath)[0]).toMatchObject({
        action: 'suppress',
        match: { code: 'invalid-date' },
      });

      const packPath = join(dir, 'pack.json');
      writeFileSync(packPath, JSON.stringify({
        schemaVersion: '1.0',
        id: 'demo-pack',
        version: '1.0.0',
        sourceFormat: 'records-pack',
        sourceSha256: 'a'.repeat(64),
        packageRefs: [{
          id: 'de.basisprofil.r4',
          version: '1.5.0',
          sha256: 'b'.repeat(64),
          source: 'registry',
        }],
        dependencyLists: [{
          id: 'dep-1',
          packages: ['de.basisprofil.r4#1.5.0'],
        }],
        policy: {
          unknownProfilePolicy: 'allow-base-fallback',
          unknownExtensionPolicy: 'allow',
          messageTransforms: [{
            severityLevelFrom: 'error',
            severityLevelTo: 'warning',
            locatorString: 'Invalid FHIR date',
          }],
        },
      }));
      const pack = loadCompiledPackFromFile(packPath);
      expect(extractPackPackagePins(pack)).toEqual({ 'de.basisprofil.r4': '1.5.0' });
      expect(extractPackAdvisorRules(pack)).toHaveLength(1);

      // End-to-end advisor suppression in runValidationFromContent
      const mockValidate = vi.fn().mockResolvedValue([
        {
          aspect: 'structural',
          severity: 'error',
          code: 'invalid-date',
          path: 'Patient.birthDate',
          message: 'Invalid FHIR date format',
        },
      ]);
      const suppressed = await runValidationFromContent(
        '{"resourceType":"Patient","birthDate":"bad"}',
        '<stdin>',
        parseArgs(['--stdin', '--advisor', hl7AdvisorPath]),
        mockValidate,
      );
      expect(suppressed.summary.errors).toBe(0);
      expect(suppressed.summary.issues).toBe(0);

      // End-to-end pack severity downgrade (error -> warning)
      const downgraded = await runValidationFromContent(
        '{"resourceType":"Patient","birthDate":"bad"}',
        '<stdin>',
        parseArgs(['--stdin', '--pack', packPath]),
        mockValidate,
      );
      expect(downgraded.summary.errors).toBe(0);
      expect(downgraded.summary.warnings).toBe(1);
    });
  });
});

describe("cli-streaming-workers", () => {
  const testDir = dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(testDir, '../../../..');
  const compiledCliEntry = join(repoRoot, 'packages/validator/dist/cli.js');
  const tempDirs: string[] = [];

  async function createTempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'records-cli-stream-workers-'));
    tempDirs.push(dir);
    return dir;
  }

  async function writeFixture(root: string, relativePath: string, contents: string): Promise<string> {
    const file = join(root, relativePath);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, contents, 'utf8');
    return file;
  }

  function baseOptions(paths: string[], overrides: Partial<CliOptions> = {}): CliOptions {
    return {
      paths,
      fhirVersion: 'R4',
      failOn: 'none',
      format: 'json',
      summaryOnly: false,
      include: [],
      exclude: [],
      ...overrides,
    };
  }

  function runCompiledCli(args: string[], cwd: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return new Promise((resolveRun, reject) => {
      const child = spawn(process.execPath, [compiledCliEntry, ...args], {
        cwd,
        env: { ...process.env, NO_COLOR: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', chunk => {
        stdout += chunk;
      });
      child.stderr.on('data', chunk => {
        stderr += chunk;
      });
      child.on('error', reject);
      child.on('close', code => {
        resolveRun({ code, stdout, stderr });
      });
    });
  }

  describe('--workers CLI argument parsing', () => {
    it('parses valid worker counts and documents --workers in usage', () => {
      expect(parseArgs(['fixtures']).workers).toBeUndefined();
      expect(parseArgs(['fixtures', '--workers', '1']).workers).toBe(1);
      expect(parseArgs(['fixtures', '--workers=4']).workers).toBe(4);
      expect(parseArgs(['fixtures', '--workers', '16']).workers).toBe(16);
      expect(usage()).toContain('--workers <n>');
    });

    it.each([
      ['--workers', '0'],
      ['--workers', '17'],
      ['--workers', '-1'],
      ['--workers', '2.5'],
      ['--workers', 'abc'],
      ['--workers', '2abc'],
      ['--workers', ''],
      ['--workers='],
      ['--workers'],
      ['--workers', '--format=json'],
    ])('rejects invalid worker arguments %s %s', (...args) => {
      expect(() => parseArgs(['fixtures', ...args])).toThrow('--workers must be an integer between 1 and 16');
    });
  });

  describe('streaming NDJSON validation', () => {
    afterEach(async () => {
      await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
    });

    it('preserves single-record filename, BOM/CRLF handling, and decimal number sources', async () => {
      const root = await createTempDir();
      const file = await writeFixture(
        root,
        'single.ndjson',
        '\uFEFF{"resourceType":"Observation","id":"obs-1","valueQuantity":{"value":1.50}}\r\n',
      );
      let capturedSource: string | undefined;
      const validateRequest = vi.fn(async ({ resource }) => {
        const valueQuantity = (resource as { valueQuantity?: { value: number } }).valueQuantity;
        capturedSource = valueQuantity ? numberSource(valueQuantity, 'value', valueQuantity.value) : undefined;
        return [];
      });

      const run = await runValidation([file], baseOptions([root]), validateRequest);

      expect(run.summary).toEqual({ files: 1, errors: 0, warnings: 0, issues: 0 });
      expect(run.results).toHaveLength(1);
      expect(run.results[0].file).toBe(file);
      expect(run.results[0].resourceType).toBe('Observation');
      expect(capturedSource).toBe('1.50');
    });

    it('streams large multi-line NDJSON files with deterministic #N ordering, profile override, and compliesWith', async () => {
      const root = await createTempDir();
      const totalRecords = 250;
      const claimedCanonical = 'https://example.org/StructureDefinition/claimed';
      const lines: string[] = [];
      for (let i = 1; i <= totalRecords; i++) {
        if (i === 1) {
          lines.push(JSON.stringify({
            resourceType: 'StructureDefinition',
            id: `sd-${i}`,
            extension: [{
              url: 'http://hl7.org/fhir/StructureDefinition/structuredefinition-compliesWithProfile',
              valueCanonical: claimedCanonical,
            }],
          }));
        } else {
          lines.push(JSON.stringify({ resourceType: 'Patient', id: `pat-${i}` }));
        }
      }
      const file = await writeFixture(root, 'large.ndjson', `${lines.join('\n')}\n`);
      const seenIds: string[] = [];
      const validateRequest = vi.fn(async ({ resource }) => {
        const id = (resource as { id?: string }).id ?? '';
        seenIds.push(id);
        return id === 'pat-2'
          ? [{ aspect: 'structural' as const, severity: 'warning' as const, code: 'demo-warning', message: 'Check patient 2', path: 'Patient.id' }]
          : [];
      });

      const explicitProfile = 'https://example.org/StructureDefinition/custom';
      const run = await runValidation([file], baseOptions([root], { profileUrl: explicitProfile }), validateRequest);

      expect(seenIds).toHaveLength(totalRecords);
      expect(seenIds[0]).toBe('sd-1');
      expect(seenIds[totalRecords - 1]).toBe(`pat-${totalRecords}`);
      expect(run.summary).toEqual({ files: totalRecords, errors: 0, warnings: 1, issues: 1 });
      expect(run.results[0].file).toBe(`${file}#1`);
      expect(run.results[0].profileUrl).toBe(explicitProfile);
      expect(run.results[0].profileCompliance).toEqual([{ claimedCanonical, status: 'unknown' }]);
      expect(run.results[1].file).toBe(`${file}#2`);
      expect(run.results[totalRecords - 1].file).toBe(`${file}#${totalRecords}`);
    });

    it.each([
      { name: 'empty file', content: '', expected: 'FHIR NDJSON input contains no resources' },
      {
        name: 'blank line in middle',
        content: '{"resourceType":"Patient","id":"p1"}\n\n{"resourceType":"Observation","id":"o1"}\n',
        expected: 'FHIR NDJSON line 2 is empty',
      },
      {
        name: 'double trailing newline',
        content: '{"resourceType":"Patient","id":"p1"}\n\n',
        expected: 'FHIR NDJSON line 2 is empty',
      },
      {
        name: 'malformed JSON on line 3',
        content: '{"resourceType":"Patient","id":"p1"}\n{"resourceType":"Patient","id":"p2"}\n{not-json}\n{"resourceType":"Patient","id":"p4"}\n',
        expected: 'FHIR NDJSON line 3 is not valid JSON',
      },
      {
        name: 'non-object JSON on line 2',
        content: '{"resourceType":"Patient","id":"p1"}\n[1,2,3]\n',
        expected: 'FHIR NDJSON line 2 must contain a JSON object',
      },
      {
        name: 'missing resourceType on line 2',
        content: '{"resourceType":"Patient","id":"p1"}\n{"id":"no-type"}\n',
        expected: 'FHIR NDJSON line 2 is missing resourceType',
      },
    ])('matches existing NDJSON parse error parity for $name', async ({ content, expected }) => {
      const root = await createTempDir();
      const file = await writeFixture(root, 'bad.ndjson', content);
      const validateRequest = vi.fn(async () => []);

      const run = await runValidation([file], baseOptions([root]), validateRequest);

      expect(run.summary).toEqual({ files: 1, errors: 1, warnings: 0, issues: 0 });
      expect(run.results).toEqual([{
        file,
        error: `Could not parse FHIR input: ${expected}`,
        issues: [],
      }]);
    });

    it('enforces maxLineBytes and maxRecords limits when streaming', async () => {
      const root = await createTempDir();
      const file = await writeFixture(
        root,
        'limits.ndjson',
        '{"resourceType":"Patient","id":"p1"}\n{"resourceType":"Patient","id":"p2"}\n',
      );

      const consume = async (limits: { maxLineBytes?: number; maxRecords?: number }) => {
        const items = [];
        for await (const rec of streamFhirNdjsonFile(file, limits)) {
          items.push(rec);
        }
        return items;
      };

      await expect(consume({ maxLineBytes: 8 })).rejects.toThrow('FHIR NDJSON line 1 exceeded byte limit');
      await expect(consume({ maxRecords: 1 })).rejects.toThrow('FHIR NDJSON input exceeded record limit');
    });
  });

  function normalizeRuntimeTelemetry(results: FileResult[]): FileResult[] {
    return results.map(result => ({
      ...result,
      issues: result.issues.map(issue => {
        const copy: Record<string, unknown> = { ...(issue as Record<string, unknown>) };
        delete copy.timestamp;
        delete copy.id;
        if (copy.details && typeof copy.details === 'object') {
          const details: Record<string, unknown> = { ...(copy.details as Record<string, unknown>) };
          delete details.terminologyCacheHit;
          if (details.causalEvidence && typeof details.causalEvidence === 'object') {
            const evidence: Record<string, unknown> = { ...(details.causalEvidence as Record<string, unknown>) };
            delete evidence.assertionId;
            details.causalEvidence = evidence;
          }
          copy.details = details;
        }
        return copy;
      }),
    }));
  }

  describe('multi-core --workers validation pool', () => {
    afterEach(async () => {
      await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
    });

    it('uses in-process execution when a custom validateRequest mock is injected', async () => {
      const root = await createTempDir();
      const a = await writeFixture(root, 'a.json', '{"resourceType":"Patient","id":"a"}');
      const b = await writeFixture(root, 'b.json', '{"resourceType":"Patient","id":"b"}');
      const validateRequest = vi.fn(async () => []);

      const run = await runValidation([a, b], baseOptions([root], { workers: 4 }), validateRequest);

      expect(validateRequest).toHaveBeenCalledTimes(2);
      expect(run.summary).toEqual({ files: 2, errors: 0, warnings: 0, issues: 0 });
    });

    it('produces exact results and summary parity between --workers 1 and --workers 2', async () => {
      const root = await createTempDir();
      const files = [
        await writeFixture(root, '01-valid-patient.json', JSON.stringify({
          resourceType: 'Patient',
          id: 'p1',
          active: true,
          gender: 'female',
        })),
        await writeFixture(root, '02-invalid-patient.json', JSON.stringify({
          resourceType: 'Patient',
          id: 'p2',
          gender: 'not-a-valid-gender',
          unknownField: 123,
        })),
        await writeFixture(root, '03-patient.xml', '<Patient xmlns="http://hl7.org/fhir"><id value="xml-1"/><active value="true"/></Patient>'),
        await writeFixture(root, '04-bulk.ndjson', [
          JSON.stringify({ resourceType: 'Patient', id: 'nd-1', active: true }),
          JSON.stringify({ resourceType: 'Patient', id: 'nd-2', gender: 'invalid-code' }),
        ].join('\n')),
        await writeFixture(root, '05-malformed.json', '{broken'),
        await writeFixture(root, '06-bad.ndjson', '{"resourceType":"Patient"}\n{"id":"missing-type"}\n'),
      ];

      const single = await runValidation(files, baseOptions([root], { offline: true, workers: 1 }));
      const multi = await runValidation(files, baseOptions([root], { offline: true, workers: 2 }));

      expect(multi.summary).toEqual(single.summary);
      expect(normalizeRuntimeTelemetry(multi.results)).toEqual(normalizeRuntimeTelemetry(single.results));
      expect(multi.results.map(item => item.file)).toEqual([
        files[0],
        files[1],
        files[2],
        `${files[3]}#1`,
        `${files[3]}#2`,
        files[4],
        files[5],
      ]);
      expect(multi.summary.errors).toBeGreaterThan(0);
    }, 60_000);

    it('runs compiled dist/cli.js cleanly with --workers 2 and matches --workers 1 output', async () => {
      expect(existsSync(compiledCliEntry)).toBe(true);
      const root = await createTempDir();
      await writeFixture(root, 'fixtures/01-patient.json', JSON.stringify({
        resourceType: 'Patient',
        id: 'dist-1',
        active: true,
      }));
      await writeFixture(root, 'fixtures/02-invalid.json', JSON.stringify({
        resourceType: 'Patient',
        id: 'dist-2',
        gender: 'invalid-gender',
      }));
      await writeFixture(root, 'fixtures/03-stream.ndjson', [
        JSON.stringify({ resourceType: 'Patient', id: 'dist-nd-1', active: true }),
        JSON.stringify({ resourceType: 'Patient', id: 'dist-nd-2', active: false }),
      ].join('\n'));

      const singleRun = await runCompiledCli(
        ['fixtures', '--offline', '--format=json', '--fail-on=error', '--workers=1'],
        root,
      );
      const workerRun = await runCompiledCli(
        ['fixtures', '--offline', '--format=json', '--fail-on=error', '--workers=2'],
        root,
      );

      expect(singleRun.stderr).toBe('');
      expect(workerRun.stderr).toBe('');
      expect(workerRun.code).toBe(singleRun.code);
      expect(workerRun.code).toBe(1);
      const singleReport = JSON.parse(singleRun.stdout) as { summary: unknown; results: FileResult[] };
      const workerReport = JSON.parse(workerRun.stdout) as { summary: unknown; results: FileResult[] };
      expect(workerReport.summary).toEqual(singleReport.summary);
      expect(normalizeRuntimeTelemetry(workerReport.results)).toEqual(normalizeRuntimeTelemetry(singleReport.results));
    }, 60_000);
  });
});
