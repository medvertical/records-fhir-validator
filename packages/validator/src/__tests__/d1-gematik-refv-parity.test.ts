import type { ValidationIssue } from '@records-fhir/validation-types';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { crc32 } from 'node:zlib';
import * as tar from 'tar';
import { afterEach, describe, expect, it } from 'vitest';
import { compileSafeRegex, isSafeRegexPattern, testSafeRegex } from '../utils/safe-regex.js';
import { parseCompiledValidationPack, type CompiledValidationPack } from '../validation-pack/compiled-validation-pack-schema.js';
import { compileGematikArchiveToPack } from '../validation-pack/gematik-refv-archive-compiler.js';
import {
  applyValidationPackIssuePolicies,
  checkAcceptedEncoding,
  evaluateSupportedProfilePolicy,
  matchSupportedProfileVersion,
  resolveCandidateDependencyLists,
} from '../validation-pack/validation-pack-routing.js';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

const SHA_A = 'a'.repeat(64);

function buildStoredZip(files: Record<string, Uint8Array>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const [entryName, content] of Object.entries(files)) {
    const nameBytes = Buffer.from(entryName, 'utf8');
    const dataBytes = Buffer.from(content);
    const checksum = crc32(dataBytes) >>> 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(dataBytes.length, 18);
    local.writeUInt32LE(dataBytes.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    localParts.push(local, nameBytes, dataBytes);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(dataBytes.length, 20);
    central.writeUInt32LE(dataBytes.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBytes);

    offset += 30 + nameBytes.length + dataBytes.length;
  }

  const centralSize = centralParts.reduce((acc, buf) => acc + buf.length, 0);
  const entryCount = Object.keys(files).length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entryCount, 8);
  eocd.writeUInt16LE(entryCount, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

function makeExactRefvPack(overrides: Partial<CompiledValidationPack> = {}): CompiledValidationPack {
  return parseCompiledValidationPack({
    schemaVersion: '1.0',
    id: 'erp',
    version: '2.22',
    sourceFormat: 'gematik-refv-v1',
    sourceSha256: SHA_A,
    fhirVersion: 'R4',
    timeZone: 'Europe/Berlin',
    packageRefs: [
      { id: 'de.abda.erezeptabgabedaten', version: '1.5.0', sha256: SHA_A, source: 'embedded-tgz' },
    ],
    dependencyLists: [
      {
        id: 'de.abda.erezeptabgabedaten.1.5.0',
        rootPackage: 'de.abda.erezeptabgabedaten#1.5.0',
        packages: ['de.abda.erezeptabgabedaten#1.5.0'],
        messageTransforms: [
          {
            severityLevelFrom: 'error',
            severityLevelTo: 'information',
            locatorString: 'http:\\/\\/fhir\\.abda\\.de\\/Identifier\\/DAV-Herstellerschluessel[\'"][^\'"]+[\'"]http:\\/\\/fhir\\.de\\/NamingSystem\\/arge-ik\\/iknr',
            messageId: '_DT_Fixed_Wrong',
          },
          {
            severityLevelFrom: 'information',
            severityLevelTo: 'error',
            locatorString: 'does not match any known slice',
            messageLocationRegex: 'meta.profile',
          },
        ],
      },
    ],
    supportedProfiles: {
      'http://fhir.abda.de/eRezeptAbgabedaten/StructureDefinition/DAV-PR-ERP-Apotheke': {
        profileVersions: {
          '1.5': { dependencyLists: ['de.abda.erezeptabgabedaten.1.5.0'] },
        },
      },
      'https://fhir.kbv.de/StructureDefinition/KBV_PR_EAU_Condition_Text': {
        profileVersions: {
          '1.2': { dependencyLists: ['de.abda.erezeptabgabedaten.1.5.0'] },
        },
      },
    },
    selector: {},
    policy: {
      unknownProfilePolicy: 'unsupported',
      unknownExtensionPolicy: 'error',
      supportedProfileVersionMatch: 'exact',
      requireDeclaredProfile: true,
      allowExampleUrls: true,
      ignoredCodeSystems: ['http://fhir.de/CodeSystem/ifa/pzn'],
      ignoredValueSets: ['http://hl7.org/fhir/uv/ips/ValueSet/medicine-doseform'],
      acceptedEncodings: ['xml'],
      ucumValidationSeverityLevel: 'warning',
      messageTransforms: [],
    },
    profileVersionAliases: [],
    profileDependencyAliases: [],
    ...overrides,
  });
}

describe('gematik RefV 2.16.6 head-to-head parity contracts', () => {
  it('enforces exact supportedProfiles version keys matching RefV ValidationModuleConfiguration', () => {
    const pack = makeExactRefvPack();

    // Exact supported minor version matches
    expect(matchSupportedProfileVersion(
      'http://fhir.abda.de/eRezeptAbgabedaten/StructureDefinition/DAV-PR-ERP-Apotheke|1.5',
      pack.supportedProfiles,
      { exactVersionMatch: true },
    )?.matchedVersion).toBe('1.5');

    // Patch-qualified 1.5.0 is rejected by RefV 2.16.6 when erp/config.yaml only lists 1.5
    expect(matchSupportedProfileVersion(
      'http://fhir.abda.de/eRezeptAbgabedaten/StructureDefinition/DAV-PR-ERP-Apotheke|1.5.0',
      pack.supportedProfiles,
      { exactVersionMatch: true },
    )).toBeNull();

    const apotheke150 = {
      resourceType: 'Organization',
      meta: { profile: ['http://fhir.abda.de/eRezeptAbgabedaten/StructureDefinition/DAV-PR-ERP-Apotheke|1.5.0'] },
    };
    const routing = resolveCandidateDependencyLists(pack, apotheke150);
    expect(routing.status).toBe('unsupported');

    const policyIssue = evaluateSupportedProfilePolicy(
      apotheke150,
      'http://fhir.abda.de/eRezeptAbgabedaten/StructureDefinition/DAV-PR-ERP-Apotheke|1.5.0',
      { packId: pack.id, packVersion: pack.version, policy: pack.policy, supportedProfiles: pack.supportedProfiles },
    );
    expect(policyIssue?.code).toBe('validation-pack-unsupported-profile');

    // KBV_PR_EAU_Condition_Text|1.2.1 is rejected when eau/config.yaml only lists 1.2
    const eau121 = {
      resourceType: 'Condition',
      meta: { profile: ['https://fhir.kbv.de/StructureDefinition/KBV_PR_EAU_Condition_Text|1.2.1'] },
    };
    expect(resolveCandidateDependencyLists(pack, eau121).status).toBe('unsupported');

    // Non-exact (prefix) mode remains available for non-RefV callers
    expect(matchSupportedProfileVersion(
      'https://fhir.kbv.de/StructureDefinition/KBV_PR_EAU_Condition_Text|1.2.1',
      pack.supportedProfiles,
      { exactVersionMatch: false },
    )?.matchedVersion).toBe('1.2');
  });

  it('evaluates RefV regex locatorString and Bundle-wrapped messageLocationRegex transforms cleanly', () => {
    const pack = makeExactRefvPack();
    const issues: ValidationIssue[] = [
      {
        severity: 'error',
        aspect: 'profile',
        code: 'profile-fixed-value-mismatch',
        path: 'Organization.identifier[0].system',
        message: "Value is 'http://fhir.abda.de/Identifier/DAV-Herstellerschluessel' but is fixed to 'http://fhir.de/NamingSystem/arge-ik/iknr'",
      },
      {
        severity: 'info',
        aspect: 'profile',
        code: 'profile-slice-not-matched',
        path: 'Bundle.entry[0].resource/*Organization*/.meta.profile[0]',
        message: 'This element does not match any known slice defined in the profile',
        details: { originalPath: 'Organization.meta.profile[0]' },
      },
      {
        severity: 'error',
        aspect: 'terminology',
        code: 'terminology-ucum-invalid',
        path: 'Medication.amount.numerator.code',
        message: 'Invalid UCUM unit',
        details: { system: 'http://unitsofmeasure.org' },
      },
    ];

    const governed = applyValidationPackIssuePolicies(issues, {
      packId: pack.id,
      packVersion: pack.version,
      policy: pack.policy,
      dependencyListTransforms: pack.dependencyLists[0]!.messageTransforms,
    });

    expect(governed.transformedCount).toBe(3);
    expect(governed.resultIssues[0]?.severity).toBe('information');
    expect(governed.resultIssues[0]?.rawSeverity).toBe('error');
    expect(governed.resultIssues[1]?.severity).toBe('error');
    expect(governed.resultIssues[1]?.rawSeverity).toBe('info');
    expect(governed.resultIssues[2]?.severity).toBe('warning');
    expect(governed.evidenceIssues).toHaveLength(3);

    const encIssue = checkAcceptedEncoding('json', {
      packId: pack.id,
      packVersion: pack.version,
      policy: pack.policy,
    }, 'Organization');
    expect(encIssue?.code).toBe('validation-pack-encoding-not-accepted');
  });

  it('mirrors RefV v2 plugin compiler semantics: resource-only supportedProfiles, major.minor aliases, and exact version match', async () => {
    const workDir = await mkdtemp(path.join(tmpdir(), 'd1-refv-v2-'));
    tempDirs.push(workDir);
    const pkgRoot = path.join(workDir, 'src');
    const pkgDir = path.join(pkgRoot, 'package');
    await mkdir(pkgDir, { recursive: true });
    await writeFile(path.join(pkgDir, 'package.json'), JSON.stringify({
      name: 'de.gematik.epa',
      version: '1.3.2',
      canonical: 'https://gematik.de/fhir/epa',
    }));
    await writeFile(path.join(pkgDir, '.index.json'), JSON.stringify({
      'index-version': 1,
      files: [
        { filename: 'StructureDefinition-epa-auditevent.json', resourceType: 'StructureDefinition', id: 'epa-auditevent' },
        { filename: 'StructureDefinition-identifier-epa.json', resourceType: 'StructureDefinition', id: 'identifier-epa' },
        { filename: 'StructureDefinition-epa-ext.json', resourceType: 'StructureDefinition', id: 'epa-ext' },
      ],
    }));
    await writeFile(path.join(pkgDir, 'StructureDefinition-epa-auditevent.json'), JSON.stringify({
      resourceType: 'StructureDefinition',
      id: 'epa-auditevent',
      url: 'https://gematik.de/fhir/epa/StructureDefinition/epa-auditevent',
      version: '1.4.0',
      kind: 'resource',
      type: 'AuditEvent',
      abstract: false,
    }));
    await writeFile(path.join(pkgDir, 'StructureDefinition-identifier-epa.json'), JSON.stringify({
      resourceType: 'StructureDefinition',
      id: 'identifier-epa',
      url: 'https://gematik.de/fhir/epa/StructureDefinition/identifier-epa-fhir-data-service',
      version: '1.2.0',
      kind: 'complex-type',
      type: 'Identifier',
      abstract: false,
    }));
    await writeFile(path.join(pkgDir, 'StructureDefinition-epa-ext.json'), JSON.stringify({
      resourceType: 'StructureDefinition',
      id: 'epa-ext',
      url: 'https://gematik.de/fhir/epa/StructureDefinition/epa-ext',
      version: '1.2.0',
      kind: 'complex-type',
      type: 'Extension',
      abstract: false,
    }));

    const tgzPath = path.join(workDir, 'de.gematik.epa-1.3.2.tgz');
    await tar.create({ gzip: true, cwd: pkgRoot, file: tgzPath }, ['package']);
    const tgzBytes = await readFile(tgzPath);

    const configYaml = `---
configSpecVersion: "2.0"
id: "epa3-basic"
version: "1.4.0"
validation:
  dependencyLists:
  - fhirPackage: "de.gematik.epa#1.3.2"
    dependencies: []
  errorOnUnknownProfile: "false"
  anyExtensionsAllowed: "true"
`;
    const zipPath = path.join(workDir, 'epa3-basic-1.4.0.zip');
    await writeFile(zipPath, buildStoredZip({
      'config.yaml': Buffer.from(configYaml, 'utf8'),
      'package/de.gematik.epa-1.3.2.tgz': tgzBytes,
    }));

    const compiled = await compileGematikArchiveToPack({
      archivePath: zipPath,
      storeRoot: path.join(workDir, 'cas'),
      materializeView: false,
    });

    // Only kind=resource profiles are supported (matching CustomNpmPackageValidationSupport.getAllProfiles)
    expect(Object.keys(compiled.pack.supportedProfiles)).toEqual([
      'https://gematik.de/fhir/epa/StructureDefinition/epa-auditevent',
    ]);
    // Registers exact 1.4.0, major.minor 1.4 (addVersionWithoutPatchnumber), and unversioned 0.0.0
    const versions = compiled.pack.supportedProfiles['https://gematik.de/fhir/epa/StructureDefinition/epa-auditevent']!.profileVersions;
    expect(Object.keys(versions).sort()).toEqual(['0.0.0', '1.4', '1.4.0']);
    // Emits scoped alias 1.4 -> 1.4.0 and exact version matching policy
    expect(compiled.pack.policy.supportedProfileVersionMatch).toBe('exact');
    expect(compiled.pack.profileVersionAliases).toEqual([
      expect.objectContaining({
        requested: 'https://gematik.de/fhir/epa/StructureDefinition/epa-auditevent|1.4',
        resolved: 'https://gematik.de/fhir/epa/StructureDefinition/epa-auditevent|1.4.0',
      }),
    ]);

    // Routing matches 1.4.0, 1.4, and unversioned; rejects 1.3.0 and complex-type datatype profiles
    expect(resolveCandidateDependencyLists(compiled.pack, {
      resourceType: 'AuditEvent',
      meta: { profile: ['https://gematik.de/fhir/epa/StructureDefinition/epa-auditevent|1.4'] },
    }).status).toBe('matched');
    expect(resolveCandidateDependencyLists(compiled.pack, {
      resourceType: 'AuditEvent',
      meta: { profile: ['https://gematik.de/fhir/epa/StructureDefinition/epa-auditevent|1.3.0'] },
    }).status).toBe('unsupported');
    expect(resolveCandidateDependencyLists(compiled.pack, {
      resourceType: 'AuditEvent',
      meta: { profile: ['https://gematik.de/fhir/epa/StructureDefinition/identifier-epa-fhir-data-service|1.2.0'] },
    }).status).toBe('unsupported');
  });

  it('accepts bounded disjoint char-class alternations (GKV-SV TA7 Dateiname) while rejecting ReDoS shapes', () => {
    const ta7DateinamePattern =
      '^((ARZ|APO|KKR|KRZ|SON)(FHR|FK[1-9])(\\d{2})(\\d{3}|[A-Z]\\d{2}))|((B|C|D|K|R)([0-9]|[A-Z]){2}(FHR|FK[1-9])(\\d{2})([0-9]|[A-Z]){3})$';
    const ta7DateinameForbiddenZeroPattern =
      '^((ARZ|APO|KKR|KRZ|SON)(FHR|FK[1-9])(\\d{2})(000))|((B|C|D|K|R)(00)(FHR|FK[1-9])(\\d{2})(000))$';

    expect(isSafeRegexPattern('([0-9]|[A-Z]){2}')).toBe(true);
    expect(isSafeRegexPattern('([0-9]|[A-Z]){1,4}')).toBe(true);
    expect(isSafeRegexPattern(ta7DateinamePattern)).toBe(true);
    expect(isSafeRegexPattern(ta7DateinameForbiddenZeroPattern)).toBe(true);

    expect(testSafeRegex(ta7DateinamePattern, 'ARZFHR25001')).toBe(true);
    expect(testSafeRegex(ta7DateinamePattern, 'B1AFHR250A1')).toBe(true);
    expect(testSafeRegex(ta7DateinamePattern, 'ARZ00001')).toBe(false);
    expect(testSafeRegex(ta7DateinameForbiddenZeroPattern, 'ARZFHR25000')).toBe(true);
    expect(testSafeRegex(ta7DateinameForbiddenZeroPattern, 'ARZFHR25001')).toBe(false);

    // ReDoS guards must remain strict for unbounded, nested, overlapping, or multi-atom alternations
    const unsafePatterns = [
      '([0-9]|[A-Z])+',
      '([0-9]|[A-Z])*',
      '([0-9]|[A-Z]){2,}',
      '([0-9]|[A-Z]){17}',
      '(([0-9]|[A-Z]){2}){2}',
      '(([0-9]|[A-Z]){2})+',
      '([0-9]|[0-5]){2}',
      '([a-z]|[A-Z]){2}',
      '(ab|cd){2}',
      '(a|a){2}',
      '(\\w|\\d){2}',
      '(.|a){2}',
      '(a+)+$',
    ];
    for (const pattern of unsafePatterns) {
      expect(isSafeRegexPattern(pattern), `expected ${pattern} to be rejected`).toBe(false);
      expect(compileSafeRegex(pattern), `expected ${pattern} not to compile`).toBeNull();
    }
  });
});
