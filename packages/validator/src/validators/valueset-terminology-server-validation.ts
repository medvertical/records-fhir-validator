import type { ValidationIssue } from '@records-fhir/validation-types';
import type { TerminologyServerAttempt } from '../issues/issue-factory.js';
import { createTerminologyIssue } from '../terminology/terminology-provider.js';
import { codeSystemCanonicalsEquivalent, isVerifiedCodeSystemResult, redactTerminologyServerUrl, resolveLocalValueSetEditionEvidence, splitValueSetCanonical, type BindingResolutionEvidence, type RemoteValueSetValidationResult, type ValueSetExpansionProvenance } from './code-system-validation-evidence.js';
import { resourceTypeFromElementPath, type BindingStrength, type CodeInfo } from './terminology-api-cache.js';
import { fhirVersionToPackageMajor, isAssertableCodeSystem, type TerminologyApiClient } from './terminology-api-client.js';
import type { FhirVersion } from './terminology-server-capabilities-probe.js';
import type { ValueSetPackageLoader } from './valueset-package-loader.js';
import { isExternalCodeSystem, type CodeBindingOutcome, type TerminologyServerOverride, type ValueSet } from './valueset-types.js';

type InlineValueSet = ValueSet & { id?: string; contained?: InlineValueSet[] };

/** Carry the loaded package definitions with a lookup instead of relying on a server's IG catalog. */
export async function loadInlineValueSet(
  loader: Pick<ValueSetPackageLoader, 'loadValueSetResource'>,
  canonical: string,
  fhirVersion?: FhirVersion,
  system?: string,
): Promise<InlineValueSet | undefined> {
  const root = await loader.loadValueSetResource(canonical, fhirVersion);
  const requestedVersion = canonical.split('|')[1];
  if (!root || (requestedVersion && root.version !== requestedVersion)) return undefined;
  if (root.compose && !root.compose.include?.length) return undefined;
  const contained: InlineValueSet[] = [];
  const identities = new Map<string, string>();
  const excludedSystems = new Set<string>();
  const materialize = async (resource: ValueSet, ancestors: Set<string>, depth: number): Promise<InlineValueSet> => {
    const copy: InlineValueSet = {
      resourceType: 'ValueSet', url: resource.url, status: resource.status,
      ...(resource.version ? { version: resource.version } : {}),
      ...(resource.compose ? { compose: structuredClone(resource.compose) } : { expansion: structuredClone(resource.expansion) }),
    };
    if (depth >= 20) return copy;
    const omitted = new Set<object>();
    for (const entry of [...(copy.compose?.include ?? []), ...(copy.compose?.exclude ?? [])]) {
      if (system && entry.system && !codeSystemCanonicalsEquivalent(entry.system, system)) {
        omitted.add(entry);
        continue;
      }
      if (!entry.valueSet) continue;
      for (const [index, reference] of entry.valueSet.entries()) {
        if (ancestors.has(reference)) continue;
        let identity = identities.get(reference);
        if (!identity) {
          const nested = await loader.loadValueSetResource(reference, fhirVersion);
          const version = reference.split('|')[1];
          if (!nested || (version && nested.version !== version)) continue;
          identity = `vs-${identities.size + 1}`;
          identities.set(reference, identity);
          const definition = await materialize(nested, new Set([...ancestors, reference]), depth + 1);
          if (nested.compose?.include?.length && definition.compose?.include?.length === 0) excludedSystems.add(reference);
          else contained.push({ ...definition, id: identity });
        }
        if (excludedSystems.has(reference)) omitted.add(entry);
        entry.valueSet[index] = `#${identity}`;
      }
    }
    if (copy.compose?.include) copy.compose.include = copy.compose.include.filter(entry => !omitted.has(entry));
    if (copy.compose?.exclude) copy.compose.exclude = copy.compose.exclude.filter(entry => !omitted.has(entry));
    return copy;
  };
  const definition = await materialize(root, new Set([canonical]), 0);
  if (contained.length) definition.contained = contained;
  return definition;
}

type ValidateCodeViaTerminologyServerOptions = {
  apiClient: TerminologyApiClient;
  packageLoader: ValueSetPackageLoader;
  hasTerminologyServer: (override?: { url: string }) => boolean;
  code: string;
  system: string | undefined;
  valueSetUrl: string;
  bindingStrength: BindingStrength | undefined;
  override: TerminologyServerOverride | undefined;
  fhirVersion?: FhirVersion;
  codeSystemVersion?: string;
  /** Other eligible servers, asked in order when the routed server cannot answer. */
  fallbackServers?: TerminologyServerOverride[];
  /** Receives one entry per server that left the check undecided. */
  attempts?: TerminologyServerAttempt[];
};

export interface TerminologyServerBindingValidationResult extends RemoteValueSetValidationResult {
  /** True when local compose metadata proved emptiness without consulting a remote server. */
  localEmptyCompose?: boolean;
}

const MAX_PROBED_KEYS_PER_CLIENT = 4_096;
type ProbeState = { probed: Set<string>; pending: Map<string, Promise<void>> };
const probeStateByClient = new WeakMap<object, ProbeState>();

function getProbeState(apiClient: object): ProbeState {
  let state = probeStateByClient.get(apiClient);
  if (!state) {
    state = { probed: new Set(), pending: new Map() };
    probeStateByClient.set(apiClient, state);
  }
  return state;
}

function recordProbedKey(probed: Set<string>, key: string): void {
  if (probed.has(key)) return;
  if (probed.size >= MAX_PROBED_KEYS_PER_CLIENT) {
    const oldest = probed.values().next().value;
    if (oldest !== undefined) probed.delete(oldest);
  }
  probed.add(key);
}

function resolveWholeCodeSystemInclude(
  valueSet: ValueSet | undefined,
  system: string | undefined,
  requestedCodeSystemVersion: string | undefined,
): { system: string; version?: string } | undefined {
  if (!valueSet || !system || !valueSet.compose || valueSet.expansion?.contains?.length) return undefined;
  const withContained = valueSet as ValueSet & { contained?: unknown[] };
  if (withContained.contained?.length || valueSet.compose.exclude?.length) return undefined;
  const includes = valueSet.compose.include ?? [];
  if (includes.length === 0) return undefined;
  const [canonicalSystem, pipedSystemVersion] = system.split('|');
  if (!canonicalSystem) return undefined;
  const callerVersion = requestedCodeSystemVersion ?? (pipedSystemVersion || undefined);
  const explicitVersions = new Set<string>();
  let hasUnversioned = false;
  for (const entry of includes) {
    if (
      !entry.system ||
      !codeSystemCanonicalsEquivalent(entry.system, canonicalSystem) ||
      entry.concept?.length ||
      entry.filter?.length ||
      entry.valueSet?.length
    ) {
      return undefined;
    }
    const rawVersion = entry.version ?? (entry.system.split('|')[1] || undefined);
    const entryVersion = rawVersion === '*' ? undefined : rawVersion;
    if (entryVersion) explicitVersions.add(entryVersion);
    else hasUnversioned = true;
  }
  if (explicitVersions.size > 1 || (explicitVersions.size === 1 && hasUnversioned)) return undefined;
  const composeVersion = [...explicitVersions][0];
  if (callerVersion && composeVersion && callerVersion !== composeVersion) return undefined;
  const effectiveVersion = callerVersion ?? composeVersion;
  return { system: canonicalSystem, ...(effectiveVersion ? { version: effectiveVersion } : {}) };
}

async function fallbackToWholeCodeSystem(
  apiClient: TerminologyApiClient,
  code: string,
  wholeSystem: { system: string; version?: string } | undefined,
  bindingStrength: BindingStrength | undefined,
  candidate: TerminologyServerOverride | undefined,
  byInline: RemoteValueSetValidationResult,
): Promise<RemoteValueSetValidationResult> {
  if (
    byInline.outcome !== 'unverified' ||
    !wholeSystem ||
    typeof apiClient.validateCodeInCodeSystem !== 'function' ||
    byInline.reason === 'delegation-disabled' ||
    byInline.reason === 'no-server'
  ) {
    return byInline;
  }
  const csResult = await apiClient.validateCodeInCodeSystem(
    code,
    wholeSystem.system,
    undefined,
    candidate,
    wholeSystem.version,
  );
  const serverUrl = candidate?.url ?? byInline.serverUrl;
  if (csResult.valid && isVerifiedCodeSystemResult(csResult) && csResult.reason === undefined) {
    return {
      accepted: true,
      outcome: 'valid',
      ...(serverUrl ? { serverUrl } : {}),
      ...(wholeSystem.version ? { requestedCodeSystemVersion: wholeSystem.version } : {}),
      ...(csResult.codeSystemVersion ? { codeSystemVersion: csResult.codeSystemVersion } : {}),
      codeSystemUrl: wholeSystem.system,
    };
  }
  if (!csResult.valid && csResult.reason === 'code-unknown' && !csResult.incompleteCodeSystem) {
    return {
      accepted: bindingStrength !== 'required',
      outcome: 'invalid',
      ...(serverUrl ? { serverUrl } : {}),
      ...(wholeSystem.version ? { requestedCodeSystemVersion: wholeSystem.version } : {}),
      ...(csResult.codeSystemVersion ? { codeSystemVersion: csResult.codeSystemVersion } : {}),
      codeSystemUrl: wholeSystem.system,
    };
  }
  return csResult.reason === 'server-failure' ? { ...byInline, reason: 'server-failure' } : byInline;
}

export async function validateCodeViaTerminologyServerResult({
  apiClient,
  packageLoader,
  code,
  system,
  valueSetUrl,
  bindingStrength,
  override,
  fhirVersion,
  codeSystemVersion,
  fallbackServers,
  attempts,
}: ValidateCodeViaTerminologyServerOptions): Promise<TerminologyServerBindingValidationResult> {
  const valueSet = await loadInlineValueSet(packageLoader, valueSetUrl, fhirVersion, system);
  if (system && valueSet?.compose?.include?.length === 0) {
    return {
      accepted: false,
      outcome: 'invalid',
      localEmptyCompose: true,
      ...(valueSet.version ? { valueSetVersion: valueSet.version } : {}),
    };
  }
  const resolvedCanonical = valueSet?.version && !valueSetUrl.includes('|')
    ? `${valueSetUrl}|${valueSet.version}` : valueSetUrl;
  const wholeSystem = resolveWholeCodeSystemInclude(valueSet, system, codeSystemVersion);
  const probeState = getProbeState(apiClient);
  const runServerAttempt = async (
    candidate: TerminologyServerOverride | undefined,
  ): Promise<RemoteValueSetValidationResult> => {
    const byCanonical = await apiClient.validateCodeAttempt(
      code,
      system,
      resolvedCanonical,
      bindingStrength,
      candidate,
      codeSystemVersion,
    );
    if (byCanonical.outcome !== 'unverified' || !valueSet) return byCanonical;
    const byInline = await apiClient.validateCodeAttempt(
      code,
      system,
      resolvedCanonical,
      bindingStrength,
      candidate,
      codeSystemVersion,
      valueSet,
    );
    return fallbackToWholeCodeSystem(apiClient, code, wholeSystem, bindingStrength, candidate, byInline);
  };
  const validateOnServer = async (
    candidate: TerminologyServerOverride | undefined,
  ): Promise<RemoteValueSetValidationResult> => {
    const probeKey = JSON.stringify([candidate?.url ?? '', resolvedCanonical, system ?? '', codeSystemVersion ?? '', Boolean(valueSet)]);
    if (!probeState.probed.has(probeKey)) {
      while (!probeState.probed.has(probeKey)) {
        const activeProbe = probeState.pending.get(probeKey);
        if (!activeProbe) break;
        await activeProbe;
      }
      if (!probeState.probed.has(probeKey)) {
        const deferred = Promise.withResolvers<void>();
        probeState.pending.set(probeKey, deferred.promise);
        let markProbed = false;
        try {
          const outcome = await runServerAttempt(candidate);
          if (outcome.reason !== 'server-failure' && outcome.reason !== 'circuit-open') {
            markProbed = true;
          }
          return outcome;
        } finally {
          if (markProbed) recordProbedKey(probeState.probed, probeKey);
          if (probeState.pending.get(probeKey) === deferred.promise) probeState.pending.delete(probeKey);
          deferred.resolve();
        }
      }
    }
    return runServerAttempt(candidate);
  };
  // The routed server answers first. A server that cannot resolve the value
  // set, or fails, hands the check to the next eligible one instead of ending
  // it as unverified: a value set unknown to one public server is often known
  // to the next. Only the server that actually delivered the outcome provides
  // the evidence for the result.
  for (const candidate of [override, ...(fallbackServers ?? [])]) {
    const result = await validateOnServer(candidate);
    if (result.outcome !== 'unverified') {
      const valueSetVersion = result.valueSetVersion ?? valueSet?.version;
      return {
        ...result,
        ...(valueSetVersion ? { valueSetVersion } : {}),
      };
    }
    attempts?.push({
      url: result.serverUrl ?? candidate?.url ?? '',
      reason: result.reason ?? 'value-set-not-found',
    });
  }
  return {
    accepted: false,
    outcome: 'unverified',
    ...(codeSystemVersion ? { requestedCodeSystemVersion: codeSystemVersion } : {}),
  };
}

export async function validateCodeViaTerminologyServerWithFilters(
  options: ValidateCodeViaTerminologyServerOptions,
): Promise<CodeBindingOutcome> {
  return (await validateCodeViaTerminologyServerResult(options)).outcome;
}

export function buildRemoteBindingEvidence(options: {
  result: TerminologyServerBindingValidationResult;
  valueSetUrl: string;
  system: string | undefined;
  requestedCodeSystemVersion?: string;
  snapshotSha256?: string;
}): BindingResolutionEvidence {
  const { result, system, snapshotSha256 } = options;
  const split = splitValueSetCanonical(options.valueSetUrl);
  const valueSetVersion = split.valueSetVersion ?? result.valueSetVersion;
  const codeSystemUrl = result.codeSystemUrl ?? system;
  const requested = result.requestedCodeSystemVersion ?? options.requestedCodeSystemVersion;

  if (result.localEmptyCompose) {
    return {
      outcome: result.outcome,
      valueSetUrl: split.valueSetUrl,
      ...(valueSetVersion ? { valueSetVersion } : {}),
      ...(codeSystemUrl ? { codeSystemUrl } : {}),
      ...(requested ? { requestedCodeSystemVersion: requested } : {}),
      editionState: 'unknown',
      origin: snapshotSha256 ? 'frozen-snapshot' : 'local-package',
      ...(snapshotSha256 ? { snapshotSha256 } : {}),
    };
  }

  const serverUrl = redactTerminologyServerUrl(result.serverUrl);
  const evidenced = result.codeSystemVersion?.trim() || undefined;
  return {
    outcome: result.outcome,
    valueSetUrl: split.valueSetUrl,
    ...(valueSetVersion ? { valueSetVersion } : {}),
    ...(codeSystemUrl ? { codeSystemUrl } : {}),
    ...(requested ? { requestedCodeSystemVersion: requested } : {}),
    ...(evidenced ? { evidencedCodeSystemVersion: evidenced } : {}),
    editionState: evidenced ? 'confirmed' : result.outcome === 'unverified' ? 'unknown' : 'not-reported',
    origin: 'live-validate-code',
    ...(serverUrl ? { serverUrl } : {}),
    ...(result.cacheHit ? { cacheHit: true } : {}),
  };
}

export async function buildExpansionBindingEvidence(options: {
  outcome: CodeBindingOutcome;
  valueSetUrl: string;
  system: string | undefined;
  fhirVersion?: FhirVersion;
  packageLoader: ValueSetPackageLoader;
  provenance?: ValueSetExpansionProvenance;
  snapshotSha256?: string;
  requestedCodeSystemVersion?: string;
  cacheHit?: boolean;
}): Promise<BindingResolutionEvidence> {
  const { outcome, system, fhirVersion, packageLoader, provenance, snapshotSha256, requestedCodeSystemVersion, cacheHit } = options;
  const split = splitValueSetCanonical(options.valueSetUrl);
  const origin = provenance?.origin ?? (snapshotSha256 ? 'frozen-snapshot' : 'local-package');
  let valueSetVersion = split.valueSetVersion ?? provenance?.valueSetVersion;
  let evidenced: string | undefined;

  if (origin === 'live-expand') {
    if (system && provenance?.codeSystemVersions) {
      const match = Object.entries(provenance.codeSystemVersions).find(([canonical]) =>
        codeSystemCanonicalsEquivalent(canonical, system));
      evidenced = match?.[1];
    }
    return {
      outcome,
      valueSetUrl: split.valueSetUrl,
      ...(valueSetVersion ? { valueSetVersion } : {}),
      ...(system ? { codeSystemUrl: system } : {}),
      ...(requestedCodeSystemVersion ? { requestedCodeSystemVersion } : {}),
      ...(evidenced ? { evidencedCodeSystemVersion: evidenced } : {}),
      editionState: evidenced ? 'confirmed' : outcome === 'unverified' ? 'unknown' : 'not-reported',
      origin: 'live-expand',
      ...(provenance?.serverUrl ? { serverUrl: provenance.serverUrl } : {}),
      ...(cacheHit ? { cacheHit: true } : {}),
    };
  }

  if (origin === 'frozen-snapshot' || origin === 'local-package') {
    const valueSet = await packageLoader.loadValueSetResource(options.valueSetUrl, fhirVersion);
    valueSetVersion ??= valueSet?.version;
    const codeSystem = system
      ? await packageLoader.loadCodeSystemForValueSet(valueSet ?? undefined, system, fhirVersion, requestedCodeSystemVersion)
      : null;
    evidenced = resolveLocalValueSetEditionEvidence(valueSet, codeSystem, system);
  }

  const effectiveSnapshot = provenance?.snapshotSha256 ?? (origin === 'frozen-snapshot' ? snapshotSha256 : undefined);
  return {
    outcome,
    valueSetUrl: split.valueSetUrl,
    ...(valueSetVersion ? { valueSetVersion } : {}),
    ...(system ? { codeSystemUrl: system } : {}),
    ...(requestedCodeSystemVersion ? { requestedCodeSystemVersion } : {}),
    ...(evidenced ? { evidencedCodeSystemVersion: evidenced } : {}),
    editionState: evidenced ? 'confirmed' : 'unknown',
    origin,
    ...(effectiveSnapshot ? { snapshotSha256: effectiveSnapshot } : {}),
    ...(cacheHit ? { cacheHit: true } : {}),
  };
}

export async function buildVersionedLocalBindingEvidence(options: {
  outcome: CodeBindingOutcome;
  valueSetUrl: string;
  system: string | undefined;
  codeSystemVersion: string;
  fhirVersion?: FhirVersion;
  packageLoader: ValueSetPackageLoader;
  snapshotSha256?: string;
}): Promise<BindingResolutionEvidence> {
  const { outcome, system, codeSystemVersion, fhirVersion, packageLoader, snapshotSha256 } = options;
  const split = splitValueSetCanonical(options.valueSetUrl);
  const valueSet = await packageLoader.loadValueSetResource(options.valueSetUrl, fhirVersion);
  const codeSystem = system
    ? await packageLoader.loadCodeSystemForValueSet(valueSet ?? undefined, system, fhirVersion, codeSystemVersion)
    : null;
  const exactVersion = codeSystem?.version === codeSystemVersion ? codeSystem.version : undefined;
  const evidenced = exactVersion ?? resolveLocalValueSetEditionEvidence(valueSet, codeSystem, system);
  const valueSetVersion = split.valueSetVersion ?? valueSet?.version;
  return {
    outcome,
    valueSetUrl: split.valueSetUrl,
    ...(valueSetVersion ? { valueSetVersion } : {}),
    ...(system ? { codeSystemUrl: system } : {}),
    requestedCodeSystemVersion: codeSystemVersion,
    ...(evidenced ? { evidencedCodeSystemVersion: evidenced } : {}),
    editionState: evidenced ? 'confirmed' : 'unknown',
    origin: snapshotSha256 ? 'frozen-snapshot' : 'local-package',
    ...(snapshotSha256 ? { snapshotSha256 } : {}),
  };
}

export function buildBuiltInBindingEvidence(options: {
  outcome: CodeBindingOutcome;
  valueSetUrl: string;
  system: string | undefined;
  requestedCodeSystemVersion?: string;
}): BindingResolutionEvidence {
  const split = splitValueSetCanonical(options.valueSetUrl);
  return {
    outcome: options.outcome,
    valueSetUrl: split.valueSetUrl,
    ...(split.valueSetVersion ? { valueSetVersion: split.valueSetVersion } : {}),
    ...(options.system ? { codeSystemUrl: options.system } : {}),
    ...(options.requestedCodeSystemVersion ? { requestedCodeSystemVersion: options.requestedCodeSystemVersion } : {}),
    editionState: 'unknown',
    origin: 'built-in',
  };
}

export function buildUnverifiedBindingEvidence(options: {
  valueSetUrl: string;
  system: string | undefined;
  requestedCodeSystemVersion?: string;
  snapshotSha256?: string;
  attemptedServerUrl?: string;
}): BindingResolutionEvidence {
  const split = splitValueSetCanonical(options.valueSetUrl);
  const serverUrl = redactTerminologyServerUrl(options.attemptedServerUrl);
  return {
    outcome: 'unverified',
    valueSetUrl: split.valueSetUrl,
    ...(split.valueSetVersion ? { valueSetVersion: split.valueSetVersion } : {}),
    ...(options.system ? { codeSystemUrl: options.system } : {}),
    ...(options.requestedCodeSystemVersion ? { requestedCodeSystemVersion: options.requestedCodeSystemVersion } : {}),
    editionState: 'unknown',
    origin: options.snapshotSha256 ? 'frozen-snapshot' : serverUrl ? 'live-validate-code' : 'unknown',
    ...(serverUrl && !options.snapshotSha256 ? { serverUrl } : {}),
    ...(options.snapshotSha256 ? { snapshotSha256: options.snapshotSha256 } : {}),
  };
}

interface BindingVersionValidationOptions {
  fhirVersion?: FhirVersion;
  profileUrl?: string;
  evidencedVersions?: ReadonlyMap<CodeInfo, string>;
}

export async function validateCodeSystemVersions(
  packageLoader: ValueSetPackageLoader,
  rawCode: unknown,
  codeInfos: CodeInfo[],
  bindingStrength: BindingStrength,
  valueSetUrl: string,
  elementPath: string,
  options?: BindingVersionValidationOptions,
): Promise<ValidationIssue[]> {
  const versionedCodeInfos = codeInfos.filter((codeInfo) => codeInfo.system && codeInfo.version);
  if (versionedCodeInfos.length === 0) return [];
  const valueSet = await packageLoader.loadValueSetResource(valueSetUrl, options?.fhirVersion);
  const includes = valueSet?.compose?.include ?? [];
  const issues: ValidationIssue[] = [];

  for (const codeInfo of versionedCodeInfos) {
    const systemIncludes = includes.filter((include) =>
      codeSystemCanonicalsEquivalent(include.system, codeInfo.system),
    );
    const includeVersions = systemIncludes.map((include) => include.version ?? implicitCoreVersion(valueSet, include.system));
    const constrainedVersions = [...new Set(
      includeVersions.filter((version): version is string => Boolean(version) && version !== '*'),
    )];
    const coding = asRecord(rawCode)?.coding;
    const versionPath = Array.isArray(coding)
      ? `${elementPath}.coding[${codeInfo.codingIndex ?? 0}].version`
      : `${elementPath}.version`;

    if (
      systemIncludes.length > 0
      && constrainedVersions.length === 0
      && includeVersions.every((version) => !version)
      && codeInfo.system
      && !isExternalCodeSystem(codeInfo.system)
    ) {
      const activeVersion = await resolveVersionlessIncludeActiveVersion(
        packageLoader, codeInfo, options?.fhirVersion, options?.evidencedVersions?.get(codeInfo),
      );
      if (
        activeVersion
        && codeInfo.version !== activeVersion
        && !codeInfo.version!.startsWith(`${activeVersion}.`)
      ) {
        issues.push(createTerminologyIssue({
          severity: 'warning',
          code: 'terminology-versionless-include-mismatch',
          message:
            `The code system '${codeInfo.system}' version '${activeVersion}' for the ` +
            `versionless include in the ValueSet include is different to the one in the value ('${codeInfo.version}')`,
          path: versionPath,
          resourceType: resourceTypeFromElementPath(versionPath),
          profile: options?.profileUrl,
          details: {
            code: codeInfo.code,
            system: codeInfo.system,
            actualVersion: codeInfo.version,
            expectedVersions: [activeVersion],
            valueSet: valueSetUrl,
            fieldPath: versionPath,
          },
        }));
      }
      continue;
    }

    if (
      constrainedVersions.length === 0
      || constrainedVersions.some((version) => codeInfo.version === version || codeInfo.version!.startsWith(`${version}.`))
      || includeVersions.some((version) => !version)
    ) continue;

    issues.push(createBindingVersionMismatch(
      codeInfo,
      constrainedVersions,
      bindingStrength,
      valueSetUrl,
      versionPath,
      options?.profileUrl,
    ));
  }
  return issues;
}

async function resolveVersionlessIncludeActiveVersion(
  packageLoader: ValueSetPackageLoader,
  codeInfo: CodeInfo,
  fhirVersion?: FhirVersion,
  evidencedVersion?: string,
): Promise<string | undefined> {
  // When remote validation echoed the caller's requested version, fall back to
  // the package's active CodeSystem version for the versionless ValueSet include.
  if (evidencedVersion && evidencedVersion !== codeInfo.version) return evidencedVersion;
  if (!codeInfo.system || typeof packageLoader.loadCodeSystem !== 'function') return undefined;
  const loaded = await packageLoader.loadCodeSystem(
    codeInfo.system, fhirVersionToPackageMajor(fhirVersion),
  ).catch(() => null);
  return loaded && isAssertableCodeSystem(loaded) && typeof loaded.version === 'string' && loaded.version
    ? loaded.version
    : undefined;
}

/**
 * A value set of the FHIR specification includes the specification's own
 * code systems at its release, and the reference validator pins such a
 * versionless include to it (study-design in R5 at 5.0.0).
 */
function implicitCoreVersion(
  valueSet: { url?: string; version?: string } | null | undefined,
  system: string | undefined,
): string | undefined {
  if (!valueSet?.version || !system || !valueSet.url?.startsWith('http://hl7.org/fhir/ValueSet/')) return undefined;
  return system.startsWith('http://hl7.org/fhir/') && !system.startsWith('http://hl7.org/fhir/sid/')
    ? valueSet.version
    : undefined;
}

function createBindingVersionMismatch(
  codeInfo: CodeInfo,
  expectedVersions: string[],
  bindingStrength: BindingStrength,
  valueSetUrl: string,
  versionPath: string,
  profileUrl?: string,
): ValidationIssue {
  const expected = expectedVersions.join(', ');
  return createTerminologyIssue({
    severity: bindingStrength === 'required'
      ? 'error'
      : bindingStrength === 'extensible' ? 'warning' : 'information',
    code: 'terminology-code-system-version-mismatch',
    message:
      `CodeSystem '${codeInfo.system}' version '${codeInfo.version}' does not match ` +
      `the version required by ValueSet '${valueSetUrl}' (${expected})`,
    path: versionPath,
    resourceType: resourceTypeFromElementPath(versionPath),
    profile: profileUrl,
    details: {
      code: codeInfo.code,
      system: codeInfo.system,
      actualVersion: codeInfo.version,
      expectedVersions,
      bindingStrength,
      valueSet: valueSetUrl,
      fieldPath: versionPath,
      fixHint:
        `Use one of the CodeSystem versions required by the ValueSet (${expected}), ` +
        'or omit Coding.version when the binding does not require a version assertion.',
    },
  });
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}
