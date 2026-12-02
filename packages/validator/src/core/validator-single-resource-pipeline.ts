import { carryPatientNarrativeOrigins, reconcilePatientNarrativeIssues } from './patient-narrative-issue-reconciliation.js';
import type { StructureDefinition } from './structure-definition-types.js';
import type { ProfileCache } from '../cache/profile-cache.js';
import { logger } from '../logger.js';
import type { ValidationIssue, ValidationSettings } from '@records-fhir/validation-types';
import type { BestPracticeValidator } from '../validators/best-practice-validator.js';
import type { ReferenceResolver } from '../validators/slicing-validator.js';
import type { TerminologyResourceValidator } from '../validators/terminology-resource-validator.js';
import type {
  CustomRuleExecutor,
  InvariantExecutor,
  MetadataExecutor,
  ProfileExecutor,
  ReferenceExecutor,
  StructuralExecutor,
  TerminologyExecutor,
} from './executors/index.js';
import { isFhirResource, type FhirResource } from './fhir-resource.js';
import { mandatedProfileAdditions, mandatedProfileBeside } from './mandated-profile-pass.js';
import { combineReferenceResolvers, createBundleReferenceResolver,
  type BundleCanonicalResolver, type BundleReferenceIndexCache } from './multi-aspect-bundle-reference-resolver.js';
import type { QuestionnaireContextRegistry } from './questionnaire-context-registry.js';
import {
  prepareSingleResourceProfile,
  type FhirClientLike,
} from './single-resource-profile-preparation.js';
import { collectSingleResourceValidationIssues } from './single-resource-validation.js';
import { withoutSupersededSliceMinimums } from './bundle-document-context.js';
import type { SingleResourceConformanceInput, SingleResourceProfileConformance } from './single-resource-profile-conformance.js';
import type { SnapshotGenerator } from './snapshot-generator.js';
import type { StructureDefinitionLoader } from './structure-definition-loader.js';
import { createValidationErrorIssue, dedupeResourceTreeIssues } from './validation-utils.js';
import type { CustomRuleSelectedRelease } from '../custom-rules/applicability.js';
import { createValidationSourceContext } from './validator-terminology-snapshot-context.js';
import type { LaunchContextMap } from '../validators/questionnaire-sdc-expressions.js';
import { annotateIssueCausalEvidence, issueCausalBasis } from './issue-causal-evidence.js';
import type { ValidationPackPolicyConfig } from '../validation-pack/validation-pack-policy.js';

export interface RecordsSingleResourceValidationInput {
  resource: unknown;
  profileUrl?: string;
  fhirVersion: 'R4' | 'R5' | 'R6';
  selectedRelease?: CustomRuleSelectedRelease | null;
  settings?: ValidationSettings;
  fhirClient?: FhirClientLike;
  referenceResolver?: ReferenceResolver | null;
  bundleCanonicalResolver?: BundleCanonicalResolver | null;
  bundleReferenceIndexCache?: BundleReferenceIndexCache;
  enclosingBundle?: Record<string, unknown>;
  containingResource?: Record<string, unknown>;
  launchContext?: LaunchContextMap;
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
  questionnaireRegistry?: QuestionnaireContextRegistry;
  strictMode: boolean;
  validationPackPolicy?: ValidationPackPolicyConfig;
  onStructureDef?: (sd: StructureDefinition | undefined) => void;
  createProfileConformance?(input: SingleResourceConformanceInput): SingleResourceProfileConformance;
  validateBundleEntriesIfNeeded(
    resource: FhirResource,
    fhirVersion: 'R4' | 'R5' | 'R6',
  ): Promise<ValidationIssue[]>;
  validateContainedResourcesIfNeeded(resource: FhirResource): Promise<ValidationIssue[]>;
  validateParametersResourcesIfNeeded(resource: FhirResource): Promise<ValidationIssue[]>;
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
  if (!isFhirResource(resource)) {
    return [createValidationErrorIssue(
      'structural',
      'missing-resourcetype',
      'Resource is missing resourceType field',
    )];
  }
  const profileSourceContext = createValidationSourceContext({ organizationId, serverId, fhirVersion, settings });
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
  let issues = await collectSingleResourceValidationIssues(
    {
      resource,
      profileUrl: declaredProfileUrl,
      fhirVersion,
      selectedRelease: input.selectedRelease,
      structureDef,
      strictMode: context.strictMode,
      settings,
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
  );
  return finalizeSingleResourceIssues({
    resource,
    declaredProfileUrl,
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
    fhirVersion,
    structureDef,
    settings,
    profileLoadIssue,
    context,
    startedAt,
  } = params;
  let issues = params.issues;
  if (profileLoadIssue) issues.push(profileLoadIssue);
  issues.push(...await context.validateContainedResourcesIfNeeded(resource));
  issues.push(...await context.validateParametersResourcesIfNeeded(resource));
  issues.push(...await collectMandatedProfileIssues(resource, declaredProfileUrl, fhirVersion, issues, context));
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
  fhirVersion: 'R4' | 'R5' | 'R6',
  alreadyReported: ValidationIssue[],
  context: RecordsSingleResourceValidationContext,
): Promise<ValidationIssue[]> {
  const mandatedProfileUrl = mandatedProfileBeside(resource, declaredProfileUrl);
  if (!mandatedProfileUrl) return [];
  const mandatedIssues = await context.validateAgainstProfile(
    resource,
    mandatedProfileUrl,
    fhirVersion,
  );
  return mandatedProfileAdditions(alreadyReported, mandatedIssues, mandatedProfileUrl);
}
