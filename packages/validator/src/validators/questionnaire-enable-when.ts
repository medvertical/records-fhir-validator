import type { ValidationIssue } from '@records-fhir/validation-types';
import { createValidationIssue } from '../issues/index.js';
import { visitQuestionnaireResponseItems, type QuestionnaireResponseScopeNode } from './questionnaire-quantity-answer.js';
import type { EnableWhen, QuestionnaireItem, QuestionnaireResponseAnswer } from './terminology-api-client.js';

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

type ComparableEnableWhenValue =
    | { kind: 'boolean'; value: boolean }
    | { kind: 'number'; value: number }
    | { kind: 'date'; value: string }
    | { kind: 'dateTime'; value: string }
    | { kind: 'time'; value: string }
    | { kind: 'string'; value: string }
    | { kind: 'coding'; system?: string; code?: string }
    | { kind: 'reference'; value: string };

function getEnableWhenValue(ew: EnableWhen): ComparableEnableWhenValue | undefined {
    if (ew.answerBoolean !== undefined) return { kind: 'boolean', value: ew.answerBoolean };
    if (ew.answerDecimal !== undefined) return { kind: 'number', value: ew.answerDecimal };
    if (ew.answerInteger !== undefined) return { kind: 'number', value: ew.answerInteger };
    if (ew.answerDate !== undefined) return { kind: 'date', value: ew.answerDate };
    if (ew.answerDateTime !== undefined) return { kind: 'dateTime', value: ew.answerDateTime };
    if (ew.answerTime !== undefined) return { kind: 'time', value: ew.answerTime };
    if (ew.answerString !== undefined) return { kind: 'string', value: ew.answerString };
    if (ew.answerCoding !== undefined) return { kind: 'coding', system: ew.answerCoding.system, code: ew.answerCoding.code };
    if (ew.answerQuantity?.value !== undefined) return { kind: 'number', value: ew.answerQuantity.value };
    if (ew.answerReference?.reference !== undefined) return { kind: 'reference', value: ew.answerReference.reference };
    return undefined;
}

function getAnswerValue(answer: QuestionnaireResponseAnswer): ComparableEnableWhenValue | undefined {
    if (answer.valueBoolean !== undefined) return { kind: 'boolean', value: answer.valueBoolean };
    if (answer.valueDecimal !== undefined) return { kind: 'number', value: answer.valueDecimal };
    if (answer.valueInteger !== undefined) return { kind: 'number', value: answer.valueInteger };
    if (answer.valueDate !== undefined) return { kind: 'date', value: answer.valueDate };
    if (answer.valueDateTime !== undefined) return { kind: 'dateTime', value: answer.valueDateTime };
    if (answer.valueTime !== undefined) return { kind: 'time', value: answer.valueTime };
    if (answer.valueString !== undefined) return { kind: 'string', value: answer.valueString };
    if (answer.valueUri !== undefined) return { kind: 'string', value: answer.valueUri };
    if (answer.valueCoding !== undefined) return { kind: 'coding', system: answer.valueCoding.system, code: answer.valueCoding.code };
    if (answer.valueQuantity?.value !== undefined) return { kind: 'number', value: answer.valueQuantity.value };
    if (answer.valueReference?.reference !== undefined) return { kind: 'reference', value: answer.valueReference.reference };
    return undefined;
}

function parseTimeSeconds(value: string): number | null {
    const match = /^(\d{2}):(\d{2})(?::(\d{2}(?:\.\d+)?))?$/.exec(value);
    if (!match) return null;
    return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3] ?? '0');
}

function compareTemporal(actual: string, expected: string, isTime: boolean): number | null {
    if (isTime) {
        const aSec = parseTimeSeconds(actual);
        const bSec = parseTimeSeconds(expected);
        if (aSec === null || bSec === null) return null;
        return aSec === bSec ? 0 : (aSec < bSec ? -1 : 1);
    }
    const hasTz = (s: string) => /(?:Z|[+-]\d{2}:\d{2})$/.test(s);
    if (hasTz(actual) && hasTz(expected)) {
        const aMs = Date.parse(actual);
        const bMs = Date.parse(expected);
        if (Number.isFinite(aMs) && Number.isFinite(bMs)) {
            return aMs === bMs ? 0 : (aMs < bMs ? -1 : 1);
        }
    }
    return actual === expected ? 0 : (actual < expected ? -1 : 1);
}

function compareOrdered(actual: ComparableEnableWhenValue | undefined, expected: ComparableEnableWhenValue): number | null {
    if (!actual) return null;
    if (actual.kind === 'number' && expected.kind === 'number') {
        return actual.value === expected.value ? 0 : (actual.value < expected.value ? -1 : 1);
    }
    if (actual.kind === 'time' && expected.kind === 'time') {
        return compareTemporal(actual.value, expected.value, true);
    }
    if ((actual.kind === 'date' || actual.kind === 'dateTime')
        && (expected.kind === 'date' || expected.kind === 'dateTime')) {
        return compareTemporal(actual.value, expected.value, false);
    }
    return null;
}

function valuesEqual(actual: ComparableEnableWhenValue | undefined, expected: ComparableEnableWhenValue): boolean {
    if (!actual) return false;
    if (actual.kind === 'coding' && expected.kind === 'coding') {
        if (actual.code !== expected.code) return false;
        return expected.system === undefined || actual.system === expected.system;
    }
    const ordered = compareOrdered(actual, expected);
    if (ordered !== null) return ordered === 0;
    return actual.kind === expected.kind && 'value' in actual && 'value' in expected && actual.value === expected.value;
}

function compareValues(
    actual: ComparableEnableWhenValue | undefined,
    operator: EnableWhen['operator'],
    expected: ComparableEnableWhenValue,
): boolean {
    switch (operator) {
        case '=':
            return valuesEqual(actual, expected);
        case '!=':
            return !valuesEqual(actual, expected);
        case '>': {
            const cmp = compareOrdered(actual, expected);
            return cmp !== null && cmp > 0;
        }
        case '<': {
            const cmp = compareOrdered(actual, expected);
            return cmp !== null && cmp < 0;
        }
        case '>=': {
            const cmp = compareOrdered(actual, expected);
            return cmp !== null && cmp >= 0;
        }
        case '<=': {
            const cmp = compareOrdered(actual, expected);
            return cmp !== null && cmp <= 0;
        }
        default:
            return false;
    }
}

type Entry = { item: Record<string, unknown>; path: string; order: number; end: number };

/**
 * The reference validator checks where each enableWhen points
 * (QuestionnaireValidator.validateQuestionnaireElement): at a question the
 * questionnaire has, neither one of the item's own items nor the item itself,
 * and one that comes before it — a later target only draws a warning.
 */
export function validateEnableWhenTargets(items: unknown[], basePath: string): ValidationIssue[] {
  const entries = preOrder(items, basePath);
  const firstByLinkId = new Map<string, Entry>();
  for (const entry of entries) {
    const linkId = entry.item.linkId;
    if (typeof linkId === 'string' && !firstByLinkId.has(linkId)) firstByLinkId.set(linkId, entry);
  }
  const issues: ValidationIssue[] = [];
  for (const entry of entries) {
    const conditions = Array.isArray(entry.item.enableWhen) ? entry.item.enableWhen : [];
    for (const condition of conditions) {
      const question = asRecord(condition)?.question;
      if (typeof question !== 'string') {
        issues.push(targetIssue(entry.path, 'error', 'Questions with an enableWhen must have a value for the question link'));
        continue;
      }
      // An item's own items follow it in pre-order, up to the end of its subtree.
      const inner = entries.some(other => other.order > entry.order && other.order < entry.end && other.item.linkId === question);
      const target = firstByLinkId.get(question);
      if (inner) {
        issues.push(targetIssue(entry.path, 'error', 'Questions with an enableWhen cannot refer to an inner question for its enableWhen condition'));
      } else if (!target) {
        issues.push(targetIssue(entry.path, 'error',
          `Unable to find an item with the linkId '${question}' which is referenced in the enableWhen for '${String(entry.item.linkId)}'`));
      } else if (target === entry) {
        issues.push(targetIssue(entry.path, 'error', "Target for this question enableWhen can't reference itself"));
      } else if (target.order > entry.order) {
        issues.push(targetIssue(entry.path, 'warning', `The target of this enableWhen rule (${question}) comes after the question itself`));
      }
    }
  }
  return issues;
}

/** Items in document order, each with the order just past its own subtree. */
function preOrder(items: unknown[], basePath: string): Entry[] {
  const entries: Entry[] = [];
  const pending: Array<{ value: unknown; path: string } | Entry> = items.map((value, index) => ({ value, path: `${basePath}[${index}]` })).reverse();
  const visited = new WeakSet<object>();
  while (pending.length > 0) {
    const next = pending.pop()!;
    if ('order' in next) {
      next.end = entries.length;
      continue;
    }
    const item = asRecord(next.value);
    if (!item || visited.has(item)) continue;
    visited.add(item);
    const entry: Entry = { item, path: next.path, order: entries.length, end: entries.length + 1 };
    entries.push(entry);
    pending.push(entry);
    const children = Array.isArray(item.item) ? item.item : [];
    for (let index = children.length - 1; index >= 0; index -= 1) pending.push({ value: children[index], path: `${next.path}.item[${index}]` });
  }
  return entries;
}

function targetIssue(path: string, severity: 'error' | 'warning', message: string): ValidationIssue {
  return createValidationIssue({
    code: 'questionnaire-enablewhen-target',
    path,
    resourceType: 'Questionnaire',
    customMessage: message,
    severityOverride: severity,
  });
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
