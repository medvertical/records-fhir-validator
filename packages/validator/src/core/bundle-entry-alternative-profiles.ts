/**
 * Alternative-profile validation for `Bundle.entry.resource` when a Bundle
 * profile lists multiple allowed profiles (`type.profile: [p1, p2, ...]`).
 *
 * The entry conforms if ANY choice validates without errors. If none match,
 * Records emits the two choice-failure summary errors plus the failing
 * diagnostics from each attempted alternative profile.
 */

import type { ValidationIssue } from '@records-fhir/validation-types';
import { createValidationIssue } from '../issues/index.js';
import type { AspectResult, MultiAspectValidateResult, ValidateOneFn } from './multi-aspect-types.js';

export async function validateBundleEntryAlternativeProfiles(params: {
  entryResource: Record<string, unknown>;
  resourceType: string;
  alternativeProfiles: readonly string[];
  fhirVersion: 'R4' | 'R5' | 'R6';
  recursionDepth: number;
  bundle: Record<string, unknown>;
  validateOne: ValidateOneFn;
  shouldStop?: () => boolean;
}): Promise<{ profileUrl: string; result: MultiAspectValidateResult }> {
  const {
    entryResource, resourceType, alternativeProfiles, fhirVersion, recursionDepth, bundle, validateOne,
  } = params;
  const attempts: Array<{ profileUrl: string; result: MultiAspectValidateResult }> = [];

  for (const profileUrl of alternativeProfiles) {
    const result = await validateOne(entryResource, profileUrl, fhirVersion, recursionDepth + 1, bundle);
    if (result.isValid) {
      return { profileUrl, result };
    }
    attempts.push({ profileUrl, result });
  }

  const first = attempts[0];
  const combinedErrors: ValidationIssue[] = [];
  for (const attempt of attempts) {
    const label = formatAttemptLabel(attempt.profileUrl, attempt.result);
    for (const aspect of attempt.result.aspects) {
      for (const issue of aspect.issues) {
        if (issue.severity !== 'error' && issue.severity !== 'fatal') continue;
        combinedErrors.push({
          ...issue,
          message: `${issue.message} (validating against ${label})`,
          details: {
            ...(typeof issue.details === 'object' && issue.details !== null ? issue.details : {}),
            alternativeProfile: attempt.profileUrl,
          },
        });
      }
    }
  }

  const choiceList = alternativeProfiles.join(', ');
  const summaryIssues: ValidationIssue[] = [
    createValidationIssue({
      code: 'bundle-entry-no-profile-match',
      path: resourceType,
      resourceType,
      customMessage: `The entry resource did not match any of the allowed profiles (Type ${resourceType}: ${choiceList})`,
      severityOverride: 'error',
    }),
    createValidationIssue({
      code: 'bundle-entry-profile-choice-unmatched',
      path: resourceType,
      resourceType,
      customMessage: `Unable to find a match for the specified profile among choices: ${choiceList}`,
      severityOverride: 'error',
    }),
  ];

  const mergedAspect: AspectResult = {
    aspect: 'structural',
    issues: [...summaryIssues, ...combinedErrors],
    evidenceIssues: [...summaryIssues, ...combinedErrors],
    validationTime: attempts.reduce((sum, a) => sum + a.result.aspects.reduce((s, x) => s + x.validationTime, 0), 0),
    isValid: false,
  };

  return {
    profileUrl: first.profileUrl,
    result: {
      ...first.result,
      isValid: false,
      aspects: [mergedAspect],
    },
  };
}

export async function validateSingleEntryAlternativeProfiles(params: {
  resourceType: string;
  alternativeProfiles: readonly string[];
  validateProfile: (profileUrl: string) => Promise<ValidationIssue[]>;
}): Promise<{ profileUrl: string; issues: ValidationIssue[] }> {
  const { resourceType, alternativeProfiles, validateProfile } = params;
  const attempts: Array<{ profileUrl: string; issues: ValidationIssue[] }> = [];

  for (const profileUrl of alternativeProfiles) {
    const issues = await validateProfile(profileUrl);
    if (issues.every(i => i.severity !== 'error' && i.severity !== 'fatal')) {
      return { profileUrl, issues };
    }
    attempts.push({ profileUrl, issues });
  }

  const choiceList = alternativeProfiles.join(', ');
  const combined: ValidationIssue[] = [
    createValidationIssue({
      code: 'bundle-entry-no-profile-match',
      path: resourceType,
      resourceType,
      customMessage: `The entry resource did not match any of the allowed profiles (Type ${resourceType}: ${choiceList})`,
      severityOverride: 'error',
    }),
    createValidationIssue({
      code: 'bundle-entry-profile-choice-unmatched',
      path: resourceType,
      resourceType,
      customMessage: `Unable to find a match for the specified profile among choices: ${choiceList}`,
      severityOverride: 'error',
    }),
  ];
  for (const attempt of attempts) {
    for (const issue of attempt.issues) {
      if (issue.severity !== 'error' && issue.severity !== 'fatal') continue;
      combined.push({
        ...issue,
        message: `${issue.message} (validating against ${attempt.profileUrl})`,
        details: {
          ...(typeof issue.details === 'object' && issue.details !== null ? issue.details : {}),
          alternativeProfile: attempt.profileUrl,
        },
      });
    }
  }
  return { profileUrl: alternativeProfiles[0], issues: combined };
}

function formatAttemptLabel(profileUrl: string, result: MultiAspectValidateResult): string {
  const sd = result.structureDef;
  const ver = sd?.version ? `${profileUrl}|${sd.version}` : profileUrl;
  return sd?.name ? `${ver} [${sd.name}]` : ver;
}
