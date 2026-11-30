import type { DiscriminatorValue, SliceRecord } from './complies-with-slicing-index.js';
import { matchesPattern } from './slice-pattern-matching.js';

export function discriminatorValuesEqual(first: DiscriminatorValue, second: DiscriminatorValue): boolean {
  return sameDiscriminator(first, second)
    && first.value === second.value
    && (first.constraint?.kind === second.constraint?.kind
      || (first.constraint !== undefined && second.constraint !== undefined
        && typeof first.constraint.value !== 'object' && first.constraint.value === second.constraint.value));
}

export function sliceMembershipIsSubset(actual: SliceRecord, expected: SliceRecord): boolean {
  return expected.discriminatorCount > 0
    && expected.discriminatorValues.length === expected.discriminatorCount
    && actual.discriminatorValues.length === actual.discriminatorCount
    && expected.discriminatorValues.every(base => actual.discriminatorValues.some(derived =>
      discriminatorValuesEqual(base, derived)
      || (base.path === '$this' && sameDiscriminator(base, derived)
        && base.constraint?.kind === 'pattern' && derived.constraint !== undefined
        && matchesPattern(derived.constraint.value, base.constraint.value))));
}

export function slicesMayOverlap(first: SliceRecord, second: SliceRecord): boolean {
  return !first.discriminatorValues.some(left => second.discriminatorValues.some(right =>
    discriminatorsExcludeEachOther(left, right)));
}

function sameDiscriminator(first: DiscriminatorValue, second: DiscriminatorValue): boolean {
  return first.type === second.type && first.path === second.path && first.fhirType === second.fhirType;
}

function discriminatorsExcludeEachOther(first: DiscriminatorValue, second: DiscriminatorValue): boolean {
  if (first.path !== second.path) return false;
  if (first.type === 'exists' && second.type === 'exists') return first.value !== second.value;
  if (first.path !== '$this') return false;
  if (first.type === 'type' && second.type === 'type') {
    return first.value.split(',').every(code => !second.value.split(',').includes(code));
  }

  const left = first.constraint;
  const right = second.constraint;
  if (!left || !right || first.fhirType !== second.fhirType) return false;
  if (left.kind === 'fixed' && right.kind === 'fixed') return first.value !== second.value;
  if (left.kind === 'fixed') return !matchesPattern(left.value, right.value);
  if (right.kind === 'fixed') return !matchesPattern(right.value, left.value);
  return patternsConflict(left.value, right.value);
}

function patternsConflict(first: unknown, second: unknown): boolean {
  // Repeating fields can satisfy both patterns with different members.
  if (first == null || second == null || Array.isArray(first) || Array.isArray(second)) return false;
  if (typeof first !== 'object' || typeof second !== 'object') return first !== second;
  const other = second as Record<string, unknown>;
  return Object.entries(first).some(([key, value]) => patternsConflict(value, other[key]));
}
