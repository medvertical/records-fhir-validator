export type {
  EngineValidationAspect,
  ValidationAspect,
  ValidationSeverity,
  ValidationStrictness,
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
  ValidationIssueLocation,
  ValidationIssueTarget,
  ValidationError,
  ValidationRetryInfo,
  ValidationRetryAttempt
} from './messages.js';

export { calculateValidationIssueScore } from './scoring.js';

export type {
  ProfileSourcesConfig,
  ValidationAspectConfig,
  TerminologyServer,
  TerminologyServerCapabilities,
  TerminologyAuthConfig,
  CircuitBreakerConfig,
  EngineValidationSettings,
  EngineValidationSettingsUpdate,
  ValidationSettingsValidationResult,
  FHIRResourceTypeConfig,
  AdvancedTerminologyConfig,
  MiiPreset,
  MiiTerminologyMode,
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
  DEFAULT_ADVANCED_TERMINOLOGY,
  VALIDATION_CONFIGS,
  DEFAULT_TERMINOLOGY_SERVERS,
  DEFAULT_CIRCUIT_BREAKER_CONFIG,
  DEFAULT_CACHE_CONFIG,
  FHIR_CORE_PACKAGE_SET,
  FHIR_CORE_PACKAGE_VERSIONS,
  FHIR_CORE_EXTENSION_PACKAGE_SET,
  FHIR_CORE_EXTENSION_PACKAGE_VERSIONS,
  FHIR_CORE_TERMINOLOGY_PACKAGE_SET,
  FHIR_CORE_TERMINOLOGY_PACKAGE_VERSIONS,
  type FhirPackagePin,
} from './settings-defaults.js';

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
  ResourceTypesConfigSchema,
  safeParseEngineSettings,
  safeParseEngineSettingsUpdate,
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
  resetToDefaultSettings,
  isDefaultSettings,
  getEnabledAspects,
  isAspectEnabled,
  getAspectSeverity,
} from './settings-utils.js';

export {
  buildSecretFreeEngineSettingsCacheProjection,
  buildNormalizedEngineAspectProjection,
  buildNormalizedValidationCopyProjection,
  buildSecretFreeTerminologyAuthProjection,
  buildNormalizedTerminologyServersProjection,
  buildNormalizedTerminologyResolutionProjection,
  buildNormalizedImposedProfilesProjection,
  buildNormalizedRecursiveReferenceProjection,
  buildNormalizedEnginePackageDownloadProjection,
  buildNormalizedAdvisorRuleProjection,
  buildNormalizedResourceTypesProjection,
} from './settings-cache-projection.js';

export {
  normalizeCanonicalPath,
  normalizeMessageText,
  removeAsciiControlCharacters,
} from './text-normalization.js';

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
export {
  evaluateCustomRuleApplicability,
  isCanonicalSelector,
  isCustomRuleReleaseModelCoherent,
  normalizeCustomRuleSelectedRelease,
  type CustomRuleApplicabilityBasis,
  type CustomRuleApplicabilityReason,
  type CustomRuleApplicabilityResult,
  type CustomRuleSelectedRelease,
} from './custom-rule-applicability.js';
