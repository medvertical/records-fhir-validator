import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { zipSync } from 'fflate';
import * as tar from 'tar';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseArgs } from '../cli-args.js';
import { loadAdvisorRulesFromFile, loadCompiledPackArchive, loadCompiledPackFromFile } from '../cli-config-loaders.js';
import { createOutsideValidityIssue } from '../cli-pack-executor.js';
import { runValidation, runValidationFromContent } from '../cli-runner.js';
import { extractZipEntries } from '../validation-pack/minimal-zip-reader.js';
import { resolveCandidateDependencyLists } from '../validation-pack/validation-pack-routing.js';
import { parseCompiledValidationPack } from '../validation-pack/compiled-validation-pack-schema.js';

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
  });
});
