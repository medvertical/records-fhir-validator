import { carryPatientNarrativeOrigins } from './patient-narrative-issue-reconciliation.js';
import type { AdvisorRule } from '../advisor/index.js';
import {
  applyStrictnessByIssueAspect,
  governValidationIssues,
} from '../strictness/index.js';
import type { ValidationIssue, EngineValidationSettings as ValidationSettings } from '@records-fhir/validation-types';
import { BatchValidationAbortedError } from './batch-validator.js';
import { withIssuesSchemaVersion } from './issue-schema-version.js';
import { attachAppliedProfile } from './multi-aspect-contained-validation.js';
import type { AspectResult } from './multi-aspect-types.js';
import { createValidationErrorIssue } from './validation-utils.js';
import type { ValidationPackPolicyConfig } from '../validation-pack/validation-pack-policy.js';

interface MultiAspectRunnerOptions {
  advisorRules: AdvisorRule[];
  attributeIssues?: (issues: ValidationIssue[], executor: string) => ValidationIssue[];
  aspectSeverityFor: Parameters<typeof applyStrictnessByIssueAspect>[2];
  bestPracticeSeverity: ValidationSettings['bestPracticeSeverity'];
  collectedAspects: AspectResult[];
  fhirVersion: 'R4' | 'R5' | 'R6';
  forPublication: boolean;
  profileUrl: string;
  strictness: Parameters<typeof applyStrictnessByIssueAspect>[1];
  throwIfStopped: () => void;
  validationPackPolicy?: ValidationPackPolicyConfig;
}

/** Apply the common stop, policy, schema, timing, and failure contract for one aspect. */
export function createMultiAspectRunner(options: MultiAspectRunnerOptions) {
  return async (name: string, validate: () => Promise<ValidationIssue[]>): Promise<void> => {
    const {
      advisorRules,
      attributeIssues,
      aspectSeverityFor,
      bestPracticeSeverity,
      collectedAspects,
      fhirVersion,
      forPublication,
      profileUrl,
      strictness,
      throwIfStopped,
      validationPackPolicy,
    } = options;
    throwIfStopped();
    // Elapsed times must remain valid when the host adjusts its wall clock.
    const aspectStart = performance.now();
    try {
      const returned = await validate();
      const validated = returned.map(issue => attachAppliedProfile(issue, profileUrl));
      const attributed = attributeIssues ? attributeIssues(validated, name) : validated;
      throwIfStopped();
      const governed = governValidationIssues(attributed, {
        advisorRules,
        aspectSeverityFor,
        bestPracticeSeverity,
        fallbackAspect: name,
        forPublication,
        strictness,
        validationPackPolicy,
      });
      throwIfStopped();
      const issues = withIssuesSchemaVersion(governed.resultIssues, fhirVersion);
      const evidenceIssues = withIssuesSchemaVersion(governed.evidenceIssues, fhirVersion);
      throwIfStopped();
      carryPatientNarrativeOrigins([returned], issues);
      collectedAspects.push({
        aspect: name,
        issues,
        evidenceIssues,
        validationTime: performance.now() - aspectStart,
        isValid: issues.every(issue => issue.severity !== 'error' && issue.severity !== 'fatal'),
      });
    } catch (error: unknown) {
      if (error instanceof BatchValidationAbortedError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      collectedAspects.push({
        aspect: name,
        issues: withIssuesSchemaVersion(
          [createValidationErrorIssue(name, 'internal-error', message)],
          fhirVersion,
        ),
        validationTime: performance.now() - aspectStart,
        isValid: false,
      });
    }
  };
}
