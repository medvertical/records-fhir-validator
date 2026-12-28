export type PharmaCodingKind =
  | 'de-pzn'
  | 'us-ndc'
  | 'de-icd10gm-extension';

export interface PharmaCodingViolation {
  readonly kind: PharmaCodingKind;
  readonly reason: string;
  readonly severity: 'error' | 'warning' | 'information';
  readonly message: string;
  readonly fixHint: string;
  readonly pathSuffix: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export const DE_PZN_SYSTEM = 'http://fhir.de/CodeSystem/ifa/pzn';
export const US_NDC_SYSTEM = 'http://hl7.org/fhir/sid/ndc';
export const DE_ICD10GM_BFARM_SYSTEM = 'http://fhir.de/CodeSystem/bfarm/icd-10-gm';
export const DE_ICD10GM_DIMDI_SYSTEM = 'http://fhir.de/CodeSystem/dimdi/icd-10-gm';
export const DE_ICD10GM_DIAGNOSESICHERHEIT_EXT_URL =
  'http://fhir.de/StructureDefinition/icd-10-gm-diagnosesicherheit';
export const DE_ICD10GM_SEITENLOKALISATION_EXT_URL =
  'http://fhir.de/StructureDefinition/seitenlokalisation';

export const DE_ICD10GM_DIAGNOSESICHERHEIT_CODES = ['G', 'V', 'Z', 'A'] as const;
export const DE_ICD10GM_SEITENLOKALISATION_CODES = ['R', 'L', 'B'] as const;

const DE_PZN_NUMERIC_PATTERN = /^[0-9]{7,8}$/;
const US_NDC_VALID_PATTERNS: readonly RegExp[] = [
  /^[0-9]{4}-[0-9]{4}-[0-9]{2}$/, // 10-digit FDA 4-4-2
  /^[0-9]{5}-[0-9]{3}-[0-9]{2}$/, // 10-digit FDA 5-3-2
  /^[0-9]{5}-[0-9]{4}-[0-9]{1}$/, // 10-digit FDA 5-4-1
  /^[0-9]{5}-[0-9]{4}-[0-9]{2}$/, // 11-digit CMS/HIPAA 5-4-2
  /^[0-9]{11}$/, // 11-digit unhyphenated CMS format
];
const US_NDC_AMBIGUOUS_10_DIGIT_PATTERN = /^[0-9]{10}$/;
const US_NDC_HYPHENATED_NUMERIC_PATTERN = /^[0-9]+(?:-[0-9]+)+$/;

const ALLOWED_DIAGNOSESICHERHEIT = new Set<string>(DE_ICD10GM_DIAGNOSESICHERHEIT_CODES);
const ALLOWED_SEITENLOKALISATION = new Set<string>(DE_ICD10GM_SEITENLOKALISATION_CODES);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * German IFA Pharmazentralnummer (PZN, `http://fhir.de/CodeSystem/ifa/pzn`):
 * Official IFA PZN-8 weighted Modulo-11 check (`d1*1 + d2*2 + ... + d7*7`).
 * Pre-2013 7-digit PZNs retain the same check digit when left-padded with `0`.
 * Remainder `10` cannot be assigned and is always invalid.
 */
export function hasInvalidDePznCheckDigit(code: string): boolean {
  if (!DE_PZN_NUMERIC_PATTERN.test(code)) return false;
  const digits = code.padStart(8, '0');
  let sum = 0;
  for (let index = 0; index < 7; index++) {
    sum += Number(digits[index]) * (index + 1);
  }
  const remainder = sum % 11;
  return remainder === 10 || remainder !== Number(digits[7]);
}

/**
 * US National Drug Code (NDC, `http://hl7.org/fhir/sid/ndc`):
 * accepts FDA 10-digit hyphenated formats (`4-4-2`, `5-3-2`, `5-4-1`),
 * CMS/HIPAA 11-digit hyphenated format (`5-4-2`), and 11-digit unhyphenated CMS format.
 */
export function hasInvalidUsNdcFormat(code: string): boolean {
  return !US_NDC_VALID_PATTERNS.some(pattern => pattern.test(code));
}

function validateDePznCoding(code: string): PharmaCodingViolation | undefined {
  if (!hasInvalidDePznCheckDigit(code)) return undefined;
  return {
    kind: 'de-pzn',
    reason: 'pzn-check-digit',
    severity: 'error',
    pathSuffix: 'code',
    message: `PZN '${code}' has an invalid modulo 11 check digit`,
    fixHint: 'Verify the intended product identifier against its source catalog; changing the check digit alone does not establish the intended product.',
    details: {
      code,
      system: DE_PZN_SYSTEM,
      reason: 'pzn-check-digit',
    },
  };
}

function validateUsNdcCoding(code: string): PharmaCodingViolation | undefined {
  if (!hasInvalidUsNdcFormat(code)) return undefined;

  if (US_NDC_AMBIGUOUS_10_DIGIT_PATTERN.test(code)) {
    return {
      kind: 'us-ndc',
      reason: 'us-ndc-ambiguous-unhyphenated',
      severity: 'error',
      pathSuffix: 'code',
      message: `US NDC '${code}' is a 10-digit unhyphenated code whose labeler-product-package segmentation (4-4-2, 5-3-2, or 5-4-1) is ambiguous`,
      fixHint: 'Provide either an explicit FDA 10-digit hyphenated NDC (4-4-2, 5-3-2, or 5-4-1) or the 11-digit CMS 5-4-2 format by zero-padding the short segment (4-4-2 -> 0XXXX-XXXX-XX, 5-3-2 -> XXXXX-0XXX-XX, 5-4-1 -> XXXXX-XXXX-0X).',
      details: {
        code,
        system: US_NDC_SYSTEM,
        reason: 'us-ndc-ambiguous-unhyphenated',
      },
    };
  }

  if (US_NDC_HYPHENATED_NUMERIC_PATTERN.test(code)) {
    const observedSegmentation = code.split('-').map(segment => String(segment.length)).join('-');
    return {
      kind: 'us-ndc',
      reason: 'us-ndc-segmentation-invalid',
      severity: 'error',
      pathSuffix: 'code',
      message: `US NDC '${code}' has invalid segmentation '${observedSegmentation}' (expected 10-digit 4-4-2, 5-3-2, 5-4-1 or 11-digit 5-4-2)`,
      fixHint: `Normalize the NDC from invalid segmentation '${observedSegmentation}' to a valid FDA 10-digit hyphenated format (4-4-2, 5-3-2, or 5-4-1) or 11-digit CMS format (5-4-2 hyphenated or 11 unhyphenated digits).`,
      details: {
        code,
        system: US_NDC_SYSTEM,
        reason: 'us-ndc-segmentation-invalid',
        observedSegmentation,
      },
    };
  }

  return {
    kind: 'us-ndc',
    reason: 'us-ndc-format',
    severity: 'error',
    pathSuffix: 'code',
    message: `US NDC '${code}' is not a valid 10-digit hyphenated (4-4-2, 5-3-2, 5-4-1) or 11-digit (5-4-2 or 11-digit unhyphenated) NDC`,
    fixHint: 'Format the US NDC as an FDA 10-digit hyphenated code (4-4-2, 5-3-2, or 5-4-1) or a CMS 11-digit code (5-4-2 hyphenated or 11 digits without hyphens).',
    details: {
      code,
      system: US_NDC_SYSTEM,
      reason: 'us-ndc-format',
    },
  };
}

function validateDeIcd10GmExtensions(
  coding: Record<string, unknown>,
  system: string,
): PharmaCodingViolation[] {
  if (!Array.isArray(coding.extension)) return [];
  const violations: PharmaCodingViolation[] = [];

  for (let index = 0; index < coding.extension.length; index++) {
    const extension = coding.extension[index];
    if (!isPlainRecord(extension) || typeof extension.url !== 'string') continue;

    if (extension.url === DE_ICD10GM_DIAGNOSESICHERHEIT_EXT_URL) {
      const valueCoding = isPlainRecord(extension.valueCoding) ? extension.valueCoding : undefined;
      if (!valueCoding || typeof valueCoding.code !== 'string') continue;
      if (!ALLOWED_DIAGNOSESICHERHEIT.has(valueCoding.code)) {
        violations.push({
          kind: 'de-icd10gm-extension',
          reason: 'icd10gm-diagnosesicherheit-invalid',
          severity: 'error',
          pathSuffix: `extension[${index}].valueCoding.code`,
          message: `ICD-10-GM Diagnosesicherheit code '${valueCoding.code}' must be one of G, V, Z, A`,
          fixHint: "Use a valid KBV ICD-10-GM Diagnosesicherheit code: 'G' (gesichert), 'V' (Verdacht), 'Z' (Zustand nach), or 'A' (Ausschluss).",
          details: {
            code: valueCoding.code,
            system,
            extensionUrl: extension.url,
            allowedCodes: [...DE_ICD10GM_DIAGNOSESICHERHEIT_CODES],
            reason: 'icd10gm-diagnosesicherheit-invalid',
          },
        });
      }
      continue;
    }

    if (extension.url === DE_ICD10GM_SEITENLOKALISATION_EXT_URL) {
      const valueCoding = isPlainRecord(extension.valueCoding) ? extension.valueCoding : undefined;
      if (!valueCoding || typeof valueCoding.code !== 'string') continue;
      if (!ALLOWED_SEITENLOKALISATION.has(valueCoding.code)) {
        violations.push({
          kind: 'de-icd10gm-extension',
          reason: 'icd10gm-seitenlokalisation-invalid',
          severity: 'error',
          pathSuffix: `extension[${index}].valueCoding.code`,
          message: `ICD-10-GM Seitenlokalisation code '${valueCoding.code}' must be one of R, L, B`,
          fixHint: "Use a valid KBV ICD-10-GM Seitenlokalisation code: 'R' (rechts), 'L' (links), or 'B' (beiderseits).",
          details: {
            code: valueCoding.code,
            system,
            extensionUrl: extension.url,
            allowedCodes: [...DE_ICD10GM_SEITENLOKALISATION_CODES],
            reason: 'icd10gm-seitenlokalisation-invalid',
          },
        });
      }
    }
  }

  return violations;
}

/**
 * Validate pharmaceutical and clinical coding integrity (DE PZN Modulo-11,
 * US NDC format/segmentation, and DE ICD-10-GM Diagnosesicherheit / Seitenlokalisation
 * extensions) on a FHIR `Coding` object.
 */
export function validatePharmaCoding(coding: unknown): PharmaCodingViolation[] {
  if (!isPlainRecord(coding) || typeof coding.system !== 'string') return [];

  switch (coding.system) {
    case DE_PZN_SYSTEM: {
      if (typeof coding.code !== 'string') return [];
      const violation = validateDePznCoding(coding.code);
      return violation ? [violation] : [];
    }
    case US_NDC_SYSTEM: {
      if (typeof coding.code !== 'string') return [];
      const violation = validateUsNdcCoding(coding.code);
      return violation ? [violation] : [];
    }
    case DE_ICD10GM_BFARM_SYSTEM:
    case DE_ICD10GM_DIMDI_SYSTEM:
      return validateDeIcd10GmExtensions(coding, coding.system);
    default:
      return [];
  }
}
