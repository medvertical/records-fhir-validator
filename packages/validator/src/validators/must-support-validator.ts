import type { ValidationIssue } from '@records-fhir/validation-types';
import { getValidationTargets } from '../business-rules/index.js';
import { getDirectValue, isValueEmpty } from '../core/executors/structural-primitive-sanity-rules.js';
import { isConcreteChoiceProperty } from '../core/fhir-primitive-sidecar.js';
import type { ElementDefinition, StructureDefinition } from '../core/structure-definition-types.js';
import { createValidationIssue } from '../issues/index.js';
import { shouldSkipMustSupportForResource } from './must-support-applicability.js';

/** Validator for MustSupport elements marked with mustSupport=true. */
export class MustSupportValidator {
    private mustSupportSeverity: 'error' | 'warning' | 'information' = 'warning';

    setMustSupportSeverity(severity: 'error' | 'warning' | 'information'): void {
        this.mustSupportSeverity = severity;
    }

    validateMustSupportElement(
        path: string,
        profileUrl: string,
        resource?: unknown,
        elementDef: { sliceName?: string } = {},
        mustSupportSeverity: 'error' | 'warning' | 'information' = this.mustSupportSeverity,
    ): ValidationIssue[] {
        if (resource !== undefined && this.shouldSkipMustSupportElement(resource, path, elementDef)) {
            return [];
        }
        return [createValidationIssue({
            code: 'profile-mustsupport-missing',
            path,
            resourceType: getResourceType(resource),
            profile: profileUrl,
            messageParams: { element: path },
            severityOverride: mustSupportSeverity === 'information' ? 'info' : mustSupportSeverity,
        })];
    }

    private shouldSkipMustSupportElement(resource: unknown, path: string, elementDef: { sliceName?: string }): boolean {
        if (!isRecord(resource)) return false;
        if (path.endsWith('.extension') && !elementDef.sliceName) return true;
        const parts = path.split('.');
        if (parts[parts.length - 1] === 'extension' && parts[parts.length - 2]?.startsWith('_')) return true;
        return !mustSupportParentExists(resource, path) || shouldSkipMustSupportForResource(resource, path);
    }

    private checkElementExists<TResource>(
        resource: TResource, path: string, getValueAtPath: (resource: TResource, path: string) => unknown,
    ): boolean {
        if (getValidationTargets(resource, path).some(t => !isValueEmpty(t.value))) return true;
        if (!isValueEmpty(getDirectValue(resource, path))) return true;
        try { return !isValueEmpty(getValueAtPath(resource, path)); } catch { return false; }
    }

    async validateAllMustSupportElements<TResource>(
        resource: TResource,
        structureDef: StructureDefinition,
        profileUrl: string,
        getValueAtPath: (resource: TResource, path: string) => unknown,
        alreadyCheckedPaths: Set<string> = new Set(),
        mustSupportSeverity: 'error' | 'warning' | 'information' = this.mustSupportSeverity,
    ): Promise<ValidationIssue[]> {
        const issues: ValidationIssue[] = [];
        const resourceType = getResourceType(resource);
        if (!structureDef.snapshot?.element) return issues;

        for (const elementDef of structureDef.snapshot.element) {
            if (elementDef.mustSupport !== true) continue;
            const path = elementDef.path;
            if (path === resourceType) continue;
            if (
                resourceType === 'StructureDefinition'
                && (path.startsWith('StructureDefinition.snapshot.element.')
                    || path.startsWith('StructureDefinition.differential.element.'))
            ) continue;
            if (alreadyCheckedPaths.has(path) || this.shouldSkipMustSupportElement(resource, path, elementDef)) continue;

            const parentPath = path.split('.').slice(0, -1).join('.');
            if (parentPath && parentPath !== resourceType && !this.checkElementExists(resource, parentPath, getValueAtPath)) {
                continue;
            }
            if (!this.checkElementExists(resource, path, getValueAtPath)) {
                issues.push(createValidationIssue({
                    code: 'profile-mustsupport-missing',
                    path,
                    resourceType,
                    profile: profileUrl,
                    messageParams: { element: path },
                    severityOverride: mustSupportSeverity === 'information' ? 'info' : mustSupportSeverity,
                }));
            }
        }
        return issues;
    }
}

function mustSupportParentExists(resource: unknown, path: string): boolean {
    const parentPath = path.split('.').slice(0, -1).join('.');
    if (!parentPath || parentPath === getResourceType(resource)) return true;
    if (getValidationTargets(resource, parentPath).some(target => !isValueEmpty(target.value))) return true;
    return !isValueEmpty(getDirectValue(resource, parentPath));
}

function getResourceType(resource: unknown): string {
    return isRecord(resource) && typeof resource.resourceType === 'string' ? resource.resourceType : 'Unknown';
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// ============================================================================
// Opt-In US Core MustSupport & USCDI Choice-Group Readiness Validation
// ============================================================================

export type MustSupportSeverity = 'info' | 'warning' | 'error';

export interface MustSupportReadinessSummary {
    profileUrl: string;
    totalElements: number;
    populatedCount: number;
    missingCount: number;
    choiceGroupsSatisfied: number;
    coveragePct: number;
    missingPaths: string[];
}

export interface MustSupportEvaluation {
    issues: ValidationIssue[];
    summary: MustSupportReadinessSummary;
}

export interface EvaluateMustSupportInput {
    resource: Record<string, unknown>;
    structureDef: StructureDefinition;
    profileUrl?: string;
    severity?: MustSupportSeverity;
    /** Optional explicit OR-alternative choice groups (element IDs or paths). */
    choiceGroups?: readonly (readonly string[])[];
}

/** Well-known US Core / USCDI MustSupport OR-alternative choice groups. */
export const US_CORE_CHOICE_GROUPS: readonly (readonly string[])[] = [
    ['DocumentReference.content.attachment.data', 'DocumentReference.content.attachment.url'],
    ['Observation.value[x]', 'Observation.dataAbsentReason', 'Observation.component'],
    ['Observation.component.value[x]', 'Observation.component.dataAbsentReason'],
    ['Condition.onset[x]', 'Condition.abatement[x]'],
    ['DiagnosticReport.effective[x]', 'DiagnosticReport.issued'],
    ['DiagnosticReport.result', 'DiagnosticReport.presentedForm'],
    ['Encounter.reasonCode', 'Encounter.reasonReference'],
    ['MedicationRequest.reasonCode', 'MedicationRequest.reasonReference'],
];

const BOILERPLATE_ROOT_FIELDS = new Set(['id', 'meta', 'implicitRules', 'language', 'text']);

interface SnapshotIndex {
    rootType: string;
    elements: readonly ElementDefinition[];
    byId: ReadonlyMap<string, ElementDefinition>;
    byPath: ReadonlyMap<string, ElementDefinition>;
}

interface ChildConstraint {
    leaf: string;
    kind: 'fixed' | 'pattern';
    value: unknown;
}

const elementKeyOf = (el: ElementDefinition): string => el.id ?? (el.sliceName ? `${el.path}:${el.sliceName}` : el.path);
const stripVersion = (url: string): string => (url.includes('|') ? url.slice(0, url.indexOf('|')) : url);
const stripSlices = (id: string): string => id.split('.').map(s => (s.includes(':') ? s.slice(0, s.indexOf(':')) : s)).join('.');
const capitalizeType = (code: string): string => (code.length > 0 ? code[0].toUpperCase() + code.slice(1) : code);

function buildSnapshotIndex(structureDef: StructureDefinition): SnapshotIndex {
    const elements = structureDef.snapshot?.element ?? structureDef.differential?.element ?? [];
    const rootType = elements[0]?.path?.split('.')[0] ?? structureDef.type;
    const byId = new Map<string, ElementDefinition>();
    const byPath = new Map<string, ElementDefinition>();
    for (const el of elements) {
        if (!el.path) continue;
        byId.set(elementKeyOf(el), el);
        if (!el.sliceName && !el.id?.includes(':') && !byPath.has(el.path)) byPath.set(el.path, el);
    }
    return { rootType, elements, byId, byPath };
}

/**
 * Extracts MustSupport ElementDefinitions from a profile snapshot (or differential fallback),
 * skipping root, prohibited (`max === '0'`), generic unsliced extensions, and boilerplate
 * (`id`, `meta`, `implicitRules`, `language`, `text`) unless explicitly constrained in differential.
 */
export function extractMustSupportElements(structureDef: StructureDefinition): ElementDefinition[] {
    const elements = structureDef.snapshot?.element ?? structureDef.differential?.element ?? [];
    const rootType = elements[0]?.path?.split('.')[0] ?? structureDef.type;
    const diffKeys = new Set<string>();
    for (const d of structureDef.differential?.element ?? []) {
        if (d.id) diffKeys.add(d.id);
        if (d.path) diffKeys.add(d.path);
    }

    const result: ElementDefinition[] = [];
    const seen = new Set<string>();
    for (const el of elements) {
        if (el.mustSupport !== true || !el.path || el.max === '0' || el.path === rootType || !el.path.includes('.')) continue;
        const key = elementKeyOf(el);
        const topField = el.path.split('.')[1];
        if (BOILERPLATE_ROOT_FIELDS.has(topField) && !diffKeys.has(key) && !diffKeys.has(el.path)) continue;
        if ((el.path.endsWith('.extension') || el.path.endsWith('.modifierExtension')) && !el.sliceName && !el.id?.includes(':')) {
            continue;
        }
        if (seen.has(key)) continue;
        seen.add(key);
        result.push(el);
    }
    return result;
}

function getAncestorIds(elementId: string, rootType: string): string[] {
    const parts = elementId.split('.');
    const start = parts[0] === rootType ? 1 : 0;
    const ancestors: string[] = [];
    for (let i = start; i < parts.length - 1; i++) ancestors.push(parts.slice(0, i + 1).join('.'));
    return ancestors;
}

function extractFixedOrPattern(el: ElementDefinition): Array<{ kind: 'fixed' | 'pattern'; value: unknown }> {
    const out: Array<{ kind: 'fixed' | 'pattern'; value: unknown }> = [];
    for (const [k, v] of Object.entries(el)) {
        if (v === undefined) continue;
        if (k.startsWith('fixed') && k.length > 5) out.push({ kind: 'fixed', value: v });
        else if (k.startsWith('pattern') && k.length > 7) out.push({ kind: 'pattern', value: v });
    }
    return out;
}

function matchesPattern(actual: unknown, pattern: unknown): boolean {
    if (pattern === null || pattern === undefined || typeof pattern !== 'object') return actual === pattern;
    if (Array.isArray(pattern)) return Array.isArray(actual) && pattern.every(p => actual.some(a => matchesPattern(a, p)));
    return isRecord(actual) && Object.entries(pattern as Record<string, unknown>).every(([k, v]) => matchesPattern(actual[k], v));
}

function matchesFixed(actual: unknown, fixed: unknown): boolean {
    if (fixed === null || fixed === undefined || typeof fixed !== 'object') return actual === fixed;
    if (Array.isArray(fixed)) return Array.isArray(actual) && actual.length === fixed.length && fixed.every((f, i) => matchesFixed(actual[i], f));
    if (!isRecord(actual)) return false;
    const entries = Object.entries(fixed as Record<string, unknown>);
    const actualKeys = Object.keys(actual).filter(k => k !== 'id' && k !== 'extension');
    return actualKeys.length === entries.length && entries.every(([k, v]) => matchesFixed(actual[k], v));
}

function resolveRelativeNodes(root: unknown, relPath: string): unknown[] {
    if (!relPath) return [root];
    let nodes: unknown[] = [root];
    for (const seg of relPath.split('.')) {
        const next: unknown[] = [];
        for (const node of nodes) {
            if (!isRecord(node) || node[seg] === undefined) continue;
            const val = node[seg];
            if (Array.isArray(val)) next.push(...val);
            else next.push(val);
        }
        nodes = next;
        if (nodes.length === 0) break;
    }
    return nodes;
}

function matchesSliceCandidate(
    candidate: unknown, sliceId: string, sliceDef: ElementDefinition | undefined, index: SnapshotIndex, baseField: string,
): boolean {
    if (isValueEmpty(candidate)) return false;
    if (baseField === 'extension' || baseField === 'modifierExtension') {
        const expectedUrls = new Set<string>();
        for (const t of sliceDef?.type ?? []) for (const p of t.profile ?? []) expectedUrls.add(stripVersion(p));
        const urlEl = index.byId.get(`${sliceId}.url`);
        for (const c of urlEl ? extractFixedOrPattern(urlEl) : []) {
            if (typeof c.value === 'string') expectedUrls.add(stripVersion(c.value));
        }
        if (expectedUrls.size > 0) {
            return isRecord(candidate) && typeof candidate.url === 'string' && expectedUrls.has(stripVersion(candidate.url));
        }
    }

    let checked = false;
    for (const c of sliceDef ? extractFixedOrPattern(sliceDef) : []) {
        checked = true;
        if (!(c.kind === 'fixed' ? matchesFixed(candidate, c.value) : matchesPattern(candidate, c.value))) return false;
    }

    const slicePrefix = `${sliceId}.`;
    const grouped = new Map<string, ChildConstraint[]>();
    for (const el of index.elements) {
        const id = elementKeyOf(el);
        if (!id.startsWith(slicePrefix)) continue;
        const relId = id.slice(slicePrefix.length);
        if (relId.includes(':')) continue;
        const constraints = extractFixedOrPattern(el);
        if (constraints.length === 0) continue;
        const dot = relId.lastIndexOf('.');
        const parentRel = dot >= 0 ? relId.slice(0, dot) : '';
        const leaf = dot >= 0 ? relId.slice(dot + 1) : relId;
        const list = grouped.get(parentRel) ?? [];
        for (const c of constraints) list.push({ leaf, kind: c.kind, value: c.value });
        grouped.set(parentRel, list);
    }

    for (const [parentRel, constraints] of grouped) {
        checked = true;
        const matched = resolveRelativeNodes(candidate, parentRel).some(node =>
            isRecord(node) && constraints.every(c => (c.kind === 'fixed' ? matchesFixed(node[c.leaf], c.value) : matchesPattern(node[c.leaf], c.value))),
        );
        if (!matched) return false;
    }
    return checked || !isValueEmpty(candidate);
}

function expandUnslicedField(node: Record<string, unknown>, field: string): unknown[] {
    if (field.endsWith('[x]')) {
        const base = field.slice(0, -3);
        const matches: unknown[] = [];
        for (const [k, v] of Object.entries(node)) {
            if (isConcreteChoiceProperty(k, base)) {
                if (Array.isArray(v)) matches.push(...v);
                else if (v !== undefined) matches.push(v);
            } else if (k.startsWith('_') && isConcreteChoiceProperty(k.slice(1), base) && !isValueEmpty(v)) {
                matches.push(v);
            }
        }
        return matches;
    }
    const val = node[field] !== undefined ? node[field] : node[`_${field}`];
    return val === undefined ? [] : (Array.isArray(val) ? val : [val]);
}

function resolveElementNodes(resource: Record<string, unknown>, elementId: string, index: SnapshotIndex): unknown[] {
    const parts = elementId.split('.');
    let nodes: unknown[] = [resource];
    let prefix = parts[0] ?? index.rootType;
    for (let i = parts[0] === index.rootType ? 1 : 0; i < parts.length; i++) {
        const seg = parts[i];
        prefix = `${prefix}.${seg}`;
        const colon = seg.indexOf(':');
        const next: unknown[] = [];
        if (colon < 0) {
            for (const node of nodes) if (isRecord(node)) next.push(...expandUnslicedField(node, seg));
        } else {
            const baseField = seg.slice(0, colon);
            const sliceName = seg.slice(colon + 1);
            const sliceDef = index.byId.get(prefix);
            if (baseField.endsWith('[x]')) {
                const base = baseField.slice(0, -3);
                const concreteProp = sliceName.startsWith(base) && sliceName.length > base.length
                    ? sliceName
                    : (sliceDef?.type?.[0]?.code ? `${base}${capitalizeType(sliceDef.type[0].code)}` : sliceName);
                for (const node of nodes) if (isRecord(node)) next.push(...expandUnslicedField(node, concreteProp));
            } else {
                for (const node of nodes) {
                    if (!isRecord(node)) continue;
                    for (const cand of expandUnslicedField(node, baseField)) {
                        if (matchesSliceCandidate(cand, prefix, sliceDef, index, baseField)) next.push(cand);
                    }
                }
            }
        }
        nodes = next;
        if (nodes.length === 0) break;
    }
    return nodes;
}

function hasDistinctTypeAlternatives(ids: readonly string[], byId: ReadonlyMap<string, ElementDefinition>): boolean {
    const codes = new Set<string>();
    for (const id of ids) {
        const types = (byId.get(id)?.type ?? []).map(t => t.code).filter(Boolean);
        if (types.length !== 1 || types[0] === 'Extension') return false;
        codes.add(types[0]);
    }
    return codes.size === ids.length;
}

function buildChoiceGroups(
    msElements: readonly ElementDefinition[],
    index: SnapshotIndex,
    msById: ReadonlyMap<string, ElementDefinition>,
    customChoiceGroups?: readonly (readonly string[])[],
): Map<string, string[]> {
    const activeIds = new Set(msById.keys());
    const pathToIds = new Map<string, string[]>();
    for (const el of msElements) {
        const list = pathToIds.get(el.path) ?? [];
        list.push(elementKeyOf(el));
        pathToIds.set(el.path, list);
    }

    const memberToGroup = new Map<string, string[]>();
    const registerGroup = (members: string[]): void => {
        const unique = [...new Set(members)].filter(id => activeIds.has(id) && !memberToGroup.has(id));
        if (unique.length < 2) return;
        for (const id of unique) memberToGroup.set(id, unique);
    };

    for (const groupSpec of [...(customChoiceGroups ?? []), ...US_CORE_CHOICE_GROUPS]) {
        const matched: string[] = [];
        for (const entry of groupSpec) {
            if (activeIds.has(entry)) matched.push(entry);
            else if (pathToIds.has(entry)) matched.push(...pathToIds.get(entry)!);
        }
        registerGroup(matched);
    }

    for (const [path, ids] of pathToIds) {
        const slicedIds = ids.filter(id => id.includes(':'));
        if (slicedIds.length < 2) continue;
        const rootEl = index.byPath.get(path);
        const isTypeChoice = path.endsWith('[x]')
            || Boolean(rootEl?.slicing?.discriminator?.some(d => d.type === 'type'))
            || hasDistinctTypeAlternatives(slicedIds, msById);
        if (isTypeChoice) registerGroup(slicedIds);
    }
    return memberToGroup;
}

function choiceVariantsForPolymorphic(el: ElementDefinition): string[] | undefined {
    if (!el.path.endsWith('[x]') || el.sliceName) return undefined;
    const base = el.path.slice(0, -3);
    const types = [...new Set((el.type ?? []).map(t => t.code).filter(Boolean))];
    return types.length >= 2 ? types.map(code => `${base}${capitalizeType(code)}`) : undefined;
}

function createMissingMustSupportIssue(
    el: ElementDefinition,
    elementId: string,
    resourceType: string,
    profileUrl: string,
    severity: MustSupportSeverity,
    customMessage: string,
    choiceGroup?: string[],
): ValidationIssue {
    return createValidationIssue({
        code: 'profile-must-support-missing',
        path: el.path,
        resourceType,
        profile: profileUrl,
        aspectOverride: 'profile',
        severityOverride: severity,
        customMessage,
        details: { profileUrl, elementId, ...(choiceGroup ? { choiceGroup } : {}) },
        target: { path: el.path, elementId, ...(el.sliceName ? { sliceName: el.sliceName } : {}) },
    });
}

/** Evaluates opt-in US Core MustSupport & USCDI Choice-Group Readiness on a clinical resource instance. */
export function evaluateMustSupportReadiness(input: EvaluateMustSupportInput): MustSupportEvaluation {
    const { resource, structureDef, severity = 'info', choiceGroups } = input;
    const profileUrl = input.profileUrl ?? structureDef.url;
    const resourceType = typeof resource.resourceType === 'string' ? resource.resourceType : structureDef.type;
    const index = buildSnapshotIndex(structureDef);
    const msElements = extractMustSupportElements(structureDef);
    const msById = new Map<string, ElementDefinition>(msElements.map(el => [elementKeyOf(el), el]));
    const memberToGroup = buildChoiceGroups(msElements, index, msById, choiceGroups);

    const populatedCache = new Map<string, boolean>();
    const checkPopulated = (id: string): boolean => {
        const cached = populatedCache.get(id);
        if (cached !== undefined) return cached;
        const populated = resolveElementNodes(resource, id, index).some(v => !isValueEmpty(v));
        populatedCache.set(id, populated);
        return populated;
    };

    const issues: ValidationIssue[] = [];
    const missingPaths: string[] = [];
    const evaluatedIds = new Set<string>();
    const unchosenBranchIds = new Set<string>();
    let populatedCount = 0;
    let missingCount = 0;
    let choiceGroupsSatisfied = 0;

    const isGatedOut = (elementId: string): boolean => {
        for (const ancId of getAncestorIds(elementId, index.rootType)) {
            if (unchosenBranchIds.has(ancId)) return true;
            if (checkPopulated(ancId)) continue;
            const ancDef = index.byId.get(ancId) ?? index.byPath.get(stripSlices(ancId));
            // Gate child when parent is absent and not MustSupport, or is an unpopulated OR-choice branch
            if (ancDef?.mustSupport !== true || memberToGroup.has(ancId)) return true;
        }
        return false;
    };

    for (const el of msElements) {
        const id = elementKeyOf(el);
        if (evaluatedIds.has(id)) continue;

        const group = memberToGroup.get(id);
        if (group) {
            const activeMembers = group.filter(mId => !isGatedOut(mId));
            for (const mId of group) evaluatedIds.add(mId);
            if (activeMembers.length === 0) continue;

            const anyPopulated = activeMembers.some(checkPopulated);
            for (const mId of activeMembers) if (!checkPopulated(mId)) unchosenBranchIds.add(mId);
            if (anyPopulated) { populatedCount++; choiceGroupsSatisfied++; }
            else {
                missingCount++;
                const primaryId = activeMembers[0];
                const displayChoice = activeMembers.join(' | ');
                missingPaths.push(displayChoice);
                issues.push(createMissingMustSupportIssue(
                    msById.get(primaryId) ?? el, primaryId, resourceType, profileUrl, severity,
                    `Missing MustSupport choice group (at least one of: ${displayChoice}) for profile ${profileUrl}`,
                    activeMembers,
                ));
            }
            continue;
        }

        evaluatedIds.add(id);
        if (isGatedOut(id)) continue;
        if (checkPopulated(id)) {
            populatedCount++;
            if (el.path.endsWith('[x]') && !el.sliceName) choiceGroupsSatisfied++;
        } else {
            missingCount++;
            missingPaths.push(id);
            issues.push(createMissingMustSupportIssue(
                el, id, resourceType, profileUrl, severity,
                `Missing MustSupport element '${id}' for profile ${profileUrl}`,
                choiceVariantsForPolymorphic(el),
            ));
        }
    }

    const totalElements = populatedCount + missingCount;
    const coveragePct = totalElements === 0 ? 100 : Math.round((populatedCount / totalElements) * 1000) / 10;
    return {
        issues,
        summary: { profileUrl, totalElements, populatedCount, missingCount, choiceGroupsSatisfied, coveragePct, missingPaths },
    };
}

export function validateMustSupportReadiness(input: EvaluateMustSupportInput): ValidationIssue[] {
    return evaluateMustSupportReadiness(input).issues;
}

export function summarizeMustSupportReadiness(input: EvaluateMustSupportInput): MustSupportReadinessSummary {
    return evaluateMustSupportReadiness(input).summary;
}
