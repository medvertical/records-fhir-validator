import type { ValidationIssue } from '@records-fhir/validation-types';
import {
  SNOMED_SYSTEM,
  type FhirRelease,
  type SnomedConceptInfo,
  type TxKnowledgeLookupClient,
} from './tx-knowledge-lookup.js';
import type { TerminologyResolutionConfig } from '../valueset-types.js';
import {
  SIDE_CODES,
  YES_NO_SNOMED_CODES,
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
  parseLateralityExpression,
  resolveConceptLaterality,
  toRecord,
  type FhirRecord,
  type ResolvedLaterality,
} from './snomed-rule-helpers.js';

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
      const side = SIDE_CODES[code];
      if (side) return { index: i, side };
    }
    const coding = toRecord(ext?.valueCoding);
    if (coding?.system === SNOMED_SYSTEM && typeof coding.code === 'string' && SIDE_CODES[coding.code]) {
      return { index: i, side: SIDE_CODES[coding.code] };
    }
  }
  return null;
}

function sidesConflict(a: 'Left' | 'Right' | 'Bilateral', b: 'Left' | 'Right' | 'Bilateral'): boolean {
  return (a === 'Left' && b === 'Right') || (a === 'Right' && b === 'Left');
}
