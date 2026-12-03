/**
 * Host embedding surface for `@records-fhir/validator`.
 *
 * Exposes two layers:
 *   1. Public Embedder Hooks — lifecycle, logger, profile/custom-rule sources,
 *      terminology HTTP/provider/worker RPC adapters, markdown policy, and
 *      lexical number-source preservation.
 *   2. Host Integration Utilities — package/archive policy, SD loader,
 *      issue codes/templates, and validation-pack runtime helpers used by the
 *      Records platform host.
 *
 * Prefer the package root (`.`) for validation execution, issue creation, and
 * deduplication, `./terminology` for CircuitBreaker/UCUM, `./package-resolver`
 * for version comparisons, and `./conformance` for OperationOutcome conversion.
 */

// ---------------------------------------------------------------------------
// 1. Public Embedder Hooks
// ---------------------------------------------------------------------------

export { setEngineLogger } from '../logger.js';
export type { EngineLogger } from '../logger.js';

export {
  createTerminologyApiHost,
  withTerminologyApiHost,
  captureTerminologyResultAuthority,
  restoreTerminologyResultAuthority,
} from './terminology.js';
export type {
  TerminologyApiHost,
  TerminologyApiMethod,
  TerminologyApiRequest,
  TerminologyApiResult,
  TerminologyResultAuthority,
} from './terminology.js';
export {
  getTerminologyHttpTransport,
  setTerminologyHttpTransport,
  type TerminologyHttpTransport,
} from '../validators/terminology-http-transport.js';
export {
  createTerminologyProviderHost,
  type TerminologyProvider,
  type TerminologyProviderContext,
  type TerminologyProviderExpansionResult,
  type TerminologyProviderExpandValueSetRequest,
  type TerminologyProviderSubsumesRequest,
  type TerminologyProviderValidateCodeInCodeSystemRequest,
  type TerminologyProviderValidateCodeRequest,
  type TerminologyResolutionWithProviderConfig,
} from '../terminology/terminology-provider.js';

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

export {
  withMarkdownValidationPolicy,
  type MarkdownValidationPolicy,
} from '../validators/markdown-embedded-html-rules.js';
export { createValidationDependencySnapshot } from '../validation-dependency-snapshot.js';
export { settingsWithPublicRelease } from '../public-release-runtime.js';
export type { RecordsValidatorRuntimeConfiguration } from '../validator-singleton-types.js';
export { getCombinedFHIRPathCacheStats } from '../validator-singleton.js';

export {
  copyProfilePackageProvenance,
  lookupProfilePackageProvenance,
} from '../package/canonical-pin-provenance.js';
export {
  applyNumberSources,
  copyNumberSources,
  extractNumberSources,
  numberSource,
  recordNumberSource,
  type SerializedNumberSource,
} from '../input/number-source.js';
export { parseJsonWithNumberSources } from '../input/fhir-json-input.js';

// ---------------------------------------------------------------------------
// 2. Host Integration Utilities (Records platform / workspace modules)
// ---------------------------------------------------------------------------

export { getFhirPathModel } from '../core/fhirpath-context.js';
export { normalizeCodeSystemIdentity, codeSystemIdentitiesEquivalent } from '../validators/code-system-canonical-aliases.js';
export { canonicalVersionMatches } from '../core/sd-loader-version-utils.js';
export { suppressRedundantBindingWarnings } from '../core/validation-utils.js';
export { addR6WarningIfNeeded } from '../utils/r6-support-warnings.js';
export { detailedResultToOperationOutcome } from '../core/operation-outcome-converter.js';
export { isPrimitiveType } from '../core/executors/structural-executor-helpers.js';
export { CustomRuleExecutor } from '../core/executors/custom-rule-executor.js';
export { profileDatePolicySchema, ProfileDatePolicyValidator } from '../validators/profile-date-policy.js';
export { ProfileVersionAliases } from '../core/profile-version-aliases.js';
export {
  normalizeKnownStructureDefinitionCanonicalUrl,
  StructureDefinitionLoader,
} from '../core/structure-definition-loader.js';
export { scanCacheDirectory } from '../core/sd-loader-package-scanner.js';
export {
  loadFromPersistentIndex,
  createProfileIndexWriter,
} from '../core/sd-loader-persistent-index.js';
export {
  isPackageAllowed,
  parseAllowedPackages,
} from '../core/sd-loader-package-config.js';
export {
  PackageDownloader,
  type DownloadResult,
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

export {
  createBindingUnverified,
  createBindingViolation,
  createConstraintViolation,
  createReferenceTypeMismatch,
  createRequiredElementMissing,
  createValidationError,
  resetIssueCounter,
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
  type BusinessRuleCode,
  type MetadataCode,
  type ProfileCode,
  type ReferenceCode,
  type StructuralCode,
  type TerminologyCode,
  type ValidationCode,
  type ValidationCodeMetadata,
} from '../issues/codes/index.js';
export { CodeAliases } from '../issues/codes/code-aliases.js';
export {
  formatMessage,
  getHumanReadableMessage,
  HumanReadableTemplates,
} from '../issues/message-formatting.js';
export { MessageTemplates } from '../issues/message-templates.js';

export {
  parseCompiledValidationPack,
  type CompiledDependencyList,
  type CompiledMessageTransform,
  type CompiledPackageRef,
  type CompiledValidationPack,
} from '../validation-pack/compiled-validation-pack-schema.js';
export {
  applyValidationPackIssuePolicies,
  type ValidationPackPolicyConfig,
} from '../validation-pack/validation-pack-policy.js';
export {
  matchesPackSelector,
  resolveCandidateDependencyLists,
} from '../validation-pack/validation-pack-routing.js';
export {
  buildRecordsConfigFromPack,
  evaluatePackWithOrSemantics,
} from '../validation-pack/compiled-pack-runtime-config.js';
export {
  materializePackPackageView,
  sha256Buffer,
  storePackageArchive,
  type MaterializedPackView,
  type StoredPackageArtifact,
} from '../validation-pack/content-addressed-package-store.js';
