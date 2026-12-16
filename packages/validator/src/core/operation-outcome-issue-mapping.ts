/**
 * HL7 OperationOutcome issue-type mapping.
 *
 * Keeps Records issue-code to HL7 issue-type parity rules out of the
 * OperationOutcome boundary converter. Mapping order matters: first prefix
 * match wins, so preserve more-specific prefixes before generic families.
 */

import {
  TERMINOLOGY_PREFIX_TO_HL7_ISSUE_TYPE,
  TX_RESOURCE_PREFIX_TO_HL7_ISSUE_TYPE,
} from './operation-outcome-issue-mapping-terminology.js';
import { QUESTIONNAIRE_PREFIX_TO_HL7_ISSUE_TYPE } from './operation-outcome-issue-mapping-questionnaire.js';
import { RESOURCE_PREFIX_TO_HL7_ISSUE_TYPE } from './operation-outcome-issue-mapping-resources.js';
import { HL7_ISSUE_TYPES, type Hl7IssueType } from './operation-outcome-issue-types.js';

export { normalizeToHl7Severity } from './operation-outcome-severity.js';

/**
 * Prefix-based mapping: Records code prefix → HL7 issue-type.
 * Checked in order — first match wins. More specific prefixes go first.
 */
const PREFIX_TO_HL7_ISSUE_TYPE: Array<[string, Hl7IssueType]> = [
  // Structural
  ['structural-required-element', 'structure'],
  ['structural-missing-resource-type', 'structure'],
  ['structural-resource-type-mismatch', 'value'],
  ['structural-invalid-json', 'structure'],
  ['structural-cardinality', 'structure'],
  // JSON representation errors are invalid instance values rather than
  // profile cardinality failures (for example, an object supplied where a
  // repeating element requires an array).
  ['structural-validation-error', 'invalid'],
  ['structural-primitive-type-mismatch', 'invalid'],
  ['structural-primitive-array-alignment', 'invalid'],
  ['structural-resource-id-extension', 'business-rule'],
  // Java emits `structure` when a profile-allowed type does not match
  // the actual type ("found type string, expected Quantity"), see
  // bb-obs-value-is-not-quantity baseline.
  ['structural-type-mismatch', 'structure'],
  ['structural-unknown-element', 'structure'],
  ['structural-xml-element-out-of-order', 'invalid'],
  ['structural-xml-element-empty', 'invalid'],
  // Java reports primitive date/dateTime/time/base64 format violations as
  // `invalid` while structural type mismatches remain `structure`.
  ['structural-invalid-format', 'invalid'],
  ['structural-invalid-id', 'invalid'],
  // Empty arrays, objects and primitive values.
  ['structural-empty', 'invalid'],
  ['structural-invalid-uri', 'invalid'],
  ['structural-example-url', 'invalid'],
  ['structural-url-unresolved', 'invalid'],
  ['contained-unresolved-canonical', 'invalid'],
  // Java classifies malformed Attachment.data as a structural base64 error,
  // while other primitive lexical format failures remain `invalid`.
  ['structural-invalid-base64-format', 'structure'],
  ['structural-base64-whitespace', 'invalid'],
  ['structural-bundle-fullurl-duplicate', 'business-rule'],
  ['structural-bundle-fullurl-', 'invalid'],
  // Java emits `structure` for Attachment size/data byte length mismatches,
  // see attachment-with-wrong-size baseline.
  ['structural-attachment-size-', 'structure'],
  // Orphan primitive-extension sidecar (`_value: {...}` without `value`).
  // Java emits `invalid` — "The property 'X' is invalid".
  ['structural-orphan-primitive-extension', 'invalid'],
  // Resource-wide element-id uniqueness violation — Java emits these
  // as `business-rule` (see mni-patientOverview-bundle-example1b
  // baseline: "Duplicate id value '1a'", "Duplicate id value '2'").
  ['structural-duplicate-element-id', 'business-rule'],
  // Unreferenced contained resource (dom-3) — Java emits `invalid`.
  ['structural-contained-not-referenced', 'invalid'],
  // Contained resource without an id — Java emits `invalid` ("Resource
  // requires an id, but none is present").
  ['structural-contained-id-missing', 'invalid'],
  // A `#id` uri with no matching target — Java emits `invalid`.
  ['structural-internal-uri-unresolved', 'invalid'],
  ['structural-additional-resource-definition-invalid', 'invalid'],
  ['structural-', 'structure'],

  // Profile
  ['constraint-violation-', 'invariant'],
  ['profile-constraint-violation', 'invariant'],
  ['profile-min-value-duration-violation', 'invalid'],
  ['profile-max-value-duration-violation', 'invalid'],
  ['profile-min-value-violation', 'invalid'],
  ['profile-max-value-violation', 'invalid'],
  ['profile-min-length-violation', 'invalid'],
  ['profile-attachment-max-size', 'structure'],
  ['profile-slice-fixed-value-mismatch', 'invalid'],
  ['profile-slice-ambiguous-match', 'invalid'],
  ['profile-slice-pattern-mismatch', 'value'],
  ['profile-slice-', 'structure'],
  ['profile-type-profile-choice-unmatched', 'structure'],
  ['profile-type-profile-choice-multiple', 'structure'],
  ['profile-type-profile-not-found', 'structure'],
  // Java emits `structure` for unresolvable extension URLs (R4.uuid-extension-base)
  // and `invalid` for non-absolute extension URLs (R4.patient-extension-bad-base).
  ['profile-extension-not-found', 'structure'],
  ['profile-extension-url-not-absolute', 'invalid'],
  ['profile-extension-url-missing', 'structure'],
  // Versioned extension URL and fixed-URL mismatch match Java's invalid / value codes.
  ['profile-extension-url-version', 'invalid'],
  ['profile-extension-url-fixed-mismatch', 'value'],
  // Java emits `structure` for extension value-type, context, and modifier mismatches.
  ['profile-extension-wrong-value-type', 'structure'],
  ['profile-extension-context-wrong', 'structure'],
  ['profile-extension-modifier-mismatch', 'structure'],
  ['profile-extension-definition-unavailable', 'not-found'],
  ['profile-extension-subextension-invalid', 'invalid'],
  ['profile-extension-', 'extension'],
  ['profile-slicing-', 'structure'],
  ['profile-mustsupport-', 'structure'],
  ['profile-not-resolved', 'structure'],
  ['profile-canonical-alias', 'structure'],
  ['profile-not-found', 'structure'],
  ['profile-download', 'transient'],
  ['profile-load-error', 'transient'],
  ['profile-', 'invalid'],

  ...TERMINOLOGY_PREFIX_TO_HL7_ISSUE_TYPE,

  // Reference
  ['reference-empty', 'structure'],
  ['reference-without-display', 'structure'],
  ['reference-invalid-', 'value'],
  ['reference-path-prefixed', 'value'],
  ['reference-type-mismatch', 'value'],
  ['reference-type-unknown', 'value'],
  ['reference-aggregation-invalid', 'structure'],
  ['reference-target-', 'structure'],
  ['reference-contained-unresolved', 'structure'],
  ['reference-parameters-unresolved', 'structure'],
  ['reference-ref1-invariant', 'invariant'],
  ['reference-contained-not-found', 'not-found'],
  ['reference-contained-', 'value'],
  ['reference-not-found', 'not-found'],
  ['reference-circular', 'invalid'],
  ['reference-unresolved', 'not-found'],
  ['reference-recursive-timeout', 'timeout'],
  ['reference-bundle-unresolved', 'invalid'],
  ['reference-bundle-', 'structure'],
  ['reference-syntax-suspicious', 'structure'],
  ['reference-', 'invalid'],

  // Metadata
  ['metadata-missing-', 'structure'],
  ['metadata-invalid-', 'value'],
  ['metadata-profile-', 'value'],
  ['metadata-version-id-', 'value'],
  ['metadata-last-updated-', 'value'],
  ['metadata-tag-', 'value'],
  ['metadata-security-', 'value'],
  ['metadata-source-', 'value'],
  ['metadata-chronological-', 'business-rule'],
  ['metadata-', 'value'],

  // Business rules
  ['business-invalid-period-end', 'invariant'],
  ['business-rule-', 'business-rule'],
  ['business-', 'business-rule'],

  // StructureDefinition compliesWith — Java emits these as `invalid`
  // (see R5.cw-card-* / cw-binding-* / cw-constraint-* baselines).
  ['sd-complies-with-', 'invalid'],
  // Pattern-as-instance type constraints (ident-1 etc.) — Java emits
  // these as `invariant` (see R5.cw-slice-adds-base baseline).
  ['sd-pattern-coding-missing-code', 'value'],
  ['sd-pattern-', 'invariant'],

  // Bundle-type semantics (bdl-11 document first-entry, bdl-12 message
  // first-entry, searchset/history/transaction constraints, …). These
  // are normative SHALL rules from the R4 Bundle StructureDefinition
  // that Records enforces via `bundle-validator.ts` rather than via
  // the generic FHIRPath executor, so they get their own family.
  // SearchSet rules: Java emits these as `invalid` (the generic Bundle
  // OperationOutcome category) rather than `business-rule`, so map them
  // explicitly before the catch-all `bundle-` prefix below.
  ['bundle-searchset-missing-self-link', 'invalid'],
  ['bundle-searchset-missing-search-mode', 'invalid'],
  ['bundle-searchset-entry-missing-id', 'invalid'],
  ['bundle-searchset-outcome-wrong-type', 'invalid'],
  ['bundle-searchset-entry-wrong-type', 'invalid'],
  // Java emits `invalid` for the cross-entry / fullUrl family of bundle
  // diagnostics — the catch-all `bundle-` → business-rule fallback below
  // only matches the bdl-11 / bdl-12 SHALLs which Java categorises as
  // business-rule. List specific overrides explicitly.
  ['bundle-cross-entry-reference-missing', 'invalid'],
  // type+id match shadowed by fullUrl rules — Java emits this as
  // `structure` (see ref-policy-default-r4 baseline).
  ['bundle-cross-entry-fullurl-mismatch', 'structure'],
  ['bundle-entry-fullurl-id-mismatch', 'invalid'],
  // Java emits "Bundle entry missing fullUrl" as `required` (the entry
  // SHALL have a fullUrl in document/message/transaction/batch bundles
  // — see bundle-ea-testcase baseline).
  ['bundle-entry-missing-fullurl', 'required'],
  ['bundle-duplicate-entry', 'invalid'],
  // Repeated Bundle.link relation — Java emits `invalid` ("The link
  // relationship type … can only occur once").
  ['bundle-link-relation-duplicate', 'invalid'],
  // Paging relation in a bundle type that is not paged — Java emits `invalid`
  // ("The link relationship type … used in search sets is prohibited in this
  // context").
  ['bundle-link-relation-prohibited', 'invalid'],
  ['bundle-stylesheet-not-found', 'not-found'],
  // Reachability orphan diagnostic — Java emits these as `informational`
  // even though the severity is error.
  ['bundle-entry-not-reachable', 'informational'],
  ['bundle-entry-reverse-link', 'invalid'],
  ['bundle-narrative-link-target-not-found', 'not-found'],
  ['bundle-narrative-link-target-ambiguous', 'invalid'],
  // Bundle alternative profile matching (Bundle.entry.resource multiple type.profile choices)
  ['bundle-entry-no-profile-match', 'invalid'],
  ['bundle-entry-profile-choice-unmatched', 'structure'],
  ['bundle-', 'business-rule'],

  // Invariant (FHIRPath constraints; BestPracticeValidator and ConstraintViolationIssue emit bare 'dom-6')
  ['dom-6', 'invariant'],
  ['invariant-', 'invariant'],

  // Terminology resource business rules (CodeSystem/ValueSet canonical URLs,
  // caseSensitive, concept definitions, compose.include validation)
  ['capabilitystatement-searchparam-type-mismatch', 'invalid'],
  ['opdef-param-profile-mismatch', 'unknown'],
  ['opdef-param-min-mismatch', 'unknown'],
  ['opdef-param-max-mismatch', 'unknown'],
  ['opdef-param-', 'invalid'],
  ['measure-report-cohort-missing-score', 'required'],
  ...TX_RESOURCE_PREFIX_TO_HL7_ISSUE_TYPE,

  // Narrative / XHTML
  ['narrative-xxe-detected', 'structure'],
  ['narrative-malformed-xhtml', 'structure'],
  ['narrative-missing-xhtml-namespace', 'structure'],
  ['narrative-missing-xmllang', 'business-rule'],
  ['narrative-missing-htmllang', 'business-rule'],
  ['narrative-missing-lang', 'business-rule'],
  ['narrative-lang-mismatch', 'business-rule'],
  ['narrative-duplicate-ids', 'business-rule'],
  ['narrative-url-invalid', 'invalid'],
  ['narrative-invalid-nesting', 'structure'],
  ['narrative-mixed-language-sections', 'business-rule'],
  ['narrative-language-section', 'business-rule'],
  ['narrative-source-class-missing', 'business-rule'],
  // textLink diagnostics: Java emits each at its own category (ips-link baseline).
  ['narrative-textlink-htmlid-not-found', 'structure'],
  ['narrative-textlink-target-not-found', 'not-found'],
  ['narrative-textlink-target-multiple', 'invalid'],
  ['narrative-textlink-selector-invalid', 'invalid'],
  ['narrative-textlink-uri-no-target', 'invalid'],
  // Companion `txt-1` invariant emitted alongside specific
  // disallowed-element/attribute diagnostics — Java emits this as
  // `invariant` (see ips-htmlrefs-* baselines).
  ['narrative-txt1-violation', 'invariant'],
  // `txt-2` (non-whitespace narrative content) is likewise an invariant
  // failure in the Java reference validator.
  ['narrative-txt2-violation', 'invariant'],
  ['narrative-missing-div', 'structure'],
  ['narrative-', 'invalid'],

  // Year-plausibility lint on date/dateTime/instant primitives — Java
  // emits Type_Specific_Checks_DT_DateTime_Reasonable as `invalid`.
  ['date-year-implausible', 'invalid'],

  // Decimal magnitude lint — Java emits
  // Type_Specific_Checks_DT_Decimal_Range as `value` (see obs-decimal
  // baseline).
  ['decimal-value-out-of-range', 'value'],

  // Resource.language BCP-47/IANA-registry lint — Java surfaces an invalid
  // tag through the displayLanguage plumbing as a `processing` error, but the
  // substance is an invalid coded value.
  ['language-code-invalid', 'code-invalid'],
  // Java reports a non-URI urn:ietf:rfc:3986 identifier value as `code-invalid`.
  ['identifier-uri-value-not-absolute', 'code-invalid'],

  // String & markdown lexical lints — Java emits these as `invalid`
  // (params-ws, unicode-control-chars-json, bad-markdown baselines).
  ['string-whitespace-padding', 'invalid'],
  ['string-whitespace-only', 'invalid'],
  ['string-illegal-xml-chars', 'invalid'],
  ['markdown-embedded-html', 'invalid'],

  // Canonical resource name-as-identifier invariants (mea-0, cnl-0, …)
  ['canonical-resource-invariant-', 'invariant'],

  // StructureDefinition business rules
  ['sd-sdf-20-root-slicing', 'invariant'],
  ['sd-root-slicing-invalid', 'invalid'],
  ['sd-eld-13-duplicate-type-code', 'invariant'],
  ['sd-eld-19-element-name', 'invariant'],
  ['sd-eld-20-element-name', 'invariant'],
  ['sd-slicing-discriminator-missing-', 'structure'],
  ['sd-slicing-discriminator-invalid-type', 'code-invalid'],
  ['sd-slicing-discriminator-pattern-deprecated', 'business-rule'],
  ['sd-type-profile-incompatible', 'exception'],
  ['sd-extension-url-mismatch', 'invalid'],
  ['sd-extension-fixed-url-override', 'value'],
  ['sd-context-invalid-element', 'invalid'],
  ['sd-snapshot-error-', 'exception'],
  ['sd-differential-unmatched-element', 'value'],
  ['sd-canonical-target-not-canonical', 'exception'],
  ['sd-content-reference-profile-not-found', 'not-found'],
  ['sd-content-reference-profile-invalid', 'invalid'],
  ['sd-range-', 'business-rule'],
  ['sd-slice-cardinality-', 'business-rule'],
  ['sd-slice-child-cardinality', 'business-rule'],
  ['sd-binding-non-bindable-', 'business-rule'],
  ['sd-slice-must-support', 'invalid'],
  ['sd-base-circular', 'not-found'],
  ['sd-profile-meaning-when-missing', 'not-found'],
  ['sd-root-property-', 'invalid'],
  ['sd-concrete-parent-unknown-child', 'invalid'],
  ['sd-constraint-key-conflict', 'invalid'],
  ['sd-constraint-source-invalid', 'invalid'],
  ['sd-constraint-impose-source-not-found', 'not-found'],
  ['sd-constraint-impose-source-mismatch', 'invalid'],

  ['string-security-html', 'invalid'],
  ['harness-informational', 'informational'],
  ['harness-exception', 'exception'],
  ...QUESTIONNAIRE_PREFIX_TO_HL7_ISSUE_TYPE,
  ...RESOURCE_PREFIX_TO_HL7_ISSUE_TYPE,
];

export const HL7_ISSUE_TYPE_SYSTEM = 'http://hl7.org/fhir/issue-type';
export const RECORDS_CODE_SYSTEM = 'https://records.medvertical.com/fhir/issue-code';

export function mapToHl7IssueType(code: string | undefined): Hl7IssueType {
  if (!code) return 'processing';

  if (HL7_ISSUE_TYPES.has(code)) {
    return code as Hl7IssueType;
  }

  for (const [prefix, hl7Code] of PREFIX_TO_HL7_ISSUE_TYPE) {
    if (code.startsWith(prefix)) {
      return hl7Code;
    }
  }
  if (/^[a-z]{2,4}-\d+[a-z]?-violation$/.test(code)) return 'invariant';

  // Fallback based on common patterns
  if (code.includes('error') || code.includes('invalid')) return 'invalid';
  if (code.includes('missing') || code.includes('required')) return 'structure';
  if (code.includes('not-found')) return 'not-found';
  if (code.includes('timeout')) return 'timeout';

  return 'processing';
}
