import { splitConcreteChoiceProperty } from '../core/fhir-primitive-sidecar.js';
import { getFhirPathModel } from '../core/fhirpath-context.js';
import { isFhirResource } from '../core/profile-loader-utils.js';
import type { FhirResource } from './constraint-violation-issue.js';
import { getEvaluationContext } from './fhirpath-memberof-precheck.js';
import { choiceElementsAt, type ChoiceElementLookup } from './sd-fhirpath-choice-utils.js';

export function hasUnresolvableChoiceTypes(
  ctx: unknown,
  expression: string,
  isChoiceElement: ChoiceElementLookup = () => undefined,
): boolean {
  if (!isObjectRecord(ctx)) return false;
  const keys = Object.keys(ctx);
  const choiceBases = new Set(
    keys
      .map(choiceBaseNameForContextKey)
      .filter((base): base is string => base !== undefined),
  );
  for (const base of choiceBases) {
    if (!new RegExp(`\\b${base}\\b`).test(expression)) continue;
    if (ctx[base] !== undefined) continue;
    // The model knows ExampleScenario's `instanceReference` as an element of
    // its own, and no `instance[x]` choice, so it names no choice type.
    if (isChoiceElement(base) !== true && keys.every(key => choiceBaseNameForContextKey(key) !== base
      || isChoiceElement(key.startsWith('_') ? key.slice(1) : key) === false)) continue;
    return true;
  }
  return false;
}

/**
 * A choice element can be present through its underscore sidecar alone
 * (`_valueBoolean` carrying a data-absent-reason extension), so sidecar keys
 * must feed choice-base detection just like concrete keys — otherwise
 * `value.exists()` is evaluated against a context fhirpath.js cannot type.
 */
function choiceBaseNameForContextKey(key: string): string | undefined {
  const concreteKey = key.startsWith('_') ? key.slice(1) : key;
  return splitConcreteChoiceProperty(concreteKey)?.baseName;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Resolve the evaluation context and (possibly rewritten) expression for a constraint.
 *
 * Two cases require special handling:
 *
 * 1. **Choice-type elements** (`effective[x]`, or its concrete form
 *    `effectiveDateTime`): fhirpath.js loses type metadata when values are
 *    extracted as raw JS primitives, so `$this as dateTime` is empty. Fix:
 *    navigate the choice element from its parent or resource
 *    (`effective.all(...)`) so FHIRPath resolves the typed value through the
 *    model.
 *
 * 2. **Backbone elements** (component, contact, etc.): extracting a backbone
 *    element as a raw JS object strips `resourceType`, so fhirpath.js can't
 *    resolve choice-type children (e.g. `value.exists()` fails because
 *    `valueQuantity` isn't found via the FHIR model). Fix: evaluate from
 *    the resource root and navigate with `pathSegments.all(expr)`.
 */
export function resolveConstraintContext(
  resource: FhirResource,
  elementPath: string,
  rawExpression: string,
  fhirVersion: 'R4' | 'R5' | 'R6' = 'R4',
  readContext: (path: string) => unknown = path => getEvaluationContext(resource, path),
): { context: unknown; expression: string } {
  const lastSegment = elementPath.split('.').pop() ?? '';
  if (lastSegment.endsWith('[x]')) {
    const choiceElementName = lastSegment.slice(0, -3);
    const parentPath = elementPath.split('.').slice(0, -1).join('.');
    const ctx = parentPath
      ? readContext(parentPath)
      : resource;
    return { context: ctx, expression: `${choiceElementName}.all(${rawExpression})` };
  }

  const concreteChoice = concreteChoiceNavigation(resource, elementPath, fhirVersion, readContext);
  if (concreteChoice) {
    return {
      context: concreteChoice.resource,
      expression: `${concreteChoice.navigation}.all(${rawExpression})`,
    };
  }

  const ctx = readContext(elementPath);
  let choices: ChoiceElementLookup | undefined;
  const isChoiceElement: ChoiceElementLookup = base => (choices ??= choiceElementsAt(elementPath, fhirVersion))(base);

  // Backbone elements (no `resourceType`) lose FHIR model context,
  // so fhirpath.js can't resolve choice-type children like `value`
  // → `valueQuantity`. Only fall back to resource-root evaluation
  // when the context actually contains resolved choice-type properties
  // (e.g. `valueQuantity`, `effectiveDateTime`) that match names
  // used in the expression.
  if (Array.isArray(ctx) && ctx.some(item =>
    isRecord(item) &&
    typeof item.resourceType !== 'string' &&
    hasUnresolvableChoiceTypes(item, rawExpression, isChoiceElement)
  )) {
    const segments = elementPath.split('.');
    if (segments.length > 1 && segments[0] === resource.resourceType) {
      const fhirPathNav = segments.slice(1).join('.');
      return { context: resource, expression: `${fhirPathNav}.all(${rawExpression})` };
    }
  }

  if (
    isRecord(ctx) &&
    typeof ctx.resourceType !== 'string' &&
    ctx !== resource
  ) {
    if (hasUnresolvableChoiceTypes(ctx, rawExpression, isChoiceElement)) {
      const segments = elementPath.split('.');
      if (segments.length > 1 && segments[0] === resource.resourceType) {
        const fhirPathNav = segments.slice(1).join('.');
        return { context: resource, expression: `${fhirPathNav}.all(${rawExpression})` };
      }
    }
  }

  return { context: ctx, expression: rawExpression };
}

/**
 * The FHIRPath navigation, from the resource that contains it, of a concrete
 * choice element path such as `Observation.component[0].valueQuantity`
 * (`component[0].value`). The model decides, so `birthDate` is not mistaken
 * for a `birth[x]` choice.
 */
function concreteChoiceNavigation(
  rootResource: FhirResource,
  elementPath: string,
  fhirVersion: 'R4' | 'R5' | 'R6',
  readContext: (path: string) => unknown,
): { resource: FhirResource; navigation: string } | null {
  const segments = elementPath.split('.');
  if (segments.length < 2) return null;
  const choice = splitConcreteChoiceProperty(stripIndex(segments[segments.length - 1]));
  if (!choice) return null;

  let resource = rootResource;
  let start = 1;
  for (let end = segments.length - 1; end > 1; end--) {
    const ancestor = readContext(segments.slice(0, end).join('.'));
    if (isFhirResource(ancestor)) {
      resource = ancestor;
      start = end;
      break;
    }
  }

  const parentSegments = segments.slice(start, -1);
  const model = getFhirPathModel(fhirVersion);
  const parentPath = [resource.resourceType, ...parentSegments.map(stripIndex)].join('.');
  const parentTypes = [
    parentPath,
    model.pathsDefinedElsewhere[parentPath],
    model.path2Type[parentPath],
  ].filter((path): path is string => typeof path === 'string');
  const isChoice = parentTypes.some(path =>
    model.choiceTypePaths[`${path}.${choice.baseName}`]?.includes(choice.typeSuffix));
  if (!isChoice) return null;

  return { resource, navigation: [...parentSegments, choice.baseName].join('.') };
}

function stripIndex(segment: string): string {
  return segment.replace(/\[\d+\]$/, '');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
