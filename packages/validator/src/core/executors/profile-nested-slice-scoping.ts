import { buildFunctionPathPredicate, enclosingSlices, extractFixed, extractPattern, findNestedSliceContext, hasFunctionPathSegments, valueContainsPattern } from './profile-nested-slice-function-paths.js';
import { getPrimitiveSidecar, resolveFhirSegmentElement, resolveFhirSegmentValue } from '../fhir-primitive-sidecar.js';
import type { ElementDefinition, StructureDefinition } from '../structure-definition-types.js';
import { codingMatchesBindingCodes } from '../../validators/fhirpath-expression-fixer.js';
import { normalizeCodes } from '../../validators/slice-info-input.js';
import { typeCodeMatchesValue } from '../../validators/slice-type-discriminator.js';
import { inferType } from '../../validators/slice-utils.js';

export type NestedSliceBindings = ReadonlyMap<string, Set<string>>;

/** Prepare required binding codes for the current evaluation and terminology context. */
export async function prepareNestedSliceBindings(
  structureDef: StructureDefinition,
  loadCodes: (valueSet: string) => Promise<string[] | null>,
): Promise<NestedSliceBindings> {
  const codes = new Map<string, Set<string>>();
  for (const valueSet of enclosingBindingValueSets(structureDef.snapshot?.element ?? [])) {
    try {
      const loaded = normalizeCodes(await loadCodes(valueSet));
      if (loaded.length > 0) codes.set(valueSet, new Set(loaded));
    } catch {
      // A value set that cannot be expanded leaves the slice undecided.
    }
  }
  return codes;
}

/**
 * Membership by binding, or null when no loaded binding decides it. The
 * reference validator reads the binding from the first element along the
 * discriminator path that is not itself sliced (FR Core's qualification
 * slices from the first reslice of their coding), and its memberOf() decides
 * a single value only: an item with two codings there is in no such slice.
 */
export function bindingDiscriminatorPredicate(
  bindings: NestedSliceBindings | undefined,
  constraintElements: ElementDefinition[],
  readValue: (item: unknown) => unknown,
): ((item: unknown) => boolean) | null {
  const valueSet = requiredValueSet(constraintElements.find(element => !element.slicing));
  const codes = valueSet ? bindings?.get(valueSet) : undefined;
  if (!codes) return null;
  return item => {
    const values = [readValue(item) ?? []].flat();
    return values.length === 1 && codingMatchesBindingCodes(values[0], codes);
  };
}

/** Required bindings on the discriminator elements of slices that enclose further slicing. */
function enclosingBindingValueSets(elements: ElementDefinition[]): Set<string> {
  const byId = new Map(elements.map(element => [element.id, element]));
  const slicingIds = elements.filter(element => element.slicing).map(element => element.id ?? '');
  const valueSets = new Set<string>();
  for (const slice of elements) {
    if (!slice.sliceName || !slice.id || !slicingIds.some(id => id.startsWith(`${slice.id}.`))) continue;
    const baseId = slice.id.slice(0, slice.id.lastIndexOf(':'));
    for (const { type, path } of byId.get(baseId)?.slicing?.discriminator ?? []) {
      if (type !== 'value' && type !== 'pattern') continue;
      const target = !path || path === '$this' ? undefined : withoutSliceNames(`${slice.id}.${path}`);
      const constraint = target === undefined
        ? slice
        : elements.find(element => element.id?.startsWith(`${slice.id}.`) && !element.slicing && withoutSliceNames(element.id) === target);
      const valueSet = constraint && !fixesValue(constraint) ? requiredValueSet(constraint) : undefined;
      if (valueSet) valueSets.add(valueSet);
    }
  }
  return valueSets;
}

function withoutSliceNames(id: string): string {
  return id.split('.').map(segment => segment.split(':')[0]).join('.');
}

function requiredValueSet(element: ElementDefinition | undefined): string | undefined {
  return element?.binding?.strength === 'required' ? element.binding.valueSet : undefined;
}

function fixesValue(element: ElementDefinition): boolean {
  return Object.keys(element).some(key => key.startsWith('fixed') || key.startsWith('pattern'));
}

type DiscriminatorPredicateBuilder = (
  discriminator: { type?: string; path?: string },
  parentSlice: ElementDefinition,
  structureDef: StructureDefinition,
) => ((item: unknown) => boolean) | null;

/**
 * An item that also satisfies a sibling reslice's discriminator predicates
 * cannot be attributed to this slice — the discriminator does not separate
 * the reslices (BALP otherId/subject-id vs otherId/npi all fix the same
 * extension url). Validating such an item's nested content against an
 * arbitrarily chosen reslice fabricates pattern mismatches; the ambiguity
 * itself is reported as profile-slice-ambiguous-match by the slicing
 * validator, so the misattributed content run must stay silent.
 */
export function excludeAmbiguousResliceItems(
  matchedItems: unknown[],
  parentSlice: ElementDefinition,
  parentSlicingBase: ElementDefinition,
  structureDef: StructureDefinition,
  buildPredicate: DiscriminatorPredicateBuilder,
): unknown[] {
  const sliceName = parentSlice.sliceName;
  if (matchedItems.length === 0 || !sliceName?.includes('/')) return matchedItems;

  const siblingPredicateSets = findSiblingReslices(parentSlice, structureDef)
    .map(sibling => (parentSlicingBase.slicing?.discriminator ?? []).map(discriminator =>
      buildPredicate(discriminator, sibling, structureDef),
    ))
    .filter((siblingPredicates): siblingPredicates is Array<(item: unknown) => boolean> =>
      siblingPredicates.every(predicate => predicate !== null),
    );
  if (siblingPredicateSets.length === 0) return matchedItems;

  return matchedItems.filter(item =>
    !siblingPredicateSets.some(siblingPredicates =>
      siblingPredicates.every(predicate => predicate(item)),
    ),
  );
}

function findSiblingReslices(
  parentSlice: ElementDefinition,
  structureDef: StructureDefinition,
): ElementDefinition[] {
  const sliceName = parentSlice.sliceName!;
  const scopePrefix = parentSlice.id?.slice(0, parentSlice.id.lastIndexOf(':'));
  const resliceBase = `${sliceName.split('/')[0]}/`;
  return (structureDef.snapshot?.element ?? []).filter(element =>
    element.path === parentSlice.path &&
    element.id !== parentSlice.id &&
    typeof element.id === 'string' &&
    element.id.slice(0, element.id.lastIndexOf(':')) === scopePrefix &&
    typeof element.sliceName === 'string' &&
    element.sliceName !== sliceName &&
    element.sliceName.startsWith(resliceBase),
  );
}

type ElementDef = { id?: string; path?: string };

export function resolveNestedSliceParentItems(
  resource: unknown,
  elementDef: ElementDef,
  structureDef: StructureDefinition,
  getValueAtPath: (resource: unknown, path: string) => unknown,
  bindings?: NestedSliceBindings,
  recordedSliceMatches?: ReadonlyMap<string, readonly unknown[]>,
): unknown[] | null {
  const context = findNestedSliceContext(elementDef, structureDef);
  if (!context) return null;

  // Every slice on the way scopes the items, not only the innermost: KBV's
  // Mutterpass fixes the display of component:SystolicBP's coding, and the
  // diastolic component's display must not be held to it.
  // Where the innermost slice cannot tell its items apart, the outer ones
  // still narrow the parents down before the child patterns do.
  let items: unknown[] = [];
  let itemsPath = '';
  let outerScoped = false;
  let innermostScoped = true;
  for (const slice of enclosingSlices(elementDef, structureDef, context.sliceElement)) {
    // Reuse authoritative parent slice membership computed by SlicingValidator
    // so profile/resolve()/exists/complex discriminators do not fall back to
    // scoping all sibling items.
    const recorded = slice.id ? recordedSliceMatches?.get(slice.id) : undefined;
    if (recorded !== undefined) {
      items = [...recorded];
      itemsPath = slice.path!;
      if (slice === context.sliceElement) innermostScoped = true;
      else outerScoped = true;
      if (items.length === 0) return [];
      continue;
    }
    items = itemsPath
      ? resolveRelativeParentItems(items, itemsPath, `${slice.path}.$item`)
      : slicedElementNodes(resource, slice.path!, getValueAtPath);
    itemsPath = slice.path!;
    if (items.length === 0) return [];
    const scoped = scopeItemsToSlice(items, slice, structureDef, bindings);
    if (slice === context.sliceElement) innermostScoped = scoped !== null;
    else outerScoped ||= scoped !== null;
    items = scoped ?? items;
  }
  if (!innermostScoped && !outerScoped) return null;

  const parents = resolveRelativeParentItems(items, itemsPath, elementDef.path!);
  return innermostScoped ? parents : scopeItemsToNestedChildPatterns(parents, elementDef, structureDef) ?? parents;
}

export function scopeParentItemsToNestedSlice(
  parentItems: unknown[],
  elementDef: ElementDef,
  structureDef: StructureDefinition,
  bindings?: NestedSliceBindings,
): unknown[] | null {
  const context = findNestedSliceContext(elementDef, structureDef);
  if (!context) return null;

  return scopeItemsToSlice(parentItems, context.sliceElement, structureDef, bindings)
    ?? scopeItemsToNestedChildPatterns(parentItems, elementDef, structureDef);
}

function scopeItemsToSlice(
  parentItems: unknown[],
  parentSlice: ElementDefinition,
  structureDef: StructureDefinition,
  bindings?: NestedSliceBindings,
): unknown[] | null {
  if (!parentSlice?.id || !parentSlice.sliceName || !parentSlice.path) return null;

  const parentSlicingBase = structureDef.snapshot?.element?.find(
    e => e.path === parentSlice.path && e.slicing,
  );
  if (!parentSlicingBase?.slicing?.discriminator?.length) return null;

  const predicates = parentSlicingBase.slicing.discriminator.map(discriminator =>
    buildDiscriminatorPredicate(discriminator, parentSlice, structureDef, bindings),
  );
  if (predicates.some(predicate => predicate === null)) return null;

  const matchedItems = parentItems.filter(item =>
    predicates.every(predicate => predicate !== null && predicate(item)),
  );
  return excludeAmbiguousResliceItems(
    matchedItems,
    parentSlice,
    parentSlicingBase,
    structureDef,
    (discriminator, sibling, profile) => buildDiscriminatorPredicate(discriminator, sibling, profile, bindings),
  );
}

function buildDiscriminatorPredicate(
  discriminator: { type?: string; path?: string },
  parentSlice: ElementDefinition,
  structureDef: StructureDefinition,
  bindings?: NestedSliceBindings,
): ((item: unknown) => boolean) | null {
  const discriminatorPath = normalizeThisPath(discriminator.path ?? '');

  if (discriminator.type === 'type') {
    // Choice slices (value[x]:valueCodeableConcept) are told apart by the
    // slice's declared type; without this, every sibling-typed value leaks
    // into the slice scope and its nested minimums misfire.
    const typeCodes = discriminatorPath === ''
      ? (parentSlice.type ?? [])
        .map(typeSpec => typeSpec.code)
        .filter((code): code is string => typeof code === 'string' && code.length > 0)
      // A pathed type discriminator (e.g. Bundle.entry sliced on `resource`)
      // reads its type constraint from the slice's child element.
      : findDiscriminatorConstraints(parentSlice, discriminatorPath, structureDef)
        .flatMap(constraintElement => constraintElement.type ?? [])
        .map(typeSpec => typeSpec.code)
        .filter((code): code is string => typeof code === 'string' && code.length > 0);
    if (typeCodes.length === 0) return null;
    return item => coerceToArray(getPathValue(item, discriminatorPath)).some(discriminatorValue =>
      typeCodes.some(code => typeCodeMatchesValue(code, inferType(discriminatorValue), discriminatorValue)),
    );
  }

  if (discriminator.type !== 'value' && discriminator.type !== 'pattern') return null;

  if (hasFunctionPathSegments(discriminatorPath)) {
    return buildFunctionPathPredicate(discriminator.type, discriminatorPath, parentSlice, structureDef);
  }

  const constraintElements = findDiscriminatorConstraints(
    parentSlice,
    discriminatorPath,
    structureDef,
  );
  const candidates = constraintElements.length > 0 ? constraintElements : [parentSlice];
  // A discriminator path crossing a resliced repeat yields one constraint per
  // sub-slice; any of them identifies membership in the parent slice.
  const expectedValues = candidates
    .map(constraintElement => discriminator.type === 'pattern'
      ? extractPattern(constraintElement) ?? extractFixed(constraintElement)
      : extractFixed(constraintElement) ?? extractPattern(constraintElement))
    .filter(expected => expected !== undefined);
  if (expectedValues.length === 0) {
    const byBinding = bindingDiscriminatorPredicate(bindings, candidates, item => getPathValue(item, discriminatorPath));
    if (byBinding) return byBinding;
    const inferredUrl = inferExtensionUrlFromSliceType(parentSlice, discriminatorPath);
    if (inferredUrl === undefined) return null;
    expectedValues.push(inferredUrl);
  }
  return item => expectedValues.some(expected => valueContainsPattern(
    getPathValue(item, discriminatorPath),
    expected,
    new WeakMap<object, WeakSet<object>>(),
  ));
}

function findDiscriminatorConstraints(
  parentSlice: ElementDefinition,
  discriminatorPath: string,
  structureDef: StructureDefinition,
): ElementDefinition[] {
  const expectedId = `${parentSlice.id}.${discriminatorPath}`;
  const normalizedExpectedId = stripSliceLabels(expectedId);
  return (structureDef.snapshot?.element ?? []).filter(element => {
    if (typeof element.id !== 'string' || !element.id.startsWith(`${parentSlice.id}.`)) return false;
    return stripSliceLabels(element.id) === normalizedExpectedId;
  });
}

function stripSliceLabels(path: string): string {
  return path
    .split('.')
    .map(segment => segment.split(':')[0])
    .join('.');
}

function resolveRelativeParentItems(
  rootItems: unknown[],
  rootPath: string,
  slicedPath: string,
): unknown[] {
  const rootParts = rootPath.split('.');
  const slicedParts = slicedPath.split('.');
  const relativeParentParts = slicedParts.slice(rootParts.length, -1);
  if (relativeParentParts.length === 0) return rootItems;

  let currentItems = rootItems;
  for (const part of relativeParentParts) {
    const nextItems: unknown[] = [];
    for (const item of currentItems) {
      const next = getTraversalSegmentValue(item, part, true);
      if (Array.isArray(next)) {
        nextItems.push(...next.filter(value => value !== undefined && value !== null));
      } else if (next !== undefined && next !== null) {
        nextItems.push(next);
      }
    }
    currentItems = nextItems;
    if (currentItems.length === 0) return [];
  }

  return currentItems;
}

function scopeItemsToNestedChildPatterns(
  parentItems: unknown[],
  elementDef: ElementDef,
  structureDef: StructureDefinition,
): unknown[] | null {
  if (!elementDef.id || !elementDef.path) return null;

  const leafKey = elementDef.path.split('.').pop();
  if (!leafKey) return null;

  const childPatterns = (structureDef.snapshot?.element ?? [])
    .filter(element =>
      element.path === elementDef.path &&
      Boolean(element.sliceName) &&
      typeof element.id === 'string' &&
      element.id.startsWith(`${elementDef.id}:`)
    )
    .map(element => extractPattern(element) ?? extractFixed(element))
    .filter(pattern => pattern !== undefined);
  if (childPatterns.length === 0) return null;

  const scoped = parentItems.filter(parentItem => {
    const childValues = coerceToArray(getPathValue(parentItem, leafKey));
    return childValues.some(childValue =>
      childPatterns.some(pattern => valueContainsPattern(
        childValue,
        pattern,
        new WeakMap<object, WeakSet<object>>(),
      )),
    );
  });

  return scoped.length > 0 ? scoped : null;
}

function normalizeThisPath(path: string): string {
  if (!path || path === '$this') return '';
  return path.startsWith('$this.') ? path.slice('$this.'.length) : path;
}

function getPathValue(value: unknown, path: string): unknown {
  if (!path || path === '$this') return value;
  return resolvePathParts(value, path.split('.'), 0, new WeakSet<object>());
}

function resolvePathParts(
  current: unknown,
  parts: string[],
  index: number,
  visitedArrays: WeakSet<object>,
): unknown {
  if (current == null) return undefined;
  if (index >= parts.length) return current;
  if (Array.isArray(current)) {
    if (visitedArrays.has(current)) return undefined;
    visitedArrays.add(current);
    const resolvedValues: unknown[] = [];
    for (const item of current) {
      const resolved = resolvePathParts(item, parts, index, visitedArrays);
      if (Array.isArray(resolved)) {
        resolvedValues.push(...resolved);
      } else if (resolved !== undefined) {
        resolvedValues.push(resolved);
      }
    }
    visitedArrays.delete(current);
    if (resolvedValues.length === 0) return undefined;
    return resolvedValues.length === 1 ? resolvedValues[0] : resolvedValues;
  }
  return resolvePathParts(
    resolveFhirSegmentValue(current, parts[index]),
    parts,
    index + 1,
    visitedArrays,
  );
}

/** A slice of primitives is read as their element nodes, whose extensions live in the sidecar. */
function slicedElementNodes(
  resource: unknown,
  path: string,
  getValueAtPath: (resource: unknown, path: string) => unknown,
): unknown[] {
  const values = coerceToArray(getValueAtPath(resource, path));
  if (!values.some(isPrimitiveValue)) return values;
  const segments = path.split('.').slice(1);
  let containers: unknown[] = [resource];
  for (const segment of segments.slice(0, -1)) {
    containers = containers.flatMap(container => coerceToArray(resolveFhirSegmentValue(container, segment)));
  }
  const leaf = segments[segments.length - 1];
  return leaf ? containers.flatMap(container => coerceToArray(resolveFhirSegmentElement(container, leaf))) : values;
}

function getTraversalSegmentValue(
  value: unknown,
  segment: string,
  hasRemainingPath: boolean,
): unknown {
  if (value == null) return undefined;
  if (
    hasRemainingPath &&
    isObjectRecord(value) &&
    isPrimitiveValueOrPrimitiveArray(value[segment])
  ) {
    const sidecar = getPrimitiveSidecar(value, segment);
    if (sidecar !== undefined) return sidecar;
  }
  return resolveFhirSegmentValue(value, segment);
}

function inferExtensionUrlFromSliceType(
  parentSlice: ElementDefinition,
  discriminatorPath: string,
): string | undefined {
  if (discriminatorPath !== 'url') return undefined;
  const extensionType = parentSlice.type?.find(typeSpec =>
    typeSpec.code === 'Extension' &&
    Array.isArray(typeSpec.profile) &&
    typeSpec.profile.length > 0,
  );
  return extensionType?.profile?.[0]?.split('|')[0];
}

function isPrimitiveValue(value: unknown): boolean {
  return value === null ||
    ['string', 'number', 'boolean'].includes(typeof value);
}

function isPrimitiveValueOrPrimitiveArray(value: unknown): boolean {
  return Array.isArray(value)
    ? value.every(isPrimitiveValue)
    : isPrimitiveValue(value);
}

function coerceToArray(val: unknown): unknown[] {
  if (val === undefined || val === null) return [];
  return Array.isArray(val) ? val : [val];
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
