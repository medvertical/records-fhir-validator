import type { ValidationAspect, ValidationSeverity } from '@records-fhir/validation-types';

// ============================================================================
// Code Metadata Type
// ============================================================================

export interface ValidationCodeMetadata {
    aspect: ValidationAspect;
    severity: ValidationSeverity;
    /** Human-readable description of when this code is used */
    description?: string;
}

// Type helper for const code objects
export type CodeRegistry<T extends Record<string, ValidationCodeMetadata>> = T;

export const ProfileCodes = {
    'profile-constraint-violation': {
        aspect: 'profile',
        severity: 'error',
        description: 'Profile constraint violated',
    },
    'profile-fixed-value-mismatch': {
        aspect: 'profile',
        severity: 'error',
        description: 'Element does not match a fixed value declared by the profile',
    },
    'profile-pattern-mismatch': {
        aspect: 'profile',
        severity: 'error',
        description: 'Element does not match a pattern declared by the profile',
    },
    'profile-primitive-value-required': {
        aspect: 'profile',
        severity: 'error',
        description: 'Primitive element requires a value and cannot be extension-only',
    },
    'profile-primitive-value-alternative-required': {
        aspect: 'profile',
        severity: 'error',
        description: 'Extension-only primitive does not use an allowed value alternative',
    },
    'profile-slice-fixed-value-missing': {
        aspect: 'profile',
        severity: 'error',
        description: 'A required fixed-value element is missing from a matched slice',
    },
    'profile-slice-fixed-value-mismatch': {
        aspect: 'profile',
        severity: 'error',
        description: 'A matched slice does not satisfy a fixed value',
    },
    'profile-slice-pattern-mismatch': {
        aspect: 'profile',
        severity: 'error',
        description: 'A matched slice does not satisfy a pattern',
    },
    'profile-slice-ambiguous-match': {
        aspect: 'profile',
        severity: 'error',
        description: 'Element matches more than one slice',
    },
    'profile-slice-min-cardinality': {
        aspect: 'profile',
        severity: 'error',
        description: 'Slice minimum cardinality not met',
    },
    'profile-slice-max-cardinality': {
        aspect: 'profile',
        severity: 'error',
        description: 'Slice maximum cardinality exceeded',
    },
    'profile-slice-closed-unmatched': {
        aspect: 'profile',
        severity: 'error',
        description: 'Unmatched element in closed slicing',
    },
    'profile-slice-open-unmatched': {
        aspect: 'profile',
        severity: 'information',
        description: 'Element matches no defined slice',
    },
    'profile-slice-ordering-violation': {
        aspect: 'profile',
        severity: 'warning',
        description: 'Slice ordering violated',
    },
    'profile-reference-unavailable': {
        aspect: 'profile',
        severity: 'information',
        description: 'A required profile dependency could not be verified',
    },
    'profile-conformance-incomplete': {
        aspect: 'profile',
        severity: 'information',
        description: 'Profile conformance could not be established',
    },
    'profile-slice-validation-incomplete': {
        aspect: 'profile',
        severity: 'warning',
        description: 'Slice validation is incomplete',
    },
    'profile-slice-validation-error': {
        aspect: 'profile',
        severity: 'warning',
        description: 'Slice validation failed',
    },
    'profile-extension-invalid': {
        aspect: 'profile',
        severity: 'error',
        description: 'Invalid extension',
    },
    'profile-extension-url-missing': {
        aspect: 'profile',
        severity: 'error',
        description: 'Extension is missing URL',
    },
    'profile-extension-url-not-absolute': {
        aspect: 'profile',
        severity: 'error',
        description: 'Extension URL must be an absolute URL',
    },
    'profile-extension-url-version-invalid': {
        aspect: 'profile',
        severity: 'error',
        description: 'Cross-version extension URL names a FHIR release without cross-version definitions',
    },
    'profile-extension-not-found': {
        aspect: 'profile',
        severity: 'warning',
        description: 'Extension StructureDefinition could not be resolved',
    },
    'profile-extension-definition-unavailable': {
        aspect: 'profile',
        severity: 'warning',
        description: 'Extension StructureDefinition is not loaded, so value type, context, and constraints were not validated',
    },
    'profile-extension-not-in-profile': {
        aspect: 'profile',
        severity: 'warning',
        description: 'Extension not defined in profile',
    },
    'profile-extension-context-wrong': {
        aspect: 'profile',
        severity: 'error',
        description: 'Extension used outside the contexts its StructureDefinition declares',
    },
    'profile-extension-subextension-invalid': {
        aspect: 'profile',
        severity: 'error',
        description: 'Relative sub-extension url that the complex extension does not define',
    },
    'profile-extension-modifier-mismatch': {
        aspect: 'profile',
        severity: 'error',
        description: 'Extension modifier status does not match its placement (extension vs modifierExtension)',
    },
    'profile-extension-no-value': {
        aspect: 'profile',
        severity: 'error',
        description: 'Extension must have value or nested extensions',
    },
    'profile-extension-value-and-nested': {
        aspect: 'profile',
        severity: 'error',
        description: 'Extension cannot have both value and nested extensions',
    },
    'profile-extension-invalid-value-type': {
        aspect: 'profile',
        severity: 'error',
        description: 'Extension has invalid value type',
    },
    'profile-extension-missing-value': {
        aspect: 'profile',
        severity: 'error',
        description: 'Extension is missing required value',
    },
    'profile-extension-min-cardinality': {
        aspect: 'profile',
        severity: 'error',
        description: 'Extension minimum cardinality not met',
    },
    'profile-extension-max-cardinality': {
        aspect: 'profile',
        severity: 'error',
        description: 'Extension maximum cardinality exceeded',
    },
    'profile-extension-validation-error': {
        aspect: 'profile',
        severity: 'warning',
        description: 'Extension validation failed',
    },
    'profile-extension-missing': {
        aspect: 'profile',
        severity: 'error',
        description: 'Required extension is missing',
    },
    'profile-slicing-violation': {
        aspect: 'profile',
        severity: 'error',
        description: 'Slicing constraint violated',
    },
    'profile-type-profile-choice-unmatched': {
        aspect: 'profile',
        severity: 'error',
        description: 'Complex element does not conform to any allowed type.profile alternative',
    },
    'profile-type-profile-choice-multiple': {
        aspect: 'profile',
        severity: 'warning',
        description: 'Complex element matches more than one allowed type.profile alternative',
    },
    'profile-mustsupport-missing': {
        aspect: 'profile',
        severity: 'warning',
        description: 'MustSupport element is not populated',
    },
    'profile-validation-error': {
        aspect: 'profile',
        severity: 'warning',
        description: 'Profile validation failed',
    },
    'profile-not-found': {
        aspect: 'profile',
        severity: 'info',
        description: 'Profile could not be loaded',
    },
    'profile-canonical-alias': {
        aspect: 'profile',
        severity: 'warning',
        description: 'Declared profile canonical matches no published profile; resolved through a known alias',
    },
    'profile-downloading': {
        aspect: 'profile',
        severity: 'info',
        description: 'Profile is being downloaded',
    },
    'profile-download-failed': {
        aspect: 'profile',
        severity: 'warning',
        description: 'Profile download failed',
    },
    'profile-load-error': {
        aspect: 'profile',
        severity: 'warning',
        description: 'Profile could not be loaded',
    },
} as const satisfies Record<string, ValidationCodeMetadata>;

export type ProfileCode = keyof typeof ProfileCodes;

export const BusinessRuleCodes = {
    'business-rule-violation': {
        aspect: 'custom_rule',
        severity: 'error',
        description: 'Business rule violated',
    },
    'business-value-out-of-range': {
        aspect: 'custom_rule',
        severity: 'error',
        description: 'Value is out of acceptable range',
    },
    'business-negative-value': {
        aspect: 'custom_rule',
        severity: 'error',
        description: 'Value should not be negative',
    },
    'business-invalid-effective-date': {
        aspect: 'custom_rule',
        severity: 'error',
        description: 'Invalid effective date',
    },
    'business-future-effective-date': {
        aspect: 'custom_rule',
        severity: 'warning',
        description: 'Effective date is in the future',
    },
    'business-final-status-no-value': {
        aspect: 'custom_rule',
        severity: 'error',
        description: 'Final status requires value',
    },
    'business-invalid-onset-date': {
        aspect: 'custom_rule',
        severity: 'error',
        description: 'Invalid onset date',
    },
    'business-future-onset-date': {
        aspect: 'custom_rule',
        severity: 'warning',
        description: 'Onset date is in the future',
    },
    'business-invalid-birth-date': {
        aspect: 'custom_rule',
        severity: 'error',
        description: 'Invalid birth date',
    },
    'business-future-birth-date': {
        aspect: 'custom_rule',
        severity: 'warning',
        description: 'Birth date is in the future',
    },
    'business-unreasonable-age': {
        aspect: 'custom_rule',
        severity: 'warning',
        description: 'Age is unreasonable',
    },
    'business-invalid-period-start': {
        aspect: 'custom_rule',
        severity: 'error',
        description: 'Invalid period start date',
    },
    'business-invalid-period-end': {
        aspect: 'custom_rule',
        severity: 'error',
        description: 'Invalid period end date',
    },
    'business-end-before-start': {
        aspect: 'custom_rule',
        severity: 'error',
        description: 'Period end is before start',
    },
    'business-finished-status-no-end': {
        aspect: 'custom_rule',
        severity: 'warning',
        description: 'Finished status but no end date',
    },
    'business-validation-error': {
        aspect: 'custom_rule',
        severity: 'warning',
        description: 'Business rule validation failed',
    },
} as const satisfies Record<string, ValidationCodeMetadata>;

export type BusinessRuleCode = keyof typeof BusinessRuleCodes;

function metadataCode(
  severity: ValidationSeverity,
  description: string,
): ValidationCodeMetadata {
  return { aspect: 'metadata', severity, description };
}

export const MetadataCodes = {
  // Version ID
  'metadata-version-id-invalid-type': metadataCode('error', 'versionId must be a string'),
  'metadata-version-id-empty': metadataCode('error', 'versionId cannot be empty'),
  'metadata-version-id-invalid-format': metadataCode('error', 'versionId does not match FHIR id pattern'),
  'metadata-version-id-timestamp-pattern': metadataCode('info', 'versionId appears to be a timestamp'),
  'metadata-version-id-non-positive': metadataCode('warning', 'Numeric versionId should be positive'),
  'metadata-version-id-special-chars-only': metadataCode('warning', 'versionId consists only of special characters'),
  'metadata-version-id-etag-format': metadataCode('warning', 'versionId appears to be in ETag format'),
  'metadata-version-id-same-as-id': metadataCode('info', 'versionId matches resource.id'),
  'metadata-version-id-very-high': metadataCode('info', 'versionId is unusually high'),
  'metadata-version-id-validation-error': metadataCode('warning', 'versionId validation failed'),

  // Last updated and chronology
  'metadata-last-updated-invalid-type': metadataCode('error', 'lastUpdated must be a string'),
  'metadata-last-updated-missing-timezone': metadataCode('warning', 'lastUpdated is missing timezone'),
  'metadata-last-updated-invalid-format': metadataCode('error', 'lastUpdated does not match instant format'),
  'metadata-last-updated-non-utc': metadataCode('info', 'lastUpdated uses non-UTC timezone'),
  'metadata-last-updated-missing-seconds': metadataCode('info', 'lastUpdated is missing seconds precision'),
  'metadata-last-updated-future': metadataCode('warning', 'lastUpdated is in the future'),
  'metadata-last-updated-old': metadataCode('info', 'lastUpdated is very old'),
  'metadata-last-updated-unix-epoch': metadataCode('info', 'lastUpdated is near Unix epoch'),
  'metadata-last-updated-at-midnight': metadataCode('info', 'lastUpdated is exactly at midnight'),
  'metadata-last-updated-validation-error': metadataCode('warning', 'lastUpdated validation failed'),
  'metadata-chronological-order-violation': metadataCode('error', 'Timestamps are not in chronological order'),
  'metadata-identical-timestamps': metadataCode('info', 'Multiple timestamps have identical values'),

  // Tags
  'metadata-tag-invalid-array': metadataCode('error', 'meta.tag must be an array'),
  'metadata-tag-invalid-object': metadataCode('error', 'Tag must be an object'),
  'metadata-tag-missing-system-code': metadataCode('warning', 'Tag should have system and/or code'),
  'metadata-tag-missing-code': metadataCode('warning', 'Tag should have a code'),
  'metadata-tag-invalid-system-type': metadataCode('error', 'Tag system must be a string'),
  'metadata-tag-invalid-system-uri': metadataCode('warning', 'Tag system is not a valid URI'),
  'metadata-tag-invalid-code-type': metadataCode('error', 'Tag code must be a string'),
  'metadata-tag-invalid-display-type': metadataCode('warning', 'Tag display must be a string'),
  'metadata-tag-code-without-system': metadataCode('info', 'Tag has code without system'),
  'metadata-tag-duplicate': metadataCode('info', 'Duplicate tag detected'),
  'metadata-tag-short-display': metadataCode('info', 'Tag display is very short'),
  'metadata-tag-code-as-display': metadataCode('info', 'Tag display appears to be same as code'),
  'metadata-tag-long-display': metadataCode('info', 'Tag display is very long'),

  // Security labels
  'metadata-security-invalid-array': metadataCode('error', 'meta.security must be an array'),
  'metadata-security-invalid-object': metadataCode('error', 'Security label must be an object'),
  'metadata-security-missing-system': metadataCode('warning', 'Security label missing system'),
  'metadata-security-missing-code': metadataCode('warning', 'Security label missing code'),
  'metadata-security-invalid-system': metadataCode('error', 'Security system is not a valid URI'),
  'metadata-security-invalid-code-type': metadataCode('error', 'Security code must be a string'),
  'metadata-security-invalid-display-type': metadataCode('warning', 'Security display must be a string'),
  // A repeated label carries no additional meaning, and the reference
  // validator reports it as an error.
  'metadata-security-duplicate': metadataCode('error', 'Duplicate security label'),
  'metadata-security-missing-display': metadataCode('info', 'Security label missing display'),
  'metadata-security-unknown-code': metadataCode('warning', 'Unknown security code'),
  'metadata-security-unknown-system': metadataCode('warning', 'Unknown security system'),

  // Source
  'metadata-source-invalid-type': metadataCode('error', 'source must be a string'),
  'metadata-source-empty': metadataCode('error', 'source cannot be empty'),
  'metadata-source-too-long': metadataCode('warning', 'source exceeds reasonable length'),
  'metadata-source-invalid-format': metadataCode('warning', 'source is not a valid URI'),
  'metadata-source-localhost': metadataCode('info', 'source references localhost'),
  'metadata-source-looks-like-reference': metadataCode('info', 'source looks like a FHIR reference'),
  'metadata-source-relative-uri': metadataCode('info', 'source is a relative URI'),
  'metadata-source-validation-error': metadataCode('warning', 'source validation failed'),

  // Profiles and general metadata
  'metadata-profile-invalid-array': metadataCode('error', 'meta.profile must be an array'),
  'metadata-profile-invalid-type': metadataCode('error', 'Profile entry must be a string'),
  'metadata-profile-invalid-url': metadataCode('warning', 'Profile URL is not valid'),
  'metadata-profile-resource-type-mismatch': metadataCode('warning', 'Profile does not match resource type'),
  'metadata-profile-duplicate': metadataCode('info', 'Duplicate profile declared'),
  'metadata-profile-not-accessible': metadataCode('warning', 'Profile is not accessible'),
  'metadata-profile-wrong-resource-type': metadataCode('error', 'Profile is for wrong resource type'),
  'metadata-missing-meta': metadataCode('info', 'Resource is missing meta element'),
  'metadata-invalid-meta-type': metadataCode('error', 'meta must be an object'),
} as const satisfies Record<string, ValidationCodeMetadata>;

export type MetadataCode = keyof typeof MetadataCodes;

export const TerminologyCodes = {
    'terminology-binding-required': {
        aspect: 'terminology',
        severity: 'error',
        description: 'Code not in required value set binding',
    },
    'terminology-binding-extensible': {
        aspect: 'terminology',
        severity: 'warning',
        description: 'Code not in extensible value set binding',
    },
    'terminology-binding-preferred': {
        aspect: 'terminology',
        severity: 'info',
        description: 'Code not in preferred value set binding',
    },
    'terminology-binding-example': {
        aspect: 'terminology',
        severity: 'info',
        description: 'Code not in example value set binding',
    },
    // Primitive code types (no system property in FHIR)
    'terminology-binding-required-code': {
        aspect: 'terminology',
        severity: 'error',
        description: 'Primitive code not in required value set binding',
    },
    'terminology-binding-extensible-code': {
        aspect: 'terminology',
        severity: 'warning',
        description: 'Primitive code not in extensible value set binding',
    },
    'terminology-binding-preferred-code': {
        aspect: 'terminology',
        severity: 'info',
        description: 'Primitive code not in preferred value set binding',
    },
    'terminology-binding-example-code': {
        aspect: 'terminology',
        severity: 'info',
        description: 'Primitive code not in example value set binding',
    },
    'terminology-binding-missing': {
        aspect: 'terminology',
        severity: 'error',
        description: 'Required binding code is missing',
    },
    'terminology-valueset-version-unresolved': {
        aspect: 'terminology',
        severity: 'warning',
        description: 'Pinned ValueSet version could not be resolved',
    },
    'terminology-system-undetermined': {
        aspect: 'terminology',
        severity: 'error',
        description: 'System URI could not be determined for a bare code',
    },
    'terminology-valueset-error': {
        aspect: 'terminology',
        severity: 'warning',
        description: 'ValueSet validation failed',
    },
    'terminology-display-mismatch': {
        aspect: 'terminology',
        severity: 'error',
        description: 'Coding display does not match CodeSystem concept display',
    },
    'terminology-code-inactive': {
        aspect: 'terminology',
        severity: 'warning',
        description: 'CodeSystem concept is inactive',
    },
    'terminology-code-retired': {
        aspect: 'terminology',
        severity: 'warning',
        description: 'CodeSystem concept is retired',
    },
    'terminology-code-deprecated': {
        aspect: 'terminology',
        severity: 'warning',
        description: 'CodeSystem concept is deprecated',
    },
    'terminology-code-system-version-mismatch': {
        aspect: 'terminology',
        severity: 'error',
        description: 'Coding.version conflicts with the CodeSystem version constrained by the bound ValueSet',
    },
    'terminology-coding-system-valueset': {
        aspect: 'terminology',
        severity: 'error',
        description: 'Coding.system references a ValueSet instead of a CodeSystem',
    },
    'terminology-code-system-canonical-mismatch': {
        aspect: 'terminology',
        severity: 'error',
        description: 'Coding.system uses a known incorrect canonical URL for a CodeSystem',
    },
    'terminology-codesystem-url-not-absolute': {
        aspect: 'terminology',
        severity: 'error',
        description: 'Coding.system is a local reference instead of an absolute CodeSystem URI',
    },
    'terminology-binding-extensible-no-code': {
        aspect: 'terminology',
        severity: 'warning',
        description: 'CodeableConcept bound extensibly carries no coding',
    },
    'terminology-codesystem-undefined': {
        aspect: 'terminology',
        severity: 'error',
        description: 'Coding.system names a URL in the HL7 core namespace that no HL7 package defines',
    },
    'terminology-codesystem-unresolvable': {
        aspect: 'terminology',
        severity: 'warning',
        description: 'CodeSystem is not available in configured terminology sources',
    },
    'terminology-server-failure': {
        aspect: 'terminology',
        severity: 'warning',
        description: 'Terminology server failed or timed out while validating the code',
    },
    'terminology-binding-unverified': {
        aspect: 'terminology',
        severity: 'information',
        description: 'Binding could not be verified; ValueSet not expandable locally and no terminology server confirmed the code',
    },
    'terminology-valueset-unavailable': {
        aspect: 'terminology',
        severity: 'information',
        description: 'ValueSet could not be resolved, so binding validation is incomplete',
    },
    'terminology-snomed-syntax-unverified': {
        aspect: 'terminology',
        severity: 'information',
        description: 'SNOMED CT expression syntax check reached a resource limit and is incomplete',
    },
} as const satisfies Record<string, ValidationCodeMetadata>;

export type TerminologyCode = keyof typeof TerminologyCodes;

export const ReferenceCodes = {
    // -------------------------------------------------------------------------
    // Reference Aspect
    // -------------------------------------------------------------------------
    'reference-empty': {
        aspect: 'reference',
        severity: 'error',
        description: 'Reference is empty',
    },
    'reference-without-display': {
        aspect: 'reference',
        severity: 'warning',
        description: 'Reference has neither a reference, an identifier nor a display',
    },
    'reference-invalid-contained': {
        aspect: 'reference',
        severity: 'error',
        description: 'Invalid contained reference format',
    },
    'reference-invalid-url': {
        aspect: 'reference',
        severity: 'error',
        description: 'Invalid reference URL',
    },
    'reference-invalid-format': {
        aspect: 'reference',
        severity: 'error',
        description: 'Invalid reference format',
    },
    'reference-path-prefixed': {
        aspect: 'reference',
        severity: 'warning',
        description: 'Relative reference carries a path before ResourceType/id',
    },
    'reference-syntax-suspicious': {
        aspect: 'reference',
        severity: 'warning',
        description: 'Relative reference syntax looks malformed and should be checked',
    },
    'reference-invalid-bundle-relative': {
        aspect: 'reference',
        severity: 'error',
        description: 'Relative reference inside a Bundle entry is not in [ResourceName]/[id] format',
    },
    'reference-type-mismatch': {
        aspect: 'reference',
        severity: 'error',
        description: 'Reference type does not match allowed types',
    },
    'reference-type-unknown': {
        aspect: 'reference',
        severity: 'warning',
        description: 'Unknown reference type',
    },
    'reference-contained-not-found': {
        aspect: 'reference',
        severity: 'error',
        description: 'Contained reference not found',
    },
    'reference-contained-type-mismatch': {
        aspect: 'reference',
        severity: 'error',
        description: 'Contained reference type mismatch',
    },
    'reference-contained-type-unknown': {
        aspect: 'reference',
        severity: 'warning',
        description: 'Unknown contained reference type',
    },
    'reference-not-found': {
        aspect: 'reference',
        severity: 'error',
        description: 'Referenced resource not found',
    },
    'reference-target-profile-noncompliant': {
        aspect: 'reference',
        severity: 'error',
        description: 'Reference target conforms to none of the targetProfiles made for its type',
    },
    'reference-aggregation-invalid': {
        aspect: 'reference',
        severity: 'error',
        description: 'Reference locality does not satisfy the allowed aggregation mode(s)',
    },
    'reference-validation-error': {
        aspect: 'reference',
        severity: 'warning',
        description: 'Reference validation failed',
    },

    // -------------------------------------------------------------------------
    // Bundle References
    // -------------------------------------------------------------------------
    'reference-bundle-unresolved': {
        aspect: 'reference',
        severity: 'error',
        description: 'Unresolved bundle reference',
    },
    'reference-parameters-unresolved': {
        aspect: 'reference',
        severity: 'error',
        description: 'Unresolved reference inside Parameters resource',
    },
    'reference-bundle-duplicate-fullurl': {
        aspect: 'reference',
        severity: 'error',
        description: 'Duplicate fullUrl in bundle',
    },
    'reference-bundle-fullurl-mismatch': {
        aspect: 'reference',
        severity: 'warning',
        description: 'Bundle fullUrl does not match resource',
    },
    'reference-bundle-missing-type': {
        aspect: 'reference',
        severity: 'error',
        description: 'Bundle is missing type',
    },
    'reference-bundle-missing-entries': {
        aspect: 'reference',
        severity: 'error',
        description: 'Bundle is missing entries',
    },
    'reference-bundle-invalid-entries': {
        aspect: 'reference',
        severity: 'error',
        description: 'Bundle entries are invalid',
    },
    'reference-bundle-entry-missing-request': {
        aspect: 'reference',
        severity: 'error',
        description: 'Bundle entry missing request',
    },
    'reference-bundle-request-missing-method': {
        aspect: 'reference',
        severity: 'error',
        description: 'Bundle request missing method',
    },
    'reference-bundle-request-missing-url': {
        aspect: 'reference',
        severity: 'error',
        description: 'Bundle request missing url',
    },
} as const satisfies Record<string, ValidationCodeMetadata>;

export type ReferenceCode = keyof typeof ReferenceCodes;
