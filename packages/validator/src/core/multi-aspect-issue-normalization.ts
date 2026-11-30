import { carryPatientNarrativeOrigins, reconcilePatientNarrativeIssues } from './patient-narrative-issue-reconciliation.js';
import type { StructureDefinition } from './structure-definition-types.js';
import type { AspectResult } from './multi-aspect-types.js';
import { dedupeTerminologyBindingEvidence, type ValidationIssue } from '@records-fhir/validation-types';
import {
  aggregateRemoteCodeSystemBudgetIssues,
  dedupeIssuesWithTrace,
  suppressRedundantBindingWarnings,
} from './validation-utils.js';

export function normalizeIssuesByAspect(
  aspects: AspectResult[], definition?: StructureDefinition, fhirVersion?: 'R4' | 'R5' | 'R6',
): AspectResult[] {
  const combined = carryPatientNarrativeOrigins(aspects.map(aspect => aspect.issues), aspects.flatMap(aspect => aspect.issues));
  const deduped = dedupeIssuesWithTrace(reconcilePatientNarrativeIssues(combined, definition, fhirVersion));
  const dedupeRules = new Map(deduped.suppressions.map(({ issue, ruleId }) => [evidenceIdentity(issue), ruleId]));
  const suppressedIssues = suppressRedundantBindingWarnings(deduped.issues);
  const keepIssues = new Set(suppressedIssues);

  const normalizedByAspect = new Map<string, AspectResult>();
  const ensureAspect = (aspect: AspectResult): AspectResult => {
    const existing = normalizedByAspect.get(aspect.aspect);
    if (existing) {
      if (aspect.bindingEvidence !== undefined) {
        existing.bindingEvidence = dedupeTerminologyBindingEvidence([
          ...(existing.bindingEvidence ?? []),
          ...aspect.bindingEvidence,
        ]);
      }
      return existing;
    }
    const next: AspectResult = {
      ...aspect,
      issues: [],
      evidenceIssues: [],
      ...(aspect.bindingEvidence !== undefined
        ? { bindingEvidence: dedupeTerminologyBindingEvidence(aspect.bindingEvidence) }
        : {}),
      isValid: true,
    };
    normalizedByAspect.set(aspect.aspect, next);
    return next;
  };

  for (const aspect of aspects) {
    ensureAspect(aspect);
  }

  for (const aspect of aspects) {
    for (const issue of aspect.evidenceIssues ?? aspect.issues) {
      const name = issue.aspect || aspect.aspect;
      const target = ensureAspect({
        ...aspect,
        aspect: name,
        ...(name === aspect.aspect ? {} : { bindingEvidence: undefined }),
      });
      target.evidenceIssues?.push(withDedupeEvidence(issue, dedupeRules.get(evidenceIdentity(issue))));
    }
  }

  for (const aspect of aspects) {
    for (const issue of aspect.issues) {
      if (!keepIssues.has(issue)) continue;
      const targetAspectName = typeof issue.aspect === 'string' && issue.aspect.length > 0
        ? issue.aspect
        : aspect.aspect;
      const targetAspect = normalizedByAspect.get(targetAspectName)
        ?? ensureAspect({
          aspect: targetAspectName,
          issues: [],
          validationTime: 0,
          isValid: true,
        });
      targetAspect.issues.push(issue);
    }
  }

  return Array.from(normalizedByAspect.values()).map(aspect => {
    const issues = aggregateRemoteCodeSystemBudgetIssues(aspect.issues);
    return {
      ...aspect,
      issues,
      isValid: issues.every(issue => issue.severity !== 'error' && issue.severity !== 'fatal'),
    };
  });
}

function evidenceIdentity(issue: ValidationIssue): string {
  // Advisor governance copies issues; object identity alone loses the link.
  // Exact paths and context keep unrelated Bundle/contained findings separate.
  return JSON.stringify([issue.id, issue.aspect, issue.code, issue.path, issue.profile,
    issue.definitionProfile, issue.resourceType, issue.schemaVersion, issue.details]);
}

function withDedupeEvidence(issue: ValidationIssue, ruleId: string | undefined): ValidationIssue {
  if (!ruleId) return issue;
  return {
    ...issue, rawSeverity: issue.rawSeverity ?? issue.severity, rawMessage: issue.rawMessage ?? issue.message,
    disposition: 'suppressed',
    advisoryApplications: [...(issue.advisoryApplications ?? []), {
      ruleId: `builtin-dedupe:${ruleId}`, action: 'suppress', priority: 0,
      reason: 'Redundant diagnostic; a more specific finding is retained.', before: issue.severity, after: 'suppressed',
    }],
  };
}
