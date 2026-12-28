import type { ValidationIssue } from '@records-fhir/validation-types';
import { zipSync } from 'fflate';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as tar from 'tar';
import { afterEach, describe, expect, it } from 'vitest';
import { applyAdvisorRules } from '../advisor/advisor-rules.js';
import {
  BUILT_IN_ADVISOR_PRESET_NAMES,
  MII_KDS_ADVISOR_PRESET,
  resolveBuiltInAdvisorPreset,
} from '../advisor/presets/mii-kds.js';
import type { StructureDefinition } from '../core/structure-definition-types.js';
import { RecordsValidator } from '../core/validator-engine.js';
import { parseFhirXml } from '../input/index.js';
import {
  parseCompiledValidationPack,
  type CompiledValidationPack,
} from '../validation-pack/compiled-validation-pack-schema.js';
import {
  compileGematikJarModuleToPack,
  parsePackArchiveSpecifier,
} from '../validation-pack/gematik-refv-archive-compiler.js';
import { resolveCandidateDependencyLists } from '../validation-pack/validation-pack-routing.js';
import {
  DE_ARGE_IKNR_SYSTEM,
  DE_GKV_KVNR_SYSTEM,
  DE_KBV_BSNR_SYSTEM,
  DE_PKV_KVNR_SYSTEM,
  hasInvalidBsnrFormat,
  validateDachIdentifier,
  validateDachIdentifierCheckDigit,
  validateKvnrAssignerIdentifierSystem,
} from '../validators/dach-identifier-validator.js';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

function buildAbdaKbvErpPack(): CompiledValidationPack {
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
      { id: 'kbv.ita.erp', version: '1.4.3', sha256: SHA_A, source: 'embedded-tgz' },
      { id: 'kbv.ita.erp', version: '1.4.4', sha256: SHA_B, source: 'embedded-tgz' },
    ],
    dependencyLists: [
      {
        id: 'de.abda.erezeptabgabedaten#1.5.0',
        rootPackage: 'de.abda.erezeptabgabedaten#1.5.0',
        packages: ['de.abda.erezeptabgabedaten#1.5.0'],
        validFrom: '2026-07-01',
        validTill: '2027-12-31',
        messageTransforms: [],
      },
      {
        id: 'kbv.ita.erp#1.4.3',
        rootPackage: 'kbv.ita.erp#1.4.3',
        packages: ['kbv.ita.erp#1.4.3'],
        validFrom: '2026-07-01',
        validTill: '2027-01-14',
        messageTransforms: [],
      },
      {
        id: 'kbv.ita.erp#1.4.4',
        rootPackage: 'kbv.ita.erp#1.4.4',
        packages: ['kbv.ita.erp#1.4.4'],
        validFrom: '2027-01-15',
        validTill: '2027-12-31',
        messageTransforms: [],
      },
    ],
    supportedProfiles: {
      'http://fhir.abda.de/eRezeptAbgabedaten/StructureDefinition/DAV-PR-ERP-AbgabedatenBundle': {
        profileVersions: {
          '1.5': {
            dependencyLists: ['de.abda.erezeptabgabedaten#1.5.0'],
            creationDateLocator: "Bundle.entry.resource.where(meta.profile.contains('DAV-PR-ERP-Abgabeinformationen')).whenHandedOver",
            dateScope: 'enclosing-bundle',
          },
        },
      },
      'http://fhir.abda.de/eRezeptAbgabedaten/StructureDefinition/DAV-PR-ERP-AbgabedatenComposition': {
        profileVersions: {
          '1.5': {
            dependencyLists: ['de.abda.erezeptabgabedaten#1.5.0'],
            creationDateLocator: "Bundle.entry.resource.where(meta.profile.contains('DAV-PR-ERP-Abgabeinformationen')).whenHandedOver",
            dateScope: 'enclosing-bundle',
          },
        },
      },
      'https://fhir.kbv.de/StructureDefinition/KBV_PR_ERP_Bundle': {
        profileVersions: {
          '1.4': {
            dependencyLists: ['kbv.ita.erp#1.4.3', 'kbv.ita.erp#1.4.4'],
            creationDateLocator: 'Bundle.entry.resource.ofType(MedicationRequest).authoredOn',
            dateScope: 'enclosing-bundle',
          },
        },
      },
      'https://fhir.kbv.de/StructureDefinition/KBV_PR_ERP_Composition': {
        profileVersions: {
          '1.4': {
            dependencyLists: ['kbv.ita.erp#1.4.3', 'kbv.ita.erp#1.4.4'],
            creationDateLocator: 'Bundle.entry.resource.ofType(MedicationRequest).authoredOn',
            dateScope: 'enclosing-bundle',
          },
        },
      },
    },
    selector: {
      profilePrefixes: [
        'http://fhir.abda.de/eRezeptAbgabedaten/',
        'https://fhir.kbv.de/StructureDefinition/KBV_PR_ERP_',
      ],
    },
    policy: {
      unknownProfilePolicy: 'unsupported',
      unknownExtensionPolicy: 'error',
      requireDeclaredProfile: true,
      allowExampleUrls: true,
      ignoredCodeSystems: [],
      ignoredValueSets: [],
      acceptedEncodings: ['xml'],
      messageTransforms: [],
    },
    profileVersionAliases: [],
    profileDependencyAliases: [],
  });
}

function buildSyntheticDav150Xml(whenHandedOver: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<Bundle xmlns="http://hl7.org/fhir">
  <id value="dav-erp-150-test"/>
  <meta>
    <profile value="http://fhir.abda.de/eRezeptAbgabedaten/StructureDefinition/DAV-PR-ERP-AbgabedatenBundle|1.5.0"/>
  </meta>
  <identifier>
    <system value="https://gematik.de/fhir/erp/NamingSystem/GEM_ERP_NS_PrescriptionId"/>
    <value value="160.000.033.491.280.78"/>
  </identifier>
  <type value="document"/>
  <timestamp value="${whenHandedOver}T10:15:00+01:00"/>
  <entry>
    <fullUrl value="urn:uuid:11111111-1111-4111-8111-111111111111"/>
    <resource>
      <Composition>
        <id value="11111111-1111-4111-8111-111111111111"/>
        <meta>
          <profile value="http://fhir.abda.de/eRezeptAbgabedaten/StructureDefinition/DAV-PR-ERP-AbgabedatenComposition|1.5.0"/>
        </meta>
        <status value="final"/>
        <type><coding><system value="http://fhir.abda.de/eRezeptAbgabedaten/CodeSystem/DAV-CS-ERP-CompositionTypes"/><code value="ERezeptAbgabedaten"/></coding></type>
        <date value="${whenHandedOver}T10:15:00+01:00"/>
        <title value="elektronische Abgabedaten"/>
      </Composition>
    </resource>
  </entry>
  <entry>
    <fullUrl value="urn:uuid:22222222-2222-4222-8222-222222222222"/>
    <resource>
      <MedicationDispense>
        <id value="22222222-2222-4222-8222-222222222222"/>
        <meta>
          <profile value="http://fhir.abda.de/eRezeptAbgabedaten/StructureDefinition/DAV-PR-ERP-Abgabeinformationen|1.5.0"/>
        </meta>
        <status value="completed"/>
        <whenHandedOver value="${whenHandedOver}"/>
      </MedicationDispense>
    </resource>
  </entry>
</Bundle>`;
}

function buildSyntheticKbvErpXml(authoredOn: string, profileVersion: '1.4.3' | '1.4.4'): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<Bundle xmlns="http://hl7.org/fhir">
  <id value="kbv-erp-${profileVersion.replaceAll('.', '-')}"/>
  <meta>
    <profile value="https://fhir.kbv.de/StructureDefinition/KBV_PR_ERP_Bundle|${profileVersion}"/>
  </meta>
  <identifier>
    <system value="https://gematik.de/fhir/erp/NamingSystem/GEM_ERP_NS_PrescriptionId"/>
    <value value="160.100.000.000.011.09"/>
  </identifier>
  <type value="document"/>
  <timestamp value="${authoredOn}T09:00:00+01:00"/>
  <entry>
    <fullUrl value="urn:uuid:33333333-3333-4333-8333-333333333333"/>
    <resource>
      <Composition>
        <id value="33333333-3333-4333-8333-333333333333"/>
        <meta>
          <profile value="https://fhir.kbv.de/StructureDefinition/KBV_PR_ERP_Composition|${profileVersion}"/>
        </meta>
        <status value="final"/>
        <type><coding><system value="https://fhir.kbv.de/CodeSystem/KBV_CS_SFHIR_KBV_FORMULAR_ART"/><code value="e16A"/></coding></type>
        <date value="${authoredOn}T09:00:00+01:00"/>
        <title value="elektronische Arzneimittelverordnung"/>
      </Composition>
    </resource>
  </entry>
  <entry>
    <fullUrl value="urn:uuid:44444444-4444-4444-8444-444444444444"/>
    <resource>
      <MedicationRequest>
        <id value="44444444-4444-4444-8444-444444444444"/>
        <meta>
          <profile value="https://fhir.kbv.de/StructureDefinition/KBV_PR_ERP_Prescription|${profileVersion}"/>
        </meta>
        <status value="active"/>
        <intent value="order"/>
        <authoredOn value="${authoredOn}"/>
      </MedicationRequest>
    </resource>
  </entry>
</Bundle>`;
}

async function createMinimalPackageTgz(
  workDir: string,
  pkgName: string,
  pkgVersion: string,
  profileUrl: string,
): Promise<Uint8Array> {
  const stageDir = path.join(workDir, `stage-${pkgName}-${pkgVersion}`);
  const pkgDir = path.join(stageDir, 'package');
  await mkdir(pkgDir, { recursive: true });
  await writeFile(
    path.join(pkgDir, 'package.json'),
    JSON.stringify({ name: pkgName, version: pkgVersion, fhirVersions: ['4.0.1'] }),
  );
  await writeFile(
    path.join(pkgDir, 'StructureDefinition-SampleBundle.json'),
    JSON.stringify({
      resourceType: 'StructureDefinition',
      id: 'SampleBundle',
      url: profileUrl,
      version: pkgVersion,
      name: 'SampleBundle',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'Bundle',
      baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Bundle',
    }),
  );
  const tgzPath = path.join(workDir, `${pkgName}-${pkgVersion}.tgz`);
  await tar.create({ gzip: true, cwd: stageDir, file: tgzPath }, ['package']);
  return new Uint8Array(await readFile(tgzPath));
}

describe('WP-3: ABDA 04.01. & KBV eRezept 1.4.4 enclosing-bundle routing', () => {
  it('routes synthetic DAV 1.5.0 XML and JSON Bundles and inner Composition entries via dateScope enclosing-bundle', () => {
    const pack = buildAbdaKbvErpPack();
    const xmlBundle = parseFhirXml(buildSyntheticDav150Xml('2027-01-04'), undefined, { fhirVersion: 'R4' }).resources[0] as Record<string, unknown>;
    const entries = xmlBundle.entry as Array<{ resource: Record<string, unknown> }>;
    const innerComposition = entries[0]!.resource;

    const rootResult = resolveCandidateDependencyLists(pack, xmlBundle);
    expect(rootResult.status).toBe('matched');
    expect(rootResult.businessDate).toBe('2027-01-04');
    expect(rootResult.dependencyLists.map(dep => dep.id)).toEqual(['de.abda.erezeptabgabedaten#1.5.0']);

    // Inner Composition carries no whenHandedOver, so enclosing-bundle scope reads the Bundle's MedicationDispense.
    const entryResult = resolveCandidateDependencyLists(pack, innerComposition, { enclosingBundle: xmlBundle });
    expect(entryResult.status).toBe('matched');
    expect(entryResult.businessDate).toBe('2027-01-04');
    expect(entryResult.dependencyLists.map(dep => dep.id)).toEqual(['de.abda.erezeptabgabedaten#1.5.0']);

    // Without enclosingBundle, routing stays safe and reports undetermined date rather than throwing.
    const standaloneEntry = resolveCandidateDependencyLists(pack, innerComposition);
    expect(standaloneEntry.status).toBe('matched');
    expect(standaloneEntry.businessDate).toBeNull();

    // JSON Bundle with out-of-window date rejects cleanly as outside-validity.
    const expiredJsonBundle = {
      resourceType: 'Bundle',
      meta: { profile: ['http://fhir.abda.de/eRezeptAbgabedaten/StructureDefinition/DAV-PR-ERP-AbgabedatenBundle|1.5.0'] },
      type: 'document',
      entry: [
        {
          resource: {
            resourceType: 'MedicationDispense',
            meta: { profile: ['http://fhir.abda.de/eRezeptAbgabedaten/StructureDefinition/DAV-PR-ERP-Abgabeinformationen|1.5.0'] },
            status: 'completed',
            whenHandedOver: '2026-06-30',
          },
        },
      ],
    };
    const expired = resolveCandidateDependencyLists(pack, expiredJsonBundle);
    expect(expired.status).toBe('outside-validity');
    expect(expired.businessDate).toBe('2026-06-30');
  });

  it('enforces the KBV eRezept 1.4.3 -> 1.4.4 15.01.2027 hard cutover across XML and JSON Bundles and entries', () => {
    const pack = buildAbdaKbvErpPack();

    const preCutoverBundle = parseFhirXml(buildSyntheticKbvErpXml('2027-01-14', '1.4.3'), undefined, { fhirVersion: 'R4' }).resources[0] as Record<string, unknown>;
    const preEntries = preCutoverBundle.entry as Array<{ resource: Record<string, unknown> }>;
    const preBundleRoute = resolveCandidateDependencyLists(pack, preCutoverBundle);
    expect(preBundleRoute.status).toBe('matched');
    expect(preBundleRoute.businessDate).toBe('2027-01-14');
    expect(preBundleRoute.dependencyLists.map(dep => dep.id)).toEqual(['kbv.ita.erp#1.4.3']);

    const preCompositionRoute = resolveCandidateDependencyLists(pack, preEntries[0]!.resource, {
      enclosingBundle: preCutoverBundle,
    });
    expect(preCompositionRoute.status).toBe('matched');
    expect(preCompositionRoute.businessDate).toBe('2027-01-14');
    expect(preCompositionRoute.dependencyLists.map(dep => dep.id)).toEqual(['kbv.ita.erp#1.4.3']);

    const cutoverBundle = parseFhirXml(buildSyntheticKbvErpXml('2027-01-15', '1.4.4'), undefined, { fhirVersion: 'R4' }).resources[0] as Record<string, unknown>;
    const cutoverEntries = cutoverBundle.entry as Array<{ resource: Record<string, unknown> }>;
    const cutoverBundleRoute = resolveCandidateDependencyLists(pack, cutoverBundle);
    expect(cutoverBundleRoute.status).toBe('matched');
    expect(cutoverBundleRoute.businessDate).toBe('2027-01-15');
    expect(cutoverBundleRoute.dependencyLists.map(dep => dep.id)).toEqual(['kbv.ita.erp#1.4.4']);

    const cutoverCompositionRoute = resolveCandidateDependencyLists(pack, cutoverEntries[0]!.resource, {
      enclosingBundle: cutoverBundle,
    });
    expect(cutoverCompositionRoute.status).toBe('matched');
    expect(cutoverCompositionRoute.businessDate).toBe('2027-01-15');
    expect(cutoverCompositionRoute.dependencyLists.map(dep => dep.id)).toEqual(['kbv.ita.erp#1.4.4']);

    // Time-travel override advances pre-cutover JSON bundle to 1.4.4.
    const overrideRoute = resolveCandidateDependencyLists(pack, preCutoverBundle, {
      validationDateOverride: '2027-01-15',
    });
    expect(overrideRoute.status).toBe('matched');
    expect(overrideRoute.dependencyLists.map(dep => dep.id)).toEqual(['kbv.ita.erp#1.4.4']);
  });
});

describe('WP-3: gematik referencevalidator-cli-*.jar#<module> compiler helper', () => {
  it('parses archive#module specifiers safely while preserving # in parent directories', () => {
    expect(parsePackArchiveSpecifier('/opt/refv/referencevalidator-cli-2.16.6.jar#erp')).toEqual({
      archivePath: '/opt/refv/referencevalidator-cli-2.16.6.jar',
      moduleName: 'erp',
    });
    expect(parsePackArchiveSpecifier('/home/user/.fhir/packages/pkg#1.0.0/referencevalidator-cli.jar#eau')).toEqual({
      archivePath: '/home/user/.fhir/packages/pkg#1.0.0/referencevalidator-cli.jar',
      moduleName: 'eau',
    });
    expect(parsePackArchiveSpecifier('/home/user/.fhir/packages/pkg#1.0.0/plugin.zip')).toEqual({
      archivePath: '/home/user/.fhir/packages/pkg#1.0.0/plugin.zip',
    });
    expect(parsePackArchiveSpecifier('gematik-plugin.zip#isik5')).toEqual({
      archivePath: 'gematik-plugin.zip',
      moduleName: 'isik5',
    });
    expect(() => parsePackArchiveSpecifier('referencevalidator-cli.jar#')).toThrow(/Invalid validation pack module name/);
    expect(() => parsePackArchiveSpecifier('referencevalidator-cli.jar#../evil')).toThrow(/Invalid validation pack module name/);
    expect(() => parsePackArchiveSpecifier('referencevalidator-cli.jar#erp/nested')).toThrow(/Invalid validation pack module name/);
  });

  it('compiles direct module folders and embedded plugin zips from referencevalidator-cli-*.jar', async () => {
    const workDir = await mkdtemp(path.join(tmpdir(), 'records-wp3-jar-'));
    tempDirs.push(workDir);
    const storeRoot = path.join(workDir, 'cas');

    const davTgz = await createMinimalPackageTgz(
      workDir,
      'de.abda.erezeptabgabedaten',
      '1.5.0',
      'http://fhir.abda.de/eRezeptAbgabedaten/StructureDefinition/DAV-PR-ERP-AbgabedatenBundle',
    );
    const erpConfigYaml = [
      'id: erp',
      'version: "2.22"',
      'errorOnUnknownProfile: true',
      'anyExtensionsAllowed: false',
      'acceptedEncodings:',
      '  - xml',
      'dependencyLists:',
      '  erp-dav-150:',
      '    validFrom: "2026-07-01"',
      '    validTill: "2027-12-31"',
      '    packages:',
      '      - de.abda.erezeptabgabedaten-1.5.0.tgz',
      'supportedProfiles:',
      '  http://fhir.abda.de/eRezeptAbgabedaten/StructureDefinition/DAV-PR-ERP-AbgabedatenBundle:',
      '    profileVersions:',
      '      "1.5":',
      '        dependencyLists:',
      '          - erp-dav-150',
      '        creationDateLocator: "Bundle.entry.resource.where(meta.profile.contains(\'DAV-PR-ERP-Abgabeinformationen\')).whenHandedOver"',
      '        dateScope: enclosing-bundle',
    ].join('\n');

    const isikTgz = await createMinimalPackageTgz(
      workDir,
      'de.gematik.isik',
      '5.1.3',
      'https://gematik.de/fhir/isik/StructureDefinition/ISiKBundle',
    );
    const nestedIsikZip = zipSync({
      'config.yaml': new TextEncoder().encode([
        'configSpecVersion: "2.0"',
        'id: isik5',
        'version: "1.0.4"',
        'validation:',
        '  errorOnUnknownProfile: false',
        '  dependencyLists:',
        '    - fhirPackage: de.gematik.isik-5.1.3.tgz',
        '      dependencies: []',
      ].join('\n')),
      'package/de.gematik.isik-5.1.3.tgz': isikTgz,
    });

    const fakeJarBytes = zipSync({
      'META-INF/MANIFEST.MF': new TextEncoder().encode('Manifest-Version: 1.0\n'),
      'de/gematik/refv/Main.class': new Uint8Array([0xca, 0xfe, 0xba, 0xbe]),
      'erp/config.yaml': new TextEncoder().encode(erpConfigYaml),
      'erp/package/de.abda.erezeptabgabedaten-1.5.0.tgz': davTgz,
      'plugins/isik5-1.0.4.zip': nestedIsikZip,
    });
    const jarPath = path.join(workDir, 'referencevalidator-cli-2.16.6.jar');
    await writeFile(jarPath, fakeJarBytes);

    const erpCompiled = await compileGematikJarModuleToPack({
      archivePath: jarPath,
      moduleName: 'erp',
      storeRoot,
    });
    expect(erpCompiled.pack.id).toBe('erp');
    expect(erpCompiled.pack.version).toBe('2.22');
    expect(
      erpCompiled.pack.supportedProfiles['http://fhir.abda.de/eRezeptAbgabedaten/StructureDefinition/DAV-PR-ERP-AbgabedatenBundle']
        ?.profileVersions['1.5']?.dateScope,
    ).toBe('enclosing-bundle');
    expect(erpCompiled.view?.viewDir).toBeTruthy();

    const isikCompiled = await compileGematikJarModuleToPack({
      archivePath: jarPath,
      moduleName: 'isik5',
      storeRoot,
    });
    expect(isikCompiled.pack.id).toBe('isik5');
    expect(isikCompiled.pack.sourceFormat).toBe('gematik-refv-v2');
    expect(isikCompiled.pack.packageRefs[0]?.id).toBe('de.gematik.isik');

    await expect(
      compileGematikJarModuleToPack({ archivePath: jarPath, moduleName: 'missing-mod', storeRoot }),
    ).rejects.toThrow(/Validation module 'missing-mod' not found/);
  });
});

describe('WP-3: built-in @mii-kds advisor preset', () => {
  it('resolves @mii-kds case-insensitively with defensive copies and zero suppress rules', () => {
    expect(BUILT_IN_ADVISOR_PRESET_NAMES).toContain('@mii-kds');
    expect(MII_KDS_ADVISOR_PRESET.version).toBe('1.0');
    expect(MII_KDS_ADVISOR_PRESET.rules).toHaveLength(9);
    expect(MII_KDS_ADVISOR_PRESET.rules.every(rule => rule.action !== 'suppress')).toBe(true);

    const preset = resolveBuiltInAdvisorPreset('  @MII-KDS  ');
    expect(preset).not.toBeNull();
    expect(preset!.rules).toHaveLength(9);
    preset!.rules.pop();
    expect(MII_KDS_ADVISOR_PRESET.rules).toHaveLength(9);

    expect(resolveBuiltInAdvisorPreset('@unknown-preset')).toBeNull();
    expect(resolveBuiltInAdvisorPreset('rules/mii-kds.yaml')).toBeNull();
  });

  it('applies MII KDS severity demotions and message hints only to matching MII profiles', () => {
    const preset = resolveBuiltInAdvisorPreset('@mii-kds')!;
    const issues: ValidationIssue[] = [
      {
        severity: 'error',
        aspect: 'profile',
        code: 'profile-slice-min-cardinality',
        path: 'Patient.identifier',
        profile: 'https://www.medizininformatik-initiative.de/fhir/core/modul-person/StructureDefinition/Patient',
        message: 'Slice Patientennummer missing assigner',
      },
      {
        severity: 'error',
        aspect: 'terminology',
        code: 'terminology-binding-required',
        path: 'Condition.code',
        profile: 'https://www.netzwerk-universitaetsmedizin.de/fhir/StructureDefinition/diagnose-covid-19',
        message: 'Binding required',
      },
      {
        severity: 'error',
        aspect: 'profile',
        code: 'profile-slice-min-cardinality',
        path: 'Patient.identifier',
        profile: 'http://hl7.org/fhir/us/core/StructureDefinition/us-core-patient',
        message: 'US Core slice missing',
      },
    ];

    const applied = applyAdvisorRules(issues, preset.rules);
    expect(applied.suppressedCount).toBe(0);
    expect(applied.overriddenCount).toBe(2);
    expect(applied.resultIssues[0]?.severity).toBe('information');
    expect(applied.resultIssues[1]?.message).toContain('NUM-CODEX requires a secondary coding');
    expect(applied.resultIssues[2]?.severity).toBe('error');
  });
});

describe('WP-3: DACH KVNR assigner IKNR and KBV BSNR checks', () => {
  it('validates 9-digit KBV BSNR format with zero false positives', () => {
    for (const valid of ['031234567', '721111100', '123456789', '000000000']) {
      expect(hasInvalidBsnrFormat(valid), valid).toBe(false);
      expect(validateDachIdentifierCheckDigit(DE_KBV_BSNR_SYSTEM, valid), valid).toBeUndefined();
    }
    for (const invalid of ['', '12345678', '1234567890', '12345678A', '123-45678']) {
      expect(hasInvalidBsnrFormat(invalid), invalid).toBe(true);
      expect(validateDachIdentifierCheckDigit(DE_KBV_BSNR_SYSTEM, invalid), invalid).toMatchObject({
        kind: 'de-bsnr',
        reason: 'bsnr-format',
      });
    }
  });

  it('validates KVNR (GKV/PKV) assigner.identifier.system against ARGE-IK IKNR', () => {
    for (const kvnrSystem of [DE_GKV_KVNR_SYSTEM, DE_PKV_KVNR_SYSTEM]) {
      expect(validateKvnrAssignerIdentifierSystem({
        system: kvnrSystem,
        value: 'A123456780',
      })).toBeUndefined();

      expect(validateKvnrAssignerIdentifierSystem({
        system: kvnrSystem,
        value: 'A123456780',
        assigner: { identifier: { system: DE_ARGE_IKNR_SYSTEM, value: '109500969' } },
      })).toBeUndefined();

      expect(validateKvnrAssignerIdentifierSystem({
        system: kvnrSystem,
        value: 'A123456780',
        assigner: { identifier: { value: '109500969' } },
      })).toMatchObject({
        kind: 'de-kvnr',
        reason: 'kvnr-assigner-system-missing',
        pathSuffix: 'assigner.identifier.system',
      });

      expect(validateKvnrAssignerIdentifierSystem({
        system: kvnrSystem,
        value: 'A123456780',
        assigner: { identifier: { system: 'https://example.org/wrong-iknr', value: '109500969' } },
      })).toMatchObject({
        kind: 'de-kvnr',
        reason: 'kvnr-assigner-system-invalid',
        pathSuffix: 'assigner.identifier.system',
      });
    }

    // Combined validateDachIdentifier surfaces both invalid check digit and invalid assigner system.
    const combined = validateDachIdentifier({
      system: DE_GKV_KVNR_SYSTEM,
      value: 'X234567890',
      assigner: { identifier: { system: 'https://example.org/bad', value: '109500969' } },
    });
    expect(combined.map(v => v.reason)).toEqual(['kvnr-check-digit', 'kvnr-assigner-system-invalid']);

    // Non-KVNR identifiers never trigger KVNR assigner warnings.
    expect(validateKvnrAssignerIdentifierSystem({
      system: DE_KBV_BSNR_SYSTEM,
      value: '031234567',
      assigner: { identifier: { system: 'https://example.org/custom' } },
    })).toBeUndefined();
  });
});

describe('WP-3: polymorphic choice shortcut slicing (contentString/contentAttachment under path=content)', () => {
  const bundledDir = process.env.FHIR_BUNDLED_PROFILES_PATH;
  const validator = new RecordsValidator({
    autoDownload: false,
    preloadPackageInventory: false,
    prewarmProfileSource: false,
    ...(bundledDir ? { packageCachePath: bundledDir, terminologyPackageDirectories: [bundledDir] } : { terminologyPackageDirectories: [] }),
  });

  const polymorphicCommProfile: StructureDefinition = {
    resourceType: 'StructureDefinition',
    id: 'wp3-slice-by-polymorphic-type',
    url: 'http://hl7.org/fhir/StructureDefinition/wp3-slice-by-polymorphic-type',
    name: 'Wp3SliceByPolymorphicType',
    status: 'draft',
    kind: 'resource',
    abstract: false,
    type: 'Communication',
    baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Communication',
    derivation: 'constraint',
    differential: {
      element: [
        { id: 'Communication', path: 'Communication' },
        {
          id: 'Communication.payload',
          path: 'Communication.payload',
          slicing: {
            discriminator: [{ type: 'type', path: 'content' }],
            rules: 'closed',
          },
        },
        { id: 'Communication.payload:string', path: 'Communication.payload', sliceName: 'string', max: '1' },
        {
          id: 'Communication.payload:string.contentString',
          path: 'Communication.payload.contentString',
          min: 1,
          type: [{ code: 'string' }],
        },
        { id: 'Communication.payload:attachment', path: 'Communication.payload', sliceName: 'attachment', max: '20' },
        {
          id: 'Communication.payload:attachment.contentAttachment',
          path: 'Communication.payload.contentAttachment',
          min: 1,
          type: [{ code: 'Attachment' }],
        },
      ],
    },
  };

  it('matches contentString and contentAttachment slices without false profile-slice-closed-unmatched errors', async () => {
    validator.getSdLoader().registerExternalProfile(polymorphicCommProfile);

    const validXml = parseFhirXml(`<?xml version="1.0" encoding="UTF-8"?>
<Communication xmlns="http://hl7.org/fhir">
  <status value="completed"/>
  <payload><contentString value="someString"/></payload>
  <payload><contentAttachment><contentType value="text/plain"/><title value="someAttachment"/></contentAttachment></payload>
</Communication>`, undefined, { fhirVersion: 'R4' }).resources[0];

    const validIssues = await validator.validate(validXml, polymorphicCommProfile.url, 'R4');
    expect(validIssues.filter(issue => issue.severity === 'error')).toEqual([]);

    // Closed slicing still rejects unconfigured polymorphic branch (contentReference).
    const disallowedRef = {
      resourceType: 'Communication',
      status: 'completed',
      payload: [
        { contentReference: { reference: 'DocumentReference/1' } },
      ],
    };
    const disallowedIssues = await validator.validate(disallowedRef, polymorphicCommProfile.url, 'R4');
    expect(disallowedIssues.some(issue => issue.code === 'profile-slice-closed-unmatched')).toBe(true);

    // Slice max cardinality (max: 1 on string slice) is enforced accurately.
    const tooManyStrings = {
      resourceType: 'Communication',
      status: 'completed',
      payload: [
        { contentString: 'first' },
        { contentString: 'second' },
      ],
    };
    const maxIssues = await validator.validate(tooManyStrings, polymorphicCommProfile.url, 'R4');
    expect(maxIssues.some(issue => issue.code === 'profile-slice-max-cardinality')).toBe(true);
  });

  it('disambiguates distinct primitive choice branches (valueString vs valueUri) under discriminator.path = value', async () => {
    const primitiveChoiceProfile: StructureDefinition = {
      resourceType: 'StructureDefinition',
      id: 'wp3-primitive-choice-slicing',
      url: 'http://hl7.org/fhir/StructureDefinition/wp3-primitive-choice-slicing',
      name: 'Wp3PrimitiveChoiceSlicing',
      status: 'draft',
      kind: 'resource',
      abstract: false,
      type: 'Observation',
      baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Observation',
      derivation: 'constraint',
      differential: {
        element: [
          { id: 'Observation', path: 'Observation' },
          {
            id: 'Observation.component',
            path: 'Observation.component',
            slicing: {
              discriminator: [{ type: 'type', path: 'value' }],
              rules: 'closed',
            },
          },
          { id: 'Observation.component:str', path: 'Observation.component', sliceName: 'str', min: 1, max: '1' },
          { id: 'Observation.component:str.valueString', path: 'Observation.component.valueString', min: 1, type: [{ code: 'string' }] },
          { id: 'Observation.component:qty', path: 'Observation.component', sliceName: 'qty', max: '1' },
          { id: 'Observation.component:qty.valueQuantity', path: 'Observation.component.valueQuantity', min: 1, type: [{ code: 'Quantity' }] },
        ],
      },
    };
    validator.getSdLoader().registerExternalProfile(primitiveChoiceProfile);

    // valueCode must NOT match valueString slice even though both are JS strings.
    const wrongPrimitiveChoice = {
      resourceType: 'Observation',
      status: 'final',
      code: { text: 'test' },
      component: [
        { code: { text: 'c1' }, valueCodeableConcept: { text: 'cc' } },
      ],
    };
    const wrongIssues = await validator.validate(wrongPrimitiveChoice, primitiveChoiceProfile.url, 'R4');
    expect(wrongIssues.some(issue => issue.code === 'profile-slice-closed-unmatched')).toBe(true);
  });

  it('prevents primitive choice cross-matching (valueUri does not match valueString slice)', async () => {
    const primitiveStringVsUriProfile: StructureDefinition = {
      resourceType: 'StructureDefinition',
      id: 'wp3-string-vs-uri-choice',
      url: 'http://hl7.org/fhir/StructureDefinition/wp3-string-vs-uri-choice',
      name: 'Wp3StringVsUriChoice',
      status: 'draft',
      kind: 'resource',
      abstract: false,
      type: 'Observation',
      baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Observation',
      derivation: 'constraint',
      differential: {
        element: [
          { id: 'Observation', path: 'Observation' },
          {
            id: 'Observation.component',
            path: 'Observation.component',
            slicing: {
              discriminator: [{ type: 'type', path: 'value' }],
              rules: 'closed',
            },
          },
          { id: 'Observation.component:str', path: 'Observation.component', sliceName: 'str', min: 1, max: '1' },
          { id: 'Observation.component:str.valueString', path: 'Observation.component.valueString', min: 1, type: [{ code: 'string' }] },
        ],
      },
    };
    validator.getSdLoader().registerExternalProfile(primitiveStringVsUriProfile);

    const withBooleanInsteadOfString = {
      resourceType: 'Observation',
      status: 'final',
      code: { text: 'test' },
      component: [
        { code: { text: 'c1' }, valueBoolean: true },
      ],
    };
    const issues = await validator.validate(withBooleanInsteadOfString, primitiveStringVsUriProfile.url, 'R4');
    expect(issues.some(issue => issue.code === 'profile-slice-closed-unmatched')).toBe(true);
    expect(issues.some(issue => issue.code === 'profile-slice-min-cardinality')).toBe(true);
  });
});
