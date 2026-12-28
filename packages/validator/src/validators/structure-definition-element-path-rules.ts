import type { ValidationIssue } from '@records-fhir/validation-types';
import type { StructureDefinitionLoader } from '../core/structure-definition-loader.js';
import type { ElementDefinition, StructureDefinition } from '../core/structure-definition-types.js';
import { createValidationIssue } from '../issues/index.js';
import { validateSdSlicingRules } from './structure-definition-slicing-rules.js';

/** Lookup tables for the StructureDefinition business rules. */

/** Known valid FHIR choice-type suffixes. */
export const VALID_CHOICE_TYPE_SUFFIXES = new Set([
  'String', 'Boolean', 'Integer', 'Decimal', 'DateTime', 'Date', 'Time',
  'Instant', 'Uri', 'Url', 'Canonical', 'Base64Binary', 'Code', 'Oid', 'Id',
  'Markdown', 'UnsignedInt', 'PositiveInt', 'Uuid', 'Quantity', 'Range',
  'Ratio', 'Period', 'Coding', 'CodeableConcept', 'Reference',
  'Attachment', 'Address', 'Age', 'Annotation', 'ContactPoint',
  'Duration', 'HumanName', 'Money', 'SampledData', 'Signature',
  'Timing', 'CodeableReference',
]);

/** Valid element names for context expressions in R4. */
export const R4_ELEMENT_DEFINITION_ELEMENTS = new Set([
  'id', 'extension', 'path', 'representation', 'sliceName', 'sliceIsConstraining',
  'label', 'code', 'slicing', 'short', 'definition', 'comment', 'requirements',
  'alias', 'min', 'max', 'base', 'contentReference', 'type', 'defaultValue',
  'meaningWhenMissing', 'orderMeaning', 'fixed', 'pattern', 'example',
  'minValue', 'maxValue', 'maxLength', 'condition', 'constraint', 'mustSupport',
  'isModifier', 'isModifierReason', 'isSummary', 'binding', 'mapping',
]);

export const R4_ELEMENT_DEFINITION_NESTED_CONTEXT_ELEMENTS = new Set([
  'type.code',
  'type.profile',
]);

/** Choice-type base names used in differential path validation. */
export const CHOICE_TYPE_BASES = [
  'value', 'effective', 'onset', 'abatement', 'deceased', 'multipleBirth',
  'medication', 'reported', 'serviced', 'location', 'product', 'timing', 'item',
];

/** Canonical resource types that can carry the WG extension. */
export const CANONICAL_RESOURCE_TYPES = new Set([
  'StructureDefinition', 'ValueSet', 'CodeSystem',
  'OperationDefinition', 'SearchParameter',
  'CapabilityStatement', 'ConceptMap',
  'NamingSystem', 'ImplementationGuide',
  'Questionnaire', 'Measure',
  'Library', 'ActivityDefinition',
  'PlanDefinition', 'GraphDefinition',
  'CompartmentDefinition', 'StructureMap',
  'ExampleScenario', 'MessageDefinition',
  'TerminologyCapabilities', 'EventDefinition',
  'ChargeItemDefinition',
]);

export { validateSdSlicingRules };

/**
 * Normative ElementDefinition.path grammar (FHIR eld-19 and eld-20).
 * Evaluated across the full dot-separated path so empty segments ('..') and
 * choice-type '[x]' segments cannot bypass character, length, or casing rules.
 */
const ELD_19_PATH_PATTERN =
  /^[^\s.,:;'"/|?!@#$%&*()[\]{}]{1,64}(?:\.[^\s.,:;'"/|?!@#$%&*()[\]{}]{1,64}(?:\[x\])?(?::[^\s.]+)?)*$/;
const ELD_20_PATH_PATTERN =
  /^[A-Za-z][A-Za-z0-9]{0,63}(?:\.[a-z][A-Za-z0-9]{0,63}(?:\[x\])?)*$/;

export function validateStructureDefinitionElementNames(
  sd: StructureDefinition,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const elements = getDifferentialElements(sd);
  for (let index = 0; index < elements.length; index++) {
    const path = elements[index].path;
    if (typeof path !== 'string' || !path) continue;
    if (!ELD_19_PATH_PATTERN.test(path)) {
      issues.push(createElementNameIssue('sd-eld-19-element-name', index, 'error'));
    }
    if (!ELD_20_PATH_PATTERN.test(path)) {
      issues.push(createElementNameIssue('sd-eld-20-element-name', index, 'warning'));
    }
  }
  return issues;
}

export function validateStructureDefinitionDifferentialPaths(
  sd: StructureDefinition,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const baseType = sd.type;
  if (typeof baseType !== 'string' || !baseType) return issues;
  const knownChoicePaths = collectKnownChoicePaths(sd, baseType);

  for (const element of getDifferentialElements(sd)) {
    if (typeof element.path !== 'string' || !element.path) continue;
    if (element.path.includes('..')) {
      issues.push(createValidationIssue({
        code: 'sd-snapshot-error-bad-path',
        path: 'StructureDefinition',
        resourceType: 'StructureDefinition',
        customMessage:
          `Error generating Snapshot: Invalid path '${element.path}' in differential` +
          ` in ${sd.url || 'unknown'}: name portion missing ('..') ` +
          `(this usually arises from a problem in the differential)`,
        severityOverride: 'error',
      }));
    }
    if (!element.path.startsWith(`${baseType}.`)) continue;
    const subPath = element.path.slice(baseType.length + 1);
    if (subPath.includes('.')) continue;
    for (const base of CHOICE_TYPE_BASES) {
      if (!knownChoicePaths.has(`${baseType}.${base}[x]`)) continue;
      if (!subPath.startsWith(base) || subPath === base || subPath === `${base}[x]`) continue;
      const suffix = subPath.slice(base.length);
      if (suffix && !VALID_CHOICE_TYPE_SUFFIXES.has(suffix)) {
        issues.push(createValidationIssue({
          code: 'sd-snapshot-error-bad-choice',
          path: 'StructureDefinition',
          resourceType: 'StructureDefinition',
          customMessage:
            `Error generating Snapshot: The path must be '${baseType}.${base}[x]' ` +
            `not '${element.path}' when the type list is not constrained ` +
            `(this usually arises from a problem in the differential)`,
          severityOverride: 'error',
        }));
      }
    }
  }
  return issues;
}

function createElementNameIssue(
  code: 'sd-eld-19-element-name' | 'sd-eld-20-element-name',
  index: number,
  severity: 'error' | 'warning',
): ValidationIssue {
  const message = code === 'sd-eld-19-element-name'
    ? `Constraint failed: eld-19: 'Element names cannot include some special characters'`
    : `Constraint failed: eld-20: 'Element names should be simple alphanumerics with a max of 64 characters, or code generation tools may be broken'`;
  return createValidationIssue({
    code,
    path: `StructureDefinition.differential.element[${index}]`,
    resourceType: 'StructureDefinition',
    customMessage: message,
    severityOverride: severity,
  });
}

function collectKnownChoicePaths(sd: StructureDefinition, baseType: string): Set<string> {
  const paths = new Set<string>();
  for (const element of [...getElementArray(sd.snapshot), ...getElementArray(sd.differential)]) {
    if (typeof element.path === 'string' && element.path.includes('[x]')) paths.add(element.path);
  }
  if (baseType === 'Extension') paths.add('Extension.value[x]');
  if (baseType === 'Observation') paths.add('Observation.value[x]');
  return paths;
}

function getDifferentialElements(sd: StructureDefinition): ElementDefinition[] {
  return getElementArray(sd.differential);
}

function getElementArray(section: unknown): ElementDefinition[] {
  if (!isRecord(section) || !Array.isArray(section.element)) return [];
  return section.element.filter(isRecord) as ElementDefinition[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Checks that differential elements follow their base StructureDefinition's
 * snapshot order (matching HL7 ProfileUtilities.generateSnapshot).
 */
export async function validateSdDifferentialElementOrder(
  sd: StructureDefinition,
  fhirVersion: 'R4' | 'R5' | 'R6',
  sdLoader: StructureDefinitionLoader,
): Promise<ValidationIssue[]> {
  const slicingIssues = await validateSdSlicingRules(sd, fhirVersion, sdLoader);
  if (sd.derivation !== 'constraint' || typeof sd.baseDefinition !== 'string' || !sd.baseDefinition) return slicingIssues;
  if (Array.isArray(sd.snapshot?.element) && sd.snapshot.element.length > 0) return slicingIssues;
  const diffElements = getDifferentialElements(sd);
  if (diffElements.length < 2) return slicingIssues;

  const baseSd = await (
    typeof sdLoader.loadReferencedProfile === 'function'
      ? sdLoader.loadReferencedProfile(sd.baseDefinition, sd, fhirVersion)
      : sdLoader.loadProfile(sd.baseDefinition, fhirVersion)
  ).catch(() => null);
  const baseElements = baseSd?.snapshot?.element;
  if (!Array.isArray(baseElements) || baseElements.length === 0) return slicingIssues;

  const baseOrder = new Map<string, number>();
  const choicePrefixes: Array<{ prefix: string; index: number }> = [];
  for (let i = 0; i < baseElements.length; i++) {
    const basePath = baseElements[i]?.path;
    if (typeof basePath !== 'string' || baseOrder.has(basePath)) continue;
    baseOrder.set(basePath, i);
    if (basePath.endsWith('[x]')) {
      choicePrefixes.push({ prefix: basePath.slice(0, -3), index: i });
    }
  }

  const resolvedIndices = diffElements.map(el => resolveBaseOrderIndex(el.path, baseOrder, choicePrefixes));
  const matched = new Set<number>();
  for (const [segStart, segEnd] of partitionDifferentialSliceRuns(diffElements)) {
    let cursor = segStart;
    for (let baseIdx = 0; baseIdx < baseElements.length && cursor < segEnd; baseIdx++) {
      let found = -1;
      for (let j = cursor; j < segEnd; j++) {
        if (resolvedIndices[j] === baseIdx) {
          found = j;
          break;
        }
      }
      if (found < 0) continue;
      let end = found;
      while (end < segEnd && resolvedIndices[end] === baseIdx) {
        matched.add(end);
        end += 1;
      }
      cursor = end;
    }
  }

  const unmatched: Array<{ index: number; element: ElementDefinition }> = [];
  for (let i = 0; i < diffElements.length; i++) {
    if (resolvedIndices[i] !== undefined && !matched.has(i)) {
      unmatched.push({ index: i, element: diffElements[i] });
    }
  }
  if (unmatched.length === 0) return slicingIssues;

  const issues: ValidationIssue[] = [...slicingIssues, ...unmatched.map(({ index, element }) => createValidationIssue({
    code: 'sd-differential-unmatched-element',
    path: `StructureDefinition.differential.element[${index}]`,
    resourceType: 'StructureDefinition',
    customMessage:
      `No match found for ${element.path} in the generated snapshot: ` +
      `check that the path and definitions are legal in the differential (including order)`,
    severityOverride: 'error',
  }))];
  const idList = unmatched.map(({ element }) => element.id || element.path).join(', ');
  issues.push(createValidationIssue({
    code: 'sd-differential-unmatched-element',
    path: 'StructureDefinition',
    resourceType: 'StructureDefinition',
    customMessage:
      `The profile ${sd.url || 'unknown'} has ${unmatched.length} element${unmatched.length === 1 ? '' : 's'} ` +
      `in the differential (id: ${idList}) that don't have a matching element in the snapshot: ` +
      `check that the path and definitions are legal in the differential (including order)`,
    severityOverride: 'error',
  }));
  return issues;
}

function resolveBaseOrderIndex(
  rawPath: unknown,
  baseOrder: ReadonlyMap<string, number>,
  choicePrefixes: ReadonlyArray<{ prefix: string; index: number }>,
): number | undefined {
  if (typeof rawPath !== 'string' || !rawPath) return undefined;
  let current = rawPath;
  while (current.length > 0) {
    const direct = baseOrder.get(current);
    if (direct !== undefined) return direct;
    for (const { prefix, index } of choicePrefixes) {
      if (current.length > prefix.length && current.startsWith(prefix)) {
        const nextChar = current[prefix.length];
        if (nextChar >= 'A' && nextChar <= 'Z' && !current.slice(prefix.length).includes('.')) {
          return index;
        }
      }
    }
    const dot = current.lastIndexOf('.');
    if (dot < 0) return undefined;
    current = current.slice(0, dot);
  }
  return undefined;
}

/**
 * Splits a differential into monotonic base-order runs whenever a slice root
 * (e.g. `AuditEvent.agent:user` or `AuditEvent.agent.extension:ext/npi`) begins
 * after its own sliced element or descendants of that sliced element.
 */
function partitionDifferentialSliceRuns(diffElements: ElementDefinition[]): Array<[number, number]> {
  const runs: Array<[number, number]> = [];
  let start = 0;
  for (let i = 1; i < diffElements.length; i++) {
    const el = diffElements[i];
    const prevPath = diffElements[i - 1]?.path;
    if (
      typeof el.path === 'string' && el.path &&
      typeof prevPath === 'string' && prevPath &&
      isSliceRootElement(el) &&
      (prevPath === el.path || prevPath.startsWith(`${el.path}.`))
    ) {
      runs.push([start, i]);
      start = i;
    }
  }
  runs.push([start, diffElements.length]);
  return runs;
}

function isSliceRootElement(element: ElementDefinition): boolean {
  if (typeof element.sliceName === 'string' && element.sliceName.length > 0) return true;
  if (typeof element.id !== 'string' || !element.id) return false;
  const lastSegment = element.id.slice(element.id.lastIndexOf('.') + 1);
  return lastSegment.includes(':');
}
