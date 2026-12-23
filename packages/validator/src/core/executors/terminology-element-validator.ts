import { computeValidationIssueId, type ValidationIssue } from '@records-fhir/validation-types';
import { getValidationTargets, shouldValidateRequired } from '../../business-rules/index.js';
import { pinBindingToDependencyPins } from './terminology-binding-dependency-pins.js';
import { applyValueSetSliceMembershipPolicy, selectSliceScopedValues, selectValuesForBinding, shouldSuppressNonRequiredBindingForOwnFixedPattern, shouldSuppressValueSetSliceMembershipIssue, shouldValidateBindingForValue, UCUM_BEARING_TYPES, validateUcumAtPath, type TerminologySlicePlanCache } from './terminology-binding-selection.js';
import { validateExternalCodeSystems, type CodeSystemReferenceLookupCache } from './terminology-code-system-reference-rules.js';
import { getElementTypeCodes, getResourceType, isDirectResourceElementPath } from './terminology-code-system-result-issues.js';
import { reconcileInvocationDisplayUnknowns, type TerminologyBindingValidationPort, type TerminologyValidationPort } from './terminology-translation-rules.js';
import type { Binding, ElementDefinition, StructureDefinition } from '../structure-definition-types.js';
import type { ProfileSourceContext } from '../../persistence/index.js';
import { filterExpansionAuthorizedDisplayIssues, resolveContainedValueSet } from '../../validators/terminology-api-cache.js';
import type { UcumCodeValidator } from '../../validators/ucum-validator.js';
import type { ValueSetCache } from '../../validators/valueset-cache.js';
import type { TerminologyUsageContext } from '../../validators/valueset-types.js';

const ADDITIONAL_BINDING_URLS = new Set([
  'http://hl7.org/fhir/tools/StructureDefinition/additional-binding',
  'http://hl7.org/fhir/5.0/StructureDefinition/extension-ElementDefinition.binding.additional',
]);

const PURPOSE_TO_STRENGTH: Record<string, Binding['strength'] | undefined> = {
  required: 'required',
  extensible: 'extensible',
  preferred: 'preferred',
};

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

/**
 * Extract executable additional conformance bindings from ElementDefinition:
 *  - R4 `tools/StructureDefinition/additional-binding` extensions
 *  - R5 native `ElementDefinition.binding.additional[]` (filtered by `usage[]`
 *    against the caller's declared `usageContexts`)
 */
export function additionalBindingsForElement(
  elementDef: ElementDefinition,
  activeUsageContexts?: readonly TerminologyUsageContext[],
  resource?: unknown,
): Binding[] {
  const seen = new Set<string>();
  const bindings: Binding[] = [];
  const push = (strength: Binding['strength'] | undefined, valueSet: string | undefined) => {
    if (!strength || !valueSet) return;
    const key = `${strength}|${valueSet}`;
    if (seen.has(key)) return;
    seen.add(key);
    bindings.push({ strength, valueSet });
  };

  const extensions = elementDef.binding?.extension;
  if (Array.isArray(extensions)) {
    for (const extension of extensions) {
      if (!isRecord(extension) || typeof extension.url !== 'string' || !ADDITIONAL_BINDING_URLS.has(extension.url)) continue;
      const purpose = childValue(extension.extension, 'purpose', 'valueCode');
      const valueSet = childValue(extension.extension, 'valueSet', 'valueCanonical');
      const usageExts = Array.isArray(extension.extension)
        ? extension.extension.filter(sub => isRecord(sub) && sub.url === 'usage' && isRecord(sub.valueUsageContext))
            .map(sub => (sub as Record<string, unknown>).valueUsageContext)
        : [];
      if (usageExts.length > 0 && !usageListMatches(usageExts, activeUsageContexts, resource)) continue;
      push(resolvePurposeStrength(purpose), valueSet);
    }
  }

  const nativeAdditional = elementDef.binding?.additional;
  if (Array.isArray(nativeAdditional)) {
    for (const entry of nativeAdditional) {
      if (!isRecord(entry)) continue;
      const purpose = typeof entry.purpose === 'string' ? entry.purpose : undefined;
      const valueSet = typeof entry.valueSet === 'string' ? entry.valueSet : undefined;
      const usageList = Array.isArray(entry.usage) ? entry.usage : [];
      if (usageList.length > 0 && !usageListMatches(usageList, activeUsageContexts, resource)) continue;
      push(resolvePurposeStrength(purpose), valueSet);
    }
  }

  return bindings;
}

function usageListMatches(
  requiredUsages: readonly unknown[],
  activeContexts: readonly TerminologyUsageContext[] | undefined,
  resource?: unknown,
): boolean {
  return requiredUsages.some(rawRequired => {
    if (!isRecord(rawRequired) || !isRecord(rawRequired.code)) return false;
    const rawCode = typeof rawRequired.code.code === 'string' ? rawRequired.code.code : '';
    const reqCode = rawCode.toLowerCase();
    const reqSystem = typeof rawRequired.code.system === 'string' ? rawRequired.code.system : undefined;
    if (!reqCode) return false;
    const reqValues = extractConceptCodings(rawRequired.valueCodeableConcept);

    if (resource && rawCode.includes('.') && resourceElementMatchesUsage(resource, rawCode, reqValues)) {
      return true;
    }

    if (!activeContexts || activeContexts.length === 0) return false;
    return activeContexts.some(active => {
      if (active.code.code.toLowerCase() !== reqCode) return false;
      if (reqSystem && active.code.system && active.code.system !== reqSystem) return false;
      if (reqValues.length === 0) return true;
      const activeValues = extractConceptCodings(active.valueCodeableConcept);
      return reqValues.some(rv => activeValues.some(av =>
        av.code.toLowerCase() === rv.code.toLowerCase()
        && (!rv.system || !av.system || av.system === rv.system),
      ));
    });
  });
}

function resourceElementMatchesUsage(
  resource: unknown,
  elementPath: string,
  reqValues: ReadonlyArray<{ system?: string; code: string }>,
): boolean {
  if (!isRecord(resource) || typeof resource.resourceType !== 'string') return false;
  const segments = elementPath.split('.');
  if (segments.length < 2 || segments[0] !== resource.resourceType) return false;
  let current: unknown[] = [resource];
  for (let i = 1; i < segments.length; i++) {
    const seg = segments[i];
    const next: unknown[] = [];
    for (const item of current) {
      if (!isRecord(item) || !Object.hasOwn(item, seg)) continue;
      const val = item[seg];
      if (Array.isArray(val)) next.push(...val);
      else if (val !== undefined && val !== null) next.push(val);
    }
    current = next;
    if (current.length === 0) return false;
  }
  if (reqValues.length === 0) return true;
  const actualCodings: Array<{ system?: string; code: string }> = [];
  for (const item of current) {
    if (typeof item === 'string') actualCodings.push({ code: item });
    else if (isRecord(item) && typeof item.code === 'string') {
      actualCodings.push({ ...(typeof item.system === 'string' ? { system: item.system } : {}), code: item.code });
    } else {
      actualCodings.push(...extractConceptCodings(item));
    }
  }
  return reqValues.some(rv => actualCodings.some(av =>
    av.code.toLowerCase() === rv.code.toLowerCase()
    && (!rv.system || !av.system || av.system === rv.system),
  ));
}

function extractConceptCodings(value: unknown): Array<{ system?: string; code: string }> {
  if (!isRecord(value) || !Array.isArray(value.coding)) return [];
  const out: Array<{ system?: string; code: string }> = [];
  for (const c of value.coding) {
    if (isRecord(c) && typeof c.code === 'string' && c.code.length > 0) {
      out.push({ ...(typeof c.system === 'string' ? { system: c.system } : {}), code: c.code });
    }
  }
  return out;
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
}

const TARGET_VALIDATION_CONCURRENCY = 8;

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
    const chunkResults = await Promise.all(items.slice(offset, offset + concurrency).map(fn));
    for (const chunk of chunkResults) results.push(...chunk);
  }
  return results;
}

export async function validateTerminologyElement(
  params: TerminologyElementValidationParams,
  deps: TerminologyElementValidationDeps,
): Promise<ValidationIssue[]> {
  const { resource, elementDef, fhirVersion, sourceContext } = params;
  const issues = elementDef.binding
    ? await validateElementBinding(params, deps.valueSetValidator, deps.slicePlanCache)
    : [];
  const path = elementDef.path;
  const language = asRecord(resource)?.language;
  const configuredLanguage = deps.valueSetValidator.getResolutionConfig?.().displayLanguage;
  const displayLanguage = (typeof language === 'string' && language)
    ? language
    : (typeof configuredLanguage === 'string' && configuredLanguage ? configuredLanguage : undefined);
  const elementTypes = getElementTypeCodes(elementDef);
  const isChoiceElement = path.endsWith('[x]');
  const containedBoundValueSet = resolveContainedValueSet(params.structureDef, elementDef.binding?.valueSet);

  if (elementTypes.includes('CodeableConcept')) {
    const targets = getValidationTargets(resource, path).filter(
      (target) => target.value !== null && target.value !== undefined,
    );
    const extIssues = await runChunked(targets, TARGET_VALIDATION_CONCURRENCY, async (target) => {
      if (isChoiceElement && !target.fullPath.endsWith('CodeableConcept')) return [];
      const concept = asRecord(target.value);
      if (!Array.isArray(concept?.coding)) return [];
      return validateExternalCodeSystems(
        concept.coding,
        `${target.fullPath}.coding`,
        deps.valueSetValidator,
        fhirVersion,
        sourceContext,
        deps.valueSetCache,
        deps.codeSystemReferenceLookupCache,
        deps.ucumValidator,
        displayLanguage,
        deps.ucumVersion,
      );
    });
    issues.push(...filterExpansionAuthorizedDisplayIssues(extIssues, containedBoundValueSet, displayLanguage));
  }
  if (elementTypes.includes('Coding')) {
    const targets = getValidationTargets(resource, path).filter(
      (target) => target.value !== null && target.value !== undefined,
    );
    const extIssues = await runChunked(targets, TARGET_VALIDATION_CONCURRENCY, async (target) => {
      if (isChoiceElement && !target.fullPath.endsWith('Coding')) return [];
      return validateExternalCodeSystems(
        target.value,
        target.fullPath,
        deps.valueSetValidator,
        fhirVersion,
        sourceContext,
        deps.valueSetCache,
        deps.codeSystemReferenceLookupCache,
        deps.ucumValidator,
        displayLanguage,
        deps.ucumVersion,
      );
    });
    issues.push(...filterExpansionAuthorizedDisplayIssues(extIssues, containedBoundValueSet, displayLanguage));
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

  const validateCandidate = await createCandidateBindingValidator(params, valueSetValidator, slicePlanCache);
  if (targets.length > 0) {
    return runChunked(targets, TARGET_VALIDATION_CONCURRENCY, async (target) => {
      const targetIssues: ValidationIssue[] = [];
      for (const candidate of selectValuesForBinding(elementDef, target.value, structureDef, slicePlanCache)) {
        if (shouldSuppressNonRequiredBindingForOwnFixedPattern(elementDef, candidate)) continue;
        targetIssues.push(...(await validateCandidate(candidate, target.fullPath)));
      }
      return targetIssues;
    });
  }
  if (value === null || value === undefined || !shouldValidateBindingForValue(elementDef, value)) return [];

  const perCandidateIssues: ValidationIssue[][] = [];
  const located = sliceSelection
    ? sliceSelection.values.map((sliceValue, index) => ({ value: sliceValue, path: sliceSelection.paths[index] ?? path }))
    : [{ value, path }];
  for (const target of located) {
    if (!shouldValidateBindingForValue(elementDef, target.value)) continue;
    for (const candidate of selectValuesForBinding(elementDef, target.value, structureDef, slicePlanCache)) {
      if (shouldSuppressNonRequiredBindingForOwnFixedPattern(elementDef, candidate)) continue;
      perCandidateIssues.push(await validateCandidate(candidate, target.path));
    }
  }
  return [
    ...applyValueSetSliceMembershipPolicy(elementDef, structureDef, perCandidateIssues, slicePlanCache),
  ];
}

async function createCandidateBindingValidator(
  params: TerminologyElementValidationParams,
  valueSetValidator: TerminologyBindingValidationPort,
  slicePlanCache: TerminologySlicePlanCache,
): Promise<(candidate: unknown, path: string) => Promise<ValidationIssue[]>> {
  const { elementDef, structureDef, profileUrl, fhirVersion } = params;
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
  const additionalBindings = await Promise.all(
    additionalBindingsForElement(elementDef, valueSetValidator.getResolutionConfig?.().usageContexts, params.resource)
      .map(binding => pinBinding(
        binding,
        structureDef,
        fhirVersion,
      )),
  );
  const containedValueSet = resolveContainedValueSet(structureDef, effectiveBinding?.valueSet) ?? undefined;
  return async (candidate, path) => {
    const issues: ValidationIssue[] = [];
    const primary = await valueSetValidator.validateBinding(candidate, effectiveBinding, path, {
      profileUrl,
      fhirVersion,
      displayLanguage,
      containedValueSet,
    });
    if (!shouldSuppressValueSetSliceMembershipIssue(elementDef, structureDef, primary, slicePlanCache)) {
      issues.push(...primary);
    }
    for (const binding of additionalBindings) {
      const additionalContained = resolveContainedValueSet(structureDef, binding?.valueSet) ?? undefined;
      issues.push(
        ...(await valueSetValidator.validateBinding(candidate, binding, path, {
          profileUrl,
          fhirVersion,
          unverifiedSeverity: 'warning',
          displayLanguage,
          containedValueSet: additionalContained,
          isAdditionalBinding: true,
        })),
      );
    }
    return issues;
  };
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

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
