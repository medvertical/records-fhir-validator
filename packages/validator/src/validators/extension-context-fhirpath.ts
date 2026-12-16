import fhirpath from 'fhirpath';
import { BoundedLruCache } from '../cache/bounded-lru-cache.js';
import { getFhirPathModel } from '../core/fhirpath-context.js';

type CompiledExpression = ReturnType<typeof fhirpath.compile>;

const CONTEXT_EXPRESSION_CACHE_SIZE = 256;
const compiledExpressions = new BoundedLruCache<string, CompiledExpression | null>(CONTEXT_EXPRESSION_CACHE_SIZE);
const UNSUPPORTED_SYNC_FUNCTIONS = /\b(?:resolve|memberOf|conformsTo)\s*\(/;

export type FhirPathContextVerdict = 'match' | 'no-match' | 'unknown';

export interface EvaluateFhirPathContextInput {
  expression: string;
  resource: unknown;
  rootResource?: unknown;
  parentElement: unknown;
  fhirVersion: 'R4' | 'R5' | 'R6';
}

/**
 * Evaluates a `StructureDefinition.context` expression with `type = 'fhirpath'`
 * against the owning resource and checks whether the extension's attachment
 * node (`parentElement`) belongs to the resulting node set. Expressions that
 * cannot compile/run synchronously or return primitive values remain `unknown`.
 */
export function evaluateFhirPathContextExpression(
  input: EvaluateFhirPathContextInput,
): FhirPathContextVerdict {
  const expression = input.expression.trim();
  if (!expression || !input.resource || UNSUPPORTED_SYNC_FUNCTIONS.test(expression)) {
    return 'unknown';
  }
  const compiled = getOrCompileExpression(expression, input.fhirVersion);
  if (!compiled) return 'unknown';

  let result: unknown;
  try {
    result = compiled(
      input.resource,
      {
        resource: input.resource,
        rootResource: input.rootResource ?? input.resource,
      },
      { traceFn: () => {} },
    );
  } catch {
    return 'unknown';
  }

  if (!Array.isArray(result)) return 'unknown';
  if (result.length === 0) return 'no-match';
  if (input.parentElement !== undefined && result.includes(input.parentElement)) {
    return 'match';
  }
  // When every selected node is an object reference, JS identity is authoritative
  // for non-membership (even if parentElement is a primitive `_element` sidecar).
  if (result.every(item => typeof item === 'object' && item !== null)) {
    return 'no-match';
  }
  return 'unknown';
}

function getOrCompileExpression(
  expression: string,
  fhirVersion: 'R4' | 'R5' | 'R6',
): CompiledExpression | null {
  const key = `${fhirVersion}|${expression}`;
  const cached = compiledExpressions.get(key);
  if (cached !== undefined) return cached;
  try {
    const compiled = fhirpath.compile(expression, getFhirPathModel(fhirVersion), { async: false });
    compiledExpressions.set(key, compiled);
    return compiled;
  } catch {
    compiledExpressions.set(key, null);
    return null;
  }
}
