import fhirpath from 'fhirpath';
import { numberSource } from '../input/fhir-xml-node-converter.js';
import type { SubsumptionOutcome } from './code-system-validation-evidence.js';
import type { ValueSetCache } from './valueset-cache.js';
import type { CodeBindingOutcome } from './valueset-types.js';

export type FHIRPathTerminologyVersion = 'R4' | 'R5' | 'R6';
export type FHIRPathInvocationParameterType =
  | 'Expr'
  | 'AnyAtRoot'
  | 'Identifier'
  | 'TypeSpecifier'
  | 'Any'
  | 'Integer'
  | 'Boolean'
  | 'Number'
  | 'String';
export type FHIRPathInvocationTable = Record<string, {
  fn: (inputs: unknown[], ...args: unknown[]) => unknown;
  arity: Record<number, FHIRPathInvocationParameterType[]>;
  internalStructures?: boolean;
}>;

export interface FHIRPathTerminologyResolver {
  resolveCodeMembership(
    code: string,
    system: string | undefined,
    valueSetUrl: string,
    fhirVersion: FHIRPathTerminologyVersion,
  ): Promise<CodeBindingOutcome>;
  resolveSubsumption(
    system: string,
    codeA: string,
    codeB: string,
  ): Promise<SubsumptionOutcome>;
}

export class FHIRPathTerminologyUnverifiedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FHIRPathTerminologyUnverifiedError';
  }
}

const MAX_TERMINOLOGY_INPUTS = 32;
const MAX_CANONICAL_LENGTH = 2_048;

export function buildAsyncTerminologyInvocationTable(
  resolver: FHIRPathTerminologyResolver,
  fhirVersion: FHIRPathTerminologyVersion,
): FHIRPathInvocationTable {
  return {
    recordsAsyncMemberOf: {
      fn: (inputs: unknown[], valueSetUrl: unknown) =>
        resolveMemberOfInvocation(inputs, valueSetUrl, resolver, fhirVersion),
      arity: { 1: ['String'] },
    },
    recordsAsyncSubsumes: {
      fn: (inputs: unknown[], other: unknown) =>
        resolveSubsumesInvocation(inputs, other, resolver),
      arity: { 1: ['Any'] },
    },
  };
}

export async function resolveMemberOfInvocation(
  inputs: unknown[],
  rawValueSetUrl: unknown,
  resolver: FHIRPathTerminologyResolver,
  fhirVersion: FHIRPathTerminologyVersion,
): Promise<boolean[]> {
  const valueSetUrl = normalizeCanonical(rawValueSetUrl);
  if (!valueSetUrl || inputs.length === 0) return [];

  const boundedInputs = inputs.slice(0, MAX_TERMINOLOGY_INPUTS);
  let sawUnverified = inputs.length > MAX_TERMINOLOGY_INPUTS;
  for (const input of boundedInputs) {
    const candidates = extractCodingCandidates(input).slice(0, MAX_TERMINOLOGY_INPUTS);
    if (candidates.length === 0) {
      sawUnverified = true;
      continue;
    }

    let itemHasValidCoding = false;
    let itemHasUnverifiedCoding = false;
    for (const candidate of candidates) {
      const outcome = await resolver.resolveCodeMembership(
        candidate.code,
        candidate.system,
        valueSetUrl,
        fhirVersion,
      );
      if (outcome === 'valid') {
        itemHasValidCoding = true;
        break;
      }
      if (outcome === 'unverified') itemHasUnverifiedCoding = true;
    }
    if (itemHasValidCoding) continue;
    if (itemHasUnverifiedCoding) {
      sawUnverified = true;
      continue;
    }
    return [false];
  }

  if (sawUnverified) {
    throw new FHIRPathTerminologyUnverifiedError(
      `ValueSet membership could not be verified for ${valueSetUrl}`,
    );
  }
  return [true];
}

async function resolveSubsumesInvocation(
  inputs: unknown[],
  other: unknown,
  resolver: FHIRPathTerminologyResolver,
): Promise<boolean[]> {
  if (inputs.length !== 1) return [];
  const left = extractCodingCandidates(inputs[0]);
  const right = extractCodingCandidates(other);
  if (left.length !== 1 || right.length !== 1) return [];

  const system = left[0].system ?? right[0].system;
  if (!system || (left[0].system && right[0].system && left[0].system !== right[0].system)) {
    return [];
  }
  const outcome = await resolver.resolveSubsumption(system, left[0].code, right[0].code);
  if (outcome === 'unknown') {
    throw new FHIRPathTerminologyUnverifiedError(
      `Code-system subsumption could not be verified for ${system}`,
    );
  }
  return [outcome === 'subsumes' || outcome === 'equivalent'];
}

function normalizeCanonical(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim();
  return normalized && normalized.length <= MAX_CANONICAL_LENGTH ? normalized : null;
}

function extractCodingCandidates(value: unknown): Array<{ code: string; system?: string }> {
  const candidates: Array<{ code: string; system?: string }> = [];
  const pending: unknown[] = [value];
  const visited = new WeakSet<object>();
  while (pending.length > 0 && candidates.length < MAX_TERMINOLOGY_INPUTS) {
    const current = pending.pop();
    if (typeof current === 'string' && current.length > 0) {
      candidates.push({ code: current });
      continue;
    }
    if (typeof current !== 'object' || current === null || visited.has(current)) continue;
    visited.add(current);
    if (Array.isArray(current)) {
      for (let index = current.length - 1; index >= 0; index--) pending.push(current[index]);
      continue;
    }
    const record = current as Record<string, unknown>;
    if (typeof record.code === 'string' && record.code.length > 0) {
      candidates.push({
        code: record.code,
        ...(typeof record.system === 'string' && record.system.length > 0
          ? { system: record.system }
          : {}),
      });
    } else if (Array.isArray(record.coding)) {
      pending.push(record.coding);
    }
  }
  return candidates;
}

/**
 * fhirpath.js hands `userInvocationTable` functions ResourceNode wrappers for
 * model-typed inputs but raw values for direct contexts. Custom functions must
 * read through the wrapper — and, when they return resources, hand back typed
 * nodes so downstream type operators (`is`, `ofType`) keep working. The
 * ResourceNode class is not part of the library's public API, so the factory
 * is reached through the constructor of a node fhirpath.js already built.
 */

type ObjectRecord = Record<string, unknown>;

interface ResourceNodeLike extends ObjectRecord {
    data: unknown;
    _data?: unknown;
    fhirNodeDataType?: unknown;
    parentResNode?: unknown;
    propName?: unknown;
    index?: unknown;
    ctx?: unknown;
    convertData?: () => unknown;
}

type ResourceNodeFactory = {
    makeResNode?: (
        evaluationContext: unknown,
        resource: unknown,
        parentResNode: null,
        path: null,
        _data: null,
        fhirNodeDataType: null,
    ) => unknown;
};

export function isFhirPathResourceNode(item: unknown): item is ResourceNodeLike {
    return isObjectRecord(item) && 'fhirNodeDataType' in item && 'data' in item;
}

/** The node's plain data value (a primitive node yields its primitive). */
export function unwrapFhirPathValue(item: unknown): unknown {
    return isFhirPathResourceNode(item) ? item.data : item;
}

/**
 * The node's navigable object. A primitive node keeps its sibling
 * `_property` sidecar (extensions) in `_data`, so that is the navigable
 * object for a primitive value.
 */
export function unwrapFhirPathNavigable(item: unknown): unknown {
    if (isFhirPathResourceNode(item)) {
        const nodeValue = item.data;
        const sidecar = isObjectRecord(item._data) ? item._data : undefined;
        if (isObjectRecord(nodeValue)) return sidecar ? { ...sidecar, ...nodeValue } : nodeValue;
        return sidecar ?? nodeValue;
    }
    return item;
}

/**
 * Wraps a resolved resource as a typed ResourceNode via the factory carried on
 * the template node's class, mirroring fhirpath.js's own async `resolve()`.
 * Without the wrap, `resolve() is Practitioner` sees an untyped object and is
 * always false. Falls back to the raw resource when no factory is reachable
 * (direct helper calls outside a fhirpath.js evaluation).
 */
export function makeTypedResourceNode(
    templateNode: unknown,
    evaluationContext: unknown,
    resource: unknown,
): unknown {
    if (!evaluationContext || !isFhirPathResourceNode(templateNode)) return resource;
    const nodeClass = templateNode.constructor as ResourceNodeFactory | undefined;
    if (typeof nodeClass?.makeResNode !== 'function') return resource;
    return nodeClass.makeResNode(evaluationContext, resource, null, null, null, null);
}

function isObjectRecord(value: unknown): value is ObjectRecord {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

type FhirRecord = Record<string, unknown>;
type FhirVersion = 'R4' | 'R5' | 'R6';

const CLINICAL_CODE_FIELDS = [
  'code',
  'medicationCodeableConcept',
  'vaccineCode',
  'substance',
  'type',
] as const;

/**
 * HL7 Java FHIRPath document extension functions used by clinical profiles:
 * - `Bundle.section(system, code)` / `Bundle.section(code)`
 * - `Composition.section.entryIn(valueSetUrl)`
 * - `Bundle.resourcesIn(valueSetUrl)`
 */
export function createDocumentFhirPathFunctions(
  rootResource: unknown,
  bundle: unknown,
  cache: ValueSetCache,
  resolvedMemberships?: ReadonlyMap<string, Set<string>>,
) {
  const effectiveBundle = resolveBundle(bundle, rootResource);
  return {
    section: {
      fn: function (this: unknown, inputs: unknown[], arg1: unknown, arg2?: unknown) {
        return evaluateSectionFunction(inputs, arg1, arg2, effectiveBundle, this);
      },
      arity: { 1: ['String'], 2: ['String', 'String'] },
    },
    entryIn: {
      fn: function (this: unknown, inputs: unknown[], valueSetArg: unknown) {
        return evaluateEntryInFunction(inputs, valueSetArg, effectiveBundle, cache, resolvedMemberships, this);
      },
      arity: { 1: ['String'] },
    },
    resourcesIn: {
      fn: function (this: unknown, inputs: unknown[], valueSetArg: unknown) {
        return evaluateResourcesInFunction(inputs, valueSetArg, effectiveBundle, cache, resolvedMemberships, this);
      },
      arity: { 1: ['String'] },
    },
  };
}

/** Pre-resolve ValueSet memberships referenced by `entryIn()` / `resourcesIn()` before sync eval. */
export async function resolveDocumentFunctionMemberships(
  urls: readonly string[],
  rootResource: unknown,
  fhirVersion: FhirVersion,
  cache: ValueSetCache,
  loader?: { loadValueSet(url: string, fhirVersion?: FhirVersion): Promise<string[] | null> },
  terminologyResolver?: FHIRPathTerminologyResolver,
): Promise<Map<string, Set<string>>> {
  const resolved = new Map<string, Set<string>>();
  const bundle = resolveBundle(undefined, rootResource);
  let bundleCodings: Array<{ system?: string; code: string }> | undefined;

  for (const vsUrl of urls) {
    const cached = cache.getExpandedCodesForMembership(vsUrl);
    if (cached && cached.size > 0) continue;
    const localCodes = loader ? await loader.loadValueSet(vsUrl, fhirVersion).catch(() => null) : null;
    if (localCodes && localCodes.length > 0) {
      resolved.set(vsUrl, new Set(localCodes));
      continue;
    }
    if (!terminologyResolver || !bundle) continue;
    bundleCodings ??= collectBundleClinicalCodings(bundle);
    const matched = new Set<string>();
    for (const pair of bundleCodings) {
      const outcome = await terminologyResolver
        .resolveCodeMembership(pair.code, pair.system, vsUrl, fhirVersion)
        .catch(() => 'unverified' as const);
      if (outcome === 'valid') {
        matched.add(pair.system ? `${pair.system}|${pair.code}` : pair.code);
      }
    }
    if (matched.size > 0) resolved.set(vsUrl, matched);
  }
  return resolved;
}

/** Extract literal ValueSet URLs passed to `entryIn('...')` or `resourcesIn('...')`. */
export function extractDocumentFunctionValueSets(expression: string): string[] {
  if (!expression.includes('entryIn(') && !expression.includes('resourcesIn(')) return [];
  const urls = new Set<string>();
  const regex = /\b(?:entryIn|resourcesIn)\(\s*'([^']+)'\s*\)/g;
  for (const match of expression.matchAll(regex)) {
    if (match[1]) urls.add(match[1]);
  }
  return [...urls];
}

function evaluateSectionFunction(
  inputs: unknown[],
  arg1: unknown,
  arg2: unknown,
  fallbackBundle: FhirRecord | undefined,
  evaluationContext?: unknown,
): unknown[] {
  const s1 = asSingleString(arg1);
  const s2 = asSingleString(arg2);
  if (!s1) return [];
  const targetSystem = s2 !== undefined ? s1 : undefined;
  const targetCode = s2 !== undefined ? s2 : s1;

  const matches: FhirRecord[] = [];
  for (const rawInput of inputs) {
    const item = toRecord(unwrapFhirPathNavigable(rawInput));
    if (!item) continue;

    if (item.resourceType === 'Bundle') {
      const comp = findCompositionInBundle(item);
      if (comp) collectMatchingSections(comp.section, targetSystem, targetCode, matches);
    } else if (item.resourceType === 'Composition' || Array.isArray(item.section)) {
      collectMatchingSections(item.section, targetSystem, targetCode, matches);
    } else if (fallbackBundle) {
      const comp = findCompositionInBundle(fallbackBundle);
      if (comp) collectMatchingSections(comp.section, targetSystem, targetCode, matches);
    }
  }
  return evaluationContext && inputs.length > 0
    ? matches.map(section => makeTypedResourceNode(inputs[0], evaluationContext, section))
    : matches;
}

function evaluateEntryInFunction(
  inputs: unknown[],
  valueSetArg: unknown,
  bundle: FhirRecord | undefined,
  cache: ValueSetCache,
  resolvedMemberships?: ReadonlyMap<string, Set<string>>,
  evaluationContext?: unknown,
): unknown[] {
  const valueSetUrl = asSingleString(valueSetArg);
  if (!valueSetUrl || !bundle) return [];
  const expanded = resolvedMemberships?.get(valueSetUrl) ?? cache.getExpandedCodesForMembership(valueSetUrl);
  if (!expanded || expanded.size === 0) return [];

  const resourceIndex = indexBundleEntries(bundle);
  const results: unknown[] = [];
  const seen = new WeakSet<object>();

  for (const rawSection of inputs) {
    const section = toRecord(unwrapFhirPathNavigable(rawSection));
    if (!section) continue;
    const refs = Array.isArray(section.entry) ? section.entry : [];
    for (const rawRef of refs) {
      const refObj = toRecord(rawRef);
      const refStr = typeof refObj?.reference === 'string' ? refObj.reference : undefined;
      if (!refStr) continue;
      const target = resolveBundleReference(refStr, resourceIndex);
      if (!target || seen.has(target)) continue;
      if (resourceMatchesValueSet(target, expanded)) {
        seen.add(target);
        results.push(evaluationContext ? makeTypedResourceNode(rawSection, evaluationContext, target) : target);
      }
    }
  }
  return results;
}

function evaluateResourcesInFunction(
  inputs: unknown[],
  valueSetArg: unknown,
  fallbackBundle: FhirRecord | undefined,
  cache: ValueSetCache,
  resolvedMemberships?: ReadonlyMap<string, Set<string>>,
  evaluationContext?: unknown,
): unknown[] {
  const valueSetUrl = asSingleString(valueSetArg);
  if (!valueSetUrl) return [];
  const expanded = resolvedMemberships?.get(valueSetUrl) ?? cache.getExpandedCodesForMembership(valueSetUrl);
  if (!expanded || expanded.size === 0) return [];

  const results: unknown[] = [];
  const seen = new WeakSet<object>();

  for (const rawInput of inputs) {
    const item = toRecord(unwrapFhirPathNavigable(rawInput));
    const bundle = item?.resourceType === 'Bundle' ? item : fallbackBundle;
    if (!bundle) continue;
    const entries = Array.isArray(bundle.entry) ? bundle.entry : [];
    for (const rawEntry of entries) {
      const res = toRecord(toRecord(rawEntry)?.resource);
      if (!res || seen.has(res)) continue;
      if (resourceMatchesValueSet(res, expanded)) {
        seen.add(res);
        results.push(evaluationContext ? makeTypedResourceNode(rawInput, evaluationContext, res) : res);
      }
    }
  }
  return results;
}

function collectBundleClinicalCodings(bundle: FhirRecord): Array<{ system?: string; code: string }> {
  const seen = new Set<string>();
  const pairs: Array<{ system?: string; code: string }> = [];
  const entries = Array.isArray(bundle.entry) ? bundle.entry : [];
  for (const rawEntry of entries) {
    const res = toRecord(toRecord(rawEntry)?.resource);
    if (!res || res.resourceType === 'Composition') continue;
    for (const field of CLINICAL_CODE_FIELDS) {
      const val = toRecord(res[field]);
      if (!val) continue;
      const codings = typeof val.code === 'string'
        ? [val]
        : (Array.isArray(val.coding) ? val.coding.map(toRecord).filter((c): c is FhirRecord => Boolean(c)) : []);
      for (const c of codings) {
        if (typeof c.code !== 'string' || !c.code) continue;
        const system = typeof c.system === 'string' && c.system ? c.system : undefined;
        const key = `${system ?? ''}|${c.code}`;
        if (!seen.has(key)) {
          seen.add(key);
          pairs.push({ system, code: c.code });
        }
      }
    }
  }
  return pairs;
}

function resourceMatchesValueSet(resource: FhirRecord, expanded: Set<string>): boolean {
  for (const field of CLINICAL_CODE_FIELDS) {
    const val = toRecord(resource[field]);
    if (!val) continue;
    if (codingContainerMatchesExpanded(val, expanded)) return true;
  }
  return false;
}

function codingContainerMatchesExpanded(val: FhirRecord, expanded: Set<string>): boolean {
  if (typeof val.code === 'string') {
    const sys = typeof val.system === 'string' ? val.system : undefined;
    return expanded.has(sys ? `${sys}|${val.code}` : val.code) || expanded.has(val.code);
  }
  const codings = Array.isArray(val.coding) ? val.coding : [];
  for (const raw of codings) {
    const c = toRecord(raw);
    if (!c || typeof c.code !== 'string') continue;
    const sys = typeof c.system === 'string' ? c.system : undefined;
    if (expanded.has(sys ? `${sys}|${c.code}` : c.code) || expanded.has(c.code)) return true;
  }
  return false;
}

function collectMatchingSections(
  sections: unknown,
  targetSystem: string | undefined,
  targetCode: string,
  out: FhirRecord[],
): void {
  if (!Array.isArray(sections)) return;
  for (const raw of sections) {
    const sec = toRecord(raw);
    if (!sec) continue;
    const codings = Array.isArray(toRecord(sec.code)?.coding) ? (toRecord(sec.code)!.coding as unknown[]) : [];
    const matched = codings.some(rawCoding => {
      const c = toRecord(rawCoding);
      if (!c || c.code !== targetCode) return false;
      return !targetSystem || c.system === targetSystem;
    });
    if (matched) out.push(sec);
    if (Array.isArray(sec.section)) {
      collectMatchingSections(sec.section, targetSystem, targetCode, out);
    }
  }
}

function findCompositionInBundle(bundle: FhirRecord): FhirRecord | undefined {
  const entries = Array.isArray(bundle.entry) ? bundle.entry : [];
  for (const rawEntry of entries) {
    const res = toRecord(toRecord(rawEntry)?.resource);
    if (res?.resourceType === 'Composition') return res;
  }
  return undefined;
}

interface CachedDocumentBundleIndex {
  entries: readonly unknown[];
  length: number;
  index: Map<string, FhirRecord>;
}

const documentBundleIndexCache = new WeakMap<FhirRecord, CachedDocumentBundleIndex>();

function indexBundleEntries(bundle: FhirRecord): Map<string, FhirRecord> {
  const entries = Array.isArray(bundle.entry) ? bundle.entry : [];
  const cached = documentBundleIndexCache.get(bundle);
  if (cached && cached.entries === entries && cached.length === entries.length) {
    return cached.index;
  }
  const map = new Map<string, FhirRecord>();
  for (const rawEntry of entries) {
    const entry = toRecord(rawEntry);
    const res = toRecord(entry?.resource);
    if (!res || typeof res.resourceType !== 'string') continue;
    if (typeof entry?.fullUrl === 'string' && entry.fullUrl) {
      map.set(entry.fullUrl, res);
    }
    if (typeof res.id === 'string' && res.id) {
      map.set(`${res.resourceType}/${res.id}`, res);
      map.set(`urn:uuid:${res.id}`, res);
    }
  }
  documentBundleIndexCache.set(bundle, { entries, length: entries.length, index: map });
  return map;
}

function resolveBundleReference(ref: string, index: Map<string, FhirRecord>): FhirRecord | undefined {
  const direct = index.get(ref);
  if (direct) return direct;
  const tailMatch = ref.match(/([A-Z][A-Za-z]+\/[^/?#]+)$/);
  return tailMatch ? index.get(tailMatch[1]) : undefined;
}

function resolveBundle(bundle: unknown, rootResource: unknown): FhirRecord | undefined {
  const b = toRecord(bundle);
  if (b?.resourceType === 'Bundle') return b;
  const r = toRecord(rootResource);
  return r?.resourceType === 'Bundle' ? r : undefined;
}

function asSingleString(arg: unknown): string | undefined {
  const val = unwrapFhirPathValue(Array.isArray(arg) ? arg[0] : arg);
  return typeof val === 'string' && val.length > 0 ? val : undefined;
}

function toRecord(value: unknown): FhirRecord | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as FhirRecord : undefined;
}

export type BoundaryKind = 'lowBoundary' | 'highBoundary';

export interface FpDecimalValue extends ObjectRecord {
  asStr: string;
  decimalPlaces: number;
  toNumber(): number;
}

export interface ParsedDecimalLexeme {
  negative: boolean;
  intDigits: string;
  fracDigits: string;
  exponent: number;
}

export type TemporalClassification =
  | { kind: 'Date'; text: string }
  | { kind: 'DateTime'; text: string }
  | { kind: 'Time'; text: string };

export type NormalizedPrecisionArg =
  | { kind: 'default' }
  | { kind: 'empty' }
  | { kind: 'invalid' }
  | { kind: 'value'; value: number };

const MAX_DECIMAL_LEXEME_LENGTH = 128;
const MAX_DECIMAL_EXPONENT = 64;
const MAX_BOUNDARY_DECIMAL_PRECISION = 31;
const DECIMAL_LEXEME_RE = /^([+-])?(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/;
const DATE_ONLY_RE = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/;
const DATETIME_RE = /^(\d{4})(?:-(\d{2})(?:-(\d{2})(?:T(?:(\d{2})(?::(\d{2})(?::(\d{2})(?:\.(\d+))?)?)?(Z|[+-]\d{2}:\d{2})?)?)?)?)?(T)?$/;
const TIME_RE = /^T?(\d{2})(?::(\d{2})(?::(\d{2})(?:\.(\d+))?)?)?$/;

const QUANTITY_DATA_TYPES = new Set([
  'Quantity', 'SimpleQuantity', 'Age', 'Count', 'Distance', 'Duration', 'MoneyQuantity',
]);
const NON_TEMPORAL_PRIMITIVE_TYPES = new Set([
  'string', 'code', 'id', 'uri', 'url', 'canonical', 'oid', 'uuid', 'markdown', 'base64Binary', 'xhtml', 'boolean',
]);
const DATETIME_BOUNDARY_PRECISIONS = new Set([4, 6, 8, 10, 12, 14, 17]);
const DATE_BOUNDARY_PRECISIONS = new Set([4, 6, 8]);
const TIME_BOUNDARY_PRECISIONS = new Set([2, 4, 6, 9]);

type CompiledLiteralConverter = ReturnType<typeof fhirpath.compile<{ async: false; resolveInternalTypes: false }>>;
let toDateCompiled: CompiledLiteralConverter | undefined;
let toDateTimeCompiled: CompiledLiteralConverter | undefined;
let toTimeCompiled: CompiledLiteralConverter | undefined;

function buildFpDate(dateStr: string): unknown {
  toDateCompiled ??= fhirpath.compile('%s.toDate()', undefined, { async: false, resolveInternalTypes: false });
  const out = toDateCompiled({}, { s: dateStr });
  return Array.isArray(out) && out.length === 1 ? out[0] : dateStr;
}

function buildFpDateTime(dateTimeStr: string): unknown {
  toDateTimeCompiled ??= fhirpath.compile('%s.toDateTime()', undefined, { async: false, resolveInternalTypes: false });
  const out = toDateTimeCompiled({}, { s: dateTimeStr });
  return Array.isArray(out) && out.length === 1 ? out[0] : dateTimeStr;
}

function buildFpTime(timeStr: string): unknown {
  toTimeCompiled ??= fhirpath.compile('%s.toTime()', undefined, { async: false, resolveInternalTypes: false });
  const out = toTimeCompiled({}, { s: timeStr });
  return Array.isArray(out) && out.length === 1 ? out[0] : timeStr;
}

export function isFpDecimal(value: unknown): value is FpDecimalValue {
  return isObjectRecord(value)
    && typeof value.asStr === 'string'
    && typeof value.decimalPlaces === 'number'
    && typeof value.toNumber === 'function';
}

export function isFhirPathQuantityLiteral(item: unknown): item is ObjectRecord & { value: unknown; unit: string } {
  return isObjectRecord(item)
    && item.constructor?.name === 'FP_Quantity'
    && 'value' in item
    && typeof item.unit === 'string';
}

export function isPlainQuantityLike(value: unknown): value is ObjectRecord {
  return isObjectRecord(value)
    && !('fhirNodeDataType' in value)
    && !('resourceType' in value)
    && 'value' in value
    && ('unit' in value || 'code' in value || 'system' in value || 'comparator' in value);
}

export function extractQuantityObjectNode(item: unknown): { node: ObjectRecord; data: ObjectRecord } | null {
  if (!isFhirPathResourceNode(item) || !isObjectRecord(item.data)) return null;
  const nodeType = typeof item.fhirNodeDataType === 'string' ? item.fhirNodeDataType : undefined;
  if ((nodeType && QUANTITY_DATA_TYPES.has(nodeType)) || isPlainQuantityLike(item.data)) {
    return { node: item, data: item.data };
  }
  return null;
}

function extractOwnerNumberLexeme(node: unknown, numericValue: number): string | undefined {
  if (!isFhirPathResourceNode(node)) return undefined;
  const parent = isFhirPathResourceNode(node.parentResNode) ? node.parentResNode : undefined;
  const owner = parent?.data;
  if (!owner || typeof owner !== 'object') return undefined;
  if (typeof node.index === 'number') {
    if (Array.isArray(owner)) {
      const fromArray = numberSource(owner, String(node.index), numericValue);
      if (fromArray !== undefined) return fromArray;
    } else if (typeof node.propName === 'string') {
      const propVal = (owner as ObjectRecord)[node.propName];
      if (Array.isArray(propVal)) {
        const fromPropArray = numberSource(propVal, String(node.index), numericValue);
        if (fromPropArray !== undefined) return fromPropArray;
      }
    }
  }
  if (typeof node.propName === 'string') {
    const direct = numberSource(owner, node.propName, numericValue);
    if (direct !== undefined) return direct;
    if (typeof node.fhirNodeDataType === 'string' && node.fhirNodeDataType.length > 0) {
      const choiceKey = `${node.propName}${node.fhirNodeDataType[0].toUpperCase()}${node.fhirNodeDataType.slice(1)}`;
      return numberSource(owner, choiceKey, numericValue);
    }
  }
  return undefined;
}

export function extractNumericLexeme(item: unknown, ownerObj?: object, ownerKey?: string): string | null {
  const raw = unwrapFhirPathValue(item);
  if (isFpDecimal(raw)) {
    const num = raw.toNumber();
    const recorded = (ownerObj && ownerKey !== undefined ? numberSource(ownerObj, ownerKey, num) : undefined)
      ?? extractOwnerNumberLexeme(item, num);
    return (recorded ?? raw.asStr).trim();
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return null;
    const recorded = (ownerObj && ownerKey !== undefined ? numberSource(ownerObj, ownerKey, raw) : undefined)
      ?? extractOwnerNumberLexeme(item, raw);
    return (recorded ?? (Object.is(raw, -0) ? '-0' : String(raw))).trim();
  }
  return typeof raw === 'bigint' ? raw.toString() : null;
}

export function parseBoundedDecimalLexeme(lexeme: string): ParsedDecimalLexeme | null {
  if (lexeme.length === 0 || lexeme.length > MAX_DECIMAL_LEXEME_LENGTH) return null;
  const match = DECIMAL_LEXEME_RE.exec(lexeme);
  if (!match) return null;
  const exponent = match[4] !== undefined ? Number(match[4]) : 0;
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > MAX_DECIMAL_EXPONENT) return null;
  return { negative: match[1] === '-', intDigits: match[2], fracDigits: match[3] ?? '', exponent };
}

export function computeDecimalBoundary(
  lexeme: string,
  name: BoundaryKind,
  requestedPrecision: number,
): FpDecimalValue | null {
  if (!Number.isInteger(requestedPrecision)
    || requestedPrecision < 0
    || requestedPrecision > MAX_BOUNDARY_DECIMAL_PRECISION) {
    return null;
  }
  const parsed = parseBoundedDecimalLexeme(lexeme);
  if (!parsed) return null;

  const fracLen = parsed.fracDigits.length;
  const workScale = Math.max(0, fracLen + 1 - parsed.exponent, requestedPrecision + 1);
  const mantissa = BigInt(parsed.intDigits + parsed.fracDigits);
  const scaledMag = mantissa * (10n ** BigInt(workScale + parsed.exponent - fracLen));
  const scaledHalfUlp = 5n * (10n ** BigInt(workScale + parsed.exponent - fracLen - 1));
  const signedExact = parsed.negative ? -scaledMag : scaledMag;
  const boundaryExact = name === 'lowBoundary' ? signedExact - scaledHalfUlp : signedExact + scaledHalfUlp;

  const divisor = 10n ** BigInt(workScale - requestedPrecision);
  const halfDivisor = divisor / 2n;
  let roundedMag: bigint;
  let resultNegative: boolean;
  if (name === 'lowBoundary') {
    if (boundaryExact >= 0n) { roundedMag = boundaryExact / divisor; resultNegative = false; }
    else { roundedMag = (-boundaryExact + halfDivisor) / divisor; resultNegative = true; }
  } else if (boundaryExact >= 0n) {
    roundedMag = (boundaryExact + halfDivisor) / divisor; resultNegative = false;
  } else {
    roundedMag = (-boundaryExact) / divisor; resultNegative = roundedMag > 0n;
  }

  const digits = roundedMag.toString().padStart(requestedPrecision + 1, '0');
  const unsigned = requestedPrecision === 0
    ? digits
    : `${digits.slice(0, -requestedPrecision)}.${digits.slice(-requestedPrecision)}`;
  return fhirpath.FP_Decimal.getDecimal(`${resultNegative ? '-' : ''}${unsigned}`) as unknown as FpDecimalValue;
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) return (year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)) ? 29 : 28;
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

function isValidCalendarDate(year: number, month: number | null, day: number | null): boolean {
  if (month === null) return true;
  if (month < 1 || month > 12) return false;
  return day === null || (day >= 1 && day <= daysInMonth(year, month));
}

function pad2(n: number): string { return n < 10 ? `0${n}` : String(n); }

function formatMilliseconds(rawFraction: string | undefined, isHigh: boolean): string {
  if (!rawFraction) return isHigh ? '999' : '000';
  return rawFraction.length >= 3 ? rawFraction.slice(0, 3) : rawFraction.padEnd(3, isHigh ? '9' : '0');
}

export function classifyTemporalInput(item: unknown): TemporalClassification | null {
  if (isFhirPathResourceNode(item)) {
    if (item.data === null || item.data === undefined) return null;
    const nodeType = typeof item.fhirNodeDataType === 'string' ? item.fhirNodeDataType : undefined;
    if (nodeType && NON_TEMPORAL_PRIMITIVE_TYPES.has(nodeType)) return null;
    if (typeof item.data === 'string') {
      if (nodeType === 'date') return { kind: 'Date', text: item.data };
      if (nodeType === 'dateTime' || nodeType === 'instant') return { kind: 'DateTime', text: item.data };
      if (nodeType === 'time') return { kind: 'Time', text: item.data };
    }
    const converted = typeof item.convertData === 'function' ? item.convertData() : item.data;
    return converted !== item ? classifyTemporalObjectOrString(converted, nodeType) : null;
  }
  return classifyTemporalObjectOrString(item, undefined);
}

function classifyTemporalObjectOrString(raw: unknown, hintedType: string | undefined): TemporalClassification | null {
  if (isObjectRecord(raw) && typeof raw.asStr === 'string') {
    const ctorName = raw.constructor?.name;
    if (ctorName === 'FP_Date') return { kind: 'Date', text: raw.asStr };
    if (ctorName === 'FP_DateTime' || ctorName === 'FP_Instant') return { kind: 'DateTime', text: raw.asStr };
    if (ctorName === 'FP_Time') return { kind: 'Time', text: raw.asStr };
  }
  if (typeof raw !== 'string') return null;
  if (hintedType === 'date') return { kind: 'Date', text: raw };
  if (hintedType === 'dateTime' || hintedType === 'instant') return { kind: 'DateTime', text: raw };
  if (hintedType === 'time') return { kind: 'Time', text: raw };
  if (raw.startsWith('T') || TIME_RE.test(raw)) return { kind: 'Time', text: raw };
  if (raw.includes('T')) return { kind: 'DateTime', text: raw };
  return DATE_ONLY_RE.test(raw) ? { kind: 'Date', text: raw } : null;
}

export function computeTemporalPrecision(temporal: TemporalClassification): number | null {
  if (temporal.kind === 'Time') {
    const m = TIME_RE.exec(temporal.text);
    if (!m) return null;
    const hour = Number(m[1]);
    const minute = m[2] !== undefined ? Number(m[2]) : null;
    const second = m[3] !== undefined ? Number(m[3]) : null;
    if (hour > 23 || (minute !== null && minute > 59) || (second !== null && second > 60)) return null;
    return m[4] !== undefined ? 9 : second !== null ? 6 : minute !== null ? 4 : 2;
  }
  const m = DATETIME_RE.exec(temporal.text);
  if (!m) return null;
  const year = Number(m[1]);
  const month = m[2] !== undefined ? Number(m[2]) : null;
  const day = m[3] !== undefined ? Number(m[3]) : null;
  if (!isValidCalendarDate(year, month, day)) return null;
  const hour = m[4] !== undefined ? Number(m[4]) : null;
  const minute = m[5] !== undefined ? Number(m[5]) : null;
  const second = m[6] !== undefined ? Number(m[6]) : null;
  if ((hour !== null && hour > 23) || (minute !== null && minute > 59) || (second !== null && second > 60)) return null;
  if (temporal.kind === 'Date' && hour !== null) return null;
  return m[7] !== undefined ? 17 : second !== null ? 14 : minute !== null ? 12 : hour !== null ? 10 : day !== null ? 8 : month !== null ? 6 : 4;
}

export function computeTemporalBoundary(
  temporal: TemporalClassification,
  isHigh: boolean,
  requestedPrecision: number | undefined,
): unknown | null {
  if (temporal.kind === 'Time') {
    const prec = requestedPrecision ?? 9;
    if (!TIME_BOUNDARY_PRECISIONS.has(prec)) return null;
    const m = TIME_RE.exec(temporal.text);
    if (!m) return null;
    const hour = Number(m[1]);
    const minute = m[2] !== undefined ? Number(m[2]) : (isHigh ? 59 : 0);
    const secondRaw = m[3] !== undefined ? Number(m[3]) : (isHigh ? 59 : 0);
    const second = secondRaw === 60 ? 59 : secondRaw;
    if (hour > 23 || minute > 59 || second > 59) return null;
    let formatted = pad2(hour);
    if (prec >= 4) formatted += `:${pad2(minute)}`;
    if (prec >= 6) formatted += `:${pad2(second)}`;
    if (prec >= 9) formatted += `.${formatMilliseconds(m[4], isHigh)}`;
    return buildFpTime(formatted);
  }
  const isDateOnly = temporal.kind === 'Date';
  const prec = requestedPrecision ?? (isDateOnly ? 8 : 17);
  if (!(isDateOnly ? DATE_BOUNDARY_PRECISIONS : DATETIME_BOUNDARY_PRECISIONS).has(prec)) return null;
  const m = DATETIME_RE.exec(temporal.text);
  if (!m) return null;
  const year = Number(m[1]);
  const parsedMonth = m[2] !== undefined ? Number(m[2]) : null;
  const parsedDay = m[3] !== undefined ? Number(m[3]) : null;
  if (!isValidCalendarDate(year, parsedMonth, parsedDay)) return null;
  const month = parsedMonth ?? (isHigh ? 12 : 1);
  const day = parsedDay ?? (isHigh ? daysInMonth(year, month) : 1);
  const hour = m[4] !== undefined ? Number(m[4]) : (isHigh ? 23 : 0);
  const minute = m[5] !== undefined ? Number(m[5]) : (isHigh ? 59 : 0);
  const secondRaw = m[6] !== undefined ? Number(m[6]) : (isHigh ? 59 : 0);
  const second = secondRaw === 60 ? 59 : secondRaw;
  if (hour > 23 || minute > 59 || second > 59) return null;
  const yearStr = String(year).padStart(4, '0');
  if (prec === 4) return isDateOnly ? buildFpDate(yearStr) : buildFpDateTime(yearStr);
  const ymStr = `${yearStr}-${pad2(month)}`;
  if (prec === 6) return isDateOnly ? buildFpDate(ymStr) : buildFpDateTime(ymStr);
  const ymdStr = `${ymStr}-${pad2(day)}`;
  if (prec === 8) return isDateOnly ? buildFpDate(ymdStr) : buildFpDateTime(ymdStr);
  const tz = m[8] ?? (parsedDay === null && requestedPrecision === undefined ? '' : (isHigh ? '-12:00' : '+14:00'));
  let timePart = pad2(hour);
  if (prec >= 12) timePart += `:${pad2(minute)}`;
  if (prec >= 14) timePart += `:${pad2(second)}`;
  if (prec >= 17) timePart += `.${formatMilliseconds(m[7], isHigh)}`;
  return buildFpDateTime(`${ymdStr}T${timePart}${tz}`);
}

export function normalizeBoundaryPrecisionArg(precisionArg: unknown, fnName: string): NormalizedPrecisionArg {
  if (precisionArg === undefined) return { kind: 'default' };
  if (Array.isArray(precisionArg)) {
    if (precisionArg.length === 0) return { kind: 'empty' };
    if (precisionArg.length > 1) throw new Error(`${fnName}() precision argument must be a singleton Integer`);
    return normalizeSinglePrecision(precisionArg[0]);
  }
  return normalizeSinglePrecision(precisionArg);
}

function normalizeSinglePrecision(rawArg: unknown): NormalizedPrecisionArg {
  if (isFhirPathResourceNode(rawArg) && (rawArg.data === null || rawArg.data === undefined)) return { kind: 'empty' };
  const val = unwrapFhirPathValue(rawArg);
  if (isFpDecimal(val)) {
    const n = val.toNumber();
    return Number.isInteger(n) ? { kind: 'value', value: n } : { kind: 'invalid' };
  }
  if (typeof val === 'number') return Number.isInteger(val) ? { kind: 'value', value: val } : { kind: 'invalid' };
  if (typeof val === 'bigint') {
    const n = Number(val);
    return Number.isSafeInteger(n) ? { kind: 'value', value: n } : { kind: 'invalid' };
  }
  return { kind: 'invalid' };
}
