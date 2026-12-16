import type { ElementDefinition, StructureDefinition } from '../structure-definition-types.js';
import { getPatternOrFixedValue } from './terminology-binding-pattern-matching.js';

interface SlicePlan {
  elements: ElementDefinition[] | undefined;
  length: number;
  childConstraints: WeakMap<ElementDefinition, ElementDefinition[]>;
  owningSlices: WeakMap<ElementDefinition, ElementDefinition | null>;
  siblingPatterns: WeakMap<ElementDefinition, ElementDefinition[]>;
  siblingSlices: WeakMap<ElementDefinition, ElementDefinition[]>;
  valueSetDiscriminated: WeakMap<ElementDefinition, boolean>;
}

export class TerminologySlicePlanCache {
  private readonly plans = new WeakMap<StructureDefinition, SlicePlan>();

  getSliceChildConstraints(
    structureDef: StructureDefinition,
    elementDef: ElementDefinition,
  ): ElementDefinition[] {
    if (!elementDef.id || !elementDef.sliceName) return [];
    const plan = this.getPlan(structureDef);
    const cached = plan.childConstraints.get(elementDef);
    if (cached) return cached;
    const prefix = `${elementDef.id}.`;
    const discriminatorPaths = this.valueDiscriminatorPaths(structureDef, elementDef);
    const scopeByDiscriminator = discriminatorPaths.size > 0 && !discriminatorPaths.has('$this');
    // A child constraint inside a slice is only part of slice selection when
    // no explicit field discriminator paths exist (or $this), or when the
    // constraint sits on (or under) one of those discriminator paths. Content
    // constraints outside discriminator paths (such as BP's fixed `mm[Hg]`
    // on `value[x].code`) must not exclude malformed repeats from the slice.
    const constraints = plan.elements?.filter((candidate) => {
      if (typeof candidate.id !== 'string' || !candidate.id.startsWith(prefix)) return false;
      if (getPatternOrFixedValue(candidate) === undefined) return false;
      const relativeId = candidate.id.slice(prefix.length);
      const stripped = stripSliceNames(relativeId);
      if (scopeByDiscriminator) {
        return matchesDiscriminatorPath(discriminatorPaths, stripped);
      }
      return !relativeId.includes(':');
    }) ?? [];
    plan.childConstraints.set(elementDef, constraints);
    return constraints;
  }

  private valueDiscriminatorPaths(
    structureDef: StructureDefinition,
    sliceElement: ElementDefinition,
  ): Set<string> {
    const sliceId = sliceElement.id ?? '';
    const lastColon = sliceId.lastIndexOf(':');
    if (lastColon < 0) return new Set();
    const baseId = sliceId.slice(0, lastColon);
    const discriminators = this.getPlan(structureDef).elements
      ?.find(element => element.id === baseId)?.slicing?.discriminator ?? [];
    return new Set(
      discriminators
        .filter(d => d.type === 'value' || d.type === 'pattern')
        .map(d => d.path || '$this'),
    );
  }

  getOwningSliceElement(
    structureDef: StructureDefinition,
    elementDef: ElementDefinition,
  ): ElementDefinition | null {
    if (!elementDef.id || !elementDef.id.includes(':')) return null;
    if (elementDef.sliceName) return elementDef;
    const plan = this.getPlan(structureDef);
    if (plan.owningSlices.has(elementDef)) return plan.owningSlices.get(elementDef) ?? null;
    const owner = plan.elements
      ?.filter((candidate) =>
        Boolean(candidate.sliceName)
        && typeof candidate.id === 'string'
        && elementDef.id!.startsWith(`${candidate.id}.`),
      )
      .sort((left, right) => right.id!.length - left.id!.length)[0] ?? null;
    plan.owningSlices.set(elementDef, owner);
    return owner;
  }

  isValueSetDiscriminatedSliceRoot(
    elementDef: ElementDefinition,
    structureDef: StructureDefinition,
  ): boolean {
    if (!elementDef.sliceName || !elementDef.id?.includes(':') || !elementDef.binding?.valueSet) return false;
    const plan = this.getPlan(structureDef);
    const cached = plan.valueSetDiscriminated.get(elementDef);
    if (cached !== undefined) return cached;
    const result = (plan.elements?.some((candidate) =>
      candidate !== elementDef
      && candidate.path === elementDef.path
      && Boolean(candidate.sliceName)
      && Boolean(candidate.binding?.valueSet),
    ) ?? false) && !this.fixesDiscriminatorValue(structureDef, elementDef);
    plan.valueSetDiscriminated.set(elementDef, result);
    return result;
  }

  /**
   * Slices whose discriminator element carries a fixed value (KBV's coding
   * slices, told apart by system) are decided by that value; their bindings
   * constrain the members rather than sort them.
   */
  private fixesDiscriminatorValue(structureDef: StructureDefinition, sliceElement: ElementDefinition): boolean {
    const sliceId = sliceElement.id ?? '';
    const baseId = sliceId.slice(0, sliceId.lastIndexOf(':'));
    const discriminators = this.getPlan(structureDef).elements
      ?.find(element => element.id === baseId)?.slicing?.discriminator ?? [];
    const childPaths = new Set(this.getSliceChildConstraints(structureDef, sliceElement)
      .map(child => child.id!.slice(sliceId.length + 1)));
    return discriminators.some(({ type, path }) => (type === 'value' || type === 'pattern') && childPaths.has(path));
  }

  getSiblingSlicePatterns(
    structureDef: StructureDefinition,
    elementDef: ElementDefinition,
  ): ElementDefinition[] {
    const elementId = elementDef.id;
    if (!elementId || !elementDef.sliceName) return [];
    const plan = this.getPlan(structureDef);
    const cached = plan.siblingPatterns.get(elementDef);
    if (cached) return cached;
    const slicePrefix = elementId.slice(0, elementId.lastIndexOf(':') + 1);
    const siblings = plan.elements?.filter((candidate) =>
      candidate.id !== elementId
      && candidate.id?.startsWith(slicePrefix)
      && candidate.path === elementDef.path
      && Boolean(
        (candidate as ElementDefinition & { patternCoding?: unknown }).patternCoding
        || (candidate as ElementDefinition & { patternCodeableConcept?: unknown }).patternCodeableConcept,
      ),
    ) ?? [];
    plan.siblingPatterns.set(elementDef, siblings);
    return siblings;
  }

  getSiblingSlices(
    structureDef: StructureDefinition,
    elementDef: ElementDefinition,
  ): ElementDefinition[] {
    const elementId = elementDef.id;
    if (!elementId || !elementDef.sliceName) return [];
    const plan = this.getPlan(structureDef);
    const cached = plan.siblingSlices.get(elementDef);
    if (cached) return cached;
    const slicePrefix = elementId.slice(0, elementId.lastIndexOf(':') + 1);
    const siblings = plan.elements?.filter((candidate) =>
      candidate.id !== elementId
      && candidate.id?.startsWith(slicePrefix)
      && candidate.path === elementDef.path
      && Boolean(candidate.sliceName),
    ) ?? [];
    plan.siblingSlices.set(elementDef, siblings);
    return siblings;
  }

  private getPlan(structureDef: StructureDefinition): SlicePlan {
    const elements = structureDef.snapshot?.element;
    const current = this.plans.get(structureDef);
    if (current && current.elements === elements && current.length === (elements?.length ?? 0)) return current;
    const plan: SlicePlan = {
      elements,
      length: elements?.length ?? 0,
      childConstraints: new WeakMap(),
      owningSlices: new WeakMap(),
      siblingPatterns: new WeakMap(),
      siblingSlices: new WeakMap(),
      valueSetDiscriminated: new WeakMap(),
    };
    this.plans.set(structureDef, plan);
    return plan;
  }
}

function stripSliceNames(path: string): string {
  return path.split('.').map(segment => segment.split(':')[0]).join('.');
}

function matchesDiscriminatorPath(discriminatorPaths: ReadonlySet<string>, relativePath: string): boolean {
  for (const path of discriminatorPaths) {
    if (relativePath === path || relativePath.startsWith(`${path}.`)) return true;
  }
  return false;
}
