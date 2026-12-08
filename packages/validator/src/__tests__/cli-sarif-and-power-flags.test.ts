import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseArgs } from '../cli-args.js';
import {
  extractPackAdvisorRules,
  extractPackPackagePins,
  loadAdvisorRulesFromFile,
  loadCompiledPackFromFile,
  loadLockfilePackagePins,
} from '../cli-config-loaders.js';
import { renderCliOutput } from '../cli-renderer.js';
import { runValidationFromContent } from '../cli-runner.js';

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
      code: 'invalid-date',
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
