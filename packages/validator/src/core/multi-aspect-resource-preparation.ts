import type { ValidationIssue, EngineValidationSettings as ValidationSettings } from '@records-fhir/validation-types';
import { createValidationSourceContext } from './batch-validator.js';
import { resolveContextQuestionnaire, withIssuesSchemaVersion } from './context-questionnaire-resolution.js';
import { BundleReferenceIndexCache, combineReferenceResolvers, createBundleCanonicalResolver, createBundleReferenceResolver, type MultiAspectDeps } from './multi-aspect-bundle-entry-validation.js';
import { observeLiveConformanceInput } from './profile-conformance-reuse.js';
import { createProfileFallbackIssue, createProfileResourceTypeMismatchIssue, loadProfileOrBase, type ProfileLoadResult } from './profile-loader-utils.js';
import { selectedProfileIdentity } from './profile-reference-package-inventory.js';
import type { StructureDefinition } from './structure-definition-types.js';
import { createValidationErrorIssue, normalizeIssuesByAspect, type MultiAspectValidateResult } from './validation-utils.js';
import { getResourceRawFormat } from '../input/fhir-xml-node-converter.js';
import { applyResourcePinToCanonical, isPinExemptCanonical } from '../package/canonical-pin-context.js';
import type { ProfileSourceContext } from '../persistence/index.js';
import { prefetchSliceReferenceTargets, sliceReferencePrefetchLimits, type ReferenceResourceFetcher } from '../reference/reference-resource-fetcher.js';
import { governValidationIssues } from '../strictness/index.js';
import { checkAcceptedEncoding, evaluateSupportedProfilePolicy, type ValidationPackPolicyConfig } from '../validation-pack/validation-pack-routing.js';
import { isLogicalModelStructureDefinition, resolveLogicalModelRootIdentity } from '../validators/logical-model-types.js';
import type { ReferenceResolver } from '../validators/slicing-validator.js';

type ResourcePreparationDeps = Pick<
  MultiAspectDeps,
  | 'fhirClient'
  | 'profileCache'
  | 'questionnaireRegistry'
  | 'sdLoader'
  | 'snapshotGenerator'
  | 'strictMode'
  | 'validationPackPolicy'
>;

interface MultiAspectResourcePreparationOptions {
  deps: ResourcePreparationDeps;
  settings: unknown;
  organizationId?: number;
  serverId?: number;
  externalReferenceResolver?: ReferenceResolver;
  referenceResourceFetcher?: ReferenceResourceFetcher;
  throwIfStopped?: () => void;
}

export interface MultiAspectResourceContext {
  resource: Record<string, unknown>;
  resourceType: string;
  profileUrl: string;
  fhirVersion: 'R4' | 'R5' | 'R6';
  structureDef: StructureDefinition;
  strictMode: boolean;
  settings: unknown;
  enclosingBundle?: Record<string, unknown>;
  contextQuestionnaire?: Record<string, unknown>;
  referenceResolver?: ReferenceResolver | null;
  /** Resolves only what the validated content holds: Bundle entries and contained resources. */
  localReferenceResolver?: ReferenceResolver | null;
}

export type MultiAspectResourcePreparationResult =
  | {
    kind: 'ready';
    profileLoadIssue?: ValidationIssue;
    context: MultiAspectResourceContext;
    profileSourceContext: ProfileSourceContext;
    profileFallbackIssue: ValidationIssue | null;
  }
  | {
    kind: 'missing-profile';
    result: MultiAspectValidateResult;
  };

/**
 * Owns the stateful preparation required before aspect execution. Validation
 * sessions consume one prepared context instead of coordinating profile and
 * reference caches, fallback policy, and questionnaire lookup independently.
 */
export class MultiAspectResourcePreparation {
  private readonly typedSettings: ValidationSettings | undefined;
  private readonly profileLoadCache = new Map<string, Promise<ProfileLoadResult>>();
  private readonly bundleReferenceIndexCache = new BundleReferenceIndexCache();
  private readonly externalReferenceResolver: ReferenceResolver | undefined;

  constructor(private readonly options: MultiAspectResourcePreparationOptions) {
    this.typedSettings = options.settings as ValidationSettings | undefined;
    this.externalReferenceResolver = options.externalReferenceResolver
      ? ((reference: string) => {
          observeLiveConformanceInput();
          return options.externalReferenceResolver!(reference);
        })
      : undefined;
  }

  async prepare(
    resource: unknown,
    profileUrl: string,
    fhirVersion: 'R4' | 'R5' | 'R6',
    enclosingBundle?: Record<string, unknown>,
    containingResource?: Record<string, unknown>,
  ): Promise<MultiAspectResourcePreparationResult> {
    const resourceRecord = resource as Record<string, unknown>;
    const rawResourceType = typeof resourceRecord.resourceType === 'string' ? resourceRecord.resourceType : '';
    if (!enclosingBundle && !containingResource) {
      const encodingIssue = checkAcceptedEncoding(
        getResourceRawFormat(resourceRecord),
        this.options.deps.validationPackPolicy,
        rawResourceType,
      );
      if (encodingIssue) {
        return this.buildPolicyFailureResult(encodingIssue, 'structural', fhirVersion);
      }
      const unsupportedIssue = evaluateSupportedProfilePolicy(
        resourceRecord,
        profileUrl,
        this.options.deps.validationPackPolicy,
      );
      if (unsupportedIssue) {
        return this.buildPolicyFailureResult(unsupportedIssue, 'profile', fhirVersion);
      }
    }
    const stores = this.options.deps.sdLoader.getPackageSources?.() ?? [];
    const hasCanonicalIdentity = typeof resourceRecord.url === 'string' && resourceRecord.url.length > 0
      && typeof resourceRecord.version === 'string' && resourceRecord.version.length > 0;
    if (stores.length && hasCanonicalIdentity && !isPinExemptCanonical(profileUrl)) observeLiveConformanceInput();
    const resolutionProfileUrl = await applyResourcePinToCanonical(stores, resourceRecord, profileUrl, fhirVersion);
    const loadResult = await this.loadProfile(resolutionProfileUrl, rawResourceType, fhirVersion);
    this.options.throwIfStopped?.();
    const logicalStructureDef = isLogicalModelStructureDefinition(loadResult.structureDef)
      ? loadResult.structureDef
      : null;
    const isLogicalModel = logicalStructureDef !== null;
    const resourceType = logicalStructureDef
      ? (rawResourceType || resolveLogicalModelRootIdentity(logicalStructureDef).rootPath)
      : rawResourceType;
    const profileFallbackIssue = isLogicalModel
      ? null
      : this.createFallbackIssue(loadResult, profileUrl, resourceType);
    if (!loadResult.structureDef) {
      return {
        kind: 'missing-profile',
        result: createMissingProfileResult(resourceRecord, profileUrl, fhirVersion, [
          ...(profileFallbackIssue ? [profileFallbackIssue] : []),
          ...(loadResult.baseLoadIssue ? [loadResult.baseLoadIssue] : []),
        ], this.typedSettings, this.options.deps.validationPackPolicy),
      };
    }

    const profileSourceContext = createValidationSourceContext({ ...this.options, fhirVersion });
    if (resourceType === 'QuestionnaireResponse') observeLiveConformanceInput();
    const contextQuestionnaire = !isLogicalModel && resourceType === 'QuestionnaireResponse'
      ? await resolveContextQuestionnaire(
        resourceRecord,
        this.options.deps.questionnaireRegistry,
        profileSourceContext,
        createBundleCanonicalResolver(enclosingBundle, this.bundleReferenceIndexCache),
      )
      : undefined;
    const bundleReferenceResolver = isLogicalModel
      ? null
      : createBundleReferenceResolver(
        enclosingBundle ?? (resourceType === 'Bundle' ? resourceRecord : undefined),
        containingResource ?? resourceRecord,
        this.bundleReferenceIndexCache,
      );

    return {
      kind: 'ready',
      ...(loadResult.baseLoadIssue ? { profileLoadIssue: loadResult.baseLoadIssue } : {}),
      profileSourceContext,
      profileFallbackIssue,
      context: {
        resource: resourceRecord,
        resourceType,
        profileUrl,
        fhirVersion,
        structureDef: loadResult.structureDef,
        strictMode: this.options.deps.strictMode,
        settings: this.options.settings,
        enclosingBundle,
        contextQuestionnaire,
        localReferenceResolver: bundleReferenceResolver,
        referenceResolver: isLogicalModel
          ? null
          : combineReferenceResolvers(
            combineReferenceResolvers(
              bundleReferenceResolver,
              await this.prefetchSliceReferences(resourceRecord, loadResult.structureDef, bundleReferenceResolver),
            ),
            this.externalReferenceResolver,
          ),
      },
    };
  }

  private async prefetchSliceReferences(
    resource: Record<string, unknown>,
    structureDef: StructureDefinition,
    bundleReferenceResolver: ReferenceResolver | null,
  ): Promise<ReferenceResolver | undefined> {
    const fetcher = this.options.referenceResourceFetcher;
    if (!fetcher) return undefined;
    const limits = sliceReferencePrefetchLimits(this.typedSettings?.recursiveReferenceValidation);
    if (!limits) return undefined;
    const resolver = await prefetchSliceReferenceTargets({
      resource,
      structureDef,
      fetcher,
      limits,
      alreadyResolved: combineReferenceResolvers(bundleReferenceResolver, this.externalReferenceResolver),
    });
    this.options.throwIfStopped?.();
    if (resolver) observeLiveConformanceInput();
    return resolver ?? undefined;
  }

  private loadProfile(
    profileUrl: string,
    resourceType: string,
    fhirVersion: 'R4' | 'R5' | 'R6',
  ): Promise<ProfileLoadResult> {
    const key = `${fhirVersion}|${profileUrl}|${resourceType}|${selectedProfileIdentity(profileUrl, fhirVersion)?.key ?? ''}`;
    let promise = this.profileLoadCache.get(key);
    if (!promise) {
      const deps = this.options.deps;
      const resolutionContext = {
        organizationId: this.options.organizationId,
        serverId: this.options.serverId,
        fhirVersion,
      };
      promise = loadProfileOrBase(
        deps.sdLoader,
        deps.snapshotGenerator,
        profileUrl,
        resourceType,
        fhirVersion,
        deps.profileCache,
        deps.fhirClient,
        resolutionContext,
        this.typedSettings,
      );
      this.profileLoadCache.set(key, promise);
    }
    return promise;
  }

  private createFallbackIssue(
    loadResult: ProfileLoadResult,
    profileUrl: string,
    resourceType: string,
  ): ValidationIssue | null {
    if (loadResult.incompatibleProfileType) {
      return createProfileResourceTypeMismatchIssue(
        profileUrl,
        resourceType,
        loadResult.incompatibleProfileType,
        loadResult.usedBaseFallback,
      );
    }
    return loadResult.usedBaseFallback
      ? createProfileFallbackIssue(profileUrl, resourceType, this.options.deps.sdLoader)
      : null;
  }

  private buildPolicyFailureResult(
    issue: ValidationIssue,
    aspectName: 'structural' | 'profile',
    fhirVersion: 'R4' | 'R5' | 'R6',
  ): MultiAspectResourcePreparationResult {
    const governed = governValidationIssues([issue], {
      settings: this.typedSettings,
      fallbackAspect: aspectName,
      validationPackPolicy: this.options.deps.validationPackPolicy,
    });
    const issues = withIssuesSchemaVersion(governed.resultIssues, fhirVersion);
    const evidenceIssues = withIssuesSchemaVersion(governed.evidenceIssues, fhirVersion);
    const isValid = !issues.some(i => i.severity === 'error' || i.severity === 'fatal');
    return {
      kind: 'missing-profile',
      result: {
        isValid,
        aspects: [{
          aspect: aspectName,
          issues,
          evidenceIssues,
          validationTime: 0,
          isValid,
        }],
      },
    };
  }
}

function createMissingProfileResult(
  resource: Record<string, unknown>,
  profileUrl: string,
  fhirVersion: 'R4' | 'R5' | 'R6',
  preparationIssues: ValidationIssue[] = [],
  settings?: ValidationSettings,
  validationPackPolicy?: ValidationPackPolicyConfig,
): MultiAspectValidateResult {
  const issue = createValidationErrorIssue(
    'profile',
    'profile-not-found',
    `Profile ${profileUrl} not found and base StructureDefinition for ${resource.resourceType} could not be loaded`,
    { profile: profileUrl },
    'meta.profile',
  );
  const governed = governValidationIssues([issue, ...preparationIssues], {
    settings,
    fallbackAspect: 'profile',
    validationPackPolicy,
  });
  const issues = withIssuesSchemaVersion(governed.resultIssues, fhirVersion);
  const evidenceIssues = withIssuesSchemaVersion(governed.evidenceIssues, fhirVersion);
  const isValid = !issues.some(i => i.severity === 'error' || i.severity === 'fatal');
  const aspect = {
    aspect: 'profile',
    issues,
    evidenceIssues,
    validationTime: 0,
    isValid,
  };
  return {
    isValid,
    aspects: preparationIssues.length > 0 ? normalizeIssuesByAspect([aspect]) : [aspect],
  };
}
