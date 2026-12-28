import type { ValidationIssue, EngineValidationSettings as ValidationSettings } from '@records-fhir/validation-types';
import type { ProfileCache } from '../cache/profile-cache.js';
import { createValidationSourceContext } from './batch-validator.js';
import { buildBundleDocumentContextIssues, validateBundleCompositionTargets, withoutSupersededSliceMinimums, type BundleDocumentContextChildResult } from './bundle-document-context.js';
import { createBundleEntryDiscriminatedProfileResolver, getBundleEntryAlternativeProfiles, getBundleEntryRequiredProfile } from './bundle-entry-slice-definitions.js';
import { matchCodeInferredProfile, type CodeInferredProfileMatch } from './code-inferred-profiles.js';
import { resolveContextQuestionnaire } from './context-questionnaire-resolution.js';
import { CustomRuleExecutor, InvariantExecutor, MetadataExecutor, ProfileExecutor, ReferenceExecutor, StructuralExecutor, TerminologyExecutor } from './executors/index.js';
import { getImplementationGuideGlobalProfile, getImplementationGuideGlobalProfiles, type SupportingResourceRegistry } from './implementation-guide-conformance.js';
import { collectUnresolvedDeclaredProfileWarnings, combineReferenceResolvers, createBundleEntryValidationFailureIssue, createBundleReferenceResolver, mapBundleEntryIssues, type BundleCanonicalResolver, type BundleReferenceIndexCache } from './multi-aspect-bundle-entry-validation.js';
import { annotateIssueCausalEvidence, issueCausalBasis } from './multi-aspect-target-profile-conformance.js';
import { applyCodeInferredProfileAttribution, createCodeInferredProfileSignpostIssue, isBaseResourceStructureDefinition, mandatedProfileAdditions, mandatedProfileBeside, shouldRunCustomRules, shouldValidateBestPractices, shouldValidateBundleEntryResources } from './multi-aspect-validation-session.js';
import { createProfileFallbackIssue, createProfileResourceTypeMismatchIssue, isFhirResource, loadProfileForValidation, loadProfileOrBase, loadProfileWithSnapshot, type FhirClientLike, type FhirResource } from './profile-loader-utils.js';
import type { QuestionnaireContextRegistry } from './questionnaire-context-registry.js';
import type { SnapshotGenerator } from './snapshot-generator.js';
import type { StructureDefinitionLoader } from './structure-definition-loader.js';
import type { StructureDefinition } from './structure-definition-types.js';
import { carryPatientNarrativeOrigins, reconcilePatientNarrativeIssues, recordPatientNarrativeOrigins } from './validation-issue-dedupe-rule-predicates.js';
import { runAllAspectValidations, type SingleResourceConformanceInput, type SingleResourceProfileConformance } from './validation-orchestrator.js';
import { aggregateRemoteCodeSystemBudgetIssues, applyDeclaredProfileAttribution, createValidationErrorIssue, dedupeIssues, dedupeResourceTreeIssues, getDeclaredProfiles, getPrimaryDeclaredProfile, resolveDeclaredProfileSubstitution, suppressRedundantBindingWarnings, validateSingleEntryAlternativeProfiles } from './validation-utils.js';
import type { CustomRuleSelectedRelease } from '../custom-rules/applicability.js';
import { logger } from '../logger.js';
import { applyResourcePinToCanonical } from '../package/canonical-pin-context.js';
import type { ProfileSourceContext } from '../persistence/index.js';
import { createReferenceResourceFetcher, type ReferenceResourceFetcher } from '../reference/reference-resource-fetcher.js';
import { profileCanonicalMetadata, validationFailureMetadata } from '../utils/sensitive-logging-metadata.js';
import type { ValidationPackPolicyConfig } from '../validation-pack/validation-pack-routing.js';
import { BestPracticeValidator, validateBestPractices } from '../validators/best-practice-validator.js';
import type { TerminologyResourceValidator } from '../validators/codesystem-resource-validator.js';
import { isLogicalModelStructureDefinition, validateLogicalModel } from '../validators/logical-model-validator.js';
import { withQuestionnaireLookup } from '../validators/questionnaire-derivation-validator.js';
import type { LaunchContextMap } from '../validators/questionnaire-sdc-expressions.js';
import type { ReferenceResolver } from '../validators/slicing-validator.js';
import { universalConstraintsValidator } from '../validators/universal-constraints-validator.js';
import type { ValueSetValidator } from '../validators/valueset-validator.js';

export async function checkRecordsValidatorAvailability(
  sdLoader: StructureDefinitionLoader,
): Promise<boolean> {
  try {
    await sdLoader.waitForInitialization();

    const hasBaseProfiles = await sdLoader.hasBaseProfiles();
    if (hasBaseProfiles) {
      logger.info('[RecordsValidator] ✅ Validator is available and ready');
    } else if (sdLoader.isLazyPackageLookupEnabled?.()) {
      logger.debug('[RecordsValidator] Lazy package lookup enabled; base profiles resolve on demand');
    } else {
      logger.info('[RecordsValidator] ⚠️  Validator not available - base profiles not loaded');
    }

    return hasBaseProfiles;
  } catch (error) {
    logger.warn('[RecordsValidator] Error during initialization', validationFailureMetadata(error));
    return false;
  }
}

export interface SingleResourceValidationInput {
  resource: FhirResource;
  profileUrl: string;
  fhirVersion: 'R4' | 'R5' | 'R6';
  selectedRelease?: CustomRuleSelectedRelease | null;
  structureDef: StructureDefinition;
  strictMode: boolean;
  settings?: ValidationSettings;
  fhirClient?: FhirClientLike;
  resourceFetcher?: ReferenceResourceFetcher;
  profileFallbackIssue?: ValidationIssue | null;
  codeInferredProfile?: CodeInferredProfileMatch | null;
  contextQuestionnaire?: unknown;
  referenceResolver?: ReferenceResolver | null;
  enclosingBundle?: Record<string, unknown>;
  launchContext?: LaunchContextMap;
  conformance?: SingleResourceProfileConformance;
  organizationId?: number;
  serverId?: number;
}

export interface SingleResourceValidationDeps {
  structuralExecutor: StructuralExecutor;
  profileExecutor: ProfileExecutor;
  terminologyExecutor: TerminologyExecutor;
  invariantExecutor: InvariantExecutor;
  customRuleExecutor: CustomRuleExecutor;
  metadataExecutor: MetadataExecutor;
  referenceExecutor: ReferenceExecutor;
  bestPracticeValidator: BestPracticeValidator;
  terminologyResourceValidator: TerminologyResourceValidator;
  validateBundleEntriesIfNeeded(resource: FhirResource, fhirVersion: 'R4' | 'R5' | 'R6'): Promise<ValidationIssue[]>;
}

export async function collectSingleResourceValidationIssues(
  input: SingleResourceValidationInput,
  deps: SingleResourceValidationDeps,
): Promise<ValidationIssue[]> {
  const aspectIssues = await runAllAspectValidations(
    {
      resource: input.resource,
      resourceType: input.resource.resourceType,
      profileUrl: input.profileUrl,
      fhirVersion: input.fhirVersion,
      selectedRelease: input.selectedRelease,
      profileResolutionFallback: Boolean(input.profileFallbackIssue),
      structureDef: input.structureDef,
      strictMode: input.strictMode,
      settings: input.settings,
      fhirClient: input.fhirClient,
      resourceFetcher: input.resourceFetcher,
      contextQuestionnaire: input.contextQuestionnaire,
      referenceResolver: input.referenceResolver,
      enclosingBundle: input.enclosingBundle,
      launchContext: input.launchContext,
      conformance: input.conformance,
      organizationId: input.organizationId,
      serverId: input.serverId,
    },
    deps.structuralExecutor,
    deps.profileExecutor,
    deps.terminologyExecutor,
    deps.invariantExecutor,
    deps.customRuleExecutor,
    deps.metadataExecutor,
    deps.referenceExecutor,
    deps.terminologyResourceValidator,
  );
  const attributedAspectIssues = attributeSubstitutedProfileIssues(aspectIssues, input);

  // ele-1 is registered in invariant-registry.ts as owned by
  // universal-constraints-validator.ts, and the FHIRPath plan builders skip it
  // on that basis. The owner was only wired into the multi-aspect path, so on
  // this path — the one validate() takes — nobody evaluated ele-1 at all.
  // Only the element half is wired in: the reference aspect above already
  // reports ref-1 and the reference-format rules, so the ref-1 half of
  // universalConstraintsValidator.validate() would double-report them.
  const universalConstraintIssues = universalConstraintsValidator.validateElementConstraints(
    input.resource,
  );

  const bestPracticeIssues = validateBestPractices(deps.bestPracticeValidator, {
    resource: input.resource,
    resourceType: input.resource.resourceType,
    profileUrl: input.profileUrl,
  }, input.settings);

  const bundleEntryIssues = shouldValidateBundleEntryResources(input.settings)
    ? await deps.validateBundleEntriesIfNeeded(input.resource, input.fhirVersion)
    : [];

  const combined = carryPatientNarrativeOrigins([aspectIssues, bundleEntryIssues], [
    ...(input.profileFallbackIssue ? [input.profileFallbackIssue] : []),
    ...attributedAspectIssues,
    ...universalConstraintIssues,
    ...bestPracticeIssues,
    ...bundleEntryIssues,
  ]);
  recordPatientNarrativeOrigins(combined, { generated: bestPracticeIssues });
  return carryPatientNarrativeOrigins([combined], aggregateRemoteCodeSystemBudgetIssues(
    suppressRedundantBindingWarnings(dedupeIssues(combined)),
  ));
}

/**
 * Constraint failures produced by a silently substituted profile SD must not
 * read as base-spec claims. Code-inferred substitutions relabel to the profile
 * aspect and lead with the HL7-style signpost naming the profile and the
 * triggering code; declared meta.profile substitutions relabel only the
 * provably profile-tightened findings and need no signpost — the user declared
 * the profile. A fallback issue means the base SD validated after all, so the
 * declared profile must not claim those findings.
 */
function attributeSubstitutedProfileIssues(
  aspectIssues: ValidationIssue[],
  input: SingleResourceValidationInput,
): ValidationIssue[] {
  const profileAspectEnabled = input.settings?.aspects?.profile?.enabled !== false;
  if (!profileAspectEnabled) return aspectIssues;
  if (input.codeInferredProfile) {
    return [
      createCodeInferredProfileSignpostIssue(input.codeInferredProfile),
      ...applyCodeInferredProfileAttribution(aspectIssues, input.codeInferredProfile),
    ];
  }
  if (input.profileFallbackIssue) return aspectIssues;
  const declaredProfileUrl = resolveDeclaredProfileSubstitution(input.resource, input.profileUrl);
  return declaredProfileUrl
    ? applyDeclaredProfileAttribution(aspectIssues, declaredProfileUrl, input.structureDef)
    : aspectIssues;
}

export {
  shouldRunCustomRules,
  shouldValidateBestPractices,
  shouldValidateBundleEntryResources,
};

export type { FhirClientLike } from './profile-loader-utils.js';

export interface SingleResourceProfilePreparationInput {
  resource: FhirResource;
  explicitProfileUrl?: string;
  fhirVersion: 'R4' | 'R5' | 'R6';
  settings?: ValidationSettings;
  fhirClient?: FhirClientLike;
  profileSourceContext: ProfileSourceContext;
  bundleCanonicalResolver?: BundleCanonicalResolver | null;
}

export interface SingleResourceProfilePreparationDependencies {
  sdLoader: StructureDefinitionLoader;
  profileCache?: ProfileCache;
  snapshotGenerator: SnapshotGenerator;
  questionnaireRegistry?: QuestionnaireContextRegistry;
}

export interface SingleResourceProfilePreparationResult {
  declaredProfileUrl: string;
  structureDef: StructureDefinition | null;
  profileFallbackIssue: ValidationIssue | null;
  profileLoadIssue?: ValidationIssue;
  /** Set when the profile was selected from Observation.code, not by the caller or resource. */
  codeInferredProfile: CodeInferredProfileMatch | null;
  contextQuestionnaire?: Record<string, unknown>;
}

export async function prepareSingleResourceProfile(
  input: SingleResourceProfilePreparationInput,
  dependencies: SingleResourceProfilePreparationDependencies,
): Promise<SingleResourceProfilePreparationResult> {
  const {
    resource,
    explicitProfileUrl,
    fhirVersion,
    settings,
    fhirClient,
    profileSourceContext,
    bundleCanonicalResolver,
  } = input;
  const {
    sdLoader,
    profileCache,
    snapshotGenerator,
    questionnaireRegistry,
  } = dependencies;

  sdLoader.setProfileResolutionContext(profileSourceContext, settings);
  const explicitOrDeclaredProfileUrl = explicitProfileUrl ?? getPrimaryDeclaredProfile(resource);
  const codeInferredProfile = explicitOrDeclaredProfileUrl
    ? null
    : matchCodeInferredProfile(resource);
  const declaredProfileUrl =
    explicitOrDeclaredProfileUrl
    ?? codeInferredProfile?.profileUrl
    ?? `http://hl7.org/fhir/StructureDefinition/${resource.resourceType}`;

  logger.debug('[RecordsValidator] Validating resource against profile', {
    resourceType: resource.resourceType,
    ...profileCanonicalMetadata(declaredProfileUrl),
  });

  // Resolution may be redirected to the version the resource's own IG pins;
  // reporting keeps the canonical exactly as the resource declared it.
  // Loader doubles without package sources simply resolve unpinned.
  const resolutionProfileUrl = await applyResourcePinToCanonical(
    sdLoader.getPackageSources?.() ?? [],
    resource,
    declaredProfileUrl,
    fhirVersion,
  );

  const loadResult = await loadProfileOrBase(
    sdLoader,
    snapshotGenerator,
    resolutionProfileUrl,
    resource.resourceType,
    fhirVersion,
    profileCache,
    fhirClient,
    profileSourceContext,
    settings,
  );
  const isLogicalModel = isLogicalModelStructureDefinition(loadResult.structureDef);
  const profileFallbackIssue = isLogicalModel
    ? null
    : loadResult.incompatibleProfileType
      ? createProfileResourceTypeMismatchIssue(
        declaredProfileUrl,
        resource.resourceType,
        loadResult.incompatibleProfileType,
        loadResult.usedBaseFallback,
      )
      : loadResult.usedBaseFallback
        ? createProfileFallbackIssue(declaredProfileUrl, resource.resourceType, sdLoader)
        : null;
  if (!loadResult.structureDef) {
    return {
      declaredProfileUrl,
      structureDef: null,
      profileFallbackIssue,
      ...(loadResult.baseLoadIssue ? { profileLoadIssue: loadResult.baseLoadIssue } : {}),
      codeInferredProfile: profileFallbackIssue ? null : codeInferredProfile,
    };
  }
  const contextQuestionnaire = resource.resourceType === 'QuestionnaireResponse'
    ? await resolveContextQuestionnaire(
      resource,
      questionnaireRegistry,
      profileSourceContext,
      bundleCanonicalResolver,
    )
    : undefined;

  return {
    declaredProfileUrl,
    structureDef: loadResult.structureDef,
    profileFallbackIssue,
    ...(loadResult.baseLoadIssue ? { profileLoadIssue: loadResult.baseLoadIssue } : {}),
    // A fallback means validation ran against the base SD after all, so the
    // inferred profile must not claim the resulting findings.
    codeInferredProfile: profileFallbackIssue ? null : codeInferredProfile,
    contextQuestionnaire,
  };
}

/**
 * Resolves profile URLs targeted by HL7 `-bundle` validation rules (e.g.
 * `Patient:0`, `*:0`, or `Patient`) for each Bundle entry.
 */

export interface BundleValidationRule {
  rule: string;
  profile: string;
}

export function resolveBundleEntryRuleProfiles(
  entries: ReadonlyArray<unknown>,
  entryIndex: number,
  resourceType: string,
  rules: ReadonlyArray<BundleValidationRule> | undefined,
): string[] {
  if (!rules?.length || !resourceType) return [];

  let typeOccurrenceIndex = 0;
  for (let i = 0; i < entryIndex; i++) {
    const prev = entries[i];
    if (
      prev
      && typeof prev === 'object'
      && 'resource' in prev
      && (prev as { resource?: { resourceType?: unknown } }).resource?.resourceType === resourceType
    ) {
      typeOccurrenceIndex++;
    }
  }

  const profiles = new Set<string>();
  for (const entryRule of rules) {
    const rule = entryRule?.rule?.trim();
    const profile = entryRule?.profile?.trim();
    if (!rule || !profile) continue;

    const colonIndex = rule.indexOf(':');
    if (colonIndex >= 0) {
      const targetType = rule.slice(0, colonIndex).trim();
      const targetIndexStr = rule.slice(colonIndex + 1).trim();
      if (!/^\d+$/.test(targetIndexStr)) continue;
      const targetIndex = Number.parseInt(targetIndexStr, 10);
      if (
        (targetType === '*' && entryIndex === targetIndex)
        || (targetType === resourceType && typeOccurrenceIndex === targetIndex)
      ) {
        profiles.add(profile);
      }
      continue;
    }

    if (rule === '*' || rule === resourceType) {
      profiles.add(profile);
    }
  }

  return [...profiles];
}

export interface RecordsSingleResourceValidationInput {
  resource: unknown;
  profileUrl?: string;
  fhirVersion: 'R4' | 'R5' | 'R6';
  selectedRelease?: CustomRuleSelectedRelease | null;
  settings?: ValidationSettings;
  fhirClient?: FhirClientLike;
  referenceResourceFetcher?: ReferenceResourceFetcher;
  referenceResolver?: ReferenceResolver | null;
  bundleCanonicalResolver?: BundleCanonicalResolver | null;
  bundleReferenceIndexCache?: BundleReferenceIndexCache;
  enclosingBundle?: Record<string, unknown>;
  containingResource?: Record<string, unknown>;
  launchContext?: LaunchContextMap;
  bundleRules?: ReadonlyArray<BundleValidationRule>;
  organizationId?: number;
  serverId?: number;
}

export interface RecordsSingleResourceValidationContext {
  /** Settings-driven severities, applied before the final deduplication. */
  governIssues?: (issues: ValidationIssue[]) => ValidationIssue[];
  /** Set on recursive child passes so full governance runs once at the outer boundary. */
  skipGovernance?: boolean;
  sdLoader: StructureDefinitionLoader;
  profileCache: ProfileCache;
  snapshotGenerator: SnapshotGenerator;
  structuralExecutor: StructuralExecutor;
  profileExecutor: ProfileExecutor;
  terminologyExecutor: TerminologyExecutor;
  invariantExecutor: InvariantExecutor;
  customRuleExecutor: CustomRuleExecutor;
  metadataExecutor: MetadataExecutor;
  referenceExecutor: ReferenceExecutor;
  bestPracticeValidator: BestPracticeValidator;
  terminologyResourceValidator: TerminologyResourceValidator;
  valuesetValidator?: ValueSetValidator;
  questionnaireRegistry?: QuestionnaireContextRegistry;
  supportingResources?: SupportingResourceRegistry;
  /** Set on secondary profile passes so global/mandated profiles cannot mutually recurse. */
  skipMandatedProfiles?: boolean;
  strictMode: boolean;
  validationPackPolicy?: ValidationPackPolicyConfig;
  onStructureDef?: (sd: StructureDefinition | undefined) => void;
  createProfileConformance?(input: SingleResourceConformanceInput): SingleResourceProfileConformance;
  validateBundleEntriesIfNeeded(
    resource: FhirResource,
    fhirVersion: 'R4' | 'R5' | 'R6',
  ): Promise<ValidationIssue[]>;
  validateContainedResourcesIfNeeded(resource: FhirResource): Promise<ValidationIssue[]>;
  validateParametersResourcesIfNeeded(resource: FhirResource, structureDef?: StructureDefinition): Promise<ValidationIssue[]>;
  validateAgainstProfile(
    resource: FhirResource,
    profileUrl: string,
    fhirVersion: 'R4' | 'R5' | 'R6',
  ): Promise<ValidationIssue[]>;
}

export async function executeRecordsResourceValidation(
  input: RecordsSingleResourceValidationInput,
  context: RecordsSingleResourceValidationContext,
  startedAt: number,
): Promise<ValidationIssue[]> {
  const {
    resource,
    profileUrl,
    fhirVersion,
    settings,
    fhirClient,
    referenceResolver,
    bundleCanonicalResolver,
    organizationId,
    serverId,
  } = input;
  const profileSourceContext = createValidationSourceContext({ organizationId, serverId, fhirVersion, settings });
  if (!isFhirResource(resource)) {
    if (profileUrl) {
      context.sdLoader.setProfileResolutionContext(profileSourceContext, settings);
      const logicalCandidate = await loadProfileForValidation(
        context.sdLoader,
        context.snapshotGenerator,
        profileUrl,
        fhirVersion,
        context.profileCache,
        fhirClient,
        profileSourceContext,
        settings,
      ).catch(() => null);
      if (isLogicalModelStructureDefinition(logicalCandidate)) {
        context.onStructureDef?.(logicalCandidate);
        const result = await validateLogicalModel(resource, logicalCandidate, {
          fhirVersion,
          profileUrl,
          sdLoader: context.sdLoader,
          snapshotGenerator: context.snapshotGenerator,
          valuesetValidator: context.valuesetValidator,
          supportingResources: context.supportingResources,
        });
        return result.issues;
      }
    }
    return [createValidationErrorIssue(
      'structural',
      'missing-resourcetype',
      'Resource is missing resourceType field',
    )];
  }
  // Batch validation and bundle-entry recursion already resolve `#id` and
  // bundle-local references. A top-level single resource must not be the one
  // path where a resolve() discriminator counts its own contained targets as
  // unresolvable and the slicing goes unverified.
  const enclosingBundle = resource.resourceType === 'Bundle' ? resource : input.enclosingBundle;
  const localReferenceResolver = createBundleReferenceResolver(enclosingBundle, input.containingResource ?? resource, input.bundleReferenceIndexCache);
  const effectiveReferenceResolver = combineReferenceResolvers(localReferenceResolver, referenceResolver);
  const {
    declaredProfileUrl,
    structureDef,
    profileFallbackIssue,
    profileLoadIssue,
    codeInferredProfile,
    contextQuestionnaire,
  } = await prepareSingleResourceProfile(
    {
      resource,
      explicitProfileUrl: profileUrl,
      fhirVersion,
      settings,
      fhirClient,
      profileSourceContext,
      bundleCanonicalResolver,
    },
    {
      sdLoader: context.sdLoader,
      profileCache: context.profileCache,
      snapshotGenerator: context.snapshotGenerator,
      questionnaireRegistry: context.questionnaireRegistry,
    },
  );
  context.onStructureDef?.(structureDef ?? undefined);

  if (isLogicalModelStructureDefinition(structureDef)) {
    const result = await validateLogicalModel(resource, structureDef, {
      fhirVersion,
      profileUrl: declaredProfileUrl,
      sdLoader: context.sdLoader,
      snapshotGenerator: context.snapshotGenerator,
      valuesetValidator: context.valuesetValidator,
      supportingResources: context.supportingResources,
    });
    return result.issues;
  }

  if (!structureDef) {
    return [createValidationErrorIssue(
      'profile',
      'profile-not-found',
      `Profile ${declaredProfileUrl} not found and base StructureDefinition for ${resource.resourceType} could not be loaded`,
      { profile: declaredProfileUrl },
      'meta.profile',
    ),
    ...(profileFallbackIssue ? [profileFallbackIssue] : []),
    ...(profileLoadIssue ? [profileLoadIssue] : []),
    ];
  }

  const conformance = context.createProfileConformance?.({
    resource, structureDef, fhirVersion, settings, organizationId, serverId,
    referenceResolver: effectiveReferenceResolver, localReferenceResolver, enclosingBundle,
    containingResource: input.containingResource ?? resource,
  });
  let issues = await withQuestionnaireLookup(
    url => context.questionnaireRegistry?.get(url),
    () => collectSingleResourceValidationIssues(
      {
        resource,
        profileUrl: declaredProfileUrl,
        fhirVersion,
        selectedRelease: input.selectedRelease,
        structureDef,
        strictMode: context.strictMode,
        settings,
        fhirClient,
        resourceFetcher: input.referenceResourceFetcher ?? createReferenceResourceFetcher(fhirClient),
        profileFallbackIssue,
        codeInferredProfile,
        contextQuestionnaire,
        referenceResolver: effectiveReferenceResolver,
        enclosingBundle,
        launchContext: input.launchContext,
        conformance,
        organizationId,
        serverId,
      },
      {
        structuralExecutor: context.structuralExecutor,
        profileExecutor: context.profileExecutor,
        terminologyExecutor: context.terminologyExecutor,
        invariantExecutor: context.invariantExecutor,
        customRuleExecutor: context.customRuleExecutor,
        metadataExecutor: context.metadataExecutor,
        referenceExecutor: context.referenceExecutor,
        bestPracticeValidator: context.bestPracticeValidator,
        terminologyResourceValidator: context.terminologyResourceValidator,
        validateBundleEntriesIfNeeded: context.validateBundleEntriesIfNeeded,
      },
    ),
  );
  return finalizeSingleResourceIssues({
    resource, declaredProfileUrl, explicitProfileUrl: profileUrl,
    fhirVersion,
    structureDef,
    settings,
    issues,
    profileLoadIssue,
    context,
    startedAt,
  });
}

async function finalizeSingleResourceIssues(params: {
  resource: FhirResource;
  declaredProfileUrl: string;
  explicitProfileUrl?: string;
  fhirVersion: 'R4' | 'R5' | 'R6';
  structureDef: StructureDefinition;
  settings: RecordsSingleResourceValidationInput['settings'];
  issues: ValidationIssue[];
  profileLoadIssue?: ValidationIssue;
  context: RecordsSingleResourceValidationContext;
  startedAt: number;
}): Promise<ValidationIssue[]> {
  const {
    resource,
    declaredProfileUrl,
    explicitProfileUrl,
    fhirVersion,
    structureDef,
    settings,
    profileLoadIssue,
    context,
    startedAt,
  } = params;
  let issues = params.issues;
  if (profileLoadIssue) issues.push(profileLoadIssue);
  if (explicitProfileUrl) {
    issues.push(...await collectUnresolvedDeclaredProfileWarnings({
      resource, explicitProfileUrl, fhirVersion, sdLoader: context.sdLoader,
    }));
  }
  issues.push(...await context.validateContainedResourcesIfNeeded(resource));
  issues.push(...await context.validateParametersResourcesIfNeeded(resource, structureDef));
  issues.push(...await collectMandatedProfileIssues(
    resource, declaredProfileUrl, structureDef, fhirVersion, issues, context,
  ));
  if (resource.resourceType === 'Bundle') {
    // Nested Bundle consequences must not replace this Bundle's own slice minimum.
    issues = carryPatientNarrativeOrigins([issues], withoutSupersededSliceMinimums(
      issues, issues.filter(issue => issue.path === 'Bundle'),
    ));
  }
  // Contained resources are validated recursively after the parent issue
  // collection has already been deduplicated. Run the same canonical
  // deduplication once more at the complete-resource boundary so an issue
  // reported through both paths is returned exactly once.
  const governed = carryPatientNarrativeOrigins([issues], context.governIssues ? context.governIssues(issues) : issues);
  issues = dedupeResourceTreeIssues(reconcilePatientNarrativeIssues(governed, structureDef, fhirVersion));

  const validationTime = Date.now() - startedAt;
  logger.debug(
    `[RecordsValidator] Validated ${resource.resourceType} in ${validationTime}ms `
    + `(${issues.length} issues - extensions, slicing, bindings, constraints checked)`,
  );

  return carryPatientNarrativeOrigins(
    [issues],
    annotateIssueCausalEvidence(issues, issueCausalBasis(resource, structureDef, fhirVersion, settings)),
  );
}

export function finalizeGovernedResourceIssues(
  rawIssues: ValidationIssue[],
  governedIssues: ValidationIssue[],
  structureDef: StructureDefinition | undefined,
  fhirVersion: 'R4' | 'R5' | 'R6',
): ValidationIssue[] {
  return dedupeResourceTreeIssues(reconcilePatientNarrativeIssues(
    carryPatientNarrativeOrigins([rawIssues], governedIssues),
    structureDef,
    fhirVersion,
  ));
}

async function collectMandatedProfileIssues(
  resource: FhirResource,
  declaredProfileUrl: string,
  appliedStructureDef: StructureDefinition,
  fhirVersion: 'R4' | 'R5' | 'R6',
  alreadyReported: ValidationIssue[],
  context: RecordsSingleResourceValidationContext,
): Promise<ValidationIssue[]> {
  if (context.skipMandatedProfiles) return [];
  const appliedBase = declaredProfileUrl.split('|')[0];
  const besideUrls: string[] = [];
  const seen = new Set<string>([appliedBase]);
  const addCandidate = (url: string | null | undefined): void => {
    if (!url) return;
    const base = url.split('|')[0];
    if (seen.has(base)) return;
    seen.add(base);
    besideUrls.push(url);
  };
  addCandidate(mandatedProfileBeside(resource, declaredProfileUrl));
  for (const globalProfile of getImplementationGuideGlobalProfiles(resource.resourceType, context.supportingResources)) {
    addCandidate(globalProfile);
  }
  if (besideUrls.length === 0) return [];
  const includeTerminologyBindings = isBaseResourceStructureDefinition(appliedStructureDef, resource.resourceType);
  const options = includeTerminologyBindings ? { includeTerminologyBindings: true } : undefined;
  const reported = [...alreadyReported];
  const additions: ValidationIssue[] = [];
  for (const besideUrl of besideUrls) {
    const mandatedIssues = await context.validateAgainstProfile(resource, besideUrl, fhirVersion);
    const added = mandatedProfileAdditions(reported, mandatedIssues, besideUrl, options);
    reported.push(...added);
    additions.push(...added);
  }
  return additions;
}

export interface BundleEntryValidationDeps {
  sdLoader: StructureDefinitionLoader;
  profileCache: ProfileCache;
  snapshotGenerator: SnapshotGenerator;
  maxDepth: number;
  bundleProfileUrl?: string;
  bundleRules?: ReadonlyArray<BundleValidationRule>;
  supportingResources?: SupportingResourceRegistry;
  governChildIssues?: (issues: ValidationIssue[]) => ValidationIssue[];
  structuralExecutor: {
    validateResourceIdAndArrays(resource: FhirResource, contextQuestionnaire?: unknown,
      options?: { enclosingBundle?: Record<string, unknown> }): ValidationIssue[];
  };
  validateResource(
    resource: FhirResource,
    profileUrl: string | undefined,
    fhirVersion: 'R4' | 'R5' | 'R6',
    skipEmbeddedValidation?: boolean,
  ): Promise<ValidationIssue[]>;
  validateNestedBundleEntries(
    bundle: FhirResource,
    fhirVersion: 'R4' | 'R5' | 'R6',
    recursionDepth: number,
  ): Promise<ValidationIssue[]>;
}

export async function validateBundleEntryResources(
  bundle: FhirResource,
  fhirVersion: 'R4' | 'R5' | 'R6',
  recursionDepth: number,
  deps: BundleEntryValidationDeps,
): Promise<ValidationIssue[]> {
  const out: ValidationIssue[] = [];
  const originSources: ValidationIssue[][] = [];
  const childResults: BundleDocumentContextChildResult[] = [];
  const entries = Array.isArray(bundle.entry) ? bundle.entry : [];
  if (entries.length === 0) return out;

  const bundleProfileUrl = deps.bundleProfileUrl
    ?? getDeclaredProfile(bundle)
    ?? 'http://hl7.org/fhir/StructureDefinition/Bundle';
  const bundleStructureDef = await loadProfileWithSnapshot(
    deps.sdLoader, deps.profileCache, deps.snapshotGenerator, bundleProfileUrl, fhirVersion,
  ) ?? undefined;
  const resolveDiscriminatedSliceProfile = await createBundleEntryDiscriminatedProfileResolver(
    bundleStructureDef,
    url => (bundleStructureDef && typeof deps.sdLoader.loadReferencedProfile === 'function'
      ? deps.sdLoader.loadReferencedProfile(url, bundleStructureDef, fhirVersion)
      : deps.sdLoader.loadProfile(url, fhirVersion)),
  );
  const pinSliceProfile = async (url: string | undefined): Promise<string | undefined> => {
    if (!url || !bundleStructureDef || typeof deps.sdLoader.referencedProfileUrl !== 'function') return url;
    return deps.sdLoader.referencedProfileUrl(url, bundleStructureDef, fhirVersion);
  };

  for (let i = 0; i < entries.length; i++) {
    const entry = asRecord(entries[i]);
    const entryResource = entry?.resource;
    if (!isFhirResource(entryResource)) continue;

    // Let the nested validator infer profiles so it retains code-inferred provenance.
    const declaredProfile = getDeclaredProfile(entryResource);
    const alternativeProfiles = declaredProfile
      ? []
      : await Promise.all(
          getBundleEntryAlternativeProfiles(entryResource.resourceType, bundleStructureDef).map(async url => (await pinSliceProfile(url)) ?? url),
        );
    let profileUrl = declaredProfile
      || await pinSliceProfile(
        getBundleEntryRequiredProfile({ entryResource, resourceType: entryResource.resourceType }, bundleStructureDef)
        || resolveDiscriminatedSliceProfile?.(entry!, entryResource.resourceType),
      )
      || getImplementationGuideGlobalProfile(entryResource.resourceType, deps.supportingResources)
      || undefined;

    const ruleProfiles = resolveBundleEntryRuleProfiles(entries, i, entryResource.resourceType, deps.bundleRules);
    let entryIssues: ValidationIssue[];
    try {
      entryIssues = await validateEntryResourceProfiles({
        entryResource,
        profileUrl,
        alternativeProfiles,
        ruleProfiles,
        fhirVersion,
        validateResource: deps.validateResource,
        onOriginIssues: origin => originSources.push(origin),
        onSelectedProfile: selected => { profileUrl = selected; },
      });
      entryIssues.push(...deps.structuralExecutor.validateResourceIdAndArrays(entryResource, undefined, { enclosingBundle: bundle }));
      if (entryResource.resourceType === 'Bundle' && recursionDepth + 1 < deps.maxDepth) {
        const nestedIssues = await deps.validateNestedBundleEntries(entryResource, fhirVersion, recursionDepth + 1);
        originSources.push(nestedIssues);
        entryIssues.push(...nestedIssues);
      }
    } catch {
      const failureIssue = createBundleEntryValidationFailureIssue(i, entryResource.resourceType);
      out.push(failureIssue);
      childResults.push({
        index: i,
        entryResource,
        resourceType: entryResource.resourceType,
        issues: [failureIssue],
      });
      continue;
    }

    const mappedIssues = mapBundleEntryIssues(entryIssues, {
      entryIndex: i,
      resourceType: entryResource.resourceType,
      resourceId: typeof entryResource.id === 'string' && entryResource.id
        ? entryResource.id
        : undefined,
    });
    out.push(...mappedIssues.parentIssues);

    childResults.push({
      index: i,
      entryResource,
      resourceType: entryResource.resourceType,
      issues: deps.governChildIssues ? deps.governChildIssues(mappedIssues.childIssues) : mappedIssues.childIssues,
      validatedProfile: profileUrl,
      structureDef: entryResource.resourceType === 'Composition'
        ? await loadProfileWithSnapshot(
          deps.sdLoader,
          deps.profileCache,
          deps.snapshotGenerator,
          profileUrl ?? `http://hl7.org/fhir/StructureDefinition/${entryResource.resourceType}`,
          fhirVersion,
        ) ?? undefined
        : undefined,
    });
  }

  const additional = await validateBundleCompositionTargets(bundle, childResults, async (resource, profile) => {
    if (!isFhirResource(resource)) throw new Error('Bundle target is not a FHIR resource');
    const structureDef = await loadProfileWithSnapshot(
      deps.sdLoader, deps.profileCache, deps.snapshotGenerator, profile, fhirVersion,
    );
    if (structureDef?.type && structureDef.type !== resource.resourceType) {
      return { issues: [], resourceType: structureDef.type };
    }
    const issues = await deps.validateResource(resource, profile, fhirVersion, true);
    return { issues, resourceType: structureDef?.type, value: issues };
  });
  for (const { child, assessment } of additional) {
    originSources.push(assessment.issues);
    out.push(...mapBundleEntryIssues(assessment.issues, {
      entryIndex: child.index, resourceType: child.resourceType,
      resourceId: typeof child.entryResource.id === 'string' ? child.entryResource.id : undefined,
    }).parentIssues);
  }
  out.push(...buildBundleDocumentContextIssues(bundle, childResults, bundleStructureDef));
  return carryPatientNarrativeOrigins(originSources, out);
}

async function validateEntryResourceProfiles(params: {
  entryResource: FhirResource;
  profileUrl: string | undefined;
  alternativeProfiles: string[];
  ruleProfiles: string[];
  fhirVersion: 'R4' | 'R5' | 'R6';
  validateResource: BundleEntryValidationDeps['validateResource'];
  onOriginIssues: (issues: ValidationIssue[]) => void;
  onSelectedProfile: (profileUrl: string | undefined) => void;
}): Promise<ValidationIssue[]> {
  const { entryResource, alternativeProfiles, ruleProfiles, fhirVersion, validateResource, onOriginIssues, onSelectedProfile } = params;
  const entryIssues: ValidationIssue[] = [];
  if (alternativeProfiles.length > 1) {
    const outcome = await validateSingleEntryAlternativeProfiles({
      resourceType: entryResource.resourceType,
      alternativeProfiles,
      validateProfile: p => validateResource(entryResource, p, fhirVersion, false),
    });
    onSelectedProfile(outcome.profileUrl);
    onOriginIssues(outcome.issues);
    entryIssues.push(...outcome.issues);
    for (const extraProfile of ruleProfiles) {
      const extraIssues = await validateResource(entryResource, extraProfile, fhirVersion, true);
      onOriginIssues(extraIssues);
      entryIssues.push(...extraIssues);
    }
    return entryIssues;
  }

  const candidates = [...new Set([params.profileUrl, ...getDeclaredProfiles(entryResource), ...ruleProfiles])];
  const explicitProfiles = candidates.filter((p): p is string => Boolean(p));
  const profiles: Array<string | undefined> = explicitProfiles.length > 0 ? explicitProfiles : [undefined];
  onSelectedProfile(params.profileUrl ?? explicitProfiles[0]);
  for (const [index, profile] of profiles.entries()) {
    const profileIssues = await validateResource(entryResource, profile, fhirVersion, index > 0);
    onOriginIssues(profileIssues);
    entryIssues.push(...profileIssues);
  }
  return entryIssues;
}

function getDeclaredProfile(resource: Record<string, unknown>): string | undefined {
  const meta = asRecord(resource.meta);
  return Array.isArray(meta?.profile)
    ? meta.profile.find((profile): profile is string => typeof profile === 'string')
    : typeof meta?.profile === 'string'
      ? meta.profile
      : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}
