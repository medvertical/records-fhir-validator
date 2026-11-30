import { isFhirResource } from '../core/fhir-resource.js';
import { getEvaluationContext, resourceAncestorPath } from './constraint-path-utils.js';
import { getValidationTargets } from '../business-rules/element-validation-targets.js';

/**
 * A boundary field belongs to its containing resource; descendants belong to
 * the embedded resource. Inlined type-profile root rules opt into the embedded
 * resource only after matching the referenced profile's root constraint.
 * Undefined when the path does not start at the root.
 */
export function focusResourceOf(
  root: unknown,
  path: string,
  includeSelf = false,
  readContext: (path: string) => unknown = ancestor => getEvaluationContext(root, ancestor),
): unknown {
  if (!isFhirResource(root) || (path !== root.resourceType && !path.startsWith(`${root.resourceType}.`))) return undefined;
  if (includeSelf && path.includes('.')) {
    const self = readContext(path);
    if (isFhirResource(self)) return self;
  }
  const ancestor = resourceAncestorPath(readContext, path);
  return ancestor?.includes('.') ? readContext(ancestor) : root;
}

/** The indexed occurrence proves which embedded resource owns this exact datatype. */
export function focusResourceForDatatype(value: unknown, root: unknown, elementPath?: string) {
  if (!isFhirResource(root)) return undefined;
  if (!elementPath) return root;
  const resources = new Set(getValidationTargets(root, elementPath)
    .filter(target => target.value === value)
    .map(target => focusResourceOf(root, target.fullPath))
    .filter(isFhirResource));
  return resources.size === 1 ? [...resources][0] : undefined;
}

/** A datatype keeps its explicit owner; a resource can contain another resource. */
export function constraintFocusResource(
  resource: unknown,
  rootResource: unknown,
  path: string,
  explicitFocus: unknown,
  includeSelf = false,
  readContext?: (path: string) => unknown,
): unknown {
  if (explicitFocus !== undefined && explicitFocus !== resource) return explicitFocus;
  return resource === rootResource || explicitFocus === resource
    ? focusResourceOf(resource, path, includeSelf, readContext) ?? explicitFocus
    : explicitFocus;
}
