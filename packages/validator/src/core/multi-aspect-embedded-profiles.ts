import { dedupeTerminologyBindingEvidence, type ValidationIssue } from '@records-fhir/validation-types';
import { BatchValidationAbortedError } from './batch-validator.js';
import { getDeclaredProfiles } from './declared-profile-utils.js';
import { mergeDeclaredProfileIssues } from './validation-issue-dedupe.js';
import { createProfileFallbackIssue } from './profile-loader-utils.js';
import type { StructureDefinitionLoader } from './structure-definition-loader.js';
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

/**
 * Collect `profile-not-resolved` warnings for declared `meta.profile[i]`
 * entries not already covered by `explicitProfileUrl` or the base resource SD.
 */
export async function collectUnresolvedDeclaredProfileWarnings(params: {
  resource: unknown;
  explicitProfileUrl: string;
  fhirVersion: 'R4' | 'R5' | 'R6';
  sdLoader: StructureDefinitionLoader;
}): Promise<ValidationIssue[]> {
  const { resource, explicitProfileUrl, fhirVersion, sdLoader } = params;
  if (typeof sdLoader?.loadProfile !== 'function') return [];
  if (!resource || typeof resource !== 'object' || Array.isArray(resource)) return [];
  const record = resource as Record<string, unknown>;
  const resourceType = typeof record.resourceType === 'string' && record.resourceType ? record.resourceType : null;
  if (!resourceType) return [];
  const rawProfiles = record.meta && typeof record.meta === 'object' && !Array.isArray(record.meta)
    ? (record.meta as Record<string, unknown>).profile : undefined;
  if (!Array.isArray(rawProfiles)) return [];
  const seen = new Set<string>([explicitProfileUrl, `http://hl7.org/fhir/StructureDefinition/${resourceType}`]);
  const warnings: ValidationIssue[] = [];
  for (let i = 0; i < rawProfiles.length; i++) {
    const raw = rawProfiles[i];
    if (typeof raw !== 'string') continue;
    const candidate = raw.trim();
    if (!candidate || seen.has(candidate) || !/^[a-zA-Z][a-zA-Z0-9+.-]*:\S+$/.test(candidate)) continue;
    seen.add(candidate);
    const resolved = await sdLoader.loadProfile(candidate, fhirVersion).catch(() => null);
    if (!resolved) {
      warnings.push({
        ...createProfileFallbackIssue(candidate, resourceType, sdLoader),
        path: `${resourceType}.meta.profile[${i}]`,
      });
    }
  }
  return warnings;
}

/**
 * In an explicit-profile run, secondary `meta.profile` constraints are not applied,
 * but unresolvable declared `meta.profile[i]` entries still surface a warning.
 */
export async function appendUnresolvedDeclaredProfileWarnings(params: {
  resource: unknown;
  explicitProfileUrl: string;
  fhirVersion: 'R4' | 'R5' | 'R6';
  sdLoader: StructureDefinitionLoader;
  result: MultiAspectValidateResult;
}): Promise<void> {
  const { result, ...collectParams } = params;
  const warnings = await collectUnresolvedDeclaredProfileWarnings(collectParams);
  if (warnings.length === 0) return;
  const profileAspect = result.aspects.find((aspect) => aspect.aspect === 'profile');
  if (profileAspect) {
    mergeDeclaredProfileIssues(profileAspect.issues, warnings);
    profileAspect.evidenceIssues ??= [...profileAspect.issues];
    mergeDeclaredProfileIssues(profileAspect.evidenceIssues, warnings);
    return;
  }
  result.aspects.push({
    aspect: 'profile', isValid: true, issues: warnings, evidenceIssues: [...warnings], validationTime: 0,
  });
}
