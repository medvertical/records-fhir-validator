import type { SlicingDiscriminator } from '../core/structure-definition-types.js';
import type { SliceDefinition } from './slice-types.js';
import {
  candidateChildConstraintPaths, normalizeChildConstraintPath, normalizeDiscriminatorPath,
  resourceOfTypeFilterAllowsSlice, splitResolveDiscriminatorPath,
} from './slice-discriminator-path.js';
import { resolvedCodeDiscriminatorHasEvidence } from './slice-resolved-code-discriminator.js';
import { getValueAtPath, valuesMatch } from './slice-utils.js';
import { getTypeSpecsForDiscriminator, stripCanonicalVersion } from './slice-type-discriminator.js';

export function sliceHasDiscriminatorEvidence(
  slice: SliceDefinition,
  discriminator: SlicingDiscriminator,
): boolean {
  const path = normalizeDiscriminatorPath(discriminator.path);
  const childPath = normalizeChildConstraintPath(path);
  if (isProhibitedEmptyWholeElementSlice(slice, discriminator.type, path)) return true;
  if (discriminator.type === 'type') return getTypeSpecsForDiscriminator(slice, path).length > 0;
  if (discriminator.type === 'profile') {
    return getTypeSpecsForDiscriminator(slice, path).some(spec => (
      (spec.profile?.length ?? 0) > 0 || (spec.targetProfile?.length ?? 0) > 0
    ));
  }
  if (discriminator.type === 'exists') {
    const resolveStep = splitResolveDiscriminatorPath(path);
    if (!resolveStep) return getExistsDiscriminatorExpectation(slice, path) !== undefined;
    if (getExistsDiscriminatorExpectation(slice, resolveStep.remainder || '$this') !== undefined) return true;
    return candidateChildConstraintPaths(childPath).some(candidate => (
      slice.childMin?.has(candidate)
      || slice.childMax?.has(candidate)
      || slice.childFixed?.has(candidate)
      || slice.childPatterns?.has(candidate)
    ));
  }
  if (!resourceOfTypeFilterAllowsSlice(path, prop => getTypeSpecsForDiscriminator(slice, prop).map(s => s.code))) return false;
  if (path === 'url' && getExtensionProfileUrls(slice).length > 0) return true;
  if (hasResolvedTargetProfileEvidence(slice, discriminator.type, path)) return true;
  return hasDirectDiscriminatorEvidence(slice, path);
}

function hasResolvedTargetProfileEvidence(
  slice: SliceDefinition,
  discriminatorType: string,
  path: string,
): boolean {
  if (discriminatorType !== 'value' && discriminatorType !== 'pattern') return false;
  const resolvedCodeEvidence = resolvedCodeDiscriminatorHasEvidence(slice, path);
  if (resolvedCodeEvidence !== undefined) return resolvedCodeEvidence;
  if (!path.startsWith('resolve()')) return false;
  return getTypeSpecsForDiscriminator(slice, '$this')
    .some(spec => (spec.targetProfile?.length ?? 0) > 0);
}

/** Presence identifies a slice only when that exact element is required or prohibited. */
export function getExistsDiscriminatorExpectation(
  slice: SliceDefinition,
  path: string,
): boolean | undefined {
  const childPath = normalizeChildConstraintPath(path);
  const minimum = !childPath || childPath === '$this'
    ? slice.min
    : slice.childMin && getChildConstraint(slice.childMin, childPath);
  const maximum = !childPath || childPath === '$this'
    ? slice.max === '0' ? 0 : undefined
    : slice.childMax && getChildConstraint(slice.childMax, childPath);
  const required = typeof minimum === 'number' && Number.isInteger(minimum) && minimum >= 1;
  const prohibited = maximum === 0;
  return required === prohibited ? undefined : required;
}

export function usesDirectExistsDiscrimination(discriminators: SlicingDiscriminator[]): boolean {
  return discriminators.some(discriminator => discriminator.type === 'exists'
    && !splitResolveDiscriminatorPath(normalizeDiscriminatorPath(discriminator.path)));
}

export function getChildConstraint(map: Map<string, unknown>, requestedPath: string): unknown | undefined {
  const matches = getChildConstraints(map, requestedPath);
  if (matches.length === 0) return undefined;
  return matches.every(value => valuesMatch(value, matches[0])) ? matches[0] : undefined;
}

/**
 * All constraint values whose key resolves to the requested path once slice
 * labels are stripped. A discriminator path that crosses a resliced repeating
 * element (e.g. `code.coding.code` where `coding` has sub-slices each fixing
 * `code`) legitimately yields several distinct values — the union identifies
 * the slice, so conflicts must not collapse to "no constraint".
 */
export function getChildConstraints(map: Map<string, unknown>, requestedPath: string): unknown[] {
  if (map.has(requestedPath)) return [map.get(requestedPath)];
  return Array.from(map.entries())
    .filter(([candidate]) => stripSliceLabels(candidate) === requestedPath)
    .map(([, value]) => value);
}

function isSlicedDescendantKey(key: string, prefix: string): boolean {
  return key.startsWith(prefix) && key.slice(prefix.length).includes(':');
}

function hasSlicedDescendantUnder(slice: SliceDefinition, childPath: string): boolean {
  const prefix = `${childPath}.`;
  return [slice.childFixed, slice.childPatterns, slice.childBindingCodes, slice.childBindingValueSets]
    .some(map => map !== undefined && Array.from(map.keys()).some(key => isSlicedDescendantKey(key, prefix)));
}

function isEligibleUnslicedDescendantKey(
  slice: SliceDefinition,
  key: string,
  childPath: string,
): boolean {
  const prefix = `${childPath}.`;
  if (!key.startsWith(prefix) || key.slice(prefix.length).includes(':')) return false;
  const subPath = key.slice(prefix.length);
  if (subPath === 'coding' || subPath.startsWith('coding.')) return true;
  return (slice.childMin?.get(key) ?? 0) >= 1;
}

export function getUnslicedDescendantConstraints<T>(
  map: ReadonlyMap<string, T> | undefined,
  childPath: string,
  slice?: SliceDefinition,
): Array<[string, T]> {
  if (!map || !childPath || childPath === '$this') return [];
  if (slice && hasSlicedDescendantUnder(slice, childPath)) return [];
  const prefix = `${childPath}.`;
  const entries: Array<[string, T]> = [];
  for (const [key, value] of map.entries()) {
    if (slice
      ? isEligibleUnslicedDescendantKey(slice, key, childPath)
      : (key.startsWith(prefix) && !key.slice(prefix.length).includes(':'))) {
      entries.push([key.slice(prefix.length), value]);
    }
  }
  return entries;
}

export function hasUnslicedDescendantConstraint(
  slice: SliceDefinition,
  childPath: string,
  options: { includeUnexpandedBindings?: boolean } = {},
): boolean {
  if (!childPath || childPath === '$this') return false;
  if (hasSlicedDescendantUnder(slice, childPath)) return false;
  if (getUnslicedDescendantConstraints(slice.childFixed, childPath, slice).length > 0) return true;
  if (getUnslicedDescendantConstraints(slice.childPatterns, childPath, slice).length > 0) return true;
  if (getUnslicedDescendantConstraints(slice.childBindingCodes, childPath, slice).length > 0) return true;
  return Boolean(
    options.includeUnexpandedBindings
    && getUnslicedDescendantConstraints(slice.childBindingValueSets, childPath, slice).length > 0,
  );
}

/**
 * A binding discriminates only through the codes its value set expands to. A
 * value set with no local expansion (MDC clock types) leaves the slice
 * unverifiable rather than unmatched; the reference validator accepts the
 * element offline too.
 */
export function hasDirectDiscriminatorEvidence(slice: SliceDefinition, path: string): boolean {
  const normalizedChildPath = normalizeChildConstraintPath(path);
  for (const candidate of candidateChildConstraintPaths(normalizedChildPath)) {
    if (slice.childFixed && getChildConstraints(slice.childFixed, candidate).length > 0) return true;
    if (slice.childPatterns && getChildConstraints(slice.childPatterns, candidate).length > 0) return true;
    if (slice.childBindingCodes?.has(candidate)) return true;
  }
  if (hasUnslicedDescendantConstraint(slice, normalizedChildPath)) return true;
  if ((!normalizedChildPath || normalizedChildPath === '$this') && hasWholeElementChildConstraintEvidence(slice)) {
    return true;
  }
  const fixed = slice.fixed === undefined ? null : getValueAtPath(slice.fixed, path);
  if (fixed !== null && fixed !== undefined) return true;
  const pattern = slice.pattern === undefined ? null : getValueAtPath(slice.pattern, path);
  if (pattern !== null && pattern !== undefined) return true;
  return (slice.bindingCodes?.size ?? 0) > 0;
}

export function hasUnresolvedChildBindingDiscriminator(
  slice: SliceDefinition,
  discriminator: SlicingDiscriminator,
): boolean {
  if (discriminator.type !== 'value' && discriminator.type !== 'pattern') return false;
  const normalizedChildPath = normalizeChildConstraintPath(discriminator.path);
  const paths = candidateChildConstraintPaths(normalizedChildPath);
  const directUnresolved = paths.some(path => slice.childBindingValueSets?.has(path)
    && !slice.childBindingCodes?.get(path)?.size
    && !paths.some(candidate =>
      (slice.childFixed && getChildConstraints(slice.childFixed, candidate).length > 0)
      || (slice.childPatterns && getChildConstraints(slice.childPatterns, candidate).length > 0)));
  if (directUnresolved) return true;
  if (normalizedChildPath === '$this') return false;
  if (hasDirectDiscriminatorEvidence(slice, discriminator.path)) return false;
  return getUnslicedDescendantConstraints(slice.childBindingValueSets, normalizedChildPath)
    .some(([subPath]) => !slice.childBindingCodes?.get(`${normalizedChildPath}.${subPath}`)?.size);
}

export function isProhibitedEmptyWholeElementSlice(
  slice: SliceDefinition,
  discriminatorType: string,
  path: string,
): boolean {
  if (slice.max !== '0') return false;
  if (discriminatorType !== 'pattern' && discriminatorType !== 'value') return false;
  if (path && path !== '$this') return false;
  return !hasMeaningfulValue(slice.pattern)
    && !hasMeaningfulValue(slice.fixed)
    && (slice.childPatterns?.size ?? 0) === 0
    && (slice.childFixed?.size ?? 0) === 0
    && (slice.bindingCodes?.size ?? 0) === 0
    && !slice.bindingValueSet;
}

export function extensionProfileUrlMatches(value: unknown, slice: SliceDefinition): boolean {
  return typeof value === 'string'
    && getExtensionProfileUrls(slice).some(url => stripCanonicalVersion(value) === stripCanonicalVersion(url));
}

export function matchChildBindingDiscriminator(
  slice: SliceDefinition,
  childPath: string,
  elementValue: unknown,
  matchesCodes: (value: unknown, codes: Set<string>) => boolean,
): boolean | null {
  for (const path of candidateChildConstraintPaths(childPath)) {
    const codes = slice.childBindingCodes?.get(path);
    if (codes?.size) return matchesCodes(elementValue, codes);
    if (slice.childBindingValueSets?.has(path)) return false;
  }
  return null;
}

export function matchWholeElementChildConstraints(
  elementValue: unknown,
  slice: SliceDefinition,
  matchesPatternFn: (value: unknown, pattern: unknown) => boolean,
  matchesBindingFn?: (value: unknown, codes: Set<string>) => boolean,
): boolean | null {
  const hasRequired = hasRequiredWholeElementChildConstraint(slice);
  let hasConstraint = false;
  for (const [childPath, childPattern] of slice.childPatterns ?? []) {
    if (!isWholeElementChildConstraintKey(childPath)) continue;
    hasConstraint = true;
    const actual = getChildConstraintValue(elementValue, childPath);
    if (hasRequired && isOptionalChildConstraint(slice, childPath) && (actual === undefined || actual === null)) continue;
    if (!matchesPatternFn(actual, childPattern)) return false;
  }
  for (const [childPath, childFixed] of slice.childFixed ?? []) {
    if (!isWholeElementChildConstraintKey(childPath)) continue;
    hasConstraint = true;
    const actual = getChildConstraintValue(elementValue, childPath);
    if (hasRequired && isOptionalChildConstraint(slice, childPath) && (actual === undefined || actual === null)) continue;
    if (!matchesPatternFn(actual, childFixed)) return false;
  }
  if (matchesBindingFn) {
    for (const [childPath, codes] of slice.childBindingCodes ?? []) {
      if (codes.size === 0 || !isWholeElementChildConstraintKey(childPath)) continue;
      hasConstraint = true;
      const actual = getChildConstraintValue(elementValue, childPath);
      if (hasRequired && isOptionalChildConstraint(slice, childPath) && (actual === undefined || actual === null)) continue;
      if (!matchesBindingFn(actual, codes)) return false;
    }
  }
  return hasConstraint ? true : null;
}

export function isWholeElementChildConstraintKey(key: string): boolean {
  return key.split('.').every(segment => {
    const colon = segment.indexOf(':');
    if (colon === -1) return true;
    const base = segment.slice(0, colon);
    const label = segment.slice(colon + 1);
    return base.endsWith('[x]') && label.startsWith(base.slice(0, -3));
  });
}

function hasWholeElementChildConstraintEvidence(slice: SliceDefinition): boolean {
  if (slice.bindingValueSet && !slice.bindingCodes?.size) return false;
  for (const key of slice.childFixed?.keys() ?? []) {
    if (isWholeElementChildConstraintKey(key)) return true;
  }
  for (const key of slice.childPatterns?.keys() ?? []) {
    if (isWholeElementChildConstraintKey(key)) return true;
  }
  for (const [key, codes] of slice.childBindingCodes?.entries() ?? []) {
    if (codes.size > 0 && isWholeElementChildConstraintKey(key)) return true;
  }
  return false;
}

function hasRequiredWholeElementChildConstraint(slice: SliceDefinition): boolean {
  if (!slice.childMin?.size) return false;
  for (const key of slice.childPatterns?.keys() ?? []) {
    if (isWholeElementChildConstraintKey(key) && (slice.childMin.get(key) ?? 0) >= 1) return true;
  }
  for (const key of slice.childFixed?.keys() ?? []) {
    if (isWholeElementChildConstraintKey(key) && (slice.childMin.get(key) ?? 0) >= 1) return true;
  }
  for (const [key, codes] of slice.childBindingCodes?.entries() ?? []) {
    if (codes.size > 0 && isWholeElementChildConstraintKey(key) && (slice.childMin.get(key) ?? 0) >= 1) return true;
  }
  return false;
}

function isOptionalChildConstraint(slice: SliceDefinition, childPath: string): boolean {
  return (slice.childMin?.get(childPath) ?? 0) < 1;
}

/**
 * Child constraint keys can carry slice labels from the defining profile
 * (e.g. "value[x]:valueCodeableConcept"), which never appear in instance
 * JSON. Resolve those through the concrete choice property they name.
 */
function getChildConstraintValue(elementValue: unknown, childPath: string): unknown {
  const direct = getValueAtPath(elementValue, childPath);
  if (direct !== undefined && direct !== null) return direct;

  const normalized = childPath
    .split('.')
    .map(segment => normalizeSliceLabeledSegment(segment))
    .join('.');
  return normalized === childPath ? direct : getValueAtPath(elementValue, normalized);
}

function normalizeSliceLabeledSegment(segment: string): string {
  const labelStart = segment.indexOf(':');
  if (labelStart === -1) return segment;
  const base = segment.slice(0, labelStart);
  const label = segment.slice(labelStart + 1);
  if (base.endsWith('[x]') && label.startsWith(base.slice(0, -3))) return label;
  return base;
}

function getExtensionProfileUrls(slice: SliceDefinition): string[] {
  return (slice.type ?? [])
    .filter(type => type.code === 'Extension')
    .flatMap(type => type.profile ?? []);
}

function hasMeaningfulValue(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value as Record<string, unknown>).length > 0;
  return true;
}

function stripSliceLabels(path: string): string {
  return path.split('.').map(segment => segment.split(':')[0]).join('.');
}
