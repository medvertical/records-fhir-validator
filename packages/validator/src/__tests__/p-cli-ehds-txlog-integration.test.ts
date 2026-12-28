import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseArgs } from '../cli-args.js';
import { writeCliTxLogFile } from '../cli-ehds-options.js';
import { renderCliOutput } from '../cli-renderer.js';
import { runValidation } from '../cli-runner.js';
import { RecordsValidator } from '../core/validator-engine.js';
import type { StructureDefinition } from '../core/structure-definition-types.js';
import {
  collectTerminologyAuditLog,
  createTerminologyAuditLogCollector,
  DEFAULT_TERMINOLOGY_AUDIT_MAX_ENTRIES,
  evaluateInstanceObligations,
  evaluateInstanceObligationsWithInheritance,
  isLogicalModelStructureDefinition,
  LogicalModelValidator,
  MAX_LOGICAL_MODEL_DEPTH,
  resolveLogicalModelRootIdentity,
  runWithTerminologyAuditLog,
  sanitizeTxServerUrl,
  summarizeActorObligations,
  summarizeTerminologyAuditLog,
  TerminologyAuditLogCollector,
  validateInstanceObligations,
  validateLogicalModel,
  withObligationRuntimeSettings,
} from '../index.js';

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const DIST_CLI = join(PACKAGE_ROOT, 'dist', 'cli.js');
const OBLIGATION_EXT = 'http://hl7.org/fhir/StructureDefinition/obligation';
const PRODUCER_ACTOR = 'http://hl7.eu/fhir/base/ActorDefinition/actor-creator-eu';
const CONSUMER_ACTOR = 'http://hl7.eu/fhir/base/ActorDefinition/actor-consumer-eu';

function makeObligationPatientProfile(url: string): StructureDefinition {
  return {
    resourceType: 'StructureDefinition',
    url,
    version: '1.0.0',
    name: 'EuActorObligationPatient',
    status: 'active',
    kind: 'resource',
    abstract: false,
    type: 'Patient',
    baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Patient',
    derivation: 'constraint',
    snapshot: {
      element: [
        { id: 'Patient', path: 'Patient', min: 0, max: '*' },
        { id: 'Patient.id', path: 'Patient.id', min: 0, max: '1', type: [{ code: 'id' }] },
        { id: 'Patient.meta', path: 'Patient.meta', min: 0, max: '1', type: [{ code: 'Meta' }] },
        { id: 'Patient.meta.profile', path: 'Patient.meta.profile', min: 0, max: '*', type: [{ code: 'canonical' }] },
        {
          id: 'Patient.identifier',
          path: 'Patient.identifier',
          min: 0,
          max: '*',
          type: [{ code: 'Identifier' }],
          extension: [{
            url: OBLIGATION_EXT,
            extension: [
              { url: 'code', valueCode: 'SHALL:populate' },
              { url: 'actor', valueCanonical: PRODUCER_ACTOR },
            ],
          }],
        },
        {
          id: 'Patient.name',
          path: 'Patient.name',
          min: 0,
          max: '*',
          type: [{ code: 'HumanName' }],
          extension: [{
            url: OBLIGATION_EXT,
            extension: [
              { url: 'code', valueCode: 'SHALL:populate' },
              { url: 'actor', valueCanonical: PRODUCER_ACTOR },
            ],
          }],
        },
        {
          id: 'Patient.birthDate',
          path: 'Patient.birthDate',
          min: 0,
          max: '1',
          type: [{ code: 'date' }],
          extension: [{
            url: OBLIGATION_EXT,
            extension: [
              { url: 'code', valueCode: 'SHALL:handle' },
              { url: 'actor', valueCanonical: CONSUMER_ACTOR },
            ],
          }],
        },
        {
          id: 'Patient.gender',
          path: 'Patient.gender',
          min: 0,
          max: '1',
          type: [{ code: 'code' }],
          binding: {
            strength: 'required',
            valueSet: 'http://example.org/ValueSet/local-gender-vs',
          },
        },
        {
          id: 'Patient.deceasedBoolean',
          path: 'Patient.deceasedBoolean',
          min: 0,
          max: '1',
          type: [{ code: 'boolean' }],
          extension: [{
            url: OBLIGATION_EXT,
            extension: [
              { url: 'code', valueCode: 'SHALL:not-populate' },
              { url: 'actor', valueCanonical: PRODUCER_ACTOR },
            ],
          }],
        },
      ],
    },
  };
}

function makeLocalGenderCodeSystem(): Record<string, unknown> {
  return {
    resourceType: 'CodeSystem',
    url: 'http://example.org/CodeSystem/local-gender-cs',
    version: '1.0.0',
    name: 'LocalGenderCS',
    status: 'active',
    content: 'complete',
    concept: [
      { code: 'female', display: 'Female' },
      { code: 'male', display: 'Male' },
      { code: 'other', display: 'Other' },
      { code: 'unknown', display: 'Unknown' },
    ],
  };
}

function makeLocalGenderValueSet(): Record<string, unknown> {
  return {
    resourceType: 'ValueSet',
    url: 'http://example.org/ValueSet/local-gender-vs',
    version: '1.0.0',
    name: 'LocalGenderVS',
    status: 'active',
    compose: {
      include: [
        {
          system: 'http://example.org/CodeSystem/local-gender-cs',
          concept: [
            { code: 'female', display: 'Female' },
            { code: 'male', display: 'Male' },
            { code: 'other', display: 'Other' },
            { code: 'unknown', display: 'Unknown' },
          ],
        },
      ],
    },
    expansion: {
      timestamp: '2026-12-27T00:00:00Z',
      contains: [
        { system: 'http://example.org/CodeSystem/local-gender-cs', code: 'female', display: 'Female' },
        { system: 'http://example.org/CodeSystem/local-gender-cs', code: 'male', display: 'Male' },
        { system: 'http://example.org/CodeSystem/local-gender-cs', code: 'other', display: 'Other' },
        { system: 'http://example.org/CodeSystem/local-gender-cs', code: 'unknown', display: 'Unknown' },
      ],
    },
  };
}

function makeLogicalLabOrderSd(url: string): StructureDefinition {
  return {
    resourceType: 'StructureDefinition',
    url,
    version: '1.0.0',
    name: 'LabOrderLM',
    status: 'active',
    kind: 'logical',
    abstract: false,
    type: url,
    snapshot: {
      element: [
        { id: 'LabOrderLM', path: 'LabOrderLM', min: 0, max: '*' },
        { id: 'LabOrderLM.orderId', path: 'LabOrderLM.orderId', min: 1, max: '1', type: [{ code: 'id' }] },
        { id: 'LabOrderLM.urgent', path: 'LabOrderLM.urgent', min: 1, max: '1', type: [{ code: 'boolean' }] },
        { id: 'LabOrderLM.testCode', path: 'LabOrderLM.testCode', min: 1, max: '*', type: [{ code: 'code' }] },
      ],
    },
  };
}

function runBuiltCli(args: string[]): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, [DIST_CLI, ...args], {
      cwd: PACKAGE_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    const execErr = err as { status?: number; stdout?: Buffer | string; stderr?: Buffer | string };
    return {
      status: execErr.status ?? 1,
      stdout: typeof execErr.stdout === 'string' ? execErr.stdout : execErr.stdout?.toString('utf8') ?? '',
      stderr: typeof execErr.stderr === 'string' ? execErr.stderr : execErr.stderr?.toString('utf8') ?? '',
    };
  }
}

describe('Block 2 + Block 3 integration: public exports, Logical Models entry, and CLI --actor / --logical-model / --tx-log', () => {
  let workDir: string;
  let profileDir: string;
  let logicalSdPath: string;
  let patientMissingObsPath: string;
  let patientSatisfiedPath: string;
  let logicalValidJsonPath: string;
  let logicalInvalidJsonPath: string;
  let logicalValidXmlPath: string;
  let logicalInvalidXmlPath: string;
  let emptyCacheDir: string;

  const OBLIGATION_PROFILE_URL = 'http://example.org/StructureDefinition/EuActorObligationPatient';
  const LOGICAL_MODEL_URL = 'http://example.org/StructureDefinition/LabOrderLM';

  beforeAll(() => {
    workDir = mkdtempSync(join(tmpdir(), 'records-cli-ehds-txlog-'));
    profileDir = join(workDir, 'profiles');
    emptyCacheDir = join(workDir, 'empty-cache');
    mkdirSync(profileDir, { recursive: true });
    mkdirSync(emptyCacheDir, { recursive: true });

    writeFileSync(
      join(profileDir, 'StructureDefinition-EuActorObligationPatient.json'),
      JSON.stringify(makeObligationPatientProfile(OBLIGATION_PROFILE_URL), null, 2),
      'utf8',
    );
    writeFileSync(
      join(profileDir, 'CodeSystem-local-gender-cs.json'),
      JSON.stringify(makeLocalGenderCodeSystem(), null, 2),
      'utf8',
    );
    writeFileSync(
      join(profileDir, 'ValueSet-local-gender-vs.json'),
      JSON.stringify(makeLocalGenderValueSet(), null, 2),
      'utf8',
    );

    logicalSdPath = join(workDir, 'StructureDefinition-LabOrderLM.json');
    writeFileSync(logicalSdPath, JSON.stringify(makeLogicalLabOrderSd(LOGICAL_MODEL_URL), null, 2), 'utf8');
    writeFileSync(
      join(profileDir, 'StructureDefinition-LabOrderLM.json'),
      JSON.stringify(makeLogicalLabOrderSd(LOGICAL_MODEL_URL), null, 2),
      'utf8',
    );

    patientMissingObsPath = join(workDir, 'patient-missing-obligation.json');
    writeFileSync(patientMissingObsPath, JSON.stringify({
      resourceType: 'Patient',
      id: 'pat-missing',
      meta: { profile: [OBLIGATION_PROFILE_URL] },
      identifier: [{ system: 'http://example.org/ids', value: '12345' }],
      gender: 'female',
      deceasedBoolean: true,
    }, null, 2), 'utf8');

    patientSatisfiedPath = join(workDir, 'patient-satisfied.json');
    writeFileSync(patientSatisfiedPath, JSON.stringify({
      resourceType: 'Patient',
      id: 'pat-ok',
      meta: { profile: [OBLIGATION_PROFILE_URL] },
      identifier: [{ system: 'http://example.org/ids', value: '67890' }],
      name: [{ family: 'Mustermann' }],
      birthDate: '1985-04-12',
      gender: 'male',
    }, null, 2), 'utf8');

    logicalValidJsonPath = join(workDir, 'lab-order-valid.json');
    writeFileSync(logicalValidJsonPath, JSON.stringify({
      orderId: 'ord-1001',
      urgent: true,
      testCode: ['CBC', 'BMP'],
    }, null, 2), 'utf8');

    logicalInvalidJsonPath = join(workDir, 'lab-order-invalid.json');
    writeFileSync(logicalInvalidJsonPath, JSON.stringify({
      orderId: 'ord-1002',
      urgent: 'not-a-boolean',
      rogueField: 42,
    }, null, 2), 'utf8');

    logicalValidXmlPath = join(workDir, 'lab-order-valid.xml');
    writeFileSync(logicalValidXmlPath, `<LabOrderLM xmlns="http://hl7.org/fhir">
  <orderId value="ord-2001"/>
  <urgent value="false"/>
  <testCode value="CBC"/>
</LabOrderLM>`, 'utf8');

    logicalInvalidXmlPath = join(workDir, 'lab-order-invalid.xml');
    writeFileSync(logicalInvalidXmlPath, `<LabOrderLM xmlns="http://hl7.org/fhir">
  <orderId value="ord-2002"/>
  <urgent value="nope"/>
</LabOrderLM>`, 'utf8');
  });

  afterAll(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  it('re-exports actor obligation, logical model, runtime settings, and terminology audit log APIs from index.ts', () => {
    expect(typeof evaluateInstanceObligations).toBe('function');
    expect(typeof evaluateInstanceObligationsWithInheritance).toBe('function');
    expect(typeof summarizeActorObligations).toBe('function');
    expect(typeof validateInstanceObligations).toBe('function');
    expect(typeof withObligationRuntimeSettings).toBe('function');
    expect(typeof validateLogicalModel).toBe('function');
    expect(typeof isLogicalModelStructureDefinition).toBe('function');
    expect(typeof resolveLogicalModelRootIdentity).toBe('function');
    expect(LogicalModelValidator).toBeTypeOf('function');
    expect(MAX_LOGICAL_MODEL_DEPTH).toBe(16);
    expect(typeof collectTerminologyAuditLog).toBe('function');
    expect(typeof runWithTerminologyAuditLog).toBe('function');
    expect(typeof createTerminologyAuditLogCollector).toBe('function');
    expect(typeof summarizeTerminologyAuditLog).toBe('function');
    expect(typeof sanitizeTxServerUrl).toBe('function');
    expect(TerminologyAuditLogCollector).toBeTypeOf('function');
    expect(DEFAULT_TERMINOLOGY_AUDIT_MAX_ENTRIES).toBe(5_000);
  });

  it('parses and validates new EHDS/txLog CLI option combinations cleanly', () => {
    const parsed = parseArgs([
      patientMissingObsPath,
      '--actor', 'producer',
      '--actor-severity', 'error',
      '--tx-log', join(workDir, 'tx.json'),
      '--include-tx-log',
      '--format=json',
    ]);
    expect(parsed.actor).toBe('producer');
    expect(parsed.actorSeverity).toBe('error');
    expect(parsed.includeTxLog).toBe(true);
    expect(parsed.txLog).toContain('tx.json');

    expect(() => parseArgs([patientMissingObsPath, '--actor-severity', 'error'])).toThrow('--actor-severity requires --actor');
    expect(() => parseArgs([patientMissingObsPath, '--actor', 'producer', '--actor-severity', 'fatal'])).toThrow('--actor-severity must be one of');
    expect(() => parseArgs([
      logicalValidJsonPath,
      '--logical-model', logicalSdPath,
      '--profile-url', LOGICAL_MODEL_URL,
    ])).toThrow('--logical-model and --profile-url cannot be combined');
  });

  it('supports top-level logical models in RecordsValidator.validate() without resourceType while keeping normal FHIR resources unchanged', async () => {
    const validator = new RecordsValidator({
      packageCachePath: emptyCacheDir,
      bundledProfilesPath: null,
      autoDownload: false,
      preloadPackageInventory: false,
      prewarmProfileSource: false,
    });
    const logicalSd = makeLogicalLabOrderSd(LOGICAL_MODEL_URL);
    validator.getSdLoader().registerExternalProfile(logicalSd, 'R4');

    // 1. Valid logical JSON omitting resourceType -> 0 issues
    const validIssues = await validator.validate(
      { orderId: 'ord-1', urgent: true, testCode: ['CBC'] },
      LOGICAL_MODEL_URL,
      'R4',
    );
    expect(validIssues).toEqual([]);

    // 2. Invalid logical JSON omitting resourceType -> logical-model-* errors (NOT missing-resourcetype)
    const invalidIssues = await validator.validate(
      { orderId: 'ord-2', urgent: 'bad', rogue: 1 },
      LOGICAL_MODEL_URL,
      'R4',
    );
    expect(invalidIssues.some(i => i.code === 'missing-resourcetype')).toBe(false);
    expect(invalidIssues.some(i => i.code === 'logical-model-primitive-type')).toBe(true);
    expect(invalidIssues.some(i => i.code === 'logical-model-cardinality-min')).toBe(true);
    expect(invalidIssues.some(i => i.code === 'logical-model-unknown-element')).toBe(true);

    // 3. Normal object omitting resourceType WITHOUT a logical model profile -> still missing-resourcetype
    const nonLogicalIssues = await validator.validate({ id: 'no-type' }, undefined, 'R4');
    expect(nonLogicalIssues.some(i => i.code === 'missing-resourcetype')).toBe(true);
  });

  it('runs --actor and --actor-severity via CLI runner (single-thread and worker pool) and emits actorObligations in JSON output', async () => {
    const opts = parseArgs([
      patientMissingObsPath,
      '--profile-file', profileDir,
      '--package-cache', emptyCacheDir,
      '--offline',
      '--actor', 'producer',
      '--actor-severity', 'error',
      '--format=json',
    ]);
    const runResult = await runValidation([patientMissingObsPath], opts);
    expect(runResult.actorObligations).toEqual({
      actor: 'producer',
      evaluated: 3,
      satisfied: 1,
      missing: 1,
      prohibited: 1,
    });
    const missingIssue = runResult.results[0].issues.find(i => i.code === 'profile-obligation-missing');
    const prohibitedIssue = runResult.results[0].issues.find(i => i.code === 'profile-obligation-prohibited');
    expect(missingIssue?.severity).toBe('error');
    expect(prohibitedIssue?.severity).toBe('error');

    const jsonOut = JSON.parse(renderCliOutput(
      runResult.summary,
      runResult.results,
      opts,
      { actorObligations: runResult.actorObligations, txLog: runResult.txLog },
    )) as { actorObligations?: unknown; txLog?: unknown };
    expect(jsonOut.actorObligations).toEqual(runResult.actorObligations);
    expect(jsonOut.txLog).toBeUndefined();

    // Multi-file worker pool merges actorObligations deterministically across 2 files
    const poolOpts = parseArgs([
      patientMissingObsPath,
      patientSatisfiedPath,
      '--profile-file', profileDir,
      '--package-cache', emptyCacheDir,
      '--offline',
      '--workers', '2',
      '--actor', 'producer',
      '--actor-severity', 'warning',
      '--format=json',
    ]);
    const poolResult = await runValidation([patientMissingObsPath, patientSatisfiedPath], poolOpts);
    expect(poolResult.actorObligations).toEqual({
      actor: 'producer',
      evaluated: 6,
      satisfied: 4,
      missing: 1,
      prohibited: 1,
    });
  });

  it('runs --logical-model (file path & canonical) on JSON without resourceType and XML via CLI runner', async () => {
    // 1. File path + valid JSON omitting resourceType
    const validFileOpts = parseArgs([
      logicalValidJsonPath,
      '--logical-model', logicalSdPath,
      '--package-cache', emptyCacheDir,
      '--offline',
      '--format=json',
    ]);
    const validFileRes = await runValidation([logicalValidJsonPath], validFileOpts);
    expect(validFileRes.summary.errors).toBe(0);
    expect(validFileRes.results[0].issues).toEqual([]);
    expect(validFileRes.results[0].profileUrl).toBe(LOGICAL_MODEL_URL);

    // 2. Canonical URL via --profile-file + invalid JSON omitting resourceType
    const invalidCanonicalOpts = parseArgs([
      logicalInvalidJsonPath,
      '--profile-file', profileDir,
      '--logical-model', LOGICAL_MODEL_URL,
      '--package-cache', emptyCacheDir,
      '--offline',
      '--format=json',
    ]);
    const invalidCanonicalRes = await runValidation([logicalInvalidJsonPath], invalidCanonicalOpts);
    expect(invalidCanonicalRes.summary.errors).toBeGreaterThanOrEqual(3);
    expect(invalidCanonicalRes.results[0].issues.some(i => i.code === 'logical-model-primitive-type')).toBe(true);
    expect(invalidCanonicalRes.results[0].issues.some(i => i.code === 'logical-model-unknown-element')).toBe(true);
    expect(invalidCanonicalRes.results[0].issues.some(i => i.code === 'logical-model-cardinality-min')).toBe(true);

    // 3. Valid + invalid XML logical model instances
    const xmlOpts = parseArgs([
      logicalValidXmlPath,
      logicalInvalidXmlPath,
      '--logical-model', logicalSdPath,
      '--package-cache', emptyCacheDir,
      '--offline',
      '--format=json',
    ]);
    const xmlRes = await runValidation([logicalValidXmlPath, logicalInvalidXmlPath], xmlOpts);
    expect(xmlRes.results[0].issues).toEqual([]);
    expect(xmlRes.results[1].issues.some(i => i.code === 'logical-model-primitive-type')).toBe(true);
    expect(xmlRes.results[1].issues.some(i => i.code === 'logical-model-cardinality-min')).toBe(true);
  });

  it('refuses symlink targets in writeCliTxLogFile (CWE-59) and writes deterministic snapshot atomically', () => {
    const decoyTarget = join(workDir, 'decoy-secret.txt');
    writeFileSync(decoyTarget, 'DO_NOT_OVERWRITE', 'utf8');
    const symlinkPath = join(workDir, 'tx-log-symlink.json');
    symlinkSync(decoyTarget, symlinkPath);

    const snapshot = createTerminologyAuditLogCollector().snapshot();
    expect(() => writeCliTxLogFile(symlinkPath, snapshot)).toThrow(/symbolic link/i);
    expect(readFileSync(decoyTarget, 'utf8')).toBe('DO_NOT_OVERWRITE');

    const regularPath = join(workDir, 'nested', 'tx-log-ok.json');
    writeCliTxLogFile(regularPath, snapshot);
    const written = JSON.parse(readFileSync(regularPath, 'utf8')) as { entries: unknown[]; summary: { total: number } };
    expect(written.entries).toEqual([]);
    expect(written.summary.total).toBe(0);
  });

  it('executes built dist/cli.js end-to-end for --actor, --logical-model, --tx-log, --include-tx-log, and symlink refusal', () => {
    expect(existsSync(DIST_CLI)).toBe(true);

    // 1. --actor producer --actor-severity error + --tx-log + --include-tx-log -> exit 1 with both actorObligations and txLog
    const txLogOut = join(workDir, 'cli-tx-audit.json');
    const actorRun = runBuiltCli([
      patientMissingObsPath,
      '--profile-file', profileDir,
      '--package-cache', emptyCacheDir,
      '--offline',
      '--actor', 'producer',
      '--actor-severity', 'error',
      '--tx-log', txLogOut,
      '--include-tx-log',
      '--format=json',
    ]);
    expect(actorRun.status).toBe(1);
    const actorJson = JSON.parse(actorRun.stdout) as {
      summary: { errors: number };
      actorObligations: { actor: string; evaluated: number; satisfied: number; missing: number; prohibited: number };
      txLog: { entries: Array<{ code: string; source: string; outcome: string }>; summary: { total: number } };
    };
    expect(actorJson.actorObligations).toEqual({
      actor: 'producer',
      evaluated: 3,
      satisfied: 1,
      missing: 1,
      prohibited: 1,
    });
    expect(actorJson.txLog.summary.total).toBeGreaterThanOrEqual(1);
    expect(actorJson.txLog.entries.some(e => e.code === 'female')).toBe(true);

    const txFileJson = JSON.parse(readFileSync(txLogOut, 'utf8')) as typeof actorJson.txLog;
    expect(txFileJson.summary.total).toBe(actorJson.txLog.summary.total);
    expect(txFileJson.entries.map(e => ({ seq: e.code, source: e.source, outcome: e.outcome })))
      .toEqual(actorJson.txLog.entries.map(e => ({ seq: e.code, source: e.source, outcome: e.outcome })));

    // 2. --logical-model <file> with valid logical JSON (no resourceType) -> exit 0
    const logicalValidRun = runBuiltCli([
      logicalValidJsonPath,
      '--logical-model', logicalSdPath,
      '--package-cache', emptyCacheDir,
      '--offline',
      '--format=json',
    ]);
    expect(logicalValidRun.status).toBe(0);
    const logicalValidJson = JSON.parse(logicalValidRun.stdout) as { summary: { errors: number }; txLog?: unknown };
    expect(logicalValidJson.summary.errors).toBe(0);
    expect(logicalValidJson.txLog).toBeUndefined();

    // 3. --tx-log pointing to symlink -> CLI exits 2 and preserves symlink target
    const symlinkVictim = join(workDir, 'cli-symlink-victim.txt');
    writeFileSync(symlinkVictim, 'UNCHANGED', 'utf8');
    const cliSymlink = join(workDir, 'cli-tx-symlink.json');
    symlinkSync(symlinkVictim, cliSymlink);

    const symlinkRun = runBuiltCli([
      patientSatisfiedPath,
      '--profile-file', profileDir,
      '--package-cache', emptyCacheDir,
      '--offline',
      '--tx-log', cliSymlink,
      '--format=json',
    ]);
    expect(symlinkRun.status).toBe(2);
    expect(symlinkRun.stderr).toMatch(/symbolic link/i);
    expect(readFileSync(symlinkVictim, 'utf8')).toBe('UNCHANGED');
  });
});
