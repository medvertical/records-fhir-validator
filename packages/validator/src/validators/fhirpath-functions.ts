import fhirpath from 'fhirpath';
import { BoundedLruCache } from '../cache/bounded-lru-cache.js';
import { normalizeFhirReferenceKey } from '../core/fhir-primitive-sidecar.js';
import { getInvariantFhirPathModel } from '../core/fhirpath-context.js';
import type { StructureDefinition } from '../core/structure-definition-types.js';
import { logger as _logger } from '../logger.js';
import { conformsTo, rewriteCollectionTypeOperators, rewritePrimitiveComparisons, withDecimalSourceGuards, type ProfileConformanceLookup } from './fhirpath-as-operator-rewrite.js';
import { comparableFunction, createMemberOfFunction, extensionFunction, highBoundaryFunction, lowBoundaryFunction, precisionFunction } from './fhirpath-custom-functions.js';
import { buildAsyncTerminologyInvocationTable, FHIRPathTerminologyUnverifiedError, makeTypedResourceNode, resolveMemberOfInvocation, unwrapFhirPathValue, type FHIRPathTerminologyResolver, type FHIRPathTerminologyVersion as FhirVersion, type FHIRPathInvocationTable as InvocationTable } from './fhirpath-document-functions.js';
import { ConstraintExpressionCache, selectOptionalMemberOfUnion } from './fhirpath-memberof-precheck.js';
import { resolveContainedInBundleEntry, resolveWithHost } from './fhirpath-sandbox.js';
import type { ReferenceResolver } from './slice-preparation-scope.js';
import { ValueSetCache } from './valueset-cache.js';

export {
    comparableFunction,
    extensionFunction,
    highBoundaryFunction,
    lowBoundaryFunction,
    precisionFunction,
} from './fhirpath-custom-functions.js';

// ============================================================================
// Types
// ============================================================================

export interface FHIRPathContext {
    /** Root resource being validated */
    rootResource: unknown;
    /** All resources in bundle/contained for reference resolution */
    bundleResources?: Map<string, unknown>;
    /** ValueSet validator for memberOf */
    valueSetCache?: ValueSetCache;
    /** Conformance the validator established before evaluation, for conformsTo */
    profileConformance?: ProfileConformanceLookup;
    referenceResolver?: ReferenceResolver | null;
    /** Active StructureDefinition when evaluating profile constraints (used by `slice()`). */
    structureDef?: StructureDefinition;
}

export type FHIRPathBundleInput =
    | Map<string, unknown>
    | unknown[]
    | { entry?: unknown[] };

// ============================================================================
// resolve() function
// ============================================================================

/**
 * Resolves a Reference to the actual resource
 * Used in constraints like: reference.resolve().exists()
 *
 * Unresolvable references yield EMPTY (never the Reference itself), matching
 * the HL7 validator's local resolve(). With an evaluation context the result
 * is wrapped as a typed node so `resolve() is X` / `.ofType(X)` keep working.
 */
export function resolveFunction(
    input: unknown[],
    context: FHIRPathContext,
    evaluationContext?: unknown,
): unknown[] {
    const results: unknown[] = [];

    for (const item of input) {
        const resolved = resolveReferenceValue(item, context);
        if (resolved !== undefined) {
            results.push(makeTypedResourceNode(item, evaluationContext, resolved));
        }
    }

    return results;
}

function resolveReferenceValue(item: unknown, context: FHIRPathContext): unknown {
    const referenceValue = unwrapFhirPathValue(item);
    // resolve() also takes the reference string itself (Da Vinci PCT's
    // `descendants().reference.all(resolve().exists())`).
    const reference = typeof referenceValue === 'string'
        ? referenceValue
        : isObjectRecord(referenceValue) ? referenceValue.reference : undefined;
    if (typeof reference !== 'string') return undefined;

    if (context.bundleResources) {
        if (context.bundleResources.has(reference)) {
            return context.bundleResources.get(reference);
        }

        const relativeKey = normalizeFhirReferenceKey(reference);
        if (relativeKey && context.bundleResources.has(relativeKey)) {
            return context.bundleResources.get(relativeKey);
        }
    }

    if (reference.startsWith('#') && isObjectRecord(context.rootResource)) {
        const containedResources = Array.isArray(context.rootResource.contained)
            ? context.rootResource.contained
            : [];
        const refId = reference.substring(1);
        const direct = containedResources.find(resource =>
            isObjectRecord(resource) && resource.id === refId
        );
        if (direct !== undefined) return direct;
        if (context.rootResource.resourceType === 'Bundle' && Array.isArray(context.rootResource.entry)) {
            return resolveContainedInBundleEntry(context.rootResource.entry, referenceValue, refId);
        }
        return undefined;
    }

    return context.referenceResolver ? resolveWithHost(reference, context.referenceResolver) : undefined;
}

// ============================================================================
// memberOf() function
// ============================================================================

/**
 * Checks if a code is a member of a ValueSet
 * Used in constraints like: code.memberOf('http://hl7.org/fhir/ValueSet/observation-status')
 */
export function memberOfFunction(input: unknown[], valueSetUrl: string | string[], context: FHIRPathContext): boolean[] {
    const url = Array.isArray(valueSetUrl) ? valueSetUrl[0] : valueSetUrl;
    if (!url || input.length === 0) return [];

    let sawDeterminate = false;
    for (const item of input) {
        const result = createMemberOfFunction(context.valueSetCache ?? new ValueSetCache()).fn([item], [url]);
        if (!Array.isArray(result) || result.length === 0) {
            continue;
        }
        sawDeterminate = true;
        if (result[0] === false) return [false];
    }

    return sawDeterminate ? [true] : [];
}

// ============================================================================
// conformsTo() function
// ============================================================================

/**
 * Checks if a resource conforms to a profile
 * Used in constraints like: conformsTo('http://hl7.org/fhir/StructureDefinition/Patient')
 *
 * Empty input propagates to an empty result (constraints stay vacuously
 * satisfied, matching the HL7 validator) instead of asserting conformance.
 */
export function conformsToFunction(input: unknown[], profileUrl: string, context?: FHIRPathContext): boolean[] {
    return conformsTo(input, profileUrl, context?.profileConformance);
}

// ============================================================================
// Register functions with fhirpath.js
// ============================================================================

/**
 * Custom function definitions for fhirpath.js
 * These can be passed to fhirpath.evaluate() as userInvocationTable
 */
export const fhirPathCustomFunctions = {
    resolve: {
        fn: resolveFunction,
        arity: { 0: [] }
    },
    memberOf: {
        fn: memberOfFunction,
        arity: { 1: ['String'] }
    },
    conformsTo: {
        fn: conformsToFunction,
        arity: { 1: ['String'] }
    },
    extension: {
        fn: extensionFunction,
        arity: { 1: ['String'] }
    },
    lowBoundary: lowBoundaryFunction,
    highBoundary: highBoundaryFunction,
    comparable: comparableFunction,
    precision: precisionFunction,
};

/**
 * Create a context object with bundle resources for reference resolution
 */
export function createFHIRPathContext(
    rootResource: unknown,
    bundleResources?: FHIRPathBundleInput,
    cache: ValueSetCache = new ValueSetCache(),
    profileConformance?: ProfileConformanceLookup,
    referenceResolver?: ReferenceResolver | null,
    structureDef?: StructureDefinition,
): FHIRPathContext {
    const resourceMap = new Map<string, unknown>();

    const addResource = (resource: unknown, explicitReference?: string) => {
        if (!isObjectRecord(resource)) return;
        if (explicitReference) {
            resourceMap.set(explicitReference, resource);
        }
        if (typeof resource.id === 'string' && typeof resource.resourceType === 'string') {
            resourceMap.set(`${resource.resourceType}/${resource.id}`, resource);
        }
        if (typeof resource.fullUrl === 'string') {
            resourceMap.set(resource.fullUrl, resource);
        }
    };
    const addEntries = (entries: unknown[]) => {
        for (const entry of entries) {
            if (!isObjectRecord(entry)) continue;
            addResource(
                entry.resource,
                typeof entry.fullUrl === 'string' ? entry.fullUrl : undefined,
            );
        }
    };

    if (bundleResources instanceof Map) {
        for (const [reference, resource] of bundleResources) {
            addResource(resource, typeof reference === 'string' ? reference : undefined);
        }
    } else if (Array.isArray(bundleResources)) {
        for (const resource of bundleResources) {
            addResource(resource);
        }
    } else if (Array.isArray(bundleResources?.entry)) {
        addEntries(bundleResources.entry);
    }
    // A Bundle's own invariants resolve against its entries, whatever batch
    // it came in (Da Vinci PCT's `Bundle.entry.descendants().reference
    // .all(resolve().exists())`).
    if (isObjectRecord(rootResource) && rootResource.resourceType === 'Bundle' && Array.isArray(rootResource.entry)) {
        addEntries(rootResource.entry);
    }

    return {
        rootResource,
        bundleResources: resourceMap,
        valueSetCache: cache,
        ...(profileConformance ? { profileConformance } : {}),
        ...(referenceResolver ? { referenceResolver } : {}),
        ...(structureDef ? { structureDef } : {}),
    };
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const TERMINOLOGY_FUNCTION_REPLACEMENTS = [
  ['memberOf', 'recordsAsyncMemberOf'],
  ['subsumes', 'recordsAsyncSubsumes'],
] as const;

export function rewriteFHIRPathTerminologyFunctions(expression: string): {
  expression: string;
  hasTerminologyFunction: boolean;
} {
  let result = '';
  let quote: "'" | '"' | null = null;
  let hasTerminologyFunction = false;

  for (let index = 0; index < expression.length;) {
    const character = expression[index];
    if (quote) {
      result += character;
      if (character === quote) {
        if (expression[index + 1] === quote) {
          result += expression[index + 1];
          index += 2;
          continue;
        }
        quote = null;
      }
      index += 1;
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      result += character;
      index += 1;
      continue;
    }

    const replacement = terminologyFunctionReplacementAt(expression, index);
    if (replacement) {
      result += replacement.name;
      index += replacement.consumed;
      hasTerminologyFunction = true;
      continue;
    }
    result += character;
    index += 1;
  }
  return { expression: result, hasTerminologyFunction };
}

function terminologyFunctionReplacementAt(
  expression: string,
  index: number,
): { name: string; consumed: number } | null {
  for (const [original, replacement] of TERMINOLOGY_FUNCTION_REPLACEMENTS) {
    if (!expression.startsWith(original, index)) continue;
    if (isIdentifierCharacter(index > 0 ? expression[index - 1] : '')) continue;

    let cursor = index + original.length;
    if (isIdentifierCharacter(expression[cursor] ?? '')) continue;
    while (/\s/.test(expression[cursor] ?? '')) cursor += 1;
    if (expression[cursor] === '(') return { name: replacement, consumed: original.length };
  }
  return null;
}

function isIdentifierCharacter(value: string): boolean {
  return /[A-Za-z0-9_]/.test(value);
}

export {
  FHIRPathTerminologyUnverifiedError,
  type FHIRPathTerminologyResolver,
} from './fhirpath-document-functions.js';

type CompiledExpression = ReturnType<typeof fhirpath.compile>;
const MAX_CACHE_ENTRIES_PER_RESOLVER = 500;

export interface AsyncFHIRPathTerminologyEvaluation {
  expression: string;
  context: unknown;
  rootResource: unknown;
  focusResource?: unknown;
  fhirVersion: FhirVersion;
  resolver: FHIRPathTerminologyResolver;
  userInvocationTable?: unknown;
  expressionCache?: AsyncFHIRPathTerminologyCache;
}

export class AsyncFHIRPathTerminologyCache {
  readonly selectionCache = new ConstraintExpressionCache();
  private readonly resolverCaches = new WeakMap<
    FHIRPathTerminologyResolver,
    BoundedLruCache<string, CompiledExpression>
  >();

  getOrCompile(
    resolver: FHIRPathTerminologyResolver,
    expression: string,
    fhirVersion: FhirVersion,
  ): CompiledExpression {
    let cache = this.resolverCaches.get(resolver);
    if (!cache) {
      cache = new BoundedLruCache(MAX_CACHE_ENTRIES_PER_RESOLVER);
      this.resolverCaches.set(resolver, cache);
    }

    const key = `${fhirVersion}|${expression}`;
    const cached = cache.get(key);
    if (cached) return cached;

    const compiled = compileAsyncTerminologyExpression(expression, fhirVersion, resolver);
    cache.set(key, compiled);
    return compiled;
  }
}

/**
 * FHIRPath.js implements terminology functions asynchronously, but its built-in
 * HTTP client cannot use Records' scoped routing, auth, circuit breakers, or
 * request budgets. Rewriting only the terminology function identifiers keeps
 * the expression semantics in FHIRPath.js while delegating I/O to the
 * configured Records resolver.
 */
export async function evaluateAsyncFHIRPathTerminology(
  input: AsyncFHIRPathTerminologyEvaluation,
): Promise<unknown> {
  const rewritten = rewriteFHIRPathTerminologyFunctions(input.expression);
  if (!rewritten.hasTerminologyFunction) {
    throw new Error('FHIRPath expression does not contain an asynchronous terminology function');
  }

  const selected = selectOptionalMemberOfUnion(
    input.expression, input.context, input.fhirVersion, input.expressionCache?.selectionCache,
  );
  if (selected?.values.length === 0) return [true];
  if (selected?.values.length === 1) {
    // A proved OR alternative settles membership without claiming the other
    // ValueSet was verified. Preserve unexpected resolver failures as failures.
    let unverified: FHIRPathTerminologyUnverifiedError | undefined;
    let sawEmpty = false;
    for (const url of selected.valueSetUrls) {
      try {
        const outcome = await resolveMemberOfInvocation(selected.values, url, input.resolver, input.fhirVersion);
        if (outcome[0] === true) return [true];
        if (outcome.length === 0) sawEmpty = true;
      } catch (error) {
        if (!(error instanceof FHIRPathTerminologyUnverifiedError)) throw error;
        unverified ??= error;
      }
    }
    if (unverified) throw unverified;
    return sawEmpty ? [] : [false];
  }

  const compiled = getOrCompile(
    input.resolver,
    rewritten.expression,
    input.fhirVersion,
    input.userInvocationTable,
    input.expressionCache,
  );
  return compiled(
    input.context,
    {
      ...(input.focusResource === null ? {} : { resource: input.focusResource ?? input.rootResource }),
      rootResource: input.rootResource,
    },
    { traceFn: () => {} },
  );
}

export function hasAsyncFHIRPathTerminology(expression: string): boolean {
  return rewriteFHIRPathTerminologyFunctions(expression).hasTerminologyFunction;
}

function getOrCompile(
  resolver: FHIRPathTerminologyResolver,
  expression: string,
  fhirVersion: FhirVersion,
  userInvocationTable?: unknown,
  expressionCache: AsyncFHIRPathTerminologyCache = new AsyncFHIRPathTerminologyCache(),
): CompiledExpression {
  if (isRecord(userInvocationTable)) {
    return compileAsyncTerminologyExpression(
      expression,
      fhirVersion,
      resolver,
      userInvocationTable as InvocationTable,
    );
  }

  return expressionCache.getOrCompile(resolver, expression, fhirVersion);
}

function compileAsyncTerminologyExpression(
  expression: string,
  fhirVersion: FhirVersion,
  resolver: FHIRPathTerminologyResolver,
  userInvocationTable: InvocationTable = {},
): CompiledExpression {
  return fhirpath.compile(
    rewritePrimitiveComparisons(rewriteCollectionTypeOperators(expression)),
    getInvariantFhirPathModel(fhirVersion),
    {
      async: 'always',
      preciseMath: true,
      userInvocationTable: {
        ...withDecimalSourceGuards(userInvocationTable, fhirVersion),
        lowBoundary: lowBoundaryFunction,
        highBoundary: highBoundaryFunction,
        comparable: comparableFunction,
        precision: precisionFunction,
        ...buildAsyncTerminologyInvocationTable(resolver, fhirVersion),
      },
    },
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
