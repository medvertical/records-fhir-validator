import { ProfileCache } from '../cache/profile-cache.js';
import { ConstraintValidator } from '../validators/constraint-validator.js';
import { ElementRulesValidator } from '../validators/element-rules-validator.js';
import { ExtensionValidator } from '../validators/extension-validator.js';
import { SDFHIRPathExecutor } from '../validators/sd-fhirpath-executor.js';
import { SlicingValidator } from '../validators/slicing-validator.js';
import { TerminologyResourceValidator } from '../validators/terminology-resource-validator.js';
import { TypeValidator } from '../validators/type-validator.js';
import { ValueSetCache } from '../validators/valueset-cache.js';
import { ValueSetPackageLoader } from '../validators/valueset-package-loader.js';
import { ValueSetValidator } from '../validators/valueset-validator.js';
import { copyProfilePackageProvenance } from '../package/canonical-pin-provenance.js';
import { transformedPreparedProfileDefinition } from './prepared-profile-definitions.js';
import type { FhirVersionFamily } from './sd-loader-version-utils.js';
import { registerSharedSnapshotGenerator, SnapshotGenerator } from './snapshot-generator.js';
import { StructureDefinitionLoader, type ProfileReferenceSource } from './structure-definition-loader.js';
import type { RecordsValidatorConfig } from './validator-engine-config.js';

export interface ValidatorCoreComponents {
  profileCache: ProfileCache;
  sdLoader: StructureDefinitionLoader;
  typeValidator: TypeValidator;
  extensionValidator: ExtensionValidator;
  slicingValidator: SlicingValidator;
  constraintValidator: ConstraintValidator;
  valuesetValidator: ValueSetValidator;
  elementRulesValidator: ElementRulesValidator;
  snapshotGenerator: SnapshotGenerator;
  sdFHIRPathExecutor: SDFHIRPathExecutor;
  terminologyResourceValidator: TerminologyResourceValidator;
}

export interface ValidatorCoreRuntime {
  components: ValidatorCoreComponents;
  terminologyCache: ValueSetCache;
}

export function createValidatorCoreRuntime(
  config: RecordsValidatorConfig,
): ValidatorCoreRuntime {
  const profileCacheMaxEntries = config.profileCacheMaxEntries ?? 192;
  const profileCache = new ProfileCache(config.enableCaching, profileCacheMaxEntries);
  const sdLoader = new StructureDefinitionLoader(
    config.packageCachePath ?? '/tmp/fhir-packages',
    config.bundledProfilesPath,
    {
      autoDownload: config.autoDownload,
      allowedPackages: config.allowedPackages,
      packageVersionPins: config.packageVersionPins,
      profileRootPackagePins: config.profileRootPackagePins,
      profileVersionAliases: config.profileVersionAliases,
      allowScopedProfileVersionAliases: config.allowScopedProfileVersionAliases,
      profileDependencyAliases: config.profileDependencyAliases,
      maxCacheEntries: profileCacheMaxEntries,
      prewarmProfileSource: config.prewarmProfileSource,
      preloadPackageInventory: config.preloadPackageInventory,
    },
  );
  const typeValidator = new TypeValidator();
  const terminologyCache = new ValueSetCache();
  const valuesetValidator = new ValueSetValidator(terminologyCache, undefined, config.terminologyPackageDirectories);
  const sdFHIRPathExecutor = new SDFHIRPathExecutor(terminologyCache);
  const terminologyResourceValidator = new TerminologyResourceValidator(terminologyCache);
  const elementRulesValidator = new ElementRulesValidator();
  const snapshotGenerator = new SnapshotGenerator(sdLoader, Math.max(profileCacheMaxEntries, 1024));
  registerSharedSnapshotGenerator(sdLoader, snapshotGenerator);
  const extensionValidator = new ExtensionValidator(
    sdLoader,
    typeValidator,
    valuesetValidator,
    elementRulesValidator,
    sdFHIRPathExecutor,
  );
  const sharedPackageLoader = valuesetValidator.getDefinitionLookup().packageLoader;
  const slicingValidator = new SlicingValidator({
    terminologyPackageDirectories: config.terminologyPackageDirectories,
    ...(sharedPackageLoader instanceof ValueSetPackageLoader ? { valueSetLoader: sharedPackageLoader } : {}),
  });
  slicingValidator.setTypeProfileResolver(async (
    url: string,
    fhirVersion: FhirVersionFamily = 'R4',
    referencingProfile?: ProfileReferenceSource,
  ) => {
    const structureDefinition = await sdLoader.loadReferencedProfile(url, referencingProfile, fhirVersion);
    if (!structureDefinition) return null;
    if (structureDefinition.snapshot?.element?.length) return structureDefinition;

    const elements = await snapshotGenerator.generateSnapshot(structureDefinition, { fhirVersion });
    if (elements.length === 0) return structureDefinition;
    const materialized = { ...structureDefinition, snapshot: { element: elements } };
    copyProfilePackageProvenance(structureDefinition, materialized);
    return transformedPreparedProfileDefinition(structureDefinition, materialized);
  });
  const constraintValidator = new ConstraintValidator(
    valuesetValidator,
    undefined,
    terminologyCache,
    undefined,
    valuesetValidator.getOperationCache(),
  );

  return {
    terminologyCache,
    components: {
      profileCache,
      sdLoader,
      typeValidator,
      extensionValidator,
      slicingValidator,
      constraintValidator,
      valuesetValidator,
      elementRulesValidator,
      snapshotGenerator,
      sdFHIRPathExecutor,
      terminologyResourceValidator,
    },
  };
}
