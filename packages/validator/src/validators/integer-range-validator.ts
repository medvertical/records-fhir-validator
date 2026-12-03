import { createValidationIssue } from '../issues/index.js';
import { normalizeResourceType } from '../issues/resource-type-normalizer.js';
import type { ValidationIssue } from '@records-fhir/validation-types';

const INT32_MIN = -2147483648;
const INT32_MAX = 2147483647;
const INT64_MIN = -9223372036854775808n;
const INT64_MAX = 9223372036854775807n;

type IntegerPrimitiveType = 'integer' | 'unsignedInt' | 'positiveInt' | 'integer64';

const INTEGER_TYPES = new Set<string>(['integer', 'unsignedInt', 'positiveInt', 'integer64']);

/**
 * Validates FHIR signed/unsigned integer value bounds:
 * - integer:     [-2147483648, 2147483647]
 * - unsignedInt: [0, 2147483647]
 * - positiveInt: [1, 2147483647]
 * - integer64:   [-9223372036854775808, 9223372036854775807]
 */
export function validateIntegerRange(
  value: unknown,
  effectiveType: string,
  path: string,
  profileUrl?: string,
): ValidationIssue | null {
  if (!INTEGER_TYPES.has(effectiveType)) return null;
  const type = effectiveType as IntegerPrimitiveType;

  if (type === 'integer64') {
    if (typeof value === 'string') {
      if (!isWithinInt64Range(value)) {
        return createIntegerRangeIssue(
          value,
          type,
          `${INT64_MIN}`,
          `${INT64_MAX}`,
          path,
          profileUrl,
        );
      }
      return null;
    }
    if (typeof value === 'number' && !Number.isSafeInteger(value)) {
      return createIntegerRangeIssue(
        value,
        type,
        `${INT64_MIN}`,
        `${INT64_MAX}`,
        path,
        profileUrl,
      );
    }
    return null;
  }

  if (typeof value !== 'number') return null;
  const min = type === 'positiveInt' ? 1 : type === 'unsignedInt' ? 0 : INT32_MIN;
  if (value < min || value > INT32_MAX) {
    return createIntegerRangeIssue(value, type, String(min), String(INT32_MAX), path, profileUrl);
  }
  return null;
}

function isWithinInt64Range(value: string): boolean {
  if (!/^-?\d+$/.test(value)) return false;
  try {
    const parsed = BigInt(value);
    return parsed >= INT64_MIN && parsed <= INT64_MAX;
  } catch {
    return false;
  }
}

function createIntegerRangeIssue(
  value: unknown,
  type: IntegerPrimitiveType,
  min: string,
  max: string,
  path: string,
  profileUrl?: string,
): ValidationIssue {
  return createValidationIssue({
    code: 'structural-invalid-format',
    path,
    resourceType: normalizeResourceType('Unknown', path),
    profile: profileUrl,
    customMessage: `The value '${String(value)}' is not a valid ${type} (must be between ${min} and ${max})`,
    severityOverride: 'error',
    details: {
      value: String(value),
      expectedType: type,
      min,
      max,
    },
  });
}
