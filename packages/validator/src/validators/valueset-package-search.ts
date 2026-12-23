import { createHash } from 'node:crypto';
import { promises as fs, type BigIntStats, type Dirent } from 'node:fs';
import * as path from 'node:path';
import { types } from 'node:util';
import { BoundedLruCache } from '../cache/bounded-lru-cache.js';
import { pinnedCanonicalSourceDir } from '../package/canonical-pin-context.js';
import { reportUnreadablePackageStore } from '../package/canonical-pin-store.js';
import { normalizeKnownCodeSystemCanonical } from './code-system-validation-evidence.js';
import { findImportedInventoryConcept } from './imported-terminology-inventory.js';
import { PackageCanonicalIndex, type CanonicalDeclaration } from './valueset-package-canonical-index.js';
import { canMatchDeclaredPropertyFilter, ExactVersionMatch, isBetterPackageCandidate, isCanonicalAuthorityPackage, propertyFilterMembership, type CodeSystem, type FhirVersion, type PackageMatchCandidate, type ValueSetComposeInclude } from './valueset-types.js';

const weights = new WeakMap<object, number>();
const uncached = new WeakSet<object>();
const immutableTerminologyObjects = new WeakSet<object>();
// Complete catalogs can exceed the small-definition budget (LOINC is about
// 40 MiB by this estimate). Bound admission separately from total retention.
const MAX_DEFINITION_BYTES = 48 * 1024 * 1024;
const MAX_CACHE_BYTES = 64 * 1024 * 1024;
const MAX_NODES = 250_000;
const MAX_ENTRIES = 64;

export function isImmutableTerminologyObject(value: object): boolean {
  return immutableTerminologyObjects.has(value);
}

/** A package decoder owns these JSON objects; callers' mutable definitions stay live. */
export function prepareDecodedCodeSystem<T>(value: T): T {
  if (!value || typeof value !== 'object' || types.isProxy(value)) return value;
  const rt = Object.getOwnPropertyDescriptor(value, 'resourceType')?.value;
  if (rt !== 'CodeSystem' && rt !== 'ValueSet') return value;
  const graph = inspectMetadata(value, false);
  if (!graph) return value;
  for (const object of graph.objects) Object.freeze(object);
  immutableTerminologyObjects.add(value);
  if (rt === 'ValueSet') {
    const expansion = (value as { expansion?: unknown }).expansion;
    if (expansion && typeof expansion === 'object' && !Array.isArray(expansion)) {
      immutableTerminologyObjects.add(expansion);
    }
  }
  weights.set(value, graph.weight);
  return value;
}

/** Cache derived catalog facts only, never code-validation verdicts or mutable inputs. */
export class ImmutableCodeSystemCache<T> {
  private readonly entries = new Map<CodeSystem, { value: T; weight: number }>();
  private bytes = 0;

  getOrCreate(codeSystem: CodeSystem, create: () => T): T | undefined {
    if (types.isProxy(codeSystem) || !Object.isFrozen(codeSystem) || uncached.has(codeSystem)) return undefined;
    let weight = weights.get(codeSystem);
    if (weight === undefined) {
      const graph = inspectMetadata(codeSystem, true);
      if (!graph) {
        // A rejected admission never caches a verdict. Even if nested data later changes,
        // ordinary validation stays live without repeatedly probing the same oversized graph.
        uncached.add(codeSystem);
        return undefined;
      }
      weight = graph.weight;
      weights.set(codeSystem, weight);
    }
    const known = this.entries.get(codeSystem);
    if (known) {
      this.entries.delete(codeSystem);
      this.entries.set(codeSystem, known);
      return known.value;
    }
    const value = create();
    while (this.entries.size >= MAX_ENTRIES || this.bytes + weight > MAX_CACHE_BYTES) {
      const oldest = this.entries.entries().next().value;
      if (!oldest) break;
      this.entries.delete(oldest[0]);
      this.bytes -= oldest[1].weight;
    }
    this.entries.set(codeSystem, { value, weight });
    this.bytes += weight;
    return value;
  }
}

function inspectMetadata(root: object, requireFrozen: boolean): { objects: object[]; weight: number } | undefined {
  const objects: object[] = [], seen = new Set<object>();
  const pending: Array<{ value: unknown; depth: number }> = [{ value: root, depth: 0 }];
  let weight = 0;
  while (pending.length) {
    const { value, depth } = pending.pop()!;
    if (typeof value === 'string') { weight += Buffer.byteLength(value); }
    else if (value !== null && typeof value === 'object') {
      if (types.isProxy(value) || seen.has(value) || depth > 128 || objects.length >= MAX_NODES
        || requireFrozen && !Object.isFrozen(value)) return undefined;
      const prototype: unknown = Object.getPrototypeOf(value);
      if (Array.isArray(value) ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) return undefined;
      seen.add(value); objects.push(value); weight += 128;
      for (const key of Reflect.ownKeys(value)) {
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (typeof key !== 'string' || !descriptor || !('value' in descriptor)
          || !descriptor.enumerable && !(Array.isArray(value) && key === 'length')) return undefined;
        weight += Buffer.byteLength(key) + 16;
        pending.push({ value: descriptor.value, depth: depth + 1 });
      }
    } else if (value !== null && value !== undefined && typeof value !== 'boolean'
      && (typeof value !== 'number' || !Number.isFinite(value))) return undefined;
    if (weight > MAX_DEFINITION_BYTES || pending.length > MAX_NODES) return undefined;
  }
  return { objects, weight };
}

export type ConceptMembership = boolean | null;
type Filter = NonNullable<ValueSetComposeInclude['filter']>[number];
type RecordValue = Record<string, unknown>;
interface Hierarchy {
  concepts: Map<string, RecordValue>;
  folded?: Map<string, string>;
  ambiguous: Set<string>;
  children: Map<string, Set<string>>;
  closed: boolean;
}
const immutableHierarchies = new ImmutableCodeSystemCache<Hierarchy>();
const propertyPrefix = 'http://hl7.org/fhir/concept-properties#';
const isoCodePatterns = new Map([['[A-Z]{2}', /^[A-Z]{2}$/], ['[A-Z]{3}', /^[A-Z]{3}$/], ['[0-9]{3}', /^[0-9]{3}$/]]);
const isoCodePattern = (codeSystem: CodeSystem | null, filter: Filter) => codeSystem?.url === 'urn:iso:std:iso:3166'
  && filter.property === 'code' && filter.op === 'regex' ? isoCodePatterns.get(filter.value) : undefined;
const annotationExtensions = new Set(['structuredefinition-wg', 'structuredefinition-fmm',
  'structuredefinition-standards-status', 'structuredefinition-normative-version']
  .map(name => `http://hl7.org/fhir/StructureDefinition/${name}`));
const rimClassifiesClassCode = 'http://terminology.hl7.org/CodeSystem/utg-concept-properties#rim-ClassifiesClassCode';
const mifRelationshipKind = 'http://terminology.hl7.org/StructureDefinition/ext-mif-relationship-relationshipKind';
function record(value: unknown): RecordValue | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as RecordValue : undefined;
}
function hasUnknownExtensions(value: RecordValue, isPropertyDefinition = false): boolean {
  if (value.extension === undefined) return false;
  // This UTG property classifies a code from a separate RIM class system.
  // Its MIF relationship kind contributes no edge to this CodeSystem's hierarchy.
  const classifiesRimCode = isPropertyDefinition && value.uri === rimClassifiesClassCode
    && value.code === 'rim-ClassifiesClassCode' && value.type === 'Coding';
  return !Array.isArray(value.extension) || value.extension.some(extension => {
    const entry = record(extension);
    if (!entry || typeof entry.url !== 'string') return true;
    if (annotationExtensions.has(entry.url)) return false;
    return !(classifiesRimCode && entry.url === mifRelationshipKind && entry.valueCode === 'Specializes'
      && Object.keys(entry).every(key => key === 'url' || key === 'valueCode' || key === 'id'));
  });
}
export function hasUnknownTerminologyModifiers(raw: unknown): boolean {
  const value = record(raw);
  if (!value) return true;
  return value.implicitRules !== undefined || (value.modifierExtension !== undefined
    && (!Array.isArray(value.modifierExtension) || value.modifierExtension.length > 0));
}

export function supportsLocalFilter(codeSystem: CodeSystem | null, filter: Filter): boolean {
  if (!record(filter) || hasUnknownTerminologyModifiers(filter)) return false;
  if (isoCodePattern(codeSystem, filter)) return Boolean(codeSystem && !hasUnknownTerminologyModifiers(codeSystem));
  if (filter.property === 'concept') return ['=', 'is-a', 'descendent-of', 'is-not-a'].includes(filter.op);
  return Boolean(codeSystem && !hasUnknownTerminologyModifiers(codeSystem)
    && canMatchDeclaredPropertyFilter(codeSystem, filter, hasUnknownTerminologyModifiers));
}

/** Closed complements need complete authority; positive paths/facts need their own trustworthy witness. */
export function conceptFilterMembership(codeSystem: CodeSystem, code: string, filter: Filter): ConceptMembership {
  return createConceptFilterEvaluator()(codeSystem, code, filter);
}
export function createConceptFilterEvaluator(): typeof conceptFilterMembership {
  const hierarchies = new Map<CodeSystem, Hierarchy>();
  return (codeSystem, code, filter) => {
    if (!supportsLocalFilter(codeSystem, filter) || codeSystem.content === 'not-present' || codeSystem.content === 'supplement'
      || hasUnknownTerminologyModifiers(codeSystem)) return null;
    if (filter.property === 'concept' && filter.op === '=') {
      const own = findImportedInventoryConcept(codeSystem, code);
      if (own !== undefined) return own && findImportedInventoryConcept(codeSystem, filter.value) ? code === filter.value : null;
    }
    let hierarchy = hierarchies.get(codeSystem);
    if (!hierarchy) {
      hierarchy = immutableHierarchies.getOrCreate(codeSystem, () => buildHierarchy(codeSystem)) ?? buildHierarchy(codeSystem);
      hierarchies.set(codeSystem, hierarchy);
    }
    code = hierarchy.folded?.get(code.toLowerCase()) ?? code;
    const codePattern = isoCodePattern(codeSystem, filter);
    if (codePattern) return hierarchy.concepts.has(code) && !hierarchy.ambiguous.has(code) ? codePattern.test(code) : null;
    if (filter.property === 'concept') return evaluateHierarchy(hierarchy, code, {
      ...filter, value: hierarchy.folded?.get(filter.value.toLowerCase()) ?? filter.value,
    });
    return hierarchy.ambiguous.has(code) ? null
      : propertyFilterMembership(codeSystem, hierarchy.concepts.get(code), filter, hasUnknownTerminologyModifiers);
  };
}
function evaluateHierarchy(hierarchy: Hierarchy, code: string, filter: Filter): ConceptMembership {
  if (!hierarchy.concepts.has(code) || !hierarchy.concepts.has(filter.value)
    || hierarchy.ambiguous.has(code) || hierarchy.ambiguous.has(filter.value)) return null;
  if (filter.op === '=') return code === filter.value;
  if (code === filter.value) return filter.op === 'is-a';
  if (reachable(hierarchy.children, filter.value, code)) return filter.op !== 'is-not-a';
  return hierarchy.closed ? filter.op === 'is-not-a' : null;
}

function buildHierarchy(codeSystem: CodeSystem): Hierarchy {
  const hierarchy: Hierarchy = { concepts: new Map(), ambiguous: new Set(), children: new Map(),
    closed: codeSystem.content === 'complete' && codeSystem.hierarchyMeaning === 'is-a'
      && !hasUnknownExtensions(codeSystem as unknown as RecordValue) };
  const nestedEdges: Array<[string, string]> = [];
  const pending: Array<{ concepts: unknown; parent?: string; modified?: boolean }> = [{ concepts: codeSystem.concept }];
  const observed = new Set<object>();
  while (pending.length > 0) {
    const batch = pending.pop()!;
    if (!Array.isArray(batch.concepts)) { hierarchy.closed = false; continue; }
    for (const raw of batch.concepts) {
      const concept = record(raw);
      if (!concept || typeof concept.code !== 'string' || !concept.code) {
        hierarchy.closed = false; continue;
      }
      if (observed.has(concept)) { markRepeatedSubtree(concept, hierarchy); hierarchy.closed = false; continue; }
      observed.add(concept);
      if (hierarchy.concepts.has(concept.code)) hierarchy.ambiguous.add(concept.code);
      else hierarchy.concepts.set(concept.code, concept);
      const modified = batch.modified || hasUnknownTerminologyModifiers(concept);
      if (modified) hierarchy.ambiguous.add(concept.code);
      if (hasUnknownExtensions(concept)) hierarchy.closed = false;
      if (batch.parent) nestedEdges.push([batch.parent, concept.code]);
      if (concept.concept !== undefined) pending.push({ concepts: concept.concept, parent: concept.code, modified });
    }
  }
  if (codeSystem.caseSensitive !== true) markCaseAmbiguity(hierarchy);
  if (hierarchy.ambiguous.size > 0) hierarchy.closed = false;
  if (codeSystem.hierarchyMeaning !== 'is-a') return hierarchy;
  const definitions = propertyDefinitions(codeSystem, hierarchy);
  for (const [parent, child] of nestedEdges) addEdge(hierarchy, parent, child);
  for (const [code, concept] of hierarchy.concepts) {
    if (concept.property === undefined) continue;
    if (!Array.isArray(concept.property)) { hierarchy.closed = false; continue; }
    for (const raw of concept.property) {
      const property = record(raw);
      if (!property || typeof property.code !== 'string') { hierarchy.closed = false; continue; }
      const definition = definitions.get(property.code);
      if (!definition) { hierarchy.closed = false; continue; }
      const direction = relationshipDirection(definition, property.code);
      if (!direction) continue;
      const target = relationTarget(property, definition, codeSystem);
      if (!target) { hierarchy.closed = false; continue; }
      addEdge(hierarchy, direction === 'parent' ? target : code, direction === 'parent' ? code : target);
    }
  }
  // Cyclic representations are not a closed authority this evaluator can complement.
  // This is a capability guard, not a claim that every FHIR hierarchy must be a DAG.
  if (containsCycle(hierarchy.children)) hierarchy.closed = false;
  return hierarchy;
}
function markRepeatedSubtree(concept: RecordValue, hierarchy: Hierarchy): void {
  const pending = [concept];
  const visited = new Set<object>();
  while (pending.length) {
    const next = pending.pop()!;
    if (visited.has(next)) continue;
    visited.add(next);
    if (typeof next.code === 'string') hierarchy.ambiguous.add(next.code);
    if (Array.isArray(next.concept)) for (const raw of next.concept) {
      const child = record(raw);
      if (child) pending.push(child);
    }
  }
}
function markCaseAmbiguity(hierarchy: Hierarchy): void {
  const folded = new Map<string, string>();
  for (const code of hierarchy.concepts.keys()) {
    const key = code.toLowerCase();
    const previous = folded.get(key);
    if (previous !== undefined && previous !== code) {
      hierarchy.ambiguous.add(previous); hierarchy.ambiguous.add(code);
    } else folded.set(key, code);
  }
  hierarchy.folded = folded;
}
function propertyDefinitions(codeSystem: CodeSystem, hierarchy: Hierarchy): Map<string, RecordValue> {
  const definitions = new Map<string, RecordValue>();
  if (codeSystem.property === undefined) return definitions;
  if (!Array.isArray(codeSystem.property)) { hierarchy.closed = false; return definitions; }
  const duplicates = new Set<string>();
  for (const raw of codeSystem.property) {
    const definition = record(raw);
    if (!definition || typeof definition.code !== 'string') { hierarchy.closed = false; continue; }
    if (hasUnknownTerminologyModifiers(definition) || hasUnknownExtensions(definition, true)) {
      duplicates.add(definition.code); hierarchy.closed = false; continue;
    }
    if (definitions.has(definition.code)) { duplicates.add(definition.code); hierarchy.closed = false; }
    else definitions.set(definition.code, definition);
    if (['parent', 'child'].includes(definition.code) && definition.uri !== undefined
      && definition.uri !== `${propertyPrefix}${definition.code}`) hierarchy.closed = false;
  }
  for (const duplicate of duplicates) definitions.delete(duplicate);
  return definitions;
}
function relationshipDirection(definition: RecordValue | undefined, code: string): 'parent' | 'child' | undefined {
  if (definition?.uri === `${propertyPrefix}parent`) return 'parent';
  if (definition?.uri === `${propertyPrefix}child`) return 'child';
  if (code === 'parent' || code === 'child') return code;
  return undefined;
}
function relationTarget(property: RecordValue, definition: RecordValue | undefined, codeSystem: CodeSystem): string | undefined {
  if (!definition || (definition.uri !== undefined && definition.uri !== `${propertyPrefix}parent`
    && definition.uri !== `${propertyPrefix}child`)) return undefined;
  const fields = Object.keys(property).filter(key => key.startsWith('value') && property[key] !== undefined);
  if (fields.length !== 1 || hasUnknownTerminologyModifiers(property) || hasUnknownExtensions(property)) return undefined;
  if (definition.type === 'code' && fields[0] === 'valueCode') {
    return typeof property.valueCode === 'string' && property.valueCode ? property.valueCode : undefined;
  }
  if (definition.type !== 'Coding' || fields[0] !== 'valueCoding') return undefined;
  const coding = record(property.valueCoding);
  if (!coding || typeof coding.system !== 'string' || typeof coding.code !== 'string' || !coding.code
    || normalizeKnownCodeSystemCanonical(coding.system) !== normalizeKnownCodeSystemCanonical(codeSystem.url)
    || (coding.version !== undefined && coding.version !== codeSystem.version)
    || hasUnknownTerminologyModifiers(coding) || hasUnknownExtensions(coding)) return undefined;
  return coding.code;
}
function addEdge(hierarchy: Hierarchy, parent: string, child: string): void {
  parent = hierarchy.folded?.get(parent.toLowerCase()) ?? parent;
  child = hierarchy.folded?.get(child.toLowerCase()) ?? child;
  if (!hierarchy.concepts.has(parent) || !hierarchy.concepts.has(child)
    || hierarchy.ambiguous.has(parent) || hierarchy.ambiguous.has(child)) {
    hierarchy.closed = false; return;
  }
  const children = hierarchy.children.get(parent) ?? new Set<string>();
  children.add(child); hierarchy.children.set(parent, children);
}
function reachable(edges: Map<string, Set<string>>, root: string, code: string): boolean {
  const pending = [...(edges.get(root) ?? [])];
  const visited = new Set<string>([root]);
  while (pending.length > 0) {
    const next = pending.pop()!;
    if (next === code) return true;
    if (visited.has(next)) continue;
    visited.add(next); pending.push(...(edges.get(next) ?? []));
  }
  return false;
}
function containsCycle(edges: Map<string, Set<string>>): boolean {
  const indegree = new Map<string, number>();
  for (const [parent, children] of edges) {
    if (!indegree.has(parent)) indegree.set(parent, 0);
    for (const child of children) indegree.set(child, (indegree.get(child) ?? 0) + 1);
  }
  const pending = [...indegree].filter(([, count]) => count === 0).map(([code]) => code);
  let removed = 0;
  while (pending.length > 0) {
    const parent = pending.pop()!; removed++;
    for (const child of edges.get(parent) ?? []) {
      const count = indegree.get(child)! - 1; indegree.set(child, count);
      if (count === 0) pending.push(child);
    }
  }
  return removed < indegree.size;
}

export type PackageResourceReadObserver = (resource: object, sourcePath: string, bytes: string) => Promise<void>;

export interface PackageResourcePublication {
    sourcePath: string;
    definitionSha256: string;
    packageManifestPath: string;
    packageManifestSha256?: string;
    packageName?: string;
    packageVersion?: string;
    declaredFhirVersions: string[];
    fhirVersion?: FhirVersion;
}

interface StoredPublication extends PackageResourcePublication {
    definitionStatSignature?: string;
    manifestStatSignature?: string;
}

/** Publication evidence follows the actual parsed object, never its business version. */
export class ValueSetPackagePublicationContexts {
    private readonly origins = new WeakMap<object, StoredPublication>();

    readonly observe: PackageResourceReadObserver = async (resource, sourcePath, bytes) => {
        if (!resource || typeof resource !== 'object' || !('resourceType' in resource) || resource.resourceType !== 'ValueSet') return;
        const manifestPath = path.join(path.dirname(sourcePath), 'package.json');
        const publication: StoredPublication = {
            sourcePath, definitionSha256: sha256(bytes),
            packageManifestPath: manifestPath, declaredFhirVersions: [],
            definitionStatSignature: await readStatSignature(sourcePath),
        };
        try {
            const manifestBytes = await fs.readFile(manifestPath, 'utf8');
            publication.packageManifestSha256 = sha256(manifestBytes);
            publication.manifestStatSignature = await readStatSignature(manifestPath);
            const manifest: unknown = JSON.parse(manifestBytes);
            if (manifest && typeof manifest === 'object' && !Array.isArray(manifest)) {
                const fields = manifest as Record<string, unknown>;
                publication.packageName = typeof fields.name === 'string' ? fields.name : undefined;
                publication.packageVersion = typeof fields.version === 'string' ? fields.version : undefined;
                const declarations = [fields.fhirVersions, fields['fhir-version-list']].filter(value => value !== undefined);
                if (!declarations.some(value => !Array.isArray(value) || value.some(entry => typeof entry !== 'string'))) {
                    publication.declaredFhirVersions = declarations.flat() as string[];
                    const versions = new Set(publication.declaredFhirVersions.map(publicationVersion));
                    if (!versions.has(undefined) && versions.size === 1) publication.fhirVersion = [...versions][0];
                }
            }
        } catch { /* Absent or malformed source metadata cannot attest a publication. */ }
        this.origins.set(resource, publication);
    };

    async get(resource: object): Promise<PackageResourcePublication | undefined> {
        const origin = this.origins.get(resource);
        if (!origin) return undefined;
        const { definitionStatSignature, manifestStatSignature, ...publicOrigin } = origin;
        const publication: PackageResourcePublication = { ...publicOrigin, declaredFhirVersions: [...origin.declaredFhirVersions] };
        const [definitionCurrent, manifestCurrent] = await Promise.all([
            matchesEpochFile(origin.sourcePath, origin.definitionSha256, definitionStatSignature),
            matchesEpochFile(origin.packageManifestPath, origin.packageManifestSha256, manifestStatSignature),
        ]);
        if (!definitionCurrent || !manifestCurrent) publication.fhirVersion = undefined;
        return publication;
    }
}

function formatStatSignature(stat: BigIntStats): string {
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

async function readStatSignature(filePath: string): Promise<string | undefined> {
    try {
        const stat = await fs.stat(filePath, { bigint: true });
        return stat.isFile() ? formatStatSignature(stat) : undefined;
    } catch {
        return undefined;
    }
}

async function matchesEpochFile(
    filePath: string,
    expectedSha256: string | undefined,
    expectedStatSignature: string | undefined,
): Promise<boolean> {
    if (!expectedSha256) return false;
    try {
        if (expectedStatSignature) {
            const stat = await fs.stat(filePath, { bigint: true });
            // Skip re-reading/hashing unmodified files outside the 1s racy-clean filesystem window.
            if (stat.isFile() && formatStatSignature(stat) === expectedStatSignature && Date.now() - Number(stat.mtimeMs) > 1_000) {
                return true;
            }
        }
        return sha256(await fs.readFile(filePath, 'utf8')) === expectedSha256;
    } catch {
        return false;
    }
}

function sha256(bytes: string): string {
    return createHash('sha256').update(bytes).digest('hex');
}

function publicationVersion(version: string): FhirVersion | undefined {
    if (/^4\.(?:0|3)\.\d+(?:[-+].+)?$/.test(version)) return 'R4';
    if (/^5\.0\.\d+(?:[-+].+)?$/.test(version)) return 'R5';
    if (/^6\.0\.\d+(?:[-+].+)?$/.test(version)) return 'R6';
    return undefined;
}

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
