export const PRIMITIVE_TYPE_CODES = new Set<string>([
  'string', 'code', 'markdown', 'id', 'uri', 'url', 'canonical', 'oid', 'uuid', 'xhtml',
  'integer', 'unsignedInt', 'positiveInt', 'integer64',
  'decimal', 'boolean',
  'date', 'dateTime', 'instant', 'time',
  'base64Binary',
]);

const QUANTITY_SPECIALIZATIONS = new Set([
  'Age', 'Count', 'Distance', 'Duration', 'MoneyQuantity', 'SimpleQuantity',
]);

const REFERENCE_KEYS = new Set(['id', 'extension', 'reference', '_reference', 'type', '_type', 'identifier', 'display', '_display']);
const CODEABLE_CONCEPT_KEYS = new Set(['id', 'extension', 'coding', 'text']);
const CODING_KEYS = new Set(['id', 'extension', 'system', 'version', 'code', 'display', 'userSelected']);
const QUANTITY_KEYS = new Set(['id', 'extension', 'value', 'comparator', 'unit', 'system', 'code']);
const IDENTIFIER_KEYS = new Set(['id', 'extension', 'use', '_use', 'type', 'system', '_system', 'value', '_value', 'period', 'assigner']);
const RATIO_KEYS = new Set(['id', 'extension', 'numerator', 'denominator']);
const RANGE_KEYS = new Set(['id', 'extension', 'low', 'high']);
const SAMPLED_DATA_KEYS = new Set(['id', 'extension', 'origin', 'period', 'factor', 'lowerLimit', 'upperLimit', 'dimensions', 'data', '_data']);

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isExtensionOnlyObject(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length > 0 && keys.every(k => k === 'extension' || k === 'id');
}

export function matchesQuantityTypeShape(expectedType: string, value: unknown): boolean {
  // A valid Quantity does not need to carry `unit`. Choice values also carry
  // their specialization only in the property name the slicing read past.
  if (expectedType !== 'Quantity' && !QUANTITY_SPECIALIZATIONS.has(expectedType)) return false;
  if (!isRecord(value)) return false;
  if (!Object.keys(value).every(key => QUANTITY_KEYS.has(key))) return false;
  return typeof value.value === 'number'
    || typeof value.comparator === 'string'
    || typeof value.unit === 'string'
    || typeof value.code === 'string';
}

export function matchesComplexDatatypeShape(expectedType: string, value: unknown): boolean {
  switch (expectedType) {
    case 'CodeableConcept':
      return isCodeableConceptLike(value);
    case 'Coding':
      return isCodingLike(value);
    case 'Ratio':
      return isShapedLike(value, RATIO_KEYS, ['numerator', 'denominator']);
    case 'Range':
      return isShapedLike(value, RANGE_KEYS, ['low', 'high']);
    case 'SampledData':
      return isShapedLike(value, SAMPLED_DATA_KEYS, ['origin', 'period', 'dimensions']);
    case 'Identifier':
      return isIdentifierLike(value);
    case 'Reference':
      return isReferenceLike(value);
    default:
      return false;
  }
}

function isCodeableConceptLike(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (!Object.keys(value).every(key => CODEABLE_CONCEPT_KEYS.has(key))) return false;
  return Array.isArray(value.coding) || typeof value.text === 'string';
}

function isCodingLike(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (!Object.keys(value).every(key => CODING_KEYS.has(key))) return false;
  return ['system', 'version', 'code', 'display', 'userSelected'].some(key => key in value);
}

function isIdentifierLike(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (!Object.keys(value).every(key => IDENTIFIER_KEYS.has(key))) return false;
  // Identifier.value is a string; numeric `value` indicates Quantity-shaped data.
  if (value.value !== undefined && typeof value.value !== 'string') return false;
  return ['use', 'type', 'system', 'value', 'period', 'assigner'].some(key => value[key] !== undefined);
}

function isShapedLike(value: unknown, allowedKeys: Set<string>, identifyingKeys: string[]): boolean {
  if (!isRecord(value)) return false;
  if (!Object.keys(value).every(key => allowedKeys.has(key))) return false;
  return identifyingKeys.some(key => value[key] !== undefined);
}

function isReferenceLike(value: unknown): boolean {
  if (!isRecord(value) || !Object.keys(value).every(key => REFERENCE_KEYS.has(key))) return false;
  return typeof value.reference === 'string' || typeof value.type === 'string'
    || isRecord(value.identifier) || typeof value.display === 'string';
}
