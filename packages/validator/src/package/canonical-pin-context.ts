import { AsyncLocalStorage } from 'node:async_hooks';
import { BoundedLruCache } from '../cache/bounded-lru-cache.js';
import { compareVersions } from '../package-resolver/canonical-pinner.js';
import type { PackageDependencyAliases } from './canonical-pin-manifest-candidates.js';
import { CanonicalPinStore, parsePackageDirName, type CanonicalVersionLookupOptions, type InstalledPackageManifest, type PackageManifestCandidate, type PackageRef } from './canonical-pin-store.js';

const MAX_CLOSURE_PACKAGES = 64;

/** A literal is exact; only an explicit short version or patch wildcard selects a range. */
export function selectStandInRelease(installedVersions: readonly string[], declaredVersion: string): string | null {
  if (installedVersions.includes(declaredVersion)) return declaredVersion;
  const range = /^(\d+)(?:\.(\d+)(?:\.[xX*])?)?$/.exec(declaredVersion);
  if (!range) return null;
  const prefix = range[2] === undefined ? `${Number(range[1])}.` : `${Number(range[1])}.${Number(range[2])}.`;
  return installedVersions.filter(version => version.startsWith(prefix)
    && /^\d+\.\d+\.\d+$/.test(version)).sort(compareVersions).at(-1) ?? null;
}

export type DependencyClosureEntry =
  | { status: 'available'; manifest: InstalledPackageManifest }
  | { status: 'unavailable'; ref: PackageRef; cause: 'source-missing' | 'dependency-missing' | 'dependency-alias-ambiguous' | 'closure-limit' | 'manifest-unreadable' | 'manifest-invalid' | 'manifest-identity-mismatch' };

/** Opaque branches retain their BFS position; later content cannot prove an earlier branch absent. */
export function dependencyClosureEntries(
  manifests: readonly PackageManifestCandidate[], source: PackageRef,
  packageVersionPins: Readonly<Record<string, string>>, isExcludedDependency: (name: string) => boolean,
  dependencyAliases?: PackageDependencyAliases,
): DependencyClosureEntry[] {
  const releasesByName = new Map<string, Map<string, PackageManifestCandidate>>();
  for (const manifest of manifests) {
    const releases = releasesByName.get(manifest.ref.name) ?? new Map();
    if (!releases.has(manifest.ref.version)) releases.set(manifest.ref.version, manifest);
    releasesByName.set(manifest.ref.name, releases);
  }
  const first = releasesByName.get(source.name)?.get(source.version);
  if (!first) return [{ status: 'unavailable', ref: source, cause: 'source-missing' }];
  if ('unavailableCause' in first) return [{ status: 'unavailable', ref: source, cause: first.unavailableCause }];
  const entries: DependencyClosureEntry[] = [{ status: 'available', manifest: first }];
  const visited = new Set([`${source.name}#${source.version}`]);
  let availableCount = 1;
  for (let position = 0; position < entries.length; position++) {
    const entry = entries[position];
    if (entry.status !== 'available') continue;
    for (const declared of entry.manifest.dependencies) {
      const alias = dependencyAliases?.resolve(entry.manifest.ref, declared, packageVersionPins);
      if (alias && releasesByName.has(declared.name)) {
        entries.push({ status: 'unavailable', ref: declared, cause: 'dependency-alias-ambiguous' });
        if (entries.length > MAX_CLOSURE_PACKAGES) return entries;
        continue;
      }
      const dependency = alias ?? declared;
      if (isExcludedDependency(dependency.name)) continue;
      const releases = releasesByName.get(dependency.name);
      const version = Object.hasOwn(packageVersionPins, dependency.name)
        ? packageVersionPins[dependency.name] : selectStandInRelease([...releases?.keys() ?? []], dependency.version);
      const ref = { name: dependency.name, version: version ?? dependency.version };
      const key = `${ref.name}#${ref.version}`;
      if (visited.has(key)) continue;
      visited.add(key);
      const manifest = version ? releases?.get(version) : undefined;
      if (!manifest) {
        entries.push({ status: 'unavailable', ref, cause: 'dependency-missing' });
        if (entries.length > MAX_CLOSURE_PACKAGES) return entries;
      }
      else if ('unavailableCause' in manifest) {
        entries.push({ status: 'unavailable', ref, cause: manifest.unavailableCause });
        if (entries.length > MAX_CLOSURE_PACKAGES) return entries;
      }
      else if (availableCount >= MAX_CLOSURE_PACKAGES || entries.length >= MAX_CLOSURE_PACKAGES) {
        entries.push({ status: 'unavailable', ref, cause: 'closure-limit' });
        return entries;
      }
      else { availableCount++; entries.push({ status: 'available', manifest }); }
    }
  }
  return entries;
}

/** Compatibility projection; authority-sensitive callers consume entries including unavailable branches. */
export function buildDependencyClosure(
  manifests: readonly InstalledPackageManifest[], source: PackageRef,
  pins: Readonly<Record<string, string>>, excluded: (name: string) => boolean,
): PackageRef[] {
  return dependencyClosureEntries(manifests, source, pins, excluded)
    .flatMap(entry => entry.status === 'available' ? [entry.manifest.ref] : []);
}

interface ElementType { code: string; profile?: string[]; targetProfile?: string[] }
interface ProfileSource { url?: string; version?: string }
type CopySource = (source: ProfileSource) => ProfileSource;
interface TypeProfileOrigin { code: string; references: readonly string[]; source: ProfileSource }
const origins = new WeakMap<ElementType, TypeProfileOrigin>();
function issuedOrigin(type: ElementType): TypeProfileOrigin | undefined {
  const origin = origins.get(type);
  return origin && type.code === origin.code && Array.isArray(type.profile) && type.profile.length === origin.references.length
    && type.profile.every((reference, index) => reference === origin.references[index]) ? origin : undefined;
}
export function recordElementTypeProfileSource(type: ElementType, source: ProfileSource): void {
  if (typeof type.code !== 'string' || !Array.isArray(type.profile)
    || !type.profile.every(reference => typeof reference === 'string') || issuedOrigin(type)) return;
  origins.set(type, { code: type.code, references: [...type.profile], source });
}
export function elementTypeProfileSource(type: ElementType): ProfileSource | undefined {
  return issuedOrigin(type)?.source;
}
export function copyElementTypeProfileSource(original: ElementType, copy: ElementType, copySource?: CopySource): void {
  const origin = issuedOrigin(original);
  if (!origin) return;
  origins.set(copy, copySource ? { ...origin, source: copySource(origin.source) } : origin);
  if (!issuedOrigin(copy)) origins.delete(copy);
}
const targetOrigins = new WeakMap<ElementType, TypeProfileOrigin>();
function issuedTargetOrigin(type: ElementType): TypeProfileOrigin | undefined {
  const origin = targetOrigins.get(type);
  return origin && type.code === origin.code && Array.isArray(type.targetProfile) && type.targetProfile.length === origin.references.length
    && type.targetProfile.every((reference, index) => reference === origin.references[index]) ? origin : undefined;
}
export function recordElementTypeTargetProfileSource(type: ElementType, source: ProfileSource): void {
  if (typeof type.code !== 'string' || !Array.isArray(type.targetProfile)
    || !type.targetProfile.every(reference => typeof reference === 'string') || issuedTargetOrigin(type)) return;
  targetOrigins.set(type, { code: type.code, references: [...type.targetProfile], source });
}
export function elementTypeTargetProfileSource(type: ElementType): ProfileSource | undefined {
  return issuedTargetOrigin(type)?.source;
}
export function copyElementTypeTargetProfileSource(original: ElementType, copy: ElementType, copySource?: CopySource): void {
  const origin = issuedTargetOrigin(original);
  if (!origin) return;
  targetOrigins.set(copy, copySource ? { ...origin, source: copySource(origin.source) } : origin);
  if (!issuedTargetOrigin(copy)) targetOrigins.delete(copy);
}
function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
function elementType(value: unknown): ElementType | undefined {
  const type = object(value);
  return type && typeof type.code === 'string' && (type.profile === undefined
    || Array.isArray(type.profile) && type.profile.every(reference => typeof reference === 'string')) ? type as unknown as ElementType : undefined;
}
/** Detached profile copies retain issued element origins without trusting JSON-supplied metadata. */
export function copyNestedElementProfileSources(original: unknown, copy: unknown, copySource?: CopySource): void {
  const originalProfile = object(original); const copiedProfile = object(copy);
  if (!originalProfile || !copiedProfile) return;
  for (const section of ['snapshot', 'differential']) {
    const originals = object(originalProfile[section])?.element;
    const copies = object(copiedProfile[section])?.element;
    if (!Array.isArray(originals) || !Array.isArray(copies)) continue;
    for (let index = 0; index < originals.length; index++) {
      const originalElement = object(originals[index]); const copiedElement = object(copies[index]);
      if (!originalElement || !copiedElement || originalElement.id !== copiedElement.id || originalElement.path !== copiedElement.path) continue;
      const originalTypes = originalElement.type; const copiedTypes = copiedElement.type;
      if (!Array.isArray(originalTypes) || !Array.isArray(copiedTypes)) continue;
      for (let typeIndex = 0; typeIndex < originalTypes.length; typeIndex++) {
        const sourceType = elementType(originalTypes[typeIndex]); const targetType = elementType(copiedTypes[typeIndex]);
        if (sourceType && targetType) {
          copyElementTypeProfileSource(sourceType, targetType, copySource);
          copyElementTypeTargetProfileSource(sourceType, targetType, copySource);
        }
      }
    }
  }
}

export interface ProfileIdentity {
  url?: string;
  version?: string;
}

interface ProfilePackageOrigin {
  readonly url: string;
  readonly version: string | undefined;
  readonly packageRef: PackageRef;
  readonly packageDirectory?: string;
}

// A symbol survives the shallow profile snapshots used by validation callers,
// while JSON serialization keeps host/DB profiles free of installed provenance.
const profilePackageOrigin = Symbol('profilePackageOrigin');
const issuedOrigins = new WeakSet<ProfilePackageOrigin>();

interface ProvenanceCarrier {
  [profilePackageOrigin]?: unknown;
}

export function recordProfilePackageProvenance(
  profile: ProfileIdentity,
  packageDirName: string,
  packageDirectory?: string,
): void {
  if (!profile.url) return;
  const packageRef = parsePackageDirName(packageDirName);
  if (!packageRef) return;
  const origin: ProfilePackageOrigin = Object.freeze({
    url: profile.url,
    version: profile.version,
    packageRef: Object.freeze(packageRef),
    ...(packageDirectory ? { packageDirectory } : {}),
  });
  issuedOrigins.add(origin);
  Object.defineProperty(profile, profilePackageOrigin, {
    value: origin, enumerable: true, configurable: true,
  });
}

function issuedProfileOrigin(profile: ProfileIdentity): ProfilePackageOrigin | null {
  const origin = (profile as ProfileIdentity & ProvenanceCarrier)[profilePackageOrigin];
  if (typeof origin !== 'object' || origin === null || !issuedOrigins.has(origin as ProfilePackageOrigin)) {
    return null;
  }
  const issued = origin as ProfilePackageOrigin;
  // A caller can copy a profile then change its identity; the copy must not
  // assign the original package to a different canonical or business version.
  return issued.url === profile.url && issued.version === profile.version ? issued : null;
}

export function lookupProfilePackageProvenance(profile: ProfileIdentity): PackageRef | null {
  return issuedProfileOrigin(profile)?.packageRef ?? null;
}

export function lookupProfilePackageDirectory(profile: ProfileIdentity): string | undefined {
  return issuedProfileOrigin(profile)?.packageDirectory;
}

/** Detached dependency copies must retain issued authority without inferring it from FHIR content. */
export function copyProfilePackageProvenance(original: unknown, copy: unknown): void {
  if (!original || typeof original !== 'object' || Array.isArray(original)
    || !copy || typeof copy !== 'object' || Array.isArray(copy)) return;
  copyNestedElementProfileSources(original, copy);
  const issued = issuedProfileOrigin(original as ProfileIdentity);
  const identity = copy as ProfileIdentity;
  if (!issued || issued.url !== identity.url || issued.version !== identity.version) return;
  Object.defineProperty(copy, profilePackageOrigin, {
    value: issued, enumerable: true, configurable: true,
  });
}

export interface PinnedCanonicalSource {
  readonly canonical: string;
  readonly version: string;
  readonly packageDirName: string;
}

// Kept on the immutable binding copy, never keyed globally by canonical identity.
export const bindingPinSource = Symbol('bindingPinSource');
export type PinnedBinding = { readonly [bindingPinSource]?: PinnedCanonicalSource };
const activePin = new AsyncLocalStorage<PinnedCanonicalSource | undefined>();

export function currentPinnedCanonicalSource(): PinnedCanonicalSource | undefined { return activePin.getStore(); }

/** Carries the binding's package choice through asynchronous expansion and validation. */
export function withPinnedCanonicalSource<T>(source: PinnedCanonicalSource | undefined, run: () => T): T {
  return activePin.run(source ? Object.freeze({ ...source }) : undefined, run);
}

export function pinnedCanonicalSourceDir(canonical: string, version: string | undefined): string | null {
  const source = activePin.getStore();
  return source?.canonical === canonical && source.version === version ? source.packageDirName : null;
}

/** Derived results and in-flight lookups must have the same scope as their package reads. */
export function canonicalPinCacheKey(key: string): string {
  const source = activePin.getStore();
  return source ? JSON.stringify([source.canonical, source.version, source.packageDirName, key]) : key;
}

export type { PackageRef } from './canonical-pin-store.js';

export interface CanonicalPinContext {
  /** Package the artifact under validation comes from. */
  source: PackageRef;
  /** Source package first (own IG wins), then its dependencies in lookup order. */
  pinnedPackages: PackageRef[];
}

interface CanonicalIdentity {
  url: string;
  version: string;
}

/** Canonical resources carry provenance in content; everything else has none. */
function canonicalIdentityOf(resource: unknown): CanonicalIdentity | null {
  if (!resource || typeof resource !== 'object') return null;
  const { url, version } = resource as { url?: unknown; version?: unknown };
  return typeof url === 'string' && url.length > 0
    && typeof version === 'string' && version.length > 0
    ? { url, version }
    : null;
}

export const sharedPinStore = new CanonicalPinStore();

// Validation resolves the same few references from the same profiles over
// and over; each lookup would otherwise stat every package it walks.
const dependencyClosurePins = new BoundedLruCache<string, Promise<string | null>>(4_096);

export function clearCanonicalPinCaches(): void {
  sharedPinStore.clear();
  dependencyClosurePins.clear();
}

// Core FHIR canonical spaces already resolve through the FHIR-version
// machinery (normalization + version-family preference); pinning them to a
// package release would fight that resolution rather than refine it.
const CORE_CANONICAL_PATTERN =
  /^https?:\/\/hl7\.org\/fhir\/(?:[456]\.\d+(?:\.\d+)?\/)?(?:StructureDefinition|ValueSet|CodeSystem)\//;

const CORE_PACKAGE_PATTERN = /^hl7\.fhir\.r[456][ab]?\.(?:core|examples)$/i;

export function isPinExemptCanonical(canonicalUrl: string): boolean {
  return canonicalUrl.includes('|') || CORE_CANONICAL_PATTERN.test(canonicalUrl);
}

/**
 * Derive the pin context for the artifact being validated. Only canonical
 * resources carry provenance in their content: the owning package is the one
 * whose canonical base contains the artifact's `url` and whose package
 * version equals the artifact's business `version`. Anything weaker (URL
 * heuristics, version-less matches) risks pinning foreign resources, so no
 * context is returned instead.
 */
export async function deriveResourcePinContext(
  storeDirs: readonly string[],
  resource: unknown,
): Promise<CanonicalPinContext | null> {
  const identity = canonicalIdentityOf(resource);
  if (!identity) return null;

  const manifests = await sharedPinStore.listInstalledManifests(storeDirs);
  const owner = selectOwningManifest(manifests, identity.url, identity.version);
  if (!owner) return null;
  return buildPinContext(owner, manifests);
}

/** Pin context for a package known to provide an already-resolved profile. */
export async function derivePackagePinContext(
  storeDirs: readonly string[],
  ref: PackageRef,
): Promise<CanonicalPinContext | null> {
  if (CORE_PACKAGE_PATTERN.test(ref.name)) return null;
  const manifests = await sharedPinStore.listInstalledManifests(storeDirs);
  const manifest = manifests.find(
    candidate => candidate.ref.name === ref.name && candidate.ref.version === ref.version,
  );
  return manifest ? buildPinContext(manifest, manifests) : null;
}

/**
 * Resource version an unversioned canonical referenced from inside a profile
 * resolves to: the first package of the profile's package closure — the
 * package, then its dependencies breadth-first, each at its installed
 * stand-in release (see canonical-pin-dependency-closure.ts) — that ships it.
 * Installing or removing a package changes its store's signature, and with
 * it every memo key.
 */
export async function resolveDependencyClosurePin(
  storeDirs: readonly string[],
  ref: PackageRef,
  canonicalUrl: string,
  fhirVersion?: 'R4' | 'R5' | 'R6',
  packageVersionPins: Readonly<Record<string, string>> = {},
): Promise<string | null> {
  if (isPinExemptCanonical(canonicalUrl) || CORE_PACKAGE_PATTERN.test(ref.name)) return null;
  const key = [
    await sharedPinStore.storeSignature(storeDirs),
    `${ref.name}#${ref.version}`,
    JSON.stringify(Object.entries(packageVersionPins).sort(([left], [right]) => left.localeCompare(right))),
    fhirVersion ?? '',
    canonicalUrl,
  ].join('\n');
  let pending = dependencyClosurePins.get(key);
  if (!pending) {
    // A pin is soft: a lookup that fails leaves the reference unversioned.
    pending = pinWithinDependencyClosure(storeDirs, ref, canonicalUrl, fhirVersion, packageVersionPins)
      .catch(() => null);
    dependencyClosurePins.set(key, pending);
  }
  return pending;
}

async function pinWithinDependencyClosure(
  storeDirs: readonly string[],
  ref: PackageRef,
  canonicalUrl: string,
  fhirVersion: 'R4' | 'R5' | 'R6' | undefined,
  packageVersionPins: Readonly<Record<string, string>>,
): Promise<string | null> {
  const manifests = await sharedPinStore.listInstalledManifests(storeDirs);
  const pinnedPackages = buildDependencyClosure(
    manifests,
    ref,
    packageVersionPins,
    name => CORE_PACKAGE_PATTERN.test(name),
  );
  if (pinnedPackages.length === 0) return null;
  return resolvePinnedVersionForCanonical(
    storeDirs,
    { source: ref, pinnedPackages },
    canonicalUrl,
    fhirVersion,
    { scanWithoutIndex: true },
  );
}

/**
 * Resolve the resource version an unversioned canonical is pinned to, or
 * null when no pinned package ships it (callers keep current behavior — the
 * pin is soft by construction).
 */
export async function resolvePinnedVersionForCanonical(
  storeDirs: readonly string[],
  context: CanonicalPinContext,
  canonicalUrl: string,
  fhirVersion?: 'R4' | 'R5' | 'R6',
  lookupOptions: CanonicalVersionLookupOptions = { scanWithoutIndex: true },
): Promise<string | null> {
  return (await resolvePinnedCanonicalSource(storeDirs, context, canonicalUrl, fhirVersion, lookupOptions))?.version ?? null;
}

export async function resolvePinnedCanonicalSource(
  storeDirs: readonly string[],
  context: CanonicalPinContext,
  canonicalUrl: string,
  fhirVersion?: 'R4' | 'R5' | 'R6',
  lookupOptions: CanonicalVersionLookupOptions = { scanWithoutIndex: true },
): Promise<PinnedCanonicalSource | null> {
  if (isPinExemptCanonical(canonicalUrl)) return null;

  const manifests = await sharedPinStore.listInstalledManifests(storeDirs);
  for (const pin of context.pinnedPackages) {
    if (!pinMatchesFhirVersion(manifests, pin, fhirVersion)) continue;
    const version = await sharedPinStore.findCanonicalResourceVersion(
      storeDirs,
      pin,
      canonicalUrl,
      lookupOptions,
    );
    if (version) return { canonical: canonicalUrl, version, packageDirName: `${pin.name}#${pin.version}` };
  }
  return null;
}

/**
 * Rewrite an unversioned canonical a resolved profile names to the version
 * its owning package, then that package's dependencies, ship.
 */
export async function applyProfilePinToCanonical(
  storeDirs: readonly string[],
  profile: { url?: string; version?: string },
  canonicalUrl: string,
  fhirVersion?: 'R4' | 'R5' | 'R6',
): Promise<string> {
  if (isPinExemptCanonical(canonicalUrl)) return canonicalUrl;
  const provenance = lookupProfilePackageProvenance(profile);
  if (!provenance) return canonicalUrl;
  const context = await derivePackagePinContext(storeDirs, provenance);
  if (!context) return canonicalUrl;
  const version = await resolvePinnedVersionForCanonical(storeDirs, context, canonicalUrl, fhirVersion);
  return version ? `${canonicalUrl}|${version}` : canonicalUrl;
}

/**
 * Rewrite an unversioned canonical to the version pinned by the validated
 * artifact's own IG. Returns the canonical unchanged when the artifact has
 * no derivable provenance or no pinned package ships the canonical.
 */
export async function applyResourcePinToCanonical(
  storeDirs: readonly string[],
  resource: unknown,
  canonicalUrl: string,
  fhirVersion?: 'R4' | 'R5' | 'R6',
): Promise<string> {
  if (storeDirs.length === 0 || isPinExemptCanonical(canonicalUrl)) return canonicalUrl;
  const context = await deriveResourcePinContext(storeDirs, resource);
  if (!context) return canonicalUrl;
  const version = await resolvePinnedVersionForCanonical(storeDirs, context, canonicalUrl, fhirVersion);
  return version ? `${canonicalUrl}|${version}` : canonicalUrl;
}

function buildPinContext(
  owner: InstalledPackageManifest,
  manifests: readonly InstalledPackageManifest[],
): CanonicalPinContext {
  const pinnedPackages = buildDependencyClosure(
    manifests,
    owner.ref,
    {},
    name => CORE_PACKAGE_PATTERN.test(name),
  );
  return { source: owner.ref, pinnedPackages: pinnedPackages.length > 0 ? pinnedPackages : [owner.ref] };
}

function selectOwningManifest(
  manifests: InstalledPackageManifest[],
  url: string,
  version: string,
): InstalledPackageManifest | null {
  let best: InstalledPackageManifest | null = null;
  for (const manifest of manifests) {
    if (manifest.ref.version !== version) continue;
    if (CORE_PACKAGE_PATTERN.test(manifest.ref.name)) continue;
    if (!manifest.canonical || !url.startsWith(`${manifest.canonical}/`)) continue;
    if (!best || isBetterOwner(manifest, best)) best = manifest;
  }
  return best;
}

/** Longest canonical base wins; then store order; then name, for determinism. */
function isBetterOwner(
  candidate: InstalledPackageManifest,
  current: InstalledPackageManifest,
): boolean {
  const candidateCanonicalLength = candidate.canonical?.length ?? 0;
  const currentCanonicalLength = current.canonical?.length ?? 0;
  if (candidateCanonicalLength !== currentCanonicalLength) {
    return candidateCanonicalLength > currentCanonicalLength;
  }
  if (candidate.storeRank !== current.storeRank) {
    return candidate.storeRank < current.storeRank;
  }
  return candidate.ref.name.localeCompare(current.ref.name) < 0;
}

function pinMatchesFhirVersion(
  manifests: InstalledPackageManifest[],
  pin: PackageRef,
  fhirVersion?: 'R4' | 'R5' | 'R6',
): boolean {
  if (!fhirVersion) return true;
  const manifest = manifests.find(
    candidate => candidate.ref.name === pin.name && candidate.ref.version === pin.version,
  );
  if (!manifest || manifest.fhirVersions.length === 0) return true;
  const majorPrefix = `${fhirVersion.slice(1)}.`;
  return manifest.fhirVersions.some(declared => declared.startsWith(majorPrefix));
}
