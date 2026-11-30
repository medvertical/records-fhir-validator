import { dedupeTerminologyBindingEvidence } from '@records-fhir/validation-types';
import { BatchValidationAbortedError } from './batch-validator.js';
import { getDeclaredProfiles } from './declared-profile-utils.js';
import { mergeDeclaredProfileIssues } from './validation-issue-dedupe.js';
import type { AspectResult, MultiAspectValidateResult, ValidateOneFn } from './multi-aspect-types.js';

/** Every declared profile constrains the same resource; descendants are counted only once. */
export async function validateDeclaredProfiles(
  validateOne: ValidateOneFn,
  shouldStop: (() => boolean) | undefined,
  ...args: Parameters<ValidateOneFn>
): Promise<MultiAspectValidateResult> {
  return validateProfileSelection(validateOne, shouldStop, getDeclaredProfiles(args[0]), ...args);
}

/** Evaluate the complete selected basis in one session without repeating embedded resources. */
export async function validateProfileSelection(
  validateOne: ValidateOneFn, shouldStop: (() => boolean) | undefined, profiles: readonly string[],
  ...args: Parameters<ValidateOneFn>
): Promise<MultiAspectValidateResult> {
  const primary = await validateOne(...args);
  // Different versions are separate claims; an unversioned URL may resolve
  // to another installed release and cannot be assumed to be an alias.
  const covered = new Set([args[1]]);
  const additional = profiles.filter(profile => {
    if (covered.has(profile)) return false;
    covered.add(profile);
    return true;
  });
  if (additional.length === 0) return primary;
  const aspects: AspectResult[] = primary.aspects.map(aspect => ({
    ...aspect, issues: [...aspect.issues], evidenceIssues: [...(aspect.evidenceIssues ?? aspect.issues)],
  }));
  let isValid = primary.isValid;
  for (const profile of additional) {
    if (shouldStop?.()) throw new BatchValidationAbortedError();
    const result = await validateOne(args[0], profile, args[2], args[3], args[4], args[5], args[6], true);
    isValid &&= result.isValid;
    for (const aspect of result.aspects) {
      const existing = aspects.find(candidate => candidate.aspect === aspect.aspect);
      if (existing) {
        mergeDeclaredProfileIssues(existing.issues, aspect.issues);
        mergeDeclaredProfileIssues(existing.evidenceIssues!, aspect.evidenceIssues ?? aspect.issues);
        if (aspect.bindingEvidence?.length) {
          existing.bindingEvidence = dedupeTerminologyBindingEvidence([
            ...(existing.bindingEvidence ?? []),
            ...aspect.bindingEvidence,
          ]);
        }
        existing.validationTime += aspect.validationTime;
        existing.isValid &&= aspect.isValid;
      } else {
        aspects.push({
          ...aspect,
          issues: [...aspect.issues],
          evidenceIssues: [...(aspect.evidenceIssues ?? aspect.issues)],
          ...(aspect.bindingEvidence?.length ? { bindingEvidence: [...aspect.bindingEvidence] } : {}),
        });
      }
    }
  }
  return { ...primary, isValid, aspects };
}
