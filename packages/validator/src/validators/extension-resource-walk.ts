import type { ValidationIssue } from '@records-fhir/validation-types';
import { getValidationTargets, type ValidationTarget } from '../business-rules/element-validation-targets.js';
import type { BoundedLruCache } from '../cache/bounded-lru-cache.js';
import { resolveFhirSegmentValue } from '../core/fhir-primitive-sidecar.js';
import { isPreparedProfileDefinition } from '../core/prepared-profile-definitions.js';
import { isFhirResource, isRecord, resourceTypeOf } from '../core/profile-loader-utils.js';
import { ProfileReferenceUnavailableError, profileReferenceUnavailableIssue } from '../core/profile-reference-package-inventory.js';
import { getOrCreateSharedSnapshotGenerator, type SnapshotGenerator } from '../core/snapshot-generator.js';
import type { ProfileReferenceSource, StructureDefinitionLoader } from '../core/structure-definition-loader.js';
import type { ElementDefinition, StructureDefinition } from '../core/structure-definition-types.js';
import { createValidationIssue } from '../issues/index.js';
import { logger } from '../logger.js';
import { copyProfilePackageProvenance } from '../package/canonical-pin-context.js';
import { KNOWN_FHIR_RESOURCE_TYPES } from '../reference/reference-resource-types.js';
import { profileCanonicalMetadata, validationFailureMetadata } from '../utils/sensitive-logging-metadata.js';
import { createSliceDefinitionMatcher } from './constraint-slice-targets.js';
import type { ExtensionUsageSite, ExtensionVersionRestriction, NormalizedExtensionContext } from './extension-context-matching.js';
import { filterDefinitionsForFhirVersion, unprofiledResourceDefinition } from './extension-group-resolver.js';
import { definitionReferencingProfile, extensionDefinitionCacheKey, extractSubExtensionDefinitions, loadExtensionProfile, normalizeExtensionUrlForMatching, rethrowUnavailableProfile, validateExtensionInstanceRules, type ExtensionInstanceRuleDependencies, type ExtensionProfileCache } from './extension-profile-validation.js';
import { isAbsoluteExtensionUrl } from './extension-structure-rules.js';
import { validateUniversalExtensionRules, type ExtensionDefinition, type ExtensionValidationContext } from './extension-universal-rules.js';
import type { FhirReleaseFamily } from './version-specific-use.js';

export interface ExtensionResourceWalkOptions {
  resolveResourceScope?(resource: Record<string, unknown> & { resourceType: string }, path: string): Promise<ExtensionResourceWalkScope>;
  maxNestedExtensionDepth: number;
  resolveExtensionUrl(
    url: string,
    fhirVersion: FhirReleaseFamily,
  ): Promise<'resolvable' | 'unresolvable' | 'undetermined'>;
  getDeclaredContexts(
    url: string,
    fhirVersion: FhirReleaseFamily,
  ): Promise<NormalizedExtensionContext[] | null>;
  getContextInvariants?(
    url: string,
    fhirVersion: FhirReleaseFamily,
  ): Promise<readonly string[] | null>;
  getExtensionMaxCardinality?(
    url: string,
    fhirVersion: FhirReleaseFamily,
  ): Promise<number | null>;
  getVersionRestriction?(
    url: string,
    fhirVersion: FhirReleaseFamily,
  ): Promise<ExtensionVersionRestriction | null>;
  resolveLogicalPaths?(site: ExtensionUsageSite): Promise<readonly string[] | null>;
  isCoveredByProfileScope?(
    url: string,
    site: ExtensionUsageSite,
    extensionType: 'extension' | 'modifierExtension',
  ): Promise<boolean> | boolean;
  validateAgainstDefinition?(
    extension: Record<string, unknown>,
    url: string,
    path: string,
    extensionType: 'extension' | 'modifierExtension',
  ): Promise<ValidationIssue[]>;
}

export interface ExtensionResourceWalkScope {
  context: ExtensionValidationContext;
  knownUrls: Set<string>;
  options: ExtensionResourceWalkOptions;
}

interface WalkSite {
  resourceType: string;
  elementPath: string;
  parentExtensionUrl?: string;
}

export async function walkResourceExtensions(
  value: unknown,
  basePath: string,
  context: ExtensionValidationContext,
  knownUrls: Set<string>,
  visited: Set<string>,
  issues: ValidationIssue[],
  options: ExtensionResourceWalkOptions,
): Promise<void> {
  const rootSite: WalkSite = { resourceType: basePath, elementPath: basePath };
  const rootScope = { context, knownUrls, options };
  const pending: Array<{ value: unknown; path: string; site: WalkSite; scope: ExtensionResourceWalkScope }> =
    [{ value, path: basePath, site: rootSite, scope: rootScope }];
  const seen = new WeakSet<object>();

  while (pending.length > 0) {
    const current = pending.pop()!;
    if (current.value === null || typeof current.value !== 'object') continue;
    if (seen.has(current.value)) continue;
    seen.add(current.value);

    if (Array.isArray(current.value)) {
      for (let index = current.value.length - 1; index >= 0; index--) {
        pending.push({
          value: current.value[index],
          path: `${current.path}[${index}]`,
          site: current.site,
          scope: current.scope,
        });
      }
      continue;
    }

    const record = current.value as Record<string, unknown>;
    let scope = current.scope;
    const slot = record !== value && isFhirResource(record)
      ? resourceSlot(current.site.elementPath, scope.context.profileSD) : false;
    const embeddedResource = slot !== false;
    if (embeddedResource && isFhirResource(record)) {
      if (!containsExtensionWork(record)) continue;
      scope = slot === true && scope.options.resolveResourceScope
        ? await scope.options.resolveResourceScope(record, current.path)
        : undeterminedEmbeddedScope(record, current.path, scope, issues);
    }
    // Contained and Bundle-entry resources start a new context root.
    const site = (record === value || embeddedResource) && typeof record.resourceType === 'string'
      ? { resourceType: record.resourceType, elementPath: record.resourceType }
      : current.site;
    const keys = Object.keys(record);
    for (let keyIndex = keys.length - 1; keyIndex >= 0; keyIndex--) {
      const key = keys[keyIndex];
      if (key === 'resourceType') continue;
      const child = record[key];
      const isExtensionArray = (key === 'extension' || key === 'modifierExtension')
        && Array.isArray(child);
      if (!isExtensionArray) {
        // Primitive-extension sidecars (`_birthDate`) attach to the primitive
        // element itself: FHIRPath and the reference validator address them
        // as `Patient.birthDate.extension[0]`, so the underscore is no segment.
        const segment = key.replace(/^_/, '');
        const { parentExtensionUrl: _parentExtensionUrl, ...descendantSite } = site;
        pending.push({
          value: child,
          path: `${current.path}.${segment}`,
          site: { ...descendantSite, elementPath: `${site.elementPath}.${segment}` },
          scope,
        });
        continue;
      }

      const attachmentSite: ExtensionUsageSite = {
        ...site,
        attachment: site.elementPath === site.resourceType ? 'resource-root' : 'element',
      };
      const extensionType = key === 'modifierExtension' ? 'modifierExtension' : 'extension';
      for (let index = 0; index < child.length; index++) {
        const extensionPath = `${current.path}.${key}[${index}]`;
        visited.add(extensionPath);
        issues.push(...await validateUniversalExtensionRules({
          extension: child[index],
          extensionType,
          path: extensionPath,
          knownUrls: scope.knownUrls,
          context: scope.context,
          visited,
          depth: 0,
          maxNestedExtensionDepth: scope.options.maxNestedExtensionDepth,
          resolveExtensionUrl: scope.options.resolveExtensionUrl,
          getDeclaredContexts: scope.options.getDeclaredContexts,
          getContextInvariants: scope.options.getContextInvariants,
          getVersionRestriction: scope.options.getVersionRestriction,
          resolveLogicalPaths: scope.options.resolveLogicalPaths,
          parentElement: record,
          isCoveredByProfileScope: scope.options.isCoveredByProfileScope,
          validateAgainstDefinition: scope.options.validateAgainstDefinition,
          site: attachmentSite,
        }));
        enqueueExtensionValueChildren(
          child[index],
          extensionPath,
          scope,
          pending,
          0,
          scope.options.maxNestedExtensionDepth,
        );
      }
      issues.push(...await checkUnslicedExtensionArrayMaxCardinality(
        child,
        `${current.path}.${key}`,
        attachmentSite,
        extensionType,
        scope,
      ));
    }
  }
}

interface PendingWalkEntry {
  value: unknown;
  path: string;
  site: WalkSite;
  scope: ExtensionResourceWalkScope;
}

/**
 * Extensions carried inside an extension's `value[x]` (e.g. `valueAddress.extension`)
 * or primitive `_value*` / `_url` / `_id` sidecar are not visited by
 * `validateUniversalExtensionRules`, so enqueue those children for normal traversal.
 */
function enqueueExtensionValueChildren(
  extension: unknown,
  extensionPath: string,
  scope: ExtensionResourceWalkScope,
  pending: PendingWalkEntry[],
  depth: number,
  maxDepth: number,
): void {
  if (!isRecord(extension)) return;
  const keys = Object.keys(extension);
  for (let i = keys.length - 1; i >= 0; i--) {
    const subKey = keys[i];
    if (subKey === 'url' || subKey === 'id' || subKey === 'extension' || subKey === 'modifierExtension') {
      continue;
    }
    const subValue = extension[subKey];
    if (subValue === null || typeof subValue !== 'object') continue;
    const segment = subKey.replace(/^_/, '');
    pending.push({
      value: subValue,
      path: `${extensionPath}.${segment}`,
      site: {
        resourceType: 'Extension',
        elementPath: `Extension.${segment}`,
        ...(typeof extension.url === 'string' ? { parentExtensionUrl: extension.url } : {}),
      },
      scope,
    });
  }
  if (Array.isArray(extension.extension) && depth < maxDepth) {
    for (let i = extension.extension.length - 1; i >= 0; i--) {
      enqueueExtensionValueChildren(
        extension.extension[i],
        `${extensionPath}.extension[${i}]`,
        scope,
        pending,
        depth + 1,
        maxDepth,
      );
    }
  }
}

async function checkUnslicedExtensionArrayMaxCardinality(
  extensions: unknown[],
  arrayPath: string,
  site: ExtensionUsageSite,
  extensionType: 'extension' | 'modifierExtension',
  scope: ExtensionResourceWalkScope,
): Promise<ValidationIssue[]> {
  if (extensions.length <= 1 || !scope.options.getExtensionMaxCardinality) return [];
  const counts = new Map<string, number>();
  for (const item of extensions) {
    if (!isRecord(item) || typeof item.url !== 'string') continue;
    if (!isAbsoluteExtensionUrl(item.url) || item.url.includes('|')) continue;
    counts.set(item.url, (counts.get(item.url) ?? 0) + 1);
  }
  const issues: ValidationIssue[] = [];
  const family = scope.context.selectedRelease ?? scope.context.fhirVersion;
  const resourceType = resourceTypeOf(scope.context.resource, 'Unknown');
  for (const [url, count] of counts.entries()) {
    if (count <= 1) continue;
    try {
      const covered = scope.options.isCoveredByProfileScope
        ? await scope.options.isCoveredByProfileScope(url, site, extensionType)
        : scope.knownUrls.has(url);
      if (covered) continue;
      const max = await scope.options.getExtensionMaxCardinality(url, family);
      if (max !== null && count > max) {
        issues.push(createValidationIssue({
          code: 'profile-extension-max-cardinality',
          path: arrayPath,
          resourceType,
          profile: scope.context.profileUrl,
          messageParams: { url, found: count, max: String(max) },
        }));
      }
    } catch (error: unknown) {
      if (!(error instanceof ProfileReferenceUnavailableError)) throw error;
      issues.push(profileReferenceUnavailableIssue(error, arrayPath));
    }
  }
  return issues;
}

function containsExtensionWork(root: object): boolean {
  const pending: unknown[] = [root];
  const seen = new WeakSet<object>();
  while (pending.length) {
    const current = pending.pop();
    if (!current || typeof current !== 'object' || seen.has(current)) continue;
    seen.add(current);
    if (Array.isArray(current)) {
      for (const child of current) pending.push(child);
      continue;
    }
    for (const [key, child] of Object.entries(current)) {
      if ((key === 'extension' || key === 'modifierExtension') && Array.isArray(child) && child.length) return true;
      pending.push(child);
    }
  }
  return false;
}

function resourceSlot(path: string, profile: StructureDefinition): boolean | undefined {
  const elements = (profile.snapshot?.element ?? profile.differential?.element ?? []).filter(element => element.path === path);
  const types = elements.flatMap(element => element.type ?? []);
  if (!types.length) return undefined;
  // The reference parser's index also accepts datatype names; they do not introduce resource ownership.
  const nonResources = new Set(['Element', 'BackboneElement', 'Narrative', 'Signature']);
  const resources = types.filter(type => KNOWN_FHIR_RESOURCE_TYPES.has(type.code) && !nonResources.has(type.code));
  return resources.length === types.length ? true : resources.length ? undefined : false;
}

function undeterminedEmbeddedScope(
  resource: Record<string, unknown> & { resourceType: string }, path: string,
  parent: ExtensionResourceWalkScope, issues: ValidationIssue[],
): ExtensionResourceWalkScope {
  const profileSD = unprofiledResourceDefinition(resource.resourceType);
  issues.push(profileReferenceUnavailableIssue(new ProfileReferenceUnavailableError({
    canonical: profileSD.url, cause: 'embedded-extension-owner-undetermined',
  }), path));
  return { knownUrls: new Set(), context: { ...parent.context, resource, profileSD,
    rootResource: parent.context.rootResource ?? parent.context.resource, profileUrl: profileSD.url },
    options: { maxNestedExtensionDepth: parent.options.maxNestedExtensionDepth,
      resolveExtensionUrl: async () => 'undetermined', getDeclaredContexts: async () => null } };
}

/** Frozen prepared definitions never mutate, so sub-extension extraction is keyed by object identity. */
const preparedSubDefinitions = new WeakMap<StructureDefinition, Map<string, ExtensionDefinition>>();

/**
 * Load and cache the nested definitions owned by one extension profile;
 * undefined when the profile itself cannot be loaded.
 */
export async function getSubExtensionDefinitions(
  parentProfileUrl: string,
  fhirVersion: 'R4' | 'R5' | 'R6',
  sdLoader: StructureDefinitionLoader,
  cache: ExtensionProfileCache<Map<string, ExtensionDefinition>>,
  referencingProfile?: ProfileReferenceSource | null,
  snapshotGenerator?: SnapshotGenerator,
  preloadedDefinition?: StructureDefinition | null,
): Promise<Map<string, ExtensionDefinition> | undefined> {
  let parentSD: StructureDefinition | null = null;
  if (preloadedDefinition !== undefined) {
    parentSD = preloadedDefinition;
  } else {
    try {
      parentSD = await loadExtensionProfile(sdLoader, parentProfileUrl, referencingProfile, fhirVersion);
    } catch (error: unknown) {
      rethrowUnavailableProfile(error);
      logger.warn('[ExtensionValidator] Failed to load parent extension profile', {
        ...profileCanonicalMetadata(parentProfileUrl),
        ...validationFailureMetadata(error),
      });
    }
  }

  if (!parentSD) return undefined;
  const suppliedSnapshot = Boolean(parentSD.snapshot?.element?.length);
  if (suppliedSnapshot) {
    const immutable = isPreparedProfileDefinition(parentSD) && Object.isFrozen(parentSD);
    if (immutable) {
      const cached = preparedSubDefinitions.get(parentSD);
      if (cached) return cached;
    }
    const result = extractSubExtensionDefinitions(parentSD);
    if (immutable) preparedSubDefinitions.set(parentSD, result);
    logger.debug('[ExtensionValidator] Extracted sub-extension definitions', {
      ...profileCanonicalMetadata(parentProfileUrl),
      definitionCount: result.size,
    });
    return result;
  }

  let derivedKey: string | undefined;
  if (parentSD.differential?.element?.length) {
    const cacheKey = extensionDefinitionCacheKey(parentSD, fhirVersion);
    const generator = snapshotGenerator ?? getOrCreateSharedSnapshotGenerator(sdLoader);
    const { elements, resultKey, ownerKey } = await generator.generateSnapshotWithKey(parentSD, { fhirVersion });
    derivedKey = resultKey ? `${cacheKey}|${ownerKey}|${resultKey}` : undefined;
    const cachedDerived = derivedKey ? cache.get(derivedKey) : undefined;
    if (cachedDerived) return cachedDerived;
    const materialized = { ...parentSD, snapshot: { element: elements } };
    copyProfilePackageProvenance(parentSD, materialized);
    parentSD = materialized;
  }
  const result = extractSubExtensionDefinitions(parentSD);
  if (derivedKey) cache.set(derivedKey, result);
  logger.debug('[ExtensionValidator] Extracted sub-extension definitions', {
    ...profileCanonicalMetadata(parentProfileUrl),
    definitionCount: result.size,
  });
  return result;
}

export function checkExtensionPathCardinality(
  elementPath: string,
  definitionsByUrl: Map<string, ExtensionDefinition>,
  counts: Map<string, number>,
  profileUrl: string,
  resourceType = 'Unknown',
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];

  for (const [url, def] of definitionsByUrl.entries()) {
    const count = counts.get(url) ?? 0;

    if (def.min > 0 && count < def.min) {
      issues.push(createValidationIssue({
        code: 'profile-extension-min-cardinality',
        path: elementPath,
        resourceType,
        profile: profileUrl,
        messageParams: { url, found: count, min: def.min },
        target: {
          path: elementPath,
          elementId: elementPath,
          extensionUrl: url,
        },
      }));
    }

    if (def.max !== '*') {
      const maxNum = parseInt(def.max, 10);
      if (!Number.isNaN(maxNum) && count > maxNum) {
        issues.push(createValidationIssue({
          code: 'profile-extension-max-cardinality',
          path: elementPath,
          resourceType,
          profile: profileUrl,
          messageParams: { url, found: count, max: def.max },
          target: {
            path: elementPath,
            elementId: elementPath,
            extensionUrl: url,
          },
        }));
      }
    }
  }

  return issues;
}

/**
 * Multiple slices on the same extension path may share one canonical extension
 * URL (for example ISO 3166 vs. Anlage 8 codedString country extensions). Sum
 * their bounds for aggregate URL cardinality checks so sibling slices do not
 * trip a single slice's `max: 1` limit.
 */
export function mergeSameUrlExtensionCardinality(definitions: readonly ExtensionDefinition[]): ExtensionDefinition {
  if (definitions.length === 1) return definitions[0];
  let min = 0;
  let maxSum: number | '*' = 0;
  for (const def of definitions) {
    min += def.min;
    if (maxSum === '*') continue;
    if (def.max === '*') {
      maxSum = '*';
      continue;
    }
    const parsed = parseInt(def.max, 10);
    maxSum = Number.isNaN(parsed) ? '*' : maxSum + parsed;
  }
  return {
    ...definitions[0],
    min,
    max: maxSum === '*' ? '*' : String(maxSum),
  };
}

/**
 * A relative url inside an extension can only name one of that extension's
 * own sub-extensions; the reference validator rejects any other, also under
 * an extension that defines none. Absolute urls name extensions of their own
 * and are checked as such.
 */
export function undefinedSubExtensionIssues(
  extension: Record<string, unknown>,
  definedUrls: ReadonlySet<string>,
  profileUrl: string,
  extensionPath: string,
  resourceType: string,
): ValidationIssue[] {
  if (!Array.isArray(extension.extension)) return [];
  return extension.extension.flatMap(nested => {
    const url = isRecord(nested) && typeof nested.url === 'string' ? nested.url : undefined;
    if (!url || isAbsoluteExtensionUrl(url) || definedUrls.has(normalizeExtensionUrlForMatching(url))) return [];
    return [createValidationIssue({
      code: 'profile-extension-subextension-invalid',
      path: `${extensionPath}.extension[url='${url}']`,
      resourceType,
      profile: profileUrl,
      customMessage: `Sub-extension url '${url}' is not defined by the Extension ${profileUrl}`,
      details: { url, extension: profileUrl, definedSubExtensions: [...definedUrls] },
    })];
  });
}

export interface ExtensionInstanceValidationDependencies extends ExtensionInstanceRuleDependencies {
  maxNestedExtensionDepth: number;
  subExtensionDefinitionsCache: BoundedLruCache<string, Map<string, ExtensionDefinition>>;
}

interface ExtensionInstanceValidationInput {
  context: ExtensionValidationContext;
  definition: ExtensionDefinition | undefined;
  depth?: number;
  elementPath: string;
  extensionType: 'extension' | 'modifierExtension';
  extensionValue: unknown;
  skipUniversalChecks?: boolean;
}

export async function validateExtensionInstance(
  dependencies: ExtensionInstanceValidationDependencies,
  input: ExtensionInstanceValidationInput,
): Promise<ValidationIssue[]> {
  const issues: ValidationIssue[] = [];
  const resourceType = resourceTypeOf(input.context.resource, 'Unknown');
  const extension = isRecord(input.extensionValue) ? input.extensionValue : null;
  const url = typeof extension?.url === 'string' ? extension.url : undefined;
  const extensionPath = `${input.elementPath}[url='${url ?? 'unknown'}']`;
  if (!extension || !url) {
    if (!input.skipUniversalChecks) {
      issues.push(createValidationIssue({
        code: 'profile-extension-url-missing',
        path: input.elementPath,
        resourceType,
        messageParams: { extensionType: input.extensionType },
      }));
    }
    return issues;
  }
  issues.push(...await validateExtensionInstanceRules(
    dependencies,
    {
      context: input.context,
      definition: input.definition,
      extension,
      extensionPath,
      extensionType: input.extensionType,
      skipUniversalChecks: input.skipUniversalChecks ?? false,
      url,
    },
  ));
  issues.push(...await validateNestedExtensions(
    dependencies,
    extension,
    input.definition,
    extensionPath,
    input.context,
    input.depth ?? 0,
    input.skipUniversalChecks ?? false,
  ));
  return issues;
}

/**
 * Holds an extension the resource's profile does not slice to its own
 * definition below the top level, as the reference validator does whatever
 * profile the resource declares: each sub-extension against the slice of its
 * url, value type included, and the slices' cardinality. The universal rules
 * the resource walk already applied are not repeated.
 */
export function validateOwnSubExtensions(
  dependencies: ExtensionInstanceValidationDependencies,
  extension: Record<string, unknown>,
  profileUrl: string,
  extensionPath: string,
  context: ExtensionValidationContext,
  referencingProfile: ProfileReferenceSource | null = context.profileSD,
  preloadedDefinition?: StructureDefinition | null,
): Promise<ValidationIssue[]> {
  const definition: ExtensionDefinition = { url: profileUrl, path: 'Extension', min: 0, max: '*', profileUrl };
  return validateNestedExtensions(
    dependencies, extension, definition, extensionPath, context, 0, true, referencingProfile, preloadedDefinition,
  );
}

async function validateNestedExtensions(
  dependencies: ExtensionInstanceValidationDependencies,
  extension: Record<string, unknown>,
  definition: ExtensionDefinition | undefined,
  extensionPath: string,
  context: ExtensionValidationContext,
  depth: number,
  skipUniversalChecks = false,
  referencingProfile?: ProfileReferenceSource | null,
  preloadedDefinition?: StructureDefinition | null,
): Promise<ValidationIssue[]> {
  if (extension.extension !== undefined && !Array.isArray(extension.extension)) return [];
  const nestedExtensions = Array.isArray(extension.extension) ? extension.extension : [];
  const resourceType = resourceTypeOf(context.resource, 'Unknown');
  if (nestedExtensions.length > 0 && depth >= dependencies.maxNestedExtensionDepth) {
    return [createValidationIssue({
      code: 'profile-extension-max-depth',
      path: extensionPath,
      resourceType,
      messageParams: {
        url: extension.url,
        maxDepth: dependencies.maxNestedExtensionDepth,
      },
    })];
  }
  const issues: ValidationIssue[] = [];
  let definitions: Map<string, ExtensionDefinition> | undefined;
  try {
  definitions = definition?.profileUrl
    ? await getSubExtensionDefinitions(
      definition.profileUrl,
      context.fhirVersion,
      dependencies.sdLoader,
      dependencies.subExtensionDefinitionsCache,
      referencingProfile === undefined ? definitionReferencingProfile(definition, context.profileSD) : referencingProfile,
      dependencies.snapshotGenerator,
      preloadedDefinition,
    )
    : undefined;
  } catch (error: unknown) {
    if (!(error instanceof ProfileReferenceUnavailableError)) throw error;
    issues.push(profileReferenceUnavailableIssue(error, extensionPath));
  }
  const compatible = filterDefinitionsForFhirVersion(
    definitions ?? new Map<string, ExtensionDefinition>(),
    context.fhirVersion,
  );
  const nestedCounts = new Map<string, number>();
  for (const nestedValue of nestedExtensions) {
    const nested = isRecord(nestedValue) ? nestedValue : null;
    const nestedUrl = typeof nested?.url === 'string' ? nested.url : undefined;
    const normalizedUrl = nestedUrl
      ? normalizeExtensionUrlForMatching(nestedUrl)
      : undefined;
    if (normalizedUrl) {
      nestedCounts.set(normalizedUrl, (nestedCounts.get(normalizedUrl) ?? 0) + 1);
    }
    issues.push(...await validateExtensionInstance(dependencies, {
      context,
      definition: normalizedUrl ? compatible.get(normalizedUrl) : undefined,
      depth: depth + 1,
      elementPath: `${extensionPath}.extension`,
      extensionType: 'extension',
      extensionValue: nestedValue,
      skipUniversalChecks,
    }));
  }
  if (definition?.profileUrl && definitions) {
    issues.push(...undefinedSubExtensionIssues(
      extension,
      new Set(compatible.keys()),
      definition.profileUrl,
      extensionPath,
      resourceType,
    ));
  }
  if (compatible.size > 0) {
    issues.push(...checkExtensionPathCardinality(
      `${extensionPath}.extension`,
      compatible,
      nestedCounts,
      definition?.profileUrl ?? context.profileUrl,
      resourceType,
    ));
  }
  return issues;
}

/**
 * Slice ancestors ABOVE the extension element itself. A definition whose id
 * is `Task.input:AttachmentsNeeded.extension:paLineNumber` is only binding
 * for `Task.input` repeats that belong to the AttachmentsNeeded slice, so
 * its min/max must never be enforced against sibling slices' repeats.
 */
export function getParentSliceAncestors(
  definition: ExtensionDefinition,
  elements: ElementDefinition[],
): ElementDefinition[] {
  const elementId = definition.elementId;
  if (!elementId) return [];
  return elements.filter(candidate =>
    Boolean(candidate.sliceName) &&
    typeof candidate.id === 'string' &&
    candidate.id !== elementId &&
    elementId.startsWith(`${candidate.id}.`),
  );
}

interface SliceScopedCardinalityInput {
  elementPath: string;
  definitions: Array<[string, ExtensionDefinition]>;
  elements: ElementDefinition[];
  resource: unknown;
  profileUrl: string;
}

/**
 * Enforce extension cardinality for definitions that live under a parent
 * slice, counting only within parent repeats that match every ancestor
 * slice's discriminators.
 */
export function checkSliceScopedExtensionCardinality(
  input: SliceScopedCardinalityInput,
): ValidationIssue[] {
  const { elementPath, definitions, elements, resource, profileUrl } = input;
  const lastDot = elementPath.lastIndexOf('.');
  if (definitions.length === 0 || lastDot <= 0) return [];

  const parentPath = elementPath.slice(0, lastDot);
  const leafKey = elementPath.slice(lastDot + 1);
  const parentTargets = getValidationTargets(resource, parentPath);
  const matchesSlice = createSliceDefinitionMatcher(elements);
  const issues: ValidationIssue[] = [];

  const grouped = new Map<string, { url: string; ancestors: ElementDefinition[]; defs: ExtensionDefinition[] }>();
  for (const [url, definition] of definitions) {
    const ancestors = getParentSliceAncestors(definition, elements);
    const scopeKey = `${url}|${ancestors.map(a => a.id ?? '').join('>')}`;
    const bucket = grouped.get(scopeKey) ?? { url, ancestors, defs: [] };
    bucket.defs.push(definition);
    grouped.set(scopeKey, bucket);
  }

  for (const { url, ancestors, defs } of grouped.values()) {
    const merged = mergeSameUrlExtensionCardinality(defs);
    for (const parentTarget of parentTargets) {
      if (!isRecord(parentTarget.value)) continue;
      if (!parentTargetMatchesAncestors(parentTarget, ancestors, matchesSlice, resource)) continue;

      const count = countExtensionsWithUrl(parentTarget.value, leafKey, url);
      issues.push(...checkExtensionPathCardinality(
        elementPath,
        new Map([[url, merged]]),
        new Map([[url, count]]),
        profileUrl,
        resourceTypeOf(resource, 'Unknown'),
      ));
    }
  }

  return issues;
}

function countExtensionsWithUrl(parentValue: Record<string, unknown>, leafKey: string, url: string): number {
  const extensions = coerceToArray(resolveFhirSegmentValue(parentValue, leafKey));
  return extensions.filter(extension =>
    isRecord(extension) &&
    typeof extension.url === 'string' &&
    normalizeExtensionUrlForMatching(extension.url) === url,
  ).length;
}

function parentTargetMatchesAncestors(
  parentTarget: ValidationTarget,
  ancestors: ElementDefinition[],
  matchesSlice: ReturnType<typeof createSliceDefinitionMatcher>,
  resource: unknown,
): boolean {
  return ancestors.every(slice => {
    const ancestorTargets = getValidationTargets(resource, slice.path).filter(candidate =>
      parentTarget.fullPath === candidate.fullPath ||
      parentTarget.fullPath.startsWith(`${candidate.fullPath}.`),
    );
    return ancestorTargets.some(target =>
      matchesSlice(target.value, slice, { resource, target }),
    );
  });
}

function coerceToArray(value: unknown): unknown[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}
