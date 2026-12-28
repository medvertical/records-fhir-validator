import type { ValidationIssue } from '@records-fhir/validation-types';
import { createValidationIssue } from '../issues/index.js';
import { logger } from '../logger.js';
import { isOtherSchemeAbsoluteUri, KNOWN_FHIR_RESOURCE_TYPES } from '../reference/reference-resource-types.js';
import { sensitiveValueMetadata } from '../utils/sensitive-logging-metadata.js';

// ============================================================================
// Reference Format Patterns
// ============================================================================

const REFERENCE_PATTERNS = {
    // Relative reference: ResourceType/id with optional /_history/version
    // FHIR id allows [A-Za-z0-9\-._] up to 64 chars
    relative: /^([A-Z][a-zA-Z]+)\/[A-Za-z0-9\-._]+(\/_history\/[A-Za-z0-9\-._]+)?$/,

    // Absolute reference: any http(s) URL. FHIR allows both literal
    // references (http://server/Patient/123) and opaque endpoint URLs
    // (http://example.org/endpoint). We only validate that it's a
    // well-formed URL, not that it resolves to a FHIR resource.
    absolute: /^https?:\/\/[^\s]+$/,

    // Contained reference: #localId or bare `#` (self-reference to the
    // resource that contains this one — valid FHIR). Accepts empty token
    // after '#' so self-references don't fail format validation; structural-
    // id validation handles truly invalid characters separately.
    contained: /^#.*$/,

    // URN UUID: urn:uuid:xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx
    urnUuid: /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,

    // URN OID: urn:oid:x.x.x.x
    urnOid: /^urn:oid:[0-9]+(\.[0-9]+)*$/,

    // General URN: urn:<nid>:<nss> — matches any well-formed URN (RFC 8141)
    // so that near-valid uuid URNs (with trailing chars) are treated as
    // "reference not found" instead of "invalid format".
    urnGeneral: /^urn:[a-z0-9][a-z0-9-]{0,31}:.+$/i,

    // Conditional reference: ResourceType?search-params (used in transaction bundles)
    conditional: /^([A-Z][a-zA-Z]+)\?.+$/,

    // Opaque single-segment relative URL (no '/' and no scheme). RFC 3986
    // makes these valid relative references and the HL7 validator accepts
    // them (UK Core examples reference plain ids like
    // 'UKCore-Location-...-Example'). Mirrors isBareRelativeReference in
    // reference/reference-format-validator.ts.
    relativeOpaque: /^[A-Za-z0-9\-._~%]+$/,

    // A path before ResourceType/id (`/fhir/Patient/1/_history/1`) still makes
    // a valid relative URL; the HL7 validator reads the type from the last
    // segments and accepts it. It only resolves where the service base ends in
    // that path, which is worth a warning, not an error.
    pathPrefixed: /^\/?(?:[^/\s?#:]+\/)+?([A-Z][a-zA-Z]+)\/[A-Za-z0-9\-.]{1,64}(?:\/_history\/[A-Za-z0-9\-.]{1,64})?$/,

    // Missing resourceType segment before `_history/version` (e.g. `XXX/_history/1`):
    // flagged as a structural syntax warning by the HL7 reference validator.
    suspectHistory: /^[A-Za-z0-9\-._]+\/_history\/[A-Za-z0-9\-._]+$/,
};

// ============================================================================
// Reference Format Validator
// ============================================================================

export class ReferenceFormatValidator {
    /**
     * Validate a reference string format
     */
    validateReferenceString(
        reference: unknown,
        path: string,
        resourceType: string
    ): ValidationIssue[] {
        const issues: ValidationIssue[] = [];

        if (!reference || typeof reference !== 'string') {
            return issues;
        }

        // Trim whitespace
        const ref = reference.trim();

        // Check against all valid patterns
        const isRelative = REFERENCE_PATTERNS.relative.test(ref);
        const isAbsolute = REFERENCE_PATTERNS.absolute.test(ref);
        const isContained = REFERENCE_PATTERNS.contained.test(ref);
        const isUrnUuid = REFERENCE_PATTERNS.urnUuid.test(ref);
        const isUrnOid = REFERENCE_PATTERNS.urnOid.test(ref);
        const isUrnGeneral = REFERENCE_PATTERNS.urnGeneral.test(ref) &&
            !ref.toLowerCase().startsWith('urn:uuid:');
        const isConditional = REFERENCE_PATTERNS.conditional.test(ref);
        const isRelativeOpaque = REFERENCE_PATTERNS.relativeOpaque.test(ref);
        const isAbsoluteUri = isOtherSchemeAbsoluteUri(ref);

        const isValid = isRelative || isAbsolute || isContained || isUrnUuid || isUrnOid ||
            isUrnGeneral || isConditional || isRelativeOpaque || isAbsoluteUri;

        const onlyOpaqueMatched = isRelativeOpaque &&
            !(isRelative || isAbsolute || isContained || isUrnUuid || isUrnOid || isUrnGeneral || isConditional || isAbsoluteUri);
        if (onlyOpaqueMatched && isInsideBundleEntryResource(path)) {
            // Java parity: a bare single-segment token is a valid relative URL
            // on a standalone resource, but inside a Bundle entry it can never
            // resolve against entry fullUrls, so the HL7 validator rejects it
            // ("Relative URLs must be of the format [ResourceName]/[id]" —
            // see the bundle-ea-testcase baseline).
            issues.push(createValidationIssue({
                code: 'reference-invalid-bundle-relative',
                severityOverride: 'error',
                path: `${path}.reference`,
                resourceType,
                customMessage: `Relative URLs must be of the format [ResourceName]/[id]. Encountered ${ref}`,
                details: { reference: ref },
            }));
        }

        const pathPrefixedType = isValid ? undefined : ref.match(REFERENCE_PATTERNS.pathPrefixed)?.[1];
        if (pathPrefixedType && KNOWN_FHIR_RESOURCE_TYPES.has(pathPrefixedType)) {
            issues.push(createValidationIssue({
                code: 'reference-path-prefixed',
                severityOverride: 'warning',
                path: `${path}.reference`,
                resourceType,
                customMessage: `Reference '${ref}' puts a path before ${pathPrefixedType}/[id]; a relative reference resolves against the service base, so this one only resolves where that base ends in the same path.`,
                details: { reference: ref, referencedResourceType: pathPrefixedType },
            }));
        } else if (!isValid && REFERENCE_PATTERNS.suspectHistory.test(ref)) {
            issues.push(createValidationIssue({
                code: 'reference-syntax-suspicious',
                severityOverride: 'warning',
                path: `${path}.reference`,
                resourceType,
                customMessage: `The syntax of the reference '${ref}' looks incorrect, and it should be checked`,
                details: { reference: ref },
            }));
        } else if (!isValid) {
            const isNonCanonicalUuidUrn = ref.toLowerCase().startsWith('urn:uuid:') && REFERENCE_PATTERNS.urnGeneral.test(ref);
            const severity = isNonCanonicalUuidUrn ? 'warning' : 'error';
            logger.debug(
                '[ReferenceFormatValidator] Invalid reference format',
                sensitiveValueMetadata(ref),
            );
            issues.push(createValidationIssue({
                code: 'reference-invalid-format',
                severityOverride: severity,
                path: `${path}.reference`,
                resourceType,
                customMessage: `Invalid reference format: '${ref}'. Expected ResourceType/id, absolute URL, #containedId, or urn:uuid/oid.`,
                details: {
                    reference: ref,
                    testedPatterns: ['relative', 'absolute', 'contained', 'urnUuid', 'urnOid']
                }
            }));
        }

        if (isConditional) {
            const query = ref.slice(ref.indexOf('?') + 1);
            if (!isValidConditionalReferenceQuery(query)) {
                issues.push(createValidationIssue({
                    code: 'reference-conditional-query-invalid',
                    severityOverride: 'error',
                    path: `${path}.reference`,
                    resourceType,
                    customMessage: `The query part of the conditional reference is not a valid query string (${ref})`,
                    details: { reference: ref },
                }));
            }
        }

        // Additional validation: check if resource type is valid (for relative references)
        if (isRelative) {
            const match = ref.match(REFERENCE_PATTERNS.relative);
            if (match && match[1]) {
                const refResourceType = match[1];
                if (!KNOWN_FHIR_RESOURCE_TYPES.has(refResourceType)) {
                    logger.debug(`[ReferenceFormatValidator] Unknown resource type in reference: ${refResourceType}`);
                    issues.push(createValidationIssue({
                        code: 'reference-type-unknown',
                        path: `${path}.reference`,
                        resourceType,
                        customMessage: `Unknown resource type in reference: '${refResourceType}'`,
                        details: {
                            reference: ref,
                            referencedResourceType: refResourceType
                        }
                    }));
                }
            }
        }

        return issues;
    }

    /**
     * Validate all Reference elements in a resource
     */
    validateAllReferences(
        resource: unknown,
        path: string = ''
    ): ValidationIssue[] {
        const issues: ValidationIssue[] = [];
        const record = asRecord(resource);
        const resourceType = typeof record?.resourceType === 'string'
            ? record.resourceType
            : 'Unknown';

        this.traverseAndValidate(resource, path || resourceType, resourceType, issues, new WeakSet());

        return issues;
    }

    /**
     * Recursively traverse resource and validate reference fields
     */
    private traverseAndValidate(
        obj: unknown,
        path: string,
        resourceType: string,
        issues: ValidationIssue[],
        visited: WeakSet<object>,
    ): void {
        if (obj === null || typeof obj !== 'object') return;
        if (visited.has(obj)) return;
        visited.add(obj);

        if (Array.isArray(obj)) {
            obj.forEach((item, index) => {
                this.traverseAndValidate(item, `${path}[${index}]`, resourceType, issues, visited);
            });
            return;
        }

        const record = asRecord(obj);
        if (!record) return;
        if (typeof record.reference === 'string' && !isFhirExpression(record)) {
            issues.push(...this.validateReferenceString(record.reference, path, resourceType));
        }

        for (const key of Object.keys(record)) {
            if (key === 'resourceType' || key === 'id' || key === 'meta') {
                continue;
            }
            this.traverseAndValidate(record[key], `${path}.${key}`, resourceType, issues, visited);
        }
    }
}

const CONDITIONAL_PARAM_NAME = /^[A-Za-z_][A-Za-z0-9_.:-]*$/;

function isValidConditionalReferenceQuery(query: string): boolean {
    if (!query || query.includes('?')) return false;
    const pairs = query.split('&');
    for (const pair of pairs) {
        if (!pair) return false;
        const eqIndex = pair.indexOf('=');
        if (eqIndex <= 0) return false;
        if (!CONDITIONAL_PARAM_NAME.test(pair.slice(0, eqIndex))) return false;
    }
    return true;
}

// Bundle.entry.resource is the only FHIR element pair where an `entry` node
// carries a `resource` child, so this path shape reliably identifies
// references that belong to a resource inside a Bundle entry — including
// bundles nested via contained resources.
function isInsideBundleEntryResource(path: string): boolean {
    return /\.entry\[\d+\]\.resource\./.test(path);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown>
        : undefined;
}

function isFhirExpression(obj: Record<string, unknown>): boolean {
    if (typeof obj.reference !== 'string') return false;

    return typeof obj.language === 'string'
        || typeof obj.expression === 'string'
        || typeof obj.name === 'string'
        || typeof obj.description === 'string';
}
