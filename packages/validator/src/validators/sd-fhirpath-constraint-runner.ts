import { InvariantRegistry } from './invariant-registry.js';
import type { ElementDefinition, StructureDefinition } from '../core/structure-definition-types.js';
import type { ValidationIssue } from '@records-fhir/validation-types';
import { SDConstraintCollector } from './sd-constraint-collector.js';
import type { MatchResult } from './sd-element-matcher.js';
import {
  SDFHIRPathConstraintEvaluator,
  type SDFHIRPathEvaluationScope,
} from './sd-fhirpath-constraint-evaluator.js';
import { SDFHIRPathExpressionCache } from './sd-fhirpath-expression-cache.js';
import { ValueSetCache } from './valueset-cache.js';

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
    private readonly expressionCache: SDFHIRPathExpressionCache = new SDFHIRPathExpressionCache(),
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
  ): Promise<ValidationIssue[]> {
    const issues: ValidationIssue[] = [];

    for (const matched of matchResult.constraintElements) {
      if (matched.element?.path === resourceType) {
        continue;
      }

      const isSliced = Boolean(matched.element?.sliceName || matched.element?.id?.includes(':'));
      for (const constraint of matched.element.constraint || []) {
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
