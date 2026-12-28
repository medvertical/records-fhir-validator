import type { ProfileReferenceSource } from '../core/structure-definition-loader.js';
import type { ElementDefinition, SlicingDefinition, StructureDefinition } from '../core/structure-definition-types.js';
import { logger } from '../logger.js';
import { profileCanonicalMetadata, validationFailureMetadata } from '../utils/sensitive-logging-metadata.js';
import { sliceInstanceEvidence } from './slice-datatype-conformance.js';
import { getElementTypes, getNonEmptyString, getProfileElements, localSliceConstraintElements, type TypeSpec } from './slice-info-input.js';
import type { SliceDefinition } from './slice-preparation-scope.js';
import { stripCanonicalVersion } from './slice-type-discriminator.js';
import { normalizeDiscriminatorPath, splitResolveDiscriminatorPath } from './slice-type-shapes.js';
import { extractFixedEntry, extractFixedFromElement, extractPatternEntry, extractPatternFromElement, getValueAtPath } from './slice-utils.js';

/**
 * A slice may delegate its definition to a named slice inside another profile:
 * `type.profile` carries the canonical, and this extension names which element
 * within it applies. Without it the referenced profile is read from its own
 * root, so `Composition.section.code` resolves to `section.code` where the
 * slice needs `code`, and the discriminator evidence is never found.
 */
const PROFILE_ELEMENT_EXTENSION =
  'http://hl7.org/fhir/StructureDefinition/elementdefinition-profile-element';

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export function profileElementReference(sidecar: unknown): string | undefined {
  const extensions = asRecord(sidecar)?.extension;
  if (!Array.isArray(extensions)) return undefined;
  for (const candidate of extensions) {
    const extension = asRecord(candidate);
    if (extension?.url === PROFILE_ELEMENT_EXTENSION) {
      return getNonEmptyString(extension.valueString);
    }
  }
  return undefined;
}

/**
 * Resolve `Composition.section:codeA` inside a referenced profile.
 *
 * Element ids would make this a prefix match, but differentials are not
 * required to carry them — the upstream section-library fixtures carry none —
 * so the slice is delimited the way a differential delimits it: the named
 * element, then every following element beneath it, up to the next element
 * that is not one of its descendants.
 */
export function differentialElements(profile: StructureDefinition): ElementDefinition[] | undefined {
  const differential = asRecord(asRecord(profile)?.differential);
  const elements = differential?.element;
  if (!Array.isArray(elements) || elements.length === 0) return undefined;
  return elements.filter((element): element is ElementDefinition => {
    const record = asRecord(element);
    return typeof record?.path === 'string';
  });
}

export function collectReferencedSliceChildren(
  elements: ElementDefinition[],
  reference: string,
): Array<[string, ElementDefinition]> | undefined {
  const separator = reference.lastIndexOf(':');
  const basePath = separator === -1 ? reference : reference.slice(0, separator);
  const sliceName = separator === -1 ? undefined : reference.slice(separator + 1);

  const startIndex = elements.findIndex((element) => {
    if (typeof element.id === 'string' && element.id === reference) return true;
    if (element.path !== basePath) return false;
    return sliceName === undefined
      ? !getNonEmptyString(element.sliceName)
      : getNonEmptyString(element.sliceName) === sliceName;
  });
  if (startIndex === -1) return undefined;

  const childPrefix = `${basePath}.`;
  const collected: Array<[string, ElementDefinition]> = [];
  for (let index = startIndex + 1; index < elements.length; index += 1) {
    const candidate = elements[index];
    if (!candidate.path.startsWith(childPrefix)) break;
    collected.push([candidate.path.slice(childPrefix.length), candidate]);
  }
  return collected;
}

export type TypeProfileResolverFn = ((url: string) => Promise<StructureDefinition | null>) | null;


export async function mergeTypeProfilePatterns(
  element: ElementDefinition,
  childPatterns: Map<string, unknown>,
  childFixed: Map<string, unknown>,
  childMin: Map<string, number>,
  resolver: TypeProfileResolverFn,
  childBindingValueSets?: Map<string, string>,
): Promise<void> {
  if (!resolver) return;
  // Read the raw type entries rather than getElementTypes(), which drops the
  // `_profile` primitive extensions this needs.
  const rawTypes = Array.isArray(element.type) ? element.type : [];
  if (rawTypes.length !== 1) return;
  for (const rawType of rawTypes) {
    const typeRecord = asRecord(rawType);
    // Keep getElementTypes()'s contract: an entry without a code is not a type
    // and was never merged. Only the `_profile` sidecar is read from the raw
    // entry, because getElementTypes() drops it.
    if (!getNonEmptyString(typeRecord?.code)) continue;
    const profiles = Array.isArray(typeRecord?.profile) ? typeRecord.profile : [];
    // Individual alternative constraints cannot become shared slice requirements.
    if (profiles.length !== 1) continue;
    const profileSidecars = Array.isArray(typeRecord?._profile) ? typeRecord._profile : [];
    for (let index = 0; index < profiles.length; index += 1) {
      const profileUrl = getNonEmptyString(profiles[index]);
      if (!profileUrl) continue;
      const elementReference = profileElementReference(profileSidecars[index]);
      try {
        const typeDefinition = await resolver(profileUrl);
        if (!typeDefinition) continue;
        const typeRoot = getNonEmptyString(typeDefinition.type) ?? '';
        const referencedElements = elementReference
          ? collectReferencedSliceChildren(
              // A slice reference names an element as the differential authored
              // it. A generated snapshot interleaves inherited base children
              // between the slices, so walking it would collect the wrong ones.
              differentialElements(typeDefinition) ?? getProfileElements(typeDefinition),
              elementReference,
            )
          : undefined;
        if (referencedElements) {
          for (const [relativePath, typeElement] of referencedElements) {
            mergeTypeProfileChildAt(
              relativePath, typeElement, childPatterns, childFixed, childMin, childBindingValueSets,
            );
          }
          continue;
        }
        for (const typeElement of getProfileElements(typeDefinition)) {
          if (!typeElement.path.startsWith(`${typeRoot}.`)) continue;
          mergeTypeProfileChildAt(
            getTypeProfileRelativePath(typeElement, typeRoot),
            typeElement, childPatterns, childFixed, childMin, childBindingValueSets,
          );
        }
      } catch (error) {
        logger.debug('[SlicingValidator] Failed to resolve type profile', {
          ...profileCanonicalMetadata(profileUrl),
          ...validationFailureMetadata(error),
        });
      }
    }
  }
}

export async function mergeAncestorTypeProfileSliceMetadata(input: {
  element: ElementDefinition;
  elements: ElementDefinition[];
  elementPath: string;
  sliceDef: SliceDefinition;
  childPatterns: Map<string, unknown>;
  childFixed: Map<string, unknown>;
  childMin: Map<string, number>;
  childTypes: Map<string, TypeSpec[]>;
  resolver: TypeProfileResolverFn;
}): Promise<void> {
  const { element, elements, elementPath, resolver } = input;
  if (!resolver || !element.id || !element.sliceName) return;
  for (const ancestor of findTypedAncestorElements(elements, element.id, elementPath)) {
    const relativePath = getRelativeProfilePath(ancestor.path, elementPath);
    if (!relativePath) continue;
    for (const typeSpec of getElementTypes(ancestor)) {
      for (const profileUrl of typeSpec.profile ?? []) {
        const relativeId = input.element.id!.slice(ancestor.id!.length + 1);
        await mergeAncestorProfile(profileUrl, relativePath, relativeId, input);
      }
    }
  }
}

export function applyRootSliceConstraints(sliceDef: SliceDefinition, element: ElementDefinition, elements: ElementDefinition[]): void {
  sliceDef.localProfileDiscriminatorElements = localSliceConstraintElements(element, elements);
  const rootPattern = extractPatternEntry(element);
  if (rootPattern !== undefined) {
    sliceDef.pattern = rootPattern.value;
    sliceDef.patternKind = rootPattern.key;
  }
  const rootFixed = extractFixedEntry(element);
  if (rootFixed !== undefined) {
    sliceDef.fixed = rootFixed.value;
    sliceDef.fixedKind = rootFixed.key;
  }
}


/**
 * Merge constraints from datatype profiles declared on a slice's children.
 *
 * A discriminator may point through a child: `identifier.system` resolves to
 * the fixed `Identifier.system` inside the profile that the child's
 * `type.profile` names. Without this the discriminator has no evidence, the
 * slice is written off as unverifiable, and nothing about it is checked.
 */
export async function mergeChildTypeProfileConstraints(
  childTypes: Map<string, TypeSpec[]>,
  childPatterns: Map<string, unknown>,
  childFixed: Map<string, unknown>,
  resolver: TypeProfileResolverFn,
): Promise<void> {
  if (!resolver) return;
  // Only discriminator evidence is merged. Cardinality from a child's datatype
  // profile does not describe the sliced element and produced spurious
  // "too few values" errors when it was carried across.
  const ignoredMin = new Map<string, number>();
  for (const [childPath, typeSpecs] of childTypes) {
    // Evidence from one of several alternative profiles would privilege that
    // alternative over the others; only an unambiguous declaration is merged.
    const profileUrls = typeSpecs.flatMap(typeSpec => typeSpec.profile ?? []);
    if (profileUrls.length !== 1) continue;
    const profileUrl = profileUrls[0];
    try {
      const typeDefinition = await resolver(profileUrl);
      if (!typeDefinition) continue;
      const typeRoot = getNonEmptyString(typeDefinition.type) ?? '';
      if (!typeRoot) continue;
      for (const typeElement of getProfileElements(typeDefinition)) {
        if (typeElement.path !== typeRoot && !typeElement.path.startsWith(`${typeRoot}.`)) continue;
        // The id-based relative path keeps a slice segment (`section:problems.code`),
        // which never resolves to an instance value. Walking by path instead
        // would lift a slice-scoped pattern onto the unsliced element and fail
        // every sibling slice against the first slice's pattern.
        const targetPath = typeElement.path === typeRoot
          ? childPath
          : `${childPath}.${getTypeProfileRelativePath(typeElement, typeRoot)}`;
        mergeTypeProfileChildAt(targetPath, typeElement, childPatterns, childFixed, ignoredMin);
      }
    } catch (error) {
      logger.debug('[SlicingValidator] Failed to resolve child type profile', {
        ...profileCanonicalMetadata(profileUrl),
        ...validationFailureMetadata(error),
      });
    }
  }
}

function mergeTypeProfileChildAt(
  relativePath: string,
  element: ElementDefinition,
  childPatterns: Map<string, unknown>,
  childFixed: Map<string, unknown>,
  childMin: Map<string, number>,
  childBindingValueSets?: Map<string, string>,
): void {
  if (!childPatterns.has(relativePath)) {
    const pattern = extractPatternFromElement(element);
    if (pattern !== undefined) childPatterns.set(relativePath, pattern);
  }
  if (!childFixed.has(relativePath)) {
    const fixed = extractFixedFromElement(element);
    if (fixed !== undefined) childFixed.set(relativePath, fixed);
  }
  if ((element.min ?? 0) > 0 && !childMin.has(relativePath)) childMin.set(relativePath, element.min!);
  if (element.binding?.strength === 'required' && element.binding.valueSet
    && !childBindingValueSets?.has(relativePath)) {
    childBindingValueSets?.set(relativePath, element.binding.valueSet);
  }
}

async function mergeAncestorProfile(
  profileUrl: string,
  relativePath: string,
  relativeId: string,
  input: Parameters<typeof mergeAncestorTypeProfileSliceMetadata>[0],
): Promise<void> {
  try {
    const typeDefinition = await input.resolver?.(profileUrl);
    const typeElements = getProfileElements(typeDefinition);
    const typeRoot = getNonEmptyString(typeDefinition?.type) ?? '';
    if (!typeRoot) return;
    const candidates = typeElements.filter(candidate =>
      candidate.path === `${typeRoot}.${relativePath}`
      && candidate.sliceName === input.element.sliceName
    );
    const inheritedElement = candidates.find(candidate => candidate.id === `${typeRoot}.${relativeId}`)
      ?? (candidates.length === 1 ? candidates[0] : undefined);
    if (!inheritedElement) return;
    mergeInheritedSliceElement(input.sliceDef, inheritedElement);
    mergeInheritedSliceChildren(inheritedElement, typeElements, input);
  } catch (error) {
    logger.debug('[SlicingValidator] Failed to inherit slice metadata from type profile', {
      ...profileCanonicalMetadata(profileUrl),
      ...validationFailureMetadata(error),
    });
  }
}

function findTypedAncestorElements(
  elements: ElementDefinition[],
  elementId: string,
  elementPath: string,
): ElementDefinition[] {
  return elements.filter(candidate =>
    typeof candidate.id === 'string'
    && candidate.id.length < elementId.length
    && elementId.startsWith(`${candidate.id}.`)
    && typeof candidate.path === 'string'
    && elementPath.startsWith(`${candidate.path}.`)
    && getElementTypes(candidate).some(typeSpec => (typeSpec.profile ?? []).length > 0)
  ).sort((left, right) => right.id!.length - left.id!.length);
}

function getRelativeProfilePath(ancestorPath: string | undefined, elementPath: string): string | null {
  return ancestorPath && elementPath.startsWith(`${ancestorPath}.`)
    ? elementPath.slice(ancestorPath.length + 1)
    : null;
}

function mergeInheritedSliceElement(sliceDef: SliceDefinition, inherited: ElementDefinition): void {
  if (!sliceDef.type && inherited.type) sliceDef.type = inherited.type;
  if (sliceDef.pattern === undefined) {
    const pattern = extractPatternEntry(inherited);
    if (pattern !== undefined) {
      sliceDef.pattern = pattern.value;
      sliceDef.patternKind = pattern.key;
    }
  }
  if (sliceDef.fixed === undefined) {
    const fixed = extractFixedEntry(inherited);
    if (fixed !== undefined) {
      sliceDef.fixed = fixed.value;
      sliceDef.fixedKind = fixed.key;
    }
  }
}

function mergeInheritedSliceChildren(
  inherited: ElementDefinition,
  typeElements: ElementDefinition[],
  input: Parameters<typeof mergeAncestorTypeProfileSliceMetadata>[0],
): void {
  const prefix = inherited.id ? `${inherited.id}.` : null;
  if (!prefix) return;
  for (const candidate of typeElements) {
    if (typeof candidate.id !== 'string' || !candidate.id.startsWith(prefix)) continue;
    const relativePath = candidate.id.slice(prefix.length);
    mergeInheritedChild(relativePath, candidate, input);
  }
}

function mergeInheritedChild(
  relativePath: string,
  candidate: ElementDefinition,
  input: Parameters<typeof mergeAncestorTypeProfileSliceMetadata>[0],
): void {
  if (!input.childPatterns.has(relativePath)) {
    const pattern = extractPatternFromElement(candidate);
    if (pattern !== undefined) input.childPatterns.set(relativePath, pattern);
  }
  if (!input.childFixed.has(relativePath)) {
    const fixed = extractFixedFromElement(candidate);
    if (fixed !== undefined) input.childFixed.set(relativePath, fixed);
  }
  if ((candidate.min ?? 0) > 0 && !input.childMin.has(relativePath)) {
    input.childMin.set(relativePath, candidate.min!);
  }
  const types = getElementTypes(candidate);
  if (!input.childTypes.has(relativePath) && types.length > 0) input.childTypes.set(relativePath, types);
}

export function inheritParentSliceMetadata(sliceDef: SliceDefinition, parent: SliceDefinition): void {
  if (!sliceDef.type?.length && parent.type?.length) sliceDef.type = parent.type;
  if (sliceDef.pattern === undefined && parent.pattern !== undefined) {
    sliceDef.pattern = parent.pattern;
    sliceDef.patternKind = parent.patternKind;
  }
  if (sliceDef.fixed === undefined && parent.fixed !== undefined) {
    sliceDef.fixed = parent.fixed;
    sliceDef.fixedKind = parent.fixedKind;
  }
  if (sliceDef.bindingValueSet === undefined && parent.bindingValueSet !== undefined) {
    sliceDef.bindingValueSet = parent.bindingValueSet;
    if (!sliceDef.bindingCodes?.size && parent.bindingCodes?.size) sliceDef.bindingCodes = new Set(parent.bindingCodes);
  }
  sliceDef.childFixed = mergeMissingEntries(sliceDef.childFixed, parent.childFixed);
  sliceDef.childPatterns = mergeMissingEntries(sliceDef.childPatterns, parent.childPatterns, sliceDef.childFixed);
  sliceDef.childMin = mergeMissingEntries(sliceDef.childMin, parent.childMin);
  sliceDef.childMax = mergeMissingEntries(sliceDef.childMax, parent.childMax);
  sliceDef.childTypes = mergeMissingEntries(sliceDef.childTypes, parent.childTypes);
  sliceDef.childBindingValueSets = mergeMissingEntries(sliceDef.childBindingValueSets, parent.childBindingValueSets);
  sliceDef.childBindingCodes = mergeMissingEntries(sliceDef.childBindingCodes, parent.childBindingCodes);
}

function mergeMissingEntries<T>(
  target: Map<string, T> | undefined, source: Map<string, T> | undefined, overridden?: Map<string, unknown>,
): Map<string, T> | undefined {
  if (!source?.size) return target;
  const merged = target ?? new Map<string, T>();
  for (const [key, value] of source) if (!merged.has(key) && !overridden?.has(key)) merged.set(key, value);
  return merged.size > 0 ? merged : undefined;
}

function getTypeProfileRelativePath(element: ElementDefinition, typeRoot: string): string {
  const idPrefix = `${typeRoot}.`;
  return typeof element.id === 'string' && element.id.startsWith(idPrefix)
    ? element.id.substring(idPrefix.length)
    : element.path.substring(typeRoot.length + 1);
}

interface ResolvedAncestor {
  url?: string;
  version?: string;
  baseDefinition?: string;
}

/**
 * `referencingProfile` null resolves a profile the instance itself declares;
 * a base definition resolves in the context of the profile that names it.
 */
type ProfileResolverFn = (
  profileUrl: string,
  referencingProfile?: ProfileReferenceSource | null,
) => Promise<ResolvedAncestor | null>;

/**
 * A profile discriminator matches when the instance CONFORMS to the slice's
 * required profile, so a resource declaring a DERIVED profile (e.g. MHD
 * Comprehensive.Folder deriving from the required Minimal.Folder) must
 * select the slice. Discriminator matching is synchronous while resolving a
 * declared profile's baseDefinition chain is async, so this pre-pass walks
 * the chains up front and parks each value's ancestor set here, keyed weakly
 * by the instance object, instead of threading request state through every
 * matcher signature. The owning slicing invocation supplies an isolated evidence scope.
 */

/** Derivation chains in practice stay in single digits; bound against cycles. */
const MAX_DERIVATION_DEPTH = 16;

export async function prepareDeclaredProfileAncestry(
  elements: unknown[],
  slicing: SlicingDefinition,
  resolveProfile: ProfileResolverFn | null,
  referenceResolver: ((ref: string) => unknown | null) | null = null,
): Promise<void> {
  if (!resolveProfile) return;
  const profilePaths = (slicing.discriminator ?? [])
    .filter(discriminator => discriminator.type === 'profile')
    .map(discriminator => normalizeDiscriminatorPath(discriminator.path || '$this'));
  if (profilePaths.length === 0) return;

  const chainCache = new Map<string, string[]>();
  for (const element of elements) {
    for (const path of profilePaths) {
      const resolveStep = splitResolveDiscriminatorPath(path);
      if (resolveStep) {
        if (!referenceResolver) continue;
        const refValue = resolveStep.referencePath === '$this'
          ? element
          : getValueAtPath(element, resolveStep.referencePath);
        for (const refCandidate of Array.isArray(refValue) ? refValue : [refValue]) {
          const target = resolveReferenceTarget(refCandidate, referenceResolver);
          if (!target) continue;
          const targetValue = !resolveStep.remainder || resolveStep.remainder === '$this'
            ? target
            : getValueAtPath(target, resolveStep.remainder);
          for (const candidate of Array.isArray(targetValue) ? targetValue : [targetValue]) {
            await attachAncestry(candidate, resolveProfile, chainCache);
          }
        }
        continue;
      }
      const value = !path || path === '$this' ? element : getValueAtPath(element, path);
      for (const candidate of Array.isArray(value) ? value : [value]) {
        await attachAncestry(candidate, resolveProfile, chainCache);
        if (referenceResolver) {
          const target = resolveReferenceTarget(candidate, referenceResolver);
          if (target) await attachAncestry(target, resolveProfile, chainCache);
        }
      }
    }
  }
}

function resolveReferenceTarget(
  value: unknown,
  referenceResolver: (ref: string) => unknown | null,
): unknown | null {
  if (!isRecord(value) || typeof value.reference !== 'string' || value.reference.trim().length === 0) {
    return null;
  }
  try {
    return referenceResolver(value.reference);
  } catch {
    return null;
  }
}

export function declaredProfileAncestryContains(
  value: unknown,
  requiredProfiles: string[],
): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const ancestors = sliceInstanceEvidence().ancestry.get(value);
  if (!ancestors?.size) return false;
  return requiredProfiles.some(profile => ancestors.has(stripCanonicalVersion(profile)));
}

async function attachAncestry(
  candidate: unknown,
  resolveProfile: ProfileResolverFn,
  chainCache: Map<string, string[]>,
): Promise<void> {
  if (!isRecord(candidate) || sliceInstanceEvidence().ancestry.has(candidate)) return;
  const declared = declaredProfiles(candidate);
  if (declared.length === 0) return;

  const ancestors = new Set<string>();
  for (const url of declared) {
    for (const ancestor of await resolveAncestorChain(url, resolveProfile, chainCache)) {
      ancestors.add(ancestor);
    }
  }
  if (ancestors.size > 0) sliceInstanceEvidence().ancestry.set(candidate, ancestors);
}

async function resolveAncestorChain(
  declaredUrl: string,
  resolveProfile: ProfileResolverFn,
  chainCache: Map<string, string[]>,
): Promise<string[]> {
  const declaredKey = stripCanonicalVersion(declaredUrl);
  const cached = chainCache.get(declaredKey);
  if (cached) return cached;

  const chain: string[] = [];
  const seen = new Set<string>([declaredKey]);
  let current: string | undefined = declaredUrl;
  let referencingProfile: ResolvedAncestor | null = null;
  for (let depth = 0; depth < MAX_DERIVATION_DEPTH && current; depth++) {
    let resolved: ResolvedAncestor | null = null;
    try {
      resolved = await resolveProfile(current, referencingProfile);
    } catch {
      break;
    }
    const base = typeof resolved?.baseDefinition === 'string' ? resolved.baseDefinition : undefined;
    if (!base) break;
    const baseKey = stripCanonicalVersion(base);
    if (seen.has(baseKey)) break;
    seen.add(baseKey);
    chain.push(baseKey);
    current = base;
    referencingProfile = resolved;
  }
  chainCache.set(declaredKey, chain);
  return chain;
}

function declaredProfiles(candidate: Record<string, unknown>): string[] {
  const meta = isRecord(candidate.meta) ? candidate.meta : null;
  const profile = meta?.profile;
  if (typeof profile === 'string') return [profile];
  if (Array.isArray(profile)) return profile.filter((url): url is string => typeof url === 'string');
  return [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
