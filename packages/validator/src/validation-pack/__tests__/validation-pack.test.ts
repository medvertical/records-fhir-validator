import { DEFAULT_ENGINE_VALIDATION_SETTINGS_R4, type ValidationIssue } from '@records-fhir/validation-types';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { crc32 } from 'node:zlib';
import * as tar from 'tar';
import { afterEach, describe, expect, it } from 'vitest';
import { convertGematikRules } from '../../advisor/advisor-rules.js';
import { projectSemanticAspectResult, resolveSemanticAspectPlan } from '../../core/multi-aspect-profile-conformance.js';
import { RecordsValidator } from '../../core/validator-engine.js';
import { applyNumberSources, applyResourceRawFormat, extractNumberSources, extractResourceRawFormat, getResourceRawFormat, numberSource, recordNumberSource } from '../../input/fhir-xml-node-converter.js';
import { parseFhirJson, parseFhirXml } from '../../input/index.js';
import { readStablePackageFile } from '../../package/package-profile-patterns.js';
import { parseCompiledValidationPack, type CompiledValidationPack } from '../compiled-validation-pack-schema.js';
import { materializePackPackageView, storePackageArchive } from '../content-addressed-package-store.js';
import { compileGematikArchiveToPack, parseStrictYamlSubset } from '../gematik-refv-archive-compiler.js';
import { buildDependencyListPackagePins, buildRecordsConfigFromPack, evaluatePackWithOrSemantics } from '../minimal-zip-reader.js';
import { applyValidationPackIssuePolicies, checkAcceptedEncoding, evaluateSupportedProfilePolicy, matchesPackSelector, resolveCandidateDependencyLists, resolveHapiMessageIdCodes } from '../validation-pack-routing.js';
import { createIsolatedSlicingValueSetLoader } from '../../validators/slicing-validator.js';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

function samplePack(overrides: Partial<CompiledValidationPack> = {}): CompiledValidationPack {
  return parseCompiledValidationPack({
    schemaVersion: '1.0',
    id: 'isik5',
    version: '1.0.4',
    sourceFormat: 'gematik-refv-v2',
    sourceSha256: SHA_A,
    fhirVersion: 'R4',
    timeZone: 'Europe/Berlin',
    packageRefs: [
      { id: 'de.gematik.isik', version: '5.1.3', sha256: SHA_A, source: 'embedded-tgz' },
      { id: 'de.basisprofil.r4', version: '1.5.4', sha256: SHA_B, source: 'embedded-tgz' },
    ],
    dependencyLists: [
      {
        id: 'de.gematik.isik#5.1.3',
        rootPackage: 'de.gematik.isik#5.1.3',
        packages: [
          'de.gematik.isik#5.1.3',
          'de.basisprofil.r4#1.5.4',
          'hl7.terminology.r4#5.0.0',
          'hl7.terminology.r4#7.1.0',
        ],
        messageTransforms: [
          {
            severityLevelFrom: 'error',
            severityLevelTo: 'information',
            locatorString: 'urn:ihe:iti:xds:2017:mimeTypeSufficient',
            messageId: 'Terminology_TX_Confirm_4a',
          },
        ],
      },
    ],
    supportedProfiles: {},
    selector: { profilePrefixes: ['https://gematik.de/fhir/isik/'] },
    policy: {
      unknownProfilePolicy: 'allow-base-fallback',
      unknownExtensionPolicy: 'allow',
      ignoredCodeSystems: ['http://snomed.info/sct', 'http://loinc.org'],
      ignoredValueSets: ['https://gematik.de/fhir/isik/ValueSet/DiagnosesSCT'],
      messageTransforms: [],
    },
    profileVersionAliases: [],
    profileDependencyAliases: [],
    ...overrides,
  });
}

describe('validation-pack core semantics', () => {
  it('suppresses ignoredCodeSystems and ignoredValueSets in resultIssues while preserving evidenceIssues', () => {
    const pack = samplePack();
    const issues: ValidationIssue[] = [
      {
        severity: 'error',
        aspect: 'terminology',
        code: 'terminology-code-system-not-found',
        path: 'Condition.code.coding[0]',
        message: 'Unknown CodeSystem http://snomed.info/sct',
        details: { system: 'http://snomed.info/sct' },
      },
      {
        severity: 'error',
        aspect: 'terminology',
        code: 'terminology-valueset-not-found',
        path: 'Condition.code',
        message: 'ValueSet https://gematik.de/fhir/isik/ValueSet/DiagnosesSCT unavailable',
        details: { valueSet: 'https://gematik.de/fhir/isik/ValueSet/DiagnosesSCT|5.1.3' },
      },
      {
        severity: 'error',
        aspect: 'terminology',
        code: 'terminology-code-not-in-valueset',
        path: 'Patient.gender',
        message: 'Code invalid for administrative-gender',
        details: { system: 'http://hl7.org/fhir/administrative-gender' },
      },
    ];

    const governed = applyValidationPackIssuePolicies(issues, {
      packId: pack.id,
      packVersion: pack.version,
      policy: pack.policy,
      dependencyListTransforms: pack.dependencyLists[0].messageTransforms,
    });

    expect(governed.excludedCount).toBe(2);
    expect(governed.resultIssues).toHaveLength(1);
    expect(governed.resultIssues[0].path).toBe('Patient.gender');
    expect(governed.evidenceIssues).toHaveLength(3);
    expect(governed.evidenceIssues[0]).toMatchObject({
      disposition: 'suppressed',
      rawSeverity: 'error',
      advisoryApplications: [{ ruleId: 'pack:isik5:ignored-code-system', action: 'suppress' }],
    });
    expect(governed.evidenceIssues[1]).toMatchObject({
      disposition: 'suppressed',
      advisoryApplications: [{ ruleId: 'pack:isik5:ignored-value-set', action: 'suppress' }],
    });
  });

  it('downgrades non-modifier unknown extensions when unknownExtensionPolicy=allow and keeps modifierExtensions as error', () => {
    const pack = samplePack();
    const governed = applyValidationPackIssuePolicies([
      {
        severity: 'error',
        aspect: 'profile',
        code: 'profile-extension-not-found',
        path: 'Patient.extension[0]',
        message: 'Unknown extension',
        details: { extensionType: 'extension', url: 'https://example.org/ext' },
      },
      {
        severity: 'error',
        aspect: 'profile',
        code: 'profile-extension-not-found',
        path: 'Patient.modifierExtension[0]',
        message: 'Unknown modifier extension',
        details: { extensionType: 'modifierExtension', url: 'https://example.org/mod-ext' },
      },
    ], {
      packId: pack.id,
      packVersion: pack.version,
      policy: pack.policy,
    });

    expect(governed.resultIssues[0].severity).toBe('information');
    expect(governed.resultIssues[0].rawSeverity).toBe('error');
    expect(governed.resultIssues[1].severity).toBe('error');
  });

  it('applies HAPI messageId + locatorString + messageLocationRegex transforms accurately', () => {
    expect(resolveHapiMessageIdCodes('Terminology_TX_Confirm_4a')).toContain('terminology-code-not-in-valueset');
    const pack = samplePack();
    const governed = applyValidationPackIssuePolicies([
      {
        severity: 'error',
        aspect: 'terminology',
        code: 'terminology-code-not-in-valueset',
        path: 'DocumentReference.content[0].format',
        message: 'Code urn:ihe:iti:xds:2017:mimeTypeSufficient not found in ValueSet',
      },
    ], {
      packId: pack.id,
      packVersion: pack.version,
      policy: pack.policy,
      dependencyListTransforms: pack.dependencyLists[0].messageTransforms,
    });

    expect(governed.transformedCount).toBe(1);
    expect(governed.resultIssues[0].severity).toBe('information');

    const rules = convertGematikRules({
      configSpecVersion: '2.0',
      validationMessageTransformations: [{
        severityLevelFrom: 'error',
        severityLevelTo: 'information',
        locatorString: 'urn:ihe:iti:xds:2017:mimeTypeSufficient',
        messageId: 'Terminology_TX_Confirm_4a',
      }],
    });
    expect(rules[0].match.message).toBe('urn:ihe:iti:xds:2017:mimeTypeSufficient');
    expect(rules[0].match.code).toContain('terminology-code-not-in-valueset');
  });

  it('enforces supportedProfiles unsupported gate, acceptedEncodings, and multi-dependencyList OR semantics', async () => {
    const datedPack = samplePack({
      id: 'eau',
      version: '1.3',
      sourceFormat: 'gematik-refv-v1',
      dependencyLists: [
        { id: 'eau-a', packages: ['kbv.ita.eau#1.1.1'], validFrom: '2024-01-01', validTill: '2025-12-31', messageTransforms: [] },
        { id: 'eau-b', packages: ['kbv.ita.eau#1.2.0'], validFrom: '2024-06-01', validTill: '2026-12-31', messageTransforms: [] },
      ],
      supportedProfiles: {
        'https://fhir.kbv.de/StructureDefinition/KBV_PR_EAU_Composition': {
          profileVersions: {
            '1.1': {
              dependencyLists: ['eau-a', 'eau-b'],
              creationDateLocator: 'date',
            },
          },
        },
      },
      policy: {
        unknownProfilePolicy: 'unsupported',
        unknownExtensionPolicy: 'error',
        ignoredCodeSystems: [],
        ignoredValueSets: [],
        acceptedEncodings: ['xml'],
        messageTransforms: [],
      },
    });

    const unsupported = evaluateSupportedProfilePolicy(
      { resourceType: 'Patient', meta: { profile: ['https://example.org/unknown'] } },
      'https://example.org/unknown',
      { packId: datedPack.id, packVersion: datedPack.version, policy: datedPack.policy, supportedProfiles: datedPack.supportedProfiles },
    );
    expect(unsupported?.code).toBe('validation-pack-unsupported-profile');
    expect(unsupported?.details).toMatchObject({ state: 'unsupported' });

    const encodingIssue = checkAcceptedEncoding('json', {
      packId: datedPack.id,
      packVersion: datedPack.version,
      policy: datedPack.policy,
    }, 'Composition');
    expect(encodingIssue?.code).toBe('validation-pack-encoding-not-accepted');

    const composition = {
      resourceType: 'Composition',
      meta: { profile: ['https://fhir.kbv.de/StructureDefinition/KBV_PR_EAU_Composition|1.1.0'] },
      date: '2025-02-01',
    };
    const resolved = resolveCandidateDependencyLists(datedPack, composition);
    expect(resolved.status).toBe('matched');
    expect(resolved.dependencyLists.map(d => d.id)).toEqual(['eau-a', 'eau-b']);

    // OR semantics: first candidate fails, second passes -> overall valid!
    const outcome = await evaluatePackWithOrSemantics(datedPack, composition, async dep => ({
      isValid: dep.id === 'eau-b',
      aspects: [],
    }));
    expect(outcome.selectedDependencyListId).toBe('eau-b');
    expect(outcome.attemptedDependencyListIds).toEqual(['eau-a', 'eau-b']);
    expect(outcome.result?.isValid).toBe(true);

    expect(matchesPackSelector(datedPack.selector, datedPack.supportedProfiles, composition)).toBe(true);
  });

  it('pins single-version dependencies while keeping multi-version packages unpinned for CanonicalPinStore', () => {
    const pack = samplePack();
    const pins = buildDependencyListPackagePins(pack.dependencyLists[0]);
    expect(pins.packageVersionPins).toEqual({
      'de.gematik.isik': '5.1.3',
      'de.basisprofil.r4': '1.5.4',
    });
    expect(pins.profileRootPackagePins).toEqual(['de.gematik.isik']);
    expect(pins.multiVersionPackages).toEqual(['hl7.terminology.r4']);

    const isolatedConfig = buildRecordsConfigFromPack(pack, { packageViewDir: '/tmp/view', bundledProfilesPath: null });
    expect(isolatedConfig.packageCachePath).toBe('/tmp/view');
    expect(isolatedConfig.terminologyPackageDirectories).toEqual(['/tmp/view']);
    expect(isolatedConfig.validationPackPolicy?.packId).toBe('isik5');

    const defaultConfig = buildRecordsConfigFromPack(pack, { packageViewDir: '/tmp/view' });
    expect(defaultConfig.terminologyPackageDirectories).toEqual(['/tmp/view']);

    const noProfileResolved = resolveCandidateDependencyLists(pack, { resourceType: 'Patient' });
    expect(noProfileResolved.status).toBe('matched');

    const v2GematikUnknown = samplePack({
      sourceFormat: 'gematik-refv-v2',
      supportedProfiles: {
        'https://gematik.de/fhir/epa/StructureDefinition/epa-auditevent': {
          profileVersions: { '1.3.2': { dependencyLists: ['de.gematik.isik#5.1.3'] }, '0.0.0': { dependencyLists: ['de.gematik.isik#5.1.3'] } },
        },
      },
      policy: {
        unknownProfilePolicy: 'allow-base-fallback',
        unknownExtensionPolicy: 'allow',
        ignoredCodeSystems: [],
        ignoredValueSets: [],
        messageTransforms: [],
      },
    });
    expect(resolveCandidateDependencyLists(v2GematikUnknown, {
      resourceType: 'Organization',
      meta: { profile: ['https://gematik.de/fhir/ti/StructureDefinition/ti-organization|1.1.1'] },
    }).status).toBe('unsupported');
  });

  it('stores distinct builds of the same package#version in CAS without collision and passes readStablePackageFile', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'records-cas-test-'));
    tempDirs.push(root);
    const srcA = path.join(root, 'src-a');
    const srcB = path.join(root, 'src-b');
    const storeRoot = path.join(root, 'cas');

    await mkdtemp(path.join(root, 'tmp-'));
    const buildTgz = async (dir: string, content: string): Promise<Buffer> => {
      const pkgDir = path.join(dir, 'package');
      await rm(dir, { recursive: true, force: true });
      const { mkdir } = await import('node:fs/promises');
      await mkdir(pkgDir, { recursive: true });
      await writeFile(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'de.test.pkg', version: '1.0.0' }));
      await writeFile(path.join(pkgDir, 'StructureDefinition-test.json'), content);
      const tgzPath = `${dir}.tgz`;
      await tar.create({ gzip: true, cwd: dir, file: tgzPath }, ['package']);
      const { readFile } = await import('node:fs/promises');
      return readFile(tgzPath);
    };

    const tgzSimplifier = await buildTgz(srcA, JSON.stringify({ resourceType: 'StructureDefinition', id: 'simplifier-diff' }));
    const tgzGematik = await buildTgz(srcB, JSON.stringify({ resourceType: 'StructureDefinition', id: 'gematik-snapshot' }));
    expect(createHash('sha256').update(tgzSimplifier).digest('hex'))
      .not.toBe(createHash('sha256').update(tgzGematik).digest('hex'));

    const storedSimplifier = await storePackageArchive({
      storeRoot, id: 'de.test.pkg', version: '1.0.0', tgzBytes: tgzSimplifier,
    });
    const storedGematik = await storePackageArchive({
      storeRoot, id: 'de.test.pkg', version: '1.0.0', tgzBytes: tgzGematik,
    });
    expect(storedSimplifier.sha256).not.toBe(storedGematik.sha256);

    const viewGematik = await materializePackPackageView({
      storeRoot,
      packId: 'isik5',
      packages: [{ id: 'de.test.pkg', version: '1.0.0', sha256: storedGematik.sha256 }],
    });
    const read = await readStablePackageFile(
      path.join(viewGematik.viewDir, 'de.test.pkg#1.0.0', 'package'),
      'StructureDefinition-test.json',
      1024 * 1024,
    );
    expect(read.status).toBe('read');
    if (read.status === 'read') {
      expect(JSON.parse(read.bytes.toString('utf8')).id).toBe('gematik-snapshot');
    }
  });

  it('keeps aspect valid when pack policy intentionally excludes an unverified external CodeSystem and preserves lexical decimals across structuredClone', () => {
    const pack = samplePack({ policy: { ...samplePack().policy, requireDeclaredProfile: true } });
    const missingProfile = evaluateSupportedProfilePolicy(
      { resourceType: 'Binary' },
      'http://hl7.org/fhir/StructureDefinition/Binary',
      { packId: pack.id, packVersion: pack.version, policy: pack.policy },
    );
    expect(missingProfile?.code).toBe('validation-pack-profile-required');
    expect(missingProfile?.details).toMatchObject({ state: 'incomplete' });

    const governed = applyValidationPackIssuePolicies([{
      severity: 'error',
      aspect: 'terminology',
      code: 'terminology-code-system-not-found',
      path: 'Condition.code.coding[0]',
      message: 'Unknown system http://snomed.info/sct',
      details: { system: 'http://snomed.info/sct', validationComplete: false },
    }], {
      packId: pack.id,
      packVersion: pack.version,
      policy: pack.policy,
    });
    const projected = projectSemanticAspectResult({
      isValid: true,
      aspects: [{
        aspect: 'terminology',
        issues: governed.resultIssues,
        evidenceIssues: governed.evidenceIssues,
        validationTime: 1,
        isValid: true,
      }],
    }, resolveSemanticAspectPlan(['terminology']));
    expect(projected.isValid).toBe(true);
    expect(projected.aspects[0].isValid).toBe(true);
    expect(projected.aspects[0].evidenceIssues?.[0].disposition).toBe('suppressed');

    const extGoverned = applyValidationPackIssuePolicies([{
      severity: 'error',
      aspect: 'profile',
      code: 'profile-extension-not-found',
      path: 'Condition.extension[0]',
      message: 'Unknown extension',
      details: { extensionType: 'extension', validationComplete: false },
    }], { packId: pack.id, packVersion: pack.version, policy: pack.policy });
    const extProjected = projectSemanticAspectResult({
      isValid: true,
      aspects: [{
        aspect: 'profile',
        issues: extGoverned.resultIssues,
        evidenceIssues: extGoverned.evidenceIssues,
        validationTime: 1,
        isValid: true,
      }],
    }, resolveSemanticAspectPlan(['profile']));
    expect(extProjected.isValid).toBe(true);
    expect(extProjected.aspects[0].issues[0].severity).toBe('information');

    // G3: Lexical decimals survive structuredClone (MessagePort boundary)
    const original = { resourceType: 'Observation', valueQuantity: { value: 10 } };
    recordNumberSource(original.valueQuantity, 'value', '10.00', 10);
    const extracted = extractNumberSources(original);
    const cloned = structuredClone(original);
    expect(numberSource(cloned.valueQuantity, 'value', 10)).toBeUndefined();
    applyNumberSources(cloned, extracted);
    expect(numberSource(cloned.valueQuantity, 'value', 10)).toBe('10.00');
  });

  it('synthesizes .index.json for non-prefixed ValueSets, resolves them in SlicingValidator isolated views, and suppresses example URLs when allowExampleUrls is enabled', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'records-cas-index-test-'));
    tempDirs.push(root);
    const src = path.join(root, 'src');
    const pkgDir = path.join(src, 'package');
    const { mkdir, readFile } = await import('node:fs/promises');
    await mkdir(pkgDir, { recursive: true });
    await writeFile(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'de.ihe-d.terminology', version: '3.0.1' }));
    await writeFile(
      path.join(pkgDir, 'IHEXDSpracticeSettingCode.json'),
      JSON.stringify({
        resourceType: 'ValueSet',
        id: 'IHEXDSpracticeSettingCode',
        url: 'http://ihe-d.de/ValueSets/IHEXDSpracticeSettingCode',
        version: '3.0.1',
        status: 'active',
        compose: {
          include: [{ system: 'http://ihe-d.de/CodeSystems/Fachrichtungen', concept: [{ code: 'ALLG', display: 'Allgemeinmedizin' }] }],
        },
      }),
    );
    const tgzPath = path.join(root, 'ihe.tgz');
    await tar.create({ gzip: true, cwd: src, file: tgzPath }, ['package']);
    const storeRoot = path.join(root, 'cas');
    const stored = await storePackageArchive({
      storeRoot,
      id: 'de.ihe-d.terminology',
      version: '3.0.1',
      tgzBytes: await readFile(tgzPath),
    });

    const indexJson = JSON.parse(await readFile(path.join(stored.packageDir, '.index.json'), 'utf8')) as {
      files: Array<{ filename: string; resourceType: string; url?: string }>;
    };
    expect(indexJson.files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          filename: 'IHEXDSpracticeSettingCode.json',
          resourceType: 'ValueSet',
          url: 'http://ihe-d.de/ValueSets/IHEXDSpracticeSettingCode',
        }),
      ]),
    );

    const view = await materializePackPackageView({
      storeRoot,
      packId: 'isik5',
      packages: [{ id: 'de.ihe-d.terminology', version: '3.0.1', sha256: stored.sha256 }],
    });
    const loader = createIsolatedSlicingValueSetLoader([view.viewDir]);
    const loadedCodes = await loader.loadValueSet('http://ihe-d.de/ValueSets/IHEXDSpracticeSettingCode');
    expect(loadedCodes).toEqual(expect.arrayContaining(['http://ihe-d.de/CodeSystems/Fachrichtungen|ALLG', 'ALLG']));

    const exampleUrlPack = samplePack({
      policy: { ...samplePack().policy, allowExampleUrls: true },
    });
    const suppressed = applyValidationPackIssuePolicies([{
      severity: 'error',
      aspect: 'structural',
      code: 'structural-example-url',
      path: 'Patient.identifier[0].system',
      message: 'Example URL https://example.org/fhir/sid/pid is not allowed',
    }], {
      packId: exampleUrlPack.id,
      packVersion: exampleUrlPack.version,
      policy: exampleUrlPack.policy,
    });
    expect(suppressed.resultIssues).toEqual([]);
    expect(suppressed.evidenceIssues).toHaveLength(1);
    expect(suppressed.evidenceIssues[0].disposition).toBe('suppressed');
  });

  it('matches info issues against information messageTransforms after strictness downgrade', () => {
    const pack = samplePack({
      policy: {
        ...samplePack().policy,
        messageTransforms: [{
          severityLevelFrom: 'information',
          severityLevelTo: 'ignore',
          locatorString: 'Strictness downgraded hint',
        }],
      },
    });

    const governed = applyValidationPackIssuePolicies([{
      severity: 'info',
      aspect: 'terminology',
      code: 'terminology-hint',
      path: 'Patient.gender',
      message: 'Strictness downgraded hint',
    }], {
      packId: pack.id,
      packVersion: pack.version,
      policy: pack.policy,
    });

    expect(governed.excludedCount).toBe(1);
    expect(governed.resultIssues).toHaveLength(0);
    expect(governed.evidenceIssues[0].disposition).toBe('suppressed');
  });

  it('tracks rawFormat across JSON/XML parsing and structuredClone, and enforces acceptedEncodings in both single and multi-aspect validation', async () => {
    const jsonParsed = parseFhirJson('{"resourceType":"Patient","id":"p1"}').resources[0];
    const xmlParsed = parseFhirXml('<Patient xmlns="http://hl7.org/fhir"><id value="p1"/></Patient>').resources[0];

    expect(getResourceRawFormat(jsonParsed)).toBe('json');
    expect(getResourceRawFormat(xmlParsed)).toBe('xml');

    const clonedXml = structuredClone(xmlParsed);
    expect(getResourceRawFormat(clonedXml)).toBeUndefined();
    applyResourceRawFormat(clonedXml, extractResourceRawFormat(xmlParsed));
    expect(getResourceRawFormat(clonedXml)).toBe('xml');

    const xmlOnlyPack = samplePack({
      id: 'eau',
      supportedProfiles: {},
      policy: {
        ...samplePack().policy,
        unknownProfilePolicy: 'allow-base-fallback',
        requireDeclaredProfile: false,
        acceptedEncodings: ['xml'],
      },
    });
    const validator = new RecordsValidator(buildRecordsConfigFromPack(xmlOnlyPack));

    const singleJsonIssues = await validator.validate(jsonParsed, undefined, 'R4');
    expect(singleJsonIssues.some(issue => issue.code === 'validation-pack-encoding-not-accepted')).toBe(true);

    const aspectJsonResult = await validator.validateAspects(jsonParsed, {
      fhirVersion: 'R4',
      aspects: ['structural', 'profile', 'terminology', 'invariant', 'reference', 'metadata'],
      settings: DEFAULT_ENGINE_VALIDATION_SETTINGS_R4,
    });
    expect(aspectJsonResult.isValid).toBe(false);
    expect(aspectJsonResult.aspects).toHaveLength(6);
    expect(aspectJsonResult.aspects[0].issues.some(issue => issue.code === 'validation-pack-encoding-not-accepted')).toBe(true);

    const aspectXmlResult = await validator.validateAspects(clonedXml, {
      fhirVersion: 'R4',
      aspects: ['structural'],
      settings: DEFAULT_ENGINE_VALIDATION_SETTINGS_R4,
    });
    expect(aspectXmlResult.aspects[0].issues.some(issue => issue.code === 'validation-pack-encoding-not-accepted')).toBe(false);
  });
});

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
    local.writeUInt16LE(0, 8);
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
    central.writeUInt16LE(0, 10);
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

async function createMinimalRefvTgz(
  workDir: string,
  name: string,
  version: string,
  canonical: string,
  sdUrl: string,
): Promise<Uint8Array> {
  const src = path.join(workDir, `src-${name}-${version}`);
  const pkgDir = path.join(src, 'package');
  await mkdir(pkgDir, { recursive: true });
  await writeFile(path.join(pkgDir, 'package.json'), JSON.stringify({ name, version, canonical }));
  await writeFile(path.join(pkgDir, '.index.json'), JSON.stringify({
    'index-version': 1,
    files: [
      { filename: 'StructureDefinition-sample.json', resourceType: 'StructureDefinition', id: 'sample', url: sdUrl, version },
      { filename: 'StructureDefinition-ext.json', resourceType: 'StructureDefinition', id: 'ext', url: `${canonical}/StructureDefinition/SampleExt`, version },
    ],
  }));
  await writeFile(path.join(pkgDir, 'StructureDefinition-sample.json'), JSON.stringify({
    resourceType: 'StructureDefinition',
    id: 'sample',
    url: sdUrl,
    version,
    type: 'Patient',
    kind: 'resource',
    abstract: false,
  }));
  await writeFile(path.join(pkgDir, 'StructureDefinition-ext.json'), JSON.stringify({
    resourceType: 'StructureDefinition',
    id: 'ext',
    url: `${canonical}/StructureDefinition/SampleExt`,
    version,
    type: 'Extension',
    kind: 'complex-type',
    abstract: false,
  }));
  const tgzPath = path.join(workDir, `${name}-${version}.tgz`);
  await tar.create({ gzip: true, cwd: src, file: tgzPath }, ['package']);
  return new Uint8Array(await readFile(tgzPath));
}

describe('gematik RefV zero-dependency YAML subset & archive compiler', () => {
  it('parses Jackson indentless sequences, multiline backslash strings, block scalars, and rejects unsafe YAML constructs without leaking PHI', () => {
    const parsed = parseStrictYamlSubset(`---
# Comment header
version: '1.0'
description: "Referenzvalidator-Plugin für 'Elektronische Rezept\\
  \\ - Erweiterung (ePA-EU)'"
folded: >-
  First folded line
  second folded line.
literal: |-
  line-a
  line-b
flow: { enabled: true, tags: ["xml", 'json'] }
validation:
  dependencyLists:
  - fhirPackage: de.gematik.isik#5.1.3 # inline comment after package identity
    dependencies:
    - "de.basisprofil.r4#1.5.4"
...
`) as Record<string, unknown>;

    expect(parsed).toMatchObject({
      version: '1.0',
      description: "Referenzvalidator-Plugin für 'Elektronische Rezept - Erweiterung (ePA-EU)'",
      folded: 'First folded line second folded line.',
      literal: 'line-a\nline-b',
      flow: { enabled: true, tags: ['xml', 'json'] },
      validation: {
        dependencyLists: [{
          fhirPackage: 'de.gematik.isik#5.1.3',
          dependencies: ['de.basisprofil.r4#1.5.4'],
        }],
      },
    });

    expect(() => parseStrictYamlSubset('__proto__:\n  polluted: true')).toThrow(/Unsafe mapping key/);
    expect(() => parseStrictYamlSubset('constructor:\n  prototype: {}')).toThrow(/Unsafe mapping key/);
    expect(() => parseStrictYamlSubset('{"__proto__":{"polluted":true}}')).toThrow(/Unsafe mapping key/);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(() => parseStrictYamlSubset('{"constructor":{"polluted":true}}')).toThrow(/Unsafe mapping key/);
    expect(() => parseStrictYamlSubset('evil: !!js/function "() => 1"')).toThrow(/Unsupported YAML tag/);
    expect(() => parseStrictYamlSubset('base: &a\n  x: 1\nref: *a')).toThrow(/Unsupported YAML anchor or alias/);

    const phi = 'KVNR-X123456789-Erika-Musterfrau';
    try {
      parseStrictYamlSubset(`patientName: "${phi}\n  unterminated`, { label: 'advisor file' });
      expect.unreachable('Expected unterminated string error');
    } catch (err) {
      expect(String(err)).not.toContain(phi);
    }
  });

  it('compiles gematik RefV v1, v2, and v3 archives and honors profileValidityPeriodCheckStrategy=IGNORE', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'records-refv-compiler-'));
    tempDirs.push(root);

    // v1 JAR module with supportedProfiles + minor-version alias (1.2 -> 1.2.1)
    const eauTgz = await createMinimalRefvTgz(
      root,
      'kbv.ita.eau',
      '1.2.1',
      'https://fhir.kbv.de',
      'https://fhir.kbv.de/StructureDefinition/KBV_PR_EAU_Bundle',
    );
    const v1JarPath = path.join(root, 'referencevalidator-cli.jar');
    await writeFile(v1JarPath, buildStoredZip({
      'eau/config.yaml': new TextEncoder().encode(`
id: "eau"
version: "1.3"
errorOnUnknownProfile: "true"
anyExtensionsAllowed: "false"
acceptedEncodings:
  - "xml"
ucumValidationSeverityLevel: "WARNING"
dependencyLists:
  kbv.ita.eau.1.2.1:
    packages:
      - "kbv.ita.eau-1.2.1.tgz"
    validFrom: "2026-01-01"
    validTill: "2026-12-31"
supportedProfiles:
  "https://fhir.kbv.de/StructureDefinition/KBV_PR_EAU_Bundle":
    profileVersions:
      "1.2":
        dependencyLists:
          - "kbv.ita.eau.1.2.1"
        creationDateLocator: "timestamp.toString().substring(0, 10)"
`),
      'eau/package/kbv.ita.eau-1.2.1.tgz': eauTgz,
    }));

    const v1Compiled = await compileGematikArchiveToPack({
      archivePath: v1JarPath,
      modulePrefix: 'eau',
      storeRoot: path.join(root, 'cas-v1'),
    });
    expect(v1Compiled.pack.sourceFormat).toBe('gematik-refv-v1');
    expect(v1Compiled.pack.policy.acceptedEncodings).toEqual(['xml']);
    expect(v1Compiled.pack.policy.ucumValidationSeverityLevel).toBe('warning');
    expect(v1Compiled.pack.profileVersionAliases).toEqual([{
      requested: 'https://fhir.kbv.de/StructureDefinition/KBV_PR_EAU_Bundle|1.2',
      resolved: 'https://fhir.kbv.de/StructureDefinition/KBV_PR_EAU_Bundle|1.2.1',
      packageId: 'kbv.ita.eau#1.2.1',
      fhirVersion: 'R4',
      reason: 'gematik-refv-supported-profile-minor-version',
    }]);

    // v2 & v3 plugin .zip with profileValidityPeriodCheckStrategy: IGNORE
    const isikTgz = await createMinimalRefvTgz(
      root,
      'de.gematik.isik',
      '5.1.3',
      'https://gematik.de/fhir/isik',
      'https://gematik.de/fhir/isik/StructureDefinition/ISiKPatient',
    );
    const v3ZipPath = path.join(root, 'isik5-v3.zip');
    await writeFile(v3ZipPath, buildStoredZip({
      'config.yaml': new TextEncoder().encode(`---
configSpecVersion: "3.0"
id: "isik5-v3"
version: "2.0.0"
validationOptions:
  validationMessagesFilterStrategy: "KEEP_ALL"
  profileValidityPeriodCheckStrategy: "IGNORE"
  messageTransformations:
    - severityLevelFrom: "error"
      severityLevelTo: "information"
      locatorString: "urn:ihe:iti:xds:2017:mimeTypeSufficient"
      messageId: "Terminology_TX_Confirm_4a"
dependencyLists:
- fhirPackage: "de.gematik.isik-5.1.3.tgz"
  validFrom: "2025-01-01"
  validTill: "2025-12-31"
`),
      'package/de.gematik.isik-5.1.3.tgz': isikTgz,
    }));

    const v3Compiled = await compileGematikArchiveToPack({
      archivePath: v3ZipPath,
      storeRoot: path.join(root, 'cas-v3'),
    });
    expect(v3Compiled.pack.sourceFormat).toBe('gematik-refv-v3');
    expect(v3Compiled.pack.policy.profileValidityPeriodCheckStrategy).toBe('ignore');
    expect(Object.keys(v3Compiled.pack.supportedProfiles)).toEqual([
      'https://gematik.de/fhir/isik/StructureDefinition/ISiKPatient',
    ]);
    expect(v3Compiled.view?.packageCount).toBe(1);

    // Even with a validationDateOverride far outside 2025, IGNORE bypasses validFrom/validTill rejection
    const patient = {
      resourceType: 'Patient',
      meta: { profile: ['https://gematik.de/fhir/isik/StructureDefinition/ISiKPatient|5.1.3'] },
    };
    const routed = resolveCandidateDependencyLists(v3Compiled.pack, patient, {
      validationDateOverride: '2029-06-01',
    });
    expect(routed.status).toBe('matched');
    expect(routed.dependencyLists).toHaveLength(1);
  });

  it('compiles gematik erp-eu style v2 plugin archives with multi-version tarballs and snapshot suffixes', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'records-erpeu-v2-'));
    tempDirs.push(root);

    const erpEuTgz = await createMinimalRefvTgz(
      root,
      'de.gematik.erezept-eu.r4',
      '1.0.1',
      'https://gematik.de/fhir/erp-eu',
      'https://gematik.de/fhir/erp-eu/StructureDefinition/GEM_ERPEU_PR_Consent',
    );
    const ti111 = await createMinimalRefvTgz(
      root,
      'de.gematik.ti',
      '1.1.1',
      'https://gematik.de/fhir/ti',
      'https://gematik.de/fhir/ti/StructureDefinition/ti-organization',
    );
    const ti120 = await createMinimalRefvTgz(
      root,
      'de.gematik.ti',
      '1.2.0',
      'https://gematik.de/fhir/ti',
      'https://gematik.de/fhir/ti/StructureDefinition/ti-organization',
    );
    const xverSnap = await createMinimalRefvTgz(
      root,
      'hl7.fhir.uv.xver-r5.r4',
      '0.0.1-snapshot-2',
      'http://hl7.org/fhir/5.0',
      'http://hl7.org/fhir/5.0/StructureDefinition/extension-Encounter.plannedStartDate',
    );

    const erpEuZip = path.join(root, 'erp-eu-1.0.1.zip');
    await writeFile(erpEuZip, buildStoredZip({
      'config.yaml': new TextEncoder().encode(`---
configSpecVersion: "2.0"
id: "erp-eu"
version: "1.0.1"
author: "gematik GmbH"
description: "Referenzvalidator-Plugin für die Spezifikation 'Elektronische Rezept\\
  \\ - Erweiterung für die Europäische Union (ePA-EU)'"
specUrl: "https://gemspec.gematik.de/docs/gemSpec/gemSpec_FD_eRp/latest/"
validation:
  dependencyLists:
  - fhirPackage: "de.gematik.erezept-eu.r4-1.0.1.tgz"
    dependencies:
    - "de.gematik.ti-1.1.1.tgz"
    - "de.gematik.ti-1.2.0.tgz"
    - "hl7.fhir.uv.xver-r5.r4-0.0.1-snapshot-2.tgz"
  errorOnUnknownProfile: "false"
  anyExtensionsAllowed: "true"
`),
      'package/de.gematik.erezept-eu.r4-1.0.1.tgz': erpEuTgz,
      'package/de.gematik.ti-1.1.1.tgz': ti111,
      'package/de.gematik.ti-1.2.0.tgz': ti120,
      'package/hl7.fhir.uv.xver-r5.r4-0.0.1-snapshot-2.tgz': xverSnap,
    }));

    const compiled = await compileGematikArchiveToPack({
      archivePath: erpEuZip,
      storeRoot: path.join(root, 'cas'),
    });
    expect(compiled.pack.id).toBe('erp-eu');
    expect(compiled.pack.sourceFormat).toBe('gematik-refv-v2');
    expect(compiled.pack.description).toBe(
      "Referenzvalidator-Plugin für die Spezifikation 'Elektronische Rezept - Erweiterung für die Europäische Union (ePA-EU)'",
    );
    expect(compiled.pack.packageRefs).toHaveLength(4);
    expect(compiled.pack.dependencyLists[0].packages).toEqual([
      'de.gematik.erezept-eu.r4#1.0.1',
      'de.gematik.ti#1.1.1',
      'de.gematik.ti#1.2.0',
      'hl7.fhir.uv.xver-r5.r4#0.0.1-snapshot-2',
    ]);
    const pins = buildDependencyListPackagePins(compiled.pack.dependencyLists[0]);
    expect(pins.multiVersionPackages).toEqual(['de.gematik.ti']);
    expect(pins.packageVersionPins['hl7.fhir.uv.xver-r5.r4']).toBe('0.0.1-snapshot-2');
    expect(compiled.view?.viewDir).toBeTruthy();
  });
});
