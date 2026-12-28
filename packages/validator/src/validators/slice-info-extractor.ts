import type { ValidationIssue } from '@records-fhir/validation-types';
import * as path from 'node:path';
import { getValidationTargets } from '../business-rules/element-validation-targets.js';
import { BoundedLruCache } from '../cache/bounded-lru-cache.js';
import { getCompiledProfilePlan, type CompiledProfilePlan } from '../core/compiled-profile-plan.js';
import type { ProfileReferenceSource } from '../core/profile-reference-package-inventory.js';
import { fhirVersionFamily, type ElementDefinition, type FhirVersionFamily, type SlicingDefinition, type StructureDefinition } from '../core/structure-definition-types.js';
import { createValidationIssue } from '../issues/index.js';
import { logger } from '../logger.js';
import { currentPinnedCanonicalSource, derivePackagePinContext, isPinExemptCanonical, lookupProfilePackageDirectory, lookupProfilePackageProvenance, resolvePinnedCanonicalSource, sharedPinStore, withPinnedCanonicalSource, type CanonicalPinContext, type PackageRef, type PinnedCanonicalSource } from '../package/canonical-pin-context.js';
import { sensitiveValueMetadata, terminologyTargetMetadata } from '../utils/sensitive-logging-metadata.js';
import { iso3166QualifiedCodes } from './fhirpath-custom-functions.js';
import { childBindingPathApplies, hasUnslicedDescendantConstraint, loadResolvedCodeDiscriminatorEvidence, usesResolvedCodeDiscrimination, type ResolvedCodeDefinitionResolver } from './slice-discriminator-constraints.js';
import { applyRootSliceConstraints, asRecord, inheritParentSliceMetadata, mergeAncestorTypeProfileSliceMetadata, mergeChildTypeProfileConstraints, mergeTypeProfilePatterns, profileElementReference, type TypeProfileResolverFn } from './slice-info-inheritance.js';
import { childBindingAppliesToDiscriminatorPath, collectChildBindingDiscriminatorPaths, getElementTypes, getNonEmptyString, getProfileElements, getSlicingDefinition, inferInheritedSlicing, isSliceInScope, normalizeCodes } from './slice-info-input.js';
import type { ReferenceResolver, SliceDefinition } from './slice-preparation-scope.js';
import { normalizeChildConstraintPath } from './slice-type-shapes.js';
import { extractFixedFromElement, extractPatternFromElement, getValueAtPath } from './slice-utils.js';
import { assessElementSliceMembership } from './slicing-match-policy.js';
import { applyConceptFilter, extractCodesFromCodeSystem, findConceptInCodeSystem, isConceptInactive, v2YesNoAlternateSystem, withParentValueSet } from './valueset-package-expansion.js';
import { canMatchDeclaredPropertyFilter, preferredMajorFor, propertyFilterMembership, type CodeSystem, type CodeSystemConcept, type ValueSet, type ValueSetComposeExclude, type ValueSetComposeInclude } from './valueset-types.js';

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

/** Maximum recursive ValueSet import depth during slice discriminator expansion. */
export const MAX_SLICE_VALUESET_EXPANSION_DEPTH = 16;
const MAX_SLICE_VALUESET_EXPANSION_NODES = 256;
const CORE_PACKAGE_PATTERN = /^hl7\.fhir\.r[456][ab]?\.(?:core|examples)$/i;
const baseProvenanceCache = new BoundedLruCache<string, Promise<PackageRef | null>>(256);

export interface ValueSetLoaderLike {
  loadValueSet(url: string): Promise<string[] | null>;
  loadValueSetResource?(url: string, fhirVersion?: FhirVersionFamily): Promise<ValueSet | null>;
  loadCodeSystem?(
    systemUrl: string,
    preferredFhirMajor?: string,
    requestedVersion?: string,
  ): Promise<CodeSystem | null>;
  getPackageDirectories?(): string[];
}

interface SliceBindingResolutionScope {
  fhirVersion: FhirVersionFamily;
  getPinForProfile(
    valueSetUrl: string,
    sourceProfile: StructureDefinition,
  ): Promise<PinnedCanonicalSource | undefined>;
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
  const rawDiscriminatorPaths = (slicingDef.discriminator ?? []).map(d => d.path);
  const bindingScope = createSliceBindingResolutionScope(profileSD, valueSetLoader);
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
    const childBindingSources = new Map<string, StructureDefinition>();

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
      if (
        bindingValueSet
        && (childBindingAppliesToDiscriminatorPath(relativePath, childBindingDiscriminatorPaths)
          || childBindingPathApplies(relativePath, rawDiscriminatorPaths))
      ) {
        childBindingValueSets.set(relativePath, bindingValueSet);
      }
    }

    const inheritedRootBinding = await mergeProfiledTypeMetadata({
      element, childTypes, childPatterns, childFixed, childMin,
      childBindingValueSets, childBindingSources, typeProfileResolver,
    });
    await mergeAncestorTypeProfileSliceMetadata({
      element, elements: compiledPlan.getAncestorsById(element.id) as ElementDefinition[], elementPath, sliceDef,
      childPatterns, childFixed, childMin, childTypes,
      resolver: typeProfileResolver,
    });
    inferChoiceSliceType(sliceDef, elementPath);

    const childBindingCodes = await loadChildBindingCodes({
      bindings: childBindingValueSets, bindingSources: childBindingSources,
      discriminatorPaths: childBindingDiscriminatorPaths, rawDiscriminatorPaths,
      loader: valueSetLoader, sliceName: element.sliceName!, profileSD, bindingScope,
    });

    if (childPatterns.size > 0) sliceDef.childPatterns = childPatterns;
    if (childFixed.size > 0) sliceDef.childFixed = childFixed;
    if (childMin.size > 0) sliceDef.childMin = childMin;
    if (childMax.size > 0) sliceDef.childMax = childMax;
    if (childTypes.size > 0) sliceDef.childTypes = childTypes;
    if (childBindingValueSets.size > 0) sliceDef.childBindingValueSets = childBindingValueSets;
    if (childBindingCodes.size > 0) sliceDef.childBindingCodes = childBindingCodes;

    await mergeRootBindingCodes(sliceDef, element, valueSetLoader, profileSD, bindingScope, inheritedRootBinding);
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

async function loadChildBindingCodes(input: {
  bindings: Map<string, string>;
  bindingSources: ReadonlyMap<string, StructureDefinition>;
  discriminatorPaths: Set<string>;
  rawDiscriminatorPaths: readonly string[];
  loader: ValueSetLoaderLike | null;
  sliceName: string;
  profileSD: StructureDefinition;
  bindingScope: SliceBindingResolutionScope;
}): Promise<Map<string, Set<string>>> {
  const resolved = new Map<string, Set<string>>();
  if (!input.loader) return resolved;
  for (const [relativePath, valueSet] of input.bindings) {
    if (
      !childBindingAppliesToDiscriminatorPath(relativePath, input.discriminatorPaths)
      && !childBindingPathApplies(relativePath, input.rawDiscriminatorPaths)
    ) {
      continue;
    }
    try {
      const sourceProfile = input.bindingSources.get(relativePath) ?? input.profileSD;
      const codes = await loadPinnedSliceValueSetCodes(
        valueSet,
        input.loader,
        sourceProfile,
        input.bindingScope,
      );
      if (codes.length > 0) {
        resolved.set(relativePath, new Set(codes));
        logChildBindingLoaded(codes.length, input.sliceName, relativePath);
      }
    } catch {
      logChildBindingLoadFailed(input.sliceName, relativePath, valueSet);
    }
  }
  return resolved;
}

interface InheritedRootBinding {
  valueSet: string;
  sourceProfile: StructureDefinition;
}

async function mergeProfiledTypeMetadata(input: {
  element: ElementDefinition;
  childTypes: Map<string, Array<{ code: string; profile?: string[]; targetProfile?: string[] }>>;
  childPatterns: Map<string, unknown>;
  childFixed: Map<string, unknown>;
  childMin: Map<string, number>;
  childBindingValueSets: Map<string, string>;
  childBindingSources: Map<string, StructureDefinition>;
  typeProfileResolver: TypeProfileResolverFn;
}): Promise<InheritedRootBinding | undefined> {
  const { element, childTypes, childPatterns, childFixed, childMin, childBindingValueSets, childBindingSources, typeProfileResolver } = input;
  const existingKeys = new Set(childBindingValueSets.keys());
  await mergeTypeProfilePatterns(element, childPatterns, childFixed, childMin, typeProfileResolver, childBindingValueSets);
  const singleTypeProfile = await resolveSingleElementTypeProfile(element, typeProfileResolver);
  if (singleTypeProfile) {
    for (const key of childBindingValueSets.keys()) {
      if (!existingKeys.has(key)) childBindingSources.set(key, singleTypeProfile.definition);
    }
  }
  await mergeChildTypeProfileConstraints(childTypes, childPatterns, childFixed, typeProfileResolver);
  return singleTypeProfile?.rootBindingValueSet
    ? { valueSet: singleTypeProfile.rootBindingValueSet, sourceProfile: singleTypeProfile.definition }
    : undefined;
}

async function resolveSingleElementTypeProfile(
  element: ElementDefinition,
  resolver: TypeProfileResolverFn,
): Promise<{ definition: StructureDefinition; rootBindingValueSet?: string } | null> {
  if (!resolver) return null;
  const rawTypes = Array.isArray(element.type) ? element.type : [];
  if (rawTypes.length !== 1) return null;
  const typeRecord = asRecord(rawTypes[0]);
  if (!getNonEmptyString(typeRecord?.code)) return null;
  const profiles = Array.isArray(typeRecord?.profile) ? typeRecord.profile : [];
  if (profiles.length !== 1) return null;
  const profileUrl = getNonEmptyString(profiles[0]);
  if (!profileUrl) return null;
  const profileSidecars = Array.isArray(typeRecord?._profile) ? typeRecord._profile : [];
  const elementRef = profileElementReference(profileSidecars[0]);
  try {
    const definition = await resolver(profileUrl);
    if (!definition) return null;
    const typeRoot = getNonEmptyString(definition.type);
    if (!typeRoot || elementRef) return { definition };
    const rootElement = getProfileElements(definition).find(
      candidate => candidate.path === typeRoot && !candidate.sliceName,
    );
    return {
      definition,
      rootBindingValueSet: rootElement ? discriminatingBindingValueSet(rootElement) : undefined,
    };
  } catch {
    return null;
  }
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
  profileSD: StructureDefinition,
  bindingScope: SliceBindingResolutionScope,
  inheritedRootBinding?: InheritedRootBinding,
): Promise<void> {
  const directBinding = discriminatingBindingValueSet(element);
  const bindingValueSet = directBinding ?? inheritedRootBinding?.valueSet;
  if (
    sliceDef.pattern !== undefined
    || sliceDef.fixed !== undefined
    || !bindingValueSet
  ) return;

  sliceDef.bindingValueSet = bindingValueSet;
  if (!valueSetLoader) return;
  try {
    const sourceProfile = directBinding ? profileSD : (inheritedRootBinding?.sourceProfile ?? profileSD);
    const codes = await loadPinnedSliceValueSetCodes(
      bindingValueSet,
      valueSetLoader,
      sourceProfile,
      bindingScope,
    );
    if (codes.length > 0) {
      sliceDef.bindingCodes = new Set(codes);
      logRootBindingLoaded(codes.length, element.sliceName);
    }
  } catch {
    logRootBindingLoadFailed(element.sliceName, bindingValueSet);
  }
}

function splitValueSetCanonical(valueSetUrl: string): { canonical: string; version?: string } {
  const pipeIndex = valueSetUrl.indexOf('|');
  if (pipeIndex < 0) return { canonical: valueSetUrl };
  const canonical = valueSetUrl.slice(0, pipeIndex);
  const version = valueSetUrl.slice(pipeIndex + 1);
  return version ? { canonical, version } : { canonical };
}

function extractStoreRootForProfile(sourceProfile: StructureDefinition): string | undefined {
  const pkgDir = lookupProfilePackageDirectory(sourceProfile);
  if (!pkgDir) return undefined;
  if (path.basename(pkgDir) === 'package') return path.dirname(path.dirname(pkgDir));
  const provenance = lookupProfilePackageProvenance(sourceProfile);
  if (provenance && path.basename(pkgDir) === `${provenance.name}#${provenance.version}`) {
    return path.dirname(pkgDir);
  }
  return pkgDir;
}

function resolveDirectoriesForPinning(
  sourceProfile: StructureDefinition,
  loader: ValueSetLoaderLike | null,
): string[] {
  const storeRoot = extractStoreRootForProfile(sourceProfile);
  if (!loader) return storeRoot ? [storeRoot] : [];
  if (typeof loader.getPackageDirectories === 'function') {
    const loaderDirs = loader.getPackageDirectories();
    return Array.from(new Set([...(storeRoot ? [storeRoot] : []), ...loaderDirs]));
  }
  return storeRoot ? [storeRoot] : [];
}

async function resolveBaseProfileProvenance(
  structureDef: Pick<StructureDefinition, 'version' | 'baseDefinition'>,
  directories: readonly string[],
): Promise<PackageRef | null> {
  const baseDef = structureDef.baseDefinition;
  if (!baseDef || directories.length === 0) return null;
  const { canonical: baseCanonical, version: baseVersion } = splitValueSetCanonical(baseDef);
  if (!baseCanonical || isPinExemptCanonical(baseCanonical)) return null;
  const signature = await sharedPinStore.storeSignature(directories);
  const cacheKey = `${signature}\0${baseDef}\0${structureDef.version ?? ''}`;
  let pending = baseProvenanceCache.get(cacheKey);
  if (!pending) {
    pending = (async (): Promise<PackageRef | null> => {
      const manifests = await sharedPinStore.listInstalledManifests(directories);
      const matching = manifests.filter(
        m => !CORE_PACKAGE_PATTERN.test(m.ref.name)
          && m.canonical
          && (baseCanonical === m.canonical || baseCanonical.startsWith(`${m.canonical}/`)),
      );
      const others = manifests.filter(
        m => !CORE_PACKAGE_PATTERN.test(m.ref.name) && !matching.includes(m),
      );
      let fallback: PackageRef | null = null;
      for (const group of [matching, others]) {
        for (const manifest of group) {
          const found = await sharedPinStore.findCanonicalResourceVersion(
            directories, manifest.ref, baseCanonical, { scanWithoutIndex: true },
          );
          if (!found) continue;
          if (baseVersion) {
            if (found === baseVersion) return manifest.ref;
            continue;
          }
          if (structureDef.version && (found === structureDef.version || manifest.ref.version === structureDef.version)) {
            return manifest.ref;
          }
          fallback ??= manifest.ref;
        }
        if (fallback) return fallback;
      }
      return fallback;
    })();
    baseProvenanceCache.set(cacheKey, pending);
  }
  return pending;
}

function createSliceBindingResolutionScope(
  profileSD: StructureDefinition,
  loader: ValueSetLoaderLike | null,
): SliceBindingResolutionScope {
  const fhirVersion: FhirVersionFamily = fhirVersionFamily(profileSD) ?? 'R4';
  const contextCache = new WeakMap<StructureDefinition, Promise<{
    context: CanonicalPinContext | null;
    directories: string[];
  }>>();

  const getContextFor = (sourceProfile: StructureDefinition) => {
    let pending = contextCache.get(sourceProfile);
    if (!pending) {
      pending = (async () => {
        const directProvenance = lookupProfilePackageProvenance(sourceProfile);
        if (!directProvenance) {
          const baseDef = sourceProfile.baseDefinition;
          if (!baseDef) return { context: null, directories: [] };
          const { canonical: baseCanonical } = splitValueSetCanonical(baseDef);
          if (!baseCanonical || isPinExemptCanonical(baseCanonical)) {
            return { context: null, directories: [] };
          }
        }
        const directories = resolveDirectoriesForPinning(sourceProfile, loader);
        const provenance = directProvenance ?? await resolveBaseProfileProvenance(sourceProfile, directories);
        if (!provenance) return { context: null, directories };
        const context = await derivePackagePinContext(directories, provenance);
        return { context, directories };
      })();
      contextCache.set(sourceProfile, pending);
    }
    return pending;
  };

  return {
    fhirVersion,
    async getPinForProfile(valueSetUrl: string, sourceProfile: StructureDefinition): Promise<PinnedCanonicalSource | undefined> {
      const { canonical, version: explicitVersion } = splitValueSetCanonical(valueSetUrl);
      if (!canonical || isPinExemptCanonical(canonical)) return undefined;
      const { context, directories } = await getContextFor(sourceProfile);
      if (!context || directories.length === 0) return undefined;
      if (!explicitVersion) {
        return (await resolvePinnedCanonicalSource(directories, context, canonical, fhirVersion)) ?? undefined;
      }
      for (const pin of context.pinnedPackages) {
        const declaredVersion = await sharedPinStore.findCanonicalResourceVersion(
          directories, pin, canonical, { scanWithoutIndex: true },
        );
        if (declaredVersion === explicitVersion) {
          return { canonical, version: explicitVersion, packageDirName: `${pin.name}#${pin.version}` };
        }
      }
      return undefined;
    },
  };
}

async function loadPinnedSliceValueSetCodes(
  valueSetUrl: string,
  loader: ValueSetLoaderLike,
  sourceProfile: StructureDefinition,
  bindingScope: SliceBindingResolutionScope,
): Promise<string[]> {
  const pin = await bindingScope.getPinForProfile(valueSetUrl, sourceProfile);
  const effectiveUrl = pin ? `${pin.canonical}|${pin.version}` : valueSetUrl;
  const resolved = await withPinnedCanonicalSource(pin, async () =>
    normalizeCodes(await expandSliceValueSetWithLoader(effectiveUrl, loader, bindingScope.fhirVersion, {
      resolveFallbackPin: nestedUrl => bindingScope.getPinForProfile(nestedUrl, sourceProfile),
    })),
  );
  if (resolved.length > 0 || effectiveUrl === valueSetUrl) return resolved;
  return normalizeCodes(await expandSliceValueSetWithLoader(valueSetUrl, loader, bindingScope.fhirVersion, {
    resolveFallbackPin: nestedUrl => bindingScope.getPinForProfile(nestedUrl, sourceProfile),
  }));
}

export interface SliceValueSetExpansionOptions {
  resolveFallbackPin?: (url: string) => Promise<PinnedCanonicalSource | undefined>;
}

interface ExpansionWalkState {
  loader: ValueSetLoaderLike;
  fhirVersion?: FhirVersionFamily;
  preferredMajor?: string;
  memo: Map<string, string[]>;
  budget: { remaining: number };
  resolveFallbackPin?: (url: string) => Promise<PinnedCanonicalSource | undefined>;
}

interface ExpansionContainsNode {
  system?: string;
  code?: string;
  abstract?: boolean;
  inactive?: boolean;
  contains?: ExpansionContainsNode[];
}

export async function expandSliceValueSetWithLoader(
  valueSetUrl: string,
  loader: ValueSetLoaderLike,
  fhirVersion?: FhirVersionFamily,
  options?: SliceValueSetExpansionOptions,
): Promise<string[] | null> {
  if (typeof loader.loadValueSetResource !== 'function') {
    return loader.loadValueSet(valueSetUrl);
  }
  const root = await loader.loadValueSetResource(valueSetUrl, fhirVersion);
  if (!root) {
    return loader.loadValueSet(valueSetUrl);
  }
  const state: ExpansionWalkState = {
    loader,
    fhirVersion,
    preferredMajor: preferredMajorFor(fhirVersion),
    memo: new Map<string, string[]>(),
    budget: { remaining: MAX_SLICE_VALUESET_EXPANSION_NODES },
    resolveFallbackPin: options?.resolveFallbackPin,
  };
  return withParentValueSet(root, () =>
    collectSliceValueSetCodes(root, valueSetUrl, state, new Set<string>(), 0, false),
  );
}

function valueSetVisitIdentity(valueSet: ValueSet, requestedUrl?: string): string | null {
  const base = getNonEmptyString(valueSet.url) ?? (requestedUrl ? splitValueSetCanonical(requestedUrl).canonical : undefined);
  if (!base) return null;
  const version = getNonEmptyString(valueSet.version) ?? (requestedUrl ? splitValueSetCanonical(requestedUrl).version : undefined);
  return version ? `${base}|${version}` : base;
}

async function collectSliceValueSetCodes(
  valueSet: ValueSet,
  requestedUrl: string | undefined,
  state: ExpansionWalkState,
  ancestors: ReadonlySet<string>,
  depth: number,
  excludeInactiveFromParent: boolean,
): Promise<string[]> {
  if (depth >= MAX_SLICE_VALUESET_EXPANSION_DEPTH) {
    logger.warn('[SlicingValidator] ValueSet composition depth limit reached', {
      ...terminologyTargetMetadata(valueSet.url ?? requestedUrl),
      maxDepth: MAX_SLICE_VALUESET_EXPANSION_DEPTH,
    });
    return [];
  }
  const visitKey = valueSetVisitIdentity(valueSet, requestedUrl);
  const bareUrl = getNonEmptyString(valueSet.url);
  if ((visitKey && ancestors.has(visitKey)) || (bareUrl && !valueSet.version && ancestors.has(bareUrl))) {
    logger.warn('[SlicingValidator] ValueSet composition cycle detected', terminologyTargetMetadata(valueSet.url ?? requestedUrl));
    return [];
  }

  const excludeInactive = valueSet.compose?.inactive === false || excludeInactiveFromParent;
  const memoKey = visitKey ? `${visitKey}|${excludeInactive ? '1' : '0'}|${state.preferredMajor ?? ''}` : null;
  if (memoKey && state.memo.has(memoKey)) return state.memo.get(memoKey)!;
  if (state.budget.remaining <= 0) return [];
  state.budget.remaining -= 1;

  const nextAncestors = new Set<string>(ancestors);
  if (visitKey) nextAncestors.add(visitKey);
  if (bareUrl && !valueSet.version) nextAncestors.add(bareUrl);

  const accumulator = new Set<string>();
  for (const code of flattenSliceExpansionContains(valueSet.expansion?.contains, state.preferredMajor, excludeInactive)) {
    accumulator.add(code);
  }

  for (const include of valueSet.compose?.include ?? []) {
    const included = await resolveSliceComposeClause(include, state, nextAncestors, depth, excludeInactive);
    for (const code of included) accumulator.add(code);
  }

  for (const exclude of valueSet.compose?.exclude ?? []) {
    const excluded = await resolveSliceComposeClause(exclude, state, nextAncestors, depth, false);
    applySliceExclusion(accumulator, excluded);
  }

  const output = new Set<string>(accumulator);
  for (const entry of accumulator) {
    const separator = entry.lastIndexOf('|');
    if (separator >= 0) output.add(entry.slice(separator + 1));
  }
  const result = Array.from(output);
  if (memoKey) state.memo.set(memoKey, result);
  return result;
}

function applySliceExclusion(accumulator: Set<string>, excluded: readonly string[]): void {
  const bareExclusions = new Set<string>();
  for (const item of excluded) {
    if (item.includes('|')) {
      accumulator.delete(item);
    } else {
      accumulator.delete(item);
      bareExclusions.add(item);
    }
  }
  if (bareExclusions.size === 0) return;
  for (const candidate of [...accumulator]) {
    const separator = candidate.lastIndexOf('|');
    if (separator >= 0 && bareExclusions.has(candidate.slice(separator + 1))) {
      accumulator.delete(candidate);
    }
  }
}

function flattenSliceExpansionContains(
  contains: NonNullable<ValueSet['expansion']>['contains'] | undefined,
  preferredMajor: string | undefined,
  excludeInactive: boolean,
): string[] {
  const codes: string[] = [];
  if (!Array.isArray(contains)) return codes;
  const visited = new WeakSet<object>();
  const stack: unknown[] = [...contains].reverse();
  while (stack.length > 0) {
    const raw = stack.pop();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || visited.has(raw)) continue;
    visited.add(raw);
    const entry = raw as ExpansionContainsNode;
    if (typeof entry.code === 'string' && entry.code.length > 0 && entry.abstract !== true && !(excludeInactive && entry.inactive === true)) {
      if (typeof entry.system === 'string' && entry.system.length > 0) {
        codes.push(`${entry.system}|${entry.code}`);
        const alternate = v2YesNoAlternateSystem(entry.system, entry.code, preferredMajor);
        if (alternate) codes.push(`${alternate}|${entry.code}`);
      } else {
        codes.push(entry.code);
      }
    }
    if (Array.isArray(entry.contains)) {
      for (let index = entry.contains.length - 1; index >= 0; index -= 1) stack.push(entry.contains[index]);
    }
  }
  return codes;
}

async function loadNestedSliceValueSetResource(
  nestedUrl: string,
  state: ExpansionWalkState,
): Promise<ValueSet | null> {
  if (typeof state.loader.loadValueSetResource !== 'function') return null;
  const direct = await state.loader.loadValueSetResource(nestedUrl, state.fhirVersion);
  if (direct || !state.resolveFallbackPin) return direct;
  const pin = await state.resolveFallbackPin(nestedUrl);
  if (!pin || currentPinnedCanonicalSource()?.canonical === pin.canonical) return direct;
  return withPinnedCanonicalSource(pin, () =>
    state.loader.loadValueSetResource!(`${pin.canonical}|${pin.version}`, state.fhirVersion),
  );
}

async function resolveSliceComposeClause(
  entry: ValueSetComposeInclude | ValueSetComposeExclude,
  state: ExpansionWalkState,
  ancestors: ReadonlySet<string>,
  depth: number,
  excludeInactive: boolean,
): Promise<string[]> {
  const constraints: Set<string>[] = [];
  const [system, pipedVersion] = (entry.system ?? '').split('|');
  const requestedVersion = entry.version ?? (pipedVersion || undefined);
  const hasConcepts = Boolean(entry.concept?.length);
  const hasFilters = 'filter' in entry && Array.isArray(entry.filter) && entry.filter.length > 0;
  const hasValueSets = Boolean(entry.valueSet?.length);
  const needsCodeSystem = Boolean(system)
    && typeof state.loader.loadCodeSystem === 'function'
    && ((!hasConcepts && !hasFilters && !hasValueSets) || hasFilters || (hasConcepts && excludeInactive));
  const loadedCodeSystem = needsCodeSystem
    ? await state.loader.loadCodeSystem!(system, state.preferredMajor, requestedVersion)
    : null;

  if (entry.concept?.length) {
    constraints.push(new Set(
      entry.concept
        .filter(concept => {
          if (!concept.code) return false;
          if (!excludeInactive || !loadedCodeSystem) return true;
          const csConcept = findConceptInCodeSystem(loadedCodeSystem.concept, concept.code);
          return !csConcept || !isConceptInactive(csConcept, loadedCodeSystem);
        })
        .map(concept => (system ? `${system}|${concept.code}` : concept.code)),
    ));
  }

  for (const nestedUrl of entry.valueSet ?? []) {
    const nested = await loadNestedSliceValueSetResource(nestedUrl, state);
    if (nested) {
      const nestedCodes = await withParentValueSet(nested, () =>
        collectSliceValueSetCodes(nested, nestedUrl, state, ancestors, depth + 1, excludeInactive),
      );
      constraints.push(sliceMembershipKeys(nestedCodes));
    } else if (depth + 1 < MAX_SLICE_VALUESET_EXPANSION_DEPTH && !ancestors.has(nestedUrl)) {
      const fallbackCodes = normalizeCodes(await state.loader.loadValueSet(nestedUrl));
      constraints.push(fallbackCodes.length > 0 ? sliceMembershipKeys(fallbackCodes) : new Set());
    } else {
      constraints.push(new Set());
    }
  }

  if (system && !hasConcepts && !hasFilters && !hasValueSets) {
    const extracted = loadedCodeSystem
      ? extractCodesFromCodeSystem(loadedCodeSystem, { excludeInactive })
      : [];
    if (extracted.length > 0) {
      constraints.push(new Set(extracted.map(code => `${system}|${code}`)));
    } else if (system === 'urn:iso:std:iso:3166') {
      constraints.push(new Set(iso3166QualifiedCodes(system)));
    }
  }

  if (system && hasFilters) {
    if (loadedCodeSystem) {
      for (const filter of entry.filter ?? []) {
        const matched = evaluateSliceConceptFilter(loadedCodeSystem, filter, excludeInactive);
        constraints.push(new Set(matched.map(code => `${system}|${code}`)));
      }
    } else {
      constraints.push(new Set());
    }
  }

  const intersection = new Set(constraints[0] ?? []);
  for (const candidate of [...intersection]) {
    if ((system && !candidate.startsWith(`${system}|`))
      || constraints.some(constraint => !constraint.has(candidate))) {
      intersection.delete(candidate);
    }
  }

  return Array.from(new Set([...intersection].flatMap(code => {
    const separator = code.lastIndexOf('|');
    if (separator < 0) return [code];
    const entrySystem = code.slice(0, separator);
    const entryCode = code.slice(separator + 1);
    const alternate = v2YesNoAlternateSystem(entrySystem, entryCode, state.preferredMajor);
    return alternate ? [code, `${alternate}|${entryCode}`] : [code];
  })));
}

function evaluateSliceConceptFilter(
  codeSystem: CodeSystem,
  filter: { property: string; op: string; value: string },
  excludeInactive: boolean,
): string[] {
  const rawCodes = filter.property === 'concept'
    ? applyConceptFilter(codeSystem, filter)
    : canMatchDeclaredPropertyFilter(codeSystem, filter, () => false)
      ? collectDeclaredPropertyFilterCodes(codeSystem, filter)
      : [];
  if (!excludeInactive) return rawCodes;
  return rawCodes.filter(code => {
    const concept = findConceptInCodeSystem(codeSystem.concept, code);
    return !concept || !isConceptInactive(concept, codeSystem);
  });
}

function collectDeclaredPropertyFilterCodes(
  codeSystem: CodeSystem,
  filter: { property: string; op: string; value: string },
): string[] {
  const matched: string[] = [];
  if (!Array.isArray(codeSystem.concept)) return matched;
  const visited = new WeakSet<object>();
  const stack: unknown[] = [...codeSystem.concept].reverse();
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || typeof current !== 'object' || Array.isArray(current) || visited.has(current)) continue;
    visited.add(current);
    const concept = current as CodeSystemConcept;
    if (
      typeof concept.code === 'string'
      && concept.code.length > 0
      && propertyFilterMembership(codeSystem, concept as unknown as Record<string, unknown>, filter, () => false) === true
    ) {
      matched.push(concept.code);
    }
    if (Array.isArray(concept.concept)) {
      for (let index = concept.concept.length - 1; index >= 0; index -= 1) {
        stack.push(concept.concept[index]);
      }
    }
  }
  return matched;
}

function sliceMembershipKeys(codes: readonly string[]): Set<string> {
  const qualified = codes.filter(code => code.includes('|'));
  return new Set(qualified.length > 0 ? qualified : codes);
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
