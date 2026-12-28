import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseArgs } from '../cli-args.js';
import type { StructureDefinition } from '../core/structure-definition-types.js';
import {
  compareValidationRuns,
  evaluateMustSupportReadiness,
  generateRemediationHintForIssue,
  generateRemediationHints,
  hasInvalidChAhvCheckDigit,
  hasInvalidChGlnCheckDigit,
  hasInvalidChZsrFormat,
  resolveCutoverDependencyList,
  US_NPI_SYSTEM,
  validateCrossResourceConsistency,
  validateDachIdentifier,
  validatePharmaCoding,
  validateUsIdentifier,
  withMustSupportRuntimeSettings,
} from '../index.js';

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const DIST_CLI = join(PACKAGE_ROOT, 'dist', 'cli.js');

function makeMustSupportPatientProfile(url: string, requireBirthDate = false): StructureDefinition {
  return {
    resourceType: 'StructureDefinition',
    url,
    version: requireBirthDate ? '2.0.0' : '1.0.0',
    name: 'TestUsCorePatient',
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
        { id: 'Patient.identifier', path: 'Patient.identifier', min: 0, max: '*', mustSupport: true, type: [{ code: 'Identifier' }] },
        { id: 'Patient.name', path: 'Patient.name', min: 0, max: '*', mustSupport: true, type: [{ code: 'HumanName' }] },
        { id: 'Patient.gender', path: 'Patient.gender', min: 0, max: '1', mustSupport: true, type: [{ code: 'code' }] },
        {
          id: 'Patient.birthDate',
          path: 'Patient.birthDate',
          min: requireBirthDate ? 1 : 0,
          max: '1',
          type: [{ code: 'date' }],
        },
      ],
    },
  };
}

function writeSyntheticIgPackage(
  cacheRoot: string,
  packageId: string,
  version: string,
  profileSd: StructureDefinition,
): void {
  const pkgDir = join(cacheRoot, `${packageId}#${version}`, 'package');
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(
    join(pkgDir, 'package.json'),
    JSON.stringify({
      name: packageId,
      version,
      fhirVersions: ['4.0.1'],
      canonical: 'http://example.org/fhir',
    }, null, 2),
    'utf8',
  );
  const sdFilename = 'StructureDefinition-upgrade-patient.json';
  writeFileSync(join(pkgDir, sdFilename), JSON.stringify(profileSd, null, 2), 'utf8');
  writeFileSync(
    join(pkgDir, '.index.json'),
    JSON.stringify({
      'index-version': 1,
      files: [
        {
          filename: sdFilename,
          resourceType: 'StructureDefinition',
          id: 'upgrade-patient',
          url: profileSd.url,
          version: profileSd.version,
          kind: 'resource',
          type: 'Patient',
        },
      ],
    }, null, 2),
    'utf8',
  );
}

function runBuiltCli(args: string[]): { stdout: string; status: number } {
  try {
    const stdout = execFileSync(process.execPath, [DIST_CLI, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30_000,
    });
    return { stdout, status: 0 };
  } catch (err) {
    const failed = err as { status?: number; stdout?: string | Buffer; stderr?: string | Buffer };
    return {
      stdout: typeof failed.stdout === 'string' ? failed.stdout : (failed.stdout?.toString('utf8') ?? ''),
      status: typeof failed.status === 'number' ? failed.status : 1,
    };
  }
}

describe('0.17.0 DACH/US release exports & CLI E2E integration', () => {
  let workDir: string;
  let profilePath: string;
  let patientCleanPath: string;
  let patientFixablePath: string;
  let bundleTemporalDefectPath: string;
  let packPath: string;
  let packageCacheDir: string;
  let upgradePatientPath: string;

  const mustSupportProfileUrl = 'http://example.org/fhir/StructureDefinition/test-us-core-patient';
  const upgradeProfileUrl = 'http://example.org/fhir/StructureDefinition/upgrade-patient';

  beforeAll(() => {
    workDir = mkdtempSync(join(tmpdir(), 'records-r-cli-integration-'));
    profilePath = join(workDir, 'StructureDefinition-test-us-core-patient.json');
    patientCleanPath = join(workDir, 'patient-clean.json');
    patientFixablePath = join(workDir, 'patient-fixable.json');
    bundleTemporalDefectPath = join(workDir, 'bundle-temporal-defect.json');
    packPath = join(workDir, 'cutover-pack.json');
    packageCacheDir = join(workDir, 'pkg-cache');
    upgradePatientPath = join(workDir, 'patient-upgrade.json');

    writeFileSync(profilePath, JSON.stringify(makeMustSupportPatientProfile(mustSupportProfileUrl), null, 2), 'utf8');

    writeFileSync(
      patientCleanPath,
      JSON.stringify({
        resourceType: 'Patient',
        id: 'pat-1',
        meta: { profile: [mustSupportProfileUrl] },
        name: [{ family: 'Smith', given: ['Jane'] }],
        gender: 'female',
      }, null, 2),
      'utf8',
    );

    writeFileSync(
      patientFixablePath,
      JSON.stringify({
        resourceType: 'Patient',
        id: 'pat-2',
        meta: { profile: [mustSupportProfileUrl] },
        name: [{ family: 'Doe', given: ['Alex'] }],
        gender: 'male',
        bogusUnsupportedField: 'remove-me',
      }, null, 2),
      'utf8',
    );

    writeFileSync(
      bundleTemporalDefectPath,
      JSON.stringify({
        resourceType: 'Bundle',
        id: 'med-bundle-1',
        type: 'collection',
        entry: [
          {
            fullUrl: 'urn:uuid:11111111-1111-4111-8111-111111111111',
            resource: {
              resourceType: 'Patient',
              id: 'p-1',
              birthDate: '1980-01-01',
            },
          },
          {
            fullUrl: 'urn:uuid:22222222-2222-4222-8222-222222222222',
            resource: {
              resourceType: 'MedicationRequest',
              id: 'mr-1',
              status: 'active',
              intent: 'order',
              subject: { reference: 'urn:uuid:11111111-1111-4111-8111-111111111111' },
              authoredOn: '2026-06-15',
              medicationCodeableConcept: {
                coding: [{ system: 'http://fhir.de/CodeSystem/ifa/pzn', code: '27580899' }],
              },
            },
          },
          {
            fullUrl: 'urn:uuid:33333333-3333-4333-8333-333333333333',
            resource: {
              resourceType: 'MedicationDispense',
              id: 'md-1',
              status: 'completed',
              subject: { reference: 'urn:uuid:11111111-1111-4111-8111-111111111111' },
              authorizingPrescription: [{ reference: 'urn:uuid:22222222-2222-4222-8222-222222222222' }],
              whenHandedOver: '2026-06-01',
              medicationCodeableConcept: {
                coding: [{ system: 'http://fhir.de/CodeSystem/ifa/pzn', code: '27580899' }],
              },
            },
          },
        ],
      }, null, 2),
      'utf8',
    );

    writeSyntheticIgPackage(
      packageCacheDir,
      'example.upgrade',
      '1.0.0',
      makeMustSupportPatientProfile(upgradeProfileUrl, false),
    );
    writeSyntheticIgPackage(
      packageCacheDir,
      'example.upgrade',
      '2.0.0',
      makeMustSupportPatientProfile(upgradeProfileUrl, true),
    );

    writeFileSync(
      upgradePatientPath,
      JSON.stringify({
        resourceType: 'Patient',
        id: 'pat-upgrade',
        meta: { profile: [upgradeProfileUrl] },
        name: [{ family: 'Upgrade' }],
        gender: 'female',
      }, null, 2),
      'utf8',
    );

    const zeroSha = '0'.repeat(64);
    writeFileSync(
      packPath,
      JSON.stringify({
        schemaVersion: '1.0',
        id: 'example-cutover-pack',
        version: '1.0.0',
        sourceFormat: 'records-pack',
        sourceSha256: zeroSha,
        fhirVersion: 'R4',
        timeZone: 'Europe/Berlin',
        policy: {
          unknownProfilePolicy: 'allow-base-fallback',
          allowExampleUrls: true,
          unknownExtensionPolicy: 'error',
          ignoredCodeSystems: [],
          ignoredValueSets: [],
          messageTransforms: [],
        },
        packageRefs: [
          { id: 'example.upgrade', version: '1.0.0', sha256: zeroSha, source: 'registry' },
          { id: 'example.upgrade', version: '2.0.0', sha256: zeroSha, source: 'registry' },
        ],
        dependencyLists: [
          {
            id: 'dep-2026',
            rootPackage: 'example.upgrade#1.0.0',
            packages: ['example.upgrade#1.0.0'],
            validFrom: '2026-01-01',
            validTill: '2026-12-31',
            messageTransforms: [],
          },
          {
            id: 'dep-2027',
            rootPackage: 'example.upgrade#2.0.0',
            packages: ['example.upgrade#2.0.0'],
            validFrom: '2027-01-01',
            validTill: '2027-12-31',
            messageTransforms: [],
          },
        ],
        supportedProfiles: {
          [upgradeProfileUrl]: {
            profileVersions: {
              '0.0.0': {
                dependencyLists: ['dep-2026', 'dep-2027'],
              },
            },
          },
        },
        profileVersionAliases: [],
        profileDependencyAliases: [],
      }, null, 2),
      'utf8',
    );
  });

  afterAll(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  it('re-exports 0.17.0 public APIs and maps profile-must-support-missing to populate-required', () => {
    expect(typeof validateUsIdentifier).toBe('function');
    expect(typeof validateDachIdentifier).toBe('function');
    expect(typeof hasInvalidChAhvCheckDigit).toBe('function');
    expect(typeof hasInvalidChGlnCheckDigit).toBe('function');
    expect(typeof hasInvalidChZsrFormat).toBe('function');
    expect(typeof validatePharmaCoding).toBe('function');
    expect(typeof evaluateMustSupportReadiness).toBe('function');
    expect(typeof withMustSupportRuntimeSettings).toBe('function');
    expect(typeof compareValidationRuns).toBe('function');
    expect(typeof resolveCutoverDependencyList).toBe('function');
    expect(typeof validateCrossResourceConsistency).toBe('function');
    expect(typeof generateRemediationHints).toBe('function');

    expect(validateUsIdentifier({ system: US_NPI_SYSTEM, value: '1234567893' })).toHaveLength(0);
    expect(hasInvalidChAhvCheckDigit('756.1234.5678.97')).toBe(false);
    expect(hasInvalidChGlnCheckDigit('7601000000019')).toBe(false);
    expect(hasInvalidChZsrFormat('A000001')).toBe(false);
    expect(validatePharmaCoding({ system: 'http://fhir.de/CodeSystem/ifa/pzn', code: '27580899' })).toHaveLength(0);

    const hint = generateRemediationHintForIssue({
      aspect: 'profile',
      severity: 'info',
      code: 'profile-must-support-missing',
      path: 'Patient.identifier',
      message: "MustSupport element 'Patient.identifier' is not populated",
    });
    expect(hint).toBeDefined();
    expect(hint?.action).toBe('populate-required');
    expect(hint?.confidence).toBe('guided');
    expect(hint?.suggestedPatch).toBeUndefined();
  });

  it('validates CLI argument parsing and invalid flag combinations', () => {
    const parsed = parseArgs([
      patientCleanPath,
      '--must-support',
      '--must-support-severity', 'warning',
      '--cross-resource',
      '--at-date', '2027-01-15',
      '--include-fix-hints',
    ]);
    expect(parsed.mustSupport).toBe(true);
    expect(parsed.mustSupportSeverity).toBe('warning');
    expect(parsed.crossResource).toBe(true);
    expect(parsed.atDate).toBe('2027-01-15');
    expect(parsed.includeFixHints).toBe(true);

    expect(() => parseArgs([patientCleanPath, '--must-support-severity', 'error']))
      .toThrow('--must-support-severity requires --must-support');
    expect(() => parseArgs([patientCleanPath, '--compare-ig', 'example.upgrade#1.0.0']))
      .toThrow('--compare-ig and --to-ig must be used together');
    expect(() => parseArgs([
      patientCleanPath,
      '--compare-baseline', 'base.json',
      '--compare-ig', 'example.upgrade#1.0.0',
      '--to-ig', 'example.upgrade#2.0.0',
    ])).toThrow('--compare-baseline cannot be combined with --compare-ig / --to-ig');
    expect(() => parseArgs([patientCleanPath, '--at-date', '2026-02-31']))
      .toThrow('--at-date requires a valid YYYY-MM-DD calendar date');
  });

  it('runs --must-support and --must-support-severity via built dist/cli.js (single & multi-worker)', () => {
    expect(existsSync(DIST_CLI)).toBe(true);

    const withoutFlag = runBuiltCli([
      patientCleanPath,
      '--profile-file', profilePath,
      '--format', 'json',
      '--offline',
      '--fail-on', 'none',
    ]);
    expect(withoutFlag.status).toBe(0);
    const defaultJson = JSON.parse(withoutFlag.stdout) as {
      mustSupport?: unknown;
      results: Array<{ issues: Array<{ code?: string }> }>;
    };
    expect(defaultJson.mustSupport).toBeUndefined();
    expect(defaultJson.results[0].issues.some(i => i.code === 'profile-must-support-missing')).toBe(false);

    const withFlag = runBuiltCli([
      patientCleanPath,
      '--profile-file', profilePath,
      '--must-support',
      '--must-support-severity', 'warning',
      '--format', 'json',
      '--offline',
      '--fail-on', 'none',
    ]);
    expect(withFlag.status).toBe(0);
    const msJson = JSON.parse(withFlag.stdout) as {
      mustSupport?: {
        enabled: boolean;
        severity: string;
        profilesEvaluated: number;
        missingCount: number;
        coveragePct: number;
      };
      results: Array<{ issues: Array<{ code?: string; severity?: string; path?: string }> }>;
    };
    const msIssues = msJson.results[0].issues.filter(i => i.code === 'profile-must-support-missing');
    expect(msIssues.length).toBeGreaterThanOrEqual(1);
    expect(msIssues.every(i => i.severity === 'warning')).toBe(true);
    expect(msJson.mustSupport?.enabled).toBe(true);
    expect(msJson.mustSupport?.severity).toBe('warning');
    expect(msJson.mustSupport?.missingCount).toBeGreaterThanOrEqual(1);
    expect(msJson.mustSupport?.coveragePct).toBeLessThan(100);

    const multiWorker = runBuiltCli([
      patientCleanPath,
      patientFixablePath,
      '--profile-file', profilePath,
      '--must-support',
      '--must-support-severity', 'info',
      '--workers', '2',
      '--format', 'json',
      '--offline',
      '--fail-on', 'none',
    ]);
    expect(multiWorker.status).toBe(0);
    const workerJson = JSON.parse(multiWorker.stdout) as {
      mustSupport?: { enabled: boolean; profilesEvaluated: number; missingCount: number };
    };
    expect(workerJson.mustSupport?.enabled).toBe(true);
    expect(workerJson.mustSupport?.profilesEvaluated).toBeGreaterThanOrEqual(2);
    expect(workerJson.mustSupport?.missingCount).toBeGreaterThanOrEqual(2);
  });

  it('runs --cross-resource on Bundles via built dist/cli.js', () => {
    const withCross = runBuiltCli([
      bundleTemporalDefectPath,
      '--cross-resource',
      '--format', 'json',
      '--offline',
      '--fail-on', 'none',
    ]);
    expect(withCross.status).toBe(0);
    const json = JSON.parse(withCross.stdout) as {
      summary: { errors: number };
      results: Array<{ issues: Array<{ code?: string; severity?: string }> }>;
    };
    const crossIssues = json.results[0].issues.filter(i => typeof i.code === 'string' && i.code.startsWith('cross-resource-'));
    expect(crossIssues.length).toBeGreaterThanOrEqual(1);
    expect(json.summary.errors).toBeGreaterThanOrEqual(1);
  });

  it('enriches --format=json with remediationHints when --include-fix-hints is set', () => {
    const res = runBuiltCli([
      patientFixablePath,
      '--profile-file', profilePath,
      '--must-support',
      '--include-fix-hints',
      '--format', 'json',
      '--offline',
      '--fail-on', 'none',
    ]);
    expect(res.status).toBe(0);
    const json = JSON.parse(res.stdout) as {
      remediationHints?: {
        totalHints: number;
        deterministicCount: number;
        guidedCount: number;
        hints: Array<{
          issueCode: string;
          action: string;
          confidence: string;
          suggestedPatch?: { op: string; path: string };
        }>;
      };
    };
    expect(json.remediationHints).toBeDefined();
    expect(json.remediationHints!.totalHints).toBeGreaterThanOrEqual(2);
    expect(json.remediationHints!.deterministicCount).toBeGreaterThanOrEqual(1);
    const removeHint = json.remediationHints!.hints.find(h => h.action === 'remove-field');
    expect(removeHint?.confidence).toBe('deterministic');
    expect(removeHint?.suggestedPatch).toEqual({ op: 'remove', path: '/bogusUnsupportedField' });
    const msHint = json.remediationHints!.hints.find(h => h.issueCode === 'profile-must-support-missing');
    expect(msHint?.action).toBe('populate-required');
    expect(msHint?.confidence).toBe('guided');
    expect(msHint?.suggestedPatch).toBeUndefined();
  });

  it('compares against a prior --format=json run with --compare-baseline', () => {
    const baselineFile = join(workDir, 'baseline-report.json');
    const baseRun = runBuiltCli([
      patientCleanPath,
      '--profile-file', profilePath,
      '--format', 'json',
      '--output', baselineFile,
      '--offline',
      '--fail-on', 'none',
    ]);
    expect(baseRun.status).toBe(0);

    const compareRun = runBuiltCli([
      patientFixablePath,
      '--profile-file', profilePath,
      '--compare-baseline', baselineFile,
      '--format', 'json',
      '--offline',
      '--fail-on', 'none',
    ]);
    expect(compareRun.status).toBe(0);
    const json = JSON.parse(compareRun.stdout) as {
      deltaReport?: {
        schemaVersion: string;
        added: Array<{ code: string }>;
        summary: { addedCount: number; regressionDetected: boolean };
        reportSha256: string;
      };
    };
    expect(json.deltaReport?.schemaVersion).toBe('1.0');
    expect(json.deltaReport?.summary.addedCount).toBeGreaterThanOrEqual(1);
    expect(json.deltaReport?.summary.regressionDetected).toBe(true);
    expect(json.deltaReport?.reportSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('routes dated pack cutovers with --at-date via built dist/cli.js', () => {
    const cutover2026 = runBuiltCli([
      upgradePatientPath,
      '--pack', packPath,
      '--package-cache', packageCacheDir,
      '--at-date', '2026-06-15',
      '--format', 'json',
      '--offline',
      '--fail-on', 'none',
    ]);
    expect(cutover2026.status).toBe(0);
    const json2026 = JSON.parse(cutover2026.stdout) as {
      cutoverDate?: string;
      results: Array<{ issues: Array<{ code?: string; path?: string }> }>;
    };
    expect(json2026.cutoverDate).toBe('2026-06-15');
    expect(json2026.results[0].issues.some(i => i.path === 'Patient.birthDate')).toBe(false);

    const cutover2027 = runBuiltCli([
      upgradePatientPath,
      '--pack', packPath,
      '--package-cache', packageCacheDir,
      '--at-date', '2027-01-15',
      '--format', 'json',
      '--offline',
      '--fail-on', 'none',
    ]);
    expect(cutover2027.status).toBe(0);
    const json2027 = JSON.parse(cutover2027.stdout) as {
      cutoverDate?: string;
      results: Array<{ issues: Array<{ code?: string; path?: string }> }>;
    };
    expect(json2027.cutoverDate).toBe('2027-01-15');
    expect(json2027.results[0].issues.some(i => i.path === 'Patient.birthDate')).toBe(true);

    const outsideWindow = runBuiltCli([
      upgradePatientPath,
      '--pack', packPath,
      '--package-cache', packageCacheDir,
      '--at-date', '2025-01-01',
      '--format', 'json',
      '--offline',
      '--fail-on', 'none',
    ]);
    expect(outsideWindow.status).toBe(0);
    const jsonOutside = JSON.parse(outsideWindow.stdout) as {
      cutoverDate?: string;
      results: Array<{ issues: Array<{ code?: string }> }>;
    };
    expect(jsonOutside.cutoverDate).toBe('2025-01-01');
    expect(jsonOutside.results[0].issues.some(i => i.code === 'validation-pack-outside-validity')).toBe(true);
  }, 30_000);

  it('compares IG upgrades deterministically with --compare-ig and --to-ig via built dist/cli.js', () => {
    const compare1 = runBuiltCli([
      upgradePatientPath,
      '--package-cache', packageCacheDir,
      '--compare-ig', 'example.upgrade#1.0.0',
      '--to-ig', 'example.upgrade#2.0.0',
      '--format', 'json',
      '--offline',
      '--fail-on', 'none',
    ]);
    const compare2 = runBuiltCli([
      upgradePatientPath,
      '--package-cache', packageCacheDir,
      '--compare-ig', 'example.upgrade#1.0.0',
      '--to-ig', 'example.upgrade#2.0.0',
      '--format', 'json',
      '--offline',
      '--fail-on', 'none',
    ]);
    expect(compare1.status).toBe(0);
    expect(compare2.status).toBe(0);
    const delta1 = JSON.parse(compare1.stdout) as {
      schemaVersion: string;
      baselineMeta: { rulesetVersion?: string };
      candidateMeta: { rulesetVersion?: string };
      added: Array<{ path: string }>;
      summary: { addedCount: number; regressionDetected: boolean };
      reportSha256: string;
    };
    const delta2 = JSON.parse(compare2.stdout) as { reportSha256: string };
    expect(delta1.schemaVersion).toBe('1.0');
    expect(delta1.baselineMeta.rulesetVersion).toBe('1.0.0');
    expect(delta1.candidateMeta.rulesetVersion).toBe('2.0.0');
    expect(delta1.summary.addedCount).toBeGreaterThanOrEqual(1);
    expect(delta1.added.some(a => a.path === 'Patient.birthDate')).toBe(true);
    expect(delta1.summary.regressionDetected).toBe(true);
    expect(delta1.reportSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(delta1.reportSha256).toBe(delta2.reportSha256);
  }, 30_000);
});
