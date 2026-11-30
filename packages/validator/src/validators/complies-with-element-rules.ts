import { stableStringify } from '@records-fhir/validation-types';
import type { SlicingDefinition, StructureDefinition } from '../core/structure-definition-types.js';
import type { ComplianceReason } from './complies-with-result.js';
import { codeableConceptComplies, formatCodeableConcept } from './complies-with-codeable-concepts.js';
import { compareFiniteValueSets, type ComplianceValueSetLookup } from './complies-with-valueset.js';
import { matchesPattern } from './slice-pattern-matching.js';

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
