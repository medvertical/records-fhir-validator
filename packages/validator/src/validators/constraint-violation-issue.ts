import type { ValidationIssue } from '@records-fhir/validation-types';
import { isRecord, type FhirResource } from '../core/profile-loader-utils.js';
import type { Constraint, ElementDefinition } from '../core/structure-definition-types.js';
import { createValidationIssue } from '../issues/index.js';
import type { FhirPathDecimalInput, ProfileConformanceLookup } from './fhirpath-as-operator-rewrite.js';
import type { buildUserInvocationTable } from './fhirpath-custom-functions.js';
import { createFHIRPathContext, resolveFunction } from './fhirpath-functions.js';
import { ConstraintExpressionCache, type SynchronousFHIRPathExpressionCache } from './fhirpath-memberof-precheck.js';
import type { ReferenceResolver } from './slice-preparation-scope.js';

type FhirVersion = 'R4' | 'R5' | 'R6';
type ObjectRecord = Record<string, unknown>;

export type BundleResourceInput =
  | Map<string, unknown>
  | unknown[]
  | { entry?: unknown[] }
  | undefined;

export type ResolvePrecheckResult = boolean | null;

const RESOLVE_EXISTS_PATTERN =
  /^\s*(?:(\$this|[A-Za-z][A-Za-z0-9_]*(?:\[[A-Za-z0-9_]+\])?(?:\.[A-Za-z][A-Za-z0-9_]*(?:\[[A-Za-z0-9_]+\])?)*)\.)?resolve\(\)(?:\.ofType\(\s*([A-Za-z][A-Za-z0-9_]*)\s*\))?(?:\.where\((.*)\))?\.exists\(\)\s*$/s;

export interface ResolvePrecheckOptions {
  expression: string;
  context: unknown;
  rootResource: unknown;
  fhirVersion?: FhirVersion;
  bundle?: BundleResourceInput;
  expressionCache?: SynchronousFHIRPathExpressionCache;
  referenceResolver?: ReferenceResolver | null;
}

/**
 * Deterministically evaluates common sync-safe resolve() constraints:
 *
 *   reference.resolve().exists()
 *   reference.resolve().where(active = true).exists()
 *   reference.resolve().ofType(Patient).exists()
 *
 * Returns null when the expression shape is unsupported or when an unresolved
 * external reference would require I/O. That keeps the existing fail-open
 * behaviour for non-deterministic references while closing Bundle/contained
 * false negatives.
 */
export function evaluateResolveExistsConstraint(
  options: ResolvePrecheckOptions,
): ResolvePrecheckResult {
  const match = options.expression.match(RESOLVE_EXISTS_PATTERN);
  if (!match) return null;

  const referencePath = match[1] ?? '$this';
  const expectedType = match[2];
  const predicate = match[3]?.trim();
  if (predicate !== undefined && !isBalancedSingleWhereArg(predicate)) return null;
  const fhirVersion = options.fhirVersion ?? 'R4';
  const fhirPathContext = createFHIRPathContext(options.rootResource, options.bundle, undefined, undefined, options.referenceResolver);
  const rootResourceType = isObjectRecord(options.rootResource) &&
    typeof options.rootResource.resourceType === 'string'
    ? options.rootResource.resourceType
    : undefined;
  const referenceValues = referencePath === '$this'
    ? [options.context]
    : getValuesAtPath(
      options.context,
      stripResourcePrefix(referencePath, rootResourceType),
    );

  if (referenceValues.length === 0) return false;

  let unresolvedNeedsExternalResolution = false;
  const resolvedTargets: unknown[] = [];
  for (const value of referenceValues) {
    const resolved = resolveFunction([value], fhirPathContext);
    if (resolved.length > 0) {
      resolvedTargets.push(...resolved);
      continue;
    }

    if (!options.referenceResolver && !isDeterministicallyUnresolvable(value, options.bundle)) {
      unresolvedNeedsExternalResolution = true;
    }
  }

  const typedTargets = expectedType
    ? resolvedTargets.filter(target =>
      isObjectRecord(target) && target.resourceType === expectedType
    )
    : resolvedTargets;

  if (predicate) {
    let sawIndeterminate = false;
    for (const target of typedTargets) {
      const outcome = evaluatePredicate(
        target,
        predicate,
        options.rootResource,
        fhirVersion,
        options.expressionCache,
      );
      if (outcome === true) return true;
      if (outcome === null) sawIndeterminate = true;
    }
    if (sawIndeterminate) return null;
    return unresolvedNeedsExternalResolution ? null : false;
  }

  if (typedTargets.length > 0) return true;
  return unresolvedNeedsExternalResolution ? null : false;
}

function stripResourcePrefix(path: string, resourceType: string | undefined): string {
  if (!resourceType) return path;
  return path === resourceType
    ? ''
    : path.startsWith(`${resourceType}.`)
      ? path.slice(resourceType.length + 1)
      : path;
}

function getValuesAtPath(resource: unknown, path: string): unknown[] {
  if (!path) return [resource];

  let values: unknown[] = [resource];
  for (const segment of path.split('.')) {
    values = values.flatMap(value => getChildValues(value, segment));
    if (values.length === 0) break;
  }
  return values;
}

function getChildValues(value: unknown, segment: string): unknown[] {
  const containers: unknown[] = [];
  const stack: unknown[] = [value];
  const visitedArrays = new WeakSet<object>();
  while (stack.length > 0) {
    const current = stack.pop();
    if (Array.isArray(current)) {
      if (visitedArrays.has(current)) continue;
      visitedArrays.add(current);
      for (let index = current.length - 1; index >= 0; index--) {
        stack.push(current[index]);
      }
      continue;
    }
    containers.push(current);
  }

  const indexMatch = segment.match(/^(.+)\[(\d+)\]$/);
  const out: unknown[] = [];
  for (const container of containers) {
    if (!isObjectRecord(container)) continue;
    if (indexMatch) {
      const child = container[indexMatch[1]];
      const index = Number(indexMatch[2]);
      if (Array.isArray(child) && child[index] !== undefined) out.push(child[index]);
      continue;
    }

    const child = container[segment];
    if (child === undefined || child === null) continue;
    if (Array.isArray(child)) out.push(...child);
    else out.push(child);
  }
  return out;
}

function isBalancedSingleWhereArg(arg: string): boolean {
  let depth = 0;
  for (let i = 0; i < arg.length; i++) {
    const ch = arg[i];
    if (ch === "'" || ch === '`') {
      const quote = ch;
      while (++i < arg.length) {
        if (arg[i] === '\\') i++;
        else if (arg[i] === quote) break;
      }
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

function evaluatePredicate(
  target: unknown,
  predicate: string,
  rootResource: unknown,
  fhirVersion: FhirVersion,
  expressionCache: SynchronousFHIRPathExpressionCache = new ConstraintExpressionCache(),
): boolean | null {
  try {
    const compiled = expressionCache.getOrCompile(predicate, fhirVersion);
    if (!compiled) return null;
    const result = compiled(
      target,
      { resource: rootResource, rootResource },
      { traceFn: () => {} },
    );
    return fhirPathTruthy(result);
  } catch {
    return null;
  }
}

function fhirPathTruthy(result: unknown): boolean {
  if (result === true) return true;
  if (result === false || result === null || result === undefined) return false;
  if (Array.isArray(result)) {
    if (result.length === 0) return false;
    if (result.every(item => typeof item === 'boolean')) {
      return result.every(Boolean);
    }
    return result.some(item => item === true || (item !== false && item != null));
  }
  if (typeof result === 'number') return result !== 0;
  if (typeof result === 'string') return result.length > 0;
  return true;
}

function isDeterministicallyUnresolvable(value: unknown, bundle: BundleResourceInput): boolean {
  const reference = extractReferenceString(value);
  if (!reference) return true;
  if (reference.startsWith('#')) return true;
  return hasBundleResolutionContext(bundle);
}

function extractReferenceString(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (!isObjectRecord(value)) return null;
  return typeof value.reference === 'string' ? value.reference : null;
}

function hasBundleResolutionContext(bundle: BundleResourceInput): boolean {
  if (!bundle) return false;
  if (bundle instanceof Map) return bundle.size > 0;
  if (Array.isArray(bundle)) return bundle.length > 0;
  return isObjectRecord(bundle) && Array.isArray(bundle.entry) && bundle.entry.length > 0;
}

function isObjectRecord(value: unknown): value is ObjectRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export { isFhirResource, isRecord } from '../core/profile-loader-utils.js';
export type { FhirResource } from '../core/profile-loader-utils.js';

export interface ConstraintValidationState {
  strictnessMode: 'standard' | 'strict';
  fhirVersion: 'R4' | 'R5' | 'R6';
  userInvocationTable: ReturnType<typeof buildUserInvocationTable>;
  bundle?: BundleResourceInput;
  rootResource?: FhirResource;
  inlinedResourceConstraints?: ReadonlySet<Constraint>;
  focusResource?: FhirResource | null;
  referenceResolver?: ReferenceResolver | null;
  /** Resolved paths belong to this validation only; inputs may change between calls. */
  getEvaluationContext?: (path: string) => unknown;
  decimalInput?: FhirPathDecimalInput;
}

export interface ConstraintValidationOptions {
  strictMode?: boolean;
  fhirVersion?: 'R4' | 'R5' | 'R6';
  bundle?: BundleResourceInput;
  referenceResolver?: ReferenceResolver | null;
  /**
   * Outermost FHIRPath %rootResource. Legacy callers also use it as %resource;
   * slice callers supply focusResource separately when an embedded resource
   * owns the node under test.
   */
  rootResource?: FhirResource;
  /** Explicit nearest %resource; null leaves it unbound instead of inventing an owner. */
  inlinedResourceConstraints?: ReadonlySet<Constraint>;
  focusResource?: FhirResource | null;
  /** Conformance to the profiles conformsTo() names, established beforehand. */
  profileConformance?: ProfileConformanceLookup;
  /** Constraints already evaluated by SDFHIRPathExecutor for this resource pass. */
  skipConstraints?: ReadonlySet<Constraint>;
}

export function isElementWithConstraints(
  value: unknown,
): value is ElementDefinition & { constraint: unknown[] } {
  return isRecord(value) &&
    typeof value.path === 'string' &&
    value.path.length > 0 &&
    Array.isArray(value.constraint) &&
    value.constraint.length > 0;
}

export function isConstraint(value: unknown): value is Constraint {
  return isRecord(value) &&
    typeof value.key === 'string' &&
    value.key.length > 0 &&
    (value.severity === 'error' || value.severity === 'warning') &&
    typeof value.human === 'string' &&
    (value.expression === undefined || typeof value.expression === 'string');
}

export function constraintOutcomeIssues(
  passed: boolean,
  resource: FhirResource,
  elementPath: string,
  constraint: Constraint,
  profileUrl: string,
  strictnessMode: ConstraintValidationState['strictnessMode'],
): ValidationIssue[] {
  return passed
    ? []
    : [buildConstraintViolationIssue(resource, elementPath, constraint, profileUrl, strictnessMode)];
}

export function buildConstraintViolationIssue(
  resource: FhirResource,
  elementPath: string,
  constraint: Constraint,
  profileUrl: string,
  strictnessMode: ConstraintValidationState['strictnessMode'],
): ValidationIssue {
  const escalateToError = strictnessMode === 'strict' && constraint.severity === 'warning';
  const isDomConstraint = constraint.key?.startsWith('dom-');
  const isDom6 = constraint.key === 'dom-6';
  const isWarningConstraint = constraint.severity === 'warning' && !escalateToError;
  // A profile that declares `severity: warning` on a constraint means warning,
  // and the reference validator reports it as one. dom-6 is a best-practice
  // narrative rule the reference validator also reports as a warning; the
  // bestPracticeSeverity setting may demote it with the other best practices.
  const issueCode = isDom6
    ? 'dom-6'
    : ((isWarningConstraint && !isDomConstraint)
      ? 'profile-constraint-warning'
      : 'profile-constraint-violation');
  const severityOverride = isDom6
    ? ((constraint.severity === 'error' || escalateToError) ? 'error' : 'warning')
    : undefined;
  const escalationNote = escalateToError ? ' [escalated from warning in strict mode]' : '';

  const issue = createValidationIssue({
    code: issueCode,
    path: isDom6 ? `${elementPath.replace(/\.$/, '')}.text` : elementPath,
    resourceType: resource.resourceType,
    profile: profileUrl,
    customMessage: isDom6
      ? `${constraint.human}${escalationNote}`
      : `Constraint '${constraint.key}' failed: ${constraint.human}${escalationNote}`,
    ruleId: constraint.key,
    details: {
      expression: constraint.expression,
      constraintKey: constraint.key,
      originalSeverity: constraint.severity,
      escalated: escalateToError,
      ...(constraint.source ? { source: constraint.source } : {}),
    },
    severityOverride,
  });
  return constraint.source ? { ...issue, definitionProfile: constraint.source } : issue;
}
