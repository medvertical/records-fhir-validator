/** Stable internal import surface for cohesive dedupe predicate families. */
import type { ValidationIssue } from '@records-fhir/validation-types';
import { normalizeRequiredElementPath } from './validation-issue-dedupe-utils.js';

export * from './validation-issue-dedupe-contained-predicates.js';
export * from './validation-issue-dedupe-cardinality-predicates.js';
export * from './validation-issue-dedupe-preference-predicates.js';
export * from './validation-issue-dedupe-reference-predicates.js';
export * from './validation-issue-dedupe-terminology-predicates.js';

export function isRedundantNarrativeRequiredElementIssue(
  issue: ValidationIssue,
  narrativeMissingDivPaths: Set<string>,
): boolean {
  if (narrativeMissingDivPaths.size === 0) return false;
  if (issue.code !== 'structural-required-element-missing') return false;
  return narrativeMissingDivPaths.has(normalizeRequiredElementPath(issue));
}

export function isRedundantDom6Issue(
  issue: ValidationIssue,
  redundantGeneratedNarrativeAdvice: Set<ValidationIssue>,
): boolean {
  return redundantGeneratedNarrativeAdvice.has(issue);
}
