import type { ValidationIssue } from '@records-fhir/validation-types';
import fhirpath from 'fhirpath';
import { BoundedLruCache } from '../cache/bounded-lru-cache.js';
import { isConcreteChoiceProperty, splitConcreteChoiceProperty } from '../core/fhir-primitive-sidecar.js';
import { getFhirPathModel } from '../core/fhirpath-context.js';
import { observeFHIRPathConformanceInputs } from '../core/profile-conformance-reuse.js';
import type { Constraint } from '../core/structure-definition-types.js';
import { copyNumberSources } from '../input/fhir-xml-node-converter.js';
import { createValidationIssue } from '../issues/index.js';
import { getErrorMessage } from '../utils/sensitive-logging-metadata.js';
import { evaluateResolveExistsConstraint } from './constraint-violation-issue.js';
import { DecimalSourceUnavailableError, type FhirPathDecimalInput } from './fhirpath-as-operator-rewrite.js';
import type { FHIRPathBundleInput, FHIRPathTerminologyResolver } from './fhirpath-functions.js';
import { evaluateCachedMemberOf, evaluateSimpleMemberOfExists, rewriteLegacyValueSetInExists, type SynchronousFHIRPathExpressionCache } from './fhirpath-memberof-precheck.js';
import { checkFhirpathSandbox } from './fhirpath-sandbox.js';
import { appendHtmlChecksConstraintIssues } from './invariant-registry.js';
import type { ReferenceResolver } from './slice-preparation-scope.js';
import type { ValueSetCache } from './valueset-cache.js';
import type { ValueSetPackageLoader } from './valueset-package-loader.js';

/**
 * FHIR primitive type codes. Choice property names capitalise the first
 * letter of the type (`valueString`, `valueDateTime`); these are the
 * lower-cased forms used in FHIRPath `as`/`ofType` expressions.
 */
const FHIR_PRIMITIVE_TYPES = new Set([
    'base64Binary', 'boolean', 'canonical', 'code', 'date', 'dateTime',
    'decimal', 'id', 'instant', 'integer', 'integer64', 'markdown', 'oid',
    'positiveInt', 'string', 'time', 'unsignedInt', 'uri', 'url', 'uuid',
]);

type ObjectRecord = Record<string, unknown>;

interface ChoiceMatchInput {
    element?: unknown;
    resourcePath?: unknown;
    data?: unknown;
}

export interface ChoiceTypeCastResolution {
    /** Skip the constraint entirely (fail open) — concrete type matches no cast. */
    skip: boolean;
    /** Expression to evaluate (cast may be stripped when it is a verified no-op). */
    expression: string;
}

/**
 * Resolve how a constraint that narrows a polymorphic `value[x]` via
 * `as`/`ofType` should be handled, given the instance's concrete type.
 *
 * fhirpath.js cannot type a bare choice value without a model annotation, so
 * `($this as dateTime)` returns empty even when the instance *is* a dateTime,
 * silently dropping the check. Two outcomes:
 *
 * - Concrete type matches none of the cast targets → skip (Java does the same;
 *   evaluating would turn a type-guard into a spurious violation).
 * - Concrete type matches the single cast target → strip the cast (it is a
 *   verified no-op: `$this as dateTime` ≡ `$this` when `$this` is a dateTime),
 *   so the rest of the expression actually evaluates.
 *
 * Mixed-target expressions (`(value as Quantity) or (value as string)`) are
 * left untouched to avoid unsafe rewrites.
 */
export function resolveChoiceTypeCast(expression: string, matched: unknown): ChoiceTypeCastResolution {
    const unchanged: ChoiceTypeCastResolution = { skip: false, expression };
    const match = toChoiceMatch(matched);
    if (!getElementPath(match)?.includes('[x]')) return unchanged;

    const castTargets = extractCastTargets(expression);
    if (castTargets.length === 0) return unchanged;

    const concreteType =
        deriveChoiceTypeFromConcretePath(match) ?? inferChoiceRuntimeType(match?.data);
    if (!concreteType) return unchanged;

    if (!castTargets.includes(concreteType)) {
        return { skip: true, expression };
    }

    // Concrete type matches. Strip the (now-redundant) cast only when it is the
    // sole distinct target, so a single type-guard invariant evaluates instead
    // of collapsing to empty. Mixed targets stay as-is.
    const distinctTargets = new Set(castTargets);
    if (distinctTargets.size === 1) {
        return { skip: false, expression: stripCast(expression, concreteType) };
    }
    return unchanged;
}

/**
 * Remove `<operand> as Type` / `<operand>.ofType(Type)` narrowing for a cast
 * whose target equals the instance's concrete type, leaving the operand.
 */
function stripCast(expression: string, type: string): string {
    const escaped = type.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return expression
        .replace(new RegExp(`\\s+as\\s+${escaped}\\b`, 'g'), '')
        .replace(new RegExp(`\\.ofType\\(\\s*${escaped}\\s*\\)`, 'g'), '');
}

/**
 * Collect the type names referenced by `... as Type` and `.ofType(Type)`
 * in a FHIRPath expression. `is` is intentionally excluded: it yields a
 * boolean (`false` on mismatch) rather than an empty collection, so it does
 * not produce the spurious-violation pattern that warrants skipping.
 */
function extractCastTargets(expression: string): string[] {
    const targets: string[] = [];
    const asPattern = /\bas\s+([A-Za-z][A-Za-z0-9]*)/g;
    const ofTypePattern = /\bofType\s*\(\s*([A-Za-z][A-Za-z0-9]*)\s*\)/g;
    for (const pattern of [asPattern, ofTypePattern]) {
        let match: RegExpExecArray | null;
        while ((match = pattern.exec(expression)) !== null) {
            targets.push(match[1]);
        }
    }
    return targets;
}

/**
 * Derive the concrete choice type from the matched element's resource path.
 * The element matcher records the concrete property (`Observation.valueQuantity`)
 * as `resourcePath` while the SD path stays polymorphic (`Observation.value[x]`),
 * so the suffix is an unambiguous type discriminator — robust where the
 * structural `inferChoiceRuntimeType` heuristic is blind (primitives, Coding,
 * Identifier, Range, Money, …).
 */
export function deriveChoiceTypeFromConcretePath(matched: unknown): string | null {
    const match = toChoiceMatch(matched);
    const resourcePath = typeof match?.resourcePath === 'string' ? match.resourcePath : undefined;
    const sdPath = getElementPath(match);
    if (!resourcePath || !sdPath) return null;

    const concreteProp = lastSegment(resourcePath).replace(/\[\d+\]$/, '');
    const polymorphicSegment = lastSegment(sdPath);
    if (!polymorphicSegment.endsWith('[x]')) return null;

    const base = polymorphicSegment.slice(0, -'[x]'.length);
    if (!isConcreteChoiceProperty(concreteProp, base)) return null;

    const suffix = concreteProp.slice(base.length);
    const primitiveCandidate = suffix.charAt(0).toLowerCase() + suffix.slice(1);
    return FHIR_PRIMITIVE_TYPES.has(primitiveCandidate) ? primitiveCandidate : suffix;
}

function lastSegment(path: string): string {
    const dot = path.lastIndexOf('.');
    return dot >= 0 ? path.slice(dot + 1) : path;
}

/** Whether a property base names a choice element; undefined when unknown. */
export type ChoiceElementLookup = (base: string) => boolean | undefined;

export function prepareElementContext(
    context: unknown,
    expression: string,
    isChoiceElement: ChoiceElementLookup = () => undefined,
): unknown {
    return prepareElementContextValue(context, expression, isChoiceElement, new WeakMap<object, unknown>());
}

function prepareElementContextValue(
    context: unknown,
    expression: string,
    isChoiceElement: ChoiceElementLookup,
    visited: WeakMap<object, unknown>,
): unknown {
    if (Array.isArray(context)) {
        const existing = visited.get(context);
        if (existing !== undefined) return existing;

        const normalizedItems: unknown[] = [];
        visited.set(context, normalizedItems);
        for (const item of context) {
            normalizedItems.push(prepareElementContextValue(item, expression, isChoiceElement, visited));
        }
        return normalizedItems;
    }

    if (!isObjectRecord(context) || typeof context.resourceType === 'string') {
        return context;
    }

    const keys = Object.keys(context);
    let normalized: ObjectRecord | undefined;

    const concreteChoices = keys
        .map(key => ({ key, choice: splitConcreteChoiceProperty(key) }))
        .filter((entry): entry is { key: string; choice: { baseName: string; typeSuffix: string } } =>
            entry.choice !== null
        );
    for (const { key: concreteKey, choice } of concreteChoices) {
        const base = choice.baseName;
        if (!new RegExp(`\\b${base}\\b`).test(expression)) continue;
        if (context[base] !== undefined || isChoiceElement(base) === false) continue;
        normalized ??= { ...context };
        normalized[base] = context[concreteKey];
    }
    // A choice value can exist through its sidecar alone (`_valueBoolean`
    // carrying a data-absent-reason); fhirpath.js reads `_value` as that.
    for (const key of keys) {
        const choice = key.startsWith('_') ? splitConcreteChoiceProperty(key.slice(1)) : null;
        if (!choice) continue;
        const base = choice.baseName;
        if (!new RegExp(`\\b${base}\\b`).test(expression)) continue;
        if (context[`_${base}`] !== undefined || isChoiceElement(base) === false) continue;
        normalized ??= { ...context };
        normalized[`_${base}`] = context[key];
    }

    return normalized ?? context;
}

function inferChoiceRuntimeType(value: unknown): string | null {
    if (value === null || value === undefined) return null;
    if (typeof value === 'boolean') return 'boolean';
    if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'decimal';
    if (!isObjectRecord(value)) return null;
    if ('start' in value || 'end' in value) return 'Period';
    if ('value' in value && ('unit' in value || 'code' in value || 'system' in value)) return 'Quantity';
    if ('coding' in value || 'text' in value) return 'CodeableConcept';
    if ('reference' in value) return 'Reference';
    return null;
}

function toChoiceMatch(value: unknown): ChoiceMatchInput | null {
    return isObjectRecord(value) ? value : null;
}

function getElementPath(match: ChoiceMatchInput | null): string | undefined {
    if (!isObjectRecord(match?.element)) return undefined;
    return typeof match.element.path === 'string' ? match.element.path : undefined;
}

function isObjectRecord(value: unknown): value is ObjectRecord {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * A complex datatype (`Questionnaire.useContext[0]`) or BackboneElement
 * (`RiskAssessment.prediction[0]`) reached as raw JSON carries no type for
 * fhirpath.js, so a type test on one of its choices (sdc-uc-1: `value is
 * CodeableConcept`, ras-2: `probability is decimal`) fails even when the JSON
 * key carries the concrete type suffix. Named as a pseudo-resource of its
 * datatype or model definition path, fhirpath.js types the choice again. Only
 * a context whose datatype or backbone definition path declares that choice is
 * renamed; everything else keeps the plain normalization.
 */
export function typeChoiceContext(
    context: unknown,
    expression: string,
    path: string,
    fhirVersion: 'R4' | 'R5' | 'R6',
): unknown {
    if (!isObjectRecord(context) || typeof context.resourceType === 'string') return context;
    const typedBases = Object.keys(context)
        .map(key => splitConcreteChoiceProperty(key)?.baseName)
        .filter((base): base is string => typeof base === 'string'
            && new RegExp(`\\b${base}\\s+(?:is|as)\\s+[A-Za-z]|\\b${base}\\s*\\.\\s*(?:ofType|is|as)\\s*\\(`).test(expression));
    if (typedBases.length === 0) return context;
    const model = getFhirPathModel(fhirVersion);
    const definitionPath = followContentReferences(
        definitionPathOf(path),
        model.pathsDefinedElsewhere as Record<string, string | undefined>,
    );
    const datatype = (model.path2Type as Record<string, string | undefined>)[definitionPath];
    const choices = model.choiceTypePaths as Record<string, string[] | undefined>;
    const modelOwner = [datatype, definitionPath].find(
        (owner): owner is string => Boolean(owner) && typedBases.every(base => choices[`${owner}.${base}`]),
    );
    if (!modelOwner) return context;
    return copyNumberSources(context, { resourceType: modelOwner, ...context });
}

/**
 * Which property bases of the element at `path` the FHIRPath model knows as
 * choices. On a TestScript assert, `responseCode` is an element of its own,
 * not `response[x]` typed code, so tst-5 must not count it twice. A path the
 * model does not know (a slice, a nested item) keeps the lenient reading.
 */
export function choiceElementsAt(path: string, fhirVersion: 'R4' | 'R5' | 'R6'): ChoiceElementLookup {
    const model = getFhirPathModel(fhirVersion);
    const types = model.path2Type as Record<string, string | undefined>;
    const choices = model.choiceTypePaths as Record<string, string[] | undefined>;
    const definitionPath = followContentReferences(
        definitionPathOf(path),
        model.pathsDefinedElsewhere as Record<string, string | undefined>,
    );
    const owners = [definitionPath, types[definitionPath]].filter((owner): owner is string => Boolean(owner));
    return base => {
        if (owners.some(owner => choices[`${owner}.${base}`])) return true;
        if (owners.some(owner => types[`${owner}.${base}`])) return false;
        return undefined;
    };
}

/**
 * An element defined by content reference (`TestScript.test.action.assert` is
 * `TestScript.setup.action.assert`) has its children only under the path it
 * refers to; without following it, `response` looks undefined and takes
 * `responseCode` as a choice alias.
 */
function followContentReferences(path: string, definedElsewhere: Record<string, string | undefined>): string {
    let current = path;
    for (let hop = 0; hop < 8; hop += 1) {
        const segments = current.split('.');
        const end = segments.findLastIndex((_, index) => definedElsewhere[segments.slice(0, index + 1).join('.')] !== undefined);
        if (end < 0) return current;
        current = [definedElsewhere[segments.slice(0, end + 1).join('.')], ...segments.slice(end + 1)].join('.');
    }
    return current;
}

// `Bundle.entry[0].resource/*Patient/p*/.address[0]` reads as `Patient.address`.
function definitionPathOf(path: string): string {
    const markers = [...path.matchAll(/\/\*([A-Za-z]+)(?:\/[^*]*)?\*\//g)];
    const last = markers.at(-1);
    const local = last?.index === undefined ? path : `${last[1]}${path.slice(last.index + last[0].length)}`;
    return local.replace(/\[[^\]]*\]/g, '');
}

export function createConstraintViolation(
  constraint: Constraint,
  path: string,
  resourceType: string,
  profileUrl?: string,
): ValidationIssue {
  const issue = createValidationIssue({
    code: `constraint-violation-${constraint.key}`,
    path,
    resourceType,
    profile: profileUrl,
    customMessage: constraint.human || `Constraint ${constraint.key} failed: ${constraint.expression}`,
    severityOverride: constraint.severity === 'error' ? 'error' : 'warning',
    aspectOverride: 'profile',
    ruleId: constraint.key,
    details: {
      expression: constraint.expression,
      constraintKey: constraint.key,
      originalSeverity: constraint.severity,
      ...(constraint.source ? { source: constraint.source } : {}),
    },
  });
  return constraint.source ? { ...issue, definitionProfile: constraint.source } : issue;
}

export function createConstraintEvaluationError(
  constraint: Constraint,
  path: string,
  resourceType: string,
  error: unknown,
  profileUrl?: string,
): ValidationIssue {
  const message = getEvaluationErrorMessage(error);
  const issue = createValidationIssue({
    code: 'profile-constraint-evaluation-error',
    path,
    resourceType,
    profile: profileUrl,
    customMessage:
      `Constraint '${constraint.key}' could not be evaluated: ${message}. ` +
      'The underlying data was NOT checked against this constraint.',
    severityOverride: 'information',
    aspectOverride: 'profile',
    ruleId: constraint.key,
    details: {
      expression: constraint.expression,
      constraintKey: constraint.key,
      ...(constraint.source ? { source: constraint.source } : {}),
      evaluationError: message,
      ...(error instanceof DecimalSourceUnavailableError ? { reason: 'decimal-source-unavailable' } : {}),
      // The data was not checked, so the result is incomplete rather than
      // conformant; the quality lanes read this to tell the two apart.
      validationStatus: 'incomplete',
      validationComplete: false,
    },
  });
  return constraint.source ? { ...issue, definitionProfile: constraint.source } : issue;
}

export function getEvaluationErrorMessage(error: unknown): string {
  return getErrorMessage(error);
}

export function isUnsupportedAsyncFHIRPathError(error: unknown): boolean {
  const message = getEvaluationErrorMessage(error).toLowerCase();
  return (
    message.includes('asynchronous function') ||
    message.includes('async function')
  ) && message.includes('not allowed');
}

export function constraintPassed(result: unknown): boolean {
    // FHIR invariants are required to evaluate to the Boolean value `true`.
    // An empty collection is not success: in three-valued FHIRPath logic an
    // expression such as `emptyCollection implies false` evaluates to empty,
    // which the reference validator correctly reports as a failed invariant.
    if (result === undefined || result === null) return false;
    if (typeof result === 'boolean') return result;
    if (Array.isArray(result)) {
        if (result.length === 0) return false;
        if (result.every(item => typeof item === 'boolean')) {
            return result.every(Boolean);
        }
        return false;
    }
    return false;
}

type FhirVersion = 'R4' | 'R5' | 'R6';

export interface ConstraintTargetEvaluation {
  constraint: Constraint;
  expression: string;
  context: unknown;
  rootResource: unknown;
  /** %resource: the resource containing the node, when it is not the root. */
  focusResource?: unknown;
  resolveRootResource: unknown;
  path: string;
  resourceType: string;
  userInvocationTable: unknown;
  profileUrl?: string;
  fhirVersion: FhirVersion;
  bundle?: FHIRPathBundleInput;
  referenceResolver?: ReferenceResolver | null;
  decimalInput?: FhirPathDecimalInput;
  checkHtml?: boolean;
  memberOfValueSetLoader: ValueSetPackageLoader;
  valueSetCache: ValueSetCache;
  expressionCache: SynchronousFHIRPathExpressionCache;
  terminologyResolver?: FHIRPathTerminologyResolver;
  evaluateExpression(
    expression: string,
    context: unknown,
    rootResource: unknown,
    userInvocationTable: unknown,
    fhirVersion: FhirVersion,
    terminologyResolver?: FHIRPathTerminologyResolver,
    focusResource?: unknown,
  ): unknown | Promise<unknown>;
}

export async function evaluateConstraintTarget(
  target: ConstraintTargetEvaluation,
): Promise<ValidationIssue[]> {
  const issues: ValidationIssue[] = [];
  if (appendHtmlIssues(target, issues)) return issues;
  observeFHIRPathConformanceInputs(target.expression);

  // Local prechecks must not override the configured resolver's stores or policy.
  const memberOfPassed = target.terminologyResolver ? null : await evaluateSimpleMemberOfExists(
    target.expression,
    target.context,
    target.resourceType,
    target.memberOfValueSetLoader,
    target.fhirVersion,
    Boolean(target.terminologyResolver),
  );
  if (memberOfPassed !== null) {
    return resultIssues(target, memberOfPassed);
  }

  const cachedMemberOf = target.terminologyResolver
    ? null
    : await evaluateCachedMemberOf(
      target.expression,
      prepareElementContext(target.context, target.expression, choiceElementsAt(target.path, target.fhirVersion)),
      target.valueSetCache,
      target.memberOfValueSetLoader,
      target.fhirVersion,
      Boolean(target.terminologyResolver),
      target.expressionCache,
    );
  if (cachedMemberOf !== null) {
    return resultIssues(target, cachedMemberOf);
  }

  const resolveExists = evaluateResolveExistsConstraint({
    expression: target.expression,
    context: target.context,
    rootResource: target.resolveRootResource,
    fhirVersion: target.fhirVersion,
    bundle: target.bundle,
    expressionCache: target.expressionCache,
    referenceResolver: target.referenceResolver,
  });
  if (resolveExists !== null) {
    return resultIssues(target, resolveExists);
  }

  const result = await target.evaluateExpression(
    target.terminologyResolver
      ? rewriteLegacyValueSetInExists(target.expression)
      : target.expression,
    prepareElementContext(
      typeChoiceContext(target.context, target.expression, target.path, target.fhirVersion),
      target.expression,
      choiceElementsAt(target.path, target.fhirVersion),
    ),
    target.rootResource,
    target.userInvocationTable,
    target.fhirVersion,
    target.terminologyResolver,
    target.focusResource,
  );
  return resultIssues(target, constraintPassed(result));
}

function appendHtmlIssues(
  target: ConstraintTargetEvaluation,
  issues: ValidationIssue[],
): boolean {
  return target.checkHtml !== false && appendHtmlChecksConstraintIssues(
    issues,
    target.expression,
    target.context,
    target.path,
    target.resourceType,
    target.profileUrl,
    target.constraint.key,
  );
}

function resultIssues(
  target: ConstraintTargetEvaluation,
  passed: boolean,
): ValidationIssue[] {
  return passed
    ? []
    : [createConstraintViolation(
      target.constraint,
      target.path,
      target.resourceType,
      target.profileUrl,
    )];
}

type CompiledExpression = ReturnType<typeof fhirpath.compile>;

const CONTEXT_INVARIANT_CACHE_SIZE = 256;
const compiledInvariants = new BoundedLruCache<string, CompiledExpression | null>(CONTEXT_INVARIANT_CACHE_SIZE);
const UNSUPPORTED_SYNC_FUNCTIONS = /\b(?:resolve|memberOf|conformsTo)\s*\(/;

export interface EvaluateExtensionContextInvariantsInput {
  url: string;
  path: string;
  elementPath: string;
  resourceType: string;
  fhirVersion: 'R4' | 'R5' | 'R6';
  invariants: readonly string[];
  parentElement: unknown;
  extension: Record<string, unknown>;
  resource: unknown;
  rootResource?: unknown;
}

/**
 * Evaluates FHIR `StructureDefinition.contextInvariant` expressions against
 * the parent element where the extension is attached, with `%extension` bound
 * to the extension instance. Expressions requiring external resolvers or that
 * fail to compile/evaluate are skipped rather than fabricating false errors.
 */
export function evaluateExtensionContextInvariants(
  input: EvaluateExtensionContextInvariantsInput,
): ValidationIssue[] {
  if (!input.invariants.length || input.parentElement === undefined || input.parentElement === null) {
    return [];
  }
  const issues: ValidationIssue[] = [];
  for (const rawExpression of input.invariants) {
    const expression = rawExpression.trim();
    if (!expression || UNSUPPORTED_SYNC_FUNCTIONS.test(expression)) continue;
    const compiled = getOrCompileContextInvariant(expression, input.fhirVersion);
    if (!compiled) continue;
    let result: unknown;
    try {
      result = compiled(
        input.parentElement,
        {
          resource: input.resource,
          rootResource: input.rootResource ?? input.resource,
          extension: input.extension,
        },
        { traceFn: () => {} },
      );
    } catch {
      continue;
    }
    if (!constraintPassed(result)) {
      issues.push(createValidationIssue({
        code: 'profile-extension-context-wrong',
        path: input.path,
        resourceType: input.resourceType,
        customMessage:
          `The extension ${input.url} is not allowed to be used at this point ` +
          `(does not satisfy contextInvariant '${expression}')`,
        details: {
          url: input.url,
          elementPath: input.elementPath,
          contextInvariant: expression,
        },
      }));
    }
  }
  return issues;
}

function getOrCompileContextInvariant(
  expression: string,
  fhirVersion: 'R4' | 'R5' | 'R6',
): CompiledExpression | null {
  const key = `${fhirVersion}|${expression}`;
  const cached = compiledInvariants.get(key);
  if (cached !== undefined) return cached;
  const sandbox = checkFhirpathSandbox(expression, {
    expressionLength: 4_096,
    functionCallCount: 64,
    nestingDepth: 16,
    allowRepeat: true,
  });
  if (!sandbox.ok) {
    compiledInvariants.set(key, null);
    return null;
  }
  try {
    const compiled = fhirpath.compile(expression, getFhirPathModel(fhirVersion), { async: false });
    compiledInvariants.set(key, compiled);
    return compiled;
  } catch {
    compiledInvariants.set(key, null);
    return null;
  }
}
