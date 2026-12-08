import { logger } from '../logger.js';
import {
  getTerminologyHttpTransport,
  isDefaultTerminologyHttpTransport,
} from './terminology-http-transport.js';
import type { TerminologyRequestConfigBuilder } from './terminology-api-request-config.js';
import { getTerminologyServerScope } from './terminology-server-scope.js';
import type { FhirVersion } from './valueset-expansion-cache-key.js';
import type {
  TerminologyApiAuthConfig,
  TerminologyResolutionConfig,
  TerminologyServerDescriptor,
} from './valueset-types.js';

function extractSnomedEdition(value: string): string | undefined {
  const normalized = value.trim();
  if (!normalized) return undefined;
  return /^\d+$/.test(normalized) ? normalized : normalized.match(/^https?:\/\/snomed\.info\/sct\/(\d+)(?:\/version\/\d{8})?\/?$/i)?.[1];
}

export interface ProbedTerminologyServerCapabilities {
  fhirVersions: FhirVersion[];
  snomedEditions: string[];
  notableSystems: string[];
  supportsValidateCode: boolean;
  supportsExpansion: boolean;
  supportsBatch: boolean;
  probedAt: number;
}

export interface ProbeTerminologyServerOptions {
  serverUrl: string;
  auth?: TerminologyApiAuthConfig;
  requestConfigBuilder?: TerminologyRequestConfigBuilder;
  timeoutMs?: number;
}

const DEFAULT_CAPABILITY_PROBE_TIMEOUT_MS = 2_500;
const MAX_CAPABILITY_CACHE_ENTRIES = 64;
const capabilityCache = new Map<string, ProbedTerminologyServerCapabilities>();
const pendingProbes = new Map<string, Promise<ProbedTerminologyServerCapabilities>>();
const batchUnsupportedScopes = new Set<string>();

export function clearTerminologyServerCapabilitiesCache(): void {
  capabilityCache.clear();
  pendingProbes.clear();
  batchUnsupportedScopes.clear();
}

export function getCachedTerminologyServerCapabilities(
  serverUrl: string,
  auth?: TerminologyApiAuthConfig,
): ProbedTerminologyServerCapabilities | undefined {
  return capabilityCache.get(getTerminologyServerScope(serverUrl.replace(/\/+$/, ''), auth));
}

export function isTerminologyServerBatchUnsupported(
  serverUrl: string,
  auth?: TerminologyApiAuthConfig,
): boolean {
  return batchUnsupportedScopes.has(getTerminologyServerScope(serverUrl.replace(/\/+$/, ''), auth));
}

export function isTerminologyServerBatchSupported(
  serverUrl: string,
  auth?: TerminologyApiAuthConfig,
): boolean {
  const scope = getTerminologyServerScope(serverUrl.replace(/\/+$/, ''), auth);
  if (batchUnsupportedScopes.has(scope)) return false;
  return capabilityCache.get(scope)?.supportsBatch === true;
}

export function markTerminologyServerBatchUnsupported(
  serverUrl: string,
  auth?: TerminologyApiAuthConfig,
): void {
  const scope = getTerminologyServerScope(serverUrl.replace(/\/+$/, ''), auth);
  if (batchUnsupportedScopes.size >= MAX_CAPABILITY_CACHE_ENTRIES * 2) {
    const oldest = batchUnsupportedScopes.values().next().value;
    if (oldest !== undefined) batchUnsupportedScopes.delete(oldest);
  }
  batchUnsupportedScopes.add(scope);
  const cached = capabilityCache.get(scope);
  if (cached && cached.supportsBatch) {
    capabilityCache.set(scope, { ...cached, supportsBatch: false });
  }
}

export function extractCapabilityStatementBatchSupport(data: unknown): boolean {
  if (!data || typeof data !== 'object') return false;
  const record = data as { resourceType?: unknown; rest?: unknown };
  if (record.resourceType !== 'CapabilityStatement' || !Array.isArray(record.rest)) return false;
  for (const rest of record.rest) {
    if (!rest || typeof rest !== 'object') continue;
    const entry = rest as { mode?: unknown; interaction?: unknown };
    if (entry.mode !== 'server' || !Array.isArray(entry.interaction)) continue;
    if (entry.interaction.some(item =>
      item && typeof item === 'object' && (item as { code?: unknown }).code === 'batch',
    )) {
      return true;
    }
  }
  return false;
}

export function mapFhirVersionString(raw: unknown): FhirVersion | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (/^4\.(0|3)(\.|$)/.test(trimmed)) return 'R4';
  if (/^5\.0(\.|$)/.test(trimmed)) return 'R5';
  if (/^6\.0(\.|$)/.test(trimmed)) return 'R6';
  return undefined;
}

function extractTerminologyCapabilitiesFields(data: unknown): {
  snomedEditions: string[];
  notableSystems: string[];
  supportsValidateCode: boolean;
  supportsExpansion: boolean;
  fhirVersion?: FhirVersion;
} {
  const result = {
    snomedEditions: [] as string[],
    notableSystems: [] as string[],
    supportsValidateCode: true,
    supportsExpansion: true,
    fhirVersion: undefined as FhirVersion | undefined,
  };
  if (!data || typeof data !== 'object') return result;
  const record = data as Record<string, unknown>;
  if (record.resourceType !== 'TerminologyCapabilities') return result;

  result.fhirVersion = mapFhirVersionString(record.fhirVersion);
  if (!Array.isArray(record.codeSystem)) return result;
  for (const entry of record.codeSystem) {
    if (!entry || typeof entry !== 'object') continue;
    const cs = entry as { uri?: unknown; version?: Array<{ code?: unknown }> };
    if (typeof cs.uri !== 'string' || !cs.uri) continue;
    result.notableSystems.push(cs.uri);
    if (cs.uri !== 'http://snomed.info/sct' || !Array.isArray(cs.version)) continue;
    for (const ver of cs.version) {
      if (typeof ver?.code !== 'string' || !ver.code) continue;
      const edition = extractSnomedEdition(ver.code) ?? ver.code;
      if (!result.snomedEditions.includes(edition)) result.snomedEditions.push(edition);
    }
  }
  return result;
}

async function fetchCapabilityJson(
  url: string,
  options: ProbeTerminologyServerOptions,
  timeoutMs: number,
): Promise<unknown> {
  const baseConfig = options.requestConfigBuilder
    ? await options.requestConfigBuilder.build(options.auth, timeoutMs)
    : { timeout: timeoutMs, headers: {} as Record<string, string> };
  const response = await getTerminologyHttpTransport().get(url, {
    ...baseConfig,
    headers: { ...(baseConfig.headers as Record<string, string> | undefined), Accept: 'application/fhir+json' },
  });
  return response.data;
}

/**
 * Probes `GET /metadata` and `GET /metadata?mode=terminology` once per server scope
 * with a short timeout and caches the discovered FHIR releases and SNOMED editions.
 */
export async function probeTerminologyServerCapabilities(
  options: ProbeTerminologyServerOptions,
): Promise<ProbedTerminologyServerCapabilities> {
  const baseUrl = options.serverUrl.replace(/\/+$/, '');
  const scope = getTerminologyServerScope(baseUrl, options.auth);
  const cached = capabilityCache.get(scope);
  if (cached) return cached;
  const existing = pendingProbes.get(scope);
  if (existing) return existing;

  const timeoutMs = Math.min(options.timeoutMs ?? DEFAULT_CAPABILITY_PROBE_TIMEOUT_MS, DEFAULT_CAPABILITY_PROBE_TIMEOUT_MS);
  const probePromise = (async (): Promise<ProbedTerminologyServerCapabilities> => {
    const [metadataResult, terminologyResult] = await Promise.allSettled([
      fetchCapabilityJson(`${baseUrl}/metadata`, options, timeoutMs),
      fetchCapabilityJson(`${baseUrl}/metadata?mode=terminology`, options, timeoutMs),
    ]);
    const fhirVersions: FhirVersion[] = [];
    if (metadataResult.status === 'fulfilled' && metadataResult.value && typeof metadataResult.value === 'object') {
      const mapped = mapFhirVersionString((metadataResult.value as Record<string, unknown>).fhirVersion);
      if (mapped && !fhirVersions.includes(mapped)) fhirVersions.push(mapped);
    }
    const txFields = terminologyResult.status === 'fulfilled'
      ? extractTerminologyCapabilitiesFields(terminologyResult.value)
      : { snomedEditions: [], notableSystems: [], supportsValidateCode: true, supportsExpansion: true, fhirVersion: undefined };
    if (txFields.fhirVersion && !fhirVersions.includes(txFields.fhirVersion)) fhirVersions.push(txFields.fhirVersion);
    if (metadataResult.status === 'rejected' && terminologyResult.status === 'rejected') {
      logger.debug('[TerminologyCapabilitiesProbe] Failed to probe server capabilities', { serverScope: scope });
    }
    const supportsBatch = !batchUnsupportedScopes.has(scope)
      && metadataResult.status === 'fulfilled'
      && extractCapabilityStatementBatchSupport(metadataResult.value);
    const capabilities: ProbedTerminologyServerCapabilities = {
      fhirVersions,
      snomedEditions: txFields.snomedEditions,
      notableSystems: txFields.notableSystems,
      supportsValidateCode: txFields.supportsValidateCode,
      supportsExpansion: txFields.supportsExpansion,
      supportsBatch,
      probedAt: Date.now(),
    };
    if (capabilityCache.size >= MAX_CAPABILITY_CACHE_ENTRIES) {
      const oldestKey = capabilityCache.keys().next().value;
      if (oldestKey !== undefined) capabilityCache.delete(oldestKey);
    }
    capabilityCache.set(scope, capabilities);
    return capabilities;
  })().finally(() => { pendingProbes.delete(scope); });

  pendingProbes.set(scope, probePromise);
  return probePromise;
}

export function maybeAutoProbeTerminologyServerCapabilities(options: {
  serverUrl: string;
  auth?: TerminologyApiAuthConfig;
  config: TerminologyResolutionConfig;
  explicitBatchOption?: boolean;
  requestConfigBuilder?: TerminologyRequestConfigBuilder;
  timeoutMs?: number;
}): void {
  if (options.explicitBatchOption === false) return;
  if (!isDefaultTerminologyHttpTransport(getTerminologyHttpTransport())) return;
  const normalizedUrl = options.serverUrl.replace(/\/+$/, '');
  const scope = getTerminologyServerScope(normalizedUrl, options.auth);
  if (batchUnsupportedScopes.has(scope) || capabilityCache.has(scope) || pendingProbes.has(scope)) return;
  const descriptor = options.config.servers?.find(
    server => server.url.replace(/\/+$/, '') === normalizedUrl,
  );
  if (descriptor?.capabilities?.supportsBatch === false) return;
  void probeTerminologyServerCapabilities({
    serverUrl: normalizedUrl,
    auth: options.auth,
    requestConfigBuilder: options.requestConfigBuilder,
    timeoutMs: options.timeoutMs,
  }).catch(() => undefined);
}

export async function probeAndApplyServerCapabilities(
  server: TerminologyServerDescriptor,
  requestConfigBuilder?: TerminologyRequestConfigBuilder,
  timeoutMs?: number,
): Promise<TerminologyServerDescriptor> {
  const needsFhirVersions = !server.fhirVersions || server.fhirVersions.length === 0;
  const needsSnomedEditions = server.snomedEditions === undefined;
  const needsBatchSupport = server.capabilities?.supportsBatch === undefined;
  if (!needsFhirVersions && !needsSnomedEditions && !needsBatchSupport) return server;
  const probed = await probeTerminologyServerCapabilities({
    serverUrl: server.url,
    auth: server.authConfig,
    requestConfigBuilder,
    timeoutMs,
  });
  return {
    ...server,
    fhirVersions: needsFhirVersions && probed.fhirVersions.length > 0 ? probed.fhirVersions : server.fhirVersions,
    snomedEditions: needsSnomedEditions ? probed.snomedEditions : server.snomedEditions,
    capabilities: {
      ...(server.capabilities ?? {}),
      ...(server.capabilities?.notableSystems === undefined && probed.notableSystems.length > 0
        ? { notableSystems: probed.notableSystems }
        : {}),
      supportsValidateCode: server.capabilities?.supportsValidateCode ?? probed.supportsValidateCode,
      supportsExpansion: server.capabilities?.supportsExpansion ?? probed.supportsExpansion,
      supportsBatch: server.capabilities?.supportsBatch ?? probed.supportsBatch,
    },
  };
}
