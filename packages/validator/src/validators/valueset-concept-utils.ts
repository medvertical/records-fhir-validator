import type { CodeSystem, CodeSystemConcept } from './valueset-types.js';
import { collectSubsumedCodes } from './valueset-concept-hierarchy.js';
import { logger } from '../logger.js';
import { terminologyTargetMetadata } from '../utils/sensitive-logging-metadata.js';

export function applyConceptFilter(
    codeSystem: CodeSystem,
    filter: { property: string; op: string; value: string },
): string[] {
    if (filter.property !== 'concept') return [];

    if (filter.op === '=') {
        const match = findConcept(codeSystem.concept, filter.value);
        return match ? [match.code] : [];
    }

    if (filter.op === 'is-a') {
        return collectSubsumedCodes(codeSystem, filter.value);
    }

    if (filter.op === 'descendent-of') {
        return collectSubsumedCodes(codeSystem, filter.value).filter(code => code !== filter.value);
    }

    return [];
}

export function resolveStatusPropertyCode(codeSystem?: CodeSystem): string {
    return codeSystem?.property?.find(
        property => property.uri === 'http://hl7.org/fhir/concept-properties#status',
    )?.code ?? 'status';
}

export function resolveInactivePropertyCode(codeSystem?: CodeSystem): string {
    return codeSystem?.property?.find(
        property => property.uri === 'http://hl7.org/fhir/concept-properties#inactive',
    )?.code ?? 'inactive';
}

export function isConceptInactive(concept: CodeSystemConcept, codeSystem?: CodeSystem): boolean {
    const statusCode = resolveStatusPropertyCode(codeSystem);
    const inactiveCode = resolveInactivePropertyCode(codeSystem);
    // Match localInactiveProperty: first recognized status or inactive property decides.
    for (const property of concept.property ?? []) {
        if (property.code === 'status' || property.code === statusCode) {
            const status = property.valueCode ?? property.valueString;
            if (typeof status === 'string') return status === 'inactive' || status === 'retired';
        }
        if (property.code === 'inactive' || property.code === inactiveCode) {
            if (typeof property.valueBoolean === 'boolean') return property.valueBoolean;
            if (typeof property.valueCode === 'string') return property.valueCode === 'true';
        }
    }
    return false;
}

export function extractCodesFromCodeSystem(
    codeSystem: CodeSystem,
    options?: { excludeInactive?: boolean },
): string[] {
    if (codeSystem.content === 'supplement') {
        logger.debug('[ValueSetPackageLoader] Skipping supplement CodeSystem', {
            ...terminologyTargetMetadata(codeSystem.url, codeSystem.supplements),
        });
        return [];
    }

    const codes: string[] = [];
    extractNestedCodes(codeSystem.concept, codes, options?.excludeInactive === true, codeSystem);
    return codes;
}

export function findConceptInCodeSystem(
    concepts: CodeSystemConcept[] | undefined,
    code: string,
): CodeSystemConcept | null {
    return findConcept(concepts, code);
}

function findConcept(
    concepts: CodeSystemConcept[] | undefined,
    code: string,
): CodeSystemConcept | null {
    if (!concepts) return null;
    for (const concept of concepts) {
        if (concept.code === code) return concept;
        const nested = findConcept(concept.concept, code);
        if (nested) return nested;
    }
    return null;
}

function extractNestedCodes(
    concepts: CodeSystemConcept[] | undefined,
    codes: string[],
    excludeInactive = false,
    codeSystem?: CodeSystem,
): void {
    if (!concepts) return;
    for (const concept of concepts) {
        if (concept.code && (!excludeInactive || !isConceptInactive(concept, codeSystem))) {
            codes.push(concept.code);
        }
        if (concept.concept) {
            extractNestedCodes(concept.concept, codes, excludeInactive, codeSystem);
        }
    }
}
