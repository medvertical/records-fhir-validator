import { FHIR_TYPE_TABLE_R4, FHIR_TYPE_TABLE_R5, FHIR_TYPE_TABLES, type FhirTypeEntry, type FhirTypeTable } from './fhir-type-table.generated.js';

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
  const versionKey = fhirVersion ?? 'R4';
  const table = (Object.hasOwn(FHIR_TYPE_TABLES, versionKey) ? FHIR_TYPE_TABLES[versionKey] : undefined) ?? FHIR_TYPE_TABLES.R4;
  if (!table || !Object.hasOwn(table, resourceType)) return undefined;
  return { table, type: resourceType, path: '' };
}

/**
 * Look a child element up in the current type. Handles choice elements, which
 * XML spells out as `valueQuantity` where the definition declares `value[x]`.
 */
export function resolveChild(cursor: SchemaCursor | undefined, child: string): ResolvedChild | undefined {
  if (!cursor) return undefined;
  const root = Object.hasOwn(cursor.table, cursor.type) ? cursor.table[cursor.type] : undefined;
  if (!root) return undefined;

  const key = cursor.path ? `${cursor.path}.${child}` : child;
  let entry = Object.hasOwn(root, key) ? root[key] : undefined;
  let type = entry?.[0];
  let isArray = entry?.[1];
  let nestedPath = key;

  if (!entry) {
    for (let index = 1; index < child.length; index += 1) {
      const character = child[index];
      if (character < 'A' || character > 'Z') continue;
      const baseKey = cursor.path ? `${cursor.path}.${child.slice(0, index)}` : child.slice(0, index);
      const candidate = Object.hasOwn(root, baseKey) ? root[baseKey] : undefined;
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
    const refRoot = Object.hasOwn(cursor.table, refType) ? cursor.table[refType] : undefined;
    const next: SchemaCursor | undefined =
      refRoot && (refPath === '' || Object.hasOwn(refRoot, refPath))
        ? { table: cursor.table, type: refType, path: refPath }
        : undefined;
    return { type: 'BackboneElement', isArray: Boolean(isArray), next, order };
  }

  // Backbone and unnamed element types stay inside the current definition;
  // a named complex type restarts the walk in its own definition.
  const next: SchemaCursor | undefined =
    type === '' || type === 'BackboneElement' || type === 'Element'
      ? { table: cursor.table, type: cursor.type, path: nestedPath }
      : Object.hasOwn(cursor.table, type)
        ? { table: cursor.table, type, path: '' }
        : undefined;

  return { type, isArray: Boolean(isArray), next, order };
}

export function cursorVersion(cursor: SchemaCursor | undefined): string | undefined {
  if (!cursor) return undefined;
  return Object.keys(FHIR_TYPE_TABLES).find((key) => FHIR_TYPE_TABLES[key] === cursor.table);
}

export interface FhirInputLocation {
  line: number;
  column: number;
}

/**
 * A defect in the serialisation itself rather than in the resource it encodes.
 * Stray element text and undefined attributes are dropped by the conversion to
 * an object, so an object-based validator cannot see them afterwards — the
 * adapter has to say so while it still can.
 */
export interface FhirInputDiagnostic {
  code:
    | 'xml-text-not-allowed'
    | 'xml-attribute-undefined'
    | 'xml-attribute-empty'
    | 'xml-element-undefined'
    | 'xml-element-out-of-order'
    | 'xml-element-empty';
  path: string;
  message: string;
  location?: FhirInputLocation;
}

export interface ParsedFhirInput {
  format: 'xml' | 'ndjson' | 'json';
  resources: Array<Record<string, unknown>>;
  sourceMap: Record<string, FhirInputLocation>;
  diagnostics?: FhirInputDiagnostic[];
}

export interface FhirInputLimits {
  maxBytes?: number;
  maxDepth?: number;
  maxNodes?: number;
  maxRecords?: number;
  maxLineBytes?: number;
}

const XHTML_XML_NAMESPACE = 'http://www.w3.org/1999/xhtml';
const XMLNS_NAMESPACE = 'http://www.w3.org/2000/xmlns/';

/** Attributes FHIR XML defines on an ordinary element. */
const ALLOWED_ATTRIBUTES = new Set(['value', 'id', 'url']);

export interface XmlDiagnosticNode {
  local: string;
  uri: string;
  attributes: Array<{ local: string; name: string; uri: string; value: string }>;
  children: unknown[];
  content: Array<unknown | string>;
  location: FhirInputLocation;
}

/**
 * Collect FHIR XML serialisation diagnostics (stray mixed text, empty known
 * elements, empty attributes, and undefined attributes) before conversion.
 */
export function collectSerialisationDiagnostics(
  node: XmlDiagnosticNode,
  path: string,
  declaredType: string | undefined,
  diagnostics: FhirInputDiagnostic[],
  known: boolean,
  isResourceRoot = false,
): void {
  // Non-XHTML elements in FHIR XML never carry mixed text content — including
  // elements that also have child elements (such as a templated Bundle).
  let hasNonWhitespaceText = false;
  if (known) {
    for (const item of node.content) {
      if (typeof item !== 'string') continue;
      const trimmed = item.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '');
      if (trimmed.length === 0) continue;
      hasNonWhitespaceText = true;
      diagnostics.push({
        code: 'xml-text-not-allowed',
        path,
        message: `Text should not be present (${trimmed.length} character${trimmed.length === 1 ? '' : 's'})`,
        location: node.location,
      });
    }
  }
  if (
    known
    && declaredType !== 'xhtml'
    && node.uri !== XHTML_XML_NAMESPACE
    && node.children.length === 0
    && !hasNonWhitespaceText
    && !node.attributes.some((attribute) => attribute.uri !== XMLNS_NAMESPACE)
  ) {
    diagnostics.push({
      code: 'xml-element-empty',
      path,
      message: 'Element must have some content',
      location: node.location,
    });
  }
  const allowsUrlAttribute = declaredType === 'Extension'
    || (declaredType === undefined && (node.local === 'extension' || node.local === 'modifierExtension'));
  for (const attribute of node.attributes) {
    if (attribute.uri === XMLNS_NAMESPACE) continue;
    const allowedHere = attribute.uri === ''
      && ALLOWED_ATTRIBUTES.has(attribute.local)
      && !(attribute.local === 'value' && isComplexXmlType(declaredType))
      && !(attribute.local === 'url' && !allowsUrlAttribute)
      && !(attribute.local === 'id' && isResourceRoot && known && declaredType !== undefined);
    if (allowedHere) {
      // An attribute written as `url=""` carries no value. The conversion
      // drops it, so afterwards it is indistinguishable from an attribute
      // that was never written at all.
      if (attribute.value.length === 0) {
        diagnostics.push({
          code: 'xml-attribute-empty',
          path,
          message: 'value cannot be empty',
          location: node.location,
        });
      }
      continue;
    }
    diagnostics.push({
      code: 'xml-attribute-undefined',
      path,
      message: `Undefined attribute '@${attribute.uri ? attribute.name : attribute.local}' on ${node.local}`
        + (declaredType ? ` for type ${declaredType}` : ''),
      location: node.location,
    });
  }
}
