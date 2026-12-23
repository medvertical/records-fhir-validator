import type { ValidationIssue } from '@records-fhir/validation-types';
import { isDeepStrictEqual } from 'node:util';
import { getValidationTargets, type ValidationTarget } from '../business-rules/element-validation-targets.js';
import { getCompiledProfilePlan, type CompiledProfilePlan } from '../core/compiled-profile-plan.js';
import type { ElementDefinition, StructureDefinition } from '../core/structure-definition-types.js';
import { createValidationIssue } from '../issues/index.js';
import { logger } from '../logger.js';
import { isSafeRegexPattern, MAX_SAFE_REGEX_INPUT_LENGTH } from '../utils/safe-regex.js';
import { profileCanonicalMetadata } from '../utils/sensitive-logging-metadata.js';
import { buildRequiredBindingDetails, constraintTypeMatchesElement, describeFixedValueMismatches, describePatternMismatch, extractFixedConstraint, extractMaxSize, extractMaxValue, extractMinLength, extractMinValue, extractPatternValue, formatProfileIssueValue, hasRequiredBindingValue, validateElementMaxSize } from './deep-profile-constraint-utils.js';
import { validateElementValueBounds } from './element-rule-value-bounds.js';
import { matchesPattern, valueMatchesFixedConstraint } from './slice-utils.js';

export const REGEX_EXTENSION_URL = 'http://hl7.org/fhir/StructureDefinition/regex';

interface WalkNode {
  value: unknown;
  sidecar?: Record<string, unknown>;
  relPath: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function extractRegexConstraint(elementDef: ElementDefinition): string | undefined {
  const extensions = Array.isArray(elementDef.extension) ? elementDef.extension : [];
  for (const ext of extensions) {
    if (!isRecord(ext) || ext.url !== REGEX_EXTENSION_URL) continue;
    if (typeof ext.valueString === 'string' && ext.valueString.length > 0) {
      return ext.valueString;
    }
  }
  return undefined;
}

export function validateElementStringRegex(
  value: string,
  regex: string,
  path: string,
  resourceType: string,
  profileUrl?: string,
): ValidationIssue | null {
  if (!isSafeRegexPattern(regex) || value.length > MAX_SAFE_REGEX_INPUT_LENGTH) {
    return null;
  }
  let compiled: RegExp;
  try {
    compiled = new RegExp(`^(?:${regex})$`, 'u');
  } catch {
    try {
      compiled = new RegExp(`^(?:${regex})$`);
    } catch {
      return null;
    }
  }
  if (compiled.test(value)) return null;
  return createValidationIssue({
    code: 'profile-regex-mismatch',
    path,
    resourceType,
    profile: profileUrl,
    customMessage: `Element value does not meet regex '${regex}'`,
    severityOverride: 'error',
  });
}

export function validateElementStringMaxLength(
  value: string,
  maxLength: number,
  path: string,
  resourceType: string,
  profileUrl?: string,
): ValidationIssue | null {
  if (value.length <= maxLength) return null;
  return createValidationIssue({
    code: 'profile-max-length',
    path,
    resourceType,
    profile: profileUrl,
    customMessage: `value is longer than permitted maximum length of ${maxLength}`,
    severityOverride: 'error',
  });
}

function appendRel(base: string, seg: string): string {
  return base ? `${base}.${seg}` : seg;
}

function resolveExtensionSliceUrl(
  defIdPrefix: string,
  sliceName: string,
  elements: readonly ElementDefinition[],
): string {
  const sliceElem = elements.find((e) => e.id === defIdPrefix);
  if (sliceElem && Array.isArray(sliceElem.type)) {
    for (const typeSpec of sliceElem.type) {
      if (typeSpec?.code === 'Extension' && Array.isArray(typeSpec.profile) && typeof typeSpec.profile[0] === 'string' && typeSpec.profile[0]) {
        return typeSpec.profile[0];
      }
    }
  }
  const urlElem = elements.find((e) => e.id === `${defIdPrefix}.url`);
  const fixedUrl = urlElem?.fixedUri ?? urlElem?.fixedString;
  if (typeof fixedUrl === 'string' && fixedUrl.length > 0) {
    return fixedUrl;
  }
  return sliceName;
}

function stepNamedProperty(node: WalkNode, prop: string): WalkNode[] {
  if (!isRecord(node.value)) return [];
  const childVal = node.value[prop];
  if (childVal === undefined || childVal === null) return [];
  const rawSidecar = node.value[`_${prop}`];

  if (Array.isArray(childVal)) {
    const sidecarArr = Array.isArray(rawSidecar) ? rawSidecar : [];
    const next: WalkNode[] = [];
    for (let i = 0; i < childVal.length; i++) {
      const item = childVal[i];
      if (item === undefined || item === null) continue;
      next.push({
        value: item,
        sidecar: isRecord(sidecarArr[i]) ? sidecarArr[i] : undefined,
        relPath: appendRel(node.relPath, `${prop}[${i}]`),
      });
    }
    return next;
  }

  return [{
    value: childVal,
    sidecar: isRecord(rawSidecar) ? rawSidecar : undefined,
    relPath: appendRel(node.relPath, prop),
  }];
}

function stepSegment(
  nodes: WalkNode[],
  segment: string,
  defIdPrefix: string,
  elements: readonly ElementDefinition[],
): WalkNode[] {
  const colonIndex = segment.indexOf(':');
  const prop = colonIndex === -1 ? segment : segment.slice(0, colonIndex);
  const sliceName = colonIndex === -1 ? undefined : segment.slice(colonIndex + 1);

  if ((prop === 'extension' || prop === 'modifierExtension') && sliceName) {
    const expectedUrl = resolveExtensionSliceUrl(defIdPrefix, sliceName, elements);
    const next: WalkNode[] = [];
    for (const node of nodes) {
      const extArray = node.sidecar?.[prop] ?? (isRecord(node.value) ? node.value[prop] : undefined);
      if (!Array.isArray(extArray)) continue;
      for (let i = 0; i < extArray.length; i++) {
        const ext = extArray[i];
        if (isRecord(ext) && ext.url === expectedUrl) {
          next.push({ value: ext, relPath: appendRel(node.relPath, `${prop}[${i}]`) });
        }
      }
    }
    return next;
  }

  if (sliceName !== undefined) {
    const targetProp = prop.endsWith('[x]') && sliceName.startsWith(prop.slice(0, -3))
      ? sliceName
      : sliceName === prop
        ? prop
        : null;
    if (!targetProp) return [];
    return nodes.flatMap((node) => stepNamedProperty(node, targetProp));
  }

  if (prop.endsWith('[x]')) {
    const stem = prop.slice(0, -3);
    const next: WalkNode[] = [];
    for (const node of nodes) {
      if (!isRecord(node.value)) continue;
      for (const key of Object.keys(node.value)) {
        if (key.startsWith('_')) continue;
        if (key.startsWith(stem) && key.length > stem.length && /^[A-Z]/.test(key[stem.length])) {
          next.push(...stepNamedProperty(node, key));
        }
      }
    }
    return next;
  }

  return nodes.flatMap((node) => stepNamedProperty(node, prop));
}

function getSliceRelativeId(elementDef: ElementDefinition, slicePrefix: string): string | null {
  if (typeof elementDef.id === 'string' && elementDef.id.startsWith(`${slicePrefix}.`)) {
    return elementDef.id.slice(slicePrefix.length + 1);
  }
  if (typeof elementDef.path === 'string' && elementDef.path.startsWith(`${slicePrefix}.`)) {
    return elementDef.path.slice(slicePrefix.length + 1);
  }
  return null;
}

/**
 * Validates `maxLength` and `http://hl7.org/fhir/StructureDefinition/regex` constraints on
 * elements inside a slice, including primitive values with nested `_value` extension slices.
 */
export function validateSliceElementStringConstraints(
  element: unknown,
  slicePrefix: string,
  elementPath: string,
  elements: readonly ElementDefinition[],
  profileUrl?: string,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const seen = new Set<string>();
  const resourceType = elementPath.split('.')[0] || 'Unknown';

  for (const elementDef of elements) {
    const relId = getSliceRelativeId(elementDef, slicePrefix);
    if (!relId) continue;

    const regex = extractRegexConstraint(elementDef);
    const maxLength = typeof elementDef.maxLength === 'number' ? elementDef.maxLength : undefined;
    if (regex === undefined && maxLength === undefined) continue;

    let current: WalkNode[] = [{ value: element, relPath: '' }];
    let defPrefix = slicePrefix;
    for (const seg of relId.split('.')) {
      defPrefix = `${defPrefix}.${seg}`;
      current = stepSegment(current, seg, defPrefix, elements);
      if (current.length === 0) break;
    }

    for (const match of current) {
      if (typeof match.value !== 'string') continue;
      const fullPath = match.relPath ? `${elementPath}.${match.relPath}` : elementPath;
      if (regex !== undefined) {
        const regexIssue = validateElementStringRegex(match.value, regex, fullPath, resourceType, profileUrl);
        if (regexIssue) {
          const key = `${regexIssue.code}|${regexIssue.path}|${regexIssue.message}`;
          if (!seen.has(key)) { seen.add(key); issues.push(regexIssue); }
        }
      }
      if (maxLength !== undefined) {
        const maxLenIssue = validateElementStringMaxLength(match.value, maxLength, fullPath, resourceType, profileUrl);
        if (maxLenIssue) {
          const key = `${maxLenIssue.code}|${maxLenIssue.path}|${maxLenIssue.message}`;
          if (!seen.has(key)) { seen.add(key); issues.push(maxLenIssue); }
        }
      }
    }
  }

  return issues;
}

interface PatternMismatch {
  message: string;
  path: string;
}

interface PatternMatchResult {
  matches: boolean;
  message?: string;
  mismatchedPath?: string;
}

export class ElementRulesValidator {
  validate(
    value: unknown,
    elementDef: ElementDefinition,
    path: string,
    profileUrl?: string
  ): ValidationIssue[] {
    if (Array.isArray(value)) {
      const issues: ValidationIssue[] = [];
      value.forEach((item, index) => {
        issues.push(
          ...this.validateSingle(item, elementDef, `${path}[${index}]`, profileUrl)
        );
      });
      return issues;
    }

    return this.validateSingle(value, elementDef, path, profileUrl);
  }

  private validateSingle(
    value: unknown,
    elementDef: ElementDefinition,
    path: string,
    profileUrl?: string
  ): ValidationIssue[] {
    const issues: ValidationIssue[] = [];
    if (value === undefined || value === null) {
      // Nothing to validate when the element is absent
      return issues;
    }

    const fixedKeys = Object.keys(elementDef).filter((key) =>
      key.startsWith('fixed') && constraintTypeMatchesElement(elementDef, key)
    );
    for (const fixedKey of fixedKeys) {
      const expected = elementDef[fixedKey];
      if (!this.matchesFixedValue(value, expected)) {
        for (const mismatch of describeFixedValueMismatches(value, expected)) {
          const issuePath = mismatch.relativePath ? `${path}.${mismatch.relativePath}` : path;
          issues.push(createValidationIssue({
            code: 'profile-fixed-value-mismatch',
            path: issuePath,
            resourceType: 'Unknown',
            profile: profileUrl,
            messageParams: {
              path: issuePath,
              expected: formatValue(mismatch.expectedValue),
              actual: summarizeActualValue(mismatch.actualValue),
            },
          }));
        }
      }
    }

    const patternKeys = Object.keys(elementDef).filter((key) =>
      key.startsWith('pattern') && constraintTypeMatchesElement(elementDef, key)
    );
    for (const patternKey of patternKeys) {
      const pattern = elementDef[patternKey];
      // A pattern can be violated in several places at once — a missing
      // element and a wrong value beside it. Reporting only the first hid the
      // rest until the author fixed one and revalidated.
      const patternMismatches: PatternMismatch[] = [];
      const patternMatch = this.checkPatternMatch(
        value,
        pattern,
        path,
        new WeakMap<object, WeakSet<object>>(),
        patternMismatches,
      );
      if (!patternMatch.matches) {
        const reported = patternMismatches.length > 0
          ? patternMismatches
          : [{ message: patternMatch.message || 'Pattern mismatch', path: patternMatch.mismatchedPath || path }];
        for (const mismatch of reported) {
          issues.push(createValidationIssue({
            code: 'profile-pattern-mismatch',
            path: mismatch.path || path,
            resourceType: 'Unknown',
            profile: profileUrl,
            customMessage: mismatch.message,
          }));
        }
      }
    }

    if (typeof value === 'string') {
      if (typeof elementDef.minLength === 'number' && value.length < elementDef.minLength) {
        issues.push(createValidationIssue({
          code: 'profile-min-length',
          path,
          resourceType: 'Unknown',
          profile: profileUrl,
          messageParams: { path, minLength: elementDef.minLength, actualLength: value.length },
        }));
      }

      if (typeof elementDef.maxLength === 'number' && value.length > elementDef.maxLength) {
        issues.push(createValidationIssue({
          code: 'profile-max-length',
          path,
          resourceType: 'Unknown',
          profile: profileUrl,
          messageParams: { path, maxLength: elementDef.maxLength, actualLength: value.length },
        }));
      }

      const regex = extractRegexConstraint(elementDef);
      if (regex !== undefined) {
        const regexIssue = validateElementStringRegex(value, regex, path, path.split('.')[0] || 'Unknown', profileUrl);
        if (regexIssue) issues.push(regexIssue);
      }
    }

    issues.push(...validateElementValueBounds(value, elementDef, path, profileUrl));
    const maxSizeIssue = validateElementMaxSize(value, elementDef, path, path.split('.')[0] || 'Unknown', profileUrl);
    if (maxSizeIssue) issues.push(maxSizeIssue);

    return issues;
  }

  private matchesFixedValue(value: unknown, expected: unknown): boolean {
    if (expected === undefined || expected === null) {
      return true;
    }

    return isDeepStrictEqual(value, expected);
  }

  private checkPatternMatch(
    value: unknown,
    pattern: unknown,
    basePath: string,
    visitedPairs: WeakMap<object, WeakSet<object>>,
    mismatches?: PatternMismatch[],
  ): { matches: boolean; message?: string; mismatchedPath?: string } {
    if (pattern === undefined || pattern === null) {
      return { matches: true };
    }

    if (!isObjectLike(pattern)) {
      const matches = isDeepStrictEqual(value, pattern);
      if (!matches) {
        const result = {
          matches: false,
          message:
            `Element '${basePath}' does not match pattern: ` +
            `expected '${String(pattern)}', found ${summarizeActualValue(value)}`,
          mismatchedPath: basePath,
        };
        mismatches?.push({ message: result.message, path: result.mismatchedPath });
        return result;
      }
      return { matches: true };
    }

    if (!isObjectLike(value)) {
      return {
        matches: false,
        message: `Element '${basePath}' is not an object but pattern requires object structure`,
        mismatchedPath: basePath
      };
    }

    if (hasVisitedPair(visitedPairs, pattern, value)) {
      return { matches: true };
    }
    markVisitedPair(visitedPairs, pattern, value);

    try {
      if (Array.isArray(pattern)) {
      if (!Array.isArray(value)) {
        return {
          matches: false,
          message: `Element '${basePath}' is not an array but pattern requires array`,
          mismatchedPath: basePath
        };
      }

      for (let i = 0; i < pattern.length; i++) {
        const patternItem = pattern[i];
        const matchIndex = value.findIndex((actualItem) => {
          return this.checkPatternMatch(
            actualItem,
            patternItem,
            `${basePath}[${i}]`,
            visitedPairs,
          ).matches;
        });

        if (matchIndex === -1) {
          return {
            matches: false,
            message: `Element '${basePath}' does not contain an item matching pattern entry ${i}`,
            mismatchedPath: `${basePath}[${i}]`
          };
        }
      }
      return { matches: true };
      }

      if (Array.isArray(value)) {
        return {
          matches: false,
          message: `Element '${basePath}' is an array but pattern requires object structure`,
          mismatchedPath: basePath,
        };
      }

      const patternRecord = pattern as Record<string, unknown>;
      const valueRecord = value as Record<string, unknown>;
      let first: PatternMatchResult | undefined;
      for (const key of Object.keys(patternRecord)) {
        if (!(key in valueRecord)) {
          const missing: PatternMatchResult = {
            matches: false,
            message: `Element '${basePath}.${key}' is missing but required by pattern`,
            mismatchedPath: `${basePath}.${key}`,
          };
          mismatches?.push({ message: missing.message!, path: missing.mismatchedPath! });
          first ??= missing;
          continue;
        }
        const propMatch = this.checkPatternMatch(
          valueRecord[key],
          patternRecord[key],
          `${basePath}.${key}`,
          visitedPairs,
          mismatches,
        );
        if (!propMatch.matches) first ??= propMatch;
      }

      return first ?? { matches: true };
    } finally {
      unmarkVisitedPair(visitedPairs, pattern, value);
    }
  }

}

function isObjectLike(value: unknown): value is object {
  return typeof value === 'object' && value !== null;
}

function hasVisitedPair(
  visitedPairs: WeakMap<object, WeakSet<object>>,
  pattern: object,
  value: object,
): boolean {
  return visitedPairs.get(pattern)?.has(value) ?? false;
}

function markVisitedPair(
  visitedPairs: WeakMap<object, WeakSet<object>>,
  pattern: object,
  value: object,
): void {
  const values = visitedPairs.get(pattern) ?? new WeakSet<object>();
  values.add(value);
  visitedPairs.set(pattern, values);
}

function unmarkVisitedPair(
  visitedPairs: WeakMap<object, WeakSet<object>>,
  pattern: object,
  value: object,
): void {
  visitedPairs.get(pattern)?.delete(value);
}

function summarizeActualValue(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (Array.isArray(value)) return `[array(${value.length})]`;
  if (typeof value === 'object') return '[object]';
  if (typeof value === 'boolean') return String(value);
  if (typeof value === 'number') return '[number]';
  if (typeof value === 'string') return `[string(${value.length})]`;
  return `[${typeof value}]`;
}

function formatValue(value: unknown): string {
  try {
    const serialized = JSON.stringify(value);
    return serialized ?? String(value);
  } catch {
    return String(value);
  }
}

// ============================================================================
// Types
// ============================================================================

export interface DeepProfileValidationContext {
    resource: unknown;
    resourceType: string;
    structureDef: StructureDefinition;
    profileUrl?: string;
}

interface PreparedElementConstraints {
    fixed: ReturnType<typeof extractFixedConstraint>;
    pattern: unknown;
    min: number | undefined;
    max: number | undefined;
    minLength: number | undefined;
    maxSize: number | undefined;
    regex: string | undefined;
}

interface CompiledDeepProfileConstraint {
    elementDef: ElementDefinition;
    constraints: PreparedElementConstraints;
}

const compiledDeepProfileConstraints = new WeakMap<CompiledProfilePlan, readonly CompiledDeepProfileConstraint[]>();

function getDeepProfileConstraints(structureDef: StructureDefinition): readonly CompiledDeepProfileConstraint[] {
    const plan = getCompiledProfilePlan(structureDef);
    const cached = compiledDeepProfileConstraints.get(plan);
    if (cached) return cached;
    const compiled: CompiledDeepProfileConstraint[] = [];
    for (const elementDef of plan.unslicedElements) {
        const constraints: PreparedElementConstraints = {
            fixed: extractFixedConstraint(elementDef),
            pattern: extractPatternValue(elementDef),
            min: extractMinValue(elementDef),
            max: extractMaxValue(elementDef),
            minLength: extractMinLength(elementDef),
            maxSize: extractMaxSize(elementDef),
            regex: extractRegexConstraint(elementDef),
        };
        if (constraints.fixed?.value === undefined && constraints.pattern === undefined
            && constraints.min === undefined && constraints.max === undefined
            && constraints.minLength === undefined && constraints.maxSize === undefined
            && constraints.regex === undefined
            && elementDef.binding?.strength !== 'required' && elementDef.maxLength === undefined) {
            continue;
        }
        compiled.push({ elementDef, constraints });
    }
    compiledDeepProfileConstraints.set(plan, compiled);
    return compiled;
}

// ============================================================================
// Deep Profile Validator
// ============================================================================

export class DeepProfileValidator {

    /**
     * Validate resource against all StructureDefinition constraints
     */
    validate(context: DeepProfileValidationContext): ValidationIssue[] {
        const { resource, resourceType, structureDef } = context;
        const issues: ValidationIssue[] = [];

        const elements = structureDef?.snapshot?.element;
        if (!Array.isArray(elements)) {
            return issues;
        }

        logger.debug('[DeepProfileValidator] Validating resource against profile', {
            resourceType,
            ...profileCanonicalMetadata(structureDef.url || 'unknown'),
        });

        // Iterate only precompiled constrained unsliced elements from CompiledProfilePlan.
        for (const { elementDef, constraints } of getDeepProfileConstraints(structureDef)) {
            if (elementDef.path === resourceType) continue;
            for (const target of getValidationTargets(resource, elementDef.path)) {
                issues.push(...this.validateTarget(target, resourceType, elementDef, constraints));
            }
        }

        return issues;
    }

    private validateTarget(
        target: ValidationTarget,
        resourceType: string,
        elementDef: ElementDefinition,
        constraints: PreparedElementConstraints,
    ): ValidationIssue[] {
        const issues: ValidationIssue[] = [];
        const value = target.value;
        const path = target.fullPath || elementDef.path;

        // 1. Check fixed values
        const fixedConstraint = constraints.fixed;
        const fixedValue = fixedConstraint?.value;
        if (fixedConstraint && fixedValue !== undefined && value !== undefined) {
            if (!valueMatchesFixedConstraint(value, fixedValue, fixedConstraint.key)) {
                for (const mismatch of describeFixedValueMismatches(value, fixedValue)) {
                    const issuePath = mismatch.relativePath ? `${path}.${mismatch.relativePath}` : path;
                    issues.push(createValidationIssue({
                        code: 'profile-fixed-value-mismatch',
                        path: issuePath,
                        resourceType,
                        customMessage: `Value must be exactly '${formatProfileIssueValue(mismatch.expectedValue)}'`,
                        severityOverride: 'error',
                    }));
                }
            }
        }

        // 2. Check pattern values
        const patternValue = constraints.pattern;
        if (patternValue !== undefined && value !== undefined) {
            if (!matchesPattern(value, patternValue)) {
                const mismatch = describePatternMismatch(path, value, patternValue);
                issues.push(createValidationIssue({
                    code: 'profile-pattern-mismatch',
                    path,
                    resourceType,
                    customMessage: mismatch.message,
                    severityOverride: 'error',
                    details: mismatch.details,
                }));
            }
        }

        // 3. Check required bindings
        // Skip named slice elements – their binding is enforced by the slicing/terminology
        // validator and should not be re-checked here against the parent array.
        if (elementDef.binding && elementDef.binding.strength === 'required' && !elementDef.sliceName) {
            if (value !== undefined && !Array.isArray(value) && !hasRequiredBindingValue(value)) {
                issues.push(createValidationIssue({
                    code: 'profile-required-binding-violation',
                    path,
                    resourceType,
                    customMessage: `Value does not satisfy required binding to ${elementDef.binding.valueSet}`,
                    severityOverride: 'error',
                    details: buildRequiredBindingDetails(value, elementDef.binding),
                }));
            }
        }

        // 4. Check min/max length constraints
        if (constraints.minLength !== undefined && typeof value === 'string') {
            if (value.length < constraints.minLength) {
                issues.push(createValidationIssue({
                    code: 'profile-min-length-violation',
                    path,
                    resourceType,
                    customMessage: `Value length ${value.length} is shorter than permitted minimum length of ${constraints.minLength}`,
                    severityOverride: 'error',
                }));
            }
        }
        if (elementDef.maxLength !== undefined && typeof value === 'string') {
            if (value.length > elementDef.maxLength) {
                issues.push(createValidationIssue({
                    code: 'profile-max-length-exceeded',
                    path,
                    resourceType,
                    customMessage: `String length ${value.length} exceeds maximum ${elementDef.maxLength}`,
                    severityOverride: 'error',
                }));
            }
        }
        const maxSizeIssue = validateElementMaxSize(value, elementDef, path, resourceType, undefined, constraints.maxSize);
        if (maxSizeIssue) issues.push(maxSizeIssue);
        if (constraints.regex !== undefined && typeof value === 'string') {
            const regexIssue = validateElementStringRegex(value, constraints.regex, path, resourceType);
            if (regexIssue) issues.push(regexIssue);
        }

        // 5. Check minValue/maxValue for numerical types
        if (typeof value === 'number') {
            const minValue = constraints.min;
            const maxValue = constraints.max;

            if (minValue !== undefined && value < minValue) {
                issues.push(createValidationIssue({
                    code: 'profile-min-value-violation',
                    path,
                    resourceType,
                    customMessage: `Value is less than minimum ${minValue}`,
                    severityOverride: 'error',
                }));
            }

            if (maxValue !== undefined && value > maxValue) {
                issues.push(createValidationIssue({
                    code: 'profile-max-value-violation',
                    path,
                    resourceType,
                    customMessage: `Value is greater than maximum ${maxValue}`,
                    severityOverride: 'error',
                }));
            }
        }

        return issues;
    }

}

// Singleton
export const deepProfileValidator = new DeepProfileValidator();
