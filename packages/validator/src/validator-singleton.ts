import { RecordsValidator } from './core/validator-engine.js';
import type { FhirClientLike } from './core/profile-loader-utils.js';
import { fingerprintPinnedCanonicals } from './core/sd-loader-pinned-canonical.js';
import type { ValidationIssue, EngineValidationSettings as ValidationSettings } from '@records-fhir/validation-types';
import { resolveFhirReleaseContext, validateAllResources, type PublicFhirVersion } from './public-validation-api.js';
import { logger } from './logger.js';
import { ValidatorRuntimeRegistry } from './validator-runtime-registry.js';
import {
  configurePublicReleaseRuntime,
  settingsWithPublicRelease,
} from './public-release-runtime.js';
import type {
  RecordsValidationRequest,
  RecordsValidatorRuntimeConfiguration,
  RecordsValidatorRuntimeLease,
  RecordsValidatorSingleton,
} from './validator-singleton-types.js';
import * as singletonDefaults from './validator-singleton-defaults.js';
export { resolveScopedProfileCacheMaxEntries } from './validator-singleton-defaults.js';
import { mergeConstraintDiagnostics } from './validator-constraint-diagnostics.js';
import { mergeFHIRPathCacheStats } from './validator-fhirpath-cache-stats.js';
import { snapshotTerminologyConfig } from './validators/terminology-config-snapshot.js';
import { DEFAULT_RESOLUTION_CONFIG } from './validators/valueset-types.js';
import type { TerminologyResolutionWithProviderConfig } from './terminology/terminology-provider.js';
import { prepareConfiguredRecordsRuntime, resolveConfiguredRecordsBatchRuntime, resolveConfiguredRecordsRuntime } from './validator-configured-runtime.js';
import type { RecordsValidatorConfig } from './core/validator-engine-config.js';
import { parseAllowedPackages } from './core/sd-loader-package-config.js';
export type {
  RecordsValidationRequest,
  RecordsValidatorAdministration,
  RecordsValidatorInspection,
  RecordsValidatorRuntimeConfiguration, RecordsValidatorRuntimeLease, RecordsValidatorSingleton,
  RecordsValidatorValidation,
} from './validator-singleton-types.js';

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
