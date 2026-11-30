import type { ValidationIssue } from '@records-fhir/validation-types';
import { normalizeRequiredElementPath } from './validation-issue-dedupe-utils.js';
import { getDetailsRecord, getIssuePath } from './validation-issue-dedupe-common.js';

export function getRequiredBindingViolationKey(issue: ValidationIssue): string | null {
  if (
    issue.code !== 'profile-required-binding-violation'
    && issue.code !== 'terminology-binding-required'
    && issue.code !== 'terminology-binding-required-code'
  ) return null;
  const details = issue.details;
  if (!details || typeof details !== 'object' || Array.isArray(details)) return null;
  const valueSet = (details as Record<string, unknown>).valueSet;
  if (typeof valueSet !== 'string' || valueSet.length === 0) return null;
  return `${normalizeRequiredElementPath(issue)}|${valueSet}`;
}

export function isRedundantProfileRequiredBindingIssue(
  issue: ValidationIssue,
  terminologyRequiredBindingKeys: Set<string>,
): boolean {
  if (issue.code !== 'profile-required-binding-violation') return false;
  const key = getRequiredBindingViolationKey(issue);
  return Boolean(key && terminologyRequiredBindingKeys.has(key));
}

export function isRedundantTerminologyNotFoundIssue(
  issue: ValidationIssue,
  invalidUriPaths: Set<string>,
  invalidTerminologySystemPaths: Set<string>,
): boolean {
  if (invalidUriPaths.size === 0 && invalidTerminologySystemPaths.size === 0) return false;
  if (issue.code !== 'not-found' && issue.code !== 'terminology-codesystem-unresolvable') return false;
  const path = normalizeRequiredElementPath(issue);
  return invalidUriPaths.has(path) || invalidTerminologySystemPaths.has(path);
}

export function isTerminologySystemInvalidIssue(issue: ValidationIssue): boolean {
  return issue.code === 'terminology-code-invalid'
    && normalizeRequiredElementPath(issue).endsWith('.system');
}

interface UnverifiedBindingRef {
  aspect: ValidationIssue['aspect'];
  schemaVersion: ValidationIssue['schemaVersion'];
  resourceType: ValidationIssue['resourceType'];
  bundleUnit: unknown;
  path: string;
  fieldPath: string;
  system: string;
  code: string;
  version?: string;
}

export function redundantLocalCodeSystemUnverifiedIssues(
  issues: ValidationIssue[],
  invalidUriPaths: Set<string>,
  invalidSystemPaths: Set<string>,
): Set<ValidationIssue> {
  const unresolved = new Set<string>();
  const unverifiedBindings: UnverifiedBindingRef[] = [];
  for (const issue of issues) {
    const details = getDetailsRecord(issue);
    if (
      issue.code === 'terminology-codesystem-unresolvable'
      && details?.validationComplete === false
      && details.validationStatus === 'incomplete'
      && !isRedundantTerminologyNotFoundIssue(issue, invalidUriPaths, invalidSystemPaths)
    ) {
      const key = codeSystemUncertaintyKey(issue, 'system');
      if (key) unresolved.add(key);
      continue;
    }
    const binding = toUnverifiedBindingRef(issue, details);
    if (binding) unverifiedBindings.push(binding);
  }
  return new Set(issues.filter(issue => {
    if (issue.code !== 'terminology-codesystem-unverified' || issue.severity !== 'information') return false;
    const details = getDetailsRecord(issue);
    if (details?.reason === 'local-code-system-unverified') {
      const key = codeSystemUncertaintyKey(issue, 'code');
      return key !== null && unresolved.has(key);
    }
    if (details?.reason === 'snapshot-unavailable') {
      return hasMatchingUnverifiedBinding(issue, details, unverifiedBindings);
    }
    return false;
  }));
}

function toUnverifiedBindingRef(
  issue: ValidationIssue,
  details: Record<string, unknown> | undefined,
): UnverifiedBindingRef | null {
  if (
    issue.code !== 'terminology-binding-unverified'
    || (details?.validationComplete !== false && details?.validationStatus !== 'incomplete')
    || typeof details?.system !== 'string' || !details.system
    || typeof details?.code !== 'string' || !details.code
  ) return null;
  return {
    aspect: issue.aspect,
    schemaVersion: issue.schemaVersion,
    resourceType: issue.resourceType,
    bundleUnit: details.bundleUnit,
    path: issue.path ?? '',
    fieldPath: getIssuePath(issue),
    system: details.system,
    code: details.code,
    version: typeof details.codeSystemVersion === 'string' ? details.codeSystemVersion : undefined,
  };
}

function hasMatchingUnverifiedBinding(
  issue: ValidationIssue,
  details: Record<string, unknown>,
  bindings: UnverifiedBindingRef[],
): boolean {
  const system = details.system, code = details.code, version = details.codeSystemVersion;
  const path = issue.path ?? '', fieldPath = getIssuePath(issue);
  if (
    typeof system !== 'string' || !system
    || typeof code !== 'string' || !code
    || (version !== undefined && typeof version !== 'string')
    || !path.endsWith('.code') || !fieldPath.endsWith('.code')
  ) return false;
  const codingPath = path.slice(0, -'.code'.length);
  const codingFieldPath = fieldPath.slice(0, -'.code'.length);
  const conceptPath = codingPath.replace(/\.coding(?:\[\d+\])?$/, '');
  const conceptFieldPath = codingFieldPath.replace(/\.coding(?:\[\d+\])?$/, '');
  return bindings.some(binding =>
    binding.aspect === issue.aspect
    && binding.schemaVersion === issue.schemaVersion
    && binding.resourceType === issue.resourceType
    && JSON.stringify(binding.bundleUnit) === JSON.stringify(details.bundleUnit)
    && binding.system === system
    && binding.code === code
    && (binding.version === undefined || version === undefined || binding.version === version)
    && (binding.path === codingPath || binding.path === conceptPath)
    && (binding.fieldPath === codingFieldPath || binding.fieldPath === conceptFieldPath));
}

function codeSystemUncertaintyKey(issue: ValidationIssue, leaf: 'system' | 'code'): string | null {
  const details = getDetailsRecord(issue);
  const system = details?.system, code = details?.code, version = details?.codeSystemVersion;
  const path = issue.path ?? '', fieldPath = getIssuePath(issue), suffix = `.${leaf}`;
  if (typeof system !== 'string' || !system || typeof code !== 'string' || !code
    || (version !== undefined && typeof version !== 'string')
    || !path.endsWith(suffix) || !fieldPath.endsWith(suffix)) return null;
  // Preserve indices, editions and both rebased and original paths: a missing
  // definition in one coding or resource is not evidence about another.
  return JSON.stringify([
    issue.aspect, issue.schemaVersion, issue.resourceType, issue.profile, issue.definitionProfile, details?.sourceProfile,
    path.slice(0, -suffix.length), fieldPath.slice(0, -suffix.length), details?.bundleUnit,
    system, code, version,
  ]);
}
