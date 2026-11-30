import type { ValidationIssue } from '@records-fhir/validation-types';
import {
  SNOMED_SYSTEM,
  type FhirRelease,
  type SnomedConceptInfo,
  type TxKnowledgeLookupClient,
} from './tx-knowledge-lookup.js';
import type { TerminologyResolutionConfig } from '../valueset-types.js';

export type FhirRecord = Record<string, unknown>;

export const SIDE_CODES: Record<string, 'Left' | 'Right' | 'Bilateral'> = {
  '7771000': 'Left',
  '24028007': 'Right',
  '51440002': 'Bilateral',
};

const LATERALIZABLE_ATTR_VALUES = new Set(['7771000', '24028007', '51440002', '182353008']);
const PLANNED_PROCEDURE_CONTEXT = '397943006';

const CONDITION_ALLOWED_TAGS = new Set([
  'finding', 'disorder', 'situation', 'event', 'morphologic abnormality',
  'observable entity', 'context-dependent category',
]);
const CONDITION_PROXY_TAGS = new Set(['procedure', 'regime/therapy']);

const PROCEDURE_ALLOWED_TAGS = new Set([
  'procedure', 'regime/therapy', 'situation', 'context-dependent category',
]);
const PROCEDURE_PROXY_TAGS = new Set(['finding', 'disorder']);

const BODYSITE_ALLOWED_TAGS = new Set(['body structure', 'morphologic abnormality', 'cell structure']);
const SPECIMEN_ALLOWED_TAGS = new Set(['specimen']);
const ALLERGY_ALLOWED_TAGS = new Set([
  'substance', 'product', 'medicinal product', 'medicinal product form', 'clinical drug',
  'physical object', 'finding', 'disorder', 'situation', 'context-dependent category',
]);
const MEDICATION_ALLOWED_TAGS = new Set([
  'medicinal product', 'medicinal product form', 'clinical drug', 'product', 'physical object',
]);

// IPS 2.0.0 medication-uv-ips / absent-or-unknown-medications-uv-ips allows SNOMED CT
// absent/unknown-medication situations (rooted at 787481004 |No known medications (situation)|).
const ABSENT_OR_UNKNOWN_MEDICATION_SITUATION_CODES = new Set([
  '787481004', // No known medications (situation)
  '408350003', // Patient not on self-medications (situation)
]);
const ABSENT_OR_UNKNOWN_CONTEXT_CODES = new Set([
  '410516002', // Known absent
  '410594000', // Definitely NOT present
  '1381510001', // Known absent (recent SNOMED edition)
  '261665006', // Unknown
]);
const MEDICATION_SITUATION_TERM_RE = /\b(?:medications?|medicaments?|drug therapy|self-medications?)\b/i;
const ABSENT_OR_UNKNOWN_TERM_RE = /\b(?:no known|no current|no information|not taking|not on|unknown|absent)\b/i;

export const YES_NO_SNOMED_CODES = new Set([
  '373066001', '373067005', // Yes, No
  '52101004', '2667000', // Present, Absent
  '260373001', '260415000', // Detected, Not detected
  '10828004', '260385009', // Positive, Negative
  '260411009', '373068000', // Presence findings, Undetermined
]);

export interface ResolvedLaterality {
  side: 'Left' | 'Right' | 'Bilateral';
  siteCode: string;
  siteDisplay?: string;
}

export function formatSnomedLabel(info: Pick<SnomedConceptInfo, 'code' | 'display'>): string {
  return info.display ? `${info.code} ('${info.display}')` : info.code;
}

export function parseLateralityExpression(code: string): { focusCode: string; side: 'Left' | 'Right' | 'Bilateral' } | null {
  const colonIdx = code.indexOf(':');
  if (colonIdx <= 0) return null;
  const focusCode = code.slice(0, colonIdx).trim();
  if (!/^\d+$/.test(focusCode)) return null;
  const expr = code.slice(colonIdx + 1);
  const match = expr.match(/\b272741003\s*=\s*(\d+)/);
  const side = match?.[1] ? SIDE_CODES[match[1]] : undefined;
  return side ? { focusCode, side } : null;
}

export function isPlannedProcedure(info: SnomedConceptInfo): boolean {
  return info.procedureContext === PLANNED_PROCEDURE_CONTEXT;
}

export function checkConditionTag(info: SnomedConceptInfo, path: string, prefix = ''): ValidationIssue | null {
  const tag = info.semanticTag;
  if (!tag || CONDITION_ALLOWED_TAGS.has(tag)) return null;
  const label = formatSnomedLabel(info);
  if (CONDITION_PROXY_TAGS.has(tag)) {
    return makeIssue('information', 'tx-knowledge-sct-condition-proxy', path,
      `${prefix}The SNOMED CT code ${label} is not a finding, disorder or situation (its semantic tag is '${tag}'): is it a condition recorded by proxy?`);
  }
  return makeIssue('warning', 'tx-knowledge-sct-condition-wrong', path,
    `${prefix}The SNOMED CT code ${label} is not a finding, disorder or situation (its semantic tag is '${tag}'), so it is not a condition`);
}

export function checkProcedureTag(info: SnomedConceptInfo, path: string, prefix = ''): ValidationIssue | null {
  const tag = info.semanticTag;
  if (!tag || PROCEDURE_ALLOWED_TAGS.has(tag)) return null;
  const label = formatSnomedLabel(info);
  if (PROCEDURE_PROXY_TAGS.has(tag)) {
    return makeIssue('information', 'tx-knowledge-sct-procedure-proxy', path,
      `${prefix}The SNOMED CT code ${label} is not a procedure (its semantic tag is '${tag}'): is it a procedure recorded by proxy?`);
  }
  return makeIssue('warning', 'tx-knowledge-sct-procedure-wrong', path,
    `${prefix}The SNOMED CT code ${label} is not a procedure (its semantic tag is '${tag}'), so it is not a procedure`);
}

export function checkBodySiteTag(info: SnomedConceptInfo, path: string, prefix = ''): ValidationIssue | null {
  const tag = info.semanticTag;
  if (!tag || BODYSITE_ALLOWED_TAGS.has(tag)) return null;
  return makeIssue('warning', 'tx-knowledge-sct-bodysite-wrong', path,
    `${prefix}The SNOMED CT code ${formatSnomedLabel(info)} is not a body structure (its semantic tag is '${tag}'), so it is not a body site`);
}

export function checkSpecimenTag(info: SnomedConceptInfo, path: string, prefix = ''): ValidationIssue | null {
  const tag = info.semanticTag;
  if (!tag || SPECIMEN_ALLOWED_TAGS.has(tag)) return null;
  return makeIssue('warning', 'tx-knowledge-sct-specimen-wrong', path,
    `${prefix}The SNOMED CT code ${formatSnomedLabel(info)} is not a specimen (its semantic tag is '${tag}'), so it is not a type of specimen`);
}

export function checkAllergyTag(info: SnomedConceptInfo, path: string, prefix = ''): ValidationIssue | null {
  const tag = info.semanticTag;
  if (!tag || ALLERGY_ALLOWED_TAGS.has(tag)) return null;
  return makeIssue('warning', 'tx-knowledge-sct-allergy-wrong', path,
    `${prefix}The SNOMED CT code ${formatSnomedLabel(info)} is not a substance, a product, or an allergy finding, disorder or situation (its semantic tag is '${tag}'), so it is not something a patient can be allergic or intolerant to`);
}

function isAbsentOrUnknownMedicationSituation(info: SnomedConceptInfo): boolean {
  if (info.semanticTag !== 'situation') return false;
  if (ABSENT_OR_UNKNOWN_MEDICATION_SITUATION_CODES.has(info.code)) return true;
  if (info.parents.some(parent => ABSENT_OR_UNKNOWN_MEDICATION_SITUATION_CODES.has(parent))) return true;
  const context = info.findingContext ?? info.procedureContext;
  const hasAbsentOrUnknownContext = Boolean(context && ABSENT_OR_UNKNOWN_CONTEXT_CODES.has(context));
  const labels = [info.fsn, info.display].filter((v): v is string => typeof v === 'string' && v.length > 0);
  return labels.some(
    label => MEDICATION_SITUATION_TERM_RE.test(label)
      && (hasAbsentOrUnknownContext || ABSENT_OR_UNKNOWN_TERM_RE.test(label)),
  );
}

export function checkMedicationTag(info: SnomedConceptInfo, path: string, prefix = ''): ValidationIssue | null {
  const tag = info.semanticTag;
  if (!tag || MEDICATION_ALLOWED_TAGS.has(tag) || isAbsentOrUnknownMedicationSituation(info)) return null;
  const label = formatSnomedLabel(info);
  if (tag === 'substance') {
    return makeIssue('information', 'tx-knowledge-sct-medication-substance', path,
      `${prefix}The SNOMED CT code ${label} is a substance, not a medicinal product`);
  }
  return makeIssue('error', 'tx-knowledge-sct-medication-wrong', path,
    `${prefix}The SNOMED CT code ${label} is not a medicinal product (its semantic tag is '${tag}'), so it is not a medication`);
}

export function makeObservationFindingIssue(info: SnomedConceptInfo, path: string, prefix = ''): ValidationIssue {
  const tag = info.semanticTag ?? 'finding';
  return makeIssue('warning', 'tx-knowledge-sct-observation-finding', path,
    `${prefix}The SNOMED CT code ${formatSnomedLabel(info)} is a ${tag}, but the observation has a result as its value: the code of an observation with a result says what was observed (an observable entity, or an evaluation procedure), and a finding goes in the value, or in a Condition. A finding can be the code when there is no value, or the value says whether it is present (a boolean, or a yes/no code)`);
}

export async function resolveConceptLaterality(
  info: SnomedConceptInfo,
  lookup: TxKnowledgeLookupClient,
  config: TerminologyResolutionConfig | undefined,
  fhirVersion: FhirRelease,
): Promise<ResolvedLaterality | null> {
  const direct = info.laterality ? SIDE_CODES[info.laterality] : undefined;
  if (direct) return { side: direct, siteCode: info.code, siteDisplay: info.display };

  for (const siteCode of info.findingSites) {
    const siteInfo = await lookup.lookupSnomed(siteCode, config, fhirVersion);
    const siteSide = siteInfo?.laterality ? SIDE_CODES[siteInfo.laterality] : undefined;
    if (siteSide) {
      return { side: siteSide, siteCode: siteInfo!.code, siteDisplay: siteInfo!.display };
    }
  }
  return null;
}

export async function checkNonLateralizableSite(
  focusCode: string,
  side: 'Left' | 'Right' | 'Bilateral',
  path: string,
  lookup: TxKnowledgeLookupClient,
  config: TerminologyResolutionConfig | undefined,
  fhirVersion: FhirRelease,
  prefix = '',
): Promise<ValidationIssue | null> {
  const info = await lookup.lookupSnomed(focusCode, config, fhirVersion);
  if (!info) return null;
  if (info.laterality && LATERALIZABLE_ATTR_VALUES.has(info.laterality)) return null;
  const isLat = await lookup.isSnomedLateralizable(focusCode, config, fhirVersion);
  if (isLat !== false) return null;
  return makeIssue('warning', 'tx-knowledge-sct-laterality-not-applicable', path,
    `${prefix}A side (${side}) is given for ${formatSnomedLabel(info)}, which doesn't have one`);
}

export function extractSnomedCodes(codeable: unknown): string[] {
  const cc = toRecord(codeable);
  const codings = Array.isArray(cc?.coding) ? cc.coding : [];
  const out: string[] = [];
  for (const raw of codings) {
    const c = toRecord(raw);
    if (c?.system === SNOMED_SYSTEM && typeof c.code === 'string' && c.code.length > 0) {
      out.push(c.code);
    }
  }
  return out;
}

export function toRecord(value: unknown): FhirRecord | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as FhirRecord : undefined;
}

export function makeIssue(
  severity: 'error' | 'warning' | 'information',
  code: string,
  path: string,
  message: string,
): ValidationIssue {
  return { severity, code, path, message, aspect: 'terminology' };
}
