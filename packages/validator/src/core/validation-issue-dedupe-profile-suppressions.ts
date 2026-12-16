import type { ValidationIssue } from '@records-fhir/validation-types';
import {
  getConstraintDedupeKeys,
  normalizeIssuePathForDedupe,
} from './validation-issue-dedupe-constraints.js';
import {
  buildExtensionPathUrlKey,
  getEffectiveRuleId,
  getSpecificConstraintKey,
} from './validation-issue-dedupe-profile-signals.js';
import { normalizeRequiredElementPath } from './validation-issue-dedupe-utils.js';

export function isRedundantNameInvariantIssue(
  issue: ValidationIssue,
  specificNameInvariantRulesByPath: Map<string, Set<string>>,
): boolean {
  if (!isGenericNameInvariantIssue(issue)) return false;
  const specificRules = specificNameInvariantRulesByPath.get(normalizeRequiredElementPath(issue));
  if (!specificRules || specificRules.size === 0) return false;

  // A specialised and a profile-derived diagnostic for the same invariant
  // must not suppress each other. In that case the invariant-specific
  // diagnostic wins via `profile-specific-over-invariant-specific`.
  // Only a genuinely resource-specific name rule (for example msd-0 over
  // generic cnl-0) suppresses the generic canonical-resource diagnostic.
  const genericRule = getEffectiveRuleId(issue) ?? '';
  return Array.from(specificRules).some(specificRule => specificRule !== genericRule);
}

function isGenericNameInvariantIssue(issue: ValidationIssue): boolean {
  const code = issue.code?.trim().toLowerCase();
  if (code === 'questionnaire-invariant-que-0') return true;
  return Boolean(code?.startsWith('canonical-resource-invariant-')) &&
    (issue.message?.toLowerCase() ?? '').includes('name should be usable as an identifier');
}

export function isRedundantQuestionnaireQue1bIssue(
  issue: ValidationIssue,
  questionnaireQue1Paths: Set<string>,
): boolean {
  return questionnaireQue1Paths.size > 0 &&
    issue.code === 'constraint-violation-que-1b' &&
    questionnaireQue1Paths.has(normalizeRequiredElementPath(issue));
}

export function isRedundantMetadataMissingTimezoneIssue(
  issue: ValidationIssue,
  structuralDateTimeMissingTimezonePaths: Set<string>,
): boolean {
  if (structuralDateTimeMissingTimezonePaths.size === 0 || issue.code !== 'metadata-last-updated-missing-timezone') return false;
  const path = normalizeIssuePathForDedupe(issue);
  const lowerPath = path.toLowerCase();
  return (lowerPath === 'meta.lastupdated' || lowerPath.endsWith('.meta.lastupdated')) &&
    structuralDateTimeMissingTimezonePaths.has(path);
}

export function isRedundantRequiredElementIssue(
  issue: ValidationIssue,
  cardinalityMinPaths: Set<string>,
): boolean {
  if (cardinalityMinPaths.size === 0) return false;
  if (!['structural-required-element-missing', 'required-element-missing', 'profile-mustsupport-missing'].includes(issue.code ?? '')) return false;
  return cardinalityMinPaths.has(normalizeRequiredElementPath(issue));
}

/**
 * A pattern declared on an element is checked twice: the structural walk
 * reports the deepest property that failed, the profile walk reports the
 * element carrying the pattern. Both describe one violation, so keep the
 * deeper diagnostic — it names the property the author has to change.
 */
export function isRedundantParentPatternMismatchIssue(
  issue: ValidationIssue,
  patternMismatchPaths: Set<string>,
): boolean {
  if (
    (issue.code !== 'profile-pattern-mismatch' && issue.code !== 'profile-slice-pattern-mismatch')
    || patternMismatchPaths.size === 0
  ) {
    return false;
  }
  const path = normalizeIssuePathForDedupe(issue);
  if (!path) return false;
  const allowEqualPath = issue.code === 'profile-slice-pattern-mismatch';
  for (const candidate of patternMismatchPaths) {
    if (allowEqualPath && candidate === path) return true;
    if (candidate.length > path.length && candidate.startsWith(path)) {
      const boundary = candidate[path.length];
      if (boundary === '.' || boundary === '[') return true;
    }
  }
  return false;
}

export function isRedundantBundleInvariantPresenceIssue(
  issue: ValidationIssue,
  bundleInvariantPresencePaths: Set<string>,
): boolean {
  if (bundleInvariantPresencePaths.size === 0) return false;
  if (![
    'structural-cardinality-min',
    'structural-required-element-missing',
    'required-element-missing',
    'profile-mustsupport-missing',
  ].includes(issue.code ?? '')) return false;
  return bundleInvariantPresencePaths.has(normalizeRequiredElementPath(issue));
}

export function isRedundantGenericConstraintIssue(issue: ValidationIssue, specificKeys: Set<string>): boolean {
  if (!['profile-constraint-violation', 'profile-constraint-warning'].includes(issue.code ?? '') || specificKeys.size === 0) return false;
  const details = issue.details;
  const constraintKey = details && typeof details === 'object' && !Array.isArray(details)
    ? (details as Record<string, unknown>).constraintKey
    : undefined;
  return typeof constraintKey === 'string' && constraintKey.length > 0 &&
    getConstraintDedupeKeys(issue, constraintKey).some(key => specificKeys.has(key));
}

export function isRedundantProfileSpecificConstraintIssue(
  issue: ValidationIssue,
  invariantSpecificKeys: Set<string>,
): boolean {
  if (invariantSpecificKeys.size === 0 || !issue.code?.startsWith('constraint-violation-')) return false;
  const constraintKey = getSpecificConstraintKey(issue);
  return Boolean(constraintKey && getConstraintDedupeKeys(issue, constraintKey).some(key => invariantSpecificKeys.has(key)));
}

export function isRedundantBundleInvariantIssue(issue: ValidationIssue, specificKeys: Set<string>): boolean {
  if (!['profile-constraint-violation', 'profile-constraint-warning'].includes(issue.code ?? '') || specificKeys.size === 0) return false;
  const details = issue.details;
  const detailConstraint = details && typeof details === 'object' && !Array.isArray(details)
    ? (details as Record<string, unknown>).constraintKey
    : undefined;
  const message = issue.message ?? '';
  const constraintKey = typeof detailConstraint === 'string'
    ? detailConstraint
    : message.includes("Constraint 'bdl-7'") ? 'bdl-7'
      : message.includes("Constraint 'bdl-9'") ? 'bdl-9'
        : message.includes("Constraint 'bdl-10'") ? 'bdl-10' : undefined;
  return Boolean(constraintKey && specificKeys.has(constraintKey));
}

/**
 * When one pass confirms an extension definition is unavailable (`profile-extension-not-found`)
 * and another pass at the same path/URL falls back to `extension-resolution-undetermined`
 * under an incomplete embedded scope, keep only the definitive not-found error.
 */
export function isRedundantUndeterminedExtensionIssue(
  issue: ValidationIssue,
  extensionNotFoundKeys: Set<string>,
): boolean {
  if (extensionNotFoundKeys.size === 0 || issue.code !== 'profile-extension-validation-error') return false;
  const details = issue.details;
  const reason = details && typeof details === 'object' && !Array.isArray(details)
    ? (details as Record<string, unknown>).reason
    : undefined;
  if (reason !== 'extension-resolution-undetermined') return false;
  const key = buildExtensionPathUrlKey(issue);
  return Boolean(key && extensionNotFoundKeys.has(key));
}
