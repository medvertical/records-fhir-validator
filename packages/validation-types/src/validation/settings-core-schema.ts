import { z } from 'zod';

export const ValidationAspectSchema = z.enum([
    'structural', 'profile', 'terminology', 'reference', 'invariant', 'custom_rule', 'metadata', 'anomaly'
]);

export const EngineValidationAspectSchema = z.enum([
    'structural', 'profile', 'terminology', 'reference', 'invariant', 'custom_rule', 'metadata'
]);

export const ValidationSeveritySchema = z.enum([
    'fatal', 'error', 'warning', 'information', 'info', 'inherit'
]);

export const ValidationStrictnessSchema = z.enum([
    'compatibility', 'standard', 'strict'
]);

export const FHIRVersionSchema = z.enum(['R4', 'R5', 'R6']);

export const StructuralValidationEngineSchema = z.enum(['records', 'schema', 'hapi', 'server']);
export const ProfileValidationEngineSchema = z.enum(['records', 'hapi', 'server', 'auto']);
export const TerminologyValidationEngineSchema = z.enum(['records', 'server', 'terminology-servers', 'cached', 'hapi']);
export const ReferenceValidationEngineSchema = z.enum(['records', 'internal', 'server']);
export const InvariantValidationEngineSchema = z.enum(['fhirpath', 'hapi']);
export const CustomRuleValidationEngineSchema = z.enum(['fhirpath', 'custom']);
export const MetadataValidationEngineSchema = z.enum(['records', 'schema', 'hapi']);

export const ValidationAspectConfigSchema = z.object({
    enabled: z.boolean(),
    severity: ValidationSeveritySchema,
    engine: z.string().optional(),
});

export const ProfileSourcesConfigSchema = z.object({
    simplifier: z.boolean(),
    packageRegistry: z.boolean(),
});

export const DEFAULT_PROFILE_SOURCES_CONFIG = {
    simplifier: true,
    packageRegistry: true,
} satisfies z.infer<typeof ProfileSourcesConfigSchema>;

export function normalizeProfileSourcesConfig(value: unknown): z.infer<typeof ProfileSourcesConfigSchema> {
    const source = typeof value === 'object' && value !== null ? value as Record<string, unknown> : {};
    return {
        simplifier: typeof source.simplifier === 'boolean'
            ? source.simplifier
            : DEFAULT_PROFILE_SOURCES_CONFIG.simplifier,
        packageRegistry: typeof source.packageRegistry === 'boolean'
            ? source.packageRegistry
            : DEFAULT_PROFILE_SOURCES_CONFIG.packageRegistry,
    };
}

export const EnginePackageDownloadConfigSchema = z.object({
    versionPolicy: z.enum(['prefer-stable', 'prefer-latest']),
    pinnedVersions: z.record(z.string(), z.string()),
    approvedPackages: z.array(z.string()),
    // Legacy evidence field; automatic downloads are governed by the allowlist and network policy.
    requireApproval: z.boolean(),
    autoDownload: z.boolean(),
}).strict();

export const RecursiveReferenceValidationSchema = z.object({
    enabled: z.boolean(),
    maxDepth: z.number(),
    validateExternal: z.boolean(),
    validateContained: z.boolean(),
    validateBundleEntries: z.boolean(),
    excludeResourceTypes: z.array(z.string()).optional(),
    maxReferencesPerResource: z.number().optional(),
    timeoutMs: z.number().optional(),
    validateTargetProfiles: z.boolean().optional(),
});

export const CacheConfigSchema = z.object({
    layers: z.object({
        L1: z.enum(['enabled', 'disabled']).optional(),
        L2: z.enum(['enabled', 'disabled']).optional(),
        L3: z.enum(['enabled', 'disabled']).optional(),
    }).optional(),
    l1MaxSizeMb: z.number().optional(),
    l2MaxSizeGb: z.number().optional(),
    l3MaxSizeGb: z.number().optional(),
    ttl: z.object({
        validation: z.number().optional(),
        profile: z.number().optional(),
        terminology: z.number().optional(),
        igPackage: z.number().optional(),
        default: z.number().optional(),
    }).optional(),
    enableWarmup: z.boolean().optional(),
    warmupProfiles: z.array(z.string()).optional(),
    warmupTerminologySystems: z.array(z.string()).optional(),
});

export const ImposedProfilePolicySchema = z.object({
    id: z.string().optional(),
    enabled: z.boolean().optional(),
    resourceType: z.string().min(1),
    profileUrl: z.string().min(1),
    label: z.string().optional(),
    packageId: z.string().optional(),
    packageVersion: z.string().optional(),
    reason: z.string().optional(),
});

export const ImposedProfilesConfigSchema = z.object({
    enabled: z.boolean(),
    policies: z.array(ImposedProfilePolicySchema),
});

function readRegexQuantifier(
    pattern: string,
    index: number,
): { nextIndex: number; repeatsMultiple: boolean; isOptional: boolean; isUnbounded: boolean; finiteChoices: number } | null {
    const ch = pattern[index];
    if (ch === '+' || ch === '*') {
        return {
            nextIndex: pattern[index + 1] === '?' ? index + 2 : index + 1,
            repeatsMultiple: true,
            isOptional: ch === '*',
            isUnbounded: true,
            finiteChoices: 1,
        };
    }
    if (ch === '?') {
        return {
            nextIndex: pattern[index + 1] === '?' ? index + 2 : index + 1,
            repeatsMultiple: false,
            isOptional: true,
            isUnbounded: false,
            finiteChoices: 2,
        };
    }
    if (ch === '{') {
        const match = /^\{(\d+)(?:,(\d*))?\}\??/.exec(pattern.slice(index));
        if (!match) return null;
        const min = Number(match[1]);
        const max = match[2] !== undefined ? (match[2] === '' ? Number.POSITIVE_INFINITY : Number(match[2])) : min;
        const span = Number.isFinite(max) ? Math.max(0, max - min) : Number.POSITIVE_INFINITY;
        const isUnbounded = !Number.isFinite(max) || span >= 20;
        return {
            nextIndex: index + match[0].length,
            repeatsMultiple: max > 1,
            isOptional: min === 0 && max === 1,
            isUnbounded,
            finiteChoices: isUnbounded ? 1 : span + 1,
        };
    }
    return null;
}

const MAX_SETTINGS_REGEX_UNBOUNDED = 2;
const MAX_SETTINGS_REGEX_ALT_GROUPS = 6;
const MAX_SETTINGS_REGEX_BACKTRACK_PRODUCT = 4_096;

interface SettingsRegexGroupState {
    hasQuantifier: boolean;
    hasAlternation: boolean;
    hasOwnAlternation: boolean;
    hasLookaround: boolean;
    hasOptional: boolean;
    prevWasUnbounded: boolean;
    branchUnbounded: number;
    maxBranchUnbounded: number;
    branchAltGroups: number;
    maxBranchAltGroups: number;
    branchBacktrackProduct: number;
    maxBranchBacktrackProduct: number;
}

function makeSettingsRegexGroup(isLookaround = false): SettingsRegexGroupState {
    return {
        hasQuantifier: false, hasAlternation: false, hasOwnAlternation: false, hasLookaround: isLookaround, hasOptional: false,
        prevWasUnbounded: false, branchUnbounded: 0, maxBranchUnbounded: 0,
        branchAltGroups: 0, maxBranchAltGroups: 0, branchBacktrackProduct: 1, maxBranchBacktrackProduct: 1,
    };
}

function recordSettingsQuant(
    state: SettingsRegexGroupState,
    quant: ReturnType<typeof readRegexQuantifier>,
): boolean {
    if (!quant) { state.prevWasUnbounded = false; return true; }
    if (quant.repeatsMultiple) state.hasQuantifier = true;
    else if (quant.isOptional) state.hasOptional = true;
    if (quant.isUnbounded) {
        if (state.prevWasUnbounded) return false;
        state.branchUnbounded += 1;
        if (state.branchUnbounded > MAX_SETTINGS_REGEX_UNBOUNDED) return false;
        state.prevWasUnbounded = true;
    } else {
        if (quant.finiteChoices > 1) {
            state.branchBacktrackProduct *= quant.finiteChoices;
            if (state.branchBacktrackProduct > MAX_SETTINGS_REGEX_BACKTRACK_PRODUCT) return false;
        }
        if (!quant.isOptional) state.prevWasUnbounded = false;
    }
    return true;
}

function isSafeSettingsRegex(pattern: string): boolean {
    if (pattern.length === 0 || pattern.length > 1_024) return false;
    const stack: SettingsRegexGroupState[] = [makeSettingsRegexGroup()];
    let inCharClass = false;
    let i = 0;
    while (i < pattern.length) {
        const ch = pattern[i];
        const current = stack[stack.length - 1];
        if (ch === '\\') {
            const next = pattern[i + 1];
            if (next === undefined) return false;
            if (!inCharClass && ((next >= '1' && next <= '9') || next === 'k')) return false;
            i += 2;
            if (!inCharClass) {
                const quant = readRegexQuantifier(pattern, i);
                if (!recordSettingsQuant(current, quant)) return false;
                if (quant) i = quant.nextIndex;
            }
            continue;
        }
        if (inCharClass) {
            if (ch === ']') {
                inCharClass = false;
                const quant = readRegexQuantifier(pattern, i + 1);
                if (!recordSettingsQuant(current, quant)) return false;
                if (quant) { i = quant.nextIndex; continue; }
            }
            i += 1;
            continue;
        }
        if (ch === '[') { inCharClass = true; i += 1; continue; }
        if (ch === '(') {
            const m1 = pattern[i + 2];
            const m2 = pattern[i + 3];
            const isLookaround = pattern[i + 1] === '?' && (m1 === '=' || m1 === '!' || (m1 === '<' && (m2 === '=' || m2 === '!')));
            stack.push(makeSettingsRegexGroup(isLookaround));
            i += 1;
            continue;
        }
        if (ch === ')') {
            if (stack.length <= 1) return false;
            const closed = stack.pop()!;
            const parent = stack[stack.length - 1];
            const closedUnbounded = Math.max(closed.maxBranchUnbounded, closed.branchUnbounded);
            const closedProduct = Math.max(closed.maxBranchBacktrackProduct, closed.branchBacktrackProduct);
            const quant = readRegexQuantifier(pattern, i + 1);
            if (quant?.repeatsMultiple) {
                if (closed.hasQuantifier || closed.hasAlternation || closed.hasLookaround || closed.hasOptional) return false;
                if (!recordSettingsQuant(parent, quant)) return false;
                i = quant.nextIndex;
                continue;
            }
            if (closed.hasQuantifier) parent.hasQuantifier = true;
            if (closed.hasAlternation) parent.hasAlternation = true;
            const altContribution = (closed.hasOwnAlternation ? 1 : 0)
                + Math.max(closed.maxBranchAltGroups, closed.branchAltGroups);
            if (altContribution > 0) {
                parent.branchAltGroups += altContribution;
                if (parent.branchAltGroups > MAX_SETTINGS_REGEX_ALT_GROUPS) return false;
            }
            if (closed.hasLookaround) parent.hasLookaround = true;
            if (closed.hasOptional || quant?.isOptional) parent.hasOptional = true;
            const groupMultiplier = closedProduct * (quant && !quant.isUnbounded ? quant.finiteChoices : 1);
            if (groupMultiplier > 1) {
                parent.branchBacktrackProduct *= groupMultiplier;
                if (parent.branchBacktrackProduct > MAX_SETTINGS_REGEX_BACKTRACK_PRODUCT) return false;
            }
            if (closedUnbounded > 0) {
                if (parent.prevWasUnbounded) return false;
                parent.branchUnbounded += closedUnbounded;
                if (parent.branchUnbounded > MAX_SETTINGS_REGEX_UNBOUNDED) return false;
                parent.prevWasUnbounded = closed.prevWasUnbounded;
            } else if (!quant?.isOptional && !closed.hasOptional) {
                parent.prevWasUnbounded = false;
            }
            i = quant ? quant.nextIndex : i + 1;
            continue;
        }
        if (ch === '|') {
            current.hasAlternation = true;
            current.hasOwnAlternation = true;
            current.maxBranchUnbounded = Math.max(current.maxBranchUnbounded, current.branchUnbounded);
            current.branchUnbounded = 0;
            current.maxBranchAltGroups = Math.max(current.maxBranchAltGroups, current.branchAltGroups);
            current.branchAltGroups = 0;
            current.maxBranchBacktrackProduct = Math.max(current.maxBranchBacktrackProduct, current.branchBacktrackProduct);
            current.branchBacktrackProduct = 1;
            current.prevWasUnbounded = false;
            i += 1;
            continue;
        }
        const quant = readRegexQuantifier(pattern, i + 1);
        if (!recordSettingsQuant(current, quant)) return false;
        if (quant) { i = quant.nextIndex; continue; }
        i += 1;
    }
    if (inCharClass || stack.length !== 1) return false;
    try {
        new RegExp(pattern);
        return true;
    } catch {
        return false;
    }
}

const SafeRegexStringSchema = z.string().max(1_024).refine(
    isSafeSettingsRegex,
    'Regex pattern must be valid and free of unsafe nested quantifiers or backreferences',
);

export const AdvisorRuleSchema = z.object({
    id: z.string(),
    action: z.enum(['suppress', 'override-severity', 'override-message']),
    match: z.object({
        code: z.union([z.string(), z.array(z.string())]).optional(),
        path: z.union([z.string(), z.array(z.string())]).optional(),
        pathRegex: z.union([SafeRegexStringSchema, z.array(SafeRegexStringSchema)]).optional(),
        message: z.string().optional(),
        messageRegex: z.union([SafeRegexStringSchema, z.array(SafeRegexStringSchema)]).optional(),
        aspect: z.union([z.string(), z.array(z.string())]).optional(),
        severity: z.union([z.string(), z.array(z.string())]).optional(),
        profile: z.union([z.string(), z.array(z.string())]).optional(),
        ruleId: z.union([z.string(), z.array(z.string())]).optional(),
        resourceType: z.union([z.string(), z.array(z.string())]).optional(),
    }),
    transform: z.object({
        severity: z.enum(['error', 'warning', 'information', 'info']).optional(),
        message: z.string().optional(),
    }).optional(),
    reason: z.string().optional(),
    enabled: z.boolean().optional(),
    priority: z.number().int().min(-10000).max(10000).optional(),
    expiresAt: z.string().datetime().optional(),
    origin: z.enum(['builtin', 'local', 'pack']).optional(),
    sourcePackRef: z.string().max(193).optional(),
    source: z.object({ profileReference: z.string().max(2000).optional(), packageId: z.string().max(200).optional(),
        packageVersion: z.string().max(100).optional(), path: z.string().max(1000).optional(), ruleKey: z.string().max(200).optional() }).optional(),
});
