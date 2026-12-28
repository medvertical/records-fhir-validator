import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runValidation } from '../cli-runner.js';
import { resolveDefaultBundledProfilesPath } from '../core/sd-loader-bundled-path.js';
import type { ElementDefinition, SlicingDefinition, StructureDefinition } from '../core/structure-definition-types.js';
import { RecordsValidator } from '../core/validator-engine.js';
import { MAX_DATATYPE_PROFILE_DEPTH } from '../validators/content-reference-profile-validator.js';
import { datatypeConformingSlices, partialDatatypeMembership, prepareDatatypeProfileConformance, withSliceInstanceEvidence } from '../validators/slice-datatype-conformance.js';
import type { SliceDefinition } from '../validators/slice-preparation-scope.js';

const BUNDLED_PROFILES_DIR = resolveDefaultBundledProfilesPath();
const DE_MED_PKG_DIR = path.join(homedir(), '.fhir', 'packages', 'de.fhir.medication#1.0.7', 'package');
const HAS_DE_MED_PACKAGE = existsSync(path.join(DE_MED_PKG_DIR, 'StructureDefinition-MedicationRequestDgMP.json'))
  && Boolean(BUNDLED_PROFILES_DIR && existsSync(BUNDLED_PROFILES_DIR));

function makeTempPackage(
  storeDir: string,
  packageDirName: string,
  manifest: Record<string, unknown>,
  profiles: StructureDefinition[],
): void {
  const pkgDir = path.join(storeDir, packageDirName, 'package');
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify(manifest));
  const files = profiles.map((sd, idx) => {
    const filename = `StructureDefinition-${sd.id ?? idx}.json`;
    writeFileSync(path.join(pkgDir, filename), JSON.stringify(sd));
    return {
      filename,
      resourceType: 'StructureDefinition',
      id: sd.id ?? `sd-${idx}`,
      url: sd.url,
      version: sd.version,
      kind: sd.kind,
      type: sd.type,
    };
  });
  writeFileSync(path.join(pkgDir, '.index.json'), JSON.stringify({ 'index-version': 1, files }));
}

function minimalCorePackageProfiles(): StructureDefinition[] {
  const sd = (
    id: string,
    kind: 'resource' | 'complex-type' | 'primitive-type',
    elements: ElementDefinition[],
    abstract = false,
  ): StructureDefinition => ({
    resourceType: 'StructureDefinition',
    id,
    url: `http://hl7.org/fhir/StructureDefinition/${id}`,
    version: '4.0.1',
    name: id,
    status: 'active',
    fhirVersion: '4.0.1',
    kind,
    abstract,
    type: id === 'SimpleQuantity' ? 'Quantity' : id,
    ...(id === 'SimpleQuantity'
      ? { baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Quantity', derivation: 'constraint' as const }
      : { derivation: 'specialization' as const }),
    snapshot: { element: elements },
  });

  return [
    sd('Element', 'complex-type', [{ id: 'Element', path: 'Element', min: 0, max: '*' }], true),
    sd('BackboneElement', 'complex-type', [{ id: 'BackboneElement', path: 'BackboneElement', min: 0, max: '*' }], true),
    sd('Quantity', 'complex-type', [
      { id: 'Quantity', path: 'Quantity', min: 0, max: '*' },
      { id: 'Quantity.value', path: 'Quantity.value', min: 0, max: '1', type: [{ code: 'decimal' }] },
      { id: 'Quantity.comparator', path: 'Quantity.comparator', min: 0, max: '1', type: [{ code: 'code' }] },
      { id: 'Quantity.unit', path: 'Quantity.unit', min: 0, max: '1', type: [{ code: 'string' }] },
      { id: 'Quantity.system', path: 'Quantity.system', min: 0, max: '1', type: [{ code: 'uri' }] },
      { id: 'Quantity.code', path: 'Quantity.code', min: 0, max: '1', type: [{ code: 'code' }] },
    ]),
    sd('SimpleQuantity', 'complex-type', [
      {
        id: 'Quantity',
        path: 'Quantity',
        min: 0,
        max: '*',
        constraint: [{
          key: 'sqty-1',
          severity: 'error',
          human: 'The comparator is not used on a SimpleQuantity',
          expression: 'comparator.empty()',
          source: 'http://hl7.org/fhir/StructureDefinition/SimpleQuantity',
        }],
      },
      { id: 'Quantity.value', path: 'Quantity.value', min: 0, max: '1', type: [{ code: 'decimal' }] },
      { id: 'Quantity.comparator', path: 'Quantity.comparator', min: 0, max: '0', type: [{ code: 'code' }] },
      { id: 'Quantity.unit', path: 'Quantity.unit', min: 0, max: '1', type: [{ code: 'string' }] },
      { id: 'Quantity.system', path: 'Quantity.system', min: 0, max: '1', type: [{ code: 'uri' }] },
      { id: 'Quantity.code', path: 'Quantity.code', min: 0, max: '1', type: [{ code: 'code' }] },
    ]),
    sd('Duration', 'complex-type', [
      { id: 'Duration', path: 'Duration', min: 0, max: '*' },
      { id: 'Duration.value', path: 'Duration.value', min: 0, max: '1', type: [{ code: 'decimal' }] },
      { id: 'Duration.comparator', path: 'Duration.comparator', min: 0, max: '1', type: [{ code: 'code' }] },
      { id: 'Duration.unit', path: 'Duration.unit', min: 0, max: '1', type: [{ code: 'string' }] },
      { id: 'Duration.system', path: 'Duration.system', min: 0, max: '1', type: [{ code: 'uri' }] },
      { id: 'Duration.code', path: 'Duration.code', min: 0, max: '1', type: [{ code: 'code' }] },
    ]),
    sd('Range', 'complex-type', [
      { id: 'Range', path: 'Range', min: 0, max: '*' },
      { id: 'Range.low', path: 'Range.low', min: 0, max: '1', type: [{ code: 'Quantity' }] },
      { id: 'Range.high', path: 'Range.high', min: 0, max: '1', type: [{ code: 'Quantity' }] },
    ]),
    sd('Period', 'complex-type', [
      { id: 'Period', path: 'Period', min: 0, max: '*' },
      { id: 'Period.start', path: 'Period.start', min: 0, max: '1', type: [{ code: 'dateTime' }] },
      { id: 'Period.end', path: 'Period.end', min: 0, max: '1', type: [{ code: 'dateTime' }] },
    ]),
    sd('CodeableConcept', 'complex-type', [
      { id: 'CodeableConcept', path: 'CodeableConcept', min: 0, max: '*' },
      { id: 'CodeableConcept.text', path: 'CodeableConcept.text', min: 0, max: '1', type: [{ code: 'string' }] },
    ]),
    sd('Reference', 'complex-type', [
      { id: 'Reference', path: 'Reference', min: 0, max: '*' },
      { id: 'Reference.reference', path: 'Reference.reference', min: 0, max: '1', type: [{ code: 'string' }] },
      { id: 'Reference.display', path: 'Reference.display', min: 0, max: '1', type: [{ code: 'string' }] },
      { id: 'Reference.identifier', path: 'Reference.identifier', min: 0, max: '1', type: [{ code: 'Identifier' }] },
    ]),
    sd('Identifier', 'complex-type', [
      { id: 'Identifier', path: 'Identifier', min: 0, max: '*' },
      { id: 'Identifier.system', path: 'Identifier.system', min: 0, max: '1', type: [{ code: 'uri' }] },
      { id: 'Identifier.value', path: 'Identifier.value', min: 0, max: '1', type: [{ code: 'string' }] },
      { id: 'Identifier.assigner', path: 'Identifier.assigner', min: 0, max: '1', type: [{ code: 'Reference' }] },
    ]),
    sd('Timing', 'complex-type', [
      { id: 'Timing', path: 'Timing', min: 0, max: '*' },
      { id: 'Timing.event', path: 'Timing.event', min: 0, max: '*', type: [{ code: 'dateTime' }] },
      { id: 'Timing.repeat', path: 'Timing.repeat', min: 0, max: '1', type: [{ code: 'Element' }] },
      { id: 'Timing.repeat.bounds[x]', path: 'Timing.repeat.bounds[x]', min: 0, max: '1', type: [{ code: 'Duration' }, { code: 'Range' }, { code: 'Period' }] },
      { id: 'Timing.repeat.count', path: 'Timing.repeat.count', min: 0, max: '1', type: [{ code: 'positiveInt' }] },
      { id: 'Timing.repeat.frequency', path: 'Timing.repeat.frequency', min: 0, max: '1', type: [{ code: 'positiveInt' }] },
      { id: 'Timing.repeat.period', path: 'Timing.repeat.period', min: 0, max: '1', type: [{ code: 'decimal' }] },
      { id: 'Timing.repeat.periodUnit', path: 'Timing.repeat.periodUnit', min: 0, max: '1', type: [{ code: 'code' }] },
      { id: 'Timing.repeat.when', path: 'Timing.repeat.when', min: 0, max: '*', type: [{ code: 'code' }] },
      { id: 'Timing.repeat.timeOfDay', path: 'Timing.repeat.timeOfDay', min: 0, max: '*', type: [{ code: 'time' }] },
    ]),
    sd('Dosage', 'complex-type', [
      { id: 'Dosage', path: 'Dosage', min: 0, max: '*' },
      { id: 'Dosage.sequence', path: 'Dosage.sequence', min: 0, max: '1', type: [{ code: 'integer' }] },
      { id: 'Dosage.text', path: 'Dosage.text', min: 0, max: '1', type: [{ code: 'string' }] },
      { id: 'Dosage.timing', path: 'Dosage.timing', min: 0, max: '1', type: [{ code: 'Timing' }] },
      { id: 'Dosage.asNeeded[x]', path: 'Dosage.asNeeded[x]', min: 0, max: '1', type: [{ code: 'boolean' }, { code: 'CodeableConcept' }] },
      { id: 'Dosage.route', path: 'Dosage.route', min: 0, max: '1', type: [{ code: 'CodeableConcept' }] },
      { id: 'Dosage.doseAndRate', path: 'Dosage.doseAndRate', min: 0, max: '*', type: [{ code: 'Element' }] },
      { id: 'Dosage.doseAndRate.dose[x]', path: 'Dosage.doseAndRate.dose[x]', min: 0, max: '1', type: [{ code: 'Range' }, { code: 'Quantity' }] },
    ]),
    sd('MedicationRequest', 'resource', [
      { id: 'MedicationRequest', path: 'MedicationRequest', min: 0, max: '*' },
      { id: 'MedicationRequest.id', path: 'MedicationRequest.id', min: 0, max: '1', type: [{ code: 'id' }] },
      { id: 'MedicationRequest.meta', path: 'MedicationRequest.meta', min: 0, max: '1', type: [{ code: 'Element' }] },
      { id: 'MedicationRequest.status', path: 'MedicationRequest.status', min: 1, max: '1', type: [{ code: 'code' }] },
      { id: 'MedicationRequest.intent', path: 'MedicationRequest.intent', min: 1, max: '1', type: [{ code: 'code' }] },
      { id: 'MedicationRequest.medication[x]', path: 'MedicationRequest.medication[x]', min: 1, max: '1', type: [{ code: 'CodeableConcept' }, { code: 'Reference' }] },
      { id: 'MedicationRequest.subject', path: 'MedicationRequest.subject', min: 1, max: '1', type: [{ code: 'Reference' }] },
      { id: 'MedicationRequest.dosageInstruction', path: 'MedicationRequest.dosageInstruction', min: 0, max: '*', type: [{ code: 'Dosage' }] },
    ]),
  ];
}

describe('FG-1: Recursive Nested Complex Datatype Profile Validation (ElementDefinition.type[].profile)', () => {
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

  function buildPortableDgmpProfiles(): StructureDefinition[] {
    const timingProfile: StructureDefinition = {
      resourceType: 'StructureDefinition',
      id: 'TestTimingDgMP',
      url: 'http://example.org/fhir/StructureDefinition/TestTimingDgMP',
      version: '1.0.0',
      name: 'TestTimingDgMP',
      status: 'active',
      fhirVersion: '4.0.1',
      kind: 'complex-type',
      abstract: false,
      type: 'Timing',
      baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Timing',
      derivation: 'constraint',
      snapshot: {
        element: [
          { id: 'Timing', path: 'Timing', min: 0, max: '*' },
          { id: 'Timing.event', path: 'Timing.event', min: 0, max: '0', type: [{ code: 'dateTime' }] },
          {
            id: 'Timing.repeat',
            path: 'Timing.repeat',
            min: 1,
            max: '1',
            type: [{ code: 'Element' }],
            constraint: [
              {
                key: 'test-tim-freq',
                severity: 'error',
                human: 'when count must match frequency',
                expression: 'when.exists() implies when.count() = frequency',
              },
              {
                key: 'test-tim-res-ctx',
                severity: 'error',
                human: 'Host MedicationRequest must be active for dgMP timing',
                expression: "%resource.ofType(MedicationRequest).status = 'active'",
              },
            ],
          },
          {
            id: 'Timing.repeat.bounds[x]',
            path: 'Timing.repeat.bounds[x]',
            min: 0,
            max: '1',
            type: [{ code: 'Duration' }],
            slicing: { discriminator: [{ type: 'type', path: '$this' }], rules: 'closed' },
          },
          {
            id: 'Timing.repeat.bounds[x]:boundsDuration',
            path: 'Timing.repeat.bounds[x]',
            sliceName: 'boundsDuration',
            min: 0,
            max: '1',
            type: [{ code: 'Duration' }],
          },
          {
            id: 'Timing.repeat.bounds[x]:boundsDuration.system',
            path: 'Timing.repeat.bounds[x].system',
            min: 1,
            max: '1',
            type: [{ code: 'uri' }],
            fixedUri: 'http://unitsofmeasure.org',
          },
          { id: 'Timing.repeat.count', path: 'Timing.repeat.count', min: 0, max: '0', type: [{ code: 'positiveInt' }] },
          { id: 'Timing.repeat.frequency', path: 'Timing.repeat.frequency', min: 1, max: '1', type: [{ code: 'positiveInt' }] },
          { id: 'Timing.repeat.period', path: 'Timing.repeat.period', min: 1, max: '1', type: [{ code: 'decimal' }] },
          { id: 'Timing.repeat.periodUnit', path: 'Timing.repeat.periodUnit', min: 1, max: '1', type: [{ code: 'code' }] },
          { id: 'Timing.repeat.when', path: 'Timing.repeat.when', min: 0, max: '*', type: [{ code: 'code' }] },
        ],
      },
    };

    const dosageProfile: StructureDefinition = {
      resourceType: 'StructureDefinition',
      id: 'TestDosageDgMP',
      url: 'http://example.org/fhir/StructureDefinition/TestDosageDgMP',
      version: '1.0.0',
      name: 'TestDosageDgMP',
      status: 'active',
      fhirVersion: '4.0.1',
      kind: 'complex-type',
      abstract: false,
      type: 'Dosage',
      baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Dosage',
      derivation: 'constraint',
      snapshot: {
        element: [
          {
            id: 'Dosage',
            path: 'Dosage',
            min: 0,
            max: '*',
            constraint: [
              {
                key: 'test-dos-xor',
                severity: 'error',
                human: 'Dosage must be either free-text or structured timing+doseAndRate',
                expression: '%resource.ofType(MedicationRequest).dosageInstruction.all((text.exists() and timing.empty() and doseAndRate.empty()) or (text.empty() and timing.exists() and doseAndRate.exists()))',
              },
              {
                key: 'test-dos-type-name',
                severity: 'error',
                human: 'Dosage host resource type literal check',
                expression: "%resource.type().name = 'MedicationRequest' and %rootResource.type().name = 'MedicationRequest'",
              },
            ],
          },
          { id: 'Dosage.sequence', path: 'Dosage.sequence', min: 0, max: '0', type: [{ code: 'integer' }] },
          { id: 'Dosage.text', path: 'Dosage.text', min: 0, max: '1', type: [{ code: 'string' }] },
          {
            id: 'Dosage.timing',
            path: 'Dosage.timing',
            min: 0,
            max: '1',
            type: [{ code: 'Timing', profile: ['http://example.org/fhir/StructureDefinition/TestTimingDgMP'] }],
          },
          { id: 'Dosage.asNeeded[x]', path: 'Dosage.asNeeded[x]', min: 0, max: '0', type: [{ code: 'boolean' }, { code: 'CodeableConcept' }] },
          { id: 'Dosage.route', path: 'Dosage.route', min: 0, max: '0', type: [{ code: 'CodeableConcept' }] },
          { id: 'Dosage.doseAndRate', path: 'Dosage.doseAndRate', min: 0, max: '1', type: [{ code: 'Element' }] },
          {
            id: 'Dosage.doseAndRate.dose[x]',
            path: 'Dosage.doseAndRate.dose[x]',
            min: 0,
            max: '1',
            type: [{ code: 'Quantity', profile: ['http://hl7.org/fhir/StructureDefinition/SimpleQuantity'] }],
          },
        ],
      },
    };

    const medReqProfile: StructureDefinition = {
      resourceType: 'StructureDefinition',
      id: 'TestMedReqDgMP',
      url: 'http://example.org/fhir/StructureDefinition/TestMedReqDgMP',
      version: '1.0.0',
      name: 'TestMedReqDgMP',
      status: 'active',
      fhirVersion: '4.0.1',
      kind: 'resource',
      abstract: true,
      type: 'MedicationRequest',
      baseDefinition: 'http://hl7.org/fhir/StructureDefinition/MedicationRequest',
      derivation: 'constraint',
      snapshot: {
        element: [
          { id: 'MedicationRequest', path: 'MedicationRequest', min: 0, max: '*' },
          { id: 'MedicationRequest.status', path: 'MedicationRequest.status', min: 1, max: '1', type: [{ code: 'code' }] },
          { id: 'MedicationRequest.intent', path: 'MedicationRequest.intent', min: 1, max: '1', type: [{ code: 'code' }] },
          { id: 'MedicationRequest.medication[x]', path: 'MedicationRequest.medication[x]', min: 1, max: '1', type: [{ code: 'CodeableConcept' }] },
          { id: 'MedicationRequest.subject', path: 'MedicationRequest.subject', min: 1, max: '1', type: [{ code: 'Reference' }] },
          {
            id: 'MedicationRequest.dosageInstruction',
            path: 'MedicationRequest.dosageInstruction',
            min: 0,
            max: '*',
            type: [{ code: 'Dosage', profile: ['http://example.org/fhir/StructureDefinition/TestDosageDgMP'] }],
          },
        ],
      },
    };

    return [timingProfile, dosageProfile, medReqProfile];
  }

  it('recursively validates 3 levels of nested complex datatype profiles (Dosage -> Timing & SimpleQuantity) with rebased paths and %resource context', async () => {
    const store = createTempDir('fg1-3level-');
    makeTempPackage(
      store,
      'hl7.fhir.r4.core#4.0.1',
      { name: 'hl7.fhir.r4.core', version: '4.0.1', fhirVersions: ['4.0.1'] },
      minimalCorePackageProfiles(),
    );
    makeTempPackage(
      store,
      'example.dgmp#1.0.0',
      { name: 'example.dgmp', version: '1.0.0', fhirVersions: ['4.0.1'], dependencies: { 'hl7.fhir.r4.core': '4.0.1' } },
      buildPortableDgmpProfiles(),
    );

    const validator = new RecordsValidator({
      packageCachePath: store,
      bundledProfilesPath: store,
      terminologyPackageDirectories: [store],
      preloadPackageInventory: false,
      prewarmProfileSource: false,
      autoDownload: false,
    });

    const baseResource = {
      resourceType: 'MedicationRequest',
      status: 'active',
      intent: 'order',
      medicationCodeableConcept: { text: 'Ibuprofen 400mg' },
      subject: { display: 'Patient' },
    };

    // 1. Clean structured dgMP dosage passes with 0 errors
    const cleanIssues = await validator.validate(
      {
        ...baseResource,
        dosageInstruction: [{
          timing: {
            repeat: {
              boundsDuration: { value: 7, unit: 'Tag(e)', system: 'http://unitsofmeasure.org', code: 'd' },
              frequency: 2,
              period: 1,
              periodUnit: 'd',
              when: ['MORN', 'EVE'],
            },
          },
          doseAndRate: [{ doseQuantity: { value: 1, unit: 'Tablette', system: 'http://unitsofmeasure.org', code: '1' } }],
        }],
      },
      'http://example.org/fhir/StructureDefinition/TestMedReqDgMP',
      'R4',
    );
    expect(cleanIssues.filter(i => i.severity === 'error')).toEqual([]);

    // 2. Depth-2 Timing.repeat FHIRPath invariant + max:0 + fixedUri slice violation + Depth-2 SimpleQuantity sqty-1
    const badNestedIssues = await validator.validate(
      {
        ...baseResource,
        dosageInstruction: [{
          sequence: 1,
          timing: {
            repeat: {
              boundsDuration: { value: 7, unit: 'Tag(e)', system: 'http://wrong.example/ucum', code: 'd' },
              count: 5,
              frequency: 1,
              period: 1,
              periodUnit: 'd',
              when: ['MORN', 'EVE'],
            },
          },
          doseAndRate: [{ doseQuantity: { value: 1, comparator: '<', unit: 'mg', system: 'http://unitsofmeasure.org', code: 'mg' } }],
        }],
      },
      'http://example.org/fhir/StructureDefinition/TestMedReqDgMP',
      'R4',
    );
    const errors = badNestedIssues.filter(i => i.severity === 'error');
    expect(errors.some(i => i.ruleId === 'test-tim-freq' && i.path === 'MedicationRequest.dosageInstruction[0].timing.repeat')).toBe(true);
    expect(errors.some(i => i.code === 'structural-cardinality-max' && i.path === 'MedicationRequest.dosageInstruction[0].sequence')).toBe(true);
    expect(errors.some(i => i.code === 'structural-cardinality-max' && i.path === 'MedicationRequest.dosageInstruction[0].timing.repeat.count')).toBe(true);
    expect(errors.some(i => i.code === 'profile-slice-fixed-value-mismatch' && Boolean(i.path?.startsWith('MedicationRequest.dosageInstruction[0].timing.repeat.bounds')))).toBe(true);
    expect(errors.some(i => (i.ruleId === 'sqty-1' || i.code === 'structural-cardinality-max')
      && Boolean(i.path?.startsWith('MedicationRequest.dosageInstruction[0].doseAndRate[0].doseQuantity')))).toBe(true);

    // 3. Narrowed choice types (doseRange on dose[x], boundsPeriod on bounds[x]) & root %resource invariant
    const badChoiceIssues = await validator.validate(
      {
        ...baseResource,
        status: 'on-hold',
        dosageInstruction: [{
          text: 'Mixed free text and structured',
          asNeededBoolean: true,
          timing: {
            repeat: {
              boundsPeriod: { start: '2026-01-01' },
              frequency: 1,
              period: 1,
              periodUnit: 'd',
            },
          },
          doseAndRate: [{ doseRange: { low: { value: 1 }, high: { value: 2 } } }],
        }],
      },
      'http://example.org/fhir/StructureDefinition/TestMedReqDgMP',
      'R4',
    );
    const choiceErrors = badChoiceIssues.filter(i => i.severity === 'error');
    expect(choiceErrors.some(i => i.ruleId === 'test-dos-xor' && i.path === 'MedicationRequest.dosageInstruction[0]')).toBe(true);
    expect(choiceErrors.some(i => i.ruleId === 'test-tim-res-ctx' && i.path === 'MedicationRequest.dosageInstruction[0].timing.repeat')).toBe(true);
    expect(choiceErrors.some(i => i.code === 'structural-cardinality-max' && i.path === 'MedicationRequest.dosageInstruction[0].asNeededBoolean')).toBe(true);
    expect(choiceErrors.some(i => i.code === 'invalid-choice-type' && i.path === 'MedicationRequest.dosageInstruction[0].doseAndRate[0].doseRange')).toBe(true);
    expect(choiceErrors.some(i => i.code === 'invalid-choice-type' && i.path === 'MedicationRequest.dosageInstruction[0].timing.repeat.boundsPeriod')).toBe(true);
  });

  it('pins transitive nested datatype profile canonicals to the referencing IG dependency closure', async () => {
    const store = createTempDir('fg1-pinning-');
    makeTempPackage(
      store,
      'hl7.fhir.r4.core#4.0.1',
      { name: 'hl7.fhir.r4.core', version: '4.0.1', fhirVersions: ['4.0.1'] },
      minimalCorePackageProfiles(),
    );

    const makeMedDep = (version: '1.0.0' | '2.0.0', requiredPeriodUnit: string): StructureDefinition[] => [
      {
        resourceType: 'StructureDefinition',
        id: 'PinnedTiming',
        url: 'http://example.org/med/StructureDefinition/PinnedTiming',
        version,
        name: 'PinnedTiming',
        status: 'active',
        fhirVersion: '4.0.1',
        kind: 'complex-type',
        abstract: false,
        type: 'Timing',
        baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Timing',
        derivation: 'constraint',
        differential: {
          element: [
            { id: 'Timing.repeat', path: 'Timing.repeat', min: 1 },
            { id: 'Timing.repeat.periodUnit', path: 'Timing.repeat.periodUnit', min: 1, fixedCode: requiredPeriodUnit },
          ],
        },
      },
      {
        resourceType: 'StructureDefinition',
        id: 'PinnedDosage',
        url: 'http://example.org/med/StructureDefinition/PinnedDosage',
        version,
        name: 'PinnedDosage',
        status: 'active',
        fhirVersion: '4.0.1',
        kind: 'complex-type',
        abstract: false,
        type: 'Dosage',
        baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Dosage',
        derivation: 'constraint',
        differential: {
          element: [{
            id: 'Dosage.timing',
            path: 'Dosage.timing',
            min: 1,
            type: [{ code: 'Timing', profile: ['http://example.org/med/StructureDefinition/PinnedTiming'] }],
          }],
        },
      },
    ];

    makeTempPackage(
      store,
      'example.med#1.0.0',
      { name: 'example.med', version: '1.0.0', fhirVersions: ['4.0.1'], dependencies: { 'hl7.fhir.r4.core': '4.0.1' } },
      makeMedDep('1.0.0', 'd'),
    );
    makeTempPackage(
      store,
      'example.med#2.0.0',
      { name: 'example.med', version: '2.0.0', fhirVersions: ['4.0.1'], dependencies: { 'hl7.fhir.r4.core': '4.0.1' } },
      makeMedDep('2.0.0', 'wk'),
    );
    makeTempPackage(
      store,
      'example.host#1.0.0',
      {
        name: 'example.host',
        version: '1.0.0',
        fhirVersions: ['4.0.1'],
        dependencies: { 'hl7.fhir.r4.core': '4.0.1', 'example.med': '1.0.0' },
      },
      [{
        resourceType: 'StructureDefinition',
        id: 'HostMedReq',
        url: 'http://example.org/host/StructureDefinition/HostMedReq',
        version: '1.0.0',
        name: 'HostMedReq',
        status: 'active',
        fhirVersion: '4.0.1',
        kind: 'resource',
        abstract: false,
        type: 'MedicationRequest',
        baseDefinition: 'http://hl7.org/fhir/StructureDefinition/MedicationRequest',
        derivation: 'constraint',
        differential: {
          element: [{
            id: 'MedicationRequest.dosageInstruction',
            path: 'MedicationRequest.dosageInstruction',
            type: [{ code: 'Dosage', profile: ['http://example.org/med/StructureDefinition/PinnedDosage'] }],
          }],
        },
      }],
    );

    const validator = new RecordsValidator({
      packageCachePath: store,
      bundledProfilesPath: store,
      terminologyPackageDirectories: [store],
      preloadPackageInventory: false,
      prewarmProfileSource: false,
      autoDownload: false,
    });

    // 'd' matches pinned example.med#1.0.0 (even though newer 2.0.0 requires 'wk')
    const validFor100 = await validator.validate(
      {
        resourceType: 'MedicationRequest',
        status: 'active',
        intent: 'order',
        medicationCodeableConcept: { text: 'Med' },
        subject: { display: 'Pat' },
        dosageInstruction: [{ timing: { repeat: { periodUnit: 'd' } } }],
      },
      'http://example.org/host/StructureDefinition/HostMedReq',
      'R4',
    );
    expect(validFor100.filter(i => i.severity === 'error')).toEqual([]);

    const invalidFor100 = await validator.validate(
      {
        resourceType: 'MedicationRequest',
        status: 'active',
        intent: 'order',
        medicationCodeableConcept: { text: 'Med' },
        subject: { display: 'Pat' },
        dosageInstruction: [{ timing: { repeat: { periodUnit: 'wk' } } }],
      },
      'http://example.org/host/StructureDefinition/HostMedReq',
      'R4',
    );
    expect(invalidFor100.some(i =>
      i.code === 'profile-fixed-value-mismatch'
      && i.path === 'MedicationRequest.dosageInstruction[0].timing.repeat.periodUnit')).toBe(true);
  });

  it('enforces multi-profile OR semantics across candidate datatype profiles at root and nested depths', async () => {
    const store = createTempDir('fg1-or-semantics-');
    makeTempPackage(
      store,
      'hl7.fhir.r4.core#4.0.1',
      { name: 'hl7.fhir.r4.core', version: '4.0.1', fhirVersions: ['4.0.1'] },
      minimalCorePackageProfiles(),
    );

    const timingDaily: StructureDefinition = {
      resourceType: 'StructureDefinition',
      id: 'TimingDaily',
      url: 'http://example.org/fhir/StructureDefinition/TimingDaily',
      version: '1.0.0',
      name: 'TimingDaily',
      status: 'active',
      fhirVersion: '4.0.1',
      kind: 'complex-type',
      abstract: false,
      type: 'Timing',
      baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Timing',
      derivation: 'constraint',
      differential: {
        element: [
          { id: 'Timing.repeat', path: 'Timing.repeat', min: 1 },
          { id: 'Timing.repeat.periodUnit', path: 'Timing.repeat.periodUnit', min: 1, fixedCode: 'd' },
        ],
      },
    };
    const timingWeeklyActiveOnly: StructureDefinition = {
      resourceType: 'StructureDefinition',
      id: 'TimingWeeklyActiveOnly',
      url: 'http://example.org/fhir/StructureDefinition/TimingWeeklyActiveOnly',
      version: '1.0.0',
      name: 'TimingWeeklyActiveOnly',
      status: 'active',
      fhirVersion: '4.0.1',
      kind: 'complex-type',
      abstract: false,
      type: 'Timing',
      baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Timing',
      derivation: 'constraint',
      differential: {
        element: [
          {
            id: 'Timing.repeat',
            path: 'Timing.repeat',
            min: 1,
            constraint: [{
              key: 'wk-active',
              severity: 'error',
              human: 'Weekly timing requires active MedicationRequest',
              expression: "%resource.ofType(MedicationRequest).status = 'active'",
            }],
          },
          { id: 'Timing.repeat.periodUnit', path: 'Timing.repeat.periodUnit', min: 1, fixedCode: 'wk' },
        ],
      },
    };
    const dosageChoiceTiming: StructureDefinition = {
      resourceType: 'StructureDefinition',
      id: 'DosageChoiceTiming',
      url: 'http://example.org/fhir/StructureDefinition/DosageChoiceTiming',
      version: '1.0.0',
      name: 'DosageChoiceTiming',
      status: 'active',
      fhirVersion: '4.0.1',
      kind: 'complex-type',
      abstract: false,
      type: 'Dosage',
      baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Dosage',
      derivation: 'constraint',
      differential: {
        element: [{
          id: 'Dosage.timing',
          path: 'Dosage.timing',
          min: 1,
          type: [{
            code: 'Timing',
            profile: [timingDaily.url, timingWeeklyActiveOnly.url],
          }],
        }],
      },
    };
    const medReqChoice: StructureDefinition = {
      resourceType: 'StructureDefinition',
      id: 'MedReqChoice',
      url: 'http://example.org/fhir/StructureDefinition/MedReqChoice',
      version: '1.0.0',
      name: 'MedReqChoice',
      status: 'active',
      fhirVersion: '4.0.1',
      kind: 'resource',
      abstract: false,
      type: 'MedicationRequest',
      baseDefinition: 'http://hl7.org/fhir/StructureDefinition/MedicationRequest',
      derivation: 'constraint',
      differential: {
        element: [{
          id: 'MedicationRequest.dosageInstruction',
          path: 'MedicationRequest.dosageInstruction',
          type: [{ code: 'Dosage', profile: [dosageChoiceTiming.url] }],
        }],
      },
    };

    makeTempPackage(
      store,
      'example.or#1.0.0',
      { name: 'example.or', version: '1.0.0', fhirVersions: ['4.0.1'], dependencies: { 'hl7.fhir.r4.core': '4.0.1' } },
      [timingDaily, timingWeeklyActiveOnly, dosageChoiceTiming, medReqChoice],
    );

    const validator = new RecordsValidator({
      packageCachePath: store,
      bundledProfilesPath: store,
      terminologyPackageDirectories: [store],
      preloadPackageInventory: false,
      prewarmProfileSource: false,
      autoDownload: false,
    });

    const mkReq = (status: string, periodUnit: string) => ({
      resourceType: 'MedicationRequest',
      status,
      intent: 'order',
      medicationCodeableConcept: { text: 'Med' },
      subject: { display: 'Pat' },
      dosageInstruction: [{ timing: { repeat: { periodUnit } } }],
    });

    // Conforms to TimingDaily
    const dailyIssues = await validator.validate(mkReq('draft', 'd'), medReqChoice.url, 'R4');
    expect(dailyIssues.filter(i => i.severity === 'error')).toEqual([]);

    // Conforms to TimingWeeklyActiveOnly
    const weeklyActiveIssues = await validator.validate(mkReq('active', 'wk'), medReqChoice.url, 'R4');
    expect(weeklyActiveIssues.filter(i => i.severity === 'error')).toEqual([]);

    // Fails both (periodUnit = 'wk' fails TimingDaily; status = 'draft' fails TimingWeeklyActiveOnly %resource check)
    const bothFailIssues = await validator.validate(mkReq('draft', 'wk'), medReqChoice.url, 'R4');
    const errors = bothFailIssues.filter(i => i.severity === 'error');
    expect(errors.some(i =>
      i.code === 'profile-type-profile-choice-unmatched'
      && i.path === 'MedicationRequest.dosageInstruction[0].timing')).toBe(true);
    expect(errors.some(i => i.ruleId === 'wk-active')).toBe(true);
  });

  it('guards self-referential datatype profile cycles and caps recursion at MAX_DATATYPE_PROFILE_DEPTH <= 12', async () => {
    expect(MAX_DATATYPE_PROFILE_DEPTH).toBeLessThanOrEqual(12);

    const store = createTempDir('fg1-cycle-depth-');
    makeTempPackage(
      store,
      'hl7.fhir.r4.core#4.0.1',
      { name: 'hl7.fhir.r4.core', version: '4.0.1', fhirVersions: ['4.0.1'] },
      minimalCorePackageProfiles(),
    );

    // Mutual cycle: RecIdentifier -> RecReference -> RecIdentifier
    const recIdentifierUrl = 'http://example.org/fhir/StructureDefinition/RecIdentifier';
    const recReferenceUrl = 'http://example.org/fhir/StructureDefinition/RecReference';
    const recIdentifier: StructureDefinition = {
      resourceType: 'StructureDefinition',
      id: 'RecIdentifier',
      url: recIdentifierUrl,
      version: '1.0.0',
      name: 'RecIdentifier',
      status: 'active',
      fhirVersion: '4.0.1',
      kind: 'complex-type',
      abstract: false,
      type: 'Identifier',
      baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Identifier',
      derivation: 'constraint',
      snapshot: {
        element: [
          { id: 'Identifier', path: 'Identifier', min: 0, max: '*' },
          { id: 'Identifier.system', path: 'Identifier.system', min: 1, max: '1', type: [{ code: 'uri' }] },
          { id: 'Identifier.value', path: 'Identifier.value', min: 1, max: '1', type: [{ code: 'string' }] },
          {
            id: 'Identifier.assigner',
            path: 'Identifier.assigner',
            min: 0,
            max: '1',
            type: [{ code: 'Reference', profile: [recReferenceUrl] }],
          },
        ],
      },
    };
    const recReference: StructureDefinition = {
      resourceType: 'StructureDefinition',
      id: 'RecReference',
      url: recReferenceUrl,
      version: '1.0.0',
      name: 'RecReference',
      status: 'active',
      fhirVersion: '4.0.1',
      kind: 'complex-type',
      abstract: false,
      type: 'Reference',
      baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Reference',
      derivation: 'constraint',
      snapshot: {
        element: [
          { id: 'Reference', path: 'Reference', min: 0, max: '*' },
          { id: 'Reference.display', path: 'Reference.display', min: 0, max: '1', type: [{ code: 'string' }] },
          {
            id: 'Reference.identifier',
            path: 'Reference.identifier',
            min: 0,
            max: '1',
            type: [{ code: 'Identifier', profile: [recIdentifierUrl] }],
          },
        ],
      },
    };
    const hostMedReq: StructureDefinition = {
      resourceType: 'StructureDefinition',
      id: 'CycleHostMedReq',
      url: 'http://example.org/fhir/StructureDefinition/CycleHostMedReq',
      version: '1.0.0',
      name: 'CycleHostMedReq',
      status: 'active',
      fhirVersion: '4.0.1',
      kind: 'resource',
      abstract: false,
      type: 'MedicationRequest',
      baseDefinition: 'http://hl7.org/fhir/StructureDefinition/MedicationRequest',
      derivation: 'constraint',
      snapshot: {
        element: [
          { id: 'MedicationRequest', path: 'MedicationRequest', min: 0, max: '*' },
          { id: 'MedicationRequest.status', path: 'MedicationRequest.status', min: 1, max: '1', type: [{ code: 'code' }] },
          { id: 'MedicationRequest.intent', path: 'MedicationRequest.intent', min: 1, max: '1', type: [{ code: 'code' }] },
          { id: 'MedicationRequest.medication[x]', path: 'MedicationRequest.medication[x]', min: 1, max: '1', type: [{ code: 'CodeableConcept' }] },
          {
            id: 'MedicationRequest.subject',
            path: 'MedicationRequest.subject',
            min: 1,
            max: '1',
            type: [{ code: 'Reference', profile: [recReferenceUrl] }],
          },
        ],
      },
    };

    makeTempPackage(
      store,
      'example.cycle#1.0.0',
      { name: 'example.cycle', version: '1.0.0', fhirVersions: ['4.0.1'], dependencies: { 'hl7.fhir.r4.core': '4.0.1' } },
      [recIdentifier, recReference, hostMedReq],
    );

    const validator = new RecordsValidator({
      packageCachePath: store,
      bundledProfilesPath: store,
      terminologyPackageDirectories: [store],
      preloadPackageInventory: false,
      prewarmProfileSource: false,
      autoDownload: false,
    });

    // Build a 10-pair deep chain (20 datatype hops > MAX_DATATYPE_PROFILE_DEPTH = 12), with missing system only at hop 18
    let deepRef: Record<string, unknown> = {
      display: 'Leaf',
      identifier: { value: 'missing-system-beyond-depth-12' },
    };
    for (let i = 0; i < 8; i++) {
      deepRef = {
        display: `Level-${i}`,
        identifier: {
          system: 'urn:oid:1.2.3.4',
          value: `id-${i}`,
          assigner: deepRef,
        },
      };
    }

    const deepIssues = await validator.validate(
      {
        resourceType: 'MedicationRequest',
        status: 'active',
        intent: 'order',
        medicationCodeableConcept: { text: 'Med' },
        subject: deepRef,
      },
      hostMedReq.url,
      'R4',
    );
    // Terminates cleanly without error because defect is beyond depth 12
    expect(deepIssues.filter(i => i.severity === 'error')).toEqual([]);

    // Defect within depth <= 12 IS caught
    const shallowDefectIssues = await validator.validate(
      {
        resourceType: 'MedicationRequest',
        status: 'active',
        intent: 'order',
        medicationCodeableConcept: { text: 'Med' },
        subject: {
          display: 'Root',
          identifier: { value: 'missing-system-at-depth-2' },
        },
      },
      hostMedReq.url,
      'R4',
    );
    expect(shallowDefectIssues.some(i =>
      i.code === 'structural-cardinality-min'
      && i.path === 'MedicationRequest.subject.identifier.system')).toBe(true);
  });

  it('emits zero duplicate invariant or cardinality issues when parent snapshot already inlines datatype constraints', async () => {
    const store = createTempDir('fg1-dedupe-');
    makeTempPackage(
      store,
      'hl7.fhir.r4.core#4.0.1',
      { name: 'hl7.fhir.r4.core', version: '4.0.1', fhirVersions: ['4.0.1'] },
      minimalCorePackageProfiles(),
    );
    const [timingDgmp, dosageDgmp] = buildPortableDgmpProfiles();
    // Simulate ePA MedicationRequest snapshot that BOTH inlines dosageInstruction.sequence max=0 + test-dos-xor AND keeps type[].profile
    const inlinedParent: StructureDefinition = {
      resourceType: 'StructureDefinition',
      id: 'InlinedMedReq',
      url: 'http://example.org/fhir/StructureDefinition/InlinedMedReq',
      version: '1.0.0',
      name: 'InlinedMedReq',
      status: 'active',
      fhirVersion: '4.0.1',
      kind: 'resource',
      abstract: false,
      type: 'MedicationRequest',
      baseDefinition: 'http://hl7.org/fhir/StructureDefinition/MedicationRequest',
      derivation: 'constraint',
      snapshot: {
        element: [
          { id: 'MedicationRequest', path: 'MedicationRequest', min: 0, max: '*' },
          { id: 'MedicationRequest.status', path: 'MedicationRequest.status', min: 1, max: '1', type: [{ code: 'code' }] },
          { id: 'MedicationRequest.intent', path: 'MedicationRequest.intent', min: 1, max: '1', type: [{ code: 'code' }] },
          { id: 'MedicationRequest.medication[x]', path: 'MedicationRequest.medication[x]', min: 1, max: '1', type: [{ code: 'CodeableConcept' }] },
          { id: 'MedicationRequest.subject', path: 'MedicationRequest.subject', min: 1, max: '1', type: [{ code: 'Reference' }] },
          {
            id: 'MedicationRequest.dosageInstruction',
            path: 'MedicationRequest.dosageInstruction',
            min: 0,
            max: '*',
            type: [{ code: 'Dosage', profile: [dosageDgmp.url] }],
            constraint: dosageDgmp.snapshot!.element[0].constraint,
          },
          {
            id: 'MedicationRequest.dosageInstruction.sequence',
            path: 'MedicationRequest.dosageInstruction.sequence',
            min: 0,
            max: '0',
            type: [{ code: 'integer' }],
          },
          {
            id: 'MedicationRequest.dosageInstruction.timing',
            path: 'MedicationRequest.dosageInstruction.timing',
            min: 0,
            max: '1',
            type: [{ code: 'Timing', profile: [timingDgmp.url] }],
          },
        ],
      },
    };

    makeTempPackage(
      store,
      'example.dedupe#1.0.0',
      { name: 'example.dedupe', version: '1.0.0', fhirVersions: ['4.0.1'], dependencies: { 'hl7.fhir.r4.core': '4.0.1' } },
      [timingDgmp, dosageDgmp, inlinedParent],
    );

    const validator = new RecordsValidator({
      packageCachePath: store,
      bundledProfilesPath: store,
      terminologyPackageDirectories: [store],
      preloadPackageInventory: false,
      prewarmProfileSource: false,
      autoDownload: false,
    });

    const issues = await validator.validate(
      {
        resourceType: 'MedicationRequest',
        status: 'active',
        intent: 'order',
        medicationCodeableConcept: { text: 'Med' },
        subject: { display: 'Pat' },
        dosageInstruction: [{
          sequence: 1,
          text: 'Mixed',
          timing: { repeat: { frequency: 1, period: 1, periodUnit: 'd', when: ['MORN', 'EVE'] } },
        }],
      },
      inlinedParent.url,
      'R4',
    );

    const xorIssues = issues.filter(i => i.ruleId === 'test-dos-xor');
    expect(xorIssues).toHaveLength(1);
    const freqIssues = issues.filter(i => i.ruleId === 'test-tim-freq');
    expect(freqIssues).toHaveLength(1);
    const seqMaxIssues = issues.filter(i => i.path?.includes('sequence') && i.severity === 'error');
    expect(seqMaxIssues).toHaveLength(1);
  });

  it('evaluates nested type[].profile and narrowed choice types during slice profile discrimination', async () => {
    const [timingDgmp, dosageDgmp] = buildPortableDgmpProfiles();
    const byProfile: SlicingDefinition = { discriminator: [{ type: 'profile', path: '$this' }], rules: 'open' };
    const sliceDosageProfile: StructureDefinition = {
      ...dosageDgmp,
      snapshot: {
        element: dosageDgmp.snapshot!.element.map((el, idx) => idx === 0
          ? { ...el, constraint: el.constraint?.filter(c => c.key === 'test-dos-xor') }
          : el),
      },
    };
    const dgmpSlice: SliceDefinition = {
      sliceName: 'dgmp',
      path: 'MedicationRequest.dosageInstruction',
      min: 1,
      max: '1',
      type: [{ code: 'Dosage', profile: [sliceDosageProfile.url] }],
    };
    const resolver = async (url: string) => {
      if (url === sliceDosageProfile.url) return sliceDosageProfile;
      if (url === timingDgmp.url) return timingDgmp;
      if (url === 'http://hl7.org/fhir/StructureDefinition/SimpleQuantity') {
        return minimalCorePackageProfiles().find(p => p.id === 'SimpleQuantity') ?? null;
      }
      return null;
    };

    const validDosage = {
      timing: { repeat: { frequency: 1, period: 1, periodUnit: 'd', when: ['MORN'] } },
      doseAndRate: [{ doseQuantity: { value: 1, unit: 'Stück' } }],
    };
    const invalidNestedTimingDosage = {
      timing: { repeat: { frequency: 2, period: 1, periodUnit: 'd', when: ['MORN'] } },
      doseAndRate: [{ doseQuantity: { value: 1, unit: 'Stück' } }],
    };
    const invalidChoiceDosage = {
      timing: { repeat: { frequency: 1, period: 1, periodUnit: 'd', when: ['MORN'] } },
      doseAndRate: [{ doseRange: { low: { value: 1 }, high: { value: 2 } } }],
    };
    const hostResource = {
      resourceType: 'MedicationRequest',
      status: 'active',
      dosageInstruction: [validDosage, invalidNestedTimingDosage, invalidChoiceDosage],
    };

    await withSliceInstanceEvidence(async () => {
      await prepareDatatypeProfileConformance(
        [validDosage, invalidNestedTimingDosage, invalidChoiceDosage],
        [dgmpSlice],
        byProfile,
        resolver,
        { fhirVersion: 'R4', rootResource: hostResource, elementPath: 'MedicationRequest.dosageInstruction' },
      );
      expect([...(datatypeConformingSlices(validDosage) ?? [])]).toEqual(['dgmp']);
      expect([...(datatypeConformingSlices(invalidNestedTimingDosage) ?? [])]).toEqual([]);
      expect([...(datatypeConformingSlices(invalidChoiceDosage) ?? [])]).toEqual([]);
      expect(partialDatatypeMembership(validDosage)).toBeUndefined();
    });
  });

  describe.skipIf(!HAS_DE_MED_PACKAGE)('Live de.fhir.medication#1.0.7 package integration', () => {
    it('catches nested DosageDgMP + TimingDgMP invariants (including 8.3 KB TimingOnlyOnePeriodForDayOfWeek) while keeping positive fixtures clean', async () => {
      const globalCache = path.join(homedir(), '.fhir', 'packages');
      const scopedCache = createTempDir('fg1-demed-cache-');
      const allowedPrefixes = [
        'de.fhir.medication#1.0.7',
        'de.basisprofil.r4#',
        'hl7.fhir.r4.core#',
        'hl7.fhir.uv.extensions.r4#',
      ];
      for (const entry of readdirSync(globalCache)) {
        if (allowedPrefixes.some(prefix => entry === prefix || entry.startsWith(prefix))) {
          symlinkSync(path.join(globalCache, entry), path.join(scopedCache, entry), 'dir');
        }
      }

      const negativeFiles = [
        'MedicationRequest-INV-C-DosageStructuredRequiresGeneratedText-Request-01-of-01.json',
        'MedicationRequest-INV-C-TimingFrequencyCount-Request-01-of-05.json',
        'MedicationDispense-INV-C-TimingBoundsUnitMatchesCode-Dispense-05-of-06.json',
        'MedicationRequest-INV-multiple-04-of-10-C-TimingOnlyOnePeriodForDayOfWeek.json',
        'MedicationRequest-MR-Unsupported-Dosage-07-of-20-DoseRange.json',
        'MedicationRequest-MR-Unsupported-Dosage-18-of-20-BoundsRange.json',
      ];
      const exampleDir = path.join(DE_MED_PKG_DIR, 'example');
      const indexJson = JSON.parse(readFileSync(path.join(DE_MED_PKG_DIR, '.index.json'), 'utf8')) as {
        files?: Array<{ filename: string; resourceType?: string; id?: string }>;
      };
      const positiveFiles = (indexJson.files ?? [])
        .map(entry => entry.filename)
        .filter(name =>
          name.startsWith('example/MedicationRequest-')
          && !name.includes('-INV-')
          && !name.includes('-Unsupported-'))
        .slice(0, 3)
        .map(rel => path.join(DE_MED_PKG_DIR, rel));
      const allPaths = [
        ...positiveFiles,
        ...negativeFiles.map(file => path.join(exampleDir, file)),
      ];

      const run = await runValidation(allPaths, {
        paths: allPaths,
        packageCache: scopedCache,
        igs: { 'de.fhir.medication': '1.0.7' },
        offline: true,
        forPublication: false,
        workers: 1,
        fhirVersion: 'R4',
        failOn: 'error',
        format: 'json',
        summaryOnly: false,
        include: [],
        exclude: [],
      });

      for (const posPath of positiveFiles) {
        const res = run.results.find(r => path.resolve(r.file) === path.resolve(posPath));
        expect(res, `result present for ${path.basename(posPath)}`).toBeDefined();
        const errors = (res?.issues ?? []).filter(i => i.severity === 'error' || i.severity === 'fatal');
        expect(errors, `positive fixture ${path.basename(posPath)} must have 0 errors`).toEqual([]);
      }

      for (const negName of negativeFiles) {
        const negPath = path.join(exampleDir, negName);
        const res = run.results.find(r => path.resolve(r.file) === path.resolve(negPath));
        expect(res, `result present for ${negName}`).toBeDefined();
        expect(
          (res?.issues ?? []).filter(i => i.code === 'profile-constraint-evaluation-error'),
          `no constraint compile/eval errors on ${negName}`,
        ).toEqual([]);
        expect(
          (res?.issues ?? []).some(i => i.severity === 'error'),
          `expected negative fixture ${negName} to fail with error`,
        ).toBe(true);
      }
    }, 60_000);
  });
});
