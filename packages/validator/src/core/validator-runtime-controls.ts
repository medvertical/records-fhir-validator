import {
  clearUnresolvedQuestionnaireValueSets,
  prewarmQuestionnaireAnswerValueSets,
} from '../questionnaire-valueset-prewarm.js';
import type { FhirResourceRecord } from '../reference/bundle-reference-types.js';
import type { EngineValidationSettings as ValidationSettings } from '@records-fhir/validation-types';
import {
  AnomalyDetector,
  type AnomalyDetectorConfig,
  type AnomalyFinding,
} from '../validators/anomaly-detector.js';
import { combineFHIRPathCacheStats } from '../validators/fhirpath-cache-diagnostics.js';
import type { TerminologyResolutionConfig } from '../validators/valueset-validator.js';
import type { TerminologyProvider, TerminologyResolutionWithProviderConfig } from '../terminology/terminology-provider.js';
import type { ProfileWarmupCoordinator } from './profile-warmup-coordinator.js';
import type { StructureDefinitionLoader } from './structure-definition-loader.js';
import type { RecordsValidatorComponents } from './validator-engine-components.js';
import {
  applyProfileLoadingSettings,
  buildTerminologyResolutionConfig,
} from './validator-runtime-settings.js';

type FhirVersion = 'R4' | 'R5' | 'R6';

/** Operational controls exposed by RecordsValidator, separate from validation execution. */
export class ValidatorRuntimeControls {
  private configuredProvider?: TerminologyProvider;
  private configuredStrategy?: TerminologyResolutionConfig['strategy'];

  constructor(
    private readonly components: RecordsValidatorComponents,
    private readonly profileWarmupCoordinator: ProfileWarmupCoordinator,
    initialTerminologyConfig?: Partial<TerminologyResolutionWithProviderConfig>,
    private readonly basePackageVersionPins?: Readonly<Record<string, string>>,
  ) {
    if (initialTerminologyConfig) {
      this.configureTerminologyResolution(initialTerminologyConfig);
    }
  }

  applySettings(settings?: ValidationSettings): void {
    if (!settings) return;
    applyProfileLoadingSettings(this.components.sdLoader, settings, this.basePackageVersionPins);
    const txConfig: Partial<TerminologyResolutionWithProviderConfig> = buildTerminologyResolutionConfig(settings);
    if (this.configuredProvider && !('provider' in txConfig)) {
      txConfig.provider = this.configuredProvider;
      if (!settings.terminologyResolution?.snapshot && !settings.terminologyResolution?.strategy && txConfig.strategy === 'local-only') {
        txConfig.strategy = this.configuredStrategy ?? 'local-first';
      }
    }
    this.components.terminologyAdministration.configure(txConfig);
  }

  isProfileSupported(profileUrl: string, fhirVersion: FhirVersion): Promise<boolean> {
    return this.components.profileAdministration.isProfileSupported(profileUrl, fhirVersion);
  }

  getSupportedProfiles(): string[] {
    return this.components.profileAdministration.getSupportedProfiles();
  }

  getSdLoader(): StructureDefinitionLoader {
    return this.components.profileAdministration.getSdLoader();
  }

  loadProfileWithSnapshot(profileUrl: string, fhirVersion: FhirVersion) {
    return this.components.profileAdministration.loadProfileWithSnapshot(profileUrl, fhirVersion);
  }

  registerQuestionnaire(questionnaire: unknown): boolean {
    return this.components.questionnaireRegistry.register(questionnaire);
  }

  registerSupportingResource(resource: unknown): boolean {
    return this.components.supportingResources.register(resource);
  }

  async prewarmQuestionnaireAnswerValueSets(questionnaire: unknown, fhirVersion?: FhirVersion): Promise<void> {
    await prewarmQuestionnaireAnswerValueSets(
      questionnaire,
      valueSetUrl => fhirVersion
        ? this.components.valuesetValidator.prewarmValueSet(valueSetUrl, fhirVersion)
        : this.components.valuesetValidator.prewarmValueSet(valueSetUrl),
      typeof this.components.valuesetValidator.getDefinitionLookup === 'function'
        ? this.components.valuesetValidator.getDefinitionLookup().cache
        : undefined,
      fhirVersion,
    );
  }

  getQuestionnaire(canonicalOrRef: string | undefined | null): FhirResourceRecord | null {
    return this.components.questionnaireRegistry.get(canonicalOrRef);
  }

  configureTerminologyResolution(config: Partial<TerminologyResolutionWithProviderConfig>): void {
    if ('provider' in config) {
      this.configuredProvider = config.provider;
    }
    if (config.strategy) {
      this.configuredStrategy = config.strategy;
    }
    this.components.terminologyAdministration.configure(config);
  }

  clearTerminologyCache(): void {
    this.components.slicingValidator.clearPreparationCaches();
    this.components.terminologyAdministration.clearCache();
    if (typeof this.components.valuesetValidator.getDefinitionLookup === 'function') {
      clearUnresolvedQuestionnaireValueSets(this.components.valuesetValidator.getDefinitionLookup().cache);
    }
  }

  registerTerminologyResource(resource: unknown, fhirVersion: FhirVersion): boolean {
    return this.components.terminologyAdministration.registerExternalResource(resource, fhirVersion);
  }

  getConstraintDiagnostics(): ReturnType<RecordsValidatorComponents['constraintValidator']['getDiagnostics']> {
    return this.components.constraintValidator.getDiagnostics();
  }

  clearConstraintDiagnostics(): void {
    this.components.constraintValidator.clearDiagnostics();
  }

  getFHIRPathCacheStats() {
    return combineFHIRPathCacheStats(
      this.components.constraintValidator.getExpressionCacheStats(),
      this.components.sdFHIRPathExecutor.getExpressionCacheStats(),
    );
  }

  clearFHIRPathCaches(): void {
    this.components.constraintValidator.clearExpressionCache();
    this.components.sdFHIRPathExecutor.clearExpressionCache();
  }

  clearProfileCache(): void {
    this.components.slicingValidator.clearPreparationCaches();
    this.components.supportingResources?.clear();
    this.components.profileAdministration.clearProfileCache();
  }

  resetProfileWarmupState(): void {
    this.profileWarmupCoordinator.reset();
  }

  evictProfile(profileUrl: string, fhirVersion: FhirVersion): void {
    this.components.slicingValidator.clearPreparationCaches();
    this.components.profileAdministration.evictProfile(profileUrl, fhirVersion);
  }

  setPinnedCanonicals(pinned: Map<string, string>): void {
    this.components.slicingValidator.clearPreparationCaches();
    this.components.profileAdministration.setPinnedCanonicals(pinned);
  }

  getPinnedCanonicalCount(): number {
    return this.components.profileAdministration.getPinnedCanonicalCount();
  }

  getPinnedCanonicalFingerprint(): ReturnType<StructureDefinitionLoader['getPinnedCanonicalFingerprint']> {
    return this.components.profileAdministration.getPinnedCanonicalFingerprint();
  }

  detectAnomalies(
    resources: unknown[],
    config?: Partial<AnomalyDetectorConfig>,
  ): AnomalyFinding[] {
    if (config) return new AnomalyDetector(config).detect(resources);
    return this.components.anomalyDetector.detect(resources);
  }
}
