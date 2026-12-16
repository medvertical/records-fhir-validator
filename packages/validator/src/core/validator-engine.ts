import { ImmutableProfileMetadataScope, withBatchProfileMetadataCache, withProfileReferenceBatchSnapshot, withProfileReferenceInventorySnapshot } from '../validation-dependency-snapshot.js';
import { createValidationCanonicalAliasContext, withValidationCanonicalAliases } from './validation-canonical-alias-context.js';
import type { ValidationIssue, EngineValidationSettings as ValidationSettings } from '@records-fhir/validation-types';
import type { StructureDefinitionLoader } from './structure-definition-loader.js';
import type { TerminologyProvider, TerminologyResolutionWithProviderConfig } from '../terminology/terminology-provider.js';
import type { FhirClientLike } from './profile-loader-utils.js';
import type { BatchValidationOptions } from './batch-validator.js';
import type { AnomalyFinding, AnomalyDetectorConfig } from '../validators/anomaly-detector.js';
import {
  createValidatorInstanceDiContext,
  resolveRecordsValidatorConfig,
  runWithValidatorInstanceDi,
  type RecordsValidatorConfig,
  type ValidatorInstanceDiContext,
} from './validator-engine-config.js';
import {
  createRecordsValidatorComponents,
  type RecordsValidatorComponents,
} from './validator-engine-components.js';
import { validateRecordsResourceStructure } from './validator-structure-validation.js';
import {
  validateRecordsAspects,
  validateRecordsBatch,
  createRecordsBatchValidationContext,
  withOptionalPackageCatalogPreparation,
  type RecordsBatchValidationContext,
} from './validator-batch-validation.js';
import { createSingleResourceRecursiveValidation, validateRecordsResource } from './validator-single-resource-validation.js';
import type { RecordsSingleResourceValidationInput } from './validator-single-resource-pipeline.js';
import { createSingleResourceConformanceSession, type SingleResourceConformanceFactory } from './single-resource-profile-conformance.js';
import { checkRecordsValidatorAvailability } from './validator-initialization.js';
import type { ReferenceResolver } from '../validators/slicing-validator.js';
import type { FhirResourceRecord } from '../reference/bundle-reference-types.js';
import { isFhirResource, type FhirResource } from './fhir-resource.js';
import type { MultiAspectValidateResult } from './multi-aspect-types.js';
import { ProfileWarmupCoordinator } from './profile-warmup-coordinator.js';
import { BundleReferenceIndexCache, validateRecordsBundleEntries } from './validator-bundle-entry-runtime.js';
import { ValidatorRuntimeControls } from './validator-runtime-controls.js';
import type { CustomRuleSelectedRelease } from '../custom-rules/applicability.js';
import type { LaunchContextMap } from '../validators/questionnaire-sdc-expressions.js';
import type { BundleValidationRule } from './bundle-validation-rules.js';
import { resolveTerminologySourceContext } from './validator-terminology-snapshot-context.js';
import { withSnapshotProfileChecks } from './snapshot-profile-checks.js';
import { createReferenceResourceFetcher } from '../reference/reference-resource-fetcher.js';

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

  async validateBatch(
    resources: unknown[],
    options: BatchValidationOptions = {}
  ): Promise<Map<unknown, ValidationIssue[]> | Map<unknown, MultiAspectValidateResult>> {
    return this.runDi(async () => {
    const validationOptions = { ...options, selectedRelease: options.selectedRelease === undefined ? options.fhirVersion ?? 'R4' : options.selectedRelease };
    const terminologyContext = await resolveTerminologySourceContext(options);
    return withValidationCanonicalAliases(this.canonicalAliasContext, () => withSnapshotProfileChecks(terminologyContext, () => this.components.valuesetValidator.withSourceContext(terminologyContext, async () => {
    await this.waitForInitialization();
    this.runtimeControls.applySettings(validationOptions.settings as ValidationSettings | undefined);

    const run = () => validateRecordsBatch(resources, validationOptions, this.createBatchValidationContext());
    // A bounded capture may need a fresh run. Keep callback-bearing batches on
    // per-resource captures while sharing only bounded package metadata.
    const capturedRun = () => options.onResourceValidated || options.onEmbeddedResourceValidated || options.scheduleValidation
      ? withBatchProfileMetadataCache(run) : withProfileReferenceBatchSnapshot(run);
    if (!terminologyContext.terminologySnapshotSha256) return capturedRun();
    this.components.sdLoader.setProfileResolutionContext(terminologyContext, validationOptions.settings);
    return this.immutableProfileMetadata.run(this.components.sdLoader.getDependencyCaptureScope(), capturedRun);
    }), resources));
    });
  }

  async validateAspects(
    resource: unknown,
    options: BatchValidationOptions,
  ): Promise<MultiAspectValidateResult> {
    return this.runDi(async () => {
    const validationOptions = { ...options, selectedRelease: options.selectedRelease === undefined ? options.fhirVersion ?? 'R4' : options.selectedRelease };
    const terminologyContext = await resolveTerminologySourceContext(options);
    return withValidationCanonicalAliases(this.canonicalAliasContext, () => withSnapshotProfileChecks(terminologyContext, () => this.components.valuesetValidator.withSourceContext(terminologyContext, async () => {
    await this.waitForInitialization();
    this.runtimeControls.applySettings(validationOptions.settings as ValidationSettings | undefined);
    return validateRecordsAspects(resource, validationOptions, this.createBatchValidationContext());
    }), [resource]));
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
          withOptionalPackageCatalogPreparation([resource], { profileUrl, terminologySnapshotSha256: terminologyContext.terminologySnapshotSha256, recursionDepth }, run))), [resource]));
    });
  }

  private async validateWithInput(
    input: RecordsSingleResourceValidationInput,
    recursionDepth: number,
    options: { skipEmbeddedValidation?: boolean; skipBundleEntries?: boolean; skipGovernance?: boolean } = {},
    conformanceSession?: SingleResourceConformanceFactory,
  ): Promise<ValidationIssue[]> {
    await this.waitForInitialization();
    this.runtimeControls.applySettings(input.settings);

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
