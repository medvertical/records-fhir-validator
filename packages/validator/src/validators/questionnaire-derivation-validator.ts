import type { ValidationIssue } from '@records-fhir/validation-types';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createValidationIssue } from '../issues/index.js';

export type QuestionnaireLookup = (canonical: string) => Record<string, unknown> | null | undefined;

const questionnaireLookupStorage = new AsyncLocalStorage<QuestionnaireLookup>();

/**
 * Bind a Questionnaire lookup for the duration of a validation pass so
 * `Questionnaire.derivedFrom` checks can resolve registered base
 * Questionnaires without threading extra parameters through shared executors.
 */
export function withQuestionnaireLookup<T>(
  lookup: QuestionnaireLookup,
  fn: () => T,
): T {
  return questionnaireLookupStorage.run(lookup, fn);
}

export function getScopedQuestionnaireLookup(): QuestionnaireLookup | undefined {
  return questionnaireLookupStorage.getStore();
}

const DERIVATION_TYPE_EXT_URL = 'http://hl7.org/fhir/StructureDefinition/questionnaire-derivationType';

export function validateQuestionnaireDerivation(
  questionnaire: Record<string, unknown>,
  basePath: string,
  resolveQuestionnaire?: QuestionnaireLookup,
): ValidationIssue[] {
  const derivedFrom = questionnaire.derivedFrom;
  if (!Array.isArray(derivedFrom) || derivedFrom.length === 0) return [];

  const lookup = resolveQuestionnaire ?? getScopedQuestionnaireLookup();
  const primitiveSidecars = Array.isArray(questionnaire._derivedFrom) ? questionnaire._derivedFrom : [];
  const derivedItems = Array.isArray(questionnaire.item) ? questionnaire.item : [];
  const issues: ValidationIssue[] = [];

  for (let i = 0; i < derivedFrom.length; i++) {
    const rawUrl = derivedFrom[i];
    if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) continue;
    const derivedUrl = rawUrl.trim();
    const derivedPath = `${basePath}.derivedFrom[${i}]`;

    const baseQuestionnaire = lookup?.(derivedUrl);
    if (!isQuestionnaireRecord(baseQuestionnaire)) {
      issues.push(createValidationIssue({
        code: 'questionnaire-derivation-not-found',
        path: derivedPath,
        resourceType: 'Questionnaire',
        customMessage: `The questionnaire '${derivedUrl}' referred to in the derivation could not be found`,
        severityOverride: 'warning',
      }));
      continue;
    }

    const derivationType = extractDerivationType(primitiveSidecars[i]);
    if (!derivationType) {
      issues.push(createValidationIssue({
        code: 'questionnaire-derivation-type-missing',
        path: derivedPath,
        resourceType: 'Questionnaire',
        customMessage:
          `The questionnaire '${derivedUrl}' has no derivation type specified using the ` +
          `'${DERIVATION_TYPE_EXT_URL}' extension, so derivation has not been checked`,
        severityOverride: 'warning',
      }));
      continue;
    }

    if (derivationType !== 'compliesWith' && derivationType !== 'extends') continue;

    const baseItems = Array.isArray(baseQuestionnaire.item) ? baseQuestionnaire.item : [];
    const baseItemMap = indexItemsByLinkId(baseItems);
    validateDerivedItems(derivedItems, baseItemMap, `${basePath}.item`, derivedUrl, derivationType, issues);
  }

  return issues;
}

function validateDerivedItems(
  items: unknown[],
  baseItemMap: Map<string, Record<string, unknown>>,
  basePath: string,
  derivedUrl: string,
  derivationType: 'compliesWith' | 'extends',
  issues: ValidationIssue[],
): void {
  const stack: Array<{ raw: unknown; itemPath: string }> = [];
  for (let i = items.length - 1; i >= 0; i--) {
    stack.push({ raw: items[i], itemPath: `${basePath}[${i}]` });
  }
  const visited = new WeakSet<object>();

  while (stack.length > 0) {
    const { raw, itemPath } = stack.pop()!;
    const item = asRecord(raw);
    if (!item || visited.has(item)) continue;
    visited.add(item);

    const linkId = typeof item.linkId === 'string' ? item.linkId : '';
    if (linkId) {
      const baseItem = baseItemMap.get(linkId);
      if (!baseItem) {
        if (derivationType === 'compliesWith') {
          issues.push(createValidationIssue({
            code: 'questionnaire-derivation-item-not-found',
            path: itemPath,
            resourceType: 'Questionnaire',
            customMessage: `No item with linkId '${linkId}' found in questionnaire '${derivedUrl}'`,
            severityOverride: 'error',
          }));
        }
        continue;
      }

      validateDerivedItemCompatibility(item, baseItem, linkId, itemPath, derivedUrl, issues);
    }

    if (Array.isArray(item.item)) {
      for (let i = item.item.length - 1; i >= 0; i--) {
        stack.push({ raw: item.item[i], itemPath: `${itemPath}.item[${i}]` });
      }
    }
  }
}

function validateDerivedItemCompatibility(
  item: Record<string, unknown>,
  baseItem: Record<string, unknown>,
  linkId: string,
  itemPath: string,
  derivedUrl: string,
  issues: ValidationIssue[],
): void {
  const baseType = typeof baseItem.type === 'string' ? baseItem.type : undefined;
  const derivedType = typeof item.type === 'string' ? item.type : undefined;
  if (baseType && derivedType && !isDerivedItemTypeCompatible(baseType, derivedType)) {
    issues.push(createValidationIssue({
      code: 'questionnaire-derivation-type-incompatible',
      path: `${itemPath}.type`,
      resourceType: 'Questionnaire',
      customMessage:
        `The item with linkId '${linkId}' found in questionnaire '${derivedUrl}' ` +
        `has the type '${baseType}', and this cannot change to '${derivedType}'`,
      severityOverride: 'error',
    }));
  }

  if (baseItem.repeats !== true && item.repeats === true) {
    issues.push(createValidationIssue({
      code: 'questionnaire-derivation-repeats-incompatible',
      path: `${itemPath}.repeats`,
      resourceType: 'Questionnaire',
      customMessage:
        `The item with linkId '${linkId}' found in questionnaire '${derivedUrl}' ` +
        'does not repeat, so it cannot repeat here',
      severityOverride: 'error',
    }));
  }

  if (baseItem.required === true && item.required !== true) {
    issues.push(createValidationIssue({
      code: 'questionnaire-derivation-required-incompatible',
      path: `${itemPath}.required`,
      resourceType: 'Questionnaire',
      customMessage:
        `The item with linkId '${linkId}' found in questionnaire '${derivedUrl}' ` +
        'is required, so it must be required here',
      severityOverride: 'error',
    }));
  }

  if (typeof baseItem.maxLength === 'number' && typeof item.maxLength === 'number' && item.maxLength > baseItem.maxLength) {
    issues.push(createValidationIssue({
      code: 'questionnaire-derivation-maxlength-incompatible',
      path: `${itemPath}.maxLength`,
      resourceType: 'Questionnaire',
      customMessage:
        `The item with linkId '${linkId}' found in questionnaire '${derivedUrl}' ` +
        `has maxLength ${baseItem.maxLength}, so maxLength ${item.maxLength} is not valid`,
      severityOverride: 'error',
    }));
  }

  validateDerivedAnswerOptions(item, baseItem, linkId, itemPath, derivedUrl, issues);
}

function validateDerivedAnswerOptions(
  item: Record<string, unknown>,
  baseItem: Record<string, unknown>,
  linkId: string,
  itemPath: string,
  derivedUrl: string,
  issues: ValidationIssue[],
): void {
  const baseOptions = Array.isArray(baseItem.answerOption) ? baseItem.answerOption : [];
  const derivedOptions = Array.isArray(item.answerOption) ? item.answerOption : [];
  if (baseOptions.length === 0 || derivedOptions.length === 0) return;

  for (let i = 0; i < derivedOptions.length; i++) {
    const derivedOpt = asRecord(derivedOptions[i]);
    if (!derivedOpt) continue;
    const matched = baseOptions.some(rawBase => {
      const baseOpt = asRecord(rawBase);
      return baseOpt ? answerOptionsMatch(baseOpt, derivedOpt) : false;
    });
    if (!matched) {
      issues.push(createValidationIssue({
        code: 'questionnaire-derivation-answer-option-invalid',
        path: `${itemPath}.answerOption[${i}]`,
        resourceType: 'Questionnaire',
        customMessage:
          `The item with linkId '${linkId}' found in questionnaire '${derivedUrl}' ` +
          'does not have this answerOption, so it is not valid',
        severityOverride: 'error',
      }));
    }
  }
}

function answerOptionsMatch(baseOpt: Record<string, unknown>, derivedOpt: Record<string, unknown>): boolean {
  const baseCoding = asRecord(baseOpt.valueCoding);
  const derivedCoding = asRecord(derivedOpt.valueCoding);
  if (baseCoding && derivedCoding) {
    return baseCoding.system === derivedCoding.system && baseCoding.code === derivedCoding.code;
  }
  if (baseOpt.valueInteger !== undefined && derivedOpt.valueInteger !== undefined) {
    return baseOpt.valueInteger === derivedOpt.valueInteger;
  }
  if (baseOpt.valueDate !== undefined && derivedOpt.valueDate !== undefined) {
    return baseOpt.valueDate === derivedOpt.valueDate;
  }
  if (baseOpt.valueTime !== undefined && derivedOpt.valueTime !== undefined) {
    return baseOpt.valueTime === derivedOpt.valueTime;
  }
  if (baseOpt.valueString !== undefined && derivedOpt.valueString !== undefined) {
    return baseOpt.valueString === derivedOpt.valueString;
  }
  const baseRef = asRecord(baseOpt.valueReference);
  const derivedRef = asRecord(derivedOpt.valueReference);
  if (baseRef && derivedRef) {
    return baseRef.reference === derivedRef.reference;
  }
  return false;
}

function isDerivedItemTypeCompatible(baseType: string, derivedType: string): boolean {
  if (baseType === derivedType) return true;
  if (baseType === 'text' && derivedType === 'string') return true;
  if (baseType === 'dateTime' && derivedType === 'date') return true;
  if (baseType === 'decimal' && derivedType === 'integer') return true;
  if (baseType === 'open-choice' && derivedType === 'choice') return true;
  return false;
}

function extractDerivationType(sidecar: unknown): string | undefined {
  const record = asRecord(sidecar);
  if (!record || !Array.isArray(record.extension)) return undefined;
  for (const rawExt of record.extension) {
    const ext = asRecord(rawExt);
    if (ext?.url !== DERIVATION_TYPE_EXT_URL) continue;
    const coding = asRecord(ext.valueCoding);
    if (typeof coding?.code === 'string' && coding.code.length > 0) return coding.code;
    if (typeof ext.valueCode === 'string' && ext.valueCode.length > 0) return ext.valueCode;
  }
  return undefined;
}

function indexItemsByLinkId(items: unknown[]): Map<string, Record<string, unknown>> {
  const map = new Map<string, Record<string, unknown>>();
  const stack: unknown[] = [...items].reverse();
  const visited = new WeakSet<object>();
  while (stack.length > 0) {
    const item = asRecord(stack.pop());
    if (!item || visited.has(item)) continue;
    visited.add(item);
    if (typeof item.linkId === 'string' && item.linkId.length > 0) {
      map.set(item.linkId, item);
    }
    if (Array.isArray(item.item)) {
      for (let i = item.item.length - 1; i >= 0; i--) stack.push(item.item[i]);
    }
  }
  return map;
}

function isQuestionnaireRecord(value: unknown): value is Record<string, unknown> {
  const record = asRecord(value);
  return record?.resourceType === 'Questionnaire';
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}
