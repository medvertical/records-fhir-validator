import type { TerminologyBindingEvidence, TerminologyBindingEvidenceOrigin, TerminologyEditionEvidenceState } from '@records-fhir/validation-types';
import { AsyncLocalStorage } from 'node:async_hooks';
import { selectedCanonicalAlias } from '../core/structure-definition-types.js';
import type { RemoteValueSetUnverifiedReason } from '../issues/issue-factory.js';
import type { PinnedCanonicalSource } from '../package/canonical-pin-context.js';
import type { ProfileSourceContext } from '../persistence/profile-source.js';
import type { CodeBindingOutcome, CodeSystem, TerminologyResolutionConfig, TerminologyServerOverride, ValueSet, ValueSetExpansionContains } from './valueset-types.js';

// HL7 NamingSystem/HPO lists both active URI identifiers for the same namespace,
// and early us.nlm.vsac#0.3.0 encoded CDC Race & Ethnicity under its VSAC URI
// before normalizing to canonical HL7/US Core urn:oid:2.16.840.1.113883.6.238.
const CODE_SYSTEM_IDENTITY_ALIASES: ReadonlyMap<string, string> = new Map([
  ['http://purl.obolibrary.org/obo/hp.owl', 'http://human-phenotype-ontology.org'],
  ['http://cts.nlm.nih.gov/fhir/cs/cdcrec', 'urn:oid:2.16.840.1.113883.6.238'],
]);

/** Concurrent registered identifiers, excluding compatibility replacements of older canonicals. */
export function normalizeCodeSystemIdentity(systemUrl: string): string {
  const [canonical] = systemUrl.split('|');
  return CODE_SYSTEM_IDENTITY_ALIASES.get(canonical) ?? canonical;
}

export function codeSystemIdentitiesEquivalent(left: string | undefined, right: string | undefined): boolean {
  return Boolean(left && right && normalizeCodeSystemIdentity(left) === normalizeCodeSystemIdentity(right));
}

/**
 * Resolve published predecessor canonicals whose replacement preserves the
 * CodeSystem semantics and code namespace.
 */
export function normalizeKnownCodeSystemCanonical(systemUrl: string): string {
  const canonical = normalizeCodeSystemIdentity(systemUrl);
  return selectedCanonicalAlias('codeSystems', canonical);
}

export function codeSystemCanonicalsEquivalent(
  left: string | undefined,
  right: string | undefined,
): boolean {
  if (!left || !right) return false;
  return normalizeKnownCodeSystemCanonical(left) === normalizeKnownCodeSystemCanonical(right);
}

export function codeSystemCanonicalCandidates(systemUrl: string): string[] {
  const candidates = new Set<string>([systemUrl]);
  const normalized = normalizeKnownCodeSystemCanonical(systemUrl);
  candidates.add(normalized);
  const identity = normalizeCodeSystemIdentity(systemUrl);
  candidates.add(identity);
  // Concurrent/alias identifiers in CODE_SYSTEM_IDENTITY_ALIASES are bidirectional:
  // when a ValueSet expansion stores the alias URI (e.g. us.nlm.vsac#0.3.0's
  // http://cts.nlm.nih.gov/fhir/cs/cdcrec) and the Coding uses the canonical URI
  // (urn:oid:2.16.840.1.113883.6.238), membership checks must try both forms.
  for (const [alias, canonical] of CODE_SYSTEM_IDENTITY_ALIASES) {
    if (canonical === identity || canonical === normalized) {
      candidates.add(alias);
    }
  }
  return Array.from(candidates);
}

export interface BindingResolutionEvidence {
  outcome: CodeBindingOutcome;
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

export interface ValueSetExpansionProvenance {
  origin: Extract<TerminologyBindingEvidenceOrigin, 'live-expand' | 'frozen-snapshot' | 'local-package' | 'built-in'>;
  serverUrl?: string;
  snapshotSha256?: string;
  valueSetVersion?: string;
  /** Only systems with a single unambiguous edition in this expansion. */
  codeSystemVersions?: Record<string, string>;
}

const collectorStorage = new AsyncLocalStorage<TerminologyBindingEvidence[]>();

export function withTerminologyBindingEvidenceCollector<T>(
  run: (collector: TerminologyBindingEvidence[]) => T,
): T {
  const collector: TerminologyBindingEvidence[] = [];
  return collectorStorage.run(collector, () => run(collector));
}

export function recordTerminologyBindingEvidence(entry: TerminologyBindingEvidence): void {
  const collector = collectorStorage.getStore();
  if (collector) collector.push(entry);
}

export function bindingEvidenceKey(
  code: string,
  system: string | undefined,
  valueSetUrl: string,
  fhirVersion: string | undefined,
  codeSystemVersion: string | undefined,
): string {
  return JSON.stringify([fhirVersion ?? '', valueSetUrl, system ?? '', code, codeSystemVersion ?? '']);
}

export function splitValueSetCanonical(valueSetUrl: string): {
  valueSetUrl: string;
  valueSetVersion?: string;
} {
  const pipeIndex = valueSetUrl.indexOf('|');
  if (pipeIndex === -1) return { valueSetUrl: valueSetUrl.trim() };
  const base = valueSetUrl.slice(0, pipeIndex).trim();
  const version = valueSetUrl.slice(pipeIndex + 1).trim();
  return version ? { valueSetUrl: base, valueSetVersion: version } : { valueSetUrl: base };
}

export function redactTerminologyServerUrl(value: string | undefined): string | undefined {
  if (!value?.trim()) return undefined;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
    url.username = '';
    url.password = '';
    url.hash = '';
    for (const key of [...url.searchParams.keys()]) {
      if (/(?:token|secret|password|passwd|api[_-]?key|authorization|signature|sig)/i.test(key)) {
        url.searchParams.set(key, '[redacted]');
      }
    }
    return url.toString().replace(/\/$/, '');
  } catch {
    return undefined;
  }
}

function collectExpansionContainsVersions(
  contains: ValueSetExpansionContains[] | undefined,
  system: string,
  versions: Set<string>,
  state: { hasUnversioned: boolean },
): void {
  if (!Array.isArray(contains)) return;
  for (const item of contains) {
    if (item.system && codeSystemCanonicalsEquivalent(item.system, system)) {
      const version = typeof item.version === 'string' && item.version.trim() && item.version.trim() !== '*'
        ? item.version.trim() : undefined;
      if (version) versions.add(version);
      else state.hasUnversioned = true;
    }
    if (Array.isArray(item.contains)) {
      collectExpansionContainsVersions(item.contains, system, versions, state);
    }
  }
}

function readExpansionParameterValue(
  parameter: { valueUri?: string; valueString?: string; valueCanonical?: string },
): string | undefined {
  const raw = parameter.valueCanonical ?? parameter.valueUri ?? parameter.valueString;
  return typeof raw === 'string' ? raw : undefined;
}

function collectExpansionParameterVersions(
  parameters: NonNullable<ValueSet['expansion']>['parameter'],
  system: string,
): Set<string> {
  const versions = new Set<string>();
  if (!Array.isArray(parameters)) return versions;
  for (const parameter of parameters) {
    if (!['used-codesystem', 'x-used-system', 'version'].includes(parameter.name)) continue;
    const raw = readExpansionParameterValue(parameter as { valueUri?: string; valueString?: string; valueCanonical?: string });
    if (!raw) continue;
    const pipeIndex = raw.indexOf('|');
    if (pipeIndex === -1) continue;
    const canonical = raw.slice(0, pipeIndex).trim();
    const version = raw.slice(pipeIndex + 1).trim();
    if (canonical && version && version !== '*' && codeSystemCanonicalsEquivalent(canonical, system)) {
      versions.add(version);
    }
  }
  return versions;
}

/**
 * Determine whether a local or frozen-snapshot ValueSet/CodeSystem unambiguously
 * proves a single CodeSystem edition for `system`. Returns undefined when absent,
 * wildcarded, or ambiguous across multiple editions.
 */
export function resolveLocalValueSetEditionEvidence(
  valueSet: ValueSet | null | undefined,
  codeSystem: CodeSystem | null | undefined,
  system: string | undefined,
): string | undefined {
  if (!system) return undefined;

  if (valueSet?.expansion) {
    const containsVersions = new Set<string>();
    const containsState = { hasUnversioned: false };
    collectExpansionContainsVersions(valueSet.expansion.contains, system, containsVersions, containsState);
    const paramVersions = collectExpansionParameterVersions(valueSet.expansion.parameter, system);
    const combined = new Set([...containsVersions, ...paramVersions]);
    if (combined.size === 1 && (!containsState.hasUnversioned || paramVersions.size === 1)) {
      return [...combined][0];
    }
    if (combined.size > 1) return undefined;
  }

  if (codeSystem && codeSystemCanonicalsEquivalent(codeSystem.url, system)) {
    const csVersion = typeof codeSystem.version === 'string' && codeSystem.version.trim() && codeSystem.version.trim() !== '*'
      ? codeSystem.version.trim() : undefined;
    if (csVersion) return csVersion;
  }

  const includes = valueSet?.compose?.include?.filter(entry =>
    entry.system && codeSystemCanonicalsEquivalent(entry.system.split('|')[0], system)) ?? [];
  if (includes.length > 0) {
    const versions = includes.map(entry => {
      const version = (entry.version ?? entry.system?.split('|')[1])?.trim();
      return version && version !== '*' ? version : undefined;
    });
    if (versions.every((version): version is string => Boolean(version))) {
      const unique = new Set(versions);
      if (unique.size === 1) return [...unique][0];
    }
  }

  return undefined;
}

export function extractRemoteExpansionCodeSystemVersions(
  expansion: Record<string, unknown> | null | undefined,
): Record<string, string> | undefined {
  if (!expansion) return undefined;
  const systems = new Set<string>();
  const rawContains = Array.isArray(expansion.contains) ? expansion.contains as ValueSetExpansionContains[] : [];
  const collectSystems = (items: ValueSetExpansionContains[]) => {
    for (const item of items) {
      if (typeof item.system === 'string' && item.system.trim()) systems.add(item.system.trim());
      if (Array.isArray(item.contains)) collectSystems(item.contains);
    }
  };
  collectSystems(rawContains);
  const rawParams = Array.isArray(expansion.parameter) ? expansion.parameter as NonNullable<ValueSet['expansion']>['parameter'] : [];
  for (const param of rawParams ?? []) {
    if (!['used-codesystem', 'x-used-system', 'version'].includes(param.name)) continue;
    const raw = readExpansionParameterValue(param as { valueUri?: string; valueString?: string; valueCanonical?: string });
    if (raw && raw.includes('|')) {
      const canonical = raw.slice(0, raw.indexOf('|')).trim();
      if (canonical) systems.add(canonical);
    }
  }
  const fakeVs: ValueSet = {
    resourceType: 'ValueSet',
    url: '',
    status: 'active',
    expansion: { contains: rawContains, parameter: rawParams },
  };
  const resolved: Record<string, string> = {};
  for (const system of systems) {
    const version = resolveLocalValueSetEditionEvidence(fakeVs, null, system);
    if (version) resolved[system] = version;
  }
  return Object.keys(resolved).length > 0 ? resolved : undefined;
}

export function recordBindingResolutionAsEvidence(options: {
  path: string;
  bindingStrength: TerminologyBindingEvidence['bindingStrength'];
  outcome: CodeBindingOutcome;
  valueSetUrl: string;
  codeSystemUrl?: string;
  requestedCodeSystemVersion?: string;
  resolution: BindingResolutionEvidence;
}): void {
  const split = splitValueSetCanonical(options.valueSetUrl);
  const valueSetVersion = split.valueSetVersion ?? options.resolution.valueSetVersion;
  const codeSystemUrl = options.resolution.codeSystemUrl ?? options.codeSystemUrl;
  const requestedCodeSystemVersion = options.resolution.requestedCodeSystemVersion ?? options.requestedCodeSystemVersion;
  recordTerminologyBindingEvidence({
    path: options.path,
    ...(options.bindingStrength ? { bindingStrength: options.bindingStrength } : {}),
    outcome: options.outcome,
    valueSetUrl: split.valueSetUrl,
    ...(valueSetVersion ? { valueSetVersion } : {}),
    ...(codeSystemUrl ? { codeSystemUrl } : {}),
    ...(requestedCodeSystemVersion ? { requestedCodeSystemVersion } : {}),
    ...(options.resolution.editionState === 'confirmed' && options.resolution.evidencedCodeSystemVersion
      ? { evidencedCodeSystemVersion: options.resolution.evidencedCodeSystemVersion } : {}),
    editionState: options.resolution.editionState,
    origin: options.resolution.origin,
    ...(options.resolution.serverUrl ? { serverUrl: options.resolution.serverUrl } : {}),
    ...(options.resolution.snapshotSha256 ? { snapshotSha256: options.resolution.snapshotSha256 } : {}),
    ...(options.resolution.cacheHit ? { cacheHit: true } : {}),
  });
}

export function buildBindingEvidenceIssueDetails(
  evidence: BindingResolutionEvidence | undefined,
): Record<string, unknown> {
  if (!evidence) return {};
  return {
    valueSet: evidence.valueSetUrl,
    ...(evidence.valueSetVersion ? { valueSetVersion: evidence.valueSetVersion } : {}),
    ...(evidence.codeSystemUrl ? { system: evidence.codeSystemUrl } : {}),
    ...(evidence.requestedCodeSystemVersion
      ? { requestedCodeSystemVersion: evidence.requestedCodeSystemVersion } : {}),
    ...(evidence.editionState === 'confirmed' && evidence.evidencedCodeSystemVersion
      ? { evidencedCodeSystemVersion: evidence.evidencedCodeSystemVersion } : {}),
    terminologyEditionState: evidence.editionState,
    terminologyEvidenceOrigin: evidence.origin,
    ...(evidence.serverUrl ? { terminologyServerUrl: evidence.serverUrl } : {}),
    ...(evidence.snapshotSha256 ? { terminologySnapshotSha256: evidence.snapshotSha256 } : {}),
    ...(evidence.cacheHit ? { terminologyCacheHit: true } : {}),
  };
}

export type TerminologyResponseRecord = Record<string, unknown>;

export function isTerminologyResponseRecord(
  value: unknown,
): value is TerminologyResponseRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function getParametersEntries(
  value: unknown,
): TerminologyResponseRecord[] | null {
  if (
    !isTerminologyResponseRecord(value) ||
    value.resourceType !== 'Parameters' ||
    !Array.isArray(value.parameter)
  ) {
    return null;
  }
  return value.parameter.filter(isTerminologyResponseRecord);
}

/** An authoritative scalar cannot depend on response ordering or conflicting FHIR value choices. */
export function getSingleParameterValue(
  response: unknown,
  name: string,
  valueKey: `value${string}`,
): unknown {
  const entries = getParametersEntries(response);
  if (!entries || !isTerminologyResponseRecord(response) || !Array.isArray(response.parameter)
    || entries.length !== response.parameter.length || response.implicitRules !== undefined
    || response.modifierExtension !== undefined
    || entries.some(entry => typeof entry.name !== 'string' || !entry.name.trim())) return undefined;
  const matches = entries.filter(entry => entry.name === name);
  if (matches.length !== 1) return undefined;
  const parameter = matches[0];
  const values = Object.keys(parameter).filter(key => key.startsWith('value'));
  if (values.length !== 1 || values[0] !== valueKey || parameter.resource !== undefined
    || parameter.part !== undefined || parameter.modifierExtension !== undefined) return undefined;
  return parameter[valueKey];
}

export function getOperationOutcomeIssueValues(value: unknown): unknown[] | null {
  if (
    !isTerminologyResponseRecord(value) ||
    value.resourceType !== 'OperationOutcome' ||
    !Array.isArray(value.issue)
  ) {
    return null;
  }
  return value.issue;
}

export function getNestedString(
  value: unknown,
  ...path: string[]
): string | undefined {
  let current: unknown = value;
  for (const segment of path) {
    if (!isTerminologyResponseRecord(current)) return undefined;
    current = current[segment];
  }
  return typeof current === 'string' ? current : undefined;
}

export type SubsumptionOutcome = 'subsumes' | 'subsumed-by' | 'equivalent' | 'not-subsumed' | 'unknown';

export type RemoteValueSetValidationOutcome = 'valid' | 'invalid' | 'unverified';

export interface RemoteValueSetValidationResult {
    /** Whether the remote response authoritatively established membership. */
    outcome: RemoteValueSetValidationOutcome;
    /** Backwards-compatible fail-open result exposed by TerminologyApiClient.validateCode(). */
    accepted: boolean;
    /** Why the check stayed undecided; absent for an authoritative outcome. */
    reason?: RemoteValueSetUnverifiedReason;
    /** The server that produced the result, so diagnostics can name it. */
    serverUrl?: string;
    /** Exact CodeSystem version sent as `systemVersion` in the request, when any. */
    requestedCodeSystemVersion?: string;
    /** Exact CodeSystem edition unambiguously reported by the answering response; never echoed from the request. */
    codeSystemVersion?: string;
    /** CodeSystem canonical reported by the response (e.g. when `inferSystem=true`). */
    codeSystemUrl?: string;
    /** ValueSet version reported by the response, kept separate from CodeSystem edition. */
    valueSetVersion?: string;
    /** True when returned from the terminology operation cache with original evidence preserved. */
    cacheHit?: boolean;
}

export interface CodeSystemValidationIssue {
    severity: 'error' | 'warning' | 'information';
    code: string;
    message: string;
    expression?: string[];
    source?: 'local-code-system' | 'terminology-server';
}

export interface CodeSystemValidationResult {
    /** Compatibility acceptance: true may also represent a skipped check; inspect reason. */
    valid: boolean;
    message?: string;
    reason?:
        | 'delegation-disabled'
        | 'no-server'
        | 'snapshot-unavailable'
        | 'circuit-open'
        | 'code-unknown'
        | 'system-unresolvable'
        | 'server-failure'
        | 'display-mismatch'
        | 'display-unverified'
        | 'remote-budget-exhausted'
        | 'national-extension-unverified';
    issues?: CodeSystemValidationIssue[];
    inactive?: boolean;
    display?: string;
    displayLanguage?: string;
    /** Exact CodeSystem edition reported by a usable terminology response, not an echoed request or default guess. */
    codeSystemVersion?: string;
    /** The local CodeSystem does not declare complete content, so absence is not proof. */
    incompleteCodeSystem?: boolean;
}

export interface RemoteValueSetExpansionWithProvenance {
  codes: Set<string>;
  provenance?: ValueSetExpansionProvenance;
}

export interface TerminologyApiOperations {
  expandValueSet(valueSetUrl: string, override?: TerminologyServerOverride): Promise<Set<string> | null>;
  expandValueSetResource(valueSetUrl: string): Promise<ValueSet | null>;
  expandValueSetWithProvenance(
    valueSetUrl: string,
    override?: TerminologyServerOverride,
  ): Promise<RemoteValueSetExpansionWithProvenance | null>;
  validateCode(code: string, system: string | undefined, valueSetUrl: string,
    bindingStrength?: 'required' | 'extensible' | 'preferred' | 'example', override?: TerminologyServerOverride,
    codeSystemVersion?: string): Promise<boolean>;
  validateCodeAttempt(code: string, system: string | undefined, valueSetUrl: string,
    bindingStrength?: 'required' | 'extensible' | 'preferred' | 'example', override?: TerminologyServerOverride,
    codeSystemVersion?: string, valueSet?: ValueSet): Promise<RemoteValueSetValidationResult>;
  validateCodeInCodeSystem(code: string, system: string, display?: string, override?: TerminologyServerOverride,
    codeSystemVersion?: string, displayLanguage?: string): Promise<CodeSystemValidationResult>;
  subsumes(system: string, codeA: string, codeB: string, override?: TerminologyServerOverride): Promise<SubsumptionOutcome>;
  isValueSetNotResolvable(valueSetUrl: string, override?: TerminologyServerOverride, system?: string, codeSystemVersion?: string): boolean;
}

export type TerminologyApiMethod = keyof TerminologyApiOperations;
export type TerminologyApiRequest<M extends TerminologyApiMethod = TerminologyApiMethod> = {
  method: M;
  config: TerminologyResolutionConfig;
  context?: Readonly<ProfileSourceContext>;
  canonicalPin?: PinnedCanonicalSource;
  args: Parameters<TerminologyApiOperations[M]>;
};
export type TerminologyApiResult<M extends TerminologyApiMethod> = ReturnType<TerminologyApiOperations[M]>;

export interface TerminologyApiHost {
  execute<M extends TerminologyApiMethod>(request: TerminologyApiRequest<M>): TerminologyApiResult<M>;
}

function normalizeOutcomeSeverity(severity: unknown): CodeSystemValidationIssue['severity'] {
    if (severity === 'error' || severity === 'warning' || severity === 'information') return severity;
    if (severity === 'fatal') return 'error';
    if (severity === 'info') return 'information';
    return 'warning';
}

function extractIssueCode(issue: unknown): string {
    const details = isTerminologyResponseRecord(issue) && isTerminologyResponseRecord(issue.details)
        ? issue.details
        : null;
    const coding = details && Array.isArray(details.coding) ? details.coding : [];
    const codingCode = coding.find(candidate =>
        isTerminologyResponseRecord(candidate) &&
        candidate.system === 'http://hl7.org/fhir/tools/CodeSystem/tx-issue-type' &&
        typeof candidate.code === 'string'
    );
    if (isTerminologyResponseRecord(codingCode) && typeof codingCode.code === 'string') {
        return codingCode.code;
    }
    if (isTerminologyResponseRecord(issue) && typeof issue.code === 'string') return issue.code;
    return 'terminology-issue';
}

export function mapOperationOutcomeIssues(outcome: unknown): CodeSystemValidationIssue[] {
    const issueValues = getOperationOutcomeIssueValues(outcome);
    if (!issueValues) return [];

    return issueValues.map(issue => ({
        severity: normalizeOutcomeSeverity(
            isTerminologyResponseRecord(issue) ? issue.severity : undefined,
        ),
        code: extractIssueCode(issue),
        message:
            getNestedString(issue, 'details', 'text') ||
            getNestedString(issue, 'diagnostics') ||
            'Terminology server reported a code issue',
        ...(isTerminologyResponseRecord(issue) && Array.isArray(issue.expression)
            ? { expression: issue.expression.filter((value): value is string => typeof value === 'string') }
            : {}),
    }));
}

/** HTTP errors may describe the operation itself; only explicit code diagnostics reject a coding. */
export function operationOutcomeHasRejection(outcome: unknown, codes: readonly string[]): boolean {
    const issues = getOperationOutcomeIssueValues(outcome);
    if (!issues?.length || !isTerminologyResponseRecord(outcome) || outcome.implicitRules !== undefined
        || outcome.modifierExtension !== undefined || issues.some(issue => !isTerminologyResponseRecord(issue)
            || !['error', 'fatal', 'warning', 'information'].includes(String(issue.severity))
            || typeof issue.code !== 'string' || !issue.code.trim() || issue.modifierExtension !== undefined)) return false;
    return issues.some(issue => {
        if (!isTerminologyResponseRecord(issue)) return false;
        const code = extractIssueCode(issue);
        const details = isTerminologyResponseRecord(issue.details) ? issue.details : undefined;
        const types = Array.isArray(details?.coding) ? details.coding.filter(coding =>
            isTerminologyResponseRecord(coding) && coding.system === 'http://hl7.org/fhir/tools/CodeSystem/tx-issue-type') : [];
        if (types.some(coding => !isTerminologyResponseRecord(coding) || coding.code !== code)
            || code === 'invalid-display' && types.length === 0) return false;
        return codes.includes(code) && (issue.severity === 'error' || issue.severity === 'fatal'
            || code === 'invalid-display' && issue.severity === 'warning');
    });
}

export function extractTerminologyIssues(parameters: unknown): CodeSystemValidationIssue[] {
    const entries = getParametersEntries(parameters);
    const issuesResource = entries?.find(parameter => parameter.name === 'issues')?.resource;
    return mapOperationOutcomeIssues(issuesResource);
}

const SUBSUMPTION_OUTCOMES = new Set<SubsumptionOutcome>([
  'subsumes',
  'subsumed-by',
  'equivalent',
  'not-subsumed',
  'unknown',
]);

const UNRESOLVABLE_DEFINITION = /(?:value\s?set|code\s?system).*?(?:could not be (?:found|resolved)|not (?:found|supported|resolved))|unable to (?:find|resolve).*?(?:value\s?set|code\s?system)|does not support (?:this |the )?(?:code\s?system|value\s?set)|unknown (?:value\s?set|code\s?system)/i;
const INLINE_VALUESET_UNSUPPORTED = /\burl\b.*(?:required|missing|fehlt|erforderlich)|(?:required|missing|fehlt|erforderlich).*?\burl\b|\b(?:inline|tx-resource|valueset|value\s+set)\b.*(?:not\s+supported|unsupported|unknown\s+parameter|unexpected\s+parameter|nicht\s+unterstützt|unbekannt)|(?:unknown|unexpected|unbekannt\w*|ungültig\w*)\s+parameter.*\b(?:valueset|tx-resource)\b/i;
const CODE_ABSENCE_TX_ISSUE_TYPES = new Set(['invalid-code', 'not-in-vs', 'cannot-infer']);

function isCodeAbsenceIssue(issue: Record<string, unknown>): boolean {
  const details = isTerminologyResponseRecord(issue.details) ? issue.details : undefined;
  const codings = Array.isArray(details?.coding) ? details.coding : [];
  if (codings.some(coding =>
    isTerminologyResponseRecord(coding)
    && coding.system === 'http://hl7.org/fhir/tools/CodeSystem/tx-issue-type'
    && typeof coding.code === 'string'
    && CODE_ABSENCE_TX_ISSUE_TYPES.has(coding.code)
  )) {
    return true;
  }
  const text = getNestedString(issue, 'diagnostics') ?? getNestedString(issue, 'details', 'text') ?? '';
  return !UNRESOLVABLE_DEFINITION.test(text) && /^(?:unknown code|the provided code)\b/i.test(text);
}

export function validateCodeSucceeded(parameters: unknown): boolean {
  return valueSetValidationOutcome(parameters) === 'valid';
}

export function extractSubsumptionOutcome(parameters: unknown): SubsumptionOutcome | undefined {
  const outcome = getSingleParameterValue(parameters, 'outcome', 'valueCode');
  return typeof outcome === 'string' && SUBSUMPTION_OUTCOMES.has(outcome as SubsumptionOutcome)
    ? outcome as SubsumptionOutcome
    : undefined;
}

export function operationOutcomeCannotResolveBinding(outcome: unknown, inlineValueSet = false): boolean {
  if (isTerminologyResponseRecord(outcome) && (outcome.implicitRules !== undefined || outcome.modifierExtension !== undefined)) {
    return false;
  }
  const entries = getParametersEntries(outcome);
  const issues = getOperationOutcomeIssueValues(outcome)
    ?? entries?.flatMap(entry => getOperationOutcomeIssueValues(entry.resource) ?? [])
    ?? [];
  return entries?.some(entry => entry.name === 'message'
    && typeof entry.valueString === 'string'
    && (UNRESOLVABLE_DEFINITION.test(entry.valueString)
      || (inlineValueSet && INLINE_VALUESET_UNSUPPORTED.test(entry.valueString)))) === true
    || issues.some(issue =>
    isTerminologyResponseRecord(issue) &&
    issue.modifierExtension === undefined &&
    issue.severity !== 'information' &&
    (
      ((issue.code === 'not-found' || issue.code === 'not-supported' || (inlineValueSet && issue.code === 'required')) && !isCodeAbsenceIssue(issue)) ||
      UNRESOLVABLE_DEFINITION.test(getNestedString(issue, 'diagnostics') ?? '') ||
      UNRESOLVABLE_DEFINITION.test(getNestedString(issue, 'details', 'text') ?? '') ||
      (inlineValueSet && !isCodeAbsenceIssue(issue) && (
        INLINE_VALUESET_UNSUPPORTED.test(getNestedString(issue, 'diagnostics') ?? '') ||
        INLINE_VALUESET_UNSUPPORTED.test(getNestedString(issue, 'details', 'text') ?? '')
      )) ||
      (!isCodeAbsenceIssue(issue) && /could not be (?:found|resolved)|unable to (?:find|resolve)|not.*resolved/i.test(
        getNestedString(issue, 'details', 'text') ?? '',
      ))
    )
  );
}

/** HTTP success only describes transport; unresolved definitions are not code rejections. */
export function valueSetValidationOutcome(parameters: unknown): CodeBindingOutcome {
  if (operationOutcomeCannotResolveBinding(parameters)) return 'unverified';
  const entries = getParametersEntries(parameters);
  const result = getSingleParameterValue(parameters, 'result', 'valueBoolean');
  if (result === true) return 'valid';
  if (result !== false) return 'unverified';
  const message = entries?.find(parameter => parameter.name === 'message')?.valueString;
  if (typeof message === 'string' && UNRESOLVABLE_DEFINITION.test(message)) {
    return 'unverified';
  }
  return 'invalid';
}

export interface ValueSetValidateCodeResponseEvidence {
  codeSystemVersion?: string;
  codeSystemUrl?: string;
  valueSetVersion?: string;
}

const STRING_VALUE_KEYS = ['valueUri', 'valueCanonical', 'valueString'] as const;

function readStrictStringParameter(parameters: unknown, name: string): { present: boolean; value?: string; ambiguous: boolean } {
  const entries = getParametersEntries(parameters);
  if (!entries || !isTerminologyResponseRecord(parameters) || !Array.isArray(parameters.parameter)
    || entries.length !== parameters.parameter.length || parameters.implicitRules !== undefined
    || parameters.modifierExtension !== undefined
    || entries.some(entry => typeof entry.name !== 'string' || !entry.name.trim())) {
    return { present: false, ambiguous: true };
  }
  const matches = entries.filter(entry => entry.name === name);
  if (matches.length === 0) return { present: false, ambiguous: false };
  if (matches.length > 1) return { present: true, ambiguous: true };
  const match = matches[0];
  const valueKeys = Object.keys(match).filter(key => key.startsWith('value'));
  if (valueKeys.length !== 1 || match.resource !== undefined || match.part !== undefined || match.modifierExtension !== undefined) {
    return { present: true, ambiguous: true };
  }
  const valueKey = valueKeys[0];
  if (!(STRING_VALUE_KEYS as readonly string[]).includes(valueKey)) return { present: true, ambiguous: true };
  const raw = match[valueKey];
  if (typeof raw !== 'string' || !raw.trim()) return { present: true, ambiguous: true };
  return { present: true, value: raw.trim(), ambiguous: false };
}

function readCanonicalVersionParameters(
  parameters: unknown,
  names: readonly string[],
): Array<{ canonical: string; version?: string }> | null {
  const entries = getParametersEntries(parameters);
  if (!entries || !isTerminologyResponseRecord(parameters) || !Array.isArray(parameters.parameter)
    || entries.length !== parameters.parameter.length || parameters.implicitRules !== undefined
    || parameters.modifierExtension !== undefined) {
    return null;
  }
  const parsed: Array<{ canonical: string; version?: string }> = [];
  for (const entry of entries) {
    if (typeof entry.name !== 'string' || !names.includes(entry.name)) continue;
    const valueKeys = Object.keys(entry).filter(key => key.startsWith('value'));
    if (valueKeys.length !== 1 || entry.resource !== undefined || entry.part !== undefined || entry.modifierExtension !== undefined) {
      return null;
    }
    const raw = entry[valueKeys[0]];
    if (typeof raw !== 'string' || !raw.trim()) return null;
    const trimmed = raw.trim();
    const pipeIndex = trimmed.indexOf('|');
    if (pipeIndex === -1) {
      parsed.push({ canonical: trimmed });
    } else {
      const canonical = trimmed.slice(0, pipeIndex).trim();
      const version = trimmed.slice(pipeIndex + 1).trim();
      if (!canonical) return null;
      parsed.push({ canonical, ...(version ? { version } : {}) });
    }
  }
  return parsed;
}

/**
 * Extract only unambiguously attributable CodeSystem edition evidence from a
 * live ValueSet/$validate-code Parameters response. Never echoes requested
 * versions and keeps ValueSet version strictly separate from CodeSystem edition.
 */
export function extractValueSetValidateCodeEvidence(
  parameters: unknown,
  request: { system?: string; valueSetUrl: string },
): ValueSetValidateCodeResponseEvidence {
  const entries = getParametersEntries(parameters);
  if (!entries) return {};

  const requestSystem = request.system?.trim() || undefined;
  const responseSystemParam = readStrictStringParameter(parameters, 'system');
  if (responseSystemParam.ambiguous) return {};
  const responseSystem = responseSystemParam.value?.includes('|')
    ? undefined
    : responseSystemParam.value;
  if (responseSystemParam.present && !responseSystem) return {};
  if (requestSystem && responseSystem && !codeSystemCanonicalsEquivalent(requestSystem, responseSystem)) {
    return {};
  }

  const usedSystems = readCanonicalVersionParameters(parameters, ['x-used-system', 'used-codesystem']);
  if (usedSystems === null) return {};

  let effectiveSystem = requestSystem ?? responseSystem;
  if (!effectiveSystem && usedSystems.length === 1) {
    effectiveSystem = usedSystems[0].canonical;
  }

  const versionScalar = getSingleParameterValue(parameters, 'version', 'valueString');
  const hasVersionEntry = entries.some(entry => entry.name === 'version');
  const versionParam = typeof versionScalar === 'string' && versionScalar.trim()
    ? versionScalar.trim()
    : undefined;
  const versionAmbiguous = hasVersionEntry && !versionParam;

  const matchingUsedVersions = effectiveSystem
    ? [...new Set(
      usedSystems
        .filter(entry => codeSystemCanonicalsEquivalent(entry.canonical, effectiveSystem!))
        .flatMap(entry => entry.version ? [entry.version] : []),
    )]
    : [];
  const usedSystemAmbiguous = matchingUsedVersions.length > 1;
  const usedSystemVersion = matchingUsedVersions.length === 1 ? matchingUsedVersions[0] : undefined;

  let codeSystemVersion: string | undefined;
  if (!versionAmbiguous && !usedSystemAmbiguous && effectiveSystem) {
    if (versionParam && usedSystemVersion) {
      if (versionParam === usedSystemVersion) codeSystemVersion = versionParam;
    } else if (versionParam) {
      codeSystemVersion = versionParam;
    } else if (usedSystemVersion) {
      codeSystemVersion = usedSystemVersion;
    }
  }

  const requestValueSetBase = request.valueSetUrl.split('|')[0]?.trim();
  const usedValueSets = readCanonicalVersionParameters(parameters, ['x-used-valueset', 'used-valueset']);
  const matchingVsVersions = requestValueSetBase && usedValueSets
    ? [...new Set(
      usedValueSets
        .filter(entry => entry.canonical === requestValueSetBase)
        .flatMap(entry => entry.version ? [entry.version] : []),
    )]
    : [];
  const valueSetVersion = matchingVsVersions.length === 1 ? matchingVsVersions[0] : undefined;

  return {
    ...(effectiveSystem ? { codeSystemUrl: effectiveSystem } : {}),
    ...(codeSystemVersion ? { codeSystemVersion } : {}),
    ...(valueSetVersion ? { valueSetVersion } : {}),
  };
}

// Compatibility acceptance may mean a skipped check. Completion comes from
// the actual response parser, without changing the public result shape.
const verifiedResults = new WeakSet<CodeSystemValidationResult>();
// A qualified local label assessment or typed OperationOutcome can reject a display independently of membership.
const rejectedDisplays = new WeakSet<CodeSystemValidationResult>();

export function rejectedCodeSystemDisplayResult<T extends CodeSystemValidationResult>(result: T): T {
  rejectedDisplays.add(result);
  return result;
}

export function isRejectedCodeSystemDisplayResult(result: CodeSystemValidationResult): boolean {
  return rejectedDisplays.has(result);
}

export function verifiedCodeSystemResult<T extends CodeSystemValidationResult>(result: T): T {
  verifiedResults.add(result);
  return result;
}

export function isVerifiedCodeSystemResult(result: CodeSystemValidationResult): boolean {
  return verifiedResults.has(result);
}

export function inheritCodeSystemVerification<T extends CodeSystemValidationResult>(
  result: T,
  source: CodeSystemValidationResult,
): T {
  if (isRejectedCodeSystemDisplayResult(source)) rejectedCodeSystemDisplayResult(result);
  return isVerifiedCodeSystemResult(source) ? verifiedCodeSystemResult(result) : result;
}
