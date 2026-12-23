import type { StructureDefinition } from './structure-definition-types.js';
import { getDeclaredProfiles } from './validation-utils.js';
import { matchDiscriminator, sliceHasDiscriminatorEvidence } from '../validators/slice-fhirpath-function.js';
import { extractSlicingInfo } from '../validators/slice-info-extractor.js';
import { codingMatchesBindingCodes, matchesPattern } from '../validators/slice-utils.js';

interface BundleEntrySliceCandidate {
  resourceType: string;
  entryResource: Record<string, unknown>;
}

export interface BundleEntrySliceDefinition {
  sliceName: string;
  min: number;
  max: string;
  resourceTypes: string[];
  profiles: string[];
}

export function getBundleEntrySliceDefinitions(
  structureDef: StructureDefinition | undefined,
): BundleEntrySliceDefinition[] {
  const elements = structureDef?.snapshot?.element;
  if (!elements?.length) return [];

  const slices: BundleEntrySliceDefinition[] = [];
  for (const element of elements) {
    if (element.path !== 'Bundle.entry' || !element.sliceName) continue;
    const resourceElement = elements.find(candidate =>
      candidate.id === `Bundle.entry:${element.sliceName}.resource` &&
      candidate.path === 'Bundle.entry.resource',
    );
    const resourceTypes = new Set<string>();
    const profiles = new Set<string>();
    const types = resourceElement?.type ?? [];
    for (const type of types) {
      if (typeof type?.code === 'string' && type.code !== 'Resource') {
        resourceTypes.add(type.code);
      }
      const typeProfiles = Array.isArray(type?.profile) ? type.profile : [];
      for (const profile of typeProfiles) {
        if (typeof profile === 'string') profiles.add(profile);
      }
    }

    slices.push({
      sliceName: element.sliceName,
      min: element.min ?? 0,
      max: element.max ?? '*',
      resourceTypes: [...resourceTypes],
      profiles: [...profiles],
    });
  }

  return slices;
}

export function childMatchesBundleEntrySliceCandidate(
  child: BundleEntrySliceCandidate,
  slice: BundleEntrySliceDefinition,
): boolean {
  if (slice.resourceTypes.length > 0 && slice.resourceTypes.includes(child.resourceType)) {
    return true;
  }
  const declaredProfiles = getDeclaredProfiles(child.entryResource);
  return slice.profiles.some(profile => declaredProfiles.includes(profile));
}

/**
 * Choose a single parent-slice profile for an embedded entry that does not
 * declare its own meta.profile. This lets the child validation prove (or
 * explicitly fail to prove) the conformance required by the Bundle profile.
 * Ambiguous profile sets fail open here and remain owned by slicing rules.
 */
export function getBundleEntryRequiredProfile(
  child: BundleEntrySliceCandidate,
  structureDef: StructureDefinition | undefined,
): string | undefined {
  const slicing = structureDef?.snapshot?.element.find(element =>
    element.path === 'Bundle.entry' && !element.sliceName,
  )?.slicing;
  // A profile discriminator assigns members by conformance, not resource type
  // or slice cardinality. Its minimum and closed rule belong to slicing.
  if (slicing?.discriminator?.some(discriminator =>
    discriminator.type === 'profile' && discriminator.path === 'resource',
  )) return undefined;
  const profiles = new Set(
    getBundleEntrySliceDefinitions(structureDef)
      .filter(slice => childMatchesBundleEntrySliceCandidate(child, slice))
      .flatMap(slice => slice.profiles),
  );
  if (profiles.size === 1) return [...profiles][0];
  if (profiles.size > 1) return undefined;

  const unsliced = getUnslicedBundleEntryResourceProfiles(child.resourceType, structureDef);
  return unsliced.length === 1 ? unsliced[0] : undefined;
}

/**
 * Alternative profile choices declared directly on unsliced `Bundle.entry.resource`
 * (e.g., `type: [{ code: "Composition", profile: [guide, guide-other] }]`).
 * When 2+ choices are declared, the entry resource must conform to at least one.
 */
export function getBundleEntryAlternativeProfiles(
  resourceType: string,
  structureDef: StructureDefinition | undefined,
): string[] {
  const unsliced = getUnslicedBundleEntryResourceProfiles(resourceType, structureDef);
  return unsliced.length > 1 ? unsliced : [];
}

export type BundleEntrySlicingResolver = (
  entry: Record<string, unknown>,
  resourceType: string,
) => string | undefined;

/**
 * When multiple Bundle.entry slices share a resourceType and are distinguished
 * by value/pattern discriminators (e.g. `resource.ofType(Observation).code`),
 * resolve the single matched leaf slice's resource profile for an entry.
 */
export async function createBundleEntryDiscriminatedProfileResolver(
  structureDef: StructureDefinition | undefined,
  typeProfileResolver: (url: string) => Promise<StructureDefinition | null>,
): Promise<BundleEntrySlicingResolver | undefined> {
  const slicing = structureDef?.snapshot?.element.find(element =>
    element.path === 'Bundle.entry' && !element.sliceName,
  )?.slicing;
  if (!structureDef || !slicing?.discriminator?.length) return undefined;
  if (slicing.discriminator.some(d => d.type === 'profile' && d.path === 'resource')) return undefined;
  if (!slicing.discriminator.some(d => d.type === 'value' || d.type === 'pattern')) return undefined;

  const info = await extractSlicingInfo('Bundle.entry', structureDef, typeProfileResolver, null, 'Bundle.entry');
  if (!info || info.slices.length === 0) return undefined;
  const discriminators = info.slicing.discriminator ?? [];

  return (entry, resourceType) => {
    const matching = info.slices.filter(slice => {
      const resolved = discriminators.filter(d => sliceHasDiscriminatorEvidence(slice, d));
      return resolved.length > 0 && resolved.every(d => matchDiscriminator(
        entry, slice, d, null, matchesPattern, codingMatchesBindingCodes, info.slices,
      ));
    });
    const leaves = matching.filter(slice => !matching.some(other =>
      other !== slice && other.sliceName.startsWith(`${slice.sliceName}/`)));
    const profiles = new Set<string>();
    for (const slice of leaves) {
      for (const spec of slice.childTypes?.get('resource') ?? []) {
        if (spec.code !== resourceType && spec.code !== 'Resource') continue;
        for (const profile of spec.profile ?? []) {
          if (typeof profile === 'string' && profile.length > 0) profiles.add(profile);
        }
      }
    }
    return profiles.size === 1 ? [...profiles][0] : undefined;
  };
}

function getUnslicedBundleEntryResourceProfiles(
  resourceType: string,
  structureDef: StructureDefinition | undefined,
): string[] {
  const element = structureDef?.snapshot?.element?.find(candidate =>
    candidate.path === 'Bundle.entry.resource' && !candidate.id?.includes(':'),
  );
  if (!element?.type?.length) return [];
  const profiles = new Set<string>();
  for (const type of element.type) {
    if (type.code !== resourceType && type.code !== 'Resource') continue;
    for (const profile of type.profile ?? []) {
      if (typeof profile === 'string' && profile.length > 0) profiles.add(profile);
    }
  }
  return [...profiles];
}

export async function createPinnedBundleEntrySliceResolvers(
  parentStructureDef: StructureDefinition | undefined,
  sdLoader: {
    loadProfile: (url: string, fhirVersion: 'R4' | 'R5' | 'R6') => Promise<StructureDefinition | null>;
    loadReferencedProfile?: (url: string, referencingSd: StructureDefinition, fhirVersion: 'R4' | 'R5' | 'R6') => Promise<StructureDefinition | null>;
    referencedProfileUrl?: (url: string, referencingSd: StructureDefinition, fhirVersion: 'R4' | 'R5' | 'R6') => Promise<string>;
  } | undefined,
  fhirVersion: 'R4' | 'R5' | 'R6',
): Promise<{
  resolveDiscriminatedSliceProfile?: (entry: Record<string, unknown>, resourceType: string) => string | undefined;
  pinSliceProfile: (url: string | undefined) => Promise<string | undefined>;
}> {
  const resolveDiscriminatedSliceProfile = sdLoader && parentStructureDef
    ? await createBundleEntryDiscriminatedProfileResolver(
        parentStructureDef,
        url => (typeof sdLoader.loadReferencedProfile === 'function'
          ? sdLoader.loadReferencedProfile(url, parentStructureDef, fhirVersion)
          : sdLoader.loadProfile(url, fhirVersion)),
      )
    : undefined;
  const pinSliceProfile = async (url: string | undefined): Promise<string | undefined> => (
    !url || !parentStructureDef || !sdLoader || typeof sdLoader.referencedProfileUrl !== 'function'
      ? url
      : sdLoader.referencedProfileUrl(url, parentStructureDef, fhirVersion)
  );
  return { resolveDiscriminatedSliceProfile, pinSliceProfile };
}
