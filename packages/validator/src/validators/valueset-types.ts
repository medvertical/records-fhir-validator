/**
 * ValueSet Types
 * 
 * Shared type definitions for ValueSet validation infrastructure.
 * Extracted from valueset-validator.ts for modularity.
 */

// ============================================================================
// Terminology Resolution
// ============================================================================

import type { UnverifiedBindingCause } from '../issues/unverified-binding-diagnostic.js';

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
    circuitOpen?: boolean;
    authConfig?: TerminologyApiAuthConfig;
}

/** Per-call override — pick a specific server for one lookup */
export interface TerminologyServerOverride {
    url: string;
    auth?: TerminologyApiAuthConfig;
    /** The selected server explicitly declares the requested SNOMED edition. */
    authoritativeSnomedEdition?: boolean;
}

export type TerminologyUsageContext = {
    code: { system?: string; code: string };
    valueCodeableConcept?: { coding?: Array<{ system?: string; code?: string }> };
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
// FHIR Resources
// ============================================================================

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
    'http://standardterms.edqm.eu',
    'http://www.cms.gov/Medicare/Coding/HCPCSReleaseCodeSets',
]);

/**
 * Check if a CodeSystem requires external validation
 */
export function isExternalCodeSystem(system: string): boolean {
    return EXTERNAL_CODE_SYSTEMS.has(system);
}
