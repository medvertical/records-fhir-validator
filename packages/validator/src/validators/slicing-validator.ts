import { isPreparedProfileDefinition, PreparedProfileDefinitions } from '../core/prepared-profile-definitions.js';
import { currentPreparedPackageBasis } from '../core/package-catalog-preparation.js';
import { isFullValidationDependencySnapshotActive } from '../validation-dependency-snapshot.js';
import { PreparedSlicingPlanCache } from './prepared-slicing-plan.js';
import { clearSlicingPreparationScopes, currentSlicingMustSupportSeverity, resolvePreparedTypeProfile } from './slice-preparation-scope.js';
import { withSliceInstanceEvidence } from './slice-instance-evidence.js';
import { ProfileReferenceUnavailableError, profileReferenceUnavailableIssue } from '../core/profile-reference-authority.js';
/** Validates FHIR slice identity, cardinality, discriminators, and content. */

import type { ValidationIssue } from '@records-fhir/validation-types';
import { extractSlicingInfo as externalExtractSlicingInfo } from './slice-info-extractor.js';
import type { ReferenceResolver, TypeProfileResolver } from './slice-types.js';
import type { StructureDefinition } from '../core/structure-definition-types.js';
import type { ProfileReferenceSource } from '../core/profile-reference-pins.js';
import { createIsolatedSlicingValueSetLoader } from './slicing-valueset-loader.js';
import { type FhirVersionFamily } from '../core/sd-loader-version-utils.js';
import { ConstraintValidator } from './constraint-validator.js';
import { isSliceCompatibleWithFhirVersion } from './slicing-match-policy.js';
import type { ValueSetLoaderLike } from './slice-info-extractor.js';
import { handleSlicingValidationFailure } from './slicing-validation-failure.js';
import { validateResolvedSlicing } from './slicing-resolved-validation.js';
import { logSlicingValidationStart } from './slicing-validation-logging.js';
import type { ProfileConformanceCheck } from './sd-fhirpath-profile-conformance.js';

// ============================================================================
// Types
// ============================================================================

// Re-export slicing types from core types
export type { SlicingDiscriminator, SlicingDefinition } from '../core/structure-definition-types.js';

export type { ReferenceResolver, SliceDefinition, TypeProfileResolver } from './slice-types.js';
/**
 * A resolver bound to one validation: canonicals the slices name resolve in
 * the context of the sliced profile; a caller resolving a canonical from
 * elsewhere names its own referencing profile, or null when the instance
 * itself declares the canonical.
 */
type BoundTypeProfileResolver = (
  profileUrl: string,
  referencingProfile?: ProfileReferenceSource | null,
) => Promise<StructureDefinition | null>;

type SlicingInfoExtractor = typeof externalExtractSlicingInfo;

export interface SlicingValidatorDependencies {
  valueSetLoader?: ValueSetLoaderLike;
  extractSlicingInfo?: SlicingInfoExtractor;
  terminologyPackageDirectories?: readonly string[];
}

// ============================================================================
// Slicing Validator
// ============================================================================

export class SlicingValidator {
  private readonly preparedDefinitions = new PreparedProfileDefinitions();
  private readonly preparedPlans = new PreparedSlicingPlanCache();
  private typeProfileConstraintValidator = new ConstraintValidator();
  private mustSupportSeverity: 'warning' | 'information' = 'warning';

  /**
   * Optional reference resolver used by the discriminator-by-profile matcher
   * to chase references inside Bundles / contained resources. Set via
   * `setReferenceResolver` from whichever validator owns the bundle context.
   */
  private referenceResolver: ReferenceResolver | null = null;

  /**
   * Optional profile resolver for looking up type profiles on slice elements.
   * When a slice has `type[].profile` (e.g. ISiKLoincCoding), the resolver
   * fetches the profile so discriminator patterns can be extracted.
   */
  private typeProfileResolver: TypeProfileResolver | null = null;

  /** Lazy-initialised loader for resolving ValueSet compose into code sets. */
  private valueSetLoader: ValueSetLoaderLike | null;
  private readonly slicingInfoExtractor: SlicingInfoExtractor;
  private readonly terminologyPackageDirectories?: readonly string[];

  constructor(dependencies: SlicingValidatorDependencies = {}) {
    this.valueSetLoader = dependencies.valueSetLoader ?? null;
    this.slicingInfoExtractor = dependencies.extractSlicingInfo ?? externalExtractSlicingInfo;
    this.terminologyPackageDirectories = dependencies.terminologyPackageDirectories;
  }

  private getValueSetLoader(): ValueSetLoaderLike {
    if (!this.valueSetLoader) {
      this.valueSetLoader = createIsolatedSlicingValueSetLoader(this.terminologyPackageDirectories);
    }
    return this.valueSetLoader;
  }

  /**
   * Provide a resolver so `matchProfileDiscriminator` can follow references
   * to check the referenced resource's `meta.profile`. Pass `null` to clear.
   */
  public setReferenceResolver(resolver: ReferenceResolver | null): void {
    this.referenceResolver = resolver;
  }

  /**
   * Provide a resolver for type profiles on slice elements.
   */
  public setTypeProfileResolver(resolver: TypeProfileResolver | null): void {
    if (this.typeProfileResolver !== resolver) this.clearPreparationCaches();
    this.typeProfileResolver = resolver;
  }

  public clearPreparationCaches(): void {
    clearSlicingPreparationScopes(this.typeProfileResolver);
    this.preparedPlans.clear();
    this.preparedDefinitions.clear();
  }

  public prepareProfileForSlicing(profileSD: StructureDefinition): StructureDefinition {
    if (isPreparedProfileDefinition(profileSD)) return profileSD;
    if (!(isFullValidationDependencySnapshotActive() || currentPreparedPackageBasis())) return profileSD;
    return this.preparedDefinitions.prepare(profileSD);
  }

  public setMustSupportSeverity(severity: 'warning' | 'information'): void {
    this.mustSupportSeverity = severity;
  }

  /** A value set's codes as the slice matchers read them; null when it cannot be expanded. */
  public loadValueSetCodes(valueSetUrl: string): Promise<string[] | null> {
    return this.getValueSetLoader().loadValueSet(valueSetUrl);
  }

  /**
   * Validate slicing for a specific element path
   */
  async validateSlicing(
    elements: unknown[],
    elementPath: string,
    profileSD: StructureDefinition,
    referenceResolverOverride?: ReferenceResolver | null,
    slicingElementId?: string,
    fhirVersion: FhirVersionFamily = 'R4',
    rootResource?: unknown,
    // Where the sliced element sits in the instance (`item[1].adjudication`);
    // `elementPath` names it in the profile, where its slices are defined.
    instancePath: string = elementPath,
    profileConformance?: ProfileConformanceCheck,
    mustSupportSeverity?: 'warning' | 'information',
  ): Promise<ValidationIssue[]> {
    return withSliceInstanceEvidence(async () => {
      const issues: ValidationIssue[] = [];

      try {
        // Slice type profiles must resolve within the validated release: the
        // same canonical carries different cardinalities across R4/R5/R6.
        const typeProfileResolver = this.typeProfileResolverFor(fhirVersion, profileSD, issues, instancePath);
        const slicingInfo = await this.extractSlicingInfo(
          elementPath, profileSD, slicingElementId, typeProfileResolver, fhirVersion,
        );

        if (!slicingInfo || slicingInfo.slices.length === 0) {
          // No slicing defined for this element
          return issues;
        }
        const compatibleSlices = slicingInfo.slices.filter((slice) =>
          isSliceCompatibleWithFhirVersion(slice, fhirVersion),
        );
        if (compatibleSlices.length === 0) {
          return issues;
        }

        logSlicingValidationStart(elements.length, compatibleSlices.length, instancePath);

        const effectiveReferenceResolver = referenceResolverOverride ?? this.referenceResolver ?? null;
        issues.push(
          ...(await validateResolvedSlicing({
            elements,
            elementPath: instancePath,
            definitionPath: elementPath,
            selectedSlicingElementId: slicingInfo.selectedSlicingElementId,
            profile: profileSD,
            slices: compatibleSlices,
            slicing: slicingInfo.slicing,
            referenceResolver: effectiveReferenceResolver,
            mustSupportSeverity: mustSupportSeverity ?? currentSlicingMustSupportSeverity() ?? this.mustSupportSeverity,
            fhirVersion,
            typeProfileResolver,
            typeProfileConstraintValidator: this.typeProfileConstraintValidator,
            rootResource,
            profileConformance: profileConformance && (async (...args) => {
              try { return await profileConformance(...args); }
              catch (error: unknown) {
                if (!(error instanceof ProfileReferenceUnavailableError)) throw error;
                addUnavailableIssue(issues, error, instancePath);
                return undefined;
              }
            }),
          })),
        );
      } catch (error: unknown) {
        issues.push(handleSlicingValidationFailure(error, instancePath));
      }

      return issues;
    });
  }

  /**
   * Resolve type profiles on a slice element and merge their pattern/fixed
   * values into the child maps. When a slice's type carries a profile
   * (e.g. ISiKLoincCoding), the distinguishing value lives inside that
   * profile rather than on the slice element itself.
   */
  // Delegated to slice-info-extractor.ts.
  private async extractSlicingInfo(
    elementPath: string,
    profileSD: StructureDefinition,
    slicingElementId: string | undefined,
    typeProfileResolver: BoundTypeProfileResolver | null,
    fhirVersion: FhirVersionFamily,
  ) {
    const effectiveProfile = this.slicingInfoExtractor === externalExtractSlicingInfo
      ? this.prepareProfileForSlicing(profileSD)
      : profileSD;
    const args: Parameters<SlicingInfoExtractor> = [
      elementPath,
      effectiveProfile,
      typeProfileResolver,
      this.getValueSetLoader(),
      slicingElementId,
      typeProfileResolver ? (url, source) => typeProfileResolver(url, source) : undefined,
    ];
    return this.slicingInfoExtractor === externalExtractSlicingInfo
      ? this.preparedPlans.extract(this.slicingInfoExtractor, args, fhirVersion)
      : this.slicingInfoExtractor(...args);
  }

  private typeProfileResolverFor(
    fhirVersion: FhirVersionFamily,
    referencingProfile: ProfileReferenceSource,
    issues: ValidationIssue[],
    path: string,
  ): BoundTypeProfileResolver | null {
    const resolver = this.typeProfileResolver;
    return resolver
      ? async (profileUrl, source = referencingProfile) => {
        try { return await resolvePreparedTypeProfile(resolver, this.preparedDefinitions, profileUrl, fhirVersion, source ?? undefined); }
        catch (error: unknown) {
          if (!(error instanceof ProfileReferenceUnavailableError)) throw error;
          addUnavailableIssue(issues, error, path);
          return null;
        }
      }
      : null;
  }
}

function addUnavailableIssue(issues: ValidationIssue[], error: ProfileReferenceUnavailableError, path: string): void {
  const issue = profileReferenceUnavailableIssue(error, path);
  if (!issues.some(existing => existing.id === issue.id)) issues.push(issue);
}
