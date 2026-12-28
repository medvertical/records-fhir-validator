import type { ValidationIssue } from '@records-fhir/validation-types';
import type { ElementDefinition, StructureDefinition } from '../structure-definition-types.js';
import { createValidationIssue } from '../../issues/index.js';
import { logger } from '../../logger.js';
import { KNOWN_FHIR_RESOURCE_TYPES } from '../../reference/reference-resource-types.js';
import { createTerminologyIssue } from '../../terminology/terminology-provider.js';
import { createSafeValidationFailureMessage, getErrorMessage, validationFailureMetadata } from '../../utils/sensitive-logging-metadata.js';
import type { CodeSystemValidationIssue, CodeSystemValidationResult } from '../../validators/code-system-validation-evidence.js';
import { displayUnverifiedIssue, extractAcceptedDisplays, hasAuthoritativeDisplayMismatch, normalizeDisplay, sourceDisplaysEquivalent } from '../../validators/terminology-api-cache.js';

export { extractAcceptedDisplays } from '../../validators/terminology-api-cache.js';

// Each LOINC code maps to accepted designations, not just the current
// Long Common Name: per HL7 validator convention a resource without a language
// matches ANY designation (any language, shortnames and former names included).
// Former names cover prior LOINC releases too — e.g. the document-section
// '<X> Narrative' LCNs that LOINC 2.78 renamed to '<X> note', which official
// IG examples (hl7.fhir.eu.hdr ballot) still carry. Sets below were verified
// against tx.fhir.org LOINC $lookup/$validate-code on versions 2.82 and 2.77;
// Comparison ignores case and formatting punctuation, preserving result grades.
const KNOWN_LOINC_DISPLAYS: Record<string, string[]> = {
  '59408-5': [
    'Oxygen saturation in Arterial blood by Pulse oximetry',
    'SaO2 % BldA PulseOx',
  ],
  '3151-8': [
    'Inhaled oxygen flow rate',
    'Inhaled O2 flow rate',
    'Inhaled oxygen',
  ],
  '11369-6': [
    'History of Immunization note',
    'Hx of Immunization note',
    'History of Immunization Narrative',
    'Hx of Immunization',
  ],
  '30954-2': [
    'Relevant diagnostic tests/laboratory data note',
    'Relevant dx tests/lab data note',
    'Relevant diagnostic tests/laboratory data Narrative',
    'Relevant Dx tests/lab data',
  ],
  '8716-3': [
    'Vital signs note',
    'Vital signs',
  ],
  '29762-2': [
    'Social history note',
    'Social hx note',
    'Social history Narrative',
    'Social Hx',
  ],
  '60591-5': ['Patient summary Document', 'Patient Summary', 'Patient summary Doc'],
  '10160-0': ['History of Medication use Narrative', 'Hx of Medication use'],
  '10185-7': ['Hospital discharge procedure note', 'Hospital discharge procedures Narrative', 'Hospital dc px note'],
  '48765-2': ['Allergies and adverse reactions Document', 'Allergies &or adverse reactions Doc'],
  '11450-4': ['Problem list - Reported'],
  '47519-4': ['History of Procedures Document', 'Procedures Hx Doc'],
  '10162-6': ['History of pregnancies Narrative', 'Pregnancies Hx'],
  '51726-8': [
    'FDA product label NDC labeler code request',
    'FDA label NDC labeler code request',
  ],
  '59284-0': ['Consent Document', 'Consent', 'Patient Consent'],
};

const KNOWN_LOINC_GERMAN_DISPLAYS: Record<string, string[]> = {
  // 'Patient summary Document' is the en designation and is NOT accepted under a
  // de-* display language: $validate-code with displayLanguage=de-CH rejects it
  // and names 'Patient Summary'. Listing it here suppressed a real finding.
  '60591-5': ['Patient Summary', 'Patientenkurzakte - Dokument'],
  '10160-0': ['Medikationsanamnese - Freitext'],
  '48765-2': ['Allergien und unerwünschte Wirkungen - Dokument'],
  '11450-4': ['Problemliste - Berichtet'],
  '47519-4': ['Anamnese der Maßnahmen - Dokument'],
  '30954-2': [
    'Relevante diagnostische Tests/Laborergebnisse - Dokumentation',
    'Relevante diagnostische Tests/Labordaten - Freitext',
  ],
  '8716-3': ['Vitalparameter - Dokumentation', 'Vitalparameter'],
  '29762-2': ['Sozialanamnese - Dokumentation', 'Sozialanamnese - Freitext'],
  '10162-6': ['Anamnese früherer Schwangerschaften - Freitext'],
};

const KNOWN_EXTERNAL_DISPLAYS: Record<string, Record<string, string[]>> = {
  'http://terminology.hl7.org/CodeSystem/v2-0203': {
    PRN: ['Provider number'],
  },
  'http://hl7.org/fhir/sid/cvx': {
    '207': ['COVID-19, mRNA, LNP-S, PF, 100 mcg/0.5mL dose or 50 mcg/0.25mL dose'],
  },
  'http://ncicb.nci.nih.gov/xml/owl/EVS/Thesaurus.owl': {
    C73330: ['UNITED STATES AGENT'],
    C43360: ['manufacture'],
    C106643: ['Manufactures human prescription drug products'],
  },
  // SNOMED CT carries hundreds of thousands of designations per concept across
  // editions and languages. Nothing enumerable in this repository can stand for
  // that set, so the entries below confirm displays they recognise and never
  // refute the ones they do not (see REFUTING_DISPLAY_SYSTEMS).
  'http://snomed.info/sct': {
    // Positive compatibility hints only: SNOMED editions have additional
    // designations that this table cannot exhaustively enumerate.
    // 'Moderate' is the plain synonym $validate-code accepts for this concept
    // (server preferred display: 'Moderate severity'). Omitting it made this
    // table reject a display the terminology server allows.
    '6736007': ['Midgrade', 'Moderate', 'Moderate (severity modifier)', 'Moderate severity'],
    '322236009': [
      'Paracetamol 500mg tablet',
      'Acetaminophen 500mg tablet',
      'Acetaminophen 500 mg oral tablet',
    ],
    '329652003': ['Ibuprofen 200mg tablet'],
  },
};

/**
 * Systems whose entries above are curated as the complete designation set for
 * the codes they list, verified against tx.fhir.org. Only those may turn an
 * unrecognised display into an error; for every other system an unrecognised
 * display means this validator could not confirm it, which is a warning and
 * not a statement that the display is wrong.
 */
const REFUTING_DISPLAY_SYSTEMS = new Set(['http://loinc.org']);

export function displayTableCanRefute(system: unknown): boolean {
  return typeof system === 'string' && REFUTING_DISPLAY_SYSTEMS.has(system);
}

function ownLookup<T>(table: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

export function knownDisplaysForCode(
  system: unknown,
  code: unknown,
  language?: unknown,
): string[] | undefined {
  if (typeof system !== 'string' || typeof code !== 'string') return undefined;
  if (system === 'http://loinc.org') {
    return typeof language === 'string' && language.toLocaleLowerCase().startsWith('de')
      ? ownLookup(KNOWN_LOINC_GERMAN_DISPLAYS, code) ?? ownLookup(KNOWN_LOINC_DISPLAYS, code)
      : ownLookup(KNOWN_LOINC_DISPLAYS, code);
  }
  const externalSystem = ownLookup(KNOWN_EXTERNAL_DISPLAYS, system);
  return externalSystem ? ownLookup(externalSystem, code) : undefined;
}

export function isKnownCodeSystemConcept(system: unknown, code: unknown): boolean {
  if (typeof system !== 'string' || typeof code !== 'string') return false;
  return Boolean(
    knownDisplaysForCode(system, code) ||
    (system === 'http://loinc.org' && ownLookup(KNOWN_LOINC_GERMAN_DISPLAYS, code)),
  );
}

export function buildDisplayMismatchFixHint(
  system: string,
  code: string,
  display: string | undefined,
): string {
  const current = display ? ` '${display}'` : '';
  return `Replace display${current} with an accepted display for ${system}#${code}, or omit display and let the terminology consumer render it.`;
}

export function displaysEquivalent(expected: string | undefined, actual: string | undefined): boolean {
  if (!expected || !actual) return false;
  return normalizeDisplay(expected) === normalizeDisplay(actual);
}

export function anyDisplayEquivalent(expected: string[], actual: string | undefined): boolean {
  if (!actual) return false;
  return expected.some(display => displaysEquivalent(display, actual));
}

export function extractExpectedDisplay(message: string | undefined): string | undefined {
  return extractAcceptedDisplays(message)[0];
}

export function uniqueAcceptedDisplays(displays: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];

  for (const display of displays) {
    const key = normalizeDisplay(display);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    result.push(display);
  }

  return result;
}

export function validateKnownLoincDisplays(resource: unknown): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const resourceRecord = asRecord(resource);
  const root = typeof resourceRecord?.resourceType === 'string'
    ? resourceRecord.resourceType
    : 'Resource';
  const language = resourceRecord?.language;
  const ancestors = new WeakSet<object>();

  const visit = (value: unknown, path: string): void => {
    if (!value || typeof value !== 'object') return;
    if (ancestors.has(value)) return;
    ancestors.add(value);

    if (Array.isArray(value)) {
      value.forEach((item, index) => visit(item, `${path}[${index}]`));
      ancestors.delete(value);
      return;
    }

    const record = value as Record<string, unknown>;

    // Edition-specific validation belongs to the terminology resolver. In
    // particular, a short SNOMED synonym list cannot prove a display invalid.
    if (typeof record.code === 'string' && typeof record.display === 'string'
      && !record.version && record.system !== 'http://snomed.info/sct') {
      const allowedDisplays = knownDisplaysForCode(record.system, record.code, language);
      if (allowedDisplays && !anyDisplayEquivalent(allowedDisplays, record.display)) {
        const system = String(record.system);
        // Error severity matches the HL7 reference validator's default where
        // the designation set is complete (see the fhir-test-cases
        // bundle-duplicate-ids-not / bundle-with-contained Java baselines).
        // Where it is not, the table can only fail to recognise a display, and
        // saying which display is the valid one would be an invention.
        const canRefute = displayTableCanRefute(system);
        // When a German-language resource carries a valid default-language (en)
        // LOINC display, HL7 Java TerminologyEngine reports a language-mismatch
        // warning rather than a hard display error.
        const matchesDefaultLoincDisplay = system === 'http://loinc.org'
          && typeof language === 'string'
          && language.toLocaleLowerCase().startsWith('de')
          && anyDisplayEquivalent(ownLookup(KNOWN_LOINC_DISPLAYS, record.code) ?? [], record.display);
        issues.push(createTerminologyIssue({
          severity: canRefute && !matchesDefaultLoincDisplay ? 'error' : 'warning',
          code: 'terminology-display-mismatch',
          message: canRefute
            ? `Wrong Display Name '${record.display}' for ${system}#${record.code}. `
              + `Valid display is '${allowedDisplays[0]}'`
            : `Display '${record.display}' for ${system}#${record.code} is not among the `
              + `designations this validator carries offline, and ${system} designations `
              + 'cannot be enumerated here. Configure a terminology server to decide it.',
          path: `${path}.display`,
          details: {
            code: record.code,
            system,
            display: record.display,
            acceptedDisplays: allowedDisplays,
            fixHint: buildDisplayMismatchFixHint(system, record.code, record.display),
          },
        }));
      }
    }

    for (const [key, child] of Object.entries(record)) {
      if (root === 'Bundle' && key === 'resource' && /^Bundle\.entry\[\d+\]$/.test(path)) {
        continue;
      }
      visit(child, `${path}.${key}`);
    }
    ancestors.delete(value);
  };

  visit(resource, root);
  return issues;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

/** Remove duplicate quoted items from terminology server `Valid displays:` lists. */
export function deduplicateValidDisplaysMessage(message: string): string {
  const match = message.match(/^(.*?Valid displays(?::|\s+are)\s+)([\s\S]*)$/);
  if (!match) return message;
  const [, prefix, listPart] = match;
  let remaining = listPart.trim();
  const seen = new Set<string>();
  const uniqueItems: string[] = [];
  let trailing = '';

  while (remaining.startsWith("'")) {
    const item = remaining.match(/^'((?:[^']|(?<=\p{L})'(?=\p{L}))+)'(?:\s*\([A-Za-z0-9-]+\))?/u);
    if (!item) return message;
    const rawItem = item[0].replace(/\s+/g, ' ').trim();
    if (!seen.has(rawItem)) {
      seen.add(rawItem);
      uniqueItems.push(rawItem);
    }
    remaining = remaining.slice(item[0].length).trim();
    if (!remaining || remaining === '.' || /^\(for the language\(s\) '[^']*'\)\.?$/.test(remaining)) {
      trailing = remaining;
      break;
    }
    const separator = remaining.match(/^,\s*/);
    if (!separator) return message;
    remaining = remaining.slice(separator[0].length).trimStart();
    if (!remaining) return message;
  }

  if (uniqueItems.length === 0) return message;
  const suffix = trailing ? (trailing === '.' ? '.' : ` ${trailing}`) : '';
  return `${prefix}${uniqueItems.join(', ')}${suffix}`;
}

export interface CodingValue {
  system: string;
  code: string;
  display?: string;
  version?: string;
}

interface LoincCheckDigitDiagnostic {
  actualCheckDigit: string;
  expectedCheckDigit: string;
  suggestedCode: string;
  fixHint: string;
}

export function buildCodeSystemResultIssues(
  coding: CodingValue,
  result: CodeSystemValidationResult,
  path: string,
  index: number,
  isArrayInput: boolean,
  includeUnverified = true,
): ValidationIssue[] {
  if (result.reason === 'system-unresolvable' || result.reason === 'server-failure') {
    return buildInvalidCodeIssues(coding, result, path, index, isArrayInput);
  }
  const serverIssues = result.issues ?? [];
  return [
    ...(includeUnverified ? buildUnverifiedIssues(coding, result, path, index, isArrayInput) : []),
    ...serverIssues.filter(issue => issue.code === 'display-unverified').map(issue =>
      displayUnverifiedIssue(coding, resultPath(path, index, isArrayInput, 'display'), issue.message,
        issue.severity === 'information' ? 'information' : 'warning', result.displayLanguage)),
    ...buildDisplayIssues(coding, result, serverIssues, path, index, isArrayInput),
    ...buildInactiveIssues(coding, result, serverIssues, path, index, isArrayInput),
    ...buildRetiredIssues(coding, serverIssues, path, index, isArrayInput),
    ...buildDeprecatedIssues(coding, serverIssues, path, index, isArrayInput),
    ...buildInvalidCodeIssues(coding, result, path, index, isArrayInput),
  ];
}

function buildUnverifiedIssues(
  coding: CodingValue,
  result: CodeSystemValidationResult,
  path: string,
  index: number,
  isArrayInput: boolean,
): ValidationIssue[] {
  const incomplete = result.reason === 'code-unknown' && result.incompleteCodeSystem === true;
  if (!incomplete && !['remote-budget-exhausted', 'national-extension-unverified', 'delegation-disabled', 'no-server', 'circuit-open', 'snapshot-unavailable'].includes(result.reason ?? '')) {
    return [];
  }
  const codingPath = resultPath(path, index, isArrayInput, 'code');
  const nationalExtension = result.reason === 'national-extension-unverified';
  const delegationDisabled = result.reason === 'delegation-disabled';
  const snapshotUnavailable = result.reason === 'snapshot-unavailable';
  const unavailable = result.reason === 'no-server' || result.reason === 'circuit-open';
  return [createTerminologyIssue({
    severity: 'information',
    code: 'terminology-codesystem-unverified',
    message: incomplete
      ? `Code '${coding.code}' could not be verified in CodeSystem '${coding.system}'${coding.version ? ` version '${coding.version}'` : ''}; the local inventory is incomplete.`
      : snapshotUnavailable
      ? `The selected terminology snapshot has no complete authority for CodeSystem '${coding.system}'${coding.version ? ` version '${coding.version}'` : ''}; code '${coding.code}' remains unverified.`
      : unavailable
      ? result.message ?? 'CodeSystem membership was not verified because no eligible terminology server could be asked.'
      : delegationDisabled
      ? result.message ?? 'CodeSystem membership was not verified because terminology code validation delegation is disabled.'
      : nationalExtension
      ? result.message
        ?? `SNOMED national-extension code ${coding.system}#${coding.code} was not verified against the required national edition`
      : `Remote CodeSystem validation budget was exhausted; ${coding.system}#${coding.code} `
        + 'was not verified against the terminology server',
    path: codingPath,
    details: {
      code: coding.code,
      system: coding.system,
      ...(coding.version ? { codeSystemVersion: coding.version } : {}),
      ...(coding.display ? { display: coding.display } : {}),
      reason: incomplete ? 'codesystem-incomplete' : result.reason,
      validationComplete: false,
      validationStatus: 'incomplete',
      ...(incomplete ? { checkOutcome: 'unverified' } : {}),
      ...(coding.version ? { codeSystemVersion: coding.version } : {}),
      fixHint: incomplete
        ? 'Provide the exact complete CodeSystem edition or authoritative code validation; absence from a partial inventory does not prove an invalid code.'
        : snapshotUnavailable
        ? 'Acquire the required terminology authority and qualify a new snapshot before validating again.'
        : unavailable
        ? 'Provide a complete local CodeSystem, or configure an enabled terminology server for this FHIR release and validate again when it is available.'
        : delegationDisabled
        ? 'Provide a complete local CodeSystem or explicitly enable terminology code validation delegation.'
        : nationalExtension
        ? 'Configure a terminology server that contains the required SNOMED national edition.'
        : 'Increase maxRemoteCodeSystemValidations for deeper remote terminology evidence, or provide a local CodeSystem package/cache.',
    },
  })];
}

function buildDisplayIssues(
  coding: CodingValue,
  result: CodeSystemValidationResult,
  serverIssues: CodeSystemValidationIssue[],
  path: string,
  index: number,
  isArrayInput: boolean,
): ValidationIssue[] {
  const displayIssue = serverIssues.find(issue => issue.code === 'invalid-display' && issue.severity === 'error')
    ?? serverIssues.find(issue => issue.code === 'invalid-display' && issue.severity === 'warning')
    ?? serverIssues.find(issue => issue.code === 'invalid-display');
  if (!coding.display) return [];
  const expectedDisplay = result.display ?? extractExpectedDisplay(displayIssue?.message ?? result.message);
  // Unversioned compatibility hints cannot overrule this source's display evidence.
  const acceptedDisplays = uniqueAcceptedDisplays([
    ...(result.display ? [result.display] : []),
    ...extractAcceptedDisplays(displayIssue?.message ?? result.message),
  ]);
  if (
    !displayIssue
    || (!hasAuthoritativeDisplayMismatch(result) && (
      (expectedDisplay ? sourceDisplaysEquivalent(expectedDisplay, coding.display, coding) : false)
      || acceptedDisplays.some(display => sourceDisplaysEquivalent(display, coding.display!, coding))
    ))
  ) return [];

  // Preserve informational and warning display diagnostics from the server;
  // never promote an 'information' display notice into a false-positive error.
  const severity: ValidationIssue['severity'] = displayIssue.severity === 'information'
    ? 'information'
    : displayIssue.severity === 'warning'
      ? 'warning'
      : 'error';
  const rawMessage = displayIssue.message
    || result.message
    || `Wrong Display Name '${coding.display}' for ${coding.system}#${coding.code}`;
  return [createTerminologyIssue({
    severity,
    code: 'terminology-display-mismatch',
    message: deduplicateValidDisplaysMessage(rawMessage),
    path: resultPath(path, index, isArrayInput, 'display'),
    details: {
      code: coding.code,
      system: coding.system,
      display: coding.display,
      ...(coding.version ? { codeSystemVersion: coding.version } : {}),
      ...(result.codeSystemVersion ? { resolvedCodeSystemVersion: result.codeSystemVersion } : {}),
      ...(expectedDisplay ? { expectedDisplay } : {}),
      ...(acceptedDisplays.length > 0 ? { acceptedDisplays } : {}),
      fixHint: buildDisplayMismatchFixHint(coding.system, coding.code, coding.display),
    },
  })];
}

function buildInactiveIssues(
  coding: CodingValue,
  result: CodeSystemValidationResult,
  serverIssues: CodeSystemValidationIssue[],
  path: string,
  index: number,
  isArrayInput: boolean,
): ValidationIssue[] {
  const inactiveIssue = serverIssues.find(issue =>
    issue.code === 'code-comment'
    && (issue.source === 'local-code-system' || /inactive/i.test(issue.message ?? ''))
  );
  if (!result.inactive && !inactiveIssue) return [];
  return [createTerminologyIssue({
    severity: 'warning',
    code: 'terminology-code-inactive',
    message: inactiveIssue?.message
      || result.message
      || `The concept '${coding.code}' is inactive and its use should be reviewed`,
    path: inactiveIssue?.source === 'local-code-system'
      ? (isArrayInput ? `${path}[${index}]` : path)
      : resultPath(path, index, isArrayInput, 'code'),
    details: {
      code: coding.code,
      system: coding.system,
      ...(result.display ? { display: result.display } : {}),
      ...(coding.version ? { codeSystemVersion: coding.version } : {}),
      ...(result.codeSystemVersion ? { resolvedCodeSystemVersion: result.codeSystemVersion } : {}),
      ...(inactiveIssue?.source === 'local-code-system' ? {
        terminologySource: inactiveIssue.source,
        lifecyclePolicy: 'fhir-validator-6.9.11-properties',
        conceptPropertyPaths: inactiveIssue.expression,
      } : {}),
    },
  })];
}

function buildRetiredIssues(
  coding: CodingValue,
  serverIssues: CodeSystemValidationIssue[],
  path: string,
  index: number,
  isArrayInput: boolean,
): ValidationIssue[] {
  const retired = serverIssues.find(issue => issue.code === 'code-retired');
  if (!retired) return [];
  return [createTerminologyIssue({
    severity: 'warning',
    code: 'terminology-code-retired',
    message: retired.message,
    path: isArrayInput ? `${path}[${index}]` : path,
    details: {
      code: coding.code,
      system: coding.system,
      conceptStatus: 'retired',
      ...(retired.source ? { terminologySource: retired.source } : {}),
      ...(retired.source === 'local-code-system' ? {
        lifecyclePolicy: 'fhir-validator-6.9.11-properties',
        conceptPropertyPaths: retired.expression,
      } : {}),
    },
  })];
}

function buildDeprecatedIssues(
  coding: CodingValue,
  serverIssues: CodeSystemValidationIssue[],
  path: string,
  index: number,
  isArrayInput: boolean,
): ValidationIssue[] {
  const deprecated = serverIssues.find(issue => issue.code === 'code-deprecated');
  if (!deprecated) return [];
  return [createTerminologyIssue({
    severity: 'warning',
    code: 'terminology-code-deprecated',
    message: deprecated.message,
    path: isArrayInput ? `${path}[${index}]` : path,
    details: { code: coding.code, system: coding.system },
  })];
}

function buildInvalidCodeIssues(
  coding: CodingValue,
  result: CodeSystemValidationResult,
  path: string,
  index: number,
  isArrayInput: boolean,
): ValidationIssue[] {
  const systemUnresolvable = result.reason === 'system-unresolvable';
  const serverFailure = result.reason === 'server-failure';
  if (result.valid && !systemUnresolvable && !serverFailure || result.reason === 'display-mismatch') return [];
  const loinc = getLoincCheckDigitDiagnostic(coding.system, coding.code);
  const incompleteAbsence = result.reason === 'code-unknown' && result.incompleteCodeSystem === true;
  if (incompleteAbsence && !loinc) return [];
  return [createTerminologyIssue({
    severity: systemUnresolvable || serverFailure || (result.incompleteCodeSystem && !loinc) ? 'warning' : 'error',
    code: serverFailure ? 'terminology-server-failure'
      : systemUnresolvable ? 'terminology-codesystem-unresolvable' : 'terminology-code-invalid',
    message: incompleteAbsence && loinc ? loinc.fixHint : buildInvalidCodeMessage(coding, result, loinc),
    // An unresolvable system is a remark about `Coding.system`, not about the
    // code: nothing was found to check the code against. The other producer of
    // this issue code already anchors it there, and so does the reference
    // validator, so the same finding used to land on two different elements.
    path: resultPath(path, index, isArrayInput, systemUnresolvable || serverFailure ? 'system' : 'code'),
    details: {
      code: coding.code,
      system: coding.system,
      ...(coding.version ? { codeSystemVersion: coding.version } : {}),
      ...(serverFailure ? { checkOutcome: 'execution-failure' } : {}),
      ...(coding.display ? { display: coding.display } : {}),
      ...(result.reason ? { reason: incompleteAbsence && loinc ? 'loinc-check-digit' : result.reason } : {}),
      ...(result.codeSystemVersion ? { resolvedCodeSystemVersion: result.codeSystemVersion } : {}),
      ...(systemUnresolvable || serverFailure || (result.incompleteCodeSystem && !loinc) ? {
        validationComplete: false,
        validationStatus: 'incomplete',
        ...(coding.version ? { codeSystemVersion: coding.version } : {}),
      } : {}),
      ...(loinc ? {
        loincCheckDigitStatus: 'invalid',
        expectedCheckDigit: loinc.expectedCheckDigit,
        actualCheckDigit: loinc.actualCheckDigit,
        suggestedCode: loinc.suggestedCode,
        fixHint: loinc.fixHint,
      } : {}),
    },
  })];
}

function resultPath(path: string, index: number, isArrayInput: boolean, field: string): string {
  return isArrayInput ? `${path}[${index}].${field}` : `${path}.${field}`;
}

function buildInvalidCodeMessage(
  coding: CodingValue,
  result: CodeSystemValidationResult,
  loinc?: LoincCheckDigitDiagnostic,
): string {
  const base = result.message || `Unknown code '${coding.code}' in CodeSystem '${coding.system}'`;
  return loinc
    ? `${base}. LOINC check digit '${loinc.actualCheckDigit}' is invalid; expected '${loinc.expectedCheckDigit}' for '${loinc.suggestedCode}'`
    : base;
}

function getLoincCheckDigitDiagnostic(
  system: unknown,
  code: unknown,
): LoincCheckDigitDiagnostic | undefined {
  if (system !== 'http://loinc.org' || typeof code !== 'string') return undefined;
  const match = code.match(/^(\d+)-(\d)$/);
  if (!match) return undefined;
  const [, stem, actualCheckDigit] = match;
  const expectedCheckDigit = calculateLoincCheckDigit(stem);
  if (actualCheckDigit === expectedCheckDigit) return undefined;
  const suggestedCode = `${stem}-${expectedCheckDigit}`;
  return {
    actualCheckDigit,
    expectedCheckDigit,
    suggestedCode,
    fixHint: `LOINC code '${code}' has an invalid check digit. If the numeric stem '${stem}' is intended, replace it with '${suggestedCode}'.`,
  };
}

function calculateLoincCheckDigit(stem: string): string {
  let sum = 0;
  let doubleDigit = true;
  for (let index = stem.length - 1; index >= 0; index--) {
    const product = Number(stem[index]) * (doubleDigit ? 2 : 1);
    sum += Math.floor(product / 10) + (product % 10);
    doubleDigit = !doubleDigit;
  }
  return String((10 - (sum % 10)) % 10);
}

/** Core-namespace URIs the reference validator resolves without a definition. */
const HL7_CORE_URIS_WITHOUT_DEFINITION = new Set([
  'http://hl7.org/fhir/w5',
  'http://hl7.org/fhir/fivews',
  'http://hl7.org/fhir/workflow',
  'http://hl7.org/fhir/ConsentPolicy/opt-out',
  'http://hl7.org/fhir/ConsentPolicy/opt-in',
]);

const FHIR_RELEASE_SEGMENT = /^(?:\d+\.\d+(?:\.\d+)?|DSTU2|STU3|R4B?|R5|R6)$/i;

/**
 * URLs that only the core specification can define. The reference validator
 * looks such a URL up in the packages it has loaded and, unlike an IG
 * canonical (`http://hl7.org/fhir/us/core/CodeSystem/…`), never installs
 * another package for it — so an unknown one is an error ("No definition could
 * be found for URL value"), typically a DSTU2/STU3-era system such as
 * `http://hl7.org/fhir/v3/ParticipationMode`.
 *
 * `http://terminology.hl7.org/…` stays out: HL7 Terminology retires and
 * renames code systems between releases, and an IG may pin a release this
 * installation does not carry. `http://hl7.org/fhir/sid/…` stays out because
 * those identifiers may be registered through NamingSystems.
 */
export function isHl7CoreNamespaceUrl(url: string): boolean {
  const canonical = url.split('|')[0];
  if (!canonical.startsWith('http://hl7.org/fhir/')) return false;
  if (HL7_CORE_URIS_WITHOUT_DEFINITION.has(canonical)) return false;

  const segments = canonical.slice('http://hl7.org/fhir/'.length).split('/').filter(Boolean);
  if (segments.length === 0) return false;
  if (FHIR_RELEASE_SEGMENT.test(segments[0]) || segments[0] === 'sid') return false;
  const resourceTypeIndex = segments.findIndex(segment => KNOWN_FHIR_RESOURCE_TYPES.has(segment));
  return resourceTypeIndex <= 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isDirectResourceElementPath(path: string, resourceType?: string): boolean {
  if (!resourceType) return false;
  const normalizedPath = path.replace(/\[[^\]]+\]/g, '');
  const segments = normalizedPath.split('.').filter(Boolean);
  return segments.length === 2 && segments[0] === resourceType;
}

export function isUsableElementDefinition(value: unknown): value is ElementDefinition {
  return isRecord(value) && typeof value.path === 'string' && value.path.length > 0;
}

export function getElementTypeCodes(elementDef: ElementDefinition): string[] {
  if (!Array.isArray(elementDef.type)) return [];
  return elementDef.type.flatMap(type => {
    const record = isRecord(type) ? type : undefined;
    return typeof record?.code === 'string' ? [record.code] : [];
  });
}

export function getResourceType(
  resource: unknown,
  structureDef: StructureDefinition,
): string {
  const resourceType = isRecord(resource) ? resource.resourceType : undefined;
  if (typeof resourceType === 'string' && resourceType.length > 0) return resourceType;
  return typeof structureDef.type === 'string' && structureDef.type.length > 0
    ? structureDef.type
    : 'Resource';
}

export function appendTerminologyFailure(
  issues: ValidationIssue[],
  failureMessages: Set<string>,
  error: unknown,
  resource: unknown,
  structureDef: StructureDefinition,
  profileUrl?: string,
  fieldPath?: string,
): void {
  const errorMessage = getErrorMessage(error);
  if (failureMessages.has(errorMessage)) return;
  failureMessages.add(errorMessage);
  logger.error(
    '[TerminologyExecutor] Terminology validation failed',
    validationFailureMetadata(error),
  );
  issues.push(createValidationIssue({
    code: 'validation-error',
    path: fieldPath ?? '',
    resourceType: getResourceType(resource, structureDef),
    profile: profileUrl,
    aspectOverride: 'terminology',
    severityOverride: 'error',
    customMessage: createSafeValidationFailureMessage('Terminology validation'),
  }));
}
