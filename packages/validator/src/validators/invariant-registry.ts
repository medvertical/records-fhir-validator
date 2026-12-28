import type { ValidationIssue } from '@records-fhir/validation-types';
import fhirpath from 'fhirpath';
import { BoundedLruCache } from '../cache/bounded-lru-cache.js';
import { findConcreteChoiceProperty } from '../core/fhir-primitive-sidecar.js';
import { getFhirPathModel } from '../core/fhirpath-context.js';
import { isRecord } from '../core/profile-loader-utils.js';
import type { Constraint, StructureDefinition } from '../core/structure-definition-types.js';
import { createValidationIssue } from '../issues/index.js';
import { logger } from '../logger.js';
import { sensitiveValueMetadata, validationFailureMetadata } from '../utils/sensitive-logging-metadata.js';
import { rewriteCollectionTypeOperators } from './fhirpath-as-operator-rewrite.js';
import { createBoundaryFunction, htmlChecksFunction } from './fhirpath-custom-functions.js';
import { classifyConstraintResult, fixKnownInvariantExpression } from './fhirpath-expression-fixer.js';
import { preprocessTypeLiterals } from './fhirpath-memberof-precheck.js';
import { validateNarrativeDiv, validateXhtmlFragment } from './narrative-xhtml-rules.js';
import { hasNonWhitespaceNarrativeContent, isNarrativeXhtmlWellformed } from './narrative-xhtml-scanner.js';
import { convertUcumValue } from './ucum-quantity-conversion.js';

/**
 * Invariant Registry
 * ------------------
 *
 * Single source of truth for "which constraint keys are owned by a
 * hand-written Records validator, and therefore must NOT be
 * double-evaluated by the generic FHIRPath executor".
 *
 * Before this file, `sd-fhirpath-executor.ts` carried **two** identical
 * hard-coded skip lists (lines 154 and 306 — see Sub-Phase 2d notes),
 * and adding a new specialised handler meant remembering to touch
 * both sites. Miss one and you either silently double-report the
 * constraint or silently skip it, depending which code path fires.
 *
 * The registry collapses that duplication. Every call site goes
 * through `InvariantRegistry.isSpecialised(key)` and the list lives
 * here, alphabetised and annotated.
 *
 * If you add a new specialised invariant handler anywhere in
 * `validators/`, register the key(s) here in the same commit.
 */

/**
 * Maps constraint key → name of the Records file that owns the
 * specialised handler. The value is informational (grep target); the
 * key set is what the dispatcher consults.
 *
 * Source of truth — keep alphabetical by key prefix.
 */
const SPECIALISED_INVARIANT_HANDLERS: Record<string, string> = {
  // Bundle: entry.type + request/response semantics (bdl-1..4 live in
  // resource-specific-constraints-validator.ts). bdl-7 (fullUrl
  // uniqueness) is handled by the structural `BundleValidator` which
  // emits `structural-bundle-fullurl-duplicate`. bdl-8..12 are also in
  // `BundleValidator` because they need Bundle-entry context and Java-parity
  // diagnostics rather than generic FHIRPath output.
  'bdl-1': 'resource-specific-constraints-validator.ts',
  'bdl-2': 'resource-specific-constraints-validator.ts',
  'bdl-3': 'resource-specific-constraints-validator.ts',
  'bdl-4': 'resource-specific-constraints-validator.ts',
  'bdl-7': 'bundle-validator.ts',
  'bdl-8': 'bundle-validator.ts',
  'bdl-9': 'bundle-validator.ts',
  'bdl-10': 'bundle-validator.ts',
  'bdl-11': 'bundle-validator.ts',
  'bdl-12': 'bundle-validator.ts',

  // AllergyIntolerance: clinicalStatus / verificationStatus conditional
  // invariants.
  'ait-1': 'resource-specific-constraints-validator.ts',
  'ait-2': 'resource-specific-constraints-validator.ts',

  // Condition: clinicalStatus / verificationStatus + stage semantics.
  'con-3': 'resource-specific-constraints-validator.ts',
  'con-4': 'resource-specific-constraints-validator.ts',
  'con-5': 'resource-specific-constraints-validator.ts',

  // Composition: section content / emptyReason invariants.
  'cmp-1': 'resource-specific-constraints-validator.ts',
  'cmp-2': 'resource-specific-constraints-validator.ts',

  // CodeSystem / ValueSet: optional canonical names must only be checked when
  // present. The dedicated validator owns that guard; the generic FHIRPath
  // evaluator otherwise treats the empty `name.matches(...)` result as a
  // failed invariant.
  'csd-0': 'canonical-resource-invariant-validator.ts',
  'vsd-0': 'canonical-resource-invariant-validator.ts',

  // DomainResource: contained resource restrictions + narrative
  // presence. dom-2..dom-5 are errors; dom-6 is a best-practice
  // warning handled by best-practice-validator.ts.
  'dom-2': 'constraint-validator.ts',
  'dom-3': 'constraint-validator.ts',
  'dom-4': 'constraint-validator.ts',
  'dom-5': 'constraint-validator.ts',
  'dom-6': 'best-practice-validator.ts',

  // Universal Element constraint — every FHIR element must have a
  // @value or children. Checked in universal-constraints-validator.ts
  // so the generic executor doesn't re-fire it on every nested field.
  'ele-1': 'universal-constraints-validator.ts',

  // Universal Extension constraint — extension.url must be a URI and
  // extension must have either extension.* or value[x], not both.
  //
  // Specialised because the FHIRPath expression
  //   `extension.exists() != value.exists()`
  // uses the polymorphic `value` element which fhirpath.js cannot
  // resolve on raw JS objects — JS has `valueString`, `valueQuantity`,
  // etc., not a literal `value` property. fhirpath.js evaluates
  // `value.exists()` against a non-existent property → returns false →
  // an extension with `valueString="foo"` and no nested `extension`
  // gets `extension.exists()=false`, `value.exists()=false`,
  // `false != false` → constraint violated. Result: a false positive on
  // every well-formed extension that uses a typed value[x].
  //
  // The `ExtensionValidator.validateExtensionStructure` and
  // `ComplexTypeValidator.checkExt1` paths cover the same semantics
  // correctly via JS introspection on `value*` keys.
  'ext-1': 'extension-validator.ts',

  // Observation: componentdataAbsentReason / referenceRange /
  // value-vs-code disambiguation.
  'obs-3': 'resource-specific-constraints-validator.ts',
  'obs-6': 'resource-specific-constraints-validator.ts',
  'obs-7': 'resource-specific-constraints-validator.ts',

  // Patient: contact SHALL have at least one of name/telecom/address/
  // organization.
  'pat-1': 'resource-specific-constraints-validator.ts',

  // Questionnaire: name must be usable as an identifier. The specialised
  // Questionnaire validator emits the Java-compatible que-0 diagnostic.
  'que-0': 'questionnaire-validator.ts',

  // Universal Reference constraint — reference string must be a
  // fragment, literal URL, or URN. Checked in
  // universal-constraints-validator.ts.
  'ref-1': 'universal-constraints-validator.ts',

  // StructureDefinition: root slicing prohibition + snapshot generation
  // exception diagnostics are owned by StructureDefinitionValidator.
  'sdf-20': 'structure-definition-validator.ts',
};

// Note: most canonical-resource naming invariants (`mea-0`, `cnl-0`,
// `sev-0`, `apr-1`, …) are handled by
// `canonical-resource-invariant-validator.ts`, but they are ALSO
// severity=warning in the R4 base package and do not currently appear
// in the generic executor's skip path. Deliberately leaving them out
// of this registry preserves existing behaviour — the generic
// executor already treats most of them as a no-op because they are
// warnings rather than errors. If a future refactor flips them to
// error-severity evaluation, they should be registered here per-key. `csd-0`,
// `vsd-0`, and `que-0` are registered above because focused conformance runs
// prove that their generic diagnostics duplicate or contradict the dedicated
// validators.

export const InvariantRegistry = {
  /**
   * Does Records have a dedicated specialised validator for this
   * constraint key? If true, the generic FHIRPath executor must NOT
   * evaluate this constraint (doing so would double-report it).
   */
  isSpecialised(key: string | undefined): boolean {
    if (!key) return false;
    return Object.hasOwn(SPECIALISED_INVARIANT_HANDLERS, key);
  },

  /**
   * Which file owns the specialised handler for this key? Returns
   * undefined if the key is not specialised. Informational only —
   * dispatch uses `isSpecialised`.
   */
  getHandlerFile(key: string | undefined): string | undefined {
    if (!key || !Object.hasOwn(SPECIALISED_INVARIANT_HANDLERS, key)) return undefined;
    return SPECIALISED_INVARIANT_HANDLERS[key];
  },

  /**
   * Full list of specialised keys, for diagnostics (e.g. spec-coverage
   * reporting + the KNOWN_GAPS cross-reference).
   */
  listSpecialisedKeys(): string[] {
    return Object.keys(SPECIALISED_INVARIANT_HANDLERS).sort();
  },
};

const UCUM_SYSTEM = 'http://unitsofmeasure.org';

/**
 * `rng-2` and `ratrng-2` ("low SHALL have a lower value than high") are out of
 * reach of the generic FHIRPath path on every version, in two different ways:
 * R5+ states them with `lowBoundary()`, which fhirpath.js rejects for Quantity
 * input, and R4's plain `low <= high` answers `true` for two unit-less
 * Quantities. An inverted range therefore goes unreported either way, so the
 * bounds are compared here instead.
 */

type BoundedPair = { constraintKey: string; low: string; high: string };

const BOUNDED_TYPES: Record<string, BoundedPair> = {
    Range: { constraintKey: 'rng-2', low: 'low', high: 'high' },
    RatioRange: { constraintKey: 'ratrng-2', low: 'lowNumerator', high: 'highNumerator' },
};

/** The keys this module owns; the generic evaluator reads them so the two cannot drift. */
export const RANGE_BOUND_CONSTRAINT_KEYS = Object.values(BOUNDED_TYPES).map(pair => pair.constraintKey);

export function isRangeBoundType(typeCode: string): boolean {
    return typeCode in BOUNDED_TYPES;
}

export function checkRangeBounds(
    value: unknown,
    basePath: string,
    typeCode: string,
    fhirVersion: 'R4' | 'R5' | 'R6',
): ValidationIssue | null {
    const bounds = BOUNDED_TYPES[typeCode];
    if (!bounds) return null;
    const range = asRecord(value);
    if (!range) return null;

    const low = asOrderedQuantity(range[bounds.low]);
    const high = asOrderedQuantity(range[bounds.high]);
    if (!low || !high) return null;
    if (!isBackwards(low, high, fhirVersion)) return null;

    return createValidationIssue({
        code: 'profile-constraint-violation',
        path: basePath,
        resourceType: typeCode,
        customMessage:
            `${bounds.constraintKey} violation at ${basePath}: ${typeCode}.${bounds.low} ` +
            `(${describe(low)}) is greater than ${typeCode}.${bounds.high} (${describe(high)}).`,
        severityOverride: 'error',
        details: {
            constraintKey: bounds.constraintKey,
            low: low.value,
            high: high.value,
            ...unitDetail(low),
        },
    });
}

type OrderedQuantity = {
    value: number;
    unit?: string;
    code?: string;
    system?: string;
};

function asOrderedQuantity(value: unknown): OrderedQuantity | null {
    const quantity = asRecord(value);
    if (!quantity) return null;
    // A comparator leaves the bound open-ended, so the pair carries no order.
    if (quantity.comparator !== undefined) return null;
    if (typeof quantity.value !== 'number' || !Number.isFinite(quantity.value)) return null;
    return {
        value: quantity.value,
        unit: typeof quantity.unit === 'string' ? quantity.unit : undefined,
        code: typeof quantity.code === 'string' ? quantity.code : undefined,
        system: typeof quantity.system === 'string' ? quantity.system : undefined,
    };
}

/**
 * R4 compares the values as written. R5 restated the rule over precision
 * boundaries, so there `1.5` and `1.4` no longer conflict — their intervals
 * still touch.
 */
function isBackwards(
    low: OrderedQuantity,
    high: OrderedQuantity,
    fhirVersion: 'R4' | 'R5' | 'R6',
): boolean {
    const lowBound = fhirVersion === 'R4' ? low.value : low.value - halfUnitInLastPlace(low.value);
    const highBound = fhirVersion === 'R4' ? high.value : high.value + halfUnitInLastPlace(high.value);
    const comparableHighBound = onLowScale(highBound, high, low);
    return comparableHighBound !== null && lowBound > comparableHighBound;
}

/**
 * The spec orders the bounds through `comparable()`, which accepts any
 * UCUM-convertible pair. A pair that carries no UCUM code is only comparable
 * when the two unit labels are identical — guessing at a free-text unit would
 * risk turning a valid range into an error.
 */
function onLowScale(
    value: number,
    from: OrderedQuantity,
    low: OrderedQuantity,
): number | null {
    if (isUcum(from) && isUcum(low)) {
        return convertUcumValue(value, from.code!, low.code!);
    }
    if (from.code !== undefined || low.code !== undefined) {
        return from.code === low.code && from.system === low.system ? value : null;
    }
    return from.unit === low.unit ? value : null;
}

function isUcum(quantity: OrderedQuantity): boolean {
    return quantity.system === UCUM_SYSTEM && quantity.code !== undefined;
}

/**
 * JSON parsing drops a written trailing zero, so `1.50` is measured as `1.5`
 * and gets the wider interval. Widening only ever withholds a finding, which
 * is the safe direction for a rule that has never fired.
 */
function halfUnitInLastPlace(value: number): number {
    const text = Math.abs(value).toString();
    if (!/^\d+(?:\.\d+)?$/.test(text)) return 0;
    const point = text.indexOf('.');
    const decimals = point < 0 ? 0 : text.length - point - 1;
    return 0.5 * 10 ** -decimals;
}

function unitDetail(quantity: OrderedQuantity): { unit?: string } {
    const unit = quantity.unit ?? quantity.code;
    return unit === undefined ? {} : { unit };
}

function describe(quantity: OrderedQuantity): string {
    const unit = quantity.unit ?? quantity.code;
    return unit ? `${quantity.value} ${unit}` : String(quantity.value);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown>
        : undefined;
}

const PRIMITIVE_CHOICE_TYPES = new Set([
  'base64Binary', 'boolean', 'canonical', 'code', 'date', 'dateTime', 'decimal',
  'id', 'instant', 'integer', 'integer64', 'markdown', 'oid', 'positiveInt',
  'string', 'time', 'unsignedInt', 'uri', 'url', 'uuid', 'xhtml',
]);

export interface PathSegmentSpec {
  name: string;
  isChoice: boolean;
  choicePrefix?: string;
  allowedTypes?: string[];
}

export interface ConstraintTarget {
  value: unknown;
  path: string;
  /** Concrete FHIR base type/path when traversal crossed a `[x]` choice segment. */
  resolvedBase?: string;
}

/**
 * NarrativeValidator already validates top-level `<ResourceType>.text` and
 * `Composition.section[*].text` (emitting txt-1 / txt-2 with XHTML details).
 * Skip txt-1 / txt-2 on those paths to avoid double-reporting, while still
 * evaluating other nested Narratives (e.g. R5 EvidenceReport.section.text).
 */
export function isOwnedByNarrativeValidator(constraintKey: string, basePath: string): boolean {
  if (constraintKey !== 'txt-1' && constraintKey !== 'txt-2') return false;
  return /^[A-Z][A-Za-z0-9]*\.text$/.test(basePath)
    || /^Composition(?:\.section(?:\[\d+\])?)+\.text$/.test(basePath);
}

export function isNarrativeDivHtmlCheckViolated(constraintKey: string, value: unknown): boolean {
  if (typeof value !== 'string') return false;
  if (constraintKey === 'txt-2') {
    return isNarrativeXhtmlWellformed(value) && !hasNonWhitespaceNarrativeContent(value);
  }
  const issues = validateNarrativeDiv(value, 'Narrative', 'Narrative');
  if (constraintKey === 'txt-1') {
    return issues.some(issue => issue.severity === 'error' && issue.code !== 'narrative-txt2-violation');
  }
  return issues.some(issue => issue.severity === 'error');
}

export function buildPathSegmentSpecs(
  rootPath: string,
  rawSegments: string[],
  choiceTypesByPath: Map<string, string[]>,
): PathSegmentSpec[] {
  const specs: PathSegmentSpec[] = [];
  let currentPath = rootPath;
  for (const segment of rawSegments) {
    currentPath = `${currentPath}.${segment}`;
    if (segment.endsWith('[x]')) {
      specs.push({
        name: segment,
        isChoice: true,
        choicePrefix: segment.slice(0, -3),
        allowedTypes: choiceTypesByPath.get(currentPath),
      });
    } else {
      specs.push({ name: segment, isChoice: false });
    }
  }
  return specs;
}

function resolveConcreteChoice(
  record: Record<string, unknown>,
  choicePrefix: string,
  allowedTypes?: string[],
): { concreteKey: string; typeName: string } | null {
  if (allowedTypes && allowedTypes.length > 0) {
    for (const typeCode of allowedTypes) {
      const candidateKey = `${choicePrefix}${typeCode.charAt(0).toUpperCase()}${typeCode.slice(1)}`;
      if (candidateKey in record && record[candidateKey] !== undefined && record[candidateKey] !== null) {
        return { concreteKey: candidateKey, typeName: typeCode };
      }
    }
  }
  const concreteKey = findConcreteChoiceProperty(record, choicePrefix);
  if (!concreteKey) return null;
  const suffix = concreteKey.slice(choicePrefix.length);
  if (!suffix) return null;
  const lowerFirst = `${suffix.charAt(0).toLowerCase()}${suffix.slice(1)}`;
  const typeName = PRIMITIVE_CHOICE_TYPES.has(lowerFirst) ? lowerFirst : suffix;
  return { concreteKey, typeName };
}

export function resolveConstraintTargets(
  value: Record<string, unknown>,
  basePath: string,
  segments: PathSegmentSpec[],
): ConstraintTarget[] {
  let targets: ConstraintTarget[] = [{ value, path: basePath }];
  for (const segment of segments) {
    const next: ConstraintTarget[] = [];
    for (const target of targets) {
      if (!isRecord(target.value)) continue;
      let propertyKey: string;
      let nextBase: string | undefined;
      if (segment.isChoice) {
        const resolved = resolveConcreteChoice(target.value, segment.choicePrefix!, segment.allowedTypes);
        if (!resolved) continue;
        propertyKey = resolved.concreteKey;
        nextBase = resolved.typeName;
      } else {
        propertyKey = segment.name;
        nextBase = target.resolvedBase ? `${target.resolvedBase}.${segment.name}` : undefined;
      }

      const child = target.value[propertyKey];
      if (child === undefined || child === null) continue;
      if (Array.isArray(child)) {
        child.forEach((item, index) => {
          if (item !== undefined && item !== null) {
            next.push({
              value: item,
              path: `${target.path}.${propertyKey}[${index}]`,
              resolvedBase: nextBase,
            });
          }
        });
      } else {
        next.push({
          value: child,
          path: `${target.path}.${propertyKey}`,
          resolvedBase: nextBase,
        });
      }
    }
    targets = next;
    if (targets.length === 0) break;
  }
  return targets;
}

export function isHtmlChecksExpression(expression: string | undefined): boolean {
  return /^\s*htmlChecks\(\)\s*$/.test(expression ?? '');
}

export function evaluateHtmlChecksConstraint(
  expression: string | undefined,
  context: unknown,
  path: string,
  resourceType: string,
  profileUrl?: string,
  ruleId?: string,
): ValidationIssue[] | null {
  if (!isHtmlChecksExpression(expression)) return null;

  const divValues = collectStringValues(context);
  if (divValues.length === 0) return [];

  // Narrative.div carries the full narrative contract (root div, txt-2);
  // htmlChecks() on any other string element — e.g. the rendering-xhtml
  // extension's valueString — validates an xhtml fragment instead, whose
  // findings are that constraint's (xhtml-ext-1).
  const narrativeContext = pathTargetsNarrativeDiv(path) || contextCarriesNarrativeDiv(context);
  const basePath = narrativeBasePath(path);
  return divValues.flatMap(div =>
    (narrativeContext
      ? validateNarrativeDiv(div, basePath, resourceType)
      : validateXhtmlFragment(div, path, resourceType).map(issue => ({ ...issue, ruleId: issue.ruleId ?? ruleId })))
      .map(issue => ({
        ...issue,
        profile: issue.profile ?? profileUrl,
      })),
  );
}

export function appendHtmlChecksConstraintIssues(
  issues: ValidationIssue[],
  expression: string | undefined,
  context: unknown,
  path: string,
  resourceType: string,
  profileUrl?: string,
  ruleId?: string,
): boolean {
  const htmlCheckIssues = evaluateHtmlChecksConstraint(expression, context, path, resourceType, profileUrl, ruleId);
  if (htmlCheckIssues === null) return false;
  issues.push(...htmlCheckIssues);
  return true;
}

function collectStringValues(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(collectStringValues);
  if (value && typeof value === 'object') {
    const div = (value as { div?: unknown }).div;
    return typeof div === 'string' ? [div] : [];
  }
  return [];
}

function narrativeBasePath(path: string): string {
  return path.replace(/\.div(?:\[\d+\])?$/i, '');
}

function pathTargetsNarrativeDiv(path: string): boolean {
  return /\.div(?:\[\d+\])?$/i.test(path);
}

function contextCarriesNarrativeDiv(context: unknown): boolean {
  if (Array.isArray(context)) return context.some(contextCarriesNarrativeDiv);
  return typeof context === 'object' && context !== null
    && typeof (context as { div?: unknown }).div === 'string';
}

type FhirVersion = 'R4' | 'R5' | 'R6';

/**
 * Constraint keys that already have a dedicated Records reporter for the
 * datatype case. Kept local instead of extending `InvariantRegistry`:
 * that registry also gates the generic SD FHIRPath executor, and
 * registering these keys there would suppress existing findings from
 * profile snapshots that inline datatype rows.
 */
const DATATYPE_CONSTRAINT_OWNERS: Record<string, string> = {
  // attachment-validator emits `attachment-att1-violation` with MIME-level
  // diagnostics; a second generic report would double-fire the same defect.
  'att-1': 'attachment-validator.ts',
  // complex-type-invariants.checkPeriodPer1 compares by instant with
  // precision ranges (DST-safe, partial dates) and emits the established
  // `business-invalid-period-end` code; the raw `start <= end` FHIRPath
  // would both double-report and false-positive on precision overlaps.
  'per-1': 'complex-type-invariants.ts',
  // range-bound-invariants.checkRangeBounds compares the numeric bounds: the
  // R5+ expressions use lowBoundary(), which fhirpath.js rejects for Quantity,
  // and R4's `low <= high` answers true for two unit-less Quantities, so the
  // generic path reports an inverted range on neither version.
  ...Object.fromEntries(
    RANGE_BOUND_CONSTRAINT_KEYS.map(key => [key, 'range-bound-invariants.ts'] as const),
  ),
};

interface DatatypeConstraintPlanEntry {
  /** Snapshot element path the constraint is declared on, e.g. `Timing.repeat`. */
  elementPath: string;
  /** Path segments below the datatype root; empty for root constraints. */
  relativeSegments: PathSegmentSpec[];
  constraint: Constraint;
}

interface DatatypeInvariantInput {
  value: Record<string, unknown>;
  structureDef: StructureDefinition;
  basePath: string;
  profileUrl: string;
  fhirVersion: FhirVersion;
}

type CompiledExpression = (
  context: unknown,
  envVars: Record<string, unknown>,
  options: Record<string, unknown>,
) => unknown;

type DatatypeInvocationTable = NonNullable<
  NonNullable<Parameters<typeof fhirpath.compile>[2]>['userInvocationTable']
>;

const MAX_COMPILED_EXPRESSIONS = 256;

const INVOCATION_TABLES: Record<FhirVersion, DatatypeInvocationTable> = {
  R4: buildDatatypeInvocationTable('R4'),
  R5: buildDatatypeInvocationTable('R5'),
  R6: buildDatatypeInvocationTable('R6'),
};

function buildDatatypeInvocationTable(fhirVersion: FhirVersion): DatatypeInvocationTable {
  return {
    htmlChecks: htmlChecksFunction,
    lowBoundary: createBoundaryFunction('lowBoundary', fhirVersion),
    highBoundary: createBoundaryFunction('highBoundary', fhirVersion),
  };
}

export class DatatypeInvariantEvaluator {
  private readonly planCache = new WeakMap<StructureDefinition, DatatypeConstraintPlanEntry[]>();
  // null marks a failed compile so broken expressions are not retried per element.
  private readonly compiledExpressions = new BoundedLruCache<string, CompiledExpression | null>(
    MAX_COMPILED_EXPRESSIONS,
  );

  evaluate(input: DatatypeInvariantInput): ValidationIssue[] {
    const plan = this.getPlan(input.structureDef);
    if (plan.length === 0) return [];

    const rootResourceType = rootResourceTypeFromPath(input.basePath, input.structureDef.type ?? 'Element');
    const issues: ValidationIssue[] = [];
    for (const entry of plan) {
      if (isOwnedByNarrativeValidator(entry.constraint.key, input.basePath)) continue;
      for (const target of resolveConstraintTargets(input.value, input.basePath, entry.relativeSegments)) {
        if (this.isViolated(entry, target, input.fhirVersion, rootResourceType)) {
          issues.push(buildDatatypeInvariantIssue(entry.constraint, target.path, input));
        }
      }
    }
    return issues;
  }

  private getPlan(structureDef: StructureDefinition): DatatypeConstraintPlanEntry[] {
    const cached = this.planCache.get(structureDef);
    if (cached) return cached;
    const plan = collectEvaluableConstraints(structureDef);
    this.planCache.set(structureDef, plan);
    return plan;
  }

  private isViolated(
    entry: DatatypeConstraintPlanEntry,
    target: ConstraintTarget,
    fhirVersion: FhirVersion,
    rootResourceType: string,
  ): boolean {
    if (isHtmlChecksExpression(entry.constraint.expression) && entry.elementPath === 'Narrative.div') {
      return isNarrativeDivHtmlCheckViolated(entry.constraint.key, target.value);
    }

    const effectiveBase = target.resolvedBase ?? entry.elementPath;
    const compiled = this.getCompiled(entry, effectiveBase, fhirVersion, rootResourceType);
    if (!compiled) return false;
    try {
      const result = compiled(target.value, {}, {
        traceFn: () => {},
        userInvocationTable: INVOCATION_TABLES[fhirVersion],
      });
      // Non-boolean results mean the expression did not evaluate as an
      // invariant; treat as unevaluated rather than emitting per-element noise.
      return classifyConstraintResult(result).status === 'failed';
    } catch (error) {
      logger.debug(
        '[DatatypeInvariant] Evaluation failed',
        {
          ...validationFailureMetadata(error),
          ...sensitiveValueMetadata(entry.constraint.key, effectiveBase),
        },
      );
      return false;
    }
  }

  private getCompiled(
    entry: DatatypeConstraintPlanEntry,
    effectiveBase: string,
    fhirVersion: FhirVersion,
    rootResourceType: string,
  ): CompiledExpression | null {
    const expression = entry.constraint.expression ?? '';
    const key = `${fhirVersion}|${rootResourceType}|${effectiveBase}|${entry.constraint.key}|${expression}`;
    const cached = this.compiledExpressions.get(key);
    if (cached !== undefined) return cached;

    let compiled: CompiledExpression | null = null;
    try {
      const fixed = fixKnownInvariantExpression(expression, entry.constraint.key, fhirVersion);
      const preprocessed = preprocessTypeLiterals(fixed, {
        elementType: effectiveBase.includes('.') || effectiveBase.includes('[x]') ? null : effectiveBase,
        resourceType: rootResourceType,
        rootResourceType,
        fhirVersion,
      });
      const rewritten = rewriteCollectionTypeOperators(preprocessed);
      const compileInput = effectiveBase.includes('[x]')
        ? rewritten
        : { base: effectiveBase, expression: rewritten };
      // `base` types the context (e.g. Range.low as Quantity) so operators
      // like `low <= high` use FHIR Quantity semantics instead of raw JS.
      compiled = fhirpath.compile(
        compileInput,
        getFhirPathModel(fhirVersion),
        {
          async: false,
          preciseMath: true,
          userInvocationTable: INVOCATION_TABLES[fhirVersion],
        },
      ) as CompiledExpression;
    } catch (error) {
      logger.debug(
        '[DatatypeInvariant] Compile failed',
        {
          ...validationFailureMetadata(error),
          ...sensitiveValueMetadata(entry.constraint.key, effectiveBase),
        },
      );
    }
    this.compiledExpressions.set(key, compiled);
    return compiled;
  }
}

function collectEvaluableConstraints(structureDef: StructureDefinition): DatatypeConstraintPlanEntry[] {
  const elements = structureDef.snapshot?.element ?? [];
  const rootPath = elements[0]?.path;
  if (!rootPath || rootPath.includes('.')) return [];

  const choiceTypesByPath = new Map<string, string[]>();
  for (const element of elements) {
    if (!element.path?.endsWith('[x]')) continue;
    const types = (element.type ?? [])
      .map(typeEntry => typeEntry.code)
      .filter((code): code is string => typeof code === 'string' && code.length > 0);
    if (types.length > 0) {
      choiceTypesByPath.set(element.path, types);
    }
  }

  const plan: DatatypeConstraintPlanEntry[] = [];
  for (const element of elements) {
    if (!element.constraint?.length) continue;
    if (element.path !== rootPath && !element.path.startsWith(`${rootPath}.`)) continue;
    const rawSegments = element.path === rootPath
      ? []
      : element.path.slice(rootPath.length + 1).split('.');
    const relativeSegments = buildPathSegmentSpecs(rootPath, rawSegments, choiceTypesByPath);

    for (const constraint of element.constraint) {
      if (isEvaluableConstraint(constraint)) {
        plan.push({ elementPath: element.path, relativeSegments, constraint });
      }
    }
  }
  return plan;
}

function isEvaluableConstraint(constraint: Constraint): boolean {
  if (!constraint.expression) return false;
  if (constraint.severity !== 'error' && constraint.severity !== 'warning') return false;
  if (DATATYPE_CONSTRAINT_OWNERS[constraint.key]) return false;
  // Covers ele-1 / ext-1 / ref-1 — each has a dedicated JS reporter.
  if (InvariantRegistry.isSpecialised(constraint.key)) return false;
  return true;
}

function buildDatatypeInvariantIssue(
  constraint: Constraint,
  path: string,
  input: DatatypeInvariantInput,
): ValidationIssue {
  const isWarning = constraint.severity === 'warning';
  return createValidationIssue({
    code: isWarning ? 'profile-constraint-warning' : 'profile-constraint-violation',
    path,
    resourceType: rootResourceTypeFromPath(input.basePath, input.structureDef.type ?? 'Element'),
    profile: input.profileUrl || undefined,
    customMessage: `Constraint '${constraint.key}' failed: ${constraint.human}`,
    severityOverride: isWarning ? 'warning' : 'error',
    ruleId: constraint.key,
    details: {
      expression: constraint.expression,
      constraintKey: constraint.key,
      originalSeverity: constraint.severity,
    },
  });
}

function rootResourceTypeFromPath(basePath: string, fallback: string): string {
  const rootSegment = basePath.split('.')[0]?.replace(/\[\d+\]$/, '');
  return rootSegment && /^[A-Z]/.test(rootSegment) ? rootSegment : fallback;
}
