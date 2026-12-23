/**
 * Evidence and conformance tooling surface for @records-fhir/validator.
 *
 * This subpath is for repository-owned quality gates, conformance runners,
 * parity harnesses, and package smoke tests. It keeps those tools off
 * internal source paths while making the non-product APIs explicit.
 */

export { RecordsValidator } from '../core/validator-engine.js';
export type { RecordsValidatorConfig, ValidationContext } from '../core/validator-engine.js';
export {
  fromOperationOutcome,
  issueToOperationOutcomeIssue,
  mapToHl7IssueType,
  toOperationOutcome,
} from '../core/operation-outcome-converter.js';
export type {
  FhirOperationOutcome,
  FhirOperationOutcomeIssue,
} from '../core/operation-outcome-converter.js';
export {
  parseInfernoValidationEnvelope,
  toInfernoValidationResponse,
} from './inferno-validator-envelope.js';
export type {
  InfernoValidationEnvelopeFile,
  InfernoValidationEnvelopeIssue,
  InfernoValidationEnvelopeRequest,
  InfernoValidationEnvelopeResponse,
} from './inferno-validator-envelope.js';
export { InvariantRegistry } from '../validators/invariant-registry.js';
export { ValueSetCache } from '../validators/valueset-cache.js';
export { expandFiniteValueSet, assessStoredExpansion, assessFiniteCodeSystem } from '../validators/terminology-two-phase-expansion.js';
export type { FiniteExpansion, FiniteTerminologyResolver } from '../validators/terminology-two-phase-expansion.js';
export type { ServerExpansionEntry } from '../validators/valueset-cache.js';
export type {
  CodeSystem,
  TerminologyResolutionConfig,
  ValueSet,
} from '../validators/valueset-types.js';
export { setEngineLogger } from '../logger.js';
export type { EngineLogger } from '../logger.js';
export type {
  EngineValidationSettings,
  ValidationIssue,
  EngineValidationSettings as ValidationSettings,
} from '@records-fhir/validation-types';
