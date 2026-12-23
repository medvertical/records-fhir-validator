/**
 * Curated mapping from HAPI FHIR / HL7 Java I18nConstants message IDs
 * (used in gematik Referenzvalidator `validationMessageTransformations.messageId`)
 * to Records Validator issue codes.
 *
 * Unmapped message IDs retain their literal value so direct code matches still work.
 *
 * Transforms match `issue.code` exactly or by prefix, so every list must name at
 * least one code the Records Validator actually emits; legacy aliases that no
 * engine path produces are kept only so existing literal rule imports still match.
 */
export const HAPI_MESSAGE_ID_TO_RECORDS_CODES: Readonly<Record<string, readonly string[]>> = {
  // Terminology validation & code lookup messages
  Terminology_TX_Confirm_4a: [
    'terminology-code-not-in-valueset',
    'terminology-invalid-code',
    'terminology-code-system-not-found',
    'terminology-valueset-not-found',
    'terminology-validation-failed',
    'terminology-binding-required',
    'terminology-code-invalid',
  ],
  Terminology_TX_NoValid_1_CC: [
    'terminology-code-not-in-valueset',
    'terminology-invalid-code',
    'terminology-binding-required',
  ],
  Terminology_TX_NoValid_2_CC: [
    'terminology-code-not-in-valueset',
    'terminology-invalid-code',
    'terminology-binding-extensible',
  ],
  Terminology_TX_NoValid_3_CC: [
    'terminology-code-not-in-valueset',
    'terminology-invalid-code',
    'terminology-binding-preferred',
  ],
  Terminology_TX_NoValid_12: [
    'terminology-code-not-in-valueset',
    'terminology-invalid-code',
    'terminology-code-system-not-found',
    'terminology-valueset-not-found',
    'terminology-binding-required',
    'terminology-code-invalid',
  ],
  Terminology_TX_NoValid_14: [
    'terminology-code-not-in-valueset',
    'terminology-invalid-code',
    'terminology-binding-preferred',
  ],
  Terminology_TX_NoValid_16: [
    'terminology-code-not-in-valueset',
    'terminology-invalid-code',
    'terminology-binding-required',
  ],
  Terminology_TX_ValueSet_NotFound: [
    'terminology-valueset-not-found',
    'terminology-valueset-unexpandable',
    'terminology-valueset-unavailable',
  ],
  Terminology_TX_System_NotKnown: [
    'terminology-code-system-not-found',
    'terminology-unknown-system',
    'terminology-codesystem-unresolvable',
  ],
  Terminology_TX_System_Unknown: [
    'terminology-code-system-not-found',
    'terminology-unknown-system',
    'terminology-codesystem-unresolvable',
  ],
  Terminology_TX_Display_Wrong: [
    'terminology-display-mismatch',
    'terminology-invalid-display',
  ],
  Terminology_PassThrough_TX_Message: [
    'terminology-code-not-in-valueset',
    'terminology-invalid-code',
    'terminology-code-system-not-found',
    'terminology-valueset-not-found',
    'terminology-validation-failed',
    'terminology-server-error',
    'terminology-code-invalid',
    'terminology-codesystem-unresolvable',
    'terminology-valueset-unavailable',
    'terminology-server-failure',
  ],
  // Profile & extension messages
  Validation_VAL_Profile_Unknown: [
    'profile-not-found',
    'profile-fallback-used',
    'validation-pack-unsupported-profile',
  ],
  Validation_VAL_Profile_Unknown_NotHere: [
    'profile-not-found',
    'profile-fallback-used',
    'validation-pack-unsupported-profile',
  ],
  Extension_EXT_Unknown_NotHere: [
    'profile-extension-not-found',
  ],
  Extension_EXT_Unknown: [
    'profile-extension-not-found',
  ],
  Details_for__matching_against_Profile_: [
    'profile-slice-not-matched',
    'profile-slice-cardinality',
    'profile-conformance-mismatch',
    'profile-slice-closed-unmatched',
    'bundle-entry-no-profile-match',
  ],
  Slicing_Unable_To_Match_Required_Slice: [
    'profile-slice-not-matched',
    'profile-slice-cardinality',
    'profile-slice-min-cardinality',
  ],
  // UCUM & invariants
  Terminology_TX_Coding_Count: [
    'terminology-invalid-ucum',
    'terminology-ucum-invalid',
  ],
  Unknown_Code_in_Version: [
    'terminology-code-invalid',
    'terminology-code-not-in-valueset',
    'terminology-invalid-code',
    'terminology-binding-required-code',
  ],
  Constraint_Unable_To_Check: [
    'invariant-evaluation-error',
    'fhirpath-evaluation-error',
    'profile-constraint-evaluation-error',
  ],
  // Type, reference, slicing, and narrative/observation checks seen across gematik RefV plugins
  Type_Specific_Checks_DT_Qty_No_Unit_Or_System: [
    'structural-type-mismatch',
    'terminology-ucum-invalid',
    'profile-constraint-violation',
  ],
  Type_Specific_Checks_DT_URL_Resolve: [
    'structural-example-url',
    'terminology-code-system-not-found',
    'terminology-valueset-not-found',
  ],
  Reference_REF_NoDisplay: [
    'reference-display-mismatch',
    'reference-target-not-found',
    'reference-without-display',
  ],
  Reference_REF_CantResolveProfile: [
    'profile-not-found',
    'reference-profile-mismatch',
    'profile-reference-unavailable',
  ],
  Reference_REF_WrongTarget: [
    'reference-type-mismatch',
    'profile-reference-type-mismatch',
  ],
  All_observations_should_have_a_performer: [
    'best-practice-recommendation',
    'profile-constraint-violation',
  ],
  All_observations_should_have_an_effectiveDateTime_or_an_effectivePeriod: [
    'best-practice-recommendation',
    'profile-constraint-violation',
  ],
  Validation_VAL_Profile_Minimum: [
    'structural-cardinality-min',
    'profile-cardinality-min',
    'profile-extension-min-cardinality',
  ],
  Validation_VAL_Profile_Minimum_SLICE: [
    'profile-slice-min-cardinality',
    'structural-cardinality-min',
    'profile-cardinality-min',
  ],
  Validation_VAL_Profile_Maximum: [
    'structural-cardinality-max',
    'profile-cardinality-max',
    'profile-extension-max-cardinality',
  ],
  Validation_VAL_Profile_NotSlice: [
    'profile-slice-not-matched',
    'profile-slice-closed-unmatched',
  ],
  Terminology_TX_Error_CodeableConcept: [
    'terminology-code-not-in-valueset',
    'terminology-invalid-code',
    'terminology-binding-required-code',
    'terminology-binding-required',
  ],
  Terminology_TX_Coding_HasCode: [
    'terminology-code-missing',
    'terminology-invalid-code',
    'terminology-coding-missing-code',
  ],
  Terminology_TX_NoValid_11: [
    'terminology-code-not-in-valueset',
    'terminology-invalid-code',
    'terminology-binding-required',
  ],
  Terminology_TX_NoValid_13: [
    'terminology-code-not-in-valueset',
    'terminology-invalid-code',
    'terminology-binding-extensible',
  ],
  Terminology_TX_NoValid_15: [
    'terminology-code-not-in-valueset',
    'terminology-invalid-code',
    'terminology-binding-unverified',
  ],
  Terminology_TX_NoValid_17: [
    'terminology-code-not-in-valueset',
    'terminology-invalid-code',
    'terminology-binding-extensible',
  ],
  Terminology_TX_NoValid_18: [
    'terminology-code-not-in-valueset',
    'terminology-invalid-code',
    'terminology-binding-preferred',
  ],
  Bundle_BUNDLE_Entry_NotFound: [
    'bundle-entry-not-reachable',
    'bundle-cross-entry-reference-missing',
    'reference-bundle-unresolved',
  ],
  Bundle_BUNDLE_Entry_Orphan_DOCUMENT: [
    'bundle-entry-not-reachable',
    'bdl-7-violation',
  ],
  BUNDLE_BUNDLE_ENTRY_MULTIPLE_PROFILES: [
    'bundle-entry-multiple-profiles',
    'profile-conformance-mismatch',
  ],
  Reference_REF_CantMatchChoice: [
    'reference-target-type-invalid',
    'reference-type-mismatch',
    'structural-type-mismatch',
    'reference-target-profile-noncompliant',
    'bundle-entry-profile-choice-unmatched',
  ],
  _DT_Fixed_Wrong: [
    'structural-fixed-value-mismatch',
    'profile-constraint-violation',
    'profile-fixed-value-mismatch',
    'profile-slice-fixed-value-mismatch',
  ],
};

/**
 * Expand a HAPI I18nConstants messageId to Records issue codes (plus the original
 * messageId itself so literal matches continue to work).
 */
export function resolveHapiMessageIdCodes(messageId: string): string[] {
  const mapped = Object.hasOwn(HAPI_MESSAGE_ID_TO_RECORDS_CODES, messageId)
    ? HAPI_MESSAGE_ID_TO_RECORDS_CODES[messageId]
    : undefined;
  if (!mapped || mapped.length === 0) return [messageId];
  return [...new Set([messageId, ...mapped])];
}
