/**
 * HL7 OperationOutcome issue-type mapping.
 *
 * Keeps Records issue-code to HL7 issue-type parity rules out of the
 * OperationOutcome boundary converter. Mapping order matters: first prefix
 * match wins, so preserve more-specific prefixes before generic families.
 */

import { TERMINOLOGY_PREFIX_TO_HL7_ISSUE_TYPE } from './operation-outcome-issue-mapping-terminology.js';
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
  ['structural-', 'structure'],

  // Profile
  ['constraint-violation-', 'invariant'],
  ['profile-constraint-violation', 'invariant'],
  ['profile-min-value-duration-violation', 'processing'],
  ['profile-max-value-duration-violation', 'processing'],
  ['profile-min-value-violation', 'invalid'],
  ['profile-max-value-violation', 'invalid'],
  ['profile-slice-', 'structure'],
  // Java emits `structure` for unresolvable / non-absolute extension URLs
  // (see R4.uuid-extension-base, R4.patient-extension-bad baselines). Keep
  // these on `structure` so category overlap with the baseline scores.
  ['profile-extension-not-found', 'structure'],
  ['profile-extension-url-not-absolute', 'structure'],
  ['profile-extension-url-missing', 'structure'],
  // Versioned extension URL and its companion fixed-URL mismatch — map
  // to the same OperationOutcome codes Java emits (invalid / value).
  ['profile-extension-url-version', 'invalid'],
  ['profile-extension-url-fixed-mismatch', 'value'],
  // Java emits `structure` for "definition allows for the types […] but
  // found type X" (see ips-htmlrefs-backwards baseline).
  ['profile-extension-wrong-value-type', 'structure'],
  // Extension used outside its declared contexts — Java emits `structure`
  // (see R4.ext-ctxt-bad-active-base baseline).
  ['profile-extension-context-wrong', 'structure'],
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
  ['reference-target-', 'structure'],
  ['reference-contained-unresolved', 'structure'],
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

  // Invariant (FHIRPath constraints)
  ['invariant-', 'invariant'],

  // Terminology resource business rules (CodeSystem/ValueSet canonical URLs,
  // caseSensitive, concept definitions, compose.include validation)
  ['capabilitystatement-searchparam-type-mismatch', 'invalid'],
  ['ele-1-violation', 'invariant'],
  ['tx-codesystem-url-not-absolute', 'invalid'],
  ['tx-codesystem-missing-casesensitive', 'business-rule'],
  ['tx-codesystem-complete-no-concepts', 'business-rule'],
  ['tx-codesystem-supplement-content', 'business-rule'],
  ['tx-codesystem-concept-no-definition', 'business-rule'],
  ['tx-codesystem-property-no-uri', 'business-rule'],
  ['tx-codesystem-property-uri-unresolvable', 'invalid'],
  ['tx-valueset-url-not-absolute', 'invalid'],
  ['tx-valueset-compose-system-fragment', 'invalid'],
  ['tx-valueset-compose-system-oid', 'invalid'],
  // Compose filter validation (cluster 3: ValueSet filter property + op + value)
  ['tx-valueset-filter-op-invalid', 'invalid'],
  ['tx-valueset-filter-property-unknown', 'invalid'],
  ['tx-valueset-filter-value-invalid-regex', 'invalid'],
  ['tx-valueset-filter-value-format', 'invalid'],
  ['tx-valueset-filter-value-unknown-code', 'invalid'],
  // ValueSet.expansion best-practice rules — Java emits the missing-
  // parameters/identifier diagnostics as `business-rule` and the
  // unversioned-system warning as `invalid` (see R4.vs-expansion-base).
  ['tx-valueset-expansion-no-parameters', 'business-rule'],
  ['tx-valueset-expansion-no-identifier', 'business-rule'],
  ['tx-valueset-expansion-system-no-version', 'invalid'],
  ['tx-valueset-expansion-extra-code', 'invalid'],
  ['tx-valueset-expansion-total-exceeded', 'invalid'],
  // ConceptMap checks (see R5.cs-val-cm-base): Java files the tx-only notes as
  // `business-rule` and every code, display and missing-system finding as `required`.
  ['tx-conceptmap-source-tx-only', 'business-rule'],
  ['tx-conceptmap-target-tx-only', 'business-rule'],
  ['tx-conceptmap-no-tx-server', 'not-supported'],
  ['tx-conceptmap-source-incomplete', 'not-found'],
  ['tx-conceptmap-target-incomplete', 'not-found'],
  ['tx-conceptmap-same-system-undirected', 'business-rule'],
  ['tx-conceptmap-duplicate-equiv-', 'business-rule'],
  ['tx-conceptmap-src-subsumption-conflict', 'business-rule'],
  ['tx-conceptmap-tgt-subsumption-conflict', 'business-rule'],
  ['tx-conceptmap-nomap-reverse-conflict', 'business-rule'],
  ['tx-conceptmap-reverse-mismatch', 'business-rule'],
  ['tx-conceptmap-', 'required'],
  // CodeSystem concept property Coding value refers to unknown code in another CS
  ['tx-codesystem-concept-property-code-invalid', 'code-invalid'],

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
  // textLink diagnostics: Java emits each at its own category (ips-link baseline).
  ['narrative-textlink-htmlid-not-found', 'structure'],
  ['narrative-textlink-target-not-found', 'not-found'],
  ['narrative-textlink-uri-no-target', 'invalid'],
  // Companion `txt-1` invariant emitted alongside specific
  // disallowed-element/attribute diagnostics — Java emits this as
  // `invariant` (see ips-htmlrefs-* baselines).
  ['narrative-txt1-violation', 'invariant'],
  // `txt-2` (non-whitespace narrative content) is likewise an invariant
  // failure in the Java reference validator.
  ['narrative-txt2-violation', 'invariant'],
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

  // String lexical lints — Java emits its whitespace-padding, all-whitespace
  // and illegal-XML-character diagnostics as `invalid` (see params-ws and
  // unicode-control-chars-json baselines).
  ['string-whitespace-padding', 'invalid'],
  ['string-whitespace-only', 'invalid'],
  ['string-illegal-xml-chars', 'invalid'],

  // Canonical resource name-as-identifier invariants (mea-0, cnl-0, …)
  ['canonical-resource-invariant-', 'invariant'],

  // StructureDefinition business rules
  ['sd-sdf-20-root-slicing', 'invariant'],
  ['sd-root-slicing-invalid', 'invalid'],
  ['sd-eld-19-element-name', 'invariant'],
  ['sd-eld-20-element-name', 'invariant'],
  ['sd-extension-url-mismatch', 'invalid'],
  ['sd-extension-fixed-url-override', 'value'],
  ['sd-context-invalid-element', 'invalid'],
  ['sd-snapshot-error-', 'exception'],
  ['sd-canonical-target-not-canonical', 'exception'],
  ['sd-content-reference-profile-not-found', 'not-found'],
  ['sd-content-reference-profile-invalid', 'invalid'],
  ['sd-range-', 'business-rule'],
  ['sd-slice-cardinality-', 'business-rule'],
  ['sd-slice-child-cardinality', 'business-rule'],
  ['sd-binding-non-bindable-', 'business-rule'],
  ['sd-slice-must-support', 'invalid'],
  ['sd-base-circular', 'not-found'],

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

  // Fallback based on common patterns
  if (code.includes('error') || code.includes('invalid')) return 'invalid';
  if (code.includes('missing') || code.includes('required')) return 'structure';
  if (code.includes('not-found')) return 'not-found';
  if (code.includes('timeout')) return 'timeout';

  return 'processing';
}
