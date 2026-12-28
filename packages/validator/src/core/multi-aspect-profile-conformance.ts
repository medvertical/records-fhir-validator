import type { ValidationIssue } from '@records-fhir/validation-types';
import { AsyncLocalStorage } from 'node:async_hooks';
import { getFhirPathModel } from './fhirpath-context.js';
import { evaluateImplementationGuideConformance, findImplementationGuide, looksLikePackageId, type SupportingResourceRegistry } from './implementation-guide-conformance.js';
import type { MultiAspectDeps } from './multi-aspect-bundle-entry-validation.js';
import { isPreparedProfileDefinition, sealPreparedProfileDefinition } from './prepared-profile-definitions.js';
import { ProfileConformanceReuse, recordBundleEntryConformanceResult, type CachedConformanceOutcome } from './profile-conformance-reuse.js';
import { profileResourceTypeApplicability } from './profile-loader-utils.js';
import { profileDefinitionSourceKey, ProfileReferenceUnavailableError, withSelectedProfileDefinition } from './profile-reference-package-inventory.js';
import type { StructureDefinition } from './structure-definition-types.js';
import { createValidationErrorIssue, createValidationInfoIssue, type AspectResult, type MultiAspectValidateResult, type ValidateOneFn } from './validation-utils.js';
import { isIncompleteConformanceIssue } from '../issues/issue-factory.js';
import { logger } from '../logger.js';
import { KNOWN_FHIR_RESOURCE_TYPES } from '../reference/reference-resource-types.js';
import { createSafeValidationFailureMessage, profileCanonicalMetadata, validationFailureMetadata } from '../utils/sensitive-logging-metadata.js';
import type { ProfileConformanceCheck } from '../validators/fhirpath-as-operator-rewrite.js';
import { resolveNormalizedContainedProfile } from '../validators/structure-definition-target-profile-rules.js';
import type { ValueSetValidator } from '../validators/valueset-validator.js';

/** True when an issue was suppressed by an intentional pack-level CodeSystem/ValueSet exclusion. */
export function isExcludedByModulePolicy(issue: ValidationIssue): boolean {
  return Boolean(issue.advisoryApplications?.some(app =>
    typeof app.ruleId === 'string'
    && app.ruleId.startsWith('pack:')
    && app.action === 'suppress'
    && typeof app.reason === 'string'
    && app.reason.startsWith('excluded-by-module-policy')));
}

/**
 * True when a pack policy suppressed or non-error-downgraded an issue in
 * evidenceIssues so it remains auditable without flipping aspect projection validity.
 */
export function isPackPolicyWaivedIssue(issue: ValidationIssue): boolean {
  return isExcludedByModulePolicy(issue) || Boolean(issue.advisoryApplications?.some(app =>
    typeof app.ruleId === 'string'
    && app.ruleId.startsWith('pack:')
    && (app.action === 'suppress'
      || (app.action === 'override-severity' && app.after !== 'error' && app.after !== 'fatal'))));
}

export interface SemanticAspectPlan {
  requested: ReadonlySet<string>;
  executors: ReadonlySet<string>;
}

/** Executor names describe implementation; emitted aspect labels describe findings. */
export function resolveSemanticAspectPlan(aspects: readonly string[]): SemanticAspectPlan {
  const requested = new Set(aspects);
  const executors = new Set(aspects);
  if (['structural', 'profile', 'reference', 'terminology', 'invariant'].some(aspect => requested.has(aspect))) {
    // Profile/invariant emit base and imposed-profile constraints. Structural
    // also emits reference/terminology findings; invariant consumes profile context.
    for (const dependency of ['structural', 'profile', 'invariant']) executors.add(dependency);
  }
  return { requested, executors };
}

/** Preserve partial findings without turning an incomplete dependency into a valid result. */
export function projectSemanticAspectResult(
  result: MultiAspectValidateResult,
  plan: SemanticAspectPlan,
): MultiAspectValidateResult {
  const missingBaseTypeEvidence = !result.structureDef ? result.aspects.flatMap(aspect =>
    (aspect.evidenceIssues ?? aspect.issues).filter(issue => issue.aspect === 'structural'
      && issue.code === 'structural-resource-type-mismatch' && typeof issue.details === 'object'
      && issue.details?.validatedAgainstBase === false
      && issue.details?.validationComplete === false)) : [];
  if (missingBaseTypeEvidence.length > 0) {
    // The type failure is already proved; missing base rules leave requested lanes unchecked.
    const available = new Set(result.aspects.map(aspect => aspect.aspect));
    const aspects: MultiAspectValidateResult['aspects'] = [
      ...result.aspects.filter(aspect => plan.requested.has(aspect.aspect))
        .map(aspect => ({ ...aspect, isValid: false })),
      ...[...plan.requested].filter(aspect => !available.has(aspect))
        .map(aspect => ({ aspect, issues: [], evidenceIssues: [], validationTime: 0, isValid: false })),
    ];
    if (!plan.requested.has('structural')) {
      // Dependency evidence keeps its owner without publishing an unrequested finding.
      for (const aspect of aspects) {
        aspect.evidenceIssues = [...(aspect.evidenceIssues ?? aspect.issues), ...missingBaseTypeEvidence];
      }
    }
    return { ...result, isValid: false, aspects };
  }
  const packGateEvidence = !result.structureDef ? result.aspects.flatMap(aspect =>
    (aspect.evidenceIssues ?? aspect.issues).filter(issue =>
      issue.code === 'validation-pack-unsupported-profile'
      || issue.code === 'validation-pack-profile-required'
      || issue.code === 'validation-pack-outside-validity'
      || issue.code === 'validation-pack-encoding-not-accepted')) : [];
  if (packGateEvidence.length > 0) {
    const available = new Set(result.aspects.map(aspect => aspect.aspect));
    const aspects: MultiAspectValidateResult['aspects'] = [
      ...result.aspects.filter(aspect => plan.requested.has(aspect.aspect))
        .map(aspect => ({ ...aspect, isValid: false })),
      ...[...plan.requested].filter(aspect => !available.has(aspect))
        .map(aspect => ({ aspect, issues: [], evidenceIssues: [], validationTime: 0, isValid: false })),
    ];
    return { ...result, isValid: false, aspects };
  }
  const incomplete = new Set<string>();
  const markDependentAspects = (dependency: string) => {
    for (const requested of plan.requested) {
      if (resolveSemanticAspectPlan([requested]).executors.has(dependency)) incomplete.add(requested);
    }
  };
  for (const aspect of result.aspects) {
    if (!plan.executors.has(aspect.aspect)) continue;
    if (aspect.isValid === false && !aspect.issues.some(issue => ['error', 'fatal'].includes(issue.severity))) {
      markDependentAspects(aspect.aspect);
    }
    for (const issue of aspect.evidenceIssues ?? aspect.issues) {
      if (isPackPolicyWaivedIssue(issue)) continue;
      if (['internal-error', 'validation-error', 'profile-not-found'].includes(issue.code ?? '')) {
        if (!plan.requested.has(aspect.aspect)) throw new Error('Required validation dependency could not be completed');
        markDependentAspects(aspect.aspect);
      }
      if (['profile-not-resolved', 'structural-resource-type-mismatch'].includes(issue.code ?? '')
        || (typeof issue.details === 'object' && issue.details?.validationComplete === false)) {
        if (!result.structureDef && aspect.aspect !== 'custom_rule') throw new Error('Required validation dependency could not be completed');
        markDependentAspects(aspect.aspect);
      }
    }
  }
  const aspects = result.aspects.filter(aspect => plan.requested.has(aspect.aspect))
    .map(aspect => incomplete.has(aspect.aspect) ? { ...aspect, isValid: false } : aspect);
  if ([...plan.requested].some(required => !aspects.some(aspect => aspect.aspect === required))) {
    throw new Error('Required validation aspect could not be completed');
  }
  return { ...result, aspects, isValid: aspects.every(aspect => aspect.isValid) };
}

interface ProfileConformanceCycleFrame {
  readonly active: ReadonlySet<string>;
  readonly hitBoxes: ReadonlyArray<{ hit: boolean }>;
  readonly topKey?: string;
  readonly topResource?: unknown;
  readonly fromConformanceEval?: boolean;
}

/**
 * Tracks active `(ResourceType/id, canonical)` frames on the current async
 * profile conformance call stack so circular reference chains do not blame
 * valid downstream targets for an ancestor resource's own errors — while
 * keeping concurrent sibling workers isolated from one another.
 */
const EMPTY_ACTIVE_SET: ReadonlySet<string> = new Set();

export interface ProfileConformanceCycleTracker {
  readonly storage: AsyncLocalStorage<ProfileConformanceCycleFrame>;
  readonly active: ReadonlySet<string>;
}

export function createProfileConformanceCycleTracker(): ProfileConformanceCycleTracker {
  const storage = new AsyncLocalStorage<ProfileConformanceCycleFrame>();
  return {
    storage,
    get active(): ReadonlySet<string> {
      return storage.getStore()?.active ?? EMPTY_ACTIVE_SET;
    },
  };
}

export function profileConformanceCycleKey(
  resource: unknown,
  profileUrl: string | undefined,
): string | undefined {
  if (!resource || typeof resource !== 'object' || Array.isArray(resource) || !profileUrl) return undefined;
  const record = resource as Record<string, unknown>;
  if (typeof record.resourceType !== 'string' || !record.resourceType) return undefined;
  if (typeof record.id !== 'string' || !record.id) return undefined;
  const baseCanonical = profileUrl.split('|')[0];
  return baseCanonical ? `${record.resourceType}/${record.id}|${baseCanonical}` : undefined;
}

export async function runWithProfileConformanceCycle<T>(
  tracker: ProfileConformanceCycleTracker | undefined,
  resource: unknown,
  profileUrl: string | undefined,
  run: () => Promise<T>,
  fromConformanceEval = false,
): Promise<{ shortCircuited: true } | { shortCircuited: false; result: T; cycleHitOccurred: boolean }> {
  const key = profileConformanceCycleKey(resource, profileUrl);
  if (!tracker || !key) {
    return { shortCircuited: false, result: await run(), cycleHitOccurred: false };
  }
  const current = tracker.storage.getStore();
  if (current?.active.has(key)) {
    // MultiAspectValidationSession.validateOne re-enters the exact same
    // (resource, profile) frame immediately after evaluateProfileConformance
    // pushes it; treat that handoff as frame continuation rather than a cycle.
    if (!fromConformanceEval && current.fromConformanceEval && current.topKey === key && current.topResource === resource) {
      const result = await tracker.storage.run({
        active: current.active,
        hitBoxes: current.hitBoxes,
        topKey: key,
        topResource: resource,
        fromConformanceEval: false,
      }, run);
      return { shortCircuited: false, result, cycleHitOccurred: false };
    }
    for (const box of current.hitBoxes) box.hit = true;
    return { shortCircuited: true };
  }
  const myBox = { hit: false };
  const nextActive = new Set(current?.active);
  nextActive.add(key);
  const nextFrame: ProfileConformanceCycleFrame = {
    active: nextActive,
    hitBoxes: [...(current?.hitBoxes ?? []), myBox],
    topKey: key,
    topResource: resource,
    fromConformanceEval,
  };
  const result = await tracker.storage.run(nextFrame, run);
  return { shortCircuited: false, result, cycleHitOccurred: myBox.hit };
}

export function createConformanceFailureEvidence() {
  const failures = new WeakMap<object, Map<string, Map<object | undefined, ValidationIssue[]>>>();
  return {
    read: (resource: object, profile: string, source?: object) => failures.get(resource)?.get(profile)?.get(source),
    delete: (resource: object, profile: string, source?: object) => failures.get(resource)?.get(profile)?.delete(source),
    record(resource: object, profile: string, source: object | undefined, issues: ValidationIssue[]) {
      const profiles = failures.get(resource) ?? new Map();
      const sources = profiles.get(profile) ?? new Map();
      sources.set(source, issues); profiles.set(profile, sources); failures.set(resource, profiles);
    },
  };
}

export function conformanceRootCauses(issue: ValidationIssue): string[] {
  if (!issue.details || typeof issue.details !== 'object') return issue.code ? [issue.code] : [];
  const nested = issue.details?.rootCauses ?? issue.details?.causes;
  return Array.isArray(nested) ? nested.filter((cause): cause is string => typeof cause === 'string').slice(0, 32)
    : issue.code ? [issue.code] : [];
}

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
        const refSourceKey = scope.reuse && isPreparedProfileDefinition(referencingProfile)
          ? profileDefinitionSourceKey(referencingProfile)
          : undefined;
        const loadReferenced = async () => {
          const loaded = await scope.sdLoader.loadReferencedProfile!(profileUrl, referencingProfile, scope.fhirVersion);
          return loaded && isPreparedProfileDefinition(loaded) ? sealPreparedProfileDefinition(loaded) : loaded;
        };
        profile = refSourceKey && scope.reuse
          ? await scope.reuse.resolveReferencedProfile(
              () => scope.sdLoader.getDependencyCaptureScope(),
              scope.fhirVersion,
              refSourceKey,
              profileUrl,
              loadReferenced,
              loaded => isPreparedProfileDefinition(loaded) && Boolean(profileDefinitionSourceKey(loaded)),
            )
          : await scope.sdLoader.loadReferencedProfile(profileUrl, referencingProfile, scope.fhirVersion);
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
  check.isActiveInCycle = (resource, profileUrl) => {
    const key = profileConformanceCycleKey(resource, profileUrl);
    return Boolean(key && scope.cycleTracker?.active.has(key));
  };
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
  if (question?.cachedOutcome) {
    scope.throwIfStopped?.();
    if (question.cachedOutcome.failureIssues.length) recordFailures(question.cachedOutcome.failureIssues);
    if (question.cachedOutcome.incompleteIssues?.length) {
      for (const issue of question.cachedOutcome.incompleteIssues) scope.onIncomplete?.(issue);
    }
    return question.cachedOutcome.verdict;
  }
  const localOnly = isLocalOnlyTerminologyStrategy(scope.settings);
  const evaluate = () => withSelectedProfileDefinition(profile, scope.fhirVersion, () => scope.validateOne(
    resource, profileUrl, scope.fhirVersion,
    scope.recursionDepth + 1, scope.enclosingBundle,
    false, effectiveContainingResource, true,
  ), sourceKey, allowInline ? { allowInline: true } : undefined);
  const cycleOutcome = await runWithProfileConformanceCycle(
    scope.cycleTracker,
    resource,
    profileUrl,
    async () => {
      if (question?.waitForPending) {
        const settled = await question.waitForPending();
        if (settled !== undefined) {
          scope.throwIfStopped?.();
          if (settled.failureIssues.length) recordFailures(settled.failureIssues);
          if (settled.incompleteIssues?.length) {
            for (const issue of settled.incompleteIssues) scope.onIncomplete?.(issue);
          }
          return { verdict: settled.verdict };
        }
      }
      let result: Awaited<ReturnType<ValidateOneFn>>;
      let rememberOutcome: ((outcome: CachedConformanceOutcome) => void) | undefined;
      let finish: (() => void) | undefined;
      try {
        try {
          if (question) ({ result, rememberOutcome, finish } = await question.observe(evaluate));
          else result = await evaluate();
        } catch (error: unknown) {
          return { verdict: reportProfileConformanceFailure(scope, profileUrl, error, 'profile-evaluation-error') };
        }
        const incomplete = result.aspects.length === 0 || result.aspects.some(aspect =>
          (aspect.isValid === false && !aspect.issues.some(isErrorSeverity))
          || aspect.issues.some(isIncompleteConformanceIssue)
          || conformanceEvidenceIssues(aspect).some(isIncompleteConformanceIssue));
        const provedFailures = result.aspects.flatMap(aspect => aspect.issues).filter(issue =>
          isConformanceBlockingError(issue) && !isIncompleteConformanceIssue(issue));
        if (provedFailures.length) recordFailures(provedFailures);
        if (incomplete) {
          const emittedIncompleteIssues: ValidationIssue[] = [];
          const emitIncomplete = (issue: ValidationIssue) => {
            emittedIncompleteIssues.push(issue);
            scope.onIncomplete?.(issue);
          };
          for (const aspect of result.aspects) {
            for (const issue of conformanceEvidenceIssues(aspect)) {
              if (issue.code === 'profile-reference-unavailable') emitIncomplete(issue);
            }
            if (aspect.evidenceIssues) {
              for (const issue of aspect.issues) {
                if (issue.code === 'profile-reference-unavailable' && isExcludedByModulePolicy(issue)) {
                  emitIncomplete(issue);
                }
              }
            }
          }
          const operationalFailure = result.aspects.some(aspect =>
            [...aspect.issues, ...conformanceEvidenceIssues(aspect)].some(issue =>
              ['internal-error', 'validation-error'].includes(issue.code ?? '')));
          const createIncompleteIssue = operationalFailure ? createValidationErrorIssue : createValidationInfoIssue;
          emitIncomplete(createIncompleteIssue(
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
          const verdict = provedFailures.length > 0 ? false : undefined;
          const canCacheLocalOnlyIncomplete = Boolean(
            rememberOutcome
            && localOnly
            && !operationalFailure
            && result.aspects.length > 0
            && isPureLocalOnlyTerminologyIncomplete(result.aspects),
          );
          // An unavailable dependency cannot overturn an independently proved failure.
          return {
            verdict,
            rememberOutcome: canCacheLocalOnlyIncomplete ? rememberOutcome : undefined,
            provedFailures,
            incompleteIssues: emittedIncompleteIssues,
            fullResult: canCacheLocalOnlyIncomplete ? result : undefined,
          };
        }
        const verdict = !result.aspects.some(aspect => aspect.issues.some(isConformanceBlockingError));
        const canRemember = Boolean(rememberOutcome && (localOnly || !result.aspects.some(aspect =>
          aspect.issues.some(isNonBlockingTerminology)
          || conformanceEvidenceIssues(aspect).some(isNonBlockingTerminology))));
        return {
          verdict,
          rememberOutcome: canRemember ? rememberOutcome : undefined,
          provedFailures,
          fullResult: canRemember ? result : undefined,
        };
      } finally {
        finish?.();
      }
    },
    true,
  );
  if (cycleOutcome.shortCircuited) return true;
  if (cycleOutcome.result.rememberOutcome && !cycleOutcome.cycleHitOccurred) {
    cycleOutcome.result.rememberOutcome({
      verdict: cycleOutcome.result.verdict,
      failureIssues: cycleOutcome.result.provedFailures ?? [],
      incompleteIssues: cycleOutcome.result.incompleteIssues,
    });
    if (
      cycleOutcome.result.fullResult
      && scope.enclosingBundle
      && isBundleEntryResource(scope.enclosingBundle, resource)
    ) {
      recordBundleEntryConformanceResult({
        owner: scope.sdLoader.getDependencyCaptureScope(),
        bundle: scope.enclosingBundle,
        resource,
        fhirVersion: scope.fhirVersion,
        profileUrl,
        settings: scope.settings,
        result: cycleOutcome.result.fullResult,
      });
    }
  }
  return cycleOutcome.result.verdict;
}

function isLocalOnlyTerminologyStrategy(settings: unknown): boolean {
  if (!settings || typeof settings !== 'object') return false;
  const resolution = (settings as { terminologyResolution?: unknown }).terminologyResolution;
  return Boolean(
    resolution && typeof resolution === 'object'
    && (resolution as { strategy?: unknown }).strategy === 'local-only',
  );
}

function isLocalOnlyTerminologyIncompleteIssue(issue: ValidationIssue): boolean {
  return issue.code === 'terminology-codesystem-unverified'
    || issue.code === 'terminology-binding-unverified'
    || issue.code === 'terminology-display-unverified';
}

function isPureLocalOnlyTerminologyIncomplete(aspects: readonly AspectResult[]): boolean {
  for (const aspect of aspects) {
    if (aspect.isValid === false && !aspect.issues.some(isErrorSeverity)) return false;
    for (const issue of aspect.issues) {
      if (isIncompleteConformanceIssue(issue) && !isLocalOnlyTerminologyIncompleteIssue(issue)) return false;
    }
    for (const issue of conformanceEvidenceIssues(aspect)) {
      if (isIncompleteConformanceIssue(issue) && !isLocalOnlyTerminologyIncompleteIssue(issue)) return false;
    }
  }
  return true;
}

function isErrorSeverity(issue: ValidationIssue): boolean {
  return issue.severity === 'error' || issue.severity === 'fatal';
}

function isConformanceBlockingError(issue: ValidationIssue): boolean {
  return isErrorSeverity(issue) && issue.code !== 'structural-example-url';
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
