export type {
  EngineValidationAspect,
  ValidationAspect,
  ValidationSeverity,
  ValidationStrictness,
  ValidationStatus,
  ValidationAction,
  StructuralValidationEngine,
  ProfileValidationEngine,
  TerminologyValidationEngine,
  ReferenceValidationEngine,
  InvariantValidationEngine,
  CustomRuleValidationEngine,
  MetadataValidationEngine,
  ServerStatus,
  FHIRVersion
} from './enums.js';

export type { ValidationAspectType } from './aspect-enums.js';
export {
  FindingSource,
  type FindingAspectType,
  type FindingSourceSeverityCounts,
  type FindingSourceSummary,
  type FindingSourceType,
} from './finding-source.js';

export {
  DEFAULT_VALIDATION_STRICTNESS,
  ENGINE_VALIDATION_ASPECTS,
  VALIDATION_ASPECTS,
  VALIDATION_ASPECT_LABELS,
  VALIDATION_ASPECT_DESCRIPTIONS,
  isErrorValidationSeverity,
  isInformationValidationSeverity,
} from './enums.js';

export {
  CANONICAL_CUSTOM_RULE_ASPECT,
  normalizeValidationAspect,
  normalizeValidationAspects,
  normalizeValidationSettings
} from './aspect-aliases.js';

export type {
  ValidationIssue,
  ValidationIssueTarget,
  ValidationError,
  ValidationRetryInfo,
  ValidationRetryAttempt
} from './messages.js';

export { calculateValidationIssueScore } from './scoring.js';
export type {
  ValidationResult,
  ValidationAspectResult,
  EnhancedValidationSummary,
  ValidationProgress,
  ValidationRunSummary,
  ValidationMetrics,
} from './results.js';

export type {
  ValidationIssueResourceTypeMetricsV1,
  ValidationIssueSeverityMetricsV1,
  ValidationIssueSummaryMetrics,
  ValidationIssueSummaryScopeV1,
  ValidationIssueSummarySeverity,
  ValidationIssueSummaryV1,
} from './issue-summary.js';

export type {
  ProfileSourcesConfig,
  ValidationAspectConfig,
  TerminologyServer,
  TerminologyServerCapabilities,
  TerminologyAuthConfig,
  CircuitBreakerConfig,
  EngineValidationSettings,
  EngineValidationSettingsUpdate,
  ValidationSettings,
  ValidationSettingsUpdate,
  ValidationSettingsValidationResult,
  FHIRResourceTypeConfig,
  AdvancedTerminologyConfig,
  MiiPreset,
  MiiValidationSettings,
  ProfileApplicationSource,
  ImposedProfilePolicy,
  ImposedProfilesConfig,
  AdvisorRule,
  AdvisorRuleApplication,
  AdvisorRuleMatch,
  AdvisorRuleTransform
} from './settings.js';

export type {
  CredentialPresenceHints,
  PublicTerminologyAuthConfig,
  PublicTerminologyServer,
  PublicEngineValidationSettings,
  PublicValidationSettings,
} from './settings-public.js';

export { PERFORMANCE_LIMITS } from './settings.js';

export {
  COMMON_FHIR_RESOURCE_TYPES,
  CONFORMANCE_RESOURCE_TYPES,
  R4_ALL_RESOURCE_TYPES,
  R5_ALL_RESOURCE_TYPES,
  R4_DEFAULT_INCLUDED_RESOURCE_TYPES,
  R5_DEFAULT_INCLUDED_RESOURCE_TYPES,
  type CommonFhirResourceType,
} from './settings-types.js';

export {
  DEFAULT_ENGINE_VALIDATION_SETTINGS_R4,
  DEFAULT_ENGINE_VALIDATION_SETTINGS_R5,
  DEFAULT_VALIDATION_SETTINGS_R4,
  DEFAULT_VALIDATION_SETTINGS_R5,
  DEFAULT_ADVANCED_TERMINOLOGY,
  VALIDATION_CONFIGS,
  DEFAULT_TERMINOLOGY_SERVERS,
  DEFAULT_CIRCUIT_BREAKER_CONFIG,
  DEFAULT_CACHE_CONFIG,
  createEhds2026ValidationSettings,
  createMii2026ValidationSettings,
  FHIR_CORE_PACKAGE_SET,
  FHIR_CORE_PACKAGE_VERSIONS,
  FHIR_CORE_EXTENSION_PACKAGE_SET,
  FHIR_CORE_EXTENSION_PACKAGE_VERSIONS,
  FHIR_CORE_TERMINOLOGY_PACKAGE_SET,
  FHIR_CORE_TERMINOLOGY_PACKAGE_VERSIONS,
  HL7_EU_EHDS_2026_IG_PACKAGES,
  HL7_EU_EHDS_2026_PACKAGE_SET,
  HL7_EU_EHDS_2026_PACKAGE_VERSIONS,
  HL7_EU_EPS_XTEHR_REFERENCE_PACKAGE,
  IPS_PACKAGE_VERSION,
  MII_2026_IG_PACKAGES,
  MII_2026_PACKAGE_SET,
  MII_2026_PACKAGE_VERSIONS,
  type FhirPackagePin,
  type Mii2026ValidationSettingsOverrides,
  type MiiTerminologyMode
} from './settings-defaults.js';

export {
  BUNDLED_PROFILE_PRESETS,
  getBundledProfilePlan,
  isBundledProfilePreset,
  parseBundledProfilePreset,
  type BundledProfilePlan,
  type BundledProfilePreset,
} from './defaults/bundled-profile-plan.js';

export {
  validatePerformanceSettings,
  validateResourceTypeSettings,
  validateResourceTypeSettingsForVersion,
  validateValidationSettings,
} from './settings-validators.js';

export {
  applySettingsCrossFieldRules,
  DEFAULT_PROFILE_SOURCES_CONFIG,
  EngineAspectsSchema,
  EnginePackageDownloadConfigSchema,
  EnginePerformanceConfigSchema,
  EngineValidationSettingsObjectSchema,
  EngineValidationSettingsSchema,
  EngineValidationSettingsUpdateSchema,
  normalizeProfileSourcesConfig,
  parseEngineSettings,
  parseEngineSettingsUpdate,
  parseSettings,
  parseSettingsUpdate,
  ResourceTypesConfigSchema,
  safeParseEngineSettings,
  safeParseEngineSettingsUpdate,
  safeParseSettings,
  safeParseSettingsUpdate,
  ValidationSettingsSchema,
  ValidationSettingsUpdateSchema,
} from './settings-schema.js';

export {
  getAllResourceTypesForVersion,
  getDefaultIncludedTypesForVersion,
  isResourceTypeAvailableInVersion,
  getUnavailableResourceTypes,
  getR5SpecificResourceTypes,
  migrateResourceTypesForVersion,
  getEffectiveResourceTypes,
  shouldValidateResourceType,
} from './settings-transformers.js';

export {
  getDefaultPerformanceSettings,
  getDefaultResourceTypeSettings,
  getDefaultEngineValidationSettingsForVersion,
  getDefaultEngineValidationSettings,
  createDefaultEngineValidationSettings,
  getDefaultValidationSettingsForVersion,
  getDefaultValidationSettings,
  createDefaultValidationSettings,
  resetToDefaultSettings,
  isDefaultSettings,
  getEnabledAspects,
  isAspectEnabled,
  getAspectSeverity,
} from './settings-utils.js';

export type {
  MessageSignatureComponents,
  MessageSignatureResult,
  RawValidationMessage,
  NormalizedValidationMessage,
  ValidationResultPerAspectDTO,
  AggregatedValidationResult,
  ValidationMessageGroupDTO,
  ValidationGroupMemberDTO,
  ResourceMessagesDTO,
  ValidationSettingsSnapshot
} from './dtos.js';

export {
  computeValidationScore,
  aggregateAspectScores,
  normalizeCanonicalPath,
  normalizeMessageText
} from './dtos.js';

export {
  buildSecretFreeEngineSettingsCacheProjection,
  buildSecretFreeValidationSettingsCacheProjection,
  buildNormalizedEngineAspectProjection,
  buildNormalizedAspectProjection,
  buildNormalizedValidationCopyProjection,
  buildSecretFreeTerminologyAuthProjection,
  buildNormalizedTerminologyServersProjection,
  buildNormalizedTerminologyResolutionProjection,
  buildNormalizedImposedProfilesProjection,
  buildNormalizedRecursiveReferenceProjection,
  buildNormalizedEnginePackageDownloadProjection,
  buildNormalizedPackageDownloadProjection,
  buildNormalizedAdvisorRuleProjection,
  buildNormalizedResourceTypesProjection,
} from './settings-cache-projection.js';

export { removeAsciiControlCharacters } from './text-normalization.js';

export { computeValidationIssueId, stableStringify, type ValidationIssueIdentityInput } from './issue-identity.js';
export { getEffectiveIssueRuleId, getSpecificIssueRuleId, type IssueRuleIdentityInput } from './issue-rule-id.js';
export {
  buildValidationIssueProvenance, inferValidationIssueSourceExecutor,
  type ValidationIssueConfidence, type ValidationIssueProvenance, type ValidationIssueProvenanceInput,
  type ValidationIssueSourceExecutor, type ValidationIssueVerificationState,
} from './issue-provenance.js';
export {
  MAX_TERMINOLOGY_BINDING_EVIDENCE_PER_RESOURCE, TERMINOLOGY_BINDING_EVIDENCE_ORIGINS,
  TERMINOLOGY_BINDING_OUTCOMES, TERMINOLOGY_BINDING_STRENGTHS, TERMINOLOGY_EDITION_EVIDENCE_STATES,
  dedupeTerminologyBindingEvidence, isTerminologyBindingEvidence, normalizeTerminologyBindingEvidence,
  terminologyBindingEvidenceKey, type TerminologyBindingEvidence, type TerminologyBindingEvidenceOrigin,
  type TerminologyBindingOutcome, type TerminologyBindingStrength, type TerminologyEditionEvidenceState,
} from './terminology-binding-evidence.js';
