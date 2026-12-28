import { computeValidationIssueId, dedupeTerminologyBindingEvidence, type TerminologyBindingEvidence, type ValidationIssue, type EngineValidationSettings as ValidationSettings } from '@records-fhir/validation-types';
import type { AdvisorRule } from '../advisor/index.js';
import { BatchValidationAbortedError } from './batch-validator.js';
import { withIssuesSchemaVersion } from './context-questionnaire-resolution.js';
import type { MultiAspectResourceContext } from './multi-aspect-resource-preparation.js';
import type { TerminologyDisplayReconciler } from './executors/terminology-translation-rules.js';
import { validateDeclaredProfiles, type MultiAspectDeps } from './multi-aspect-bundle-entry-validation.js';
import { createProfileConformanceCheck, type ProfileConformanceCycleTracker } from './multi-aspect-profile-conformance.js';
import { loadExtensionTargetDefinition, targetProfileResolver, validateReferenceTargetProfileConformance } from './multi-aspect-target-profile-conformance.js';
import { observeLiveConformanceInput, type ProfileConformanceReuse } from './profile-conformance-reuse.js';
import { carryPatientNarrativeOrigins, recordPatientNarrativeOrigins } from './validation-issue-dedupe-rule-predicates.js';
import { createValidationErrorIssue, getDeclaredProfiles, getPrimaryDeclaredProfile, getValueAtPath, withProfileProvenanceDetails, type AspectResult, type ValidateOneFn } from './validation-utils.js';
import type { CustomRuleSelectedRelease } from '../custom-rules/applicability.js';
import type { ProfileSourceContext } from '../persistence/index.js';
import type { FhirResourceRecord } from '../reference/bundle-reference-finder.js';
import type { ReferenceResourceFetcher } from '../reference/reference-resource-fetcher.js';
import { applyStrictnessByIssueAspect, governValidationIssues } from '../strictness/index.js';
import { awaitAllDrained } from '../utils/sensitive-logging-metadata.js';
import type { ValidationPackPolicyConfig } from '../validation-pack/validation-pack-routing.js';
import { validateBestPractices } from '../validators/best-practice-validator.js';
import { loadConceptMapCodeSystems } from '../validators/conceptmap-resource-validator.js';
import { validateValueSetIncludeSystemOids } from '../validators/hl7-registrar-packages.js';
import { isLogicalModelStructureDefinition, validateLogicalModel } from '../validators/logical-model-validator.js';
import type { ReferenceTargetValidator } from '../validators/reference-target-validator.js';
import type { SDFHIRPathExecutor } from '../validators/sd-fhirpath-executor.js';
import { loadValueSetFilterCodeSystems } from '../validators/valueset-compose-filter-validator.js';

export function rebaseContainedIssue(
  issue: ValidationIssue,
  parentResourceType: string,
  containedResource: FhirResourceRecord,
  containedIndex: number,
): ValidationIssue {
  const containedResourceType = containedResource.resourceType as string;
  const originalPath = issue.path || '';
  const containedPrefix = `${parentResourceType}.contained[${containedIndex}]`;
  const rebasedPath = originalPath === containedResourceType
    ? containedPrefix
    : originalPath.startsWith(`${containedResourceType}.`)
      ? `${containedPrefix}.${originalPath.slice(containedResourceType.length + 1)}`
      : originalPath ? `${containedPrefix}.${originalPath}` : containedPrefix;
  const existingDetails = issue.details && typeof issue.details === 'object' ? issue.details : {};

  return {
    ...issue,
    path: rebasedPath,
    resourceType: parentResourceType,
    details: {
      ...existingDetails,
      containedResourceType,
      ...(containedResource.id ? { containedResourceId: containedResource.id } : {}),
      originalPath,
    },
  };
}

/**
 * dom-6 asks the resource validated for narrative; the reference validator
 * exempts a contained one (`(%rootResource != $this) or text.div.exists()`).
 */
export function isContainedNarrativeAdvice(issue: ValidationIssue): boolean {
  return issue.code === 'dom-6';
}

export function isResolvedContainedReferenceIssue(
  issue: ValidationIssue,
  containingResource: unknown,
): boolean {
  const details = issue.details && typeof issue.details === 'object' ? issue.details : undefined;
  // A contained resource names its siblings with #id; only the container
  // lists them.
  const containedId = issue.code === 'contained-unresolved-canonical'
    ? String(details?.reference ?? '').replace(/^#/, '')
    : issue.code === 'reference-contained-unresolved' || issue.code === 'reference-ref1-invariant'
      ? details?.containedId
      : undefined;
  if (typeof containedId !== 'string' || !containedId || !isRecord(containingResource)) return false;
  return Array.isArray(containingResource.contained) &&
    containingResource.contained.some(candidate =>
      isRecord(candidate) && candidate.id === containedId
    );
}

interface ContainedValidationOptions {
  recursionDepth: number;
  maxDepth: number;
  validate(
    resource: FhirResourceRecord,
    profileUrl: string,
    recursionDepth: number,
    skipEmbeddedValidation?: boolean,
  ): Promise<ValidationIssue[]>;
}

export async function validateContainedResourceTree(
  resource: unknown,
  options: ContainedValidationOptions,
): Promise<ValidationIssue[]> {
  if (
    !isRecord(resource) ||
    !Array.isArray(resource.contained) ||
    options.recursionDepth >= options.maxDepth
  ) {
    return [];
  }

  const parentResourceType = typeof resource.resourceType === 'string'
    ? resource.resourceType
    : 'Resource';
  const nested = await awaitAllDrained(resource.contained.map(async (candidate, index) => {
    if (!isRecord(candidate) || typeof candidate.resourceType !== 'string') return [];

    const declared = getDeclaredProfiles(candidate);
    const profiles = declared.length ? declared : [`http://hl7.org/fhir/StructureDefinition/${candidate.resourceType}`];
    const issues: ValidationIssue[] = [];
    for (const [index, profile] of profiles.entries()) {
      issues.push(...await options.validate(candidate, profile, options.recursionDepth + 1, index > 0));
    }
    return issues
      .filter(issue =>
        issue.aspect !== 'metadata' &&
        !isContainedNarrativeAdvice(issue) &&
        !isResolvedContainedReferenceIssue(issue, resource)
      )
      .map(issue => rebaseContainedIssue(issue, parentResourceType, candidate, index));
  }));

  return nested.flat();
}

function isRecord(value: unknown): value is FhirResourceRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function attachAppliedProfile(issue: ValidationIssue, appliedProfile: string): ValidationIssue {
  if (issue.profile || !appliedProfile) return issue;
  return {
    ...issue,
    profile: appliedProfile,
    details: withProfileProvenanceDetails(issue.details, { profileAttribution: 'validation-context' }),
    id: computeValidationIssueId({
      aspect: issue.aspect,
      severity: issue.severity,
      code: issue.code,
      path: issue.path,
      resourceType: issue.resourceType,
      message: issue.message,
      profile: appliedProfile,
      ruleId: issue.ruleId,
      details: issue.details,
    }),
  };
}

export async function appendContainedResourceValidationResults(
  parentResource: Record<string, unknown>,
  fhirVersion: 'R4' | 'R5' | 'R6',
  recursionDepth: number,
  validateOne: ValidateOneFn,
  parentAspects: AspectResult[],
  enclosingBundle: Record<string, unknown> | undefined,
  shouldStop: (() => boolean) | undefined,
): Promise<void> {
  const containedResources = Array.isArray(parentResource.contained) ? parentResource.contained : [];
  const targets = containedResources
    .map((candidate, index) => {
      if (!candidate || typeof candidate !== 'object') return null;
      const resource = candidate as Record<string, unknown>;
      if (typeof resource.resourceType !== 'string') return null;
      return {
        index,
        resource,
        resourceType: resource.resourceType,
        profileUrl: getPrimaryDeclaredProfile(resource)
          ?? `http://hl7.org/fhir/StructureDefinition/${resource.resourceType}`,
      };
    })
    .filter((target): target is {
      index: number;
      resource: Record<string, unknown>;
      resourceType: string;
      profileUrl: string;
    } => target !== null);

  const results = await awaitAllDrained(targets.map(async target => {
    if (shouldStop?.()) throw new BatchValidationAbortedError();
    const result = await validateDeclaredProfiles(
      validateOne,
      shouldStop,
      target.resource,
      target.profileUrl,
      fhirVersion,
      recursionDepth + 1,
      enclosingBundle,
      false,
      parentResource,
    );
    if (shouldStop?.()) throw new BatchValidationAbortedError();
    return { ...target, result };
  }));

  const parentResourceType = typeof parentResource.resourceType === 'string'
    ? parentResource.resourceType
    : 'Resource';
  for (const target of results) {
    const prefix = `${parentResourceType}.contained[${target.index}]`;
    for (const childAspect of target.result.aspects) {
      mergeContainedAspect(parentAspects, childAspect, parentResource, {
        prefix, parentResourceType, resourceType: target.resourceType, resource: target.resource,
      });
    }
  }
}

function mergeContainedAspect(
  parentAspects: AspectResult[],
  childAspect: AspectResult,
  parentResource: Record<string, unknown>,
  target: { prefix: string; parentResourceType: string; resourceType: string; resource: Record<string, unknown> },
): void {
  if (childAspect.aspect === 'metadata') return;
  const rewrite = (issues: ValidationIssue[]) => issues
    .filter(issue => !isContainedNarrativeAdvice(issue) && !isResolvedContainedReferenceIssue(issue, parentResource))
    .map(issue => rewriteContainedIssue(
      issue, target.prefix, target.parentResourceType, target.resourceType, target.resource,
    ));
  const rewrittenIssues = rewrite(childAspect.issues);
  const rewrittenEvidence = rewrite(childAspect.evidenceIssues ?? childAspect.issues);
  const rewrittenBindings = (childAspect.bindingEvidence ?? []).map(entry => ({
    ...entry,
    path: entry.path.startsWith(`${target.resourceType}.`)
      ? `${target.prefix}.${entry.path.slice(target.resourceType.length + 1)}`
      : `${target.prefix}.${entry.path}`,
  }));
  if (rewrittenIssues.length === 0 && rewrittenEvidence.length === 0 && rewrittenBindings.length === 0) return;

  let parentAspect = parentAspects.find(aspect => aspect.aspect === childAspect.aspect);
  if (!parentAspect) {
    parentAspect = { aspect: childAspect.aspect, issues: [], evidenceIssues: [], validationTime: 0, isValid: true };
    parentAspects.push(parentAspect);
  }
  parentAspect.evidenceIssues ??= [...parentAspect.issues];
  parentAspect.issues.push(...rewrittenIssues);
  parentAspect.evidenceIssues.push(...rewrittenEvidence);
  if (rewrittenBindings.length > 0) {
    parentAspect.bindingEvidence = [...(parentAspect.bindingEvidence ?? []), ...rewrittenBindings];
  }
  parentAspect.validationTime += childAspect.validationTime;
  parentAspect.isValid = parentAspect.issues.every(issue =>
    issue.severity !== 'error' && issue.severity !== 'fatal'
  );
}

function rewriteContainedIssue(
  issue: ValidationIssue,
  prefix: string,
  parentResourceType: string,
  containedResourceType: string,
  containedResource: Record<string, unknown>,
): ValidationIssue {
  const originalPath = issue.path || '';
  const path = originalPath === containedResourceType
    ? prefix
    : originalPath.startsWith(`${containedResourceType}.`)
      ? `${prefix}.${originalPath.slice(containedResourceType.length + 1)}`
      : originalPath ? `${prefix}.${originalPath}` : prefix;
  const existingDetails = issue.details && typeof issue.details === 'object' ? issue.details : {};
  const rewritten: ValidationIssue = {
    ...issue,
    path,
    resourceType: parentResourceType,
    details: {
      ...existingDetails,
      containedResourceType,
      ...(typeof containedResource.id === 'string' ? { containedResourceId: containedResource.id } : {}),
      originalPath,
    },
  };
  if (issue.expression) {
    rewritten.expression = issue.expression === containedResourceType
      ? prefix
      : issue.expression.startsWith(`${containedResourceType}.`)
        ? `${prefix}.${issue.expression.slice(containedResourceType.length + 1)}`
        : `${prefix}.${issue.expression}`;
  }
  rewritten.id = computeValidationIssueId(rewritten);
  return rewritten;
}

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

interface ExecuteSelectedAspectsOptions {
  deps: MultiAspectDeps;
  selectedAspects: ReadonlySet<string>;
  settings?: ValidationSettings;
  organizationId?: number;
  selectedRelease?: CustomRuleSelectedRelease | null;
  profileSourceContext: ProfileSourceContext;
  profileFallbackIssue: ValidationIssue | null;
  runCustomRules: boolean;
  context: MultiAspectResourceContext;
  collectedAspects: AspectResult[];
  runAspect: ReturnType<typeof createMultiAspectRunner>;
  validateOne: ValidateOneFn;
  conformanceReuse?: ProfileConformanceReuse;
  conformanceCycleTracker?: ProfileConformanceCycleTracker;
  targetProfileValidator: ReferenceTargetValidator;
  recursionDepth: number;
  skipTargetProfileConformance?: boolean;
  containingResource?: Record<string, unknown>;
  throwIfStopped: () => void;
  sdFHIRPathExecutor: SDFHIRPathExecutor;
  referenceResourceFetcher?: ReferenceResourceFetcher;
}

export async function executeSelectedAspects(options: ExecuteSelectedAspectsOptions): Promise<void> {
  const run = () => executeSelectedAspectsScoped(options);
  const executor = options.deps.terminologyExecutor;
  await (executor?.withSourceContext?.(options.profileSourceContext, run) ?? run());
}

async function executeSelectedAspectsScoped(options: ExecuteSelectedAspectsOptions): Promise<void> {
  const { context: ctx, deps, selectedAspects, runAspect } = options;
  if (isLogicalModelStructureDefinition(ctx.structureDef)) {
    await executeLogicalModelAspects(options);
    return;
  }
  let reconcileDisplayIssues: TerminologyDisplayReconciler = issues => issues;
  deps.terminologyExecutor?.setSourceContext?.(options.profileSourceContext);
  if (selectedAspects.has('structural')) {
    await runAspect('structural', async () => {
      const structuralIssues = await deps.structuralExecutor.validate(ctx.resource, { ...ctx, getValueAtPath });
      const bestPracticeIssues = validateBestPractices(deps.bestPracticeValidator, {
        resource: ctx.resource,
        resourceType: ctx.resourceType,
        profileUrl: ctx.profileUrl,
      }, options.settings);
      return recordPatientNarrativeOrigins([...structuralIssues, ...bestPracticeIssues], { generated: bestPracticeIssues });
    });
  }

  const needsInvariantContext = selectedAspects.has('invariant');
  const preInvariantAspects: Promise<void>[] = [];
  const parallelAspects: Promise<void>[] = [];
  const schedule = (promise: Promise<void>, contributesToInvariantContext = false) => {
    (needsInvariantContext && contributesToInvariantContext ? preInvariantAspects : parallelAspects).push(promise);
  };

  if (selectedAspects.has('profile')) {
    schedule(runAspect('profile', async () => {
      const incompleteIssues: ValidationIssue[] = [];
      const profileIssues = await deps.profileExecutor.validate({
        ...ctx,
        getValueAtPath,
        sdFHIRPathExecutor: options.sdFHIRPathExecutor,
        terminologyResolver: deps.terminologyExecutor.getFHIRPathTerminologyResolver?.(),
        profileConformance: createProfileConformanceCheck({
          sdLoader: deps.sdLoader,
          referencingProfile: ctx.structureDef,
          onIncomplete: issue => incompleteIssues.push(issue),
          validateOne: options.validateOne,
          fhirVersion: ctx.fhirVersion,
          recursionDepth: options.recursionDepth,
          enclosingBundle: ctx.enclosingBundle ?? (ctx.resourceType === 'Bundle' ? ctx.resource : undefined),
          containingResource: options.containingResource ?? ctx.resource,
          reuse: options.conformanceReuse,
          cycleTracker: options.conformanceCycleTracker,
          settings: options.settings, throwIfStopped: options.throwIfStopped,
          supportingResources: deps.supportingResources, valuesetValidator: deps.valuesetValidator,
        }),
      });
      return recordPatientNarrativeOrigins([
        ...(options.profileFallbackIssue ? [options.profileFallbackIssue] : []),
        ...profileIssues,
        ...incompleteIssues,
      ], { canonical: profileIssues });
    }), true);
  } else if (options.profileFallbackIssue) {
    schedule(runAspect('profile', async () => [options.profileFallbackIssue as ValidationIssue]));
  }

  if (selectedAspects.has('terminology')) {
    let bindingEvidence: TerminologyBindingEvidence[] = [];
    let bindingEvidenceRecorded = false;
    schedule(runAspect('terminology', async () => [
      ...await deps.terminologyExecutor.validate({
        resource: ctx.resource,
        resourceType: ctx.resourceType,
        structureDef: ctx.structureDef,
        getValueAtPath,
        fhirVersion: ctx.fhirVersion,
        sourceContext: options.profileSourceContext,
        onDisplayEvidence: reconcile => { reconcileDisplayIssues = reconcile; },
        onBindingEvidence: evidence => {
          bindingEvidenceRecorded = true;
          bindingEvidence = dedupeTerminologyBindingEvidence([...bindingEvidence, ...evidence]);
        },
      }),
      ...await (async () => {
        const cache = (ctx.resourceType === 'ValueSet' || ctx.resourceType === 'ConceptMap')
          && typeof deps.terminologyResourceValidator.getCache === 'function'
          ? deps.terminologyResourceValidator.getCache() : undefined;
        if (ctx.resourceType === 'ValueSet' && cache) await loadValueSetFilterCodeSystems(ctx.resource, ctx.fhirVersion, cache);
        const cmSystems = ctx.resourceType === 'ConceptMap' && cache
          ? await loadConceptMapCodeSystems(ctx.resource, ctx.fhirVersion, cache) : undefined;
        return deps.terminologyResourceValidator.validate(ctx.resource, ctx.fhirVersion, cmSystems, {
          noTerminologyServer: deps.terminologyExecutor.getResolutionConfig?.().strategy === 'local-only',
          otherConceptMaps: deps.supportingResources?.getAll('ConceptMap'),
        });
      })(),
      ...await validateValueSetIncludeSystemOids(ctx.resource),
    ]).then(() => {
      if (!bindingEvidenceRecorded) return;
      const terminologyAspect = [...options.collectedAspects].reverse().find(aspect => aspect.aspect === 'terminology');
      if (terminologyAspect) {
        terminologyAspect.bindingEvidence = dedupeTerminologyBindingEvidence([
          ...(terminologyAspect.bindingEvidence ?? []),
          ...bindingEvidence,
        ]);
      }
    }), true);
  }

  // Reference reads can overlap the profile prerequisites without publishing
  // their issues before the invariant context is ready.
  const earlyReferenceIssues = preInvariantAspects.length > 0 && selectedAspects.has('reference')
    ? startEarlyReferenceIssues(options) : undefined;
  // The prerequisite phase may fail before the reference result is consumed.
  void earlyReferenceIssues?.catch(() => undefined);
  try {
    if (preInvariantAspects.length > 0) {
      await Promise.all(preInvariantAspects);
      options.throwIfStopped();
      reconcileDisplayAspects(options.collectedAspects, reconcileDisplayIssues);
    }
    scheduleParallelAspects(options, parallelAspects, earlyReferenceIssues);
    if (parallelAspects.length > 0) {
      await Promise.all(parallelAspects);
      options.throwIfStopped();
    }
    reconcileDisplayAspects(options.collectedAspects, reconcileDisplayIssues);
  } finally {
    // A cancellation rejects one runner while its admitted siblings may still own I/O.
    await Promise.allSettled([...preInvariantAspects, ...parallelAspects,
      ...(earlyReferenceIssues ? [earlyReferenceIssues] : [])]);
  }
}

function reconcileDisplayAspects(aspects: AspectResult[], reconcile: TerminologyDisplayReconciler): void {
  for (const aspect of aspects) {
    const original = aspect.issues;
    aspect.issues = carryPatientNarrativeOrigins([original], reconcile(original));
    if (aspect.evidenceIssues) aspect.evidenceIssues = reconcile(aspect.evidenceIssues);
    if (aspect.issues.length !== original.length) {
      aspect.isValid = aspect.issues.every(issue => issue.severity !== 'error' && issue.severity !== 'fatal');
    }
  }
}

function startEarlyReferenceIssues(options: ExecuteSelectedAspectsOptions): Promise<ValidationIssue[]> {
  try {
    return validateReferenceIssues(options);
  } catch (error) {
    return Promise.reject(error);
  }
}

function validateReferenceIssues(options: ExecuteSelectedAspectsOptions): Promise<ValidationIssue[]> {
  const { context: ctx, deps } = options;
  return deps.referenceExecutor.validate({
    fhirClient: deps.fhirClient,
    resource: ctx.resource,
    fhirVersion: ctx.fhirVersion,
    settings: options.settings,
    enclosingBundle: ctx.enclosingBundle,
    resourceFetcher: async (reference, fetchOptions) => {
      fetchOptions?.signal?.throwIfAborted();
      const local = ctx.referenceResolver?.(reference);
      if (local !== null && local !== undefined) return local;
      if (!options.referenceResourceFetcher) return null;
      observeLiveConformanceInput();
      return await options.referenceResourceFetcher(reference, fetchOptions) ?? null;
    },
  });
}

function scheduleParallelAspects(
  options: ExecuteSelectedAspectsOptions,
  parallelAspects: Promise<void>[],
  earlyReferenceIssues?: Promise<ValidationIssue[]>,
): void {
  const { context: ctx, deps, selectedAspects, runAspect } = options;
  if (selectedAspects.has('reference')) {
    parallelAspects.push(runAspect('reference', async () => {
      const referenceIssues = await (earlyReferenceIssues ?? validateReferenceIssues(options));
      if (options.skipTargetProfileConformance) return referenceIssues;

      const incompleteIssues: ValidationIssue[] = [];
      const conformanceIssues = await validateReferenceTargetProfileConformance({
        resource: ctx.resource,
        structureDef: ctx.structureDef,
        referenceTargetValidator: options.targetProfileValidator,
        resolveReference: targetProfileResolver(options.settings, {
          local: ctx.localReferenceResolver,
          all: ctx.referenceResolver,
        }),
        conformsTo: createProfileConformanceCheck({
          sdLoader: deps.sdLoader,
          referencingProfile: ctx.structureDef,
          onIncomplete: issue => incompleteIssues.push(issue),
          validateOne: options.validateOne,
          fhirVersion: ctx.fhirVersion,
          recursionDepth: options.recursionDepth,
          enclosingBundle: ctx.enclosingBundle ?? (ctx.resourceType === 'Bundle' ? ctx.resource : undefined),
          containingResource: options.containingResource ?? ctx.resource,
          reuse: options.conformanceReuse,
          cycleTracker: options.conformanceCycleTracker,
          settings: options.settings, throwIfStopped: options.throwIfStopped,
          supportingResources: deps.supportingResources, valuesetValidator: deps.valuesetValidator,
        }),
        onIncomplete: issue => incompleteIssues.push(issue),
        loadReferenceTargetDefinition: (url, source) => deps.sdLoader.loadReferencedProfile(url, source, ctx.fhirVersion),
        loadExtensionDefinition: (url, parent) => loadExtensionTargetDefinition(deps.sdLoader, deps.snapshotGenerator, url, parent ?? ctx.structureDef, ctx.fhirVersion),
        pinExtensionProfile: (url, definition) => deps.sdLoader.referencedProfileUrl(url, definition, ctx.fhirVersion),
      });
      return [...referenceIssues, ...conformanceIssues, ...incompleteIssues];
    }));
  }

  if (selectedAspects.has('invariant')) {
    parallelAspects.push(runAspect('invariant', () => deps.invariantExecutor.validate({
      resource: ctx.resource,
      structureDef: ctx.structureDef,
      profileUrl: ctx.profileUrl,
      existingIssues: options.collectedAspects.flatMap(aspect => aspect.issues),
      forPublication: Boolean(
        typeof options.settings === 'object' && options.settings !== null
        && 'forPublication' in options.settings && options.settings.forPublication,
      ),
    })));
  }

  if (selectedAspects.has('custom_rule')) {
    parallelAspects.push(runAspect('custom_rule', async () => options.runCustomRules ? deps.customRuleExecutor.validate({
      resource: ctx.resource,
      structureDef: ctx.structureDef,
      fhirVersion: ctx.fhirVersion,
      organizationId: options.organizationId,
      selectedRelease: options.selectedRelease,
      profileResolutionFallback: Boolean(options.profileFallbackIssue),
    }) : []));
  }
  if (selectedAspects.has('metadata')) {
    parallelAspects.push(runAspect(
      'metadata',
      () => deps.metadataExecutor.validate({ resource: ctx.resource }, ctx.profileUrl),
    ));
  }
}

async function executeLogicalModelAspects(options: ExecuteSelectedAspectsOptions): Promise<void> {
  const { context: ctx, deps, selectedAspects, runAspect } = options;
  const result = await validateLogicalModel(ctx.resource, ctx.structureDef, {
    fhirVersion: ctx.fhirVersion,
    profileUrl: ctx.profileUrl,
    sdLoader: deps.sdLoader,
    snapshotGenerator: deps.snapshotGenerator,
    valuesetValidator: deps.valuesetValidator,
    supportingResources: deps.supportingResources,
  });
  options.throwIfStopped();

  const byAspect = new Map<string, ValidationIssue[]>();
  for (const issue of result.issues) {
    const bucket = byAspect.get(issue.aspect) ?? [];
    bucket.push(issue);
    byAspect.set(issue.aspect, bucket);
  }

  if (selectedAspects.has('structural')) {
    await runAspect('structural', async () => byAspect.get('structural') ?? []);
  }
  if (selectedAspects.has('profile')) {
    await runAspect('profile', async () => [
      ...(options.profileFallbackIssue ? [options.profileFallbackIssue] : []),
      ...(byAspect.get('profile') ?? []),
    ]);
  } else if (options.profileFallbackIssue) {
    await runAspect('profile', async () => [options.profileFallbackIssue as ValidationIssue]);
  }
  if (selectedAspects.has('terminology')) {
    await runAspect('terminology', async () => byAspect.get('terminology') ?? []);
  }
  if (selectedAspects.has('invariant')) {
    await runAspect('invariant', async () => byAspect.get('invariant') ?? []);
  }
  if (selectedAspects.has('custom_rule')) {
    await runAspect('custom_rule', async () => options.runCustomRules ? deps.customRuleExecutor.validate({
      resource: ctx.resource,
      structureDef: ctx.structureDef,
      fhirVersion: ctx.fhirVersion,
      organizationId: options.organizationId,
      selectedRelease: options.selectedRelease,
      profileResolutionFallback: Boolean(options.profileFallbackIssue),
    }) : []);
  }
}
