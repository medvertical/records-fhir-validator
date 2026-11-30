export const TERMINOLOGY_BINDING_OUTCOMES = ['valid', 'invalid', 'unverified'] as const;
export type TerminologyBindingOutcome = typeof TERMINOLOGY_BINDING_OUTCOMES[number];

export const TERMINOLOGY_BINDING_EVIDENCE_ORIGINS = [
  'live-validate-code',
  'live-expand',
  'frozen-snapshot',
  'local-package',
  'built-in',
  'unknown',
] as const;
export type TerminologyBindingEvidenceOrigin = typeof TERMINOLOGY_BINDING_EVIDENCE_ORIGINS[number];

export const TERMINOLOGY_EDITION_EVIDENCE_STATES = [
  'confirmed',
  'not-reported',
  'unknown',
] as const;
export type TerminologyEditionEvidenceState = typeof TERMINOLOGY_EDITION_EVIDENCE_STATES[number];

export const TERMINOLOGY_BINDING_STRENGTHS = [
  'required',
  'extensible',
  'preferred',
  'example',
] as const;
export type TerminologyBindingStrength = typeof TERMINOLOGY_BINDING_STRENGTHS[number];

/**
 * Non-clinical evidence receipt for one FHIR ValueSet binding evaluation.
 * Keeps ValueSet version strictly separate from CodeSystem edition and never
 * stores clinical code values or display text.
 */
export interface TerminologyBindingEvidence {
  path: string;
  bindingStrength?: TerminologyBindingStrength;
  outcome: TerminologyBindingOutcome;
  valueSetUrl: string;
  valueSetVersion?: string;
  codeSystemUrl?: string;
  requestedCodeSystemVersion?: string;
  evidencedCodeSystemVersion?: string;
  editionState: TerminologyEditionEvidenceState;
  origin: TerminologyBindingEvidenceOrigin;
  serverUrl?: string;
  snapshotSha256?: string;
  cacheHit?: boolean;
}

export const MAX_TERMINOLOGY_BINDING_EVIDENCE_PER_RESOURCE = 64;

const OUTCOME_SET: ReadonlySet<string> = new Set(TERMINOLOGY_BINDING_OUTCOMES);
const ORIGIN_SET: ReadonlySet<string> = new Set(TERMINOLOGY_BINDING_EVIDENCE_ORIGINS);
const EDITION_STATE_SET: ReadonlySet<string> = new Set(TERMINOLOGY_EDITION_EVIDENCE_STATES);
const STRENGTH_SET: ReadonlySet<string> = new Set(TERMINOLOGY_BINDING_STRENGTHS);
const SHA256_PATTERN = /^[a-f0-9]{64}$/;

const ALLOWED_KEYS: ReadonlySet<string> = new Set([
  'path',
  'bindingStrength',
  'outcome',
  'valueSetUrl',
  'valueSetVersion',
  'codeSystemUrl',
  'requestedCodeSystemVersion',
  'evidencedCodeSystemVersion',
  'editionState',
  'origin',
  'serverUrl',
  'snapshotSha256',
  'cacheHit',
]);

function isBoundedNonEmptyString(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLength;
}

function isOptionalBoundedString(value: unknown, maxLength: number): boolean {
  return value === undefined || isBoundedNonEmptyString(value, maxLength);
}

export function isTerminologyBindingEvidence(value: unknown): value is TerminologyBindingEvidence {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some(key => !ALLOWED_KEYS.has(key))) return false;
  if (!isBoundedNonEmptyString(record.path, 512)) return false;
  if (!isBoundedNonEmptyString(record.valueSetUrl, 2048)) return false;
  if (typeof record.outcome !== 'string' || !OUTCOME_SET.has(record.outcome)) return false;
  if (typeof record.origin !== 'string' || !ORIGIN_SET.has(record.origin)) return false;
  if (typeof record.editionState !== 'string' || !EDITION_STATE_SET.has(record.editionState)) return false;
  if (record.bindingStrength !== undefined && (typeof record.bindingStrength !== 'string' || !STRENGTH_SET.has(record.bindingStrength))) {
    return false;
  }
  if (!isOptionalBoundedString(record.valueSetVersion, 512)) return false;
  if (!isOptionalBoundedString(record.codeSystemUrl, 2048)) return false;
  if (!isOptionalBoundedString(record.requestedCodeSystemVersion, 512)) return false;
  if (!isOptionalBoundedString(record.evidencedCodeSystemVersion, 512)) return false;
  if (!isOptionalBoundedString(record.serverUrl, 2048)) return false;
  if (record.snapshotSha256 !== undefined && (typeof record.snapshotSha256 !== 'string' || !SHA256_PATTERN.test(record.snapshotSha256))) {
    return false;
  }
  if (record.cacheHit !== undefined && typeof record.cacheHit !== 'boolean') return false;
  if (record.editionState === 'confirmed' && !isBoundedNonEmptyString(record.evidencedCodeSystemVersion, 512)) {
    return false;
  }
  if (record.editionState !== 'confirmed' && record.evidencedCodeSystemVersion !== undefined) {
    return false;
  }
  return true;
}

export function normalizeTerminologyBindingEvidence(value: unknown): TerminologyBindingEvidence | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const path = typeof record.path === 'string' ? record.path.trim() : '';
  const valueSetUrl = typeof record.valueSetUrl === 'string' ? record.valueSetUrl.trim() : '';
  const outcome = typeof record.outcome === 'string' && OUTCOME_SET.has(record.outcome)
    ? record.outcome as TerminologyBindingOutcome : undefined;
  const origin = typeof record.origin === 'string' && ORIGIN_SET.has(record.origin)
    ? record.origin as TerminologyBindingEvidenceOrigin : undefined;
  const rawEditionState = typeof record.editionState === 'string' && EDITION_STATE_SET.has(record.editionState)
    ? record.editionState as TerminologyEditionEvidenceState : undefined;
  if (!path || path.length > 512 || !valueSetUrl || valueSetUrl.length > 2048 || !outcome || !origin || !rawEditionState) {
    return null;
  }
  const evidenced = typeof record.evidencedCodeSystemVersion === 'string' && record.evidencedCodeSystemVersion.trim()
    ? record.evidencedCodeSystemVersion.trim() : undefined;
  const editionState: TerminologyEditionEvidenceState = evidenced ? 'confirmed'
    : rawEditionState === 'confirmed' ? 'unknown' : rawEditionState;
  const snapshotSha256 = typeof record.snapshotSha256 === 'string' && SHA256_PATTERN.test(record.snapshotSha256.trim().toLowerCase())
    ? record.snapshotSha256.trim().toLowerCase() : undefined;
  const candidate: TerminologyBindingEvidence = {
    path,
    ...(typeof record.bindingStrength === 'string' && STRENGTH_SET.has(record.bindingStrength)
      ? { bindingStrength: record.bindingStrength as TerminologyBindingStrength } : {}),
    outcome,
    valueSetUrl,
    ...(typeof record.valueSetVersion === 'string' && record.valueSetVersion.trim()
      ? { valueSetVersion: record.valueSetVersion.trim() } : {}),
    ...(typeof record.codeSystemUrl === 'string' && record.codeSystemUrl.trim()
      ? { codeSystemUrl: record.codeSystemUrl.trim() } : {}),
    ...(typeof record.requestedCodeSystemVersion === 'string' && record.requestedCodeSystemVersion.trim()
      ? { requestedCodeSystemVersion: record.requestedCodeSystemVersion.trim() } : {}),
    ...(editionState === 'confirmed' && evidenced ? { evidencedCodeSystemVersion: evidenced } : {}),
    editionState,
    origin,
    ...(typeof record.serverUrl === 'string' && record.serverUrl.trim()
      ? { serverUrl: record.serverUrl.trim() } : {}),
    ...(snapshotSha256 ? { snapshotSha256 } : {}),
    ...(record.cacheHit === true ? { cacheHit: true } : {}),
  };
  return isTerminologyBindingEvidence(candidate) ? candidate : null;
}

export function terminologyBindingEvidenceKey(entry: TerminologyBindingEvidence): string {
  return JSON.stringify([
    entry.path,
    entry.bindingStrength ?? null,
    entry.outcome,
    entry.valueSetUrl,
    entry.valueSetVersion ?? null,
    entry.codeSystemUrl ?? null,
    entry.requestedCodeSystemVersion ?? null,
    entry.evidencedCodeSystemVersion ?? null,
    entry.editionState,
    entry.origin,
    entry.serverUrl ?? null,
    entry.snapshotSha256 ?? null,
  ]);
}

export function dedupeTerminologyBindingEvidence(
  entries: readonly TerminologyBindingEvidence[],
  maxEntries = MAX_TERMINOLOGY_BINDING_EVIDENCE_PER_RESOURCE,
): TerminologyBindingEvidence[] {
  const deduped = new Map<string, TerminologyBindingEvidence>();
  for (const raw of entries) {
    const entry = normalizeTerminologyBindingEvidence(raw);
    if (!entry) continue;
    const key = terminologyBindingEvidenceKey(entry);
    const existing = deduped.get(key);
    if (!existing) {
      if (deduped.size >= maxEntries) continue;
      deduped.set(key, entry);
    } else if (existing.cacheHit && !entry.cacheHit) {
      deduped.set(key, entry);
    }
  }
  return [...deduped.values()].sort((left, right) =>
    left.path.localeCompare(right.path)
    || left.valueSetUrl.localeCompare(right.valueSetUrl)
    || (left.codeSystemUrl ?? '').localeCompare(right.codeSystemUrl ?? '')
    || left.outcome.localeCompare(right.outcome),
  );
}
