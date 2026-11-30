import fhirpath from 'fhirpath';
import { getInvariantFhirPathModel } from '../core/fhirpath-context.js';
import { invariantCompileInput } from './fhirpath-invariant-compile-input.js';
import { comparisonValues } from './fhirpath-primitive-comparison.js';
import {
  VersionedExpressionCache,
  type FHIRPathExpressionCacheStats,
} from './fhirpath-expression-cache-core.js';

function compileFHIRPathExpression(expression: string, fhirVersion: 'R4' | 'R5' | 'R6') {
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

export type CompiledFHIRPathExpression = ReturnType<typeof compileFHIRPathExpression>;

export interface SynchronousFHIRPathExpressionCache {
  getOrCompile(
    expression: string,
    fhirVersion?: 'R4' | 'R5' | 'R6',
  ): CompiledFHIRPathExpression | null;
}

export class ConstraintExpressionCache {
  private readonly expressions = new VersionedExpressionCache<CompiledFHIRPathExpression>({
    maxSize: 500,
    compile: compileFHIRPathExpression,
  });

  getOrCompile(
    expression: string,
    fhirVersion: 'R4' | 'R5' | 'R6' = 'R4',
  ): CompiledFHIRPathExpression {
    return this.expressions.getOrCompile(expression, fhirVersion);
  }

  getStats(): FHIRPathExpressionCacheStats {
    return this.expressions.getStats();
  }

  clear(): void {
    this.expressions.clear();
  }
}
