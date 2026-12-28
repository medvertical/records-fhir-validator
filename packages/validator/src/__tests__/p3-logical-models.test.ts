import { createDefaultEngineValidationSettings } from '@records-fhir/validation-types';
import { describe, expect, it, vi } from 'vitest';
import { SupportingResourceRegistry } from '../core/implementation-guide-conformance.js';
import { MultiAspectValidationSession } from '../core/multi-aspect-validation-session.js';
import type { MultiAspectDeps } from '../core/multi-aspect-bundle-entry-validation.js';
import type { StructureDefinition } from '../core/structure-definition-types.js';
import { parseFhirXml } from '../input/fhir-xml-node-converter.js';
import {
  isLogicalModelStructureDefinition,
  LogicalModelValidator,
  MAX_LOGICAL_MODEL_DEPTH,
  resolveLogicalModelRootIdentity,
  validateLogicalModel,
  validateLogicalModelIssues,
} from '../validators/logical-model-validator.js';
import { ValueSetValidator } from '../validators/valueset-validator.js';

const HDR_URL = 'http://hl7.eu/fhir/hdr/StructureDefinition/HospitalDischargeReport';
const EHDS_PATIENT_URL = 'http://hl7.eu/fhir/hdr/StructureDefinition/EHDSPatient';
const DISCHARGE_STATUS_VS = 'http://hl7.eu/fhir/hdr/ValueSet/discharge-status';

function makeEhdsPatientSd(): StructureDefinition {
  return {
    resourceType: 'StructureDefinition',
    id: 'EHDSPatient',
    url: EHDS_PATIENT_URL,
    version: '0.1.0',
    name: 'EHDSPatient',
    status: 'active',
    kind: 'logical',
    abstract: false,
    type: EHDS_PATIENT_URL,
    baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Base',
    extension: [
      {
        url: 'http://hl7.org/fhir/StructureDefinition/structuredefinition-type-characteristics',
        valueCode: 'can-be-target',
      },
    ],
    snapshot: {
      element: [
        { id: 'EHDSPatient', path: 'EHDSPatient', min: 0, max: '*' },
        { id: 'EHDSPatient.personalIdentifier', path: 'EHDSPatient.personalIdentifier', min: 1, max: '*', type: [{ code: 'Identifier' }] },
        { id: 'EHDSPatient.familyName', path: 'EHDSPatient.familyName', min: 1, max: '1', type: [{ code: 'string' }] },
        { id: 'EHDSPatient.givenName', path: 'EHDSPatient.givenName', min: 0, max: '*', type: [{ code: 'string' }] },
        { id: 'EHDSPatient.birthDate', path: 'EHDSPatient.birthDate', min: 0, max: '1', type: [{ code: 'date' }] },
        {
          id: 'EHDSPatient.administrativeGender',
          path: 'EHDSPatient.administrativeGender',
          min: 0,
          max: '1',
          type: [{ code: 'code' }],
          binding: {
            strength: 'preferred',
            valueSet: DISCHARGE_STATUS_VS,
          },
        },
      ],
    },
  };
}

function makeHdrSd(): StructureDefinition {
  return {
    resourceType: 'StructureDefinition',
    id: 'HospitalDischargeReport',
    url: HDR_URL,
    version: '0.1.0',
    name: 'HospitalDischargeReport',
    status: 'active',
    kind: 'logical',
    abstract: false,
    type: HDR_URL,
    baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Base',
    extension: [
      {
        url: 'http://hl7.org/fhir/StructureDefinition/structuredefinition-type-characteristics',
        valueCode: 'can-be-target',
      },
    ],
    snapshot: {
      element: [
        {
          id: 'HospitalDischargeReport',
          path: 'HospitalDischargeReport',
          min: 0,
          max: '*',
          constraint: [
            {
              key: 'hdr-1',
              severity: 'error',
              human: 'Discharge date must be present when status is final',
              expression: "header.status != 'final' or header.dischargeDate.exists()",
            },
          ],
        },
        {
          id: 'HospitalDischargeReport.header',
          path: 'HospitalDischargeReport.header',
          min: 1,
          max: '1',
          type: [{ code: 'BackboneElement' }],
        },
        {
          id: 'HospitalDischargeReport.header.subject',
          path: 'HospitalDischargeReport.header.subject',
          min: 1,
          max: '1',
          type: [{ code: EHDS_PATIENT_URL }],
        },
        {
          id: 'HospitalDischargeReport.header.status',
          path: 'HospitalDischargeReport.header.status',
          min: 1,
          max: '1',
          type: [{ code: 'code' }],
          binding: {
            strength: 'required',
            valueSet: DISCHARGE_STATUS_VS,
          },
        },
        {
          id: 'HospitalDischargeReport.header.language',
          path: 'HospitalDischargeReport.header.language',
          min: 0,
          max: '1',
          type: [{ code: 'code' }],
          fixedCode: 'en',
        },
        {
          id: 'HospitalDischargeReport.header.documentType',
          path: 'HospitalDischargeReport.header.documentType',
          min: 0,
          max: '1',
          type: [{ code: 'CodeableConcept' }],
          patternCodeableConcept: {
            coding: [{ system: 'http://loinc.org', code: '18842-5' }],
          },
        },
        {
          id: 'HospitalDischargeReport.header.dischargeDate',
          path: 'HospitalDischargeReport.header.dischargeDate',
          min: 0,
          max: '1',
          type: [{ code: 'dateTime' }],
        },
        {
          id: 'HospitalDischargeReport.header.onset[x]',
          path: 'HospitalDischargeReport.header.onset[x]',
          min: 0,
          max: '1',
          type: [{ code: 'dateTime' }, { code: 'string' }],
        },
        {
          id: 'HospitalDischargeReport.header.confidentiality',
          path: 'HospitalDischargeReport.header.confidentiality',
          min: 0,
          max: '1',
          type: [{ code: 'code' }],
          extension: [
            {
              url: 'http://hl7.org/fhir/tools/StructureDefinition/xml-name',
              valueCode: 'confidentialityCode',
            },
          ],
        },
        {
          id: 'HospitalDischargeReport.header.deprecatedNote',
          path: 'HospitalDischargeReport.header.deprecatedNote',
          min: 0,
          max: '0',
          type: [{ code: 'string' }],
        },
        {
          id: 'HospitalDischargeReport.section',
          path: 'HospitalDischargeReport.section',
          min: 0,
          max: '*',
          type: [{ code: 'BackboneElement' }],
          slicing: {
            discriminator: [{ type: 'pattern', path: 'code' }],
            rules: 'open',
          },
        },
        {
          id: 'HospitalDischargeReport.section.title',
          path: 'HospitalDischargeReport.section.title',
          min: 1,
          max: '1',
          type: [{ code: 'string' }],
        },
        {
          id: 'HospitalDischargeReport.section.code',
          path: 'HospitalDischargeReport.section.code',
          min: 1,
          max: '1',
          type: [{ code: 'CodeableConcept' }],
        },
        {
          id: 'HospitalDischargeReport.section.section',
          path: 'HospitalDischargeReport.section.section',
          min: 0,
          max: '*',
          contentReference: '#HospitalDischargeReport.section',
        },
        {
          id: 'HospitalDischargeReport.section:allergies',
          path: 'HospitalDischargeReport.section',
          sliceName: 'allergies',
          min: 1,
          max: '1',
        },
        {
          id: 'HospitalDischargeReport.section:allergies.code',
          path: 'HospitalDischargeReport.section.code',
          min: 1,
          max: '1',
          patternCodeableConcept: {
            coding: [{ system: 'http://loinc.org', code: '48765-2' }],
          },
        },
      ],
    },
  };
}

function makeDischargeStatusValueSet(): Record<string, unknown> {
  return {
    resourceType: 'ValueSet',
    id: 'discharge-status',
    url: DISCHARGE_STATUS_VS,
    version: '1.0.0',
    status: 'active',
    compose: {
      include: [
        {
          system: 'http://hl7.eu/fhir/hdr/CodeSystem/discharge-status',
          concept: [
            { code: 'preliminary', display: 'Preliminary' },
            { code: 'final', display: 'Final' },
            { code: 'amended', display: 'Amended' },
          ],
        },
      ],
    },
  };
}

function makeValidHdrInstance(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    header: {
      subject: {
        personalIdentifier: [{ system: 'urn:oid:1.2.3.4', value: 'EU-991234' }],
        familyName: 'Schmidt',
        givenName: ['Anna'],
        birthDate: '1984-06-15',
      },
      status: 'final',
      language: 'en',
      documentType: {
        coding: [{ system: 'http://loinc.org', code: '18842-5', display: 'Discharge summary' }],
        text: 'Hospital Discharge Report',
      },
      dischargeDate: '2026-03-10T14:30:00Z',
      onsetDateTime: '2026-03-01T08:00:00Z',
    },
    section: [
      {
        title: 'Allergies and Intolerances',
        code: {
          coding: [{ system: 'http://loinc.org', code: '48765-2', display: 'Allergies' }],
        },
      },
    ],
    ...overrides,
  };
}

function createMockSdLoader(map: Record<string, StructureDefinition>) {
  return {
    loadReferencedProfile: vi.fn(async (url: string) => map[url.split('|')[0]] ?? null),
    getPackageSources: () => [],
  };
}

describe('P3 Logical Models Validation Engine', () => {
  it('validates a realistic EHDS Xt-EHR HospitalDischargeReport with nested EHDSPatient reference', async () => {
    const hdrSd = makeHdrSd();
    const patientSd = makeEhdsPatientSd();
    const sdLoader = createMockSdLoader({ [HDR_URL]: hdrSd, [EHDS_PATIENT_URL]: patientSd });
    const supportingResources = new SupportingResourceRegistry();
    supportingResources.register(makeDischargeStatusValueSet());

    expect(isLogicalModelStructureDefinition(hdrSd)).toBe(true);
    expect(resolveLogicalModelRootIdentity(hdrSd).canBeTarget).toBe(true);

    // 1. Plain JSON without resourceType
    const plainResult = await validateLogicalModel(makeValidHdrInstance(), hdrSd, {
      sdLoader,
      supportingResources,
    });
    expect(plainResult.isValid).toBe(true);
    expect(plainResult.issues).toEqual([]);
    expect(plainResult.rootType).toBe('HospitalDischargeReport');

    // 2. JSON with simple resourceType
    const simpleTypeResult = await validateLogicalModel(
      makeValidHdrInstance({ resourceType: 'HospitalDischargeReport' }),
      hdrSd,
      { sdLoader, supportingResources },
    );
    expect(simpleTypeResult.isValid).toBe(true);
    expect(simpleTypeResult.issues).toEqual([]);

    // 3. JSON with canonical URL resourceType + can-be-target id/meta
    const canonicalTypeResult = await validateLogicalModel(
      makeValidHdrInstance({
        resourceType: HDR_URL,
        id: 'hdr-001',
        meta: { profile: [HDR_URL] },
      }),
      hdrSd,
      { sdLoader, supportingResources },
    );
    expect(canonicalTypeResult.isValid).toBe(true);
    expect(canonicalTypeResult.issues).toEqual([]);
    expect(sdLoader.loadReferencedProfile).toHaveBeenCalledWith(EHDS_PATIENT_URL, hdrSd, 'R4');
  });

  it('rejects mismatched root resourceType without emitting unknown-resource-type', async () => {
    const hdrSd = makeHdrSd();
    const sdLoader = createMockSdLoader({ [EHDS_PATIENT_URL]: makeEhdsPatientSd() });
    const result = await validateLogicalModel(
      makeValidHdrInstance({ resourceType: 'Patient' }),
      hdrSd,
      { sdLoader },
    );
    expect(result.isValid).toBe(false);
    expect(result.issues.some(i => i.code === 'logical-model-root-type-mismatch')).toBe(true);
    expect(result.issues.some(i => i.code === 'unknown-resource-type')).toBe(false);
  });

  it('supports differential-only logical models derived from Base and from another logical model', async () => {
    const baseLogicalSd: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'http://example.org/StructureDefinition/BaseDocumentLM',
      name: 'BaseDocumentLM',
      status: 'active',
      kind: 'logical',
      abstract: true,
      type: 'BaseDocumentLM',
      baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Base',
      differential: {
        element: [
          { id: 'BaseDocumentLM', path: 'BaseDocumentLM' },
          { id: 'BaseDocumentLM.title', path: 'BaseDocumentLM.title', min: 1, max: '1', type: [{ code: 'string' }] },
          { id: 'BaseDocumentLM.author', path: 'BaseDocumentLM.author', min: 0, max: '1', type: [{ code: 'string' }] },
        ],
      },
    };
    const derivedLogicalSd: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'http://example.org/StructureDefinition/ReferralDocumentLM',
      name: 'ReferralDocumentLM',
      status: 'active',
      kind: 'logical',
      abstract: false,
      type: 'ReferralDocumentLM',
      baseDefinition: 'http://example.org/StructureDefinition/BaseDocumentLM',
      differential: {
        element: [
          { id: 'ReferralDocumentLM', path: 'ReferralDocumentLM' },
          { id: 'ReferralDocumentLM.author', path: 'ReferralDocumentLM.author', min: 1, max: '1' },
          { id: 'ReferralDocumentLM.priority', path: 'ReferralDocumentLM.priority', min: 1, max: '1', type: [{ code: 'code' }] },
        ],
      },
    };
    const sdLoader = createMockSdLoader({
      'http://example.org/StructureDefinition/BaseDocumentLM': baseLogicalSd,
      'http://example.org/StructureDefinition/ReferralDocumentLM': derivedLogicalSd,
    });

    const valid = await validateLogicalModel(
      { title: 'Cardiology Referral', author: 'Dr. Weber', priority: 'urgent' },
      derivedLogicalSd,
      { sdLoader },
    );
    expect(valid.isValid).toBe(true);

    // Missing inherited required title and tightened required author
    const invalid = await validateLogicalModel(
      { priority: 'urgent' },
      derivedLogicalSd,
      { sdLoader },
    );
    expect(invalid.isValid).toBe(false);
    const missingPaths = invalid.issues
      .filter(i => i.code === 'logical-model-cardinality-min')
      .map(i => i.path);
    expect(missingPaths).toContain('ReferralDocumentLM.title');
    expect(missingPaths).toContain('ReferralDocumentLM.author');
  });

  it('enforces unknown elements, xml-name aliases, primitive sidecars, cardinality, and array/scalar shape', async () => {
    const hdrSd = makeHdrSd();
    const sdLoader = createMockSdLoader({ [EHDS_PATIENT_URL]: makeEhdsPatientSd() });

    // xml-name alias + valid primitive sidecar passes
    const withAliasAndShadow = makeValidHdrInstance();
    (withAliasAndShadow.header as Record<string, unknown>).confidentialityCode = 'N';
    (withAliasAndShadow.header as Record<string, unknown>)._language = {
      id: 'lang-1',
      extension: [{ url: 'http://example.org/ext', valueString: 'note' }],
    };
    const aliasResult = await validateLogicalModel(withAliasAndShadow, hdrSd, { sdLoader });
    expect(aliasResult.isValid).toBe(true);

    // Unknown element, prohibited max=0 element, array on max=1, scalar on max=*, missing required nested element
    const broken = makeValidHdrInstance({ bogusRoot: 123 });
    const header = broken.header as Record<string, unknown>;
    header.deprecatedNote = 'should be forbidden';
    header.language = ['en']; // array where max=1
    const subject = header.subject as Record<string, unknown>;
    subject.personalIdentifier = { system: 'urn:oid:1.2.3', value: '1' }; // scalar where max=*
    delete subject.familyName; // min=1 missing
    subject.unexpectedField = 'nope';
    header._language = { badShadowProp: true };

    const issues = await validateLogicalModelIssues(broken, hdrSd, { sdLoader });
    expect(issues.some(i => i.code === 'logical-model-unknown-element' && i.path === 'HospitalDischargeReport.bogusRoot')).toBe(true);
    expect(issues.some(i => i.code === 'logical-model-unknown-element' && i.path === 'HospitalDischargeReport.header.subject.unexpectedField')).toBe(true);
    expect(issues.some(i => i.code === 'logical-model-unknown-element' && i.path === 'HospitalDischargeReport.header._language.badShadowProp')).toBe(true);
    expect(issues.some(i => i.code === 'logical-model-cardinality-max' && i.path === 'HospitalDischargeReport.header.deprecatedNote')).toBe(true);
    expect(issues.some(i => i.code === 'logical-model-array-not-allowed' && i.path === 'HospitalDischargeReport.header.language')).toBe(true);
    expect(issues.some(i => i.code === 'logical-model-array-expected' && i.path === 'HospitalDischargeReport.header.subject.personalIdentifier')).toBe(true);
    expect(issues.some(i => i.code === 'logical-model-cardinality-min' && i.path === 'HospitalDischargeReport.header.subject.familyName')).toBe(true);
  });

  it('enforces choice [x] types, multiple variant rejection, and required choice presence', async () => {
    const choiceSd: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'http://example.org/StructureDefinition/ChoiceLM',
      name: 'ChoiceLM',
      status: 'active',
      kind: 'logical',
      abstract: false,
      type: 'ChoiceLM',
      snapshot: {
        element: [
          { id: 'ChoiceLM', path: 'ChoiceLM' },
          {
            id: 'ChoiceLM.value[x]',
            path: 'ChoiceLM.value[x]',
            min: 1,
            max: '1',
            type: [{ code: 'string' }, { code: 'dateTime' }],
          },
        ],
      },
    };

    expect((await validateLogicalModel({ valueString: 'hello' }, choiceSd)).isValid).toBe(true);
    expect((await validateLogicalModel({ valueDateTime: '2026-01-01T10:00:00Z' }, choiceSd)).isValid).toBe(true);

    // Missing required choice
    const missing = await validateLogicalModel({}, choiceSd);
    expect(missing.issues.some(i => i.code === 'logical-model-cardinality-min')).toBe(true);

    // Disallowed type
    const badType = await validateLogicalModel({ valueInteger: 42 }, choiceSd);
    expect(badType.issues.some(i => i.code === 'logical-model-choice-invalid-type')).toBe(true);

    // Multiple variants at once
    const multi = await validateLogicalModel(
      { valueString: 'a', valueDateTime: '2026-01-01T10:00:00Z' },
      choiceSd,
    );
    expect(multi.issues.some(i => i.code === 'logical-model-choice-multiple')).toBe(true);
  });

  it('validates all 19 FHIR primitive datatypes (positive and negative)', async () => {
    const primitives = [
      'string', 'code', 'boolean', 'integer', 'decimal', 'date', 'dateTime',
      'instant', 'uri', 'url', 'canonical', 'oid', 'uuid', 'id', 'markdown',
      'base64Binary', 'positiveInt', 'unsignedInt', 'time',
    ] as const;

    const primitiveSd: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'http://example.org/StructureDefinition/AllPrimitivesLM',
      name: 'AllPrimitivesLM',
      status: 'active',
      kind: 'logical',
      abstract: false,
      type: 'AllPrimitivesLM',
      snapshot: {
        element: [
          { id: 'AllPrimitivesLM', path: 'AllPrimitivesLM' },
          ...primitives.map(p => ({
            id: `AllPrimitivesLM.p_${p}`,
            path: `AllPrimitivesLM.p_${p}`,
            min: 0,
            max: '1',
            type: [{ code: p }],
          })),
        ],
      },
    };

    const validInstance: Record<string, unknown> = {
      p_string: 'Hello world',
      p_code: 'active',
      p_boolean: true,
      p_integer: -42,
      p_decimal: 3.14159,
      p_date: '2026-04-12',
      p_dateTime: '2026-04-12T09:15:00Z',
      p_instant: '2026-04-12T09:15:00.123Z',
      p_uri: 'http://loinc.org',
      p_url: 'https://medvertical.com/fhir',
      p_canonical: 'http://hl7.org/fhir/StructureDefinition/Patient|4.0.1',
      p_oid: 'urn:oid:2.16.840.1.113883.4.642',
      p_uuid: 'urn:uuid:550e8400-e29b-41d4-a716-446655440000',
      p_id: 'abc-123.def',
      p_markdown: '## Heading\n\nSome **bold** text.',
      p_base64Binary: 'SGVsbG8=',
      p_positiveInt: 1,
      p_unsignedInt: 0,
      p_time: '14:30:00',
    };
    const ok = await validateLogicalModel(validInstance, primitiveSd);
    expect(ok.isValid).toBe(true);
    expect(ok.issues).toEqual([]);

    const badInstance: Record<string, unknown> = {
      p_string: '   ',
      p_code: 'bad  double-space',
      p_boolean: 'true',
      p_integer: 3.5,
      p_decimal: 'not-a-number',
      p_date: '2026-99-99',
      p_dateTime: '2026-04-12T09:15:00', // missing timezone
      p_instant: '2026-04-12', // instant requires full time+tz
      p_uri: 'http://bad uri with spaces',
      p_url: 'http://bad url',
      p_canonical: 'http://example.org/profile|',
      p_oid: '1.2.3.4', // missing urn:oid:
      p_uuid: 'urn:uuid:NOT-A-VALID-UUID',
      p_id: 'invalid id with spaces!',
      p_base64Binary: '%%%not-base64%%%',
      p_positiveInt: 0,
      p_unsignedInt: -1,
      p_time: '25:99:00',
    };
    const bad = await validateLogicalModel(badInstance, primitiveSd);
    expect(bad.isValid).toBe(false);
    for (const key of Object.keys(badInstance)) {
      expect(bad.issues.some(i => i.path === `AllPrimitivesLM.${key}` && i.severity === 'error')).toBe(true);
    }
  });

  it('enforces fixed[x], pattern[x], required/extensible/preferred bindings, and FHIRPath invariants', async () => {
    const hdrSd = makeHdrSd();
    const sdLoader = createMockSdLoader({ [EHDS_PATIENT_URL]: makeEhdsPatientSd() });
    const supportingResources = new SupportingResourceRegistry();
    supportingResources.register(makeDischargeStatusValueSet());

    // 1. fixedCode mismatch, patternCodeableConcept mismatch, required binding failure, invariant hdr-1 failure
    const broken = makeValidHdrInstance();
    const header = broken.header as Record<string, unknown>;
    header.language = 'de'; // fixedCode is 'en'
    header.documentType = { coding: [{ system: 'http://loinc.org', code: '99999-9' }] }; // pattern expects 18842-5
    header.status = 'invalid-status'; // not in required VS
    delete header.dischargeDate; // status != 'final' passes here; test hdr-1 separately below!

    const res1 = await validateLogicalModel(broken, hdrSd, { sdLoader, supportingResources });
    expect(res1.isValid).toBe(false);
    expect(res1.issues.some(i => i.code === 'profile-fixed-value-mismatch' && i.path === 'HospitalDischargeReport.header.language')).toBe(true);
    expect(res1.issues.some(i => i.code === 'profile-pattern-mismatch' && i.path === 'HospitalDischargeReport.header.documentType')).toBe(true);
    expect(res1.issues.some(i => i.aspect === 'terminology' && i.severity === 'error' && i.path === 'HospitalDischargeReport.header.status')).toBe(true);

    // 2. FHIRPath invariant hdr-1 fails when status === 'final' and dischargeDate is absent
    const missingDischarge = makeValidHdrInstance();
    delete (missingDischarge.header as Record<string, unknown>).dischargeDate;
    const res2 = await validateLogicalModel(missingDischarge, hdrSd, { sdLoader, supportingResources });
    expect(res2.isValid).toBe(false);
    expect(res2.issues.some(i => i.code === 'logical-model-invariant-failed' && i.ruleId === 'hdr-1')).toBe(true);

    // 3. ValueSetValidator integration + extensible (warning) & preferred (information) severities
    const vsValidator = new ValueSetValidator(undefined, undefined, []);
    vsValidator.setResolutionConfig({ strategy: 'local-only' });
    vsValidator.registerExternalTerminologyResource(makeDischargeStatusValueSet(), 'R4');
    const bindingSd: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'http://example.org/StructureDefinition/BindingLM',
      name: 'BindingLM',
      status: 'active',
      kind: 'logical',
      abstract: false,
      type: 'BindingLM',
      snapshot: {
        element: [
          { id: 'BindingLM', path: 'BindingLM' },
          {
            id: 'BindingLM.extCode',
            path: 'BindingLM.extCode',
            min: 0,
            max: '1',
            type: [{ code: 'code' }],
            binding: { strength: 'extensible', valueSet: DISCHARGE_STATUS_VS },
          },
          {
            id: 'BindingLM.prefCode',
            path: 'BindingLM.prefCode',
            min: 0,
            max: '1',
            type: [{ code: 'code' }],
            binding: { strength: 'preferred', valueSet: DISCHARGE_STATUS_VS },
          },
        ],
      },
    };
    const bindingRes = await validateLogicalModel(
      { extCode: 'custom-code', prefCode: 'other-code' },
      bindingSd,
      { supportingResources },
    );
    expect(bindingRes.isValid).toBe(true); // warning + info do not fail isValid
    expect(bindingRes.issues.some(i => i.path === 'BindingLM.extCode' && i.severity === 'warning')).toBe(true);
    expect(bindingRes.issues.some(i => i.path === 'BindingLM.prefCode' && i.severity === 'information')).toBe(true);

    const withVsValidator = await validateLogicalModel(
      { ...makeValidHdrInstance(), header: { ...(makeValidHdrInstance().header as Record<string, unknown>), status: 'not-in-vs' } },
      hdrSd,
      { sdLoader, valuesetValidator: vsValidator },
    );
    expect(withVsValidator.issues.some(i => i.aspect === 'terminology' && i.severity === 'error')).toBe(true);

    // 4. Nested invariant using %rootResource + FHIRPath sandbox guard
    const invariantSd: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'http://example.org/StructureDefinition/InvariantLM',
      name: 'InvariantLM',
      status: 'active',
      kind: 'logical',
      abstract: false,
      type: 'InvariantLM',
      snapshot: {
        element: [
          {
            id: 'InvariantLM',
            path: 'InvariantLM',
            constraint: [
              {
                key: 'unsafe-1',
                severity: 'error',
                human: 'Disallowed repeat call',
                expression: 'child.repeat(child).exists()',
              },
            ],
          },
          { id: 'InvariantLM.flag', path: 'InvariantLM.flag', min: 0, max: '1', type: [{ code: 'boolean' }] },
          {
            id: 'InvariantLM.child',
            path: 'InvariantLM.child',
            min: 0,
            max: '1',
            type: [{ code: 'BackboneElement' }],
            constraint: [
              {
                key: 'root-ref-1',
                severity: 'error',
                human: 'When root flag is true, child.code must be present',
                expression: '%rootResource.flag != true or code.exists()',
              },
            ],
          },
          { id: 'InvariantLM.child.code', path: 'InvariantLM.child.code', min: 0, max: '1', type: [{ code: 'code' }] },
        ],
      },
    };
    const invRes = await validateLogicalModel({ flag: true, child: {} }, invariantSd);
    expect(invRes.issues.some(i => i.code === 'logical-model-constraint-sandbox' && i.ruleId === 'unsafe-1')).toBe(true);
    expect(invRes.issues.some(i => i.code === 'logical-model-invariant-failed' && i.ruleId === 'root-ref-1')).toBe(true);
  });

  it('enforces value, pattern, exists, and type discriminator slicing on repeating logical elements', async () => {
    const slicingSd: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'http://example.org/StructureDefinition/SlicingLM',
      name: 'SlicingLM',
      status: 'active',
      kind: 'logical',
      abstract: false,
      type: 'SlicingLM',
      snapshot: {
        element: [
          { id: 'SlicingLM', path: 'SlicingLM' },
          {
            id: 'SlicingLM.entry',
            path: 'SlicingLM.entry',
            min: 0,
            max: '*',
            type: [{ code: 'BackboneElement' }],
            slicing: {
              discriminator: [{ type: 'value', path: 'kind' }],
              rules: 'closed',
            },
          },
          { id: 'SlicingLM.entry.kind', path: 'SlicingLM.entry.kind', min: 1, max: '1', type: [{ code: 'code' }] },
          { id: 'SlicingLM.entry.detail', path: 'SlicingLM.entry.detail', min: 0, max: '1', type: [{ code: 'string' }] },
          { id: 'SlicingLM.entry:primary', path: 'SlicingLM.entry', sliceName: 'primary', min: 1, max: '1' },
          { id: 'SlicingLM.entry:primary.kind', path: 'SlicingLM.entry.kind', min: 1, max: '1', fixedCode: 'primary' },
          { id: 'SlicingLM.entry:primary.detail', path: 'SlicingLM.entry.detail', min: 1, max: '1', type: [{ code: 'string' }] },
          {
            id: 'SlicingLM.flag',
            path: 'SlicingLM.flag',
            min: 0,
            max: '*',
            type: [{ code: 'BackboneElement' }],
            slicing: {
              discriminator: [{ type: 'exists', path: 'note' }],
              rules: 'open',
            },
          },
          { id: 'SlicingLM.flag.note', path: 'SlicingLM.flag.note', min: 0, max: '1', type: [{ code: 'string' }] },
          { id: 'SlicingLM.flag:annotated', path: 'SlicingLM.flag', sliceName: 'annotated', min: 1, max: '*' },
          { id: 'SlicingLM.flag:annotated.note', path: 'SlicingLM.flag.note', min: 1, max: '1', type: [{ code: 'string' }] },
          {
            id: 'SlicingLM.typed',
            path: 'SlicingLM.typed',
            min: 0,
            max: '*',
            slicing: {
              discriminator: [{ type: 'type', path: '$this' }],
              rules: 'openAtEnd',
            },
          },
          { id: 'SlicingLM.typed:text', path: 'SlicingLM.typed', sliceName: 'text', min: 1, max: '1', type: [{ code: 'string' }] },
        ],
      },
    };

    const valid = await validateLogicalModel(
      {
        entry: [{ kind: 'primary', detail: 'required-on-primary' }],
        flag: [{ note: 'important' }],
        typed: ['hello', 42],
      },
      slicingSd,
    );
    expect(valid.isValid).toBe(true);

    // Closed slicing rejects unknown slice; openAtEnd rejects matched slice after unmatched item; missing exists slice
    const invalid = await validateLogicalModel(
      {
        entry: [
          { kind: 'primary' }, // missing required slice child 'detail'
          { kind: 'rogue' }, // unmatched in closed slicing
        ],
        flag: [{}], // annotated slice min=1 violated
        typed: [99, 'late-string'], // openAtEnd ordering violation
      },
      slicingSd,
    );
    expect(invalid.isValid).toBe(false);
    expect(invalid.issues.some(i => i.code === 'logical-model-cardinality-min' && i.path === 'SlicingLM.entry[0].detail')).toBe(true);
    expect(invalid.issues.some(i => i.code === 'logical-model-slice-closed' && i.path === 'SlicingLM.entry[1]')).toBe(true);
    expect(invalid.issues.some(i => i.code === 'logical-model-slice-min' && i.path === 'SlicingLM.flag')).toBe(true);
    expect(invalid.issues.some(i => i.code === 'logical-model-slice-order' && i.path === 'SlicingLM.typed[1]')).toBe(true);
  });

  it('guards against circular references and enforces MAX_LOGICAL_MODEL_DEPTH', async () => {
    expect(MAX_LOGICAL_MODEL_DEPTH).toBe(16);
    const hdrSd = makeHdrSd();
    const sdLoader = createMockSdLoader({ [EHDS_PATIENT_URL]: makeEhdsPatientSd() });

    // Build deeply nested contentReference sections exceeding maxDepth=3
    let deepSection: Record<string, unknown> = {
      title: 'Leaf',
      code: { coding: [{ system: 'http://loinc.org', code: '48765-2' }] },
    };
    for (let i = 0; i < 6; i++) {
      deepSection = {
        title: `Level ${i}`,
        code: { coding: [{ system: 'http://loinc.org', code: '48765-2' }] },
        section: [deepSection],
      };
    }
    const instance = makeValidHdrInstance({ section: [deepSection] });
    const validator = new LogicalModelValidator();
    const result = await validator.validate(instance, hdrSd, { sdLoader, maxDepth: 3 });
    expect(result.issues.some(i => i.code === 'logical-model-max-depth')).toBe(true);

    // Self-referential JS object cycle terminates cleanly without stack overflow
    const cyclicSection: Record<string, unknown> = {
      title: 'Cycle',
      code: { coding: [{ system: 'http://loinc.org', code: '48765-2' }] },
    };
    cyclicSection.section = [cyclicSection];
    const cyclicRes = await validator.validate(makeValidHdrInstance({ section: [cyclicSection] }), hdrSd, { sdLoader });
    expect(cyclicRes.rootType).toBe('HospitalDischargeReport');
  });

  it('validates XML-converted logical model instances cleanly', async () => {
    const xmlSd: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'http://example.org/StructureDefinition/LabOrderLM',
      name: 'LabOrderLM',
      status: 'active',
      kind: 'logical',
      abstract: false,
      type: 'LabOrderLM',
      snapshot: {
        element: [
          { id: 'LabOrderLM', path: 'LabOrderLM' },
          { id: 'LabOrderLM.orderId', path: 'LabOrderLM.orderId', min: 1, max: '1', type: [{ code: 'id' }] },
          { id: 'LabOrderLM.urgent', path: 'LabOrderLM.urgent', min: 1, max: '1', type: [{ code: 'boolean' }] },
          { id: 'LabOrderLM.repeatCount', path: 'LabOrderLM.repeatCount', min: 0, max: '1', type: [{ code: 'positiveInt' }] },
          { id: 'LabOrderLM.testCode', path: 'LabOrderLM.testCode', min: 1, max: '*', type: [{ code: 'code' }] },
        ],
      },
    };

    const validXml = `<LabOrderLM xmlns="http://hl7.org/fhir">
      <orderId value="ord-1001"/>
      <urgent value="true"/>
      <repeatCount value="2"/>
      <testCode value="CBC"/>
    </LabOrderLM>`;
    const parsedValid = parseFhirXml(validXml);
    const validRes = await validateLogicalModel(parsedValid.resources[0], xmlSd);
    expect(validRes.isValid).toBe(true);
    expect(validRes.issues).toEqual([]);

    const invalidXml = `<LabOrderLM xmlns="http://hl7.org/fhir">
      <orderId value="ord-1002"/>
      <urgent value="not-a-bool"/>
      <repeatCount value="0"/>
      <unknownTag value="boom"/>
    </LabOrderLM>`;
    const parsedInvalid = parseFhirXml(invalidXml);
    const invalidRes = await validateLogicalModel(parsedInvalid.resources[0], xmlSd);
    expect(invalidRes.isValid).toBe(false);
    expect(invalidRes.issues.some(i => i.code === 'logical-model-primitive-type' && i.path === 'LabOrderLM.urgent')).toBe(true);
    expect(invalidRes.issues.some(i => i.code === 'logical-model-primitive-range' && i.path === 'LabOrderLM.repeatCount')).toBe(true);
    expect(invalidRes.issues.some(i => i.code === 'logical-model-unknown-element' && i.path === 'LabOrderLM.unknownTag')).toBe(true);
    expect(invalidRes.issues.some(i => i.code === 'logical-model-cardinality-min' && i.path === 'LabOrderLM.testCode')).toBe(true);
  });

  it('routes logical models through MultiAspectValidationSession without false unknown-resource-type errors while leaving kind=resource untouched', async () => {
    const hdrSd = makeHdrSd();
    const patientSd = makeEhdsPatientSd();
    const corePatientSd: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'http://hl7.org/fhir/StructureDefinition/Patient',
      name: 'Patient',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'Patient',
      snapshot: { element: [{ path: 'Patient' }] },
    };

    const sdMap: Record<string, StructureDefinition> = {
      [HDR_URL]: hdrSd,
      [EHDS_PATIENT_URL]: patientSd,
      'http://hl7.org/fhir/StructureDefinition/Patient': corePatientSd,
    };
    const supportingResources = new SupportingResourceRegistry();
    supportingResources.register(makeDischargeStatusValueSet());

    const structuralValidate = vi.fn(async () => []);
    const profileValidate = vi.fn(async () => []);
    const terminologyValidate = vi.fn(async () => []);

    const deps = {
      sdLoader: {
        loadProfile: vi.fn(async (url: string) => sdMap[url.split('|')[0]] ?? null),
        loadReferencedProfile: vi.fn(async (url: string) => sdMap[url.split('|')[0]] ?? null),
        getPackageSources: () => [],
      },
      profileCache: { get: vi.fn(), set: vi.fn(), delete: vi.fn() },
      snapshotGenerator: { generateSnapshot: vi.fn(async () => []) },
      structuralExecutor: { validate: structuralValidate },
      profileExecutor: { validate: profileValidate },
      terminologyExecutor: { validate: terminologyValidate },
      referenceExecutor: { validate: vi.fn(async () => []) },
      invariantExecutor: { validate: vi.fn(async () => []) },
      metadataExecutor: { validate: vi.fn(async () => []) },
      customRuleExecutor: { validate: vi.fn(async () => []) },
      terminologyResourceValidator: { validate: vi.fn(() => []) },
      bestPracticeValidator: { validate: vi.fn(() => []) },
      supportingResources,
      strictMode: false,
    } as unknown as MultiAspectDeps;

    const session = new MultiAspectValidationSession({
      deps,
      aspects: ['structural', 'profile', 'terminology', 'invariant'],
      settings: createDefaultEngineValidationSettings('R4'),
    });

    // 1. Valid logical model instance WITHOUT resourceType passes cleanly through multi-aspect pipeline
    const validResult = await session.validate(makeValidHdrInstance(), HDR_URL, 'R4');
    expect(validResult.isValid).toBe(true);
    const allValidIssues = validResult.aspects.flatMap(a => a.issues);
    expect(allValidIssues).toEqual([]);
    expect(structuralValidate).not.toHaveBeenCalled();

    // 2. Invalid logical model instance routes findings to their proper aspects (structural, profile, terminology, invariant)
    const invalidLogical = makeValidHdrInstance({ rogueField: true });
    const invalidHeader = invalidLogical.header as Record<string, unknown>;
    invalidHeader.language = 'fr';
    invalidHeader.status = 'bad-code';
    delete invalidHeader.dischargeDate;
    const invalidLogical2 = makeValidHdrInstance();
    delete (invalidLogical2.header as Record<string, unknown>).dischargeDate;

    const invalidResult = await session.validate(invalidLogical, HDR_URL, 'R4');
    expect(invalidResult.isValid).toBe(false);
    expect(invalidResult.aspects.find(a => a.aspect === 'structural')?.issues.some(i => i.code === 'logical-model-unknown-element')).toBe(true);
    expect(invalidResult.aspects.find(a => a.aspect === 'profile')?.issues.some(i => i.code === 'profile-fixed-value-mismatch')).toBe(true);
    expect(invalidResult.aspects.find(a => a.aspect === 'terminology')?.issues.some(i => i.code === 'terminology-binding-violation')).toBe(true);

    const invResult = await session.validate(invalidLogical2, HDR_URL, 'R4');
    expect(invResult.aspects.find(a => a.aspect === 'invariant')?.issues.some(i => i.code === 'logical-model-invariant-failed')).toBe(true);

    // 3. Standard FHIR kind='resource' Patient still runs the standard executors completely untouched
    const patientResult = await session.validate(
      { resourceType: 'Patient', id: 'pat-1' },
      'http://hl7.org/fhir/StructureDefinition/Patient',
      'R4',
    );
    expect(patientResult.isValid).toBe(true);
    expect(structuralValidate).toHaveBeenCalledTimes(1);
    expect(profileValidate).toHaveBeenCalledTimes(1);
    expect(terminologyValidate).toHaveBeenCalledTimes(1);
  });
});
