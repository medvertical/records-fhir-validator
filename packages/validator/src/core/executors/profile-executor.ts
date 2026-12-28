import type { ValidationIssue, EngineValidationSettings as ValidationSettings } from '@records-fhir/validation-types';
import { BoundedLruCache } from '../../cache/bounded-lru-cache.js';
import { ProfileSlicingValidation } from './profile-slicing-validation.js';
import { validateImplementationGuideDependsOn, type SupportingResourceRegistry } from '../implementation-guide-conformance.js';
import { observeLiveConformanceInput } from '../profile-conformance-reuse.js';
import { isFhirResource, profileForConcreteResource, resourceTypeOf, type FhirClientLike } from '../profile-loader-utils.js';
import { profileDefinitionSourceKey, ProfileReferenceUnavailableError, profileReferenceUnavailableIssue, type ProfileReferenceSource } from '../profile-reference-package-inventory.js';
import { profileVersionAliasIssue } from '../sd-loader-runtime.js';
import { getOrCreateSharedSnapshotGenerator, SnapshotGenerator } from '../snapshot-generator.js';
import type { StructureDefinitionLoader } from '../structure-definition-loader.js';
import { profileCanonicalAliasIssue, type Constraint, type ElementDefinition, type StructureDefinition } from '../structure-definition-types.js';
import { createValidationErrorIssue } from '../validation-utils.js';
import type { ProfileSupplement } from '../validator-engine-config.js';
import { resolveEffectiveMustSupportSettings, resolveEffectiveObligationSettings } from '../validator-runtime-settings.js';
import { copyNumberSources } from '../../input/fhir-xml-node-converter.js';
import { createValidationIssue } from '../../issues/index.js';
import { logger } from '../../logger.js';
import { copyProfilePackageProvenance } from '../../package/canonical-pin-context.js';
import { ReferenceValidator } from '../../reference/index.js';
import type { ReferenceResourceFetcher } from '../../reference/reference-resource-fetcher.js';
import { createSafeValidationFailureMessage, profileCanonicalMetadata } from '../../utils/sensitive-logging-metadata.js';
import type { ConstraintValidator } from '../../validators/constraint-validator.js';
import { containedResourceValidator } from '../../validators/contained-resource-validator.js';
import { buildDatatypeSkipConstraints, candidatesRequireDeepEvaluation, cloneCheckedUnsliced, collectUnshadowedDatatypeSlicingPaths, formatProfileLabel, hasComplexDatatypeProfileDeclaration, hasUncheckedDatatypeConstraints, isEmbeddedResourceElementPath, isRecord, MAX_DATATYPE_PROFILE_DEPTH, rebaseDatatypeProfileIssue, resolveDatatypeOccurrences, selectCandidateDatatypeProfiles, stripVersion, validateDatatypeSubElementConstraints, type CrpFhirVersion, type DatatypeCandidateRef, type JsonRecord } from '../../validators/content-reference-profile-validator.js';
import { deepProfileValidator } from '../../validators/deep-profile-validator.js';
import type { ExtensionValidator } from '../../validators/extension-validator.js';
import { precomputeProfileConformance, type ProfileConformanceCheck, type ProfileConformanceLookup } from '../../validators/fhirpath-as-operator-rewrite.js';
import { focusResourceOf } from '../../validators/fhirpath-expression-fixer.js';
import type { FHIRPathTerminologyResolver } from '../../validators/fhirpath-functions.js';
import type { ProfileDatePolicyValidator } from '../../validators/fhirpath-sandbox.js';
import { evaluateMustSupportReadiness, type MustSupportSeverity } from '../../validators/must-support-validator.js';
import { evaluateInstanceObligationsWithInheritance, type ObligationSeverity } from '../../validators/obligation-instance-validator.js';
import { resourceSpecificConstraintsValidator } from '../../validators/resource-specific-constraints-validator.js';
import { SDFHIRPathExecutor } from '../../validators/sd-fhirpath-executor.js';
import { findInlinedResourceConstraints } from '../../validators/slicing-content-rules.js';
import type { ReferenceResolver, SlicingValidator } from '../../validators/slicing-validator.js';
import { universalConstraintsValidator } from '../../validators/universal-constraints-validator.js';

export function createExecutorFailureIssue(
  aspect: ValidationIssue['aspect'],
  label: string,
  path?: string,
  details?: Record<string, unknown>,
): ValidationIssue {
  return createValidationErrorIssue(
    aspect,
    'validation-error',
    createSafeValidationFailureMessage(`${label} validation`),
    details,
    path,
  );
}

// ============================================================================
// Types
// ============================================================================

export interface ProfileValidationContext {
  resource: unknown;
  resourceType: string;
  profileUrl: string;
  fhirVersion: 'R4' | 'R5' | 'R6';
  structureDef: StructureDefinition;
  strictMode: boolean;
  getValueAtPath: (resource: unknown, path: string) => unknown;
  referenceResolver?: ReferenceResolver | null;
  enclosingBundle?: Record<string, unknown>;
  /**
   * Callers that own a warmed executor pass it in so its expression and
   * terminology caches stay shared; otherwise the executor's own is used.
   */
  sdFHIRPathExecutor?: SDFHIRPathExecutor;
  terminologyResolver?: FHIRPathTerminologyResolver;
  profileConformance?: ProfileConformanceCheck;
  /** Opt-in FHIR Actor Obligation target (`'producer' | 'consumer' | 'all'`, `ActorDefinition` canonical URL, or short name). */
  obligationActor?: string;
  /** Opt-in severity override for actor obligation findings (`'error' | 'warning' | 'info'`). */
  obligationSeverity?: ObligationSeverity;
  /** Opt-in US Core MustSupport & USCDI Choice-Group Readiness validation. Default `false` disables evaluation. */
  mustSupport?: boolean;
  /** Opt-in severity override for MustSupport readiness findings (`'info' | 'warning' | 'error'`). */
  mustSupportSeverity?: MustSupportSeverity;
}

export type DatatypeProfileLoader =
  Pick<StructureDefinitionLoader, 'loadReferencedProfile'>
  & Partial<StructureDefinitionLoader>;

// ============================================================================
// Profile Executor
// ============================================================================

export class ProfileExecutor {
  private extensionValidator: ExtensionValidator;
  private profileSlicingValidation: ProfileSlicingValidation;
  private constraintValidator: ConstraintValidator;
  private readonly ownSDFHIRPathExecutor: SDFHIRPathExecutor;

  constructor(
    extensionValidator: ExtensionValidator,
    slicingValidator: SlicingValidator,
    constraintValidator: ConstraintValidator,
    private readonly datePolicy?: ProfileDatePolicyValidator,
    private readonly profileLoader?: DatatypeProfileLoader,
    private readonly supplements: readonly ProfileSupplement[] = [],
    private readonly supportingResources?: SupportingResourceRegistry,
    defaultSDFHIRPathExecutor?: SDFHIRPathExecutor,
  ) {
    this.extensionValidator = extensionValidator;
    this.profileSlicingValidation = new ProfileSlicingValidation(slicingValidator);
    this.constraintValidator = constraintValidator;
    this.ownSDFHIRPathExecutor = defaultSDFHIRPathExecutor ?? new SDFHIRPathExecutor();
  }

  /**
   * Validate profile conformance aspects
   */
  async validate(
    context: ProfileValidationContext
  ): Promise<ValidationIssue[]> {
    const issues: ValidationIssue[] = [];
    let conformanceChecks = 0;
    let conformanceCheckMs = 0;
    const underlyingCheck = context.profileConformance;
    const conformanceCheck: ProfileConformanceCheck | undefined = underlyingCheck && (async (...args) => {
      const tick = performance.now();
      conformanceChecks++;
      try { return await underlyingCheck(...args); }
      finally { conformanceCheckMs += performance.now() - tick; }
    });
    if (conformanceCheck) conformanceCheck.isApplicableTo = underlyingCheck?.isApplicableTo;
    const startedAt = performance.now();
    let phaseStartedAt = startedAt;
    let phase = 'extensions';
    const phases: Record<string, number> = {};
    const finishPhase = (nextPhase: string) => {
      const now = performance.now();
      phases[phase] = now - phaseStartedAt;
      phase = nextPhase;
      phaseStartedAt = now;
    };

    try {
      const { resource, profileUrl, fhirVersion, strictMode, getValueAtPath, referenceResolver, enclosingBundle } = context;
      if (this.datePolicy || this.supplements.length) observeLiveConformanceInput();
      issues.push(...this.datePolicy?.validate(resource, profileUrl, fhirVersion, enclosingBundle) ?? []);
      if (context.resourceType === 'ImplementationGuide') {
        issues.push(...validateImplementationGuideDependsOn(resource, this.supportingResources, profileUrl));
      }
      const structureDef = profileForConcreteResource(context.structureDef, context.resourceType, fhirVersion);
      const effectiveContext = structureDef === context.structureDef ? context : { ...context, structureDef };
      const editionIssue = profileVersionAliasIssue(structureDef, profileUrl, fhirVersion, context.resourceType);
      if (editionIssue) issues.push(editionIssue);
      const mustSupportSeverity: 'warning' | 'information' = strictMode ? 'warning' : 'information';

      // 1. Validate extensions
      const extensionIssues = await this.extensionValidator.validateExtensions(
        resource,
        structureDef,
        {
          resource,
          profileSD: structureDef,
          strictMode,
          fhirVersion,
          profileUrl,
          getValueAtPath,
          referenceResolver,
          profileConformance: conformanceCheck,
        }
      );
      finishPhase('slicing');

      // 2. Validate slicing (check for sliced elements like Patient.identifier)
      if (structureDef.snapshot?.element) {
        issues.push(...await this.profileSlicingValidation.validate({
          extensionIssues,
          resource,
          structureDef,
          getValueAtPath,
          referenceResolver,
          fhirVersion,
          profileConformance: conformanceCheck,
          mustSupportSeverity,
        }));
        finishPhase('conformance');
        const constraintIssues = await this.validateSnapshotConstraints(
          effectiveContext,
          structureDef,
          conformanceCheck,
          finishPhase,
        );
        issues.push(...constraintIssues);
        finishPhase('identifiers');
      } else {
        issues.push(...extensionIssues);
        finishPhase('identifiers');
      }

      for (const supplement of this.supplements) {
        issues.push(...supplement.validate(resource, profileUrl));
      }

      const aliasIssue = profileCanonicalAliasIssue(resource, context.resourceType, profileUrl, structureDef);
      if (aliasIssue) issues.push(aliasIssue);
      finishPhase('deepConformance');

      issues.push(...deepProfileValidator.validate({
        resource,
        resourceType: context.resourceType,
        structureDef,
        profileUrl,
      }));
      if (structureDef.snapshot?.element && this.profileLoader) {
        issues.push(...await this.validateComplexDatatypeProfiles(
          effectiveContext,
          structureDef,
          conformanceCheck,
          mustSupportSeverity,
        ));
      }
      if (!structureDef.snapshot?.element) {
        finishPhase('snapshotFHIRPath');
        issues.push(...await this.runSnapshotFHIRPathConstraints(effectiveContext, undefined, undefined));
      }
      const obligationSettings = resolveEffectiveObligationSettings(
        { obligationActor: context.obligationActor, obligationSeverity: context.obligationSeverity },
        this.profileLoader,
      );
      if (obligationSettings.obligationActor && isRecord(resource)) {
        finishPhase('obligations');
        const evaluation = await evaluateInstanceObligationsWithInheritance({
          resource,
          structureDef,
          profileUrl,
          actor: obligationSettings.obligationActor,
          severity: obligationSettings.obligationSeverity,
          profileLoader: this.profileLoader,
          fhirVersion,
        });
        obligationSettings.onObligationSummary?.(evaluation.summary);
        issues.push(...evaluation.issues);
      }
      const mustSupportSettings = resolveEffectiveMustSupportSettings(
        { mustSupport: context.mustSupport, mustSupportSeverity: context.mustSupportSeverity },
        this.profileLoader,
      );
      if (mustSupportSettings.mustSupport === true && isRecord(resource)) {
        finishPhase('mustSupport');
        const evaluation = evaluateMustSupportReadiness({
          resource,
          structureDef,
          profileUrl,
          severity: mustSupportSettings.mustSupportSeverity,
        });
        mustSupportSettings.onMustSupportSummary?.(evaluation.summary);
        issues.push(...evaluation.issues);
      }
      finishPhase('completed');

      return issues;

    } catch {
      logger.error('[ProfileExecutor] Validation failed');
      return [createExecutorFailureIssue('profile', 'Profile')];
    } finally {
      const totalMs = performance.now() - startedAt;
      if (phase !== 'completed') phases[phase] = performance.now() - phaseStartedAt;
      const metadata = { ...profileCanonicalMetadata(context.profileUrl), totalMs, phases,
        conformance: { checks: conformanceChecks, elapsedMs: conformanceCheckMs },
        outcome: phase === 'completed' ? 'completed' : 'failed' };
      if (totalMs >= 500) logger.warn('[ProfileExecutor] Phase timings', metadata);
      else logger.debug('[ProfileExecutor] Phase timings', metadata);
    }
  }

  private async validateSnapshotConstraints(
    context: ProfileValidationContext,
    structureDef: StructureDefinition,
    conformanceCheck: ProfileConformanceCheck | undefined,
    finishPhase: (nextPhase: string) => void,
  ): Promise<ValidationIssue[]> {
    const { resource, profileUrl, fhirVersion, strictMode, referenceResolver, enclosingBundle } = context;
    const elements = structureDef.snapshot!.element;
    const profileConformance = conformanceCheck
      ? await precomputeProfileConformance(elements, resource, conformanceCheck,
        { strictUnknown: structureDef.kind === 'complex-type' })
      : undefined;
    const inlinedResourceConstraints = await findInlinedResourceConstraints(resource, structureDef, this.profileLoader
      ? (url, source) => this.profileLoader!.loadReferencedProfile(url, source ?? structureDef, fhirVersion) : undefined);
    const evaluatedConstraints = new Set<Constraint>();
    finishPhase('snapshotFHIRPath');
    const fhirPathIssues = await this.runSnapshotFHIRPathConstraints(
      context,
      profileConformance,
      inlinedResourceConstraints,
      evaluatedConstraints,
    );
    finishPhase('constraints');
    const constraintIssues = await this.constraintValidator.validate(
      resource,
      elements,
      profileUrl,
      {
        strictMode,
        fhirVersion,
        bundle: enclosingBundle,
        profileConformance,
        referenceResolver,
        inlinedResourceConstraints,
        skipConstraints: evaluatedConstraints.size > 0 ? evaluatedConstraints : undefined,
      },
    );
    return [...fhirPathIssues, ...constraintIssues];
  }

  private runSnapshotFHIRPathConstraints(
    context: ProfileValidationContext,
    profileConformance: ProfileConformanceLookup | undefined,
    inlinedResourceConstraints?: ReadonlySet<Constraint>,
    evaluatedConstraints?: Set<Constraint>,
  ): Promise<ValidationIssue[]> {
    const executor = context.sdFHIRPathExecutor ?? this.ownSDFHIRPathExecutor;
    return executor.execute({
      resource: context.resource,
      resourceType: context.resourceType,
      structureDef: context.structureDef,
      bundle: context.enclosingBundle
        ?? (context.resourceType === 'Bundle'
          ? (context.resource as Record<string, unknown>)
          : undefined),
      fhirVersion: context.fhirVersion,
      terminologyResolver: context.terminologyResolver,
      profileConformance,
      inlinedResourceConstraints,
      referenceResolver: context.referenceResolver,
      evaluatedConstraints,
    });
  }

  private validateComplexDatatypeProfiles(
    context: ProfileValidationContext,
    structureDef: StructureDefinition,
    conformanceCheck: ProfileConformanceCheck | undefined,
    mustSupportSeverity: 'warning' | 'information',
  ): Promise<ValidationIssue[]> {
    const executor = context.sdFHIRPathExecutor ?? this.ownSDFHIRPathExecutor;
    const bundle = context.enclosingBundle
      ?? (context.resourceType === 'Bundle'
        ? (context.resource as Record<string, unknown>)
        : undefined);
    return validateNestedDatatypeProfiles({
      resource: context.resource,
      resourceType: context.resourceType,
      structureDef,
      fhirVersion: context.fhirVersion,
      profileLoader: this.profileLoader!,
      validateSlicing: (projectedNode, datatypeSd, elementPaths) =>
        this.profileSlicingValidation.validate({
          extensionIssues: [],
          resource: projectedNode,
          structureDef: datatypeSd,
          getValueAtPath: context.getValueAtPath,
          referenceResolver: context.referenceResolver,
          fhirVersion: context.fhirVersion,
          profileConformance: conformanceCheck,
          elementPaths,
          mustSupportSeverity,
        }),
      validateConstraints: async ({
        projectedNode,
        datatypeRoot,
        datatypeSd,
        rootResource,
        focusResource,
        skipConstraints,
      }) => {
        const dtElements = datatypeSd.snapshot?.element ?? [];
        const dtProfileConformance = conformanceCheck
          ? await precomputeProfileConformance(dtElements, projectedNode, conformanceCheck, { strictUnknown: true })
          : undefined;
        const evaluated = new Set<Constraint>(skipConstraints);
        const fpIssues = await executor.execute({
          resource: projectedNode,
          resourceType: datatypeRoot,
          structureDef: datatypeSd,
          rootResource,
          focusResource,
          bundle,
          fhirVersion: context.fhirVersion,
          terminologyResolver: context.terminologyResolver,
          profileConformance: dtProfileConformance,
          referenceResolver: context.referenceResolver,
          evaluatedConstraints: evaluated,
          skipConstraints,
        });
        const hasSlicedConstraints = dtElements.some(el =>
          (el.sliceName || el.id?.includes(':'))
          && el.constraint?.some(c => Boolean(c.expression) && !evaluated.has(c)));
        if (!hasSlicedConstraints) return fpIssues;
        const sliceConstraintIssues = await this.constraintValidator.validate(
          projectedNode,
          dtElements,
          datatypeSd.url,
          {
            strictMode: context.strictMode,
            fhirVersion: context.fhirVersion,
            bundle: context.enclosingBundle,
            profileConformance: dtProfileConformance,
            referenceResolver: context.referenceResolver,
            rootResource: isFhirResource(rootResource) ? rootResource : undefined,
            focusResource: isFhirResource(focusResource) ? focusResource : undefined,
            skipConstraints: evaluated,
          },
        );
        return [...fpIssues, ...sliceConstraintIssues];
      },
    });
  }
}

interface DatatypeProfileValidationInput {
  resource: unknown;
  resourceType: string;
  structureDef: StructureDefinition;
  fhirVersion: CrpFhirVersion;
  profileLoader: DatatypeProfileLoader;
  validateSlicing: (
    projectedNode: JsonRecord,
    datatypeSd: StructureDefinition,
    elementPaths: ReadonlySet<string>,
  ) => Promise<ValidationIssue[]>;
  validateConstraints: (params: {
    projectedNode: JsonRecord;
    datatypeRoot: string;
    datatypeSd: StructureDefinition;
    rootResource: unknown;
    focusResource: unknown;
    skipConstraints: ReadonlySet<Constraint>;
  }) => Promise<ValidationIssue[]>;
}

type DatatypeProfileCache = BoundedLruCache<string, Promise<StructureDefinition | null>>;

const loaderDatatypeProfileCaches = new WeakMap<DatatypeProfileLoader, DatatypeProfileCache>();
const loaderAdapterSnapshotGenerators = new WeakMap<DatatypeProfileLoader, SnapshotGenerator>();
const materializedDatatypeSnapshots = new WeakMap<StructureDefinition, Promise<StructureDefinition | null>>();

interface DatatypeTraversalState {
  input: DatatypeProfileValidationInput;
  profileCache: DatatypeProfileCache;
  snapshotGenerator: SnapshotGenerator;
}

function getLoaderDatatypeProfileCache(loader: DatatypeProfileLoader): DatatypeProfileCache {
  let cache = loaderDatatypeProfileCaches.get(loader);
  if (!cache) {
    cache = new BoundedLruCache(512);
    loaderDatatypeProfileCaches.set(loader, cache);
  }
  return cache;
}

async function validateNestedDatatypeProfiles(
  input: DatatypeProfileValidationInput,
): Promise<ValidationIssue[]> {
  if (!isRecord(input.resource) || !input.structureDef.snapshot?.element?.length) return [];

  const sdRoot = input.structureDef.snapshot.element[0]?.path ?? input.structureDef.type ?? input.resourceType;
  const checkedUnsliced = new Map<string, ElementDefinition[]>();
  const checkedSliced = new Set<string>();
  for (const el of input.structureDef.snapshot.element) {
    if (!el.path) continue;
    if (el.sliceName) {
      checkedSliced.add(el.path);
      continue;
    }
    if (el.id?.includes(':')) continue;
    const list = checkedUnsliced.get(el.path) ?? [];
    list.push(el);
    checkedUnsliced.set(el.path, list);
  }

  const state: DatatypeTraversalState = {
    input,
    profileCache: getLoaderDatatypeProfileCache(input.profileLoader),
    snapshotGenerator: resolveDatatypeSnapshotGenerator(input.profileLoader),
  };

  return traverseComplexDatatypeElements({
    state,
    containerNode: input.resource,
    currentSd: input.structureDef,
    sdRoot,
    instanceBasePath: input.resourceType,
    normalizedBasePath: input.resourceType,
    depth: 0,
    visited: new Set<string>(),
    checkedUnsliced,
    checkedSliced,
  });
}

function resolveDatatypeSnapshotGenerator(loader: DatatypeProfileLoader): SnapshotGenerator {
  if (typeof loader.loadProfile === 'function') {
    return getOrCreateSharedSnapshotGenerator(loader as StructureDefinitionLoader);
  }
  let cached = loaderAdapterSnapshotGenerators.get(loader);
  if (!cached) {
    const adapter = {
      loadProfile: (url: string, version: CrpFhirVersion) => loader.loadReferencedProfile(url, undefined, version),
      loadReferencedProfile: (url: string, source: ProfileReferenceSource | undefined, version: CrpFhirVersion) =>
        loader.loadReferencedProfile(url, source, version),
    } as unknown as StructureDefinitionLoader;
    cached = new SnapshotGenerator(adapter, 128);
    loaderAdapterSnapshotGenerators.set(loader, cached);
  }
  return cached;
}

async function loadPinnedComplexDatatypeProfile(
  state: DatatypeTraversalState,
  canonical: string,
  source: ProfileReferenceSource,
  fhirVersion: CrpFhirVersion,
): Promise<StructureDefinition | null> {
  const sourceKey = profileDefinitionSourceKey(source as StructureDefinition)
    ?? `${source.url ?? ''}|${source.version ?? ''}`;
  const cacheKey = `${fhirVersion}|${sourceKey}|${canonical}`;
  let pending = state.profileCache.get(cacheKey);
  if (!pending) {
    pending = (async () => {
      const loaded = await state.input.profileLoader.loadReferencedProfile(canonical, source, fhirVersion);
      if (!loaded || loaded.kind !== 'complex-type' || loaded.type === 'Extension') return null;
      if (loaded.snapshot?.element?.length) return loaded;
      if (!loaded.differential?.element?.length && !loaded.baseDefinition) return null;
      let materializedPending = materializedDatatypeSnapshots.get(loaded);
      if (!materializedPending) {
        materializedPending = (async () => {
          const elements = await state.snapshotGenerator.generateSnapshot(loaded, { fhirVersion });
          if (!elements.length) return null;
          const materialized: StructureDefinition = { ...loaded, snapshot: { element: elements } };
          copyProfilePackageProvenance(loaded, materialized);
          return materialized;
        })().catch((err: unknown) => {
          materializedDatatypeSnapshots.delete(loaded);
          throw err;
        });
        materializedDatatypeSnapshots.set(loaded, materializedPending);
      }
      return materializedPending;
    })().catch((err: unknown) => {
      state.profileCache.delete(cacheKey);
      throw err;
    });
    state.profileCache.set(cacheKey, pending);
  }
  return pending;
}

async function traverseComplexDatatypeElements(params: {
  state: DatatypeTraversalState;
  containerNode: JsonRecord;
  currentSd: StructureDefinition;
  sdRoot: string;
  instanceBasePath: string;
  normalizedBasePath: string;
  depth: number;
  visited: Set<string>;
  checkedUnsliced: Map<string, ElementDefinition[]>;
  checkedSliced: Set<string>;
}): Promise<ValidationIssue[]> {
  const {
    state, containerNode, currentSd, sdRoot, instanceBasePath, normalizedBasePath,
    depth, visited, checkedUnsliced, checkedSliced,
  } = params;
  if (depth >= MAX_DATATYPE_PROFILE_DEPTH) return [];
  const issues: ValidationIssue[] = [];
  const prefix = `${sdRoot}.`;

  for (const el of currentSd.snapshot?.element ?? []) {
    if (!el.path || el.path === sdRoot || !el.path.startsWith(prefix)) continue;
    if (el.sliceName || el.id?.includes(':') || isEmbeddedResourceElementPath(el.path, sdRoot)) continue;
    if (!hasComplexDatatypeProfileDeclaration(el.type)) continue;

    const relDefPath = el.path.slice(prefix.length);
    for (const occ of resolveDatatypeOccurrences(containerNode, relDefPath)) {
      if (!isRecord(occ.value) || isFhirResource(occ.value)) continue;
      const fullPath = `${instanceBasePath}.${occ.relPath}`;
      const occNormalizedPath = `${normalizedBasePath}.${el.path.endsWith('[x]') ? relDefPath : occ.relPath.replace(/\[\d+\]/g, '')}`;
      const selection = selectCandidateDatatypeProfiles(el, currentSd, occ.choiceSuffix);
      if (selection.kind !== 'candidates') continue;

      if (selection.candidates.length === 1) {
        issues.push(...await validateSingleDatatypeCandidate({
          state, candidate: selection.candidates[0], node: occ.value,
          instancePath: fullPath, normalizedPath: occNormalizedPath,
          depth: depth + 1, visited, checkedUnsliced, checkedSliced,
          emitMissingProfile: depth >= 1,
        }));
      } else {
        issues.push(...await validateMultiDatatypeCandidates({
          state, parentSd: currentSd, candidates: selection.candidates,
          singleTypeChoiceAtRoot: depth === 0 && selection.singleElementTypeChoice,
          node: occ.value, instancePath: fullPath, normalizedPath: occNormalizedPath,
          depth: depth + 1, visited, checkedUnsliced, checkedSliced,
        }));
      }
    }
  }
  return issues;
}

async function validateSingleDatatypeCandidate(params: {
  state: DatatypeTraversalState;
  candidate: DatatypeCandidateRef;
  node: JsonRecord;
  instancePath: string;
  normalizedPath: string;
  depth: number;
  visited: Set<string>;
  checkedUnsliced: Map<string, ElementDefinition[]>;
  checkedSliced: Set<string>;
  emitMissingProfile: boolean;
}): Promise<ValidationIssue[]> {
  const {
    state, candidate, node, instancePath, normalizedPath, depth,
    visited, checkedUnsliced, checkedSliced, emitMissingProfile,
  } = params;
  if (depth > MAX_DATATYPE_PROFILE_DEPTH) return [];

  let targetSd: StructureDefinition | null;
  try {
    targetSd = await loadPinnedComplexDatatypeProfile(state, candidate.url, candidate.source, state.input.fhirVersion);
  } catch (error: unknown) {
    if (error instanceof ProfileReferenceUnavailableError) return [profileReferenceUnavailableIssue(error, instancePath)];
    targetSd = null;
  }
  if (!targetSd) {
    if (emitMissingProfile && !candidate.url.startsWith('http://hl7.org/fhir/StructureDefinition/')) {
      return [createValidationIssue({
        code: 'profile-type-profile-not-found',
        path: instancePath,
        resourceType: state.input.resourceType,
        customMessage: `Unknown profile ${candidate.url}`,
        severityOverride: 'error',
      })];
    }
    return [];
  }

  const visitKey = `${instancePath}|${stripVersion(targetSd.url || candidate.url)}`;
  if (visited.has(visitKey)) return [];
  visited.add(visitKey);

  return evaluateLoadedDatatypeProfile({
    state, targetSd, declaredUrl: candidate.url, node, instancePath, normalizedPath,
    depth, visited, checkedUnsliced, checkedSliced,
  });
}

async function validateMultiDatatypeCandidates(params: {
  state: DatatypeTraversalState;
  parentSd: StructureDefinition;
  candidates: DatatypeCandidateRef[];
  singleTypeChoiceAtRoot: boolean;
  node: JsonRecord;
  instancePath: string;
  normalizedPath: string;
  depth: number;
  visited: Set<string>;
  checkedUnsliced: Map<string, ElementDefinition[]>;
  checkedSliced: Set<string>;
}): Promise<ValidationIssue[]> {
  const {
    state, parentSd, candidates, singleTypeChoiceAtRoot, node,
    instancePath, normalizedPath, depth, visited, checkedUnsliced, checkedSliced,
  } = params;
  if (depth > MAX_DATATYPE_PROFILE_DEPTH) return [];

  const loadedCandidates: Array<{ ref: DatatypeCandidateRef; sd: StructureDefinition }> = [];
  for (const ref of candidates) {
    let sd: StructureDefinition | null;
    try {
      sd = await loadPinnedComplexDatatypeProfile(state, ref.url, ref.source, state.input.fhirVersion);
    } catch (error: unknown) {
      if (error instanceof ProfileReferenceUnavailableError) return [profileReferenceUnavailableIssue(error, instancePath)];
      sd = null;
    }
    if (!sd?.snapshot?.element?.length) return [];
    loadedCandidates.push({ ref, sd });
  }

  if (singleTypeChoiceAtRoot && !candidatesRequireDeepEvaluation(loadedCandidates.map(c => c.sd))) {
    return [];
  }

  const passing: Array<{ ref: DatatypeCandidateRef; issues: ValidationIssue[]; branchVisited: Set<string> }> = [];
  const failing: Array<{ ref: DatatypeCandidateRef; sd: StructureDefinition; errors: ValidationIssue[] }> = [];

  for (const { ref, sd } of loadedCandidates) {
    const visitKey = `${instancePath}|${stripVersion(sd.url || ref.url)}`;
    if (visited.has(visitKey)) {
      passing.push({ ref, issues: [], branchVisited: new Set(visited) });
      continue;
    }
    const branchVisited = new Set(visited);
    branchVisited.add(visitKey);
    const branchIssues = await evaluateLoadedDatatypeProfile({
      state, targetSd: sd, declaredUrl: ref.url, node, instancePath, normalizedPath,
      depth, visited: branchVisited,
      checkedUnsliced: cloneCheckedUnsliced(checkedUnsliced),
      checkedSliced: new Set(checkedSliced),
    });
    const errors = branchIssues.filter(i => i.severity === 'error' || i.severity === 'fatal');
    if (errors.length === 0) passing.push({ ref, issues: branchIssues, branchVisited });
    else failing.push({ ref, sd, errors });
  }

  if (passing.length >= 1) {
    for (const key of passing[0].branchVisited) visited.add(key);
    if (passing.length === 1) return passing[0].issues;
    if (!singleTypeChoiceAtRoot) {
      return [createValidationIssue({
        code: 'profile-type-profile-choice-multiple',
        path: instancePath,
        resourceType: state.input.resourceType,
        profile: parentSd.url,
        customMessage: `Found multiple matching profiles among ${loadedCandidates.length} choices: ${passing.map(p => p.ref.url).join(', ')}`,
        details: { choices: candidates.map(c => c.url), matchedProfiles: passing.map(p => p.ref.url) },
        severityOverride: 'warning',
      })];
    }
    return [];
  }

  const uniqueUrls = candidates.map(c => c.url);
  const summary = createValidationIssue({
    code: 'profile-type-profile-choice-unmatched',
    path: instancePath,
    resourceType: state.input.resourceType,
    profile: parentSd.url,
    customMessage: `Unable to find a match for the specified profile among choices: ${uniqueUrls.join(', ')}`,
    details: { choices: uniqueUrls },
    severityOverride: 'error',
  });
  const annotatedErrors: ValidationIssue[] = [];
  for (const attempt of failing) {
    const label = formatProfileLabel(attempt.sd);
    for (const err of attempt.errors) {
      annotatedErrors.push({
        ...err,
        message: `${err.message} (validating against ${label})`,
        details: { ...(isRecord(err.details) ? err.details : {}), alternativeProfile: attempt.ref.url },
      });
    }
  }
  return [summary, ...annotatedErrors];
}

async function evaluateLoadedDatatypeProfile(params: {
  state: DatatypeTraversalState;
  targetSd: StructureDefinition;
  declaredUrl: string;
  node: JsonRecord;
  instancePath: string;
  normalizedPath: string;
  depth: number;
  visited: Set<string>;
  checkedUnsliced: Map<string, ElementDefinition[]>;
  checkedSliced: Set<string>;
}): Promise<ValidationIssue[]> {
  const {
    state, targetSd, declaredUrl, node, instancePath, normalizedPath,
    depth, visited, checkedUnsliced, checkedSliced,
  } = params;
  const elements = targetSd.snapshot?.element ?? [];
  const dtRoot = elements[0]?.path ?? targetSd.type;
  if (!elements.length || !dtRoot) return [];

  const profileUrl = targetSd.url || declaredUrl;
  const rootResourceType = state.input.resourceType;
  const branchUnsliced = cloneCheckedUnsliced(checkedUnsliced);
  const branchSliced = new Set(checkedSliced);

  const issues = validateDatatypeSubElementConstraints({
    node, elements, dtRoot, targetSd, profileUrl, instancePath,
    normalizedPath, rootResourceType, checkedUnsliced, branchUnsliced,
  });

  const projectedNode = copyNumberSources(node, { resourceType: dtRoot, ...node }) as JsonRecord;
  const unshadowedSlicingPaths = collectUnshadowedDatatypeSlicingPaths(
    elements, dtRoot, normalizedPath, checkedSliced, branchSliced,
  );
  if (unshadowedSlicingPaths.size > 0) {
    for (const issue of await state.input.validateSlicing(projectedNode, targetSd, unshadowedSlicingPaths)) {
      issues.push(rebaseDatatypeProfileIssue(issue, dtRoot, instancePath, rootResourceType, profileUrl));
    }
  }

  const skipConstraints = buildDatatypeSkipConstraints(elements, dtRoot, targetSd.type, normalizedPath, checkedUnsliced);
  if (hasUncheckedDatatypeConstraints(elements, skipConstraints)) {
    const outerRoot = state.input.resource;
    const focusRes = focusResourceOf(outerRoot, instancePath) ?? outerRoot;
    const rawIssues = await state.input.validateConstraints({
      projectedNode, datatypeRoot: dtRoot, datatypeSd: targetSd,
      rootResource: outerRoot, focusResource: focusRes, skipConstraints,
    });
    for (const issue of rawIssues) {
      issues.push(rebaseDatatypeProfileIssue(issue, dtRoot, instancePath, rootResourceType, profileUrl));
    }
  }

  const rootEl = elements[0];
  if (rootEl?.path === dtRoot) {
    const list = branchUnsliced.get(normalizedPath) ?? [];
    list.push(rootEl);
    branchUnsliced.set(normalizedPath, list);
  }

  issues.push(...await traverseComplexDatatypeElements({
    state, containerNode: node, currentSd: targetSd, sdRoot: dtRoot,
    instanceBasePath: instancePath, normalizedBasePath: normalizedPath,
    depth, visited, checkedUnsliced: branchUnsliced, checkedSliced: branchSliced,
  }));
  return issues;
}

// ============================================================================
// Types
// ============================================================================

export interface ReferenceValidationContext {
  resource: unknown;
  fhirClient?: FhirClientLike;
  fhirVersion?: 'R4' | 'R5' | 'R6';
  settings?: ValidationSettings;
  resourceFetcher?: ReferenceResourceFetcher;
  /** Bundle whose entry is being validated; scopes where relative references may resolve. */
  enclosingBundle?: Record<string, unknown>;
}

function enclosingBundleType(context: ReferenceValidationContext): string | undefined {
  const bundle = context.enclosingBundle;
  // A Bundle validated at the root is its own enclosingBundle, not an entry of it.
  if (!bundle || bundle === context.resource) return undefined;
  return typeof bundle.type === 'string' ? bundle.type : undefined;
}

// ============================================================================
// Reference Executor
// ============================================================================

export class ReferenceExecutor {
  private referenceValidator: ReferenceValidator;

  constructor() {
    this.referenceValidator = new ReferenceValidator();
  }

  /**
   * Validate references in a resource
   */
  async validate(
    context: ReferenceValidationContext
  ): Promise<ValidationIssue[]> {
    try {
      const { resource, fhirClient, fhirVersion, settings } = context;
      const resourceType = resourceTypeOf(resource);

      logger.debug(`[ReferenceExecutor] Validating references for ${resourceType}...`);

      // Delegate to reference validator's internal method (returns ValidationIssue[])
      const bundleType = enclosingBundleType(context);
      const issues = await this.referenceValidator.validateInternal(
        resource,
        resourceType,
        fhirClient,
        fhirVersion,
        settings,
        context.resourceFetcher,
        ...(bundleType !== undefined ? [{ enclosingBundleType: bundleType }] : []),
      );

      // Add contained-reference validation (#id refs must resolve within contained[])
      // This catches the ref-1 invariant: SHALL have a contained resource if a
      // local reference is provided.
      const containedIssues = this.referenceValidator.validateContainedReferencesSync(resource);
      issues.push(...containedIssues);

      return issues;

    } catch {
      logger.error('[ReferenceExecutor] Validation failed');
      return [createExecutorFailureIssue('reference', 'Reference')];
    }
  }
}

// ============================================================================
// Types
// ============================================================================

export interface InvariantValidationContext {
  resource: unknown;
  structureDef: StructureDefinition;
  profileUrl: string;
  existingIssues?: ValidationIssue[];
  forPublication?: boolean;
}

// ============================================================================
// Invariant Executor
// ============================================================================

export class InvariantExecutor {
  constructor(private readonly supportingResources?: SupportingResourceRegistry) {
    // ConstraintValidator has been fundamentally relocated to ProfileExecutor
    // to strictly categorize FHIRPath base rules to the 'profile' bucket (HAPI parity)
  }

  /**
   * Validate invariant rules
   * Note: Standard FHIRPath invariants are now evaluated in the profile aspect.
   */
  async validate(
    context: InvariantValidationContext
  ): Promise<ValidationIssue[]> {
    const issues: ValidationIssue[] = [];

    try {
      const { resource, profileUrl, existingIssues = [], forPublication } = context;
      
      logger.debug('[InvariantExecutor] Validating invariant aspect', {
        resourceType: resourceTypeOf(resource),
        ...profileCanonicalMetadata(profileUrl),
      });

      // Resource-specific hand-coded constraint validators (obs-3/6/7, ait-1/2, cmp-1/2, etc.)
      // These replace FHIRPath evaluation for well-known constraints with more specific error codes.
      const lookupSupporting = this.supportingResources
        ? (rt: string, url: string) => this.supportingResources!.get(rt, url)
        : undefined;
      const resourceIssues = resourceSpecificConstraintsValidator.validate(
        resource,
        existingIssues,
        profileUrl,
        { forPublication, lookupSupporting },
      );
      issues.push(...resourceIssues);

      // DomainResource contained rules (dom-2/dom-3, local reference resolution)
      // and the version-independent universal constraints.
      issues.push(...containedResourceValidator.validate(resource));
      // Reference syntax and ref-1 require the reference executor's enclosing context.
      issues.push(...universalConstraintsValidator.validateElementConstraints(resource));

      return issues;

    } catch {
      logger.error('[InvariantExecutor] Validation failed');
      // Labelled like everything else this executor emits, so a failure lands
      // in the bucket a reader is already filtering.
      return [createExecutorFailureIssue('structural', 'Invariant')];
    }
  }
}
