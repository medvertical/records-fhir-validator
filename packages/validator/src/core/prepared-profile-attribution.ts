import { normalizeChoiceTypePath } from './choice-type-path.js';
import type { ElementDefinition } from './structure-definition-types.js';

export type PreparedDeclaredMinimums = ReadonlyArray<readonly [path: string, elementIndex: number]>;
type ElementIndex = ReadonlyMap<string, ElementDefinition>;
const minimums = new WeakMap<ElementDefinition[], { plan: PreparedDeclaredMinimums; index: ElementIndex }>();

/** Keep the first unsliced definition at a normalized path, including when it imposes no minimum. */
export function compileDeclaredProfileMinimums(elements: ElementDefinition[]): PreparedDeclaredMinimums | undefined {
  if (elements.length > 32_768) return undefined;
  const seen = new Set<string>();
  const plan: Array<[string, number]> = [];
  for (const [index, element] of elements.entries()) {
    if (!element || typeof element.path !== 'string' || element.path.length > 8_192) return undefined;
    if (element.sliceName) continue;
    const key = normalizeChoiceTypePath(element.path);
    if (seen.has(key)) continue;
    seen.add(key);
    const inherited = element.base;
    if (typeof inherited !== 'object' || inherited === null) continue;
    const baseMin = (inherited as Record<string, unknown>).min;
    if (typeof baseMin === 'number' && (element.min ?? 0) > baseMin) plan.push([key, index]);
  }
  return plan;
}

export function bindDeclaredProfileMinimums(elements: ElementDefinition[], plan: PreparedDeclaredMinimums): void {
  const owned = Object.freeze(plan.map(([key, index]) => Object.freeze([key, index] as const)));
  minimums.set(elements, { plan: owned, index: new Map(owned.map(([key, index]) => [key, elements[index]])) });
}

export function copyDeclaredProfileMinimums(source: ElementDefinition[], target: ElementDefinition[]): void {
  const prepared = minimums.get(source);
  if (prepared && source !== target) bindDeclaredProfileMinimums(target, prepared.plan);
}

/** Only the owning loader can admit a deeply immutable definition; mutable callers always rebuild. */
export function declaredProfileMinimumIndex(elements: ElementDefinition[], owned: boolean): ElementIndex {
  if (owned) {
    const prepared = minimums.get(elements);
    if (prepared) return prepared.index;
    const plan = compileDeclaredProfileMinimums(elements);
    if (plan) {
      bindDeclaredProfileMinimums(elements, plan);
      return minimums.get(elements)!.index;
    }
  }
  const index = new Map<string, ElementDefinition>();
  for (const element of elements) {
    if (element.sliceName) continue;
    const key = normalizeChoiceTypePath(element.path);
    if (!index.has(key)) index.set(key, element);
  }
  return index;
}
