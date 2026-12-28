import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { UnverifiedBindingCause } from '../issues/issue-factory.js';

/**
 * ValueSet and CodeSystem FHIR Resource Types
 *
 * Shared FHIR ValueSet and CodeSystem structural interfaces for
 * ValueSet validation infrastructure.
 */

export interface ValueSetComposeInclude {
    /** CodeSystem URL to include codes from */
    system?: string;
    /** Optional CodeSystem version for this include */
    version?: string;
    /** Explicit list of concepts to include */
    concept?: Array<Pick<CodeSystemConcept, 'code' | 'display' | 'designation'>>;
    /** ValueSets to include (deep composition — requires recursive resolution) */
    valueSet?: string[];
    /** Filter expressions, e.g. `concept is-a 22298006` */
    filter?: Array<{ property: string; op: string; value: string }>;
}

export interface ValueSetComposeExclude {
    system?: string;
    version?: string;
    concept?: Array<{ code: string }>;
    valueSet?: string[];
    filter?: Array<{ property: string; op: string; value: string }>;
}

export interface ValueSet {
    resourceType: 'ValueSet';
    language?: string;
    url: string;
    version?: string;
    name?: string;
    status: string;
    meta?: { tag?: Array<{ system?: string; code?: string }> };
    extension?: Array<{ url: string; valueBoolean?: boolean }>;
    compose?: {
        inactive?: boolean;
        lockedDate?: string;
        include?: ValueSetComposeInclude[];
        exclude?: ValueSetComposeExclude[];
    };
    expansion?: {
        total?: number;
        offset?: number;
        extension?: Array<{ url: string; valueBoolean?: boolean }>;
        parameter?: Array<{ name: string; valueBoolean?: boolean; valueString?: string; valueInteger?: number;
            valueUri?: string; valueCode?: string; valueDecimal?: number; valueDateTime?: string }>;
        contains?: ValueSetExpansionContains[];
    };
}

export interface ValueSetExpansionContains {
    system?: string;
    version?: string;
    code: string;
    abstract?: boolean;
    display?: string;
    designation?: Array<{
        language?: string;
        use?: { system?: string; code?: string; display?: string };
        value: string;
    }>;
    contains?: ValueSetExpansionContains[];
}

export interface CodeSystemConceptProperty {
    code: string;
    valueCode?: string;
    valueString?: string;
    valueBoolean?: boolean;
    valueCoding?: {
        system?: string;
        version?: string;
        code?: string;
    };
}

export interface CodeSystemConcept {
    code: string;
    display?: string;
    definition?: string;
    designation?: Array<{
        language?: string;
        use?: {
            system?: string;
            code?: string;
            display?: string;
        };
        value?: string;
    }>;
    /**
     * Named by `CodeSystem.property`. The hierarchy lives here rather than in
     * `concept.concept` for every v3 CodeSystem HL7 Terminology ships.
     */
    property?: CodeSystemConceptProperty[];
    concept?: CodeSystemConcept[];
}

export interface CodeSystemPropertyDefinition {
    code: string;
    uri?: string;
    description?: string;
    type?: string;
}

export interface CodeSystemFilterDefinition {
    code: string;
    description?: string;
    operator?: string[];
    value?: string;
}

export interface CodeSystem {
    compositional?: boolean;
    resourceType: 'CodeSystem';
    status?: string;
    language?: string;
    hierarchyMeaning?: 'grouped-by' | 'is-a' | 'part-of' | 'classified-with';
    caseSensitive?: boolean;
    versionNeeded?: boolean;
    url: string;
    version?: string;
    count?: number;
    meta?: { tag?: Array<{ system?: string; code?: string }> };
    extension?: Array<{ url: string; valueBoolean?: boolean }>;
    /**
     * `complete` | `example` | `fragment` | `not-present` | `supplement`.
     * A supplement only adds properties/designations to another CodeSystem.
     */
    content?: 'complete' | 'example' | 'fragment' | 'not-present' | 'supplement';
    /**
     * For `content: supplement`: canonical URL of the base CodeSystem this
     * supplement extends. Supplements contribute properties/designations but
     * the codes they reference must already exist in the base system.
     */
    supplements?: string;
    property?: CodeSystemPropertyDefinition[];
    filter?: CodeSystemFilterDefinition[];
    concept?: CodeSystemConcept[];
}

/** Terminology resolution strategy */
export type TerminologyResolutionStrategy = 'local-first' | 'server-first' | 'local-only';

/** Auth configuration passed from TerminologyServer.authConfig */
export interface TerminologyApiAuthConfig {
    type: 'none' | 'basic' | 'bearer' | 'oauth2' | 'mtls';
    username?: string;
    password?: string;
    token?: string;
    clientId?: string;
    clientSecret?: string;
    scope?: string;
    tokenUrl?: string;
    clientCert?: string;
    clientCertPath?: string;
    clientKey?: string;
    clientKeyPath?: string;
    caCert?: string;
    caCertPath?: string;
    passphrase?: string;
    rejectUnauthorized?: boolean;
}

/**
 * Minimal server descriptor for scope-based routing. Mirrors the
 * `TerminologyServer` shape from `@shared/validation-settings` but
 * avoids a cross-package import here to keep the type graph clean.
 */
export interface TerminologyServerDescriptor {
    id: string;
    url: string;
    enabled: boolean;
    fhirVersions: ('R4' | 'R5' | 'R6')[];
    preferredSystems?: string[];
    /** SNOMED edition module IDs or edition/version URIs served authoritatively. */
    snomedEditions?: string[];
    /** Discovered TerminologyCapabilities summary used as a soft routing signal. */
    capabilities?: {
        notableSystems?: string[];
        bfarmSystemCount?: number;
        supportsValidateCode?: boolean;
        supportsExpansion?: boolean;
        supportsBatch?: boolean;
    };
    circuitOpen?: boolean;
    authConfig?: TerminologyApiAuthConfig;
}

/** Per-call override — pick a specific server for one lookup */
export interface TerminologyServerOverride {
    url: string;
    auth?: TerminologyApiAuthConfig;
    /** The selected server explicitly declares the requested SNOMED edition. */
    authoritativeSnomedEdition?: boolean;
    /** True when routed by generic capability or release fallback rather than preferredSystems/edition. */
    isGenericRoute?: boolean;
}

export type TerminologyUsageContext = {
    code: { system?: string; code: string };
    valueCodeableConcept?: { coding?: Array<{ system?: string; code?: string }> };
    valueQuantity?: { value?: number; comparator?: string; unit?: string; system?: string; code?: string };
    valueRange?: {
        low?: { value?: number; unit?: string; system?: string; code?: string };
        high?: { value?: number; unit?: string; system?: string; code?: string };
    };
    valueReference?: { reference?: string; type?: string; display?: string };
};

export interface TerminologyResolutionConfig {
    strategy: TerminologyResolutionStrategy;
    defaultCodeSystemVersions?: Record<string, string>;
    displayLanguage?: string;
    usageContexts?: TerminologyUsageContext[];
    serverUrl?: string;
    /** Auth config for the active server. Undefined = anonymous call. */
    auth?: TerminologyApiAuthConfig;
    /**
     * Full server list from settings. When provided, lookups can be
     * scope-routed: a LOINC code lookup goes to a server whose
     * `preferredSystems` contains `http://loinc.org` before falling
     * back to the configured default. When not provided, the
     * validator uses the single `serverUrl` for all lookups.
     */
    servers?: TerminologyServerDescriptor[];
    serverDelegation?: {
        expandValueSets: boolean;
        validateCodes: boolean;
        cacheResults: boolean;
        cacheTTLSeconds: number;
        /**
         * Per-request timeout for remote terminology operations. Local
         * terminology/package checks are unaffected.
         */
        requestTimeoutMs?: number;
        /**
         * Treat successful remote responses slower than this threshold as
         * availability failures for circuit-breaker purposes. Set to 0 to
         * disable slow-response circuiting.
         */
        slowResponseThresholdMs?: number;
        /**
         * Maximum direct remote CodeSystem validations per configured
         * validator instance. Exhaustion fails open and leaves local
         * CodeSystem/package validation unaffected.
         */
        maxRemoteCodeSystemValidations?: number;
        /**
         * Process-wide concurrency limit per terminology-server scope. The
         * shared broker applies this across validator instances and runs.
         */
        maxConcurrentRequests?: number;
    };
    twoPhaseExpansion?: {
        enabled: boolean;
        mode: 'shadow' | 'enforce';
        logMismatches?: boolean;
    };
    /**
     * When true, a binding that cannot be verified locally and is not
     * confirmed by a terminology server emits a `terminology-binding-unverified`
     * informational issue instead of silently failing open. The Records
     * runtime enables this by default; low-level callers may opt out.
     */
    reportUnverifiedBindings?: boolean;
    /**
     * Strict terminology policy (gap P-3 step c): when true, an unverifiable
     * *required* binding is raised to `warning` severity instead of the default
     * `information`. Implies `reportUnverifiedBindings`. Extensible/preferred
     * bindings stay informational. The Records runtime enables this by default.
     */
    strictUnverifiedRequiredBindings?: boolean;
}

/**
 * Tri-state outcome of a code-vs-binding check.
 *
 * `valid`/`invalid` are authoritative. `unverified` means the code is not
 * known to be wrong but could not be confirmed (no local expansion, no
 * terminology server). Callers fail open on `unverified` but may surface it.
 */
export type CodeBindingOutcome = 'valid' | 'invalid' | 'unverified';

export const TERMINOLOGY_UNVERIFIED_REASONS = [
    'empty-expansion',
    'unsupported-filter',
    'unenumerable-system-include',
    'incomplete-expansion',
    'unresolvable-snomed-extension-filter',
    'versioned-binding-unverified',
    'validation-error',
] as const satisfies readonly UnverifiedBindingCause[];

export type TerminologyUnverifiedReason = typeof TERMINOLOGY_UNVERIFIED_REASONS[number];

export interface TerminologyReasonCounters {
    total: number;
    byReason: Record<TerminologyUnverifiedReason, number>;
}

export const TERMINOLOGY_DELEGATION_REASONS = [
    'server-validate-code',
] as const;

export type TerminologyDelegationReason = typeof TERMINOLOGY_DELEGATION_REASONS[number];

export interface TerminologyDelegationCounters {
    total: number;
    byReason: Record<TerminologyDelegationReason, number>;
}

export interface TerminologyDiagnostics {
    /** Bindings that failed open because the validator could not prove validity locally or remotely. */
    unverifiedBindings: TerminologyReasonCounters;
    /** Bindings or membership checks delegated to a terminology server. */
    delegatedBindings: TerminologyDelegationCounters;
    /** Direct ValueSet membership checks that failed open to avoid false negatives. */
    failOpenMembershipChecks: TerminologyReasonCounters;
}

// ============================================================================
// Default Configuration
// ============================================================================

export const DEFAULT_RESOLUTION_CONFIG: TerminologyResolutionConfig = {
    strategy: 'local-first',
    serverDelegation: {
        expandValueSets: true,
        validateCodes: true,
        cacheResults: true,
        cacheTTLSeconds: 3600,
    },
};

/**
 * External CodeSystems that should be validated via tx.fhir.org
 * These systems are too large to bundle locally and require server validation
 *
 * ICD and CPT systems are intentionally not listed here. Public terminology
 * servers often expose incomplete/licensed content and can report common valid
 * codes as unknown. Treat those system URLs as known, but only assert code
 * membership when an authoritative ValueSet/CodeSystem is loaded or a scoped
 * terminology server is configured for a binding.
 */
export const EXTERNAL_CODE_SYSTEMS = new Set([
    'http://loinc.org',
    'http://snomed.info/sct',
    'http://www.nlm.nih.gov/research/umls/rxnorm',
    'http://hl7.org/fhir/sid/cvx',
    'http://standardterms.edqm.eu',
    'http://www.cms.gov/Medicare/Coding/HCPCSReleaseCodeSets',
    'http://purl.obolibrary.org/obo/pato.owl',
]);

/**
 * Check if a CodeSystem requires external validation
 */
export function isExternalCodeSystem(system: string): boolean {
    return EXTERNAL_CODE_SYSTEMS.has(system);
}

type Filter = NonNullable<ValueSetComposeInclude['filter']>[number];
type RecordValue = Record<string, unknown>;
type ModifierCheck = (value: unknown) => boolean;

function record(value: unknown): RecordValue | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as RecordValue : undefined;
}

function propertyDefinition(codeSystem: CodeSystem, filter: Filter, modified: ModifierCheck): RecordValue | undefined {
  if (!['=', 'in'].includes(filter.op) || typeof filter.property !== 'string' || !filter.property || typeof filter.value !== 'string' || !filter.value
    || !['complete', 'fragment'].includes(codeSystem.content ?? '') || !Array.isArray(codeSystem.property)) return undefined;
  const definitions = codeSystem.property.filter(definition => record(definition)?.code === filter.property);
  if (definitions.length !== 1) return undefined;
  const definition = record(definitions[0]);
  if (!definition || modified(definition) || typeof definition.type !== 'string' || !['code', 'string', 'boolean'].includes(definition.type)
    || (definition.uri !== undefined && (typeof definition.uri !== 'string' || !definition.uri))) return undefined;
  if (filter.op === 'in' && (definition.type === 'boolean' || filter.value.split(',').some(value => !value))) return undefined;
  // A same-name custom filter needs its own interpreter, even if it permits '='.
  if (codeSystem.filter !== undefined && (!Array.isArray(codeSystem.filter) || codeSystem.filter.some(raw => {
    const custom = record(raw);
    return !custom || typeof custom.code !== 'string' || custom.code === filter.property;
  }))) return undefined;
  if (definition.type === 'boolean' && filter.value !== 'true' && filter.value !== 'false') return undefined;
  return definition;
}

export function canMatchDeclaredPropertyFilter(codeSystem: CodeSystem, filter: Filter, modified: ModifierCheck): boolean {
  return propertyDefinition(codeSystem, filter, modified) !== undefined;
}

/** Concepts/definitions completeness does not certify every repeated property value. */
export function propertyFilterMembership(
  codeSystem: CodeSystem, concept: RecordValue | undefined, filter: Filter, modified: ModifierCheck,
): true | null {
  const definition = propertyDefinition(codeSystem, filter, modified);
  if (!definition || !concept || modified(concept) || !Array.isArray(concept.property)) return null;
  const values = filter.op === 'in' ? filter.value.split(',') : [filter.value];
  for (const raw of concept.property) {
    const fact = record(raw);
    if (!fact || fact.code !== filter.property || modified(fact)) continue;
    const fields = Object.keys(fact).filter(key => key.startsWith('value') && fact[key] !== undefined);
    if (fields.length !== 1) continue;
    const field = fields[0];
    if (definition.type === 'boolean' && field === 'valueBoolean' && typeof fact.valueBoolean === 'boolean'
      && fact.valueBoolean === (filter.value === 'true')) return true;
    if ((definition.type === 'code' && field === 'valueCode') || (definition.type === 'string' && field === 'valueString')) {
      if (typeof fact[field] === 'string' && values.includes(fact[field])) return true;
    }
  }
  // A trusted matching sibling proves existence; unknown siblings cannot prove absence.
  return null;
}

export type FhirVersion = 'R4' | 'R5' | 'R6';

export function preferredMajorFor(fhirVersion?: FhirVersion): string | undefined {
    if (!fhirVersion) return undefined;
    return fhirVersion === 'R4' ? '4' : fhirVersion === 'R5' ? '5' : '6';
}

export function versionedCacheKey(canonical: string, requestedVersion?: string, fhirVersion?: FhirVersion): string {
    return JSON.stringify(['definition', canonical, requestedVersion ?? null, fhirVersion ?? null]);
}

export function parseDefinitionCacheKey(key: string): { canonical: string; requestedVersion?: string; fhirVersion?: FhirVersion } | undefined {
    if (!key.startsWith('["definition",')) return undefined;
    try {
        const value: unknown = JSON.parse(key);
        if (!Array.isArray(value) || value.length !== 4 || value[0] !== 'definition' || typeof value[1] !== 'string'
            || (value[2] !== null && typeof value[2] !== 'string')
            || (value[3] !== null && value[3] !== 'R4' && value[3] !== 'R5' && value[3] !== 'R6')) return undefined;
        return { canonical: value[1], requestedVersion: value[2] ?? undefined, fhirVersion: value[3] ?? undefined };
    } catch { return undefined; }
}

function extractPackageVersion(packageName: string): string | undefined {
    const hashIndex = packageName.lastIndexOf('#');
    return hashIndex >= 0 ? packageName.slice(hashIndex + 1) : undefined;
}

export function comparePackageVersions(candidate: string | undefined, current: string | undefined): number {
    if (!candidate && !current) return 0;
    if (candidate && !current) return 1;
    if (!candidate && current) return -1;

    const parse = (version: string): { parts: number[]; prerelease: boolean } => {
        const [core, prerelease] = version.split('-', 2);
        return {
            parts: core.split('.').map(part => {
                const numeric = part.match(/^\d+/)?.[0];
                return numeric ? Number(numeric) : 0;
            }),
            prerelease: Boolean(prerelease),
        };
    };

    const left = parse(candidate!);
    const right = parse(current!);
    const length = Math.max(left.parts.length, right.parts.length);
    for (let i = 0; i < length; i++) {
        const diff = (left.parts[i] ?? 0) - (right.parts[i] ?? 0);
        if (diff !== 0) return diff;
    }

    if (left.prerelease !== right.prerelease) {
        return left.prerelease ? -1 : 1;
    }
    return 0;
}

export interface PackageMatchCandidate {
    packageName: string;
    isPreferredFhirMajor: boolean;
    /**
     * The package is the maintained home of the canonical (e.g. a
     * hl7.terminology package for a terminology.hl7.org canonical). Core
     * packages ship frozen snapshots of those resources that go stale — R4
     * core's adverse-event-seriousness still has pre-THO capitalised codes —
     * and the Java validator resolves against THO, so authority outranks
     * every other criterion.
     */
    isCanonicalAuthority: boolean;
    /** Index of the package store the match came from; lower = higher priority. */
    storeRank: number;
    resourceVersion?: string;
    /** Optional CodeSystem.content value when already known (e.g. 'complete' vs 'not-present'). */
    content?: string;
}

function contentCompletenessRank(content: string | undefined): number {
    if (content === 'complete') return 2;
    if (content === 'not-present') return 0;
    return 1;
}

export function isCanonicalAuthorityPackage(packageName: string, canonical: string): boolean {
    if (canonical.startsWith('http://terminology.hl7.org/')) {
        return packageName.startsWith('hl7.terminology');
    }
    // Mirror rule: core-space canonicals belong to the FHIR core packages.
    // hl7.terminology ships snapshots of some of them (task-status), which
    // must not outrank core merely by having a newer package version.
    if (canonical.startsWith('http://hl7.org/fhir/')) {
        return /^hl7\.fhir\.r\d+[ab]?\.core(#|$)/.test(packageName);
    }
    return false;
}

export function isBetterPackageCandidate(
    candidate: PackageMatchCandidate,
    current: PackageMatchCandidate | null,
): boolean {
    if (!current) return true;
    if (candidate.isCanonicalAuthority !== current.isCanonicalAuthority) {
        return candidate.isCanonicalAuthority;
    }
    if (candidate.isPreferredFhirMajor !== current.isPreferredFhirMajor) {
        return candidate.isPreferredFhirMajor;
    }
    if (candidate.resourceVersion && current.resourceVersion) {
        const resourceVersionDiff = comparePackageVersions(
            candidate.resourceVersion,
            current.resourceVersion,
        );
        if (resourceVersionDiff !== 0) {
            return resourceVersionDiff > 0;
        }
    }
    if (candidate.content !== undefined && current.content !== undefined) {
        const contentDiff = contentCompletenessRank(candidate.content) - contentCompletenessRank(current.content);
        if (contentDiff !== 0) {
            return contentDiff > 0;
        }
    }
    // Identical resource versions must resolve to the earlier store: a copy in
    // the user's package cache may not shadow the configured/bundled copy of
    // the same content, or resolution becomes machine-dependent.
    if (candidate.resourceVersion && candidate.resourceVersion === current.resourceVersion) {
        if (candidate.storeRank !== current.storeRank) {
            return candidate.storeRank < current.storeRank;
        }
    }

    return comparePackageVersions(
        extractPackageVersion(candidate.packageName),
        extractPackageVersion(current.packageName),
    ) > 0;
}

/**
 * The first copy of a requested `url|version`, unless a dependency pin chose
 * the package it comes from: then that package's copy, found wherever it sits.
 */
export class ExactVersionMatch<T> {
    private first: T | null = null;

    constructor(private readonly pinnedPackage: string | null) {}

    /** Whether the search can stop at this copy. */
    settles(parsed: T, packageName: string): boolean {
        this.first ??= parsed;
        return !this.pinnedPackage || packageName === this.pinnedPackage;
    }

    get value(): T | null {
        return this.first;
    }
}

/**
 * Reading what one package declares: from the `.index.json` it ships, or from
 * its own files when that index is missing or does not account for them.
 */

const INDEXED_RESOURCE_TYPES = new Set(['ValueSet', 'CodeSystem']);

/** An index-less package larger than this is left opaque rather than read whole. */
const MAX_UNINDEXED_FILES = 4_000;

const MAX_PACKAGE_INDEX_BYTES = 8 * 1024 * 1024;

type PackageIndexFile = {
  filename?: unknown;
  resourceType?: unknown;
  url?: unknown;
  version?: unknown;
};

/** Where one package says a canonical lives, and at which version. */
export type CanonicalDeclaration = {
  packageName: string;
  filename: string;
  version?: string;
};

/** What one package declares, or null when it cannot be enumerated. */
export async function readPackageDeclarations(
  packageRoot: string,
  packageName: string,
): Promise<Array<[string, CanonicalDeclaration]> | null> {
  const files = await readPackageJsonFiles(packageRoot);
  if (files === null) return null;
  return await readPackageIndexEntries(packageRoot, packageName, files)
    ?? await readPackageFileCanonicals(packageRoot, packageName, files);
}

/** The package's own JSON files, or null when the directory cannot be read. */
async function readPackageJsonFiles(packageRoot: string): Promise<string[] | null> {
  try {
    return (await fs.readdir(packageRoot, { withFileTypes: true }))
      .filter(entry => entry.isFile() && entry.name.endsWith('.json'))
      .map(entry => entry.name);
  } catch {
    return null;
  }
}

async function readPackageIndexEntries(
  packageRoot: string,
  packageName: string,
  files: readonly string[],
): Promise<Array<[string, CanonicalDeclaration]> | null> {
  const indexPath = path.join(packageRoot, '.index.json');
  try {
    const stats = await fs.stat(indexPath);
    if (!stats.isFile() || stats.size > MAX_PACKAGE_INDEX_BYTES) return null;
    const parsed = JSON.parse(await fs.readFile(indexPath, 'utf8')) as { files?: unknown };
    if (!Array.isArray(parsed.files)) return null;
    if (!accountsForEveryFile(parsed.files, files)) return null;
    return parsed.files.flatMap(file => entryDeclarations(file, packageName));
  } catch {
    return null;
  }
}

/**
 * An index that leaves a file of the package unnamed says nothing about what
 * that file holds, so it cannot stand in for the package. Two installed
 * packages ship `"files": []` beside 25 resources; reading that as "declares
 * nothing" hid them, and the profile walker already rejects such an index for
 * the same reason.
 */
function accountsForEveryFile(entries: readonly unknown[], files: readonly string[]): boolean {
  const named = new Set<string>();
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const filename = (entry as { filename?: unknown }).filename;
    if (typeof filename === 'string') named.add(filename);
  }
  return files.every(file =>
    file === 'package.json' || file === '.index.json' || named.has(file));
}

function entryDeclarations(
  value: unknown,
  packageName: string,
  fallbackFilename?: string,
): Array<[string, CanonicalDeclaration]> {
  if (!value || typeof value !== 'object') return [];
  const file = value as PackageIndexFile;
  if (typeof file.resourceType !== 'string' || !INDEXED_RESOURCE_TYPES.has(file.resourceType)) return [];
  if (typeof file.url !== 'string' || file.url.length === 0) return [];
  const filename = typeof file.filename === 'string' && file.filename.length > 0
    ? file.filename
    : fallbackFilename;
  if (!filename) return [];
  return [[
    `${file.resourceType}|${file.url.split('|')[0]}`,
    {
      packageName,
      filename,
      ...(typeof file.version === 'string' && file.version.length > 0 ? { version: file.version } : {}),
    },
  ]];
}

/**
 * A package without `.index.json` is read once here rather than on every miss:
 * five such packages held 844 files and 323 ms of the 648 ms a miss used to
 * cost, so leaving them opaque would keep most of the problem.
 */
async function readPackageFileCanonicals(
  packageRoot: string,
  packageName: string,
  files: readonly string[],
): Promise<Array<[string, CanonicalDeclaration]> | null> {
  if (files.length > MAX_UNINDEXED_FILES) return null;

  const declarations: Array<[string, CanonicalDeclaration]> = [];
  for (let offset = 0; offset < files.length; offset += 32) {
    const chunk = files.slice(offset, offset + 32);
    const results = await Promise.all(chunk.map(async (name) => {
      try {
        const parsed = JSON.parse(await fs.readFile(path.join(packageRoot, name), 'utf8')) as PackageIndexFile;
        return entryDeclarations(parsed, packageName, name);
      } catch {
        /* a file that does not parse simply declares nothing */
        return [];
      }
    }));
    for (const entries of results) declarations.push(...entries);
  }
  return declarations;
}
