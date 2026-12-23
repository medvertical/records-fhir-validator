import type { ValidationIssue } from '@records-fhir/validation-types';
import { getValidationTargets } from '../business-rules/index.js';
import { BoundedLruCache } from '../cache/bounded-lru-cache.js';
import { isRecord, resourceTypeOf } from '../core/profile-loader-utils.js';
import { ProfileReferenceUnavailableError, profileReferenceUnavailableIssue } from '../core/profile-reference-package-inventory.js';
import { getOrCreateSharedSnapshotGenerator, type SnapshotGenerator } from '../core/snapshot-generator.js';
import type { ProfileReferenceSource, StructureDefinitionLoader } from '../core/structure-definition-loader.js';
import type { StructureDefinition } from '../core/structure-definition-types.js';
import { createValidationIssue } from '../issues/index.js';
import { logger } from '../logger.js';
import { createSafeValidationFailureMessage, validationFailureMetadata } from '../utils/sensitive-logging-metadata.js';
import type { ElementRulesValidator } from './deep-profile-validator.js';
import { checkExtensionVersionRestriction, ExtensionLogicalPathCache, extractExtensionContexts, type ExtensionUsageSite, type ExtensionVersionRestriction, type NormalizedExtensionContext } from './extension-context-matching.js';
import { filterDefinitionContextForFhirVersion, getExtensionGroupsByParent, loadEmbeddedExtensionResourceScope, type EmbeddedExtensionResourceScope } from './extension-group-resolver.js';
import { extractExtensionDefinitions, loadExtensionProfile, normalizeExtensionUrlForMatching, rethrowUnavailableProfile, validateAgainstExtensionProfile, type ExtensionDefinitionContext } from './extension-profile-validation.js';
import { checkExtensionPathCardinality, checkSliceScopedExtensionCardinality, getParentSliceAncestors, getSubExtensionDefinitions, mergeSameUrlExtensionCardinality, validateExtensionInstance, validateOwnSubExtensions, walkResourceExtensions, type ExtensionInstanceValidationDependencies, type ExtensionResourceWalkOptions } from './extension-resource-walk.js';
import { isAbsoluteExtensionUrl } from './extension-structure-rules.js';
import { selectDefinitionsForResourceContext, type ExtensionDefinition, type ExtensionValidationContext } from './extension-universal-rules.js';
import { SDFHIRPathExecutor } from './sd-fhirpath-executor.js';
import type { TypeValidator } from './type-validator.js';
import type { ValueSetValidator } from './valueset-validator.js';
import type { FhirReleaseFamily } from './version-specific-use.js';

type ExtensionType = 'extension' | 'modifierExtension';

interface ProfileScopedExtensionValidationInput {
  resource: unknown;
  definitionContext: ExtensionDefinitionContext;
  context: ExtensionValidationContext;
  validateInstance: (
    extension: Record<string, unknown>,
    definition: ExtensionDefinition | undefined,
    extensionType: ExtensionType,
    elementPath: string,
  ) => Promise<ValidationIssue[]>;
}

export async function validateProfileScopedExtensionInstances({
  resource,
  definitionContext,
  context,
  validateInstance,
}: ProfileScopedExtensionValidationInput): Promise<ValidationIssue[]> {
  const issues: ValidationIssue[] = [];
  for (const [elementPath, candidatesByUrl] of definitionContext.byPath.entries()) {
    const definitionsByUrl = selectDefinitionsForResourceContext(
      candidatesByUrl,
      definitionContext.elements,
      resource,
    );
    if (definitionsByUrl.size === 0) continue;

    // A definition under a parent slice binds only that slice's repeats, so
    // its cardinality is enforced per matching parent — never per raw group.
    const unslicedDefinitions = new Map<string, ExtensionDefinition>();
    for (const [url, candidates] of candidatesByUrl.entries()) {
      const unsliced = candidates.filter(def => getParentSliceAncestors(def, definitionContext.elements).length === 0);
      if (unsliced.length > 0) {
        unslicedDefinitions.set(url, mergeSameUrlExtensionCardinality(unsliced));
      }
    }

    const parentGroups = getExtensionGroupsByParent(resource, elementPath, context.getValueAtPath);
    const instancePaths = extensionInstancePaths(resource, elementPath);
    for (const extensions of parentGroups) {
      const counts = new Map<string, number>();
      for (const extensionValue of extensions) {
        if (!isRecord(extensionValue)) continue;
        const normalizedUrl = typeof extensionValue.url === 'string'
          ? normalizeExtensionUrlForMatching(extensionValue.url)
          : undefined;
        const extensionType = elementPath.endsWith('modifierExtension')
          ? 'modifierExtension'
          : 'extension';
        const definition = normalizedUrl ? definitionsByUrl.get(normalizedUrl) : undefined;
        const instancePath = instancePaths.get(extensionValue) ?? elementPath;
        issues.push(...await validateInstance(extensionValue, definition, extensionType, instancePath));
        if (normalizedUrl) counts.set(normalizedUrl, (counts.get(normalizedUrl) || 0) + 1);
      }

      issues.push(...checkExtensionPathCardinality(
        elementPath,
        unslicedDefinitions,
        counts,
        context.profileUrl,
        resourceTypeOf(context.resource, 'Unknown'),
      ));
    }

    issues.push(...checkSliceScopedExtensionCardinality({
      elementPath,
      definitions: collectSliceScopedCandidates(candidatesByUrl, definitionContext.elements),
      elements: definitionContext.elements,
      resource,
      profileUrl: context.profileUrl,
    }));
  }
  return issues;
}

/**
 * Where each extension of `elementPath` sits in the instance, up to its own
 * position, which the url then names: `item[0].adjudication[1].extension`
 * rather than the definition's `item.adjudication.extension`.
 */
function extensionInstancePaths(resource: unknown, elementPath: string): Map<unknown, string> {
  const paths = new Map<unknown, string>();
  for (const target of getValidationTargets(resource, elementPath)) {
    if (isRecord(target.value)) paths.set(target.value, target.fullPath.replace(/\[\d+\]$/, ''));
  }
  return paths;
}

function collectSliceScopedCandidates(
  candidatesByUrl: Map<string, ExtensionDefinition[]>,
  elements: ExtensionDefinitionContext['elements'],
): Array<[string, ExtensionDefinition]> {
  const scoped: Array<[string, ExtensionDefinition]> = [];
  for (const [url, candidates] of candidatesByUrl.entries()) {
    for (const candidate of candidates) {
      if (getParentSliceAncestors(candidate, elements).length > 0) {
        scoped.push([url, candidate]);
      }
    }
  }
  return scoped;
}

function toEngineFamily(family: FhirReleaseFamily): 'R4' | 'R5' | 'R6' {
  return family === 'R4B' ? 'R4' : family;
}

export class ExtensionUrlResolver {
  private readonly inFlightLoads = new Map<string, Promise<StructureDefinition | null>>();
  constructor(private readonly sdLoader: StructureDefinitionLoader) {}

  /** A loader failure leaves extension existence undetermined. Required dependency failures propagate their receipt. */
  async resolveKnown(url: string, family: FhirReleaseFamily, source?: ProfileReferenceSource): Promise<'resolvable' | 'unresolvable' | 'undetermined'> {
    try { return await this.loadDefinition(url, family, source) ? 'resolvable' : 'unresolvable'; }
    catch (error: unknown) { rethrowUnavailableProfile(error); return 'undetermined'; }
  }

  async getDeclaredContexts(url: string, family: FhirReleaseFamily, source?: ProfileReferenceSource): Promise<NormalizedExtensionContext[] | null> {
    let definition: StructureDefinition | null;
    try { definition = await this.loadDefinition(url, family, source); }
    catch (error: unknown) { rethrowUnavailableProfile(error); return null; }
    return this.getDeclaredContextsForDefinition(definition, family);
  }

  getDeclaredContextsForDefinition(definition: StructureDefinition | null, family?: FhirReleaseFamily): NormalizedExtensionContext[] | null {
    return definition ? extractExtensionContexts(definition, family) : null;
  }

  getVersionRestrictionForDefinition(definition: StructureDefinition | null, family: FhirReleaseFamily): ExtensionVersionRestriction | null {
    return definition ? checkExtensionVersionRestriction(definition, family) : null;
  }

  async loadDefinition(url: string, family: FhirReleaseFamily, source?: ProfileReferenceSource): Promise<StructureDefinition | null> {
    if (source) return this.loadDefinitionUncached(url, family, source);
    const inFlightKey = `${family}|${url}`;
    const existing = this.inFlightLoads.get(inFlightKey);
    if (existing) return existing;
    const pending = this.loadDefinitionUncached(url, family, undefined).finally(() => {
      if (this.inFlightLoads.get(inFlightKey) === pending) {
        this.inFlightLoads.delete(inFlightKey);
      }
    });
    this.inFlightLoads.set(inFlightKey, pending);
    return pending;
  }

  private async loadDefinitionUncached(url: string, family: FhirReleaseFamily, source?: ProfileReferenceSource): Promise<StructureDefinition | null> {
    const engineFamily = toEngineFamily(family);
    const definition = await loadExtensionProfile(this.sdLoader, url, source, engineFamily);
    // R5 ships its own extensions pack (`hl7.fhir.uv.extensions.r5`), so R4-only
    // retired extensions (e.g. `valueset-system`) must not leak into R5.
    // Only R6 still lacks a dedicated bundled extensions pack.
    if (definition || engineFamily !== 'R6' || !url.startsWith('http://hl7.org/fhir/StructureDefinition/')) return definition;
    return loadExtensionProfile(this.sdLoader, url, source, 'R4');
  }
}

const MAX_NESTED_EXTENSION_DEPTH = 5;
const EXTENSION_PROFILE_CACHE_SIZE = 512;
const SUB_EXTENSION_DEFINITIONS_CACHE_SIZE = 512;

export type ExtensionValidationRuntimeDependencies = Pick<
  ExtensionInstanceValidationDependencies,
  | 'elementRulesValidator'
  | 'sdFHIRPathExecutor'
  | 'sdLoader'
  | 'typeValidator'
  | 'valueSetValidator'
> & {
  snapshotGenerator?: SnapshotGenerator;
};

export type ExtensionValidationRunResult =
  | { status: 'completed'; issues: ValidationIssue[] }
  | { status: 'failed'; issues: ValidationIssue[]; error: unknown };

/** Owns the caches and two-pass pipeline for one long-lived validator. */
export class ExtensionValidationRuntime {
  private readonly instanceValidationDependencies: ExtensionInstanceValidationDependencies;
  private readonly urlResolver: ExtensionUrlResolver;
  private readonly logicalPaths: ExtensionLogicalPathCache;
  private readonly snapshotGenerator: SnapshotGenerator;

  constructor(dependencies: ExtensionValidationRuntimeDependencies) {
    this.urlResolver = new ExtensionUrlResolver(dependencies.sdLoader);
    this.logicalPaths = new ExtensionLogicalPathCache(dependencies.sdLoader);
    this.snapshotGenerator = dependencies.snapshotGenerator ?? getOrCreateSharedSnapshotGenerator(dependencies.sdLoader);
    this.instanceValidationDependencies = {
      ...dependencies,
      snapshotGenerator: this.snapshotGenerator,
      extensionProfileCache: new BoundedLruCache<string, StructureDefinition>(
        EXTENSION_PROFILE_CACHE_SIZE,
      ),
      maxNestedExtensionDepth: MAX_NESTED_EXTENSION_DEPTH,
      subExtensionDefinitionsCache: new BoundedLruCache<string, Map<string, ExtensionDefinition>>(
        SUB_EXTENSION_DEFINITIONS_CACHE_SIZE,
      ),
    };
  }

  async validate(
    resource: unknown,
    profileSD: StructureDefinition,
    context: ExtensionValidationContext,
  ): Promise<ExtensionValidationRunResult> {
    const issues: ValidationIssue[] = [];

    try {
      const effectiveRelease: FhirReleaseFamily = context.selectedRelease
        ?? (context.fhirVersion === 'R4' && this.instanceValidationDependencies.sdLoader?.getSelectedCorePackage?.() === 'hl7.fhir.r4b.core'
          ? 'R4B'
          : context.fhirVersion);
      const effectiveContext = effectiveRelease !== context.selectedRelease
        ? { ...context, selectedRelease: effectiveRelease }
        : context;
      const definitionContext = filterDefinitionContextForFhirVersion(
        extractExtensionDefinitions(profileSD),
        effectiveContext.fhirVersion,
      );
      const knownUrls = new Set<string>(definitionContext.byUrl.keys());
      const visited = new Set<string>();
      const unownedDefinitions = new Map<string, StructureDefinition | null>();

      // Pass 1 validates universal rules and tracks paths to prevent duplicates.
      await walkResourceExtensions(
        resource,
        resourceTypeOf(resource, 'Resource'),
        effectiveContext,
        knownUrls,
        visited,
        issues,
        this.resourceWalkOptions(
          { context: effectiveContext, knownUrls, profiles: [profileSD], incomplete: false },
          issues,
          unownedDefinitions,
          definitionContext.byPath,
        ),
      );

      issues.push(...await validateProfileScopedExtensionInstances({
        resource,
        definitionContext,
        context: effectiveContext,
        validateInstance: (extension, definition, extensionType, elementPath) =>
          validateExtensionInstance(this.instanceValidationDependencies, {
            extensionValue: extension,
            definition,
            extensionType,
            elementPath,
            context: effectiveContext,
            skipUniversalChecks: true,
          }),
      }));
      return { status: 'completed', issues };
    } catch (error: unknown) {
      return { status: 'failed', issues, error };
    }
  }

  private resourceWalkOptions(
    scope: Pick<EmbeddedExtensionResourceScope, 'context' | 'knownUrls' | 'profiles' | 'incomplete'>,
    issues: ValidationIssue[],
    unownedDefinitions: Map<string, StructureDefinition | null>,
    definitionByPath?: Map<string, Map<string, ExtensionDefinition[]>>,
  ): ExtensionResourceWalkOptions {
    const sources = scope.profiles.length ? scope.profiles : scope.incomplete ? [] : [undefined];
    const owners = new Map<string, StructureDefinition | undefined>();
    const loadUnownedDefinition = async (url: string, family: FhirReleaseFamily): Promise<StructureDefinition | null> => {
      const key = `${family}|${url}`;
      if (unownedDefinitions.has(key)) return unownedDefinitions.get(key) ?? null;
      const definition = await this.urlResolver.loadDefinition(url, family);
      unownedDefinitions.set(key, definition);
      return definition;
    };
    const resolveContextDefinition = async (url: string, family: FhirReleaseFamily): Promise<StructureDefinition | null> => {
      if (!scope.knownUrls.has(url)) {
        try { return await loadUnownedDefinition(url, family); }
        catch (error: unknown) { rethrowUnavailableProfile(error); return null; }
      }
      if (owners.has(url)) {
        try { return await this.urlResolver.loadDefinition(url, family, owners.get(url)); }
        catch (error: unknown) { rethrowUnavailableProfile(error); return null; }
      }
      for (const source of sources) {
        let definition: StructureDefinition | null;
        try { definition = await this.urlResolver.loadDefinition(url, family, source); }
        catch (error: unknown) { rethrowUnavailableProfile(error); continue; }
        if (!definition) continue;
        owners.set(url, source);
        return definition;
      }
      return null;
    };
    return {
      maxNestedExtensionDepth: MAX_NESTED_EXTENSION_DEPTH,
      resolveResourceScope: async (resource, path) => {
        const embedded = await loadEmbeddedExtensionResourceScope(resource, path, scope.context, this.instanceValidationDependencies.sdLoader);
        issues.push(...embedded.issues);
        return { context: embedded.context, knownUrls: embedded.knownUrls,
          options: this.resourceWalkOptions(embedded, issues, unownedDefinitions) };
      },
      resolveExtensionUrl: async (url, family) => {
        // An instance URL is independent of the containing profile's declared dependencies.
        let resolution: 'resolvable' | 'unresolvable' | 'undetermined';
        try { resolution = await loadUnownedDefinition(url, family) ? 'resolvable' : 'unresolvable'; }
        catch (error: unknown) { rethrowUnavailableProfile(error); resolution = 'undetermined'; }
        return resolution === 'unresolvable' && scope.incomplete ? 'undetermined' : resolution;
      },
      getDeclaredContexts: async (url, family) =>
        this.urlResolver.getDeclaredContextsForDefinition(await resolveContextDefinition(url, family), family),
      getContextInvariants: async (url, family) =>
        extractExtensionContextInvariants(await resolveContextDefinition(url, family)),
      getExtensionMaxCardinality: async (url, family) =>
        extractExtensionRootMaxCardinality(await resolveContextDefinition(url, family)),
      getVersionRestriction: async (url, family) =>
        this.urlResolver.getVersionRestrictionForDefinition(await resolveContextDefinition(url, family), family),
      resolveLogicalPaths: site => this.logicalPaths.resolve(site, scope.context.fhirVersion),
      isCoveredByProfileScope: async (url, site, extensionType) => {
        if (site.attachment === 'nested-extension') {
          const parentUrl = site.parentExtensionUrl;
          if (!parentUrl || !isAbsoluteExtensionUrl(parentUrl)) return false;
          const family = scope.context.selectedRelease ?? scope.context.fhirVersion;
          const parentDef = await resolveContextDefinition(parentUrl, family);
          if (!parentDef) return false;
          const subDefs = await getSubExtensionDefinitions(
            parentUrl,
            scope.context.fhirVersion,
            this.instanceValidationDependencies.sdLoader,
            this.instanceValidationDependencies.subExtensionDefinitionsCache,
            null,
            this.snapshotGenerator,
            parentDef,
          );
          return Boolean(subDefs?.has(normalizeExtensionUrlForMatching(url)));
        }
        return isPathCoveredByDefinitionContext(definitionByPath, url, site, extensionType);
      },
      validateAgainstDefinition: async (extension, url, path, extensionType) => {
        if (!sources.length) return [];
        const context = scope.context;
        const definitionKey = `${context.selectedRelease ?? context.fhirVersion}|${url}`;
        const hasPreloaded = unownedDefinitions.has(definitionKey);
        const preloadedDefinition = hasPreloaded ? unownedDefinitions.get(definitionKey) ?? null : undefined;
        if (preloadedDefinition === null) return [];
        return [
          ...await validateAgainstExtensionProfile({ extension, extensionType, profileUrl: url, path, context,
            referencingProfile: null,
            preloadedDefinition,
            sdLoader: this.instanceValidationDependencies.sdLoader,
            typeValidator: this.instanceValidationDependencies.typeValidator,
            valueSetValidator: this.instanceValidationDependencies.valueSetValidator,
            elementRulesValidator: this.instanceValidationDependencies.elementRulesValidator,
            profileCache: this.instanceValidationDependencies.extensionProfileCache,
            sdFHIRPathExecutor: this.instanceValidationDependencies.sdFHIRPathExecutor,
            snapshotGenerator: this.snapshotGenerator,
          }),
          ...await validateOwnSubExtensions(
            this.instanceValidationDependencies, extension, url, path, context, null, preloadedDefinition,
          ),
        ];
      },
    };
  }
}

function extractExtensionContextInvariants(definition: StructureDefinition | null): readonly string[] | null {
  if (!definition || !Array.isArray(definition.contextInvariant) || definition.contextInvariant.length === 0) {
    return null;
  }
  const invariants = definition.contextInvariant.filter(
    (item): item is string => typeof item === 'string' && item.trim().length > 0,
  );
  return invariants.length > 0 ? invariants : null;
}

const ROOT_MAX_CARDINALITY_EXEMPT_EXTENSIONS = new Set([
  // hl7.fhir.uv.extensions.r4#5.3.0/5.4.0 declares Extension.max = "1" on textLink,
  // but textLink is repeatable on a single Narrative in IPS bundles and fhir-test-cases.
  'http://hl7.org/fhir/StructureDefinition/textLink',
  // hl7.fhir.r4b.core#4.3.0 and hl7.fhir.r5.core#5.0.0 publish hundreds of core
  // StructureDefinitions with duplicate identical elementdefinition-translatable
  // extensions on ElementDefinition, inherited by derived profile snapshots even
  // though hl7.fhir.uv.extensions declares Extension.max = "1".
  'http://hl7.org/fhir/StructureDefinition/elementdefinition-translatable',
]);

function extractExtensionRootMaxCardinality(definition: StructureDefinition | null): number | null {
  if (!definition) return null;
  if (definition.url && ROOT_MAX_CARDINALITY_EXEMPT_EXTENSIONS.has(definition.url)) return null;
  const root = definition.snapshot?.element?.find(el => el.path === 'Extension')
    ?? definition.differential?.element?.find(el => el.path === 'Extension');
  if (!root || typeof root.max !== 'string' || root.max === '*') return null;
  if (!/^\d+$/.test(root.max)) return null;
  return Number.parseInt(root.max, 10);
}

function isPathCoveredByDefinitionContext(
  byPath: Map<string, Map<string, ExtensionDefinition[]>> | undefined,
  url: string,
  site: ExtensionUsageSite,
  extensionType: 'extension' | 'modifierExtension',
): boolean {
  if (!byPath || byPath.size === 0) return false;
  const normalizedUrl = normalizeExtensionUrlForMatching(url);
  const targetPath = `${site.elementPath}.${extensionType}`;
  if (byPath.get(targetPath)?.has(normalizedUrl)) return true;
  for (const [definedPath, urls] of byPath.entries()) {
    if (!urls.has(normalizedUrl)) continue;
    if (matchesChoiceElementPath(definedPath, targetPath)) return true;
  }
  return false;
}

function matchesChoiceElementPath(definedPath: string, targetPath: string): boolean {
  if (!definedPath.includes('[x]')) return false;
  const definedSegments = definedPath.split('.');
  const targetSegments = targetPath.split('.');
  if (definedSegments.length !== targetSegments.length) return false;
  for (let i = 0; i < definedSegments.length; i++) {
    const expected = definedSegments[i];
    const actual = targetSegments[i];
    if (expected === actual) continue;
    if (expected.endsWith('[x]')) {
      const stem = expected.slice(0, -3);
      if (actual.startsWith(stem) && /^[A-Z]/.test(actual.slice(stem.length))) continue;
    }
    return false;
  }
  return true;
}

export type { ExtensionDefinition, ExtensionValidationContext } from './extension-universal-rules.js';

export class ExtensionValidator {
  private readonly runtime: ExtensionValidationRuntime;

  constructor(
    sdLoader: StructureDefinitionLoader,
    typeValidator: TypeValidator,
    valueSetValidator: ValueSetValidator,
    elementRulesValidator: ElementRulesValidator,
    sdFHIRPathExecutor: SDFHIRPathExecutor = new SDFHIRPathExecutor(),
  ) {
    this.runtime = new ExtensionValidationRuntime({
      sdLoader,
      typeValidator,
      valueSetValidator,
      elementRulesValidator,
      sdFHIRPathExecutor,
    });
  }

  async validateExtensions(
    resource: unknown,
    profileSD: StructureDefinition,
    context: ExtensionValidationContext
  ): Promise<ValidationIssue[]> {
    const result = await this.runtime.validate(resource, profileSD, context);
    if (result.status === 'completed') return result.issues;
    if (result.error instanceof ProfileReferenceUnavailableError) {
      result.issues.push(profileReferenceUnavailableIssue(result.error, `${resourceTypeOf(resource, 'Unknown')}.extension`));
      return result.issues;
    }

    logger.error(
      '[ExtensionValidator] Extension validation failed',
      validationFailureMetadata(result.error),
    );
    result.issues.push(createValidationIssue({
      code: 'profile-extension-validation-error',
      path: 'extension',
      resourceType: resourceTypeOf(resource, 'Unknown'),
      customMessage: createSafeValidationFailureMessage('Extension validation'),
    }));
    return result.issues;
  }
}
