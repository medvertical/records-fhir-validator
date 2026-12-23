import type { ElementDefinition, FhirVersionFamily, SlicingDefinition, StructureDefinition } from '../core/structure-definition-types.js';
import { lookupProfilePackageProvenance } from '../package/canonical-pin-context.js';
import { KNOWN_FHIR_RESOURCE_TYPES } from '../reference/reference-resource-types.js';
import type { ReferenceResolver, ResolvedCodeElementMatch, SliceDefinition } from './slice-preparation-scope.js';
import { normalizeChoiceDiscriminatorPath, normalizeDiscriminatorPath, splitResolveDiscriminatorPath } from './slice-type-shapes.js';
import { extractFixedEntry, getValueAtPath } from './slice-utils.js';
import { matchesRequestedDefinition } from './slice-validated-conformance.js';

export type TypeSpec = {
  code: string;
  profile?: string[];
  targetProfile?: string[];
};

export function getProfileElements(
  profile: StructureDefinition | null | undefined,
): ElementDefinition[] {
  const profileRecord = toRecord(profile);
  const snapshot = toRecord(profileRecord?.snapshot);
  const differential = toRecord(profileRecord?.differential);
  const snapshotElements = normalizeElements(snapshot?.element);
  return snapshotElements.length > 0
    ? snapshotElements
    : normalizeElements(differential?.element);
}

export function getElementTypes(element: ElementDefinition): TypeSpec[] {
  if (!Array.isArray(element.type)) return [];
  return element.type.flatMap(candidate => {
    const record = toRecord(candidate);
    const code = getNonEmptyString(record?.code);
    if (!code) return [];
    const profile = normalizeStringArray(record?.profile);
    const targetProfile = normalizeStringArray(record?.targetProfile);
    return [{
      code,
      profile: profile.length > 0 ? profile : undefined,
      targetProfile: targetProfile.length > 0 ? targetProfile : undefined,
    }];
  });
}

export function getSlicingDefinition(
  element: ElementDefinition | undefined,
): SlicingDefinition | undefined {
  const slicing = toRecord(element?.slicing);
  if (!slicing) return undefined;

  const discriminator = Array.isArray(slicing.discriminator)
    ? slicing.discriminator.flatMap(candidate => {
      const record = toRecord(candidate);
      const type = getNonEmptyString(record?.type);
      const path = getNonEmptyString(record?.path);
      if (!isDiscriminatorType(type) || !path) return [];
      return [{ type, path }];
    })
    : [];
  const rules = slicing.rules === 'closed'
    || slicing.rules === 'open'
    || slicing.rules === 'openAtEnd'
    ? slicing.rules
    : undefined;

  return {
    discriminator: discriminator.length > 0 ? discriminator : undefined,
    rules,
    ordered: typeof slicing.ordered === 'boolean' ? slicing.ordered : undefined,
    description: getNonEmptyString(slicing.description),
  };
}

export function isSliceInScope(
  element: ElementDefinition,
  slicingElementId: string | undefined,
): boolean {
  if (!slicingElementId) return true;
  return typeof element.id === 'string'
    && (element.id.startsWith(`${slicingElementId}:`)
      || (slicingElementId.includes(':') && element.id.startsWith(`${slicingElementId}/`)));
}

export function normalizeCodes(value: unknown): string[] {
  return Array.from(new Set(normalizeStringArray(value)));
}

export function collectChildBindingDiscriminatorPaths(
  slicing: SlicingDefinition,
): Set<string> {
  const paths = new Set<string>();
  for (const discriminator of slicing.discriminator ?? []) {
    const path = normalizeChildBindingDiscriminatorPath(discriminator.path);
    if (path) paths.add(normalizeChoiceDiscriminatorPath(path, 'definition'));
  }
  return paths;
}

export function childBindingAppliesToDiscriminatorPath(
  relativePath: string,
  discriminatorPaths: Set<string>,
): boolean {
  for (const discriminatorPath of discriminatorPaths) {
    if (
      discriminatorPath === relativePath
      || discriminatorPath.startsWith(`${relativePath}.`)
    ) {
      return true;
    }
  }
  return false;
}

export function inferInheritedSlicing(
  sliceElements: ElementDefinition[],
): SlicingDefinition {
  const hasFixedSlice = sliceElements.some(
    element => extractFixedEntry(element) !== undefined,
  );
  return {
    discriminator: [{
      type: hasFixedSlice ? 'value' : 'pattern',
      path: '$this',
    }],
    rules: 'open',
    ordered: false,
    description:
      'Inferred from differential slice elements whose slicing declaration is inherited from a base profile.',
  };
}

export function getNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function normalizeElements(value: unknown): ElementDefinition[] {
  if (!Array.isArray(value)) return [];
  const elements: ElementDefinition[] = [];
  for (const candidate of value) {
    const record = toRecord(candidate);
    if (typeof record?.path === 'string' && record.path.length > 0) elements.push(record as ElementDefinition);
  }
  return elements;
}

function isDiscriminatorType(
  value: string | undefined,
): value is 'value' | 'pattern' | 'type' | 'profile' | 'exists' {
  return value === 'value'
    || value === 'pattern'
    || value === 'type'
    || value === 'profile'
    || value === 'exists';
}

function normalizeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (candidate): candidate is string =>
      typeof candidate === 'string' && candidate.length > 0,
  );
}

function normalizeChildBindingDiscriminatorPath(
  path?: string,
): string | null {
  if (!path || path === '$this') return null;
  if (path.startsWith('$this.')) return path.slice('$this.'.length);
  if (path.startsWith('resolve()')) return null;
  return path;
}

function toRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}


/** Optional nested slices cannot make a whole occurrence a proven nonmember. */
export function localSliceConstraintElements(slice: ElementDefinition, elements: ElementDefinition[]): ElementDefinition[] {
  const prefix = `${slice.id ?? `${slice.path}:${slice.sliceName}`}.`;
  return [slice, ...elements.filter(element => element.id?.startsWith(prefix)
    && !element.id.slice(prefix.length).includes(':'))].map(element => ({ ...element, id: element.path }));
}

const MAX_DESCENDANT_REFERENCES = 65_536;
const MIN_PLANNED_ELEMENTS = 256;
const MAX_PLANNED_ELEMENTS = 8_192;

function slicePrefixes(atPath: ElementDefinition[]): Set<string> {
  return new Set(atPath.filter(element => element.sliceName).flatMap(element => {
    const fallback = `${element.path}:${element.sliceName}`;
    return [`${element.id ?? fallback}.`, `${element.id || fallback}.`];
  }));
}

function indexWorthBuilding(elements: ElementDefinition[], prefixes: Set<string>): boolean {
  // A few direct scans cost less than building the index for a small slicing group.
  return prefixes.size >= 4 && prefixes.size * elements.length >= 2_000;
}

/** Lookup-only indexes over one extraction's elements; order and duplicate IDs remain significant. */
export function createSliceElementIndex(elements: ElementDefinition[], atPath: ElementDefinition[]) {
  const prefixes = slicePrefixes(atPath);
  return indexWorthBuilding(elements, prefixes) ? buildSliceElementIndex(elements, prefixes) : undefined;
}

function buildSliceElementIndex(elements: ElementDefinition[], prefixes: Set<string>) {
  const byId = new Map<string, ElementDefinition[]>();
  const byPrefix = new Map<string, ElementDefinition[]>();
  let descendantReferences = 0;
  let indexComplete = true;
  for (const element of elements) {
    if (typeof element.id !== 'string') continue;
    const sameId = byId.get(element.id);
    if (sameId) sameId.push(element);
    else byId.set(element.id, [element]);
    if (!indexComplete) continue;
    for (let offset = element.id.indexOf('.'); offset >= 0; offset = element.id.indexOf('.', offset + 1)) {
      const prefix = element.id.slice(0, offset + 1);
      if (!prefixes.has(prefix)) continue;
      // Malformed definitions may declare the same path at arbitrarily many ID depths.
      if (++descendantReferences > MAX_DESCENDANT_REFERENCES) {
        byPrefix.clear();
        indexComplete = false;
        break;
      }
      const descendants = byPrefix.get(prefix);
      if (descendants) descendants.push(element);
      else byPrefix.set(prefix, [element]);
    }
  }
  return {
    descendants(prefix: string): ElementDefinition[] {
      return indexComplete && prefixes.has(prefix) ? byPrefix.get(prefix) ?? []
        : elements.filter(element => typeof element.id === 'string' && element.id.startsWith(prefix));
    },
    ancestors(id: string | undefined): ElementDefinition[] {
      if (typeof id !== 'string') return [];
      const ancestors: ElementDefinition[] = [];
      for (let offset = id.indexOf('.'); offset >= 0; offset = id.indexOf('.', offset + 1)) {
        for (const ancestor of byId.get(id.slice(0, offset)) ?? []) ancestors.push(ancestor);
      }
      return ancestors;
    },
  };
}

const plans = new WeakMap<ElementDefinition[], ReturnType<typeof prepareSliceElementPlan>>();

/** A plan only indexes the current package definition. It neither selects profiles nor retains binding results. */
export function getSliceElementPlan(profile: StructureDefinition) {
  const snapshot = profile?.snapshot?.element;
  if (!Array.isArray(snapshot) || snapshot.length < MIN_PLANNED_ELEMENTS || snapshot.length > MAX_PLANNED_ELEMENTS
    || !lookupProfilePackageProvenance(profile)) return undefined;
  const existing = plans.get(snapshot);
  if (existing?.matches(snapshot)) return existing;
  const elements = getProfileElements(profile);
  if (elements.length !== snapshot.length || elements.some((element, index) => element !== snapshot[index])) return undefined;
  const plan = prepareSliceElementPlan(elements);
  plans.set(snapshot, plan);
  return plan;
}

function prepareSliceElementPlan(elements: ElementDefinition[]) {
  const byPath = new Map<string, ElementDefinition[]>();
  const shape = elements.map(element => {
    const { path, id, sliceName } = element;
    const atPath = byPath.get(path);
    if (atPath) atPath.push(element);
    else byPath.set(path, [element]);
    return { element, path, id, sliceName };
  });
  let index: ReturnType<typeof buildSliceElementIndex> | undefined;
  return {
    elements,
    idsIndexable: shape.every(({ id }) => id == null || typeof id === 'string'),
    atPath: (path: string) => byPath.get(path) ?? [],
    indexFor: (slices: ElementDefinition[]) => indexWorthBuilding(elements, slicePrefixes(slices))
      ? index ??= buildSliceElementIndex(elements, slicePrefixes(elements)) : undefined,
    matches: (snapshot: ElementDefinition[]) => snapshot.length === shape.length && shape.every((entry, offset) => {
      const element = snapshot[offset];
      return element === entry.element && element.path === entry.path && element.id === entry.id
        && element.sliceName === entry.sliceName;
    }),
  };
}

type TypeMatchState = 'matched' | 'nonmember' | 'unknown';
const GENERIC_TYPES = new Set(['Resource', 'DomainResource', 'Element', 'BackboneElement', 'Narrative']);

/** A singleton TYPE receipt proves discriminator membership, never profile conformance. */
export async function prepareResolvedTypeEvidence(options: {
  elements: unknown[];
  slices: SliceDefinition[];
  slicing: SlicingDefinition;
  referenceResolver: ReferenceResolver | null;
  typeProfileResolver: ((canonical: string) => Promise<StructureDefinition | null>) | null;
  fhirVersion: FhirVersionFamily;
  attestedGroup: boolean;
  profile: StructureDefinition;
  elementPath: string;
  definitionPath?: string;
}): Promise<SliceDefinition[]> {
  const { slices, slicing, elements } = options;
  const discriminator = slicing.discriminator?.[0];
  if (!options.attestedGroup || elements.length === 0 || slices.length !== 1
    || slices[0].sliceName.includes('/') || slicing.discriminator?.length !== 1
    || discriminator?.type !== 'type') return slices;
  const step = splitResolveDiscriminatorPath(normalizeDiscriminatorPath(discriminator.path));
  if (!step || step.remainder || step.referencePath === '$this') return slices;
  const specs = slices[0].childTypes?.get(step.referencePath);
  const profiles = specs?.[0].targetProfile;
  if (specs?.length !== 1 || specs[0].code !== 'Reference' || profiles?.length !== 1) return slices;
  const path = options.definitionPath ?? options.elementPath;
  const snapshot = getProfileElements({ ...options.profile, differential: undefined });
  const roots = snapshot.filter(element => element.id === `${path}:${slices[0].sliceName}` && element.path === path);
  if (roots.length !== 1 || roots[0].sliceName !== slices[0].sliceName
    || roots[0].min !== slices[0].min || roots[0].max !== slices[0].max) return slices;
  const children = snapshot.filter(element =>
    element.id === `${path}:${slices[0].sliceName}.${step.referencePath}`
    && element.path === `${path}.${step.referencePath}`);
  const childSpecs = children.length === 1 ? getElementTypes(children[0]) : [];
  if (childSpecs.length !== 1 || childSpecs[0].code !== 'Reference'
    || childSpecs[0].targetProfile?.length !== 1 || childSpecs[0].targetProfile[0] !== profiles[0]) return slices;

  const states = new Map<unknown, TypeMatchState>();
  const targets = new Map<string, unknown>();
  const references = new Map<unknown, string>();
  for (const element of elements) {
    states.set(element, 'unknown');
    const value = getValueAtPath(element, step.referencePath);
    if (!isRecord(value) || typeof value.reference !== 'string' || !value.reference) continue;
    references.set(element, value.reference);
    if (!targets.has(value.reference)) {
      try { targets.set(value.reference, options.referenceResolver?.(value.reference) ?? null); }
      catch { targets.set(value.reference, null); }
    }
  }
  // An unavailable target cannot supply a type; avoid a lookup that cannot decide it.
  if (options.typeProfileResolver && [...targets.values()].some(isConcreteResource)) {
    let admittedType: string | undefined;
    try {
      const definition = await options.typeProfileResolver(profiles[0]);
      const type = definition?.type;
      if (matchesRequestedDefinition(profiles[0], definition, options.fhirVersion)
        && typeof type === 'string' && isConcreteType(type)) admittedType = type;
    } catch { admittedType = undefined; }
    if (admittedType) {
      for (const [element, reference] of references) {
        const target = targets.get(reference);
        if (isConcreteResource(target)) states.set(element,
          target.resourceType === admittedType ? 'matched' : 'nonmember');
      }
    }
  }
  return [{ ...slices[0], resolvedTypeEvidence: element => states.get(element) ?? 'unknown' }];
}

/** Presence of a scoped receipt distinguishes unknown from the legacy unsupported path. */
export function assessResolvedTypeElementMatch(
  element: unknown,
  slices: SliceDefinition[],
): ResolvedCodeElementMatch | null {
  if (slices.length !== 1) return null;
  const slice = slices[0], receipt = slice.resolvedTypeEvidence;
  if (!receipt) return null;
  const state = receipt(element);
  const metadata = { hasUnresolvedCodeMetadata: false, unknownSlices: state === 'unknown' ? [slice] : [] };
  return state === 'matched'
    ? { state, slice, matchedSlices: [slice], ...metadata }
    : { state, slice: null, ...metadata };
}

function isConcreteType(type: string): boolean {
  return KNOWN_FHIR_RESOURCE_TYPES.has(type) && !GENERIC_TYPES.has(type);
}

function isConcreteResource(value: unknown): value is Record<string, unknown> & { resourceType: string } {
  return isRecord(value) && typeof value.resourceType === 'string' && isConcreteType(value.resourceType);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
