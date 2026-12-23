import type { ValidationIssue } from '@records-fhir/validation-types';
import { getValidationTargets } from '../business-rules/element-validation-targets.js';
import { getCompiledProfilePlan, type CompiledProfilePlan } from '../core/compiled-profile-plan.js';
import type { ProfileReferenceSource } from '../core/profile-reference-package-inventory.js';
import type { ElementDefinition, SlicingDefinition, StructureDefinition } from '../core/structure-definition-types.js';
import { createValidationIssue } from '../issues/index.js';
import { logger } from '../logger.js';
import { sensitiveValueMetadata, terminologyTargetMetadata } from '../utils/sensitive-logging-metadata.js';
import { hasUnslicedDescendantConstraint, loadResolvedCodeDiscriminatorEvidence, usesResolvedCodeDiscrimination, type ResolvedCodeDefinitionResolver } from './slice-discriminator-constraints.js';
import { applyRootSliceConstraints, inheritParentSliceMetadata, mergeAncestorTypeProfileSliceMetadata, mergeChildTypeProfileConstraints, mergeTypeProfilePatterns, type TypeProfileResolverFn } from './slice-info-inheritance.js';
import { childBindingAppliesToDiscriminatorPath, collectChildBindingDiscriminatorPaths, getElementTypes, getNonEmptyString, getSlicingDefinition, inferInheritedSlicing, isSliceInScope, normalizeCodes } from './slice-info-input.js';
import type { ReferenceResolver, SliceDefinition } from './slice-preparation-scope.js';
import { normalizeChildConstraintPath } from './slice-type-shapes.js';
import { extractFixedFromElement, extractPatternFromElement, getValueAtPath } from './slice-utils.js';
import { assessElementSliceMembership } from './slicing-match-policy.js';

export function inferChoiceSliceType(sliceDef: SliceDefinition, elementPath: string): void {
  if (sliceDef.type && sliceDef.type.length > 0) return;

  const choiceBase = elementPath.split('.').pop()?.replace('[x]', '');
  if (!choiceBase || !elementPath.endsWith('[x]') || !sliceDef.sliceName.startsWith(choiceBase)) {
    return;
  }

  const suffix = sliceDef.sliceName.slice(choiceBase.length);
  const code = choiceSliceSuffixToTypeCode(suffix);
  if (code) sliceDef.type = [{ code }];
}

const PRIMITIVE_CHOICE_TYPE_SUFFIXES = new Map<string, string>([
  ['Base64Binary', 'base64Binary'],
  ['Boolean', 'boolean'],
  ['Canonical', 'canonical'],
  ['Code', 'code'],
  ['Date', 'date'],
  ['DateTime', 'dateTime'],
  ['Decimal', 'decimal'],
  ['Id', 'id'],
  ['Instant', 'instant'],
  ['Integer', 'integer'],
  ['Integer64', 'integer64'],
  ['Markdown', 'markdown'],
  ['Oid', 'oid'],
  ['PositiveInt', 'positiveInt'],
  ['String', 'string'],
  ['Time', 'time'],
  ['UnsignedInt', 'unsignedInt'],
  ['Uri', 'uri'],
  ['Url', 'url'],
  ['Uuid', 'uuid'],
  ['Xhtml', 'xhtml'],
]);

function choiceSliceSuffixToTypeCode(suffix: string): string | null {
  if (!suffix) return null;
  return PRIMITIVE_CHOICE_TYPE_SUFFIXES.get(suffix) ?? suffix;
}

export type { TypeProfileResolverFn } from './slice-info-inheritance.js';

export interface ValueSetLoaderLike {
  loadValueSet(url: string): Promise<string[] | null>;
}

export async function extractSlicingInfo(
  elementPath: string,
  profileSD: StructureDefinition,
  typeProfileResolver: TypeProfileResolverFn,
  valueSetLoader: ValueSetLoaderLike | null,
  slicingElementId?: string,
  resolveOwnedCodeDefinition?: ResolvedCodeDefinitionResolver,
): Promise<{ slicing: SlicingDefinition; slices: SliceDefinition[]; selectedSlicingElementId?: string } | null> {
  const compiledPlan = getCompiledProfilePlan(profileSD, { verifyMutable: true });
  const pathElements = compiledPlan.elementsListByPath.get(elementPath) ?? [];
  const baseElement = slicingElementId
    ? (() => {
      const byId = compiledPlan.elementsById.get(slicingElementId);
      if (byId && byId.path === elementPath && getSlicingDefinition(byId)) return byId;
      return pathElements.find(element => element.id === slicingElementId && getSlicingDefinition(element));
    })()
    : compiledPlan.slicingRoots.get(elementPath);
  const slicesAtPath = compiledPlan.slicesByPath.get(elementPath) ?? [];
  const candidateSliceElements = slicingElementId
    ? slicesAtPath.filter(element => isSliceInScope(element, slicingElementId))
    : slicesAtPath;
  if ((!baseElement || !baseElement.slicing) && candidateSliceElements.length === 0) return null;

  const slicingDef = getSlicingDefinition(baseElement) ?? inferInheritedSlicing(candidateSliceElements as ElementDefinition[]);
  const childBindingDiscriminatorPaths = collectChildBindingDiscriminatorPaths(slicingDef);
  const slices: SliceDefinition[] = [];
  const sliceScopeId = slicingElementId ?? getNonEmptyString(baseElement?.id);
  const scopedSlices = candidateSliceElements.filter(element => isSliceInScope(element, sliceScopeId));
  const seenSliceIds = new Set<string>();
  const slicesByName = new Map<string, SliceDefinition>();
  const buildSlice = async (element: ElementDefinition): Promise<SliceDefinition> => {
    const sliceDef: SliceDefinition = {
      sliceName: element.sliceName!,
      elementId: getNonEmptyString(element.id) ?? `${element.path}:${element.sliceName}`,
      path: element.path,
      min: typeof element.min === 'number' && Number.isFinite(element.min) ? element.min : 0,
      max: getNonEmptyString(element.max) ?? '*',
      discriminator: slicingDef.discriminator,
      type: getElementTypes(element),
    };
    const rootConstraintPrefix = `${element.id ?? `${elementPath}:${element.sliceName}`}.`;
    const slicePrefix = element.id ? `${element.id}.` : `${elementPath}:${element.sliceName}.`;
    const sliceDescendants = compiledPlan.getSliceDescendants(slicePrefix) as ElementDefinition[];
    applyRootSliceConstraints(
      sliceDef,
      element,
      compiledPlan.idsIndexable
        ? (rootConstraintPrefix === slicePrefix
          ? sliceDescendants
          : compiledPlan.getSliceDescendants(rootConstraintPrefix) as ElementDefinition[])
        : compiledPlan.elements as ElementDefinition[],
    );

    const childPatterns = new Map<string, unknown>();
    const childFixed = new Map<string, unknown>();
    const childMin = new Map<string, number>();
    const childMax = new Map<string, number>();
    const childTypes = new Map<string, Array<{ code: string; profile?: string[]; targetProfile?: string[] }>>();
    const childBindingValueSets = new Map<string, string>();

    for (const candidate of sliceDescendants) {
      if (typeof candidate.id !== 'string') continue;
      if (!candidate.id.startsWith(slicePrefix)) continue;
      const relativePath = candidate.id.substring(slicePrefix.length);
      const childPattern = extractPatternFromElement(candidate);
      if (childPattern !== undefined) childPatterns.set(relativePath, childPattern);
      const childFixedValue = extractFixedFromElement(candidate);
      if (childFixedValue !== undefined) childFixed.set(relativePath, childFixedValue);
      recordChildCardinality(candidate, relativePath, childMin, childMax);
      const candidateTypes = getElementTypes(candidate);
      if (candidateTypes.length > 0) {
        childTypes.set(relativePath, candidateTypes);
      }
      const bindingValueSet = discriminatingBindingValueSet(candidate);
      if (bindingValueSet && childBindingAppliesToDiscriminatorPath(relativePath, childBindingDiscriminatorPaths)) {
        childBindingValueSets.set(relativePath, bindingValueSet);
      }
    }

    await mergeProfiledTypeMetadata({ element, childTypes, childPatterns, childFixed, childMin, childBindingValueSets, typeProfileResolver });
    await mergeAncestorTypeProfileSliceMetadata({
      element, elements: compiledPlan.getAncestorsById(element.id) as ElementDefinition[], elementPath, sliceDef,
      childPatterns, childFixed, childMin, childTypes,
      resolver: typeProfileResolver,
    });
    inferChoiceSliceType(sliceDef, elementPath);

    const childBindingCodes = await loadChildBindingCodes(
      childBindingValueSets, childBindingDiscriminatorPaths, valueSetLoader, element.sliceName!,
    );

    if (childPatterns.size > 0) sliceDef.childPatterns = childPatterns;
    if (childFixed.size > 0) sliceDef.childFixed = childFixed;
    if (childMin.size > 0) sliceDef.childMin = childMin;
    if (childMax.size > 0) sliceDef.childMax = childMax;
    if (childTypes.size > 0) sliceDef.childTypes = childTypes;
    if (childBindingValueSets.size > 0) sliceDef.childBindingValueSets = childBindingValueSets;
    if (childBindingCodes.size > 0) sliceDef.childBindingCodes = childBindingCodes;

    await mergeRootBindingCodes(sliceDef, element, valueSetLoader);
    await loadResolvedCodeDiscriminatorEvidence(sliceDef, typeProfileResolver, element, profileSD, resolveOwnedCodeDefinition);
    const parentSlice = await resolveParentSlice(element, slicesAtPath, slicesByName, buildSlice);
    if (parentSlice) inheritParentSliceMetadata(sliceDef, parentSlice);
    if (lacksDiscriminatingValue(compiledPlan, sliceDef, element)) sliceDef.undiscriminated = true;
    slicesByName.set(sliceDef.sliceName, sliceDef);
    return sliceDef;
  };

  for (const element of scopedSlices) {
    const sliceIdentity = getNonEmptyString(element.id) ?? `${element.path}:${element.sliceName}`;
    if (seenSliceIds.has(sliceIdentity)) continue;
    seenSliceIds.add(sliceIdentity);
    slices.push(slicesByName.get(element.sliceName!) ?? await buildSlice(element));
  }

  logSliceExtraction(slices.length, elementPath);
  return { slicing: slicingDef, slices,
    ...(baseElement?.slicing && getNonEmptyString(baseElement.id)
      ? { selectedSlicingElementId: baseElement.id } : {}) };
}

async function loadChildBindingCodes(
  bindings: Map<string, string>,
  discriminatorPaths: Set<string>,
  loader: ValueSetLoaderLike | null,
  sliceName: string,
): Promise<Map<string, Set<string>>> {
  const resolved = new Map<string, Set<string>>();
  if (!loader) return resolved;
  for (const [relativePath, valueSet] of bindings) {
    if (!childBindingAppliesToDiscriminatorPath(relativePath, discriminatorPaths)) continue;
    try {
      const codes = normalizeCodes(await loader.loadValueSet(valueSet));
      if (codes.length > 0) {
        resolved.set(relativePath, new Set(codes));
        logChildBindingLoaded(codes.length, sliceName, relativePath);
      }
    } catch {
      logChildBindingLoadFailed(sliceName, relativePath, valueSet);
    }
  }
  return resolved;
}

async function mergeProfiledTypeMetadata(input: {
  element: ElementDefinition;
  childTypes: Map<string, Array<{ code: string; profile?: string[]; targetProfile?: string[] }>>;
  childPatterns: Map<string, unknown>;
  childFixed: Map<string, unknown>;
  childMin: Map<string, number>;
  childBindingValueSets: Map<string, string>;
  typeProfileResolver: TypeProfileResolverFn;
}): Promise<void> {
  const { element, childTypes, childPatterns, childFixed, childMin, childBindingValueSets, typeProfileResolver } = input;
  await mergeTypeProfilePatterns(element, childPatterns, childFixed, childMin, typeProfileResolver, childBindingValueSets);
  await mergeChildTypeProfileConstraints(
    childTypes, childPatterns, childFixed, typeProfileResolver,
  );
}

/**
 * Only a required binding can stand in for a pattern discriminator, as in the
 * reference validator: a code outside an extensible binding is still allowed,
 * so such a binding cannot tell slices apart. A slice without a pattern, a
 * fixed value or a required binding matches nothing.
 */
function discriminatingBindingValueSet(element: ElementDefinition): string | undefined {
  return element.binding?.strength === 'required' ? element.binding.valueSet : undefined;
}

/** Only a snapshot is conclusive: a differential inherits discriminator values. */
function lacksDiscriminatingValue(
  compiledPlan: CompiledProfilePlan,
  sliceDef: SliceDefinition,
  element: ElementDefinition,
): boolean {
  // A prohibited slice (max: "0") cannot match any element, so HAPI never
  // emits SLICING_CANNOT_BE_EVALUATED for it even without a discriminator value.
  if (sliceDef.max === '0') return false;
  const discriminators = sliceDef.discriminator ?? [];
  return compiledPlan.hasSnapshot
    && discriminators.length > 0
    && discriminators.every(discriminator =>
      (discriminator.type === 'pattern' || discriminator.type === 'value')
      && (!discriminator.path || discriminator.path === '$this' || /^[A-Za-z]\w*$/.test(discriminator.path)))
    // In multi-discriminator slicings (e.g. Identifier sliced by system + type),
    // a slice is discriminated as long as at least one discriminator is constrained;
    // it is only undiscriminated when every discriminator lacks evidence.
    && discriminators.every(({ path }) => {
      if (!path || path === '$this') {
        if (getElementTypes(element).some(type => type.profile?.length)) return false;
        return sliceDef.pattern === undefined
          && sliceDef.fixed === undefined && !discriminatingBindingValueSet(element);
      }
      const child = compiledPlan.elementsById.get(`${element.id}.${path}`);
      // An omitted child may still inherit its assertion from an unresolved datatype profile.
      if (!child || [element, child].some(candidate => getElementTypes(candidate).some(type => type.profile?.length))) return false;
      return !sliceDef.childFixed?.has(path) && !sliceDef.childPatterns?.has(path)
        && !sliceDef.childBindingValueSets?.has(path)
        && !hasUnslicedDescendantConstraint(sliceDef, normalizeChildConstraintPath(path), {
          includeUnexpandedBindings: true,
        })
        && getValueAtPath(sliceDef.fixed, path) === null
        && getValueAtPath(sliceDef.pattern, path) === null;
    });
}

async function mergeRootBindingCodes(
  sliceDef: SliceDefinition,
  element: ElementDefinition,
  valueSetLoader: ValueSetLoaderLike | null,
): Promise<void> {
  const bindingValueSet = discriminatingBindingValueSet(element);
  if (
    sliceDef.pattern !== undefined
    || sliceDef.fixed !== undefined
    || !bindingValueSet
  ) return;

  sliceDef.bindingValueSet = bindingValueSet;
  if (!valueSetLoader) return;
  try {
    const codes = normalizeCodes(
      await valueSetLoader.loadValueSet(bindingValueSet),
    );
    if (codes.length > 0) {
      sliceDef.bindingCodes = new Set(codes);
      logRootBindingLoaded(codes.length, element.sliceName);
    }
  } catch {
    logRootBindingLoadFailed(element.sliceName, bindingValueSet);
  }
}

function logChildBindingLoaded(codeCount: number, sliceName?: string, relativePath?: string): void {
  logger.debug('[SlicingValidator] Loaded child binding codes', {
    codeCount,
    ...sensitiveValueMetadata(sliceName, relativePath),
  });
}

function logChildBindingLoadFailed(
  sliceName: string | undefined,
  relativePath: string,
  valueSet: string,
): void {
  logger.debug('[SlicingValidator] Failed to load child binding ValueSet', {
    ...sensitiveValueMetadata(sliceName, relativePath),
    ...terminologyTargetMetadata(valueSet),
  });
}

function logSliceExtraction(sliceCount: number, elementPath: string): void {
  logger.debug('[SlicingValidator] Slice extraction complete', {
    sliceCount,
    ...sensitiveValueMetadata(elementPath),
  });
}

function logRootBindingLoaded(codeCount: number, sliceName?: string): void {
  logger.debug('[SlicingValidator] Loaded root binding codes', {
    codeCount,
    ...sensitiveValueMetadata(sliceName),
  });
}

function logRootBindingLoadFailed(sliceName: string | undefined, valueSet: string): void {
  logger.debug('[SlicingValidator] Failed to load root binding ValueSet', {
    ...sensitiveValueMetadata(sliceName),
    ...terminologyTargetMetadata(valueSet),
  });
}

function recordChildCardinality(
  candidate: ElementDefinition, relativePath: string,
  childMin: Map<string, number>, childMax: Map<string, number>,
): void {
  if ((candidate.min ?? 0) > 0) childMin.set(relativePath, candidate.min!);
  const maximum = candidate.max === undefined || candidate.max === '*' ? NaN : Number(candidate.max);
  if (Number.isInteger(maximum)) childMax.set(relativePath, maximum);
}

async function resolveParentSlice(
  element: ElementDefinition,
  pathElements: readonly ElementDefinition[],
  slicesByName: Map<string, SliceDefinition>,
  buildSlice: (candidate: ElementDefinition) => Promise<SliceDefinition>,
): Promise<SliceDefinition | undefined> {
  const slash = element.sliceName?.lastIndexOf('/') ?? -1;
  if (slash <= 0) return undefined;
  const parentName = element.sliceName!.slice(0, slash);
  const existing = slicesByName.get(parentName);
  if (existing) return existing;
  const parentId = typeof element.id === 'string' && element.id.endsWith(`/${element.sliceName!.slice(slash + 1)}`)
    ? element.id.slice(0, element.id.lastIndexOf('/'))
    : undefined;
  const parentElement = pathElements.find(candidate =>
    candidate.sliceName === parentName && (!parentId || candidate.id === parentId));
  return parentElement ? buildSlice(parentElement) : undefined;
}

/** Selected definition and occurrence identities belong only to this reference pass. */
export async function prepareReferenceTargetSliceSelections(
  resource: Record<string, unknown>,
  profile: StructureDefinition,
  resolveReference: ReferenceResolver,
  loadDefinition: (url: string, source: ProfileReferenceSource) => Promise<StructureDefinition | null>,
  onIncomplete?: (issue: ValidationIssue) => void,
): Promise<ReadonlyMap<ElementDefinition, ReadonlySet<string>>> {
  const selections = new Map<ElementDefinition, Set<string>>();
  const elements = profile.snapshot?.element ?? [];
  const counts = new Map<string, number>();
  for (const element of elements) if (element.id) counts.set(element.id, (counts.get(element.id) ?? 0) + 1);
  for (const base of elements) {
    if (!base.id || !usesResolvedCodeDiscrimination(base.slicing?.discriminator ?? [])) continue;
    const siblings = elements.filter(element => element.path === base.path && element.sliceName
      && element.id === `${base.id}:${element.sliceName}`);
    if (!siblings.some(element => element.type?.some(type => type.code === 'Reference' && type.targetProfile?.length))) continue;
    for (const sibling of siblings) selections.set(sibling, new Set());
    const targets = getValidationTargets(resource, base.path);
    let info: Awaited<ReturnType<typeof extractSlicingInfo>> = null;
    if (counts.get(base.id) === 1 && siblings.every(element => counts.get(element.id!) === 1)) {
      info = await extractSlicingInfo(base.path, profile,
        url => loadDefinition(url, profile), null, base.id, loadDefinition);
    }
    for (const target of targets) {
      const proof = info && info.slices.length === siblings.length
        ? assessElementSliceMembership(target.value, info.slices, info.slicing, resolveReference) : undefined;
      if (proof?.state === 'matched') {
        for (const sibling of siblings) {
          if (proof.matchedSlices.some(slice => slice.sliceName === sibling.sliceName)) selections.get(sibling)!.add(target.fullPath);
        }
      }
      if (!proof || proof.state === 'unknown' || proof.state === 'ambiguous' || proof.unknownSlices.length) {
        onIncomplete?.(createValidationIssue({
          code: 'profile-slice-validation-incomplete', path: target.fullPath,
          resourceType: String(resource.resourceType), profile: profile.url,
          severityOverride: 'information',
          customMessage: 'Reference target profile selection could not be established from the slice discriminator.',
          details: { reason: 'unverified-reference-slice-selection', validationComplete: false,
            validationStatus: 'incomplete', slicingElementId: base.id },
        }));
      }
    }
  }
  return selections;
}
