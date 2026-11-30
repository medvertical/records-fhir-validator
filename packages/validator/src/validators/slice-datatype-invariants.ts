import fhirpath from 'fhirpath';
import { isFhirResource } from '../core/fhir-resource.js';
import { getInvariantFhirPathModel } from '../core/fhirpath-context.js';
import { observeFHIRPathConformanceInputs } from '../core/profile-conformance-reuse.js';
import type { FhirVersionFamily } from '../core/sd-loader-version-utils.js';
import type { StructureDefinition } from '../core/structure-definition-types.js';
import { classifyConstraintResult } from './constraint-result-policy.js';
import { withDecimalSourceGuards } from './fhirpath-decimal-guards.js';
import { FhirPathDecimalInput } from './fhirpath-decimal-input.js';
import { fixKnownInvariantExpression } from './fhirpath-expression-fixer.js';
import { rewritePrimitiveComparisons } from './fhirpath-primitive-comparison.js';
import { focusResourceForDatatype } from './sd-fhirpath-focus-resource.js';

export interface SliceProfileConformanceContext {
  fhirVersion?: FhirVersionFamily;
  rootResource?: unknown;
  elementPath?: string;
}

const CORE_INVARIANT = /^(?:ele|ext|dom|txt|ref|qty|per|rng|rat|sqty|ts|tim|dos|cpt|att|cnt|ctc|ide|inv)-\d+$/;

/** An unevaluated invariant cannot prove conformance or rejection. */
export function satisfiesProfileInvariants(
  value: Record<string, unknown>,
  profile: Pick<StructureDefinition, 'snapshot'>,
  context: SliceProfileConformanceContext,
  valuesAtElementPath: (projectedRootValue: unknown, root: string, elementPath: string) => unknown[],
): boolean | undefined {
  const elements = profile.snapshot?.element ?? [];
  const root = elements[0]?.path ?? '';
  const rootResource = isFhirResource(context.rootResource) ? context.rootResource : undefined;
  const resource = isFhirResource(value) ? value : focusResourceForDatatype(value, context.rootResource, context.elementPath);
  const decimalInput = new FhirPathDecimalInput(context.fhirVersion ?? 'R4', root);
  const projectedRoot = decimalInput.project(rootResource);
  const projectedResource = decimalInput.project(resource);
  const projectedValue = decimalInput.project(value);
  // Missing variables stay unbound: FHIRPath then throws and this prepass retains U.
  const environment = {
    ...(projectedResource ? { resource: projectedResource } : {}),
    ...(projectedRoot ? { rootResource: projectedRoot } : {}),
  };
  let unknown = false;
  for (const element of elements) for (const constraint of element.constraint ?? []) {
    if (constraint.severity !== 'error' || !constraint.expression || CORE_INVARIANT.test(constraint.key)) continue;
    for (const instance of valuesAtElementPath(projectedValue, root, element.path)) {
      try {
        // The type lets FHIRPath resolve primitive sidecar extensions such as CH EPR's family qualifier.
        observeFHIRPathConformanceInputs(constraint.expression);
        const rewritten = rewritePrimitiveComparisons(
          fixKnownInvariantExpression(constraint.expression, constraint.key, context.fhirVersion ?? 'R4'),
        );
        const expression = isRecord(instance) ? { base: element.path, expression: rewritten } : rewritten;
        const { status } = classifyConstraintResult(fhirpath.evaluate(
          instance as object, expression, environment, getInvariantFhirPathModel(context.fhirVersion ?? 'R4'),
          { preciseMath: true, userInvocationTable: withDecimalSourceGuards(undefined, context.fhirVersion ?? 'R4') },
        ));
        if (status === 'failed') return false;
        unknown ||= status === 'non-boolean';
      } catch {
        unknown = true;
      }
    }
  }
  return unknown ? undefined : true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
