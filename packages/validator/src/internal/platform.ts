/**
 * @internal
 * Records Platform Host Integration Bridge for `@records-fhir/validator`.
 *
 * Exposes internal engine utilities, package/archive safety helpers, issue
 * code catalogs, custom-rule applicability helpers, FHIRPath operator
 * rewrites, and compiled validation-pack runtime hooks required by the Records
 * monorepo server and tooling.
 *
 * External embedders MUST NOT depend on this subpath — it carries NO semver
 * stability guarantee. Use `@records-fhir/validator` (`.`) and
 * `@records-fhir/validator/host` for public embedding contracts.
 */

export { getFhirPathModel } from '../core/fhirpath-context.js';
export { normalizeCodeSystemIdentity, codeSystemIdentitiesEquivalent } from '../validators/code-system-validation-evidence.js';
export { canonicalVersionMatches } from '../core/structure-definition-types.js';
export { suppressRedundantBindingWarnings } from '../core/validation-utils.js';
export { addR6WarningIfNeeded } from '../utils/r6-support-warnings.js';
export { detailedResultToOperationOutcome } from '../core/operation-outcome-converter.js';
export { isPrimitiveType } from '../core/executors/structural-primitive-sanity-rules.js';
export { CustomRuleExecutor } from '../core/executors/custom-rule-executor.js';
export { profileDatePolicySchema, ProfileDatePolicyValidator } from '../validators/fhirpath-sandbox.js';
export { ProfileVersionAliases } from '../core/sd-loader-runtime.js';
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
} from '../core/sd-loader-filesystem.js';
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
} from '../issues/message-templates.js';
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
} from '../validation-pack/validation-pack-routing.js';
export {
  createOutsideValidityIssue,
  createPackRoutingRejectionIssue,
  formatOutsideValidityMessage,
  matchesPackSelector,
  resolveCandidateDependencyLists,
} from '../validation-pack/validation-pack-routing.js';
export {
  buildRecordsConfigFromPack,
  evaluatePackWithOrSemantics,
} from '../validation-pack/minimal-zip-reader.js';
export {
  materializePackPackageView,
  sha256Buffer,
  storePackageArchive,
  type MaterializedPackView,
  type StoredPackageArtifact,
} from '../validation-pack/content-addressed-package-store.js';
export {
  extractZipEntries,
  MAX_ZIP_ENTRIES,
  MAX_ZIP_TOTAL_BYTES,
  type ZipExtractionLimits,
} from '../validation-pack/minimal-zip-reader.js';

export {
  evaluateCustomRuleApplicability,
  isCustomRuleReleaseModelCoherent,
  normalizeCustomRuleSelectedRelease,
  type CustomRuleApplicabilityBasis,
  type CustomRuleApplicabilityReason,
  type CustomRuleApplicabilityResult,
  type CustomRuleSelectedRelease,
} from '../custom-rules/applicability.js';
export { rewriteCollectionTypeOperators } from '../validators/fhirpath-as-operator-rewrite.js';
export { parseFhirJson, parseFhirXml, type ParsedFhirInput } from '../input/index.js';
