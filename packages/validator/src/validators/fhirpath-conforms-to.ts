import { unwrapFhirPathValue } from './fhirpath-node-unwrap.js';
export type ProfileConformanceLookup = (resource: object, profileUrl: string) => boolean | undefined;

export class ProfileConformanceUnavailableError extends Error {
    constructor(message = 'The requested profile conformance could not be established') {
        super(message);
        this.name = 'ProfileConformanceUnavailableError';
    }
}

/** Both evaluator adapters use the same evidence and singleton contract. */
export function createConformsToFunction(established?: ProfileConformanceLookup) {
    return {
        fn: (inputs: unknown[], args: unknown) => conformsTo(inputs, args, established),
        arity: { 1: ['String'] },
    };
}

export const conformsToFunction = createConformsToFunction();

export function conformsTo(inputs: unknown[], args: unknown, established?: ProfileConformanceLookup): boolean[] {
    // Empty input propagates to empty (vacuously satisfied constraint),
    // matching the HL7 validator, instead of asserting non-conformance.
    if (inputs.length === 0) return [];
    if (inputs.length !== 1) throw new Error('conformsTo() requires a single input element');

    const resource = unwrapFhirPathValue(inputs[0]);
    if (!isObjectRecord(resource)) throw new ProfileConformanceUnavailableError();

    const profileUrl = Array.isArray(args) ? args[0] : args;
    if (typeof profileUrl !== 'string' || profileUrl.length === 0) throw new ProfileConformanceUnavailableError();
    const verdict = established?.(resource, profileUrl);
    if (verdict === undefined) throw new ProfileConformanceUnavailableError();
    return [verdict];
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
