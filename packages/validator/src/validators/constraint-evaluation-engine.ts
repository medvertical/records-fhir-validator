import type { Constraint } from '../core/structure-definition-types.js';
import type { ValidationIssue } from '@records-fhir/validation-types';
import { evaluateConstraintFHIRPath } from './constraint-fhirpath-evaluator.js';
import { prepareConstraintEvaluation } from './constraint-evaluation-preparation.js';
import { ConstraintEvaluationPrecheckPipeline } from './constraint-evaluation-precheck-pipeline.js';
import { resolveEvaluatedConstraintOutcome } from './constraint-evaluation-outcome.js';
import {
  FHIRPathConstraintDiagnosticTracker,
  type FHIRPathConstraintDiagnostics,
} from './fhirpath-constraint-diagnostics.js';
import {
  AsyncFHIRPathTerminologyCache,
  type FHIRPathTerminologyResolver,
} from './fhirpath-async-terminology.js';
import type { ConstraintValidationState, FhirResource } from './constraint-validation-input.js';
import { ValueSetCache } from './valueset-cache.js';
import { ConstraintExpressionCache } from './constraint-expression-cache.js';
import { handleConstraintEvaluationFailure } from './constraint-evaluation-failure.js';
import { SDFHIRPathPrimitiveContext } from './sd-fhirpath-primitive-context.js';
import { constraintFocusResource } from './sd-fhirpath-focus-resource.js';
import { isFhirResource } from '../core/fhir-resource.js';
import { observeFHIRPathConformanceInputs } from '../core/profile-conformance-reuse.js';
import {
  createDocumentFhirPathFunctions,
  extractDocumentFunctionValueSets,
  resolveDocumentFunctionMemberships,
} from './fhirpath-document-functions.js';
import { ValueSetPackageLoader } from './valueset-package-loader.js';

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
