/**
 * Profile Validation Codes
 * 
 * Codes for profile/constraint validation including slicing and extensions.
 */

import type { ValidationCodeMetadata } from './validation-code-types.js';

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
