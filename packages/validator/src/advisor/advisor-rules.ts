/**
 * Advisor Rules Engine — post-validation rules that transform, suppress, or
 * override validation issue severity (gematik RefV YAML v2.0/v3.x & Firely QC compatible).
 * Runs AFTER strictness-severity is applied, before persistence.
 */

import type {
  AdvisorRule,
  AdvisorRuleApplication,
  AdvisorRuleMatch,
  AdvisorRuleTransform,
  ValidationIssue,
} from '@records-fhir/validation-types';
import { logger } from '../logger.js';
import { matchesRule, resetAdvisorRuleDiagnostics } from './advisor-rule-matcher.js';

export type { AdvisorRule, AdvisorRuleMatch, AdvisorRuleTransform };
export { resetAdvisorRuleDiagnostics };
export {
  convertFirelyQCRules,
  convertGematikRules,
  type FirelyQCRule,
  type GematikPluginYaml,
  type GematikTransformation,
} from './advisor-rule-importers.js';

export interface AdvisorRuleSet {
  version: '1.0';
  rules: AdvisorRule[];
}

export interface AdvisorRuleApplicationResult {
  originalIssues: number;
  suppressedCount: number;
  overriddenCount: number;
  resultIssues: ValidationIssue[];
  evidenceIssues: ValidationIssue[];
  appliedRules: Array<{ ruleId: string; issueCode: string; action: string }>;
}

// ============================================================================
// Rule Application
// ============================================================================

export function applyAdvisorRules(
  issues: ValidationIssue[],
  rules: AdvisorRule[],
): AdvisorRuleApplicationResult {
  const now = Date.now();
  const enabledRules = rules
    .map((rule, index) => ({ rule, index }))
    .filter(({ rule }) => rule.enabled !== false
      && (!rule.expiresAt || Date.parse(rule.expiresAt) > now))
    .sort((left, right) => (right.rule.priority ?? 0) - (left.rule.priority ?? 0)
      || left.rule.id.localeCompare(right.rule.id)
      || left.index - right.index)
    .map(({ rule }) => rule);
  if (enabledRules.length === 0) {
    return {
      originalIssues: issues.length,
      suppressedCount: 0,
      overriddenCount: 0,
      resultIssues: issues,
      evidenceIssues: issues.map(withRawEvidence),
      appliedRules: [],
    };
  }

  const resultIssues: ValidationIssue[] = [];
  const evidenceIssues: ValidationIssue[] = [];
  const appliedRules: Array<{ ruleId: string; issueCode: string; action: string }> = [];
  let suppressedCount = 0;
  let overriddenCount = 0;

  for (const issue of issues) {
    let suppressed = false;
    let transformed = issue;
    let severityOverridden = false;
    let messageOverridden = false;

    for (const rule of enabledRules) {
      if (!matchesRule(transformed, rule.match)) continue;

      switch (rule.action) {
        case 'suppress':
          suppressed = true;
          suppressedCount++;
          transformed = appendAdvisorApplication(transformed, rule, {
            before: transformed.severity,
            after: 'suppressed',
          });
          appliedRules.push({ ruleId: rule.id, issueCode: transformed.code || '', action: 'suppress' });
          break;

        case 'override-severity':
          if (!severityOverridden && rule.transform?.severity) {
            const before = transformed.severity;
            transformed = appendAdvisorApplication({
              ...withRawEvidence(transformed),
              severity: rule.transform.severity,
            }, rule, { before, after: rule.transform.severity });
            severityOverridden = true;
            overriddenCount++;
            appliedRules.push({ ruleId: rule.id, issueCode: transformed.code || '', action: `severity:${before}->${rule.transform.severity}` });
          }
          break;

        case 'override-message':
          if (!messageOverridden && rule.transform?.message) {
            const before = transformed.message;
            transformed = appendAdvisorApplication({
              ...withRawEvidence(transformed),
              message: rule.transform.message,
            }, rule, { before, after: rule.transform.message });
            messageOverridden = true;
            overriddenCount++;
            appliedRules.push({ ruleId: rule.id, issueCode: transformed.code || '', action: 'message-override' });
          }
          break;
      }

      if (suppressed) break;
    }

    const evidence = {
      ...withRawEvidence(transformed),
      disposition: suppressed ? 'suppressed' as const : 'active' as const,
    };
    evidenceIssues.push(evidence);
    if (!suppressed) resultIssues.push(transformed);
  }

  if (appliedRules.length > 0) {
    logger.debug(
      `[AdvisorRules] Applied ${appliedRules.length} rule(s): ` +
      `${suppressedCount} suppressed, ${overriddenCount} overridden`,
    );
  }

  return {
    originalIssues: issues.length,
    suppressedCount,
    overriddenCount,
    resultIssues,
    evidenceIssues,
    appliedRules,
  };
}

function withRawEvidence(issue: ValidationIssue): ValidationIssue {
  return {
    ...issue,
    rawSeverity: issue.rawSeverity ?? issue.severity,
    rawMessage: issue.rawMessage ?? issue.message,
    disposition: issue.disposition ?? 'active',
    advisoryApplications: [...(issue.advisoryApplications ?? [])],
  };
}

function appendAdvisorApplication(
  issue: ValidationIssue,
  rule: AdvisorRule,
  change: Pick<AdvisorRuleApplication, 'before' | 'after'>,
): ValidationIssue {
  const evidence = withRawEvidence(issue);
  const entry: AdvisorRuleApplication = {
    ruleId: rule.id,
    action: rule.action,
    priority: rule.priority ?? 0,
    ...(rule.reason ? { reason: rule.reason } : {}),
    ...change,
  };
  return { ...evidence, advisoryApplications: [...(evidence.advisoryApplications ?? []), entry] };
}
