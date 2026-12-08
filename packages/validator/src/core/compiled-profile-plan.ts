import type { ElementDefinition, StructureDefinition } from './structure-definition-types.js';

const CHOICE_TYPE_SUFFIXES = [
  'String', 'Boolean', 'Integer', 'Decimal', 'DateTime', 'Date', 'Time', 'Instant',
  'Uri', 'Url', 'Canonical', 'Base64Binary', 'Code', 'Oid', 'Id', 'Markdown',
  'UnsignedInt', 'PositiveInt', 'Integer64', 'Uuid', 'Quantity', 'Range', 'Ratio',
  'RatioRange', 'Period', 'Coding', 'CodeableConcept', 'CodeableReference', 'Identifier',
  'Reference', 'Attachment', 'Address', 'Age', 'Annotation', 'ContactPoint', 'Count',
  'Distance', 'Duration', 'HumanName', 'Money', 'SampledData', 'Signature', 'Timing',
  'ContactDetail', 'Contributor', 'DataRequirement', 'Expression', 'ParameterDefinition',
  'RelatedArtifact', 'TriggerDefinition', 'UsageContext', 'Dosage', 'Meta',
  'Availability', 'ExtendedContactDetail', 'VirtualServiceDetail',
] as const;

const PLAIN_FHIR_PATH = /^[A-Za-z][A-Za-z0-9]*(?:\.[A-Za-z][A-Za-z0-9]*)+$/;
const DIGITS_ONLY = /^\d+$/;
const MAX_DESCENDANT_REFERENCES = 65_536;
const EMPTY_ELEMENTS: readonly ElementDefinition[] = Object.freeze([]);

export interface StructuralPlainElementMeta {
  readonly rootType: string;
  readonly parentPath: string;
  readonly isOptionalPlain: boolean;
}

/**
 * Pre-compiled O(1) lookup tables over a StructureDefinition's elements.
 * Cached per StructureDefinition via WeakMap for automatic GC and zero
 * repeated O(N) scans across validations of the same profile.
 */
export interface CompiledProfilePlan {
  readonly hasSnapshot: boolean;
  readonly hasContentReferences: boolean;
  readonly isFrozen: boolean;
  readonly idsIndexable: boolean;
  readonly elements: readonly ElementDefinition[];
  readonly elementsByPath: ReadonlyMap<string, ElementDefinition>;
  readonly elementsListByPath: ReadonlyMap<string, readonly ElementDefinition[]>;
  readonly elementsById: ReadonlyMap<string, ElementDefinition>;
  readonly directChildrenByParent: ReadonlyMap<string, readonly ElementDefinition[]>;
  readonly choicePropertyMap: ReadonlyMap<string, ReadonlyMap<string, ElementDefinition>>;
  readonly slicesByPath: ReadonlyMap<string, readonly ElementDefinition[]>;
  readonly slicingRoots: ReadonlyMap<string, ElementDefinition>;
  readonly slicingElements: readonly ElementDefinition[];
  readonly requiredElements: readonly ElementDefinition[];
  readonly unslicedElements: readonly ElementDefinition[];
  readonly structuralMetaByElement: ReadonlyMap<ElementDefinition, StructuralPlainElementMeta>;
  readonly constrainedPaths: ReadonlySet<string>;
  getSliceDescendants(slicePrefix: string): readonly ElementDefinition[];
  getAncestorsById(id: string | undefined): readonly ElementDefinition[];
}

interface ElementShapeSnapshot { element: ElementDefinition; path: string; id: unknown; sliceName: unknown; }

interface CachedPlanEntry {
  plan: CompiledProfilePlan; hasSnapshot: boolean;
  sourceElements: ElementDefinition[] | undefined; sourceLength: number;
  frozen: boolean; mutableShape?: ElementShapeSnapshot[];
}

const planCache = new WeakMap<StructureDefinition, CachedPlanEntry>();

/** Return the WeakMap-cached CompiledProfilePlan for `sd`, compiling once on first access. */
export function getCompiledProfilePlan(
  sd: StructureDefinition,
  options?: { verifyMutable?: boolean },
): CompiledProfilePlan {
  const cached = planCache.get(sd);
  if (cached) {
    if (cached.frozen) return cached.plan;
    const current = selectRawElements(sd);
    if (cached.hasSnapshot === current.hasSnapshot && cached.sourceElements === current.raw
      && (current.raw?.length ?? 0) === cached.sourceLength
      && (!options?.verifyMutable || matchesMutableShape(current.raw, cached.mutableShape))) {
      return cached.plan;
    }
  }
  const selected = selectRawElements(sd);
  const frozen = isDefinitionDeeplyFrozen(sd, selected.raw, selected.hasSnapshot);
  const { plan, mutableShape } = compileProfilePlan(selected.raw, selected.hasSnapshot, frozen);
  planCache.set(sd, {
    plan, hasSnapshot: selected.hasSnapshot, sourceElements: selected.raw,
    sourceLength: selected.raw?.length ?? 0, frozen, mutableShape,
  });
  return plan;
}

/** Reuse a compiled plan when a prepared copy shares the exact same frozen element array. */
export function shareCompiledProfilePlan(source: StructureDefinition, target: StructureDefinition): void {
  const existing = planCache.get(source);
  if (!existing || !existing.sourceElements || !Object.isFrozen(existing.sourceElements)) return;
  const targetSelected = selectRawElements(target);
  if (targetSelected.hasSnapshot !== existing.hasSnapshot || targetSelected.raw !== existing.sourceElements) return;
  const frozen = isDefinitionDeeplyFrozen(target, targetSelected.raw, targetSelected.hasSnapshot);
  planCache.set(target, {
    plan: existing.plan, hasSnapshot: existing.hasSnapshot, sourceElements: targetSelected.raw,
    sourceLength: existing.sourceLength, frozen, mutableShape: existing.mutableShape,
  });
}

function selectRawElements(sd: StructureDefinition): { raw: ElementDefinition[] | undefined; hasSnapshot: boolean } {
  const snapshot = sd?.snapshot?.element;
  if (Array.isArray(snapshot) && snapshot.some(isValidElement)) return { raw: snapshot, hasSnapshot: true };
  const differential = sd?.differential?.element;
  if (Array.isArray(differential) && differential.some(isValidElement)) return { raw: differential, hasSnapshot: false };
  return { raw: Array.isArray(snapshot) ? snapshot : undefined, hasSnapshot: false };
}

function isDefinitionDeeplyFrozen(
  sd: StructureDefinition, raw: ElementDefinition[] | undefined, hasSnapshot: boolean,
): boolean {
  if (!sd || typeof sd !== 'object' || !Object.isFrozen(sd)) return false;
  if (sd.snapshot && !Object.isFrozen(sd.snapshot)) return false;
  if (!hasSnapshot && Array.isArray(sd.snapshot?.element) && !isArrayDeeplyFrozen(sd.snapshot.element)) return false;
  if (!hasSnapshot && sd.differential && !Object.isFrozen(sd.differential)) return false;
  return !raw || isArrayDeeplyFrozen(raw);
}

function isArrayDeeplyFrozen(items: readonly unknown[]): boolean {
  return Object.isFrozen(items) && items.every(el => !el || typeof el !== 'object' || Object.isFrozen(el));
}

function matchesMutableShape(
  raw: ElementDefinition[] | undefined, shape: ElementShapeSnapshot[] | undefined,
): boolean {
  if (!shape) return !raw || raw.length === 0;
  if (!raw || raw.length !== shape.length) return false;
  for (let i = 0; i < shape.length; i++) {
    const entry = shape[i];
    const el = raw[i];
    if (el !== entry.element || el.path !== entry.path || el.id !== entry.id || el.sliceName !== entry.sliceName) return false;
  }
  return true;
}

function compileProfilePlan(
  rawElements: ElementDefinition[] | undefined,
  hasSnapshot: boolean,
  isFrozen: boolean,
): { plan: CompiledProfilePlan; mutableShape?: ElementShapeSnapshot[] } {
  const elements: ElementDefinition[] = [];
  const elementsByPath = new Map<string, ElementDefinition>();
  const elementsListByPath = new Map<string, ElementDefinition[]>();
  const elementsById = new Map<string, ElementDefinition>();
  let elementsListById: Map<string, ElementDefinition[]> | undefined;
  const directChildrenByParent = new Map<string, ElementDefinition[]>();
  const choicePropertyMap = new Map<string, Map<string, ElementDefinition>>();
  const slicesByPath = new Map<string, ElementDefinition[]>();
  const slicingRoots = new Map<string, ElementDefinition>();
  const slicingElements: ElementDefinition[] = [];
  const requiredElements: ElementDefinition[] = [];
  const unslicedElements: ElementDefinition[] = [];
  const structuralMetaByElement = new Map<ElementDefinition, StructuralPlainElementMeta>();
  const constrainedPaths = new Set<string>();
  const sliceDescendantsByPrefix = new Map<string, ElementDefinition[]>();
  const mutableShape = !isFrozen && Array.isArray(rawElements) ? [] as ElementShapeSnapshot[] : undefined;
  let sliceDescendantsComplete = true;
  let descendantRefs = 0;
  let hasContentReferences = false;
  let idsIndexable = true;

  if (Array.isArray(rawElements)) {
    for (const candidate of rawElements) {
      if (!isValidElement(candidate)) continue;
      elements.push(candidate);
      mutableShape?.push({ element: candidate, path: candidate.path, id: candidate.id, sliceName: candidate.sliceName });
      if (candidate.id != null && typeof candidate.id !== 'string') idsIndexable = false;
      const path = candidate.path;
      if (!hasContentReferences && typeof candidate.contentReference === 'string' && candidate.contentReference.length > 0) {
        hasContentReferences = true;
      }
      pushToMapList(elementsListByPath, path, candidate);

      if (typeof candidate.id === 'string' && candidate.id.length > 0) {
        const prev = elementsById.get(candidate.id);
        if (!prev) {
          elementsById.set(candidate.id, candidate);
        } else {
          elementsListById ??= new Map();
          const list = elementsListById.get(candidate.id);
          if (list) list.push(candidate);
          else elementsListById.set(candidate.id, [prev, candidate]);
        }
        if (sliceDescendantsComplete && candidate.id.includes(':')) {
          const updated = indexSliceDescendants(candidate, sliceDescendantsByPrefix, descendantRefs);
          if (updated < 0) { sliceDescendantsByPrefix.clear(); sliceDescendantsComplete = false; }
          else descendantRefs = updated;
        }
      }

      const hasSliceName = typeof candidate.sliceName === 'string' && candidate.sliceName.length > 0;
      const isUnsliced = !hasSliceName && !(typeof candidate.id === 'string' && candidate.id.includes(':'));
      if (isUnsliced) {
        if (!elementsByPath.has(path)) elementsByPath.set(path, candidate);
        unslicedElements.push(candidate);
        if (typeof candidate.min === 'number' && candidate.min > 0) requiredElements.push(candidate);
        const lastDot = path.lastIndexOf('.');
        if (lastDot > 0) {
          const parentPath = path.slice(0, lastDot);
          pushToMapList(directChildrenByParent, parentPath, candidate);
          if (path.endsWith('[x]')) {
            indexChoiceProperty(choicePropertyMap, parentPath, path.slice(lastDot + 1, -3), candidate);
          } else if (PLAIN_FHIR_PATH.test(path)) {
            structuralMetaByElement.set(candidate, {
              rootType: path.slice(0, path.indexOf('.')),
              parentPath,
              isOptionalPlain: isOptionalPlainElement(candidate),
            });
          }
        }
      }

      if (hasSliceName) pushToMapList(slicesByPath, path, candidate);
      if (isObjectRecord(candidate.slicing)) {
        slicingElements.push(candidate);
        if (!slicingRoots.has(path)) slicingRoots.set(path, candidate);
      }
      if (!constrainedPaths.has(path) && hasNonTrivialRestriction(candidate)) constrainedPaths.add(path);
    }
  }

  const plan: CompiledProfilePlan = {
    hasSnapshot, hasContentReferences, isFrozen, idsIndexable, elements, elementsByPath,
    elementsListByPath, elementsById, directChildrenByParent, choicePropertyMap, slicesByPath,
    slicingRoots, slicingElements, requiredElements, unslicedElements, structuralMetaByElement,
    constrainedPaths,
    getSliceDescendants(slicePrefix: string): readonly ElementDefinition[] {
      if (sliceDescendantsComplete && hasSliceMarkerBeforeTrailingDot(slicePrefix)) {
        return sliceDescendantsByPrefix.get(slicePrefix) ?? EMPTY_ELEMENTS;
      }
      return elements.filter(el => typeof el.id === 'string' && el.id.startsWith(slicePrefix));
    },
    getAncestorsById(id: string | undefined): readonly ElementDefinition[] {
      if (typeof id !== 'string' || id.length === 0) return EMPTY_ELEMENTS;
      const ancestors: ElementDefinition[] = [];
      for (let dot = id.indexOf('.'); dot >= 0; dot = id.indexOf('.', dot + 1)) {
        const ancestorId = id.slice(0, dot);
        const dupList = elementsListById?.get(ancestorId);
        if (dupList) { ancestors.push(...dupList); continue; }
        const single = elementsById.get(ancestorId);
        if (single) ancestors.push(single);
      }
      return ancestors;
    },
  };

  return { plan, mutableShape: mutableShape && mutableShape.length === (rawElements?.length ?? 0) ? mutableShape : undefined };
}

function indexSliceDescendants(
  element: ElementDefinition, byPrefix: Map<string, ElementDefinition[]>, currentRefs: number,
): number {
  const id = element.id!;
  let refs = currentRefs;
  let segmentStart = 0;
  for (let dot = id.indexOf('.'); dot >= 0; dot = id.indexOf('.', dot + 1)) {
    const colon = id.indexOf(':', segmentStart);
    if (colon >= 0 && colon < dot) {
      if (++refs > MAX_DESCENDANT_REFERENCES) return -1;
      pushToMapList(byPrefix, id.slice(0, dot + 1), element);
    }
    segmentStart = dot + 1;
  }
  return refs;
}

function hasSliceMarkerBeforeTrailingDot(prefix: string): boolean {
  if (!prefix.endsWith('.')) return false;
  const prevDot = prefix.lastIndexOf('.', prefix.length - 2);
  const colon = prefix.indexOf(':', prevDot + 1);
  return colon >= 0 && colon < prefix.length - 1;
}

function indexChoiceProperty(
  choicePropertyMap: Map<string, Map<string, ElementDefinition>>,
  parentPath: string, baseName: string, element: ElementDefinition,
): void {
  if (!baseName) return;
  let parentChoices = choicePropertyMap.get(parentPath);
  if (!parentChoices) {
    parentChoices = new Map<string, ElementDefinition>();
    choicePropertyMap.set(parentPath, parentChoices);
  }
  for (const suffix of choiceSuffixesForElement(element)) {
    const choiceKey = `${baseName}${suffix}`;
    if (!parentChoices.has(choiceKey)) parentChoices.set(choiceKey, element);
  }
}

function choiceSuffixesForElement(element: ElementDefinition): readonly string[] {
  if (!Array.isArray(element.type) || element.type.length === 0) return CHOICE_TYPE_SUFFIXES;
  const suffixes: string[] = [];
  for (const type of element.type) {
    const code = typeof type?.code === 'string' ? type.code : '';
    if (!code) continue;
    const normalized = code.includes('/') ? code.slice(code.lastIndexOf('/') + 1) : code;
    const suffix = normalized.length > 0 ? normalized.charAt(0).toUpperCase() + normalized.slice(1) : '';
    if (suffix && !suffixes.includes(suffix)) suffixes.push(suffix);
  }
  return suffixes.length > 0 ? suffixes : CHOICE_TYPE_SUFFIXES;
}

function isOptionalPlainElement(element: ElementDefinition): boolean {
  return (element.min ?? 0) === 0
    && !element.mustSupport
    && (element.max === undefined || element.max === '*' || DIGITS_ONLY.test(element.max));
}

function hasNonTrivialRestriction(element: ElementDefinition): boolean {
  if (typeof element.min === 'number' && element.min > 0) return true;
  if (element.max === '0') return true;
  const baseMax = isObjectRecord(element.base) && typeof element.base.max === 'string' ? element.base.max : undefined;
  if (baseMax !== undefined && typeof element.max === 'string' && element.max !== baseMax) return true;
  if (element.binding && (
    typeof element.binding.valueSet === 'string'
    || element.binding.strength === 'required'
    || element.binding.strength === 'extensible'
  )) return true;
  if (Array.isArray(element.constraint) && element.constraint.length > 0) return true;
  if (Array.isArray(element.type)) {
    if (element.type.some(t => (Array.isArray(t?.profile) && t.profile.length > 0)
      || (Array.isArray(t?.targetProfile) && t.targetProfile.length > 0))) return true;
    if (element.path.endsWith('[x]') && element.type.length === 1) return true;
  }
  if (element.maxLength !== undefined || element.minLength !== undefined) return true;
  return Object.keys(element).some(key =>
    (key.startsWith('fixed') || key.startsWith('pattern') || key.startsWith('minValue') || key.startsWith('maxValue'))
    && element[key] !== undefined,
  );
}

function pushToMapList<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const existing = map.get(key);
  if (existing) existing.push(value);
  else map.set(key, [value]);
}

function isValidElement(value: unknown): value is ElementDefinition {
  return isObjectRecord(value) && typeof value.path === 'string' && value.path.length > 0;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
