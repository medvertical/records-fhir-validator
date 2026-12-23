import { getPrimitiveSidecar, resolveFhirSegmentValue } from '../core/fhir-primitive-sidecar.js';
import { KNOWN_FHIR_RESOURCE_TYPES } from '../reference/reference-resource-types.js';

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

/**
 * A discriminator path may traverse a reference: `item.resolve().code` reads
 * the Reference at `item`, resolves it, and evaluates `code` on the target.
 * `resolve()` and `$this.resolve()` read the sliced element itself.
 */
export interface ResolveDiscriminatorStep {
  /** Where the Reference lives relative to the sliced element; `$this` for the element itself. */
  referencePath: string;
  /** Path evaluated on the resolved target; empty for the target as a whole. */
  remainder: string;
}

const RESOLVE_CALL = 'resolve()';

/** Translate a choice cast to its SD path or its concrete FHIR JSON property; keep Resource type filters intact. */
export function normalizeChoiceDiscriminatorPath(path: string, representation: 'definition' | 'instance'): string {
  return path.replace(/([A-Za-z][A-Za-z0-9]*)\.ofType\((?:FHIR\.)?([A-Za-z][A-Za-z0-9]*)\)/g,
    (match, property: string, type: string) => {
      if (KNOWN_FHIR_RESOURCE_TYPES.has(type) || type === 'Resource' || type === 'DomainResource') {
        return representation === 'definition' ? property : match;
      }
      return representation === 'definition'
        ? `${property}[x]`
        : `${property}${type[0].toUpperCase()}${type.slice(1)}`;
    });
}

export function splitResolveDiscriminatorPath(path: string): ResolveDiscriminatorStep | null {
  const normalized = path.startsWith('$this.') ? path.slice('$this.'.length) : path;
  const marker = normalized.indexOf(RESOLVE_CALL);
  if (marker === -1) return null;
  const head = normalized.slice(0, marker);
  if (head !== '' && !head.endsWith('.')) return null;
  return {
    referencePath: head === '' ? '$this' : head.slice(0, -1),
    remainder: normalized.slice(marker + RESOLVE_CALL.length).replace(/^\./, ''),
  };
}

export function normalizeDiscriminatorPath(path: string): string {
  return path.startsWith('$this.') ? path.slice('$this.'.length) : path;
}

export function normalizeChildConstraintPath(path: string): string {
  return normalizeChoiceDiscriminatorPath(path.startsWith('$this.') ? path.slice('$this.'.length) : path, 'definition');
}

/** Return false when `path` filters a property by a FHIR Resource type excluded by the slice's type specs. */
export function resourceOfTypeFilterAllowsSlice(
  path: string,
  getTypeCodes: (property: string) => string[],
): boolean {
  const match = path.match(/(?:^\$this\.)?([A-Za-z][A-Za-z0-9]*(?:\.[A-Za-z][A-Za-z0-9]*)*)\.ofType\((?:FHIR\.)?([A-Za-z][A-Za-z0-9]*)\)/);
  if (!match || !KNOWN_FHIR_RESOURCE_TYPES.has(match[2])) return true;
  const codes = getTypeCodes(match[1]);
  return codes.length === 0 || codes.some(code => code === match[2] || code === 'Resource' || code === 'DomainResource');
}

export function candidateChildConstraintPaths(childPath: string): string[] {
  const paths: string[] = [];
  let current = childPath;
  while (current) {
    paths.push(current);
    const dot = current.lastIndexOf('.');
    if (dot === -1) break;
    current = current.slice(0, dot);
  }
  return paths;
}

export function getValueAtPath(obj: unknown, path: string): unknown {
  if (!path || path === '$this') return obj;

  const normalizedPath = path.startsWith('$this.')
    ? path.slice('$this.'.length)
    : path;
  const parts = normalizeChoiceDiscriminatorPath(normalizedPath, 'instance').split('.');
  const resolved = resolvePathParts(obj, parts, 0, new WeakSet<object>());
  return resolved ?? null;
}

function resolvePathParts(
  current: unknown,
  parts: string[],
  index: number,
  visitedArrays: WeakSet<object>,
): unknown {
  if (current === null || current === undefined) return undefined;
  if (index >= parts.length) return current;

  if (Array.isArray(current)) {
    if (visitedArrays.has(current)) return undefined;
    visitedArrays.add(current);
    const resolvedValues: unknown[] = [];
    for (const item of current) {
      const value = resolvePathParts(item, parts, index, visitedArrays);
      if (Array.isArray(value)) {
        resolvedValues.push(...value);
      } else if (value !== undefined) {
        resolvedValues.push(value);
      }
    }
    visitedArrays.delete(current);
    if (resolvedValues.length === 0) return undefined;
    return resolvedValues.length === 1 ? resolvedValues[0] : resolvedValues;
  }

  const next = resolveSegmentForPath(current, parts[index], index < parts.length - 1);
  if (next === undefined) return undefined;
  return resolvePathParts(next, parts, index + 1, visitedArrays);
}

function resolveSegmentForPath(
  container: unknown,
  segment: string,
  hasRemainingPath: boolean,
): unknown {
  const ofType = segment.match(/^ofType\((?:FHIR\.)?([A-Za-z][A-Za-z0-9]*)\)$/);
  if (ofType) {
    if (!isObjectRecord(container) || typeof container.resourceType !== 'string') return undefined;
    return ofType[1] === 'Resource' || ofType[1] === 'DomainResource' || container.resourceType === ofType[1]
      ? container
      : undefined;
  }
  if (
    hasRemainingPath &&
    isObjectRecord(container) &&
    isPrimitiveValueOrPrimitiveArray(container[segment])
  ) {
    const sidecar = getPrimitiveSidecar(container, segment);
    if (sidecar !== undefined) return sidecar;
  }

  return resolveFhirSegmentValue(container, segment);
}

function isPrimitiveValue(value: unknown): boolean {
  return value === null ||
    ['string', 'number', 'boolean'].includes(typeof value);
}

function isPrimitiveValueOrPrimitiveArray(value: unknown): boolean {
  return Array.isArray(value)
    ? value.every(isPrimitiveValue)
    : isPrimitiveValue(value);
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
