import type { ValidationIssue } from '@records-fhir/validation-types';
import { observeFHIRPathConformanceInputs } from '../core/profile-conformance-reuse.js';
import { isFhirResource, resourceTypeOf } from '../core/profile-loader-utils.js';
import type { Constraint } from '../core/structure-definition-types.js';
import { createValidationIssue } from '../issues/index.js';
import { logger } from '../logger.js';
import { sensitiveValueMetadata, validationFailureMetadata } from '../utils/sensitive-logging-metadata.js';
import { resolveConstraintContext } from './constraint-context-resolver.js';
import { constraintOutcomeIssues, evaluateResolveExistsConstraint, type ConstraintValidationState, type FhirResource } from './constraint-violation-issue.js';
import { withDecimalSourceGuards } from './fhirpath-as-operator-rewrite.js';
import { createDocumentFhirPathFunctions, extractDocumentFunctionValueSets, resolveDocumentFunctionMemberships } from './fhirpath-document-functions.js';
import { constraintFocusResource, fixKnownInvariantExpression, interpretConstraintResult } from './fhirpath-expression-fixer.js';
import { AsyncFHIRPathTerminologyCache, evaluateAsyncFHIRPathTerminology, hasAsyncFHIRPathTerminology, type FHIRPathTerminologyResolver } from './fhirpath-functions.js';
import { ConstraintExpressionCache, evaluateCachedMemberOf, evaluateSimpleMemberOfExists, getEvaluationContext, preprocessTypeLiterals, resolveTypeLiteralContext, rewriteLegacyValueSetInExists, type MemberOfPrecheckResult } from './fhirpath-memberof-precheck.js';
import { appendHtmlChecksConstraintIssues } from './invariant-registry.js';
import { extractNarrativeImageFragmentIds } from './narrative-xhtml-scanner.js';
import { normalizePrimitiveConstraintExpression, SDFHIRPathPrimitiveContext, toFHIRPathInvocationTable } from './sd-element-matcher.js';
import { createConstraintEvaluationError, getEvaluationErrorMessage } from './sd-fhirpath-choice-utils.js';
import { evaluateSpecialisedRootConstraint } from './sd-fhirpath-executor.js';
import { ValueSetCache } from './valueset-cache.js';
import { ValueSetPackageLoader } from './valueset-package-loader.js';

type FhirVersion = 'R4' | 'R5' | 'R6';

/** Owns the cache-backed MemberOf special cases used before general FHIRPath evaluation. */
export class ConstraintMemberOfPrechecks {
  private readonly valueSetLoader: ValueSetPackageLoader;

  constructor(
    private readonly valueSetCache: ValueSetCache,
    private readonly expressionCache: ConstraintExpressionCache,
  ) {
    this.valueSetLoader = new ValueSetPackageLoader(valueSetCache);
  }

  evaluateSimple(
    expression: string,
    resource: unknown,
    resourceType: string,
    fhirVersion: FhirVersion,
    deferUnavailableTerminology: boolean,
  ): Promise<MemberOfPrecheckResult> {
    return evaluateSimpleMemberOfExists(
      expression,
      resource,
      resourceType,
      this.valueSetLoader,
      fhirVersion,
      deferUnavailableTerminology,
    );
  }

  evaluateCached(
    expression: string,
    resource: unknown,
    fhirVersion: FhirVersion,
    deferUnavailableTerminology: boolean,
  ): Promise<MemberOfPrecheckResult> {
    return evaluateCachedMemberOf(
      expression,
      resource,
      this.valueSetCache,
      this.valueSetLoader,
      fhirVersion,
      deferUnavailableTerminology,
      this.expressionCache,
    );
  }

  rewriteLegacyExpression(expression: string): string {
    return rewriteLegacyValueSetInExists(expression);
  }
}

export type ConstraintPrecheckResult =
  | { handled: true; issues: ValidationIssue[] }
  | { handled: false; context: unknown; expression: string };

/**
 * Runs deterministic constraint checks before the general FHIRPath engine.
 * The order is significant: each supported shape either owns the outcome or
 * supplies the resolved context and rewritten expression for fallback.
 */
export class ConstraintEvaluationPrecheckPipeline {
  private readonly memberOfPrechecks: ConstraintMemberOfPrechecks;

  constructor(
    valueSetCache: ValueSetCache,
    private readonly expressionCache: ConstraintExpressionCache,
  ) {
    this.memberOfPrechecks = new ConstraintMemberOfPrechecks(
      valueSetCache,
      expressionCache,
    );
  }

  async evaluate({
    resource,
    elementPath,
    constraint,
    profileUrl,
    expression,
    state,
    terminologyResolverConfigured,
  }: {
    resource: FhirResource;
    elementPath: string;
    constraint: Constraint;
    profileUrl: string;
    expression: string;
    state: ConstraintValidationState;
    terminologyResolverConfigured: boolean;
  }): Promise<ConstraintPrecheckResult> {
    const readContext = state.getEvaluationContext ?? (path => getEvaluationContext(resource, path));
    const htmlIssues: ValidationIssue[] = [];
    if (appendHtmlChecksConstraintIssues(
      htmlIssues,
      expression,
      readContext(elementPath),
      elementPath,
      resource.resourceType,
      profileUrl,
      constraint.key,
    )) {
      return { handled: true, issues: htmlIssues };
    }

    const resolvedContext = resolveConstraintContext(resource, elementPath, expression, state.fhirVersion, readContext);
    // A configured resolver owns its package selection and terminology policy.
    const simpleMemberOf = terminologyResolverConfigured ? null : await this.memberOfPrechecks.evaluateSimple(
      resolvedContext.expression,
      resolvedContext.context,
      resource.resourceType,
      state.fhirVersion,
      terminologyResolverConfigured,
    );
    if (simpleMemberOf !== null) {
      return this.outcome(simpleMemberOf, resource, elementPath, constraint, profileUrl, state);
    }

    const cachedMemberOf = terminologyResolverConfigured ? null : await this.memberOfPrechecks.evaluateCached(
      resolvedContext.expression,
      resolvedContext.context,
      state.fhirVersion,
      terminologyResolverConfigured,
    );
    if (cachedMemberOf !== null) {
      return this.outcome(cachedMemberOf, resource, elementPath, constraint, profileUrl, state);
    }

    const resolvableExpression = terminologyResolverConfigured
      ? this.memberOfPrechecks.rewriteLegacyExpression(resolvedContext.expression)
      : resolvedContext.expression;
    const resolveExists = evaluateResolveExistsConstraint({
      expression: resolvedContext.expression,
      context: resolvedContext.context,
      rootResource: state.rootResource ?? resource,
      fhirVersion: state.fhirVersion,
      bundle: state.bundle,
      expressionCache: this.expressionCache,
      referenceResolver: state.referenceResolver,
    });
    if (resolveExists !== null) {
      return this.outcome(resolveExists, resource, elementPath, constraint, profileUrl, state);
    }

    return {
      handled: false,
      context: resolvedContext.context,
      expression: resolvableExpression,
    };
  }

  private outcome(
    passed: boolean,
    resource: FhirResource,
    elementPath: string,
    constraint: Constraint,
    profileUrl: string,
    state: ConstraintValidationState,
  ): ConstraintPrecheckResult {
    return {
      handled: true,
      issues: constraintOutcomeIssues(
        passed,
        resource,
        elementPath,
        constraint,
        profileUrl,
        state.strictnessMode,
      ),
    };
  }
}

export function validateDom3Constraint(
  resource: unknown,
  elementPath: string,
  constraint: Constraint,
  profileUrl: string,
): ValidationIssue[] {
  const resourceRecord = asRecord(resource);
  if (!resourceRecord || !Array.isArray(resourceRecord.contained) || resourceRecord.contained.length === 0) {
    return [];
  }

  const referencedIds = new Set<string>();
  collectContainedReferenceIds(resource, referencedIds);
  for (const containedValue of resourceRecord.contained) {
    const contained = asRecord(containedValue);
    const id = typeof contained?.id === 'string' ? contained.id : '';
    if (id && hasBareReferenceToContainer(contained)) referencedIds.add(id);
  }

  const issues: ValidationIssue[] = [];
  for (const containedValue of resourceRecord.contained) {
    const contained = asRecord(containedValue);
    const id = typeof contained?.id === 'string' ? contained.id : '';
    if (!id || referencedIds.has(id)) continue;

    issues.push(createValidationIssue({
      code: 'profile-constraint-violation',
      path: elementPath,
      resourceType: resourceTypeOf(resource),
      profile: profileUrl,
      customMessage: `Constraint '${constraint.key}' failed: ${constraint.human}`,
      ruleId: constraint.key,
      details: {
        expression: constraint.expression,
        constraintKey: constraint.key,
        containedId: id,
        originalSeverity: constraint.severity,
      },
      severityOverride: constraint.severity === 'warning' ? 'warning' : undefined,
    }));
  }

  return issues;
}

function hasBareReferenceToContainer(value: unknown): boolean {
  return hasBareReferenceToContainerInternal(value, new WeakSet<object>());
}

function hasBareReferenceToContainerInternal(
  value: unknown,
  visited: WeakSet<object>,
): boolean {
  if (!value || typeof value !== 'object' || visited.has(value)) return false;
  visited.add(value);
  if (Array.isArray(value)) {
    return value.some(child => hasBareReferenceToContainerInternal(child, visited));
  }

  for (const [key, child] of Object.entries(value)) {
    if (key === 'reference' && child === '#') return true;
    if (hasBareReferenceToContainerInternal(child, visited)) return true;
  }
  return false;
}

function collectContainedReferenceIds(value: unknown, referencedIds: Set<string>): void {
  collectContainedReferenceIdsInternal(value, referencedIds, new WeakSet<object>());
}

function collectContainedReferenceIdsInternal(
  value: unknown,
  referencedIds: Set<string>,
  visited: WeakSet<object>,
): void {
  if (typeof value === 'string') {
    if (value.startsWith('#') && value.length > 1) {
      referencedIds.add(value.slice(1));
    }
    return;
  }

  if (!value || typeof value !== 'object' || visited.has(value)) return;
  visited.add(value);

  if (Array.isArray(value)) {
    for (const item of value) {
      collectContainedReferenceIdsInternal(item, referencedIds, visited);
    }
    return;
  }

  for (const [key, child] of Object.entries(value)) {
    if (key === 'div' && typeof child === 'string') {
      for (const id of extractNarrativeImageFragmentIds(child)) referencedIds.add(id);
    } else {
      collectContainedReferenceIdsInternal(child, referencedIds, visited);
    }
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export type FHIRPathConstraintSkipReason =
  | 'async-function'
  | 'disallowed-function'
  | 'unsupported-engine-capability'
  // An expression that threw for a reason the engine cannot name — a compile
  // crash on a FHIRPath 3.0 function, for instance. It is counted because the
  // number is meant to answer "how many constraints produced no verdict", and
  // an uncategorised failure produces one just as surely as a known one.
  | 'evaluation-error';

export interface FHIRPathConstraintSkipSample {
  reason: FHIRPathConstraintSkipReason;
  constraintKey: string;
  profileUrl: string;
  path: string;
  expression: string;
  errorMessage: string;
}

export interface FHIRPathConstraintDiagnostics {
  skippedConstraints: {
    total: number;
    byReason: Record<FHIRPathConstraintSkipReason, number>;
    byConstraintKey: Record<string, number>;
    byProfile: Record<string, number>;
    samples: FHIRPathConstraintSkipSample[];
  };
}

const MAX_FHIRPATH_SKIP_SAMPLES = 25;

export class FHIRPathConstraintDiagnosticTracker {
  private diagnostics = createEmptyDiagnostics();

  get(): FHIRPathConstraintDiagnostics {
    return {
      skippedConstraints: {
        total: this.diagnostics.skippedConstraints.total,
        byReason: { ...this.diagnostics.skippedConstraints.byReason },
        byConstraintKey: { ...this.diagnostics.skippedConstraints.byConstraintKey },
        byProfile: { ...this.diagnostics.skippedConstraints.byProfile },
        samples: this.diagnostics.skippedConstraints.samples.map(sample => ({ ...sample })),
      },
    };
  }

  clear(): void {
    this.diagnostics = createEmptyDiagnostics();
  }

  record(
    reason: FHIRPathConstraintSkipReason,
    constraint: Constraint,
    profileUrl: string,
    path: string,
    errorMessage: string,
  ): void {
    const skipped = this.diagnostics.skippedConstraints;
    skipped.total += 1;
    skipped.byReason[reason] += 1;
    skipped.byConstraintKey[constraint.key] = (skipped.byConstraintKey[constraint.key] ?? 0) + 1;
    skipped.byProfile[profileUrl] = (skipped.byProfile[profileUrl] ?? 0) + 1;

    if (skipped.samples.length >= MAX_FHIRPATH_SKIP_SAMPLES) return;
    skipped.samples.push({
      reason,
      constraintKey: constraint.key,
      profileUrl,
      path,
      expression: constraint.expression ?? '',
      errorMessage,
    });
  }
}

export function classifyUnsupportedEngineCapabilityError(
  message: string,
): FHIRPathConstraintSkipReason | null {
  if (message.includes('asynchronous function')) return 'async-function';
  if (message.includes('is not allowed')) return 'disallowed-function';
  return null;
}

function createEmptyDiagnostics(): FHIRPathConstraintDiagnostics {
  return {
    skippedConstraints: {
      total: 0,
      byReason: {
        'async-function': 0,
        'disallowed-function': 0,
        'unsupported-engine-capability': 0,
        'evaluation-error': 0,
      },
      byConstraintKey: {},
      byProfile: {},
      samples: [],
    },
  };
}

interface ConstraintEvaluationOutcomeContext {
  constraint: Constraint;
  elementPath: string;
  profileUrl: string;
  resource: FhirResource;
  strictnessMode: ConstraintValidationState['strictnessMode'];
}

/** Resolve an outcome already evaluated by a specialised root rule. */
export function resolveKnownConstraintOutcome(
  passed: boolean,
  context: ConstraintEvaluationOutcomeContext,
): ValidationIssue[] {
  return constraintOutcomeIssues(
    passed,
    context.resource,
    context.elementPath,
    context.constraint,
    context.profileUrl,
    context.strictnessMode,
  );
}

/** Interpret a raw FHIRPath result and map it to the public issue contract. */
export function resolveEvaluatedConstraintOutcome(
  result: unknown,
  context: ConstraintEvaluationOutcomeContext,
): ValidationIssue[] {
  const interpretedResult = interpretConstraintResult(result, {
    constraint: context.constraint,
    elementPath: context.elementPath,
    resourceType: context.resource.resourceType,
    profileUrl: context.profileUrl,
  });
  if (interpretedResult.issue) return [interpretedResult.issue];

  const passed = interpretedResult.passed === true;
  if (context.elementPath === context.resource.resourceType) {
    const expressionLength = context.constraint.expression?.length ?? 0;
    logger.debug('[ConstraintValidator] Root constraint evaluated', {
      passed,
      expressionLength,
      ...sensitiveValueMetadata(context.constraint.key),
    });
  }

  return resolveKnownConstraintOutcome(passed, context);
}

export type PreparedConstraintEvaluation =
  | { handled: true; issues: ValidationIssue[] }
  | { handled: false; expression: string };

interface ConstraintEvaluationPreparationInput {
  resource: FhirResource;
  elementPath: string;
  constraint: Constraint;
  profileUrl: string;
  elementType: string | null;
  state: ConstraintValidationState;
}

/**
 * Resolves deterministic constraint outcomes and prepares the expression for
 * the stateful FHIRPath runtime. Preparation intentionally remains outside
 * the runtime failure boundary so preprocessing defects are not misclassified
 * as unsupported FHIRPath capabilities.
 */
export function prepareConstraintEvaluation({
  resource,
  elementPath,
  constraint,
  profileUrl,
  elementType,
  state,
}: ConstraintEvaluationPreparationInput): PreparedConstraintEvaluation {
  if (!constraint.expression) return { handled: true, issues: [] };
  if (constraint.key === 'dom-3') {
    return {
      handled: true,
      issues: validateDom3Constraint(resource, elementPath, constraint, profileUrl),
    };
  }

  if (elementPath === resource.resourceType) {
    const specialisedResult = evaluateSpecialisedRootConstraint(constraint.key, resource);
    if (specialisedResult !== null) {
      return {
        handled: true,
        issues: resolveKnownConstraintOutcome(specialisedResult, {
          constraint,
          elementPath,
          profileUrl,
          resource,
          strictnessMode: state.strictnessMode,
        }),
      };
    }
  }

  const expression = fixKnownInvariantExpression(constraint.expression, constraint.key, state.fhirVersion);
  // These are the only terms the type-literal, cast, and primitive-value rewrites can replace.
  if (
    state.focusResource === null
    || !/%(?:context|resource|rootResource)\s*\.\s*type|\$this\s+is|value|\bas\s+(?:System\.)?(?:String|Boolean|Integer|Decimal|DateTime|Time)\b|\.as\s*\(\s*(?:System\.)?(?:String|Boolean|Integer|Decimal|DateTime|Time)\s*\)/.test(expression)
  ) {
    return { handled: false, expression };
  }
  return {
    handled: false,
    expression: preprocessTypeLiterals(
      expression,
      {
        ...resolveTypeLiteralContext(resource, elementPath, elementType, state.fhirVersion, state.getEvaluationContext),
        ...(state.focusResource ? { resourceType: state.focusResource.resourceType } : {}),
        ...(state.focusResource !== undefined && state.rootResource
          ? { rootResourceType: state.rootResource.resourceType } : {}),
      },
    ),
  };
}

interface ConstraintEvaluationFailureInput {
  constraint: Constraint;
  diagnosticTracker: Pick<FHIRPathConstraintDiagnosticTracker, 'record'>;
  elementPath: string;
  error: unknown;
  profileUrl: string;
  resourceType: string;
}

/** Apply the operational failure policy for general constraint evaluation. */
export function handleConstraintEvaluationFailure(
  input: ConstraintEvaluationFailureInput,
): ValidationIssue[] {
  const errorMessage = getEvaluationErrorMessage(input.error);
  const skipReason = classifyUnsupportedEngineCapabilityError(errorMessage);
  if (skipReason !== null) {
    input.diagnosticTracker.record(
      skipReason,
      input.constraint,
      input.profileUrl,
      input.elementPath,
      errorMessage,
    );
    logger.debug('[ConstraintValidator] Skipping unsupported FHIRPath function', {
      skipReason,
      ...sensitiveValueMetadata(input.constraint.key),
    });
    return [createConstraintEvaluationError(
      input.constraint,
      input.elementPath,
      input.resourceType,
      input.error,
      input.profileUrl,
    )];
  }

  // Still a constraint that produced no verdict, so it belongs in the same
  // count; only the issue differs, because an unnamed failure is worth
  // surfacing on the resource rather than absorbing silently.
  input.diagnosticTracker.record(
    'evaluation-error',
    input.constraint,
    input.profileUrl,
    input.elementPath,
    errorMessage,
  );
  logger.warn('[ConstraintValidator] Constraint evaluation failed', {
    ...sensitiveValueMetadata(input.constraint.key),
    ...validationFailureMetadata(input.error),
  });
  return [
    createConstraintEvaluationError(
      input.constraint,
      input.elementPath,
      input.resourceType,
      input.error,
      input.profileUrl,
    ),
  ];
}

export function evaluateConstraintFHIRPath(
  context: unknown,
  expression: string,
  rootResource: FhirResource,
  fhirVersion: ConstraintValidationState['fhirVersion'],
  userInvocationTable: ConstraintValidationState['userInvocationTable'],
  terminologyResolver?: FHIRPathTerminologyResolver,
  expressionCache: ConstraintExpressionCache = new ConstraintExpressionCache(),
  asyncExpressionCache: AsyncFHIRPathTerminologyCache = new AsyncFHIRPathTerminologyCache(),
  focusResource?: FhirResource | null,
): unknown | Promise<unknown> {
  expression = normalizePrimitiveConstraintExpression(expression, context);
  if (terminologyResolver && hasAsyncFHIRPathTerminology(expression)) {
    return evaluateAsyncFHIRPathTerminology({
      expression,
      context,
      rootResource,
      ...(focusResource !== undefined ? { focusResource } : {}),
      fhirVersion,
      resolver: terminologyResolver,
      userInvocationTable,
      expressionCache: asyncExpressionCache,
    });
  }
  const compiled = expressionCache.getOrCompile(expression, fhirVersion);
  const invocationTable = withDecimalSourceGuards(toFHIRPathInvocationTable(userInvocationTable), fhirVersion);
  return compiled(
    context,
    { ...(focusResource === null ? {} : { resource: focusResource ?? rootResource }), rootResource },
    {
      traceFn: () => {},
      ...(invocationTable ? { userInvocationTable: invocationTable } : {}),
    },
  );
}

type ConstraintFHIRPathEvaluator = typeof evaluateConstraintFHIRPath;

export class ConstraintEvaluationEngine {
  private readonly prechecks: ConstraintEvaluationPrecheckPipeline;
  private readonly diagnosticTracker = new FHIRPathConstraintDiagnosticTracker();
  private readonly asyncExpressionCache = new AsyncFHIRPathTerminologyCache();
  private readonly primitiveContext = new SDFHIRPathPrimitiveContext();

  private readonly valueSetCache: ValueSetCache;
  private readonly valueSetLoader: ValueSetPackageLoader;

  constructor(
    private readonly terminologyResolver?: FHIRPathTerminologyResolver,
    private readonly evaluateFHIRPath: ConstraintFHIRPathEvaluator = evaluateConstraintFHIRPath,
    valueSetCache: ValueSetCache = new ValueSetCache(),
    private readonly expressionCache: ConstraintExpressionCache = new ConstraintExpressionCache(),
  ) {
    this.valueSetCache = valueSetCache;
    this.valueSetLoader = new ValueSetPackageLoader(valueSetCache);
    this.prechecks = new ConstraintEvaluationPrecheckPipeline(valueSetCache, expressionCache);
  }

  async evaluate(
    resource: FhirResource,
    elementPath: string,
    constraint: Constraint,
    profileUrl: string,
    elementType: string | null,
    state: ConstraintValidationState,
  ): Promise<ValidationIssue[]> {
    const focusResource = constraintFocusResource(resource, state.rootResource ?? resource, elementPath, state.focusResource,
      state.inlinedResourceConstraints?.has(constraint), state.getEvaluationContext);
    if (isFhirResource(focusResource)) state = { ...state, focusResource };
    const preparation = prepareConstraintEvaluation({
      resource,
      elementPath,
      constraint,
      profileUrl,
      elementType,
      state,
    });
    if (preparation.handled) return preparation.issues;
    observeFHIRPathConformanceInputs(preparation.expression);

    try {
      return await this.evaluatePreparedExpression(
        resource, elementPath, constraint, profileUrl, preparation.expression, state,
      );
    } catch (error) {
      return handleConstraintEvaluationFailure({
        constraint,
        diagnosticTracker: this.diagnosticTracker,
        elementPath,
        error,
        profileUrl,
        resourceType: resource.resourceType,
      });
    }
  }

  getDiagnostics(): FHIRPathConstraintDiagnostics {
    return this.diagnosticTracker.get();
  }

  clearDiagnostics(): void {
    this.diagnosticTracker.clear();
  }

  getExpressionCacheStats(): ReturnType<ConstraintExpressionCache['getStats']> {
    return this.expressionCache.getStats();
  }

  clearExpressionCache(): void {
    this.expressionCache.clear();
  }

  private async evaluatePreparedExpression(
    resource: FhirResource,
    elementPath: string,
    constraint: Constraint,
    profileUrl: string,
    preprocessedExpression: string,
    state: ConstraintValidationState,
  ): Promise<ValidationIssue[]> {
    const precheck = await this.prechecks.evaluate({
      resource,
      elementPath,
      constraint,
      profileUrl,
      expression: preprocessedExpression,
      state,
      terminologyResolverConfigured: Boolean(this.terminologyResolver),
    });
    if (precheck.handled) return precheck.issues;

    const docVsUrls = extractDocumentFunctionValueSets(precheck.expression);
    let effectiveTable = state.userInvocationTable;
    if (docVsUrls.length > 0) {
      const resolved = await resolveDocumentFunctionMemberships(
        docVsUrls,
        state.rootResource ?? resource,
        state.fhirVersion,
        this.valueSetCache,
        this.valueSetLoader,
        this.terminologyResolver,
      );
      if (resolved.size > 0 && effectiveTable) {
        effectiveTable = {
          ...effectiveTable,
          ...createDocumentFhirPathFunctions(state.rootResource ?? resource, state.bundle, this.valueSetCache, resolved),
        };
      }
    }

    const input = this.primitiveContext.prepare(precheck.context, resource, elementPath, state.fhirVersion,
      state.rootResource ?? resource, state.focusResource, state.decimalInput);
    const result = await this.evaluateFHIRPath(
      input.context,
      precheck.expression,
      input.rootResource,
      state.fhirVersion,
      effectiveTable,
      this.terminologyResolver,
      this.expressionCache,
      this.asyncExpressionCache,
      input.focusResource,
    );
    return resolveEvaluatedConstraintOutcome(result, {
      constraint,
      elementPath,
      profileUrl,
      resource,
      strictnessMode: state.strictnessMode,
    });
  }
}
