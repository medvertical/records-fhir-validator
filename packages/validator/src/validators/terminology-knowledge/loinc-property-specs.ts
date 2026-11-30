import { convertUcumValue } from '../ucum-quantity-conversion.js';
import { getDefaultUcumCodeValidator, ucumCodeHasAnnotation } from '../ucum-validator.js';

export interface LoincPropertySpec {
  abbrev: string;
  label: string;
  canonicalUnit: string;
  dimensionless?: boolean;
}

/**
 * Authoritative LOINC Property Part (`LP*`) codes verified against
 * `https://tx.fhir.org/r4/CodeSystem/$lookup?system=http://loinc.org&code=<LP>`.
 *
 * Intentionally omitted ambiguous or arbitrary-unit properties:
 * - `LP6852-0` (`Ratio`): spans heterogeneous dimensions (e.g. BMI `kg/m2`, `mg/mmol{creat}`)
 * - `LP443406-6` (`DistWidth`): spans `%` (`788-0` RDW) and `fL` (`115742-9` RDW-SD)
 * - `LP6835-5` (`Naric`): spans microscopy fields (`/[HPF]`, `/[LPF]`) and physical inverse area
 * - `LP6773-8` (`ACnc`): arbitrary UCUM units (`[IU]/L`, `m[IU]/L`) are non-convertible in UCUM
 * - `LP6787-8` (`ArVRat`): eGFR written as `mL/min/{1.73_m2}` (L/s) or `mL/min/1.73.m2` (m/s)
 * Those properties rely on the high-precision `EXAMPLE_UCUM_UNITS` fallback instead.
 */
export const LOINC_PROPERTY_SPECS: Record<string, LoincPropertySpec> = {
  'LP6827-2': { abbrev: 'MCnc', label: 'mass concentration', canonicalUnit: 'mg/dL' },
  'LP6860-3': { abbrev: 'SCnc', label: 'substance concentration', canonicalUnit: 'mmol/L' },
  'LP6836-3': { abbrev: 'NCnc', label: 'number concentration', canonicalUnit: '1/L' },
  'LP6831-4': { abbrev: 'MFr', label: 'a ratio or fraction', canonicalUnit: '1', dimensionless: true },
  'LP6866-0': { abbrev: 'SFr', label: 'a ratio or fraction', canonicalUnit: '1', dimensionless: true },
  'LP6838-9': { abbrev: 'NFr', label: 'a ratio or fraction', canonicalUnit: '1', dimensionless: true },
  'LP6891-8': { abbrev: 'VFr', label: 'a ratio or fraction', canonicalUnit: '1', dimensionless: true },
  'LP6834-8': { abbrev: 'MRto', label: 'a ratio or fraction', canonicalUnit: '1', dimensionless: true },
  'LP6868-6': { abbrev: 'SRto', label: 'a ratio or fraction', canonicalUnit: '1', dimensionless: true },
  'LP6791-0': { abbrev: 'CRto', label: 'a ratio or fraction', canonicalUnit: '1', dimensionless: true },
  'LP6841-3': { abbrev: 'Num', label: 'a count or number', canonicalUnit: '1', dimensionless: true },
  'LP21276-8': { abbrev: 'RelTime', label: 'a relative time ratio', canonicalUnit: '1', dimensionless: true },
  'LP443402-5': { abbrev: 'SpGrav', label: 'specific gravity', canonicalUnit: '1', dimensionless: true },
  'LP6789-4': { abbrev: 'CCnc', label: 'catalytic concentration', canonicalUnit: 'U/L' },
  'LP6826-4': { abbrev: 'Mass', label: 'mass', canonicalUnit: 'g' },
  'LP6809-0': { abbrev: 'EntMass', label: 'entitic mass', canonicalUnit: 'g' },
  'LP443404-1': { abbrev: 'EntMCnc', label: 'entitic mass concentration', canonicalUnit: 'mg/dL' },
  'LP6822-3': { abbrev: 'Len', label: 'length', canonicalUnit: 'm' },
  'LP6782-9': { abbrev: 'Area', label: 'area', canonicalUnit: 'm2' },
  'LP6872-8': { abbrev: 'Temp', label: 'temperature', canonicalUnit: 'Cel' },
  'LP6847-0': { abbrev: 'Pres', label: 'pressure', canonicalUnit: 'mm[Hg]' },
  'LP6845-4': { abbrev: 'PPres', label: 'partial pressure', canonicalUnit: 'mm[Hg]' },
  'LP6879-3': { abbrev: 'Time', label: 'time', canonicalUnit: 's' },
  'LP6880-1': { abbrev: 'TimeDif', label: 'time difference', canonicalUnit: 's' },
  'LP6893-4': { abbrev: 'Vol', label: 'volume', canonicalUnit: 'L' },
  'LP6810-8': { abbrev: 'EntVol', label: 'entitic volume', canonicalUnit: 'L' },
  'LP443407-4': { abbrev: 'EntMeanVol', label: 'entitic mean volume', canonicalUnit: 'L' },
  'LP6888-4': { abbrev: 'Vel', label: 'velocity', canonicalUnit: 'm/s' },
  'LP6839-7': { abbrev: 'NRat', label: 'number rate', canonicalUnit: '1/s' },
  'LP6833-0': { abbrev: 'MRat', label: 'mass rate', canonicalUnit: 'g/s' },
  'LP6867-8': { abbrev: 'SRat', label: 'substance rate', canonicalUnit: 'mol/s' },
  'LP6895-9': { abbrev: 'VRat', label: 'volume rate', canonicalUnit: 'L/s' },
  'LP70220-6': { abbrev: 'LsCnc', label: 'logarithmic substance concentration (pH)', canonicalUnit: '[pH]' },
};

/** LOINC Property Part `-` (panel / grouping codes without a single measured property). */
export const LOINC_PROPERTY_NONE = 'LP6769-6';

/** LOINC Scale Part `-` (panel / grouping codes without a single result scale). */
export const LOINC_SCALE_NONE = 'LP7747-1';

/**
 * Verified LOINC `PANEL.*` Class Part codes from `tx.fhir.org`.
 * Health Samurai Termbox returns LOINC Part codes in `CLASS` (e.g. `LP31904-3`
 * for `PANEL.VITALS`) and omits `PanelType`.
 */
export const LOINC_PANEL_CLASS_PARTS: ReadonlySet<string> = new Set([
  'LP29682-9',  // PANEL.ABXBACT
  'LP267194-1', // PANEL.ADMIN
  'LP33267-3',  // PANEL.ALLERGY
  'LP189424-7', // PANEL.APTA
  'LP66376-2',  // PANEL.ART
  'LP212320-8', // PANEL.ATTACH.MOD
  'LP33028-9',  // PANEL.BDYTMP
  'LP31894-6',  // PANEL.BLDBK
  'LP345096-4', // PANEL.BLDBK.GENOTYPE
  'LP31907-6',  // PANEL.BP
  'LP31905-0',  // PANEL.CARDIAC
  'LP36900-6',  // PANEL.CELLMARK
  'LP31895-3',  // PANEL.CHAL
  'LP7834-7',   // PANEL.CHEM
  'LP94654-8',  // PANEL.CLIN
  'LP267622-1', // PANEL.CLIN.RISK
  'LP437545-9', // PANEL.CLIN.VET
  'LP31893-8',  // PANEL.COAG
  'LP57530-5',  // PANEL.CV
  'LP36380-1',  // PANEL.DEVICES
  'LP96828-6',  // PANEL.DOC
  'LP29683-7',  // PANEL.DRUG/TOX
  'LP93489-0',  // PANEL.ED
  'LP97037-3',  // PANEL.EYE
  'LP36844-6',  // PANEL.FERT
  'LP33030-5',  // PANEL.FUNCTION
  'LP33024-8',  // PANEL.H&P
  'LP71800-4',  // PANEL.HEDIS
  'LP7833-9',   // PANEL.HEM/BC
  'LP36817-2',  // PANEL.HLA
  'LP184353-3', // PANEL.HL7.CCDA
  'LP111373-9', // PANEL.HL7.CYTOGEN
  'LP70592-8',  // PANEL.HL7.GENETICS
  'LP171373-6', // PANEL.HNA
  'LP65574-3',  // PANEL.HPA
  'LP186239-2', // PANEL.IEEE ROSETTA
  'LP31906-8',  // PANEL.IO
  'LP241884-8', // PANEL.MEDS
  'LP7835-4',   // PANEL.MICRO
  'LP67155-9',  // PANEL.MISC
  'LP62072-1',  // PANEL.MOLPATH
  'LP411304-1', // PANEL.MOLPATH.PHARMG
  'LP134033-2', // PANEL.NEMSIS
  'LP62408-7',  // PANEL.NEONAT
  'LP429497-3', // PANEL.NEURO
  'LP185383-9', // PANEL.NUTRITION&DIET
  'LP33029-7',  // PANEL.OB.US
  'LP453320-6', // PANEL.OBGYN
  'LP7836-2',   // PANEL.OBS
  'LP186996-7', // PANEL.ONCO
  'LP116676-0', // PANEL.PATH
  'LP63173-6',  // PANEL.PATIENT SAFETY
  'LP95319-7',  // PANEL.PHENX
  'LP94734-8',  // PANEL.PHR
  'LP145628-6', // PANEL.PULM
  'LP66342-4',  // PANEL.RAD
  'LP7837-0',   // PANEL.SERO
  'LP135665-0', // PANEL.SPEC
  'LP212450-3', // PANEL.SURG
  'LP101817-7', // PANEL.TIMP
  'LP264341-1', // PANEL.TRAUMA
  'LP57531-3',  // PANEL.TUMRRGT
  'LP7838-8',   // PANEL.UA
  'LP234175-0', // PANEL.UPDRS
  'LP33027-1',  // PANEL.US.URO
  'LP93356-1',  // PANEL.VACCIN
  'LP31904-3',  // PANEL.VITALS
]);

const MICROSCOPY_FIELD_TOKENS = ['[HPF]', '[LPF]'] as const;

export function isUcumCompatible(code: string, spec: LoincPropertySpec): boolean {
  return areUcumUnitsCompatible(code, spec.canonicalUnit);
}

/**
 * Returns true when `code` is a valid, non-arbitrary UCUM unit expression that
 * `ucum-lhc` can dimensionally convert. Arbitrary units (`[IU]/L`, `m[IU]/L`,
 * `[CFU]/mL`) return false because UCUM forbids converting even an arbitrary
 * unit to a scaled form of itself.
 */
export function isConvertibleUcumUnit(code: string): boolean {
  if (!code) return false;
  const probe = code.startsWith('/') ? `1${code}` : `1.(${code})`;
  return convertUcumValue(1, code, probe) !== null;
}

/**
 * Checks dimensional compatibility between two UCUM unit codes, additionally
 * guarding UCUM microscopy field units (`[HPF]`, `[LPF]`) which UCUM defines
 * as dimensionless `1` — preventing false equivalence between `/[HPF]` and pure
 * annotations like `{#/area}` / `{#/HPF}` / `{[#/area]}` or `1`.
 */
export function areUcumUnitsCompatible(
  a: string,
  b: string,
  options?: { allowDifferentMicroscopyField?: boolean },
): boolean {
  if (a === b) return true;
  if (convertUcumValue(1, a, b) === null) return false;
  return microscopyFieldCompatible(a, b, Boolean(options?.allowDifferentMicroscopyField));
}

export interface ExampleUcumCheckResult {
  compatible: boolean;
  firstExample: string;
}

/**
 * High-precision fallback using LOINC `EXAMPLE_UCUM_UNITS` when `PROPERTY` is
 * absent from `LOINC_PROPERTY_SPECS` (e.g. `DistWidth` `LP443406-6`, `Naric`
 * `LP6835-5`, `Ratio` `LP6852-0`).
 *
 * Returns `null` (inconclusive — do not flag) unless:
 * 1. The observed code is a valid, convertible (non-arbitrary) UCUM expression,
 * 2. Every non-empty example token is a valid, convertible UCUM expression
 *    without `{...}` annotations (which can hide semantic denominators like
 *    `mL/min/{1.73_m2}` or `/{area}`).
 */
export function checkExampleUcumCompatibility(
  code: string,
  exampleUcumUnits: string | undefined,
): ExampleUcumCheckResult | null {
  if (!exampleUcumUnits) return null;
  const examples = exampleUcumUnits.split(';').map(s => s.trim()).filter(Boolean);
  if (examples.length === 0) return null;

  const ucumValidator = getDefaultUcumCodeValidator();
  if (!ucumValidator.validate(code).valid || !isConvertibleUcumUnit(code)) return null;

  for (const example of examples) {
    if (ucumCodeHasAnnotation(example)) return null;
    if (!ucumValidator.validate(example).valid || !isConvertibleUcumUnit(example)) return null;
  }

  const compatible = examples.some(example =>
    areUcumUnitsCompatible(code, example, { allowDifferentMicroscopyField: true }),
  );
  return { compatible, firstExample: examples[0] };
}

function microscopyFieldCompatible(a: string, b: string, allowDifferentField: boolean): boolean {
  const bareA = stripUcumAnnotations(a);
  const bareB = stripUcumAnnotations(b);
  const fieldsA = extractMicroscopyFields(bareA);
  const fieldsB = extractMicroscopyFields(bareB);
  if (fieldsA.length === 0 && fieldsB.length === 0) return true;
  if (fieldsA.length === 0 || fieldsB.length === 0) return false;
  if (allowDifferentField) return true;
  return fieldsA.length === fieldsB.length && fieldsA.every((f, idx) => f === fieldsB[idx]);
}

function stripUcumAnnotations(code: string): string {
  return code.includes('{') ? code.replace(/\{[^{}]*\}/g, '') : code;
}

function extractMicroscopyFields(bareCode: string): string[] {
  return MICROSCOPY_FIELD_TOKENS.filter(token => bareCode.includes(token));
}
