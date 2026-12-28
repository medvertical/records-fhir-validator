import type { ValidationIssue } from '@records-fhir/validation-types';
import fhirpath from 'fhirpath';
import { getPrimitiveSidecar, isResolvedPrimitiveSidecarValue, splitConcreteChoiceProperty } from '../core/fhir-primitive-sidecar.js';
import { getFhirPathModel, getInvariantFhirPathModel } from '../core/fhirpath-context.js';
import { isFhirResource } from '../core/profile-loader-utils.js';
import type { Constraint, ElementDefinition, StructureDefinition } from '../core/structure-definition-types.js';
import { logger } from '../logger.js';
import { validationFailureMetadata } from '../utils/sensitive-logging-metadata.js';
import { comparisonValues, FhirPathDecimalInput, invariantCompileInput, withDecimalSourceGuards } from './fhirpath-as-operator-rewrite.js';
import { createDocumentFhirPathFunctions, extractDocumentFunctionValueSets, resolveDocumentFunctionMemberships } from './fhirpath-document-functions.js';
import { constraintFocusResource, fixKnownInvariantExpression } from './fhirpath-expression-fixer.js';
import { AsyncFHIRPathTerminologyCache, evaluateAsyncFHIRPathTerminology, fhirPathCustomFunctions, hasAsyncFHIRPathTerminology, type FHIRPathBundleInput, type FHIRPathContext, type FHIRPathTerminologyResolver } from './fhirpath-functions.js';
import { preprocessTypeLiterals, resolveElementType, resolveTypeLiteralContext, VersionedExpressionCache, type PreprocessContext } from './fhirpath-memberof-precheck.js';
import { checkFhirpathSandbox } from './fhirpath-sandbox.js';
import { InvariantRegistry } from './invariant-registry.js';
import { deriveChoiceTypeFromConcretePath, evaluateConstraintTarget, resolveChoiceTypeCast, type ConstraintTargetEvaluation } from './sd-fhirpath-choice-utils.js';
import { evaluateSliceFhirPathFunction } from './slice-fhirpath-function.js';
import type { ReferenceResolver } from './slice-preparation-scope.js';
import { PRIMITIVE_TYPE_CODES } from './type-matching-helpers.js';
import { ValueSetCache } from './valueset-cache.js';
import { ValueSetPackageLoader } from './valueset-package-loader.js';

// ============================================================================
// Types
// ============================================================================

export interface MatchedElement {
    /** The SD element definition */
    element: ElementDefinition;
    /** The actual data from the resource */
    data: unknown;
    /** Full path in the resource (with indices) */
    resourcePath: string;
    /** Path in the SD */
    sdPath: string;
    /** Whether this is an array item */
    isArrayItem: boolean;
    /** Index if array item */
    index?: number;
}

export interface MatchResult {
    /** All matched elements */
    matches: MatchedElement[];
    /** Elements with constraints */
    constraintElements: MatchedElement[];
    /** Unmatched paths in resource (potential unknown elements) */
    unmatchedPaths: string[];
}

// ============================================================================
// SD Element Matcher
// ============================================================================

export class SDElementMatcher {
    private elementMapCache = new WeakMap<ElementDefinition[], Map<string, ElementDefinition>>();

    /**
     * Match all resource data to SD elements
     */
    match(resource: unknown, structureDef: StructureDefinition, constraintParents?: ReadonlySet<string>): MatchResult {
        const matches: MatchedElement[] = [];
        const unmatchedPaths: string[] = [];

        if (!isObjectRecord(resource) ||
            (resource.resourceType !== undefined && typeof resource.resourceType !== 'string') ||
            !structureDef?.snapshot?.element) {
            return { matches, constraintElements: [], unmatchedPaths };
        }

        const resourceType = typeof resource.resourceType === 'string'
            ? resource.resourceType
            : structureDef.type;
        const elements = structureDef.snapshot.element;

        // Build element map for fast lookup
        const elementMap = this.getElementMap(elements);

        // Traverse resource and match to SD elements
        this.traverseAndMatch(
            resource,
            resourceType,
            elementMap,
            matches,
            unmatchedPaths,
            new WeakSet<object>(),
            constraintParents,
        );

        // Filter to elements with constraints
        const constraintElements = matches.filter(m =>
            m.element.constraint && m.element.constraint.length > 0 && !Array.isArray(m.data)
        );

        logger.debug(`[SDElementMatcher] Matched ${matches.length} elements, ${constraintElements.length} with constraints`);

        return { matches, constraintElements, unmatchedPaths };
    }

    /**
     * Build a map of SD elements by path
     */
    private getElementMap(elements: ElementDefinition[]): Map<string, ElementDefinition> {
        const cached = this.elementMapCache.get(elements);
        if (cached) return cached;

        const map = this.buildElementMap(elements);
        this.elementMapCache.set(elements, map);
        return map;
    }

    private buildElementMap(elements: ElementDefinition[]): Map<string, ElementDefinition> {
        const map = new Map<string, ElementDefinition>();

        for (const element of elements) {
            if (typeof element.id === 'string' && element.id.includes(':')) {
                continue;
            }

            map.set(element.path, element);

            // Also add without choice type suffix for matching
            if (element.path.includes('[x]')) {
                const basePath = element.path.replace('[x]', '');
                if (!map.has(basePath)) {
                    map.set(basePath, element);
                }
            }
        }

        return map;
    }

    /**
     * Recursively traverse resource and match to SD elements
     */
    private traverseAndMatch(
        obj: unknown,
        currentPath: string,
        elementMap: Map<string, ElementDefinition>,
        matches: MatchedElement[],
        unmatchedPaths: string[],
        ancestors: WeakSet<object>,
        constraintParents?: ReadonlySet<string>,
    ): void {
        if (obj === undefined || obj === null) return;
        if (isObjectLike(obj) && ancestors.has(obj)) return;

        // Try to find matching SD element
        const element = this.findMatchingElement(currentPath, elementMap);

        if (element) {
            matches.push({
                element,
                data: obj,
                resourcePath: currentPath,
                sdPath: element.path,
                isArrayItem: false
            });
        } else {
            unmatchedPaths.push(currentPath);
        }

        if (!isObjectLike(obj)) return;
        // Array items match their array's definition even if none of their children do.
        const visitChildren = !constraintParents || constraintParents.has(currentPath.replace(/\[\d+\]/g, ''));
        if (!visitChildren && !Array.isArray(obj)) return;
        ancestors.add(obj);

        try {
            if (Array.isArray(obj)) {
                for (let i = 0; i < obj.length; i++) {
                    const item = obj[i];
                    if (item == null) continue;
                    const itemPath = `${currentPath}[${i}]`;

                    if (element) {
                        matches.push({
                            element,
                            data: item,
                            resourcePath: itemPath,
                            sdPath: element.path,
                            isArrayItem: true,
                            index: i
                        });
                    }

                    // Recurse into array items while treating the item itself as
                    // an ancestor, so a self-reference cannot re-enter it.
                    if (visitChildren && isObjectLike(item) && !ancestors.has(item)) {
                        ancestors.add(item);
                        for (const [key, value] of this.childEntries(item, itemPath, elementMap)) {
                            this.traverseAndMatch(
                                value,
                                `${itemPath}.${key}`,
                                elementMap,
                                matches,
                                unmatchedPaths,
                                ancestors,
                                constraintParents,
                            );
                        }
                        ancestors.delete(item);
                    }
                }
            } else {
                // Recurse into object properties
                for (const [key, value] of this.childEntries(obj, currentPath, elementMap)) {
                    this.traverseAndMatch(
                        value,
                        `${currentPath}.${key}`,
                        elementMap,
                        matches,
                        unmatchedPaths,
                        ancestors,
                        constraintParents,
                    );
                }
            }
        } finally {
            ancestors.delete(obj);
        }
    }

    private childEntries(
        container: Record<string, unknown> | unknown[],
        currentPath: string,
        elementMap: Map<string, ElementDefinition>,
    ): [string, unknown][] {
        if (Array.isArray(container)) return Object.keys(container).map(key => [key, getObjectValue(container, key)]);
        const children = new Map(Object.entries(container));
        children.delete('resourceType');
        for (const key of Object.keys(container)) {
            if (!key.startsWith('_')) continue;
            const logicalKey = key.slice(1);
            const element = this.findMatchingElement(`${currentPath}.${logicalKey}`, elementMap);
            if (!isDeclaredPrimitiveProperty(element, logicalKey)) continue;
            children.delete(key);
            children.set(logicalKey, resolvePrimitiveChild(container, logicalKey));
        }
        return [...children];
    }

    /**
     * Find matching SD element for a resource path
     */
    private findMatchingElement(resourcePath: string, elementMap: Map<string, ElementDefinition>): ElementDefinition | undefined {
        // Remove array indices for SD matching
        const normalizedPath = resourcePath.replace(/\[\d+\]/g, '');

        // Direct match
        if (elementMap.has(normalizedPath)) {
            return elementMap.get(normalizedPath);
        }

        // Try polymorphic match (e.g., valueQuantity -> value[x])
        const lastDot = normalizedPath.lastIndexOf('.');
        if (lastDot > 0) {
            const parent = normalizedPath.substring(0, lastDot);
            const prop = normalizedPath.substring(lastDot + 1);

            const choice = splitConcreteChoiceProperty(prop);
            if (choice) return elementMap.get(`${parent}.${choice.baseName}[x]`);
        }

        return undefined;
    }

    /**
     * Get all elements that need constraint evaluation
     */
    getConstraintTargets(resource: unknown, structureDef: StructureDefinition): MatchedElement[] {
        const result = this.match(resource, structureDef);
        return result.constraintElements;
    }
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isObjectLike(value: unknown): value is Record<string, unknown> | unknown[] {
    return typeof value === 'object' && value !== null;
}

function getObjectValue(
    value: Record<string, unknown> | unknown[],
    key: string,
): unknown {
    return Array.isArray(value) ? value[Number(key)] : value[key];
}

function isDeclaredPrimitiveProperty(element: ElementDefinition | undefined, property: string): boolean {
    return Boolean(element?.type?.some(type => PRIMITIVE_TYPE_CODES.has(type.code) &&
        (!element.path.endsWith('[x]') || property ===
            `${element.path.slice(element.path.lastIndexOf('.') + 1, -3)}${type.code[0].toUpperCase()}${type.code.slice(1)}`)));
}

function resolvePrimitiveChild(container: Record<string, unknown>, key: string): unknown {
    const direct = container[key];
    const sidecars = container[`_${key}`];
    if (direct != null && !Array.isArray(direct)) return direct;
    if (!Array.isArray(direct) && !Array.isArray(sidecars)) {
        return direct ?? getPrimitiveSidecar(container, key);
    }
    // FHIR primitive arrays align values and underscore metadata by index.
    // Missing placeholders must never shift a later element's constraint path.
    const values = Array.isArray(direct) ? direct : [];
    const metadata = Array.isArray(sidecars) ? sidecars : [];
    return Array.from({ length: Math.max(values.length, metadata.length) }, (_, index) =>
        values[index] ?? getPrimitiveSidecar({ [`_${key}`]: metadata[index] }, key));
}

const SD_FHIRPATH_SANDBOX_LIMITS = {
    expressionLength: 8_192,
    functionCallCount: 128,
    nestingDepth: 40,
    allowRepeat: true,
} as const;

function compileSDFHIRPathExpression(expression: string, fhirVersion: 'R4' | 'R5' | 'R6') {
    const sandbox = checkFhirpathSandbox(expression, SD_FHIRPATH_SANDBOX_LIMITS);
    if (!sandbox.ok) {
        throw new Error(`Unsafe StructureDefinition FHIRPath expression rejected by sandbox: ${sandbox.reason ?? 'limit exceeded'}`);
    }
    return fhirpath.compile(
        invariantCompileInput(expression, fhirVersion),
        getInvariantFhirPathModel(fhirVersion),
        { async: false, preciseMath: true, userInvocationTable: {
            recordsComparisonValue: { fn: comparisonValues, arity: { 0: [] }, internalStructures: true },
            section: { fn: () => [], arity: { 1: ['String'], 2: ['String', 'String'] } },
            entryIn: { fn: () => [], arity: { 1: ['String'] } },
            resourcesIn: { fn: () => [], arity: { 1: ['String'] } },
        } },
    );
}

export type CompiledSDFHIRPathExpression = ReturnType<typeof compileSDFHIRPathExpression>;

export class SDFHIRPathExpressionCache extends
    VersionedExpressionCache<CompiledSDFHIRPathExpression | null> {
    constructor() {
        super({
            maxSize: 1000,
            keySeparator: ':',
            compile: compileSDFHIRPathExpression,
            onCompileError: (expression, error) => {
                logger.warn('[SDFHIRPathExecutor] Failed to compile expression', {
                    expressionLength: expression.length,
                    ...validationFailureMetadata(error),
                });
            },
            errorValue: () => null,
        });
    }
}

type FHIRPathAdditionalOptions = NonNullable<Parameters<CompiledSDFHIRPathExpression>[2]>;
type LibraryInvocationTable = NonNullable<FHIRPathAdditionalOptions['userInvocationTable']>;

const INVOCATION_PARAMETER_TYPES = new Set([
    'Expr',
    'AnyAtRoot',
    'Identifier',
    'TypeSpecifier',
    'Any',
    'Integer',
    'Boolean',
    'Number',
    'String',
]);

const activeSliceElementPaths = new WeakMap<object, string | undefined>();

export function createSDFHIRPathInvocationTable(source: FHIRPathContext | (() => FHIRPathContext)): unknown {
    let context: FHIRPathContext | undefined;
    const getContext = () => context ??= typeof source === 'function' ? source() : source;
    let docFns: ReturnType<typeof createDocumentFhirPathFunctions> | undefined;
    const getDocFns = () => docFns ??= createDocumentFhirPathFunctions(
        getContext().rootResource,
        undefined,
        getContext().valueSetCache ?? new ValueSetCache(),
    );
    const table: Record<string, unknown> = {
        resolve: {
            // A regular function: fhirpath.js binds the evaluation context to
            // `this`, which typed-node wrapping of resolved resources needs.
            fn: function (this: unknown, inputs: unknown[]) {
                return fhirPathCustomFunctions.resolve.fn(inputs, getContext(), this);
            },
            arity: { 0: [] },
        },
        memberOf: {
            fn: (inputs: unknown[], url: string) =>
                fhirPathCustomFunctions.memberOf.fn(inputs, url, getContext()),
            arity: { 1: ['String'] },
        },
        conformsTo: {
            fn: (inputs: unknown[], url: string) =>
                fhirPathCustomFunctions.conformsTo.fn(inputs, url, getContext()),
            arity: { 1: ['String'] },
        },
        extension: {
            fn: fhirPathCustomFunctions.extension.fn,
            arity: { 1: ['String'] },
        },
        section: {
            fn: (inputs: unknown[], arg1: unknown, arg2?: unknown) =>
                getDocFns().section.fn(inputs, arg1, arg2),
            arity: { 1: ['String'], 2: ['String', 'String'] },
        },
        entryIn: {
            fn: (inputs: unknown[], valueSetArg: unknown) =>
                getDocFns().entryIn.fn(inputs, valueSetArg),
            arity: { 1: ['String'] },
        },
        resourcesIn: {
            fn: (inputs: unknown[], valueSetArg: unknown) =>
                getDocFns().resourcesIn.fn(inputs, valueSetArg),
            arity: { 1: ['String'] },
        },
        slice: {
            fn: (inputs: unknown[], structureUrl: unknown, sliceName: unknown) =>
                evaluateSliceFhirPathFunction(inputs, structureUrl, sliceName, getContext(), activeSliceElementPaths.get(table)),
            arity: { 2: ['String', 'String'] },
        },
    };
    return table;
}

/**
 * Evaluate a compiled FHIRPath expression synchronously. A timer cannot
 * interrupt synchronous evaluation on the same JavaScript thread.
 */
export function evaluateCompiledSDFHIRPath(
    compiled: CompiledSDFHIRPathExpression,
    context: unknown,
    rootResource: unknown,
    userInvocationTable?: unknown,
    focusResource?: unknown,
    version: 'R4' | 'R5' | 'R6' = 'R4',
    profileUrl?: string,
    elementPath?: string,
): unknown {
    const invocationTable = withDecimalSourceGuards(toFHIRPathInvocationTable(userInvocationTable), version);
    const hasTableObj = userInvocationTable !== null && typeof userInvocationTable === 'object';
    const prevPath = hasTableObj ? activeSliceElementPaths.get(userInvocationTable) : undefined;
    if (hasTableObj && elementPath) activeSliceElementPaths.set(userInvocationTable, elementPath);
    try {
        return compiled(
            context,
            {
                resource: focusResource ?? rootResource,
                rootResource,
                ...(profileUrl ? { profile: profileUrl } : {}),
            },
            {
                traceFn: () => {},
                ...(invocationTable ? { userInvocationTable: invocationTable } : {}),
            },
        );
    } finally {
        if (hasTableObj && elementPath) {
            if (prevPath === undefined) activeSliceElementPaths.delete(userInvocationTable);
            else activeSliceElementPaths.set(userInvocationTable, prevPath);
        }
    }
}

export function toFHIRPathInvocationTable(value: unknown): LibraryInvocationTable | undefined {
    return isFHIRPathInvocationTable(value) ? value : undefined;
}

function isFHIRPathInvocationTable(value: unknown): value is LibraryInvocationTable {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    return Object.values(value).every(definition => {
        if (!definition || typeof definition !== 'object' || Array.isArray(definition)) return false;
        const fn = Reflect.get(definition, 'fn');
        const arity = Reflect.get(definition, 'arity');
        if (typeof fn !== 'function' || !arity || typeof arity !== 'object' || Array.isArray(arity)) {
            return false;
        }
        return Object.entries(arity).every(([count, signature]) => (
            /^\d+$/.test(count)
            && Array.isArray(signature)
            && signature.every(parameter => (
                typeof parameter === 'string' && INVOCATION_PARAMETER_TYPES.has(parameter)
            ))
        ));
    });
}

/** Keeps primitive values and their underscore metadata together during evaluation. */
export class SDFHIRPathPrimitiveContext {
  private readonly paths = new VersionedExpressionCache({
    maxSize: 1000,
    compile: (path, version) => fhirpath.compile(`${path}.capturePrimitiveContext()`, getFhirPathModel(version), {
      resolveInternalTypes: false,
    }),
  });

  prepare<T, F>(value: unknown, resource: unknown, path: string, version: 'R4' | 'R5' | 'R6',
    rootResource: T, focusResource: F, decimalInput = new FhirPathDecimalInput(version)) {
    const root = decimalInput.project(rootResource);
    const resolutionRoot = decimalInput.project(resource);
    return { context: this.resolve(decimalInput.project(value), resolutionRoot, path, version),
      rootResource: root, focusResource: decimalInput.project(focusResource) };
  }

  resolve(value: unknown, resource: unknown, path: string, version: 'R4' | 'R5' | 'R6'): unknown {
    const isPrimitiveOrSidecar = ['string', 'number', 'boolean'].includes(typeof value) || isResolvedPrimitiveSidecarValue(value);
    const isUntypedComplexDatatype = !isPrimitiveOrSidecar && typeof value === 'object' && value !== null
      && !Array.isArray(value) && typeof (value as Record<string, unknown>).resourceType !== 'string';
    if (!isPrimitiveOrSidecar && !isUntypedComplexDatatype) return value;
    if (!resource || typeof resource !== 'object' || Array.isArray(resource)) return value;
    // Paths come from JSON traversal, not arbitrary FHIRPath supplied by an IG.
    if (!/^[A-Za-z][A-Za-z0-9]*(?:\[\d+\])?(?:\.[A-Za-z][A-Za-z0-9]*(?:\[\d+\])?)+$/.test(path)) {
      return value;
    }
    // Capture before the library's result conversion drops value-less primitives
    // or strips FHIR datatype identity from nested complex elements (e.g. Identifier
    // constraints traversing `_value.extension` choice fields like `value='masked'`).
    let nodes: unknown[] = [];
    this.paths.getOrCompile(path, version)(resource, {}, {
      userInvocationTable: { capturePrimitiveContext: {
        fn: (inputs: unknown[]) => { nodes = inputs; return true; },
        arity: { 0: [] },
        internalStructures: true,
      } },
    });
    return nodes.length === 1 ? nodes : value;
  }
}

export function normalizePrimitiveConstraintExpression(expression: string, context: unknown): string {
  if (Array.isArray(context) || !isResolvedPrimitiveSidecarValue(context)) return expression;
  // fhirpath.js coerces an implicit matches() receiver before looking for its
  // primitive value. Keep the element for extension/context access while
  // explicitly selecting its absent value for this string operation.
  return expression.replace(/^([ \t\r\n]*)matches(?=[ \t\r\n]*\()/,
    (_match, leading: string) => `${leading}$this.getValue().matches`);
}

type FhirVersion = 'R4' | 'R5' | 'R6';

export type SDFHIRPathTargetEvaluation = Omit<
  ConstraintTargetEvaluation,
  'evaluateExpression' | 'expressionCache' | 'memberOfValueSetLoader' | 'valueSetCache'
>;

/** Owns the executable FHIRPath and terminology dependencies for constraint targets. */
export class SDFHIRPathExpressionRuntime {
  private readonly asyncExpressionCache = new AsyncFHIRPathTerminologyCache();
  private readonly primitiveContext = new SDFHIRPathPrimitiveContext();
  private readonly memberOfValueSetLoader: ValueSetPackageLoader;

  constructor(
    private readonly valueSetCache: ValueSetCache,
    private readonly expressionCache: SDFHIRPathExpressionCache,
  ) {
    this.memberOfValueSetLoader = new ValueSetPackageLoader(valueSetCache);
  }

  evaluateTarget(
    target: SDFHIRPathTargetEvaluation,
  ): ReturnType<typeof evaluateConstraintTarget> {
    return evaluateConstraintTarget({
      ...target,
      memberOfValueSetLoader: this.memberOfValueSetLoader,
      valueSetCache: this.valueSetCache,
      expressionCache: this.expressionCache,
      evaluateExpression: (expression, context, root, table, version, terminology, focus) => {
        const input = this.primitiveContext.prepare(context, target.resolveRootResource, target.path,
          target.fhirVersion, root, focus, target.decimalInput);
        return this.evaluateExpression(
          expression, input.context, input.rootResource, table, version, terminology, input.focusResource, target.profileUrl, target.path,
        );
      },
    });
  }

  private evaluateExpression(
    expression: string,
    context: unknown,
    rootResource: unknown,
    userInvocationTable?: unknown,
    fhirVersion: FhirVersion = 'R4',
    terminologyResolver?: FHIRPathTerminologyResolver,
    focusResource?: unknown,
    profileUrl?: string,
    elementPath?: string,
  ): unknown | Promise<unknown> {
    expression = normalizePrimitiveConstraintExpression(expression, context);
    if (terminologyResolver && hasAsyncFHIRPathTerminology(expression)) {
      return evaluateAsyncFHIRPathTerminology({
        expression,
        context,
        rootResource,
        focusResource,
        fhirVersion,
        resolver: terminologyResolver,
        userInvocationTable,
        expressionCache: this.asyncExpressionCache,
      });
    }

    const docVsUrls = extractDocumentFunctionValueSets(expression);
    if (docVsUrls.length > 0) {
      return resolveDocumentFunctionMemberships(
        docVsUrls, rootResource, fhirVersion, this.valueSetCache, this.memberOfValueSetLoader, terminologyResolver,
      ).then(resolved => {
        const table = resolved.size > 0 && userInvocationTable && typeof userInvocationTable === 'object'
          ? {
            ...(userInvocationTable as Record<string, unknown>),
            ...createDocumentFhirPathFunctions(rootResource, undefined, this.valueSetCache, resolved),
          }
          : userInvocationTable;
        return this.evaluateCompiledSync(expression, context, rootResource, table, fhirVersion, focusResource, profileUrl, elementPath);
      });
    }

    return this.evaluateCompiledSync(expression, context, rootResource, userInvocationTable, fhirVersion, focusResource, profileUrl, elementPath);
  }

  private evaluateCompiledSync(
    expression: string,
    context: unknown,
    rootResource: unknown,
    userInvocationTable: unknown,
    fhirVersion: FhirVersion,
    focusResource: unknown,
    profileUrl?: string,
    elementPath?: string,
  ): unknown {
    const compiled = this.expressionCache.getOrCompile(expression, fhirVersion);
    if (!compiled) throw new Error(`Failed to compile FHIRPath expression: ${expression}`);
    return evaluateCompiledSDFHIRPath(
      compiled,
      context,
      rootResource,
      userInvocationTable,
      focusResource,
      fhirVersion,
      profileUrl,
      elementPath,
    );
  }
}

export interface SDFHIRPathEvaluationScope {
  bundle?: FHIRPathBundleInput;
  fhirVersion: 'R4' | 'R5' | 'R6';
  profileUrl?: string;
  resource: unknown;
  resourceType: string;
  rootResource: unknown;
  /** %resource where it is not found along the element's own path. */
  inlinedResourceConstraints?: ReadonlySet<Constraint>;
  focusResource?: unknown;
  terminologyResolver?: FHIRPathTerminologyResolver;
  userInvocationTable: unknown;
  referenceResolver?: ReferenceResolver | null;
  decimalInput?: FhirPathDecimalInput;
  evaluatedConstraints?: Set<Constraint>;
}

export interface SDFHIRPathEvaluationPlan {
  immediateIssues?: ValidationIssue[];
  resolveTargets(): SDFHIRPathTargetEvaluation[];
}

const EMPTY_PLAN: SDFHIRPathEvaluationPlan = {
  immediateIssues: [],
  resolveTargets: () => [],
};

function resolveMatchedTypeLiteralContext(
  matched: MatchedElement,
  scope: SDFHIRPathEvaluationScope,
  declaredElementType: string | null,
): PreprocessContext {
  const outerRoot = isFhirResource(scope.rootResource) ? scope.rootResource : undefined;
  const scopedResource = isFhirResource(scope.resource) ? scope.resource : undefined;
  const resolutionRoot = [scopedResource, outerRoot].find(candidate => (
    candidate && (
      matched.resourcePath === candidate.resourceType
      || matched.resourcePath.startsWith(`${candidate.resourceType}.`)
    )
  ));

  if (!resolutionRoot) {
    return {
      elementType: declaredElementType,
      resourceType: scopedResource?.resourceType ?? scope.resourceType,
      rootResourceType:
        outerRoot?.resourceType ?? scopedResource?.resourceType ?? scope.resourceType,
      fhirVersion: scope.fhirVersion,
    };
  }

  const resolved = resolveTypeLiteralContext(
    resolutionRoot,
    matched.resourcePath,
    declaredElementType,
    scope.fhirVersion,
  );
  return {
    ...resolved,
    rootResourceType: outerRoot?.resourceType ?? resolved.rootResourceType,
  };
}

export class SDFHIRPathMatchedEvaluationPlanBuilder {
  build(
    matched: MatchedElement,
    constraint: Constraint,
    scope: SDFHIRPathEvaluationScope,
  ): SDFHIRPathEvaluationPlan {
    if (!constraint.expression || InvariantRegistry.isSpecialised(constraint.key)) {
      return EMPTY_PLAN;
    }

    const declaredElementType = resolveElementType(matched.element)
      ?? deriveChoiceTypeFromConcretePath(matched);
    const typeLiteralContext = resolveMatchedTypeLiteralContext(
      matched,
      scope,
      declaredElementType,
    );
    const focusResource = constraintFocusResource(scope.resource, scope.rootResource, matched.resourcePath,
      scope.focusResource, scope.inlinedResourceConstraints?.has(constraint));
    if (isFhirResource(focusResource)) typeLiteralContext.resourceType = focusResource.resourceType;
    const effectiveExpression = preprocessTypeLiterals(
      fixKnownInvariantExpression(constraint.expression, constraint.key, scope.fhirVersion),
      typeLiteralContext,
    );
    const choiceCast = resolveChoiceTypeCast(effectiveExpression, matched);
    if (choiceCast.skip) return EMPTY_PLAN;

    return {
      resolveTargets: () => [{
        constraint,
        expression: choiceCast.expression,
        context: matched.data,
        rootResource: scope.rootResource,
        focusResource,
        resolveRootResource: scope.resource,
        path: matched.resourcePath,
        resourceType: scope.resourceType,
        userInvocationTable: scope.userInvocationTable,
        profileUrl: scope.profileUrl,
        fhirVersion: scope.fhirVersion,
        bundle: scope.bundle,
        terminologyResolver: scope.terminologyResolver,
        referenceResolver: scope.referenceResolver,
        decimalInput: scope.decimalInput,
      }],
    };
  }
}
