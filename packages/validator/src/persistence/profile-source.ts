import { AsyncLocalStorage } from 'node:async_hooks';
import { getActiveValidatorInstanceDiStore } from '../core/validator-instance-di-store.js';
import type { StructureDefinition } from '../core/structure-definition-types.js';
import type { EngineValidationSettings as ValidationSettings } from '@records-fhir/validation-types';
import { captureValidationDependency, isValidationDependencySnapshotActive } from '../validation-dependency-snapshot.js';

/** A transferable result for warming the validator's in-memory profile cache. */
export interface ProfileResolutionEntry {
    canonicalUrl: string;
    profile: StructureDefinition;
    version?: string;
    source?: string;
}

/** Request-local package scope supplied by the embedding application. */
export interface ProfileSourceContext {
    terminologySnapshotSha256?: string;
    organizationId?: number;
    serverId?: number;
    fhirVersion?: 'R4' | 'R5' | 'R6';
    pinnedVersions?: Readonly<Record<string, string>>;
}

/**
 * Optional profile capabilities supplied by a host application.
 *
 * Methods remain optional so standalone and filesystem-only embedders can
 * install only the capabilities they own. Engine callers treat an absent
 * method as unavailable, never as evidence that a tenant-scoped lookup may
 * fall through to a shared source.
 */
export interface ProfileLookupSource {
    /** Select the captured global edition before loading; the result still requires content verification. */
    pinSnapshotProfileRequest?(request: string, context: ProfileSourceContext): Promise<string>;
    isSnapshotProfileUnavailable?(request: string, context: ProfileSourceContext,
        parent?: { url?: string; version?: string }): Promise<boolean>;
    findSnapshotProfile?(request: string, context: ProfileSourceContext): Promise<{
        profile: StructureDefinition;
        packageEdition?: { name: string; version: string };
    } | undefined>;
    findSnapshotReferencedProfile?(request: string, context: ProfileSourceContext,
        parent: { url?: string; version?: string }): Promise<{
        profile: StructureDefinition;
        packageEdition?: { name: string; version: string };
    } | undefined>;
    assertSnapshotProfileClaims?(canonicals: readonly string[], context: ProfileSourceContext): Promise<void>;
    assertSnapshotProfile?(
        request: string,
        profile: StructureDefinition | null,
        context: ProfileSourceContext,
        parent?: { url?: string; version?: string },
    ): Promise<void>;
    /**
     * Directories containing IG-package subdirectories (`<name>#<version>/`).
     * Declaring them lets terminology resolution search the same host-owned
     * package stores as profile resolution, without a separate config path.
     */
    packageDirectories?: string[];

    findByUrl?(
        url: string,
        fhirVersion?: 'R4' | 'R5' | 'R6',
        context?: ProfileSourceContext,
    ): Promise<StructureDefinition | null>;

    resolveProfile?(
        url: string,
        version: string | undefined,
        settings: ValidationSettings | undefined,
        context?: ProfileSourceContext,
    ): Promise<StructureDefinition | null>;

}

export interface ProfileWarmupSource {
    loadAllForWarmup?(): Promise<Map<string, ProfileResolutionEntry>>;

    warmupRecent?(
        setProfile: (cacheKey: string, sd: StructureDefinition) => void,
        getProfile: (cacheKey: string) => StructureDefinition | null | undefined,
        limit?: number,
        context?: ProfileSourceContext,
    ): Promise<{ warmedUp: number; timeMs: number }>;

}

export interface ExternalProfileSource {
    fetchExternalProfile?(url: string): Promise<StructureDefinition | null>;

    findPackageForProfile?(
        url: string,
    ): Promise<{ packageId: string; confidenceScore?: number } | null>;

}

export interface CanonicalResourceSource {
    assertTerminologySnapshot?(settings: ValidationSettings, context: ProfileSourceContext): Promise<void>;
    /** Supply an approved, integrity-pinned ISO 4217 fallback inventory when available. */
    getCurrencyTerminologyInventory?(): unknown;
    findCanonicalResource?(
        url: string,
        resourceType: string,
        version: string | undefined,
        context?: ProfileSourceContext,
    ): Promise<Record<string, unknown> | null>;

}

export interface CodeSystemAvailabilitySource {
    /** True only when the resolved CodeSystem contains assertable code membership. */
    hasCodeSystem?(
        url: string,
        version: string | undefined,
        context?: ProfileSourceContext,
    ): Promise<boolean>;
}

/** Host capabilities available to the standalone validator package. */
export interface ProfileSource extends
    ProfileLookupSource,
    ProfileWarmupSource,
    ExternalProfileSource,
    CanonicalResourceSource,
    CodeSystemAvailabilitySource {}

const NOOP_PROFILE_SOURCE: ProfileSource = {};

let activeProfileSource: ProfileSource = NOOP_PROFILE_SOURCE;
let activeProfileSourceRevision = 0;
let activeProfileSourceCaptureScope = {};
const boundProfileSource = new AsyncLocalStorage<{ source: ProfileSource; captureScope: object; revision: number }>();

function resolveActiveProfileSourceBinding(): { source: ProfileSource; captureScope: object; revision: number } {
    const instanceDi = getActiveValidatorInstanceDiStore();
    if (instanceDi?.profileSource !== undefined) {
        const source = instanceDi.profileSource as ProfileSource;
        return {
            source,
            captureScope: instanceDi.profileSourceCaptureScope ?? source,
            revision: instanceDi.profileSourceRevision ?? -1,
        };
    }
    return boundProfileSource.getStore()
        ?? { source: activeProfileSource, captureScope: activeProfileSourceCaptureScope, revision: activeProfileSourceRevision };
}

/** Keep one initiating host installation through asynchronous resolution. */
export function withProfileSourceSnapshot<T>(operation: () => Promise<T>): Promise<T> {
    return boundProfileSource.run(resolveActiveProfileSourceBinding(), operation);
}

export function getProfileSourceCaptureScope(): object {
    return resolveActiveProfileSourceBinding().captureScope;
}

export function getBoundProfileSourceRevision(): number {
    return resolveActiveProfileSourceBinding().revision;
}

/** Replace the host profile capabilities for subsequently created work. */
export function setProfileSource(source: ProfileSource): void {
    activeProfileSource = source;
    activeProfileSourceRevision++;
    activeProfileSourceCaptureScope = {};
}

export function getProfileSource(): ProfileSource {
    const { source, captureScope } = resolveActiveProfileSourceBinding();
    if (isValidationDependencySnapshotActive()) return new Proxy(source, {
        get(target, property) {
            const method: unknown = Reflect.get(target, property);
            if (typeof method !== 'function' || typeof property !== 'string'
                || !['findByUrl', 'resolveProfile', 'fetchExternalProfile', 'findCanonicalResource', 'hasCodeSystem'].includes(property)) {
                return typeof method === 'function' ? method.bind(target) : method;
            }
            const kind = property === 'hasCodeSystem' ? 'terminology' : 'profile';
            return (...args: unknown[]) => captureValidationDependency(kind, `host-${property}`, args,
                () => Reflect.apply(method, target, args) as Promise<unknown>, captureScope);
        },
    });
    return source;
}

/** Host package stores declared on the active source; empty when none. */
export function getProfileSourcePackageDirectories(): string[] {
    const directories = resolveActiveProfileSourceBinding().source.packageDirectories;
    return directories ? [...directories] : [];
}

/** Cache discriminator that changes whenever the host replaces its source. */
export function getProfileSourceRevision(): number {
    return getActiveValidatorInstanceDiStore()?.profileSourceRevision ?? activeProfileSourceRevision;
}
