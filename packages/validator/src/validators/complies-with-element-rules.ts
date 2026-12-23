import { stableStringify } from '@records-fhir/validation-types';
import { snapshotTargetProfileSource, snapshotTypeSource, type ProfileReferenceSource } from '../core/profile-reference-package-inventory.js';
import { profileMatchesCanonical } from '../core/sd-loader-filesystem.js';
import type { StructureDefinitionLoader } from '../core/structure-definition-loader.js';
import type { ElementType, SlicingDefinition, StructureDefinition } from '../core/structure-definition-types.js';
import { lookupProfilePackageDirectory } from '../package/canonical-pin-context.js';
import { matchesPattern, type ComplianceReason } from './complies-with-slicing.js';
import { compareFiniteValueSets, type ComplianceValueSetLookup } from './valueset-validator.js';

/**
 * How a claimed CodeableConcept value is compared and rendered.
 *
 * The comparison is one-directional on purpose: every coding the claimed
 * profile fixes must be present in the derived one, while the derived profile
 * may add codings of its own — that is what "at least as strict" means here.
 * The formatters exist so a reason string names the values that differ.
 */

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function codeableConceptComplies(derived: unknown, base: unknown): boolean {
  const baseCodings = isObjectRecord(base) && Array.isArray(base.coding) ? base.coding : [];
  const derivedCodings =
    isObjectRecord(derived) && Array.isArray(derived.coding) ? derived.coding : [];
  for (const baseCoding of baseCodings) {
    const ok = derivedCodings.some(derivedCoding => codingMatches(derivedCoding, baseCoding));
    if (!ok) return false;
  }
  return true;
}

export function codingMatches(derived: unknown, base: unknown): boolean {
  if (!isObjectRecord(derived) || !isObjectRecord(base)) return false;
  if (typeof base.system === 'string' && derived.system !== base.system) return false;
  if (typeof base.code === 'string' && derived.code !== base.code) return false;
  if (typeof base.version === 'string' && derived.version !== base.version) return false;
  return true;
}

export function formatCodeableConcept(cc: unknown): string {
  const codings = isObjectRecord(cc) && Array.isArray(cc.coding) ? cc.coding : [];
  return `[${codings.map(formatCoding).join(', ')}]`;
}

export function formatCoding(c: unknown): string {
  if (!isObjectRecord(c)) return '#';
  const system = typeof c.system === 'string' ? c.system : '';
  const version = typeof c.version === 'string' ? `|${c.version}` : '';
  const code = typeof c.code === 'string' ? c.code : '';
  return `${system}${version}#${code}`;
}

const BINDING_STRENGTH_RANK: Record<string, number> = {
  required: 4,
  extensible: 3,
  preferred: 2,
  example: 1,
};

export interface DiffElement {
  id?: string;
  path?: string;
  min?: number;
  max?: string;
  slicing?: SlicingDefinition;
  binding?: { strength?: string; valueSet?: string };
  constraint?: Array<{ key?: string; expression?: string; severity?: string; source?: string }>;
  [k: string]: unknown;
}

export function cardinalityReasons(
  path: string,
  base: DiffElement,
  derived: DiffElement | undefined,
): string[] {
  const out: string[] = [];
  if (typeof base.min === 'number') {
    // max="0" prohibits the element, which forces the effective min to 0
    // even when the derived differential omits an explicit min override.
    const derivedMin = derived?.max === '0'
      ? 0
      : (typeof derived?.min === 'number' ? derived.min : undefined);
    if (derivedMin !== undefined && derivedMin < base.min) {
      out.push(
        `The min value of '${derivedMin}' on the path ${path} does not comply with the value '${base.min}' from the claimed profile`,
      );
    }
  }
  if (typeof base.max === 'string' && base.max.length > 0) {
    const derivedMax = typeof derived?.max === 'string' ? derived.max : undefined;
    if (derivedMax !== undefined && !isMaxAtLeastAsTight(derivedMax, base.max)) {
      out.push(
        `The max value of '${derivedMax}' on the path ${path} does not comply with the value '${base.max}' from the claimed profile`,
      );
    }
  }
  return out;
}

function isMaxAtLeastAsTight(derivedMax: string, baseMax: string): boolean {
  if (baseMax === '*') return true;
  const baseN = parseInt(baseMax, 10);
  if (Number.isNaN(baseN)) return true;
  if (derivedMax === '*') return false;
  const derivedN = parseInt(derivedMax, 10);
  if (Number.isNaN(derivedN)) return false;
  return derivedN <= baseN;
}

export function bindingStrengthReasons(
  path: string,
  base: DiffElement,
  derived: DiffElement | undefined,
): string[] {
  const baseStrength = base.binding?.strength;
  const derivedStrength = derived?.binding?.strength;
  if (!baseStrength || !derived) return [];
  if (!derivedStrength) return [`The binding.strength on the path ${path} is missing from the derived profile`];
  const baseRank = BINDING_STRENGTH_RANK[baseStrength];
  const derivedRank = BINDING_STRENGTH_RANK[derivedStrength];
  if (!baseRank || !derivedRank) return [];
  if (derivedRank >= baseRank) return [];
  return [`The binding.strength value of '${derivedStrength.toUpperCase()}' on the path ${path} does not comply with the value '${baseStrength.toUpperCase()}' from the claimed profile`];
}

export function maxLengthReasons(path: string, expected: DiffElement, actual: DiffElement): ComplianceReason[] {
  const limit = expected.maxLength;
  if (typeof limit !== 'number') return [];
  const maximum = typeof actual.maxLength === 'number' ? actual.maxLength : Infinity;
  if (maximum <= limit || fixedAndPatternEntries(actual).some(([, value]) =>
    typeof value === 'string' && value.length <= limit)) return [];
  return [{ code: 'cw-max-length-loosened', status: 'fail', path,
    message: `The derived maximum length at ${path} does not enforce the claimed limit of ${limit}` }];
}

export async function bindingValueSetReasons(
  path: string,
  base: DiffElement,
  derived: DiffElement,
  baseSd: StructureDefinition,
  derivedSd: StructureDefinition,
  lookup: ComplianceValueSetLookup,
): Promise<ComplianceReason[]> {
  const strength = base.binding?.strength;
  const baseValueSet = base.binding?.valueSet;
  const derivedValueSet = derived.binding?.valueSet;
  if ((strength !== 'required' && strength !== 'extensible') || !baseValueSet) return [];
  if (bindingStrengthReasons(path, base, derived).length) return [];
  const unverified: ComplianceReason = { code: 'cw-binding-valueset-unverified', status: 'unknown', path,
    message: `The binding.valueSet subset at ${path} could not be verified` };
  if (!derivedValueSet) return [unverified];
  const expected = { canonical: baseValueSet, profile: baseSd };
  const actual = { canonical: derivedValueSet, profile: derivedSd };
  if (lookup.sameReference(expected, actual)) return [];

  const [claimed, allowed] = await Promise.all([lookup.concepts(expected), lookup.concepts(actual)]);
  if (!claimed || !allowed) return [unverified];
  const { extra, uncertain } = compareFiniteValueSets(claimed, allowed);
  if (strength === 'extensible' && derived.binding?.strength === 'extensible') {
    const reverse = compareFiniteValueSets(allowed, claimed);
    return uncertain || extra.length || reverse.uncertain || reverse.extra.length ? [unverified] : [];
  }
  if (!extra.length) return uncertain ? [unverified] : [];
  return [{ code: 'cw-binding-valueset-not-subset', status: 'fail', path,
    message: `The valueSet ${derivedValueSet} includes codes not allowed in the claimed profile which has value set ${baseValueSet} (codes: ${extra.slice(0, 20).join(', ')}${extra.length > 20 ? ', …' : ''})` }];
}

export function patternFixedReasons(path: string, base: DiffElement, derived: DiffElement): ComplianceReason[] {
  const reasons: ComplianceReason[] = [];
  for (const [key, expected] of fixedAndPatternEntries(base)) {
    const fixed = key.startsWith('fixed');
    const valueType = key.slice(fixed ? 'fixed'.length : 'pattern'.length);
    const value = derived[`fixed${valueType}`] ?? derived[`pattern${valueType}`];
    const derivedFixed = derived[`fixed${valueType}`] !== undefined;
    if (value === undefined) {
      reasons.push({ code: 'cw-fixed-pattern-unverified', status: 'unknown', path,
        message: `The ${key} restriction at ${path} could not be verified in the derived profile` });
      continue;
    }
    if (stableStringify(value) === stableStringify(expected) && (!fixed || derivedFixed || typeof value !== 'object')) continue;
    if (!fixed && matchesPattern(value, expected)) continue;
    const concept = valueType === 'CodeableConcept';
    const knownConflict = derivedFixed || typeof value !== 'object'
      || (concept && !codeableConceptComplies(value, expected));
    const message = concept
      ? `The pattern value of '${formatCodeableConcept(value)}' on the path ${path} does not comply with the value '${formatCodeableConcept(expected)}' from the claimed profile`
      : `The ${key} restriction at ${path} differs from the claimed profile`;
    reasons.push({ code: knownConflict ? 'cw-fixed-pattern-conflict' : 'cw-fixed-pattern-unverified',
      status: knownConflict ? 'fail' : 'unknown', path, message });
  }
  return reasons;
}

export function fixedAndPatternEntries(element: DiffElement): Array<[string, unknown]> {
  return Object.entries(element).filter(([key]) => /^(fixed|pattern)[A-Z]/.test(key));
}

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
