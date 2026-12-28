import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ProfileExecutor, type DatatypeProfileLoader, type ProfileValidationContext } from '../core/executors/profile-executor.js';
import { resolveDefaultBundledProfilesPath } from '../core/sd-loader-bundled-path.js';
import type { StructureDefinitionLoader } from '../core/structure-definition-loader.js';
import type { StructureDefinition } from '../core/structure-definition-types.js';
import { RecordsValidator } from '../core/validator-engine.js';
import {
  applyProfileLoadingSettings,
  getActiveMustSupportRuntimeSettings,
  getLoaderMustSupportRuntimeSettings,
  resolveEffectiveMustSupportSettings,
  resolveMustSupportRuntimeSettings,
  setLoaderMustSupportRuntimeSettings,
  withMustSupportRuntimeSettings,
  type ValidationSettingsWithObligations,
} from '../core/validator-runtime-settings.js';
import type { ConstraintValidator } from '../validators/constraint-validator.js';
import type { ExtensionValidator } from '../validators/extension-validator.js';
import {
  evaluateMustSupportReadiness,
  extractMustSupportElements,
  summarizeMustSupportReadiness,
  validateMustSupportReadiness,
  type MustSupportReadinessSummary,
} from '../validators/must-support-validator.js';
import type { SlicingValidator } from '../validators/slicing-validator.js';

const BUNDLED_PROFILES_DIR = resolveDefaultBundledProfilesPath();

const RACE_EXT_URL = 'http://hl7.org/fhir/us/core/StructureDefinition/us-core-race';
const ETHNICITY_EXT_URL = 'http://hl7.org/fhir/us/core/StructureDefinition/us-core-ethnicity';

function createProfileExecutor(profileLoader?: DatatypeProfileLoader): ProfileExecutor {
  const mockExtension = { validateExtensions: vi.fn().mockResolvedValue([]) } as unknown as ExtensionValidator;
  const mockSlicing = {
    setMustSupportSeverity: vi.fn(),
    validateSlicing: vi.fn().mockResolvedValue([]),
  } as unknown as SlicingValidator;
  const mockConstraint = { validate: vi.fn().mockResolvedValue([]) } as unknown as ConstraintValidator;
  return new ProfileExecutor(mockExtension, mockSlicing, mockConstraint, undefined, profileLoader);
}

const US_CORE_PATIENT_SD: StructureDefinition = {
  resourceType: 'StructureDefinition',
  url: 'http://hl7.org/fhir/us/core/StructureDefinition/us-core-patient',
  version: '6.1.0',
  name: 'USCorePatientProfile',
  status: 'active',
  kind: 'resource',
  abstract: false,
  type: 'Patient',
  snapshot: {
    element: [
      { id: 'Patient', path: 'Patient', mustSupport: true },
      { id: 'Patient.id', path: 'Patient.id', mustSupport: true },
      { id: 'Patient.meta', path: 'Patient.meta', mustSupport: true },
      { id: 'Patient.implicitRules', path: 'Patient.implicitRules', mustSupport: true },
      { id: 'Patient.language', path: 'Patient.language', mustSupport: true },
      { id: 'Patient.text', path: 'Patient.text', mustSupport: true },
      { id: 'Patient.extension', path: 'Patient.extension', mustSupport: true },
      {
        id: 'Patient.extension:race',
        path: 'Patient.extension',
        sliceName: 'race',
        mustSupport: true,
        type: [{ code: 'Extension', profile: [RACE_EXT_URL] }],
      },
      {
        id: 'Patient.extension:ethnicity',
        path: 'Patient.extension',
        sliceName: 'ethnicity',
        mustSupport: true,
        type: [{ code: 'Extension' }],
      },
      {
        id: 'Patient.extension:ethnicity.url',
        path: 'Patient.extension.url',
        fixedUri: ETHNICITY_EXT_URL,
      },
      {
        id: 'Patient.identifier',
        path: 'Patient.identifier',
        mustSupport: true,
        slicing: { discriminator: [{ type: 'value', path: 'system' }], rules: 'open' },
      },
      { id: 'Patient.identifier:mrn', path: 'Patient.identifier', sliceName: 'mrn', mustSupport: true },
      { id: 'Patient.identifier:mrn.system', path: 'Patient.identifier.system', fixedUri: 'http://hospital.example.org/mrn' },
      { id: 'Patient.identifier:mrn.value', path: 'Patient.identifier.value', mustSupport: true },
      { id: 'Patient.name', path: 'Patient.name', mustSupport: true },
      { id: 'Patient.name.family', path: 'Patient.name.family', mustSupport: true },
      { id: 'Patient.telecom', path: 'Patient.telecom' },
      { id: 'Patient.telecom.system', path: 'Patient.telecom.system', mustSupport: true },
      { id: 'Patient.telecom.value', path: 'Patient.telecom.value', mustSupport: true },
      { id: 'Patient.gender', path: 'Patient.gender', mustSupport: true },
      { id: 'Patient.birthDate', path: 'Patient.birthDate', mustSupport: true },
      { id: 'Patient.address', path: 'Patient.address', mustSupport: true },
      { id: 'Patient.address.city', path: 'Patient.address.city', mustSupport: true },
      { id: 'Patient.photo', path: 'Patient.photo', mustSupport: true, max: '0' },
    ],
  },
};

const US_CORE_DOCREF_SD: StructureDefinition = {
  resourceType: 'StructureDefinition',
  url: 'http://hl7.org/fhir/us/core/StructureDefinition/us-core-documentreference',
  name: 'USCoreDocumentReferenceProfile',
  status: 'active',
  kind: 'resource',
  abstract: false,
  type: 'DocumentReference',
  snapshot: {
    element: [
      { id: 'DocumentReference', path: 'DocumentReference' },
      { id: 'DocumentReference.status', path: 'DocumentReference.status', mustSupport: true },
      { id: 'DocumentReference.type', path: 'DocumentReference.type', mustSupport: true },
      { id: 'DocumentReference.subject', path: 'DocumentReference.subject', mustSupport: true },
      { id: 'DocumentReference.content', path: 'DocumentReference.content', mustSupport: true },
      { id: 'DocumentReference.content.attachment', path: 'DocumentReference.content.attachment', mustSupport: true },
      { id: 'DocumentReference.content.attachment.contentType', path: 'DocumentReference.content.attachment.contentType', mustSupport: true },
      { id: 'DocumentReference.content.attachment.data', path: 'DocumentReference.content.attachment.data', mustSupport: true },
      { id: 'DocumentReference.content.attachment.url', path: 'DocumentReference.content.attachment.url', mustSupport: true },
    ],
  },
};

const US_CORE_MEDREQ_SD: StructureDefinition = {
  resourceType: 'StructureDefinition',
  url: 'http://hl7.org/fhir/us/core/StructureDefinition/us-core-medicationrequest',
  name: 'USCoreMedicationRequestProfile',
  status: 'active',
  kind: 'resource',
  abstract: false,
  type: 'MedicationRequest',
  snapshot: {
    element: [
      { id: 'MedicationRequest', path: 'MedicationRequest' },
      { id: 'MedicationRequest.status', path: 'MedicationRequest.status', mustSupport: true },
      { id: 'MedicationRequest.intent', path: 'MedicationRequest.intent', mustSupport: true },
      {
        id: 'MedicationRequest.medication[x]',
        path: 'MedicationRequest.medication[x]',
        mustSupport: true,
        type: [{ code: 'CodeableConcept' }, { code: 'Reference' }],
      },
      { id: 'MedicationRequest.subject', path: 'MedicationRequest.subject', mustSupport: true },
    ],
  },
};

const US_CORE_VITALS_SD: StructureDefinition = {
  resourceType: 'StructureDefinition',
  url: 'http://hl7.org/fhir/us/core/StructureDefinition/us-core-vital-signs',
  name: 'USCoreVitalSignsProfile',
  status: 'active',
  kind: 'resource',
  abstract: false,
  type: 'Observation',
  snapshot: {
    element: [
      { id: 'Observation', path: 'Observation' },
      { id: 'Observation.status', path: 'Observation.status', mustSupport: true },
      {
        id: 'Observation.category',
        path: 'Observation.category',
        mustSupport: true,
        slicing: { discriminator: [{ type: 'value', path: 'coding.code' }, { type: 'value', path: 'coding.system' }], rules: 'open' },
      },
      { id: 'Observation.category:VSCat', path: 'Observation.category', sliceName: 'VSCat', mustSupport: true },
      { id: 'Observation.category:VSCat.coding', path: 'Observation.category.coding', mustSupport: true },
      {
        id: 'Observation.category:VSCat.coding.system',
        path: 'Observation.category.coding.system',
        mustSupport: true,
        fixedUri: 'http://terminology.hl7.org/CodeSystem/observation-category',
      },
      {
        id: 'Observation.category:VSCat.coding.code',
        path: 'Observation.category.coding.code',
        mustSupport: true,
        fixedCode: 'vital-signs',
      },
      { id: 'Observation.code', path: 'Observation.code', mustSupport: true },
      { id: 'Observation.subject', path: 'Observation.subject', mustSupport: true },
      {
        id: 'Observation.effective[x]',
        path: 'Observation.effective[x]',
        mustSupport: true,
        type: [{ code: 'dateTime' }, { code: 'Period' }],
      },
      {
        id: 'Observation.value[x]',
        path: 'Observation.value[x]',
        mustSupport: true,
        type: [{ code: 'Quantity' }, { code: 'CodeableConcept' }, { code: 'string' }],
      },
      { id: 'Observation.dataAbsentReason', path: 'Observation.dataAbsentReason', mustSupport: true },
      { id: 'Observation.component', path: 'Observation.component', mustSupport: true },
      { id: 'Observation.component.code', path: 'Observation.component.code', mustSupport: true },
      {
        id: 'Observation.component.value[x]',
        path: 'Observation.component.value[x]',
        mustSupport: true,
        type: [{ code: 'Quantity' }, { code: 'string' }],
      },
      { id: 'Observation.component.dataAbsentReason', path: 'Observation.component.dataAbsentReason', mustSupport: true },
    ],
  },
};

const detailsOf = (details: string | Record<string, unknown> | undefined): Record<string, unknown> | undefined =>
  (typeof details === 'object' && details !== null ? details : undefined);

describe('R3: Opt-in US Core MustSupport & USCDI Choice-Group Readiness Validation', () => {
  describe('1. Element extraction, boilerplate filtering, and parent-populated gating', () => {
    it('skips root, prohibited max=0, unsliced extension, and boilerplate unless constrained in differential', () => {
      const extractedIds = extractMustSupportElements(US_CORE_PATIENT_SD).map(el => el.id);
      expect(extractedIds).not.toContain('Patient');
      expect(extractedIds).not.toContain('Patient.id');
      expect(extractedIds).not.toContain('Patient.meta');
      expect(extractedIds).not.toContain('Patient.implicitRules');
      expect(extractedIds).not.toContain('Patient.language');
      expect(extractedIds).not.toContain('Patient.text');
      expect(extractedIds).not.toContain('Patient.extension');
      expect(extractedIds).not.toContain('Patient.photo');
      expect(extractedIds).toContain('Patient.extension:race');
      expect(extractedIds).toContain('Patient.extension:ethnicity');
      expect(extractedIds).toContain('Patient.identifier:mrn');

      const sdWithDiffText: StructureDefinition = {
        ...US_CORE_PATIENT_SD,
        differential: {
          element: [{ id: 'Patient.text', path: 'Patient.text', min: 1, mustSupport: true }],
        },
      };
      expect(extractMustSupportElements(sdWithDiffText).map(el => el.id)).toContain('Patient.text');
      expect(extractMustSupportElements(sdWithDiffText).map(el => el.id)).not.toContain('Patient.meta');
    });

    it('gates child MS elements on non-MS parents while still checking children of MS parents', () => {
      const patientWithoutTelecom = {
        resourceType: 'Patient',
        extension: [
          { url: RACE_EXT_URL, extension: [{ url: 'text', valueString: 'White' }] },
          { url: ETHNICITY_EXT_URL, extension: [{ url: 'text', valueString: 'Not Hispanic' }] },
        ],
        identifier: [{ system: 'http://hospital.example.org/mrn', value: 'MRN-1001' }],
        name: [{ family: 'Doe' }],
        gender: 'female',
        birthDate: '1985-04-12',
        // telecom absent (parent Patient.telecom is NOT MS -> telecom.system/value skipped)
        // address absent (parent Patient.address IS MS -> both address & address.city reported)
      };

      const eval1 = evaluateMustSupportReadiness({
        resource: patientWithoutTelecom,
        structureDef: US_CORE_PATIENT_SD,
      });

      expect(eval1.summary.missingPaths).toEqual(['Patient.address', 'Patient.address.city']);
      expect(eval1.issues.every(i => i.code === 'profile-must-support-missing' && i.severity === 'info')).toBe(true);
      expect(eval1.issues.map(i => detailsOf(i.details)?.elementId)).toEqual(['Patient.address', 'Patient.address.city']);

      // When telecom IS populated without system, Patient.telecom.system becomes required
      const eval2 = evaluateMustSupportReadiness({
        resource: {
          ...patientWithoutTelecom,
          telecom: [{ value: '555-0100' }],
          address: [{ city: 'Boston' }],
        },
        structureDef: US_CORE_PATIENT_SD,
      });
      expect(eval2.summary.missingPaths).toEqual(['Patient.telecom.system']);
      expect(eval2.summary.populatedCount + eval2.summary.missingCount).toBe(eval2.summary.totalElements);
    });
  });

  describe('2. USCDI / US Core Choice-Group OR-Satisfaction', () => {
    it('satisfies DocumentReference.content.attachment.data OR .url when either is populated and reports choiceGroup when both are missing', () => {
      const baseDoc = {
        resourceType: 'DocumentReference',
        status: 'current',
        type: { coding: [{ system: 'http://loinc.org', code: '34133-9' }] },
        subject: { reference: 'Patient/123' },
      };

      const withUrl = evaluateMustSupportReadiness({
        resource: { ...baseDoc, content: [{ attachment: { contentType: 'text/plain', url: 'https://example.org/doc/1' } }] },
        structureDef: US_CORE_DOCREF_SD,
      });
      expect(withUrl.issues).toEqual([]);
      expect(withUrl.summary).toMatchObject({
        profileUrl: US_CORE_DOCREF_SD.url,
        missingCount: 0,
        choiceGroupsSatisfied: 1,
        coveragePct: 100,
        missingPaths: [],
      });

      const withData = evaluateMustSupportReadiness({
        resource: { ...baseDoc, content: [{ attachment: { contentType: 'text/plain', data: 'SGVsbG8=' } }] },
        structureDef: US_CORE_DOCREF_SD,
      });
      expect(withData.issues).toEqual([]);
      expect(withData.summary.choiceGroupsSatisfied).toBe(1);
      expect(withData.summary.coveragePct).toBe(100);

      const withNeither = evaluateMustSupportReadiness({
        resource: { ...baseDoc, content: [{ attachment: { contentType: 'text/plain' } }] },
        structureDef: US_CORE_DOCREF_SD,
        severity: 'warning',
      });
      expect(withNeither.issues).toHaveLength(1);
      expect(withNeither.issues[0]).toMatchObject({
        code: 'profile-must-support-missing',
        severity: 'warning',
        aspect: 'profile',
        path: 'DocumentReference.content.attachment.data',
        details: expect.objectContaining({
          profileUrl: US_CORE_DOCREF_SD.url,
          elementId: 'DocumentReference.content.attachment.data',
          choiceGroup: [
            'DocumentReference.content.attachment.data',
            'DocumentReference.content.attachment.url',
          ],
        }),
      });
      expect(withNeither.summary.choiceGroupsSatisfied).toBe(0);
      expect(withNeither.summary.missingCount).toBe(1);
    });

    it('satisfies polymorphic [x] choices (MedicationRequest.medication[x]) and reports concrete choice variants when missing', () => {
      const medBase = {
        resourceType: 'MedicationRequest',
        status: 'active',
        intent: 'order',
        subject: { reference: 'Patient/123' },
      };

      const byConcept = evaluateMustSupportReadiness({
        resource: { ...medBase, medicationCodeableConcept: { text: 'Lisinopril 10mg' } },
        structureDef: US_CORE_MEDREQ_SD,
      });
      expect(byConcept.issues).toEqual([]);
      expect(byConcept.summary.choiceGroupsSatisfied).toBe(1);
      expect(byConcept.summary.coveragePct).toBe(100);

      const byReference = evaluateMustSupportReadiness({
        resource: { ...medBase, medicationReference: { reference: 'Medication/med-1' } },
        structureDef: US_CORE_MEDREQ_SD,
      });
      expect(byReference.issues).toEqual([]);
      expect(byReference.summary.choiceGroupsSatisfied).toBe(1);

      const missingChoice = evaluateMustSupportReadiness({
        resource: medBase,
        structureDef: US_CORE_MEDREQ_SD,
      });
      expect(missingChoice.issues).toHaveLength(1);
      expect(detailsOf(missingChoice.issues[0].details)).toMatchObject({
        profileUrl: US_CORE_MEDREQ_SD.url,
        elementId: 'MedicationRequest.medication[x]',
        choiceGroup: [
          'MedicationRequest.medicationCodeableConcept',
          'MedicationRequest.medicationReference',
        ],
      });
    });

    it('handles Condition onset[x]/abatement[x] pairs, sibling type-alternative slices, and custom choiceGroups', () => {
      const conditionSd: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://hl7.org/fhir/us/core/StructureDefinition/us-core-condition',
        name: 'USCoreCondition',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Condition',
        snapshot: {
          element: [
            { id: 'Condition', path: 'Condition' },
            { id: 'Condition.code', path: 'Condition.code', mustSupport: true },
            { id: 'Condition.subject', path: 'Condition.subject', mustSupport: true },
            { id: 'Condition.onset[x]', path: 'Condition.onset[x]', mustSupport: true, type: [{ code: 'dateTime' }, { code: 'Age' }] },
            { id: 'Condition.abatement[x]', path: 'Condition.abatement[x]', mustSupport: true, type: [{ code: 'dateTime' }, { code: 'string' }] },
          ],
        },
      };

      const onsetOnly = evaluateMustSupportReadiness({
        resource: {
          resourceType: 'Condition',
          code: { text: 'Hypertension' },
          subject: { reference: 'Patient/1' },
          onsetDateTime: '2020-01-01',
        },
        structureDef: conditionSd,
      });
      expect(onsetOnly.issues).toEqual([]);
      expect(onsetOnly.summary.choiceGroupsSatisfied).toBe(1);
      expect(onsetOnly.summary.coveragePct).toBe(100);

      // Sibling type-alternative slices auto-grouped as OR-choice
      const slicedChoiceSd: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/sliced-medreq',
        name: 'SlicedMedReq',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'MedicationRequest',
        snapshot: {
          element: [
            { id: 'MedicationRequest', path: 'MedicationRequest' },
            {
              id: 'MedicationRequest.medication[x]:medicationCodeableConcept',
              path: 'MedicationRequest.medication[x]',
              sliceName: 'medicationCodeableConcept',
              mustSupport: true,
              type: [{ code: 'CodeableConcept' }],
            },
            {
              id: 'MedicationRequest.medication[x]:medicationReference',
              path: 'MedicationRequest.medication[x]',
              sliceName: 'medicationReference',
              mustSupport: true,
              type: [{ code: 'Reference' }],
            },
          ],
        },
      };

      const slicedEval = evaluateMustSupportReadiness({
        resource: { resourceType: 'MedicationRequest', medicationReference: { reference: 'Medication/42' } },
        structureDef: slicedChoiceSd,
      });
      expect(slicedEval.issues).toEqual([]);
      expect(slicedEval.summary.choiceGroupsSatisfied).toBe(1);

      // Custom configurable choiceGroups (e.g., either race OR ethnicity extension)
      const customEval = evaluateMustSupportReadiness({
        resource: {
          resourceType: 'Patient',
          extension: [{ url: RACE_EXT_URL, extension: [{ url: 'text', valueString: 'Asian' }] }],
          identifier: [{ system: 'http://hospital.example.org/mrn', value: 'M1' }],
          name: [{ family: 'Lin' }],
          gender: 'male',
          birthDate: '1990-01-01',
          address: [{ city: 'Seattle' }],
        },
        structureDef: US_CORE_PATIENT_SD,
        choiceGroups: [['Patient.extension:race', 'Patient.extension:ethnicity']],
      });
      expect(customEval.issues).toEqual([]);
      expect(customEval.summary.choiceGroupsSatisfied).toBe(1);
      expect(customEval.summary.coveragePct).toBe(100);
    });
  });

  describe('3. Sliced MustSupport detection (extensions, value/pattern discriminators, slice-scoped children)', () => {
    it('detects Observation.category:VSCat via fixed coding.system + coding.code and gates unchosen Observation.component children', () => {
      const heartRate = {
        resourceType: 'Observation',
        status: 'final',
        category: [{
          coding: [{ system: 'http://terminology.hl7.org/CodeSystem/observation-category', code: 'vital-signs' }],
        }],
        code: { coding: [{ system: 'http://loinc.org', code: '8867-4' }] },
        subject: { reference: 'Patient/1' },
        effectiveDateTime: '2026-01-10T10:00:00Z',
        valueQuantity: { value: 72, unit: 'beats/min' },
      };

      const hrEval = evaluateMustSupportReadiness({ resource: heartRate, structureDef: US_CORE_VITALS_SD });
      expect(hrEval.issues).toEqual([]);
      expect(hrEval.summary.coveragePct).toBe(100);
      expect(hrEval.summary.choiceGroupsSatisfied).toBe(2); // effective[x] + [value[x]|dataAbsentReason|component]

      // Blood pressure using component instead of top-level value[x]
      const bloodPressure = {
        resourceType: 'Observation',
        status: 'final',
        category: [{
          coding: [{ system: 'http://terminology.hl7.org/CodeSystem/observation-category', code: 'vital-signs' }],
        }],
        code: { coding: [{ system: 'http://loinc.org', code: '85354-9' }] },
        subject: { reference: 'Patient/1' },
        effectivePeriod: { start: '2026-01-10' },
        component: [
          { code: { coding: [{ system: 'http://loinc.org', code: '8480-6' }] }, valueQuantity: { value: 120, unit: 'mmHg' } },
        ],
      };
      const bpEval = evaluateMustSupportReadiness({ resource: bloodPressure, structureDef: US_CORE_VITALS_SD });
      expect(bpEval.issues).toEqual([]);
      expect(bpEval.summary.coveragePct).toBe(100);
      expect(bpEval.summary.choiceGroupsSatisfied).toBe(3);

      // Wrong category coding -> VSCat slice missing (even though Observation.category itself is populated)
      const wrongCategory = evaluateMustSupportReadiness({
        resource: {
          ...heartRate,
          category: [{
            coding: [
              { system: 'http://terminology.hl7.org/CodeSystem/observation-category', code: 'laboratory' },
              { system: 'http://other.example/cat', code: 'vital-signs' },
            ],
          }],
        },
        structureDef: US_CORE_VITALS_SD,
      });
      expect(wrongCategory.summary.missingPaths).toContain('Observation.category:VSCat');
    });

    it('detects extension slices by URL, identifier slices by fixed system/pattern, and scopes slice children to matching items', () => {
      const mismatchedPatient = {
        resourceType: 'Patient',
        extension: [
          { url: 'http://hl7.org/fhir/us/core/StructureDefinition/us-core-birthsex', valueCode: 'F' },
          { url: `${RACE_EXT_URL}|6.1.0`, extension: [{ url: 'text', valueString: 'Other' }] },
        ],
        identifier: [
          // Non-MRN identifier has value; MRN identifier is missing value!
          { system: 'http://other.example.org/ssn', value: '999-99-9999' },
          { system: 'http://hospital.example.org/mrn' },
        ],
        name: [{ family: 'Smith' }],
        gender: 'female',
        birthDate: '1970-02-02',
        address: [{ city: 'Austin' }],
      };

      const issues = validateMustSupportReadiness({
        resource: mismatchedPatient,
        structureDef: US_CORE_PATIENT_SD,
        severity: 'error',
      });
      const summary = summarizeMustSupportReadiness({
        resource: mismatchedPatient,
        structureDef: US_CORE_PATIENT_SD,
      });

      expect(summary.missingPaths).toEqual(['Patient.extension:ethnicity', 'Patient.identifier:mrn.value']);
      expect(issues.every(i => i.severity === 'error')).toBe(true);
      expect(issues.map(i => detailsOf(i.details)?.elementId)).toEqual([
        'Patient.extension:ethnicity',
        'Patient.identifier:mrn.value',
      ]);
    });
  });

  describe('4. Opt-in ProfileExecutor & validator-runtime-settings wiring (ALS isolation, precedence, reset, 0 drift)', () => {
    it('produces zero MustSupport issues by default, respects ALS isolation and precedence, and clears stale loader state on reset', async () => {
      const loader = {
        loadReferencedProfile: vi.fn().mockResolvedValue(null),
        isAutoDownloadEnabled: vi.fn(() => false),
        setAutoDownload: vi.fn(),
        setProfileSourcesConfig: vi.fn(),
        setAllowedPackages: vi.fn(),
        setPackageVersionPins: vi.fn(),
      } as unknown as StructureDefinitionLoader;

      const executor = createProfileExecutor(loader);
      const sparseDocContext: ProfileValidationContext = {
        resource: {
          resourceType: 'DocumentReference',
          status: 'current',
          content: [{ attachment: { contentType: 'text/plain' } }],
        },
        resourceType: 'DocumentReference',
        profileUrl: US_CORE_DOCREF_SD.url,
        fhirVersion: 'R4',
        structureDef: US_CORE_DOCREF_SD,
        strictMode: false,
        getValueAtPath: () => undefined,
      };

      // (a) Default disabled -> 0 MustSupport issues, 0 behavioral drift
      expect(await executor.validate(sparseDocContext)).toEqual([]);

      // (b) Explicit context opt-in with severity override
      const explicitIssues = await executor.validate({
        ...sparseDocContext,
        mustSupport: true,
        mustSupportSeverity: 'warning',
      });
      expect(explicitIssues.length).toBeGreaterThan(0);
      expect(explicitIssues.every(i => i.code === 'profile-must-support-missing' && i.severity === 'warning')).toBe(true);

      // (c) Concurrent AsyncLocalStorage isolation + onMustSupportSummary callback
      const capturedSummaries: MustSupportReadinessSummary[] = [];
      const [errIssues, disabledIssues, infoIssues] = await Promise.all([
        withMustSupportRuntimeSettings(
          { mustSupport: true, mustSupportSeverity: 'error', onMustSupportSummary: s => capturedSummaries.push(s) },
          async () => {
            await Promise.resolve();
            expect(getActiveMustSupportRuntimeSettings()?.mustSupportSeverity).toBe('error');
            return executor.validate(sparseDocContext);
          },
        ),
        withMustSupportRuntimeSettings({ mustSupport: false }, async () => {
          await Promise.resolve();
          return executor.validate(sparseDocContext);
        }),
        withMustSupportRuntimeSettings({ mustSupport: true }, async () => {
          await Promise.resolve();
          return executor.validate(sparseDocContext);
        }),
      ]);
      expect(errIssues.every(i => i.severity === 'error')).toBe(true);
      expect(disabledIssues).toEqual([]);
      expect(infoIssues.every(i => i.severity === 'info')).toBe(true);
      expect(capturedSummaries).toHaveLength(1);
      expect(capturedSummaries[0].profileUrl).toBe(US_CORE_DOCREF_SD.url);
      expect(getActiveMustSupportRuntimeSettings()).toBeUndefined();

      // Nested { mustSupport: false } overrides outer { mustSupport: true }
      const nestedDisabled = await withMustSupportRuntimeSettings({ mustSupport: true, mustSupportSeverity: 'error' }, () =>
        withMustSupportRuntimeSettings({ mustSupport: false }, () => executor.validate(sparseDocContext)),
      );
      expect(nestedDisabled).toEqual([]);

      // (d) Loader-bound settings via applyProfileLoadingSettings + precedence + unconditional reset
      applyProfileLoadingSettings(loader, {
        mustSupport: true,
        mustSupportSeverity: 'warning',
      } as ValidationSettingsWithObligations);
      expect(getLoaderMustSupportRuntimeSettings(loader)).toEqual({
        mustSupport: true,
        mustSupportSeverity: 'warning',
      });

      const loaderIssues = await executor.validate(sparseDocContext);
      expect(loaderIssues.length).toBeGreaterThan(0);
      expect(loaderIssues.every(i => i.severity === 'warning')).toBe(true);

      // Precedence: explicit > ALS > loader
      expect(resolveEffectiveMustSupportSettings({ mustSupport: false }, loader)).toEqual({
        mustSupport: false,
        mustSupportSeverity: 'warning',
      });
      expect(withMustSupportRuntimeSettings({ mustSupport: true, mustSupportSeverity: 'error' }, () =>
        resolveEffectiveMustSupportSettings(undefined, loader),
      )).toEqual({ mustSupport: true, mustSupportSeverity: 'error' });

      // Resetting with plain settings unconditionally clears stale loader MS state
      applyProfileLoadingSettings(loader, {} as ValidationSettingsWithObligations);
      expect(getLoaderMustSupportRuntimeSettings(loader)).toBeUndefined();
      expect(await executor.validate(sparseDocContext)).toEqual([]);

      // Explicit set + clear helpers + invalid severity sanitization
      setLoaderMustSupportRuntimeSettings(loader, { mustSupport: true });
      expect(getLoaderMustSupportRuntimeSettings(loader)).toEqual({ mustSupport: true });
      setLoaderMustSupportRuntimeSettings(loader, { mustSupport: false });
      expect(getLoaderMustSupportRuntimeSettings(loader)).toBeUndefined();
      expect(resolveMustSupportRuntimeSettings({ mustSupportSeverity: 'invalid' as never })).toEqual({});
    });
  });

  describe('5. End-to-end RecordsValidator with bundled US Core 4.0.0 profiles', () => {
    it('causes zero behavioral drift when disabled and produces readiness issues + summary when opted in', async () => {
      if (!BUNDLED_PROFILES_DIR) return;
      const usCoreDir = path.join(BUNDLED_PROFILES_DIR, 'hl7.fhir.us.core#4.0.0', 'package');
      const docRefPath = path.join(usCoreDir, 'StructureDefinition-us-core-documentreference.json');
      const vitalsPath = path.join(usCoreDir, 'StructureDefinition-us-core-vital-signs.json');
      if (!existsSync(docRefPath) || !existsSync(vitalsPath)) return;

      const docRefSd = JSON.parse(readFileSync(docRefPath, 'utf8')) as StructureDefinition;
      const vitalsSd = JSON.parse(readFileSync(vitalsPath, 'utf8')) as StructureDefinition;

      const validator = new RecordsValidator({
        packageCachePath: BUNDLED_PROFILES_DIR,
        bundledProfilesPath: BUNDLED_PROFILES_DIR,
        autoDownload: false,
        preloadPackageInventory: false,
        prewarmProfileSource: false,
        terminologyResolution: { strategy: 'local-only' },
        terminologyPackageDirectories: [BUNDLED_PROFILES_DIR],
      });

      const docRefWithUrl = {
        resourceType: 'DocumentReference',
        id: 'doc-1',
        status: 'current',
        type: { coding: [{ system: 'http://loinc.org', code: '34133-9' }] },
        category: [{ coding: [{ system: 'http://hl7.org/fhir/us/core/CodeSystem/us-core-documentreference-category', code: 'clinical-note' }] }],
        subject: { reference: 'Patient/p-1' },
        content: [{ attachment: { contentType: 'text/plain', url: 'https://example.org/notes/1' } }],
      };

      // Default disabled: 0 profile-must-support-missing issues
      const defaultIssues = await validator.validate(docRefWithUrl, docRefSd.url, 'R4');
      expect(defaultIssues.filter(i => i.code === 'profile-must-support-missing')).toEqual([]);

      // Opt-in via ALS: attachment.url satisfies [data | url] OR choice group; date/author/identifier/format/context flagged
      const summaries: MustSupportReadinessSummary[] = [];
      const optInIssues = await withMustSupportRuntimeSettings(
        { mustSupport: true, mustSupportSeverity: 'warning', onMustSupportSummary: s => summaries.push(s) },
        () => validator.validate(docRefWithUrl, docRefSd.url, 'R4'),
      );
      const msIssues = optInIssues.filter(i => i.code === 'profile-must-support-missing');
      expect(msIssues.length).toBeGreaterThan(0);
      expect(msIssues.every(i => i.severity === 'warning')).toBe(true);
      expect(msIssues.some(i => i.path === 'DocumentReference.content.attachment.data')).toBe(false);
      expect(summaries).toHaveLength(1);
      expect(summaries[0].choiceGroupsSatisfied).toBe(1);
      expect(summaries[0].profileUrl).toBe(docRefSd.url);

      // Direct check on real US Core Vital Signs snapshot: VSCat + effective[x] + value[x] -> 100% coverage!
      const vitalObs = {
        resourceType: 'Observation',
        status: 'final',
        category: [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/observation-category', code: 'vital-signs' }] }],
        code: { coding: [{ system: 'http://loinc.org', code: '8867-4' }] },
        subject: { reference: 'Patient/p-1' },
        effectiveDateTime: '2026-01-10T10:00:00Z',
        valueQuantity: { value: 70, unit: 'beats/min', system: 'http://unitsofmeasure.org', code: '/min' },
      };
      const vitalEval = evaluateMustSupportReadiness({ resource: vitalObs, structureDef: vitalsSd });
      expect(vitalEval.issues).toEqual([]);
      expect(vitalEval.summary.coveragePct).toBe(100);
      expect(vitalEval.summary.choiceGroupsSatisfied).toBe(2);
    }, 60_000);
  });
});
