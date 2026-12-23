import { AsyncLocalStorage } from 'node:async_hooks';
import { logger } from '../logger.js';
import { currentPinnedCanonicalSource, derivePackagePinContext, resolvePinnedCanonicalSource, withPinnedCanonicalSource } from '../package/canonical-pin-context.js';
import { terminologyTargetMetadata } from '../utils/sensitive-logging-metadata.js';
import { ISO_3166_1_ALPHA2, ISO_3166_1_ALPHA3, iso3166QualifiedCodes } from './fhirpath-custom-functions.js';
import type { ValueSetPackageResourceAccess } from './valueset-package-resource-access.js';
import type { CodeSystem, CodeSystemConcept, FhirVersion, ValueSet, ValueSetComposeExclude, ValueSetComposeInclude } from './valueset-types.js';

/**
 * Which codes a `concept is-a <code>` filter selects.
 *
 * A CodeSystem may state its hierarchy by nesting `concept.concept`, or by
 * giving each concept a property that names its parent. HL7 Terminology ships
 * every v3 CodeSystem the second way — `v3-ActCode` is 1 300 concepts flat,
 * each carrying `subsumedBy` — so reading only the nesting made
 * `v3-ActEncounterCode` and its siblings expand to nothing locally and go to a
 * terminology server for an answer the package already holds.
 */

/** The standard meaning of a parent-naming property, whatever it is called. */
const PARENT_PROPERTY_URI = 'http://hl7.org/fhir/concept-properties#parent';

/** The conventional name, for a CodeSystem that declares no property uri. */
const PARENT_PROPERTY_CODE = 'parent';

export function collectSubsumedCodes(codeSystem: CodeSystem, rootCode: string): string[] {
    const concepts = flatten(codeSystem.concept);
    if (!concepts.some(concept => concept.code === rootCode)) return [];

    const children = childrenByParent(codeSystem, concepts);
    const subsumed: string[] = [];
    const seen = new Set<string>();
    const pending = [rootCode];
    while (pending.length > 0) {
        const code = pending.pop()!;
        if (seen.has(code)) continue;
        seen.add(code);
        subsumed.push(code);
        for (const child of children.get(code) ?? []) pending.push(child);
    }
    return subsumed;
}

function flatten(concepts: CodeSystemConcept[] | undefined): CodeSystemConcept[] {
    const out: CodeSystemConcept[] = [];
    const walk = (nodes: CodeSystemConcept[] | undefined): void => {
        for (const node of nodes ?? []) {
            out.push(node);
            walk(node.concept);
        }
    };
    walk(concepts);
    return out;
}

function childrenByParent(
    codeSystem: CodeSystem,
    concepts: readonly CodeSystemConcept[],
): Map<string, string[]> {
    const children = new Map<string, string[]>();
    const add = (parent: string, child: string): void => {
        const existing = children.get(parent);
        if (existing) existing.push(child); else children.set(parent, [child]);
    };

    for (const concept of concepts) {
        for (const nested of concept.concept ?? []) {
            if (concept.code && nested.code) add(concept.code, nested.code);
        }
    }

    const parentProperties = parentPropertyCodes(codeSystem);
    if (parentProperties.size === 0) return children;
    for (const concept of concepts) {
        if (!concept.code) continue;
        for (const property of concept.property ?? []) {
            if (!parentProperties.has(property.code)) continue;
            const parent = property.valueCode ?? property.valueString ?? property.valueCoding?.code;
            if (parent) add(parent, concept.code);
        }
    }
    return children;
}

function parentPropertyCodes(codeSystem: CodeSystem): Set<string> {
    const codes = new Set<string>();
    for (const property of codeSystem.property ?? []) {
        if (property.uri === PARENT_PROPERTY_URI || property.code === PARENT_PROPERTY_CODE) {
            codes.add(property.code);
        }
    }
    return codes;
}

export function applyConceptFilter(
    codeSystem: CodeSystem,
    filter: { property: string; op: string; value: string },
): string[] {
    if (filter.property !== 'concept') return [];

    if (filter.op === '=') {
        const match = findConcept(codeSystem.concept, filter.value);
        return match ? [match.code] : [];
    }

    if (filter.op === 'is-a') {
        return collectSubsumedCodes(codeSystem, filter.value);
    }

    if (filter.op === 'descendent-of') {
        return collectSubsumedCodes(codeSystem, filter.value).filter(code => code !== filter.value);
    }

    return [];
}

export function resolveStatusPropertyCode(codeSystem?: CodeSystem): string {
    if (!Array.isArray(codeSystem?.property)) return 'status';
    return codeSystem.property.find(
        property => property && typeof property === 'object'
            && property.uri === 'http://hl7.org/fhir/concept-properties#status',
    )?.code ?? 'status';
}

export function resolveInactivePropertyCode(codeSystem?: CodeSystem): string {
    if (!Array.isArray(codeSystem?.property)) return 'inactive';
    return codeSystem.property.find(
        property => property && typeof property === 'object'
            && property.uri === 'http://hl7.org/fhir/concept-properties#inactive',
    )?.code ?? 'inactive';
}

export function isConceptInactive(concept: CodeSystemConcept, codeSystem?: CodeSystem): boolean {
    if (!concept || typeof concept !== 'object' || !Array.isArray(concept.property)) return false;
    const statusCode = resolveStatusPropertyCode(codeSystem);
    const inactiveCode = resolveInactivePropertyCode(codeSystem);
    // Match localInactiveProperty: first recognized status or inactive property decides.
    for (const property of concept.property) {
        if (!property || typeof property !== 'object') continue;
        if (property.code === 'status' || property.code === statusCode) {
            const status = property.valueCode ?? property.valueString;
            if (typeof status === 'string') return status === 'inactive' || status === 'retired';
        }
        if (property.code === 'inactive' || property.code === inactiveCode) {
            if (typeof property.valueBoolean === 'boolean') return property.valueBoolean;
            if (typeof property.valueCode === 'string') return property.valueCode === 'true';
        }
    }
    return false;
}

export function extractCodesFromCodeSystem(
    codeSystem: CodeSystem,
    options?: { excludeInactive?: boolean },
): string[] {
    if (codeSystem.content === 'supplement') {
        logger.debug('[ValueSetPackageLoader] Skipping supplement CodeSystem', {
            ...terminologyTargetMetadata(codeSystem.url, codeSystem.supplements),
        });
        return [];
    }

    const codes: string[] = [];
    extractNestedCodes(codeSystem.concept, codes, options?.excludeInactive === true, codeSystem);
    return codes;
}

export function findConceptInCodeSystem(
    concepts: CodeSystemConcept[] | undefined,
    code: string,
): CodeSystemConcept | null {
    return findConcept(concepts, code);
}

function findConcept(
    concepts: CodeSystemConcept[] | undefined,
    code: string,
): CodeSystemConcept | null {
    if (!Array.isArray(concepts)) return null;
    const visited = new WeakSet<object>();
    const stack: unknown[] = [...concepts].reverse();
    while (stack.length > 0) {
        const current = stack.pop();
        if (!current || typeof current !== 'object' || Array.isArray(current) || visited.has(current)) continue;
        visited.add(current);
        const concept = current as CodeSystemConcept;
        if (concept.code === code) return concept;
        if (Array.isArray(concept.concept)) {
            for (let i = concept.concept.length - 1; i >= 0; i--) stack.push(concept.concept[i]);
        }
    }
    return null;
}

function extractNestedCodes(
    concepts: CodeSystemConcept[] | undefined,
    codes: string[],
    excludeInactive = false,
    codeSystem?: CodeSystem,
): void {
    if (!Array.isArray(concepts)) return;
    const visited = new WeakSet<object>();
    const stack: unknown[] = [...concepts].reverse();
    while (stack.length > 0) {
        const current = stack.pop();
        if (!current || typeof current !== 'object' || Array.isArray(current) || visited.has(current)) continue;
        visited.add(current);
        const concept = current as CodeSystemConcept;
        if (typeof concept.code === 'string' && concept.code && (!excludeInactive || !isConceptInactive(concept, codeSystem))) {
            codes.push(concept.code);
        }
        if (Array.isArray(concept.concept)) {
            for (let i = concept.concept.length - 1; i >= 0; i--) stack.push(concept.concept[i]);
        }
    }
}

const V2_0203 = 'http://terminology.hl7.org/CodeSystem/v2-0203';
const V2_0136 = 'http://terminology.hl7.org/CodeSystem/v2-0136';
const V2_0532 = 'http://terminology.hl7.org/CodeSystem/v2-0532';
const V2_0136_SHARED_CODES = new Set(['Y', 'N']);

/**
 * v2 table 0203 defines national person identifiers as a pattern, NN plus an
 * ISO 3166 country code (NNFIN in Finnish Base), rather than enumerating them;
 * the reference validator accepts every such code.
 */
export function specialV2Concept(system: string, code: string): CodeSystemConcept | undefined {
  if (system !== V2_0203 || !code.startsWith('NN') || code.length <= 3) return undefined;
  const country = code.slice(2);
  return ISO_3166_1_ALPHA3.has(country) || ISO_3166_1_ALPHA2.has(country) ? { code } : undefined;
}

/**
 * FHIR R4 core publishes HL7 v2 Table 0136 ('Y', 'N') under `CodeSystem/v2-0136`
 * (OID `2.16.840.1.113883.18.347`), while HL7 THO consolidates the same OID into
 * `CodeSystem/v2-0532` and defines `ValueSet/v2-0136` (`2.0.0`/`3.0.0`) over
 * `v2-0532` restricted to `{Y, N}`. Bridge only `'Y'` and `'N'` in R4 (or when
 * the release is unspecified) so valid R4 `v2-0136` codings satisfy THO
 * `ValueSet/v2-0136` without admitting `v2-0532`-only or invalid codes.
 */
export function v2YesNoAlternateSystem(
  system: string | undefined,
  code: string,
  fhirMajorOrVersion?: string,
): string | undefined {
  if (!system || !V2_0136_SHARED_CODES.has(code)) return undefined;
  if (fhirMajorOrVersion && fhirMajorOrVersion !== '4' && fhirMajorOrVersion !== 'R4') return undefined;
  const base = system.split('|')[0];
  if (base === V2_0532) return V2_0136;
  if (base === V2_0136) return V2_0532;
  return undefined;
}

export function isV2YesNoSystemEquivalent(
  leftSystem: string | undefined,
  rightSystem: string | undefined,
  code: string,
  fhirMajorOrVersion?: string,
): boolean {
  if (!leftSystem || !rightSystem) return false;
  const alternate = v2YesNoAlternateSystem(leftSystem, code, fhirMajorOrVersion);
  return alternate !== undefined && alternate === rightSystem.split('|')[0];
}

const activeParentValueSet = new AsyncLocalStorage<ValueSet | undefined>();

/** Track the enclosing ValueSet so nested CodeSystem/ValueSet lookups inherit its package closure. */
export function withParentValueSet<T>(valueSet: ValueSet | undefined, run: () => T): T {
  return valueSet ? activeParentValueSet.run(valueSet, run) : run();
}

/**
 * Resolve a referenced canonical (CodeSystem or nested ValueSet) along the
 * enclosing ValueSet's package dependency closure when no explicit pin is
 * already active for that canonical.
 */
export async function withValueSetClosurePin<T>(
  packageResources: ValueSetPackageResourceAccess,
  explicitValueSet: ValueSet | undefined,
  canonical: string,
  fhirVersion: FhirVersion | undefined,
  requestedVersion: string | undefined,
  run: (resolvedVersion: string | undefined) => Promise<T>,
): Promise<T> {
  const active = currentPinnedCanonicalSource();
  if (active?.canonical === canonical) return run(requestedVersion);

  const owner = explicitValueSet ?? activeParentValueSet.getStore();
  const publication = owner ? await packageResources.getPublicationContext(owner) : undefined;
  if (!publication?.packageName || !publication.packageVersion) return run(requestedVersion);

  const directories = packageResources.getPackageDirectories();
  const context = await derivePackagePinContext(directories, {
    name: publication.packageName,
    version: publication.packageVersion,
  });
  const pin = context
    ? await resolvePinnedCanonicalSource(directories, context, canonical, fhirVersion)
    : null;
  if (pin && (!requestedVersion || pin.version === requestedVersion)) {
    return withPinnedCanonicalSource(pin, () => run(requestedVersion ?? pin.version));
  }
  return run(requestedVersion);
}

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
    abstract?: boolean;
    inactive?: boolean;
    contains?: ValueSetExpansionEntry[];
}

const MAX_COMPOSITION_DEPTH = 20;
const MAX_COMPOSITION_NODES = 500;

export async function collectCodesFromValueSet(
    valueSet: ValueSet,
    resolver: ValueSetExpansionResolver,
    visited: Set<string>,
    depth: number,
    preferredFhirMajor?: string,
    excludeInactiveFromParent?: boolean,
    memo: Map<string, string[]> = new Map(),
    budget: { remaining: number } = { remaining: MAX_COMPOSITION_NODES },
): Promise<string[]> {
    if (depth >= MAX_COMPOSITION_DEPTH) {
        logger.warn('[ValueSetPackageLoader] Composition depth limit reached', { ...terminologyTargetMetadata(valueSet.url), maxDepth: MAX_COMPOSITION_DEPTH });
        return [];
    }
    if (valueSet.url && visited.has(valueSet.url)) {
        logger.warn('[ValueSetPackageLoader] Composition cycle detected', terminologyTargetMetadata(valueSet.url));
        return [];
    }
    const excludeInactive = valueSet.compose?.inactive === false || excludeInactiveFromParent === true;
    const memoKey = valueSet.url ? `${valueSet.url}|${valueSet.version ?? ''}|${excludeInactive ? '1' : '0'}|${preferredFhirMajor ?? ''}` : null;
    if (memoKey && memo.has(memoKey)) return memo.get(memoKey)!;
    if (budget.remaining <= 0) return [];
    budget.remaining -= 1;
    if (valueSet.url) visited.add(valueSet.url);

    const accumulator = new Set<string>();
    flattenExpansion(valueSet.expansion?.contains, preferredFhirMajor, excludeInactive)
        .forEach(code => accumulator.add(code));

    for (const include of valueSet.compose?.include ?? []) {
        const included = await resolveIncludeOrExclude(
            include, resolver, new Set(visited), depth, preferredFhirMajor, excludeInactive, memo, budget,
        );
        included.forEach(code => accumulator.add(code));
    }

    for (const exclude of valueSet.compose?.exclude ?? []) {
        const excluded = await resolveIncludeOrExclude(
            exclude, resolver, new Set(visited), depth, preferredFhirMajor, false, memo, budget,
        );
        excluded.forEach(code => accumulator.delete(code));
    }

    // Derive bare codes only after compose.exclude runs so excluding systemA|X keeps bare X from systemB|X.
    const output = new Set<string>(accumulator);
    for (const entry of accumulator) {
        const sep = entry.lastIndexOf('|');
        if (sep >= 0) output.add(entry.slice(sep + 1));
    }
    const result = Array.from(output);
    if (memoKey) memo.set(memoKey, result);
    return result;
}

export async function collectIncludeConceptFilters(
    valueSet: ValueSet,
    resolver: ValueSetExpansionResolver,
    visited: Set<string>,
    depth: number,
    preferredFhirMajor?: string,
): Promise<ValueSetConceptFilter[]> {
    if (depth >= MAX_COMPOSITION_DEPTH || (valueSet.url && visited.has(valueSet.url))) return [];
    if (valueSet.url) visited.add(valueSet.url);

    const filters: ValueSetConceptFilter[] = [];
    for (const include of valueSet.compose?.include ?? []) {
        if (include.system && Array.isArray(include.filter)) {
            include.filter.forEach(filter => filters.push({
                system: include.system!, version: include.version,
                property: filter.property, op: filter.op, value: filter.value,
            }));
        }
        for (const nestedUrl of include.valueSet ?? []) {
            const nested = await resolver.loadValueSetResource(nestedUrl, fhirVersionForMajor(preferredFhirMajor));
            if (nested) filters.push(...await collectIncludeConceptFilters(nested, resolver, visited, depth + 1, preferredFhirMajor));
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
    if (!Array.isArray(contains)) return codes;
    const visited = new WeakSet<object>();
    const stack: unknown[] = [...contains].reverse();
    while (stack.length > 0) {
        const raw = stack.pop();
        if (!raw || typeof raw !== 'object' || Array.isArray(raw) || visited.has(raw)) continue;
        visited.add(raw);
        const entry = raw as ValueSetExpansionEntry;
        if (typeof entry.code === 'string' && entry.code && entry.abstract !== true && !(excludeInactive && entry.inactive === true)) {
            if (typeof entry.system === 'string' && entry.system) {
                codes.push(`${entry.system}|${entry.code}`);
                const alternate = v2YesNoAlternateSystem(entry.system, entry.code, preferredFhirMajor);
                if (alternate) codes.push(`${alternate}|${entry.code}`);
            } else {
                codes.push(entry.code);
            }
        }
        if (Array.isArray(entry.contains)) {
            for (let i = entry.contains.length - 1; i >= 0; i--) stack.push(entry.contains[i]);
        }
    }
    return codes;
}

async function resolveIncludeOrExclude(
    entry: ValueSetComposeInclude | ValueSetComposeExclude,
    resolver: ValueSetExpansionResolver,
    visited: Set<string>,
    depth: number,
    preferredFhirMajor?: string,
    excludeInactive = false,
    memo?: Map<string, string[]>,
    budget?: { remaining: number },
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
                nested, resolver, new Set(visited), depth + 1, preferredFhirMajor, excludeInactive, memo, budget,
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
        return alternate ? [code, `${alternate}|${entryCode}`] : [code];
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
