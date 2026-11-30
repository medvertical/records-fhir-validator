import { codeSystemCanonicalsEquivalent } from './code-system-canonical-aliases.js';
import type { FhirVersion } from './valueset-expansion-cache-key.js';
import type { ValueSetPackageLoader } from './valueset-package-loader.js';
import type { CodeBindingOutcome } from './valueset-types.js';
import type { TerminologyServerBindingValidationResult } from './valueset-terminology-server-validation.js';
import {
  redactTerminologyServerUrl,
  resolveLocalValueSetEditionEvidence,
  splitValueSetCanonical,
  type BindingResolutionEvidence,
  type ValueSetExpansionProvenance,
} from './terminology-binding-evidence-context.js';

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
