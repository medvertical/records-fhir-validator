import { describe, expect, it } from 'vitest';
import { QuestionnaireValidator } from '../questionnaire-validator';
import { ValueSetCache } from '../valueset-cache';
import {
  collectQuestionnaireAnswerValueSets,
  prewarmQuestionnaireAnswerValueSets,
} from '../../questionnaire-valueset-prewarm';

describe('QuestionnaireValidator — coding hygiene, itemControl, and QR answer checks', () => {
  it('warns on missing Coding.system in QR answer even when linkId is not in Questionnaire', () => {
    const validator = new QuestionnaireValidator(new ValueSetCache());
    const q = {
      resourceType: 'Questionnaire',
      status: 'active',
      item: [{ linkId: 'other', type: 'string' }],
    };
    const qr = {
      resourceType: 'QuestionnaireResponse',
      status: 'completed',
      item: [{
        linkId: '1.1',
        answer: [{ valueCoding: { code: 'LA6560-2', display: 'Confused' } }],
      }],
    };
    const issues = validator.validateQuestionnaireResponse(qr, q);
    expect(issues).toContainEqual(expect.objectContaining({
      severity: 'error',
      code: 'not-found',
      path: 'QuestionnaireResponse',
    }));
    expect(issues).toContainEqual(expect.objectContaining({
      severity: 'warning',
      code: 'terminology-coding-missing-system',
      path: 'QuestionnaireResponse.item[0].answer[0].valueCoding',
    }));
  });

  it('emits both Coding and answerValueSet missing-system warnings when answerValueSet is bound', () => {
    const validator = new QuestionnaireValidator(new ValueSetCache());
    const q = {
      resourceType: 'Questionnaire',
      status: 'active',
      item: [{ linkId: 'q1', type: 'choice', answerValueSet: '#VSPHQ9' }],
    };
    const qr = {
      resourceType: 'QuestionnaireResponse',
      status: 'completed',
      item: [{
        linkId: 'q1',
        answer: [{ valueCoding: { code: 'Not-at-all', display: 'Not at all' } }],
      }],
    };
    const issues = validator.validateQuestionnaireResponse(qr, q);
    expect(issues.filter(i => i.severity === 'warning')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'terminology-coding-missing-system',
          path: 'QuestionnaireResponse.item[0].answer[0].valueCoding',
        }),
        expect.objectContaining({
          code: 'qr-coding-missing-system',
          path: 'QuestionnaireResponse.item[0].answer[0]',
        }),
      ]),
    );
  });

  it('checks Questionnaire itemControl ValueSet, missing Coding systems, and open-choice string matching Coding', () => {
    const validator = new QuestionnaireValidator(new ValueSetCache());
    const qr = {
      resourceType: 'QuestionnaireResponse',
      status: 'in-progress',
      questionnaire: '#q1',
      contained: [{
        resourceType: 'Questionnaire',
        id: 'q1',
        status: 'active',
        item: [{
          linkId: 'specimen-source',
          type: 'open-choice',
          extension: [{
            url: 'http://hl7.org/fhir/StructureDefinition/questionnaire-itemControl',
            valueCodeableConcept: { coding: [{ code: 'editableDropdown' }] },
          }],
          code: [{ code: 'specimen-source' }],
          answerOption: [
            { valueCoding: { code: 'B', display: 'Blood' } },
          ],
        }],
      }],
      item: [{
        linkId: 'specimen-source',
        answer: [{ valueString: 'Blood' }],
      }],
    };

    const issues = validator.validateAnyResource(qr, undefined, {}, 'R4');
    expect(issues.filter(i => i.severity === 'error')).toEqual([]);
    expect(issues).toEqual(expect.arrayContaining([
      expect.objectContaining({
        severity: 'warning',
        code: 'terminology-coding-missing-system',
        path: 'QuestionnaireResponse.contained[0].item[0].extension[0].valueCodeableConcept.coding[0]',
      }),
      expect.objectContaining({
        severity: 'warning',
        code: 'terminology-binding-extensible',
        path: 'QuestionnaireResponse.contained[0].item[0].extension[0].valueCodeableConcept',
      }),
      expect.objectContaining({
        severity: 'warning',
        code: 'terminology-coding-missing-system',
        path: 'QuestionnaireResponse.contained[0].item[0].code[0]',
      }),
      expect.objectContaining({
        severity: 'warning',
        code: 'terminology-coding-missing-system',
        path: 'QuestionnaireResponse.contained[0].item[0].answerOption[0].valueCoding',
      }),
      expect.objectContaining({
        severity: 'warning',
        code: 'qr-open-choice-string-matches-coding',
        path: 'QuestionnaireResponse.item[0].answer[0]',
      }),
    ]));
  });

  it('accepts valid questionnaire-itemControl codes without binding warnings', () => {
    const validator = new QuestionnaireValidator(new ValueSetCache());
    const q = {
      resourceType: 'Questionnaire',
      status: 'active',
      item: [{
        linkId: 'q1',
        type: 'string',
        extension: [{
          url: 'http://hl7.org/fhir/StructureDefinition/questionnaire-itemControl',
          valueCodeableConcept: {
            coding: [{ system: 'http://hl7.org/fhir/questionnaire-item-control', code: 'drop-down' }],
          },
        }],
      }],
    };
    expect(validator.validateQuestionnaire(q)).toEqual([]);
  });

  it('warns when an external answerValueSet was confirmed missing during prewarm', async () => {
    const cache = new ValueSetCache();
    const validator = new QuestionnaireValidator(cache);
    const q = {
      resourceType: 'Questionnaire',
      status: 'active',
      item: [{ linkId: 'q1', type: 'choice', answerValueSet: 'http://example.org/missing-vs' }],
    };
    await prewarmQuestionnaireAnswerValueSets(q, async () => undefined, cache, 'R4');
    const qr = {
      resourceType: 'QuestionnaireResponse',
      status: 'completed',
      item: [{ linkId: 'q1', answer: [{ valueCoding: { system: 'urn:iso:std:iso:3166', code: 'AU' } }] }],
    };
    expect(validator.validateQuestionnaireResponse(qr, q)).toEqual([
      expect.objectContaining({
        severity: 'warning',
        code: 'qr-answer-valueset-not-found',
        path: 'QuestionnaireResponse.item[0].answer[0]',
      }),
    ]);
  });

  it('validates valueReference URL syntax, valid FHIR resource types, and questionnaire-referenceResource', () => {
    const validator = new QuestionnaireValidator(new ValueSetCache());
    const q = {
      resourceType: 'Questionnaire',
      status: 'active',
      item: [{
        linkId: 'q1',
        type: 'reference',
        repeats: true,
        extension: [
          { url: 'http://hl7.org/fhir/StructureDefinition/questionnaire-referenceResource', valueCode: 'Patient' },
          { url: 'http://hl7.org/fhir/StructureDefinition/questionnaire-referenceResource', valueCode: 'Practitioner' },
        ],
      }],
    };
    const qr = {
      resourceType: 'QuestionnaireResponse',
      status: 'completed',
      item: [{
        linkId: 'q1',
        answer: [
          { valueReference: { reference: 'Patient/1' } },
          { valueReference: { reference: 'Organization/1' } },
          { valueReference: { reference: 'https://example.org/Chicken/1' } },
          { valueReference: { reference: 'ht sdtps://example.org/Chicken/1' } },
        ],
      }],
    };
    const issues = validator.validateQuestionnaireResponse(qr, q);
    expect(issues.map(i => `${i.code}@${i.path}`)).toEqual([
      'qr-reference-disallowed-type@QuestionnaireResponse.item[0].answer[1].value.ofType(Reference)',
      'qr-reference-invalid-type@QuestionnaireResponse.item[0].answer[2].value.ofType(Reference)',
      'qr-reference-invalid-url@QuestionnaireResponse.item[0].answer[3].value.ofType(Reference)',
      'qr-reference-invalid-type@QuestionnaireResponse.item[0].answer[3].value.ofType(Reference)',
    ]);
  });

  it('validates valueUri urn:uuid lowercase RFC 4122 format', () => {
    const validator = new QuestionnaireValidator(new ValueSetCache());
    const q = {
      resourceType: 'Questionnaire',
      status: 'active',
      item: [{ linkId: 'q1', type: 'url', repeats: true }],
    };
    const qr = {
      resourceType: 'QuestionnaireResponse',
      status: 'completed',
      item: [{
        linkId: 'q1',
        answer: [
          { valueUri: 'https://example.org/Patient/1' },
          { valueUri: 'urn:uuid:c757873d-ec9a-4326-a141-556f43239520' },
          { valueUri: 'urn:uuid:c757873d-ec9a-4326-a141-556f43239520asdf' },
        ],
      }],
    };
    expect(validator.validateQuestionnaireResponse(qr, q)).toEqual([
      expect.objectContaining({
        severity: 'error',
        code: 'qr-uri-invalid-uuid',
        path: 'QuestionnaireResponse.item[0].answer[2].value.ofType(uri)',
      }),
    ]);
  });

  it('validates questionnaire-unitValueSet and prewarms its canonical URL', () => {
    const cache = new ValueSetCache();
    cache.setValueSetFile('http://hl7.org/fhir/ValueSet/jurisdiction', {
      resourceType: 'ValueSet',
      url: 'http://hl7.org/fhir/ValueSet/jurisdiction',
      compose: { include: [{ system: 'urn:iso:std:iso:3166' }] },
    });
    const validator = new QuestionnaireValidator(cache);
    const q = {
      resourceType: 'Questionnaire',
      status: 'active',
      item: [{
        linkId: 'q1',
        type: 'quantity',
        repeats: true,
        extension: [{
          url: 'http://hl7.org/fhir/StructureDefinition/questionnaire-unitValueSet',
          valueCanonical: 'http://hl7.org/fhir/ValueSet/jurisdiction',
        }],
      }],
    };
    expect(collectQuestionnaireAnswerValueSets(q)).toEqual(['http://hl7.org/fhir/ValueSet/jurisdiction']);

    const qr = {
      resourceType: 'QuestionnaireResponse',
      status: 'completed',
      item: [{
        linkId: 'q1',
        answer: [
          { valueQuantity: { value: 10, system: 'urn:iso:std:iso:3166', code: 'AU' } },
          { valueQuantity: { value: 10, unit: 'kilometer', system: 'http://unitsofmeasure.org' } },
          { valueQuantity: { value: 10, unit: 'kilometer', system: 'http://unitsofmeasure.org', code: 'km' } },
        ],
      }],
    };
    const issues = validator.validateQuestionnaireResponse(qr, q);
    expect(issues).toHaveLength(2);
    expect(issues.every(i => i.severity === 'error' && i.code === 'invariant')).toBe(true);
  });

  it('warns on nested Questionnaire item.enableWhen[].answerCoding without a system (Fix #74a)', () => {
    const validator = new QuestionnaireValidator(new ValueSetCache());
    const q = {
      resourceType: 'Questionnaire',
      status: 'active',
      item: [{
        linkId: 'outer',
        type: 'group',
        item: [{
          linkId: 'inner',
          type: 'boolean',
          enableWhen: [{
            question: 'gate',
            operator: '=',
            answerCoding: { code: 'yes' },
          }],
        }],
      }],
    };

    const issues = validator.validateAnyResource(q, undefined, {}, 'R4');
    expect(issues).toContainEqual(expect.objectContaining({
      severity: 'warning',
      code: 'terminology-coding-missing-system',
      path: 'Questionnaire.item[0].item[0].enableWhen[0].answerCoding',
    }));
  });
});
