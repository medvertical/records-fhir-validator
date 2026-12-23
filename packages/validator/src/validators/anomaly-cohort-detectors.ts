import { collectReferences, DEFAULT_ANOMALY_DETECTOR_CONFIG, detectCodingInconsistencies, detectTemporalGaps, getCodings, getPrimaryCode, getResourceId, getResourceType, getString, getSubjectReference, toRecord, type AnomalyDetectorConfig, type AnomalyFinding, type FhirRecord } from './anomaly-longitudinal-detectors.js';

interface PlausibilityRange {
  loincCode: string;
  display: string;
  min: number;
  max: number;
  unit: string;
  unitAliases?: string[];
}

const PLAUSIBILITY_RANGES: PlausibilityRange[] = [
  { loincCode: '8480-6',  display: 'Systolic BP',      min: 30,   max: 350,  unit: 'mm[Hg]', unitAliases: ['mmHg'] },
  { loincCode: '8462-4',  display: 'Diastolic BP',     min: 10,   max: 250,  unit: 'mm[Hg]', unitAliases: ['mmHg'] },
  { loincCode: '8310-5',  display: 'Body temperature', min: 25,   max: 45,   unit: 'Cel', unitAliases: ['degC', 'C'] },
  { loincCode: '8310-5',  display: 'Body temperature', min: 77,   max: 113,  unit: '[degF]', unitAliases: ['degF', '°F', 'F'] },
  { loincCode: '29463-7', display: 'Body weight',       min: 0.1,  max: 700,  unit: 'kg' },
  { loincCode: '8302-2',  display: 'Body height',       min: 10,   max: 300,  unit: 'cm' },
  { loincCode: '8867-4',  display: 'Heart rate',        min: 10,   max: 400,  unit: '/min' },
  { loincCode: '9279-1',  display: 'Respiratory rate',  min: 2,    max: 100,  unit: '/min' },
  { loincCode: '59408-5', display: 'SpO2',              min: 0,    max: 100,  unit: '%' },
  { loincCode: '2339-0',  display: 'Glucose',           min: 1,    max: 2000, unit: 'mg/dL' },
  { loincCode: '2345-7',  display: 'Glucose (alt)',     min: 1,    max: 2000, unit: 'mg/dL' },
  { loincCode: '718-7',   display: 'Hemoglobin',        min: 1,    max: 30,   unit: 'g/dL' },
  { loincCode: '4548-4',  display: 'HbA1c',             min: 2,    max: 25,   unit: '%' },
  { loincCode: '2093-3',  display: 'Total Cholesterol', min: 10,   max: 1500, unit: 'mg/dL' },
  { loincCode: '2571-8',  display: 'Triglycerides',     min: 5,    max: 20000, unit: 'mg/dL' },
  { loincCode: '2160-0',  display: 'Creatinine',        min: 0.01, max: 50,   unit: 'mg/dL' },
];

const PLAUSIBILITY_RANGE_MAP = buildPlausibilityRangeMap(PLAUSIBILITY_RANGES);

export function detectValueRangeOutliers(resources: unknown[]): AnomalyFinding[] {
  const findings: AnomalyFinding[] = [];

  for (let resourceIndex = 0; resourceIndex < resources.length; resourceIndex++) {
    const resource = toRecord(resources[resourceIndex]);
    if (resource?.resourceType !== 'Observation') continue;

    checkQuantityRange(resource, resource.valueQuantity, resource.code, 'Observation.valueQuantity', resourceIndex, findings);
    if (!Array.isArray(resource.component)) continue;
    for (let componentIndex = 0; componentIndex < resource.component.length; componentIndex++) {
      const component = toRecord(resource.component[componentIndex]);
      if (!component) continue;
      checkQuantityRange(
        resource,
        component.valueQuantity,
        component.code,
        `Observation.component[${componentIndex}].valueQuantity`,
        resourceIndex,
        findings,
      );
    }
  }

  return findings;
}

function checkQuantityRange(
  observation: FhirRecord,
  quantityValue: unknown,
  codeValue: unknown,
  path: string,
  resourceIndex: number,
  findings: AnomalyFinding[],
): void {
  const quantity = toRecord(quantityValue);
  if (!quantity || typeof quantity.value !== 'number' || !Number.isFinite(quantity.value)) return;

  for (const coding of getCodings(codeValue)) {
    if (coding.system !== 'http://loinc.org') continue;
    const range = selectPlausibilityRange(getString(coding.code), quantity);
    if (!range || (quantity.value >= range.min && quantity.value <= range.max)) continue;

    const id = getResourceId(observation, resourceIndex);
    findings.push({
      type: 'value-distribution-outlier',
      description:
        `${range.display} (LOINC ${range.loincCode}) value is outside the ` +
        `physiologically plausible range (${range.min}–${range.max} ${range.unit}). ` +
        `This is almost certainly a data-entry error or unit-conversion bug.`,
      confidence: 0.9,
      affectedIndices: [resourceIndex],
      affectedIds: [id],
      resourceType: 'Observation',
      fieldPath: path,
      suggestion:
        `Review ${range.display} measurement at ${path}. ` +
        `Expected range ${range.min}–${range.max} ${range.unit}. ` +
        `Common causes: wrong unit (lbs vs kg), decimal-point shift, placeholder value not replaced.`,
      outlierCount: 1,
    });
  }
}

function selectPlausibilityRange(loincCode: string | undefined, quantity: FhirRecord): PlausibilityRange | undefined {
  if (!loincCode) return undefined;
  const ranges = PLAUSIBILITY_RANGE_MAP.get(loincCode);
  const unit = normalizeUnit(getString(quantity.code) ?? getString(quantity.unit));
  if (!ranges?.length || !unit) return undefined;
  return ranges.find((range) =>
    [range.unit, ...(range.unitAliases ?? [])].some((candidate) => normalizeUnit(candidate) === unit),
  );
}

function buildPlausibilityRangeMap(ranges: PlausibilityRange[]): ReadonlyMap<string, readonly PlausibilityRange[]> {
  const byCode = new Map<string, PlausibilityRange[]>();
  for (const range of ranges) {
    const existing = byCode.get(range.loincCode);
    if (existing) existing.push(range);
    else byCode.set(range.loincCode, [range]);
  }
  return byCode;
}

function normalizeUnit(unit: string | undefined): string | undefined {
  return unit?.trim().toLowerCase();
}

interface ResourceEntry {
  index: number;
  resource: FhirRecord;
}

interface ObservationDuplicateGroup {
  subject: string;
  code: string;
  effective: string;
  entries: ResourceEntry[];
}

export function detectMissingFields(
  resources: unknown[],
  config: AnomalyDetectorConfig,
): AnomalyFinding[] {
  const findings: AnomalyFinding[] = [];
  const byType = groupByType(resources);

  for (const [resourceType, group] of byType) {
    if (group.length < config.minBatchSize) continue;
    const fieldCounts = new Map<string, number>();
    for (const { resource } of group) {
      for (const [key, value] of Object.entries(resource)) {
        if (IGNORED_MISSING_FIELD_KEYS.has(key)) continue;
        if (value === undefined || value === null) continue;
        fieldCounts.set(key, (fieldCounts.get(key) ?? 0) + 1);
      }
    }

    for (const [field, count] of fieldCounts) {
      const ratio = count / group.length;
      if (ratio < config.missingFieldThreshold || ratio >= 1) continue;
      const missing = group.filter(({ resource }) =>
        resource[field] === undefined || resource[field] === null
      );
      if (missing.length === 0) continue;

      const percentage = Math.round(ratio * 100);
      findings.push({
        type: 'missing-field',
        description:
          `${percentage}% of ${resourceType} resources have '${field}', ` +
          `but ${missing.length} are missing it. This is likely a ` +
          `data-quality issue rather than intentional omission.`,
        confidence: ratio,
        affectedIndices: missing.map(entry => entry.index),
        affectedIds: missing.map(entry =>
          getResourceId(entry.resource, entry.index)
        ),
        resourceType,
        fieldPath: `${resourceType}.${field}`,
        suggestion:
          `Review the ${missing.length} ${resourceType} resources missing '${field}'. ` +
          `If the field is expected, add it. If intentionally absent, consider ` +
          `adding a data-absent-reason extension.`,
        cohortCount: count,
        outlierCount: missing.length,
      });
    }
  }
  return findings;
}

export function detectDuplicates(resources: unknown[]): AnomalyFinding[] {
  return [
    ...detectDuplicateObservations(resources),
    ...detectDuplicateLogicalIds(resources),
  ];
}

function detectDuplicateObservations(resources: unknown[]): AnomalyFinding[] {
  const observations = groupByType(resources).get('Observation');
  if (!observations || observations.length < 2) return [];

  const groups = new Map<string, ObservationDuplicateGroup>();
  for (const entry of observations) {
    const subject = getSubjectReference(entry.resource);
    const code = getPrimaryCode(entry.resource);
    const effective = getObservationEffective(entry.resource) ?? '';
    if (!subject || !code) continue;

    const key = JSON.stringify([subject, code, effective]);
    const group = groups.get(key) ?? { subject, code, effective, entries: [] };
    group.entries.push(entry);
    groups.set(key, group);
  }

  return Array.from(groups.values()).flatMap(group => {
    if (group.entries.length < 2) return [];
    return [{
      type: 'duplicate-resource' as const,
      description:
        `${group.entries.length} Observations share the same subject, ` +
        `code '${group.code}'${group.effective ? ', and effective timestamp' : ''} — ` +
        `probable duplicate import.`,
      confidence: 0.85,
      affectedIndices: group.entries.map(entry => entry.index),
      affectedIds: group.entries.map(entry =>
        getResourceId(entry.resource, entry.index)
      ),
      resourceType: 'Observation',
      suggestion:
        `Review and deduplicate. If these are intentional repeat measurements, ` +
        `consider using different effectiveDateTime values or adding a ` +
        `method/device discriminator.`,
      outlierCount: group.entries.length,
    }];
  });
}

function detectDuplicateLogicalIds(resources: unknown[]): AnomalyFinding[] {
  const findings: AnomalyFinding[] = [];
  for (const [resourceType, group] of groupByType(resources)) {
    const idGroups = new Map<string, ResourceEntry[]>();
    for (const entry of group) {
      const id = getString(entry.resource.id);
      if (!id) continue;
      const entries = idGroups.get(id) ?? [];
      entries.push(entry);
      idGroups.set(id, entries);
    }

    for (const [id, duplicates] of idGroups) {
      if (duplicates.length < 2) continue;
      findings.push({
        type: 'duplicate-resource',
        description:
          `${duplicates.length} ${resourceType} resources share id '${id}' — ` +
          `duplicate resources in the same batch.`,
        confidence: 0.95,
        affectedIndices: duplicates.map(entry => entry.index),
        affectedIds: duplicates.map(() => id),
        resourceType,
        suggestion: `Remove duplicate ${resourceType}/${id} entries from the batch.`,
        outlierCount: duplicates.length,
      });
    }
  }
  return findings;
}

export function detectOrphanReferences(resources: unknown[]): AnomalyFinding[] {
  const present = new Set<string>();
  for (const resource of resources) {
    const resourceType = getResourceType(resource);
    const id = getString(toRecord(resource)?.id);
    if (resourceType && id) present.add(`${resourceType}/${id}`);
  }
  if (present.size === 0) return [];

  const orphanSources = new Map<string, Set<number>>();
  for (let index = 0; index < resources.length; index++) {
    for (const reference of collectReferences(resources[index])) {
      if (!RELATIVE_REFERENCE_PATTERN.test(reference) || present.has(reference)) {
        continue;
      }
      const sources = orphanSources.get(reference) ?? new Set<number>();
      sources.add(index);
      orphanSources.set(reference, sources);
    }
  }

  const findings: AnomalyFinding[] = [];
  for (const [target, sourceSet] of orphanSources) {
    const sourceIndices = Array.from(sourceSet);
    if (sourceIndices.length < 2) continue;
    findings.push({
      type: 'orphan-reference',
      description:
        `${sourceIndices.length} resources reference '${target}' ` +
        `which is not present in this batch.`,
      confidence: 0.7,
      affectedIndices: sourceIndices,
      affectedIds: sourceIndices.map(index =>
        getResourceId(resources[index], index)
      ),
      resourceType: target.split('/')[0],
      suggestion:
        `Include '${target}' in the batch, or verify that the ` +
        `reference is intentionally external.`,
      outlierCount: sourceIndices.length,
    });
  }
  return findings;
}

function groupByType(resources: unknown[]): Map<string, ResourceEntry[]> {
  const groups = new Map<string, ResourceEntry[]>();
  for (let index = 0; index < resources.length; index++) {
    const resource = toRecord(resources[index]);
    const resourceType = getResourceType(resource);
    if (!resource || !resourceType) continue;
    const entries = groups.get(resourceType) ?? [];
    entries.push({ index, resource });
    groups.set(resourceType, entries);
  }
  return groups;
}

function getObservationEffective(resource: FhirRecord): string | undefined {
  return getString(resource.effectiveDateTime)
    ?? getString(toRecord(resource.effectivePeriod)?.start);
}

const IGNORED_MISSING_FIELD_KEYS = new Set([
  'resourceType',
  'id',
  'meta',
  'text',
]);

const RELATIVE_REFERENCE_PATTERN = /^[A-Z][A-Za-z]+\/[A-Za-z0-9\-.]+$/;

export function normalizeAnomalyDetectorConfig(
  config: Partial<AnomalyDetectorConfig>,
): AnomalyDetectorConfig {
  const defaults = DEFAULT_ANOMALY_DETECTOR_CONFIG;
  return {
    missingFieldThreshold: isFiniteNumber(config.missingFieldThreshold)
      ? Math.min(1, Math.max(0, config.missingFieldThreshold))
      : defaults.missingFieldThreshold,
    minBatchSize: isFiniteNumber(config.minBatchSize)
      ? Math.max(1, Math.floor(config.minBatchSize))
      : defaults.minBatchSize,
    temporalGapDays: isFiniteNumber(config.temporalGapDays)
      ? Math.max(1, config.temporalGapDays)
      : defaults.temporalGapDays,
    enableMissingField: getBoolean(
      config.enableMissingField,
      defaults.enableMissingField,
    ),
    enableDuplicateDetection: getBoolean(
      config.enableDuplicateDetection,
      defaults.enableDuplicateDetection,
    ),
    enableOrphanReferences: getBoolean(
      config.enableOrphanReferences,
      defaults.enableOrphanReferences,
    ),
    enableValueRangeOutlier: getBoolean(
      config.enableValueRangeOutlier,
      defaults.enableValueRangeOutlier,
    ),
    enableTemporalGap: getBoolean(
      config.enableTemporalGap,
      defaults.enableTemporalGap,
    ),
    enableCodingConsistency: getBoolean(
      config.enableCodingConsistency,
      defaults.enableCodingConsistency,
    ),
  };
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function getBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

export type { AnomalyDetectorConfig, AnomalyFinding, AnomalyType } from './anomaly-longitudinal-detectors.js';

export class AnomalyDetector {
  private readonly config: AnomalyDetectorConfig;

  constructor(config: Partial<AnomalyDetectorConfig> = {}) {
    this.config = normalizeAnomalyDetectorConfig(config);
  }

  detect(value: unknown): AnomalyFinding[] {
    const resources = Array.isArray(value) ? value : [];
    if (resources.length < this.config.minBatchSize) {
      return [];
    }

    const findings: AnomalyFinding[] = [];

    if (this.config.enableMissingField) {
      findings.push(...detectMissingFields(resources, this.config));
    }
    if (this.config.enableDuplicateDetection) {
      findings.push(...detectDuplicates(resources));
    }
    if (this.config.enableOrphanReferences) {
      findings.push(...detectOrphanReferences(resources));
    }
    if (this.config.enableValueRangeOutlier) {
      findings.push(...detectValueRangeOutliers(resources));
    }
    if (this.config.enableTemporalGap) {
      findings.push(...detectTemporalGaps(resources, this.config.temporalGapDays));
    }
    if (this.config.enableCodingConsistency) {
      findings.push(...detectCodingInconsistencies(resources));
    }

    findings.sort((a, b) => b.confidence - a.confidence || (b.outlierCount ?? 0) - (a.outlierCount ?? 0));

    return findings;
  }
}
