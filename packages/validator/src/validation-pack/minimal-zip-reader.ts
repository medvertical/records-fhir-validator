import * as zlib from 'node:zlib';
import type { MultiAspectValidateResult } from '../core/validation-utils.js';
import type { RecordsValidatorConfig } from '../core/validator-engine-config.js';
import type { CompiledDependencyList, CompiledValidationPack } from './compiled-validation-pack-schema.js';
import { resolveCandidateDependencyLists, type PackRoutingOptions, type ValidationPackPolicyConfig } from './validation-pack-routing.js';

export interface BuildPackValidatorConfigOptions {
  dependencyListId?: string;
  packageViewDir?: string;
  bundledProfilesPath?: string | null;
}

/**
 * Derive single-version package pins from a dependency list without forcing a
 * single global pin when the dependency list intentionally ships multiple
 * versions of the same package (e.g. `hl7.terminology.r4` in gematik ISiK 5).
 */
export function buildDependencyListPackagePins(dependencyList: CompiledDependencyList): {
  packageVersionPins: Record<string, string>;
  profileRootPackagePins: string[];
  multiVersionPackages: string[];
} {
  const versionsById = new Map<string, Set<string>>();
  const ordered: Array<{ id: string; version: string }> = [];
  const allIdentities = [
    ...(dependencyList.rootPackage ? [dependencyList.rootPackage] : []),
    ...dependencyList.packages,
  ];
  for (const identity of allIdentities) {
    const hashIndex = identity.indexOf('#');
    if (hashIndex <= 0) continue;
    const id = identity.slice(0, hashIndex);
    const version = identity.slice(hashIndex + 1);
    let versions = versionsById.get(id);
    if (!versions) {
      versions = new Set();
      versionsById.set(id, versions);
    }
    if (!versions.has(version)) {
      versions.add(version);
      ordered.push({ id, version });
    }
  }

  const packageVersionPins: Record<string, string> = Object.create(null) as Record<string, string>;
  const multiVersionPackages: string[] = [];
  for (const [id, versions] of versionsById.entries()) {
    if (versions.size === 1) {
      packageVersionPins[id] = [...versions][0];
    } else {
      multiVersionPackages.push(id);
    }
  }

  const profileRootPackagePins: string[] = [];
  if (dependencyList.rootPackage) {
    const rootId = dependencyList.rootPackage.split('#', 1)[0];
    const rootVersion = dependencyList.rootPackage.slice(rootId.length + 1);
    packageVersionPins[rootId] = rootVersion;
    profileRootPackagePins.push(rootId);
  } else if (ordered.length > 0 && versionsById.get(ordered[0].id)?.size === 1) {
    profileRootPackagePins.push(ordered[0].id);
  }

  return {
    packageVersionPins,
    profileRootPackagePins: [...new Set(profileRootPackagePins)].sort(),
    multiVersionPackages: multiVersionPackages.sort(),
  };
}

export function buildValidationPackPolicyConfig(
  pack: CompiledValidationPack,
  dependencyList?: CompiledDependencyList,
): ValidationPackPolicyConfig {
  return {
    packId: pack.id,
    packVersion: pack.version,
    ...(dependencyList ? { dependencyListId: dependencyList.id } : {}),
    fhirVersion: pack.fhirVersion,
    policy: pack.policy,
    supportedProfiles: pack.supportedProfiles,
    dependencyListTransforms: dependencyList?.messageTransforms ?? [],
  };
}

/**
 * Translate a `CompiledValidationPack` (and one selected dependency list +
 * materialized CAS view) directly into a `RecordsValidatorConfig`.
 */
export function buildRecordsConfigFromPack(
  pack: CompiledValidationPack,
  options: BuildPackValidatorConfigOptions = {},
): RecordsValidatorConfig {
  const dependencyList = options.dependencyListId
    ? pack.dependencyLists.find(entry => entry.id === options.dependencyListId)
    : pack.dependencyLists[0];
  if (!dependencyList) {
    throw new Error(`Dependency list '${options.dependencyListId}' not found in pack '${pack.id}'`);
  }

  const { packageVersionPins, profileRootPackagePins } = buildDependencyListPackagePins(dependencyList);
  const viewDir = options.packageViewDir;
  const scopedProfileAliases = selectAliasesForPins(pack.profileVersionAliases, packageVersionPins);

  return {
    ...(viewDir ? { packageCachePath: viewDir, terminologyPackageDirectories: [viewDir] } : {}),
    ...(options.bundledProfilesPath !== undefined
      ? { bundledProfilesPath: options.bundledProfilesPath }
      : viewDir ? { bundledProfilesPath: null } : {}),
    autoDownload: false,
    preloadPackageInventory: false,
    prewarmProfileSource: false,
    packageVersionPins,
    profileRootPackagePins,
    ...(scopedProfileAliases.length ? {
      profileVersionAliases: scopedProfileAliases,
      allowScopedProfileVersionAliases: true,
    } : {}),
    ...(pack.profileDependencyAliases.length ? { profileDependencyAliases: pack.profileDependencyAliases } : {}),
    validationPackPolicy: buildValidationPackPolicyConfig(pack, dependencyList),
  };
}

function selectAliasesForPins(
  aliases: CompiledValidationPack['profileVersionAliases'],
  pins: Readonly<Record<string, string>>,
): CompiledValidationPack['profileVersionAliases'] {
  if (!aliases.length) return [];
  const seen = new Set<string>();
  const selected: CompiledValidationPack['profileVersionAliases'] = [];
  for (const alias of aliases) {
    const hashIdx = alias.packageId.indexOf('#');
    if (hashIdx <= 0) continue;
    const name = alias.packageId.slice(0, hashIdx);
    const version = alias.packageId.slice(hashIdx + 1);
    if (!Object.hasOwn(pins, name) || pins[name] !== version) continue;
    const dedupeKey = `${alias.fhirVersion}:${alias.requested}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    selected.push(alias);
  }
  return selected;
}

/**
 * Evaluate a resource across all candidate dependency lists with gematik RefV
 * OR semantics: if multiple dependency lists apply to the resource's business
 * date, the resource is valid if AT LEAST ONE candidate dependency list validates
 * it cleanly; otherwise the first candidate's result is returned.
 */
export async function evaluatePackWithOrSemantics(
  pack: CompiledValidationPack,
  resource: unknown,
  validateForDependencyList: (dependencyList: CompiledDependencyList) => Promise<MultiAspectValidateResult>,
  options?: PackRoutingOptions,
): Promise<{
  status: 'matched' | 'unsupported' | 'outside-validity';
  selectedDependencyListId?: string;
  attemptedDependencyListIds: string[];
  businessDate?: string | null;
  result?: MultiAspectValidateResult;
}> {
  const resolution = resolveCandidateDependencyLists(pack, resource, options);
  if (resolution.status !== 'matched' || resolution.dependencyLists.length === 0) {
    return {
      status: resolution.status,
      attemptedDependencyListIds: [],
      businessDate: resolution.businessDate,
    };
  }

  const attemptedDependencyListIds: string[] = [];
  let firstResult: { dependencyListId: string; result: MultiAspectValidateResult } | undefined;

  for (const dependencyList of resolution.dependencyLists) {
    attemptedDependencyListIds.push(dependencyList.id);
    const result = await validateForDependencyList(dependencyList);
    if (!firstResult) {
      firstResult = { dependencyListId: dependencyList.id, result };
    }
    if (result.isValid) {
      return {
        status: 'matched',
        selectedDependencyListId: dependencyList.id,
        attemptedDependencyListIds,
        businessDate: resolution.businessDate,
        result,
      };
    }
  }

  return {
    status: 'matched',
    selectedDependencyListId: firstResult?.dependencyListId,
    attemptedDependencyListIds,
    businessDate: resolution.businessDate,
    result: firstResult?.result,
  };
}

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const EOCD_MIN_LENGTH = 22;
const EOCD_MAX_COMMENT = 0xffff;
const CENTRAL_HEADER_LENGTH = 46;
const LOCAL_HEADER_LENGTH = 30;
const ZIP64_MARKER_16 = 0xffff;
const ZIP64_MARKER_32 = 0xffffffff;
const FLAG_ENCRYPTED = 0x0001;
const MAX_ENTRY_NAME_LENGTH = 1024;
const MAX_ERROR_NAME_LENGTH = 120;

export const MAX_ZIP_ENTRIES = 2048;
export const MAX_ZIP_TOTAL_BYTES = 256 * 1024 * 1024;

export interface ZipExtractionLimits {
  maxEntries?: number;
  maxTotalUncompressedBytes?: number;
}

interface CentralEntry {
  name: string;
  flags: number;
  compressionMethod: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

interface ByteRange { start: number; end: number }

/** Entry names are attacker-controlled; error text must not carry control characters or unbounded input. */
function describeEntryName(name: string): string {
  const clipped = name.length > MAX_ERROR_NAME_LENGTH ? `${name.slice(0, MAX_ERROR_NAME_LENGTH)}…` : name;
  return JSON.stringify(clipped);
}

export function isSafeZipEntryName(name: string): boolean {
  if (!name || name.length > MAX_ENTRY_NAME_LENGTH) return false;
  for (let index = 0; index < name.length; index++) {
    const code = name.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return false;
  }
  if (name.includes('\\') || name.startsWith('/')) return false;
  if (/^[A-Za-z]:/.test(name)) return false;
  return !name.split('/').some(segment => segment === '..');
}

function findEndOfCentralDirectory(buf: Buffer): number {
  if (buf.length < EOCD_MIN_LENGTH) {
    throw new Error('Invalid ZIP archive: too small to contain an end of central directory record');
  }
  const minOffset = Math.max(0, buf.length - EOCD_MIN_LENGTH - EOCD_MAX_COMMENT);
  let lastCandidate = -1;
  for (let offset = buf.length - EOCD_MIN_LENGTH; offset >= minOffset; offset--) {
    if (buf.readUInt32LE(offset) !== EOCD_SIGNATURE) continue;
    // Prefer a record whose comment length ends exactly at the buffer end; other
    // hits may be coincidental signature bytes inside an archive comment.
    if (offset + EOCD_MIN_LENGTH + buf.readUInt16LE(offset + 20) === buf.length) return offset;
    if (lastCandidate === -1) lastCandidate = offset;
  }
  if (lastCandidate !== -1) return lastCandidate;
  throw new Error('Invalid ZIP archive: end of central directory record not found');
}

function readCentralDirectory(buf: Buffer, maxEntries: number): { entries: CentralEntry[]; centralOffset: number } {
  const eocdOffset = findEndOfCentralDirectory(buf);
  const diskNumber = buf.readUInt16LE(eocdOffset + 4);
  const centralDisk = buf.readUInt16LE(eocdOffset + 6);
  const entriesOnDisk = buf.readUInt16LE(eocdOffset + 8);
  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  const centralSize = buf.readUInt32LE(eocdOffset + 12);
  const centralOffset = buf.readUInt32LE(eocdOffset + 16);

  if (entryCount === ZIP64_MARKER_16 || centralSize === ZIP64_MARKER_32 || centralOffset === ZIP64_MARKER_32) {
    throw new Error('Unsupported ZIP archive: ZIP64 archives are not supported');
  }
  if (diskNumber !== 0 || centralDisk !== 0 || entriesOnDisk !== entryCount) {
    throw new Error('Unsupported ZIP archive: multi-disk archives are not supported');
  }
  if (entryCount > maxEntries) {
    throw new Error(`ZIP archive exceeds maximum entry count (${entryCount} > ${maxEntries})`);
  }
  if (centralOffset + centralSize > eocdOffset) {
    throw new Error('Invalid ZIP archive: central directory out of bounds');
  }

  const entries: CentralEntry[] = [];
  const centralEnd = centralOffset + centralSize;
  let cursor = centralOffset;
  for (let index = 0; index < entryCount; index++) {
    if (cursor + CENTRAL_HEADER_LENGTH > centralEnd || buf.readUInt32LE(cursor) !== CENTRAL_SIGNATURE) {
      throw new Error('Invalid ZIP archive: malformed central directory header');
    }
    const nameLen = buf.readUInt16LE(cursor + 28);
    const nameStart = cursor + CENTRAL_HEADER_LENGTH;
    const next = nameStart + nameLen + buf.readUInt16LE(cursor + 30) + buf.readUInt16LE(cursor + 32);
    if (next > centralEnd) throw new Error('Invalid ZIP archive: central directory entry out of bounds');
    entries.push({
      name: buf.toString('utf8', nameStart, nameStart + nameLen),
      flags: buf.readUInt16LE(cursor + 8),
      compressionMethod: buf.readUInt16LE(cursor + 10),
      crc32: buf.readUInt32LE(cursor + 16),
      compressedSize: buf.readUInt32LE(cursor + 20),
      uncompressedSize: buf.readUInt32LE(cursor + 24),
      localHeaderOffset: buf.readUInt32LE(cursor + 42),
    });
    cursor = next;
  }
  return { entries, centralOffset };
}

function locateEntryData(buf: Buffer, entry: CentralEntry, centralOffset: number): ByteRange {
  const label = describeEntryName(entry.name);
  const { localHeaderOffset } = entry;
  if (localHeaderOffset + LOCAL_HEADER_LENGTH > centralOffset || buf.readUInt32LE(localHeaderOffset) !== LOCAL_SIGNATURE) {
    throw new Error(`Invalid ZIP archive: malformed local header for ${label}`);
  }
  const start = localHeaderOffset + LOCAL_HEADER_LENGTH
    + buf.readUInt16LE(localHeaderOffset + 26) + buf.readUInt16LE(localHeaderOffset + 28);
  const end = start + entry.compressedSize;
  // Entry data must sit before the central directory; overlapping it (or another
  // entry) is how non-recursive zip bombs reuse one compressed stream many times.
  if (end > centralOffset) throw new Error(`Invalid ZIP archive: compressed data out of bounds for ${label}`);
  return { start: localHeaderOffset, end };
}

function inflateEntry(slice: Buffer, entry: CentralEntry, remainingBudget: number): Uint8Array {
  if (entry.compressionMethod === 0) {
    if (entry.compressedSize !== entry.uncompressedSize) {
      throw new Error(`Invalid ZIP archive: stored size mismatch for ${describeEntryName(entry.name)}`);
    }
    return new Uint8Array(slice);
  }
  if (entry.compressionMethod !== 8) {
    throw new Error(`Unsupported ZIP compression method ${entry.compressionMethod} for ${describeEntryName(entry.name)}`);
  }
  try {
    // One byte of headroom lets an oversized stream fail on our own size check.
    return new Uint8Array(zlib.inflateRawSync(slice, { maxOutputLength: Math.max(1, remainingBudget + 1) }));
  } catch (error) {
    if (error instanceof RangeError) throw new Error('ZIP archive exceeds maximum uncompressed size limit');
    throw new Error(`Invalid ZIP archive: corrupt deflate stream for ${describeEntryName(entry.name)}`);
  }
}

function verifyEntryIntegrity(entry: CentralEntry, data: Uint8Array): void {
  if (data.byteLength !== entry.uncompressedSize) {
    throw new Error(`Invalid ZIP archive: uncompressed size mismatch for ${describeEntryName(entry.name)}`);
  }
  const crc32 = (zlib as { crc32?: (data: Uint8Array) => number }).crc32;
  if (crc32 && crc32(data) >>> 0 !== entry.crc32 >>> 0) {
    throw new Error(`Invalid ZIP archive: CRC-32 mismatch for ${describeEntryName(entry.name)}`);
  }
}

function assertNoOverlap(ranges: ByteRange[], candidate: ByteRange, name: string): void {
  if (ranges.some(range => candidate.start < range.end && range.start < candidate.end)) {
    throw new Error(`Invalid ZIP archive: overlapping entry data for ${describeEntryName(name)}`);
  }
  ranges.push(candidate);
}

/**
 * Zero-dependency ZIP reader backed by Node's built-in `node:zlib`.
 * Supports stored (method 0) and deflate-compressed (method 8) entries with
 * path-traversal, duplicate-name, overlap, integrity and decompression-size guards.
 * Every entry name is checked, including skipped directories and filtered entries,
 * so a malicious archive is rejected as a whole.
 */
export function extractZipEntries(
  zipBytes: Uint8Array,
  filter?: (entryName: string) => boolean,
  limits: ZipExtractionLimits = {},
): Map<string, Uint8Array> {
  const maxTotal = limits.maxTotalUncompressedBytes ?? MAX_ZIP_TOTAL_BYTES;
  const buf = Buffer.isBuffer(zipBytes) ? zipBytes : Buffer.from(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  const { entries, centralOffset } = readCentralDirectory(buf, limits.maxEntries ?? MAX_ZIP_ENTRIES);

  const seen = new Set<string>();
  for (const entry of entries) {
    if (!isSafeZipEntryName(entry.name)) throw new Error(`Unsafe ZIP entry path: ${describeEntryName(entry.name)}`);
    if (seen.has(entry.name)) throw new Error(`Invalid ZIP archive: duplicate entry ${describeEntryName(entry.name)}`);
    seen.add(entry.name);
  }

  const results = new Map<string, Uint8Array>();
  const ranges: ByteRange[] = [];
  let totalBytes = 0;
  for (const entry of entries) {
    if (entry.name.endsWith('/')) continue;
    if (filter && !filter(entry.name)) continue;
    if (entry.flags & FLAG_ENCRYPTED) {
      throw new Error(`Unsupported ZIP archive: encrypted entry ${describeEntryName(entry.name)}`);
    }
    if (totalBytes + entry.uncompressedSize > maxTotal) {
      throw new Error('ZIP archive exceeds maximum uncompressed size limit');
    }
    const range = locateEntryData(buf, entry, centralOffset);
    assertNoOverlap(ranges, range, entry.name);
    const dataStart = range.end - entry.compressedSize;
    const data = inflateEntry(buf.subarray(dataStart, range.end), entry, maxTotal - totalBytes);
    totalBytes += data.byteLength;
    if (totalBytes > maxTotal) throw new Error('ZIP archive exceeds maximum uncompressed size limit');
    verifyEntryIntegrity(entry, data);
    results.set(entry.name, data);
  }
  return results;
}
export {
  type CompiledDependencyList,
  type CompiledValidationPack,
} from './compiled-validation-pack-schema.js';
export {
  createOutsideValidityIssue,
  createPackRoutingRejectionIssue,
  evaluateSupportedProfilePolicy,
  resolveCandidateDependencyLists,
} from './validation-pack-routing.js';
