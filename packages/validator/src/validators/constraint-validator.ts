import type { ValidationIssue } from '@records-fhir/validation-types';
import { getValidationTargets } from '../business-rules/index.js';
import { isUsableElementDefinition } from '../core/executors/terminology-code-system-result-issues.js';
import { constrainedProfileElements } from '../core/prepared-profile-rules.js';
import { expandContentReferenceElements, instanceElementPaths, type ElementDefinition } from '../core/structure-definition-types.js';
import { logger } from '../logger.js';
import { ConstraintEvaluationEngine, evaluateConstraintFHIRPath, type FHIRPathConstraintDiagnostics } from './constraint-evaluation-engine.js';
import { createSliceDefinitionMatcher } from './constraint-slice-targets.js';
import { isConstraint, isElementWithConstraints, isFhirResource, isRecord, type ConstraintValidationOptions, type ConstraintValidationState, type FhirResource } from './constraint-violation-issue.js';
import { FhirPathDecimalInput } from './fhirpath-as-operator-rewrite.js';
import { buildUserInvocationTable } from './fhirpath-custom-functions.js';
import type { FHIRPathTerminologyResolver } from './fhirpath-functions.js';
import { ConstraintExpressionCache, elementExistsInResource, getEvaluationContext, hasEmptyBackboneElement, resolveElementType } from './fhirpath-memberof-precheck.js';
import type { TerminologyOperationCache } from './terminology-operation-cache.js';
import { ValueSetCache } from './valueset-cache.js';

/** Owns constraint input state, target planning, and element traversal. */
export class ConstraintValidationPipeline {
  constructor(
    private readonly evaluationEngine: ConstraintEvaluationEngine,
    private readonly valueSetCache: ValueSetCache,
    private readonly operationCache?: TerminologyOperationCache,
  ) {}

  async validate(
    input: unknown,
    elements: ElementDefinition[],
    profileUrl: string,
    options?: ConstraintValidationOptions,
  ): Promise<ValidationIssue[]> {
    if (!isFhirResource(input) || !Array.isArray(elements)) return [];
    const resource = input;
    const recursive = recursionOnly(elements);
    if (recursive) {
      elements = withRecurringConstraints(expandContentReferenceElements(recursive, undefined, instanceElementPaths(resource)));
    }
    const rootResource = options?.rootResource ?? resource;
    const targetsByPath = new Map<string, ReturnType<typeof getValidationTargets>>();
    const contextsByPath = new Map<string, unknown>();
    const getTargets: typeof getValidationTargets = (_resource, path) => {
      let targets = targetsByPath.get(path);
      if (!targets) { targets = getValidationTargets(resource, path); targetsByPath.set(path, targets); }
      return targets;
    };
    const readContext = (path: string): unknown => {
      if (!contextsByPath.has(path)) contextsByPath.set(path, getEvaluationContext(resource, path, getTargets));
      return contextsByPath.get(path);
    };
    const decimalInput = new FhirPathDecimalInput(options?.fhirVersion ?? 'R4', resource.resourceType);
    const state: ConstraintValidationState = {
      strictnessMode: options?.strictMode ? 'strict' : 'standard',
      fhirVersion: options?.fhirVersion || 'R4',
      userInvocationTable: buildUserInvocationTable(
        rootResource,
        options?.bundle,
        this.valueSetCache,
        this.operationCache,
        decimalInput.conformance(options?.profileConformance),
        options?.referenceResolver,
      ),
      bundle: options?.bundle,
      referenceResolver: options?.referenceResolver,
      rootResource,
      focusResource: options?.focusResource,
      inlinedResourceConstraints: options?.inlinedResourceConstraints,
      getEvaluationContext: readContext,
      decimalInput,
    };
    const issues: ValidationIssue[] = [];
    const matchesSlice = createSliceDefinitionMatcher(elements);
    this.logRootCoreConstraints(resource, elements);

    for (const element of constrainedProfileElements(elements)) {
      if (!isElementWithConstraints(element)) continue;
      const isRootElement = element.path === resource.resourceType;
      const elementExists = isRootElement || this.shouldValidatePresentElement(resource, element, getTargets);
      if (!isRootElement && !elementExists) continue;

      const elementType = resolveElementType(element);
      let validationTargets: ReturnType<typeof getValidationTargets> | null = null;
      const getElementValidationTargets = () => {
        validationTargets ??= getTargets(resource, element.path);
        return validationTargets;
      };

      const isSlicedElement = Boolean(element.sliceName || element.id?.includes(':'));
      for (const candidate of element.constraint) {
        if (!isConstraint(candidate) || shouldSkipGenericConstraint(candidate.key)) continue;
        if (!isSlicedElement && options?.skipConstraints?.has(candidate)) continue;
        const targets = getElementValidationTargets();
        if (targets.length === 0) {
          issues.push(...await this.evaluationEngine.evaluate(
            resource,
            element.path,
            candidate,
            profileUrl,
            elementType,
            state,
          ));
          continue;
        }
        for (const target of targets) {
          // A repeating parent can produce a positional target for an optional
          // child that is absent on one of its items. Element constraints apply
          // only when that child exists; cardinality validation owns absence.
          if (target.value === undefined || target.value === null) continue;
          if (!matchesSlice(
            target.value,
            element,
            { resource, target },
          )) continue;
          issues.push(...await this.evaluationEngine.evaluate(
            resource,
            target.fullPath,
            candidate,
            profileUrl,
            elementType,
            state,
          ));
        }
      }
    }
    return issues;
  }

  private shouldValidatePresentElement(
    resource: FhirResource,
    element: ElementDefinition,
    getTargets: typeof getValidationTargets,
  ): boolean {
    if (elementExistsInResource(resource, element.path, getTargets)) return true;
    const isOptional = element.min === undefined || element.min === 0;
    const isBackbone = element.type?.some(
      type => type.code === 'BackboneElement' || type.code === 'Element',
    );
    if (isOptional && !isBackbone) return false;
    return Boolean(isBackbone && hasEmptyBackboneElement(resource, element.path, getTargets));
  }

  private logRootCoreConstraints(
    resource: FhirResource,
    elements: ElementDefinition[],
  ): void {
    const rootElement = elements.find(
      element => isRecord(element) && element.path === resource.resourceType,
    );
    if (!rootElement?.constraint) return;
    const coreConstraints = ['dom-2', 'dom-3', 'dom-4', 'dom-5', 'dom-6'];
    const found = rootElement.constraint
      .filter(isConstraint)
      .filter(item => coreConstraints.includes(item.key));
    logger.debug(
      `[ConstraintValidator] Found ${found.length} core constraints on ${resource.resourceType}: ${found.map(item => item.key).join(', ')}`,
    );
  }
}

function shouldSkipGenericConstraint(constraintKey: string): boolean {
  return constraintKey === 'con-3' || constraintKey === 'ext-1' || constraintKey === 'ele-1';
}

/**
 * The usable snapshot entries with only their local self references
 * (CodeSystem.concept.concept → #CodeSystem.concept), or null when there are
 * none. Other references keep their stock reading: they are not expanded here.
 * Built per validation, so a definition changed in place is read afresh.
 */
function recursionOnly(elements: ElementDefinition[]): ElementDefinition[] | null {
  if (!elements.some(refersToAncestor)) return null;
  return elements.filter(isUsableElementDefinition).map(element => {
    if (element.contentReference === undefined || refersToAncestor(element)) return element;
    const { contentReference: _otherBranch, ...rest } = element;
    return rest;
  });
}

/**
 * A constraint also applies where its element recurs: each nested copy of the
 * element takes that element's type and constraints; its expanded children
 * carry their own.
 */
function withRecurringConstraints(elements: ElementDefinition[]): ElementDefinition[] {
  const byPath = new Map<string, ElementDefinition>();
  for (const element of elements) {
    if (!isSliceScoped(element) && !byPath.has(element.path)) byPath.set(element.path, element);
  }
  return elements.map(element => {
    const target = refersToAncestor(element) && !isSliceScoped(element)
      ? byPath.get(element.contentReference!.slice(1))
      : undefined;
    if (!target) return element;
    const own = Array.isArray(element.constraint) ? element.constraint : [];
    const ownKeys = new Set(own.filter(isConstraint).map(rule => rule.key));
    const inherited = (Array.isArray(target.constraint) ? target.constraint : [])
      .filter(rule => isConstraint(rule) && !ownKeys.has(rule.key));
    if (inherited.length === 0 && element.type) return element;
    return { ...element, type: element.type ?? target.type, constraint: [...own, ...inherited] };
  });
}

/** A local reference to an ancestor. An absolute one names another definition's element. */
function refersToAncestor(element: ElementDefinition): boolean {
  const reference = element?.contentReference;
  return typeof reference === 'string' && reference.startsWith('#') && typeof element.path === 'string'
    && element.path.startsWith(reference.slice(1) + '.');
}

function isSliceScoped(element: ElementDefinition): boolean {
  return typeof element.id === 'string' && element.id.includes(':');
}

export type { FHIRPathConstraintDiagnostics, FHIRPathConstraintSkipSample } from './constraint-evaluation-engine.js';

export class ConstraintValidator {
  private readonly evaluationEngine: ConstraintEvaluationEngine;
  private readonly validationPipeline: ConstraintValidationPipeline;
  private evaluateFHIRPath: typeof evaluateConstraintFHIRPath;

  constructor(
    terminologyResolver?: FHIRPathTerminologyResolver,
    evaluateFHIRPath: typeof evaluateConstraintFHIRPath = evaluateConstraintFHIRPath,
    private readonly valueSetCache: ValueSetCache = new ValueSetCache(),
    expressionCache: ConstraintExpressionCache = new ConstraintExpressionCache(),
    private readonly operationCache?: TerminologyOperationCache,
  ) {
    this.evaluateFHIRPath = evaluateFHIRPath;
    this.evaluationEngine = new ConstraintEvaluationEngine(
      terminologyResolver,
      (...args) => this.evaluateFHIRPath(...args),
      this.valueSetCache,
      expressionCache,
    );
    this.validationPipeline = new ConstraintValidationPipeline(
      this.evaluationEngine,
      this.valueSetCache,
      this.operationCache,
    );
  }

  validate(
    input: unknown,
    elements: ElementDefinition[],
    profileUrl: string,
    options?: ConstraintValidationOptions,
  ): Promise<ValidationIssue[]> {
    return this.validationPipeline.validate(input, elements, profileUrl, options);
  }

  getDiagnostics(): FHIRPathConstraintDiagnostics {
    return this.evaluationEngine.getDiagnostics();
  }

  clearDiagnostics(): void {
    this.evaluationEngine.clearDiagnostics();
  }

  getExpressionCacheStats(): ReturnType<ConstraintExpressionCache['getStats']> {
    return this.evaluationEngine.getExpressionCacheStats();
  }

  clearExpressionCache(): void {
    this.evaluationEngine.clearExpressionCache();
  }

}
