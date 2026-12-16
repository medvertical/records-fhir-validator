import type {
    CodeSystem,
    ValueSet,
    ValueSetComposeExclude,
    ValueSetComposeInclude,
} from './valueset-types.js';
import { logger } from '../logger.js';
import {
    applyConceptFilter,
    extractCodesFromCodeSystem,
    findConceptInCodeSystem,
    isConceptInactive,
} from './valueset-concept-utils.js';
import type { FhirVersion } from './valueset-package-utils.js';
import { terminologyTargetMetadata } from '../utils/sensitive-logging-metadata.js';
import { v2YesNoAlternateSystem } from './v2-special-concepts.js';
import { iso3166QualifiedCodes } from './iso3166-country-codes.js';
import { withParentValueSet } from './valueset-package-closure-pin.js';

export interface ValueSetConceptFilter {
    system: string;
    property: string;
    op: string;
    value: string;
    version?: string;
}

interface ValueSetExpansionResolver {
    loadValueSetResource(valueSetUrl: string, fhirVersion?: FhirVersion): Promise<ValueSet | null>;
    loadCodeSystem(
        systemUrl: string,
        preferredFhirMajor?: string,
        requestedVersion?: string,
    ): Promise<CodeSystem | null>;
}

interface ValueSetExpansionEntry {
    system?: string;
    code?: string;
    inactive?: boolean;
    contains?: ValueSetExpansionEntry[];
}

const MAX_COMPOSITION_DEPTH = 20;

export async function collectCodesFromValueSet(
    valueSet: ValueSet,
    resolver: ValueSetExpansionResolver,
    visited: Set<string>,
    depth: number,
    preferredFhirMajor?: string,
    excludeInactiveFromParent?: boolean,
): Promise<string[]> {
    if (depth >= MAX_COMPOSITION_DEPTH) {
        logger.warn('[ValueSetPackageLoader] Composition depth limit reached', {
            ...terminologyTargetMetadata(valueSet.url),
            maxDepth: MAX_COMPOSITION_DEPTH,
        });
        return [];
    }
    if (valueSet.url && visited.has(valueSet.url)) {
        logger.warn(
            '[ValueSetPackageLoader] Composition cycle detected',
            terminologyTargetMetadata(valueSet.url),
        );
        return [];
    }
    if (valueSet.url) visited.add(valueSet.url);

    const excludeInactive = valueSet.compose?.inactive === false || excludeInactiveFromParent === true;
    const accumulator = new Set<string>();
    flattenExpansion(valueSet.expansion?.contains, preferredFhirMajor, excludeInactive)
        .forEach(code => accumulator.add(code));

    for (const include of valueSet.compose?.include ?? []) {
        const included = await resolveIncludeOrExclude(
            include, resolver, new Set(visited), depth, preferredFhirMajor, excludeInactive,
        );
        included.forEach(code => accumulator.add(code));
    }

    for (const exclude of valueSet.compose?.exclude ?? []) {
        const excluded = await resolveIncludeOrExclude(
            exclude, resolver, new Set(visited), depth, preferredFhirMajor, false,
        );
        excluded.forEach(code => accumulator.delete(code));
    }

    return Array.from(accumulator);
}

export async function collectIncludeConceptFilters(
    valueSet: ValueSet,
    resolver: ValueSetExpansionResolver,
    visited: Set<string>,
    depth: number,
    preferredFhirMajor?: string,
): Promise<ValueSetConceptFilter[]> {
    if (depth >= MAX_COMPOSITION_DEPTH) return [];
    if (valueSet.url && visited.has(valueSet.url)) return [];
    if (valueSet.url) visited.add(valueSet.url);

    const filters: ValueSetConceptFilter[] = [];
    for (const include of valueSet.compose?.include ?? []) {
        if (include.system && Array.isArray(include.filter)) {
            include.filter.forEach(filter => {
                filters.push({
                    system: include.system!,
                    version: include.version,
                    property: filter.property,
                    op: filter.op,
                    value: filter.value,
                });
            });
        }

        for (const nestedUrl of include.valueSet ?? []) {
            const nested = await resolver.loadValueSetResource(nestedUrl, fhirVersionForMajor(preferredFhirMajor));
            if (nested) {
                filters.push(
                    ...await collectIncludeConceptFilters(
                        nested,
                        resolver,
                        visited,
                        depth + 1,
                        preferredFhirMajor,
                    ),
                );
            }
        }
    }

    return filters;
}

/**
 * Systems included whole-system (or via filter) whose CodeSystem cannot be
 * enumerated locally. Codes from such a system may be valid even when the
 * local expansion misses them, so a membership miss is not authoritative.
 * A ValueSet shipping its own expansion is trusted as-is and reports none.
 */
export async function collectUnenumerableSystemIncludes(
    valueSet: ValueSet,
    resolver: ValueSetExpansionResolver,
    visited: Set<string>,
    depth: number,
    preferredFhirMajor?: string,
): Promise<string[]> {
    if (depth >= MAX_COMPOSITION_DEPTH) return [];
    if (valueSet.url && visited.has(valueSet.url)) return [];
    if (valueSet.url) visited.add(valueSet.url);
    if (valueSet.expansion?.contains?.length) return [];

    const systems = new Set<string>();
    for (const include of valueSet.compose?.include ?? []) {
        const [system, pipedSystemVersion] = (include.system ?? '').split('|');
        if (system && !include.concept?.length) {
            const codeSystem = await resolver.loadCodeSystem(
                system,
                preferredFhirMajor,
                include.version ?? pipedSystemVersion,
            );
            if (!isEnumerableCodeSystem(codeSystem)) systems.add(system);
        }
        for (const nestedUrl of include.valueSet ?? []) {
            const nested = await resolver.loadValueSetResource(nestedUrl, fhirVersionForMajor(preferredFhirMajor));
            if (!nested) continue;
            const nestedSystems = await collectUnenumerableSystemIncludes(
                nested,
                resolver,
                visited,
                depth + 1,
                preferredFhirMajor,
            );
            nestedSystems.forEach(nestedSystem => systems.add(nestedSystem));
        }
    }
    return Array.from(systems);
}

/**
 * The code systems a ValueSet's compose can draw codes from, or null when
 * that cannot be known locally: an include names neither a system nor an
 * available ValueSet, or the ValueSet has no compose. A coding whose system
 * is not among them cannot be a member, whatever the expansion would hold.
 */
export async function collectComposeSystems(
    valueSet: ValueSet,
    resolver: ValueSetExpansionResolver,
    visited: Set<string>,
    depth: number,
    preferredFhirMajor?: string,
): Promise<Set<string> | null> {
    if (depth >= MAX_COMPOSITION_DEPTH) return null;
    if (valueSet.url && visited.has(valueSet.url)) return new Set();
    if (valueSet.url) visited.add(valueSet.url);
    const includes = valueSet.compose?.include ?? [];
    if (includes.length === 0) return null;

    const systems = new Set<string>();
    for (const include of includes) {
        const [system] = (include.system ?? '').split('|');
        if (system) {
            systems.add(system);
            continue;
        }
        if (!include.valueSet?.length) return null;
        for (const nestedUrl of include.valueSet) {
            const nested = await resolver.loadValueSetResource(nestedUrl, fhirVersionForMajor(preferredFhirMajor));
            if (!nested) return null;
            const nestedSystems = await collectComposeSystems(nested, resolver, visited, depth + 1, preferredFhirMajor);
            if (!nestedSystems) return null;
            nestedSystems.forEach(nestedSystem => systems.add(nestedSystem));
        }
    }
    return systems;
}

function isEnumerableCodeSystem(codeSystem: CodeSystem | null): boolean {
    if (!codeSystem) return false;
    // Non-complete content (fragment/example/not-present/supplement) means the
    // local concept list provably understates the system.
    if (codeSystem.content && codeSystem.content !== 'complete') return false;
    return extractCodesFromCodeSystem(codeSystem).length > 0;
}

function flattenExpansion(
    contains: NonNullable<ValueSet['expansion']>['contains'] | undefined,
    preferredFhirMajor?: string,
    excludeInactive = false,
): string[] {
    const codes: string[] = [];
    const visit = (entries: ValueSetExpansionEntry[]): void => {
        for (const entry of entries) {
            if (entry.code && !(excludeInactive && entry.inactive === true)) {
                if (entry.system) {
                    codes.push(`${entry.system}|${entry.code}`);
                    const alternate = v2YesNoAlternateSystem(entry.system, entry.code, preferredFhirMajor);
                    if (alternate) codes.push(`${alternate}|${entry.code}`);
                }
                codes.push(entry.code);
            }
            if (entry.contains?.length) visit(entry.contains);
        }
    };

    if (contains) visit(contains as ValueSetExpansionEntry[]);
    return codes;
}

async function resolveIncludeOrExclude(
    entry: ValueSetComposeInclude | ValueSetComposeExclude,
    resolver: ValueSetExpansionResolver,
    visited: Set<string>,
    depth: number,
    preferredFhirMajor?: string,
    excludeInactive = false,
): Promise<string[]> {
    const constraints: Set<string>[] = [];
    // Some IGs embed a version in the include's system ("http://...|4.0.1").
    // Codings never carry that pipe, so expansion keys must use the bare
    // canonical; the piped version only steers CodeSystem selection.
    const [system, pipedSystemVersion] = (entry.system ?? '').split('|');
    const requestedVersion = entry.version ?? pipedSystemVersion;

    const hasConcepts = Boolean(entry.concept?.length);
    const hasFilters = 'filter' in entry && Array.isArray(entry.filter) && entry.filter.length > 0;
    const hasValueSets = Boolean(entry.valueSet?.length);
    const needsCodeSystem = Boolean(system)
        && ((!hasConcepts && !hasFilters && !hasValueSets) || hasFilters || (hasConcepts && excludeInactive));
    const loadedCodeSystem = needsCodeSystem
        ? await resolver.loadCodeSystem(system, preferredFhirMajor, requestedVersion)
        : null;

    if (entry.concept?.length) {
        constraints.push(new Set(entry.concept
            .filter(concept => {
                if (!concept.code) return false;
                if (!excludeInactive || !loadedCodeSystem) return true;
                const csConcept = findConceptInCodeSystem(loadedCodeSystem.concept, concept.code);
                return !csConcept || !isConceptInactive(csConcept, loadedCodeSystem);
            })
            .map(concept => system ? `${system}|${concept.code}` : concept.code)));
    }

    for (const vsUrl of entry.valueSet ?? []) {
        const nested = await resolver.loadValueSetResource(vsUrl, fhirVersionForMajor(preferredFhirMajor));
        if (nested) {
            const nestedCodes = await withParentValueSet(nested, () => collectCodesFromValueSet(
                nested, resolver, new Set(visited), depth + 1, preferredFhirMajor, excludeInactive,
            ));
            constraints.push(membershipKeys(nestedCodes));
        } else constraints.push(new Set());
    }

    if (system && !hasConcepts && !hasFilters && !hasValueSets) {
        const extracted = loadedCodeSystem ? extractCodesFromCodeSystem(loadedCodeSystem, { excludeInactive }) : [];
        if (extracted.length > 0) {
            constraints.push(new Set(extracted.map(code => `${system}|${code}`)));
        } else if (system === 'urn:iso:std:iso:3166') {
            constraints.push(new Set(iso3166QualifiedCodes(system)));
        } else if (!loadedCodeSystem) {
            logger.warn('[ValueSetPackageLoader] CodeSystem not found', terminologyTargetMetadata(system));
        }
    }

    if (system && hasFilters) {
        if (loadedCodeSystem) {
            for (const filter of (entry as ValueSetComposeInclude).filter ?? []) {
                const matched = applyConceptFilter(loadedCodeSystem, filter).filter(code => {
                    if (!excludeInactive) return true;
                    const csConcept = findConceptInCodeSystem(loadedCodeSystem.concept, code);
                    return !csConcept || !isConceptInactive(csConcept, loadedCodeSystem);
                });
                constraints.push(new Set(matched.map(code => `${system}|${code}`)));
            }
        } else constraints.push(new Set());
    }

    // Criteria inside one compose clause intersect; separate include clauses unite.
    const intersection = new Set(constraints[0] ?? []);
    for (const candidate of intersection) {
        if ((system && !candidate.startsWith(`${system}|`))
            || constraints.some(constraint => !constraint.has(candidate))) intersection.delete(candidate);
    }
    return Array.from(new Set([...intersection].flatMap(code => {
        if (!code.includes('|')) return [code];
        const sep = code.lastIndexOf('|');
        const entrySystem = code.slice(0, sep);
        const entryCode = code.slice(sep + 1);
        const alternate = v2YesNoAlternateSystem(entrySystem, entryCode, preferredFhirMajor);
        return alternate ? [code, `${alternate}|${entryCode}`, entryCode] : [code, entryCode];
    })));
}

function membershipKeys(codes: string[]): Set<string> {
    const qualified = codes.filter(code => code.includes('|'));
    return new Set(qualified.length ? qualified : codes);
}

function fhirVersionForMajor(preferredFhirMajor?: string): FhirVersion | undefined {
    if (preferredFhirMajor === '4') return 'R4';
    if (preferredFhirMajor === '5') return 'R5';
    if (preferredFhirMajor === '6') return 'R6';
    return undefined;
}
