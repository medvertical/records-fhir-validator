import type { ValidationIssue } from '@records-fhir/validation-types';
import { createValidationIssue } from '../issues/index.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function createVersionedTypeIdWarnings(params: {
  matches: string[];
  matchCount: number;
  ref: string;
  unversioned: string;
  sourceFullUrl: string | undefined;
  fullTarget: string;
  issuePath: string;
}): ValidationIssue[] {
  const { matches, matchCount, ref, unversioned, sourceFullUrl, fullTarget, issuePath } = params;
  const issues: ValidationIssue[] = [];

  issues.push(createValidationIssue({
    code: 'required',
    path: issuePath,
    resourceType: 'Bundle',
    customMessage:
      `The bundle contains no match for ${fullTarget} ` +
      'by the rules of Bundle reference resolution, but it has multiple resources ' +
      `that match ${ref} by resource type and id`,
    severityOverride: 'warning',
  }));

  const count = Math.max(matches.length, matchCount || 0);
  for (let matchIndex = 0; matchIndex < count; matchIndex++) {
    const matchedFullUrl = matches[matchIndex] || `${unversioned} (source: ${sourceFullUrl ?? ''})`;
    issues.push(createValidationIssue({
      code: 'required',
      path: issuePath,
      resourceType: 'Bundle',
      customMessage:
        `Entry ${matchIndex + 1} matches the reference ${ref} by type and id ` +
        `but its fullUrl ${matchedFullUrl} does not match the full target URL ` +
        `${fullTarget} by Bundle resolution rules`,
      severityOverride: 'warning',
    }));
  }

  return issues;
}

export function createAmbiguousTypeIdWarnings(params: {
  entries: unknown[];
  matches: number[];
  ref: string;
  issuePath: string;
  fullTarget: string;
}): ValidationIssue[] {
  const { entries, matches, ref, issuePath, fullTarget } = params;
  const issues: ValidationIssue[] = [
    createValidationIssue({
      code: 'required',
      path: issuePath,
      resourceType: 'Bundle',
      customMessage:
        `The bundle contains no match for ${fullTarget} ` +
        'by the rules of Bundle reference resolution, but it has multiple resources ' +
        `that match ${ref} by resource type and id`,
      details: {
        ambiguityKind: 'summary',
        matchedCount: matches.length,
        targetUrl: fullTarget,
      },
      severityOverride: 'warning',
    }),
  ];

  for (let i = 0; i < matches.length; i++) {
    const matchedEntryIndex = matches[i];
    const entry = entries[matchedEntryIndex];
    const matchedFullUrl = isRecord(entry) && typeof entry.fullUrl === 'string' && entry.fullUrl.length > 0
      ? entry.fullUrl
      : '(no fullUrl)';
    issues.push(createValidationIssue({
      code: 'required',
      path: issuePath,
      resourceType: 'Bundle',
      customMessage:
        `Entry ${i + 1} matches the reference ${ref} by type and id ` +
        `but its fullUrl ${matchedFullUrl} does not match the full target URL ` +
        `${fullTarget} by Bundle resolution rules`,
      details: {
        ambiguityKind: 'entry',
        matchedEntryIndex,
        matchedFullUrl,
      },
      severityOverride: 'warning',
    }));
  }

  return issues;
}
