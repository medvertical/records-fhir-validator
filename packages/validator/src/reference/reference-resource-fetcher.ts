import type { ElementDefinition, StructureDefinition } from '../core/structure-definition-types.js';
import { logger } from '../logger.js';
import { extractBundleEntries, findReferencesInResource } from './bundle-reference-finder.js';
import { parseReference, type ReferenceParseResult } from './reference-type-extractor.js';
import { validationFailureMetadata } from '../utils/sensitive-logging-metadata.js';
import type { ReferenceResolver } from '../validators/slice-preparation-scope.js';

export class ReferenceFetchTimeoutError extends Error {
  constructor() {
    super('Reference fetch timed out');
    this.name = 'ReferenceFetchTimeoutError';
  }
}

export type ReferenceResourceFetcher = (
  reference: string,
  options?: { signal?: AbortSignal },
) => Promise<unknown>;

export function fetchReferenceWithinDeadline(
  resourceFetcher: ReferenceResourceFetcher,
  reference: string,
  startTime: number,
  timeoutMs: number,
): Promise<unknown> {
  const remainingMs = timeoutMs - (Date.now() - startTime);
  if (remainingMs <= 0) return Promise.reject(new ReferenceFetchTimeoutError());
  return new Promise((resolve, reject) => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      const error = new ReferenceFetchTimeoutError();
      reject(error);
      controller.abort(error);
    }, remainingMs);
    Promise.resolve().then(() => resourceFetcher(reference, { signal: controller.signal })).then(
      (resource) => {
        clearTimeout(timer);
        resolve(resource);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

interface SharedRead {
  controller: AbortController;
  promise: Promise<unknown>;
  consumers: number;
  settled: boolean;
}

interface CacheEntry {
  resource: unknown;
  bytes: number;
}

interface ReferenceReadClient {
  getResource?: (resourceType: string, id: string, options?: { signal?: AbortSignal }) => Promise<unknown>;
  getResourceVersion?: (
    resourceType: string,
    id: string,
    versionId: string,
    options?: { signal?: AbortSignal },
  ) => Promise<unknown>;
  getBaseUrl?: () => string;
  baseUrl?: string;
}

const TERMINAL_NOT_FOUND_STATUSES = new Set([404, 410]);
const MAX_CACHE_ENTRIES = 5_000;
const MAX_CACHE_BYTES = 32 * 1024 * 1024;
const NEGATIVE_ENTRY_BYTES = 64;

function isTerminalNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { status?: unknown; statusCode?: unknown; response?: { status?: unknown } };
  const status = Number(candidate.status ?? candidate.statusCode ?? candidate.response?.status);
  return TERMINAL_NOT_FOUND_STATUSES.has(status);
}

function normalizeBaseUrl(raw: string | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    const pathname = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.origin}${pathname}`.toLowerCase();
  } catch {
    return trimmed.replace(/\/+$/, '').toLowerCase();
  }
}

function resolveClientBaseUrl(client: ReferenceReadClient): string | null {
  if (typeof client.getBaseUrl === 'function') {
    return normalizeBaseUrl(client.getBaseUrl());
  }
  return normalizeBaseUrl(client.baseUrl);
}

function matchesClientBaseUrl(parsed: ReferenceParseResult, clientBaseUrl: string | null): boolean {
  if (!clientBaseUrl) return false;
  if (parsed.baseUrl && normalizeBaseUrl(parsed.baseUrl) === clientBaseUrl) return true;
  if (!parsed.resourceType || !parsed.resourceId) return false;
  try {
    const refUrl = new URL(parsed.originalReference.split('|')[0]);
    const normalizedFull = `${refUrl.origin}${refUrl.pathname.replace(/\/+$/, '')}`.toLowerCase();
    const expectedPrefix = `${clientBaseUrl}/${parsed.resourceType.toLowerCase()}/${parsed.resourceId.toLowerCase()}`;
    return normalizedFull === expectedPrefix || normalizedFull.startsWith(`${expectedPrefix}/_history/`);
  } catch {
    return false;
  }
}

function estimatePayloadBytes(value: unknown): number {
  if (value === null || value === undefined) return NEGATIVE_ENTRY_BYTES;
  try {
    return Buffer.byteLength(JSON.stringify(value), 'utf8');
  } catch {
    return 1024;
  }
}

/** Payloads live only as long as this validation session, with a bounded entry + byte cache. */
export function createReferenceResourceFetcher(client: unknown): ReferenceResourceFetcher | undefined {
  if (!client || typeof client !== 'object') return undefined;
  const typedClient = client as ReferenceReadClient;
  const getResource = typedClient.getResource;
  if (typeof getResource !== 'function') return undefined;
  const getResourceVersion = typeof typedClient.getResourceVersion === 'function'
    ? typedClient.getResourceVersion
    : undefined;
  const clientBaseUrl = resolveClientBaseUrl(typedClient);
  const completed = new Map<string, CacheEntry>();
  const pending = new Map<string, SharedRead>();
  let cachedBytes = 0;

  const setCacheEntry = (key: string, resource: unknown): void => {
    const bytes = estimatePayloadBytes(resource);
    if (bytes > MAX_CACHE_BYTES) return;
    const existing = completed.get(key);
    if (existing) {
      cachedBytes -= existing.bytes;
      completed.delete(key);
    }
    while (completed.size >= MAX_CACHE_ENTRIES || (cachedBytes + bytes > MAX_CACHE_BYTES && completed.size > 0)) {
      const oldestKey = completed.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = completed.get(oldestKey);
      if (oldest) cachedBytes -= oldest.bytes;
      completed.delete(oldestKey);
    }
    completed.set(key, { resource, bytes });
    cachedBytes += bytes;
  };

  return async (reference, options) => {
    options?.signal?.throwIfAborted();
    const parsed = parseReference(reference);
    if (!parsed.isValid || !parsed.resourceType || !parsed.resourceId) return null;

    if (parsed.referenceType === 'absolute' || parsed.referenceType === 'canonical') {
      if (!matchesClientBaseUrl(parsed, clientBaseUrl)) return null;
      if (parsed.referenceType === 'canonical' && parsed.version) return null;
    }

    const isHistorical = Boolean(parsed.metadata?.isHistorical || (parsed.referenceType !== 'canonical' && parsed.version));
    if (isHistorical && (!parsed.version || !getResourceVersion)) {
      return null;
    }

    const cacheKey = isHistorical
      ? `${parsed.resourceType}/${parsed.resourceId}/_history/${parsed.version}`
      : `${parsed.resourceType}/${parsed.resourceId}`;

    const cached = completed.get(cacheKey);
    if (cached) {
      completed.delete(cacheKey);
      completed.set(cacheKey, cached);
      return cached.resource;
    }

    let read = pending.get(cacheKey);
    if (!read) {
      const controller = new AbortController();
      const resourceType = parsed.resourceType;
      const resourceId = parsed.resourceId;
      const version = parsed.version;
      const created: SharedRead = {
        controller,
        consumers: 0,
        settled: false,
        promise: Promise.resolve().then(() => {
          controller.signal.throwIfAborted();
          if (isHistorical && version && getResourceVersion) {
            return getResourceVersion.call(client, resourceType, resourceId, version, { signal: controller.signal });
          }
          return getResource.call(client, resourceType, resourceId, { signal: controller.signal });
        }).then(resource => {
          if (!controller.signal.aborted && resource && typeof resource === 'object') {
            setCacheEntry(cacheKey, resource);
          }
          return resource;
        }, (error: unknown) => {
          if (!controller.signal.aborted && isTerminalNotFoundError(error)) {
            setCacheEntry(cacheKey, null);
            return null;
          }
          throw error;
        }).finally(() => {
          created.settled = true;
          if (pending.get(cacheKey) === created) pending.delete(cacheKey);
        }),
      };
      pending.set(cacheKey, created);
      read = created;
    }
    return joinRead(read, options?.signal, () => {
      if (pending.get(cacheKey) === read) pending.delete(cacheKey);
    });
  };
}

function joinRead(read: SharedRead, signal: AbortSignal | undefined, release: () => void): Promise<unknown> {
  read.consumers++;
  return new Promise((resolve, reject) => {
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      signal?.removeEventListener('abort', abort);
      read.consumers--;
      if (read.consumers === 0 && !read.settled) {
        release();
        read.controller.abort(signal?.reason);
      }
    };
    const abort = () => {
      finish();
      reject(signal?.reason);
    };
    signal?.addEventListener('abort', abort, { once: true });
    read.promise.then(resource => {
      finish();
      resolve(resource);
    }, (error: unknown) => {
      finish();
      reject(error);
    });
    if (signal?.aborted) abort();
  });
}

interface RecursiveReferenceFilterContext {
  startTime: number;
  config: {
    validateExternal: boolean;
    validateContained: boolean;
    excludeResourceTypes?: string[];
    maxReferencesPerResource?: number;
    timeoutMs?: number;
  };
}

export interface ReferenceToValidate {
  /** The reference string */
  reference: string;
  /** Resource type if known */
  resourceType?: string;
  /** Resource ID if known */
  resourceId?: string;
  /** Field path where reference was found */
  fieldPath: string;
  /** Parent resource ID */
  parentResourceId: string;
  /** Depth in validation chain */
  depth: number;
}

export function extractReferencesToValidate(
  resource: unknown,
  parentResourceId: string,
  depth: number,
): ReferenceToValidate[] {
  return findReferencesInResource(resource, '', { includeContained: true }).map(
    ({ reference, fieldPath }) => {
      const parseResult = parseReference(reference);
      return {
        reference,
        resourceType: parseResult.resourceType || undefined,
        resourceId: parseResult.resourceId || undefined,
        fieldPath: fieldPath.endsWith('.reference')
          ? fieldPath.slice(0, -'.reference'.length)
          : fieldPath,
        parentResourceId,
        depth,
      };
    },
  );
}

export function filterReferences(
  references: ReferenceToValidate[],
  context: RecursiveReferenceFilterContext,
): ReferenceToValidate[] {
  let filtered = references;

  if (context.config.excludeResourceTypes && context.config.excludeResourceTypes.length > 0) {
    filtered = filtered.filter(
      ref => !ref.resourceType || !context.config.excludeResourceTypes!.includes(ref.resourceType),
    );
  }

  if (!context.config.validateExternal) {
    filtered = filtered.filter(ref => {
      const parseResult = parseReference(ref.reference);
      return parseResult.referenceType !== 'absolute' && parseResult.referenceType !== 'canonical';
    });
  }

  if (!context.config.validateContained) {
    filtered = filtered.filter(ref => !ref.reference.startsWith('#'));
  }

  filtered = Array.from(
    new Map(filtered.map((reference) => [reference.reference, reference])).values(),
  );

  const maxRefs = context.config.maxReferencesPerResource || 10;
  if (filtered.length > maxRefs) {
    logger.debug(
      `[RecursiveReferenceValidator] Limiting references from ${filtered.length} to ${maxRefs}`,
    );
    filtered = filtered.slice(0, maxRefs);
  }

  return filtered;
}

export function resolveContainedReference(
  resource: unknown,
  reference: string,
): Record<string, unknown> | null {
  if (!reference.startsWith('#') || reference === '#') return null;
  const contained = toRecord(resource)?.contained;
  if (!Array.isArray(contained)) return null;

  const containedId = reference.slice(1);
  for (const candidate of contained) {
    const record = toRecord(candidate);
    if (record && record.id === containedId) return record;
  }
  return null;
}

export function resolveBundleReference(
  resource: unknown,
  reference: string,
): Record<string, unknown> | null {
  for (const entry of extractBundleEntries(resource)) {
    const entryResource = entry.resource;
    if (!entryResource) continue;
    if (entry.fullUrl === reference) return entryResource;
    const resourceType = getString(entryResource, 'resourceType');
    const resourceId = getString(entryResource, 'id');
    if (resourceType && resourceId && reference === `${resourceType}/${resourceId}`) {
      return entryResource;
    }
  }

  return null;
}

export class ResourceIdentityRegistry {
  private readonly anonymousResourceIds = new WeakMap<object, string>();
  private anonymousResourceSequence = 0;

  getIdentifier(resource: unknown): string {
    const record = toRecord(resource);
    if (!record) return 'unknown-scalar';
    const resourceType = getString(record, 'resourceType');
    const resourceId = getString(record, 'id');
    if (resourceType && resourceId) return `${resourceType}/${resourceId}`;
    if (resourceId) return resourceId;
    const existing = this.anonymousResourceIds.get(record);
    if (existing) return existing;
    const identifier = `unknown-object-${++this.anonymousResourceSequence}`;
    this.anonymousResourceIds.set(record, identifier);
    return identifier;
  }
}

export function getResourceIdentifier(
  resource: unknown,
  identities: ResourceIdentityRegistry,
): string {
  return identities.getIdentifier(resource);
}

export function isTimeoutReached(context: RecursiveReferenceFilterContext): boolean {
  const elapsed = Date.now() - context.startTime;
  const timeout = context.config.timeoutMs || 30000;
  return elapsed >= timeout;
}

function toRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function getString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === 'string' ? value : undefined;
}

export interface RecursiveValidationConfig {
  enabled: boolean;
  maxDepth: number;
  validateExternal: boolean;
  validateContained: boolean;
  validateBundleEntries: boolean;
  excludeResourceTypes?: string[];
  maxReferencesPerResource?: number;
  timeoutMs?: number;
}

const DEFAULT_RECURSIVE_VALIDATION_CONFIG: RecursiveValidationConfig = {
  enabled: false,
  maxDepth: 1,
  validateExternal: false,
  validateContained: true,
  validateBundleEntries: true,
  excludeResourceTypes: [],
  maxReferencesPerResource: 10,
  timeoutMs: 30_000,
};

export function createSafeRecursiveValidationConfig(
  config: Partial<RecursiveValidationConfig>,
): RecursiveValidationConfig {
  return {
    ...DEFAULT_RECURSIVE_VALIDATION_CONFIG,
    ...config,
    excludeResourceTypes: [...(config.excludeResourceTypes ?? DEFAULT_RECURSIVE_VALIDATION_CONFIG.excludeResourceTypes ?? [])],
    maxDepth: clampFinite(config.maxDepth, DEFAULT_RECURSIVE_VALIDATION_CONFIG.maxDepth, 0, 3),
    maxReferencesPerResource: clampFinite(
      config.maxReferencesPerResource,
      DEFAULT_RECURSIVE_VALIDATION_CONFIG.maxReferencesPerResource ?? 10,
      1,
      20,
    ),
    timeoutMs: clampFinite(config.timeoutMs, DEFAULT_RECURSIVE_VALIDATION_CONFIG.timeoutMs ?? 30_000, 1, 60_000),
  };
}

export function getDefaultRecursiveValidationConfig(): RecursiveValidationConfig {
  return createSafeRecursiveValidationConfig({});
}

export function estimateRecursiveValidationCost(
  resource: unknown,
  config: Partial<RecursiveValidationConfig>,
): {
  estimatedResources: number;
  estimatedReferences: number;
  estimatedTimeMs: number;
  wouldExceedLimits: boolean;
} {
  const safeConfig = createSafeRecursiveValidationConfig(config);
  const references = extractReferencesToValidate(resource, 'root', 0);
  const estimatedResources = Math.min(references.length * safeConfig.maxDepth, 100);
  return {
    estimatedResources,
    estimatedReferences: references.length,
    estimatedTimeMs: estimatedResources * 100,
    wouldExceedLimits: estimatedResources > 50 || references.length > 20,
  };
}

function clampFinite(value: number | undefined, fallback: number, min: number, max: number): number {
  const finite = typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  return Math.min(Math.max(Math.trunc(finite), min), max);
}

export interface ReferenceHierarchyCycle {
  chain: string[];
  relationship: string;
  sourcePath?: string;
}

// These base relationships are explicitly hierarchical, unlike clinical backlinks
// and Patient.link.other: https://hl7.org/fhir/R4/references.html#circular
const STRICT_HIERARCHIES = new Set([
  'CarePlan.basedOn', 'CarePlan.replaces', 'CarePlan.partOf',
  'Encounter.partOf', 'Location.partOf', 'Organization.partOf',
]);

interface HierarchyEdge {
  target: string;
  path: string;
}

/** Keeps relationship-specific graphs separate from the general traversal guard. */
export class ReferenceHierarchyTracker {
  private readonly graphs = new Map<string, Map<string, HierarchyEdge[]>>();

  observe(resource: Record<string, unknown>, references: ReferenceToValidate[]): void {
    const { resourceType, id } = resource;
    if (typeof resourceType !== 'string' || typeof id !== 'string') return;
    const source = `${resourceType}/${id}`;
    for (const reference of references) {
      const relationship = `${resourceType}.${reference.fieldPath.replace(/\[\d+\]/g, '')}`;
      if (!STRICT_HIERARCHIES.has(relationship)) continue;
      // A versioned or foreign absolute target is not the identity of a local
      // current resource. Do not infer a hierarchy violation by collapsing it.
      if (!new RegExp(`^${resourceType}/[A-Za-z0-9.-]{1,64}$`).test(reference.reference)) continue;
      const graph = this.graphs.get(relationship) ?? new Map<string, HierarchyEdge[]>();
      const edges = graph.get(source) ?? [];
      if (!edges.some(edge => edge.target === reference.reference)) {
        edges.push({ target: reference.reference, path: reference.fieldPath });
      }
      graph.set(source, edges);
      this.graphs.set(relationship, graph);
    }
  }

  findCycles(rootIdentity: string): ReferenceHierarchyCycle[] {
    const cycles: ReferenceHierarchyCycle[] = [];
    for (const [relationship, graph] of this.graphs) {
      const visited = new Set<string>();
      const active: string[] = [];
      const walk = (identity: string): void => {
        const cycleStart = active.indexOf(identity);
        if (cycleStart >= 0) {
          const chain = [...active.slice(cycleStart), identity];
          const rootIndex = chain.indexOf(rootIdentity);
          const rootTarget = rootIndex >= 0 ? chain[rootIndex + 1] : undefined;
          const sourcePath = graph.get(rootIdentity)?.find(edge => edge.target === rootTarget)?.path;
          cycles.push({ chain, relationship, ...(sourcePath ? { sourcePath } : {}) });
          return;
        }
        if (visited.has(identity)) return;
        visited.add(identity);
        active.push(identity);
        for (const edge of graph.get(identity) ?? []) walk(edge.target);
        active.pop();
      };
      for (const identity of graph.keys()) walk(identity);
    }
    return cycles;
  }
}

/**
 * Slice membership under a `profile` discriminator — or any discriminator that
 * traverses `resolve()` — is decided by the referenced target, not by the
 * Reference element itself. Without the target the slicing validator reports
 * the slice as unverifiable and its `min` stays unchecked, so a profile such as
 * MII `reasonReference:Primaertumor` can never be confirmed or refuted for a
 * standalone resource. Resolving the targets up front turns that guess into
 * evidence while keeping the matcher synchronous.
 */
export interface SliceReferencePrefetchLimits {
  maxReferences: number;
  timeoutMs: number;
  allowAbsolute: boolean;
}

export interface SliceReferencePrefetchOptions {
  resource: Record<string, unknown>;
  structureDef: StructureDefinition;
  fetcher: ReferenceResourceFetcher;
  limits: SliceReferencePrefetchLimits;
  /** References this resolver already answers are never fetched. */
  alreadyResolved?: ReferenceResolver | null;
}

/**
 * Prefetching makes structural validation reach the server, which the shipped
 * defaults never do. `validateTargetProfiles: true` is the explicit opt-in for
 * dereferencing targets to check their profiles (unset, only the targets the
 * content holds are checked), so it also governs this — enabling recursive
 * reference validation alone is not consent.
 */
export function sliceReferencePrefetchLimits(
  config: (Partial<RecursiveValidationConfig> & { validateTargetProfiles?: boolean }) | undefined,
): SliceReferencePrefetchLimits | null {
  if (!config?.validateTargetProfiles) return null;
  const safe = createSafeRecursiveValidationConfig(config);
  if (!safe.enabled) return null;
  return {
    maxReferences: safe.maxReferencesPerResource ?? 10,
    timeoutMs: safe.timeoutMs ?? 30_000,
    allowAbsolute: safe.validateExternal,
  };
}

export function collectSliceDiscriminatorReferences(
  resource: Record<string, unknown>,
  structureDef: StructureDefinition,
): string[] {
  const references = new Set<string>();
  for (const path of targetDependentSlicePaths(structureDef)) {
    for (const value of valuesAtElementPath(resource, path)) {
      const reference = referenceStringOf(value);
      if (reference) references.add(reference);
    }
  }
  return Array.from(references);
}

/**
 * Returns a synchronous resolver over the fetched targets, or null when nothing
 * was fetched. Fetch failures are dropped: an unresolved target must leave the
 * slice unverifiable rather than declare the resource invalid.
 */
export async function prefetchSliceReferenceTargets(
  options: SliceReferencePrefetchOptions,
): Promise<ReferenceResolver | null> {
  const candidates = selectFetchableReferences(options);
  if (candidates.length === 0) return null;

  const startTime = Date.now();
  const resolved = new Map<string, unknown>();
  await Promise.all(candidates.map(async reference => {
    try {
      const target = await fetchReferenceWithinDeadline(
        options.fetcher,
        reference,
        startTime,
        options.limits.timeoutMs,
      );
      if (target && typeof target === 'object') resolved.set(reference, target);
    } catch (error: unknown) {
      logger.debug(
        '[SliceReferencePrefetch] Reference target could not be fetched',
        validationFailureMetadata(error),
      );
    }
  }));

  if (resolved.size === 0) return null;
  return reference => resolved.get(reference) ?? null;
}

function selectFetchableReferences(options: SliceReferencePrefetchOptions): string[] {
  const selected: string[] = [];
  for (const reference of collectSliceDiscriminatorReferences(options.resource, options.structureDef)) {
    if (selected.length >= options.limits.maxReferences) break;
    if (reference.startsWith('#')) continue;
    const parsed = parseReference(reference);
    if (!parsed.isValid || !parsed.resourceType || !parsed.resourceId) continue;
    if (!options.limits.allowAbsolute && isExternalReference(parsed.referenceType)) continue;
    if (resolvesAlready(options.alreadyResolved, reference)) continue;
    selected.push(reference);
  }
  return selected;
}

function isExternalReference(referenceType: unknown): boolean {
  return referenceType === 'absolute' || referenceType === 'canonical';
}

function resolvesAlready(resolver: ReferenceResolver | null | undefined, reference: string): boolean {
  if (!resolver) return false;
  try {
    return resolver(reference) != null;
  } catch {
    return false;
  }
}

function targetDependentSlicePaths(structureDef: StructureDefinition): string[] {
  const elements = structureDef.snapshot?.element ?? structureDef.differential?.element ?? [];
  const paths = new Set<string>();
  for (const element of elements) {
    if (isTargetDependentSlicing(element)) paths.add(element.path);
  }
  return Array.from(paths);
}

function isTargetDependentSlicing(element: ElementDefinition): boolean {
  const discriminators = element.slicing?.discriminator ?? [];
  return discriminators.some(discriminator =>
    discriminator.type === 'profile' || (discriminator.path ?? '').includes('resolve()'));
}

/** Walks a dotted snapshot path, fanning out over repeating elements. */
function valuesAtElementPath(resource: Record<string, unknown>, elementPath: string): unknown[] {
  const segments = elementPath.split('.').slice(1);
  if (segments.length === 0) return [];

  let current: unknown[] = [resource];
  for (const segment of segments) {
    const next: unknown[] = [];
    for (const value of current) {
      if (!isRecord(value)) continue;
      const child = value[segment];
      if (child === undefined || child === null) continue;
      if (Array.isArray(child)) next.push(...child);
      else next.push(child);
    }
    if (next.length === 0) return [];
    current = next;
  }
  return current;
}

function referenceStringOf(value: unknown): string | null {
  if (!isRecord(value)) return null;
  return typeof value.reference === 'string' && value.reference.length > 0
    ? value.reference
    : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
