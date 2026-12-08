import type { ValidationIssue } from '@records-fhir/validation-types';
import { createValidationIssue } from '../issues/index.js';
import { KNOWN_FHIR_RESOURCE_TYPES } from '../reference/reference-resource-types.js';

const REFERENCE_RESOURCE_EXT_URL = 'http://hl7.org/fhir/StructureDefinition/questionnaire-referenceResource';
const LOWERCASE_UUID_RE = /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Validate a QuestionnaireResponse `valueReference` answer against URL syntax,
 * valid FHIR resource types, and `questionnaire-referenceResource` constraints.
 */
export function validateQuestionnaireReferenceAnswer(
  reference: Record<string, unknown>,
  extensions: Array<Record<string, unknown>> | undefined,
  answerPath: string,
): ValidationIssue[] {
  const ref = typeof reference.reference === 'string' ? reference.reference : undefined;
  if (!ref) return [];

  const issues: ValidationIssue[] = [];
  const refPath = `${answerPath}.value.ofType(Reference)`;

  if (ref.startsWith('#') || ref.startsWith('urn:')) {
    return issues;
  }

  const invalidUrl = hasInvalidReferenceUrlSyntax(ref);
  if (invalidUrl) {
    issues.push(createValidationIssue({
      code: 'qr-reference-invalid-url',
      path: refPath,
      resourceType: 'QuestionnaireResponse',
      customMessage: `The reference '${ref}' is not a valid reference`,
      severityOverride: 'error',
    }));
  }

  const extractedType = extractReferenceResourceType(ref);
  if (!extractedType) return issues;

  if (!KNOWN_FHIR_RESOURCE_TYPES.has(extractedType)) {
    issues.push(createValidationIssue({
      code: 'qr-reference-invalid-type',
      path: refPath,
      resourceType: 'QuestionnaireResponse',
      customMessage: `The resource type ${extractedType} in the reference ${ref} is not valid`,
      severityOverride: 'error',
    }));
    return issues;
  }

  const allowedTypes = (extensions ?? [])
    .filter(e => e?.url === REFERENCE_RESOURCE_EXT_URL && typeof e.valueCode === 'string')
    .map(e => e.valueCode as string);
  if (allowedTypes.length > 0 && !allowedTypes.includes(extractedType)) {
    issues.push(createValidationIssue({
      code: 'qr-reference-disallowed-type',
      path: refPath,
      resourceType: 'QuestionnaireResponse',
      customMessage:
        `The resource type '${extractedType}' in the reference ${ref} is not allowed ` +
        `(allowed = ${allowedTypes.join(',')})`,
      severityOverride: 'error',
    }));
  }

  return issues;
}

/**
 * Validate a QuestionnaireResponse `valueUri` answer for FHIR URI rules
 * (such as lowercase RFC 4122 format for `urn:uuid:` URIs).
 */
export function validateQuestionnaireUriAnswer(
  uri: string,
  answerPath: string,
): ValidationIssue[] {
  if (!uri.startsWith('urn:uuid:')) return [];
  if (LOWERCASE_UUID_RE.test(uri)) return [];
  return [createValidationIssue({
    code: 'qr-uri-invalid-uuid',
    path: `${answerPath}.value.ofType(uri)`,
    resourceType: 'QuestionnaireResponse',
    customMessage: `UUIDs must be valid and lowercase (${uri.slice('urn:uuid:'.length)})`,
    severityOverride: 'error',
  })];
}

function hasInvalidReferenceUrlSyntax(ref: string): boolean {
  if (/\s/.test(ref)) return true;
  if (ref.includes('://')) {
    try {
      const parsed = new URL(ref);
      return parsed.protocol !== 'http:' && parsed.protocol !== 'https:';
    } catch {
      return true;
    }
  }
  return false;
}

function extractReferenceResourceType(ref: string): string | undefined {
  const withoutFragmentOrQuery = ref.split(/[?#]/, 1)[0];
  let pathPart = withoutFragmentOrQuery;
  const schemeIdx = withoutFragmentOrQuery.indexOf('://');
  if (schemeIdx >= 0) {
    const slashAfterHost = withoutFragmentOrQuery.indexOf('/', schemeIdx + 3);
    if (slashAfterHost < 0) return undefined;
    pathPart = withoutFragmentOrQuery.slice(slashAfterHost + 1);
  }

  const segments = pathPart.split('/').filter(Boolean);
  if (segments.length < 2) return undefined;

  const historyIdx = segments.indexOf('_history');
  const candidateIdx = historyIdx >= 2 ? historyIdx - 2 : segments.length - 2;
  const candidate = segments[candidateIdx];
  return /^[A-Z][A-Za-z0-9]*$/.test(candidate) ? candidate : undefined;
}
