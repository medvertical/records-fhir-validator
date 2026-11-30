import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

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
});
