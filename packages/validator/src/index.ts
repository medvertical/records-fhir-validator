/**
 * Records Validator - Main Export
 *
 * Pure JavaScript/TypeScript FHIR Validation Engine.
 *
 * Usage:
 *   import { recordsValidator } from '@records-fhir/validator';
 *   const issues = await recordsValidator.validateRequest({ resource, profileUrl });
 */

export {
  acquireRecordsValidatorRuntime,
  ensureRecordsValidatorReady,
  getRecordsValidatorClass,
  recordsValidator,
} from './validator-singleton.js';
export type {
  RecordsValidationRequest,
  RecordsValidatorAdministration,
  RecordsValidatorInspection,
  RecordsValidatorRuntimeLease,
  RecordsValidatorSingleton,
  RecordsValidatorValidation,
} from './public-validation-api.js';

/**
 * The two `@records-fhir/validation-types` types the public surface names in
 * its own signatures. `PublicValidationResult.issues` is `ValidationIssue[]`
 * and `validate()` takes `EngineValidationSettings`, so a consumer could not
 * write the types of values this package hands them without adding a second
 * direct dependency. Re-exported here, not through a `./types` subpath: a
 * subpath would publish a second public name for types that are already public
 * from the other package.
 */
export type {
  EngineValidationSettings,
  ValidationIssue,
} from '@records-fhir/validation-types';

export { resolveFhirReleaseContext, toInternalFhirVersion } from './public-validation-api.js';
export type {
  FhirReleaseContext,
  PublicBatchValidationOptions,
  PublicFhirVersion,
  PublicValidationInput,
  PublicValidationRequest,
  PublicValidationResult,
} from './public-validation-api.js';

// Legacy internal validator classes kept on the root surface until 1.0.0.
/**
 * @deprecated Internal validator class on the root `.` export; scheduled for removal in `1.0.0`.
 * Use `RecordsValidator` / `validateResource` / `validateBatch` (via `recordsValidator`) instead.
 */
export { BestPracticeValidator } from './validators/best-practice-validator.js';
export { validateBestPractices } from './validators/best-practice-validator.js';
export type { BestPracticeSettings, BestPracticeValidationContext } from './validators/best-practice-validator.js';
export {
  analyzeProfileArt10Compatibility,
  evaluateInstanceObligations,
  evaluateInstanceObligationsWithInheritance,
  extractElementObligations,
  extractInheritedObligationProfiles,
  INHERIT_OBLIGATIONS_EXTENSION_URLS,
  matchesObligationActor,
  OBLIGATION_EXTENSION_URLS,
  resolveInheritedObligationProfiles,
  summarizeActorObligations,
  validateInstanceObligations,
  validateInstanceObligationsWithInheritance,
} from './validators/obligation-instance-validator.js';
export type {
  ActorObligationSummary,
  Art10ClosedSlicingFinding,
  Art10CompatibilitySummary,
  InstanceObligationAsyncEvaluation,
  InstanceObligationEvaluation,
  ObligationActorMode,
  ObligationActorSelector,
  ObligationProfileLoader,
  ObligationSeverity,
  ParsedElementObligation,
  ValidateInstanceObligationsAsyncInput,
  ValidateInstanceObligationsInput,
} from './validators/obligation-instance-validator.js';
export {
  getActiveObligationRuntimeSettings,
  getLoaderObligationRuntimeSettings,
  normalizeObligationActor,
  normalizeObligationSeverity,
  resolveEffectiveObligationSettings,
  resolveObligationRuntimeSettings,
  setLoaderObligationRuntimeSettings,
  withObligationRuntimeSettings,
  getActiveMustSupportRuntimeSettings,
  getLoaderMustSupportRuntimeSettings,
  normalizeMustSupportSeverity,
  resolveEffectiveMustSupportSettings,
  resolveMustSupportRuntimeSettings,
  setLoaderMustSupportRuntimeSettings,
  withMustSupportRuntimeSettings,
} from './core/validator-runtime-settings.js';
export type {
  MustSupportRuntimeSettings,
  ObligationRuntimeSettings,
  ValidationSettingsWithMustSupport,
  ValidationSettingsWithObligations,
} from './core/validator-runtime-settings.js';
export {
  evaluateMustSupportReadiness,
  extractMustSupportElements,
  summarizeMustSupportReadiness,
  US_CORE_CHOICE_GROUPS,
  validateMustSupportReadiness,
} from './validators/must-support-validator.js';
export type {
  EvaluateMustSupportInput,
  MustSupportEvaluation,
  MustSupportReadinessSummary,
  MustSupportSeverity,
} from './validators/must-support-validator.js';
export {
  AT_SVNR_SYSTEM,
  CH_AHV_SYSTEM,
  CH_GLN_SYSTEM,
  CH_ZSR_SYSTEM,
  CH_ZSR_URL_SYSTEM,
  DE_ARGE_IKNR_SYSTEM,
  DE_GKV_KVNR_SYSTEM,
  DE_KBV_BSNR_SYSTEM,
  DE_KBV_LANR_SYSTEM,
  DE_KZBV_ZANR_SYSTEM,
  DE_PKV_KVNR_SYSTEM,
  hasInvalidAtSvnrCheckDigit,
  hasInvalidBsnrFormat,
  hasInvalidChAhvCheckDigit,
  hasInvalidChAhvFormat,
  hasInvalidChGlnCheckDigit,
  hasInvalidChGlnFormat,
  hasInvalidChZsrFormat,
  hasInvalidIknrCheckDigit,
  hasInvalidIlNationalIdCheckDigit,
  hasInvalidIlNationalIdFormat,
  hasInvalidKvnrCheckDigit,
  hasInvalidLanrCheckDigit,
  IL_NATIONAL_ID_SYSTEM,
  validateDachIdentifier,
  validateDachIdentifierCheckDigit,
  validateKvnrAssignerIdentifierSystem,
} from './validators/dach-identifier-validator.js';
export type {
  DachIdentifierCheckDigitViolation,
  DachIdentifierKind,
} from './validators/dach-identifier-validator.js';
export {
  hasInvalidUsDeaCheckDigit,
  hasInvalidUsDeaFormat,
  hasInvalidUsMbiFormat,
  hasInvalidUsNpiCheckDigit,
  hasInvalidUsNpiFormat,
  US_DEA_OID_SYSTEM,
  US_DEA_SYSTEM,
  US_MBI_SYSTEM,
  US_NPI_SYSTEM,
  validateUsIdentifier,
  validateUsIdentifierCheckDigit,
} from './validators/us-identifier-validator.js';
export type {
  UsIdentifierKind,
  UsIdentifierViolation,
} from './validators/us-identifier-validator.js';
export {
  DE_ICD10GM_BFARM_SYSTEM,
  DE_ICD10GM_DIAGNOSESICHERHEIT_CODES,
  DE_ICD10GM_DIAGNOSESICHERHEIT_EXT_URL,
  DE_ICD10GM_DIMDI_SYSTEM,
  DE_ICD10GM_SEITENLOKALISATION_CODES,
  DE_ICD10GM_SEITENLOKALISATION_EXT_URL,
  DE_PZN_SYSTEM,
  hasInvalidDePznCheckDigit,
  hasInvalidUsNdcFormat,
  US_NDC_SYSTEM,
  validatePharmaCoding,
} from './validators/pharma-coding-validator.js';
export type {
  PharmaCodingKind,
  PharmaCodingViolation,
} from './validators/pharma-coding-validator.js';
export {
  compareUpgradeMatrix,
  compareValidationRuns,
  computeFindingIdentityKey,
  computeFindingSignature,
  normalizeDeltaSeverity,
  normalizeVolatileFindingMessage,
} from './core/upgrade-delta-engine.js';
export type {
  DeltaFindingEntry,
  DeltaFindingInput,
  FindingSignatureOptions,
  NormalizedDeltaSeverity,
  SeverityChangedFinding,
  UpgradeMatrixCategory,
  UpgradeMatrixCellPresence,
  UpgradeMatrixFindingEntry,
  UpgradeMatrixInput,
  UpgradeMatrixReport,
  UpgradeMatrixSummary,
  ValidationDeltaReport,
  ValidationDeltaSummary,
  ValidationRunInput,
  ValidationRunMeta,
} from './core/upgrade-delta-engine.js';
export {
  extractResourceBusinessDate,
  planCutoverSimulation,
  resolveCutoverDependencyList,
} from './validation-pack/cutover-date-router.js';
export type {
  CutoverDateExtractionOptions,
  CutoverDateSource,
  CutoverPackageChange,
  CutoverResolutionResult,
  CutoverRoutingOptions,
  CutoverSimulationPlan,
  CutoverWindowSummary,
} from './validation-pack/cutover-date-router.js';
export {
  ATC_CODE_SYSTEM,
  LOINC_CODE_SYSTEM,
  MAX_CROSS_RESOURCE_ENTRIES,
  PZN_CODE_SYSTEM,
  UCUM_CODE_SYSTEM,
  validateCrossResourceConsistency,
} from './validators/cross-resource-consistency-validator.js';
export type {
  CrossResourceConsistencyOptions,
  CrossResourceConsistencyResult,
  CrossResourceConsistencySummary,
} from './validators/cross-resource-consistency-validator.js';
export {
  fhirPathToJsonPointer,
  generateRemediationHintForIssue,
  generateRemediationHints,
} from './remediation/fix-hint-engine.js';
export type {
  JsonPatchOperation,
  RemediationAction,
  RemediationConfidence,
  RemediationHint,
  RemediationSummary,
} from './remediation/fix-hint-engine.js';
export {
  isLogicalModelStructureDefinition,
  LogicalModelValidator,
  MAX_LOGICAL_MODEL_DEPTH,
  resolveLogicalModelRootIdentity,
  validateLogicalModel,
  validateLogicalModelIssues,
} from './validators/logical-model-validator.js';
export type {
  LogicalModelRootIdentity,
  LogicalModelValidationOptions,
  LogicalModelValidationResult,
} from './validators/logical-model-validator.js';
export {
  collectTerminologyAuditLog,
  createTerminologyAuditLogCollector,
  DEFAULT_TERMINOLOGY_AUDIT_MAX_ENTRIES,
  getActiveTerminologyAuditLog,
  isTerminologyAuditLogActive,
  recordTerminologyAuditEntry,
  runWithTerminologyAuditLog,
  sanitizeTxServerUrl,
  summarizeTerminologyAuditLog,
  TerminologyAuditLogCollector,
} from './validators/terminology-audit-log.js';
export type {
  TerminologyAuditBindingStrength,
  TerminologyAuditEntry,
  TerminologyAuditEntryInput,
  TerminologyAuditLogOptions,
  TerminologyAuditLogResult,
  TerminologyAuditLogSnapshot,
  TerminologyAuditLogSummary,
  TerminologyAuditOutcome,
  TerminologyAuditSource,
} from './validators/terminology-audit-log.js';
/**
 * @deprecated Internal validator class on the root `.` export; scheduled for removal in `1.0.0`.
 * Use `RecordsValidator` / `validateResource` / `validateBatch` (via `recordsValidator`) instead.
 */
export { ExtensionValidator } from './validators/extension-validator.js';
/**
 * @deprecated Internal validator class on the root `.` export; scheduled for removal in `1.0.0`.
 * Use `RecordsValidator` / `validateResource` / `validateBatch` (via `recordsValidator`) instead.
 */
export { SlicingValidator } from './validators/slicing-validator.js';
/**
 * @deprecated Internal validator class on the root `.` export; scheduled for removal in `1.0.0`.
 * Use `RecordsValidator` / `validateResource` / `validateBatch` (via `recordsValidator`) instead.
 */
export { ValueSetValidator } from './validators/valueset-validator.js';
/**
 * @deprecated Internal validator class on the root `.` export; scheduled for removal in `1.0.0`.
 * Use `RecordsValidator` / `validateResource` / `validateBatch` (via `recordsValidator`) instead.
 */
export { ConstraintValidator } from './validators/constraint-validator.js';
export type { FHIRPathConstraintDiagnostics } from './validators/constraint-validator.js';
/**
 * @deprecated Internal validator class on the root `.` export; scheduled for removal in `1.0.0`.
 * Use `RecordsValidator` / `validateResource` / `validateBatch` (via `recordsValidator`) instead.
 */
export { SnapshotGenerator } from './core/snapshot-generator.js';
export { inferCodeBasedProfiles, matchCodeInferredProfile } from './core/code-inferred-profiles.js';
export { shouldRunCustomRules } from './core/multi-aspect-validation-session.js';
export type { CodeInferredProfileMatch } from './core/code-inferred-profiles.js';
export {
  CODE_INFERRED_SIGNPOST_CODE,
  createCodeInferredProfileSignpostIssue,
} from './core/multi-aspect-validation-session.js';

export type { RecordsValidatorConfig, ValidationContext } from './core/validator-engine.js';
export type { StructureDefinition, ElementDefinition } from './core/structure-definition-types.js';

export { getEngineLogger, setEngineLogger } from './logger.js';
export type { EngineLogger } from './logger.js';
export {
  getTerminologyBrokerObserver,
  setTerminologyBrokerObserver,
  TerminologyRequestBroker,
} from './validators/terminology-subsumes-request.js';
export type {
  TerminologyBrokerObservation,
  TerminologyBrokerObserver,
  TerminologyRemoteOperation,
} from './validators/terminology-subsumes-request.js';
export {
  getTerminologyHttpTransport,
  setTerminologyHttpTransport,
  type TerminologyHttpTransport,
} from './validators/terminology-http-transport.js';
export type {
  TerminologyProvider,
  TerminologyProviderContext,
  TerminologyProviderExpansionResult,
  TerminologyProviderExpandValueSetRequest,
  TerminologyProviderSubsumesRequest,
  TerminologyProviderValidateCodeInCodeSystemRequest,
  TerminologyProviderValidateCodeRequest,
  TerminologyResolutionWithProviderConfig,
} from './terminology/terminology-provider.js';
export {
  getCustomRulesSource,
  getProfileSource,
  setCustomRulesSource,
  setProfileSource,
} from './persistence/index.js';
export type {
  CustomRulesSource,
  EngineCustomRule,
  ProfileResolutionEntry,
  ProfileSourceContext,
  ProfileSource,
} from './persistence/index.js';
export { createFilesystemProfileSource } from './persistence/filesystem-profile-source.js';
export type { FilesystemProfileSourceOptions } from './persistence/filesystem-profile-source.js';

// Issue helpers used by the public CLI/action and fix-suggestion integrations.
export {
  applyFixPatch,
  createValidationIssue,
  FixSuggestions,
  formatFixSuggestion,
  getFixSuggestion,
  issueFingerprint,
  issueMatchesAnchor,
  issuePathMatchesPattern,
  stableIssues,
  summarizeIssueAnchors,
  summarizeIssueFingerprints,
  type CreateIssueParams,
  type ExpectedIssueAnchor,
  type FixApplyResult,
  type FixSuggestion,
  type StableIssueSummaryOptions,
} from './issues/index.js';

export {
  checkFhirpathSandbox,
  type SandboxLimits,
  type SandboxResult,
} from './validators/fhirpath-sandbox.js';

export {
  dedupeIssues,
  dedupeIssuesWithTrace,
  suppressSemanticIssuesWithTrace,
  type DedupeIssuesResult,
  type DedupeSuppressionTrace,
} from './dedupe.js';

export {
  parseFhirNdjson,
  parseFhirXml,
  parseFhirJson,
  type FhirInputDiagnostic,
  type FhirInputLimits,
  type FhirInputLocation,
  type ParsedFhirInput,
} from './input/index.js';
