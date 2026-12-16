import { describe, expect, it } from 'vitest';
import { QuestionnaireValidator } from '../questionnaire-validator';
import { ValueSetCache } from '../valueset-cache';

const validator = new QuestionnaireValidator(new ValueSetCache());

describe('QuestionnaireValidator — enableWhen & scoping', () => {
  const simpleQuestionnaire = {
    resourceType: 'Questionnaire',
    url: 'http://example.org/Questionnaire/enable-when-simple',
    status: 'draft',
    item: [
      { linkId: 'condition', text: 'condition', type: 'boolean', required: true, repeats: false },
      {
        linkId: 'enable-when',
        text: 'enable when condition true',
        type: 'boolean',
        enableWhen: [{ question: 'condition', operator: '=', answerBoolean: true }],
        required: true,
        repeats: false,
      },
    ],
  };

  it('rejects answers on items disabled by enableWhen and allows them when enabled', () => {
    const disabledAnswered = {
      resourceType: 'QuestionnaireResponse',
      questionnaire: simpleQuestionnaire.url,
      status: 'completed',
      item: [
        { linkId: 'condition', answer: [{ valueBoolean: false }] },
        { linkId: 'enable-when', answer: [{ valueBoolean: false }] },
      ],
    };
    expect(validator.validateQuestionnaireResponse(disabledAnswered, simpleQuestionnaire)).toEqual([
      expect.objectContaining({
        code: 'qr-enablewhen-not-enabled',
        path: 'QuestionnaireResponse.item[1]',
        severity: 'error',
      }),
    ]);

    const enabledAnswered = {
      resourceType: 'QuestionnaireResponse',
      questionnaire: simpleQuestionnaire.url,
      status: 'completed',
      item: [
        { linkId: 'condition', answer: [{ valueBoolean: true }] },
        { linkId: 'enable-when', answer: [{ valueBoolean: false }] },
      ],
    };
    expect(validator.validateQuestionnaireResponse(enabledAnswered, simpleQuestionnaire)).toEqual([]);
  });

  it('scopes enableWhen and required child checks per repeating group instance', () => {
    const nestedQuestionnaire = {
      resourceType: 'Questionnaire',
      url: 'http://example.org/Questionnaire/enable-when-nested',
      status: 'draft',
      item: [{
        linkId: 'group',
        text: 'group',
        type: 'group',
        repeats: true,
        item: simpleQuestionnaire.item,
      }],
    };
    const response = {
      resourceType: 'QuestionnaireResponse',
      questionnaire: nestedQuestionnaire.url,
      status: 'completed',
      item: [
        // group[0]: enabled and answered -> valid
        { linkId: 'group', item: [{ linkId: 'condition', answer: [{ valueBoolean: true }] }, { linkId: 'enable-when', answer: [{ valueBoolean: false }] }] },
        // group[1]: disabled and answered -> qr-enablewhen-not-enabled at item[1].item[1]
        { linkId: 'group', item: [{ linkId: 'condition', answer: [{ valueBoolean: false }] }, { linkId: 'enable-when', answer: [{ valueBoolean: false }] }] },
        // group[2]: enabled and missing required child -> required at item[2]
        { linkId: 'group', item: [{ linkId: 'condition', answer: [{ valueBoolean: true }] }] },
        // group[3]: disabled and absent -> valid (not required when disabled)
        { linkId: 'group', item: [{ linkId: 'condition', answer: [{ valueBoolean: false }] }] },
      ],
    };

    const issues = validator.validateQuestionnaireResponse(response, nestedQuestionnaire);
    expect(issues.map(issue => [issue.code, issue.path, issue.severity])).toEqual([
      ['qr-enablewhen-not-enabled', 'QuestionnaireResponse.item[1].item[1]', 'error'],
      ['required', 'QuestionnaireResponse.item[2]', 'error'],
    ]);
  });

  it('evaluates fiphr-ext-questionnaire-enablewhen relative to QuestionnaireResponse', () => {
    const fiphrQuestionnaire = {
      resourceType: 'Questionnaire',
      url: 'http://example.org/Questionnaire/fiphr-enablewhen',
      status: 'draft',
      item: [
        { linkId: 'condition', text: 'condition', type: 'boolean', required: true },
        {
          linkId: 'enable-when',
          text: 'enable when condition true',
          type: 'boolean',
          required: true,
          extension: [{
            url: 'http://phr.kanta.fi/StructureDefinition/fiphr-ext-questionnaire-enablewhen',
            valueString: "QuestionnaireResponse.descendants().where(linkId='condition').answer.value.ofType(boolean)",
          }],
        },
      ],
    };

    const failResponse = {
      resourceType: 'QuestionnaireResponse',
      questionnaire: fiphrQuestionnaire.url,
      status: 'completed',
      item: [
        { linkId: 'condition', answer: [{ valueBoolean: false }] },
        { linkId: 'enable-when', answer: [{ valueBoolean: false }] },
      ],
    };
    expect(validator.validateQuestionnaireResponse(failResponse, fiphrQuestionnaire)).toEqual([
      expect.objectContaining({
        code: 'qr-enablewhen-not-enabled',
        path: 'QuestionnaireResponse.item[1]',
        severity: 'error',
      }),
    ]);

    const passResponse = {
      resourceType: 'QuestionnaireResponse',
      questionnaire: fiphrQuestionnaire.url,
      status: 'completed',
      item: [
        { linkId: 'condition', answer: [{ valueBoolean: true }] },
        { linkId: 'enable-when', answer: [{ valueBoolean: false }] },
      ],
    };
    expect(validator.validateQuestionnaireResponse(passResponse, fiphrQuestionnaire)).toEqual([]);
  });
});
