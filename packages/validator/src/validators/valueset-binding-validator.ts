import type { ValidationIssue, ValidationSeverity } from '@records-fhir/validation-types';
import type { Binding } from '../core/structure-definition-types.js';
import { createBindingUnverified, createBindingViolation, createValidationIssue, createValueSetUnavailable } from '../issues/index.js';
import type { UnverifiedBindingDiagnostic } from '../issues/issue-factory.js';
import { logger } from '../logger.js';
import { validationFailureMetadata } from '../utils/sensitive-logging-metadata.js';
import { assessProviderDisplay, type ProviderSnapshot } from './built-in-terminology-provider.js';
import { buildBindingEvidenceIssueDetails, codeSystemCanonicalsEquivalent, recordBindingResolutionAsEvidence, type BindingResolutionEvidence } from './code-system-validation-evidence.js';
import { assessSelectedNamedMembership, canAssertNamedCodeRejection, findImportedInventoryConcept, parseMixedNamedInventory } from './imported-terminology-inventory.js';
import { assessLocalDisplay, assessTerminologyLabels, buildDisplayMismatchFixHint, displayUnverifiedIssue, displayUnverifiedMessage, hasImportedTerminologySource, matchesValueSetExpansionDisplay, resourceTypeFromElementPath, validateContainedValueSetMembership, type BindingStrength, type CodeInfo } from './terminology-api-cache.js';
import { resolveCodeSystemVersion } from './terminology-api-client-runtime.js';
import { fhirVersionToPackageMajor, findCodeSystemConcept, isAssertableCodeSystem } from './terminology-api-client.js';
import { versionedExpansionCacheKey, type FhirVersion } from './terminology-server-capabilities-probe.js';
import { canDelegateCodeValidation, hasTerminologyServer, resolveTerminologyServerForSystem } from './terminology-valueset-validate-code-request.js';
import type { ValueSetCache } from './valueset-cache.js';
import { findConceptInCodeSystem, isConceptInactive } from './valueset-package-expansion.js';
import type { ValueSetPackageLoader } from './valueset-package-loader.js';
import { conceptFilterMembership, hasUnknownTerminologyModifiers } from './valueset-package-search.js';
import { validateCodeSystemVersions } from './valueset-terminology-server-validation.js';
import { isExternalCodeSystem, versionedCacheKey, type CodeBindingOutcome, type CodeSystem, type TerminologyResolutionConfig, type ValueSet } from './valueset-types.js';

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

/** A ValueSet can name an alternative display in its own binding context, without owning CodeSystem membership. */
export async function matchesBoundValueSetDisplay(input: {
  codeInfo: CodeInfo;
  reference: string;
  requestedVersion?: string;
  displayLanguage?: string;
  fhirVersion?: FhirVersion;
  loader: Pick<ValueSetPackageLoader, 'loadValueSetResource'>;
  resolveMembership?: (version?: string) => Promise<CodeBindingOutcome>;
  selectedValueSet?: ValueSet;
}): Promise<boolean> {
  const { codeInfo, reference, loader, fhirVersion, requestedVersion, displayLanguage, selectedValueSet } = input;
  if (!codeInfo.system || !codeInfo.display || (!selectedValueSet && !input.resolveMembership)) return false;
  let selected: ValueSet | null = selectedValueSet ?? null;
  if (!selected) {
    try { selected = await loader.loadValueSetResource(reference, fhirVersion); }
    catch { return false; }
  }
  const [canonical, version] = reference.split('|');
  if (!selected) return false;
  if (!selectedValueSet && (selected.url !== canonical || (version && selected.version !== version))) return false;
  if (matchesValueSetExpansionDisplay(selected, codeInfo, displayLanguage)) {
    if (selectedValueSet) return true;
    return (await input.resolveMembership?.(requestedVersion)) === 'valid';
  }
  if (hasUnknownTerminologyModifiers(selected) || !selected.compose || hasUnknownTerminologyModifiers(selected.compose)
    || selected.compose.exclude?.length) return false;
  if (!Array.isArray(selected.compose.include)) return false;
  for (const entry of selected.compose.include) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)
      || (entry.system !== undefined && typeof entry.system !== 'string')
      || (entry.version !== undefined && typeof entry.version !== 'string')) continue;
    const [system, pipedVersion] = (entry.system ?? '').split('|');
    const edition = entry.version ?? pipedVersion;
    if (!codeSystemCanonicalsEquivalent(system, codeInfo.system) || entry.filter?.length || entry.valueSet?.length
      || (pipedVersion && entry.version && pipedVersion !== entry.version)
      || edition === '*' || (requestedVersion !== undefined && edition !== requestedVersion)
      || hasUnknownTerminologyModifiers(entry)) continue;
    const concept = Array.isArray(entry.concept) ? entry.concept.find(candidate => candidate && candidate.code === codeInfo.code) : undefined;
    if (!concept || hasUnknownTerminologyModifiers(concept)) continue;
    const labels = [
      ...(typeof concept.display === 'string' && concept.display ? [{ value: concept.display, language: selected.language }] : []),
      ...(Array.isArray(concept.designation) ? concept.designation : []).flatMap(label =>
        label && typeof label.value === 'string' && label.value && !hasUnknownTerminologyModifiers(label)
          ? [{ value: label.value, language: typeof label.language === 'string' ? label.language : selected.language }] : []),
    ];
    if (assessTerminologyLabels(codeInfo, labels, codeInfo.display, displayLanguage, concept.display).outcome !== 'accepted') continue;
    if (input.resolveMembership && await input.resolveMembership(edition ?? requestedVersion) === 'valid') return true;
  }
  return false;
}

type DisplayContext = Parameters<typeof validateDisplayMatchesCodeSystem>[4];

export async function validateDisplaysForCodeInfos(
  rawCode: unknown,
  codeInfos: CodeInfo[],
  valueSetUrl: string,
  elementPath: string,
  context: Omit<DisplayContext, 'resolveMembership'> & {
    resolveMembership: (codeInfo: CodeInfo, version?: string) => Promise<CodeBindingOutcome>;
  },
): Promise<ValidationIssue[]> {
  const issues: ValidationIssue[] = [];
  for (const codeInfo of codeInfos) {
    const issue = await validateDisplayMatchesCodeSystem(rawCode, codeInfo, valueSetUrl, elementPath, {
      ...context, resolveMembership: version => context.resolveMembership(codeInfo, version),
    });
    if (issue) issues.push(issue);
  }
  return issues;
}

export async function validateDisplayMatchesCodeSystem(
  rawCode: unknown,
  codeInfo: CodeInfo,
  valueSetUrl: string,
  elementPath: string,
  context: {
    bindingStrength?: BindingStrength;
    profileUrl?: string;
    displayLanguage?: string;
    defaultCodeSystemVersions?: Record<string, string>;
    resolutionConfig?: TerminologyResolutionConfig;
    resolveMembership?: (version?: string) => Promise<CodeBindingOutcome>;
    fhirVersion?: FhirVersion;
    cache: ValueSetCache;
    packageLoader: ValueSetPackageLoader;
    containedValueSet?: ValueSet;
  },
): Promise<ValidationIssue | null> {
  if (!codeInfo.system || !codeInfo.display) return null;
  const actualDisplay = codeInfo.display;

  const definitions = await resolveDisplayDefinitions(codeInfo, valueSetUrl, context);
  const assessments = definitions.flatMap(({ codeSystem, provider, membership, codeRejected, version }) => {
    if (codeRejected) return [];
    if (provider) return membership === 'invalid' ? [] : [membership !== 'unverified'
      ? assessProviderDisplay(provider, codeInfo.code, actualDisplay, context.displayLanguage)
      : { outcome: 'unverified' as const, displays: [] }];
    const concept = codeSystem && isAssertableCodeSystem(codeSystem)
      ? findDisplayConcept(codeSystem, codeInfo.code) : null;
    if (membership === 'invalid' || (codeSystem?.content === 'complete' && !concept)) return [];
    const assessment = concept && codeSystem && membership !== 'unverified'
      ? assessLocalDisplay(codeSystem, concept, actualDisplay, context.displayLanguage)
      : { outcome: 'unverified' as const, displays: [] };
    if (assessment.outcome === 'mismatch' && codeSystem && canDelegateExternalDisplay(codeSystem, version, context)) {
      return [{ outcome: 'unverified' as const, displays: [] }];
    }
    return [assessment];
  });
  if (definitions.length > 0 && assessments.length === 0) return null;
  if (assessments.some(assessment => assessment.outcome === 'accepted')) return null;
  if (context.containedValueSet && matchesValueSetExpansionDisplay(context.containedValueSet, codeInfo, context.displayLanguage)) {
    return null;
  }
  if (assessments.every(assessment => assessment.outcome === 'unverified')
    && await matchesBoundValueSetDisplay({ codeInfo, reference: valueSetUrl,
      requestedVersion: codeInfo.version ?? resolveCodeSystemVersion(context, codeInfo.system),
      displayLanguage: context.displayLanguage, fhirVersion: context.fhirVersion,
      loader: context.packageLoader, resolveMembership: context.resolveMembership,
      selectedValueSet: context.containedValueSet })) return null;
  const displayPath = resolveDisplayPath(rawCode, elementPath, codeInfo);
  if (assessments.length === 0 || assessments.some(assessment => assessment.outcome === 'unverified')) {
    return displayUnverifiedIssue(codeInfo, displayPath, displayUnverifiedMessage(codeInfo, context.displayLanguage),
      assessments.some(assessment => 'defaultMatch' in assessment && assessment.defaultMatch) ? 'information' : 'warning',
      context.displayLanguage, context.profileUrl, { valueSet: valueSetUrl, bindingStrength: context.bindingStrength,
        localDisplayAuthority: definitions.some(candidate => Boolean(candidate.provider)
          || (Boolean(candidate.codeSystem) && isAssertableCodeSystem(candidate.codeSystem!)
            && !canDelegateExternalDisplay(candidate.codeSystem!, candidate.version, context))),
        requestedCodeSystemVersions: definitions.map(candidate => candidate.version ?? null) });
  }
  const expectedDisplay = assessments.flatMap(assessment => assessment.displays)[0];
  if (!expectedDisplay) return null;
  return createValidationIssue({
    code: 'terminology-display-mismatch',
    path: displayPath,
    resourceType: resourceTypeFromElementPath(elementPath),
    profile: context.profileUrl,
    customMessage:
      (assessments.some(assessment => 'inactiveMatch' in assessment && assessment.inactiveMatch)
        ? `Inactive Display Name '${actualDisplay}' for ${codeInfo.system}#${codeInfo.code}. `
        : `Wrong Display Name '${actualDisplay}' for ${codeInfo.system}#${codeInfo.code}. `) +
      `Valid display is '${expectedDisplay}'`,
    // The display is held to the code system, not to the binding: the
    // reference validator reports a wrong display as an error at any strength.
    severityOverride: 'error',
    aspectOverride: 'terminology',
    details: {
      code: codeInfo.code,
      system: codeInfo.system,
      display: actualDisplay,
      expectedDisplay,
      valueSet: valueSetUrl,
      ...(context.bindingStrength ? { bindingStrength: context.bindingStrength } : {}),
      fixHint: buildDisplayMismatchFixHint(codeInfo, expectedDisplay),
    },
  });
}

function resolveDisplayPath(rawCode: unknown, elementPath: string, codeInfo: CodeInfo): string {
  const code = rawCode !== null && typeof rawCode === 'object' && !Array.isArray(rawCode)
    ? rawCode as Record<string, unknown>
    : undefined;
  if (Array.isArray(code?.coding)) {
    return `${elementPath}.coding[${codeInfo.codingIndex ?? 0}].display`;
  }
  return `${elementPath}.display`;
}

/**
 * A CodeableConcept that carries no code at all against its binding: only
 * text, or codings with nothing but a display. The reference validator asks
 * for a code from an extensible value set here, and says of every coding
 * without a system that it cannot be validated, as warnings.
 */
export function bindingWithoutCodeIssues(
  value: unknown,
  binding: Binding,
  elementPath: string,
  valueSetUrl: string,
  profileUrl: string | undefined,
): ValidationIssue[] {
  if (!isCodeableConceptWithoutCode(value)) return [];
  const codings = Array.isArray(value.coding) ? value.coding : [];
  return [
    ...codings.flatMap((coding, index) => (isRecord(coding) && coding.system === undefined
      ? [createValidationIssue({
        code: 'terminology-coding-missing-system',
        path: `${elementPath}.coding[${index}]`,
        resourceType: resourceTypeFromElementPath(elementPath),
        profile: profileUrl,
        severityOverride: 'warning',
        customMessage:
          'Coding has no system. A code with no system has no defined meaning, and it cannot be validated. A system should be provided',
      })]
      : [])),
    ...(binding.strength === 'extensible'
      ? [createValidationIssue({
        code: 'terminology-binding-extensible-no-code',
        path: elementPath,
        resourceType: resourceTypeFromElementPath(elementPath),
        profile: profileUrl,
        messageParams: { valueSet: valueSetUrl },
      })]
      : []),
  ];
}

function isCodeableConceptWithoutCode(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  if (Object.keys(value).length === 0) return false;
  if ('system' in value || 'code' in value) return false;
  return !Array.isArray(value.coding)
    || !value.coding.some(coding => isRecord(coding) && typeof coding.code === 'string');
}

export async function inactiveExcludedBindingIssue(
  packageLoader: ValueSetPackageLoader,
  code: string,
  system: string | undefined,
  valueSetUrl: string,
  elementPath: string,
  codedDatatypeRequiresSystem: boolean,
  fhirVersion?: FhirVersion,
  profileUrl?: string,
): Promise<ValidationIssue[]> {
  let resolvedSystem = system;
  if (!resolvedSystem) {
    const systems = await packageLoader.getComposeSystems?.(valueSetUrl, fhirVersion);
    if (systems?.length !== 1) return [];
    resolvedSystem = systems[0];
  }
  if (!await valueSetExcludesInactive(packageLoader, valueSetUrl, fhirVersion, new Set())) return [];
  const cs = await packageLoader.loadCodeSystem(resolvedSystem, fhirVersionToPackageMajor(fhirVersion));
  const concept = cs ? findConceptInCodeSystem(cs.concept, code) : null;
  if (!concept || !isConceptInactive(concept, cs ?? undefined)) return [];
  return [createValidationIssue({
    code: 'terminology-code-inactive',
    severityOverride: 'error',
    path: codedDatatypeRequiresSystem ? `${elementPath}.code` : elementPath,
    resourceType: resourceTypeFromElementPath(elementPath),
    profile: profileUrl,
    customMessage: `The concept '${code}' is valid but is not active`,
  })];
}

async function valueSetExcludesInactive(
  packageLoader: ValueSetPackageLoader,
  valueSetUrl: string,
  fhirVersion: FhirVersion | undefined,
  visited: Set<string>,
): Promise<boolean> {
  if (visited.has(valueSetUrl) || visited.size >= 20) return false;
  visited.add(valueSetUrl);
  const vs = await packageLoader.loadValueSetResource(valueSetUrl, fhirVersion);
  if (!vs?.compose) return false;
  if (vs.compose.inactive === false) return true;
  const includes = vs.compose.include ?? [];
  if (!includes.length) return false;
  for (const include of includes) {
    const nestedUrls = include.valueSet ?? [];
    if (!nestedUrls.length) return false;
    let nestedExcludes = false;
    for (const nestedUrl of nestedUrls) {
      if (await valueSetExcludesInactive(packageLoader, nestedUrl, fhirVersion, visited)) {
        nestedExcludes = true;
        break;
      }
    }
    if (!nestedExcludes) return false;
  }
  return true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

type CodingLike = {
  code?: unknown;
  system?: unknown;
  version?: unknown;
  display?: unknown;
};

type CodeValueLike = {
  code?: unknown;
  system?: unknown;
  version?: unknown;
  display?: unknown;
  coding?: unknown;
};

export function extractCodeInfo(code: unknown): CodeInfo | null {
  return extractCodeInfos(code)[0] ?? null;
}

export function extractCodeInfos(code: unknown): CodeInfo[] {
  if (!code) return [];

  if (typeof code === 'string') {
    if (code.length === 0) return [];
    return [{ code }];
  }

  const codeValue = code as CodeValueLike;
  if (typeof codeValue.code === 'string') {
    if (codeValue.code.length === 0) return [];
    return [{
      code: codeValue.code,
      system: typeof codeValue.system === 'string' ? codeValue.system : undefined,
      version: typeof codeValue.version === 'string' ? codeValue.version : undefined,
      display: typeof codeValue.display === 'string' ? codeValue.display : undefined,
    }];
  }

  if (Array.isArray(codeValue.coding) && codeValue.coding.length > 0) {
    return codeValue.coding
      .map((coding: unknown, index: number): CodeInfo | null => {
        if (!coding || typeof coding !== 'object' || Array.isArray(coding)) return null;
        const entry = coding as CodingLike;
        if (typeof entry.code !== 'string' || entry.code.length === 0) return null;
        return {
          code: entry.code,
          system: typeof entry.system === 'string' ? entry.system : undefined,
          version: typeof entry.version === 'string' ? entry.version : undefined,
          display: typeof entry.display === 'string' ? entry.display : undefined,
          codingIndex: index,
        };
      })
      .filter((coding): coding is CodeInfo => coding !== null);
  }

  return [];
}

/**
 * Whether a Coding without a system satisfies its binding, decided as the
 * reference validator does. A lone Coding is held against its binding only
 * when both system and code are there; without a system its membership is
 * unverified. Inside a CodeableConcept it
 * is in no value set, except one made of a single include listing its codes,
 * which takes a listed code at face value.
 */
export async function systemlessCodingSatisfiesBinding(
  loader: Pick<ValueSetPackageLoader, 'loadValueSetResource'>,
  rawCode: unknown,
  code: string,
  valueSetUrl: string,
  fhirVersion?: FhirVersion,
): Promise<boolean | undefined> {
  if (!Array.isArray((rawCode as { coding?: unknown }).coding)) return undefined;
  try {
    const valueSet = await loader.loadValueSetResource(valueSetUrl, fhirVersion);
    // An expansion holds system and code pairs, never a bare code.
    if (!valueSet) return undefined;
    if (valueSet.expansion) return false;
    const [include, ...otherIncludes] = valueSet.compose?.include ?? [];
    if (!include?.system || include.valueSet?.length || otherIncludes.length > 0) return false;
    if (!include.concept?.some(concept => concept.code === code)) return false;
    const excludes = valueSet.compose?.exclude ?? [];
    return !(excludes.length === 1 && excludes[0].concept?.some(concept => concept.code === code));
  } catch {
    return undefined;
  }
}

export type ValidateBindingOptions = {
  valueSetUrl?: string;
  profileUrl?: string;
  fhirVersion?: FhirVersion;
  unverifiedSeverity?: ValidationSeverity;
  displayLanguage?: string;
  isAdditionalBinding?: boolean;
  containedValueSet?: ValueSet;
};

/**
 * Collaborators the binding-validation flow needs from ValueSetValidator,
 * passed explicitly so this module stays free of the validator's other state.
 */
export interface BindingValidationDeps {
  resolutionConfig: TerminologyResolutionConfig;
  cache: ValueSetCache;
  packageLoader: ValueSetPackageLoader;
  resolveCodeBindingForBinding(
    code: string,
    system: string | undefined,
    valueSetUrl: string,
    bindingStrength: BindingStrength,
    fhirVersion?: FhirVersion,
    elementPath?: string,
    codeSystemVersion?: string,
  ): Promise<CodeBindingOutcome>;
  isValueSetAvailable(valueSetUrl: string, fhirVersion?: FhirVersion): Promise<boolean>;
  /** Why the resolver left this binding unverified, when it recorded that. */
  getUnverifiedBindingDiagnostic?(
    code: string,
    system: string | undefined,
    valueSetUrl: string,
    fhirVersion?: FhirVersion,
    codeSystemVersion?: string,
  ): UnverifiedBindingDiagnostic | undefined;
  /** Non-clinical evidence recorded for this binding evaluation, including passing checks. */
  getBindingResolutionEvidence?(
    code: string,
    system: string | undefined,
    valueSetUrl: string,
    fhirVersion?: FhirVersion,
    codeSystemVersion?: string,
  ): BindingResolutionEvidence | undefined;
}

/**
 * Validate a coded element against its binding.
 */
export async function validateBinding(
  deps: BindingValidationDeps,
  code: unknown,
  binding: Binding | undefined,
  elementPath: string,
  options?: ValidateBindingOptions,
): Promise<ValidationIssue[]> {
  const issues: ValidationIssue[] = [];

  if (!binding || !binding.valueSet) {
    return issues;
  }

  if (binding.strength === 'example') {
    return issues;
  }

  try {
    const valueSetUrl = options?.valueSetUrl || binding.valueSet;
    issues.push(...await reportUnresolvedPinnedVersion(deps, valueSetUrl, elementPath, options));
    const codeInfos = extractCodeInfos(code);
    if (codeInfos.length === 0) {
      if (!valueSetUrl) return issues;
      issues.push(...bindingWithoutCodeIssues(code, binding, elementPath, valueSetUrl, options?.profileUrl));

      const strictRequired = deps.resolutionConfig.strictUnverifiedRequiredBindings
        && binding.strength === 'required';
      const shouldReport = deps.resolutionConfig.reportUnverifiedBindings || strictRequired;
      if (
        shouldReport
        && !options?.containedValueSet
        && !await deps.isValueSetAvailable(valueSetUrl, options?.fhirVersion)
      ) {
        issues.push(createValueSetUnavailable({
          strength: binding.strength as 'required' | 'extensible' | 'preferred',
          valueSet: valueSetUrl,
          path: elementPath,
          resourceType: resourceTypeFromElementPath(elementPath),
          profile: options?.profileUrl,
          severityOverride: options?.unverifiedSeverity ?? (strictRequired ? 'warning' : undefined),
        }));
      }
      return issues;
    }

    issues.push(...await validateExtractedCodeBindings(
      deps,
      code,
      codeInfos,
      binding,
      elementPath,
      options,
    ));

  } catch (error: unknown) {
    logger.warn(
      '[ValueSetValidator] Binding validation failed, treating as unverified',
      validationFailureMetadata(error),
    );
    const codeInfo = extractCodeInfo(code);
    const strictRequired = deps.resolutionConfig.strictUnverifiedRequiredBindings
      && binding.strength === 'required';
    if (
      codeInfo
      && (deps.resolutionConfig.reportUnverifiedBindings || strictRequired)
    ) {
      issues.push(createBindingUnverified({
        strength: binding.strength as 'required' | 'extensible' | 'preferred',
        code: codeInfo.code,
        system: codeInfo.system,
        valueSet: binding.valueSet,
        path: elementPath,
        resourceType: resourceTypeFromElementPath(elementPath),
        profile: options?.profileUrl,
        severityOverride: options?.unverifiedSeverity ?? (strictRequired ? 'warning' : undefined),
      }));
    }
  }

  return issues;
}

async function validateExtractedCodeBindings(
  deps: BindingValidationDeps,
  rawCode: unknown,
  codeInfos: CodeInfo[],
  binding: Binding,
  elementPath: string,
  options?: ValidateBindingOptions,
): Promise<ValidationIssue[]> {
  const issues: ValidationIssue[] = [];
  const valueSetUrl = options?.valueSetUrl || binding.valueSet;
  if (!valueSetUrl) return issues;

  const validCodeInfos: CodeInfo[] = [];
  const unverifiedCodeInfos: CodeInfo[] = [];
  const evidenceByCodeInfo = new Map<CodeInfo, BindingResolutionEvidence>();
  const firstCodeInfo = codeInfos[0];
  const codedDatatypeRequiresSystem =
    rawCode !== null && typeof rawCode === 'object' && !Array.isArray(rawCode);

  for (const codeInfo of codeInfos) {
    if (options?.containedValueSet) {
      const containedOutcome = validateContainedValueSetMembership(
        options.containedValueSet, codeInfo, !codedDatatypeRequiresSystem,
      );
      if (containedOutcome === 'valid') validCodeInfos.push(codeInfo);
      else if (containedOutcome === 'unverified') { validCodeInfos.push(codeInfo); unverifiedCodeInfos.push(codeInfo); }
      continue;
    }
    // A code primitive inherits the CodeSystem from its binding; a Coding does
    // not, and its bare code text occurring in the expansion proves nothing.
    if (codedDatatypeRequiresSystem && !codeInfo.system) {
      const membership = await systemlessCodingSatisfiesBinding(
        deps.packageLoader, rawCode, codeInfo.code, valueSetUrl, options?.fhirVersion,
      );
      if (membership !== false) validCodeInfos.push(codeInfo);
      if (membership === undefined) unverifiedCodeInfos.push(codeInfo);
      continue;
    }
    const outcome = await deps.resolveCodeBindingForBinding(
      codeInfo.code, codeInfo.system, valueSetUrl, binding.strength as BindingStrength,
      options?.fhirVersion, elementPath, codeInfo.version,
    );
    const resolutionEvidence = deps.getBindingResolutionEvidence?.(
      codeInfo.code, codeInfo.system, valueSetUrl, options?.fhirVersion, codeInfo.version,
    );
    if (resolutionEvidence) {
      evidenceByCodeInfo.set(codeInfo, resolutionEvidence);
      recordBindingResolutionAsEvidence({
        path: elementPath,
        bindingStrength: binding.strength as BindingStrength,
        outcome,
        valueSetUrl,
        codeSystemUrl: codeInfo.system,
        requestedCodeSystemVersion: codeInfo.version,
        resolution: resolutionEvidence,
      });
    }

    if (outcome === 'valid') {
      validCodeInfos.push(codeInfo);
    } else if (outcome === 'unverified') {
      // Fail open (count as valid for the violation decision below) but
      // keep a record so the skip can be surfaced as informational.
      validCodeInfos.push(codeInfo);
      unverifiedCodeInfos.push(codeInfo);
    }
  }

  issues.push(...await validateCodeSystemVersions(
    deps.packageLoader, rawCode, codeInfos, binding.strength as BindingStrength, valueSetUrl, elementPath,
    { ...options, evidencedVersions: extractEvidencedVersions(evidenceByCodeInfo) },
  ));

  const strictRequired = deps.resolutionConfig.strictUnverifiedRequiredBindings;
  if (
    (deps.resolutionConfig.reportUnverifiedBindings || strictRequired)
    && binding.strength !== 'example'
  ) {
    // Strict policy raises only unverifiable *required* bindings to warning;
    // extensible/preferred stay informational (gap P-3 step c).
    const severityOverride = options?.unverifiedSeverity
      ?? (strictRequired && binding.strength === 'required' ? 'warning' as const : undefined);
    for (const codeInfo of unverifiedCodeInfos) {
      issues.push(createBindingUnverified({
        strength: binding.strength as 'required' | 'extensible' | 'preferred',
        code: codeInfo.code, system: codeInfo.system, valueSet: valueSetUrl, path: elementPath,
        resourceType: resourceTypeFromElementPath(elementPath), profile: options?.profileUrl, severityOverride,
        diagnostic: deps.getUnverifiedBindingDiagnostic?.(
          codeInfo.code, codeInfo.system, valueSetUrl, options?.fhirVersion, codeInfo.version,
        ),
        bindingEvidenceDetails: buildBindingEvidenceIssueDetails(evidenceByCodeInfo.get(codeInfo)),
      }));
    }
  }

  issues.push(...await validateDisplaysForCodeInfos(
    rawCode, validCodeInfos, valueSetUrl, elementPath, {
      bindingStrength: binding.strength as BindingStrength | undefined,
      profileUrl: options?.profileUrl, fhirVersion: options?.fhirVersion, displayLanguage: options?.displayLanguage,
      resolveMembership: (codeInfo, version) => deps.resolveCodeBindingForBinding(codeInfo.code, codeInfo.system,
        valueSetUrl, binding.strength as BindingStrength, options?.fhirVersion, elementPath, version),
      cache: deps.cache, packageLoader: deps.packageLoader,
      containedValueSet: options?.containedValueSet,
      defaultCodeSystemVersions: deps.resolutionConfig.defaultCodeSystemVersions,
      resolutionConfig: deps.resolutionConfig,
    },
  ));

  if (validCodeInfos.length === 0 && firstCodeInfo
    && (binding.strength === 'required' || binding.strength === 'extensible' || binding.strength === 'preferred')) {
    if (binding.strength === 'required') {
      issues.push(...await inactiveExcludedBindingIssue(
        deps.packageLoader, firstCodeInfo.code, firstCodeInfo.system, valueSetUrl,
        elementPath, codedDatatypeRequiresSystem, options?.fhirVersion, options?.profileUrl,
      ));
    }
    issues.push(createBindingViolation({
      strength: binding.strength as 'required' | 'extensible' | 'preferred' | 'example',
      code: firstCodeInfo.code, system: firstCodeInfo.system,
      missingCodingSystem: codedDatatypeRequiresSystem && codeInfos.every(info => !info.system),
      valueSet: valueSetUrl, path: elementPath, resourceType: resourceTypeFromElementPath(elementPath),
      profile: options?.profileUrl,
      bindingEvidenceDetails: buildBindingEvidenceIssueDetails(evidenceByCodeInfo.get(firstCodeInfo)),
    }));
  }

  return issues;
}

/** Profile bindings on `X.coding.code` inherit `Coding.system` from the sibling field. */
function extractEvidencedVersions(evidenceByCodeInfo: Map<CodeInfo, BindingResolutionEvidence>): Map<CodeInfo, string> {
  const out = new Map<CodeInfo, string>();
  for (const [info, evidence] of evidenceByCodeInfo) {
    if (evidence.evidencedCodeSystemVersion) out.set(info, evidence.evidencedCodeSystemVersion);
  }
  return out;
}

/**
 * A binding may pin the value set version it means. Records resolves a pinned
 * version by falling back within the same major, so `|4.0.0` quietly resolved
 * to the bundled `4.0.1`. The fallback keeps validation working, but the
 * reference validator says when the pinned version was not the one found, and
 * silently substituting a different version is exactly the kind of thing a
 * reader needs told.
 */
async function reportUnresolvedPinnedVersion(
  deps: BindingValidationDeps,
  valueSetUrl: string | undefined,
  elementPath: string,
  options?: ValidateBindingOptions,
): Promise<ValidationIssue[]> {
  if (!valueSetUrl) return [];
  const [canonical, pinnedVersion] = valueSetUrl.split('|');
  if (!pinnedVersion || !canonical) return [];

  const resolved = await deps.packageLoader.loadValueSetResource(valueSetUrl, options?.fhirVersion);
  const unversioned = resolved ? null : await deps.packageLoader.loadValueSetResource(canonical, options?.fhirVersion);
  const target = resolved ?? unversioned;
  if (!target) return [];
  const resolvedVersion = typeof target.version === 'string' ? target.version : undefined;
  if (resolvedVersion === pinnedVersion) return [];

  return [createValidationIssue({
    code: 'terminology-valueset-version-unresolved',
    path: elementPath,
    resourceType: resourceTypeFromElementPath(elementPath),
    profile: options?.profileUrl,
    messageParams: { valueSet: valueSetUrl },
    details: { valueSet: canonical, pinnedVersion, ...(resolvedVersion ? { resolvedVersion } : {}) },
  })];
}
