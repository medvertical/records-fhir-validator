import type { ValidationIssue } from '@records-fhir/validation-types';
import { normalizeRequiredElementPath } from './validation-issue-dedupe-utils.js';

export function isRedundantBestPracticePresenceIssue(
  issue: ValidationIssue,
  cardinalityMinPaths: Set<string>,
): boolean {
  if (cardinalityMinPaths.size === 0) return false;
  if (!issue.code?.startsWith('best-practice-')) return false;
  return cardinalityMinPaths.has(normalizeRequiredElementPath(issue));
}

export function isRedundantRequiredBindingIssue(
  issue: ValidationIssue,
  cardinalityMinPaths: Set<string>,
): boolean {
  if (cardinalityMinPaths.size === 0) return false;
  if (issue.code !== 'binding-required-missing' && issue.code !== 'terminology-binding-missing') return false;
  return cardinalityMinPaths.has(normalizeRequiredElementPath(issue));
}

export function isRedundantProfileExtensionCardinalityIssue(
  issue: ValidationIssue,
  profileExtensionMinPaths: Set<string>,
): boolean {
  if (profileExtensionMinPaths.size === 0) return false;
  if (issue.code !== 'structural-cardinality-min') return false;
  return profileExtensionMinPaths.has(normalizeRequiredElementPath(issue));
}

export function isRedundantProfileSliceCardinalityIssue(
  issue: ValidationIssue,
  profileSliceMinPaths: Set<string>,
  profileSliceMinCounts?: ReadonlyMap<string, number>,
): boolean {
  if (profileSliceMinPaths.size === 0) return false;
  if (issue.code !== 'structural-cardinality-min') return false;
  const requiredPath = normalizeRequiredElementPath(issue);
  if (!profileSliceMinPaths.has(requiredPath)) return false;
  // When an element itself requires multiple occurrences (e.g. min=2 on
  // Observation.component) or multiple distinct required slices are missing,
  // the element-level minimum conveys an independent contract and is kept.
  if ((profileSliceMinCounts?.get(requiredPath) ?? 0) > 1) return false;
  if (extractExpectedCardinalityMin(issue) > 1) return false;
  return true;
}

function extractExpectedCardinalityMin(issue: ValidationIssue): number {
  const details = issue.details;
  if (details && typeof details === 'object' && !Array.isArray(details)) {
    const rawMin = (details as Record<string, unknown>).min;
    if (typeof rawMin === 'number' && Number.isFinite(rawMin)) return rawMin;
  }
  const match = issue.message?.match(/expected at least (\d+)|minimum required\s*=\s*(\d+)/i);
  const parsed = match ? Number.parseInt(match[1] ?? match[2] ?? '', 10) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : 1;
}

export function isRedundantExtensionSliceMaxIssue(
  issue: ValidationIssue,
  extensionMaxKeys: Set<string>,
): boolean {
  if (issue.code !== 'profile-slice-max-cardinality') return false;
  const key = getExtensionMaxCardinalityKey(issue);
  return Boolean(key && extensionMaxKeys.has(key));
}

export function getExtensionMaxCardinalityKey(issue: ValidationIssue): string | null {
  if (issue.code !== 'profile-extension-max-cardinality' && issue.code !== 'profile-slice-max-cardinality') return null;
  const details = issue.details;
  if (!details || typeof details !== 'object' || Array.isArray(details)) return null;
  const record = details as Record<string, unknown>;
  const rawName = issue.code === 'profile-extension-max-cardinality'
    ? record.url
    : (record.sliceName ?? record.slice);
  if (typeof rawName !== 'string' || rawName.trim().length === 0) return null;
  const normalizedName = rawName.split('/').filter(Boolean).pop()?.toLowerCase();
  if (!normalizedName) return null;
  const max = record.max;
  const found = record.found ?? record.actual;
  return [normalizeRequiredElementPath(issue), normalizedName, String(max ?? ''), String(found ?? '')].join('|');
}

export function isRedundantMustSupportBestPracticeIssue(
  issue: ValidationIssue,
  mustSupportIssuesByPath: ReadonlyMap<string, readonly ValidationIssue[]>,
): boolean {
  if (!issue.code?.startsWith('best-practice-')) return false;
  const severityRank: Record<string, number> = { info: 0, information: 0, warning: 1, error: 2, fatal: 3 };
  return mustSupportIssuesByPath.get(normalizeRequiredElementPath(issue))?.some(related =>
    (severityRank[related.severity] ?? 0) >= (severityRank[issue.severity] ?? 0)) ?? false;
}
