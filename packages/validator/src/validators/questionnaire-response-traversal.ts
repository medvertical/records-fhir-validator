import type {
  QuestionnaireQuantity,
  QuestionnaireResponseAnswer,
  QuestionnaireResponseItem,
} from './questionnaire-types.js';

export interface QuestionnaireResponseScopeNode {
  items: unknown[];
  parent?: QuestionnaireResponseScopeNode;
}

export type QuestionnaireResponseItemVisitor = (
  item: QuestionnaireResponseItem,
  path: string,
  scope?: QuestionnaireResponseScopeNode,
) => boolean | void;

/** Iterative QuestionnaireResponse traversal, including answer.item branches. */
export function visitQuestionnaireResponseItems(
  items: unknown[],
  basePath: string,
  visitor: QuestionnaireResponseItemVisitor,
): void {
  const rootScope: QuestionnaireResponseScopeNode = { items };
  const pending = responseItemTasks(items, basePath, rootScope);
  const visited = new WeakSet<object>();
  while (pending.length > 0) {
    const { item, path, source, scope } = pending.pop()!;
    if (visited.has(source)) continue;
    visited.add(source);
    if (visitor(item, path, scope) === false) continue;

    if (Array.isArray(item.answer)) {
      for (let answerIndex = item.answer.length - 1; answerIndex >= 0; answerIndex--) {
        const answer = asRecord(item.answer[answerIndex]);
        const nested = answer?.item;
        if (Array.isArray(nested)) {
          pending.push(...responseItemTasks(
            nested,
            `${path}.answer[${answerIndex}].item`,
            { items: nested, parent: scope },
          ));
        }
      }
    }
    if (Array.isArray(item.item)) {
      pending.push(...responseItemTasks(
        item.item,
        `${path}.item`,
        { items: item.item, parent: scope },
      ));
    }
  }
}

type ResponseItemTask = {
  item: QuestionnaireResponseItem;
  path: string;
  source: Record<string, unknown>;
  scope: QuestionnaireResponseScopeNode;
};

function responseItemTasks(
  items: unknown[],
  basePath: string,
  scope: QuestionnaireResponseScopeNode,
): ResponseItemTask[] {
  const tasks: ResponseItemTask[] = [];
  for (let index = items.length - 1; index >= 0; index--) {
    const source = asRecord(items[index]);
    if (source) {
      tasks.push({
        item: normalizeResponseItem(source),
        path: `${basePath}[${index}]`,
        source,
        scope,
      });
    }
  }
  return tasks;
}

function normalizeResponseItem(source: Record<string, unknown>): QuestionnaireResponseItem {
  return {
    ...(typeof source.linkId === 'string' ? { linkId: source.linkId } : {}),
    ...(typeof source.text === 'string' ? { text: source.text } : {}),
    ...(Array.isArray(source.answer)
      ? { answer: source.answer.map(normalizeResponseAnswer) }
      : {}),
    ...(Array.isArray(source.item) ? { item: source.item } : {}),
  };
}

const KNOWN_ANSWER_VALUE_KEYS = new Set([
  'valueBoolean', 'valueDecimal', 'valueInteger', 'valueDate', 'valueDateTime',
  'valueTime', 'valueString', 'valueUri', 'valueAttachment', 'valueCoding',
  'valueQuantity', 'valueReference',
]);

function normalizeResponseAnswer(value: unknown): QuestionnaireResponseAnswer {
  const source = asRecord(value);
  if (!source) return {};

  const coding = normalizeCoding(source.valueCoding);
  const quantity = normalizeQuantity(source.valueQuantity);
  const reference = normalizeReference(source.valueReference);
  const rawKeys = Object.keys(source);
  const unrecognizedValueKeys = rawKeys.filter(key =>
    key.startsWith('value') && !KNOWN_ANSWER_VALUE_KEYS.has(key),
  );
  const hasOtherFhirChildren = rawKeys.some(key =>
    !key.startsWith('value') && !key.startsWith('_value') && key !== 'id',
  );
  return {
    ...(typeof source.valueBoolean === 'boolean' ? { valueBoolean: source.valueBoolean } : {}),
    ...(typeof source.valueDecimal === 'number' ? { valueDecimal: source.valueDecimal } : {}),
    ...(typeof source.valueInteger === 'number' ? { valueInteger: source.valueInteger } : {}),
    ...(typeof source.valueDate === 'string' ? { valueDate: source.valueDate } : {}),
    ...(typeof source.valueDateTime === 'string' ? { valueDateTime: source.valueDateTime } : {}),
    ...(typeof source.valueTime === 'string' ? { valueTime: source.valueTime } : {}),
    ...(typeof source.valueString === 'string' ? { valueString: source.valueString } : {}),
    ...(typeof source.valueUri === 'string' ? { valueUri: source.valueUri } : {}),
    ...(source.valueAttachment !== undefined ? { valueAttachment: source.valueAttachment } : {}),
    ...(coding ? { valueCoding: coding } : {}),
    ...(quantity ? { valueQuantity: quantity } : {}),
    ...(reference ? { valueReference: reference } : {}),
    ...(Array.isArray(source.item) ? { item: source.item } : {}),
    ...(unrecognizedValueKeys.length > 0 ? { unrecognizedValueKeys, hasOtherFhirChildren } : {}),
  };
}

/** A Coding is one whatever it carries: sIRB's populated answers name only a display. */
function normalizeCoding(value: unknown): QuestionnaireResponseAnswer['valueCoding'] | undefined {
  const source = asRecord(value);
  if (!source) return undefined;
  return {
    ...(typeof source.code === 'string' ? { code: source.code } : {}),
    ...(typeof source.system === 'string' ? { system: source.system } : {}),
    ...(typeof source.display === 'string' ? { display: source.display } : {}),
  };
}

function normalizeQuantity(value: unknown): QuestionnaireQuantity | undefined {
  const source = asRecord(value);
  if (!source) return undefined;
  return {
    ...(typeof source.value === 'number' ? { value: source.value } : {}),
    ...(typeof source.unit === 'string' ? { unit: source.unit } : {}),
    ...(typeof source.system === 'string' ? { system: source.system } : {}),
    ...(typeof source.code === 'string' ? { code: source.code } : {}),
  };
}

function normalizeReference(value: unknown): QuestionnaireResponseAnswer['valueReference'] | undefined {
  const source = asRecord(value);
  return source && typeof source.reference === 'string'
    ? { reference: source.reference }
    : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}
