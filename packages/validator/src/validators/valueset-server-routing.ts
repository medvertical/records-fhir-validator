import { logger } from '../logger.js';
import type {
  TerminologyResolutionConfig,
  TerminologyServerDescriptor,
  TerminologyServerOverride,
} from './valueset-types.js';
import { type FhirVersion, versionedExpansionCacheKey } from './valueset-expansion-cache-key.js';
import { terminologyTargetMetadata } from '../utils/sensitive-logging-metadata.js';
import { canDelegateValueSetExpansion } from './valueset-delegation-policy.js';
import { getTerminologyServerScope } from './terminology-server-scope.js';
import { hasTerminologyApiHost } from './terminology-api-host-dispatch.js';
import { getConfiguredTerminologyProvider } from '../terminology/terminology-provider.js';
import { getCachedTerminologyServerCapabilities } from './terminology-server-capabilities-probe.js';

function mergeProbedCapabilities(server: TerminologyServerDescriptor): TerminologyServerDescriptor {
  const probed = getCachedTerminologyServerCapabilities(server.url, server.authConfig);
  if (!probed) return server;
  const needsFhirVersions = !server.fhirVersions || server.fhirVersions.length === 0;
  const needsSnomedEditions = server.snomedEditions === undefined;
  const needsCapabilities = server.capabilities === undefined && probed.notableSystems.length > 0;
  if (!needsFhirVersions && !needsSnomedEditions && !needsCapabilities) return server;
  return {
    ...server,
    fhirVersions: needsFhirVersions && probed.fhirVersions.length > 0 ? probed.fhirVersions : server.fhirVersions,
    snomedEditions: needsSnomedEditions ? probed.snomedEditions : server.snomedEditions,
    capabilities: server.capabilities ?? (probed.notableSystems.length > 0
      ? { notableSystems: probed.notableSystems, supportsValidateCode: probed.supportsValidateCode, supportsExpansion: probed.supportsExpansion }
      : undefined),
  };
}

function getEffectiveServers(config: TerminologyResolutionConfig): TerminologyServerDescriptor[] {
  const servers = (config.servers ?? []).map(mergeProbedCapabilities);
  if (config.serverUrl && !servers.some(server => server.url === config.serverUrl)) {
    const probed = getCachedTerminologyServerCapabilities(config.serverUrl, config.auth);
    if (probed) {
      servers.push(mergeProbedCapabilities({
        id: 'default-probed-server',
        url: config.serverUrl,
        enabled: true,
        fhirVersions: [],
        authConfig: config.auth,
      }));
    }
  }
  return servers;
}

export function resolveTerminologyServerForSystem(
  config: TerminologyResolutionConfig,
  system?: string,
  codeSystemVersion?: string,
  fhirVersion?: FhirVersion,
): TerminologyServerOverride | undefined {
  if (!system) return undefined;
  const servers = getEffectiveServers(config);
  if (servers.length === 0) return undefined;

  const canonicalSystem = system.split('|')[0];
  const requestedSnomedEdition = canonicalSystem === 'http://snomed.info/sct'
    ? extractSnomedEditionIdentifier(codeSystemVersion)
    : undefined;
  const editionMatch = requestedSnomedEdition
    ? servers.find(server =>
        isTerminologyServerEligible(server, fhirVersion)
        && server.snomedEditions?.some(edition =>
          extractSnomedEditionIdentifier(edition) === requestedSnomedEdition))
    : undefined;
  const preferredMatch = requestedSnomedEdition
    ? editionMatch
    : servers.find(s =>
        isTerminologyServerEligible(s, fhirVersion)
        && s.preferredSystems
        && s.preferredSystems.includes(canonicalSystem));
  const genericMatch = preferredMatch
    ? undefined
    : (requestedSnomedEdition
        ? undefined
        : findCapabilityMatchedServer(servers, canonicalSystem, fhirVersion)
          ?? findGenericReleaseFallback(config, fhirVersion));
  const match = preferredMatch ?? genericMatch;
  if (!match) return undefined;

  logger.debug('[ValueSetValidator] Scope-routed terminology request', {
    ...terminologyTargetMetadata(canonicalSystem, match.url),
    serverId: match.id,
    ...(requestedSnomedEdition ? { snomedEdition: requestedSnomedEdition } : {}),
  });
  return {
    url: match.url,
    auth: match.authConfig,
    ...(editionMatch === match ? { authoritativeSnomedEdition: true } : {}),
    ...(genericMatch === match ? { isGenericRoute: true } : {}),
  };
}

export function isSnomedEditionRouteMissing(
  system?: string,
  codeSystemVersion?: string,
  override?: TerminologyServerOverride,
): boolean {
  return system?.split('|')[0] === 'http://snomed.info/sct'
    && extractSnomedEditionIdentifier(codeSystemVersion) !== undefined
    && override?.authoritativeSnomedEdition !== true;
}

function isBfarmSystemUri(canonicalSystem: string): boolean {
  const normalized = canonicalSystem.toLowerCase();
  return normalized.includes('/bfarm/') || normalized.includes('terminologien.bfarm.de');
}

function serverSupportsTerminologyOps(server: TerminologyServerDescriptor): boolean {
  const caps = server.capabilities;
  if (!caps) return true;
  if (caps.supportsValidateCode === false && caps.supportsExpansion === false) return false;
  return true;
}

function findCapabilityMatchedServer(
  servers: TerminologyServerDescriptor[],
  canonicalSystem: string,
  fhirVersion?: FhirVersion,
): TerminologyServerDescriptor | undefined {
  const bfarmSystem = isBfarmSystemUri(canonicalSystem);
  return servers.find(server => {
    if (!isTerminologyServerEligible(server, fhirVersion) || !serverSupportsTerminologyOps(server)) {
      return false;
    }
    const caps = server.capabilities;
    if (!caps) return false;
    if (caps.notableSystems?.includes(canonicalSystem)) return true;
    return bfarmSystem && (caps.bfarmSystemCount ?? 0) > 0;
  });
}

function findGenericReleaseFallback(
  config: TerminologyResolutionConfig,
  fhirVersion?: FhirVersion,
): TerminologyServerDescriptor | undefined {
  if (!fhirVersion) return undefined;
  const servers = getEffectiveServers(config);
  const defaultDescriptor = config.serverUrl
    ? servers.find(server => server.url === config.serverUrl)
    : undefined;
  if (config.serverUrl && (!defaultDescriptor || isTerminologyServerEligible(defaultDescriptor, fhirVersion))) {
    return undefined;
  }
  const exactMatch = servers.find(server =>
    isTerminologyServerEligible(server, fhirVersion)
    && serverSupportsTerminologyOps(server)
    && (server.preferredSystems?.length ?? 0) === 0)
    ?? servers.find(server =>
      isTerminologyServerEligible(server, fhirVersion)
      && (server.preferredSystems?.length ?? 0) === 0);
  if (exactMatch) return exactMatch;
  if (fhirVersion === 'R5' || fhirVersion === 'R6') {
    return servers.find(server =>
      isTerminologyServerEligible(server, 'R4')
      && serverSupportsTerminologyOps(server)
      && (server.preferredSystems?.length ?? 0) === 0);
  }
  return undefined;
}

/**
 * Every other eligible server for the release, in settings order, for a
 * check the routed server could not answer. Coverage differs per server: a
 * licensed VSAC value set is unknown to one public server and known to the
 * next. A SNOMED edition request only falls back to servers declaring that
 * edition, so an authoritative answer never comes from another edition.
 */
export function listFallbackTerminologyServers(
  config: TerminologyResolutionConfig,
  primary: { url: string } | undefined,
  system?: string,
  codeSystemVersion?: string,
  fhirVersion?: FhirVersion,
): TerminologyServerOverride[] {
  const skippedUrls = new Set<string>();
  if (primary?.url) {
    skippedUrls.add(primary.url);
  } else if (config.serverUrl) {
    skippedUrls.add(config.serverUrl);
  }

  const requestedEdition = system?.split('|')[0] === 'http://snomed.info/sct'
    ? extractSnomedEditionIdentifier(codeSystemVersion)
    : undefined;
  return getEffectiveServers(config)
    .filter(server => isTerminologyServerEligible(server, fhirVersion) && Boolean(server.url))
    .filter(server => !skippedUrls.has(server.url))
    .filter(server => !requestedEdition || server.snomedEditions?.some(edition =>
      extractSnomedEditionIdentifier(edition) === requestedEdition))
    .map(server => ({
      url: server.url,
      auth: server.authConfig,
      ...(requestedEdition ? { authoritativeSnomedEdition: true } : {}),
    }));
}

export function extractSnomedEditionIdentifier(value?: string): string | undefined {
  const normalized = value?.trim();
  if (!normalized) return undefined;
  if (/^\d+$/.test(normalized)) return normalized;
  return normalized.match(/^https?:\/\/snomed\.info\/sct\/(\d+)(?:\/version\/\d{8})?\/?$/i)?.[1];
}

export function isTerminologyServerEligible(
  server: TerminologyServerDescriptor,
  fhirVersion?: FhirVersion,
): boolean {
  return server.enabled
    && !server.circuitOpen
    && (!fhirVersion || server.fhirVersions?.includes(fhirVersion) === true);
}

export function hasTerminologyServer(
  config: TerminologyResolutionConfig,
  override?: { url: string },
  fhirVersion?: FhirVersion,
): boolean {
  if (hasTerminologyApiHost() || getConfiguredTerminologyProvider(config)) return true;
  const serverUrl = override?.url ?? config.serverUrl;
  if (!serverUrl) return Boolean(findGenericReleaseFallback(config, fhirVersion));
  if (!fhirVersion) return true;

  const descriptor = getEffectiveServers(config).find(server => server.url === serverUrl);
  if (!descriptor || isTerminologyServerEligible(descriptor, fhirVersion)) return true;
  if (!override && findGenericReleaseFallback(config, fhirVersion)) return true;
  return (fhirVersion === 'R5' || fhirVersion === 'R6') && isTerminologyServerEligible(descriptor, 'R4');
}

export function getScopedExpansionCacheKey(
  valueSetUrl: string,
  config: TerminologyResolutionConfig,
  fhirVersion?: FhirVersion,
): string {
  const baseKey = versionedExpansionCacheKey(valueSetUrl, fhirVersion);
  const provider = getConfiguredTerminologyProvider(config);
  const defaultServerScope = provider
    ? `provider:${provider.id ?? 'custom'}`
    : config.serverUrl
      ? getTerminologyServerScope(config.serverUrl, config.auth)
      : 'no-server';
  const serverScope = [
    config.strategy,
    defaultServerScope,
    canDelegateValueSetExpansion(config) ? 'expand-on' : 'expand-off',
    ...(config.servers ?? []).map(server => [
      server.id,
      getTerminologyServerScope(server.url, server.authConfig),
      server.enabled ? 'on' : 'off',
      [...(server.fhirVersions ?? [])].sort().join(','),
      [...(server.preferredSystems ?? [])].sort().join(','),
      [...(server.snomedEditions ?? [])].sort().join(','),
      [...(server.capabilities?.notableSystems ?? [])].sort().join(','),
      String(server.capabilities?.bfarmSystemCount ?? ''),
    ].join(':')),
  ].join('|');

  return `${baseKey}|${serverScope}`;
}
