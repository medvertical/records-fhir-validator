import type { ValidationIssue, EngineValidationSettings as ValidationSettings } from '@records-fhir/validation-types';
import type { FhirClientLike } from './core/profile-loader-utils.js';
import { parseAllowedPackages } from './core/sd-loader-filesystem.js';
import { fingerprintPinnedCanonicals } from './core/sd-loader-policy-state.js';
import type { RecordsValidatorConfig } from './core/validator-engine-config.js';
import { RecordsValidator } from './core/validator-engine.js';
import { logger } from './logger.js';
import * as singletonDefaults from './public-validation-api.js';
import { configurePublicReleaseRuntime, preparePublicReleaseRuntime, resolveFhirReleaseContext, settingsWithPublicRelease, validateAllResources, type PublicFhirVersion, type RecordsBatchValidationOptions, type RecordsValidationRequest, type RecordsValidatorRuntimeConfiguration, type RecordsValidatorRuntimeLease, type RecordsValidatorSingleton } from './public-validation-api.js';
import type { TerminologyResolutionWithProviderConfig } from './terminology/terminology-provider.js';
import { combineFHIRPathCacheStats, emptyFHIRPathCacheStats, type FHIRPathExpressionCacheStats } from './validators/fhirpath-memberof-precheck.js';
import { snapshotTerminologyConfig } from './validators/terminology-api-client-runtime.js';
import { DEFAULT_RESOLUTION_CONFIG } from './validators/valueset-types.js';

export interface RuntimeLease<T> {
  promise: Promise<T>;
  release(): void;
}

interface RuntimeEntry<T> {
  promise: Promise<T>;
  instance?: T;
  leases: number;
}

/** Retryable global/scoped runtime registry with leased LRU eviction. */
export class ValidatorRuntimeRegistry<T, Configuration = never> {
  private defaultInstance: T | null = null;
  private defaultPromise: Promise<T> | null = null;
  private readonly scopedEntries = new Map<string, RuntimeEntry<T>>();

  constructor(
    private readonly factory: (scoped: boolean, configuration?: Configuration) => Promise<T>,
    private readonly maxScopedEntries: number,
  ) {}

  get(runtimeScopeKey?: string, configuration?: Configuration): Promise<T> {
    return runtimeScopeKey
      ? this.getScopedEntry(runtimeScopeKey, configuration).promise
      : this.getDefault();
  }

  acquire(runtimeScopeKey?: string, configuration?: Configuration): RuntimeLease<T> {
    if (!runtimeScopeKey) {
      return { promise: this.getDefault(), release: () => undefined };
    }

    const entry = this.getScopedEntry(runtimeScopeKey, configuration);
    entry.leases++;
    let released = false;
    return {
      promise: entry.promise,
      release: () => {
        if (released) return;
        released = true;
        entry.leases = Math.max(0, entry.leases - 1);
        this.trimScopedEntries();
      },
    };
  }

  peekDefault(): T | null {
    return this.defaultInstance;
  }

  currentPromises(): Promise<T>[] {
    const promises = [...this.scopedEntries.values()].map(entry => entry.promise);
    if (this.defaultPromise) promises.unshift(this.defaultPromise);
    return promises;
  }

  retireScopes(prefix: string): void {
    for (const key of this.scopedEntries.keys()) {
      if (key.startsWith(prefix)) this.scopedEntries.delete(key);
    }
    // Active leases keep their old instance until release; future acquisitions
    // cannot observe a late write to that retired generation.
  }

  currentInstances(): T[] {
    const instances = [...this.scopedEntries.values()]
      .flatMap(entry => entry.instance ? [entry.instance] : []);
    return this.defaultInstance ? [this.defaultInstance, ...instances] : instances;
  }

  currentScopedEntries(): ReadonlyArray<{ instance?: T; promise: Promise<T> }> {
    return [...this.scopedEntries.values()];
  }

  private getDefault(): Promise<T> {
    if (this.defaultPromise) return this.defaultPromise;

    const pending = this.factory(false).then(
      instance => {
        if (this.defaultPromise === pending) this.defaultInstance = instance;
        return instance;
      },
      error => {
        if (this.defaultPromise === pending) this.defaultPromise = null;
        throw error;
      },
    );
    this.defaultPromise = pending;
    return pending;
  }

  private getScopedEntry(runtimeScopeKey: string, configuration?: Configuration): RuntimeEntry<T> {
    const existing = this.scopedEntries.get(runtimeScopeKey);
    if (existing) {
      this.scopedEntries.delete(runtimeScopeKey);
      this.scopedEntries.set(runtimeScopeKey, existing);
      return existing;
    }

    const entry = { leases: 0 } as RuntimeEntry<T>;
    entry.promise = (configuration === undefined ? this.factory(true) : this.factory(true, configuration)).then(
      instance => {
        if (this.scopedEntries.get(runtimeScopeKey) === entry) entry.instance = instance;
        return instance;
      },
      error => {
        if (this.scopedEntries.get(runtimeScopeKey) === entry) {
          this.scopedEntries.delete(runtimeScopeKey);
        }
        throw error;
      },
    );
    this.scopedEntries.set(runtimeScopeKey, entry);
    this.trimScopedEntries();
    return entry;
  }

  private trimScopedEntries(): void {
    while (this.scopedEntries.size > this.maxScopedEntries) {
      const oldestUnleased = [...this.scopedEntries.entries()]
        .find(([, entry]) => entry.leases === 0);
      if (!oldestUnleased) return;
      this.scopedEntries.delete(oldestUnleased[0]);
    }
  }
}

type RuntimeResolver = (key?: string, config?: RecordsValidatorConfig) => Promise<RecordsValidator>;

export function prepareConfiguredRecordsRuntime(
  fhirVersion: PublicFhirVersion,
  runtimeScopeKey?: string,
  runtime?: RecordsValidatorRuntimeConfiguration,
) {
  if (runtime?.fhirVersion && runtime.fhirVersion !== fhirVersion) {
    throw new Error(`Validator runtime configuration requires FHIR ${runtime.fhirVersion}`);
  }
  const key = runtime ? `${runtimeScopeKey ?? 'standalone'}:config:${runtime.key}` : runtimeScopeKey;
  return preparePublicReleaseRuntime(fhirVersion, key);
}

export async function resolveConfiguredRecordsRuntime(
  resolveRuntime: RuntimeResolver, fhirVersion: PublicFhirVersion = 'R4',
  runtimeScopeKey?: string, runtime?: RecordsValidatorRuntimeConfiguration,
) {
  const prepared = prepareConfiguredRecordsRuntime(fhirVersion, runtimeScopeKey, runtime);
  const instance = await resolveRuntime(prepared.runtimeScopeKey, runtime?.config);
  configurePublicReleaseRuntime(instance, prepared.context);
  return { ...prepared, instance };
}

export async function resolveConfiguredRecordsBatchRuntime(
  resolveRuntime: RuntimeResolver, options: RecordsBatchValidationOptions,
  runtime?: RecordsValidatorRuntimeConfiguration,
) {
  const { instance, context, runtimeScopeKey } = await resolveConfiguredRecordsRuntime(
    resolveRuntime, options.fhirVersion, options.runtimeScopeKey, runtime);
  return {
    instance,
    options: {
      ...options,
      fhirVersion: context.engineVersion,
      selectedRelease: options.selectedRelease === undefined ? context.publicVersion : options.selectedRelease,
      runtimeScopeKey,
      settings: settingsWithPublicRelease(options.settings, context),
    },
  };
}

type ConstraintDiagnostics = ReturnType<RecordsValidator['getConstraintDiagnostics']>;
const MAX_AGGREGATED_SAMPLES = 25;

export function mergeConstraintDiagnostics(
  reports: ConstraintDiagnostics[],
): ConstraintDiagnostics {
  const first = reports[0];
  if (!first) throw new Error('At least one validator runtime is required');
  const merged: ConstraintDiagnostics = {
    skippedConstraints: {
      total: first.skippedConstraints.total,
      byReason: { ...first.skippedConstraints.byReason },
      byConstraintKey: { ...first.skippedConstraints.byConstraintKey },
      byProfile: { ...first.skippedConstraints.byProfile },
      samples: [...first.skippedConstraints.samples],
    },
  };
  for (const report of reports.slice(1)) {
    merged.skippedConstraints.total += report.skippedConstraints.total;
    addCounts(merged.skippedConstraints.byReason, report.skippedConstraints.byReason);
    addCounts(merged.skippedConstraints.byConstraintKey, report.skippedConstraints.byConstraintKey);
    addCounts(merged.skippedConstraints.byProfile, report.skippedConstraints.byProfile);
    merged.skippedConstraints.samples.push(...report.skippedConstraints.samples);
  }
  merged.skippedConstraints.samples = merged.skippedConstraints.samples
    .slice(0, MAX_AGGREGATED_SAMPLES);
  return merged;
}

function addCounts<Key extends string>(
  target: Record<Key, number>,
  source: Readonly<Record<Key, number>>,
): void {
  for (const [key, value] of Object.entries(source) as Array<[Key, number]>) {
    target[key] = (target[key] ?? 0) + value;
  }
}

type CombinedStats = ReturnType<RecordsValidator['getFHIRPathCacheStats']>;

export function mergeFHIRPathCacheStats(reports: CombinedStats[]): CombinedStats {
  if (reports.length === 0) return emptyFHIRPathCacheStats();
  return combineFHIRPathCacheStats(
    mergeExpressionStats(reports.map(report => report.constraint)),
    mergeExpressionStats(reports.map(report => report.sdExecutor)),
  );
}

function mergeExpressionStats(
  reports: FHIRPathExpressionCacheStats[],
): FHIRPathExpressionCacheStats {
  const totals = reports.reduce((merged, report) => ({
    hits: merged.hits + report.hits,
    misses: merged.misses + report.misses,
    compileErrors: merged.compileErrors + report.compileErrors,
    size: merged.size + report.size,
  }), { hits: 0, misses: 0, compileErrors: 0, size: 0 });
  const requests = totals.hits + totals.misses;
  return {
    ...totals,
    hitRate: requests > 0 ? `${((totals.hits / requests) * 100).toFixed(1)}%` : '0%',
  };
}

export { resolveScopedProfileCacheMaxEntries } from './public-validation-api.js';
export type {
  RecordsValidationRequest,
  RecordsValidatorAdministration,
  RecordsValidatorInspection,
  RecordsValidatorRuntimeConfiguration, RecordsValidatorRuntimeLease, RecordsValidatorSingleton,
  RecordsValidatorValidation,
} from './public-validation-api.js';

let globalTerminologyResolutionConfig: TerminologyResolutionWithProviderConfig | undefined;
let globalPinnedCanonicals: Map<string, string> | undefined;

async function createRecordsValidator(scoped = false, config?: RecordsValidatorConfig): Promise<RecordsValidator> {
  const instance = new RecordsValidator({
    enableCaching: true,
    strictMode: false,
    timeout: 30000,
    allowedPackages: process.env.FHIR_ALLOWED_PACKAGES ? parseAllowedPackages() : [...singletonDefaults.defaultAllowedPackages],
    profileCacheMaxEntries: scoped ? singletonDefaults.resolveScopedProfileCacheMaxEntries() : undefined,
    prewarmProfileSource: !scoped,
    ...config,
  });
  if (globalTerminologyResolutionConfig) {
    instance.configureTerminologyResolution(globalTerminologyResolutionConfig);
  }
  if (globalPinnedCanonicals) {
    instance.setPinnedCanonicals(new Map(globalPinnedCanonicals));
  }
  logger.info('[RecordsValidator] Validator initialized');
  return instance;
}

const runtimeRegistry = new ValidatorRuntimeRegistry(
  createRecordsValidator,
  singletonDefaults.resolveMaxScopedValidatorInstances(),
);

async function getRecordsValidator(runtimeScopeKey?: string, config?: RecordsValidatorConfig): Promise<RecordsValidator> {
  return runtimeRegistry.get(runtimeScopeKey, config);
}

const getConfiguredRecordsValidator = resolveConfiguredRecordsRuntime.bind(undefined, getRecordsValidator);

function currentOrDefaultValidatorPromises(): Promise<RecordsValidator>[] {
  const current = runtimeRegistry.currentPromises();
  return current.length > 0 ? current : [getRecordsValidator()];
}

export function acquireRecordsValidatorRuntime(
  runtimeScopeKey?: string, fhirVersion: PublicFhirVersion = 'R4',
  runtime?: RecordsValidatorRuntimeConfiguration,
): RecordsValidatorRuntimeLease {
  const prepared = prepareConfiguredRecordsRuntime(fhirVersion, runtimeScopeKey, runtime);
  const primaryLease = runtimeRegistry.acquire(prepared.runtimeScopeKey, runtime?.config);
  const acquiredLeases = new Map<string | undefined, typeof primaryLease>([
    [prepared.runtimeScopeKey, primaryLease],
  ]);
  let released = false;

  function leaseForVersion(requestedVersion: PublicFhirVersion) {
    const requested = prepareConfiguredRecordsRuntime(requestedVersion, runtimeScopeKey, runtime);
    let requestedLease = acquiredLeases.get(requested.runtimeScopeKey);
    if (!requestedLease) {
      requestedLease = runtimeRegistry.acquire(requested.runtimeScopeKey, runtime?.config);
      acquiredLeases.set(requested.runtimeScopeKey, requestedLease);
    }
    return { lease: requestedLease, prepared: requested };
  }

  return {
    async ready() {
      const instance = await primaryLease.promise;
      await instance.waitForInitialization();
      configurePublicReleaseRuntime(instance, prepared.context);
    },
    async loadProfileWithSnapshot(profileUrl, requestedVersion = fhirVersion) {
      const requested = leaseForVersion(requestedVersion);
      const instance = await requested.lease.promise;
      await instance.waitForInitialization();
      configurePublicReleaseRuntime(instance, requested.prepared.context);
      return instance.loadProfileWithSnapshot(
        profileUrl,
        requested.prepared.context.engineVersion,
      );
    },
    async resetProfileWarmupState() {
      const instance = await primaryLease.promise;
      instance.resetProfileWarmupState();
    },
    release() {
      if (released) return;
      released = true;
      for (const acquired of acquiredLeases.values()) acquired.release();
    },
  };
}

async function validateRecordsRequest(
  request: RecordsValidationRequest,
  runtime?: RecordsValidatorRuntimeConfiguration,
): Promise<ValidationIssue[]> {
  const selectedRelease = request.selectedRelease;
  const { context, instance } = await getConfiguredRecordsValidator(
    request.fhirVersion ?? 'R4',
    request.runtimeScopeKey,
    runtime,
  );
  const releaseArg = selectedRelease === undefined ? context.publicVersion : selectedRelease;
  const effectiveSettings = settingsWithPublicRelease(request.settings, context);
  const args: Parameters<RecordsValidator['validate']> = [
    request.resource, request.profileUrl, context.engineVersion, effectiveSettings,
    request.fhirClient, request.referenceResolver, request.organizationId, request.serverId, 0, releaseArg,
  ];
  if (request.launchContext !== undefined || request.bundleRules !== undefined) {
    args.push(request.launchContext);
    if (request.bundleRules !== undefined) args.push(request.bundleRules);
  }
  return instance.validate(...args);
}

export const recordsValidator: RecordsValidatorSingleton = {
  validateRequest: validateRecordsRequest,
  async validate(
    resource: unknown,
    profileUrl?: string,
    fhirVersion?: PublicFhirVersion,
    settings?: ValidationSettings,
    fhirClient?: FhirClientLike,
    referenceResolver?: Parameters<RecordsValidator['validate']>[5],
    organizationId?: number,
    runtimeScopeKey?: string,
    serverId?: number,
  ) {
    return validateRecordsRequest({
      resource,
      profileUrl,
      fhirVersion,
      settings,
      fhirClient,
      referenceResolver,
      organizationId,
      runtimeScopeKey,
      serverId,
    });
  },
  async validateMetadata(...args) {
    const instance = await getRecordsValidator();
    return instance.validateMetadata(...args);
  },
  async validateStructure(resource, fhirVersion = 'R4', recursionDepth = 0, launchContext) {
    const { context, instance } = await getConfiguredRecordsValidator(fhirVersion);
    return instance.validateStructure(resource, context.engineVersion, recursionDepth, launchContext);
  },
  async validateBatch(resources, options = {}, runtime) {
    const configured = await resolveConfiguredRecordsBatchRuntime(getRecordsValidator, options, runtime);
    return configured.instance.validateBatch(resources, configured.options);
  },
  async validateAspects(resource, options, runtime) {
    const configured = await resolveConfiguredRecordsBatchRuntime(getRecordsValidator, options, runtime);
    return configured.instance.validateAspects(resource, configured.options);
  },
  async validateAll(inputs, options) {
    return validateAllResources({
      validate: (resource, profileUrl, releaseContext, settings, fhirClient, selectedRelease) =>
        validateRecordsRequest({
          resource,
          profileUrl,
          fhirVersion: releaseContext.publicVersion,
          selectedRelease,
          settings,
          fhirClient,
        }),
      validateBatch: async (resources, batchOptions, releaseContext) => {
        const configured = await resolveConfiguredRecordsBatchRuntime(getRecordsValidator, {
          ...batchOptions, fhirVersion: releaseContext.publicVersion,
        });
        return configured.instance.validateBatch(resources, configured.options);
      },
    }, inputs, options);
  },
  isCreated() {
    return runtimeRegistry.currentInstances().length > 0;
  },
  async isInitialized() {
    return runtimeRegistry.currentInstances().some(instance => instance.isAvailable());
  },
  isAvailable() {
    return runtimeRegistry.currentInstances().length > 0;
  },
  async isProfileSupported(profileUrl, fhirVersion = 'R4', runtimeScopeKey) {
    const { context, instance } = await getConfiguredRecordsValidator(fhirVersion, runtimeScopeKey);
    return instance.isProfileSupported(profileUrl, context.engineVersion);
  },
  async waitForInitialization() {
    const instance = await getRecordsValidator();
    return instance.waitForInitialization();
  },
  async getSdLoader(fhirVersion = 'R4', runtimeScopeKey) {
    const { instance } = await getConfiguredRecordsValidator(fhirVersion, runtimeScopeKey);
    await instance.waitForInitialization();
    return instance.getSdLoader();
  },
  async loadProfileWithSnapshot(profileUrl, fhirVersion = 'R4', runtimeScopeKey) {
    const { context, instance } = await getConfiguredRecordsValidator(fhirVersion, runtimeScopeKey);
    await instance.waitForInitialization();
    return instance.loadProfileWithSnapshot(profileUrl, context.engineVersion);
  },
  async registerQuestionnaire(questionnaire, fhirVersion = 'R4', runtimeScopeKey) {
    const { context, instance } = await getConfiguredRecordsValidator(fhirVersion, runtimeScopeKey);
    await instance.waitForInitialization();
    const ok = instance.registerQuestionnaire(questionnaire);
    if (ok) await instance.prewarmQuestionnaireAnswerValueSets(questionnaire, context.engineVersion);
    return ok;
  },
  async registerSupportingResource(resource, fhirVersion = 'R4', runtimeScopeKey) {
    const { instance } = await getConfiguredRecordsValidator(fhirVersion, runtimeScopeKey);
    await instance.waitForInitialization();
    return instance.registerSupportingResource(resource);
  },
  async getQuestionnaire(
    canonicalOrRef: string | undefined | null,
    fhirVersion: PublicFhirVersion = 'R4',
    runtimeScopeKey?: string,
  ) {
    const { instance } = await getConfiguredRecordsValidator(fhirVersion, runtimeScopeKey);
    await instance.waitForInitialization();
    return instance.getQuestionnaire(canonicalOrRef);
  },
  async configureTerminologyResolution(config) {
    const merged: TerminologyResolutionWithProviderConfig = { ...DEFAULT_RESOLUTION_CONFIG, ...config };
    const snapshot = snapshotTerminologyConfig(merged);
    globalTerminologyResolutionConfig = snapshot;
    await Promise.all(currentOrDefaultValidatorPromises().map(async entry => {
      (await entry).configureTerminologyResolution(snapshotTerminologyConfig(snapshot));
    }));
  },
  async clearTerminologyCache(options) {
    if (options?.runtimeScopePrefix) {
      runtimeRegistry.retireScopes(options.runtimeScopePrefix);
      return;
    }
    await Promise.all(currentOrDefaultValidatorPromises().map(async entry => {
      (await entry).clearTerminologyCache();
    }));
  },
  async registerTerminologyResource(resource, fhirVersion = 'R4', runtimeScopeKey) {
    const { context, instance } = await getConfiguredRecordsValidator(fhirVersion, runtimeScopeKey);
    return instance.registerTerminologyResource(resource, context.engineVersion);
  },
  async getConstraintDiagnostics() {
    const reports = await Promise.all(currentOrDefaultValidatorPromises().map(async pending =>
      (await pending).getConstraintDiagnostics()));
    return mergeConstraintDiagnostics(reports);
  },
  getFHIRPathCacheStats() {
    return mergeFHIRPathCacheStats(
      runtimeRegistry.currentInstances().map(instance => instance.getFHIRPathCacheStats()),
    );
  },
  async clearConstraintDiagnostics() {
    await Promise.all(currentOrDefaultValidatorPromises().map(async pending => {
      (await pending).clearConstraintDiagnostics();
    }));
  },
  async clearFHIRPathCaches() {
    await Promise.all(runtimeRegistry.currentPromises().map(async pending => {
      (await pending).clearFHIRPathCaches();
    }));
  },
  async clearProfileCache() {
    await Promise.all(runtimeRegistry.currentPromises().map(async pending => {
      (await pending).clearProfileCache();
    }));
  },
  async resetProfileWarmupState() {
    await Promise.all(runtimeRegistry.currentPromises().map(async pending => {
      (await pending).resetProfileWarmupState();
    }));
  },
  evictProfile(profileUrl, fhirVersion = 'R4') {
    const engineVersion = resolveFhirReleaseContext(fhirVersion).engineVersion;
    runtimeRegistry.peekDefault()?.evictProfile(profileUrl, engineVersion);
    for (const entry of runtimeRegistry.currentScopedEntries()) {
      if (entry.instance) {
        entry.instance.evictProfile(profileUrl, engineVersion);
      } else {
        void entry.promise.then(instance => instance.evictProfile(profileUrl, engineVersion));
      }
    }
  },
  async setPinnedCanonicals(pinnedCanonicals) {
    const snapshot = new Map(pinnedCanonicals);
    globalPinnedCanonicals = snapshot;
    await Promise.all(currentOrDefaultValidatorPromises().map(async entry => {
      (await entry).setPinnedCanonicals(new Map(snapshot));
    }));
  },
  getPinnedCanonicalCount(): number {
    return globalPinnedCanonicals?.size ?? runtimeRegistry.peekDefault()?.getPinnedCanonicalCount() ?? 0;
  },
  getPinnedCanonicalFingerprint() {
    if (globalPinnedCanonicals) return fingerprintPinnedCanonicals(globalPinnedCanonicals);
    return runtimeRegistry.peekDefault()?.getPinnedCanonicalFingerprint()
      ?? singletonDefaults.emptyPinnedCanonicalFingerprint;
  },
  async detectAnomalies(resources, config) {
    const instance = await getRecordsValidator();
    return instance.detectAnomalies(resources, config);
  },
};

export function getCombinedFHIRPathCacheStats() {
  return recordsValidator.getFHIRPathCacheStats();
}

export async function ensureRecordsValidatorReady(): Promise<void> {
  const instance = await getRecordsValidator();
  await instance.waitForInitialization();
}

export async function getRecordsValidatorClass() {
  return RecordsValidator;
}
