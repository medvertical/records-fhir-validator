import type { ElementDefinition, SlicingDiscriminator, StructureDefinition } from '../core/structure-definition-types.js';
import { logger } from '../logger.js';
import { unwrapFhirPathValue } from './fhirpath-document-functions.js';
import { hasDirectDiscriminatorEvidence, matchProfileDiscriminator, matchResolvedCodeDiscriminator, profileListContains, toProfileArray, type ReferenceResolverFn } from './slice-discriminator-constraints.js';
import { matchExistsDiscriminator, matchPatternDiscriminator, matchValueDiscriminator, resolveDiscriminatorPath, resolvedResourceMatchesSliceTargetProfile } from './slice-discriminator-value-matchers.js';
import { getElementTypes, getSlicingDefinition, inferInheritedSlicing } from './slice-info-input.js';
import type { SliceDefinition } from './slice-preparation-scope.js';
import { matchResolvedTypeDiscriminator, matchTypeDiscriminator } from './slice-type-discriminator.js';
import { normalizeDiscriminatorPath, splitResolveDiscriminatorPath, type ResolveDiscriminatorStep } from './slice-type-shapes.js';
import { codingMatchesBindingCodes, extractFixedFromElement, extractPatternFromElement, getValueAtPath, matchesPattern } from './slice-utils.js';
import type { ValueSetCache } from './valueset-cache.js';

export type { ReferenceResolverFn } from './slice-discriminator-constraints.js';
export { sliceHasDiscriminatorEvidence } from './slice-discriminator-constraints.js';

export function matchDiscriminator(
  element: unknown,
  slice: SliceDefinition,
  discriminator: SlicingDiscriminator,
  referenceResolver: ReferenceResolverFn,
  matchesPattern: (value: unknown, pattern: unknown) => boolean,
  matchesBinding: (value: unknown, codes: Set<string>) => boolean,
  allSlices?: SliceDefinition[],
): boolean {
  const path = normalizeDiscriminatorPath(discriminator.path);
  const resolveStep = splitResolveDiscriminatorPath(path);
  if (resolveStep) {
    return matchResolvedDiscriminator(
      element,
      slice,
      discriminator,
      resolveStep,
      referenceResolver,
      matchesPattern,
      matchesBinding,
      allSlices,
    );
  }
  switch (discriminator.type) {
    case 'value': return matchValueDiscriminator(element, slice, path, matchesPattern, matchesBinding);
    case 'pattern': return matchPatternDiscriminator(element, slice, path, matchesPattern, matchesBinding, allSlices);
    case 'type': return matchTypeDiscriminator(element, slice, path);
    case 'profile': return matchProfileDiscriminator(element, slice, path, referenceResolver, allSlices, matchesPattern);
    case 'exists': return matchExistsDiscriminator(element, path, slice);
    default:
      logger.warn(`[SlicingValidator] Unsupported discriminator type: ${discriminator.type}`);
      return false;
  }
}

function matchResolvedDiscriminator(
  element: unknown,
  slice: SliceDefinition,
  discriminator: SlicingDiscriminator,
  step: ResolveDiscriminatorStep,
  referenceResolver: ReferenceResolverFn,
  matchesPattern: (value: unknown, pattern: unknown) => boolean,
  matchesBinding: (value: unknown, codes: Set<string>) => boolean,
  allSlices?: SliceDefinition[],
): boolean {
  // `item.resolve()` follows the Reference held by the child `item`; only a
  // path that starts with resolve() treats the sliced element as the Reference.
  const referenceValue = step.referencePath === '$this'
    ? element
    : getValueAtPath(element, step.referencePath);
  const references = Array.isArray(referenceValue) ? referenceValue : [referenceValue];
  return references.some(reference => {
    const resolved = resolveDiscriminatorPath(reference, step.referencePath, referenceResolver);
    return resolved !== null && matchResolvedTarget(
      resolved,
      slice,
      discriminator,
      step,
      referenceResolver,
      matchesPattern,
      matchesBinding,
      allSlices,
    );
  });
}

function matchResolvedTarget(
  resolved: unknown,
  slice: SliceDefinition,
  discriminator: SlicingDiscriminator,
  { referencePath, remainder }: ResolveDiscriminatorStep,
  referenceResolver: ReferenceResolverFn,
  matchesPattern: (value: unknown, pattern: unknown) => boolean,
  matchesBinding: (value: unknown, codes: Set<string>) => boolean,
  allSlices?: SliceDefinition[],
): boolean {
  // The type constraint that identifies the slice sits on the element holding
  // the Reference, so type specs are read at `referencePath`, not at `$this`.
  if (discriminator.type === 'type') {
    return matchResolvedTypeDiscriminator(resolved, slice, remainder, allSlices, referencePath);
  }
  if (discriminator.type === 'profile') {
    return matchProfileDiscriminator(
      resolved, slice, remainder || '$this', referenceResolver, allSlices, matchesPattern, referencePath,
    );
  }
  if (discriminator.type === 'exists') return matchExistsDiscriminator(resolved, remainder || '$this', slice);
  const ofType = remainder.match(/^ofType\(\s*(?:FHIR\.)?([A-Za-z][A-Za-z0-9]*)\s*\)$/);
  if (ofType) {
    return isRecord(resolved)
      && typeof resolved.resourceType === 'string'
      && (ofType[1] === 'Resource' || ofType[1] === 'DomainResource' || resolved.resourceType === ofType[1]);
  }
  const conformsTo = remainder.match(/^conformsTo\('([^']+)'\)$/);
  if (conformsTo) {
    const meta = isRecord(resolved) && isRecord(resolved.meta) ? resolved.meta : null;
    return profileListContains(toProfileArray(meta?.profile), conformsTo[1]);
  }
  if (remainder === 'code' || remainder === 'code.coding') {
    return matchResolvedCodeDiscriminator(resolved, slice, referencePath, discriminator.type, matchesPattern, remainder);
  }
  const directMatch = discriminator.type === 'pattern'
    ? matchPatternDiscriminator(resolved, slice, remainder || '$this', matchesPattern, matchesBinding, allSlices)
    : matchValueDiscriminator(resolved, slice, remainder || '$this', matchesPattern, matchesBinding);
  return directMatch
    || (!hasDirectDiscriminatorEvidence(slice, remainder)
      && resolvedResourceMatchesSliceTargetProfile(resolved, slice, referencePath));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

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
