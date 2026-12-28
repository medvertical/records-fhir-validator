import { describe, expect, it } from 'vitest';
import {
  compareUpgradeMatrix,
  compareValidationRuns,
  computeFindingIdentityKey,
  computeFindingSignature,
  normalizeVolatileFindingMessage,
  type DeltaFindingInput,
} from '../core/upgrade-delta-engine.js';
import { parseCompiledValidationPack, type CompiledValidationPack } from '../validation-pack/compiled-validation-pack-schema.js';
import {
  extractResourceBusinessDate,
  planCutoverSimulation,
  resolveCutoverDependencyList,
} from '../validation-pack/cutover-date-router.js';
import {
  extractResourceBusinessDate as routingExtractDate,
  planCutoverSimulation as routingPlanCutover,
  resolveCutoverDependencyList as routingResolveCutover,
} from '../validation-pack/validation-pack-routing.js';
import {
  ATC_CODE_SYSTEM,
  LOINC_CODE_SYSTEM,
  PZN_CODE_SYSTEM,
  UCUM_CODE_SYSTEM,
  validateCrossResourceConsistency,
} from '../validators/cross-resource-consistency-validator.js';

const SHA_1 = '1'.repeat(64);
const SHA_2 = '2'.repeat(64);

function buildErpCutoverPack(): CompiledValidationPack {
  return parseCompiledValidationPack({
    schemaVersion: '1.0',
    id: 'erp-kbv-abda',
    version: '2027.1',
    sourceFormat: 'gematik-refv-v2',
    sourceSha256: SHA_1,
    fhirVersion: 'R4',
    timeZone: 'Europe/Berlin',
    packageRefs: [
      { id: 'kbv.ita.erp', version: '1.4.3', sha256: SHA_1, source: 'embedded-tgz' },
      { id: 'kbv.ita.erp', version: '1.4.4', sha256: SHA_2, source: 'embedded-tgz' },
      { id: 'de.gematik.erezept-workflow.r4', version: '1.4.0', sha256: SHA_1, source: 'embedded-tgz' },
      { id: 'de.gematik.erezept-workflow.r4', version: '1.5.0', sha256: SHA_2, source: 'embedded-tgz' },
      { id: 'de.basisprofil.r4', version: '1.5.4', sha256: SHA_1, source: 'embedded-tgz' },
    ],
    dependencyLists: [
      {
        id: 'erp-1.4.3',
        rootPackage: 'kbv.ita.erp#1.4.3',
        packages: ['kbv.ita.erp#1.4.3', 'de.gematik.erezept-workflow.r4#1.4.0', 'de.basisprofil.r4#1.5.4'],
        validFrom: '2026-07-01',
        validTill: '2027-01-14',
        messageTransforms: [],
      },
      {
        id: 'erp-1.4.4',
        rootPackage: 'kbv.ita.erp#1.4.4',
        packages: ['kbv.ita.erp#1.4.4', 'de.gematik.erezept-workflow.r4#1.5.0', 'de.basisprofil.r4#1.5.4'],
        validFrom: '2027-01-15',
        validTill: '2027-12-31',
        messageTransforms: [],
      },
    ],
    supportedProfiles: {
      'https://fhir.kbv.de/StructureDefinition/KBV_PR_ERP_Bundle': {
        profileVersions: {
          '1.4': { dependencyLists: ['erp-1.4.3', 'erp-1.4.4'] },
        },
      },
    },
    selector: { profilePrefixes: ['https://fhir.kbv.de/StructureDefinition/KBV_PR_ERP_'] },
    policy: {
      unknownProfilePolicy: 'unsupported',
      unknownExtensionPolicy: 'error',
      ignoredCodeSystems: [],
      ignoredValueSets: [],
      messageTransforms: [],
    },
    profileVersionAliases: [],
    profileDependencyAliases: [],
  });
}

describe('upgrade-delta-engine', () => {
  it('computes stable SHA-256 finding signatures across volatile UUIDs, timestamps, and profile versions', () => {
    const first: DeltaFindingInput = {
      fileOrResourceId: 'bundles\\rx-001.json',
      resourceType: 'MedicationRequest',
      profileUrl: 'https://fhir.kbv.de/StructureDefinition/KBV_PR_ERP_Prescription|1.4.3',
      path: 'MedicationRequest.dosageInstruction[0].text',
      code: 'structural-required-element-missing',
      severity: 'info',
      message: 'Reference urn:uuid:123e4567-e89b-12d3-a456-426614174000 failed at 2027-01-14T10:15:30.123Z (id 550e8400-e29b-41d4-a716-446655440000)',
    };
    const second: DeltaFindingInput = {
      fileOrResourceId: 'bundles/rx-001.json',
      resourceType: 'MedicationRequest',
      profileUrl: 'https://fhir.kbv.de/StructureDefinition/KBV_PR_ERP_Prescription|1.4.4',
      path: 'MedicationRequest.dosageInstruction[0].text',
      code: 'structural-required-element-missing',
      severity: 'information',
      message: 'Reference urn:uuid:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee failed at 2027-01-15T18:45:00+01:00 (id 99999999-8888-4777-8666-555555555555)',
    };

    expect(normalizeVolatileFindingMessage(first.message!)).toBe(
      'reference urn:uuid:<uuid> failed at <timestamp> (id <uuid>)',
    );
    expect(computeFindingSignature(first)).toBe(computeFindingSignature(second));
    expect(computeFindingSignature(first)).toMatch(/^[a-f0-9]{64}$/);
    expect(computeFindingSignature(first, { includeProfileVersion: true })).not.toBe(
      computeFindingSignature(second, { includeProfileVersion: true }),
    );
    expect(computeFindingIdentityKey(first)).toBe(computeFindingIdentityKey({ ...second, severity: 'error' }));
  });

  it('compares baseline and candidate runs deterministically with severity transitions and regression detection', () => {
    const unchangedFinding: DeltaFindingInput = {
      fileOrResourceId: 'rx-1.json',
      resourceType: 'Patient',
      profileUrl: 'https://fhir.kbv.de/StructureDefinition/KBV_PR_FOR_Patient',
      path: 'Patient.identifier[0].value',
      code: 'profile-pattern-mismatch',
      severity: 'warning',
      message: 'KVNR format warning',
    };
    const resolvedFinding: DeltaFindingInput = {
      fileOrResourceId: 'rx-1.json',
      resourceType: 'MedicationRequest',
      profileUrl: 'https://fhir.kbv.de/StructureDefinition/KBV_PR_ERP_Prescription',
      path: 'MedicationRequest.authoredOn',
      code: 'structural-required-element-missing',
      severity: 'error',
      message: 'Missing authoredOn',
    };
    const escalatedBase: DeltaFindingInput = {
      fileOrResourceId: 'rx-2.json',
      resourceType: 'MedicationDispense',
      profileUrl: 'https://gematik.de/fhir/erp/StructureDefinition/GEM_ERP_PR_MedicationDispense',
      path: 'MedicationDispense.whenHandedOver',
      code: 'terminology-binding-extensible',
      severity: 'warning',
      message: 'Binding check for code X',
    };
    const escalatedCand: DeltaFindingInput = { ...escalatedBase, severity: 'error' };
    const addedError: DeltaFindingInput = {
      fileOrResourceId: 'rx-3.json',
      resourceType: 'Medication',
      profileUrl: 'https://fhir.kbv.de/StructureDefinition/KBV_PR_ERP_Medication_PZN',
      path: 'Medication.code.coding[0].code',
      code: 'dach-pzn-checksum-invalid',
      severity: 'error',
      message: 'Invalid PZN check digit',
    };

    const reportA = compareValidationRuns(
      { meta: { label: 'erp-1.4.3' }, findings: [unchangedFinding, resolvedFinding, escalatedBase] },
      { meta: { label: 'erp-1.4.4' }, findings: [addedError, escalatedCand, unchangedFinding] },
    );
    const reportB = compareValidationRuns(
      { meta: { label: 'erp-1.4.3' }, findings: [escalatedBase, unchangedFinding, resolvedFinding] },
      { meta: { label: 'erp-1.4.4' }, findings: [unchangedFinding, addedError, escalatedCand] },
    );

    expect(reportA.schemaVersion).toBe('1.0');
    expect(reportA.reportSha256).toBe(reportB.reportSha256);
    expect(reportA.summary).toEqual({
      baselineErrors: 1,
      candidateErrors: 2,
      netErrorDelta: 1,
      addedCount: 1,
      resolvedCount: 1,
      unchangedCount: 1,
      severityChangedCount: 1,
      regressionDetected: true,
    });
    expect(reportA.severityChanged[0]).toMatchObject({
      fromSeverity: 'warning',
      toSeverity: 'error',
      direction: 'escalated',
    });

    // Net error delta of 0 with a newly added error still flags regressionDetected
    const swapReport = compareValidationRuns(
      { findings: [resolvedFinding] },
      { findings: [addedError] },
    );
    expect(swapReport.summary.netErrorDelta).toBe(0);
    expect(swapReport.summary.regressionDetected).toBe(true);

    // Pure improvement clears regressionDetected
    const improved = compareValidationRuns(
      { findings: [resolvedFinding, unchangedFinding] },
      { findings: [unchangedFinding] },
    );
    expect(improved.summary.netErrorDelta).toBe(-1);
    expect(improved.summary.regressionDetected).toBe(false);
  });

  it('classifies all 6 buckets of the 2x2 Release & Drift Sprint upgrade matrix deterministically', () => {
    const mk = (code: string, severity: 'error' | 'warning' = 'error'): DeltaFindingInput => ({
      fileOrResourceId: `rx-${code}.json`,
      resourceType: 'MedicationRequest',
      profileUrl: 'https://fhir.kbv.de/StructureDefinition/KBV_PR_ERP_Prescription',
      path: `MedicationRequest.${code}`,
      code,
      severity,
      message: `Finding ${code}`,
    });

    const fPersistent = mk('persistent-issue');
    const fRuleTight = mk('new-rule-144');
    const fDataBreak = mk('new-software-bug');
    const fDataFixed = mk('fixed-by-vendor');
    const fRuleRelaxed = mk('relaxed-in-144', 'warning');
    const fDual = mk('dual-interaction');

    const matrix = {
      oldDataOldRules: { meta: { label: 'OO' }, findings: [fPersistent, fDataFixed, fRuleRelaxed] },
      oldDataNewRules: { meta: { label: 'ON' }, findings: [fPersistent, fRuleTight, fDataFixed] },
      newDataOldRules: { meta: { label: 'NO' }, findings: [fPersistent, fDataBreak, fRuleRelaxed] },
      newDataNewRules: { meta: { label: 'NN' }, findings: [fPersistent, fRuleTight, fDataBreak, fDual] },
    };

    const report = compareUpgradeMatrix(matrix);
    const reordered = compareUpgradeMatrix({
      oldDataOldRules: { meta: { label: 'OO' }, findings: [...matrix.oldDataOldRules.findings].reverse() },
      oldDataNewRules: { meta: { label: 'ON' }, findings: [...matrix.oldDataNewRules.findings].reverse() },
      newDataOldRules: { meta: { label: 'NO' }, findings: [...matrix.newDataOldRules.findings].reverse() },
      newDataNewRules: { meta: { label: 'NN' }, findings: [...matrix.newDataNewRules.findings].reverse() },
    });

    expect(report.reportSha256).toBe(reordered.reportSha256);
    expect(report.persistent.map(e => e.finding.code)).toEqual(['persistent-issue']);
    expect(report.newFromRuleChange.map(e => e.finding.code)).toEqual(['new-rule-144']);
    expect(report.newFromDataChange.map(e => e.finding.code)).toEqual(['new-software-bug']);
    expect(report.resolvedByDataChange.map(e => e.finding.code)).toEqual(['fixed-by-vendor']);
    expect(report.resolvedByRuleChange.map(e => e.finding.code)).toEqual(['relaxed-in-144']);
    expect(report.dualChangeInteraction.map(e => e.finding.code)).toEqual(['dual-interaction']);
    expect(report.summary).toMatchObject({
      totalUniqueFindings: 6,
      persistentCount: 1,
      newFromRuleChangeCount: 1,
      newFromDataChangeCount: 1,
      resolvedByDataChangeCount: 1,
      resolvedByRuleChangeCount: 1,
      dualChangeInteractionCount: 1,
      baselineErrors: 2,
      targetErrors: 4,
      netErrorDelta: 2,
      regressionDetected: true,
    });
  });
});

describe('cutover-date-router', () => {
  it('extracts resource business dates in deterministic priority order across standalone, Bundle, and Parameters', () => {
    const documentBundle = {
      resourceType: 'Bundle',
      type: 'document',
      timestamp: '2027-01-16T12:00:00Z',
      entry: [
        { resource: { resourceType: 'Composition', date: '2027-01-15T09:00:00+01:00' } },
        { resource: { resourceType: 'MedicationRequest', authoredOn: '2027-01-14' } },
      ],
    };
    expect(extractResourceBusinessDate(documentBundle)).toBe('2027-01-14');

    const closeParameters = {
      resourceType: 'Parameters',
      parameter: [
        {
          name: 'rxDispensation',
          part: [
            {
              name: 'dispense',
              resource: {
                resourceType: 'MedicationDispense',
                whenPrepared: '2027-01-14T10:00:00+01:00',
                whenHandedOver: '2027-01-14T23:30:00Z', // 2027-01-15 in Europe/Berlin
              },
            },
          ],
        },
      ],
    };
    expect(extractResourceBusinessDate(closeParameters)).toBe('2027-01-15');
    expect(extractResourceBusinessDate(closeParameters, { timeZone: 'UTC' })).toBe('2027-01-14');

    expect(extractResourceBusinessDate({
      resourceType: 'Observation',
      effectiveDateTime: '2027-01-12T08:00:00Z',
      issued: '2027-01-13T08:00:00Z',
    })).toBe('2027-01-12');
    expect(extractResourceBusinessDate({ resourceType: 'Observation', issued: '2027-01-13T08:00:00Z' })).toBe('2027-01-13');
    expect(extractResourceBusinessDate({ resourceType: 'Bundle', timestamp: '2027-01-11T10:00:00Z' })).toBe('2027-01-11');
    expect(extractResourceBusinessDate({ resourceType: 'Patient', id: 'p1' })).toBeNull();

    // Cycle safety
    const cyclic: Record<string, unknown> = { resourceType: 'Parameters', parameter: [] };
    (cyclic.parameter as unknown[]).push({ name: 'self', resource: cyclic });
    expect(extractResourceBusinessDate(cyclic)).toBeNull();
  });

  it('routes KBV/ABDA ERP 1.4.3 -> 1.4.4 cutover on 2027-01-14 vs 2027-01-15 and plans cutover simulation', () => {
    const pack = buildErpCutoverPack();
    const erpBundle = {
      resourceType: 'Bundle',
      meta: { profile: ['https://fhir.kbv.de/StructureDefinition/KBV_PR_ERP_Bundle|1.4.0'] },
      type: 'document',
      entry: [{ resource: { resourceType: 'MedicationRequest', authoredOn: '2027-01-14' } }],
    };

    const beforeRes = resolveCutoverDependencyList(pack, erpBundle);
    expect(beforeRes.dateSource).toBe('resource');
    expect(beforeRes.effectiveDate).toBe('2027-01-14');
    expect(beforeRes.outsideValidityWindow).toBe(false);
    expect(beforeRes.dependencyList?.id).toBe('erp-1.4.3');
    expect(beforeRes.alternateWindows.map(w => w.id)).toEqual(['erp-1.4.4']);

    const explicitAfter = resolveCutoverDependencyList(pack, erpBundle, { atDate: '2027-01-15' });
    expect(explicitAfter.dateSource).toBe('explicit');
    expect(explicitAfter.effectiveDate).toBe('2027-01-15');
    expect(explicitAfter.dependencyList?.id).toBe('erp-1.4.4');

    const outside = resolveCutoverDependencyList(pack, erpBundle, { atDate: '2028-01-01' });
    expect(outside.outsideValidityWindow).toBe(true);
    expect(outside.dependencyList).toBeNull();
    expect(outside.alternateWindows).toHaveLength(2);

    const fallback = resolveCutoverDependencyList(pack, { resourceType: 'Patient', id: 'no-date' });
    expect(fallback.dateSource).toBe('fallback');
    expect(fallback.effectiveDate).toBeNull();
    expect(fallback.dependencyList?.id).toBe('erp-1.4.3');

    const plan = planCutoverSimulation(pack, erpBundle, ['2027-01-14', '2027-01-15']);
    expect(plan.cutoverTriggered).toBe(true);
    expect(plan.dependencyListChanged).toBe(true);
    expect(plan.before.dependencyList?.id).toBe('erp-1.4.3');
    expect(plan.after.dependencyList?.id).toBe('erp-1.4.4');
    expect(plan.packageDiff.changed).toEqual([
      { packageId: 'de.gematik.erezept-workflow.r4', beforeVersion: '1.4.0', afterVersion: '1.5.0' },
      { packageId: 'kbv.ita.erp', beforeVersion: '1.4.3', afterVersion: '1.4.4' },
    ]);
    expect(plan.packageDiff.unchanged).toEqual(['de.basisprofil.r4#1.5.4']);

    const sameWindowPlan = planCutoverSimulation(pack, erpBundle, ['2027-01-10', '2027-01-14']);
    expect(sameWindowPlan.cutoverTriggered).toBe(false);
    expect(sameWindowPlan.dependencyListChanged).toBe(false);

    // Re-exports from validation-pack-routing.ts stay wired
    expect(routingExtractDate).toBe(extractResourceBusinessDate);
    expect(routingResolveCutover).toBe(resolveCutoverDependencyList);
    expect(routingPlanCutover).toBe(planCutoverSimulation);

    expect(() => resolveCutoverDependencyList(pack, erpBundle, { atDate: '2027-02-30' })).toThrow(/Invalid cutover date/);
  });
});

describe('cross-resource-consistency-validator', () => {
  it('validates ERP medication workflow temporal order and PZN/ATC code consistency in Bundle and $close Parameters', () => {
    const validBundle = {
      resourceType: 'Bundle',
      type: 'collection',
      entry: [
        {
          fullUrl: 'urn:uuid:11111111-1111-4111-8111-111111111111',
          resource: {
            resourceType: 'MedicationRequest',
            id: 'rx-1',
            authoredOn: '2027-01-14',
            medicationCodeableConcept: {
              coding: [
                { system: PZN_CODE_SYSTEM, code: '01234567' },
                { system: ATC_CODE_SYSTEM, code: 'N02BE01' },
              ],
            },
          },
        },
        {
          resource: {
            resourceType: 'MedicationDispense',
            id: 'disp-1',
            authorizingPrescription: [{ reference: 'urn:uuid:11111111-1111-4111-8111-111111111111' }],
            whenPrepared: '2027-01-14T10:00:00+01:00',
            whenHandedOver: '2027-01-14T11:30:00+01:00',
            medicationReference: { reference: '#med-disp' },
            contained: [
              {
                resourceType: 'Medication',
                id: 'med-disp',
                code: {
                  coding: [
                    { system: PZN_CODE_SYSTEM, code: '01234567' },
                    { system: ATC_CODE_SYSTEM, code: 'N02BE01' },
                  ],
                },
              },
            ],
          },
        },
      ],
    };
    const validResult = validateCrossResourceConsistency(validBundle);
    expect(validResult.valid).toBe(true);
    expect(validResult.issues).toHaveLength(0);

    const brokenCloseParams = {
      resourceType: 'Parameters',
      parameter: [
        {
          name: 'prescription',
          resource: {
            resourceType: 'MedicationRequest',
            id: 'rx-2',
            authoredOn: '2027-01-15T12:00:00+01:00',
            medicationCodeableConcept: {
              coding: [
                { system: PZN_CODE_SYSTEM, code: '01234567' },
                { system: ATC_CODE_SYSTEM, code: 'N02BE01' },
              ],
            },
          },
        },
        {
          name: 'rxDispensation',
          part: [
            {
              name: 'medicationDispense',
              resource: {
                resourceType: 'MedicationDispense',
                id: 'disp-2',
                authorizingPrescription: [{ reference: 'MedicationRequest/rx-2' }],
                whenPrepared: '2027-01-15T11:00:00+01:00',
                whenHandedOver: '2027-01-15T10:30:00+01:00',
                medicationCodeableConcept: {
                  coding: [
                    { system: PZN_CODE_SYSTEM, code: '99999999' }, // aut-idem substitution
                    { system: ATC_CODE_SYSTEM, code: 'N02BA01' },
                  ],
                },
              },
            },
          ],
        },
      ],
    };

    const defaultResult = validateCrossResourceConsistency(brokenCloseParams);
    expect(defaultResult.valid).toBe(false);
    expect(defaultResult.issues.filter(i => i.code === 'cross-resource-temporal-order')).toHaveLength(3);
    const codeWarnings = defaultResult.issues.filter(i => i.code === 'cross-resource-medication-code-mismatch');
    expect(codeWarnings).toHaveLength(2);
    expect(codeWarnings.every(i => i.severity === 'warning')).toBe(true);

    const strictResult = validateCrossResourceConsistency(brokenCloseParams, { strict: true });
    const strictMismatches = strictResult.issues.filter(i => i.code === 'cross-resource-medication-code-mismatch');
    expect(strictMismatches.every(i => i.severity === 'error')).toBe(true);
  });

  it('flags Immunization/Specimen/Observation/Patient temporal inconsistencies (Eyes JAPAN)', () => {
    const temporalBundle = {
      resourceType: 'Bundle',
      type: 'collection',
      entry: [
        { resource: { resourceType: 'Patient', id: 'pat-1', birthDate: '2020-05-01' } },
        {
          resource: {
            resourceType: 'Immunization',
            id: 'imm-1',
            patient: { reference: 'Patient/pat-1' },
            occurrenceDateTime: '2026-10-15T10:00:00Z',
          },
        },
        {
          resource: {
            resourceType: 'Specimen',
            id: 'spec-1',
            subject: { reference: 'Patient/pat-1' },
            extension: [{ url: 'https://example.jp/ext/post-vaccination', valueReference: { reference: 'Immunization/imm-1' } }],
            collection: { collectedDateTime: '2026-10-10T09:00:00Z' },
            receivedTime: '2026-10-09T08:00:00Z',
          },
        },
        {
          resource: {
            resourceType: 'Observation',
            id: 'obs-1',
            subject: { reference: 'Patient/pat-1' },
            focus: [{ reference: 'Immunization/imm-1' }],
            effectiveDateTime: '2019-01-01T10:00:00Z', // pre-birth AND before immunization
            issued: '2018-12-31T10:00:00Z', // issued before effectiveDateTime
          },
        },
        {
          resource: {
            resourceType: 'Observation',
            id: 'obs-2',
            subject: { reference: 'Patient/pat-1' },
            effectivePeriod: { start: '2026-11-10T10:00:00Z', end: '2026-11-09T10:00:00Z' },
          },
        },
      ],
    };

    const result = validateCrossResourceConsistency(temporalBundle);
    expect(result.valid).toBe(false);
    const temporalIssues = result.issues.filter(i => i.code === 'cross-resource-temporal-inconsistency');
    const ruleIds = temporalIssues.map(i => i.ruleId);
    expect(ruleIds).toContain('cross-resource:specimen-temporal-order');
    expect(ruleIds).toContain('cross-resource:immunization-specimen-order');
    expect(ruleIds).toContain('cross-resource:observation-issued-order');
    expect(ruleIds).toContain('cross-resource:immunization-observation-order');
    expect(ruleIds).toContain('cross-resource:observation-period-order');
    expect(ruleIds).toContain('cross-resource:pre-birth-clinical-event');

    // Explicit external patient reference must NOT fall back to an unrelated co-bundled Patient
    const externalSubjectBundle = {
      resourceType: 'Bundle',
      type: 'collection',
      entry: [
        { resource: { resourceType: 'Patient', id: 'newborn-1', birthDate: '2026-01-01' } },
        {
          resource: {
            resourceType: 'Observation',
            id: 'obs-external-patient',
            subject: { reference: 'Patient/external-older-patient' },
            effectiveDateTime: '2015-06-15T09:00:00Z',
          },
        },
        {
          resource: {
            resourceType: 'Immunization',
            id: 'imm-external-id',
            patient: { identifier: { system: 'http://fhir.de/sid/gkv/kvid-10', value: 'X999999999' } },
            occurrenceDateTime: '2018-04-01T10:00:00Z',
          },
        },
      ],
    };
    const externalResult = validateCrossResourceConsistency(externalSubjectBundle);
    expect(externalResult.valid).toBe(true);
    expect(externalResult.issues).toHaveLength(0);
  });

  it('flags mixed incompatible UCUM units and conflicting methods for the same LOINC test per subject', () => {
    const labBundle = {
      resourceType: 'Bundle',
      type: 'collection',
      entry: [
        {
          resource: {
            resourceType: 'Observation',
            id: 'glc-1',
            subject: { reference: 'Patient/p1' },
            code: { coding: [{ system: LOINC_CODE_SYSTEM, code: '2345-7' }] },
            valueQuantity: { value: 95, system: UCUM_CODE_SYSTEM, code: 'mg/dL' },
            method: { coding: [{ system: 'http://snomed.info/sct', code: '702700007' }] },
          },
        },
        {
          resource: {
            resourceType: 'Observation',
            id: 'glc-2',
            subject: { reference: 'Patient/p1' },
            code: { coding: [{ system: LOINC_CODE_SYSTEM, code: '2345-7' }] },
            valueQuantity: { value: 5.3, system: UCUM_CODE_SYSTEM, code: 'mmol/L' },
            method: { coding: [{ system: 'http://snomed.info/sct', code: '258026004' }] },
          },
        },
        // Different subject using compatible units should not cross-contaminate Patient/p1
        {
          resource: {
            resourceType: 'Observation',
            id: 'glc-other-1',
            subject: { reference: 'Patient/p2' },
            code: { coding: [{ system: LOINC_CODE_SYSTEM, code: '2345-7' }] },
            valueQuantity: { value: 100, system: UCUM_CODE_SYSTEM, code: 'mg/dL' },
          },
        },
        {
          resource: {
            resourceType: 'Observation',
            id: 'glc-other-2',
            subject: { reference: 'Patient/p2' },
            code: { coding: [{ system: LOINC_CODE_SYSTEM, code: '2345-7' }] },
            valueQuantity: { value: 1.0, system: UCUM_CODE_SYSTEM, code: 'g/L' },
          },
        },
      ],
    };

    const result = validateCrossResourceConsistency(labBundle);
    expect(result.valid).toBe(false);
    const unitIssues = result.issues.filter(i => i.code === 'cross-resource-unit-inconsistency');
    const methodIssues = result.issues.filter(i => i.code === 'cross-resource-method-inconsistency');
    expect(unitIssues).toHaveLength(1);
    expect(unitIssues[0].severity).toBe('error');
    expect(unitIssues[0].details).toMatchObject({ loincCode: '2345-7', subject: 'Patient/p1', compatible: false });
    expect(methodIssues).toHaveLength(1);
    expect(methodIssues[0].severity).toBe('warning');

    // In strict mode, Patient/p2's convertible mg/dL vs g/L is also flagged as warning and method conflict escalates to error
    const strictResult = validateCrossResourceConsistency(labBundle, { strict: true });
    expect(strictResult.issues.filter(i => i.code === 'cross-resource-unit-inconsistency')).toHaveLength(2);
    expect(strictResult.issues.find(i => i.code === 'cross-resource-method-inconsistency')?.severity).toBe('error');
  });

  it('bounds extraction cleanly on oversized or cyclic bundles and supports identifier prescription links and referenceNow', () => {
    const oversized = {
      resourceType: 'Bundle',
      type: 'collection',
      entry: Array.from({ length: 12 }, (_, idx) => ({
        resource: { resourceType: 'Patient', id: `p-${idx}` },
      })),
    };
    const bounded = validateCrossResourceConsistency(oversized, { maxEntries: 5 });
    expect(bounded.summary.resourcesAnalyzed).toBe(5);
    expect(bounded.summary.truncated).toBe(true);
    expect(bounded.valid).toBe(true);

    // Cycle safety
    const cyclicBundle: Record<string, unknown> = { resourceType: 'Bundle', type: 'collection', entry: [] };
    (cyclicBundle.entry as unknown[]).push({ resource: cyclicBundle });
    expect(validateCrossResourceConsistency(cyclicBundle).valid).toBe(true);

    // ERP identifier-based authorizingPrescription link + optional referenceNow future check
    const idLinkedBundle = {
      resourceType: 'Bundle',
      type: 'collection',
      entry: [
        {
          resource: {
            resourceType: 'MedicationRequest',
            identifier: [{ system: 'https://gematik.de/fhir/erp/NamingSystem/GEM_ERP_NS_PrescriptionId', value: '160.000.000.000.001.23' }],
            authoredOn: '2027-01-14',
            medicationCodeableConcept: { coding: [{ system: PZN_CODE_SYSTEM, code: '01234567' }] },
          },
        },
        {
          resource: {
            resourceType: 'MedicationDispense',
            authorizingPrescription: [{
              identifier: { system: 'https://gematik.de/fhir/erp/NamingSystem/GEM_ERP_NS_PrescriptionId', value: '160.000.000.000.001.23' },
            }],
            whenHandedOver: '2027-01-14T00:30:00+02:00',
            medicationCodeableConcept: { coding: [{ system: PZN_CODE_SYSTEM, code: '01234567' }] },
          },
        },
      ],
    };
    expect(validateCrossResourceConsistency(idLinkedBundle).valid).toBe(true);
    const futureChecked = validateCrossResourceConsistency(idLinkedBundle, { referenceNow: '2026-12-31T23:59:59Z' });
    expect(futureChecked.valid).toBe(false);
    expect(futureChecked.issues.some(i => i.ruleId === 'cross-resource:future-clinical-event')).toBe(true);
  });
});
