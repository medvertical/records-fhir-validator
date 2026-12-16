import { ProfileReferenceUnavailableError, profileDefinitionSourceKey, withSelectedProfileDefinition } from './profile-reference-authority.js';
import type { ValidationIssue } from '@records-fhir/validation-types';
import { isIncompleteConformanceIssue } from '../issues/profile-completeness-issues.js';
import { profileCanonicalMetadata } from '../utils/sensitive-logging-metadata.js';
import { createSafeValidationFailureMessage, validationFailureMetadata } from '../utils/validation-execution-failure.js';
import { createValidationErrorIssue, createValidationInfoIssue } from './core-validation-issue.js';
import type { StructureDefinition } from './structure-definition-types.js';
import type { ProfileConformanceCheck } from '../validators/sd-fhirpath-profile-conformance.js';
import type { MultiAspectDeps } from './multi-aspect-dependencies.js';
import type { AspectResult, ValidateOneFn } from './multi-aspect-types.js';
import { isExcludedByModulePolicy } from './semantic-aspect-plan.js';
import { profileResourceTypeApplicability } from './profile-resource-type.js';
import { resolveNormalizedContainedProfile } from '../validators/structure-definition-target-profile-rules.js';
import { logger } from '../logger.js';
import { getFhirPathModel } from './fhirpath-context.js';
import { KNOWN_FHIR_RESOURCE_TYPES } from '../reference/reference-resource-types.js';
import { ProfileConformanceReuse } from './profile-conformance-reuse.js';
import {
  conformanceRootCauses,
  createConformanceFailureEvidence,
  profileConformanceCycleKey,
  type ProfileConformanceCycleTracker,
} from './profile-conformance-cycle.js';
import type { SupportingResourceRegistry } from './supporting-resource-registry.js';
import type { ValueSetValidator } from '../validators/valueset-validator.js';
import {
  evaluateImplementationGuideConformance,
  findImplementationGuide,
  looksLikePackageId,
} from './implementation-guide-conformance.js';

// Bundle entries are validated one level down already, and document chains
// run deep (eCR: Composition → Encounter → PractitionerRole → Practitioner).
const CONFORMANCE_MAX_DEPTH = 5;

const bundleEntryResourceCache = new WeakMap<object, WeakSet<object>>();

function isBundleEntryResource(bundle: Record<string, unknown> | undefined, resource: Record<string, unknown>): boolean {
  if (!bundle || bundle.resourceType !== 'Bundle') return false;
  let cached = bundleEntryResourceCache.get(bundle);
  if (!cached) {
    cached = new WeakSet<object>();
    if (Array.isArray(bundle.entry)) {
      for (const entry of bundle.entry) {
        const res = entry && typeof entry === 'object' ? (entry as { resource?: unknown }).resource : undefined;
        if (res && typeof res === 'object') cached.add(res);
      }
    }
    bundleEntryResourceCache.set(bundle, cached);
  }
  return cached.has(resource);
}

const REUSABLE_CONFORMANCE_ASPECTS = new Set(['structural', 'profile', 'reference', 'invariant', 'terminology', 'metadata', 'custom_rule']);

export function createOfflineProfileConformanceReuse(inputs: {
  hasLiveInputs: boolean;
  executors: ReadonlySet<string>;
}): ProfileConformanceReuse | undefined {
  return !inputs.hasLiveInputs
    && [...inputs.executors].every(aspect => REUSABLE_CONFORMANCE_ASPECTS.has(aspect))
    ? new ProfileConformanceReuse() : undefined;
}

interface ProfileConformanceScope {
  sdLoader: MultiAspectDeps['sdLoader'];
  referencingProfile?: StructureDefinition;
  onIncomplete?: (issue: ValidationIssue) => void;
  validateOne: ValidateOneFn;
  fhirVersion: 'R4' | 'R5' | 'R6';
  recursionDepth: number;
  enclosingBundle?: Record<string, unknown>;
  containingResource?: Record<string, unknown>;
  reuse?: ProfileConformanceReuse;
  cycleTracker?: ProfileConformanceCycleTracker;
  settings?: unknown;
  throwIfStopped?: () => void;
  supportingResources?: SupportingResourceRegistry;
  valuesetValidator?: ValueSetValidator;
}

/**
 * conformsTo() and a Reference's targetProfiles ask whether a resource is
 * valid against a profile, which the reference validator answers by
 * validating it, its own targets included: CH EPR requires its
 * DocumentReferences to conform to IHE MHD's profile without declaring it,
 * and a KBV Provenance fails its profile when the Condition it points at
 * fails its own. Only errors count against conformance. The depth bound
 * stops profiles and references that require each other.
 */
export function createProfileConformanceCheck(scope: ProfileConformanceScope): ProfileConformanceCheck | undefined {
  if (scope.recursionDepth >= CONFORMANCE_MAX_DEPTH) {
    return async (_resource, profileUrl) => {
      scope.onIncomplete?.(createValidationInfoIssue(
        'profile', 'profile-conformance-incomplete',
        'Profile conformance validation stopped at the recursion limit.',
        { validationComplete: false, profile: profileUrl, causes: ['profile-conformance-depth-limit'] },
      ));
      return undefined;
    };
  }
  const failures = createConformanceFailureEvidence();
  const check: ProfileConformanceCheck = async (resource, profileUrl, referencingProfile = scope.referencingProfile) => {
    const requestedProfile = profileUrl;
    failures.delete(resource, requestedProfile, referencingProfile);
    let profile: StructureDefinition | null = resolveNormalizedContainedProfile(
      profileUrl, referencingProfile, scope.referencingProfile,
    );
    const isContainedProfile = profile !== null;
    if (profile?.url) profileUrl = profile.url;
    const loadStartedAt = performance.now();
    if (!isContainedProfile) try {
      if (referencingProfile && scope.sdLoader.loadReferencedProfile) {
        profile = await scope.sdLoader.loadReferencedProfile(profileUrl, referencingProfile, scope.fhirVersion);
      } else {
        profileUrl = referencingProfile
          ? await scope.sdLoader.referencedProfileUrl?.(profileUrl, referencingProfile, scope.fhirVersion) ?? profileUrl
          : profileUrl;
        profile = await scope.sdLoader.loadProfile(profileUrl, scope.fhirVersion);
      }
    } catch (error: unknown) {
      return reportProfileConformanceFailure(scope, profileUrl, error, 'profile-load-error');
    } finally {
      const durationMs = performance.now() - loadStartedAt;
      if (durationMs >= 500) logger.warn('[ProfileConformance] Slow dependency resolution', {
        ...profileCanonicalMetadata(profileUrl), durationMs, recursionDepth: scope.recursionDepth, fhirVersion: scope.fhirVersion,
      });
    }
    const sourceKey = profile ? profileDefinitionSourceKey(profile) : undefined;
    if (profile?.version && sourceKey) profileUrl = `${profile.url}|${profile.version}`;
    if (!profile) {
      const ig = findImplementationGuide(profileUrl, scope.supportingResources);
      if (ig) {
        return evaluateImplementationGuideConformance(resource, ig, {
          supportingResources: scope.supportingResources,
          loadProfile: url => scope.sdLoader.loadProfile(url, scope.fhirVersion).catch(() => null),
          evaluateProfile: (url, sd) => evaluateProfileConformance(
            scope, resource, url, sd, profileDefinitionSourceKey(sd),
            issues => failures.record(resource, requestedProfile, referencingProfile, issues),
          ),
          valueSetCache: scope.valuesetValidator?.getDefinitionLookup?.().cache,
          prewarmValueSet: url => scope.valuesetValidator?.prewarmValueSet(url, scope.fhirVersion) ?? Promise.resolve(),
        });
      }
      if (looksLikePackageId(profileUrl)) return false;
      scope.onIncomplete?.(createValidationInfoIssue(
        'profile', 'profile-conformance-incomplete',
        'The requested profile definition could not be loaded.',
        { validationComplete: false, profile: profileUrl, causes: ['profile-not-found'] },
      ));
      return undefined;
    }
    const datatype = profile.kind === 'complex-type' && profile.type === resource.resourceType
      && !KNOWN_FHIR_RESOURCE_TYPES.has(profile.type)
      && Object.hasOwn(getFhirPathModel(scope.fhirVersion).type2Parent, profile.type);
    if (datatype && (profile.snapshot?.element ?? []).some(element => element.constraint?.some(rule =>
      /%(?:rootResource|resource)\b/.test(rule.expression ?? '')))) {
      scope.onIncomplete?.(createValidationInfoIssue('profile', 'profile-conformance-incomplete',
        'Datatype conformance requires its original owning resource context.',
        { validationComplete: false, profile: profileUrl, causes: ['datatype-owner-context-unavailable'] }));
      return undefined;
    }
    const applicable = datatype ? true : profileResourceTypeApplicability(profile, resource.resourceType, scope.fhirVersion);
    if (applicable === false) return 'not-applicable';
    if (applicable === undefined) {
      scope.onIncomplete?.(createValidationInfoIssue(
        'profile', 'profile-conformance-incomplete',
        'The requested profile type applicability could not be established.',
        { validationComplete: false, profile: profileUrl, causes: ['profile-type-applicability-unverified'] },
      ));
      return undefined;
    }

    return evaluateProfileConformance(scope, resource, profileUrl, profile, sourceKey,
      issues => failures.record(resource, requestedProfile, referencingProfile, issues), isContainedProfile);
  };
  if (scope.sdLoader.getProfileResolutionContext?.()?.terminologySnapshotSha256) check.isApplicableTo = async (resourceType, profileUrl) => {
    try {
      const parent = scope.referencingProfile;
      const profile = resolveNormalizedContainedProfile(profileUrl, parent) ?? (parent && scope.sdLoader.loadReferencedProfile
        ? await scope.sdLoader.loadReferencedProfile(profileUrl, parent, scope.fhirVersion)
        : await scope.sdLoader.loadProfile(parent
          ? await scope.sdLoader.referencedProfileUrl?.(profileUrl, parent, scope.fhirVersion) ?? profileUrl
          : profileUrl, scope.fhirVersion));
      return profile ? profileResourceTypeApplicability(profile, resourceType, scope.fhirVersion) : undefined;
    } catch {
      // The actual conformance check owns incomplete/error receipts and snapshot failures.
      return undefined;
    }
  };
  check.failureIssues = (resource, profileUrl, source = scope.referencingProfile) => failures.read(resource, profileUrl, source);
  return check;
}

async function evaluateProfileConformance(
  scope: ProfileConformanceScope,
  resource: Record<string, unknown>,
  profileUrl: string,
  profile: StructureDefinition,
  sourceKey: string | undefined,
  recordFailures: (issues: ValidationIssue[]) => void,
  allowInline?: boolean,
): Promise<boolean | undefined> {
  const terminologySnapshotSha256 = scope.sdLoader.getProfileResolutionContext?.()?.terminologySnapshotSha256;
  const effectiveContainingResource = isBundleEntryResource(scope.enclosingBundle, resource)
    ? undefined
    : scope.containingResource;
  const question = scope.reuse && sourceKey
    ? scope.reuse.question({
      profileKey: terminologySnapshotSha256
        ? JSON.stringify([profileUrl, sourceKey, terminologySnapshotSha256])
        : JSON.stringify([profileUrl, sourceKey]),
      fhirVersion: scope.fhirVersion,
      recursionDepth: scope.recursionDepth, resource, enclosingBundle: scope.enclosingBundle,
      containingResource: effectiveContainingResource, settings: scope.settings,
      currentOwner: () => scope.sdLoader.getDependencyCaptureScope(),
    })
    : undefined;
  if (question?.completed !== undefined) {
    scope.throwIfStopped?.();
    if (question.failureIssues?.length) recordFailures(question.failureIssues);
    return question.completed;
  }
  if (question?.waitForPending) {
    const settled = await question.waitForPending();
    if (settled !== undefined) {
      scope.throwIfStopped?.();
      if (settled.failureIssues?.length) recordFailures(settled.failureIssues);
      return settled.completed;
    }
  }
  const cycleKey = scope.cycleTracker ? profileConformanceCycleKey(resource, profileUrl) : undefined;
  if (cycleKey && scope.cycleTracker?.active.has(cycleKey)) {
    scope.cycleTracker.hits++;
    return true;
  }
  const cycleHitsBefore = scope.cycleTracker?.hits ?? 0;
  const addedCycleKey = Boolean(cycleKey && scope.cycleTracker && !scope.cycleTracker.active.has(cycleKey));
  if (addedCycleKey && cycleKey) scope.cycleTracker!.active.add(cycleKey);
  const evaluate = () => withSelectedProfileDefinition(profile, scope.fhirVersion, () => scope.validateOne(
    resource, profileUrl, scope.fhirVersion,
    scope.recursionDepth + 1, scope.enclosingBundle,
    false, effectiveContainingResource, true,
  ), sourceKey, allowInline ? { allowInline: true } : undefined);
  let result: Awaited<ReturnType<ValidateOneFn>>;
  let remember: ((verdict: boolean, failureIssues: ValidationIssue[]) => void) | undefined;
  let finish: (() => void) | undefined;
  try {
    try {
      if (question) ({ result, remember, finish } = await question.observe(evaluate));
      else result = await evaluate();
    } catch (error: unknown) {
      return reportProfileConformanceFailure(scope, profileUrl, error, 'profile-evaluation-error');
    }
    const incomplete = result.aspects.length === 0 || result.aspects.some(aspect =>
      (aspect.isValid === false && !aspect.issues.some(isBlockingError))
      || aspect.issues.some(isIncompleteConformanceIssue)
      || conformanceEvidenceIssues(aspect).some(isIncompleteConformanceIssue));
    const provedFailures = result.aspects.flatMap(aspect => aspect.issues).filter(issue =>
      isBlockingError(issue) && !isIncompleteConformanceIssue(issue));
    if (provedFailures.length) recordFailures(provedFailures);
    if (incomplete) {
      for (const aspect of result.aspects) {
        for (const issue of conformanceEvidenceIssues(aspect)) {
          if (issue.code === 'profile-reference-unavailable') scope.onIncomplete?.(issue);
        }
        if (aspect.evidenceIssues) {
          for (const issue of aspect.issues) {
            if (issue.code === 'profile-reference-unavailable' && isExcludedByModulePolicy(issue)) {
              scope.onIncomplete?.(issue);
            }
          }
        }
      }
      const operationalFailure = result.aspects.some(aspect =>
        [...aspect.issues, ...conformanceEvidenceIssues(aspect)].some(issue =>
          ['internal-error', 'validation-error'].includes(issue.code ?? '')));
      const createIncompleteIssue = operationalFailure ? createValidationErrorIssue : createValidationInfoIssue;
      scope.onIncomplete?.(createIncompleteIssue(
        'profile', operationalFailure ? 'validation-error' : 'profile-conformance-incomplete',
        'Profile conformance validation could not be completed.',
        { validationComplete: false, profile: profileUrl,
          rootCauses: [...new Set(result.aspects.flatMap(aspect =>
            [...conformanceEvidenceIssues(aspect), ...aspect.issues]
              .filter(isIncompleteConformanceIssue)
              .flatMap(conformanceRootCauses)))].slice(0, 32),
          causes: [...new Set(result.aspects.flatMap(aspect =>
            [...conformanceEvidenceIssues(aspect), ...aspect.issues.filter(isIncompleteConformanceIssue)]
              .map(issue => issue.code)
              .filter(Boolean)))],
        },
      ));
      // An unavailable dependency cannot overturn an independently proved failure.
      return provedFailures.length > 0 ? false : undefined;
    }
    const verdict = !result.aspects.some(aspect => aspect.issues.some(isBlockingError));
    const cycleHitInside = (scope.cycleTracker?.hits ?? 0) > cycleHitsBefore;
    if (remember && !cycleHitInside && !result.aspects.some(aspect =>
      aspect.issues.some(isNonBlockingTerminology)
      || conformanceEvidenceIssues(aspect).some(isNonBlockingTerminology))) {
      remember(verdict, provedFailures);
    }
    return verdict;
  } finally {
    if (addedCycleKey && cycleKey) scope.cycleTracker?.active.delete(cycleKey);
    finish?.();
  }
}

function isBlockingError(issue: ValidationIssue): boolean {
  return issue.severity === 'error' || issue.severity === 'fatal';
}

function conformanceEvidenceIssues(aspect: AspectResult): ValidationIssue[] {
  return aspect.evidenceIssues
    ? aspect.evidenceIssues.filter(issue => !isExcludedByModulePolicy(issue))
    : aspect.issues;
}

/** Preferred/example bindings cannot disprove conformance, even when their terminology is offline. */
function isNonBlockingTerminology(issue: ValidationIssue): boolean {
  return issue.code === 'terminology-binding-unverified'
    && !['error', 'fatal'].includes(issue.severity)
    && typeof issue.details === 'object'
    && ['preferred', 'example'].includes(String(issue.details?.strength));
}

function reportProfileConformanceFailure(
  scope: ProfileConformanceScope,
  profileUrl: string,
  error: unknown,
  cause: 'profile-pin-error' | 'profile-load-error' | 'profile-evaluation-error',
): undefined {
  if (error instanceof ProfileReferenceUnavailableError) {
    scope.onIncomplete?.(createValidationInfoIssue('profile', 'profile-reference-unavailable',
      error.message, { validationComplete: false, validationStatus: 'incomplete', ...error.receipt }));
    return undefined;
  }
  scope.onIncomplete?.(createValidationErrorIssue(
    'profile', 'validation-error', createSafeValidationFailureMessage('Profile conformance validation'),
    { validationComplete: false, causes: [cause],
      ...profileCanonicalMetadata(profileUrl), ...validationFailureMetadata(error) },
  ));
  return undefined;
}
