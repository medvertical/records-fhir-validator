import { computeValidationIssueId, type ValidationIssue } from '@records-fhir/validation-types';
import { getValidationTargets, shouldValidateRequired } from '../../business-rules/index.js';
import { pinBindingToDependencyPins } from './terminology-binding-dependency-pins.js';
import { applyValueSetSliceMembershipPolicy, extractActualCodings, isBindingMembershipViolation, isWeakerPrimaryBindingViolation, resourceElementMatchesUsage, selectSliceScopedValues, selectValuesForBinding, shouldSuppressNonRequiredBindingForOwnFixedPattern, shouldSuppressValueSetSliceMembershipIssue, shouldValidateBindingForValue, UCUM_BEARING_TYPES, usageValueMatchesCandidate, validateUcumAtPath, type TerminologySlicePlanCache } from './terminology-binding-selection.js';
import { validateExternalCodeSystems, type CodeSystemReferenceLookupCache } from './terminology-code-system-reference-rules.js';
import { getElementTypeCodes, getResourceType, isDirectResourceElementPath } from './terminology-code-system-result-issues.js';
import { reconcileInvocationDisplayUnknowns, type TerminologyBindingValidationPort, type TerminologyValidationPort } from './terminology-translation-rules.js';
import type { Binding, ElementDefinition, StructureDefinition } from '../structure-definition-types.js';
import type { ProfileSourceContext } from '../../persistence/index.js';
import { createTerminologyIssue } from '../../terminology/terminology-provider.js';
import { codeSystemCanonicalsEquivalent, isVerifiedCodeSystemResult, recordTerminologyBindingEvidence, withTerminologyBindingEvidenceCollector, type CodeSystemValidationResult } from '../../validators/code-system-validation-evidence.js';
import { canonicalsForCodeSystemOid } from '../../validators/hl7-registrar-packages.js';
import { filterExpansionAuthorizedDisplayIssues, rememberStructureBoundValueSets, resolveContainedValueSet } from '../../validators/terminology-api-cache.js';
import { buildCodingPathQueues, createAuditedTerminologyPort, extractAuditCodeInfos, isTerminologyAuditLogActive, recordTerminologyAuditEntry, runAuditedBindingEvaluation, runAuditedOrderedParallel, runWithTerminologyAuditPathScope, type AuditOperationCacheLike } from '../../validators/terminology-audit-log.js';
import type { UcumCodeValidator } from '../../validators/ucum-validator.js';
import type { ValueSetCache } from '../../validators/valueset-cache.js';
import type { TerminologyUsageContext, ValueSet } from '../../validators/valueset-types.js';

const ADDITIONAL_BINDING_URLS = new Set([
  'http://hl7.org/fhir/tools/StructureDefinition/additional-binding',
  'http://hl7.org/fhir/5.0/StructureDefinition/extension-ElementDefinition.binding.additional',
]);

const MAX_VALUESET_EXTENSION_URL = 'http://hl7.org/fhir/StructureDefinition/elementdefinition-maxValueSet';
const IMPLICIT_ALL_CODES_VS_RE = /^(https?:\/\/[^?#|]+)\?fhir_vs(?:\|.*)?$/;

const PURPOSE_TO_STRENGTH: Record<string, Binding['strength'] | undefined> = {
  maximum: 'required',
  required: 'required',
  extensible: 'extensible',
  current: 'extensible',
  preferred: 'preferred',
};

export interface ResolvedAdditionalBinding {
  readonly strength: Binding['strength'];
  readonly valueSet: string;
  readonly purpose: string;
  readonly any: boolean;
}

function resolvePurposeStrength(purpose: string | undefined): Binding['strength'] | undefined {
  return purpose && Object.hasOwn(PURPOSE_TO_STRENGTH, purpose)
    ? PURPOSE_TO_STRENGTH[purpose]
    : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function childValue(
  extensions: unknown,
  url: string,
  valueKey: 'valueCode' | 'valueCanonical',
): string | undefined {
  if (!Array.isArray(extensions)) return undefined;
  for (const extension of extensions) {
    if (!isRecord(extension) || extension.url !== url) continue;
    const value = extension[valueKey];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return undefined;
}

function childBoolean(extensions: unknown, url: string): boolean {
  if (!Array.isArray(extensions)) return false;
  for (const extension of extensions) {
    if (!isRecord(extension) || extension.url !== url) continue;
    if (typeof extension.valueBoolean === 'boolean') return extension.valueBoolean;
  }
  return false;
}

/**
 * Resolve executable additional conformance bindings with full purpose & `any`
 * metadata from:
 *  - R4 `tools/StructureDefinition/additional-binding` extensions
 *  - R4 `elementdefinition-maxValueSet` extension (`purpose: 'maximum'`)
 *  - R5 native `ElementDefinition.binding.additional[]`
 */
export function resolveAdditionalBindingsForElement(
  elementDef: ElementDefinition,
  activeUsageContexts?: readonly TerminologyUsageContext[],
  resource?: unknown,
): ResolvedAdditionalBinding[] {
  const seen = new Set<string>();
  const resolved: ResolvedAdditionalBinding[] = [];
  const push = (
    purpose: string | undefined,
    strength: Binding['strength'] | undefined,
    valueSet: string | undefined,
    anyRepeat: boolean,
  ) => {
    if (!purpose || !strength || !valueSet) return;
    const key = `${strength}|${valueSet}|${anyRepeat ? 'any' : 'all'}|${purpose === 'maximum' ? 'max' : 'std'}`;
    if (seen.has(key)) return;
    seen.add(key);
    resolved.push({ strength, valueSet, purpose, any: anyRepeat });
  };

  const extensions = elementDef.binding?.extension;
  if (Array.isArray(extensions)) {
    for (const extension of extensions) {
      if (!isRecord(extension) || typeof extension.url !== 'string') continue;
      if (extension.url === MAX_VALUESET_EXTENSION_URL) {
        const maxVs = typeof extension.valueCanonical === 'string' && extension.valueCanonical.length > 0
          ? extension.valueCanonical
          : typeof extension.valueUri === 'string' && extension.valueUri.length > 0
            ? extension.valueUri
            : undefined;
        push('maximum', 'required', maxVs, false);
        continue;
      }
      if (!ADDITIONAL_BINDING_URLS.has(extension.url)) continue;
      const purpose = childValue(extension.extension, 'purpose', 'valueCode');
      const valueSet = childValue(extension.extension, 'valueSet', 'valueCanonical');
      const anyRepeat = childBoolean(extension.extension, 'any');
      const usageExts = Array.isArray(extension.extension)
        ? extension.extension.filter(sub => isRecord(sub) && sub.url === 'usage' && isRecord(sub.valueUsageContext))
            .map(sub => (sub as Record<string, unknown>).valueUsageContext)
        : [];
      if (usageExts.length > 0 && !usageListMatches(usageExts, activeUsageContexts, resource)) continue;
      push(purpose, resolvePurposeStrength(purpose), valueSet, anyRepeat);
    }
  }

  const nativeAdditional = elementDef.binding?.additional;
  if (Array.isArray(nativeAdditional)) {
    for (const entry of nativeAdditional) {
      if (!isRecord(entry)) continue;
      const purpose = typeof entry.purpose === 'string' ? entry.purpose : undefined;
      const valueSet = typeof entry.valueSet === 'string' ? entry.valueSet : undefined;
      const anyRepeat = entry.any === true;
      const usageList = Array.isArray(entry.usage) ? entry.usage : [];
      if (usageList.length > 0 && !usageListMatches(usageList, activeUsageContexts, resource)) continue;
      push(purpose, resolvePurposeStrength(purpose), valueSet, anyRepeat);
    }
  }

  return resolved;
}

/**
 * Extract executable additional conformance bindings from ElementDefinition:
 *  - R4 `tools/StructureDefinition/additional-binding` & `elementdefinition-maxValueSet`
 *  - R5 native `ElementDefinition.binding.additional[]` (filtered by `usage[]`)
 */
export function additionalBindingsForElement(
  elementDef: ElementDefinition,
  activeUsageContexts?: readonly TerminologyUsageContext[],
  resource?: unknown,
): Binding[] {
  const seen = new Set<string>();
  const bindings: Binding[] = [];
  for (const item of resolveAdditionalBindingsForElement(elementDef, activeUsageContexts, resource)) {
    const key = `${item.strength}|${item.valueSet}`;
    if (seen.has(key)) continue;
    seen.add(key);
    bindings.push({ strength: item.strength, valueSet: item.valueSet });
  }
  return bindings;
}

/**
 * FHIR UsageContext evaluation: multiple contexts sharing the same `code` are
 * OR'd, whereas distinct context types (`code`) are AND'd.
 */
function usageListMatches(
  requiredUsages: readonly unknown[],
  activeContexts: readonly TerminologyUsageContext[] | undefined,
  resource?: unknown,
): boolean {
  const groups = new Map<string, Array<Record<string, unknown>>>();
  for (const rawRequired of requiredUsages) {
    if (!isRecord(rawRequired) || !isRecord(rawRequired.code)) return false;
    const rawCode = typeof rawRequired.code.code === 'string' ? rawRequired.code.code : '';
    const reqCode = rawCode.toLowerCase();
    if (!reqCode) return false;
    const reqSystem = typeof rawRequired.code.system === 'string' ? rawRequired.code.system : '';
    const groupKey = `${reqSystem}|${reqCode}`;
    const bucket = groups.get(groupKey) ?? [];
    bucket.push(rawRequired);
    groups.set(groupKey, bucket);
  }
  if (groups.size === 0) return false;

  for (const bucket of groups.values()) {
    const groupMatched = bucket.some(rawRequired => singleUsageMatches(rawRequired, activeContexts, resource));
    if (!groupMatched) return false;
  }
  return true;
}

function singleUsageMatches(
  rawRequired: Record<string, unknown>,
  activeContexts: readonly TerminologyUsageContext[] | undefined,
  resource?: unknown,
): boolean {
  const codeObj = rawRequired.code as Record<string, unknown>;
  const rawCode = typeof codeObj.code === 'string' ? codeObj.code : '';
  const reqCode = rawCode.toLowerCase();
  const reqSystem = typeof codeObj.system === 'string' ? codeObj.system : undefined;

  if (resource && rawCode.includes('.') && resourceElementMatchesUsage(resource, rawCode, rawRequired)) {
    return true;
  }

  if (!activeContexts || activeContexts.length === 0) return false;
  return activeContexts.some(active => {
    if (active.code.code.toLowerCase() !== reqCode) return false;
    if (reqSystem && active.code.system && active.code.system !== reqSystem) return false;
    return usageValueMatchesCandidate(rawRequired, active as unknown as Record<string, unknown>, true);
  });
}

export interface TerminologyElementValidationParams {
  resource: unknown;
  elementDef: ElementDefinition;
  structureDef: StructureDefinition;
  getValueAtPath: (resource: unknown, path: string) => unknown;
  profileUrl?: string;
  fhirVersion: 'R4' | 'R5' | 'R6';
  sourceContext?: ProfileSourceContext;
}

interface TerminologyElementValidationDeps {
  valueSetCache: ValueSetCache;
  valueSetValidator: TerminologyValidationPort;
  slicePlanCache: TerminologySlicePlanCache;
  codeSystemReferenceLookupCache: CodeSystemReferenceLookupCache;
  ucumValidator: UcumCodeValidator;
  ucumVersion?: string;
  auditedCodeSystemKeys?: Set<string>;
}

const TARGET_VALIDATION_CONCURRENCY = 8;

function getPortOperationCache(port: object): AuditOperationCacheLike | undefined {
  return (port as { getOperationCache?: () => AuditOperationCacheLike }).getOperationCache?.();
}

export function wrapTerminologyPortForAudit(port: TerminologyValidationPort): TerminologyValidationPort {
  return createAuditedTerminologyPort(port, result => isVerifiedCodeSystemResult(result as CodeSystemValidationResult));
}

async function runChunked<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<R[]>,
): Promise<R[]> {
  if (items.length <= 1) {
    return items.length === 1 ? fn(items[0]) : [];
  }
  const results: R[] = [];
  for (let offset = 0; offset < items.length; offset += concurrency) {
    const chunkResults = await runAuditedOrderedParallel(items.slice(offset, offset + concurrency), item => fn(item));
    for (const chunk of chunkResults) results.push(...chunk);
  }
  return results;
}

export async function validateTerminologyElement(
  params: TerminologyElementValidationParams,
  deps: TerminologyElementValidationDeps,
): Promise<ValidationIssue[]> {
  const auditActive = isTerminologyAuditLogActive();
  const valueSetValidator = auditActive
    ? wrapTerminologyPortForAudit(deps.valueSetValidator)
    : deps.valueSetValidator;
  const { resource, elementDef, fhirVersion, sourceContext } = params;
  const rawBindingIssues = elementDef.binding
    ? await validateElementBinding(params, valueSetValidator, deps.slicePlanCache)
    : [];
  const path = elementDef.path;
  const language = asRecord(resource)?.language;
  const configuredLanguage = valueSetValidator.getResolutionConfig?.().displayLanguage;
  const displayLanguage = (typeof language === 'string' && language)
    ? language
    : (typeof configuredLanguage === 'string' && configuredLanguage ? configuredLanguage : undefined);
  const elementTypes = getElementTypeCodes(elementDef);
  const isChoiceElement = path.endsWith('[x]');
  const codeableTargets = elementTypes.includes('CodeableConcept')
    ? getValidationTargets(resource, path).filter(target => target.value !== null && target.value !== undefined)
    : [];
  const codingTargets = elementTypes.includes('Coding')
    ? getValidationTargets(resource, path).filter(target => target.value !== null && target.value !== undefined)
    : [];
  const needsBoundValueSets = rawBindingIssues.length > 0 || codeableTargets.length > 0 || codingTargets.length > 0;
  const boundValueSets = needsBoundValueSets ? await resolveBoundValueSets(params, deps) : [];
  rememberStructureBoundValueSets(params.structureDef, path, boundValueSets);
  const issues = [
    ...await enrichBindingOidSuggestions(
      filterBindingAuthorizedDisplayIssues(rawBindingIssues, boundValueSets, displayLanguage),
      deps,
      boundValueSets,
    ),
  ];

  if (codeableTargets.length > 0) {
    const extIssues = await runChunked(codeableTargets, TARGET_VALIDATION_CONCURRENCY, async (target) => {
      if (isChoiceElement && !target.fullPath.endsWith('CodeableConcept')) return [];
      const concept = asRecord(target.value);
      if (!Array.isArray(concept?.coding)) return [];
      const codingPath = `${target.fullPath}.coding`;
      if (deps.auditedCodeSystemKeys) {
        recordAuditedCodingKeys(deps.auditedCodeSystemKeys, concept.coding, codingPath, true);
      }
      const runExt = () => validateExternalCodeSystems(
        concept.coding,
        codingPath,
        valueSetValidator,
        fhirVersion,
        sourceContext,
        deps.valueSetCache,
        deps.codeSystemReferenceLookupCache,
        deps.ucumValidator,
        displayLanguage,
        deps.ucumVersion,
      );
      const rawIssues = auditActive
        ? await runWithTerminologyAuditPathScope({
            basePath: codingPath,
            isArray: true,
            nextIndex: 0,
            codingPathQueues: buildCodingPathQueues(concept.coding, codingPath, true),
          }, runExt)
        : await runExt();
      return appendBoundValueSetOidDiagnostics(concept.coding, codingPath, true, rawIssues, deps, boundValueSets);
    });
    issues.push(...filterExpansionAuthorizedDisplayIssues(extIssues, boundValueSets, displayLanguage));
  }
  if (codingTargets.length > 0) {
    const extIssues = await runChunked(codingTargets, TARGET_VALIDATION_CONCURRENCY, async (target) => {
      if (isChoiceElement && !target.fullPath.endsWith('Coding')) return [];
      const isArrayTarget = Array.isArray(target.value);
      if (deps.auditedCodeSystemKeys) {
        recordAuditedCodingKeys(
          deps.auditedCodeSystemKeys,
          Array.isArray(target.value) ? target.value : [target.value],
          target.fullPath,
          isArrayTarget,
        );
      }
      const runExt = () => validateExternalCodeSystems(
        target.value,
        target.fullPath,
        valueSetValidator,
        fhirVersion,
        sourceContext,
        deps.valueSetCache,
        deps.codeSystemReferenceLookupCache,
        deps.ucumValidator,
        displayLanguage,
        deps.ucumVersion,
      );
      const rawIssues = auditActive
        ? await runWithTerminologyAuditPathScope({
            basePath: target.fullPath,
            isArray: isArrayTarget,
            nextIndex: 0,
            codingPathQueues: buildCodingPathQueues(
              Array.isArray(target.value) ? target.value : [target.value],
              target.fullPath,
              isArrayTarget,
            ),
          }, runExt)
        : await runExt();
      return appendBoundValueSetOidDiagnostics([target.value], target.fullPath, isArrayTarget, rawIssues, deps, boundValueSets);
    });
    issues.push(...filterExpansionAuthorizedDisplayIssues(extIssues, boundValueSets, displayLanguage));
  }

  if (elementTypes.some((type) => UCUM_BEARING_TYPES.has(type))) {
    issues.push(...validateUcumAtPath(resource, elementDef, path, deps.ucumValidator, deps.ucumVersion));
  }
  return reconcileInvocationDisplayUnknowns(deps.valueSetValidator, issues, fhirVersion, displayLanguage);
}

async function validateElementBinding(
  params: TerminologyElementValidationParams,
  valueSetValidator: TerminologyBindingValidationPort,
  slicePlanCache: TerminologySlicePlanCache,
): Promise<ValidationIssue[]> {
  const { resource, elementDef, structureDef, getValueAtPath } = params;
  const path = elementDef.path;
  // Logical models use an absolute URI in StructureDefinition.type to name the
  // logical type rather than a code from http://hl7.org/fhir/ValueSet/defined-types.
  if (
    path === 'StructureDefinition.type'
    && asRecord(resource)?.kind === 'logical'
    && typeof asRecord(resource)?.type === 'string'
    && /^https?:\/\//i.test(asRecord(resource)!.type as string)
  ) {
    return [];
  }
  if (discriminatesItsSliceByBinding(elementDef, structureDef)) return [];
  const sliceSelection = selectSliceScopedValues(resource, elementDef, structureDef, getValueAtPath, slicePlanCache);
  if (sliceSelection?.issues) return sliceSelection.issues;
  if (sliceSelection && !sliceSelection.hasMatchingSliceElements) return [];
  const targets = sliceSelection
    ? []
    : getValidationTargets(resource, path)
      .filter((target) => target.value !== null && target.value !== undefined)
      .filter((target) => shouldValidateBindingForValue(elementDef, target.value));
  const value = sliceSelection
    ? sliceSelection.values.length === 0
      ? undefined
      : sliceSelection.values.length === 1
        ? sliceSelection.values[0]
        : sliceSelection.values
    : getValueAtPath(resource, path);

  if (elementDef.binding?.strength === 'required' && (elementDef.min ?? 0) > 0) {
    const missing =
      targets.length === 0 &&
      (value === null || value === undefined) &&
      shouldValidateRequired(resource, path) &&
      (sliceSelection ? isChildOfSlice(elementDef.id) : isDirectResourceElementPath(path, getResourceType(resource, structureDef)));
    if (missing) return [createMissingRequiredBindingIssue(params)];
  }

  if (
    targets.length === 0
    && (value === null || value === undefined || !shouldValidateBindingForValue(elementDef, value))
  ) {
    return [];
  }

  const runGroupBuckets = await buildGroupValidator(params, valueSetValidator, slicePlanCache);
  if (targets.length > 0) {
    const groups = new Map<string, Array<{ candidate: unknown; path: string }>>();
    for (const target of targets) {
      const groupKey = target.contextPath || '';
      const entries = groups.get(groupKey) ?? [];
      for (const candidate of selectValuesForBinding(elementDef, target.value, structureDef, slicePlanCache)) {
        if (shouldSuppressNonRequiredBindingForOwnFixedPattern(elementDef, candidate)) continue;
        entries.push({ candidate, path: target.fullPath });
      }
      if (entries.length > 0) groups.set(groupKey, entries);
    }
    return runChunked(
      [...groups.values()],
      TARGET_VALIDATION_CONCURRENCY,
      async group => (await runGroupBuckets(group)).flat(),
    );
  }
  if (value === null || value === undefined || !shouldValidateBindingForValue(elementDef, value)) return [];

  const locatedEntries: Array<{ candidate: unknown; path: string }> = [];
  const located = sliceSelection
    ? sliceSelection.values.map((sliceValue, index) => ({ value: sliceValue, path: sliceSelection.paths[index] ?? path }))
    : [{ value, path }];
  for (const target of located) {
    if (!shouldValidateBindingForValue(elementDef, target.value)) continue;
    for (const candidate of selectValuesForBinding(elementDef, target.value, structureDef, slicePlanCache)) {
      if (shouldSuppressNonRequiredBindingForOwnFixedPattern(elementDef, candidate)) continue;
      locatedEntries.push({ candidate, path: target.path });
    }
  }
  if (locatedEntries.length === 0) return [];
  const perCandidateIssues = await runGroupBuckets(locatedEntries);
  return [
    ...applyValueSetSliceMembershipPolicy(elementDef, structureDef, perCandidateIssues, slicePlanCache),
  ];
}

interface PinnedAdditionalBinding {
  readonly spec: ResolvedAdditionalBinding;
  readonly binding: Binding;
  readonly containedValueSet?: ValueSet;
}

async function buildGroupValidator(
  params: TerminologyElementValidationParams,
  valueSetValidator: TerminologyBindingValidationPort,
  slicePlanCache: TerminologySlicePlanCache,
) {
  const { elementDef, structureDef, profileUrl, fhirVersion } = params;
  const resourceType = getResourceType(params.resource, structureDef);
  const language = asRecord(params.resource)?.language;
  const configuredLanguage = valueSetValidator.getResolutionConfig?.().displayLanguage;
  const displayLanguage = (typeof language === 'string' && language)
    ? language
    : (typeof configuredLanguage === 'string' && configuredLanguage ? configuredLanguage : undefined);
  // The owning package and its dependencies pin actual ValueSet resource versions.
  const pinBinding = valueSetValidator.pinBindingToProfile?.bind(valueSetValidator) ?? pinBindingToDependencyPins;
  const effectiveBinding = await pinBinding(
    elementDef.binding,
    structureDef,
    fhirVersion,
  );
  const resolvedSpecs = resolveAdditionalBindingsForElement(
    elementDef,
    valueSetValidator.getResolutionConfig?.().usageContexts,
    params.resource,
  );
  const additionalBindings: PinnedAdditionalBinding[] = await Promise.all(
    resolvedSpecs.map(async spec => {
      const pinned = (await pinBinding(
        { strength: spec.strength, valueSet: spec.valueSet },
        structureDef,
        fhirVersion,
      )) ?? { strength: spec.strength, valueSet: spec.valueSet };
      return {
        spec,
        binding: pinned,
        containedValueSet: resolveContainedValueSet(structureDef, pinned.valueSet) ?? undefined,
      };
    }),
  );
  const containedValueSet = resolveContainedValueSet(structureDef, effectiveBinding?.valueSet) ?? undefined;
  const operationCache = getPortOperationCache(valueSetValidator);

  async function evaluateAdditionalOnCandidate(
    candidate: unknown,
    path: string,
    entry: PinnedAdditionalBinding,
  ): Promise<ValidationIssue[]> {
    const vsUrl = entry.binding.valueSet ?? entry.spec.valueSet;
    if (isCodeableConceptWithoutCodeValue(candidate)) {
      if (
        entry.spec.purpose === 'maximum'
        && effectiveBinding?.strength !== 'required'
        && effectiveBinding?.strength !== 'extensible'
      ) {
        return [];
      }
      if (entry.binding.strength === 'required') {
        const maxSuffix = entry.spec.purpose === 'maximum' && effectiveBinding?.valueSet
          ? ` (max value set ${effectiveBinding.valueSet})`
          : '';
        return [createTerminologyIssue({
          severity: 'error',
          code: 'terminology-binding-required',
          message: `No code provided, and a code must be provided from the value set ${vsUrl}${maxSuffix}`,
          path,
          resourceType,
          profile: profileUrl,
          details: {
            valueSet: vsUrl,
            bindingStrength: 'required',
            additionalBindingPurpose: entry.spec.purpose,
          },
        })];
      }
    }
    const implicitMatch = vsUrl.match(IMPLICIT_ALL_CODES_VS_RE);
    if (implicitMatch) {
      const implicitIssue = evaluateImplicitAllCodesBinding(
        candidate,
        implicitMatch[1],
        vsUrl,
        entry.binding.strength,
        entry.spec.purpose,
        path,
        resourceType,
        profileUrl,
      );
      if (implicitIssue) {
        recordImplicitBindingAudit(candidate, path, vsUrl, entry.binding.strength, entry.spec.purpose, implicitIssue.message);
        return [implicitIssue];
      }
    }
    return runAuditedBindingCheck(valueSetValidator, operationCache, candidate, entry.binding, path, {
      profileUrl,
      fhirVersion,
      unverifiedSeverity: 'warning',
      displayLanguage,
      containedValueSet: entry.containedValueSet,
      isAdditionalBinding: true,
    }, entry.spec.purpose);
  }

  return async function runGroupBuckets(
    entries: ReadonlyArray<{ candidate: unknown; path: string }>,
  ): Promise<ValidationIssue[][]> {
    const buckets: ValidationIssue[][] = entries.map(() => []);
    const primaryResults = await runAuditedOrderedParallel(entries, async ({ candidate, path }) => {
      const primary = await runAuditedBindingCheck(valueSetValidator, operationCache, candidate, effectiveBinding, path, {
        profileUrl,
        fhirVersion,
        displayLanguage,
        containedValueSet,
      });
      return shouldSuppressValueSetSliceMembershipIssue(elementDef, structureDef, primary, slicePlanCache)
        ? []
        : primary;
    });
    const maximumErrorByCandidate = new Array<boolean>(entries.length).fill(false);

    for (const addEntry of additionalBindings) {
      const candidateAddIssues = await runAuditedOrderedParallel(
        entries,
        ({ candidate, path }) => evaluateAdditionalOnCandidate(candidate, path, addEntry),
      );
      if (addEntry.spec.any && entries.length > 0) {
        const anySatisfied = candidateAddIssues.some(
          list => !list.some(isBindingMembershipViolation),
        );
        let emittedFailure = false;
        for (let idx = 0; idx < entries.length; idx++) {
          const nonMembership = candidateAddIssues[idx].filter(i => !isBindingMembershipViolation(i));
          buckets[idx].push(...nonMembership);
          if (!anySatisfied && !emittedFailure) {
            const membership = candidateAddIssues[idx].filter(isBindingMembershipViolation);
            if (membership.length > 0) {
              buckets[idx].push(...membership);
              if (addEntry.spec.purpose === 'maximum' && membership.some(i => i.severity === 'error')) {
                maximumErrorByCandidate[idx] = true;
              }
              emittedFailure = true;
            }
          }
        }
      } else {
        for (let idx = 0; idx < entries.length; idx++) {
          buckets[idx].push(...candidateAddIssues[idx]);
          if (
            addEntry.spec.purpose === 'maximum'
            && candidateAddIssues[idx].some(i => isBindingMembershipViolation(i) && i.severity === 'error')
          ) {
            maximumErrorByCandidate[idx] = true;
          }
        }
      }
    }

    return buckets.map((addList, idx) => {
      const primary = maximumErrorByCandidate[idx]
        ? primaryResults[idx].filter(i => !isWeakerPrimaryBindingViolation(i))
        : primaryResults[idx];
      return [...primary, ...addList];
    });
  };
}

function isCodeableConceptWithoutCodeValue(value: unknown): boolean {
  if (!isRecord(value) || Object.keys(value).length === 0) return false;
  if ('system' in value || 'code' in value || 'value' in value) return false;
  return !Array.isArray(value.coding)
    || !value.coding.some(coding => isRecord(coding) && typeof coding.code === 'string' && coding.code.length > 0);
}

function evaluateImplicitAllCodesBinding(
  candidate: unknown,
  implicitSystem: string,
  valueSetUrl: string,
  strength: Binding['strength'],
  purpose: string,
  path: string,
  resourceType: string,
  profileUrl: string | undefined,
): ValidationIssue | null {
  if (strength === 'example' || typeof candidate === 'string') return null;
  const codings = extractActualCodings(candidate);
  if (codings.length === 0) return null;
  const anyMatchesSystem = codings.some(
    c => typeof c.system === 'string' && codeSystemCanonicalsEquivalent(c.system, implicitSystem),
  );
  if (anyMatchesSystem) return null;
  const first = codings[0];
  if (isRecord(candidate) && !Array.isArray(candidate.coding) && !first.system) {
    return null;
  }
  const severity: ValidationIssue['severity'] =
    strength === 'required' ? 'error' : strength === 'extensible' ? 'warning' : 'information';
  const issueCode =
    strength === 'required'
      ? 'terminology-binding-required'
      : strength === 'extensible'
        ? 'terminology-binding-extensible'
        : 'terminology-binding-preferred';
  return createTerminologyIssue({
    severity,
    code: issueCode,
    message: first.system
      ? `Code '${first.code}' from system '${first.system}' is not in value set '${valueSetUrl}' (binding strength: ${strength})`
      : `Code '${first.code}' has no system and is not in value set '${valueSetUrl}' (binding strength: ${strength})`,
    path,
    resourceType,
    profile: profileUrl,
    details: {
      code: first.code,
      ...(first.system ? { system: first.system } : {}),
      valueSet: valueSetUrl,
      bindingStrength: strength,
      additionalBindingPurpose: purpose,
    },
  });
}

/**
 * An optional slice told apart by this element's own required binding
 * (BALP's agent:user by its type) holds exactly the instances whose code is
 * in the value set, so the binding cannot fail inside the slice, and the
 * reference validator never applies it to the instances outside. A required
 * slice keeps the binding check, which stands in for the missing slice.
 */
function discriminatesItsSliceByBinding(elementDef: ElementDefinition, structureDef: StructureDefinition): boolean {
  if (elementDef.binding?.strength !== 'required') return false;
  if (Object.keys(elementDef).some(key => key.startsWith('fixed') || key.startsWith('pattern'))) return false;
  const segments = elementDef.id?.split('.') ?? [];
  const sliceIndex = segments.findLastIndex(segment => segment.includes(':'));
  if (sliceIndex < 1) return false;
  const sliceId = segments.slice(0, sliceIndex + 1).join('.');
  const elements = structureDef.snapshot?.element ?? [];
  if ((elements.find(element => element.id === sliceId)?.min ?? 0) > 0) return false;
  const baseId = sliceId.slice(0, sliceId.lastIndexOf(':'));
  const relative = segments.slice(sliceIndex + 1).map(segment => segment.split(':')[0]).join('.') || '$this';
  const discriminators = elements.find(element => element.id === baseId)?.slicing?.discriminator ?? [];
  return discriminators.some(({ type, path }) => (type === 'value' || type === 'pattern') && (path || '$this') === relative);
}

/**
 * Inside a slice the element is missing only where its parent is the slice
 * itself: a deeper parent (CCRR's nested action's condition, for `kind`) may
 * be absent from every instance of the slice, and then nothing is missing.
 */
function isChildOfSlice(id: string | undefined): boolean {
  const segments = id?.split('.') ?? [];
  return segments.length >= 2 && segments[segments.length - 2].includes(':');
}

function createMissingRequiredBindingIssue(params: TerminologyElementValidationParams): ValidationIssue {
  const { resource, elementDef, structureDef, profileUrl } = params;
  const path = elementDef.path;
  const resourceType = getResourceType(resource, structureDef);
  const message = `Required binding for '${path}' is missing (binding strength: required)`;
  const details = { bindingStrength: 'required', fieldPath: path };
  return {
    id: computeValidationIssueId({
      aspect: 'terminology',
      severity: 'error',
      code: 'binding-required-missing',
      path,
      resourceType,
      message,
      profile: profileUrl,
      details,
    }),
    aspect: 'terminology',
    severity: 'error',
    code: 'binding-required-missing',
    message,
    path,
    resourceType,
    timestamp: new Date().toISOString(),
    profile: profileUrl,
    details,
  };
}

async function resolveBoundValueSets(
  params: TerminologyElementValidationParams,
  deps: TerminologyElementValidationDeps,
): Promise<ValueSet[]> {
  try {
    const { elementDef, structureDef, fhirVersion, resource } = params;
    if (!elementDef.binding) return [];
    const pinBinding = deps.valueSetValidator.pinBindingToProfile?.bind(deps.valueSetValidator) ?? pinBindingToDependencyPins;
    const rawBindings = [
      elementDef.binding,
      ...additionalBindingsForElement(elementDef, deps.valueSetValidator.getResolutionConfig?.().usageContexts, resource),
    ];
    const pinnedBindings = await Promise.all(rawBindings.map(async b => (await pinBinding(b, structureDef, fhirVersion)) ?? b));
    const packageLoader = deps.valueSetValidator.getDefinitionLookup?.()?.packageLoader;
    const resolved: ValueSet[] = [];
    const seenUrls = new Set<string>();

    for (const binding of pinnedBindings) {
      const ref = binding?.valueSet;
      if (!ref || seenUrls.has(ref)) continue;
      seenUrls.add(ref);
      if (ref.startsWith('#')) {
        const contained = resolveContainedValueSet(structureDef, ref);
        if (contained) resolved.push(contained);
        continue;
      }
      const cached = deps.valueSetCache.getValueSetFile(ref) ?? deps.valueSetCache.getValueSetFile(ref.split('|')[0]);
      if (cached) {
        resolved.push(cached);
        continue;
      }
      if (typeof packageLoader?.loadValueSetResource === 'function') {
        const loaded = await packageLoader.loadValueSetResource(ref, fhirVersion).catch(() => null);
        if (loaded) resolved.push(loaded);
      }
    }
    return resolved;
  } catch {
    return [];
  }
}

function filterBindingAuthorizedDisplayIssues(
  issues: ValidationIssue[],
  boundValueSets: readonly ValueSet[],
  displayLanguage?: string,
): ValidationIssue[] {
  if (issues.length === 0 || boundValueSets.length === 0) return issues;
  const hasMembershipRejection = issues.some(issue =>
    issue.code === 'terminology-binding-required'
    || issue.code === 'terminology-binding-extensible'
    || issue.code === 'terminology-binding-preferred'
    || issue.code === 'terminology-code-invalid'
    || issue.code === 'terminology-code-system-version-mismatch',
  );
  if (hasMembershipRejection) return issues;
  return filterExpansionAuthorizedDisplayIssues(issues, boundValueSets, displayLanguage);
}

async function enrichBindingOidSuggestions(
  issues: ValidationIssue[],
  deps: TerminologyElementValidationDeps,
  boundValueSets: readonly ValueSet[],
): Promise<ValidationIssue[]> {
  if (issues.length === 0) return issues;
  const directories = deps.valueSetValidator.getDefinitionLookup?.().packageLoader.getPackageDirectories() ?? [];
  const out: ValidationIssue[] = [];
  for (const issue of issues) {
    if (
      (issue.code === 'terminology-binding-required'
        || issue.code === 'terminology-binding-extensible'
        || issue.code === 'terminology-binding-preferred')
      && isRecord(issue.details)
      && typeof issue.details.system === 'string'
      && issue.details.system.startsWith('urn:oid:')
      && !issue.details.suggestedSystem
    ) {
      const system = issue.details.system;
      const canonicals = await canonicalsForCodeSystemOid(system, directories, boundValueSets);
      if (canonicals.length > 0) {
        const single = canonicals.length === 1 ? canonicals[0] : undefined;
        const hint = single
          ? `Replace Coding.system '${system}' with canonical CodeSystem URL '${single}'.`
          : `Replace Coding.system '${system}' with the intended canonical CodeSystem URL (${canonicals.join(', ')}).`;
        out.push({
          ...issue,
          message: single ? `${issue.message}; use canonical CodeSystem URL '${single}' instead of OID '${system}'` : issue.message,
          details: {
            ...issue.details,
            canonicals,
            ...(single ? { suggestedSystem: single } : {}),
            fixHint: hint,
          },
        });
        continue;
      }
    }
    out.push(issue);
  }
  return out;
}

async function appendBoundValueSetOidDiagnostics(
  codings: readonly unknown[],
  basePath: string,
  isArrayInput: boolean,
  existingIssues: ValidationIssue[],
  deps: TerminologyElementValidationDeps,
  boundValueSets: readonly ValueSet[],
): Promise<ValidationIssue[]> {
  if (boundValueSets.length === 0) return existingIssues;
  const directories = deps.valueSetValidator.getDefinitionLookup?.().packageLoader.getPackageDirectories() ?? [];
  const out = [...existingIssues];
  for (let i = 0; i < codings.length; i++) {
    const coding = asRecord(codings[i]);
    if (!coding || typeof coding.system !== 'string' || !coding.system.startsWith('urn:oid:')) continue;
    const systemPath = isArrayInput ? `${basePath}[${i}].system` : `${basePath}.system`;
    if (out.some(issue => issue.code === 'terminology-code-system-oid-not-canonical' && issue.path === systemPath)) {
      continue;
    }
    const canonicals = await canonicalsForCodeSystemOid(coding.system, directories, boundValueSets);
    if (canonicals.length === 0) continue;
    const single = canonicals.length === 1 ? canonicals[0] : undefined;
    const code = typeof coding.code === 'string' ? coding.code : undefined;
    out.push(createTerminologyIssue({
      severity: 'warning',
      code: 'terminology-code-system-oid-not-canonical',
      message: single
        ? `Coding.system '${coding.system}' uses an OID identifier instead of canonical CodeSystem URL '${single}'`
        : `Coding.system '${coding.system}' uses an OID identifier matching multiple canonical CodeSystem URLs (${canonicals.join(', ')})`,
      path: systemPath,
      details: {
        ...(code ? { code } : {}),
        system: coding.system,
        canonicals,
        ...(single ? { suggestedSystem: single } : {}),
        reason: 'coding-system-oid-has-canonical',
        fixHint: single
          ? `Replace Coding.system '${coding.system}' with canonical CodeSystem URL '${single}'.`
          : `Replace Coding.system '${coding.system}' with the intended canonical CodeSystem URL (${canonicals.join(', ')}).`,
      },
    }));
  }
  return out;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function recordAuditedCodingKeys(
  target: Set<string>,
  codings: readonly unknown[],
  basePath: string,
  isArray: boolean,
): void {
  for (let i = 0; i < codings.length; i++) {
    const rec = asRecord(codings[i]);
    if (!rec || typeof rec.system !== 'string' || typeof rec.code !== 'string') continue;
    target.add(`${isArray ? `${basePath}[${i}]` : basePath}|${rec.system}|${rec.code}`);
  }
}

function runAuditedBindingCheck(
  valueSetValidator: TerminologyBindingValidationPort,
  operationCache: AuditOperationCacheLike | undefined,
  candidate: unknown,
  binding: Binding | undefined,
  path: string,
  options: Parameters<TerminologyBindingValidationPort['validateBinding']>[3],
  bindingPurpose?: string,
): Promise<ValidationIssue[]> {
  if (!isTerminologyAuditLogActive() || !binding?.valueSet || binding.strength === 'example') {
    return valueSetValidator.validateBinding(candidate, binding, path, options);
  }
  const vsCache = (valueSetValidator as TerminologyValidationPort).getDefinitionLookup?.()?.cache;
  const cachedExpansion = vsCache?.sourceContexts.run(
    options?.fhirVersion,
    () => vsCache.getExpandedCodesForMembership(binding.valueSet!),
  );
  return runAuditedBindingEvaluation({
    candidate,
    valueSet: binding.valueSet,
    bindingStrength: binding.strength,
    bindingPurpose,
    path,
    operationCache,
    wasLocalExpansionCached: Boolean(cachedExpansion && cachedExpansion.size > 0),
    execute: () => valueSetValidator.validateBinding(candidate, binding, path, options),
    runWithEvidenceCollector: withTerminologyBindingEvidenceCollector,
    forwardEvidence: recordTerminologyBindingEvidence,
    canonicalsEquivalent: codeSystemCanonicalsEquivalent,
  });
}

function recordImplicitBindingAudit(
  candidate: unknown,
  path: string,
  valueSet: string,
  bindingStrength: Binding['strength'],
  bindingPurpose: string,
  message: string,
): void {
  if (!isTerminologyAuditLogActive()) return;
  const first = extractAuditCodeInfos(candidate)[0];
  if (!first) return;
  recordTerminologyAuditEntry({
    path: first.codingIndex !== undefined ? `${path}.coding[${first.codingIndex}]` : path,
    ...(first.system ? { system: first.system } : {}),
    ...(first.version ? { version: first.version } : {}),
    code: first.code,
    ...(first.display !== undefined ? { display: first.display } : {}),
    valueSet,
    bindingStrength,
    bindingPurpose,
    source: 'local-expansion',
    outcome: 'invalid',
    durationMs: 0,
    message,
  });
}
