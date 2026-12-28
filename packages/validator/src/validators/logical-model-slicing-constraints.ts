import type { ValidationIssue } from '@records-fhir/validation-types';
import fhirpath from 'fhirpath';
import { getInvariantFhirPathModel } from '../core/fhirpath-context.js';
import type {
  Constraint,
  ElementDefinition,
  FhirVersionFamily,
  SlicingDiscriminator,
} from '../core/structure-definition-types.js';
import { createValidationIssue } from '../issues/index.js';
import {
  extractFixedConstraint,
  extractPatternValue,
} from './deep-profile-constraint-utils.js';
import { checkFhirpathSandbox } from './fhirpath-sandbox.js';
import {
  extractSimpleTypeName,
  isPlainObject,
  normalizeLogicalTypeCode,
  type LogicalElementNode,
  type LogicalSliceNode,
} from './logical-model-types.js';
import {
  getValueAtPath,
  inferType,
  matchesPattern,
  valueMatchesFixedConstraint,
} from './slice-utils.js';
import { matchesComplexType, matchesPrimitiveType } from './type-matching-helpers.js';

export type ValidateSliceItemFn = (
  item: unknown,
  slice: LogicalSliceNode,
  itemPath: string,
) => Promise<ValidationIssue[]>;

export async function validateLogicalElementSlicing(
  items: readonly unknown[],
  node: LogicalElementNode,
  elementPath: string,
  rootType: string,
  profileUrl: string,
  validateSliceItem: ValidateSliceItemFn,
): Promise<ValidationIssue[]> {
  const slicing = node.element.slicing;
  if (!slicing || node.slices.length === 0) return [];

  const discriminators = slicing.discriminator ?? [];
  const rules = slicing.rules ?? 'open';
  const issues: ValidationIssue[] = [];
  const countsBySlice = new Map<string, number>(node.slices.map(s => [s.sliceName, 0]));
  let sawUnmatched = false;

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const itemPath = `${elementPath}[${i}]`;
    const matched = node.slices.find(slice =>
      matchesLogicalSlice(item, slice, discriminators),
    );

    if (!matched) {
      sawUnmatched = true;
      if (rules === 'closed') {
        issues.push(createValidationIssue({
          code: 'logical-model-slice-closed',
          path: itemPath,
          resourceType: rootType,
          profile: profileUrl,
          aspectOverride: 'profile',
          severityOverride: 'error',
          customMessage: `Element at ${itemPath} does not match any slice of closed slicing '${node.path}'`,
          details: { sliceParent: node.path, slicingRules: rules },
        }));
      }
      continue;
    }

    if (rules === 'openAtEnd' && sawUnmatched) {
      issues.push(createValidationIssue({
        code: 'logical-model-slice-order',
        path: itemPath,
        resourceType: rootType,
        profile: profileUrl,
        aspectOverride: 'profile',
        severityOverride: 'error',
        customMessage: `Slice '${matched.sliceName}' at ${itemPath} must appear before additional unmatched items (openAtEnd)`,
        details: { sliceName: matched.sliceName, sliceParent: node.path },
      }));
    }

    countsBySlice.set(matched.sliceName, (countsBySlice.get(matched.sliceName) ?? 0) + 1);
    issues.push(...await validateSliceItem(item, matched, itemPath));
  }

  for (const slice of node.slices) {
    const count = countsBySlice.get(slice.sliceName) ?? 0;
    const min = slice.element.min ?? 0;
    const max = slice.element.max;

    if (count < min) {
      issues.push(createValidationIssue({
        code: 'logical-model-slice-min',
        path: elementPath,
        resourceType: rootType,
        profile: profileUrl,
        aspectOverride: 'profile',
        severityOverride: 'error',
        customMessage: `Slice '${node.path}:${slice.sliceName}' requires at least ${min} item(s), found ${count}`,
        details: { sliceName: slice.sliceName, min, actual: count },
      }));
    }
    if (max !== undefined && max !== '*') {
      const maxNum = Number.parseInt(max, 10);
      if (Number.isFinite(maxNum) && count > maxNum) {
        issues.push(createValidationIssue({
          code: 'logical-model-slice-max',
          path: elementPath,
          resourceType: rootType,
          profile: profileUrl,
          aspectOverride: 'profile',
          severityOverride: 'error',
          customMessage: `Slice '${node.path}:${slice.sliceName}' allows at most ${maxNum} item(s), found ${count}`,
          details: { sliceName: slice.sliceName, max: maxNum, actual: count },
        }));
      }
    }
  }

  return issues;
}

function matchesLogicalSlice(
  item: unknown,
  slice: LogicalSliceNode,
  discriminators: readonly SlicingDiscriminator[],
): boolean {
  if (discriminators.length === 0) return false;
  return discriminators.every(disc => matchesSingleDiscriminator(item, slice, disc));
}

function matchesSingleDiscriminator(
  item: unknown,
  slice: LogicalSliceNode,
  discriminator: SlicingDiscriminator,
): boolean {
  const discPath = discriminator.path || '$this';
  const normalizedPath = discPath === '$this'
    ? ''
    : discPath.startsWith('$this.')
      ? discPath.slice(6)
      : discPath;
  const targetDef = normalizedPath
    ? slice.elementsBySubPath.get(normalizedPath)
    : slice.element;
  const actualValue = normalizedPath ? getValueAtPath(item, normalizedPath) : item;

  switch (discriminator.type) {
    case 'value':
      return matchValueDiscriminator(actualValue, slice, targetDef, normalizedPath, false);
    case 'pattern':
      return matchValueDiscriminator(actualValue, slice, targetDef, normalizedPath, true);
    case 'exists':
      return matchExistsDiscriminator(actualValue, targetDef);
    case 'type':
      return matchTypeDiscriminator(actualValue, targetDef ?? slice.element);
    default:
      return false;
  }
}

function matchValueDiscriminator(
  actualValue: unknown,
  slice: LogicalSliceNode,
  targetDef: ElementDefinition | undefined,
  normalizedPath: string,
  preferPattern: boolean,
): boolean {
  if (actualValue === undefined) return false;

  const fixedOnTarget = targetDef ? extractFixedConstraint(targetDef) : undefined;
  const patternOnTarget = targetDef ? extractPatternValue(targetDef) : undefined;
  const fixedOnSlice = extractFixedConstraint(slice.element);
  const patternOnSlice = extractPatternValue(slice.element);

  const checkCandidate = (actual: unknown, expected: unknown, isPattern: boolean, fixedKey?: string): boolean => {
    if (Array.isArray(actual)) {
      return actual.some(entry => checkCandidate(entry, expected, isPattern, fixedKey));
    }
    return isPattern
      ? matchesPattern(actual, expected)
      : valueMatchesFixedConstraint(actual, expected, fixedKey);
  };

  if (preferPattern) {
    if (patternOnTarget !== undefined) return checkCandidate(actualValue, patternOnTarget, true);
    if (fixedOnTarget !== undefined) return checkCandidate(actualValue, fixedOnTarget.value, false, fixedOnTarget.key);
  } else {
    if (fixedOnTarget !== undefined) return checkCandidate(actualValue, fixedOnTarget.value, false, fixedOnTarget.key);
    if (patternOnTarget !== undefined) return checkCandidate(actualValue, patternOnTarget, true);
  }

  if (normalizedPath && patternOnSlice !== undefined) {
    const expected = getValueAtPath(patternOnSlice, normalizedPath);
    if (expected !== undefined) return checkCandidate(actualValue, expected, true);
  }
  if (normalizedPath && fixedOnSlice?.value !== undefined) {
    const expected = getValueAtPath(fixedOnSlice.value, normalizedPath);
    if (expected !== undefined) return checkCandidate(actualValue, expected, false);
  }

  return false;
}

function matchExistsDiscriminator(
  actualValue: unknown,
  targetDef: ElementDefinition | undefined,
): boolean {
  if (!targetDef) return false;
  const exists = actualValue !== undefined && actualValue !== null
    && (!Array.isArray(actualValue) || actualValue.length > 0);
  if (targetDef.max === '0') return !exists;
  if (typeof targetDef.min === 'number' && targetDef.min > 0) return exists;
  return false;
}

function matchTypeDiscriminator(
  actualValue: unknown,
  targetDef: ElementDefinition | undefined,
): boolean {
  if (actualValue === undefined || actualValue === null) return false;
  const declaredTypes = targetDef?.type ?? [];
  if (declaredTypes.length === 0) return false;

  const actualInferred = inferType(actualValue);
  return declaredTypes.some(t => {
    const normalized = normalizeLogicalTypeCode(t.code);
    const simple = extractSimpleTypeName(normalized);
    const primitiveCheck = matchesPrimitiveType(actualValue, simple);
    if (primitiveCheck !== null) return primitiveCheck;
    if (actualInferred === simple) return true;
    if (isPlainObject(actualValue) && typeof actualValue.resourceType === 'string') {
      return actualValue.resourceType === simple || actualValue.resourceType === t.code;
    }
    return matchesComplexType(actualValue, simple);
  });
}

const SKIPPED_BASE_CONSTRAINT_KEYS = new Set(['ele-1']);

export function evaluateLogicalConstraints(
  contextValue: unknown,
  rootInstance: Record<string, unknown>,
  constraints: readonly Constraint[] | undefined,
  elementPath: string,
  rootType: string,
  profileUrl: string,
  fhirVersion: FhirVersionFamily,
): ValidationIssue[] {
  if (!constraints?.length || contextValue === undefined || contextValue === null) {
    return [];
  }

  const issues: ValidationIssue[] = [];
  const model = getInvariantFhirPathModel(fhirVersion);
  const environment = {
    resource: rootInstance,
    rootResource: rootInstance,
    context: contextValue,
  };

  for (const constraint of constraints) {
    if (!constraint.expression || SKIPPED_BASE_CONSTRAINT_KEYS.has(constraint.key)) {
      continue;
    }

    const sandbox = checkFhirpathSandbox(constraint.expression);
    if (!sandbox.ok) {
      issues.push(createValidationIssue({
        code: 'logical-model-constraint-sandbox',
        path: elementPath,
        resourceType: rootType,
        profile: profileUrl,
        aspectOverride: 'invariant',
        severityOverride: 'warning',
        ruleId: constraint.key,
        customMessage: `Constraint ${constraint.key} rejected by FHIRPath sandbox: ${sandbox.reason ?? 'limit exceeded'}`,
        details: { key: constraint.key, expression: constraint.expression, reason: sandbox.reason },
      }));
      continue;
    }

    try {
      const evaluated = fhirpath.evaluate(contextValue, constraint.expression, environment, model);
      if (!isFhirPathInvariantSatisfied(evaluated)) {
        issues.push(createValidationIssue({
          code: 'logical-model-invariant-failed',
          path: elementPath,
          resourceType: rootType,
          profile: profileUrl,
          aspectOverride: 'invariant',
          severityOverride: constraint.severity === 'warning' ? 'warning' : 'error',
          ruleId: constraint.key,
          customMessage: `${constraint.key}: ${constraint.human}`,
          details: {
            key: constraint.key,
            human: constraint.human,
            expression: constraint.expression,
          },
        }));
      }
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      issues.push(createValidationIssue({
        code: 'logical-model-constraint-error',
        path: elementPath,
        resourceType: rootType,
        profile: profileUrl,
        aspectOverride: 'invariant',
        severityOverride: 'warning',
        ruleId: constraint.key,
        customMessage: `Constraint ${constraint.key} could not be evaluated at ${elementPath}: ${reason}`,
        details: { key: constraint.key, expression: constraint.expression, reason },
      }));
    }
  }

  return issues;
}

function isFhirPathInvariantSatisfied(result: unknown): boolean {
  if (!Array.isArray(result)) return Boolean(result);
  if (result.length === 0) return true;
  if (result.length === 1 && typeof result[0] === 'boolean') return result[0];
  return result.every(entry => entry !== false);
}
