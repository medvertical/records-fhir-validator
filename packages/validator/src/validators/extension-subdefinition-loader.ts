import { extensionDefinitionCacheKey, loadExtensionProfile, rethrowUnavailableProfile } from './extension-profile-cache.js';
import { getOrCreateSharedSnapshotGenerator, type SnapshotGenerator } from '../core/snapshot-generator.js';
import { isPreparedProfileDefinition } from '../core/prepared-profile-definitions.js';
import { copyProfilePackageProvenance } from '../package/canonical-pin-provenance.js';
import { logger } from '../logger.js';
import type { StructureDefinition } from '../core/structure-definition-types.js';
import type {
  ProfileReferenceSource,
  StructureDefinitionLoader,
} from '../core/structure-definition-loader.js';
import { profileCanonicalMetadata } from '../utils/sensitive-logging-metadata.js';
import { validationFailureMetadata } from '../utils/validation-execution-failure.js';
import { extractSubExtensionDefinitions } from './extension-definition-extractor.js';
import type { ExtensionProfileCache } from './extension-profile-cache.js';
import type { ExtensionDefinition } from './extension-types.js';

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
