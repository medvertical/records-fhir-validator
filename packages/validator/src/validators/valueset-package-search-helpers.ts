import { promises as fs, type Dirent } from 'node:fs';
import * as path from 'node:path';
import type { PackageResourceReadObserver } from './valueset-package-publication-context.js';
import { prepareDecodedCodeSystem } from './immutable-code-system-metadata.js';
import {
    isBetterPackageCandidate,
    isCanonicalAuthorityPackage,
    type PackageMatchCandidate,
} from './valueset-package-utils.js';
import { reportUnreadablePackageStore } from '../package/package-store-diagnostics.js';

// Accumulates the best fallback candidate across stores; exact requested
// versions never reach this — they short-circuit at the search site.
export class BestResourceMatch<T extends { version?: string; content?: unknown }> {
    private match: T | null = null;
    private candidate: PackageMatchCandidate | null = null;

    constructor(
        private readonly preferredFhirMajor?: string,
        private readonly canonical?: string,
    ) {}

    offer(parsed: T, packageName: string, storeRank: number): void {
        const candidate: PackageMatchCandidate = {
            packageName,
            isPreferredFhirMajor: packageMatchesMajor(packageName, this.preferredFhirMajor),
            isCanonicalAuthority: this.canonical
                ? isCanonicalAuthorityPackage(packageName, this.canonical)
                : false,
            storeRank,
            resourceVersion: parsed.version,
            ...(typeof parsed.content === 'string' ? { content: parsed.content } : {}),
        };
        if (isBetterPackageCandidate(candidate, this.candidate)) {
            this.match = parsed;
            this.candidate = candidate;
        }
    }

    get value(): T | null {
        return this.match;
    }
}

// readdir order is filesystem-dependent; sorted iteration keeps tie
// resolution between equally-ranked packages reproducible across machines.
export async function readPackageEntries(rootDir: string, onUnreadable?: () => void): Promise<Dirent[]> {
    try {
        const entries = await fs.readdir(rootDir, { withFileTypes: true });
        return entries.sort((left, right) =>
            left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
    } catch (error: unknown) {
        noteUnreadable(error, onUnreadable);
        reportUnreadablePackageStore('ValueSetPackageSearch', rootDir, error);
        return [];
    }
}

export async function readPackageResource<T>(filePath: string, onRead?: PackageResourceReadObserver): Promise<T | null> {
    try {
        const content = await fs.readFile(filePath, 'utf8');
        const parsed = prepareDecodedCodeSystem(JSON.parse(content)) as T;
        if (parsed && typeof parsed === 'object') await onRead?.(parsed, filePath, content);
        return parsed;
    } catch {
        return null;
    }
}

export function noteUnreadable(error: unknown, onUnreadable?: () => void): void {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') onUnreadable?.();
}

// Dirent.isDirectory()/isFile() are false for symlinks, which would make
// symlinked package stores (e.g. the bundled-profiles symlink chain)
// invisible — follow the link and classify its target instead.
export async function resolvesToDirectory(parentDir: string, entry: Dirent, onUnreadable?: () => void): Promise<boolean> {
    if (entry.isDirectory()) return true;
    if (!entry.isSymbolicLink()) return false;
    try {
        return (await fs.stat(path.join(parentDir, entry.name))).isDirectory();
    } catch (error) { noteUnreadable(error, onUnreadable); return false; }
}

export async function resolvesToFile(parentDir: string, entry: Dirent): Promise<boolean> {
    if (entry.isFile()) return true;
    if (!entry.isSymbolicLink()) return false;
    try {
        return (await fs.stat(path.join(parentDir, entry.name))).isFile();
    } catch { return false; }
}

export function isCanonicalMatch(resource: { url?: string }, canonical: string): boolean {
    return !!resource?.url && resource.url.split('|')[0] === canonical;
}

// FHIR core terminology diverges across major releases (e.g. R4
// encounter-status lacks R5's 'completed'), and a non-empty expansion is
// authoritative for required bindings. A cross-major stand-in would therefore
// turn valid codes into errors, whereas no candidate degrades the binding to
// 'unverified'. Same-major (minor/patch) mismatches remain acceptable
// fallbacks, as do candidates that carry no version to compare.
export function isSameMajorFallback(candidateVersion: string | undefined, requestedVersion: string | undefined): boolean {
    if (!requestedVersion || requestedVersion === '*' || !candidateVersion) return true;
    return candidateVersion.split('.')[0] === requestedVersion.split('.')[0];
}

export function packageMatchesMajor(packageName: string, preferredFhirMajor?: string): boolean {
    if (!preferredFhirMajor) return false;
    // Cache directory names carry a `#version` suffix, so a release-suffixed
    // package name (hl7.terminology.r4#6.5.0) never contains `.r4.` — the
    // marker must also be recognised at the end of the bare name.
    const bareName = packageName.toLowerCase().split('#')[0];
    const marker = `.r${preferredFhirMajor}`;
    return bareName.includes(`${marker}.`) ||
        bareName.endsWith(marker) ||
        bareName.includes(`r${preferredFhirMajor}.core`);
}
