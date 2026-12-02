import fhirpath from 'fhirpath';
import { getFhirPathModel } from '../core/fhirpath-context.js';
import { assertDecimalSourceAvailable } from './fhirpath-decimal-input.js';
import { unwrapFhirPathValue } from './fhirpath-node-unwrap.js';
import { validateNarrativeDiv, validateXhtmlFragment } from './narrative-xhtml-rules.js';

type ObjectRecord = Record<string, unknown>;
type BoundaryFunctionName = 'lowBoundary' | 'highBoundary';
type FhirVersion = 'R4' | 'R5' | 'R6';
type BuiltinCompiled = ReturnType<typeof fhirpath.compile<{ async: false; resolveInternalTypes: false }>>;
type BuiltinResolvedCompiled = ReturnType<typeof fhirpath.compile<{ async: false }>>;
type InvocationEntry = NonNullable<NonNullable<Parameters<typeof fhirpath.compile>[2]>['userInvocationTable']>[string];

const QUANTITY_DATA_TYPES = new Set([
    'Quantity',
    'SimpleQuantity',
    'Age',
    'Count',
    'Distance',
    'Duration',
    'MoneyQuantity',
]);

const builtinBoundaryCache = new Map<string, BuiltinCompiled>();
const resolvedBoundaryCache = new Map<string, BuiltinResolvedCompiled>();

function isObjectRecord(value: unknown): value is ObjectRecord {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invokeBuiltinBoundary(
    name: BoundaryFunctionName,
    inputs: unknown[],
    version: FhirVersion,
    precision?: unknown,
): unknown[] {
    const key = `${version}:${name}:${precision === undefined ? '0' : '1'}`;
    let compiled = builtinBoundaryCache.get(key);
    if (!compiled) {
        compiled = fhirpath.compile(
            `${name}(${precision === undefined ? '' : '%precision'})`,
            getFhirPathModel(version),
            { async: false, preciseMath: true, resolveInternalTypes: false },
        );
        builtinBoundaryCache.set(key, compiled);
    }
    const result = compiled(inputs, precision === undefined ? {} : { precision }, { traceFn: () => {} });
    return Array.isArray(result) ? result : [];
}

function invokeResolvedBoundary(
    name: BoundaryFunctionName,
    value: unknown,
    version: FhirVersion,
    precision?: unknown,
): unknown[] {
    const key = `${version}:${name}:${precision === undefined ? '0' : '1'}`;
    let compiled = resolvedBoundaryCache.get(key);
    if (!compiled) {
        compiled = fhirpath.compile(
            `${name}(${precision === undefined ? '' : '%precision'})`,
            getFhirPathModel(version),
            { async: false, preciseMath: true },
        );
        resolvedBoundaryCache.set(key, compiled);
    }
    const result = compiled([value], precision === undefined ? {} : { precision }, { traceFn: () => {} });
    return Array.isArray(result) ? result : [];
}

function isFhirPathQuantityLiteral(item: unknown): item is ObjectRecord & { value: unknown; unit: string } {
    return isObjectRecord(item)
        && item.constructor?.name === 'FP_Quantity'
        && 'value' in item
        && typeof item.unit === 'string';
}

function isQuantityResourceNode(item: unknown): item is ObjectRecord & { fhirNodeDataType: string; data: ObjectRecord } {
    return isObjectRecord(item)
        && typeof item.fhirNodeDataType === 'string'
        && QUANTITY_DATA_TYPES.has(item.fhirNodeDataType)
        && isObjectRecord(item.data);
}

function isPlainQuantityObject(item: unknown): item is ObjectRecord {
    return isObjectRecord(item)
        && !('fhirNodeDataType' in item)
        && 'value' in item
        && ('unit' in item || 'code' in item || 'system' in item || 'comparator' in item);
}

function cloneWithProps<T extends object>(source: T, overrides: Record<string, unknown>): T {
    const clone = Object.create(Object.getPrototypeOf(source)) as T;
    return Object.assign(clone, source, overrides);
}

function formatBoundaryDecimal(value: unknown): string {
    if (isObjectRecord(value) && typeof value.asStr === 'string') return value.asStr;
    return String(value);
}

/**
 * Spec-accurate `lowBoundary([precision])` / `highBoundary([precision])` with
 * Quantity support (fhirpath.js rejects Quantity inputs on its built-in).
 * Enforces decimal source availability and delegates non-Quantity inputs to
 * fhirpath.js's built-in implementation.
 */
export function createBoundaryFunction(
    name: BoundaryFunctionName,
    fhirVersion: FhirVersion = 'R5',
): InvocationEntry {
    return {
        fn: (inputs: unknown[], precision?: unknown): unknown[] => {
            assertDecimalSourceAvailable(inputs);
            if (inputs.length === 0) return [];
            if (inputs.length === 1) {
                const item = inputs[0];
                if (isFhirPathQuantityLiteral(item)) {
                    const bound = invokeBuiltinBoundary(name, [item.value], fhirVersion, precision);
                    if (bound.length !== 1) return [];
                    return [cloneWithProps(item, {
                        value: bound[0],
                        asStr: `${formatBoundaryDecimal(bound[0])} ${item.unit}`,
                    })];
                }
                if (isQuantityResourceNode(item)) {
                    const rawValue = item.data.value;
                    if (rawValue === undefined || rawValue === null) return [];
                    const bound = invokeResolvedBoundary(name, rawValue, fhirVersion, precision);
                    if (bound.length !== 1) return [];
                    return [cloneWithProps(item, {
                        data: { ...item.data, value: bound[0] },
                    })];
                }
                if (isPlainQuantityObject(item)) {
                    const rawValue = item.value;
                    if (rawValue === undefined || rawValue === null) return [];
                    const bound = invokeResolvedBoundary(name, rawValue, fhirVersion, precision);
                    if (bound.length !== 1) return [];
                    return [{ ...item, value: bound[0] }];
                }
            }
            return invokeBuiltinBoundary(name, inputs, fhirVersion, precision);
        },
        arity: { 0: [], 1: ['Integer'] },
        internalStructures: true,
    };
}

export const lowBoundaryFunction = createBoundaryFunction('lowBoundary');
export const highBoundaryFunction = createBoundaryFunction('highBoundary');

function isNarrativeDivNode(node: unknown): boolean {
    if (!isObjectRecord(node)) return false;
    if (node.fhirNodeDataType === 'xhtml') return true;
    const propName = node.propName;
    return propName === 'div' || (typeof propName === 'string' && propName.endsWith('.div'));
}

/**
 * Evaluates FHIR's `htmlChecks()` function inside FHIRPath expressions
 * (fhirpath.js throws "Not implemented: htmlChecks").
 */
export const htmlChecksFunction: InvocationEntry = {
    fn: (inputs: unknown[]): unknown[] => {
        if (inputs.length !== 1) return [];
        const raw = unwrapFhirPathValue(inputs[0]);
        if (typeof raw === 'string') {
            const issues = isNarrativeDivNode(inputs[0])
                ? validateNarrativeDiv(raw, 'Narrative', 'Narrative')
                : validateXhtmlFragment(raw, 'xhtml', 'Element');
            return [!issues.some(issue => issue.severity === 'error')];
        }
        if (isObjectRecord(raw) && typeof raw.div === 'string') {
            const issues = validateNarrativeDiv(raw.div, 'Narrative', 'Narrative');
            return [!issues.some(issue => issue.severity === 'error')];
        }
        return [];
    },
    arity: { 0: [] },
    internalStructures: true,
};
