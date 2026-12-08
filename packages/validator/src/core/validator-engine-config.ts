import { expandHomePath } from './validator-runtime-settings.js';
import type { ProfileDatePolicy } from '../validators/profile-date-policy.js';
import type { ProfileVersionAlias } from './profile-version-aliases.js';
import type { PackageDependencyAlias } from '../package/package-dependency-aliases.js';
import type { ProfileSupplement } from './profile-supplement.js';
import type { ValidationCanonicalAliases } from './validation-canonical-alias-context.js';
import type { ValidationPackPolicyConfig } from '../validation-pack/validation-pack-policy.js';
import type { TerminologyProvider, TerminologyResolutionWithProviderConfig } from '../terminology/terminology-provider.js';
import type { ValidatorInstanceDiOptions } from './validator-instance-di.js';
export {
  createValidatorInstanceDiContext,
  runWithValidatorInstanceDi,
  type ValidatorInstanceDiContext,
} from './validator-instance-di.js';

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
