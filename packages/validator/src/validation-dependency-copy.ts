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
