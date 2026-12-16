import type { ValidationIssue } from '@records-fhir/validation-types';
import { createValidationIssue } from '../issues/index.js';
import type { ElementDefinition, ElementType, StructureDefinition } from '../core/structure-definition-types.js';
import type { StructureDefinitionLoader } from '../core/structure-definition-loader.js';
import { copyProfilePackageProvenance } from '../package/canonical-pin-provenance.js';
import { isUnrestrictedCanonical, resolveContainedStructureDefinition } from './reference-target-type-resolution.js';

export { resolveContainedStructureDefinition };

const IMPOSE_PROFILE_EXTENSION = 'http://hl7.org/fhir/StructureDefinition/structuredefinition-imposeProfile';
const COMPLIES_WITH_EXTENSION = 'http://hl7.org/fhir/StructureDefinition/structuredefinition-compliesWithProfile';
const MAX_ANCESTOR_DEPTH = 16;
const MAX_BFS_VISITS = 20;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stripVersion(canonical: string): string {
  const idx = canonical.indexOf('|');
  return idx === -1 ? canonical : canonical.slice(0, idx);
}

/**
 * Normalizes a contained StructureDefinition with an explicit URL when missing.
 */
export function normalizeContainedStructureDefinition(
  contained: StructureDefinition,
  fragmentUrl: string,
  referencingProfile?: StructureDefinition,
): StructureDefinition {
  if (typeof contained.url === 'string' && contained.url.length > 0) {
    return contained;
  }
  const fallbackUrl = `${referencingProfile?.url ?? 'urn:records:contained'}${fragmentUrl}`;
  const cloned = { ...contained, url: fallbackUrl };
  copyProfilePackageProvenance(contained, cloned);
  return cloned;
}

export function resolveNormalizedContainedProfile(
  profileUrl: string,
  referencingProfile?: unknown,
  fallbackSource?: StructureDefinition,
): StructureDefinition | null {
  if (!profileUrl.startsWith('#')) return null;
  const contained = resolveContainedStructureDefinition(profileUrl, referencingProfile)
    ?? resolveContainedStructureDefinition(profileUrl, fallbackSource);
  return contained ? normalizeContainedStructureDefinition(contained, profileUrl, fallbackSource) : null;
}

type CachedSdLoader = (url: string, source?: StructureDefinition) => Promise<StructureDefinition | null>;

function createCachedSdLoader(
  sd: StructureDefinition,
  fhirVersion: 'R4' | 'R5' | 'R6',
  sdLoader: StructureDefinitionLoader,
): CachedSdLoader {
  const cache = new Map<string, StructureDefinition | null>();
  return async (url: string, source: StructureDefinition = sd): Promise<StructureDefinition | null> => {
    if (url.startsWith('#')) {
      return resolveContainedStructureDefinition(url, source) ?? resolveContainedStructureDefinition(url, sd);
    }
    if (cache.has(url)) return cache.get(url) ?? null;
    let loaded: StructureDefinition | null = null;
    try {
      loaded = typeof sdLoader.loadReferencedProfile === 'function'
        ? await sdLoader.loadReferencedProfile(url, source, fhirVersion)
        : await sdLoader.loadProfile(url, fhirVersion);
    } catch {
      loaded = null;
    }
    cache.set(url, loaded);
    return loaded;
  };
}

function findElementTargetProfiles(
  elements: ElementDefinition[] | undefined,
  elemId: string | undefined,
  elemPath: string,
  typeCode: string,
): string[] | null {
  if (!Array.isArray(elements)) return null;
  const exactMatch = elemId
    ? elements.find((e) => e.id === elemId)
    : undefined;
  const unslicedMatch = elements.find((e) => e.path === elemPath && !e.sliceName);
  const matched = exactMatch ?? unslicedMatch;
  if (!matched || !Array.isArray(matched.type)) return null;

  for (const typeSpec of matched.type as ElementType[]) {
    if (typeSpec?.code !== typeCode) continue;
    const targets = Array.isArray(typeSpec.targetProfile)
      ? typeSpec.targetProfile.filter((t): t is string => typeof t === 'string' && t.length > 0)
      : [];
    if (targets.length > 0) return targets;
  }
  return null;
}

async function resolveBaseTargetProfiles(
  baseSd: StructureDefinition,
  elemId: string | undefined,
  elemPath: string,
  typeCode: string,
  loadSd: CachedSdLoader,
): Promise<string[]> {
  let current: StructureDefinition | null = baseSd;
  const visited = new Set<string>();
  for (let depth = 0; depth < MAX_ANCESTOR_DEPTH && current; depth++) {
    const snapTargets = findElementTargetProfiles(current.snapshot?.element, elemId, elemPath, typeCode);
    if (snapTargets) return snapTargets;
    const diffTargets = findElementTargetProfiles(current.differential?.element, elemId, elemPath, typeCode);
    if (diffTargets) return diffTargets;

    const nextUrl = typeof current.baseDefinition === 'string' ? current.baseDefinition : '';
    if (!nextUrl || visited.has(stripVersion(nextUrl))) break;
    visited.add(stripVersion(nextUrl));
    current = await loadSd(nextUrl, current);
  }
  return [];
}

function collectDeclaredRelatedCanonicals(sd: StructureDefinition): string[] {
  const related: string[] = [];
  if (typeof sd.baseDefinition === 'string' && sd.baseDefinition.length > 0) {
    related.push(sd.baseDefinition);
  }
  const extensions = Array.isArray(sd.extension) ? sd.extension : [];
  for (const ext of extensions) {
    if (!isRecord(ext)) continue;
    if (ext.url !== IMPOSE_PROFILE_EXTENSION && ext.url !== COMPLIES_WITH_EXTENSION) continue;
    if (typeof ext.valueCanonical === 'string' && ext.valueCanonical.length > 0) {
      related.push(ext.valueCanonical);
    }
  }
  return related;
}

async function checkTargetProfileCompatibility(
  derivedTarget: string,
  baseTargetBases: ReadonlySet<string>,
  sd: StructureDefinition,
  loadSd: CachedSdLoader,
): Promise<'compatible' | 'incompatible' | 'unresolved'> {
  const derivedBase = stripVersion(derivedTarget);
  if (baseTargetBases.has(derivedBase)) return 'compatible';

  const derivedSd = await loadSd(derivedTarget, sd);
  if (!derivedSd) return 'unresolved';
  if (typeof derivedSd.url === 'string' && baseTargetBases.has(stripVersion(derivedSd.url))) {
    return 'compatible';
  }

  const visited = new Set<string>([derivedBase]);
  if (typeof derivedSd.url === 'string' && derivedSd.url.length > 0) {
    visited.add(stripVersion(derivedSd.url));
  }
  const queue: StructureDefinition[] = [derivedSd];
  let visits = 0;

  while (queue.length > 0 && visits < MAX_BFS_VISITS) {
    const current = queue.shift()!;
    visits++;
    if (typeof current.url === 'string' && baseTargetBases.has(stripVersion(current.url))) {
      return 'compatible';
    }
    for (const candidate of collectDeclaredRelatedCanonicals(current)) {
      const candidateBase = stripVersion(candidate);
      if (baseTargetBases.has(candidateBase)) return 'compatible';
      if (visited.has(candidateBase)) continue;
      visited.add(candidateBase);
      const loaded = await loadSd(candidate, current);
      if (!loaded) continue;
      if (typeof loaded.url === 'string' && baseTargetBases.has(stripVersion(loaded.url))) {
        return 'compatible';
      }
      queue.push(loaded);
    }
  }

  return 'incompatible';
}

/**
 * Ensures constrained `ElementDefinition.type.targetProfile` entries narrow (derive from,
 * impose, or comply with) at least one allowed target profile on the base definition.
 */
export async function validateSdTargetProfileNarrowing(
  sd: StructureDefinition,
  fhirVersion: 'R4' | 'R5' | 'R6',
  sdLoader: StructureDefinitionLoader,
): Promise<ValidationIssue[]> {
  if (
    sd.derivation !== 'constraint'
    || typeof sd.baseDefinition !== 'string'
    || sd.baseDefinition.length === 0
    || !Array.isArray(sd.differential?.element)
    || sd.differential.element.length === 0
  ) {
    return [];
  }

  const loadSd = createCachedSdLoader(sd, fhirVersion, sdLoader);
  const baseSd = await loadSd(sd.baseDefinition, sd);
  if (!baseSd) return [];

  const issues: ValidationIssue[] = [];
  for (const elem of sd.differential.element) {
    if (!isRecord(elem) || typeof elem.path !== 'string' || !Array.isArray(elem.type)) continue;
    for (const typeSpec of elem.type) {
      if (
        !isRecord(typeSpec)
        || typeof typeSpec.code !== 'string'
        || !typeSpec.code
        || !Array.isArray(typeSpec.targetProfile)
        || typeSpec.targetProfile.length === 0
      ) {
        continue;
      }

      const baseTargets = await resolveBaseTargetProfiles(
        baseSd,
        typeof elem.id === 'string' ? elem.id : undefined,
        elem.path,
        typeSpec.code,
        loadSd,
      );
      if (baseTargets.length === 0 || baseTargets.some((t) => isUnrestrictedCanonical(t))) continue;

      const baseTargetBases = new Set<string>();
      for (const bt of baseTargets) {
        baseTargetBases.add(stripVersion(bt));
        if (bt.startsWith('#')) {
          const resolved = resolveContainedStructureDefinition(bt, baseSd);
          if (typeof resolved?.url === 'string' && resolved.url.length > 0) {
            baseTargetBases.add(stripVersion(resolved.url));
          }
        }
      }

      for (const derivedTarget of typeSpec.targetProfile) {
        if (typeof derivedTarget !== 'string' || derivedTarget.length === 0) continue;
        const verdict = await checkTargetProfileCompatibility(derivedTarget, baseTargetBases, sd, loadSd);
        if (verdict !== 'incompatible') continue;
        issues.push(createValidationIssue({
          code: 'sd-snapshot-error-incompatible-target-profile',
          path: 'StructureDefinition',
          resourceType: 'StructureDefinition',
          customMessage:
            `Error generating Snapshot: StructureDefinition ${sd.url ?? sd.id ?? 'unknown'} at ${elem.path}: ` +
            `invalid constrained type ${typeSpec.code}(${derivedTarget}) from ${typeSpec.code}(${baseTargets.join(', ')}) ` +
            `in ${baseSd.url ?? sd.baseDefinition} (this usually arises from a problem in the differential)`,
          severityOverride: 'error',
        }));
      }
    }
  }

  return issues;
}
