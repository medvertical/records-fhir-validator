import type { ValidationIssue } from '@records-fhir/validation-types';
import { findChoiceSidecarProperty, findConcreteChoiceProperty, resolveFhirSegmentValue } from '../core/fhir-primitive-sidecar.js';
import { isRecord, profileResourceTypeApplicability } from '../core/profile-loader-utils.js';
import { ProfileReferenceUnavailableError, profileReferenceUnavailableIssue } from '../core/profile-reference-package-inventory.js';
import { profileMatchesCanonical } from '../core/sd-loader-filesystem.js';
import type { StructureDefinition, StructureDefinitionLoader } from '../core/structure-definition-loader.js';
import { urlMatchesRequestedFhirVersion, type FhirVersionFamily } from '../core/structure-definition-types.js';
import { getDeclaredProfiles } from '../core/validation-utils.js';
import { logger } from '../logger.js';
import { profileCanonicalMetadata } from '../utils/sensitive-logging-metadata.js';
import { extractExtensionDefinitions } from './extension-profile-validation.js';
import type { ExtensionDefinition, ExtensionValidationContext } from './extension-universal-rules.js';

export type GetValueAtPath<TResource> = (
  resource: TResource,
  path: string,
) => unknown;

/**
 * Get extension arrays grouped by parent element instance.
 *
 * For paths like `Account.coverage.extension`, if `coverage` is an array,
 * returns one group per coverage item. Cardinality constraints apply per
 * group, not globally across the flattened array.
 */
export function getExtensionGroupsByParent<TResource>(
  resource: TResource,
  elementPath: string,
  getValueAtPath: GetValueAtPath<TResource>,
): unknown[][] {
  const lastDot = elementPath.lastIndexOf('.');
  if (lastDot <= 0) {
    const rawValue = readValueAtPath(resource, elementPath, getValueAtPath);
    return [Array.isArray(rawValue) ? rawValue : rawValue != null ? [rawValue] : []];
  }

  const parentPath = elementPath.substring(0, lastDot);
  const leafKey = elementPath.substring(lastDot + 1);

  const primitiveSidecarGroups = getPrimitiveExtensionGroups(resource, parentPath, leafKey);
  if (primitiveSidecarGroups) return primitiveSidecarGroups;

  const parentRaw = readValueAtPath(resource, parentPath, getValueAtPath);
  if (parentRaw == null) return [];

  const parents = Array.isArray(parentRaw) ? parentRaw : [parentRaw];
  const groups: unknown[][] = [];

  for (const parent of parents) {
    if (!isRecord(parent)) continue;
    const exts = parent[leafKey];
    if (Array.isArray(exts)) {
      groups.push(exts);
    } else if (exts != null) {
      groups.push([exts]);
    } else {
      groups.push([]);
    }
  }

  if (groups.length === 0) {
    const rawValue = readValueAtPath(resource, elementPath, getValueAtPath);
    return [Array.isArray(rawValue) ? rawValue : rawValue != null ? [rawValue] : []];
  }

  return groups;
}

function getPrimitiveExtensionGroups(
  resource: unknown,
  parentPath: string,
  leafKey: string
): unknown[][] | null {
  if (leafKey !== 'extension' && leafKey !== 'modifierExtension') return null;

  const parentLastDot = parentPath.lastIndexOf('.');
  if (parentLastDot <= 0) return null;

  const containerPath = parentPath.substring(0, parentLastDot);
  const primitiveKey = parentPath.substring(parentLastDot + 1);
  if (!primitiveKey || primitiveKey.startsWith('_')) return null;

  const containers = getValuesAtPath(resource, containerPath);
  const groups: unknown[][] = [];
  let foundPrimitiveParent = false;

  for (const container of containers) {
    if (!isRecord(container)) continue;
    const actualPrimitiveKey = resolvePrimitiveKey(container, primitiveKey);
    if (!actualPrimitiveKey) continue;

    const primitiveValue = container[actualPrimitiveKey];
    const sidecar = container[`_${actualPrimitiveKey}`];
    if (
      primitiveValue !== undefined &&
      !isPrimitiveElementValue(primitiveValue)
    ) continue;
    if (primitiveValue === undefined && sidecar === undefined) continue;
    foundPrimitiveParent = true;

    if (Array.isArray(primitiveValue)) {
      for (let i = 0; i < primitiveValue.length; i++) {
        const sidecarItem = Array.isArray(sidecar) ? sidecar[i] : sidecar;
        groups.push(getExtensionGroupFromSidecar(sidecarItem, leafKey));
      }
    } else {
      groups.push(getExtensionGroupFromSidecar(sidecar, leafKey));
    }
  }

  return foundPrimitiveParent ? groups : null;
}

function isPrimitiveElementValue(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.every(item => item == null || typeof item !== 'object');
  }

  return value == null || typeof value !== 'object';
}

function getExtensionGroupFromSidecar(sidecar: unknown, leafKey: string): unknown[] {
  if (!isRecord(sidecar)) return [];
  const exts = sidecar[leafKey];
  if (Array.isArray(exts)) return exts;
  return exts != null ? [exts] : [];
}

function getValuesAtPath(resource: unknown, path: string): unknown[] {
  if (!path) return [resource];
  const resourceType = isRecord(resource) && typeof resource.resourceType === 'string'
    ? resource.resourceType
    : undefined;
  const segments = path
    .split('.')
    .filter(Boolean)
    .filter((segment, index) => !(index === 0 && segment === resourceType));
  const visitedArrays = new WeakMap<object, Set<number>>();

  const walk = (value: unknown, index: number): unknown[] => {
    if (value == null) return [];
    if (index >= segments.length) return Array.isArray(value) ? value : [value];
    if (Array.isArray(value)) {
      if (wasVisitedAtIndex(value, index, visitedArrays)) return [];
      return value.flatMap(item => walk(item, index));
    }

    if (!isRecord(value)) return [];
    const segment = segments[index];
    const next = resolveFhirSegmentValue(value, segment);
    return walk(next, index + 1);
  };

  return walk(resource, 0);
}

function resolvePrimitiveKey(
  container: Record<string, unknown>,
  primitiveKey: string,
): string | null {
  if (!primitiveKey.endsWith('[x]')) {
    return primitiveKey in container || `_${primitiveKey}` in container
      ? primitiveKey
      : null;
  }
  const base = primitiveKey.slice(0, -3);
  return findConcreteChoiceProperty(container, base)
    ?? findChoiceSidecarProperty(container, base)?.slice(1)
    ?? null;
}

function readValueAtPath<TResource>(
  resource: TResource,
  path: string,
  getValueAtPath: GetValueAtPath<TResource>,
): unknown {
  try {
    return getValueAtPath(resource, path);
  } catch {
    return undefined;
  }
}

function wasVisitedAtIndex(
  value: object,
  index: number,
  visited: WeakMap<object, Set<number>>,
): boolean {
  const indices = visited.get(value);
  if (indices?.has(index)) return true;
  if (indices) indices.add(index);
  else visited.set(value, new Set([index]));
  return false;
}

type ExtensionDefinitionContext = ReturnType<typeof extractExtensionDefinitions>;

export function filterDefinitionContextForFhirVersion(
  definitionContext: ExtensionDefinitionContext,
  fhirVersion: FhirVersionFamily,
): ExtensionDefinitionContext {
  const byUrl = filterDefinitionsForFhirVersion(definitionContext.byUrl, fhirVersion);
  const byPath = new Map<string, Map<string, ExtensionDefinition[]>>();

  for (const [path, definitions] of definitionContext.byPath.entries()) {
    const filtered = filterDefinitionListsForFhirVersion(definitions, fhirVersion);
    if (filtered.size > 0) {
      byPath.set(path, filtered);
    }
  }

  return { byUrl, byPath, elements: definitionContext.elements };
}

export function filterDefinitionsForFhirVersion(
  definitions: Map<string, ExtensionDefinition>,
  fhirVersion: FhirVersionFamily,
): Map<string, ExtensionDefinition> {
  const filtered = new Map<string, ExtensionDefinition>();

  for (const [url, definition] of definitions.entries()) {
    if (!isExtensionDefinitionCompatible(definition, fhirVersion)) {
      logger.debug('[ExtensionValidator] Skipping FHIR-version-incompatible extension definition', {
        ...profileCanonicalMetadata(definition.profileUrl ?? definition.url),
        fhirVersion,
      });
      continue;
    }
    filtered.set(url, definition);
  }

  return filtered;
}

function filterDefinitionListsForFhirVersion(
  definitions: Map<string, ExtensionDefinition[]>,
  fhirVersion: FhirVersionFamily,
): Map<string, ExtensionDefinition[]> {
  const filtered = new Map<string, ExtensionDefinition[]>();

  for (const [url, list] of definitions.entries()) {
    const compatible = list.filter(definition => {
      if (isExtensionDefinitionCompatible(definition, fhirVersion)) return true;
      logger.debug('[ExtensionValidator] Skipping FHIR-version-incompatible extension definition', {
        ...profileCanonicalMetadata(definition.profileUrl ?? definition.url),
        fhirVersion,
      });
      return false;
    });
    if (compatible.length > 0) filtered.set(url, compatible);
  }

  return filtered;
}

function isExtensionDefinitionCompatible(
  definition: ExtensionDefinition,
  fhirVersion: FhirVersionFamily,
): boolean {
  return [definition.url, definition.profileUrl]
    .filter((url): url is string => typeof url === 'string' && url.length > 0)
    .every(url => urlMatchesRequestedFhirVersion(url, fhirVersion));
}

export interface EmbeddedExtensionResourceScope {
  context: ExtensionValidationContext;
  knownUrls: Set<string>;
  profiles: StructureDefinition[];
  incomplete: boolean;
  issues: ValidationIssue[];
}

/** An instance's declared profiles never inherit the container's package authority. */
export async function loadEmbeddedExtensionResourceScope(
  resource: Record<string, unknown> & { resourceType: string },
  path: string,
  parent: ExtensionValidationContext,
  loader: Pick<StructureDefinitionLoader, 'loadProfile'> & Partial<Pick<StructureDefinitionLoader, 'matchesProfileRequest'>>,
): Promise<EmbeddedExtensionResourceScope> {
  const profiles: StructureDefinition[] = [];
  const issues: ValidationIssue[] = [];
  const knownUrls = new Set<string>();
  for (const canonical of new Set(getDeclaredProfiles(resource))) {
    try {
      const profile = await loader.loadProfile(canonical, parent.fhirVersion);
      if (!profile || profile.kind !== 'resource' || profile.abstract !== false
        || !(loader.matchesProfileRequest?.(profile, canonical, parent.fhirVersion)
          ?? profileMatchesCanonical(profile, canonical, parent.fhirVersion))
        || profileResourceTypeApplicability(profile, resource.resourceType, parent.fhirVersion) !== true) {
        throw new ProfileReferenceUnavailableError({ canonical, cause: 'embedded-resource-profile-unverified' });
      }
      profiles.push(profile);
      const definitions = filterDefinitionContextForFhirVersion(extractExtensionDefinitions(profile), parent.fhirVersion);
      for (const url of definitions.byUrl.keys()) knownUrls.add(url);
    } catch (error: unknown) {
      issues.push(profileReferenceUnavailableIssue(error instanceof ProfileReferenceUnavailableError ? error
        : new ProfileReferenceUnavailableError({ canonical, cause: 'embedded-resource-profile-load-error' }), `${path}.meta.profile`));
    }
  }
  const primary = profiles[0] ?? unprofiledResourceDefinition(resource.resourceType);
  return { profiles, knownUrls, issues, incomplete: issues.length > 0,
    context: { ...parent, resource, rootResource: parent.rootResource ?? parent.resource, profileSD: primary, profileUrl: primary.url } };
}

export function unprofiledResourceDefinition(resourceType: string): StructureDefinition {
  return { resourceType: 'StructureDefinition', url: `http://hl7.org/fhir/StructureDefinition/${resourceType}`,
    name: resourceType, type: resourceType, status: 'active', kind: 'resource', abstract: false };
}
