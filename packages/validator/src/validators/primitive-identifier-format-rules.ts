import type { ValidationIssue } from '@records-fhir/validation-types';
import { createValidationIssue } from '../issues/index.js';
import { normalizeResourceType } from '../issues/resource-type-normalizer.js';

const VALID_OID_REGEX = /^urn:oid:[0-2](\.(0|[1-9][0-9]*))+$/;
const VALID_ID_REGEX = /^[A-Za-z0-9\-.]{1,64}$/;
const TOP_LEVEL_RESOURCE_ID_RE = /^[A-Za-z]+\.id$/;
const CONTAINED_RESOURCE_ID_RE = /\.contained\[\d+\](?:\/\*[^*]*\*\/)?\.id$/;

/**
 * Validates FHIR `oid` primitive values (which derive from `uri` and restrict to `urn:oid:<arcs>`).
 */
export function validateOidPrimitiveIssues(
  value: string,
  path: string,
  resourceType: string,
  profileUrl?: string,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];

  if (value.startsWith('oid:')) {
    issues.push(createValidationIssue({
      code: 'structural-invalid-uri',
      path,
      resourceType,
      profile: profileUrl,
      customMessage: 'URI values cannot start with oid:',
      severityOverride: 'error',
    }));
  } else if (/\s/.test(value)) {
    issues.push(createValidationIssue({
      code: 'structural-invalid-uri',
      path,
      resourceType,
      profile: profileUrl,
      customMessage: `URI values cannot have whitespace('${value}')`,
      severityOverride: 'error',
    }));
  }

  if (!value.startsWith('urn:oid:')) {
    issues.push(createValidationIssue({
      code: 'structural-invalid-format',
      path,
      resourceType,
      profile: profileUrl,
      customMessage: 'OIDs must start with urn:oid:',
      severityOverride: 'error',
    }));
  } else if (!VALID_OID_REGEX.test(value)) {
    issues.push(createValidationIssue({
      code: 'structural-invalid-format',
      path,
      resourceType,
      profile: profileUrl,
      customMessage: `OIDs must be valid (${value.slice(8)})`,
      severityOverride: 'error',
    }));
  }

  return issues;
}

/**
 * Validates FHIR `id` primitive values (`[A-Za-z0-9\-.]{1,64}`), skipping Resource.id
 * and contained Resource.id which are already validated by `validateResourceId`.
 */
export function validateIdPrimitiveFormat(
  value: string,
  path: string,
  profileUrl?: string,
): ValidationIssue | null {
  if (TOP_LEVEL_RESOURCE_ID_RE.test(path) || CONTAINED_RESOURCE_ID_RE.test(path)) {
    return null;
  }
  if (VALID_ID_REGEX.test(value)) return null;
  return createValidationIssue({
    code: 'structural-invalid-id',
    path,
    resourceType: normalizeResourceType('Unknown', path),
    profile: profileUrl,
    customMessage: `id value '${value}' is not valid`,
    severityOverride: 'error',
  });
}
