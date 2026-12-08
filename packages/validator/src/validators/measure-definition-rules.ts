/**
 * Measure and MeasureReport business rules:
 *  - Group/population/stratifier code & presence rules
 *  - CQL library resolution & compiled ELM checks when a supporting registry is available
 *  - ShareableMeasure publication rules (`forPublication: true`)
 *  - Ratio MeasureReport unit warning on `measureScore`
 */

import type { ValidationIssue, ValidationSeverity } from '@records-fhir/validation-types';
import { createValidationIssue } from '../issues/index.js';

type FhirRecord = Record<string, unknown>;
export type SupportingLookup = (resourceType: string, canonicalOrRef: string) => FhirRecord | null;

export interface MeasureValidationOptions {
  forPublication?: boolean;
  lookupSupporting?: SupportingLookup;
}

const CQL_IDENTIFIER_LANGUAGE = 'text/cql.identifier';
const CQL_LANGUAGES = new Set([
  'text/cql', 'text/cql-identifier', 'text/cql.identifier', 'text/cql-expression',
]);
const CQF_LIBRARY = 'http://hl7.org/fhir/StructureDefinition/cqf-library';
const SCORING_EXT_URLS = new Set([
  'http://hl7.org/fhir/uv/cqm/StructureDefinition/cqm-scoring',
  'http://hl7.org/fhir/us/cqfmeasures/StructureDefinition/cqfm-scoring',
]);
const ELM_CONTENT_TYPES = new Set(['application/elm+xml', 'application/elm+json']);
const SHAREABLE_MEASURE_FIELDS: ReadonlyArray<{ field: string; word: string }> = [
  { field: 'version', word: 'is mandatory, but it is not present' },
  { field: 'name', word: 'should be present, but it is not' },
  { field: 'title', word: 'is mandatory, but it is not present' },
  { field: 'experimental', word: 'is mandatory, but it is not present' },
  { field: 'description', word: 'is mandatory, but it is not present' },
  { field: 'publisher', word: 'is mandatory, but it is not present' },
];

export function validateMeasureDefinition(
  measure: FhirRecord,
  options?: MeasureValidationOptions,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const report = (
    code: string,
    path: string,
    message: string,
    severity: ValidationSeverity = 'warning',
    details?: Record<string, unknown>,
  ) => {
    issues.push(createValidationIssue({
      code, path, resourceType: 'Measure', customMessage: message, severityOverride: severity, details,
    }));
  };

  const groups = records(measure.group);
  if (groups.length === 0) {
    report('measure-groups-missing', 'Measure', 'A measure should contain at least one group');
    return issues;
  }

  const libraryUrls = collectLibraryUrls(measure);
  const namesLibrary = libraryUrls.length > 0;
  const resolvedLibraries = options?.lookupSupporting
    ? resolveMeasureLibraries(measure, libraryUrls, options.lookupSupporting)
    : undefined;

  groups.forEach((group, groupIndex) => {
    const groupPath = `Measure.group[${groupIndex}]`;
    if (groups.length > 1 && group.code === undefined) {
      report('measure-group-code-missing', groupPath, 'Groups should have codes when there is more than one group');
    }
    const populations = records(group.population);
    if (populations.length === 0) {
      report('measure-group-population-missing', groupPath, 'Measure Groups should have at least one population');
    }
    populations.forEach((population, index) => {
      const popPath = `${groupPath}.population[${index}]`;
      if (populations.length > 1 && population.code === undefined) {
        report('measure-population-code-missing', popPath,
          'A measure group population should have a code when there is more than one population');
      }
      if (resolvedLibraries !== undefined) {
        checkCqlCriteria(population.criteria, `${popPath}.criteria`, resolvedLibraries, report);
      }
    });
    const stratifiers = records(group.stratifier);
    stratifiers.forEach((stratifier, index) => {
      const stratifierPath = `${groupPath}.stratifier[${index}]`;
      if (stratifiers.length > 1 && stratifier.code === undefined) {
        report('measure-stratifier-code-missing', stratifierPath,
          'A measure group stratifier should have a code when there is more than one population');
      }
      const criteria = isRecord(stratifier.criteria) ? stratifier.criteria : undefined;
      if (criteria && typeof criteria.language === 'string' && criteria.language === CQL_IDENTIFIER_LANGUAGE && !namesLibrary
        && !(typeof criteria.reference === 'string' && criteria.reference.length > 0)) {
        report('measure-criteria-cql-library-missing', `${stratifierPath}.criteria`,
          'No Library or expression reference is declared for this CQL identifier criterion', 'error');
      }
    });
  });

  if (options?.forPublication) {
    validateShareableMeasure(measure, report);
  }
  return issues;
}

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

  for (let gi = 0; gi < reportGroups.length; gi++) {
    const rGroup = reportGroups[gi];
    const rLinkId = typeof rGroup.linkId === 'string' && rGroup.linkId.length > 0 ? rGroup.linkId : undefined;
    const mGroup = rLinkId
      ? (measureGroups.find(mg => mg.linkId === rLinkId) ?? measureGroups[gi])
      : measureGroups[gi];

    if (rLinkId) {
      const linkedGroup = measureGroups.find(mg => mg.linkId === rLinkId);
      if (!linkedGroup) {
        issues.push(createValidationIssue({
          code: 'business-rule-measure-report-linkid-unknown',
          path: `MeasureReport.group[${gi}]`,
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
            path: `MeasureReport.group[${gi}]`,
            resourceType: 'MeasureReport',
            customMessage: `The linkId provided (${rLinkId}) does not match the code specified in the measure report (${rCode})`,
            severityOverride: 'error',
          }));
        }
      }
    }

    const scoring = (mGroup ? extractScoringCode(mGroup) : undefined) ?? topScoring;
    if (scoring === 'cohort' && reportResource.type !== 'data-collection' && !hasMeasureScore(rGroup)) {
      issues.push(createValidationIssue({
        code: 'measure-report-cohort-missing-score',
        path: `MeasureReport.group[${gi}]`,
        resourceType: 'MeasureReport',
        customMessage: 'A measureScore is required when the Measure.scoring=cohort',
        severityOverride: 'error',
      }));
    }

    if (scoring !== 'ratio') continue;

    const score = isRecord(rGroup.measureScore) ? rGroup.measureScore : undefined;
    if (!score) continue;
    const hasUnit = (typeof score.unit === 'string' && score.unit.length > 0)
      || (typeof score.code === 'string' && score.code.length > 0);
    if (!hasUnit) {
      issues.push(createValidationIssue({
        code: 'measure-report-ratio-missing-unit',
        path: `MeasureReport.group[${gi}].measureScore`,
        resourceType: 'MeasureReport',
        customMessage: 'A unit should be present when the scoring type is ratio',
        severityOverride: 'warning',
      }));
    }
  }
  return issues;
}

const MEASURE_SCORE_KEYS = [
  'measureScore',
  'measureScoreQuantity',
  'measureScoreDateTime',
  'measureScoreCodeableConcept',
  'measureScorePeriod',
  'measureScoreRange',
  'measureScoreDuration',
] as const;

function hasMeasureScore(group: FhirRecord): boolean {
  return MEASURE_SCORE_KEYS.some(key => group[key] !== undefined && group[key] !== null);
}

function checkCqlCriteria(
  rawCriteria: unknown,
  criteriaPath: string,
  resolvedLibraries: FhirRecord[],
  report: (code: string, path: string, message: string, severity?: ValidationSeverity) => void,
): void {
  const criteria = isRecord(rawCriteria) ? rawCriteria : undefined;
  if (!criteria || typeof criteria.language !== 'string' || !CQL_LANGUAGES.has(criteria.language)) return;
  if (resolvedLibraries.length === 0) {
    report('measure-criteria-cql-library-missing', criteriaPath, 'No CQL Libraries found on this Measure', 'error');
    return;
  }
  for (const lib of resolvedLibraries) {
    const content = records(lib.content);
    const hasCql = content.some(c => typeof c.contentType === 'string' && c.contentType.startsWith('text/cql'));
    const hasElm = content.some(c => typeof c.contentType === 'string' && ELM_CONTENT_TYPES.has(c.contentType));
    if (hasCql && !hasElm) {
      const libRef = typeof lib.url === 'string' ? lib.url : (typeof lib.id === 'string' ? lib.id : 'Library');
      report('measure-library-no-elm', criteriaPath, `Warning in ${libRef}: No compiled version of CQL found`, 'warning');
    }
  }
}

function validateShareableMeasure(
  measure: FhirRecord,
  report: (
    code: string,
    path: string,
    message: string,
    severity?: ValidationSeverity,
    details?: Record<string, unknown>,
  ) => void,
): void {
  for (const { field, word } of SHAREABLE_MEASURE_FIELDS) {
    const val = measure[field];
    const missing = val === undefined || val === null || val === '';
    if (missing) {
      report(
        `measure-shareable-missing-${field}`,
        'Measure',
        `Published measures SHOULD conform to the ShareableMeasure profile, which says that the element Measure.${field} ${word}`,
        'warning',
        { publicationAdvisory: true },
      );
    }
  }
}

function collectLibraryUrls(measure: FhirRecord): string[] {
  const urls: string[] = [];
  if (Array.isArray(measure.library)) {
    for (const entry of measure.library) {
      if (typeof entry === 'string' && entry.length > 0) urls.push(entry);
    }
  }
  for (const ext of records(measure.extension)) {
    if (ext.url === CQF_LIBRARY && typeof ext.valueCanonical === 'string' && ext.valueCanonical.length > 0) {
      urls.push(ext.valueCanonical);
    }
  }
  return urls;
}

function resolveMeasureLibraries(
  measure: FhirRecord,
  urls: string[],
  lookup: SupportingLookup,
): FhirRecord[] {
  const libs: FhirRecord[] = [];
  for (const url of urls) {
    const found = lookup('Library', url);
    if (found) libs.push(found);
  }
  for (const contained of records(measure.contained)) {
    if (contained.resourceType !== 'Library') continue;
    const content = records(contained.content);
    if (content.some(c => typeof c.contentType === 'string' && (c.contentType.startsWith('text/cql') || ELM_CONTENT_TYPES.has(c.contentType)))) {
      libs.push(contained);
    }
  }
  return libs;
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
