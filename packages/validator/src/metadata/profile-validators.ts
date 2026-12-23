import type { ValidationIssue } from '@records-fhir/validation-types';
import { createValidationIssue } from '../issues/index.js';
import { logger } from '../logger.js';
import { createSafeValidationFailureMessage, validationFailureMetadata } from '../utils/sensitive-logging-metadata.js';

/**
 * URI Validation Utilities
 * 
 * Helper functions for validating URIs in different formats:
 * - URLs (http://, https://)
 * - URNs (urn:)
 * - OIDs (oid:)
 * - UUIDs (uuid:, urn:uuid:)
 * - Relative references
 */

export interface UriValidationResult {
  isValid: boolean;
  type: 'url' | 'urn' | 'oid' | 'uuid' | 'relative' | 'unknown';
  reason?: string;
}

/**
 * Validate URI format and determine type
 */
export function validateUriFormat(uri: string): UriValidationResult {
  if (/\s/.test(uri)) {
    return { isValid: false, type: 'unknown', reason: 'URI must not contain whitespace' };
  }

  // Check for URL (http, https, ftp)
  // Check for URL (http, https, ftp)
  if (uri.startsWith('http:') || uri.startsWith('https:') || uri.startsWith('ftp:')) {
    // RFC 3986 allows scheme:path (e.g. http:healthier.sg) even if it's not a standard URL with authority
    // strict URL parsing would fail, but it is a valid URI.
    try {
      new URL(uri);
      return { isValid: true, type: 'url' };
    } catch {
      // If URL parsing fails, it might still be a valid generic URI (scheme:path)
      // We check if it has at least one char after colon
      if (uri.length > uri.indexOf(':') + 1) {
        return { isValid: true, type: 'url', reason: undefined };
      }
      return { isValid: false, type: 'url', reason: 'Invalid URL format' };
    }
  }

  // Check for UUID (urn:uuid: or uuid:) before generic URN so invalid UUIDs are rejected
  if (uri.startsWith('urn:uuid:') || uri.startsWith('uuid:')) {
    const uuidPart = uri.replace(/^(urn:)?uuid:/, '');
    const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (uuidPattern.test(uuidPart)) {
      return { isValid: true, type: 'uuid' };
    }
    return { isValid: false, type: 'uuid', reason: 'Invalid UUID format (expected: xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx)' };
  }

  // Check for URN (urn:)
  if (uri.startsWith('urn:')) {
    // URN format: urn:<nid>:<nss>
    const urnPattern = /^urn:[a-z0-9][a-z0-9-]{0,31}:.+$/i;
    if (urnPattern.test(uri)) {
      return { isValid: true, type: 'urn' };
    }
    return { isValid: false, type: 'urn', reason: 'Invalid URN format' };
  }

  // Check for OID (oid:)
  if (uri.startsWith('oid:')) {
    // OID format: oid:digit(dot digit)*
    const oidPattern = /^oid:\d+(\.\d+)*$/;
    if (oidPattern.test(uri)) {
      return { isValid: true, type: 'oid' };
    }
    return { isValid: false, type: 'oid', reason: 'Invalid OID format' };
  }

  // Check for relative reference (ResourceType/id or relative path)
  if (/^[A-Z][a-zA-Z]+\/[A-Za-z0-9.-]+/.test(uri) || uri.startsWith('/') || uri.startsWith('#')) {
    return { isValid: true, type: 'relative' };
  }

  // If it looks like a URL without scheme, it's invalid
  if (uri.includes('.') && uri.includes('/') && !uri.includes(':')) {
    return { isValid: false, type: 'unknown', reason: 'Looks like URL without scheme' };
  }

  // If no scheme (no colon) and didn't match relative patterns above, reject
  if (!uri.includes(':')) {
    return { isValid: false, type: 'unknown', reason: 'Invalid URI format: missing scheme' };
  }

  // Unknown or custom URI scheme (has colon)
  return { isValid: true, type: 'unknown' };
}

/**
 * Check if URI looks like a FHIR reference
 * Matches patterns like: Patient/123, Organization/xyz, etc.
 */
export function looksLikeReference(uri: string): boolean {
  const referencePattern = /^[A-Z][a-zA-Z]+\/[A-Za-z0-9.-]+/;
  return referencePattern.test(uri);
}

/**
 * Helper method to validate URLs
 */
export function isValidUrl(url: string): boolean {
  if (/\s/.test(url)) {
    return false;
  }

  try {
    new URL(url);
    return true;
  } catch {
    return false;
  }
}

export type FhirObject = Record<string, unknown>;

export function isObjectRecord(value: unknown): value is FhirObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function describeActualValueType(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

export function getStringField(value: unknown, field: string): string | undefined {
  if (!isObjectRecord(value)) return undefined;
  const fieldValue = value[field];
  return typeof fieldValue === 'string' && fieldValue.length > 0 ? fieldValue : undefined;
}

export function getMetadataEngine(settings: unknown): string {
  if (!isObjectRecord(settings) || !isObjectRecord(settings.aspects)) return 'local';
  const metadata = settings.aspects.metadata;
  if (!isObjectRecord(metadata)) return 'local';
  return typeof metadata.engine === 'string' ? metadata.engine : 'local';
}

/**
 * Validates meta.profile URLs and accessibility
 */
export class ProfileValidator {
  /**
   * Validate profile URLs
   */
  validateUrls(profiles: unknown, resourceType: string, profileSidecars?: unknown): ValidationIssue[] {
    const issues: ValidationIssue[] = [];

    try {
      if (!Array.isArray(profiles)) {
        issues.push(createValidationIssue({
          code: 'metadata-profile-invalid-array',
          path: 'meta.profile',
          resourceType,
          details: { actualType: describeActualValueType(profiles) },
        }));
        return issues;
      }

      const sidecars = Array.isArray(profileSidecars) ? profileSidecars : [];

      profiles.forEach((profile: unknown, index: number) => {
        const path = `meta.profile[${index}]`;

        if (profile === null && isObjectRecord(sidecars[index])) {
          issues.push(createValidationIssue({
            code: 'metadata-profile-invalid-url',
            path: `${resourceType}.${path}`,
            resourceType,
            severityOverride: 'warning',
            customMessage: `${path} has no value, so it does not claim any profile`,
            details: { actualValue: profile, reason: 'profile-no-value' },
          }));
          return;
        }

        if (typeof profile !== 'string') {
          issues.push(createValidationIssue({
            code: 'metadata-profile-invalid-type',
            path,
            resourceType,
            messageParams: { index },
            details: { actualType: describeActualValueType(profile) },
          }));
          return;
        }

        // Validate canonical URL format
        const canonicalPattern = /^https?:\/\/.+\/StructureDefinition\/[A-Za-z0-9\-.]+(\|.+)?$/;
        if (!canonicalPattern.test(profile) && !isValidUrl(profile.split('|')[0])) {
          issues.push(createValidationIssue({
            code: 'metadata-profile-invalid-url',
            path,
            resourceType,
            messageParams: { index, value: profile },
          }));
        }

        // Check resource type match
        const profileResourceType = this.extractResourceTypeFromProfile(profile);
        if (profileResourceType && profileResourceType !== resourceType) {
          issues.push(createValidationIssue({
            code: 'metadata-profile-resource-type-mismatch',
            path,
            resourceType,
            messageParams: { index, profileType: profileResourceType, resourceType },
            details: { profileUrl: profile, profileResourceType, actualResourceType: resourceType },
          }));
        }

        // Check for duplicates
        const duplicateIndex = profiles.findIndex((other: unknown, otherIndex: number) =>
          otherIndex > index && other === profile
        );

        if (duplicateIndex !== -1) {
          issues.push(createValidationIssue({
            code: 'metadata-profile-duplicate',
            path,
            resourceType,
            messageParams: { index, duplicateIndex },
            details: { profileUrl: profile },
          }));
        }
      });

    } catch (error) {
      logger.error(
        '[ProfileValidator] URL validation failed',
        validationFailureMetadata(error),
      );
    }

    return issues;
  }

  /**
   * Validate profile accessibility (async)
   */
  async validateAccessibility(
    profiles: unknown,
    resourceType: string,
    _fhirVersion: string = 'R4'
  ): Promise<ValidationIssue[]> {
    const issues: ValidationIssue[] = [];

    if (!Array.isArray(profiles) || profiles.length === 0) {
      return issues;
    }

    // Use the embedder's ProfileSource (server-installed
    // ProfileResolver in the monorepo, noop in standalone). When no
    // resolveProfile is wired up — typical for CLI / npm-package
    // callers — this check silently degrades to "not validated" and
    // produces no issues.
    const { getProfileSource } = await import('../persistence/index.js');
    const source = getProfileSource();
    if (!source.resolveProfile) {
      return issues;
    }
    const resolveProfile = source.resolveProfile.bind(source);

    try {

      for (let index = 0; index < profiles.length; index++) {
        const profile = profiles[index];
        if (typeof profile !== 'string') continue;

        const path = `meta.profile[${index}]`;
        const [canonicalUrl, version] = profile.split('|');

        try {
          const resolved = await resolveProfile(canonicalUrl, version, undefined);

          if (!resolved) {
            issues.push(createValidationIssue({
              code: 'metadata-profile-not-accessible',
              path,
              resourceType,
              messageParams: { index, value: profile },
              details: { profileUrl: profile, canonicalUrl, version: version || 'latest' },
            }));
            continue;
          }

          // ProfileSource.resolveProfile returns the StructureDefinition
          // directly (not the legacy ProfileResolutionResult wrapper).
          const profileDef: Record<string, unknown> = isObjectRecord(resolved) ? resolved : {};

          if (typeof profileDef.type === 'string' && profileDef.type !== resourceType) {
            issues.push(createValidationIssue({
              code: 'metadata-profile-wrong-resource-type',
              path,
              resourceType,
              messageParams: { index, profileType: profileDef.type, resourceType },
              details: { profileUrl: profile, profileResourceType: profileDef.type },
            }));
          }

          if (profileDef.status === 'retired') {
            issues.push(createValidationIssue({
              code: 'profile-load-error',
              path,
              resourceType,
              customMessage: `Profile "${profile}" is retired`,
              details: { profileUrl: profile, profileStatus: 'retired' },
            }));
          }

        } catch (error: unknown) {
          issues.push(createValidationIssue({
            code: 'profile-load-error',
            path,
            resourceType,
            customMessage: createSafeValidationFailureMessage('Profile resolution'),
            details: {
              profileUrl: profile,
              ...validationFailureMetadata(error),
            },
          }));
        }
      }

    } catch (error: unknown) {
      logger.error(
        '[ProfileValidator] Accessibility validation failed',
        validationFailureMetadata(error),
      );
    }

    return issues;
  }

  /**
   * Extract resource type from profile URL
   */
  private extractResourceTypeFromProfile(profileUrl: string): string | null {
    try {
      const urlWithoutVersion = profileUrl.split('|')[0];
      const match = urlWithoutVersion.match(/\/StructureDefinition\/([A-Za-z]+)/);

      if (match && match[1]) {
        const profileName = match[1];
        const commonTypes = [
          'MedicationRequest', 'AllergyIntolerance', 'DiagnosticReport', 'DocumentReference',
          'Observation', 'Condition', 'Procedure', 'Medication', 'Encounter',
          'Organization', 'Practitioner', 'Immunization', 'CarePlan',
          'Bundle', 'Composition', 'Provenance', 'Patient',
        ];

        for (const type of commonTypes) {
          if (profileName === type || profileName.startsWith(type + '-')) {
            return type;
          }
        }

      }

      return null;
    } catch {
      return null;
    }
  }
}

// Common FHIR security label systems
const KNOWN_SYSTEMS = new Map<string, { name: string; commonCodes: string[] }>([
  ['http://terminology.hl7.org/CodeSystem/v3-Confidentiality', {
    name: 'Confidentiality',
    commonCodes: ['U', 'L', 'M', 'N', 'R', 'V'],
  }],
  ['http://terminology.hl7.org/CodeSystem/v3-ActCode', {
    name: 'ActCode',
    commonCodes: ['ETHUD', 'GDIS', 'HIV', 'PSY', 'SCA', 'SDV', 'SEX', 'STD', 'TBOO'],
  }],
  ['http://terminology.hl7.org/CodeSystem/v3-ActReason', {
    name: 'ActReason',
    commonCodes: ['HTEST', 'TRAIN'],
  }],
  ['http://terminology.hl7.org/CodeSystem/v3-ObservationValue', {
    name: 'ObservationValue',
    commonCodes: ['ABSTRED', 'AGGRED', 'ANONYED', 'MAPPED', 'MASKED', 'PSEUDED', 'REDACTED', 'SUBSETTED', 'SYNTAC', 'TRSLT'],
  }],
]);

export function isKnownSecurityLabelCode(system: string, code: string): boolean {
  return KNOWN_SYSTEMS.get(system)?.commonCodes.includes(code) === true;
}

/**
 * Validates meta.security labels
 */
export class SecurityValidator {
  /**
   * Validate security labels
   */
  validate(security: unknown, resourceType: string): ValidationIssue[] {
    const issues: ValidationIssue[] = [];

    try {
      if (!Array.isArray(security)) {
        issues.push(createValidationIssue({
          code: 'metadata-security-invalid-array',
          path: 'meta.security',
          resourceType,
          details: { actualType: describeActualValueType(security) },
        }));
        return issues;
      }

      security.forEach((label: unknown, index: number) => {
        const path = `meta.security[${index}]`;

        if (!isObjectRecord(label)) {
          issues.push(createValidationIssue({
            code: 'metadata-security-invalid-object',
            path,
            resourceType,
            messageParams: { index },
          }));
          return;
        }

        if (!label.system) {
          issues.push(createValidationIssue({
            code: 'metadata-security-missing-system',
            path: `${path}.system`,
            resourceType,
            severityOverride: 'warning',
            messageParams: { index },
          }));
        }

        if (!label.code) {
          issues.push(createValidationIssue({
            code: 'metadata-security-missing-code',
            path: `${path}.code`,
            resourceType,
            severityOverride: 'warning',
            messageParams: { index },
          }));
        }

        // Validate system URI
        if (label.system && typeof label.system === 'string') {
          const systemValidation = validateUriFormat(label.system);
          if (!systemValidation.isValid) {
            issues.push(createValidationIssue({
              code: 'metadata-security-invalid-system',
              path: `${path}.system`,
              resourceType,
              messageParams: { value: label.system },
              details: { reason: systemValidation.reason },
            }));
          }
        }

        // Validate code type
        if (label.code && typeof label.code !== 'string') {
          issues.push(createValidationIssue({
            code: 'metadata-security-invalid-code-type',
            path: `${path}.code`,
            resourceType,
            messageParams: { index },
            details: { actualType: describeActualValueType(label.code) },
          }));
        }

        // Validate display type
        if (label.display && typeof label.display !== 'string') {
          issues.push(createValidationIssue({
            code: 'metadata-security-invalid-display-type',
            path: `${path}.display`,
            resourceType,
            messageParams: { index },
            details: { actualType: describeActualValueType(label.display) },
          }));
        }

        // Validate against known systems
        if (typeof label.system === 'string' && typeof label.code === 'string') {
          issues.push(...this.validateKnownSecuritySystem(label.system, label.code, index, resourceType));
        }

        // Check for duplicates (display-only labels without system/code are distinct when display differs)
        const hasIdentity = Boolean(label.system || label.code);
        const duplicateIndex = security.findIndex((other: unknown, otherIndex: number) =>
          otherIndex > index &&
          isObjectRecord(other) && (
            hasIdentity
              ? other.system === label.system && other.code === label.code
              : !other.system && !other.code && other.display === label.display
          )
        );

        if (duplicateIndex !== -1) {
          issues.push(createValidationIssue({
            code: 'metadata-security-duplicate',
            path,
            resourceType,
            messageParams: { index, duplicateIndex },
            details: { system: label.system, code: label.code },
          }));
        }

      });

    } catch (error) {
      logger.error('[SecurityValidator] validation failed', validationFailureMetadata(error));
    }

    return issues;
  }

  /**
   * Validate against known FHIR security label systems
   */
  private validateKnownSecuritySystem(
    system: string,
    code: string,
    index: number,
    resourceType: string
  ): ValidationIssue[] {
    const issues: ValidationIssue[] = [];
    const path = `meta.security[${index}]`;
    const systemInfo = KNOWN_SYSTEMS.get(system);

    if (systemInfo) {
      if (!systemInfo.commonCodes.includes(code)) {
        issues.push(createValidationIssue({
          code: 'metadata-security-unknown-code',
          path: `${path}.code`,
          resourceType,
          messageParams: { code, systemName: systemInfo.name },
          details: { system, code, commonCodes: systemInfo.commonCodes },
        }));
      }
    } else {
      // KNOWN_SYSTEMS is a hardcoded shortlist, so an unlisted system said only
      // that Records had not heard of it. Two separate things are actually
      // wrong, and the reference validator names both: the code system cannot
      // be resolved, so the code cannot be checked at all, and the label is
      // therefore not known to be in the bound value set.
      issues.push(createValidationIssue({
        code: 'terminology-codesystem-unresolvable',
        path: `${path}.system`,
        resourceType,
        customMessage:
          `A definition for CodeSystem '${system}' could not be found, so the code cannot be validated`,
        severityOverride: 'warning',
        details: { system, ...(code ? { code } : {}) },
      }));
      issues.push(createValidationIssue({
        code: 'metadata-security-unknown-system',
        path: `${path}.code`,
        resourceType,
        customMessage:
          `The code provided (${system}#${code}) is not in the value set 'All Security Labels'`,
        severityOverride: 'warning',
        details: { system, code },
      }));
    }

    return issues;
  }
}

/**
 * Validates meta.tag labels
 */
export class TagValidator {
  /**
   * Validate tags
   */
  validate(tags: unknown, resourceType: string): ValidationIssue[] {
    const issues: ValidationIssue[] = [];

    try {
      if (!Array.isArray(tags)) {
        issues.push(createValidationIssue({
          code: 'metadata-tag-invalid-array',
          path: 'meta.tag',
          resourceType,
          details: { actualType: describeActualValueType(tags) },
        }));
        return issues;
      }

      tags.forEach((tag: unknown, index: number) => {
        const path = `meta.tag[${index}]`;

        if (!isObjectRecord(tag)) {
          issues.push(createValidationIssue({
            code: 'metadata-tag-invalid-object',
            path,
            resourceType,
            messageParams: { index },
          }));
          return;
        }

        // Validate Coding structure
        if (!tag.system && !tag.code) {
          issues.push(createValidationIssue({
            code: 'metadata-tag-missing-system-code',
            path,
            resourceType,
            messageParams: { index },
          }));
        }

        // Validate system
        if (tag.system) {
          if (typeof tag.system !== 'string') {
            issues.push(createValidationIssue({
              code: 'metadata-tag-invalid-system-type',
              path: `${path}.system`,
              resourceType,
              messageParams: { index },
              details: { actualType: describeActualValueType(tag.system) },
            }));
          } else {
            // Coding.system is a FHIR `uri`, which permits relative URI
            // references. Reject whitespace (invalid in a URI) but do not
            // require an absolute URL here; Identifier.system has the stricter
            // absolute-reference rule and is validated separately.
            if (/\s/.test(tag.system)) {
              issues.push(createValidationIssue({
                code: 'metadata-tag-invalid-system-uri',
                path: `${path}.system`,
                resourceType,
                messageParams: { system: tag.system },
                details: { reason: 'URI must not contain whitespace' },
              }));
            }
          }
        }

        // Validate code type
        if (tag.code && typeof tag.code !== 'string') {
          issues.push(createValidationIssue({
            code: 'metadata-tag-invalid-code-type',
            path: `${path}.code`,
            resourceType,
            messageParams: { index },
            details: { actualType: describeActualValueType(tag.code) },
          }));
        }

        // Validate display type
        if (tag.display && typeof tag.display !== 'string') {
          issues.push(createValidationIssue({
            code: 'metadata-tag-invalid-display-type',
            path: `${path}.display`,
            resourceType,
            messageParams: { index },
            details: { actualType: describeActualValueType(tag.display) },
          }));
        }

        // Check consistency
        if (
          typeof tag.system === 'string' &&
          typeof tag.code === 'string' &&
          typeof tag.display === 'string'
        ) {
          issues.push(...this.validateTagConsistency({
            system: tag.system,
            code: tag.code,
            display: tag.display,
          }, index, resourceType));
        }

        // Warn if code without system
        if (tag.code && !tag.system) {
          issues.push(createValidationIssue({
            code: 'metadata-tag-code-without-system',
            path,
            resourceType,
            messageParams: { index, code: tag.code },
          }));
        }

        // Note: We don't warn about missing display since it's optional per FHIR spec.
        // The Coding.display field is 0..1 cardinality.

        // Check for duplicates (display-only tags without system/code are distinct when display differs)
        const hasIdentity = Boolean(tag.system || tag.code);
        const duplicateIndex = tags.findIndex((otherTag: unknown, otherIndex: number) =>
          otherIndex > index &&
          isObjectRecord(otherTag) && (
            hasIdentity
              ? otherTag.system === tag.system && otherTag.code === tag.code
              : !otherTag.system && !otherTag.code && otherTag.display === tag.display
          )
        );

        if (duplicateIndex !== -1) {
          issues.push(createValidationIssue({
            code: 'metadata-tag-duplicate',
            path,
            resourceType,
            messageParams: { index, duplicateIndex },
            details: { system: tag.system, code: tag.code },
          }));
        }
      });

    } catch (error) {
      logger.error('[TagValidator] validation failed', validationFailureMetadata(error));
    }

    return issues;
  }

  /**
   * Validate tag consistency
   */
  private validateTagConsistency(
    tag: { system: string; code: string; display: string },
    index: number,
    resourceType: string,
  ): ValidationIssue[] {
    const issues: ValidationIssue[] = [];
    const path = `meta.tag[${index}]`;

    try {
      // Check if display is too short
      if (tag.display && tag.display.length < 2) {
        issues.push(createValidationIssue({
          code: 'metadata-tag-short-display',
          path: `${path}.display`,
          resourceType,
          messageParams: { index, value: tag.display },
          details: { actualLength: tag.display.length },
        }));
      }

      // Check if code and display are identical
      if (
        tag.code &&
        typeof tag.display === 'string' &&
        tag.code === tag.display.toUpperCase() &&
        tag.display === tag.code
      ) {
        issues.push(createValidationIssue({
          code: 'metadata-tag-code-as-display',
          path: `${path}.display`,
          resourceType,
          messageParams: { index },
          details: { code: tag.code, display: tag.display },
        }));
      }

      // Check if display is excessively long
      if (tag.display && tag.display.length > 200) {
        issues.push(createValidationIssue({
          code: 'metadata-tag-long-display',
          path: `${path}.display`,
          resourceType,
          messageParams: { index, length: tag.display.length },
          details: { actualLength: tag.display.length, recommendedMaxLength: 200 },
        }));
      }

    } catch (error) {
      logger.error('[TagValidator] consistency check failed', validationFailureMetadata(error));
    }

    return issues;
  }
}
