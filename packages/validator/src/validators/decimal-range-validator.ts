import { createValidationIssue } from '../issues/index.js';
import { normalizeResourceType } from '../issues/resource-type-normalizer.js';
import type { ValidationIssue } from '@records-fhir/validation-types';
import type { FhirVersion } from './valueset-expansion-cache-key.js';

/**
 * HL7 parity bound (org.hl7.fhir.utilities.Utilities.checkDecimal, core
 * 6.10.0): a decimal lexeme is flagged as RANGE — warning
 * Type_Specific_Checks_DT_Decimal_Range — when its integer + fraction
 * positions exceed 18 digits, or its exponent has more than 4 digits.
 */
const MAX_DECIMAL_DIGITS = 18;
const MAX_EXPONENT_DIGITS = 4;

/**
 * Official FHIR R5/R6 `decimal` primitive regex (StructureDefinition/decimal):
 * integer part at most 18 digits, fractional part at most 17 digits, exponent
 * at most 10 digits with no leading zero.
 */
const R5_DECIMAL_REGEX_SOURCE = '-?(0|[1-9][0-9]{0,17})(\\.[0-9]{1,17})?([eE](0|[+\\-]?[1-9][0-9]{0,9}))?';
const R5_DECIMAL_REGEX = new RegExp(`^${R5_DECIMAL_REGEX_SOURCE}$`);

/**
 * Validate a FHIR `decimal` value against HL7's commonly-supported decimal
 * precision/exponent bounds.
 *
 * When `rawLexeme` (captured by `parseJsonWithNumberSources` or `parseFhirXml`)
 * is available, the exact HL7 `Utilities.checkDecimal` rule runs on the raw
 * lexeme — preserving trailing zeros (e.g. `1.000000000000000000E-24` has 19
 * mantissa digits -> warned) and accepting valid large exponents (`1e+300`).
 *
 * When `rawLexeme` is absent (programmatic JS objects), falls back to the
 * canonical JS `String(value)` heuristic.
 */
export function validateDecimalRange(
  value: number,
  path: string,
  profileUrl?: string,
  rawLexeme?: string,
): ValidationIssue | null {
  const outOfRange = rawLexeme !== undefined
    ? isLexemeOutsideSupportedDecimalRange(rawLexeme)
    : isOutsideSupportedDecimalRange(value);
  return outOfRange
    ? createDecimalRangeIssue(rawLexeme ?? String(value), path, profileUrl)
    : null;
}

/**
 * Validate both the HL7 decimal range warning and (for FHIR R5/R6 when raw
 * lexeme is preserved) the official R5/R6 `decimal` primitive regex error.
 */
export function validateDecimalIssues(
  value: number,
  path: string,
  profileUrl?: string,
  rawLexeme?: string,
  fhirVersion?: FhirVersion,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const rangeIssue = validateDecimalRange(value, path, profileUrl, rawLexeme);
  if (rangeIssue) issues.push(rangeIssue);

  if ((fhirVersion === 'R5' || fhirVersion === 'R6') && rawLexeme !== undefined && !R5_DECIMAL_REGEX.test(rawLexeme.trim())) {
    issues.push(createValidationIssue({
      code: 'structural-invalid-decimal-format',
      path,
      resourceType: normalizeResourceType('Unknown', path),
      profile: profileUrl,
      customMessage: `Element value '${rawLexeme.trim()}' does not meet decimal regex '${R5_DECIMAL_REGEX_SOURCE}'`,
      severityOverride: 'error',
      details: {
        value: rawLexeme.trim(),
        regex: R5_DECIMAL_REGEX_SOURCE,
      },
    }));
  }

  return issues;
}

export function isLexemeOutsideSupportedDecimalRange(rawLexeme: string): boolean {
  const trimmed = rawLexeme.trim();
  if (!trimmed) return false;
  const match = /^[+-]?(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(trimmed);
  if (!match) return false;
  const [, intPart, fracPart = '', expPart = ''] = match;
  if (intPart.length + fracPart.length > MAX_DECIMAL_DIGITS) {
    return true;
  }
  if (expPart) {
    const expDigits = expPart.replace(/^[+-]/, '');
    if (expDigits.length > MAX_EXPONENT_DIGITS) {
      return true;
    }
  }
  return false;
}

function isOutsideSupportedDecimalRange(value: number): boolean {
  if (!Number.isFinite(value)) return true;
  const rendered = String(value);
  const exponentIndex = rendered.indexOf('e');
  if (exponentIndex >= 0) {
    return !rendered.includes('e-');
  }
  const positionalDigits = rendered.replace('-', '').replace('.', '').length;
  return positionalDigits > MAX_DECIMAL_DIGITS;
}

function createDecimalRangeIssue(
  renderedValue: string,
  path: string,
  profileUrl?: string,
): ValidationIssue {
  return createValidationIssue({
    code: 'decimal-value-out-of-range',
    path,
    resourceType: normalizeResourceType('Unknown', path),
    profile: profileUrl,
    customMessage:
      `The value '${renderedValue}' is outside the range of commonly/reasonably supported decimals`,
    severityOverride: 'warning',
    details: {
      value: renderedValue,
      maxSignificantDigits: MAX_DECIMAL_DIGITS,
      fixHint: 'Check the value for data-entry errors; commonly supported decimals carry at most 18 digits.',
    },
  });
}
