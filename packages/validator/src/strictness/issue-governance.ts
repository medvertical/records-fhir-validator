import type {
  ValidationIssue,
  EngineValidationSettings as ValidationSettings,
  ValidationSeverity,
} from '@records-fhir/validation-types';
import { applyAdvisorRules, type AdvisorRule } from '../advisor/index.js';
import {
  applyValidationPackIssuePolicies,
  type ValidationPackPolicyConfig,
} from '../validation-pack/validation-pack-policy.js';
import { applyBestPracticeSeverity } from './best-practice-severity.js';
import { applyPublicationEscalation, isForPublication } from './publication-escalation.js';
import {
  applyStrictnessByIssueAspect,
  resolveStrictnessConfig,
  type ValidationStrictness,
} from './strictness-filter.js';

export interface IssueGovernanceOptions {
  settings?: ValidationSettings;
  fallbackAspect?: string;
  advisorRules?: AdvisorRule[];
  validationPackPolicy?: ValidationPackPolicyConfig;
  bestPracticeSeverity?: ValidationSettings['bestPracticeSeverity'];
  strictness?: ValidationStrictness;
  aspectSeverityFor?: (aspect: string) => ValidationSeverity | undefined;
  forPublication?: boolean;
}

export interface IssueGovernanceResult {
  resultIssues: ValidationIssue[];
  evidenceIssues: ValidationIssue[];
}

/**
 * Canonical 5-stage issue governance pipeline:
 * 1. Best-practice severity adjustment
 * 2. Strictness + per-aspect severity cap
 * 3. Workspace validation pack issue policies
 * 4. Advisor rules (suppress / override)
 * 5. Publication escalation
 */
export function governValidationIssues(
  issues: ValidationIssue[],
  options: IssueGovernanceOptions = {},
): IssueGovernanceResult {
  const bestPracticeSeverity = options.bestPracticeSeverity ?? options.settings?.bestPracticeSeverity;
  const resolvedStrictness = options.strictness && options.aspectSeverityFor
    ? { strictness: options.strictness, aspectSeverityFor: options.aspectSeverityFor }
    : resolveStrictnessConfig(options.settings);
  const advisorRules = options.advisorRules ?? options.settings?.advisorRules ?? [];
  const forPublication = options.forPublication ?? isForPublication(options.settings);

  const rawEvidence = applyBestPracticeSeverity(issues, bestPracticeSeverity).map(issue => ({
    ...issue,
    rawSeverity: issue.rawSeverity ?? issue.severity,
    rawMessage: issue.rawMessage ?? issue.message,
  }));
  const afterStrictness = applyStrictnessByIssueAspect(
    rawEvidence,
    resolvedStrictness.strictness,
    resolvedStrictness.aspectSeverityFor,
    options.fallbackAspect ?? 'profile',
  );
  const packGoverned = applyValidationPackIssuePolicies(afterStrictness, options.validationPackPolicy);
  const governed = applyAdvisorRules(packGoverned.resultIssues, advisorRules);
  const suppressedByPack = packGoverned.evidenceIssues.filter(issue => issue.disposition === 'suppressed');
  return {
    resultIssues: applyPublicationEscalation(governed.resultIssues, forPublication),
    evidenceIssues: applyPublicationEscalation([...suppressedByPack, ...governed.evidenceIssues], forPublication),
  };
}
