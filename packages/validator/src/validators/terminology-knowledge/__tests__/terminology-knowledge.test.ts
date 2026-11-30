import { describe, expect, it, vi } from 'vitest';
import { validateTerminologyKnowledge } from '../terminology-knowledge-validator';
import type {
  LoincConceptInfo,
  SnomedConceptInfo,
  TxKnowledgeLookupClient,
} from '../tx-knowledge-lookup';
import type { TerminologyValidationPort } from '../../../core/executors/terminology-validation-port';

function createStubPort(): TerminologyValidationPort {
  return {
    getResolutionConfig: () => ({ strategy: 'server-first', serverUrl: 'https://tx.example/r4' }),
  } as unknown as TerminologyValidationPort;
}

function createStubLookup(
  loinc: Record<string, LoincConceptInfo>,
  snomed: Record<string, SnomedConceptInfo>,
  lateralizable: Record<string, boolean> = {},
): TxKnowledgeLookupClient {
  return {
    clear: vi.fn(),
    lookupLoinc: vi.fn(async (code: string) => loinc[code] ?? null),
    lookupSnomed: vi.fn(async (code: string) => snomed[code] ?? null),
    isSnomedLateralizable: vi.fn(async (code: string) => (code in lateralizable ? lateralizable[code] : null)),
  } as unknown as TxKnowledgeLookupClient;
}

describe('validateTerminologyKnowledge', () => {
  it('flags incompatible LOINC mass concentration units and accepts convertible units', async () => {
    const lookup = createStubLookup({
      '3084-1': {
        code: '3084-1',
        display: 'Urate [Mass/volume] in Serum or Plasma',
        property: 'LP6827-2',
        scale: 'LP7753-9',
        orderObs: 'Both',
        unitsRequired: true,
        exampleUcumUnits: 'mg/dL',
      },
    }, {});

    const wrong = await validateTerminologyKnowledge({
      resourceType: 'Observation',
      code: { coding: [{ system: 'http://loinc.org', code: '3084-1' }] },
      valueQuantity: { value: 0.41, system: 'http://unitsofmeasure.org', code: 'mmol/L' },
    }, createStubPort(), 'R4', lookup);
    expect(wrong.map(i => [i.severity, i.code])).toEqual([['warning', 'tx-knowledge-loinc-unit-incompatible']]);

    const ok = await validateTerminologyKnowledge({
      resourceType: 'Observation',
      code: { coding: [{ system: 'http://loinc.org', code: '3084-1' }] },
      valueQuantity: { value: 0.069, system: 'http://unitsofmeasure.org', code: 'g/L' },
    }, createStubPort(), 'R4', lookup);
    expect(ok).toEqual([]);
  });

  it('flags SNOMED Medication disorder as error and laterality conflict as warning', async () => {
    const lookup = createStubLookup({}, {
      '22298006': {
        code: '22298006',
        display: 'Myocardial infarction',
        semanticTag: 'disorder',
        inactive: false,
        parents: [],
        findingSites: [],
      },
      '1303377000': {
        code: '1303377000',
        display: 'Fracture of bone of left femur',
        semanticTag: 'disorder',
        inactive: false,
        parents: [],
        findingSites: ['722738000'],
      },
      '722738000': {
        code: '722738000',
        display: 'Structure of bone of left femur',
        semanticTag: 'body structure',
        inactive: false,
        parents: [],
        findingSites: [],
        laterality: '7771000',
      },
      '722739008': {
        code: '722739008',
        display: 'Structure of bone of right femur',
        semanticTag: 'body structure',
        inactive: false,
        parents: [],
        findingSites: [],
        laterality: '24028007',
      },
    });

    const medIssues = await validateTerminologyKnowledge({
      resourceType: 'Medication',
      code: { coding: [{ system: 'http://snomed.info/sct', code: '22298006' }] },
    }, createStubPort(), 'R4', lookup);
    expect(medIssues.map(i => [i.severity, i.code])).toEqual([['error', 'tx-knowledge-sct-medication-wrong']]);

    const latIssues = await validateTerminologyKnowledge({
      resourceType: 'Condition',
      code: { coding: [{ system: 'http://snomed.info/sct', code: '1303377000' }] },
      bodySite: [{ coding: [{ system: 'http://snomed.info/sct', code: '722739008' }] }],
    }, createStubPort(), 'R4', lookup);
    expect(latIssues.map(i => [i.severity, i.code])).toEqual([['warning', 'tx-knowledge-sct-laterality-conflict']]);
  });

  it('flags refuted negation codes and reactions on absent/no-info AllergyIntolerance', async () => {
    const lookup = createStubLookup({}, {
      '716186003': {
        code: '716186003',
        display: 'No known allergy',
        semanticTag: 'situation',
        inactive: false,
        parents: [],
        findingSites: [],
        findingContext: '1381510001',
      },
    });

    const refuted = await validateTerminologyKnowledge({
      resourceType: 'AllergyIntolerance',
      verificationStatus: { coding: [{ code: 'refuted' }] },
      code: { coding: [{ system: 'http://snomed.info/sct', code: '716186003' }] },
    }, createStubPort(), 'R4', lookup);
    expect(refuted.map(i => i.code)).toEqual(['tx-knowledge-negation-refuted']);

    const reaction = await validateTerminologyKnowledge({
      resourceType: 'AllergyIntolerance',
      code: {
        coding: [{
          system: 'http://hl7.org/fhir/uv/ips/CodeSystem/absent-unknown-uv-ips',
          code: 'no-allergy-info',
        }],
      },
      reaction: [{ manifestation: [{ text: 'Rash' }] }],
    }, createStubPort(), 'R4', lookup);
    expect(reaction.map(i => i.code)).toEqual(['tx-knowledge-negation-reaction']);
  });

  it('flags StructureDefinition static LOINC unit mismatches', async () => {
    const lookup = createStubLookup({
      '3084-1': {
        code: '3084-1',
        display: 'Urate [Mass/volume] in Serum or Plasma',
        property: 'LP6827-2',
        scale: 'LP7753-9',
        orderObs: 'Both',
        unitsRequired: true,
        exampleUcumUnits: 'mg/dL',
      },
    }, {});

    const sdIssues = await validateTerminologyKnowledge({
      resourceType: 'StructureDefinition',
      type: 'Observation',
      differential: {
        element: [
          {
            id: 'Observation.code',
            path: 'Observation.code',
            patternCodeableConcept: { coding: [{ system: 'http://loinc.org', code: '3084-1' }] },
          },
          {
            id: 'Observation.value[x]',
            path: 'Observation.value[x]',
            type: [{ code: 'Quantity' }],
            patternQuantity: { system: 'http://unitsofmeasure.org', code: 'mmol/L' },
          },
        ],
      },
    }, createStubPort(), 'R4', lookup);
    expect(sdIssues.map(i => [i.severity, i.path, i.code])).toEqual([
      ['warning', 'StructureDefinition', 'tx-knowledge-loinc-unit-incompatible'],
    ]);
  });

  it('allows IPS absent/unknown medication situations on MedicationStatement without false positives', async () => {
    const lookup = createStubLookup({}, {
      '787481004': {
        code: '787481004',
        display: 'No known medications',
        fsn: 'No known medications (situation)',
        semanticTag: 'situation',
        inactive: false,
        parents: ['413350009'],
        findingSites: [],
      },
      '408350003': {
        code: '408350003',
        display: 'Patient not on self-medications',
        fsn: 'Patient not on self-medications (situation)',
        semanticTag: 'situation',
        inactive: false,
        parents: ['787481004'],
        findingSites: [],
      },
      '999000001': {
        code: '999000001',
        display: 'Keine aktuellen Medikamente',
        semanticTag: 'situation',
        inactive: false,
        parents: ['787481004'],
        findingSites: [],
      },
      '999000002': {
        code: '999000002',
        display: 'No information available about medication',
        fsn: 'No information available about medication (situation)',
        semanticTag: 'situation',
        inactive: false,
        parents: ['413350009'],
        findingSites: [],
      },
    });

    for (const code of ['787481004', '408350003', '999000001', '999000002']) {
      const issues = await validateTerminologyKnowledge({
        resourceType: 'MedicationStatement',
        medicationCodeableConcept: {
          coding: [{ system: 'http://snomed.info/sct', code }],
        },
      }, createStubPort(), 'R4', lookup);
      expect(issues).toEqual([]);
    }
  });

  it('still flags wrong SNOMED hierarchies and non-absent-medication situations on MedicationStatement and Medication', async () => {
    const lookup = createStubLookup({}, {
      '13645005': {
        code: '13645005',
        display: 'Chronic obstructive lung disease',
        fsn: 'Chronic obstructive lung disease (disorder)',
        semanticTag: 'disorder',
        inactive: false,
        parents: [],
        findingSites: [],
      },
      '386216000': {
        code: '386216000',
        display: 'Human papillomavirus deoxyribonucleic acid',
        fsn: 'Human papillomavirus deoxyribonucleic acid (observable entity)',
        semanticTag: 'observable entity',
        inactive: false,
        parents: [],
        findingSites: [],
      },
      '80146002': {
        code: '80146002',
        display: 'Excision of appendix',
        fsn: 'Excision of appendix (procedure)',
        semanticTag: 'procedure',
        inactive: false,
        parents: [],
        findingSites: [],
      },
      '716186003': {
        code: '716186003',
        display: 'No known allergy',
        fsn: 'No known allergy (situation)',
        semanticTag: 'situation',
        inactive: false,
        parents: ['413350009'],
        findingSites: [],
        findingContext: '1381510001',
      },
      '161419000': {
        code: '161419000',
        display: 'History of diabetes mellitus',
        fsn: 'History of diabetes mellitus (situation)',
        semanticTag: 'situation',
        inactive: false,
        parents: ['413350009'],
        findingSites: [],
      },
      '999000003': {
        code: '999000003',
        display: 'History of drug therapy',
        fsn: 'History of drug therapy (situation)',
        semanticTag: 'situation',
        inactive: false,
        parents: ['413350009'],
        findingSites: [],
      },
      '387517004': {
        code: '387517004',
        display: 'Paracetamol',
        fsn: 'Paracetamol (substance)',
        semanticTag: 'substance',
        inactive: false,
        parents: [],
        findingSites: [],
      },
    });

    for (const code of ['13645005', '386216000', '80146002', '716186003', '999000003']) {
      const issues = await validateTerminologyKnowledge({
        resourceType: 'MedicationStatement',
        medicationCodeableConcept: {
          coding: [{ system: 'http://snomed.info/sct', code }],
        },
      }, createStubPort(), 'R4', lookup);
      expect(issues.map(i => [i.severity, i.code])).toEqual([['error', 'tx-knowledge-sct-medication-wrong']]);
    }

    for (const code of ['161419000', '716186003', '999000003']) {
      const medIssues = await validateTerminologyKnowledge({
        resourceType: 'Medication',
        code: { coding: [{ system: 'http://snomed.info/sct', code }] },
      }, createStubPort(), 'R4', lookup);
      expect(medIssues.map(i => [i.severity, i.code])).toEqual([['error', 'tx-knowledge-sct-medication-wrong']]);
    }

    const substanceIssues = await validateTerminologyKnowledge({
      resourceType: 'MedicationStatement',
      medicationCodeableConcept: {
        coding: [{ system: 'http://snomed.info/sct', code: '387517004' }],
      },
    }, createStubPort(), 'R4', lookup);
    expect(substanceIssues.map(i => [i.severity, i.code])).toEqual([['information', 'tx-knowledge-sct-medication-substance']]);
  });
});
