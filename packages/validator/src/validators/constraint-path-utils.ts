import { getValidationTargets } from '../business-rules/element-validation-targets.js';
import { isFhirResource } from '../core/fhir-resource.js';

const resourceAncestors = new WeakMap<(path: string) => unknown, Map<string, string | null>>();

/**
 * The nearest proper ancestor of `path` ("A.b[0].c" → "A.b[0]", then "A") whose
 * value is a resource, or undefined. Answers are kept while `readContext` lives,
 * so siblings share their parents' answers instead of walking up again.
 */
export function resourceAncestorPath(readContext: (path: string) => unknown, path: string): string | undefined {
  let nearest = resourceAncestors.get(readContext);
  if (!nearest) resourceAncestors.set(readContext, nearest = new Map());
  const unresolved: string[] = [];
  let found: string | null = null;
  for (let dot = path.lastIndexOf('.'); dot > 0; dot = path.lastIndexOf('.', dot - 1)) {
    const parent = path.slice(0, dot);
    const known = nearest.get(parent);
    if (known !== undefined) { found = known; break; }
    unresolved.push(parent);
    if (isFhirResource(readContext(parent))) { found = parent; break; }
  }
  for (const parent of unresolved) nearest.set(parent, found);
  return found ?? undefined;
}

export function getEvaluationContext(
  resource: unknown,
  elementPath: string,
  getTargets: typeof getValidationTargets = getValidationTargets,
): unknown {
  const values = getTargets(resource, elementPath)
    .map(target => target.value)
    .filter(isPresent);

  if (values.length === 0) return undefined;
  return values.length === 1 ? values[0] : values;
}

export function elementExistsInResource(
  resource: unknown,
  elementPath: string,
  getTargets: typeof getValidationTargets = getValidationTargets,
): boolean {
  if (!elementPath) return false;
  return getTargets(resource, elementPath)
    .some(target => isPresent(target.value));
}

export function hasEmptyBackboneElement(
  resource: unknown,
  elementPath: string,
  getTargets: typeof getValidationTargets = getValidationTargets,
): boolean {
  if (!elementPath) return false;
  return getTargets(resource, elementPath)
    .some(target => isEmptyBackboneValue(target.value));
}

function isEmptyBackboneValue(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 0 || keys.every(key => isEmptyChildValue(value[key]));
}

function isEmptyChildValue(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (Array.isArray(value)) return value.length === 0;
  return isRecord(value) && Object.keys(value).length === 0;
}

function isPresent<T>(value: T | null | undefined): value is T {
  return value !== undefined && value !== null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
