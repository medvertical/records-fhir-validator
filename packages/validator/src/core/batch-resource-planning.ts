import { createHash } from 'crypto';
import { stableStringify } from '@records-fhir/validation-types';
import { inferCodeBasedProfiles } from './code-inferred-profiles.js';
import { getDeclaredProfiles, getPrimaryDeclaredProfile } from './declared-profile-utils.js';
import { isRecord, resourceTypeOf } from './fhir-resource.js';

interface PreparationProfileSelection {
  profileUrl?: string;
  profileApplications?: readonly (readonly { profileUrl: string }[])[];
}

/** Base-only batches avoid preparation costs; this never changes which profiles are validated. */
export function shouldPrepareProfileBatch(
  resources: readonly unknown[],
  selection: PreparationProfileSelection = {},
): boolean {
  const pending = [...resources];
  const visited = new Set<unknown>();
  for (const [index, resource] of resources.entries()) {
    if (selection.profileUrl && !isBaseProfile(selection.profileUrl, resource)) return true;
    if (selection.profileApplications?.[index]?.some(profile => !isBaseProfile(profile.profileUrl, resource))) return true;
  }
  while (pending.length) {
    const resource = pending.pop();
    if (!isRecord(resource) || visited.has(resource)) continue;
    visited.add(resource);
    const profiles = [...getDeclaredProfiles(resource), ...inferCodeBasedProfiles(resource)];
    if (profiles.some(profile => !isBaseProfile(profile, resource))) return true;
    if (Array.isArray(resource.contained)) {
      for (const contained of resource.contained) pending.push(contained);
    }
    if (resource.resourceType === 'Bundle' && Array.isArray(resource.entry)) {
      for (const entry of resource.entry) if (isRecord(entry)) pending.push(entry.resource);
    }
  }
  return false;
}

function isBaseProfile(profile: string, resource: unknown): boolean {
  return profile.split('|', 1)[0] === `http://hl7.org/fhir/StructureDefinition/${resourceTypeOf(resource)}`;
}

export interface DeduplicationResult<T> {
  unique: T[];
  duplicateMap: Map<string, T[]>;
}

/** Deduplicate resources by a stable SHA-256 hash of their content. */
export function deduplicateResources<T>(
  resources: T[],
  profileSources?: readonly string[],
  profileApplications?: readonly unknown[],
): DeduplicationResult<T> {
  const hashMap = new Map<string, T[]>();

  for (const [index, resource] of resources.entries()) {
    const content = stableStringify(profileSources || profileApplications
      ? [resource, profileSources?.[index], profileApplications?.[index]] : resource);
    const hash = createHash('sha256').update(content).digest('hex');
    if (!hashMap.has(hash)) hashMap.set(hash, []);
    hashMap.get(hash)!.push(resource);
  }

  const unique = Array.from(hashMap.values()).map(group => group[0]);
  return { unique, duplicateMap: hashMap };
}

/** Group resources by an explicit, declared, inferred, or core profile. */
export function groupResourcesByProfile<T>(
  resources: T[],
  explicitProfileUrl?: string,
): Map<string, T[]> {
  const groups = new Map<string, T[]>();

  for (const resource of resources) {
    let profileUrl: string;
    if (explicitProfileUrl) {
      profileUrl = explicitProfileUrl;
    } else {
      profileUrl = getPrimaryDeclaredProfile(resource)
        ?? inferCodeBasedProfiles(resource)[0]
          ?? `http://hl7.org/fhir/StructureDefinition/${resourceTypeOf(resource)}`;
    }
    if (!groups.has(profileUrl)) groups.set(profileUrl, []);
    groups.get(profileUrl)!.push(resource);
  }

  return groups;
}

export function chunkArray<T>(array: T[], chunkSize: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < array.length; i += chunkSize) {
    chunks.push(array.slice(i, i + chunkSize));
  }
  return chunks;
}
