import type { ProfileApplicationSource, ValidationAspectType, ValidationIssue, EngineValidationSettings as ValidationSettings } from '@records-fhir/validation-types';
import type { ProfileCache } from '../cache/profile-cache.js';
import { inferCodeBasedProfiles } from './code-inferred-profiles.js';
import { getCompiledProfilePlan } from './compiled-profile-plan.js';
import { withBatchInputDigestScope } from './profile-conformance-reuse.js';
import { deduplicateResources, groupResourcesByProfile, isRecord, preloadProfiles, resourceIdOf, resourceTypeOf, type DeduplicationResult, type FhirClientLike, type ProfileWarmupCoordinator } from './profile-loader-utils.js';
import type { SnapshotGenerator } from './snapshot-generator.js';
import type { StructureDefinitionLoader } from './structure-definition-loader.js';
import type { StructureDefinition } from './structure-definition-types.js';
import { createValidationErrorIssue as _createValidationErrorIssue, getDeclaredProfiles } from './validation-utils.js';
import type { CustomRuleSelectedRelease } from '../custom-rules/applicability.js';
import { logger } from '../logger.js';
import { getProfileSource, type ProfileSourceContext } from '../persistence/index.js';
import { operationalResourceReference, validationFailureMetadata } from '../utils/sensitive-logging-metadata.js';
import type { ReferenceResolver } from '../validators/slicing-validator.js';

const MAX_EMBEDDED_PROFILE_DISCOVERY_NODES = 2_048;

const PROGRESS_NOTIFICATION_BATCH_SIZE = 8;
const PROGRESS_NOTIFICATION_FLUSH_MS = 100;

export interface BatchedNotificationQueue<T> {
  enqueue: (resource: Record<string, unknown>, result: T) => void;
  drain: () => Promise<void>;
  cancel: () => Promise<void>;
  getFailure: () => unknown;
}

/** Coalesce async per-resource callbacks so worker loops do not stall on per-item round-trips. */
export function createBatchedNotificationQueue<T>(
  notify: (resource: Record<string, unknown>, result: T) => void | Promise<void>,
  shouldSkip: () => boolean,
  onFailure: (error: unknown) => void,
): BatchedNotificationQueue<T> {
  const pending: Array<{ resource: Record<string, unknown>; result: T }> = [];
  const inFlight = new Set<Promise<void>>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let failure: unknown;

  const clearTimer = () => {
    if (timer === undefined) return;
    clearTimeout(timer);
    timer = undefined;
  };

  const flush = () => {
    clearTimer();
    if (pending.length === 0 || failure !== undefined || shouldSkip()) return;
    const batch = pending.splice(0, pending.length);
    const task = Promise.all(
      batch.map(async ({ resource, result }) => {
        if (failure !== undefined || shouldSkip()) return;
        await notify(resource, result);
      }),
    )
      .then(() => undefined, (error: unknown) => {
        if (failure === undefined) failure = error;
        onFailure(error);
      })
      .finally(() => {
        inFlight.delete(task);
      });
    inFlight.add(task);
  };

  return {
    enqueue(resource, result) {
      if (failure !== undefined) throw failure;
      pending.push({ resource, result });
      if (pending.length >= PROGRESS_NOTIFICATION_BATCH_SIZE) {
        flush();
      } else if (timer === undefined) {
        timer = setTimeout(() => {
          timer = undefined;
          flush();
        }, PROGRESS_NOTIFICATION_FLUSH_MS);
        timer.unref?.();
      }
    },
    async drain() {
      while (pending.length > 0 || inFlight.size > 0) {
        if (pending.length > 0) flush();
        if (inFlight.size > 0) await Promise.all(Array.from(inFlight));
        if (failure !== undefined) throw failure;
        if (shouldSkip()) {
          pending.length = 0;
          break;
        }
      }
    },
    async cancel() {
      clearTimer();
      pending.length = 0;
      if (inFlight.size > 0) await Promise.allSettled(Array.from(inFlight));
    },
    getFailure: () => failure,
  };
}

interface SourceOptions {
  organizationId?: number; serverId?: number; fhirVersion?: 'R4' | 'R5' | 'R6'; settings?: unknown;
}

function readPinnedVersions(settings: Record<string, unknown> | undefined): Record<string, string> | undefined {
  const packageDownload = isRecord(settings?.packageDownload) ? settings.packageDownload : undefined;
  const raw = isRecord(packageDownload?.pinnedVersions) ? packageDownload.pinnedVersions : undefined;
  if (!raw) return undefined;
  const entries = Object.entries(raw).filter(
    (entry): entry is [string, string] => typeof entry[0] === 'string' && entry[0].length > 0 && typeof entry[1] === 'string' && entry[1].length > 0,
  );
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

/** Every nested execution boundary carries the same immutable terminology identity. */
export function createValidationSourceContext(options: SourceOptions): ProfileSourceContext {
  const settings = isRecord(options.settings) ? options.settings : undefined;
  const resolution = isRecord(settings?.terminologyResolution) ? settings.terminologyResolution : undefined;
  const snapshot = resolution?.snapshot;
  const sha256 = isRecord(snapshot) ? snapshot.sha256 : undefined;
  if (snapshot !== undefined && (typeof sha256 !== 'string'
    || !/^[a-f0-9]{64}$/.test(sha256))) throw new Error('Invalid terminology snapshot identity');
  const pinnedVersions = readPinnedVersions(settings);
  return { organizationId: options.organizationId, serverId: options.serverId, fhirVersion: options.fhirVersion ?? 'R4',
    ...(typeof sha256 === 'string' ? { terminologySnapshotSha256: sha256 } : {}),
    ...(pinnedVersions ? { pinnedVersions } : {}) };
}

/** Admission and source identity must be established before any terminology cache is consulted. */
export async function resolveTerminologySourceContext(options: SourceOptions): Promise<ProfileSourceContext> {
  const settings = options.settings as ValidationSettings | undefined;
  const context = createValidationSourceContext(options);
  if (settings?.terminologyResolution?.snapshot) {
    const source = getProfileSource();
    if (!source.assertTerminologySnapshot) throw new Error('The host does not support immutable terminology snapshots');
    await source.assertTerminologySnapshot(settings, context);
  }
  return context;
}

export interface AppliedProfileBasis {
  profileUrl: string;
  source: ProfileApplicationSource;
}

export interface BatchValidationOptions {
  fhirVersion?: 'R4' | 'R5' | 'R6';
  selectedRelease?: CustomRuleSelectedRelease | null;
  maxConcurrency?: number;
  profileUrl?: string;
  /** Original selection source for each input resource, before host profile materialization. */
  profileSources?: ProfileApplicationSource[];
  /** Complete effective profile selection per resource; an empty entry keeps normal inference. */
  profileApplications?: AppliedProfileBasis[][];
  aspects?: ValidationAspectType[];
  settings?: ValidationSettings;
  fhirClient?: FhirClientLike;
  referenceResolver?: ReferenceResolver;
  organizationId?: number;
  serverId?: number;
  runtimeScopeKey?: string;
  onResourceValidated?: (resource: Record<string, unknown>, result: unknown) => void | Promise<void>;
  onEmbeddedResourceValidated?: (resource: Record<string, unknown>, result: unknown) => void | Promise<void>;
  shouldStop?: () => boolean;
  scheduleValidation?: <T>(task: () => Promise<T>) => Promise<T>;
}

export interface BatchValidatorContext<T = ValidationIssue[]> {
  sdLoader: StructureDefinitionLoader;
  profileCache: ProfileCache;
  snapshotGenerator: SnapshotGenerator;
  profileWarmupCoordinator?: ProfileWarmupCoordinator;
  validateResource: (resource: unknown, profileUrl: string, fhirVersion: 'R4' | 'R5' | 'R6') => Promise<T>;
}

type AspectTimingResult = {
  aspects?: Array<{
    aspect?: string;
    validationTime?: number;
    issues?: unknown[];
  }>;
};

export class BatchValidationAbortedError extends Error {
  constructor() {
    super('Batch validation stopped');
    this.name = 'BatchValidationAbortedError';
  }
}

export function isBatchValidationAbortedError(error: unknown): error is BatchValidationAbortedError {
  return error instanceof BatchValidationAbortedError ||
    (error instanceof Error && error.name === 'BatchValidationAbortedError');
}

function throwIfBatchStopped(options: BatchValidationOptions): void {
  if (options.shouldStop?.()) {
    throw new BatchValidationAbortedError();
  }
}

/**
 * Execute batch validation
 */
export async function executeBatchValidation<T = ValidationIssue[]>(
  resources: unknown[],
  options: BatchValidationOptions,
  context: BatchValidatorContext<T>
): Promise<Map<unknown, T>> {
  if (options.profileSources && options.profileSources.length !== resources.length) {
    throw new Error('Profile sources must match the input resource count');
  }
  if (options.profileApplications && options.profileApplications.length !== resources.length) {
    throw new Error('Profile applications must match the input resource count');
  }
  const fhirVersion = options.fhirVersion || 'R4';
  const maxConcurrency = options.maxConcurrency || 10;
  const profileSourceContext = createValidationSourceContext({ ...options, fhirVersion });

  context.sdLoader.setProfileResolutionContext(profileSourceContext, options.settings);

  logger.info(`[RecordsValidator] ⚡ Starting batch validation of ${resources.length} resources (concurrency: ${maxConcurrency})`);

  try {
    throwIfBatchStopped(options);

    // Step 1: Deduplicate resources by content hash (single-item / single-Bundle
    // inputs cannot have duplicates and skip full-tree SHA-256 serialization).
    const dedupStart = Date.now();
    const { unique, duplicateMap }: DeduplicationResult<unknown> = resources.length <= 1
      ? { unique: resources.slice(), duplicateMap: new Map<string, unknown[]>() }
      : deduplicateResources(resources, options.profileSources, options.profileApplications);
    const dedupTime = Date.now() - dedupStart;
    logger.info(`[RecordsValidator] ✓ Deduplicated in ${dedupTime}ms: ${resources.length} → ${unique.length} unique resources`);

    // Step 2: Group resources by profile URL for efficient profile loading
    const groupStart = Date.now();
    const groupedByProfile = groupResourcesByProfile(unique, options.profileUrl);
    const groupTime = Date.now() - groupStart;
    logger.info(`[RecordsValidator] ✓ Grouped in ${groupTime}ms into ${groupedByProfile.size} profile(s)`);

    // Step 3: Pre-load all required top-level and embedded Bundle/contained profiles
    // in parallel and pre-compile their snapshots' CompiledProfilePlans once.
    const preloadStart = Date.now();
    throwIfBatchStopped(options);
    const profileUrls = collectBatchPreloadProfileUrls(groupedByProfile, unique);
    await preloadProfiles(
      context.sdLoader,
      context.profileCache,
      context.snapshotGenerator,
      profileUrls,
      fhirVersion,
      options.fhirClient,
      options.settings,
      profileSourceContext,
      context.profileWarmupCoordinator,
    );
    prewarmCompiledProfilePlans(context.profileCache, profileUrls, fhirVersion);
    const preloadTime = Date.now() - preloadStart;
    logger.info(`[RecordsValidator] ✓ Pre-loaded ${profileUrls.length} profile(s) in ${preloadTime}ms`);

    // Step 4: Validate all resources with one bounded worker pool. Profiles
    // are already preloaded, so serial profile groups and lock-step chunks only
    // create head-of-line blocking when one resource is slower than its peers.
    const runValidation = () => validateBatchWorkItems(
      groupedByProfile,
      fhirVersion,
      maxConcurrency,
      options,
      context,
    );
    const useBatchDigestScope = !options.onResourceValidated && !options.onEmbeddedResourceValidated;
    const { resultsMap, validationTime } = useBatchDigestScope
      ? await withBatchInputDigestScope([...unique, options.settings], runValidation, options.settings)
      : await runValidation();
    logger.info(`[RecordsValidator] ✓ All validations complete in ${validationTime}ms`);

    // Step 5: Fan out results to duplicate resources
    const fanoutStart = Date.now();
    let fanoutCount = 0;
    const fanoutNotifications = options.onResourceValidated && duplicateMap.size > 0
      ? createBatchedNotificationQueue<T>(
          options.onResourceValidated,
          () => Boolean(options.shouldStop?.()),
          () => undefined,
        )
      : undefined;
    try {
      for (const [_hash, duplicates] of duplicateMap.entries()) {
        const firstResource = duplicates[0];
        const result = resultsMap.get(firstResource);

        if (result) {
          // Copy issues to all duplicates and emit per-resource notifications so
          // streaming progress and persistence sinks observe every input resource.
          for (let i = 1; i < duplicates.length; i++) {
            throwIfBatchStopped(options);
            const duplicate = duplicates[i];
            resultsMap.set(duplicate, result);
            if (fanoutNotifications && isRecord(duplicate)) {
              fanoutNotifications.enqueue(duplicate, result);
            }
            fanoutCount++;
          }
        }
      }
      if (fanoutNotifications) {
        const fanoutFailure = fanoutNotifications.getFailure();
        if (fanoutFailure !== undefined) throw fanoutFailure;
        throwIfBatchStopped(options);
        await fanoutNotifications.drain();
        throwIfBatchStopped(options);
      }
    } finally {
      await fanoutNotifications?.cancel();
    }
    const fanoutTime = Date.now() - fanoutStart;
    if (fanoutCount > 0) {
      logger.info(`[RecordsValidator] ✓ Fanned out results to ${fanoutCount} duplicates in ${fanoutTime}ms`);
    }

    const totalTime = Date.now() - dedupStart;
    const avgTime = totalTime / resources.length;

    // Detailed timing breakdown
    logger.info(`[RecordsValidator] ⚡ Batch validation complete in ${totalTime}ms (avg ${avgTime.toFixed(2)}ms/resource)`);
    logger.info(`[RecordsValidator] 📊 Timing breakdown:`);
    logger.info(`[RecordsValidator]   - Deduplication: ${dedupTime}ms (${(dedupTime / totalTime * 100).toFixed(1)}%)`);
    logger.info(`[RecordsValidator]   - Grouping: ${groupTime}ms (${(groupTime / totalTime * 100).toFixed(1)}%)`);
    logger.info(`[RecordsValidator]   - Profile loading: ${preloadTime}ms (${(preloadTime / totalTime * 100).toFixed(1)}%)`);
    logger.info(`[RecordsValidator]   - Validation: ${validationTime}ms (${(validationTime / totalTime * 100).toFixed(1)}%)`);
    logger.info(`[RecordsValidator]   - Fanout: ${fanoutTime}ms (${(fanoutTime / totalTime * 100).toFixed(1)}%)`);

    return resultsMap;

  } catch (error) {
    if (isBatchValidationAbortedError(error)) {
      logger.info('[RecordsValidator] Batch validation stopped before completion');
      throw error;
    }

    logger.error('[RecordsValidator] Batch validation error', validationFailureMetadata(error));

    // Return error results for all resources
    const resultsMap = new Map<unknown, T>();
    // Note: We can't generate a generic error T here easily.
    // So we'll iterate and try to assume ValidationIssue[] if T is not specified, 
    // or just rethrow if we can't be sure?
    // For backward compatibility, if T is ValidationIssue[], we can return ValidationIssue[].
    // But we don't know T at runtime.
    // The previous code returned ValidationIssue[].
    // Best effort: throw error if we can't return T.

    if (resources.length > 0) {
      // It's safer to just throw the error back to the caller in this generic context
      // OR return an empty map and let caller handle.
      // But the original code returned a Map with error issues.
      throw error;
    }

    return resultsMap;
  }
}

async function validateBatchWorkItems<T>(
  groupedByProfile: Map<string, unknown[]>,
  fhirVersion: 'R4' | 'R5' | 'R6',
  maxConcurrency: number,
  options: BatchValidationOptions,
  context: BatchValidatorContext<T>,
): Promise<{ resultsMap: Map<unknown, T>; validationTime: number }> {
  const validationStart = Date.now();
  const resultsMap = new Map<unknown, T>();
  const workItems = Array.from(groupedByProfile.entries()).flatMap(
    ([profileUrl, resourceGroup]) => resourceGroup.map(resource => ({ profileUrl, resource })),
  );
  let nextWorkIndex = 0;
  let workerFailed = false;
  const workerCount = Math.min(Math.max(1, maxConcurrency), workItems.length);
  const notifications = options.onResourceValidated
    ? createBatchedNotificationQueue<T>(
        options.onResourceValidated,
        () => workerFailed || Boolean(options.shouldStop?.()),
        () => { workerFailed = true; },
      )
    : undefined;

  const runWorker = async () => {
    while (!workerFailed) {
      throwIfBatchStopped(options);
      const workIndex = nextWorkIndex++;
      if (workIndex >= workItems.length) return;
      const { resource, profileUrl } = workItems[workIndex];
      const resourceStart = Date.now();
      let executionStart: number | undefined;
      let executionMs = 0;

      try {
        const validate = async () => {
          throwIfBatchStopped(options);
          if (workerFailed) throw new BatchValidationAbortedError();
          executionStart = Date.now();
          try { return await context.validateResource(resource, profileUrl, fhirVersion); }
          finally { executionMs = Date.now() - executionStart; }
        };
        const result = options.scheduleValidation
          ? await options.scheduleValidation(validate)
          : await validate();
        throwIfBatchStopped(options);
        if (workerFailed) return;
        const resourceTime = Date.now() - resourceStart;

        if (resourceTime > 500) {
          const aspectBreakdown = formatAspectTimingBreakdown(result);
          logger.warn('[RecordsValidator] Slow validation', {
            ...operationalResourceReference(resourceTypeOf(resource), resourceIdOf(resource)),
            durationMs: resourceTime,
            queueWaitMs: (executionStart ?? Date.now()) - resourceStart,
            executionMs,
            ...(aspectBreakdown ? { aspectBreakdown } : {}),
          });
        }

        resultsMap.set(resource, result);
        if (notifications && isRecord(resource)) {
          notifications.enqueue(resource, result);
        }
      } catch (error) {
        workerFailed = true;
        throw error;
      }
    }
  };

  try {
    const outcomes = await Promise.allSettled(Array.from({ length: workerCount }, runWorker));
    const failed = outcomes.find(outcome => outcome.status === 'rejected');
    if (failed?.status === 'rejected') throw failed.reason;
    const notificationFailure = notifications?.getFailure();
    if (notificationFailure !== undefined) throw notificationFailure;
    throwIfBatchStopped(options);
    await notifications?.drain();
    throwIfBatchStopped(options);
    return { resultsMap, validationTime: Date.now() - validationStart };
  } finally {
    await notifications?.cancel();
  }
}

function collectBatchPreloadProfileUrls(
  groupedByProfile: ReadonlyMap<string, unknown[]>,
  uniqueResources: readonly unknown[],
): string[] {
  const urls = new Set<string>(groupedByProfile.keys());
  const pending: unknown[] = [];
  const visited = new WeakSet<object>();

  for (const resource of uniqueResources) {
    if (!isRecord(resource)) continue;
    visited.add(resource);
    for (const declared of getDeclaredProfiles(resource).slice(1)) {
      urls.add(declared);
    }
    enqueueEmbeddedResources(resource, pending);
  }

  let inspected = 0;
  while (pending.length > 0 && inspected < MAX_EMBEDDED_PROFILE_DISCOVERY_NODES) {
    const current = pending.pop();
    if (!isRecord(current) || visited.has(current)) continue;
    visited.add(current);
    inspected++;

    const type = typeof current.resourceType === 'string' && current.resourceType.length > 0
      ? current.resourceType
      : undefined;
    if (!type) continue;

    const declared = getDeclaredProfiles(current);
    if (declared.length > 0) {
      for (const url of declared) urls.add(url);
    } else {
      const inferred = inferCodeBasedProfiles(current);
      if (inferred.length > 0) {
        for (const url of inferred) urls.add(url);
      } else {
        urls.add(`http://hl7.org/fhir/StructureDefinition/${type}`);
      }
    }
    enqueueEmbeddedResources(current, pending);
  }

  return Array.from(urls);
}

function enqueueEmbeddedResources(resource: Record<string, unknown>, pending: unknown[]): void {
  if (Array.isArray(resource.contained)) {
    for (let i = resource.contained.length - 1; i >= 0; i--) {
      pending.push(resource.contained[i]);
    }
  }
  if (resource.resourceType === 'Bundle' && Array.isArray(resource.entry)) {
    for (let i = resource.entry.length - 1; i >= 0; i--) {
      const entry = resource.entry[i];
      if (isRecord(entry) && entry.resource !== undefined) {
        pending.push(entry.resource);
      }
    }
  }
}

function prewarmCompiledProfilePlans(
  profileCache: ProfileCache,
  profileUrls: readonly string[],
  fhirVersion: 'R4' | 'R5' | 'R6',
): void {
  for (const url of profileUrls) {
    const cached = profileCache.get(`${url}:${fhirVersion}:snapshot`) as StructureDefinition | null | undefined;
    if (cached && typeof cached === 'object' && cached.resourceType === 'StructureDefinition') {
      getCompiledProfilePlan(cached);
    }
  }
}

function formatAspectTimingBreakdown(result: unknown): string | null {
  if (!result || typeof result !== 'object') return null;
  const aspects = (result as AspectTimingResult).aspects;
  if (!Array.isArray(aspects) || aspects.length === 0) return null;

  return aspects
    .map((aspect) => ({
      name: aspect.aspect || 'unknown',
      time: Number(aspect.validationTime ?? 0),
      issues: Array.isArray(aspect.issues) ? aspect.issues.length : 0,
    }))
    .sort((a, b) => b.time - a.time)
    .slice(0, 4)
    .map((aspect) => `${aspect.name}=${aspect.time}ms/${aspect.issues} issues`)
    .join(', ');
}

/**
 * Compatibility surface for batch helpers. Production callers should import
 * the focused resource-planning, profile-preloading, or warmup module.
 */
export {
  chunkArray,
  deduplicateResources,
  groupResourcesByProfile,
  type DeduplicationResult,
} from './profile-loader-utils.js';
export { preloadProfiles } from './profile-loader-utils.js';
export {
  resetWarmupState,
  warmupProfileCacheFromDatabase,
} from './profile-loader-utils.js';
