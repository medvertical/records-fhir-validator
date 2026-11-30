import { definitionAuthority, definitionReferences, definitionSourceIdentity, MAX_DEFINITION_BYTES } from '../core/profile-definition-metadata.js';
import type { StructureDefinition } from '../core/structure-definition-types.js';
import { recordProfilePackageProvenance, type ProfileIdentity } from '../package/canonical-pin-provenance.js';
import { recordElementTypeProfileSource, recordElementTypeTargetProfileSource } from '../package/element-profile-reference-provenance.js';
import { parsePackageDirName } from '../package/canonical-pin-store.js';

/** Issued package and element origins are not part of FHIR JSON or structured clone. */
export function captureProfileTransferAuthority(value: unknown): string | undefined {
  if (!isProfile(value)) return undefined;
  const authority = definitionAuthority(value);
  if (authority === undefined) throw new Error('Unsupported profile transfer authority');
  return authority;
}

/** Accept only a trusted host channel's sidecar, never fields from a submitted FHIR resource. */
export function restoreProfileTransferAuthority(value: unknown, authority: string): void {
  if (!isProfile(value) || authority.length > MAX_DEFINITION_BYTES) throw new Error('Invalid profile transfer authority');
  const origins: unknown = JSON.parse(authority);
  const references = definitionReferences(value);
  if (!Array.isArray(origins) || !references || origins.length !== references.length + 1) {
    throw new Error('Invalid profile transfer authority');
  }
  restoreSource(origins[0], value);
  for (const [index, type] of references.entries()) {
    const pair: unknown = origins[index + 1];
    if (!Array.isArray(pair) || pair.length !== 2) throw new Error('Invalid profile reference authority');
    const profile = restoreSource(pair[0]);
    const target = restoreSource(pair[1]);
    if (profile) recordElementTypeProfileSource(type, profile);
    if (target) recordElementTypeTargetProfileSource(type, target);
  }
  if (definitionAuthority(value) !== authority) throw new Error('Profile transfer authority mismatch');
}

/** Snapshot lookups also carry a parent identity without a complete StructureDefinition. */
export function captureProfileReferenceAuthority(value: unknown): string | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return JSON.stringify(definitionSourceIdentity(value as ProfileIdentity));
}

export function restoreProfileReferenceAuthority(value: unknown, authority: string): void {
  if (!value || typeof value !== 'object' || Array.isArray(value) || authority.length > MAX_DEFINITION_BYTES) {
    throw new Error('Invalid profile reference authority');
  }
  restoreSource(JSON.parse(authority), value as ProfileIdentity);
  if (captureProfileReferenceAuthority(value) !== authority) throw new Error('Profile reference authority mismatch');
}

function restoreSource(encoded: unknown, profile?: ProfileIdentity): ProfileIdentity | undefined {
  if (encoded === null) return undefined;
  if (!Array.isArray(encoded) || encoded.length !== 4) throw new Error('Invalid profile origin');
  const [url, version, packageRef, directory] = encoded;
  if ((url !== null && (typeof url !== 'string' || url.length > 8_192))
    || (version !== null && (typeof version !== 'string' || version.length > 1_024))
    || (directory !== null && typeof directory !== 'string')) throw new Error('Invalid profile origin');
  if (profile && ((profile.url ?? null) !== url || (profile.version ?? null) !== version)) {
    throw new Error('Profile transfer identity mismatch');
  }
  const source = profile ?? { url: url ?? undefined, version: version ?? undefined };
  if (packageRef !== null) {
    if (!packageRef || typeof packageRef !== 'object' || typeof packageRef.name !== 'string'
      || typeof packageRef.version !== 'string') throw new Error('Invalid profile package origin');
    const name = `${packageRef.name}#${packageRef.version}`;
    const parsed = parsePackageDirName(name);
    if (!parsed || parsed.name !== packageRef.name || parsed.version !== packageRef.version) throw new Error('Invalid profile package origin');
    recordProfilePackageProvenance(source, name, directory ?? undefined);
  } else if (directory !== null) throw new Error('Unowned profile package directory');
  return source;
}

function isProfile(value: unknown): value is StructureDefinition {
  return !!value && typeof value === 'object'
    && Object.getOwnPropertyDescriptor(value, 'resourceType')?.value === 'StructureDefinition';
}
