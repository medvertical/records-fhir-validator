import type { ValidationIssue, EngineValidationSettings as ValidationSettings } from '@records-fhir/validation-types';
import type { ProfileCache } from '../cache/profile-cache.js';
import { executeBatchValidation, resolveTerminologySourceContext, type BatchValidationOptions } from './batch-validator.js';
import { withIssuesSchemaVersion } from './context-questionnaire-resolution.js';
import type { StructuralExecutor } from './executors/index.js';
import type { SupportingResourceRegistry } from './implementation-guide-conformance.js';
import { validateContainedResourceTree } from './multi-aspect-aspect-execution.js';
import { BundleReferenceIndexCache, createBundleCanonicalResolver, createBundleReferenceResolver, mapBundleEntryIssues, type BundleCanonicalResolver } from './multi-aspect-bundle-entry-validation.js';
import { buildMultiAspectValidateCallback } from './multi-aspect-validate-callback.js';
import { isPackageCatalogPreparationActive, PreparedProfileBasisChangedError, withPackageCatalogPreparation } from './package-catalog-preparation.js';
import { validateParametersResourceTree } from './parameters-resource-validation.js';
import { createProfileResourceTypeMismatchIssue, getIncompatibleProfileResourceType, isFhirResource, isUsableResourceBaseProfile, loadProfileWithSnapshot, ProfileWarmupCoordinator, resourceTypeOf, shouldPrepareProfileBatch, type FhirClientLike, type FhirResource } from './profile-loader-utils.js';
import type { QuestionnaireContextRegistry } from './questionnaire-context-registry.js';
import { withSnapshotProfileChecks } from './snapshot-element-merger.js';
import type { SnapshotGenerator } from './snapshot-generator.js';
import type { StructureDefinitionLoader } from './structure-definition-loader.js';
import { createValidationCanonicalAliasContext, withValidationCanonicalAliases, type StructureDefinition } from './structure-definition-types.js';
import { carryPatientNarrativeOrigins } from './validation-issue-dedupe-rule-predicates.js';
import { mergeDeclaredProfileIssues } from './validation-issue-dedupe.js';
import { createSingleResourceConformanceSession, type SingleResourceConformanceFactory } from './validation-orchestrator.js';
import { createValidationErrorIssue, getDeclaredProfiles, getValueAtPath, type MultiAspectValidateResult } from './validation-utils.js';
import { createRecordsBatchValidationContext, createRecordsValidatorComponents, profileApplicationsByResource, profileSourcesByResource, toMultiAspectExecutorDeps, validateRecordsAspects, type RecordsBatchValidationContext, type RecordsValidatorComponents } from './validator-engine-components.js';
import { createValidatorInstanceDiContext, resolveRecordsValidatorConfig, runWithValidatorInstanceDi, type RecordsValidatorConfig, type ValidatorInstanceDiContext } from './validator-engine-config.js';
import { checkRecordsValidatorAvailability, executeRecordsResourceValidation, finalizeGovernedResourceIssues, validateBundleEntryResources, type BundleValidationRule, type RecordsSingleResourceValidationContext, type RecordsSingleResourceValidationInput } from './validator-initialization.js';
import { ValidatorRuntimeControls } from './validator-runtime-controls.js';
import { createCustomRuleApplicabilityUnknownIssue, isCustomRuleReleaseModelCoherent, normalizeCustomRuleSelectedRelease, type CustomRuleSelectedRelease } from '../custom-rules/applicability.js';
import { createProfileUnreadable } from '../issues/issue-factory.js';
import { logger } from '../logger.js';
import type { ProfileSourceContext } from '../persistence/index.js';
import type { FhirResourceRecord } from '../reference/bundle-reference-finder.js';
import { createReferenceResourceFetcher } from '../reference/reference-resource-fetcher.js';
import { governValidationIssues } from '../strictness/index.js';
import type { TerminologyProvider, TerminologyResolutionWithProviderConfig } from '../terminology/terminology-provider.js';
import { createSafeValidationFailureMessage, profileCanonicalMetadata, validationFailureMetadata } from '../utils/sensitive-logging-metadata.js';
import { ImmutableProfileMetadataScope, isFullValidationDependencySnapshotActive, withBatchProfileMetadataCache, withProfileReferenceBatchSnapshot, withProfileReferenceInventorySnapshot } from '../validation-dependency-snapshot.js';
import { evaluateTopLevelPackPrecheck, type ValidationPackPolicyConfig } from '../validation-pack/validation-pack-routing.js';
import type { AnomalyDetectorConfig, AnomalyFinding } from '../validators/anomaly-cohort-detectors.js';
import { withQuestionnaireLookup } from '../validators/questionnaire-derivation-validator.js';
import type { LaunchContextMap } from '../validators/questionnaire-sdc-expressions.js';
import type { ReferenceResolver } from '../validators/slicing-validator.js';

export async function validateRecordsResource(
  input: RecordsSingleResourceValidationInput,
  context: RecordsSingleResourceValidationContext,
): Promise<ValidationIssue[]> {
  const {
    resource,
    profileUrl,
    fhirVersion,
    selectedRelease,
    settings,
    fhirClient,
    referenceResourceFetcher,
    referenceResolver,
    bundleCanonicalResolver,
    enclosingBundle,
    containingResource,
    launchContext,
    organizationId,
    serverId,
  } = input;
  if (!isCustomRuleReleaseModelCoherent(selectedRelease, fhirVersion)) {
    return withIssuesSchemaVersion([createCustomRuleApplicabilityUnknownIssue(
      resourceTypeOf(resource), undefined, normalizeCustomRuleSelectedRelease(selectedRelease), 'release-model-mismatch',
    )], fhirVersion);
  }
  const startTime = Date.now();
  const executionInput: RecordsSingleResourceValidationInput = {
    resource,
    profileUrl,
    fhirVersion,
    selectedRelease: selectedRelease === undefined ? fhirVersion : selectedRelease,
    settings,
    fhirClient,
    referenceResourceFetcher,
    referenceResolver,
    bundleCanonicalResolver,
    enclosingBundle,
    containingResource,
    launchContext,
    organizationId,
    serverId,
  };

  try {
    if (context.validationPackPolicy && isFhirResource(resource) && !containingResource && !enclosingBundle) {
      const effectiveProfile = profileUrl ?? getDeclaredProfiles(resource)[0] ?? `http://hl7.org/fhir/StructureDefinition/${resource.resourceType}`;
      const precheck = evaluateTopLevelPackPrecheck(resource, effectiveProfile, context.validationPackPolicy);
      if (precheck) {
        const resultIssues = context.skipGovernance
          ? [precheck.issue]
          : governValidationIssues([precheck.issue], {
            settings,
            fallbackAspect: precheck.fallbackAspect,
            validationPackPolicy: context.validationPackPolicy,
          }).resultIssues;
        return withIssuesSchemaVersion(resultIssues, fhirVersion);
      }
    }
    // Recursive child passes run with skipGovernance=true so full 5-stage
    // governance (best-practice, strictness, pack policies, advisor rules,
    // publication escalation) runs exactly once at the top-level boundary.
    let resolvedStructureDef: StructureDefinition | undefined;
    const issues = await executeRecordsResourceValidation(executionInput, {
      ...context,
      onStructureDef: sd => { resolvedStructureDef = sd; },
    }, startTime);
    if (profileUrl == null && isFhirResource(resource)) {
      for (const profile of getDeclaredProfiles(resource).slice(1)) {
        mergeDeclaredProfileIssues(issues, await context.validateAgainstProfile(resource, profile, fhirVersion));
      }
    }
    if (context.skipGovernance) {
      return carryPatientNarrativeOrigins([issues], withIssuesSchemaVersion(issues, fhirVersion));
    }
    const governed = governValidationIssues(issues, {
      settings,
      fallbackAspect: 'profile',
      validationPackPolicy: context.validationPackPolicy,
    });
    return withIssuesSchemaVersion(
      finalizeGovernedResourceIssues(issues, governed.resultIssues, resolvedStructureDef, fhirVersion),
      fhirVersion,
    );
  } catch (error) {
    logger.error(
      '[RecordsValidator] Validation failed',
      validationFailureMetadata(error),
    );
    return withIssuesSchemaVersion([createValidationErrorIssue(
      'profile',
      'validation-error',
      createSafeValidationFailureMessage('Validation'),
    )], fhirVersion);
  }
}

export function createSingleResourceRecursiveValidation(
  input: RecordsSingleResourceValidationInput,
  context: {
    recursionDepth: number;
    maxDepth: number;
    skipEmbeddedValidation?: boolean;
    validate(input: RecordsSingleResourceValidationInput, recursionDepth: number, skipEmbeddedValidation?: boolean): Promise<ValidationIssue[]>;
  },
): Pick<RecordsSingleResourceValidationContext,
  'validateContainedResourcesIfNeeded' | 'validateParametersResourcesIfNeeded' | 'validateAgainstProfile'> {
  const validateEmbedded = (
    resource: FhirResourceRecord, profileUrl: string, recursionDepth: number,
    containingResource: Record<string, unknown>, skipEmbeddedValidation = false,
  ) => context.validate({ ...input, resource, profileUrl, containingResource }, recursionDepth, skipEmbeddedValidation);
  return {
    validateContainedResourcesIfNeeded: target => context.skipEmbeddedValidation ? Promise.resolve([]) : validateContainedResourceTree(target, {
      recursionDepth: context.recursionDepth, maxDepth: context.maxDepth,
      validate: (embedded, profile, nextDepth, skipEmbeddedValidation = false) =>
        validateEmbedded(embedded, profile, nextDepth, target, skipEmbeddedValidation),
    }),
    validateParametersResourcesIfNeeded: (target, structureDef) => context.skipEmbeddedValidation ? Promise.resolve([]) : validateParametersResourceTree(target, {
      recursionDepth: context.recursionDepth, maxDepth: context.maxDepth, structureDef,
      validate: (embedded, profile, nextDepth, skipEmbeddedValidation = false) =>
        validateEmbedded(embedded, profile, nextDepth, embedded, skipEmbeddedValidation),
    }),
    validateAgainstProfile: (target, profile) =>
      validateEmbedded(target, profile, context.recursionDepth, input.containingResource ?? target, true),
  };
}

export interface StructureProfileValidationDeps {
  sdLoader: StructureDefinitionLoader;
  profileCache: ProfileCache;
  snapshotGenerator: SnapshotGenerator;
  structuralExecutor: StructuralExecutor;
}

export async function validateStructureProfile(
  resource: FhirResource,
  profileUrl: string,
  fhirVersion: 'R4' | 'R5' | 'R6',
  deps: StructureProfileValidationDeps,
): Promise<ValidationIssue[]> {
  logger.debug('[RecordsValidator] Checking structure profile', profileCanonicalMetadata(profileUrl));

  let loadedStructureDef = await loadProfileWithSnapshot(
    deps.sdLoader,
    deps.profileCache,
    deps.snapshotGenerator,
    profileUrl,
    fhirVersion,
  );

  if (!loadedStructureDef) {
    logger.warn('[RecordsValidator] Failed to load structure profile', profileCanonicalMetadata(profileUrl));
    return [];
  }

  const incompatibleProfileType = getIncompatibleProfileResourceType(
    loadedStructureDef,
    resource.resourceType,
    fhirVersion,
  );
  const issues: ValidationIssue[] = [];
  let effectiveProfileUrl = profileUrl;
  if (incompatibleProfileType) {
    effectiveProfileUrl = `http://hl7.org/fhir/StructureDefinition/${resource.resourceType}`;
    try {
      loadedStructureDef = await loadProfileWithSnapshot(
        deps.sdLoader, deps.profileCache, deps.snapshotGenerator, effectiveProfileUrl, fhirVersion,
      );
    } catch (error: unknown) {
      return [
        createProfileResourceTypeMismatchIssue(profileUrl, resource.resourceType, incompatibleProfileType, false),
        createProfileUnreadable({ profileUrl: effectiveProfileUrl, resourceType: resource.resourceType,
          reason: 'structural-profile', error }),
      ];
    }
    const usableBase = isUsableResourceBaseProfile(loadedStructureDef, resource.resourceType, fhirVersion);
    issues.push(createProfileResourceTypeMismatchIssue(
      profileUrl, resource.resourceType, incompatibleProfileType, usableBase,
    ));
    if (!usableBase) return issues;
  }
  if (!loadedStructureDef?.snapshot?.element) return issues;

  const requiredFieldIssues = await deps.structuralExecutor.validateRequiredFields(
    resource,
    loadedStructureDef,
    effectiveProfileUrl,
    getValueAtPath,
    fhirVersion,
  );
  const { validateChoiceTypeProperties } = await import(
    '../validators/choice-type-property-validator.js'
  );

  return [
    ...issues,
    ...requiredFieldIssues,
    ...validateChoiceTypeProperties(resource, loadedStructureDef),
  ];
}

interface ValidateStructureDeps extends StructureProfileValidationDeps {
  questionnaireRegistry: QuestionnaireContextRegistry;
  maxBundleEntryDepth: number;
  launchContext?: LaunchContextMap;
  validateBundleEntries(
    bundle: FhirResource,
    fhirVersion: 'R4' | 'R5' | 'R6',
    recursionDepth: number
  ): Promise<ValidationIssue[]>;
}

export async function validateRecordsResourceStructure(
  resource: unknown,
  fhirVersion: 'R4' | 'R5' | 'R6',
  recursionDepth: number,
  deps: Omit<ValidateStructureDeps, 'validateBundleEntries'>,
): Promise<ValidationIssue[]> {
  const runStructure = (target: unknown, version: 'R4' | 'R5' | 'R6', depth: number): Promise<ValidationIssue[]> =>
    validateResourceStructure(target, version, depth, {
      ...deps,
      validateBundleEntries: async (bundle, entryVersion, nextDepth) => {
        const entries = Array.isArray(bundle.entry) ? bundle.entry : [];
        const out: ValidationIssue[] = [];
        for (let i = 0; i < entries.length; i++) {
          const entry = entries[i];
          const entryResource = entry && typeof entry === 'object' ? (entry as Record<string, unknown>).resource : undefined;
          if (!isFhirResource(entryResource)) continue;
          const entryIssues = await runStructure(entryResource, entryVersion, nextDepth);
          out.push(...mapBundleEntryIssues(entryIssues, {
            entryIndex: i,
            resourceType: entryResource.resourceType,
            resourceId: typeof entryResource.id === 'string' && entryResource.id ? entryResource.id : undefined,
          }).parentIssues);
        }
        return out;
      },
    });
  return runStructure(resource, fhirVersion, recursionDepth);
}

export async function validateResourceStructure(
  resource: unknown,
  fhirVersion: 'R4' | 'R5' | 'R6',
  recursionDepth: number,
  deps: ValidateStructureDeps
): Promise<ValidationIssue[]> {
  const startTime = Date.now();
  const issues: ValidationIssue[] = [];

  try {
    if (!isFhirResource(resource)) {
      return withIssuesSchemaVersion([createValidationErrorIssue(
        'structural',
        'missing-resourcetype',
        'Resource is missing resourceType field',
      )], fhirVersion);
    }

    const declaredProfiles = getDeclaredProfiles(resource);
    const baseUrl = `http://hl7.org/fhir/StructureDefinition/${resource.resourceType}`;
    const profilesToValidate = declaredProfiles.length > 0 ? declaredProfiles : [baseUrl];

    logger.debug(`[RecordsValidator] Validating ${resource.resourceType} structure against ${profilesToValidate.length} profile(s)`);

    for (const profileUrl of profilesToValidate) {
      issues.push(...await validateStructureProfile(resource, profileUrl, fhirVersion, deps));
    }

    issues.push(...await validatePostStructureRules(resource, fhirVersion, recursionDepth, deps));

    const validationTime = Date.now() - startTime;
    logger.debug(`[RecordsValidator] Validated structure in ${validationTime}ms (${issues.length} issues)`);

    return withIssuesSchemaVersion(issues, fhirVersion);
  } catch {
    logger.error('[RecordsValidator] Structure validation failed');
    return withIssuesSchemaVersion([createValidationErrorIssue(
      'structural',
      'validation-error',
      createSafeValidationFailureMessage('Structure validation'),
    )], fhirVersion);
  }
}

async function validatePostStructureRules(
  resource: FhirResource,
  fhirVersion: 'R4' | 'R5' | 'R6',
  recursionDepth: number,
  deps: ValidateStructureDeps
): Promise<ValidationIssue[]> {
  const contextQ = resource.resourceType === 'QuestionnaireResponse'
    ? deps.questionnaireRegistry.resolveForResponse(resource)
    : undefined;

  const issues = [
    ...withQuestionnaireLookup(
      url => deps.questionnaireRegistry.get(url),
      () => deps.structuralExecutor.validateResourceIdAndArrays(resource, contextQ, {
        warnOnUnresolvedQuestionnaireReference: true,
        launchContext: deps.launchContext,
      }, fhirVersion),
    ),
    ...(await deps.structuralExecutor.validateCompliesWith(resource, fhirVersion)),
  ];

  if (resource.resourceType === 'Bundle') {
    issues.push(...await deps.structuralExecutor.validateBundle(resource, fhirVersion));

    if (recursionDepth < deps.maxBundleEntryDepth) {
      issues.push(...await deps.validateBundleEntries(resource, fhirVersion, recursionDepth + 1));
    }
  }

  return issues;
}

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

export { BundleReferenceIndexCache };

interface ValidatorBundleEntryRuntime {
  sdLoader: StructureDefinitionLoader;
  profileCache: ProfileCache;
  snapshotGenerator: SnapshotGenerator;
  structuralExecutor: StructuralExecutor;
  maxDepth: number;
  bundleProfileUrl?: string;
  bundleRules?: ReadonlyArray<BundleValidationRule>;
  supportingResources?: SupportingResourceRegistry;
  governChildIssues?: (issues: ValidationIssue[]) => ValidationIssue[];
  childGovernance?: {
    settings?: ValidationSettings;
    validationPackPolicy?: ValidationPackPolicyConfig;
  };
  validateResource: (
    resource: FhirResource,
    profileUrl: string | undefined,
    fhirVersion: 'R4' | 'R5' | 'R6',
    referenceResolver: ReferenceResolver | null,
    bundleCanonicalResolver: BundleCanonicalResolver | null,
    recursionDepth: number,
    skipEmbeddedValidation: boolean,
    referenceIndexCache: BundleReferenceIndexCache,
  ) => Promise<ValidationIssue[]>;
}

export async function validateRecordsBundleEntries(
  bundle: FhirResource,
  fhirVersion: 'R4' | 'R5' | 'R6',
  recursionDepth: number,
  runtime: ValidatorBundleEntryRuntime,
  referenceIndexCache = new BundleReferenceIndexCache(),
): Promise<ValidationIssue[]> {
  const bundleCanonicalResolver = createBundleCanonicalResolver(bundle, referenceIndexCache);
  return validateBundleEntryResources(bundle, fhirVersion, recursionDepth, {
    sdLoader: runtime.sdLoader,
    profileCache: runtime.profileCache,
    snapshotGenerator: runtime.snapshotGenerator,
    maxDepth: runtime.maxDepth,
    bundleProfileUrl: runtime.bundleProfileUrl,
    bundleRules: runtime.bundleRules,
    supportingResources: runtime.supportingResources,
    structuralExecutor: runtime.structuralExecutor,
    governChildIssues: runtime.governChildIssues ?? (runtime.childGovernance
      ? issues => governValidationIssues(issues, {
        settings: runtime.childGovernance?.settings,
        fallbackAspect: 'profile',
        validationPackPolicy: runtime.childGovernance?.validationPackPolicy,
      }).resultIssues
      : undefined),
    validateResource: (resource, profileUrl, version, skipEmbeddedValidation = false) => runtime.validateResource(
      resource,
      profileUrl,
      version,
      createBundleReferenceResolver(bundle, resource, referenceIndexCache),
      bundleCanonicalResolver,
      recursionDepth + 1,
      skipEmbeddedValidation,
      referenceIndexCache,
    ),
    validateNestedBundleEntries: (nestedBundle, version, nextDepth) =>
      validateRecordsBundleEntries(
        nestedBundle,
        version,
        nextDepth,
        runtime,
        referenceIndexCache,
      ),
  });
}

export type { RecordsValidatorConfig, ValidationContext } from './validator-engine-config.js';

export class RecordsValidator {
  private config: RecordsValidatorConfig;
  private readonly instanceDi: ValidatorInstanceDiContext | undefined;
  private readonly canonicalAliasContext: ReturnType<typeof createValidationCanonicalAliasContext>;
  private readonly components: RecordsValidatorComponents;
  private available: boolean = false;
  private initializationPromise: Promise<void>;
  private readonly profileWarmupCoordinator = new ProfileWarmupCoordinator();
  private readonly runtimeControls: ValidatorRuntimeControls;
  private readonly immutableProfileMetadata = new ImmutableProfileMetadataScope();

  constructor(config: RecordsValidatorConfig = {}) {
    this.config = resolveRecordsValidatorConfig(config);
    this.instanceDi = createValidatorInstanceDiContext(this.config);
    this.canonicalAliasContext = createValidationCanonicalAliasContext(this.config.canonicalAliases);

    const initialTx = this.config.terminologyResolution || this.config.terminologyProvider
      ? { ...this.config.terminologyResolution, ...(this.config.terminologyProvider ? { provider: this.config.terminologyProvider } : {}) }
      : undefined;
    this.components = this.runDi(() => createRecordsValidatorComponents(this.config));
    this.runtimeControls = this.runDi(() => new ValidatorRuntimeControls(
      this.components,
      this.profileWarmupCoordinator,
      initialTx,
      this.config.packageVersionPins,
    ));
    this.initializationPromise = this.initialize();
  }

  private runDi<T>(operation: () => T): T {
    return runWithValidatorInstanceDi(this.instanceDi, operation);
  }

  private async initialize(): Promise<void> {
    this.available = await this.runDi(() => checkRecordsValidatorAvailability(this.components.sdLoader));
  }

  async waitForInitialization(): Promise<void> { await this.initializationPromise; }
  isAvailable(): boolean { return this.available; }

  private runWithSettings<T>(
    settings: ValidationSettings | undefined,
    run: () => T,
    profileContext?: ProfileSourceContext,
  ): T {
    if (typeof this.runtimeControls.withRequestSettings === 'function') {
      return this.runtimeControls.withRequestSettings(settings, run, profileContext);
    }
    this.runtimeControls.applySettings(settings);
    return run();
  }

  async validateBatch(
    resources: unknown[],
    options: BatchValidationOptions = {}
  ): Promise<Map<unknown, ValidationIssue[]> | Map<unknown, MultiAspectValidateResult>> {
    return this.runDi(async () => {
    const validationOptions = { ...options, selectedRelease: options.selectedRelease === undefined ? options.fhirVersion ?? 'R4' : options.selectedRelease };
    const terminologyContext = await resolveTerminologySourceContext(options);
    return withValidationCanonicalAliases(this.canonicalAliasContext, () => withSnapshotProfileChecks(terminologyContext, () => this.components.valuesetValidator.withSourceContext(terminologyContext, () =>
      this.runWithSettings(
        validationOptions.settings as ValidationSettings | undefined,
        async () => {
          await this.waitForInitialization();
          const run = () => validateRecordsBatch(resources, validationOptions, this.createBatchValidationContext());
          // A bounded capture may need a fresh run. Keep callback-bearing batches on
          // per-resource captures while sharing only bounded package metadata.
          const capturedRun = () => options.onResourceValidated || options.onEmbeddedResourceValidated || options.scheduleValidation
            ? withBatchProfileMetadataCache(run) : withProfileReferenceBatchSnapshot(run);
          if (!terminologyContext.terminologySnapshotSha256) return capturedRun();
          return this.immutableProfileMetadata.run(this.components.sdLoader.getDependencyCaptureScope(), capturedRun);
        },
        terminologyContext,
      ),
    ), resources));
    });
  }

  async validateAspects(
    resource: unknown,
    options: BatchValidationOptions,
  ): Promise<MultiAspectValidateResult> {
    return this.runDi(async () => {
    const validationOptions = { ...options, selectedRelease: options.selectedRelease === undefined ? options.fhirVersion ?? 'R4' : options.selectedRelease };
    const terminologyContext = await resolveTerminologySourceContext(options);
    return withValidationCanonicalAliases(this.canonicalAliasContext, () => withSnapshotProfileChecks(terminologyContext, () => this.components.valuesetValidator.withSourceContext(terminologyContext, () =>
      this.runWithSettings(validationOptions.settings as ValidationSettings | undefined, async () => {
        await this.waitForInitialization();
        return validateRecordsAspects(resource, validationOptions, this.createBatchValidationContext());
      }, terminologyContext),
    ), [resource]));
    });
  }

  private createBatchValidationContext(): RecordsBatchValidationContext {
    return createRecordsBatchValidationContext({
      components: this.components,
      profileWarmupCoordinator: this.profileWarmupCoordinator,
      strictMode: this.config.strictMode || false,
      validationPackPolicy: this.config.validationPackPolicy,
      validateSingleResource: (target, profileUrl, version, settings, client, orgId, serverId, selectedRelease) =>
        this.validate(target, profileUrl, version, settings, client, undefined, orgId, serverId, 0, selectedRelease),
    });
  }

  async validate(
    resource: unknown,
    profileUrl?: string,
    fhirVersion: 'R4' | 'R5' | 'R6' = 'R4',
    settings?: ValidationSettings,
    fhirClient?: FhirClientLike,
    referenceResolver?: ReferenceResolver | null,
    organizationId?: number,
    serverId?: number,
    recursionDepth: number = 0,
    selectedRelease: CustomRuleSelectedRelease | null = fhirVersion,
    launchContext?: LaunchContextMap,
    bundleRules?: ReadonlyArray<BundleValidationRule>,
  ): Promise<ValidationIssue[]> {
    return this.runDi(async () => {
      const terminologyContext = await resolveTerminologySourceContext({ organizationId, serverId, fhirVersion, settings });
      const run = () => this.validateWithInput({ resource, profileUrl, fhirVersion, selectedRelease, settings, fhirClient, referenceResolver, launchContext, bundleRules, organizationId, serverId }, recursionDepth);
      return withValidationCanonicalAliases(this.canonicalAliasContext, () => withSnapshotProfileChecks(terminologyContext, () => withProfileReferenceInventorySnapshot(() =>
        this.components.valuesetValidator.withSourceContext(terminologyContext, () =>
          this.runWithSettings(settings, () =>
            withOptionalPackageCatalogPreparation([resource], { profileUrl, terminologySnapshotSha256: terminologyContext.terminologySnapshotSha256, recursionDepth }, run),
            terminologyContext,
          ),
        )), [resource]));
    });
  }

  private async validateWithInput(
    input: RecordsSingleResourceValidationInput,
    recursionDepth: number,
    options: { skipEmbeddedValidation?: boolean; skipBundleEntries?: boolean; skipGovernance?: boolean } = {},
    conformanceSession?: SingleResourceConformanceFactory,
  ): Promise<ValidationIssue[]> {
    await this.waitForInitialization();

    if (isFhirResource(input.resource) && input.resource.resourceType === 'Bundle' && !input.bundleReferenceIndexCache) {
      input = { ...input, bundleReferenceIndexCache: new BundleReferenceIndexCache() };
    }
    if (input.fhirClient && !input.referenceResourceFetcher) {
      const referenceResourceFetcher = createReferenceResourceFetcher(input.fhirClient);
      if (referenceResourceFetcher) {
        input = { ...input, referenceResourceFetcher };
      }
    }

    const conformance = conformanceSession ?? createSingleResourceConformanceSession(
      {
        ...this.components,
        fhirClient: input.fhirClient,
        strictMode: this.config.strictMode || false,
        validationPackPolicy: this.config.validationPackPolicy,
      },
      input,
    );

    return validateRecordsResource(input, {
      sdLoader: this.components.sdLoader,
      profileCache: this.components.profileCache,
      snapshotGenerator: this.components.snapshotGenerator,
      structuralExecutor: this.components.structuralExecutor,
      profileExecutor: this.components.profileExecutor,
      terminologyExecutor: this.components.terminologyExecutor,
      invariantExecutor: this.components.invariantExecutor,
      customRuleExecutor: this.components.customRuleExecutor,
      metadataExecutor: this.components.metadataExecutor,
      referenceExecutor: this.components.referenceExecutor,
      bestPracticeValidator: this.components.bestPracticeValidator,
      terminologyResourceValidator: this.components.terminologyResourceValidator,
      valuesetValidator: this.components.valuesetValidator,
      questionnaireRegistry: this.components.questionnaireRegistry,
      supportingResources: this.components.supportingResources,
      skipMandatedProfiles: options.skipEmbeddedValidation,
      strictMode: this.config.strictMode || false,
      validationPackPolicy: this.config.validationPackPolicy,
      skipGovernance: options.skipGovernance,
      createProfileConformance: conformanceInput => conformance(conformanceInput, recursionDepth),
      validateBundleEntriesIfNeeded: (target, version) =>
        options.skipEmbeddedValidation || options.skipBundleEntries
          ? Promise.resolve([]) : this.validateBundleEntriesIfNeeded(target, version, recursionDepth, input, conformance),
      ...createSingleResourceRecursiveValidation(input, {
        recursionDepth, maxDepth: RecordsValidator.BUNDLE_ENTRY_MAX_DEPTH,
        skipEmbeddedValidation: options.skipEmbeddedValidation,
        validate: (embeddedInput, nextDepth, skipEmbeddedValidation = false) =>
          this.validateWithInput(embeddedInput, nextDepth, { skipEmbeddedValidation, skipGovernance: true }, conformance),
      }),
    });
  }

  private async validateBundleEntriesIfNeeded(
    resource: unknown,
    fhirVersion: 'R4' | 'R5' | 'R6',
    recursionDepth: number,
    input: RecordsSingleResourceValidationInput,
    conformance?: SingleResourceConformanceFactory,
  ): Promise<ValidationIssue[]> {
    if (recursionDepth >= RecordsValidator.BUNDLE_ENTRY_MAX_DEPTH || !isFhirResource(resource) || resource.resourceType !== 'Bundle' || !Array.isArray(resource.entry)) {
      return [];
    }
    return this.validateBundleEntries(resource, fhirVersion, recursionDepth, input, conformance);
  }

  private static readonly BUNDLE_ENTRY_MAX_DEPTH = 3;

  async validateStructure(
    resource: unknown,
    fhirVersion: 'R4' | 'R5' | 'R6' = 'R4',
    recursionDepth: number = 0,
    launchContext?: LaunchContextMap,
  ): Promise<ValidationIssue[]> {
    return this.runDi(async () => {
      await this.waitForInitialization();
      return withProfileReferenceInventorySnapshot(() =>
        validateRecordsResourceStructure(resource, fhirVersion, recursionDepth, {
          sdLoader: this.components.sdLoader,
          profileCache: this.components.profileCache,
          snapshotGenerator: this.components.snapshotGenerator,
          structuralExecutor: this.components.structuralExecutor,
          questionnaireRegistry: this.components.questionnaireRegistry,
          maxBundleEntryDepth: RecordsValidator.BUNDLE_ENTRY_MAX_DEPTH,
          launchContext,
        }),
      );
    });
  }

  private async validateBundleEntries(
    bundle: FhirResource,
    fhirVersion: 'R4' | 'R5' | 'R6',
    recursionDepth: number,
    input?: RecordsSingleResourceValidationInput,
    conformance?: SingleResourceConformanceFactory,
  ): Promise<ValidationIssue[]> {
    return validateRecordsBundleEntries(bundle, fhirVersion, recursionDepth, {
      sdLoader: this.components.sdLoader,
      profileCache: this.components.profileCache,
      snapshotGenerator: this.components.snapshotGenerator,
      maxDepth: RecordsValidator.BUNDLE_ENTRY_MAX_DEPTH,
      structuralExecutor: this.components.structuralExecutor,
      bundleProfileUrl: input?.profileUrl,
      bundleRules: input?.bundleRules,
      supportingResources: this.components.supportingResources,
      childGovernance: {
        settings: input?.settings,
        validationPackPolicy: this.config.validationPackPolicy,
      },
      validateResource: (resource, profileUrl, version, referenceResolver, bundleCanonicalResolver, nextDepth, skipEmbeddedValidation, bundleReferenceIndexCache) =>
        this.validateWithInput(
          { ...input, resource, profileUrl, fhirVersion: version, referenceResolver, bundleCanonicalResolver,
            bundleReferenceIndexCache, bundleRules: undefined, enclosingBundle: bundle, containingResource: resource },
          nextDepth, { skipEmbeddedValidation, skipBundleEntries: true, skipGovernance: true }, conformance,
        ),
    }, input?.bundleReferenceIndexCache);
  }

  async validateMetadata(resource: unknown): Promise<ValidationIssue[]> {
    return this.runDi(async () => {
      await this.waitForInitialization();
      return this.components.directAspectValidation.validateMetadata(resource);
    });
  }

  async validateReferences(resource: unknown, fhirClient?: FhirClientLike, fhirVersion?: 'R4' | 'R5' | 'R6'): Promise<ValidationIssue[]> {
    return this.runDi(() => this.components.directAspectValidation.validateReferences(resource, fhirClient, fhirVersion));
  }

  async isProfileSupported(profileUrl: string, fhirVersion: 'R4' | 'R5' | 'R6' = 'R4'): Promise<boolean> {
    return this.runDi(async () => {
      await this.waitForInitialization();
      return withValidationCanonicalAliases(this.canonicalAliasContext,
        () => this.runtimeControls.isProfileSupported(profileUrl, fhirVersion));
    });
  }

  getSupportedProfiles(): string[] { return this.runDi(() => this.runtimeControls.getSupportedProfiles()); }
  getSdLoader(): StructureDefinitionLoader { return this.runtimeControls.getSdLoader(); }

  async loadProfileWithSnapshot(profileUrl: string, fhirVersion: 'R4' | 'R5' | 'R6' = 'R4') {
    return this.runDi(() => withValidationCanonicalAliases(this.canonicalAliasContext,
      () => this.runtimeControls.loadProfileWithSnapshot(profileUrl, fhirVersion)));
  }

  registerQuestionnaire(questionnaire: unknown): boolean { return this.runDi(() => this.runtimeControls.registerQuestionnaire(questionnaire)); }
  registerSupportingResource(resource: unknown): boolean { return this.runDi(() => this.runtimeControls.registerSupportingResource(resource)); }
  async prewarmQuestionnaireAnswerValueSets(questionnaire: unknown, fhirVersion?: 'R4' | 'R5' | 'R6'): Promise<void> {
    await this.runDi(() => this.runtimeControls.prewarmQuestionnaireAnswerValueSets(questionnaire, fhirVersion));
  }
  getQuestionnaire(canonicalOrRef: string | undefined | null): FhirResourceRecord | null { return this.runtimeControls.getQuestionnaire(canonicalOrRef); }

  configureTerminologyResolution(config: Partial<TerminologyResolutionWithProviderConfig> & { provider: TerminologyProvider }): void;
  configureTerminologyResolution(config: TerminologyResolutionWithProviderConfig): void;
  configureTerminologyResolution(config: Partial<TerminologyResolutionWithProviderConfig>): void { this.runDi(() => this.runtimeControls.configureTerminologyResolution(config)); }
  clearTerminologyCache(): void { this.runDi(() => this.runtimeControls.clearTerminologyCache()); }

  registerTerminologyResource(resource: unknown, fhirVersion: 'R4' | 'R5' | 'R6' = 'R4'): boolean {
    return this.runDi(() => this.runtimeControls.registerTerminologyResource(resource, fhirVersion));
  }

  getConstraintDiagnostics(): ReturnType<RecordsValidatorComponents['constraintValidator']['getDiagnostics']> { return this.runtimeControls.getConstraintDiagnostics(); }
  clearConstraintDiagnostics(): void { this.runtimeControls.clearConstraintDiagnostics(); }
  getFHIRPathCacheStats() { return this.runtimeControls.getFHIRPathCacheStats(); }
  clearFHIRPathCaches(): void { this.runtimeControls.clearFHIRPathCaches(); }
  clearProfileCache(): void { this.runDi(() => { this.immutableProfileMetadata.clear(); this.runtimeControls.clearProfileCache(); }); }
  resetProfileWarmupState(): void { this.runtimeControls.resetProfileWarmupState(); }
  evictProfile(profileUrl: string, fhirVersion: 'R4' | 'R5' | 'R6' = 'R4'): void { this.runDi(() => this.runtimeControls.evictProfile(profileUrl, fhirVersion)); }
  setPinnedCanonicals(pinned: Map<string, string>): void { this.runDi(() => this.runtimeControls.setPinnedCanonicals(pinned)); }
  getPinnedCanonicalCount(): number { return this.runtimeControls.getPinnedCanonicalCount(); }
  getPinnedCanonicalFingerprint(): ReturnType<StructureDefinitionLoader['getPinnedCanonicalFingerprint']> { return this.runtimeControls.getPinnedCanonicalFingerprint(); }
  detectAnomalies(resources: unknown[], config?: Partial<AnomalyDetectorConfig>): AnomalyFinding[] { return this.runDi(() => this.runtimeControls.detectAnomalies(resources, config)); }
}
