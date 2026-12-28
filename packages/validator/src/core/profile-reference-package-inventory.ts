import type { ValidationIssue } from '@records-fhir/validation-types';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { promises as fs, type BigIntStats } from 'node:fs';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { BoundedLruCache } from '../cache/bounded-lru-cache.js';
import { currentPreparedPackageBasis, requirePreparedPackageCatalogVerification } from './package-catalog-preparation.js';
import { copyPreparedProfileDefinition, isPreparedProfileDefinition, preparedProfileBasis, preparedProfileDefinitionKey, profileDefinitionMetadataKey, sealPreparedProfileDefinition } from './prepared-profile-definitions.js';
import { profileMatchesCanonical } from './sd-loader-filesystem.js';
import { readProfileFileResult } from './sd-loader-package-profile-reader.js';
import { selectBetterUnversionedProfile } from './sd-loader-package-scanner.js';
import { clearFastPackageHeaderCaches, readRegularFileNoFollow, resolveDedicatedIndexCachePath, writeAtomicJsonFileNoFollow } from './sd-loader-persistent-index.js';
import { readFallbackInventory, type FallbackInventory, type ProfileDescriptor } from './sd-loader-policy-state.js';
import { parseProfileCanonical, type ElementDefinition, type FhirVersionFamily, type StructureDefinition } from './structure-definition-types.js';
import { FHIR_TYPE_TABLE_R4, FHIR_TYPE_TABLE_R5, FHIR_TYPE_TABLE_R6 } from '../input/fhir-type-table.generated.js';
import { createValidationIssue } from '../issues/issue-factory.js';
import { copyElementTypeProfileSource, copyElementTypeTargetProfileSource, copyProfilePackageProvenance, dependencyClosureEntries, elementTypeProfileSource, elementTypeTargetProfileSource, isPinExemptCanonical, lookupProfilePackageDirectory, lookupProfilePackageProvenance, recordElementTypeProfileSource, recordElementTypeTargetProfileSource, recordProfilePackageProvenance, selectStandInRelease, sharedPinStore, type DependencyClosureEntry } from '../package/canonical-pin-context.js';
import type { PackageDependencyAliases } from '../package/canonical-pin-manifest-candidates.js';
import type { InstalledPackageManifest, PackageManifestCandidate, PackageRef } from '../package/canonical-pin-store.js';
import { packageFileSignature, readStablePackageFile } from '../package/package-profile-patterns.js';
import { preparedMetadataKey } from '../validation-dependency-encoding.js';
import { capturedValidationDependencyBasis, captureValidationDependency, PROFILE_REFERENCE_FALLBACK_INVENTORY, ValidationDependencySnapshotLimitError } from '../validation-dependency-snapshot.js';

export interface ProfileReferenceCaptureOwner {
  reuseScope: object;
  currentScope: () => object;
}
export type PackageReference = { status: 'found'; profile: StructureDefinition; filename: string }
  | { status: 'absent' } | { status: 'unavailable'; cause: string };
interface ProfileIdentity { resourceType: 'StructureDefinition'; url: string; version?: string; fhirVersion?: unknown }
interface IndexDeclaration { resourceType: string; url?: string; filename?: string; version?: string }
type ReadPackageIndex = { status: 'read'; files: IndexDeclaration[]; boundary: string; complete: boolean };
type AbsentPackageIndex = { status: 'absent'; boundary: string };
type PackageIndex = ReadPackageIndex | AbsentPackageIndex | { status: 'unavailable'; cause: string };
type DeclarationsByUrl = ReadonlyMap<string, readonly IndexDeclaration[]>;
type ResolvedIndex = { index: PackageIndex; byUrl?: DeclarationsByUrl };
type CachedIndexEntry =
  | { status: 'read'; index: ReadPackageIndex; byUrl: DeclarationsByUrl; boundary: string;
    directorySignature: string; fileSignature: string; bytes: number }
  | { status: 'absent'; index: AbsentPackageIndex; boundary: string; directorySignature: string; bytes: number };

const MAX_INDEX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_INDEX_CACHE_BYTES = 128 * 1024 * 1024;
const DEFAULT_MAX_INDEX_CACHE_ENTRIES = 1024;
const ABSENT_INDEX_CACHE_BYTES = 256;
const indexCache = new Map<string, CachedIndexEntry>();
const pendingIndexReads = new Map<string, { generation: number; promise: Promise<ResolvedIndex> }>();
const indexedDeclarationsByPackageIndex = new WeakMap<ReadPackageIndex, DeclarationsByUrl>();
interface CompactFallbackEntry {
  inventory: Extract<FallbackInventory, { status: 'read' }>;
  directorySignature: string;
  files: Array<{ filename: string; signature: string }>;
}
const compactFallbackCache = new BoundedLruCache<string, CompactFallbackEntry>(1024);
const MAX_FALLBACK_CACHE_FILE_BYTES = 16 * 1024 * 1024;
let indexCacheBytes = 0;
let indexCacheGeneration = 0;
let maxIndexCacheEntries = DEFAULT_MAX_INDEX_CACHE_ENTRIES;

export function clearProfileReferencePackageIndexCache(): void {
  indexCacheGeneration++;
  indexCache.clear(); indexCacheBytes = 0;
  pendingIndexReads.clear();
  compactFallbackCache.clear();
  clearFastPackageHeaderCaches();
}

export function setProfileReferencePackageIndexCacheMaxEntriesForTesting(limit?: number): void {
  maxIndexCacheEntries = limit === undefined ? DEFAULT_MAX_INDEX_CACHE_ENTRIES : Math.max(1, limit);
}

function capture<T>(operation: string, directory: string, read: () => Promise<T>, owner?: ProfileReferenceCaptureOwner) {
  return captureValidationDependency('profile', operation, path.resolve(directory), read, owner?.reuseScope, owner?.currentScope);
}

function attestProfileReferenceFallbackInventory(directory: string, owner?: ProfileReferenceCaptureOwner): void {
  const key = preparedMetadataKey(PROFILE_REFERENCE_FALLBACK_INVENTORY, path.resolve(directory));
  requirePreparedPackageCatalogVerification(key, owner?.reuseScope);
}

/** Actual index misses still inspect unindexed content; neither absence nor unreadability is inferred from the index. */
export async function readPackageReference(
  directory: string, canonical: string, family: FhirVersionFamily,
  owner?: ProfileReferenceCaptureOwner, examples = true, expectedBoundary?: string, identityOnly = false,
): Promise<PackageReference> {
  if (expectedBoundary !== undefined && !(await matchesBoundary(directory, expectedBoundary))) {
    return { status: 'unavailable', cause: 'source-changed' };
  }
  const requested = parseProfileCanonical(canonical);
  if (!requested) return { status: 'unavailable', cause: 'identity-mismatch' };
  let capturedByUrl: DeclarationsByUrl | undefined;
  const index = await capture('profile-reference-package-index', directory, async () => {
    const resolved = await readIndexEntry(directory);
    capturedByUrl = resolved.byUrl;
    return resolved.index;
  }, owner);
  if (index.status === 'unavailable') return index;
  if ((expectedBoundary !== undefined && index.boundary !== expectedBoundary) || !(await matchesBoundary(directory, index.boundary))) {
    return { status: 'unavailable', cause: 'source-changed' };
  }
  const declared = index.status === 'read' ? lookupDeclaredProfiles(index, requested.canonical, capturedByUrl) : [];
  const complete = index.status === 'read' && index.complete === true;
  const result = declared.length ? await readIndexedReference(directory, declared, canonical, family, index.boundary, identityOnly)
    : complete ? { status: 'absent' as const }
    : await readFallbackReference(directory, canonical, family, owner, index.boundary, identityOnly);
  if (result.status !== 'absent' || !examples) return result;
  const example = await capture('profile-reference-example-directory', directory, () => readExampleDirectory(directory), owner);
  if (example.status !== 'found') return example;
  if (!(await matchesBoundary(directory, example.rootBoundary))) return { status: 'unavailable', cause: 'source-changed' };
  const nested = await readPackageReference(example.directory, canonical, family, owner, false, example.boundary, identityOnly);
  return nested.status === 'found' ? { ...nested, filename: path.join('example', nested.filename) } : nested;
}

function lookupDeclaredProfiles(
  index: ReadPackageIndex, canonical: string, capturedByUrl?: DeclarationsByUrl,
): readonly IndexDeclaration[] {
  const byUrl = capturedByUrl ?? indexedDeclarationsByPackageIndex.get(index);
  if (byUrl) return byUrl.get(canonical) ?? [];
  return index.files.filter(item => item.resourceType === 'StructureDefinition' && item.url === canonical);
}

async function readIndexEntry(directory: string): Promise<ResolvedIndex> {
  const generation = indexCacheGeneration;
  const key = path.resolve(directory);
  const existing = indexCache.get(key);
  if (existing && await matchesCachedIndex(directory, existing) && generation === indexCacheGeneration) {
    indexCache.delete(key); indexCache.set(key, existing);
    return existing.status === 'read'
      ? { index: existing.index, byUrl: existing.byUrl }
      : { index: existing.index };
  }
  if (existing && indexCache.get(key) === existing) discardIndexCacheEntry(key);
  const inflight = pendingIndexReads.get(key);
  if (inflight && inflight.generation === generation) return inflight.promise;
  const promise = readAndCacheIndex(directory, key, generation).finally(() => {
    if (pendingIndexReads.get(key)?.promise === promise) pendingIndexReads.delete(key);
  });
  pendingIndexReads.set(key, { generation, promise });
  return promise;
}

async function readAndCacheIndex(directory: string, key: string, generation: number): Promise<ResolvedIndex> {
  try {
    const boundary = await fs.realpath(directory);
    const ownerBefore = await readDirectoryStats(boundary);
    const read = await readStablePackageFile(directory, '.index.json', MAX_INDEX_FILE_BYTES, boundary);
    if (read.status === 'absent') {
      const stability = await verifyDirectoryStability(directory, read.boundary, ownerBefore);
      if (stability === 'changed') return { index: { status: 'unavailable', cause: 'source-changed' } };
      const absentIndex: AbsentPackageIndex = Object.freeze({ status: 'absent', boundary: read.boundary });
      if (stability === 'stable' && generation === indexCacheGeneration) {
        retainIndexCacheEntry(key, { status: 'absent', index: absentIndex, boundary: read.boundary,
          directorySignature: formatDirectorySignature(read.boundary, ownerBefore), bytes: ABSENT_INDEX_CACHE_BYTES });
      }
      return { index: absentIndex };
    }
    if (read.status !== 'read') {
      return { index: { status: 'unavailable', cause: read.cause === 'resource-too-large' ? 'index-unreadable' : read.cause } };
    }
    const parsed = parsePackageIndexBytes(read.bytes);
    if (!parsed) return { index: { status: 'unavailable', cause: 'index-unreadable' } };
    const complete = await isPackageIndexComplete(read.boundary, parsed.files);
    const stability = await verifyDirectoryStability(directory, read.boundary, ownerBefore);
    if (stability === 'changed') return { index: { status: 'unavailable', cause: 'source-changed' } };
    const index: ReadPackageIndex = Object.freeze({ status: 'read', files: parsed.files, boundary: read.boundary, complete });
    indexedDeclarationsByPackageIndex.set(index, parsed.byUrl);
    if (stability === 'stable' && generation === indexCacheGeneration) {
      retainIndexCacheEntry(key, { status: 'read', index, byUrl: parsed.byUrl, boundary: read.boundary,
        directorySignature: formatDirectorySignature(read.boundary, ownerBefore), fileSignature: read.signature,
        bytes: Math.max(ABSENT_INDEX_CACHE_BYTES, read.bytes.length) });
    }
    return { index, byUrl: parsed.byUrl };
  } catch { return { index: { status: 'unavailable', cause: 'index-unreadable' } }; }
}

function parsePackageIndexBytes(bytes: Buffer): { files: IndexDeclaration[]; byUrl: DeclarationsByUrl } | null {
  const parsed: unknown = JSON.parse(bytes.toString('utf8'));
  if (!isRecord(parsed) || !Array.isArray(parsed.files)) return null;
  const files: IndexDeclaration[] = [];
  const byUrl = new Map<string, IndexDeclaration[]>();
  for (const item of parsed.files) {
    if (!isRecord(item) || typeof item.resourceType !== 'string') return null;
    const declaration: IndexDeclaration = Object.freeze({ resourceType: item.resourceType,
      ...(typeof item.url === 'string' ? { url: item.url } : {}),
      ...(typeof item.filename === 'string' && item.filename ? { filename: item.filename } : {}),
      ...(typeof item.version === 'string' ? { version: item.version } : {}) });
    files.push(declaration);
    if (declaration.resourceType === 'StructureDefinition' && declaration.url !== undefined) {
      const list = byUrl.get(declaration.url);
      if (list) list.push(declaration);
      else byUrl.set(declaration.url, [declaration]);
    }
  }
  for (const list of byUrl.values()) Object.freeze(list);
  Object.freeze(files);
  return { files, byUrl };
}

async function matchesCachedIndex(directory: string, entry: CachedIndexEntry): Promise<boolean> {
  try {
    const boundary = await fs.realpath(directory);
    if (boundary !== entry.boundary) return false;
    const candidate = path.join(boundary, '.index.json');
    const [dirStats, leafMatches] = await Promise.all([
      readDirectoryStats(boundary),
      entry.status === 'absent' ? isAbsentLeaf(candidate) : matchesIndexFile(boundary, candidate, entry.fileSignature),
    ]);
    if (!leafMatches || formatDirectorySignature(boundary, dirStats) !== entry.directorySignature) return false;
    const [currentBoundary, currentDirStats] = await Promise.all([fs.realpath(directory), readDirectoryStats(boundary)]);
    return currentBoundary === boundary && formatDirectorySignature(boundary, currentDirStats) === entry.directorySignature;
  } catch { return false; }
}

async function matchesIndexFile(boundary: string, candidate: string, expectedSignature: string): Promise<boolean> {
  const linkStats = await fs.lstat(candidate, { bigint: true });
  if (linkStats.isFile()) return packageFileSignature(candidate, linkStats) === expectedSignature;
  if (!linkStats.isSymbolicLink()) return false;
  const resolved = await fs.realpath(candidate);
  if (!isWithinBoundary(boundary, resolved)) return false;
  const targetStats = await fs.stat(resolved, { bigint: true });
  return targetStats.isFile() && packageFileSignature(resolved, targetStats) === expectedSignature;
}

async function isAbsentLeaf(candidate: string): Promise<boolean> {
  try { await fs.lstat(candidate); return false; }
  catch (error: unknown) { if (isRecord(error) && error.code === 'ENOENT') return true; throw error; }
}

async function readDirectoryStats(directory: string): Promise<BigIntStats> {
  const stats = await fs.stat(directory, { bigint: true });
  if (!stats.isDirectory()) throw new Error('Package source is not a directory');
  return stats;
}

function formatDirectorySignature(directory: string, stats: BigIntStats): string {
  return `${directory}:${stats.dev}:${stats.ino}:${stats.mtimeNs}:${stats.ctimeNs}`;
}

async function verifyDirectoryStability(
  directory: string, boundary: string, ownerBefore: BigIntStats,
): Promise<'stable' | 'mtime-changed' | 'changed'> {
  try {
    const [currentBoundary, ownerAfter] = await Promise.all([fs.realpath(directory), readDirectoryStats(boundary)]);
    if (currentBoundary !== boundary || ownerAfter.dev !== ownerBefore.dev || ownerAfter.ino !== ownerBefore.ino) return 'changed';
    return ownerAfter.mtimeNs === ownerBefore.mtimeNs && ownerAfter.ctimeNs === ownerBefore.ctimeNs ? 'stable' : 'mtime-changed';
  } catch { return 'changed'; }
}

function retainIndexCacheEntry(key: string, entry: CachedIndexEntry): void {
  if (entry.bytes > MAX_INDEX_CACHE_BYTES) return;
  discardIndexCacheEntry(key);
  while (indexCacheBytes + entry.bytes > MAX_INDEX_CACHE_BYTES || indexCache.size >= maxIndexCacheEntries) {
    const oldest = indexCache.keys().next().value;
    if (oldest === undefined) break;
    discardIndexCacheEntry(oldest);
  }
  indexCache.set(key, entry); indexCacheBytes += entry.bytes;
}

async function isPackageIndexComplete(boundary: string, declarations: readonly IndexDeclaration[]): Promise<boolean> {
  const named = new Set<string>();
  for (const item of declarations) {
    if (item.resourceType === 'StructureDefinition' && !item.url) return false;
    if (item.filename) named.add(item.filename);
  }
  const entries = await fs.readdir(boundary);
  return entries.every(file => !file.endsWith('.json') || file === 'package.json' || file === '.index.json' || named.has(file));
}

function discardIndexCacheEntry(key: string): void {
  const previous = indexCache.get(key);
  if (!previous) return;
  indexCache.delete(key); indexCacheBytes -= previous.bytes;
}

function isWithinBoundary(boundary: string, target: string): boolean {
  const relative = path.relative(boundary, target);
  return Boolean(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function readIndexedReference(
  directory: string, declarations: readonly IndexDeclaration[], canonical: string, family: FhirVersionFamily, expectedBoundary?: string, identityOnly = false,
): Promise<PackageReference> {
  let selected: { sd: StructureDefinition; filename: string } | null = null;
  for (const declaration of declarations) {
    if (!declaration.filename) return { status: 'unavailable', cause: 'index-unreadable' };
    const result = await readProfileFileResult(directory, declaration.filename, expectedBoundary);
    if (result.status === 'unavailable') return result;
    if (result.status === 'not-profile' || result.profile.url !== declaration.url
      || (declaration.version !== undefined && result.profile.version !== declaration.version)) {
      return { status: 'unavailable', cause: 'identity-mismatch' };
    }
    if (matchesReferenceIdentity(result.profile, canonical, family, identityOnly)) {
      selected = selectBetterUnversionedProfile(selected, { sd: result.profile, filename: declaration.filename });
    }
  }
  return selected ? { status: 'found', profile: selected.sd, filename: selected.filename } : { status: 'absent' };
}

async function readFallbackReference(
  directory: string, canonical: string, family: FhirVersionFamily, owner?: ProfileReferenceCaptureOwner, expectedBoundary?: string, identityOnly = false,
): Promise<PackageReference> {
  const inventory = await capture(PROFILE_REFERENCE_FALLBACK_INVENTORY, directory, () => readCompactFallbackInventory(directory), owner);
  if (inventory.status === 'unavailable') return inventory;
  if (expectedBoundary !== undefined && inventory.boundary !== expectedBoundary) return { status: 'unavailable', cause: 'source-changed' };
  let selected: ProfileDescriptor | null = null;
  for (const candidate of inventory.profiles) {
    if (matchesReferenceIdentity(candidate.sd, canonical, family, identityOnly)) selected = selectBetterUnversionedProfile(selected, candidate);
  }
  if (!selected) {
    attestProfileReferenceFallbackInventory(directory, owner);
    return { status: 'absent' };
  }
  const descriptor = selected;
  // Retain compact identities, then verify the chosen bytes against the scan before returning the full definition.
  const reference = await captureValidationDependency<PackageReference>('profile', 'profile-reference-fallback-definition',
    [path.resolve(directory), inventory.boundary, descriptor.filename, descriptor.sha256], async () => {
      const result = await readProfileFileResult(directory, descriptor.filename, inventory.boundary);
      if (result.status === 'unavailable') return result;
      if (result.status !== 'read' || result.sha256 !== descriptor.sha256) return { status: 'unavailable', cause: 'source-changed' };
      return { status: 'found', profile: result.profile, filename: descriptor.filename };
    }, owner?.reuseScope, owner?.currentScope);
  if (reference.status === 'found') attestProfileReferenceFallbackInventory(directory, owner);
  return reference;
}

async function readCompactFallbackInventory(directory: string): Promise<FallbackInventory> {
  const generation = indexCacheGeneration;
  const key = path.resolve(directory);
  const cachePath = resolveDedicatedIndexCachePath('profile-ref-fallback', key);
  if (!cachePath) return readFallbackInventory(directory);
  try {
    const boundary = await fs.realpath(directory);
    const dirSignature = formatDirectorySignature(boundary, await readDirectoryStats(boundary));
    const filenames = (await fs.readdir(boundary)).filter(f => f.endsWith('.json') && f !== 'package.json' && f !== '.index.json').sort();
    const candidate = compactFallbackCache.get(key) ?? await loadPersistedFallbackEntry(boundary, dirSignature);
    if (candidate && await matchesCompactFallback(boundary, dirSignature, filenames, candidate)) {
      if (generation === indexCacheGeneration) compactFallbackCache.set(key, candidate);
      return candidate.inventory;
    }
    const scanned = await readFallbackInventory(directory);
    if (scanned.status !== 'read') return scanned;
    const files = await collectFallbackFileStamps(boundary, filenames);
    if (files && generation === indexCacheGeneration) {
      const entry: CompactFallbackEntry = { inventory: scanned, directorySignature: dirSignature, files };
      compactFallbackCache.set(key, entry);
      void persistFallbackEntry(boundary, entry);
    }
    return scanned;
  } catch { return readFallbackInventory(directory); }
}

async function collectFallbackFileStamps(boundary: string, filenames: readonly string[]) {
  const out: Array<{ filename: string; signature: string }> = [];
  for (let offset = 0; offset < filenames.length; offset += 64) {
    const chunk = filenames.slice(offset, offset + 64);
    const sigs = await Promise.all(chunk.map(async filename => {
      const target = path.join(boundary, filename);
      const ls = await fs.lstat(target, { bigint: true });
      if (!ls.isSymbolicLink()) return ls.isFile() ? packageFileSignature(target, ls) : null;
      const resolved = await fs.realpath(target);
      if (!isWithinBoundary(boundary, resolved)) return null;
      const st = await fs.stat(resolved, { bigint: true });
      return st.isFile() ? packageFileSignature(resolved, st) : null;
    }));
    for (let i = 0; i < chunk.length; i++) { if (!sigs[i]) return null; out.push({ filename: chunk[i], signature: sigs[i]! }); }
  }
  return out;
}

async function matchesCompactFallback(boundary: string, dirSignature: string, filenames: readonly string[], entry: CompactFallbackEntry): Promise<boolean> {
  if (entry.inventory.boundary !== boundary || entry.directorySignature !== dirSignature || entry.files.length !== filenames.length) return false;
  const current = await collectFallbackFileStamps(boundary, filenames);
  if (!current || current.length !== entry.files.length) return false;
  for (let i = 0; i < current.length; i++) if (entry.files[i].filename !== current[i].filename || entry.files[i].signature !== current[i].signature) return false;
  return formatDirectorySignature(boundary, await readDirectoryStats(boundary)) === dirSignature;
}

async function loadPersistedFallbackEntry(boundary: string, dirSignature: string): Promise<CompactFallbackEntry | null> {
  const cachePath = resolveDedicatedIndexCachePath('profile-ref-fallback', boundary);
  if (!cachePath) return null;
  try {
    const raw = await readRegularFileNoFollow(cachePath, MAX_FALLBACK_CACHE_FILE_BYTES);
    const p: unknown = raw && JSON.parse(raw.toString('utf8'));
    if (!isRecord(p) || p.version !== 1 || p.boundary !== boundary || p.directorySignature !== dirSignature || !Array.isArray(p.files) || !Array.isArray(p.profiles)) return null;
    if (!p.files.every(f => isRecord(f) && typeof f.filename === 'string' && typeof f.signature === 'string')) return null;
    if (!p.profiles.every(d => isRecord(d) && typeof d.filename === 'string' && typeof d.sha256 === 'string' && isRecord(d.sd) && d.sd.resourceType === 'StructureDefinition' && typeof d.sd.url === 'string')) return null;
    return { directorySignature: dirSignature, files: p.files as Array<{ filename: string; signature: string }>, inventory: { status: 'read', boundary, profiles: p.profiles as ProfileDescriptor[] } };
  } catch { return null; }
}

async function persistFallbackEntry(boundary: string, entry: CompactFallbackEntry): Promise<void> {
  const cachePath = resolveDedicatedIndexCachePath('profile-ref-fallback', boundary);
  if (!cachePath) return;
  try { await writeAtomicJsonFileNoFollow(cachePath, JSON.stringify({ version: 1, boundary, directorySignature: entry.directorySignature, files: entry.files, profiles: entry.inventory.profiles })); } catch { /* best-effort */ }
}

async function readExampleDirectory(directory: string): Promise<{ status: 'found'; directory: string; rootBoundary: string; boundary: string }
  | { status: 'absent' } | { status: 'unavailable'; cause: string }> {
  const folder = path.join(directory, 'example');
  try {
    if (!(await fs.stat(folder)).isDirectory()) return { status: 'unavailable', cause: 'package-unreadable' };
    const boundary = await fs.realpath(directory), example = await fs.realpath(folder);
    if (!isWithinBoundary(boundary, example)) return { status: 'unavailable', cause: 'unsafe-file' };
    return { status: 'found', directory: folder, rootBoundary: boundary, boundary: example };
  } catch (error: unknown) {
    return isRecord(error) && error.code === 'ENOENT' ? { status: 'absent' }
      : { status: 'unavailable', cause: 'package-unreadable' };
  }
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function matchesBoundary(directory: string, expected: string): Promise<boolean> {
  try { return await fs.realpath(directory) === expected; } catch { return false; }
}

/** An incompatible package can still own this identity; that is refusal evidence, never usable authority. */
function matchesReferenceIdentity(profile: ProfileIdentity, canonical: string, family: FhirVersionFamily, identityOnly: boolean): boolean {
  return profileMatchesCanonical(identityOnly ? { ...profile, fhirVersion: undefined } : profile, canonical, family);
}

/** The profile whose content names the canonical being resolved. */
export interface ProfileReferenceSource {
  url?: string;
  version?: string;
}

export interface ProfileReferencePinScope {
  dependencyAliases?: PackageDependencyAliases;
  /** Package stores the profile loader reads, in precedence order. */
  storeDirs: readonly string[];
  /** Host package pins; a pinned package resolves only at its pinned release. */
  packageVersionPins: Readonly<Record<string, string>>;
}


export interface ProfileDependencyReceipt {
  canonical: string;
  source?: PackageRef;
  dependency?: PackageRef;
  cause: string;
}
export class ProfileReferenceUnavailableError extends Error {
  readonly receipt: Readonly<ProfileDependencyReceipt>;
  constructor(receipt: ProfileDependencyReceipt) {
    super('The selected profile dependency could not be verified.');
    this.name = 'ProfileReferenceUnavailableError';
    this.receipt = Object.freeze({ ...receipt,
      ...(receipt.source ? { source: Object.freeze({ ...receipt.source }) } : {}),
      ...(receipt.dependency ? { dependency: Object.freeze({ ...receipt.dependency }) } : {}) });
  }
}
export type ProfileReferenceAuthority =
  | { status: 'unscoped' | 'exhausted' }
  | { status: 'selected'; profile: StructureDefinition; packageDirectory: string; filename: string }
  | { status: 'unavailable'; receipt: ProfileDependencyReceipt };
const CORE_PACKAGE = /^hl7\.fhir\.r[456][ab]?\.(?:core|examples)$/i;
const selectedDefinition = new AsyncLocalStorage<{ profile: StructureDefinition; key: string; family: 'R4' | 'R5' | 'R6' }>();

/** Recursive conformance retains the already-read package definition instead of selecting globally again. */
export function withSelectedProfileDefinition<T>(profile: StructureDefinition, family: 'R4' | 'R5' | 'R6', run: () => T,
  sourceKey?: string, options?: { allowInline?: boolean }): T {
  const origin = lookupProfilePackageProvenance(profile);
  if (!origin && !options?.allowInline) return selectedDefinition.exit(run);
  const key = sourceKey ?? profileDefinitionSourceKey(profile)
    ?? createHash('sha256').update(JSON.stringify([origin ?? null, lookupProfilePackageDirectory(profile) ?? null, profile])).digest('hex');
  const copied = isPreparedProfileDefinition(profile)
    ? sealPreparedProfileDefinition(profile)
    : cloneSelectedDefinition(profile);
  return selectedDefinition.run({ profile: copied, key, family }, run);
}
export function selectedProfileLookup(url: string, family: 'R4' | 'R5' | 'R6') {
  const selected = selectedDefinition.getStore();
  if (!selected || selected.family !== family || !profileMatchesCanonical(selected.profile, url, family)) return undefined;
  const profile = isPreparedProfileDefinition(selected.profile)
    ? copyPreparedProfileDefinition(selected.profile)
    : cloneSelectedDefinition(selected.profile);
  return { ...selected, profile };
}

function cloneSelectedDefinition(profile: StructureDefinition): StructureDefinition {
  const copied = structuredClone(profile);
  copyProfilePackageProvenance(profile, copied);
  return copied;
}

/** Identity-only readers must not copy the complete selected definition. */
export function selectedProfileIdentity(url: string, family: 'R4' | 'R5' | 'R6'): Readonly<{ key: string; type: string }> | undefined {
  const selected = selectedDefinition.getStore();
  if (!selected || selected.family !== family || !profileMatchesCanonical(selected.profile, url, family)) return undefined;
  return { key: selected.key, type: selected.profile.type };
}

/** Unscoped host references keep their normal lookup policy and do not enter the implicit package inventory budget. */
export function profileReferenceHasPackageAuthority(canonical: string, source: ProfileReferenceSource | null | undefined): boolean {
  const origin = source && lookupProfilePackageProvenance(source);
  return Boolean(origin && !isPinExemptCanonical(canonical.split('|')[0]) && !CORE_PACKAGE.test(origin.name));
}

const CORE_FHIR_TYPES = { R4: FHIR_TYPE_TABLE_R4, R5: FHIR_TYPE_TABLE_R5, R6: FHIR_TYPE_TABLE_R6 };

function isUnversionedCoreExtensionCanonical(canonical: string, family: FhirVersionFamily): boolean {
  if (canonical.includes('|')) return false;
  const match = /^https?:\/\/hl7\.org\/fhir\/StructureDefinition\/([^/]+)$/.exec(canonical);
  return Boolean(match && !Object.hasOwn(CORE_FHIR_TYPES[family], match[1]));
}

export async function resolveProfileReferenceAuthority(
  canonical: string, source: ProfileReferenceSource | null | undefined,
  scope: ProfileReferencePinScope, family: 'R4' | 'R5' | 'R6', owner?: ProfileReferenceCaptureOwner,
): Promise<ProfileReferenceAuthority> {
  const origin = source && lookupProfilePackageProvenance(source);
  if (!origin || CORE_PACKAGE.test(origin.name)) return { status: 'unscoped' };
  const hasDirectAuthority = profileReferenceHasPackageAuthority(canonical, source);
  const extensionsPackOnly = !hasDirectAuthority && isUnversionedCoreExtensionCanonical(canonical, family);
  if (!hasDirectAuthority && !extensionsPackOnly) return { status: 'unscoped' };
  const extensionsPackName = `hl7.fhir.uv.extensions.${family.toLowerCase()}`;
  const unavailable = (cause: string, dependency?: PackageRef): ProfileReferenceAuthority => ({
    status: 'unavailable', receipt: { canonical, source: origin, ...(dependency ? { dependency } : {}), cause },
  });
  try {
    let manifests = await captureValidationDependency('profile', 'profile-reference-installed-manifests', scope.storeDirs,
      () => sharedPinStore.listInstalledManifestCandidates(scope.storeDirs), owner?.reuseScope, owner?.currentScope);
    const sourceDirectory = lookupProfilePackageDirectory(source!);
    if (sourceDirectory) {
      const sourcePath = await realpath(sourceDirectory);
      let actual: typeof manifests[number] | undefined;
      for (const manifest of manifests) {
        if (manifest.ref.name === origin.name && manifest.ref.version === origin.version && manifest.packageDirectory
          && await realpath(manifest.packageDirectory) === sourcePath) { actual = manifest; break; }
      }
      if (!actual) return extensionsPackOnly ? { status: 'unscoped' } : unavailable('source-missing');
      // An equal package ref in an earlier store does not own this issued profile.
      manifests = [actual, ...manifests.filter(manifest => manifest !== actual)];
    }
    const entries = dependencyClosureEntries(manifests, origin, scope.packageVersionPins, name => CORE_PACKAGE.test(name), scope.dependencyAliases);
    let closureIncludesExtensionsPack = origin.name === extensionsPackName;
    for (const entry of entries) {
      if (entry.status === 'unavailable') {
        if (entry.ref.name === extensionsPackName) closureIncludesExtensionsPack = true;
        if (extensionsPackOnly) continue;
        return unavailable(entry.cause, entry.ref);
      }
      const manifest = entry.manifest;
      if (manifest.ref.name === extensionsPackName) closureIncludesExtensionsPack = true;
      if (extensionsPackOnly && manifest.ref.name !== extensionsPackName) continue;
      const versions = manifest.fhirVersions;
      const major = family.slice(1);
      const packageDirectory = manifest.ref.name === origin.name && manifest.ref.version === origin.version && sourceDirectory
        ? sourceDirectory : manifest.packageDirectory!;
      if (versions.length && !versions.some(version => version.startsWith(`${major}.`))) {
        if (extensionsPackOnly) continue;
        const claim = await readPackageReference(packageDirectory, canonical, family, owner, true, undefined, true);
        if (claim.status === 'unavailable') return unavailable(claim.cause, manifest.ref);
        if (claim.status === 'found') return unavailable('dependency-fhir-version-incompatible', manifest.ref);
        continue;
      }
      const result = await readPackageReference(packageDirectory, canonical, family, owner);
      if (result.status === 'unavailable') {
        if (extensionsPackOnly) continue;
        return unavailable(result.cause, manifest.ref);
      }
      if (result.status === 'absent') continue;
      if (extensionsPackOnly && result.profile.type !== 'Extension') continue;
      recordProfilePackageProvenance(result.profile, `${manifest.ref.name}#${manifest.ref.version}`, packageDirectory);
      return { status: 'selected', profile: result.profile, packageDirectory, filename: result.filename };
    }
    if (extensionsPackOnly && !closureIncludesExtensionsPack) {
      const coreManifest = selectClosureCoreManifest(manifests, entries, family, scope.packageVersionPins);
      if (coreManifest?.packageDirectory) {
        const coreResult = await readPackageReference(coreManifest.packageDirectory, canonical, family, owner);
        if (coreResult.status === 'found' && coreResult.profile.type === 'Extension') {
          recordProfilePackageProvenance(
            coreResult.profile,
            `${coreManifest.ref.name}#${coreManifest.ref.version}`,
            coreManifest.packageDirectory,
          );
          return {
            status: 'selected',
            profile: coreResult.profile,
            packageDirectory: coreManifest.packageDirectory,
            filename: coreResult.filename,
          };
        }
      }
    }
    return extensionsPackOnly ? { status: 'unscoped' } : { status: 'exhausted' };
  } catch (error: unknown) {
    if (extensionsPackOnly) return { status: 'unscoped' };
    return unavailable(error instanceof ValidationDependencySnapshotLimitError ? 'dependency-snapshot-limit' : 'store-unreadable');
  }
}

function selectClosureCoreManifest(
  manifests: readonly PackageManifestCandidate[],
  entries: readonly DependencyClosureEntry[],
  family: 'R4' | 'R5' | 'R6',
  packageVersionPins: Readonly<Record<string, string>>,
): InstalledPackageManifest | undefined {
  const installed = manifests.filter((candidate): candidate is InstalledPackageManifest => !('unavailableCause' in candidate));
  const findRelease = (packageName: string, requestedVersion?: string): InstalledPackageManifest | undefined => {
    const candidates = installed.filter(candidate => candidate.ref.name === packageName && Boolean(candidate.packageDirectory));
    if (candidates.length === 0) return undefined;
    const pinnedVersion = Object.hasOwn(packageVersionPins, packageName) ? packageVersionPins[packageName] : undefined;
    const targetVersion = pinnedVersion
      ?? (requestedVersion ? selectStandInRelease(candidates.map(candidate => candidate.ref.version), requestedVersion) : undefined);
    return (targetVersion ? candidates.find(candidate => candidate.ref.version === targetVersion) : undefined) ?? candidates[0];
  };
  for (const entry of entries) {
    if (entry.status !== 'available') continue;
    for (const declared of entry.manifest.dependencies) {
      if (CORE_PACKAGE.test(declared.name) && !declared.name.toLowerCase().endsWith('.examples')) {
        const match = findRelease(declared.name, declared.version);
        if (match) return match;
      }
    }
  }
  return findRelease(`hl7.fhir.${family.toLowerCase()}.core`);
}

const preparedSourceKeys = new BoundedLruCache<string, string>(512);

export function profileDefinitionSourceKey(profile: StructureDefinition): string | undefined {
  const origin = lookupProfilePackageProvenance(profile);
  if (!origin) return undefined;
  const preparedKey = preparedProfileDefinitionKey(profile);
  if (preparedKey) {
    const cached = preparedSourceKeys.get(preparedKey);
    if (cached) return cached;
    const computed = createHash('sha256').update(JSON.stringify([origin, lookupProfilePackageDirectory(profile), profile])).digest('hex');
    preparedSourceKeys.set(preparedKey, computed);
    return computed;
  }
  return createHash('sha256').update(JSON.stringify([origin, lookupProfilePackageDirectory(profile), profile])).digest('hex');
}
/** Capture failures occur after resolution; preserve unavailable evidence at that outer boundary too. */
export function rethrowProfileReferenceCaptureFailure(error: unknown, canonical: string, source: ProfileReferenceSource | null | undefined): never {
  const origin = source && lookupProfilePackageProvenance(source);
  if (error instanceof ValidationDependencySnapshotLimitError) {
    throw new ProfileReferenceUnavailableError({ canonical, ...(origin ? { source: origin } : {}), cause: 'dependency-snapshot-limit' });
  }
  throw error;
}

export function profileReferenceUnavailableIssue(error: ProfileReferenceUnavailableError, path: string): ValidationIssue {
  return createValidationIssue({ code: 'profile-reference-unavailable', path, resourceType: path.split('.')[0],
    aspectOverride: 'profile', severityOverride: 'information', customMessage: error.message,
    details: { validationComplete: false, validationStatus: 'incomplete', ...error.receipt } });
}

const resolutionOwners = new WeakMap<object, number>();
let nextResolutionOwner = 0;
/** Private cache identity includes loader policy changes; it does not attest transitive content. */
export function profileResolutionOwnerKey(owner: object | undefined): string {
  if (!owner) return '';
  let key = resolutionOwners.get(owner);
  if (key === undefined) { key = ++nextResolutionOwner; resolutionOwners.set(owner, key); }
  return String(key);
}

type ElementType = NonNullable<ElementDefinition['type']>[number];
export function recordSnapshotTypeSources(elements: readonly ElementDefinition[], source: ProfileReferenceSource): void {
  const identity: ProfileReferenceSource = { url: source.url, version: source.version };
  copyProfilePackageProvenance(source, identity);
  Object.freeze(identity);
  if (!Array.isArray(elements)) return;
  for (const element of elements) {
    if (!element || !Array.isArray(element.type)) continue;
    for (const type of element.type) {
      if (type && typeof type === 'object' && !Array.isArray(type)) {
        recordElementTypeProfileSource(type, identity);
        recordElementTypeTargetProfileSource(type, identity);
      }
    }
  }
}
export function snapshotTypeSource(type: ElementType, fallback: ProfileReferenceSource): ProfileReferenceSource {
  return elementTypeProfileSource(type) ?? fallback;
}
export const copySnapshotTypeSource = copyElementTypeProfileSource;
export const copySnapshotTargetProfileSource = copyElementTypeTargetProfileSource;
export function snapshotTargetProfileSource(type: ElementType, fallback: ProfileReferenceSource): ProfileReferenceSource {
  return elementTypeTargetProfileSource(type) ?? fallback;
}
const MAX_CLONE_DEPTH = 200;

function cloneElementData<T>(value: T, visited = new WeakSet<object>(), depth = 0): T {
  if (value === null || typeof value !== 'object') return value;
  if (depth >= MAX_CLONE_DEPTH || visited.has(value)) return value;
  visited.add(value);
  try {
    if (Array.isArray(value)) {
      const out = new Array<unknown>(value.length);
      for (let i = 0; i < value.length; i++) {
        const item = value[i];
        if (item === null || typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean') {
          out[i] = item;
        } else if (item === undefined || typeof item === 'function' || typeof item === 'symbol') {
          out[i] = null;
        } else {
          out[i] = cloneElementData(item, visited, depth + 1);
        }
      }
      return out as T;
    }
    const maybeJson = value as { toJSON?: unknown };
    if (typeof maybeJson.toJSON === 'function') {
      return JSON.parse(JSON.stringify(value)) as T;
    }
    const out: Record<string, unknown> = {};
    const keys = Object.keys(value);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      if (key === '__proto__') continue;
      const prop = (value as Record<string, unknown>)[key];
      if (prop === null || typeof prop === 'string' || typeof prop === 'number' || typeof prop === 'boolean') {
        out[key] = prop;
      } else if (prop !== undefined && typeof prop !== 'function' && typeof prop !== 'symbol') {
        out[key] = cloneElementData(prop, visited, depth + 1);
      }
    }
    return out as T;
  } finally {
    visited.delete(value);
  }
}

export function cloneSnapshotElements(elements: readonly ElementDefinition[]): ElementDefinition[] {
  const copies = cloneElementData(elements) as ElementDefinition[];
  for (let index = 0; index < copies.length; index++) {
    const originalTypes = elements[index].type;
    const copiedTypes = copies[index].type;
    if (!originalTypes || !copiedTypes) continue;
    for (let typeIndex = 0; typeIndex < copiedTypes.length; typeIndex++) {
      const original = originalTypes[typeIndex];
      const copy = copiedTypes[typeIndex];
      if (original && copy) {
        copySnapshotTypeSource(original, copy);
        copySnapshotTargetProfileSource(original, copy);
      }
    }
  }
  return copies;
}
export function snapshotTypeProfileKey(element: ElementDefinition): string | undefined {
  const reference = element.type?.length === 1 && element.type[0].profile?.length === 1 ? element.type[0].profile[0] : undefined;
  const id = element.id ?? element.path;
  return reference && id ? JSON.stringify([id, reference]) : undefined;
}

export function snapshotTypeRecursionKey(reference: string, source: ProfileReferenceSource, family: 'R4' | 'R5' | 'R6'): string {
  return JSON.stringify([reference, family, source.url, source.version,
    lookupProfilePackageProvenance(source), lookupProfilePackageDirectory(source)]);
}

/**
 * Copy root-level constraints from a datatype profile (`tp-root-string`,
 * `tp-root-cc`) onto the snapshot element that uses it, so violations are
 * checked once through the element definition without duplicating checks.
 */
export function mergeTypeProfileRootConstraints(
  element: ElementDefinition,
  root: ElementDefinition,
  profileUrl: string | undefined,
  hasExplicitDiffBinding: boolean,
): void {
  if (typeof root.maxLength === 'number') {
    element.maxLength = typeof element.maxLength === 'number'
      ? Math.min(element.maxLength, root.maxLength)
      : root.maxLength;
  }
  if (Array.isArray(root.constraint) && root.constraint.length > 0) {
    const existingKeys = new Set((element.constraint ?? []).map(c => c.key));
    const additions = root.constraint
      .filter(c => c.key && !existingKeys.has(c.key))
      .map(c => ({ ...c, source: c.source ?? profileUrl }));
    if (additions.length > 0) {
      element.constraint = [...(element.constraint ?? []), ...additions];
    }
  }
  if (root.binding && !hasExplicitDiffBinding) {
    element.binding = { ...root.binding };
  }
  for (const key of Object.keys(root)) {
    const isBoundRule = key.startsWith('fixed') || key.startsWith('pattern')
      || key.startsWith('minValue') || key.startsWith('maxValue');
    if (isBoundRule && element[key] === undefined && root[key] !== undefined) {
      element[key] = root[key];
    }
  }
}

/**
 * Local `#Type.path` contentReferences inherited from a base definition
 * (e.g. `Parameters.parameter.part` -> `#Parameters.parameter`) refer to the
 * base structure's content model, not the derived constraint profile's own
 * top-level constraints (such as `patternString` on `Parameters.parameter.name`).
 * Qualifying them with `baseProfileUrl` matches HL7 IG Publisher snapshots.
 */
export function qualifyInheritedContentReferences(
  baseElements: ElementDefinition[],
  baseProfileUrl: string | undefined,
  derivedProfile: StructureDefinition,
): ElementDefinition[] {
  if (!baseProfileUrl || derivedProfile.derivation === 'specialization') return baseElements;
  const baseCanonical = baseProfileUrl.split('|')[0];
  const derivedCanonical = derivedProfile.url?.split('|')[0];
  if (!baseCanonical || baseCanonical === derivedCanonical) return baseElements;
  let changed = false;
  const qualified = baseElements.map(element => {
    if (typeof element.contentReference === 'string' && element.contentReference.startsWith('#')) {
      changed = true;
      return { ...element, contentReference: `${baseCanonical}${element.contentReference}` };
    }
    return element;
  });
  return changed ? qualified : baseElements;
}

export interface FastVerifyTypeDependency {
  url: string;
  definer: ProfileReferenceSource;
  recursionKey: string;
  expectedKey: string | null;
}

interface FastVerifyEntry {
  cacheKey: string;
  basisKey: string;
  typeDeps: FastVerifyTypeDependency[];
}

interface VerifiedBasisEntry {
  elements: ElementDefinition[];
  resultKey: string;
}

export interface VerifiedBasisOutcome {
  elements: ElementDefinition[];
  resultKey?: string;
  basisVerified: boolean;
}

const DEFAULT_VERIFIED_BASIS_MAX_ENTRIES = 1024;
const sharedVerifiedBasisCache = new WeakMap<object, BoundedLruCache<string, VerifiedBasisEntry>>();
const sharedVerifiedBasisInFlight = new WeakMap<object, Map<string, Promise<VerifiedBasisOutcome>>>();

/**
 * Two-tier fast path for SnapshotGenerator:
 * - Tier 1 skips base/type loading inside a verified preparation or dependency basis
 *   and shares/coalesces across all SnapshotGenerator instances within that basis.
 * - Tier 2 skips intermediate merges and full-snapshot JSON hashing once base/type keys match.
 */
export class SnapshotFastPathCache {
  private readonly fastVerifyCache: BoundedLruCache<string, FastVerifyEntry>;
  private readonly maxEntries: number;

  constructor(maxEntries: number) {
    this.maxEntries = Math.max(1, Math.trunc(maxEntries));
    this.fastVerifyCache = new BoundedLruCache<string, FastVerifyEntry>(this.maxEntries);
  }

  getVerifiedBasisHit(
    verifiedBasis: object,
    basisCacheKey: string,
  ): { elements: ElementDefinition[]; resultKey: string } | undefined {
    const hit = sharedVerifiedBasisCache.get(verifiedBasis)?.get(basisCacheKey);
    return hit ? { elements: cloneSnapshotElements(hit.elements), resultKey: hit.resultKey } : undefined;
  }

  storeVerifiedBasisHit(
    verifiedBasis: object,
    basisCacheKey: string,
    elements: ElementDefinition[],
    resultKey: string,
  ): void {
    if (activeVerifiedBasis() !== verifiedBasis) return;
    let cache = sharedVerifiedBasisCache.get(verifiedBasis);
    if (!cache) {
      cache = new BoundedLruCache<string, VerifiedBasisEntry>(
        Math.max(this.maxEntries, DEFAULT_VERIFIED_BASIS_MAX_ENTRIES),
      );
      sharedVerifiedBasisCache.set(verifiedBasis, cache);
    }
    cache.set(basisCacheKey, { elements: cloneSnapshotElements(elements), resultKey });
  }

  async coalesceVerifiedBasis(
    verifiedBasis: object,
    basisCacheKey: string,
    compute: () => Promise<VerifiedBasisOutcome>,
  ): Promise<VerifiedBasisOutcome> {
    let pendingMap = sharedVerifiedBasisInFlight.get(verifiedBasis);
    if (!pendingMap) {
      pendingMap = new Map();
      sharedVerifiedBasisInFlight.set(verifiedBasis, pendingMap);
    }
    const existing = pendingMap.get(basisCacheKey);
    if (existing) {
      const outcome = await existing;
      return { ...outcome, elements: cloneSnapshotElements(outcome.elements) };
    }
    const promise = compute().finally(() => {
      if (pendingMap.get(basisCacheKey) === promise) {
        pendingMap.delete(basisCacheKey);
      }
    });
    pendingMap.set(basisCacheKey, promise);
    const outcome = await promise;
    return { ...outcome, elements: cloneSnapshotElements(outcome.elements) };
  }

  setFastVerify(fastVerifyKey: string, cacheKey: string, basisKey: string, typeDeps: FastVerifyTypeDependency[]): void {
    this.fastVerifyCache.set(fastVerifyKey, { cacheKey, basisKey, typeDeps });
  }

  async verifyFastPath(
    fastVerifyKey: string,
    loadTypeProfile: (dep: FastVerifyTypeDependency) => Promise<StructureDefinition | null>,
    resolveTypeOutcome: (
      profile: StructureDefinition,
      recursionKey: string,
    ) => Promise<{ resultKey?: string; basisVerified: boolean }>,
    getSnapshot: (cacheKey: string) => ElementDefinition[] | undefined,
  ): Promise<{ elements: ElementDefinition[]; basisKey: string; typeDepsBasisVerified: boolean } | undefined> {
    const entry = this.fastVerifyCache.get(fastVerifyKey);
    if (!entry) return undefined;
    let typeDepsBasisVerified = true;
    for (const dep of entry.typeDeps) {
      try {
        const profile = await loadTypeProfile(dep);
        if (dep.expectedKey === null) {
          if (profile !== null) return undefined;
          typeDepsBasisVerified = false;
          continue;
        }
        if (!profile) return undefined;
        const outcome = await resolveTypeOutcome(profile, dep.recursionKey);
        if (outcome.resultKey !== dep.expectedKey) return undefined;
        if (!outcome.basisVerified) typeDepsBasisVerified = false;
      } catch (error: unknown) {
        if (error instanceof ProfileReferenceUnavailableError) throw error;
        return undefined;
      }
    }
    const cachedSnapshot = getSnapshot(entry.cacheKey);
    if (!cachedSnapshot) {
      this.fastVerifyCache.delete(fastVerifyKey);
      return undefined;
    }
    return { elements: cachedSnapshot, basisKey: entry.basisKey, typeDepsBasisVerified };
  }

  clear(): void {
    this.fastVerifyCache.clear();
    const basis = activeVerifiedBasis();
    if (basis) {
      sharedVerifiedBasisCache.delete(basis);
      sharedVerifiedBasisInFlight.delete(basis);
    }
  }
}

export function activeVerifiedBasis(): object | undefined {
  return capturedValidationDependencyBasis() ?? currentPreparedPackageBasis();
}

export function isBasisVerifiedProfile(profile: StructureDefinition): boolean {
  if (capturedValidationDependencyBasis()) return true;
  const preparedBasis = currentPreparedPackageBasis();
  return preparedBasis !== undefined && preparedProfileBasis(profile) === preparedBasis;
}

export function profileKeyOf(profile: StructureDefinition): string | undefined {
  return preparedProfileDefinitionKey(profile) ?? profileDefinitionMetadataKey(profile);
}

export function freezeDefiner(source: ProfileReferenceSource): ProfileReferenceSource {
  const copied: ProfileReferenceSource = { url: source.url, version: source.version };
  copyProfilePackageProvenance(source, copied);
  return Object.freeze(copied);
}
