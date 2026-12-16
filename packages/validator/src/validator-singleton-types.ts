import type { RecordsValidator } from './core/validator-engine.js';
import type { FhirClientLike } from './core/profile-loader-utils.js';
import type {
  PublicBatchValidationOptions,
  PublicFhirVersion,
  PublicValidationInput,
  PublicValidationRequest,
  PublicValidationResult,
} from './public-validation-api.js';
import type { ValidationIssue, EngineValidationSettings as ValidationSettings } from '@records-fhir/validation-types';
import type { AnomalyDetectorConfig, AnomalyFinding } from './validators/anomaly-detector.js';
import type { TerminologyProvider, TerminologyResolutionWithProviderConfig } from './terminology/terminology-provider.js';
import type { CustomRuleSelectedRelease } from './custom-rules/applicability.js';
import type { RecordsValidatorConfig } from './core/validator-engine-config.js';
import type { LaunchContextMap } from './validators/questionnaire-sdc-expressions.js';
import type { BundleValidationRule } from './core/bundle-validation-rules.js';

/** Trusted in-process host configuration for a scoped validator. */
export interface RecordsValidatorRuntimeConfiguration {
  /** Change the key whenever the effective instance configuration changes. */
  readonly key: string;
  readonly config: Readonly<RecordsValidatorConfig>;
  readonly fhirVersion?: PublicFhirVersion;
}

export type RecordsBatchValidationOptions =
  Omit<NonNullable<Parameters<RecordsValidator['validateBatch']>[1]>, 'fhirVersion' | 'selectedRelease'> & {
    fhirVersion?: PublicFhirVersion;
    selectedRelease?: CustomRuleSelectedRelease | null;
  };

export interface RecordsValidatorRuntimeLease {
  ready(): Promise<void>;
  loadProfileWithSnapshot(
    profileUrl: string,
    fhirVersion?: PublicFhirVersion,
  ): ReturnType<RecordsValidator['loadProfileWithSnapshot']>;
  resetProfileWarmupState(): Promise<void>;
  release(): void;
}

export interface RecordsValidationRequest extends PublicValidationRequest {
  referenceResolver?: Parameters<RecordsValidator['validate']>[5];
  launchContext?: LaunchContextMap;
  bundleRules?: ReadonlyArray<BundleValidationRule>;
  organizationId?: number;
  runtimeScopeKey?: string;
  serverId?: number;
}

export interface RecordsValidatorValidation {
  validateRequest(request: RecordsValidationRequest, runtime?: RecordsValidatorRuntimeConfiguration): Promise<ValidationIssue[]>;
  /** @deprecated Use validateRequest() so optional values cannot be shifted accidentally. */
  validate(
    resource: unknown,
    profileUrl?: string,
    fhirVersion?: PublicFhirVersion,
    settings?: ValidationSettings,
    fhirClient?: FhirClientLike,
    referenceResolver?: Parameters<RecordsValidator['validate']>[5],
    organizationId?: number,
    runtimeScopeKey?: string,
    serverId?: number,
  ): Promise<ValidationIssue[]>;
  validateMetadata(...args: Parameters<RecordsValidator['validateMetadata']>): ReturnType<RecordsValidator['validateMetadata']>;
  validateStructure(
    resource: unknown,
    fhirVersion?: PublicFhirVersion,
    recursionDepth?: number,
    launchContext?: LaunchContextMap,
  ): ReturnType<RecordsValidator['validateStructure']>;
  validateBatch(
    resources: Parameters<RecordsValidator['validateBatch']>[0],
    options?: RecordsBatchValidationOptions,
    runtime?: RecordsValidatorRuntimeConfiguration,
  ): ReturnType<RecordsValidator['validateBatch']>;
  validateAspects(
    resource: Parameters<RecordsValidator['validateAspects']>[0],
    options: RecordsBatchValidationOptions,
    runtime?: RecordsValidatorRuntimeConfiguration,
  ): ReturnType<RecordsValidator['validateAspects']>;
  validateAll(inputs: PublicValidationInput[], options?: PublicBatchValidationOptions): Promise<PublicValidationResult[]>;
  detectAnomalies(resources: unknown[], config?: Partial<AnomalyDetectorConfig>): Promise<AnomalyFinding[]>;
}

export interface RecordsValidatorInspection {
  isCreated(): boolean;
  isInitialized(): Promise<boolean>;
  isAvailable(): boolean;
  isProfileSupported(
    profileUrl: string,
    fhirVersion?: PublicFhirVersion,
    runtimeScopeKey?: string,
  ): ReturnType<RecordsValidator['isProfileSupported']>;
  waitForInitialization(): ReturnType<RecordsValidator['waitForInitialization']>;
  getSdLoader(
    fhirVersion?: PublicFhirVersion,
    runtimeScopeKey?: string,
  ): Promise<ReturnType<RecordsValidator['getSdLoader']>>;
  loadProfileWithSnapshot(
    profileUrl: string,
    fhirVersion?: PublicFhirVersion,
    runtimeScopeKey?: string,
  ): ReturnType<RecordsValidator['loadProfileWithSnapshot']>;
  registerQuestionnaire(
    questionnaire: { item?: unknown },
    fhirVersion?: PublicFhirVersion,
    runtimeScopeKey?: string,
  ): Promise<boolean>;
  registerSupportingResource?(
    resource: unknown,
    fhirVersion?: PublicFhirVersion,
    runtimeScopeKey?: string,
  ): Promise<boolean>;
  getQuestionnaire(
    canonicalOrRef: Parameters<RecordsValidator['getQuestionnaire']>[0],
    fhirVersion?: PublicFhirVersion,
    runtimeScopeKey?: string,
  ): Promise<ReturnType<RecordsValidator['getQuestionnaire']>>;
  getConstraintDiagnostics(): Promise<ReturnType<RecordsValidator['getConstraintDiagnostics']>>;
  getFHIRPathCacheStats(): ReturnType<RecordsValidator['getFHIRPathCacheStats']>;
  getPinnedCanonicalCount(): ReturnType<RecordsValidator['getPinnedCanonicalCount']>;
  getPinnedCanonicalFingerprint(): ReturnType<RecordsValidator['getPinnedCanonicalFingerprint']>;
}

export interface RecordsValidatorAdministration {
  configureTerminologyResolution(config: Partial<TerminologyResolutionWithProviderConfig> & { provider: TerminologyProvider }): Promise<void>;
  configureTerminologyResolution(config: TerminologyResolutionWithProviderConfig): Promise<void>;
  /** Scoped invalidation retires matching runtimes; in-flight leases stay isolated on the old instances. */
  clearTerminologyCache(options?: { runtimeScopePrefix: string }): Promise<ReturnType<RecordsValidator['clearTerminologyCache']>>;
  registerTerminologyResource(
    resource: unknown,
    fhirVersion?: PublicFhirVersion,
    runtimeScopeKey?: string,
  ): Promise<ReturnType<RecordsValidator['registerTerminologyResource']>>;
  clearConstraintDiagnostics(): Promise<ReturnType<RecordsValidator['clearConstraintDiagnostics']>>;
  clearFHIRPathCaches(): Promise<void>;
  clearProfileCache(): Promise<ReturnType<RecordsValidator['clearProfileCache']> | undefined>;
  resetProfileWarmupState(): Promise<void>;
  evictProfile(
    profileUrl: string,
    fhirVersion?: PublicFhirVersion,
  ): ReturnType<RecordsValidator['evictProfile']> | undefined;
  setPinnedCanonicals(...args: Parameters<RecordsValidator['setPinnedCanonicals']>): Promise<ReturnType<RecordsValidator['setPinnedCanonicals']>>;
}

export interface RecordsValidatorSingleton
  extends RecordsValidatorValidation, RecordsValidatorInspection, RecordsValidatorAdministration {}
