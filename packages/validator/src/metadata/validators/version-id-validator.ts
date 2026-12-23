import type { ValidationIssue } from '@records-fhir/validation-types';
import { createValidationIssue } from '../../issues/index.js';
import { logger } from '../../logger.js';
import { describeActualValueType } from '../profile-validators.js';
import { validationFailureMetadata } from '../../utils/sensitive-logging-metadata.js';

const PATH = 'meta.versionId';

/**
 * Validates meta.versionId field format and consistency
 */
export class VersionIdValidator {
  /**
   * Validate versionId format
   */
  validateFormat(versionId: unknown, resourceType: string, profileUrl?: string): ValidationIssue[] {
    const issues: ValidationIssue[] = [];

    try {
      // Check if versionId is a string
      if (typeof versionId !== 'string') {
        const actualType = describeActualValueType(versionId);
        issues.push(createValidationIssue({
          code: 'metadata-version-id-invalid-type',
          path: PATH,
          resourceType,
          profile: profileUrl,
          messageParams: { value: actualType },
          details: { actualType, expectedType: 'string' },
        }));
        return issues;
      }

      // Check if versionId is empty
      if (!versionId || versionId.trim() === '') {
        issues.push(createValidationIssue({
          code: 'metadata-version-id-empty',
          path: PATH,
          resourceType,
          profile: profileUrl,
        }));
        return issues;
      }

      // Validate FHIR id type pattern
      const fhirIdPattern = /^[A-Za-z0-9.-]{1,64}$/;
      if (!fhirIdPattern.test(versionId)) {
        issues.push(createValidationIssue({
          code: 'metadata-version-id-invalid-format',
          path: PATH,
          resourceType,
          profile: profileUrl,
          messageParams: { value: `<invalid versionId (${versionId.length} chars)>` },
          details: {
            actualLength: versionId.length,
            maxLength: 64
          },
        }));
      }
    } catch (error) {
      logger.error('[VersionIdValidator] format validation failed', validationFailureMetadata(error));
      issues.push(createValidationIssue({
        code: 'metadata-version-id-validation-error',
        path: PATH,
        resourceType,
        profile: profileUrl,
        messageParams: { error: 'Operational validation failure' },
        details: validationFailureMetadata(error),
      }));
    }

    return issues;
  }

  /**
   * Validate versionId consistency with resource
   */
  validateConsistency(_resource: unknown, _resourceType: string, _profileUrl?: string): ValidationIssue[] {
    // FHIR version identifiers are opaque; equality or numeric shape imply no consistency rule.
    return [];
  }
}
