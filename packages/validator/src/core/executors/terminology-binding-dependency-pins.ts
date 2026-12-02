/**
 * Pin bindings to the actual ValueSet version shipped by the profile's owning
 * package, then its dependencies. Profile and ValueSet business versions are
 * independent, even within the same IG release.
 */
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

async function resolveBaseProfileProvenance(
  structureDef: Pick<StructureDefinition, 'version' | 'baseDefinition'>,
  directories: readonly string[],
): Promise<PackageRef | null> {
  const baseDef = structureDef.baseDefinition;
  if (!baseDef || directories.length === 0) return null;
  const [baseCanonical, baseVersion] = baseDef.split('|');
  if (!baseCanonical || isPinExemptCanonical(baseCanonical)) return null;
  const manifests = await sharedPinStore.listInstalledManifests(directories);
  let fallback: PackageRef | null = null;
  for (const manifest of manifests) {
    if (CORE_PACKAGE_PATTERN.test(manifest.ref.name)) continue;
    const foundVersion = await sharedPinStore.findCanonicalResourceVersion(
      directories, manifest.ref, baseCanonical, { scanWithoutIndex: true },
    );
    if (!foundVersion) continue;
    if (baseVersion) {
      if (foundVersion === baseVersion) return manifest.ref;
      continue;
    }
    if (structureDef.version && (foundVersion === structureDef.version || manifest.ref.version === structureDef.version)) {
      return manifest.ref;
    }
    fallback ??= manifest.ref;
  }
  return fallback;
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
