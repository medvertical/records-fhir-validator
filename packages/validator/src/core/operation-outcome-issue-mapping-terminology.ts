import type { Hl7IssueType } from './operation-outcome-issue-types.js';

// Lifecycle diagnostics must precede the general terminology fallback.
export const TERMINOLOGY_PREFIX_TO_HL7_ISSUE_TYPE: Array<[string, Hl7IssueType]> = [
  ['terminology-code-inactive', 'business-rule'],
  ['terminology-code-retired', 'business-rule'],
  ['terminology-code-deprecated', 'business-rule'],
  ['terminology-ucum-annotation', 'business-rule'],
  ['terminology-codesystem-url-not-absolute', 'invalid'],
  ['terminology-codesystem-unresolvable', 'not-found'],
  ['terminology-codesystem-undefined', 'invalid'],
  ['terminology-binding-extensible-no-code', 'code-invalid'],
  ['terminology-display-mismatch', 'invalid'],
  ['terminology-binding-', 'code-invalid'],
  ['terminology-valueset-', 'code-invalid'],
  ['terminology-', 'code-invalid'],
];

// Terminology resource business rules (CodeSystem/ValueSet/ConceptMap).
export const TX_RESOURCE_PREFIX_TO_HL7_ISSUE_TYPE: Array<[string, Hl7IssueType]> = [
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
  ['tx-valueset-compose-system-is-valueset', 'invalid'],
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
];
