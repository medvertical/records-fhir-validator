import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';

export const DEFAULT_TERMINOLOGY_AUDIT_MAX_ENTRIES = 5_000;
const MAX_AUDIT_MESSAGE_LENGTH = 512;

export type TerminologyAuditSource =
  | 'local-expansion' | 'local-codesystem' | 'supplement' | 'cache' | 'remote-tx' | 'unverified';

export type TerminologyAuditOutcome =
  | 'valid' | 'invalid' | 'display-mismatch' | 'unverified' | 'error';

export type TerminologyAuditBindingStrength = 'required' | 'extensible' | 'preferred' | 'example';

export interface TerminologyAuditEntry {
  readonly seq: number;
  readonly path: string;
  readonly system?: string;
  readonly version?: string;
  readonly code: string;
  readonly display?: string;
  readonly valueSet?: string;
  readonly bindingStrength?: TerminologyAuditBindingStrength;
  readonly bindingPurpose?: string;
  readonly source: TerminologyAuditSource;
  readonly txServer?: string;
  readonly outcome: TerminologyAuditOutcome;
  readonly durationMs: number;
  readonly message?: string;
}

export type TerminologyAuditEntryInput = Omit<TerminologyAuditEntry, 'seq'>;

export interface TerminologyAuditLogSummary {
  readonly total: number;
  readonly bySource: Readonly<Record<TerminologyAuditSource, number>>;
  readonly byOutcome: Readonly<Record<TerminologyAuditOutcome, number>>;
  readonly remoteCalls: number;
  readonly cacheHits: number;
  readonly unverifiedCount: number;
  readonly txServersUsed: readonly string[];
}

export interface TerminologyAuditLogSnapshot {
  readonly entries: readonly TerminologyAuditEntry[];
  readonly summary: TerminologyAuditLogSummary;
  readonly maxEntries: number;
  readonly truncated: boolean;
  readonly droppedCount: number;
}

export interface TerminologyAuditLogOptions {
  /** Maximum entries retained before dropping further entries. Default: 5000. */
  maxEntries?: number;
  /** Optional explicit collector handle to populate during the scoped run. */
  collector?: TerminologyAuditLogCollector;
  /** When explicitly `false`, executes with no active collector (zero overhead). Default: `true`. */
  enabled?: boolean;
}

export interface TerminologyAuditLogResult<T> {
  readonly result: T;
  readonly auditLog: TerminologyAuditLogSnapshot;
}

export interface TerminologyAuditRemoteLookup {
  readonly kind: 'valueset' | 'codesystem';
  readonly txServer?: string;
  readonly cacheHit: boolean;
  readonly system?: string;
  readonly code: string;
  readonly valueSetUrl?: string;
}

export interface TerminologyAuditSupplementMatch {
  readonly system?: string;
  readonly code: string;
  readonly display: string;
  readonly outcome: 'accepted' | 'mismatch' | 'unverified';
}

export interface TerminologyAuditContainedOutcome {
  readonly system?: string;
  readonly code: string;
  readonly outcome: 'valid' | 'invalid' | 'unverified';
}

export interface TerminologyAuditCallTrace {
  readonly checkValidateCodeCacheHit?: (cacheKey: string) => boolean;
  readonly checkCodeSystemCacheHit?: (cacheKey: string) => boolean;
  localDisplayEvaluated: boolean;
  supplementMatched: boolean;
  readonly supplementMatches: TerminologyAuditSupplementMatch[];
  readonly containedOutcomes: TerminologyAuditContainedOutcome[];
  readonly remoteLookups: TerminologyAuditRemoteLookup[];
}

export interface TerminologyAuditPathScope {
  readonly basePath: string;
  readonly isArray: boolean;
  nextIndex: number;
  readonly codingPathQueues?: Map<string, string[]>;
  readonly overrideSource?: TerminologyAuditSource;
  readonly suppressCodeSystemWrapper?: boolean;
  recordedCount?: number;
}

export interface AuditBindingEvidenceLike {
  readonly outcome: 'valid' | 'invalid' | 'unverified';
  readonly origin: string;
  readonly codeSystemUrl?: string;
  readonly evidencedCodeSystemVersion?: string;
  readonly serverUrl?: string;
  readonly cacheHit?: boolean;
}

export interface AuditIssueLike {
  readonly code?: string;
  readonly severity?: string;
  readonly message?: string;
  readonly details?: string | Record<string, unknown>;
}

export interface AuditCodeInfoLike {
  readonly code: string;
  readonly system?: string;
  readonly version?: string;
  readonly display?: string;
}

export interface AuditCodeSystemResultLike {
  readonly valid: boolean;
  readonly reason?: string;
  readonly message?: string;
  readonly display?: string;
  readonly inactive?: boolean;
  readonly incompleteCodeSystem?: boolean;
  readonly codeSystemVersion?: string;
  readonly issues?: ReadonlyArray<{ readonly code?: string; readonly severity?: string; readonly message?: string }>;
}

export interface AuditOperationCacheLike {
  getValidateCode(key: string): unknown;
  getCodeSystemValidateCode(key: string): unknown;
}

export interface AuditableCodeSystemPortLike {
  validateCodeInCodeSystem(
    code: string, system: string, display?: string,
    fhirVersion?: 'R4' | 'R5' | 'R6', codeSystemVersion?: string, displayLanguage?: string,
  ): Promise<AuditCodeSystemResultLike>;
  validateCodeInLocalCodeSystemOnly(
    code: string, system: string, display?: string,
    fhirVersion?: 'R4' | 'R5' | 'R6', codeSystemVersion?: string,
  ): Promise<AuditCodeSystemResultLike | null>;
  validateCodeInLocalCodeSystemWithLanguage?(
    code: string, system: string, display?: string,
    fhirVersion?: 'R4' | 'R5' | 'R6', codeSystemVersion?: string, displayLanguage?: string,
  ): Promise<AuditCodeSystemResultLike | null>;
  getOperationCache?: () => AuditOperationCacheLike;
  getDefinitionLookup?: () => {
    readonly cache: { hasCodeSystem(url: string): boolean; hasCodeSystemFile(url: string): boolean };
  };
}

const ALL_SOURCES: readonly TerminologyAuditSource[] = [
  'local-expansion', 'local-codesystem', 'supplement', 'cache', 'remote-tx', 'unverified',
];
const ALL_OUTCOMES: readonly TerminologyAuditOutcome[] = [
  'valid', 'invalid', 'display-mismatch', 'unverified', 'error',
];
const BINDING_VIOLATION_CODES = new Set([
  'terminology-binding-required', 'terminology-binding-required-code',
  'terminology-binding-extensible', 'terminology-binding-preferred',
  'terminology-code-invalid', 'terminology-code-inactive', 'terminology-code-system-version-mismatch',
]);
const UNVERIFIED_CS_REASONS = new Set([
  'no-server', 'delegation-disabled', 'snapshot-unavailable', 'circuit-open',
  'remote-budget-exhausted', 'national-extension-unverified', 'system-unresolvable', 'display-unverified',
]);

const auditLogStorage = new AsyncLocalStorage<TerminologyAuditLogCollector>();
const callTraceStorage = new AsyncLocalStorage<TerminologyAuditCallTrace>();
const pathScopeStorage = new AsyncLocalStorage<TerminologyAuditPathScope>();
const auditedTerminologyPorts = new WeakSet<object>();

function normalizeMaxEntries(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, Math.floor(value))
    : DEFAULT_TERMINOLOGY_AUDIT_MAX_ENTRIES;
}

function normalizeDurationMs(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.round(value * 1000) / 1000 : 0;
}

/**
 * Strips credentials, auth scope suffixes, query strings, and fragments from
 * a terminology server URL so tokens and secrets are never persisted.
 */
export function sanitizeTxServerUrl(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  let candidate = raw.trim();
  if (!candidate) return undefined;
  const authScopeIndex = candidate.indexOf('|auth:');
  if (authScopeIndex >= 0) candidate = candidate.slice(0, authScopeIndex).trim();
  if (!candidate) return undefined;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    let normalized = parsed.toString();
    while (normalized.endsWith('/')) normalized = normalized.slice(0, -1);
    return normalized;
  } catch {
    return undefined;
  }
}

const EMBEDDED_URL_PATTERN = /https?:\/\/[^\s'"<>)]+/gi;
const AUTH_HEADER_PATTERN = /\b(?:Authorization\s*:\s*)?(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi;

function sanitizeAuditMessage(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const scrubbed = trimmed
    .replace(EMBEDDED_URL_PATTERN, match => sanitizeTxServerUrl(match) ?? '[redacted-url]')
    .replace(AUTH_HEADER_PATTERN, '[redacted-auth]');
  return scrubbed.length <= MAX_AUDIT_MESSAGE_LENGTH
    ? scrubbed
    : `${scrubbed.slice(0, MAX_AUDIT_MESSAGE_LENGTH - 3)}...`;
}

function buildFrozenEntry(seq: number, input: TerminologyAuditEntryInput): TerminologyAuditEntry {
  const txServer = sanitizeTxServerUrl(input.txServer);
  const message = sanitizeAuditMessage(input.message);
  return Object.freeze({
    seq,
    path: input.path,
    ...(input.system ? { system: input.system } : {}),
    ...(input.version ? { version: input.version } : {}),
    code: input.code,
    ...(input.display !== undefined ? { display: input.display } : {}),
    ...(input.valueSet ? { valueSet: input.valueSet } : {}),
    ...(input.bindingStrength ? { bindingStrength: input.bindingStrength } : {}),
    ...(input.bindingPurpose ? { bindingPurpose: input.bindingPurpose } : {}),
    source: input.source,
    ...(txServer ? { txServer } : {}),
    outcome: input.outcome,
    durationMs: normalizeDurationMs(input.durationMs),
    ...(message ? { message } : {}),
  });
}

export class TerminologyAuditLogCollector {
  readonly maxEntries: number;
  private readonly _entries: TerminologyAuditEntry[] = [];
  private _seq = 0;
  private _truncated = false;
  private _droppedCount = 0;

  constructor(options?: { maxEntries?: number }) {
    this.maxEntries = normalizeMaxEntries(options?.maxEntries);
  }

  get entries(): readonly TerminologyAuditEntry[] { return this._entries; }
  get truncated(): boolean { return this._truncated; }
  get droppedCount(): number { return this._droppedCount; }

  record(input: TerminologyAuditEntryInput): TerminologyAuditEntry | undefined {
    const scope = pathScopeStorage.getStore();
    if (scope) scope.recordedCount = (scope.recordedCount ?? 0) + 1;
    if (this._entries.length >= this.maxEntries) {
      this._truncated = true;
      this._droppedCount += 1;
      return undefined;
    }
    const entry = buildFrozenEntry(++this._seq, input);
    this._entries.push(entry);
    return entry;
  }

  /** Appends entries from a child collector in deterministic order, enforcing the cap. */
  absorb(child: TerminologyAuditLogCollector): void {
    for (const entry of child._entries) {
      if (this._entries.length >= this.maxEntries) {
        this._truncated = true;
        this._droppedCount += 1;
        continue;
      }
      this._entries.push(Object.freeze({ ...entry, seq: ++this._seq }));
    }
    if (child._droppedCount > 0) {
      this._truncated = true;
      this._droppedCount += child._droppedCount;
    }
  }

  summarize(): TerminologyAuditLogSummary { return summarizeTerminologyAuditLog(this._entries); }

  snapshot(): TerminologyAuditLogSnapshot {
    const entries = Object.freeze([...this._entries]);
    return Object.freeze({
      entries,
      summary: summarizeTerminologyAuditLog(entries),
      maxEntries: this.maxEntries,
      truncated: this._truncated,
      droppedCount: this._droppedCount,
    });
  }

  clear(): void {
    this._entries.length = 0;
    this._seq = 0;
    this._truncated = false;
    this._droppedCount = 0;
  }
}

export function createTerminologyAuditLogCollector(
  options?: { maxEntries?: number },
): TerminologyAuditLogCollector {
  return new TerminologyAuditLogCollector(options);
}

/**
 * Runs `fn` with an isolated `AsyncLocalStorage` terminology audit collector.
 * Concurrent calls never cross-contaminate; `{ enabled: false }` incurs zero overhead.
 */
export function runWithTerminologyAuditLog<T>(
  options: TerminologyAuditLogOptions | TerminologyAuditLogCollector | undefined,
  fn: (collector: TerminologyAuditLogCollector) => T,
): T {
  if (options instanceof TerminologyAuditLogCollector) {
    return auditLogStorage.run(options, () => fn(options));
  }
  if (options?.enabled === false) {
    const disabled = options.collector ?? new TerminologyAuditLogCollector({ maxEntries: 0 });
    return auditLogStorage.exit(() => fn(disabled));
  }
  const collector = options?.collector ?? new TerminologyAuditLogCollector({ maxEntries: options?.maxEntries });
  return auditLogStorage.run(collector, () => fn(collector));
}

export async function collectTerminologyAuditLog<T>(
  options: TerminologyAuditLogOptions | undefined,
  fn: () => Promise<T> | T,
): Promise<TerminologyAuditLogResult<T>> {
  let activeCollector!: TerminologyAuditLogCollector;
  const result = await runWithTerminologyAuditLog(options, collector => {
    activeCollector = collector;
    return fn();
  });
  return { result, auditLog: activeCollector.snapshot() };
}

export function getActiveTerminologyAuditLog(): TerminologyAuditLogCollector | undefined {
  return auditLogStorage.getStore();
}

export function isTerminologyAuditLogActive(): boolean {
  return auditLogStorage.getStore() !== undefined;
}

export function recordTerminologyAuditEntry(
  input: TerminologyAuditEntryInput,
): TerminologyAuditEntry | undefined {
  const collector = auditLogStorage.getStore();
  return collector ? collector.record(input) : undefined;
}

export function summarizeTerminologyAuditLog(
  entries: readonly TerminologyAuditEntry[],
): TerminologyAuditLogSummary {
  const bySource: Record<TerminologyAuditSource, number> = {
    'local-expansion': 0, 'local-codesystem': 0, supplement: 0, cache: 0, 'remote-tx': 0, unverified: 0,
  };
  const byOutcome: Record<TerminologyAuditOutcome, number> = {
    valid: 0, invalid: 0, 'display-mismatch': 0, unverified: 0, error: 0,
  };
  const txServers = new Set<string>();
  for (const entry of entries) {
    if (ALL_SOURCES.includes(entry.source)) bySource[entry.source] += 1;
    if (ALL_OUTCOMES.includes(entry.outcome)) byOutcome[entry.outcome] += 1;
    if (entry.txServer) txServers.add(entry.txServer);
  }
  return Object.freeze({
    total: entries.length,
    bySource: Object.freeze(bySource),
    byOutcome: Object.freeze(byOutcome),
    remoteCalls: bySource['remote-tx'],
    cacheHits: bySource.cache,
    unverifiedCount: byOutcome.unverified,
    txServersUsed: Object.freeze([...txServers].sort((a, b) => a.localeCompare(b))),
  });
}

export function nowAuditMs(): number { return performance.now(); }

export function elapsedAuditMs(startMs: number): number {
  return normalizeDurationMs(performance.now() - startMs);
}

/** Runs parallel items with deterministic audit ordering when active, plain `Promise.all` when disabled. */
export async function runAuditedOrderedParallel<T, R>(
  items: readonly T[],
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const parent = auditLogStorage.getStore();
  if (!parent || items.length <= 1) return Promise.all(items.map(fn));
  const children = items.map(() => new TerminologyAuditLogCollector({ maxEntries: parent.maxEntries }));
  const results = await Promise.all(
    items.map((item, index) => auditLogStorage.run(children[index], () => fn(item, index))),
  );
  for (const child of children) parent.absorb(child);
  return results;
}

export function runWithTerminologyAuditCallTrace<T>(
  hooks: Pick<TerminologyAuditCallTrace, 'checkValidateCodeCacheHit' | 'checkCodeSystemCacheHit'>,
  fn: (trace: TerminologyAuditCallTrace) => T,
): T {
  const trace: TerminologyAuditCallTrace = {
    checkValidateCodeCacheHit: hooks.checkValidateCodeCacheHit,
    checkCodeSystemCacheHit: hooks.checkCodeSystemCacheHit,
    localDisplayEvaluated: false,
    supplementMatched: false,
    supplementMatches: [],
    containedOutcomes: [],
    remoteLookups: [],
  };
  return callTraceStorage.run(trace, () => fn(trace));
}

export function observeLocalDisplayAssessment(
  system: string | undefined,
  code: string,
  display: string,
  outcome: 'accepted' | 'mismatch' | 'unverified',
  supplementAuthoritative: boolean,
): void {
  const trace = callTraceStorage.getStore();
  if (!trace) return;
  trace.localDisplayEvaluated = true;
  if (supplementAuthoritative) {
    trace.supplementMatched = true;
    trace.supplementMatches.push({ ...(system ? { system } : {}), code, display, outcome });
  }
}

export function observeContainedValueSetOutcome<O extends 'valid' | 'invalid' | 'unverified'>(
  system: string | undefined,
  code: string,
  outcome: O,
): O {
  const trace = callTraceStorage.getStore();
  if (trace) trace.containedOutcomes.push({ ...(system ? { system } : {}), code, outcome });
  return outcome;
}

export function observeValueSetCacheKeyLookup(
  serverUrl: string,
  system: string | undefined,
  code: string,
  valueSetUrl: string,
  cacheKey: string,
): string {
  const trace = callTraceStorage.getStore();
  if (!trace) return cacheKey;
  trace.remoteLookups.push({
    kind: 'valueset',
    txServer: sanitizeTxServerUrl(serverUrl),
    cacheHit: trace.checkValidateCodeCacheHit?.(cacheKey) === true,
    ...(system ? { system } : {}),
    code,
    valueSetUrl,
  });
  return cacheKey;
}

export function observeCodeSystemCacheKeyLookup(
  serverUrl: string,
  system: string,
  code: string,
  _display: string | undefined,
  cacheKey: string,
): string {
  const trace = callTraceStorage.getStore();
  if (!trace) return cacheKey;
  trace.remoteLookups.push({
    kind: 'codesystem',
    txServer: sanitizeTxServerUrl(serverUrl),
    cacheHit: trace.checkCodeSystemCacheHit?.(cacheKey) === true,
    system,
    code,
  });
  return cacheKey;
}

export function codingPathSignature(
  system: string | undefined, code: string, version?: string, display?: string,
): string {
  return JSON.stringify([system ?? '', code, version ?? '', display ?? '']);
}

export function runWithTerminologyAuditPathScope<T>(scope: TerminologyAuditPathScope, fn: () => T): T {
  return pathScopeStorage.run(scope, fn);
}

export function getActiveTerminologyAuditPathScope(): TerminologyAuditPathScope | undefined {
  return pathScopeStorage.getStore();
}

export function buildCodingPathQueues(
  codings: readonly unknown[], basePath: string, isArray: boolean,
): Map<string, string[]> {
  const queues = new Map<string, string[]>();
  for (let i = 0; i < codings.length; i++) {
    const raw = codings[i];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const rec = raw as Record<string, unknown>;
    if (typeof rec.system !== 'string' || typeof rec.code !== 'string') continue;
    const sig = codingPathSignature(
      rec.system, rec.code,
      typeof rec.version === 'string' ? rec.version : undefined,
      typeof rec.display === 'string' ? rec.display : undefined,
    );
    const fullPath = isArray ? `${basePath}[${i}]` : basePath;
    const bucket = queues.get(sig);
    if (bucket) bucket.push(fullPath);
    else queues.set(sig, [fullPath]);
  }
  return queues;
}

export function resolveScopedCodingPath(
  system: string | undefined, code: string, version?: string, display?: string,
): string {
  const scope = pathScopeStorage.getStore();
  if (!scope) return system ?? 'CodeSystem';
  const exact = scope.codingPathQueues?.get(codingPathSignature(system, code, version, display))?.shift();
  if (exact) return exact;
  if (scope.isArray) return `${scope.basePath}[${scope.nextIndex++}]`;
  return scope.basePath;
}

function issueDetailsRecord(issue: AuditIssueLike): Record<string, unknown> | undefined {
  return issue.details && typeof issue.details === 'object' ? issue.details : undefined;
}

function matchesIssueCoding(issue: AuditIssueLike, codeInfo: AuditCodeInfoLike): boolean {
  const details = issueDetailsRecord(issue);
  if (!details) return true;
  if (typeof details.code === 'string' && details.code !== codeInfo.code) return false;
  if (typeof details.system === 'string' && codeInfo.system && details.system !== codeInfo.system) return false;
  return true;
}

export function classifyBindingAuditEntry(params: {
  readonly path: string;
  readonly codeInfo: AuditCodeInfoLike;
  readonly valueSet: string;
  readonly bindingStrength: TerminologyAuditBindingStrength;
  readonly bindingPurpose?: string;
  readonly evidence?: AuditBindingEvidenceLike;
  readonly trace: TerminologyAuditCallTrace;
  readonly issues: readonly AuditIssueLike[];
  readonly durationMs: number;
  readonly wasLocalExpansionCached?: boolean;
}): TerminologyAuditEntryInput {
  const { path, codeInfo, valueSet, bindingStrength, bindingPurpose, evidence, trace, issues, durationMs, wasLocalExpansionCached } = params;
  const relevant = issues.filter(issue => matchesIssueCoding(issue, codeInfo));
  const displayIssue = relevant.find(issue => issue.code === 'terminology-display-mismatch');
  const unverifiedIssue = relevant.find(issue =>
    issue.code === 'terminology-binding-unverified'
    || issue.code === 'terminology-valueset-unavailable'
    || issueDetailsRecord(issue)?.validationComplete === false,
  );
  const violationIssue = relevant.find(issue => issue.code !== undefined && BINDING_VIOLATION_CODES.has(issue.code));

  const supplementMatch = trace.supplementMatches.find(
    match => match.code === codeInfo.code
      && (!codeInfo.system || !match.system || match.system === codeInfo.system)
      && (!codeInfo.display || match.display === codeInfo.display),
  );
  const contained = trace.containedOutcomes.find(
    item => item.code === codeInfo.code && (!codeInfo.system || !item.system || item.system === codeInfo.system),
  );
  const remoteLookup = [...trace.remoteLookups].reverse().find(
    lookup => lookup.code === codeInfo.code && (!codeInfo.system || !lookup.system || lookup.system === codeInfo.system),
  );

  let source: TerminologyAuditSource;
  let outcome: TerminologyAuditOutcome;
  let txServer = sanitizeTxServerUrl(evidence?.serverUrl ?? remoteLookup?.txServer);

  if (contained) {
    outcome = contained.outcome;
    source = contained.outcome === 'unverified' ? 'unverified' : supplementMatch ? 'supplement' : 'local-expansion';
  } else if (evidence) {
    outcome = evidence.outcome;
    const isRemote = evidence.origin === 'live-validate-code' || evidence.origin === 'live-expand';
    if (supplementMatch) source = 'supplement';
    else if (evidence.cacheHit === true || remoteLookup?.cacheHit === true) source = 'cache';
    else if (isRemote) {
      if (evidence.outcome === 'unverified' && !txServer) source = 'unverified';
      else {
        source = 'remote-tx';
        if (evidence.outcome === 'unverified' && (unverifiedIssue ? issueDetailsRecord(unverifiedIssue)?.reason : undefined) === 'server-failure') outcome = 'error';
      }
    } else if (evidence.outcome === 'unverified') source = 'unverified';
    else source = wasLocalExpansionCached ? 'cache' : 'local-expansion';
  } else if (supplementMatch) {
    source = 'supplement';
    outcome = displayIssue ? 'display-mismatch' : violationIssue ? 'invalid' : 'valid';
  } else if (remoteLookup) {
    source = remoteLookup.cacheHit ? 'cache' : 'remote-tx';
    txServer = remoteLookup.txServer;
    outcome = unverifiedIssue ? 'unverified' : violationIssue ? 'invalid' : 'valid';
  } else if (unverifiedIssue) {
    source = 'unverified';
    outcome = 'unverified';
  } else {
    source = 'local-expansion';
    outcome = violationIssue ? 'invalid' : 'valid';
  }

  if (displayIssue && outcome === 'valid') {
    outcome = 'display-mismatch';
    if (supplementMatch) source = 'supplement';
  }
  const message = outcome === 'display-mismatch' ? displayIssue?.message
    : outcome === 'invalid' ? violationIssue?.message
      : outcome === 'unverified' || outcome === 'error' ? (unverifiedIssue?.message ?? violationIssue?.message)
        : undefined;

  return {
    path,
    ...(codeInfo.system ?? evidence?.codeSystemUrl ? { system: codeInfo.system ?? evidence?.codeSystemUrl } : {}),
    ...(codeInfo.version ?? evidence?.evidencedCodeSystemVersion
      ? { version: codeInfo.version ?? evidence?.evidencedCodeSystemVersion } : {}),
    code: codeInfo.code,
    ...(codeInfo.display !== undefined ? { display: codeInfo.display } : {}),
    valueSet,
    bindingStrength,
    ...(bindingPurpose ? { bindingPurpose } : {}),
    source,
    ...(txServer ? { txServer } : {}),
    outcome,
    durationMs,
    ...(message ? { message } : {}),
  };
}

export function classifyCodeSystemAuditResult(params: {
  readonly path: string;
  readonly code: string;
  readonly system: string;
  readonly display?: string;
  readonly version?: string;
  readonly result: AuditCodeSystemResultLike;
  readonly trace: TerminologyAuditCallTrace;
  readonly localCodeSystemKnown: boolean;
  readonly durationMs: number;
  readonly overrideSource?: TerminologyAuditSource;
}): TerminologyAuditEntryInput {
  const { path, code, system, display, version, result, trace, localCodeSystemKnown, durationMs, overrideSource } = params;
  const remoteLookup = [...trace.remoteLookups].reverse().find(
    lookup => lookup.kind === 'codesystem' && lookup.code === code,
  ) ?? trace.remoteLookups.at(-1);
  const txServer = remoteLookup?.txServer;
  const displayIssue = result.issues?.find(
    issue => issue.code === 'invalid-display' && (issue.severity === 'error' || issue.severity === 'warning'),
  );

  let outcome: TerminologyAuditOutcome;
  if (result.reason === 'server-failure') outcome = 'error';
  else if (result.reason === 'display-mismatch' || displayIssue) outcome = 'display-mismatch';
  else if (
    (result.reason !== undefined && UNVERIFIED_CS_REASONS.has(result.reason))
    || (result.reason === 'code-unknown' && result.incompleteCodeSystem === true)
  ) outcome = 'unverified';
  else outcome = result.valid ? 'valid' : 'invalid';

  let source: TerminologyAuditSource;
  if (overrideSource) source = overrideSource;
  else if (trace.supplementMatched) source = 'supplement';
  else if (remoteLookup) source = remoteLookup.cacheHit ? 'cache' : 'remote-tx';
  else if (outcome === 'unverified') source = 'unverified';
  else if (localCodeSystemKnown || !result.valid) source = 'local-codesystem';
  else {
    // Bare `{ valid: true }` with no local CodeSystem and no remote lookup means unverified pass-through.
    source = 'unverified';
    outcome = 'unverified';
  }

  const message = outcome === 'valid' ? undefined : (displayIssue?.message ?? result.message ?? result.issues?.[0]?.message);
  return {
    path,
    system,
    ...(version ?? result.codeSystemVersion ? { version: version ?? result.codeSystemVersion } : {}),
    code,
    ...(display !== undefined ? { display } : {}),
    source,
    ...(txServer ? { txServer } : {}),
    outcome,
    durationMs,
    ...(message ? { message } : {}),
  };
}

export function extractAuditCodeInfos(value: unknown): Array<AuditCodeInfoLike & { readonly codingIndex?: number }> {
  if (typeof value === 'string') return value.length > 0 ? [{ code: value }] : [];
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  const rec = value as Record<string, unknown>;
  if (typeof rec.code === 'string' && rec.code.length > 0 && !Array.isArray(rec.coding)) {
    return [{
      code: rec.code,
      ...(typeof rec.system === 'string' && rec.system ? { system: rec.system } : {}),
      ...(typeof rec.version === 'string' && rec.version ? { version: rec.version } : {}),
      ...(typeof rec.display === 'string' ? { display: rec.display } : {}),
    }];
  }
  if (!Array.isArray(rec.coding)) return [];
  const out: Array<AuditCodeInfoLike & { readonly codingIndex?: number }> = [];
  for (let i = 0; i < rec.coding.length; i++) {
    const raw = rec.coding[i];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const coding = raw as Record<string, unknown>;
    if (typeof coding.code !== 'string' || coding.code.length === 0) continue;
    out.push({
      code: coding.code,
      ...(typeof coding.system === 'string' && coding.system ? { system: coding.system } : {}),
      ...(typeof coding.version === 'string' && coding.version ? { version: coding.version } : {}),
      ...(typeof coding.display === 'string' ? { display: coding.display } : {}),
      codingIndex: i,
    });
  }
  return out;
}

export function buildAuditCacheHooks(
  operationCache: AuditOperationCacheLike | undefined,
): Pick<TerminologyAuditCallTrace, 'checkValidateCodeCacheHit' | 'checkCodeSystemCacheHit'> {
  return {
    checkValidateCodeCacheHit: operationCache ? key => operationCache.getValidateCode(key) !== undefined : undefined,
    checkCodeSystemCacheHit: operationCache ? key => operationCache.getCodeSystemValidateCode(key) !== undefined : undefined,
  };
}

export async function runAuditedBindingEvaluation<TIssue extends AuditIssueLike, TEvidence extends AuditBindingEvidenceLike>(params: {
  readonly candidate: unknown;
  readonly valueSet: string;
  readonly bindingStrength: TerminologyAuditBindingStrength;
  readonly bindingPurpose?: string;
  readonly path: string;
  readonly operationCache?: AuditOperationCacheLike;
  readonly wasLocalExpansionCached?: boolean;
  readonly execute: () => Promise<TIssue[]>;
  readonly runWithEvidenceCollector: <R>(fn: (collector: TEvidence[]) => Promise<R>) => Promise<R>;
  readonly forwardEvidence: (evidence: TEvidence) => void;
  readonly canonicalsEquivalent: (left: string | undefined, right: string | undefined) => boolean;
}): Promise<TIssue[]> {
  const extracted = extractAuditCodeInfos(params.candidate);
  if (extracted.length === 0) return params.execute();
  const startMs = nowAuditMs();
  const capturedEvidence: TEvidence[] = [];
  const { issues, trace } = await runWithTerminologyAuditCallTrace(
    buildAuditCacheHooks(params.operationCache),
    async activeTrace => {
      try {
        const result = await params.runWithEvidenceCollector(async innerCollector => {
          const out = await params.execute();
          capturedEvidence.push(...innerCollector);
          return out;
        });
        return { issues: result, trace: activeTrace };
      } catch (error) {
        const durationMs = elapsedAuditMs(startMs);
        const lastRemote = activeTrace.remoteLookups.at(-1);
        for (const item of extracted) {
          recordTerminologyAuditEntry({
            path: item.codingIndex !== undefined ? `${params.path}.coding[${item.codingIndex}]` : params.path,
            ...(item.system ? { system: item.system } : {}),
            ...(item.version ? { version: item.version } : {}),
            code: item.code,
            ...(item.display !== undefined ? { display: item.display } : {}),
            valueSet: params.valueSet,
            bindingStrength: params.bindingStrength,
            ...(params.bindingPurpose ? { bindingPurpose: params.bindingPurpose } : {}),
            source: lastRemote ? 'remote-tx' : 'unverified',
            ...(lastRemote?.txServer ? { txServer: lastRemote.txServer } : {}),
            outcome: 'error',
            durationMs,
            message: error instanceof Error ? error.message : String(error),
          });
        }
        throw error;
      }
    },
  );
  for (const ev of capturedEvidence) params.forwardEvidence(ev);
  const durationMs = elapsedAuditMs(startMs);
  for (let i = 0; i < extracted.length; i++) {
    const codeInfo = extracted[i];
    const entryPath = codeInfo.codingIndex !== undefined ? `${params.path}.coding[${codeInfo.codingIndex}]` : params.path;
    const evidence = capturedEvidence[i]
      ?? capturedEvidence.find(ev => !codeInfo.system || !ev.codeSystemUrl || params.canonicalsEquivalent(ev.codeSystemUrl, codeInfo.system));
    recordTerminologyAuditEntry(classifyBindingAuditEntry({
      path: entryPath, codeInfo, valueSet: params.valueSet, bindingStrength: params.bindingStrength,
      bindingPurpose: params.bindingPurpose, evidence, trace, issues, durationMs,
      wasLocalExpansionCached: params.wasLocalExpansionCached,
    }));
  }
  return issues;
}

export function createAuditedTerminologyPort<TPort extends AuditableCodeSystemPortLike>(
  port: TPort,
  isVerifiedResult: (result: AuditCodeSystemResultLike) => boolean,
): TPort {
  if (auditedTerminologyPorts.has(port)) return port;
  const cacheHooks = buildAuditCacheHooks(port.getOperationCache?.());
  const hasLocalCached = (system: string, version?: string): boolean => {
    const cache = port.getDefinitionLookup?.()?.cache;
    if (!cache) return false;
    if (version && (cache.hasCodeSystem(`${system}|${version}`) || cache.hasCodeSystemFile(`${system}|${version}`))) return true;
    return cache.hasCodeSystem(system) || cache.hasCodeSystemFile(system);
  };

  const auditedValidateCodeInCodeSystem: AuditableCodeSystemPortLike['validateCodeInCodeSystem'] = async (
    code, system, display, fhirVersion, codeSystemVersion, displayLanguage,
  ) => {
    if (!isTerminologyAuditLogActive()) {
      return port.validateCodeInCodeSystem(code, system, display, fhirVersion, codeSystemVersion, displayLanguage);
    }
    const scope = getActiveTerminologyAuditPathScope();
    if (scope?.suppressCodeSystemWrapper) {
      return port.validateCodeInCodeSystem(code, system, display, fhirVersion, codeSystemVersion, displayLanguage);
    }
    const startMs = nowAuditMs();
    const path = resolveScopedCodingPath(system, code, codeSystemVersion, display);
    return runWithTerminologyAuditCallTrace(cacheHooks, async trace => {
      try {
        const result = await port.validateCodeInCodeSystem(code, system, display, fhirVersion, codeSystemVersion, displayLanguage);
        const localKnown = trace.localDisplayEvaluated || result.display !== undefined || result.inactive !== undefined
          || isVerifiedResult(result) || hasLocalCached(system, codeSystemVersion);
        recordTerminologyAuditEntry(classifyCodeSystemAuditResult({
          path, code, system, display, version: codeSystemVersion, result, trace,
          localCodeSystemKnown: localKnown, durationMs: elapsedAuditMs(startMs), overrideSource: scope?.overrideSource,
        }));
        return result;
      } catch (error) {
        const remoteLookup = trace.remoteLookups.at(-1);
        recordTerminologyAuditEntry({
          path, system, code,
          ...(codeSystemVersion ? { version: codeSystemVersion } : {}),
          ...(display !== undefined ? { display } : {}),
          source: remoteLookup ? 'remote-tx' : (scope?.overrideSource ?? 'local-codesystem'),
          ...(remoteLookup?.txServer ? { txServer: remoteLookup.txServer } : {}),
          outcome: 'error',
          durationMs: elapsedAuditMs(startMs),
          message: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
    });
  };

  const auditedLocal = async <R extends AuditCodeSystemResultLike | null>(
    invoke: () => Promise<R>, code: string, system: string, display?: string, codeSystemVersion?: string,
  ): Promise<R> => {
    if (!isTerminologyAuditLogActive() || getActiveTerminologyAuditPathScope()?.suppressCodeSystemWrapper) return invoke();
    const scope = getActiveTerminologyAuditPathScope();
    const startMs = nowAuditMs();
    return runWithTerminologyAuditCallTrace(cacheHooks, async trace => {
      const result = await invoke();
      if (result !== null) {
        recordTerminologyAuditEntry(classifyCodeSystemAuditResult({
          path: resolveScopedCodingPath(system, code, codeSystemVersion, display),
          code, system, display, version: codeSystemVersion, result, trace,
          localCodeSystemKnown: true, durationMs: elapsedAuditMs(startMs), overrideSource: scope?.overrideSource,
        }));
      }
      return result;
    });
  };

  const wrapper = new Proxy(port, {
    get(target, property) {
      if (property === 'validateCodeInCodeSystem') return auditedValidateCodeInCodeSystem;
      if (property === 'validateCodeInLocalCodeSystemOnly') {
        return (code: string, system: string, display?: string, fhirVersion?: 'R4' | 'R5' | 'R6', codeSystemVersion?: string) =>
          auditedLocal(() => target.validateCodeInLocalCodeSystemOnly(code, system, display, fhirVersion, codeSystemVersion),
            code, system, display, codeSystemVersion);
      }
      if (property === 'validateCodeInLocalCodeSystemWithLanguage' && target.validateCodeInLocalCodeSystemWithLanguage) {
        const bound = target.validateCodeInLocalCodeSystemWithLanguage.bind(target);
        return (code: string, system: string, display?: string, fhirVersion?: 'R4' | 'R5' | 'R6', codeSystemVersion?: string, displayLanguage?: string) =>
          auditedLocal(() => bound(code, system, display, fhirVersion, codeSystemVersion, displayLanguage),
            code, system, display, codeSystemVersion);
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  auditedTerminologyPorts.add(wrapper);
  return wrapper;
}
