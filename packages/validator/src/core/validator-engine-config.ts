import type { ValidationIssue } from '@records-fhir/validation-types';
import type { ProfileVersionAlias } from './sd-loader-runtime.js';
import type { ValidationCanonicalAliases } from './structure-definition-types.js';
import { validatorInstanceDiStorage } from './validator-instance-di-store.js';
import { expandHomePath } from './validator-runtime-settings.js';
import type { EngineLogger } from '../logger.js';
import type { PackageDependencyAlias } from '../package/canonical-pin-manifest-candidates.js';
import type { CustomRulesSource } from '../persistence/custom-rules-source.js';
import type { ProfileSource } from '../persistence/profile-source.js';
import type { TerminologyProvider, TerminologyResolutionWithProviderConfig } from '../terminology/terminology-provider.js';
import type { ValidationPackPolicyConfig } from '../validation-pack/validation-pack-routing.js';
import type { ProfileDatePolicy } from '../validators/fhirpath-sandbox.js';
import type { TerminologyHttpTransport } from '../validators/terminology-http-transport.js';
import type { TerminologyBrokerObserver } from '../validators/terminology-subsumes-request.js';

/** Optional per-instance dependency overrides accepted by `RecordsValidatorConfig`. */
export interface ValidatorInstanceDiOptions {
  /** Instance-scoped profile source; overrides module-global `setProfileSource()`. */
  profileSource?: ProfileSource;
  /** Instance-scoped custom rules source; overrides module-global `setCustomRulesSource()`. */
  customRulesSource?: CustomRulesSource;
  /** Instance-scoped engine logger; overrides module-global `setEngineLogger()`. */
  logger?: EngineLogger;
  /** Instance-scoped HTTP transport for terminology calls; overrides `setTerminologyHttpTransport()`. */
  terminologyHttpTransport?: TerminologyHttpTransport;
  /** Instance-scoped terminology broker observer; overrides `setTerminologyBrokerObserver()`. */
  terminologyBrokerObserver?: TerminologyBrokerObserver;
}

/** Immutable ALS payload bound for the lifetime of a `RecordsValidator` instance call. */
export interface ValidatorInstanceDiContext extends ValidatorInstanceDiOptions {
  readonly profileSourceCaptureScope?: object;
  readonly profileSourceRevision?: number;
}

let nextInstanceProfileSourceRevisionId = -1;

/** Build an instance DI scope when at least one override is configured; otherwise `undefined`. */
export function createValidatorInstanceDiContext(
  options: ValidatorInstanceDiOptions,
): ValidatorInstanceDiContext | undefined {
  const {
    profileSource,
    customRulesSource,
    logger,
    terminologyHttpTransport,
    terminologyBrokerObserver,
  } = options;

  if (
    profileSource === undefined
    && customRulesSource === undefined
    && logger === undefined
    && terminologyHttpTransport === undefined
    && terminologyBrokerObserver === undefined
  ) {
    return undefined;
  }

  return {
    ...(profileSource !== undefined
      ? {
          profileSource,
          profileSourceCaptureScope: {},
          profileSourceRevision: nextInstanceProfileSourceRevisionId--,
        }
      : {}),
    ...(customRulesSource !== undefined ? { customRulesSource } : {}),
    ...(logger !== undefined ? { logger } : {}),
    ...(terminologyHttpTransport !== undefined ? { terminologyHttpTransport } : {}),
    ...(terminologyBrokerObserver !== undefined ? { terminologyBrokerObserver } : {}),
  };
}

/** Return the active instance-scoped DI context, or `undefined` when using module-global defaults. */
export function getActiveValidatorInstanceDi(): ValidatorInstanceDiContext | undefined {
  return validatorInstanceDiStorage.getStore() as ValidatorInstanceDiContext | undefined;
}

/**
 * Execute `operation` inside the validator instance's DI scope.
 *
 * When `context` is `undefined` and no outer instance scope is active, runs directly
 * with zero AsyncLocalStorage overhead. When an outer scope IS active, binds `undefined`
 * so an unconfigured instance still resolves module-global defaults cleanly.
 */
export function runWithValidatorInstanceDi<T>(
  context: ValidatorInstanceDiContext | undefined,
  operation: () => T,
): T {
  if (context === undefined && validatorInstanceDiStorage.getStore() === undefined) {
    return operation();
  }
  return validatorInstanceDiStorage.run(context, operation);
}

/** Trusted host-supplied rules; module selection is not executable user input. */
export interface ProfileSupplement {
  id: string;
  validate(resource: unknown, profileUrl: string): ValidationIssue[];
}

export interface RecordsValidatorConfig extends ValidatorInstanceDiOptions {
  packageCachePath?: string;
  /**
   * Directory holding bundled-profile FHIR packages. When omitted, the
   * SDLoader resolves the path relative to its own source location
   * (`<package-root>/storage/profiles/bundled`), which works both for
   * monorepo workspace dev (the path is a symlink to the in-tree copy)
   * and for an installed npm package (the bundled dir ships inside).
   * `RECORDS_BUNDLED_PROFILES_PATH` (env) overrides when set.
   */
  bundledProfilesPath?: string | null;
  enableCaching?: boolean;
  strictMode?: boolean;
  timeout?: number;
  autoDownload?: boolean;
  allowedPackages?: string[];
  packageVersionPins?: Record<string, string>;
  /** Package IDs pinned for root selection only. References keep their declaring package's dependencies. */
  profileRootPackagePins?: readonly string[];
  profileCacheMaxEntries?: number;
  /** Skip eager database profile loading for short-lived scoped validators. */
  prewarmProfileSource?: boolean;
  /**
   * Skip catalog enumeration for short-lived validators with an on-demand profile source.
   * Inventory-based isAvailable() may remain false; individual validations still resolve their dependencies.
   */
  preloadPackageInventory?: boolean;
  /** Instance-local filesystem stores for ValueSet/CodeSystem package resolution; [] disables default stores. */
  terminologyPackageDirectories?: string[];
  /** Explicit profile/date/package context; omitted for generic FHIR validation. */
  profileDatePolicy?: ProfileDatePolicy;
  /** Explicit package-bound edition aliases; generic canonical matching stays strict. */
  profileVersionAliases?: readonly ProfileVersionAlias[];
  /** Opt-in for tenant-owned module/pack runtimes whose pinned package aliases govern tenant-scoped lookups. */
  allowScopedProfileVersionAliases?: boolean;
  /** Explicit dependency-name repairs for profile closure lookup; omitted for generic validation. */
  profileDependencyAliases?: readonly PackageDependencyAlias[];
  profileSupplements?: readonly ProfileSupplement[];
  canonicalAliases?: ValidationCanonicalAliases;
  /** Optional compiled validation pack policy (ignored CS/VS, extension/profile policies, transforms). */
  validationPackPolicy?: ValidationPackPolicyConfig;
  /** Custom TerminologyProvider adapter for code validation and expansion. */
  terminologyProvider?: TerminologyProvider;
  /** Initial terminology resolution configuration (server URL, servers, provider, timeout). */
  terminologyResolution?: Partial<TerminologyResolutionWithProviderConfig>;
}

const DEFAULT_PROFILE_CACHE_MAX_ENTRIES = 192;

export function resolveRecordsValidatorConfig(config: RecordsValidatorConfig): RecordsValidatorConfig {
  const defaultCachePath = process.env.HOME
    ? `${process.env.HOME}/.fhir/packages`
    : '/tmp/fhir-packages';

  return {
    packageCachePath: expandHomePath(
      config.packageCachePath
      || process.env.FHIR_PACKAGE_CACHE_PATH
      || defaultCachePath
    ),
    enableCaching: config.enableCaching !== false,
    strictMode: config.strictMode || false,
    timeout: config.timeout || 5000,
    autoDownload: config.autoDownload !== false,
    allowedPackages: config.allowedPackages,
    packageVersionPins: config.packageVersionPins,
    profileRootPackagePins: config.profileRootPackagePins,
    profileCacheMaxEntries: resolvePositiveInteger(
      config.profileCacheMaxEntries,
      process.env.VALIDATOR_PROFILE_CACHE_MAX_ENTRIES,
      DEFAULT_PROFILE_CACHE_MAX_ENTRIES,
    ),
    prewarmProfileSource: config.prewarmProfileSource !== false,
    preloadPackageInventory: config.preloadPackageInventory !== false,
    terminologyPackageDirectories: config.terminologyPackageDirectories ? [...config.terminologyPackageDirectories] : undefined,
    profileDatePolicy: config.profileDatePolicy,
    profileVersionAliases: config.profileVersionAliases,
    allowScopedProfileVersionAliases: config.allowScopedProfileVersionAliases === true,
    profileDependencyAliases: config.profileDependencyAliases,
    profileSupplements: config.profileSupplements,
    canonicalAliases: config.canonicalAliases,
    validationPackPolicy: config.validationPackPolicy,
    terminologyProvider: config.terminologyProvider,
    terminologyResolution: config.terminologyResolution,
    profileSource: config.profileSource,
    customRulesSource: config.customRulesSource,
    logger: config.logger,
    terminologyHttpTransport: config.terminologyHttpTransport,
    terminologyBrokerObserver: config.terminologyBrokerObserver,
    bundledProfilesPath: config.bundledProfilesPath !== undefined
      ? config.bundledProfilesPath
      : process.env.RECORDS_BUNDLED_PROFILES_PATH,
  };
}

function resolvePositiveInteger(
  configured: number | undefined,
  raw: string | undefined,
  fallback: number,
): number {
  const value = configured ?? (raw?.trim() ? Number(raw) : fallback);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

export interface ValidationContext {
  resource: unknown;
  resourceType: string;
  profileUrl?: string;
  fhirVersion: 'R4' | 'R5' | 'R6';
  strictMode: boolean;
}
