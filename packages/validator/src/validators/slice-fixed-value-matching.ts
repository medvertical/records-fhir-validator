import {
  canonicalBasesMatch,
  canonicalValuesMatch,
} from './slice-canonical-matching.js';
import { matchesPattern } from './slice-pattern-matching.js';
import { valuesMatch } from './slice-value-equality.js';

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
