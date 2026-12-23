import type { ValidationIssue } from '@records-fhir/validation-types';
import { BoundedLruCache } from '../../cache/bounded-lru-cache.js';
import { createExecutorFailureIssue } from './profile-executor.js';
import { validateRequiredSnapshotFields, validateStructuralSnapshot } from './structural-snapshot-validation.js';
import { createStructuralValidatorComponents, validateContainedResourceIdsPresent, validateContainedResourcesReferenced, validateEmptyPrimitives, validateIllegalXmlCharacterPrimitives, validateNoEmptyArrays, validateNoNullValues, validateOrphanPrimitiveSidecars, validatePrimitiveSidecarArrayAlignment, validateResourceId, validateUniqueContainedResourceIds, validateUniqueElementIds, validateWhitespaceOnlyPrimitives, type StructuralExecutorDependencies, type StructuralValidatorComponents } from './structural-validator-components.js';
import { buildSnapshotIndex, detectUnknownProperties, makeWalkerDeps, type SnapshotIndex } from './unknown-property-walker.js';
import { createProfileResourceTypeMismatchIssue, getIncompatibleProfileResourceType, isUsableResourceBaseProfile } from '../profile-loader-utils.js';
import type { ProfileReferenceSource } from '../profile-reference-package-inventory.js';
import type { StructureDefinitionLoader } from '../structure-definition-loader.js';
import { ContentReferenceElementsCache, type StructureDefinition } from '../structure-definition-types.js';
import { getValueAtPath as getValueAtPathUtil } from '../validation-utils.js';
import { createValidationIssue } from '../../issues/index.js';
import { createProfileUnreadable } from '../../issues/issue-factory.js';
import { logger } from '../../logger.js';
import { KNOWN_FHIR_RESOURCE_TYPES } from '../../reference/reference-resource-types.js';
import { mergeChoiceTypeIssues, validateChoiceTypeProperties } from '../../validators/choice-type-property-validator.js';
import { validateSdContentReferenceProfiles } from '../../validators/content-reference-profile-validator.js';
import { validateOperationDefinition } from '../../validators/operation-definition-validator.js';
import { withProfileBindingPreparation } from '../../validators/profile-binding-selection.js';
import type { LaunchContextMap } from '../../validators/questionnaire-sdc-expressions.js';
import { validateCanonicalTargetProfiles } from '../../validators/sd-meta-rules.js';
import { validateSearchParameter , validateCapabilityStatementSearchParams } from '../../validators/search-parameter-validator.js';
import { validateSdChildElementTypes } from '../../validators/structure-definition-child-type-rules.js';
import { validateSdConstraints } from '../../validators/structure-definition-constraint-rules.js';
import { validateSdDifferentialElementOrder } from '../../validators/structure-definition-element-path-rules.js';
import { validateSdElementProperties } from '../../validators/structure-definition-element-property-rules.js';
import { validateSdObligationProfiles } from '../../validators/structure-definition-obligation-rules.js';
import { validateSdTargetProfileNarrowing } from '../../validators/structure-definition-target-profile-rules.js';
import { validateSdSlicingDiscriminators, validateSdTargetProfileResolution, validateSdTypeProfileCompatibility } from '../../validators/structure-definition-type-rules.js';
import { validateResourceLanguage } from '../../validators/terminology-api-cache.js';
import type { TerminologyResolutionConfig } from '../../validators/valueset-validator.js';

interface ResourceSanityValidators {
  attachment: {
    validate(resource: unknown): ValidationIssue[];
  };
  canonicalResourceInvariant: {
    validate(resource: unknown, options?: { forPublication?: boolean }): ValidationIssue[];
  };
  structureDefinition: {
    validate(resource: unknown): ValidationIssue[];
  };
  stringSecurity: {
    validate(resource: unknown): ValidationIssue[];
  };
  narrative: {
    validateNarrative(resource: unknown, resourceType: string, enclosingBundle?: Record<string, unknown>): ValidationIssue[];
  };
  questionnaire: {
    validateAnyResource(
      resource: unknown,
      contextQuestionnaire?: unknown,
      options?: ResourceSanityOptions,
      fhirVersion?: 'R4' | 'R5' | 'R6',
    ): ValidationIssue[];
  };
}

interface ResourceSanityOptions {
  forPublication?: boolean;
  warnOnUnresolvedQuestionnaireReference?: boolean;
  enclosingBundle?: Record<string, unknown>;
  launchContext?: LaunchContextMap;
}

export function validateResourceSanity(
  resource: unknown,
  validators: ResourceSanityValidators,
  contextQuestionnaire?: unknown,
  options: ResourceSanityOptions = {},
  fhirVersion: 'R4' | 'R5' | 'R6' = 'R4',
): ValidationIssue[] {
  const resourceType = getResourceType(resource);
  const issues = [
    ...validateResourceId(resource, resourceType),
    ...validateContainedResourceIdsPresent(resource, resourceType),
    ...validateUniqueContainedResourceIds(resource, resourceType),
    ...validateUniqueElementIds(resource, resourceType),
    ...validateNoEmptyArrays(resource, resourceType),
    ...validateNoNullValues(resource, resourceType),
    ...validateContainedResourcesReferenced(resource, resourceType),
    ...validators.attachment.validate(resource),
    ...validators.canonicalResourceInvariant.validate(resource, { forPublication: options.forPublication }),
    ...validators.structureDefinition.validate(resource),
    ...validators.stringSecurity.validate(resource),
    ...validators.narrative.validateNarrative(resource, resourceType, options.enclosingBundle),
    ...validateResourceLanguage(resource, resourceType),
    ...validateWhitespaceOnlyPrimitives(resource, resourceType),
    ...validateEmptyPrimitives(resource, resourceType),
    ...validateIllegalXmlCharacterPrimitives(resource, resourceType),
    ...validateOrphanPrimitiveSidecars(resource, resourceType),
    ...validatePrimitiveSidecarArrayAlignment(resource, resourceType),
  ];

  if (resourceType === 'Questionnaire' || resourceType === 'QuestionnaireResponse') {
    issues.push(...validators.questionnaire.validateAnyResource(
      resource,
      contextQuestionnaire,
      options,
      fhirVersion,
    ));
  }

  return issues;
}

function getResourceType(resource: unknown): string {
  if (typeof resource !== 'object' || resource === null || Array.isArray(resource)) {
    return 'Resource';
  }
  const resourceType = (resource as Record<string, unknown>).resourceType;
  return typeof resourceType === 'string' && resourceType.length > 0
    ? resourceType
    : 'Resource';
}

/**
 * FHIR R5+ Additional Resources (e.g. SQL-on-FHIR `ViewDefinition`) declare a
 * `resourceDefinition` canonical naming the root additional resource
 * StructureDefinition (not a derived profile constraining it).
 */
export async function validateAdditionalResourceDefinition(
  resource: Record<string, unknown>,
  structureDef: StructureDefinition | undefined,
  resourceType: string,
  fhirVersion: 'R4' | 'R5' | 'R6',
  sdLoader: StructureDefinitionLoader,
): Promise<ValidationIssue[]> {
  if (!structureDef || structureDef.kind !== 'resource') return [];
  const actual = typeof resource.resourceDefinition === 'string' ? resource.resourceDefinition.trim() : '';
  if (KNOWN_FHIR_RESOURCE_TYPES.has(resourceType)) {
    if (!actual) return [];
    const expectedCore = `http://hl7.org/fhir/StructureDefinition/${resourceType}`;
    const [actualBase] = actual.split('|');
    if (actualBase === expectedCore) return [];
    return [createValidationIssue({
      code: 'structural-additional-resource-definition-invalid',
      path: resourceType,
      resourceType,
      customMessage: `The value for resourceDefinition of '${actual}' does not match the required value '${expectedCore}'`,
      severityOverride: 'error',
    })];
  }

  const rootSd = await resolveRootAdditionalResourceSd(structureDef, resourceType, fhirVersion, sdLoader);
  if (!rootSd?.url || !hasAdditionalResourceExtension(rootSd)) return [];

  const expectedVersioned = rootSd.version ? `${rootSd.url}|${rootSd.version}` : rootSd.url;

  if (!actual) {
    return [createValidationIssue({
      code: 'structural-additional-resource-definition-missing',
      path: resourceType,
      resourceType,
      customMessage: `This resource is an additional resource, so must have a resourceDefinition of '${expectedVersioned}'`,
      severityOverride: 'error',
    })];
  }

  const [actualBase, actualVersion] = actual.split('|');
  const matchesBase = actualBase === rootSd.url;
  const matchesVersion = !actualVersion || !rootSd.version || actualVersion === rootSd.version;
  if (!matchesBase || !matchesVersion) {
    return [createValidationIssue({
      code: 'structural-additional-resource-definition-invalid',
      path: resourceType,
      resourceType,
      customMessage: `The value for resourceDefinition of '${actual}' must be '${expectedVersioned}'`,
      severityOverride: 'error',
    })];
  }

  return [];
}

async function resolveRootAdditionalResourceSd(
  start: StructureDefinition,
  resourceType: string,
  fhirVersion: 'R4' | 'R5' | 'R6',
  sdLoader: StructureDefinitionLoader,
): Promise<StructureDefinition | null> {
  let current: StructureDefinition | null = start;
  const visited = new Set<string>();
  while (current) {
    if (current.derivation === 'specialization' && current.type === resourceType) {
      return current;
    }
    const baseUrl: string | undefined = typeof current.baseDefinition === 'string' ? current.baseDefinition : undefined;
    if (!baseUrl || visited.has(baseUrl)) break;
    visited.add(baseUrl);
    const parent: StructureDefinition | null = await (
      typeof sdLoader.loadReferencedProfile === 'function'
        ? sdLoader.loadReferencedProfile(baseUrl, current, fhirVersion)
        : sdLoader.loadProfile(baseUrl, fhirVersion)
    ).catch(() => null);
    if (!parent || parent.type !== resourceType) break;
    current = parent;
  }
  return current?.derivation === 'specialization' && current.type === resourceType ? current : null;
}

function hasAdditionalResourceExtension(sd: StructureDefinition): boolean {
  const extensions = (sd as unknown as { extension?: unknown }).extension;
  if (!Array.isArray(extensions)) return false;
  return extensions.some(ext => {
    if (!ext || typeof ext !== 'object' || Array.isArray(ext)) return false;
    const rec = ext as Record<string, unknown>;
    return rec.url === 'http://hl7.org/fhir/tools/StructureDefinition/additional-resource'
      && rec.valueBoolean !== false;
  });
}

export async function validateStructureDefinitionMetaRules(
  sd: StructureDefinition,
  fhirVersion: 'R4' | 'R5' | 'R6',
  sdLoader: StructureDefinitionLoader,
): Promise<ValidationIssue[]> {
  const [
    canonicalTargets,
    crpIssues,
    diffOrderIssues,
    typeCompatIssues,
    targetProfileIssues,
    obligationIssues,
    elementPropertyIssues,
    childTypeIssues,
    constraintIssues,
    targetNarrowingIssues,
  ] = await Promise.all([
    validateCanonicalTargetProfiles(sd, fhirVersion, sdLoader),
    validateSdContentReferenceProfiles(sd, fhirVersion, sdLoader),
    validateSdDifferentialElementOrder(sd, fhirVersion, sdLoader),
    validateSdTypeProfileCompatibility(sd, fhirVersion, sdLoader),
    validateSdTargetProfileResolution(sd, fhirVersion, sdLoader),
    validateSdObligationProfiles(sd, fhirVersion, sdLoader),
    validateSdElementProperties(sd, fhirVersion, sdLoader),
    validateSdChildElementTypes(sd, fhirVersion, sdLoader),
    validateSdConstraints(sd, fhirVersion, sdLoader),
    validateSdTargetProfileNarrowing(sd, fhirVersion, sdLoader),
  ]);
  return [
    ...canonicalTargets,
    ...crpIssues,
    ...diffOrderIssues,
    ...validateSdSlicingDiscriminators(sd, fhirVersion),
    ...typeCompatIssues,
    ...targetProfileIssues,
    ...obligationIssues,
    ...elementPropertyIssues,
    ...childTypeIssues,
    ...constraintIssues,
    ...targetNarrowingIssues,
  ];
}

export async function validateSpecializedConformanceResources(
  resource: Record<string, unknown>,
  fhirVersion: 'R4' | 'R5' | 'R6',
  sdLoader: StructureDefinitionLoader,
): Promise<ValidationIssue[]> {
  const [capabilityIssues, searchParamIssues, opDefIssues] = await Promise.all([
    validateCapabilityStatementSearchParams(resource, fhirVersion),
    validateSearchParameter(resource, fhirVersion, sdLoader),
    validateOperationDefinition(resource, fhirVersion, sdLoader),
  ]);
  return [...capabilityIssues, ...searchParamIssues, ...opDefIssues];
}

export type StructuralResource = Record<string, unknown>;
export type StructuralValueAtPath = (
  resource: StructuralResource,
  path: string,
) => unknown;

export interface StructuralValidationContext {
  resource: StructuralResource;
  resourceType: string;
  profileUrl?: string;
  profiles?: string[];
  fhirVersion: 'R4' | 'R5' | 'R6';
  structureDef?: StructureDefinition | null;
  getValueAtPath?: StructuralValueAtPath;
  contextQuestionnaire?: unknown;
  enclosingBundle?: Record<string, unknown>;
  launchContext?: LaunchContextMap;
  settings?: unknown;
  referenceResolver?: ((reference: string) => unknown) | null;
}

export class StructuralValidationPipeline {
  private readonly walkerTypeIndexCaches = new Map<
    'R4' | 'R5' | 'R6',
    BoundedLruCache<string, SnapshotIndex | null>
  >();
  private readonly walkerSnapshotIndexCaches = new Map<
    'R4' | 'R5' | 'R6',
    WeakMap<StructureDefinition, SnapshotIndex>
  >();
  private readonly contentReferenceElementsCache = new ContentReferenceElementsCache();

  constructor(
    private readonly sdLoader: StructureDefinitionLoader,
    private readonly validators: StructuralValidatorComponents,
  ) {}

  configureTerminologyResolution(config: Partial<TerminologyResolutionConfig>): void {
    this.validators.complexType.configureTerminologyResolution(config);
  }

  validateBundle(resource: unknown, fhirVersion: 'R4' | 'R5' | 'R6' = 'R4'): Promise<ValidationIssue[]> {
    return this.validators.bundle.validateBundle(resource, undefined, fhirVersion);
  }

  async validate(
    resourceOrContext: unknown,
    context?: StructuralValidationContext,
  ): Promise<ValidationIssue[]> {
    const { resource, ctx } = this.normalizeValidationInput(resourceOrContext, context);
    let { structureDef, profiles, getValueAtPath, settings, fhirVersion } = ctx;
    const profileUrl = ctx.profileUrl || profiles?.[0];

    const mustSupportSeverity = this.resolveMustSupportSeverity(settings);
    if (typeof resource.resourceType !== 'string' || resource.resourceType.length === 0) {
      throw new Error(
        `Invalid resource in validation context. Context keys: ${Object.keys(ctx).join(', ')}`,
      );
    }

    let profileLoadFailure: ValidationIssue | undefined;
    if (!structureDef) {
      const loaded = await this.loadStructureDefinition(
        resource,
        profileUrl,
        fhirVersion || 'R4',
      );
      structureDef = loaded.structureDef;
      profileLoadFailure = loaded.loadFailure;
    }

    if (!getValueAtPath) {
      getValueAtPath = getValueAtPathUtil;
    }

    let effectiveProfileUrl = profileUrl || structureDef?.url;
    const issues: ValidationIssue[] = [];
    if (profileLoadFailure) issues.push(profileLoadFailure);
    const incompatibleProfileType = getIncompatibleProfileResourceType(
      structureDef, resource.resourceType, fhirVersion || 'R4',
    );
    if (incompatibleProfileType) {
      const declaredProfileUrl = effectiveProfileUrl ?? `http://hl7.org/fhir/StructureDefinition/${incompatibleProfileType}`;
      const base = await this.loadStructureDefinition(resource, undefined, fhirVersion || 'R4');
      structureDef = isUsableResourceBaseProfile(base.structureDef, resource.resourceType, fhirVersion || 'R4')
        ? base.structureDef : null;
      effectiveProfileUrl = `http://hl7.org/fhir/StructureDefinition/${resource.resourceType}`;
      issues.push(createProfileResourceTypeMismatchIssue(
        declaredProfileUrl, resource.resourceType, incompatibleProfileType,
        structureDef !== null,
      ));
      if (base.loadFailure) issues.push(base.loadFailure);
    }

    if (structureDef?.snapshot?.element) {
      issues.push(...await validateStructuralSnapshot({
        structureDef, resource, effectiveProfileUrl, getValueAtPath,
        fhirVersion: fhirVersion || 'R4', deps: this.createSnapshotValidationDeps(),
        resolveReference: ctx.referenceResolver ?? undefined,
        enclosingBundle: ctx.enclosingBundle ?? (resource.resourceType === 'Bundle' ? resource : undefined),
        enforceAggregationOutsideBundles:
          isObjectRecord(settings) && typeof settings.enforceAggregationOutsideBundles === 'boolean'
            ? settings.enforceAggregationOutsideBundles
            : (fhirVersion || 'R4') === 'R4',
        mustSupportSeverity,
      }));
    }

    // Resource sanity checks do not depend on the profile snapshot.
    issues.push(...this.validateResourceIdAndArrays(
      resource,
      ctx.contextQuestionnaire,
      { warnOnUnresolvedQuestionnaireReference: true, enclosingBundle: ctx.enclosingBundle, launchContext: ctx.launchContext, forPublication: typeof ctx.settings === 'object' && ctx.settings !== null
        && 'forPublication' in ctx.settings && ctx.settings.forPublication === true },
      fhirVersion || 'R4',
    ));

    let resultIssues = issues;
    if (structureDef) {
      resultIssues = mergeChoiceTypeIssues(resultIssues, validateChoiceTypeProperties(resource, structureDef));
      resultIssues.push(...await validateAdditionalResourceDefinition(
        resource,
        structureDef,
        typeof resource.resourceType === 'string' ? resource.resourceType : '',
        fhirVersion || 'R4',
        this.sdLoader,
      ));
    }

    const ver = fhirVersion || 'R4';
    resultIssues.push(
      ...await this.validateCompliesWith(resource, ver),
      ...await validateSpecializedConformanceResources(resource, ver, this.sdLoader),
    );
    return resultIssues;
  }

  async validateRequiredFields(
    resource: StructuralResource,
    structureDef: StructureDefinition,
    profileUrl: string,
    getValueAtPath: StructuralValueAtPath,
    fhirVersion: 'R4' | 'R5' | 'R6' = 'R4',
  ): Promise<ValidationIssue[]> {
    return validateRequiredSnapshotFields({
      resource,
      structureDef,
      profileUrl,
      getValueAtPath,
      fhirVersion,
      complexTypeValidator: this.validators.complexType,
    });
  }

  validateResourceIdAndArrays(
    resource: StructuralResource,
    contextQuestionnaire?: unknown,
    options: { warnOnUnresolvedQuestionnaireReference?: boolean; enclosingBundle?: Record<string, unknown>; launchContext?: LaunchContextMap; forPublication?: boolean } = {},
    fhirVersion: 'R4' | 'R5' | 'R6' = 'R4',
  ): ValidationIssue[] {
    return validateResourceSanity(
      resource,
      {
        attachment: this.validators.attachment,
        canonicalResourceInvariant: this.validators.canonicalResourceInvariant,
        structureDefinition: this.validators.structureDefinition,
        stringSecurity: this.validators.stringSecurity,
        narrative: this.validators.narrative,
        questionnaire: this.validators.questionnaire,
      },
      contextQuestionnaire,
      options,
      fhirVersion,
    );
  }

  async validateCompliesWith(resource: unknown, fhirVersion: 'R4' | 'R5' | 'R6' = 'R4'): Promise<ValidationIssue[]> {
    if (!isObjectRecord(resource) || resource.resourceType !== 'StructureDefinition') return [];
    const sd = resource as unknown as StructureDefinition;
    const [compliesWith, metaRuleIssues] = await Promise.all([
      this.validators.compliesWith.validate(resource, fhirVersion),
      validateStructureDefinitionMetaRules(sd, fhirVersion, this.sdLoader),
    ]);
    return [...compliesWith, ...metaRuleIssues];
  }

  private normalizeValidationInput(
    resourceOrContext: unknown,
    context?: StructuralValidationContext,
  ): { resource: StructuralResource; ctx: StructuralValidationContext } {
    let resource: unknown = resourceOrContext;
    let ctx = context;
    if (!ctx && isStructuralValidationContext(resourceOrContext)) {
      ctx = resourceOrContext;
      resource = resourceOrContext.resource;
    }
    if (!isObjectRecord(resource)) throw new Error('Resource not provided or not an object');
    if (!ctx) throw new Error('Validation context not provided');
    return { resource, ctx };
  }

  private resolveMustSupportSeverity(settings: unknown): 'warning' | 'information' {
    return isObjectRecord(settings) && settings.validationStrictness === 'strict' ? 'warning' : 'information';
  }

  private async loadStructureDefinition(
    resource: StructuralResource,
    profileUrl: string | undefined,
    fhirVersion: 'R4' | 'R5' | 'R6',
  ): Promise<{ structureDef: StructureDefinition | null; loadFailure?: ValidationIssue }> {
    const profileUrlToUse = profileUrl || `http://hl7.org/fhir/StructureDefinition/${String(resource.resourceType)}`;
    try {
      return { structureDef: await this.sdLoader.loadProfile(profileUrlToUse, fhirVersion) };
    } catch (error: unknown) {
      return {
        structureDef: null,
        loadFailure: createProfileUnreadable({
          profileUrl: profileUrlToUse,
          resourceType: String(resource.resourceType ?? 'Resource'),
          reason: 'structural-profile',
          error,
        }),
      };
    }
  }

  private createSnapshotValidationDeps() {
    return {
      cardinalityValidator: this.validators.cardinality,
      typeValidator: this.validators.type,
      elementRulesValidator: this.validators.elementRules,
      complexTypeValidator: this.validators.complexType,
      mustSupportValidator: this.validators.mustSupport,
      referenceFormatValidator: this.validators.referenceFormat,
      referenceTargetValidator: this.validators.referenceTarget,
      bundleValidator: this.validators.bundle,
      questionnaireValidator: this.validators.questionnaire,
      contentReferenceElementsCache: this.contentReferenceElementsCache,
      sdLoader: this.sdLoader,
      loadStructureDefinition: (url: string, version: 'R4' | 'R5' | 'R6') => this.sdLoader.loadProfile(url, version),
      loadReferencedProfile: typeof this.sdLoader.loadReferencedProfile === 'function'
        ? (url: string, source: ProfileReferenceSource, version: 'R4' | 'R5' | 'R6') =>
          this.sdLoader.loadReferencedProfile(url, source, version)
        : undefined,
      detectUnknownElements: (
        target: StructuralResource,
        definition: StructureDefinition,
        resourceType: string,
        version: 'R4' | 'R5' | 'R6',
      ) => this.detectUnknownElements(target, definition, resourceType, version),
    };
  }

  private async detectUnknownElements(
    resource: StructuralResource,
    structureDef: StructureDefinition,
    resourceType: string,
    fhirVersion: 'R4' | 'R5' | 'R6' = 'R4',
  ): Promise<ValidationIssue[]> {
    const index = this.getWalkerSnapshotIndex(structureDef, fhirVersion);
    let typeIndexCache = this.walkerTypeIndexCaches.get(fhirVersion);
    if (!typeIndexCache) {
      typeIndexCache = new BoundedLruCache(128);
      this.walkerTypeIndexCaches.set(fhirVersion, typeIndexCache);
    }
    const deps = makeWalkerDeps(this.sdLoader, fhirVersion, typeIndexCache);
    return detectUnknownProperties(resource, index, resourceType, structureDef.url, deps);
  }

  private getWalkerSnapshotIndex(
    structureDef: StructureDefinition,
    fhirVersion: 'R4' | 'R5' | 'R6',
  ): SnapshotIndex {
    let cache = this.walkerSnapshotIndexCaches.get(fhirVersion);
    if (!cache) {
      cache = new WeakMap();
      this.walkerSnapshotIndexCaches.set(fhirVersion, cache);
    }

    const cached = cache.get(structureDef);
    if (cached) return cached;

    const index = buildSnapshotIndex(structureDef);
    cache.set(structureDef, index);
    return index;
  }
}

function isStructuralValidationContext(value: unknown): value is StructuralValidationContext {
  if (!isObjectRecord(value) || !isObjectRecord(value.resource)) return false;
  if (typeof value.resourceType !== 'string' || !isFhirVersion(value.fhirVersion)) return false;
  if (value.profileUrl !== undefined && typeof value.profileUrl !== 'string') return false;
  if (value.profiles !== undefined && (
    !Array.isArray(value.profiles) || value.profiles.some(profile => typeof profile !== 'string')
  )) return false;
  if (value.getValueAtPath !== undefined && typeof value.getValueAtPath !== 'function') return false;
  if (value.referenceResolver !== undefined && value.referenceResolver !== null
    && typeof value.referenceResolver !== 'function') return false;
  return value.structureDef === undefined || value.structureDef === null
    || isStructureDefinitionLike(value.structureDef);
}

function isFhirVersion(value: unknown): value is StructuralValidationContext['fhirVersion'] {
  return value === 'R4' || value === 'R5' || value === 'R6';
}

function isStructureDefinitionLike(value: unknown): value is StructureDefinition {
  if (!isObjectRecord(value)) return false;
  if (typeof value.url !== 'string' || typeof value.type !== 'string') return false;
  return (value.snapshot === undefined || isObjectRecord(value.snapshot))
    && (value.differential === undefined || isObjectRecord(value.differential));
}

function isObjectRecord(value: unknown): value is StructuralResource {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export class StructuralExecutor {
  private readonly validators: StructuralValidatorComponents;
  private readonly pipeline: StructuralValidationPipeline;

  constructor(
    sdLoader: StructureDefinitionLoader,
    dependencies: StructuralExecutorDependencies = {},
  ) {
    this.validators = createStructuralValidatorComponents(sdLoader, dependencies);
    this.pipeline = new StructuralValidationPipeline(sdLoader, this.validators);
  }

  configureTerminologyResolution(config: Partial<TerminologyResolutionConfig>): void {
    this.pipeline.configureTerminologyResolution(config);
  }

  validateBundle(resource: unknown, fhirVersion: 'R4' | 'R5' | 'R6' = 'R4'): Promise<ValidationIssue[]> {
    return this.pipeline.validateBundle(resource, fhirVersion);
  }

  /**
   * Validate structural aspects of a resource.
   */
  async validate(
    resourceOrContext: unknown,
    context?: StructuralValidationContext,
  ): Promise<ValidationIssue[]> {
    try {
      return await withProfileBindingPreparation(() => this.pipeline.validate(resourceOrContext, context));
    } catch {
      logger.error('[StructuralExecutor] Validation failed');
      return [createExecutorFailureIssue('structural', 'Structural')];
    }
  }

  /**
   * Validate required fields only for the validateStructure path.
   */
  async validateRequiredFields(
    resource: StructuralResource,
    structureDef: StructureDefinition,
    profileUrl: string,
    getValueAtPath: StructuralValueAtPath,
    fhirVersion: 'R4' | 'R5' | 'R6' = 'R4',
  ): Promise<ValidationIssue[]> {
    return withProfileBindingPreparation(() => this.pipeline.validateRequiredFields(
      resource,
      structureDef,
      profileUrl,
      getValueAtPath,
      fhirVersion,
    ));
  }

  /**
   * Public entry point for resource sanity checks shared by both validation paths.
   */
  validateResourceIdAndArrays(
    resource: StructuralResource,
    contextQuestionnaire?: unknown,
    options: { warnOnUnresolvedQuestionnaireReference?: boolean; enclosingBundle?: Record<string, unknown>; launchContext?: LaunchContextMap; forPublication?: boolean } = {},
    fhirVersion: 'R4' | 'R5' | 'R6' = 'R4',
  ): ValidationIssue[] {
    return this.pipeline.validateResourceIdAndArrays(
      resource,
      contextQuestionnaire,
      options,
      fhirVersion,
    );
  }

  /**
   * Public entry point for the compliesWithProfile cross-profile check.
   */
  async validateCompliesWith(
    resource: unknown,
    fhirVersion: 'R4' | 'R5' | 'R6' = 'R4',
  ): Promise<ValidationIssue[]> {
    return this.pipeline.validateCompliesWith(resource, fhirVersion);
  }
}
