/**
 * Compares slicing declarations for StructureDefinitions that claim
 * structuredefinition-compliesWithProfile conformance.
 */

import {
  indexSlicingParents,
  type SliceRecord,
  type SlicingParent,
} from './complies-with-slicing-index.js';
import { discriminatorValuesEqual, sliceMembershipIsSubset, slicesMayOverlap } from './complies-with-slice-membership.js';
import type { ComplianceReason } from './complies-with-result.js';

export { indexSlicingParents } from './complies-with-slicing-index.js';
export type { SliceRecord } from './complies-with-slicing-index.js';

interface SlicingDiff {
  parentPath: string;
  derivedParentPath: string;
  rulesMismatchPath?: string;
  rulesMismatchBase?: string;
  rulesMismatchDerived?: string;
  missingRequiredSlices: SliceRecord[];
  extraInClosedSlices: SliceRecord[];
  sliceMatches: Map<string, string[]>;
  missingOptionalSlices: SliceRecord[];
  changedOptionalSlices: SliceRecord[];
  derivedSlices: SliceRecord[];
  orderingReason?: ComplianceReason;
}

export function diffSlicing(
  baseElements: unknown,
  derivedElements: unknown,
): SlicingDiff[] {
  const baseParents = indexSlicingParents(baseElements);
  const derivedParents = indexSlicingParents(derivedElements);
  const diffs: SlicingDiff[] = [];
  const sliceMatches = new Map<string, string[]>();
  const orderedParents = [...baseParents.values()].sort((first, second) => first.parentPath.length - second.parentPath.length);

  for (const baseParent of orderedParents) {
    for (const derivedPath of projectSlicePaths(baseParent.parentPath, sliceMatches)) {
      const diff = compareSlicingParent(baseParent, derivedParents.get(derivedPath), derivedPath);
      for (const { id } of baseParent.slices) {
        addSliceProjection(sliceMatches, id, diff.sliceMatches.get(id) ?? []);
      }
      diffs.push(diff);
    }
  }

  return diffs;
}

function compareSlicingParent(base: SlicingParent, derived: SlicingParent | undefined, derivedPath: string): SlicingDiff {
  const { parentPath, rules } = base;
  const candidates = derived?.slices ?? [];
  const diff: SlicingDiff = {
    parentPath, derivedParentPath: derivedPath, derivedSlices: candidates,
    missingRequiredSlices: [], extraInClosedSlices: [], sliceMatches: new Map(),
    missingOptionalSlices: [], changedOptionalSlices: [],
  };

  if (isLooserSlicingRule(rules, derived?.rules ?? 'open')) {
    diff.rulesMismatchPath = parentPath;
    diff.rulesMismatchBase = rules;
    diff.rulesMismatchDerived = derived?.rules ?? 'open';
  }

  const used = new Set<string>();
  for (const slice of base.slices) {
    const match = candidates.find(candidate => !used.has(candidate.id) && slicesMatch(slice, candidate));
    if (!match) continue;
    diff.sliceMatches.set(slice.id, [match.id]);
    used.add(match.id);
  }

  for (const slice of base.slices) {
    if (diff.sliceMatches.has(slice.id)) continue;
    const available = candidates.filter(candidate => !used.has(candidate.id));
    const weakened = available.filter(candidate => lostOnlyBindingStrength(slice, candidate));
    const weakerBinding = weakened.length === 1 ? weakened[0] : weakened.find(candidate => sameLocalSliceName(slice, candidate));
    const matches = weakerBinding ? [weakerBinding] : derived?.rules === 'closed'
      ? findNarrowedSlices(slice, candidates, used) : [];
    if (matches.length) {
      diff.sliceMatches.set(slice.id, matches.map(match => match.id));
      for (const match of matches) used.add(match.id);
    } else if (rules === 'closed' || (slice.min ?? 0) >= 1) {
      diff.missingRequiredSlices.push(slice);
    } else if (derived?.rules !== 'closed' && (weakened.length || available.some(candidate => sameLocalSliceName(slice, candidate)))) {
      diff.changedOptionalSlices.push(slice);
    } else {
      diff.missingOptionalSlices.push(slice);
    }
  }

  if (rules === 'closed' && !diff.rulesMismatchPath) {
    diff.extraInClosedSlices = candidates.filter(candidate => !used.has(candidate.id));
  }
  if (base.ordered || rules === 'openAtEnd') diff.orderingReason = compareSliceOrder(base, derived, diff.sliceMatches);
  return diff;
}

function findNarrowedSlices(
  expected: SliceRecord, candidates: SliceRecord[], used: ReadonlySet<string>,
): SliceRecord[] {
  // Every admitted member of the claimed domain must be covered by one of
  // these slices. Disjointness lets their cardinalities be combined.
  const reachable = candidates.filter(candidate => candidate.max !== '0' && slicesMayOverlap(expected, candidate));
  return reachable.every((candidate, index) =>
    !used.has(candidate.id) && sliceMembershipIsSubset(candidate, expected)
    && reachable.slice(0, index).every(other => !slicesMayOverlap(other, candidate))) ? reachable : [];
}

function compareSliceOrder(
  base: SlicingParent, derived: SlicingParent | undefined, matches: ReadonlyMap<string, string[]>,
): ComplianceReason | undefined {
  const candidates = derived?.slices.filter(slice => slice.max !== '0') ?? [];
  const positions = new Map(candidates.map((slice, index) => [slice.id, index]));
  const involved = base.slices.filter(slice => slice.max !== '0');
  const matchedGroups: number[][] = [];
  let unverified = 0;
  for (const slice of involved) {
    const matched = matches.get(slice.id);
    if (matched) {
      const indices = matched.flatMap(id => positions.get(id) ?? []);
      if (indices.length) matchedGroups.push(indices.sort((first, second) => first - second));
    } else if (derived?.rules !== 'closed'
      || candidates.some(candidate => slicesMayOverlap(slice, candidate))) {
      unverified++;
    }
  }
  const path = base.parentPath;
  if (base.ordered && matchedGroups.length >= 2 && !derived?.ordered) {
    return { code: 'cw-slice-order-weakened', status: 'fail', path,
      message: `The derived slicing at ${path} does not require the claimed slice order` };
  }
  if (base.ordered && matchedGroups.some((group, index) => index > 0 && group[0] < matchedGroups[index - 1].at(-1)!)) {
    return { code: 'cw-slice-order-changed', status: 'fail', path,
      message: `The derived slicing at ${path} changes the relative order of the claimed slices` };
  }
  const tailReason = base.rules === 'openAtEnd' && compareOpenAtEnd(base, derived, candidates, matchedGroups.flat());
  if (tailReason) return tailReason;
  if (unverified && (matchedGroups.length + unverified >= 2
    || (base.rules === 'openAtEnd' && derived?.rules !== 'closed'))) {
    return { code: 'cw-slice-order-unverified', status: 'unknown', path,
      message: `The relative order of the reachable slices at ${path} could not be verified` };
  }
  return undefined;
}

function compareOpenAtEnd(
  base: SlicingParent, derived: SlicingParent | undefined, candidates: SliceRecord[], knownPositions: number[],
): ComplianceReason | undefined {
  if (!knownPositions.length) return undefined;
  const known = new Set(knownPositions);
  const lastKnown = Math.max(...knownPositions);
  const beforeKnown = candidates.filter((_, index) => !known.has(index) && (!derived?.ordered || index < lastKnown));
  const path = base.parentPath;
  if (beforeKnown.some(candidate => base.slices.every(slice => !slicesMayOverlap(slice, candidate)))) {
    return { code: 'cw-slice-open-at-end-violated', status: 'fail', path,
      message: `The derived slicing at ${path} permits additional content before a claimed slice` };
  }
  if (beforeKnown.length) {
    return { code: 'cw-slice-order-unverified', status: 'unknown', path,
      message: `Placement of additional content at the end of ${path} could not be verified` };
  }
  return undefined;
}

function lostOnlyBindingStrength(base: SliceRecord, derived: SliceRecord): boolean {
  // The declared slice can still be compared when the only lost discriminator
  // evidence is a weaker binding to the very same ValueSet.
  const evidence = [...derived.discriminatorValues, ...derived.weakenedBindings];
  return derived.weakenedBindings.length > 0
    && base.discriminatorCount === derived.discriminatorCount
    && base.discriminatorValues.length === base.discriminatorCount
    && base.discriminatorValues.every(expected => evidence.some(actual => discriminatorValuesEqual(expected, actual)));
}

export function findElementAncestor(path: string, check: (path: string) => boolean): string | undefined {
  for (const ancestor of elementAncestors(path)) {
    if (check(ancestor)) return ancestor;
  }
  return undefined;
}

export function* elementAncestors(path: string): Generator<string> {
  for (let current = path; current;) {
    yield current;
    current = current.slice(0, Math.max(current.lastIndexOf('.'), current.lastIndexOf(':'), current.lastIndexOf('/'), 0));
  }
}

export function addSliceProjection(matches: Map<string, string[]>, source: string, targets: string[]): void {
  const existing = matches.get(source);
  if (existing) existing.push(...targets);
  else matches.set(source, [...targets]);
}

export function projectSlicePaths(path: string, matches: ReadonlyMap<string, string[]>): string[] {
  const source = findElementAncestor(path, id => matches.has(id));
  return source ? matches.get(source)!.map(target => target + path.slice(source.length)) : [path];
}

function slicesMatch(base: SliceRecord, derived: SliceRecord): boolean {
  if (base.discriminatorCount !== derived.discriminatorCount) return false;
  if (base.discriminatorCount === 0) {
    return sameLocalSliceName(base, derived);
  }

  const baseComplete =
    base.discriminatorValues.length === base.discriminatorCount;
  const derivedComplete =
    derived.discriminatorValues.length === derived.discriminatorCount;
  if (!baseComplete || !derivedComplete) {
    const neitherHasEvidence =
      base.discriminatorValues.length === 0
      && derived.discriminatorValues.length === 0;
    return neitherHasEvidence && sameLocalSliceName(base, derived);
  }

  return base.discriminatorValues.every(baseValue =>
    derived.discriminatorValues.some(derivedValue =>
      discriminatorValuesEqual(baseValue, derivedValue)
    )
  );
}

function sameLocalSliceName(base: SliceRecord, derived: SliceRecord): boolean {
  return base.sliceName.split('/').at(-1) === derived.sliceName.split('/').at(-1);
}

export function isLooserSlicingRule(
  baseRule: string | undefined,
  derivedRule: string | undefined,
): boolean {
  if (!derivedRule || !baseRule) return false;
  if (baseRule === 'closed') return derivedRule !== 'closed';
  if (baseRule === 'openAtEnd') return derivedRule === 'open';
  return false;
}

export function describeMissingRequiredSlice(slice: SliceRecord): string {
  const discriminator = slice.discriminatorValues[0];
  if (!discriminator) {
    return `Mismatch in slicing at ${slice.id}: no slice found`;
  }
  return `Mismatch in slicing at ${slice.id}: no slice found for the discriminator ${discriminator.type}:${discriminator.path} with the values ${discriminator.fhirType}Type[${discriminator.value}]`;
}

export function describeExtraSlice(parentPath: string, slice: SliceRecord): string {
  return `Mismatch in slicing at ${parentPath}: extra slice '${slice.sliceName}' not found in the claimed profile`;
}

export function describeRulesMismatch(diff: SlicingDiff): string {
  return `Mismatch in slicing rules at ${diff.rulesMismatchPath}: '${diff.rulesMismatchDerived}' when the claimed profile has '${diff.rulesMismatchBase}'`;
}
