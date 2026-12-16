import type { ValidationIssue } from '@records-fhir/validation-types';
import { createValidationIssue } from '../issues/index.js';
import type { ValueSetCache } from './valueset-cache.js';

const ITEM_CONTROL_EXT_URL = 'http://hl7.org/fhir/StructureDefinition/questionnaire-itemControl';
const ITEM_CONTROL_VALUESET_URL = 'http://hl7.org/fhir/ValueSet/questionnaire-item-control';
const ITEM_CONTROL_SYSTEM_URL = 'http://hl7.org/fhir/questionnaire-item-control';

const MISSING_SYSTEM_MESSAGE =
  'Coding has no system. A code with no system has no defined meaning, ' +
  'and it cannot be validated. A system should be provided';

/** Standard FHIR R4/R4B/R5 Questionnaire Item UI Control Codes. */
const STANDARD_ITEM_CONTROL_CODES: ReadonlySet<string> = new Set([
  'group', 'list', 'table', 'htable', 'gtable', 'atable', 'grid',
  'header', 'footer', 'page', 'tab-container',
  'text', 'display', 'inline', 'prompt', 'unit', 'lower', 'upper', 'flyover', 'help', 'legal',
  'question', 'autocomplete', 'drop-down', 'check-box', 'lookup', 'radio-button', 'slider', 'spinner', 'text-box',
]);

/**
 * Validate that every Coding answer in a QuestionnaireResponse carries a
 * system when a code is asserted, including items whose linkId was not found
 * in the Questionnaire or when no Questionnaire is resolved.
 */
export function validateQuestionnaireResponseCodingSystems(
  items: unknown[],
  basePath: string,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  walkResponseItems(items, basePath, issues);
  return issues;
}

function walkResponseItems(
  items: unknown[],
  basePath: string,
  issues: ValidationIssue[],
): void {
  const stack: Array<{ items: unknown[]; basePath: string }> = [{ items, basePath }];
  const visited = new WeakSet<object>();

  while (stack.length > 0) {
    const frame = stack.pop()!;
    const childFrames: Array<{ items: unknown[]; basePath: string }> = [];

    for (let i = 0; i < frame.items.length; i++) {
      const item = asRecord(frame.items[i]);
      if (!item || visited.has(item)) continue;
      visited.add(item);
      const itemPath = `${frame.basePath}[${i}]`;

      if (Array.isArray(item.answer)) {
        for (let j = 0; j < item.answer.length; j++) {
          const answer = asRecord(item.answer[j]);
          if (!answer || visited.has(answer)) continue;
          visited.add(answer);
          const answerPath = `${itemPath}.answer[${j}]`;
          const coding = asRecord(answer.valueCoding);
          if (coding && hasCodeWithoutSystem(coding)) {
            issues.push(createMissingSystemIssue(
              `${answerPath}.valueCoding`,
              'QuestionnaireResponse',
              coding,
            ));
          }
          if (Array.isArray(answer.item)) {
            childFrames.push({ items: answer.item, basePath: `${answerPath}.item` });
          }
        }
      }

      if (Array.isArray(item.item)) {
        childFrames.push({ items: item.item, basePath: `${itemPath}.item` });
      }
    }

    for (let k = childFrames.length - 1; k >= 0; k--) {
      stack.push(childFrames[k]);
    }
  }
}

/**
 * Validate Questionnaire item Codings (`item.code`, `item.answerOption.valueCoding`,
 * `item.extension` CodeableConcept/Coding) and the `questionnaire-itemControl`
 * extensible ValueSet binding.
 */
export function validateQuestionnaireItemCodingsAndControls(
  items: unknown[],
  basePath: string,
  cache: ValueSetCache,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  walkQuestionnaireItems(items, basePath, cache, issues);
  return issues;
}

function walkQuestionnaireItems(
  items: unknown[],
  basePath: string,
  cache: ValueSetCache,
  issues: ValidationIssue[],
): void {
  const stack: Array<{ items: unknown[]; basePath: string }> = [{ items, basePath }];
  const visited = new WeakSet<object>();

  while (stack.length > 0) {
    const frame = stack.pop()!;
    const childFrames: Array<{ items: unknown[]; basePath: string }> = [];

    for (let i = 0; i < frame.items.length; i++) {
      const item = asRecord(frame.items[i]);
      if (!item || visited.has(item)) continue;
      visited.add(item);
      const itemPath = `${frame.basePath}[${i}]`;

      if (Array.isArray(item.extension)) {
        validateItemExtensions(item.extension, `${itemPath}.extension`, cache, issues);
      }

      if (Array.isArray(item.code)) {
        for (let j = 0; j < item.code.length; j++) {
          const coding = asRecord(item.code[j]);
          if (coding && hasCodeWithoutSystem(coding)) {
            issues.push(createMissingSystemIssue(`${itemPath}.code[${j}]`, 'Questionnaire', coding));
          }
        }
      }

      if (Array.isArray(item.answerOption)) {
        for (let j = 0; j < item.answerOption.length; j++) {
          const option = asRecord(item.answerOption[j]);
          const coding = asRecord(option?.valueCoding);
          if (coding && hasCodeWithoutSystem(coding)) {
            issues.push(createMissingSystemIssue(
              `${itemPath}.answerOption[${j}].valueCoding`,
              'Questionnaire',
              coding,
            ));
          }
        }
      }

      if (Array.isArray(item.enableWhen)) {
        for (let j = 0; j < item.enableWhen.length; j++) {
          const condition = asRecord(item.enableWhen[j]);
          const coding = asRecord(condition?.answerCoding);
          if (coding && hasCodeWithoutSystem(coding)) {
            issues.push(createMissingSystemIssue(
              `${itemPath}.enableWhen[${j}].answerCoding`,
              'Questionnaire',
              coding,
            ));
          }
        }
      }

      if (Array.isArray(item.item)) {
        childFrames.push({ items: item.item, basePath: `${itemPath}.item` });
      }
    }

    for (let k = childFrames.length - 1; k >= 0; k--) {
      stack.push(childFrames[k]);
    }
  }
}

function validateItemExtensions(
  extensions: unknown[],
  basePath: string,
  cache: ValueSetCache,
  issues: ValidationIssue[],
): void {
  for (let i = 0; i < extensions.length; i++) {
    const ext = asRecord(extensions[i]);
    if (!ext) continue;
    const extPath = `${basePath}[${i}]`;

    const cc = asRecord(ext.valueCodeableConcept);
    if (cc && Array.isArray(cc.coding)) {
      for (let j = 0; j < cc.coding.length; j++) {
        const coding = asRecord(cc.coding[j]);
        if (coding && hasCodeWithoutSystem(coding)) {
          issues.push(createMissingSystemIssue(
            `${extPath}.valueCodeableConcept.coding[${j}]`,
            'Questionnaire',
            coding,
          ));
        }
      }
      if (ext.url === ITEM_CONTROL_EXT_URL) {
        validateItemControlCodeableConcept(cc.coding, `${extPath}.valueCodeableConcept`, cache, issues);
      }
    }

    const coding = asRecord(ext.valueCoding);
    if (coding && hasCodeWithoutSystem(coding)) {
      issues.push(createMissingSystemIssue(`${extPath}.valueCoding`, 'Questionnaire', coding));
    }
  }
}

function validateItemControlCodeableConcept(
  codings: unknown[],
  valuePath: string,
  cache: ValueSetCache,
  issues: ValidationIssue[],
): void {
  const validCodings = codings
    .map(asRecord)
    .filter((c): c is Record<string, unknown> => Boolean(c && typeof c.code === 'string' && c.code.length > 0));
  if (validCodings.length === 0) return;

  const expanded = cache.getExpandedCodesForMembership(ITEM_CONTROL_VALUESET_URL);
  const matched = validCodings.some(coding => isValidItemControlCoding(coding, expanded));
  if (matched) return;

  const first = validCodings[0];
  const hasSystem = typeof first.system === 'string' && first.system.trim().length > 0;
  const codeSummary = validCodings
    .map(c => `${typeof c.system === 'string' && c.system.length > 0 ? c.system : 'null'}#${String(c.code)}`)
    .join(', ');

  issues.push(createValidationIssue({
    code: 'terminology-binding-extensible',
    path: valuePath,
    resourceType: 'Questionnaire',
    aspectOverride: 'terminology',
    severityOverride: 'warning',
    customMessage:
      "None of the codings provided are in the value set 'Questionnaire Item UI Control Codes Value Set' " +
      `(${ITEM_CONTROL_VALUESET_URL}), and a coding SHALL come from this value set unless it has no suitable code ` +
      `(codes = ${codeSummary})`,
    details: {
      code: String(first.code),
      ...(hasSystem ? { system: String(first.system) } : {}),
      valueSet: ITEM_CONTROL_VALUESET_URL,
      strength: 'extensible',
      fieldPath: valuePath,
    },
  }));
}

function isValidItemControlCoding(
  coding: Record<string, unknown>,
  expanded: ReadonlySet<string> | undefined,
): boolean {
  const code = typeof coding.code === 'string' ? coding.code : '';
  const system = typeof coding.system === 'string' ? coding.system : '';
  if (!code || !system) return false;

  if (expanded && expanded.size > 0) {
    return expanded.has(`${system}|${code}`);
  }
  return system === ITEM_CONTROL_SYSTEM_URL && STANDARD_ITEM_CONTROL_CODES.has(code);
}

function hasCodeWithoutSystem(coding: Record<string, unknown>): boolean {
  return typeof coding.code === 'string'
    && coding.code.length > 0
    && (typeof coding.system !== 'string' || coding.system.trim().length === 0);
}

function createMissingSystemIssue(
  path: string,
  resourceType: 'Questionnaire' | 'QuestionnaireResponse',
  coding: Record<string, unknown>,
): ValidationIssue {
  return createValidationIssue({
    code: 'terminology-coding-missing-system',
    path,
    resourceType,
    aspectOverride: 'terminology',
    severityOverride: 'warning',
    customMessage: MISSING_SYSTEM_MESSAGE,
    details: {
      code: String(coding.code),
      fieldPath: path,
      ...(typeof coding.display === 'string' ? { display: coding.display } : {}),
    },
  });
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}
