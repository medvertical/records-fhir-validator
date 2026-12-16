import {
  assessSelectedNamedMembership,
  canAssertNamedCodeRejection,
  findImportedInventoryConcept,
  parseMixedNamedInventory,
} from './imported-terminology-inventory.js';
import { resolveCodeSystemVersion } from './terminology-config-snapshot.js';
import { type ProviderSnapshot } from './built-in-terminology-provider.js';
import {
  isExternalCodeSystem,
  type CodeBindingOutcome,
  type CodeSystem,
  type TerminologyResolutionConfig,
  type ValueSet,
} from './valueset-types.js';
import { canDelegateCodeValidation } from './valueset-delegation-policy.js';
import { hasTerminologyServer, resolveTerminologyServerForSystem } from './valueset-server-routing.js';
import { hasImportedTerminologySource } from './imported-terminology-display.js';
import { findCodeSystemConcept } from './valueset-code-system-rules.js';
import type { ValueSetCache } from './valueset-cache.js';
import type { ValueSetPackageLoader } from './valueset-package-loader.js';
import type { CodeInfo } from './valueset-display-utils.js';
import { type FhirVersion, versionedExpansionCacheKey } from './valueset-expansion-cache-key.js';
import { versionedCacheKey } from './valueset-package-utils.js';
import { codeSystemCanonicalsEquivalent } from './code-system-canonical-aliases.js';
import { conceptFilterMembership, hasUnknownTerminologyModifiers } from './valueset-concept-filter-membership.js';

export async function resolveDisplayDefinitions(
  codeInfo: CodeInfo,
  valueSetUrl: string,
  context: {
    fhirVersion?: FhirVersion;
    cache: ValueSetCache;
    packageLoader: ValueSetPackageLoader;
    defaultCodeSystemVersions?: Record<string, string>;
    resolveMembership?: (version?: string) => Promise<CodeBindingOutcome>;
  },
): Promise<Array<{ codeSystem: CodeSystem | null; provider?: ProviderSnapshot; version?: string; membership?: CodeBindingOutcome; codeRejected?: boolean }>> {
  if (!codeInfo.system) return [];
  const system = codeInfo.system;
  const fhirVersion = context.fhirVersion ?? context.cache.sourceContexts.context()?.fhirVersion;
  return context.cache.sourceContexts.run(fhirVersion, async () => {
    const valueSetCacheKey = versionedExpansionCacheKey(valueSetUrl, fhirVersion);
    const valueSet = context.cache.getValueSetFile(valueSetCacheKey)
      ?? context.cache.getValueSetFile(valueSetUrl)
      ?? context.cache.getValueSetFile(valueSetUrl.split('|')[0]);
    const systemIncludes = valueSet?.compose?.include?.filter(entry => codeSystemCanonicalsEquivalent(entry.system, system)) ?? [];
    const includes = systemIncludes.filter(entry => !entry.concept?.length || entry.concept.some(concept => concept.code === codeInfo.code));
    if (!codeInfo.version && systemIncludes.length > 0 && includes.length === 0) return [];
    const includeVersion = (entry: { system?: string; version?: string }) => {
      const version = entry.version ?? entry.system?.split('|')[1];
      return version === '*' ? undefined : version;
    };
    const defaultVersion = resolveCodeSystemVersion(context, system);
    const versions = codeInfo.version !== undefined ? [codeInfo.version]
      : [...new Set(includes.length > 0 ? includes.map(entry =>
        entry.version === '*' || entry.system?.split('|')[1] === '*' ? undefined : includeVersion(entry) ?? defaultVersion)
        : [defaultVersion])];
    return Promise.all(versions.map(async version => {
      const independent = !codeInfo.version && versions.length === 1
        && hasSingleDisplaySelection(valueSet, valueSetUrl, system, includes);
      const constrained = !codeInfo.version && includes.some(entry => includeVersion(entry) === version
        && (entry.filter?.length || entry.valueSet?.length));
      const key = versionedCacheKey(system, version, fhirVersion);
      const cached = [context.cache.getCodeSystem(key), context.cache.getCodeSystemFile(key),
        ...(version ? [context.cache.getCodeSystem(`${system}|${version}`), context.cache.getCodeSystemFile(`${system}|${version}`)] : []),
        context.cache.getCodeSystem(system), context.cache.getCodeSystemFile(system)]
        .find(candidate => candidate && (!version || candidate.version === version));
      const selected = context.packageLoader.loadLocalTerminologyAuthority
        ? await context.packageLoader.loadLocalTerminologyAuthority(system, fhirVersion, version, valueSet ?? undefined) : undefined;
      const provider = selected?.kind === 'provider' ? context.packageLoader.providerSnapshotForContext(selected, fhirVersion) : null;
      if (provider) return { codeSystem: null, provider, version,
        membership: constrained && !independent ? await context.resolveMembership?.(undefined) ?? 'unverified' : undefined };
      const loaded = selected === undefined ? cached ?? (context.packageLoader.loadCodeSystemForValueSet
        ? await context.packageLoader.loadCodeSystemForValueSet(valueSet ?? undefined, system, fhirVersion, version)
        : await context.packageLoader.loadCodeSystem(system,
          fhirVersion === 'R4' ? '4' : fhirVersion === 'R5' ? '5' : fhirVersion === 'R6' ? '6' : undefined, version))
        : selected?.kind === 'code-system' ? selected.codeSystem : null;
      const codeSystem = loaded && (!version || loaded.version === version) ? loaded : null;
      const selectedVersion = version ?? codeSystem?.version;
      const ownConcept = codeSystem && (!system.split('|')[1] || system.split('|')[1] === codeSystem.version)
        && conceptFilterMembership(codeSystem, codeInfo.code,
          { property: 'concept', op: '=', value: codeInfo.code }) === true;
      const membership = constrained && !(independent && ownConcept) ? selectedVersion
        ? await context.resolveMembership?.(selectedVersion) ?? 'unverified' : 'unverified' : undefined;
      return { codeSystem, version, membership, codeRejected: Boolean(codeSystem && importedNamedCodeRejected(
        codeSystem, codeInfo.code, system, version, fhirVersion, context.cache, selected?.kind === 'code-system',
      )) };
    }));
  });
}

function hasSingleDisplaySelection(valueSet: ValueSet | null | undefined, reference: string, system: string,
  includes: NonNullable<NonNullable<ValueSet['compose']>['include']>): boolean {
  const codingParts = system.split('|');
  if (codingParts.length > 2 || (codingParts.length === 2 && !codingParts[1])) return false;
  const parts = reference.split('|');
  const [canonical, version] = parts;
  if (parts.length > 2 || (parts.length === 2 && !version) || !valueSet || valueSet.url !== canonical || (version && valueSet.version !== version)
    || !includes.length || hasUnknownTerminologyModifiers(valueSet)
    || hasUnknownTerminologyModifiers(valueSet.compose)) return false;
  for (const entry of valueSet.compose?.include ?? []) {
    if (entry.system && !codeSystemCanonicalsEquivalent(entry.system, system)) continue;
    if (hasUnknownTerminologyModifiers(entry)
      || (entry.valueSet !== undefined && (!Array.isArray(entry.valueSet) || entry.valueSet.length > 0))
      || (entry.version !== undefined && (typeof entry.version !== 'string' || !entry.version.trim()))) return false;
    if (entry.version === '*' || entry.system?.split('|')[1] === '*') return false;
    const systemParts = entry.system?.split('|');
    if (systemParts && (systemParts.length > 2 || (systemParts.length === 2 && !systemParts[1]))) return false;
    const piped = systemParts?.[1];
    if (piped && entry.version && piped !== entry.version) return false;
  }
  return true;
}

export function findDisplayConcept(codeSystem: CodeSystem, code: string) {
  const imported = findImportedInventoryConcept(codeSystem, code);
  return imported === undefined ? findCodeSystemConcept(codeSystem.concept, code) : imported;
}

function importedNamedCodeRejected(codeSystem: CodeSystem, code: string, system: string,
  requestedVersion: string | undefined, fhirVersion: FhirVersion | undefined, cache: ValueSetCache,
  selectedByLoader: boolean): boolean {
  return cache.sourceContexts.run(fhirVersion, () => {
    const family = cache.sourceContexts.context()?.fhirVersion;
    if (family !== 'R4' && family !== 'R5' && family !== 'R6') return false;
    const inventory = parseMixedNamedInventory(codeSystem);
    if (inventory.kind !== 'named-inventory') return false;
    const membership = assessSelectedNamedMembership(inventory.definition, {
      sourceScopeKey: cache.sourceContexts.key(''), fhirFamily: family,
      selectedCanonical: codeSystem.url, selectedBusinessVersion: codeSystem.version ?? '',
      requestedCanonical: system, requestedBusinessVersion: requestedVersion,
      defaultSelection: selectedByLoader ? 'selected-by-existing-loader' : 'not-established',
    }, code);
    // A label cannot be evaluated for a named code this exact inventory has already rejected.
    return canAssertNamedCodeRejection(membership, code);
  });
}

export function canDelegateExternalDisplay(
  codeSystem: CodeSystem,
  version: string | undefined,
  context: { resolutionConfig?: TerminologyResolutionConfig; fhirVersion?: FhirVersion },
): boolean {
  const config = context.resolutionConfig;
  if (!config || !isExternalCodeSystem(codeSystem.url) || hasImportedTerminologySource(codeSystem)) return false;
  if (!canDelegateCodeValidation(config)) return false;
  const override = resolveTerminologyServerForSystem(config, codeSystem.url, version, context.fhirVersion);
  return hasTerminologyServer(config, override, context.fhirVersion);
}
