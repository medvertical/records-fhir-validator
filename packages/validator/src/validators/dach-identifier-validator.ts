export type DachIdentifierKind =
  | 'de-kvnr'
  | 'de-lanr'
  | 'de-zanr'
  | 'de-iknr'
  | 'de-bsnr'
  | 'at-svnr'
  | 'ch-ahv'
  | 'ch-epr-spid'
  | 'ch-gln'
  | 'ch-zsr'
  | 'il-national-id';

export interface DachIdentifierCheckDigitViolation {
  readonly kind: DachIdentifierKind;
  readonly reason: string;
  readonly message: string;
  readonly fixHint: string;
  readonly pathSuffix?: string;
}

export const DE_GKV_KVNR_SYSTEM = 'http://fhir.de/sid/gkv/kvid-10';
export const DE_PKV_KVNR_SYSTEM = 'http://fhir.de/sid/pkv/kvid-10';
export const DE_KBV_LANR_SYSTEM = 'https://fhir.kbv.de/NamingSystem/KBV_NS_Base_ANR';
export const DE_KBV_BSNR_SYSTEM = 'https://fhir.kbv.de/NamingSystem/KBV_NS_Base_BSNR';
export const DE_KZBV_ZANR_SYSTEM = 'http://fhir.de/sid/kzbv/zahnarztnummer';
export const DE_ARGE_IKNR_SYSTEM = 'http://fhir.de/sid/arge-ik/iknr';
export const AT_SVNR_SYSTEM = 'urn:oid:1.2.40.0.10.1.4.3.1';
export const CH_AHV_SYSTEM = 'urn:oid:2.16.756.5.32';
export const CH_EPR_SPID_SYSTEM = 'urn:oid:2.16.756.5.30.1.127.3.10.3';
export const CH_GLN_SYSTEM = 'urn:oid:2.51.1.3';
export const CH_ZSR_SYSTEM = 'urn:oid:2.16.756.5.30.1.123.100.2.1.1';
export const CH_ZSR_URL_SYSTEM = 'https://www.sasis.ch/zsr';
export const IL_NATIONAL_ID_SYSTEM = 'http://fhir.health.gov.il/identifier/il-national-id';

const AT_SVNR_WEIGHTS = [3, 7, 9, 0, 5, 8, 4, 2, 1, 6] as const;
const CH_AHV_FORMATTED_PATTERN = /^756\.[0-9]{4}\.[0-9]{4}\.[0-9]{2}$/;
const CH_AHV_COMPACT_PATTERN = /^756[0-9]{10}$/;
const CH_EPR_SPID_PATTERN = /^76133761[0-9]{10}$/;
const CH_GLN_PATTERN = /^[0-9]{13}$/;
const CH_ZSR_PATTERN = /^[A-Z][0-9]{6}$/;

function luhnDigitSum(product: number): number {
  return product >= 10 ? Math.floor(product / 10) + (product % 10) : product;
}

/**
 * GS1 Modulo-10 check digit over payload digits (EAN-13 / GLN / AHV-13 over 12
 * digits; GSRN-18 / Swiss EPR-SPID over 17 digits) weighted alternating 3, 1
 * from right to left.
 */
function gs1Mod10CheckDigit(payloadDigits: string): number {
  let sum = 0;
  for (let index = 0; index < payloadDigits.length; index++) {
    const positionFromRight = payloadDigits.length - index;
    const weight = positionFromRight % 2 === 1 ? 3 : 1;
    sum += Number(payloadDigits[index]) * weight;
  }
  return (10 - (sum % 10)) % 10;
}

/**
 * German Krankenversichertennummer (KVNR, 10-character Versicherten-ID per § 290 SGB V):
 * `[A-Z][0-9]{9}` where `A..Z` maps to two digits `01..26`, weighted `[1,2,1,2,1,2,1,2,1,2]`
 * with Luhn digit-sums, and the 10th character equals `sum % 10`.
 * Values outside `[A-Z][0-9]{9}` are left to structural/profile regex rules.
 */
export function hasInvalidKvnrCheckDigit(value: string): boolean {
  if (!/^[A-Z][0-9]{9}$/.test(value)) return false;
  const letterOrdinal = value.charCodeAt(0) - 64;
  const payloadDigits = [
    Math.floor(letterOrdinal / 10),
    letterOrdinal % 10,
    Number(value[1]),
    Number(value[2]),
    Number(value[3]),
    Number(value[4]),
    Number(value[5]),
    Number(value[6]),
    Number(value[7]),
    Number(value[8]),
  ];
  let sum = 0;
  for (let index = 0; index < 10; index++) {
    const weight = index % 2 === 0 ? 1 : 2;
    sum += luhnDigitSum(payloadDigits[index]! * weight);
  }
  return sum % 10 !== Number(value[9]);
}

/**
 * German Lebenslange Arztnummer (LANR, KBV Richtlinie nach § 75 Abs. 7 SGB V)
 * and Zahnarztnummer (ZANR): 9 digits where the 7th digit is the Modulo-10
 * check digit `(10 - (sum % 10)) % 10` over digits 1..6 weighted `[4, 9, 4, 9, 4, 9]`.
 */
export function hasInvalidLanrCheckDigit(value: string): boolean {
  if (!/^[0-9]{9}$/.test(value)) return false;
  let sum = 0;
  for (let index = 0; index < 6; index++) {
    const weight = index % 2 === 0 ? 4 : 9;
    sum += Number(value[index]) * weight;
  }
  const expected = (10 - (sum % 10)) % 10;
  return expected !== Number(value[6]);
}

/**
 * German Institutionskennzeichen (IKNR per § 293 SGB V / ARGE-IK):
 * 9 digits where the 9th digit equals `sum % 10` of Luhn digit-sums over
 * positions 3..8 (`value[2..7]`) weighted `[2, 1, 2, 1, 2, 1]` left-to-right.
 */
export function hasInvalidIknrCheckDigit(value: string): boolean {
  if (!/^[0-9]{9}$/.test(value)) return false;
  let sum = 0;
  for (let offset = 0; offset < 6; offset++) {
    const weight = offset % 2 === 0 ? 2 : 1;
    sum += luhnDigitSum(Number(value[offset + 2]) * weight);
  }
  return sum % 10 !== Number(value[8]);
}

/**
 * Austrian Sozialversicherungsnummer (SVNR, `urn:oid:1.2.40.0.10.1.4.3.1`):
 * 10 digits where the 4th digit (`value[3]`) is the Modulo-11 check digit
 * with weights `[3, 7, 9, 0, 5, 8, 4, 2, 1, 6]`; a remainder of 10 is unassignable.
 */
export function hasInvalidAtSvnrCheckDigit(value: string): boolean {
  if (!/^[0-9]{10}$/.test(value)) return false;
  let sum = 0;
  for (let index = 0; index < 10; index++) {
    sum += Number(value[index]) * AT_SVNR_WEIGHTS[index]!;
  }
  const remainder = sum % 11;
  return remainder === 10 || remainder !== Number(value[3]);
}

/**
 * German Betriebsstättennummer (BSNR, KBV `KBV_NS_Base_BSNR`):
 * strictly 9 numeric digits (`^[0-9]{9}$`).
 */
export function hasInvalidBsnrFormat(value: string): boolean {
  return !/^[0-9]{9}$/.test(value);
}

/**
 * Swiss AHV / NAVS13 social security number (`urn:oid:2.16.756.5.32`):
 * accepts canonical dotted `756.xxxx.xxxx.xy` or compact 13-digit `756xxxxxxxxxy`.
 */
export function hasInvalidChAhvFormat(value: string): boolean {
  return !CH_AHV_FORMATTED_PATTERN.test(value) && !CH_AHV_COMPACT_PATTERN.test(value);
}

/**
 * Swiss AHV / NAVS13 (`urn:oid:2.16.756.5.32`):
 * EAN-13 / GS1 Modulo-10 check digit on the 13 digits starting with country prefix `756`.
 */
export function hasInvalidChAhvCheckDigit(value: string): boolean {
  if (hasInvalidChAhvFormat(value)) return false;
  const digits = value.replaceAll('.', '');
  return gs1Mod10CheckDigit(digits.slice(0, 12)) !== Number(digits[12]);
}

/**
 * Swiss EPR Patient Identification Number (EPR-SPID, `urn:oid:2.16.756.5.30.1.127.3.10.3`):
 * 18-digit GS1 Global Service Relation Number (GSRN) starting with prefix `76133761`.
 */
export function hasInvalidChEprSpidFormat(value: string): boolean {
  return !CH_EPR_SPID_PATTERN.test(value);
}

/**
 * Swiss EPR-SPID (`urn:oid:2.16.756.5.30.1.127.3.10.3`):
 * 18-digit GS1 Modulo-10 check digit over the leading 17 digits.
 */
export function hasInvalidChEprSpidCheckDigit(value: string): boolean {
  if (!CH_EPR_SPID_PATTERN.test(value)) return false;
  return gs1Mod10CheckDigit(value.slice(0, 17)) !== Number(value[17]);
}

/**
 * Swiss Global Location Number (GLN, `urn:oid:2.51.1.3`):
 * strictly 13 numeric digits (`^[0-9]{13}$`).
 */
export function hasInvalidChGlnFormat(value: string): boolean {
  return !CH_GLN_PATTERN.test(value);
}

/**
 * Swiss Global Location Number (GLN, `urn:oid:2.51.1.3`):
 * 13-digit GS1 Modulo-10 check digit over the leading 12 digits.
 */
export function hasInvalidChGlnCheckDigit(value: string): boolean {
  if (!CH_GLN_PATTERN.test(value)) return false;
  return gs1Mod10CheckDigit(value.slice(0, 12)) !== Number(value[12]);
}

/**
 * Swiss Zahlstellenregister-Nummer (ZSR, `urn:oid:2.16.756.5.30.1.123.100.2.1.1`
 * or `https://www.sasis.ch/zsr`): 1 uppercase letter followed by 6 digits (`^[A-Z][0-9]{6}$`).
 */
export function hasInvalidChZsrFormat(value: string): boolean {
  return !CH_ZSR_PATTERN.test(value);
}

/**
 * Israeli Teudat Zehut (`http://fhir.health.gov.il/identifier/il-national-id`):
 * strictly 9 left-zero-padded numeric digits (`^[0-9]{9}$`).
 */
export function hasInvalidIlNationalIdFormat(value: string): boolean {
  return !/^[0-9]{9}$/.test(value);
}

/**
 * Israeli Teudat Zehut (`http://fhir.health.gov.il/identifier/il-national-id`):
 * 9-digit left-zero-padded Luhn Modulo-10 check digit over weights `[1,2,1,2,1,2,1,2,1]`
 * where the total digit-sum across all 9 positions satisfies `sum % 10 === 0`.
 */
export function hasInvalidIlNationalIdCheckDigit(value: string): boolean {
  if (!/^[0-9]{9}$/.test(value)) return false;
  let sum = 0;
  for (let index = 0; index < 9; index++) {
    const weight = index % 2 === 0 ? 1 : 2;
    sum += luhnDigitSum(Number(value[index]) * weight);
  }
  return sum % 10 !== 0;
}

/**
 * Validate `assigner.identifier.system` on German GKV/PKV KVNR (`kvid-10`)
 * identifiers: when `assigner.identifier` is present, its `system` must be
 * `http://fhir.de/sid/arge-ik/iknr` (Institutionskennzeichen / ARGE-IK).
 */
export function validateKvnrAssignerIdentifierSystem(
  identifier: unknown,
): DachIdentifierCheckDigitViolation | undefined {
  if (!isPlainRecord(identifier)) return undefined;
  const system = identifier.system;
  if (system !== DE_GKV_KVNR_SYSTEM && system !== DE_PKV_KVNR_SYSTEM) return undefined;
  const assigner = isPlainRecord(identifier.assigner) ? identifier.assigner : undefined;
  const assignerIdentifier = assigner && isPlainRecord(assigner.identifier) ? assigner.identifier : undefined;
  if (!assignerIdentifier) return undefined;

  const kvnrLabel = system === DE_GKV_KVNR_SYSTEM ? 'GKV KVNR' : 'PKV KVNR';
  const assignerSystem = typeof assignerIdentifier.system === 'string'
    ? assignerIdentifier.system.trim()
    : '';
  if (!assignerSystem) {
    return {
      kind: 'de-kvnr',
      reason: 'kvnr-assigner-system-missing',
      pathSuffix: 'assigner.identifier.system',
      message: `${kvnrLabel} identifier requires assigner.identifier.system '${DE_ARGE_IKNR_SYSTEM}' when assigner.identifier is present`,
      fixHint: `Set assigner.identifier.system to '${DE_ARGE_IKNR_SYSTEM}' for the issuing payer Institutionskennzeichen (IKNR).`,
    };
  }
  if (assignerSystem !== DE_ARGE_IKNR_SYSTEM) {
    return {
      kind: 'de-kvnr',
      reason: 'kvnr-assigner-system-invalid',
      pathSuffix: 'assigner.identifier.system',
      message: `${kvnrLabel} identifier assigner.identifier.system must be '${DE_ARGE_IKNR_SYSTEM}', found '${assignerSystem}'`,
      fixHint: `Use '${DE_ARGE_IKNR_SYSTEM}' as assigner.identifier.system for the 9-digit ARGE-IK Institutionskennzeichen.`,
    };
  }
  return undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Validate statutory DACH healthcare identifier check digits and formats
 * strictly keyed by official canonical `Identifier.system` URIs.
 */
export function validateDachIdentifierCheckDigit(
  system: string,
  value: string,
): DachIdentifierCheckDigitViolation | undefined {
  switch (system) {
    case DE_GKV_KVNR_SYSTEM:
    case DE_PKV_KVNR_SYSTEM:
      if (!hasInvalidKvnrCheckDigit(value)) return undefined;
      return {
        kind: 'de-kvnr',
        reason: 'kvnr-check-digit',
        message: `KVNR '${value}' has an invalid modulo 10 check digit (§ 290 SGB V)`,
        fixHint: 'Verify the 10-character KVNR against the insured person record; modifying the 10th check digit alone does not establish a valid insurance identifier.',
      };
    case DE_KBV_LANR_SYSTEM:
      if (!hasInvalidLanrCheckDigit(value)) return undefined;
      return {
        kind: 'de-lanr',
        reason: 'lanr-check-digit',
        message: `LANR '${value}' has an invalid modulo 10 check digit at position 7 (KBV § 75 Abs. 7 SGB V)`,
        fixHint: 'Verify the 9-digit LANR against the KBV physician directory; position 7 is a weighted [4,9,4,9,4,9] modulo 10 check digit over digits 1..6.',
      };
    case DE_KBV_BSNR_SYSTEM:
      if (!hasInvalidBsnrFormat(value)) return undefined;
      return {
        kind: 'de-bsnr',
        reason: 'bsnr-format',
        message: `BSNR '${value}' must be a 9-digit numeric identifier (KBV_NS_Base_BSNR)`,
        fixHint: 'Verify the 9-digit Betriebsstättennummer against the KBV practice directory.',
      };
    case DE_KZBV_ZANR_SYSTEM:
      if (!hasInvalidLanrCheckDigit(value)) return undefined;
      return {
        kind: 'de-zanr',
        reason: 'zanr-check-digit',
        message: `ZANR '${value}' has an invalid modulo 10 check digit at position 7`,
        fixHint: 'Verify the 9-digit ZANR against the KZBV dentist directory; position 7 is a weighted [4,9,4,9,4,9] modulo 10 check digit over digits 1..6.',
      };
    case DE_ARGE_IKNR_SYSTEM:
      if (!hasInvalidIknrCheckDigit(value)) return undefined;
      return {
        kind: 'de-iknr',
        reason: 'iknr-check-digit',
        message: `IKNR '${value}' has an invalid ARGE-IK modulo 10 check digit (§ 293 SGB V)`,
        fixHint: 'Verify the 9-digit Institutionskennzeichen against the ARGE-IK directory; position 9 is the Luhn modulo 10 check digit over positions 3..8.',
      };
    case AT_SVNR_SYSTEM:
      if (!hasInvalidAtSvnrCheckDigit(value)) return undefined;
      return {
        kind: 'at-svnr',
        reason: 'at-svnr-check-digit',
        message: `Austrian SVNR '${value}' has an invalid modulo 11 check digit at position 4`,
        fixHint: 'Verify the 10-digit Austrian Sozialversicherungsnummer; position 4 is the weighted modulo 11 check digit (remainder 10 is unassigned).',
      };
    case CH_AHV_SYSTEM:
      if (hasInvalidChAhvFormat(value)) {
        return {
          kind: 'ch-ahv',
          reason: 'ch-ahv-format',
          message: `Swiss AHV / NAVS13 '${value}' must match '756.xxxx.xxxx.xy' or 13 digits starting with '756'`,
          fixHint: "Format the Swiss AHV-13 (NAVS13) identifier as '756.xxxx.xxxx.xy' or 13 digits starting with '756' with a valid EAN-13 modulo 10 check digit.",
        };
      }
      if (!hasInvalidChAhvCheckDigit(value)) return undefined;
      return {
        kind: 'ch-ahv',
        reason: 'ch-ahv-check-digit',
        message: `Swiss AHV / NAVS13 '${value}' has an invalid EAN-13 modulo 10 check digit`,
        fixHint: 'Verify the 13-digit Swiss AHV / NAVS13 number against the insured person record; the 13th digit is the EAN-13 modulo 10 check digit over the first 12 digits.',
      };
    case CH_EPR_SPID_SYSTEM:
      if (hasInvalidChEprSpidFormat(value)) {
        return {
          kind: 'ch-epr-spid',
          reason: 'ch-epr-spid-format',
          message: `Swiss EPR-SPID '${value}' must be an 18-digit numeric GS1 GSRN starting with '76133761'`,
          fixHint: "Provide an 18-digit Swiss EPR-SPID matching '^76133761[0-9]{10}$' including the trailing GS1 modulo 10 check digit.",
        };
      }
      if (!hasInvalidChEprSpidCheckDigit(value)) return undefined;
      return {
        kind: 'ch-epr-spid',
        reason: 'ch-epr-spid-check-digit',
        message: `Swiss EPR-SPID '${value}' has an invalid GS1 modulo 10 check digit`,
        fixHint: 'Verify the 18-digit Swiss EPR-SPID against the UPI / EPR patient identification service; the 18th digit is the GS1 modulo 10 check digit over the first 17 digits.',
      };
    case CH_GLN_SYSTEM:
      if (hasInvalidChGlnFormat(value)) {
        return {
          kind: 'ch-gln',
          reason: 'ch-gln-format',
          message: `Swiss GLN '${value}' must be a 13-digit numeric GS1 Global Location Number`,
          fixHint: 'Provide a 13-digit numeric GLN (^[0-9]{13}$) including the trailing GS1 modulo 10 check digit.',
        };
      }
      if (!hasInvalidChGlnCheckDigit(value)) return undefined;
      return {
        kind: 'ch-gln',
        reason: 'ch-gln-check-digit',
        message: `Swiss GLN '${value}' has an invalid GS1 modulo 10 check digit`,
        fixHint: 'Verify the 13-digit GLN against the Swiss MedReg / RefData registry; the 13th digit is the GS1 modulo 10 check digit over the first 12 digits.',
      };
    case CH_ZSR_SYSTEM:
    case CH_ZSR_URL_SYSTEM:
      if (!hasInvalidChZsrFormat(value)) return undefined;
      return {
        kind: 'ch-zsr',
        reason: 'ch-zsr-format',
        message: `Swiss ZSR '${value}' must match '[A-Z][0-9]{6}' (1 uppercase letter followed by 6 digits)`,
        fixHint: "Provide a valid 7-character SASIS ZSR number matching '^[A-Z][0-9]{6}$' (e.g., 'A000001').",
      };
    case IL_NATIONAL_ID_SYSTEM:
      if (hasInvalidIlNationalIdFormat(value)) {
        return {
          kind: 'il-national-id',
          reason: 'il-national-id-format',
          message: `Israeli Teudat Zehut '${value}' must be a 9-digit left-zero-padded numeric identifier`,
          fixHint: 'Left-pad shorter Israeli ID numbers with leading zeros to 9 digits (^[0-9]{9}$) including the Luhn modulo 10 check digit.',
        };
      }
      if (!hasInvalidIlNationalIdCheckDigit(value)) return undefined;
      return {
        kind: 'il-national-id',
        reason: 'il-national-id-check-digit',
        message: `Israeli Teudat Zehut '${value}' has an invalid Luhn modulo 10 check digit`,
        fixHint: 'Verify the 9-digit left-zero-padded Israeli Teudat Zehut; the 9th digit must satisfy the Luhn modulo 10 check over weights [1,2,1,2,1,2,1,2,1].',
      };
    default:
      return undefined;
  }
}

/**
 * Run all statutory DACH identifier checks (check digit / format + KVNR assigner IKNR system)
 * on a FHIR `Identifier` object.
 */
export function validateDachIdentifier(identifier: unknown): DachIdentifierCheckDigitViolation[] {
  if (!isPlainRecord(identifier) || typeof identifier.system !== 'string') return [];
  const violations: DachIdentifierCheckDigitViolation[] = [];
  if (typeof identifier.value === 'string') {
    const valueViolation = validateDachIdentifierCheckDigit(identifier.system, identifier.value);
    if (valueViolation) violations.push(valueViolation);
  }
  const assignerViolation = validateKvnrAssignerIdentifierSystem(identifier);
  if (assignerViolation) violations.push(assignerViolation);
  return violations;
}
