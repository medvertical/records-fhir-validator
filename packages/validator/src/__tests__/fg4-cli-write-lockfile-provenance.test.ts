import { zipSync } from 'fflate';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as tar from 'tar';
import { afterEach, describe, expect, it } from 'vitest';
import { parseArgs, usage } from '../cli-args.js';
import {
  getCliValidatorVersion,
  loadLockfilePackagePins,
  resolveCliPackageDependencyClosure,
  writeCliLockfile,
  type CliPackageLockfile,
} from '../cli-config-loaders.js';
import { renderCliOutput } from '../cli-renderer.js';
import type { FileResult, ResolvedCliPackage } from '../cli-worker-pool.js';
import {
  MAX_PACKAGE_CLOSURE_SIZE,
  resolveTransitivePackageClosure,
} from '../package-resolver/index.js';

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
const compiledCliEntry = join(repoRoot, 'packages/validator/dist/cli.js');

function runCli(
  args: string[],
  options: { cwd?: string; env?: Record<string, string | undefined> } = {},
): Promise<CliRun> {
  return new Promise((resolveRun, reject) => {
    const cliCommandArgs = existsSync(compiledCliEntry)
      ? [compiledCliEntry, ...args]
      : [tsxBin, '--tsconfig', repoTsconfig, cliEntry, ...args];
    const child = spawn(process.execPath, cliCommandArgs, {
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
      resolveRun({ code, stdout, stderr });
    });
  });
}

async function writeInstalledPackage(
  cacheDir: string,
  id: string,
  version: string,
  dependencies?: Record<string, string>,
  extraResources: Record<string, unknown> = {},
): Promise<{ manifestSha256: string; pkgDir: string }> {
  const pkgRoot = join(cacheDir, `${id}#${version}`);
  const pkgDir = join(pkgRoot, 'package');
  await mkdir(pkgDir, { recursive: true });
  const manifestJson = JSON.stringify({
    name: id,
    version,
    fhirVersions: ['4.0.1'],
    ...(dependencies ? { dependencies } : {}),
  }, null, 2);
  await writeFile(join(pkgDir, 'package.json'), manifestJson, 'utf8');
  for (const [filename, resource] of Object.entries(extraResources)) {
    await writeFile(join(pkgDir, filename), JSON.stringify(resource), 'utf8');
  }
  const manifestSha256 = createHash('sha256').update(Buffer.from(manifestJson, 'utf8')).digest('hex');
  return { manifestSha256, pkgDir };
}

async function createPackageTarball(
  workDir: string,
  id: string,
  version: string,
  dependencies?: Record<string, string>,
  extraResources: Record<string, unknown> = {},
): Promise<{ bytes: Uint8Array; sha256: string; manifestSha256: string }> {
  const staging = join(workDir, `tgz-${id}-${version}`);
  const pkgDir = join(staging, 'package');
  await mkdir(pkgDir, { recursive: true });
  const manifestJson = JSON.stringify({
    name: id,
    version,
    fhirVersions: ['4.0.1'],
    ...(dependencies ? { dependencies } : {}),
  });
  await writeFile(join(pkgDir, 'package.json'), manifestJson, 'utf8');
  for (const [filename, resource] of Object.entries(extraResources)) {
    await writeFile(join(pkgDir, filename), JSON.stringify(resource), 'utf8');
  }
  const outTgz = join(workDir, `${id}-${version}.tgz`);
  await tar.create({ gzip: true, file: outTgz, cwd: staging }, ['package']);
  const bytes = new Uint8Array(await readFile(outTgz));
  return {
    bytes,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    manifestSha256: createHash('sha256').update(Buffer.from(manifestJson, 'utf8')).digest('hex'),
  };
}

const MINIMAL_PATIENT_SD = {
  resourceType: 'StructureDefinition',
  id: 'Patient',
  url: 'http://hl7.org/fhir/StructureDefinition/Patient',
  version: '4.0.1',
  name: 'Patient',
  status: 'active',
  fhirVersion: '4.0.1',
  kind: 'resource',
  abstract: false,
  type: 'Patient',
  baseDefinition: 'http://hl7.org/fhir/StructureDefinition/DomainResource',
  derivation: 'specialization',
  snapshot: {
    element: [
      { id: 'Patient', path: 'Patient', min: 0, max: '*' },
      { id: 'Patient.id', path: 'Patient.id', min: 0, max: '1', type: [{ code: 'id' }] },
      { id: 'Patient.active', path: 'Patient.active', min: 0, max: '1', type: [{ code: 'boolean' }] },
    ],
  },
};

describe('FG-4: CLI --write-lockfile <file> & resolvedPackages JSON provenance', () => {
  const tempDirs: string[] = [];

  async function createTempDir(prefix = 'records-fg4-'): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
  });

  it('parses --write-lockfile in space and equals forms, documents it in usage(), and rejects invalid values', () => {
    expect(parseArgs(['patient.json', '--ig', 'example.ig#1.0.0', '--write-lockfile', 'ci/.records-lock.json'])).toMatchObject({
      paths: ['patient.json'],
      igs: { 'example.ig': '1.0.0' },
      writeLockfile: 'ci/.records-lock.json',
    });
    expect(parseArgs(['patient.json', '--write-lockfile=.records-lock.json'])).toMatchObject({
      paths: ['patient.json'],
      writeLockfile: '.records-lock.json',
    });
    expect(usage()).toContain('--write-lockfile <file>');

    expect(() => parseArgs(['patient.json', '--write-lockfile'])).toThrow('--write-lockfile requires a file path');
    expect(() => parseArgs(['patient.json', '--write-lockfile', '--offline'])).toThrow('--write-lockfile requires a file path');
    expect(() => parseArgs(['patient.json', '--write-lockfile', 'bad\0lock.json'])).toThrow('NUL');
  });

  it('exits 2 when --write-lockfile is used without any pinned --ig, --lockfile, or --pack', async () => {
    const root = await createTempDir();
    const patientFile = join(root, 'patient.json');
    await writeFile(patientFile, JSON.stringify({ resourceType: 'Patient', id: 'p1' }), 'utf8');

    const run = await runCli([patientFile, '--offline', '--write-lockfile', join(root, '.records-lock.json')]);
    expect(run.code).toBe(2);
    expect(run.stderr).toContain('--write-lockfile requires at least one pinned package');
  }, 30_000);

  it('writes a deterministic transitive .records-lock.json across diamond/cyclic dependencies and round-trips via --lockfile', async () => {
    const root = await createTempDir();
    const cacheDir = join(root, 'pkg-cache');
    const fixturesDir = join(root, 'fixtures');
    await mkdir(fixturesDir, { recursive: true });
    await writeFile(
      join(fixturesDir, 'patient.json'),
      JSON.stringify({ resourceType: 'Patient', id: 'p-lock-1', active: true }),
      'utf8',
    );

    const core = await writeInstalledPackage(
      cacheDir,
      'hl7.fhir.r4.core',
      '4.0.1',
      undefined,
      { 'StructureDefinition-Patient.json': MINIMAL_PATIENT_SD },
    );
    const midA = await writeInstalledPackage(cacheDir, 'org.example.mid.a', '1.0.0', {
      'hl7.fhir.r4.core': '4.0.1',
      'org.example.mid.b': '1.2.0',
      'org.example.floating': 'current',
    });
    const midB = await writeInstalledPackage(cacheDir, 'org.example.mid.b', '1.2.0', {
      'hl7.fhir.r4.core': '4.0.1',
      'org.example.mid.a': '1.0.0',
    });
    const top = await writeInstalledPackage(cacheDir, 'org.example.top.ig', '2.1.0', {
      'org.example.mid.b': '1.2.0',
      'org.example.mid.a': '1.0.0',
    });

    // Place lockfile inside the input folder itself to prove neither --write-lockfile
    // nor subsequent --lockfile folder walks mistake .records-lock.json for a FHIR resource.
    const lockfilePath = join(fixturesDir, 'nested', '.records-lock.json');
    const secretToken = 'SECRET-CI-BEARER-778899';

    const writeRun = await runCli(
      [
        fixturesDir,
        '--package-cache', cacheDir,
        '--ig', 'org.example.top.ig#2.1.0',
        '--write-lockfile', lockfilePath,
        '--offline',
        '--format=json',
      ],
      {
        cwd: root,
        env: { FHIR_TX_BEARER_TOKEN: secretToken },
      },
    );

    expect(writeRun.code).toBe(0);
    expect(writeRun.stderr).toBe('');

    const lockRawFirst = await readFile(lockfilePath, 'utf8');
    expect(lockRawFirst).not.toContain(secretToken);
    expect(lockRawFirst).not.toContain(cacheDir);
    expect(lockRawFirst).not.toContain(root);

    const parsedLock = JSON.parse(lockRawFirst) as CliPackageLockfile;
    const expectedVersion = getCliValidatorVersion();
    expect(parsedLock.schema).toBe('records.validator.cli-package-lock.v1');
    expect(parsedLock.lockVersion).toBe(1);
    expect(parsedLock.validatorVersion).toBe(expectedVersion);
    expect(parsedLock.fhirVersion).toBe('R4');
    expect(parsedLock.rootPackages).toEqual(['org.example.top.ig#2.1.0']);
    expect(parsedLock.packages).toEqual([
      {
        id: 'hl7.fhir.r4.core',
        version: '4.0.1',
        pin: 'hl7.fhir.r4.core#4.0.1',
        direct: false,
        dependencies: {},
        manifestSha256: core.manifestSha256,
      },
      {
        id: 'org.example.mid.a',
        version: '1.0.0',
        pin: 'org.example.mid.a#1.0.0',
        direct: false,
        dependencies: {
          'hl7.fhir.r4.core': '4.0.1',
          'org.example.mid.b': '1.2.0',
        },
        manifestSha256: midA.manifestSha256,
      },
      {
        id: 'org.example.mid.b',
        version: '1.2.0',
        pin: 'org.example.mid.b#1.2.0',
        direct: false,
        dependencies: {
          'hl7.fhir.r4.core': '4.0.1',
          'org.example.mid.a': '1.0.0',
        },
        manifestSha256: midB.manifestSha256,
      },
      {
        id: 'org.example.top.ig',
        version: '2.1.0',
        pin: 'org.example.top.ig#2.1.0',
        direct: true,
        dependencies: {
          'org.example.mid.a': '1.0.0',
          'org.example.mid.b': '1.2.0',
        },
        manifestSha256: top.manifestSha256,
      },
    ]);

    const expectedResolvedPackages: ResolvedCliPackage[] = [
      { id: 'hl7.fhir.r4.core', version: '4.0.1', pin: 'hl7.fhir.r4.core#4.0.1', manifestSha256: core.manifestSha256 },
      { id: 'org.example.mid.a', version: '1.0.0', pin: 'org.example.mid.a#1.0.0', manifestSha256: midA.manifestSha256 },
      { id: 'org.example.mid.b', version: '1.2.0', pin: 'org.example.mid.b#1.2.0', manifestSha256: midB.manifestSha256 },
      { id: 'org.example.top.ig', version: '2.1.0', pin: 'org.example.top.ig#2.1.0', manifestSha256: top.manifestSha256 },
    ];

    const writeReport = JSON.parse(writeRun.stdout) as {
      summary: { files: number; errors: number; warnings: number; issues: number };
      results: FileResult[];
      validatorVersion: string;
      resolvedPackages: ResolvedCliPackage[];
    };
    expect(writeReport.summary).toMatchObject({ files: 1, errors: 0, warnings: 0 });
    expect(writeReport.results).toHaveLength(1);
    expect(writeReport.validatorVersion).toBe(expectedVersion);
    expect(writeReport.resolvedPackages).toEqual(expectedResolvedPackages);

    // Re-running --write-lockfile must produce byte-for-byte identical output (git-diff clean).
    const secondWriteRun = await runCli([
      fixturesDir,
      '--package-cache', cacheDir,
      '--ig', 'org.example.top.ig#2.1.0',
      '--write-lockfile', lockfilePath,
      '--offline',
      '--format=json',
    ], { cwd: root });
    expect(secondWriteRun.code).toBe(0);
    expect(await readFile(lockfilePath, 'utf8')).toBe(lockRawFirst);

    // Round-trip via --lockfile without --ig must load all pins and emit identical resolvedPackages.
    expect(loadLockfilePackagePins(lockfilePath)).toEqual({
      'hl7.fhir.r4.core': '4.0.1',
      'org.example.mid.a': '1.0.0',
      'org.example.mid.b': '1.2.0',
      'org.example.top.ig': '2.1.0',
    });

    const replayRun = await runCli([
      fixturesDir,
      '--package-cache', cacheDir,
      '--lockfile', lockfilePath,
      '--offline',
      '--format=json',
    ], { cwd: root });
    expect(replayRun.code).toBe(0);
    const replayReport = JSON.parse(replayRun.stdout) as {
      summary: { files: number; errors: number };
      validatorVersion: string;
      resolvedPackages: ResolvedCliPackage[];
    };
    expect(replayReport.summary.files).toBe(1);
    expect(replayReport.summary.errors).toBe(0);
    expect(replayReport.validatorVersion).toBe(expectedVersion);
    expect(replayReport.resolvedPackages).toEqual(expectedResolvedPackages);
  }, 60_000);

  it('includes tarballSha256 and manifestSha256 when writing a lockfile from an embedded-tgz --pack archive', async () => {
    const root = await createTempDir();
    const tgz = await createPackageTarball(
      root,
      'org.example.packed',
      '1.4.0',
      undefined,
      { 'StructureDefinition-Patient.json': MINIMAL_PATIENT_SD },
    );
    const packManifest = {
      schemaVersion: '1.0',
      id: 'fg4-pack',
      version: '1.0.0',
      fhirVersion: 'R4',
      sourceFormat: 'records-pack',
      sourceSha256: 'a'.repeat(64),
      packageRefs: [{
        id: 'org.example.packed',
        version: '1.4.0',
        sha256: tgz.sha256,
        source: 'embedded-tgz',
        filename: 'org.example.packed-1.4.0.tgz',
      }],
      dependencyLists: [{
        id: 'default',
        packages: ['org.example.packed#1.4.0'],
      }],
      policy: {
        unknownProfilePolicy: 'allow-base-fallback',
        unknownExtensionPolicy: 'allow',
        messageTransforms: [],
      },
    };
    const zipBytes = zipSync({
      'pack.json': Buffer.from(JSON.stringify(packManifest), 'utf8'),
      'package/org.example.packed-1.4.0.tgz': tgz.bytes,
    });
    const packZipPath = join(root, 'pack.zip');
    await writeFile(packZipPath, zipBytes);

    const cacheDir = join(root, 'cas-cache');
    await writeInstalledPackage(
      cacheDir,
      'hl7.fhir.r4.core',
      '4.0.1',
      undefined,
      { 'StructureDefinition-Patient.json': MINIMAL_PATIENT_SD },
    );
    const patientPath = join(root, 'patient.json');
    await writeFile(patientPath, JSON.stringify({ resourceType: 'Patient', id: 'p-pack' }), 'utf8');
    const lockPath = join(root, 'pack.records-lock.json');

    const run = await runCli([
      patientPath,
      '--package-cache', cacheDir,
      '--pack', packZipPath,
      '--write-lockfile', lockPath,
      '--offline',
      '--fail-on=none',
      '--format=json',
    ], { cwd: root });

    expect(run.code).toBe(0);
    const lock = JSON.parse(await readFile(lockPath, 'utf8')) as CliPackageLockfile;
    expect(lock.packages).toEqual([
      {
        id: 'org.example.packed',
        version: '1.4.0',
        pin: 'org.example.packed#1.4.0',
        direct: true,
        dependencies: {},
        manifestSha256: tgz.manifestSha256,
        tarballSha256: tgz.sha256,
      },
    ]);
    const report = JSON.parse(run.stdout) as { validatorVersion: string; resolvedPackages: ResolvedCliPackage[] };
    expect(report.validatorVersion).toBe(getCliValidatorVersion());
    expect(report.resolvedPackages).toEqual([
      {
        id: 'org.example.packed',
        version: '1.4.0',
        pin: 'org.example.packed#1.4.0',
        manifestSha256: tgz.manifestSha256,
      },
    ]);
  }, 30_000);

  it('emits empty resolvedPackages array on full JSON CLI runs without IGs while preserving direct renderCliOutput compatibility', async () => {
    const root = await createTempDir();
    const cacheDir = join(root, 'cache');
    await writeInstalledPackage(
      cacheDir,
      'hl7.fhir.r4.core',
      '4.0.1',
      undefined,
      { 'StructureDefinition-Patient.json': MINIMAL_PATIENT_SD },
    );
    const patientPath = join(root, 'patient.json');
    await writeFile(patientPath, JSON.stringify({ resourceType: 'Patient', id: 'p-plain' }), 'utf8');

    const run = await runCli([patientPath, '--package-cache', cacheDir, '--offline', '--format=json'], { cwd: root });
    expect(run.code).toBe(0);
    const report = JSON.parse(run.stdout) as Record<string, unknown>;
    expect(report.validatorVersion).toBe(getCliValidatorVersion());
    expect(report.resolvedPackages).toEqual([]);
    expect(report.summary).toMatchObject({ files: 1, errors: 0, warnings: 0 });

    // Direct renderCliOutput without provenance options keeps legacy shape untouched.
    const legacy = JSON.parse(renderCliOutput(
      { files: 1, errors: 0, warnings: 0, issues: 0 },
      [{ file: 'patient.json', issues: [] }],
      { format: 'json', summaryOnly: false },
    )) as Record<string, unknown>;
    expect(Object.keys(legacy)).toEqual(['summary', 'results']);
  }, 30_000);

  it('caps transitive dependency closure size at 128 packages (MAX_PACKAGE_CLOSURE_SIZE)', async () => {
    const root = await createTempDir();
    const cacheDir = join(root, 'chain-cache');
    const totalChain = 140;
    for (let i = 0; i < totalChain; i++) {
      const id = `org.example.chain.p${String(i).padStart(3, '0')}`;
      const nextId = `org.example.chain.p${String(i + 1).padStart(3, '0')}`;
      await writeInstalledPackage(
        cacheDir,
        id,
        '1.0.0',
        i + 1 < totalChain ? { [nextId]: '1.0.0' } : undefined,
      );
    }

    const closure = resolveCliPackageDependencyClosure(
      { 'org.example.chain.p000': '1.0.0' },
      { searchDirs: [cacheDir] },
    );
    expect(MAX_PACKAGE_CLOSURE_SIZE).toBe(128);
    expect(closure.packages).toHaveLength(128);
    expect(closure.resolvedPackages).toHaveLength(128);
    expect(closure.truncated).toBe(true);

    const lockPath = join(root, 'capped.records-lock.json');
    const written = writeCliLockfile(lockPath, {
      rootPins: { 'org.example.chain.p000': '1.0.0' },
      fhirVersion: 'R4',
      validatorVersion: '0.17.0',
      closure,
    });
    expect(written.packages).toHaveLength(128);
    expect(written.truncated).toBe(true);
  });

  it('guards lockfile output paths against symlinks, directories, .git paths, and unsafe package pins', async () => {
    const root = await createTempDir();
    const cacheDir = join(root, 'cache');
    await writeInstalledPackage(cacheDir, 'org.example.safe', '1.0.0');
    const closure = resolveTransitivePackageClosure(
      { 'org.example.safe': '1.0.0' },
      { searchPaths: [cacheDir] },
    );

    // 1. Refuse overwriting a symlink target (protects innocent target file).
    const victimFile = join(root, 'innocent.txt');
    await writeFile(victimFile, 'DO-NOT-CLOBBER', 'utf8');
    const symlinkLock = join(root, 'evil-link.records-lock.json');
    await symlink(victimFile, symlinkLock);

    expect(() => writeCliLockfile(symlinkLock, {
      rootPins: { 'org.example.safe': '1.0.0' },
      fhirVersion: 'R4',
      validatorVersion: '0.17.0',
      closure,
    })).toThrow('Refusing to overwrite symbolic link');
    expect(await readFile(victimFile, 'utf8')).toBe('DO-NOT-CLOBBER');

    // 2. Refuse overwriting an existing directory.
    const existingDir = join(root, 'some-dir');
    await mkdir(existingDir, { recursive: true });
    expect(() => writeCliLockfile(existingDir, {
      rootPins: { 'org.example.safe': '1.0.0' },
      fhirVersion: 'R4',
      validatorVersion: '0.17.0',
      closure,
    })).toThrow('is a directory');

    // 3. Refuse writing inside a .git directory.
    expect(() => writeCliLockfile(join(root, '.git', 'hooks', 'lock.json'), {
      rootPins: { 'org.example.safe': '1.0.0' },
      fhirVersion: 'R4',
      validatorVersion: '0.17.0',
      closure,
    })).toThrow('.git');

    // 4. Reject unsafe / prototype-pollution package IDs in closure & lockfile loading.
    expect(() => resolveTransitivePackageClosure({ '../traversal': '1.0.0' }, { searchPaths: [cacheDir] }))
      .toThrow('Unsafe package pin');
    expect(() => resolveTransitivePackageClosure({ ['__proto__']: '1.0.0' }, { searchPaths: [cacheDir] }))
      .toThrow('Unsafe package pin');

    const pollutedLock = join(root, 'polluted.records-lock.json');
    await writeFile(pollutedLock, '{"packages":[{"id":"__proto__","version":"1.0.0"}]}', 'utf8');
    expect(() => loadLockfilePackagePins(pollutedLock)).toThrow('Unsafe package pin');
  });
});
