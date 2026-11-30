import { AsyncLocalStorage } from 'node:async_hooks';
import type {
  TerminologyBindingEvidence,
  TerminologyBindingEvidenceOrigin,
  TerminologyEditionEvidenceState,
} from '@records-fhir/validation-types';
import { codeSystemCanonicalsEquivalent } from './code-system-canonical-aliases.js';
import type { CodeBindingOutcome, CodeSystem, ValueSet, ValueSetExpansionContains } from './valueset-types.js';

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
