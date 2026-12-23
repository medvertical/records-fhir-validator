import type { ValidationIssue } from '@records-fhir/validation-types';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createValidationIssue } from '../issues/index.js';
import { normalizeResourceType } from '../issues/issue-factory.js';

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

const VALID_OID_REGEX = /^urn:oid:[0-2](\.(0|[1-9][0-9]*))+$/;
const VALID_ID_REGEX = /^[A-Za-z0-9\-.]{1,64}$/;
const TOP_LEVEL_RESOURCE_ID_RE = /^[A-Za-z]+\.id$/;
const CONTAINED_RESOURCE_ID_RE = /\.contained\[\d+\](?:\/\*[^*]*\*\/)?\.id$/;

const MAX_VALUE_PREVIEW = 120;

function previewBounded(value: string): string {
  return value.length <= MAX_VALUE_PREVIEW
    ? value
    : `${value.slice(0, MAX_VALUE_PREVIEW)}... (${value.length} characters)`;
}

/**
 * Validates FHIR `oid` primitive values (which derive from `uri` and restrict to `urn:oid:<arcs>`).
 */
export function validateOidPrimitiveIssues(
  value: string,
  path: string,
  resourceType: string,
  profileUrl?: string,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];

  if (value.startsWith('oid:')) {
    issues.push(createValidationIssue({
      code: 'structural-invalid-uri',
      path,
      resourceType,
      profile: profileUrl,
      customMessage: 'URI values cannot start with oid:',
      severityOverride: 'error',
    }));
  } else if (/\s/.test(value)) {
    issues.push(createValidationIssue({
      code: 'structural-invalid-uri',
      path,
      resourceType,
      profile: profileUrl,
      customMessage: `URI values cannot have whitespace('${previewBounded(value)}')`,
      severityOverride: 'error',
    }));
  }

  if (!value.startsWith('urn:oid:')) {
    issues.push(createValidationIssue({
      code: 'structural-invalid-format',
      path,
      resourceType,
      profile: profileUrl,
      customMessage: 'OIDs must start with urn:oid:',
      severityOverride: 'error',
    }));
  } else if (!VALID_OID_REGEX.test(value)) {
    issues.push(createValidationIssue({
      code: 'structural-invalid-format',
      path,
      resourceType,
      profile: profileUrl,
      customMessage: `OIDs must be valid (${previewBounded(value.slice(8))})`,
      severityOverride: 'error',
    }));
  }

  return issues;
}

/**
 * Validates FHIR `id` primitive values (`[A-Za-z0-9\-.]{1,64}`), skipping Resource.id
 * and contained Resource.id which are already validated by `validateResourceId`.
 */
export function validateIdPrimitiveFormat(
  value: string,
  path: string,
  profileUrl?: string,
): ValidationIssue | null {
  if (TOP_LEVEL_RESOURCE_ID_RE.test(path) || CONTAINED_RESOURCE_ID_RE.test(path)) {
    return null;
  }
  if (VALID_ID_REGEX.test(value)) return null;
  return createValidationIssue({
    code: 'structural-invalid-id',
    path,
    resourceType: normalizeResourceType('Unknown', path),
    profile: profileUrl,
    customMessage: `id value '${previewBounded(value)}' is not valid`,
    severityOverride: 'error',
  });
}

export interface MarkdownValidationPolicy {
  /** When false (HL7 `-no-html-in-markdown`), embedded HTML tags emit errors instead of warnings. */
  allowHtml?: boolean;
}

const activeMarkdownPolicy = new AsyncLocalStorage<MarkdownValidationPolicy>();

/** Run a synchronous or asynchronous validation callback under an explicit markdown policy. */
export function withMarkdownValidationPolicy<T>(
  policy: MarkdownValidationPolicy,
  callback: () => T,
): T {
  return activeMarkdownPolicy.run(policy, callback);
}

/**
 * HL7 FHIR-38714: detect unescaped HTML-like tags in FHIR markdown primitives,
 * ignoring inline code spans and fenced code blocks.
 */
export function createMarkdownEmbeddedHtmlIssue(
  value: string,
  path: string,
  profileUrl?: string,
): ValidationIssue | null {
  const withoutCode = value.replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, '').replace(/`[^`\n]+`/g, '');
  const match = withoutCode.match(/<\/?[A-Za-z][A-Za-z0-9-]*(?:[\s/][^>\n\r]*)?>/);
  if (!match) return null;
  const allowHtml = activeMarkdownPolicy.getStore()?.allowHtml ?? true;
  return createValidationIssue({
    code: 'markdown-embedded-html',
    path,
    resourceType: normalizeResourceType('Unknown', path),
    profile: profileUrl,
    customMessage:
      `The markdown contains content that appears to be an embedded HTML tag starting at '${match[0].slice(0, 2)}'. `
      + 'This will (or SHOULD) be escaped by the presentation layer. The content should be checked to confirm that this is the desired behaviour',
    severityOverride: allowHtml ? 'warning' : 'error',
  });
}

const INVALID_FORMAT_VALUE_PREVIEW_LIMIT = 120;

// Freeze the 2026 reference year so persisted evidence remains reproducible.
// Advancing this window requires a validation ruleset version change.
const MIN_PLAUSIBLE_YEAR = 1800;
const MAX_PLAUSIBLE_YEAR = 2106;

const PHI_SENSITIVE_TEMPORAL_PATH = /(?:^|\.)(?:birthDate|deceasedDateTime|deceasedDate|bornDate|bornDateTime)$/i;

function createRedactedFormatIssue(
  path: string, profileUrl: string | undefined, message: string, valueLength: number,
  expectedType: string, fixHint: string, code = 'structural-invalid-format',
): ValidationIssue {
  return createValidationIssue({
    code, path, resourceType: normalizeResourceType('Unknown', path), profile: profileUrl,
    customMessage: message, severityOverride: 'error', details: { expectedType, valueLength, fixHint },
  });
}

export function validatePrimitiveStringFormat(
  value: string, effectiveType: string, path: string, profileUrl?: string, fhirVersion: 'R4' | 'R5' | 'R6' = 'R4',
): ValidationIssue | null {
  switch (effectiveType) {
    case 'date':
      return isValidFhirDate(value) ? null : createRedactedFormatIssue(
        path, profileUrl, 'Invalid date format', value.length, 'date',
        'Use a valid FHIR date (YYYY, YYYY-MM, or YYYY-MM-DD).',
      );
    case 'dateTime':
    case 'instant': {
      const dtHint = `Use a valid FHIR ${effectiveType}: include seconds when a time is present and include a timezone (Z or +/-HH:MM).`;
      if (value.includes('T') && !/[Z+-]/.test(value.split('T')[1] || '')) {
        return PHI_SENSITIVE_TEMPORAL_PATH.test(path)
          ? createRedactedFormatIssue(path, profileUrl, 'If a date has a time, it must have a timezone', value.length, effectiveType, dtHint)
          : createInvalidFormatIssue(path, profileUrl, 'If a date has a time, it must have a timezone', value, effectiveType);
      }
      if (isValidFhirDateTime(value, effectiveType)) return null;
      return PHI_SENSITIVE_TEMPORAL_PATH.test(path)
        ? createRedactedFormatIssue(path, profileUrl, `Invalid ${effectiveType} format`, value.length, effectiveType, dtHint)
        : createInvalidFormatIssue(path, profileUrl, `Invalid ${effectiveType} format: ${formatInvalidValueForMessage(value)}`, value, effectiveType);
    }
    case 'time':
      return /^([01]\d|2[0-3]):[0-5]\d:([0-5]\d|60)(\.\d+)?$/.test(value) ? null : createRedactedFormatIssue(
        path, profileUrl, 'Invalid time format', value.length, 'time', 'Use a valid FHIR time (HH:MM:SS or HH:MM:SS.sss).',
      );
    case 'base64Binary':
      return validateBase64Binary(value, path, profileUrl, fhirVersion);
    case 'code':
      if (/(?:\.coding\[\d+\]|\.(?:value|answer|pattern|fixed)Coding)\.code$/.test(path)) return null;
      return /^[^\s]+(?: [^\s]+)*$/.test(value) ? null : createInvalidFormatIssue(
        path, profileUrl, `The code ${formatInvalidValueForMessage(value)} is not valid (whitespace rules)`, value, 'code',
      );
    case 'id':
      return validateIdPrimitiveFormat(value, path, profileUrl);
    case 'uuid':
      return /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value) ? null : createRedactedFormatIssue(
        path, profileUrl, 'Invalid uuid format', value.length, 'uuid', 'Use a valid lowercase urn:uuid:<8-4-4-4-12> identifier.',
      );
    case 'string':
      return createStringMaxLengthIssue(value, path, profileUrl) ?? createStringWhitespacePaddingIssue(value, path, profileUrl);
    case 'markdown':
      return createStringMaxLengthIssue(value, path, profileUrl) ?? createMarkdownEmbeddedHtmlIssue(value, path, profileUrl);
    default:
      return null;
  }
}

/**
 * Warning-level lint mirroring HL7's reasonable-year check. Only call for
 * values that already passed format validation — an unparseable value gets
 * the format error instead of a plausibility hint.
 */
export function validateDateYearPlausibility(
  value: string,
  effectiveType: string,
  path: string,
  profileUrl?: string,
): ValidationIssue | null {
  if (!['date', 'dateTime', 'instant'].includes(effectiveType)) return null;
  const yearDigits = value.match(/^\d{4}/);
  if (!yearDigits) return null;
  const year = Number(yearDigits[0]);
  const maxPlausibleYear = MAX_PLAUSIBLE_YEAR;
  if (year >= MIN_PLAUSIBLE_YEAR && year <= maxPlausibleYear) return null;
  return createValidationIssue({
    code: 'date-year-implausible',
    path,
    resourceType: normalizeResourceType('Unknown', path),
    profile: profileUrl,
    // The year carries the whole finding, the rest of the value does not — and
    // a full date (a birthDate above all) is identifying, so it stays out of
    // the message and details that persistence writes to the database.
    customMessage: `The year ${year} is outside the range of reasonable years (${MIN_PLAUSIBLE_YEAR}-${maxPlausibleYear}) - check for data entry error`,
    severityOverride: 'warning',
    details: {
      year,
      minPlausibleYear: MIN_PLAUSIBLE_YEAR,
      maxPlausibleYear,
    },
  });
}

/**
 * HAPI parity: Type_Specific_Checks_DT_String_WS. Deliberately limited to the
 * plain `string` type — trailing whitespace can be semantic in markdown, and
 * whitespace-only values are already reported separately by
 * validateWhitespaceOnlyPrimitives.
 */
function createStringWhitespacePaddingIssue(
  value: string,
  path: string,
  profileUrl?: string,
): ValidationIssue | null {
  // isWhitespaceOnlyString, not trim().length: JS trim() misses U+0085, so a
  // whitespace-only value with a NEL would otherwise read as padded content.
  if (isWhitespaceOnlyString(value)) return null;
  const trimmed = value.trim();
  if (trimmed === value) return null;
  // Unlike a malformed lexical token, a padded string is well-formed clinical
  // content (Patient.name.family, Organization.name). Message and details are
  // persisted verbatim, so the finding describes the padding instead of
  // quoting the value: position and width locate it without copying data.
  const leading = value.length - value.trimStart().length;
  const trailing = value.length - value.trimEnd().length;
  const where = leading > 0 && trailing > 0 ? 'leading and trailing' : leading > 0 ? 'leading' : 'trailing';
  return createValidationIssue({
    code: 'string-whitespace-padding',
    path,
    resourceType: normalizeResourceType('Unknown', path),
    profile: profileUrl,
    customMessage:
      `String value has ${where} whitespace (${leading} leading, ${trailing} trailing of ${value.length} characters)`,
    severityOverride: 'warning',
    details: {
      leadingWhitespace: leading,
      trailingWhitespace: trailing,
      valueLength: value.length,
      fixHint: 'Remove the leading/trailing whitespace from the string value.',
    },
  });
}

export function buildDateTimeFormatDetails(
  value: string,
  expectedType: string,
): Record<string, unknown> {
  const suggestedValue = suggestFhirDateTime(value);
  return {
    value,
    expectedType,
    ...(suggestedValue ? { suggestedValue } : {}),
    fixHint: suggestedValue
      ? `Replace '${value}' with '${suggestedValue}' or another valid FHIR ${expectedType} value with required seconds and timezone.`
      : `Use a valid FHIR ${expectedType}: include seconds when a time is present and include a timezone (Z or +/-HH:MM).`,
  };
}

function createInvalidFormatIssue(
  path: string,
  profileUrl: string | undefined,
  message: string,
  value: string,
  expectedType: string,
  code = 'structural-invalid-format',
): ValidationIssue {
  return createValidationIssue({
    code,
    path,
    resourceType: normalizeResourceType('Unknown', path),
    profile: profileUrl,
    customMessage: message,
    severityOverride: 'error',
    details: ['dateTime', 'instant'].includes(expectedType)
      ? buildDateTimeFormatDetails(value, expectedType)
      : buildInvalidPrimitiveFormatDetails(value, expectedType),
  });
}

function buildInvalidPrimitiveFormatDetails(
  value: string,
  expectedType: string,
): Record<string, unknown> {
  if (value.length <= INVALID_FORMAT_VALUE_PREVIEW_LIMIT) {
    return {
      value,
      expectedType,
      fixHint: `Replace '${value}' with a valid FHIR ${expectedType} value.`,
    };
  }
  return {
    expectedType,
    valuePreview: truncateInvalidFormatValue(value),
    valueLength: value.length,
    valueTruncated: true,
    fixHint: `Replace this value with a valid FHIR ${expectedType} value. The current value is ${value.length} characters and was truncated in this report.`,
  };
}

function formatInvalidValueForMessage(value: string): string {
  return value.length <= INVALID_FORMAT_VALUE_PREVIEW_LIMIT
    ? `'${value}'`
    : `'${truncateInvalidFormatValue(value)}' (${value.length} characters)`;
}

function truncateInvalidFormatValue(value: string): string {
  return value.length <= INVALID_FORMAT_VALUE_PREVIEW_LIMIT
    ? value
    : `${value.slice(0, INVALID_FORMAT_VALUE_PREVIEW_LIMIT)}...`;
}

function suggestFhirDateTime(value: string): string | undefined {
  const missingSeconds = value.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(Z|[+-]\d{2}:\d{2})$/);
  if (missingSeconds) return `${missingSeconds[1]}:00${missingSeconds[2]}`;
  const trailingComma = value.match(/^(.+)(Z|[+-]\d{2}:\d{2}),$/);
  if (trailingComma) return `${trailingComma[1]}${trailingComma[2]}`;
  if (value.includes('T') && !/[Z+-]/.test(value.split('T')[1] || '')) return `${value}Z`;
  return undefined;
}

// The FHIR patterns the reference validator applies: there is no year 0000,
// and an instant always carries a time and a time zone.
const FHIR_YEAR = '([0-9]([0-9]([0-9][1-9]|[1-9]0)|[1-9]00)|[1-9]000)';
const FHIR_MONTH_DAY = '(0[1-9]|1[0-2])(-(0[1-9]|[12][0-9]|3[01])';
const FHIR_TIME = 'T([01][0-9]|2[0-3]):[0-5][0-9]:([0-5][0-9]|60)(\\.[0-9]+)?(Z|[+-]((0[0-9]|1[0-3]):[0-5][0-9]|14:00))';
const FHIR_DATE = new RegExp(`^${FHIR_YEAR}(-${FHIR_MONTH_DAY})?)?$`);
const FHIR_DATE_TIME = new RegExp(`^${FHIR_YEAR}(-${FHIR_MONTH_DAY}(${FHIR_TIME})?)?)?$`);
const FHIR_INSTANT = new RegExp(`^${FHIR_YEAR}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])${FHIR_TIME}$`);

function isValidFhirDate(value: string): boolean {
  return FHIR_DATE.test(value) && hasValidCalendarDay(value);
}

function isValidFhirDateTime(value: string, type: string): boolean {
  return (type === 'instant' ? FHIR_INSTANT : FHIR_DATE_TIME).test(value) && hasValidCalendarDay(value);
}

function hasValidCalendarDay(value: string): boolean {
  const match = value.match(/^([0-9]{4})-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])/);
  if (!match) return true;
  const [, year, month, day] = match;
  const date = new Date(`${year}-${month}-${day}T00:00:00Z`);
  return date.getUTCFullYear() === Number(year)
    && date.getUTCMonth() + 1 === Number(month)
    && date.getUTCDate() === Number(day);
}

/**
 * RFC 4648 has no whitespace in base64, and HL7's FHIR validator warns on
 * whitespace in both R4 and R5 (`Readers should ignore whitespace`). When a
 * value has valid 4-character length modulo whitespace but contains an illegal
 * character or invalid padding alongside whitespace, both the invalid-base64
 * error and the whitespace warning are reported.
 */
export function validateBase64BinaryIssues(
  value: string,
  path: string,
  profileUrl: string | undefined,
  _fhirVersion: 'R4' | 'R5' | 'R6' = 'R4',
): ValidationIssue[] {
  const compact = value.replace(/\s/g, '');
  const hasWhitespace = compact !== value && compact.length > 0;
  const issues: ValidationIssue[] = [];

  if (!isValidBase64Binary(compact)) {
    issues.push(createRedactedFormatIssue(
      path,
      profileUrl,
      `Invalid base64Binary format at ${path}`,
      value.length,
      'base64Binary',
      'Provide valid RFC 4648 base64-encoded data without illegal characters or invalid padding.',
      'structural-invalid-base64-format',
    ));
    // Bad length alone (all chars legal base64, only % 4 !== 0) fails the
    // base64Binary regex before whitespace warnings; illegal characters or
    // misplaced padding still carry the whitespace warning alongside the error.
    const hasBadCharOrMidPadding = !/^[A-Za-z0-9+/]*={0,2}$/.test(compact);
    if (hasWhitespace && hasBadCharOrMidPadding) {
      issues.push(createBase64WhitespaceWarning(path, profileUrl));
    }
    return issues;
  }

  if (hasWhitespace) {
    issues.push(createBase64WhitespaceWarning(path, profileUrl));
  }
  return issues;
}

function createBase64WhitespaceWarning(path: string, profileUrl: string | undefined): ValidationIssue {
  return createValidationIssue({
    code: 'structural-base64-whitespace',
    path,
    resourceType: normalizeResourceType('Unknown', path),
    profile: profileUrl,
    customMessage:
      'Base64 encoded values SHOULD not contain any whitespace (per RFC 4648). '
      + 'Note that non-validating readers are encouraged to accept whitespace anyway',
    severityOverride: 'warning',
  });
}

function validateBase64Binary(
  value: string,
  path: string,
  profileUrl: string | undefined,
  fhirVersion: 'R4' | 'R5' | 'R6',
): ValidationIssue | null {
  return validateBase64BinaryIssues(value, path, profileUrl, fhirVersion)[0] ?? null;
}

function isValidBase64Binary(value: string): boolean {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value) || value.length % 4 !== 0) return false;
  const paddingIndex = value.indexOf('=');
  return paddingIndex === -1 || /^=+$/.test(value.slice(paddingIndex));
}
