import { withProfileReferenceInventorySnapshot } from '../validation-dependency-snapshot.js';
import type { ProfileApplicationSource, EngineValidationSettings as ValidationSettings } from '@records-fhir/validation-types';
import { ReferenceTargetValidator } from '../validators/reference-target-validator.js';
import type { ReferenceResolver } from '../validators/slicing-validator.js';
import { type AppliedProfileBasis, BatchValidationAbortedError } from './batch-validator.js';
import { appendBundleEntryValidationResults } from './multi-aspect-bundle-entry-validation.js';
import { appendContainedResourceValidationResults } from './multi-aspect-contained-validation.js';
import { appendMandatedProfileValidationResults } from './multi-aspect-mandated-profile.js';
import { appendParametersResourceValidationResults } from './multi-aspect-parameters-validation.js';
import type { MultiAspectDeps } from './multi-aspect-dependencies.js';
import { executeSelectedAspects } from './multi-aspect-aspect-execution.js';
import {
  MultiAspectResourcePreparation,
} from './multi-aspect-resource-preparation.js';
import type { AspectResult, MultiAspectValidateResult, ValidateOneFn } from './multi-aspect-types.js';
import type { StructureDefinition } from './structure-definition-types.js';
import { SDFHIRPathExecutor } from '../validators/sd-fhirpath-executor.js';
import { MultiAspectSessionPolicy } from './multi-aspect-session-policy.js';
import { createAspectIssueAttribution } from './multi-aspect-profile-attribution.js';
import { projectSemanticAspectResult, resolveSemanticAspectPlan, type SemanticAspectPlan } from './semantic-aspect-plan.js';
import { createReferenceResourceFetcher } from '../reference/reference-resource-fetcher.js';
import {
  appendUnresolvedDeclaredProfileWarnings,
  validateDeclaredProfiles,
  validateProfileSelection,
} from './multi-aspect-embedded-profiles.js';
import { createOfflineProfileConformanceReuse, createProfileConformanceCheck } from './multi-aspect-profile-conformance.js';
import {
  createProfileConformanceCycleTracker,
  runWithProfileConformanceCycle,
} from './profile-conformance-cycle.js';
import { isCustomRuleReleaseModelCoherent, type CustomRuleSelectedRelease } from '../custom-rules/applicability.js';

const EMBEDDED_RESOURCE_MAX_DEPTH = 3;

interface MultiAspectValidationSessionOptions {
  deps: MultiAspectDeps;
  aspects: string[];
  settings: unknown;
  organizationId?: number;
  shouldStop?: () => boolean;
  onEmbeddedResourceValidated?: (
    resource: Record<string, unknown>,
    result: MultiAspectValidateResult,
  ) => void | Promise<void>;
  externalReferenceResolver?: ReferenceResolver;
  serverId?: number;
  profileSources?: ReadonlyMap<unknown, ProfileApplicationSource>;
  profileApplications?: ReadonlyMap<unknown, readonly AppliedProfileBasis[]>;
  selectedRelease?: CustomRuleSelectedRelease | null;
}

export class MultiAspectValidationSession {
  private readonly typedSettings: ValidationSettings | undefined;
  private readonly aspectPlan: SemanticAspectPlan;
  private readonly policy: MultiAspectSessionPolicy;
  private readonly targetProfileValidator = new ReferenceTargetValidator();
  private readonly sdFHIRPathExecutor: SDFHIRPathExecutor;
  private readonly resourcePreparation: MultiAspectResourcePreparation;
  private readonly referenceResourceFetcher;
  private readonly selectedRelease: CustomRuleSelectedRelease | null | undefined;
  private readonly conformanceReuse: ReturnType<typeof createOfflineProfileConformanceReuse>;
  private readonly conformanceCycleTracker = createProfileConformanceCycleTracker();

  constructor(private readonly options: MultiAspectValidationSessionOptions) {
    this.selectedRelease = options.selectedRelease;
    this.typedSettings = options.settings as ValidationSettings | undefined;
    this.aspectPlan = resolveSemanticAspectPlan(options.aspects);
    this.conformanceReuse = createOfflineProfileConformanceReuse({
      hasLiveInputs: false,
      executors: this.aspectPlan.executors,
    });
    this.policy = new MultiAspectSessionPolicy(this.typedSettings, options.deps.validationPackPolicy);
    this.sdFHIRPathExecutor = options.deps.sdFHIRPathExecutor ?? new SDFHIRPathExecutor();
    this.referenceResourceFetcher = createReferenceResourceFetcher(options.deps.fhirClient);
    this.resourcePreparation = new MultiAspectResourcePreparation({
      deps: options.deps,
      settings: options.settings,
      organizationId: options.organizationId,
      serverId: options.serverId,
      externalReferenceResolver: options.externalReferenceResolver,
      referenceResourceFetcher: this.referenceResourceFetcher,
      throwIfStopped: () => this.throwIfStopped(),
    });
  }

  /**
   * Like the reference validator, a resource is checked against every profile
   * it declares, not only the first: `meta.profile` often lists the base
   * resource before the IG profile that actually constrains it. A caller that
   * chose the profile basis itself (an explicit run, a pinned fallback) keeps
   * that basis.
   */
  validate = async (
    resource: unknown,
    profileUrl: string,
    fhirVersion: 'R4' | 'R5' | 'R6',
  ): Promise<MultiAspectValidateResult> => withProfileReferenceInventorySnapshot(async () => {
    if (!isCustomRuleReleaseModelCoherent(this.selectedRelease, fhirVersion)) {
      throw new Error('Selected validation release is incompatible with the validator model');
    }
    const source = this.options.profileSources?.get(resource);
    const applications = this.options.profileApplications?.get(resource);
    let result: MultiAspectValidateResult;
    if (applications?.length) {
      result = await validateProfileSelection(this.validateOne, this.options.shouldStop,
        applications.map(profile => profile.profileUrl), resource, applications[0].profileUrl, fhirVersion, 0);
    } else if (source === undefined || source === 'resource-meta') {
      result = await validateDeclaredProfiles(this.validateOne, this.options.shouldStop, resource, profileUrl, fhirVersion, 0);
    } else {
      result = await this.validateOne(resource, profileUrl, fhirVersion, 0);
      if (source === 'explicit-run' && this.aspectPlan.executors.has('profile')) {
        await appendUnresolvedDeclaredProfileWarnings({
          resource,
          explicitProfileUrl: profileUrl,
          fhirVersion,
          sdLoader: this.options.deps.sdLoader,
          result,
        });
      }
    }
    return projectSemanticAspectResult(result, this.aspectPlan);
  });

  createProfileConformanceCheck(
    scope: Omit<Parameters<typeof createProfileConformanceCheck>[0], 'sdLoader' | 'validateOne'>,
  ) {
    return createProfileConformanceCheck({
      ...scope, sdLoader: this.options.deps.sdLoader, validateOne: this.validateOne,
      reuse: this.conformanceReuse, cycleTracker: this.conformanceCycleTracker,
      settings: this.options.settings, throwIfStopped: () => this.throwIfStopped(),
      supportingResources: this.options.deps.supportingResources, valuesetValidator: this.options.deps.valuesetValidator,
    });
  }

  withActiveConformanceCheck<T>(
    resource: unknown,
    profileUrl: string | undefined,
    run: () => Promise<T>,
  ): Promise<T> {
    return runWithProfileConformanceCycle(this.conformanceCycleTracker, resource, profileUrl, run)
      .then(outcome => (outcome.shortCircuited ? run() : outcome.result));
  }

  private validateOne: ValidateOneFn = async (
    resource,
    profileUrl,
    fhirVersion,
    recursionDepth,
    enclosingBundle,
    skipTargetProfileConformance,
    containingResource,
    skipEmbeddedValidation,
  ) => {
    this.throwIfStopped();
    const prepared = await this.resourcePreparation.prepare(
      resource,
      profileUrl,
      fhirVersion,
      enclosingBundle,
      containingResource,
    );
    if (prepared.kind === 'missing-profile') {
      if (this.aspectPlan.executors.has('custom_rule')) {
        const runAspect = this.policy.createRunner({
          collectedAspects: prepared.result.aspects,
          fhirVersion,
          profileUrl,
          throwIfStopped: () => this.throwIfStopped(),
        });
        await runAspect('custom_rule', async () => this.policy.runCustomRules
          ? this.options.deps.customRuleExecutor.validate({
            resource,
            fhirVersion,
            selectedRelease: this.selectedRelease === undefined ? fhirVersion : this.selectedRelease,
            organizationId: this.options.organizationId,
          }) : []);
      }
      return prepared.result;
    }

    const { context, profileFallbackIssue, profileSourceContext, profileLoadIssue } = prepared;
    const collectedAspects: AspectResult[] = [];
    const runAspect = this.policy.createRunner({
      collectedAspects,
      fhirVersion,
      profileUrl,
      attributeIssues: createAspectIssueAttribution(
        context, profileFallbackIssue,
        this.options.profileApplications?.get(resource)?.find(profile => profile.profileUrl === profileUrl)?.source
          ?? this.options.profileSources?.get(resource),
      ),
      throwIfStopped: () => this.throwIfStopped(),
    });

    if (profileLoadIssue) await runAspect('profile', async () => [profileLoadIssue]);
    await this.withActiveConformanceCheck(context.resource, context.structureDef.url, () => executeSelectedAspects({
      deps: this.options.deps,
      selectedAspects: this.aspectPlan.executors,
      settings: this.typedSettings,
      organizationId: this.options.organizationId,
      profileSourceContext,
      selectedRelease: this.selectedRelease === undefined ? fhirVersion : this.selectedRelease,
      profileFallbackIssue,
      runCustomRules: this.policy.runCustomRules,
      context,
      collectedAspects,
      runAspect,
      validateOne: this.validateOne,
      conformanceReuse: this.conformanceReuse,
      conformanceCycleTracker: this.conformanceCycleTracker,
      targetProfileValidator: this.targetProfileValidator,
      recursionDepth,
      skipTargetProfileConformance,
      containingResource,
      throwIfStopped: () => this.throwIfStopped(),
      sdFHIRPathExecutor: this.sdFHIRPathExecutor,
      referenceResourceFetcher: this.referenceResourceFetcher,
    }));
    if (!skipEmbeddedValidation) await this.appendEmbeddedValidation(
      context.resource,
      fhirVersion,
      recursionDepth,
      enclosingBundle,
      context.structureDef,
      collectedAspects,
    );
    if (!skipEmbeddedValidation) {
      await appendMandatedProfileValidationResults(
        context.resource,
        context.profileUrl,
        fhirVersion,
        recursionDepth,
        this.validateOne,
        collectedAspects,
        enclosingBundle,
        this.options.shouldStop,
        containingResource,
        context.structureDef,
        this.options.deps.supportingResources,
      );
    }
    return this.policy.buildResult(collectedAspects, context.structureDef, profileFallbackIssue, fhirVersion, resource);
  };

  private async appendEmbeddedValidation(
    resource: Record<string, unknown>,
    fhirVersion: 'R4' | 'R5' | 'R6',
    recursionDepth: number,
    enclosingBundle: Record<string, unknown> | undefined,
    structureDef: StructureDefinition,
    collectedAspects: AspectResult[],
  ): Promise<void> {
    if (Array.isArray(resource.contained) && recursionDepth < EMBEDDED_RESOURCE_MAX_DEPTH) {
      await appendContainedResourceValidationResults(
        resource,
        fhirVersion,
        recursionDepth,
        this.validateOne,
        collectedAspects,
        enclosingBundle,
        this.options.shouldStop,
      );
      this.throwIfStopped();
    }
    if (resource.resourceType === 'Parameters' && recursionDepth < EMBEDDED_RESOURCE_MAX_DEPTH) {
      await appendParametersResourceValidationResults(
        resource,
        fhirVersion,
        recursionDepth,
        this.validateOne,
        collectedAspects,
        enclosingBundle,
        this.options.shouldStop,
        structureDef,
      );
      this.throwIfStopped();
    }
    if (
      !this.policy.validateBundleEntries
      || resource.resourceType !== 'Bundle'
      || recursionDepth >= EMBEDDED_RESOURCE_MAX_DEPTH
    ) return;

    await appendBundleEntryValidationResults(
      resource,
      fhirVersion,
      recursionDepth,
      this.validateOne,
      collectedAspects,
      structureDef,
      issues => this.policy.applyProfileIssuePolicies(issues),
      this.options.shouldStop,
      this.options.onEmbeddedResourceValidated && ((child, result) =>
        this.options.onEmbeddedResourceValidated!(child, projectSemanticAspectResult(result, this.aspectPlan))),
      this.options.deps.supportingResources,
    );
    this.throwIfStopped();
  }

  private throwIfStopped(): void {
    if (this.options.shouldStop?.()) throw new BatchValidationAbortedError();
  }
}
