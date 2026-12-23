import type { ValidationIssue } from '@records-fhir/validation-types';
import { createValidationIssue } from '../issues/index.js';
import type { QuestionnaireQuantity, QuestionnaireResponseAnswer, QuestionnaireResponseItem } from './terminology-api-client.js';
import type { ValueSetCache } from './valueset-cache.js';
import { versionedCacheKey } from './valueset-types.js';

export function validateQuestionnaireQuantityAnswer(
    quantity: QuestionnaireQuantity,
    extensions: Array<Record<string, unknown>>,
    answerPath: string,
    cache?: ValueSetCache,
): ValidationIssue[] {
    const issues: ValidationIssue[] = [];
    const unitOptionUrl = 'http://hl7.org/fhir/StructureDefinition/questionnaire-unitOption';
    const unitValueSetUrl = 'http://hl7.org/fhir/StructureDefinition/questionnaire-unitValueSet';
    const minQuantityUrl = 'http://hl7.org/fhir/uv/sdc/StructureDefinition/sdc-questionnaire-minQuantity';
    const maxQuantityUrl = 'http://hl7.org/fhir/uv/sdc/StructureDefinition/sdc-questionnaire-maxQuantity';

    const unitOptions = extensions
        .filter(e => e?.url === unitOptionUrl)
        .map(e => e.valueCoding as { system?: string; code?: string; display?: string } | undefined)
        .filter((c): c is { system?: string; code?: string; display?: string } => !!c);

    if (unitOptions.length > 0) {
        const matches = unitOptions.some(opt =>
            (opt.system === undefined || opt.system === quantity.system)
            && opt.code === quantity.code,
        );
        if (!matches) {
            const allowed = unitOptions.map(o => `${o.display ?? o.code} (UCUM#${o.code})`).join(',');
            issues.push(createValidationIssue({
                code: 'invariant',
                path: answerPath,
                resourceType: 'QuestionnaireResponse',
                customMessage:
                    `The quantity${formatQuantityUnitOnly(quantity)} has a unit ` +
                    `that is not valid (allowed = ${allowed})`,
                severityOverride: 'error',
            }));
        }
    }

    const unitValueSetExt = extensions.find(e => e?.url === unitValueSetUrl);
    const unitVs = typeof unitValueSetExt?.valueCanonical === 'string'
        ? unitValueSetExt.valueCanonical
        : (typeof unitValueSetExt?.valueUri === 'string' ? unitValueSetExt.valueUri : undefined);
    if (unitVs) {
        issues.push(...validateQuantityUnitValueSet(quantity, unitVs, answerPath, cache));
    }

    for (const ext of extensions) {
        if (ext?.url !== minQuantityUrl && ext?.url !== maxQuantityUrl) continue;
        const bound = asQuestionnaireQuantity(ext.valueQuantity);
        if (!bound) continue;
        issues.push(...compareQuantityBound(quantity, bound, ext.url === minQuantityUrl, answerPath));
    }

    return issues;
}

function validateQuantityUnitValueSet(
    quantity: QuestionnaireQuantity,
    valueSetUrl: string,
    answerPath: string,
    cache?: ValueSetCache,
): ValidationIssue[] {
    if (!quantity.code) {
        return [createUnitNotInValueSetIssue(quantity, valueSetUrl, answerPath)];
    }
    if (!cache) return [];

    const [baseUrl, requestedVersion] = valueSetUrl.split('|');
    const expanded = cache.getExpandedCodesForMembership(valueSetUrl)
        ?? cache.getExpandedCodesForMembership(baseUrl);
    if (expanded && expanded.size > 0) {
        const fullCode = quantity.system ? `${quantity.system}|${quantity.code}` : quantity.code;
        if (!expanded.has(fullCode) && !expanded.has(quantity.code)) {
            return [createUnitNotInValueSetIssue(quantity, valueSetUrl, answerPath)];
        }
        return [];
    }

    const fhirVersion = cache.sourceContexts.context()?.fhirVersion;
    const scopedKey = versionedCacheKey(baseUrl, requestedVersion || undefined, fhirVersion);
    const vs = cache.getValueSetFile(scopedKey)
        ?? cache.getValueSetFile(valueSetUrl)
        ?? cache.getValueSetFile(baseUrl);
    const includes = vs?.compose?.include;
    if (Array.isArray(includes) && includes.length > 0
        && includes.every(inc => typeof inc.system === 'string' && !inc.valueSet?.length)) {
        const allowedSystems = new Set(includes.map(inc => inc.system as string));
        if (!quantity.system || !allowedSystems.has(quantity.system)) {
            return [createUnitNotInValueSetIssue(quantity, valueSetUrl, answerPath)];
        }
    }
    return [];
}

function createUnitNotInValueSetIssue(
    quantity: QuestionnaireQuantity,
    valueSetUrl: string,
    answerPath: string,
): ValidationIssue {
    return createValidationIssue({
        code: 'invariant',
        path: answerPath,
        resourceType: 'QuestionnaireResponse',
        customMessage:
            `The quantity${formatQuantityUnitOnly(quantity)} has a unit ` +
            `that is not in the unit value set '${valueSetUrl}'`,
        severityOverride: 'error',
    });
}

function formatQuantityUnitOnly(q: QuestionnaireQuantity): string {
    if (q.code) return ` (UCUM#${q.code})`;
    if (q.unit) return ` (${q.unit})`;
    return '';
}

function formatQuantityForMessage(q: QuestionnaireQuantity): string {
    const value = q.value;
    const unit = q.unit ?? '';
    const code = q.code;
    const base = `${value} ${unit}`.trimEnd();
    return code ? `${base} (UCUM#${code})` : base;
}

function compareQuantityBound(
    actual: QuestionnaireQuantity,
    bound: QuestionnaireQuantity,
    isMin: boolean,
    answerPath: string,
): ValidationIssue[] {
    const label = isMin ? 'minimum' : 'maximum';
    const actualHasUcum = !!(actual.system && actual.code);
    const boundHasUcum = !!(bound.system && bound.code);

    if (!actualHasUcum || !boundHasUcum) {
        return [createValidationIssue({
            code: 'invariant',
            path: answerPath,
            resourceType: 'QuestionnaireResponse',
            customMessage:
                `The quantity${formatQuantityUnitOnly(actual)} cannot be compared to the ` +
                `allowed ${label} of ${formatQuantityForMessage(bound)} ` +
                'because no formal units are specified',
            severityOverride: 'error',
        })];
    }

    const actualValue = typeof actual.value === 'number' ? actual.value : Number(actual.value);
    const boundValue = typeof bound.value === 'number' ? bound.value : Number(bound.value);
    if (!Number.isFinite(actualValue) || !Number.isFinite(boundValue)) return [];

    const converted = convertUcumValue(actualValue, actual.code!, bound.code!);
    if (converted === null || !Number.isFinite(converted)) {
        return [createValidationIssue({
            code: 'invariant',
            path: answerPath,
            resourceType: 'QuestionnaireResponse',
            customMessage:
                `The quantity${formatQuantityUnitOnly(actual)} cannot be compared to the ` +
                `allowed ${label} of ${formatQuantityForMessage(bound)}`,
            severityOverride: 'error',
        })];
    }

    const violates = isMin ? converted < boundValue : converted > boundValue;
    if (!violates) return [];

    const cmp = isMin ? 'less than' : 'greater than';
    return [createValidationIssue({
        code: 'invariant',
        path: answerPath,
        resourceType: 'QuestionnaireResponse',
        customMessage:
            `The quantity${formatQuantityUnitOnly(actual)} is ${cmp} the ` +
            `allowed ${label} of ${formatQuantityForMessage(bound)}`,
        severityOverride: 'error',
    })];
}

function asQuestionnaireQuantity(value: unknown): QuestionnaireQuantity | undefined {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const quantity = value as Record<string, unknown>;
    if (quantity.value !== undefined && typeof quantity.value !== 'number') return undefined;
    for (const field of ['unit', 'system', 'code'] as const) {
        if (quantity[field] !== undefined && typeof quantity[field] !== 'string') return undefined;
    }
    return {
        ...quantity,
        value: typeof quantity.value === 'number' ? quantity.value : undefined,
        unit: typeof quantity.unit === 'string' ? quantity.unit : undefined,
        system: typeof quantity.system === 'string' ? quantity.system : undefined,
        code: typeof quantity.code === 'string' ? quantity.code : undefined,
    };
}

function convertUcumValue(value: number, fromCode: string, toCode: string): number | null {
    if (fromCode === toCode) return value;
    const families: Record<string, Record<string, number>> = {
        length: {
            'm': 1, 'km': 1000, 'cm': 0.01, 'mm': 0.001, 'um': 1e-6, 'nm': 1e-9,
            '[in_i]': 0.0254, '[ft_i]': 0.3048, '[yd_i]': 0.9144, '[mi_i]': 1609.344,
        },
        mass: {
            'g': 1, 'kg': 1000, 'mg': 0.001, 'ug': 1e-6, 'ng': 1e-9,
            '[lb_av]': 453.59237, '[oz_av]': 28.349523125,
        },
        time: {
            's': 1, 'min': 60, 'h': 3600, 'd': 86400, 'wk': 604800,
            'mo': 2629800, 'a': 31557600, 'ms': 0.001,
        },
        volume: {
            'L': 1, 'mL': 0.001, 'dL': 0.1, 'uL': 1e-6,
        },
    };
    for (const units of Object.values(families)) {
        if (!Object.hasOwn(units, fromCode) || !Object.hasOwn(units, toCode)) continue;
        const from = units[fromCode];
        const to = units[toCode];
        if (from !== undefined && to !== undefined) {
            return (value * from) / to;
        }
    }
    return null;
}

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
