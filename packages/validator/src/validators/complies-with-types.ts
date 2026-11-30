import type { ElementType, StructureDefinition } from '../core/structure-definition-types.js';
import { stableStringify } from '@records-fhir/validation-types';
import type { StructureDefinitionLoader } from '../core/structure-definition-loader.js';
import type { ProfileReferenceSource } from '../core/profile-reference-authority.js';
import { lookupProfilePackageDirectory } from '../package/canonical-pin-provenance.js';
import { profileMatchesCanonical } from '../core/sd-loader-profile-identity.js';
import { snapshotTargetProfileSource, snapshotTypeSource } from '../core/snapshot-type-profile-authority.js';
import type { DiffElement } from './complies-with-element-rules.js';
import type { ComplianceReason } from './complies-with-result.js';

type Family = 'R4' | 'R5' | 'R6';
type Relation = 'matches' | 'different' | 'unknown';
type ResolveProfile = (url: string, source: ProfileReferenceSource) => Promise<StructureDefinition | null>;

export function comparisonProfileLookup(loader: StructureDefinitionLoader, family: Family): ResolveProfile {
  const pending = new Map<string, Promise<StructureDefinition | null>>();
  return (url, source) => {
    const key = JSON.stringify([url, source.url, source.version, lookupProfilePackageDirectory(source)]);
    const existing = pending.get(key);
    if (existing) return existing;
    const load = loader.loadReferencedProfile(url, source, family).then(profile =>
      profile && profileMatchesCanonical(profile, url, family) ? profile : null,
    ).catch(() => null);
    pending.set(key, load);
    return load;
  };
}

export async function compareElementTypes(
  path: string, base: DiffElement, derived: DiffElement,
  baseSd: StructureDefinition, derivedSd: StructureDefinition, resolveProfile: ResolveProfile,
): Promise<ComplianceReason[]> {
  const allowed = readTypes(base.type);
  if (!allowed.length) return [];
  const actual = readTypes(derived.type);
  if (!actual.length) return [typeReason(path, 'unknown', 'The derived element has no effective type')];

  const reasons: ComplianceReason[] = [];
  for (const candidate of actual) {
    const expected = allowed.find(item => item.code === candidate.code);
    if (!expected) {
      reasons.push(typeReason(path, 'fail', `The type '${candidate.code}' is not allowed in the claimed profile`));
      continue;
    }
    for (const key of ['profile', 'targetProfile'] as const) {
      const targets = Array.isArray(expected[key]) ? expected[key] : [];
      if (!targets.length) continue;
      const source = key === 'profile' ? snapshotTypeSource(candidate, derivedSd) : snapshotTargetProfileSource(candidate, derivedSd);
      const targetSource = key === 'profile' ? snapshotTypeSource(expected, baseSd) : snapshotTargetProfileSource(expected, baseSd);
      const references = Array.isArray(candidate[key]) ? candidate[key] : [];
      if (!references.length) {
        reasons.push(profileReason(path, 'fail', `The type '${candidate.code}' drops the ${key} restriction`));
      }
      for (const reference of references) {
        const match = await coversReference(reference, targets, source, targetSource, resolveProfile);
        if (match === 'matches') continue;
        reasons.push(profileReason(path, match === 'unknown' ? 'unknown' : 'fail',
          `The ${key} '${reference}' of type '${candidate.code}' could not be shown to comply with the claimed profile`));
      }
    }
  }
  return reasons;
}

async function coversReference(
  reference: string, targets: string[], source: ProfileReferenceSource,
  targetSource: ProfileReferenceSource, resolveProfile: ResolveProfile,
): Promise<Relation> {
  const expected = await Promise.all(targets.map(url => resolveProfile(url, targetSource)));
  const visited = new Set<string>();
  let requested: string | undefined = reference;
  let owner = source;
  let conflictingEdition = false;
  while (requested && visited.size < 64) {
    const actual = await resolveProfile(requested, owner);
    if (!actual) return 'unknown';
    const directory = lookupProfilePackageDirectory(actual);
    const identity = JSON.stringify([actual.url, actual.version, directory]);
    if (visited.has(identity)) return 'unknown';
    for (const target of expected) {
      if (!target || actual.url !== target.url || actual.version !== target.version) continue;
      if (actual === target || (directory && directory === lookupProfilePackageDirectory(target))
        || (!directory && !lookupProfilePackageDirectory(target) && stableStringify(actual) === stableStringify(target))) {
        return 'matches';
      }
      conflictingEdition = true;
    }
    visited.add(identity);
    requested = actual.baseDefinition;
    owner = actual;
  }
  return requested || conflictingEdition || expected.some(target => !target) ? 'unknown' : 'different';
}

export function readTypes(value: unknown): ElementType[] {
  return Array.isArray(value) ? value.filter(type => type && typeof type.code === 'string') : [];
}

export function hasProfileRestriction(type: ElementType): boolean {
  return (Array.isArray(type.profile) && type.profile.length > 0)
    || (Array.isArray(type.targetProfile) && type.targetProfile.length > 0);
}

function typeReason(path: string, status: 'fail' | 'unknown', message: string): ComplianceReason {
  return { code: status === 'fail' ? 'cw-type-broadened' : 'cw-type-unverified', path, status, message };
}

function profileReason(path: string, status: 'fail' | 'unknown', message: string): ComplianceReason {
  return { code: status === 'fail' ? 'cw-profile-target-broadened' : 'cw-profile-target-unverified', path, status, message };
}
