import type { ValidationIssue } from '@records-fhir/validation-types';
import { createValidationIssue } from '../issues/index.js';
import { compileSafeRegex, MAX_SAFE_REGEX_INPUT_LENGTH } from '../utils/safe-regex.js';
import { visitQuestionnaireResponseItems } from './questionnaire-quantity-answer.js';
import type { QuestionnaireItem, QuestionnaireResponseAnswer, QuestionnaireResponseItem } from './terminology-api-client.js';

export function validateQuestionnaireSdcConstraints(
    items: unknown[],
    questionMap: Map<string, QuestionnaireItem>,
    basePath: string,
): ValidationIssue[] {
    const issues: ValidationIssue[] = [];
    visitQuestionnaireResponseItems(items, basePath, (item, path) => {
        const question = item.linkId ? questionMap.get(item.linkId) : undefined;

        if (question) {
            issues.push(...validateItemLevelSdcConstraints(item, question, path));

            if (Array.isArray(item.answer)) {
                for (let ai = 0; ai < item.answer.length; ai++) {
                    issues.push(...validateAnswerAgainstExtensions(
                        item.answer[ai],
                        question,
                        `${path}.answer[${ai}]`,
                    ));
                }
            }
        }

    });

    return issues;
}

function validateItemLevelSdcConstraints(
    item: QuestionnaireResponseItem,
    question: QuestionnaireItem,
    itemPath: string,
): ValidationIssue[] {
    const issues: ValidationIssue[] = [];
    const qExt = question.extension;
    const answerCount = Array.isArray(item.answer) ? item.answer.length : 0;

    if (Array.isArray(qExt)) {
        for (const ext of qExt) {
            if (ext?.url === 'http://hl7.org/fhir/StructureDefinition/questionnaire-maxOccurs') {
                const max = ext.valueInteger as number | undefined;
                if (typeof max === 'number' && answerCount > max) {
                    issues.push(createValidationIssue({
                        code: 'questionnaire-sdc-maxoccurs',
                        path: itemPath,
                        resourceType: 'QuestionnaireResponse',
                        customMessage: `The maximum number of answers is ${max} but this has ${answerCount} answers`,
                        severityOverride: 'error',
                    }));
                }
            }
            if (ext?.url === 'http://hl7.org/fhir/StructureDefinition/questionnaire-minOccurs') {
                const min = ext.valueInteger as number | undefined;
                if (typeof min === 'number' && answerCount < min) {
                    issues.push(createValidationIssue({
                        code: 'questionnaire-sdc-minoccurs',
                        path: itemPath,
                        resourceType: 'QuestionnaireResponse',
                        customMessage: `The minimum number of answers is ${min} but this has ${answerCount} answers`,
                        severityOverride: 'error',
                    }));
                }
            }
        }
    }

    issues.push(...validateTextAnswerConstraints(item, question, itemPath, qExt));
    issues.push(...validateMaxDecimalPlaces(item, itemPath, qExt));

    return issues;
}

function validateTextAnswerConstraints(
    item: QuestionnaireResponseItem,
    question: QuestionnaireItem,
    itemPath: string,
    qExt: Array<Record<string, unknown>> | undefined,
): ValidationIssue[] {
    const issues: ValidationIssue[] = [];
    if (!Array.isArray(item.answer)) return issues;

    const minLen = getExtensionInteger(qExt, 'http://hl7.org/fhir/StructureDefinition/minLength');
    const maxLen = question.maxLength;
    const regex = getExtensionString(qExt, 'http://hl7.org/fhir/StructureDefinition/regex');
    const entryFmt = getExtensionString(qExt, 'http://hl7.org/fhir/StructureDefinition/entryFormat');

    for (let ai = 0; ai < item.answer.length; ai++) {
        const strVal = item.answer[ai].valueString ?? item.answer[ai].valueUri;
        if (strVal === undefined) continue;
        const answerPath = `${itemPath}.answer[${ai}].value`;

        if (typeof minLen === 'number' && strVal.length < minLen) {
            issues.push(createValidationIssue({
                code: 'questionnaire-sdc-minlength',
                path: answerPath,
                resourceType: 'QuestionnaireResponse',
                customMessage: `The answer is shorter than the required minimum length of ${minLen}`,
                severityOverride: 'error',
            }));
        }
        if (typeof maxLen === 'number' && strVal.length > maxLen) {
            issues.push(createValidationIssue({
                code: 'questionnaire-sdc-maxlength',
                path: answerPath,
                resourceType: 'QuestionnaireResponse',
                customMessage: `The answer is longer than the allowed maximum length of ${maxLen}`,
                severityOverride: 'error',
            }));
        }
        if (regex) {
            issues.push(...validateRegexAnswer(strVal, regex, entryFmt, answerPath));
        }
        if (question.type === 'string' && item.answer[ai].valueString !== undefined && /[\r\n]/.test(strVal)) {
            issues.push(createValidationIssue({
                code: 'questionnaire-sdc-string-newline',
                path: answerPath,
                resourceType: 'QuestionnaireResponse',
                customMessage: 'The answer should not contain new line characters',
                severityOverride: 'warning',
            }));
        }
    }

    return issues;
}

function validateRegexAnswer(
    value: string,
    regex: string,
    entryFormat: string | undefined,
    answerPath: string,
): ValidationIssue[] {
    const compiled = value.length <= MAX_SAFE_REGEX_INPUT_LENGTH ? compileSafeRegex(regex) : null;
    if (!compiled) {
        // A regex the questionnaire author wrote wrong or that exceeds safety bounds
        // must not silently turn into "the answer is fine" — the constraint was not applied.
        return [createValidationIssue({
            code: 'questionnaire-sdc-regex-unevaluable',
            path: answerPath,
            resourceType: 'QuestionnaireResponse',
            customMessage: `The answer could not be checked because the questionnaire's regex constraint '${regex}' is invalid or unsafe to evaluate`,
            severityOverride: 'warning',
        })];
    }
    if (compiled.test(value)) return [];
    const hint = entryFormat ? ` '${entryFormat}'` : '';
    return [createValidationIssue({
        code: 'questionnaire-sdc-regex',
        path: answerPath,
        resourceType: 'QuestionnaireResponse',
        customMessage: `The answer does not conform to the expected format${hint} (regex '${regex}')`,
        severityOverride: 'error',
    })];
}

function validateMaxDecimalPlaces(
    item: QuestionnaireResponseItem,
    itemPath: string,
    qExt: Array<Record<string, unknown>> | undefined,
): ValidationIssue[] {
    const issues: ValidationIssue[] = [];
    const maxDp = getExtensionInteger(qExt, 'http://hl7.org/fhir/StructureDefinition/maxDecimalPlaces');
    if (typeof maxDp !== 'number' || !Array.isArray(item.answer)) return issues;

    for (let ai = 0; ai < item.answer.length; ai++) {
        const decimalCandidate = getDecimalPlacesCandidate(item.answer[ai]);
        if (decimalCandidate === undefined) continue;
        const decimalText = String(decimalCandidate);
        const actualDp = countDecimalPlaces(decimalText);
        if (actualDp > maxDp) {
            issues.push(createValidationIssue({
                code: 'questionnaire-sdc-maxdecimalplaces',
                path: `${itemPath}.answer[${ai}].value`,
                resourceType: 'QuestionnaireResponse',
                customMessage: `The decimal value has ${actualDp} decimal places (limit = ${maxDp})`,
                severityOverride: 'error',
            }));
        }
    }

    return issues;
}

function countDecimalPlaces(decimalText: string): number {
    const trimmed = decimalText.trim();
    const match = /^[-+]?\d+(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(trimmed);
    if (!match) {
        const dotIdx = trimmed.indexOf('.');
        return dotIdx < 0 ? 0 : trimmed.length - dotIdx - 1;
    }
    const fracLen = match[1]?.length ?? 0;
    const exponent = match[2] ? Number.parseInt(match[2], 10) : 0;
    return Math.max(0, fracLen - exponent);
}

function getDecimalPlacesCandidate(answer: QuestionnaireResponseAnswer): number | string | undefined {
    if (answer.valueDecimal !== undefined) return answer.valueDecimal;
    if (answer.valueQuantity?.value !== undefined) return answer.valueQuantity.value;
    return undefined;
}

function getExtensionInteger(
    extensions: Array<Record<string, unknown>> | undefined,
    url: string,
): number | undefined {
    if (!Array.isArray(extensions)) return undefined;
    const ext = extensions.find(e => e?.url === url);
    return typeof ext?.valueInteger === 'number' ? ext.valueInteger : undefined;
}

function getExtensionString(
    extensions: Array<Record<string, unknown>> | undefined,
    url: string,
): string | undefined {
    if (!Array.isArray(extensions)) return undefined;
    const ext = extensions.find(e => e?.url === url);
    return typeof ext?.valueString === 'string' ? ext.valueString : undefined;
}

function validateAnswerAgainstExtensions(
    answer: QuestionnaireResponseAnswer,
    question: QuestionnaireItem,
    answerPath: string,
): ValidationIssue[] {
    const issues: ValidationIssue[] = [];
    const extensions = question.extension;
    if (!Array.isArray(extensions) || extensions.length === 0) return issues;

    const minUrl = 'http://hl7.org/fhir/StructureDefinition/minValue';
    const maxUrl = 'http://hl7.org/fhir/StructureDefinition/maxValue';

    for (const ext of extensions) {
        if (ext?.url !== minUrl && ext?.url !== maxUrl) continue;

        const boundValue = extractExtensionValue(ext);
        if (boundValue === null) continue;

        const actual = extractAnswerValueForCompare(answer);
        if (actual === null) continue;
        if (!areComparableQuantityUnits(actual, boundValue)) continue;

        const cmp = compareOrdinalValues(actual.value, boundValue.value);
        if (cmp === null) continue;

        if (ext.url === minUrl && cmp < 0) {
            issues.push(createValidationIssue({
                code: 'questionnaire-sdc-minvalue',
                path: answerPath,
                resourceType: 'QuestionnaireResponse',
                customMessage: `The ${actual.type} value is less than the allowed minimum of ${boundValue.value}`,
                severityOverride: 'error',
            }));
        } else if (ext.url === maxUrl && cmp > 0) {
            issues.push(createValidationIssue({
                code: 'questionnaire-sdc-maxvalue',
                path: answerPath,
                resourceType: 'QuestionnaireResponse',
                customMessage: `The ${actual.type} value is greater than the allowed maximum of ${boundValue.value}`,
                severityOverride: 'error',
            }));
        }
    }

    return issues;
}

type ComparableAnswerValue = { type: string; value: unknown; unit?: string };

function readQuantityComparable(raw: unknown): ComparableAnswerValue | null {
    if (!raw || typeof raw !== 'object') return null;
    const quantity = raw as { value?: unknown; code?: unknown; unit?: unknown };
    if (quantity.value === undefined) return null;
    const unit = typeof quantity.code === 'string'
        ? quantity.code
        : typeof quantity.unit === 'string'
            ? quantity.unit
            : undefined;
    return { type: 'quantity', value: quantity.value, ...(unit ? { unit } : {}) };
}

function areComparableQuantityUnits(a: ComparableAnswerValue, b: ComparableAnswerValue): boolean {
    if (a.type !== 'quantity' || b.type !== 'quantity') return true;
    if (!a.unit || !b.unit) return true;
    return a.unit.trim().toLowerCase() === b.unit.trim().toLowerCase();
}

function extractExtensionValue(ext: Record<string, unknown>): ComparableAnswerValue | null {
    for (const key of Object.keys(ext)) {
        if (key.startsWith('value') && key !== 'value') {
            const type = key.slice('value'.length).toLowerCase();
            if (type === 'quantity') return readQuantityComparable(ext[key]);
            return { type, value: ext[key] };
        }
    }
    return null;
}

function extractAnswerValueForCompare(answer: QuestionnaireResponseAnswer): ComparableAnswerValue | null {
    if (answer.valueBoolean !== undefined) return { type: 'boolean', value: answer.valueBoolean };
    if (answer.valueDecimal !== undefined) return { type: 'decimal', value: answer.valueDecimal };
    if (answer.valueInteger !== undefined) return { type: 'integer', value: answer.valueInteger };
    if (answer.valueDate !== undefined) return { type: 'date', value: answer.valueDate };
    if (answer.valueDateTime !== undefined) return { type: 'datetime', value: answer.valueDateTime };
    if (answer.valueTime !== undefined) return { type: 'time', value: answer.valueTime };
    if (answer.valueString !== undefined) return { type: 'string', value: answer.valueString };
    if (answer.valueUri !== undefined) return { type: 'uri', value: answer.valueUri };
    if (answer.valueQuantity !== undefined) return readQuantityComparable(answer.valueQuantity);
    return null;
}

function compareOrdinalValues(a: unknown, b: unknown): number | null {
    if (typeof a === 'number' && typeof b === 'number') {
        return Math.sign(a - b);
    }
    if (typeof a === 'string' && typeof b === 'string') {
        if (a < b) return -1;
        if (a > b) return 1;
        return 0;
    }
    if (typeof a === 'number' && typeof b === 'string') {
        const bn = Number(b);
        return Number.isFinite(bn) ? Math.sign(a - bn) : null;
    }
    if (typeof a === 'string' && typeof b === 'number') {
        const an = Number(a);
        return Number.isFinite(an) ? Math.sign(an - b) : null;
    }
    return null;
}

/**
 * A response authored outside the questionnaire's effective period draws a
 * warning from the reference validator (QuestionnaireValidator.checkAuthoringDate).
 */
export function validateAuthoredWithinEffectivePeriod(
  response: Record<string, unknown>,
  questionnaire: Record<string, unknown>,
): ValidationIssue[] {
  const authored = typeof response.authored === 'string' ? response.authored : undefined;
  const period = asRecord(questionnaire.effectivePeriod);
  if (!authored || !period) return [];
  const moment = Date.parse(authored);
  if (Number.isNaN(moment)) return [];
  const issues: ValidationIssue[] = [];
  const bound = (value: unknown) => (typeof value === 'string' ? Date.parse(value) : Number.NaN);
  if (moment > bound(period.end)) {
    issues.push(periodIssue(`The authored date '${authored}' is after the end of the permitted period defined in the Questionnaire ('${String(period.end)}')`));
  }
  if (moment < bound(period.start)) {
    issues.push(periodIssue(`The authored date '${authored}' is before the start of the permitted period defined in the Questionnaire ('${String(period.start)}')`));
  }
  return issues;
}

function periodIssue(message: string): ValidationIssue {
  return createValidationIssue({
    code: 'questionnaire-authored-outside-period',
    path: 'QuestionnaireResponse.authored',
    resourceType: 'QuestionnaireResponse',
    customMessage: message,
    severityOverride: 'warning',
  });
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
