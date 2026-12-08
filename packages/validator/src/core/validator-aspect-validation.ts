import type { EngineValidationSettings as ValidationSettings } from '@records-fhir/validation-types';
import { createValidationIssue } from '../issues/issue-factory.js';
import { BatchValidationAbortedError, type BatchValidationOptions } from './batch-validator.js';
import { buildMultiAspectValidateCallback } from './multi-aspect-validate-callback.js';
import type { MultiAspectValidateResult } from './multi-aspect-types.js';
import { preloadProfiles } from './profile-batch-preloader.js';
import { getDeclaredProfiles } from './declared-profile-utils.js';
import { groupResourcesByProfile, shouldPrepareProfileBatch } from './batch-resource-planning.js';
import { isRecord, resourceTypeOf } from './fhir-resource.js';
import { isCustomRuleReleaseModelCoherent } from '../custom-rules/applicability.js';
import { createValidationSourceContext } from './validator-terminology-snapshot-context.js';
import { PreparedProfileBasisChangedError, withPackageCatalogPreparation } from './package-catalog-preparation.js';
import { isFullValidationDependencySnapshotActive } from '../validation-dependency-snapshot.js';
import type { ValidationPackPolicyConfig } from '../validation-pack/validation-pack-policy.js';
import { governValidationIssues } from '../strictness/index.js';
import { withIssuesSchemaVersion } from './issue-schema-version.js';
import {
  profileApplicationsByResource,
  profileSourcesByResource,
  toMultiAspectExecutorDeps,
  type RecordsBatchValidationContext,
} from './validator-batch-context.js';

export async function validateRecordsAspects(
  resource: unknown,
  options: BatchValidationOptions,
  context: RecordsBatchValidationContext,
): Promise<MultiAspectValidateResult> {
  const validate = () => executeRecordsAspects(resource, options, context);
  // Browse's direct path has the same repeated package reads as a one-Bundle
  // batch. Verify that temporary basis before returning evidence to persistence.
  const result = await (isFullValidationDependencySnapshotActive() || options.onResourceValidated || options.onEmbeddedResourceValidated
    || !shouldPrepareProfileBatch([resource], options)
    ? validate() : validateWithFreshProfileBasis(resource, options, context.validationPackPolicy, validate));
  if (options.shouldStop?.()) throw new BatchValidationAbortedError();
  return result;
}

const MAX_AUTO_DOWNLOAD_BASIS_RETRIES = 4;

async function validateWithFreshProfileBasis(
  resource: unknown,
  options: BatchValidationOptions,
  validationPackPolicy: ValidationPackPolicyConfig | undefined,
  validate: () => Promise<MultiAspectValidateResult>,
): Promise<MultiAspectValidateResult> {
  let installedRetries = 0;
  for (;;) {
    try {
      return await withPackageCatalogPreparation(validate);
    } catch (error) {
      if (!(error instanceof PreparedProfileBasisChangedError)) throw error;
      if (options.shouldStop?.()) throw new BatchValidationAbortedError();
      if (error.reason === 'package-installed' && installedRetries < MAX_AUTO_DOWNLOAD_BASIS_RETRIES) {
        installedRetries += 1;
        continue;
      }
      break;
    }
  }

  // Only a separately verified attempt can supply findings after the first
  // preparation was invalidated. The original assessment remains incomplete.
  const result = await withPackageCatalogPreparation(validate);
  const resourceType = resourceTypeOf(resource);
  const issue = createValidationIssue({
    code: 'profile-unreadable', path: resourceType, resourceType,
    severityOverride: 'warning', aspectOverride: 'profile',
    customMessage: 'The local profile basis changed during validation. Findings are from a verified recheck.',
    details: { validationStatus: 'incomplete', validationComplete: false, reason: 'source-changed' },
  });
  const fhirVersion = options.fhirVersion ?? 'R4';
  const governed = governValidationIssues([issue], {
    settings: options.settings as ValidationSettings | undefined,
    fallbackAspect: 'profile',
    validationPackPolicy,
  });
  const resultIssues = withIssuesSchemaVersion(governed.resultIssues, fhirVersion);
  const evidenceIssues = withIssuesSchemaVersion(governed.evidenceIssues, fhirVersion);
  const issueBlocksValidity = resultIssues.some(i => i.severity === 'error' || i.severity === 'fatal');
  const profile = result.aspects.find(aspect => aspect.aspect === 'profile');
  const aspects = profile
    ? result.aspects.map(aspect => aspect === profile ? {
      ...aspect,
      isValid: aspect.isValid && !issueBlocksValidity,
      issues: [...aspect.issues, ...resultIssues],
      evidenceIssues: [...(aspect.evidenceIssues ?? aspect.issues), ...evidenceIssues],
    } : aspect)
    : [...result.aspects, {
      aspect: 'profile',
      validationTime: 0,
      isValid: !issueBlocksValidity,
      issues: resultIssues,
      evidenceIssues,
    }];
  return { ...result, aspects };
}

async function executeRecordsAspects(
  resource: unknown,
  options: BatchValidationOptions,
  context: RecordsBatchValidationContext,
): Promise<MultiAspectValidateResult> {
  if (!isCustomRuleReleaseModelCoherent(options.selectedRelease, options.fhirVersion ?? 'R4')) {
    throw new Error('Selected validation release is incompatible with the validator model');
  }
  if (options.profileSources && options.profileSources.length !== 1) {
    throw new Error('Direct aspect validation requires one profile source');
  }
  if (options.profileApplications && options.profileApplications.length !== 1) {
    throw new Error('Direct aspect validation requires one profile application context');
  }
  if (!options.aspects?.length || !options.settings) {
    throw new Error('Direct aspect validation requires aspects and settings');
  }
  if (options.shouldStop?.()) throw new BatchValidationAbortedError();
  const fhirVersion = options.fhirVersion ?? 'R4';
  const profileSourceContext = createValidationSourceContext({ ...options, fhirVersion });
  context.sdLoader.setProfileResolutionContext(
    profileSourceContext,
    options.settings,
  );
  const profileUrl = groupResourcesByProfile(
    [resource],
    options.profileUrl,
  ).keys().next().value;
  if (!profileUrl) throw new Error('Resource profile could not be resolved');
  if (
    isRecord(resource)
    && resource.resourceType === 'Bundle'
    && Array.isArray(resource.entry)
    && resource.entry.length > 0
    && shouldPrepareProfileBatch([resource], options)
  ) {
    const entryResources = resource.entry
      .flatMap(entry => (isRecord(entry) && isRecord(entry.resource) ? [entry.resource] : []));
    const preloadUrls = Array.from(new Set([
      profileUrl,
      ...getDeclaredProfiles(resource),
      ...groupResourcesByProfile(entryResources).keys(),
      ...entryResources.flatMap(getDeclaredProfiles),
    ]));
    await preloadProfiles(
      context.sdLoader,
      context.profileCache,
      context.snapshotGenerator,
      preloadUrls,
      fhirVersion,
      options.fhirClient,
      options.settings,
      profileSourceContext,
      context.profileWarmupCoordinator,
    );
    if (options.shouldStop?.()) throw new BatchValidationAbortedError();
  }
  const validate = buildMultiAspectValidateCallback(
    toMultiAspectExecutorDeps(context, options.fhirClient),
    options.aspects,
    options.settings,
    options.organizationId,
    options.shouldStop,
    options.onEmbeddedResourceValidated,
    options.referenceResolver,
    options.serverId,
    profileSourcesByResource([resource], options),
    options.selectedRelease === undefined ? fhirVersion : options.selectedRelease,
    profileApplicationsByResource([resource], options),
  );
  const execute = () => validate(resource, profileUrl, fhirVersion);
  const result = options.scheduleValidation
    ? await options.scheduleValidation(execute)
    : await execute();
  if (options.shouldStop?.()) throw new BatchValidationAbortedError();
  if (options.onResourceValidated && isRecord(resource)) {
    await options.onResourceValidated(resource, result);
  }
  return result;
}
