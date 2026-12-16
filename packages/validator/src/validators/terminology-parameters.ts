import type { SubsumptionOutcome } from './terminology-api-types.js';
import type { CodeBindingOutcome } from './valueset-types.js';
import { codeSystemCanonicalsEquivalent } from './code-system-canonical-aliases.js';
import {
  getNestedString,
  getOperationOutcomeIssueValues,
  getParametersEntries,
  getSingleParameterValue,
  isTerminologyResponseRecord,
} from './terminology-response-utils.js';

const SUBSUMPTION_OUTCOMES = new Set<SubsumptionOutcome>([
  'subsumes',
  'subsumed-by',
  'equivalent',
  'not-subsumed',
  'unknown',
]);

const UNRESOLVABLE_DEFINITION = /(?:value\s?set|code\s?system).*?(?:could not be (?:found|resolved)|not (?:found|supported|resolved))|unable to (?:find|resolve).*?(?:value\s?set|code\s?system)|does not support (?:this |the )?(?:code\s?system|value\s?set)|unknown (?:value\s?set|code\s?system)/i;
const INLINE_VALUESET_UNSUPPORTED = /\burl\b.*(?:required|missing|fehlt|erforderlich)|(?:required|missing|fehlt|erforderlich).*?\burl\b|\b(?:inline|tx-resource|valueset|value\s+set)\b.*(?:not\s+supported|unsupported|unknown\s+parameter|unexpected\s+parameter|nicht\s+unterstützt|unbekannt)|(?:unknown|unexpected|unbekannt\w*|ungültig\w*)\s+parameter.*\b(?:valueset|tx-resource)\b/i;
const CODE_ABSENCE_TX_ISSUE_TYPES = new Set(['invalid-code', 'not-in-vs', 'cannot-infer']);

function isCodeAbsenceIssue(issue: Record<string, unknown>): boolean {
  const details = isTerminologyResponseRecord(issue.details) ? issue.details : undefined;
  const codings = Array.isArray(details?.coding) ? details.coding : [];
  if (codings.some(coding =>
    isTerminologyResponseRecord(coding)
    && coding.system === 'http://hl7.org/fhir/tools/CodeSystem/tx-issue-type'
    && typeof coding.code === 'string'
    && CODE_ABSENCE_TX_ISSUE_TYPES.has(coding.code)
  )) {
    return true;
  }
  const text = getNestedString(issue, 'diagnostics') ?? getNestedString(issue, 'details', 'text') ?? '';
  return !UNRESOLVABLE_DEFINITION.test(text) && /^(?:unknown code|the provided code)\b/i.test(text);
}

export function validateCodeSucceeded(parameters: unknown): boolean {
  return valueSetValidationOutcome(parameters) === 'valid';
}

export function extractSubsumptionOutcome(parameters: unknown): SubsumptionOutcome | undefined {
  const outcome = getSingleParameterValue(parameters, 'outcome', 'valueCode');
  return typeof outcome === 'string' && SUBSUMPTION_OUTCOMES.has(outcome as SubsumptionOutcome)
    ? outcome as SubsumptionOutcome
    : undefined;
}

export function operationOutcomeCannotResolveBinding(outcome: unknown, inlineValueSet = false): boolean {
  if (isTerminologyResponseRecord(outcome) && (outcome.implicitRules !== undefined || outcome.modifierExtension !== undefined)) {
    return false;
  }
  const entries = getParametersEntries(outcome);
  const issues = getOperationOutcomeIssueValues(outcome)
    ?? entries?.flatMap(entry => getOperationOutcomeIssueValues(entry.resource) ?? [])
    ?? [];
  return entries?.some(entry => entry.name === 'message'
    && typeof entry.valueString === 'string'
    && (UNRESOLVABLE_DEFINITION.test(entry.valueString)
      || (inlineValueSet && INLINE_VALUESET_UNSUPPORTED.test(entry.valueString)))) === true
    || issues.some(issue =>
    isTerminologyResponseRecord(issue) &&
    issue.modifierExtension === undefined &&
    issue.severity !== 'information' &&
    (
      ((issue.code === 'not-found' || issue.code === 'not-supported' || (inlineValueSet && issue.code === 'required')) && !isCodeAbsenceIssue(issue)) ||
      UNRESOLVABLE_DEFINITION.test(getNestedString(issue, 'diagnostics') ?? '') ||
      UNRESOLVABLE_DEFINITION.test(getNestedString(issue, 'details', 'text') ?? '') ||
      (inlineValueSet && !isCodeAbsenceIssue(issue) && (
        INLINE_VALUESET_UNSUPPORTED.test(getNestedString(issue, 'diagnostics') ?? '') ||
        INLINE_VALUESET_UNSUPPORTED.test(getNestedString(issue, 'details', 'text') ?? '')
      )) ||
      (!isCodeAbsenceIssue(issue) && /could not be (?:found|resolved)|unable to (?:find|resolve)|not.*resolved/i.test(
        getNestedString(issue, 'details', 'text') ?? '',
      ))
    )
  );
}

/** HTTP success only describes transport; unresolved definitions are not code rejections. */
export function valueSetValidationOutcome(parameters: unknown): CodeBindingOutcome {
  if (operationOutcomeCannotResolveBinding(parameters)) return 'unverified';
  const entries = getParametersEntries(parameters);
  const result = getSingleParameterValue(parameters, 'result', 'valueBoolean');
  if (result === true) return 'valid';
  if (result !== false) return 'unverified';
  const message = entries?.find(parameter => parameter.name === 'message')?.valueString;
  if (typeof message === 'string' && UNRESOLVABLE_DEFINITION.test(message)) {
    return 'unverified';
  }
  return 'invalid';
}

export interface ValueSetValidateCodeResponseEvidence {
  codeSystemVersion?: string;
  codeSystemUrl?: string;
  valueSetVersion?: string;
}

const STRING_VALUE_KEYS = ['valueUri', 'valueCanonical', 'valueString'] as const;

function readStrictStringParameter(parameters: unknown, name: string): { present: boolean; value?: string; ambiguous: boolean } {
  const entries = getParametersEntries(parameters);
  if (!entries || !isTerminologyResponseRecord(parameters) || !Array.isArray(parameters.parameter)
    || entries.length !== parameters.parameter.length || parameters.implicitRules !== undefined
    || parameters.modifierExtension !== undefined
    || entries.some(entry => typeof entry.name !== 'string' || !entry.name.trim())) {
    return { present: false, ambiguous: true };
  }
  const matches = entries.filter(entry => entry.name === name);
  if (matches.length === 0) return { present: false, ambiguous: false };
  if (matches.length > 1) return { present: true, ambiguous: true };
  const match = matches[0];
  const valueKeys = Object.keys(match).filter(key => key.startsWith('value'));
  if (valueKeys.length !== 1 || match.resource !== undefined || match.part !== undefined || match.modifierExtension !== undefined) {
    return { present: true, ambiguous: true };
  }
  const valueKey = valueKeys[0];
  if (!(STRING_VALUE_KEYS as readonly string[]).includes(valueKey)) return { present: true, ambiguous: true };
  const raw = match[valueKey];
  if (typeof raw !== 'string' || !raw.trim()) return { present: true, ambiguous: true };
  return { present: true, value: raw.trim(), ambiguous: false };
}

function readCanonicalVersionParameters(
  parameters: unknown,
  names: readonly string[],
): Array<{ canonical: string; version?: string }> | null {
  const entries = getParametersEntries(parameters);
  if (!entries || !isTerminologyResponseRecord(parameters) || !Array.isArray(parameters.parameter)
    || entries.length !== parameters.parameter.length || parameters.implicitRules !== undefined
    || parameters.modifierExtension !== undefined) {
    return null;
  }
  const parsed: Array<{ canonical: string; version?: string }> = [];
  for (const entry of entries) {
    if (typeof entry.name !== 'string' || !names.includes(entry.name)) continue;
    const valueKeys = Object.keys(entry).filter(key => key.startsWith('value'));
    if (valueKeys.length !== 1 || entry.resource !== undefined || entry.part !== undefined || entry.modifierExtension !== undefined) {
      return null;
    }
    const raw = entry[valueKeys[0]];
    if (typeof raw !== 'string' || !raw.trim()) return null;
    const trimmed = raw.trim();
    const pipeIndex = trimmed.indexOf('|');
    if (pipeIndex === -1) {
      parsed.push({ canonical: trimmed });
    } else {
      const canonical = trimmed.slice(0, pipeIndex).trim();
      const version = trimmed.slice(pipeIndex + 1).trim();
      if (!canonical) return null;
      parsed.push({ canonical, ...(version ? { version } : {}) });
    }
  }
  return parsed;
}

/**
 * Extract only unambiguously attributable CodeSystem edition evidence from a
 * live ValueSet/$validate-code Parameters response. Never echoes requested
 * versions and keeps ValueSet version strictly separate from CodeSystem edition.
 */
export function extractValueSetValidateCodeEvidence(
  parameters: unknown,
  request: { system?: string; valueSetUrl: string },
): ValueSetValidateCodeResponseEvidence {
  const entries = getParametersEntries(parameters);
  if (!entries) return {};

  const requestSystem = request.system?.trim() || undefined;
  const responseSystemParam = readStrictStringParameter(parameters, 'system');
  if (responseSystemParam.ambiguous) return {};
  const responseSystem = responseSystemParam.value?.includes('|')
    ? undefined
    : responseSystemParam.value;
  if (responseSystemParam.present && !responseSystem) return {};
  if (requestSystem && responseSystem && !codeSystemCanonicalsEquivalent(requestSystem, responseSystem)) {
    return {};
  }

  const usedSystems = readCanonicalVersionParameters(parameters, ['x-used-system', 'used-codesystem']);
  if (usedSystems === null) return {};

  let effectiveSystem = requestSystem ?? responseSystem;
  if (!effectiveSystem && usedSystems.length === 1) {
    effectiveSystem = usedSystems[0].canonical;
  }

  const versionScalar = getSingleParameterValue(parameters, 'version', 'valueString');
  const hasVersionEntry = entries.some(entry => entry.name === 'version');
  const versionParam = typeof versionScalar === 'string' && versionScalar.trim()
    ? versionScalar.trim()
    : undefined;
  const versionAmbiguous = hasVersionEntry && !versionParam;

  const matchingUsedVersions = effectiveSystem
    ? [...new Set(
      usedSystems
        .filter(entry => codeSystemCanonicalsEquivalent(entry.canonical, effectiveSystem!))
        .flatMap(entry => entry.version ? [entry.version] : []),
    )]
    : [];
  const usedSystemAmbiguous = matchingUsedVersions.length > 1;
  const usedSystemVersion = matchingUsedVersions.length === 1 ? matchingUsedVersions[0] : undefined;

  let codeSystemVersion: string | undefined;
  if (!versionAmbiguous && !usedSystemAmbiguous && effectiveSystem) {
    if (versionParam && usedSystemVersion) {
      if (versionParam === usedSystemVersion) codeSystemVersion = versionParam;
    } else if (versionParam) {
      codeSystemVersion = versionParam;
    } else if (usedSystemVersion) {
      codeSystemVersion = usedSystemVersion;
    }
  }

  const requestValueSetBase = request.valueSetUrl.split('|')[0]?.trim();
  const usedValueSets = readCanonicalVersionParameters(parameters, ['x-used-valueset', 'used-valueset']);
  const matchingVsVersions = requestValueSetBase && usedValueSets
    ? [...new Set(
      usedValueSets
        .filter(entry => entry.canonical === requestValueSetBase)
        .flatMap(entry => entry.version ? [entry.version] : []),
    )]
    : [];
  const valueSetVersion = matchingVsVersions.length === 1 ? matchingVsVersions[0] : undefined;

  return {
    ...(effectiveSystem ? { codeSystemUrl: effectiveSystem } : {}),
    ...(codeSystemVersion ? { codeSystemVersion } : {}),
    ...(valueSetVersion ? { valueSetVersion } : {}),
  };
}
