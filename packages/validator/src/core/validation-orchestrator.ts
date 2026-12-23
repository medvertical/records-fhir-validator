import { computeValidationIssueId, type ValidationIssue, type EngineValidationSettings as ValidationSettings } from '@records-fhir/validation-types';
import { createValidationSourceContext } from './batch-validator.js';
import { CustomRuleExecutor, InvariantExecutor, MetadataExecutor, ProfileExecutor, ReferenceExecutor, StructuralExecutor, TerminologyExecutor } from './executors/index.js';
import type { TerminologyDisplayReconciler } from './executors/terminology-translation-rules.js';
import type { MultiAspectDeps } from './multi-aspect-bundle-entry-validation.js';
import { loadExtensionTargetDefinition, targetProfileResolver, validateReferenceTargetProfileConformance } from './multi-aspect-target-profile-conformance.js';
import { MultiAspectValidationSession, shouldRunCustomRules } from './multi-aspect-validation-session.js';
import type { FhirClientLike, FhirResource } from './profile-loader-utils.js';
import type { StructureDefinition } from './structure-definition-types.js';
import { carryPatientNarrativeOrigins, recordPatientNarrativeOrigins } from './validation-issue-dedupe-rule-predicates.js';
import { getValueAtPath } from './validation-utils.js';
import type { CustomRuleSelectedRelease } from '../custom-rules/applicability.js';
import type { ReferenceResourceFetcher } from '../reference/reference-resource-fetcher.js';
import { TerminologyResourceValidator } from '../validators/codesystem-resource-validator.js';
import { loadConceptMapCodeSystems } from '../validators/conceptmap-resource-validator.js';
import type { ProfileConformanceCheck } from '../validators/fhirpath-as-operator-rewrite.js';
import { validateValueSetIncludeSystemOids } from '../validators/hl7-registrar-packages.js';
import type { LaunchContextMap } from '../validators/questionnaire-sdc-expressions.js';
import { ReferenceTargetValidator } from '../validators/reference-target-validator.js';
import type { ReferenceResolver } from '../validators/slicing-validator.js';
import { loadValueSetFilterCodeSystems } from '../validators/valueset-compose-filter-validator.js';

export interface SingleResourceConformanceInput {
  resource: FhirResource;
  structureDef: StructureDefinition;
  fhirVersion: 'R4' | 'R5' | 'R6';
  settings?: ValidationSettings;
  organizationId?: number;
  serverId?: number;
  referenceResolver?: ReferenceResolver | null;
  localReferenceResolver?: ReferenceResolver | null;
  enclosingBundle?: Record<string, unknown>;
  containingResource?: Record<string, unknown>;
}

export interface SingleResourceProfileConformance {
  profileConformance?: ProfileConformanceCheck;
  validateReferenceTargets(): Promise<ValidationIssue[]>;
  takeIncompleteIssues(): ValidationIssue[];
}

/** Recursive conformance needs raw and governed receipts from the same session policy as batch validation. */
export type SingleResourceConformanceFactory = (
  input: SingleResourceConformanceInput, recursionDepth: number,
) => SingleResourceProfileConformance;

export function createSingleResourceConformanceSession(
  deps: MultiAspectDeps,
  input: Pick<SingleResourceConformanceInput, 'settings' | 'organizationId' | 'serverId' | 'referenceResolver'>,
): SingleResourceConformanceFactory {
  const aspects = (['structural', 'profile', 'terminology', 'invariant', 'reference', 'custom_rule', 'metadata'] as const)
    .filter(aspect => input.settings?.aspects?.[aspect]?.enabled !== false);
  const session = new MultiAspectValidationSession({
    deps, aspects, settings: input.settings, organizationId: input.organizationId,
    serverId: input.serverId, externalReferenceResolver: input.referenceResolver ?? undefined,
  });
  const referenceTargetValidator = new ReferenceTargetValidator();
  return (scope, recursionDepth) => {
    const incompleteIssues: ValidationIssue[] = [];
    const profileConformance = session.createProfileConformanceCheck({
      referencingProfile: scope.structureDef, fhirVersion: scope.fhirVersion, recursionDepth,
      enclosingBundle: scope.enclosingBundle, containingResource: scope.containingResource ?? scope.resource,
      onIncomplete: issue => incompleteIssues.push(issue),
    });
    return {
      profileConformance,
      takeIncompleteIssues: () => incompleteIssues.splice(0),
      validateReferenceTargets: () => session.withActiveConformanceCheck(
        scope.resource,
        scope.structureDef.url,
        () => validateReferenceTargetProfileConformance({
          resource: scope.resource, structureDef: scope.structureDef, referenceTargetValidator,
          resolveReference: targetProfileResolver(input.settings, {
            local: scope.localReferenceResolver, all: scope.referenceResolver,
          }),
          conformsTo: profileConformance,
          onIncomplete: issue => incompleteIssues.push(issue),
          loadReferenceTargetDefinition: (url, source) => deps.sdLoader.loadReferencedProfile(url, source, scope.fhirVersion),
          loadExtensionDefinition: (url, parent) => loadExtensionTargetDefinition(deps.sdLoader, deps.snapshotGenerator, url, parent ?? scope.structureDef, scope.fhirVersion),
          pinExtensionProfile: (url, definition) => deps.sdLoader.referencedProfileUrl(url, definition, scope.fhirVersion),
        }),
      ),
    };
  };
}

export interface ValidationOrchestratorContext {
  resource: FhirResource;
  resourceType: string;
  profileUrl: string;
  fhirVersion: 'R4' | 'R5' | 'R6';
  selectedRelease?: CustomRuleSelectedRelease | null;
  profileResolutionFallback?: boolean;
  structureDef: StructureDefinition;
  strictMode: boolean;
  settings?: ValidationSettings;
  fhirClient?: FhirClientLike;
  resourceFetcher?: ReferenceResourceFetcher;
  referenceResolver?: ReferenceResolver | null;
  enclosingBundle?: Record<string, unknown>;
  launchContext?: LaunchContextMap;
  conformance?: SingleResourceProfileConformance;
  contextQuestionnaire?: unknown;
  organizationId?: number;
  serverId?: number;
}

/**
 * Run all aspect validations and collect issues
 */
export async function runAllAspectValidations(
  context: ValidationOrchestratorContext,
  structuralExecutor: StructuralExecutor,
  profileExecutor: ProfileExecutor,
  terminologyExecutor: TerminologyExecutor,
  invariantExecutor: InvariantExecutor,
  customRuleExecutor: CustomRuleExecutor,
  metadataExecutor: MetadataExecutor,
  referenceExecutor: ReferenceExecutor | undefined,
  composedTerminologyResourceValidator: TerminologyResourceValidator,
): Promise<ValidationIssue[]> {
  const scoped = () => runAllAspectValidationsScoped(context, structuralExecutor, profileExecutor,
    terminologyExecutor, invariantExecutor, customRuleExecutor, metadataExecutor,
    referenceExecutor, composedTerminologyResourceValidator);
  const sourceContext = createValidationSourceContext(context);
  return terminologyExecutor.withSourceContext?.(sourceContext, scoped) ?? scoped();
}

async function runAllAspectValidationsScoped(
  context: ValidationOrchestratorContext,
  structuralExecutor: StructuralExecutor,
  profileExecutor: ProfileExecutor,
  terminologyExecutor: TerminologyExecutor,
  invariantExecutor: InvariantExecutor,
  customRuleExecutor: CustomRuleExecutor,
  metadataExecutor: MetadataExecutor,
  referenceExecutor: ReferenceExecutor | undefined,
  composedTerminologyResourceValidator: TerminologyResourceValidator,
): Promise<ValidationIssue[]> {
  let issues: ValidationIssue[] = [];
  let reconcileDisplayIssues: TerminologyDisplayReconciler = findings => findings;
  const sourceContext = createValidationSourceContext(context);
  terminologyExecutor.setSourceContext?.(sourceContext);

  // Structural validation (cardinality, types, element rules)
  if (isAspectEnabled(context.settings, 'structural')) {
    const structuralIssues = await structuralExecutor.validate(
      context.resource,
      {
        resource: context.resource,
        resourceType: context.resourceType,
        profileUrl: context.profileUrl,
        fhirVersion: context.fhirVersion,
        structureDef: context.structureDef,
        getValueAtPath,
        contextQuestionnaire: context.contextQuestionnaire,
        enclosingBundle: context.enclosingBundle,
        launchContext: context.launchContext,
        settings: context.settings,
        referenceResolver: context.referenceResolver,
      }
    );
    issues.push(...structuralIssues);
  }

  // Profile validation (extensions, slicing)
  if (isAspectEnabled(context.settings, 'profile')) {
    const profileIssues = await profileExecutor.validate({
      resource: context.resource,
      resourceType: context.resourceType,
      profileUrl: context.profileUrl,
      fhirVersion: context.fhirVersion,
      structureDef: context.structureDef,
      strictMode: context.strictMode,
      getValueAtPath,
      referenceResolver: context.referenceResolver,
      terminologyResolver: terminologyExecutor.getFHIRPathTerminologyResolver?.(),
      enclosingBundle: context.enclosingBundle,
      profileConformance: context.conformance?.profileConformance,
    });
    issues.push(...profileIssues, ...(context.conformance?.takeIncompleteIssues() ?? []));
    recordPatientNarrativeOrigins(issues, { canonical: profileIssues });
  }

  // Terminology validation (value set bindings)
  if (isAspectEnabled(context.settings, 'terminology')) {
    const terminologyIssues = await terminologyExecutor.validate({
      resource: context.resource,
      resourceType: context.resourceType,
      structureDef: context.structureDef,
      getValueAtPath,
      fhirVersion: context.fhirVersion,
      sourceContext,
      onDisplayEvidence: reconcile => { reconcileDisplayIssues = reconcile; },
    });
    issues.push(...terminologyIssues);

    const noTerminologyServer = terminologyExecutor.getResolutionConfig?.().strategy === 'local-only';
    const cache = (context.resourceType === 'ValueSet' || context.resourceType === 'ConceptMap')
      && typeof composedTerminologyResourceValidator.getCache === 'function'
      ? composedTerminologyResourceValidator.getCache() : undefined;
    if (context.resourceType === 'ValueSet' && cache) await loadValueSetFilterCodeSystems(context.resource, context.fhirVersion, cache);
    const cmSystems = context.resourceType === 'ConceptMap' && cache
      ? await loadConceptMapCodeSystems(context.resource, context.fhirVersion, cache) : undefined;
    const terminologyResourceIssues = composedTerminologyResourceValidator.validate(context.resource, context.fhirVersion, cmSystems, {
      noTerminologyServer, otherConceptMaps: terminologyExecutor.getSupportingConceptMaps?.(),
    });
    issues.push(...terminologyResourceIssues, ...await validateValueSetIncludeSystemOids(context.resource));
  }
  issues = carryPatientNarrativeOrigins([issues], reconcileDisplayIssues(issues));

  // Base-spec invariants (ele-1, pat-1, dom-2, obs-*). These are gated by the
  // structural switch, not by `invariant`: their findings are labelled
  // `structural`, the batch path already runs them whenever structural is
  // requested (see resolveSemanticAspectPlan), and gating them differently here
  // made the same resource validate differently depending on which path saw it.
  if (isAspectEnabled(context.settings, 'structural')) {
    const invariantIssues = await invariantExecutor.validate({
      resource: context.resource,
      structureDef: context.structureDef,
      profileUrl: context.profileUrl,
      existingIssues: issues,
      forPublication: Boolean(context.settings?.forPublication),
    });
    issues.push(...invariantIssues);
  }

  // Custom Rule validation (User-defined business rules)
  if (context.settings
    && isAspectEnabled(context.settings, 'custom_rule')
    && shouldRunCustomRules(context.settings)) {
    const customRuleIssues = await customRuleExecutor.validate({
      resource: context.resource,
      structureDef: context.structureDef,
      fhirVersion: context.fhirVersion,
      selectedRelease: context.selectedRelease,
      profileResolutionFallback: context.profileResolutionFallback,
      organizationId: context.organizationId,
    });
    issues.push(...customRuleIssues);
  }

  // Reference validation (contained references, type constraints)
  // Only runs if a referenceExecutor was provided (the single-resource
  // validate() path wires it in; the multi-aspect batch path runs its
  // own reference pass via the callback).
  if (referenceExecutor && isAspectEnabled(context.settings, 'reference')) {
    const referenceIssues = await referenceExecutor.validate({
      resource: context.resource,
      fhirClient: context.fhirClient,
      fhirVersion: context.fhirVersion,
      settings: context.settings,
      resourceFetcher: context.resourceFetcher,
      enclosingBundle: context.enclosingBundle,
    });
    issues.push(...referenceIssues);
    if (context.conformance) {
      issues.push(...await context.conformance.validateReferenceTargets(), ...context.conformance.takeIncompleteIssues());
    }
  }

  // Metadata validation
  if (isAspectEnabled(context.settings, 'metadata')) {
    const metadataIssues = await metadataExecutor.validate({
      resource: context.resource
    }, context.profileUrl);
    issues.push(...metadataIssues);
  }

  return carryPatientNarrativeOrigins([issues], issues.map(issue => attachAppliedProfile(issue, context.profileUrl)));
}

function attachAppliedProfile(issue: ValidationIssue, appliedProfile: string): ValidationIssue {
  if (issue.profile || !appliedProfile) return issue;
  return {
    ...issue,
    profile: appliedProfile,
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

function isAspectEnabled(
  settings: ValidationOrchestratorContext['settings'],
  aspect: 'structural' | 'profile' | 'terminology' | 'reference' | 'invariant' | 'custom_rule' | 'metadata',
): boolean {
  return settings?.aspects?.[aspect]?.enabled !== false;
}
