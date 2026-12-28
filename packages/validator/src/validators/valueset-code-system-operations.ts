import type { TerminologyServerAttempt, UnverifiedBindingDiagnostic } from '../issues/issue-factory.js';
import { providerCodeMembership, providerFilterMembership, supportsProviderFilter, validateProviderCode, type LocalTerminologyAuthority } from './built-in-terminology-provider.js';
import { isVerifiedCodeSystemResult, normalizeKnownCodeSystemCanonical, rejectedCodeSystemDisplayResult, verifiedCodeSystemResult, type SubsumptionOutcome } from './code-system-validation-evidence.js';
import { attachInstalledSupplements, getSupplementDesignations } from './codesystem-supplement-lookup.js';
import { assessSelectedNamedMembership, importedNamedCodeRejection, isImportedNamedCodeRejection, parseMixedNamedInventory, selectedInventoryConcept } from './imported-terminology-inventory.js';
import { assessLocalDisplay, displayUnverifiedMessage } from './terminology-api-cache.js';
import { resolveCodeSystemVersion, snapshotTerminologyConfig } from './terminology-api-client-runtime.js';
import { buildUnverifiableCodeSystemResult, codeSystemCodesEquivalent, fhirVersionToPackageMajor, isAssertableCodeSystem, isDeprecatedConcept, type CodeSystemValidationIssue, type CodeSystemValidationResult, type TerminologyApiClient } from './terminology-api-client.js';
import type { FhirVersion } from './terminology-server-capabilities-probe.js';
import { assessFiniteCodeSystem, assessStoredExpansion, finiteTerminologyAuthorityFailure, hasNonEnumerableCodeGrammar } from './terminology-two-phase-expansion.js';
import { canDelegateCodeValidation, extractSnomedEditionIdentifier, hasTerminologyServer, isSnomedEditionRouteMissing, isTerminologyServerEligible, listFallbackTerminologyServers, resolveTerminologyServerForSystem } from './terminology-valueset-validate-code-request.js';
import type { ValueSetCache } from './valueset-cache.js';
import { validateCodeInCodeSystemWithFallbacks } from './valueset-code-system-validator.js';
import { findConceptInCodeSystem, isConceptInactive, resolveInactivePropertyCode, resolveStatusPropertyCode, specialV2Concept } from './valueset-package-expansion.js';
import type { ValueSetPackageLoader } from './valueset-package-loader.js';
import { createConceptFilterEvaluator, hasUnknownTerminologyModifiers, ImmutableCodeSystemCache, supportsLocalFilter, type ConceptMembership } from './valueset-package-search.js';
import { validateCodeViaTerminologyServerResult, type TerminologyServerBindingValidationResult } from './valueset-terminology-server-validation.js';
import { isExternalCodeSystem, type CodeBindingOutcome, type CodeSystem, type CodeSystemConcept, type TerminologyResolutionConfig, type TerminologyServerOverride, type TerminologyUnverifiedReason, type ValueSet, type ValueSetComposeInclude } from './valueset-types.js';

type Assessment = { kind: 'present'; concept: CodeSystemConcept }
  | { kind: 'absent'; complete: boolean }
  | { kind: 'unverified' };
const record = (value: unknown): Record<string, unknown> | undefined => value && typeof value === 'object' && !Array.isArray(value)
  ? value as Record<string, unknown> : undefined;
interface Inventory { concepts: Map<string, CodeSystemConcept | null> | null; complete?: boolean }
const inventories = new ImmutableCodeSystemCache<Inventory>();

/** Presence needs usable local facts; absence additionally needs a closed, qualified inventory. */
export function assessLocalCodeSystemAuthority(codeSystem: CodeSystem, code: string): Assessment {
  if (finiteTerminologyAuthorityFailure({ ...codeSystem, concept: [] }, 'CodeSystem', 1)
    || !['complete', 'fragment', 'example'].includes(codeSystem.content ?? '')
    || codeSystem.property !== undefined && (!Array.isArray(codeSystem.property)
      || codeSystem.property.some(property => !record(property) || typeof property.code !== 'string'))) return { kind: 'unverified' };
  const prepared = inventories.getOrCreate(codeSystem, () => ({ concepts: indexConcepts(codeSystem) }));
  const found = prepared ? indexedConcept(prepared, codeSystem, code)
    : findUsableConcept(codeSystem.concept, code, codeSystem.caseSensitive, codeSystem.url);
  if (found.kind !== 'absent') return found;
  const inventory = codeSystem.concept === undefined && codeSystem.count === 0 ? { ...codeSystem, concept: [] } : codeSystem;
  const complete = () => assessFiniteCodeSystem(inventory).coverage === 'complete';
  return { kind: 'absent', complete: prepared ? prepared.complete ??= complete() : complete() };
}

function conceptKey(codeSystem: CodeSystem, code: string): string {
  const exact = codeSystem.url === 'urn:ietf:bcp:47' ? !/^[A-Za-z0-9-]+$/.test(code) : codeSystem.caseSensitive === true;
  return exact ? `exact:${code}` : `folded:${code.toLowerCase()}`;
}

function indexedConcept(inventory: Inventory, codeSystem: CodeSystem, code: string): Assessment {
  if (!inventory.concepts) return { kind: 'unverified' };
  const selected = inventory.concepts.get(conceptKey(codeSystem, code));
  if (selected === null) return { kind: 'unverified' };
  if (!selected) return { kind: 'absent', complete: false };
  const failure = finiteTerminologyAuthorityFailure({ url: 'urn:local:concept-shape',
    concept: [{ ...selected, concept: undefined }] }, 'CodeSystem', 1);
  return failure || !usableProperties(selected.property) ? { kind: 'unverified' } : { kind: 'present', concept: selected };
}

function indexConcepts(codeSystem: CodeSystem): Inventory['concepts'] {
  if (codeSystem.concept === undefined) return new Map();
  if (!Array.isArray(codeSystem.concept)) return null;
  const concepts = new Map<string, CodeSystemConcept | null>();
  const pending: Array<{ nodes: unknown[]; offset: number }> = [{ nodes: codeSystem.concept, offset: 0 }];
  const seen = new WeakSet<object>();
  let visited = 0;
  while (pending.length) {
    const frame = pending[pending.length - 1];
    if (frame.offset === frame.nodes.length) { pending.pop(); continue; }
    if (++visited > 1_000_000 || pending.length > 128) return null;
    const concept = record(frame.nodes[frame.offset++]);
    if (!concept || seen.has(concept) || hasUnknownTerminologyModifiers(concept)) return null;
    seen.add(concept);
    if (typeof concept.code === 'string') {
      const key = conceptKey(codeSystem, concept.code);
      concepts.set(key, concepts.has(key) ? null : concept as unknown as CodeSystemConcept);
    }
    if (concept.concept !== undefined) {
      if (!Array.isArray(concept.concept)) return null;
      pending.push({ nodes: concept.concept, offset: 0 });
    }
  }
  return concepts;
}

function findUsableConcept(input: unknown, code: string, caseSensitive?: boolean, system?: string): Assessment {
  if (input === undefined) return { kind: 'absent', complete: false };
  if (!Array.isArray(input)) return { kind: 'unverified' };
  const pending: Array<{ nodes: unknown[]; offset: number }> = [{ nodes: input, offset: 0 }];
  const seen = new WeakSet<object>();
  let selected: CodeSystemConcept | undefined;
  let visited = 0;
  while (pending.length) {
    const frame = pending[pending.length - 1];
    if (frame.offset === frame.nodes.length) { pending.pop(); continue; }
    if (++visited > 1_000_000 || pending.length > 128) return { kind: 'unverified' };
    const concept = record(frame.nodes[frame.offset++]);
    if (!concept || seen.has(concept)) return { kind: 'unverified' };
    seen.add(concept);
    if (hasUnknownTerminologyModifiers(concept)) return { kind: 'unverified' };
    if (typeof concept.code === 'string' && codeSystemCodesEquivalent(concept.code, code, caseSensitive, system)) {
      if (selected) return { kind: 'unverified' };
      const failure = finiteTerminologyAuthorityFailure({ url: 'urn:local:concept-shape',
        concept: [{ ...concept, concept: undefined }] }, 'CodeSystem', 1);
      if (failure || !usableProperties(concept.property)) return { kind: 'unverified' };
      selected = concept as unknown as CodeSystemConcept;
    }
    if (concept.concept !== undefined) {
      if (!Array.isArray(concept.concept)) return { kind: 'unverified' };
      pending.push({ nodes: concept.concept, offset: 0 });
    }
  }
  return selected ? { kind: 'present', concept: selected } : { kind: 'absent', complete: false };
}

function usableProperties(input: unknown): boolean {
  if (input === undefined) return true;
  return Array.isArray(input) && input.every(raw => {
    const property = record(raw);
    return !!property && typeof property.code === 'string' && !hasUnknownTerminologyModifiers(property)
      && Object.keys(property).filter(key => key.startsWith('value') && property[key] !== undefined).length === 1
      && (property.valueCode === undefined || typeof property.valueCode === 'string')
      && (property.valueString === undefined || typeof property.valueString === 'string')
      && (property.valueBoolean === undefined || typeof property.valueBoolean === 'boolean');
  });
}

const SNOMED_UNDATED_EDITION_URI = /^https?:\/\/snomed\.info\/sct\/(\d+)\/?$/i;
const SNOMED_DATED_EDITION_URI = /^https?:\/\/snomed\.info\/sct\/(\d+)\/version\/\d{8}\/?$/i;

/**
 * Per HL7 SNOMED CT FHIR URI rules, an undated edition URI (e.g. US Edition
 * `http://snomed.info/sct/731000124108`) matches a dated release of the exact
 * same edition (`http://snomed.info/sct/731000124108/version/20240901`), while
 * two distinct dates or two distinct editions never match.
 */
export function snomedEditionVersionsCompatible(
  system: string,
  candidateVersion: string | undefined,
  requestedVersion: string | undefined,
): boolean {
  if (!requestedVersion) return true;
  if (!candidateVersion) return false;
  if (candidateVersion === requestedVersion) return true;
  if (normalizeKnownCodeSystemCanonical(system) !== 'http://snomed.info/sct') return false;
  const candidateEdition = extractSnomedEditionIdentifier(candidateVersion);
  const requestedEdition = extractSnomedEditionIdentifier(requestedVersion);
  if (!candidateEdition || candidateEdition !== requestedEdition) return false;
  return (SNOMED_UNDATED_EDITION_URI.test(candidateVersion) && SNOMED_DATED_EDITION_URI.test(requestedVersion))
    || (SNOMED_DATED_EDITION_URI.test(candidateVersion) && SNOMED_UNDATED_EDITION_URI.test(requestedVersion));
}

/** A complete captured expansion can answer a filter without claiming complete concept properties. */
export function qualifiedExpansionMembership(valueSet: ValueSet, codeSystem: CodeSystem,
  code: string, version: string | undefined): boolean | null {
  if (!version || !snomedEditionVersionsCompatible(codeSystem.url, codeSystem.version, version) || typeof codeSystem.caseSensitive !== 'boolean') return null;
  // This fallback has no nested definition resolver to establish expression closure.
  if (hasNonEnumerableCodeGrammar(codeSystem)
    && [...(valueSet.compose?.include ?? []), ...(valueSet.compose?.exclude ?? [])].some(entry => entry.valueSet?.length)) return null;
  const expansion = assessStoredExpansion(valueSet, undefined, [codeSystem]);
  if (expansion?.coverage !== 'complete') return null;
  const canonical = normalizeKnownCodeSystemCanonical(codeSystem.url);
  const concepts = expansion.concepts.filter(concept => concept.system
    && normalizeKnownCodeSystemCanonical(concept.system) === canonical);
  if (concepts.some(concept => !concept.version)) return null;
  const declared = new Set<string>();
  for (const parameter of valueSet.expansion?.parameter ?? []) {
    if (!['system-version', 'check-system-version'].includes(parameter.name)) continue;
    const value = parameter.valueUri ?? parameter.valueString;
    if (typeof value !== 'string') return null;
    const [system, edition, extra] = value.split('|');
    if (normalizeKnownCodeSystemCanonical(system) !== canonical) continue;
    if (!edition || extra !== undefined) return null;
    declared.add(edition);
  }
  const hasMatchingDeclared = (target: string): boolean =>
    declared.has(target) || [...declared].some(item => snomedEditionVersionsCompatible(canonical, item, target));
  if (declared.size && concepts.some(concept => !hasMatchingDeclared(concept.version!))) return null;
  if (!concepts.some(concept => snomedEditionVersionsCompatible(canonical, concept.version, version)) && !hasMatchingDeclared(version)) return null;
  return concepts.some(concept => snomedEditionVersionsCompatible(canonical, concept.version, version)
    && codeSystemCodesEquivalent(concept.code, code, codeSystem.caseSensitive, canonical));
}

type Loader = Pick<ValueSetPackageLoader, 'loadValueSetResource' | 'loadCodeSystemForValueSet'>
  & Partial<Pick<ValueSetPackageLoader, 'loadLocalTerminologyAuthority' | 'providerSnapshotForContext' | 'getComposeSystems'>>;
export type LocalFilteredBinding = { kind: 'not-applicable' }
  | { kind: 'evaluated'; outcome: CodeBindingOutcome; reason: TerminologyUnverifiedReason;
    localExpansion: UnverifiedBindingDiagnostic['localExpansion'];
    evidencedCodeSystemVersion?: string; usedProvider?: boolean };
type Membership = ConceptMembership;
interface DefinitionGraph {
  definitions: Map<string, ValueSet | null>;
  selections: Map<ValueSetComposeInclude, LocalTerminologyAuthority | null>;
  entries: Array<{ vs: ValueSet; entry: ValueSetComposeInclude; candidate: boolean }>;
  editions: Set<string | undefined>;
  hasFilters: boolean;
  unsupported: boolean;
  failedLookup: boolean;
  hasLocalConcepts: boolean;
}
interface ResolutionContext {
  loader: Loader; code: string; canonical: string; fhirVersion?: FhirVersion;
  graph: DefinitionGraph; evaluateFilter: ReturnType<typeof createConceptFilterEvaluator>;
}
function entryVersion(entry: ValueSetComposeInclude): string | undefined {
  const version = entry.version ?? entry.system?.split('|')[1];
  return version === '*' ? undefined : version;
}
function union(values: Membership[]): Membership {
  return values.includes(true) ? true : values.includes(null) ? null : false;
}
function intersection(values: Membership[]): Membership {
  return values.includes(false) ? false : !values.length || values.includes(null) ? null : true;
}
function matchesDefinition(cs: CodeSystem | null, system: string, version?: string): cs is CodeSystem {
  return Boolean(cs && normalizeKnownCodeSystemCanonical(cs.url) === system
    && snomedEditionVersionsCompatible(system, cs.version, version) && isAssertableCodeSystem(cs) && !modified(cs)
    && !finiteTerminologyAuthorityFailure({ ...cs, concept: [] }, 'CodeSystem', 1));
}
function modified(value: unknown): boolean {
  return hasUnknownTerminologyModifiers(value as Record<string, unknown>);
}

/** Each edition is evaluated through the complete compose before alternatives unite. */
export async function resolveUnversionedLocalFilteredBinding(
  loader: Loader, code: string, system: string | undefined, reference: string, fhirVersion?: FhirVersion,
): Promise<LocalFilteredBinding> {
  if (!loader.loadValueSetResource || !loader.loadCodeSystemForValueSet) return { kind: 'not-applicable' };
  if (!system) {
    const systems = await loader.getComposeSystems?.(reference, fhirVersion);
    if (systems?.length !== 1) return { kind: 'not-applicable' };
    system = systems[0];
  }
  const graph: DefinitionGraph = { definitions: new Map(), selections: new Map(), entries: [], editions: new Set(),
    hasFilters: false, unsupported: false, failedLookup: false, hasLocalConcepts: false };
  const context: ResolutionContext = { loader, code, canonical: normalizeKnownCodeSystemCanonical(system), fhirVersion,
    graph, evaluateFilter: createConceptFilterEvaluator() };
  await discover(context, reference, new Set(), true);
  const root = graph.definitions.get(reference);
  if (!graph.hasFilters && graph.definitions.size === 1 && root && !root.compose?.exclude?.length
    && !finiteTerminologyAuthorityFailure(root, 'ValueSet', 250_000)
    && !root.compose?.include?.some(entry => entry.valueSet?.length)
    && graph.entries.some(({ entry }) => entry.concept?.some(concept => concept.code === code))) {
    return { kind: 'not-applicable' };
  }
  let hasProvider = false;
  let hasInsensitive = context.canonical === 'urn:ietf:bcp:47';
  for (const { vs, entry, candidate } of graph.entries) {
    const version = entryVersion(entry);
    const selected = await loadDefinition(context, vs, version);
    graph.selections.set(entry, selected);
    const provider = loader.providerSnapshotForContext?.(selected, fhirVersion);
    hasProvider ||= Boolean(provider);
    hasInsensitive ||= selected?.kind === 'code-system' && selected.codeSystem.caseSensitive !== true;
    if (entry.filter?.some(filter => provider ? !supportsProviderFilter(provider, filter)
      : !supportsLocalFilter(selected?.kind === 'code-system' ? selected.codeSystem : null, filter))) graph.unsupported = true;
    if (candidate) graph.editions.add(version ?? (selected?.kind === 'code-system' ? selected.codeSystem.version : undefined));
  }
  if (!graph.hasFilters && !hasProvider && !hasInsensitive) return { kind: 'not-applicable' };
  if (!graph.editions.size) graph.editions.add(undefined);
  const membership = union(await Promise.all([...graph.editions].map(edition => matchesValueSet(context, reference, edition, new Set()))));
  const concreteEditions = [...graph.editions].filter((edition): edition is string => Boolean(edition));
  const evidencedCodeSystemVersion = graph.editions.size === 1 && concreteEditions.length === 1
    ? concreteEditions[0]
    : undefined;
  return { kind: 'evaluated', outcome: membership === null ? 'unverified' : membership ? 'valid' : 'invalid',
    reason: graph.failedLookup ? 'validation-error' : graph.unsupported ? 'unsupported-filter' : 'unenumerable-system-include',
    localExpansion: graph.hasLocalConcepts ? 'incomplete' : 'none',
    ...(evidencedCodeSystemVersion ? { evidencedCodeSystemVersion } : {}),
    ...(hasProvider ? { usedProvider: true } : {}) };
}
async function discover(context: ResolutionContext, url: string, visited: Set<string>, candidatePath: boolean): Promise<void> {
  const { graph, loader, canonical, fhirVersion } = context;
  if (visited.has(url) || visited.size >= 20) { if (candidatePath) graph.editions.add(undefined); return; }
  let vs = graph.definitions.get(url);
  if (vs === undefined) {
    try { vs = await loader.loadValueSetResource(url, fhirVersion); }
    catch { graph.failedLookup = true; vs = null; }
    const [canonicalUrl, version] = url.split('|');
    if (!vs || vs.url !== canonicalUrl || (version && vs.version !== version)) vs = null;
    graph.definitions.set(url, vs);
  }
  if (!vs) { if (candidatePath) graph.editions.add(undefined); return; }
  const next = new Set(visited).add(url);
  for (const [entries, including] of [[vs.compose?.include ?? [], true], [vs.compose?.exclude ?? [], false]] as const) for (const entry of entries) {
    if (!entry || typeof entry !== 'object') { graph.hasFilters = true; graph.editions.add(undefined); continue; }
    const matchingSystem = Boolean(entry.system && normalizeKnownCodeSystemCanonical(entry.system.split('|')[0]) === canonical);
    for (const filter of entry.filter ?? []) {
      graph.hasFilters = true;
      if ((!entry.system || matchingSystem) && (!filter
        || (filter.property === 'concept' ? !supportsLocalFilter(null, filter)
          : !entry.system || !['=', 'in'].includes(filter.op)))) graph.unsupported = true;
    }
    if (matchingSystem) {
      if (entry.concept?.length) graph.hasLocalConcepts = true;
      graph.entries.push({ vs, entry, candidate: candidatePath && including });
    }
    for (const nested of entry.valueSet ?? []) await discover(context, nested, next, candidatePath && including && (!entry.system || matchingSystem));
  }
}
async function loadDefinition(context: ResolutionContext, vs: ValueSet, version?: string): Promise<LocalTerminologyAuthority | null> {
  try {
    const selected = context.loader.loadLocalTerminologyAuthority
      ? await context.loader.loadLocalTerminologyAuthority(context.canonical, context.fhirVersion, version, vs)
      : await context.loader.loadCodeSystemForValueSet(vs, context.canonical, context.fhirVersion, version)
        .then(codeSystem => codeSystem ? { kind: 'code-system' as const, codeSystem } : null);
    if (selected?.kind === 'provider') return !version && context.loader.providerSnapshotForContext?.(selected, context.fhirVersion) ? selected : null;
    const cs = selected?.codeSystem ?? null;
    if (!matchesDefinition(cs, context.canonical, version)) return null;
    if (cs.concept?.length) context.graph.hasLocalConcepts = true;
    return selected;
  } catch { context.graph.failedLookup = true; return null; }
}
async function matchesValueSet(context: ResolutionContext, url: string, edition: string | undefined, visited: Set<string>): Promise<Membership> {
  if (visited.has(url) || visited.size >= 20) return null;
  const vs = context.graph.definitions.get(url);
  if (!vs?.compose?.include?.length || modified(vs) || modified(vs.compose)) return null;
  const next = new Set(visited).add(url);
  const included = union(await Promise.all(vs.compose.include.map(entry => matchesEntry(context, vs, entry, edition, next))));
  if (included === false) return false;
  const excluded = union(await Promise.all((vs.compose.exclude ?? []).map(entry => matchesEntry(context, vs, entry, edition, next))));
  if (excluded === true) return false;
  const authority = context.graph.entries.filter(owner => owner.vs === vs)
    .map(owner => context.graph.selections.get(owner.entry))
    .find(selected => selected?.kind === 'code-system' && (!edition || selected.codeSystem.version === edition));
  const inactiveAuthority = authority ?? context.graph.entries
    .map(owner => context.graph.selections.get(owner.entry))
    .find(selected => selected?.kind === 'code-system' && (!edition || selected.codeSystem.version === edition));
  if (vs.compose.inactive === false && inactiveAuthority?.kind === 'code-system') {
    const concept = findConceptInCodeSystem(inactiveAuthority.codeSystem.concept, context.code);
    if (concept && isConceptInactive(concept, inactiveAuthority.codeSystem)) return false;
  }
  if (included === true && excluded === false) return true;
  return authority?.kind === 'code-system'
    ? qualifiedExpansionMembership(vs, authority.codeSystem, context.code, edition) : null;
}
async function matchesEntry(context: ResolutionContext, vs: ValueSet, entry: ValueSetComposeInclude, edition: string | undefined, visited: Set<string>): Promise<Membership> {
  if (modified(entry)) return null;
  const piped = entry.system?.split('|')[1];
  if (piped && entry.version && piped !== entry.version) return null;
  const { canonical, code, graph, evaluateFilter } = context;
  const constraints: Membership[] = [];
  const pinned = entryVersion(entry);
  if (entry.system) {
    if (normalizeKnownCodeSystemCanonical(entry.system.split('|')[0]) !== canonical) return false;
    if (pinned && edition && !snomedEditionVersionsCompatible(canonical, pinned, edition)) return false;
    if (pinned && !edition) constraints.push(null);
    let selected = graph.selections.get(entry) ?? null;
    // An unpinned clause must speak for this edition in its own source scope.
    if (edition && !pinned && (selected?.kind !== 'code-system' || !snomedEditionVersionsCompatible(canonical, selected.codeSystem.version, edition)))
      selected = await loadDefinition(context, vs, edition);
    const cs = selected?.kind === 'code-system' ? selected.codeSystem : null;
    const usable = matchesDefinition(cs, canonical, pinned ?? edition) ? cs : null;
    if (entry.concept?.length) constraints.push(entry.concept.some(concept =>
      codeSystemCodesEquivalent(concept.code, code, usable ? usable.caseSensitive : true, canonical)));
    const provider = !pinned && !edition ? context.loader.providerSnapshotForContext?.(selected, context.fhirVersion) : null;
    if (!entry.concept?.length && !entry.filter?.length) {
      const authority = usable ? assessLocalCodeSystemAuthority(usable, code) : null;
      constraints.push(provider ? providerCodeMembership(provider, code) : authority?.kind === 'present' ? true
        : authority?.kind === 'absent' && authority.complete ? false : null);
    }
    for (const filter of entry.filter ?? []) constraints.push(provider ? providerFilterMembership(provider, code, filter)
      : usable ? evaluateFilter(usable, code, filter) : null);
  } else if (entry.concept?.length || entry.version || entry.filter?.length) constraints.push(null);
  for (const nested of entry.valueSet ?? []) constraints.push(await matchesValueSet(context, nested, edition, visited));
  return intersection(constraints);
}

interface LocalCodeSystemValidationDeps {
  cache: ValueSetCache;
  packageLoader: ValueSetPackageLoader;
}

export async function validateCodeInLocalCodeSystem(
  deps: LocalCodeSystemValidationDeps,
  code: string,
  system: string,
  display?: string,
  fhirVersion?: FhirVersion,
  codeSystemVersion?: string,
  displayLanguage?: string,
): Promise<CodeSystemValidationResult | null> {
  return deps.cache.sourceContexts.run(fhirVersion, async () => {
    const selected = deps.packageLoader.loadLocalTerminologyAuthority
      ? await deps.packageLoader.loadLocalTerminologyAuthority(system, fhirVersion, codeSystemVersion) : undefined;
    if (selected?.kind === 'provider') {
      const provider = deps.packageLoader.providerSnapshotForContext(selected, fhirVersion);
      return provider ? validateProviderCode(provider, code, display, displayLanguage) : null;
    }
    const codeSystem = selected === undefined ? await resolveLocalCodeSystem(deps, system, fhirVersion, codeSystemVersion)
      : selected?.kind === 'code-system' ? selected.codeSystem : null;
    if (!codeSystem || !isAssertableCodeSystem(codeSystem)) return null;

    const inventory = parseMixedNamedInventory(codeSystem);
    if (inventory.kind === 'unverified') return null;
    const ordinary = inventory.kind === 'not-mixed-import' ? assessLocalCodeSystemAuthority(codeSystem, code) : undefined;
    if (ordinary?.kind === 'unverified') return null;
    let concept: CodeSystemConcept | undefined | null;
    if (inventory.kind === 'named-inventory') {
      const family = deps.cache.sourceContexts.context()?.fhirVersion;
      if (family !== 'R4' && family !== 'R5' && family !== 'R6') return null;
      const membership = assessSelectedNamedMembership(inventory.definition, {
        sourceScopeKey: deps.cache.sourceContexts.key(''), fhirFamily: family,
        selectedCanonical: codeSystem.url, selectedBusinessVersion: codeSystem.version ?? '',
        requestedCanonical: system, requestedBusinessVersion: codeSystemVersion,
        defaultSelection: selected?.kind === 'code-system' ? 'selected-by-existing-loader' : 'not-established',
      }, code);
      if (membership.kind === 'unverified') return null;
      if (membership.kind === 'absent-named-concept') return importedNamedCodeRejection(membership, code) ?? null;
      concept = selectedInventoryConcept(membership);
    } else concept = (ordinary?.kind === 'present' ? ordinary.concept : null) ?? specialV2Concept(system, code);
    const finalize = (result: CodeSystemValidationResult): CodeSystemValidationResult =>
      inventory.kind === 'named-inventory' ? verifiedCodeSystemResult(result) : result;
    if (!concept) {
      const grammar = hasNonEnumerableCodeGrammar(codeSystem);
      const incompleteCodeSystem = ordinary?.kind === 'absent' ? !ordinary.complete : codeSystem.content !== 'complete' || grammar;
      return {
        valid: false,
        reason: 'code-unknown',
        incompleteCodeSystem,
        message:
          `Unknown code '${code}' in CodeSystem '${system}'` +
          `${codeSystem.version ? ` version '${codeSystem.version}'` : ''}` +
          (grammar ? '; the named concepts do not cover the CodeSystem compositional grammar' : incompleteCodeSystem
            ? '; the local CodeSystem inventory does not establish absence, so the code may exist outside the listed concepts'
            : ''),
      };
    }

    const { inactive, issues: lifecycleIssues } = localConceptLifecycle(codeSystem, concept, code);

    if (display && typeof deps.packageLoader.getPackageDirectories === 'function') {
      await attachInstalledSupplements(codeSystem, deps.packageLoader.getPackageDirectories());
    }
    const rawAssessment = display ? assessLocalDisplay(codeSystem, concept, display, displayLanguage) : undefined;
    const nonExhaustiveSupplement = rawAssessment?.outcome === 'mismatch'
      && (codeSystem.content === 'not-present' || codeSystem.content === 'fragment')
      && getSupplementDesignations(codeSystem, concept.code).length > 0;
    const assessment = nonExhaustiveSupplement
      ? { ...rawAssessment, outcome: 'unverified' as const }
      : rawAssessment;
    if (assessment?.outcome === 'unverified') return finalize({
      valid: true, reason: 'display-unverified', display: concept.display, displayLanguage,
      ...(inactive ? { inactive: true } : {}),
      issues: [{ severity: assessment.defaultMatch ? 'information' : 'warning', code: 'display-unverified',
        message: displayUnverifiedMessage({ code, system, display, version: codeSystemVersion }, displayLanguage),
        source: 'local-code-system' }, ...lifecycleIssues],
    });
    if (assessment?.outcome === 'mismatch') {
      const acceptedDisplays = assessment.displays;
      const expectedDisplay = acceptedDisplays[0];
      const message = (
        (assessment.inactiveMatch ? `Inactive Display Name '${display}' for ${system}#${code}. `
          : `Wrong Display Name '${display}' for ${system}#${code}. `) +
        `Valid display is '${expectedDisplay}'`
      );
      return finalize(rejectedCodeSystemDisplayResult({
        valid: false,
        reason: 'display-mismatch',
        display: expectedDisplay,
        message,
        ...(inactive ? { inactive: true } : {}),
        issues: [{
          severity: 'error',
          code: 'invalid-display',
          message,
          source: 'local-code-system',
        }, ...lifecycleIssues],
      }));
    }

    return finalize({
      valid: true,
      display: concept.display,
      ...(inactive ? { inactive: true } : {}),
      ...(lifecycleIssues.length > 0 ? { issues: lifecycleIssues } : {}),
    });
  });
}

function localConceptLifecycle(
  codeSystem: CodeSystem,
  concept: CodeSystemConcept,
  code: string,
): { inactive: boolean; issues: CodeSystemValidationIssue[] } {
  const properties = concept.property ?? [];
  const statusCode = resolveStatusPropertyCode(codeSystem);
  const { inactive, expression } = localInactiveProperty(concept, codeSystem);
  const statusIndex = properties.findIndex(property => property.code === statusCode);
  const status = properties[statusIndex];
  const retired = inactive && (status?.valueCode ?? status?.valueString) === 'retired';
  const issues: CodeSystemValidationIssue[] = [];
  if (retired) {
    issues.push({
      severity: 'warning',
      code: 'code-comment',
      message: `The concept '${code}' has a status of retired and inactive and its use should be reviewed`,
      expression: [`property[${statusIndex}].${status?.valueCode !== undefined ? 'valueCode' : 'valueString'}`],
      source: 'local-code-system',
    });
  } else if (inactive) {
    issues.push({
      severity: 'warning',
      code: 'code-comment',
      message: `The concept '${code}' has a status of inactive and its use should be reviewed`,
      expression,
      source: 'local-code-system',
    });
  }
  if (isDeprecatedConcept(concept)) {
    issues.push({
      severity: 'warning',
      code: 'code-deprecated',
      message: `The concept '${code}' is deprecated and its use should be reviewed`,
      source: 'local-code-system',
    });
  }
  return { inactive, issues };
}

function localInactiveProperty(
  concept: CodeSystemConcept,
  codeSystem?: CodeSystem,
): { inactive: boolean; expression?: string[] } {
  const statusCode = resolveStatusPropertyCode(codeSystem);
  const inactiveCode = resolveInactivePropertyCode(codeSystem);
  // SDK 6.9.11's two-argument isInactive returns at the first recognized property, including false.
  for (const [index, property] of (concept.property ?? []).entries()) {
    if (property.code === 'status' || property.code === statusCode) {
      const status = property.valueCode ?? property.valueString;
      if (typeof status === 'string') return {
        inactive: status === 'inactive' || status === 'retired',
        expression: [`property[${index}].${property.valueCode !== undefined ? 'valueCode' : 'valueString'}`],
      };
    }
    if (property.code === 'inactive' || property.code === inactiveCode) {
      if (typeof property.valueBoolean === 'boolean') return {
        inactive: property.valueBoolean,
        expression: [`property[${index}].valueBoolean`],
      };
      if (typeof property.valueCode === 'string') return {
        inactive: property.valueCode === 'true',
        expression: [`property[${index}].valueCode`],
      };
    }
  }
  return { inactive: false };
}

async function resolveLocalCodeSystem(
  deps: LocalCodeSystemValidationDeps,
  system: string,
  fhirVersion?: FhirVersion,
  requestedVersion?: string,
): Promise<CodeSystem | null> {
  if (!requestedVersion) {
    return deps.cache.getCodeSystem(system)
      ?? deps.cache.getCodeSystemFile(system)
      ?? await deps.packageLoader.loadCodeSystem(
        system,
        fhirVersionToPackageMajor(fhirVersion),
      );
  }

  const versionedKey = `${system}|${requestedVersion}`;
  const cached = [
    deps.cache.getCodeSystem(versionedKey),
    deps.cache.getCodeSystemFile(versionedKey),
    deps.cache.getCodeSystem(system),
    deps.cache.getCodeSystemFile(system),
  ].find(candidate => candidate?.version === requestedVersion);
  if (cached) return cached;

  const loaded = await deps.packageLoader.loadCodeSystem(
    system,
    fhirVersionToPackageMajor(fhirVersion),
    requestedVersion,
  );
  return loaded?.version === requestedVersion ? loaded : null;
}

export class ValueSetCodeSystemOperations {
  constructor(private readonly dependencies: {
    apiClient: TerminologyApiClient;
    cache: ValueSetCache;
    getResolutionConfig: () => TerminologyResolutionConfig;
    packageLoader: ValueSetPackageLoader;
  }) {}

  isExternal(system: string, fhirVersion?: FhirVersion): boolean {
    return isExternalCodeSystem(system) || (this.dependencies.getResolutionConfig().servers ?? []).some(server =>
      isTerminologyServerEligible(server, fhirVersion) && server.preferredSystems?.includes(system));
  }

  resolveServer(
    system?: string,
    fhirVersion?: FhirVersion,
    codeSystemVersion?: string,
  ): TerminologyServerOverride | undefined {
    const config = this.dependencies.getResolutionConfig();
    return resolveTerminologyServerForSystem(
      config, system, codeSystemVersion, fhirVersion,
    );
  }

  hasServer(override?: { url: string }, fhirVersion?: FhirVersion): boolean {
    const config = this.dependencies.getResolutionConfig();
    return canDelegateCodeValidation(config)
      && hasTerminologyServer(config, override, fhirVersion);
  }

  async validateViaServer(options: {
    code: string;
    system?: string;
    valueSetUrl: string;
    bindingStrength?: 'required' | 'extensible' | 'preferred' | 'example';
    override?: TerminologyServerOverride;
    fhirVersion?: FhirVersion;
    codeSystemVersion?: string;
    attempts?: TerminologyServerAttempt[];
  }): Promise<CodeBindingOutcome> {
    return (await this.validateViaServerResult(options)).outcome;
  }

  async validateViaServerResult(options: {
    code: string;
    system?: string;
    valueSetUrl: string;
    bindingStrength?: 'required' | 'extensible' | 'preferred' | 'example';
    override?: TerminologyServerOverride;
    fhirVersion?: FhirVersion;
    codeSystemVersion?: string;
    attempts?: TerminologyServerAttempt[];
  }): Promise<TerminologyServerBindingValidationResult> {
    const config = this.dependencies.getResolutionConfig();
    return validateCodeViaTerminologyServerResult({
      apiClient: this.dependencies.apiClient,
      packageLoader: this.dependencies.packageLoader,
      hasTerminologyServer: candidate => this.hasServer(candidate, options.fhirVersion),
      code: options.code,
      system: options.system,
      valueSetUrl: options.valueSetUrl,
      bindingStrength: options.bindingStrength,
      override: options.override,
      fhirVersion: options.fhirVersion,
      codeSystemVersion: options.codeSystemVersion,
      attempts: options.attempts,
      fallbackServers: listFallbackTerminologyServers(
        config,
        options.override,
        options.system,
        options.codeSystemVersion,
        options.fhirVersion,
      ),
    });
  }

  async validate(
    code: string,
    system: string,
    display?: string,
    fhirVersion?: FhirVersion,
    codeSystemVersion?: string,
    displayLanguage?: string,
  ): Promise<CodeSystemValidationResult> {
    const resolutionConfig = snapshotTerminologyConfig(this.dependencies.getResolutionConfig());
    const selectedVersion = resolveCodeSystemVersion(resolutionConfig, system, codeSystemVersion);
    const localResult = await this.validateLocal(
      code,
      system,
      display,
      fhirVersion,
      selectedVersion,
      displayLanguage,
    );
    const frozenSnapshot = Boolean(this.dependencies.cache.sourceContexts.context()?.terminologySnapshotSha256);
    const external = isExternalCodeSystem(system);
    const verifiedLocal = Boolean(localResult && (
      isImportedNamedCodeRejection(localResult, code, system, fhirVersion, selectedVersion)
      || isVerifiedCodeSystemResult(localResult)
    ));
    const acceptLocalBeforeServer = Boolean(localResult && (
      frozenSnapshot
      || verifiedLocal
      || (localResult.valid && (
        !external
        || (resolutionConfig.strategy !== 'server-first' && localResult.reason !== 'display-unverified')
      ))
    ));
    if (localResult && acceptLocalBeforeServer) {
      return localResult;
    }
    if (localResult && (!external || !canDelegateCodeValidation(resolutionConfig))) {
      if (localResult.valid) return localResult;
      return buildUnverifiableCodeSystemResult(
        code, system, localResult, resolutionConfig, selectedVersion, fhirVersion,
      ) ?? localResult;
    }
    if (!localResult && frozenSnapshot) return {
      valid: true,
      reason: 'snapshot-unavailable',
      message: 'The selected terminology snapshot has no complete authority for this CodeSystem; membership remains unverified.',
    };
    const delegateVersionedMissing = Boolean(selectedVersion)
      && canDelegateCodeValidation(resolutionConfig)
      && hasTerminologyServer(resolutionConfig, undefined, fhirVersion);
    if (!localResult && !delegateVersionedMissing && !isExternalCodeSystem(system) && !(resolutionConfig.servers ?? []).some(server =>
      isTerminologyServerEligible(server, fhirVersion) && server.preferredSystems?.includes(system))) return { valid: true };
    if (!canDelegateCodeValidation(resolutionConfig)) return {
      valid: true,
      reason: 'delegation-disabled',
      message: 'CodeSystem membership was not verified because terminology code validation delegation is disabled.',
    };

    const primaryOverride = resolveTerminologyServerForSystem(resolutionConfig, system, selectedVersion, fhirVersion);
    if (
      isSnomedEditionRouteMissing(system, selectedVersion, primaryOverride)
      || !hasTerminologyServer(resolutionConfig, primaryOverride, fhirVersion)
    ) {
      if (localResult) {
        return buildUnverifiableCodeSystemResult(
          code, system, localResult, resolutionConfig, selectedVersion, fhirVersion,
        ) ?? localResult;
      }
      return buildUnverifiableCodeSystemResult(
        code,
        system,
        { valid: false, reason: 'code-unknown' },
        resolutionConfig,
        selectedVersion,
        fhirVersion,
      ) ?? {
        valid: true,
        reason: 'no-server',
        message: 'CodeSystem membership was not verified because no enabled terminology server is available for this FHIR release.',
      };
    }

    const result = await validateCodeInCodeSystemWithFallbacks({
      apiClient: this.dependencies.apiClient,
      code,
      codeSystemVersion: selectedVersion,
      display,
      displayLanguage,
      fhirVersion,
      primaryOverride,
      resolutionConfig,
      system,
    });
    if (localResult && result.reason === 'server-failure') {
      return buildUnverifiableCodeSystemResult(
        code, system, localResult, resolutionConfig, selectedVersion, fhirVersion,
      ) ?? localResult;
    }
    return buildUnverifiableCodeSystemResult(
      code, system, result, resolutionConfig, selectedVersion, fhirVersion,
    ) ?? result;
  }

  validateLocal(
    code: string,
    system: string,
    display?: string,
    fhirVersion?: FhirVersion,
    codeSystemVersion?: string,
    displayLanguage?: string,
  ): Promise<CodeSystemValidationResult | null> {
    return validateCodeInLocalCodeSystem(
      { cache: this.dependencies.cache, packageLoader: this.dependencies.packageLoader },
      code,
      system,
      display,
      fhirVersion,
      resolveCodeSystemVersion(this.dependencies.getResolutionConfig(), system, codeSystemVersion),
      displayLanguage,
    );
  }

  async resolveSubsumption(system: string, codeA: string, codeB: string): Promise<SubsumptionOutcome> {
    const config = this.dependencies.getResolutionConfig();
    // The transport has no version parameter, so it cannot answer for an explicit default edition.
    if (resolveCodeSystemVersion(config, system) !== undefined) return 'unknown';
    const override = this.resolveServer(system);
    if (!this.hasServer(override)) return 'unknown';
    const primary = await this.dependencies.apiClient.subsumes(system, codeA, codeB, override);
    if (primary !== 'unknown') return primary;
    for (const fallback of listFallbackTerminologyServers(config, override, system)) {
      const candidate = await this.dependencies.apiClient.subsumes(system, codeA, codeB, fallback);
      if (candidate !== 'unknown') return candidate;
    }
    return 'unknown';
  }
}
