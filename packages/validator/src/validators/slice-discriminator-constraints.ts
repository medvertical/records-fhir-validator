import { snapshotTargetProfileSource, type ProfileReferenceSource } from '../core/profile-reference-package-inventory.js';
import type { ElementDefinition, SlicingDefinition, SlicingDiscriminator, StructureDefinition } from '../core/structure-definition-types.js';
import { logger } from '../logger.js';
import { validationFailureMetadata } from '../utils/sensitive-logging-metadata.js';
import { datatypeConformingSlices, prepareDatatypeProfileConformance, prepareResourceProfileConformance, sliceInstanceEvidence, type SliceProfileConformanceContext } from './slice-datatype-conformance.js';
import { declaredProfileAncestryContains, type TypeProfileResolverFn } from './slice-info-inheritance.js';
import { getNonEmptyString, getProfileElements } from './slice-info-input.js';
import type { ReferenceResolver, ResolvedCodeDiscriminatorEvidence, SliceDefinition } from './slice-preparation-scope.js';
import { getTypeSpecsForDiscriminator, stripCanonicalVersion } from './slice-type-discriminator.js';
import { candidateChildConstraintPaths, normalizeChildConstraintPath, normalizeDiscriminatorPath, resourceOfTypeFilterAllowsSlice, splitResolveDiscriminatorPath } from './slice-type-shapes.js';
import { extractFixedFromElement, extractPatternFromElement, getValueAtPath, valuesMatch } from './slice-utils.js';

export type ResolvedCodeDefinitionResolver = (url: string, source: ProfileReferenceSource) => Promise<StructureDefinition | null>;

/** Target resource assertions must never become Reference child constraints. */
export async function loadResolvedCodeDiscriminatorEvidence(
  slice: SliceDefinition,
  resolver: TypeProfileResolverFn,
  element?: ElementDefinition,
  profileDefinition?: StructureDefinition,
  resolveOwnedDefinition?: ResolvedCodeDefinitionResolver,
): Promise<void> {
  const evidence = new Map<string, ResolvedCodeDiscriminatorEvidence>();
  for (const discriminator of slice.discriminator ?? []) {
    if (discriminator.type !== 'value' && discriminator.type !== 'pattern') continue;
    const step = splitResolveDiscriminatorPath(discriminator.path);
    if (!step || !isSupportedCodePath(step.remainder) || evidence.has(evidenceKey(step.referencePath, step.remainder))) continue;
    const profiles = getTypeSpecsForDiscriminator(slice, step.referencePath)
      .flatMap(type => type.targetProfile ?? []);
    const entry: ResolvedCodeDiscriminatorEvidence = {
      fixedValues: [], patterns: [], complete: profiles.length > 0 && (resolver !== null || resolveOwnedDefinition !== undefined),
    };
    for (const profile of profiles) {
      if (!resolver && !resolveOwnedDefinition) break;
      try {
        const declaration = element && (step.referencePath === '$this' ? element
          : profileDefinition?.snapshot?.element.find(child => child.id === `${element.id}.${step.referencePath}`));
        const issuedType = declaration?.type?.find(type => type.targetProfile?.includes(profile));
        const source = issuedType && profileDefinition
          ? snapshotTargetProfileSource(issuedType, profileDefinition) : profileDefinition;
        const definition = resolveOwnedDefinition && source
          ? await resolveOwnedDefinition(profile, source) : await resolver?.(profile);
        const [canonical, requestedVersion] = profile.split('|');
        if (!definition || definition.url !== canonical
          || (requestedVersion !== undefined && definition.version !== requestedVersion)) {
          entry.complete = false;
          continue;
        }
        const root = getNonEmptyString(definition.type);
        if (step.remainder === 'code.coding') {
          const patterns = root && requiredCodingPatterns(definition, root);
          if (patterns) entry.patterns.push(patterns);
          else entry.complete = false;
          continue;
        }
        const code = definition && root
          ? getProfileElements(definition).find(element => element.path === `${root}.code`)
          : undefined;
        const fixed = code && extractFixedFromElement(code);
        const pattern = code && extractPatternFromElement(code);
        if (fixed !== undefined) entry.fixedValues.push(fixed);
        else if (pattern !== undefined) entry.patterns.push(pattern);
        else entry.complete = false;
      } catch {
        entry.complete = false;
      }
    }
    evidence.set(evidenceKey(step.referencePath, step.remainder), entry);
  }
  if (evidence.size > 0) slice.resolvedCodeDiscriminators = evidence;
}

export function resolvedCodeDiscriminatorHasEvidence(
  slice: SliceDefinition,
  path: string,
): boolean | undefined {
  const step = splitResolveDiscriminatorPath(path);
  if (!step || !isSupportedCodePath(step.remainder)) return undefined;
  const evidence = slice.resolvedCodeDiscriminators?.get(evidenceKey(step.referencePath, step.remainder));
  return evidence?.complete === true
    && (evidence.fixedValues.length > 0 || evidence.patterns.length > 0);
}

export function matchResolvedCodeDiscriminator(
  resolved: unknown,
  slice: SliceDefinition,
  referencePath: string,
  discriminatorType: string,
  matchesPattern: (value: unknown, pattern: unknown) => boolean,
  codePath = 'code',
): boolean {
  const evidence = slice.resolvedCodeDiscriminators?.get(evidenceKey(referencePath, codePath));
  if (!evidence?.complete) return false;
  const code = getValueAtPath(resolved, codePath);
  return evidence.patterns.some(pattern => matchesPattern(code, pattern))
    || evidence.fixedValues.some(fixed => discriminatorType === 'pattern'
      ? matchesPattern(code, fixed)
      : valuesMatch(code, fixed));
}

/**
 * Missing target evidence cannot erase an independently known violation of
 * every allowed slice's required literal Reference child. This is a profile
 * rejection; logical and display-only References remain valid base shapes.
 */
export function requiredReferencePrecludesSlice(element: unknown, slice: SliceDefinition): boolean {
  return (slice.discriminator ?? []).some(discriminator => {
      if (discriminator.type !== 'value' && discriminator.type !== 'pattern') return false;
      const step = splitResolveDiscriminatorPath(discriminator.path);
      if (!step || !isSupportedCodePath(step.remainder)) return false;
      const childPath = step.referencePath === '$this'
        ? 'reference' : `${step.referencePath}.reference`;
      if ((slice.childMin?.get(childPath) ?? 0) < 1) return false;
      return hasKnownMissingLiteralChild(getValueAtPath(element, step.referencePath));
    });
}

export type ResolvedCodeMatchEvidence = 'matched' | 'nonmember' | 'unknown';

export function usesResolvedCodeDiscrimination(discriminators: SlicingDiscriminator[]): boolean {
  return discriminators.some(discriminator => (discriminator.type === 'value' || discriminator.type === 'pattern')
    && isSupportedCodePath(splitResolveDiscriminatorPath(discriminator.path)?.remainder));
}

/** Missing metadata or a target cannot prove nonmembership. A read target's missing code can. */
export function assessResolvedCodeDiscriminator(
  element: unknown,
  slice: SliceDefinition,
  discriminator: SlicingDiscriminator,
  resolver: ReferenceResolver | null,
  matchesPattern: (value: unknown, pattern: unknown) => boolean,
): ResolvedCodeMatchEvidence | null {
  const step = splitResolveDiscriminatorPath(discriminator.path);
  if ((discriminator.type !== 'value' && discriminator.type !== 'pattern') || !step || !isSupportedCodePath(step.remainder)) return null;
  if (!resolvedCodeDiscriminatorHasEvidence(slice, discriminator.path)) return 'unknown';
  const candidates = referenceCandidates(element, step.referencePath);
  let unknown = candidates.length === 0;
  for (const candidate of candidates) {
    const target = readTarget(candidate, resolver);
    if (target === null) unknown = true;
    else if (matchResolvedCodeDiscriminator(target, slice, step.referencePath, discriminator.type, matchesPattern, step.remainder)) return 'matched';
  }
  return unknown ? 'unknown' : 'nonmember';
}

export function resolvedCodeTargetIsUnavailable(
  element: unknown,
  discriminator: SlicingDiscriminator,
  resolver: ReferenceResolver | null,
): boolean {
  const step = splitResolveDiscriminatorPath(discriminator.path);
  if ((discriminator.type !== 'value' && discriminator.type !== 'pattern') || !step || !isSupportedCodePath(step.remainder)) return false;
  const candidates = referenceCandidates(element, step.referencePath);
  return candidates.length === 0 || candidates.some(candidate => readTarget(candidate, resolver) === null);
}

function referenceCandidates(element: unknown, referencePath: string): unknown[] {
  const value = referencePath === '$this' ? element : getValueAtPath(element, referencePath);
  return Array.isArray(value) ? value : [value];
}

function readTarget(referenceValue: unknown, resolver: ReferenceResolver | null): unknown | null {
  const reference = typeof referenceValue === 'string' ? referenceValue
    : typeof referenceValue === 'object' && referenceValue !== null && !Array.isArray(referenceValue)
      ? (referenceValue as Record<string, unknown>).reference : undefined;
  if (typeof reference !== 'string' || !reference || !resolver) return null;
  try { return resolver(reference) ?? null; } catch { return null; }
}

function hasKnownMissingLiteralChild(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype) return false;
  // A primitive sidecar can supply an element without its literal value.
  // Neither that shape nor accessor/inherited fields proves child absence.
  if ('reference' in value || '_reference' in value) return false;
  return true;
}

function isSupportedCodePath(path: string | undefined): boolean {
  return path === 'code' || path === 'code.coding';
}

function evidenceKey(referencePath: string, codePath: string): string {
  return codePath === 'code' ? referencePath : `${referencePath}.${codePath}`;
}

/** Only required own snapshot assertions can identify a target's Coding collection. */
function requiredCodingPatterns(definition: StructureDefinition, root: string): unknown[] | null {
  const elements = definition.snapshot?.element;
  if (!elements?.length) return null;
  const path = `${root}.code.coding`;
  const bases = elements.filter(element => element.path === path && !element.sliceName);
  if (bases.length !== 1) return null;
  const base = bases[0];
  const rootCodes = elements.filter(element => element.path === `${root}.code` && !element.sliceName);
  if (rootCodes.length !== 1 || (rootCodes[0].min ?? 0) < 1) return null;
  const rootCode = rootCodes[0];
  if (!base.id || elements.filter(element => element.id === base.id).length !== 1
    || (rootCode.id && elements.filter(element => element.id === rootCode.id).length !== 1)) return null;
  const rootPattern = rootCode && (extractPatternFromElement(rootCode) ?? extractFixedFromElement(rootCode));
  const projected = rootPattern && getValueAtPath(rootPattern, 'coding');
  if (Array.isArray(projected) && projected.length) return projected;
  const direct = extractPatternFromElement(base) ?? extractFixedFromElement(base);
  if (direct !== undefined && (base.min ?? 0) >= 1) return [direct];
  const required = elements.filter(element => element.path === path && element.sliceName
    && element.id === `${base.id}:${element.sliceName}` && (element.min ?? 0) >= 1);
  if (!required.length || required.some(element => elements.filter(candidate => candidate.id === element.id).length !== 1)) return null;
  const patterns = required.map(element => extractPatternFromElement(element) ?? extractFixedFromElement(element));
  return patterns.every(pattern => pattern !== undefined) ? patterns : null;
}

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

const CODEABLE_REFERENCE_KEYS = new Set(['id', 'extension', 'concept', 'reference', '_reference']);

export function unwrapCodeableReferenceForBinding(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(unwrapCodeableReferenceForBinding);
  if (!isRecord(value) || 'coding' in value || 'code' in value || !isRecord(value.concept)) return value;
  if (!Object.keys(value).every(key => CODEABLE_REFERENCE_KEYS.has(key))) return value;
  return value.concept;
}

export function childBindingPathApplies(
  relativePath: string,
  rawDiscriminatorPaths: readonly string[],
): boolean {
  const strippedRelative = stripSliceLabels(relativePath);
  const concreteRelative = normalizeChoiceLabeledPath(relativePath);
  const isChoiceSlice = strippedRelative !== concreteRelative;

  for (const rawPath of rawDiscriminatorPaths) {
    if (!rawPath || rawPath === '$this' || rawPath.startsWith('resolve()')) continue;
    const trimmed = rawPath.startsWith('$this.') ? rawPath.slice('$this.'.length) : rawPath;
    const definitionPath = normalizeChildConstraintPath(trimmed);
    const instancePath = normalizeChoiceInstancePath(trimmed);
    const isSpecificChoice = instancePath !== definitionPath;

    if (isSpecificChoice) {
      if (isChoiceSlice) {
        if (concreteRelative === instancePath || instancePath.startsWith(`${concreteRelative}.`)) return true;
      } else if (strippedRelative === definitionPath || definitionPath.startsWith(`${strippedRelative}.`)) {
        return true;
      }
      continue;
    }

    if (
      concreteRelative === instancePath
      || instancePath.startsWith(`${concreteRelative}.`)
      || strippedRelative === definitionPath
      || definitionPath.startsWith(`${strippedRelative}.`)
    ) {
      return true;
    }
  }
  return false;
}

function normalizeChoiceInstancePath(path: string): string {
  return path.replace(
    /([A-Za-z][A-Za-z0-9]*)\.ofType\((?:FHIR\.)?([A-Za-z][A-Za-z0-9]*)\)/g,
    (_match, property: string, type: string) => `${property}${type[0].toUpperCase()}${type.slice(1)}`,
  );
}

function normalizeChoiceLabeledPath(path: string): string {
  return path
    .split('.')
    .map(segment => normalizeSliceLabeledSegment(segment))
    .join('.');
}

function getMatchingChildBindingEntries<T>(
  map: ReadonlyMap<string, T> | undefined,
  candidateDefPath: string,
  rawDiscriminatorPath?: string,
): Array<[string, T]> {
  if (!map || map.size === 0) return [];
  if (map.has(candidateDefPath)) return [[candidateDefPath, map.get(candidateDefPath)!]];

  const rawTrimmed = rawDiscriminatorPath
    ? (rawDiscriminatorPath.startsWith('$this.') ? rawDiscriminatorPath.slice('$this.'.length) : rawDiscriminatorPath)
    : candidateDefPath;
  const instanceTarget = normalizeChoiceInstancePath(rawTrimmed);
  const definitionTarget = normalizeChildConstraintPath(rawTrimmed);
  const isSpecificChoice = instanceTarget !== definitionTarget && candidateDefPath === definitionTarget;

  const matches: Array<[string, T]> = [];
  for (const [key, value] of map.entries()) {
    const strippedKey = stripSliceLabels(key);
    const concreteKey = normalizeChoiceLabeledPath(key);
    const keyIsChoiceSlice = strippedKey !== concreteKey;
    if (isSpecificChoice) {
      if (keyIsChoiceSlice ? concreteKey === instanceTarget : strippedKey === candidateDefPath) {
        matches.push([key, value]);
      }
    } else if (concreteKey === candidateDefPath || strippedKey === candidateDefPath) {
      matches.push([key, value]);
    }
  }
  return matches;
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
    if (getMatchingChildBindingEntries(slice.childBindingCodes, candidate, path).some(([, codes]) => codes.size > 0)) {
      return true;
    }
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
  const directUnresolved = paths.some(path => {
    const bindingEntries = getMatchingChildBindingEntries(slice.childBindingValueSets, path, discriminator.path);
    if (bindingEntries.length === 0) return false;
    const hasUnresolvedEntry = bindingEntries.some(([key]) => !slice.childBindingCodes?.get(key)?.size);
    if (!hasUnresolvedEntry) return false;
    return !paths.some(candidate =>
      (slice.childFixed && getChildConstraints(slice.childFixed, candidate).length > 0)
      || (slice.childPatterns && getChildConstraints(slice.childPatterns, candidate).length > 0));
  });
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
  rawDiscriminatorPath?: string,
): boolean | null {
  const unwrapped = unwrapCodeableReferenceForBinding(elementValue);
  for (const path of candidateChildConstraintPaths(childPath)) {
    const codeEntries = getMatchingChildBindingEntries(slice.childBindingCodes, path, rawDiscriminatorPath)
      .filter(([, codes]) => codes.size > 0);
    if (codeEntries.length > 0) {
      return codeEntries.some(([, codes]) => matchesCodes(unwrapped, codes));
    }
    if (getMatchingChildBindingEntries(slice.childBindingValueSets, path, rawDiscriminatorPath).length > 0) {
      return false;
    }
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
      if (!matchesBindingFn(unwrapCodeableReferenceForBinding(actual), codes)) return false;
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

type ProfileResolverFn = (profileUrl: string) => Promise<Pick<StructureDefinition, 'type' | 'snapshot'> | null>;

/**
 * A slice typed only `Resource` names its type through its profile
 * (`Bundle.entry:Composition.resource` → ch-core-composition → Composition),
 * and the reference validator places an entry by conformance to that profile,
 * whether or not the entry declares it. This pre-pass resolves the type every
 * slice admits and parks, per instance value, the one slice whose type the
 * value has, so the synchronous matcher can place an entry that declares no
 * profile; the entry is then held to that profile's rules like any other.
 * A type two slices share decides nothing. The owning slicing invocation
 * isolates this evidence from concurrent checks.
 */

const GENERIC_TYPES = new Set(['Resource', 'DomainResource']);

export async function prepareSliceProfileTypes(
  elements: unknown[],
  slices: SliceDefinition[],
  slicing: SlicingDefinition,
  resolveProfile: ProfileResolverFn | null,
  context: SliceProfileConformanceContext = {},
): Promise<void> {
  if (!resolveProfile) return;
  await prepareDatatypeProfileConformance(elements, slices, slicing, resolveProfile, context);
  const paths = (slicing.discriminator ?? [])
    .filter(discriminator => discriminator.type === 'profile')
    .map(discriminator => normalizeDiscriminatorPath(discriminator.path || '$this'))
    .filter(path => !path.includes('resolve()'));

  for (const path of paths) {
    await prepareResourceProfileConformance(elements, slices, path, resolveProfile, context);
    const slicesByType = new Map<string, Set<string>>();
    let resolvedAny = false;
    let unresolved = false;
    for (const slice of slices) {
      const admitted = await admittedTypes(slice, path, resolveProfile);
      resolvedAny ||= admitted.fromProfile;
      unresolved ||= admitted.unresolved;
      for (const type of admitted.types) slicesByType.set(type, (slicesByType.get(type) ?? new Set()).add(slice.sliceName));
    }
    // A slice whose profile could not be read may admit the type as well.
    if (!resolvedAny || unresolved) continue;
    for (const element of elements) {
      const value = !path || path === '$this' ? element : getValueAtPath(element, path);
      for (const candidate of Array.isArray(value) ? value : [value]) {
        if (!isRecord(candidate) || typeof candidate.resourceType !== 'string') continue;
        const owners = slicesByType.get(candidate.resourceType);
        if (owners?.size === 1) sliceInstanceEvidence().typedSlice.set(candidate, [...owners][0]);
      }
    }
  }
}

/** The slice whose admitted type only this value's resource type matches. */
export function sliceTypedByProfile(value: unknown): string | undefined {
  return typeof value === 'object' && value !== null ? sliceInstanceEvidence().typedSlice.get(value) : undefined;
}

async function admittedTypes(
  slice: SliceDefinition,
  path: string,
  resolveProfile: ProfileResolverFn,
): Promise<{ types: Set<string>; fromProfile: boolean; unresolved: boolean }> {
  const types = new Set<string>();
  let fromProfile = false;
  let unresolved = false;
  for (const spec of getTypeSpecsForDiscriminator(slice, path)) {
    if (spec.code && !GENERIC_TYPES.has(spec.code)) {
      types.add(spec.code);
      continue;
    }
    for (const profile of spec.profile ?? []) {
      let type: unknown;
      try {
        type = (await resolveProfile(profile))?.type;
      } catch {
        type = undefined;
      }
      if (typeof type === 'string' && !GENERIC_TYPES.has(type)) {
        types.add(type);
        fromProfile = true;
      } else if (typeof type !== 'string') {
        unresolved = true;
      }
    }
  }
  return { types, fromProfile, unresolved };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export type ReferenceResolverFn = ((ref: string) => unknown | null) | null;
type PatternMatcherFn = ((value: unknown, pattern: unknown) => boolean) | null;

export function matchProfileDiscriminator(
  element: unknown,
  slice: SliceDefinition,
  path: string,
  referenceResolver: ReferenceResolverFn,
  allSlices?: SliceDefinition[],
  matchesPattern?: PatternMatcherFn,
  // After `item.resolve()` the value is read on the resolved target while the
  // identifying type constraint still sits on `item` in the slice definition.
  typeSpecPath: string = path,
): boolean {
  const typeSpecs = getTypeSpecsForDiscriminator(slice, typeSpecPath);
  if (typeSpecs.length === 0) return false;

  const value = getValueAtPath(element, path);
  const values = Array.isArray(value) ? value : [value];
  // A profile discriminator on a primitive below the slice (e.g. a profiled
  // primitive child or eu.imaging's `system` discriminator) checks direct
  // constraints at `path` first and otherwise falls back to sibling slice
  // constraints on the owning datatype.
  if (path !== '$this' && matchesPattern && values.every(isPrimitiveValue)) {
    const fixedAtPath = slice.childFixed?.get(path);
    const patternAtPath = slice.childPatterns?.get(path);
    if (fixedAtPath !== undefined || patternAtPath !== undefined) {
      return values.some(candidate =>
        (fixedAtPath === undefined || matchesPattern(candidate, fixedAtPath))
        && (patternAtPath === undefined || matchesPattern(candidate, patternAtPath)));
    }
    const conforms = matchWholeElementChildConstraints(element, slice, matchesPattern);
    if (conforms !== null) return conforms;
  }

  const requiredProfiles: string[] = [];
  const allowedTypeCodes: string[] = [];
  for (const typeSpec of typeSpecs) {
    if (typeSpec.code) allowedTypeCodes.push(typeSpec.code);
    if (typeSpec.profile && typeSpec.profile.length > 0) requiredProfiles.push(...typeSpec.profile);
    if (typeSpec.targetProfile && typeSpec.targetProfile.length > 0) requiredProfiles.push(...typeSpec.targetProfile);
  }

  return values.some(candidate => matchProfileValue(
    candidate,
    requiredProfiles,
    allowedTypeCodes,
    slice,
    typeSpecPath,
    path,
    referenceResolver,
    allSlices,
    matchesPattern ?? null,
  ));
}

function matchProfileValue(
  value: unknown,
  requiredProfiles: string[],
  allowedTypeCodes: string[],
  slice: SliceDefinition,
  typeSpecPath: string,
  discriminatorPath: string,
  referenceResolver: ReferenceResolverFn,
  allSlices?: SliceDefinition[],
  matchesPattern: PatternMatcherFn = null,
): boolean {
  if (!isObjectRecord(value)) return false;
  // Validation against the slice's profiles decides where it could, as in the reference validator.
  const validated = slice.validatedProfileConformance?.(value, requiredProfiles);
  if (validated !== undefined) return validated;
  const conforming = datatypeConformingSlices(value);
  if (conforming) return conforming.has(slice.sliceName);

  const meta = isObjectRecord(value.meta) ? value.meta : null;
  if (meta && requiredProfiles.length > 0) {
    const profiles = toProfileArray(meta.profile);
    if (profiles.some(profile => profileListContains(requiredProfiles, profile))) return true;
    // A declared profile DERIVED from the required one still conforms to it
    // (e.g. MHD Comprehensive.Folder vs the slice's Minimal.Folder).
    if (declaredProfileAncestryContains(value, requiredProfiles)) return true;
  }

  if (namesBaseDefinitionOf(requiredProfiles, value.resourceType)) return true;
  if (typeof value.reference === 'string' && referenceResolver && requiredProfiles.length > 0) {
    try {
      const referenced = referenceResolver(value.reference);
      if (isObjectRecord(referenced) && namesBaseDefinitionOf(requiredProfiles, referenced.resourceType)) return true;
      const referencedMeta = isObjectRecord(referenced) && isObjectRecord(referenced.meta)
        ? referenced.meta
        : null;
      if (referencedMeta) {
        const profiles = toProfileArray(referencedMeta.profile);
        if (profiles.some(profile => profileListContains(requiredProfiles, profile))) return true;
        if (declaredProfileAncestryContains(referenced, requiredProfiles)) return true;
      }
    } catch (error: unknown) {
      logger.debug(
        '[SlicingValidator] Reference resolver threw',
        validationFailureMetadata(error),
      );
    }
  }

  if (typeof value.resourceType === 'string' && allowedTypeCodes.length > 0) {
    if (allowedTypeCodes.includes(value.resourceType) &&
        typeCodesAreDistinguishing(slice, typeSpecPath, allSlices)) {
      return true;
    }
  }
  if (sliceTypedByProfile(value) === slice.sliceName) return true;

  // Datatype values (e.g. UsageContext) carry no meta.profile, so membership
  // in a datatype profile is decided by the profile's own pattern/fixed
  // constraints, merged into the slice's child maps at extraction time.
  if (matchesPattern && typeof value.resourceType !== 'string') {
    const childMatch = matchScopedChildConstraints(value, slice, discriminatorPath, matchesPattern);
    if (childMatch !== null) return childMatch;
  }

  return false;
}

/**
 * Evaluate child constraints scoped to `discriminatorPath`. When a slice
 * carries constraints under both `coding.*` and `text`, matching `coding` must
 * check constraints relative to `coding` rather than treating `coding` as the
 * whole slice root.
 */
function matchScopedChildConstraints(
  value: Record<string, unknown>,
  slice: SliceDefinition,
  discriminatorPath: string,
  matchesPatternFn: (value: unknown, pattern: unknown) => boolean,
): boolean | null {
  if (!discriminatorPath || discriminatorPath === '$this') {
    return matchWholeElementChildConstraints(value, slice, matchesPatternFn);
  }
  const prefix = `${discriminatorPath}.`;
  const scopedEntries: Array<{ key: string; subPath: string; expected: unknown }> = [];
  for (const [childPath, childPattern] of slice.childPatterns ?? []) {
    if (!childPath.startsWith(prefix)) continue;
    const subPath = childPath.slice(prefix.length);
    if (!isWholeElementChildConstraintKey(subPath)) continue;
    scopedEntries.push({ key: childPath, subPath, expected: childPattern });
  }
  for (const [childPath, childFixed] of slice.childFixed ?? []) {
    if (!childPath.startsWith(prefix)) continue;
    const subPath = childPath.slice(prefix.length);
    if (!isWholeElementChildConstraintKey(subPath)) continue;
    scopedEntries.push({ key: childPath, subPath, expected: childFixed });
  }
  if (scopedEntries.length === 0) return null;

  const hasRequired = scopedEntries.some(entry => (slice.childMin?.get(entry.key) ?? 0) >= 1);
  for (const entry of scopedEntries) {
    const actual = getValueAtPath(value, entry.subPath);
    if (hasRequired && (slice.childMin?.get(entry.key) ?? 0) < 1 && (actual === undefined || actual === null)) {
      continue;
    }
    if (!matchesPatternFn(actual, entry.expected)) return false;
  }
  return true;
}

const BASE_DEFINITION = /^http:\/\/hl7\.org\/fhir\/StructureDefinition\/([A-Z][A-Za-z]+)$/;

/** Every resource conforms to its own base definition, declared or not (CH eMed author:device). */
function namesBaseDefinitionOf(requiredProfiles: string[], resourceType: unknown): boolean {
  return typeof resourceType === 'string'
    && requiredProfiles.some(profile => profile.split('|')[0].match(BASE_DEFINITION)?.[1] === resourceType);
}

function typeCodesAreDistinguishing(
  currentSlice: SliceDefinition,
  path: string,
  allSlices?: SliceDefinition[],
): boolean {
  if (!allSlices || allSlices.length <= 1) return false;

  const currentCodes = collectTypeCodes(currentSlice, path);
  if (currentCodes.size === 0) return false;

  for (const otherSlice of allSlices) {
    if (otherSlice.sliceName === currentSlice.sliceName) continue;
    const otherCodes = collectTypeCodes(otherSlice, path);
    if (otherCodes.size === 0) continue;

    for (const code of currentCodes) {
      if (otherCodes.has(code)) return false;
    }
  }

  return true;
}

function collectTypeCodes(slice: SliceDefinition, path: string): Set<string> {
  const codes = new Set<string>();
  for (const t of getTypeSpecsForDiscriminator(slice, path)) {
    if (t.code) codes.add(t.code);
  }
  return codes;
}

export function toProfileArray(profile: unknown): string[] {
  if (Array.isArray(profile)) return profile.filter((p): p is string => typeof p === 'string');
  if (typeof profile === 'string') return [profile];
  return [];
}

export function profileListContains(profiles: string[], requestedProfile: string): boolean {
  return profiles.some(profile => profilesMatch(profile, requestedProfile));
}

function profilesMatch(left: string, right: string): boolean {
  if (left === right) return true;
  const leftPipe = left.indexOf('|');
  const rightPipe = right.indexOf('|');
  if (leftPipe !== -1 && rightPipe !== -1) {
    return false;
  }
  return stripCanonicalVersion(left) === stripCanonicalVersion(right);
}

function isPrimitiveValue(value: unknown): boolean {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
