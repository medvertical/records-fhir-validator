import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseArgs, usage } from '../cli-args';
import { streamFhirNdjsonFile } from '../cli-ndjson-stream';
import { runValidation } from '../cli-runner';
import type { CliOptions, FileResult } from '../cli-types';
import { numberSource } from '../input/number-source';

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
