import type { ValidationIssue } from '@records-fhir/validation-types';
import { AsyncLocalStorage } from 'node:async_hooks';
import { matchesDefinitionInstancePath } from '../core/choice-type-path.js';
import { resolveFhirSegmentElement } from '../core/fhir-primitive-sidecar.js';
import { currentPreparedPackageBasis } from '../core/package-catalog-preparation.js';
import { isPreparedProfileDefinition, PreparedProfileDefinitions, transformedPreparedProfileDefinition } from '../core/prepared-profile-definitions.js';
import type { StructureDefinitionLoader } from '../core/structure-definition-loader.js';
import { fhirVersionFamily, type Binding, type ElementDefinition, type FhirVersionFamily, type SlicingDefinition, type StructureDefinition } from '../core/structure-definition-types.js';
import { createValidationIssue } from '../issues/issue-factory.js';
import { isFullValidationDependencySnapshotActive } from '../validation-dependency-snapshot.js';
import { extractSlicingInfo, type ValueSetLoaderLike } from './slice-info-extractor.js';
import { clearSlicingPreparationScopes, resolvePreparedTypeProfile, withSlicingPreparation, type SliceDefinition, type TypeProfileResolver } from './slice-preparation-scope.js';
import { hasContradictorySliceCardinality } from './slicing-content-rules.js';
import { assessElementSliceMembership } from './slicing-match-policy.js';
import { PreparedSlicingPlanCache } from './slicing-validator.js';

interface Basis { element: ElementDefinition; index: number; identity: string }
interface PreparedBases { elements: ElementDefinition[]; ambiguousBaseIds: ReadonlySet<string> }

/** Element IDs are optional; snapshot order can supply an unambiguous own slicing basis. */
export function prepareProfileBindingSlicingBases(
  profile: StructureDefinition | undefined,
  family: FhirVersionFamily,
): PreparedBases {
  const elements = profile?.snapshot?.element ?? [];
  const empty = { elements, ambiguousBaseIds: new Set<string>() };
  if (!profile || profile.kind !== 'resource' || profile.abstract !== false
    || fhirVersionFamily({ resourceType: profile.resourceType, fhirVersion: profile.fhirVersion }) !== family) return empty;
  const roots = elements.filter(element => element.path === profile.type);
  if (roots.length !== 1 || roots[0].id !== profile.type || roots[0].sliceName !== undefined) return empty;
  const counts = new Map<string, number>();
  for (const element of elements) if (element.id) counts.set(element.id, (counts.get(element.id) ?? 0) + 1);
  if (counts.get(profile.type) !== 1) return empty;
  const groups = new Map<string, Basis[]>();
  for (const basis of collectBases(elements, profile.type, counts)) {
    const group = groups.get(basis.identity) ?? [];
    group.push(basis); groups.set(basis.identity, group);
  }
  const ambiguousBaseIds = new Set<string>();
  let prepared: ElementDefinition[] | undefined;
  for (const [identity, group] of groups) {
    if (group.length !== 1) { ambiguousBaseIds.add(identity); continue; }
    const basis = group[0];
    if (basis.element.id !== undefined || counts.has(identity)
      || !hasDirectDiscriminators(basis.element) || !hasCoherentSlices(basis, elements, counts)) continue;
    prepared ??= elements.slice();
    prepared[basis.index] = { ...basis.element, id: identity };
  }
  return { elements: prepared ?? elements, ambiguousBaseIds };
}

function collectBases(elements: ElementDefinition[], root: string, counts: ReadonlyMap<string, number>): Basis[] {
  const branch: ElementDefinition[] = [];
  const bases: Basis[] = [];
  for (const [index, element] of elements.entries()) {
    while (branch.length && !element.path.startsWith(`${branch.at(-1)!.path}.`)) branch.pop();
    if (element.slicing && element.sliceName === undefined && element.path.startsWith(`${root}.`)) {
      const identity = branchBaseIdentity(branch, element.path, root, counts);
      if (identity) bases.push({ element, index, identity });
    }
    branch.push(element);
  }
  return bases;
}

function branchBaseIdentity(
  branch: ElementDefinition[], path: string, root: string, counts: ReadonlyMap<string, number>,
): string | undefined {
  if (branch[0]?.path !== root || branch[0].id !== root) return undefined;
  let owner: ElementDefinition | undefined;
  for (const parent of branch.slice(1)) {
    const identity = owner ? `${owner.id}${parent.path.slice(owner.path.length)}` : parent.path;
    if (parent.sliceName !== undefined) {
      if (!isOwnSlice(parent, root, counts) || parent.id !== `${identity}:${parent.sliceName}`) return undefined;
      owner = parent;
    } else if (parent.id !== identity || counts.get(identity) !== 1) return undefined;
  }
  return owner ? `${owner.id}${path.slice(owner.path.length)}` : path;
}

function isOwnSlice(element: ElementDefinition, root: string, counts: ReadonlyMap<string, number>): boolean {
  const name = element.sliceName;
  return typeof name === 'string' && name.length > 0 && !/[.:/]/.test(name)
    && typeof element.id === 'string' && counts.get(element.id) === 1
    && element.id.startsWith(`${root}.`) && element.id.endsWith(`:${name}`)
    && element.id.split('.').map(segment => segment.split(':')[0]).join('.') === element.path;
}

function hasDirectDiscriminators(element: ElementDefinition): boolean {
  const discriminators = element.slicing?.discriminator;
  return Array.isArray(discriminators) && discriminators.length > 0 && discriminators.every(discriminator =>
    (discriminator.type === 'value' || discriminator.type === 'pattern')
    && typeof discriminator.path === 'string'
    && /^(?:\$this|[A-Za-z]\w*(?:\.[A-Za-z]\w*)*)$/.test(discriminator.path));
}

function hasCoherentSlices(basis: Basis, elements: ElementDefinition[], counts: ReadonlyMap<string, number>): boolean {
  let found = false;
  for (const element of elements.slice(basis.index + 1)) {
    if (element.path !== basis.element.path && !element.path.startsWith(`${basis.element.path}.`)) break;
    if (element.path !== basis.element.path) continue;
    if (!isOwnSlice(element, basis.element.path.split('.')[0], counts)
      || element.id !== `${basis.identity}:${element.sliceName}`) return false;
    found = true;
  }
  return found;
}

/** Shape cannot distinguish extension-only datatypes or primitive strings; the concrete property can. */
export function choiceBindingSliceMembership(
  slicing: SlicingDefinition,
  definitionPath: string,
  fullPath: string,
  slices: SliceDefinition[],
  sliceName: string,
): 'matched' | 'nonmember' | 'ambiguous' | undefined {
  if (slicing.discriminator?.length !== 1 || slicing.discriminator[0].type !== 'type'
    || slicing.discriminator[0].path !== '$this' || !definitionPath.endsWith('[x]')) return undefined;
  const segments = definitionPath.split('.');
  const base = segments.at(-1)!.slice(0, -3);
  const concrete = fullPath.split('.')[segments.length - 1]?.replace(/\[\d+\]$/, '');
  const types = new Set(slices.flatMap(slice => (slice.type ?? []).map(type => type.code)));
  const selectedType = [...types].find(type => type && concrete === base + type[0].toUpperCase() + type.slice(1));
  if (!selectedType) return undefined;
  const matches = slices.filter(slice => slice.type?.some(type => type.code === selectedType));
  if (matches.length > 1) return 'ambiguous';
  return matches[0]?.sliceName === sliceName ? 'matched' : 'nonmember';
}

type FhirVersion = 'R4' | 'R5' | 'R6';
export interface SelectedProfileBinding { binding: Binding | undefined; issues: ValidationIssue[] }
type Membership = 'matched' | 'nonmember' | 'unknown' | 'ambiguous';
interface BindingSelectionContext {
  profile?: StructureDefinition;
  rootResource?: unknown;
  basePath: string;
  value: unknown;
  fhirVersion: FhirVersion;
  loader: StructureDefinitionLoader;
  valueSetLoader?: ValueSetLoaderLike | null;
}

type BindingDefinitions = ReturnType<typeof prepareBindingDefinitions>;
interface BindingPathMatches { candidates: ElementDefinition[]; duplicateBindings: ElementDefinition[] }
interface LoaderBindingCache {
  scope?: object;
  plans: PreparedSlicingPlanCache;
  definitions: PreparedProfileDefinitions;
  typeProfileResolver: TypeProfileResolver;
}
const MAX_SELECTOR_PROFILE_LOADS = 64;
const invocationDefinitions = new AsyncLocalStorage<WeakMap<StructureDefinition, Map<FhirVersion, BindingDefinitions>>>();
const loaderCaches = new WeakMap<StructureDefinitionLoader, LoaderBindingCache>();

function getLoaderBindingCache(loader: StructureDefinitionLoader): LoaderBindingCache {
  let cache = loaderCaches.get(loader);
  const currentScope = loader.getDependencyCaptureScope?.();
  if (!cache) {
    cache = {
      scope: currentScope,
      plans: new PreparedSlicingPlanCache(),
      definitions: new PreparedProfileDefinitions(),
      typeProfileResolver: (url, fhirVersion = 'R4', referencingProfile) =>
        loader.loadReferencedProfile(url, referencingProfile, fhirVersion),
    };
    loaderCaches.set(loader, cache);
    return cache;
  }
  if (cache.scope !== currentScope) {
    cache.plans.clear();
    cache.definitions.clear();
    clearSlicingPreparationScopes(cache.typeProfileResolver);
    cache.scope = currentScope;
  }
  return cache;
}

/** Only definition indexes are shared; resolved dependencies and occurrence proofs remain selector-local. */
export function withProfileBindingPreparation<T>(validate: () => Promise<T>): Promise<T> {
  return invocationDefinitions.run(new WeakMap(), () => withSlicingPreparation(validate));
}

/** Prepared definitions are invocation-local; occurrence membership is never cached by an indexless path. */
export function createProfileBindingSelector(context: BindingSelectionContext) {
  let prepared: ReturnType<typeof prepareProfileBindingSelector> | undefined;
  return (baseBinding: Binding | undefined, fullPath: string): Promise<SelectedProfileBinding> => {
    prepared ??= prepareProfileBindingSelector(context);
    return prepared(baseBinding, fullPath);
  };
}

function prepareBindingDefinitions(context: BindingSelectionContext) {
  const preparedBases = prepareProfileBindingSlicingBases(context.profile, context.fhirVersion);
  const elements = preparedBases.elements;
  let preparedProfile = context.profile && elements !== context.profile.snapshot?.element
    ? { ...context.profile, snapshot: { ...context.profile.snapshot, element: elements } } : context.profile;
  if (preparedProfile && !isPreparedProfileDefinition(preparedProfile)
    && (isFullValidationDependencySnapshotActive() || currentPreparedPackageBasis())) {
    const loaderCache = getLoaderBindingCache(context.loader);
    preparedProfile = context.profile && isPreparedProfileDefinition(context.profile)
      ? transformedPreparedProfileDefinition(context.profile, preparedProfile)
      : loaderCache.definitions.prepare(preparedProfile);
  }
  const duplicateIds = new Set<string>();
  const byId = new Map<string, ElementDefinition>();
  for (const element of elements) {
    if (!element.id) continue;
    if (byId.has(element.id)) duplicateIds.add(element.id);
    byId.set(element.id, element);
  }
  const bindings = elements.filter(element => element.binding && element.id
    && (element.id.includes(':') || duplicateIds.has(element.id)));
  return { preparedBases, elements, preparedProfile, duplicateIds, byId, bindings,
    matchesByPath: new Map<string, BindingPathMatches>(),
    siblingsByPath: new Map<string, ElementDefinition[]>() };
}

function matchingBindings(definitions: BindingDefinitions, fullPath: string): BindingPathMatches {
  const path = fullPath.replace(/\[\d+\]/g, '');
  const cached = definitions.matchesByPath.get(path);
  if (cached) return cached;
  const matches: BindingPathMatches = { candidates: [], duplicateBindings: [] };
  for (const element of definitions.bindings) {
    const sliced = element.id?.includes(':');
    const duplicate = element.id && definitions.duplicateIds.has(element.id);
    if ((!sliced && !duplicate) || !matchesDefinitionInstancePath(element.path, path, definitions.elements)) continue;
    if (sliced) matches.candidates.push(element);
    if (duplicate) matches.duplicateBindings.push(element);
  }
  // Bound untrusted path cardinality without retaining occurrence values or membership proofs.
  if (definitions.matchesByPath.size < 1024) definitions.matchesByPath.set(path, matches);
  return matches;
}

function bindingDefinitions(context: BindingSelectionContext): BindingDefinitions {
  const scope = invocationDefinitions.getStore();
  if (!scope || !context.profile) return prepareBindingDefinitions(context);
  let byVersion = scope.get(context.profile);
  if (!byVersion) { byVersion = new Map(); scope.set(context.profile, byVersion); }
  let definitions = byVersion.get(context.fhirVersion);
  if (!definitions) { definitions = prepareBindingDefinitions(context); byVersion.set(context.fhirVersion, definitions); }
  return definitions;
}

function createSelectorProfileLoader(
  loaderCache: LoaderBindingCache,
  context: BindingSelectionContext,
): (url: string) => Promise<StructureDefinition | null> {
  const profileLoads = new Map<string, Promise<StructureDefinition | null>>();
  return (url: string): Promise<StructureDefinition | null> => {
    const cached = profileLoads.get(url);
    if (cached) {
      profileLoads.delete(url);
      profileLoads.set(url, cached);
      return cached;
    }
    const pending = resolvePreparedTypeProfile(
      loaderCache.typeProfileResolver,
      loaderCache.definitions,
      url,
      context.fhirVersion,
      context.profile,
    ).then(
      profile => {
        if (!profile) {
          if (profileLoads.get(url) === pending) profileLoads.delete(url);
          return null;
        }
        if (!isPreparedProfileDefinition(profile)
          && (isFullValidationDependencySnapshotActive() || currentPreparedPackageBasis())) {
          return loaderCache.definitions.prepare(profile);
        }
        return profile;
      },
      error => {
        if (profileLoads.get(url) === pending) profileLoads.delete(url);
        throw error;
      },
    );
    if (profileLoads.size >= MAX_SELECTOR_PROFILE_LOADS) {
      const oldest = profileLoads.keys().next().value;
      if (oldest !== undefined) profileLoads.delete(oldest);
    }
    profileLoads.set(url, pending);
    return pending;
  };
}

function prepareProfileBindingSelector(context: BindingSelectionContext) {
  const definitions = bindingDefinitions(context);
  const { preparedBases, elements, preparedProfile, duplicateIds, byId, siblingsByPath } = definitions;
  if (!definitions.bindings.length) {
    return async (binding: Binding | undefined): Promise<SelectedProfileBinding> => ({ binding, issues: [] });
  }
  const loaderCache = getLoaderBindingCache(context.loader);
  const groups = new Map<string, ReturnType<typeof extractSlicingInfo>>();
  const loadProfile = createSelectorProfileLoader(loaderCache, context);
  const prepare = (base: ElementDefinition) => {
    let pending = groups.get(base.id!);
    if (!pending) {
      pending = preparedProfile
        ? loaderCache.plans.extract(
          extractSlicingInfo,
          [base.path, preparedProfile, loadProfile, context.valueSetLoader ?? null, base.id],
          context.fhirVersion,
        )
        : Promise.resolve(null);
      groups.set(base.id!, pending);
    }
    return pending;
  };
  const membership = async (id: string, fullPath: string): Promise<Membership> => {
    const slice = byId.get(id); const baseId = slicingBaseId(id); const base = byId.get(baseId);
    if (preparedBases.ambiguousBaseIds.has(baseId) || duplicateIds.has(id) || duplicateIds.has(baseId) || !slice?.sliceName || !base?.slicing?.discriminator?.length) return 'unknown';
    const node = instanceNode(context, slice.path, fullPath);
    if (node === undefined) return 'unknown';
    const info = await prepare(base);
    if (!info || info.slicing.discriminator?.length !== base.slicing.discriminator.length) return 'unknown';
    const siblingKey = JSON.stringify([baseId, slice.path]);
    let siblings = siblingsByPath.get(siblingKey);
    if (!siblings) {
      siblings = elements.filter(element => element.path === slice.path && element.sliceName
        && element.id && slicingBaseId(element.id) === baseId);
      siblingsByPath.set(siblingKey, siblings);
    }
    const names = new Set(siblings.map(element => element.sliceName));
    const prepared = info.slices.filter(candidate => names.has(candidate.sliceName));
    if (prepared.length !== siblings.length || new Set(prepared.map(candidate => candidate.sliceName)).size !== prepared.length) return 'unknown';
    const choice = choiceBindingSliceMembership(info.slicing, slice.path, fullPath, prepared, slice.sliceName);
    if (choice) return choice;
    const proof = assessElementSliceMembership(node, prepared, info.slicing, null);
    if (proof.state === 'ambiguous') return 'ambiguous';
    if (proof.unknownSlices.length || proof.state === 'unknown') return 'unknown';
    return proof.state === 'matched' && proof.matchedSlices.some(candidate => candidate.sliceName === slice.sliceName)
      ? 'matched' : 'nonmember';
  };
  return async (baseBinding: Binding | undefined, fullPath: string): Promise<SelectedProfileBinding> => {
    const { candidates, duplicateBindings } = matchingBindings(definitions, fullPath);
    if (!candidates.length && !duplicateBindings.length) return { binding: baseBinding, issues: [] };
    const selected: ElementDefinition[] = [];
    const unresolved: { id: string; state: Membership; element?: ElementDefinition; structuralFault?: boolean }[] = duplicateBindings.map(element => ({
      id: element.id!, state: 'unknown', element, structuralFault: true,
    }));
    for (const candidate of candidates) {
      const chain = duplicateIds.has(candidate.id!) ? [] : sliceAncestors(candidate.id!, byId);
      if (!chain.length) { unresolved.push({ id: candidate.id!, state: 'unknown', element: candidate, structuralFault: true }); continue; }
      let state: Membership = 'matched';
      let structuralFault = false;
      for (const id of chain) {
        const baseId = slicingBaseId(id);
        if (preparedBases.ambiguousBaseIds.has(baseId) || duplicateIds.has(id) || duplicateIds.has(baseId)) {
          state = 'unknown';
          structuralFault = true;
          break;
        }
        state = await membership(id, fullPath);
        if (state !== 'matched') break;
      }
      if (state === 'matched' && chain.some(id => hasContradictorySliceCardinality(byId.get(id)))) {
        state = 'unknown';
        structuralFault = true;
      }
      if (state === 'matched') selected.push(candidate);
      else if (state !== 'nonmember') unresolved.push({ id: candidate.id!, state, element: candidate, structuralFault });
    }
    const deepest = selected.filter(candidate => !selected.some(other => other !== candidate
      && isDescendantBinding(other.id!, candidate.id!)));
    const resolvedBinding = computeEffectiveBinding(baseBinding, selected, deepest[0]);
    const hasStructuralFault = unresolved.some(entry => entry.structuralFault);
    const conflictingDeepest = deepest.length > 1 && !deepestAgreeOnBinding(baseBinding, selected, deepest);
    const unresolvedChangesBinding = unresolved.some(entry => !bindingMergePreserves(resolvedBinding, entry.element?.binding));
    if (hasStructuralFault || conflictingDeepest || unresolvedChangesBinding) return { binding: undefined, issues: [createValidationIssue({
      code: 'terminology-binding-unverified', path: fullPath, resourceType: fullPath.split('.')[0], profile: context.profile?.url,
      customMessage: 'The effective binding could not be selected because slice membership is unverified or ambiguous.',
      severityOverride: 'information', details: { validationComplete: false, validationStatus: 'incomplete',
        reason: 'binding-slice-membership-unverified', candidateElementIds: candidates.map(candidate => candidate.id),
        unresolvedSlices: unresolved.map(({ id, state }) => ({ id, state })),
        conflictingElementIds: deepest.length > 1 ? deepest.map(candidate => candidate.id) : [] },
    })] };
    return { binding: resolvedBinding, issues: [] };
  };
}

function slicingBaseId(sliceId: string): string {
  const segmentStart = sliceId.lastIndexOf('.') + 1;
  const slash = sliceId.lastIndexOf('/');
  return slash >= segmentStart ? sliceId.slice(0, slash) : sliceId.slice(0, sliceId.lastIndexOf(':'));
}
function sliceAncestors(id: string, definitions: Map<string, ElementDefinition>): string[] {
  const chain: string[] = []; const segments = id.split('.');
  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index]; const colon = segment.indexOf(':');
    if (colon < 0) continue;
    const prefix = [...segments.slice(0, index), segment.slice(0, colon)].join('.');
    const labels = segment.slice(colon + 1).split('/');
    for (let end = 1; end <= labels.length; end++) {
      const sliceId = `${prefix}:${labels.slice(0, end).join('/')}`;
      if (!definitions.get(sliceId)?.sliceName) return [];
      chain.push(sliceId);
    }
  }
  return chain;
}
function isDescendantBinding(child: string, parent: string): boolean {
  const childSegments = child.split('.'); const parentSegments = parent.split('.');
  return child !== parent && childSegments.length === parentSegments.length && childSegments.every((segment, index) =>
    segment === parentSegments[index] || segment.startsWith(`${parentSegments[index]}/`)
      || (!parentSegments[index].includes(':') && segment.startsWith(`${parentSegments[index]}:`)));
}
function instanceNode(context: BindingSelectionContext, definitionPath: string, fullPath: string): unknown {
  const segments = fullPath.split('.').slice(0, definitionPath.split('.').length);
  const occurrencePath = segments.join('.');
  if (context.rootResource !== undefined) return traverse(context.rootResource, segments.slice(1));
  if (occurrencePath === context.basePath) return context.value;
  if (!occurrencePath.startsWith(`${context.basePath}.`)) return undefined;
  return traverse(context.value, occurrencePath.slice(context.basePath.length + 1).split('.'));
}
function traverse(root: unknown, segments: string[]): unknown {
  let current = root;
  for (const segment of segments) {
    const indexed = /^(.*)\[(\d+)\]$/.exec(segment);
    current = resolveFhirSegmentElement(current, indexed?.[1] ?? segment);
    if (indexed) current = Array.isArray(current) ? current[Number(indexed[2])] : undefined;
    if (current === undefined || Array.isArray(current)) return undefined;
  }
  return current;
}
function computeEffectiveBinding(baseBinding: Binding | undefined, selected: ElementDefinition[], target?: ElementDefinition): Binding | undefined {
  let binding = baseBinding;
  if (!target) return binding;
  const chain = selected.filter(element => element === target || isDescendantBinding(target.id!, element.id!))
    .sort((first, second) => first.id!.split(/[/:]/).length - second.id!.split(/[/:]/).length);
  for (const element of chain) {
    if (element.binding) binding = { ...binding, ...element.binding };
  }
  return binding;
}
function deepestAgreeOnBinding(baseBinding: Binding | undefined, selected: ElementDefinition[], deepest: ElementDefinition[]): boolean {
  const firstKey = effectiveBindingKey(computeEffectiveBinding(baseBinding, selected, deepest[0]));
  return deepest.slice(1).every(candidate => effectiveBindingKey(computeEffectiveBinding(baseBinding, selected, candidate)) === firstKey);
}
function bindingMergePreserves(effective: Binding | undefined, candidate: Binding | undefined): boolean {
  if (!candidate) return true;
  if (!effective) return false;
  return effectiveBindingKey({ ...effective, ...candidate }) === effectiveBindingKey(effective);
}
const NON_SEMANTIC_BINDING_EXTENSIONS = new Set([
  'http://hl7.org/fhir/StructureDefinition/elementdefinition-bindingName',
  'http://hl7.org/fhir/StructureDefinition/elementdefinition-isCommonBinding',
]);
function effectiveBindingKey(binding: Binding | undefined): string {
  if (!binding) return '';
  const extensions = binding.extension?.filter(ext => typeof ext?.url !== 'string' || !NON_SEMANTIC_BINDING_EXTENSIONS.has(ext.url));
  return JSON.stringify([binding.strength, binding.valueSet ?? null, binding.additional ?? null, extensions?.length ? extensions : null]);
}
