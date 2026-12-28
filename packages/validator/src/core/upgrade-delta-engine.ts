import {
  isErrorValidationSeverity,
  normalizeMessageText,
  removeAsciiControlCharacters,
  stableStringify,
  type ValidationSeverity,
} from '@records-fhir/validation-types';
import { createHash } from 'node:crypto';

export type NormalizedDeltaSeverity = 'fatal' | 'error' | 'warning' | 'information' | 'inherit';

export interface DeltaFindingInput {
  fileOrResourceId?: string;
  filePath?: string;
  resourceId?: string;
  resourceType?: string;
  profileUrl?: string;
  profile?: string;
  path?: string;
  code?: string;
  severity: ValidationSeverity;
  message?: string;
  aspect?: string;
  ruleId?: string;
}

export interface FindingSignatureOptions {
  /** Include `|<version>` suffix on profileUrl when hashing (default false so IG upgrades match canonicals). */
  includeProfileVersion?: boolean;
}

export interface DeltaFindingEntry {
  signature: string;
  identityKey: string;
  fileOrResourceId: string;
  resourceType: string;
  profileUrl: string;
  path: string;
  code: string;
  severity: NormalizedDeltaSeverity;
  normalizedMessage: string;
  originalMessage: string;
  aspect?: string;
  ruleId?: string;
}

export interface SeverityChangedFinding {
  identityKey: string;
  fromSeverity: NormalizedDeltaSeverity;
  toSeverity: NormalizedDeltaSeverity;
  direction: 'escalated' | 'downgraded';
  baseline: DeltaFindingEntry;
  candidate: DeltaFindingEntry;
}

export interface ValidationRunMeta {
  runId?: string;
  label?: string;
  rulesetId?: string;
  rulesetVersion?: string;
  datasetId?: string;
  fhirVersion?: 'R4' | 'R5' | 'R6';
  generatedAt?: string;
  packagePins?: Readonly<Record<string, string>>;
}

export interface ValidationRunInput {
  meta?: ValidationRunMeta;
  findings: readonly DeltaFindingInput[];
}

export interface ValidationDeltaSummary {
  baselineErrors: number;
  candidateErrors: number;
  netErrorDelta: number;
  addedCount: number;
  resolvedCount: number;
  unchangedCount: number;
  severityChangedCount: number;
  regressionDetected: boolean;
}

export interface ValidationDeltaReport {
  schemaVersion: '1.0';
  baselineMeta: ValidationRunMeta;
  candidateMeta: ValidationRunMeta;
  added: DeltaFindingEntry[];
  resolved: DeltaFindingEntry[];
  unchanged: DeltaFindingEntry[];
  severityChanged: SeverityChangedFinding[];
  summary: ValidationDeltaSummary;
  reportSha256: string;
}

export interface UpgradeMatrixInput {
  oldDataOldRules: ValidationRunInput;
  oldDataNewRules: ValidationRunInput;
  newDataOldRules: ValidationRunInput;
  newDataNewRules: ValidationRunInput;
}

export type UpgradeMatrixCategory =
  | 'newFromRuleChange'
  | 'newFromDataChange'
  | 'resolvedByDataChange'
  | 'resolvedByRuleChange'
  | 'persistent'
  | 'dualChangeInteraction';

export interface UpgradeMatrixCellPresence {
  oldDataOldRules: boolean;
  oldDataNewRules: boolean;
  newDataOldRules: boolean;
  newDataNewRules: boolean;
}

export interface UpgradeMatrixFindingEntry {
  finding: DeltaFindingEntry;
  category: UpgradeMatrixCategory;
  presence: UpgradeMatrixCellPresence;
}

export interface UpgradeMatrixSummary {
  totalUniqueFindings: number;
  newFromRuleChangeCount: number;
  newFromDataChangeCount: number;
  resolvedByDataChangeCount: number;
  resolvedByRuleChangeCount: number;
  persistentCount: number;
  dualChangeInteractionCount: number;
  baselineErrors: number;
  targetErrors: number;
  netErrorDelta: number;
  regressionDetected: boolean;
}

export interface UpgradeMatrixReport {
  schemaVersion: '1.0';
  meta: {
    oldDataOldRules: ValidationRunMeta;
    oldDataNewRules: ValidationRunMeta;
    newDataOldRules: ValidationRunMeta;
    newDataNewRules: ValidationRunMeta;
  };
  newFromRuleChange: UpgradeMatrixFindingEntry[];
  newFromDataChange: UpgradeMatrixFindingEntry[];
  resolvedByDataChange: UpgradeMatrixFindingEntry[];
  resolvedByRuleChange: UpgradeMatrixFindingEntry[];
  persistent: UpgradeMatrixFindingEntry[];
  dualChangeInteraction: UpgradeMatrixFindingEntry[];
  baselineToTargetDelta: ValidationDeltaReport;
  summary: UpgradeMatrixSummary;
  reportSha256: string;
}

const SEVERITY_RANK: Readonly<Record<NormalizedDeltaSeverity, number>> = {
  inherit: 0,
  information: 1,
  warning: 2,
  error: 3,
  fatal: 4,
};

const URN_UUID_PATTERN = /urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const BARE_UUID_PATTERN = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const ISO_TIMESTAMP_PATTERN = /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/gi;

const sha256Hex = (payload: string): string => createHash('sha256').update(payload, 'utf8').digest('hex');

export function normalizeDeltaSeverity(severity: ValidationSeverity): NormalizedDeltaSeverity {
  return severity === 'info' ? 'information' : severity;
}

/** Normalize volatile UUIDs, `urn:uuid:...`, timestamps, and whitespace for cross-run stability. */
export function normalizeVolatileFindingMessage(message: string): string {
  const scrubbed = message
    .replace(URN_UUID_PATTERN, 'urn:uuid:<uuid>')
    .replace(BARE_UUID_PATTERN, '<uuid>')
    .replace(ISO_TIMESTAMP_PATTERN, '<timestamp>');
  return normalizeMessageText(scrubbed).normalized;
}

function buildNormalizedFields(
  finding: DeltaFindingInput,
  options: FindingSignatureOptions = {},
): Omit<DeltaFindingEntry, 'signature' | 'identityKey'> {
  const rawId = finding.fileOrResourceId ?? finding.filePath ?? finding.resourceId ?? '';
  const rawProfile = removeAsciiControlCharacters(finding.profileUrl ?? finding.profile ?? '').trim();
  const profileUrl = !rawProfile || options.includeProfileVersion === true
    ? rawProfile
    : rawProfile.split('|', 1)[0].trim();
  const path = finding.path
    ? removeAsciiControlCharacters(finding.path)
      .trim()
      .replace(/\/\*[^*]*\*\//g, '')
      .replace(/\.{2,}/g, '.')
      .replace(/^\.+|\.+$/g, '')
      .replace(/\s+/g, '')
    : '';
  const originalMessage = finding.message ?? '';
  return {
    fileOrResourceId: removeAsciiControlCharacters(rawId).trim().replaceAll('\\', '/'),
    resourceType: finding.resourceType ? removeAsciiControlCharacters(finding.resourceType).trim() : '',
    profileUrl,
    path,
    code: finding.code ? removeAsciiControlCharacters(finding.code).trim() : '',
    severity: normalizeDeltaSeverity(finding.severity),
    normalizedMessage: normalizeVolatileFindingMessage(originalMessage),
    originalMessage,
    ...(finding.aspect ? { aspect: finding.aspect } : {}),
    ...(finding.ruleId ? { ruleId: finding.ruleId } : {}),
  };
}

/** Deterministic SHA-256 identity key excluding severity (tracks severity transitions across runs). */
export function computeFindingIdentityKey(
  finding: DeltaFindingInput,
  options: FindingSignatureOptions = {},
): string {
  const f = buildNormalizedFields(finding, options);
  return sha256Hex(stableStringify([
    f.fileOrResourceId, f.resourceType, f.profileUrl, f.path, f.code, f.normalizedMessage,
  ]));
}

/** Deterministic SHA-256 hex signature over normalized finding identity + severity. */
export function computeFindingSignature(
  finding: DeltaFindingInput,
  options: FindingSignatureOptions = {},
): string {
  const f = buildNormalizedFields(finding, options);
  return sha256Hex(stableStringify([
    f.fileOrResourceId, f.resourceType, f.profileUrl, f.path, f.code, f.severity, f.normalizedMessage,
  ]));
}

function indexUniqueFindings(
  findings: readonly DeltaFindingInput[],
  options: FindingSignatureOptions = {},
): Map<string, DeltaFindingEntry> {
  const bySignature = new Map<string, DeltaFindingEntry>();
  for (const finding of findings) {
    const f = buildNormalizedFields(finding, options);
    const identityKey = sha256Hex(stableStringify([
      f.fileOrResourceId, f.resourceType, f.profileUrl, f.path, f.code, f.normalizedMessage,
    ]));
    const signature = sha256Hex(stableStringify([
      f.fileOrResourceId, f.resourceType, f.profileUrl, f.path, f.code, f.severity, f.normalizedMessage,
    ]));
    if (!bySignature.has(signature)) bySignature.set(signature, { signature, identityKey, ...f });
  }
  return bySignature;
}

const compareBySignature = (left: DeltaFindingEntry, right: DeltaFindingEntry): number =>
  left.signature.localeCompare(right.signature);

function countErrors(entries: Iterable<DeltaFindingEntry>): number {
  let count = 0;
  for (const entry of entries) if (isErrorValidationSeverity(entry.severity)) count++;
  return count;
}

/** Compare baseline vs candidate runs with severity-transition tracking and deterministic SHA-256 receipt. */
export function compareValidationRuns(
  baseline: ValidationRunInput,
  candidate: ValidationRunInput,
  options: FindingSignatureOptions = {},
): ValidationDeltaReport {
  const baselineBySig = indexUniqueFindings(baseline.findings, options);
  const candidateBySig = indexUniqueFindings(candidate.findings, options);

  const unchanged: DeltaFindingEntry[] = [];
  const unmatchedBaseline: DeltaFindingEntry[] = [];
  const unmatchedCandidate: DeltaFindingEntry[] = [];

  for (const [sig, entry] of baselineBySig) {
    (candidateBySig.has(sig) ? unchanged : unmatchedBaseline).push(entry);
  }
  for (const [sig, entry] of candidateBySig) {
    if (!baselineBySig.has(sig)) unmatchedCandidate.push(entry);
  }

  const baselineByIdentity = new Map<string, DeltaFindingEntry[]>();
  for (const entry of unmatchedBaseline.sort(compareBySignature)) {
    const bucket = baselineByIdentity.get(entry.identityKey) ?? [];
    bucket.push(entry);
    baselineByIdentity.set(entry.identityKey, bucket);
  }

  const severityChanged: SeverityChangedFinding[] = [];
  const added: DeltaFindingEntry[] = [];
  for (const candEntry of unmatchedCandidate.sort(compareBySignature)) {
    const matchedBase = baselineByIdentity.get(candEntry.identityKey)?.shift();
    if (matchedBase && matchedBase.severity !== candEntry.severity) {
      severityChanged.push({
        identityKey: candEntry.identityKey,
        fromSeverity: matchedBase.severity,
        toSeverity: candEntry.severity,
        direction: SEVERITY_RANK[candEntry.severity] > SEVERITY_RANK[matchedBase.severity] ? 'escalated' : 'downgraded',
        baseline: matchedBase,
        candidate: candEntry,
      });
    } else {
      added.push(candEntry);
    }
  }

  const resolved: DeltaFindingEntry[] = [];
  for (const remaining of baselineByIdentity.values()) resolved.push(...remaining);

  added.sort(compareBySignature);
  resolved.sort(compareBySignature);
  unchanged.sort(compareBySignature);
  severityChanged.sort((l, r) =>
    l.identityKey.localeCompare(r.identityKey)
    || l.fromSeverity.localeCompare(r.fromSeverity)
    || l.toSeverity.localeCompare(r.toSeverity));

  const baselineErrors = countErrors(baselineBySig.values());
  const candidateErrors = countErrors(candidateBySig.values());
  const netErrorDelta = candidateErrors - baselineErrors;
  const regressionDetected = netErrorDelta > 0
    || added.some(entry => isErrorValidationSeverity(entry.severity))
    || severityChanged.some(c => c.direction === 'escalated' && isErrorValidationSeverity(c.toSeverity));

  const payload = {
    schemaVersion: '1.0' as const,
    baselineMeta: baseline.meta ?? {},
    candidateMeta: candidate.meta ?? {},
    added,
    resolved,
    unchanged,
    severityChanged,
    summary: {
      baselineErrors,
      candidateErrors,
      netErrorDelta,
      addedCount: added.length,
      resolvedCount: resolved.length,
      unchangedCount: unchanged.length,
      severityChangedCount: severityChanged.length,
      regressionDetected,
    },
  };
  return { ...payload, reportSha256: sha256Hex(stableStringify(payload)) };
}

function classifyMatrixPresence(p: UpgradeMatrixCellPresence): UpgradeMatrixCategory {
  if (p.oldDataOldRules && p.oldDataNewRules && p.newDataOldRules && p.newDataNewRules) return 'persistent';
  if (!p.oldDataOldRules && p.oldDataNewRules && !p.newDataOldRules && p.newDataNewRules) return 'newFromRuleChange';
  if (!p.oldDataOldRules && !p.oldDataNewRules && p.newDataOldRules && p.newDataNewRules) return 'newFromDataChange';
  if (p.oldDataOldRules && p.oldDataNewRules && !p.newDataOldRules && !p.newDataNewRules) return 'resolvedByDataChange';
  if (p.oldDataOldRules && !p.oldDataNewRules && p.newDataOldRules && !p.newDataNewRules) return 'resolvedByRuleChange';
  return 'dualChangeInteraction';
}

/** Evaluate the 2x2 `(old/new output x old/new ruleset)` upgrade matrix deterministically. */
export function compareUpgradeMatrix(
  matrix: UpgradeMatrixInput,
  options: FindingSignatureOptions = {},
): UpgradeMatrixReport {
  const ooMap = indexUniqueFindings(matrix.oldDataOldRules.findings, options);
  const onMap = indexUniqueFindings(matrix.oldDataNewRules.findings, options);
  const noMap = indexUniqueFindings(matrix.newDataOldRules.findings, options);
  const nnMap = indexUniqueFindings(matrix.newDataNewRules.findings, options);
  const allSignatures = [...new Set([...ooMap.keys(), ...onMap.keys(), ...noMap.keys(), ...nnMap.keys()])].sort();

  const buckets: Record<UpgradeMatrixCategory, UpgradeMatrixFindingEntry[]> = {
    newFromRuleChange: [],
    newFromDataChange: [],
    resolvedByDataChange: [],
    resolvedByRuleChange: [],
    persistent: [],
    dualChangeInteraction: [],
  };

  for (const sig of allSignatures) {
    const finding = nnMap.get(sig) ?? onMap.get(sig) ?? noMap.get(sig) ?? ooMap.get(sig)!;
    const presence: UpgradeMatrixCellPresence = {
      oldDataOldRules: ooMap.has(sig),
      oldDataNewRules: onMap.has(sig),
      newDataOldRules: noMap.has(sig),
      newDataNewRules: nnMap.has(sig),
    };
    const category = classifyMatrixPresence(presence);
    buckets[category].push({ finding, category, presence });
  }

  const baselineToTargetDelta = compareValidationRuns(matrix.oldDataOldRules, matrix.newDataNewRules, options);
  const payload = {
    schemaVersion: '1.0' as const,
    meta: {
      oldDataOldRules: matrix.oldDataOldRules.meta ?? {},
      oldDataNewRules: matrix.oldDataNewRules.meta ?? {},
      newDataOldRules: matrix.newDataOldRules.meta ?? {},
      newDataNewRules: matrix.newDataNewRules.meta ?? {},
    },
    ...buckets,
    baselineToTargetDelta,
    summary: {
      totalUniqueFindings: allSignatures.length,
      newFromRuleChangeCount: buckets.newFromRuleChange.length,
      newFromDataChangeCount: buckets.newFromDataChange.length,
      resolvedByDataChangeCount: buckets.resolvedByDataChange.length,
      resolvedByRuleChangeCount: buckets.resolvedByRuleChange.length,
      persistentCount: buckets.persistent.length,
      dualChangeInteractionCount: buckets.dualChangeInteraction.length,
      baselineErrors: baselineToTargetDelta.summary.baselineErrors,
      targetErrors: baselineToTargetDelta.summary.candidateErrors,
      netErrorDelta: baselineToTargetDelta.summary.netErrorDelta,
      regressionDetected: baselineToTargetDelta.summary.regressionDetected,
    },
  };
  return { ...payload, reportSha256: sha256Hex(stableStringify(payload)) };
}
