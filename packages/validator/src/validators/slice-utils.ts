import { getChoiceValueType, getResolvedPrimitiveSidecarType } from '../core/fhir-primitive-sidecar.js';
import type { SlicingDiscriminator } from '../core/structure-definition-types.js';
import { matchesPattern } from './complies-with-slicing.js';
import { valuesMatch } from './deep-profile-constraint-utils.js';
import type { SliceDefinition } from './slice-preparation-scope.js';
import { getValueAtPath } from './slice-type-shapes.js';

export function splitCanonicalReference(value: unknown): { url: string; version?: string } | null {
  if (typeof value !== 'string') return null;

  const parts = value.split('|');
  if (parts.length > 2) return null;
  const [url, version] = parts;
  if (!url || !/^https?:\/\//.test(url)) return null;
  if (parts.length === 2 && !version) return null;

  return version ? { url, version } : { url };
}

export function canonicalBasesMatch(value1: unknown, value2: unknown): boolean {
  const first = splitCanonicalReference(value1);
  const second = splitCanonicalReference(value2);
  return Boolean(first && second && first.url === second.url);
}

export function canonicalValuesMatch(actualValue: unknown, expectedValue: unknown): boolean {
  const actual = splitCanonicalReference(actualValue);
  const expected = splitCanonicalReference(expectedValue);
  if (!actual || !expected || actual.url !== expected.url) return false;

  // An unversioned fixedCanonical accepts any declaration of the same
  // canonical. A versioned fixedCanonical still requires that version.
  return !expected.version || actual.version === expected.version;
}

export function valueMatchesFixedConstraint(
  actualValue: unknown,
  fixedValue: unknown,
  fixedKind?: string,
): boolean {
  if (fixedKind === 'fixedCanonical') {
    return canonicalValuesMatch(actualValue, fixedValue);
  }

  return valuesMatch(actualValue, fixedValue);
}

export function valueCanIdentifyFixedSlice(
  actualValue: unknown,
  fixedValue: unknown,
  fixedKind?: string,
): boolean {
  if (fixedKind === 'fixedCanonical') {
    return canonicalValuesMatch(actualValue, fixedValue) || canonicalBasesMatch(actualValue, fixedValue);
  }
  if (fixedKind === 'fixedCodeableConcept' || fixedKind === 'fixedCoding') {
    return valuesMatch(actualValue, fixedValue) || matchesPattern(actualValue, fixedValue);
  }

  return valuesMatch(actualValue, fixedValue);
}

export function inferType(value: unknown): string {
  const sidecarType = getResolvedPrimitiveSidecarType(value) ?? getChoiceValueType(value);
  if (sidecarType) return sidecarType;
  if (typeof value === 'string') return 'string';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'decimal';
  if (typeof value === 'boolean') return 'boolean';
  if (Array.isArray(value)) return 'array';
  if (isObjectRecord(value)) {
    if (typeof value.resourceType === 'string') return value.resourceType;
    if (value.coding !== undefined) return 'CodeableConcept';
    if (value.value !== undefined && value.unit !== undefined) return 'Quantity';
    if (value.system !== undefined && value.code !== undefined) return 'Coding';
    if (value.reference !== undefined) return 'Reference';
    if (value.system !== undefined && value.value !== undefined) return 'Identifier';
    if (value.start !== undefined || value.end !== undefined) return 'Period';
    return 'object';
  }
  return 'unknown';
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Stable internal facade for slice utility capabilities.
 *
 * Keep slicing consumers on this module while each implementation family
 * remains independently maintainable and testable.
 */

export * from './fhirpath-expression-fixer.js';
export * from './slice-preparation-scope.js';
export { extractPatternValue } from './slice-preparation-scope.js';
export * from './slice-type-shapes.js';
export * from './complies-with-slicing.js';
export * from './deep-profile-constraint-utils.js';

type DiscriminatorMatcher = (
  element: unknown,
  slice: SliceDefinition,
  discriminator: SlicingDiscriminator,
) => boolean;

export function isRelaxedCodingIdentityCardinalityMatch(
  element: unknown,
  slice: SliceDefinition,
  discriminators: SlicingDiscriminator[],
  matchDiscriminator: DiscriminatorMatcher,
): boolean {
  for (const discriminator of discriminators) {
    if (!matchDiscriminator(element, slice, discriminator)) {
      return false;
    }

    if (isCodingIdentityRelaxedPatternMatch(element, slice, discriminator)) {
      return true;
    }
  }

  return false;
}

function isCodingIdentityRelaxedPatternMatch(
  element: unknown,
  slice: SliceDefinition,
  discriminator: SlicingDiscriminator,
): boolean {
  if (discriminator.type !== 'pattern') return false;
  if (discriminator.path && discriminator.path !== '$this') return false;
  if (slice.patternKind !== 'patternCoding' || slice.pattern === undefined) return false;

  const elementValue = getValueAtPath(element, discriminator.path);
  if (matchesPattern(elementValue, slice.pattern)) return false;

  return codingIdentityMatchesPattern(elementValue, slice.pattern);
}

function codingIdentityMatchesPattern(elementValue: unknown, patternValue: unknown): boolean {
  if (!isRecord(elementValue) || !isRecord(patternValue)) return false;
  if (typeof patternValue.system !== 'string' || typeof patternValue.code !== 'string') {
    return false;
  }
  return elementValue.system === patternValue.system && elementValue.code === patternValue.code;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
