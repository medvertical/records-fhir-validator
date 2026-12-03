/**
 * Choice-Type Property Validator (narrow G3 scope)
 * -----------------------------------------------
 *
 * FHIR polymorphic `X[x]` elements (e.g. `value[x]` on Observation.value,
 * Group.characteristic.value, RiskAssessment.prediction.probability) may
 * only appear in the resource as `XType` where Type is one of the
 * allowed type codes from the StructureDefinition, capitalized.
 *
 * Two invalid runtime shapes:
 *
 *   1. Unsuffixed — `{ value: true }` where the SD declares `value[x]`.
 *      FHIR has no such property; the correct form is `valueBoolean`.
 *      (fhir-test-cases: group-choice-bad1)
 *
 *   2. Wrong suffix — `{ valueInteger: 1 }` where `value[x]`'s allowed
 *      types are CodeableConcept/boolean/Quantity/Range/Reference.
 *      Integer is not in the list.
 *      (fhir-test-cases: group-choice-bad2)
 *
 * This is the narrow portion of the wider "unrecognized property" check
 * (strategic-roadmap G3). We target the choice-type case because it has
 * clear semantics and the SD snapshot already carries the allowed list.
 *
 * Scope decisions:
 *   - Only emits for choice-type slots declared directly on the resource
 *     snapshot (not deep inside complex types the walker already covers).
 *   - Emits both a "property invalid" error (category `structure`) and a
 *     "value[x]: minimum required = 1, but only found 0" companion when
 *     the slot is required and no valid variant is present, matching the
 *     two-error shape Java uses for these cases.
 */

import type { ValidationIssue } from '@records-fhir/validation-types';
import type { StructureDefinition, ElementDefinition } from '../core/structure-definition-types.js';
import { createValidationIssue } from '../issues/index.js';
import { resourceTypeOf } from '../core/fhir-resource.js';

const UNIVERSAL_PRIMITIVE_KEYS = new Set([
  'id', 'extension', 'modifierExtension',
]);

/**
 * A choice-type slot resolved from the SD snapshot.
 */
interface ChoiceSlot {
  /** Full element path (e.g. `Group.characteristic.value[x]`). */
  fullPath: string;
  /** Base property name without the `[x]` suffix (e.g. `value`). */
  baseName: string;
  /** Parent element path (e.g. `Group.characteristic`). */
  parentPath: string;
  /** Allowed type codes with first letter capitalized
   *  (e.g. `['CodeableConcept', 'Boolean', 'Quantity', 'Range', 'Reference']`). */
  allowedSuffixes: string[];
  /** Raw type codes from the SD (preserves lowercase primitives). */
  allowedTypes: string[];
  /** Non-choice sibling property names declared directly under `parentPath` (e.g. `participantEffectiveDescription`). */
  siblingNames: ReadonlySet<string>;
  min: number;
}

const choiceSlotCache = new WeakMap<StructureDefinition, ChoiceSlot[]>();

/**
 * Build the list of choice-type slots from a SD snapshot.
 */
export function extractChoiceSlots(sd: StructureDefinition | undefined): ChoiceSlot[] {
  if (!sd) return [];
  const cached = choiceSlotCache.get(sd);
  if (cached) return cached;
  const elements: ElementDefinition[] =
    sd.snapshot?.element || sd.differential?.element || [];
  const siblingsByParent = new Map<string, Set<string>>();
  for (const el of elements) {
    const path = el.path ?? '';
    if (!path || path.endsWith('[x]')) continue;
    const dot = path.lastIndexOf('.');
    if (dot <= 0) continue;
    const parentPath = path.slice(0, dot);
    const propName = path.slice(dot + 1);
    let set = siblingsByParent.get(parentPath);
    if (!set) {
      set = new Set<string>();
      siblingsByParent.set(parentPath, set);
    }
    set.add(propName);
  }

  const slots: ChoiceSlot[] = [];
  for (const el of elements) {
    const path = el.path ?? '';
    if (!path.endsWith('[x]')) continue;
    if (!el.type || el.type.length === 0) continue;
    const baseName = path.split('.').pop()!.slice(0, -3);
    const parentPath = path.slice(0, path.length - baseName.length - '[x]'.length - 1);
    const allowedTypes = el.type.map(t => t.code ?? '').filter(Boolean);
    if (allowedTypes.length === 0) continue;
    const allowedSuffixes = allowedTypes.map(capitalize);
    slots.push({
      fullPath: path,
      baseName,
      parentPath,
      allowedSuffixes,
      allowedTypes,
      siblingNames: siblingsByParent.get(parentPath) ?? new Set<string>(),
      min: el.min ?? 0,
    });
  }
  choiceSlotCache.set(sd, slots);
  return slots;
}

export interface ValidateChoiceTypeOptions {
  /** Override the root path prefix when validating a nested complex datatype instance. */
  basePath?: string;
  /** Override the reported resourceType when validating a nested complex datatype instance. */
  resourceType?: string;
  /** Only check for multiple populated choice variants (skip unknown-element checks handled elsewhere). */
  multipleOnly?: boolean;
}

/**
 * Validate choice-type slots against a resource or complex datatype instance.
 */
export function validateChoiceTypeProperties(
  resource: unknown,
  sd: StructureDefinition | undefined,
  options?: ValidateChoiceTypeOptions,
): ValidationIssue[] {
  if (!isRecord(resource)) return [];
  const issues: ValidationIssue[] = [];
  const resourceType = options?.resourceType ?? resourceTypeOf(resource);
  const rootPath = options?.basePath ?? resourceTypeOf(resource, '');
  const slots = extractChoiceSlots(sd);
  if (slots.length === 0) return issues;

  for (const slot of slots) {
    const parents = navigateToInstances(resource, slot.parentPath, rootPath);
    for (const { instance, path: instancePath } of parents) {
      const keys = Object.keys(instance);
      const baseMatch = keys.includes(slot.baseName);
      const populatedChoiceVariants = collectPopulatedChoiceVariants(instance, slot.baseName, slot.siblingNames);
      if (populatedChoiceVariants.length > 1) {
        const choicePath = `${instancePath}.${slot.baseName}[x]`;
        issues.push(createValidationIssue({
          code: 'structural-choice-type-multiple',
          path: choicePath,
          resourceType,
          customMessage:
            `Choice element '${choicePath}' has multiple values: ${populatedChoiceVariants.join(', ')}. ` +
            'FHIR permits at most one concrete choice variant.',
          severityOverride: 'error',
          details: {
            baseName: slot.baseName,
            variants: populatedChoiceVariants,
          },
        }));
      }
      if (options?.multipleOnly) continue;

      // Unsuffixed `base: value` usage where the SD has `base[x]`. This is
      // strictly malformed FHIR — no profile can make `value` (unsuffixed)
      // a valid property name.
      if (baseMatch && !isUniversalPrimitive(slot.baseName)) {
        issues.push(createValidationIssue({
          code: 'structural-unknown-element',
          path: `${instancePath}.${slot.baseName}`,
          resourceType,
          customMessage:
            `Undefined element '${slot.baseName}' at ${instancePath}. The StructureDefinition declares '${slot.baseName}[x]'; ` +
            `use one of: ${slot.allowedSuffixes.map(s => slot.baseName + s).join(', ')}.`,
          severityOverride: 'error',
          details: { baseName: slot.baseName, allowed: slot.allowedSuffixes },
        }));
      }

      // Wrong choice-type suffix (e.g. `valueInteger` where `value[x]` allows
      // CodeableConcept|boolean|Quantity|Range|Reference). On a base resource
      // SD, emit the unrecognized-property error (profile restrictions on a
      // derived SD stay with `structural-type-mismatch`). When the slot is
      // required (`min >= 1`) and no valid variant is present, emit `min=1`.
      const isBaseDefinition = sd?.derivation !== 'constraint';
      const allowedKeys = new Set(slot.allowedSuffixes.map(s => `${slot.baseName}${s}`));
      const invalidVariants = populatedChoiceVariants.filter(v => !allowedKeys.has(v));
      const validVariants = populatedChoiceVariants.filter(v => allowedKeys.has(v));
      if (isBaseDefinition) {
        for (const variant of invalidVariants) {
          issues.push(createValidationIssue({
            code: 'structural-unknown-element',
            path: `${instancePath}.${variant}`,
            resourceType,
            customMessage:
              `Unrecognized property '${variant}' at ${instancePath}. The StructureDefinition declares '${slot.baseName}[x]'; ` +
              `allowed: ${slot.allowedSuffixes.map(s => slot.baseName + s).join(', ')}.`,
            severityOverride: 'error',
            details: { baseName: slot.baseName, variant, allowed: slot.allowedSuffixes },
          }));
        }
        if (invalidVariants.length > 0 && slot.min > 0 && validVariants.length === 0) {
          issues.push(createValidationIssue({
            code: 'structural-cardinality-min',
            path: `${instancePath}.${slot.baseName}[x]`,
            resourceType,
            customMessage: `${slot.fullPath}: minimum required = ${slot.min}, but only found 0`,
            severityOverride: 'error',
            details: { baseName: slot.baseName, min: slot.min, found: 0 },
          }));
        }
      }
    }
  }

  return issues;
}

/**
 * Drop earlier `structural-type-mismatch` and `structural-unknown-element`
 * warnings on paths already diagnosed by `validateChoiceTypeProperties` as
 * invalid choice-type suffixes, avoiding duplicate diagnostics.
 */
export function mergeChoiceTypeIssues(
  existingIssues: ValidationIssue[],
  choiceIssues: ValidationIssue[],
): ValidationIssue[] {
  if (choiceIssues.length === 0) return existingIssues;
  const invalidChoicePaths = new Set<string>();
  const invalidChoiceSlotPaths = new Set<string>();
  for (const issue of choiceIssues) {
    if (
      issue.code === 'structural-unknown-element' &&
      typeof issue.details === 'object' &&
      issue.details !== null &&
      'variant' in issue.details &&
      issue.path
    ) {
      invalidChoicePaths.add(issue.path);
      const dot = issue.path.lastIndexOf('.');
      const baseName = typeof issue.details.baseName === 'string' ? issue.details.baseName : '';
      if (dot > 0 && baseName) {
        invalidChoiceSlotPaths.add(`${issue.path.slice(0, dot)}.${baseName}[x]`);
      }
    }
  }
  if (invalidChoicePaths.size === 0) return [...existingIssues, ...choiceIssues];
  const filtered = existingIssues.filter(issue => {
    const path = issue.path ?? '';
    if (issue.code === 'structural-unknown-element' && issue.severity === 'warning' && invalidChoicePaths.has(path)) {
      return false;
    }
    if ((issue.code === 'structural-type-mismatch' || issue.code === 'structural-primitive-type-mismatch')
      && (invalidChoicePaths.has(path) || invalidChoiceSlotPaths.has(path))) {
      return false;
    }
    return true;
  });
  return [...filtered, ...choiceIssues];
}

function collectPopulatedChoiceVariants(
  instance: Record<string, unknown>,
  baseName: string,
  siblingNames: ReadonlySet<string> = new Set(),
): string[] {
  const variants = new Set<string>();
  for (const key of Object.keys(instance)) {
    const valueKey = key.startsWith('_') ? key.slice(1) : key;
    if (siblingNames.has(valueKey)) continue;
    if (
      !valueKey.startsWith(baseName) ||
      valueKey.length <= baseName.length ||
      valueKey[baseName.length] !== valueKey[baseName.length].toUpperCase()
    ) continue;

    const value = instance[key];
    if (value === undefined || value === null) continue;
    variants.add(valueKey);
  }
  return [...variants].sort();
}

/**
 * Walk a dotted path starting at the resource root and return each
 * object/array encountered at the leaf.
 *
 * `Group.characteristic` → [{ instance: characteristic[0], path: 'Group.characteristic[0]' }, ...]
 * `RiskAssessment.prediction` → same shape for each prediction entry.
 */
function navigateToInstances(
  resource: unknown,
  fullPath: string,
  rootPath = resourceTypeOf(resource, ''),
): Array<{ instance: Record<string, unknown>; path: string }> {
  const parts = fullPath.split('.').slice(1); // drop the resource/type prefix
  let current: Array<{ value: unknown; path: string }> = [
    { value: resource, path: rootPath },
  ];
  for (const part of parts) {
    const next: Array<{ value: unknown; path: string }> = [];
    for (const node of current) {
      if (!isRecord(node.value)) continue;
      const v = node.value[part];
      if (v === undefined || v === null) continue;
      if (Array.isArray(v)) {
        v.forEach((item, i) => next.push({ value: item, path: `${node.path}.${part}[${i}]` }));
      } else {
        next.push({ value: v, path: `${node.path}.${part}` });
      }
    }
    current = next;
    if (current.length === 0) return [];
  }
  return current.flatMap(candidate => isRecord(candidate.value)
    ? [{ instance: candidate.value, path: candidate.path }]
    : []);
}

function capitalize(s: string): string {
  if (!s) return s;
  return s[0].toUpperCase() + s.slice(1);
}

function isUniversalPrimitive(name: string): boolean {
  return UNIVERSAL_PRIMITIVE_KEYS.has(name);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
