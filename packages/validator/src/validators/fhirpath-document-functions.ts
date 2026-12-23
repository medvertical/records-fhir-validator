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
  fn: (inputs: unknown[], argument: unknown) => unknown;
  arity: Record<number, FHIRPathInvocationParameterType[]>;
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
      fn: (inputs: unknown[], arg1: unknown, arg2?: unknown) =>
        evaluateSectionFunction(inputs, arg1, arg2, effectiveBundle),
      arity: { 1: ['String'], 2: ['String', 'String'] },
    },
    entryIn: {
      fn: (inputs: unknown[], valueSetArg: unknown) =>
        evaluateEntryInFunction(inputs, valueSetArg, effectiveBundle, cache, resolvedMemberships),
      arity: { 1: ['String'] },
    },
    resourcesIn: {
      fn: (inputs: unknown[], valueSetArg: unknown) =>
        evaluateResourcesInFunction(inputs, valueSetArg, effectiveBundle, cache, resolvedMemberships),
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
  return matches;
}

function evaluateEntryInFunction(
  inputs: unknown[],
  valueSetArg: unknown,
  bundle: FhirRecord | undefined,
  cache: ValueSetCache,
  resolvedMemberships?: ReadonlyMap<string, Set<string>>,
): unknown[] {
  const valueSetUrl = asSingleString(valueSetArg);
  if (!valueSetUrl || !bundle) return [];
  const expanded = resolvedMemberships?.get(valueSetUrl) ?? cache.getExpandedCodesForMembership(valueSetUrl);
  if (!expanded || expanded.size === 0) return [];

  const resourceIndex = indexBundleEntries(bundle);
  const results: FhirRecord[] = [];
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
        results.push(target);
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
): unknown[] {
  const valueSetUrl = asSingleString(valueSetArg);
  if (!valueSetUrl) return [];
  const expanded = resolvedMemberships?.get(valueSetUrl) ?? cache.getExpandedCodesForMembership(valueSetUrl);
  if (!expanded || expanded.size === 0) return [];

  const results: FhirRecord[] = [];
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
        results.push(res);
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
