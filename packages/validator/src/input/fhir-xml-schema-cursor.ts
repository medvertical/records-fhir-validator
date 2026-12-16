import {
  FHIR_TYPE_TABLE_R4,
  FHIR_TYPE_TABLE_R5,
  FHIR_TYPE_TABLES,
  type FhirTypeEntry,
  type FhirTypeTable,
} from './fhir-type-table.generated.js';

export const PRIMITIVE_TYPE_NAMES = new Set([
  'base64Binary', 'boolean', 'canonical', 'code', 'date', 'dateTime', 'decimal',
  'id', 'instant', 'integer', 'integer64', 'markdown', 'oid', 'positiveInt',
  'string', 'time', 'unsignedInt', 'uri', 'url', 'uuid', 'xhtml',
]);

const COMPLEX_TYPE_NAME_RE = /^[A-Z][A-Za-z0-9]*$/;

export function isComplexXmlType(declaredType: string | undefined): boolean {
  return declaredType !== undefined && COMPLEX_TYPE_NAME_RE.test(declaredType);
}

/**
 * Position inside the FHIR definitions: which type we are in, and how deep.
 * `undefined` means the definitions do not describe this subtree — a logical
 * model, a custom resource, or a version whose table is not bundled — and the
 * converter falls back to the element-name heuristics below.
 */
export interface SchemaCursor {
  table: FhirTypeTable;
  type: string;
  path: string;
}

export interface ResolvedChild {
  type: string;
  isArray: boolean;
  next: SchemaCursor | undefined;
  order?: number;
}

export interface XmlChildOrderTracker {
  check(local: string, order: number | undefined): string | undefined;
}

export function createXmlChildOrderTracker(): XmlChildOrderTracker {
  let lastOrder = -1;
  let lastLocal = '';
  return {
    check(local, order) {
      if (order === undefined) return undefined;
      if (order < lastOrder) return `Element '${local}' is out of order (found after ${lastLocal})`;
      lastOrder = order;
      lastLocal = local;
      return undefined;
    },
  };
}

const ORDER_INDEX_CACHE = new WeakMap<Record<string, FhirTypeEntry>, Map<string, number>>();

function getElementOrder(
  table: FhirTypeTable,
  root: Record<string, FhirTypeEntry>,
  key: string,
): number | undefined {
  if (table !== FHIR_TYPE_TABLE_R4 && table !== FHIR_TYPE_TABLE_R5) return undefined;
  let indexMap = ORDER_INDEX_CACHE.get(root);
  if (!indexMap) {
    indexMap = new Map(Object.keys(root).map((entryKey, index) => [entryKey, index]));
    ORDER_INDEX_CACHE.set(root, indexMap);
  }
  return indexMap.get(key);
}

export function createSchemaCursor(
  resourceType: string,
  fhirVersion: string | undefined,
): SchemaCursor | undefined {
  const table = FHIR_TYPE_TABLES[fhirVersion ?? 'R4'] ?? FHIR_TYPE_TABLES.R4;
  if (!table?.[resourceType]) return undefined;
  return { table, type: resourceType, path: '' };
}

/**
 * Look a child element up in the current type. Handles choice elements, which
 * XML spells out as `valueQuantity` where the definition declares `value[x]`.
 */
export function resolveChild(cursor: SchemaCursor | undefined, child: string): ResolvedChild | undefined {
  if (!cursor) return undefined;
  const root = cursor.table[cursor.type];
  if (!root) return undefined;

  const key = cursor.path ? `${cursor.path}.${child}` : child;
  let entry = root[key];
  let type = entry?.[0];
  let isArray = entry?.[1];
  let nestedPath = key;

  if (!entry) {
    for (let index = 1; index < child.length; index += 1) {
      const character = child[index];
      if (character < 'A' || character > 'Z') continue;
      const baseKey = cursor.path ? `${cursor.path}.${child.slice(0, index)}` : child.slice(0, index);
      const candidate = root[baseKey];
      if (candidate?.[0] !== '[x]') continue;
      const suffix = child.slice(index);
      const lowered = suffix[0].toLowerCase() + suffix.slice(1);
      entry = candidate;
      type = PRIMITIVE_TYPE_NAMES.has(lowered) ? lowered : suffix;
      isArray = candidate[1];
      nestedPath = baseKey;
      break;
    }
  }
  if (!entry || type === undefined) return undefined;
  const order = getElementOrder(cursor.table, root, nestedPath);

  if (type.startsWith('#')) {
    const target = type.slice(1);
    const dotIndex = target.indexOf('.');
    const refType = dotIndex === -1 ? target : target.slice(0, dotIndex);
    const refPath = dotIndex === -1 ? '' : target.slice(dotIndex + 1);
    const refRoot = cursor.table[refType];
    const next: SchemaCursor | undefined =
      refRoot && (refPath === '' || refRoot[refPath] !== undefined)
        ? { table: cursor.table, type: refType, path: refPath }
        : undefined;
    return { type: 'BackboneElement', isArray: Boolean(isArray), next, order };
  }

  // Backbone and unnamed element types stay inside the current definition;
  // a named complex type restarts the walk in its own definition.
  const next: SchemaCursor | undefined =
    type === '' || type === 'BackboneElement' || type === 'Element'
      ? { table: cursor.table, type: cursor.type, path: nestedPath }
      : cursor.table[type]
        ? { table: cursor.table, type, path: '' }
        : undefined;

  return { type, isArray: Boolean(isArray), next, order };
}

export function cursorVersion(cursor: SchemaCursor | undefined): string | undefined {
  if (!cursor) return undefined;
  return Object.keys(FHIR_TYPE_TABLES).find((key) => FHIR_TYPE_TABLES[key] === cursor.table);
}
