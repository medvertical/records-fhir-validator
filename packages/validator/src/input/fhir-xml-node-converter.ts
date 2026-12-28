import { SaxesParser, type SaxesAttributeNS, type SaxesTagNS } from 'saxes';
import { collectSerialisationDiagnostics, createSchemaCursor, createXmlChildOrderTracker, cursorVersion, isComplexXmlType, PRIMITIVE_TYPE_NAMES, resolveChild, type FhirInputDiagnostic, type FhirInputLimits, type FhirInputLocation, type ParsedFhirInput, type SchemaCursor } from './fhir-xml-schema-cursor.js';

interface NumberSource {
  lexical: string;
  numeric: number;
}

// Object identity and property/index keep equal numbers with different source
// precision separate. Weak keys neither serialize nor retain clinical inputs.
const sources = new WeakMap<object, Map<string, NumberSource>>();

export function recordNumberSource(owner: object, key: string, lexical: string, numeric: number): void {
  if (!Number.isFinite(numeric) || !Object.is(Number(lexical), numeric)) return;
  let fields = sources.get(owner);
  if (!fields) { fields = new Map(); sources.set(owner, fields); }
  fields.set(key, { lexical, numeric });
}

export function numberSource(owner: object, key: string, current: number): string | undefined {
  const source = sources.get(owner)?.get(key);
  return source && Object.is(source.numeric, current) ? source.lexical : undefined;
}

/**
 * Resolve the recorded raw numeric lexeme at a FHIRPath like
 * `Observation.component[5].valueQuantity.value` starting from `root`.
 * Falls back cleanly to `undefined` if the path or lexeme is absent.
 */
export function resolveNumberSourceAtPath(
  root: unknown,
  fhirPath: string,
  current: number,
): string | undefined {
  if (!root || typeof root !== 'object' || !fhirPath) return undefined;
  const rawSegments = fhirPath.trim().split('.').filter(Boolean);
  if (rawSegments.length === 0) return undefined;

  // Strip leading resourceType segment when it matches root.resourceType
  const rootType = Reflect.get(root, 'resourceType');
  const startIdx = typeof rootType === 'string' && rawSegments[0] === rootType ? 1 : 0;

  // Also support calling with a sub-object (e.g. an Extension) where only the
  // trailing key exists directly on `root`.
  const tryWalk = (segments: string[]): string | undefined => {
    const keys: string[] = [];
    for (const part of segments) {
      const clean = part.replace(/:[^[\].]+/g, '');
      const bracketMatch = /^([^[]+)((?:\[\d+\])+)$/.exec(clean);
      if (bracketMatch) {
        if (bracketMatch[1]) keys.push(bracketMatch[1]);
        const indices = bracketMatch[2].match(/\d+/g);
        if (indices) keys.push(...indices);
      } else {
        keys.push(clean);
      }
    }
    if (keys.length === 0) return undefined;
    let node: unknown = root;
    for (let i = 0; i < keys.length - 1; i++) {
      if (!node || typeof node !== 'object') return undefined;
      node = Reflect.get(node, keys[i]);
    }
    if (!node || typeof node !== 'object') return undefined;
    return numberSource(node, keys[keys.length - 1], current);
  };

  const direct = tryWalk(rawSegments.slice(startIdx));
  if (direct !== undefined) return direct;
  if (rawSegments.length > 1) {
    return tryWalk([rawSegments[rawSegments.length - 1]]);
  }
  return undefined;
}

export type SerializedNumberSource = readonly [path: readonly string[], lexical: string];

/** Extract lexical number sources into a structured-clone-safe list for worker/IPC transport. */
export function extractNumberSources(root: unknown): SerializedNumberSource[] {
  if (!root || typeof root !== 'object') return [];
  const extracted: SerializedNumberSource[] = [];
  const pending: Array<[object, readonly string[]]> = [[root, []]];
  const seen = new WeakSet<object>();
  while (pending.length) {
    const [node, segments] = pending.pop()!;
    if (seen.has(node)) continue;
    seen.add(node);
    const fields = sources.get(node);
    for (const [key, value] of Object.entries(node)) {
      if (key === '__path__') continue;
      if (typeof value === 'number') {
        const entry = fields?.get(key);
        if (entry && Object.is(entry.numeric, value)) {
          extracted.push([[...segments, key], entry.lexical]);
        }
      } else if (value && typeof value === 'object') {
        pending.push([value, [...segments, key]]);
      }
    }
  }
  return extracted;
}

/** Restore lexical number sources onto a structured-cloned or JSON-parsed resource tree. */
export function applyNumberSources<T>(root: T, entries: readonly SerializedNumberSource[] | undefined): T {
  if (!entries?.length || !root || typeof root !== 'object') return root;
  for (const [segments, lexical] of entries) {
    if (segments.length === 0) continue;
    let current: unknown = root;
    for (let i = 0; i < segments.length - 1; i++) {
      if (!current || typeof current !== 'object') { current = undefined; break; }
      current = Reflect.get(current, segments[i]);
    }
    if (!current || typeof current !== 'object') continue;
    const leafKey = segments[segments.length - 1];
    const value: unknown = Reflect.get(current, leafKey);
    if (typeof value === 'number') {
      recordNumberSource(current, leafKey, lexical, value);
    }
  }
  return root;
}

/** Preserve source context across the engine's own datatype/resource projections. */
export function copyNumberSources<T>(source: unknown, target: T): T {
  const pending: Array<[unknown, unknown]> = [[source, target]];
  const seen = new WeakSet<object>();
  while (pending.length) {
    const [from, to] = pending.pop()!;
    if (!from || !to || typeof from !== 'object' || typeof to !== 'object' || from === to || seen.has(to)) continue;
    seen.add(to);
    for (const [key, value] of Object.entries(from)) {
      if (key === '__path__' || !Object.hasOwn(to, key)) continue;
      const copied: unknown = Reflect.get(to, key);
      if (typeof value === 'number' && typeof copied === 'number' && Object.is(value, copied)) {
        const lexical = numberSource(from, key, value);
        if (lexical !== undefined) recordNumberSource(to, key, lexical, copied);
      } else if (value && copied && typeof value === 'object' && typeof copied === 'object') pending.push([value, copied]);
    }
  }
  return target;
}

/**
 * XML attribute text to FHIR JSON value coercion. The definitions win when
 * they describe the element; the name heuristics run only where they do not --
 * unknown resources and logical models.
 */

const BOOLEAN_ELEMENTS = new Set([
  'abstract', 'active', 'caseSensitive', 'compositional', 'experimental',
  'immutable', 'isModifier', 'isSummary', 'mustSupport', 'preferred',
  'readOnly', 'required', 'userSelected', 'versionNeeded',
]);
const NUMERIC_ELEMENTS = new Set([
  'count', 'denominator', 'factor', 'min', 'numerator', 'offset', 'rank',
  'score', 'sequence', 'total',
]);
const NUMERIC_VALUE_PARENTS = new Set([
  'Age', 'Count', 'Distance', 'Duration', 'Money', 'Quantity', 'SimpleQuantity',
]);
const DECIMAL_ELEMENTS = new Set(['factor', 'offset', 'score']);


const JSON_NUMERIC_TYPES = new Set(['decimal', 'integer', 'positiveInt', 'unsignedInt']);
/** FHIR decimal, which permits an exponent. */
const FHIR_DECIMAL = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/u;
/** FHIR integer, positiveInt and unsignedInt, which do not. */
const FHIR_INTEGER = /^-?(?:0|[1-9]\d*)$/u;

export function primitiveValue(
  parent: string | undefined,
  name: string,
  value: string,
  declaredType?: string,
): string | number | boolean {
  // The definitions win when they describe this element. The name heuristics
  // below only run where they do not — unknown resources and logical models.
  if (declaredType) {
    if (declaredType === 'boolean') {
      if (value === 'true') return true;
      if (value === 'false') return false;
      return value;
    }
    if (declaredType === 'integer64') return value;
    if (JSON_NUMERIC_TYPES.has(declaredType)) {
      // FHIR `decimal` admits an exponent; the integer types do not. Without
      // the exponent branch, `1e1` and `0.1e11` stayed strings and the
      // validator then reported a type mismatch against the element's own
      // declared decimal type.
      const pattern = declaredType === 'decimal' ? FHIR_DECIMAL : FHIR_INTEGER;
      if (pattern.test(value)) {
        const numeric = Number(value);
        if (Number.isFinite(numeric)) return numeric;
      }
    }
    return value;
  }
  const booleanElement = BOOLEAN_ELEMENTS.has(name) || name.endsWith('Boolean');
  if (booleanElement && value === 'true') return true;
  if (booleanElement && value === 'false') return false;
  if (name.endsWith('Integer64')) return value;
  const numericElement = NUMERIC_ELEMENTS.has(name)
    || /(?:Decimal|Integer|PositiveInt|UnsignedInt)$/.test(name)
    || (name === 'value' && parent !== undefined && NUMERIC_VALUE_PARENTS.has(parent));
  const exponentAllowed = name.endsWith('Decimal')
    || DECIMAL_ELEMENTS.has(name)
    || (name === 'value' && parent !== undefined && NUMERIC_VALUE_PARENTS.has(parent));
  if (numericElement && FHIR_DECIMAL.test(value) && (exponentAllowed || !/[eE]/.test(value))) {
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return numeric;
  }
  return value;
}

export const FHIR_XML_NAMESPACE = 'http://hl7.org/fhir';
export const XHTML_XML_NAMESPACE = 'http://www.w3.org/1999/xhtml';

const COMMON_REPEATING_ELEMENTS = new Set([
  'address', 'agent', 'alias', 'answer', 'author', 'basedOn', 'category', 'coding',
  'communication', 'component', 'constraint', 'contained', 'contact', 'diagnosis',
  'element', 'endpoint', 'entity', 'entry', 'extension', 'generalPractitioner', 'given',
  'identifier', 'image', 'imagingStudy', 'insurance', 'issue', 'item', 'line',
  'link', 'modifierExtension', 'note', 'parameter', 'participant',
  'performer', 'profile', 'reasonCode', 'reasonReference', 'referenceRange',
  'section', 'security', 'specialty', 'supportingInfo', 'tag', 'telecom',
]);
const UNSAFE_PROPERTY_NAMES = new Set(['__proto__', 'constructor', 'prototype']);
const PRIMITIVE_CHOICE_ELEMENT = /^value(?:Base64Binary|Boolean|Canonical|Code|Date|DateTime|Decimal|Id|Instant|Integer|Integer64|Markdown|Oid|PositiveInt|String|Time|UnsignedInt|Uri|Url|Uuid)$/;

const REPEATING_PARENT_CHILD = new Set([
  'Encounter.location', 'Encounter.type', 'EpisodeOfCare.type',
  'HealthcareService.location', 'HealthcareService.type', 'Location.type',
  'Organization.type', 'Patient.name', 'Person.name', 'Practitioner.name',
  'PractitionerRole.location', 'RelatedPerson.name',
  'SubscriptionStatus.notificationEvent',
]);

export interface XmlNode {
  local: string;
  name: string;
  uri: string;
  attributes: Array<{ local: string; name: string; uri: string; value: string }>;
  children: XmlNode[];
  content: Array<XmlNode | string>;
  location: FhirInputLocation;
}

interface ConvertedNode {
  value: unknown;
  primitiveSidecar?: Record<string, unknown>;
}

export function createXmlNode(tag: SaxesTagNS, location: FhirInputLocation): XmlNode {
  return {
    local: tag.local,
    name: tag.name,
    uri: tag.uri,
    attributes: Object.values(tag.attributes).map((item: SaxesAttributeNS) => ({
      local: item.local,
      name: item.name,
      uri: item.uri,
      value: item.value,
    })),
    children: [],
    content: [],
    location,
  };
}

export function convertFhirXmlRoot(
  root: XmlNode,
  sourceMap: ParsedFhirInput['sourceMap'],
  fhirVersion?: string,
  diagnostics?: FhirInputDiagnostic[],
): Record<string, unknown> {
  if (root.local === '__proto__' || root.local === 'constructor' || root.local === 'prototype') {
    throw new Error(`Unsafe FHIR XML root element name: ${root.local}`);
  }
  const cursor = createSchemaCursor(root.local, fhirVersion);
  const converted = convertNode(root, root.local, sourceMap, true, undefined, cursor, undefined, diagnostics);
  if (!converted.value || typeof converted.value !== 'object' || Array.isArray(converted.value)) {
    throw new Error('FHIR XML root did not normalize to a resource object');
  }
  return converted.value as Record<string, unknown>;
}

function convertNode(
  node: XmlNode,
  path: string,
  sourceMap: ParsedFhirInput['sourceMap'],
  rootResource = false,
  parentLocal?: string,
  cursor?: SchemaCursor,
  declaredType?: string,
  diagnostics?: FhirInputDiagnostic[],
): ConvertedNode {
  sourceMap[path] = node.location;
  // A narrative whose namespace is wrong is walked as if it were FHIR, so its
  // markup would otherwise be reported element by element as stray text. The
  // namespace itself is the defect and is reported on its own terms.
  const narrative = declaredType === 'xhtml';
  const collectInto = narrative ? undefined : diagnostics;
  if (collectInto && node.uri === FHIR_XML_NAMESPACE) {
    // An element the definitions do not describe is reported as undefined on
    // its own terms; also flagging whatever text it carries says the same
    // thing twice. `rootResource` covers the resource element itself, which
    // has no parent to have been resolved from.
    const known = rootResource || declaredType !== undefined;
    collectSerialisationDiagnostics(node, path, declaredType ?? cursor?.type, collectInto, known, rootResource);
  }
  if (node.uri === XHTML_XML_NAMESPACE && node.local === 'div') {
    return { value: serializeXml(node) };
  }
  const rawValue = attribute(node, 'value');
  if (
    (declaredType === 'Resource'
      || (declaredType === undefined && (node.local === 'resource' || node.local === 'contained') && rawValue === undefined))
    && node.children.length === 1
    && node.children[0].uri === FHIR_XML_NAMESPACE
  ) {
    const inner = node.children[0];
    return convertNode(
      inner, path, sourceMap, true, node.local,
      createSchemaCursor(inner.local, cursorVersion(cursor)), undefined, collectInto,
    );
  }

  const id = attribute(node, 'id');
  const url = attribute(node, 'url');
  const buildSidecar = (): Record<string, unknown> => {
    const sidecar: Record<string, unknown> = {};
    if (id) sidecar.id = id;
    const elementCursor = cursor
      ? { table: cursor.table, type: 'Element', path: '' }
      : undefined;
    for (const child of node.children) {
      // In FHIR XML, Element.id is serialized as an attribute (@id), never a child element.
      const resolved = child.local === 'id' ? undefined : resolveChild(elementCursor, child.local);
      if ((elementCursor || child.local === 'id') && !resolved) {
        collectInto?.push({
          code: 'xml-element-undefined',
          path,
          message: `Undefined element '${child.local}' at ${path}`,
          location: child.location,
        });
        continue;
      }
      const childConverted = convertNode(
        child, `${path}._${child.local}`, sourceMap, false, node.local,
        resolved?.next, resolved?.type, collectInto,
      );
      setProperty(
        sidecar, child.local, childConverted.value,
        resolved ? resolved.isArray : isRepeatingElement(node.local, child.local),
      );
    }
    return sidecar;
  };

  if (rawValue !== undefined && !isComplexXmlType(declaredType ?? cursor?.type)) {
    const converted: ConvertedNode = {
      value: primitiveValue(parentLocal, node.local, rawValue, declaredType),
    };
    if (id || node.children.length > 0) converted.primitiveSidecar = buildSidecar();
    return converted;
  }

  // A primitive that carries no value but does carry an id or extensions. FHIR
  // JSON puts that content on the `_name` sibling and omits the value property
  // altogether. Walking it as a complex object instead produced "expected
  // boolean, found object" — on data-absent-reason, which is among the most
  // common extensions in real data, so this was not a corpus curiosity.
  if (
    ((declaredType !== undefined
      && declaredType !== 'xhtml'
      && PRIMITIVE_TYPE_NAMES.has(declaredType))
      // Untabled subtrees have no declared type; the choice-element spelling
      // still identifies a primitive there.
      || (declaredType === undefined && PRIMITIVE_CHOICE_ELEMENT.test(node.local)))
    && (id !== undefined || node.children.length > 0)
  ) {
    return { value: undefined, primitiveSidecar: buildSidecar() };
  }

  return convertComplexElement(node, path, sourceMap, rootResource, cursor, id, url, collectInto);
}

function convertComplexElement(
  node: XmlNode,
  path: string,
  sourceMap: ParsedFhirInput['sourceMap'],
  rootResource: boolean,
  cursor: SchemaCursor | undefined,
  id: string | undefined,
  url: string | undefined,
  collectInto: FhirInputDiagnostic[] | undefined,
): ConvertedNode {
  const output: Record<string, unknown> = {};
  if (rootResource) output.resourceType = node.local;
  // Resource.id is a child element (<id value="..."/>), not an XML attribute on a known Resource root.
  if (id && !(rootResource && cursor !== undefined)) output.id = id;
  // Only Extension.url is serialized as an XML attribute (@url).
  const isExtension = cursor?.type === 'Extension'
    || (cursor === undefined && (node.local === 'extension' || node.local === 'modifierExtension'));
  if (url && isExtension) output.url = url;
  const orderTracker = createXmlChildOrderTracker();
  for (const child of node.children) {
    const resolved = resolveChild(cursor, child.local);
    if (!rootResource && cursor && cursor.path === '' && !resolved && child.uri === FHIR_XML_NAMESPACE && collectInto) {
      collectInto.push({
        code: 'xml-element-undefined', path,
        message: `Undefined element '${child.local}' at ${path}`, location: child.location,
      });
      continue;
    }
    const forceArray = resolved ? resolved.isArray : isRepeatingElement(node.local, child.local);
    const existing = Object.hasOwn(output, child.local) ? output[child.local] : undefined;
    const index = Array.isArray(existing) ? existing.length : existing === undefined ? 0 : 1;
    const array = forceArray || existing !== undefined;
    const childElementPath = childPath(path, child.local, index, array);
    const outOfOrder = collectInto && child.uri === FHIR_XML_NAMESPACE ? orderTracker.check(child.local, resolved?.order) : undefined;
    if (outOfOrder && collectInto) {
      collectInto.push({ code: 'xml-element-out-of-order', path: childElementPath, message: outOfOrder, location: child.location });
    }
    const converted = convertNode(
      child, childElementPath, sourceMap, false, node.local,
      resolved?.next, resolved?.type, collectInto,
    );
    // An absent primitive value keeps its slot in a repeating element, because
    // the `_name` array is positional; as a singleton it has no slot at all.
    const valueAbsent = converted.value === undefined;
    const valueIndex = valueAbsent && !array
      ? 0
      : setProperty(output, child.local, valueAbsent ? null : converted.value, forceArray);
    const stored = Object.hasOwn(output, child.local) ? output[child.local] : undefined;
    if (Array.isArray(stored) && typeof existing === 'number') {
      const previousSource = numberSource(output, child.local, existing);
      if (previousSource !== undefined) recordNumberSource(stored, '0', previousSource, existing);
    }
    const lexical = attribute(child, 'value');
    if (typeof converted.value === 'number' && lexical !== undefined) {
      recordNumberSource(Array.isArray(stored) ? stored : output,
        Array.isArray(stored) ? String(valueIndex) : child.local, lexical, converted.value);
    }
    const sidecarKey = `_${child.local}`;
    const existingSidecar = Object.hasOwn(output, sidecarKey) ? output[sidecarKey] : undefined;
    if (array && existingSidecar !== undefined && !Array.isArray(existingSidecar)) {
      output[sidecarKey] = [existingSidecar];
    }
    if (converted.primitiveSidecar) {
      setPrimitiveSidecar(output, child.local, converted.primitiveSidecar, valueIndex, array);
      sourceMap[childPath(path, `_${child.local}`, valueIndex, array)] = child.location;
    }
  }
  return { value: output };
}

function setProperty(output: Record<string, unknown>, name: string, value: unknown, forceArray: boolean): number {
  if (UNSAFE_PROPERTY_NAMES.has(name)) throw new Error(`FHIR XML contains unsafe element name: ${name}`);
  const current = Object.hasOwn(output, name) ? output[name] : undefined;
  if (current === undefined) {
    output[name] = forceArray ? [value] : value;
    return 0;
  }
  if (Array.isArray(current)) {
    current.push(value);
    return current.length - 1;
  }
  output[name] = [current, value];
  return 1;
}

function setPrimitiveSidecar(
  output: Record<string, unknown>,
  name: string,
  sidecar: Record<string, unknown>,
  index: number,
  array: boolean,
): void {
  const sidecarName = `_${name}`;
  if (!array) {
    setProperty(output, sidecarName, sidecar, false);
    return;
  }
  const current = Object.hasOwn(output, sidecarName) ? output[sidecarName] : undefined;
  const values: unknown[] = Array.isArray(current) ? current : current === undefined ? [] : [current];
  while (values.length < index) values.push(null);
  values[index] = sidecar;
  output[sidecarName] = values;
}

function attribute(node: XmlNode, local: string): string | undefined {
  return node.attributes.find((candidate) => candidate.local === local && candidate.uri === '')?.value;
}
function isRepeatingElement(parent: string, child: string): boolean {
  return COMMON_REPEATING_ELEMENTS.has(child) || REPEATING_PARENT_CHILD.has(`${parent}.${child}`);
}
function childPath(parentPath: string, name: string, index: number, array: boolean): string {
  return `${parentPath}.${name}${array ? `[${index}]` : ''}`;
}
function serializeXml(node: XmlNode): string {
  const attributes = node.attributes.map((item) => ` ${item.name}="${escapeAttribute(item.value)}"`).join('');
  const content = node.content.map((item) => typeof item === 'string' ? escapeText(item) : serializeXml(item)).join('');
  return content ? `<${node.name}${attributes}>${content}</${node.name}>` : `<${node.name}${attributes}/>`;
}
function escapeText(value: string): string { return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
function escapeAttribute(value: string): string { return escapeText(value).replace(/"/g, '&quot;'); }

export type ResourceRawFormat = 'xml' | 'json';

const rawFormats = new WeakMap<object, ResourceRawFormat>();

/** Associate the original serialization format ('xml' | 'json') with a parsed resource and nested resources without mutating them. */
export function recordResourceRawFormat(resource: unknown, format: ResourceRawFormat): void {
  if (!resource || typeof resource !== 'object') return;
  rawFormats.set(resource, format);
  const visited = new WeakSet<object>([resource]);
  const stack: unknown[] = [resource];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || typeof current !== 'object') continue;
    if (Array.isArray(current)) {
      for (let i = current.length - 1; i >= 0; i--) {
        const item = current[i];
        if (item && typeof item === 'object' && !visited.has(item)) {
          visited.add(item);
          stack.push(item);
        }
      }
      continue;
    }
    const record = current as Record<string, unknown>;
    if (typeof record.resourceType === 'string') {
      rawFormats.set(record, format);
    }
    for (const value of Object.values(record)) {
      if (value && typeof value === 'object' && !visited.has(value)) {
        visited.add(value);
        stack.push(value);
      }
    }
  }
}

export function getResourceRawFormat(resource: unknown): ResourceRawFormat | undefined {
  if (!resource || typeof resource !== 'object') return undefined;
  return rawFormats.get(resource);
}

export function extractResourceRawFormat(resource: unknown): ResourceRawFormat | undefined {
  return getResourceRawFormat(resource);
}

export function applyResourceRawFormat<T>(resource: T, format: ResourceRawFormat | undefined): T {
  if (format) recordResourceRawFormat(resource, format);
  return resource;
}

export function copyResourceRawFormat<T>(source: unknown, target: T): T {
  const format = getResourceRawFormat(source);
  if (format) recordResourceRawFormat(target, format);
  return target;
}

const XMLNS_NAMESPACE = 'http://www.w3.org/2000/xmlns/';
const XSI_NAMESPACE = 'http://www.w3.org/2001/XMLSchema-instance';

export interface FhirXmlParseOptions {
  /**
   * FHIR release whose definitions decide primitive types and cardinality.
   * R4 and R5 disagree on roughly 200 elements, so passing the release the
   * document belongs to matters. Defaults to R4.
   */
  fhirVersion?: string;
}
const DEFAULT_MAX_BYTES = 20 * 1024 * 1024;
const DEFAULT_MAX_DEPTH = 200;
const DEFAULT_MAX_NODES = 1_000_000;

export function parseFhirXml(
  source: string,
  limits: FhirInputLimits = {},
  options: FhirXmlParseOptions = {},
): ParsedFhirInput {
  if (typeof source !== 'string') throw new Error('FHIR XML input must be a string');
  const maxBytes = positiveLimit(limits.maxBytes, DEFAULT_MAX_BYTES);
  if (Buffer.byteLength(source, 'utf8') > maxBytes) {
    throw new Error('FHIR XML input exceeded byte limit');
  }
  if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(source)) {
    throw new Error('FHIR XML DTD and entity declarations are not allowed');
  }
  const withoutBom = source.replace(/^\uFEFF/, '');
  const xmlDeclMatch = withoutBom.match(/^<\?xml\b([^?]*)\?>/);
  if (xmlDeclMatch) {
    const encodingMatch = xmlDeclMatch[1].match(/\bencoding\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    const declaredEncoding = encodingMatch?.[1] ?? encodingMatch?.[2];
    if (declaredEncoding !== undefined && declaredEncoding.toLowerCase() !== 'utf-8') {
      throw new Error(`The XML encoding is invalid (must be UTF-8, not '${declaredEncoding}')`);
    }
  }

  const maxDepth = positiveLimit(limits.maxDepth, DEFAULT_MAX_DEPTH);
  const maxNodes = positiveLimit(limits.maxNodes, DEFAULT_MAX_NODES);
  const parser = new SaxesParser({ xmlns: true, position: true });
  const stack: XmlNode[] = [];
  let root: XmlNode | undefined;
  let nodeCount = 0;
  let parseError: Error | undefined;

  parser.on('doctype', () => {
    throw new Error('FHIR XML DTD declarations are not allowed');
  });
  parser.on('processinginstruction', () => {
    throw new Error('FHIR XML processing instructions are not allowed');
  });
  parser.on('error', () => {
    // SaxesParser error messages can quote raw XML text/attributes; report position only.
    parseError ??= new Error(`Malformed FHIR XML input at line ${parser.line}, column ${parser.column + 1}`);
  });
  parser.on('opentag', (tag) => {
    if (tag.uri !== FHIR_XML_NAMESPACE && tag.uri !== XHTML_XML_NAMESPACE) {
      throw new Error(`FHIR XML contains unsupported namespace: ${tag.uri || '(empty)'}`);
    }
    if (tag.uri === FHIR_XML_NAMESPACE) {
      const foreignAttribute = Object.values(tag.attributes).find((attribute) =>
        attribute.uri !== '' && attribute.uri !== XMLNS_NAMESPACE && attribute.uri !== XSI_NAMESPACE,
      );
      if (foreignAttribute) {
        throw new Error(`FHIR XML contains unsupported attribute namespace: ${foreignAttribute.uri}`);
      }
    }
    nodeCount += 1;
    if (nodeCount > maxNodes) throw new Error('FHIR XML input exceeded node limit');
    if (stack.length >= maxDepth) throw new Error('FHIR XML input exceeded depth limit');
    const node = createXmlNode(tag, { line: parser.line, column: parser.column + 1 });
    const parent = stack.at(-1);
    if (parent) {
      parent.children.push(node);
      parent.content.push(node);
    } else if (root) {
      throw new Error('FHIR XML input must contain one root resource');
    } else {
      root = node;
    }
    stack.push(node);
  });
  parser.on('text', (text) => {
    stack.at(-1)?.content.push(text);
  });
  parser.on('cdata', (text) => {
    stack.at(-1)?.content.push(text);
  });
  parser.on('closetag', () => {
    stack.pop();
  });

  try {
    parser.write(withoutBom).close();
  } catch (error) {
    throw error instanceof Error ? error : new Error(String(error));
  }
  if (parseError) throw parseError;
  if (!root) throw new Error('FHIR XML input contains no resource');
  if (root.uri !== FHIR_XML_NAMESPACE) {
    throw new Error('FHIR XML root must use the http://hl7.org/fhir namespace');
  }

  const sourceMap = Object.create(null) as ParsedFhirInput['sourceMap'];
  const diagnostics: FhirInputDiagnostic[] = [];
  const resource = convertFhirXmlRoot(root, sourceMap, options.fhirVersion, diagnostics);
  recordResourceRawFormat(resource, 'xml');
  return {
    format: 'xml',
    resources: [resource],
    sourceMap,
    ...(diagnostics.length > 0 ? { diagnostics } : {}),
  };
}

function positiveLimit(value: number | undefined, fallback: number): number {
  return Number.isSafeInteger(value) && (value ?? 0) > 0 ? value as number : fallback;
}
