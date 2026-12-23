import { normalizeProfileSourcesConfig, type ProfileSourcesConfig, type EngineValidationSettings as ValidationSettings } from '@records-fhir/validation-types';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { promises as fs, watch, type FSWatcher } from 'node:fs';
import path from 'node:path';
import { clearPreparedPackageDefinitions } from './package-catalog-preparation.js';
import { clearPackageProfileIdentityCache, readProfileFileIdentityResult, readProfileFileIdentityWithSignature } from './sd-loader-package-profile-reader.js';
import { clearSharedPackageProfileIndexCaches } from './sd-loader-package-scanner.js';
import type { StructureDefinition } from './structure-definition-types.js';
import { logger } from '../logger.js';
import { clearCanonicalPinCaches } from '../package/canonical-pin-context.js';
import { packageFileSignature } from '../package/package-profile-patterns.js';
import type { ProfileSourceContext } from '../persistence/index.js';
import { sensitiveValueMetadata } from '../utils/sensitive-logging-metadata.js';
import { isBatchProfileMetadataCacheActive } from '../validation-dependency-snapshot.js';

interface ProfileIdentity { resourceType: 'StructureDefinition'; url: string; version?: string; fhirVersion?: unknown }
export interface ProfileDescriptor { sd: ProfileIdentity; filename: string; sha256: string }
export type FallbackInventory = { status: 'read'; boundary: string; profiles: ProfileDescriptor[] }
  | { status: 'unavailable'; cause: string };
interface FileStamp { filename: string; signature: string }
interface CatalogEntry { inventory: Extract<FallbackInventory, { status: 'read' }>; directorySignature: string;
  files: FileStamp[]; bytes: number; watcher?: FSWatcher; watchFailed?: boolean; dirty?: boolean }

const MAX_CATALOG_BYTES = 64 * 1024 * 1024;
const MAX_CATALOG_ENTRIES = 1024;
const LARGE_DIRECTORY_WATCH_THRESHOLD = 64;
const catalog = new Map<string, CatalogEntry>();
let catalogBytes = 0;
let catalogGeneration = 0;

export function clearProfileReferenceFallbackCatalog(): void {
  catalogGeneration++;
  for (const entry of catalog.values()) {
    entry.watcher?.close();
    entry.watcher = undefined;
  }
  catalog.clear(); catalogBytes = 0;
}

/** Reuse a complete scan only while every scanned file still names the same physical bytes. */
export async function readFallbackInventory(directory: string): Promise<FallbackInventory> {
  const generation = catalogGeneration;
  const key = path.resolve(directory);
  const existing = catalog.get(key);
  if (existing && await matchesCatalog(directory, existing) && generation === catalogGeneration) {
    catalog.delete(key); catalog.set(key, existing);
    return existing.inventory;
  }
  if (existing && catalog.get(key) === existing) discard(key);
  // Callback-bearing runs already bound inventories to their per-batch metadata scope.
  // Rechecking every file across that path costs more than the direct scan on cold Bulk runs.
  if (isBatchProfileMetadataCacheActive()) return scanUncached(directory);
  const scanned = await scan(directory);
  if (scanned.status === 'read' && generation === catalogGeneration) retain(key, scanned);
  return scanned.inventory;
}

async function scanUncached(directory: string): Promise<FallbackInventory> {
  try {
    const boundary = await fs.realpath(directory);
    const filenames = await listCandidateFiles(directory);
    const profiles: ProfileDescriptor[] = [];
    for (let offset = 0; offset < filenames.length; offset += 48) {
      const chunk = filenames.slice(offset, offset + 48);
      const results = await Promise.all(chunk.map(filename => readProfileFileIdentityResult(directory, filename, boundary)));
      for (const [position, filename] of chunk.entries()) {
        const result = results[position];
        if (result.status === 'unavailable') return result;
        if (result.status === 'not-profile') continue;
        const { resourceType, url, version, fhirVersion } = result.profile;
        profiles.push({ filename, sha256: result.sha256, sd: { resourceType, url,
          ...(version !== undefined ? { version } : {}), ...(fhirVersion !== undefined ? { fhirVersion } : {}) } });
      }
    }
    return { status: 'read', boundary, profiles };
  } catch { return { status: 'unavailable', cause: 'package-unreadable' }; }
}

async function scan(directory: string): Promise<{ status: 'read'; inventory: Extract<FallbackInventory, { status: 'read' }>;
  directorySignature: string; files: FileStamp[] } | { status: 'unavailable'; inventory: FallbackInventory }> {
  try {
    const boundary = await fs.realpath(directory);
    const owner = await readDirectorySignature(boundary);
    const filenames = await listCandidateFiles(directory);
    const profiles: ProfileDescriptor[] = [];
    const files: FileStamp[] = [];
    for (let offset = 0; offset < filenames.length; offset += 48) {
      const chunk = filenames.slice(offset, offset + 48);
      const results = await Promise.all(chunk.map(filename => readProfileFileIdentityWithSignature(directory, filename, boundary)));
      for (const [position, filename] of chunk.entries()) {
        const result = results[position];
        if (result.status === 'unavailable') return { status: 'unavailable', inventory: result };
        files.push({ filename, signature: result.signature });
        if (result.status === 'not-profile') continue;
        const { resourceType, url, version, fhirVersion } = result.profile;
        profiles.push({ filename, sha256: result.sha256, sd: { resourceType, url,
          ...(version !== undefined ? { version } : {}), ...(fhirVersion !== undefined ? { fhirVersion } : {}) } });
      }
    }
    if (owner !== await readDirectorySignature(boundary) || await fs.realpath(directory) !== boundary) {
      return { status: 'unavailable', inventory: { status: 'unavailable', cause: 'source-changed' } };
    }
    return { status: 'read', inventory: { status: 'read', boundary, profiles }, directorySignature: owner, files };
  } catch { return { status: 'unavailable', inventory: { status: 'unavailable', cause: 'package-unreadable' } }; }
}

async function matchesCatalog(directory: string, entry: CatalogEntry): Promise<boolean> {
  if (entry.dirty) return false;
  try {
    const boundary = await fs.realpath(directory);
    if (boundary !== entry.inventory.boundary || await readDirectorySignature(boundary) !== entry.directorySignature) return false;
    if (entry.watcher && !entry.watchFailed && !entry.dirty) return true;
    const filenames = await listCandidateFiles(directory);
    if (filenames.length !== entry.files.length) return false;
    for (let offset = 0; offset < filenames.length; offset += 64) {
      const chunk = filenames.slice(offset, offset + 64);
      const signatures = await Promise.all(chunk.map(filename => readFileSignature(directory, boundary, filename)));
      for (const [position, filename] of chunk.entries()) {
        const stored = entry.files[offset + position];
        if (stored.filename !== filename || stored.signature !== signatures[position]) return false;
      }
    }
    return await readDirectorySignature(boundary) === entry.directorySignature
      && await fs.realpath(directory) === boundary;
  } catch { return false; }
}

async function readFileSignature(directory: string, boundary: string, filename: string): Promise<string | null> {
  const candidate = path.join(directory, filename);
  const lstats = await fs.lstat(candidate, { bigint: true });
  if (!lstats.isSymbolicLink()) {
    return lstats.isFile() ? packageFileSignature(path.join(boundary, filename), lstats) : null;
  }
  const file = await fs.realpath(candidate);
  const stats = await fs.stat(file, { bigint: true });
  return stats.isFile() ? packageFileSignature(file, stats) : null;
}

async function readDirectorySignature(directory: string): Promise<string> {
  const stats = await fs.stat(directory, { bigint: true });
  if (!stats.isDirectory()) throw new Error('Package source is not a directory');
  return `${directory}:${stats.dev}:${stats.ino}:${stats.mtimeNs}:${stats.ctimeNs}`;
}

async function listCandidateFiles(directory: string): Promise<string[]> {
  return (await fs.readdir(directory)).filter(file => file.endsWith('.json')
    && file !== 'package.json' && file !== '.index.json').sort();
}

function retain(key: string, scanned: Extract<Awaited<ReturnType<typeof scan>>, { status: 'read' }>): void {
  const bytes = Buffer.byteLength(JSON.stringify([scanned.inventory.profiles, scanned.files]));
  if (bytes > MAX_CATALOG_BYTES) return;
  discard(key);
  while (catalogBytes + bytes > MAX_CATALOG_BYTES || catalog.size >= MAX_CATALOG_ENTRIES) {
    const oldest = catalog.keys().next().value;
    if (oldest === undefined) break;
    discard(oldest);
  }
  const entry: CatalogEntry = { inventory: scanned.inventory, directorySignature: scanned.directorySignature,
    files: scanned.files, bytes };
  if (scanned.files.length > LARGE_DIRECTORY_WATCH_THRESHOLD) attachWatcher(entry);
  catalog.set(key, entry);
  catalogBytes += bytes;
}

function attachWatcher(entry: CatalogEntry): void {
  try {
    const watcher = watch(entry.inventory.boundary, { persistent: false }, () => {
      entry.dirty = true;
      watcher.close();
      entry.watcher = undefined;
    });
    watcher.on('error', () => {
      entry.dirty = true;
      entry.watchFailed = true;
      watcher.close();
      entry.watcher = undefined;
    });
    entry.watcher = watcher;
  } catch {
    entry.watchFailed = true;
  }
}

function discard(key: string): void {
  const previous = catalog.get(key);
  if (!previous) return;
  previous.watcher?.close();
  previous.watcher = undefined;
  catalog.delete(key);
  catalogBytes -= previous.bytes;
}

export function profileResolutionSettingsProjection(settings?: ValidationSettings) {
  if (!settings) return undefined;
  return {
    mode: settings.mode,
    fhirVersion: settings.fhirVersion,
    profileSources: settings.profileSources,
    packageDownload: settings.packageDownload,
    caching: settings.caching
      ? {
          enableFilesystemCache: settings.caching.enableFilesystemCache,
          filesystemCacheDirectory: settings.caching.filesystemCacheDirectory,
        }
      : undefined,
    terminologySnapshotSha256: settings.terminologyResolution?.snapshot?.sha256,
  };
}

interface ProfilePolicyCaches {
  cache: Map<string, StructureDefinition>;
  externalProfileCacheKeys: Set<string>;
  profileLoadPromises: Map<string, Promise<StructureDefinition | null>>;
}

export function recordsEqual(
  left: Record<string, string>,
  right: Record<string, string>,
): boolean {
  const leftEntries = Object.entries(left);
  if (leftEntries.length !== Object.keys(right).length) return false;
  return leftEntries.every(([key, value]) => right[key] === value);
}

export function invalidateProfilePolicyCaches(params: ProfilePolicyCaches, clearReloadableCache: boolean): void {
  const { cache, externalProfileCacheKeys, profileLoadPromises } = params;
  if (clearReloadableCache) {
    for (const cacheKey of cache.keys()) {
      if (!externalProfileCacheKeys.has(cacheKey)) cache.delete(cacheKey);
    }
  }
  profileLoadPromises.clear();
}

export function clearProfileLookupCaches(params: ProfilePolicyCaches): void {
  clearPreparedPackageDefinitions();
  params.cache.clear();
  params.externalProfileCacheKeys.clear();
  params.profileLoadPromises.clear();
  // Dependency lookup indexes must leave the same epoch as the definitions they describe.
  clearCanonicalPinCaches();
  clearPackageProfileIdentityCache();
  clearSharedPackageProfileIndexCaches();
  clearProfileReferenceFallbackCatalog();
}

export interface PinnedCanonicalFingerprint {
  algorithm: 'sha256-sorted-canonical-v1';
  count: number;
  sha256: string;
}

export function resolvePinnedCanonical(
  pinnedCanonicals: Map<string, string> | null,
  url: string,
): string {
  return !url.includes('|') ? pinnedCanonicals?.get(url) ?? url : url;
}

/**
 * Produce a deterministic, non-clinical fingerprint of the exact canonical
 * resolution map used by the validator. The map itself can be very large, so
 * run evidence stores this digest together with the immutable package pins.
 */
export function fingerprintPinnedCanonicals(
  pinnedCanonicals: ReadonlyMap<string, string> | null,
): PinnedCanonicalFingerprint {
  const entries = [...(pinnedCanonicals?.entries() ?? [])]
    .map(([canonical, resolved]) => [canonical.trim(), resolved.trim()] as const)
    .filter(([canonical, resolved]) => canonical.length > 0 && resolved.length > 0)
    .sort(([leftCanonical, leftResolved], [rightCanonical, rightResolved]) =>
      leftCanonical.localeCompare(rightCanonical) || leftResolved.localeCompare(rightResolved));
  const digest = createHash('sha256');
  for (const [canonical, resolved] of entries) {
    digest.update(canonical);
    digest.update('\0');
    digest.update(resolved);
    digest.update('\n');
  }
  return {
    algorithm: 'sha256-sorted-canonical-v1',
    count: entries.length,
    sha256: digest.digest('hex'),
  };
}

interface LoaderPolicyInitialState {
  autoDownload: boolean;
  profileSourcesConfig: ProfileSourcesConfig;
  allowedPackages: string[];
  packageVersionPins: Record<string, string>;
}

export interface LoaderRequestPolicyOverlay {
  autoDownload?: boolean;
  profileSourcesConfig?: ProfileSourcesConfig;
  allowedPackages?: string[];
  packageVersionPins?: Record<string, string>;
  hasContext?: boolean;
  profileSourceContext?: ProfileSourceContext;
  hasSettings?: boolean;
  profileResolutionSettings?: ValidationSettings;
}

export class StructureDefinitionLoaderPolicyState {
  private autoDownload: boolean;
  private profileSourcesConfig: ProfileSourcesConfig;
  private allowedPackages: string[];
  private packageVersionPins: Record<string, string>;
  private selectedCorePackageId: string | undefined;
  private pinnedCanonicals: Map<string, string> | null = null;
  private policyRevision = 0;
  private readonly scopedOverlay = new AsyncLocalStorage<LoaderRequestPolicyOverlay>();

  constructor(
    initial: LoaderPolicyInitialState,
    private readonly invalidateCaches: (clearReloadableCache: boolean, clearLocalIndexes: boolean) => void,
  ) {
    this.autoDownload = initial.autoDownload;
    this.profileSourcesConfig = { ...initial.profileSourcesConfig };
    this.allowedPackages = [...initial.allowedPackages];
    this.packageVersionPins = { ...initial.packageVersionPins };
  }

  get revision(): number {
    return this.policyRevision;
  }

  get autoDownloadEnabled(): boolean {
    return this.scopedOverlay.getStore()?.autoDownload ?? this.autoDownload;
  }

  get profileSources(): ProfileSourcesConfig {
    return this.scopedOverlay.getStore()?.profileSourcesConfig ?? this.profileSourcesConfig;
  }

  get allowedPackageList(): string[] {
    return this.scopedOverlay.getStore()?.allowedPackages ?? this.allowedPackages;
  }

  get packagePins(): Record<string, string> {
    return this.scopedOverlay.getStore()?.packageVersionPins ?? this.packageVersionPins;
  }

  hasScopedOverlay(): boolean {
    return this.scopedOverlay.getStore() !== undefined;
  }

  runWithOverlay<T>(overlay: LoaderRequestPolicyOverlay, run: () => T): T {
    const parent = this.scopedOverlay.getStore();
    const merged: LoaderRequestPolicyOverlay = parent && !overlay.hasContext && parent.hasContext
      ? { ...overlay, hasContext: true, profileSourceContext: parent.profileSourceContext }
      : overlay;
    return this.scopedOverlay.run(merged, run);
  }

  resolveScopedContext(fallback: ProfileSourceContext | undefined): ProfileSourceContext | undefined {
    const store = this.scopedOverlay.getStore();
    return store?.hasContext ? store.profileSourceContext : fallback;
  }

  resolveScopedSettings(fallback: ValidationSettings | undefined): ValidationSettings | undefined {
    const store = this.scopedOverlay.getStore();
    return store?.hasSettings ? store.profileResolutionSettings : fallback;
  }

  get selectedCorePackage(): string | undefined {
    return this.selectedCorePackageId;
  }

  resolvePinnedCanonical(url: string): string {
    return resolvePinnedCanonical(this.pinnedCanonicals, url);
  }

  capturePinnedCanonicalResolver(): (url: string) => string {
    const pinned = this.pinnedCanonicals && new Map(this.pinnedCanonicals);
    return url => resolvePinnedCanonical(pinned, url);
  }

  setPinnedCanonicals(pinned: ReadonlyMap<string, string>): void {
    const next = new Map(pinned);
    if (mapsEqual(this.pinnedCanonicals, next)) return;
    this.pinnedCanonicals = next;
    this.invalidate(true);
    logger.info(`[SDLoader] Pinned ${next.size} canonical(s) — runtime resolution is now deterministic`);
  }

  getPinnedCanonicalCount(): number {
    return this.pinnedCanonicals?.size ?? 0;
  }

  getPinnedCanonicalFingerprint(): PinnedCanonicalFingerprint {
    return fingerprintPinnedCanonicals(this.pinnedCanonicals);
  }

  setAutoDownload(enabled: boolean): void {
    if (this.autoDownload === enabled) return;
    this.autoDownload = enabled;
    this.invalidate(false, false);
    logger.info(`[SDLoader] Auto-download ${enabled ? 'enabled' : 'disabled'}`);
  }

  setProfileSourcesConfig(config: ProfileSourcesConfig): void {
    const normalized = normalizeProfileSourcesConfig(config);
    if (
      this.profileSourcesConfig.simplifier === normalized.simplifier
      && this.profileSourcesConfig.packageRegistry === normalized.packageRegistry
    ) return;
    this.profileSourcesConfig = normalized;
    this.invalidate(false, false);
    logger.info(
      `[SDLoader] Profile sources updated: Simplifier=${normalized.simplifier}, Registry=${normalized.packageRegistry}`,
    );
  }

  getProfileSourcesConfig(): ProfileSourcesConfig {
    return { ...this.profileSources };
  }

  setAllowedPackages(packages: readonly string[]): void {
    const next = [...packages];
    if (packageListsEquivalent(this.allowedPackages, next)) return;
    this.allowedPackages = next;
    this.invalidate(false, false);
    logger.info('[SDLoader] Allowed packages updated', {
      packageCount: next.length,
      ...sensitiveValueMetadata(...next),
    });
  }

  getAllowedPackages(): string[] {
    return [...this.allowedPackageList];
  }

  setPackageVersionPins(pins: Readonly<Record<string, string>>): void {
    if (recordsEqual(this.packageVersionPins, pins)) return;
    this.packageVersionPins = { ...pins };
    this.invalidate(true);
    logger.info(`[SDLoader] Package version pins updated: ${Object.keys(pins).length} package(s)`);
  }

  getPackageVersionPins(): Record<string, string> {
    return { ...this.packagePins };
  }

  setSelectedCorePackage(packageId: string | undefined): void {
    if (this.selectedCorePackageId === packageId) return;
    this.selectedCorePackageId = packageId;
    this.invalidate(true);
  }

  invalidate(clearReloadableCache = false, clearLocalIndexes = true): void {
    this.policyRevision++;
    this.invalidateCaches(clearReloadableCache, clearLocalIndexes);
  }
}

function packageListsEquivalent(left: readonly string[], right: readonly string[]): boolean {
  if (left.length === right.length && left.every((value, index) => value === right[index])) return true;
  const leftSet = new Set(left);
  const rightSet = new Set(right);
  if (leftSet.size !== rightSet.size) return false;
  for (const item of leftSet) {
    if (!rightSet.has(item)) return false;
  }
  return true;
}

function mapsEqual(left: ReadonlyMap<string, string> | null, right: ReadonlyMap<string, string>): boolean {
  return left?.size === right.size && [...right].every(([key, value]) => left.get(key) === value);
}
