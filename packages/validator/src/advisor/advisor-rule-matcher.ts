import type { AdvisorRule, AdvisorRuleMatch, ValidationIssue } from '@records-fhir/validation-types';
import { logger } from '../logger.js';
import { compileSafeRegex, MAX_SAFE_REGEX_INPUT_LENGTH } from '../utils/safe-regex.js';
import { resolveHapiMessageIdCodes } from '../validation-pack/validation-pack-routing.js';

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
  if (!value || value.length > MAX_SAFE_REGEX_INPUT_LENGTH) return false;
  const compiled = compileSafeRegex(pattern);
  if (!compiled) {
    // A rule whose pattern does not compile or fails safety checks never matches.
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
  return compiled.test(value);
}

/** Test seam: rule sets change between runs, so the report-once memory must reset. */
export function resetAdvisorRuleDiagnostics(): void {
  reportedInvalidPatterns.clear();
}

export interface GematikPluginYaml {
  configSpecVersion?: '2.0' | '3.0' | string;
  fhirPackage?: Array<{ packageName: string; packageVersion: string }>;
  validationMessageTransformations?: GematikTransformation[];
  validationOptions?: {
    validationMessagesFilterStrategy?: string;
    profileValidityPeriodCheckStrategy?: string;
    recursiveModePolicy?: string;
    messageTransformations?: GematikTransformation[];
  };
}

export interface GematikTransformation {
  severityLevelFrom: string;
  severityLevelTo: string;
  locatorString?: string;
  messageId?: string;
  messageLocationRegex?: string;
}

export function convertGematikRules(gematik: GematikPluginYaml): AdvisorRule[] {
  const transformations = [
    ...(gematik.validationMessageTransformations ?? []),
    ...(gematik.validationOptions?.messageTransformations ?? []),
  ];
  return transformations.map((t, i) => {
    const fromSeverity = normalizeSeverityForMatch(t.severityLevelFrom);
    const toSeverity = normalizeSeverityForMatch(t.severityLevelTo);
    return {
      id: `gematik-${i + 1}`,
      action: toSeverity === 'ignore' ? 'suppress' as const : 'override-severity' as const,
      match: {
        severity: fromSeverity,
        ...(t.locatorString ? { message: t.locatorString } : {}),
        ...(t.messageLocationRegex ? { pathRegex: t.messageLocationRegex } : {}),
        ...(t.messageId ? { code: resolveHapiMessageIdCodes(t.messageId) } : {}),
      },
      transform: toSeverity !== 'ignore' ? { severity: toSeverity as 'error' | 'warning' | 'information' } : undefined,
      reason: `Imported from gematik plugin (transformation ${i + 1})`,
      origin: 'pack' as const,
      enabled: true,
    };
  });
}

export interface FirelyQCRule {
  action: 'suppress' | 'error';
  issue?: string;
  expression?: string;
}

export function convertFirelyQCRules(rules: FirelyQCRule[]): AdvisorRule[] {
  return rules.map((r, i) => ({
    id: `firely-qc-${i + 1}`,
    action: r.action === 'suppress' ? 'suppress' as const : 'override-severity' as const,
    match: { ...(r.issue ? { code: r.issue } : {}), ...(r.expression ? { message: r.expression } : {}) },
    transform: r.action === 'error' ? { severity: 'error' as const } : undefined,
    reason: `Imported from Firely QC rule ${i + 1}`,
    enabled: true,
  }));
}
