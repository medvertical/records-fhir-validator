/**
 * Pin bindings to the actual ValueSet version shipped by the profile's owning
 * package, then its dependencies. Profile and ValueSet business versions are
 * independent, even within the same IG release.
 */
import { BoundedLruCache } from '../../cache/bounded-lru-cache.js';
import {
  derivePackagePinContext,
  isPinExemptCanonical,
  resolvePinnedCanonicalSource,
  sharedPinStore,
  type PackageRef,
} from '../../package/canonical-pin-context.js';
import { resolveValueSetPackageDirectories } from '../../validators/valueset-package-resource-access.js';
import { lookupProfilePackageProvenance } from '../../package/canonical-pin-provenance.js';
import { bindingPinSource } from '../../package/canonical-pin-scope.js';
import type { Binding, StructureDefinition } from '../structure-definition-types.js';

const CORE_PACKAGE_PATTERN = /^hl7\.fhir\.r[456][ab]?\.(?:core|examples)$/i;
const baseProfileProvenanceCache = new BoundedLruCache<string, Promise<PackageRef | null>>(512);

async function searchBaseProfileProvenance(
  baseCanonical: string,
  baseVersion: string | undefined,
  structureDefVersion: string | undefined,
  directories: readonly string[],
): Promise<PackageRef | null> {
  const manifests = await sharedPinStore.listInstalledManifests(directories);
  const matchingCanonical: typeof manifests = [];
  const otherManifests: typeof manifests = [];
  for (const manifest of manifests) {
    if (CORE_PACKAGE_PATTERN.test(manifest.ref.name)) continue;
    if (manifest.canonical && (baseCanonical === manifest.canonical || baseCanonical.startsWith(`${manifest.canonical}/`))) {
      matchingCanonical.push(manifest);
    } else {
      otherManifests.push(manifest);
    }
  }
  let fallback: PackageRef | null = null;
  for (const group of [matchingCanonical, otherManifests]) {
    for (const manifest of group) {
      const foundVersion = await sharedPinStore.findCanonicalResourceVersion(
        directories, manifest.ref, baseCanonical, { scanWithoutIndex: true },
      );
      if (!foundVersion) continue;
      if (baseVersion) {
        if (foundVersion === baseVersion) return manifest.ref;
        continue;
      }
      if (structureDefVersion && (foundVersion === structureDefVersion || manifest.ref.version === structureDefVersion)) {
        return manifest.ref;
      }
      fallback ??= manifest.ref;
    }
    if (fallback) return fallback;
  }
  return fallback;
}

async function resolveBaseProfileProvenance(
  structureDef: Pick<StructureDefinition, 'version' | 'baseDefinition'>,
  directories: readonly string[],
): Promise<PackageRef | null> {
  const baseDef = structureDef.baseDefinition;
  if (!baseDef || directories.length === 0) return null;
  const [baseCanonical, baseVersion] = baseDef.split('|');
  if (!baseCanonical || isPinExemptCanonical(baseCanonical)) return null;
  const signature = await sharedPinStore.storeSignature(directories);
  const cacheKey = `${signature}\0${baseDef}\0${structureDef.version ?? ''}`;
  let cached = baseProfileProvenanceCache.get(cacheKey);
  if (!cached) {
    cached = searchBaseProfileProvenance(baseCanonical, baseVersion, structureDef.version, directories);
    baseProfileProvenanceCache.set(cacheKey, cached);
  }
  return cached;
}

export async function pinBindingToDependencyPins<T extends Binding | undefined>(
  binding: T,
  structureDef: Pick<StructureDefinition, 'url' | 'version' | 'baseDefinition'>,
  fhirVersion?: 'R4' | 'R5' | 'R6',
  directories: string[] = resolveValueSetPackageDirectories(),
): Promise<T> {
  if (!binding?.valueSet) return binding;
  const provenance = lookupProfilePackageProvenance(structureDef)
    ?? await resolveBaseProfileProvenance(structureDef, directories);
  if (!provenance) return binding;
  const context = await derivePackagePinContext(directories, provenance);
  const source = context && await resolvePinnedCanonicalSource(directories, context, binding.valueSet, fhirVersion);
  return source ? { ...binding, valueSet: `${source.canonical}|${source.version}`, [bindingPinSource]: source } : binding;
}
