import fhirpath from 'fhirpath';
import type { ValidationIssue } from '@records-fhir/validation-types';
import { BoundedLruCache } from '../cache/bounded-lru-cache.js';
import { createValidationIssue } from '../issues/index.js';
import { getFhirPathModel } from '../core/fhirpath-context.js';
import { constraintPassed } from './sd-fhirpath-result-utils.js';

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
  try {
    const compiled = fhirpath.compile(expression, getFhirPathModel(fhirVersion), { async: false });
    compiledInvariants.set(key, compiled);
    return compiled;
  } catch {
    compiledInvariants.set(key, null);
    return null;
  }
}
