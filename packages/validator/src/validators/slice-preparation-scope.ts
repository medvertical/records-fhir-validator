import { AsyncLocalStorage } from 'node:async_hooks';
import { serialize } from 'node:v8';
import { currentPreparedPackageBasis, onPreparedPackageBasisClosed } from '../core/package-catalog-preparation.js';
import { definitionSourceIdentity } from '../core/profile-definition-metadata.js';
import { PreparedProfileDefinitions, preparedProfileBasis, preparedProfileDefinitionKey } from '../core/prepared-profile-definitions.js';
import { isFullValidationDependencySnapshotActive } from '../validation-dependency-snapshot.js';
import type { StructureDefinition } from '../core/structure-definition-types.js';
import type { TypeProfileResolver } from './slice-types.js';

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
