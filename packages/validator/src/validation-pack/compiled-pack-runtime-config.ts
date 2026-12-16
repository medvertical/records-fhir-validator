import type { RecordsValidatorConfig } from '../core/validator-engine-config.js';
import type { MultiAspectValidateResult } from '../core/multi-aspect-types.js';
import type {
  CompiledDependencyList,
  CompiledValidationPack,
} from './compiled-validation-pack-schema.js';
import type { ValidationPackPolicyConfig } from './validation-pack-policy.js';
import { resolveCandidateDependencyLists, type PackRoutingOptions } from './validation-pack-routing.js';

export interface BuildPackValidatorConfigOptions {
  dependencyListId?: string;
  packageViewDir?: string;
  bundledProfilesPath?: string | null;
}

/**
 * Derive single-version package pins from a dependency list without forcing a
 * single global pin when the dependency list intentionally ships multiple
 * versions of the same package (e.g. `hl7.terminology.r4` in gematik ISiK 5).
 */
export function buildDependencyListPackagePins(dependencyList: CompiledDependencyList): {
  packageVersionPins: Record<string, string>;
  profileRootPackagePins: string[];
  multiVersionPackages: string[];
} {
  const versionsById = new Map<string, Set<string>>();
  const ordered: Array<{ id: string; version: string }> = [];
  const allIdentities = [
    ...(dependencyList.rootPackage ? [dependencyList.rootPackage] : []),
    ...dependencyList.packages,
  ];
  for (const identity of allIdentities) {
    const hashIndex = identity.indexOf('#');
    if (hashIndex <= 0) continue;
    const id = identity.slice(0, hashIndex);
    const version = identity.slice(hashIndex + 1);
    let versions = versionsById.get(id);
    if (!versions) {
      versions = new Set();
      versionsById.set(id, versions);
    }
    if (!versions.has(version)) {
      versions.add(version);
      ordered.push({ id, version });
    }
  }

  const packageVersionPins: Record<string, string> = {};
  const multiVersionPackages: string[] = [];
  for (const [id, versions] of versionsById.entries()) {
    if (versions.size === 1) {
      packageVersionPins[id] = [...versions][0];
    } else {
      multiVersionPackages.push(id);
    }
  }

  const profileRootPackagePins: string[] = [];
  if (dependencyList.rootPackage) {
    const rootId = dependencyList.rootPackage.split('#', 1)[0];
    const rootVersion = dependencyList.rootPackage.slice(rootId.length + 1);
    packageVersionPins[rootId] = rootVersion;
    profileRootPackagePins.push(rootId);
  } else if (ordered.length > 0 && versionsById.get(ordered[0].id)?.size === 1) {
    profileRootPackagePins.push(ordered[0].id);
  }

  return {
    packageVersionPins,
    profileRootPackagePins: [...new Set(profileRootPackagePins)].sort(),
    multiVersionPackages: multiVersionPackages.sort(),
  };
}

export function buildValidationPackPolicyConfig(
  pack: CompiledValidationPack,
  dependencyList?: CompiledDependencyList,
): ValidationPackPolicyConfig {
  return {
    packId: pack.id,
    packVersion: pack.version,
    ...(dependencyList ? { dependencyListId: dependencyList.id } : {}),
    fhirVersion: pack.fhirVersion,
    policy: pack.policy,
    supportedProfiles: pack.supportedProfiles,
    dependencyListTransforms: dependencyList?.messageTransforms ?? [],
  };
}

/**
 * Translate a `CompiledValidationPack` (and one selected dependency list +
 * materialized CAS view) directly into a `RecordsValidatorConfig`.
 */
export function buildRecordsConfigFromPack(
  pack: CompiledValidationPack,
  options: BuildPackValidatorConfigOptions = {},
): RecordsValidatorConfig {
  const dependencyList = options.dependencyListId
    ? pack.dependencyLists.find(entry => entry.id === options.dependencyListId)
    : pack.dependencyLists[0];
  if (!dependencyList) {
    throw new Error(`Dependency list '${options.dependencyListId}' not found in pack '${pack.id}'`);
  }

  const { packageVersionPins, profileRootPackagePins } = buildDependencyListPackagePins(dependencyList);
  const viewDir = options.packageViewDir;
  const scopedProfileAliases = selectAliasesForPins(pack.profileVersionAliases, packageVersionPins);

  return {
    ...(viewDir ? { packageCachePath: viewDir, terminologyPackageDirectories: [viewDir] } : {}),
    ...(options.bundledProfilesPath !== undefined
      ? { bundledProfilesPath: options.bundledProfilesPath }
      : viewDir ? { bundledProfilesPath: null } : {}),
    autoDownload: false,
    preloadPackageInventory: false,
    prewarmProfileSource: false,
    packageVersionPins,
    profileRootPackagePins,
    ...(scopedProfileAliases.length ? {
      profileVersionAliases: scopedProfileAliases,
      allowScopedProfileVersionAliases: true,
    } : {}),
    ...(pack.profileDependencyAliases.length ? { profileDependencyAliases: pack.profileDependencyAliases } : {}),
    validationPackPolicy: buildValidationPackPolicyConfig(pack, dependencyList),
  };
}

function selectAliasesForPins(
  aliases: CompiledValidationPack['profileVersionAliases'],
  pins: Readonly<Record<string, string>>,
): CompiledValidationPack['profileVersionAliases'] {
  if (!aliases.length) return [];
  const seen = new Set<string>();
  const selected: CompiledValidationPack['profileVersionAliases'] = [];
  for (const alias of aliases) {
    const hashIdx = alias.packageId.indexOf('#');
    if (hashIdx <= 0) continue;
    const name = alias.packageId.slice(0, hashIdx);
    const version = alias.packageId.slice(hashIdx + 1);
    if (pins[name] !== version) continue;
    const dedupeKey = `${alias.fhirVersion}:${alias.requested}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    selected.push(alias);
  }
  return selected;
}

/**
 * Evaluate a resource across all candidate dependency lists with gematik RefV
 * OR semantics: if multiple dependency lists apply to the resource's business
 * date, the resource is valid if AT LEAST ONE candidate dependency list validates
 * it cleanly; otherwise the first candidate's result is returned.
 */
export async function evaluatePackWithOrSemantics(
  pack: CompiledValidationPack,
  resource: unknown,
  validateForDependencyList: (dependencyList: CompiledDependencyList) => Promise<MultiAspectValidateResult>,
  options?: PackRoutingOptions,
): Promise<{
  status: 'matched' | 'unsupported' | 'outside-validity';
  selectedDependencyListId?: string;
  attemptedDependencyListIds: string[];
  businessDate?: string | null;
  result?: MultiAspectValidateResult;
}> {
  const resolution = resolveCandidateDependencyLists(pack, resource, options);
  if (resolution.status !== 'matched' || resolution.dependencyLists.length === 0) {
    return {
      status: resolution.status,
      attemptedDependencyListIds: [],
      businessDate: resolution.businessDate,
    };
  }

  const attemptedDependencyListIds: string[] = [];
  let firstResult: { dependencyListId: string; result: MultiAspectValidateResult } | undefined;

  for (const dependencyList of resolution.dependencyLists) {
    attemptedDependencyListIds.push(dependencyList.id);
    const result = await validateForDependencyList(dependencyList);
    if (!firstResult) {
      firstResult = { dependencyListId: dependencyList.id, result };
    }
    if (result.isValid) {
      return {
        status: 'matched',
        selectedDependencyListId: dependencyList.id,
        attemptedDependencyListIds,
        businessDate: resolution.businessDate,
        result,
      };
    }
  }

  return {
    status: 'matched',
    selectedDependencyListId: firstResult?.dependencyListId,
    attemptedDependencyListIds,
    businessDate: resolution.businessDate,
    result: firstResult?.result,
  };
}
