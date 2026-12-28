import { getDefaultEngineValidationSettingsForVersion } from '@records-fhir/validation-types';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { applyAdvisorRules, CANONICAL_URL_SANITY_RULES, normalizeCanonicalUrl } from '../advisor/advisor-rules.js';
import {
  CodeSystemReferenceLookupCache,
  validateCodeSystemUrl,
  validateExternalCodeSystems,
} from '../core/executors/terminology-code-system-reference-rules.js';
import { resolveDefaultBundledProfilesPath } from '../core/sd-loader-bundled-path.js';
import { loadFromLocalCache } from '../core/sd-loader-filesystem.js';
import { StructureDefinitionLoader } from '../core/structure-definition-loader.js';
import type { StructureDefinition } from '../core/structure-definition-types.js';
import { RecordsValidator } from '../core/validator-engine.js';
import { lookupProfilePackageProvenance, recordProfilePackageProvenance } from '../package/canonical-pin-context.js';
import { detectKnownPackageForProfile } from '../package/package-profile-patterns.js';
import {
  hasInvalidIlNationalIdCheckDigit,
  hasInvalidIlNationalIdFormat,
  IL_NATIONAL_ID_SYSTEM,
  validateDachIdentifier,
  validateDachIdentifierCheckDigit,
} from '../validators/dach-identifier-validator.js';
import { ValueSetCache } from '../validators/valueset-cache.js';
import { ValueSetValidator } from '../validators/valueset-validator.js';

const BUNDLED_PROFILES_DIR = resolveDefaultBundledProfilesPath();
const BODYSITE_URL = 'http://hl7.org/fhir/StructureDefinition/bodySite';
const CITIZENSHIP_URL = 'http://hl7.org/fhir/StructureDefinition/patient-citizenship';
const DATATYPE_URL = 'http://hl7.org/fhir/StructureDefinition/_datatype';

function writeTestPackage(
  storeDir: string,
  packageDirName: string,
  manifest: Record<string, unknown>,
  resources: Array<{ filename: string; resource: Record<string, unknown> }>,
): string {
  const pkgDir = path.join(storeDir, packageDirName, 'package');
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify(manifest));
  const files: Array<Record<string, unknown>> = [];
  for (const { filename, resource } of resources) {
    writeFileSync(path.join(pkgDir, filename), JSON.stringify(resource));
    files.push({
      filename,
      resourceType: resource.resourceType,
      id: resource.id,
      ...(typeof resource.url === 'string' ? { url: resource.url } : {}),
      ...(typeof resource.version === 'string' ? { version: resource.version } : {}),
      ...(typeof resource.kind === 'string' ? { kind: resource.kind } : {}),
      ...(typeof resource.type === 'string' ? { type: resource.type } : {}),
    });
  }
  writeFileSync(path.join(pkgDir, '.index.json'), JSON.stringify({ 'index-version': 1, files }));
  return pkgDir;
}

function makeExtensionSd(
  id: string,
  url: string,
  version: string,
  expressions: string[],
  valueTypeCode = 'CodeableConcept',
): Record<string, unknown> {
  return {
    resourceType: 'StructureDefinition',
    id,
    url,
    version,
    name: id.replace(/[^A-Za-z0-9]/g, ''),
    status: 'active',
    fhirVersion: '4.0.1',
    kind: 'complex-type',
    abstract: false,
    context: expressions.map(expression => ({ type: 'element', expression })),
    type: 'Extension',
    baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Extension',
    derivation: 'constraint',
    differential: {
      element: [
        { id: 'Extension', path: 'Extension' },
        { id: 'Extension.url', path: 'Extension.url', fixedUri: url },
        { id: 'Extension.value[x]', path: 'Extension.value[x]', min: 1, type: [{ code: valueTypeCode }] },
      ],
    },
  };
}

function loadBundledCoreSd(typeName: string): StructureDefinition | null {
  if (!BUNDLED_PROFILES_DIR) return null;
  const candidate = path.join(BUNDLED_PROFILES_DIR, 'hl7.fhir.r4.core#4.0.1', 'package', `StructureDefinition-${typeName}.json`);
  return existsSync(candidate) ? (JSON.parse(readFileSync(candidate, 'utf8')) as StructureDefinition) : null;
}

describe('FG-3: JP Core 1.2.0 100% Parity & First-Class Israeli FHIR Ecosystem Support', () => {
  const tempDirs: string[] = [];

  function createTempDir(prefix: string): string {
    const dir = mkdtempSync(path.join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  async function withScopedPackageDirectories<T>(storeDir: string, fn: () => Promise<T>): Promise<T> {
    const previousCachePath = process.env.FHIR_PACKAGE_CACHE_PATH;
    const previousBundledPath = process.env.FHIR_BUNDLED_PROFILES_PATH;
    process.env.FHIR_PACKAGE_CACHE_PATH = storeDir;
    process.env.FHIR_BUNDLED_PROFILES_PATH = storeDir;
    try {
      return await fn();
    } finally {
      if (previousCachePath === undefined) delete process.env.FHIR_PACKAGE_CACHE_PATH;
      else process.env.FHIR_PACKAGE_CACHE_PATH = previousCachePath;
      if (previousBundledPath === undefined) delete process.env.FHIR_BUNDLED_PROFILES_PATH;
      else process.env.FHIR_BUNDLED_PROFILES_PATH = previousBundledPath;
    }
  }

  function linkBundledCoreIntoStore(storeDir: string, includeExtensionsPack = true): void {
    if (!BUNDLED_PROFILES_DIR || !existsSync(BUNDLED_PROFILES_DIR)) return;
    const entries = readdirSync(BUNDLED_PROFILES_DIR).sort();
    const core = entries.find(e => e.startsWith('hl7.fhir.r4.core#'));
    const tx = entries.filter(e => e.startsWith('hl7.terminology.r4#')).at(-1);
    const extPacks = includeExtensionsPack
      ? entries.filter(e => e === 'hl7.fhir.uv.extensions.r4#5.3.0-ballot-tc1' || e === 'hl7.fhir.uv.extensions.r4#5.4.0')
      : [];
    for (const entry of [core, tx, ...extPacks]) {
      if (!entry) continue;
      const dst = path.join(storeDir, entry);
      if (!existsSync(dst)) {
        symlinkSync(path.join(BUNDLED_PROFILES_DIR, entry), dst, 'junction');
      }
    }
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  describe('1. Contained sibling scope in target-profile conformance (JP Core Microbiology DiagnosticReport)', () => {
    it('resolves multi-tier sibling #id references across DiagnosticReport.contained without false reference-target-profile-noncompliant errors', async () => {
      const baseDr = loadBundledCoreSd('DiagnosticReport');
      const baseObs = loadBundledCoreSd('Observation');
      if (!baseDr?.snapshot || !baseObs?.snapshot || !BUNDLED_PROFILES_DIR) return;

      const storeDir = createTempDir('fg3-jp-micro-');
      linkBundledCoreIntoStore(storeDir);

      const jpObsUrl = 'http://jpfhir.jp/fhir/core/StructureDefinition/JP_Observation_Microbiology';
      const jpDrUrl = 'http://jpfhir.jp/fhir/core/StructureDefinition/JP_DiagnosticReport_Microbiology';

      const jpObsSd: StructureDefinition = {
        ...structuredClone(baseObs),
        id: 'jp-observation-microbiology',
        url: jpObsUrl,
        version: '1.2.0',
        name: 'JP_Observation_Microbiology',
        baseDefinition: baseObs.url,
        derivation: 'constraint',
        snapshot: {
          element: baseObs.snapshot.element.map(el =>
            el.path === 'Observation.hasMember'
              ? { ...el, type: [{ code: 'Reference', targetProfile: [jpObsUrl] }] }
              : el),
        },
      };
      const jpDrSd: StructureDefinition = {
        ...structuredClone(baseDr),
        id: 'jp-diagnosticreport-microbiology',
        url: jpDrUrl,
        version: '1.2.0',
        name: 'JP_DiagnosticReport_Microbiology',
        baseDefinition: baseDr.url,
        derivation: 'constraint',
        snapshot: {
          element: baseDr.snapshot.element.map(el =>
            el.path === 'DiagnosticReport.result'
              ? { ...el, type: [{ code: 'Reference', targetProfile: [jpObsUrl] }] }
              : el),
        },
      };

      writeTestPackage(
        storeDir,
        'jp-core.r4#1.2.0',
        {
          name: 'jp-core.r4',
          version: '1.2.0',
          fhirVersions: ['4.0.1'],
          dependencies: { 'hl7.fhir.r4.core': '4.0.1' },
        },
        [
          { filename: 'StructureDefinition-jp-observation-microbiology.json', resource: jpObsSd as unknown as Record<string, unknown> },
          { filename: 'StructureDefinition-jp-diagnosticreport-microbiology.json', resource: jpDrSd as unknown as Record<string, unknown> },
        ],
      );

      const validator = new RecordsValidator({
        packageCachePath: storeDir,
        bundledProfilesPath: storeDir,
        autoDownload: false,
        preloadPackageInventory: false,
        prewarmProfileSource: false,
        packageVersionPins: { 'jp-core.r4': '1.2.0', 'hl7.fhir.r4.core': '4.0.1' },
        terminologyResolution: { strategy: 'local-only' },
        terminologyPackageDirectories: [storeDir],
      });

      const makeMicrobiologyReport = (options?: { brokenSiblingRef?: boolean; missingSusceptibilityStatus?: boolean }) => ({
        resourceType: 'DiagnosticReport',
        id: 'jp-diagnosticreport-microbiology-test',
        meta: { profile: [jpDrUrl] },
        status: 'final',
        code: {
          coding: [{ system: 'http://loinc.org', code: '18725-2', display: 'Microbiology studies (set)' }],
        },
        subject: { reference: 'Patient/jp-patient-example-1' },
        effectiveDateTime: '2021-03-04T08:30:00+09:00',
        issued: '2021-03-05T10:00:00+09:00',
        performer: [{ reference: 'Organization/jp-org-1' }],
        result: [{ reference: '#organism-panels1' }],
        contained: [
          {
            resourceType: 'Observation',
            id: 'organism-panels1',
            meta: { profile: [jpObsUrl] },
            status: 'final',
            category: [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/observation-category', code: 'laboratory' }] }],
            code: { coding: [{ system: 'http://loinc.org', code: '18725-2' }], text: 'Organism panel' },
            subject: { reference: 'Patient/jp-patient-example-1' },
            effectiveDateTime: '2021-03-04T08:30:00+09:00',
            performer: [{ reference: 'Practitioner/jp-prac-1' }],
            hasMember: [
              { reference: '#organism-id1' },
              { reference: options?.brokenSiblingRef ? '#missing-susceptibility-panel' : '#susceptibility-panels1' },
            ],
          },
          {
            resourceType: 'Observation',
            id: 'organism-id1',
            meta: { profile: [jpObsUrl] },
            status: 'final',
            category: [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/observation-category', code: 'laboratory' }] }],
            code: { coding: [{ system: 'http://loinc.org', code: '634-6' }], text: 'Staphylococcus aureus' },
            subject: { reference: 'Patient/jp-patient-example-1' },
            effectiveDateTime: '2021-03-04T08:30:00+09:00',
            performer: [{ reference: 'Practitioner/jp-prac-1' }],
            valueString: '2+',
          },
          {
            resourceType: 'Observation',
            id: 'susceptibility-panels1',
            meta: { profile: [jpObsUrl] },
            ...(options?.missingSusceptibilityStatus ? {} : { status: 'final' }),
            category: [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/observation-category', code: 'laboratory' }] }],
            code: { coding: [{ system: 'http://loinc.org', code: '29576-6' }], text: 'Bacterial susceptibility panel' },
            subject: { reference: 'Patient/jp-patient-example-1' },
            effectiveDateTime: '2021-03-04T08:30:00+09:00',
            performer: [{ reference: 'Practitioner/jp-prac-1' }],
            hasMember: [{ reference: '#susceptibility-measurements1-1' }],
          },
          {
            resourceType: 'Observation',
            id: 'susceptibility-measurements1-1',
            meta: { profile: [jpObsUrl] },
            status: 'final',
            category: [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/observation-category', code: 'laboratory' }] }],
            code: { coding: [{ system: 'http://loinc.org', code: '18964-7' }], text: 'Oxacillin [Susceptibility]' },
            subject: { reference: 'Patient/jp-patient-example-1' },
            effectiveDateTime: '2021-03-04T08:30:00+09:00',
            performer: [{ reference: 'Practitioner/jp-prac-1' }],
            valueQuantity: { value: 4, unit: 'ug/mL', system: 'http://unitsofmeasure.org', code: 'ug/mL' },
          },
        ],
      });

      await withScopedPackageDirectories(storeDir, async () => {
        const validReport = makeMicrobiologyReport();
        const singleIssues = await validator.validate(validReport, undefined, 'R4');
        expect(singleIssues.filter(issue => issue.severity === 'error')).toEqual([]);

        const batchMap = await validator.validateBatch([validReport], { fhirVersion: 'R4' });
        const batchIssues = (batchMap.get(validReport) ?? []) as Array<{ severity?: string; code?: string }>;
        expect(batchIssues.filter(issue => issue.severity === 'error')).toEqual([]);

        // Negative control 1: broken #id inside a contained sibling still fails target-profile conformance.
        const brokenRefIssues = await validator.validate(makeMicrobiologyReport({ brokenSiblingRef: true }), undefined, 'R4');
        expect(brokenRefIssues.some(issue => issue.code === 'reference-target-profile-noncompliant')).toBe(true);

        // Negative control 2: genuine profile/structural error on a deeper sibling still fails target-profile conformance.
        const invalidTargetIssues = await validator.validate(makeMicrobiologyReport({ missingSusceptibilityStatus: true }), undefined, 'R4');
        expect(invalidTargetIssues.some(issue => issue.code === 'reference-target-profile-noncompliant')).toBe(true);
      });
    }, 30_000);
  });

  describe('2. Closure-scoped hl7.fhir.uv.extensions.<release> precedence (JP Core bodySite vs CH-Core patient-citizenship vs _datatype)', () => {
    it('keeps bodySite on hl7.fhir.r4.core#4.0.1 for IGs without uv.extensions while honoring uv.extensions in declaring closures and for _datatype', async () => {
      const storeDir = createTempDir('fg3-closure-ext-');

      writeTestPackage(
        storeDir,
        'hl7.fhir.r4.core#4.0.1',
        { name: 'hl7.fhir.r4.core', version: '4.0.1', fhirVersions: ['4.0.1'] },
        [
          {
            filename: 'StructureDefinition-bodySite.json',
            resource: makeExtensionSd('bodySite', BODYSITE_URL, '4.0.1', ['Element'], 'Reference'),
          },
          {
            filename: 'StructureDefinition-patient-citizenship.json',
            resource: makeExtensionSd('patient-citizenship', CITIZENSHIP_URL, '4.0.1', ['Patient']),
          },
        ],
      );
      writeTestPackage(
        storeDir,
        'hl7.fhir.uv.extensions.r4#5.4.0',
        { name: 'hl7.fhir.uv.extensions.r4', version: '5.4.0', fhirVersions: ['4.0.1'] },
        [
          {
            filename: 'StructureDefinition-bodySite.json',
            resource: makeExtensionSd('bodySite', BODYSITE_URL, '5.4.0', [
              'Condition.bodySite',
              'Observation.bodySite',
              'Procedure.bodySite',
              'MedicationAdministration.dosage',
              'Dosage.site',
            ], 'Reference'),
          },
          {
            filename: 'StructureDefinition-patient-citizenship.json',
            resource: makeExtensionSd('patient-citizenship', CITIZENSHIP_URL, '5.4.0', ['Patient', 'RelatedPerson', 'Person']),
          },
          {
            filename: 'StructureDefinition-datatype.json',
            resource: makeExtensionSd('_datatype', DATATYPE_URL, '5.2.0', ['Element'], 'string'),
          },
        ],
      );
      const jpPkgDir = writeTestPackage(
        storeDir,
        'jp-core.r4#1.2.0',
        {
          name: 'jp-core.r4',
          version: '1.2.0',
          fhirVersions: ['4.0.1'],
          dependencies: { 'hl7.fhir.r4.core': '4.0.1' },
        },
        [
          {
            filename: 'StructureDefinition-jp-medadmin-injection.json',
            resource: {
              resourceType: 'StructureDefinition',
              id: 'jp-medadmin-injection',
              url: 'http://jpfhir.jp/fhir/core/StructureDefinition/JP_MedicationAdministration_Injection',
              version: '1.2.0',
              name: 'JP_MedicationAdministration_Injection',
              status: 'active',
              fhirVersion: '4.0.1',
              kind: 'resource',
              abstract: false,
              type: 'MedicationAdministration',
              baseDefinition: 'http://hl7.org/fhir/StructureDefinition/MedicationAdministration',
              derivation: 'constraint',
            },
          },
        ],
      );
      const chPkgDir = writeTestPackage(
        storeDir,
        'ch.fhir.ig.ch-core#6.0.0',
        {
          name: 'ch.fhir.ig.ch-core',
          version: '6.0.0',
          fhirVersions: ['4.0.1'],
          dependencies: {
            'hl7.fhir.r4.core': '4.0.1',
            'hl7.fhir.uv.extensions.r4': '5.4.0',
          },
        },
        [
          {
            filename: 'StructureDefinition-ch-core-relatedperson.json',
            resource: {
              resourceType: 'StructureDefinition',
              id: 'ch-core-relatedperson',
              url: 'http://fhir.ch/ig/ch-core/StructureDefinition/ch-core-relatedperson',
              version: '6.0.0',
              name: 'CHCoreRelatedPerson',
              status: 'active',
              fhirVersion: '4.0.1',
              kind: 'resource',
              abstract: false,
              type: 'RelatedPerson',
              baseDefinition: 'http://hl7.org/fhir/StructureDefinition/RelatedPerson',
              derivation: 'constraint',
            },
          },
        ],
      );

      // 1. Pinned jp-core run (no uv.extensions in closure): bodySite resolves from hl7.fhir.r4.core#4.0.1 (context Element).
      const jpPinnedBodySite = await loadFromLocalCache(BODYSITE_URL, [storeDir], 'R4', {
        'jp-core.r4': '1.2.0',
        'hl7.fhir.r4.core': '4.0.1',
      });
      expect(jpPinnedBodySite?.version).toBe('4.0.1');
      expect(lookupProfilePackageProvenance(jpPinnedBodySite!)?.name).toBe('hl7.fhir.r4.core');

      // 2. Extensions absent from R4 core (_datatype) still fall back to hl7.fhir.uv.extensions.r4 even under jp-core pins.
      const jpPinnedDatatype = await loadFromLocalCache(DATATYPE_URL, [storeDir], 'R4', {
        'jp-core.r4': '1.2.0',
        'hl7.fhir.r4.core': '4.0.1',
      });
      expect(jpPinnedDatatype?.version).toBe('5.2.0');
      expect(lookupProfilePackageProvenance(jpPinnedDatatype!)?.name).toBe('hl7.fhir.uv.extensions.r4');

      // 3. Pinned ch-core run (uv.extensions in closure): patient-citizenship resolves from hl7.fhir.uv.extensions.r4#5.4.0.
      const chPinnedCitizenship = await loadFromLocalCache(CITIZENSHIP_URL, [storeDir], 'R4', {
        'ch.fhir.ig.ch-core': '6.0.0',
        'hl7.fhir.r4.core': '4.0.1',
      });
      expect(chPinnedCitizenship?.version).toBe('5.4.0');
      expect(lookupProfilePackageProvenance(chPinnedCitizenship!)?.name).toBe('hl7.fhir.uv.extensions.r4');

      // 4. Referencing-profile closure lookups via StructureDefinitionLoader.loadReferencedProfile (even without packageVersionPins).
      const loader = new StructureDefinitionLoader(storeDir, null, {
        autoDownload: false,
        preloadPackageInventory: false,
        prewarmProfileSource: false,
      });
      const jpProfileRef: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://jpfhir.jp/fhir/core/StructureDefinition/JP_MedicationAdministration_Injection',
        version: '1.2.0',
        name: 'JP_MedicationAdministration_Injection',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'MedicationAdministration',
      };
      recordProfilePackageProvenance(jpProfileRef, 'jp-core.r4#1.2.0', jpPkgDir);

      const chProfileRef: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://fhir.ch/ig/ch-core/StructureDefinition/ch-core-relatedperson',
        version: '6.0.0',
        name: 'CHCoreRelatedPerson',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'RelatedPerson',
      };
      recordProfilePackageProvenance(chProfileRef, 'ch.fhir.ig.ch-core#6.0.0', chPkgDir);

      const jpRefBodySite = await loader.loadReferencedProfile(BODYSITE_URL, jpProfileRef, 'R4');
      expect(jpRefBodySite?.version).toBe('4.0.1');
      expect(lookupProfilePackageProvenance(jpRefBodySite!)?.name).toBe('hl7.fhir.r4.core');

      const jpRefDatatype = await loader.loadReferencedProfile(DATATYPE_URL, jpProfileRef, 'R4');
      expect(jpRefDatatype?.version).toBe('5.2.0');
      expect(lookupProfilePackageProvenance(jpRefDatatype!)?.name).toBe('hl7.fhir.uv.extensions.r4');

      const chRefCitizenship = await loader.loadReferencedProfile(CITIZENSHIP_URL, chProfileRef, 'R4');
      expect(chRefCitizenship?.version).toBe('5.4.0');
      expect(lookupProfilePackageProvenance(chRefCitizenship!)?.name).toBe('hl7.fhir.uv.extensions.r4');
    });

    it('validates JP Core MedicationAdministration.dosage.site bodySite extension cleanly at 0 context errors', async () => {
      if (!BUNDLED_PROFILES_DIR) return;
      const baseMedAdmin = loadBundledCoreSd('MedicationAdministration');
      if (!baseMedAdmin) return;

      const storeDir = createTempDir('fg3-jp-bodysite-e2e-');
      linkBundledCoreIntoStore(storeDir, true);

      const jpMedAdminUrl = 'http://jpfhir.jp/fhir/core/StructureDefinition/JP_MedicationAdministration_Injection';
      writeTestPackage(
        storeDir,
        'jp-core.r4#1.2.0',
        {
          name: 'jp-core.r4',
          version: '1.2.0',
          fhirVersions: ['4.0.1'],
          dependencies: { 'hl7.fhir.r4.core': '4.0.1' },
        },
        [
          {
            filename: 'StructureDefinition-jp-medicationadministration-injection.json',
            resource: {
              ...structuredClone(baseMedAdmin),
              id: 'jp-medicationadministration-injection',
              url: jpMedAdminUrl,
              version: '1.2.0',
              name: 'JP_MedicationAdministration_Injection',
              baseDefinition: baseMedAdmin.url,
              derivation: 'constraint',
            } as unknown as Record<string, unknown>,
          },
        ],
      );

      const validator = new RecordsValidator({
        packageCachePath: storeDir,
        bundledProfilesPath: storeDir,
        autoDownload: false,
        preloadPackageInventory: false,
        prewarmProfileSource: false,
        packageVersionPins: { 'jp-core.r4': '1.2.0', 'hl7.fhir.r4.core': '4.0.1' },
        terminologyResolution: { strategy: 'local-only' },
        terminologyPackageDirectories: [storeDir],
      });

      const resource = {
        resourceType: 'MedicationAdministration',
        id: 'jp-medadmin-injection-bodysite-test',
        meta: { profile: [jpMedAdminUrl] },
        status: 'completed',
        medicationCodeableConcept: {
          coding: [{ system: 'http://snomed.info/sct', code: '372687004', display: 'Amoxicillin' }],
        },
        subject: { reference: 'Patient/jp-patient-example-1' },
        effectivePeriod: { start: '2016-07-01T10:05:21+09:00', end: '2016-07-01T10:05:21+09:00' },
        contained: [
          {
            resourceType: 'BodyStructure',
            id: 'bodystructure-right-arm',
            patient: { reference: 'Patient/jp-patient-example-1' },
          },
        ],
        dosage: {
          site: {
            extension: [
              {
                url: BODYSITE_URL,
                valueReference: { reference: '#bodystructure-right-arm', display: '右腕' },
              },
            ],
            text: '右腕',
          },
          dose: { value: 2, unit: 'mL', system: 'http://unitsofmeasure.org', code: 'mL' },
        },
      };

      const issues = await withScopedPackageDirectories(storeDir, () => validator.validate(resource, undefined, 'R4'));
      expect(issues.filter(issue => issue.code === 'profile-extension-context-wrong')).toEqual([]);
      expect(issues.filter(issue => issue.severity === 'error')).toEqual([]);
    }, 30_000);

    it('validates cached jp-core.r4#1.2.0 microbiology and injection examples at 0 errors when present in ~/.fhir/packages', async () => {
      if (!BUNDLED_PROFILES_DIR) return;
      const jpCachedDir = path.join(homedir(), '.fhir', 'packages', 'jp-core.r4#1.2.0');
      const targetFiles = [
        'DiagnosticReport-jp-diagnosticreport-microbiology-example-1.json',
        'MedicationAdministration-jp-medicationadministration-injection-example-1.json',
        'MedicationAdministration-jp-medicationadministration-injection-example-2.json',
      ];
      if (!existsSync(path.join(jpCachedDir, 'package', targetFiles[0]))) return;

      const storeDir = createTempDir('fg3-jp-cached-');
      linkBundledCoreIntoStore(storeDir, true);
      symlinkSync(jpCachedDir, path.join(storeDir, 'jp-core.r4#1.2.0'), 'junction');

      const validator = new RecordsValidator({
        packageCachePath: storeDir,
        bundledProfilesPath: storeDir,
        autoDownload: false,
        preloadPackageInventory: false,
        prewarmProfileSource: false,
        packageVersionPins: { 'jp-core.r4': '1.2.0', 'hl7.fhir.r4.core': '4.0.1' },
        terminologyResolution: { strategy: 'local-only' },
        terminologyPackageDirectories: [storeDir],
      });

      const entries = targetFiles.map(file => ({
        file,
        payload: JSON.parse(readFileSync(path.join(jpCachedDir, 'package', file), 'utf8')) as Record<string, unknown>,
      }));
      const batchResults = await withScopedPackageDirectories(storeDir, () =>
        validator.validateBatch(entries.map(entry => entry.payload), { fhirVersion: 'R4' }),
      );
      for (const { file, payload } of entries) {
        const issues = (batchResults.get(payload) ?? []) as Array<{ severity?: string; code?: string }>;
        const errors = issues.filter(issue => issue.severity === 'error' && issue.code !== 'structural-example-url');
        expect(errors, file).toEqual([]);
      }
    }, 120_000);
  });

  describe('3. First-class Israeli FHIR ecosystem support (il.core.fhir.r4, il.hdp.fhir.r4, il.fhir.r4.dgmc)', () => {
    it.each([
      ['http://fhir.dgmc.health.gov.il/StructureDefinition/dgmc-med-request-order', 'il.fhir.r4.dgmc'],
      ['https://fhir.dgmc.health.gov.il/StructureDefinition/dgmc-patient|0.11.7', 'il.fhir.r4.dgmc'],
      ['http://hdp.fhir.health.gov.il/StructureDefinition/il-hdp-medication-request', 'il.hdp.fhir.r4'],
      ['https://hdp.fhir.health.gov.il/StructureDefinition/il-hdp-patient|0.6.0', 'il.hdp.fhir.r4'],
      ['http://fhir.health.gov.il/StructureDefinition/il-core-medication-request', 'il.core.fhir.r4'],
      ['https://fhir.health.gov.il/StructureDefinition/il-core-patient|0.22.0', 'il.core.fhir.r4'],
    ])('auto-routes canonical %s → %s (most-specific host first)', (canonicalUrl, expectedPackageId) => {
      expect(detectKnownPackageForProfile(canonicalUrl)?.packageId).toBe(expectedPackageId);
    });

    it('normalizes https:// and trailing slashes to official http:// canonicals for Israel Core, HDP, and DGMC', () => {
      expect(normalizeCanonicalUrl('https://fhir.dgmc.health.gov.il/StructureDefinition/dgmc-med-request-order')).toEqual({
        normalized: 'http://fhir.dgmc.health.gov.il/StructureDefinition/dgmc-med-request-order',
        wasNormalized: true,
        description: 'Israel DGMC canonicals use http, not https',
      });
      expect(normalizeCanonicalUrl('http://fhir.dgmc.health.gov.il/StructureDefinition/dgmc-med-request-order/')).toEqual({
        normalized: 'http://fhir.dgmc.health.gov.il/StructureDefinition/dgmc-med-request-order',
        wasNormalized: true,
        description: 'Israel DGMC canonical trailing slash',
      });
      expect(normalizeCanonicalUrl('https://hdp.fhir.health.gov.il/StructureDefinition/il-hdp-medication-request/')).toEqual({
        normalized: 'http://hdp.fhir.health.gov.il/StructureDefinition/il-hdp-medication-request',
        wasNormalized: true,
        description: 'Israel HDP canonicals use http, not https',
      });
      expect(normalizeCanonicalUrl('https://fhir.health.gov.il/StructureDefinition/il-core-patient')).toEqual({
        normalized: 'http://fhir.health.gov.il/StructureDefinition/il-core-patient',
        wasNormalized: true,
        description: 'Israel Core fhir.health.gov.il canonicals use http, not https',
      });
      expect(normalizeCanonicalUrl('http://fhir.health.gov.il/cs/city-symbol/')).toEqual({
        normalized: 'http://fhir.health.gov.il/cs/city-symbol',
        wasNormalized: true,
        description: 'Israel Core fhir.health.gov.il canonical trailing slash',
      });
      expect(normalizeCanonicalUrl('http://fhir.health.gov.il/StructureDefinition/il-core-patient')).toEqual({
        normalized: 'http://fhir.health.gov.il/StructureDefinition/il-core-patient',
        wasNormalized: false,
      });

      const advisorApplied = applyAdvisorRules([
        {
          severity: 'warning',
          aspect: 'profile',
          code: 'profile-not-resolved',
          path: 'MedicationRequest.meta.profile[0]',
          message: 'Profile https://fhir.dgmc.health.gov.il/StructureDefinition/dgmc-med-request-order could not be resolved',
        },
        {
          severity: 'warning',
          aspect: 'profile',
          code: 'profile-not-resolved',
          path: 'MedicationRequest.meta.profile[1]',
          message: 'Profile https://hdp.fhir.health.gov.il/StructureDefinition/il-hdp-medication-request could not be resolved',
        },
        {
          severity: 'warning',
          aspect: 'terminology',
          code: 'terminology-codesystem-unresolvable',
          path: 'Patient.address[0].city',
          message: 'CodeSystem https://fhir.health.gov.il/cs/city-symbol not found',
        },
      ], CANONICAL_URL_SANITY_RULES);

      expect(advisorApplied.overriddenCount).toBe(3);
      expect(advisorApplied.resultIssues[0]?.message).toContain('http://fhir.dgmc.health.gov.il/');
      expect(advisorApplied.resultIssues[1]?.message).toContain('http://hdp.fhir.health.gov.il/');
      expect(advisorApplied.resultIssues[2]?.message).toContain('http://fhir.health.gov.il/');
    });

    it.each([
      'http://fhir.health.gov.il/cs/city-symbol',
      'http://fhir.health.gov.il/cs/paying-entity-moh',
      'http://fhir.health.gov.il/cs/department-type-moh',
      'http://fhir.health.gov.il/cs/il-hdp-information-buckets',
      'http://hdp.fhir.health.gov.il/cs/hdp-local-bucket',
      'http://fhir.dgmc.health.gov.il/cs/nmr-hmo-code',
      'http://fhir.b-zion.health.gov.il/cs/cml-internal-drug-code',
      'http://fhir.Wolfson.health.gov.il/CodeSystem/cml-monitor-combo',
      'http://israeldrugs.health.gov.il',
    ])('recognizes Israeli MoH / HDP / DGMC CodeSystem URL %s offline without terminology-codesystem-unresolvable', async systemUrl => {
      expect(validateCodeSystemUrl(systemUrl)).toEqual({ valid: true });
      const cache = new ValueSetCache();
      const vsValidator = new ValueSetValidator(cache, undefined, []);
      vsValidator.setResolutionConfig({
        strategy: 'local-only',
        servers: [],
        serverDelegation: { expandValueSets: false, validateCodes: false, cacheResults: false, cacheTTLSeconds: 0 },
      });
      const issues = await validateExternalCodeSystems(
        [{ system: systemUrl, code: '10' }],
        'Patient.extension[0].valueCoding',
        vsValidator,
        'R4',
        undefined,
        cache,
        new CodeSystemReferenceLookupCache(),
      );
      expect(issues.filter(issue => issue.code === 'terminology-codesystem-unresolvable')).toEqual([]);
    });

    it('validates 9-digit left-zero-padded Israeli Teudat Zehut Luhn Mod-10 check digits and wires default info / bestPractice warning severity', async () => {
      const validIds = ['000000018', '123456782', '034567891', '002468130', '000000000'];
      for (const id of validIds) {
        expect(hasInvalidIlNationalIdFormat(id), id).toBe(false);
        expect(hasInvalidIlNationalIdCheckDigit(id), id).toBe(false);
        expect(validateDachIdentifierCheckDigit(IL_NATIONAL_ID_SYSTEM, id), id).toBeUndefined();
        expect(validateDachIdentifier({ system: IL_NATIONAL_ID_SYSTEM, value: id }), id).toEqual([]);
      }

      const invalidCheckDigitIds = ['000000019', '123456789', '034567899', '002468135'];
      for (const id of invalidCheckDigitIds) {
        expect(hasInvalidIlNationalIdFormat(id), id).toBe(false);
        expect(hasInvalidIlNationalIdCheckDigit(id), id).toBe(true);
        expect(validateDachIdentifierCheckDigit(IL_NATIONAL_ID_SYSTEM, id), id).toMatchObject({
          kind: 'il-national-id',
          reason: 'il-national-id-check-digit',
        });
      }

      const invalidFormatIds = ['', '18', '12345678', '0000000180', '12345678A', '000-00018'];
      for (const id of invalidFormatIds) {
        expect(hasInvalidIlNationalIdFormat(id), id).toBe(true);
        expect(validateDachIdentifierCheckDigit(IL_NATIONAL_ID_SYSTEM, id), id).toMatchObject({
          kind: 'il-national-id',
          reason: 'il-national-id-format',
        });
      }

      if (!BUNDLED_PROFILES_DIR) return;
      const validator = new RecordsValidator({
        packageCachePath: BUNDLED_PROFILES_DIR,
        bundledProfilesPath: BUNDLED_PROFILES_DIR,
        autoDownload: false,
        preloadPackageInventory: false,
        prewarmProfileSource: false,
        terminologyResolution: { strategy: 'local-only' },
        terminologyPackageDirectories: [BUNDLED_PROFILES_DIR],
      });

      const badTzPatient = {
        resourceType: 'Patient',
        id: 'il-tz-check-test',
        identifier: [{ system: IL_NATIONAL_ID_SYSTEM, value: '000000019' }],
        name: [{ family: 'כהן', given: ['דוד'] }],
      };

      const defaultIssues = await validator.validate(badTzPatient, undefined, 'R4');
      const defaultTzIssue = defaultIssues.find(issue => issue.code === 'identifier-check-digit-invalid');
      expect(defaultTzIssue).toMatchObject({
        code: 'identifier-check-digit-invalid',
        severity: 'information',
        path: 'Patient.identifier[0].value',
      });

      const warningSettings = {
        ...getDefaultEngineValidationSettingsForVersion('R4'),
        bestPracticeSeverity: 'warning' as const,
      };
      const warningIssues = await validator.validate(badTzPatient, undefined, 'R4', warningSettings);
      const elevatedTzIssue = warningIssues.find(issue => issue.code === 'identifier-check-digit-invalid');
      expect(elevatedTzIssue).toMatchObject({
        code: 'identifier-check-digit-invalid',
        severity: 'warning',
        path: 'Patient.identifier[0].value',
      });
    }, 30_000);

    it('validates live 4-layer dgmc-med-request-order → il-hdp → il-core → MedicationRequest inheritance, Hebrew displays, and Teudat Zehut', async () => {
      const baseMedReq = loadBundledCoreSd('MedicationRequest');
      if (!baseMedReq || !BUNDLED_PROFILES_DIR) return;

      const storeDir = createTempDir('fg3-il-4layer-');
      linkBundledCoreIntoStore(storeDir, true);

      const ilCoreMedReqUrl = 'http://fhir.health.gov.il/StructureDefinition/il-core-medication-request';
      const ilHdpMedReqUrl = 'http://hdp.fhir.health.gov.il/StructureDefinition/il-hdp-medication-request';
      const dgmcMedReqUrl = 'http://fhir.dgmc.health.gov.il/StructureDefinition/dgmc-med-request-order';
      const orderTypeExtUrl = 'http://fhir.dgmc.health.gov.il/StructureDefinition/ext-medication-order-type';
      const hdpBucketsCsUrl = 'http://fhir.health.gov.il/cs/il-hdp-information-buckets';
      const hdpBucketsVsUrl = 'http://fhir.health.gov.il/ValueSet/il-hdp-information-buckets';
      const kupotHolimCsUrl = 'http://fhir.dgmc.health.gov.il/cs/nmr-hmo-code';
      const kupotHolimVsUrl = 'http://fhir.dgmc.health.gov.il/ValueSet/nmr-hmo-code';
      const medCategoryCsUrl = 'http://fhir.health.gov.il/cs/il-core-medication-request-category';
      const medCategoryVsUrl = 'http://fhir.health.gov.il/ValueSet/il-core-medication-request-category';

      // Layer 2: il.core.fhir.r4#0.22.0 (derives from R4 MedicationRequest)
      writeTestPackage(
        storeDir,
        'il.core.fhir.r4#0.22.0',
        {
          name: 'il.core.fhir.r4',
          version: '0.22.0',
          fhirVersions: ['4.0.1'],
          dependencies: {
            'hl7.fhir.r4.core': '4.0.1',
            'hl7.fhir.uv.extensions.r4': '5.3.0-ballot-tc1',
          },
        },
        [
          {
            filename: 'CodeSystem-il-hdp-information-buckets.json',
            resource: {
              resourceType: 'CodeSystem',
              id: 'il-hdp-information-buckets',
              url: hdpBucketsCsUrl,
              version: '0.22.0',
              name: 'HDPInformationBuckets',
              status: 'active',
              content: 'complete',
              concept: [
                { code: 'medications', display: 'תרופות' },
                { code: 'diagnoses', display: 'אבחנות' },
              ],
            },
          },
          {
            filename: 'ValueSet-il-hdp-information-buckets.json',
            resource: {
              resourceType: 'ValueSet',
              id: 'il-hdp-information-buckets-vs',
              url: hdpBucketsVsUrl,
              version: '0.22.0',
              name: 'HDPInformationBucketsVS',
              status: 'active',
              compose: { include: [{ system: hdpBucketsCsUrl }] },
            },
          },
          {
            filename: 'CodeSystem-il-core-medication-request-category.json',
            resource: {
              resourceType: 'CodeSystem',
              id: 'il-core-medication-request-category',
              url: medCategoryCsUrl,
              version: '0.22.0',
              name: 'ILCoreMedicationRequestCategory',
              status: 'active',
              content: 'complete',
              concept: [
                { code: 'inpatient', display: 'אשפוז' },
                { code: 'community', display: 'קהילה' },
              ],
            },
          },
          {
            filename: 'ValueSet-il-core-medication-request-category.json',
            resource: {
              resourceType: 'ValueSet',
              id: 'il-core-medication-request-category-vs',
              url: medCategoryVsUrl,
              version: '0.22.0',
              name: 'ILCoreMedicationRequestCategoryVS',
              status: 'active',
              compose: { include: [{ system: medCategoryCsUrl }] },
            },
          },
          {
            filename: 'StructureDefinition-il-core-medication-request.json',
            resource: {
              resourceType: 'StructureDefinition',
              id: 'il-core-medication-request',
              url: ilCoreMedReqUrl,
              version: '0.22.0',
              name: 'ILCoreMedicationRequest',
              status: 'active',
              fhirVersion: '4.0.1',
              kind: 'resource',
              abstract: false,
              type: 'MedicationRequest',
              baseDefinition: 'http://hl7.org/fhir/StructureDefinition/MedicationRequest',
              derivation: 'constraint',
              differential: {
                element: [
                  { id: 'MedicationRequest', path: 'MedicationRequest' },
                  {
                    id: 'MedicationRequest.category',
                    path: 'MedicationRequest.category',
                    min: 1,
                    binding: { strength: 'required', valueSet: medCategoryVsUrl },
                  },
                  { id: 'MedicationRequest.requester', path: 'MedicationRequest.requester', min: 1 },
                ],
              },
            },
          },
        ],
      );

      // Layer 3: il.hdp.fhir.r4#0.6.0 (derives from il-core-medication-request)
      writeTestPackage(
        storeDir,
        'il.hdp.fhir.r4#0.6.0',
        {
          name: 'il.hdp.fhir.r4',
          version: '0.6.0',
          fhirVersions: ['4.0.1'],
          dependencies: { 'il.core.fhir.r4': '0.22.0' },
        },
        [
          {
            filename: 'StructureDefinition-il-hdp-medication-request.json',
            resource: {
              resourceType: 'StructureDefinition',
              id: 'il-hdp-medication-request',
              url: ilHdpMedReqUrl,
              version: '0.6.0',
              name: 'ILHDPMedicationRequest',
              status: 'active',
              fhirVersion: '4.0.1',
              kind: 'resource',
              abstract: false,
              type: 'MedicationRequest',
              baseDefinition: ilCoreMedReqUrl,
              derivation: 'constraint',
              differential: {
                element: [
                  { id: 'MedicationRequest', path: 'MedicationRequest' },
                  { id: 'MedicationRequest.identifier', path: 'MedicationRequest.identifier', min: 1 },
                  { id: 'MedicationRequest.authoredOn', path: 'MedicationRequest.authoredOn', min: 1 },
                  { id: 'MedicationRequest.dosageInstruction', path: 'MedicationRequest.dosageInstruction', min: 1 },
                  { id: 'MedicationRequest.dosageInstruction.text', path: 'MedicationRequest.dosageInstruction.text', min: 1 },
                ],
              },
            },
          },
        ],
      );

      // Layer 4: il.fhir.r4.dgmc#0.11.7 (derives from il-hdp-medication-request)
      writeTestPackage(
        storeDir,
        'il.fhir.r4.dgmc#0.11.7',
        {
          name: 'il.fhir.r4.dgmc',
          version: '0.11.7',
          fhirVersions: ['4.0.1'],
          dependencies: {
            'il.hdp.fhir.r4': '0.6.0',
            'il.core.fhir.r4': '0.22.0',
          },
        },
        [
          {
            filename: 'CodeSystem-nmr-hmo-code.json',
            resource: {
              resourceType: 'CodeSystem',
              id: 'nmr-hmo-code',
              url: kupotHolimCsUrl,
              version: '0.11.7',
              name: 'NmrHmoCode',
              status: 'active',
              content: 'complete',
              concept: [
                { code: '10', display: 'כללית' },
                { code: '11', display: 'מכבי' },
                { code: '12', display: 'מאוחדת' },
                { code: '13', display: 'לאומית' },
              ],
            },
          },
          {
            filename: 'ValueSet-nmr-hmo-code.json',
            resource: {
              resourceType: 'ValueSet',
              id: 'nmr-hmo-code-vs',
              url: kupotHolimVsUrl,
              version: '0.11.7',
              name: 'NmrHmoCodeVS',
              status: 'active',
              compose: { include: [{ system: kupotHolimCsUrl }] },
            },
          },
          {
            filename: 'StructureDefinition-ext-med-order-type.json',
            resource: makeExtensionSd('ext-med-order-type', orderTypeExtUrl, '0.11.7', ['MedicationRequest'], 'code'),
          },
          {
            filename: 'StructureDefinition-dgmc-med-request-order.json',
            resource: {
              resourceType: 'StructureDefinition',
              id: 'dgmc-med-request-order',
              url: dgmcMedReqUrl,
              version: '0.11.7',
              name: 'DgmcMedRequestOrder',
              status: 'active',
              fhirVersion: '4.0.1',
              kind: 'resource',
              abstract: false,
              type: 'MedicationRequest',
              baseDefinition: ilHdpMedReqUrl,
              derivation: 'constraint',
              differential: {
                element: [
                  { id: 'MedicationRequest', path: 'MedicationRequest' },
                  { id: 'MedicationRequest.id', path: 'MedicationRequest.id', min: 1 },
                  {
                    id: 'MedicationRequest.extension',
                    path: 'MedicationRequest.extension',
                    min: 1,
                    slicing: { discriminator: [{ type: 'value', path: 'url' }], rules: 'open' },
                  },
                  {
                    id: 'MedicationRequest.extension:orderType',
                    path: 'MedicationRequest.extension',
                    sliceName: 'orderType',
                    min: 1,
                    max: '1',
                    type: [{ code: 'Extension', profile: [orderTypeExtUrl] }],
                  },
                  { id: 'MedicationRequest.encounter', path: 'MedicationRequest.encounter', min: 1 },
                  {
                    id: 'MedicationRequest.reasonCode',
                    path: 'MedicationRequest.reasonCode',
                    binding: { strength: 'required', valueSet: kupotHolimVsUrl },
                  },
                ],
              },
            },
          },
        ],
      );

      const validator = new RecordsValidator({
        packageCachePath: storeDir,
        bundledProfilesPath: storeDir,
        autoDownload: false,
        preloadPackageInventory: false,
        prewarmProfileSource: false,
        terminologyResolution: { strategy: 'local-only' },
        terminologyPackageDirectories: [storeDir],
      });

      const makeDgmcOrder = (overrides?: Partial<Record<string, unknown>>) => ({
        resourceType: 'MedicationRequest',
        id: 'dgmc-order-001',
        meta: {
          profile: [dgmcMedReqUrl],
        },
        extension: [
          {
            url: orderTypeExtUrl,
            valueCode: 'Continuous',
          },
        ],
        identifier: [
          {
            system: 'http://fhir.b-zion.health.gov.il/identifier/cml-med-order',
            value: 'ORD-2026-9901',
          },
        ],
        status: 'active',
        intent: 'order',
        category: [
          {
            coding: [
              {
                system: medCategoryCsUrl,
                code: 'inpatient',
                display: 'אשפוז',
              },
            ],
          },
        ],
        medicationCodeableConcept: {
          coding: [
            {
              system: 'http://fhir.b-zion.health.gov.il/cs/cml-internal-drug-code',
              code: '96',
              display: 'אמוקסיצילין 500 מ"ג',
            },
          ],
          text: 'אמוקסיצילין 500 מ"ג',
        },
        subject: {
          reference: 'Patient/il-patient-1',
          identifier: {
            system: IL_NATIONAL_ID_SYSTEM,
            value: '000000018',
          },
          display: 'דוד כהן',
        },
        encounter: { reference: 'Encounter/dgmc-enc-1' },
        authoredOn: '2026-12-27T09:00:00+02:00',
        requester: {
          reference: 'Practitioner/dgmc-prac-1',
          identifier: {
            system: IL_NATIONAL_ID_SYSTEM,
            value: '123456782',
          },
        },
        reasonCode: [
          {
            coding: [
              {
                system: kupotHolimCsUrl,
                code: '10',
                display: 'כללית',
              },
            ],
          },
        ],
        dosageInstruction: [
          {
            text: 'טבליה אחת פעמיים ביום דרך הפה',
            doseAndRate: [
              {
                doseQuantity: {
                  value: 500,
                  unit: 'mg',
                  system: 'http://unitsofmeasure.org',
                  code: 'mg',
                },
              },
            ],
          },
        ],
        ...overrides,
      });

      await withScopedPackageDirectories(storeDir, async () => {
        const warningSettings = {
          ...getDefaultEngineValidationSettingsForVersion('R4'),
          bestPracticeSeverity: 'warning' as const,
        };
        // Valid 4-layer DGMC order with Hebrew displays and valid Teudat Zehut passes with 0 errors and 0 TZ warnings.
        const validIssues = await validator.validate(makeDgmcOrder(), undefined, 'R4', warningSettings);
        expect(validIssues.filter(issue => issue.severity === 'error')).toEqual([]);
        expect(validIssues.filter(issue => issue.code === 'terminology-display-mismatch')).toEqual([]);
        expect(validIssues.filter(issue => issue.code === 'terminology-codesystem-unresolvable')).toEqual([]);
        expect(validIssues.filter(issue => issue.code === 'identifier-check-digit-invalid')).toEqual([]);

        // Layer 2 (il-core-medication-request) constraint: missing requester + wrong Hebrew display on category.
        const missingIlCoreIssues = await validator.validate(
          makeDgmcOrder({
            requester: undefined,
            category: [{ coding: [{ system: medCategoryCsUrl, code: 'inpatient', display: 'קהילה' }] }],
          }),
          undefined,
          'R4',
        );
        expect(missingIlCoreIssues.some(issue => issue.severity === 'error' && issue.path === 'MedicationRequest.requester')).toBe(true);
        expect(missingIlCoreIssues.some(issue => issue.code === 'terminology-display-mismatch')).toBe(true);

        // Layer 3 (il-hdp-medication-request) constraint: missing authoredOn.
        const missingHdpIssues = await validator.validate(makeDgmcOrder({ authoredOn: undefined }), undefined, 'R4');
        expect(missingHdpIssues.some(issue => issue.severity === 'error' && issue.path === 'MedicationRequest.authoredOn')).toBe(true);

        // Layer 4 (dgmc-med-request-order) constraint: missing required orderType extension slice + invalid Teudat Zehut check digit.
        const missingDgmcIssues = await validator.validate(
          makeDgmcOrder({
            extension: undefined,
            subject: {
              reference: 'Patient/il-patient-1',
              identifier: { system: IL_NATIONAL_ID_SYSTEM, value: '000000019' },
            },
          }),
          undefined,
          'R4',
          warningSettings,
        );
        expect(missingDgmcIssues.some(issue => issue.severity === 'error' && issue.path?.startsWith('MedicationRequest.extension'))).toBe(true);
        expect(missingDgmcIssues.some(issue => issue.code === 'identifier-check-digit-invalid' && issue.severity === 'warning')).toBe(true);
      });
    }, 30_000);
  });
});
