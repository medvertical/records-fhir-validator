import { describe, expect, it } from 'vitest';
import { compileSafeRegex, isSafeRegexPattern, testSafeRegex } from '../safe-regex.js';
import { checkFhirpathSandbox } from '../../validators/fhirpath-sandbox.js';
import { validateQuestionnaireSdcConstraints } from '../../validators/questionnaire-sdc-validator.js';
import { validateQuestionnaireSdcExpressions } from '../../validators/questionnaire-sdc-expressions.js';
import type { QuestionnaireItem } from '../../validators/terminology-api-client.js';

describe('safe-regex & ReDoS guards', () => {
  it('accepts safe linear-time FHIR patterns and rejects ReDoS shapes', () => {
    expect(isSafeRegexPattern('^[A-Z]{2}[0-9]{6}$')).toBe(true);
    expect(isSafeRegexPattern('pat-[0-9]+')).toBe(true);
    expect(isSafeRegexPattern('^DocumentReference\\.content\\[\\d+\\]\\.format$')).toBe(true);
    expect(isSafeRegexPattern('http://example\\.org/fhir/($|\\s)')).toBe(true);
    expect(isSafeRegexPattern('^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$')).toBe(true);
    expect(isSafeRegexPattern('^\\d+\\.\\d+\\.\\d+$')).toBe(true);
    expect(isSafeRegexPattern('^[0-9]+-[0-9]+-[0-9]+$')).toBe(true);

    expect(isSafeRegexPattern('(a+)+$')).toBe(false);
    expect(isSafeRegexPattern('([a-z]+)*')).toBe(false);
    expect(isSafeRegexPattern('(a|a)+')).toBe(false);
    expect(isSafeRegexPattern('(a)\\1+')).toBe(false);
    expect(isSafeRegexPattern('.*a.*b.*c')).toBe(false);
    expect(isSafeRegexPattern('[^@]+@?[^@]+@?[^@]+')).toBe(false);
    expect(isSafeRegexPattern('a'.repeat(1025))).toBe(false);
    expect(compileSafeRegex('(a+)+$')).toBeNull();
    expect(testSafeRegex('^[a-z]+$', 'a'.repeat(9000))).toBeNull();
  });

  it('rejects unsafe regex literals inside FHIRPath matches() and replaceMatches()', () => {
    expect(checkFhirpathSandbox("name.family.matches('^[A-Za-z-]+$')").ok).toBe(true);
    expect(checkFhirpathSandbox("name.family.matches('(a+)+$')").ok).toBe(false);
    expect(checkFhirpathSandbox("name.family.replaceMatches('(a|a)+', 'x')").ok).toBe(false);
  });

  it('flags catastrophic Questionnaire regexes as unevaluable without hanging or echoing PHI', () => {
    const start = Date.now();
    const questionMap = new Map<string, QuestionnaireItem>([
      ['secret', {
        linkId: 'secret',
        type: 'string',
        extension: [
          { url: 'http://hl7.org/fhir/StructureDefinition/regex', valueString: '(a+)+$' },
        ],
      }],
    ]);
    const issues = validateQuestionnaireSdcConstraints(
      [{
        linkId: 'secret',
        answer: [{ valueString: 'SSN-123-45-6789-aaaaaaaaaaaaaaaaaaaaaaaaaaaa!' }],
      }],
      questionMap,
      'QuestionnaireResponse.item',
    );
    expect(Date.now() - start).toBeLessThan(200);
    expect(issues).toHaveLength(1);
    expect(issues[0].code).toBe('questionnaire-sdc-regex-unevaluable');
    expect(issues[0].message).not.toContain('SSN-123-45-6789');
  });

  it('does not echo raw clinical answers in minLength, maxLength, or regex failures', () => {
    const questionMap = new Map<string, QuestionnaireItem>([
      ['notes', {
        linkId: 'notes',
        type: 'string',
        maxLength: 5,
        extension: [
          { url: 'http://hl7.org/fhir/StructureDefinition/minLength', valueInteger: 40 },
          { url: 'http://hl7.org/fhir/StructureDefinition/regex', valueString: '^[0-9]+$' },
        ],
      }],
    ]);
    const issues = validateQuestionnaireSdcConstraints(
      [{
        linkId: 'notes',
        answer: [{ valueString: 'PATIENT-PHI-SECRET' }],
      }],
      questionMap,
      'QuestionnaireResponse.item',
    );
    expect(issues.map(i => i.code)).toEqual([
      'questionnaire-sdc-minlength',
      'questionnaire-sdc-maxlength',
      'questionnaire-sdc-regex',
    ]);
    for (const issue of issues) {
      expect(issue.message).not.toContain('PATIENT-PHI-SECRET');
    }
  });

  it('evaluates SDC variable expressions using repeat(item) without incomplete warnings', () => {
    const questionnaire = {
      resourceType: 'Questionnaire',
      extension: [{
        url: 'http://hl7.org/fhir/StructureDefinition/variable',
        valueExpression: {
          name: 'age',
          language: 'text/fhirpath',
          expression: "repeat(item).where(linkId='age-item').answer.value",
        },
      }],
    };
    const questionMap = new Map<string, QuestionnaireItem>([
      ['root', { linkId: 'root', type: 'group' }],
      ['gated', {
        linkId: 'gated',
        type: 'group',
        extension: [{
          url: 'http://hl7.org/fhir/uv/sdc/StructureDefinition/sdc-questionnaire-enableWhenExpression',
          valueExpression: { language: 'text/fhirpath', expression: '%age.exists()' },
        }],
      }],
      ['age-item', { linkId: 'age-item', type: 'integer' }],
    ]);
    const response = {
      resourceType: 'QuestionnaireResponse',
      status: 'in-progress',
      item: [{
        linkId: 'root',
        item: [
          { linkId: 'gated' },
          { linkId: 'age-item', answer: [{ valueInteger: 57 }] },
        ],
      }],
    };

    const issues = validateQuestionnaireSdcExpressions({ response, questionnaire, questionMap });
    expect(issues).toEqual([]);
  });
});
