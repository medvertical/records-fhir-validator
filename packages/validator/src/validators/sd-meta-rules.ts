import type { ValidationIssue } from '@records-fhir/validation-types';
import { findChoiceSidecarProperty, findConcreteChoiceProperty, resolveFhirSegmentValue } from '../core/fhir-primitive-sidecar.js';
import { constrainedProfileElements } from '../core/prepared-profile-rules.js';
import type { StructureDefinitionLoader } from '../core/structure-definition-loader.js';
import type { Constraint, ElementDefinition, StructureDefinition } from '../core/structure-definition-types.js';
import { createValidationIssue } from '../issues/index.js';
import { logger } from '../logger.js';
import { profileCanonicalMetadata } from '../utils/sensitive-logging-metadata.js';
import { applicableFhirFamiliesForSidecar, getVersionSpecificRange } from './version-specific-use.js';

const IMPLEMENTS_EXT_URL = 'http://hl7.org/fhir/StructureDefinition/structuredefinition-implements';
const CANONICAL_RESOURCE_URL = 'http://hl7.org/fhir/StructureDefinition/CanonicalResource';

const BINDABLE_TYPES = new Set([
  'code', 'Coding', 'CodeableConcept',
  'Quantity', 'SimpleQuantity', 'Duration', 'Age', 'Distance', 'Count', 'MoneyQuantity',
  'Range', 'string', 'uri', 'canonical', 'CodeableReference',
]);

const NUMERIC_RANGE_SUFFIXES = ['Integer', 'Integer64', 'Decimal', 'UnsignedInt', 'PositiveInt'];
const STRING_RANGE_SUFFIXES = ['Date', 'DateTime', 'Instant', 'Time'];

export function validateStructureDefinitionMetaRules(sd: StructureDefinition): ValidationIssue[] {
  const diffElements = getElementArray(sd.differential);
  const snapElements = getElementArray(sd.snapshot);
  return [
    ...validateRangeBounds(diffElements),
    ...validateSliceCardinalities(diffElements, snapElements),
    ...validateStatedBindings(diffElements, snapElements),
  ];
}

export async function validateCanonicalTargetProfiles(
  sd: StructureDefinition,
  fhirVersion: 'R4' | 'R5' | 'R6',
  sdLoader: StructureDefinitionLoader,
): Promise<ValidationIssue[]> {
  if (fhirVersion === 'R4') return [];
  const diffElements = getElementArray(sd.differential);
  const section = diffElements.length > 0 ? 'differential' : 'snapshot';
  const elements = diffElements.length > 0 ? diffElements : getElementArray(sd.snapshot);
  const issues: ValidationIssue[] = [];

  for (let i = 0; i < elements.length; i++) {
    const elem = elements[i];
    const types = Array.isArray(elem.type) ? elem.type : [];
    for (let t = 0; t < types.length; t++) {
      const typeSpec = types[t];
      if (!Array.isArray(typeSpec?.targetProfile)) continue;
      if (typeSpec.code === 'Reference' && Array.isArray(typeSpec._targetProfile)) {
        issues.push(...await checkVersionSpecificReferenceTargets(typeSpec, section, i, t, fhirVersion, sdLoader, sd));
        continue;
      }
      if (typeSpec.code !== 'canonical') continue;
      for (let k = 0; k < typeSpec.targetProfile.length; k++) {
        const targetUrl = typeSpec.targetProfile[k];
        if (typeof targetUrl !== 'string' || !targetUrl) continue;
        const targetSd = await loadSdSafe(sdLoader, targetUrl, fhirVersion, sd);
        if (!targetSd) continue;
        if ((await reachesCanonicalResource(targetSd, fhirVersion, sdLoader, new Set())) === false) {
          const targetId = targetSd.version ? `${targetSd.url}|${targetSd.version}` : (targetSd.url ?? targetUrl);
          issues.push(createValidationIssue({
            code: 'sd-canonical-target-not-canonical',
            path: `StructureDefinition.${section}.element[${i}].type[${t}].targetProfile[${k}]`,
            resourceType: 'StructureDefinition',
            customMessage: `Profile ${targetUrl} is for type StructureDefinition[${targetId}], which is not a Canonical Resource (which is required because the ${elem.path} element has the type canonical)`,
            severityOverride: 'error',
          }));
        }
      }
    }
  }
  return issues;
}

async function checkVersionSpecificReferenceTargets(
  typeSpec: NonNullable<ElementDefinition['type']>[number],
  section: string, i: number, t: number, fhirVersion: 'R4' | 'R5' | 'R6', sdLoader: StructureDefinitionLoader,
  referencingSd: StructureDefinition,
): Promise<ValidationIssue[]> {
  const issues: ValidationIssue[] = [];
  const targets = typeSpec.targetProfile ?? [];
  const sidecars = typeSpec._targetProfile ?? [];
  for (let k = 0; k < targets.length; k++) {
    const targetUrl = targets[k];
    const sidecar = sidecars[k];
    if (typeof targetUrl !== 'string' || !targetUrl || !getVersionSpecificRange(sidecar)) continue;
    const families = applicableFhirFamiliesForSidecar(sidecar, fhirVersion);
    let resolved = false;
    for (const family of families) {
      if (await loadSdSafe(sdLoader, targetUrl, family, referencingSd)) { resolved = true; break; }
    }
    if (!resolved) {
      issues.push(createValidationIssue({
        code: 'sd-target-profile-unresolved',
        path: `StructureDefinition.${section}.element[${i}].type[${t}].targetProfile[${k}]`,
        resourceType: 'StructureDefinition',
        customMessage: `Unable to resolve profile ${targetUrl}`,
        severityOverride: 'warning',
      }));
    }
  }
  return issues;
}

async function reachesCanonicalResource(
  sd: StructureDefinition, fhirVersion: 'R4' | 'R5' | 'R6',
  sdLoader: StructureDefinitionLoader, visited: Set<string>,
): Promise<boolean | null> {
  const canonical = stripVersion(sd.url);
  if (canonical === CANONICAL_RESOURCE_URL || sd.type === 'CanonicalResource') return true;
  if (canonical) {
    if (visited.has(canonical)) return false;
    visited.add(canonical);
  }
  const candidates: string[] = typeof sd.baseDefinition === 'string' && sd.baseDefinition ? [sd.baseDefinition] : [];
  for (const ext of Array.isArray(sd.extension) ? sd.extension : []) {
    if (!isRecord(ext) || ext.url !== IMPLEMENTS_EXT_URL) continue;
    const uri = typeof ext.valueUri === 'string' ? ext.valueUri
      : typeof ext.valueCanonical === 'string' ? ext.valueCanonical : undefined;
    if (uri) candidates.push(uri);
  }
  let hasUnresolvedAncestor = false;
  for (const nextUrl of candidates) {
    const nextCanonical = stripVersion(nextUrl);
    if (nextCanonical === CANONICAL_RESOURCE_URL) return true;
    if (nextCanonical && visited.has(nextCanonical)) continue;
    const nextSd = await loadSdSafe(sdLoader, nextUrl, fhirVersion, sd);
    if (!nextSd) { hasUnresolvedAncestor = true; continue; }
    const reached = await reachesCanonicalResource(nextSd, fhirVersion, sdLoader, visited);
    if (reached === true) return true;
    if (reached === null) hasUnresolvedAncestor = true;
  }
  return hasUnresolvedAncestor ? null : false;
}

function validateRangeBounds(diffElements: ElementDefinition[]): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const unslicedByPath = new Map<string, ElementDefinition>();
  for (const el of diffElements) {
    if (el.path && !el.sliceName && !isSliceScoped(el)) {
      unslicedByPath.set(el.path, el);
    }
  }

  for (const el of diffElements) {
    if (!el.path) continue;
    const id = el.id ?? el.path;
    const base = isSliceScoped(el) ? unslicedByPath.get(el.path) : undefined;
    const minEntry = extractBound(el, 'minValue') ?? (base ? extractBound(base, 'minValue') : undefined);
    const maxEntry = extractBound(el, 'maxValue') ?? (base ? extractBound(base, 'maxValue') : undefined);
    if (!minEntry || !maxEntry || minEntry.suffix !== maxEntry.suffix) continue;
    if (compareBoundValues(minEntry.value, maxEntry.value, minEntry.suffix) > 0) {
      issues.push(createValidationIssue({
        code: 'sd-range-contradiction',
        path: 'StructureDefinition.differential',
        resourceType: 'StructureDefinition',
        customMessage:
          `No value can meet the rules for ${id}: the minimum value ${minEntry.display} ` +
          `(from ${minEntry.sourceId}) is greater than the maximum value ${maxEntry.display} (from ${maxEntry.sourceId})`,
        severityOverride: 'error',
      }));
    }
  }
  return issues;
}

function validateSliceCardinalities(
  diffElements: ElementDefinition[],
  snapElements: ElementDefinition[],
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const unslicedDiffByPath = new Map<string, ElementDefinition>();
  const unslicedSnapByPath = new Map<string, ElementDefinition>();
  for (const el of diffElements) {
    if (el.path && !el.sliceName && !isSliceScoped(el)) unslicedDiffByPath.set(el.path, el);
  }
  for (const el of snapElements) {
    if (el.path && !el.sliceName && !isSliceScoped(el)) unslicedSnapByPath.set(el.path, el);
  }

  // 1. Sum of direct slices' min > slicer max
  for (const el of diffElements) {
    if (!el.path || !el.slicing || el.sliceName || isSliceScoped(el)) continue;
    const maxStr = el.max ?? unslicedSnapByPath.get(el.path)?.max;
    const maxVal = parseFiniteMax(maxStr);
    if (maxVal === undefined) continue;
    const directSlices = diffElements.filter(candidate =>
      candidate.path === el.path && typeof candidate.sliceName === 'string' && candidate.sliceName.length > 0,
    );
    const totalMin = directSlices.reduce((sum, slice) => sum + (typeof slice.min === 'number' ? slice.min : 0), 0);
    if (totalMin > maxVal) {
      issues.push(createValidationIssue({
        code: 'sd-slice-cardinality-sum',
        path: 'StructureDefinition.differential',
        resourceType: 'StructureDefinition',
        customMessage:
          `The slices of ${el.id ?? el.path} need at least ${totalMin} repetitions between them ` +
          `(the total of their minimum cardinalities), but ${el.id ?? el.path} allows at most ${maxVal}`,
        severityOverride: 'error',
      }));
    }
  }

  // 2. Slice child effective min > slicer child effective max
  for (const el of diffElements) {
    if (!el.path || el.sliceName || !isSliceScoped(el)) continue;
    const id = el.id ?? el.path;
    const slicerChild = unslicedDiffByPath.get(el.path) ?? unslicedSnapByPath.get(el.path);
    const effMin = typeof el.min === 'number' ? { value: el.min, sourceId: id }
      : typeof slicerChild?.min === 'number' ? { value: slicerChild.min, sourceId: slicerChild.id ?? slicerChild.path }
        : undefined;
    const ownMax = parseFiniteMax(el.max);
    const baseMax = parseFiniteMax(slicerChild?.max);
    const effMax = ownMax !== undefined && (baseMax === undefined || ownMax <= baseMax)
      ? { value: ownMax, sourceId: id }
      : baseMax !== undefined && slicerChild
        ? { value: baseMax, sourceId: slicerChild.id ?? slicerChild.path }
        : undefined;
    if (effMin && effMax && effMin.value > effMax.value) {
      issues.push(createValidationIssue({
        code: 'sd-slice-child-cardinality',
        path: 'StructureDefinition.differential',
        resourceType: 'StructureDefinition',
        customMessage:
          `No instance can meet the cardinality rules for ${id}: the minimum ${effMin.value} ` +
          `(from ${effMin.sourceId}) is greater than the maximum ${effMax.value} (from ${effMax.sourceId})`,
        severityOverride: 'error',
      }));
    }
  }
  return issues;
}

function validateStatedBindings(
  diffElements: ElementDefinition[],
  snapElements: ElementDefinition[],
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const snapIndexById = new Map<string, number>();
  for (let j = 0; j < snapElements.length; j++) {
    const id = snapElements[j].id ?? snapElements[j].path;
    if (id && !snapIndexById.has(id)) snapIndexById.set(id, j);
  }

  for (let i = 0; i < diffElements.length; i++) {
    const el = diffElements[i];
    if (!el.binding) continue;
    const id = el.id ?? el.path;
    const snapIdx = id ? snapIndexById.get(id) : undefined;
    const types = Array.isArray(el.type) && el.type.length > 0
      ? el.type
      : (snapIdx !== undefined && Array.isArray(snapElements[snapIdx]?.type) ? snapElements[snapIdx].type! : []);
    if (types.length === 0) continue;
    const codes = types.map(t => t.code).filter((c): c is string => typeof c === 'string' && c.length > 0);
    if (codes.length === 0 || codes.some(code => BINDABLE_TYPES.has(code))) continue;

    const typeList = `[${codes.join(', ')}]`;
    issues.push(createValidationIssue({
      code: 'sd-binding-non-bindable-type',
      path: `StructureDefinition.differential.element[${i}]`,
      resourceType: 'StructureDefinition',
      customMessage: `This element has a Binding but the types ${typeList} do not make this kind of constraint relevant`,
      severityOverride: 'error',
    }));
    if (snapIdx !== undefined && snapElements[snapIdx]?.binding) {
      issues.push(createValidationIssue({
        code: 'sd-binding-non-bindable-type',
        path: `StructureDefinition.snapshot.element[${snapIdx}]`,
        resourceType: 'StructureDefinition',
        customMessage: `This element has a Binding but the types ${typeList} do not make this kind of constraint relevant`,
        severityOverride: 'error',
      }));
      issues.push(createValidationIssue({
        code: 'sd-binding-non-bindable-type-binding',
        path: `StructureDefinition.snapshot.element[${snapIdx}].binding`,
        resourceType: 'StructureDefinition',
        customMessage: `The element ${el.path} has a binding, but no bindable types are present ${typeList}`,
        severityOverride: 'error',
      }));
    }
  }
  return issues;
}

function extractBound(
  el: ElementDefinition,
  prefix: 'minValue' | 'maxValue',
): { suffix: string; value: unknown; display: string; sourceId: string } | undefined {
  for (const key of Object.keys(el)) {
    if (!key.startsWith(prefix) || key === prefix) continue;
    const value = el[key];
    if (value === undefined || value === null) continue;
    const suffix = key.slice(prefix.length);
    const display = isRecord(value) && value.value !== undefined ? String(value.value) : String(value);
    return { suffix, value, display, sourceId: el.id ?? el.path };
  }
  return undefined;
}

function compareBoundValues(minVal: unknown, maxVal: unknown, suffix: string): number {
  if (NUMERIC_RANGE_SUFFIXES.includes(suffix)) {
    const a = Number(minVal);
    const b = Number(maxVal);
    return Number.isFinite(a) && Number.isFinite(b) ? a - b : 0;
  }
  if (STRING_RANGE_SUFFIXES.includes(suffix) && typeof minVal === 'string' && typeof maxVal === 'string') {
    return minVal.localeCompare(maxVal);
  }
  if (suffix === 'Quantity' && isRecord(minVal) && isRecord(maxVal)) {
    if (minVal.code && maxVal.code && minVal.code !== maxVal.code) return 0;
    const a = Number(minVal.value);
    const b = Number(maxVal.value);
    return Number.isFinite(a) && Number.isFinite(b) ? a - b : 0;
  }
  return 0;
}

async function loadSdSafe(
  sdLoader: StructureDefinitionLoader,
  url: string,
  fhirVersion: 'R4' | 'R5' | 'R6',
  referencingSd?: StructureDefinition,
): Promise<StructureDefinition | null> {
  try {
    return referencingSd && sdLoader.loadReferencedProfile
      ? await sdLoader.loadReferencedProfile(url, referencingSd, fhirVersion)
      : await sdLoader.loadProfile(url, fhirVersion);
  } catch { return null; }
}
function parseFiniteMax(max: string | undefined): number | undefined {
  if (typeof max !== 'string' || max === '*' || max.length === 0) return undefined;
  const parsed = Number.parseInt(max, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}
function isSliceScoped(el: ElementDefinition): boolean { return typeof el.id === 'string' && el.id.includes(':'); }
function stripVersion(url: string | undefined): string { return typeof url === 'string' ? url.split('|')[0] : ''; }
function getElementArray(section: unknown): ElementDefinition[] {
  return isRecord(section) && Array.isArray(section.element) ? (section.element.filter(isRecord) as ElementDefinition[]) : [];
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// ============================================================================
// Types
// ============================================================================

export interface ElementContext {
    /** The element value(s) to evaluate constraints on */
    value: unknown;
    /** Full path including indices */
    fullPath: string;
    /** Whether this is an array element */
    isArray: boolean;
    /** Index if array element */
    index?: number;
}

// ============================================================================
// Element Context Resolver
// ============================================================================

export class ElementContextResolver {

    /**
     * Resolve all contexts for an element path
     * Returns multiple contexts for array elements
     */
    resolveContexts(resource: unknown, elementPath: string, resourceType: string): ElementContext[] {
        const contexts: ElementContext[] = [];

        // Remove resource type prefix
        let relativePath = elementPath;
        if (elementPath.startsWith(resourceType + '.')) {
            relativePath = elementPath.substring(resourceType.length + 1);
        }

        // Root element
        if (!relativePath || elementPath === resourceType) {
            return [{
                value: resource,
                fullPath: resourceType,
                isArray: false
            }];
        }

        // Traverse the path
        this.traversePath(resource, relativePath, resourceType, contexts);

        return contexts;
    }

    /**
     * Recursively traverse path and collect all matching contexts
     */
    private traversePath(
        current: unknown,
        remainingPath: string,
        currentFullPath: string,
        contexts: ElementContext[]
    ): void {
        if (current === undefined || current === null) {
            return;
        }

        // Split into segments
        const dotIndex = remainingPath.indexOf('.');
        const segment = dotIndex >= 0 ? remainingPath.substring(0, dotIndex) : remainingPath;
        const restPath = dotIndex >= 0 ? remainingPath.substring(dotIndex + 1) : '';

        // Handle choice types (value[x])
        let actualSegment = segment;
        let value: unknown;

        if (segment.endsWith('[x]')) {
            if (!isObjectRecord(current)) return;
            const baseName = segment.slice(0, -3);
            const concreteKey = findConcreteChoiceProperty(current, baseName);
            const sidecarKey = findChoiceSidecarProperty(current, baseName);
            if (concreteKey) {
                actualSegment = concreteKey;
                value = current[concreteKey];
            } else if (sidecarKey) {
                actualSegment = sidecarKey.slice(1);
                value = resolveFhirSegmentValue(current, segment);
            }
            if (value === undefined) {
                return; // Choice type not present
            }
        } else {
            value = resolveFhirSegmentValue(current, segment);
            if (value === undefined) {
                return; // Element not present
            }
        }

        const newFullPath = `${currentFullPath}.${actualSegment}`;

        // If no more path segments, we've reached the target
        if (!restPath) {
            if (Array.isArray(value)) {
                // Add context for each array element
                for (let i = 0; i < value.length; i++) {
                    contexts.push({
                        value: value[i],
                        fullPath: `${newFullPath}[${i}]`,
                        isArray: true,
                        index: i
                    });
                }
            } else {
                contexts.push({
                    value,
                    fullPath: newFullPath,
                    isArray: false
                });
            }
            return;
        }

        // Continue traversing
        if (Array.isArray(value)) {
            // Traverse each array element
            for (let i = 0; i < value.length; i++) {
                this.traversePath(
                    value[i],
                    restPath,
                    `${newFullPath}[${i}]`,
                    contexts
                );
            }
        } else {
            this.traversePath(value, restPath, newFullPath, contexts);
        }
    }

    /**
     * Check if an element exists at the given path
     */
    elementExists(resource: unknown, elementPath: string, resourceType: string): boolean {
        const contexts = this.resolveContexts(resource, elementPath, resourceType);
        return contexts.length > 0;
    }

    /**
     * Get all values at a path (flattened)
     */
    getValuesAtPath(resource: unknown, elementPath: string, resourceType: string): unknown[] {
        const contexts = this.resolveContexts(resource, elementPath, resourceType);
        return contexts.map(c => c.value);
    }
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// ============================================================================
// Types
// ============================================================================

export interface CollectedConstraint {
    /** Full path to the element (e.g., "Patient.contact") */
    elementPath: string;
    /** The constraint from the SD */
    constraint: Constraint;
    /** Whether this is on the root element */
    isRootConstraint: boolean;
    /** Element cardinality - 0 means optional */
    minCardinality: number;
    /** Type(s) of the element */
    elementTypes: string[];
    /**
     * Slice name when the source element is part of a slice
     * (e.g. `Organization.identifier:NPI` → `'NPI'`). Constraints on
     * slice elements only apply to instances matching the slice
     * discriminator — the generic executor does not have slice-aware
     * context resolution and would fire the constraint on every value
     * at the path, so the executor uses this field to skip them.
     */
    sliceName?: string;
}

export interface ConstraintCollectionResult {
    /** All constraints from the SD */
    constraints: CollectedConstraint[];
    /** Constraints grouped by key (e.g., 'dom-2', 'obs-6') */
    byKey: Map<string, CollectedConstraint[]>;
    /** Root-level constraints (apply to entire resource) */
    rootConstraints: CollectedConstraint[];
    /** Element-level constraints */
    elementConstraints: CollectedConstraint[];
    /** Stats */
    totalCount: number;
    uniqueKeys: string[];
}

// ============================================================================
// SD Constraint Collector
// ============================================================================

export class SDConstraintCollector {
    private collectionCache = new WeakMap<ElementDefinition[], ConstraintCollectionResult>();

    constructor(
        private readonly elementContextResolver: ElementContextResolver = new ElementContextResolver(),
    ) {}

    /**
     * Collect ALL constraints from a StructureDefinition
     */
    collect(structureDef: StructureDefinition): ConstraintCollectionResult {
        const constraints: CollectedConstraint[] = [];
        const byKey = new Map<string, CollectedConstraint[]>();

        if (!structureDef?.snapshot?.element) {
            return this.buildResult(constraints, byKey);
        }

        const cached = this.collectionCache.get(structureDef.snapshot.element);
        if (cached) return cached;

        const resourceType = structureDef.snapshot.element[0]?.path || '';

        logger.debug(
            '[SDConstraintCollector] Collecting constraints from profile',
            profileCanonicalMetadata(structureDef.url || resourceType),
        );

        // Iterate through ALL elements
        for (const element of constrainedProfileElements(structureDef.snapshot.element)) {
            if (!element.constraint || element.constraint.length === 0) {
                continue;
            }

            const isRootConstraint = element.path === resourceType;
            const elementTypes = element.type?.map(t => t.code) || [];

            for (const constraint of element.constraint) {
                // Skip constraints without expressions (they can't be evaluated)
                if (!constraint.expression) {
                    continue;
                }

                const collected: CollectedConstraint = {
                    elementPath: element.path,
                    constraint,
                    isRootConstraint,
                    minCardinality: element.min || 0,
                    elementTypes,
                    ...(element.sliceName ? { sliceName: element.sliceName } : {}),
                };

                constraints.push(collected);

                // Index by key
                const key = constraint.key;
                if (!byKey.has(key)) {
                    byKey.set(key, []);
                }
                byKey.get(key)!.push(collected);
            }
        }

        const result = this.buildResult(constraints, byKey);

        logger.debug('[SDConstraintCollector] Constraint collection complete', {
            constraintCount: result.totalCount,
            uniqueKeyCount: result.uniqueKeys.length,
        });

        this.collectionCache.set(structureDef.snapshot.element, result);
        return result;
    }

    /**
     * Get constraints that MUST be evaluated (root + present elements)
     */
    getMandatoryConstraints(
        structureDef: StructureDefinition,
        resource: unknown,
    ): CollectedConstraint[] {
        const allConstraints = this.collect(structureDef).constraints;
        const mandatory: CollectedConstraint[] = [];
        const resourceType =
            structureDef.snapshot?.element[0]?.path || structureDef.type;

        for (const collected of allConstraints) {
            // Root constraints are always mandatory
            if (collected.isRootConstraint) {
                mandatory.push(collected);
                continue;
            }

            if (this.elementContextResolver.elementExists(
                resource,
                collected.elementPath,
                resourceType,
            )) {
                mandatory.push(collected);
            }
        }

        return mandatory;
    }

    /**
     * Build the result object
     */
    private buildResult(
        constraints: CollectedConstraint[],
        byKey: Map<string, CollectedConstraint[]>
    ): ConstraintCollectionResult {
        const rootConstraints = constraints.filter(c => c.isRootConstraint);
        const elementConstraints = constraints.filter(c => !c.isRootConstraint);
        const uniqueKeys = Array.from(byKey.keys()).sort();

        return {
            constraints,
            byKey,
            rootConstraints,
            elementConstraints,
            totalCount: constraints.length,
            uniqueKeys
        };
    }
}
