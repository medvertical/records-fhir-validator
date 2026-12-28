import type { ValidationIssue } from '@records-fhir/validation-types';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildBundleDocumentContextIssues, getTargetProfileBlockingIssues } from '../core/bundle-document-context.js';
import { buildBundleEntrySliceConformanceIssues, type BundleDocumentContextChildResult } from '../core/bundle-entry-slice-conformance.js';
import { resolveDefaultBundledProfilesPath } from '../core/sd-loader-bundled-path.js';
import { loadFromLocalCache } from '../core/sd-loader-filesystem.js';
import { StructureDefinitionLoader } from '../core/structure-definition-loader.js';
import type { StructureDefinition } from '../core/structure-definition-types.js';
import { RecordsValidator } from '../core/validator-engine.js';
import { lookupProfilePackageProvenance, recordProfilePackageProvenance } from '../package/canonical-pin-context.js';
import { detectKnownPackageForProfile } from '../package/package-profile-patterns.js';
import { extractElementObligations, validateInstanceObligations } from '../validators/obligation-instance-validator.js';

const BUNDLED_PROFILES_DIR = resolveDefaultBundledProfilesPath();
const CITIZENSHIP_URL = 'http://hl7.org/fhir/StructureDefinition/patient-citizenship';
const PATIENT_URL = 'http://hl7.org/fhir/StructureDefinition/Patient';

function makePackage(
  storeDir: string,
  packageDirName: string,
  manifest: Record<string, unknown>,
  profiles: Array<{ filename: string; sd: Record<string, unknown> }>,
): string {
  const pkgDir = path.join(storeDir, packageDirName, 'package');
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify(manifest));
  const files: Array<Record<string, unknown>> = [];
  for (const { filename, sd } of profiles) {
    writeFileSync(path.join(pkgDir, filename), JSON.stringify(sd));
    files.push({
      filename,
      resourceType: 'StructureDefinition',
      id: sd.id,
      url: sd.url,
      version: sd.version,
      kind: sd.kind,
      type: sd.type,
    });
  }
  writeFileSync(path.join(pkgDir, '.index.json'), JSON.stringify({ 'index-version': 1, files }));
  return pkgDir;
}

function citizenshipSd(version: string, expressions: string[]): Record<string, unknown> {
  return {
    resourceType: 'StructureDefinition',
    id: 'patient-citizenship',
    url: CITIZENSHIP_URL,
    version,
    name: 'Citizenship',
    status: 'active',
    fhirVersion: '4.0.1',
    kind: 'complex-type',
    abstract: false,
    context: expressions.map(expression => ({ type: 'element', expression })),
    type: 'Extension',
    baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Extension',
    derivation: 'constraint',
  };
}

function contextExpressions(sd: StructureDefinition | null): string[] {
  const raw = (sd as { context?: unknown } | null)?.context;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((entry): entry is { expression: string } =>
      typeof entry === 'object' && entry !== null && typeof (entry as { expression?: unknown }).expression === 'string')
    .map(entry => entry.expression);
}

describe('WP-5: CH-Core 100%, EU-EPS non-cascading example URLs & HL7 Europe / Xt-EHR EEHRxF readiness', () => {
  const tempDirs: string[] = [];

  function createTempDir(prefix: string): string {
    const dir = mkdtempSync(path.join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  describe('1. Active package closure & HL7 Extensions Pack precedence over bundled R4 core', () => {
    it('prefers hl7.fhir.uv.extensions.r4 across stores and in pinned/closure lookups without shadowing core resources', async () => {
      const bundledStore = createTempDir('wp5-bundled-');
      const userStore = createTempDir('wp5-user-');

      makePackage(
        bundledStore,
        'hl7.fhir.r4.core#4.0.1',
        { name: 'hl7.fhir.r4.core', version: '4.0.1', fhirVersions: ['4.0.1'] },
        [
          { filename: 'StructureDefinition-patient-citizenship.json', sd: citizenshipSd('4.0.1', ['Patient']) },
          {
            filename: 'StructureDefinition-Patient.json',
            sd: {
              resourceType: 'StructureDefinition',
              id: 'Patient',
              url: PATIENT_URL,
              version: '4.0.1',
              name: 'Patient',
              status: 'active',
              fhirVersion: '4.0.1',
              kind: 'resource',
              abstract: false,
              type: 'Patient',
            },
          },
        ],
      );
      makePackage(
        bundledStore,
        'hl7.fhir.uv.extensions.r4#5.4.0',
        { name: 'hl7.fhir.uv.extensions.r4', version: '5.4.0', fhirVersions: ['4.0.1'] },
        [
          {
            filename: 'StructureDefinition-patient-citizenship.json',
            sd: citizenshipSd('5.4.0', ['Patient', 'RelatedPerson', 'Person']),
          },
          // Guard: even if a non-Extension SD existed under extensions pack, base FHIR types must stay on core.
          {
            filename: 'StructureDefinition-Patient.json',
            sd: {
              resourceType: 'StructureDefinition',
              id: 'Patient',
              url: PATIENT_URL,
              version: '5.4.0',
              name: 'ShadowPatient',
              status: 'active',
              fhirVersion: '4.0.1',
              kind: 'resource',
              abstract: false,
              type: 'Patient',
            },
          },
        ],
      );
      makePackage(
        userStore,
        'hl7.fhir.uv.extensions.r4#5.4.1',
        { name: 'hl7.fhir.uv.extensions.r4', version: '5.4.1', fhirVersions: ['4.0.1'] },
        [
          {
            filename: 'StructureDefinition-patient-citizenship.json',
            sd: citizenshipSd('5.4.1', ['Patient', 'RelatedPerson', 'Person']),
          },
        ],
      );
      makePackage(
        userStore,
        'hl7.fhir.uv.extensions.r4#5.3.0-ballot-tc1',
        { name: 'hl7.fhir.uv.extensions.r4', version: '5.3.0-ballot-tc1', fhirVersions: ['4.0.1'] },
        [
          {
            filename: 'StructureDefinition-patient-citizenship.json',
            sd: citizenshipSd('5.3.0-ballot-tc1', ['Patient', 'RelatedPerson', 'Person']),
          },
        ],
      );
      const chCoreDir = makePackage(
        userStore,
        'ch.fhir.ig.ch-core#6.0.0',
        {
          name: 'ch.fhir.ig.ch-core',
          version: '6.0.0',
          fhirVersions: ['4.0.1'],
          dependencies: {
            'hl7.fhir.r4.core': '4.0.1',
            'hl7.fhir.uv.extensions.r4': '5.3.0-ballot-tc1',
          },
        },
        [
          {
            filename: 'StructureDefinition-ch-core-relatedperson.json',
            sd: {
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

      // (a) Cross-store unpinned lookup must not stop early at bundled hl7.fhir.r4.core#4.0.1 when 5.4.1 lives in userStore.
      const unpinned = await loadFromLocalCache(CITIZENSHIP_URL, [bundledStore, userStore], 'R4');
      expect(unpinned?.version).toBe('5.4.1');
      expect(lookupProfilePackageProvenance(unpinned!)?.name).toBe('hl7.fhir.uv.extensions.r4');
      expect(contextExpressions(unpinned)).toContain('RelatedPerson');

      // (b) Explicit pre-release pin (ch-core#6.0.0's declared dep) must beat bundled R4 core 4.0.1 release.
      const pinned = await loadFromLocalCache(CITIZENSHIP_URL, [bundledStore, userStore], 'R4', {
        'hl7.fhir.r4.core': '4.0.1',
        'hl7.fhir.uv.extensions.r4': '5.3.0-ballot-tc1',
      });
      expect(pinned?.version).toBe('5.3.0-ballot-tc1');
      expect(contextExpressions(pinned)).toContain('RelatedPerson');

      // (c) Active closure-scoped lookup via loadReferencedProfile resolves ch-core#6.0.0's declared 5.3.0-ballot-tc1.
      const loader = new StructureDefinitionLoader(userStore, bundledStore, {
        autoDownload: false,
        preloadPackageInventory: false,
        prewarmProfileSource: false,
      });
      const chCoreRelatedPerson: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://fhir.ch/ig/ch-core/StructureDefinition/ch-core-relatedperson',
        version: '6.0.0',
        name: 'CHCoreRelatedPerson',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'RelatedPerson',
      };
      recordProfilePackageProvenance(chCoreRelatedPerson, 'ch.fhir.ig.ch-core#6.0.0', chCoreDir);
      const closureExtension = await loader.loadReferencedProfile(CITIZENSHIP_URL, chCoreRelatedPerson, 'R4');
      expect(closureExtension?.version).toBe('5.3.0-ballot-tc1');
      expect(lookupProfilePackageProvenance(closureExtension!)?.name).toBe('hl7.fhir.uv.extensions.r4');

      // (d) Core FHIR resource definitions are never shadowed by hl7.fhir.uv.extensions.r4.
      const corePatient = await loader.loadReferencedProfile(PATIENT_URL, chCoreRelatedPerson, 'R4');
      expect(corePatient?.version).toBe('4.0.1');
      expect(lookupProfilePackageProvenance(corePatient!)?.name).toBe('hl7.fhir.r4.core');
    });

    it('validates CH-Core RelatedPerson with patient-citizenship cleanly against bundled ch.fhir.ig.ch-core#6.0.0', async () => {
      if (!BUNDLED_PROFILES_DIR) return;
      const examplePath = path.join(
        BUNDLED_PROFILES_DIR,
        'ch.fhir.ig.ch-core#6.0.0',
        'package',
        'example',
        'RelatedPerson-BiologicalFather.json',
      );
      if (!existsSync(examplePath)) return;

      const resource = JSON.parse(readFileSync(examplePath, 'utf8')) as Record<string, unknown>;
      const validator = new RecordsValidator({
        packageCachePath: BUNDLED_PROFILES_DIR,
        bundledProfilesPath: BUNDLED_PROFILES_DIR,
        autoDownload: false,
        preloadPackageInventory: false,
        prewarmProfileSource: false,
        terminologyResolution: { strategy: 'local-only' },
        terminologyPackageDirectories: [BUNDLED_PROFILES_DIR],
      });

      const issues = await validator.validate(resource, undefined, 'R4');
      const errors = issues.filter(issue => issue.severity === 'error');
      expect(errors.filter(issue => issue.code === 'profile-extension-context-wrong')).toEqual([]);
      expect(errors).toEqual([]);
    }, 60_000);
  });

  describe('2. Non-cascading structural-example-url in Document Bundles', () => {
    const exampleUrlIssue: ValidationIssue = {
      aspect: 'structural',
      severity: 'error',
      code: 'structural-example-url',
      path: 'Patient.identifier[0].system',
      message: 'Example URLs are not allowed in this context (http://example.org/identifier-1)',
    };
    const missingRequiredIssue: ValidationIssue = {
      aspect: 'structural',
      severity: 'error',
      code: 'structural-cardinality-min',
      path: 'Patient.name',
      message: 'Missing required element Patient.name',
    };

    it('excludes structural-example-url from target-profile and bundle-entry slice blocking while preserving real errors', () => {
      expect(getTargetProfileBlockingIssues([exampleUrlIssue])).toEqual([]);
      expect(getTargetProfileBlockingIssues([exampleUrlIssue, missingRequiredIssue])).toEqual([missingRequiredIssue]);

      const patient = {
        resourceType: 'Patient',
        id: 'pat-1',
        meta: { profile: ['http://hl7.eu/fhir/eps/StructureDefinition/patient-eu-eps'] },
      };
      const composition = {
        resourceType: 'Composition',
        id: 'comp-1',
        section: [{ entry: [{ reference: 'urn:uuid:pat-1' }] }],
      };
      const bundle = {
        resourceType: 'Bundle',
        type: 'document',
        entry: [
          { fullUrl: 'urn:uuid:comp-1', resource: composition },
          { fullUrl: 'urn:uuid:pat-1', resource: patient },
        ],
      };
      const bundleStructureDef: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://hl7.eu/fhir/eps/StructureDefinition/bundle-eu-eps',
        name: 'BundleEuEps',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Bundle',
        snapshot: {
          element: [
            { id: 'Bundle.entry:patient', path: 'Bundle.entry', sliceName: 'patient', min: 1, max: '1' },
            {
              id: 'Bundle.entry:patient.resource',
              path: 'Bundle.entry.resource',
              min: 1,
              max: '1',
              type: [{ code: 'Patient', profile: ['http://hl7.eu/fhir/eps/StructureDefinition/patient-eu-eps'] }],
            },
          ],
        },
      };

      const childrenWithOnlyExampleUrl: BundleDocumentContextChildResult[] = [
        { index: 0, resourceType: 'Composition', entryResource: composition, issues: [] },
        { index: 1, resourceType: 'Patient', entryResource: patient, issues: [exampleUrlIssue] },
      ];
      expect(buildBundleEntrySliceConformanceIssues(bundle, childrenWithOnlyExampleUrl, bundleStructureDef)).toEqual([]);
      expect(buildBundleDocumentContextIssues(bundle, childrenWithOnlyExampleUrl, bundleStructureDef)).toEqual([]);

      const childrenWithRealError: BundleDocumentContextChildResult[] = [
        { index: 0, resourceType: 'Composition', entryResource: composition, issues: [] },
        { index: 1, resourceType: 'Patient', entryResource: patient, issues: [exampleUrlIssue, missingRequiredIssue] },
      ];
      expect(buildBundleEntrySliceConformanceIssues(bundle, childrenWithRealError, bundleStructureDef)).toContainEqual(
        expect.objectContaining({ ruleId: 'bundle-entry-slice-profile-match-failed' }),
      );
      expect(buildBundleDocumentContextIssues(bundle, childrenWithRealError, bundleStructureDef)).toContainEqual(
        expect.objectContaining({ ruleId: 'profile-targetprofile-match-failed' }),
      );
    });

    it('keeps structural-example-url on the offending Patient element without cascading reference-target-profile-noncompliant in a Document Bundle', async () => {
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

      const patientProfileUrl = 'http://hl7.eu/fhir/test/StructureDefinition/patient-eu-example-url-test';
      const compositionProfileUrl = 'http://hl7.eu/fhir/test/StructureDefinition/composition-eu-example-url-test';
      const conditionProfileUrl = 'http://hl7.eu/fhir/test/StructureDefinition/condition-eu-example-url-test';

      const r4CoreDir = path.join(BUNDLED_PROFILES_DIR, 'hl7.fhir.r4.core#4.0.1', 'package');
      const loadBaseSd = (type: string): StructureDefinition | null => {
        const filePath = path.join(r4CoreDir, `StructureDefinition-${type}.json`);
        return existsSync(filePath) ? (JSON.parse(readFileSync(filePath, 'utf8')) as StructureDefinition) : null;
      };
      const basePatient = loadBaseSd('Patient');
      const baseComposition = loadBaseSd('Composition');
      const baseCondition = loadBaseSd('Condition');
      if (!basePatient?.snapshot || !baseComposition?.snapshot || !baseCondition?.snapshot) return;

      const patientProfile: StructureDefinition = {
        ...structuredClone(basePatient),
        id: 'patient-eu-example-url-test',
        url: patientProfileUrl,
        version: '1.0.0',
        name: 'PatientEuExampleUrlTest',
        baseDefinition: basePatient.url,
        derivation: 'constraint',
        snapshot: {
          element: basePatient.snapshot.element.map(el =>
            el.path === 'Patient.name' ? { ...el, min: 1 } : el),
        },
      };
      const compositionProfile: StructureDefinition = {
        ...structuredClone(baseComposition),
        id: 'composition-eu-example-url-test',
        url: compositionProfileUrl,
        version: '1.0.0',
        name: 'CompositionEuExampleUrlTest',
        baseDefinition: baseComposition.url,
        derivation: 'constraint',
        snapshot: {
          element: baseComposition.snapshot.element.map(el =>
            el.path === 'Composition.subject'
              ? { ...el, min: 1, type: [{ code: 'Reference', targetProfile: [patientProfileUrl] }] }
              : el),
        },
      };
      const conditionProfile: StructureDefinition = {
        ...structuredClone(baseCondition),
        id: 'condition-eu-example-url-test',
        url: conditionProfileUrl,
        version: '1.0.0',
        name: 'ConditionEuExampleUrlTest',
        baseDefinition: baseCondition.url,
        derivation: 'constraint',
        snapshot: {
          element: baseCondition.snapshot.element.map(el =>
            el.path === 'Condition.subject'
              ? { ...el, type: [{ code: 'Reference', targetProfile: [patientProfileUrl] }] }
              : el),
        },
      };

      const sdLoader = validator.getSdLoader();
      sdLoader?.registerExternalProfile(patientProfile, 'R4');
      sdLoader?.registerExternalProfile(compositionProfile, 'R4');
      sdLoader?.registerExternalProfile(conditionProfile, 'R4');

      const makeDocumentBundle = (includePatientName: boolean) => ({
        resourceType: 'Bundle',
        id: 'doc-bundle-example-url',
        identifier: { system: 'urn:ietf:rfc:3986', value: 'urn:uuid:11111111-2222-4333-8444-555555555555' },
        type: 'document',
        timestamp: '2026-12-26T10:00:00Z',
        entry: [
          {
            fullUrl: 'urn:uuid:comp-1',
            resource: {
              resourceType: 'Composition',
              id: 'comp-1',
              meta: { profile: [compositionProfileUrl] },
              status: 'final',
              type: { coding: [{ system: 'http://loinc.org', code: '60591-5', display: 'Patient summary Document' }] },
              subject: { reference: 'urn:uuid:pat-1' },
              date: '2026-12-26T10:00:00Z',
              author: [{ display: 'Dr. EU' }],
              title: 'European Patient Summary',
              section: [{ title: 'Problems', entry: [{ reference: 'urn:uuid:cond-1' }] }],
            },
          },
          {
            fullUrl: 'urn:uuid:pat-1',
            resource: {
              resourceType: 'Patient',
              id: 'pat-1',
              meta: { profile: [patientProfileUrl] },
              identifier: [{ system: 'http://example.org/identifier-1', value: 'PAT-1' }],
              ...(includePatientName ? { name: [{ family: 'Mustermann', given: ['Erika'] }] } : {}),
            },
          },
          {
            fullUrl: 'urn:uuid:cond-1',
            resource: {
              resourceType: 'Condition',
              id: 'cond-1',
              meta: { profile: [conditionProfileUrl] },
              clinicalStatus: {
                coding: [{ system: 'http://terminology.hl7.org/CodeSystem/condition-clinical', code: 'active' }],
              },
              subject: { reference: 'urn:uuid:pat-1' },
            },
          },
        ],
      });

      const previousPackageCache = process.env.FHIR_PACKAGE_CACHE_PATH;
      process.env.FHIR_PACKAGE_CACHE_PATH = BUNDLED_PROFILES_DIR;
      try {
        const exampleUrlOnlyIssues = await validator.validate(makeDocumentBundle(true), undefined, 'R4');
        const exampleUrlOnlyErrors = exampleUrlOnlyIssues.filter(issue => issue.severity === 'error');
        expect(exampleUrlOnlyErrors.filter(issue => issue.code === 'structural-example-url')).toHaveLength(1);
        expect(exampleUrlOnlyErrors.filter(issue => issue.code === 'reference-target-profile-noncompliant')).toEqual([]);
        expect(exampleUrlOnlyErrors.filter(issue => issue.ruleId === 'profile-targetprofile-match-failed')).toEqual([]);

        // Genuine profile defect on Patient (missing required Patient.name) must still trigger target-profile failure.
        const realDefectIssues = await validator.validate(makeDocumentBundle(false), undefined, 'R4');
        const realDefectErrors = realDefectIssues.filter(issue => issue.severity === 'error');
        expect(realDefectErrors.some(issue => issue.code === 'reference-target-profile-noncompliant')).toBe(true);
      } finally {
        if (previousPackageCache === undefined) delete process.env.FHIR_PACKAGE_CACHE_PATH;
        else process.env.FHIR_PACKAGE_CACHE_PATH = previousPackageCache;
      }
    }, 60_000);
  });

  describe('3. HL7 Europe & Xt-EHR EEHRxF canonical auto-routing and actor obligations', () => {
    it.each([
      ['http://hl7.eu/fhir/laboratory/StructureDefinition/Bundle-eu-lab', 'hl7.fhir.eu.laboratory'],
      ['http://hl7.eu/fhir/hdr/StructureDefinition/bundle-eu-hdr', 'hl7.fhir.eu.hdr'],
      ['http://hl7.eu/fhir/imaging/StructureDefinition/AdverseEventEuImaging', 'hl7.fhir.eu.imaging'],
      ['http://hl7.eu/fhir/mpd/StructureDefinition/MedicationRequest-eu-mpd', 'hl7.fhir.eu.mpd'],
      ['http://hl7.eu/fhir/extensions/StructureDefinition/composition-diagnosticReportReference', 'hl7.fhir.eu.extensions.r4'],
      ['http://xt-ehr.eu/fhir/models/StructureDefinition/EHDSAddress', 'xtehr.eu.ehds.models'],
      ['http://www.xt-ehr.eu/fhir/models/StructureDefinition/EHDSPatient', 'xtehr.eu.ehds.models'],
      ['http://hl7.eu/fhir/eps/StructureDefinition/bundle-eu-eps', 'hl7.fhir.eu.eps'],
      ['http://hl7.eu/fhir/base/StructureDefinition/patient-eu-core', 'hl7.fhir.eu.base'],
    ])('auto-routes %s → %s', (canonicalUrl, expectedPackageId) => {
      const match = detectKnownPackageForProfile(canonicalUrl);
      expect(match?.packageId).toBe(expectedPackageId);
    });

    it('evaluates producer and consumer obligations on bundled hl7.fhir.eu.hdr and hl7.fhir.eu.eps profiles', () => {
      if (!BUNDLED_PROFILES_DIR) return;
      const hdrPath = path.join(
        BUNDLED_PROFILES_DIR,
        'hl7.fhir.eu.hdr#0.1.0-ballot',
        'package',
        'StructureDefinition-allergyIntolerance-obl-eu-hdr.json',
      );
      const epsPath = path.join(
        BUNDLED_PROFILES_DIR,
        'hl7.fhir.eu.eps#1.0.0-ci-build',
        'package',
        'StructureDefinition-allergyintolerance-obl-eu-eps.json',
      );
      if (!existsSync(hdrPath) || !existsSync(epsPath)) return;

      const hdrSd = JSON.parse(readFileSync(hdrPath, 'utf8')) as StructureDefinition;
      const epsSd = JSON.parse(readFileSync(epsPath, 'utf8')) as StructureDefinition;

      const hdrObligatedElements = (hdrSd.snapshot?.element ?? []).filter(el => extractElementObligations(el).length > 0);
      const epsObligatedElements = (epsSd.snapshot?.element ?? []).filter(el => extractElementObligations(el).length > 0);
      expect(hdrObligatedElements.length).toBeGreaterThan(0);
      expect(epsObligatedElements.length).toBeGreaterThan(0);

      const sparseAllergy = {
        resourceType: 'AllergyIntolerance',
        id: 'allergy-sparse',
        patient: { reference: 'Patient/p1' },
      };

      const hdrProducerIssues = validateInstanceObligations({
        resource: sparseAllergy,
        structureDef: hdrSd,
        actorMode: 'producer',
      });
      const hdrConsumerIssues = validateInstanceObligations({
        resource: sparseAllergy,
        structureDef: hdrSd,
        actorMode: 'consumer',
      });
      expect(hdrProducerIssues.map(issue => issue.path)).toContain('AllergyIntolerance.code');
      expect(hdrConsumerIssues.map(issue => issue.path)).toContain('AllergyIntolerance.code');
      expect(hdrProducerIssues.every(issue => issue.code === 'profile-obligation-missing')).toBe(true);

      const epsProducerIssues = validateInstanceObligations({
        resource: sparseAllergy,
        structureDef: epsSd,
        actorMode: 'producer',
      });
      const epsConsumerIssues = validateInstanceObligations({
        resource: sparseAllergy,
        structureDef: epsSd,
        actorMode: 'consumer',
      });
      expect(epsProducerIssues.map(issue => issue.path)).toContain('AllergyIntolerance.clinicalStatus');
      expect(epsConsumerIssues.map(issue => issue.path)).toContain('AllergyIntolerance.clinicalStatus');

      const populatedAllergy = {
        resourceType: 'AllergyIntolerance',
        id: 'allergy-complete',
        text: { status: 'generated', div: '<div xmlns="http://www.w3.org/1999/xhtml">Penicillin allergy</div>' },
        clinicalStatus: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/allergyintolerance-clinical', code: 'active' }] },
        type: 'allergy',
        code: { coding: [{ system: 'http://snomed.info/sct', code: '91936005', display: 'Allergy to penicillin' }] },
        patient: { reference: 'Patient/p1' },
        onsetDateTime: '2024-01-15',
      };
      expect(validateInstanceObligations({
        resource: populatedAllergy,
        structureDef: hdrSd,
        actorMode: 'producer',
      })).toEqual([]);
    });
  });
});
