import { BoundedLruCache } from '../cache/bounded-lru-cache.js';
import { logger } from '../logger.js';
import type { ProfileSourceContext } from '../persistence/index.js';
import { captureValidationDependency } from '../validation-dependency-snapshot.js';
import { providerLookupKey, resolveLocalTerminologyAuthority, scopedProviderSnapshot, type CodeSystemLookup, type LocalTerminologyAuthority } from './built-in-terminology-provider.js';
import { normalizeKnownCodeSystemCanonical } from './code-system-validation-evidence.js';
import { isCodeSystemForRequestedRelease, majorFhirVersion } from './terminology-api-client.js';
import { ValueSetCache } from './valueset-cache.js';
import { collectCodesFromValueSet, collectComposeSystems, collectIncludeConceptFilters, collectUnenumerableSystemIncludes, extractCodesFromCodeSystem, withParentValueSet, withValueSetClosurePin, type ValueSetConceptFilter } from './valueset-package-expansion.js';
import { ValueSetPackageResourceAccess } from './valueset-package-resource-access.js';
import { preferredMajorFor, versionedCacheKey, type CodeSystem, type FhirVersion, type ValueSet } from './valueset-types.js';

const MAX_INCOMPLETE_CHECK_DEPTH = 20;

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

export class ValueSetPackageLoader {
    private missingCodeSystemKeys = new BoundedLruCache<string, boolean>(5_000);
    private pendingCodeSystemLoads = new Map<string, Promise<CodeSystemLookup>>();
    private extractedValueSetCodes = new BoundedLruCache<string, { valueSet: ValueSet; codes: readonly string[] }>(5_000);

    constructor(
        private cache: ValueSetCache = new ValueSetCache(),
        private readonly packageResources = new ValueSetPackageResourceAccess(),
    ) { this.packageResources.bindSourceContexts?.(cache.sourceContexts); }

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
            const lastSegment = canonical.split('/').pop();
            if (!lastSegment) { this.cache.setValueSetFile(cacheKey, null); return null; }
            const preferredMajor = await this.preferredFhirMajor(fhirVersion);
            const bestMatch = await this.packageResources.findResource<ValueSet>(
                canonical, [`ValueSet-${lastSegment}.json`, `${lastSegment}.json`], 'ValueSet', preferredMajor, requestedVersion,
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
        const lastSegment = canonical.split('/').pop();
        if (!lastSegment) {
            this.cache.setCodeSystemFile(cacheKey, null);
            this.missingCodeSystemKeys.set(this.cache.contextKey(cacheKey), false);
            return { codeSystem: null, blocked: false };
        }
        const args: Parameters<ValueSetPackageResourceAccess['findResource']> = [
            canonical, [`CodeSystem-${lastSegment}.json`, `${lastSegment}.json`],
            'CodeSystem', preferredFhirMajor, requestedVersion,
        ];
        const outcome = this.packageResources.findResourceWithStatus
            ? await this.packageResources.findResourceWithStatus<CodeSystem>(...args)
            : { resource: await this.packageResources.findResource<CodeSystem>(...args), blocked: false };
        const found = outcome.resource;
        const bestMatch = found && isCodeSystemForRequestedRelease(canonical, found, preferredFhirMajor, requestedVersion)
            ? found
            : null;
        if (bestMatch) {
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
            const lastSegment = canonical.split('/').pop();
            if (!lastSegment) { this.cache.setValueSetFile(cacheKey, null); return null; }
            const preferredMajor = await this.preferredFhirMajor(fhirVersion);
            const result = await this.packageResources.findResource<ValueSet>(
                canonical, [`ValueSet-${lastSegment}.json`, `${lastSegment}.json`], 'ValueSet', preferredMajor, requestedVersion,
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
