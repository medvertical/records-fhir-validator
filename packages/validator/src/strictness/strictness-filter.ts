import { ENGINE_VALIDATION_ASPECTS, VALIDATION_ASPECTS, type EngineValidationAspect, type EngineValidationSettings, type ValidationAspect, type ValidationIssue, type EngineValidationSettings as ValidationSettings, type ValidationSeverity } from '@records-fhir/validation-types';
import { applyAdvisorRules, type AdvisorRule } from '../advisor/index.js';
import { logger } from '../logger.js';
import { applyPublicationEscalation, isForPublication } from './publication-escalation.js';
import { applyValidationPackIssuePolicies, type ValidationPackPolicyConfig } from '../validation-pack/validation-pack-routing.js';

export type ValidationStrictness = 'compatibility' | 'standard' | 'strict';

/**
 * Resolve the strictness level and per-aspect severity-cap lookup from
 * a settings object. Both the
 * single-aspect engine (`validation-engine-single-aspect`) and the
 * multi-aspect records-validator callback converge on the same logic.
 */
export function resolveStrictnessConfig(settings: EngineValidationSettings | undefined | null): {
  strictness: ValidationStrictness;
  aspectSeverityFor: (aspect: string) => ValidationSeverity | undefined;
} {
  const strictness = settings?.validationStrictness || 'standard';
  const aspectSeverityFor = (aspect: string): ValidationSeverity | undefined => {
    if (!settings || !isEngineValidationAspect(aspect)) return undefined;
    const sev = settings.aspects?.[aspect]?.severity;
    return sev && sev !== 'inherit' ? sev : undefined;
  };
  return { strictness, aspectSeverityFor };
}

function isEngineValidationAspect(value: string): value is EngineValidationAspect {
  return ENGINE_VALIDATION_ASPECTS.some(aspect => aspect === value);
}

function isValidationAspect(value: string): value is ValidationAspect {
  return VALIDATION_ASPECTS.some(aspect => aspect === value);
}

// Severity order for comparison (lower number = more severe)
const SEVERITY_ORDER: Record<string, number> = {
  inherit: 0, // treat inherit as most severe (no change)
  fatal: 1,
  error: 2,
  warning: 3,
  information: 4,
  info: 4, // alias for information
};

/**
 * Apply strictness-based severity adjustment to validation issues.
 * 
 * Instead of filtering issues out, this function DOWNGRADES severity:
 * - strict: no change (all severities as-is)
 * - standard: no change (default behavior)
 * - compatibility: error → warning, warning → info
 * 
 * @param issues - Array of validation issues to adjust
 * @param strictness - Global validation strictness level
 * @param aspectMaxSeverity - Optional per-aspect maximum severity cap
 * @returns Array of validation issues with adjusted severities
 */
export function applyStrictnessSeverity(
  issues: ValidationIssue[],
  strictness: ValidationStrictness,
  aspectMaxSeverity?: ValidationSeverity
): ValidationIssue[] {
  // Log for debugging
  if (aspectMaxSeverity && aspectMaxSeverity !== 'inherit') {
    logger.info(`[StrictnessSeverity] Applying aspect severity cap: ${aspectMaxSeverity} (strictness: ${strictness}, issues: ${issues.length})`);
  }

  return issues.map(issue => {
    let newSeverity: ValidationSeverity = issue.severity;

    // Skip 'inherit' severity - don't modify
    if (issue.severity === 'inherit') {
      return issue;
    }

    // 1. Apply strictness-based downgrade
    if (strictness === 'compatibility') {
      newSeverity = downgradeSeverity(newSeverity);

      // Log significant downgrades
      if (issue.severity === 'error' && newSeverity === 'warning') {
        logger.debug(`[StrictnessSeverity] Downgraded error→warning: ${issue.code || 'uncoded-issue'}`);
      }
    }
    // strict and standard: no change

    // 2. Apply per-aspect severity cap (if not 'inherit' and valid)
    if (aspectMaxSeverity && aspectMaxSeverity !== 'inherit') {
      const beforeCap = newSeverity;
      newSeverity = capSeverity(newSeverity, aspectMaxSeverity);
      if (beforeCap !== newSeverity) {
        logger.debug(`[StrictnessSeverity] Capped ${beforeCap}→${newSeverity} (max: ${aspectMaxSeverity}): ${issue.code || 'uncoded-issue'}`);
      }
    }

    // Return issue with adjusted severity (or original if unchanged)
    if (newSeverity !== issue.severity) {
      const originalDetails = typeof issue.details === 'object' ? issue.details : {};
      return {
        ...issue,
        severity: newSeverity,
        // Store original severity for reference
        details: {
          ...originalDetails,
          originalSeverity: issue.severity,
        }
      };
    }
    return issue;
  });
}

/** Apply policy to the finding's semantic aspect, independent of its executor. */
export function applyStrictnessByIssueAspect(
  issues: ValidationIssue[],
  strictness: ValidationStrictness,
  aspectSeverityFor: (aspect: string) => ValidationSeverity | undefined,
  fallbackAspect: string,
): ValidationIssue[] {
  const groups = new Map<string, number[]>();
  issues.forEach((issue, index) => {
    const aspect = typeof issue.aspect === 'string' && isValidationAspect(issue.aspect)
      ? issue.aspect : fallbackAspect;
    const indices = groups.get(aspect) ?? [];
    indices.push(index);
    groups.set(aspect, indices);
  });
  const adjusted = [...issues];
  for (const [aspect, indices] of groups) {
    applyStrictnessSeverity(indices.map(index => issues[index]), strictness, aspectSeverityFor(aspect))
      .forEach((issue, offset) => { adjusted[indices[offset]] = issue; });
  }
  return adjusted;
}

/**
 * Downgrade severity by one level.
 * error → warning, warning → info, info → info
 */
function downgradeSeverity(severity: ValidationSeverity): ValidationSeverity {
  switch (severity) {
    case 'fatal':
      return 'error';
    case 'error':
      return 'warning';
    case 'warning':
      return 'info';
    case 'info':
    case 'information':
    case 'inherit':
    default:
      return severity;
  }
}

/**
 * Cap severity to a maximum level.
 * If current severity is more severe than max, return max.
 */
function capSeverity(current: ValidationSeverity, max: ValidationSeverity): ValidationSeverity {
  // Don't cap 'inherit'
  if (current === 'inherit' || max === 'inherit') {
    return current;
  }

  const currentOrder = SEVERITY_ORDER[current] ?? 5;
  const maxOrder = SEVERITY_ORDER[max] ?? 5;

  // If current is more severe (lower number) than max, return max
  if (currentOrder < maxOrder) {
    return max;
  }
  return current;
}

/**
 * Get a human-readable description of the strictness level
 */
export function getStrictnessDescription(strictness: ValidationStrictness): string {
  switch (strictness) {
    case 'compatibility':
      return 'Lenient validation - errors shown as warnings for better interoperability';
    case 'standard':
      return 'Balanced validation with strict FHIR conformance (recommended)';
    case 'strict':
      return 'Comprehensive validation with all rules enforced at original severity';
    default:
      return 'Unknown strictness level';
  }
}

/**
 * Count issues by severity before and after strictness adjustment.
 * Useful for UI to show the impact of strictness settings.
 */
export function countSeveritiesWithStrictness(
  issues: ValidationIssue[],
  strictness: ValidationStrictness,
  aspectMaxSeverity?: ValidationSeverity
): {
  before: Record<string, number>;
  after: Record<string, number>;
  downgrades: number;
} {
  const before: Record<string, number> = { error: 0, warning: 0, info: 0 };
  const after: Record<string, number> = { error: 0, warning: 0, info: 0 };
  let downgrades = 0;

  const adjustedIssues = applyStrictnessSeverity(issues, strictness, aspectMaxSeverity);

  issues.forEach(issue => {
    const sev = issue.severity;
    if (sev !== 'inherit') {
      before[sev] = (before[sev] || 0) + 1;
    }
  });

  adjustedIssues.forEach((issue, i) => {
    const sev = issue.severity;
    if (sev !== 'inherit') {
      after[sev] = (after[sev] || 0) + 1;
    }
    if (issue.severity !== issues[i].severity) {
      downgrades++;
    }
  });

  return { before, after, downgrades };
}

/**
 * Get the effective severity for an issue after applying all adjustments.
 */
export function getEffectiveSeverity(
  originalSeverity: ValidationSeverity,
  strictness: ValidationStrictness,
  aspectMaxSeverity?: ValidationSeverity
): ValidationSeverity {
  let severity: ValidationSeverity = originalSeverity;

  // Don't modify 'inherit'
  if (severity === 'inherit') {
    return severity;
  }

  // Apply strictness downgrade
  if (strictness === 'compatibility') {
    severity = downgradeSeverity(severity);
  }

  // Apply aspect cap
  if (aspectMaxSeverity && aspectMaxSeverity !== 'inherit') {
    severity = capSeverity(severity, aspectMaxSeverity);
  }

  return severity;
}

/**
 * Best-practice findings (dom-6's narrative, the recommendations the
 * reference validator adds as best practice) take the severity the settings
 * give them. They stay informational by default, so datasets without
 * narratives keep their quality scores; `warning` reports them as the
 * reference validator does. Errors that strict mode escalated stay errors.
 */
export function applyBestPracticeSeverity(
  issues: ValidationIssue[],
  configured: ValidationSettings['bestPracticeSeverity'],
): ValidationIssue[] {
  const severity = configured === 'warning' ? 'warning' : 'information';
  return issues.map(issue => (isBestPracticeIssue(issue) && isAdvisory(issue.severity) && issue.severity !== severity
    ? { ...issue, severity }
    : issue));
}

function isBestPracticeIssue(issue: ValidationIssue): boolean {
  const details = typeof issue.details === 'object' ? issue.details : undefined;
  return issue.code === 'dom-6' || details?.bestPractice === true || (issue.tags ?? []).includes('best-practice');
}

function isAdvisory(severity: ValidationIssue['severity']): boolean {
  return severity === 'warning' || severity === 'information' || severity === 'info';
}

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
  const baseStrictness = resolveStrictnessConfig(options.settings);
  const resolvedStrictness = {
    strictness: options.strictness ?? baseStrictness.strictness,
    aspectSeverityFor: options.aspectSeverityFor ?? baseStrictness.aspectSeverityFor,
  };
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
