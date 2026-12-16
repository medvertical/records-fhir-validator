/**
 * Structural Validation Codes
 * 
 * Codes for structural validation (JSON, cardinality, types).
 */

import type { ValidationCodeMetadata } from './validation-code-types.js';

export const StructuralCodes = {
    'structural-required-element-missing': {
        aspect: 'structural',
        severity: 'error',
        description: 'Required element is missing',
    },
    'structural-resource-type-mismatch': {
        aspect: 'structural',
        severity: 'error',
        description: 'Resource type does not match',
    },
    'structural-missing-resource-type': {
        aspect: 'structural',
        severity: 'error',
        description: 'Resource is missing resourceType',
    },
    'structural-invalid-json': {
        aspect: 'structural',
        severity: 'error',
        description: 'Invalid JSON',
    },
    'structural-invalid-format': {
        aspect: 'structural',
        severity: 'error',
        description: 'Primitive value format is invalid',
    },
    'structural-example-url': {
        aspect: 'structural',
        severity: 'error',
        description: 'Instance data points at an example URL (example.org, acme.com)',
    },
    'structural-url-unresolved': {
        aspect: 'structural',
        severity: 'error',
        description: 'A URL in the http://hl7.org/fhir namespace names no definition',
    },
    'structural-invalid-base64-format': {
        aspect: 'structural',
        severity: 'error',
        description: 'base64Binary value format is invalid',
    },
    'structural-base64-whitespace': {
        aspect: 'structural',
        severity: 'warning',
        description: 'base64Binary value contains whitespace (an error from R5)',
    },
    'structural-cardinality-violation': {
        aspect: 'structural',
        severity: 'error',
        description: 'Element cardinality violated',
    },
    'structural-cardinality-min': {
        aspect: 'structural',
        severity: 'error',
        description: 'Element count below minimum',
    },
    'structural-cardinality-max': {
        aspect: 'structural',
        severity: 'error',
        description: 'Element count exceeds maximum',
    },
    'structural-type-mismatch': {
        aspect: 'structural',
        severity: 'error',
        description: 'Element type does not match',
    },
    'structural-primitive-type-mismatch': {
        aspect: 'structural',
        severity: 'error',
        description: 'Primitive element type does not match',
    },
    'structural-attachment-size-mismatch': {
        aspect: 'structural',
        severity: 'error',
        description: 'Attachment.size does not match the decoded Attachment.data byte length',
    },
    'structural-attachment-hash-mismatch': {
        aspect: 'structural',
        severity: 'error',
        description: 'Attachment.hash does not match the SHA-1 digest of Attachment.data',
    },
    'attachment-att1-violation': {
        aspect: 'structural',
        severity: 'error',
        description: 'Attachment has data but no contentType (invariant att-1)',
    },
    'identifier-uri-value-not-absolute': {
        aspect: 'structural',
        severity: 'error',
        description: "Identifier in the urn:ietf:rfc:3986 system has a value that is not a full URI",
    },
    'attachment-no-content': {
        aspect: 'structural',
        severity: 'warning',
        description: 'Attachment has neither data nor url, and no contentType or language',
    },
    'string-whitespace-padding': {
        aspect: 'structural',
        severity: 'warning',
        description: 'String value starts or ends with whitespace',
    },
    'string-whitespace-only': {
        aspect: 'structural',
        severity: 'warning',
        description: 'Primitive value consists only of whitespace',
    },
    'decimal-value-out-of-range': {
        aspect: 'structural',
        severity: 'warning',
        description: 'Decimal value is outside the range of commonly supported decimals',
    },
    'language-code-invalid': {
        aspect: 'structural',
        severity: 'warning',
        description: 'Resource.language is not a valid BCP-47 tag of IANA-registered subtags',
    },
    'string-illegal-xml-chars': {
        aspect: 'structural',
        severity: 'warning',
        description: 'String value contains control characters that are illegal in the XML version of FHIR',
    },
    'markdown-embedded-html': {
        aspect: 'structural',
        severity: 'warning',
        description: 'Markdown value contains unescaped content that appears to be an embedded HTML tag',
    },
    'structural-validation-error': {
        aspect: 'structural',
        severity: 'warning',
        description: 'Structural validation failed',
    },
    'structural-xml-text-not-allowed': {
        aspect: 'structural',
        severity: 'error',
        description: 'Text present where the element allows none',
    },
    'structural-xml-attribute-undefined': {
        aspect: 'structural',
        severity: 'error',
        description: 'Undefined attribute on element',
    },
    'structural-xml-attribute-empty': {
        aspect: 'structural',
        severity: 'error',
        description: 'Attribute written with an empty value',
    },
    'structural-xml-element-empty': {
        aspect: 'structural',
        severity: 'error',
        description: 'Element must have some content',
    },
    'structural-xml-element-out-of-order': {
        aspect: 'structural',
        severity: 'error',
        description: 'FHIR XML element appears out of schema order',
    },
    'structural-hapi-error': {
        aspect: 'structural',
        severity: 'error',
        description: 'HAPI structural validation error',
    },
    'structural-unknown-element': {
        aspect: 'structural',
        severity: 'error',
        description: 'Unknown element in resource',
    },
    'structural-contained-not-referenced': {
        aspect: 'structural',
        severity: 'error',
        description: 'Contained resource is not referenced from the containing resource and does not refer to it (dom-3)',
    },
    'structural-contained-id-missing': {
        aspect: 'structural',
        severity: 'error',
        description: 'Contained resource is missing its required id',
    },
    'bundle-link-relation-duplicate': {
        aspect: 'structural',
        severity: 'error',
        description: 'Bundle.link relation type occurs more than once',
    },
    'bundle-link-relation-prohibited': {
        aspect: 'structural',
        severity: 'error',
        description: 'Bundle.link uses a paging relation in a bundle type that is not paged',
    },
    'bundle-stylesheet-not-found': {
        aspect: 'structural',
        severity: 'error',
        description: 'Document Bundle stylesheet link could not be resolved to an entry in the bundle',
    },
    'bundle-stylesheet-external': {
        aspect: 'structural',
        severity: 'warning',
        description: 'Document Bundle references an external stylesheet other than https://hl7.org/fhir/fhir.css',
    },
    'bundle-stylesheet-insecure': {
        aspect: 'structural',
        severity: 'warning',
        description: 'Document Bundle references an insecure (non-HTTPS) external stylesheet',
    },
    'questionnaire-reference-not-resolved': {
        aspect: 'structural',
        severity: 'warning',
        description: 'QuestionnaireResponse.questionnaire could not be resolved',
    },

    // Narrative (text.div) XHTML validation
    'narrative-textlink-target-unverified': {
        aspect: 'structural',
        severity: 'information',
        description: 'A textLink data target cannot be checked with the available resource context',
    },
    'narrative-textlink-target-multiple': {
        aspect: 'structural',
        severity: 'error',
        description: 'A textLink data target matches more than one element or resource',
    },
    'narrative-textlink-selector-invalid': {
        aspect: 'structural',
        severity: 'error',
        description: 'A textLink FHIRPath selector is invalid for the resolved target resource type',
    },
    'narrative-malformed-xhtml': {
        aspect: 'structural',
        severity: 'error',
        description: 'Narrative text.div is not well-formed XHTML (includes DOCTYPE/ENTITY XXE protection)',
    },
    'narrative-invalid-entity': {
        aspect: 'structural',
        severity: 'error',
        description: 'Narrative XHTML uses an HTML named entity that XML without the XHTML DTD does not define',
    },
    'narrative-invalid-root': {
        aspect: 'structural',
        severity: 'error',
        description: 'Narrative text.div must be <div xmlns="http://www.w3.org/1999/xhtml">',
    },
    'narrative-missing-div': {
        aspect: 'structural',
        severity: 'error',
        description: 'Narrative text is missing required div element',
    },
    'narrative-invalid-status': {
        aspect: 'structural',
        severity: 'error',
        description: 'Narrative.status is not a valid code',
    },
    'narrative-forbidden-content': {
        aspect: 'structural',
        severity: 'error',
        description: 'Narrative contains forbidden content (scripts, forms, etc.)',
    },
    'narrative-invalid-element': {
        aspect: 'structural',
        severity: 'error',
        description: 'Narrative contains a disallowed XHTML element',
    },
    'narrative-invalid-attribute': {
        aspect: 'structural',
        severity: 'error',
        description: 'Narrative contains a disallowed XHTML attribute',
    },
    'structural-internal-uri-unresolved': {
        aspect: 'structural',
        severity: 'warning',
        description: 'A uri pointing into the resource (#id) names no element or narrative anchor of it',
    },
    'measure-groups-missing': {
        aspect: 'structural',
        severity: 'warning',
        description: 'A Measure has no group',
    },
    'measure-group-code-missing': {
        aspect: 'structural',
        severity: 'warning',
        description: 'One of several Measure groups has no code',
    },
    'measure-group-population-missing': {
        aspect: 'structural',
        severity: 'warning',
        description: 'A Measure group has no population',
    },
    'measure-population-code-missing': {
        aspect: 'structural',
        severity: 'warning',
        description: 'One of several populations of a Measure group has no code',
    },
    'measure-stratifier-code-missing': {
        aspect: 'structural',
        severity: 'warning',
        description: 'One of several stratifiers of a Measure group has no code',
    },
    'measure-criteria-cql-library-missing': {
        aspect: 'structural',
        severity: 'error',
        description: 'A Measure with CQL criteria names no Library',
    },
    'measure-criteria-cql-namespace-not-found': {
        aspect: 'structural',
        severity: 'error',
        description: 'A Measure CQL expression names a Library namespace that does not match any declared Library',
    },
    'measure-criteria-cql-function-not-found': {
        aspect: 'structural',
        severity: 'error',
        description: 'A Measure CQL expression names a definition or function absent from the compiled Library ELM',
    },
    'narrative-url-invalid': {
        aspect: 'structural',
        severity: 'error',
        description: 'A narrative link or image URL is empty or contains characters no URL may hold',
    },
    'narrative-duplicate-ids': {
        aspect: 'structural',
        severity: 'warning',
        description: 'Narrative XHTML uses the same node id or anchor name more than once',
    },

    // Generic / Fallback
    'validation-error': {
        aspect: 'structural',
        severity: 'warning',
        description: 'General validation error',
    },
} as const satisfies Record<string, ValidationCodeMetadata>;

export type StructuralCode = keyof typeof StructuralCodes;
