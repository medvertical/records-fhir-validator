import type { ValidationCode } from './codes/index.js';

export function interpolateMessageTemplate(
  template: string,
  params: Record<string, unknown>,
): string {
  const supplied = new Map<string, string>();
  for (const [key, value] of Object.entries(params)) {
    supplied.set(`{${key}}`, String(value ?? ''));
  }
  const cleanedTemplate = stripUnfilledTemplatePlaceholders(template, supplied);
  if (supplied.size === 0) return cleanedTemplate;

  const pattern = new RegExp([...supplied.keys()].map(escapeRegExp).join('|'), 'g');
  return cleanedTemplate.replace(pattern, match => supplied.get(match) ?? match);
}

/**
 * Drop placeholders no caller supplied before substituting parameter values, so
 * braces inside parameter values (e.g. UCUM annotations like `mm[Hg]{hg}`) are
 * never misread as template syntax or truncated.
 */
function stripUnfilledTemplatePlaceholders(
  template: string,
  supplied: ReadonlyMap<string, string>,
): string {
  const masked = template.replace(PLACEHOLDER_GLOBAL, match =>
    supplied.has(match) ? '_'.repeat(match.length) : match);
  if (!PLACEHOLDER.test(masked)) return template;

  const clauseMatch = DETAIL_CLAUSE_WITH_PLACEHOLDER.exec(masked);
  const withoutDetailClause = clauseMatch ? template.slice(0, clauseMatch.index) : template;
  const cleaned = withoutDetailClause
    .replace(PLACEHOLDER_GLOBAL, match => supplied.has(match) ? match : '')
    .replace(/\s{2,}/gu, ' ')
    .replace(/\s+([,.;:])/gu, '$1')
    .replace(/[\s,;:-]+$/u, '')
    .trim();

  return cleaned.length > 0 ? cleaned : template;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** A trailing detail clause, introduced by ":" or " - ", that still holds a placeholder. */
const DETAIL_CLAUSE_WITH_PLACEHOLDER = /(?::|\s-)\s[^:]*\{[A-Za-z_]\w*\}.*$/u;
const PLACEHOLDER = /\{[A-Za-z_]\w*\}/u;
const PLACEHOLDER_GLOBAL = /\{[A-Za-z_]\w*\}/gu;

/**
 * Validation Message Catalog
 *
 * Central registry of all validation message codes with metadata.
 * 
 * REFACTORED: This file now re-exports from the modular codes/ directory.
 * The codes are organized by aspect for better maintainability.
 * 
 * @see ./codes/index.ts for the implementation
 */

// Re-export types
export type {
    ValidationCodeMetadata,
    ValidationCode,
    TerminologyCode,
    MetadataCode,
    ReferenceCode,
    StructuralCode,
    ProfileCode,
    BusinessRuleCode,
} from './codes/index.js';

// Re-export values
export {
    // Unified registry
    ValidationCodes,

    // Aspect-specific codes
    TerminologyCodes,
    MetadataCodes,
    ReferenceCodes,
    StructuralCodes,
    ProfileCodes,
    BusinessRuleCodes,

    // Utility functions
    resolveCode,
    getCodeMetadata,
    isKnownCode,
} from './codes/index.js';

export const MessageTemplates: Partial<Record<ValidationCode, string>> = {
    'narrative-textlink-target-unverified':
        'The textLink data target could not be verified with the available resource context',
    'terminology-binding-required':
        "Code '{code}' from system '{system}' is not in value set '{valueSet}' (binding strength: required)",
    'terminology-binding-extensible':
        "Code '{code}' from system '{system}' is not in value set '{valueSet}' (binding strength: extensible)",
    'terminology-binding-preferred':
        "Code '{code}' from system '{system}' is not in value set '{valueSet}' (binding strength: preferred)",
    'terminology-binding-example':
        "Code '{code}' from system '{system}' is not in value set '{valueSet}' (binding strength: example)",
    'terminology-valueset-version-unresolved':
        "ValueSet '{valueSet}' not found",
    'terminology-system-undetermined':
        "The System URI could not be determined for the code '{code}' in the ValueSet '{valueSet}'",
    'terminology-binding-required-code':
        "Code '{code}' is not in value set '{valueSet}' (binding strength: required)",
    'terminology-binding-extensible-no-code':
        "No code provided, and a code should be provided from the value set {valueSet}",
    'terminology-binding-extensible-code':
        "Code '{code}' is not in value set '{valueSet}' (binding strength: extensible)",
    'terminology-binding-preferred-code':
        "Code '{code}' is not in value set '{valueSet}' (binding strength: preferred)",
    'terminology-binding-example-code':
        "Code '{code}' is not in value set '{valueSet}' (binding strength: example)",
    'terminology-binding-missing':
        "Required binding is missing a value at {path}",
    'terminology-valueset-error':
        "ValueSet validation failed: {error}",
    'terminology-binding-unverified':
        "Code '{code}' could not be verified against value set '{valueSet}' (binding strength: {strength}); no local expansion and no terminology server confirmation available",
    'terminology-server-failure':
        "Code '{code}' could not be checked against value set '{valueSet}' (binding strength: {strength}); no local expansion and the terminology servers did not answer",
    'terminology-valueset-unavailable':
        "Value set '{valueSet}' could not be resolved; validation of the {strength} binding is incomplete",
    'terminology-snomed-syntax-unverified':
        'SNOMED CT expression syntax could not be fully checked because the {syntaxLimitReason} was reached; syntax validation is incomplete.',

    'metadata-version-id-invalid-type': "versionId must be a string",
    'metadata-version-id-empty': "versionId cannot be empty",
    'metadata-version-id-invalid-format': "versionId does not match FHIR id type pattern: {value}",
    'metadata-version-id-timestamp-pattern': "versionId appears to be a timestamp: {value}",
    'metadata-version-id-non-positive': "versionId should be a positive number: {value}",
    'metadata-version-id-special-chars-only': "versionId should not consist only of special characters: {value}",
    'metadata-version-id-etag-format': "versionId appears to be in ETag format: {value}",
    'metadata-version-id-same-as-id': "versionId matches resource.id; this is an informational metadata heuristic",
    'metadata-version-id-very-high': "versionId is unusually high: {value}",
    'metadata-version-id-validation-error': "versionId validation failed: {error}",

    'metadata-last-updated-invalid-type': "lastUpdated must be a string",
    'metadata-last-updated-missing-timezone': "lastUpdated is missing timezone indicator",
    'metadata-last-updated-invalid-format': "lastUpdated does not match instant format: {value}",
    'metadata-last-updated-non-utc': "lastUpdated uses non-UTC timezone: {value}",
    'metadata-last-updated-missing-seconds': "lastUpdated is missing seconds precision",
    'metadata-last-updated-future': "lastUpdated is in the future: {value}",
    'metadata-last-updated-old': "lastUpdated is very old (before {threshold}): {value}",
    'metadata-last-updated-unix-epoch': "lastUpdated is near Unix epoch: {value}",
    'metadata-last-updated-at-midnight': "lastUpdated is exactly at midnight (possibly truncated): {value}",
    'metadata-last-updated-validation-error': "lastUpdated validation failed: {error}",
    'metadata-chronological-order-violation': "Timestamps are not in chronological order",
    'metadata-identical-timestamps': "Multiple timestamps have identical values",

    'metadata-tag-invalid-array':
        "meta.tag must be an array",
    'metadata-tag-invalid-object':
        "Tag at index {index} must be an object",
    'metadata-tag-missing-system-code':
        "Tag at index {index} should have system and/or code",
    'metadata-tag-missing-code':
        "Tag at index {index} should have a code",
    'metadata-tag-invalid-system-type':
        "Tag system must be a string at index {index}",
    'metadata-tag-invalid-system-uri':
        "Tag system is not a valid URI: {system}",
    'metadata-tag-invalid-code-type':
        "Tag code must be a string at index {index}",
    'metadata-tag-invalid-display-type':
        "Tag display must be a string at index {index}",
    'metadata-tag-code-without-system':
        "Tag has code without system at index {index}",
    'metadata-tag-duplicate':
        "Tag at index {index} is duplicated at index {duplicateIndex}",
    'metadata-tag-short-display':
        "Tag display is very short at index {index}: \"{display}\"",
    'metadata-tag-code-as-display':
        "Tag display appears to be same as code at index {index}",
    'metadata-tag-long-display':
        "Tag display is very long at index {index}: {length} characters",

    'metadata-security-invalid-array':
        "meta.security must be an array",
    'metadata-security-invalid-object':
        "Security label at index {index} must be an object",
    'metadata-security-missing-system':
        "Security label at index {index} is missing system",
    'metadata-security-missing-code':
        "Security label at index {index} is missing code",
    'metadata-security-invalid-system':
        "Security system is not a valid URI at index {index}: {system}",
    'metadata-security-invalid-code-type':
        "Security code must be a string at index {index}",
    'metadata-security-invalid-display-type':
        "Security display must be a string at index {index}",
    'metadata-security-duplicate':
        "Security label at index {index} is duplicated",
    'metadata-security-missing-display':
        "Security label at index {index} is missing display",
    'metadata-security-unknown-code':
        "Unknown security code: {code}",
    'metadata-security-unknown-system':
        "Unknown security system: {system}",

    'metadata-source-invalid-type':
        "source must be a string",
    'metadata-source-empty':
        "source cannot be empty",
    'metadata-source-too-long':
        "source is longer than recommended: {length} characters",
    'metadata-source-invalid-format':
        "source is not a valid URI: {value}",
    'metadata-source-localhost':
        "source references localhost: {value}",
    'metadata-source-looks-like-reference':
        "source looks like a FHIR reference: {value}",
    'metadata-source-relative-uri':
        "source is a relative URI: {value}",
    'metadata-source-validation-error':
        "source validation failed: {error}",

    'metadata-profile-invalid-array':
        "meta.profile must be an array",
    'metadata-profile-invalid-type':
        "Profile entry at index {index} must be a string",
    'metadata-profile-invalid-url':
        "Profile URL is not valid: {url}",
    'metadata-profile-resource-type-mismatch':
        "Profile {profile} does not match resource type {resourceType}",
    'metadata-profile-duplicate':
        "Profile is declared multiple times: {profile}",
    'metadata-profile-not-accessible':
        "Profile is not accessible: {profile}",
    'metadata-profile-wrong-resource-type':
        "Profile is for wrong resource type (expected {expected}, got {actual})",

    'metadata-missing-meta':
        "Resource is missing meta element",
    'metadata-invalid-meta-type':
        "meta must be an object",

    'reference-without-display':
        "A Reference without an actual reference or identifier should have a display",
    'reference-empty':
        "Reference is empty",
    'reference-invalid-contained':
        "Invalid contained reference format: {reference}",
    'reference-invalid-url':
        "Invalid reference URL: {reference}",
    'reference-invalid-format':
        "Invalid reference format: {reference}",
    'reference-type-mismatch':
        "Reference type '{actual}' does not match allowed types: {allowed}",
    'reference-type-unknown':
        "Unknown reference type: {type}",
    'reference-contained-not-found':
        "Contained reference not found: {reference}",
    'reference-contained-type-mismatch':
        "Contained reference type mismatch: expected {expected}, got {actual}",
    'reference-contained-type-unknown':
        "Unknown contained reference type: {type}",
    'reference-not-found':
        "Referenced resource not found: {reference}",
    'reference-validation-error':
        "Reference validation failed: {error}",

    'reference-bundle-unresolved':
        "Unresolved bundle reference: {reference}",
    'reference-parameters-unresolved':
        "Unable to resolve resource with reference '{reference}'",
    'reference-bundle-duplicate-fullurl':
        "Duplicate fullUrl in bundle: {fullUrl}",
    'reference-bundle-fullurl-mismatch':
        "Bundle fullUrl does not match resource: {fullUrl}",
    'reference-bundle-missing-type':
        "Bundle is missing type",
    'reference-bundle-missing-entries':
        "Bundle is missing entries",
    'reference-bundle-invalid-entries':
        "Bundle entries are invalid",
    'reference-bundle-entry-missing-request':
        "Bundle entry at index {index} is missing request",
    'reference-bundle-request-missing-method':
        "Bundle request at index {index} is missing method",
    'reference-bundle-request-missing-url':
        "Bundle request at index {index} is missing url",

    'structural-required-element-missing':
        "Required element {element} is missing",
    'structural-resource-type-mismatch':
        "Resource type {actual} does not match expected {expected}",
    'structural-missing-resource-type':
        "Resource is missing resourceType",
    'structural-invalid-json':
        "Invalid JSON: {error}",
    'structural-cardinality-violation':
        "Cardinality violated for {element}: expected {expected}, found {actual}",
    'structural-type-mismatch':
        "Type mismatch for {element}: expected {expected}, found {actual}",
    'structural-primitive-type-mismatch':
        "Primitive type mismatch for {element}: expected {expected}, found {actual}",
    'structural-validation-error':
        "Structural validation failed: {error}",
    'structural-hapi-error':
        "HAPI validation error: {message}",
    'structural-cardinality-min':
        "Element {element} has too few values: expected at least {min}, found {actual}",
    'structural-cardinality-max':
        "Element {element} has too many values: expected at most {max}, found {actual}",

    'profile-constraint-violation':
        "Constraint '{key}' violated: {message}",
    'profile-fixed-value-mismatch':
        "Element {path} must match the fixed profile value {expected}; found {actual}",
    'profile-primitive-value-required':
        "Element {path} requires a primitive value; an extension-only representation is not allowed",
    'profile-primitive-value-alternative-required':
        "Element {path} has no primitive value and must use one of these replacement extensions: {alternatives}",
    'profile-slice-min-cardinality':
        "Slice '{slice}' minimum cardinality not met: expected at least {min}, found {actual}",
    'profile-slice-max-cardinality':
        "Slice '{slice}' maximum cardinality exceeded: expected at most {max}, found {actual}",
    'profile-slice-open-unmatched':
        "This element does not match any known slice defined in the profile {profile}",
    'profile-slice-closed-unmatched':
        "Element does not match any slice in closed slicing: {path}",
    'profile-slice-ordering-violation':
        "Slice ordering violated at {path}",
    'profile-reference-unavailable': 'A required profile dependency could not be verified',
    'profile-conformance-incomplete':
        'Profile conformance validation could not be completed.',
    'profile-slice-validation-incomplete':
        'Slice validation is incomplete',
    'profile-slice-validation-error':
        "Slice validation failed: {error}",
    'profile-extension-invalid':
        "Invalid extension: {url}",
    'profile-extension-url-missing':
        "Extension is missing required url property",
    'profile-extension-url-not-absolute':
        "Extension.url must be an absolute URL (got '{url}')",
    'profile-extension-url-version-invalid':
        "Extension url '{url}' is not valid (invalid Version '{version}')",
    'profile-extension-not-found':
        "The extension {url} could not be found so is not allowed here; verify its StructureDefinition or package availability",
    'profile-extension-definition-unavailable':
        "The definition of {extensionType} '{url}' could not be loaded; its value type, context, and constraints were not validated.",
    'profile-extension-not-in-profile':
        "Extension '{url}' is not defined in the profile",
    'profile-extension-modifier-mismatch':
        "The Extension '{url}' must not be used as a modifierExtension (it's a regular extension)",
    'profile-extension-no-value':
        "Extension '{url}' must have either a value or nested extensions",
    'profile-extension-value-and-nested':
        "Extension '{url}' cannot have both a value and nested extensions",
    'profile-extension-invalid-value-type':
        "Extension '{url}' has invalid value type {valueType}, allowed types: {allowedTypes}",
    'profile-extension-missing-value':
        "Extension '{url}' is missing required value at {requiredPath}",
    'profile-extension-min-cardinality':
        "Extension '{url}' requires at least {min} instance(s), found {found}",
    'profile-extension-max-cardinality':
        "Extension '{url}' allows at most {max} instance(s), found {found}",
    'profile-extension-validation-error':
        "Extension validation failed: {error}",
    'profile-extension-missing':
        "Required extension is missing: {url}",
    'profile-slicing-violation':
        "Slicing constraint violated at {path}",
    'profile-mustsupport-missing':
        "MustSupport element is not populated; verify support or availability when applicable: {element}",
    'profile-validation-error':
        "Profile validation failed: {error}",
    'profile-not-found':
        "Profile could not be loaded: {profile}",
    'profile-downloading':
        "Downloading profile: {profile}",
    'profile-download-failed':
        "Profile download failed: {profile}",
    'profile-load-error':
        "Profile could not be loaded: {profile}",

    'business-rule-violation':
        "Business rule violated: {message}",
    'business-value-out-of-range':
        "Value is out of acceptable range ({min}-{max})",
    'business-negative-value':
        "Value should not be negative",
    'business-invalid-effective-date':
        "Invalid effective date format",
    'business-future-effective-date':
        "Effective date is in the future",
    'business-final-status-no-value':
        "Final status requires a value",
    'business-invalid-onset-date':
        "Invalid onset date format",
    'business-future-onset-date':
        "Onset date is in the future",
    'business-invalid-birth-date':
        "Invalid birth date format",
    'business-future-birth-date':
        "Birth date is in the future",
    'business-unreasonable-age':
        "Age is unreasonable: {age} years",
    'business-invalid-period-start':
        "Invalid period start date format",
    'business-invalid-period-end':
        "Invalid period end date format",
    'business-end-before-start':
        "Period end date precedes period start date",
    'business-finished-status-no-end':
        "Finished status but no end date provided",
    'business-validation-error':
        "Business rule validation failed: {error}",

    'validation-error':
        "Validation error: {message}",
};

function ownTemplate(
  table: Partial<Record<ValidationCode, string>>,
  code: string,
): string | undefined {
  return Object.hasOwn(table, code) ? table[code as ValidationCode] : undefined;
}

export function formatMessage(
  code: string,
  params: Record<string, unknown> = {},
): string {
  const template = ownTemplate(MessageTemplates, code);
  if (!template) return params.message ? String(params.message) : `Validation issue: ${code}`;
  return interpolateMessageTemplate(template, params);
}

export const HumanReadableTemplates: Partial<Record<ValidationCode, string>> = {};

export function getHumanReadableMessage(
  code: string,
  params: Record<string, unknown> = {},
): string {
  const template = ownTemplate(HumanReadableTemplates, code)
    ?? ownTemplate(MessageTemplates, code);
  return template ? interpolateMessageTemplate(template, params) : formatMessage(code, params);
}
