import type { ValidationIssue } from '@records-fhir/validation-types';
import { getValidationTargets } from '../../business-rules/index.js';
import { isConcreteChoiceProperty, isResolvedPrimitiveSidecarValue } from '../fhir-primitive-sidecar.js';
import type { ElementDefinition, StructureDefinition } from '../structure-definition-types.js';
import { createValidationIssue } from '../../issues/index.js';
import { createTerminologyIssue } from '../../terminology/terminology-provider.js';
import { matchesPattern } from '../../validators/slice-utils.js';
import { hasContradictorySliceCardinality } from '../../validators/slicing-content-rules.js';
import { getDefaultUcumCodeValidator, quantityUsesUcum, UCUM_SYSTEM_URL, ucumCodeHasAnnotation, type UcumCodeValidator, type UcumValidationResult } from '../../validators/ucum-validator.js';

export const UCUM_BEARING_TYPES = new Set<string>([
  'Quantity', 'SimpleQuantity', 'MoneyQuantity',
  'Age', 'Distance', 'Duration', 'Count',
]);

export function validateUcumAtPath(
  resource: unknown,
  elementDef: unknown,
  path: string,
  ucumValidator: UcumCodeValidator = getDefaultUcumCodeValidator(),
  codeSystemVersion?: string,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const definition = asRecord(elementDef);
  const elementTypes = Array.isArray(definition?.type)
    ? definition.type
      .map(type => asRecord(type)?.code)
      .filter((code): code is string => typeof code === 'string')
    : [];
  const isPolymorphic = path.endsWith('[x]');

  const segments = path.split('.');
  const leafSeg = segments.at(-1);
  if (!leafSeg) return issues;
  const parentSegments = segments.slice(1, -1);

  interface ContainerHit { value: unknown; path: string; }
  const resourceRecord = asRecord(resource);
  let containers: ContainerHit[] = [{
    value: resource,
    path: segments[0]
      || (typeof resourceRecord?.resourceType === 'string' ? resourceRecord.resourceType : 'Resource'),
  }];
  for (const seg of parentSegments) {
    const next: ContainerHit[] = [];
    for (const c of containers) {
      const container = asRecord(c.value);
      if (!container) continue;
      const v = container[seg];
      if (Array.isArray(v)) {
        v.forEach((item, index) => {
          if (item !== null && item !== undefined) {
            next.push({ value: item, path: `${c.path}.${seg}[${index}]` });
          }
        });
      } else if (v !== undefined && v !== null) {
        next.push({ value: v, path: `${c.path}.${seg}` });
      }
    }
    containers = next;
  }

  interface LeafHit { value: unknown; leafName: string; basePath: string; }
  const leaves: LeafHit[] = [];
  for (const c of containers) {
    const container = asRecord(c.value);
    if (!container) continue;
    if (isPolymorphic) {
      const stem = leafSeg.replace('[x]', '');
      for (const t of elementTypes) {
        if (!UCUM_BEARING_TYPES.has(t)) continue;
        const key = stem + t.charAt(0).toUpperCase() + t.slice(1);
        const v = container[key];
        if (v !== undefined && v !== null) leaves.push({ value: v, leafName: key, basePath: c.path });
      }
    } else {
      const v = container[leafSeg];
      if (v !== undefined && v !== null) leaves.push({ value: v, leafName: leafSeg, basePath: c.path });
    }
  }

  for (const hit of leaves) {
    const items = Array.isArray(hit.value) ? hit.value : [hit.value];
    for (let idx = 0; idx < items.length; idx++) {
      const q = items[idx];
      if (!quantityUsesUcum(q)) continue;
      const result = ucumValidator.validate(q.code, codeSystemVersion);
      const arrayPart = Array.isArray(hit.value) ? `[${idx}]` : '';
      const finalPath = `${hit.basePath}.${hit.leafName}${arrayPart}.code`;
      const unchecked = buildUnverifiedUcumIssue(q.code, finalPath, result);
      if (unchecked) { issues.push(unchecked); continue; }

      if (result.valid) {
        if (ucumCodeHasAnnotation(q.code)) {
          issues.push(createUcumAnnotationIssue(q.code, finalPath));
        }
        continue;
      }

      issues.push(createTerminologyIssue({
        severity: 'error',
        code: 'terminology-code-invalid',
        message: buildInvalidUcumMessage(q.code, finalPath, result.message, result.suggestion),
        path: finalPath,
        details: buildInvalidUcumIssueDetails(q.code, finalPath, result.message, result.suggestion),
      }));
    }
  }

  return issues;
}

export function buildUnverifiedUcumIssue(
  code: string, path: string, result: UcumValidationResult,
): ValidationIssue | undefined {
  if (result.validationComplete !== false) return undefined;
  return createTerminologyIssue({
    severity: 'information', code: 'terminology-ucum-unverified',
    message: result.message ?? 'UCUM code could not be verified by the unit parser.', path,
    details: { code, system: UCUM_SYSTEM_URL, reason: result.reason,
      ...(result.requestedVersion !== undefined ? { codeSystemVersion: result.requestedVersion } : {}),
      validationComplete: false, validationStatus: 'incomplete' },
  });
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

const COMMON_UCUM_CORRECTIONS: Record<string, { code: string; display?: string }> = {
  pH: { code: '[pH]', display: 'pH' },
  'mm Hg': { code: 'mm[Hg]', display: 'millimeter of mercury' },
  day: { code: 'd', display: 'day' },
  days: { code: 'd', display: 'day' },
  mcg: { code: 'ug', display: 'microgram' },
  '\u00b5g': { code: 'ug', display: 'microgram' },
  '\u03bcg': { code: 'ug', display: 'microgram' },
  '\u00b5mol/L': { code: 'umol/L', display: 'micromole per liter' },
  '\u03bcmol/L': { code: 'umol/L', display: 'micromole per liter' },
  Celcius: { code: 'Cel', display: 'degree Celsius' },
  Celsius: { code: 'Cel', display: 'degree Celsius' },
  cel: { code: 'Cel', display: 'degree Celsius' },
};

function getUcumSuggestion(
  code: string,
  parserSuggestion?: { code: string; display?: string },
): { code: string; display?: string } | undefined {
  // Prefer ucum-lhc's own suggestion engine; the static table is a curated
  // fallback for the handful of corrections it does not propose (gap P-5).
  return parserSuggestion
    ?? (Object.hasOwn(COMMON_UCUM_CORRECTIONS, code) ? COMMON_UCUM_CORRECTIONS[code] : undefined)
    ?? getDefaultUcumCodeValidator().validate(code).suggestion;
}

export function buildInvalidUcumIssueDetails(
  code: string,
  fieldPath: string,
  _message: string | undefined,
  parserSuggestion?: { code: string; display?: string },
): Record<string, unknown> {
  const suggestion = getUcumSuggestion(code, parserSuggestion);
  return {
    system: UCUM_SYSTEM_URL,
    code,
    fieldPath,
    ...(suggestion ? { suggestedCode: suggestion.code } : {}),
    ...(suggestion?.display ? { suggestedDisplay: suggestion.display } : {}),
    fixHint: suggestion
      ? `Replace UCUM code '${code}' with '${suggestion.code}'. Keep the human-readable unit label separate from Quantity.code if needed.`
      : `Replace UCUM code '${code}' with a valid UCUM expression for ${UCUM_SYSTEM_URL}.`,
  };
}

export function createUcumAnnotationIssue(code: string, path: string): ValidationIssue {
  return createTerminologyIssue({
    severity: 'information',
    code: 'terminology-ucum-annotation',
    message: `UCUM code '${code}' at ${path} contains a human-readable annotation. UCUM annotations are ignored semantically, so validation should not depend on them`,
    path,
    details: { code, system: UCUM_SYSTEM_URL, bestPractice: true },
  });
}

export function buildInvalidUcumMessage(
  code: string,
  fieldPath: string,
  message: string | undefined,
  parserSuggestion?: { code: string; display?: string },
): string {
  const suggestion = getUcumSuggestion(code, parserSuggestion);
  const base = `Invalid UCUM code '${code}' at ${fieldPath}`;
  if (suggestion) {
    const reason = message ? `: ${message}` : '.';
    return `${base}${reason} Use '${suggestion.code}' in Quantity.code.`;
  }
  return message ? `${base}: ${message}` : `${base}.`;
}

export function codingMatchesPattern(coding: unknown, pattern: Record<string, unknown>): boolean {
  if (!coding || typeof coding !== 'object' || Array.isArray(coding)) return false;
  const candidate = coding as Record<string, unknown>;
  return Object.entries(pattern).every(([key, value]) => Object.hasOwn(candidate, key) && candidate[key] === value);
}

export function codeableConceptMatchesPattern(value: unknown, pattern: Record<string, unknown>): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;

  return Object.entries(pattern).every(([key, expected]) => {
    if (key === 'coding' && Array.isArray(expected)) {
      const candidateCodings = Array.isArray(candidate.coding) ? candidate.coding : [];
      return expected.every(patternCoding =>
        candidateCodings.some(candidateCoding =>
          codingMatchesPattern(candidateCoding, patternCoding as Record<string, unknown>),
        ),
      );
    }
    return Object.hasOwn(candidate, key) && candidate[key] === expected;
  });
}

export function elementMatchesOwnPattern(elementDef: ElementDefinition, value: unknown): boolean {
  const patternOrFixed = getPatternOrFixedValue(elementDef);
  if (patternOrFixed !== undefined) return matchesPattern(value, patternOrFixed);

  const patternCoding = (elementDef as ElementDefinition & { patternCoding?: Record<string, unknown> }).patternCoding;
  if (patternCoding) return codingMatchesPattern(value, patternCoding);

  const patternCodeableConcept = (
    elementDef as ElementDefinition & { patternCodeableConcept?: Record<string, unknown> }
  ).patternCodeableConcept;
  return patternCodeableConcept
    ? codeableConceptMatchesPattern(value, patternCodeableConcept)
    : false;
}

export function getPatternOrFixedValue(elementDef: ElementDefinition): unknown {
  const candidate = elementDef as ElementDefinition & Record<string, unknown>;
  if (candidate.pattern !== undefined) return candidate.pattern;
  if (candidate.fixed !== undefined) return candidate.fixed;
  for (const key of Object.keys(candidate)) {
    if ((key.startsWith('pattern') || key.startsWith('fixed')) && key !== 'pattern' && key !== 'fixed') {
      return candidate[key];
    }
  }
  return undefined;
}

export function getValueAtRelativePath(value: unknown, path: string): unknown {
  if (!path || path === '$this') return value;
  if (!value || typeof value !== 'object') return undefined;

  let current: unknown = value;
  for (const part of path.split('.')) {
    if (!current || typeof current !== 'object') return undefined;
    const object = current as Record<string, unknown>;
    if (part.includes('[x]')) {
      const choicePrefix = part.replace('[x]', '');
      current = Object.entries(object).find(([key]) =>
        key.startsWith(choicePrefix) &&
        key.length > choicePrefix.length &&
        key.charAt(choicePrefix.length) === key.charAt(choicePrefix.length).toUpperCase()
      )?.[1];
    } else {
      current = Object.hasOwn(object, part) ? object[part] : undefined;
    }
  }
  return current;
}

export function elementMatchesSliceChildConstraints(
  value: unknown,
  elementDef: ElementDefinition,
  constraints: readonly ElementDefinition[],
): boolean {
  if (constraints.length === 0 || !elementDef.id) return false;

  const prefix = `${elementDef.id}.`;
  const direct: ElementDefinition[] = [];
  const byNestedSlice = new Map<string, { arrayRelPath: string; leafConstraints: Array<{ relPath: string; expected: unknown }> }>();

  for (const constraint of constraints) {
    const relativeId = constraint.id!.substring(prefix.length);
    const colonAt = relativeId.lastIndexOf(':');
    if (colonAt < 0) {
      direct.push(constraint);
      continue;
    }
    const dotAfterSlice = relativeId.indexOf('.', colonAt);
    const nestedSliceId = dotAfterSlice < 0 ? relativeId : relativeId.slice(0, dotAfterSlice);
    const arrayRelPath = nestedSliceId.split('.').map(seg => seg.split(':')[0]).join('.');
    const leafRelPath = dotAfterSlice < 0 ? '' : relativeId.slice(dotAfterSlice + 1).split('.').map(seg => seg.split(':')[0]).join('.');
    const bucket = byNestedSlice.get(nestedSliceId) ?? { arrayRelPath, leafConstraints: [] };
    bucket.leafConstraints.push({ relPath: leafRelPath, expected: getPatternOrFixedValue(constraint) });
    byNestedSlice.set(nestedSliceId, bucket);
  }

  const directOk = direct.every(constraint => {
    const relativePath = constraint.id!.substring(prefix.length);
    return matchesPattern(getValueAtRelativePath(value, relativePath), getPatternOrFixedValue(constraint));
  });
  if (!directOk) return false;

  for (const { arrayRelPath, leafConstraints } of byNestedSlice.values()) {
    const raw = getValueAtRelativePath(value, arrayRelPath);
    const items = Array.isArray(raw) ? raw : raw !== undefined ? [raw] : [];
    const matched = items.some(item => leafConstraints.every(({ relPath, expected }) =>
      matchesPattern(relPath ? getValueAtRelativePath(item, relPath) : item, expected)));
    if (!matched) return false;
  }
  return true;
}

interface SlicePlan {
  elements: ElementDefinition[] | undefined;
  length: number;
  childConstraints: WeakMap<ElementDefinition, ElementDefinition[]>;
  owningSlices: WeakMap<ElementDefinition, ElementDefinition | null>;
  siblingPatterns: WeakMap<ElementDefinition, ElementDefinition[]>;
  siblingSlices: WeakMap<ElementDefinition, ElementDefinition[]>;
  valueSetDiscriminated: WeakMap<ElementDefinition, boolean>;
}

export class TerminologySlicePlanCache {
  private readonly plans = new WeakMap<StructureDefinition, SlicePlan>();

  getSliceChildConstraints(
    structureDef: StructureDefinition,
    elementDef: ElementDefinition,
  ): ElementDefinition[] {
    if (!elementDef.id || !elementDef.sliceName) return [];
    const plan = this.getPlan(structureDef);
    const cached = plan.childConstraints.get(elementDef);
    if (cached) return cached;
    const prefix = `${elementDef.id}.`;
    const discriminatorPaths = this.valueDiscriminatorPaths(structureDef, elementDef);
    const scopeByDiscriminator = discriminatorPaths.size > 0 && !discriminatorPaths.has('$this');
    // A child constraint inside a slice is only part of slice selection when
    // no explicit field discriminator paths exist (or $this), or when the
    // constraint sits on (or under) one of those discriminator paths. Content
    // constraints outside discriminator paths (such as BP's fixed `mm[Hg]`
    // on `value[x].code`) must not exclude malformed repeats from the slice.
    const constraints = plan.elements?.filter((candidate) => {
      if (typeof candidate.id !== 'string' || !candidate.id.startsWith(prefix)) return false;
      if (getPatternOrFixedValue(candidate) === undefined) return false;
      const relativeId = candidate.id.slice(prefix.length);
      const stripped = stripSliceNames(relativeId);
      if (scopeByDiscriminator) {
        return matchesDiscriminatorPath(discriminatorPaths, stripped);
      }
      return !relativeId.includes(':');
    }) ?? [];
    plan.childConstraints.set(elementDef, constraints);
    return constraints;
  }

  private valueDiscriminatorPaths(
    structureDef: StructureDefinition,
    sliceElement: ElementDefinition,
  ): Set<string> {
    const sliceId = sliceElement.id ?? '';
    const lastColon = sliceId.lastIndexOf(':');
    if (lastColon < 0) return new Set();
    const baseId = sliceId.slice(0, lastColon);
    const discriminators = this.getPlan(structureDef).elements
      ?.find(element => element.id === baseId)?.slicing?.discriminator ?? [];
    return new Set(
      discriminators
        .filter(d => d.type === 'value' || d.type === 'pattern')
        .map(d => d.path || '$this'),
    );
  }

  getOwningSliceElement(
    structureDef: StructureDefinition,
    elementDef: ElementDefinition,
  ): ElementDefinition | null {
    if (!elementDef.id || !elementDef.id.includes(':')) return null;
    if (elementDef.sliceName) return elementDef;
    const plan = this.getPlan(structureDef);
    if (plan.owningSlices.has(elementDef)) return plan.owningSlices.get(elementDef) ?? null;
    const owner = plan.elements
      ?.filter((candidate) =>
        Boolean(candidate.sliceName)
        && typeof candidate.id === 'string'
        && elementDef.id!.startsWith(`${candidate.id}.`),
      )
      .sort((left, right) => right.id!.length - left.id!.length)[0] ?? null;
    plan.owningSlices.set(elementDef, owner);
    return owner;
  }

  isValueSetDiscriminatedSliceRoot(
    elementDef: ElementDefinition,
    structureDef: StructureDefinition,
  ): boolean {
    if (!elementDef.sliceName || !elementDef.id?.includes(':') || !elementDef.binding?.valueSet) return false;
    const plan = this.getPlan(structureDef);
    const cached = plan.valueSetDiscriminated.get(elementDef);
    if (cached !== undefined) return cached;
    const result = (plan.elements?.some((candidate) =>
      candidate !== elementDef
      && candidate.path === elementDef.path
      && Boolean(candidate.sliceName)
      && Boolean(candidate.binding?.valueSet),
    ) ?? false) && !this.fixesDiscriminatorValue(structureDef, elementDef);
    plan.valueSetDiscriminated.set(elementDef, result);
    return result;
  }

  /**
   * Slices whose discriminator element carries a fixed value (KBV's coding
   * slices, told apart by system) are decided by that value; their bindings
   * constrain the members rather than sort them.
   */
  private fixesDiscriminatorValue(structureDef: StructureDefinition, sliceElement: ElementDefinition): boolean {
    const sliceId = sliceElement.id ?? '';
    const baseId = sliceId.slice(0, sliceId.lastIndexOf(':'));
    const discriminators = this.getPlan(structureDef).elements
      ?.find(element => element.id === baseId)?.slicing?.discriminator ?? [];
    const childPaths = new Set(this.getSliceChildConstraints(structureDef, sliceElement)
      .map(child => child.id!.slice(sliceId.length + 1)));
    return discriminators.some(({ type, path }) => (type === 'value' || type === 'pattern') && childPaths.has(path));
  }

  getSiblingSlicePatterns(
    structureDef: StructureDefinition,
    elementDef: ElementDefinition,
  ): ElementDefinition[] {
    const elementId = elementDef.id;
    if (!elementId || !elementDef.sliceName) return [];
    const plan = this.getPlan(structureDef);
    const cached = plan.siblingPatterns.get(elementDef);
    if (cached) return cached;
    const slicePrefix = elementId.slice(0, elementId.lastIndexOf(':') + 1);
    const siblings = plan.elements?.filter((candidate) =>
      candidate.id !== elementId
      && candidate.id?.startsWith(slicePrefix)
      && candidate.path === elementDef.path
      && Boolean(
        (candidate as ElementDefinition & { patternCoding?: unknown }).patternCoding
        || (candidate as ElementDefinition & { patternCodeableConcept?: unknown }).patternCodeableConcept,
      ),
    ) ?? [];
    plan.siblingPatterns.set(elementDef, siblings);
    return siblings;
  }

  getSiblingSlices(
    structureDef: StructureDefinition,
    elementDef: ElementDefinition,
  ): ElementDefinition[] {
    const elementId = elementDef.id;
    if (!elementId || !elementDef.sliceName) return [];
    const plan = this.getPlan(structureDef);
    const cached = plan.siblingSlices.get(elementDef);
    if (cached) return cached;
    const slicePrefix = elementId.slice(0, elementId.lastIndexOf(':') + 1);
    const siblings = plan.elements?.filter((candidate) =>
      candidate.id !== elementId
      && candidate.id?.startsWith(slicePrefix)
      && candidate.path === elementDef.path
      && Boolean(candidate.sliceName),
    ) ?? [];
    plan.siblingSlices.set(elementDef, siblings);
    return siblings;
  }

  private getPlan(structureDef: StructureDefinition): SlicePlan {
    const elements = structureDef.snapshot?.element;
    const current = this.plans.get(structureDef);
    if (current && current.elements === elements && current.length === (elements?.length ?? 0)) return current;
    const plan: SlicePlan = {
      elements,
      length: elements?.length ?? 0,
      childConstraints: new WeakMap(),
      owningSlices: new WeakMap(),
      siblingPatterns: new WeakMap(),
      siblingSlices: new WeakMap(),
      valueSetDiscriminated: new WeakMap(),
    };
    this.plans.set(structureDef, plan);
    return plan;
  }
}

function stripSliceNames(path: string): string {
  return path.split('.').map(segment => segment.split(':')[0]).join('.');
}

function matchesDiscriminatorPath(discriminatorPaths: ReadonlySet<string>, relativePath: string): boolean {
  for (const path of discriminatorPaths) {
    if (relativePath === path || relativePath.startsWith(`${path}.`)) return true;
  }
  return false;
}

/**
 * The instances a slice element ranges over when it sits inside other slices:
 * `extension:ethnicity.extension:ombCategory` is the ombCategory of the
 * ethnicity extension only, not of the race extension beside it, and
 * `…ombCategory.value[x]:valueCoding` the Coding in it, not the text string.
 * The owning slice's own filter is the caller's; for a type slice on a choice
 * the JSON key already decides it. Null for a slice no other slice encloses.
 */
export function valuesWithinEnclosingSlices(
  resource: unknown,
  sliceElement: ElementDefinition,
  structureDef: StructureDefinition,
): unknown[] | null {
  const segments = sliceElement.id?.split('.') ?? [];
  if (segments.length < 3 || !segments.slice(1, -1).some(segment => segment.includes(':'))) return null;
  const elements = structureDef.snapshot?.element ?? [];
  let values: unknown[] = [resource];
  let id = segments[0];
  for (const [index, segment] of segments.slice(1).entries()) {
    id = `${id}.${segment}`;
    const [name, sliceName] = segment.split(':');
    const owning = index === segments.length - 2;
    if (name.endsWith('[x]')) {
      const base = name.slice(0, -'[x]'.length);
      values = values.flatMap(value => (isRecord(value)
        ? Object.entries(value)
          .filter(([key]) => (owning && sliceName ? key === sliceName : isConcreteChoiceProperty(key, base)))
          .flatMap(([, child]) => [child].flat())
        : []));
      continue;
    }
    // A primitive carries its extensions in its sidecar (`_value`).
    values = values.flatMap(value => (isRecord(value) ? [value[name] ?? [], value[`_${name}`] ?? []].flat() : []));
    const enclosing = sliceName && !owning ? elements.find(element => element.id === id) : undefined;
    // An enclosing slice its discriminator cannot tell keeps every instance.
    if (enclosing) values = values.filter(value => matchesByDiscriminator(value, enclosing, elements) ?? true);
  }
  return values;
}

/**
 * An enclosing slice is recognised by its own discriminator values (an
 * extension slice by its url): the fixed values of the slices nested in it
 * say nothing about which instance it is. Undefined for a discriminator other
 * than value or pattern.
 */
function matchesByDiscriminator(value: unknown, slice: ElementDefinition, elements: ElementDefinition[]): boolean | undefined {
  const sliceId = slice.id ?? '';
  const baseId = sliceId.slice(0, sliceId.lastIndexOf(':'));
  const discriminators = elements.find(element => element.id === baseId)?.slicing?.discriminator ?? [];
  if (discriminators.length === 0 || discriminators.some(({ type }) => type !== 'value' && type !== 'pattern')) return undefined;
  return discriminators.every(({ path }) => {
    const definition = !path || path === '$this' ? slice : elements.find(element => element.id === `${sliceId}.${path}`);
    const expected = definition ? getPatternOrFixedValue(definition) : undefined;
    return expected !== undefined && matchesPattern(valueAt(value, path), expected);
  });
}

function valueAt(value: unknown, path: string | undefined): unknown {
  if (!path || path === '$this') return value;
  return path.split('.').reduce<unknown>((current, part) => (isRecord(current) ? current[part] : undefined), value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function shouldValidateBindingForValue(
  elementDef: { path?: string; type?: { code: string }[] },
  value: unknown,
): boolean {
  if (isResolvedPrimitiveSidecarValue(value)) return false;
  // A malformed primitive cannot provide a Quantity's bound unit code.
  if (isQuantityOnlyElement(elementDef) && (value === null || typeof value !== 'object')) return false;
  if (!elementDef.path?.endsWith('[x]')) return true;
  if (!value || typeof value !== 'object') return true;
  if (Array.isArray(value)) {
    return value.some(item => item !== null && item !== undefined && shouldValidateBindingForValue(elementDef, item));
  }

  const candidate = value as Record<string, unknown>;
  const quantityLike = typeof candidate.value === 'number' &&
    typeof candidate.system === 'string' &&
    typeof candidate.code === 'string';

  return !quantityLike || isQuantityOnlyElement(elementDef);
}

function isQuantityOnlyElement(elementDef: Pick<ElementDefinition, 'type'>): boolean {
  const types = elementDef.type;
  // A quantity-specific binding restricts unit membership independently of UCUM syntax.
  return Boolean(types?.length && types.every(type => UCUM_BEARING_TYPES.has(type.code)));
}

function getRelativePathWithinSlice(elementDef: ElementDefinition, sliceElement: ElementDefinition): string {
  if (!elementDef.id || !sliceElement.id || elementDef.id === sliceElement.id) return '';
  return elementDef.id.substring(`${sliceElement.id}.`.length);
}

function elementMatchesSlice(
  value: unknown,
  sliceElement: ElementDefinition,
  structureDef: StructureDefinition,
  planCache: TerminologySlicePlanCache,
): boolean {
  const ownPatternOrFixed = getPatternOrFixedValue(sliceElement);
  if (ownPatternOrFixed !== undefined) return matchesPattern(value, ownPatternOrFixed);
  if (elementMatchesOwnPattern(sliceElement, value)) return true;

  const ownChildConstraints = planCache.getSliceChildConstraints(structureDef, sliceElement);
  if (ownChildConstraints.length > 0) {
    if (!elementMatchesSliceChildConstraints(value, sliceElement, ownChildConstraints)) return false;
    const matchedMoreSpecificSibling = planCache.getSiblingSlices(structureDef, sliceElement).some(sibling => {
      const siblingConstraints = planCache.getSliceChildConstraints(structureDef, sibling);
      return siblingConstraints.length > ownChildConstraints.length
        && elementMatchesSliceChildConstraints(value, sibling, siblingConstraints);
    });
    return !matchedMoreSpecificSibling;
  }

  const siblingPatterns = planCache.getSiblingSlicePatterns(structureDef, sliceElement);
  if (siblingPatterns.length > 0) {
    return !siblingPatterns.some(sibling => elementMatchesOwnPattern(sibling, value));
  }

  return false;
}

/**
 * A slice on a choice element (`item.location[x]:locationCodeableConcept`)
 * is discriminated by type, and the JSON key carries the type. Pattern and
 * sibling matching never recognise such a value, so a binding declared on the
 * type slice used to be skipped altogether.
 */
function selectChoiceTypeSliceValues(
  resource: unknown,
  sliceElement: ElementDefinition,
  getValueAtPath: (resource: unknown, path: string) => unknown,
): unknown[] | null {
  if (!sliceElement.sliceName || !sliceElement.path?.endsWith('[x]')) return null;
  const typeCodes = (sliceElement.type ?? [])
    .map(type => type.code)
    .filter((code): code is string => typeof code === 'string' && code.length > 0);
  if (typeCodes.length === 0) return null;

  const choiceBase = sliceElement.path.slice(0, -'[x]'.length);
  return typeCodes.flatMap(code => {
    const value = getValueAtPath(resource, `${choiceBase}${code.charAt(0).toUpperCase()}${code.slice(1)}`);
    if (value === null || value === undefined) return [];
    return Array.isArray(value) ? value : [value];
  });
}

export interface SliceScopedSelection {
  issues?: ValidationIssue[];
  hasMatchingSliceElements: boolean;
  values: unknown[];
  /** Where each value sits in the instance, parallel to `values`; undefined where it cannot be told. */
  paths: Array<string | undefined>;
}

export function selectSliceScopedValues(
  resource: unknown,
  elementDef: ElementDefinition,
  structureDef: StructureDefinition,
  getValueAtPath: (resource: unknown, path: string) => unknown,
  planCache: TerminologySlicePlanCache,
): SliceScopedSelection | null {
  const sliceElement = planCache.getOwningSliceElement(structureDef, elementDef);
  if (!sliceElement) return null;
  if (hasContradictorySliceCardinality(sliceElement)) return {
    hasMatchingSliceElements: false, values: [], paths: [],
    issues: [createValidationIssue({
      code: 'terminology-binding-unverified', path: elementDef.path,
      resourceType: structureDef.type, profile: structureDef.url, severityOverride: 'information',
      customMessage: 'The binding could not be verified because its owning slice has contradictory cardinalities in the profile definition.',
      details: { reason: 'inconsistent-slice-cardinality', sliceName: sliceElement.sliceName, elementId: sliceElement.id,
        checkOutcome: 'unverified', validationComplete: false, validationStatus: 'incomplete' },
    })],
  };

  const enclosed = valuesWithinEnclosingSlices(resource, sliceElement, structureDef);
  const sliceParentValue = enclosed ?? getValueAtPath(resource, sliceElement.path);
  const sliceParentValues = Array.isArray(sliceParentValue)
    ? sliceParentValue
    : sliceParentValue !== null && sliceParentValue !== undefined
      ? [sliceParentValue]
      : [];
  const parentPaths = instancePathsByValue(resource, sliceElement.path);

  if (
    (sliceElement.min ?? 0) > 0 &&
    planCache.isValueSetDiscriminatedSliceRoot(sliceElement, structureDef) &&
    getPatternOrFixedValue(sliceElement) === undefined &&
    planCache.getSliceChildConstraints(structureDef, sliceElement).length === 0
  ) {
    return {
      hasMatchingSliceElements: sliceParentValues.length > 0,
      values: sliceParentValues,
      paths: sliceParentValues.map(value => parentPaths.get(value)),
    };
  }

  const typeSlice = Boolean(sliceElement.sliceName && sliceElement.path?.endsWith('[x]'));
  const matchingSliceValues = (enclosed && typeSlice ? enclosed : selectChoiceTypeSliceValues(resource, sliceElement, getValueAtPath))
    ?? sliceParentValues.filter(value =>
      elementMatchesSlice(value, sliceElement, structureDef, planCache),
    );
  const hasMatchingSliceElements = matchingSliceValues.length > 0;

  const relativePath = getRelativePathWithinSlice(elementDef, sliceElement);
  if (!relativePath) {
    return { hasMatchingSliceElements, values: matchingSliceValues, paths: matchingSliceValues.map(value => parentPaths.get(value)) };
  }

  const values: unknown[] = [];
  const paths: Array<string | undefined> = [];
  for (const sliceValue of matchingSliceValues) {
    const nested = getValueAtRelativePath(sliceValue, relativePath);
    const nestedValues = nested === null || nested === undefined ? [] : Array.isArray(nested) ? nested : [nested];
    const parentPath = parentPaths.get(sliceValue);
    const nestedTargets = parentPath ? getValidationTargets(sliceValue, relativePath).filter(target => target.value !== undefined) : [];
    values.push(...nestedValues);
    // Both walks list repeats in document order, so equal counts pair them up.
    paths.push(...nestedValues.map((_, index) => nestedTargets.length === nestedValues.length
      ? `${parentPath}.${nestedTargets[index].fullPath}`
      : undefined));
  }
  return { hasMatchingSliceElements, values, paths };
}

function instancePathsByValue(resource: unknown, path: string): Map<unknown, string> {
  const paths = new Map<unknown, string>();
  for (const target of getValidationTargets(resource, path)) {
    if (target.value !== null && typeof target.value === 'object') paths.set(target.value, target.fullPath);
  }
  return paths;
}

export function shouldSuppressValueSetSliceMembershipIssue(
  elementDef: ElementDefinition,
  structureDef: StructureDefinition,
  issues: ValidationIssue[],
  planCache: TerminologySlicePlanCache,
): boolean {
  if (!planCache.isValueSetDiscriminatedSliceRoot(elementDef, structureDef)) return false;
  if (!hasBindingMembershipViolation(issues)) return false;

  return (elementDef.min ?? 0) === 0;
}

export function shouldSuppressNonRequiredBindingForOwnFixedPattern(
  elementDef: ElementDefinition,
  value: unknown,
): boolean {
  const strength = elementDef.binding?.strength;
  if (strength === 'required') return false;
  if (elementDef.sliceName || elementDef.id?.includes(':')) return false;
  return elementMatchesOwnPattern(elementDef, value);
}

export function isBindingMembershipViolation(issue: ValidationIssue): boolean {
  return issue.code === 'terminology-binding-required' ||
    issue.code === 'terminology-binding-required-code' ||
    issue.code === 'terminology-binding-extensible' ||
    issue.code === 'terminology-binding-extensible-code' ||
    issue.code === 'terminology-binding-extensible-no-code' ||
    issue.code === 'terminology-binding-preferred' ||
    issue.code === 'terminology-binding-preferred-code';
}

export function isWeakerPrimaryBindingViolation(issue: ValidationIssue): boolean {
  return issue.code === 'terminology-binding-extensible' ||
    issue.code === 'terminology-binding-extensible-code' ||
    issue.code === 'terminology-binding-extensible-no-code' ||
    issue.code === 'terminology-binding-preferred' ||
    issue.code === 'terminology-binding-preferred-code';
}

export function usageValueMatchesCandidate(
  requiredUsage: Record<string, unknown>,
  candidate: unknown,
  candidateIsUsageContext: boolean,
): boolean {
  const candRec = asRecord(candidate);
  const reqCc = asRecord(requiredUsage.valueCodeableConcept);
  if (reqCc) {
    const reqValues = extractConceptCodings(reqCc);
    if (reqValues.length === 0) return true;
    const actualValues = candidateIsUsageContext && candRec
      ? extractConceptCodings(candRec.valueCodeableConcept)
      : extractActualCodings(candidate);
    return reqValues.some(rv => actualValues.some(av =>
      av.code.toLowerCase() === rv.code.toLowerCase()
      && (!rv.system || !av.system || av.system === rv.system),
    ));
  }
  const reqQty = asRecord(requiredUsage.valueQuantity);
  if (reqQty) {
    return quantityMatchesRequired(reqQty, candidateIsUsageContext && candRec ? candRec.valueQuantity : candidate);
  }
  const reqRange = asRecord(requiredUsage.valueRange);
  if (reqRange) {
    const actualVal = candidateIsUsageContext && candRec ? (candRec.valueQuantity ?? candRec.valueRange) : candidate;
    return rangeMatchesRequired(reqRange, actualVal);
  }
  const reqRefObj = asRecord(requiredUsage.valueReference);
  if (reqRefObj) {
    const reqRef = typeof reqRefObj.reference === 'string' ? reqRefObj.reference : undefined;
    if (!reqRef) return true;
    const actualRefObj = candidateIsUsageContext && candRec ? candRec.valueReference : candidate;
    const actualRef = typeof actualRefObj === 'string'
      ? actualRefObj
      : typeof asRecord(actualRefObj)?.reference === 'string'
        ? (asRecord(actualRefObj)!.reference as string)
        : undefined;
    return actualRef === reqRef;
  }
  return true;
}

function quantityMatchesRequired(reqQty: Record<string, unknown>, actual: unknown): boolean {
  const act = asRecord(actual);
  if (!act || typeof reqQty.value !== 'number' || typeof act.value !== 'number' || act.value !== reqQty.value) return false;
  const reqUnit = typeof reqQty.code === 'string' ? reqQty.code : typeof reqQty.unit === 'string' ? reqQty.unit : undefined;
  const actUnit = typeof act.code === 'string' ? act.code : typeof act.unit === 'string' ? act.unit : undefined;
  return !reqUnit || !actUnit || reqUnit === actUnit;
}

function rangeMatchesRequired(reqRange: Record<string, unknown>, actual: unknown): boolean {
  const act = asRecord(actual);
  if (!act) return false;
  const low = asRecord(reqRange.low);
  const high = asRecord(reqRange.high);
  const lowVal = typeof low?.value === 'number' ? low.value : undefined;
  const highVal = typeof high?.value === 'number' ? high.value : undefined;
  const reqUnit = (low && (typeof low.code === 'string' ? low.code : typeof low.unit === 'string' ? low.unit : undefined))
    ?? (high && (typeof high.code === 'string' ? high.code : typeof high.unit === 'string' ? high.unit : undefined));
  if (typeof act.value === 'number') {
    const actUnit = typeof act.code === 'string' ? act.code : typeof act.unit === 'string' ? act.unit : undefined;
    if (reqUnit && actUnit && reqUnit !== actUnit) return false;
    return (lowVal === undefined || act.value >= lowVal) && (highVal === undefined || act.value <= highVal);
  }
  const actLowObj = asRecord(act.low);
  const actHighObj = asRecord(act.high);
  if (actLowObj || actHighObj) {
    const actLow = typeof actLowObj?.value === 'number' ? actLowObj.value : -Infinity;
    const actHigh = typeof actHighObj?.value === 'number' ? actHighObj.value : Infinity;
    return (lowVal === undefined || actLow >= lowVal) && (highVal === undefined || actHigh <= highVal);
  }
  return false;
}

export function resourceElementMatchesUsage(
  resource: unknown,
  elementPath: string,
  requiredUsage: Record<string, unknown>,
): boolean {
  const res = asRecord(resource);
  if (!res || typeof res.resourceType !== 'string') return false;
  const segments = elementPath.split('.');
  if (segments.length < 2 || segments[0] !== res.resourceType) return false;
  let current: unknown[] = [res];
  for (let i = 1; i < segments.length; i++) {
    const seg = segments[i];
    const isChoice = seg.endsWith('[x]');
    const choiceBase = isChoice ? seg.slice(0, -3) : '';
    const next: unknown[] = [];
    for (const item of current) {
      const rec = asRecord(item);
      if (!rec) continue;
      if (isChoice) {
        for (const [key, val] of Object.entries(rec)) {
          if (!isConcreteChoiceProperty(key, choiceBase)) continue;
          if (Array.isArray(val)) next.push(...val);
          else if (val !== undefined && val !== null) next.push(val);
        }
      } else if (Object.hasOwn(rec, seg)) {
        const val = rec[seg];
        if (Array.isArray(val)) next.push(...val);
        else if (val !== undefined && val !== null) next.push(val);
      }
    }
    current = next;
    if (current.length === 0) return false;
  }
  return current.some(item => usageValueMatchesCandidate(requiredUsage, item, false));
}

export function extractActualCodings(item: unknown): Array<{ system?: string; code: string }> {
  if (typeof item === 'string') return item.length > 0 ? [{ code: item }] : [];
  if (typeof item === 'boolean') return [{ code: String(item) }];
  const rec = asRecord(item);
  if (rec && typeof rec.code === 'string' && !('value' in rec)) {
    return rec.code.length > 0
      ? [{ ...(typeof rec.system === 'string' ? { system: rec.system } : {}), code: rec.code }]
      : [];
  }
  return extractConceptCodings(item);
}

function extractConceptCodings(value: unknown): Array<{ system?: string; code: string }> {
  const rec = asRecord(value);
  if (!rec || !Array.isArray(rec.coding)) return [];
  const out: Array<{ system?: string; code: string }> = [];
  for (const raw of rec.coding) {
    const c = asRecord(raw);
    if (c && typeof c.code === 'string' && c.code.length > 0) {
      out.push({ ...(typeof c.system === 'string' ? { system: c.system } : {}), code: c.code });
    }
  }
  return out;
}

export function hasBindingMembershipViolation(issues: ValidationIssue[]): boolean {
  return issues.some(isBindingMembershipViolation);
}

/**
 * "Slicing by value sets": sibling slices are told apart by their required
 * bindings, so a repeat outside this slice's value set belongs to another
 * slice (or the open portion), not in error. For a min>0 slice the binding
 * failure only stands when no repeat satisfies the value set at all.
 */
export function applyValueSetSliceMembershipPolicy(
  elementDef: ElementDefinition,
  structureDef: StructureDefinition,
  perCandidateIssues: ValidationIssue[][],
  planCache: TerminologySlicePlanCache,
): ValidationIssue[] {
  const combined = perCandidateIssues.flat();
  if (
    (elementDef.min ?? 0) === 0 ||
    !planCache.isValueSetDiscriminatedSliceRoot(elementDef, structureDef)
  ) {
    return combined;
  }
  const anyCandidateInValueSet = perCandidateIssues.some(
    issues => !hasBindingMembershipViolation(issues),
  );
  if (!anyCandidateInValueSet) return combined;
  return combined.filter(issue => !isBindingMembershipViolation(issue));
}

export function selectValuesForBinding(
  elementDef: ElementDefinition,
  value: unknown,
  structureDef: StructureDefinition,
  planCache: TerminologySlicePlanCache,
): unknown[] {
  const values = Array.isArray(value) ? value : [value];

  if (!elementDef.sliceName) {
    return values;
  }

  const ownPatternOrFixed = getPatternOrFixedValue(elementDef);
  if (ownPatternOrFixed !== undefined) {
    return values.filter(item => matchesPattern(item, ownPatternOrFixed));
  }

  const patternCoding = (elementDef as ElementDefinition & { patternCoding?: Record<string, unknown> }).patternCoding;
  if (patternCoding) {
    if (Array.isArray(value)) {
      return value.filter(item => codingMatchesPattern(item, patternCoding));
    }

    if (
      value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      Array.isArray((value as Record<string, unknown>).coding)
    ) {
      return ((value as Record<string, unknown>).coding as unknown[])
        .filter(item => codingMatchesPattern(item, patternCoding));
    }

    return codingMatchesPattern(value, patternCoding) ? [value] : [];
  }

  const patternCodeableConcept = (
    elementDef as ElementDefinition & { patternCodeableConcept?: Record<string, unknown> }
  ).patternCodeableConcept;
  if (patternCodeableConcept) {
    return values.filter(item => codeableConceptMatchesPattern(item, patternCodeableConcept));
  }

  const ownChildConstraints = planCache.getSliceChildConstraints(structureDef, elementDef);
  if (ownChildConstraints.length > 0) {
    return values.filter(item => elementMatchesSliceChildConstraints(item, elementDef, ownChildConstraints));
  }

  const siblingPatterns = planCache.getSiblingSlicePatterns(structureDef, elementDef);
  if (siblingPatterns.length > 0) {
    return values.filter(item => !siblingPatterns.some(sibling => elementMatchesOwnPattern(sibling, item)));
  }

  return values;
}
