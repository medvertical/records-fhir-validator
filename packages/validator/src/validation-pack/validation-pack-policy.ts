import type { AdvisorRuleApplication, ValidationIssue } from '@records-fhir/validation-types';
import { isRecord } from '../core/fhir-resource.js';
import { createValidationIssue } from '../issues/index.js';
import type {
  CompiledMessageTransform,
  CompiledPackPolicy,
  CompiledValidationPack,
} from './compiled-validation-pack-schema.js';
import { resolveHapiMessageIdCodes } from './hapi-message-id-map.js';

export interface ValidationPackPolicyConfig {
  packId: string;
  packVersion: string;
  dependencyListId?: string;
  fhirVersion?: 'R4' | 'R5' | 'R6';
  policy: CompiledPackPolicy;
  supportedProfiles?: CompiledValidationPack['supportedProfiles'];
  dependencyListTransforms?: readonly CompiledMessageTransform[];
}

export interface ValidationPackIssuePolicyResult {
  resultIssues: ValidationIssue[];
  evidenceIssues: ValidationIssue[];
  excludedCount: number;
  transformedCount: number;
}

function normalizeUrlBase(url: string): string {
  return url.split('|', 1)[0].trim();
}

function collectIssueUrls(issue: ValidationIssue, detailKeys: readonly string[]): string[] {
  const urls = new Set<string>();
  const details = isRecord(issue.details) ? issue.details : undefined;
  if (details) {
    for (const key of detailKeys) {
      const value = details[key];
      if (typeof value === 'string' && value.trim()) urls.add(normalizeUrlBase(value));
    }
  }
  return [...urls];
}

function issueMatchesAnyUrl(
  issue: ValidationIssue,
  configuredUrls: ReadonlySet<string>,
  detailKeys: readonly string[],
): string | null {
  if (configuredUrls.size === 0) return null;
  for (const url of collectIssueUrls(issue, detailKeys)) {
    if (configuredUrls.has(url)) return url;
  }
  const message = issue.message;
  if (typeof message === 'string' && message.length > 0) {
    for (const target of configuredUrls) {
      if (message.includes(target)) return target;
    }
  }
  return null;
}

function isTerminologyRelatedIssue(issue: ValidationIssue): boolean {
  return issue.aspect === 'terminology'
    || (typeof issue.code === 'string' && issue.code.startsWith('terminology-'));
}

function isUcumIssue(issue: ValidationIssue): boolean {
  if (typeof issue.code === 'string' && issue.code.toLowerCase().includes('ucum')) return true;
  const details = isRecord(issue.details) ? issue.details : undefined;
  const system = typeof details?.system === 'string'
    ? details.system
    : typeof details?.codeSystem === 'string' ? details.codeSystem : undefined;
  return system === 'http://unitsofmeasure.org';
}

function appendPolicyApplication(
  issue: ValidationIssue,
  entry: AdvisorRuleApplication,
): ValidationIssue {
  return {
    ...issue,
    rawSeverity: issue.rawSeverity ?? issue.severity,
    rawMessage: issue.rawMessage ?? issue.message,
    disposition: issue.disposition ?? 'active',
    advisoryApplications: [...(issue.advisoryApplications ?? []), entry],
  };
}

function normalizeSeverityForMatch(severity: string): string {
  const lower = severity.trim().toLowerCase();
  return lower === 'info' ? 'information' : lower;
}

function matchesTransform(issue: ValidationIssue, transform: CompiledMessageTransform): boolean {
  if (normalizeSeverityForMatch(issue.severity) !== normalizeSeverityForMatch(transform.severityLevelFrom)) return false;
  if (transform.messageId) {
    const allowedCodes = resolveHapiMessageIdCodes(transform.messageId);
    if (!allowedCodes.some(code => issue.code === code || issue.code?.startsWith(code))) return false;
  }
  if (transform.locatorString && !issue.message?.includes(transform.locatorString)) return false;
  if (transform.messageLocationRegex) {
    try {
      if (!new RegExp(transform.messageLocationRegex).test(issue.path ?? '')) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function applyMessageTransforms(
  issue: ValidationIssue,
  transforms: readonly CompiledMessageTransform[],
  packId: string,
): { issue: ValidationIssue; suppressed: boolean; transformed: boolean } {
  for (let index = 0; index < transforms.length; index++) {
    const transform = transforms[index];
    if (!matchesTransform(issue, transform)) continue;
    const ruleId = transform.id ?? `pack:${packId}:transform-${index + 1}`;
    if (transform.severityLevelTo === 'ignore') {
      return {
        issue: appendPolicyApplication(issue, {
          ruleId,
          action: 'suppress',
          priority: 800,
          reason: 'module-message-transformation',
          before: issue.severity,
          after: 'suppressed',
        }),
        suppressed: true,
        transformed: false,
      };
    }
    return {
      issue: appendPolicyApplication({ ...issue, severity: transform.severityLevelTo }, {
        ruleId,
        action: 'override-severity',
        priority: 800,
        reason: 'module-message-transformation',
        before: issue.severity,
        after: transform.severityLevelTo,
      }),
      suppressed: false,
      transformed: true,
    };
  }
  return { issue, suppressed: false, transformed: false };
}

/**
 * Dual-Ledger policy pass for a compiled validation pack:
 * - `resultIssues` reflects the pack's parity decision (e.g. gematik RefV parity).
 * - `evidenceIssues` preserves every raw finding, policy exclusion, and severity change.
 */
export function applyValidationPackIssuePolicies(
  issues: readonly ValidationIssue[],
  config: ValidationPackPolicyConfig | undefined,
): ValidationPackIssuePolicyResult {
  if (!config || issues.length === 0) {
    return {
      resultIssues: [...issues],
      evidenceIssues: issues.map(issue => ({
        ...issue,
        rawSeverity: issue.rawSeverity ?? issue.severity,
        rawMessage: issue.rawMessage ?? issue.message,
        disposition: issue.disposition ?? 'active',
      })),
      excludedCount: 0,
      transformedCount: 0,
    };
  }

  const ignoredSystems = new Set(config.policy.ignoredCodeSystems.map(normalizeUrlBase));
  const ignoredValueSets = new Set(config.policy.ignoredValueSets.map(normalizeUrlBase));
  const transforms: CompiledMessageTransform[] = [
    ...(config.policy.messageTransforms ?? []),
    ...(config.dependencyListTransforms ?? []),
  ];

  const resultIssues: ValidationIssue[] = [];
  const evidenceIssues: ValidationIssue[] = [];
  let excludedCount = 0;
  let transformedCount = 0;

  for (const original of issues) {
    let current: ValidationIssue = {
      ...original,
      rawSeverity: original.rawSeverity ?? original.severity,
      rawMessage: original.rawMessage ?? original.message,
      disposition: original.disposition ?? 'active',
    };
    let suppressed = false;

    // 1. Ignored CodeSystems / ValueSets (Dual-Ledger exclusion)
    if (isTerminologyRelatedIssue(current)) {
      const matchedSystem = issueMatchesAnyUrl(current, ignoredSystems, ['system', 'codeSystem', 'codeSystemUrl']);
      const matchedValueSet = !matchedSystem
        ? issueMatchesAnyUrl(current, ignoredValueSets, ['valueSet', 'valueSetUrl', 'bindingValueSet'])
        : null;
      if (matchedSystem || matchedValueSet) {
        suppressed = true;
        excludedCount++;
        current = appendPolicyApplication(current, {
          ruleId: `pack:${config.packId}:${matchedSystem ? 'ignored-code-system' : 'ignored-value-set'}`,
          action: 'suppress',
          priority: 1000,
          reason: `excluded-by-module-policy (${matchedSystem ?? matchedValueSet})`,
          before: current.severity,
          after: 'suppressed',
        });
      }
    }

    // 1b. Example URLs allowed by module policy (gematik RefV sets allowExampleUrls=true)
    if (!suppressed
      && config.policy.allowExampleUrls
      && current.code === 'structural-example-url') {
      suppressed = true;
      excludedCount++;
      current = appendPolicyApplication(current, {
        ruleId: `pack:${config.packId}:allow-example-urls`,
        action: 'suppress',
        priority: 950,
        reason: 'example-urls-allowed-by-module-policy',
        before: current.severity,
        after: 'suppressed',
      });
    }

    // 2. Unknown non-modifier extension policy (`anyExtensionsAllowed: true`)
    if (!suppressed
      && config.policy.unknownExtensionPolicy === 'allow'
      && current.code === 'profile-extension-not-found'
      && (current.severity === 'error' || current.severity === 'fatal')) {
      const details = isRecord(current.details) ? current.details : undefined;
      if (details?.extensionType !== 'modifierExtension') {
        const before = current.severity;
        current = appendPolicyApplication({ ...current, severity: 'information' }, {
          ruleId: `pack:${config.packId}:any-extensions-allowed`,
          action: 'override-severity',
          priority: 900,
          reason: 'unknown-extension-allowed-by-module-policy',
          before,
          after: 'information',
        });
        transformedCount++;
      }
    }

    // 3. UCUM severity policy
    if (!suppressed
      && config.policy.ucumValidationSeverityLevel
      && isUcumIssue(current)
      && current.severity !== config.policy.ucumValidationSeverityLevel) {
      const before = current.severity;
      current = appendPolicyApplication({ ...current, severity: config.policy.ucumValidationSeverityLevel }, {
        ruleId: `pack:${config.packId}:ucum-severity`,
        action: 'override-severity',
        priority: 850,
        reason: `ucum-severity-level:${config.policy.ucumValidationSeverityLevel}`,
        before,
        after: config.policy.ucumValidationSeverityLevel,
      });
      transformedCount++;
    }

    // 4. Pack & dependencyList validationMessageTransformations
    if (!suppressed && transforms.length > 0) {
      const outcome = applyMessageTransforms(current, transforms, config.packId);
      current = outcome.issue;
      if (outcome.suppressed) {
        suppressed = true;
        excludedCount++;
      } else if (outcome.transformed) {
        transformedCount++;
      }
    }

    evidenceIssues.push({ ...current, disposition: suppressed ? 'suppressed' : 'active' });
    if (!suppressed) resultIssues.push(current);
  }

  return { resultIssues, evidenceIssues, excludedCount, transformedCount };
}

export function checkAcceptedEncoding(
  rawFormat: 'xml' | 'json' | undefined,
  config: ValidationPackPolicyConfig | undefined,
  resourceType = 'Resource',
): ValidationIssue | null {
  const accepted = config?.policy.acceptedEncodings;
  if (!config || !rawFormat || !accepted || accepted.length === 0) return null;
  if (accepted.includes(rawFormat)) return null;
  return createValidationIssue({
    code: 'validation-pack-encoding-not-accepted',
    path: resourceType,
    resourceType,
    severityOverride: 'error',
    aspectOverride: 'structural',
    ruleId: `pack:${config.packId}:accepted-encoding`,
    customMessage: `Encoding '${rawFormat}' is not accepted by validation module '${config.packId}' (accepted: ${accepted.join(', ')})`,
    details: {
      reason: 'encoding-not-accepted',
      encoding: rawFormat,
      acceptedEncodings: [...accepted],
      packId: config.packId,
      packVersion: config.packVersion,
    },
  });
}
