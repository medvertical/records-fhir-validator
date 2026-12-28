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
  // SNOMED https instead of http
  {
    id: 'builtin-snomed-https',
    action: 'override-message',
    match: { message: 'https://snomed.info/sct' },
    transform: { message: 'Wrong protocol: https://snomed.info/sct should be http://snomed.info/sct (SNOMED CT uses http)' },
    reason: 'Known ecosystem typo — https vs http for SNOMED CT',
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
  // UCUM https instead of http
  {
    id: 'builtin-ucum-https',
    action: 'override-message',
    match: { message: 'https://unitsofmeasure.org' },
    transform: { message: 'Wrong protocol: https://unitsofmeasure.org should be http://unitsofmeasure.org (UCUM uses http)' },
    reason: 'Known ecosystem typo — https vs http for UCUM',
    enabled: true,
  },
  // HL7 Terminology https instead of http
  {
    id: 'builtin-hl7-terminology-https',
    action: 'override-message',
    match: { messageRegex: 'https://terminology\\.hl7\\.org/' },
    transform: { message: 'Wrong protocol: HL7 Terminology canonical URIs use http://terminology.hl7.org/ rather than https://' },
    reason: 'Known ecosystem typo — https vs http for HL7 Terminology',
    enabled: true,
  },
  // HL7 FHIR https instead of http
  {
    id: 'builtin-hl7-fhir-https',
    action: 'override-message',
    match: { messageRegex: 'https://hl7\\.org/fhir/' },
    transform: { message: 'Wrong protocol: HL7 FHIR canonical URIs use http://hl7.org/fhir/ rather than https://' },
    reason: 'Known ecosystem typo — https vs http for HL7 FHIR',
    enabled: true,
  },
  // ValueSet canonical URL used in place of a CodeSystem URI
  {
    id: 'builtin-coding-system-valueset-url',
    action: 'override-message',
    match: {
      messageRegex: '(?:Coding\\.system|code system|CodeSystem)[:\\s\'"]{1,4}https?://[^\\s\'"<>]+/ValueSet/',
    },
    transform: { message: 'ValueSet canonical URL used as Coding.system — replace it with the underlying CodeSystem URI (for example http://terminology.hl7.org/CodeSystem/...)' },
    reason: 'ValueSet URLs cannot be used as Coding.system URIs',
    enabled: true,
  },
  // Embedded |version suffix appended to a CodeSystem URI in Coding.system
  {
    id: 'builtin-coding-system-embedded-version',
    action: 'override-message',
    match: {
      messageRegex: [
        '(?:Coding\\.system|code system|CodeSystem)[:\\s\'"]{1,4}https?://(?:loinc\\.org|snomed\\.info/sct|unitsofmeasure\\.org)\\|[^\\s\'"<>]+',
        '(?:Coding\\.system|code system|CodeSystem)[:\\s\'"]{1,4}https?://terminology\\.hl7\\.org/CodeSystem/[^\\s|\'"<>]+\\|[^\\s\'"<>]+',
      ],
    },
    transform: { message: 'CodeSystem URI in Coding.system contains an embedded "|version" suffix — place the version in Coding.version instead' },
    reason: 'Embedded |version breaks Coding.system matching and search',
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
  // HL7 Germany fhir.de https instead of http
  {
    id: 'builtin-fhir-de-https',
    action: 'override-message',
    match: { messageRegex: 'https://fhir\\.de/' },
    transform: { message: 'Wrong protocol: HL7 Germany fhir.de canonical URIs use http://fhir.de/ rather than https://' },
    reason: 'Known ecosystem typo — https vs http for HL7 Germany fhir.de',
    enabled: true,
  },
  // KBV http instead of https
  {
    id: 'builtin-kbv-http',
    action: 'override-message',
    match: { messageRegex: 'http://fhir\\.kbv\\.de/' },
    transform: { message: 'Wrong protocol: KBV canonical URIs use https://fhir.kbv.de/ rather than http://' },
    reason: 'Known ecosystem typo — http vs https for KBV',
    enabled: true,
  },
  // gematik http instead of https
  {
    id: 'builtin-gematik-http',
    action: 'override-message',
    match: { messageRegex: 'http://gematik\\.de/fhir/' },
    transform: { message: 'Wrong protocol: gematik canonical URIs use https://gematik.de/fhir/ rather than http://' },
    reason: 'Known ecosystem typo — http vs https for gematik',
    enabled: true,
  },
  // HL7 Switzerland https instead of http
  {
    id: 'builtin-fhir-ch-https',
    action: 'override-message',
    match: { messageRegex: 'https://fhir\\.ch/ig/' },
    transform: { message: 'Wrong protocol: HL7 Switzerland canonical URIs use http://fhir.ch/ig/ rather than https://' },
    reason: 'Known ecosystem typo — https vs http for HL7 Switzerland',
    enabled: true,
  },
  // Austrian ELGA TerminoloGit http instead of https
  {
    id: 'builtin-termgit-at-http',
    action: 'override-message',
    match: { messageRegex: 'http://termgit\\.elga\\.gv\\.at/' },
    transform: { message: 'Wrong protocol: Austrian ELGA TerminoloGit canonical URIs use https://termgit.elga.gv.at/ rather than http://' },
    reason: 'Known ecosystem typo — http vs https for Austrian ELGA TerminoloGit',
    enabled: true,
  },
  // Israel DGMC https instead of http
  {
    id: 'builtin-fhir-il-dgmc-https',
    action: 'override-message',
    match: { messageRegex: 'https://fhir\\.dgmc\\.health\\.gov\\.il/' },
    transform: { message: 'Wrong protocol: Israel DGMC canonical URIs use http://fhir.dgmc.health.gov.il/ rather than https://' },
    reason: 'Known ecosystem typo — https vs http for Israel DGMC (fhir.dgmc.health.gov.il)',
    enabled: true,
  },
  // Israel HDP https instead of http
  {
    id: 'builtin-fhir-il-hdp-https',
    action: 'override-message',
    match: { messageRegex: 'https://hdp\\.fhir\\.health\\.gov\\.il/' },
    transform: { message: 'Wrong protocol: Israel HDP canonical URIs use http://hdp.fhir.health.gov.il/ rather than https://' },
    reason: 'Known ecosystem typo — https vs http for Israel HDP (hdp.fhir.health.gov.il)',
    enabled: true,
  },
  // SNOMED CT US Edition URI placed in Coding.system instead of Coding.version
  {
    id: 'builtin-snomed-us-edition-in-system',
    action: 'override-message',
    match: { messageRegex: 'https?://snomed\\.info/sct/731000124108(?:/version/\\d{8})?/?' },
    transform: {
      message:
        'SNOMED CT US Edition URI used as Coding.system — set Coding.system to "http://snomed.info/sct" and place "http://snomed.info/sct/731000124108" (or the dated release URI) in Coding.version',
    },
    reason: 'SNOMED CT edition URIs belong in Coding.version, not Coding.system',
    enabled: true,
  },
  // AMA CPT https instead of http
  {
    id: 'builtin-cpt-https',
    action: 'override-message',
    match: { messageRegex: 'https://www\\.ama-assn\\.org/go/cpt/?' },
    transform: { message: 'Wrong protocol: AMA CPT canonical URI uses http://www.ama-assn.org/go/cpt rather than https://' },
    reason: 'Known US terminology protocol typo — https vs http for CPT',
    enabled: true,
  },
  // NLM RxNorm https instead of http
  {
    id: 'builtin-rxnorm-https',
    action: 'override-message',
    match: { messageRegex: 'https://www\\.nlm\\.nih\\.gov/research/umls/rxnorm/?' },
    transform: { message: 'Wrong protocol: RxNorm canonical URI uses http://www.nlm.nih.gov/research/umls/rxnorm rather than https://' },
    reason: 'Known US terminology protocol typo — https vs http for RxNorm',
    enabled: true,
  },
  // CMS HCPCS https instead of http
  {
    id: 'builtin-hcpcs-https',
    action: 'override-message',
    match: { messageRegex: 'https://www\\.cms\\.gov/Medicare/Coding/HCPCSReleaseCodeSets/?' },
    transform: { message: 'Wrong protocol: CMS HCPCS canonical URI uses http://www.cms.gov/Medicare/Coding/HCPCSReleaseCodeSets rather than https://' },
    reason: 'Known US terminology protocol typo — https vs http for HCPCS',
    enabled: true,
  },
  // NUCC Provider Taxonomy https instead of http
  {
    id: 'builtin-nucc-https',
    action: 'override-message',
    match: { messageRegex: 'https://nucc\\.org/provider-taxonomy/?' },
    transform: { message: 'Wrong protocol: NUCC Provider Taxonomy canonical URI uses http://nucc.org/provider-taxonomy rather than https://' },
    reason: 'Known US terminology protocol typo — https vs http for NUCC Provider Taxonomy',
    enabled: true,
  },
  // NUBC CodeSystem http instead of https
  {
    id: 'builtin-nubc-http',
    action: 'override-message',
    match: { messageRegex: 'http://www\\.nubc\\.org/CodeSystem/' },
    transform: { message: 'Wrong protocol: NUBC canonical CodeSystem URIs use https://www.nubc.org/CodeSystem/ rather than http://' },
    reason: 'Known US terminology protocol typo — http vs https for NUBC',
    enabled: true,
  },
  // X12 CodeSystem http instead of https
  {
    id: 'builtin-x12-http',
    action: 'override-message',
    match: { messageRegex: 'http://codesystem\\.x12\\.org/' },
    transform: { message: 'Wrong protocol: X12 canonical CodeSystem URIs use https://codesystem.x12.org/ rather than http://' },
    reason: 'Known US terminology protocol typo — http vs https for X12',
    enabled: true,
  },
  // Israel Core https instead of http
  {
    id: 'builtin-fhir-il-core-https',
    action: 'override-message',
    match: { messageRegex: 'https://fhir\\.health\\.gov\\.il/' },
    transform: { message: 'Wrong protocol: Israel Core canonical URIs use http://fhir.health.gov.il/ rather than https://' },
    reason: 'Known ecosystem typo — https vs http for Israel Core (fhir.health.gov.il)',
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
    pattern: /^https?:\/\/snomed\.info\/sct\/731000124108(?:\/version\/\d{8})?\/?$/,
    canonical: 'http://snomed.info/sct',
    description: 'SNOMED CT US Edition URI belongs in Coding.version; Coding.system must be http://snomed.info/sct',
  },
  {
    pattern: 'https://snomed.info/sct',
    canonical: 'http://snomed.info/sct',
    description: 'SNOMED CT uses http, not https',
  },
  {
    pattern: /^https?:\/\/hl7\.org\/fhir\/sid\/(icd-10-cm|cvx|ndc)\/$/,
    canonical: 'http://hl7.org/fhir/sid/$1',
    description: 'US HL7 SID canonical uses http without trailing slash',
  },
  {
    pattern: /^https:\/\/(hl7\.org\/fhir\/sid\/(?:icd-10-cm|cvx|ndc))$/,
    canonical: 'http://$1',
    description: 'US HL7 SID canonical uses http, not https',
  },
  {
    pattern: /^https:\/\/(terminology\.hl7\.org\/.+)$/,
    canonical: 'http://$1',
    description: 'HL7 Terminology canonicals use http, not https',
  },
  {
    pattern: /^https:\/\/(hl7\.org\/fhir\/.+)$/,
    canonical: 'http://$1',
    description: 'HL7 FHIR canonicals use http, not https',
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
    pattern: /^https:\/\/www\.nlm\.nih\.gov\/research\/umls\/rxnorm\/?$/,
    canonical: 'http://www.nlm.nih.gov/research/umls/rxnorm',
    description: 'RxNorm uses http, not https',
  },
  {
    pattern: /^https:\/\/www\.ama-assn\.org\/go\/cpt\/?$/,
    canonical: 'http://www.ama-assn.org/go/cpt',
    description: 'AMA CPT uses http, not https',
  },
  {
    pattern: 'http://www.ama-assn.org/go/cpt/',
    canonical: 'http://www.ama-assn.org/go/cpt',
    description: 'AMA CPT trailing slash',
  },
  {
    pattern: /^https:\/\/www\.cms\.gov\/Medicare\/Coding\/HCPCSReleaseCodeSets\/?$/,
    canonical: 'http://www.cms.gov/Medicare/Coding/HCPCSReleaseCodeSets',
    description: 'CMS HCPCS uses http, not https',
  },
  {
    pattern: 'http://www.cms.gov/Medicare/Coding/HCPCSReleaseCodeSets/',
    canonical: 'http://www.cms.gov/Medicare/Coding/HCPCSReleaseCodeSets',
    description: 'CMS HCPCS trailing slash',
  },
  {
    pattern: /^https:\/\/nucc\.org\/provider-taxonomy\/?$/,
    canonical: 'http://nucc.org/provider-taxonomy',
    description: 'NUCC Provider Taxonomy uses http, not https',
  },
  {
    pattern: 'http://nucc.org/provider-taxonomy/',
    canonical: 'http://nucc.org/provider-taxonomy',
    description: 'NUCC Provider Taxonomy trailing slash',
  },
  {
    pattern: /^http:\/\/(www\.nubc\.org\/CodeSystem\/.+[^/])\/?$/,
    canonical: 'https://$1',
    description: 'NUBC CodeSystem canonicals use https, not http',
  },
  {
    pattern: /^(https:\/\/www\.nubc\.org\/CodeSystem\/.+[^/])\/$/,
    canonical: '$1',
    description: 'NUBC CodeSystem canonical trailing slash',
  },
  {
    pattern: /^http:\/\/(codesystem\.x12\.org\/.+[^/])\/?$/,
    canonical: 'https://$1',
    description: 'X12 CodeSystem canonicals use https, not http',
  },
  {
    pattern: /^(https:\/\/codesystem\.x12\.org\/.+[^/])\/$/,
    canonical: '$1',
    description: 'X12 CodeSystem canonical trailing slash',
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
    pattern: 'http://fhir.de/CodeSystem/ifa/pzn/',
    canonical: 'http://fhir.de/CodeSystem/ifa/pzn',
    description: 'PZN (DE) trailing slash',
  },
  {
    pattern: /^https:\/\/(fhir\.de\/.+[^/])\/?$/,
    canonical: 'http://$1',
    description: 'HL7 Germany fhir.de canonicals use http, not https',
  },
  {
    pattern: /^(http:\/\/fhir\.de\/.+[^/])\/$/,
    canonical: '$1',
    description: 'HL7 Germany fhir.de canonical trailing slash',
  },
  {
    pattern: /^http:\/\/(fhir\.kbv\.de\/.+[^/])\/?$/,
    canonical: 'https://$1',
    description: 'KBV canonicals use https, not http',
  },
  {
    pattern: /^(https:\/\/fhir\.kbv\.de\/.+[^/])\/$/,
    canonical: '$1',
    description: 'KBV canonical trailing slash',
  },
  {
    pattern: /^http:\/\/(gematik\.de\/fhir\/.+[^/])\/?$/,
    canonical: 'https://$1',
    description: 'gematik canonicals use https, not http',
  },
  {
    pattern: /^(https:\/\/gematik\.de\/fhir\/.+[^/])\/$/,
    canonical: '$1',
    description: 'gematik canonical trailing slash',
  },
  {
    pattern: /^https:\/\/(fhir\.ch\/ig\/.+[^/])\/?$/,
    canonical: 'http://$1',
    description: 'HL7 Switzerland canonicals use http, not https',
  },
  {
    pattern: /^(http:\/\/fhir\.ch\/ig\/.+[^/])\/$/,
    canonical: '$1',
    description: 'HL7 Switzerland canonical trailing slash',
  },
  {
    pattern: /^http:\/\/(termgit\.elga\.gv\.at\/.+[^/])\/?$/,
    canonical: 'https://$1',
    description: 'Austrian ELGA TerminoloGit canonicals use https, not http',
  },
  {
    pattern: /^(https:\/\/termgit\.elga\.gv\.at\/.+[^/])\/$/,
    canonical: '$1',
    description: 'Austrian ELGA TerminoloGit canonical trailing slash',
  },
  {
    pattern: /^https:\/\/(fhir\.dgmc\.health\.gov\.il\/[^/\s]+(?:\/[^/\s]+)*)\/?$/,
    canonical: 'http://$1',
    description: 'Israel DGMC canonicals use http, not https',
  },
  {
    pattern: /^(http:\/\/fhir\.dgmc\.health\.gov\.il\/[^/\s]+(?:\/[^/\s]+)*)\/$/,
    canonical: '$1',
    description: 'Israel DGMC canonical trailing slash',
  },
  {
    pattern: /^https:\/\/(hdp\.fhir\.health\.gov\.il\/[^/\s]+(?:\/[^/\s]+)*)\/?$/,
    canonical: 'http://$1',
    description: 'Israel HDP canonicals use http, not https',
  },
  {
    pattern: /^(http:\/\/hdp\.fhir\.health\.gov\.il\/[^/\s]+(?:\/[^/\s]+)*)\/$/,
    canonical: '$1',
    description: 'Israel HDP canonical trailing slash',
  },
  {
    pattern: /^https:\/\/(fhir\.health\.gov\.il\/[^/\s]+(?:\/[^/\s]+)*)\/?$/,
    canonical: 'http://$1',
    description: 'Israel Core fhir.health.gov.il canonicals use http, not https',
  },
  {
    pattern: /^(http:\/\/fhir\.health\.gov\.il\/[^/\s]+(?:\/[^/\s]+)*)\/$/,
    canonical: '$1',
    description: 'Israel Core fhir.health.gov.il canonical trailing slash',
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
