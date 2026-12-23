
import type { ValidationIssue } from '@records-fhir/validation-types';
import { createValidationIssue } from '../issues/index.js';
import { KNOWN_FHIR_RESOURCE_TYPES } from '../reference/reference-resource-types.js';

/**
 * Paths where the FHIR spec explicitly allows relative URIs.
 * These use `uri` type in the SD but are not required to be absolute.
 */
const RELATIVE_URI_PATHS = new Set([
    'StructureDefinition.type', // Core definitions use type names/element paths such as Patient or Address.city
    'meta.source', // Meta.source is a uri and may be a relative source reference
    'coding.system', // Coding.system is validated terminologically; Java reports unknown systems rather than structural URI errors
    'expression.reference', // Expression.reference is a uri that commonly points at relative CQL artifacts
    'parameter.value[x]', // ValueSet.expansion.parameter.valueUri is a primitive uri and can be relative
    'request.url',   // Bundle.entry.request.url — relative request target
    'response.location', // Bundle.entry.response.location
    'item.definition', // Questionnaire(Response).item.definition carries ElementDefinition ids such as Patient.birthDate; Java accepts them
    'agent.policy', // AuditEvent.agent.policy is a plain uri; SAML/XACML policy ids are relative references Java accepts
    'content.path', // ArtifactAssessment.content.path holds element-path tokens such as 'status'; Java accepts them
    'component.path', // ArtifactAssessment.content.component recurses content, so nested paths end in component.path
]);

const RELATIVE_URI_EXACT_PATHS = new Set([
    'MessageDefinition.eventUri',
    'ValueSet.expansion.identifier',
    'ValueSet.expansion.parameter.valueUri',
    'ValueSet.expansion.contains.system',
    'TestScript.setup.action.operation.resource',
    'TestScript.setup.action.assert.resource',
    'TestScript.test.action.operation.resource',
    'TestScript.test.action.assert.resource',
    'TestScript.teardown.action.operation.resource',
    'TestReport.participant.uri',
    'TestReport.setup.action.operation.detail',
    'TestReport.setup.action.assert.detail',
    'TestReport.test.action.operation.detail',
    'TestReport.test.action.assert.detail',
    'TestReport.teardown.action.operation.detail',
    'TestReport.teardown.action.assert.detail',
]);

const RELATIVE_FHIR_TYPE_CODE_PATH_SUFFIXES = [
    '.definitionDataRequirement.type',
    '.dataRequirement.type',
    '.input.type',
    '.output.type',
    '.observationRequirement.type',
    '.observationResultRequirement.type',
    '.data.type',
    '.select.column.type',
];

const CANONICAL_REFERENCE_PATH_SUFFIXES = [
    '.activityDefinition',
    '.definitionCanonical',
    '.instantiatesCanonical',
    '.library',
    '.message',
    '.operationDefinition',
    '.profile',
    '.questionnaire',
    '.relatedArtifact.resource',
    '.targetProfile',
];

/**
 * Check if a path ends with a segment that allows relative URIs.
 * Uses the last two path segments (e.g. "request.url" from "Bundle.entry[0].request.url").
 */
function allowsRelativeUri(path: string): boolean {
    // Strip array indices for matching
    const stripped = path.replace(/\[\d+\]/g, '');
    if (RELATIVE_URI_EXACT_PATHS.has(stripped)) return true;
    if (isFhirTypeCodePath(stripped)) return true;
    if (isCodingSystemPath(stripped)) return true;
    if (isExtensionValueUriPath(stripped)) return true;

    const segments = stripped.split('.');
    if (segments.length >= 2) {
        const tail = segments.slice(-2).join('.');
        if (RELATIVE_URI_PATHS.has(tail)) return true;
    }
    return false;
}

function buildInvalidUriDetails(value: string, path: string): Record<string, unknown> {
    if (/\s/.test(value)) {
        const canonicalHint = isCanonicalReferencePath(path)
            ? ' Use a valid absolute canonical URL without spaces; encode literal spaces as %20 only when they are part of the canonical.'
            : '';
        return {
            value,
            fixHint: `Remove whitespace from the URI value.${canonicalHint}`,
        };
    }

    const canonicalReferenceDetails = buildCanonicalReferenceDetails(value, path);
    if (canonicalReferenceDetails) {
        return canonicalReferenceDetails;
    }

    const oidPattern = /^\d+(?:\.\d+)+$/;
    if (oidPattern.test(value)) {
        const suggestedUri = `urn:oid:${value}`;
        return {
            value,
            suggestedUri,
            fixHint: `Use '${suggestedUri}' for bare OID identifiers in FHIR URI fields.`,
        };
    }

    if (/^www\.[^\s]+$/.test(value)) {
        const suggestedUri = `https://${value}`;
        return {
            value,
            suggestedUri,
            fixHint: `Use an absolute URI with a scheme, for example '${suggestedUri}'.`,
        };
    }

    return {
        value,
        fixHint: `Use an absolute URI with a scheme such as 'https:', 'urn:', or 'urn:oid:'.`,
    };
}

function buildCanonicalReferenceDetails(value: string, path: string): Record<string, unknown> | null {
    if (!isCanonicalReferencePath(path)) return null;

    const relativeReferenceMatch = value.match(/^([A-Z][A-Za-z0-9]*)\/[^/\s]+(?:\/_history\/[^/\s]+)?$/);
    if (!relativeReferenceMatch) return null;

    const targetResourceType = relativeReferenceMatch[1];
    if (!KNOWN_FHIR_RESOURCE_TYPES.has(targetResourceType)) return null;

    return {
        value,
        expectedUriType: 'canonical URL',
        targetResourceType,
        fixHint: `Use the target ${targetResourceType}.url canonical, not the relative FHIR REST reference '${value}'.`,
    };
}

function isAbsoluteUri(value: string): boolean {
    return /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value);
}

function isValidOidUrn(value: string): boolean {
    if (!/^urn:oid:/i.test(value)) return true;

    const oid = value.split('#')[0].split('|')[0].slice('urn:oid:'.length);
    const arcs = oid.split('.');
    if (arcs.length < 2 || arcs.some(arc => !/^(?:0|[1-9][0-9]*)$/.test(arc))) {
        return false;
    }

    const firstArc = Number(arcs[0]);
    const secondArc = Number(arcs[1]);
    if (!Number.isSafeInteger(firstArc) || firstArc < 0 || firstArc > 2) return false;
    if (!Number.isSafeInteger(secondArc)) return false;
    if (firstArc < 2 && secondArc > 39) return false;
    // Same heuristic as the reference validator: an OID this short (such as
    // 1.1 or 2.16) is a registration-authority root, never a namespace for
    // codes or identifiers — except below the 1.3 (ISO identified-organization) arc.
    return oid.lastIndexOf('.') >= 4 || oid.startsWith('1.3');
}

const LOWERCASE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The identifier of a `urn:uuid:` value that is no lowercase UUID; a fragment or canonical version is not part of it. */
function invalidUuidOfUrn(value: string): string | null {
    if (!/^urn:uuid:/i.test(value)) return null;
    const uuid = value.split('#')[0].split('|')[0].slice('urn:uuid:'.length);
    return LOWERCASE_UUID.test(uuid) ? null : uuid;
}

function isReferenceTypePath(path: string): boolean {
    const stripped = path.replace(/\[\d+\]/g, '');
    if (isFhirTypeCodePath(stripped)) return false;
    return stripped.endsWith('.type') && !stripped.endsWith('StructureDefinition.type');
}

function isFhirTypeCodePath(strippedPath: string): boolean {
    return RELATIVE_FHIR_TYPE_CODE_PATH_SUFFIXES.some(suffix => strippedPath.endsWith(suffix));
}

function isCodingSystemPath(strippedPath: string): boolean {
    if (!strippedPath.endsWith('.system')) return false;

    const segments = strippedPath.split('.');
    const parent = segments[segments.length - 2];
    return parent === 'coding' ||
        parent === 'code' ||
        parent.endsWith('Coding') ||
        // Meta.tag and Meta.security are arrays of Coding, but their element
        // names do not contain "coding". Coding.system is a FHIR `uri`, so a
        // relative URI is syntactically valid; terminology checks can still
        // report that the system cannot be resolved.
        parent === 'tag' ||
        parent === 'security';
}

/**
 * Extension.value[x] of type `uri` is a plain RFC 3986 URI reference, which
 * may be relative (e.g. PDex mTLS endpoint `standard` values). The Java
 * validator restricts its absolute-URI rule to canonical/system-like slots,
 * so flagging relative extension values would diverge from it. Canonical
 * extension values (`valueCanonical`) keep the absolute requirement.
 */
function isExtensionValueUriPath(strippedPath: string): boolean {
    const debracketed = strippedPath.replace(/\[url=(?:'[^']*'|"[^"]*")\]/g, '');
    return /(?:^|\.)(?:extension|modifierExtension)\.(?:valueUri|value\[x\])$/.test(debracketed);
}

function isCanonicalReferencePath(path: string): boolean {
    const stripped = path.replace(/\[\d+\]/g, '');
    return CANONICAL_REFERENCE_PATH_SUFFIXES.some(suffix => stripped.endsWith(suffix));
}

function validateReferenceTypeUri(value: string, path: string, resourceType: string): ValidationIssue | null {
    if (KNOWN_FHIR_RESOURCE_TYPES.has(value) || isAbsoluteUri(value)) {
        return null;
    }

    return createValidationIssue({
        code: 'reference-type-unknown',
        path,
        resourceType,
        aspectOverride: 'reference',
        severityOverride: 'warning',
        customMessage: `Unknown Reference.type value: '${value}'. Use a FHIR resource type such as 'Patient' or an absolute logical model URL.`,
        details: {
            value,
            referencedResourceType: value,
            fixHint: `Use a known FHIR resource type such as 'Patient', or an absolute logical model URL.`,
        },
    });
}

/**
 * A `uri` may be relative. The reference validator insists on an absolute one
 * for a canonical, for the url that defines a canonical resource (a contained
 * one included) and for Identifier.system; Coding.system and Extension.url
 * have rules of their own.
 */
function requiresAbsoluteUri(path: string, primitiveType: 'uri' | 'url' | 'canonical'): boolean {
    if (primitiveType === 'canonical' || isCanonicalReferencePath(path) || /\.valueCanonical$/.test(path)) return true;
    const stripped = path.replace(/\/\*[^*]*\*\//g, '').replace(/\[\d+\]/g, '');
    if (/identifier\.system$/i.test(stripped)) return true;
    const definingUrl = /^([A-Z][A-Za-z]+)\.url$/.exec(stripped);
    // Contract.url is the one resource-level url that defines nothing.
    return definingUrl ? definingUrl[1] !== 'Contract' : /\.(?:contained|resource)\.url$/.test(stripped);
}

/**
 * Validates URI-shaped primitive values: OID and UUID URNs, whitespace, and
 * absoluteness where the reference validator requires it.
 */
export function validateUriFormat(
    value: string,
    path: string,
    resourceType: string,
    profileUrl?: string,
    primitiveType: 'uri' | 'url' | 'canonical' = 'uri',
): ValidationIssue | null {
    if (!value || typeof value !== 'string') return null;
    if (primitiveType === 'canonical' && value.endsWith('|')) {
        return createValidationIssue({
            code: 'business-rule-canonical-trailing-pipe',
            path,
            resourceType,
            profile: profileUrl,
            severityOverride: 'error',
            customMessage: `The canonical URL cannot end in '|'`,
            details: { value, expectedUriType: 'canonical URL', fixHint: `Remove the trailing '|' or append a version string.` },
        });
    }

    // A URI with the urn:oid scheme is absolute, but it still has to contain
    // a syntactically valid object identifier. Apply this before path-specific
    // relative-URI allowances so invalid OIDs in Coding.system are not hidden.
    if (!isValidOidUrn(value)) {
        return createValidationIssue({
            code: 'structural-invalid-uri',
            path,
            resourceType,
            profile: profileUrl,
            severityOverride: 'error',
            customMessage: `OID URI '${value}' is not syntactically valid`,
            details: {
                value,
                expectedUriType: 'OID URN',
                fixHint: 'Use urn:oid followed by at least two numeric arcs without leading zeroes.',
            },
        });
    }

    // Likewise a urn:uuid, in every uri slot including Bundle.entry.fullUrl.
    const invalidUuid = invalidUuidOfUrn(value);
    if (invalidUuid !== null) {
        return createValidationIssue({
            code: 'structural-invalid-uri',
            path,
            resourceType,
            profile: profileUrl,
            severityOverride: 'error',
            customMessage: `UUIDs must be valid and lowercase (${invalidUuid})`,
            details: {
                value,
                expectedUriType: 'UUID URN',
                fixHint: 'Use urn:uuid followed by a lowercase RFC 4122 UUID such as c757873d-ec9a-4326-a141-556f43239520.',
            },
        });
    }

    // FHIR uri/url/canonical (\S*) forbid whitespace in every position, including relative URIs and fragments.
    if (/\s/.test(value)) {
        return createValidationIssue({
            code: 'structural-invalid-uri', path, resourceType, profile: profileUrl, severityOverride: 'error',
            customMessage: `URI '${value}' contains whitespace and is not a valid URI`,
            details: buildInvalidUriDetails(value, path),
        });
    }

    // Some FHIR uri fields explicitly allow relative URIs; #id fragments refer to contained resources.
    if (allowsRelativeUri(path) || value.startsWith('#')) return null;

    // Reference.type uses relative resource type names (e.g. "Patient").
    if (isReferenceTypePath(path)) return validateReferenceTypeUri(value, path, resourceType);

    // Bundle.entry.fullUrl and Bundle.link.url are validated by BundleValidator.
    if (path.includes('.fullUrl') || path.includes('Bundle.link')) return null;

    if (!isAbsoluteUri(value) && requiresAbsoluteUri(path, primitiveType)) {
        return createValidationIssue({
            code: 'structural-invalid-uri',
            path,
            resourceType,
            profile: profileUrl,
            severityOverride: 'error',
            customMessage: `URI '${value}' is not a valid absolute URI`,
            details: buildInvalidUriDetails(value, path)
        });
    }

    return null;
}
