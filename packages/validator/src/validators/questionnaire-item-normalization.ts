import type {
  AnswerOption,
  EnableWhen,
  QuestionnaireExtension,
  QuestionnaireItem,
} from './questionnaire-types.js';

const QUESTIONNAIRE_ITEM_TYPES: ReadonlySet<string> = new Set([
  'group', 'display', 'boolean', 'decimal', 'integer', 'date', 'dateTime',
  'time', 'string', 'text', 'url', 'choice', 'open-choice', 'attachment',
  'reference', 'quantity',
]);

export function normalizeQuestionnaireItem(item: Record<string, unknown>): QuestionnaireItem | undefined {
  if (typeof item.linkId !== 'string' || !isQuestionnaireItemType(item.type)) return undefined;

  const answerOptions = Array.isArray(item.answerOption)
    ? item.answerOption.map(normalizeAnswerOption)
    : undefined;
  const enableWhen = Array.isArray(item.enableWhen)
    ? item.enableWhen.flatMap(entry => {
        const normalized = normalizeEnableWhen(entry);
        return normalized ? [normalized] : [];
      })
    : undefined;
  const extensions = Array.isArray(item.extension)
    ? item.extension.flatMap(entry => {
        const normalized = normalizeQuestionnaireExtension(entry);
        return normalized ? [normalized] : [];
      })
    : undefined;

  return {
    linkId: item.linkId,
    type: item.type,
    ...(typeof item.text === 'string' ? { text: item.text } : {}),
    ...(typeof item.required === 'boolean' ? { required: item.required } : {}),
    ...(typeof item.repeats === 'boolean' ? { repeats: item.repeats } : {}),
    ...(typeof item.readOnly === 'boolean' ? { readOnly: item.readOnly } : {}),
    ...(typeof item.maxLength === 'number' ? { maxLength: item.maxLength } : {}),
    ...(answerOptions ? { answerOption: answerOptions } : {}),
    ...(typeof item.answerValueSet === 'string' ? { answerValueSet: item.answerValueSet } : {}),
    ...(enableWhen ? { enableWhen } : {}),
    ...(item.enableBehavior === 'all' || item.enableBehavior === 'any'
      ? { enableBehavior: item.enableBehavior }
      : {}),
    ...(extensions ? { extension: extensions } : {}),
    ...(Array.isArray(item.item) ? { item: item.item } : {}),
  };
}

function isQuestionnaireItemType(value: unknown): value is QuestionnaireItem['type'] {
  return typeof value === 'string' && QUESTIONNAIRE_ITEM_TYPES.has(value);
}

function normalizeAnswerOption(value: unknown): AnswerOption {
  const option = asRecord(value);
  if (!option) return {};
  const coding = asRecord(option.valueCoding);
  const reference = asRecord(option.valueReference);
  const extensions = Array.isArray(option.extension)
    ? option.extension.flatMap(entry => {
        const extension = asRecord(entry);
        return extension && typeof extension.url === 'string'
          ? [{ url: extension.url, ...(typeof extension.valueBoolean === 'boolean' ? { valueBoolean: extension.valueBoolean } : {}) }]
          : [];
      })
    : undefined;
  return {
    ...(typeof option.valueInteger === 'number' ? { valueInteger: option.valueInteger } : {}),
    ...(typeof option.valueDate === 'string' ? { valueDate: option.valueDate } : {}),
    ...(typeof option.valueTime === 'string' ? { valueTime: option.valueTime } : {}),
    ...(typeof option.valueString === 'string' ? { valueString: option.valueString } : {}),
    ...(coding && typeof coding.code === 'string' ? { valueCoding: {
      code: coding.code,
      ...(typeof coding.system === 'string' ? { system: coding.system } : {}),
      ...(typeof coding.display === 'string' ? { display: coding.display } : {}),
    } } : {}),
    ...(reference && typeof reference.reference === 'string' ? { valueReference: { reference: reference.reference } } : {}),
    ...(extensions ? { extension: extensions } : {}),
  };
}

function normalizeEnableWhen(value: unknown): EnableWhen | undefined {
  const condition = asRecord(value);
  if (!condition || typeof condition.question !== 'string' || !isEnableWhenOperator(condition.operator)) {
    return undefined;
  }
  const coding = asRecord(condition.answerCoding);
  const quantity = asRecord(condition.answerQuantity);
  const reference = asRecord(condition.answerReference);
  return {
    question: condition.question, operator: condition.operator,
    ...(typeof condition.answerBoolean === 'boolean' ? { answerBoolean: condition.answerBoolean } : {}),
    ...(typeof condition.answerDecimal === 'number' ? { answerDecimal: condition.answerDecimal } : {}),
    ...(typeof condition.answerInteger === 'number' ? { answerInteger: condition.answerInteger } : {}),
    ...(typeof condition.answerDate === 'string' ? { answerDate: condition.answerDate } : {}),
    ...(typeof condition.answerDateTime === 'string' ? { answerDateTime: condition.answerDateTime } : {}),
    ...(typeof condition.answerTime === 'string' ? { answerTime: condition.answerTime } : {}),
    ...(typeof condition.answerString === 'string' ? { answerString: condition.answerString } : {}),
    ...(coding && typeof coding.code === 'string' ? { answerCoding: { code: coding.code, ...(typeof coding.system === 'string' ? { system: coding.system } : {}) } } : {}),
    ...(quantity && typeof quantity.value === 'number' ? { answerQuantity: { value: quantity.value, ...(typeof quantity.unit === 'string' ? { unit: quantity.unit } : {}) } } : {}),
    ...(reference && typeof reference.reference === 'string' ? { answerReference: { reference: reference.reference } } : {}),
  };
}

function isEnableWhenOperator(value: unknown): value is EnableWhen['operator'] {
  return value === 'exists' || value === '=' || value === '!=' || value === '>'
    || value === '<' || value === '>=' || value === '<=';
}

function normalizeQuestionnaireExtension(value: unknown): QuestionnaireExtension | undefined {
  const source = asRecord(value);
  if (!source) return undefined;
  const extension: QuestionnaireExtension = {};
  for (const [key, entry] of Object.entries(source)) {
    if (key !== 'url') extension[key] = entry;
  }
  if (typeof source.url === 'string') extension.url = source.url;
  return extension;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}
