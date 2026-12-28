import type { ValidationIssue } from '@records-fhir/validation-types';
import fhirpath from 'fhirpath';
import { isProxy } from 'node:util/types';
import { getInvariantFhirPathModel } from '../core/fhirpath-context.js';
import { isFhirResource } from '../core/profile-loader-utils.js';
import type { Constraint, ElementDefinition, StructureDefinition } from '../core/structure-definition-types.js';
import { logger } from '../logger.js';
import { sensitiveValueMetadata, validationFailureMetadata } from '../utils/sensitive-logging-metadata.js';
import { comparisonValues, FhirPathDecimalInput, invariantCompileInput, type ProfileConformanceLookup } from './fhirpath-as-operator-rewrite.js';
import { constraintFocusResource, fixKnownInvariantExpression } from './fhirpath-expression-fixer.js';
import { createFHIRPathContext, type FHIRPathBundleInput, type FHIRPathTerminologyResolver } from './fhirpath-functions.js';
import { preprocessTypeLiterals, VersionedExpressionCache } from './fhirpath-memberof-precheck.js';
import { checkFhirpathSandbox } from './fhirpath-sandbox.js';
import { InvariantRegistry } from './invariant-registry.js';
import { createSDFHIRPathInvocationTable, SDElementMatcher, SDFHIRPathExpressionCache, SDFHIRPathExpressionRuntime, SDFHIRPathMatchedEvaluationPlanBuilder, type CompiledSDFHIRPathExpression, type MatchedElement, type MatchResult, type SDFHIRPathEvaluationPlan, type SDFHIRPathEvaluationScope } from './sd-element-matcher.js';
import { createConstraintEvaluationError, createConstraintViolation, isUnsupportedAsyncFHIRPathError } from './sd-fhirpath-choice-utils.js';
import { ElementContextResolver, SDConstraintCollector, type CollectedConstraint } from './sd-meta-rules.js';
import type { ReferenceResolver } from './slice-preparation-scope.js';
import { ValueSetCache } from './valueset-cache.js';

const FHIRPATH_SYSTEM_TYPE_REGEX = /^http:\/\/hl7\.org\/fhirpath\/System\.[A-Z][A-Za-z]+$/;

export function evaluateSpecialisedRootConstraint(
  key: string | undefined,
  resource: unknown,
): boolean | null {
  if (key === 'csd-1') {
    return evaluateCodeSystemCodeUniqueness(resource);
  }
  if (key === 'sdf-19') {
    return evaluateSdf19(resource);
  }
  return null;
}

/**
 * Linear equivalent of the R4 csd-1 FHIRPath expression:
 * `concept.code.combine($this.descendants().concept.code).isDistinct()`.
 *
 * Running that generic expression against large terminology resources creates
 * large intermediate descendant collections. A single 46k-concept CodeSystem
 * can otherwise occupy the application event loop for minutes.
 */
function evaluateCodeSystemCodeUniqueness(resource: unknown): boolean {
  if (!isObjectRecord(resource) || !Array.isArray(resource.concept)) return true;

  const pending: unknown[] = [...resource.concept];
  const seenConcepts = new WeakSet<object>();
  const seenCodes = new Set<string>();
  while (pending.length > 0) {
    const concept = pending.pop();
    if (!isObjectRecord(concept) || seenConcepts.has(concept)) continue;
    seenConcepts.add(concept);

    if (typeof concept.code === 'string') {
      if (seenCodes.has(concept.code)) return false;
      seenCodes.add(concept.code);
    }
    if (Array.isArray(concept.concept)) pending.push(...concept.concept);
  }
  return true;
}

function evaluateSdf19(resource: unknown): boolean {
  if (!isObjectRecord(resource) ||
      typeof resource.url !== 'string' ||
      !resource.url.startsWith('http://hl7.org/fhir/StructureDefinition')) {
    return true;
  }

  const differentialCodes = collectElementTypeCodes(getNestedElements(resource.differential));
  const snapshotCodes = collectElementTypeCodes(getNestedElements(resource.snapshot));

  return (
    differentialCodes.every(isFhirSpecificationDifferentialTypeCode) &&
    snapshotCodes.every(isFhirSpecificationSnapshotTypeCode)
  );
}

function collectElementTypeCodes(elements: unknown): string[] {
  if (!Array.isArray(elements)) return [];
  const codes: string[] = [];

  for (const element of elements) {
    if (!isObjectRecord(element) || !Array.isArray(element.type)) continue;
    for (const type of element.type) {
      if (isObjectRecord(type) && typeof type.code === 'string') {
        codes.push(type.code);
      }
    }
  }

  return codes;
}

function isFhirSpecificationDifferentialTypeCode(code: string): boolean {
  return /^[a-zA-Z0-9]+$/.test(code) || FHIRPATH_SYSTEM_TYPE_REGEX.test(code);
}

function isFhirSpecificationSnapshotTypeCode(code: string): boolean {
  return /^[a-zA-Z0-9.]+$/.test(code) || FHIRPATH_SYSTEM_TYPE_REGEX.test(code);
}

function getNestedElements(value: unknown): unknown {
  return isObjectRecord(value) ? value.element : undefined;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface ConstraintTarget {
    context: unknown;
    path: string;
    checkHtml: boolean;
}

export function getCollectedConstraintTargets(
    resource: unknown,
    resourceType: string,
    elementPath: string,
    isRootConstraint: boolean,
    elementContextResolver: ElementContextResolver,
): ConstraintTarget[] {
    if (isRootConstraint) {
        return [{ context: resource, path: elementPath, checkHtml: isRootConstraint }];
    }
    return elementContextResolver
        .resolveContexts(resource, elementPath, resourceType)
        .map(context => ({
            context: context.value,
            path: context.fullPath,
            checkHtml: true,
        }));
}

const EMPTY_PLAN: SDFHIRPathEvaluationPlan = {
  immediateIssues: [],
  resolveTargets: () => [],
};

export class SDFHIRPathCollectedEvaluationPlanBuilder {
  private readonly elementContextResolver = new ElementContextResolver();

  build(
    collected: CollectedConstraint,
    scope: SDFHIRPathEvaluationScope,
  ): SDFHIRPathEvaluationPlan {
    const { constraint, elementPath, isRootConstraint } = collected;
    if (!constraint.expression || InvariantRegistry.isSpecialised(constraint.key)) {
      return EMPTY_PLAN;
    }

    const specialisedResult = evaluateSpecialisedRootConstraint(
      constraint.key,
      scope.resource,
    );
    if (specialisedResult !== null) {
      return {
        immediateIssues: specialisedResult ? [] : [createConstraintViolation(
          constraint,
          elementPath,
          scope.resourceType,
          scope.profileUrl,
        )],
        resolveTargets: () => [],
      };
    }
    if (collected.sliceName) return EMPTY_PLAN;

    const declaredType = collected.elementTypes.length === 1
      ? collected.elementTypes[0]
      : isRootConstraint ? scope.resourceType : null;
    const outerRoot = isFhirResource(scope.rootResource) ? scope.rootResource : undefined;
    const focus = isFhirResource(scope.focusResource) ? scope.focusResource : undefined;
    const scopedResource = isFhirResource(scope.resource) ? scope.resource : undefined;
    const containingResourceType = focus?.resourceType
      ?? outerRoot?.resourceType
      ?? scopedResource?.resourceType
      ?? scope.resourceType;
    const outerRootResourceType = outerRoot?.resourceType
      ?? focus?.resourceType
      ?? scopedResource?.resourceType
      ?? scope.resourceType;
    const expression = preprocessTypeLiterals(
      fixKnownInvariantExpression(constraint.expression, constraint.key, scope.fhirVersion),
      {
        elementType: declaredType,
        resourceType: containingResourceType,
        rootResourceType: outerRootResourceType,
        fhirVersion: scope.fhirVersion,
      },
    );

    return {
      resolveTargets: () => getCollectedConstraintTargets(
        scope.resource,
        scope.resourceType,
        elementPath,
        isRootConstraint,
        this.elementContextResolver,
      ).map(target => ({
        constraint,
        expression,
        context: target.context,
        rootResource: scope.rootResource,
        focusResource: constraintFocusResource(scope.resource, scope.rootResource, target.path, scope.focusResource,
          scope.inlinedResourceConstraints?.has(constraint)),
        resolveRootResource: scope.resource,
        path: target.path,
        resourceType: scope.resourceType,
        userInvocationTable: scope.userInvocationTable,
        profileUrl: scope.profileUrl,
        fhirVersion: scope.fhirVersion,
        bundle: scope.bundle,
        checkHtml: target.checkHtml,
        terminologyResolver: scope.terminologyResolver,
        referenceResolver: scope.referenceResolver,
        decimalInput: scope.decimalInput,
      })),
    };
  }
}

interface SDFHIRPathEvaluationFailureInput {
  constraint: Constraint;
  error: unknown;
  path: string;
  phase: 'matched' | 'collected';
  profileUrl?: string;
  resourceType: string;
}

/**
 * Apply the operational failure policy for StructureDefinition FHIRPath.
 *
 * Capability limitations and other failures retain an unchecked diagnostic
 * on the affected instance so callers cannot mistake them for successful checks.
 */
export function handleSDFHIRPathEvaluationFailure(
  input: SDFHIRPathEvaluationFailureInput,
): ValidationIssue[] {
  if (isUnsupportedAsyncFHIRPathError(input.error)) {
    logger.debug(
      '[SDFHIRPathExecutor] Skipping unsupported async function',
      sensitiveValueMetadata(input.constraint.key),
    );
    return [createConstraintEvaluationError(
      input.constraint,
      input.path,
      input.resourceType,
      input.error,
      input.profileUrl,
    )];
  }

  const metadata = {
    ...sensitiveValueMetadata(input.constraint.key, input.path),
    ...validationFailureMetadata(input.error),
  };
  if (input.phase === 'matched') {
    logger.debug(
      '[SDFHIRPathExecutor] Matched constraint evaluation failed',
      metadata,
    );
  } else {
    logger.warn(
      '[SDFHIRPathExecutor] Collected constraint evaluation failed',
      metadata,
    );
  }

  return [createConstraintEvaluationError(
    input.constraint,
    input.path,
    input.resourceType,
    input.error,
    input.profileUrl,
  )];
}

export type { SDFHIRPathEvaluationPlan } from './sd-element-matcher.js';

/** Builds executable targets without owning expression execution or failure policy. */
export class SDFHIRPathEvaluationPlanFactory {
  private readonly matchedPlans = new SDFHIRPathMatchedEvaluationPlanBuilder();
  private readonly collectedPlans = new SDFHIRPathCollectedEvaluationPlanBuilder();

  createMatchedPlan(
    matched: MatchedElement,
    constraint: Constraint,
    scope: SDFHIRPathEvaluationScope,
  ): SDFHIRPathEvaluationPlan {
    return this.matchedPlans.build(matched, constraint, scope);
  }

  createCollectedPlan(
    collected: CollectedConstraint,
    scope: SDFHIRPathEvaluationScope,
  ): SDFHIRPathEvaluationPlan {
    return this.collectedPlans.build(collected, scope);
  }
}

export type { SDFHIRPathEvaluationScope } from './sd-element-matcher.js';

const EXECUTOR_SD_FHIRPATH_SANDBOX_LIMITS = {
  expressionLength: 16_384,
  functionCallCount: 512,
  nestingDepth: 40,
  allowRepeat: true,
} as const;

function compileExecutorSDFHIRPathExpression(
  expression: string,
  fhirVersion: 'R4' | 'R5' | 'R6',
): CompiledSDFHIRPathExpression {
  const sandbox = checkFhirpathSandbox(expression, EXECUTOR_SD_FHIRPATH_SANDBOX_LIMITS);
  if (!sandbox.ok) {
    throw new Error(`Unsafe StructureDefinition FHIRPath expression rejected by sandbox: ${sandbox.reason ?? 'limit exceeded'}`);
  }
  return fhirpath.compile(
    invariantCompileInput(expression, fhirVersion),
    getInvariantFhirPathModel(fhirVersion),
    {
      async: false,
      preciseMath: true,
      userInvocationTable: {
        recordsComparisonValue: { fn: comparisonValues, arity: { 0: [] }, internalStructures: true },
        section: { fn: () => [], arity: { 1: ['String'], 2: ['String', 'String'] } },
        entryIn: { fn: () => [], arity: { 1: ['String'] } },
        resourcesIn: { fn: () => [], arity: { 1: ['String'] } },
      },
    },
  );
}

/**
 * Published complex-datatype profiles (such as HL7 DE's TimingDgMP day-of-week
 * uniqueness invariants across 7 weekdays) exceed the 8 KiB / 128-call ceiling
 * while remaining shallowly nested and statically bounded.
 */
class ExecutorSDFHIRPathExpressionCache extends SDFHIRPathExpressionCache {
  private readonly extendedCache = new VersionedExpressionCache<CompiledSDFHIRPathExpression | null>({
    maxSize: 1000,
    keySeparator: ':',
    compile: compileExecutorSDFHIRPathExpression,
    onCompileError: (expression, error) => {
      logger.warn('[SDFHIRPathExecutor] Failed to compile expression', {
        expressionLength: expression.length,
        ...validationFailureMetadata(error),
      });
    },
    errorValue: () => null,
  });

  override getOrCompile(
    expression: string,
    fhirVersion: 'R4' | 'R5' | 'R6' = 'R4',
  ): CompiledSDFHIRPathExpression | null {
    return this.extendedCache.getOrCompile(expression, fhirVersion);
  }

  override getStats(): ReturnType<SDFHIRPathExpressionCache['getStats']> {
    return this.extendedCache.getStats();
  }

  override clear(): void {
    this.extendedCache.clear();
  }
}

export class SDFHIRPathConstraintEvaluator {
  private readonly evaluationPlans = new SDFHIRPathEvaluationPlanFactory();
  private readonly expressionRuntime: SDFHIRPathExpressionRuntime;

  constructor(
    valueSetCache: ValueSetCache,
    expressionCache: SDFHIRPathExpressionCache = new ExecutorSDFHIRPathExpressionCache(),
  ) {
    this.expressionRuntime = new SDFHIRPathExpressionRuntime(valueSetCache, expressionCache);
  }

  async evaluateMatchedConstraint(
    matched: MatchedElement,
    constraint: Constraint,
    scope: SDFHIRPathEvaluationScope,
  ): Promise<ValidationIssue[]> {
    const plan = this.evaluationPlans.createMatchedPlan(matched, constraint, scope);
    if (plan.immediateIssues) return plan.immediateIssues;

    try {
      return await this.evaluatePlan(plan);
    } catch (error: unknown) {
      return handleSDFHIRPathEvaluationFailure({
        constraint,
        error,
        path: matched.resourcePath,
        phase: 'matched',
        profileUrl: scope.profileUrl,
        resourceType: scope.resourceType,
      });
    }
  }

  async evaluateCollectedConstraint(
    collected: CollectedConstraint,
    scope: SDFHIRPathEvaluationScope,
  ): Promise<ValidationIssue[]> {
    const plan = this.evaluationPlans.createCollectedPlan(collected, scope);
    if (plan.immediateIssues) return plan.immediateIssues;

    try {
      return await this.evaluatePlan(plan);
    } catch (error: unknown) {
      return handleSDFHIRPathEvaluationFailure({
        constraint: collected.constraint,
        error,
        path: collected.elementPath,
        phase: 'collected',
        profileUrl: scope.profileUrl,
        resourceType: scope.resourceType,
      });
    }
  }

  private async evaluatePlan(plan: SDFHIRPathEvaluationPlan): Promise<ValidationIssue[]> {
    const issues: ValidationIssue[] = [];
    for (const target of plan.resolveTargets()) {
      issues.push(...await this.expressionRuntime.evaluateTarget(target));
    }
    return issues;
  }
}

type ExecutionPlan = { parents: Set<string>; hasRoot: boolean };

export class SDFHIRPathConstraintRunner {
  private readonly frozenPlans = new WeakMap<ElementDefinition[], ExecutionPlan | null>();
  private readonly constraintEvaluator: SDFHIRPathConstraintEvaluator;

  executionPlan(structureDef: StructureDefinition): ExecutionPlan | undefined {
    const elements = structureDef.snapshot?.element;
    if (!elements || elements.length === 0) return { parents: new Set<string>(), hasRoot: false };
    const isFrozen = Object.isFrozen(elements);
    if (isFrozen) {
      const existing = this.frozenPlans.get(elements);
      if (existing !== undefined) return existing ?? undefined;
    }
    const parents = new Set<string>();
    let hasRoot = false;
    const rootPath = elements[0]?.path;
    for (const element of elements) {
      if (!element?.constraint?.some(rule => rule?.expression && !InvariantRegistry.isSpecialised(rule.key))) continue;
      if (element.path === rootPath) { hasRoot = true; continue; }
      let dot = element.path.lastIndexOf('.');
      while (dot > 0) {
        const parent = element.path.slice(0, dot);
        if (parent.includes('[x]')) {
          if (isFrozen) this.frozenPlans.set(elements, null);
          return undefined;
        }
        if (parents.has(parent)) break;
        parents.add(parent);
        dot = parent.lastIndexOf('.');
      }
    }
    const plan: ExecutionPlan = { parents, hasRoot };
    if (isFrozen) this.frozenPlans.set(elements, plan);
    return plan;
  }

  constructor(
    valueSetCache: ValueSetCache = new ValueSetCache(),
    private readonly expressionCache: SDFHIRPathExpressionCache = new ExecutorSDFHIRPathExpressionCache(),
    private readonly constraintCollector: SDConstraintCollector = new SDConstraintCollector(),
  ) {
    this.constraintEvaluator = new SDFHIRPathConstraintEvaluator(
      valueSetCache,
      expressionCache,
    );
  }

  async evaluate(
    matchResult: MatchResult,
    structureDef: StructureDefinition,
    resourceType: string,
    evaluationScope: SDFHIRPathEvaluationScope,
    skipConstraints?: ReadonlySet<Constraint>,
  ): Promise<ValidationIssue[]> {
    const issues: ValidationIssue[] = [];

    for (const matched of matchResult.constraintElements) {
      if (matched.element?.path === resourceType) {
        continue;
      }

      const isSliced = Boolean(matched.element?.sliceName || matched.element?.id?.includes(':'));
      for (const constraint of matched.element.constraint || []) {
        if (skipConstraints?.has(constraint)) continue;
        if (!isSliced && !InvariantRegistry.isSpecialised(constraint.key)) {
          evaluationScope.evaluatedConstraints?.add(constraint);
        }
        const constraintIssues = await this.constraintEvaluator.evaluateMatchedConstraint(
          matched,
          constraint,
          evaluationScope,
        );
        issues.push(...constraintIssues);
      }
    }

    for (const collected of this.constraintCollector.collect(structureDef).rootConstraints) {
      if (skipConstraints?.has(collected.constraint)) continue;
      if (!InvariantRegistry.isSpecialised(collected.constraint.key)) {
        evaluationScope.evaluatedConstraints?.add(collected.constraint);
      }
      const constraintIssues = await this.constraintEvaluator.evaluateCollectedConstraint(
        collected,
        evaluationScope,
      );
      issues.push(...constraintIssues);
    }

    return issues;
  }

  getExpressionCacheStats(): ReturnType<SDFHIRPathExpressionCache['getStats']> {
    return this.expressionCache.getStats();
  }

  clearExpressionCache(): void {
    this.expressionCache.clear();
  }
}

export interface SDFHIRPathContext {
    resource: unknown;
    resourceType: string;
    structureDef: StructureDefinition;
    /**
     * FHIRPath `%resource` / `%rootResource` context. This differs from
     * `resource` when a non-resource datatype is validated recursively, for
     * example an Extension profile attached to Patient.gender.
     */
    rootResource?: unknown;
    /**
     * FHIRPath `%resource` when `resource` stands in for a datatype: the
     * resource that contains the validated Extension, not the Bundle around it.
     */
    focusResource?: unknown;
    inlinedResourceConstraints?: ReadonlySet<Constraint>;
    bundle?: FHIRPathBundleInput;
    bundleResources?: Map<string, unknown>; // Map of fullUrl/id to resource
    fhirVersion?: 'R4' | 'R5' | 'R6';
    terminologyResolver?: FHIRPathTerminologyResolver;
    /** Conformance to the profiles conformsTo() names, established beforehand. */
    profileConformance?: ProfileConformanceLookup;
    referenceResolver?: ReferenceResolver | null;
    /** Optional sink populated with every unsliced constraint evaluated by this pass. */
    evaluatedConstraints?: Set<Constraint>;
    /** Constraints already evaluated by an enclosing snapshot or specialised datatype validator. */
    skipConstraints?: ReadonlySet<Constraint>;
}

export class SDFHIRPathExecutor {
    private readonly valueSetCache: ValueSetCache;
    private readonly constraintRunner: SDFHIRPathConstraintRunner;
    private readonly elementMatcher: SDElementMatcher;

    constructor(
        cache: ValueSetCache = new ValueSetCache(),
        expressionCache?: SDFHIRPathExpressionCache,
        constraintCollector?: SDConstraintCollector,
        elementMatcher: SDElementMatcher = new SDElementMatcher(),
    ) {
        this.valueSetCache = cache;
        this.constraintRunner = new SDFHIRPathConstraintRunner(
            cache,
            expressionCache,
            constraintCollector,
        );
        this.elementMatcher = elementMatcher;
    }

    /**
     * Execute ALL FHIRPath constraints from StructureDefinition
     */
    async execute(context: SDFHIRPathContext): Promise<ValidationIssue[]> {
        const {
            resource,
            resourceType,
            structureDef,
            bundle,
            bundleResources,
            fhirVersion = 'R4',
            terminologyResolver,
        } = context;
        if (!structureDef || !resource) return [];

        const plan = isPlainValidationInput(resource) ? this.constraintRunner.executionPlan(structureDef) : undefined;
        const sameRoot = Boolean(plan && structureDef.snapshot?.element?.[0]?.path === resourceType);
        if (sameRoot && plan && !plan.hasRoot && !plan.parents.size) return [];

        const rootResource = context.rootResource ?? resource;
        const profileUrl = structureDef.url;
        const decimalInput = new FhirPathDecimalInput(fhirVersion, structureDef.type ?? resourceType);
        // Build FHIRPath context lazily so expressions without resolve()/memberOf()/conformsTo()
        // never pay to index Bundle entries.
        const buildContext = () => createFHIRPathContext(
            rootResource,
            bundleResources ?? bundle,
            this.valueSetCache,
            decimalInput.conformance(context.profileConformance),
            context.referenceResolver,
            structureDef,
        );
        const userInvocationTable = createSDFHIRPathInvocationTable(buildContext);
        const evaluationScope: SDFHIRPathEvaluationScope = {
            bundle: bundleResources ?? bundle,
            fhirVersion,
            profileUrl,
            resource,
            resourceType,
            rootResource,
            focusResource: context.focusResource !== undefined ? context.focusResource
              : structureDef.kind === 'resource' && isFhirResource(resource) ? resource : undefined,
            inlinedResourceConstraints: context.inlinedResourceConstraints,
            terminologyResolver,
            userInvocationTable,
            referenceResolver: context.referenceResolver,
            decimalInput,
            evaluatedConstraints: context.evaluatedConstraints,
        };

        const matchResult = sameRoot && plan && !plan.parents.size
            ? { matches: [], constraintElements: [], unmatchedPaths: [] }
            : this.elementMatcher.match(resource, structureDef, sameRoot && plan ? plan.parents : undefined);

        logger.debug(`[SDFHIRPathExecutor] Matched ${matchResult.matches.length} elements, ${matchResult.constraintElements.length} with constraints`);

        const issues = await this.constraintRunner.evaluate(
            matchResult,
            structureDef,
            resourceType,
            evaluationScope,
            context.skipConstraints,
        );

        logger.debug(`[SDFHIRPathExecutor] Found ${issues.length} violations`);

        return issues;
    }

    getExpressionCacheStats(): ReturnType<SDFHIRPathExpressionCache['getStats']> {
        return this.constraintRunner.getExpressionCacheStats();
    }

    clearExpressionCache(): void {
        this.constraintRunner.clearExpressionCache();
    }
}

const plainValidationInputCache = new WeakMap<object, boolean>();

/** Selective walks assume inert JSON; accessors, proxies, and class instances keep full traversal. */
function isPlainValidationInput(root: unknown): boolean {
    if (root === null || typeof root === 'string' || typeof root === 'boolean' || typeof root === 'number') return true;
    if (typeof root !== 'object' || isProxy(root)) return false;
    const cached = plainValidationInputCache.get(root);
    if (cached !== undefined) return cached;
    const queue = [root];
    const seen = new WeakSet<object>();
    while (queue.length > 0) {
        const value = queue.pop();
        if (value === null || typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number') continue;
        if (typeof value !== 'object' || isProxy(value) || seen.has(value)) {
            plainValidationInputCache.set(root, false);
            return false;
        }
        seen.add(value);
        const array = Array.isArray(value);
        const prototype = Object.getPrototypeOf(value);
        if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) {
            plainValidationInputCache.set(root, false);
            return false;
        }
        const keys = Reflect.ownKeys(value);
        if (array && keys.length !== value.length + 1) {
            plainValidationInputCache.set(root, false);
            return false;
        }
        for (const key of keys) {
            if (array && key === 'length') continue;
            if (typeof key !== 'string' || (array && !/^(0|[1-9]\d*)$/.test(key))) {
                plainValidationInputCache.set(root, false);
                return false;
            }
            const property = Object.getOwnPropertyDescriptor(value, key);
            if (!property || !property.enumerable || !('value' in property)) {
                plainValidationInputCache.set(root, false);
                return false;
            }
            queue.push(property.value);
        }
    }
    plainValidationInputCache.set(root, true);
    return true;
}
