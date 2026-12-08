/**
 * Character-level lexical rules for FHIR string primitives, shared by the
 * whitespace-only sanity rule and the string padding check so both agree on
 * what counts as whitespace.
 */
import type { ValidationIssue } from '@records-fhir/validation-types';
import { createValidationIssue } from '../issues/index.js';
import { normalizeResourceType } from '../issues/resource-type-normalizer.js';

// JS `\s` misses U+0085 (NEL), which both Unicode and the HL7 reference
// validator treat as whitespace — without it the params-ws exotic-whitespace
// fixture reads as "has content" and the wrong rule fires.
const WHITESPACE_ONLY = /^[\s\u0085]+$/;

export function isWhitespaceOnlyString(value: string): boolean {
  return value.length > 0 && WHITESPACE_ONLY.test(value);
}

// XML 1.0 forbids C0 control characters other than tab (0x09), LF (0x0a) and
// CR (0x0d). FHIR instances must survive JSON→XML round-trips, so the
// reference validator warns on them in any string value ("illegal in the XML
// version of FHIR"). Code-point comparison instead of a character-class regex
// keeps control characters out of source and satisfies no-control-regex.
function isIllegalXmlCodePoint(codePoint: number): boolean {
  return codePoint < 0x20 && codePoint !== 0x09 && codePoint !== 0x0a && codePoint !== 0x0d;
}

/** Distinct offending characters as lowercase hex, in order of appearance. */
export function findIllegalXmlCharacters(value: string): string[] {
  // Most FHIR strings contain no C0 characters. This native scan admits a
  // superset (including tabs and line breaks); the original rule classifies hits.
  if (!/[^\u0020-\uFFFF]/.test(value)) return [];
  const seen = new Set<string>();
  const hexes: string[] = [];
  for (const char of value) {
    const codePoint = char.codePointAt(0)!;
    if (!isIllegalXmlCodePoint(codePoint)) continue;
    const hex = codePoint.toString(16);
    if (seen.has(hex)) continue;
    seen.add(hex);
    hexes.push(hex);
  }
  return hexes;
}

/** Maximum byte length permitted by the FHIR `string` datatype (1 MB). */
export const FHIR_STRING_MAX_BYTES = 1_048_576;

/**
 * Returns the UTF-8 byte length when a string exceeds FHIR's 1 MB `string`
 * limit, or `null` when within bounds. Fast-paths short strings without
 * allocating a UTF-8 buffer.
 */
export function exceededFhirStringByteLength(value: string): number | null {
  // Each UTF-16 code unit encodes to at most 3 UTF-8 bytes (surrogate pairs
  // are 2 code units → 4 bytes, i.e. 2 bytes per code unit), so any string
  // with length <= floor(1_048_576 / 3) cannot exceed 1 MB.
  if (value.length <= 349_525) return null;
  let bytes = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes > FHIR_STRING_MAX_BYTES ? bytes : null;
}

export function createStringMaxLengthIssue(
  value: string,
  path: string,
  profileUrl?: string,
): ValidationIssue | null {
  const byteLength = exceededFhirStringByteLength(value);
  if (byteLength === null) return null;
  return createValidationIssue({
    code: 'structural-invalid-format',
    path,
    resourceType: normalizeResourceType('Unknown', path),
    profile: profileUrl,
    customMessage: `value is longer than permitted maximum length of 1 MB (${FHIR_STRING_MAX_BYTES} bytes)`,
    severityOverride: 'error',
    details: { byteLength, maxBytes: FHIR_STRING_MAX_BYTES },
  });
}

/** Mirrors the HL7 reference validator's wording, singular vs plural. */
export function formatIllegalXmlCharacterMessage(hexes: string[]): string {
  return hexes.length === 1
    ? `This content includes the character [${hexes[0]}] (hex value). `
      + 'This character is illegal in the XML version of FHIR, and there is generally no valid use for such characters'
    : `This content includes the characters [${hexes.join(', ')}] (hex values). `
      + 'These characters are illegal in the XML version of FHIR, and there is generally no valid use for such characters';
}
