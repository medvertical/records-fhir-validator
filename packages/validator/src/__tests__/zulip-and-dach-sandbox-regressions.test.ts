import fhirpath from 'fhirpath';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { getFhirPathModel } from '../core/fhirpath-context.js';
import { resolveDefaultBundledProfilesPath } from '../core/sd-loader-bundled-path.js';
import type { StructureDefinition } from '../core/structure-definition-types.js';
import { RecordsValidator } from '../core/validator-engine.js';
import { compileSafeRegex, isSafeRegexPattern, normalizeSubstringMatchRegex, testSafeRegex } from '../utils/safe-regex.js';
import { ConstraintValidator } from '../validators/constraint-validator.js';
import {
  checkExtensionContextUsage,
  resolveLogicalPaths,
  validateExtensionContextUsage,
  type TypeDefinitionLookup,
} from '../validators/extension-context-matching.js';
import { unquoteFhirPathQuantityUnit } from '../validators/fhirpath-as-operator-rewrite.js';
import { ConstraintExpressionCache } from '../validators/fhirpath-memberof-precheck.js';
import { checkFhirpathSandbox } from '../validators/fhirpath-sandbox.js';
import { SDFHIRPathExpressionCache } from '../validators/sd-element-matcher.js';
import { SlicingValidator } from '../validators/slicing-validator.js';

function activePackageRoots(): string[] {
  return process.env.FHIR_PACKAGE_CACHE_PATH
    ? [process.env.FHIR_PACKAGE_CACHE_PATH]
    : [
      resolveDefaultBundledProfilesPath(),
      path.join(homedir(), '.fhir', 'packages'),
    ].filter((dir): dir is string => typeof dir === 'string' && dir.length > 0 && existsSync(dir));
}

function findInstalledPackageDir(prefix: string, requiredFile?: string): { dirName: string; fullPath: string } | null {
  for (const root of activePackageRoots()) {
    let entries: string[];
    try {
      entries = readdirSync(root).filter(name => name.startsWith(prefix)).sort().reverse();
    } catch {
      continue;
    }
    for (const dirName of entries) {
      const fullPath = path.join(root, dirName);
      if (!requiredFile || existsSync(path.join(fullPath, 'package', requiredFile))) {
        return { dirName, fullPath };
      }
    }
  }
  return null;
}

function loadDirectSdFromPackages(
  packageDirs: readonly string[],
  canonicalUrl: string,
  cache: Map<string, StructureDefinition | null>,
): StructureDefinition | null {
  const bare = canonicalUrl.split('|')[0];
  if (cache.has(bare)) return cache.get(bare) ?? null;
  const lastSlash = bare.lastIndexOf('/');
  const id = lastSlash >= 0 ? bare.slice(lastSlash + 1) : '';
  if (!id) return null;
  const candidateFilenames = [
    `StructureDefinition-${id}.json`,
    ...(id === '_datatype' ? ['StructureDefinition-datatype.json'] : []),
    ...(bare.startsWith('http://hl7.org/fhir/5.0/StructureDefinition/extension-')
      ? [`StructureDefinition-ext-R5-${id.slice('extension-'.length)}.json`]
      : []),
  ];
  for (const pkgDir of packageDirs) {
    for (const filename of candidateFilenames) {
      const candidate = path.join(pkgDir, 'package', filename);
      if (existsSync(candidate)) {
        const parsed = JSON.parse(readFileSync(candidate, 'utf8')) as StructureDefinition;
        if (parsed.url === bare) {
          cache.set(bare, parsed);
          return parsed;
        }
      }
    }
  }
  cache.set(bare, null);
  return null;
}

describe('Zulip & DACH FHIRPath, Slicing, Extension Context, and Sandbox Regressions', () => {
  describe('ZULIP-1: Slice child choice-type (value[x]) and datatype restrictions', () => {
    const slicingValidator = new SlicingValidator();

    it('enforces value[x] choice-type restrictions on top-level Parameters.parameter slices', async () => {
      const profile: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/fhir/StructureDefinition/TestPatchTopParameters',
        name: 'TestPatchTopParameters',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Parameters',
        snapshot: {
          element: [
            { id: 'Parameters', path: 'Parameters', min: 0, max: '*' },
            {
              id: 'Parameters.parameter',
              path: 'Parameters.parameter',
              min: 1,
              max: '*',
              slicing: {
                discriminator: [{ type: 'value', path: 'name' }],
                rules: 'open',
              },
            },
            {
              id: 'Parameters.parameter:type',
              path: 'Parameters.parameter',
              sliceName: 'type',
              min: 1,
              max: '1',
            },
            {
              id: 'Parameters.parameter:type.name',
              path: 'Parameters.parameter.name',
              min: 1,
              max: '1',
              type: [{ code: 'string' }],
              fixedString: 'type',
            },
            {
              id: 'Parameters.parameter:type.value[x]',
              path: 'Parameters.parameter.value[x]',
              min: 1,
              max: '1',
              type: [{ code: 'code' }],
            },
          ],
        },
      };

      const validIssues = await slicingValidator.validateSlicing(
        [{ name: 'type', valueCode: 'replace' }],
        'Parameters.parameter',
        profile,
      );
      expect(validIssues.filter(issue => issue.severity === 'error')).toEqual([]);

      const wrongNumericIssues = await slicingValidator.validateSlicing(
        [{ name: 'type', valueInteger: 123 }],
        'Parameters.parameter',
        profile,
      );
      expect(wrongNumericIssues).toContainEqual(expect.objectContaining({
        code: 'structural-primitive-type-mismatch',
        severity: 'error',
        path: 'Parameters.parameter[0].valueInteger',
      }));

      const wrongStringChoiceIssues = await slicingValidator.validateSlicing(
        [{ name: 'type', valueString: 'replace' }],
        'Parameters.parameter',
        profile,
      );
      expect(wrongStringChoiceIssues).toContainEqual(expect.objectContaining({
        code: 'structural-primitive-type-mismatch',
        severity: 'error',
        path: 'Parameters.parameter[0].valueString',
      }));

      const wrongScalarShapeIssues = await slicingValidator.validateSlicing(
        [{ name: 'type', valueCode: 123 }],
        'Parameters.parameter',
        profile,
      );
      expect(wrongScalarShapeIssues).toContainEqual(expect.objectContaining({
        code: 'structural-primitive-type-mismatch',
        severity: 'error',
        path: 'Parameters.parameter[0].valueCode',
      }));
    });

    it('keeps valid IHE.MHD.Patch.Parameters nested part slices at 0 errors while rejecting invalid choice types', async () => {
      const mhdLikeProfile: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'https://profiles.ihe.net/ITI/MHD/StructureDefinition/IHE.MHD.Patch.Parameters',
        name: 'IHEMHDPhatchParameters',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Parameters',
        snapshot: {
          element: [
            { id: 'Parameters', path: 'Parameters', min: 0, max: '*' },
            {
              id: 'Parameters.parameter',
              path: 'Parameters.parameter',
              min: 1,
              max: '*',
              slicing: { discriminator: [{ type: 'value', path: 'name' }], rules: 'open' },
            },
            {
              id: 'Parameters.parameter:operation',
              path: 'Parameters.parameter',
              sliceName: 'operation',
              min: 1,
              max: '1',
            },
            {
              id: 'Parameters.parameter:operation.name',
              path: 'Parameters.parameter.name',
              min: 1,
              max: '1',
              type: [{ code: 'string' }],
              patternString: 'operation',
            },
            {
              id: 'Parameters.parameter:operation.part',
              path: 'Parameters.parameter.part',
              min: 3,
              max: '*',
              slicing: { discriminator: [{ type: 'value', path: 'name' }], rules: 'open' },
            },
            {
              id: 'Parameters.parameter:operation.part:path',
              path: 'Parameters.parameter.part',
              sliceName: 'path',
              min: 1,
              max: '1',
            },
            {
              id: 'Parameters.parameter:operation.part:path.name',
              path: 'Parameters.parameter.part.name',
              min: 1,
              max: '1',
              type: [{ code: 'string' }],
              patternString: 'path',
            },
            {
              id: 'Parameters.parameter:operation.part:path.value[x]',
              path: 'Parameters.parameter.part.value[x]',
              min: 1,
              max: '1',
              type: [{ code: 'string' }],
            },
            {
              id: 'Parameters.parameter:operation.part:type',
              path: 'Parameters.parameter.part',
              sliceName: 'type',
              min: 1,
              max: '1',
            },
            {
              id: 'Parameters.parameter:operation.part:type.name',
              path: 'Parameters.parameter.part.name',
              min: 1,
              max: '1',
              type: [{ code: 'string' }],
              patternString: 'type',
            },
            {
              id: 'Parameters.parameter:operation.part:type.value[x]',
              path: 'Parameters.parameter.part.value[x]',
              min: 1,
              max: '1',
              type: [{ code: 'code' }],
            },
            {
              id: 'Parameters.parameter:operation.part:value',
              path: 'Parameters.parameter.part',
              sliceName: 'value',
              min: 1,
              max: '1',
            },
            {
              id: 'Parameters.parameter:operation.part:value.name',
              path: 'Parameters.parameter.part.name',
              min: 1,
              max: '1',
              type: [{ code: 'string' }],
              patternString: 'value',
            },
            {
              id: 'Parameters.parameter:operation.part:value.value[x]',
              path: 'Parameters.parameter.part.value[x]',
              min: 1,
              max: '1',
              type: [{ code: 'code' }],
            },
          ],
        },
      };

      const validParts = [
        { name: 'path', valueString: 'DocumentReference.status' },
        { name: 'type', valueCode: 'replace' },
        { name: 'value', valueCode: 'superseded' },
      ];
      const validPartIssues = await slicingValidator.validateSlicing(
        validParts,
        'Parameters.parameter.part',
        mhdLikeProfile,
        undefined,
        'Parameters.parameter:operation.part',
        'R4',
        undefined,
        'Parameters.parameter[0].part',
      );
      expect(validPartIssues.filter(issue => issue.severity === 'error')).toEqual([]);

      const invalidParts = [
        { name: 'path', valueString: 'DocumentReference.status' },
        { name: 'type', valueInteger: 123 },
        { name: 'value', valueCode: 'superseded' },
      ];
      const invalidPartIssues = await slicingValidator.validateSlicing(
        invalidParts,
        'Parameters.parameter.part',
        mhdLikeProfile,
        undefined,
        'Parameters.parameter:operation.part',
        'R4',
        undefined,
        'Parameters.parameter[0].part',
      );
      expect(invalidPartIssues).toContainEqual(expect.objectContaining({
        code: 'structural-primitive-type-mismatch',
        severity: 'error',
        path: 'Parameters.parameter[0].part[1].valueInteger',
      }));

      // Verify full single-resource validation pipeline (StructuralExecutor + ProfileExecutor + SlicingValidator)
      const e2eUrl = 'http://example.org/fhir/StructureDefinition/TestE2EPatchParameters';
      const e2eProfile: StructureDefinition = {
        ...mhdLikeProfile,
        url: e2eUrl,
        baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Parameters',
        derivation: 'constraint',
        snapshot: {
          element: [
            ...(mhdLikeProfile.snapshot?.element ?? []).slice(0, 2),
            { id: 'Parameters.parameter.name', path: 'Parameters.parameter.name', min: 1, max: '1', type: [{ code: 'string' }] },
            { id: 'Parameters.parameter.value[x]', path: 'Parameters.parameter.value[x]', min: 0, max: '1', type: [{ code: 'string' }, { code: 'code' }, { code: 'integer' }] },
            { id: 'Parameters.parameter.part', path: 'Parameters.parameter.part', min: 0, max: '*', contentReference: '#Parameters.parameter' },
            ...(mhdLikeProfile.snapshot?.element ?? []).slice(2),
          ],
        },
      };
      const emptyE2eCache = mkdtempSync(path.join(tmpdir(), 'records-mhd-empty-'));
      try {
        const e2eValidator = new RecordsValidator({
          packageCachePath: emptyE2eCache,
          bundledProfilesPath: null,
          terminologyPackageDirectories: [],
          autoDownload: false,
          preloadPackageInventory: false,
          prewarmProfileSource: false,
          profileSource: {
            async findByUrl(url: string) {
              return url.split('|')[0] === e2eUrl ? e2eProfile : null;
            },
          },
        });
        const e2eValid = await e2eValidator.validate(
          {
            resourceType: 'Parameters',
            parameter: [{ name: 'operation', part: validParts }],
          },
          e2eUrl,
          'R4',
        );
        expect(e2eValid.filter(issue => issue.severity === 'error')).toEqual([]);

        const e2eInvalid = await e2eValidator.validate(
          {
            resourceType: 'Parameters',
            parameter: [{ name: 'operation', part: invalidParts }],
          },
          e2eUrl,
          'R4',
        );
        expect(e2eInvalid).toContainEqual(expect.objectContaining({
          code: 'structural-primitive-type-mismatch',
          severity: 'error',
          path: 'Parameters.parameter[0].part[1].valueInteger',
        }));
      } finally {
        rmSync(emptyE2eCache, { recursive: true, force: true });
      }
    });

    it('enforces complex value[x] choice restrictions on Observation.component slices and child resource narrowing', async () => {
      const obsProfile: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/fhir/StructureDefinition/TestSlicedObservationComponent',
        name: 'TestSlicedObservationComponent',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Observation',
        snapshot: {
          element: [
            { id: 'Observation', path: 'Observation', min: 0, max: '*' },
            {
              id: 'Observation.component',
              path: 'Observation.component',
              min: 0,
              max: '*',
              slicing: { discriminator: [{ type: 'pattern', path: 'code' }], rules: 'open' },
            },
            {
              id: 'Observation.component:systolic',
              path: 'Observation.component',
              sliceName: 'systolic',
              min: 1,
              max: '1',
            },
            {
              id: 'Observation.component:systolic.code',
              path: 'Observation.component.code',
              min: 1,
              max: '1',
              type: [{ code: 'CodeableConcept' }],
              patternCodeableConcept: { text: 'systolic' },
            },
            {
              id: 'Observation.component:systolic.value[x]',
              path: 'Observation.component.value[x]',
              min: 1,
              max: '1',
              type: [{ code: 'Quantity' }],
            },
          ],
        },
      };

      const validObsIssues = await slicingValidator.validateSlicing(
        [{
          code: { text: 'systolic' },
          valueQuantity: { value: 120, unit: 'mmHg', system: 'http://unitsofmeasure.org', code: 'mm[Hg]' },
        }],
        'Observation.component',
        obsProfile,
      );
      expect(validObsIssues.filter(issue => issue.severity === 'error')).toEqual([]);

      const invalidObsIssues = await slicingValidator.validateSlicing(
        [{ code: { text: 'systolic' }, valueInteger: 123 }],
        'Observation.component',
        obsProfile,
      );
      expect(invalidObsIssues).toContainEqual(expect.objectContaining({
        code: 'structural-type-mismatch',
        severity: 'error',
        path: 'Observation.component[0].valueInteger',
      }));

      const resourceSliceProfile: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/fhir/StructureDefinition/TestResourceSliceParameters',
        name: 'TestResourceSliceParameters',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Parameters',
        snapshot: {
          element: [
            { id: 'Parameters', path: 'Parameters', min: 0, max: '*' },
            {
              id: 'Parameters.parameter',
              path: 'Parameters.parameter',
              min: 1,
              max: '*',
              slicing: { discriminator: [{ type: 'value', path: 'name' }], rules: 'open' },
            },
            {
              id: 'Parameters.parameter:patient',
              path: 'Parameters.parameter',
              sliceName: 'patient',
              min: 1,
              max: '1',
            },
            {
              id: 'Parameters.parameter:patient.name',
              path: 'Parameters.parameter.name',
              min: 1,
              max: '1',
              type: [{ code: 'string' }],
              fixedString: 'patient',
            },
            {
              id: 'Parameters.parameter:patient.resource',
              path: 'Parameters.parameter.resource',
              min: 1,
              max: '1',
              type: [{ code: 'Patient' }],
            },
          ],
        },
      };

      const wrongResourceIssues = await slicingValidator.validateSlicing(
        [{ name: 'patient', resource: { resourceType: 'Observation', status: 'final', code: { text: 'x' } } }],
        'Parameters.parameter',
        resourceSliceProfile,
      );
      expect(wrongResourceIssues).toContainEqual(expect.objectContaining({
        code: 'structural-type-mismatch',
        severity: 'error',
        path: 'Parameters.parameter[0].resource',
      }));
    });
  });

  describe('ZULIP-2: R5 Base extension context in R4 and nested extensions', () => {
    it('synthesizes Base at the root of R4 Element and Resource type hierarchies and nested extensions', async () => {
      const r4Definitions: Record<string, StructureDefinition> = {
        Appointment: {
          resourceType: 'StructureDefinition',
          url: 'http://hl7.org/fhir/StructureDefinition/Appointment',
          name: 'Appointment',
          status: 'active',
          kind: 'resource',
          abstract: false,
          type: 'Appointment',
          baseDefinition: 'http://hl7.org/fhir/StructureDefinition/DomainResource',
          snapshot: {
            element: [
              { path: 'Appointment' },
              { path: 'Appointment.patientInstruction', type: [{ code: 'string' }] },
            ],
          },
        },
        DomainResource: {
          resourceType: 'StructureDefinition',
          url: 'http://hl7.org/fhir/StructureDefinition/DomainResource',
          name: 'DomainResource',
          status: 'active',
          kind: 'resource',
          abstract: true,
          type: 'DomainResource',
          baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Resource',
          snapshot: { element: [] },
        },
        Resource: {
          resourceType: 'StructureDefinition',
          url: 'http://hl7.org/fhir/StructureDefinition/Resource',
          name: 'Resource',
          status: 'active',
          kind: 'resource',
          abstract: true,
          type: 'Resource',
          snapshot: { element: [] },
        },
        string: {
          resourceType: 'StructureDefinition',
          url: 'http://hl7.org/fhir/StructureDefinition/string',
          name: 'string',
          status: 'active',
          kind: 'primitive-type',
          abstract: false,
          type: 'string',
          baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Element',
          snapshot: { element: [] },
        },
        Element: {
          resourceType: 'StructureDefinition',
          url: 'http://hl7.org/fhir/StructureDefinition/Element',
          name: 'Element',
          status: 'active',
          kind: 'complex-type',
          abstract: true,
          type: 'Element',
          snapshot: { element: [] },
        },
      };
      const lookup: TypeDefinitionLookup = async name => r4Definitions[name] ?? null;

      const paths = await resolveLogicalPaths('Appointment', 'Appointment.patientInstruction', lookup);
      expect(paths).toContain('Base');
      expect(paths).toContain('Element');

      const baseContext = [{ type: 'element' as const, expression: 'Base' }];
      expect(checkExtensionContextUsage(baseContext, {
        resourceType: 'Appointment',
        elementPath: 'Appointment',
        attachment: 'resource-root',
      })).toBe('allowed');

      for (const fhirVersion of ['R4', 'R4B', 'R5', 'R6'] as const) {
        const nestedIssues = await validateExtensionContextUsage({
          url: 'http://hl7.org/fhir/StructureDefinition/_datatype',
          path: 'Appointment.patientInstruction.extension[0].extension[0]',
          resourceType: 'Appointment',
          fhirVersion,
          site: {
            resourceType: 'Appointment',
            elementPath: 'Appointment.patientInstruction.extension',
            attachment: 'nested-extension',
            parentExtensionUrl: 'http://hl7.org/fhir/5.0/StructureDefinition/extension-Appointment.patientInstruction',
          },
          getDeclaredContexts: async () => baseContext,
        });
        expect(nestedIssues).toEqual([]);
      }
    });

    it('validates R5->R4 cross-version Appointment._patientInstruction with _datatype extension at 0 context errors', async () => {
      const appointmentResource = {
        resourceType: 'Appointment',
        status: 'booked',
        start: '2026-09-15T10:00:00Z',
        end: '2026-09-15T10:30:00Z',
        participant: [{ actor: { reference: 'Patient/123' }, status: 'accepted' }],
        _patientInstruction: {
          extension: [{
            url: 'http://hl7.org/fhir/5.0/StructureDefinition/extension-Appointment.patientInstruction',
            extension: [
              { url: 'http://hl7.org/fhir/StructureDefinition/_datatype', valueString: 'CodeableReference' },
              { url: 'reference', valueReference: { display: 'Arrive with a full bladder.' } },
            ],
          }],
        },
      };
      const coreAppointmentPkg = findInstalledPackageDir('hl7.fhir.r4.core#', 'StructureDefinition-Appointment.json');
      const xverPkg = findInstalledPackageDir('hl7.fhir.uv.xver-r5.r4#', 'StructureDefinition-ext-R5-Appointment.patientInstruction.json');
      const uvExtPkg = findInstalledPackageDir('hl7.fhir.uv.extensions.r4#', 'StructureDefinition-datatype.json');
      const emptyCacheDir = mkdtempSync(path.join(tmpdir(), 'records-appt-empty-'));
      let issues: Awaited<ReturnType<RecordsValidator['validate']>>;
      try {
        if (coreAppointmentPkg && xverPkg && uvExtPkg) {
          const sdCache = new Map<string, StructureDefinition | null>();
          const pkgDirs = [xverPkg.fullPath, uvExtPkg.fullPath, coreAppointmentPkg.fullPath];
          const scopedValidator = new RecordsValidator({
            packageCachePath: emptyCacheDir,
            bundledProfilesPath: null,
            terminologyPackageDirectories: [],
            autoDownload: false,
            preloadPackageInventory: false,
            prewarmProfileSource: false,
            profileSource: {
              async findByUrl(url: string) {
                return loadDirectSdFromPackages(pkgDirs, url, sdCache);
              },
            },
          });
          issues = await scopedValidator.validate(appointmentResource, undefined, 'R4');
        } else {
        const portableAppointmentProfiles: Record<string, StructureDefinition> = {
          'http://hl7.org/fhir/StructureDefinition/Appointment': {
            resourceType: 'StructureDefinition',
            url: 'http://hl7.org/fhir/StructureDefinition/Appointment',
            version: '4.0.1',
            name: 'Appointment',
            status: 'active',
            fhirVersion: '4.0.1',
            kind: 'resource',
            abstract: false,
            type: 'Appointment',
            baseDefinition: 'http://hl7.org/fhir/StructureDefinition/DomainResource',
            derivation: 'specialization',
            snapshot: {
              element: [
                { id: 'Appointment', path: 'Appointment', min: 0, max: '*' },
                { id: 'Appointment.status', path: 'Appointment.status', min: 1, max: '1', type: [{ code: 'code' }] },
                { id: 'Appointment.start', path: 'Appointment.start', min: 0, max: '1', type: [{ code: 'instant' }] },
                { id: 'Appointment.end', path: 'Appointment.end', min: 0, max: '1', type: [{ code: 'instant' }] },
                { id: 'Appointment.patientInstruction', path: 'Appointment.patientInstruction', min: 0, max: '1', type: [{ code: 'string' }] },
                { id: 'Appointment.participant', path: 'Appointment.participant', min: 1, max: '*', type: [{ code: 'BackboneElement' }] },
                { id: 'Appointment.participant.actor', path: 'Appointment.participant.actor', min: 0, max: '1', type: [{ code: 'Reference' }] },
                { id: 'Appointment.participant.status', path: 'Appointment.participant.status', min: 1, max: '1', type: [{ code: 'code' }] },
              ],
            },
          },
          'http://hl7.org/fhir/5.0/StructureDefinition/extension-Appointment.patientInstruction': {
            resourceType: 'StructureDefinition',
            url: 'http://hl7.org/fhir/5.0/StructureDefinition/extension-Appointment.patientInstruction',
            version: '0.1.0',
            name: 'ExtensionAppointment_PatientInstruction',
            status: 'active',
            fhirVersion: '4.0.1',
            kind: 'complex-type',
            abstract: false,
            context: [{ type: 'element', expression: 'Appointment.patientInstruction' }],
            type: 'Extension',
            baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Extension',
            derivation: 'constraint',
            snapshot: {
              element: [
                { id: 'Extension', path: 'Extension', min: 0, max: '*' },
                {
                  id: 'Extension.extension',
                  path: 'Extension.extension',
                  min: 0,
                  max: '*',
                  type: [{ code: 'Extension' }],
                  slicing: { discriminator: [{ type: 'value', path: 'url' }], rules: 'open' },
                },
                { id: 'Extension.extension:_datatype', path: 'Extension.extension', sliceName: '_datatype', min: 1, max: '1', type: [{ code: 'Extension' }] },
                { id: 'Extension.extension:_datatype.url', path: 'Extension.extension.url', min: 1, max: '1', type: [{ code: 'uri' }], fixedUri: 'http://hl7.org/fhir/StructureDefinition/_datatype' },
                { id: 'Extension.extension:_datatype.value[x]', path: 'Extension.extension.value[x]', min: 1, max: '1', type: [{ code: 'string' }], fixedString: 'CodeableReference' },
                { id: 'Extension.extension:reference', path: 'Extension.extension', sliceName: 'reference', min: 0, max: '1', type: [{ code: 'Extension' }] },
                { id: 'Extension.extension:reference.url', path: 'Extension.extension.url', min: 1, max: '1', type: [{ code: 'uri' }], fixedUri: 'reference' },
                { id: 'Extension.extension:reference.value[x]', path: 'Extension.extension.value[x]', min: 0, max: '1', type: [{ code: 'Reference' }] },
                { id: 'Extension.url', path: 'Extension.url', min: 1, max: '1', type: [{ code: 'uri' }], fixedUri: 'http://hl7.org/fhir/5.0/StructureDefinition/extension-Appointment.patientInstruction' },
                { id: 'Extension.value[x]', path: 'Extension.value[x]', min: 0, max: '0' },
              ],
            },
          },
          'http://hl7.org/fhir/StructureDefinition/_datatype': {
            resourceType: 'StructureDefinition',
            url: 'http://hl7.org/fhir/StructureDefinition/_datatype',
            version: '5.4.0',
            name: 'Datatype',
            status: 'active',
            fhirVersion: '4.0.1',
            kind: 'complex-type',
            abstract: false,
            context: [{ type: 'element', expression: 'Base' }],
            type: 'Extension',
            baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Extension',
            derivation: 'constraint',
            snapshot: {
              element: [
                { id: 'Extension', path: 'Extension', min: 0, max: '1' },
                { id: 'Extension.extension', path: 'Extension.extension', min: 0, max: '0', type: [{ code: 'Extension' }] },
                { id: 'Extension.url', path: 'Extension.url', min: 1, max: '1', type: [{ code: 'uri' }], fixedUri: 'http://hl7.org/fhir/StructureDefinition/_datatype' },
                { id: 'Extension.value[x]', path: 'Extension.value[x]', min: 1, max: '1', type: [{ code: 'string' }] },
              ],
            },
          },
          'http://hl7.org/fhir/StructureDefinition/DomainResource': {
            resourceType: 'StructureDefinition',
            url: 'http://hl7.org/fhir/StructureDefinition/DomainResource',
            version: '4.0.1',
            name: 'DomainResource',
            status: 'active',
            fhirVersion: '4.0.1',
            kind: 'resource',
            abstract: true,
            type: 'DomainResource',
            baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Resource',
            snapshot: { element: [{ id: 'DomainResource', path: 'DomainResource', min: 0, max: '*' }] },
          },
          'http://hl7.org/fhir/StructureDefinition/Resource': {
            resourceType: 'StructureDefinition',
            url: 'http://hl7.org/fhir/StructureDefinition/Resource',
            version: '4.0.1',
            name: 'Resource',
            status: 'active',
            fhirVersion: '4.0.1',
            kind: 'resource',
            abstract: true,
            type: 'Resource',
            snapshot: { element: [{ id: 'Resource', path: 'Resource', min: 0, max: '*' }] },
          },
          'http://hl7.org/fhir/StructureDefinition/string': {
            resourceType: 'StructureDefinition',
            url: 'http://hl7.org/fhir/StructureDefinition/string',
            version: '4.0.1',
            name: 'string',
            status: 'active',
            fhirVersion: '4.0.1',
            kind: 'primitive-type',
            abstract: false,
            type: 'string',
            baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Element',
            snapshot: { element: [{ id: 'string', path: 'string', min: 0, max: '*' }] },
          },
          'http://hl7.org/fhir/StructureDefinition/Element': {
            resourceType: 'StructureDefinition',
            url: 'http://hl7.org/fhir/StructureDefinition/Element',
            version: '4.0.1',
            name: 'Element',
            status: 'active',
            fhirVersion: '4.0.1',
            kind: 'complex-type',
            abstract: true,
            type: 'Element',
            snapshot: { element: [{ id: 'Element', path: 'Element', min: 0, max: '*' }] },
          },
        };
          issues = await new RecordsValidator({
            packageCachePath: emptyCacheDir,
            bundledProfilesPath: null,
            terminologyPackageDirectories: [],
            autoDownload: false,
            preloadPackageInventory: false,
            prewarmProfileSource: false,
            profileSource: {
              async findByUrl(url: string) {
                return portableAppointmentProfiles[url.split('|')[0]] ?? null;
              },
            },
          }).validate(appointmentResource, undefined, 'R4');
        }
      } finally {
        rmSync(emptyCacheDir, { recursive: true, force: true });
      }

      expect(issues.filter(issue => issue.code === 'profile-extension-context-wrong')).toEqual([]);
      expect(issues.filter(issue => issue.severity === 'error')).toEqual([]);
    });
  });

  describe('ZULIP-3: FHIRPath Quantity literal .unit unquoting', () => {
    it('returns unquoted UCUM unit on Quantity literal .unit while preserving .value, .toString(), and calendar units', () => {
      const model = getFhirPathModel('R4');

      expect(unquoteFhirPathQuantityUnit("'mg'")).toBe('mg');
      expect(unquoteFhirPathQuantityUnit('year')).toBe('year');

      expect(fhirpath.evaluate({}, "(3 'mg').unit", {}, model)).toEqual(['mg']);
      expect(fhirpath.evaluate({}, "(3 'mg').unit = 'mg'", {}, model)).toEqual([true]);
      expect(fhirpath.evaluate({}, "(3 'mg').value = 3", {}, model)).toEqual([true]);
      expect(fhirpath.evaluate({}, "(3 'mg').toString()", {}, model)).toEqual(["3 'mg'"]);
      expect(fhirpath.evaluate({}, "(1 year).unit = 'year'", {}, model)).toEqual([true]);
      expect(fhirpath.evaluate({}, "(1 'mg' + 2 'mg').unit = 'mg'", {}, model)).toEqual([true]);

      // FHIR Quantity resource elements retain their literal JSON string untouched.
      expect(fhirpath.evaluate(
        { resourceType: 'Observation', valueQuantity: { value: 3, unit: "'mg'" } },
        'Observation.valueQuantity.unit',
        {},
        model,
      )).toEqual(["'mg'"]);
    });

    it('evaluates Quantity literal .unit invariants cleanly inside ConstraintValidator', async () => {
      const validator = new ConstraintValidator();
      const issues = await validator.validate(
        { resourceType: 'Basic', code: { text: 'test' } },
        [{
          id: 'Basic',
          path: 'Basic',
          constraint: [
            {
              key: 'qty-unit-1',
              severity: 'error',
              human: 'Quantity literal .unit is unquoted',
              expression: "(3 'mg').unit = 'mg' and (3 'mg').value = 3 and (3 'mg').toString() = '3 \\'mg\\'' and (1 year).unit = 'year'",
            },
          ],
        }],
        'http://example.org/fhir/StructureDefinition/BasicQuantityUnitTest',
        { fhirVersion: 'R4' },
      );
      expect(issues).toEqual([]);
    });
  });

  describe('DACH-1: CH-Core ZSR, gematik ISiK 6 Viererschema, and ePA 3.0 eMP sandbox invariants', () => {
    const zsrExpression =
      "((substring(1,1).toInteger()*6)+(substring(2,1).toInteger()*5)+(substring(3,1).toInteger()*4)+"
      + "(substring(4,1).toInteger()*3)+(substring(5,1).toInteger()*2)+(substring(6,1).toInteger()))mod(26)="
      + "iif(substring(0,1)='A',1,iif(substring(0,1)='B',2,iif(substring(0,1)='C',3,iif(substring(0,1)='D',4,"
      + "iif(substring(0,1)='E',5,iif(substring(0,1)='F',6,iif(substring(0,1)='G',7,iif(substring(0,1)='H',8,"
      + "iif(substring(0,1)='I',9,iif(substring(0,1)='J',10,iif(substring(0,1)='K',11,iif(substring(0,1)='L',12,"
      + "iif(substring(0,1)='M',13,iif(substring(0,1)='N',14,iif(substring(0,1)='O',15,iif(substring(0,1)='P',16,"
      + "iif(substring(0,1)='Q',17,iif(substring(0,1)='R',18,iif(substring(0,1)='S',19,iif(substring(0,1)='T',20,"
      + "iif(substring(0,1)='U',21,iif(substring(0,1)='V',22,iif(substring(0,1)='W',23,iif(substring(0,1)='X',24,"
      + "iif(substring(0,1)='Y',25,iif(substring(0,1)='Z',26,-1))))))))))))))))))))))))))";

    const isikViererschemaRegex = '.*\\d+\\s*[-–]\\s*\\d+\\s*[-–]\\s*\\d+\\s*[-–]\\d+.*';
    const isikViererschemaExpr = `text.exists() implies text.matches('${isikViererschemaRegex.replace(/\\/g, '\\\\')}').not()`;

    const epaDateTimeRegex =
      '^([0-9]([0-9]([0-9][1-9]|[1-9]0)|[1-9]00)|[1-9]000)-(0[1-9]|1[0-2])-(0[1-9]|[1-2][0-9]|3[0-1])'
      + '(T([01][0-9]|2[0-3]):[0-5][0-9]:([0-5][0-9]|60)(\\.[0-9]+)?(Z|(\\+|-)((0[0-9]|1[0-3]):[0-5][0-9]|14:00)))?$';
    const epaDateTimeExpr = `toString().matches('${epaDateTimeRegex.replace(/\\/g, '\\\\')}')`;

    it('evaluates CH-Core zsr-check-digit (depth 27, 26 nested iifs), flagging invalid A000009 and passing valid A000001', async () => {
      const cache = new ConstraintExpressionCache();
      const compiled = cache.getOrCompile(zsrExpression, 'R4');
      expect(compiled('A000001', {}, { traceFn: () => {} })).toEqual([true]);
      expect(compiled('A000009', {}, { traceFn: () => {} })).toEqual([false]);

      const sdCache = new SDFHIRPathExpressionCache();
      const sdCompiled = sdCache.getOrCompile(zsrExpression, 'R4');
      expect(sdCompiled).not.toBeNull();
      expect(sdCompiled!('A000001', {}, { traceFn: () => {} })).toEqual([true]);
      expect(sdCompiled!('A000009', {}, { traceFn: () => {} })).toEqual([false]);

      const chCorePractitionerUrl = 'http://fhir.ch/ig/ch-core/StructureDefinition/ch-core-practitioner';
      const badPractitioner = {
        resourceType: 'Practitioner',
        identifier: [{
          system: 'urn:oid:2.16.756.5.30.1.123.100.2.1.1',
          value: 'A000009',
        }],
      };
      const goodPractitioner = {
        resourceType: 'Practitioner',
        identifier: [{
          system: 'urn:oid:2.16.756.5.30.1.123.100.2.1.1',
          value: 'A000001',
        }],
      };
      const coreR4Pkg = findInstalledPackageDir('hl7.fhir.r4.core#', 'StructureDefinition-Practitioner.json');
      const chCorePkg = findInstalledPackageDir('ch.fhir.ig.ch-core#', 'StructureDefinition-ch-core-practitioner.json');
      const emptyChCache = mkdtempSync(path.join(tmpdir(), 'records-ch-empty-'));
      let badIssues: Awaited<ReturnType<RecordsValidator['validate']>>;
      let goodIssues: Awaited<ReturnType<RecordsValidator['validate']>>;
      try {
        if (!coreR4Pkg || !chCorePkg) {
          const zsrIdentifierUrl = 'http://fhir.ch/ig/ch-core/StructureDefinition/ch-core-zsr-identifier';
          const portableZsrIdentifier: StructureDefinition = {
            resourceType: 'StructureDefinition',
            url: zsrIdentifierUrl,
            version: '5.0.0',
            name: 'CHCoreZSRIdentifier',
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
                {
                  id: 'Identifier.system',
                  path: 'Identifier.system',
                  min: 1,
                  max: '1',
                  type: [{ code: 'uri' }],
                  fixedUri: 'urn:oid:2.16.756.5.30.1.123.100.2.1.1',
                },
                {
                  id: 'Identifier.value',
                  path: 'Identifier.value',
                  min: 1,
                  max: '1',
                  type: [{ code: 'string' }],
                  constraint: [{
                    key: 'zsr-check-digit',
                    severity: 'warning',
                    human: 'ZSR must pass the modulus 26 check',
                    expression: zsrExpression,
                  }],
                },
              ],
            },
          };
          const portableChCorePractitioner: StructureDefinition = {
            resourceType: 'StructureDefinition',
            url: chCorePractitionerUrl,
            version: '5.0.0',
            name: 'CHCorePractitioner',
            status: 'active',
            fhirVersion: '4.0.1',
            kind: 'resource',
            abstract: false,
            type: 'Practitioner',
            baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Practitioner',
            derivation: 'constraint',
            snapshot: {
              element: [
                { id: 'Practitioner', path: 'Practitioner', min: 0, max: '*' },
                {
                  id: 'Practitioner.identifier',
                  path: 'Practitioner.identifier',
                  min: 0,
                  max: '*',
                  type: [{ code: 'Identifier' }],
                  slicing: { discriminator: [{ type: 'value', path: 'system' }], rules: 'open' },
                },
                {
                  id: 'Practitioner.identifier:ZSR',
                  path: 'Practitioner.identifier',
                  sliceName: 'ZSR',
                  min: 0,
                  max: '*',
                  type: [{ code: 'Identifier', profile: [zsrIdentifierUrl] }],
                },
              ],
            },
          };
          const portableBasePractitioner: StructureDefinition = {
            resourceType: 'StructureDefinition',
            url: 'http://hl7.org/fhir/StructureDefinition/Practitioner',
            version: '4.0.1',
            name: 'Practitioner',
            status: 'active',
            fhirVersion: '4.0.1',
            kind: 'resource',
            abstract: false,
            type: 'Practitioner',
            baseDefinition: 'http://hl7.org/fhir/StructureDefinition/DomainResource',
            derivation: 'specialization',
            snapshot: {
              element: [
                { id: 'Practitioner', path: 'Practitioner', min: 0, max: '*' },
                { id: 'Practitioner.identifier', path: 'Practitioner.identifier', min: 0, max: '*', type: [{ code: 'Identifier' }] },
              ],
            },
          };
          const isolatedChValidator = new RecordsValidator({
            packageCachePath: emptyChCache,
            bundledProfilesPath: null,
            terminologyPackageDirectories: [],
            autoDownload: false,
            preloadPackageInventory: false,
            prewarmProfileSource: false,
            profileSource: {
              async findByUrl(url: string) {
                const bare = url.split('|')[0];
                if (bare === chCorePractitionerUrl) return portableChCorePractitioner;
                if (bare === zsrIdentifierUrl) return portableZsrIdentifier;
                if (bare === portableBasePractitioner.url) return portableBasePractitioner;
                return null;
              },
            },
          });
          badIssues = await isolatedChValidator.validate(badPractitioner, chCorePractitionerUrl, 'R4');
          goodIssues = await isolatedChValidator.validate(goodPractitioner, chCorePractitionerUrl, 'R4');
        } else {
          const sdCache = new Map<string, StructureDefinition | null>();
          const pkgDirs = [chCorePkg.fullPath, coreR4Pkg.fullPath];
          const scopedChValidator = new RecordsValidator({
            packageCachePath: emptyChCache,
            bundledProfilesPath: null,
            terminologyPackageDirectories: [],
            autoDownload: false,
            preloadPackageInventory: false,
            prewarmProfileSource: false,
            profileSource: {
              async findByUrl(url: string) {
                return loadDirectSdFromPackages(pkgDirs, url, sdCache);
              },
            },
          });
          badIssues = await scopedChValidator.validate(badPractitioner, chCorePractitionerUrl, 'R4');
          goodIssues = await scopedChValidator.validate(goodPractitioner, chCorePractitionerUrl, 'R4');
        }
      } finally {
        rmSync(emptyChCache, { recursive: true, force: true });
      }
      expect(badIssues.filter(issue => issue.code === 'profile-constraint-evaluation-error')).toEqual([]);
      expect(badIssues.some(issue =>
        issue.severity === 'warning' && issue.message.includes('zsr-check-digit'),
      )).toBe(true);
      expect(goodIssues.filter(issue => issue.code === 'profile-constraint-evaluation-error')).toEqual([]);
      expect(goodIssues.some(issue => issue.message.includes('zsr-check-digit'))).toBe(false);
    });

    it('accepts and evaluates ISiK 6 DosageWarnungViererschemaInText and ePA 3.0 epa-datetime in O(N) while blocking ReDoS patterns', async () => {
      // Raw `.*\d+...` stays rejected in `isSafeRegexPattern` (protecting `^(?:...)$` callers),
      // while boolean substring-match normalization rewrites it to linear-time `(?:^|\D)\d+...`.
      expect(isSafeRegexPattern(isikViererschemaRegex)).toBe(false);
      expect(normalizeSubstringMatchRegex(isikViererschemaRegex)).toBe(
        '(?:^|\\D)\\d+\\s*[-–]\\s*\\d+\\s*[-–]\\s*\\d+\\s*[-–]\\d+',
      );
      expect(isSafeRegexPattern(normalizeSubstringMatchRegex(isikViererschemaRegex))).toBe(true);
      expect(compileSafeRegex(isikViererschemaRegex)).not.toBeNull();
      expect(isSafeRegexPattern(epaDateTimeRegex)).toBe(true);
      expect(checkFhirpathSandbox(isikViererschemaExpr).ok).toBe(true);
      expect(checkFhirpathSandbox(`text.matchesFull('${isikViererschemaRegex.replace(/\\/g, '\\\\')}')`).ok).toBe(false);
      expect(checkFhirpathSandbox(`text.replaceMatches('${isikViererschemaRegex.replace(/\\/g, '\\\\')}', 'x')`).ok).toBe(false);
      expect(checkFhirpathSandbox(epaDateTimeExpr).ok).toBe(true);

      // Verify ReDoS attack patterns remain strictly rejected.
      expect(isSafeRegexPattern('(a+)+$')).toBe(false);
      expect(isSafeRegexPattern('(a|a)+')).toBe(false);
      expect(isSafeRegexPattern('(a|aa)(a|aa)(a|aa)(a|aa)(a|aa)(a|aa)(a|aa)')).toBe(false);
      expect(isSafeRegexPattern('.*a.*b.*c')).toBe(false);
      expect(isSafeRegexPattern('.*\\d+x')).toBe(false);
      expect(isSafeRegexPattern('.*\\d+.*x')).toBe(false);
      expect(compileSafeRegex('.*\\d+.*x')).toBeNull();
      expect(isSafeRegexPattern('.*a*b')).toBe(false);
      expect(isSafeRegexPattern('\\d+\\s*\\d+')).toBe(false);
      expect(isSafeRegexPattern('[^@]+@?[^@]+@?[^@]+')).toBe(false);
      expect(isSafeRegexPattern('(a)\\1+')).toBe(false);

      const validator = new ConstraintValidator();
      const dosageElements = [{
        id: 'MedicationStatement.dosage',
        path: 'MedicationStatement.dosage',
        constraint: [{
          key: 'DosageWarnungViererschemaInText',
          severity: 'warning' as const,
          human: 'Viererschema im Freitext vermeiden',
          expression: isikViererschemaExpr,
        }],
      }];

      const viererschemaIssues = await validator.validate(
        {
          resourceType: 'MedicationStatement',
          status: 'active',
          dosage: [{ text: '1-0-1-0 Tabletten' }],
        },
        dosageElements,
        'https://gematik.de/fhir/isik/StructureDefinition/ISiKMedikationsInformation',
        { fhirVersion: 'R4' },
      );
      expect(viererschemaIssues.filter(issue => issue.code === 'profile-constraint-evaluation-error')).toEqual([]);
      expect(viererschemaIssues).toContainEqual(expect.objectContaining({
        severity: 'warning',
      }));

      const cleanDosageIssues = await validator.validate(
        {
          resourceType: 'MedicationStatement',
          status: 'active',
          dosage: [{ text: '1 Tablette morgens' }],
        },
        dosageElements,
        'https://gematik.de/fhir/isik/StructureDefinition/ISiKMedikationsInformation',
        { fhirVersion: 'R4' },
      );
      expect(cleanDosageIssues).toEqual([]);

      // Adversarial 8 KB all-digit input (`'9'.repeat(8192)`) must run in O(N) (< 50 ms),
      // never O(N^3) cubic backtracking.
      const adversarialDigits = '9'.repeat(8_192);
      const safeRegexStart = performance.now();
      expect(testSafeRegex(isikViererschemaRegex, adversarialDigits)).toBe(false);
      expect(performance.now() - safeRegexStart).toBeLessThan(50);

      const constraintStart = performance.now();
      const adversarialIssues = await validator.validate(
        {
          resourceType: 'MedicationStatement',
          status: 'active',
          dosage: [{ text: adversarialDigits }],
        },
        dosageElements,
        'https://gematik.de/fhir/isik/StructureDefinition/ISiKMedikationsInformation',
        { fhirVersion: 'R4' },
      );
      expect(performance.now() - constraintStart).toBeLessThan(50);
      expect(adversarialIssues).toEqual([]);

      const epaElements = [{
        id: 'MedicationRequest.authoredOn',
        path: 'MedicationRequest.authoredOn',
        constraint: [{
          key: 'epa-datetime',
          severity: 'error' as const,
          human: 'Volles Datum oder Datum mit Uhrzeit und Zeitzone erforderlich',
          expression: epaDateTimeExpr,
        }],
      }];

      const validEpaIssues = await validator.validate(
        {
          resourceType: 'MedicationRequest',
          status: 'active',
          intent: 'order',
          authoredOn: '2026-05-01T10:30:00+02:00',
        },
        epaElements,
        'https://gematik.de/fhir/epa-medication/StructureDefinition/epa-medication-request',
        { fhirVersion: 'R4' },
      );
      expect(validEpaIssues).toEqual([]);

      const partialMonthEpaIssues = await validator.validate(
        {
          resourceType: 'MedicationRequest',
          status: 'active',
          intent: 'order',
          authoredOn: '2026-05',
        },
        epaElements,
        'https://gematik.de/fhir/epa-medication/StructureDefinition/epa-medication-request',
        { fhirVersion: 'R4' },
      );
      expect(partialMonthEpaIssues).toContainEqual(expect.objectContaining({
        severity: 'error',
      }));
    });
  });

  describe('Slice child complex datatypes present in KNOWN_FHIR_RESOURCE_TYPES', () => {
    const slicingValidator = new SlicingValidator();

    it('accepts BackboneElement, Narrative, and Signature objects on slice children without resourceType', async () => {
      const profile: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/fhir/StructureDefinition/TestSlicedBundleAndComposition',
        name: 'TestSlicedBundleAndComposition',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Bundle',
        snapshot: {
          element: [
            { id: 'Bundle', path: 'Bundle', min: 0, max: '*' },
            {
              id: 'Bundle.entry',
              path: 'Bundle.entry',
              min: 1,
              max: '*',
              slicing: { discriminator: [{ type: 'value', path: 'request.url' }], rules: 'open' },
            },
            { id: 'Bundle.entry:obs', path: 'Bundle.entry', sliceName: 'obs', min: 1, max: '1' },
            {
              id: 'Bundle.entry:obs.request',
              path: 'Bundle.entry.request',
              min: 1,
              max: '1',
              type: [{ code: 'BackboneElement' }],
            },
            {
              id: 'Bundle.entry:obs.request.url',
              path: 'Bundle.entry.request.url',
              min: 1,
              max: '1',
              type: [{ code: 'uri' }],
              fixedUri: 'Observation',
            },
          ],
        },
      };

      const issues = await slicingValidator.validateSlicing(
        [{ request: { method: 'POST', url: 'Observation' } }],
        'Bundle.entry',
        profile,
      );
      expect(issues.filter(i => i.code === 'structural-type-mismatch')).toEqual([]);
    });
  });
});
