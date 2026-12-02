/**
 * Host embedding surface for @records-fhir/validator.
 *
 * This subpath is the stable contract for applications that embed the
 * standalone validator and need to wire host services such as logging,
 * profile resolution, custom rules, package installation, or validation
 * warmup lifecycle hooks.
 *
 * Runtime validators should keep using the package root. Host applications
 * should prefer this file over importing internal `core/*` modules directly.
 */

export { setEngineLogger } from '../logger.js';
export { getFhirPathModel } from '../core/fhirpath-context.js';
export type { FhirPathModel } from '../core/fhirpath-context.js';
export { createValidationDependencySnapshot } from '../validation-dependency-snapshot.js';
export { settingsWithPublicRelease } from '../public-release-runtime.js';
export { createTerminologyApiHost, withTerminologyApiHost, captureTerminologyResultAuthority, restoreTerminologyResultAuthority } from './terminology.js';
export type { TerminologyApiHost, TerminologyApiMethod, TerminologyApiRequest, TerminologyApiResult, TerminologyResultAuthority } from './terminology.js';
export {
  getTerminologyHttpTransport,
  setTerminologyHttpTransport,
  type TerminologyHttpTransport,
} from '../validators/terminology-http-transport.js';
export {
  createTerminologyProviderHost,
  type TerminologyProvider,
  type TerminologyProviderExpansionResult,
  type TerminologyProviderExpandValueSetRequest,
  type TerminologyProviderSubsumesRequest,
  type TerminologyProviderValidateCodeInCodeSystemRequest,
  type TerminologyProviderValidateCodeRequest,
  type TerminologyResolutionWithProviderConfig,
} from '../terminology/terminology-provider.js';
export { normalizeCodeSystemIdentity, codeSystemIdentitiesEquivalent } from '../validators/code-system-canonical-aliases.js';
export type { EngineLogger } from '../logger.js';

export {
  getCustomRulesSource,
  getProfileSource,
  setCustomRulesSource,
  setProfileSource,
} from '../persistence/index.js';
export type {
  CustomRulesSource,
  EngineCustomRule,
  ProfileResolutionEntry,
  ProfileSourceContext,
  ProfileSource,
} from '../persistence/index.js';
export { createFilesystemProfileSource } from '../persistence/filesystem-profile-source.js';
export type { FilesystemProfileSourceOptions } from '../persistence/filesystem-profile-source.js';
export { copyProfilePackageProvenance } from '../package/canonical-pin-provenance.js';

export { resetWarmupState } from '../core/profile-cache-warmup.js';
export { canonicalVersionMatches } from '../core/sd-loader-version-utils.js';
export { ProfileWarmupCoordinator } from '../core/profile-warmup-coordinator.js';
export type { ProfileWarmupResult } from '../core/profile-warmup-coordinator.js';
export {
  dedupeExactIssues,
  dedupeIssues,
  dedupeIssuesWithTrace,
  suppressRedundantBindingWarnings,
} from '../core/validation-utils.js';
export type {
  DedupeIssuesResult,
  DedupeSuppressionTrace,
} from '../core/validation-utils.js';
export {
  addR6WarningIfNeeded,
  createR6Warning,
  getR6SupportSummary,
  isR6,
  shouldAddR6Warning,
} from '../utils/r6-support-warnings.js';
export type {
  R6ValidationAspect,
  R6WarningType,
} from '../utils/r6-support-warnings.js';
export { detailedResultToOperationOutcome } from '../core/operation-outcome-converter.js';
export { isPrimitiveType } from '../core/executors/structural-executor-helpers.js';
export { CustomRuleExecutor } from '../core/executors/custom-rule-executor.js';
export { isCustomRuleApplicable } from '../core/executors/custom-rule-applicability.js';
export { RuleRegistry } from '../business-rules/rule-registry.js';
export { getCombinedFHIRPathCacheStats } from '../validator-singleton.js';
export type { RecordsValidatorRuntimeConfiguration } from '../validator-singleton-types.js';
export { profileDatePolicySchema, ProfileDatePolicyValidator } from '../validators/profile-date-policy.js';
export {
  withMarkdownValidationPolicy,
  type MarkdownValidationPolicy,
} from '../validators/markdown-embedded-html-rules.js';
export { ProfileVersionAliases } from '../core/profile-version-aliases.js';
export {
  normalizeKnownStructureDefinitionCanonicalUrl,
  StructureDefinitionLoader,
} from '../core/structure-definition-loader.js';
export { isKnownSecurityLabelCode } from '../metadata/security-validators.js';
export { scanCacheDirectory } from '../core/sd-loader-package-scanner.js';
export type { ScanCacheDirectoryOptions } from '../core/sd-loader-package-scanner.js';
export { loadFromPersistentIndex } from '../core/sd-loader-persistent-index.js';
export { createProfileIndexWriter } from '../core/sd-loader-persistent-index.js';
export type { ProfileIndexWriter } from '../core/sd-loader-persistent-index.js';
export type { PersistentIndexOptions } from '../core/sd-loader-persistent-index.js';
export {
  isPackageAllowed,
  parseAllowedPackages,
} from '../core/sd-loader-package-config.js';
export type {
  Binding,
  Constraint,
  ElementDefinition,
  ElementType,
  StructureDefinition,
} from '../core/structure-definition-loader.js';
export {
  PackageDownloader,
} from '../package/package-downloader.js';
export {
  MAX_ARCHIVE_ENTRIES,
  MAX_ARCHIVE_TOTAL_BYTES,
  isSafePackageArchiveEntry,
  isIgnorablePackageArchiveMetadata,
  isSafePackageId,
  isSafePackageVersion,
  packageErrorMetadata,
  packageReferenceMetadata,
  packageTargetMetadata,
} from '../package/package-artifact-policy.js';
export type {
  DownloadResult,
  PackageDownloadOptions,
} from '../package/package-downloader.js';
export { compareVersions } from '../package-resolver/version-comparator.js';

export {
  createBindingUnverified,
  createBindingViolation,
  createValueSetUnavailable,
  createConstraintViolation,
  createReferenceTypeMismatch,
  createRequiredElementMissing,
  createValidationError,
  createValidationIssue,
  resetIssueCounter,
  type CreateIssueParams,
} from '../issues/index.js';
export {
  BusinessRuleCodes,
  getCodeMetadata,
  isKnownCode,
  loadCodeAliases,
  MetadataCodes,
  ProfileCodes,
  ReferenceCodes,
  resolveCode,
  StructuralCodes,
  TerminologyCodes,
  ValidationCodes,
} from '../issues/codes/index.js';
export type {
  BusinessRuleCode,
  MetadataCode,
  ProfileCode,
  ReferenceCode,
  StructuralCode,
  TerminologyCode,
  ValidationCode,
  ValidationCodeMetadata,
} from '../issues/codes/index.js';
export { CodeAliases } from '../issues/codes/code-aliases.js';
export {
  formatMessage,
  getHumanReadableMessage,
  HumanReadableTemplates,
} from '../issues/message-formatting.js';
export { MessageTemplates } from '../issues/message-templates.js';
export { mapToHl7IssueType } from '../core/operation-outcome-converter.js';

export { lookupProfilePackageProvenance } from '../package/canonical-pin-provenance.js';
export {
  compiledValidationPackSchema,
  parseCompiledValidationPack,
  type CompiledDependencyList,
  type CompiledMessageTransform,
  type CompiledPackPolicy,
  type CompiledPackSelector,
  type CompiledPackageRef,
  type CompiledValidationPack,
} from '../validation-pack/compiled-validation-pack-schema.js';
export {
  HAPI_MESSAGE_ID_TO_RECORDS_CODES,
  resolveHapiMessageIdCodes,
} from '../validation-pack/hapi-message-id-map.js';
export {
  applyValidationPackIssuePolicies,
  checkAcceptedEncoding,
  type ValidationPackIssuePolicyResult,
  type ValidationPackPolicyConfig,
} from '../validation-pack/validation-pack-policy.js';
export {
  evaluateSupportedProfilePolicy,
  matchSupportedProfileVersion,
  matchesPackSelector,
  resolveCandidateDependencyLists,
  type SupportedProfileMatch,
} from '../validation-pack/validation-pack-routing.js';
export {
  buildDependencyListPackagePins,
  buildRecordsConfigFromPack,
  buildValidationPackPolicyConfig,
  evaluatePackWithOrSemantics,
  type BuildPackValidatorConfigOptions,
} from '../validation-pack/compiled-pack-runtime-config.js';
export {
  materializePackPackageView,
  sha256Buffer,
  storePackageArchive,
  type MaterializedPackView,
  type StoredPackageArtifact,
} from '../validation-pack/content-addressed-package-store.js';
export {
  applyNumberSources,
  copyNumberSources,
  extractNumberSources,
  numberSource,
  recordNumberSource,
  type SerializedNumberSource,
} from '../input/number-source.js';
export { parseJsonWithNumberSources } from '../input/fhir-json-input.js';
export {
  CircuitBreaker,
  CircuitBreakerManager,
  getCircuitBreakerManager,
  resetCircuitBreakerManager,
  type CircuitState,
  type CircuitBreakerConfig,
  type CircuitBreakerState,
  type CircuitBreakerStats,
} from '../terminology/circuit-breaker.js';
