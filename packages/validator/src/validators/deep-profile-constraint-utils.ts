import type { ValidationIssue } from '@records-fhir/validation-types';
import type { Binding, ElementDefinition } from '../core/structure-definition-types.js';
import { createValidationIssue } from '../issues/index.js';

export function valuesMatch(value1: unknown, value2: unknown): boolean {
  return valuesMatchInternal(value1, value2, new WeakMap<object, WeakSet<object>>());
}

function valuesMatchInternal(
  value1: unknown,
  value2: unknown,
  visitedPairs: WeakMap<object, WeakSet<object>>,
): boolean {
  if (value1 === null || value1 === undefined || value2 === null || value2 === undefined) {
    return value1 === value2;
  }

  if (!isObjectLike(value1) || !isObjectLike(value2)) {
    return value1 === value2;
  }

  if (Array.isArray(value1) || Array.isArray(value2)) {
    if (!Array.isArray(value1) || !Array.isArray(value2)) return false;
    if (value1.length !== value2.length) return false;
    if (hasVisitedPair(visitedPairs, value1, value2)) return true;
    markVisitedPair(visitedPairs, value1, value2);
    try {
      return value1.every((value, index) =>
        valuesMatchInternal(value, value2[index], visitedPairs)
      );
    } finally {
      visitedPairs.get(value1)?.delete(value2);
    }
  }

  if (hasVisitedPair(visitedPairs, value1, value2)) return true;
  markVisitedPair(visitedPairs, value1, value2);
  const keys1 = Object.keys(value1);
  const keys2 = Object.keys(value2);
  try {
    if (keys1.length !== keys2.length) return false;
    return keys1.every(key =>
      Object.hasOwn(value2, key) && valuesMatchInternal(value1[key], value2[key], visitedPairs)
    );
  } finally {
    visitedPairs.get(value1)?.delete(value2);
  }
}

function isObjectLike(value: unknown): value is Record<string, unknown> | unknown[] {
  return typeof value === 'object' && value !== null;
}

function hasVisitedPair(
  visitedPairs: WeakMap<object, WeakSet<object>>,
  first: object,
  second: object,
): boolean {
  return visitedPairs.get(first)?.has(second) ?? false;
}

function markVisitedPair(
  visitedPairs: WeakMap<object, WeakSet<object>>,
  first: object,
  second: object,
): void {
  const seconds = visitedPairs.get(first) ?? new WeakSet<object>();
  seconds.add(second);
  visitedPairs.set(first, seconds);
}

/**
 * FHIR serializes fixed[x]/pattern[x] constraints with the datatype in the
 * property name. A malformed snapshot occasionally carries a constraint for
 * a datatype that the element cannot hold (for example patternCodeableConcept
 * on a code element). The Java validator ignores that unusable constraint, so
 * runtime validation must not compare the differently shaped values either.
 */
export function constraintTypeMatchesElement(
  elementDef: ElementDefinition,
  constraintKey: string,
): boolean {
  const prefix = constraintKey.startsWith('fixed')
    ? 'fixed'
    : constraintKey.startsWith('pattern')
      ? 'pattern'
      : null;
  if (!prefix || constraintKey === prefix) return true;

  const constrainedType = constraintKey.slice(prefix.length).toLowerCase();
  if (!constrainedType) return true;

  const declaredTypes = elementDef.type
    ?.map(type => normalizeTypeCode(type.code))
    .filter(Boolean) ?? [];
  if (declaredTypes.length === 0) return true;

  return declaredTypes.includes(constrainedType);
}

function normalizeTypeCode(typeCode: string): string {
  const fhirPathPrefix = 'http://hl7.org/fhirpath/System.';
  const normalized = typeCode.startsWith(fhirPathPrefix)
    ? typeCode.slice(fhirPathPrefix.length)
    : typeCode;
  return normalized.toLowerCase();
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasCodingCode(value: unknown): boolean {
    return isRecord(value) &&
        typeof value.code === 'string' &&
        value.code.length > 0;
}

export function extractFixedConstraint(
    elementDef: ElementDefinition,
): { key: string; value: unknown } | undefined {
    const key = Object.keys(elementDef).find(candidate =>
        candidate.startsWith('fixed') && constraintTypeMatchesElement(elementDef, candidate)
    );
    return key
        ? { key, value: elementDef[key] }
        : undefined;
}

export function extractPatternValue(elementDef: ElementDefinition): unknown {
    const key = Object.keys(elementDef).find(candidate =>
        candidate.startsWith('pattern') && constraintTypeMatchesElement(elementDef, candidate)
    );
    return key
        ? elementDef[key]
        : undefined;
}

function extractNumericConstraint(
    elementDef: ElementDefinition,
    prefix: 'minValue' | 'maxValue',
): number | undefined {
    const key = Object.keys(elementDef).find(candidate => candidate.startsWith(prefix));
    const value = key
        ? elementDef[key]
        : undefined;
    return typeof value === 'number' ? value : undefined;
}

export const extractMinValue = (elementDef: ElementDefinition): number | undefined =>
    extractNumericConstraint(elementDef, 'minValue');

export const extractMaxValue = (elementDef: ElementDefinition): number | undefined =>
    extractNumericConstraint(elementDef, 'maxValue');

const MIN_LENGTH_EXTENSION_URL = 'http://hl7.org/fhir/StructureDefinition/minLength';
const MAX_SIZE_EXTENSION_URL = 'http://hl7.org/fhir/StructureDefinition/maxSize';
const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export function extractMinLength(elementDef: ElementDefinition): number | undefined {
    const rawMinLength = (elementDef as ElementDefinition & { minLength?: unknown }).minLength;
    if (typeof rawMinLength === 'number') return rawMinLength;
    const extensions = (elementDef as ElementDefinition & { extension?: unknown }).extension;
    if (!Array.isArray(extensions)) return undefined;
    for (const entry of extensions) {
        if (isRecord(entry) && entry.url === MIN_LENGTH_EXTENSION_URL && typeof entry.valueInteger === 'number') {
            return entry.valueInteger;
        }
    }
    return undefined;
}

export function extractMaxSize(elementDef: ElementDefinition): number | undefined {
    const extensions = (elementDef as ElementDefinition & { extension?: unknown }).extension;
    if (!Array.isArray(extensions)) return undefined;
    for (const entry of extensions) {
        if (!isRecord(entry) || entry.url !== MAX_SIZE_EXTENSION_URL) continue;
        const raw = entry.valueDecimal ?? entry.valueInteger;
        if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
            return raw;
        }
    }
    return undefined;
}

function measureMaxSizeBytes(value: unknown, elementDef: ElementDefinition): number | undefined {
    if (isRecord(value)) {
        if (typeof value.data === 'string') {
            const compact = value.data.replace(/\s/g, '');
            return STRICT_BASE64_RE.test(compact) ? Buffer.from(compact, 'base64').length : undefined;
        }
        if (typeof value.size === 'number' && Number.isFinite(value.size) && value.size >= 0) {
            return value.size;
        }
        if (typeof value.size === 'string' && /^\d+$/.test(value.size)) {
            return Number(value.size);
        }
        return undefined;
    }
    if (typeof value === 'string' && elementDef.type?.some(type => type.code === 'base64Binary')) {
        const compact = value.replace(/\s/g, '');
        return STRICT_BASE64_RE.test(compact) ? Buffer.from(compact, 'base64').length : undefined;
    }
    return undefined;
}

export function validateElementMaxSize(
    value: unknown,
    elementDef: ElementDefinition,
    path: string,
    resourceType: string,
    profileUrl?: string,
    maxSizeLimit = extractMaxSize(elementDef),
): ValidationIssue | undefined {
    if (maxSizeLimit === undefined || value === undefined || value === null) return undefined;
    const actualBytes = measureMaxSizeBytes(value, elementDef);
    if (actualBytes === undefined || actualBytes <= maxSizeLimit) return undefined;
    return createValidationIssue({
        code: 'profile-attachment-max-size',
        path,
        resourceType,
        ...(profileUrl ? { profile: profileUrl } : {}),
        customMessage: `Attachment size is ${actualBytes} bytes which exceeds the stated limit of ${maxSizeLimit} bytes`,
        severityOverride: 'error',
        details: { actualSize: actualBytes, maxSize: maxSizeLimit },
    });
}

export function hasRequiredBindingValue(value: unknown): boolean {
    // Presence cannot establish membership; terminology and Coding hygiene own the system check.
    if (isRecord(value)) {
        if (Array.isArray(value.coding) && value.coding.some(hasCodingCode)) return true;
        if (hasCodingCode(value)) return true;
    }
    return typeof value === 'string' && value.length > 0;
}

function describeActualValueType(value: unknown): string {
    if (value === null) return 'null';
    if (Array.isArray(value)) return 'array';
    return typeof value;
}

export function buildRequiredBindingDetails(
    value: unknown,
    binding: Binding,
): Record<string, unknown> {
    const valueSet = binding.valueSet;
    const details: Record<string, unknown> = valueSet ? { valueSet } : {};
    if (isRecord(value)) {
        if (typeof value.text === 'string' && value.text.trim().length > 0) {
            details.hasText = true;
            details.fixHint = valueSet
                ? `Replace text-only CodeableConcept with a Coding from required ValueSet '${valueSet}'.`
                : 'Replace text-only CodeableConcept with a coded value from the required binding.';
        } else {
            details.fixHint = valueSet
                ? `Add a Coding from required ValueSet '${valueSet}'.`
                : 'Add a Coding from the required binding.';
        }
        if (Array.isArray(value.coding)) details.codingCount = value.coding.length;
        return details;
    }
    details.actualValueType = describeActualValueType(value);
    details.fixHint = valueSet
        ? `Use a code from required ValueSet '${valueSet}'.`
        : 'Use a code from the required binding.';
    return details;
}

export function formatProfileIssueValue(value: unknown): string {
    let raw: string | undefined;
    try {
        raw = typeof value === 'string' ? value : JSON.stringify(value);
    } catch {
        raw = '[unserializable value]';
    }
    if (raw === undefined) return 'undefined';
    return raw.length > 240 ? `${raw.slice(0, 237)}...` : raw;
}

export function describePatternMismatch(
    path: string,
    actualValue: unknown,
    expectedPattern: unknown,
): { message: string; details: Record<string, unknown> } {
    const expected = formatProfileIssueValue(expectedPattern);
    const actualValueType = describeActualValueType(actualValue);
    return {
        message: `Element ${path} does not match required pattern: expected ${expected}`,
        details: { expectedPattern: expected, actualValueType },
    };
}

export interface FixedValueMismatch {
    relativePath: string;
    expectedValue: unknown;
    actualValue: unknown;
}

function collectFixedValueMismatches(
    actual: unknown,
    expected: unknown,
    prefix: string,
    mismatches: FixedValueMismatch[],
    visited: WeakMap<object, WeakSet<object>>,
): void {
    if (Array.isArray(actual) && Array.isArray(expected) && actual.length === expected.length) {
        if (visited.get(actual)?.has(expected)) return;
        let seen = visited.get(actual);
        if (!seen) { seen = new WeakSet(); visited.set(actual, seen); }
        seen.add(expected);
        try {
            for (let i = 0; i < expected.length; i++) {
                if (!valuesMatch(actual[i], expected[i])) {
                    collectFixedValueMismatches(actual[i], expected[i], `${prefix}[${i}]`, mismatches, visited);
                }
            }
        } finally {
            seen.delete(expected);
        }
        return;
    }
    if (isRecord(actual) && isRecord(expected)) {
        if (visited.get(actual)?.has(expected)) return;
        let seen = visited.get(actual);
        if (!seen) { seen = new WeakSet(); visited.set(actual, seen); }
        seen.add(expected);
        try {
            const keys = new Set([...Object.keys(expected), ...Object.keys(actual)]);
            for (const key of keys) {
                const childPath = prefix ? `${prefix}.${key}` : key;
                const hasActual = Object.prototype.hasOwnProperty.call(actual, key);
                const hasExpected = Object.prototype.hasOwnProperty.call(expected, key);
                if (!hasActual) {
                    mismatches.push({ relativePath: childPath, expectedValue: expected[key], actualValue: undefined });
                } else if (!hasExpected) {
                    mismatches.push({ relativePath: childPath, expectedValue: undefined, actualValue: actual[key] });
                } else if (!valuesMatch(actual[key], expected[key])) {
                    collectFixedValueMismatches(actual[key], expected[key], childPath, mismatches, visited);
                }
            }
        } finally {
            seen.delete(expected);
        }
        return;
    }
    mismatches.push({ relativePath: prefix, expectedValue: expected, actualValue: actual });
}

/**
 * Expand a complex fixed[x] mismatch into leaf field differences so each wrong,
 * missing, or unexpected field receives an error at its concrete element path.
 */
export function describeFixedValueMismatches(
    actualValue: unknown,
    fixedValue: unknown,
): FixedValueMismatch[] {
    const mismatches: FixedValueMismatch[] = [];
    collectFixedValueMismatches(actualValue, fixedValue, '', mismatches, new WeakMap());
    return mismatches.length > 0
        ? mismatches
        : [{ relativePath: '', expectedValue: fixedValue, actualValue }];
}
