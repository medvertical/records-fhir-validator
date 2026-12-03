/**
 * Engine Validation Settings Zod Schemas
 *
 * Single source of truth for pure validation-engine settings structure.
 * Platform UI, HAPI process-pool, and workspace fields extend these schemas
 * inside the Records application (`shared/validation-settings-schema.ts`).
 */

import { z } from 'zod';
import { normalizeValidationSettings } from './aspect-aliases.js';
import { PERFORMANCE_LIMITS } from './settings-performance.js';
import {
    AdvisorRuleSchema,
    CacheConfigSchema,
    EnginePackageDownloadConfigSchema,
    FHIRVersionSchema,
    ImposedProfilesConfigSchema,
    ProfileSourcesConfigSchema,
    RecursiveReferenceValidationSchema,
    ValidationAspectConfigSchema,
    ValidationStrictnessSchema,
} from './settings-core-schema.js';
export * from './settings-core-schema.js';
import {
    AdvancedTerminologyConfigSchema,
    CircuitBreakerConfigSchema,
    MiiValidationSettingsSchema,
    TerminologyResolutionSchema,
    TerminologyServerSchema,
} from './settings-terminology-schema.js';
export {
    AdvancedTerminologyConfigSchema,
    CircuitBreakerConfigSchema,
    MiiTerminologyModeSchema,
    MiiValidationSettingsSchema,
    ServerStatusSchema,
    TerminologyAuthConfigSchema,
    TerminologyResolutionSchema,
    TerminologyServerSchema,
} from './settings-terminology-schema.js';

export const EngineAspectsSchema = z.object({
    structural: ValidationAspectConfigSchema,
    profile: ValidationAspectConfigSchema,
    terminology: ValidationAspectConfigSchema,
    reference: ValidationAspectConfigSchema,
    invariant: ValidationAspectConfigSchema,
    custom_rule: ValidationAspectConfigSchema,
    metadata: ValidationAspectConfigSchema,
}).strict();

export const EnginePerformanceConfigSchema = z.object({
    maxConcurrent: z.number().min(PERFORMANCE_LIMITS.maxConcurrent.min).max(PERFORMANCE_LIMITS.maxConcurrent.max),
    batchSize: z.number().min(PERFORMANCE_LIMITS.batchSize.min).max(PERFORMANCE_LIMITS.batchSize.max),
}).strict();

export const ResourceTypesConfigSchema = z.object({
    enabled: z.boolean(),
    includedTypes: z.array(z.string()),
    excludedTypes: z.array(z.string()),
    fhirVersion: FHIRVersionSchema.optional(),
}).strict();

export const EngineValidationSettingsObjectSchema = z.object({
    aspects: EngineAspectsSchema,
    performance: EnginePerformanceConfigSchema,
    resourceTypes: ResourceTypesConfigSchema,
    fhirVersion: FHIRVersionSchema.optional(),

    // Explicit normalization of the transient validation input, never the source.
    validationCopy: z.object({
        omittedMetaExtensionUrls: z.array(z.string().url()).max(32),
    }).strict().optional(),

    terminologyServers: z.array(TerminologyServerSchema).optional(),
    mii: MiiValidationSettingsSchema.optional(),
    terminologyResolution: TerminologyResolutionSchema.optional(),
    circuitBreaker: CircuitBreakerConfigSchema.optional(),
    mode: z.enum(['online', 'offline']).optional(),
    terminologyFallback: z.object({
        local: z.string().optional(),
        remote: z.string().optional(),
    }).optional(),
    offlineConfig: z.object({
        ontoserverUrl: z.string().optional(),
        profileCachePath: z.string().optional(),
    }).optional(),
    profileSources: ProfileSourcesConfigSchema.optional(),
    imposedProfiles: ImposedProfilesConfigSchema.optional(),
    advancedTerminology: AdvancedTerminologyConfigSchema.optional(),
    packageDownload: EnginePackageDownloadConfigSchema.optional(),
    enableBestPracticeChecks: z.boolean().optional(),
    bestPracticeSeverity: z.enum(['warning', 'info']).optional(),
    // Applied after strictness + advisor rules — see publication-escalation.ts.
    forPublication: z.boolean().optional(),
    validationStrictness: ValidationStrictnessSchema.optional(),
    recursiveReferenceValidation: RecursiveReferenceValidationSchema.optional(),
    cacheConfig: CacheConfigSchema.optional(),
    caching: z.object({
        enableFilesystemCache: z.boolean().optional(),
        filesystemCacheDirectory: z.string().min(1).max(1024).refine(
            value => !value.includes('\0') && !value.split(/[\\/]/).includes('..'),
            { message: 'Filesystem cache directory must not contain null bytes or parent-directory traversal (..)' },
        ).optional(),
    }).strict().optional(),
    autoApplyCustomRules: z.boolean().optional(),
    engine: z.string().optional(),
    excludedPaths: z.array(z.string()).optional(),
    advisorRules: z.array(AdvisorRuleSchema).optional(),
}).strict();

export function applySettingsCrossFieldRules(
    settings: {
        aspects: Record<string, { enabled: boolean }>;
        resourceTypes: { includedTypes: string[]; excludedTypes: string[] };
    },
    context: z.RefinementCtx,
): void {
    const includedTypes = settings.resourceTypes.includedTypes;
    const excludedTypes = new Set(settings.resourceTypes.excludedTypes);
    const conflicts = includedTypes.filter(resourceType => excludedTypes.has(resourceType));
    if (conflicts.length > 0) {
        context.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['resourceTypes'],
            message: `Resource types cannot be both included and excluded: ${conflicts.join(', ')}`,
        });
    }
    if (new Set(includedTypes).size !== includedTypes.length) {
        context.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['resourceTypes', 'includedTypes'],
            message: 'Included resource types must not contain duplicates',
        });
    }
    if (excludedTypes.size !== settings.resourceTypes.excludedTypes.length) {
        context.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['resourceTypes', 'excludedTypes'],
            message: 'Excluded resource types must not contain duplicates',
        });
    }
    if (!Object.values(settings.aspects).some(aspect => aspect.enabled)) {
        context.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['aspects'],
            message: 'At least one validation aspect must be enabled',
        });
    }
}

export const EngineValidationSettingsSchema = EngineValidationSettingsObjectSchema.superRefine(
    applySettingsCrossFieldRules,
);

/** Sparse update contract for engine validation settings. */
export const EngineValidationSettingsUpdateSchema = EngineValidationSettingsObjectSchema.partial().extend({
    aspects: z.object({
        structural: ValidationAspectConfigSchema.partial().optional(),
        profile: ValidationAspectConfigSchema.partial().optional(),
        terminology: ValidationAspectConfigSchema.partial().optional(),
        reference: ValidationAspectConfigSchema.partial().optional(),
        invariant: ValidationAspectConfigSchema.partial().optional(),
        custom_rule: ValidationAspectConfigSchema.partial().optional(),
        metadata: ValidationAspectConfigSchema.partial().optional(),
    }).strict().optional(),
    performance: EnginePerformanceConfigSchema.partial().optional(),
    resourceTypes: ResourceTypesConfigSchema.partial().optional(),
    mii: MiiValidationSettingsSchema.partial().optional(),
    terminologyFallback: EngineValidationSettingsObjectSchema.shape.terminologyFallback.unwrap().partial().optional(),
    offlineConfig: EngineValidationSettingsObjectSchema.shape.offlineConfig.unwrap().partial().optional(),
    terminologyResolution: TerminologyResolutionSchema.partial().extend({
        snapshot: TerminologyResolutionSchema.shape.snapshot.unwrap().partial().optional(),
        serverDelegation: TerminologyResolutionSchema.shape.serverDelegation.unwrap().partial().optional(),
        twoPhaseExpansion: TerminologyResolutionSchema.shape.twoPhaseExpansion.unwrap().partial().optional(),
    }).optional(),
    advancedTerminology: AdvancedTerminologyConfigSchema.partial().extend({
        hierarchyValidation: AdvancedTerminologyConfigSchema.shape.hierarchyValidation.partial().optional(),
        eclValidation: AdvancedTerminologyConfigSchema.shape.eclValidation.partial().optional(),
        crossMappingValidation: AdvancedTerminologyConfigSchema.shape.crossMappingValidation.partial().extend({
            checkPairs: z.array(AdvancedTerminologyConfigSchema.shape.crossMappingValidation.shape.checkPairs
                .unwrap().element.partial()).optional(),
        }).optional(),
    }).optional(),
    packageDownload: EnginePackageDownloadConfigSchema.partial().optional(),
    recursiveReferenceValidation: RecursiveReferenceValidationSchema.partial().optional(),
    cacheConfig: CacheConfigSchema.partial().optional(),
    caching: EngineValidationSettingsObjectSchema.shape.caching.unwrap().partial().optional(),
    terminologyServers: z.array(TerminologyServerSchema).optional(),
    circuitBreaker: CircuitBreakerConfigSchema.optional(),
    profileSources: ProfileSourcesConfigSchema.optional(),
    imposedProfiles: ImposedProfilesConfigSchema.partial().optional(),
    advisorRules: z.array(AdvisorRuleSchema).optional(),
}).strict();

export type EngineValidationSettingsZod = z.infer<typeof EngineValidationSettingsSchema>;
export type EngineValidationSettingsUpdateZod = z.infer<typeof EngineValidationSettingsUpdateSchema>;
export type ValidationAspectConfigZod = z.infer<typeof ValidationAspectConfigSchema>;
export type ProfileSourcesConfigZod = z.infer<typeof ProfileSourcesConfigSchema>;
export type AdvancedTerminologyConfigZod = z.infer<typeof AdvancedTerminologyConfigSchema>;
export type TerminologyServerZod = z.infer<typeof TerminologyServerSchema>;

export function parseEngineSettings(data: unknown): EngineValidationSettingsZod {
    return EngineValidationSettingsSchema.parse(normalizeValidationSettings(data as Record<string, unknown>));
}

export function safeParseEngineSettings(data: unknown) {
    return EngineValidationSettingsSchema.safeParse(normalizeValidationSettings(data as Record<string, unknown>));
}

export function parseEngineSettingsUpdate(data: unknown): EngineValidationSettingsUpdateZod {
    return EngineValidationSettingsUpdateSchema.parse(normalizeValidationSettings(data as Record<string, unknown>));
}

export function safeParseEngineSettingsUpdate(data: unknown) {
    return EngineValidationSettingsUpdateSchema.safeParse(normalizeValidationSettings(data as Record<string, unknown>));
}

export function hasValidSettingsFields(data: unknown): boolean {
    if (!data || typeof data !== 'object') return false;
    const result = EngineValidationSettingsUpdateSchema.safeParse(normalizeValidationSettings(data as Record<string, unknown>));
    return result.success && Object.keys(result.data).length > 0;
}

/** @deprecated Use EngineValidationSettingsSchema (or Records' platform schema). */
export const ValidationSettingsSchema = EngineValidationSettingsSchema;
/** @deprecated Use EngineValidationSettingsUpdateSchema (or Records' platform schema). */
export const ValidationSettingsUpdateSchema = EngineValidationSettingsUpdateSchema;
/** @deprecated Use EngineValidationSettingsZod. */
export type ValidationSettingsZod = EngineValidationSettingsZod;
/** @deprecated Use EngineValidationSettingsUpdateZod. */
export type ValidationSettingsUpdateZod = EngineValidationSettingsUpdateZod;
/** @deprecated Use parseEngineSettings. */
export const parseSettings = parseEngineSettings;
/** @deprecated Use safeParseEngineSettings. */
export const safeParseSettings = safeParseEngineSettings;
/** @deprecated Use parseEngineSettingsUpdate. */
export const parseSettingsUpdate = parseEngineSettingsUpdate;
/** @deprecated Use safeParseEngineSettingsUpdate. */
export const safeParseSettingsUpdate = safeParseEngineSettingsUpdate;
