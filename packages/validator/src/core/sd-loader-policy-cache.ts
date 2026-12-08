import type { EngineValidationSettings as ValidationSettings } from '@records-fhir/validation-types';
import type { StructureDefinition } from './structure-definition-types.js';
import { clearCanonicalPinCaches } from '../package/canonical-pin-context.js';
import { clearPackageProfileIdentityCache } from './sd-loader-package-profile-reader.js';
import { clearSharedPackageProfileIndexCaches } from './sd-loader-package-profile-index.js';
import { clearProfileReferenceFallbackCatalog } from './profile-reference-fallback-catalog.js';
import { clearPreparedPackageDefinitions } from './package-catalog-preparation.js';

export function profileResolutionSettingsProjection(settings?: ValidationSettings) {
  if (!settings) return undefined;
  return {
    mode: settings.mode,
    fhirVersion: settings.fhirVersion,
    profileSources: settings.profileSources,
    packageDownload: settings.packageDownload,
    caching: settings.caching
      ? {
          enableFilesystemCache: settings.caching.enableFilesystemCache,
          filesystemCacheDirectory: settings.caching.filesystemCacheDirectory,
        }
      : undefined,
    terminologySnapshotSha256: settings.terminologyResolution?.snapshot?.sha256,
  };
}

interface ProfilePolicyCaches {
  cache: Map<string, StructureDefinition>;
  externalProfileCacheKeys: Set<string>;
  profileLoadPromises: Map<string, Promise<StructureDefinition | null>>;
}

export function recordsEqual(
  left: Record<string, string>,
  right: Record<string, string>,
): boolean {
  const leftEntries = Object.entries(left);
  if (leftEntries.length !== Object.keys(right).length) return false;
  return leftEntries.every(([key, value]) => right[key] === value);
}

export function invalidateProfilePolicyCaches(params: ProfilePolicyCaches, clearReloadableCache: boolean): void {
  const { cache, externalProfileCacheKeys, profileLoadPromises } = params;
  if (clearReloadableCache) {
    for (const cacheKey of cache.keys()) {
      if (!externalProfileCacheKeys.has(cacheKey)) cache.delete(cacheKey);
    }
  }
  profileLoadPromises.clear();
}

export function clearProfileLookupCaches(params: ProfilePolicyCaches): void {
  clearPreparedPackageDefinitions();
  params.cache.clear();
  params.externalProfileCacheKeys.clear();
  params.profileLoadPromises.clear();
  // Dependency lookup indexes must leave the same epoch as the definitions they describe.
  clearCanonicalPinCaches();
  clearPackageProfileIdentityCache();
  clearSharedPackageProfileIndexCaches();
  clearProfileReferenceFallbackCatalog();
}
