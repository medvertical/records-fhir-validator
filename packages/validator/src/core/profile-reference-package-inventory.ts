import { promises as fs, type BigIntStats } from 'node:fs';
import path from 'node:path';
import { captureValidationDependency, PROFILE_REFERENCE_FALLBACK_INVENTORY } from '../validation-dependency-snapshot.js';
import { preparedMetadataKey } from '../validation-dependency-encoding.js';
import { requirePreparedPackageCatalogVerification } from './package-catalog-preparation.js';
import { packageFileSignature, readStablePackageFile } from '../package/package-file-read-authority.js';
import { readProfileFileResult } from './sd-loader-package-profile-reader.js';
import { readFallbackInventory, type ProfileDescriptor } from './profile-reference-fallback-catalog.js';
import { profileMatchesCanonical } from './sd-loader-profile-identity.js';
import { selectBetterUnversionedProfile } from './sd-loader-package-profile-index.js';
import { parseProfileCanonical, type FhirVersionFamily } from './sd-loader-version-utils.js';
import type { StructureDefinition } from './structure-definition-types.js';

export interface ProfileReferenceCaptureOwner {
  reuseScope: object;
  currentScope: () => object;
}
export type PackageReference = { status: 'found'; profile: StructureDefinition; filename: string }
  | { status: 'absent' } | { status: 'unavailable'; cause: string };
interface ProfileIdentity { resourceType: 'StructureDefinition'; url: string; version?: string; fhirVersion?: unknown }
interface IndexDeclaration { resourceType: string; url?: string; filename?: string; version?: string }
type ReadPackageIndex = { status: 'read'; files: IndexDeclaration[]; boundary: string };
type AbsentPackageIndex = { status: 'absent'; boundary: string };
type PackageIndex = ReadPackageIndex | AbsentPackageIndex | { status: 'unavailable'; cause: string };
type DeclarationsByUrl = ReadonlyMap<string, readonly IndexDeclaration[]>;
type ResolvedIndex = { index: PackageIndex; byUrl?: DeclarationsByUrl; complete?: boolean };
type CachedIndexEntry =
  | { status: 'read'; index: ReadPackageIndex; byUrl: DeclarationsByUrl; complete: boolean; boundary: string;
    directorySignature: string; fileSignature: string; bytes: number }
  | { status: 'absent'; index: AbsentPackageIndex; boundary: string; directorySignature: string; bytes: number };

const MAX_INDEX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_INDEX_CACHE_BYTES = 128 * 1024 * 1024;
const DEFAULT_MAX_INDEX_CACHE_ENTRIES = 1024;
const ABSENT_INDEX_CACHE_BYTES = 256;
const indexCache = new Map<string, CachedIndexEntry>();
const indexedDeclarationsByPackageIndex = new WeakMap<ReadPackageIndex, DeclarationsByUrl>();
const completePackageIndexMap = new WeakMap<ReadPackageIndex, boolean>();
let indexCacheBytes = 0;
let indexCacheGeneration = 0;
let maxIndexCacheEntries = DEFAULT_MAX_INDEX_CACHE_ENTRIES;

export function clearProfileReferencePackageIndexCache(): void {
  indexCacheGeneration++;
  indexCache.clear(); indexCacheBytes = 0;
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
  let capturedComplete: boolean | undefined;
  const index = await capture('profile-reference-package-index', directory, async () => {
    const resolved = await readIndexEntry(directory);
    capturedByUrl = resolved.byUrl;
    capturedComplete = resolved.complete;
    return resolved.index;
  }, owner);
  if (index.status === 'unavailable') return index;
  if ((expectedBoundary !== undefined && index.boundary !== expectedBoundary) || !(await matchesBoundary(directory, index.boundary))) {
    return { status: 'unavailable', cause: 'source-changed' };
  }
  const declared = index.status === 'read' ? lookupDeclaredProfiles(index, requested.canonical, capturedByUrl) : [];
  const complete = index.status === 'read' && (capturedComplete ?? completePackageIndexMap.get(index) ?? false);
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
      ? { index: existing.index, byUrl: existing.byUrl, complete: existing.complete }
      : { index: existing.index };
  }
  if (existing && indexCache.get(key) === existing) discardIndexCacheEntry(key);
  return readAndCacheIndex(directory, key, generation);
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
    const parsed = parsePackageIndexBytes(read.bytes, read.boundary);
    if (!parsed) return { index: { status: 'unavailable', cause: 'index-unreadable' } };
    const complete = await isPackageIndexComplete(read.boundary, parsed.index.files);
    const stability = await verifyDirectoryStability(directory, read.boundary, ownerBefore);
    if (stability === 'changed') return { index: { status: 'unavailable', cause: 'source-changed' } };
    completePackageIndexMap.set(parsed.index, complete);
    if (stability === 'stable' && generation === indexCacheGeneration) {
      retainIndexCacheEntry(key, { status: 'read', index: parsed.index, byUrl: parsed.byUrl, complete, boundary: read.boundary,
        directorySignature: formatDirectorySignature(read.boundary, ownerBefore), fileSignature: read.signature,
        bytes: Math.max(ABSENT_INDEX_CACHE_BYTES, read.bytes.length) });
    }
    return { ...parsed, complete };
  } catch { return { index: { status: 'unavailable', cause: 'index-unreadable' } }; }
}

function parsePackageIndexBytes(bytes: Buffer, boundary: string): { index: ReadPackageIndex; byUrl: DeclarationsByUrl } | null {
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
  const index: ReadPackageIndex = Object.freeze({ status: 'read', files, boundary });
  indexedDeclarationsByPackageIndex.set(index, byUrl);
  return { index, byUrl };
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
  const inventory = await capture(PROFILE_REFERENCE_FALLBACK_INVENTORY, directory, () => readFallbackInventory(directory), owner);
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
