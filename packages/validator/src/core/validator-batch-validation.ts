import type { ValidationIssue } from '@records-fhir/validation-types';
import { logger } from '../logger.js';
import { executeBatchValidation, type BatchValidationOptions } from './batch-validator.js';
import { buildMultiAspectValidateCallback } from './multi-aspect-validate-callback.js';
import type { MultiAspectValidateResult } from './multi-aspect-types.js';
import { shouldPrepareProfileBatch } from './batch-resource-planning.js';
import { isCustomRuleReleaseModelCoherent } from '../custom-rules/applicability.js';
import { isPackageCatalogPreparationActive, PreparedProfileBasisChangedError, withPackageCatalogPreparation } from './package-catalog-preparation.js';
import { isFullValidationDependencySnapshotActive } from '../validation-dependency-snapshot.js';
import {
  createRecordsBatchValidationContext,
  profileApplicationsByResource,
  profileSourcesByResource,
  toMultiAspectExecutorDeps,
  type RecordsBatchValidationContext,
} from './validator-batch-context.js';
import { validateRecordsAspects } from './validator-aspect-validation.js';

export { createRecordsBatchValidationContext, validateRecordsAspects, type RecordsBatchValidationContext };

const MAX_AUTO_DOWNLOAD_BASIS_RETRIES = 4;

export async function withOptionalPackageCatalogPreparation<T>(
  resources: unknown[],
  options: { profileUrl?: string; terminologySnapshotSha256?: string; recursionDepth?: number },
  run: () => Promise<T>,
): Promise<T> {
  if ((options.recursionDepth ?? 0) > 0
    || isFullValidationDependencySnapshotActive()
    || options.terminologySnapshotSha256
    || !shouldPrepareProfileBatch(resources, options)) {
    return run();
  }
  for (let attempt = 0; ; attempt++) {
    try {
      return await withPackageCatalogPreparation(run);
    } catch (error) {
      if (!(error instanceof PreparedProfileBasisChangedError)
        || error.reason !== 'package-installed'
        || attempt >= MAX_AUTO_DOWNLOAD_BASIS_RETRIES) {
        throw error;
      }
    }
  }
}

export function validateRecordsBatch(
  resources: unknown[],
  options: BatchValidationOptions,
  context: RecordsBatchValidationContext,
): Promise<Map<unknown, ValidationIssue[]> | Map<unknown, MultiAspectValidateResult>> {
  const validate = () => executeRecordsBatch(resources, options, context);
  // Result callbacks may publish before return, so they keep their existing live basis.
  return isFullValidationDependencySnapshotActive() || options.onResourceValidated || options.onEmbeddedResourceValidated
    || !shouldPrepareProfileBatch(resources, options)
    ? validate() : withPackageCatalogPreparation(validate);
}

async function executeRecordsBatch(
  resources: unknown[],
  options: BatchValidationOptions,
  context: RecordsBatchValidationContext,
): Promise<Map<unknown, ValidationIssue[]> | Map<unknown, MultiAspectValidateResult>> {
  if (!isCustomRuleReleaseModelCoherent(options.selectedRelease, options.fhirVersion ?? 'R4')) {
    throw new Error('Selected validation release is incompatible with the validator model');
  }
  const selectedRelease = options.selectedRelease === undefined ? options.fhirVersion ?? 'R4' : options.selectedRelease;
  const wrapResourcePreparation = <T>(
    resource: unknown,
    profileUrl: string,
    run: () => Promise<T>,
  ): Promise<T> => {
    if (isPackageCatalogPreparationActive()
      || isFullValidationDependencySnapshotActive()
      || options.onEmbeddedResourceValidated
      || options.settings?.terminologyResolution?.snapshot
      || !shouldPrepareProfileBatch([resource], { profileUrl })) {
      return run();
    }
    return withPackageCatalogPreparation(run);
  };
  if (options.aspects && options.aspects.length > 0 && options.settings) {
    logger.info(`[RecordsValidator] ⚡ Starting MULTI-ASPECT batch validation for ${resources.length} resources`);
    logger.info(`[RecordsValidator] 📋 Aspects: ${options.aspects.join(', ')}`);

    const multiAspectValidate = buildMultiAspectValidateCallback(
      toMultiAspectExecutorDeps(context, options.fhirClient),
      options.aspects,
      options.settings,
      options.organizationId,
      options.shouldStop,
      options.onEmbeddedResourceValidated,
      options.referenceResolver,
      options.serverId,
      profileSourcesByResource(resources, options),
      selectedRelease,
      profileApplicationsByResource(resources, options),
    );
    return executeBatchValidation<MultiAspectValidateResult>(resources, options, {
      sdLoader: context.sdLoader,
      profileCache: context.profileCache,
      snapshotGenerator: context.snapshotGenerator,
      profileWarmupCoordinator: context.profileWarmupCoordinator,
      validateResource: (resource, profileUrl, fhirVersion) =>
        wrapResourcePreparation(resource, profileUrl, () => multiAspectValidate(resource, profileUrl, fhirVersion)),
    });
  }

  return executeBatchValidation(resources, options, {
    sdLoader: context.sdLoader,
    profileCache: context.profileCache,
    snapshotGenerator: context.snapshotGenerator,
    profileWarmupCoordinator: context.profileWarmupCoordinator,
    validateResource: (resource, profileUrl, fhirVersion) => wrapResourcePreparation(
      resource,
      profileUrl,
      () => context.validateSingleResource(
        resource,
        profileUrl,
        fhirVersion,
        options.settings,
        options.fhirClient,
        options.organizationId,
        options.serverId,
        selectedRelease,
      ),
    ),
  });
}
