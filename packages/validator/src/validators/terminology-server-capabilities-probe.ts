import type { ValidationIssue } from '@records-fhir/validation-types';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as https from 'node:https';
import { createValidationIssue } from '../issues/index.js';
import { normalizeResourceType } from '../issues/issue-factory.js';
import { logger } from '../logger.js';
import { validationFailureMetadata } from '../utils/sensitive-logging-metadata.js';
import { getTerminologyHttpTransport, isDefaultTerminologyHttpTransport, type TerminologyHttpRequestConfig } from './terminology-http-transport.js';
import { versionedCacheKey, type TerminologyApiAuthConfig, type TerminologyResolutionConfig, type TerminologyServerDescriptor, type TerminologyServerOverride } from './valueset-types.js';

export function resolveRequestAuthForOverride(
  override: TerminologyServerOverride | undefined,
  defaultServerUrl?: string,
): TerminologyApiAuthConfig | undefined {
  if (!override) return undefined;
  if (override.auth) return override.auth;
  const normalizedOverride = override.url.replace(/\/+$/, '');
  const normalizedDefault = defaultServerUrl?.replace(/\/+$/, '');
  if (normalizedDefault && normalizedOverride === normalizedDefault) return undefined;
  return { type: 'none' };
}

type OAuth2Token = {
  accessToken: string;
  authSignature: string;
  expiresAt: number;
};

const MAX_CACHED_OAUTH2_TOKENS = 32;
const MAX_CACHED_MTLS_AGENTS = 16;
const DEFAULT_OAUTH2_TOKEN_TIMEOUT_MS = 10_000;

function resolveOAuth2TokenTimeoutMs(timeoutMs?: number): number {
  return typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
    ? Math.min(timeoutMs, DEFAULT_OAUTH2_TOKEN_TIMEOUT_MS)
    : DEFAULT_OAUTH2_TOKEN_TIMEOUT_MS;
}

export class TerminologyRequestConfigBuilder {
  private readonly oauth2Tokens = new Map<string, OAuth2Token>();
  private readonly inFlightOAuth2Tokens = new Map<string, Promise<string>>();
  private readonly mtlsAgents = new Map<string, https.Agent>();

  constructor(private readonly getDefaultAuth: () => TerminologyApiAuthConfig | undefined) {}

  resetAuthCache(): void {
    this.oauth2Tokens.clear();
    this.inFlightOAuth2Tokens.clear();
    for (const agent of this.mtlsAgents.values()) {
      agent.destroy();
    }
    this.mtlsAgents.clear();
  }

  invalidateOAuth2Token(authOverride?: TerminologyApiAuthConfig): void {
    const auth = authOverride ?? this.getDefaultAuth();
    if (!auth || auth.type !== 'oauth2') return;
    const signature = this.oauth2Signature(auth);
    if (!signature) return;
    this.oauth2Tokens.delete(signature);
    this.inFlightOAuth2Tokens.delete(signature);
  }

  async build(
    authOverride: TerminologyApiAuthConfig | undefined,
    timeout: number,
    params?: Record<string, unknown>,
  ): Promise<TerminologyHttpRequestConfig> {
    const auth = authOverride ?? this.getDefaultAuth();
    const httpsAgent = this.buildHttpsAgent(auth);

    return {
      ...(params ? { params } : {}),
      timeout,
      headers: await this.buildHeaders(auth, timeout),
      ...(httpsAgent ? { httpsAgent } : {}),
    };
  }

  private async buildHeaders(auth?: TerminologyApiAuthConfig, timeoutMs?: number): Promise<Record<string, string>> {
    const headers: Record<string, string> = {
      Accept: 'application/fhir+json',
    };
    if (!auth || auth.type === 'none') return headers;

    switch (auth.type) {
      case 'basic':
        if (auth.username && auth.password) {
          const encoded = Buffer.from(`${auth.username}:${auth.password}`).toString('base64');
          headers.Authorization = `Basic ${encoded}`;
        }
        break;
      case 'bearer':
        if (auth.token) {
          headers.Authorization = `Bearer ${auth.token}`;
        }
        break;
      case 'oauth2': {
        const token = await this.getOAuth2Token(auth, timeoutMs);
        headers.Authorization = `Bearer ${token}`;
        break;
      }
      case 'mtls':
        break;
    }
    return headers;
  }

  private buildHttpsAgent(auth?: TerminologyApiAuthConfig): https.Agent | undefined {
    if (!auth || auth.type !== 'mtls') return undefined;

    const signature = createHash('sha256').update(JSON.stringify({
      clientCert: auth.clientCert,
      clientCertPath: auth.clientCertPath,
      clientKey: auth.clientKey,
      clientKeyPath: auth.clientKeyPath,
      caCert: auth.caCert,
      caCertPath: auth.caCertPath,
      passphrase: auth.passphrase,
      rejectUnauthorized: auth.rejectUnauthorized,
    })).digest('hex');
    const cached = this.mtlsAgents.get(signature);
    if (cached) return cached;

    const cert = this.readTlsMaterial(auth.clientCert, auth.clientCertPath, 'client certificate');
    const key = this.readTlsMaterial(auth.clientKey, auth.clientKeyPath, 'client key');
    if (!cert || !key) {
      logger.warn('[TerminologyApiClient] mTLS auth configured without both client certificate and key; request will be sent without mTLS credentials.');
      return undefined;
    }

    const ca = this.readTlsMaterial(auth.caCert, auth.caCertPath, 'CA certificate');
    const agent = new https.Agent({
      cert,
      key,
      ...(ca ? { ca } : {}),
      ...(auth.passphrase ? { passphrase: auth.passphrase } : {}),
      rejectUnauthorized: auth.rejectUnauthorized ?? true,
    });
    if (this.mtlsAgents.size >= MAX_CACHED_MTLS_AGENTS) {
      const oldestKey = this.mtlsAgents.keys().next().value;
      if (oldestKey !== undefined) {
        this.mtlsAgents.get(oldestKey)?.destroy();
        this.mtlsAgents.delete(oldestKey);
      }
    }
    this.mtlsAgents.set(signature, agent);
    return agent;
  }

  private readTlsMaterial(inlineValue: string | undefined, filePath: string | undefined, label: string): string | undefined {
    if (inlineValue) return inlineValue;
    if (!filePath) return undefined;

    try {
      return fs.readFileSync(filePath, 'utf8');
    } catch (error) {
      logger.warn('[TerminologyApiClient] Could not read configured mTLS material', {
        material: label,
        ...validationFailureMetadata(error),
      });
      return undefined;
    }
  }

  private oauth2Signature(auth: TerminologyApiAuthConfig): string | null {
    const hasPasswordGrant = Boolean(auth.username?.trim() && auth.password);
    if (!auth.clientId || !auth.tokenUrl || (!auth.clientSecret && !hasPasswordGrant)) return null;
    return createHash('sha256')
      .update(JSON.stringify({
        clientId: auth.clientId,
        clientSecret: auth.clientSecret ?? '',
        username: auth.username ?? '',
        password: auth.password ?? '',
        scope: auth.scope ?? '',
        tokenUrl: auth.tokenUrl,
      }))
      .digest('hex');
  }

  private async getOAuth2Token(auth: TerminologyApiAuthConfig, timeoutMs?: number): Promise<string> {
    const hasPasswordGrant = Boolean(auth.username?.trim() && auth.password);
    const authSignature = this.oauth2Signature(auth);
    if (!authSignature) {
      throw new Error('OAuth2 terminology authentication is missing required credentials');
    }

    const cached = this.oauth2Tokens.get(authSignature);
    if (cached && Date.now() < cached.expiresAt - 30_000) {
      return cached.accessToken;
    }

    const existingInFlight = this.inFlightOAuth2Tokens.get(authSignature);
    if (existingInFlight) return existingInFlight;

    const effectiveTimeoutMs = resolveOAuth2TokenTimeoutMs(timeoutMs);
    let request!: Promise<string>;
    request = (async (): Promise<string> => {
      try {
        const body = hasPasswordGrant
          ? new URLSearchParams({
            grant_type: 'password',
            client_id: auth.clientId!,
            username: auth.username!,
            password: auth.password!,
            ...(auth.clientSecret ? { client_secret: auth.clientSecret } : {}),
          })
          : new URLSearchParams({
            grant_type: 'client_credentials',
            client_id: auth.clientId!,
            client_secret: auth.clientSecret!,
          });
        if (auth.scope) body.append('scope', auth.scope);

        const resp = await getTerminologyHttpTransport().post<{ access_token?: string; expires_in?: unknown }>(auth.tokenUrl!, body.toString(), {
          timeout: effectiveTimeoutMs,
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        });
        if (resp.data?.access_token) {
          const expiresInSec = typeof resp.data.expires_in === 'number' ? resp.data.expires_in : 3600;
          if (this.inFlightOAuth2Tokens.get(authSignature) === request) {
            if (this.oauth2Tokens.size >= MAX_CACHED_OAUTH2_TOKENS) {
              const oldestKey = this.oauth2Tokens.keys().next().value;
              if (oldestKey !== undefined) this.oauth2Tokens.delete(oldestKey);
            }
            this.oauth2Tokens.set(authSignature, {
              accessToken: resp.data.access_token,
              authSignature,
              expiresAt: Date.now() + expiresInSec * 1000,
            });
          }
          logger.info(`[TerminologyApiClient] OAuth2 token acquired (expires in ${expiresInSec}s)`);
          return resp.data.access_token;
        }
        logger.warn('[TerminologyApiClient] OAuth2 token endpoint returned no access_token');
        throw new Error('OAuth2 token endpoint returned no access_token');
      } catch (err) {
        logger.warn(
          '[TerminologyApiClient] OAuth2 token acquisition failed',
          validationFailureMetadata(err),
        );
        throw err;
      } finally {
        if (this.inFlightOAuth2Tokens.get(authSignature) === request) {
          this.inFlightOAuth2Tokens.delete(authSignature);
        }
      }
    })();

    this.inFlightOAuth2Tokens.set(authSignature, request);
    return request;
  }
}

export function getTerminologyServerScope(
  serverUrl: string,
  auth: TerminologyApiAuthConfig | undefined,
): string {
  if (!auth || auth.type === 'none') {
    return `${serverUrl}|auth:anonymous`;
  }

  const authFingerprint = createHash('sha256')
    .update(JSON.stringify([
      auth.type,
      auth.username,
      auth.password,
      auth.token,
      auth.clientId,
      auth.clientSecret,
      auth.scope,
      auth.tokenUrl,
      auth.clientCert,
      auth.clientCertPath,
      auth.clientKey,
      auth.clientKeyPath,
      auth.caCert,
      auth.caCertPath,
      auth.passphrase,
      auth.rejectUnauthorized,
    ]))
    .digest('hex')
    .slice(0, 16);

  return `${serverUrl}|auth:${authFingerprint}`;
}

export type FhirVersion = 'R4' | 'R5' | 'R6';

export function versionedExpansionCacheKey(valueSetUrl: string, fhirVersion?: FhirVersion): string {
  const [canonical, requestedVersion] = valueSetUrl.split('|');
  return versionedCacheKey(canonical, requestedVersion, fhirVersion);
}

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
export const FAILED_PROBE_COOLDOWN_MS = 120_000;
const capabilityCache = new Map<string, ProbedTerminologyServerCapabilities>();
const pendingProbes = new Map<string, Promise<ProbedTerminologyServerCapabilities>>();
const batchUnsupportedScopes = new Set<string>();
const failedProbeCooldownUntil = new Map<string, number>();

function recordFailedProbeCooldown(scope: string, now = Date.now()): void {
  if (failedProbeCooldownUntil.size >= MAX_CAPABILITY_CACHE_ENTRIES * 2 && !failedProbeCooldownUntil.has(scope)) {
    const oldest = failedProbeCooldownUntil.keys().next().value;
    if (oldest !== undefined) failedProbeCooldownUntil.delete(oldest);
  }
  failedProbeCooldownUntil.set(scope, now + FAILED_PROBE_COOLDOWN_MS);
}

function isScopeInFailedProbeCooldown(scope: string, now = Date.now()): boolean {
  const until = failedProbeCooldownUntil.get(scope);
  if (until === undefined) return false;
  if (now < until) return true;
  failedProbeCooldownUntil.delete(scope);
  return false;
}

export function clearTerminologyServerCapabilitiesCache(): void {
  capabilityCache.clear();
  pendingProbes.clear();
  batchUnsupportedScopes.clear();
  failedProbeCooldownUntil.clear();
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
    const allRejected = metadataResult.status === 'rejected' && terminologyResult.status === 'rejected';
    if (allRejected) {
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
    if (allRejected) {
      recordFailedProbeCooldown(scope);
    } else {
      failedProbeCooldownUntil.delete(scope);
      if (capabilityCache.size >= MAX_CAPABILITY_CACHE_ENTRIES) {
        const oldestKey = capabilityCache.keys().next().value;
        if (oldestKey !== undefined) capabilityCache.delete(oldestKey);
      }
      capabilityCache.set(scope, capabilities);
    }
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
  if (
    batchUnsupportedScopes.has(scope)
    || capabilityCache.has(scope)
    || pendingProbes.has(scope)
    || isScopeInFailedProbeCooldown(scope)
  ) return;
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

/**
 * HL7 parity bound (org.hl7.fhir.utilities.Utilities.checkDecimal, core
 * 6.10.0): a decimal lexeme is flagged as RANGE — warning
 * Type_Specific_Checks_DT_Decimal_Range — when its integer + fraction
 * positions exceed 18 digits, or its exponent has more than 4 digits.
 */
const MAX_DECIMAL_DIGITS = 18;
const MAX_EXPONENT_DIGITS = 4;

/**
 * Official FHIR R5/R6 `decimal` primitive regex (StructureDefinition/decimal):
 * integer part at most 18 digits, fractional part at most 17 digits, exponent
 * at most 10 digits with no leading zero.
 */
const R5_DECIMAL_REGEX_SOURCE = '-?(0|[1-9][0-9]{0,17})(\\.[0-9]{1,17})?([eE](0|[+\\-]?[1-9][0-9]{0,9}))?';
const R5_DECIMAL_REGEX = new RegExp(`^${R5_DECIMAL_REGEX_SOURCE}$`);

/**
 * Validate a FHIR `decimal` value against HL7's commonly-supported decimal
 * precision/exponent bounds.
 *
 * When `rawLexeme` (captured by `parseJsonWithNumberSources` or `parseFhirXml`)
 * is available, the exact HL7 `Utilities.checkDecimal` rule runs on the raw
 * lexeme — preserving trailing zeros (e.g. `1.000000000000000000E-24` has 19
 * mantissa digits -> warned) and accepting valid large exponents (`1e+300`).
 *
 * When `rawLexeme` is absent (programmatic JS objects), falls back to the
 * canonical JS `String(value)` heuristic.
 */
export function validateDecimalRange(
  value: number,
  path: string,
  profileUrl?: string,
  rawLexeme?: string,
): ValidationIssue | null {
  const outOfRange = rawLexeme !== undefined
    ? isLexemeOutsideSupportedDecimalRange(rawLexeme)
    : isOutsideSupportedDecimalRange(value);
  return outOfRange
    ? createDecimalRangeIssue(rawLexeme ?? String(value), path, profileUrl)
    : null;
}

/**
 * Validate both the HL7 decimal range warning and (for FHIR R5/R6 when raw
 * lexeme is preserved) the official R5/R6 `decimal` primitive regex error.
 */
export function validateDecimalIssues(
  value: number,
  path: string,
  profileUrl?: string,
  rawLexeme?: string,
  fhirVersion?: FhirVersion,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const rangeIssue = validateDecimalRange(value, path, profileUrl, rawLexeme);
  if (rangeIssue) issues.push(rangeIssue);

  if ((fhirVersion === 'R5' || fhirVersion === 'R6') && rawLexeme !== undefined && !R5_DECIMAL_REGEX.test(rawLexeme.trim())) {
    issues.push(createValidationIssue({
      code: 'structural-invalid-decimal-format',
      path,
      resourceType: normalizeResourceType('Unknown', path),
      profile: profileUrl,
      customMessage: `Element value '${rawLexeme.trim()}' does not meet decimal regex '${R5_DECIMAL_REGEX_SOURCE}'`,
      severityOverride: 'error',
      details: {
        value: rawLexeme.trim(),
        regex: R5_DECIMAL_REGEX_SOURCE,
      },
    }));
  }

  return issues;
}

export function isLexemeOutsideSupportedDecimalRange(rawLexeme: string): boolean {
  const trimmed = rawLexeme.trim();
  if (!trimmed) return false;
  const match = /^[+-]?(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(trimmed);
  if (!match) return false;
  const [, intPart, fracPart = '', expPart = ''] = match;
  if (intPart.length + fracPart.length > MAX_DECIMAL_DIGITS) {
    return true;
  }
  if (expPart) {
    const expDigits = expPart.replace(/^[+-]/, '');
    if (expDigits.length > MAX_EXPONENT_DIGITS) {
      return true;
    }
  }
  return false;
}

function isOutsideSupportedDecimalRange(value: number): boolean {
  if (!Number.isFinite(value)) return true;
  const rendered = String(value);
  const exponentIndex = rendered.indexOf('e');
  if (exponentIndex >= 0) {
    return !rendered.includes('e-');
  }
  const positionalDigits = rendered.replace('-', '').replace('.', '').length;
  return positionalDigits > MAX_DECIMAL_DIGITS;
}

function createDecimalRangeIssue(
  renderedValue: string,
  path: string,
  profileUrl?: string,
): ValidationIssue {
  return createValidationIssue({
    code: 'decimal-value-out-of-range',
    path,
    resourceType: normalizeResourceType('Unknown', path),
    profile: profileUrl,
    customMessage:
      `The value '${renderedValue}' is outside the range of commonly/reasonably supported decimals`,
    severityOverride: 'warning',
    details: {
      value: renderedValue,
      maxSignificantDigits: MAX_DECIMAL_DIGITS,
      fixHint: 'Check the value for data-entry errors; commonly supported decimals carry at most 18 digits.',
    },
  });
}
