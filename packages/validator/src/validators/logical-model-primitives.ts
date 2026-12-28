import type { ValidationIssue, ValidationSeverity } from '@records-fhir/validation-types';
import type { ElementDefinition, FhirVersionFamily } from '../core/structure-definition-types.js';
import { createValidationIssue } from '../issues/index.js';
import {
  describeFixedValueMismatches,
  describePatternMismatch,
  extractFixedConstraint,
  extractMaxValue,
  extractMinLength,
  extractMinValue,
  extractPatternValue,
  hasRequiredBindingValue,
} from './deep-profile-constraint-utils.js';
import {
  isPlainObject,
  LOGICAL_PRIMITIVE_TYPES,
  normalizeLogicalTypeCode,
  type LogicalModelValidationOptions,
} from './logical-model-types.js';
import {
  isWhitespaceOnlyString,
  validateOidPrimitiveIssues,
  validatePrimitiveStringFormat,
} from './primitive-string-format-validator.js';
import { matchesPattern, valueMatchesFixedConstraint } from './slice-utils.js';
import { validateDecimalIssues } from './terminology-server-capabilities-probe.js';
import { validateUriFormat } from './uri-format-validator.js';

const INT32_MIN = -2_147_483_648;
const INT32_MAX = 2_147_483_647;
const XML_INTEGER_RE = /^-?(?:0|[1-9]\d*)$/;
const XML_DECIMAL_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

export function isFhirPrimitiveType(typeCode: string): boolean {
  return LOGICAL_PRIMITIVE_TYPES.has(normalizeLogicalTypeCode(typeCode));
}

export function validateLogicalPrimitiveValue(
  value: unknown,
  rawTypeCode: string,
  elementDef: ElementDefinition,
  path: string,
  rootType: string,
  profileUrl: string,
  fhirVersion: FhirVersionFamily,
  isXmlInput: boolean,
): ValidationIssue[] {
  const typeCode = normalizeLogicalTypeCode(rawTypeCode);
  const issues: ValidationIssue[] = [];

  if (value === null || value === undefined) {
    return issues;
  }

  const coerced = isXmlInput ? coerceXmlPrimitive(value, typeCode) : value;

  if (typeCode === 'boolean') {
    if (typeof coerced !== 'boolean') {
      issues.push(primitiveTypeError(path, rootType, profileUrl, 'boolean', value));
    }
    return issues;
  }

  if (typeCode === 'integer' || typeCode === 'positiveInt' || typeCode === 'unsignedInt') {
    if (typeof coerced !== 'number' || !Number.isInteger(coerced)) {
      issues.push(primitiveTypeError(path, rootType, profileUrl, typeCode, value));
      return issues;
    }
    if (coerced < INT32_MIN || coerced > INT32_MAX) {
      issues.push(createValidationIssue({
        code: 'logical-model-primitive-range',
        path,
        resourceType: rootType,
        profile: profileUrl,
        aspectOverride: 'structural',
        severityOverride: 'error',
        customMessage: `Value ${coerced} is out of 32-bit integer range for ${typeCode}`,
      }));
    } else if (typeCode === 'positiveInt' && coerced < 1) {
      issues.push(createValidationIssue({
        code: 'logical-model-primitive-range',
        path,
        resourceType: rootType,
        profile: profileUrl,
        aspectOverride: 'structural',
        severityOverride: 'error',
        customMessage: `Value ${coerced} must be a positive integer (>= 1)`,
      }));
    } else if (typeCode === 'unsignedInt' && coerced < 0) {
      issues.push(createValidationIssue({
        code: 'logical-model-primitive-range',
        path,
        resourceType: rootType,
        profile: profileUrl,
        aspectOverride: 'structural',
        severityOverride: 'error',
        customMessage: `Value ${coerced} must be an unsigned integer (>= 0)`,
      }));
    }
    issues.push(...validateNumericBounds(coerced, elementDef, path, rootType, profileUrl));
    return issues;
  }

  if (typeCode === 'decimal') {
    if (typeof coerced !== 'number' || !Number.isFinite(coerced)) {
      issues.push(primitiveTypeError(path, rootType, profileUrl, 'decimal', value));
      return issues;
    }
    issues.push(...validateDecimalIssues(coerced, path, profileUrl, undefined, fhirVersion));
    issues.push(...validateNumericBounds(coerced, elementDef, path, rootType, profileUrl));
    return issues;
  }

  if (typeCode === 'integer64') {
    const valid = (typeof coerced === 'string' && XML_INTEGER_RE.test(coerced))
      || (typeof coerced === 'number' && Number.isInteger(coerced));
    if (!valid) {
      issues.push(primitiveTypeError(path, rootType, profileUrl, 'integer64', value));
    }
    return issues;
  }

  if (typeof coerced !== 'string') {
    issues.push(primitiveTypeError(path, rootType, profileUrl, typeCode, value));
    return issues;
  }

  if (coerced.length === 0 || isWhitespaceOnlyString(coerced)) {
    issues.push(createValidationIssue({
      code: 'logical-model-primitive-empty',
      path,
      resourceType: rootType,
      profile: profileUrl,
      aspectOverride: 'structural',
      severityOverride: 'error',
      customMessage: `Primitive ${typeCode} value at ${path} must not be empty or whitespace-only`,
    }));
    return issues;
  }

  if (typeCode === 'oid') {
    issues.push(...validateOidPrimitiveIssues(coerced, path, rootType, profileUrl));
  } else if (typeCode === 'uri' || typeCode === 'url' || typeCode === 'canonical') {
    const uriIssue = validateUriFormat(coerced, path, rootType, profileUrl, typeCode);
    if (uriIssue) issues.push(uriIssue);
  } else {
    const formatIssue = validatePrimitiveStringFormat(coerced, typeCode, path, profileUrl, fhirVersion);
    if (formatIssue) issues.push({ ...formatIssue, resourceType: rootType });
  }

  issues.push(...validateStringLengthBounds(coerced, elementDef, path, rootType, profileUrl));
  return issues;
}

export function validateLogicalFixedAndPattern(
  value: unknown,
  elementDef: ElementDefinition,
  path: string,
  rootType: string,
  profileUrl: string,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const fixedConstraint = extractFixedConstraint(elementDef);
  if (fixedConstraint && fixedConstraint.value !== undefined && value !== undefined) {
    if (!valueMatchesFixedConstraint(value, fixedConstraint.value, fixedConstraint.key)) {
      for (const mismatch of describeFixedValueMismatches(value, fixedConstraint.value)) {
        const issuePath = mismatch.relativePath ? `${path}.${mismatch.relativePath}` : path;
        issues.push(createValidationIssue({
          code: 'profile-fixed-value-mismatch',
          path: issuePath,
          resourceType: rootType,
          profile: profileUrl,
          aspectOverride: 'profile',
          severityOverride: 'error',
          customMessage: `Value must be exactly '${formatExpectedValue(mismatch.expectedValue)}'`,
          details: {
            expectedValue: mismatch.expectedValue,
            actualValue: mismatch.actualValue,
          },
        }));
      }
    }
  }

  const patternValue = extractPatternValue(elementDef);
  if (patternValue !== undefined && value !== undefined) {
    if (!matchesPattern(value, patternValue)) {
      const mismatch = describePatternMismatch(path, value, patternValue);
      issues.push(createValidationIssue({
        code: 'profile-pattern-mismatch',
        path,
        resourceType: rootType,
        profile: profileUrl,
        aspectOverride: 'profile',
        severityOverride: 'error',
        customMessage: mismatch.message,
        details: mismatch.details,
      }));
    }
  }

  return issues;
}

export async function validateLogicalBinding(
  value: unknown,
  elementDef: ElementDefinition,
  path: string,
  rootType: string,
  profileUrl: string,
  options: LogicalModelValidationOptions,
): Promise<ValidationIssue[]> {
  const binding = elementDef.binding;
  if (!binding || !binding.valueSet || value === undefined || value === null) {
    return [];
  }
  const strength = binding.strength;
  if (strength !== 'required' && strength !== 'extensible' && strength !== 'preferred') {
    return [];
  }

  if (strength === 'required' && !Array.isArray(value) && !hasRequiredBindingValue(value)) {
    return [createValidationIssue({
      code: 'terminology-binding-violation',
      path,
      resourceType: rootType,
      profile: profileUrl,
      aspectOverride: 'terminology',
      severityOverride: 'error',
      customMessage: `Value at ${path} does not provide a code for required binding to ${binding.valueSet}`,
      details: { valueSet: binding.valueSet, strength },
    })];
  }

  const fhirVersion = options.fhirVersion ?? 'R4';
  if (options.valuesetValidator) {
    const bindingIssues = await options.valuesetValidator.validateBinding(value, binding, path, {
      fhirVersion,
      profileUrl,
    });
    return bindingIssues.map(issue => ({
      ...issue,
      resourceType: rootType,
      profile: issue.profile ?? profileUrl,
    }));
  }

  const localValueSet = findSupportingValueSet(binding.valueSet, options);
  if (!localValueSet) return [];

  return validateAgainstLocalValueSet(value, localValueSet, binding.valueSet, strength, path, rootType, profileUrl);
}

export function validateLogicalPrimitiveShadow(
  shadow: unknown,
  path: string,
  rootType: string,
  profileUrl: string,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const items = Array.isArray(shadow) ? shadow : [shadow];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item === null || item === undefined) continue;
    const itemPath = Array.isArray(shadow) ? `${path}[${i}]` : path;
    if (!isPlainObject(item)) {
      issues.push(createValidationIssue({
        code: 'logical-model-invalid-primitive-shadow',
        path: itemPath,
        resourceType: rootType,
        profile: profileUrl,
        aspectOverride: 'structural',
        severityOverride: 'error',
        customMessage: `Primitive extension sidecar at ${itemPath} must be an object or null`,
      }));
      continue;
    }
    for (const key of Object.keys(item)) {
      if (key !== 'id' && key !== 'extension') {
        issues.push(createValidationIssue({
          code: 'logical-model-unknown-element',
          path: `${itemPath}.${key}`,
          resourceType: rootType,
          profile: profileUrl,
          aspectOverride: 'structural',
          severityOverride: 'error',
          customMessage: `Unknown property '${key}' on primitive extension sidecar at ${itemPath}`,
        }));
      }
    }
  }
  return issues;
}

function coerceXmlPrimitive(value: unknown, typeCode: string): unknown {
  if (typeof value !== 'string') return value;
  if (typeCode === 'boolean') {
    if (value === 'true') return true;
    if (value === 'false') return false;
    return value;
  }
  if (typeCode === 'integer' || typeCode === 'positiveInt' || typeCode === 'unsignedInt') {
    if (XML_INTEGER_RE.test(value)) {
      const parsed = Number(value);
      if (Number.isSafeInteger(parsed)) return parsed;
    }
    return value;
  }
  if (typeCode === 'decimal') {
    if (XML_DECIMAL_RE.test(value)) {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) return parsed;
    }
    return value;
  }
  return value;
}

function primitiveTypeError(
  path: string,
  rootType: string,
  profileUrl: string,
  expectedType: string,
  value: unknown,
): ValidationIssue {
  const actualType = Array.isArray(value) ? 'array' : typeof value;
  return createValidationIssue({
    code: 'logical-model-primitive-type',
    path,
    resourceType: rootType,
    profile: profileUrl,
    aspectOverride: 'structural',
    severityOverride: 'error',
    customMessage: `Expected FHIR primitive '${expectedType}' at ${path}, got ${actualType}`,
    details: { expectedType, actualType },
  });
}

function validateNumericBounds(
  value: number,
  elementDef: ElementDefinition,
  path: string,
  rootType: string,
  profileUrl: string,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const minVal = extractMinValue(elementDef);
  if (minVal !== undefined && value < minVal) {
    issues.push(createValidationIssue({
      code: 'logical-model-primitive-range',
      path,
      resourceType: rootType,
      profile: profileUrl,
      aspectOverride: 'profile',
      severityOverride: 'error',
      customMessage: `Value ${value} is less than minimum allowed value ${minVal}`,
      details: { minValue: minVal, actualValue: value },
    }));
  }
  const maxVal = extractMaxValue(elementDef);
  if (maxVal !== undefined && value > maxVal) {
    issues.push(createValidationIssue({
      code: 'logical-model-primitive-range',
      path,
      resourceType: rootType,
      profile: profileUrl,
      aspectOverride: 'profile',
      severityOverride: 'error',
      customMessage: `Value ${value} exceeds maximum allowed value ${maxVal}`,
      details: { maxValue: maxVal, actualValue: value },
    }));
  }
  return issues;
}

function validateStringLengthBounds(
  value: string,
  elementDef: ElementDefinition,
  path: string,
  rootType: string,
  profileUrl: string,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const minLength = extractMinLength(elementDef);
  if (minLength !== undefined && value.length < minLength) {
    issues.push(createValidationIssue({
      code: 'profile-min-length-violation',
      path,
      resourceType: rootType,
      profile: profileUrl,
      aspectOverride: 'profile',
      severityOverride: 'error',
      customMessage: `Value length ${value.length} is shorter than minimum length ${minLength}`,
    }));
  }
  if (typeof elementDef.maxLength === 'number' && value.length > elementDef.maxLength) {
    issues.push(createValidationIssue({
      code: 'profile-max-length-exceeded',
      path,
      resourceType: rootType,
      profile: profileUrl,
      aspectOverride: 'profile',
      severityOverride: 'error',
      customMessage: `String length ${value.length} exceeds maximum ${elementDef.maxLength}`,
    }));
  }
  return issues;
}

function formatExpectedValue(value: unknown): string {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return JSON.stringify(value);
}

function findSupportingValueSet(
  valueSetUrl: string,
  options: LogicalModelValidationOptions,
): Record<string, unknown> | undefined {
  const all = options.supportingResources?.getAll('ValueSet') ?? [];
  const [canonical, version] = valueSetUrl.split('|');
  return all.find(vs =>
    isPlainObject(vs)
    && vs.url === canonical
    && (!version || vs.version === version),
  );
}

function extractCodesFromValueSet(vs: Record<string, unknown>): Array<{ system?: string; code: string }> {
  const codes: Array<{ system?: string; code: string }> = [];
  const expansion = isPlainObject(vs.expansion) ? vs.expansion : undefined;
  if (expansion && Array.isArray(expansion.contains)) {
    collectExpansionCodes(expansion.contains, codes);
  }
  const compose = isPlainObject(vs.compose) ? vs.compose : undefined;
  if (compose && Array.isArray(compose.include)) {
    for (const include of compose.include) {
      if (!isPlainObject(include) || !Array.isArray(include.concept)) continue;
      const system = typeof include.system === 'string' ? include.system : undefined;
      for (const concept of include.concept) {
        if (isPlainObject(concept) && typeof concept.code === 'string') {
          codes.push({ system, code: concept.code });
        }
      }
    }
  }
  return codes;
}

function collectExpansionCodes(
  entries: unknown[],
  out: Array<{ system?: string; code: string }>,
  depth = 0,
): void {
  if (depth > 16) return;
  for (const entry of entries) {
    if (!isPlainObject(entry)) continue;
    if (typeof entry.code === 'string') {
      out.push({
        system: typeof entry.system === 'string' ? entry.system : undefined,
        code: entry.code,
      });
    }
    if (Array.isArray(entry.contains)) {
      collectExpansionCodes(entry.contains, out, depth + 1);
    }
  }
}

function validateAgainstLocalValueSet(
  value: unknown,
  vs: Record<string, unknown>,
  valueSetUrl: string,
  strength: 'required' | 'extensible' | 'preferred',
  path: string,
  rootType: string,
  profileUrl: string,
): ValidationIssue[] {
  const allowed = extractCodesFromValueSet(vs);
  if (allowed.length === 0) return [];

  const codings = extractInstanceCodings(value);
  if (codings.length === 0) return [];

  const anyValid = codings.some(coding =>
    allowed.some(entry =>
      entry.code === coding.code && (!coding.system || !entry.system || entry.system === coding.system),
    ),
  );
  if (anyValid) return [];

  const severity: ValidationSeverity = strength === 'required'
    ? 'error'
    : strength === 'extensible'
      ? 'warning'
      : 'information';
  const rendered = codings.map(c => (c.system ? `${c.system}#${c.code}` : c.code)).join(', ');
  return [createValidationIssue({
    code: 'terminology-binding-violation',
    path,
    resourceType: rootType,
    profile: profileUrl,
    aspectOverride: 'terminology',
    severityOverride: severity,
    customMessage: `Code '${rendered}' is not in ValueSet '${valueSetUrl}' (binding strength: ${strength})`,
    details: { valueSet: valueSetUrl, strength, codes: codings },
  })];
}

function extractInstanceCodings(value: unknown): Array<{ system?: string; code: string }> {
  if (typeof value === 'string') return [{ code: value }];
  if (!isPlainObject(value)) return [];
  if (Array.isArray(value.coding)) {
    const out: Array<{ system?: string; code: string }> = [];
    for (const entry of value.coding) {
      if (isPlainObject(entry) && typeof entry.code === 'string') {
        out.push({
          system: typeof entry.system === 'string' ? entry.system : undefined,
          code: entry.code,
        });
      }
    }
    return out;
  }
  if (typeof value.code === 'string') {
    return [{
      system: typeof value.system === 'string' ? value.system : undefined,
      code: value.code,
    }];
  }
  return [];
}
