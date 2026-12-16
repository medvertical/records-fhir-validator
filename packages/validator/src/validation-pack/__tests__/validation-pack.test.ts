import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import * as tar from 'tar';
import { afterEach, describe, expect, it } from 'vitest';
import type { ValidationIssue } from '@records-fhir/validation-types';
import { DEFAULT_ENGINE_VALIDATION_SETTINGS_R4 } from '@records-fhir/validation-types';
import { convertGematikRules } from '../../advisor/advisor-rules.js';
import { readStablePackageFile } from '../../package/package-file-read-authority.js';
import { parseCompiledValidationPack, type CompiledValidationPack } from '../compiled-validation-pack-schema.js';
import {
  buildDependencyListPackagePins,
  buildRecordsConfigFromPack,
  evaluatePackWithOrSemantics,
} from '../compiled-pack-runtime-config.js';
import { materializePackPackageView, storePackageArchive } from '../content-addressed-package-store.js';
import { resolveHapiMessageIdCodes } from '../hapi-message-id-map.js';
import { applyValidationPackIssuePolicies, checkAcceptedEncoding } from '../validation-pack-policy.js';
import {
  evaluateSupportedProfilePolicy,
  matchesPackSelector,
  resolveCandidateDependencyLists,
} from '../validation-pack-routing.js';
import { projectSemanticAspectResult, resolveSemanticAspectPlan } from '../../core/semantic-aspect-plan.js';
import { RecordsValidator } from '../../core/validator-engine.js';
import { parseFhirJson, parseFhirXml } from '../../input/index.js';
import { applyNumberSources, extractNumberSources, numberSource, recordNumberSource } from '../../input/number-source.js';
import { applyResourceRawFormat, extractResourceRawFormat, getResourceRawFormat } from '../../input/raw-format.js';
import { createIsolatedSlicingValueSetLoader } from '../../validators/slicing-valueset-loader.js';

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
