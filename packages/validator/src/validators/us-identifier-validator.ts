export type UsIdentifierKind =
  | 'us-npi'
  | 'us-mbi'
  | 'us-dea';

export interface UsIdentifierViolation {
  readonly kind: UsIdentifierKind;
  readonly reason: string;
  readonly message: string;
  readonly fixHint: string;
  readonly pathSuffix?: string;
}

export const US_NPI_SYSTEM = 'http://hl7.org/fhir/sid/us-npi';
export const US_MBI_SYSTEM = 'http://hl7.org/fhir/sid/us-mbi';
export const US_DEA_SYSTEM = 'http://hl7.org/fhir/sid/us-dea';
export const US_DEA_OID_SYSTEM = 'urn:oid:2.16.840.1.113883.4.814';

/**
 * ISO 7812 healthcare application identifier prefix `80840` contributes a
 * constant Luhn digit-sum of `8 + 0 + 8 + (4*2) + 0 = 24` to every 10-digit US NPI.
 */
const US_NPI_ISO_PREFIX_LUHN_CONSTANT = 24;
const US_NPI_PATTERN = /^[0-9]{10}$/;

const US_MBI_FORBIDDEN_LETTERS = new Set(['S', 'L', 'O', 'I', 'B', 'Z']);
const US_MBI_ALLOWED_LETTER_PATTERN = /^[AC-HJKMNPQRT-Y]$/;
const US_MBI_DIGIT_PATTERN = /^[0-9]$/;
const US_MBI_NONZERO_DIGIT_PATTERN = /^[1-9]$/;

type MbiPositionKind = 'C' | 'A' | 'AN' | 'N';

/** CMS MBI 11-character positional format: C-A-AN-N-A-AN-N-A-A-N-N. */
const US_MBI_POSITIONS: readonly MbiPositionKind[] = [
  'C', 'A', 'AN', 'N', 'A', 'AN', 'N', 'A', 'A', 'N', 'N',
] as const;

const US_DEA_BASIC_PATTERN = /^[A-Z][A-Z9][0-9]{7}$/;
/**
 * Official DEA registrant type prefixes (first character):
 * A, B, F, G (practitioners/hospitals/pharmacies), M (mid-level practitioners),
 * P, R (manufacturers/distributors/researchers/labs), and X (legacy DATA-2000 waiver).
 */
const US_DEA_REGISTRANT_PREFIXES = new Set(['A', 'B', 'F', 'G', 'M', 'P', 'R', 'X']);

function luhnDigitSum(product: number): number {
  return product >= 10 ? Math.floor(product / 10) + (product % 10) : product;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * US National Provider Identifier (NPI, `http://hl7.org/fhir/sid/us-npi`):
 * strictly 10 numeric digits (`^[0-9]{10}$`).
 */
export function hasInvalidUsNpiFormat(value: string): boolean {
  return !US_NPI_PATTERN.test(value);
}

/**
 * US National Provider Identifier (NPI, `http://hl7.org/fhir/sid/us-npi`):
 * 10-digit Luhn Modulo-10 check digit prefixed with ISO 7812 healthcare
 * identifier `80840` (constant Luhn sum `24` over the prefix).
 */
export function hasInvalidUsNpiCheckDigit(value: string): boolean {
  if (!US_NPI_PATTERN.test(value)) return false;
  let sum = US_NPI_ISO_PREFIX_LUHN_CONSTANT;
  for (let index = 0; index < 9; index++) {
    // Counting from right of the 9-digit payload: index 8, 6, 4, 2, 0 are doubled.
    const weight = index % 2 === 0 ? 2 : 1;
    sum += luhnDigitSum(Number(value[index]) * weight);
  }
  const expected = (10 - (sum % 10)) % 10;
  return expected !== Number(value[9]);
}

function describeMbiPositionKind(kind: MbiPositionKind): string {
  switch (kind) {
    case 'C':
      return 'numeric digit 1-9';
    case 'A':
      return 'uppercase letter A-Z excluding S, L, O, I, B, Z';
    case 'AN':
      return 'digit 0-9 or uppercase letter A-Z excluding S, L, O, I, B, Z';
    case 'N':
      return 'numeric digit 0-9';
  }
}

function matchesMbiPosition(char: string, kind: MbiPositionKind): boolean {
  switch (kind) {
    case 'C':
      return US_MBI_NONZERO_DIGIT_PATTERN.test(char);
    case 'A':
      return US_MBI_ALLOWED_LETTER_PATTERN.test(char);
    case 'AN':
      return US_MBI_DIGIT_PATTERN.test(char) || US_MBI_ALLOWED_LETTER_PATTERN.test(char);
    case 'N':
      return US_MBI_DIGIT_PATTERN.test(char);
  }
}

function isCanonicalUsMbi(value: string): boolean {
  if (value.length !== US_MBI_POSITIONS.length) return false;
  for (let index = 0; index < US_MBI_POSITIONS.length; index++) {
    if (!matchesMbiPosition(value[index]!, US_MBI_POSITIONS[index]!)) return false;
  }
  return true;
}

/**
 * CMS Medicare Beneficiary Identifier (MBI, `http://hl7.org/fhir/sid/us-mbi`):
 * canonical 11-character unhyphenated format `C-A-AN-N-A-AN-N-A-A-N-N`
 * excluding ambiguous letters `S, L, O, I, B, Z`.
 */
export function hasInvalidUsMbiFormat(value: string): boolean {
  return !isCanonicalUsMbi(value);
}

function validateUsMbiValue(value: string): UsIdentifierViolation | undefined {
  if (isCanonicalUsMbi(value)) return undefined;

  if (value.includes('-')) {
    const stripped = value.replaceAll('-', '');
    if (isCanonicalUsMbi(stripped)) {
      return {
        kind: 'us-mbi',
        reason: 'us-mbi-hyphenated',
        message: `CMS Medicare MBI '${value}' contains hyphens; FHIR Identifier.value requires the canonical 11-character unhyphenated MBI`,
        fixHint: `Remove hyphens and store the canonical 11-character unhyphenated MBI '${stripped}' (format C-A-AN-N-A-AN-N-A-A-N-N).`,
      };
    }
  }

  if (value.length !== US_MBI_POSITIONS.length) {
    return {
      kind: 'us-mbi',
      reason: 'us-mbi-format',
      message: `CMS Medicare MBI '${value}' must be an 11-character unhyphenated identifier (found length ${value.length})`,
      fixHint: 'Provide a canonical 11-character unhyphenated CMS MBI matching positional format C-A-AN-N-A-AN-N-A-A-N-N (excluding letters S, L, O, I, B, Z).',
    };
  }

  for (let index = 0; index < US_MBI_POSITIONS.length; index++) {
    const char = value[index]!;
    const expectedKind = US_MBI_POSITIONS[index]!;
    if (matchesMbiPosition(char, expectedKind)) continue;

    const position = index + 1;
    const upper = char.toUpperCase();
    if ((expectedKind === 'A' || expectedKind === 'AN') && US_MBI_FORBIDDEN_LETTERS.has(upper)) {
      return {
        kind: 'us-mbi',
        reason: 'us-mbi-forbidden-char',
        message: `CMS Medicare MBI '${value}' has forbidden letter '${char}' at position ${position} (${expectedKind})`,
        fixHint: `Replace forbidden character '${char}' at position ${position}; CMS MBI positions exclude S, L, O, I, B, and Z to prevent misreading.`,
      };
    }

    return {
      kind: 'us-mbi',
      reason: 'us-mbi-position-invalid',
      message: `CMS Medicare MBI '${value}' has invalid character '${char}' at position ${position} (expected ${expectedKind}: ${describeMbiPositionKind(expectedKind)})`,
      fixHint: `Position ${position} (${expectedKind}) of a CMS MBI must be ${describeMbiPositionKind(expectedKind)} (canonical 11-char format C-A-AN-N-A-AN-N-A-A-N-N).`,
    };
  }

  return undefined;
}

/**
 * US DEA Registration Number (`http://hl7.org/fhir/sid/us-dea`):
 * 1 valid registrant type prefix letter (`A, B, F, G, M, P, R, X`),
 * 1 surname initial letter (`A-Z`) or `'9'`, followed by 7 numeric digits.
 */
export function hasInvalidUsDeaFormat(value: string): boolean {
  return !US_DEA_BASIC_PATTERN.test(value) || !US_DEA_REGISTRANT_PREFIXES.has(value[0]!);
}

/**
 * US DEA Registration Number (`http://hl7.org/fhir/sid/us-dea`):
 * check digit `d7 === (d1 + d3 + d5 + 2 * (d2 + d4 + d6)) % 10` over the 7 trailing digits.
 */
export function hasInvalidUsDeaCheckDigit(value: string): boolean {
  if (hasInvalidUsDeaFormat(value)) return false;
  const d1 = Number(value[2]);
  const d2 = Number(value[3]);
  const d3 = Number(value[4]);
  const d4 = Number(value[5]);
  const d5 = Number(value[6]);
  const d6 = Number(value[7]);
  const d7 = Number(value[8]);
  const expected = (d1 + d3 + d5 + 2 * (d2 + d4 + d6)) % 10;
  return expected !== d7;
}

function validateUsDeaValue(value: string): UsIdentifierViolation | undefined {
  if (!US_DEA_BASIC_PATTERN.test(value)) {
    return {
      kind: 'us-dea',
      reason: 'us-dea-format',
      message: `US DEA number '${value}' must be 2 prefix characters (registrant type + surname/9 initial) followed by 7 digits`,
      fixHint: 'Provide a 9-character US DEA number matching ^[ABFGMPRX][A-Z9][0-9]{7}$ with a valid DEA check digit.',
    };
  }
  if (!US_DEA_REGISTRANT_PREFIXES.has(value[0]!)) {
    return {
      kind: 'us-dea',
      reason: 'us-dea-prefix',
      message: `US DEA number '${value}' has an unrecognized registrant type prefix '${value[0]}'`,
      fixHint: 'Use a valid DEA registrant type prefix letter (A, B, F, G, M, P, R, or legacy X) as the first character.',
    };
  }
  if (hasInvalidUsDeaCheckDigit(value)) {
    return {
      kind: 'us-dea',
      reason: 'us-dea-check-digit',
      message: `US DEA number '${value}' has an invalid check digit at position 9`,
      fixHint: 'Verify the 9-character US DEA registration number; the 7th digit must equal (d1 + d3 + d5 + 2*(d2 + d4 + d6)) % 10.',
    };
  }
  return undefined;
}

/**
 * Validate US clinical/statutory healthcare identifier formats and check digits
 * strictly keyed by official canonical `Identifier.system` URIs.
 */
export function validateUsIdentifierCheckDigit(
  system: string,
  value: string,
): UsIdentifierViolation | undefined {
  switch (system) {
    case US_NPI_SYSTEM:
      if (hasInvalidUsNpiFormat(value)) {
        return {
          kind: 'us-npi',
          reason: 'us-npi-format',
          message: `US NPI '${value}' must be a 10-digit numeric identifier`,
          fixHint: 'Provide a 10-digit numeric National Provider Identifier (^[0-9]{10}$) passing the ISO 7812 (prefix 80840) Luhn check digit.',
        };
      }
      if (!hasInvalidUsNpiCheckDigit(value)) return undefined;
      return {
        kind: 'us-npi',
        reason: 'us-npi-check-digit',
        message: `US NPI '${value}' has an invalid ISO 7812 (80840-prefixed) Luhn modulo 10 check digit`,
        fixHint: 'Verify the 10-digit NPI against the NPPES registry; the 10th digit is the Luhn modulo 10 check digit with mandatory healthcare prefix 80840 (constant +24).',
      };
    case US_MBI_SYSTEM:
      return validateUsMbiValue(value);
    case US_DEA_SYSTEM:
    case US_DEA_OID_SYSTEM:
      return validateUsDeaValue(value);
    default:
      return undefined;
  }
}

/**
 * Run all US statutory identifier checks on a FHIR `Identifier` object.
 */
export function validateUsIdentifier(identifier: unknown): UsIdentifierViolation[] {
  if (!isPlainRecord(identifier) || typeof identifier.system !== 'string' || typeof identifier.value !== 'string') {
    return [];
  }
  const violation = validateUsIdentifierCheckDigit(identifier.system, identifier.value);
  return violation ? [violation] : [];
}
