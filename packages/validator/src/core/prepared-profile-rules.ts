import type { ElementDefinition, StructureDefinition } from './structure-definition-types.js';
import { bindDeclaredProfileMinimums, compileDeclaredProfileMinimums, copyDeclaredProfileMinimums,
  type PreparedDeclaredMinimums } from './prepared-profile-attribution.js';

export interface PreparedProfileRules {
  snapshot?: number[];
  differential?: number[];
  declaredMinimums?: PreparedDeclaredMinimums;
}

const rules = new WeakMap<ElementDefinition[], readonly ElementDefinition[]>();

/** Only local element selection is prepared; dependency and instance evaluation stay live. */
export function compileProfileRules(profile: StructureDefinition): PreparedProfileRules {
  const result: PreparedProfileRules = {};
  for (const section of ['snapshot', 'differential'] as const) {
    const elements = profile[section]?.element;
    if (!Array.isArray(elements) || elements.length > 32_768) continue;
    result[section] = elements.flatMap((element, index) => hasConstraints(element) ? [index] : []);
  }
  if (Array.isArray(profile.snapshot?.element)) result.declaredMinimums = compileDeclaredProfileMinimums(profile.snapshot.element);
  return result;
}

export function bindPreparedProfileRules(profile: StructureDefinition, prepared: PreparedProfileRules): void {
  const snapshot = profile.snapshot?.element;
  if (snapshot && Object.isFrozen(snapshot) && snapshot.every(Object.isFrozen) && prepared.declaredMinimums) {
    bindDeclaredProfileMinimums(snapshot, prepared.declaredMinimums);
  }
  for (const section of ['snapshot', 'differential'] as const) {
    const elements = profile[section]?.element;
    const indices = prepared[section];
    if (!Array.isArray(elements) || !indices || !Object.isFrozen(elements)
      || !elements.every(Object.isFrozen)) continue;
    rules.set(elements, Object.freeze(indices.map(index => elements[index])));
  }
}

export function copyPreparedProfileRules(original: StructureDefinition, copy: StructureDefinition): void {
  for (const section of ['snapshot', 'differential'] as const) {
    const source = original[section]?.element;
    const target = copy[section]?.element;
    if (!source || !target || !Object.isFrozen(target)) continue;
    if (section === 'snapshot') copyDeclaredProfileMinimums(source, target);
    const selected = rules.get(source);
    if (!selected) continue;
    if (source === target) continue;
    const indices = new Set(selected);
    rules.set(target, Object.freeze(source.flatMap((element, index) => indices.has(element) ? [target[index]] : [])));
  }
}

export function constrainedProfileElements(elements: ElementDefinition[]): readonly ElementDefinition[] {
  return rules.get(elements) ?? elements;
}

function hasConstraints(element: ElementDefinition): boolean {
  return element !== null && typeof element === 'object' && typeof element.path === 'string'
    && element.path.length > 0 && Array.isArray(element.constraint) && element.constraint.length > 0;
}
