import { BoundedLruCache } from '../cache/bounded-lru-cache.js';
import { resourceTypeOf } from '../core/fhir-resource.js';
import { getOrCreateSharedSnapshotGenerator, type SnapshotGenerator } from '../core/snapshot-generator.js';
import type { StructureDefinition } from '../core/structure-definition-types.js';
import type { ValidationIssue } from '@records-fhir/validation-types';
import { validateAgainstExtensionProfile } from './extension-profile-validation.js';
import {
  extractExtensionDefinitions,
  normalizeExtensionUrlForMatching,
} from './extension-definition-extractor.js';
import {
  type ExtensionInstanceValidationDependencies,
  validateExtensionInstance,
  validateOwnSubExtensions,
} from './extension-instance-validation.js';
import { validateProfileScopedExtensionInstances } from './extension-profile-scope-validation.js';
import { walkResourceExtensions, type ExtensionResourceWalkOptions } from './extension-resource-walk.js';
import { loadEmbeddedExtensionResourceScope, type EmbeddedExtensionResourceScope } from './extension-embedded-resource-scope.js';
import type { ExtensionUsageSite } from './extension-context-matching.js';
import { isAbsoluteExtensionUrl } from './extension-structure-rules.js';
import { getSubExtensionDefinitions } from './extension-subdefinition-loader.js';
import type { ExtensionDefinition, ExtensionValidationContext } from './extension-types.js';
import { ExtensionLogicalPathCache } from './extension-logical-paths.js';
import { rethrowUnavailableProfile } from './extension-profile-cache.js';
import { ExtensionUrlResolver } from './extension-url-resolver.js';
import {
  filterDefinitionContextForFhirVersion,
} from './extension-version-filter.js';
import type { FhirReleaseFamily } from './version-specific-use.js';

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
