/**
 * MeasureReport business rules:
 *  - Group id uniqueness & group/Measure matching
 *  - Population code matching against the referenced Measure
 *  - Subject-list vs summary/individual count & subjectResults checks
 *  - Cohort missing measureScore & Ratio missing measureScore unit warnings
 */

import type { ValidationIssue } from '@records-fhir/validation-types';
import { createValidationIssue } from '../issues/index.js';

type FhirRecord = Record<string, unknown>;
export type SupportingLookup = (resourceType: string, canonicalOrRef: string) => FhirRecord | null;

const MEASURE_SCORE_KEYS = [
  'measureScore',
  'measureScoreQuantity',
  'measureScoreDateTime',
  'measureScoreCodeableConcept',
  'measureScorePeriod',
  'measureScoreRange',
  'measureScoreDuration',
] as const;

const SCORING_EXT_URLS = new Set([
  'http://hl7.org/fhir/uv/cqm/StructureDefinition/cqm-scoring',
  'http://hl7.org/fhir/us/cqfmeasures/StructureDefinition/cqfm-scoring',
]);

export function validateMeasureReportDefinition(
  reportResource: FhirRecord,
  lookupSupporting?: SupportingLookup,
): ValidationIssue[] {
  if (reportResource.resourceType !== 'MeasureReport' || !lookupSupporting) return [];
  const measureUrl = typeof reportResource.measure === 'string' ? reportResource.measure : undefined;
  if (!measureUrl) return [];
  const measure = lookupSupporting('Measure', measureUrl);
  if (!measure) return [];

  const topScoring = extractScoringCode(measure);
  const measureGroups = records(measure.group);
  const reportGroups = records(reportResource.group);
  const issues: ValidationIssue[] = [];
  const seenGroupIds = new Set<string>();
  const matchedMeasureGroupIndices = new Set<number>();
  const multiGroup = reportGroups.length > 1 || measureGroups.length > 1;

  for (let gi = 0; gi < reportGroups.length; gi++) {
    const rGroup = reportGroups[gi];
    const groupPath = `MeasureReport.group[${gi}]`;
    const rId = typeof rGroup.id === 'string' && rGroup.id.length > 0 ? rGroup.id : undefined;
    if (rId) {
      if (seenGroupIds.has(rId)) {
        issues.push(createValidationIssue({
          code: 'business-rule-measure-report-duplicate-group-id',
          path: groupPath,
          resourceType: 'MeasureReport',
          customMessage: `Duplicate id value '${rId}'`,
          severityOverride: 'error',
        }));
      }
      seenGroupIds.add(rId);
    }

    const rLinkId = typeof rGroup.linkId === 'string' && rGroup.linkId.length > 0 ? rGroup.linkId : undefined;
    if (rLinkId) {
      const linkedGroup = measureGroups.find(mg => mg.linkId === rLinkId);
      if (!linkedGroup) {
        issues.push(createValidationIssue({
          code: 'business-rule-measure-report-linkid-unknown',
          path: groupPath,
          resourceType: 'MeasureReport',
          customMessage: `The linkId '${rLinkId}' does not match any group in the referenced Measure`,
          severityOverride: 'error',
        }));
      } else if (rGroup.code !== undefined && linkedGroup.code !== undefined) {
        const rCode = codeFromConcept(rGroup.code);
        const mCode = codeFromConcept(linkedGroup.code);
        if (rCode && mCode && rCode !== mCode) {
          issues.push(createValidationIssue({
            code: 'business-rule-measure-report-linkid-code-mismatch',
            path: groupPath,
            resourceType: 'MeasureReport',
            customMessage: `The linkId provided (${rLinkId}) does not match the code specified in the measure report (${rCode})`,
            severityOverride: 'error',
          }));
        }
      }
    }

    const matchIdx = resolveMeasureGroupIndex(rGroup, gi, reportGroups.length, measureGroups, rLinkId);
    const mGroup = matchIdx >= 0 ? measureGroups[matchIdx] : undefined;
    if (matchIdx >= 0) {
      matchedMeasureGroupIndices.add(matchIdx);
    } else if (multiGroup && rGroup.code === undefined && !rLinkId) {
      issues.push(createValidationIssue({
        code: 'business-rule-measure-report-group-code-missing',
        path: groupPath,
        resourceType: 'MeasureReport',
        customMessage: 'Group should have a code that matches the group definition in the measure',
        severityOverride: 'error',
      }));
    }

    validateGroupPopulations(reportResource, rGroup, mGroup, groupPath, lookupSupporting, issues);

    const scoring = (mGroup ? extractScoringCode(mGroup) : undefined) ?? topScoring;
    if (scoring === 'cohort' && reportResource.type !== 'data-collection' && !hasMeasureScore(rGroup)) {
      issues.push(createValidationIssue({
        code: 'measure-report-cohort-missing-score',
        path: groupPath,
        resourceType: 'MeasureReport',
        customMessage: 'A measureScore is required when the Measure.scoring=cohort',
        severityOverride: 'error',
      }));
    }

    if (scoring === 'ratio') {
      const score = isRecord(rGroup.measureScore) ? rGroup.measureScore : undefined;
      if (score) {
        const hasUnit = (typeof score.unit === 'string' && score.unit.length > 0)
          || (typeof score.code === 'string' && score.code.length > 0);
        if (!hasUnit) {
          issues.push(createValidationIssue({
            code: 'measure-report-ratio-missing-unit',
            path: `${groupPath}.measureScore`,
            resourceType: 'MeasureReport',
            customMessage: 'A unit should be present when the scoring type is ratio',
            severityOverride: 'warning',
          }));
        }
      }
    }
  }

  if (multiGroup && measureGroups.length > 0) {
    for (let mi = 0; mi < measureGroups.length; mi++) {
      if (matchedMeasureGroupIndices.has(mi)) continue;
      issues.push(createValidationIssue({
        code: 'business-rule-measure-report-group-missing',
        path: 'MeasureReport',
        resourceType: 'MeasureReport',
        customMessage: `The MeasureReport does not include a group for the group with code '${conceptLabel(measureGroups[mi].code)}'`,
        severityOverride: 'error',
      }));
    }
  }

  return issues;
}

function validateGroupPopulations(
  reportResource: FhirRecord,
  rGroup: FhirRecord,
  mGroup: FhirRecord | undefined,
  groupPath: string,
  lookupSupporting: SupportingLookup,
  issues: ValidationIssue[],
): void {
  const reportPops = records(rGroup.population);
  const measurePops = mGroup ? records(mGroup.population) : [];
  const measureHasCodedPops = measurePops.some(mp => mp.code !== undefined);

  for (let pi = 0; pi < reportPops.length; pi++) {
    const pop = reportPops[pi];
    const popPath = `${groupPath}.population[${pi}]`;

    if (measureHasCodedPops && pop.code !== undefined) {
      const matched = measurePops.some(mp => conceptsMatch(pop.code, mp.code));
      if (!matched) {
        issues.push(createValidationIssue({
          code: 'business-rule-measure-report-population-code-unknown',
          path: popPath,
          resourceType: 'MeasureReport',
          customMessage: 'The code for this group population has no match in the measure definition',
          severityOverride: 'error',
        }));
      }
    }

    const reportType = typeof reportResource.type === 'string' ? reportResource.type : undefined;
    if (reportType && reportType !== 'subject-list') {
      if (pop.subjectResults !== undefined && pop.subjectResults !== null) {
        issues.push(createValidationIssue({
          code: 'business-rule-measure-report-subjects-not-allowed',
          path: popPath,
          resourceType: 'MeasureReport',
          customMessage: "Reports where type is not 'subject-list' don't have subjects listed",
          severityOverride: 'error',
        }));
      }
      if (reportType !== 'data-collection' && pop.count === undefined) {
        issues.push(createValidationIssue({
          code: 'business-rule-measure-report-count-missing',
          path: popPath,
          resourceType: 'MeasureReport',
          customMessage: "Count should be present for reports where type is not 'subject-list'",
          severityOverride: 'warning',
        }));
      }
    } else if (reportType === 'subject-list' && typeof pop.count === 'number' && isRecord(pop.subjectResults)) {
      const subjectCount = resolveSubjectResultsCount(reportResource, pop.subjectResults, lookupSupporting);
      if (subjectCount !== undefined && pop.count !== subjectCount) {
        issues.push(createValidationIssue({
          code: 'business-rule-measure-report-subject-count-mismatch',
          path: popPath,
          resourceType: 'MeasureReport',
          customMessage: `Mismatch between count ${pop.count} and number of subjects ${subjectCount}`,
          severityOverride: 'error',
        }));
      }
    }
  }
}

function resolveSubjectResultsCount(
  reportResource: FhirRecord,
  subjectResults: FhirRecord,
  lookupSupporting: SupportingLookup,
): number | undefined {
  const ref = typeof subjectResults.reference === 'string' ? subjectResults.reference : undefined;
  if (!ref) return undefined;
  if (ref.startsWith('#')) {
    const id = ref.slice(1);
    const contained = records(reportResource.contained).find(c => c.id === id);
    if (contained?.resourceType === 'List') {
      return Array.isArray(contained.entry) ? contained.entry.length : 0;
    }
    return undefined;
  }
  const list = lookupSupporting('List', ref);
  if (list && list.resourceType === 'List') {
    return Array.isArray(list.entry) ? list.entry.length : 0;
  }
  const slashMatch = ref.match(/^([A-Z][A-Za-z]+)\//);
  if (slashMatch && slashMatch[1] !== 'List') return 1;
  return undefined;
}

function resolveMeasureGroupIndex(
  rGroup: FhirRecord,
  gi: number,
  reportGroupCount: number,
  measureGroups: FhirRecord[],
  rLinkId: string | undefined,
): number {
  if (rLinkId) {
    const byLink = measureGroups.findIndex(mg => mg.linkId === rLinkId);
    if (byLink >= 0) return byLink;
  }
  if (rGroup.code !== undefined) {
    const byCode = measureGroups.findIndex(mg => mg.code !== undefined && conceptsMatch(rGroup.code, mg.code));
    if (byCode >= 0) return byCode;
    return -1;
  }
  if (reportGroupCount === 1 && measureGroups.length === 1) return 0;
  return -1;
}

function conceptsMatch(a: unknown, b: unknown): boolean {
  if (!isRecord(a) || !isRecord(b)) return false;
  const aCodings = records(a.coding);
  const bCodings = records(b.coding);
  for (const ac of aCodings) {
    if (typeof ac.code !== 'string' || !ac.code) continue;
    for (const bc of bCodings) {
      if (bc.code === ac.code && (!ac.system || !bc.system || ac.system === bc.system)) {
        return true;
      }
    }
  }
  if (typeof a.text === 'string' && a.text.length > 0 && typeof b.text === 'string' && b.text === a.text) {
    return true;
  }
  return false;
}

function conceptLabel(value: unknown): string {
  if (!isRecord(value)) return '';
  const code = codeFromConcept(value);
  if (code) return code;
  return typeof value.text === 'string' ? value.text : '';
}

function hasMeasureScore(group: FhirRecord): boolean {
  return MEASURE_SCORE_KEYS.some(key => group[key] !== undefined && group[key] !== null);
}

function extractScoringCode(container: FhirRecord): string | undefined {
  const direct = codeFromConcept(container.scoring);
  if (direct) return direct;
  for (const ext of records(container.extension)) {
    if (typeof ext.url === 'string' && SCORING_EXT_URLS.has(ext.url)) {
      const code = codeFromConcept(ext.valueCodeableConcept);
      if (code) return code;
    }
  }
  return undefined;
}

function codeFromConcept(value: unknown): string | undefined {
  if (!isRecord(value) || !Array.isArray(value.coding)) return undefined;
  for (const coding of value.coding) {
    if (isRecord(coding) && typeof coding.code === 'string' && coding.code.length > 0) {
      return coding.code;
    }
  }
  return undefined;
}

function records(value: unknown): FhirRecord[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function isRecord(value: unknown): value is FhirRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
