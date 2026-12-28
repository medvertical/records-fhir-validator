import type { ValidationIssue } from '@records-fhir/validation-types';
import { AsyncLocalStorage } from 'node:async_hooks';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { BoundedLruCache } from '../cache/bounded-lru-cache.js';
import { getResolvedPrimitiveSidecarType, isResolvedPrimitiveSidecarValue } from '../core/fhir-primitive-sidecar.js';
import { selectedProfileLookup } from '../core/profile-reference-package-inventory.js';
import type { ElementType } from '../core/structure-definition-types.js';
import { resolveNumberSourceAtPath } from '../input/fhir-xml-node-converter.js';
import { createValidationIssue } from '../issues/index.js';
import { normalizeResourceType } from '../issues/issue-factory.js';
import { currentPinnedCanonicalSource, lookupProfilePackageDirectory } from '../package/canonical-pin-context.js';
import { isSafePackageId, isSafePackageVersion } from '../package/package-artifact-policy.js';
import { KNOWN_FHIR_RESOURCE_TYPES } from '../reference/reference-resource-types.js';
import { getTypeDescription, normalizeFhirType } from '../terminology/index.js';
import { installedHl7CanonicalBases, newestRegistrarPackages } from './hl7-registrar-packages.js';
import { isPackageDefinedUrl } from './package-defined-urls.js';
import { buildDateTimeFormatDetails, validateBase64BinaryIssues, validateDateYearPlausibility, validateOidPrimitiveIssues, validatePrimitiveStringFormat } from './primitive-string-format-validator.js';
import { validateDecimalIssues } from './terminology-server-capabilities-probe.js';
import { getActualFhirType, isExtensionOnly, matchesComplexType, matchesPrimitiveType, PRIMITIVE_TYPE_CODES } from './type-matching-helpers.js';
import { validateUriFormat } from './uri-format-validator.js';
import { resolveValueSetPackageDirectories } from './valueset-package-resource-access.js';

const URL_TYPES = new Set(['uri', 'url', 'canonical']);

const EXAMPLE_HOSTS = ['example.org', 'acme.com', 'acme.org', 'example.com', 'example.net'];

/**
 * The HL7 reference validator's example test (BaseValidator.isExampleUrl in
 * 6.10.0). Its example OIDs never reach the test — the fetcher accepts any
 * `urn:` value first — so only http(s) URLs count.
 */
export function isReferenceValidatorExampleUrl(value: string): boolean {
  return /^https?:\/\//i.test(value)
    && EXAMPLE_HOSTS.some(host => value.includes(`${host}/`) || value.endsWith(host));
}

/**
 * An example URL is an error ("Example URLs are not allowed in this context")
 * only where the reference validator also fails to resolve it. It never
 * resolves a canonical outside its loaded packages, but it accepts any other
 * external uri or url unless the value names `example.org` or `acme.com`
 * (ValidationEngine.resolveURL).
 */
function isUnresolvableExampleUrl(value: string, type: string): boolean {
  if (!isReferenceValidatorExampleUrl(value)) return false;
  return type === 'canonical' || value.includes('example.org') || value.includes('acme.com');
}

/**
 * Extensions whose values the reference validator does not test for example
 * hosts (InstanceValidator.isExemptPathForUrlChecking): a textLink's `data`
 * is checked against the resource instead, and web-source and ig-page-name
 * link to publication pages.
 */
const EXAMPLE_URL_EXEMPT_EXTENSIONS = new Set([
  'http://hl7.org/fhir/StructureDefinition/textLink',
  'http://hl7.org/fhir/StructureDefinition/web-source',
  'http://hl7.org/fhir/tools/StructureDefinition/web-source',
  'http://hl7.org/fhir/tools/StructureDefinition/ig-page-name',
]);

export function withoutExemptExtensionExampleUrls(extension: unknown, issues: ValidationIssue[]): ValidationIssue[] {
  const url = typeof extension === 'object' && extension !== null ? (extension as { url?: unknown }).url : undefined;
  if (typeof url !== 'string' || !EXAMPLE_URL_EXEMPT_EXTENSIONS.has(url)) return issues;
  return issues.filter(issue => issue.code !== 'structural-example-url'
    || !/\.value(?:\[x\]|[A-Z]\w*)$/.test(issue.path ?? ''));
}

/** Resources whose `url` is a network address to reach them, not a canonical they define. */
const ADDRESS_URL_OWNERS = new Set(['Device', 'DeviceDefinition']);

/**
 * Elements whose value defines a URL rather than pointing at one: a canonical
 * resource's own `url` and `Bundle.entry.fullUrl`. The reference validator
 * never resolves those, so an example host there is not an error.
 */
export function isDefiningUrlPath(path: string): boolean {
  if (/\.fullUrl$/.test(path)) return true;
  const owner = path.match(/^([A-Z][A-Za-z]+)\.url$/)?.[1];
  if (owner) return !ADDRESS_URL_OWNERS.has(owner);
  return /\.(?:contained\[\d+\]|resource)\.url$/.test(path);
}

export function validateExampleUrl(
  value: unknown,
  type: string,
  path: string,
  resourceType: string,
  profileUrl?: string,
): ValidationIssue | null {
  if (typeof value !== 'string' || !URL_TYPES.has(type)) return null;
  if (!isUnresolvableExampleUrl(value, type) || isDefiningUrlPath(path)) return null;
  return createValidationIssue({
    code: 'structural-example-url',
    path,
    resourceType,
    profile: profileUrl,
    customMessage: `Example URLs are not allowed in this context (${value})`,
    details: {
      value,
      fixHint: 'Replace the example host with the real system, namespace or endpoint URL.',
    },
  });
}

export interface ExampleUrlPackageScope {
  /** Exact pinned packages (`packageId -> version`) active for this run (e.g. CLI `--ig`). */
  readonly pinnedPackages?: Readonly<Record<string, string>>;
  /** Explicit package store directories active for this run (e.g. CLI `--package-cache` or bundled stores). */
  readonly packageDirectories?: readonly string[];
  /** Explicit package roots (`<store>/<id>#<version>` or `<store>/<id>#<version>/package`). */
  readonly activePackageRoots?: readonly string[];
  /** When true (CLI default without `--for-publication`), allow `example.org` URLs. */
  readonly allowExampleUrls?: boolean;
}

const EXAMPLE_URL_SCOPE_SYM = Symbol.for('@records-fhir/validator/activeExampleUrlPackageScope');
const activeExampleUrlPackageScope = (globalThis as Record<symbol, AsyncLocalStorage<ExampleUrlPackageScope> | undefined>)[EXAMPLE_URL_SCOPE_SYM]
  ?? ((globalThis as Record<symbol, AsyncLocalStorage<ExampleUrlPackageScope> | undefined>)[EXAMPLE_URL_SCOPE_SYM] = new AsyncLocalStorage<ExampleUrlPackageScope>());

/**
 * Scope `unlessPackageDefined` and example-URL policy for the current async
 * execution context so `example.org` checks inspect only pinned/active/loaded
 * packages rather than scanning the entire `~/.fhir/packages` cache.
 */
export function withExampleUrlPackageScope<T>(scope: ExampleUrlPackageScope, run: () => T): T {
  return activeExampleUrlPackageScope.run(scope, run);
}

export function getActiveExampleUrlPackageScope(): ExampleUrlPackageScope | undefined {
  return activeExampleUrlPackageScope.getStore();
}

const BOUNDED_EXAMPLE_LOADED_TYPES = new Set([
  'CapabilityStatement', 'StructureDefinition', 'ValueSet', 'CodeSystem', 'SearchParameter',
  'OperationDefinition', 'Questionnaire', 'ConceptMap', 'StructureMap', 'NamingSystem', 'ImplementationGuide',
]);
const BOUNDED_NAMING_SYSTEM_URL_EXT = /^http:\/\/hl7\.org\/fhir\/\d\.\d\/StructureDefinition\/extension-NamingSystem\.url$/;
const SMALL_ISOLATED_STORE_LIMIT = 16;
const MAX_BOUNDED_DEPENDENCY_PACKAGES = 32;

interface BoundedPackageFolderIndex {
  stamp: string;
  urls: Map<string, Set<string>>;
  namingSystemFiles: string[];
  namingSystemUrls?: Set<string>;
}

const boundedPackageFolderCache = new BoundedLruCache<string, BoundedPackageFolderIndex>(256);

export function clearBoundedExampleUrlPackageCacheForTesting(): void {
  boundedPackageFolderCache.clear();
}

function normalizePackageRootDir(candidate: string): string {
  const resolved = path.resolve(candidate);
  return path.basename(resolved) === 'package' ? path.dirname(resolved) : resolved;
}

function definesPackageVersion(versions: ReadonlySet<string>, version: string | undefined): boolean {
  if (version === undefined || versions.has('') || versions.has(version)) return true;
  return /^\d+\.\d+$/.test(version) && [...versions].some(known => known.startsWith(`${version}.`));
}

async function isExistingDirectory(dirPath: string): Promise<boolean> {
  try { return (await fs.stat(dirPath)).isDirectory(); } catch { return false; }
}

async function resolvePackageDirByName(packageDirName: string, searchStores: readonly string[]): Promise<string | null> {
  if (!packageDirName || /[/\\]|\.\./.test(packageDirName)) return null;
  for (const storeDir of searchStores) {
    const candidate = path.resolve(storeDir, packageDirName);
    if (path.dirname(candidate) === path.resolve(storeDir) && await isExistingDirectory(candidate)) return candidate;
  }
  return null;
}

async function readManifestDependencies(packageRoot: string): Promise<Array<[string, string]>> {
  for (const manifestPath of [path.join(packageRoot, 'package', 'package.json'), path.join(packageRoot, 'package.json')]) {
    try {
      const parsed = JSON.parse(await fs.readFile(manifestPath, 'utf8')) as { dependencies?: unknown };
      if (!parsed.dependencies || typeof parsed.dependencies !== 'object' || Array.isArray(parsed.dependencies)) return [];
      return Object.entries(parsed.dependencies as Record<string, unknown>).filter(
        (entry): entry is [string, string] =>
          typeof entry[0] === 'string' && typeof entry[1] === 'string'
          && isSafePackageId(entry[0]) && isSafePackageVersion(entry[1]),
      );
    } catch { /* try alternate layout */ }
  }
  return [];
}

async function expandBoundedPackageClosure(seedRoots: readonly string[], searchStores: readonly string[]): Promise<string[]> {
  const ordered: string[] = [];
  const visited = new Set<string>();
  const queue = seedRoots.map(normalizePackageRootDir);
  while (queue.length > 0 && ordered.length < MAX_BOUNDED_DEPENDENCY_PACKAGES) {
    const current = queue.shift()!;
    if (visited.has(current)) continue;
    visited.add(current);
    ordered.push(current);
    for (const [depId, depVersion] of await readManifestDependencies(current)) {
      if (ordered.length + queue.length >= MAX_BOUNDED_DEPENDENCY_PACKAGES) break;
      const depRoot = await resolvePackageDirByName(`${depId}#${depVersion}`, searchStores);
      if (depRoot && !visited.has(depRoot)) queue.push(depRoot);
    }
  }
  return ordered;
}

async function resolveBoundedExampleUrlPackageRoots(
  storeDirs: readonly string[],
  scope: ExampleUrlPackageScope | undefined,
  context: { profileUrl?: string; fhirVersion?: FhirVersion } | undefined,
): Promise<string[]> {
  const globalCacheDir = path.resolve(os.homedir(), '.fhir', 'packages');
  const normalizedStores = Array.from(new Set(storeDirs.map(dir => path.resolve(dir))));
  const pinSearchStores = scope?.pinnedPackages && !normalizedStores.includes(globalCacheDir)
    ? [...normalizedStores, globalCacheDir]
    : normalizedStores;

  const seedRoots: string[] = [];
  for (const root of scope?.activePackageRoots ?? []) {
    if (await isExistingDirectory(root)) seedRoots.push(normalizePackageRootDir(root));
  }
  for (const [id, ver] of Object.entries(scope?.pinnedPackages ?? {})) {
    if (!isSafePackageId(id) || !isSafePackageVersion(ver)) continue;
    const found = await resolvePackageDirByName(`${id}#${ver}`, pinSearchStores);
    if (found) seedRoots.push(found);
  }
  if (context?.profileUrl) {
    const selected = selectedProfileLookup(context.profileUrl, context.fhirVersion ?? 'R4');
    const selectedDir = selected ? lookupProfilePackageDirectory(selected.profile) : undefined;
    if (selectedDir) seedRoots.push(normalizePackageRootDir(selectedDir));
  }
  const pinnedCanonical = currentPinnedCanonicalSource();
  if (pinnedCanonical?.packageDirName) {
    const found = await resolvePackageDirByName(pinnedCanonical.packageDirName, pinSearchStores);
    if (found) seedRoots.push(found);
  }

  // Only inspect small, non-global package stores (e.g. isolated test caches or
  // explicit tiny `--package-cache` dirs); never scan the global `~/.fhir/packages` cache.
  for (const storeDir of normalizedStores) {
    if (storeDir === globalCacheDir) continue;
    try {
      const entries = (await fs.readdir(storeDir)).filter(name => name.includes('#'));
      if (entries.length > 0 && entries.length <= SMALL_ISOLATED_STORE_LIMIT) {
        for (const entry of entries) seedRoots.push(path.join(storeDir, entry));
      }
    } catch { /* absent or unreadable store */ }
  }
  return seedRoots.length === 0 ? [] : expandBoundedPackageClosure(seedRoots, pinSearchStores);
}

async function loadBoundedPackageFolderIndex(folder: string): Promise<BoundedPackageFolderIndex | null> {
  const resolved = path.resolve(folder);
  let stamp: string;
  try {
    const dirStat = await fs.stat(resolved, { bigint: true });
    if (!dirStat.isDirectory()) return null;
    const idxStat = await fs.stat(path.join(resolved, '.index.json'), { bigint: true }).catch(() => null);
    stamp = `${dirStat.dev}:${dirStat.ino}:${dirStat.mtimeNs}:${dirStat.ctimeNs}|${idxStat?.isFile() ? `${idxStat.size}:${idxStat.mtimeNs}:${idxStat.ctimeNs}` : 'absent'}`;
  } catch {
    return null;
  }

  const cached = boundedPackageFolderCache.get(resolved);
  if (cached && cached.stamp === stamp) return cached;

  const urls = new Map<string, Set<string>>();
  const namingSystemFiles: string[] = [];
  const recordEntry = (filename: string, resourceType: unknown, rawUrl: unknown, rawVersion: unknown): void => {
    if (typeof resourceType !== 'string' || !BOUNDED_EXAMPLE_LOADED_TYPES.has(resourceType)) return;
    if (resourceType === 'NamingSystem') namingSystemFiles.push(path.join(resolved, filename));
    if (typeof rawUrl !== 'string' || !rawUrl) return;
    const bareUrl = rawUrl.split('|')[0];
    const versions = urls.get(bareUrl) ?? new Set<string>();
    versions.add(typeof rawVersion === 'string' ? rawVersion : '');
    urls.set(bareUrl, versions);
  };

  let indexed = false;
  try {
    const parsed = JSON.parse(await fs.readFile(path.join(resolved, '.index.json'), 'utf8')) as { files?: unknown };
    if (Array.isArray(parsed.files)) {
      indexed = true;
      for (const entry of parsed.files) {
        if (entry && typeof entry === 'object' && typeof (entry as Record<string, unknown>).filename === 'string') {
          const rec = entry as Record<string, unknown>;
          recordEntry(rec.filename as string, rec.resourceType, rec.url, rec.version);
        }
      }
    }
  } catch { /* fall back to reading JSON files in this single folder */ }

  if (!indexed) {
    try {
      const files = (await fs.readdir(resolved)).filter(n => n.endsWith('.json') && !n.startsWith('.') && n !== 'package.json');
      for (const filename of files) {
        try {
          const parsed = JSON.parse(await fs.readFile(path.join(resolved, filename), 'utf8')) as Record<string, unknown>;
          recordEntry(filename, parsed.resourceType, parsed.url, parsed.version);
        } catch { /* skip unparseable file */ }
      }
    } catch { /* ignore unreadable folder */ }
  }

  const built: BoundedPackageFolderIndex = { stamp, urls, namingSystemFiles };
  boundedPackageFolderCache.set(resolved, built);
  return built;
}

async function loadNamingSystemUrlsForFolder(entry: BoundedPackageFolderIndex): Promise<ReadonlySet<string>> {
  if (entry.namingSystemUrls) return entry.namingSystemUrls;
  const collected = new Set<string>();
  for (const file of entry.namingSystemFiles) {
    try {
      const parsed = JSON.parse(await fs.readFile(file, 'utf8')) as { extension?: unknown; uniqueId?: unknown };
      for (const ext of Array.isArray(parsed.extension) ? parsed.extension : []) {
        const { url, valueUri } = (ext ?? {}) as { url?: unknown; valueUri?: unknown };
        if (typeof url === 'string' && BOUNDED_NAMING_SYSTEM_URL_EXT.test(url) && typeof valueUri === 'string') collected.add(valueUri);
      }
      for (const uid of Array.isArray(parsed.uniqueId) ? parsed.uniqueId : []) {
        const { type, value } = (uid ?? {}) as { type?: unknown; value?: unknown };
        if (type === 'uri' && typeof value === 'string') collected.add(value);
      }
    } catch { /* unreadable NamingSystem */ }
  }
  entry.namingSystemUrls = collected;
  return collected;
}

async function isUrlDefinedInPackageRoots(url: string, version: string | undefined, packageRoots: readonly string[]): Promise<boolean> {
  const namingCandidates: BoundedPackageFolderIndex[] = [];
  const checkFolder = async (folder: string): Promise<'found' | 'checked' | 'missing'> => {
    const entry = await loadBoundedPackageFolderIndex(folder);
    if (!entry) return 'missing';
    const versions = entry.urls.get(url);
    if (versions && definesPackageVersion(versions, version)) return 'found';
    if (entry.namingSystemFiles.length > 0) namingCandidates.push(entry);
    return 'checked';
  };
  for (const root of packageRoots) {
    const pkgStatus = await checkFolder(path.join(root, 'package'));
    if (pkgStatus === 'found') return true;
    const exStatus = await checkFolder(path.join(root, 'package', 'example'));
    if (exStatus === 'found') return true;
    if (pkgStatus === 'missing' && exStatus === 'missing' && await checkFolder(root) === 'found') return true;
  }
  for (const entry of namingCandidates) {
    if ((await loadNamingSystemUrlsForFolder(entry)).has(url)) return true;
  }
  return false;
}

/**
 * A package the reference validator loads may itself publish a definition at
 * an example host (CDex's `http://example.org/cdex-questionnaire-example2`),
 * and a URL naming it resolves. When no explicit store directories are passed,
 * lookup is bounded to pinned/active/already-loaded packages so validating a
 * resource with an `example.org` URL never scans the entire `~/.fhir/packages` cache.
 */
export async function unlessPackageDefined(
  issue: ValidationIssue | null,
  value: unknown,
  directories?: readonly string[],
  context?: { profileUrl?: string; fhirVersion?: FhirVersion },
): Promise<ValidationIssue | null> {
  if (!issue || issue.code !== 'structural-example-url' || typeof value !== 'string') return issue;
  const [url, version] = value.split('#')[0].split('|');
  if (directories !== undefined) {
    return await isPackageDefinedUrl(url, version, directories) ? null : issue;
  }

  const scope = activeExampleUrlPackageScope.getStore();
  if (scope?.allowExampleUrls) return null;

  const storeDirs = scope?.packageDirectories
    ? [...scope.packageDirectories]
    : resolveValueSetPackageDirectories();
  if (storeDirs.length === 0 && !scope?.activePackageRoots?.length && !scope?.pinnedPackages) {
    return await isPackageDefinedUrl(url, version, storeDirs) ? null : issue;
  }

  const activePackageRoots = await resolveBoundedExampleUrlPackageRoots(storeDirs, scope, context);
  if (activePackageRoots.length === 0) return issue;
  return await isUrlDefinedInPackageRoots(url, version, activePackageRoots) ? null : issue;
}

const SPEC_PAGE_TYPES = new Set(['uri', 'url']);
const SPEC_ROOTS = new Set(['http://hl7.org/fhir', 'http://hl7.org/fhirpath']);
const PAGE_SUFFIX = /\.(?:html?|pdf|zip|tgz)(?:[#?].*)?$/i;

/**
 * The reference validator resolves a uri or url under `http://hl7.org/fhir`
 * against the definitions it has loaded and reports one it cannot resolve as
 * an error. A page of the specification or of an IG (`observation.html`, a
 * trailing `/`, the bare root) never names a definition, so it is reported
 * without knowing every loaded canonical. Systems and extension URLs have
 * their own rules; extension values may legitimately link to pages.
 */
export function isSpecificationPageUrl(value: string): boolean {
  if (!value.startsWith('http://hl7.org/fhir')) return false;
  return SPEC_ROOTS.has(value) || value.endsWith('/') || PAGE_SUFFIX.test(value);
}

export function validateSpecificationPageUrl(
  value: unknown,
  type: string,
  path: string,
  resourceType: string,
  profileUrl?: string,
): ValidationIssue | null {
  if (typeof value !== 'string' || !SPEC_PAGE_TYPES.has(type) || !isSpecificationPageUrl(value)) return null;
  if (isDefiningUrlPath(path) || /\.system$/.test(path)) return null;
  if (/(?:^|\.)(?:extension|modifierExtension)(?:\[\d+\])?\.(?:url|value[A-Z]\w*)$/.test(path)) return null;
  if (/(?:^|\.)policy(?:\[\d+\])?\.uri$/.test(path)) return null;
  return createValidationIssue({
    code: 'structural-url-unresolved',
    path,
    resourceType,
    profile: profileUrl,
    customMessage: `No definition could be found for URL value '${value}'`,
    details: {
      value,
      fixHint: 'Point at the definition\'s canonical URL, or at a page outside the http://hl7.org/fhir namespace.',
    },
  });
}

/**
 * Identifier systems under `http://hl7.org/fhir/sid/` are HL7's to register,
 * and HL7 Terminology registers every one as a NamingSystem (core adds a few
 * CodeSystems). The reference validator resolves such a system against what it
 * has loaded and reports an unregistered one — `sid/eui-48` where only
 * `sid/eui-48/bluetooth` and `sid/eui-48/ethernet` exist — as an error.
 */
const SID_PREFIX = 'http://hl7.org/fhir/sid/';

let registry: { signature: string; sids: Promise<ReadonlySet<string>> } | undefined;

/**
 * The HL7 identifier systems the installed registrar packages define, or null
 * when no registrar is installed and nothing can be said.
 */
export async function registeredHl7Sids(
  directories: readonly string[] = resolveValueSetPackageDirectories(),
): Promise<ReadonlySet<string> | null> {
  const registrars = await newestRegistrarPackages(directories);
  if (registrars.length === 0) return null;
  const signature = registrars.join('\n');
  if (registry?.signature !== signature) {
    registry = { signature, sids: collectSids(registrars) };
  }
  const sids = await registry.sids;
  return sids.size > 0 ? sids : null;
}

/** An `Identifier.system` naming an HL7 identifier system nobody registered. */
export async function validateHl7IdentifierSystem(
  value: unknown,
  path: string,
  profileUrl?: string,
  directories?: readonly string[],
): Promise<ValidationIssue | null> {
  if (typeof value !== 'string' || !value.startsWith(SID_PREFIX)) return null;
  const sids = await registeredHl7Sids(directories);
  if (!sids || sids.has(value)) return null;
  return createValidationIssue({
    code: 'structural-url-unresolved',
    path,
    resourceType: normalizeResourceType('Unknown', path),
    profile: profileUrl,
    customMessage: `No definition could be found for URL value '${value}'`,
    details: {
      value,
      fixHint: 'Use an identifier system HL7 registers under http://hl7.org/fhir/sid/, or the issuer\'s own namespace.',
    },
  });
}

/**
 * Any other uri or url that names an HL7 identifier system is held to the
 * same registry: the reference validator resolves every URL in HL7's space
 * (a ConceptMap target of `sid/icd-10-us`). Coding and Identifier systems
 * answer to their own rules, and a defining url names itself.
 */
export async function validateHl7SidUri(
  value: unknown,
  type: string,
  path: string,
  profileUrl?: string,
  directories?: readonly string[],
): Promise<ValidationIssue | null> {
  if ((type !== 'uri' && type !== 'url') || /\.(?:system|url)$/.test(path)) return null;
  return validateHl7IdentifierSystem(value, path, profileUrl, directories);
}

async function collectSids(packageRoots: readonly string[]): Promise<ReadonlySet<string>> {
  const sids = new Set<string>();
  for (const packageRoot of packageRoots) {
    for (const file of await registrarFiles(packageRoot)) {
      if (file.resourceType === 'CodeSystem') {
        if (file.url?.startsWith(SID_PREFIX)) sids.add(file.url);
        continue;
      }
      for (const uniqueId of await namingSystemUris(path.join(packageRoot, file.filename))) {
        if (uniqueId.startsWith(SID_PREFIX)) sids.add(uniqueId);
      }
    }
  }
  return sids;
}

type RegistrarFile = { filename: string; resourceType: 'CodeSystem' | 'NamingSystem'; url?: string };

async function registrarFiles(packageRoot: string): Promise<RegistrarFile[]> {
  try {
    const index = JSON.parse(await fs.readFile(path.join(packageRoot, '.index.json'), 'utf8')) as { files?: unknown };
    if (Array.isArray(index.files)) return index.files.flatMap(registrarFile);
  } catch { /* fall back to the file names */ }
  try {
    return (await fs.readdir(packageRoot))
      .filter(name => name.startsWith('NamingSystem-') && name.endsWith('.json'))
      .map(filename => ({ filename, resourceType: 'NamingSystem' as const }));
  } catch {
    return [];
  }
}

function registrarFile(value: unknown): RegistrarFile[] {
  if (!value || typeof value !== 'object') return [];
  const file = value as { filename?: unknown; resourceType?: unknown; url?: unknown };
  if (typeof file.filename !== 'string') return [];
  if (file.resourceType === 'NamingSystem') return [{ filename: file.filename, resourceType: 'NamingSystem' }];
  if (file.resourceType === 'CodeSystem' && typeof file.url === 'string') {
    return [{ filename: file.filename, resourceType: 'CodeSystem', url: file.url }];
  }
  return [];
}

async function namingSystemUris(filePath: string): Promise<string[]> {
  try {
    const namingSystem = JSON.parse(await fs.readFile(filePath, 'utf8')) as { uniqueId?: unknown };
    if (!Array.isArray(namingSystem.uniqueId)) return [];
    return namingSystem.uniqueId.flatMap(uniqueId => {
      const entry = uniqueId as { type?: unknown; value?: unknown };
      return entry?.type === 'uri' && typeof entry.value === 'string' ? [entry.value] : [];
    });
  } catch {
    return [];
  }
}

/**
 * The reference validator resolves every uri or url in HL7's space against the
 * definitions it has loaded and reports one it cannot resolve as an error ("No
 * definition could be found for URL value"). US Core's example map names the
 * IG itself (`http://hl7.org/fhir/us/core`), which no definition carries.
 * Only a URL whose owner is installed — the core specification, HL7
 * Terminology or the IG whose canonical it extends — can be judged; values it
 * names in the reference validator's own lists stand.
 */
const CORE = 'http://hl7.org/fhir/';
const FHIRPATH = 'http://hl7.org/fhirpath/';
const TERMINOLOGY = 'http://terminology.hl7.org/';

// InstanceValidator.isDefinitionURL, SpecialExtensions and ValidationEngine.resolveURL.
const NAMED_URLS = new Set([
  ...['Boolean', 'String', 'Integer', 'Decimal', 'Date', 'Time', 'DateTime', 'Quantity'].map(type => `${FHIRPATH}System.${type}`),
  ...['Patient', 'Practitioner', 'Group', 'Device', 'Encounter'].map(compartment => `${CORE}CompartmentDefinition/${compartment}`),
  `${CORE}SearchParameter/Resource-filter`, `${CORE}ConsentPolicy/opt-out`, `${CORE}ConsentPolicy/opt-in`,
  ...['elementdefinition-type-must-support', 'instance-name', 'instance-description', 'codesystem-properties-mode',
    'structuredefinition-rdf-type', 'structuredefinition-conformance-derivedFrom', 'structuredefinition-fmm-support',
  ].map(extension => `${CORE}StructureDefinition/${extension}`),
  `${CORE}build/StructureDefinition/definition`, `${CORE}build/StructureDefinition/binding-definition`,
  // InstanceValidator.isKnownMappingUri
  ...['auditevent', 'composition', 'consent', 'documentreference', 'fivews', 'interface', 'logical',
    'object-implementation', 'provenance', 'rr', 'w5', 'workflow'].map(space => `${CORE}${space}`),
]);

const RELEASE_SEGMENT = /^(?:R\d+B?|STU\d+|DSTU\d+|\d+\.\d+(?:\.\d+)?)$/;
const RETIRED_SEGMENT = /^v[23]$/;
const CROSS_VERSION_EXTENSION = /^http:\/\/hl7\.org\/fhir\/\d\.\d\/StructureDefinition\/extension-/;

// InstanceValidator.isExemptPathForUrlChecking: a textLink's values are
// checked against the resource; web-source and ig-page-name link to pages.
const TEXT_LINK = `${CORE}StructureDefinition/textLink`;
const PAGE_LINK_EXTENSIONS = new Set([
  `${CORE}StructureDefinition/web-source`, `${CORE}tools/StructureDefinition/web-source`,
  `${CORE}tools/StructureDefinition/ig-page-name`,
]);

export async function validateUnresolvedHl7Url(
  value: unknown,
  type: string,
  path: string,
  resourceType: string,
  profileUrl?: string,
  directories?: readonly string[],
): Promise<ValidationIssue | null> {
  if (typeof value !== 'string' || (type !== 'uri' && type !== 'url') || answersToOtherRule(path)) return null;
  const [url, version] = value.split('#')[0].split('|');
  if (!url.startsWith(CORE) && !url.startsWith(FHIRPATH) && !url.startsWith(TERMINOLOGY)) return null;
  if (url.startsWith(`${CORE}sid/`) || NAMED_URLS.has(url) || CROSS_VERSION_EXTENSION.test(url)) return null;
  // Consent.policy.uri references a policy document (often an IG HTML page) rather than a canonical definition.
  if (/(?:^|\.)policy(?:\[\d+\])?\.uri$/.test(path) && /\.html?$/i.test(url)) return null;
  directories ??= resolveValueSetPackageDirectories();
  if (!await ownerInstalled(url, directories)) return null;
  if (await isPackageDefinedUrl(url, version, directories)) return null;
  return createValidationIssue({
    code: 'structural-url-unresolved',
    path,
    resourceType,
    profile: profileUrl,
    customMessage: `No definition could be found for URL value '${value}'`,
    details: {
      value,
      fixHint: 'Point at the canonical URL of a definition the owning package publishes.',
    },
  });
}

/**
 * A resource's own url and fullUrl define rather than point; systems, HL7
 * identifier systems and extension URLs have their own rules. An extension's
 * value is reported under the path naming its URL.
 */
function answersToOtherRule(path: string): boolean {
  if (isDefiningUrlPath(path) || /\.system$/.test(path)) return true;
  if (/(?:^|\.)(?:extension|modifierExtension)(?:\[[^\]]*\])?\.url$/.test(path)) return true;
  if (/(?:^|\.)(?:extension|modifierExtension)(?:\[\d+\])?\.value[A-Z]\w*$/.test(path)) return true;
  return exemptExtensionValue(path);
}

function exemptExtensionValue(path: string): boolean {
  if (!/(?:extension|modifierExtension)\[url='[^']*'\]\.value[A-Z]\w*$/.test(path)) return false;
  const urls = [...path.matchAll(/(?:extension|modifierExtension)\[url='([^']*)'\]/g)].map(match => match[1]);
  const own = urls[urls.length - 1];
  if (PAGE_LINK_EXTENSIONS.has(own)) return true;
  // A cross-version extension carrying a canonical resource's url defines it.
  if (CROSS_VERSION_EXTENSION.test(own) && /-[A-Z][A-Za-z]+\.url$/.test(own)) return true;
  // The nearest extension with an absolute URL decides; one named only by position is not a textLink.
  const absolute = [...urls].reverse().find(url => /^https?:\/\//.test(url));
  if (absolute !== undefined) return absolute === TEXT_LINK;
  return !/(?:^|\.)(?:extension|modifierExtension)(?:\[\d+\])?\./.test(path);
}

/** The core specification, FHIRPath, HL7 Terminology, or an installed IG. */
async function ownerInstalled(url: string, directories: readonly string[]): Promise<boolean> {
  if (url.startsWith(FHIRPATH)) return true;
  const bases = await installedHl7CanonicalBases(directories);
  if (url.startsWith(TERMINOLOGY)) return bases.includes('http://terminology.hl7.org');
  if (bases.some(base => url === base || url.startsWith(`${base}/`))) return true;
  const [first, second] = url.slice(CORE.length).split('/');
  return second === undefined || KNOWN_FHIR_RESOURCE_TYPES.has(first)
    || RELEASE_SEGMENT.test(first) || RETIRED_SEGMENT.test(first);
}

const INT32_MIN = -2147483648;
const INT32_MAX = 2147483647;
const INT64_MIN = -9223372036854775808n;
const INT64_MAX = 9223372036854775807n;

type IntegerPrimitiveType = 'integer' | 'unsignedInt' | 'positiveInt' | 'integer64';

const INTEGER_TYPES = new Set<string>(['integer', 'unsignedInt', 'positiveInt', 'integer64']);

/**
 * Validates FHIR signed/unsigned integer value bounds:
 * - integer:     [-2147483648, 2147483647]
 * - unsignedInt: [0, 2147483647]
 * - positiveInt: [1, 2147483647]
 * - integer64:   [-9223372036854775808, 9223372036854775807]
 */
export function validateIntegerRange(
  value: unknown,
  effectiveType: string,
  path: string,
  profileUrl?: string,
): ValidationIssue | null {
  if (!INTEGER_TYPES.has(effectiveType)) return null;
  const type = effectiveType as IntegerPrimitiveType;

  if (type === 'integer64') {
    if (typeof value === 'string') {
      if (!isWithinInt64Range(value)) {
        return createIntegerRangeIssue(
          value,
          type,
          `${INT64_MIN}`,
          `${INT64_MAX}`,
          path,
          profileUrl,
        );
      }
      return null;
    }
    if (typeof value === 'number' && !Number.isSafeInteger(value)) {
      return createIntegerRangeIssue(
        value,
        type,
        `${INT64_MIN}`,
        `${INT64_MAX}`,
        path,
        profileUrl,
      );
    }
    return null;
  }

  if (typeof value !== 'number') return null;
  const min = type === 'positiveInt' ? 1 : type === 'unsignedInt' ? 0 : INT32_MIN;
  if (value < min || value > INT32_MAX) {
    return createIntegerRangeIssue(value, type, String(min), String(INT32_MAX), path, profileUrl);
  }
  return null;
}

function isWithinInt64Range(value: string): boolean {
  if (!/^-?\d+$/.test(value)) return false;
  try {
    const parsed = BigInt(value);
    return parsed >= INT64_MIN && parsed <= INT64_MAX;
  } catch {
    return false;
  }
}

function createIntegerRangeIssue(
  value: unknown,
  type: IntegerPrimitiveType,
  min: string,
  max: string,
  path: string,
  profileUrl?: string,
): ValidationIssue {
  return createValidationIssue({
    code: 'structural-invalid-format',
    path,
    resourceType: normalizeResourceType('Unknown', path),
    profile: profileUrl,
    customMessage: `The value '${String(value)}' is not a valid ${type} (must be between ${min} and ${max})`,
    severityOverride: 'error',
    details: {
      value: String(value),
      expectedType: type,
      min,
      max,
    },
  });
}

type FhirVersion = 'R4' | 'R5' | 'R6';

// ============================================================================
// Type Validator
// ============================================================================

export class TypeValidator {
  /**
   * Validate type of a value
   */
  async validate(
    value: unknown,
    types: ElementType[],
    path: string,
    profileUrl?: string,
    fhirVersion?: FhirVersion,
    sourceRoot?: unknown,
  ): Promise<ValidationIssue[]> {
    const issues: ValidationIssue[] = [];

    // If no types specified, skip validation
    if (!types || types.length === 0) {
      return issues;
    }

    // Handle array values
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        const itemIssues = await this.validateSingle(value[i], types, `${path}[${i}]`, profileUrl, fhirVersion, sourceRoot);
        issues.push(...itemIssues);
      }
      return issues;
    }

    // Validate single value
    return this.validateSingle(value, types, path, profileUrl, fhirVersion, sourceRoot);
  }

  /**
   * Validate a single value against type definitions
   */
  private async validateSingle(
    value: unknown,
    types: ElementType[],
    path: string,
    profileUrl?: string,
    fhirVersion?: FhirVersion,
    sourceRoot?: unknown,
  ): Promise<ValidationIssue[]> {
    const issues: ValidationIssue[] = [];
    const effectiveTypes = narrowTypesForConcreteChoicePath(types, path);

    // Try each allowed type
    let matchedType = false;

    for (const type of effectiveTypes) {
      const typeCode = type.code;

      // Check if value matches this type
      if (this.matchesType(value, typeCode)) {
        matchedType = true;

        const effectiveType = normalizeFhirType(typeCode) || typeCode;

        if (typeof value === 'string' && (effectiveType === 'uri' || effectiveType === 'url' || effectiveType === 'canonical')) {
          const resourceType = inferResourceTypeFromPath(path);
          const uriIssue = validateUriFormat(value, path, resourceType, profileUrl, effectiveType);
          if (uriIssue) {
            issues.push(uriIssue);
          }

          const exampleUrlIssue = activeExampleUrlPackageScope.getStore()?.allowExampleUrls
            ? null
            : await unlessPackageDefined(
              validateExampleUrl(value, effectiveType, path, resourceType, profileUrl),
              value,
              undefined,
              { profileUrl, fhirVersion },
            );
          const urlIssue = exampleUrlIssue
            ?? validateSpecificationPageUrl(value, effectiveType, path, resourceType, profileUrl)
            ?? await validateHl7SidUri(value, effectiveType, path, profileUrl)
            ?? await validateUnresolvedHl7Url(value, effectiveType, path, resourceType, profileUrl);
          if (urlIssue) issues.push(urlIssue);
        }

        if (typeof value === 'string') {
          if (effectiveType === 'base64Binary') {
            issues.push(...validateBase64BinaryIssues(value, path, profileUrl, fhirVersion));
          } else if (effectiveType === 'oid') {
            issues.push(...validateOidPrimitiveIssues(value, path, inferResourceTypeFromPath(path), profileUrl));
          } else {
            const formatIssue = validatePrimitiveStringFormat(value, effectiveType, path, profileUrl, fhirVersion);
            if (formatIssue) {
              issues.push(formatIssue);
            } else {
              const plausibilityIssue = validateDateYearPlausibility(value, effectiveType, path, profileUrl);
              if (plausibilityIssue) {
                issues.push(plausibilityIssue);
              }
            }
          }
        }

        if (typeof value === 'number' && effectiveType === 'decimal') {
          const rawLexeme = sourceRoot !== undefined
            ? resolveNumberSourceAtPath(sourceRoot, path, value)
            : undefined;
          issues.push(...validateDecimalIssues(value, path, profileUrl, rawLexeme, fhirVersion));
        }

        const integerRangeIssue = validateIntegerRange(value, effectiveType, path, profileUrl);
        if (integerRangeIssue) {
          issues.push(integerRangeIssue);
        }

        break;
      }
    }

    // Non-polymorphic slot fallback: the per-type isX() heuristics exist to
    // disambiguate value[x] choice types. When the schema declares exactly
    // one complex type, a plain object should be accepted structurally —
    // field-level validators catch truly wrong shapes (unknown properties,
    // cardinality). This prevents false positives like Patient.example's
    // telecom[0] = {use: "home"} being misreported as HumanName because
    // `use` is a shared field across several FHIR datatypes.
    if (!matchedType && effectiveTypes.length === 1) {
      const typeCode = effectiveTypes[0].code;
      const effectiveType = normalizeFhirType(typeCode) || typeCode;
      const isPlainObject = typeof value === 'object' && value !== null && !Array.isArray(value);
      if (isPlainObject && !PRIMITIVE_TYPE_CODES.has(effectiveType)) {
        matchedType = true;
      }
    }

    // If no type matched, add error
    if (!matchedType) {
      const resourceType = inferResourceTypeFromPath(path);
      // Special case: dateTime/instant without timezone
      const hasDateTimeType = effectiveTypes.some(t => t.code === 'dateTime' || t.code === 'instant');
      if (hasDateTimeType && typeof value === 'string' && value.includes('T') && !/[Z+-]/.test(value.split('T')[1] || '')) {
        issues.push(createValidationIssue({
          code: 'structural-invalid-format',
          path,
          resourceType,
          profile: profileUrl,
          customMessage: 'If a date has a time, it must have a timezone',
          severityOverride: 'error',
          details: buildDateTimeFormatDetails(value, 'dateTime'),
        }));
      } else {
        const typeDescriptions = effectiveTypes.map(t => getTypeDescription(t.code));
        const expectedTypes = typeDescriptions.join(' | ');
        const actualType = getActualFhirType(value);
        const primitiveOnly = effectiveTypes.every(type => {
          const normalized = normalizeFhirType(type.code) || type.code;
          return PRIMITIVE_TYPE_CODES.has(normalized);
        });

        issues.push(createValidationIssue({
          code: primitiveOnly
            ? 'structural-primitive-type-mismatch'
            : 'structural-type-mismatch',
          path,
          resourceType,
          profile: profileUrl,
          messageParams: { element: path, expected: expectedTypes, actual: actualType },
        }));
      }
    }

    // Whitespace-only primitive check moved to
    // StructuralExecutor.validateWhitespaceOnlyPrimitives so it runs
    // in both full-validate and lightweight validateStructure paths.

    return issues;
  }

  /**
   * Check if value matches a FHIR type
   * 
   * Handles type codes from different type systems:
   * - FHIR primitives: 'string', 'integer', 'boolean', etc.
   * - FHIRPath types: 'http://hl7.org/fhirpath/System.String', etc.
   * - Complex types: 'CodeableConcept', 'Reference', etc.
   */
  private matchesType(value: unknown, typeCode: string): boolean {
    const normalizedType = normalizeFhirType(typeCode);
    const effectiveType = normalizedType || typeCode;

    if (isResolvedPrimitiveSidecarValue(value) && PRIMITIVE_TYPE_CODES.has(effectiveType)) {
      const primitiveSidecarType = getResolvedPrimitiveSidecarType(value);
      return primitiveSidecarType ? primitiveSidecarType === effectiveType : true;
    }

    if (isExtensionOnly(value) && !PRIMITIVE_TYPE_CODES.has(effectiveType)) {
      return true;
    }

    const primitiveMatch = matchesPrimitiveType(value, effectiveType);
    if (primitiveMatch !== null) {
      return primitiveMatch;
    }

    return matchesComplexType(value, effectiveType);
  }

}

function inferResourceTypeFromPath(path: string): string {
  return normalizeResourceType('Unknown', path);
}

function narrowTypesForConcreteChoicePath(types: ElementType[], path: string): ElementType[] {
  if (!types || types.length <= 1) return types;
  const lastSegment = path.split('.').pop()?.replace(/\[\d+\]$/, '');
  if (!lastSegment || lastSegment.endsWith('[x]')) return types;

  const matched = types
    .map(type => ({ type, suffix: choiceSuffixForType(type.code) }))
    .filter(({ suffix }) =>
      Boolean(suffix) && lastSegment.length > suffix!.length && lastSegment.endsWith(suffix!)
    )
    .sort((left, right) => right.suffix!.length - left.suffix!.length)[0]?.type;

  return matched ? [matched] : types;
}

function choiceSuffixForType(typeCode: string): string | null {
  const effectiveType = normalizeFhirType(typeCode) || typeCode;
  if (!effectiveType) return null;
  if (effectiveType === 'SimpleQuantity') return 'Quantity';
  return effectiveType.charAt(0).toUpperCase() + effectiveType.slice(1);
}
