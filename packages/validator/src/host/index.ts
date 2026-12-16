/**
 * Public Embedder SPI for `@records-fhir/validator`.
 *
 * Exposes the narrow embedding hooks for host applications and external
 * integrators: logging, profile and custom-rule sources, terminology
 * provider/worker/HTTP adapters, markdown policy, dependency snapshots,
 * package provenance, and lexical number-source preservation.
 *
 * Prefer the package root (`.`) for validation execution, issue creation, and
 * deduplication, `./terminology` for CircuitBreaker/UCUM, `./package-resolver`
 * for version comparisons, and `./conformance` for OperationOutcome conversion.
 */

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
export {
  applyResourceRawFormat,
  copyResourceRawFormat,
  extractResourceRawFormat,
  getResourceRawFormat,
  recordResourceRawFormat,
  type ResourceRawFormat,
} from '../input/raw-format.js';
export { parseJsonWithNumberSources } from '../input/fhir-json-input.js';
