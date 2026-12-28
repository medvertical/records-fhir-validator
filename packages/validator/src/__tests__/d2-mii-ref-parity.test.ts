import { describe, expect, it, vi } from 'vitest';
import type { ElementDefinition, StructureDefinition } from '../core/structure-definition-types.js';
import {
  createTerminologyEvidencePort,
  reconcileInvocationDisplayUnknowns,
} from '../core/executors/terminology-translation-rules.js';
import { ConstraintValidator } from '../validators/constraint-validator.js';
import { SDFHIRPathExecutor } from '../validators/sd-fhirpath-executor.js';
import { SlicingValidator } from '../validators/slicing-validator.js';
import { parseCodeSystemValidationParameters } from '../validators/terminology-api-client-runtime.js';
import { checkProcedureTag } from '../validators/terminology-knowledge/snomed-clinical-rules.js';
import { ValueSetCache } from '../validators/valueset-cache.js';
import { isExternalCodeSystem } from '../validators/valueset-types.js';
import { ValueSetValidator } from '../validators/valueset-validator.js';

const MII_CONSENT_PROFILE_URL =
  'https://www.medizininformatik-initiative.de/fhir/modul-consent/StructureDefinition/mii-pr-consent-einwilligung';
const MII_PSEUDONYM_PATIENT_URL =
  'https://www.medizininformatik-initiative.de/fhir/core/modul-person/StructureDefinition/PatientPseudonymisiert';
const DATA_ABSENT_REASON_URL = 'http://hl7.org/fhir/StructureDefinition/data-absent-reason';
const SNOMED_SYSTEM = 'http://snomed.info/sct';
const PATO_SYSTEM = 'http://purl.obolibrary.org/obo/pato.owl';

function buildConsentProfile(includeUndiscriminatedSibling: boolean): StructureDefinition {
  const elements: ElementDefinition[] = [
    { id: 'Consent', path: 'Consent', min: 0, max: '*' },
    {
      id: 'Consent.category',
      path: 'Consent.category',
      min: 1,
      max: '*',
      type: [{ code: 'CodeableConcept' }],
      slicing: { discriminator: [{ type: 'pattern', path: '$this' }], rules: 'open' },
    },
    ...(includeUndiscriminatedSibling
      ? [
          {
            id: 'Consent.category:consentCategory',
            path: 'Consent.category',
            sliceName: 'consentCategory',
            min: 1,
            max: '*',
            type: [{ code: 'CodeableConcept' }],
            binding: {
              strength: 'extensible' as const,
              valueSet: 'http://hl7.org/fhir/ValueSet/consent-category',
            },
          },
        ]
      : []),
    {
      id: 'Consent.category:mii',
      path: 'Consent.category',
      sliceName: 'mii',
      min: 1,
      max: '1',
      type: [{ code: 'CodeableConcept' }],
      patternCodeableConcept: {
        coding: [
          {
            system:
              'https://www.medizininformatik-initiative.de/fhir/modul-consent/CodeSystem/mii-cs-consent-version-modules',
            code: '2.16.840.1.113883.3.1937.777.24.2.184',
          },
        ],
      },
    },
  ];
  return {
    resourceType: 'StructureDefinition',
    id: 'mii-pr-consent-einwilligung',
    url: MII_CONSENT_PROFILE_URL,
    version: '1.0.9',
    name: 'MII_PR_Consent_Einwilligung',
    status: 'active',
    kind: 'resource',
    abstract: false,
    type: 'Consent',
    snapshot: { element: elements },
  };
}

function buildMaskedIdentifierProfile(sliced: boolean): StructureDefinition {
  const constraint = {
    key: 'ide-masked-1',
    severity: 'warning' as const,
    human: "Identifier.value SOLLTE keinen Wert und SOLLTE die Extension Data Absent Reason mit Code 'masked' enthalten.",
    expression: `value.hasValue().not() and value.extension.where(url='${DATA_ABSENT_REASON_URL}' and value='masked').exists()`,
  };

  const elements: ElementDefinition[] = sliced
    ? [
        { id: 'Patient', path: 'Patient', min: 0, max: '*' },
        {
          id: 'Patient.identifier',
          path: 'Patient.identifier',
          min: 0,
          max: '*',
          type: [{ code: 'Identifier' }],
          slicing: { discriminator: [{ type: 'value', path: 'system' }], rules: 'open' },
        },
        {
          id: 'Patient.identifier:MaskierterVersichertenIdentifer',
          path: 'Patient.identifier',
          sliceName: 'MaskierterVersichertenIdentifer',
          min: 0,
          max: '1',
          type: [{ code: 'Identifier' }],
          constraint: [constraint],
        },
        {
          id: 'Patient.identifier:MaskierterVersichertenIdentifer.system',
          path: 'Patient.identifier.system',
          min: 1,
          max: '1',
          type: [{ code: 'uri' }],
          fixedUri: 'http://fhir.de/sid/gkv/kvid-10',
        },
      ]
    : [
        { id: 'Patient', path: 'Patient', min: 0, max: '*' },
        {
          id: 'Patient.identifier',
          path: 'Patient.identifier',
          min: 0,
          max: '*',
          type: [{ code: 'Identifier' }],
          constraint: [constraint],
        },
      ];

  return {
    resourceType: 'StructureDefinition',
    id: 'mii-pr-person-patient-pseudonymisiert',
    url: MII_PSEUDONYM_PATIENT_URL,
    version: '2026.0.0',
    name: 'MII_PR_Person_PatientPseudonymisiert',
    status: 'active',
    kind: 'resource',
    abstract: false,
    type: 'Patient',
    snapshot: { element: elements },
  };
}

describe('D2 MII Reference Validator parity regressions', () => {
  describe('1. Undiscriminated sibling slice suppresses false min-cardinality error (Consent.category:mii)', () => {
    const validator = new SlicingValidator({ valueSetLoader: undefined });

    it('downgrades sibling min-cardinality to information when present items cannot be sliced due to an undiscriminated sibling', async () => {
      const profile = buildConsentProfile(true);
      const categories = [
        { coding: [{ system: 'http://loinc.org', code: '57016-8' }] },
        {
          coding: [
            {
              system:
                'https://www.medizininformatik-initiative.de/fhir/modul-consent/CodeSystem/mii-cs-consent-consent_category',
              code: '2.16.840.1.113883.3.1937.777.24.2.184',
            },
          ],
        },
      ];

      const issues = await validator.validateSlicing(
        categories,
        'Consent.category',
        profile,
        null,
        'Consent.category',
        'R4',
      );

      expect(issues.filter(issue => issue.code === 'profile-slice-validation-error')).toHaveLength(2);
      const minIssues = issues.filter(issue => issue.code === 'profile-slice-min-cardinality');
      expect(minIssues).toHaveLength(1);
      expect(minIssues[0]).toMatchObject({
        severity: 'information',
        details: expect.objectContaining({
          sliceName: 'mii',
          reason: 'undiscriminated-sibling-slice',
        }),
      });
    });

    it('still reports error min-cardinality when no elements are present even with an undiscriminated sibling', async () => {
      const profile = buildConsentProfile(true);
      const issues = await validator.validateSlicing(
        [],
        'Consent.category',
        profile,
        null,
        'Consent.category',
        'R4',
      );

      expect(issues).toContainEqual(
        expect.objectContaining({
          code: 'profile-slice-min-cardinality',
          severity: 'error',
          details: expect.objectContaining({ sliceName: 'mii' }),
        }),
      );
    });

    it('still reports error min-cardinality when all sibling slices are discriminated', async () => {
      const profile = buildConsentProfile(false);
      const categories = [{ coding: [{ system: 'http://loinc.org', code: '57016-8' }] }];

      const issues = await validator.validateSlicing(
        categories,
        'Consent.category',
        profile,
        null,
        'Consent.category',
        'R4',
      );

      expect(issues).toContainEqual(
        expect.objectContaining({
          code: 'profile-slice-min-cardinality',
          severity: 'error',
          details: expect.objectContaining({ sliceName: 'mii' }),
        }),
      );
    });
  });

  describe('2. Complex-datatype FHIRPath context preserves datatype model for primitive sidecar extensions (ide-masked-1)', () => {
    it('passes ide-masked-1 on PatientPseudonymisiert when _value carries data-absent-reason=masked (ConstraintValidator)', async () => {
      const profile = buildMaskedIdentifierProfile(true);
      const patient = {
        resourceType: 'Patient',
        id: 'mii-exa-person-patient-pseudonymisiert',
        identifier: [
          { system: 'https://www.medizininformatik-initiative.de/fhir/sid/pseudonym', value: '1234567890' },
          {
            system: 'http://fhir.de/sid/gkv/kvid-10',
            use: 'official',
            _value: {
              extension: [{ url: DATA_ABSENT_REASON_URL, valueCode: 'masked' }],
            },
          },
        ],
      };

      const issues = await new ConstraintValidator().validate(
        patient,
        profile.snapshot!.element,
        profile.url,
        { fhirVersion: 'R4' },
      );

      expect(issues.filter(issue => issue.ruleId === 'ide-masked-1')).toEqual([]);
    });

    it('fails ide-masked-1 when Identifier.value is populated or has a non-masked data-absent-reason', async () => {
      const profile = buildMaskedIdentifierProfile(true);
      const unmaskedPatient = {
        resourceType: 'Patient',
        identifier: [
          {
            system: 'http://fhir.de/sid/gkv/kvid-10',
            value: 'A123456789',
            _value: {
              extension: [{ url: DATA_ABSENT_REASON_URL, valueCode: 'masked' }],
            },
          },
        ],
      };
      const wrongReasonPatient = {
        resourceType: 'Patient',
        identifier: [
          {
            system: 'http://fhir.de/sid/gkv/kvid-10',
            _value: {
              extension: [{ url: DATA_ABSENT_REASON_URL, valueCode: 'unknown' }],
            },
          },
        ],
      };

      const cv = new ConstraintValidator();
      const unmaskedIssues = await cv.validate(unmaskedPatient, profile.snapshot!.element, profile.url, { fhirVersion: 'R4' });
      const wrongReasonIssues = await cv.validate(wrongReasonPatient, profile.snapshot!.element, profile.url, { fhirVersion: 'R4' });

      expect(unmaskedIssues).toContainEqual(expect.objectContaining({ ruleId: 'ide-masked-1', severity: 'warning' }));
      expect(wrongReasonIssues).toContainEqual(expect.objectContaining({ ruleId: 'ide-masked-1', severity: 'warning' }));
    });

    it('passes ide-masked-1 in SDFHIRPathExecutor on unsliced complex datatype elements', async () => {
      const profile = buildMaskedIdentifierProfile(false);
      const patient = {
        resourceType: 'Patient',
        identifier: [
          {
            system: 'http://fhir.de/sid/gkv/kvid-10',
            _value: {
              extension: [{ url: DATA_ABSENT_REASON_URL, valueCode: 'masked' }],
            },
          },
        ],
      };

      const issues = await new SDFHIRPathExecutor().execute({
        resource: patient,
        resourceType: 'Patient',
        structureDef: profile,
        fhirVersion: 'R4',
      });

      expect(issues.filter(issue => issue.ruleId === 'ide-masked-1')).toEqual([]);
    });
  });

  describe('3. SNOMED CT tumor staging semantic tag allowed on Procedure.code (MII Bildgebung)', () => {
    it('accepts SNOMED CT tumor staging concepts as valid Procedure codes without false warning', () => {
      const issue = checkProcedureTag(
        {
          code: '254317004',
          display: 'TNM Lung and pleural tumour staging',
          fsn: 'TNM Lung and pleural tumour staging (tumor staging)',
          semanticTag: 'tumor staging',
          parents: [],
          findingSites: [],
          inactive: false,
        },
        'Procedure.code',
      );
      expect(issue).toBeNull();
    });

    it('still flags non-procedure semantic tags and emits proxy info for findings', () => {
      const bodySiteIssue = checkProcedureTag(
        {
          code: '76752008',
          display: 'Breast structure',
          semanticTag: 'body structure',
          parents: [],
          findingSites: [],
          inactive: false,
        },
        'Procedure.code',
      );
      expect(bodySiteIssue).toMatchObject({
        severity: 'warning',
        code: 'tx-knowledge-sct-procedure-wrong',
      });

      const findingProxy = checkProcedureTag(
        {
          code: '44771000',
          display: 'Microcalcifications of the breast',
          semanticTag: 'disorder',
          parents: [],
          findingSites: [],
          inactive: false,
        },
        'Procedure.code',
      );
      expect(findingProxy).toMatchObject({
        severity: 'information',
        code: 'tx-knowledge-sct-procedure-proxy',
      });
    });
  });

  describe('4. PATO OBO CodeSystem external delegation (MII Biobank)', () => {
    it('classifies http://purl.obolibrary.org/obo/pato.owl as an external CodeSystem while keeping ICD/CPT non-external', () => {
      expect(isExternalCodeSystem(PATO_SYSTEM)).toBe(true);
      expect(isExternalCodeSystem('http://hl7.org/fhir/sid/icd-10')).toBe(false);
      expect(isExternalCodeSystem('http://www.ama-assn.org/go/cpt')).toBe(false);
    });
  });

  describe('5. Unversioned external Coding display reconciliation against ValueSet-pinned SNOMED edition', () => {
    function buildValidateCodeParams(valid: boolean, display = 'Mammography report') {
      return {
        resourceType: 'Parameters',
        parameter: [
          { name: 'result', valueBoolean: valid },
          { name: 'code', valueCode: '4231000179109' },
          { name: 'system', valueUri: SNOMED_SYSTEM },
          { name: 'display', valueString: display },
          ...(valid
            ? []
            : [
                {
                  name: 'issues',
                  resource: {
                    resourceType: 'OperationOutcome',
                    issue: [
                      {
                        severity: 'error',
                        code: 'invalid',
                        details: {
                          coding: [
                            {
                              system: 'http://hl7.org/fhir/tools/CodeSystem/tx-issue-type',
                              code: 'invalid-display',
                            },
                          ],
                          text: 'Wrong Display Name',
                        },
                      },
                    ],
                  },
                },
              ]),
        ],
      };
    }

    it('reconciles ValueSet-edition-tagged terminology-display-unverified when same-run bare server check verified display', async () => {
      const valueSetUrl =
        'https://www.medizininformatik-initiative.de/fhir/ext/modul-bildgebung/ValueSet/mii-vs-bildgebung-diagnostic-report-code-sct';
      const edition = 'http://snomed.info/sct/900000000000207008/version/20250701';
      const values = new ValueSetValidator(new ValueSetCache(), undefined, []);
      values.setResolutionConfig({
        strategy: 'local-only',
        servers: [],
        serverDelegation: { validateCodes: false, expandValueSets: false, cacheResults: false, cacheTTLSeconds: 0 },
      });
      expect(
        values.registerExternalTerminologyResource(
          {
            resourceType: 'ValueSet',
            url: valueSetUrl,
            compose: {
              include: [
                {
                  system: SNOMED_SYSTEM,
                  version: edition,
                  concept: [{ code: '4231000179109' }],
                },
              ],
            },
          },
          'R4',
        ),
      ).toBe(true);

      const issues = await values.validateBinding(
        { system: SNOMED_SYSTEM, code: '4231000179109', display: 'Mammography report' },
        { strength: 'required', valueSet: valueSetUrl },
        'DiagnosticReport.code',
        { fhirVersion: 'R4' },
      );
      expect(issues.filter(issue => issue.code === 'terminology-display-unverified')).toHaveLength(1);

      vi.spyOn(values, 'validateCodeInCodeSystem').mockResolvedValue(
        parseCodeSystemValidationParameters(buildValidateCodeParams(true), '4231000179109', SNOMED_SYSTEM),
      );
      const port = createTerminologyEvidencePort(values);
      await port.validateCodeInCodeSystem('4231000179109', SNOMED_SYSTEM, 'Mammography report', 'R4');

      expect(reconcileInvocationDisplayUnknowns(port, issues, 'R4')).toEqual([]);
    });

    it('does NOT reconcile when bare server receipt is negative or when Coding carries an explicit version', async () => {
      const valueSetUrl = 'https://records.test/ValueSet/sct-edition-pinned';
      const edition = 'http://snomed.info/sct/900000000000207008/version/20250701';
      const values = new ValueSetValidator(new ValueSetCache(), undefined, []);
      values.setResolutionConfig({
        strategy: 'local-only',
        servers: [],
        serverDelegation: { validateCodes: false, expandValueSets: false, cacheResults: false, cacheTTLSeconds: 0 },
      });
      values.registerExternalTerminologyResource(
        {
          resourceType: 'ValueSet',
          url: valueSetUrl,
          compose: {
            include: [{ system: SNOMED_SYSTEM, version: edition, concept: [{ code: '4231000179109' }] }],
          },
        },
        'R4',
      );

      const unversionedIssues = await values.validateBinding(
        { system: SNOMED_SYSTEM, code: '4231000179109', display: 'Mammography report' },
        { strength: 'required', valueSet: valueSetUrl },
        'DiagnosticReport.code',
        { fhirVersion: 'R4' },
      );

      // Bare negative receipt must NOT clear the edition-pinned unknown.
      vi.spyOn(values, 'validateCodeInCodeSystem').mockResolvedValue(
        parseCodeSystemValidationParameters(buildValidateCodeParams(false), '4231000179109', SNOMED_SYSTEM),
      );
      const negativePort = createTerminologyEvidencePort(values);
      await negativePort.validateCodeInCodeSystem('4231000179109', SNOMED_SYSTEM, 'Mammography report', 'R4');
      expect(
        reconcileInvocationDisplayUnknowns(negativePort, unversionedIssues, 'R4').filter(
          issue => issue.code === 'terminology-display-unverified',
        ),
      ).toHaveLength(1);

      // Explicit Coding.version must NOT be reconciled by an unversioned bare positive receipt.
      const versionedIssues = await values.validateBinding(
        { system: SNOMED_SYSTEM, version: edition, code: '4231000179109', display: 'Mammography report' },
        { strength: 'required', valueSet: valueSetUrl },
        'DiagnosticReport.code',
        { fhirVersion: 'R4' },
      );
      vi.spyOn(values, 'validateCodeInCodeSystem').mockResolvedValue(
        parseCodeSystemValidationParameters(buildValidateCodeParams(true), '4231000179109', SNOMED_SYSTEM),
      );
      const positivePort = createTerminologyEvidencePort(values);
      await positivePort.validateCodeInCodeSystem('4231000179109', SNOMED_SYSTEM, 'Mammography report', 'R4');
      expect(
        reconcileInvocationDisplayUnknowns(positivePort, versionedIssues, 'R4').filter(
          issue => issue.code === 'terminology-display-unverified',
        ),
      ).toHaveLength(1);
    });
  });
});
