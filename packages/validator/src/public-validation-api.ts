import { computeValidationIssueId, type ValidationIssue, type EngineValidationSettings as ValidationSettings } from '@records-fhir/validation-types';
import type { BatchValidationOptions } from './core/batch-validator.js';
import type { FhirClientLike } from './core/profile-loader-utils.js';
import type { RecordsValidatorConfig } from './core/validator-engine-config.js';
import type { RecordsValidator } from './core/validator-engine.js';
import type { BundleValidationRule } from './core/validator-initialization.js';
import { isCustomRuleReleaseModelCoherent, type CustomRuleSelectedRelease } from './custom-rules/applicability.js';
import type { TerminologyProvider, TerminologyResolutionWithProviderConfig } from './terminology/terminology-provider.js';
import { createSafeValidationFailureMessage } from './utils/sensitive-logging-metadata.js';
import type { AnomalyDetectorConfig, AnomalyFinding } from './validators/anomaly-cohort-detectors.js';
import type { LaunchContextMap } from './validators/questionnaire-sdc-expressions.js';

type InternalFhirVersion = 'R4' | 'R5' | 'R6';

/**
 * Public-API FHIR version literal. R4B is accepted on every entry point and
 * routed to the explicit R4 maintenance adapter while retaining its package
 * identity through resolveFhirReleaseContext().
 */
export type PublicFhirVersion = 'R4' | 'R4B' | 'R5' | 'R6';

export interface FhirReleaseContext {
  publicVersion: PublicFhirVersion;
  engineVersion: InternalFhirVersion;
  corePackage: string;
  fhirPathModel: 'r4' | 'r5';
  compatibilityMode: 'native' | 'r4b-maintenance-adapter';
}

/**
 * Preserve the selected release and make the R4B compatibility boundary
 * machine-readable instead of silently flattening it to R4.
 */
export function resolveFhirReleaseContext(v: PublicFhirVersion): FhirReleaseContext {
  if (v === 'R4B') {
    return {
      publicVersion: 'R4B',
      engineVersion: 'R4',
      corePackage: 'hl7.fhir.r4b.core#4.3.0',
      fhirPathModel: 'r4',
      compatibilityMode: 'r4b-maintenance-adapter',
    };
  }
  return {
    publicVersion: v,
    engineVersion: v,
    corePackage: v === 'R4'
      ? 'hl7.fhir.r4.core#4.0.1'
      : v === 'R5'
        ? 'hl7.fhir.r5.core#5.0.0'
        : 'hl7.fhir.r6.core#6.0.0-ballot4',
    fhirPathModel: v === 'R4' ? 'r4' : 'r5',
    compatibilityMode: 'native',
  };
}

/** Map a public-API FHIR version to the internal validator's accepted version. */
export function toInternalFhirVersion(v: PublicFhirVersion): InternalFhirVersion {
  return resolveFhirReleaseContext(v).engineVersion;
}

export interface PublicValidationRequest {
  resource: unknown;
  profileUrl?: string;
  fhirVersion?: PublicFhirVersion;
  selectedRelease?: CustomRuleSelectedRelease | null;
  settings?: ValidationSettings;
  fhirClient?: FhirClientLike;
}

export type PublicValidationInput = unknown | PublicValidationRequest;

export interface PublicBatchValidationOptions {
  profileUrl?: string;
  fhirVersion?: PublicFhirVersion;
  selectedRelease?: CustomRuleSelectedRelease | null;
  settings?: ValidationSettings;
  fhirClient?: FhirClientLike;
  maxConcurrency?: number;
  continueOnError?: boolean;
}

export interface PublicValidationResult {
  index: number;
  resource: unknown;
  resourceType?: string;
  id?: string;
  profileUrl?: string;
  fhirVersion: PublicFhirVersion;
  isValid: boolean;
  issues: ValidationIssue[];
}

export interface PublicValidationDeps {
  validate(
    resource: unknown,
    profileUrl: string | undefined,
    releaseContext: FhirReleaseContext,
    settings: ValidationSettings | undefined,
    fhirClient: FhirClientLike | undefined,
    selectedRelease?: CustomRuleSelectedRelease | null,
  ): Promise<ValidationIssue[]>;
  validateBatch(
    resources: unknown[],
    options: BatchValidationOptions,
    releaseContext: FhirReleaseContext,
  ): Promise<Map<unknown, ValidationIssue[]> | Map<unknown, unknown>>;
}

interface NormalizedValidationRequest extends Required<Pick<PublicValidationRequest, 'fhirVersion'>> {
  selectedRelease?: CustomRuleSelectedRelease | null;
  resource: unknown;
  profileUrl?: string;
  settings?: ValidationSettings;
  fhirClient?: FhirClientLike;
}

export function normalizeValidationRequests(
  inputs: PublicValidationInput[],
  options: PublicBatchValidationOptions = {},
): NormalizedValidationRequest[] {
  return inputs.map((input) => {
    if (isValidationRequest(input)) {
      return {
        resource: input.resource,
        profileUrl: input.profileUrl ?? options.profileUrl,
        fhirVersion: input.fhirVersion ?? options.fhirVersion ?? 'R4',
        selectedRelease: input.selectedRelease === undefined ? options.selectedRelease : input.selectedRelease,
        settings: input.settings ?? options.settings,
        fhirClient: input.fhirClient ?? options.fhirClient,
      };
    }

    return {
      resource: input,
      profileUrl: options.profileUrl,
      fhirVersion: options.fhirVersion ?? 'R4',
      selectedRelease: options.selectedRelease,
      settings: options.settings,
      fhirClient: options.fhirClient,
    };
  });
}

export async function validateAllResources(
  deps: PublicValidationDeps,
  inputs: PublicValidationInput[],
  options: PublicBatchValidationOptions = {},
): Promise<PublicValidationResult[]> {
  const requests = normalizeValidationRequests(inputs, options);
  if (requests.some(request => !isCustomRuleReleaseModelCoherent(request.selectedRelease, toInternalFhirVersion(request.fhirVersion)))) {
    throw new Error('Selected validation release is incompatible with the validator model');
  }
  if (requests.length === 0) {
    return [];
  }

  if (canUseBatchValidation(requests)) {
    try {
      return await validateHomogeneousBatch(deps, requests, options);
    } catch (error) {
      if (!options.continueOnError) {
        throw error;
      }
    }
  }

  return validateIndividually(deps, requests, options);
}

function isValidationRequest(input: PublicValidationInput): input is PublicValidationRequest {
  return Boolean(
    input &&
    typeof input === 'object' &&
    'resource' in input &&
    !('resourceType' in input)
  );
}

function canUseBatchValidation(requests: NormalizedValidationRequest[]): boolean {
  const first = requests[0];
  return requests.every((request) =>
    request.profileUrl === first.profileUrl &&
    request.fhirVersion === first.fhirVersion &&
    request.selectedRelease === first.selectedRelease &&
    request.settings === first.settings &&
    request.fhirClient === first.fhirClient
  );
}

async function validateHomogeneousBatch(
  deps: PublicValidationDeps,
  requests: NormalizedValidationRequest[],
  options: PublicBatchValidationOptions,
): Promise<PublicValidationResult[]> {
  const first = requests[0];
  const resources = requests.map((request) => request.resource);
  const releaseContext = resolveFhirReleaseContext(first.fhirVersion);
  const resultMap = await deps.validateBatch(resources, {
    profileUrl: first.profileUrl,
    fhirVersion: releaseContext.engineVersion,
    selectedRelease: first.selectedRelease,
    settings: first.settings,
    fhirClient: first.fhirClient,
    maxConcurrency: normalizeMaxConcurrency(options.maxConcurrency),
  }, releaseContext);

  return requests.map((request, index) =>
    createPublicValidationResult(request, index, getIssueList(resultMap, request.resource))
  );
}

function validateIndividually(
  deps: PublicValidationDeps,
  requests: NormalizedValidationRequest[],
  options: PublicBatchValidationOptions,
): Promise<PublicValidationResult[]> {
  const first = requests[0];
  const hasHeterogeneousConfig = requests.some(
    request => request.settings !== first?.settings || request.fhirVersion !== first?.fhirVersion,
  );
  const concurrency = hasHeterogeneousConfig ? 1 : normalizeMaxConcurrency(options.maxConcurrency);
  return mapWithConcurrency(
    requests,
    concurrency,
    async (request, index) => {
      try {
        const issues = await deps.validate(
          request.resource,
          request.profileUrl,
          resolveFhirReleaseContext(request.fhirVersion),
          request.settings,
          request.fhirClient,
          request.selectedRelease,
        );
        return createPublicValidationResult(request, index, issues);
      } catch (error) {
        if (!options.continueOnError) {
          throw error;
        }
        return createPublicValidationResult(request, index, [
          createValidationExecutionErrorIssue(index),
        ]);
      }
    },
  );
}

async function mapWithConcurrency<T, R>(
  items: T[],
  maxConcurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(maxConcurrency, items.length);

  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex++;
      results[index] = await worker(items[index], index);
    }
  }));

  return results;
}

function normalizeMaxConcurrency(value: number | undefined): number {
  if (!Number.isFinite(value) || value === undefined) {
    return 10;
  }
  return Math.max(1, Math.floor(value));
}

function getIssueList(
  resultMap: Map<unknown, ValidationIssue[]> | Map<unknown, unknown>,
  resource: unknown,
): ValidationIssue[] {
  if (!(resultMap instanceof Map) || !resultMap.has(resource)) {
    throw new Error('Batch validation returned no result for an input resource');
  }
  const result = resultMap.get(resource);
  if (!Array.isArray(result)) {
    throw new Error('Batch validation returned a malformed issue list');
  }
  return result as ValidationIssue[];
}

function createPublicValidationResult(
  request: NormalizedValidationRequest,
  index: number,
  issues: ValidationIssue[],
): PublicValidationResult {
  const metadata = getResourceMetadata(request.resource);
  return {
    index,
    resource: request.resource,
    ...metadata,
    profileUrl: request.profileUrl,
    fhirVersion: request.fhirVersion,
    isValid: !issues.some(issue => issue.severity === 'error' || issue.severity === 'fatal'
      || (typeof issue.details === 'object' && issue.details?.validationComplete === false)),
    issues,
  };
}

function getResourceMetadata(resource: unknown): { resourceType?: string; id?: string } {
  if (!resource || typeof resource !== 'object') {
    return {};
  }
  const candidate = resource as { resourceType?: unknown; id?: unknown };
  return {
    ...(typeof candidate.resourceType === 'string' ? { resourceType: candidate.resourceType } : {}),
    ...(typeof candidate.id === 'string' ? { id: candidate.id } : {}),
  };
}

function createValidationExecutionErrorIssue(index: number): ValidationIssue {
  const message = createSafeValidationFailureMessage('Validation');
  const details = {
    inputIndex: index,
  };
  return {
    id: computeValidationIssueId({
      aspect: 'general',
      severity: 'error',
      code: 'validation-execution-error',
      message,
      path: '',
      details,
    }),
    aspect: 'general',
    severity: 'error',
    code: 'validation-execution-error',
    message,
    path: '',
    timestamp: new Date(),
    details,
  };
}

const R4B_DEFAULT_RUNTIME_SCOPE = '__records-public-release__';
const R4B_RUNTIME_SCOPE_SUFFIX = ':release:R4B';

export interface PreparedPublicReleaseRuntime {
  context: FhirReleaseContext;
  runtimeScopeKey?: string;
}

/** R4B shares engine semantics with R4 but must never share its profile caches. */
export function preparePublicReleaseRuntime(
  fhirVersion: PublicFhirVersion = 'R4',
  runtimeScopeKey?: string,
): PreparedPublicReleaseRuntime {
  const context = resolveFhirReleaseContext(fhirVersion);
  return {
    context,
    runtimeScopeKey: context.publicVersion === 'R4B'
      ? `${runtimeScopeKey ?? R4B_DEFAULT_RUNTIME_SCOPE}${R4B_RUNTIME_SCOPE_SUFFIX}`
      : runtimeScopeKey,
  };
}

/** Pin the public core package before adapting execution to an engine family. */
export function configurePublicReleaseRuntime(
  validator: RecordsValidator,
  context: FhirReleaseContext,
): void {
  const { packageId, version } = parseCorePackage(context.corePackage);
  const loader = validator.getSdLoader();
  loader.setSelectedCorePackage(context.publicVersion === 'R4B' ? packageId : undefined);
  const pins = loader.getPackageVersionPins();
  if (pins[packageId] !== version) {
    loader.setPackageVersionPins({ ...pins, [packageId]: version });
  }
  const allowed = loader.getAllowedPackages();
  if (!allowed.includes(packageId) && !allowed.includes('*')) {
    loader.setAllowedPackages([...allowed, packageId]);
  }
}

/** Request settings stay authoritative except for the selected release identity. */
export function settingsWithPublicRelease<T extends ValidationSettings>(
  settings: T,
  context: FhirReleaseContext,
): T;
export function settingsWithPublicRelease<T extends ValidationSettings>(
  settings: T | undefined,
  context: FhirReleaseContext,
): T | undefined;
export function settingsWithPublicRelease<T extends ValidationSettings>(
  settings: T | undefined,
  context: FhirReleaseContext,
): T | undefined {
  const packageDownload = settings?.packageDownload;
  if (!settings || !packageDownload) return settings;

  const { packageId, version } = parseCorePackage(context.corePackage);
  return {
    ...settings,
    packageDownload: {
      ...packageDownload,
      pinnedVersions: {
        ...packageDownload.pinnedVersions,
        [packageId]: version,
      },
      approvedPackages: packageDownload.approvedPackages.includes(packageId)
        ? packageDownload.approvedPackages
        : [...packageDownload.approvedPackages, packageId],
    },
  };
}

function parseCorePackage(corePackage: string): { packageId: string; version: string } {
  const separator = corePackage.lastIndexOf('#');
  if (separator <= 0 || separator === corePackage.length - 1) {
    throw new Error(`Invalid FHIR core package identity: ${corePackage}`);
  }
  return {
    packageId: corePackage.slice(0, separator),
    version: corePackage.slice(separator + 1),
  };
}

/** Trusted in-process host configuration for a scoped validator. */
export interface RecordsValidatorRuntimeConfiguration {
  /** Change the key whenever the effective instance configuration changes. */
  readonly key: string;
  readonly config: Readonly<RecordsValidatorConfig>;
  readonly fhirVersion?: PublicFhirVersion;
}

export type RecordsBatchValidationOptions =
  Omit<NonNullable<Parameters<RecordsValidator['validateBatch']>[1]>, 'fhirVersion' | 'selectedRelease'> & {
    fhirVersion?: PublicFhirVersion;
    selectedRelease?: CustomRuleSelectedRelease | null;
  };

export interface RecordsValidatorRuntimeLease {
  ready(): Promise<void>;
  loadProfileWithSnapshot(
    profileUrl: string,
    fhirVersion?: PublicFhirVersion,
  ): ReturnType<RecordsValidator['loadProfileWithSnapshot']>;
  resetProfileWarmupState(): Promise<void>;
  release(): void;
}

export interface RecordsValidationRequest extends PublicValidationRequest {
  referenceResolver?: Parameters<RecordsValidator['validate']>[5];
  launchContext?: LaunchContextMap;
  bundleRules?: ReadonlyArray<BundleValidationRule>;
  organizationId?: number;
  runtimeScopeKey?: string;
  serverId?: number;
}

export interface RecordsValidatorValidation {
  validateRequest(request: RecordsValidationRequest, runtime?: RecordsValidatorRuntimeConfiguration): Promise<ValidationIssue[]>;
  /** @deprecated Use validateRequest() so optional values cannot be shifted accidentally. */
  validate(
    resource: unknown,
    profileUrl?: string,
    fhirVersion?: PublicFhirVersion,
    settings?: ValidationSettings,
    fhirClient?: FhirClientLike,
    referenceResolver?: Parameters<RecordsValidator['validate']>[5],
    organizationId?: number,
    runtimeScopeKey?: string,
    serverId?: number,
  ): Promise<ValidationIssue[]>;
  validateMetadata(...args: Parameters<RecordsValidator['validateMetadata']>): ReturnType<RecordsValidator['validateMetadata']>;
  validateStructure(
    resource: unknown,
    fhirVersion?: PublicFhirVersion,
    recursionDepth?: number,
    launchContext?: LaunchContextMap,
  ): ReturnType<RecordsValidator['validateStructure']>;
  validateBatch(
    resources: Parameters<RecordsValidator['validateBatch']>[0],
    options?: RecordsBatchValidationOptions,
    runtime?: RecordsValidatorRuntimeConfiguration,
  ): ReturnType<RecordsValidator['validateBatch']>;
  validateAspects(
    resource: Parameters<RecordsValidator['validateAspects']>[0],
    options: RecordsBatchValidationOptions,
    runtime?: RecordsValidatorRuntimeConfiguration,
  ): ReturnType<RecordsValidator['validateAspects']>;
  validateAll(inputs: PublicValidationInput[], options?: PublicBatchValidationOptions): Promise<PublicValidationResult[]>;
  detectAnomalies(resources: unknown[], config?: Partial<AnomalyDetectorConfig>): Promise<AnomalyFinding[]>;
}

export interface RecordsValidatorInspection {
  isCreated(): boolean;
  isInitialized(): Promise<boolean>;
  isAvailable(): boolean;
  isProfileSupported(
    profileUrl: string,
    fhirVersion?: PublicFhirVersion,
    runtimeScopeKey?: string,
  ): ReturnType<RecordsValidator['isProfileSupported']>;
  waitForInitialization(): ReturnType<RecordsValidator['waitForInitialization']>;
  getSdLoader(
    fhirVersion?: PublicFhirVersion,
    runtimeScopeKey?: string,
  ): Promise<ReturnType<RecordsValidator['getSdLoader']>>;
  loadProfileWithSnapshot(
    profileUrl: string,
    fhirVersion?: PublicFhirVersion,
    runtimeScopeKey?: string,
  ): ReturnType<RecordsValidator['loadProfileWithSnapshot']>;
  registerQuestionnaire(
    questionnaire: { item?: unknown },
    fhirVersion?: PublicFhirVersion,
    runtimeScopeKey?: string,
  ): Promise<boolean>;
  registerSupportingResource?(
    resource: unknown,
    fhirVersion?: PublicFhirVersion,
    runtimeScopeKey?: string,
  ): Promise<boolean>;
  getQuestionnaire(
    canonicalOrRef: Parameters<RecordsValidator['getQuestionnaire']>[0],
    fhirVersion?: PublicFhirVersion,
    runtimeScopeKey?: string,
  ): Promise<ReturnType<RecordsValidator['getQuestionnaire']>>;
  getConstraintDiagnostics(): Promise<ReturnType<RecordsValidator['getConstraintDiagnostics']>>;
  getFHIRPathCacheStats(): ReturnType<RecordsValidator['getFHIRPathCacheStats']>;
  getPinnedCanonicalCount(): ReturnType<RecordsValidator['getPinnedCanonicalCount']>;
  getPinnedCanonicalFingerprint(): ReturnType<RecordsValidator['getPinnedCanonicalFingerprint']>;
}

export interface RecordsValidatorAdministration {
  configureTerminologyResolution(config: Partial<TerminologyResolutionWithProviderConfig> & { provider: TerminologyProvider }): Promise<void>;
  configureTerminologyResolution(config: TerminologyResolutionWithProviderConfig): Promise<void>;
  /** Scoped invalidation retires matching runtimes; in-flight leases stay isolated on the old instances. */
  clearTerminologyCache(options?: { runtimeScopePrefix: string }): Promise<ReturnType<RecordsValidator['clearTerminologyCache']>>;
  registerTerminologyResource(
    resource: unknown,
    fhirVersion?: PublicFhirVersion,
    runtimeScopeKey?: string,
  ): Promise<ReturnType<RecordsValidator['registerTerminologyResource']>>;
  clearConstraintDiagnostics(): Promise<ReturnType<RecordsValidator['clearConstraintDiagnostics']>>;
  clearFHIRPathCaches(): Promise<void>;
  clearProfileCache(): Promise<ReturnType<RecordsValidator['clearProfileCache']> | undefined>;
  resetProfileWarmupState(): Promise<void>;
  evictProfile(
    profileUrl: string,
    fhirVersion?: PublicFhirVersion,
  ): ReturnType<RecordsValidator['evictProfile']> | undefined;
  setPinnedCanonicals(...args: Parameters<RecordsValidator['setPinnedCanonicals']>): Promise<ReturnType<RecordsValidator['setPinnedCanonicals']>>;
}

export interface RecordsValidatorSingleton
  extends RecordsValidatorValidation, RecordsValidatorInspection, RecordsValidatorAdministration {}

export const MAX_SCOPED_VALIDATOR_INSTANCES = 8;
export const DEFAULT_SCOPED_PROFILE_CACHE_MAX_ENTRIES = 192;
export const MAX_SCOPED_PROFILE_CACHE_MAX_ENTRIES = 4_096;

export function resolveMaxScopedValidatorInstances(
  env: Record<string, string | undefined> = process.env,
): number {
  const configured = Number.parseInt(env.VALIDATION_MAX_SCOPED_INSTANCES ?? '', 10);
  if (Number.isInteger(configured) && configured > 0) {
    return Math.min(configured, MAX_SCOPED_VALIDATOR_INSTANCES);
  }
  const memoryLimitMiB = Number.parseInt(env.MEMORY_LIMIT_MB ?? '', 10);
  if (Number.isInteger(memoryLimitMiB) && memoryLimitMiB > 0) {
    if (memoryLimitMiB <= 2_048) return 2;
    if (memoryLimitMiB <= 4_096) return 4;
  }
  return MAX_SCOPED_VALIDATOR_INSTANCES;
}

export const defaultAllowedPackages = [
  'hl7.fhir.r4.core',
  'hl7.fhir.r4b.core',
  'hl7.fhir.r4.examples',
  'de.gematik.*',
  'de.medizininformatikinitiative.*',
  'de.medizininformatik-initiative.*',
  'de.einwilligungsmanagement',
  'kbv.*',
  'de.basisprofil.*',
  'rki.demis.*',
  'hl7.eu.*',
  'hl7.fhir.eu.*',
  'hl7.fhir.us.*',
  'uk.nhsdigital.*',
  'fhir.r4.ukcore.*',
  'hl7.fhir.uk.*',
  'uk.core',
  'uk.core.r4.v2',
  'hl7.fhir.au.*',
  'nictiz.*',
  'iknl.*',
  'ihe.*',
  'hl7.fhir.uv.*',
] as const;

export const emptyPinnedCanonicalFingerprint = {
  algorithm: 'sha256-sorted-canonical-v1' as const,
  count: 0,
  sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
};

export function resolveScopedProfileCacheMaxEntries(): number {
  const parsed = Number.parseInt(
    process.env.VALIDATION_SCOPED_PROFILE_CACHE_MAX_ENTRIES ?? '',
    10,
  );
  return Number.isInteger(parsed) && parsed > 0
    ? Math.min(parsed, MAX_SCOPED_PROFILE_CACHE_MAX_ENTRIES)
    : DEFAULT_SCOPED_PROFILE_CACHE_MAX_ENTRIES;
}
