import { AsyncLocalStorage } from 'node:async_hooks';
import { serialize } from 'node:v8';
import { currentPreparedPackageBasis, onPreparedPackageBasisClosed } from '../core/package-catalog-preparation.js';
import { definitionSourceIdentity, preparedProfileBasis, preparedProfileDefinitionKey, PreparedProfileDefinitions } from '../core/prepared-profile-definitions.js';
import type { ElementDefinition, FhirVersionFamily, SlicingDiscriminator, StructureDefinition } from '../core/structure-definition-types.js';
import type { ProfileIdentity } from '../package/canonical-pin-context.js';
import { isFullValidationDependencySnapshotActive } from '../validation-dependency-snapshot.js';

export type { SlicingDiscriminator, ElementDefinition } from '../core/structure-definition-types.js';

/**
 * Resolves an in-memory FHIR reference for slicing discriminators.
 *
 * Keeping this contract with the other shared slicing types prevents policy
 * helpers from depending on the concrete `SlicingValidator` implementation.
 */
export type ReferenceResolver = (reference: string) => unknown | null;

/** The referencing profile's issued package context selects the dependency release. */
export type TypeProfileResolver = (
  profileUrl: string,
  fhirVersion?: FhirVersionFamily,
  referencingProfile?: ProfileIdentity,
) => Promise<StructureDefinition | null>;

export type ResolvedCodeElementMatch = (
  | { state: 'matched'; slice: SliceDefinition; matchedSlices: SliceDefinition[] }
  | { state: 'nonmember' | 'unknown'; slice: null }
  | { state: 'ambiguous'; slice: null; possibleSlices: SliceDefinition[]; conflictingSlices: SliceDefinition[]; certainAncestorSlices: SliceDefinition[] }
) & { hasUnresolvedCodeMetadata: boolean; unknownSlices: SliceDefinition[] };

export interface ResolvedCodeDiscriminatorEvidence {
  fixedValues: unknown[];
  patterns: unknown[];
  complete: boolean;
}

export interface SliceMatchRecord {
  readonly element: unknown;
  readonly index: number;
}

export type SliceMatchRecorder = (
  profile: StructureDefinition,
  rootResource: unknown,
  matchesBySliceId: ReadonlyMap<string, readonly SliceMatchRecord[]>,
) => void;

export interface SliceDefinition {
  sliceName: string;
  elementId?: string;
  /** Invocation-local TYPE membership from the selected target definition, not conformance. */
  resolvedTypeEvidence?: (element: unknown) => 'matched' | 'nonmember' | 'unknown';
  validatedProfileConformance?: (value: unknown, profiles: string[]) => boolean | undefined;
  /** Scoped explicit conformance evidence; declaration/type fallbacks do not populate it. */
  validatedProfileConformanceEvidence?: (value: unknown, profiles: string[]) => boolean | undefined;
  path: string;
  min: number;
  max: string;
  discriminator?: SlicingDiscriminator[];
  pattern?: unknown;
  fixed?: unknown;
  patternKind?: string;
  fixedKind?: string;
  type?: Array<{ code: string; profile?: string[]; targetProfile?: string[] }>;
  resolvedCodeDiscriminators?: Map<string, ResolvedCodeDiscriminatorEvidence>;
  /** Constraints declared on this slice before merging individual profile alternatives. */
  localProfileDiscriminatorElements?: ElementDefinition[];
  childPatterns?: Map<string, unknown>;
  childFixed?: Map<string, unknown>;
  childMin?: Map<string, number>;
  childMax?: Map<string, number>;
  childTypes?: Map<string, Array<{ code: string; profile?: string[]; targetProfile?: string[] }>>;
  childBindingValueSets?: Map<string, string>;
  childBindingCodes?: Map<string, Set<string>>;
  nestedElements?: ElementDefinition[];
  bindingValueSet?: string;
  bindingCodes?: Set<string>;
  /**
   * The profile gives this slice a `$this` pattern or value discriminator but
   * no pattern, fixed value or required binding, so it can claim no element.
   */
  undiscriminated?: true;
}

type Resolutions = Map<string, { profile: StructureDefinition; key: string; bytes: number }>;
interface PreparationScope {
  resolvers: WeakMap<TypeProfileResolver, { generation: number; profiles: Resolutions }>;
  basis?: object;
  generation: number;
  entries: number;
  bytes: number;
}
const active = new AsyncLocalStorage<PreparationScope>();
const activeMustSupportSeverity = new AsyncLocalStorage<'warning' | 'information'>();
const activeSliceMatchRecorder = new AsyncLocalStorage<SliceMatchRecorder | undefined>();
let verifiedScopes = new WeakMap<object, PreparationScope>();
let generation = 0;
const resolverGenerations = new WeakMap<TypeProfileResolver, number>();
const preparedByteSizes = new WeakMap<StructureDefinition, { key: string; bytes: number }>();

export function withSlicingMustSupportSeverity<T>(
  severity: 'warning' | 'information' | undefined,
  operation: () => Promise<T>,
): Promise<T> {
  return severity ? activeMustSupportSeverity.run(severity, operation) : operation();
}

export function currentSlicingMustSupportSeverity(): 'warning' | 'information' | undefined {
  return activeMustSupportSeverity.getStore();
}

export function withSliceMatchRecorder<T>(
  recorder: SliceMatchRecorder | undefined,
  operation: () => Promise<T>,
): Promise<T> {
  return activeSliceMatchRecorder.run(recorder, operation);
}

export function recordResolvedSliceMatches(
  profile: StructureDefinition,
  rootResource: unknown,
  matchesBySliceId: ReadonlyMap<string, readonly SliceMatchRecord[]>,
): void {
  activeSliceMatchRecorder.getStore()?.(profile, rootResource, matchesBySliceId);
}

export function clearSlicingPreparationScopes(resolver?: TypeProfileResolver | null): void {
  if (resolver === null) return;
  if (resolver) {
    resolverGenerations.set(resolver, (resolverGenerations.get(resolver) ?? 0) + 1);
    return;
  }
  generation++;
  verifiedScopes = new WeakMap();
}

export function withSlicingPreparation<T>(operation: () => Promise<T>): Promise<T> {
  const basis = currentPreparedPackageBasis();
  let scope = basis && verifiedScopes.get(basis);
  if (!scope) {
    scope = { resolvers: new WeakMap(), basis, generation, entries: 0, bytes: 0 };
    if (basis) {
      verifiedScopes.set(basis, scope);
      onPreparedPackageBasisClosed(() => verifiedScopes.delete(basis));
    }
  }
  return active.run(scope, operation);
}

/** A live source stays live; only an enclosing verified basis can share successful selection. */
export async function resolvePreparedTypeProfile(
  resolver: TypeProfileResolver,
  definitions: PreparedProfileDefinitions,
  ...args: Parameters<TypeProfileResolver>
): ReturnType<TypeProfileResolver> {
  const scope = active.getStore();
  const fullCapture = isFullValidationDependencySnapshotActive();
  const basis = currentPreparedPackageBasis();
  if (!scope || scope.generation !== generation || (!basis && !fullCapture)
    || scope.basis !== basis) return resolver(...args);
  let key: string;
  try { key = JSON.stringify([args[0], args[1], definitionSourceIdentity(args[2])]); }
  catch { return resolver(...args); }
  if (Buffer.byteLength(key) > 16_384) return resolver(...args);
  const resolverGeneration = resolverGenerations.get(resolver) ?? 0;
  let owner = scope.resolvers.get(resolver);
  if (!owner || owner.generation !== resolverGeneration) {
    for (const entry of owner?.profiles.values() ?? []) { scope.entries--; scope.bytes -= entry.bytes; }
    owner = { generation: resolverGeneration, profiles: new Map() };
    scope.resolvers.set(resolver, owner);
  }
  const resolutions = owner.profiles;
  const known = resolutions.get(key);
  if (known) {
    if (preparedProfileDefinitionKey(known.profile) === known.key) return known.profile;
    resolutions.delete(key);
    scope.entries--;
    scope.bytes -= known.bytes;
  }
  const profile = await resolver(...args);
  if (!profile) return profile;
  const selected = fullCapture || basis !== undefined && preparedProfileBasis(profile) === basis;
  if (!selected) return profile;
  const prepared = definitions.prepare(profile);
  const metadataKey = preparedProfileDefinitionKey(prepared);
  let serializedBytes = 0;
  if (metadataKey) {
    const cachedBytes = preparedByteSizes.get(prepared);
    if (cachedBytes && cachedBytes.key === metadataKey) {
      serializedBytes = cachedBytes.bytes;
    } else {
      serializedBytes = serialize(prepared).byteLength;
      preparedByteSizes.set(prepared, { key: metadataKey, bytes: serializedBytes });
    }
  }
  const bytes = metadataKey ? serializedBytes + Buffer.byteLength(key) : 0;
  const concurrent = resolutions.get(key);
  if (scope.generation === generation && currentPreparedPackageBasis() === basis
    && resolverGeneration === (resolverGenerations.get(resolver) ?? 0)
    && metadataKey && scope.entries - (concurrent ? 1 : 0) < 256 && bytes <= 2 * 1024 * 1024
    && scope.bytes - (concurrent?.bytes ?? 0) + bytes <= 16 * 1024 * 1024) {
    resolutions.set(key, { profile: prepared, key: metadataKey, bytes });
    scope.entries += concurrent ? 0 : 1;
    scope.bytes += bytes - (concurrent?.bytes ?? 0);
  }
  return prepared;
}

export function extractPatternEntry(
  element: unknown,
): { key: string; value: unknown } | undefined {
  if (!isObjectRecord(element)) return undefined;
  if (element.pattern !== undefined) return { key: 'pattern', value: element.pattern };
  const key = Object.keys(element).find(k => k.startsWith('pattern') && k !== 'pattern');
  return key ? { key, value: element[key] } : undefined;
}

export function extractFixedEntry(
  element: unknown,
): { key: string; value: unknown } | undefined {
  if (!isObjectRecord(element)) return undefined;
  if (element.fixed !== undefined) return { key: 'fixed', value: element.fixed };
  const key = Object.keys(element).find(k => k.startsWith('fixed') && k !== 'fixed');
  return key ? { key, value: element[key] } : undefined;
}

export function extractFixedFromElement(element: unknown): unknown {
  const entry = extractFixedEntry(element);
  return entry?.value;
}

export function extractPatternFromElement(element: unknown): unknown {
  const entry = extractPatternEntry(element);
  return entry?.value;
}

export function extractFixedValue(elementDef: unknown): unknown {
  return extractFixedFromElement(elementDef);
}

export function extractPatternValue(elementDef: unknown): unknown {
  return extractPatternFromElement(elementDef);
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
