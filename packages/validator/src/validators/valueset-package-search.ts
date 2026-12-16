import type { PackageResourceReadObserver } from './valueset-package-publication-context.js';
import { prepareDecodedCodeSystem } from './immutable-code-system-metadata.js';
import { promises as fs, type Dirent } from 'fs';
import * as path from 'path';
import {
    ExactVersionMatch,
    isCanonicalAuthorityPackage,
} from './valueset-package-utils.js';
import { BoundedLruCache } from '../cache/bounded-lru-cache.js';
import { PackageCanonicalIndex, type CanonicalDeclaration } from './valueset-package-canonical-index.js';
import { reportUnreadablePackageStore } from '../package/package-store-diagnostics.js';
import { pinnedCanonicalSourceDir } from '../package/canonical-pin-scope.js';
import {
    BestResourceMatch,
    isCanonicalMatch,
    isSameMajorFallback,
    packageMatchesMajor,
    readPackageEntries,
    readPackageResource,
    resolvesToDirectory,
    resolvesToFile,
} from './valueset-package-search-helpers.js';

export { isCanonicalMatch, isSameMajorFallback, packageMatchesMajor } from './valueset-package-search-helpers.js';

interface PackageIndexFile {
    filename?: string;
    resourceType?: string;
    url?: string;
    version?: string;
}

interface PackageIndex {
    files?: PackageIndexFile[];
}

type CachedPackageIndex = { signature: string; files: PackageIndexFile[] | Promise<PackageIndexFile[] | null> };

const MAX_PACKAGE_INDEX_BYTES = 8 * 1024 * 1024;

/** One index per process: the stores it covers are process-wide. */
const sharedCanonicalIndex = new PackageCanonicalIndex();

/** Test seam and the hook for a store that changed under a running process. */
export function clearPackageCanonicalIndex(): void {
    sharedCanonicalIndex.clear();
}

/**
 * The packages that may hold this canonical, or null when no index covers
 * the stores. An empty set means no package declares it — both lookup paths
 * can then be skipped outright instead of opening files in all of them.
 */
/**
 * Where each package says the canonical lives, or null when no index covers the
 * stores. Same contract as `packagesDeclaringCanonical`, one level finer.
 */
export function declarationsDeclaringCanonical(
    packageDirectories: string[],
    resourceType: string,
    canonical: string,
): Promise<readonly CanonicalDeclaration[] | null> {
    return sharedCanonicalIndex.declarationsFor(packageDirectories, resourceType, canonical);
}

export function knownDeclarationsDeclaringCanonical(
    packageDirectories: string[],
    resourceType: string,
    canonical: string,
): Promise<readonly CanonicalDeclaration[] | null> {
    return sharedCanonicalIndex.knownDeclarationsFor(packageDirectories, resourceType, canonical);
}

export function packagesDeclaringCanonical(
    packageDirectories: string[],
    resourceType: string,
    canonical: string,
): Promise<ReadonlySet<string> | null> {
    return sharedCanonicalIndex.packagesFor(packageDirectories, resourceType, canonical);
}

export class ValueSetPackageIndexCache {
    private readonly entries = new BoundedLruCache<string, CachedPackageIndex>(512);

    constructor(readonly options: { byResourceType?: boolean } = {}) {}

    get(packagePath: string): CachedPackageIndex | undefined {
        return this.entries.get(packagePath);
    }

    set(packagePath: string, entry: CachedPackageIndex): void {
        this.entries.set(packagePath, entry);
    }

    clear(): void {
        this.entries.clear();
    }
}

interface NamedPackage {
    name: string;
    directory: string;
    storeRank: number;
}

// Preserve the store and package tie-break order used by the live lookup.
async function* namedPackages(
    roots: string[],
    candidates?: ReadonlySet<string> | null,
    onUnreadable?: () => void,
): AsyncGenerator<NamedPackage> {
    for (const [storeRank, root] of roots.entries()) {
        for (const entry of await readPackageEntries(root, onUnreadable)) {
            if (candidates && !candidates.has(entry.name)) continue;
            if (await resolvesToDirectory(root, entry, onUnreadable)) {
                yield { name: entry.name, directory: path.join(root, entry.name, 'package'), storeRank };
            }
        }
    }
}

/** Single-file lookups within one fixed package inventory, listed once. */
export async function fixedPackageFileLookup<T extends { url?: string; version?: string }>(
    roots: string[],
    major: string,
) {
    const packages: NamedPackage[] = [];
    let complete = true;
    for await (const pkg of namedPackages(roots, undefined, () => { complete = false; })) packages.push(pkg);

    return async (canonical: string, filename: string, version?: string): Promise<T | null> => {
        // A store that could not be listed may be readable on the next lookup.
        if (!complete) return findResourceInPackages<T>(roots, canonical, [filename], major, version);
        const read = (candidates: NamedPackage[]) =>
            readNamedPackages<T>(candidates, canonical, [filename], major, version);
        // As the live lookup ranks them: for an unversioned lookup the authority's
        // own packages first, those for this FHIR major ahead; then the rest in store order.
        const isAuthority = (pkg: NamedPackage) => !version && isCanonicalAuthorityPackage(pkg.name, canonical);
        const authorities = packages.filter(isAuthority);
        if (authorities.length) {
            const preferred = (pkg: NamedPackage) => packageMatchesMajor(pkg.name, major);
            const hit = await read(authorities.filter(preferred))
                ?? await read(authorities.filter(pkg => !preferred(pkg)));
            if (hit) return hit;
        }
        return read(packages.filter(pkg => !isAuthority(pkg)));
    };
}

export async function findResourceInPackages<T extends { url?: string; version?: string }>(
    packageDirectories: string[],
    canonical: string,
    candidateFiles: string[],
    preferredFhirMajor?: string,
    requestedVersion?: string,
    candidatePackages?: ReadonlySet<string> | null,
    onRead?: PackageResourceReadObserver,
): Promise<T | null> {
    const packages = namedPackages(packageDirectories, candidatePackages);
    return readNamedPackages<T>(packages, canonical, candidateFiles, preferredFhirMajor, requestedVersion, onRead);
}

async function readNamedPackages<T extends { url?: string; version?: string }>(
    packages: Iterable<NamedPackage> | AsyncIterable<NamedPackage>,
    canonical: string,
    candidateFiles: string[],
    preferredFhirMajor?: string,
    requestedVersion?: string,
    onRead?: PackageResourceReadObserver,
): Promise<T | null> {
    const best = new BestResourceMatch<T>(preferredFhirMajor, canonical);
    const exact = new ExactVersionMatch<T>(pinnedCanonicalSourceDir(canonical, requestedVersion));

    for await (const { name, directory, storeRank } of packages) {
        for (const fileName of candidateFiles) {
            const filePath = path.join(directory, fileName);
            try {
                const content = await fs.readFile(filePath, 'utf8');
                const parsed = prepareDecodedCodeSystem(JSON.parse(content)) as T;
                await onRead?.(parsed, filePath, content);
                if (!isCanonicalMatch(parsed, canonical)) continue;
                if (requestedVersion && parsed.version === requestedVersion) {
                    if (exact.settles(parsed, name)) return parsed;
                    break;
                }
                if (!isSameMajorFallback(parsed.version, requestedVersion)) break;

                best.offer(parsed, name, storeRank);
                break;
            } catch { /* keep searching */ }
        }
    }

    return exact.value ?? best.value;
}

export async function findResourceByCanonicalScan<T extends { url?: string; version?: string }>(
    packageDirectories: string[],
    canonical: string,
    filePrefix: string,
    preferredFhirMajor?: string,
    requestedVersion?: string,
    indexCache: ValueSetPackageIndexCache = new ValueSetPackageIndexCache(),
    canonicalIndex: PackageCanonicalIndex = sharedCanonicalIndex,
    onRead?: PackageResourceReadObserver,
): Promise<T | null> {
    const best = new BestResourceMatch<T>(preferredFhirMajor, canonical);
    const exact = new ExactVersionMatch<T>(pinnedCanonicalSourceDir(canonical, requestedVersion));
    // Names the packages that declare this canonical, so a canonical no store
    // holds costs one index lookup instead of a pass over every package. Null
    // means no index could be built and the search proceeds as it always did.
    const candidatePackages = await canonicalIndex.packagesFor(
        packageDirectories,
        filePrefix,
        canonical,
    );

    for (const [storeRank, rootDir] of packageDirectories.entries()) {
        for (const entry of await readPackageEntries(rootDir)) {
            if (candidatePackages && !candidatePackages.has(entry.name)) continue;
            if (!(await resolvesToDirectory(rootDir, entry))) continue;

            const packagePath = path.join(rootDir, entry.name, 'package');
            const indexedFiles = await findIndexedCanonicalFiles(
                packagePath,
                canonical,
                filePrefix,
                indexCache,
            );
            if (indexedFiles) {
                for (const fileEntry of indexedFiles) {
                    const parsed = await readPackageResource<T>(path.join(packagePath, fileEntry.filename!), onRead);
                    if (!parsed || !isCanonicalMatch(parsed, canonical)) continue;
                    if (requestedVersion && parsed.version === requestedVersion) {
                        if (exact.settles(parsed, entry.name)) return parsed;
                        continue;
                    }
                    if (!isSameMajorFallback(parsed.version, requestedVersion)) continue;

                    best.offer(parsed, entry.name, storeRank);
                }
                continue;
            }

            let packageFiles: Dirent[];
            try {
                packageFiles = await fs.readdir(packagePath, { withFileTypes: true });
            } catch (error) {
                // Skipping silently makes a package that cannot be read look
                // like one that holds nothing, and the canonical then resolves
                // from a lower-ranked store or not at all.
                reportUnreadablePackageStore('ValueSetPackageScan', packagePath, error);
                continue;
            }

            for (const fileEntry of packageFiles) {
                if (!(await resolvesToFile(packagePath, fileEntry))) continue;
                if (!fileEntry.name.startsWith(filePrefix) || !fileEntry.name.endsWith('.json')) continue;

                try {
                    const filePath = path.join(packagePath, fileEntry.name);
                    const content = await fs.readFile(filePath, 'utf8');
                    const parsed = prepareDecodedCodeSystem(JSON.parse(content)) as T;
                    await onRead?.(parsed, filePath, content);
                    if (!isCanonicalMatch(parsed, canonical)) continue;
                    if (requestedVersion && parsed.version === requestedVersion) {
                        if (exact.settles(parsed, entry.name)) return parsed;
                        continue;
                    }
                    if (!isSameMajorFallback(parsed.version, requestedVersion)) continue;

                    best.offer(parsed, entry.name, storeRank);
                } catch { /* keep searching */ }
            }
        }
    }

    return exact.value ?? best.value;
}

async function findIndexedCanonicalFiles(
    packagePath: string,
    canonical: string,
    resourceType: string,
    indexCache: ValueSetPackageIndexCache,
): Promise<PackageIndexFile[] | null> {
    const files = await readPackageIndex(packagePath, indexCache, resourceType);
    if (!files) return null;

    return files.filter(file =>
        file.filename &&
        file.resourceType === resourceType &&
        file.url?.split('|')[0] === canonical
    );
}

async function readPackageIndex(
    packagePath: string,
    indexCache: ValueSetPackageIndexCache,
    resourceType: string,
): Promise<PackageIndexFile[] | null> {
    const key = indexCache.options.byResourceType ? JSON.stringify([packagePath, resourceType]) : packagePath;
    const indexPath = path.join(packagePath, '.index.json');
    let signature: string;
    try {
        const stats = await fs.stat(indexPath, { bigint: true });
        if (!stats.isFile() || stats.size > BigInt(MAX_PACKAGE_INDEX_BYTES)) return null;
        signature = `${stats.dev}:${stats.ino}:${stats.mtimeNs}:${stats.ctimeNs}:${stats.size}`;
    } catch {
        return null;
    }

    const cached = indexCache.get(key);
    if (cached?.signature === signature) return cached.files;

    const promise = fs.readFile(indexPath, 'utf8')
        .then(content => {
            const parsed = JSON.parse(content) as PackageIndex;
            if (!Array.isArray(parsed.files)) return null;
            return indexCache.options.byResourceType
                ? parsed.files.filter(file => file?.resourceType === resourceType || file == null)
                : parsed.files;
        })
        .catch(() => null);
    // A failed read can be transient even when the file's stat signature is unchanged.
    if (indexCache.options.byResourceType) {
        const files = await promise;
        if (files) indexCache.set(key, { signature, files });
        return files;
    }
    indexCache.set(key, { signature, files: promise });
    return await promise;
}
