import type { EngineValidationSettings as ValidationSettings, ValidationIssue } from '@records-fhir/validation-types';
import { governValidationIssues } from '../strictness/index.js';
import type { ValidationPackPolicyConfig } from '../validation-pack/validation-pack-policy.js';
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
import type { BundleValidationRule } from './bundle-validation-rules.js';

interface ValidatorBundleEntryRuntime {
  sdLoader: StructureDefinitionLoader;
  profileCache: ProfileCache;
  snapshotGenerator: SnapshotGenerator;
  structuralExecutor: StructuralExecutor;
  maxDepth: number;
  bundleProfileUrl?: string;
  bundleRules?: ReadonlyArray<BundleValidationRule>;
  supportingResources?: SupportingResourceRegistry;
  governChildIssues?: (issues: ValidationIssue[]) => ValidationIssue[];
  childGovernance?: {
    settings?: ValidationSettings;
    validationPackPolicy?: ValidationPackPolicyConfig;
  };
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
    bundleRules: runtime.bundleRules,
    supportingResources: runtime.supportingResources,
    structuralExecutor: runtime.structuralExecutor,
    governChildIssues: runtime.governChildIssues ?? (runtime.childGovernance
      ? issues => governValidationIssues(issues, {
        settings: runtime.childGovernance?.settings,
        fallbackAspect: 'profile',
        validationPackPolicy: runtime.childGovernance?.validationPackPolicy,
      }).resultIssues
      : undefined),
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
