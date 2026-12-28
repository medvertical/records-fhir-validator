import type { ValidationIssue } from '@records-fhir/validation-types';
import { SNOMED_SYSTEM, type FhirRelease, type SnomedConceptInfo, type TxKnowledgeLookupClient } from './tx-knowledge-lookup.js';
import type { TerminologyResolutionConfig } from '../valueset-types.js';

export type FhirRecord = Record<string, unknown>;

export const SIDE_CODES: Record<string, 'Left' | 'Right' | 'Bilateral'> = Object.assign(
  Object.create(null) as Record<string, 'Left' | 'Right' | 'Bilateral'>,
  {
    '7771000': 'Left' as const,
    '24028007': 'Right' as const,
    '51440002': 'Bilateral' as const,
  },
);

export function lookupSideCode(code: string | undefined): 'Left' | 'Right' | 'Bilateral' | undefined {
  return code && Object.hasOwn(SIDE_CODES, code) ? SIDE_CODES[code] : undefined;
}

const LATERALIZABLE_ATTR_VALUES = new Set(['7771000', '24028007', '51440002', '182353008']);
const PLANNED_PROCEDURE_CONTEXT = '397943006';

const CONDITION_ALLOWED_TAGS = new Set([
  'finding', 'disorder', 'situation', 'event', 'morphologic abnormality',
  'observable entity', 'context-dependent category',
]);
const CONDITION_PROXY_TAGS = new Set(['procedure', 'regime/therapy']);

const PROCEDURE_ALLOWED_TAGS = new Set([
  'procedure', 'regime/therapy', 'situation', 'context-dependent category', 'tumor staging',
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
  const side = lookupSideCode(match?.[1]);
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
  const direct = lookupSideCode(info.laterality);
  if (direct) return { side: direct, siteCode: info.code, siteDisplay: info.display };

  for (const siteCode of info.findingSites) {
    const siteInfo = await lookup.lookupSnomed(siteCode, config, fhirVersion);
    const siteSide = lookupSideCode(siteInfo?.laterality);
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

const MEDICATION_STATEMENT_TYPES = new Set([
  'MedicationStatement', 'MedicationRequest', 'MedicationAdministration', 'MedicationDispense',
]);
const VALUE_FIELDS = [
  'valueQuantity', 'valueCodeableConcept', 'valueString', 'valueBoolean', 'valueInteger',
  'valueRange', 'valueRatio', 'valueSampledData', 'valueTime', 'valueDateTime', 'valuePeriod',
];

export async function validateSnomedInstance(
  resource: FhirRecord,
  lookup: TxKnowledgeLookupClient,
  config: TerminologyResolutionConfig | undefined,
  fhirVersion: FhirRelease,
): Promise<ValidationIssue[]> {
  const resourceType = typeof resource.resourceType === 'string' ? resource.resourceType : '';
  const issues: ValidationIssue[] = [];
  let codeLaterality: ResolvedLaterality | null = null;

  if (resourceType === 'Condition') {
    codeLaterality = await validateConditionCode(resource, lookup, config, fhirVersion, issues);
  } else if (resourceType === 'Procedure') {
    codeLaterality = await validateProcedureCode(resource, lookup, config, fhirVersion, issues);
  } else if (resourceType === 'Observation') {
    await validateObservationCodes(resource, lookup, config, fhirVersion, issues);
  } else if (resourceType === 'Specimen') {
    await validateSingleTagField(resource.type, 'Specimen.type', checkSpecimenTag, lookup, config, fhirVersion, issues);
  } else if (resourceType === 'AllergyIntolerance') {
    await validateSingleTagField(resource.code, 'AllergyIntolerance.code', checkAllergyTag, lookup, config, fhirVersion, issues);
  } else if (resourceType === 'Medication') {
    await validateSingleTagField(resource.code, 'Medication.code', checkMedicationTag, lookup, config, fhirVersion, issues);
  } else if (MEDICATION_STATEMENT_TYPES.has(resourceType)) {
    await validateSingleTagField(
      resource.medicationCodeableConcept,
      `${resourceType}.medication.ofType(CodeableConcept)`,
      checkMedicationTag,
      lookup,
      config,
      fhirVersion,
      issues,
    );
  }

  await validateBodySites(resource, resourceType, codeLaterality, lookup, config, fhirVersion, issues);
  return issues;
}

async function validateConditionCode(
  resource: FhirRecord,
  lookup: TxKnowledgeLookupClient,
  config: TerminologyResolutionConfig | undefined,
  fhirVersion: FhirRelease,
  issues: ValidationIssue[],
): Promise<ResolvedLaterality | null> {
  let codeLat: ResolvedLaterality | null = null;
  for (const code of extractSnomedCodes(resource.code)) {
    const info = await lookup.lookupSnomed(code, config, fhirVersion);
    if (!info) continue;
    const issue = checkConditionTag(info, 'Condition.code');
    if (issue) issues.push(issue);
    codeLat ??= await resolveConceptLaterality(info, lookup, config, fhirVersion);
  }
  return codeLat;
}

async function validateProcedureCode(
  resource: FhirRecord,
  lookup: TxKnowledgeLookupClient,
  config: TerminologyResolutionConfig | undefined,
  fhirVersion: FhirRelease,
  issues: ValidationIssue[],
): Promise<ResolvedLaterality | null> {
  let codeLat: ResolvedLaterality | null = null;
  for (const code of extractSnomedCodes(resource.code)) {
    const info = await lookup.lookupSnomed(code, config, fhirVersion);
    if (!info) continue;
    const issue = checkProcedureTag(info, 'Procedure.code');
    if (issue) issues.push(issue);
    if (resource.status === 'completed' && isPlannedProcedure(info)) {
      issues.push(makeIssue(
        'warning',
        'tx-knowledge-sct-planned-completed',
        'Procedure.code',
        `The SNOMED CT code ${formatSnomedLabel(info)} is for a planned procedure, but the procedure's status is completed`,
      ));
    }
    codeLat ??= await resolveConceptLaterality(info, lookup, config, fhirVersion);
  }
  return codeLat;
}

async function validateObservationCodes(
  resource: FhirRecord,
  lookup: TxKnowledgeLookupClient,
  config: TerminologyResolutionConfig | undefined,
  fhirVersion: FhirRelease,
  issues: ValidationIssue[],
): Promise<void> {
  if (hasNonPresenceResultValue(resource)) {
    for (const code of extractSnomedCodes(resource.code)) {
      const info = await lookup.lookupSnomed(code, config, fhirVersion);
      if (info && (info.semanticTag === 'disorder' || info.semanticTag === 'finding')) {
        issues.push(makeObservationFindingIssue(info, 'Observation.code'));
      }
    }
  }
  const comps = Array.isArray(resource.component) ? resource.component : [];
  for (let i = 0; i < comps.length; i++) {
    const comp = toRecord(comps[i]);
    if (!comp || !hasNonPresenceResultValue(comp)) continue;
    for (const code of extractSnomedCodes(comp.code)) {
      const info = await lookup.lookupSnomed(code, config, fhirVersion);
      if (info && (info.semanticTag === 'disorder' || info.semanticTag === 'finding')) {
        issues.push(makeObservationFindingIssue(info, `Observation.component[${i}].code`));
      }
    }
  }
}

async function validateSingleTagField(
  fieldValue: unknown,
  path: string,
  check: (info: SnomedConceptInfo, path: string) => ValidationIssue | null,
  lookup: TxKnowledgeLookupClient,
  config: TerminologyResolutionConfig | undefined,
  fhirVersion: FhirRelease,
  issues: ValidationIssue[],
): Promise<void> {
  for (const code of extractSnomedCodes(fieldValue)) {
    const info = await lookup.lookupSnomed(code, config, fhirVersion);
    if (!info) continue;
    const issue = check(info, path);
    if (issue) issues.push(issue);
  }
}

async function validateBodySites(
  resource: FhirRecord,
  resourceType: string,
  codeLaterality: ResolvedLaterality | null,
  lookup: TxKnowledgeLookupClient,
  config: TerminologyResolutionConfig | undefined,
  fhirVersion: FhirRelease,
  issues: ValidationIssue[],
): Promise<void> {
  const rawBodySite = resource.bodySite;
  if (!rawBodySite) return;
  const isArray = Array.isArray(rawBodySite);
  const sites = (isArray ? rawBodySite : [rawBodySite])
    .map(toRecord)
    .filter((s): s is FhirRecord => Boolean(s));

  for (let i = 0; i < sites.length; i++) {
    const site = sites[i];
    const sitePath = isArray ? `${resourceType}.bodySite[${i}]` : `${resourceType}.bodySite`;
    const extSide = extractLateralityExtension(site);

    for (const code of extractSnomedCodes(site)) {
      const parsedExpr = parseLateralityExpression(code);
      if (parsedExpr) {
        const exprIssue = await checkNonLateralizableSite(
          parsedExpr.focusCode, parsedExpr.side, sitePath, lookup, config, fhirVersion,
        );
        if (exprIssue) issues.push(exprIssue);
        continue;
      }

      const info = await lookup.lookupSnomed(code, config, fhirVersion);
      if (!info) continue;
      const tagIssue = checkBodySiteTag(info, sitePath);
      if (tagIssue) issues.push(tagIssue);

      if (extSide) {
        const extPath = `${sitePath}.extension[${extSide.index}]`;
        const latIssue = await checkNonLateralizableSite(
          code, extSide.side, extPath, lookup, config, fhirVersion,
        );
        if (latIssue) issues.push(latIssue);
      }

      const siteLat = await resolveConceptLaterality(info, lookup, config, fhirVersion);
      if (codeLaterality && siteLat && sidesConflict(codeLaterality.side, siteLat.side)) {
        const leftLabel = formatSnomedLabel({ code: codeLaterality.siteCode, display: codeLaterality.siteDisplay });
        const rightLabel = formatSnomedLabel({ code: siteLat.siteCode, display: siteLat.siteDisplay });
        issues.push(makeIssue(
          'warning',
          'tx-knowledge-sct-laterality-conflict',
          resourceType,
          `The sides don't agree: ${leftLabel} says ${codeLaterality.side}, but ${rightLabel} says ${siteLat.side}`,
        ));
      }
    }
  }
}

function hasNonPresenceResultValue(container: FhirRecord): boolean {
  const hasAny = VALUE_FIELDS.some(f => container[f] !== undefined && container[f] !== null);
  if (!hasAny) return false;
  if (container.valueBoolean !== undefined) return false;
  if (container.valueCodeableConcept !== undefined) {
    return !isYesNoCodeableConcept(container.valueCodeableConcept);
  }
  return true;
}

function isYesNoCodeableConcept(value: unknown): boolean {
  const cc = toRecord(value);
  const codings = Array.isArray(cc?.coding) ? cc.coding : [];
  for (const raw of codings) {
    const c = toRecord(raw);
    if (!c || typeof c.code !== 'string') continue;
    if (c.system === SNOMED_SYSTEM && YES_NO_SNOMED_CODES.has(c.code)) return true;
    if (c.system === 'http://terminology.hl7.org/CodeSystem/v2-0136' && (c.code === 'Y' || c.code === 'N')) return true;
    const lc = c.code.toLowerCase();
    if (lc === 'yes' || lc === 'no' || lc === 'present' || lc === 'absent') return true;
  }
  return false;
}

function extractLateralityExtension(site: FhirRecord): { index: number; side: 'Left' | 'Right' | 'Bilateral' } | null {
  const exts = Array.isArray(site.extension) ? site.extension : [];
  for (let i = 0; i < exts.length; i++) {
    const ext = toRecord(exts[i]);
    const url = typeof ext?.url === 'string' ? ext.url : '';
    if (!/laterality/i.test(url)) continue;
    for (const code of extractSnomedCodes(ext?.valueCodeableConcept)) {
      const side = lookupSideCode(code);
      if (side) return { index: i, side };
    }
    const coding = toRecord(ext?.valueCoding);
    const codingSide = coding?.system === SNOMED_SYSTEM && typeof coding.code === 'string'
      ? lookupSideCode(coding.code)
      : undefined;
    if (codingSide) {
      return { index: i, side: codingSide };
    }
  }
  return null;
}

function sidesConflict(a: 'Left' | 'Right' | 'Bilateral', b: 'Left' | 'Right' | 'Bilateral'): boolean {
  return (a === 'Left' && b === 'Right') || (a === 'Right' && b === 'Left');
}
