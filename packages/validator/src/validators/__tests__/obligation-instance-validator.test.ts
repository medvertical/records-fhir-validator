import { describe, expect, it } from 'vitest';
import type { StructureDefinition } from '../../core/structure-definition-types.js';
import {
  analyzeProfileArt10Compatibility,
  extractElementObligations,
  validateInstanceObligations,
} from '../obligation-instance-validator.js';

const CONDITION_EU_EPS_OBL: StructureDefinition = {
  resourceType: 'StructureDefinition',
  url: 'http://hl7.eu/fhir/eps/StructureDefinition/condition-obl-eu-eps',
  name: 'ConditionOblEuEps',
  status: 'active',
  kind: 'resource',
  abstract: false,
  type: 'Condition',
  fhirVersion: '4.0.1',
  snapshot: {
    element: [
      { id: 'Condition', path: 'Condition', min: 0, max: '*' },
      {
        id: 'Condition.code',
        path: 'Condition.code',
        min: 0,
        max: '1',
        binding: {
          strength: 'preferred',
          valueSet: 'http://hl7.eu/fhir/eps/ValueSet/eHDSIIllnessesandDisorders',
        },
        extension: [
          {
            url: 'http://hl7.org/fhir/tools/StructureDefinition/obligation',
            extension: [
              { url: 'code', valueCode: 'SHALL:populate' },
              { url: 'actor', valueCanonical: 'http://hl7.eu/fhir/eps/ActorDefinition/actor-creator-eu-eps' },
            ],
          },
          {
            url: 'http://hl7.org/fhir/StructureDefinition/obligation',
            extension: [
              { url: 'code', valueCode: 'SHALL:handle' },
              { url: 'actor', valueCanonical: 'http://hl7.eu/fhir/eps/ActorDefinition/actor-consumer-eu-eps' },
            ],
          },
        ],
      },
      {
        id: 'Condition.onset[x]',
        path: 'Condition.onset[x]',
        min: 0,
        max: '1',
        extension: [
          {
            url: 'http://hl7.org/fhir/tools/StructureDefinition/obligation',
            extension: [
              { url: 'code', valueCode: 'SHALL:able-to-populate' },
              { url: 'actor', valueCanonical: 'http://hl7.eu/fhir/eps/ActorDefinition/actor-creator-eu-eps' },
            ],
          },
        ],
      },
      {
        id: 'Condition.code.coding',
        path: 'Condition.code.coding',
        min: 0,
        max: '*',
        slicing: { rules: 'open' },
      },
    ],
  },
};

describe('obligation-instance-validator', () => {
  it('extracts obligations from both hl7.org/fhir and hl7.org/fhir/tools extension URLs with actors', () => {
    const codeElement = CONDITION_EU_EPS_OBL.snapshot!.element[1]!;
    const parsed = extractElementObligations(codeElement);
    expect(parsed).toEqual([
      {
        code: 'SHALL:populate',
        actors: ['http://hl7.eu/fhir/eps/ActorDefinition/actor-creator-eu-eps'],
        sourceExtensionUrl: 'http://hl7.org/fhir/tools/StructureDefinition/obligation',
      },
      {
        code: 'SHALL:handle',
        actors: ['http://hl7.eu/fhir/eps/ActorDefinition/actor-consumer-eu-eps'],
        sourceExtensionUrl: 'http://hl7.org/fhir/StructureDefinition/obligation',
      },
    ]);
  });

  it('flags missing SHALL:populate elements in producer mode while separating consumer mode', () => {
    const missingCodeCondition = {
      resourceType: 'Condition',
      id: 'c-1',
      subject: { reference: 'Patient/p-1' },
    };

    const producerIssues = validateInstanceObligations({
      resource: missingCodeCondition,
      structureDef: CONDITION_EU_EPS_OBL,
      actorMode: 'producer',
    });
    expect(producerIssues.map(i => i.path)).toEqual(['Condition.code', 'Condition.onset[x]']);
    expect(producerIssues[0]?.message).toContain('SHALL:populate');
    expect(producerIssues[0]?.message).toContain('actor-creator-eu-eps');

    const consumerIssues = validateInstanceObligations({
      resource: missingCodeCondition,
      structureDef: CONDITION_EU_EPS_OBL,
      actorMode: 'consumer',
    });
    expect(consumerIssues.map(i => i.path)).toEqual(['Condition.code']);
    expect(consumerIssues[0]?.message).toContain('SHALL:handle');

    const populated = {
      ...missingCodeCondition,
      code: { coding: [{ system: 'http://snomed.info/sct', code: '38341003' }] },
      onsetDateTime: '2026-01-01',
    };
    expect(validateInstanceObligations({
      resource: populated,
      structureDef: CONDITION_EU_EPS_OBL,
      actorMode: 'producer',
    })).toHaveLength(0);
  });

  it('detects EEHRxF Art. 10 closed-slicing blockers and conflicting required bindings on national profiles', () => {
    const closedNationalProfile: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'https://national.example/StructureDefinition/ClosedCondition',
      name: 'ClosedCondition',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'Condition',
      fhirVersion: '4.0.1',
      snapshot: {
        element: [
          { id: 'Condition', path: 'Condition', min: 0, max: '*' },
          {
            id: 'Condition.code',
            path: 'Condition.code',
            min: 1,
            max: '1',
            binding: {
              strength: 'required',
              valueSet: 'https://national.example/ValueSet/icd10-national-only',
            },
          },
          {
            id: 'Condition.code.coding',
            path: 'Condition.code.coding',
            min: 1,
            max: '*',
            slicing: { rules: 'closed' },
          },
        ],
      },
    };

    const result = analyzeProfileArt10Compatibility(CONDITION_EU_EPS_OBL, closedNationalProfile);
    expect(result.compatible).toBe(false);
    expect(result.closedSlicingBlockers).toHaveLength(1);
    expect(result.closedSlicingBlockers[0]?.path).toBe('Condition.code.coding');
    expect(result.bindingConflicts).toHaveLength(1);
    expect(result.bindingConflicts[0]?.path).toBe('Condition.code');
  });
});
