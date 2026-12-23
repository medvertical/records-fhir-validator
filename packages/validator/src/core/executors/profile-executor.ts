import type { ValidationIssue, EngineValidationSettings as ValidationSettings } from '@records-fhir/validation-types';
import { ProfileSlicingValidation } from './profile-slicing-validation.js';
import { validateImplementationGuideDependsOn, type SupportingResourceRegistry } from '../implementation-guide-conformance.js';
import { observeLiveConformanceInput } from '../profile-conformance-reuse.js';
import { profileForConcreteResource, resourceTypeOf, type FhirClientLike } from '../profile-loader-utils.js';
import { profileVersionAliasIssue } from '../sd-loader-runtime.js';
import type { StructureDefinitionLoader } from '../structure-definition-loader.js';
import { profileCanonicalAliasIssue, type Constraint, type StructureDefinition } from '../structure-definition-types.js';
import { createValidationErrorIssue } from '../validation-utils.js';
import type { ProfileSupplement } from '../validator-engine-config.js';
import { logger } from '../../logger.js';
import { ReferenceValidator } from '../../reference/index.js';
import type { ReferenceResourceFetcher } from '../../reference/reference-resource-fetcher.js';
import { createSafeValidationFailureMessage, profileCanonicalMetadata } from '../../utils/sensitive-logging-metadata.js';
import type { ConstraintValidator } from '../../validators/constraint-validator.js';
import { containedResourceValidator } from '../../validators/contained-resource-validator.js';
import { deepProfileValidator } from '../../validators/deep-profile-validator.js';
import type { ExtensionValidator } from '../../validators/extension-validator.js';
import { precomputeProfileConformance, type ProfileConformanceCheck, type ProfileConformanceLookup } from '../../validators/fhirpath-as-operator-rewrite.js';
import type { FHIRPathTerminologyResolver } from '../../validators/fhirpath-functions.js';
import type { ProfileDatePolicyValidator } from '../../validators/fhirpath-sandbox.js';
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
}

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
    private readonly profileLoader?: Pick<StructureDefinitionLoader, 'loadReferencedProfile'>,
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
      if (!structureDef.snapshot?.element) {
        finishPhase('snapshotFHIRPath');
        issues.push(...await this.runSnapshotFHIRPathConstraints(effectiveContext, undefined, undefined));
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
