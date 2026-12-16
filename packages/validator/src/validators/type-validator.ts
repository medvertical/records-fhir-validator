/**
 * Type Validator
 * 
 * Validates FHIR data types:
 * - Primitive types (string, integer, boolean, decimal, etc.)
 * - Complex types (CodeableConcept, Reference, Identifier, etc.)
 * - FHIRPath type system URLs (System.String, System.Integer, etc.)
 * 
 * Handles type equivalence across different type systems:
 * - FHIR primitives (string, id, integer)
 * - FHIRPath types (http://hl7.org/fhirpath/System.String)
 */

import type { ValidationIssue } from '@records-fhir/validation-types';
import { createValidationIssue } from '../issues/index.js';
import { normalizeResourceType } from '../issues/resource-type-normalizer.js';
import type { ElementType } from '../core/structure-definition-types.js';
import { normalizeFhirType, getTypeDescription } from '../terminology/index.js';
import { validateUriFormat } from './uri-format-validator.js';
import { unlessPackageDefined, validateExampleUrl, validateSpecificationPageUrl } from './example-url-rule.js';
import { validateHl7SidUri } from './hl7-sid-registry.js';
import { validateUnresolvedHl7Url } from './hl7-url-resolution.js';
import {
  getActualFhirType,
  isExtensionOnly,
  matchesComplexType,
  matchesPrimitiveType,
  PRIMITIVE_TYPE_CODES,
} from './type-matching-helpers.js';
import { getResolvedPrimitiveSidecarType, isResolvedPrimitiveSidecarValue } from '../core/fhir-primitive-sidecar.js';
import {
  buildDateTimeFormatDetails,
  validateBase64BinaryIssues,
  validateDateYearPlausibility,
  validatePrimitiveStringFormat,
} from './primitive-string-format-validator.js';
import { validateDecimalIssues } from './decimal-range-validator.js';
import { resolveNumberSourceAtPath } from '../input/number-source.js';
import { validateIntegerRange } from './integer-range-validator.js';
import { validateOidPrimitiveIssues } from './primitive-identifier-format-rules.js';

type FhirVersion = 'R4' | 'R5' | 'R6';

// ============================================================================
// Type Validator
// ============================================================================

export class TypeValidator {
  /**
   * Validate type of a value
   */
  async validate(
    value: unknown,
    types: ElementType[],
    path: string,
    profileUrl?: string,
    fhirVersion?: FhirVersion,
    sourceRoot?: unknown,
  ): Promise<ValidationIssue[]> {
    const issues: ValidationIssue[] = [];

    // If no types specified, skip validation
    if (!types || types.length === 0) {
      return issues;
    }

    // Handle array values
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        const itemIssues = await this.validateSingle(value[i], types, `${path}[${i}]`, profileUrl, fhirVersion, sourceRoot);
        issues.push(...itemIssues);
      }
      return issues;
    }

    // Validate single value
    return this.validateSingle(value, types, path, profileUrl, fhirVersion, sourceRoot);
  }

  /**
   * Validate a single value against type definitions
   */
  private async validateSingle(
    value: unknown,
    types: ElementType[],
    path: string,
    profileUrl?: string,
    fhirVersion?: FhirVersion,
    sourceRoot?: unknown,
  ): Promise<ValidationIssue[]> {
    const issues: ValidationIssue[] = [];
    const effectiveTypes = narrowTypesForConcreteChoicePath(types, path);

    // Try each allowed type
    let matchedType = false;

    for (const type of effectiveTypes) {
      const typeCode = type.code;

      // Check if value matches this type
      if (this.matchesType(value, typeCode)) {
        matchedType = true;

        const effectiveType = normalizeFhirType(typeCode) || typeCode;

        if (typeof value === 'string' && (effectiveType === 'uri' || effectiveType === 'url' || effectiveType === 'canonical')) {
          const resourceType = inferResourceTypeFromPath(path);
          if (effectiveType !== 'url') {
            const uriIssue = validateUriFormat(value, path, resourceType, profileUrl, effectiveType);
            if (uriIssue) {
              issues.push(uriIssue);
            }
          }

          const exampleUrlIssue = await unlessPackageDefined(validateExampleUrl(value, effectiveType, path, resourceType, profileUrl), value)
            ?? validateSpecificationPageUrl(value, effectiveType, path, resourceType, profileUrl)
            ?? await validateHl7SidUri(value, effectiveType, path, profileUrl)
            ?? await validateUnresolvedHl7Url(value, effectiveType, path, resourceType, profileUrl);
          if (exampleUrlIssue) issues.push(exampleUrlIssue);
        }

        if (typeof value === 'string') {
          if (effectiveType === 'base64Binary') {
            issues.push(...validateBase64BinaryIssues(value, path, profileUrl, fhirVersion));
          } else if (effectiveType === 'oid') {
            issues.push(...validateOidPrimitiveIssues(value, path, inferResourceTypeFromPath(path), profileUrl));
          } else {
            const formatIssue = validatePrimitiveStringFormat(value, effectiveType, path, profileUrl, fhirVersion);
            if (formatIssue) {
              issues.push(formatIssue);
            } else {
              const plausibilityIssue = validateDateYearPlausibility(value, effectiveType, path, profileUrl);
              if (plausibilityIssue) {
                issues.push(plausibilityIssue);
              }
            }
          }
        }

        if (typeof value === 'number' && effectiveType === 'decimal') {
          const rawLexeme = sourceRoot !== undefined
            ? resolveNumberSourceAtPath(sourceRoot, path, value)
            : undefined;
          issues.push(...validateDecimalIssues(value, path, profileUrl, rawLexeme, fhirVersion));
        }

        const integerRangeIssue = validateIntegerRange(value, effectiveType, path, profileUrl);
        if (integerRangeIssue) {
          issues.push(integerRangeIssue);
        }

        break;
      }
    }

    // Non-polymorphic slot fallback: the per-type isX() heuristics exist to
    // disambiguate value[x] choice types. When the schema declares exactly
    // one complex type, a plain object should be accepted structurally —
    // field-level validators catch truly wrong shapes (unknown properties,
    // cardinality). This prevents false positives like Patient.example's
    // telecom[0] = {use: "home"} being misreported as HumanName because
    // `use` is a shared field across several FHIR datatypes.
    if (!matchedType && effectiveTypes.length === 1) {
      const typeCode = effectiveTypes[0].code;
      const effectiveType = normalizeFhirType(typeCode) || typeCode;
      const isPlainObject = typeof value === 'object' && value !== null && !Array.isArray(value);
      if (isPlainObject && !PRIMITIVE_TYPE_CODES.has(effectiveType)) {
        matchedType = true;
      }
    }

    // If no type matched, add error
    if (!matchedType) {
      const resourceType = inferResourceTypeFromPath(path);
      // Special case: dateTime/instant without timezone
      const hasDateTimeType = effectiveTypes.some(t => t.code === 'dateTime' || t.code === 'instant');
      if (hasDateTimeType && typeof value === 'string' && value.includes('T') && !/[Z+-]/.test(value.split('T')[1] || '')) {
        issues.push(createValidationIssue({
          code: 'structural-invalid-format',
          path,
          resourceType,
          profile: profileUrl,
          customMessage: 'If a date has a time, it must have a timezone',
          severityOverride: 'error',
          details: buildDateTimeFormatDetails(value, 'dateTime'),
        }));
      } else {
        const typeDescriptions = effectiveTypes.map(t => getTypeDescription(t.code));
        const expectedTypes = typeDescriptions.join(' | ');
        const actualType = getActualFhirType(value);
        const primitiveOnly = effectiveTypes.every(type => {
          const normalized = normalizeFhirType(type.code) || type.code;
          return PRIMITIVE_TYPE_CODES.has(normalized);
        });

        issues.push(createValidationIssue({
          code: primitiveOnly
            ? 'structural-primitive-type-mismatch'
            : 'structural-type-mismatch',
          path,
          resourceType,
          profile: profileUrl,
          messageParams: { element: path, expected: expectedTypes, actual: actualType },
        }));
      }
    }

    // Whitespace-only primitive check moved to
    // StructuralExecutor.validateWhitespaceOnlyPrimitives so it runs
    // in both full-validate and lightweight validateStructure paths.

    return issues;
  }

  /**
   * Check if value matches a FHIR type
   * 
   * Handles type codes from different type systems:
   * - FHIR primitives: 'string', 'integer', 'boolean', etc.
   * - FHIRPath types: 'http://hl7.org/fhirpath/System.String', etc.
   * - Complex types: 'CodeableConcept', 'Reference', etc.
   */
  private matchesType(value: unknown, typeCode: string): boolean {
    const normalizedType = normalizeFhirType(typeCode);
    const effectiveType = normalizedType || typeCode;

    if (isResolvedPrimitiveSidecarValue(value) && PRIMITIVE_TYPE_CODES.has(effectiveType)) {
      const primitiveSidecarType = getResolvedPrimitiveSidecarType(value);
      return primitiveSidecarType ? primitiveSidecarType === effectiveType : true;
    }

    if (isExtensionOnly(value) && !PRIMITIVE_TYPE_CODES.has(effectiveType)) {
      return true;
    }

    const primitiveMatch = matchesPrimitiveType(value, effectiveType);
    if (primitiveMatch !== null) {
      return primitiveMatch;
    }

    return matchesComplexType(value, effectiveType);
  }

}

function inferResourceTypeFromPath(path: string): string {
  return normalizeResourceType('Unknown', path);
}

function narrowTypesForConcreteChoicePath(types: ElementType[], path: string): ElementType[] {
  if (!types || types.length <= 1) return types;
  const lastSegment = path.split('.').pop()?.replace(/\[\d+\]$/, '');
  if (!lastSegment || lastSegment.endsWith('[x]')) return types;

  const matched = types
    .map(type => ({ type, suffix: choiceSuffixForType(type.code) }))
    .filter(({ suffix }) =>
      Boolean(suffix) && lastSegment.length > suffix!.length && lastSegment.endsWith(suffix!)
    )
    .sort((left, right) => right.suffix!.length - left.suffix!.length)[0]?.type;

  return matched ? [matched] : types;
}

function choiceSuffixForType(typeCode: string): string | null {
  const effectiveType = normalizeFhirType(typeCode) || typeCode;
  if (!effectiveType) return null;
  if (effectiveType === 'SimpleQuantity') return 'Quantity';
  return effectiveType.charAt(0).toUpperCase() + effectiveType.slice(1);
}
