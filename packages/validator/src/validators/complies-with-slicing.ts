const PATTERN_PREFIX = 'pattern';
const FIXED_PREFIX = 'fixed';

type ElementRecord = Record<string, unknown>;

interface Discriminator {
  type?: string;
  path?: string;
}

export interface DiscriminatorValue {
  type: string;
  path: string;
  fhirType: string;
  value: string;
  constraint?: { kind: 'fixed' | 'pattern'; value: unknown };
}

type DiscriminatorEvidence = DiscriminatorValue & { weakenedBinding?: true };

export interface SliceRecord {
  id: string;
  parentPath: string;
  sliceName: string;
  min?: number;
  max?: string;
  discriminatorCount: number;
  discriminatorValues: DiscriminatorValue[];
  weakenedBindings: DiscriminatorValue[];
}

export interface SlicingParent {
  parentPath: string;
  rules?: string;
  ordered: boolean;
  discriminators: Discriminator[];
  slices: SliceRecord[];
}

export function indexSlicingParents(elements: unknown): Map<string, SlicingParent> {
  const records = toElementRecords(elements);
  const parents = new Map<string, SlicingParent>();

  for (const element of records) {
    const parentPath = getNonEmptyString(element.id) ?? getNonEmptyString(element.path);
    const slicing = toRecord(element.slicing);
    if (!parentPath || !slicing || parents.has(parentPath)) continue;
    parents.set(parentPath, {
      parentPath,
      rules: getNonEmptyString(slicing.rules),
      ordered: slicing.ordered === true,
      discriminators: readDiscriminators(slicing.discriminator),
      slices: [],
    });
  }

  const seenSliceIds = new Set<string>();
  for (const element of records) {
    const id = getNonEmptyString(element.id);
    const sliceName = getNonEmptyString(element.sliceName);
    if (!id || !sliceName || seenSliceIds.has(id)) continue;

    const parentPath = id.slice(0, Math.max(id.lastIndexOf(':'), id.lastIndexOf('/')));
    const parent = parents.get(parentPath);
    if (!parent) continue;
    seenSliceIds.add(id);
    const evidence = extractDiscriminatorValues(element, records, parent.discriminators);
    parent.slices.push({
      id,
      parentPath,
      sliceName,
      min: typeof element.min === 'number' && Number.isFinite(element.min)
        ? element.min
        : undefined,
      max: getNonEmptyString(element.max),
      discriminatorCount: parent.discriminators.length,
      discriminatorValues: evidence.filter(value => !value.weakenedBinding),
      weakenedBindings: evidence.filter(value => value.weakenedBinding),
    });
  }

  return parents;
}

function extractDiscriminatorValues(
  sliceElement: ElementRecord,
  allElements: ElementRecord[],
  discriminators: Discriminator[],
): DiscriminatorEvidence[] {
  return discriminators.flatMap(discriminator => {
    const value = readDiscriminatorValue(sliceElement, allElements, discriminator);
    return value ? [value] : [];
  });
}

function readDiscriminatorValue(
  sliceElement: ElementRecord,
  allElements: ElementRecord[],
  discriminator: Discriminator,
): DiscriminatorEvidence | null {
  const type = discriminator.type ?? 'value';
  const path = discriminator.path ?? '';
  if (!path) return null;

  const target = findDiscriminatorTarget(sliceElement, allElements, path);
  if (type === 'exists') {
    return readExistsDiscriminator(target, type, path);
  }
  if (type === 'type') {
    return readTypeDiscriminator(target, type, path);
  }
  if (type === 'profile') {
    return readProfileDiscriminator(target, type, path);
  }

  const inline = readFixedOrPatternValue(sliceElement, path, true);
  if (inline) return { type, path, ...inline };
  const child = target === sliceElement
    ? null
    : readFixedOrPatternValue(target, path, false);
  if (child) return { type, path, ...child };

  // A required ValueSet can define the membership of a value/pattern slice.
  // A preferred or extensible binding cannot distinguish members.
  const binding = toRecord(target.binding);
  const canonical = getNonEmptyString(binding?.valueSet);
  const hasTarget = path === '$this' || target !== sliceElement;
  if (!hasTarget || !canonical || (type !== 'value' && type !== 'pattern')) return null;
  const bindingEvidence = { type, path, fhirType: 'ValueSet', value: canonical };
  if (binding?.strength === 'required') return bindingEvidence;
  if (binding?.strength === 'extensible' || binding?.strength === 'preferred' || binding?.strength === 'example') {
    return { ...bindingEvidence, weakenedBinding: true };
  }
  return null;
}

function findDiscriminatorTarget(
  sliceElement: ElementRecord,
  allElements: ElementRecord[],
  path: string,
): ElementRecord {
  if (path === '$this') return sliceElement;
  const sliceId = getNonEmptyString(sliceElement.id);
  if (!sliceId) return sliceElement;
  const normalizedPath = path.startsWith('$this.') ? path.slice(6) : path;
  const childId = `${sliceId}.${normalizedPath}`;
  return allElements.find(element => element.id === childId) ?? sliceElement;
}

function readFixedOrPatternValue(
  element: ElementRecord,
  path: string,
  pluckInlinePath: boolean,
): Pick<DiscriminatorValue, 'fhirType' | 'value' | 'constraint'> | null {
  for (const [key, rawConstraint] of Object.entries(element)) {
    const prefix = key.startsWith(PATTERN_PREFIX)
      ? PATTERN_PREFIX
      : key.startsWith(FIXED_PREFIX) ? FIXED_PREFIX : undefined;
    if (!prefix) continue;

    const raw = pluckInlinePath
      ? pluckPath(rawConstraint, path)
      : rawConstraint;
    const value = serializeDiscriminatorValue(raw);
    if (value === undefined) continue;
    return {
      fhirType: capitalize(key.slice(prefix.length)),
      value,
      constraint: { kind: prefix === FIXED_PREFIX ? 'fixed' : 'pattern', value: raw },
    };
  }
  return null;
}

function readExistsDiscriminator(
  element: ElementRecord,
  type: string,
  path: string,
): DiscriminatorValue | null {
  const exists = element.max === '0'
    ? false
    : typeof element.min === 'number' && element.min > 0 ? true : undefined;
  return exists === undefined
    ? null
    : { type, path, fhirType: 'Boolean', value: String(exists) };
}

function readTypeDiscriminator(
  element: ElementRecord,
  type: string,
  path: string,
): DiscriminatorValue | null {
  const codes = readTypeRecords(element)
    .flatMap(record => {
      const code = getNonEmptyString(record.code);
      return code ? [code] : [];
    })
    .sort();
  return codes.length === 0
    ? null
    : { type, path, fhirType: 'Code', value: codes.join(',') };
}

function readProfileDiscriminator(
  element: ElementRecord,
  type: string,
  path: string,
): DiscriminatorValue | null {
  const profiles = readTypeRecords(element)
    .flatMap(record => [
      ...readStringArray(record.profile),
      ...readStringArray(record.targetProfile),
    ])
    .map(stripCanonicalVersion)
    .sort();
  return profiles.length === 0
    ? null
    : { type, path, fhirType: 'Canonical', value: profiles.join(',') };
}

function pluckPath(value: unknown, path: string): unknown {
  const normalized = path === '$this'
    ? ''
    : path.startsWith('$this.') ? path.slice(6) : path;
  if (!normalized) return value;

  let current: unknown[] = [value];
  for (const part of normalized.split('.').filter(Boolean)) {
    current = current.flatMap(candidate => {
      if (Array.isArray(candidate)) {
        return candidate.flatMap(item => {
          const record = toRecord(item);
          return record && part in record ? [record[part]] : [];
        });
      }
      const record = toRecord(candidate);
      return record && part in record ? [record[part]] : [];
    });
    if (current.length === 0) return undefined;
  }
  const flattened = current.flatMap(candidate =>
    Array.isArray(candidate) ? candidate : [candidate]
  );
  return flattened.length === 1 ? flattened[0] : flattened;
}

function serializeDiscriminatorValue(value: unknown): string | undefined {
  if (
    typeof value === 'string'
    || typeof value === 'number'
    || typeof value === 'boolean'
  ) {
    return String(value);
  }
  if (value === null || value === undefined) return undefined;
  try {
    return JSON.stringify(sortJsonValue(value, new WeakSet<object>()));
  } catch {
    return undefined;
  }
}

function sortJsonValue(value: unknown, ancestors: WeakSet<object>): unknown {
  if (!value || typeof value !== 'object') return value;
  if (ancestors.has(value)) throw new TypeError('Cyclic discriminator value');
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map(item => sortJsonValue(item, ancestors));
    }
    const record = value as ElementRecord;
    return Object.fromEntries(
      Object.keys(record)
        .sort()
        .map(key => [key, sortJsonValue(record[key], ancestors)]),
    );
  } finally {
    ancestors.delete(value);
  }
}

function readDiscriminators(value: unknown): Discriminator[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap(candidate => {
    const record = toRecord(candidate);
    if (!record) return [];
    const path = getNonEmptyString(record.path);
    if (!path) return [];
    return [{
      type: getNonEmptyString(record.type),
      path,
    }];
  });
}

function readTypeRecords(element: ElementRecord): ElementRecord[] {
  return Array.isArray(element.type)
    ? element.type.flatMap(candidate => {
      const record = toRecord(candidate);
      return record ? [record] : [];
    })
    : [];
}

function readStringArray(value: unknown): string[] {
  if (typeof value === 'string' && value.length > 0) return [value];
  if (!Array.isArray(value)) return [];
  return value.filter(
    (candidate): candidate is string =>
      typeof candidate === 'string' && candidate.length > 0,
  );
}

function stripCanonicalVersion(value: string): string {
  return value.split('|')[0];
}

function toElementRecords(elements: unknown): ElementRecord[] {
  if (!Array.isArray(elements)) return [];
  return elements.flatMap(element => {
    const record = toRecord(element);
    return record ? [record] : [];
  });
}

function toRecord(value: unknown): ElementRecord | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as ElementRecord
    : undefined;
}

function getNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function capitalize(value: string): string {
  return value.length > 0
    ? value.charAt(0).toUpperCase() + value.slice(1)
    : value;
}

export function matchesPattern(actualValue: unknown, patternValue: unknown): boolean {
  return matchesPatternInternal(
    actualValue,
    patternValue,
    new WeakMap<object, WeakSet<object>>(),
  );
}

function matchesPatternInternal(
  actualValue: unknown,
  patternValue: unknown,
  visitedPairs: WeakMap<object, WeakSet<object>>,
): boolean {
  if (patternValue === null || patternValue === undefined) return true;
  if (actualValue === null || actualValue === undefined) return false;

  if (Array.isArray(patternValue)) {
    const actualList = Array.isArray(actualValue) ? actualValue : [actualValue];
    return patternValue.every(patternItem =>
      actualList.some(actualItem =>
        matchesPatternInternal(actualItem, patternItem, visitedPairs)
      )
    );
  }

  // When pattern is a single value/object against an array (e.g. repeating
  // primitive path like `code.coding.code` or repeating objects), it must match
  // *some* array element — otherwise sliced 0..* elements would always drop.
  if (Array.isArray(actualValue)) {
    return actualValue.some(actualItem =>
      matchesPatternInternal(actualItem, patternValue, visitedPairs)
    );
  }

  if (typeof patternValue !== 'object') return actualValue === patternValue;

  if (!isObjectRecord(actualValue) || !isObjectRecord(patternValue)) return false;
  if (hasVisitedPair(visitedPairs, patternValue, actualValue)) return true;
  markVisitedPair(visitedPairs, patternValue, actualValue);
  try {
    for (const key of Object.keys(patternValue)) {
      if (!matchesPatternInternal(actualValue[key], patternValue[key], visitedPairs)) {
        return false;
      }
    }
    return true;
  } finally {
    visitedPairs.get(patternValue)?.delete(actualValue);
  }
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasVisitedPair(
  visitedPairs: WeakMap<object, WeakSet<object>>,
  first: object,
  second: object,
): boolean {
  return visitedPairs.get(first)?.has(second) ?? false;
}

function markVisitedPair(
  visitedPairs: WeakMap<object, WeakSet<object>>,
  first: object,
  second: object,
): void {
  const seconds = visitedPairs.get(first) ?? new WeakSet<object>();
  seconds.add(second);
  visitedPairs.set(first, seconds);
}

export function discriminatorValuesEqual(first: DiscriminatorValue, second: DiscriminatorValue): boolean {
  return sameDiscriminator(first, second)
    && first.value === second.value
    && (first.constraint?.kind === second.constraint?.kind
      || (first.constraint !== undefined && second.constraint !== undefined
        && typeof first.constraint.value !== 'object' && first.constraint.value === second.constraint.value));
}

export function sliceMembershipIsSubset(actual: SliceRecord, expected: SliceRecord): boolean {
  return expected.discriminatorCount > 0
    && expected.discriminatorValues.length === expected.discriminatorCount
    && actual.discriminatorValues.length === actual.discriminatorCount
    && expected.discriminatorValues.every(base => actual.discriminatorValues.some(derived =>
      discriminatorValuesEqual(base, derived)
      || (base.path === '$this' && sameDiscriminator(base, derived)
        && base.constraint?.kind === 'pattern' && derived.constraint !== undefined
        && matchesPattern(derived.constraint.value, base.constraint.value))));
}

export function slicesMayOverlap(first: SliceRecord, second: SliceRecord): boolean {
  return !first.discriminatorValues.some(left => second.discriminatorValues.some(right =>
    discriminatorsExcludeEachOther(left, right)));
}

function sameDiscriminator(first: DiscriminatorValue, second: DiscriminatorValue): boolean {
  return first.type === second.type && first.path === second.path && first.fhirType === second.fhirType;
}

function discriminatorsExcludeEachOther(first: DiscriminatorValue, second: DiscriminatorValue): boolean {
  if (first.path !== second.path) return false;
  if (first.type === 'exists' && second.type === 'exists') return first.value !== second.value;
  if (first.path !== '$this') return false;
  if (first.type === 'type' && second.type === 'type') {
    return first.value.split(',').every(code => !second.value.split(',').includes(code));
  }

  const left = first.constraint;
  const right = second.constraint;
  if (!left || !right || first.fhirType !== second.fhirType) return false;
  if (left.kind === 'fixed' && right.kind === 'fixed') return first.value !== second.value;
  if (left.kind === 'fixed') return !matchesPattern(left.value, right.value);
  if (right.kind === 'fixed') return !matchesPattern(right.value, left.value);
  return patternsConflict(left.value, right.value);
}

function patternsConflict(first: unknown, second: unknown): boolean {
  // Repeating fields can satisfy both patterns with different members.
  if (first == null || second == null || Array.isArray(first) || Array.isArray(second)) return false;
  if (typeof first !== 'object' || typeof second !== 'object') return first !== second;
  const other = second as Record<string, unknown>;
  return Object.entries(first).some(([key, value]) => patternsConflict(value, other[key]));
}

const CLAIM_EXTENSION = 'http://hl7.org/fhir/StructureDefinition/structuredefinition-compliesWithProfile';

export type ComplianceStatus = 'pass' | 'fail' | 'unknown' | 'unresolved';

export interface ComplianceReason {
  code: string;
  status: 'fail' | 'unknown' | 'unresolved' | 'information';
  path: string;
  message: string;
}

export function extractCompliesWithClaims(sd: unknown): string[] {
  if (!isRecord(sd) || sd.resourceType !== 'StructureDefinition' || !Array.isArray(sd.extension)) return [];
  return [...new Set(sd.extension.flatMap((ext: unknown) => isRecord(ext) && ext.url === CLAIM_EXTENSION
    && typeof ext.valueCanonical === 'string' && ext.valueCanonical ? [ext.valueCanonical] : []))];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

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
