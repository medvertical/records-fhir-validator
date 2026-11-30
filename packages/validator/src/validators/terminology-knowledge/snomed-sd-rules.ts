import type { ValidationIssue } from '@records-fhir/validation-types';
import {
  SNOMED_SYSTEM,
  type FhirRelease,
  type TxKnowledgeLookupClient,
} from './tx-knowledge-lookup.js';
import type { TerminologyResolutionConfig } from '../valueset-types.js';
import {
  SIDE_CODES,
  checkAllergyTag,
  checkBodySiteTag,
  checkConditionTag,
  checkMedicationTag,
  checkNonLateralizableSite,
  checkProcedureTag,
  checkSpecimenTag,
  extractSnomedCodes,
  formatSnomedLabel,
  isPlannedProcedure,
  makeIssue,
  makeObservationFindingIssue,
  resolveConceptLaterality,
  toRecord,
  type FhirRecord,
  type ResolvedLaterality,
} from './snomed-rule-helpers.js';

const MEDICATION_STATEMENT_TYPES = new Set([
  'MedicationStatement', 'MedicationRequest', 'MedicationAdministration', 'MedicationDispense',
]);

export async function validateSnomedStructureDefinition(
  sd: FhirRecord,
  lookup: TxKnowledgeLookupClient,
  config: TerminologyResolutionConfig | undefined,
  fhirVersion: FhirRelease,
): Promise<ValidationIssue[]> {
  if (sd.resourceType !== 'StructureDefinition' || typeof sd.type !== 'string') return [];
  const elements = getSdElements(sd);
  if (elements.length === 0) return [];
  const type = sd.type;
  const issues: ValidationIssue[] = [];
  let codeLat: ResolvedLaterality | null = null;

  if (type === 'Condition') {
    codeLat = await checkSdCodeField(elements, 'Condition.code', checkConditionTag, lookup, config, fhirVersion, issues);
  } else if (type === 'Procedure') {
    codeLat = await checkSdProcedure(elements, lookup, config, fhirVersion, issues);
  } else if (type === 'Observation') {
    await checkSdObservation(elements, lookup, config, fhirVersion, issues);
  } else if (type === 'Specimen') {
    await checkSdCodeField(elements, 'Specimen.type', checkSpecimenTag, lookup, config, fhirVersion, issues);
  } else if (type === 'AllergyIntolerance') {
    await checkSdCodeField(elements, 'AllergyIntolerance.code', checkAllergyTag, lookup, config, fhirVersion, issues);
  } else if (type === 'Medication') {
    await checkSdCodeField(elements, 'Medication.code', checkMedicationTag, lookup, config, fhirVersion, issues);
  } else if (MEDICATION_STATEMENT_TYPES.has(type)) {
    await checkSdCodeField(elements, `${type}.medication[x]`, checkMedicationTag, lookup, config, fhirVersion, issues);
  }

  await checkSdBodySite(elements, type, codeLat, lookup, config, fhirVersion, issues);
  return issues;
}

async function checkSdCodeField(
  elements: FhirRecord[],
  targetId: string,
  check: (info: Parameters<typeof checkConditionTag>[0], path: string, prefix?: string) => ValidationIssue | null,
  lookup: TxKnowledgeLookupClient,
  config: TerminologyResolutionConfig | undefined,
  fhirVersion: FhirRelease,
  issues: ValidationIssue[],
): Promise<ResolvedLaterality | null> {
  let lat: ResolvedLaterality | null = null;
  for (const code of extractSdFixedSnomedCodes(elements, targetId)) {
    const info = await lookup.lookupSnomed(code, config, fhirVersion);
    if (!info) continue;
    const issue = check(info, 'StructureDefinition', `The profile fixes ${targetId}: `);
    if (issue) issues.push(issue);
    lat ??= await resolveConceptLaterality(info, lookup, config, fhirVersion);
  }
  return lat;
}

async function checkSdProcedure(
  elements: FhirRecord[],
  lookup: TxKnowledgeLookupClient,
  config: TerminologyResolutionConfig | undefined,
  fhirVersion: FhirRelease,
  issues: ValidationIssue[],
): Promise<ResolvedLaterality | null> {
  const statusEl = findElement(elements, 'Procedure.status');
  const fixedStatus = typeof statusEl?.fixedCode === 'string' ? statusEl.fixedCode : undefined;
  let lat: ResolvedLaterality | null = null;
  for (const code of extractSdFixedSnomedCodes(elements, 'Procedure.code')) {
    const info = await lookup.lookupSnomed(code, config, fhirVersion);
    if (!info) continue;
    const tagIssue = checkProcedureTag(info, 'StructureDefinition', 'The profile fixes Procedure.code: ');
    if (tagIssue) issues.push(tagIssue);
    if (fixedStatus === 'completed' && isPlannedProcedure(info)) {
      issues.push(makeIssue(
        'warning',
        'tx-knowledge-sct-planned-completed',
        'StructureDefinition',
        `The profile fixes Procedure.code: The SNOMED CT code ${formatSnomedLabel(info)} is for a planned procedure, but the procedure's status is completed`,
      ));
    }
    lat ??= await resolveConceptLaterality(info, lookup, config, fhirVersion);
  }
  return lat;
}

async function checkSdObservation(
  elements: FhirRecord[],
  lookup: TxKnowledgeLookupClient,
  config: TerminologyResolutionConfig | undefined,
  fhirVersion: FhirRelease,
  issues: ValidationIssue[],
): Promise<void> {
  await checkSdObsScope(elements, 'Observation', lookup, config, fhirVersion, issues);
  for (const el of elements) {
    const id = typeof el.id === 'string' ? el.id : '';
    const match = id.match(/^(Observation\.component:[^.]+)\.code$/);
    if (match?.[1]) {
      await checkSdObsScope(elements, match[1], lookup, config, fhirVersion, issues);
    }
  }
}

async function checkSdObsScope(
  elements: FhirRecord[],
  prefix: string,
  lookup: TxKnowledgeLookupClient,
  config: TerminologyResolutionConfig | undefined,
  fhirVersion: FhirRelease,
  issues: ValidationIssue[],
): Promise<void> {
  const valueEl = findElement(elements, `${prefix}.value[x]`) ?? findElement(elements, `${prefix}.valueQuantity`);
  if (!valueEl || valueEl.max === '0') return;
  const types = Array.isArray(valueEl.type)
    ? valueEl.type.map(t => toRecord(t)?.code).filter((c): c is string => typeof c === 'string')
    : [];
  if (types.length === 0 || types.includes('boolean') || types.includes('CodeableConcept')) return;

  for (const code of extractSdFixedSnomedCodes(elements, `${prefix}.code`)) {
    const info = await lookup.lookupSnomed(code, config, fhirVersion);
    if (info && (info.semanticTag === 'disorder' || info.semanticTag === 'finding')) {
      issues.push(makeObservationFindingIssue(info, 'StructureDefinition', `The profile fixes ${prefix}.code: `));
    }
  }
}

async function checkSdBodySite(
  elements: FhirRecord[],
  type: string,
  codeLat: ResolvedLaterality | null,
  lookup: TxKnowledgeLookupClient,
  config: TerminologyResolutionConfig | undefined,
  fhirVersion: FhirRelease,
  issues: ValidationIssue[],
): Promise<void> {
  const bodySiteId = `${type}.bodySite`;
  const siteCodes = extractSdFixedSnomedCodes(elements, bodySiteId);
  if (siteCodes.length === 0) return;
  const latExt = findSdLateralityExtension(elements, bodySiteId);

  for (const code of siteCodes) {
    const info = await lookup.lookupSnomed(code, config, fhirVersion);
    if (!info) continue;
    const tagIssue = checkBodySiteTag(info, 'StructureDefinition', `The profile fixes ${bodySiteId}: `);
    if (tagIssue) issues.push(tagIssue);

    if (latExt) {
      const nonLat = await checkNonLateralizableSite(
        code, latExt.side, 'StructureDefinition', lookup, config, fhirVersion,
        `The profile fixes ${latExt.sliceId}: `,
      );
      if (nonLat) issues.push(nonLat);
    }

    const siteLat = await resolveConceptLaterality(info, lookup, config, fhirVersion);
    if (codeLat && siteLat && ((codeLat.side === 'Left' && siteLat.side === 'Right')
      || (codeLat.side === 'Right' && siteLat.side === 'Left'))) {
      const a = formatSnomedLabel({ code: codeLat.siteCode, display: codeLat.siteDisplay });
      const b = formatSnomedLabel({ code: siteLat.siteCode, display: siteLat.siteDisplay });
      issues.push(makeIssue(
        'warning',
        'tx-knowledge-sct-laterality-conflict',
        'StructureDefinition',
        `The profile fixes ${type}.code, ${bodySiteId}: The sides don't agree: ${a} says ${codeLat.side}, but ${b} says ${siteLat.side}`,
      ));
    }
  }
}

function findSdLateralityExtension(
  elements: FhirRecord[],
  bodySiteId: string,
): { sliceId: string; side: 'Left' | 'Right' | 'Bilateral' } | null {
  for (const el of elements) {
    const id = typeof el.id === 'string' ? el.id : '';
    if (!id.startsWith(`${bodySiteId}.extension:`)) continue;
    const types = Array.isArray(el.type) ? el.type : [];
    const isLat = types.some(t => {
      const profiles = toRecord(t)?.profile;
      return Array.isArray(profiles) && profiles.some(p => typeof p === 'string' && /laterality/i.test(p));
    });
    if (!isLat) continue;
    const valEl = findElement(elements, `${id}.value[x]`) ?? findElement(elements, `${id}.valueCodeableConcept`);
    for (const code of extractCodesFromElement(valEl)) {
      if (SIDE_CODES[code]) return { sliceId: id, side: SIDE_CODES[code] };
    }
  }
  return null;
}

function extractSdFixedSnomedCodes(elements: FhirRecord[], targetId: string): string[] {
  const codes = new Set<string>();
  for (const c of extractCodesFromElement(findElement(elements, targetId))) codes.add(c);
  const sysEl = findElement(elements, `${targetId}.coding.system`);
  const codeEl = findElement(elements, `${targetId}.coding.code`);
  const sys = typeof sysEl?.fixedUri === 'string' ? sysEl.fixedUri : undefined;
  const code = typeof codeEl?.fixedCode === 'string' ? codeEl.fixedCode : undefined;
  if (sys === SNOMED_SYSTEM && code) codes.add(code);
  return [...codes];
}

function extractCodesFromElement(el: FhirRecord | undefined): string[] {
  if (!el) return [];
  const out: string[] = [];
  for (const cc of [el.patternCodeableConcept, el.fixedCodeableConcept]) {
    out.push(...extractSnomedCodes(cc));
  }
  for (const raw of [el.patternCoding, el.fixedCoding]) {
    const c = toRecord(raw);
    if (c?.system === SNOMED_SYSTEM && typeof c.code === 'string') out.push(c.code);
  }
  return out;
}

function getSdElements(sd: FhirRecord): FhirRecord[] {
  const diff = toRecord(sd.differential)?.element;
  const list = Array.isArray(diff) && diff.length > 0 ? diff : toRecord(sd.snapshot)?.element;
  return Array.isArray(list) ? list.map(toRecord).filter((e): e is FhirRecord => Boolean(e)) : [];
}

function findElement(elements: FhirRecord[], idOrPath: string): FhirRecord | undefined {
  return elements.find(e => e.id === idOrPath) ?? elements.find(e => e.path === idOrPath);
}
