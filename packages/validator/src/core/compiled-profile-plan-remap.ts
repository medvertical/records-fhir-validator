import type { ElementDefinition } from './structure-definition-types.js';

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

function remapElement(
  el: ElementDefinition,
  replaced: ReadonlyMap<ElementDefinition, ElementDefinition>,
): ElementDefinition {
  return replaced.get(el) ?? el;
}

function remapArray(
  items: readonly ElementDefinition[],
  replaced: ReadonlyMap<ElementDefinition, ElementDefinition>,
): readonly ElementDefinition[] {
  let changed = false;
  for (let i = 0; i < items.length; i++) {
    if (replaced.has(items[i])) {
      changed = true;
      break;
    }
  }
  if (!changed) return items;
  return items.map(item => remapElement(item, replaced));
}

function remapValueMap(
  source: ReadonlyMap<string, ElementDefinition>,
  replaced: ReadonlyMap<ElementDefinition, ElementDefinition>,
): ReadonlyMap<string, ElementDefinition> {
  let copy: Map<string, ElementDefinition> | undefined;
  for (const [key, value] of source) {
    const next = replaced.get(value);
    if (next) {
      if (!copy) copy = new Map(source);
      copy.set(key, next);
    }
  }
  return copy ?? source;
}

function remapListMap(
  source: ReadonlyMap<string, readonly ElementDefinition[]>,
  replaced: ReadonlyMap<ElementDefinition, ElementDefinition>,
): ReadonlyMap<string, readonly ElementDefinition[]> {
  let copy: Map<string, readonly ElementDefinition[]> | undefined;
  for (const [key, list] of source) {
    const remapped = remapArray(list, replaced);
    if (remapped !== list) {
      if (!copy) copy = new Map(source);
      copy.set(key, remapped);
    }
  }
  return copy ?? source;
}

function remapChoiceMap(
  source: ReadonlyMap<string, ReadonlyMap<string, ElementDefinition>>,
  replaced: ReadonlyMap<ElementDefinition, ElementDefinition>,
): ReadonlyMap<string, ReadonlyMap<string, ElementDefinition>> {
  let copy: Map<string, ReadonlyMap<string, ElementDefinition>> | undefined;
  for (const [parentPath, inner] of source) {
    const remapped = remapValueMap(inner, replaced);
    if (remapped !== inner) {
      if (!copy) copy = new Map(source);
      copy.set(parentPath, remapped);
    }
  }
  return copy ?? source;
}

function remapStructuralMeta(
  source: ReadonlyMap<ElementDefinition, StructuralPlainElementMeta>,
  replaced: ReadonlyMap<ElementDefinition, ElementDefinition>,
): ReadonlyMap<ElementDefinition, StructuralPlainElementMeta> {
  let copy: Map<ElementDefinition, StructuralPlainElementMeta> | undefined;
  for (const [orig, next] of replaced) {
    const meta = source.get(orig);
    if (meta) {
      if (!copy) copy = new Map(source);
      copy.delete(orig);
      copy.set(next, meta);
    }
  }
  return copy ?? source;
}

/**
 * Reuse an existing CompiledProfilePlan when `copyReferenceDeclarations` only
 * shallow-copied a subset of ElementDefinitions to isolate ElementType provenance.
 */
export function remapCompiledProfilePlan(
  plan: CompiledProfilePlan,
  isFrozen: boolean,
  replaced: ReadonlyMap<ElementDefinition, ElementDefinition>,
): CompiledProfilePlan {
  if (replaced.size === 0) {
    return plan.isFrozen === isFrozen ? plan : { ...plan, isFrozen };
  }
  const elements = remapArray(plan.elements, replaced);
  const elementsByPath = remapValueMap(plan.elementsByPath, replaced);
  const elementsListByPath = remapListMap(plan.elementsListByPath, replaced);
  const elementsById = remapValueMap(plan.elementsById, replaced);
  const directChildrenByParent = remapListMap(plan.directChildrenByParent, replaced);
  const choicePropertyMap = remapChoiceMap(plan.choicePropertyMap, replaced);
  const slicesByPath = remapListMap(plan.slicesByPath, replaced);
  const slicingRoots = remapValueMap(plan.slicingRoots, replaced);
  const slicingElements = remapArray(plan.slicingElements, replaced);
  const requiredElements = remapArray(plan.requiredElements, replaced);
  const unslicedElements = remapArray(plan.unslicedElements, replaced);
  const structuralMetaByElement = remapStructuralMeta(plan.structuralMetaByElement, replaced);
  const sliceCache = new Map<string, readonly ElementDefinition[]>();

  return {
    hasSnapshot: plan.hasSnapshot,
    hasContentReferences: plan.hasContentReferences,
    isFrozen,
    idsIndexable: plan.idsIndexable,
    elements,
    elementsByPath,
    elementsListByPath,
    elementsById,
    directChildrenByParent,
    choicePropertyMap,
    slicesByPath,
    slicingRoots,
    slicingElements,
    requiredElements,
    unslicedElements,
    structuralMetaByElement,
    constrainedPaths: plan.constrainedPaths,
    getSliceDescendants(slicePrefix: string): readonly ElementDefinition[] {
      const cached = sliceCache.get(slicePrefix);
      if (cached) return cached;
      const remapped = remapArray(plan.getSliceDescendants(slicePrefix), replaced);
      sliceCache.set(slicePrefix, remapped);
      return remapped;
    },
    getAncestorsById(id: string | undefined): readonly ElementDefinition[] {
      return remapArray(plan.getAncestorsById(id), replaced);
    },
  };
}
