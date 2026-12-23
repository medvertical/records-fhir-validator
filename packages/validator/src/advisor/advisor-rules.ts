import type { AdvisorRule, AdvisorRuleApplication, AdvisorRuleMatch, AdvisorRuleTransform, ValidationIssue } from '@records-fhir/validation-types';
import { matchesRule, resetAdvisorRuleDiagnostics } from './advisor-rule-matcher.js';
import { logger } from '../logger.js';

export type { AdvisorRule, AdvisorRuleMatch, AdvisorRuleTransform };
export { resetAdvisorRuleDiagnostics };
export {
  convertFirelyQCRules,
  convertGematikRules,
  type FirelyQCRule,
  type GematikPluginYaml,
  type GematikTransformation,
} from './advisor-rule-matcher.js';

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
      || String(left.rule.id ?? '').localeCompare(String(right.rule.id ?? ''))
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

export const CANONICAL_URL_SANITY_RULES: AdvisorRule[] = [
  // SNOMED typo: srt instead of sct
  {
    id: 'builtin-snomed-srt-typo',
    action: 'override-message',
    match: { message: 'http://snomed.info/srt' },
    transform: { message: 'Likely typo: http://snomed.info/srt should be http://snomed.info/sct (SNOMED CT)' },
    reason: 'Known ecosystem typo — srt vs sct',
    enabled: true,
  },
  // SNOMED trailing space
  {
    id: 'builtin-snomed-trailing-space',
    action: 'override-message',
    match: { message: 'http://snomed.info/sct ' },
    transform: { message: 'Trailing space in SNOMED CT system URL: "http://snomed.info/sct " — remove whitespace' },
    reason: 'Known ecosystem typo — trailing space',
    enabled: true,
  },
  // LOINC https instead of http
  {
    id: 'builtin-loinc-https',
    action: 'override-message',
    match: { message: 'https://loinc.org' },
    transform: { message: 'Wrong protocol: https://loinc.org should be http://loinc.org (LOINC uses http)' },
    reason: 'Known ecosystem typo — https vs http for LOINC',
    enabled: true,
  },
  // LOINC trailing slash
  {
    id: 'builtin-loinc-trailing-slash',
    action: 'override-message',
    match: { message: 'http://loinc.org/' },
    transform: { message: 'Trailing slash in LOINC system URL: "http://loinc.org/" — use "http://loinc.org" without slash' },
    reason: 'Known ecosystem typo — trailing slash',
    enabled: true,
  },
  // HL7 FHIR canonical trailing slash
  {
    id: 'builtin-hl7-trailing-slash',
    action: 'override-message',
    match: { messageRegex: '(^|[^A-Za-z0-9+.-])http://hl7\\.org/fhir/($|[^A-Za-z0-9._~:/?#\\[\\]@!$&()*+,;=%-])' },
    transform: { message: 'Trailing slash on HL7 FHIR canonical URL — may cause resolution failures' },
    reason: 'Trailing slash breaks canonical resolution',
    enabled: true,
  },
];

/**
 * Known canonical URL normalization mappings.
 * Left = what appears in resources, Right = correct canonical.
 */
export const CANONICAL_URL_NORMALIZATIONS: Array<{
  pattern: string | RegExp;
  canonical: string;
  description: string;
}> = [
  {
    pattern: 'http://snomed.info/srt',
    canonical: 'http://snomed.info/sct',
    description: 'SNOMED CT typo: srt → sct',
  },
  {
    pattern: /^http:\/\/snomed\.info\/sct\s+$/,
    canonical: 'http://snomed.info/sct',
    description: 'SNOMED CT trailing whitespace',
  },
  {
    pattern: 'https://loinc.org',
    canonical: 'http://loinc.org',
    description: 'LOINC uses http, not https',
  },
  {
    pattern: 'http://loinc.org/',
    canonical: 'http://loinc.org',
    description: 'LOINC trailing slash',
  },
  {
    pattern: /^(http:\/\/hl7\.org\/fhir\/.+)\/$/,
    canonical: '$1',
    description: 'HL7 FHIR canonical trailing slash',
  },
  {
    pattern: 'http://unitsofmeasure.org/',
    canonical: 'http://unitsofmeasure.org',
    description: 'UCUM trailing slash',
  },
  {
    pattern: 'https://unitsofmeasure.org',
    canonical: 'http://unitsofmeasure.org',
    description: 'UCUM uses http, not https',
  },
  {
    pattern: 'http://www.nlm.nih.gov/research/umls/rxnorm/',
    canonical: 'http://www.nlm.nih.gov/research/umls/rxnorm',
    description: 'RxNorm trailing slash',
  },
  {
    pattern: 'https://www.nlm.nih.gov/research/umls/rxnorm',
    canonical: 'http://www.nlm.nih.gov/research/umls/rxnorm',
    description: 'RxNorm uses http, not https',
  },
  {
    pattern: 'http://hl7.org/fhir/sid/icd-10/',
    canonical: 'http://hl7.org/fhir/sid/icd-10',
    description: 'ICD-10 trailing slash',
  },
  {
    pattern: 'http://fhir.de/CodeSystem/bfarm/icd-10-gm/',
    canonical: 'http://fhir.de/CodeSystem/bfarm/icd-10-gm',
    description: 'ICD-10-GM (DE) trailing slash',
  },
  {
    pattern: 'http://fhir.de/CodeSystem/bfarm/ops/',
    canonical: 'http://fhir.de/CodeSystem/bfarm/ops',
    description: 'OPS (DE) trailing slash',
  },
  {
    pattern: 'http://fhir.de/CodeSystem/bfarm/atc/',
    canonical: 'http://fhir.de/CodeSystem/bfarm/atc',
    description: 'ATC-DE trailing slash',
  },
  {
    pattern: /^urn:oid:2\.16\.840\.1\.113883\.6\.(\d+)\s*$/,
    canonical: 'urn:oid:2.16.840.1.113883.6.$1',
    description: 'OID trailing whitespace',
  },
  {
    pattern: 'http://terminology.hl7.org/CodeSystem/v3-ActCode/',
    canonical: 'http://terminology.hl7.org/CodeSystem/v3-ActCode',
    description: 'v3-ActCode trailing slash',
  },
];

/**
 * Normalize a canonical URL using the known mappings.
 * Returns the corrected URL if a match is found, or the original.
 */
export function normalizeCanonicalUrl(url: string): { normalized: string; wasNormalized: boolean; description?: string } {
  for (const mapping of CANONICAL_URL_NORMALIZATIONS) {
    if (typeof mapping.pattern === 'string') {
      if (url === mapping.pattern) {
        const normalized = mapping.canonical;
        return { normalized, wasNormalized: true, description: mapping.description };
      }
    } else {
      const match = url.match(mapping.pattern);
      if (match) {
        let normalized = mapping.canonical;
        for (let i = 1; i < match.length; i++) {
          normalized = normalized.replace(`$${i}`, match[i]);
        }
        return { normalized, wasNormalized: true, description: mapping.description };
      }
    }
  }
  return { normalized: url, wasNormalized: false };
}
