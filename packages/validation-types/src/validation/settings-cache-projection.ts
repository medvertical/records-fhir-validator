import type { EngineValidationSettings } from './settings.js';
import type { TerminologyAuthConfig } from './settings-terminology.js';

type SanitizedAuthHints = Partial<{
  hasPassword: boolean;
  hasToken: boolean;
  hasClientSecret: boolean;
  hasClientCert: boolean;
  hasClientKey: boolean;
  hasCaCert: boolean;
  hasPassphrase: boolean;
}>;

export function buildSecretFreeEngineSettingsCacheProjection(settings: EngineValidationSettings) {
  return {
    aspects: buildNormalizedEngineAspectProjection(settings),
    validationCopy: buildNormalizedValidationCopyProjection(settings),
    validationStrictness: settings.validationStrictness,
    terminologyServers: buildNormalizedTerminologyServersProjection(settings, { includeAuthSecrets: false }),
    terminologyResolution: buildNormalizedTerminologyResolutionProjection(settings),
    terminologyFallback: settings.terminologyFallback,
    advancedTerminology: settings.advancedTerminology,
    circuitBreaker: settings.circuitBreaker,
    mii: settings.mii,
    mode: settings.mode,
    offlineConfig: settings.offlineConfig,
    profileSources: settings.profileSources,
    imposedProfiles: buildNormalizedImposedProfilesProjection(settings),
    recursiveReferenceValidation: buildNormalizedRecursiveReferenceProjection(settings),
    packageDownload: buildNormalizedEnginePackageDownloadProjection(settings),
    fhirVersion: settings.fhirVersion ?? settings.resourceTypes?.fhirVersion,
    resourceTypes: buildNormalizedResourceTypesProjection(settings),
    enableBestPracticeChecks: settings.enableBestPracticeChecks,
    bestPracticeSeverity: settings.bestPracticeSeverity,
    forPublication: settings.forPublication ?? false,
    autoApplyCustomRules: settings.autoApplyCustomRules,
    engine: settings.engine,
    excludedPaths: sortStrings(settings.excludedPaths),
    advisorRules: buildNormalizedAdvisorRuleProjection(settings),
  };
}

/** @deprecated Use buildSecretFreeEngineSettingsCacheProjection (or platform projection in Records). */
export const buildSecretFreeValidationSettingsCacheProjection = buildSecretFreeEngineSettingsCacheProjection;

export function buildNormalizedEngineAspectProjection(settings: EngineValidationSettings) {
  return {
    structural: normalizeAspect(settings.aspects?.structural, true, 'error'),
    profile: normalizeAspect(settings.aspects?.profile, true, 'warning'),
    terminology: normalizeAspect(settings.aspects?.terminology, true, 'warning'),
    reference: normalizeAspect(settings.aspects?.reference, true, 'error'),
    invariant: normalizeAspect(settings.aspects?.invariant, true, 'warning'),
    custom_rule: normalizeAspect(settings.aspects?.custom_rule, true, 'warning'),
    metadata: normalizeAspect(settings.aspects?.metadata, true, 'info'),
  };
}

/** @deprecated Use buildNormalizedEngineAspectProjection. */
export const buildNormalizedAspectProjection = buildNormalizedEngineAspectProjection;

export function normalizeAspect(
  aspect: { enabled?: boolean; severity?: string; engine?: string } | undefined,
  enabled: boolean,
  severity: string,
) {
  return {
    enabled: aspect?.enabled ?? enabled,
    severity: aspect?.severity ?? severity,
    engine: aspect?.engine,
  };
}

export function buildNormalizedValidationCopyProjection(settings: Pick<EngineValidationSettings, 'validationCopy'>) {
  const copy = settings.validationCopy;
  if (!copy) return undefined;
  return {
    omittedMetaExtensionUrls: sortStrings(copy.omittedMetaExtensionUrls),
  };
}

export function buildSecretFreeTerminologyAuthProjection(
  authConfig: (TerminologyAuthConfig & SanitizedAuthHints) | undefined,
) {
  if (!authConfig) return undefined;
  return {
    type: authConfig.type,
    username: authConfig.username,
    clientId: authConfig.clientId,
    scope: authConfig.scope,
    tokenUrl: authConfig.tokenUrl,
    rejectUnauthorized: authConfig.rejectUnauthorized,
    hasPassword: Boolean(authConfig.password || authConfig.hasPassword),
    hasToken: Boolean(authConfig.token || authConfig.hasToken),
    hasClientSecret: Boolean(authConfig.clientSecret || authConfig.hasClientSecret),
    hasClientCert: Boolean(authConfig.clientCert || authConfig.clientCertPath || authConfig.hasClientCert),
    hasClientKey: Boolean(authConfig.clientKey || authConfig.clientKeyPath || authConfig.hasClientKey),
    hasCaCert: Boolean(authConfig.caCert || authConfig.caCertPath || authConfig.hasCaCert),
    hasPassphrase: Boolean(authConfig.passphrase || authConfig.hasPassphrase),
  };
}

export function buildNormalizedTerminologyServersProjection(
  settings: Pick<EngineValidationSettings, 'terminologyServers'>,
  options: { includeAuthSecrets?: boolean } = {},
) {
  // Server order is semantic: several routing paths select the first eligible
  // server. Preserve it while normalizing set-like fields within each server.
  return (settings.terminologyServers ?? []).map(server => ({
    id: server.id,
    url: server.url,
    enabled: server.enabled,
    // Operator-declared terminology release: the same URL serves different
    // content once this changes, so cached results must not carry over.
    snapshotId: server.snapshotId,
    fhirVersions: sortStrings(server.fhirVersions),
    preferredSystems: sortStrings(server.preferredSystems),
    snomedEditions: sortStrings(server.snomedEditions),
    circuitOpen: server.circuitOpen,
    authConfig: options.includeAuthSecrets
      ? server.authConfig
      : buildSecretFreeTerminologyAuthProjection(server.authConfig as (TerminologyAuthConfig & SanitizedAuthHints) | undefined),
  }));
}

export function buildNormalizedTerminologyResolutionProjection(
  settings: Pick<EngineValidationSettings, 'terminologyResolution'>,
) {
  const resolution = settings.terminologyResolution;
  if (!resolution) return undefined;
  return {
    ...resolution,
    defaultCodeSystemVersions: resolution.defaultCodeSystemVersions
      ? Object.fromEntries(
        Object.entries(resolution.defaultCodeSystemVersions)
          .sort(([left], [right]) => left.localeCompare(right)),
      )
      : undefined,
  };
}

export function buildNormalizedImposedProfilesProjection(
  settings: Pick<EngineValidationSettings, 'imposedProfiles'>,
) {
  return {
    enabled: settings.imposedProfiles?.enabled ?? false,
    policies: (settings.imposedProfiles?.policies ?? [])
      .map(policy => ({
        id: policy.id,
        enabled: policy.enabled !== false,
        resourceType: policy.resourceType,
        profileUrl: policy.profileUrl,
        label: policy.label,
        packageId: policy.packageId,
        packageVersion: policy.packageVersion,
        reason: policy.reason,
      }))
      .sort((left, right) =>
        `${left.resourceType}:${left.profileUrl}:${left.id ?? ''}`
          .localeCompare(`${right.resourceType}:${right.profileUrl}:${right.id ?? ''}`)),
  };
}

export function buildNormalizedRecursiveReferenceProjection(
  settings: Pick<EngineValidationSettings, 'recursiveReferenceValidation'>,
) {
  const config = settings.recursiveReferenceValidation;
  if (!config) return undefined;
  return {
    ...config,
    excludeResourceTypes: sortStrings(config.excludeResourceTypes),
  };
}

export function buildNormalizedEnginePackageDownloadProjection(
  settings: Pick<EngineValidationSettings, 'packageDownload'>,
) {
  const config = settings.packageDownload;
  if (!config) return undefined;
  return {
    versionPolicy: config.versionPolicy,
    pinnedVersions: config.pinnedVersions,
    approvedPackages: sortStrings(config.approvedPackages),
    requireApproval: config.requireApproval,
    autoDownload: config.autoDownload,
  };
}

/** @deprecated Use buildNormalizedEnginePackageDownloadProjection. */
export const buildNormalizedPackageDownloadProjection = buildNormalizedEnginePackageDownloadProjection;

export function buildNormalizedAdvisorRuleProjection(
  settings: Pick<EngineValidationSettings, 'advisorRules'>,
) {
  // Configured order is the last tiebreaker of the engine's rule ordering
  // (priority desc, then id, then position), so it must survive the projection.
  return (settings.advisorRules ?? [])
    .filter(rule => rule.enabled !== false)
    .map(rule => ({
      id: rule.id,
      action: rule.action,
      match: rule.match,
      transform: rule.transform,
      // Ordering input: higher priority wins, and an absent priority is applied as 0.
      priority: rule.priority ?? 0,
      // Expiry gates whether the rule runs at all; the date itself is the input.
      expiresAt: rule.expiresAt,
      // Persisted with every advisory application, so it is part of the result.
      reason: rule.reason,
    }));
}

export function buildNormalizedResourceTypesProjection(
  settings: Pick<EngineValidationSettings, 'resourceTypes' | 'fhirVersion'>,
) {
  return {
    enabled: settings.resourceTypes?.enabled,
    fhirVersion: settings.resourceTypes?.fhirVersion ?? settings.fhirVersion,
    includedTypes: sortStrings(settings.resourceTypes?.includedTypes),
    excludedTypes: sortStrings(settings.resourceTypes?.excludedTypes),
  };
}

export function sortStrings(values: readonly string[] | undefined): string[] {
  return [...(values ?? [])].sort();
}
