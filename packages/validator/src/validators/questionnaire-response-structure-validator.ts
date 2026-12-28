import type { ValidationIssue } from '@records-fhir/validation-types';
import { createValidationIssue } from '../issues/index.js';
import { validateQuestionnaireAnswerTypes, type ContainedQuestionnaireValueSet } from './questionnaire-answer-validator.js';
import { buildQuestionnaireAnswerMap, buildScopedQuestionnaireAnswerMap, flattenQuestionnaireScopeChain, isQuestionnaireItemEnabled, validateScopedGroupRequiredItems } from './questionnaire-enable-when.js';
import { visitQuestionnaireResponseItems } from './questionnaire-quantity-answer.js';
import { normalizeQuestionnaireItem } from './questionnaire-sdc-expressions.js';
import type { QuestionnaireItem, QuestionnaireResponseAnswer, QuestionnaireResponseItem } from './terminology-api-client.js';
import type { ValueSetCache } from './valueset-cache.js';

export function buildQuestionnaireItemMap(
  items: unknown[],
): Map<string, QuestionnaireItem> {
  const map = new Map<string, QuestionnaireItem>();
  const pending: unknown[] = [...items].reverse();
  const visited = new WeakSet<object>();
  while (pending.length > 0) {
    const source = asRecord(pending.pop());
    if (!source || visited.has(source)) continue;
    visited.add(source);
    const item = normalizeQuestionnaireItem(source);
    if (!item) continue;
    if (item.linkId) map.set(item.linkId, item);
    if (Array.isArray(item.item)) pending.push(...[...item.item].reverse());
  }
  return map;
}

export function validateQuestionnaireResponseItemsBasic(
  items: unknown[],
  basePath: string,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  visitQuestionnaireResponseItems(items, basePath, (item, path) => {
    if (!item.linkId) {
      issues.push(createValidationIssue({
        code: 'qr-missing-linkid',
        path: `${path}.linkId`,
        resourceType: 'QuestionnaireResponse',
        customMessage: 'Response item must have a linkId',
        severityOverride: 'error',
      }));
    }
  });
  return issues;
}

export function validateQuestionnaireResponseItems(
  items: unknown[],
  questionMap: Map<string, QuestionnaireItem>,
  basePath: string,
  cache: ValueSetCache,
  rootAnswerMap?: Map<string, QuestionnaireResponseAnswer[]>,
  containedValueSets?: ReadonlyMap<string, ContainedQuestionnaireValueSet>,
): ValidationIssue[] {
  const effectiveRootMap = rootAnswerMap ?? (() => {
    const map = new Map<string, QuestionnaireResponseAnswer[]>();
    buildQuestionnaireAnswerMap(items, map);
    return map;
  })();
  const issues: ValidationIssue[] = [];
  visitQuestionnaireResponseItems(items, basePath, (item, path, scope) => {
    if (!item.linkId) return false;

    const question = questionMap.get(item.linkId);
    if (!question) {
      // Reported, as the reference validator does, at the level holding the item.
      issues.push(createValidationIssue({
        code: 'not-found',
        path: path.replace(/\.item\[\d+\]$/, ''),
        resourceType: 'QuestionnaireResponse',
        customMessage: `LinkId '${item.linkId}' not found in questionnaire`,
        severityOverride: 'error',
      }));
      return false;
    }

    const questionType: string = question.type;

    if (questionType === 'display' && item.answer && item.answer.length > 0) {
      issues.push(createValidationIssue({
        code: 'structure',
        path,
        resourceType: 'QuestionnaireResponse',
        customMessage: "Items of type 'display' cannot have answers",
        severityOverride: 'error',
      }));
      return false;
    }

    if (questionType === 'question' && item.answer && item.answer.length > 0) {
      issues.push(createValidationIssue({
        code: 'structure',
        path,
        resourceType: 'QuestionnaireResponse',
        customMessage: 'Items of type question should not have answers',
        severityOverride: 'error',
      }));
    }

    if (questionType === 'group' && item.answer && item.answer.length > 0) {
      issues.push(createValidationIssue({
        code: 'structure',
        path,
        resourceType: 'QuestionnaireResponse',
        customMessage: "Items of type 'group' cannot have answers, only sub-items",
        severityOverride: 'error',
      }));
    }

    // An answered item may echo its question, but only verbatim.
    if (typeof item.text === 'string' && item.text.length > 0 && item.text !== question.text) {
      issues.push(createValidationIssue({
        code: 'qr-item-text-mismatch',
        path,
        resourceType: 'QuestionnaireResponse',
        customMessage: `If text exists, it must match the questionnaire definition for linkId ${item.linkId}`,
        severityOverride: 'error',
      }));
    }

    const enabled = question.enableWhen?.length
      ? isQuestionnaireItemEnabled(
          question,
          buildScopedQuestionnaireAnswerMap(flattenQuestionnaireScopeChain(scope, items), effectiveRootMap),
        )
      : true;
    if (!enabled && Array.isArray(item.answer) && item.answer.length > 0) {
      issues.push(createValidationIssue({
        code: 'qr-enablewhen-not-enabled',
        path,
        resourceType: 'QuestionnaireResponse',
        customMessage: `Item has answer, even though it is not enabled (item id = '${question.linkId}')`,
        severityOverride: 'error',
      }));
    }

    if (enabled) {
      validateRequiredResponseItem(item, question, path, issues);
      if (question.type === 'group' && Array.isArray(question.item) && question.item.length > 0) {
        issues.push(...validateScopedGroupRequiredItems(
          Array.isArray(item.item) ? item.item : [], question.item, path,
          scope, items, effectiveRootMap, normalizeQuestionnaireItem,
        ));
      }
    }

    if (!question.repeats && Array.isArray(item.answer) && item.answer.length > 1) {
      issues.push(createValidationIssue({
        code: 'qr-repeats-violation',
        path,
        resourceType: 'QuestionnaireResponse',
        customMessage: 'Only one response answer item with this linkId allowed',
        severityOverride: 'error',
      }));
    }

    if (Array.isArray(item.answer) && questionType !== 'group' && questionType !== 'question') {
      issues.push(...validateQuestionnaireAnswerTypes(
        item.answer,
        question,
        `${path}.answer`,
        cache,
        containedValueSets,
      ));
    }
  });
  return issues;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export function validateRequiredQuestionnaireItems(
  responseItems: unknown[],
  questionMap: Map<string, QuestionnaireItem>,
  answerMap: Map<string, QuestionnaireResponseAnswer[]>,
  questionnaireItems?: unknown[],
): ValidationIssue[] {
  const presentLinkIds = collectPresentLinkIds(responseItems);
  const issues: ValidationIssue[] = [];
  if (Array.isArray(questionnaireItems) && questionnaireItems.length > 0) {
    checkRequiredHierarchy(questionnaireItems, presentLinkIds, answerMap, issues);
    return issues;
  }
  for (const [linkId, question] of questionMap) {
    if (!question.required || presentLinkIds.has(linkId) || question.type === 'display') continue;
    if (!isQuestionnaireItemEnabled(question, answerMap)) continue;
    pushRequiredItemIssue(question, issues);
  }
  return issues;
}

function checkRequiredHierarchy(
  qItems: unknown[],
  presentLinkIds: ReadonlySet<string>,
  answerMap: Map<string, QuestionnaireResponseAnswer[]>,
  issues: ValidationIssue[],
): void {
  const stack: unknown[] = [...qItems].reverse();
  const visited = new WeakSet<object>();
  while (stack.length > 0) {
    const rec = asRecord(stack.pop());
    if (!rec || visited.has(rec)) continue;
    visited.add(rec);
    const question = normalizeQuestionnaireItem(rec);
    if (!question) continue;
    if (!isQuestionnaireItemEnabled(question, answerMap)) continue;
    const isPresent = presentLinkIds.has(question.linkId);
    if (question.required && !isPresent && question.type !== 'display') {
      pushRequiredItemIssue(question, issues);
    }
    if (Array.isArray(question.item) && (question.type !== 'group' || (!isPresent && question.required))) {
      for (let i = question.item.length - 1; i >= 0; i--) stack.push(question.item[i]);
    }
  }
}

function pushRequiredItemIssue(question: QuestionnaireItem, issues: ValidationIssue[]): void {
  const isGroup = question.type === 'group';
  issues.push(createValidationIssue({
    code: isGroup ? 'qr-required-group' : 'required',
    path: `QuestionnaireResponse.item(linkId=${question.linkId})`,
    resourceType: 'QuestionnaireResponse',
    customMessage: isGroup
      ? 'No sub-items found for required group'
      : `No response answer found for required item '${question.linkId}'`,
    severityOverride: 'error',
  }));
}

function validateRequiredResponseItem(
  item: QuestionnaireResponseItem,
  question: QuestionnaireItem,
  path: string,
  issues: ValidationIssue[],
): void {
  if (!question.required || question.type === 'display') return;
  if (question.type === 'group') {
    if (!item.item || item.item.length === 0) {
      issues.push(createValidationIssue({
        code: 'qr-required-group',
        path,
        resourceType: 'QuestionnaireResponse',
        customMessage: 'No sub-items found for required group',
        severityOverride: 'error',
      }));
    }
    return;
  }
  if (!item.answer || item.answer.length === 0) {
    issues.push(createValidationIssue({
      code: 'required',
      path,
      resourceType: 'QuestionnaireResponse',
      customMessage: `No response answer found for required item '${item.linkId}'`,
      severityOverride: 'error',
    }));
  }
}

function collectPresentLinkIds(items: unknown[]): Set<string> {
  const present = new Set<string>();
  visitQuestionnaireResponseItems(items, 'QuestionnaireResponse.item', item => {
    if (item.linkId) present.add(item.linkId);
  });
  return present;
}
