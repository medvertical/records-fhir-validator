import type { ValidationIssue } from '@records-fhir/validation-types';
import { observeLiveConformanceInput } from '../profile-conformance-reuse.js';
import { logger } from '../../logger.js';
import { MetadataFieldRuleSet, validateMetaField, validateRequiredMetadata } from '../../metadata/metadata-local-rules.js';
import { isObjectRecord } from '../../metadata/profile-validators.js';
import { validationFailureMetadata } from '../../utils/sensitive-logging-metadata.js';

// ============================================================================
// Types
// ============================================================================

export interface MetadataValidationContext {
  resource: unknown;
  resourceType?: string; // Optional in interface, but needed for validation
}

// ============================================================================
// Metadata Executor
// ============================================================================

export class MetadataExecutor {
  private readonly fieldRules = new MetadataFieldRuleSet();

  /**
   * Validate metadata fields
   */
  async validate(
    context: MetadataValidationContext,
    profileUrl?: string
  ): Promise<ValidationIssue[]> {
    const issues: ValidationIssue[] = [];

    try {
      const { resource } = context;
      const resourceRecord = isObjectRecord(resource) ? resource : null;
      const resourceType = context.resourceType ||
        (typeof resourceRecord?.resourceType === 'string'
          ? resourceRecord.resourceType
          : 'Unknown');

      logger.debug(`[MetadataExecutor] Validating ${resourceType} metadata`);

      // Validate meta field existence and structure
      const metaIssues = validateMetaField(resource, resourceType, {
        missingSeverity: 'info',
      });
      issues.push(...metaIssues);

      // Validate required metadata based on resource type
      const requiredMetadataIssues = validateRequiredMetadata(resource, resourceType);
      issues.push(...requiredMetadataIssues);

      // Skip further validation if meta is invalid or missing
      if (!resourceRecord || !isObjectRecord(resourceRecord.meta)) {
        return issues;
      }
      const meta = resourceRecord.meta;
      const fieldIssues = this.fieldRules.validate(
        resourceRecord,
        meta,
        resourceType,
        profileUrl,
      );
      if (fieldIssues.some(issue =>
        issue.code === 'metadata-last-updated-future' || issue.code === 'metadata-last-updated-old')) {
        observeLiveConformanceInput();
      }
      issues.push(...fieldIssues);

      logger.debug(`[MetadataExecutor] Metadata validation found ${issues.length} issues`);
      return issues;

    } catch (error) {
      logger.error('[MetadataExecutor] Validation error', validationFailureMetadata(error));
      throw error;
    }
  }

}
