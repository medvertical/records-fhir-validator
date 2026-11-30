/**
 * Curated mapping from HAPI FHIR / HL7 Java I18nConstants message IDs
 * (used in gematik Referenzvalidator `validationMessageTransformations.messageId`)
 * to Records Validator issue codes.
 *
 * Unmapped message IDs retain their literal value so direct code matches still work.
 */
export const HAPI_MESSAGE_ID_TO_RECORDS_CODES: Readonly<Record<string, readonly string[]>> = {
  // Terminology validation & code lookup messages
  Terminology_TX_Confirm_4a: [
    'terminology-code-not-in-valueset',
    'terminology-invalid-code',
    'terminology-code-system-not-found',
    'terminology-valueset-not-found',
    'terminology-validation-failed',
  ],
  Terminology_TX_NoValid_1_CC: [
    'terminology-code-not-in-valueset',
    'terminology-invalid-code',
  ],
  Terminology_TX_NoValid_2_CC: [
    'terminology-code-not-in-valueset',
    'terminology-invalid-code',
  ],
  Terminology_TX_NoValid_3_CC: [
    'terminology-code-not-in-valueset',
    'terminology-invalid-code',
  ],
  Terminology_TX_NoValid_12: [
    'terminology-code-not-in-valueset',
    'terminology-invalid-code',
    'terminology-code-system-not-found',
    'terminology-valueset-not-found',
  ],
  Terminology_TX_NoValid_14: [
    'terminology-code-not-in-valueset',
    'terminology-invalid-code',
  ],
  Terminology_TX_NoValid_16: [
    'terminology-code-not-in-valueset',
    'terminology-invalid-code',
  ],
  Terminology_TX_ValueSet_NotFound: [
    'terminology-valueset-not-found',
    'terminology-valueset-unexpandable',
  ],
  Terminology_TX_System_NotKnown: [
    'terminology-code-system-not-found',
    'terminology-unknown-system',
  ],
  Terminology_TX_System_Unknown: [
    'terminology-code-system-not-found',
    'terminology-unknown-system',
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
  ],
  Slicing_Unable_To_Match_Required_Slice: [
    'profile-slice-not-matched',
    'profile-slice-cardinality',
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
  ],
};

/**
 * Expand a HAPI I18nConstants messageId to Records issue codes (plus the original
 * messageId itself so literal matches continue to work).
 */
export function resolveHapiMessageIdCodes(messageId: string): string[] {
  const mapped = HAPI_MESSAGE_ID_TO_RECORDS_CODES[messageId];
  if (!mapped || mapped.length === 0) return [messageId];
  return [...new Set([messageId, ...mapped])];
}
