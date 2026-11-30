import type { ValidationIssue, ValidationSettings } from '@records-fhir/validation-types';
import type { ProfileCache } from '../cache/profile-cache.js';
import type { BestPracticeValidator } from '../validators/best-practice-validator.js';
import type { StructureDefinitionLoader } from './structure-definition-loader.js';
import type { SnapshotGenerator } from './snapshot-generator.js';
import type { FhirClientLike } from './profile-loader-utils.js';
import type {
  CustomRuleExecutor,
  InvariantExecutor,
  MetadataExecutor,
  ProfileExecutor,
  ReferenceExecutor,
  StructuralExecutor,
  TerminologyExecutor,
} from './executors/index.js';
import { logger } from '../logger.js';
import { createValidationIssue } from '../issues/issue-factory.js';
import {
  BatchValidationAbortedError,
  executeBatchValidation,
  type BatchValidationOptions,
} from './batch-validator.js';
import { buildMultiAspectValidateCallback } from './multi-aspect-validate-callback.js';
import type { MultiAspectValidateResult } from './multi-aspect-types.js';
import type { QuestionnaireContextRegistry } from './questionnaire-context-registry.js';
import type { SupportingResourceRegistry } from './supporting-resource-registry.js';
import type { SDFHIRPathExecutor } from '../validators/sd-fhirpath-executor.js';
import type { TerminologyResourceValidator } from '../validators/terminology-resource-validator.js';
import type { ValueSetValidator } from '../validators/valueset-validator.js';
import type { ProfileWarmupCoordinator } from './profile-warmup-coordinator.js';
import { groupResourcesByProfile, shouldPrepareProfileBatch } from './batch-resource-planning.js';
import type { RecordsValidatorComponents } from './validator-engine-components.js';
import { isRecord, resourceTypeOf } from './fhir-resource.js';
import { isCustomRuleReleaseModelCoherent, type CustomRuleSelectedRelease } from '../custom-rules/applicability.js';
import { createValidationSourceContext } from './validator-terminology-snapshot-context.js';
import { isPackageCatalogPreparationActive, PreparedProfileBasisChangedError, withPackageCatalogPreparation } from './package-catalog-preparation.js';
import { isFullValidationDependencySnapshotActive } from '../validation-dependency-snapshot.js';
import type { ValidationPackPolicyConfig } from '../validation-pack/validation-pack-policy.js';

export interface RecordsBatchValidationContext {
  sdLoader: StructureDefinitionLoader;
  profileCache: ProfileCache;
  snapshotGenerator: SnapshotGenerator;
  profileWarmupCoordinator: ProfileWarmupCoordinator;
  structuralExecutor: StructuralExecutor;
  profileExecutor: ProfileExecutor;
  terminologyExecutor: TerminologyExecutor;
  referenceExecutor: ReferenceExecutor;
  invariantExecutor: InvariantExecutor;
  customRuleExecutor: CustomRuleExecutor;
  metadataExecutor: MetadataExecutor;
  bestPracticeValidator: BestPracticeValidator;
  questionnaireRegistry: QuestionnaireContextRegistry;
  supportingResources?: SupportingResourceRegistry;
  valuesetValidator?: ValueSetValidator;
  sdFHIRPathExecutor: SDFHIRPathExecutor;
  terminologyResourceValidator: TerminologyResourceValidator;
  strictMode: boolean;
  validationPackPolicy?: ValidationPackPolicyConfig;
  validateSingleResource: (
    resource: unknown,
    profileUrl: string,
    fhirVersion: 'R4' | 'R5' | 'R6',
    settings?: ValidationSettings,
    fhirClient?: FhirClientLike,
    organizationId?: number,
    serverId?: number,
    selectedRelease?: CustomRuleSelectedRelease | null,
  ) => Promise<ValidationIssue[]>;
}

export function createRecordsBatchValidationContext(options: {
  components: RecordsValidatorComponents;
  profileWarmupCoordinator: ProfileWarmupCoordinator;
  strictMode: boolean;
  validationPackPolicy?: ValidationPackPolicyConfig;
  validateSingleResource: RecordsBatchValidationContext['validateSingleResource'];
}): RecordsBatchValidationContext {
  const components = options.components;
  return {
    sdLoader: components.sdLoader,
    profileCache: components.profileCache,
    snapshotGenerator: components.snapshotGenerator,
    profileWarmupCoordinator: options.profileWarmupCoordinator,
    structuralExecutor: components.structuralExecutor,
    profileExecutor: components.profileExecutor,
    terminologyExecutor: components.terminologyExecutor,
    referenceExecutor: components.referenceExecutor,
    invariantExecutor: components.invariantExecutor,
    customRuleExecutor: components.customRuleExecutor,
    metadataExecutor: components.metadataExecutor,
    bestPracticeValidator: components.bestPracticeValidator,
    questionnaireRegistry: components.questionnaireRegistry,
    supportingResources: components.supportingResources,
    valuesetValidator: components.valuesetValidator,
    sdFHIRPathExecutor: components.sdFHIRPathExecutor,
    terminologyResourceValidator: components.terminologyResourceValidator,
    strictMode: options.strictMode,
    validationPackPolicy: options.validationPackPolicy,
    validateSingleResource: options.validateSingleResource,
  };
}

export function withOptionalPackageCatalogPreparation<T>(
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
  return withPackageCatalogPreparation(run);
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
      {
        sdLoader: context.sdLoader,
        snapshotGenerator: context.snapshotGenerator,
        profileCache: context.profileCache,
        fhirClient: options.fhirClient,
        structuralExecutor: context.structuralExecutor,
        profileExecutor: context.profileExecutor,
        terminologyExecutor: context.terminologyExecutor,
        referenceExecutor: context.referenceExecutor,
        invariantExecutor: context.invariantExecutor,
        customRuleExecutor: context.customRuleExecutor,
        metadataExecutor: context.metadataExecutor,
        bestPracticeValidator: context.bestPracticeValidator,
        questionnaireRegistry: context.questionnaireRegistry,
        supportingResources: context.supportingResources,
        valuesetValidator: context.valuesetValidator,
        sdFHIRPathExecutor: context.sdFHIRPathExecutor,
        terminologyResourceValidator: context.terminologyResourceValidator,
        strictMode: context.strictMode,
        validationPackPolicy: context.validationPackPolicy,
      },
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
    ? validate() : validateWithFreshProfileBasis(resource, options, validate));
  if (options.shouldStop?.()) throw new BatchValidationAbortedError();
  return result;
}

async function validateWithFreshProfileBasis(
  resource: unknown,
  options: BatchValidationOptions,
  validate: () => Promise<MultiAspectValidateResult>,
): Promise<MultiAspectValidateResult> {
  try {
    return await withPackageCatalogPreparation(validate);
  } catch (error) {
    if (!(error instanceof PreparedProfileBasisChangedError)) throw error;
  }
  if (options.shouldStop?.()) throw new BatchValidationAbortedError();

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
  const profile = result.aspects.find(aspect => aspect.aspect === 'profile');
  const aspects = profile
    ? result.aspects.map(aspect => aspect === profile ? {
      ...aspect, issues: [...aspect.issues, issue],
      ...(aspect.evidenceIssues ? { evidenceIssues: [...aspect.evidenceIssues, issue] } : {}),
    } : aspect)
    : [...result.aspects, { aspect: 'profile', validationTime: 0, isValid: true, issues: [issue] }];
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
  const validate = buildMultiAspectValidateCallback(
    {
      sdLoader: context.sdLoader,
      snapshotGenerator: context.snapshotGenerator,
      profileCache: context.profileCache,
      fhirClient: options.fhirClient,
      structuralExecutor: context.structuralExecutor,
      profileExecutor: context.profileExecutor,
      terminologyExecutor: context.terminologyExecutor,
      referenceExecutor: context.referenceExecutor,
      invariantExecutor: context.invariantExecutor,
      customRuleExecutor: context.customRuleExecutor,
      metadataExecutor: context.metadataExecutor,
      bestPracticeValidator: context.bestPracticeValidator,
      questionnaireRegistry: context.questionnaireRegistry,
      sdFHIRPathExecutor: context.sdFHIRPathExecutor,
      terminologyResourceValidator: context.terminologyResourceValidator,
      strictMode: context.strictMode,
      validationPackPolicy: context.validationPackPolicy,
    },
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

function profileSourcesByResource(resources: unknown[], options: BatchValidationOptions) {
  const sources = options.profileSources
    ?? (options.profileUrl ? resources.map(() => 'explicit-run' as const) : undefined);
  return sources ? new Map(resources.map((resource, index) => [resource, sources[index]])) : undefined;
}

function profileApplicationsByResource(resources: unknown[], options: BatchValidationOptions) {
  return options.profileApplications
    ? new Map(resources.map((resource, index) => [resource, options.profileApplications![index]])) : undefined;
}
