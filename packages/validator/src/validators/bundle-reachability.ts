import type { ValidationIssue } from '@records-fhir/validation-types';
import { createValidationIssue } from '../issues/index.js';
import { KNOWN_FHIR_RESOURCE_TYPES } from '../reference/reference-resource-types.js';
import { deriveBundleBaseUrl, extractAttachmentUrls, extractReferencesWithPaths } from './bundle-entry-rules.js';

export function validateBundleReachability(
    bundle: unknown,
    bundleType: string,
    strictRefs = false,
    fhirVersion: 'R4' | 'R5' | 'R6' = 'R4',
): ValidationIssue[] {
    const issues: ValidationIssue[] = [];
    const bundleRecord = asRecord(bundle);
    const entries = Array.isArray(bundleRecord?.entry) ? bundleRecord.entry : [];
    if (entries.length <= 1) return issues;

    if (!strictRefs && entries.some(entry => !isWellFormedFullUrl(asRecord(entry)?.fullUrl))) {
        return issues;
    }

    const { fullUrlIndex, versionedFullUrlIndex } = buildFullUrlIndexes(entries);
    const forward = buildBundleForwardGraph(entries, fullUrlIndex, versionedFullUrlIndex);
    if (bundleType === 'document') {
        linkDocumentStylesheets(bundleRecord, entries, forward, fullUrlIndex, versionedFullUrlIndex);
    }
    const reachable = bfsBundleGraph(entries.length, forward);
    issues.push(...reverseLinkedEntryIssues(entries, forward, bundleType, fhirVersion));

    const rootResourceLabel = bundleType === 'document' ? 'Composition' : 'MessageHeader';
    for (let i = 1; i < entries.length; i++) {
        if (reachable.has(i)) continue;
        const entry = asRecord(entries[i]);
        const fullUrl = typeof entry?.fullUrl === 'string' ? entry.fullUrl : undefined;
        const res = asRecord(entry?.resource);
        const label = fullUrl
            ?? (typeof res?.resourceType === 'string' && typeof res.id === 'string'
                ? `${res.resourceType}/${res.id}`
                : `entry[${i}]`);
        issues.push(createValidationIssue({
            code: 'bundle-entry-not-reachable',
            path: `Bundle.entry[${i}]`,
            resourceType: 'Bundle',
            customMessage:
                `Entry '${label}' isn't reachable by traversing links (forward or backward) from the ${rootResourceLabel}`,
            severityOverride: bundleType === 'message' ? 'warning' : 'error',
        }));
    }

    return issues;
}

/**
 * The reference validator walks forward from the Composition or
 * MessageHeader, then admits an entry that points at something already
 * reached. Up to R4B a document may be entered that way only by Provenance;
 * R5 and messages merely note it.
 */
function reverseLinkedEntryIssues(
    entries: unknown[],
    forward: Set<number>[],
    bundleType: string,
    fhirVersion: 'R4' | 'R5' | 'R6',
): ValidationIssue[] {
    const issues: ValidationIssue[] = [];
    const visited = new Set<number>();
    visitForward(0, forward, visited);
    let admitted = true;
    while (admitted) {
        admitted = false;
        for (let i = 1; i < entries.length; i++) {
            if (visited.has(i) || ![...forward[i]].some(target => visited.has(target))) continue;
            admitted = true;
            visitForward(i, forward, visited);
            const entry = asRecord(entries[i]);
            if (asRecord(entry?.resource)?.resourceType === 'Provenance') continue;
            issues.push(reverseLinkedEntryIssue(i, entry?.fullUrl, bundleType, fhirVersion));
        }
    }
    return issues;
}

function reverseLinkedEntryIssue(
    index: number,
    fullUrl: unknown,
    bundleType: string,
    fhirVersion: 'R4' | 'R5' | 'R6',
): ValidationIssue {
    const label = typeof fullUrl === 'string' ? `'${fullUrl}'` : `entry[${index}]`;
    const document = bundleType === 'document';
    const guidance = !document
        ? 'Check that this is meant to be included (needed to process the message)'
        : fhirVersion === 'R4'
            ? 'Only Provenance is approved to be used this way (R4 section 3.3.1)'
            : "Check whether this should be linked directly from the composition if it's a source of narrative content";
    return createValidationIssue({
        code: 'bundle-entry-reverse-link',
        path: `Bundle.entry[${index}]`,
        resourceType: 'Bundle',
        customMessage: `Entry ${label} isn't reachable by traversing forwards from the `
            + `${document ? 'Composition' : 'MessageHeader'}. ${guidance}`,
        severityOverride: document && fhirVersion === 'R4' ? 'warning' : 'information',
    });
}

function visitForward(start: number, forward: Set<number>[], visited: Set<number>): void {
    const queue = [start];
    visited.add(start);
    while (queue.length > 0) {
        for (const next of forward[queue.shift()!]) {
            if (visited.has(next)) continue;
            visited.add(next);
            queue.push(next);
        }
    }
}

function isWellFormedFullUrl(value: unknown): boolean {
    return typeof value === 'string' && (value.startsWith('urn:') || /^https?:\/\//.test(value));
}

function buildFullUrlIndexes(entries: unknown[]): {
    fullUrlIndex: Map<string, number[]>;
    versionedFullUrlIndex: Map<string, number[]>;
} {
    const fullUrlIndex = new Map<string, number[]>();
    const versionedFullUrlIndex = new Map<string, number[]>();

    for (let i = 0; i < entries.length; i++) {
        const entry = asRecord(entries[i]);
        if (typeof entry?.fullUrl !== 'string') continue;
        const indexes = fullUrlIndex.get(entry.fullUrl) || [];
        indexes.push(i);
        fullUrlIndex.set(entry.fullUrl, indexes);

        const resource = asRecord(entry.resource);
        const meta = asRecord(resource?.meta);
        const versionId = typeof meta?.versionId === 'string' ? meta.versionId : undefined;
        if (versionId) {
            const versionedFullUrl = `${entry.fullUrl}/_history/${versionId}`;
            const versionedIndexes = versionedFullUrlIndex.get(versionedFullUrl) || [];
            versionedIndexes.push(i);
            versionedFullUrlIndex.set(versionedFullUrl, versionedIndexes);
        }
    }

    return { fullUrlIndex, versionedFullUrlIndex };
}

function resolveLiteralRefToEntryIndex(
    ref: string,
    sourceFullUrl: string | undefined,
    fullUrlIndex: Map<string, number[]>,
    versionedFullUrlIndex: Map<string, number[]>,
): number | null {
    if (!ref || ref.startsWith('#') || ref.includes('?')) return null;
    const pickSingle = (indexes: number[] | undefined): number | null =>
        indexes && indexes.length === 1 ? indexes[0] : null;
    const refIsVersioned = /\/_history\/[^/]+$/.test(ref);

    if (ref.startsWith('urn:')) {
        return pickSingle(fullUrlIndex.get(ref));
    }
    if (/^https?:\/\//.test(ref)) {
        return refIsVersioned
            ? pickSingle(versionedFullUrlIndex.get(ref))
            : pickSingle(fullUrlIndex.get(ref));
    }
    if (!sourceFullUrl || sourceFullUrl.startsWith('urn:')) return null;
    const base = deriveBundleBaseUrl(sourceFullUrl);
    if (!base) return null;
    const target = `${base}${ref}`;
    return refIsVersioned
        ? pickSingle(versionedFullUrlIndex.get(target))
        : pickSingle(fullUrlIndex.get(target));
}

function buildBundleForwardGraph(
    entries: unknown[],
    fullUrlIndex: Map<string, number[]>,
    versionedFullUrlIndex: Map<string, number[]>,
): Set<number>[] {
    const forward: Set<number>[] = entries.map(() => new Set<number>());
    for (let i = 0; i < entries.length; i++) {
        const entry = asRecord(entries[i]);
        const resource = entry?.resource;
        if (!resource) continue;
        if (!sourceFullUrlMatchesResource(entry.fullUrl, resource)) continue;
        const refs: { reference: string; path: string }[] = [];
        extractReferencesWithPaths(resource, '', refs);
        // Attachment URLs (presentedForm, content.attachment, …) link to
        // in-bundle Binaries the same way Reference.reference does.
        const links = refs.map(ref => ref.reference).concat(extractAttachmentUrls(resource));
        for (const reference of links) {
            const target = resolveLiteralRefToEntryIndex(
                reference,
                typeof entry.fullUrl === 'string' ? entry.fullUrl : undefined,
                fullUrlIndex,
                versionedFullUrlIndex,
            );
            if (target !== null && target !== i) forward[i].add(target);
        }
    }
    return forward;
}

function sourceFullUrlMatchesResource(fullUrl: unknown, resource: unknown): boolean {
    if (typeof fullUrl !== 'string' || !/^https?:\/\//.test(fullUrl)) return true;
    const resourceRecord = asRecord(resource);
    if (typeof resourceRecord?.resourceType !== 'string') return true;
    try {
        const segments = new URL(fullUrl).pathname.split('/').filter(Boolean);
        if (segments.length < 2) return true;
        if (typeof resourceRecord.id !== 'string' || resourceRecord.id.length === 0) {
            return !(KNOWN_FHIR_RESOURCE_TYPES.has(segments.at(-2) ?? '')
                && /^[A-Za-z0-9\-.]{1,64}$/.test(segments.at(-1) ?? ''));
        }
        return segments.at(-2) === resourceRecord.resourceType && segments.at(-1) === resourceRecord.id;
    } catch {
        return true;
    }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
        ? value as Record<string, unknown>
        : undefined;
}

function linkDocumentStylesheets(
    bundleRecord: Record<string, unknown> | undefined,
    entries: unknown[],
    forward: Set<number>[],
    fullUrlIndex: Map<string, number[]>,
    versionedFullUrlIndex: Map<string, number[]>,
): void {
    const links = Array.isArray(bundleRecord?.link) ? bundleRecord.link : [];
    const entry0FullUrl = typeof asRecord(entries[0])?.fullUrl === 'string'
        ? asRecord(entries[0])!.fullUrl as string
        : undefined;
    for (const rawLink of links) {
        const link = asRecord(rawLink);
        if (link?.relation !== 'stylesheet' || typeof link.url !== 'string' || !link.url) continue;
        let target = resolveLiteralRefToEntryIndex(link.url, entry0FullUrl, fullUrlIndex, versionedFullUrlIndex);
        if (target === null) {
            const matchIndex = entries.findIndex(entry => {
                const resource = asRecord(asRecord(entry)?.resource);
                return typeof resource?.resourceType === 'string' && typeof resource.id === 'string'
                    && `${resource.resourceType}/${resource.id}` === link.url;
            });
            if (matchIndex !== -1) target = matchIndex;
        }
        if (target !== null && target !== 0) forward[0].add(target);
    }
}

function bfsBundleGraph(size: number, forward: Set<number>[]): Set<number> {
    const reachable = new Set<number>([0]);
    const queue: number[] = [0];
    while (queue.length > 0) {
        const current = queue.shift()!;
        for (const next of forward[current]) {
            if (!reachable.has(next)) {
                reachable.add(next);
                queue.push(next);
            }
        }
        for (let index = 0; index < size; index++) {
            if (forward[index].has(current) && !reachable.has(index)) {
                reachable.add(index);
                queue.push(index);
            }
        }
    }
    return reachable;
}

export interface BundleReferenceIndexes {
    fullUrlIndex: Set<string>;
    fullUrlToEntryIndexes: Map<string, number[]>;
    typeIdToFullUrls: Map<string, string[]>;
    requestUrlToEntryIndexes: Map<string, number[]>;
    versionedIndex: Set<string>;
}

export interface ResolvedReference {
    resolvable: boolean;
    hasTypeIdMatch: boolean;
    hasRequestUrlMatch?: boolean;
    multipleMatches?: boolean;
    matchCount?: number;
    matchedFullUrls?: string[];
    matchedRequestUrls?: Array<{ entryIndex: number; requestUrl: string; fullUrl?: string }>;
    logicalReference?: string;
}

export function buildReferenceIndexes(entries: unknown[]): BundleReferenceIndexes {
    const fullUrlIndex = new Set<string>();
    const fullUrlToEntryIndexes = new Map<string, number[]>();
    const typeIdToFullUrls = new Map<string, string[]>();
    const requestUrlToEntryIndexes = new Map<string, number[]>();
    const versionedIndex = new Set<string>();

    for (let entryIndex = 0; entryIndex < entries.length; entryIndex++) {
        const entry = entries[entryIndex];
        if (!isRecord(entry)) continue;
        if (typeof entry.fullUrl === 'string' && entry.fullUrl.length > 0) {
            fullUrlIndex.add(entry.fullUrl);
            const indexes = fullUrlToEntryIndexes.get(entry.fullUrl) || [];
            indexes.push(entryIndex);
            fullUrlToEntryIndexes.set(entry.fullUrl, indexes);
        }
        const resource = entry.resource;
        if (
            isRecord(resource) &&
            typeof resource.resourceType === 'string' &&
            resource.resourceType.length > 0 &&
            typeof resource.id === 'string' &&
            resource.id.length > 0
        ) {
            const resourceRef = `${resource.resourceType}/${resource.id}`;
            const urls = typeIdToFullUrls.get(resourceRef) || [];
            urls.push(typeof entry.fullUrl === 'string' ? entry.fullUrl : '');
            typeIdToFullUrls.set(resourceRef, urls);
            const versionId = isRecord(resource.meta) &&
                typeof resource.meta.versionId === 'string' &&
                resource.meta.versionId.length > 0
                ? resource.meta.versionId
                : undefined;
            if (versionId) {
                versionedIndex.add(`${resourceRef}/_history/${versionId}`);
                if (typeof entry.fullUrl === 'string' && entry.fullUrl.length > 0) {
                    versionedIndex.add(`${entry.fullUrl}/_history/${versionId}`);
                }
            }
        }
        const requestUrl = isRecord(entry.request) && typeof entry.request.url === 'string'
            ? entry.request.url
            : undefined;
        if (requestUrl && isRelativeResourceReference(requestUrl)) {
            const indexes = requestUrlToEntryIndexes.get(requestUrl) || [];
            indexes.push(entryIndex);
            requestUrlToEntryIndexes.set(requestUrl, indexes);
        }
    }

    return { fullUrlIndex, fullUrlToEntryIndexes, typeIdToFullUrls, requestUrlToEntryIndexes, versionedIndex };
}

export function resolveReferenceInBundle(
    ref: string,
    unversioned: string,
    sourceFullUrl: string | undefined,
    indexes: BundleReferenceIndexes,
    strictRefs = false,
): ResolvedReference {
    const refIsVersioned = /^(.*)\/_history\/([^/]+)$/.test(ref);

    if (ref.startsWith('urn:uuid:') || ref.startsWith('urn:oid:')) {
        const matchCount = indexes.fullUrlToEntryIndexes.get(ref)?.length ?? 0;
        return { resolvable: matchCount === 1, hasTypeIdMatch: false, multipleMatches: matchCount > 1, matchCount };
    }
    if (/^https?:\/\//.test(ref)) {
        return resolveAbsoluteReference(ref, unversioned, refIsVersioned, indexes);
    }

    const hasTypeIdMatch = indexes.typeIdToFullUrls.has(unversioned);
    const typeIdMatchCount = indexes.typeIdToFullUrls.get(unversioned)?.length || 0;
    const matchedRequestUrls = findRequestUrlMatches(unversioned, indexes);
    const requestUrlState = {
        hasRequestUrlMatch: matchedRequestUrls.length > 0,
        matchedRequestUrls,
    };

    if (sourceFullUrl === '') {
        return { resolvable: false, hasTypeIdMatch, ...requestUrlState };
    }
    if (!sourceFullUrl) {
        return {
            ...resolveWithoutSourceFullUrl(ref, refIsVersioned, hasTypeIdMatch, typeIdMatchCount, indexes),
            ...requestUrlState,
        };
    }
    if (sourceFullUrl.startsWith('urn:')) {
        return { resolvable: false, hasTypeIdMatch, ...requestUrlState };
    }

    const base = deriveBundleBaseUrl(sourceFullUrl);
    if (base) {
        return resolveRelativeWithBase(
            ref,
            unversioned,
            refIsVersioned,
            hasTypeIdMatch,
            typeIdMatchCount,
            indexes,
            base,
            requestUrlState,
        );
    }

    if (!isRelativeResourceReference(sourceFullUrl)) {
        return { resolvable: false, hasTypeIdMatch, ...requestUrlState };
    }

    if (strictRefs && !refIsVersioned) {
        return { resolvable: false, hasTypeIdMatch, matchCount: typeIdMatchCount, ...requestUrlState };
    }
    return {
        ...resolveByTypeIdFallback(ref, refIsVersioned, hasTypeIdMatch, typeIdMatchCount, indexes),
        ...requestUrlState,
    };
}

export function extractLogicalReference(reference: string): string | null {
    const relativeMatch = reference.match(/^([A-Z][A-Za-z]+)\/([^/?#|]+)$/);
    if (relativeMatch) {
        return `${relativeMatch[1]}/${relativeMatch[2]}`;
    }

    const absoluteMatch = reference.match(/\/([A-Z][A-Za-z]+)\/([^/?#|]+)$/);
    if (absoluteMatch) {
        return `${absoluteMatch[1]}/${absoluteMatch[2]}`;
    }

    return null;
}

function resolveAbsoluteReference(
    ref: string,
    unversioned: string,
    refIsVersioned: boolean,
    indexes: BundleReferenceIndexes,
): ResolvedReference {
    const directMatch = refIsVersioned
        ? indexes.versionedIndex.has(ref)
        : indexes.fullUrlIndex.has(ref) || indexes.fullUrlIndex.has(unversioned);
    const matchCount = indexes.fullUrlToEntryIndexes.get(ref)?.length
        || indexes.fullUrlToEntryIndexes.get(unversioned)?.length
        || 0;
    const logicalReference = extractLogicalReference(unversioned);
    const matchedFullUrls = logicalReference ? indexes.typeIdToFullUrls.get(logicalReference) || [] : [];
    return {
        resolvable: directMatch && (refIsVersioned || matchCount <= 1),
        hasTypeIdMatch: matchedFullUrls.length > 0,
        multipleMatches: !refIsVersioned && matchCount > 1,
        matchCount,
        matchedFullUrls,
        logicalReference: logicalReference ?? undefined,
    };
}

function resolveWithoutSourceFullUrl(
    ref: string,
    refIsVersioned: boolean,
    hasTypeIdMatch: boolean,
    typeIdMatchCount: number,
    indexes: BundleReferenceIndexes,
): ResolvedReference {
    const resolvable = refIsVersioned
        ? indexes.versionedIndex.has(ref)
        : hasTypeIdMatch || indexes.versionedIndex.has(ref);
    return {
        resolvable: resolvable && (!hasTypeIdMatch || typeIdMatchCount <= 1 || refIsVersioned),
        hasTypeIdMatch,
        multipleMatches: !refIsVersioned && typeIdMatchCount > 1,
        matchCount: typeIdMatchCount,
    };
}

function resolveRelativeWithBase(
    ref: string,
    unversioned: string,
    refIsVersioned: boolean,
    hasTypeIdMatch: boolean,
    typeIdMatchCount: number,
    indexes: BundleReferenceIndexes,
    base: string,
    requestUrlState: Pick<ResolvedReference, 'hasRequestUrlMatch' | 'matchedRequestUrls'>,
): ResolvedReference {
    const targetUrl = `${base}${refIsVersioned ? ref : unversioned}`;
    if (refIsVersioned) {
        return {
            resolvable: indexes.versionedIndex.has(targetUrl),
            hasTypeIdMatch,
            matchCount: typeIdMatchCount,
            ...requestUrlState,
        };
    }
    if (indexes.fullUrlIndex.has(targetUrl)) {
        const matchCount = indexes.fullUrlToEntryIndexes.get(targetUrl)?.length || 0;
        return {
            resolvable: matchCount <= 1,
            hasTypeIdMatch: false,
            multipleMatches: matchCount > 1,
            matchCount,
            ...requestUrlState,
        };
    }
    return { resolvable: false, hasTypeIdMatch, ...requestUrlState };
}

function resolveByTypeIdFallback(
    ref: string,
    refIsVersioned: boolean,
    hasTypeIdMatch: boolean,
    typeIdMatchCount: number,
    indexes: BundleReferenceIndexes,
): ResolvedReference {
    const resolvable = refIsVersioned
        ? indexes.versionedIndex.has(ref)
        : hasTypeIdMatch || indexes.versionedIndex.has(ref);
    return {
        resolvable: resolvable && (!hasTypeIdMatch || typeIdMatchCount <= 1 || refIsVersioned),
        hasTypeIdMatch,
        multipleMatches: !refIsVersioned && typeIdMatchCount > 1,
        matchCount: typeIdMatchCount,
    };
}

function findRequestUrlMatches(
    unversioned: string,
    indexes: BundleReferenceIndexes,
): Array<{ entryIndex: number; requestUrl: string; fullUrl?: string }> {
    const logicalReference = extractLogicalReference(unversioned) ?? unversioned;
    if (!isRelativeResourceReference(logicalReference)) return [];
    const entryIndexes = indexes.requestUrlToEntryIndexes.get(logicalReference) || [];
    return entryIndexes.map(entryIndex => ({
        entryIndex,
        requestUrl: logicalReference,
    }));
}

function isRelativeResourceReference(value: string): boolean {
    return /^([A-Z][A-Za-z]+)\/([^/?#|]+)$/.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
