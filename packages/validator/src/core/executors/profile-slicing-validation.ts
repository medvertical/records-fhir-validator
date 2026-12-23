import type { ValidationIssue } from '@records-fhir/validation-types';
import { getValidationTargets } from '../../business-rules/index.js';
import { getCompiledProfilePlan } from '../compiled-profile-plan.js';
import { enclosingSlices, findNestedSliceContext } from './profile-nested-slice-function-paths.js';
import { prepareNestedSliceBindings, resolveNestedSliceParentItems, scopeParentItemsToNestedSlice } from './profile-nested-slice-scoping.js';
import { resolveFhirSegmentElement, resolveFhirSegmentValue } from '../fhir-primitive-sidecar.js';
import type { StructureDefinition } from '../structure-definition-types.js';
import type { ProfileConformanceCheck } from '../../validators/fhirpath-as-operator-rewrite.js';
import { withSliceMatchRecorder, withSlicingMustSupportSeverity, withSlicingPreparation, type SliceMatchRecord, type SliceMatchRecorder } from '../../validators/slice-preparation-scope.js';
import { buildOrphanSliceCardinalityIssues, resolveValueOccurrences } from '../../validators/slicing-content-rules.js';
import type { ReferenceResolver, SlicingValidator } from '../../validators/slicing-validator.js';

interface ProfileSlicingValidationInput {
  extensionIssues: ValidationIssue[];
  resource: unknown;
  structureDef: StructureDefinition;
  getValueAtPath: (resource: unknown, path: string) => unknown;
  referenceResolver?: ReferenceResolver | null;
  fhirVersion: 'R4' | 'R5' | 'R6';
  profileConformance?: ProfileConformanceCheck;
  elementPaths?: ReadonlySet<string>;
  mustSupportSeverity?: 'warning' | 'information';
}

/** Owns profile slice traversal and its overlap policy with extension validation. */
export class ProfileSlicingValidation {
  constructor(private readonly slicingValidator: SlicingValidator) {}

  async validate(input: ProfileSlicingValidationInput): Promise<ValidationIssue[]> {
    return withSlicingMustSupportSeverity(input.mustSupportSeverity, () =>
      withSlicingPreparation(async () => {
        const preparedStructureDef = this.slicingValidator.prepareProfileForSlicing?.(input.structureDef) ?? input.structureDef;
        const slicingIssues = await this.validateAllSlicing(
          input.resource,
          preparedStructureDef,
          input.getValueAtPath,
          input.referenceResolver,
          input.fhirVersion,
          input.profileConformance,
          input.elementPaths,
        );
        return this.suppressDuplicateExtensionSliceMinimum(
          input.extensionIssues,
          slicingIssues,
        );
      }),
    );
  }

  private async validateAllSlicing(
    resource: unknown,
    structureDef: StructureDefinition,
    getValueAtPath: (resource: unknown, path: string) => unknown,
    referenceResolver?: ReferenceResolver | null,
    fhirVersion: 'R4' | 'R5' | 'R6' = 'R4',
    profileConformance?: ProfileConformanceCheck,
    elementPaths?: ReadonlySet<string>,
  ): Promise<ValidationIssue[]> {
    const issues = buildOrphanSliceCardinalityIssues(structureDef, elementPaths);
    const plan = getCompiledProfilePlan(structureDef);
    const slicedElements = plan.hasSnapshot ? plan.slicingElements : [];
    if (slicedElements.length === 0) return issues;
    const conformance = profileConformance ? [profileConformance] as const : [] as const;
    const bindings = await prepareNestedSliceBindings(structureDef, valueSet => this.slicingValidator.loadValueSetCodes(valueSet));
    const undiscriminatedSliceIds = new Set<string>();
    const recordedSliceMatches = new Map<string, unknown[]>();
    let activeParentContainer: unknown = resource;
    let activeLeafKey = '';
    const recordMatches: SliceMatchRecorder = (profile, rootResource, matchesBySliceId) => {
      if (profile !== structureDef || rootResource !== resource) return;
      for (const [sliceId, matches] of matchesBySliceId) {
        const nodes = matches.map(match => resolveMatchedElementNode(activeParentContainer, activeLeafKey, match));
        const existing = recordedSliceMatches.get(sliceId);
        if (existing) existing.push(...nodes);
        else recordedSliceMatches.set(sliceId, nodes);
      }
    };
    await withSliceMatchRecorder(recordMatches, async () => {
      for (const elementDef of slicedElements) {
        if (!elementDef.slicing || elementPaths && !elementPaths.has(elementDef.path)) continue;
        if (undiscriminatedSliceIds.size > 0
          && hasUndiscriminatedEnclosingSlice(elementDef, structureDef, undiscriminatedSliceIds)) {
          continue;
        }
        const path = elementDef.path;
        const slicingScopeId = elementDef.id ?? path;
        const leafKey = path.split('.').pop()!;
        const nestedSliceParentItems = resolveNestedSliceParentItems(
          resource,
          elementDef,
          structureDef,
          getValueAtPath,
          bindings,
          recordedSliceMatches,
        );
        const parentItems = nestedSliceParentItems
          ?? this.resolveParentArrayItems(resource, path, structureDef, getValueAtPath);

        if (parentItems) {
          const scopedParents = nestedSliceParentItems
            ?? scopeParentItemsToNestedSlice(parentItems, elementDef, structureDef, bindings)
            ?? parentItems;
          const parentPaths = instancePathsOf(resource, path.slice(0, path.lastIndexOf('.')));
          for (const parentItem of scopedParents) {
            const childVal = resolveFhirSegmentValue(parentItem, leafKey);
            const parentPath = parentPaths.get(parentItem);
            activeParentContainer = parentItem;
            activeLeafKey = leafKey;
            const elementIssues = await this.slicingValidator.validateSlicing(
              this.coerceToArray(childVal),
              path,
              structureDef,
              referenceResolver,
              elementDef.id,
              fhirVersion,
              resource,
              parentPath ? `${parentPath}.${leafKey}` : path,
              ...conformance,
            );
            recordUndiscriminatedSlices(undiscriminatedSliceIds, slicingScopeId, elementIssues);
            issues.push(...elementIssues);
          }
        } else {
          if (!this.slicedElementParentExists(resource, path, getValueAtPath)) {
            continue;
          }
          const slicedValue = this.coerceToArray(getValueAtPath(resource, path));
          // A single parent (one `item`) still has a place in the instance.
          const parentPathMap = instancePathsOf(resource, path.slice(0, path.lastIndexOf('.')));
          const parents = [...parentPathMap.values()];
          const instancePath = parents.length === 1 ? `${parents[0]}.${leafKey}` : path;
          activeParentContainer = path.split('.').length === 2
            ? resource
            : parentPathMap.size === 1 ? [...parentPathMap.keys()][0] : undefined;
          activeLeafKey = leafKey;
          // Pass an empty array when the element is absent so required
          // slices still produce profile-slice-min-cardinality + ghost children.
          const slicingArgs = [slicedValue, path, structureDef, referenceResolver, elementDef.id, fhirVersion, resource] as const;
          const elementIssues = await (instancePath === path && !profileConformance
            ? this.slicingValidator.validateSlicing(...slicingArgs)
            : this.slicingValidator.validateSlicing(...slicingArgs, instancePath, ...conformance));
          recordUndiscriminatedSlices(undiscriminatedSliceIds, slicingScopeId, elementIssues);
          issues.push(...elementIssues);
        }
      }
    });
    return issues;
  }

  private slicedElementParentExists(
    resource: unknown,
    slicedPath: string,
    getValueAtPath: (resource: unknown, path: string) => unknown,
  ): boolean {
    const parts = slicedPath.split('.');
    if (parts.length <= 2) return true;

    const parentPath = parts.slice(0, -1).join('.');
    if (isObjectRecord(resource) && parentPath === resource.resourceType) return true;

    try {
      const parentValue = getValueAtPath(resource, parentPath);
      if (Array.isArray(parentValue)) return parentValue.length > 0;
      return parentValue !== null && parentValue !== undefined;
    } catch {
      return false;
    }
  }

  private coerceToArray(val: unknown): unknown[] {
    if (val === undefined || val === null) return [];
    return Array.isArray(val) ? val : [val];
  }

  private suppressDuplicateExtensionSliceMinimum(
    extensionIssues: ValidationIssue[],
    slicingIssues: ValidationIssue[],
  ): ValidationIssue[] {
    const extensionMinPaths = new Set(
      extensionIssues
        .filter(issue => issue.code === 'profile-extension-min-cardinality')
        .map(issue => this.normalizePath(issue.path))
        .filter(path => this.isExtensionPath(path)),
    );

    if (extensionMinPaths.size === 0) {
      return [...extensionIssues, ...slicingIssues];
    }

    return [
      ...extensionIssues,
      ...slicingIssues.filter(issue => {
        if (issue.code !== 'profile-slice-min-cardinality') return true;
        const path = this.normalizePath(issue.path);
        return !this.isExtensionPath(path) || !extensionMinPaths.has(path);
      }),
    ];
  }

  private normalizePath(path: string | undefined): string {
    return (path || '')
      .replace(/\[\d+\]/g, '')
      .replace(/:[^.]+/g, '')
      .toLowerCase();
  }

  private isExtensionPath(path: string): boolean {
    return path.endsWith('.extension') || path.endsWith('.modifierextension');
  }

  /** Resolve the nearest repeating parent for a nested sliced element. */
  private resolveParentArrayItems(
    resource: unknown,
    slicedPath: string,
    structureDef: StructureDefinition,
    getValueAtPath: (resource: unknown, path: string) => unknown,
  ): unknown[] | null {
    const parts = slicedPath.split('.');
    if (parts.length < 3) return null;

    const plan = getCompiledProfilePlan(structureDef);
    if (!plan.hasSnapshot) return null;

    for (let i = parts.length - 2; i >= 1; i--) {
      const ancestorPath = parts.slice(0, i + 1).join('.');
      const ancestorDef = plan.elementsByPath.get(ancestorPath)
        ?? plan.elementsListByPath.get(ancestorPath)?.find(element => !element.sliceName);
      if (ancestorDef && this.isRepeatingMax(ancestorDef.max)) {
        const parentVal = getValueAtPath(resource, ancestorPath);
        if (Array.isArray(parentVal) && parentVal.length > 1) {
          const remainingParts = parts.slice(i + 1, parts.length - 1);
          if (remainingParts.length === 0) return parentVal;
          // A primitive parent (a coding's display) holds its sliced
          // extensions in its `_display` sidecar.
          const resolved = parentVal.flatMap(item =>
            resolveValueOccurrences(item, remainingParts.join('.'), true).map(occurrence => occurrence.value));
          return resolved.length > 0 ? resolved : null;
        }
      }
    }
    return null;
  }

  private isRepeatingMax(max: string | undefined): boolean {
    if (max === '*') return true;
    if (!max) return false;
    const parsed = Number.parseInt(max, 10);
    return Number.isFinite(parsed) && parsed > 1;
  }
}

function recordUndiscriminatedSlices(
  undiscriminatedSliceIds: Set<string>,
  slicingElementId: string,
  elementIssues: ValidationIssue[],
): void {
  for (const issue of elementIssues) {
    if (!isObjectRecord(issue.details) || issue.details.reason !== 'undiscriminated-slice') continue;
    const sliceName = issue.details.sliceName;
    if (typeof sliceName !== 'string' || sliceName.length === 0) continue;
    undiscriminatedSliceIds.add(`${slicingElementId}:${sliceName}`);
    if (slicingElementId.includes(':')) {
      undiscriminatedSliceIds.add(`${slicingElementId}/${sliceName}`);
    }
  }
}

function hasUndiscriminatedEnclosingSlice(
  elementDef: { id?: string; path?: string },
  structureDef: StructureDefinition,
  undiscriminatedSliceIds: ReadonlySet<string>,
): boolean {
  const context = findNestedSliceContext(elementDef, structureDef);
  if (!context) return false;
  return enclosingSlices(elementDef, structureDef, context.sliceElement)
    .some(slice => typeof slice.id === 'string' && undiscriminatedSliceIds.has(slice.id));
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Where each object at `path` sits in the resource, found by identity. */
function instancePathsOf(resource: unknown, path: string): Map<unknown, string> {
  const paths = new Map<unknown, string>();
  for (const target of getValidationTargets(resource, path)) {
    if (target.value !== null && typeof target.value === 'object') paths.set(target.value, target.fullPath);
  }
  return paths;
}

/** Preserve primitive sidecar objects (`_field`) when a primitive slice owns nested extension slicing. */
function resolveMatchedElementNode(
  parentContainer: unknown,
  leafKey: string,
  match: SliceMatchRecord,
): unknown {
  if (match.element !== null && typeof match.element === 'object') return match.element;
  if (!isObjectRecord(parentContainer) || !leafKey) return match.element;
  if (Array.isArray(parentContainer[leafKey])) {
    const sidecars = parentContainer[`_${leafKey}`];
    return Array.isArray(sidecars) && isObjectRecord(sidecars[match.index]) ? sidecars[match.index] : match.element;
  }
  const elementNode = resolveFhirSegmentElement(parentContainer, leafKey);
  return elementNode !== null && typeof elementNode === 'object' ? elementNode : match.element;
}
