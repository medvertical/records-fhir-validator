import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, platform, release, tmpdir, totalmem } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEFAULT_RESOURCES = 25;
const DEFAULT_ROUNDS = 3;
const DEFAULT_HAPI_HEAP = '2g';

export function parseBenchmarkArgs(argv) {
  const args = {
    hapiJar: null, hapiHeap: DEFAULT_HAPI_HEAP, resources: DEFAULT_RESOURCES, rounds: DEFAULT_ROUNDS,
    output: null, summaryFile: null, requireHapi: false, packageCachePath: process.env.FHIR_PACKAGE_CACHE_PATH || null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${token}`);
      i += 1;
      return argv[i];
    };
    if (token === '--hapi-jar') args.hapiJar = resolve(next());
    else if (token === '--hapi-heap') args.hapiHeap = next();
    else if (token === '--resources') args.resources = Number.parseInt(next(), 10);
    else if (token === '--rounds') args.rounds = Number.parseInt(next(), 10);
    else if (token === '--output') args.output = resolve(next());
    else if (token === '--summary-file') args.summaryFile = resolve(next());
    else if (token === '--package-cache') args.packageCachePath = resolve(next());
    else if (token === '--require-hapi') args.requireHapi = true;
    else throw new Error(`Unknown option: ${token}`);
  }
  if (!Number.isInteger(args.resources) || args.resources < 1 || args.resources > 200) throw new Error('--resources must be an integer between 1 and 200');
  if (!Number.isInteger(args.rounds) || args.rounds < 1 || args.rounds > 10) throw new Error('--rounds must be an integer between 1 and 10');
  if (!/^\d+[mMgG]$/.test(args.hapiHeap)) throw new Error('--hapi-heap must match <number>[m|g], e.g. 2g');
  return args;
}

export function generateStandardR4Fixtures(count) {
  const templates = [
    (i) => ({
      resourceType: 'Patient', id: `bench-patient-${i}`, active: true,
      name: [{ use: 'official', family: `Sample${i}`, given: ['Alex'] }],
      gender: i % 2 === 0 ? 'female' : 'male', birthDate: '1985-04-12',
    }),
    (i) => ({
      resourceType: 'Observation', id: `bench-obs-${i}`, status: 'final',
      code: { coding: [{ system: 'http://loinc.org', code: '8867-4', display: 'Heart rate' }] },
      subject: { reference: `Patient/bench-patient-${i}` }, effectiveDateTime: '2026-01-15T09:30:00Z',
      valueQuantity: { value: 68 + (i % 25), unit: 'beats/minute', system: 'http://unitsofmeasure.org', code: '/min' },
    }),
    (i) => ({
      resourceType: 'Condition', id: `bench-cond-${i}`,
      clinicalStatus: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/condition-clinical', code: 'active' }] },
      verificationStatus: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/condition-ver-status', code: 'confirmed' }] },
      code: { text: 'Essential hypertension' }, subject: { reference: `Patient/bench-patient-${i}` },
    }),
    (i) => ({
      resourceType: 'Encounter', id: `bench-enc-${i}`, status: 'finished',
      class: { system: 'http://terminology.hl7.org/CodeSystem/v3-ActCode', code: 'AMB', display: 'ambulatory' },
      subject: { reference: `Patient/bench-patient-${i}` },
      period: { start: '2026-01-15T09:00:00Z', end: '2026-01-15T09:45:00Z' },
    }),
    (i) => ({
      resourceType: 'MedicationRequest', id: `bench-medreq-${i}`, status: 'active', intent: 'order',
      medicationCodeableConcept: { text: 'Ibuprofen 400 mg oral tablet' },
      subject: { reference: `Patient/bench-patient-${i}` }, authoredOn: '2026-01-15',
    }),
  ];
  return Array.from({ length: count }, (_, i) => {
    const resource = templates[i % templates.length](i + 1);
    return { fileName: `${String(i + 1).padStart(3, '0')}-${resource.resourceType.toLowerCase()}.json`, resource };
  });
}

export function parsePeakRssMb(timeOutput, osPlatform = platform()) {
  if (!timeOutput) return null;
  if (osPlatform === 'linux') {
    const kbMatch = /MAXRSS_KB=(\d+)/.exec(timeOutput)
      ?? /Maximum resident set size \(kbytes\):\s*(\d+)/i.exec(timeOutput);
    if (kbMatch) return round(Number(kbMatch[1]) / 1024);
  }
  if (osPlatform === 'darwin') {
    const bytesMatch = /(\d+)\s+maximum resident set size/i.exec(timeOutput);
    if (bytesMatch) return round(Number(bytesMatch[1]) / (1024 * 1024));
  }
  return null;
}

export function percentile(sortedValues, p) {
  if (sortedValues.length === 0) return 0;
  const index = Math.min(sortedValues.length - 1, Math.ceil((p / 100) * sortedValues.length) - 1);
  return sortedValues[Math.max(0, index)];
}

function round(value) {
  return Math.round(value * 100) / 100;
}

function runTimedProcess(command, args, { cwd, env, timeoutMs = 300_000 } = {}) {
  const hasTimeBinary = existsSync('/usr/bin/time');
  const currentPlatform = platform();
  const timeFile = hasTimeBinary && currentPlatform === 'linux'
    ? join(tmpdir(), `records-bench-time-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`)
    : null;

  let actualCommand = command;
  let actualArgs = args;
  if (hasTimeBinary && currentPlatform === 'linux') {
    actualCommand = '/usr/bin/time';
    actualArgs = ['-f', 'MAXRSS_KB=%M', '-o', timeFile, command, ...args];
  } else if (hasTimeBinary && currentPlatform === 'darwin') {
    actualCommand = '/usr/bin/time';
    actualArgs = ['-l', command, ...args];
  }

  const startedAt = performance.now();
  const result = spawnSync(actualCommand, actualArgs, {
    cwd, env: { ...process.env, ...env }, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024,
  });
  const wallMs = round(performance.now() - startedAt);
  let timeOutput = result.stderr || '';
  if (timeFile) {
    try { if (existsSync(timeFile)) timeOutput = readFileSync(timeFile, 'utf8'); } finally { rmSync(timeFile, { force: true }); }
  }
  return {
    status: result.status, signal: result.signal, error: result.error ? result.error.message : null,
    stdout: result.stdout || '', stderr: result.stderr || '', wallMs, peakRssMb: parsePeakRssMb(timeOutput, currentPlatform),
  };
}

function readPinnedHapiVersion(repoRoot) {
  if (process.env.HAPI_VALIDATOR_PINNED_VERSION) return process.env.HAPI_VALIDATOR_PINNED_VERSION;
  const versionFile = join(repoRoot, 'scripts/hapi-validator-version.sh');
  if (!existsSync(versionFile)) return 'unknown';
  const match = /^HAPI_VALIDATOR_PINNED_VERSION=['"]?([^'"\s]+)['"]?/m.exec(readFileSync(versionFile, 'utf8'));
  return match ? match[1] : 'unknown';
}

function readJavaVersion() {
  const probe = spawnSync('java', ['-version'], { encoding: 'utf8', timeout: 15_000 });
  if (probe.error || probe.status !== 0) return null;
  const firstLine = `${probe.stderr || ''}\n${probe.stdout || ''}`.split(/\r?\n/).find(Boolean);
  return firstLine ? firstLine.trim() : 'unknown';
}

function runRecordsSdkBenchmark(repoRoot, fixtureDir, rounds, packageCachePath) {
  const sdkUrl = pathToFileURL(join(repoRoot, 'packages/validator/dist/index.js')).href;
  const driver = `
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

const t0 = performance.now();
const { recordsValidator } = await import(${JSON.stringify(sdkUrl)});
await recordsValidator.configureTerminologyResolution({ strategy: 'local-only' });

const fixtureDir = ${JSON.stringify(fixtureDir)};
const files = readdirSync(fixtureDir).filter(f => f.endsWith('.json')).sort();
const resources = files.map(f => JSON.parse(readFileSync(join(fixtureDir, f), 'utf8')));

await recordsValidator.validateRequest({ resource: resources[0], fhirVersion: 'R4' });
const coldStartMs = performance.now() - t0;

const perResourceMs = [];
const roundTotalsMs = [];
for (let r = 0; r < ${rounds}; r += 1) {
  const roundStart = performance.now();
  for (const resource of resources) {
    const start = performance.now();
    await recordsValidator.validateRequest({ resource, fhirVersion: 'R4' });
    perResourceMs.push(performance.now() - start);
  }
  roundTotalsMs.push(performance.now() - roundStart);
}

const rssMb = process.memoryUsage().rss / (1024 * 1024);
console.log(JSON.stringify({ coldStartMs, perResourceMs, roundTotalsMs, rssMb }));
`;

  const env = {
    FHIR_AUTO_DOWNLOAD_PACKAGES: 'false',
    ...(packageCachePath ? { FHIR_PACKAGE_CACHE_PATH: packageCachePath } : {}),
  };
  const run = runTimedProcess(process.execPath, ['--input-type=module', '-e', driver], { cwd: repoRoot, env });
  if (run.status !== 0) {
    throw new Error(`Records SDK benchmark failed (exit ${run.status}): ${run.stderr || run.error}`);
  }
  const parsed = JSON.parse(run.stdout.trim().split(/\r?\n/).at(-1));
  const sorted = [...parsed.perResourceMs].sort((a, b) => a - b);
  const meanMs = sorted.reduce((acc, v) => acc + v, 0) / sorted.length;
  const meanRoundMs = parsed.roundTotalsMs.reduce((acc, v) => acc + v, 0) / parsed.roundTotalsMs.length;
  return {
    coldStartMs: round(parsed.coldStartMs),
    rounds,
    meanRoundMs: round(meanRoundMs),
    meanMsPerResource: round(meanMs),
    p95MsPerResource: round(percentile(sorted, 95)),
    peakRssMb: run.peakRssMb ?? round(parsed.rssMb),
  };
}

export function renderBenchmarkSummary(report) {
  const fmt = (value, suffix = '') => (value === null || value === undefined ? 'n/a' : `${value}${suffix}`);
  const lines = [
    '## Reference Runtime Benchmark (Generic FHIR R4, Offline)',
    '',
    `Measured on \`${report.environment.platform}\` (${report.environment.cpuCount} CPUs, ${report.environment.totalMemoryGb} GB RAM, Node \`${report.environment.nodeVersion}\`).`,
    `Corpus: **${report.corpus.resourceCount}** synthetic standard FHIR R4 JSON resources (${report.corpus.resourceTypes.join(', ')}).`,
    'Terminology: offline / no remote terminology server (`local-only` for Records, `-tx n/a` for HL7/HAPI CLI).',
    '',
    '| Mode | Wall Time | Per Resource | Peak RSS | Notes |',
    '|---|---:|---:|---:|---|',
    `| Records CLI (single file) | ${fmt(report.records.cliSingle.wallMs, ' ms')} | ${fmt(report.records.cliSingle.wallMs, ' ms')} | ${fmt(report.records.cliSingle.peakRssMb, ' MB')} | Cold Node CLI invocation (1 resource) |`,
    `| Records CLI (batch, ${report.corpus.resourceCount} files) | ${fmt(report.records.cliBatch.wallMs, ' ms')} | ${fmt(report.records.cliBatch.msPerResource, ' ms')} | ${fmt(report.records.cliBatch.peakRssMb, ' MB')} | Single CLI invocation over folder |`,
    `| Records SDK (warm, ${report.records.sdk.rounds} rounds) | ${fmt(report.records.sdk.meanRoundMs, ' ms/round')} | ${fmt(report.records.sdk.meanMsPerResource, ' ms')} (p95: ${fmt(report.records.sdk.p95MsPerResource, ' ms')}) | ${fmt(report.records.sdk.peakRssMb, ' MB')} | Cold start: ${fmt(report.records.sdk.coldStartMs, ' ms')} |`,
  ];

  if (report.hapi.available) {
    lines.push(
      `| HL7/HAPI CLI (single file) | ${fmt(report.hapi.cliSingle.wallMs, ' ms')} | ${fmt(report.hapi.cliSingle.wallMs, ' ms')} | ${fmt(report.hapi.cliSingle.peakRssMb, ' MB')} | \`validator_cli.jar\` v${report.hapi.version} (\`-Xmx${report.hapi.heap}\`) |`,
      `| HL7/HAPI CLI (batch, ${report.corpus.resourceCount} files) | ${fmt(report.hapi.cliBatch.wallMs, ' ms')} | ${fmt(report.hapi.cliBatch.msPerResource, ' ms')} | ${fmt(report.hapi.cliBatch.peakRssMb, ' MB')} | Single JVM invocation over folder |`,
    );
  } else {
    lines.push(`| HL7/HAPI CLI | n/a | n/a | n/a | Skipped (${report.hapi.reason}) |`);
  }

  lines.push(
    '',
    '### Scope & Interpretation',
    '',
    '- This benchmark measures **local compute time and process memory**, not diagnostic equivalence or spec coverage.',
    '- HL7/HAPI `validator_cli.jar` remains the upstream reference validator; CLI measurements include JVM startup and package loading, which a long-running HAPI server amortizes at the cost of persistent JVM memory.',
    '- No external terminology server calls occur during timed runs (`-tx n/a` / `local-only`).',
  );
  return `${lines.join('\n')}\n`;
}

function runHapiCliBenchmark({ args, repoRoot, workDir, firstFile, fixtureDir, fixtureCount }) {
  const javaVersion = readJavaVersion();
  const hapiAvailable = Boolean(args.hapiJar && existsSync(args.hapiJar) && javaVersion);
  if (!hapiAvailable && args.requireHapi) {
    throw new Error(`HAPI benchmark required (--require-hapi) but unavailable (jar=${args.hapiJar}, java=${javaVersion ?? 'missing'})`);
  }
  if (!hapiAvailable) {
    return {
      available: false,
      reason: !args.hapiJar ? 'no --hapi-jar provided' : !existsSync(args.hapiJar) ? 'jar not found' : 'java runtime not found',
    };
  }

  const jarSha256 = createHash('sha256').update(readFileSync(args.hapiJar)).digest('hex');
  const hapiArgs = (input, outName) => [
    `-Xmx${args.hapiHeap}`, '-jar', args.hapiJar, input, '-version', '4.0.1', '-tx', 'n/a', '-output', join(workDir, outName),
  ];
  const hapiSingle = runTimedProcess('java', hapiArgs(firstFile, 'hapi-single.json'), { cwd: repoRoot, timeoutMs: 300_000 });
  if (hapiSingle.error || hapiSingle.status === null) throw new Error(`HAPI single-file CLI failed: ${hapiSingle.error || hapiSingle.stderr}`);
  const hapiBatch = runTimedProcess('java', hapiArgs(fixtureDir, 'hapi-batch.json'), { cwd: repoRoot, timeoutMs: 300_000 });
  if (hapiBatch.error || hapiBatch.status === null) throw new Error(`HAPI batch CLI failed: ${hapiBatch.error || hapiBatch.stderr}`);

  return {
    available: true, version: readPinnedHapiVersion(repoRoot), jarSha256, javaVersion, heap: args.hapiHeap,
    cliSingle: { wallMs: hapiSingle.wallMs, peakRssMb: hapiSingle.peakRssMb, exitCode: hapiSingle.status },
    cliBatch: { wallMs: hapiBatch.wallMs, msPerResource: round(hapiBatch.wallMs / fixtureCount), peakRssMb: hapiBatch.peakRssMb, exitCode: hapiBatch.status },
  };
}

async function main() {
  const args = parseBenchmarkArgs(process.argv.slice(2));
  const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
  const cliPath = join(repoRoot, 'packages/validator/dist/cli.js');
  if (!existsSync(cliPath)) {
    throw new Error('Built validator CLI not found at packages/validator/dist/cli.js. Run `npm run build` first.');
  }

  const validatorPkg = JSON.parse(readFileSync(join(repoRoot, 'packages/validator/package.json'), 'utf8'));
  const workDir = mkdtempSync(join(tmpdir(), 'records-hapi-bench-'));
  const fixtureDir = join(workDir, 'fixtures');
  mkdirSync(fixtureDir, { recursive: true });

  try {
    const fixtures = generateStandardR4Fixtures(args.resources);
    for (const fixture of fixtures) writeFileSync(join(fixtureDir, fixture.fileName), JSON.stringify(fixture.resource, null, 2), 'utf8');
    const firstFile = join(fixtureDir, fixtures[0].fileName);
    const recordsEnv = {
      FHIR_AUTO_DOWNLOAD_PACKAGES: 'false',
      ...(args.packageCachePath ? { FHIR_PACKAGE_CACHE_PATH: args.packageCachePath } : {}),
    };
    const runRecordsCli = (target, label) => {
      const run = runTimedProcess(
        process.execPath,
        [cliPath, target, '--fhir-version', 'R4', '--fail-on=none', '--summary-only', '--format=json'],
        { cwd: repoRoot, env: recordsEnv },
      );
      if (run.status !== 0) throw new Error(`Records ${label} CLI failed (exit ${run.status}): ${run.stderr}`);
      return run;
    };
    const recordsSingle = runRecordsCli(firstFile, 'single-file');
    const recordsBatch = runRecordsCli(fixtureDir, 'batch');
    const recordsSdk = runRecordsSdkBenchmark(repoRoot, fixtureDir, args.rounds, args.packageCachePath);
    const hapiSection = runHapiCliBenchmark({ args, repoRoot, workDir, firstFile, fixtureDir, fixtureCount: fixtures.length });

    const report = {
      schema: 'records.validator.reference-benchmark.v1',
      generatedAt: new Date().toISOString(),
      validatorVersion: validatorPkg.version,
      environment: {
        platform: `${platform()} ${release()}`, cpuCount: cpus().length, cpuModel: cpus()[0]?.model || 'unknown',
        totalMemoryGb: round(totalmem() / (1024 ** 3)), nodeVersion: process.version,
      },
      corpus: {
        fhirVersion: 'R4', terminologyMode: 'offline (-tx n/a / local-only)',
        resourceCount: fixtures.length, resourceTypes: [...new Set(fixtures.map((f) => f.resource.resourceType))],
      },
      records: {
        cliSingle: { wallMs: recordsSingle.wallMs, peakRssMb: recordsSingle.peakRssMb },
        cliBatch: { wallMs: recordsBatch.wallMs, msPerResource: round(recordsBatch.wallMs / fixtures.length), peakRssMb: recordsBatch.peakRssMb },
        sdk: recordsSdk,
      },
      hapi: hapiSection,
    };

    const summary = renderBenchmarkSummary(report);
    const writeOutput = (filePath, content) => { mkdirSync(dirname(filePath), { recursive: true }); writeFileSync(filePath, content, 'utf8'); };
    if (args.output) writeOutput(args.output, `${JSON.stringify(report, null, 2)}\n`);
    if (args.summaryFile) writeOutput(args.summaryFile, summary);
    console.log(summary);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
