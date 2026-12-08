import type { ElementDefinition, SlicingDiscriminator, StructureDefinition } from '../core/structure-definition-types.js';
import type { ValueSetCache } from './valueset-cache.js';
import type { SliceDefinition } from './slice-types.js';
import { unwrapFhirPathValue } from './fhirpath-node-unwrap.js';
import { matchDiscriminator } from './slice-discriminator-matcher.js';
import { getElementTypes, getSlicingDefinition, inferInheritedSlicing } from './slice-info-input.js';
import {
  codingMatchesBindingCodes,
  extractFixedFromElement,
  extractPatternFromElement,
  matchesPattern,
} from './slice-utils.js';

export interface SliceFhirPathContext {
  rootResource?: unknown;
  bundleResources?: Map<string, unknown>;
  valueSetCache?: ValueSetCache;
  structureDef?: StructureDefinition;
}

/**
 * Evaluates FHIR R5 FHIRPath `slice(structure : string, name : string) : collection`.
 *
 * Filters `inputs` to the items that match the named slice in the referenced
 * StructureDefinition at the active element path (or the unique matching slice
 * in the profile when invoked from an ancestor path such as `telecom.slice(...)`).
 */
export function evaluateSliceFhirPathFunction(
  inputs: unknown[],
  structureArg: unknown,
  sliceNameArg: unknown,
  context: SliceFhirPathContext,
  elementPath?: string,
): unknown[] {
  if (!Array.isArray(inputs) || inputs.length === 0) return [];
  const structureUrl = unwrapStringArg(structureArg);
  const sliceName = unwrapStringArg(sliceNameArg);
  const structureDef = context.structureDef;
  if (!structureUrl || !sliceName || !structureDef?.url) return [];
  if (canonicalBase(structureUrl) !== canonicalBase(structureDef.url)) return [];

  const resolved = resolveSliceForFhirPath(structureDef, sliceName, elementPath, context.valueSetCache);
  if (!resolved) return [];

  const { discriminators, targetSlice, allSlices } = resolved;
  const resolveRef = createSyncReferenceResolver(context);
  return inputs.filter(item => {
    const raw = unwrapFhirPathValue(item);
    return discriminators.every(discriminator =>
      matchDiscriminator(
        raw,
        targetSlice,
        discriminator,
        resolveRef,
        matchesPattern,
        codingMatchesBindingCodes,
        allSlices,
      ),
    );
  });
}

function resolveSliceForFhirPath(
  structureDef: StructureDefinition,
  sliceName: string,
  elementPath: string | undefined,
  valueSetCache?: ValueSetCache,
): { discriminators: SlicingDiscriminator[]; targetSlice: SliceDefinition; allSlices: SliceDefinition[] } | null {
  const elements = structureDef.snapshot?.element ?? structureDef.differential?.element ?? [];
  if (elements.length === 0) return null;

  const normalizedPath = elementPath ? stripArrayIndices(elementPath) : undefined;
  const targetElement = (normalizedPath
    ? elements.find(el => el.path === normalizedPath && el.sliceName === sliceName)
    : undefined)
    ?? elements.find(el => el.sliceName === sliceName);
  if (!targetElement) return null;

  const slicePath = targetElement.path;
  const rootElement = elements.find(el => el.path === slicePath && !el.sliceName && Boolean(el.slicing));
  const siblingSliceElements = elements.filter(el => el.path === slicePath && Boolean(el.sliceName));
  const slicingDef = getSlicingDefinition(rootElement) ?? inferInheritedSlicing(siblingSliceElements);
  const discriminators = slicingDef.discriminator ?? [];
  if (discriminators.length === 0) return null;

  const allSlices = siblingSliceElements.map(el =>
    buildSyncSliceDefinition(el, discriminators, elements, valueSetCache),
  );
  const targetSlice = allSlices.find(slice => slice.sliceName === sliceName);
  return targetSlice ? { discriminators, targetSlice, allSlices } : null;
}

function buildSyncSliceDefinition(
  element: ElementDefinition,
  discriminators: SlicingDiscriminator[],
  allElements: readonly ElementDefinition[],
  valueSetCache?: ValueSetCache,
): SliceDefinition {
  const slicePrefix = `${element.id ?? `${element.path}:${element.sliceName}`}.`;
  const sliceDef: SliceDefinition = {
    sliceName: element.sliceName!,
    path: element.path,
    min: typeof element.min === 'number' && Number.isFinite(element.min) ? element.min : 0,
    max: typeof element.max === 'string' && element.max.length > 0 ? element.max : '*',
    discriminator: discriminators,
    type: getElementTypes(element),
  };

  const rootPattern = extractPatternFromElement(element);
  if (rootPattern !== undefined) sliceDef.pattern = rootPattern;
  const rootFixed = extractFixedFromElement(element);
  if (rootFixed !== undefined) sliceDef.fixed = rootFixed;
  const rootBindingUrl = element.binding?.valueSet;
  if (typeof rootBindingUrl === 'string' && rootBindingUrl) {
    sliceDef.bindingValueSet = rootBindingUrl;
    const expanded = valueSetCache?.getExpandedCodesForMembership(rootBindingUrl);
    if (expanded?.size) sliceDef.bindingCodes = new Set(expanded);
  }

  const childPatterns = new Map<string, unknown>();
  const childFixed = new Map<string, unknown>();
  const childMin = new Map<string, number>();
  const childMax = new Map<string, number>();
  const childTypes = new Map<string, Array<{ code: string; profile?: string[]; targetProfile?: string[] }>>();
  const childBindingCodes = new Map<string, Set<string>>();

  for (const candidate of allElements) {
    if (typeof candidate.id !== 'string' || !candidate.id.startsWith(slicePrefix)) continue;
    const relativePath = candidate.id.slice(slicePrefix.length);
    const pattern = extractPatternFromElement(candidate);
    if (pattern !== undefined) childPatterns.set(relativePath, pattern);
    const fixed = extractFixedFromElement(candidate);
    if (fixed !== undefined) childFixed.set(relativePath, fixed);
    if (typeof candidate.min === 'number' && Number.isFinite(candidate.min)) childMin.set(relativePath, candidate.min);
    if (typeof candidate.max === 'string' && candidate.max !== '*') {
      const maxNum = Number.parseInt(candidate.max, 10);
      if (Number.isFinite(maxNum)) childMax.set(relativePath, maxNum);
    }
    const types = getElementTypes(candidate);
    if (types.length > 0) childTypes.set(relativePath, types);
    const childVs = candidate.binding?.valueSet;
    if (typeof childVs === 'string' && childVs) {
      const expanded = valueSetCache?.getExpandedCodesForMembership(childVs);
      if (expanded?.size) childBindingCodes.set(relativePath, new Set(expanded));
    }
  }

  if (childPatterns.size > 0) sliceDef.childPatterns = childPatterns;
  if (childFixed.size > 0) sliceDef.childFixed = childFixed;
  if (childMin.size > 0) sliceDef.childMin = childMin;
  if (childMax.size > 0) sliceDef.childMax = childMax;
  if (childTypes.size > 0) sliceDef.childTypes = childTypes;
  if (childBindingCodes.size > 0) sliceDef.childBindingCodes = childBindingCodes;
  return sliceDef;
}

function createSyncReferenceResolver(context: SliceFhirPathContext): (reference: string) => unknown {
  return (reference: string) => {
    if (!reference) return null;
    if (context.bundleResources?.has(reference)) {
      return context.bundleResources.get(reference) ?? null;
    }
    if (reference.startsWith('#') && context.rootResource && typeof context.rootResource === 'object') {
      const contained = (context.rootResource as Record<string, unknown>).contained;
      if (Array.isArray(contained)) {
        const refId = reference.slice(1);
        return contained.find(item =>
          item && typeof item === 'object' && (item as Record<string, unknown>).id === refId,
        ) ?? null;
      }
    }
    return null;
  };
}

function unwrapStringArg(arg: unknown): string | undefined {
  const first = Array.isArray(arg) ? arg[0] : arg;
  const unwrapped = unwrapFhirPathValue(first);
  return typeof unwrapped === 'string' && unwrapped.length > 0 ? unwrapped : undefined;
}

function canonicalBase(url: string): string {
  return url.split('|')[0];
}

function stripArrayIndices(path: string): string {
  return path.replace(/\[\d+\]/g, '');
}
