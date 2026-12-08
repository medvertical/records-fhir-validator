import {
    fhirPathCustomFunctions,
    type FHIRPathContext,
} from './fhirpath-functions.js';
import type { CompiledSDFHIRPathExpression } from './sd-fhirpath-expression-cache.js';
import { withDecimalSourceGuards } from './fhirpath-decimal-guards.js';
import { createDocumentFhirPathFunctions } from './fhirpath-document-functions.js';
import { ValueSetCache } from './valueset-cache.js';
import { evaluateSliceFhirPathFunction } from './slice-fhirpath-function.js';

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
