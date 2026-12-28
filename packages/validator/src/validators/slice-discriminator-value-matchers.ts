import { extensionProfileUrlMatches, getChildConstraints, getExistsDiscriminatorExpectation, getUnslicedDescendantConstraints, isProhibitedEmptyWholeElementSlice, matchChildBindingDiscriminator, matchWholeElementChildConstraints, profileListContains, toProfileArray, unwrapCodeableReferenceForBinding, type ReferenceResolverFn } from './slice-discriminator-constraints.js';
import type { SliceDefinition } from './slice-preparation-scope.js';
import { getTypeSpecsForDiscriminator } from './slice-type-discriminator.js';
import { normalizeChildConstraintPath } from './slice-type-shapes.js';
import { getValueAtPath, valueCanIdentifyFixedSlice, valuesMatch } from './slice-utils.js';

export function resolvedResourceMatchesSliceTargetProfile(
  resolvedElement: unknown,
  slice: SliceDefinition,
  typeSpecPath = '$this',
): boolean {
  if (!isRecord(resolvedElement)) return false;
  const targetProfiles = getTypeSpecsForDiscriminator(slice, typeSpecPath)
    .flatMap(spec => spec.targetProfile ?? []);
  if (targetProfiles.length === 0) return false;
  const meta = isRecord(resolvedElement.meta) ? resolvedElement.meta : null;
  return toProfileArray(meta?.profile)
    .some(profile => profileListContains(targetProfiles, profile));
}

export function canPatternCoreIdentifyCodingSlice(
  elementValue: unknown,
  slice: SliceDefinition,
  patternValue: unknown,
  allSlices: SliceDefinition[] | undefined,
  matchesPatternFn: (value: unknown, pattern: unknown) => boolean,
): boolean {
  if (slice.patternKind !== 'patternCoding') return false;
  if (!codingIdentityMatchesPattern(elementValue, patternValue)) return false;

  const candidateSlices = allSlices?.length ? allSlices : [slice];
  const matchingIdentitySlices = candidateSlices.filter(candidate =>
    candidate.patternKind === 'patternCoding' &&
    candidate.pattern !== undefined &&
    codingIdentityMatchesPattern(elementValue, candidate.pattern)
  );
  if (matchingIdentitySlices.length !== 1 || matchingIdentitySlices[0] !== slice) return false;
  return !candidateSlices.some(candidate =>
    candidate !== slice &&
    candidate.pattern !== undefined &&
    matchesPatternFn(elementValue, candidate.pattern)
  );
}

function codingIdentityMatchesPattern(elementValue: unknown, patternValue: unknown): boolean {
  if (!isRecord(elementValue) || !isRecord(patternValue)) return false;
  if (typeof patternValue.system !== 'string' || typeof patternValue.code !== 'string') return false;
  return elementValue.system === patternValue.system && elementValue.code === patternValue.code;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export { matchWholeElementChildConstraints } from './slice-discriminator-constraints.js';

export function matchExistsDiscriminator(element: unknown, path: string, slice?: SliceDefinition): boolean {
  const value = getValueAtPath(element, path);
  if (!slice) return value !== null && value !== undefined && (!Array.isArray(value) || value.length > 0);
  const expected = getExistsDiscriminatorExpectation(slice, path);
  return expected !== undefined && hasPresentValue(value) === expected;
}

function hasPresentValue(value: unknown): boolean {
  return Array.isArray(value) ? value.some(hasPresentValue) : value !== null && value !== undefined;
}

export function resolveDiscriminatorPath(
  element: unknown,
  _path: string,
  resolver: ReferenceResolverFn,
): unknown | null {
  const refString = isRecord(element) && typeof element.reference === 'string'
    ? element.reference
    : typeof element === 'string' ? element : null;
  if (!refString || !resolver) return null;
  try { return resolver(refString) ?? null; } catch { return null; }
}

type PatternMatcher = (value: unknown, pattern: unknown) => boolean;
type BindingMatcher = (value: unknown, codes: Set<string>) => boolean;

export function matchValueDiscriminator(
  element: unknown,
  slice: SliceDefinition,
  path: string,
  matchesPattern: PatternMatcher,
  matchesBinding: BindingMatcher,
): boolean {
  if (isProhibitedEmptyWholeElementSlice(slice, 'value', path)) return false;
  const value = getValueAtPath(element, path);
  const childPath = normalizeChildConstraintPath(path);
  if (!path || path === '$this') {
    if (slice.fixed !== undefined) return valueCanIdentifyFixedSlice(value, slice.fixed, slice.fixedKind);
    if (slice.pattern !== undefined) return matchesPattern(value, slice.pattern);
    const childMatch = bindingDecides(slice) ? null : matchWholeElementChildConstraints(value, slice, matchesPattern, matchesBinding);
    if (childMatch !== null) return childMatch;
  }
  if (path && path !== '$this') {
    const fixedCandidates = slice.childFixed ? getChildConstraints(slice.childFixed, childPath) : [];
    if (fixedCandidates.length > 0) {
      return anyValueMatchesAnyConstraint(
        value,
        fixedCandidates,
        (candidateValue, constraint) => matchesFixedSliceDiscriminatorValue(candidateValue, constraint, matchesPattern),
      );
    }
    const patternCandidates = slice.childPatterns ? getChildConstraints(slice.childPatterns, childPath) : [];
    if (patternCandidates.length > 0) return anyValueMatchesAnyConstraint(value, patternCandidates, matchesPattern);
    const binding = matchChildBindingDiscriminator(slice, childPath, value, matchesBinding, path);
    if (binding !== null) return binding;
    if (path === 'url' && extensionProfileUrlMatches(value, slice)) return true;
    const descendant = matchUnslicedDescendantConstraints(
      value, slice, childPath, valuesMatch, matchesPattern, matchesBinding,
    );
    if (descendant !== null) return descendant;
  }
  const fixedValue = slice.fixed ? getValueAtPath(slice.fixed, path) : null;
  if (fixedValue !== null && fixedValue !== undefined) {
    return matchesFixedSliceDiscriminatorValue(value, fixedValue, matchesPattern);
  }
  const patternValue = slice.pattern ? getValueAtPath(slice.pattern, path) : null;
  if (patternValue !== null && patternValue !== undefined) return matchesPattern(value, patternValue);
  return slice.bindingCodes?.size ? matchesBinding(unwrapCodeableReferenceForBinding(value), slice.bindingCodes) : false;
}

/**
 * A slice with nothing fixed on itself but a required binding is told apart
 * by that binding alone, as the reference validator tells it (`$this
 * memberOf`): what its children fix, such as the url of an optional
 * sub-extension (gematik Directory's physicalFeatures.additionalNote), holds
 * only where that child occurs.
 */
function bindingDecides(slice: SliceDefinition): boolean {
  return (slice.bindingCodes?.size ?? 0) > 0;
}

/**
 * Discriminator paths evaluate with FHIRPath collection semantics: crossing a
 * repeating element (`code.coding.code`) yields every value, and a resliced
 * repeat contributes one discriminating constraint per sub-slice. The slice is
 * identified when any instance value satisfies any of those constraints.
 */
function anyValueMatchesAnyConstraint(
  value: unknown,
  constraints: unknown[],
  matches: (value: unknown, constraint: unknown) => boolean,
): boolean {
  const collection = Array.isArray(value) ? value : [value];
  return constraints.some(constraint =>
    matches(value, constraint) || collection.some(item => matches(item, constraint))
  );
}

export function matchPatternDiscriminator(
  element: unknown,
  slice: SliceDefinition,
  path: string,
  matchesPattern: PatternMatcher,
  matchesBinding: BindingMatcher,
  allSlices?: SliceDefinition[],
): boolean {
  if (isProhibitedEmptyWholeElementSlice(slice, 'pattern', path)) return false;
  const value = getValueAtPath(element, path);
  const childPath = normalizeChildConstraintPath(path);
  if ((!path || path === '$this') && slice.pattern === undefined && slice.fixed === undefined && !bindingDecides(slice)) {
    if (matchWholeElementChildConstraints(value, slice, matchesPattern, matchesBinding) === false) return false;
  }
  if (path && path !== '$this') {
    const patternCandidates = slice.childPatterns ? getChildConstraints(slice.childPatterns, childPath) : [];
    if (patternCandidates.length > 0) return anyValueMatchesAnyConstraint(value, patternCandidates, matchesPattern);
    const fixedCandidates = slice.childFixed ? getChildConstraints(slice.childFixed, childPath) : [];
    if (fixedCandidates.length > 0) return anyValueMatchesAnyConstraint(value, fixedCandidates, matchesPattern);
    const binding = matchChildBindingDiscriminator(slice, childPath, value, matchesBinding, path);
    if (binding !== null) return binding;
    const descendant = matchUnslicedDescendantConstraints(
      value, slice, childPath, matchesPattern, matchesPattern, matchesBinding,
    );
    if (descendant !== null) return descendant;
  }
  if (slice.pattern !== undefined) {
    const pattern = path === '$this' || !path ? slice.pattern : getValueAtPath(slice.pattern, path);
    if (pattern !== undefined && pattern !== null) {
      return matchesPattern(value, pattern)
        || canPatternCoreIdentifyCodingSlice(value, slice, pattern, allSlices, matchesPattern);
    }
  }
  // A fixed value picks its slice out the way a pattern does (the reference
  // validator's `coding.where(...).exists()` for Dental's fixed category);
  // the exact value is then the slice's own rule.
  const fixed = slice.fixed === undefined || path === '$this' || !path ? slice.fixed : getValueAtPath(slice.fixed, path);
  if (fixed !== undefined && fixed !== null) return matchesPattern(value, fixed);
  if (slice.bindingCodes?.size) return matchesBinding(unwrapCodeableReferenceForBinding(value), slice.bindingCodes);
  return (!path || path === '$this') && !slice.bindingValueSet;
}

/**
 * Child discriminator paths (e.g. `Observation.component`'s `code`) may be
 * constrained via unsliced descendant elements like `code.coding` or
 * `code.coding.code`/`code.coding.system` rather than a `patternCodeableConcept`
 * on `code` itself. Nested sliced paths (containing `:`) are excluded to match
 * HAPI's slicing boundary.
 */
function matchUnslicedDescendantConstraints(
  value: unknown,
  slice: SliceDefinition,
  childPath: string,
  matchesFixedFn: (actual: unknown, expected: unknown) => boolean,
  matchesPatternFn: PatternMatcher,
  matchesBinding: BindingMatcher,
): boolean | null {
  const fixedEntries = getUnslicedDescendantConstraints(slice.childFixed, childPath, slice);
  const patternEntries = getUnslicedDescendantConstraints(slice.childPatterns, childPath, slice);
  const bindingCodeEntries = getUnslicedDescendantConstraints(slice.childBindingCodes, childPath, slice);
  const bindingVsEntries = getUnslicedDescendantConstraints(slice.childBindingValueSets, childPath, slice);
  if (
    fixedEntries.length === 0
    && patternEntries.length === 0
    && bindingCodeEntries.length === 0
    && bindingVsEntries.length === 0
  ) {
    return null;
  }
  if (value === null || value === undefined) return false;
  for (const [subPath, fixedValue] of fixedEntries) {
    if (!anyValueMatchesAnyConstraint(getValueAtPath(value, subPath), [fixedValue], matchesFixedFn)) {
      return false;
    }
  }
  for (const [subPath, patternValue] of patternEntries) {
    if (!anyValueMatchesAnyConstraint(getValueAtPath(value, subPath), [patternValue], matchesPatternFn)) {
      return false;
    }
  }
  for (const [subPath, codes] of bindingCodeEntries) {
    if (!matchesBinding(unwrapCodeableReferenceForBinding(getValueAtPath(value, subPath)), codes)) return false;
  }
  const resolvedPaths = new Set(bindingCodeEntries.map(([subPath]) => subPath));
  if (bindingVsEntries.some(([subPath]) => !resolvedPaths.has(subPath))) return false;
  return true;
}

function isCodedFixedValue(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return Array.isArray(record.coding)
    || (typeof record.system === 'string' && typeof record.code === 'string');
}

function matchesFixedSliceDiscriminatorValue(
  value: unknown,
  constraint: unknown,
  matchesPattern: PatternMatcher,
): boolean {
  return valuesMatch(value, constraint)
    || (isCodedFixedValue(constraint) && matchesPattern(value, constraint));
}
