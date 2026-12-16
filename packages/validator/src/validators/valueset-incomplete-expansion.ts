import type { ValueSet } from './valueset-types.js';
import type { FhirVersion } from './valueset-package-utils.js';
import { withParentValueSet } from './valueset-package-closure-pin.js';

const MAX_INCOMPLETE_CHECK_DEPTH = 20;

export interface IncompleteExpansionCheckOptions {
    valueSet: ValueSet | null | undefined;
    fhirVersion?: FhirVersion;
    loadValueSetResource: (valueSetUrl: string, fhirVersion?: FhirVersion) => Promise<ValueSet | null>;
    countAssembledCodes: (valueSet: ValueSet) => Promise<number>;
}

function valueSetVisitKey(valueSet: ValueSet): string | null {
    if (!valueSet.url) return null;
    return valueSet.version ? `${valueSet.url}|${valueSet.version}` : valueSet.url;
}

/**
 * Determine whether a ValueSet's local expansion or compose imports are
 * incomplete, either because a stored expansion declares more codes than local
 * assembly produced or because an unexpanded compose imports an unavailable or
 * incomplete ValueSet.
 */
export async function hasIncompleteComposeOrExpansion(
    options: IncompleteExpansionCheckOptions,
): Promise<boolean> {
    const visited = new Set<string>();

    const inspect = async (valueSet: ValueSet | null | undefined, depth: number): Promise<boolean> => {
        if (!valueSet || depth > MAX_INCOMPLETE_CHECK_DEPTH) return false;
        const key = valueSetVisitKey(valueSet);
        if (key) {
            if (visited.has(key)) return false;
            visited.add(key);
        }

        const total = valueSet.expansion?.total;
        if (typeof total === 'number') {
            const assembled = await options.countAssembledCodes(valueSet);
            if (assembled < total) return true;
        }

        const hasStoredContains = Array.isArray(valueSet.expansion?.contains) && valueSet.expansion.contains.length > 0;
        for (const include of valueSet.compose?.include ?? []) {
            for (const nestedRef of include.valueSet ?? []) {
                const nested = await withParentValueSet(valueSet, () =>
                    options.loadValueSetResource(nestedRef, options.fhirVersion),
                );
                if (!nested) {
                    if (!hasStoredContains) return true;
                    continue;
                }
                if (await inspect(nested, depth + 1)) return true;
            }
        }
        return false;
    };

    return inspect(options.valueSet, 0);
}
