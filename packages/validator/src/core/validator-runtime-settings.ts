import { AsyncLocalStorage } from 'node:async_hooks';
import type { EngineValidationSettings as ValidationSettings } from '@records-fhir/validation-types';
import { normalizeProfileSourcesConfig } from '@records-fhir/validation-types';
import type { ActorObligationSummary, ObligationSeverity } from '../validators/obligation-instance-validator.js';
import type { MustSupportReadinessSummary, MustSupportSeverity } from '../validators/must-support-validator.js';
import type { TerminologyResolutionConfig } from '../validators/valueset-validator.js';
import { DEFAULT_RESOLUTION_CONFIG } from '../validators/valueset-types.js';
import type { StructureDefinitionLoader } from './structure-definition-loader.js';

export interface ObligationRuntimeSettings {
  /** Role mode (`'producer' | 'consumer' | 'all'`), `ActorDefinition` canonical URL, or short name. Default `undefined` disables evaluation. */
  obligationActor?: string;
  /** Severity for obligation findings (`'error' | 'warning' | 'info'`). Defaults to `'warning'` when `obligationActor` is set. */
  obligationSeverity?: ObligationSeverity;
  /** Optional observer invoked after each actor-obligation evaluation to aggregate summary counts. */
  onObligationSummary?: (summary: ActorObligationSummary) => void;
}

export interface MustSupportRuntimeSettings {
  /** Opt-in US Core MustSupport & USCDI Choice-Group Readiness check. Default `false`/`undefined` disables evaluation. */
  mustSupport?: boolean;
  /** Severity for MustSupport readiness findings (`'info' | 'warning' | 'error'`). Defaults to `'info'`. */
  mustSupportSeverity?: MustSupportSeverity;
  /** Optional observer invoked after each MustSupport readiness evaluation to aggregate summary counts. */
  onMustSupportSummary?: (summary: MustSupportReadinessSummary) => void;
}

export type ValidationSettingsWithMustSupport = ValidationSettings & MustSupportRuntimeSettings;
export type ValidationSettingsWithObligations = ValidationSettings & ObligationRuntimeSettings & MustSupportRuntimeSettings;

const VALID_OBLIGATION_SEVERITIES = new Set<ObligationSeverity>(['error', 'warning', 'info']);
const VALID_MUST_SUPPORT_SEVERITIES = new Set<MustSupportSeverity>(['info', 'warning', 'error']);
const activeObligationRuntimeSettings = new AsyncLocalStorage<ObligationRuntimeSettings | undefined>();
const loaderObligationRuntimeSettings = new WeakMap<object, ObligationRuntimeSettings>();
const activeMustSupportRuntimeSettings = new AsyncLocalStorage<MustSupportRuntimeSettings | undefined>();
const loaderMustSupportRuntimeSettings = new WeakMap<object, MustSupportRuntimeSettings>();

export function normalizeObligationActor(actor: string | undefined): string | undefined {
  if (typeof actor !== 'string') return undefined;
  const trimmed = actor.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function normalizeObligationSeverity(severity: string | undefined): ObligationSeverity | undefined {
  if (typeof severity !== 'string') return undefined;
  const normalized = severity.trim().toLowerCase() as ObligationSeverity;
  return VALID_OBLIGATION_SEVERITIES.has(normalized) ? normalized : undefined;
}

export function resolveObligationRuntimeSettings(
  settings?: ObligationRuntimeSettings | ValidationSettingsWithObligations | null,
): ObligationRuntimeSettings {
  if (!settings) return {};
  const obligationActor = normalizeObligationActor(settings.obligationActor);
  const obligationSeverity = normalizeObligationSeverity(settings.obligationSeverity);
  const onObligationSummary = typeof settings.onObligationSummary === 'function'
    ? settings.onObligationSummary
    : undefined;
  return {
    ...(obligationActor !== undefined ? { obligationActor } : {}),
    ...(obligationSeverity !== undefined ? { obligationSeverity } : {}),
    ...(onObligationSummary !== undefined ? { onObligationSummary } : {}),
  };
}

/**
 * Runs `operation` within an AsyncLocalStorage scope carrying opt-in actor obligation settings.
 * Passing `undefined` clears any outer scope; when neither outer nor inner settings exist, runs directly.
 */
export function withObligationRuntimeSettings<T>(
  settings: ObligationRuntimeSettings | undefined,
  operation: () => T,
): T {
  const normalized = settings === undefined ? undefined : resolveObligationRuntimeSettings(settings);
  const effective = normalized && (
    normalized.obligationActor !== undefined
    || normalized.obligationSeverity !== undefined
    || normalized.onObligationSummary !== undefined
  )
    ? normalized
    : undefined;
  if (effective === undefined && activeObligationRuntimeSettings.getStore() === undefined) {
    return operation();
  }
  return activeObligationRuntimeSettings.run(effective, operation);
}

export function getActiveObligationRuntimeSettings(): ObligationRuntimeSettings | undefined {
  return activeObligationRuntimeSettings.getStore();
}

export function setLoaderObligationRuntimeSettings(
  loader: object,
  settings: ObligationRuntimeSettings | undefined,
): void {
  const normalized = settings === undefined ? undefined : resolveObligationRuntimeSettings(settings);
  if (!normalized || (normalized.obligationActor === undefined && normalized.obligationSeverity === undefined)) {
    loaderObligationRuntimeSettings.delete(loader);
    return;
  }
  loaderObligationRuntimeSettings.set(loader, normalized);
}

export function getLoaderObligationRuntimeSettings(
  loader: object | undefined,
): ObligationRuntimeSettings | undefined {
  return loader ? loaderObligationRuntimeSettings.get(loader) : undefined;
}

/**
 * Resolves effective opt-in actor obligation settings with deterministic precedence:
 * 1. Explicit per-call context (`ProfileValidationContext.obligationActor` / `obligationSeverity`)
 * 2. Active AsyncLocalStorage scope (`withObligationRuntimeSettings`)
 * 3. Loader-bound runtime settings (`applyProfileLoadingSettings` / `setLoaderObligationRuntimeSettings`)
 */
export function resolveEffectiveObligationSettings(
  explicit?: ObligationRuntimeSettings,
  loader?: object,
): ObligationRuntimeSettings {
  const active = activeObligationRuntimeSettings.getStore();
  const fromLoader = loader ? loaderObligationRuntimeSettings.get(loader) : undefined;
  const obligationActor = normalizeObligationActor(explicit?.obligationActor)
    ?? active?.obligationActor
    ?? fromLoader?.obligationActor;
  const obligationSeverity = normalizeObligationSeverity(explicit?.obligationSeverity)
    ?? active?.obligationSeverity
    ?? fromLoader?.obligationSeverity;
  const onObligationSummary = (typeof explicit?.onObligationSummary === 'function' ? explicit.onObligationSummary : undefined)
    ?? active?.onObligationSummary
    ?? fromLoader?.onObligationSummary;
  return {
    ...(obligationActor !== undefined ? { obligationActor } : {}),
    ...(obligationSeverity !== undefined ? { obligationSeverity } : {}),
    ...(onObligationSummary !== undefined ? { onObligationSummary } : {}),
  };
}

export function normalizeMustSupportSeverity(severity: string | undefined): MustSupportSeverity | undefined {
  if (typeof severity !== 'string') return undefined;
  const normalized = severity.trim().toLowerCase() as MustSupportSeverity;
  return VALID_MUST_SUPPORT_SEVERITIES.has(normalized) ? normalized : undefined;
}

export function resolveMustSupportRuntimeSettings(
  settings?: MustSupportRuntimeSettings | ValidationSettingsWithObligations | null,
): MustSupportRuntimeSettings {
  if (!settings) return {};
  const mustSupport = typeof settings.mustSupport === 'boolean' ? settings.mustSupport : undefined;
  const mustSupportSeverity = normalizeMustSupportSeverity(settings.mustSupportSeverity);
  const onMustSupportSummary = typeof settings.onMustSupportSummary === 'function'
    ? settings.onMustSupportSummary
    : undefined;
  return {
    ...(mustSupport !== undefined ? { mustSupport } : {}),
    ...(mustSupportSeverity !== undefined ? { mustSupportSeverity } : {}),
    ...(onMustSupportSummary !== undefined ? { onMustSupportSummary } : {}),
  };
}

/**
 * Runs `operation` within an AsyncLocalStorage scope carrying opt-in US Core MustSupport settings.
 * Passing `undefined` clears any outer scope; when neither outer nor inner settings exist, runs directly.
 */
export function withMustSupportRuntimeSettings<T>(
  settings: MustSupportRuntimeSettings | undefined,
  operation: () => T,
): T {
  const normalized = settings === undefined ? undefined : resolveMustSupportRuntimeSettings(settings);
  const effective = normalized && (
    normalized.mustSupport !== undefined
    || normalized.mustSupportSeverity !== undefined
    || normalized.onMustSupportSummary !== undefined
  )
    ? normalized
    : undefined;
  if (effective === undefined && activeMustSupportRuntimeSettings.getStore() === undefined) {
    return operation();
  }
  return activeMustSupportRuntimeSettings.run(effective, operation);
}

export function getActiveMustSupportRuntimeSettings(): MustSupportRuntimeSettings | undefined {
  return activeMustSupportRuntimeSettings.getStore();
}

export function setLoaderMustSupportRuntimeSettings(
  loader: object,
  settings: MustSupportRuntimeSettings | undefined,
): void {
  const normalized = settings === undefined ? undefined : resolveMustSupportRuntimeSettings(settings);
  if (
    !normalized
    || (normalized.mustSupport !== true
      && normalized.mustSupportSeverity === undefined
      && normalized.onMustSupportSummary === undefined)
  ) {
    loaderMustSupportRuntimeSettings.delete(loader);
    return;
  }
  loaderMustSupportRuntimeSettings.set(loader, normalized);
}

export function getLoaderMustSupportRuntimeSettings(
  loader: object | undefined,
): MustSupportRuntimeSettings | undefined {
  return loader ? loaderMustSupportRuntimeSettings.get(loader) : undefined;
}

/**
 * Resolves effective opt-in MustSupport readiness settings with deterministic precedence:
 * 1. Explicit per-call context (`ProfileValidationContext.mustSupport` / `mustSupportSeverity`)
 * 2. Active AsyncLocalStorage scope (`withMustSupportRuntimeSettings`)
 * 3. Loader-bound runtime settings (`applyProfileLoadingSettings` / `setLoaderMustSupportRuntimeSettings`)
 */
export function resolveEffectiveMustSupportSettings(
  explicit?: MustSupportRuntimeSettings,
  loader?: object,
): MustSupportRuntimeSettings {
  const active = activeMustSupportRuntimeSettings.getStore();
  const fromLoader = loader ? loaderMustSupportRuntimeSettings.get(loader) : undefined;
  const mustSupport = (typeof explicit?.mustSupport === 'boolean' ? explicit.mustSupport : undefined)
    ?? active?.mustSupport
    ?? fromLoader?.mustSupport;
  const mustSupportSeverity = normalizeMustSupportSeverity(explicit?.mustSupportSeverity)
    ?? active?.mustSupportSeverity
    ?? fromLoader?.mustSupportSeverity;
  const onMustSupportSummary = (typeof explicit?.onMustSupportSummary === 'function' ? explicit.onMustSupportSummary : undefined)
    ?? active?.onMustSupportSummary
    ?? fromLoader?.onMustSupportSummary;
  return {
    ...(mustSupport !== undefined ? { mustSupport } : {}),
    ...(mustSupportSeverity !== undefined ? { mustSupportSeverity } : {}),
    ...(onMustSupportSummary !== undefined ? { onMustSupportSummary } : {}),
  };
}

export function expandHomePath(pathStr: string): string {
  if (pathStr.startsWith('$HOME/') || pathStr.startsWith('$HOME\\')) {
    return pathStr.replace('$HOME', process.env.HOME || '/tmp');
  }
  if (pathStr.startsWith('~/')) {
    return pathStr.replace('~', process.env.HOME || '/tmp');
  }
  return pathStr;
}

export function applyProfileLoadingSettings(
  sdLoader: StructureDefinitionLoader,
  settings: ValidationSettingsWithObligations,
  basePackageVersionPins?: Readonly<Record<string, string>>,
): void {
  const autoDownload = settings.packageDownload?.autoDownload;
  if (typeof autoDownload === 'boolean' && sdLoader.isAutoDownloadEnabled() !== autoDownload) {
    sdLoader.setAutoDownload(autoDownload);
  }

  if (settings.profileSources) {
    sdLoader.setProfileSourcesConfig(normalizeProfileSourcesConfig(settings.profileSources));
  }

  if (settings.packageDownload?.approvedPackages) {
    sdLoader.setAllowedPackages(settings.packageDownload.approvedPackages);
  }

  if (settings.packageDownload?.pinnedVersions) {
    const mergedPins = basePackageVersionPins
      ? { ...basePackageVersionPins, ...settings.packageDownload.pinnedVersions }
      : settings.packageDownload.pinnedVersions;
    sdLoader.setPackageVersionPins(mergedPins);
  }

  setLoaderObligationRuntimeSettings(sdLoader, settings);
  setLoaderMustSupportRuntimeSettings(sdLoader, settings);
}

export function buildTerminologyResolutionConfig(settings: ValidationSettings): TerminologyResolutionConfig {
  const enabledTerminologyServers = (settings.terminologyServers || []).filter(server =>
    server.enabled && !server.circuitOpen && Boolean(server.url)
  );
  const primaryTerminologyServer = enabledTerminologyServers[0];
  const defaultServerDelegation =
    DEFAULT_RESOLUTION_CONFIG.serverDelegation as NonNullable<TerminologyResolutionConfig['serverDelegation']>;

  return {
    strategy: settings.terminologyResolution?.snapshot ? 'local-only' : primaryTerminologyServer
      ? (settings.terminologyResolution?.strategy || 'local-first')
      : 'local-only',
    serverUrl: settings.terminologyResolution?.snapshot ? undefined : primaryTerminologyServer?.url,
    defaultCodeSystemVersions: settings.terminologyResolution?.defaultCodeSystemVersions,
    displayLanguage: settings.terminologyResolution?.displayLanguage,
    usageContexts: settings.terminologyResolution?.usageContexts,
    auth: primaryTerminologyServer?.authConfig,
    servers: (settings.terminologyResolution?.snapshot ? [] : settings.terminologyServers || []).map(server => ({
      id: server.id,
      url: server.url,
      enabled: server.enabled,
      fhirVersions: server.fhirVersions,
      preferredSystems: server.preferredSystems,
      snomedEditions: server.snomedEditions,
      capabilities: server.capabilities,
      circuitOpen: server.circuitOpen,
      authConfig: server.authConfig,
    })),
    serverDelegation: {
      ...defaultServerDelegation,
      ...settings.terminologyResolution?.serverDelegation,
    },
    twoPhaseExpansion: settings.terminologyResolution?.twoPhaseExpansion,
    reportUnverifiedBindings: settings.terminologyResolution?.reportUnverifiedBindings ?? true,
    strictUnverifiedRequiredBindings:
      settings.terminologyResolution?.strictUnverifiedRequiredBindings ?? true,
  };
}
