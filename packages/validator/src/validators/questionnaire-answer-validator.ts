import type { ValidationIssue } from '@records-fhir/validation-types';
import { createValidationIssue } from '../issues/index.js';
import { KNOWN_FHIR_RESOURCE_TYPES } from '../reference/reference-resource-types.js';
import { validateQuestionnaireQuantityAnswer } from './questionnaire-quantity-answer.js';
import { validateQuestionnaireCodingAnswer, type AnswerOption, type QuestionnaireItem, type QuestionnaireResponseAnswer } from './terminology-api-client.js';
import { ValueSetCache } from './valueset-cache.js';

const REFERENCE_RESOURCE_EXT_URL = 'http://hl7.org/fhir/StructureDefinition/questionnaire-referenceResource';
const LOWERCASE_UUID_RE = /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Validate a QuestionnaireResponse `valueReference` answer against URL syntax,
 * valid FHIR resource types, and `questionnaire-referenceResource` constraints.
 */
export function validateQuestionnaireReferenceAnswer(
  reference: Record<string, unknown>,
  extensions: Array<Record<string, unknown>> | undefined,
  answerPath: string,
): ValidationIssue[] {
  const ref = typeof reference.reference === 'string' ? reference.reference : undefined;
  if (!ref) return [];

  const issues: ValidationIssue[] = [];
  const refPath = `${answerPath}.value.ofType(Reference)`;

  if (ref.startsWith('#') || ref.startsWith('urn:')) {
    return issues;
  }

  const invalidUrl = hasInvalidReferenceUrlSyntax(ref);
  if (invalidUrl) {
    issues.push(createValidationIssue({
      code: 'qr-reference-invalid-url',
      path: refPath,
      resourceType: 'QuestionnaireResponse',
      customMessage: `The reference '${ref}' is not a valid reference`,
      severityOverride: 'error',
    }));
  }

  const extractedType = extractReferenceResourceType(ref);
  if (!extractedType) return issues;

  if (!KNOWN_FHIR_RESOURCE_TYPES.has(extractedType)) {
    issues.push(createValidationIssue({
      code: 'qr-reference-invalid-type',
      path: refPath,
      resourceType: 'QuestionnaireResponse',
      customMessage: `The resource type ${extractedType} in the reference ${ref} is not valid`,
      severityOverride: 'error',
    }));
    return issues;
  }

  const allowedTypes = (extensions ?? [])
    .filter(e => e?.url === REFERENCE_RESOURCE_EXT_URL && typeof e.valueCode === 'string')
    .map(e => e.valueCode as string);
  if (allowedTypes.length > 0 && !allowedTypes.includes(extractedType)) {
    issues.push(createValidationIssue({
      code: 'qr-reference-disallowed-type',
      path: refPath,
      resourceType: 'QuestionnaireResponse',
      customMessage:
        `The resource type '${extractedType}' in the reference ${ref} is not allowed ` +
        `(allowed = ${allowedTypes.join(',')})`,
      severityOverride: 'error',
    }));
  }

  return issues;
}

/**
 * Validate a QuestionnaireResponse `valueUri` answer for FHIR URI rules
 * (such as lowercase RFC 4122 format for `urn:uuid:` URIs).
 */
export function validateQuestionnaireUriAnswer(
  uri: string,
  answerPath: string,
): ValidationIssue[] {
  if (!uri.startsWith('urn:uuid:')) return [];
  if (LOWERCASE_UUID_RE.test(uri)) return [];
  return [createValidationIssue({
    code: 'qr-uri-invalid-uuid',
    path: `${answerPath}.value.ofType(uri)`,
    resourceType: 'QuestionnaireResponse',
    customMessage: `UUIDs must be valid and lowercase (${uri.slice('urn:uuid:'.length)})`,
    severityOverride: 'error',
  })];
}

function hasInvalidReferenceUrlSyntax(ref: string): boolean {
  if (/\s/.test(ref)) return true;
  if (ref.includes('://')) {
    try {
      const parsed = new URL(ref);
      return parsed.protocol !== 'http:' && parsed.protocol !== 'https:';
    } catch {
      return true;
    }
  }
  return false;
}

function extractReferenceResourceType(ref: string): string | undefined {
  const withoutFragmentOrQuery = ref.split(/[?#]/, 1)[0];
  let pathPart = withoutFragmentOrQuery;
  const schemeIdx = withoutFragmentOrQuery.indexOf('://');
  if (schemeIdx >= 0) {
    const slashAfterHost = withoutFragmentOrQuery.indexOf('/', schemeIdx + 3);
    if (slashAfterHost < 0) return undefined;
    pathPart = withoutFragmentOrQuery.slice(slashAfterHost + 1);
  }

  const segments = pathPart.split('/').filter(Boolean);
  if (segments.length < 2) return undefined;

  const historyIdx = segments.indexOf('_history');
  const candidateIdx = historyIdx >= 2 ? historyIdx - 2 : segments.length - 2;
  const candidate = segments[candidateIdx];
  return /^[A-Z][A-Za-z0-9]*$/.test(candidate) ? candidate : undefined;
}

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
                    'The string answer matches an entry in the list of valid Codings, ' +
                    'so this is probably an error',
                severityOverride: 'warning',
            })];
        }
        return [];
    }

    if (options.some(opt => optionMatchesAnswer(opt, answer))) return [];

    const typeName = describeAnswerTypeName(answer, answerType);
    return [createValidationIssue({
        code: 'qr-invalid-option',
        path: answerPath,
        resourceType: 'QuestionnaireResponse',
        customMessage: `The ${typeName} answer is not in the set of permitted values`,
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

function describeAnswerTypeName(
    answer: QuestionnaireResponseAnswer,
    answerType: string,
): string {
    if (answer.valueCoding) return 'code';
    if (answer.valueInteger !== undefined) return 'integer';
    if (answer.valueDate !== undefined) return 'date';
    if (answer.valueTime !== undefined) return 'time';
    if (answer.valueString !== undefined) return 'string';
    if (answer.valueReference) return 'reference';
    return answerType;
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
            const optionLabel = answer.valueCoding
                ? `${answer.valueCoding.system || ''}#${answer.valueCoding.code ?? ''}`
                : `(${describeAnswerTypeName(answer, getAnswerType(answer))})`;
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
