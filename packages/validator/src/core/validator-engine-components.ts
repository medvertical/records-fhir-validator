import type { ValidationIssue, EngineValidationSettings as ValidationSettings } from '@records-fhir/validation-types';
import { ProfileCache } from '../cache/profile-cache.js';
import { BatchValidationAbortedError, createValidationSourceContext, type BatchValidationOptions } from './batch-validator.js';
import { withIssuesSchemaVersion } from './context-questionnaire-resolution.js';
import { CustomRuleExecutor, InvariantExecutor, MetadataExecutor, ProfileExecutor, ReferenceExecutor, StructuralExecutor, TerminologyExecutor } from './executors/index.js';
import { SupportingResourceRegistry } from './implementation-guide-conformance.js';
import { buildMultiAspectValidateCallback } from './multi-aspect-validate-callback.js';
import { PreparedProfileBasisChangedError, withPackageCatalogPreparation } from './package-catalog-preparation.js';
import { transformedPreparedProfileDefinition } from './prepared-profile-definitions.js';
import { groupResourcesByProfile, isRecord, loadProfileWithSnapshot, preloadProfiles, resourceTypeOf, shouldPrepareProfileBatch, type FhirClientLike, type ProfileWarmupCoordinator } from './profile-loader-utils.js';
import { QuestionnaireContextRegistry } from './questionnaire-context-registry.js';
import { registerSharedSnapshotGenerator, SnapshotGenerator } from './snapshot-generator.js';
import { StructureDefinitionLoader, type ProfileReferenceSource } from './structure-definition-loader.js';
import type { FhirVersionFamily, StructureDefinition } from './structure-definition-types.js';
import { createValidationErrorIssue, getDeclaredProfiles, type MultiAspectValidateResult } from './validation-utils.js';
import type { RecordsValidatorConfig } from './validator-engine-config.js';
import { isCustomRuleReleaseModelCoherent, type CustomRuleSelectedRelease } from '../custom-rules/applicability.js';
import { createValidationIssue } from '../issues/issue-factory.js';
import { logger } from '../logger.js';
import { copyProfilePackageProvenance } from '../package/canonical-pin-context.js';
import { governValidationIssues } from '../strictness/index.js';
import type { TerminologyResolutionWithProviderConfig } from '../terminology/terminology-provider.js';
import { createSafeValidationFailureMessage, terminologyTargetMetadata } from '../utils/sensitive-logging-metadata.js';
import { isFullValidationDependencySnapshotActive } from '../validation-dependency-snapshot.js';
import type { ValidationPackPolicyConfig } from '../validation-pack/validation-pack-routing.js';
import { AnomalyDetector } from '../validators/anomaly-cohort-detectors.js';
import { BestPracticeValidator } from '../validators/best-practice-validator.js';
import { TerminologyResourceValidator } from '../validators/codesystem-resource-validator.js';
import { ConstraintValidator } from '../validators/constraint-validator.js';
import { ElementRulesValidator } from '../validators/deep-profile-validator.js';
import { ExtensionValidator } from '../validators/extension-validator.js';
import { ProfileDatePolicyValidator } from '../validators/fhirpath-sandbox.js';
import { SDFHIRPathExecutor } from '../validators/sd-fhirpath-executor.js';
import { SlicingValidator } from '../validators/slicing-validator.js';
import { TypeValidator } from '../validators/type-validator.js';
import { ValueSetCache } from '../validators/valueset-cache.js';
import { ValueSetPackageLoader } from '../validators/valueset-package-loader.js';
import { ValueSetValidator } from '../validators/valueset-validator.js';

export interface ValidatorCoreComponents {
  profileCache: ProfileCache;
  sdLoader: StructureDefinitionLoader;
  typeValidator: TypeValidator;
  extensionValidator: ExtensionValidator;
  slicingValidator: SlicingValidator;
  constraintValidator: ConstraintValidator;
  valuesetValidator: ValueSetValidator;
  elementRulesValidator: ElementRulesValidator;
  snapshotGenerator: SnapshotGenerator;
  sdFHIRPathExecutor: SDFHIRPathExecutor;
  terminologyResourceValidator: TerminologyResourceValidator;
}

export interface ValidatorCoreRuntime {
  components: ValidatorCoreComponents;
  terminologyCache: ValueSetCache;
}

export function createValidatorCoreRuntime(
  config: RecordsValidatorConfig,
): ValidatorCoreRuntime {
  const profileCacheMaxEntries = config.profileCacheMaxEntries ?? 192;
  const profileCache = new ProfileCache(config.enableCaching, profileCacheMaxEntries);
  const sdLoader = new StructureDefinitionLoader(
    config.packageCachePath ?? '/tmp/fhir-packages',
    config.bundledProfilesPath,
    {
      autoDownload: config.autoDownload,
      allowedPackages: config.allowedPackages,
      packageVersionPins: config.packageVersionPins,
      profileRootPackagePins: config.profileRootPackagePins,
      profileVersionAliases: config.profileVersionAliases,
      allowScopedProfileVersionAliases: config.allowScopedProfileVersionAliases,
      profileDependencyAliases: config.profileDependencyAliases,
      maxCacheEntries: profileCacheMaxEntries,
      prewarmProfileSource: config.prewarmProfileSource,
      preloadPackageInventory: config.preloadPackageInventory,
    },
  );
  const typeValidator = new TypeValidator();
  const terminologyCache = new ValueSetCache();
  const valuesetValidator = new ValueSetValidator(terminologyCache, undefined, config.terminologyPackageDirectories);
  const sdFHIRPathExecutor = new SDFHIRPathExecutor(terminologyCache);
  const terminologyResourceValidator = new TerminologyResourceValidator(terminologyCache);
  const elementRulesValidator = new ElementRulesValidator();
  const snapshotGenerator = new SnapshotGenerator(sdLoader, Math.max(profileCacheMaxEntries, 256));
  registerSharedSnapshotGenerator(sdLoader, snapshotGenerator);
  const extensionValidator = new ExtensionValidator(
    sdLoader,
    typeValidator,
    valuesetValidator,
    elementRulesValidator,
    sdFHIRPathExecutor,
  );
  const sharedPackageLoader = valuesetValidator.getDefinitionLookup().packageLoader;
  const slicingValidator = new SlicingValidator({
    terminologyPackageDirectories: config.terminologyPackageDirectories,
    ...(sharedPackageLoader instanceof ValueSetPackageLoader ? { valueSetLoader: sharedPackageLoader } : {}),
  });
  slicingValidator.setTypeProfileResolver(async (
    url: string,
    fhirVersion: FhirVersionFamily = 'R4',
    referencingProfile?: ProfileReferenceSource,
  ) => {
    const structureDefinition = await sdLoader.loadReferencedProfile(url, referencingProfile, fhirVersion);
    if (!structureDefinition) return null;
    if (structureDefinition.snapshot?.element?.length) return structureDefinition;

    const elements = await snapshotGenerator.generateSnapshot(structureDefinition, { fhirVersion });
    if (elements.length === 0) return structureDefinition;
    const materialized = { ...structureDefinition, snapshot: { element: elements } };
    copyProfilePackageProvenance(structureDefinition, materialized);
    return transformedPreparedProfileDefinition(structureDefinition, materialized);
  });
  const constraintValidator = new ConstraintValidator(
    valuesetValidator,
    undefined,
    terminologyCache,
    undefined,
    valuesetValidator.getOperationCache(),
  );

  return {
    terminologyCache,
    components: {
      profileCache,
      sdLoader,
      typeValidator,
      extensionValidator,
      slicingValidator,
      constraintValidator,
      valuesetValidator,
      elementRulesValidator,
      snapshotGenerator,
      sdFHIRPathExecutor,
      terminologyResourceValidator,
    },
  };
}

export interface ValidatorExecutionComponents {
  structuralExecutor: StructuralExecutor;
  profileExecutor: ProfileExecutor;
  terminologyExecutor: TerminologyExecutor;
  referenceExecutor: ReferenceExecutor;
  invariantExecutor: InvariantExecutor;
  customRuleExecutor: CustomRuleExecutor;
  metadataExecutor: MetadataExecutor;
  bestPracticeValidator: BestPracticeValidator;
  anomalyDetector: AnomalyDetector;
  questionnaireRegistry: QuestionnaireContextRegistry;
  supportingResources: SupportingResourceRegistry;
}

export function createValidatorExecutionComponents(
  coreRuntime: ValidatorCoreRuntime,
  config: RecordsValidatorConfig = {},
): ValidatorExecutionComponents {
  const core = coreRuntime.components;
  const supportingResources = new SupportingResourceRegistry();
  const structuralExecutor = new StructuralExecutor(core.sdLoader, {
    elementRulesValidator: core.elementRulesValidator,
    typeValidator: core.typeValidator,
    valueSetValidator: core.valuesetValidator,
    valueSetCache: coreRuntime.terminologyCache,
  });
  const terminologyExecutor = new TerminologyExecutor(
    core.valuesetValidator,
    coreRuntime.terminologyCache,
    (url, fhirVersion) => core.sdLoader.loadProfile(url, fhirVersion),
    supportingResources,
    (url, source, fhirVersion) => core.sdLoader.loadReferencedProfile(url, source, fhirVersion),
  );

  return {
    structuralExecutor,
    profileExecutor: new ProfileExecutor(
      core.extensionValidator,
      core.slicingValidator,
      core.constraintValidator,
      config.profileDatePolicy ? new ProfileDatePolicyValidator(config.profileDatePolicy, config.packageVersionPins) : undefined,
      core.sdLoader,
      config.profileSupplements,
      supportingResources,
      core.sdFHIRPathExecutor,
    ),
    terminologyExecutor,
    referenceExecutor: new ReferenceExecutor(),
    invariantExecutor: new InvariantExecutor(supportingResources),
    customRuleExecutor: new CustomRuleExecutor(),
    metadataExecutor: new MetadataExecutor(),
    bestPracticeValidator: new BestPracticeValidator(),
    anomalyDetector: new AnomalyDetector(),
    questionnaireRegistry: new QuestionnaireContextRegistry(),
    supportingResources,
  };
}

type FhirVersion = 'R4' | 'R5' | 'R6';

export class ValidatorProfileAdministration {
  constructor(
    private readonly sdLoader: StructureDefinitionLoader,
    private readonly profileCache: ProfileCache,
    private readonly snapshotGenerator: SnapshotGenerator,
  ) {}

  async isProfileSupported(profileUrl: string, fhirVersion: FhirVersion): Promise<boolean> {
    return (await this.loadProfileWithSnapshot(profileUrl, fhirVersion)) !== null;
  }

  getSupportedProfiles(): string[] {
    return this.sdLoader.getAvailableProfiles();
  }

  getSdLoader(): StructureDefinitionLoader {
    return this.sdLoader;
  }

  loadProfileWithSnapshot(
    profileUrl: string,
    fhirVersion: FhirVersion,
  ): Promise<StructureDefinition | null> {
    return loadProfileWithSnapshot(
      this.sdLoader,
      this.profileCache,
      this.snapshotGenerator,
      profileUrl,
      fhirVersion,
    );
  }

  clearProfileCache(): void {
    this.sdLoader.clearCache();
    this.profileCache.clear();
    this.snapshotGenerator.clearCache();
    logger.info('[RecordsValidator] Profile cache cleared');
  }

  evictProfile(profileUrl: string, fhirVersion: FhirVersion): void {
    this.snapshotGenerator.evict(profileUrl);
    const exactPrefix = `${profileUrl}:${fhirVersion}:snapshot`;
    const baseUrl = profileUrl.split('|', 1)[0];
    const versionedPrefix = `${baseUrl}|`;
    this.profileCache.deleteMatching(key =>
      key === exactPrefix
      || key.startsWith(`${exactPrefix}:`)
      || (key.startsWith(versionedPrefix) && key.includes(`:${fhirVersion}:snapshot`)),
    );
  }

  setPinnedCanonicals(pinned: Map<string, string>): void {
    this.sdLoader.setPinnedCanonicals(pinned);
  }

  getPinnedCanonicalCount(): number {
    return this.sdLoader.getPinnedCanonicalCount();
  }

  getPinnedCanonicalFingerprint(): ReturnType<StructureDefinitionLoader['getPinnedCanonicalFingerprint']> {
    return this.sdLoader.getPinnedCanonicalFingerprint();
  }
}

export class ValidatorTerminologyAdministration {
  constructor(
    private readonly structuralExecutor: StructuralExecutor,
    private readonly terminologyExecutor: TerminologyExecutor,
    private readonly valueSetValidator: ValueSetValidator,
  ) {}

  configure(config: Partial<TerminologyResolutionWithProviderConfig>): void {
    this.terminologyExecutor.configureResolution(config);
    this.structuralExecutor.configureTerminologyResolution(config);
    this.valueSetValidator.setResolutionConfig(config);
    const scopedCount = config.servers?.filter(server =>
      server.preferredSystems && server.preferredSystems.length > 0
    ).length ?? 0;
    logger.debug('[RecordsValidator] Terminology resolution configured', {
      strategy: config.strategy,
      authType: config.auth?.type || 'none',
      serverCount: config.servers?.length || 0,
      scopedServerCount: scopedCount,
      ...terminologyTargetMetadata(config.serverUrl),
    });
  }

  clearCache(): void {
    this.terminologyExecutor.clearCache();
    this.valueSetValidator.clearCache();
    logger.info('[RecordsValidator] Terminology caches cleared');
  }

  registerExternalResource(resource: unknown, fhirVersion: 'R4' | 'R5' | 'R6'): boolean {
    return this.valueSetValidator.registerExternalTerminologyResource(resource, fhirVersion);
  }
}

export class ValidatorDirectAspectValidation {
  constructor(
    private readonly metadataExecutor: MetadataExecutor,
    private readonly referenceExecutor: ReferenceExecutor,
  ) {}

  async validateMetadata(resource: unknown): Promise<ValidationIssue[]> {
    try {
      return await this.metadataExecutor.validate({ resource });
    } catch (error: unknown) {
      logger.error('[RecordsValidator] Metadata validation failed');
      throw error;
    }
  }

  async validateReferences(
    resource: unknown,
    fhirClient?: FhirClientLike,
    fhirVersion?: 'R4' | 'R5' | 'R6',
  ): Promise<ValidationIssue[]> {
    try {
      return await this.referenceExecutor.validate({ resource, fhirClient, fhirVersion });
    } catch {
      logger.error('[RecordsValidator] Reference validation failed');
      return [createValidationErrorIssue(
        'reference',
        'validation-error',
        createSafeValidationFailureMessage('Reference validation'),
      )];
    }
  }
}

export interface ValidatorAdministrationComponents {
  profileAdministration: ValidatorProfileAdministration;
  directAspectValidation: ValidatorDirectAspectValidation;
  terminologyAdministration: ValidatorTerminologyAdministration;
}

export function createValidatorAdministrationComponents(
  core: ValidatorCoreComponents,
  execution: ValidatorExecutionComponents,
): ValidatorAdministrationComponents {
  return {
    profileAdministration: new ValidatorProfileAdministration(
      core.sdLoader,
      core.profileCache,
      core.snapshotGenerator,
    ),
    directAspectValidation: new ValidatorDirectAspectValidation(
      execution.metadataExecutor,
      execution.referenceExecutor,
    ),
    terminologyAdministration: new ValidatorTerminologyAdministration(
      execution.structuralExecutor,
      execution.terminologyExecutor,
      core.valuesetValidator,
    ),
  };
}

export interface RecordsValidatorComponents extends
  ValidatorCoreComponents,
  ValidatorExecutionComponents,
  ValidatorAdministrationComponents {}

export function createRecordsValidatorComponents(
  config: RecordsValidatorConfig,
): RecordsValidatorComponents {
  const coreRuntime = createValidatorCoreRuntime(config);
  const core = coreRuntime.components;
  const execution = createValidatorExecutionComponents(coreRuntime, config);
  const administration = createValidatorAdministrationComponents(core, execution);

  return {
    profileCache: core.profileCache,
    sdLoader: core.sdLoader,
    typeValidator: core.typeValidator,
    extensionValidator: core.extensionValidator,
    slicingValidator: core.slicingValidator,
    constraintValidator: core.constraintValidator,
    valuesetValidator: core.valuesetValidator,
    elementRulesValidator: core.elementRulesValidator,
    snapshotGenerator: core.snapshotGenerator,
    structuralExecutor: execution.structuralExecutor,
    profileExecutor: execution.profileExecutor,
    terminologyExecutor: execution.terminologyExecutor,
    referenceExecutor: execution.referenceExecutor,
    invariantExecutor: execution.invariantExecutor,
    customRuleExecutor: execution.customRuleExecutor,
    metadataExecutor: execution.metadataExecutor,
    bestPracticeValidator: execution.bestPracticeValidator,
    anomalyDetector: execution.anomalyDetector,
    questionnaireRegistry: execution.questionnaireRegistry,
    supportingResources: execution.supportingResources,
    sdFHIRPathExecutor: core.sdFHIRPathExecutor,
    terminologyResourceValidator: core.terminologyResourceValidator,
    profileAdministration: administration.profileAdministration,
    directAspectValidation: administration.directAspectValidation,
    terminologyAdministration: administration.terminologyAdministration,
  };
}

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

export function toMultiAspectExecutorDeps(
  context: RecordsBatchValidationContext,
  fhirClient: FhirClientLike | undefined,
) {
  return {
    sdLoader: context.sdLoader,
    snapshotGenerator: context.snapshotGenerator,
    profileCache: context.profileCache,
    fhirClient,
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
  };
}

export function profileSourcesByResource(resources: unknown[], options: BatchValidationOptions) {
  const sources = options.profileSources
    ?? (options.profileUrl ? resources.map(() => 'explicit-run' as const) : undefined);
  return sources ? new Map(resources.map((resource, index) => [resource, sources[index]])) : undefined;
}

export function profileApplicationsByResource(resources: unknown[], options: BatchValidationOptions) {
  return options.profileApplications
    ? new Map(resources.map((resource, index) => [resource, options.profileApplications![index]])) : undefined;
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
