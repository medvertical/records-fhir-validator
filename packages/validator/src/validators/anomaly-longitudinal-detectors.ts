export type AnomalyType =
  | 'missing-field'
  | 'duplicate-resource'
  | 'orphan-reference'
  | 'value-distribution-outlier'
  | 'temporal-gap'
  | 'coding-inconsistency';

export interface AnomalyFinding {
  /** Anomaly category */
  type: AnomalyType;
  /** Human-readable description */
  description: string;
  /** How confident the detector is (0.0 = wild guess, 1.0 = certain) */
  confidence: number;
  /** Resource indices in the input array that are affected */
  affectedIndices: number[];
  /** Resource IDs (if available) for display */
  affectedIds: string[];
  /** Resource type this anomaly concerns */
  resourceType: string;
  /** The field path that triggered the anomaly (for missing-field) */
  fieldPath?: string;
  /** Remediation suggestion */
  suggestion: string;
  /** How many resources in the cohort have the expected pattern */
  cohortCount?: number;
  /** How many are outliers */
  outlierCount?: number;
}

export interface AnomalyDetectorConfig {
  /**
   * Minimum fraction of resources that must have a field for the
   * missing-field detector to flag outliers. Default 0.8 (80%).
   */
  missingFieldThreshold: number;

  /**
   * Minimum batch size before anomaly detection kicks in. Below this
   * threshold, cohort-level statistics are meaningless.
   */
  minBatchSize: number;

  /**
   * Enable/disable individual detectors.
   */
  enableMissingField: boolean;
  enableDuplicateDetection: boolean;
  enableOrphanReferences: boolean;
  enableValueRangeOutlier: boolean;
  enableTemporalGap: boolean;
  enableCodingConsistency: boolean;

  /**
   * Minimum gap in days between consecutive encounters/observations
   * for the same subject to flag as a temporal gap. Default 730 (2 years).
   */
  temporalGapDays: number;
}

export const DEFAULT_ANOMALY_DETECTOR_CONFIG: AnomalyDetectorConfig = {
  missingFieldThreshold: 0.8,
  minBatchSize: 5,
  enableMissingField: true,
  enableDuplicateDetection: true,
  enableOrphanReferences: true,
  enableValueRangeOutlier: true,
  enableTemporalGap: true,
  enableCodingConsistency: true,
  temporalGapDays: 730,
};

export type FhirRecord = Record<string, unknown>;

export function toRecord(value: unknown): FhirRecord | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as FhirRecord
    : undefined;
}

export function getString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function getResourceType(value: unknown): string | undefined {
  return getString(toRecord(value)?.resourceType);
}

export function getResourceId(value: unknown, index: number): string {
  return getString(toRecord(value)?.id) ?? `[index ${index}]`;
}

export function getCodings(value: unknown): FhirRecord[] {
  const coding = toRecord(value)?.coding;
  if (!Array.isArray(coding)) return [];
  return coding.flatMap(candidate => {
    const record = toRecord(candidate);
    return record ? [record] : [];
  });
}

export function getPrimaryCode(resource: FhirRecord): string | undefined {
  for (const coding of getCodings(resource.code)) {
    const code = getString(coding.code);
    if (!code) continue;
    const system = getString(coding.system);
    return system ? `${system}|${code}` : code;
  }
  return getString(toRecord(resource.code)?.text);
}

export function getSubjectReference(resource: FhirRecord): string | undefined {
  return getString(toRecord(resource.subject)?.reference)
    ?? getString(toRecord(resource.patient)?.reference);
}

export function collectReferences(value: unknown): string[] {
  const references = new Set<string>();
  const pending: unknown[] = [value];
  const visited = new WeakSet<object>();

  while (pending.length > 0) {
    const current = pending.pop();
    if (!current || typeof current !== 'object' || visited.has(current)) continue;
    visited.add(current);

    if (Array.isArray(current)) {
      pending.push(...current);
      continue;
    }

    const record = current as FhirRecord;
    const reference = getString(record.reference);
    if (reference) references.add(reference);
    for (const [key, child] of Object.entries(record)) {
      if (key === 'resourceType' || key === 'id') continue;
      pending.push(child);
    }
  }

  return Array.from(references);
}

interface TimelineEvent {
  date: Date;
  index: number;
  rt: string;
  id: string;
  subject: string;
}

export function detectTemporalGaps(resources: unknown[], temporalGapDays: number): AnomalyFinding[] {
  const findings: AnomalyFinding[] = [];
  const gapMs = temporalGapDays * 24 * 60 * 60 * 1000;
  const subjectTimelines = new Map<string, TimelineEvent[]>();

  for (let index = 0; index < resources.length; index++) {
    const resource = toRecord(resources[index]);
    const resourceType = getResourceType(resource);
    if (!resource || !resourceType) continue;
    const subject = getSubjectReference(resource);
    const dateString = getClinicalDate(resource, resourceType);
    if (!subject || !dateString) continue;
    const date = new Date(dateString);
    const code = getPrimaryCode(resource);
    if (Number.isNaN(date.getTime()) || !code) continue;

    const timelineKey = JSON.stringify([subject, resourceType, code]);
    const timeline = subjectTimelines.get(timelineKey) ?? [];
    timeline.push({ date, index, rt: resourceType, id: getResourceId(resource, index), subject });
    subjectTimelines.set(timelineKey, timeline);
  }

  for (const events of subjectTimelines.values()) {
    if (events.length < 2) continue;
    events.sort((left, right) => left.date.getTime() - right.date.getTime());
    for (let index = 1; index < events.length; index++) {
      const previous = events[index - 1];
      const current = events[index];
      const diffMs = current.date.getTime() - previous.date.getTime();
      if (diffMs <= gapMs) continue;
      findings.push(createTemporalGapFinding(previous, current, diffMs));
    }
  }

  return findings;
}

export function detectCodingInconsistencies(resources: unknown[]): AnomalyFinding[] {
  const findings: AnomalyFinding[] = [];
  const byDisplay = new Map<string, Array<{ index: number; id: string; system: string; code: string }>>();

  for (let index = 0; index < resources.length; index++) {
    const resource = toRecord(resources[index]);
    if (resource?.resourceType !== 'Condition' && resource?.resourceType !== 'AllergyIntolerance') continue;
    for (const coding of getCodings(resource.code)) {
      const display = getString(coding.display)?.toLowerCase().trim();
      if (!display || display.length < 3) continue;
      const entries = byDisplay.get(display) ?? [];
      entries.push({
        index,
        id: getResourceId(resource, index),
        system: getString(coding.system) ?? '(no system)',
        code: getString(coding.code) ?? '(no code)',
      });
      byDisplay.set(display, entries);
    }
  }

  for (const [display, entries] of byDisplay) {
    const uniqueCodes = new Map<string, { system: string; code: string }>();
    for (const entry of entries) {
      uniqueCodes.set(JSON.stringify([entry.system, entry.code]), { system: entry.system, code: entry.code });
    }
    if (uniqueCodes.size < 2) continue;
    const codeList = Array.from(uniqueCodes.values())
      .map((entry) => `${entry.system.split('/').pop() || entry.system}#${entry.code}`)
      .join(', ');
    findings.push({
      type: 'coding-inconsistency',
      description:
        `'${display}' is coded differently across ${entries.length} resources: ${codeList}. ` +
        `Inconsistent coding breaks cohort queries and analytics.`,
      confidence: 0.75,
      affectedIndices: entries.map((entry) => entry.index),
      affectedIds: entries.map((entry) => entry.id),
      resourceType: 'Condition',
      suggestion:
        `Standardize coding for '${display}'. Pick one authoritative ` +
        `code system (preferably SNOMED CT) and map all instances to it.`,
      outlierCount: entries.length,
    });
  }

  return findings;
}

function getClinicalDate(resource: Record<string, unknown>, resourceType: string): string | undefined {
  switch (resourceType) {
    case 'Encounter': return getString(toRecord(resource.period)?.start);
    case 'Observation': return getString(resource.effectiveDateTime) ?? getString(toRecord(resource.effectivePeriod)?.start);
    case 'Condition': return getString(resource.onsetDateTime) ?? getString(resource.recordedDate);
    case 'Procedure': return getString(resource.performedDateTime) ?? getString(toRecord(resource.performedPeriod)?.start);
    case 'MedicationRequest': return getString(resource.authoredOn);
    case 'DiagnosticReport': return getString(resource.effectiveDateTime) ?? getString(toRecord(resource.effectivePeriod)?.start);
    default: return undefined;
  }
}

function createTemporalGapFinding(previous: TimelineEvent, current: TimelineEvent, diffMs: number): AnomalyFinding {
  const diffDays = Math.round(diffMs / (24 * 60 * 60 * 1000));
  const diffMonths = Math.round(diffDays / 30);
  return {
    type: 'temporal-gap',
    description:
      `${diffMonths}-month gap (${diffDays} days) in ${current.rt} care timeline between consecutive events.`,
    confidence: Math.min(0.5 + (diffDays / 365) * 0.3, 0.9),
    affectedIndices: [previous.index, current.index],
    affectedIds: [previous.id, current.id],
    resourceType: 'Patient',
    fieldPath: `${current.rt}.effective`,
    suggestion:
      `Check whether events during the ${diffDays}-day gap were missed during import. ` +
      `If the gap is real (patient transferred care), no action needed.`,
    outlierCount: 1,
  };
}
