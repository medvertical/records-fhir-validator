import { types } from 'node:util';
import { copyProfilePackageProvenance } from './package/canonical-pin-provenance.js';
import type { PackageManifestCandidate } from './package/canonical-pin-manifest-candidates.js';
import { currentPreparedPackageBasis } from './core/package-catalog-preparation.js';
import { copyPreparedProfileDependency, profileDefinitionMetadataKey } from './core/prepared-profile-definitions.js';
import { definitionContentHash } from './core/profile-definition-metadata.js';
import type { StructureDefinition } from './core/structure-definition-types.js';

/** Only share captured copies with identical content and profile package authority. */
export function capturedProfileContentKey(value: unknown, operation: string): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  if ('resourceType' in value && value.resourceType === 'StructureDefinition') {
    const key = profileDefinitionMetadataKey(value as StructureDefinition);
    return key && `definition:${key}`;
  }
  if (operation === 'profile-reference-installed-manifests' || operation === 'profile-reference-package-index'
    || operation === 'profile-reference-fallback-inventory' || operation === 'profile-reference-example-directory') {
    const key = definitionContentHash(value);
    return key && `${operation}:${key}`;
  }
  return undefined;
}

/** Keep immutable profile ownership and mutable caller isolation behind one copy boundary. */
export function cloneDependency<T>(kind: 'profile' | 'terminology', value: T, operation?: string): T {
  const basis = kind === 'profile' ? currentPreparedPackageBasis() : undefined;
  if (basis) {
    const prepared = copyPreparedProfileDependency(value, basis);
    if (prepared !== undefined) return prepared;
    if (operation === 'profile-reference-fallback-definition'
      && value && typeof value === 'object' && 'status' in value && value.status === 'found' && 'profile' in value) {
      const copiedProfile = copyPreparedProfileDependency(value.profile, basis);
      if (copiedProfile !== undefined) return { ...value, profile: copiedProfile } as T;
    }
  }
  if (kind === 'profile' && operation === 'profile-reference-installed-manifests' && Array.isArray(value)) {
    // These reader-owned records contain only shallow metadata; copying each nested field retains caller isolation.
    return (value as PackageManifestCandidate[]).map(candidate => 'dependencies' in candidate
      ? { ...candidate, ref: { ...candidate.ref }, fhirVersions: [...candidate.fhirVersions],
        dependencies: candidate.dependencies.map(dependency => ({ ...dependency })) }
      : { ...candidate, ref: { ...candidate.ref } }) as T;
  }
  if (kind === 'profile' && operation === 'profile-reference-package-index'
    && value && typeof value === 'object' && 'status' in value && value.status === 'read'
    && 'files' in value && Array.isArray(value.files)) {
    return { ...value, files: value.files.map((file: object) => ({ ...file })) } as T;
  }
  if (kind === 'profile' && operation === 'profile-reference-fallback-inventory'
    && value && typeof value === 'object' && 'status' in value && value.status === 'read'
    && 'profiles' in value && Array.isArray(value.profiles)) {
    return {
      ...value,
      profiles: value.profiles.map((entry: { sd: object; filename: string; sha256: string }) => ({
        ...entry,
        sd: { ...entry.sd },
      })),
    } as T;
  }
  const detached = cloneMutableValue(value, 0);
  if (kind === 'profile') copyProfilePackageProvenance(value, detached);
  return detached;
}

const MAX_PLAIN_CLONE_DEPTH = 64;

function cloneMutableValue<T>(value: T, depth: number): T {
  if (value === null || typeof value !== 'object') return value;
  if (depth >= MAX_PLAIN_CLONE_DEPTH) return structuredClone(value);
  if (Array.isArray(value)) {
    const out = new Array<unknown>(value.length);
    for (let i = 0; i < value.length; i++) {
      out[i] = cloneMutableValue(value[i], depth + 1);
    }
    return out as unknown as T;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return structuredClone(value);
  const record = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(record)) {
    const cloned = cloneMutableValue(record[key], depth + 1);
    if (key === '__proto__') Object.defineProperty(out, key, { value: cloned, enumerable: true, configurable: true, writable: true });
    else out[key] = cloned;
  }
  return out as T;
}

const MAX_IMMUTABLE_INSPECT_NODES = 250_000;
const MAX_IMMUTABLE_INSPECT_DEPTH = 128;

export function isDeeplyFrozenPlainJson(root: object): boolean {
  if (!Object.isFrozen(root) || types.isProxy(root)) return false;
  const seen = new Set<object>();
  const pending: Array<{ value: unknown; depth: number }> = [{ value: root, depth: 0 }];
  let nodes = 0;
  while (pending.length) {
    const { value, depth } = pending.pop()!;
    if (value === null || value === undefined) continue;
    const type = typeof value;
    if (type === 'string' || type === 'boolean') continue;
    if (type === 'number') {
      if (!Number.isFinite(value)) return false;
      continue;
    }
    if (type !== 'object') return false;
    const obj = value as object;
    if (seen.has(obj)) return false;
    if (types.isProxy(obj) || !Object.isFrozen(obj) || depth > MAX_IMMUTABLE_INSPECT_DEPTH) return false;
    const prototype: unknown = Object.getPrototypeOf(obj);
    const isArray = Array.isArray(obj);
    if (isArray ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) return false;
    seen.add(obj);
    if (++nodes > MAX_IMMUTABLE_INSPECT_NODES) return false;
    for (const key of Reflect.ownKeys(obj)) {
      if (typeof key !== 'string' || key === 'toJSON') return false;
      const descriptor = Object.getOwnPropertyDescriptor(obj, key);
      if (!descriptor || !('value' in descriptor) || (!descriptor.enumerable && !(isArray && key === 'length'))) {
        return false;
      }
      if (isArray && key === 'length') continue;
      pending.push({ value: descriptor.value, depth: depth + 1 });
    }
  }
  return true;
}

export function cloneCacheHitValue<T>(value: T, isImmutable: (obj: object) => boolean): T {
  if (value === null || typeof value !== 'object') return value;
  if (isImmutable(value)) return value;
  if (Object.getPrototypeOf(value) === Set.prototype) {
    const set = value as unknown as Set<unknown>;
    for (const item of set) {
      if (item !== null && typeof item === 'object') return structuredClone(value);
    }
    return new Set(set) as unknown as T;
  }
  return cloneDependency('terminology', value);
}
