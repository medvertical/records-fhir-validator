import { createHash } from 'node:crypto';
import { promises as fs, type Dirent } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { BoundedLruCache } from '../cache/bounded-lru-cache.js';
import { isGlobalUserFhirPackagesDir, readRegularFileNoFollow, resolveDedicatedIndexCachePath, scanPackageUnifiedSync, writeAtomicJsonFileNoFollow } from '../core/sd-loader-persistent-index.js';
import { logger } from '../logger.js';
import { pinnedCanonicalSourceDir } from '../package/canonical-pin-context.js';
import { exampleFolderDeclarations, readExampleFolderResource } from '../package/package-artifact-policy.js';
import { readStablePackageFile } from '../package/package-profile-patterns.js';
import type { ProfileSourceContext } from '../persistence/index.js';
import { captureValidationDependency } from '../validation-dependency-snapshot.js';
import { providerLookupKey, resolveLocalTerminologyAuthority, scopedProviderSnapshot, type CodeSystemLookup, type LocalTerminologyAuthority } from './built-in-terminology-provider.js';
import { normalizeKnownCodeSystemCanonical } from './code-system-validation-evidence.js';
import { attachInstalledSupplements, clearCodeSystemSupplementCache } from './codesystem-supplement-lookup.js';
import { isCodeSystemForRequestedRelease, majorFhirVersion } from './terminology-api-client.js';
import { ValueSetCache } from './valueset-cache.js';
import { collectCodesFromValueSet, collectComposeSystems, collectIncludeConceptFilters, collectUnenumerableSystemIncludes, extractCodesFromCodeSystem, withParentValueSet, withValueSetClosurePin, type ValueSetConceptFilter } from './valueset-package-expansion.js';
import { ValueSetPackageResourceAccess } from './valueset-package-resource-access.js';
import { isCanonicalMatch, isSameMajorFallback, packageMatchesMajor, prepareDecodedCodeSystem, type PackageResourceReadObserver } from './valueset-package-search.js';
import { comparePackageVersions, isBetterPackageCandidate, isCanonicalAuthorityPackage, preferredMajorFor, versionedCacheKey, type CodeSystem, type FhirVersion, type PackageMatchCandidate, type ValueSet } from './valueset-types.js';

const MAX_INCOMPLETE_CHECK_DEPTH = 20;
const FAST_TERM_INDEX_VERSION = 1;
const FAST_TERM_INDEX_FILENAME = '.records-terminology-index-v1.json';
const MAX_FAST_TERM_INDEX_BYTES = 64 * 1024 * 1024;
const MAX_TERM_RESOURCE_BYTES = 32 * 1024 * 1024;
const TERM_MANIFEST_RACY_WINDOW_MS = 1_000;

interface FastTermDeclaration {
    packageName: string;
    packagePath: string;
    filename: string;
    version?: string;
}

interface FastTermManifestStamp {
    name: string;
    hash: string | null;
    mtimeNs?: string;
    size?: number;
}

interface FastStoreIndex {
    rootSignature: string;
    byCanonical: Map<string, FastTermDeclaration[]>;
    opaquePackages: Set<string>;
}

type PersistedFastStoreIndex = {
    version: number;
    generatedAt: number;
    root: string;
    manifests: FastTermManifestStamp[];
    packages: Array<[string, string]>;
    canonicals: Record<string, Array<[number, string, string?]>>;
    opaquePackages: string[];
};

const fastStoreIndexCache = new BoundedLruCache<string, { signature: string; promise: Promise<FastStoreIndex | null> }>(64);

/** Clear process-wide fast terminology store indexes (used on cache reset / tests). */
export function clearFastTerminologyStoreIndex(): void {
    fastStoreIndexCache.clear();
}

function isTemporaryDir(dirPath: string): boolean {
    const tmpRoot = path.resolve(os.tmpdir());
    const resolved = path.resolve(dirPath);
    return resolved === tmpRoot || resolved.startsWith(`${tmpRoot}${path.sep}`);
}

async function listStorePackageDirs(rootDir: string): Promise<Dirent[] | null> {
    try {
        const entries = await fs.readdir(rootDir, { withFileTypes: true });
        return entries
            .filter(entry => !entry.name.startsWith('.') && (entry.isDirectory() || entry.isSymbolicLink()))
            .sort((a, b) => a.name.localeCompare(b.name));
    } catch {
        return null;
    }
}

async function computeStoreDirectorySignature(rootDir: string, entries: readonly Dirent[]): Promise<string | null> {
    const parts: string[] = [];
    for (let offset = 0; offset < entries.length; offset += 64) {
        const chunk = entries.slice(offset, offset + 64);
        const stats = await Promise.all(chunk.map(async entry => {
            const base = path.join(rootDir, entry.name);
            try {
                const nested = await fs.stat(path.join(base, 'package'), { bigint: true });
                if (nested.isDirectory()) return `${entry.name}:p:${nested.mtimeNs}:${nested.ino}`;
            } catch { /* fall back to flat package directory */ }
            try {
                const st = await fs.stat(base, { bigint: true });
                return st.isDirectory() ? `${entry.name}:b:${st.mtimeNs}:${st.ino}` : null;
            } catch {
                return null;
            }
        }));
        for (const item of stats) {
            if (item) parts.push(item);
        }
    }
    return parts.join('|');
}

async function resolvePackageContentDir(rootDir: string, packageName: string): Promise<string | null> {
    const base = path.join(rootDir, packageName);
    for (const candidate of [path.join(base, 'package'), base]) {
        try {
            if ((await fs.stat(candidate)).isDirectory()) return candidate;
        } catch { /* try next layout */ }
    }
    return null;
}

async function readManifestStamp(
    rootDir: string,
    packageName: string,
    expected?: FastTermManifestStamp,
    nowMs = Date.now(),
): Promise<FastTermManifestStamp | undefined> {
    const base = path.join(rootDir, packageName);
    for (const candidate of [path.join(base, 'package', 'package.json'), path.join(base, 'package.json')]) {
        try {
            const stats = await fs.stat(candidate, { bigint: true });
            if (!stats.isFile()) continue;
            const mtimeNs = stats.mtimeNs.toString();
            const size = Number(stats.size);
            if (
                expected
                && expected.hash !== null
                && expected.mtimeNs === mtimeNs
                && expected.size === size
                && nowMs - Number(stats.mtimeMs) > TERM_MANIFEST_RACY_WINDOW_MS
            ) {
                return { name: packageName, hash: expected.hash, mtimeNs, size };
            }
            const bytes = await fs.readFile(candidate);
            return {
                name: packageName,
                hash: createHash('sha256').update(bytes).digest('hex'),
                mtimeNs,
                size,
            };
        } catch { /* try next layout */ }
    }
    // Omit nested-version parent dirs (e.g. `de.basisprofil.r4/1.5.4`) that hold
    // neither a `package/` subdir nor direct `.json` resources; keep `null` for
    // incomplete packages that do have content without a manifest.
    try {
        if ((await fs.stat(path.join(base, 'package'))).isDirectory()) return { name: packageName, hash: null };
    } catch { /* no package/ subdir */ }
    try {
        const direct = await fs.readdir(base);
        return direct.some(file => file.endsWith('.json')) ? { name: packageName, hash: null } : undefined;
    } catch {
        return { name: packageName, hash: null };
    }
}

async function collectStoreManifestStamps(
    rootDir: string,
    entries: readonly Dirent[],
    expectedByName?: ReadonlyMap<string, FastTermManifestStamp>,
): Promise<FastTermManifestStamp[]> {
    const out: FastTermManifestStamp[] = [];
    const nowMs = Date.now();
    for (let offset = 0; offset < entries.length; offset += 32) {
        const chunk = entries.slice(offset, offset + 32);
        const stamps = await Promise.all(
            chunk.map(entry => readManifestStamp(rootDir, entry.name, expectedByName?.get(entry.name), nowMs)),
        );
        for (const stamp of stamps) {
            if (stamp !== undefined) out.push(stamp);
        }
    }
    return out;
}

function manifestsMatch(stored: readonly FastTermManifestStamp[], current: readonly FastTermManifestStamp[]): boolean {
    if (stored.length !== current.length) return false;
    for (let i = 0; i < current.length; i++) {
        if (stored[i]?.name !== current[i].name || stored[i]?.hash !== current[i].hash) return false;
        if (stored[i].hash === null && current[i].hash === null) return false;
    }
    return true;
}

function fastTerminologyCachePaths(resolvedRoot: string): { readPaths: string[]; writePath: string | null } {
    const dedicated = resolveDedicatedIndexCachePath('terminology-store-index', resolvedRoot);
    const inStore = path.join(resolvedRoot, FAST_TERM_INDEX_FILENAME);
    const readPaths = dedicated ? [dedicated, inStore] : [inStore];
    let writePath: string | null = null;
    if (dedicated) {
        writePath = dedicated;
    } else if (
        process.env.RECORDS_PERSIST_TERMINOLOGY_INDEX === 'true'
        && !isGlobalUserFhirPackagesDir(resolvedRoot)
        && !isTemporaryDir(resolvedRoot)
    ) {
        writePath = inStore;
    }
    return { readPaths, writePath };
}

function isValidManifestStamp(value: unknown): value is FastTermManifestStamp {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const m = value as Record<string, unknown>;
    if (typeof m.name !== 'string' || m.name.length === 0) return false;
    if (m.hash !== null && (typeof m.hash !== 'string' || !/^[a-f0-9]{64}$/.test(m.hash))) return false;
    if (m.mtimeNs !== undefined && (typeof m.mtimeNs !== 'string' || !/^\d+$/.test(m.mtimeNs))) return false;
    if (m.size !== undefined && (typeof m.size !== 'number' || !Number.isSafeInteger(m.size) || m.size < 0)) return false;
    return true;
}

async function resolveVerifiedPersistedPackages(
    resolvedRoot: string,
    entries: readonly Dirent[],
    rawPackages: readonly unknown[],
): Promise<Array<[string, string] | null>> {
    const entryByName = new Map(entries.map(e => [e.name, e]));
    const realRoot = await fs.realpath(resolvedRoot).catch(() => null);
    if (!realRoot) return rawPackages.map(() => null);
    const realRootPrefix = `${realRoot}${path.sep}`;
    return Promise.all(rawPackages.map(async raw => {
        if (!Array.isArray(raw) || typeof raw[0] !== 'string' || typeof raw[1] !== 'string') return null;
        const [pkgName, storedPath] = raw;
        const dirEntry = entryByName.get(pkgName);
        if (!dirEntry) return null;
        const expectedNested = path.join(resolvedRoot, pkgName, 'package');
        const expectedFlat = path.join(resolvedRoot, pkgName);
        const candidatePath = path.resolve(storedPath);
        if (candidatePath !== expectedNested && candidatePath !== expectedFlat) return null;
        try {
            const realPkg = await fs.realpath(candidatePath);
            if (!dirEntry.isSymbolicLink() && realPkg !== realRoot && !realPkg.startsWith(realRootPrefix)) return null;
            return [pkgName, candidatePath] as [string, string];
        } catch {
            return null;
        }
    }));
}

async function loadPersistedFastStoreIndex(
    resolvedRoot: string,
    entries: readonly Dirent[],
    rootSignature: string,
    readPaths: readonly string[],
): Promise<FastStoreIndex | null> {
    for (const indexPath of readPaths) {
        try {
            const raw = await readRegularFileNoFollow(indexPath, MAX_FAST_TERM_INDEX_BYTES);
            if (!raw) continue;
            const parsed = JSON.parse(raw.toString('utf8')) as Partial<PersistedFastStoreIndex>;
            if (
                parsed?.version !== FAST_TERM_INDEX_VERSION
                || parsed.root !== resolvedRoot
                || !Array.isArray(parsed.manifests) || !parsed.manifests.every(isValidManifestStamp)
                || !Array.isArray(parsed.packages)
                || !parsed.canonicals || typeof parsed.canonicals !== 'object' || Array.isArray(parsed.canonicals)
                || !Array.isArray(parsed.opaquePackages)
                || !parsed.opaquePackages.every((p): p is string => typeof p === 'string' && p.length > 0)
            ) continue;
            const expectedByName = new Map(parsed.manifests.map(m => [m.name, m]));
            const currentManifests = await collectStoreManifestStamps(resolvedRoot, entries, expectedByName);
            if (!manifestsMatch(parsed.manifests, currentManifests)) continue;
            const verifiedPackages = await resolveVerifiedPersistedPackages(resolvedRoot, entries, parsed.packages);

            const byCanonical = new Map<string, FastTermDeclaration[]>();
            for (const [key, rows] of Object.entries(parsed.canonicals)) {
                if (!Array.isArray(rows)) continue;
                const list: FastTermDeclaration[] = [];
                for (const row of rows) {
                    if (!Array.isArray(row) || typeof row[0] !== 'number' || typeof row[1] !== 'string') continue;
                    const filename = row[1];
                    if (!filename || filename === '.' || filename === '..' || filename.includes('/') || filename.includes('\\') || filename.includes('\0')) continue;
                    const pkgTuple = verifiedPackages[row[0]];
                    if (!pkgTuple) continue;
                    list.push({
                        packageName: pkgTuple[0],
                        packagePath: pkgTuple[1],
                        filename,
                        ...(typeof row[2] === 'string' && row[2] ? { version: row[2] } : {}),
                    });
                }
                if (list.length > 0) byCanonical.set(key, list);
            }
            return { rootSignature, byCanonical, opaquePackages: new Set(parsed.opaquePackages) };
        } catch { /* unreadable or corrupt persisted index falls back to fresh build */ }
    }
    return null;
}

async function savePersistedFastStoreIndex(
    writePath: string,
    resolvedRoot: string,
    entries: readonly Dirent[],
    built: FastStoreIndex,
): Promise<void> {
    try {
        const manifests = await collectStoreManifestStamps(resolvedRoot, entries);
        const packages: Array<[string, string]> = [];
        const packageIndices = new Map<string, number>();
        const canonicals: Record<string, Array<[number, string, string?]>> = Object.create(null) as Record<string, Array<[number, string, string?]>>;
        for (const [key, list] of built.byCanonical.entries()) {
            canonicals[key] = list.map(decl => {
                const pkgKey = `${decl.packageName}\0${decl.packagePath}`;
                let idx = packageIndices.get(pkgKey);
                if (idx === undefined) {
                    idx = packages.push([decl.packageName, decl.packagePath]) - 1;
                    packageIndices.set(pkgKey, idx);
                }
                return decl.version ? [idx, decl.filename, decl.version] : [idx, decl.filename];
            });
        }
        const payload: PersistedFastStoreIndex = {
            version: FAST_TERM_INDEX_VERSION,
            generatedAt: Date.now(),
            root: resolvedRoot,
            manifests,
            packages,
            canonicals,
            opaquePackages: [...built.opaquePackages].sort(),
        };
        await writeAtomicJsonFileNoFollow(writePath, JSON.stringify(payload));
    } catch { /* best-effort persistence */ }
}

async function getFastStoreIndex(rootDir: string): Promise<FastStoreIndex | null> {
    const resolvedRoot = path.resolve(rootDir);
    const entries = await listStorePackageDirs(resolvedRoot);
    if (!entries || entries.length === 0) {
        return { rootSignature: '', byCanonical: new Map(), opaquePackages: new Set() };
    }
    const signature = await computeStoreDirectorySignature(resolvedRoot, entries);
    if (signature === null) return null;

    const existing = fastStoreIndexCache.get(resolvedRoot);
    if (existing?.signature === signature) {
        return existing.promise;
    }

    const promise = (async (): Promise<FastStoreIndex | null> => {
        const { readPaths, writePath } = fastTerminologyCachePaths(resolvedRoot);
        const persisted = await loadPersistedFastStoreIndex(resolvedRoot, entries, signature, readPaths);
        if (persisted) return persisted;

        const byCanonical = new Map<string, FastTermDeclaration[]>();
        const opaquePackages = new Set<string>();
        for (let i = 0; i < entries.length; i++) {
            const entry = entries[i];
            const packagePath = await resolvePackageContentDir(resolvedRoot, entry.name);
            if (!packagePath) continue;
            const catalog = scanPackageUnifiedSync(packagePath);
            if (i > 0 && i % 16 === 0) await new Promise<void>(resolve => setImmediate(resolve));
            if (!catalog || catalog.terminology === null) {
                opaquePackages.add(entry.name);
                continue;
            }
            for (const item of catalog.terminology) {
                const decl: FastTermDeclaration = {
                    packageName: entry.name,
                    packagePath,
                    filename: item.filename,
                    ...(item.version ? { version: item.version } : {}),
                };
                const list = byCanonical.get(item.key);
                if (list) list.push(decl);
                else byCanonical.set(item.key, [decl]);
            }
        }
        const built: FastStoreIndex = { rootSignature: signature, byCanonical, opaquePackages };
        if (writePath && byCanonical.size > 0) {
            await savePersistedFastStoreIndex(writePath, resolvedRoot, entries, built);
        }
        return built;
    })().catch(() => null);

    fastStoreIndexCache.set(resolvedRoot, { signature, promise });
    return promise;
}

interface RankedFastDeclaration {
    declaration: FastTermDeclaration;
    storeRank: number;
}

function rankFastDeclarations(
    declarations: RankedFastDeclaration[],
    canonical: string,
    preferredFhirMajor: string | undefined,
    requestedVersion: string | undefined,
): RankedFastDeclaration[] {
    const pinnedPackage = pinnedCanonicalSourceDir(canonical, requestedVersion);
    const candidateOf = (entry: RankedFastDeclaration): PackageMatchCandidate => ({
        packageName: entry.declaration.packageName,
        isPreferredFhirMajor: packageMatchesMajor(entry.declaration.packageName, preferredFhirMajor),
        isCanonicalAuthority: isCanonicalAuthorityPackage(entry.declaration.packageName, canonical),
        storeRank: entry.storeRank,
        resourceVersion: entry.declaration.version,
    });
    return declarations.sort((left, right) => {
        const exact = Number(right.declaration.version === requestedVersion)
            - Number(left.declaration.version === requestedVersion);
        if (requestedVersion && exact !== 0) return exact;
        const pinned = Number(right.declaration.packageName === pinnedPackage)
            - Number(left.declaration.packageName === pinnedPackage);
        if (pinned !== 0) return pinned;
        const leftCandidate = candidateOf(left);
        const rightCandidate = candidateOf(right);
        if (isBetterPackageCandidate(leftCandidate, rightCandidate)) return -1;
        if (isBetterPackageCandidate(rightCandidate, leftCandidate)) return 1;
        if (left.storeRank !== right.storeRank) return left.storeRank - right.storeRank;
        const byPkg = left.declaration.packageName.localeCompare(right.declaration.packageName);
        return byPkg !== 0 ? byPkg : left.declaration.filename.localeCompare(right.declaration.filename);
    });
}

async function readFastDeclarationFile<T>(
    entry: RankedFastDeclaration,
    onRead?: PackageResourceReadObserver,
): Promise<T | null> {
    try {
        const read = await readStablePackageFile(
            entry.declaration.packagePath,
            entry.declaration.filename,
            MAX_TERM_RESOURCE_BYTES,
        );
        if (read.status !== 'read') return null;
        const content = read.bytes.toString('utf8');
        const parsed = prepareDecodedCodeSystem(JSON.parse(content)) as T;
        const sourcePath = path.join(entry.declaration.packagePath, entry.declaration.filename);
        if (parsed && typeof parsed === 'object') await onRead?.(parsed, sourcePath, content);
        return parsed;
    } catch {
        return null;
    }
}

export interface IncompleteExpansionCheckOptions {
    valueSet: ValueSet | null | undefined;
    fhirVersion?: FhirVersion;
    loadValueSetResource: (valueSetUrl: string, fhirVersion?: FhirVersion) => Promise<ValueSet | null>;
    countAssembledCodes: (valueSet: ValueSet) => Promise<number>;
}

function valueSetVisitKey(valueSet: ValueSet): string | null {
    if (!valueSet.url) return null;
    return valueSet.version ? `${valueSet.url}|${valueSet.version}` : valueSet.url;
}

/**
 * Determine whether a ValueSet's local expansion or compose imports are
 * incomplete, either because a stored expansion declares more codes than local
 * assembly produced or because an unexpanded compose imports an unavailable or
 * incomplete ValueSet.
 */
export async function hasIncompleteComposeOrExpansion(
    options: IncompleteExpansionCheckOptions,
): Promise<boolean> {
    const visited = new Set<string>();

    const inspect = async (valueSet: ValueSet | null | undefined, depth: number): Promise<boolean> => {
        if (!valueSet || depth > MAX_INCOMPLETE_CHECK_DEPTH) return false;
        const key = valueSetVisitKey(valueSet);
        if (key) {
            if (visited.has(key)) return false;
            visited.add(key);
        }

        const total = valueSet.expansion?.total;
        if (typeof total === 'number') {
            const assembled = await options.countAssembledCodes(valueSet);
            if (assembled < total) return true;
        }

        const hasStoredContains = Array.isArray(valueSet.expansion?.contains) && valueSet.expansion.contains.length > 0;
        for (const include of valueSet.compose?.include ?? []) {
            for (const nestedRef of include.valueSet ?? []) {
                const nested = await withParentValueSet(valueSet, () =>
                    options.loadValueSetResource(nestedRef, options.fhirVersion),
                );
                if (!nested) {
                    if (!hasStoredContains) return true;
                    continue;
                }
                if (await inspect(nested, depth + 1)) return true;
            }
        }
        return false;
    };

    return inspect(options.valueSet, 0);
}

export type { ValueSetConceptFilter };

function candidateResourceFilenames(prefix: 'CodeSystem' | 'ValueSet', canonical: string): string[] | null {
    const rawSegment = canonical.split('/').pop();
    if (!rawSegment) return null;
    const stripped = rawSegment.startsWith('urn:oid:')
        ? rawSegment.slice('urn:oid:'.length)
        : rawSegment;
    if (!stripped) return null;
    return stripped !== rawSegment
        ? [`${prefix}-${stripped}.json`, `${stripped}.json`, `${prefix}-${rawSegment}.json`, `${rawSegment}.json`]
        : [`${prefix}-${rawSegment}.json`, `${rawSegment}.json`];
}

export class ValueSetPackageLoader {
    private missingCodeSystemKeys = new BoundedLruCache<string, boolean>(5_000);
    private pendingCodeSystemLoads = new Map<string, Promise<CodeSystemLookup>>();
    private extractedValueSetCodes = new BoundedLruCache<string, { valueSet: ValueSet; codes: readonly string[] }>(5_000);
    private readonly observeResourceRead: PackageResourceReadObserver;

    constructor(
        private cache: ValueSetCache = new ValueSetCache(),
        private readonly packageResources = new ValueSetPackageResourceAccess(),
    ) {
        this.packageResources.bindSourceContexts?.(cache.sourceContexts);
        this.observeResourceRead = (resource, sourcePath, content) =>
            this.packageResources.observePackageResourceRead?.(resource, sourcePath, content);
    }

    getPackageDirectories(): string[] {
        return this.packageResources.getPackageDirectories();
    }

    async loadCodeSystemForValueSet(valueSet: ValueSet | undefined, system: string,
        fhirVersion?: FhirVersion, requestedVersion?: string): Promise<CodeSystem | null> {
        return this.cache.sourceContexts.run(fhirVersion, async () => {
            const preferredMajor = await this.preferredFhirMajor(fhirVersion, valueSet);
            return withValueSetClosurePin(this.packageResources, valueSet, system.split('|')[0], fhirVersion, requestedVersion,
                version => this.loadCodeSystem(system, preferredMajor, version));
        });
    }

    async loadLocalTerminologyAuthority(system: string, fhirVersion?: FhirVersion,
        requestedVersion?: string, valueSet?: ValueSet): Promise<LocalTerminologyAuthority | null> {
        return this.cache.sourceContexts.run(fhirVersion, async () => {
            const preferredMajor = await this.preferredFhirMajor(fhirVersion, valueSet);
            return withValueSetClosurePin(this.packageResources, valueSet, system.split('|')[0], fhirVersion, requestedVersion,
                version => resolveLocalTerminologyAuthority(this.cache, system, fhirVersion, version, preferredMajor,
                    (canonical, v) => this.loadCodeSystemOutcome(canonical, preferredMajor, v)));
        });
    }

    providerSnapshotForContext(authority: LocalTerminologyAuthority | null, fhirVersion?: FhirVersion) {
        return this.cache.sourceContexts.run(fhirVersion, () => scopedProviderSnapshot(authority, this.cache.contextKey(providerLookupKey)));
    }

    contextCacheKey(key: string): string { return this.cache.contextKey(key); }

    /** Clear loader-local negative/single-flight state after packages change. */
    clearLookupState(): void {
        this.packageResources.clear();
        this.missingCodeSystemKeys.clear();
        this.pendingCodeSystemLoads.clear();
        this.extractedValueSetCodes.clear();
        clearFastTerminologyStoreIndex();
        clearCodeSystemSupplementCache();
    }

    /**
     * Bind defaults for subsequent requests; active asynchronous snapshots
     * keep their source. A changed selection discards loader-local misses.
     */
    setSourceContext(context: ProfileSourceContext | undefined): boolean {
        const changed = this.packageResources.setSourceContext(context);
        if (changed) this.clearLookupState();
        return changed;
    }

    /** Whether lookups currently include the host tenant's installed packages. */
    hasHostPackageScope(): boolean {
        return this.packageResources.getSourceContext()?.organizationId !== undefined;
    }

    private contextFhirVersion(fhirVersion?: FhirVersion): FhirVersion | undefined {
        return fhirVersion ?? this.packageResources.getSourceContext()?.fhirVersion;
    }

    private async preferredFhirMajor(fhirVersion?: FhirVersion, valueSet?: ValueSet): Promise<string | undefined> {
        const contextVersion = this.contextFhirVersion(fhirVersion);
        const sourceVersion = contextVersion ?? (valueSet
            ? (await this.packageResources.getPublicationContext(valueSet))?.fhirVersion
            : undefined);
        return preferredMajorFor(sourceVersion);
    }

    private canUseFastLocalIndex(): boolean {
        if (!(this.packageResources instanceof ValueSetPackageResourceAccess)) return false;
        if (
            this.packageResources.findResource !== ValueSetPackageResourceAccess.prototype.findResource
            || this.packageResources.findResourceWithStatus !== ValueSetPackageResourceAccess.prototype.findResourceWithStatus
        ) {
            return false;
        }
        const ctx = this.packageResources.getSourceContext();
        if (ctx?.terminologySnapshotSha256) return false;
        return true;
    }

    private async findResourceFast<T extends { url?: string; version?: string; resourceType?: string; content?: unknown }>(
        canonical: string,
        candidateFiles: string[],
        resourceType: 'ValueSet' | 'CodeSystem',
        preferredFhirMajor?: string,
        requestedVersion?: string,
    ): Promise<{ resource: T | null; blocked: boolean }> {
        if (!this.canUseFastLocalIndex()) {
            return this.packageResources.findResourceWithStatus
                ? this.packageResources.findResourceWithStatus<T>(
                    canonical, candidateFiles, resourceType, preferredFhirMajor, requestedVersion,
                )
                : {
                    resource: await this.packageResources.findResource<T>(
                        canonical, candidateFiles, resourceType, preferredFhirMajor, requestedVersion,
                    ),
                    blocked: false,
                };
        }

        const directories = this.packageResources.getPackageDirectories();
        if (directories.length === 0) {
            return this.packageResources.findResourceWithStatus<T>(
                canonical, candidateFiles, resourceType, preferredFhirMajor, requestedVersion,
            );
        }
        const hostExact = await this.packageResources.findHostResourceWithStatus<T>(
            canonical, resourceType, requestedVersion, preferredFhirMajor,
        );
        if (hostExact.resource) return { resource: hostExact.resource, blocked: false };
        const hostBlocked = hostExact.blocked;
        const storeIndexes = await Promise.all(directories.map(dir => getFastStoreIndex(dir)));
        if (storeIndexes.some(idx => !idx || idx.opaquePackages.size > 0)) {
            const fallbackRes = await this.packageResources.findResourceWithStatus<T>(
                canonical, candidateFiles, resourceType, preferredFhirMajor, requestedVersion,
            );
            return { resource: fallbackRes.resource, blocked: hostBlocked || fallbackRes.blocked };
        }

        const key = `${resourceType}|${canonical.split('|')[0]}`;
        const candidates: RankedFastDeclaration[] = [];
        for (const [storeRank, storeIndex] of storeIndexes.entries()) {
            const declared = storeIndex!.byCanonical.get(key);
            if (!declared) continue;
            for (const declaration of declared) {
                if (
                    requestedVersion
                    && declaration.version
                    && declaration.version !== requestedVersion
                    && !isSameMajorFallback(declaration.version, requestedVersion)
                ) continue;
                candidates.push({ declaration, storeRank });
            }
        }

        const resolveHostFallback = async (local: T | null, localBlocked: boolean): Promise<{ resource: T | null; blocked: boolean }> => {
            if (local && (!requestedVersion || local.version === requestedVersion)) {
                return { resource: local, blocked: false };
            }
            if (requestedVersion) {
                const hostFallback = await this.packageResources.findHostResourceWithStatus<T>(
                    canonical, resourceType, undefined, preferredFhirMajor,
                );
                if (hostFallback.resource && isSameMajorFallback(hostFallback.resource.version, requestedVersion)) {
                    return { resource: hostFallback.resource, blocked: false };
                }
                return { resource: local, blocked: local ? false : (hostBlocked || hostFallback.blocked || localBlocked) };
            }
            return { resource: local, blocked: local ? false : (hostBlocked || localBlocked) };
        };

        if (candidates.length === 0) {
            const ex = await this.findInExamplesFast<T>(directories, resourceType, canonical, requestedVersion);
            return resolveHostFallback(ex.resource, ex.blocked);
        }

        const ranked = rankFastDeclarations(candidates, canonical, preferredFhirMajor, requestedVersion);
        let fallback: T | null = null;
        let blocked = false;
        for (const entry of ranked) {
            const parsed = await readFastDeclarationFile<T>(entry, this.observeResourceRead);
            if (!parsed || !isCanonicalMatch(parsed, canonical)) {
                blocked = true;
                continue;
            }
            if (parsed.resourceType !== resourceType) {
                if (!requestedVersion || parsed.version === requestedVersion || isSameMajorFallback(parsed.version, requestedVersion)) {
                    return { resource: null, blocked: true };
                }
                blocked = true;
                continue;
            }
            if (requestedVersion && parsed.version === requestedVersion) {
                return { resource: parsed, blocked: false };
            }
            if (!isSameMajorFallback(parsed.version, requestedVersion)) continue;
            if (!requestedVersion) {
                const upgraded = await this.findNewerCompleteCopy<T>(ranked, entry, parsed, canonical);
                return { resource: upgraded ?? parsed, blocked: false };
            }
            fallback ??= parsed;
        }
        return resolveHostFallback(fallback, blocked);
    }

    private async findNewerCompleteCopy<T extends { url?: string; version?: string; resourceType?: string; content?: unknown }>(
        ranked: readonly RankedFastDeclaration[],
        chosen: RankedFastDeclaration,
        stub: T,
        canonical: string,
    ): Promise<T | null> {
        if (stub.content !== 'not-present') return null;
        if (isCanonicalAuthorityPackage(chosen.declaration.packageName, canonical)) return null;
        for (const entry of ranked) {
            if (entry === chosen || comparePackageVersions(entry.declaration.version, stub.version) <= 0) continue;
            const copy = await readFastDeclarationFile<T>(entry, this.observeResourceRead);
            if (copy && isCanonicalMatch(copy, canonical) && copy.content === 'complete') return copy;
        }
        return null;
    }

    private async findInExamplesFast<T extends { url?: string; version?: string; resourceType?: string }>(
        directories: string[],
        resourceType: string,
        canonical: string,
        requestedVersion?: string,
    ): Promise<{ resource: T | null; blocked: boolean }> {
        const url = canonical.split('|')[0];
        let fallback: T | null = null;
        let blocked = false;
        for (const declaration of await exampleFolderDeclarations(directories, resourceType, url)) {
            const resource = await readExampleFolderResource<T>(declaration.file);
            if (!resource || resource.url !== url || resource.resourceType !== resourceType) {
                blocked = true;
                continue;
            }
            if (!requestedVersion || resource.version === requestedVersion) return { resource, blocked: false };
            if (isSameMajorFallback(resource.version, requestedVersion)) fallback ??= resource;
        }
        return { resource: fallback, blocked: fallback ? false : blocked };
    }

    async loadValueSet(valueSetUrl: string, fhirVersion?: FhirVersion): Promise<string[] | null> {
        return this.cache.sourceContexts.run(fhirVersion, () => captureValidationDependency('terminology', 'loadValueSet', [valueSetUrl, fhirVersion, this.cache.contextKey('')], async () => {
            const parts = valueSetUrl.split('|');
            const canonical = parts[0];
            const requestedVersion = parts[1];
            const cacheKey = versionedCacheKey(canonical, requestedVersion, this.contextFhirVersion(fhirVersion));
            if (this.cache.hasValueSetFile(cacheKey)) {
                const cached = this.cache.getValueSetFile(cacheKey);
                return cached ? await this.extractAndMemoizeCodes(cacheKey, cached, fhirVersion) : null;
            }
            const candidateFiles = candidateResourceFilenames('ValueSet', canonical);
            if (!candidateFiles) { this.cache.setValueSetFile(cacheKey, null); return null; }
            const preferredMajor = await this.preferredFhirMajor(fhirVersion);
            const { resource: bestMatch } = await this.findResourceFast<ValueSet>(
                canonical, candidateFiles, 'ValueSet', preferredMajor, requestedVersion,
            );
            if (bestMatch) {
                this.cache.setValueSetFile(cacheKey, bestMatch);
                return await this.extractAndMemoizeCodes(cacheKey, bestMatch, fhirVersion);
            }
            this.cache.setValueSetFile(cacheKey, null);
            return null;
        }));
    }

    private extractedCodesKey(cacheKey: string, valueSet: ValueSet): string {
        const baseKey = this.cache.contextKey(cacheKey);
        const aliased: string[] = [];
        for (const entry of [...(valueSet.compose?.include ?? []), ...(valueSet.compose?.exclude ?? [])]) {
            const system = entry.system?.split('|')[0];
            if (!system) continue;
            const normalized = normalizeKnownCodeSystemCanonical(system);
            if (normalized !== system) aliased.push(`${system}=>${normalized}`);
        }
        return aliased.length > 0 ? `${baseKey}|aliases:${aliased.join(',')}` : baseKey;
    }

    private async extractAndMemoizeCodes(cacheKey: string, valueSet: ValueSet, fhirVersion?: FhirVersion): Promise<string[]> {
        const memoKey = this.extractedCodesKey(cacheKey, valueSet);
        const memoized = this.extractedValueSetCodes.get(memoKey);
        if (memoized && memoized.valueSet === valueSet) return [...memoized.codes];
        const codes = await this.extractCodesFromValueSet(valueSet, fhirVersion);
        this.extractedValueSetCodes.set(memoKey, { valueSet, codes: Object.freeze([...codes]) });
        return codes;
    }

    /**
     * Return include filters from a ValueSet definition. This lets callers
     * distinguish a complete local expansion from a partial one where a
     * CodeSystem filter needs terminology-server evaluation.
     */
    async getIncludeConceptFilters(valueSetUrl: string, fhirVersion?: FhirVersion): Promise<ValueSetConceptFilter[]> {
        return this.cache.sourceContexts.run(fhirVersion, async () => {
        const valueSet = await this.loadValueSetResource(valueSetUrl, fhirVersion);
        if (!valueSet) return [];

        return withParentValueSet(valueSet, async () =>
            collectIncludeConceptFilters(valueSet, this, new Set(), 0, await this.preferredFhirMajor(fhirVersion, valueSet)));
        });
    }

    /**
     * Return systems the ValueSet includes whole-system whose CodeSystem the
     * local package stores cannot enumerate (absent, wrong pinned version, or
     * non-complete content). The local expansion is provably incomplete for
     * those systems, so a membership miss against them is not authoritative.
     */
    async getUnenumerableSystemIncludes(valueSetUrl: string, fhirVersion?: FhirVersion): Promise<string[]> {
        return this.cache.sourceContexts.run(fhirVersion, async () => {
        const valueSet = await this.loadValueSetResource(valueSetUrl, fhirVersion);
        if (!valueSet) return [];

        return withParentValueSet(valueSet, async () =>
            collectUnenumerableSystemIncludes(valueSet, this, new Set(), 0, await this.preferredFhirMajor(fhirVersion, valueSet)));
        });
    }

    /**
     * Whether the ValueSet's stored expansion or compose imports leave its
     * local code set incomplete (declared total exceeds local assembly, or
     * unexpanded compose imports reference an unavailable/incomplete ValueSet).
     */
    async hasIncompleteExpansion(valueSetUrl: string, fhirVersion?: FhirVersion): Promise<boolean> {
        return this.cache.sourceContexts.run(fhirVersion, async () => {
        const valueSet = await this.loadValueSetResource(valueSetUrl, fhirVersion);
        return hasIncompleteComposeOrExpansion({
            valueSet,
            fhirVersion,
            loadValueSetResource: (url, version) => this.loadValueSetResource(url, version),
            countAssembledCodes: async vs =>
                new Set((await this.extractCodesFromValueSet(vs, fhirVersion)).filter(code => code.includes('|'))).size,
        });
        });
    }

    /**
     * Return the code systems the ValueSet's compose can draw codes from, or
     * null when the local packages cannot tell.
     */
    async getComposeSystems(valueSetUrl: string, fhirVersion?: FhirVersion): Promise<string[] | null> {
        return this.cache.sourceContexts.run(fhirVersion, async () => {
        const valueSet = await this.loadValueSetResource(valueSetUrl, fhirVersion);
        if (!valueSet) return null;

        const systems = await withParentValueSet(valueSet, async () =>
            collectComposeSystems(valueSet, this, new Set(), 0, await this.preferredFhirMajor(fhirVersion, valueSet)));
        return systems ? Array.from(systems) : null;
        });
    }

    async loadCodeSystem(
        systemUrl: string,
        preferredFhirMajor?: string,
        requestedVersion?: string,
    ): Promise<CodeSystem | null> {
        return (await this.loadCodeSystemOutcome(systemUrl, preferredFhirMajor, requestedVersion)).codeSystem;
    }

    /** Keeps failed definition selection distinct from a successful scoped miss. */
    async loadCodeSystemOutcome(systemUrl: string, preferredFhirMajor?: string, requestedVersion?: string): Promise<CodeSystemLookup> {
        const effectiveVersion = this.contextFhirVersion(majorFhirVersion(preferredFhirMajor));
        return withValueSetClosurePin(this.packageResources, undefined, systemUrl.split('|')[0], effectiveVersion, requestedVersion,
            resolvedVersion => this.loadCodeSystemOutcomeScoped(systemUrl, preferredFhirMajor, resolvedVersion));
    }

    private async loadCodeSystemOutcomeScoped(systemUrl: string, preferredFhirMajor?: string, requestedVersion?: string): Promise<CodeSystemLookup> {
        return this.cache.sourceContexts.run(majorFhirVersion(preferredFhirMajor), () => captureValidationDependency('terminology', 'loadCodeSystem', [systemUrl, preferredFhirMajor, requestedVersion, this.cache.contextKey('')], async () => {
            const cacheKey = versionedCacheKey(systemUrl, requestedVersion,
                this.contextFhirVersion(majorFhirVersion(preferredFhirMajor)));
            if (this.cache.hasCodeSystemFile(cacheKey)) {
                const cached = this.cache.getCodeSystemFile(cacheKey);
                if (cached) return { codeSystem: cached, blocked: false };
                // A null in the shared cache may predate this loader and a package
                // install. Only trust misses observed by this loader; cache resets
                // explicitly clear this local set.
                const blocked = this.missingCodeSystemKeys.get(this.cache.contextKey(cacheKey));
                if (blocked !== undefined) return { codeSystem: null, blocked };
            }
            const pending = this.pendingCodeSystemLoads.get(this.cache.contextKey(cacheKey));
            if (pending) return pending;

            const load = this.loadCodeSystemUncached(systemUrl, cacheKey, preferredFhirMajor, requestedVersion);
            this.pendingCodeSystemLoads.set(this.cache.contextKey(cacheKey), load);
            try {
                return await load;
            } finally {
                if (this.pendingCodeSystemLoads.get(this.cache.contextKey(cacheKey)) === load)
                    this.pendingCodeSystemLoads.delete(this.cache.contextKey(cacheKey));
            }
        }));
    }

    private async loadCodeSystemUncached(
        systemUrl: string,
        cacheKey: string,
        preferredFhirMajor?: string,
        requestedVersion?: string,
    ): Promise<CodeSystemLookup> {
        const requestedCanonical = systemUrl.split('|')[0];
        const canonical = normalizeKnownCodeSystemCanonical(requestedCanonical);
        const candidateFiles = candidateResourceFilenames('CodeSystem', canonical);
        if (!candidateFiles) {
            this.cache.setCodeSystemFile(cacheKey, null);
            this.missingCodeSystemKeys.set(this.cache.contextKey(cacheKey), false);
            return { codeSystem: null, blocked: false };
        }
        const outcome = await this.findResourceFast<CodeSystem>(
            canonical, candidateFiles, 'CodeSystem', preferredFhirMajor, requestedVersion,
        );
        const found = outcome.resource;
        const bestMatch = found && isCodeSystemForRequestedRelease(canonical, found, preferredFhirMajor, requestedVersion)
            ? found
            : null;
        if (bestMatch) {
            await attachInstalledSupplements(bestMatch, this.packageResources.getPackageDirectories());
            this.missingCodeSystemKeys.delete(this.cache.contextKey(cacheKey));
            this.cache.setCodeSystemFile(cacheKey, bestMatch);
            this.cache.setCodeSystem(cacheKey, bestMatch);
            if (requestedVersion) {
                const versionedCanonicalKey = versionedCacheKey(canonical, requestedVersion, this.contextFhirVersion(majorFhirVersion(preferredFhirMajor)));
                this.cache.setCodeSystemFile(versionedCanonicalKey, bestMatch);
                this.cache.setCodeSystem(versionedCanonicalKey, bestMatch);
                return { codeSystem: bestMatch, blocked: false };
            }
            this.cache.setCodeSystemFile(requestedCanonical, bestMatch);
            this.cache.setCodeSystem(requestedCanonical, bestMatch);
            this.cache.setCodeSystemFile(canonical, bestMatch);
            this.cache.setCodeSystem(canonical, bestMatch);
            return { codeSystem: bestMatch, blocked: false };
        }
        this.cache.setCodeSystemFile(cacheKey, null);
        this.missingCodeSystemKeys.set(this.cache.contextKey(cacheKey), outcome.blocked || Boolean(found));
        return { codeSystem: null, blocked: outcome.blocked || Boolean(found) };
    }

    /** Extract codes from a ValueSet (expansion, compose include/exclude, filters, nested ValueSets). */
    async extractCodesFromValueSet(valueSet: ValueSet, fhirVersion?: FhirVersion): Promise<string[]> {
        return this.cache.sourceContexts.run(fhirVersion, () => withParentValueSet(valueSet, async () => {
            const codes = await collectCodesFromValueSet(valueSet, this, new Set<string>(), 0, await this.preferredFhirMajor(fhirVersion, valueSet));
            logger.debug(`[ValueSetPackageLoader] extractCodesFromValueSet returning ${codes.length} codes`);
            return codes;
        }));
    }

    async loadValueSetResource(valueSetUrl: string, fhirVersion?: FhirVersion): Promise<ValueSet | null> {
        const [canonical, requestedVersion] = valueSetUrl.split('|');
        return withValueSetClosurePin(this.packageResources, undefined, canonical, this.contextFhirVersion(fhirVersion), requestedVersion,
            resolvedVersion => this.loadValueSetResourceScoped(canonical, resolvedVersion, fhirVersion));
    }

    private async loadValueSetResourceScoped(canonical: string, requestedVersion: string | undefined, fhirVersion?: FhirVersion): Promise<ValueSet | null> {
        return this.cache.sourceContexts.run(fhirVersion, () => captureValidationDependency('terminology', 'loadValueSetResource', [requestedVersion ? `${canonical}|${requestedVersion}` : canonical, fhirVersion, this.cache.contextKey('')], async () => {
            const cacheKey = versionedCacheKey(canonical, requestedVersion, this.contextFhirVersion(fhirVersion));
            if (this.cache.hasValueSetFile(cacheKey)) return this.cache.getValueSetFile(cacheKey) ?? null;
            const candidateFiles = candidateResourceFilenames('ValueSet', canonical);
            if (!candidateFiles) { this.cache.setValueSetFile(cacheKey, null); return null; }
            const preferredMajor = await this.preferredFhirMajor(fhirVersion);
            const { resource: result } = await this.findResourceFast<ValueSet>(
                canonical, candidateFiles, 'ValueSet', preferredMajor, requestedVersion,
            );
            this.cache.setValueSetFile(cacheKey, result ?? null);
            return result;
        }));
    }

    /** Extract all codes from a CodeSystem (supplements contribute no new codes). */
    extractCodesFromCodeSystem(codeSystem: CodeSystem): string[] {
        return extractCodesFromCodeSystem(codeSystem);
    }
}
