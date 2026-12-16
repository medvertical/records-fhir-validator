import { getEffectiveIssueRuleId, getSpecificIssueRuleId } from '@records-fhir/validation-types';
import type { ValidationIssue } from '@records-fhir/validation-types';
import { normalizeIssuePathForDedupe } from './validation-issue-dedupe-constraints.js';

export function buildExtensionPathUrlKey(issue: ValidationIssue): string | null {
  const details = issue.details;
  const rawUrl = details && typeof details === 'object' && !Array.isArray(details)
    ? (details as Record<string, unknown>).url
    : undefined;
  if (typeof rawUrl !== 'string') return null;
  const url = rawUrl.trim();
  const path = normalizeIssuePathForDedupe(issue);
  if (!url || !path) return null;
  return `${path}|${url}`;
}

export function getExtensionNotFoundKey(issue: ValidationIssue): string | null {
  if (issue.code !== 'profile-extension-not-found') return null;
  return buildExtensionPathUrlKey(issue);
}

export function isStructuralDateTimeMissingTimezoneIssue(issue: ValidationIssue): boolean {
  if (issue.code !== 'invalid' || issue.aspect !== 'structural') return false;
  const details = issue.details;
  const expectedType = details && typeof details === 'object' && !Array.isArray(details)
    ? (details as Record<string, unknown>).expectedType
    : undefined;
  if (expectedType !== 'dateTime' && expectedType !== 'instant') return false;
  const message = issue.message?.toLowerCase() ?? '';
  return message.includes('date has a time') && message.includes('timezone');
}

export function isSpecificNameInvariantIssue(issue: ValidationIssue): boolean {
  if (!issue.code?.startsWith('constraint-violation-') &&
      issue.code !== 'profile-constraint-warning' &&
      issue.code !== 'profile-constraint-violation') return false;
  return (issue.message?.toLowerCase() ?? '').includes('name should be usable as an identifier');
}

export function getSpecificConstraintKey(issue: ValidationIssue): string | null {
  return getSpecificIssueRuleId(issue);
}

export function getEffectiveRuleId(issue: ValidationIssue): string | null {
  return getEffectiveIssueRuleId(issue);
}

export function isInvariantSpecificConstraintIssue(issue: ValidationIssue): boolean {
  return Boolean(issue.code?.trim().toLowerCase().match(/^(?:[a-z][a-z0-9]*-)+invariant-(.+)$/));
}
