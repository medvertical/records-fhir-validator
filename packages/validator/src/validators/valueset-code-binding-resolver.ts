import { resolveCodeSystemVersion } from './terminology-config-snapshot.js';
import type { TerminologyServerAttempt } from '../issues/unverified-binding-diagnostic.js';
import { logger } from '../logger.js';
import {
  codeSystemCanonicalCandidates,
  codeSystemCanonicalsEquivalent,
} from './code-system-canonical-aliases.js';
import type { FhirVersion } from './valueset-expansion-cache-key.js';
import {
  classifyUnverifiableComposeReason,
  isLocallyUnprovableMissReason,
} from './valueset-filter-checks.js';
import { isLanguageBinding, validateBCP47 } from './valueset-language-utils.js';
import { isMimeTypesValueSet, validateMimeTypeBindingCode } from './valueset-mimetype-utils.js';
import type { ValueSetPackageLoader } from './valueset-package-loader.js';
import type { BindingStrength } from './valueset-display-utils.js';
import type { CodeBindingOutcome } from './valueset-types.js';
import { recordTerminologyDelegation } from './valueset-diagnostics.js';
import { terminologyTargetMetadata } from '../utils/sensitive-logging-metadata.js';
import { canDelegateCodeValidation } from './valueset-delegation-policy.js';
import { isSnomedEditionRouteMissing } from './valueset-server-routing.js';
import { resolveUnversionedLocalFilteredBinding } from './valueset-filtered-local-binding.js';
import { expansionHasCaseVariant, resolveValueSetCasePolicy } from './valueset-membership-case-policy.js';
import {
  buildBuiltInBindingEvidence,
  buildExpansionBindingEvidence,
  buildRemoteBindingEvidence,
} from './valueset-binding-evidence-builder.js';
import {
  noteUnverified,
  resolveBindingCodeSystemVersion,
  resolveFilteredCodeBinding,
  resolveVersionedCodeBinding,
  runServerValidation,
  type CodeBindingResolutionDeps,
  type UnverifiedContext,
} from './valueset-code-binding-subresolvers.js';

export { resolveBindingCodeSystemVersion };

export async function resolveValueSetCodeBinding(
  deps: CodeBindingResolutionDeps,
  code: string,
  system: string | undefined,
  valueSetUrl: string,
  bindingStrength: BindingStrength,
  fhirVersion?: FhirVersion,
  elementPath?: string,
  codeSystemVersion?: string,
): Promise<CodeBindingOutcome> {
  if (await isLanguageBinding(
    valueSetUrl,
    system,
    deps.packageLoader,
    fhirVersion,
    codeSystemVersion ?? resolveCodeSystemVersion(deps.resolutionConfig, system ?? 'urn:ietf:bcp:47'),
  )) {
    const outcome: CodeBindingOutcome = validateBCP47(code) ? 'valid' : 'invalid';
    deps.recordBindingEvidence?.(buildBuiltInBindingEvidence({
      outcome, valueSetUrl, system: system ?? 'urn:ietf:bcp:47', requestedCodeSystemVersion: codeSystemVersion,
    }));
    return outcome;
  }
  if (isMimeTypesValueSet(valueSetUrl)) {
    const outcome: CodeBindingOutcome = validateMimeTypeBindingCode(code, system, elementPath) ? 'valid' : 'invalid';
    deps.recordBindingEvidence?.(buildBuiltInBindingEvidence({
      outcome, valueSetUrl, system: system ?? 'urn:ietf:bcp:13', requestedCodeSystemVersion: codeSystemVersion,
    }));
    return outcome;
  }
  system = await resolveImplicitBindingSystem(deps, system, valueSetUrl, fhirVersion);
  if (codeSystemVersion === undefined && resolveCodeSystemVersion(deps.resolutionConfig, system) !== undefined) {
    const selected = await resolveBindingCodeSystemVersion(deps.resolutionConfig, deps.packageLoader, system, valueSetUrl, fhirVersion);
    if (selected !== undefined) return resolveVersionedCodeBinding(deps, code, system, valueSetUrl, bindingStrength, fhirVersion, selected);
    return noteUnverified(deps, 'versioned-binding-unverified', {
      localExpansion: 'none', attempts: [],
      hasServer: deps.hasTerminologyServer(undefined, fhirVersion), canDelegate: canDelegateCodeValidation(deps.resolutionConfig),
    }, { valueSetUrl, system });
  }
  if (codeSystemVersion?.trim()) {
    return resolveVersionedCodeBinding(deps, code, system, valueSetUrl, bindingStrength, fhirVersion, codeSystemVersion);
  }

  const snapshotSha256 = deps.getSnapshotSha256?.();
  const recordExpansionOutcome = async (outcome: CodeBindingOutcome, cacheHit?: boolean) => {
    deps.recordBindingEvidence?.(await buildExpansionBindingEvidence({
      outcome,
      valueSetUrl,
      system,
      fhirVersion,
      packageLoader: deps.packageLoader,
      provenance: deps.getExpansionProvenance?.(valueSetUrl, fhirVersion),
      snapshotSha256,
      cacheHit,
    }));
    return outcome;
  };

  const lookup = await deps.twoPhaseShadow.lookup(code, system, valueSetUrl, fhirVersion);
  const enforced = deps.resolutionConfig.strategy === 'server-first'
    ? undefined
    : deps.twoPhaseShadow.getEnforcedResult(lookup);
  if (enforced === true) {
    const outcome: CodeBindingOutcome = deps.twoPhaseShadow.finish(lookup, true, { code, system, valueSetUrl }) ? 'valid' : 'invalid';
    return recordExpansionOutcome(outcome);
  }
  const filtered = await resolveUnversionedLocalFilteredBinding(deps.packageLoader, code, system, valueSetUrl, fhirVersion);
  if (filtered.kind === 'evaluated') return resolveFilteredCodeBinding(deps, filtered, lookup, code, system, valueSetUrl, bindingStrength, fhirVersion);

  let casePolicy = enforced === false ? await resolveValueSetCasePolicy(deps.packageLoader, system, valueSetUrl, fhirVersion) : undefined;
  if (enforced === false && casePolicy === 'sensitive') {
    const outcome: CodeBindingOutcome = deps.twoPhaseShadow.finish(lookup, false, { code, system, valueSetUrl }) ? 'valid' : 'invalid';
    return recordExpansionOutcome(outcome);
  }

  const expansionWasCached = deps.wasExpansionCached?.(valueSetUrl, fhirVersion) === true;
  const expandedCodes = await deps.getExpandedValueSet(valueSetUrl, fhirVersion);
  const fullCodes = system
    ? codeSystemCanonicalCandidates(system).map(candidate => `${candidate}|${code}`)
    : [code];
  // A code under another system is another concept, whatever the binding
  // strength: `us-core-provenance-participant-type#transmitter` is not the
  // THO code of the same name.
  const isInExpansion = fullCodes.some(fullCode => expandedCodes.has(fullCode));
  if (isInExpansion) {
    const outcome: CodeBindingOutcome = deps.twoPhaseShadow.finish(lookup, true, { code, system, valueSetUrl }) ? 'valid' : 'invalid';
    return recordExpansionOutcome(outcome, expansionWasCached);
  }
  casePolicy ??= await resolveValueSetCasePolicy(deps.packageLoader, system, valueSetUrl, fhirVersion);
  const caseVariant = expansionHasCaseVariant(expandedCodes, code, system);
  if (casePolicy === 'insensitive' && caseVariant) {
    const outcome: CodeBindingOutcome = deps.twoPhaseShadow.finish(lookup, true, { code, system, valueSetUrl }) ? 'valid' : 'invalid';
    return recordExpansionOutcome(outcome, expansionWasCached);
  }
  logRequiredBindingMiss(bindingStrength, system, code, valueSetUrl);
  return resolveExpansionMiss({
    deps, code, system, valueSetUrl, bindingStrength, fhirVersion, codeSystemVersion,
    expandedCodes, casePolicy, caseVariant, lookup, snapshotSha256, expansionWasCached, recordExpansionOutcome,
  });
}

async function resolveExpansionMiss(params: {
  deps: CodeBindingResolutionDeps;
  code: string;
  system: string | undefined;
  valueSetUrl: string;
  bindingStrength: BindingStrength;
  fhirVersion?: FhirVersion;
  codeSystemVersion?: string;
  expandedCodes: Set<string>;
  casePolicy: 'sensitive' | 'insensitive' | 'unknown' | undefined;
  caseVariant: boolean;
  lookup: Awaited<ReturnType<CodeBindingResolutionDeps['twoPhaseShadow']['lookup']>>;
  snapshotSha256: string | undefined;
  expansionWasCached: boolean;
  recordExpansionOutcome: (outcome: CodeBindingOutcome, cacheHit?: boolean) => Promise<CodeBindingOutcome>;
}): Promise<CodeBindingOutcome> {
  const {
    deps, code, system, valueSetUrl, bindingStrength, fhirVersion, codeSystemVersion,
    expandedCodes, casePolicy, caseVariant, lookup, snapshotSha256, expansionWasCached, recordExpansionOutcome,
  } = params;
  const filteredIncludes = await deps.packageLoader.getIncludeConceptFilters(valueSetUrl, fhirVersion);
  const unenumerableIncludes = await deps.packageLoader.getUnenumerableSystemIncludes(valueSetUrl, fhirVersion);
  const unverifiableReason = (casePolicy === 'unknown' && caseVariant ? 'incomplete-expansion' : undefined) ?? classifyUnverifiableComposeReason(
    system, code, filteredIncludes, unenumerableIncludes,
  ) ?? (await deps.packageLoader.hasIncompleteExpansion(valueSetUrl, fhirVersion) ? 'incomplete-expansion' : undefined);
  const override = deps.resolveServerForSystem(system, fhirVersion, codeSystemVersion);
  const editionRouteMissing = isSnomedEditionRouteMissing(system, codeSystemVersion, override);
  const hasServer = !editionRouteMissing && deps.hasTerminologyServer(override, fhirVersion);
  const canDelegate = canDelegateCodeValidation(deps.resolutionConfig);
  const shouldDelegate = canDelegate && (
    expandedCodes.size === 0
    || filteredIncludes.length > 0
    || unverifiableReason === 'unenumerable-system-include'
    || unverifiableReason === 'incomplete-expansion'
    || bindingStrength !== 'required'
  );
  const attempts: TerminologyServerAttempt[] = [];
  if (hasServer && shouldDelegate) {
    recordTerminologyDelegation(deps.terminologyDiagnostics.delegatedBindings, 'server-validate-code');
    const serverResult = await runServerValidation(
      deps, code, system, valueSetUrl, bindingStrength, override, fhirVersion, codeSystemVersion, attempts,
    );
    if (serverResult.outcome === 'valid' || serverResult.outcome === 'invalid') {
      const finalOutcome: CodeBindingOutcome = deps.twoPhaseShadow.finish(
        lookup, serverResult.outcome === 'valid', { code, system, valueSetUrl },
      ) ? 'valid' : 'invalid';
      deps.recordBindingEvidence?.(buildRemoteBindingEvidence({
        result: { ...serverResult, outcome: finalOutcome },
        valueSetUrl,
        system,
        requestedCodeSystemVersion: codeSystemVersion,
        snapshotSha256,
      }));
      return finalOutcome;
    }
  }

  if (await composeExcludesSystem(deps.packageLoader, valueSetUrl, system, fhirVersion)) {
    const outcome: CodeBindingOutcome = deps.twoPhaseShadow.finish(lookup, false, { code, system, valueSetUrl }) ? 'valid' : 'invalid';
    return recordExpansionOutcome(outcome, expansionWasCached);
  }

  const requiredMissUnprovable = bindingStrength === 'required'
    && isLocallyUnprovableMissReason(unverifiableReason);
  const unverifiedContext: UnverifiedContext = {
    localExpansion: expandedCodes.size === 0 ? 'none' : 'incomplete',
    attempts,
    hasServer,
    canDelegate,
  };
  if (unverifiableReason && (bindingStrength !== 'required' || requiredMissUnprovable)) {
    deps.twoPhaseShadow.finish(lookup, true, { code, system, valueSetUrl });
    return noteUnverified(deps, unverifiableReason, unverifiedContext, { valueSetUrl, system });
  }
  if (expandedCodes.size === 0) {
    deps.twoPhaseShadow.finish(lookup, true, { code, system, valueSetUrl });
    return noteUnverified(deps, 'empty-expansion', unverifiedContext, { valueSetUrl, system });
  }
  const outcome: CodeBindingOutcome = deps.twoPhaseShadow.finish(lookup, false, { code, system, valueSetUrl }) ? 'valid' : 'invalid';
  return recordExpansionOutcome(outcome, expansionWasCached);
}

async function resolveImplicitBindingSystem(
  deps: CodeBindingResolutionDeps, system: string | undefined, valueSetUrl: string, fhirVersion?: FhirVersion,
): Promise<string | undefined> {
  if (system || !deps.resolutionConfig.defaultCodeSystemVersions) return system;
  const systems = await deps.packageLoader.getComposeSystems(valueSetUrl, fhirVersion);
  return systems?.length === 1 && resolveCodeSystemVersion(deps.resolutionConfig, systems[0]) !== undefined
    ? systems[0] : system;
}

/** Systems outside the compose cannot be members, even without a local expansion. */
async function composeExcludesSystem(
  packageLoader: ValueSetPackageLoader,
  valueSetUrl: string,
  system: string | undefined,
  fhirVersion?: FhirVersion,
): Promise<boolean> {
  if (!system) return false;
  const composeSystems = await packageLoader.getComposeSystems(valueSetUrl, fhirVersion);
  return composeSystems !== null
    && !composeSystems.some(composeSystem => codeSystemCanonicalsEquivalent(composeSystem, system));
}

function logRequiredBindingMiss(
  bindingStrength: BindingStrength,
  system: string | undefined,
  code: string,
  valueSetUrl: string,
): void {
  if (bindingStrength !== 'required' || !system) return;
  logger.debug(
    '[ValueSetValidator] Required binding code not in expansion',
    terminologyTargetMetadata(system, code, valueSetUrl),
  );
}
