import type { ValidationIssue } from '@records-fhir/validation-types';
import type { ProfileCache } from '../cache/profile-cache.js';
import type { ReferenceResolver } from '../validators/slicing-validator.js';
import type { StructuralExecutor } from './executors/index.js';
import type { SnapshotGenerator } from './snapshot-generator.js';
import type { StructureDefinitionLoader } from './structure-definition-loader.js';
import { validateBundleEntryResources } from './validator-bundle-entry-validation.js';
import {
  BundleReferenceIndexCache,
  createBundleCanonicalResolver,
  createBundleReferenceResolver,
  type BundleCanonicalResolver,
} from './multi-aspect-bundle-reference-resolver.js';
export { BundleReferenceIndexCache };
import type { FhirResource } from './fhir-resource.js';
import type { SupportingResourceRegistry } from './supporting-resource-registry.js';

interface ValidatorBundleEntryRuntime {
  sdLoader: StructureDefinitionLoader;
  profileCache: ProfileCache;
  snapshotGenerator: SnapshotGenerator;
  structuralExecutor: StructuralExecutor;
  maxDepth: number;
  bundleProfileUrl?: string;
  supportingResources?: SupportingResourceRegistry;
  validateResource: (
    resource: FhirResource,
    profileUrl: string | undefined,
    fhirVersion: 'R4' | 'R5' | 'R6',
    referenceResolver: ReferenceResolver | null,
    bundleCanonicalResolver: BundleCanonicalResolver | null,
    recursionDepth: number,
    skipEmbeddedValidation: boolean,
    referenceIndexCache: BundleReferenceIndexCache,
  ) => Promise<ValidationIssue[]>;
}

export async function validateRecordsBundleEntries(
  bundle: FhirResource,
  fhirVersion: 'R4' | 'R5' | 'R6',
  recursionDepth: number,
  runtime: ValidatorBundleEntryRuntime,
  referenceIndexCache = new BundleReferenceIndexCache(),
): Promise<ValidationIssue[]> {
  const bundleCanonicalResolver = createBundleCanonicalResolver(bundle, referenceIndexCache);
  return validateBundleEntryResources(bundle, fhirVersion, recursionDepth, {
    sdLoader: runtime.sdLoader,
    profileCache: runtime.profileCache,
    snapshotGenerator: runtime.snapshotGenerator,
    maxDepth: runtime.maxDepth,
    bundleProfileUrl: runtime.bundleProfileUrl,
    supportingResources: runtime.supportingResources,
    structuralExecutor: runtime.structuralExecutor,
    validateResource: (resource, profileUrl, version, skipEmbeddedValidation = false) => runtime.validateResource(
      resource,
      profileUrl,
      version,
      createBundleReferenceResolver(bundle, resource, referenceIndexCache),
      bundleCanonicalResolver,
      recursionDepth + 1,
      skipEmbeddedValidation,
      referenceIndexCache,
    ),
    validateNestedBundleEntries: (nestedBundle, version, nextDepth) =>
      validateRecordsBundleEntries(
        nestedBundle,
        version,
        nextDepth,
        runtime,
        referenceIndexCache,
      ),
  });
}
