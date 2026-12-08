import { describe, expect, it } from 'vitest';
import { QuestionnaireValidator } from '../questionnaire-validator';
import { withQuestionnaireLookup } from '../questionnaire-derivation-context';
import { ValueSetCache } from '../valueset-cache';

const BASE_URL = 'http://hl7.org/fhir/test/Questionnaire/q-base';

const BASE_QUESTIONNAIRE = {
  resourceType: 'Questionnaire',
  url: BASE_URL,
  status: 'active',
  item: [
    { linkId: 'a1', type: 'string', required: false, repeats: false },
    { linkId: 'a2', type: 'display' },
    {
      linkId: 'a3',
      type: 'group',
      repeats: true,
      item: [
        {
          linkId: 'b1',
          type: 'coding',
          required: true,
          repeats: false,
          answerOption: [
            { valueCoding: { system: 'http://example.org/cs', code: 'c1' } },
            { valueCoding: { system: 'http://example.org/cs', code: 'c2' } },
          ],
        },
        { linkId: 'b2', type: 'date', required: false, repeats: true },
        { linkId: 'b3', type: 'boolean', required: true, repeats: true },
      ],
    },
    { linkId: 'a4', type: 'integer', required: false, repeats: false, maxLength: 10 },
    { linkId: 'a5-text', type: 'text', required: false, repeats: false },
  ],
};

function derivationExtension(code: string) {
  return [{
    extension: [{
      url: 'http://hl7.org/fhir/StructureDefinition/questionnaire-derivationType',
      valueCoding: { system: 'http://hl7.org/fhir/questionnaire-derivationType', code },
    }],
  }];
}

describe('QuestionnaireValidator — derivedFrom validation', () => {
  const validator = new QuestionnaireValidator(new ValueSetCache());
  const lookup = (url: string) => (url === BASE_URL ? BASE_QUESTIONNAIRE : null);

  it('warns when the derivedFrom Questionnaire cannot be resolved', () => {
    const q = {
      resourceType: 'Questionnaire',
      status: 'draft',
      derivedFrom: ['http://example.org/Questionnaire/missing'],
    };
    const issues = validator.validateQuestionnaire(q, 'Questionnaire', 'R4', lookup);
    expect(issues).toEqual([
      expect.objectContaining({
        severity: 'warning',
        code: 'questionnaire-derivation-not-found',
        path: 'Questionnaire.derivedFrom[0]',
      }),
    ]);
  });

  it('warns when derivedFrom resolves but has no questionnaire-derivationType extension', () => {
    const q = {
      resourceType: 'Questionnaire',
      status: 'draft',
      derivedFrom: [BASE_URL],
    };
    const issues = validator.validateQuestionnaire(q, 'Questionnaire', 'R4', lookup);
    expect(issues).toEqual([
      expect.objectContaining({
        severity: 'warning',
        code: 'questionnaire-derivation-type-missing',
        path: 'Questionnaire.derivedFrom[0]',
      }),
    ]);
  });

  it('enforces compliesWith rules including rejecting extra linkIds', () => {
    const q = {
      resourceType: 'Questionnaire',
      status: 'active',
      derivedFrom: [BASE_URL],
      _derivedFrom: derivationExtension('compliesWith'),
      item: [
        { linkId: 'a1', type: 'integer', required: false, repeats: true },
        { linkId: 'a2', type: 'string' },
        {
          linkId: 'a3',
          type: 'group',
          repeats: true,
          item: [
            {
              linkId: 'b1',
              type: 'coding',
              required: false,
              repeats: true,
              answerOption: [
                { valueCoding: { system: 'http://example.org/cs', code: 'c1' } },
                { valueCoding: { system: 'http://example.org/cs', code: 'c3' } },
              ],
            },
            { linkId: 'b2', type: 'dateTime', required: true, repeats: true },
            { linkId: 'b3', type: 'text', required: false, repeats: false },
          ],
        },
        { linkId: 'a4', type: 'decimal', maxLength: 20 },
        { linkId: 'extra', type: 'time' },
      ],
    };

    const issues = withQuestionnaireLookup(lookup, () =>
      validator.validateAnyResource(q, undefined, {}, 'R5'),
    );
    const errors = issues.filter(i => i.severity === 'error');
    expect(errors.map(e => `${e.code}@${e.path}`)).toEqual([
      'questionnaire-derivation-type-incompatible@Questionnaire.item[0].type',
      'questionnaire-derivation-repeats-incompatible@Questionnaire.item[0].repeats',
      'questionnaire-derivation-type-incompatible@Questionnaire.item[1].type',
      'questionnaire-derivation-repeats-incompatible@Questionnaire.item[2].item[0].repeats',
      'questionnaire-derivation-required-incompatible@Questionnaire.item[2].item[0].required',
      'questionnaire-derivation-answer-option-invalid@Questionnaire.item[2].item[0].answerOption[1]',
      'questionnaire-derivation-type-incompatible@Questionnaire.item[2].item[1].type',
      'questionnaire-derivation-type-incompatible@Questionnaire.item[2].item[2].type',
      'questionnaire-derivation-required-incompatible@Questionnaire.item[2].item[2].required',
      'questionnaire-derivation-type-incompatible@Questionnaire.item[3].type',
      'questionnaire-derivation-maxlength-incompatible@Questionnaire.item[3].maxLength',
      'questionnaire-derivation-item-not-found@Questionnaire.item[4]',
    ]);
  });

  it('allows extra items under extends while enforcing compatibility on inherited items', () => {
    const q = {
      resourceType: 'Questionnaire',
      status: 'active',
      derivedFrom: [BASE_URL],
      _derivedFrom: derivationExtension('extends'),
      item: [
        { linkId: 'a5-text', type: 'string', required: true, repeats: false },
        { linkId: 'extra', type: 'time' },
      ],
    };

    const issues = validator.validateQuestionnaire(q, 'Questionnaire', 'R5', lookup);
    expect(issues).toEqual([]);
  });

  it('skips compliance checks for inspiredBy derivation', () => {
    const q = {
      resourceType: 'Questionnaire',
      status: 'active',
      derivedFrom: [BASE_URL],
      _derivedFrom: derivationExtension('inspiredBy'),
      item: [{ linkId: 'a1', type: 'integer', repeats: true }],
    };

    expect(validator.validateQuestionnaire(q, 'Questionnaire', 'R5', lookup)).toEqual([]);
  });

  it('validates contained Questionnaire derivedFrom inside a QuestionnaireResponse', () => {
    const qr = {
      resourceType: 'QuestionnaireResponse',
      status: 'completed',
      questionnaire: '#q-contained',
      contained: [{
        resourceType: 'Questionnaire',
        id: 'q-contained',
        status: 'draft',
        derivedFrom: ['http://example.org/Questionnaire/unknown'],
      }],
    };
    const issues = validator.validateAnyResource(qr, undefined, {}, 'R4');
    expect(issues).toContainEqual(expect.objectContaining({
      severity: 'warning',
      code: 'questionnaire-derivation-not-found',
      path: 'QuestionnaireResponse.contained[0].derivedFrom[0]',
    }));
  });
});
