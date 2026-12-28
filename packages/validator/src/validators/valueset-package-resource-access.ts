import { AsyncLocalStorage } from 'node:async_hooks';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveDefaultBundledProfilesPath } from '../core/sd-loader-bundled-path.js';
import { logger } from '../logger.js';
import { pinnedCanonicalSourceDir } from '../package/canonical-pin-context.js';
import { exampleFolderDeclarations, readExampleFolderResource } from '../package/package-artifact-policy.js';
import { getProfileSource, getProfileSourcePackageDirectories, type ProfileSourceContext } from '../persistence/index.js';
import { validationFailureMetadata } from '../utils/sensitive-logging-metadata.js';
import { TerminologySourceContexts, type TerminologySourceSnapshot } from './terminology-operation-cache.js';
import type { CanonicalDeclaration } from './valueset-package-canonical-index.js';
import { declarationsDeclaringCanonical, findResourceByCanonicalScan, findResourceInPackages, isCanonicalMatch, isSameMajorFallback, packageMatchesMajor, packagesDeclaringCanonical, prepareDecodedCodeSystem, ValueSetPackageIndexCache, ValueSetPackagePublicationContexts, type PackageResourceReadObserver } from './valueset-package-search.js';
import { comparePackageVersions, isBetterPackageCandidate, isCanonicalAuthorityPackage, type PackageMatchCandidate } from './valueset-types.js';

/**
 * Resolving a canonical from what the package indexes declare, rather than by
 * opening files to see what they hold.
 */

/**
 * Where the stores say this canonical lives, best candidate first, or null when
 * no index covers them. Ranking on the index rather than on parsed files is what
 * lets the caller open one file: `CodeSystem-v3-ActCode.json` was read eight
 * times, 1.45 MB each, only to compare its `url` and `version`.
 */
export async function rankedDeclarationsForCanonical(
    packageDirectories: string[],
    resourceType: string,
    canonical: string,
    preferredFhirMajor: string | undefined,
    requestedVersion: string | undefined,
): Promise<readonly RankedDeclaration[] | null> {
    const declarations = await declarationsDeclaringCanonical(
        packageDirectories, resourceType, canonical,
    );
    if (!declarations) return null;

    const ranked: RankedDeclaration[] = [];
    for (const [storeRank, rootDir] of packageDirectories.entries()) {
        for (const declaration of declarations) {
            // A version the index records but the request rules out cannot win,
            // and reading it would only confirm that.
            if (requestedVersion
                && declaration.version
                && declaration.version !== requestedVersion
                && !isSameMajorFallback(declaration.version, requestedVersion)) continue;
            const packagePath = await packageRoot(rootDir, declaration.packageName);
            if (packagePath) ranked.push({ declaration, storeRank, packagePath });
        }
    }
    const pinnedPackage = pinnedCanonicalSourceDir(canonical, requestedVersion);
    return ranked.sort((left, right) =>
        compareDeclarations(left, right, canonical, preferredFhirMajor, requestedVersion, pinnedPackage));
}

export type RankedDeclaration = {
    declaration: CanonicalDeclaration;
    storeRank: number;
    packagePath: string;
};

function compareDeclarations(
    left: RankedDeclaration,
    right: RankedDeclaration,
    canonical: string,
    preferredFhirMajor: string | undefined,
    requestedVersion: string | undefined,
    pinnedPackage: string | null,
): number {
    const exact = Number(right.declaration.version === requestedVersion)
        - Number(left.declaration.version === requestedVersion);
    if (requestedVersion && exact !== 0) return exact;
    // The package a dependency pin took the version from holds the copy the
    // IG was published against; others may ship stale content under it.
    const pinned = Number(right.declaration.packageName === pinnedPackage)
        - Number(left.declaration.packageName === pinnedPackage);
    if (pinned !== 0) return pinned;
    return isBetterPackageCandidate(
        candidateOf(left, canonical, preferredFhirMajor),
        candidateOf(right, canonical, preferredFhirMajor),
    ) ? -1 : 1;
}

function candidateOf(
    entry: RankedDeclaration,
    canonical: string,
    preferredFhirMajor: string | undefined,
): PackageMatchCandidate {
    return {
        packageName: entry.declaration.packageName,
        isPreferredFhirMajor: packageMatchesMajor(entry.declaration.packageName, preferredFhirMajor),
        isCanonicalAuthority: isCanonicalAuthorityPackage(entry.declaration.packageName, canonical),
        storeRank: entry.storeRank,
        resourceVersion: entry.declaration.version,
    };
}

// Both package layouts the index accepts: `<name>/package` and a bare `<name>`.
async function packageRoot(rootDir: string, packageName: string): Promise<string | null> {
    const base = path.join(rootDir, packageName);
    for (const candidate of [path.join(base, 'package'), base]) {
        try {
            if ((await fs.stat(candidate)).isDirectory()) return candidate;
        } catch { /* try the other layout */ }
    }
    return null;
}

/**
 * Reads the ranked candidates in order and returns the first that proves out.
 * Normally that is one file: the ranking already used the url and version the
 * index recorded, and the parse only confirms them.
 */
export async function readDeclaredResource<T extends DeclaredResource>(
    ranked: readonly RankedDeclaration[],
    canonical: string,
    requestedVersion?: string,
    onRead?: PackageResourceReadObserver,
): Promise<T | null> {
    let fallback: T | null = null;
    for (const entry of ranked) {
        const parsed = await readDeclaration<T>(entry, onRead);
        if (!parsed || !isCanonicalMatch(parsed, canonical)) continue;
        if (requestedVersion && parsed.version === requestedVersion) return parsed;
        if (!isSameMajorFallback(parsed.version, requestedVersion)) continue;
        if (!requestedVersion) return await newerContentCopy<T>(ranked, entry, parsed, canonical, onRead) ?? parsed;
        fallback ??= parsed;
    }
    return fallback;
}

type DeclaredResource = { url?: string; version?: string; content?: unknown };

async function readDeclaration<T>(entry: RankedDeclaration, onRead?: PackageResourceReadObserver): Promise<T | null> {
    try {
        const sourcePath = path.join(entry.packagePath, entry.declaration.filename);
        const content = await fs.readFile(sourcePath, 'utf8');
        const parsed = prepareDecodedCodeSystem(JSON.parse(content)) as T;
        if (parsed && typeof parsed === 'object') await onRead?.(parsed, sourcePath, content);
        return parsed;
    } catch {
        return null;
    }
}

/**
 * A CodeSystem that leaves its content out defers to a newer copy that carries
 * it, as in the reference validator, which resolves the newest version it has:
 * THO only names CDC Race & Ethnicity, US Core 3.1.1 ships it complete. The
 * canonical's own authority keeps the last word — THO withholds licensed v2
 * tables on purpose, and core's older complete copies must not undo that.
 */
async function newerContentCopy<T extends DeclaredResource>(
    ranked: readonly RankedDeclaration[],
    chosen: RankedDeclaration,
    stub: T,
    canonical: string,
    onRead?: PackageResourceReadObserver,
): Promise<T | null> {
    if (stub.content !== 'not-present') return null;
    if (isCanonicalAuthorityPackage(chosen.declaration.packageName, canonical)) return null;
    for (const entry of ranked) {
        if (entry === chosen || comparePackageVersions(entry.declaration.version, stub.version) <= 0) continue;
        const copy = await readDeclaration<T>(entry, onRead);
        if (copy && isCanonicalMatch(copy, canonical) && copy.content === 'complete') return copy;
    }
    return null;
}

interface CanonicalResource {
    url?: string;
    version?: string;
    resourceType?: string;
}

export class ValueSetPackageResourceAccess {
    private readonly lookupStatus = new AsyncLocalStorage<{ blocked: boolean }>();
    private readonly packageIndexCache = new ValueSetPackageIndexCache();
    private readonly publicationContexts = new ValueSetPackagePublicationContexts();
    private readonly explicitPackageDirectories: string[] | null;
    private sourceContexts = new TerminologySourceContexts();
    private defaultDirectoriesByRequest = new WeakMap<TerminologySourceSnapshot, { configuration: string; directories: readonly string[] }>();

    bindSourceContexts(contexts: TerminologySourceContexts): void { this.sourceContexts = contexts; }

    constructor(packageDirectories?: string[]) {
        this.explicitPackageDirectories = packageDirectories ? [...packageDirectories] : null;
    }

    /**
     * Explicit constructor directories are used verbatim (test isolation);
     * otherwise host stores declared via `setProfileSource` are searched
     * before the built-in defaults. Resolved lazily so a profile source
     * installed after loader construction still takes effect.
     */
    getPackageDirectories(): string[] {
        if (this.explicitPackageDirectories) return [...this.explicitPackageDirectories];
        const snapshot = this.sourceContexts.current();
        if (!snapshot) return resolveValueSetPackageDirectories();
        const configuration = packageDirectoryConfigurationKey();
        let defaults = this.defaultDirectoriesByRequest.get(snapshot);
        // Reuse optional-module discovery within a request, while observing live environment changes.
        if (defaults?.configuration !== configuration) {
            defaults = { configuration, directories: defaultPackageDirectories() };
            this.defaultDirectoriesByRequest.set(snapshot, defaults);
        }
        return Array.from(new Set([...(snapshot.packageDirectories ?? []), ...defaults.directories]));
    }

    /**
     * Bind lookups to the host's tenant package scope. Without an organization
     * the host tier stays off. Every changed source-selection field invalidates
     * misses recorded under the previous defaults.
     */
    setSourceContext(context: ProfileSourceContext | undefined): boolean {
        return this.sourceContexts.set(context);
    }

    getSourceContext(): ProfileSourceContext | undefined {
        const context = this.sourceContexts.context();
        return context ? { ...context } : undefined;
    }

    clear(): void {
        this.packageIndexCache.clear();
        this.defaultDirectoriesByRequest = new WeakMap();
    }

    async findResourceWithStatus<T extends CanonicalResource>(
        ...args: Parameters<ValueSetPackageResourceAccess['findResource']>
    ): Promise<{ resource: T | null; blocked: boolean }> {
        const status = { blocked: false };
        return this.lookupStatus.run(status, async () => ({ resource: await this.findResource<T>(...args), blocked: status.blocked }));
    }

    async findHostResourceWithStatus<T extends CanonicalResource>(
        canonical: string,
        resourceType: string,
        requestedVersion: string | undefined,
        preferredFhirMajor?: string,
    ): Promise<{ resource: T | null; blocked: boolean }> {
        const status = { blocked: false };
        return this.lookupStatus.run(status, async () => ({
            resource: await this.findInHostPackages<T>(canonical, resourceType, requestedVersion, preferredFhirMajor),
            blocked: status.blocked,
        }));
    }

    private markLookupBlocked(): void {
        const status = this.lookupStatus.getStore();
        if (status) status.blocked = true;
    }

    getPublicationContext(resource: object) {
        return this.publicationContexts.get(resource);
    }

    observePackageResourceRead(resource: object, sourcePath: string, content: string): Promise<void> {
        return this.publicationContexts.observe(resource, sourcePath, content);
    }

    async findInPackages<T extends CanonicalResource>(
        canonical: string,
        candidateFiles: string[],
        preferredFhirMajor?: string,
        requestedVersion?: string,
        candidatePackages?: ReadonlySet<string> | null,
    ): Promise<T | null> {
        return findResourceInPackages(
            this.getPackageDirectories(),
            canonical,
            candidateFiles,
            preferredFhirMajor,
            requestedVersion,
            candidatePackages,
            this.publicationContexts.observe,
        );
    }

    async findByCanonicalScan<T extends CanonicalResource>(
        canonical: string,
        filePrefix: string,
        preferredFhirMajor?: string,
        requestedVersion?: string,
    ): Promise<T | null> {
        return findResourceByCanonicalScan(
            this.getPackageDirectories(),
            canonical,
            filePrefix,
            preferredFhirMajor,
            requestedVersion,
            this.packageIndexCache,
            undefined,
            this.publicationContexts.observe,
        );
    }

    /**
     * Host packages, the ones the tenant installed, outrank the filesystem
     * stores the same way tenant profiles outrank bundled ones. An exact
     * version pin found in either tier outranks a same-major fallback from
     * the other, so a pinned lookup asks both before settling for a fallback.
     * `resourceType` doubles as the well-known filename prefix of the stores.
     */
    async findResource<T extends CanonicalResource>(
        canonical: string,
        candidateFiles: string[],
        resourceType: string,
        preferredFhirMajor?: string,
        requestedVersion?: string,
    ): Promise<T | null> {
        if (this.getSourceContext()?.terminologySnapshotSha256) {
            const snapshotResource = await this.findInHostPackages<T>(canonical, resourceType, requestedVersion, preferredFhirMajor);
            if (!snapshotResource) this.markLookupBlocked();
            return snapshotResource;
        }
        const hostExact = await this.findInHostPackages<T>(canonical, resourceType, requestedVersion, preferredFhirMajor);
        if (hostExact) return hostExact;

        const local = await this.findInLocalStores<T>(
            canonical, candidateFiles, resourceType, preferredFhirMajor, requestedVersion,
        );
        // A package declaration cannot establish the kind of its selected body.
        if (local && !isHostResource<T>(local, canonical, resourceType)) {
            this.markLookupBlocked();
            return null;
        }
        if (local && (!requestedVersion || local.version === requestedVersion)) return local;

        if (requestedVersion) {
            const hostFallback = await this.findInHostPackages<T>(canonical, resourceType, undefined, preferredFhirMajor);
            if (hostFallback && isSameMajorFallback(hostFallback.version, requestedVersion)) return hostFallback;
        }
        return local;
    }

    /**
     * Well-known-filename lookup with canonical-scan fallback. The scan also
     * runs when the filename path only produced a same-major fallback for a
     * pinned version: an exact pin present anywhere (e.g. under an
     * unconventional filename) outranks any fallback.
     */
    private async findInLocalStores<T extends CanonicalResource>(
        canonical: string,
        candidateFiles: string[],
        filePrefix: string,
        preferredFhirMajor?: string,
        requestedVersion?: string,
    ): Promise<T | null> {
        // One index lookup decides whether either search can find anything: a
        // canonical no package declares used to cost a pass over every package
        // in both of them, once for the well-known filenames and once for the
        // scan.
        const directories = this.getPackageDirectories();
        const candidatePackages = await packagesDeclaringCanonical(directories, filePrefix, canonical);
        if (candidatePackages && candidatePackages.size === 0) {
            return findInExampleFolders<T>(directories, filePrefix, canonical, requestedVersion, () => this.markLookupBlocked());
        }

        // When the index names the files, the best candidate is decided from it
        // and only that file is opened. Guessing well-known names instead read
        // the same 1.45 MB CodeSystem out of eight packages to compare its url.
        const declared = await rankedDeclarationsForCanonical(
            directories, filePrefix, canonical, preferredFhirMajor, requestedVersion,
        );
        if (declared) {
            const fromIndex = await readDeclaredResource<T>(declared, canonical, requestedVersion, this.publicationContexts.observe);
            if (fromIndex) return fromIndex;
            if (declared.length) this.markLookupBlocked();
        }

        const named = await this.findInPackages<T>(
            canonical, candidateFiles, preferredFhirMajor, requestedVersion, candidatePackages,
        );
        if (named && (!requestedVersion || named.version === requestedVersion)) return named;

        const scanned = await this.findByCanonicalScan<T>(
            canonical, filePrefix, preferredFhirMajor, requestedVersion,
        );
        if (!named) return scanned ?? findInExampleFolders<T>(directories, filePrefix, canonical, requestedVersion, () => this.markLookupBlocked());
        return scanned?.version === requestedVersion ? scanned : named;
    }

    private async findInHostPackages<T extends CanonicalResource>(
        canonical: string,
        resourceType: string,
        requestedVersion: string | undefined,
        preferredFhirMajor?: string,
    ): Promise<T | null> {
        const context = this.sourceContexts.context();
        const source = this.sourceContexts.current()?.source ?? getProfileSource();
        if (context?.organizationId === undefined || !source.findCanonicalResource) return null;
        try {
            const fhirVersion = preferredFhirMajor === '4' ? 'R4'
                : preferredFhirMajor === '5' ? 'R5' : preferredFhirMajor === '6' ? 'R6' : context.fhirVersion;
            const resource = await source.findCanonicalResource(
                canonical, resourceType, requestedVersion, { ...context, fhirVersion },
            );
            if (resource !== null && resource !== undefined && !isHostResource<T>(resource, canonical, resourceType))
                this.markLookupBlocked();
            return isHostResource<T>(resource, canonical, resourceType) ? resource : null;
        } catch (error) {
            this.markLookupBlocked();
            logger.debug('[ValueSetPackageResourceAccess] Host package lookup failed', {
                resourceType,
                ...validationFailureMetadata(error),
            });
            return null;
        }
    }
}

/**
 * Package stores terminology resources resolve from, in search order. Also
 * the store set dependency pinning consults for ValueSet/CodeSystem
 * canonicals — pins must observe exactly the stores the loader searches.
 */
export function resolveValueSetPackageDirectories(): string[] {
    return Array.from(new Set([
        ...getProfileSourcePackageDirectories(),
        ...defaultPackageDirectories(),
    ]));
}

// A host answer is trusted only when it identifies itself as the requested
// definition; a mismatched canonical would poison the loader caches.
function isHostResource<T extends CanonicalResource>(
    value: unknown,
    canonical: string,
    resourceType: string,
): value is T {
    if (!value || typeof value !== 'object') return false;
    const record = value as Record<string, unknown>;
    return record.resourceType === resourceType && record.url === canonical;
}

// Repo-relative defaults must not depend on process.cwd() — embedders (CLI,
// MCP, editors) frequently start elsewhere and would silently lose the
// bundled store. This module sits at packages/validator/{src,dist}/validators,
// so the monorepo root is four levels up in both layouts; outside the
// monorepo the resulting paths simply do not exist and are skipped.
const MONOREPO_ROOT = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '..', '..', '..', '..',
);

// Bundled/repo stores rank before the user package cache: their content is
// version-controlled and identical across machines, while ~/.fhir/packages
// holds whatever any tool happened to download. The cache stays last as a
// supplemental fallback so resolution never depends on local download history
// when a controlled copy exists.
function defaultPackageDirectories(): string[] {
    const configuredCachePath = process.env.FHIR_PACKAGE_CACHE_PATH;
    const bundledProfilesPath = resolveDefaultBundledProfilesPath();
    const directories = [
        path.join(MONOREPO_ROOT, 'server', 'data', 'fhir-packages'),
        path.join(MONOREPO_ROOT, 'packages', 'bundled-profiles', 'storage', 'profiles', 'bundled'),
        ...(bundledProfilesPath ? [bundledProfilesPath] : []),
        path.join(MONOREPO_ROOT, 'server', 'data', 'bundled-igs'),
        path.join(MONOREPO_ROOT, 'server', 'storage', 'profiles', 'bundled'),
        configuredCachePath
            ? path.resolve(expandHomePath(configuredCachePath))
            : path.join(os.homedir(), '.fhir', 'packages'),
    ];

    return Array.from(new Set(directories));
}

function packageDirectoryConfigurationKey(): string {
    const cachePath = process.env.FHIR_PACKAGE_CACHE_PATH;
    const cwd = cachePath && !path.isAbsolute(expandHomePath(cachePath)) ? process.cwd() : undefined;
    return JSON.stringify([cwd, cachePath, process.env.FHIR_BUNDLED_PROFILES_PATH,
        process.env.RECORDS_BUNDLED_PROFILES_PATH, process.env.HOME, process.env.USERPROFILE,
        process.env.HOMEDRIVE, process.env.HOMEPATH]);
}

function expandHomePath(pathValue: string): string {
    const homeDirectory = process.env.HOME || os.homedir() || '/tmp';
    if (pathValue.startsWith('$HOME/') || pathValue.startsWith('$HOME\\')) {
        return pathValue.replace('$HOME', homeDirectory);
    }
    if (pathValue.startsWith('${HOME}/') || pathValue.startsWith('${HOME}\\')) {
        return pathValue.replace('${HOME}', homeDirectory);
    }
    if (pathValue.startsWith('~/')) {
        return pathValue.replace('~', homeDirectory);
    }
    return pathValue;
}

/**
 * A CodeSystem or ValueSet that an installed package defines only among its
 * examples (CPG's `chf-codes`), for a canonical no package root declares.
 */
async function findInExampleFolders<T extends { url?: string; version?: string; resourceType?: string }>(
    directories: string[],
    resourceType: string,
    canonical: string,
    requestedVersion?: string,
    onUnusableDeclaration?: () => void,
): Promise<T | null> {
    const url = canonical.split('|')[0];
    let fallback: T | null = null;
    for (const declaration of await exampleFolderDeclarations(directories, resourceType, url)) {
        const resource = await readExampleFolderResource<T>(declaration.file);
        if (!resource || resource.url !== url || resource.resourceType !== resourceType) { onUnusableDeclaration?.(); continue; }
        if (!requestedVersion || resource.version === requestedVersion) return resource;
        if (isSameMajorFallback(resource.version, requestedVersion)) fallback ??= resource;
    }
    return fallback;
}

// Local expansions for small, spec-fixed required-binding ValueSets so they
// validate without a terminology server (gap P-3 step a).
//
// INVARIANT: only ValueSets whose code set is *identical across R4/R5* may
// live here — this map is not version-keyed, and the local expansion is
// authoritative for required bindings, so a version-divergent set (e.g.
// encounter-status, composition-status, quantity-comparator) would produce
// false positives on the versions it does not match. Every entry below is
// stable across R4 and R5.
export const KNOWN_VALUE_SET_EXPANSIONS: Record<string, string[]> = {
  'http://hl7.org/fhir/ValueSet/administrative-gender': [
    'http://hl7.org/fhir/administrative-gender|male',
    'http://hl7.org/fhir/administrative-gender|female',
    'http://hl7.org/fhir/administrative-gender|other',
    'http://hl7.org/fhir/administrative-gender|unknown',
    'male', 'female', 'other', 'unknown'
  ],

  'http://hl7.org/fhir/ValueSet/name-use': [
    'http://hl7.org/fhir/name-use|usual',
    'http://hl7.org/fhir/name-use|official',
    'http://hl7.org/fhir/name-use|temp',
    'http://hl7.org/fhir/name-use|nickname',
    'http://hl7.org/fhir/name-use|anonymous',
    'http://hl7.org/fhir/name-use|old',
    'http://hl7.org/fhir/name-use|maiden',
    'usual', 'official', 'temp', 'nickname', 'anonymous', 'old', 'maiden'
  ],

  'http://hl7.org/fhir/ValueSet/identifier-use': [
    'http://hl7.org/fhir/identifier-use|usual',
    'http://hl7.org/fhir/identifier-use|official',
    'http://hl7.org/fhir/identifier-use|temp',
    'http://hl7.org/fhir/identifier-use|secondary',
    'http://hl7.org/fhir/identifier-use|old',
    'usual', 'official', 'temp', 'secondary', 'old'
  ],

  'http://hl7.org/fhir/ValueSet/contact-point-system': [
    'http://hl7.org/fhir/contact-point-system|phone',
    'http://hl7.org/fhir/contact-point-system|fax',
    'http://hl7.org/fhir/contact-point-system|email',
    'http://hl7.org/fhir/contact-point-system|pager',
    'http://hl7.org/fhir/contact-point-system|url',
    'http://hl7.org/fhir/contact-point-system|sms',
    'http://hl7.org/fhir/contact-point-system|other',
    'phone', 'fax', 'email', 'pager', 'url', 'sms', 'other'
  ],

  'http://hl7.org/fhir/ValueSet/contact-point-use': [
    'http://hl7.org/fhir/contact-point-use|home',
    'http://hl7.org/fhir/contact-point-use|work',
    'http://hl7.org/fhir/contact-point-use|temp',
    'http://hl7.org/fhir/contact-point-use|old',
    'http://hl7.org/fhir/contact-point-use|mobile',
    'home', 'work', 'temp', 'old', 'mobile'
  ],

  'http://hl7.org/fhir/ValueSet/observation-status': [
    'http://hl7.org/fhir/observation-status|registered',
    'http://hl7.org/fhir/observation-status|preliminary',
    'http://hl7.org/fhir/observation-status|final',
    'http://hl7.org/fhir/observation-status|amended',
    'http://hl7.org/fhir/observation-status|corrected',
    'http://hl7.org/fhir/observation-status|cancelled',
    'http://hl7.org/fhir/observation-status|entered-in-error',
    'http://hl7.org/fhir/observation-status|unknown',
    'registered', 'preliminary', 'final', 'amended', 'corrected',
    'cancelled', 'entered-in-error', 'unknown'
  ],

  'http://hl7.org/fhir/ValueSet/address-use': [
    'http://hl7.org/fhir/address-use|home',
    'http://hl7.org/fhir/address-use|work',
    'http://hl7.org/fhir/address-use|temp',
    'http://hl7.org/fhir/address-use|old',
    'http://hl7.org/fhir/address-use|billing',
    'home', 'work', 'temp', 'old', 'billing'
  ],

  'http://hl7.org/fhir/ValueSet/address-type': [
    'http://hl7.org/fhir/address-type|postal',
    'http://hl7.org/fhir/address-type|physical',
    'http://hl7.org/fhir/address-type|both',
    'postal', 'physical', 'both'
  ],

  'http://hl7.org/fhir/ValueSet/publication-status': [
    'http://hl7.org/fhir/publication-status|draft',
    'http://hl7.org/fhir/publication-status|active',
    'http://hl7.org/fhir/publication-status|retired',
    'http://hl7.org/fhir/publication-status|unknown',
    'draft', 'active', 'retired', 'unknown'
  ],

  'http://hl7.org/fhir/ValueSet/request-status': [
    'http://hl7.org/fhir/request-status|draft',
    'http://hl7.org/fhir/request-status|active',
    'http://hl7.org/fhir/request-status|on-hold',
    'http://hl7.org/fhir/request-status|revoked',
    'http://hl7.org/fhir/request-status|completed',
    'http://hl7.org/fhir/request-status|entered-in-error',
    'http://hl7.org/fhir/request-status|unknown',
    'draft', 'active', 'on-hold', 'revoked', 'completed', 'entered-in-error', 'unknown'
  ],

  'http://hl7.org/fhir/ValueSet/request-intent': [
    'http://hl7.org/fhir/request-intent|proposal',
    'http://hl7.org/fhir/request-intent|plan',
    'http://hl7.org/fhir/request-intent|directive',
    'http://hl7.org/fhir/request-intent|order',
    'http://hl7.org/fhir/request-intent|original-order',
    'http://hl7.org/fhir/request-intent|reflex-order',
    'http://hl7.org/fhir/request-intent|filler-order',
    'http://hl7.org/fhir/request-intent|instance-order',
    'http://hl7.org/fhir/request-intent|option',
    'proposal', 'plan', 'directive', 'order', 'original-order',
    'reflex-order', 'filler-order', 'instance-order', 'option'
  ],

  'http://hl7.org/fhir/ValueSet/request-priority': [
    'http://hl7.org/fhir/request-priority|routine',
    'http://hl7.org/fhir/request-priority|urgent',
    'http://hl7.org/fhir/request-priority|asap',
    'http://hl7.org/fhir/request-priority|stat',
    'routine', 'urgent', 'asap', 'stat'
  ],

  'http://hl7.org/fhir/ValueSet/event-status': [
    'http://hl7.org/fhir/event-status|preparation',
    'http://hl7.org/fhir/event-status|in-progress',
    'http://hl7.org/fhir/event-status|not-done',
    'http://hl7.org/fhir/event-status|on-hold',
    'http://hl7.org/fhir/event-status|stopped',
    'http://hl7.org/fhir/event-status|completed',
    'http://hl7.org/fhir/event-status|entered-in-error',
    'http://hl7.org/fhir/event-status|unknown',
    'preparation', 'in-progress', 'not-done', 'on-hold', 'stopped',
    'completed', 'entered-in-error', 'unknown'
  ],

  'http://hl7.org/fhir/ValueSet/narrative-status': [
    'http://hl7.org/fhir/narrative-status|generated',
    'http://hl7.org/fhir/narrative-status|extensions',
    'http://hl7.org/fhir/narrative-status|additional',
    'http://hl7.org/fhir/narrative-status|empty',
    'generated', 'extensions', 'additional', 'empty'
  ],

  'http://hl7.org/fhir/ValueSet/link-type': [
    'http://hl7.org/fhir/link-type|replaced-by',
    'http://hl7.org/fhir/link-type|replaces',
    'http://hl7.org/fhir/link-type|refer',
    'http://hl7.org/fhir/link-type|seealso',
    'replaced-by', 'replaces', 'refer', 'seealso'
  ],

  'http://hl7.org/fhir/ValueSet/days-of-week': [
    'http://hl7.org/fhir/days-of-week|mon',
    'http://hl7.org/fhir/days-of-week|tue',
    'http://hl7.org/fhir/days-of-week|wed',
    'http://hl7.org/fhir/days-of-week|thu',
    'http://hl7.org/fhir/days-of-week|fri',
    'http://hl7.org/fhir/days-of-week|sat',
    'http://hl7.org/fhir/days-of-week|sun',
    'mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'
  ],

  'http://hl7.org/fhir/ValueSet/list-status': [
    'http://hl7.org/fhir/list-status|current',
    'http://hl7.org/fhir/list-status|retired',
    'http://hl7.org/fhir/list-status|entered-in-error',
    'current', 'retired', 'entered-in-error'
  ],

  'http://hl7.org/fhir/ValueSet/document-reference-status': [
    'http://hl7.org/fhir/document-reference-status|current',
    'http://hl7.org/fhir/document-reference-status|superseded',
    'http://hl7.org/fhir/document-reference-status|entered-in-error',
    'current', 'superseded', 'entered-in-error'
  ],

  'http://hl7.org/fhir/ValueSet/allergyintolerance-clinical': [
    'http://terminology.hl7.org/CodeSystem/allergyintolerance-clinical|active',
    'http://terminology.hl7.org/CodeSystem/allergyintolerance-clinical|inactive',
    'http://terminology.hl7.org/CodeSystem/allergyintolerance-clinical|resolved',
    'active', 'inactive', 'resolved'
  ]
};

export function getKnownValueSetExpansion(baseUrl: string, fhirVersion?: string): string[] | undefined {
  if (fhirVersion === 'R6') return undefined;
  return Object.hasOwn(KNOWN_VALUE_SET_EXPANSIONS, baseUrl)
    ? KNOWN_VALUE_SET_EXPANSIONS[baseUrl]
    : undefined;
}
