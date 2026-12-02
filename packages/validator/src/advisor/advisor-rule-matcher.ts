/**
 * Advisor Rule Matcher — runtime matching of validation issues against
 * AdvisorRuleMatch predicates, including Bundle entry path normalization
 * and report-once invalid-regex diagnostics.
 */

import type { AdvisorRuleMatch, ValidationIssue } from '@records-fhir/validation-types';
import { logger } from '../logger.js';

export function normalizeSeverityForMatch(severity: string | undefined): string {
  const lower = severity?.trim().toLowerCase() ?? '';
  return lower === 'info' ? 'information' : lower;
}

const BUNDLE_ENTRY_PATH_RE = /^Bundle\.entry\[\d+\]\.resource\/\*([A-Za-z][A-Za-z0-9]*)(?:\/[^*]*)?\*\/(?:\.(.*))?$/;

function resolveIssueMatchContext(issue: ValidationIssue): {
  paths: string[];
  resourceType?: string;
} {
  const paths: string[] = [];
  if (issue.path) paths.push(issue.path);

  const details = issue.details && typeof issue.details === 'object' && !Array.isArray(issue.details)
    ? issue.details as Record<string, unknown>
    : undefined;
  if (typeof details?.originalPath === 'string' && details.originalPath && !paths.includes(details.originalPath)) {
    paths.push(details.originalPath);
  }

  let extractedBundleResourceType: string | undefined;
  if (issue.path) {
    const bundleMatch = BUNDLE_ENTRY_PATH_RE.exec(issue.path);
    if (bundleMatch) {
      extractedBundleResourceType = bundleMatch[1];
      const relativePath = bundleMatch[2]
        ? `${extractedBundleResourceType}.${bundleMatch[2]}`
        : extractedBundleResourceType;
      if (!paths.includes(relativePath)) paths.push(relativePath);
    }
  }

  const bundleUnit = details?.bundleUnit && typeof details.bundleUnit === 'object' && !Array.isArray(details.bundleUnit)
    ? details.bundleUnit as Record<string, unknown>
    : undefined;
  const resourceType = (
    typeof details?.containedResourceType === 'string' ? details.containedResourceType
      : typeof details?.embeddedResourceType === 'string' ? details.embeddedResourceType
        : typeof bundleUnit?.resourceType === 'string' ? bundleUnit.resourceType
          : extractedBundleResourceType ?? issue.resourceType
  );

  return { paths, resourceType };
}

export function matchesRule(issue: ValidationIssue, match: AdvisorRuleMatch): boolean {
  const { paths: issuePaths, resourceType: effectiveResourceType } = resolveIssueMatchContext(issue);

  if (match.code) {
    const codes = Array.isArray(match.code) ? match.code : [match.code];
    if (!codes.some((code: string) => issue.code === code)) return false;
  }

  if (match.path) {
    const paths = Array.isArray(match.path) ? match.path : [match.path];
    if (!paths.some((path: string) => issuePaths.some((candidatePath: string) => {
      if (!/^[A-Z][A-Za-z]+(?:\.|$)/.test(path)) return candidatePath === path || candidatePath.includes(path);
      const actual = candidatePath.replace(/\[\d+\]/g, '');
      const expected = path.replace(/\[\d+\]/g, '');
      return actual === expected || actual.startsWith(`${expected}.`) || actual.startsWith(`${expected}[`);
    }))) return false;
  }

  if (match.pathRegex) {
    const patterns = Array.isArray(match.pathRegex) ? match.pathRegex : [match.pathRegex];
    if (!patterns.some((pattern: string) => issuePaths.some(candidatePath => matchesRegex(candidatePath, pattern, 'pathRegex')))) return false;
  }

  if (match.message) {
    if (!issue.message?.includes(match.message)) return false;
  }

  if (match.messageRegex) {
    const patterns = Array.isArray(match.messageRegex) ? match.messageRegex : [match.messageRegex];
    if (!patterns.some((pattern: string) => matchesRegex(issue.message, pattern, 'messageRegex'))) return false;
  }

  if (match.aspect) {
    const aspects = Array.isArray(match.aspect) ? match.aspect : [match.aspect];
    if (!aspects.some((aspect: string) => issue.aspect === aspect)) return false;
  }

  if (match.severity) {
    const severities = Array.isArray(match.severity) ? match.severity : [match.severity];
    const issueSeverity = normalizeSeverityForMatch(issue.severity);
    if (!severities.some((severity: string) => normalizeSeverityForMatch(severity) === issueSeverity)) return false;
  }

  if (match.profile) {
    const profiles = Array.isArray(match.profile) ? match.profile : [match.profile];
    if (!profiles.some(profile => /^(https?:|urn:)/.test(profile)
      ? profile.endsWith('/') ? issue.profile?.startsWith(profile)
        : profile.includes('|') ? issue.profile === profile : issue.profile?.split('|', 1)[0] === profile
      : issue.profile === profile || issue.profile?.includes(profile))) return false;
  }

  if (match.ruleId) {
    const ruleIds = Array.isArray(match.ruleId) ? match.ruleId : [match.ruleId];
    if (!ruleIds.some(ruleId => issue.ruleId === ruleId || (ruleId.endsWith('-') && issue.ruleId?.startsWith(ruleId)))) return false;
  }

  if (match.resourceType) {
    const types = Array.isArray(match.resourceType) ? match.resourceType : [match.resourceType];
    if (!types.some((resourceType: string) => effectiveResourceType
      ? effectiveResourceType === resourceType
      : issuePaths.some(p => p === resourceType || p.startsWith(`${resourceType}.`) || p.startsWith(`${resourceType}[`)))) return false;
  }

  return true;
}

/**
 * Patterns already reported as uncompilable. Rule matching runs per issue, so
 * without this a single broken rule would log once per finding.
 */
const reportedInvalidPatterns = new Set<string>();

function matchesRegex(
  value: string | undefined,
  pattern: string,
  field: 'messageRegex' | 'pathRegex' = 'messageRegex',
): boolean {
  if (!value) return false;
  try {
    return new RegExp(pattern).test(value);
  } catch {
    // A rule whose pattern does not compile never matches anything. Staying
    // silent about it makes the rule look applied when it was never evaluated.
    const key = `${field}:${pattern}`;
    if (!reportedInvalidPatterns.has(key)) {
      reportedInvalidPatterns.add(key);
      logger.warn(
        `[AdvisorRules] Ignoring a rule match: ${field} is not a valid regular expression`,
        { [field]: pattern },
      );
    }
    return false;
  }
}

/** Test seam: rule sets change between runs, so the report-once memory must reset. */
export function resetAdvisorRuleDiagnostics(): void {
  reportedInvalidPatterns.clear();
}
