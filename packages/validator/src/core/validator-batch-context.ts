import type { ValidationIssue, EngineValidationSettings as ValidationSettings } from '@records-fhir/validation-types';
import type { ProfileCache } from '../cache/profile-cache.js';
import type { BestPracticeValidator } from '../validators/best-practice-validator.js';
import type { StructureDefinitionLoader } from './structure-definition-loader.js';
import type { SnapshotGenerator } from './snapshot-generator.js';
import type { FhirClientLike } from './profile-loader-utils.js';
import type {
  CustomRuleExecutor,
  InvariantExecutor,
  MetadataExecutor,
  ProfileExecutor,
  ReferenceExecutor,
  StructuralExecutor,
  TerminologyExecutor,
} from './executors/index.js';
import type { BatchValidationOptions } from './batch-validator.js';
import type { QuestionnaireContextRegistry } from './questionnaire-context-registry.js';
import type { SupportingResourceRegistry } from './supporting-resource-registry.js';
import type { SDFHIRPathExecutor } from '../validators/sd-fhirpath-executor.js';
import type { TerminologyResourceValidator } from '../validators/terminology-resource-validator.js';
import type { ValueSetValidator } from '../validators/valueset-validator.js';
import type { ProfileWarmupCoordinator } from './profile-warmup-coordinator.js';
import type { RecordsValidatorComponents } from './validator-engine-components.js';
import type { CustomRuleSelectedRelease } from '../custom-rules/applicability.js';
import type { ValidationPackPolicyConfig } from '../validation-pack/validation-pack-policy.js';

export interface RecordsBatchValidationContext {
  sdLoader: StructureDefinitionLoader;
  profileCache: ProfileCache;
  snapshotGenerator: SnapshotGenerator;
  profileWarmupCoordinator: ProfileWarmupCoordinator;
  structuralExecutor: StructuralExecutor;
  profileExecutor: ProfileExecutor;
  terminologyExecutor: TerminologyExecutor;
  referenceExecutor: ReferenceExecutor;
  invariantExecutor: InvariantExecutor;
  customRuleExecutor: CustomRuleExecutor;
  metadataExecutor: MetadataExecutor;
  bestPracticeValidator: BestPracticeValidator;
  questionnaireRegistry: QuestionnaireContextRegistry;
  supportingResources?: SupportingResourceRegistry;
  valuesetValidator?: ValueSetValidator;
  sdFHIRPathExecutor: SDFHIRPathExecutor;
  terminologyResourceValidator: TerminologyResourceValidator;
  strictMode: boolean;
  validationPackPolicy?: ValidationPackPolicyConfig;
  validateSingleResource: (
    resource: unknown,
    profileUrl: string,
    fhirVersion: 'R4' | 'R5' | 'R6',
    settings?: ValidationSettings,
    fhirClient?: FhirClientLike,
    organizationId?: number,
    serverId?: number,
    selectedRelease?: CustomRuleSelectedRelease | null,
  ) => Promise<ValidationIssue[]>;
}

export function createRecordsBatchValidationContext(options: {
  components: RecordsValidatorComponents;
  profileWarmupCoordinator: ProfileWarmupCoordinator;
  strictMode: boolean;
  validationPackPolicy?: ValidationPackPolicyConfig;
  validateSingleResource: RecordsBatchValidationContext['validateSingleResource'];
}): RecordsBatchValidationContext {
  const components = options.components;
  return {
    sdLoader: components.sdLoader,
    profileCache: components.profileCache,
    snapshotGenerator: components.snapshotGenerator,
    profileWarmupCoordinator: options.profileWarmupCoordinator,
    structuralExecutor: components.structuralExecutor,
    profileExecutor: components.profileExecutor,
    terminologyExecutor: components.terminologyExecutor,
    referenceExecutor: components.referenceExecutor,
    invariantExecutor: components.invariantExecutor,
    customRuleExecutor: components.customRuleExecutor,
    metadataExecutor: components.metadataExecutor,
    bestPracticeValidator: components.bestPracticeValidator,
    questionnaireRegistry: components.questionnaireRegistry,
    supportingResources: components.supportingResources,
    valuesetValidator: components.valuesetValidator,
    sdFHIRPathExecutor: components.sdFHIRPathExecutor,
    terminologyResourceValidator: components.terminologyResourceValidator,
    strictMode: options.strictMode,
    validationPackPolicy: options.validationPackPolicy,
    validateSingleResource: options.validateSingleResource,
  };
}

export function toMultiAspectExecutorDeps(
  context: RecordsBatchValidationContext,
  fhirClient: FhirClientLike | undefined,
) {
  return {
    sdLoader: context.sdLoader,
    snapshotGenerator: context.snapshotGenerator,
    profileCache: context.profileCache,
    fhirClient,
    structuralExecutor: context.structuralExecutor,
    profileExecutor: context.profileExecutor,
    terminologyExecutor: context.terminologyExecutor,
    referenceExecutor: context.referenceExecutor,
    invariantExecutor: context.invariantExecutor,
    customRuleExecutor: context.customRuleExecutor,
    metadataExecutor: context.metadataExecutor,
    bestPracticeValidator: context.bestPracticeValidator,
    questionnaireRegistry: context.questionnaireRegistry,
    supportingResources: context.supportingResources,
    valuesetValidator: context.valuesetValidator,
    sdFHIRPathExecutor: context.sdFHIRPathExecutor,
    terminologyResourceValidator: context.terminologyResourceValidator,
    strictMode: context.strictMode,
    validationPackPolicy: context.validationPackPolicy,
  };
}

export function profileSourcesByResource(resources: unknown[], options: BatchValidationOptions) {
  const sources = options.profileSources
    ?? (options.profileUrl ? resources.map(() => 'explicit-run' as const) : undefined);
  return sources ? new Map(resources.map((resource, index) => [resource, sources[index]])) : undefined;
}

export function profileApplicationsByResource(resources: unknown[], options: BatchValidationOptions) {
  return options.profileApplications
    ? new Map(resources.map((resource, index) => [resource, options.profileApplications![index]])) : undefined;
}
