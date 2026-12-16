/**
 * Validation Orchestrator
 * 
 * Orchestrates validation across all aspect executors.
 * Extracted from validator-engine.ts to comply with global.mdc guidelines.
 */

import type { ValidationIssue, EngineValidationSettings as ValidationSettings } from '@records-fhir/validation-types';
import { createValidationSourceContext } from './validator-terminology-snapshot-context.js';
import { computeValidationIssueId } from '@records-fhir/validation-types';
import type { StructureDefinition } from './structure-definition-types.js';
import {
  StructuralExecutor,
  ProfileExecutor,
  TerminologyExecutor,
  ReferenceExecutor,
  InvariantExecutor,
  CustomRuleExecutor,
  MetadataExecutor
} from './executors/index.js';
import { getValueAtPath } from './validation-utils.js';
import type { ReferenceResolver } from '../validators/slicing-validator.js';
import { TerminologyResourceValidator } from '../validators/terminology-resource-validator.js';
import { loadConceptMapCodeSystems } from '../validators/conceptmap-resource-validator.js';
import { loadValueSetFilterCodeSystems } from '../validators/valueset-compose-filter-validator.js';
import { validateValueSetIncludeSystemOids } from '../validators/valueset-include-oid-rule.js';
import type { FhirResource } from './fhir-resource.js';
import { recordPatientNarrativeOrigins, carryPatientNarrativeOrigins } from './patient-narrative-issue-reconciliation.js';
import { shouldRunCustomRules } from './validation-settings-predicates.js';
import type { SingleResourceProfileConformance } from './single-resource-profile-conformance.js';
import type { CustomRuleSelectedRelease } from '../custom-rules/applicability.js';
import type { TerminologyDisplayReconciler } from './executors/terminology-validation-evidence-port.js';
import type { LaunchContextMap } from '../validators/questionnaire-sdc-expressions.js';
import type { FhirClientLike } from './profile-loader-utils.js';
import type { ReferenceResourceFetcher } from '../reference/reference-fetch-deadline.js';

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
