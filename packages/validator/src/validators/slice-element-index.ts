import type { ElementDefinition, StructureDefinition } from '../core/structure-definition-types.js';
import { lookupProfilePackageProvenance } from '../package/canonical-pin-provenance.js';
import { getProfileElements } from './slice-info-input.js';

const MAX_DESCENDANT_REFERENCES = 65_536;
const MIN_PLANNED_ELEMENTS = 256;
const MAX_PLANNED_ELEMENTS = 8_192;

function slicePrefixes(atPath: ElementDefinition[]): Set<string> {
  return new Set(atPath.filter(element => element.sliceName).flatMap(element => {
    const fallback = `${element.path}:${element.sliceName}`;
    return [`${element.id ?? fallback}.`, `${element.id || fallback}.`];
  }));
}

function indexWorthBuilding(elements: ElementDefinition[], prefixes: Set<string>): boolean {
  // A few direct scans cost less than building the index for a small slicing group.
  return prefixes.size >= 4 && prefixes.size * elements.length >= 2_000;
}

/** Lookup-only indexes over one extraction's elements; order and duplicate IDs remain significant. */
export function createSliceElementIndex(elements: ElementDefinition[], atPath: ElementDefinition[]) {
  const prefixes = slicePrefixes(atPath);
  return indexWorthBuilding(elements, prefixes) ? buildSliceElementIndex(elements, prefixes) : undefined;
}

function buildSliceElementIndex(elements: ElementDefinition[], prefixes: Set<string>) {
  const byId = new Map<string, ElementDefinition[]>();
  const byPrefix = new Map<string, ElementDefinition[]>();
  let descendantReferences = 0;
  let indexComplete = true;
  for (const element of elements) {
    if (typeof element.id !== 'string') continue;
    const sameId = byId.get(element.id);
    if (sameId) sameId.push(element);
    else byId.set(element.id, [element]);
    if (!indexComplete) continue;
    for (let offset = element.id.indexOf('.'); offset >= 0; offset = element.id.indexOf('.', offset + 1)) {
      const prefix = element.id.slice(0, offset + 1);
      if (!prefixes.has(prefix)) continue;
      // Malformed definitions may declare the same path at arbitrarily many ID depths.
      if (++descendantReferences > MAX_DESCENDANT_REFERENCES) {
        byPrefix.clear();
        indexComplete = false;
        break;
      }
      const descendants = byPrefix.get(prefix);
      if (descendants) descendants.push(element);
      else byPrefix.set(prefix, [element]);
    }
  }
  return {
    descendants(prefix: string): ElementDefinition[] {
      return indexComplete && prefixes.has(prefix) ? byPrefix.get(prefix) ?? []
        : elements.filter(element => typeof element.id === 'string' && element.id.startsWith(prefix));
    },
    ancestors(id: string | undefined): ElementDefinition[] {
      if (typeof id !== 'string') return [];
      const ancestors: ElementDefinition[] = [];
      for (let offset = id.indexOf('.'); offset >= 0; offset = id.indexOf('.', offset + 1)) {
        for (const ancestor of byId.get(id.slice(0, offset)) ?? []) ancestors.push(ancestor);
      }
      return ancestors;
    },
  };
}

const plans = new WeakMap<ElementDefinition[], ReturnType<typeof prepareSliceElementPlan>>();

/** A plan only indexes the current package definition. It neither selects profiles nor retains binding results. */
export function getSliceElementPlan(profile: StructureDefinition) {
  const snapshot = profile?.snapshot?.element;
  if (!Array.isArray(snapshot) || snapshot.length < MIN_PLANNED_ELEMENTS || snapshot.length > MAX_PLANNED_ELEMENTS
    || !lookupProfilePackageProvenance(profile)) return undefined;
  const existing = plans.get(snapshot);
  if (existing?.matches(snapshot)) return existing;
  const elements = getProfileElements(profile);
  if (elements.length !== snapshot.length || elements.some((element, index) => element !== snapshot[index])) return undefined;
  const plan = prepareSliceElementPlan(elements);
  plans.set(snapshot, plan);
  return plan;
}

function prepareSliceElementPlan(elements: ElementDefinition[]) {
  const byPath = new Map<string, ElementDefinition[]>();
  const shape = elements.map(element => {
    const { path, id, sliceName } = element;
    const atPath = byPath.get(path);
    if (atPath) atPath.push(element);
    else byPath.set(path, [element]);
    return { element, path, id, sliceName };
  });
  let index: ReturnType<typeof buildSliceElementIndex> | undefined;
  return {
    elements,
    idsIndexable: shape.every(({ id }) => id == null || typeof id === 'string'),
    atPath: (path: string) => byPath.get(path) ?? [],
    indexFor: (slices: ElementDefinition[]) => indexWorthBuilding(elements, slicePrefixes(slices))
      ? index ??= buildSliceElementIndex(elements, slicePrefixes(elements)) : undefined,
    matches: (snapshot: ElementDefinition[]) => snapshot.length === shape.length && shape.every((entry, offset) => {
      const element = snapshot[offset];
      return element === entry.element && element.path === entry.path && element.id === entry.id
        && element.sliceName === entry.sliceName;
    }),
  };
}
