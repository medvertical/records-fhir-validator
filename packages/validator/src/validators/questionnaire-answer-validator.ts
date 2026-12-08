import type { ValidationIssue } from '@records-fhir/validation-types';
import { createValidationIssue } from '../issues/index.js';
import { validateQuestionnaireQuantityAnswer } from './questionnaire-quantity-answer.js';
import {
    validateQuestionnaireReferenceAnswer,
    validateQuestionnaireUriAnswer,
} from './questionnaire-reference-uri-answer.js';
import type { AnswerOption, QuestionnaireItem, QuestionnaireResponseAnswer } from './questionnaire-types.js';
import { ValueSetCache } from './valueset-cache.js';
import { validateQuestionnaireCodingAnswer } from './questionnaire-coding-answer-validator.js';

export function validateQuestionnaireAnswerTypes(
    answers: QuestionnaireResponseAnswer[],
    question: QuestionnaireItem,
    basePath: string,
    cache: ValueSetCache = new ValueSetCache(),
): ValidationIssue[] {
    const issues: ValidationIssue[] = [];
    const expectedType = question.type;
    const hasOptions = Array.isArray(question.answerOption) && question.answerOption.length > 0;

    for (let i = 0; i < answers.length; i++) {
        const answer = answers[i];
        const path = `${basePath}[${i}]`;
        const actualType = getAnswerType(answer);

        if (!isTypeCompatible(actualType, expectedType)) {
            if (actualType === 'unknown') {
                const unrecognizedValueKeys = answer.unrecognizedValueKeys
                    ?? Object.keys(answer as Record<string, unknown>).filter(key => key.startsWith('value'));
                if (unrecognizedValueKeys.length > 0) {
                    for (const key of unrecognizedValueKeys) {
                        issues.push(createValidationIssue({
                            code: 'structural-unknown-element',
                            path,
                            resourceType: 'QuestionnaireResponse',
                            customMessage: `Unrecognized property '${key}'`,
                            severityOverride: 'error',
                        }));
                    }
                    const hasValidChild = answer.hasOtherFhirChildren
                        ?? Object.keys(answer as Record<string, unknown>).some(key => !key.startsWith('value') && key !== 'id');
                    if (!hasValidChild) {
                        issues.push(createValidationIssue({
                            code: 'ele-1-violation',
                            path,
                            resourceType: 'QuestionnaireResponse',
                            customMessage: "Constraint failed: ele-1: 'All FHIR elements must have a @value or children' (defined in http://hl7.org/fhir/StructureDefinition/Element)",
                            severityOverride: 'error',
                        }));
                    }
                    continue;
                }
            }
            if (expectedType === 'choice' && actualType === 'string'
                && !hasOptions && !question.answerValueSet) {
                issues.push(createValidationIssue({
                    code: 'qr-type-mismatch',
                    path,
                    resourceType: 'QuestionnaireResponse',
                    customMessage: 'Cannot validate string answer option because no option list is provided',
                    severityOverride: 'information',
                }));
            } else {
                issues.push(createValidationIssue({
                    code: 'qr-type-mismatch',
                    path: `${path}.value`,
                    resourceType: 'QuestionnaireResponse',
                    customMessage: `Answer value must be of the type ${expectedType} not ${actualType}`,
                    severityOverride: 'error',
                }));
            }
            continue;
        }

        if (hasOptions) {
            issues.push(...validateAnswerOption(answer, question, actualType, path));
        }

        if (answer.valueCoding) {
            issues.push(...validateQuestionnaireCodingAnswer(
                answer,
                question,
                path,
                cache,
                hasOptions,
            ));
        }

        issues.push(...validateAnswerContentConstraints(answer, question, path, cache));
    }

    if (hasOptions && answers.length > 1) {
        issues.push(...validateExclusiveOptions(answers, question, basePath));
    }

    return issues;
}

function validateAnswerContentConstraints(
    answer: QuestionnaireResponseAnswer,
    question: QuestionnaireItem,
    answerPath: string,
    cache: ValueSetCache,
): ValidationIssue[] {
    const issues: ValidationIssue[] = [];
    const exts = Array.isArray(question.extension) ? question.extension : [];

    if (answer.valueReference !== undefined) {
        const ref = asRecord(answer.valueReference);
        if (ref) issues.push(...validateQuestionnaireReferenceAnswer(ref, exts, answerPath));
    }
    if (typeof answer.valueUri === 'string') {
        issues.push(...validateQuestionnaireUriAnswer(answer.valueUri, answerPath));
    }

    if (exts.length === 0) return issues;

    if (answer.valueAttachment !== undefined) {
        const attachment = asRecord(answer.valueAttachment);
        if (attachment) issues.push(...validateAttachmentAnswer(attachment, exts, answerPath));
    }
    if (answer.valueQuantity !== undefined) {
        issues.push(...validateQuestionnaireQuantityAnswer(
            answer.valueQuantity,
            exts,
            `${answerPath}.value.ofType(Quantity)`,
            cache,
        ));
    }

    return issues;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown>
        : undefined;
}

function validateAttachmentAnswer(
    attachment: Record<string, unknown>,
    extensions: Array<Record<string, unknown>>,
    answerPath: string,
): ValidationIssue[] {
    const issues: ValidationIssue[] = [];
    const mimeUrl = 'http://hl7.org/fhir/StructureDefinition/mimeType';
    const maxSizeUrl = 'http://hl7.org/fhir/StructureDefinition/maxSize';

    const allowedMimes = extensions
        .filter(e => e?.url === mimeUrl && typeof e.valueCode === 'string')
        .map(e => e.valueCode as string);
    const actualMime = attachment.contentType as string | undefined;
    if (allowedMimes.length > 0 && actualMime && !allowedMimes.includes(actualMime)) {
        issues.push(createValidationIssue({
            code: 'required',
            path: answerPath,
            resourceType: 'QuestionnaireResponse',
            customMessage:
                `The mime type ${actualMime} is not valid for this answer ` +
                `(allowed = ${allowedMimes.join(',')})`,
            severityOverride: 'error',
        }));
    }

    const maxSizeExt = extensions.find(e => e?.url === maxSizeUrl);
    const maxSize = typeof maxSizeExt?.valueDecimal === 'number'
        ? maxSizeExt.valueDecimal as number
        : (typeof maxSizeExt?.valueInteger === 'number' ? maxSizeExt.valueInteger as number : undefined);
    const actualSize = typeof attachment.size === 'number' ? attachment.size : undefined;
    if (typeof maxSize === 'number' && typeof actualSize === 'number' && actualSize > maxSize) {
        issues.push(createValidationIssue({
            code: 'required',
            path: answerPath,
            resourceType: 'QuestionnaireResponse',
            customMessage: `The attachment is too large (allowed = ${maxSize}, found = ${actualSize})`,
            severityOverride: 'error',
        }));
    }

    return issues;
}

function validateAnswerOption(
    answer: QuestionnaireResponseAnswer,
    question: QuestionnaireItem,
    answerType: string,
    answerPath: string,
): ValidationIssue[] {
    const options = question.answerOption!;

    if (question.type === 'open-choice' && answerType === 'string') {
        const str = answer.valueString;
        if (typeof str === 'string' && options.some(opt =>
            opt.valueCoding && (opt.valueCoding.code === str || opt.valueCoding.display === str))) {
            return [createValidationIssue({
                code: 'qr-open-choice-string-matches-coding',
                path: answerPath,
                resourceType: 'QuestionnaireResponse',
                customMessage:
                    `The string value '${str}' matches an entry in the list of valid Codings, ` +
                    'so this is probably an error',
                severityOverride: 'warning',
            })];
        }
        return [];
    }

    if (options.some(opt => optionMatchesAnswer(opt, answer))) return [];

    const desc = describeAnswerValue(answer, answerType);
    return [createValidationIssue({
        code: 'qr-invalid-option',
        path: answerPath,
        resourceType: 'QuestionnaireResponse',
        customMessage: `The ${desc.typeName} ${desc.displayValue} is not in the set of permitted values`,
        severityOverride: 'error',
    })];
}

function optionMatchesAnswer(
    opt: AnswerOption,
    answer: QuestionnaireResponseAnswer,
): boolean {
    if (opt.valueCoding && answer.valueCoding) {
        return opt.valueCoding.system === answer.valueCoding.system
            && opt.valueCoding.code === answer.valueCoding.code;
    }
    if (opt.valueInteger !== undefined && answer.valueInteger !== undefined) {
        return opt.valueInteger === answer.valueInteger;
    }
    if (opt.valueDate !== undefined && answer.valueDate !== undefined) {
        return opt.valueDate === answer.valueDate;
    }
    if (opt.valueTime !== undefined && answer.valueTime !== undefined) {
        return opt.valueTime === answer.valueTime;
    }
    if (opt.valueString !== undefined && answer.valueString !== undefined) {
        return opt.valueString === answer.valueString;
    }
    if (opt.valueReference && answer.valueReference) {
        return opt.valueReference.reference === answer.valueReference.reference;
    }
    return false;
}

function describeAnswerValue(
    answer: QuestionnaireResponseAnswer,
    answerType: string,
): { typeName: string; displayValue: string } {
    if (answer.valueCoding) {
        const system = answer.valueCoding.system || '';
        return { typeName: 'code', displayValue: `${system}::${answer.valueCoding.code ?? ''}` };
    }
    if (answer.valueInteger !== undefined) return { typeName: 'integer', displayValue: String(answer.valueInteger) };
    if (answer.valueDate !== undefined) return { typeName: 'date', displayValue: answer.valueDate };
    if (answer.valueTime !== undefined) return { typeName: 'time', displayValue: answer.valueTime };
    if (answer.valueString !== undefined) return { typeName: 'string', displayValue: answer.valueString };
    if (answer.valueReference) return { typeName: 'reference', displayValue: answer.valueReference.reference };
    return { typeName: answerType, displayValue: '(unknown)' };
}

function validateExclusiveOptions(
    answers: QuestionnaireResponseAnswer[],
    question: QuestionnaireItem,
    basePath: string,
): ValidationIssue[] {
    const exclusiveUrl = 'http://hl7.org/fhir/StructureDefinition/questionnaire-optionExclusive';
    const issues: ValidationIssue[] = [];
    const options = question.answerOption!;

    for (let i = 0; i < answers.length; i++) {
        const answer = answers[i];
        const matchingOpt = options.find(opt => optionMatchesAnswer(opt, answer));
        if (!matchingOpt) continue;

        const isExclusive = matchingOpt.extension?.some(
            ext => ext.url === exclusiveUrl && ext.valueBoolean === true,
        );
        if (isExclusive) {
            const desc = describeAnswerValue(answer, getAnswerType(answer));
            const optionLabel = answer.valueCoding
                ? `${answer.valueCoding.system || ''}#${answer.valueCoding.code ?? ''}`
                : desc.displayValue;
            issues.push(createValidationIssue({
                code: 'qr-exclusive-option',
                path: `${basePath}[${i}]`,
                resourceType: 'QuestionnaireResponse',
                customMessage: `Selected answer ${optionLabel} is an exclusive option - can't select anything else at the same time`,
                severityOverride: 'error',
            }));
        }
    }

    return issues;
}

function getAnswerType(answer: QuestionnaireResponseAnswer): string {
    if (answer.valueBoolean !== undefined) return 'boolean';
    if (answer.valueDecimal !== undefined) return 'decimal';
    if (answer.valueInteger !== undefined) return 'integer';
    if (answer.valueDate !== undefined) return 'date';
    if (answer.valueDateTime !== undefined) return 'dateTime';
    if (answer.valueTime !== undefined) return 'time';
    if (answer.valueString !== undefined) return 'string';
    if (answer.valueUri !== undefined) return 'url';
    if (answer.valueAttachment !== undefined) return 'attachment';
    if (answer.valueCoding !== undefined) return 'coding';
    if (answer.valueQuantity !== undefined) return 'quantity';
    if (answer.valueReference !== undefined) return 'reference';
    return 'unknown';
}

function isTypeCompatible(answerType: string, questionType: string): boolean {
    if (answerType === questionType) return true;
    if (questionType === 'choice' && answerType === 'coding') return true;
    if (questionType === 'open-choice' && (answerType === 'coding' || answerType === 'string')) return true;
    if (questionType === 'text' && answerType === 'string') return true;
    return false;
}
