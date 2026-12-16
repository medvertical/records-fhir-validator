import { createValidationIssue } from '../issues/index.js';
import type { ValidationIssue } from '@records-fhir/validation-types';
import type { EnableWhen, QuestionnaireItem, QuestionnaireResponseAnswer } from './questionnaire-types.js';
import {
    visitQuestionnaireResponseItems,
    type QuestionnaireResponseScopeNode,
} from './questionnaire-response-traversal.js';

export function buildQuestionnaireAnswerMap(
    items: unknown[],
    map: Map<string, QuestionnaireResponseAnswer[]>,
): void {
    visitQuestionnaireResponseItems(items, 'QuestionnaireResponse.item', item => {
        if (item.linkId && item.answer) {
            map.set(item.linkId, item.answer);
        }
    });
}

export function flattenQuestionnaireScopeChain(
    scope: QuestionnaireResponseScopeNode | undefined,
    fallbackItems: unknown[],
): unknown[][] {
    if (!scope) return [fallbackItems];
    const reversed: unknown[][] = [];
    let current: QuestionnaireResponseScopeNode | undefined = scope;
    while (current) {
        reversed.push(current.items);
        current = current.parent;
    }
    return reversed.reverse();
}

/**
 * Resolves visible answers for a question inside an ancestor container chain:
 * starts from the full response answer map and overlays direct answers in each
 * container from outermost to innermost so answers inside a repeating group
 * instance override sibling instances of that same group in O(depth * siblings).
 */
export function buildScopedQuestionnaireAnswerMap(
    ancestorItemLists: readonly unknown[][],
    fallbackAnswerMap?: ReadonlyMap<string, QuestionnaireResponseAnswer[]>,
): Map<string, QuestionnaireResponseAnswer[]> {
    const scoped = new Map<string, QuestionnaireResponseAnswer[]>(fallbackAnswerMap ?? []);
    for (const container of ancestorItemLists) {
        if (!Array.isArray(container) || container.length === 0) continue;
        for (const entry of container) {
            if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
            const rec = entry as { linkId?: unknown; answer?: unknown };
            if (typeof rec.linkId === 'string' && Array.isArray(rec.answer)) {
                scoped.set(rec.linkId, rec.answer as QuestionnaireResponseAnswer[]);
            }
        }
    }
    return scoped;
}

export function validateScopedGroupRequiredItems(
    groupResponseItems: unknown[],
    groupQuestionItems: unknown[],
    groupPath: string,
    scope: QuestionnaireResponseScopeNode | undefined,
    rootItems: unknown[],
    fallbackAnswerMap: ReadonlyMap<string, QuestionnaireResponseAnswer[]>,
    normalizeItem: (raw: Record<string, unknown>) => QuestionnaireItem | undefined,
): ValidationIssue[] {
    let groupAnswerMap: Map<string, QuestionnaireResponseAnswer[]> | undefined;
    const directPresentLinkIds = new Set<string>();
    for (const entry of groupResponseItems) {
        if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
            const linkId = (entry as { linkId?: unknown }).linkId;
            if (typeof linkId === 'string' && linkId) directPresentLinkIds.add(linkId);
        }
    }
    const issues: ValidationIssue[] = [];
    for (const rawChild of groupQuestionItems) {
        if (!rawChild || typeof rawChild !== 'object' || Array.isArray(rawChild)) continue;
        const child = normalizeItem(rawChild as Record<string, unknown>);
        if (!child || !child.required || child.type === 'display') continue;
        if (directPresentLinkIds.has(child.linkId)) continue;
        if (child.enableWhen?.length) {
            groupAnswerMap ??= buildScopedQuestionnaireAnswerMap(
                [...flattenQuestionnaireScopeChain(scope, rootItems), groupResponseItems],
                fallbackAnswerMap,
            );
            if (!isQuestionnaireItemEnabled(child, groupAnswerMap)) continue;
        }
        const isGroup = child.type === 'group';
        issues.push(createValidationIssue({
            code: isGroup ? 'qr-required-group' : 'required',
            path: groupPath,
            resourceType: 'QuestionnaireResponse',
            customMessage: isGroup
                ? 'No sub-items found for required group'
                : `No response answer found for required item '${child.linkId}'`,
            severityOverride: 'error',
        }));
    }
    return issues;
}

export function isQuestionnaireItemEnabled(
    question: QuestionnaireItem,
    answerMap: Map<string, QuestionnaireResponseAnswer[]>,
): boolean {
    if (!question.enableWhen || question.enableWhen.length === 0) {
        return true;
    }

    const behavior = question.enableBehavior || 'all';
    const results = question.enableWhen.map(ew => evaluateSingleEnableWhen(ew, answerMap));

    return behavior === 'all'
        ? results.every(Boolean)
        : results.some(Boolean);
}

function evaluateSingleEnableWhen(
    ew: EnableWhen,
    answerMap: Map<string, QuestionnaireResponseAnswer[]>,
): boolean {
    const answers = answerMap.get(ew.question);
    const hasAnswer = !!answers && answers.length > 0;

    if (ew.operator === 'exists') {
        const expectedExists = ew.answerBoolean ?? true;
        return hasAnswer === expectedExists;
    }

    if (!hasAnswer) {
        return false;
    }

    const expectedValue = getEnableWhenValue(ew);
    if (expectedValue === undefined) {
        return false;
    }

    return answers.some(answer => compareValues(
        getAnswerValue(answer),
        ew.operator,
        expectedValue,
    ));
}

function getEnableWhenValue(ew: EnableWhen): unknown {
    if (ew.answerBoolean !== undefined) return ew.answerBoolean;
    if (ew.answerDecimal !== undefined) return ew.answerDecimal;
    if (ew.answerInteger !== undefined) return ew.answerInteger;
    if (ew.answerDate !== undefined) return ew.answerDate;
    if (ew.answerDateTime !== undefined) return ew.answerDateTime;
    if (ew.answerTime !== undefined) return ew.answerTime;
    if (ew.answerString !== undefined) return ew.answerString;
    if (ew.answerCoding !== undefined) return ew.answerCoding.code;
    if (ew.answerQuantity !== undefined) return ew.answerQuantity.value;
    if (ew.answerReference !== undefined) return ew.answerReference.reference;
    return undefined;
}

function getAnswerValue(answer: QuestionnaireResponseAnswer): unknown {
    if (answer.valueBoolean !== undefined) return answer.valueBoolean;
    if (answer.valueDecimal !== undefined) return answer.valueDecimal;
    if (answer.valueInteger !== undefined) return answer.valueInteger;
    if (answer.valueDate !== undefined) return answer.valueDate;
    if (answer.valueDateTime !== undefined) return answer.valueDateTime;
    if (answer.valueTime !== undefined) return answer.valueTime;
    if (answer.valueString !== undefined) return answer.valueString;
    if (answer.valueUri !== undefined) return answer.valueUri;
    if (answer.valueCoding !== undefined) return answer.valueCoding.code;
    if (answer.valueQuantity !== undefined) return answer.valueQuantity.value;
    if (answer.valueReference !== undefined) return answer.valueReference.reference;
    return undefined;
}

function compareValues(actual: unknown, operator: EnableWhen['operator'], expected: unknown): boolean {
    switch (operator) {
        case '=':
            return actual === expected;
        case '!=':
            return actual !== expected;
        case '>':
            return typeof actual === 'number' && typeof expected === 'number' && actual > expected;
        case '<':
            return typeof actual === 'number' && typeof expected === 'number' && actual < expected;
        case '>=':
            return typeof actual === 'number' && typeof expected === 'number' && actual >= expected;
        case '<=':
            return typeof actual === 'number' && typeof expected === 'number' && actual <= expected;
        default:
            return false;
    }
}
