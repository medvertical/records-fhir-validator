import fhirpath from 'fhirpath';

import { getInvariantFhirPathModel } from '../core/fhirpath-context.js';
import { invariantCompileInput } from './fhirpath-invariant-compile-input.js';
import { comparisonValues } from './fhirpath-primitive-comparison.js';
import { logger } from '../logger.js';
import { VersionedExpressionCache } from './fhirpath-expression-cache-core.js';
import { validationFailureMetadata } from '../utils/validation-execution-failure.js';

function compileSDFHIRPathExpression(expression: string, fhirVersion: 'R4' | 'R5' | 'R6') {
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
