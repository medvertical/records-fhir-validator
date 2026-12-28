import { computeValidationIssueId, type ValidationIssue } from '@records-fhir/validation-types';
import { getValidationTargets, shouldValidateRequired } from '../../business-rules/index.js';
import { getCompiledProfilePlan } from '../compiled-profile-plan.js';
import { createExecutorFailureIssue } from './profile-executor.js';
import { elementActuallyExists, getDirectValue, groupTargetsByContext, retargetIssuePath, shouldSkipAbsentPlainElement } from './structural-primitive-sanity-rules.js';
import { isResolvedPrimitiveSidecarValue } from '../fhir-primitive-sidecar.js';
import type { ProfileReferenceSource } from '../profile-reference-package-inventory.js';
import { shouldSuppressServerManagedMetadataIssue } from '../server-managed-metadata-issue-filter.js';
import type { StructureDefinitionLoader } from '../structure-definition-loader.js';
import { ContentReferenceElementsCache, crossVersionExtensionSourceRelease, expandContentReferenceElements, instanceElementPaths, loadContentReferenceSources, type ElementDefinition, type StructureDefinition } from '../structure-definition-types.js';
import { createValidationErrorIssue, getValueAtPath as standardGetValueAtPath } from '../validation-utils.js';
import { createValidationIssue } from '../../issues/index.js';
import { logger } from '../../logger.js';
import { sensitiveValueMetadata } from '../../utils/sensitive-logging-metadata.js';
import type { BundleValidator } from '../../validators/bundle-validator.js';
import type { CardinalityValidator } from '../../validators/cardinality-validator.js';
import type { ComplexTypeValidator } from '../../validators/complex-type-validator.js';
import { validateInstanceContentReferenceProfiles } from '../../validators/content-reference-profile-validator.js';
import { extractMinLength } from '../../validators/deep-profile-constraint-utils.js';
import type { ElementRulesValidator } from '../../validators/deep-profile-validator.js';
import { prepareTargetProfileTypes } from '../../validators/extension-value-profile-validation.js';
import type { MustSupportValidator } from '../../validators/must-support-validator.js';
import { validateNarrativeProfileControls } from '../../validators/narrative-xhtml-rules.js';
import type { QuestionnaireValidator } from '../../validators/questionnaire-validator.js';
import type { ReferenceFormatValidator } from '../../validators/reference-format-validator.js';
import type { ReferenceTargetValidator } from '../../validators/reference-target-validator.js';
import { extractFixedValue, extractPatternValue, matchesPattern, valuesMatch } from '../../validators/slice-utils.js';
import type { TypeValidator } from '../../validators/type-validator.js';

const MUST_HAVE_VALUE_EXTENSION =
  'http://hl7.org/fhir/5.0/StructureDefinition/extension-ElementDefinition.mustHaveValue';
const VALUE_ALTERNATIVES_EXTENSION =
  'http://hl7.org/fhir/5.0/StructureDefinition/extension-ElementDefinition.valueAlternatives';

export function validatePrimitiveValuePresence(
  value: unknown,
  elementDef: ElementDefinition,
  path: string,
  profileUrl: string,
): ValidationIssue[] {
  if (!isResolvedPrimitiveSidecarValue(value)) return [];
  const alternatives = allowedValueAlternatives(elementDef);
  if (alternatives.length > 0 && hasAllowedAlternative(value, alternatives)) return [];
  if (requiresPrimitiveValue(elementDef)) {
    return [createValidationIssue({
      code: 'profile-primitive-value-required',
      path,
      resourceType: 'Unknown',
      profile: profileUrl,
      messageParams: { path },
    })];
  }

  if (alternatives.length === 0) {
    const xverIssue = findCrossVersionRequiredCodeIssue(value, elementDef, path, profileUrl);
    return xverIssue ? [xverIssue] : [];
  }
  return [createValidationIssue({
    code: 'profile-primitive-value-alternative-required',
    path,
    resourceType: 'Unknown',
    profile: profileUrl,
    messageParams: { path, alternatives: alternatives.join(', ') },
    details: { allowedExtensions: alternatives },
  })];
}

function findCrossVersionRequiredCodeIssue(
  value: unknown,
  elementDef: ElementDefinition,
  path: string,
  profileUrl: string,
): ValidationIssue | null {
  if (elementDef.binding?.strength !== 'required') return null;
  if (!(elementDef.type ?? []).some(type => type.code === 'code')) return null;
  if (!isRecord(value) || !Array.isArray(value.extension)) return null;
  for (const ext of value.extension) {
    if (!isRecord(ext) || typeof ext.url !== 'string' || !crossVersionExtensionSourceRelease(ext.url)) continue;
    if (typeof ext.valueCode === 'string' && ext.valueCode.length > 0) {
      return createValidationIssue({
        code: 'terminology-binding-xver-alternative-code',
        path,
        resourceType: path.split('.')[0] || 'Unknown',
        profile: profileUrl || undefined,
        severityOverride: 'warning',
        aspectOverride: 'terminology',
        customMessage:
          `Though a code is required, no code has been provided; instead, an alternative code '${ext.valueCode}' ` +
          `is provided in the cross-version extension '${ext.url}'. Many systems will not support this extension, ` +
          'or may not understand or support the alternative code',
        details: {
          code: ext.valueCode,
          extensionUrl: ext.url,
          ...(elementDef.binding.valueSet ? { valueSet: elementDef.binding.valueSet } : {}),
        },
      });
    }
  }
  return null;
}

function requiresPrimitiveValue(elementDef: ElementDefinition): boolean {
  if (typeof elementDef.mustHaveValue === 'boolean') return elementDef.mustHaveValue;
  return elementExtensions(elementDef).some(extension =>
    extension.url === MUST_HAVE_VALUE_EXTENSION && extension.valueBoolean === true,
  );
}

function allowedValueAlternatives(elementDef: ElementDefinition): string[] {
  const native = Array.isArray(elementDef.valueAlternatives)
    ? elementDef.valueAlternatives.filter(value => typeof value === 'string')
    : [];
  const backported = elementExtensions(elementDef).flatMap(extension =>
    extension.url === VALUE_ALTERNATIVES_EXTENSION && typeof extension.valueCanonical === 'string'
      ? [extension.valueCanonical]
      : [],
  );
  return [...new Set([...native, ...backported])];
}

function hasAllowedAlternative(value: unknown, alternatives: string[]): boolean {
  if (!isRecord(value) || !Array.isArray(value.extension)) return false;
  return value.extension.some(extension =>
    isRecord(extension)
    && typeof extension.url === 'string'
    && alternatives.includes(extension.url),
  );
}

function elementExtensions(elementDef: ElementDefinition): Array<Record<string, unknown>> {
  return Array.isArray(elementDef.extension)
    ? elementDef.extension.filter(isRecord)
    : [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function elementRuleMatchesValue(elementDef: ElementDefinition, value: unknown): boolean {
  const fixed = extractFixedValue(elementDef);
  if (fixed !== undefined && !valuesMatch(value, fixed)) return false;

  const pattern = extractPatternValue(elementDef);
  if (pattern !== undefined && !matchesPattern(value, pattern)) return false;

  return fixed !== undefined || pattern !== undefined;
}

export function shouldSkipRulesForSiblingSliceTarget(
  elementDef: ElementDefinition,
  value: unknown,
  structureDef: StructureDefinition,
): boolean {
  if (!elementDef.id?.includes(':')) return false;
  if (elementRuleMatchesValue(elementDef, value)) return false;

  const plan = getCompiledProfilePlan(structureDef);
  const pathElements = plan.hasSnapshot ? plan.elementsListByPath.get(elementDef.path) : undefined;
  if (!pathElements) return false;

  for (const candidate of pathElements) {
    if (
      candidate !== elementDef &&
      candidate.id?.includes(':') &&
      (extractFixedValue(candidate) !== undefined || extractPatternValue(candidate) !== undefined) &&
      elementRuleMatchesValue(candidate, value)
    ) {
      return true;
    }
  }
  return false;
}

export function hasElementDefinitionRules(elementDef: ElementDefinition): boolean {
  return extractMinLength(elementDef) !== undefined || Object.keys(elementDef).some((key) =>
    key.startsWith('fixed') ||
    key.startsWith('pattern') ||
    key.startsWith('minValue') ||
    key.startsWith('maxValue') ||
    key === 'maxLength'
  );
}

export function shouldSkipSnapshotElement(elementDef: ElementDefinition, resourceType: string): boolean {
  if (elementDef.sliceName) return true;
  if (typeof elementDef.id === 'string' && elementDef.id.includes(':')) return true;

  const path = typeof elementDef.path === 'string' ? elementDef.path : '';

  if (resourceType === 'StructureDefinition') {
    return (
      path.startsWith('StructureDefinition.snapshot.element.') ||
      path.startsWith('StructureDefinition.differential.element.')
    );
  }

  if (resourceType === 'Bundle') {
    return /^Bundle\.entry\.resource\./.test(path);
  }

  if (resourceType === 'Parameters') {
    return /^Parameters\.parameter(\.part)*\.resource\./.test(path);
  }

  return false;
}

type FhirVersion = 'R4' | 'R5' | 'R6';
type ValidationTarget = ReturnType<typeof getValidationTargets>[number];
type FhirResource = Record<string, unknown>;
type ValueAtPath = (resource: FhirResource, path: string) => unknown;

interface StructuralSnapshotDeps {
  cardinalityValidator: CardinalityValidator;
  typeValidator: TypeValidator;
  elementRulesValidator: ElementRulesValidator;
  complexTypeValidator: ComplexTypeValidator;
  mustSupportValidator: MustSupportValidator;
  referenceFormatValidator: ReferenceFormatValidator;
  referenceTargetValidator: ReferenceTargetValidator;
  bundleValidator: BundleValidator;
  questionnaireValidator: QuestionnaireValidator;
  contentReferenceElementsCache?: ContentReferenceElementsCache;
  sdLoader?: StructureDefinitionLoader;
  /** Resolves the definitions absolute contentReferences name. */
  loadStructureDefinition?(url: string, fhirVersion: FhirVersion): Promise<StructureDefinition | null>;
  /** Resolves a target at the package definer of its actual declaration. */
  loadReferencedProfile?(url: string, source: ProfileReferenceSource, fhirVersion: FhirVersion): Promise<StructureDefinition | null>;
  detectUnknownElements(
    resource: FhirResource,
    structureDef: StructureDefinition,
    resourceType: string,
    fhirVersion: FhirVersion,
  ): Promise<ValidationIssue[]>;
}

interface StructuralSnapshotParams {
  resource: FhirResource;
  structureDef: StructureDefinition;
  effectiveProfileUrl?: string;
  getValueAtPath: ValueAtPath;
  fhirVersion: FhirVersion;
  deps: StructuralSnapshotDeps;
  /** Resolves contained / bundle-entry references for reference-target typing. */
  resolveReference?: (reference: string) => unknown;
  enclosingBundle?: Record<string, unknown>;
  enforceAggregationOutsideBundles?: boolean;
  mustSupportSeverity?: 'error' | 'warning' | 'information';
}
interface SnapshotElementParams extends StructuralSnapshotParams { elementDef: ElementDefinition; }

export async function validateStructuralSnapshot(params: StructuralSnapshotParams): Promise<ValidationIssue[]> {
  const { resource, structureDef, effectiveProfileUrl, getValueAtPath, fhirVersion, deps, resolveReference, enclosingBundle, enforceAggregationOutsideBundles } = params;
  const issues: ValidationIssue[] = [];
  const loadDefinition = deps.loadStructureDefinition;
  const present = instanceElementPaths(resource);
  const plan = getCompiledProfilePlan(structureDef);
  const loadContentReference = deps.loadReferencedProfile
    ? (url: string) => deps.loadReferencedProfile!(url, structureDef, fhirVersion)
    : loadDefinition ? (url: string) => loadDefinition(url, fhirVersion) : undefined;
  const snapshotElements = !plan.hasSnapshot ? [] : plan.hasContentReferences
    ? expandContentReferenceElements(
      structureDef.snapshot!.element, deps.contentReferenceElementsCache, present,
      loadContentReference ? await loadContentReferenceSources(structureDef, loadContentReference) : undefined,
    ) : plan.unslicedElements;
  const resourceType = typeof resource.resourceType === 'string' ? resource.resourceType : 'Unknown';
  const usePresenceIndex = getValueAtPath === standardGetValueAtPath;

  for (const elementDef of snapshotElements) {
    if (elementDef.path === resourceType || shouldSkipSnapshotElement(elementDef, resourceType)) continue;
    const meta = plan.structuralMetaByElement.get(elementDef);
    if (usePresenceIndex && (meta || plan.hasContentReferences)
      && shouldSkipAbsentPlainElement(elementDef, resourceType, present, meta)) continue;

    issues.push(...await validateSnapshotElement({ ...params, elementDef }));
  }

  if (loadDefinition) {
    issues.push(...await validateInstanceContentReferenceProfiles(
      resource, structureDef, fhirVersion, loadDefinition, new Map(), deps.sdLoader,
    ));
  }

  issues.push(...await validateMissedMustSupportElements(
    resource, structureDef, effectiveProfileUrl, getValueAtPath, deps, issues, params.mustSupportSeverity,
  ));
  issues.push(...await deps.detectUnknownElements(resource, structureDef, resourceType, fhirVersion));
  issues.push(...deps.referenceFormatValidator.validateAllReferences(resource, resourceType));
  const targetProfileTypeResolver = deps.loadReferencedProfile
    ? await prepareTargetProfileTypes(structureDef, fhirVersion, deps.loadReferencedProfile)
    : undefined;
  if (!targetProfileTypeResolver && (deps.loadReferencedProfile || loadDefinition)) {
    await Promise.all(deps.referenceTargetValidator.untypedTargetProfiles(structureDef)
      .map(url => (deps.loadReferencedProfile
        ? deps.loadReferencedProfile(url, structureDef, fhirVersion)
        : loadDefinition!(url, fhirVersion)).catch(() => null)));
  }
  issues.push(...deps.referenceTargetValidator.validate(resource, structureDef, resolveReference, targetProfileTypeResolver, enclosingBundle, enforceAggregationOutsideBundles));
  issues.push(...validateNarrativeProfileControls(resource, structureDef, resourceType));

  if (resourceType === 'Bundle') {
    const emptyPaths = new Set(issues.filter(i => i.code === 'structural-empty-value' && i.path).map(i => i.path));
    if (Array.isArray(resource.entry)) {
      for (let idx = 0; idx < resource.entry.length; idx++) {
        const entry = resource.entry[idx];
        if (isRecord(entry) && entry.fullUrl === '') {
          emptyPaths.add(`Bundle.entry[${idx}].fullUrl`);
        }
      }
    }
    const bundleIssues = await deps.bundleValidator.validateBundle(resource, undefined, fhirVersion);
    issues.push(...bundleIssues.filter(issue => !(
      issue.code === 'structural-bundle-fullurl-invalid' && issue.path && emptyPaths.has(issue.path)
    )));
  }

  if (resourceType === 'Questionnaire') {
    issues.push(...deps.questionnaireValidator.validateQuestionnaire(resource, 'Questionnaire', fhirVersion));
  } else if (resourceType === 'QuestionnaireResponse') {
    issues.push(...deps.questionnaireValidator.validateQuestionnaireResponse(resource));
  }

  return issues.filter(issue => !shouldSuppressServerManagedMetadataIssue(issue));
}

async function validateSnapshotElement(params: SnapshotElementParams): Promise<ValidationIssue[]> {
  const { resource, elementDef } = params;
  const validationTargets = getValidationTargets(resource, elementDef.path);

  if (validationTargets.length === 0) {
    return validateElementWithoutTargets(params);
  }

  return validateElementTargets(params, validationTargets);
}

async function validateElementWithoutTargets(params: SnapshotElementParams): Promise<ValidationIssue[]> {
  const { resource, elementDef, effectiveProfileUrl, getValueAtPath, structureDef, fhirVersion, deps, mustSupportSeverity } = params;
  const path = elementDef.path;
  const value = getValueAtPath(resource, path);

  if (!shouldValidateRequired(resource, path)) {
    return [];
  }

  const issues = deps.cardinalityValidator.validate(value, elementDef, path, effectiveProfileUrl, resource, { mustSupportSeverity });

  if (value !== undefined && value !== null) {
    issues.push(...await validateExistingValue({
      value,
      resource,
      elementDef,
      path,
      effectiveProfileUrl,
      structureDef,
      fhirVersion,
      deps,
      skipSiblingSliceRules: false,
    }));
    return issues;
  }

  if (elementDef.mustSupport === true && !elementActuallyExists(resource, path, getValueAtPath)) {
    issues.push(...deps.mustSupportValidator.validateMustSupportElement(
      path,
      effectiveProfileUrl || '',
      resource,
      elementDef,
      mustSupportSeverity,
    ));
  }

  return issues;
}

async function validateElementTargets(
  params: SnapshotElementParams,
  validationTargets: ValidationTarget[],
): Promise<ValidationIssue[]> {
  const { resource, elementDef, effectiveProfileUrl, deps, mustSupportSeverity } = params;
  const issues: ValidationIssue[] = [];

  for (const group of groupTargetsByContext(validationTargets).values()) {
    const first = group[0];
    if (!shouldValidateResolvedTarget(resource, first)) continue;

    const count = group.filter(t => t.value !== undefined && t.value !== null).length;
    const validationPath = first.fullPath || elementDef.path;
    const cardinalityIssues = deps.cardinalityValidator.validate(
      // CardinalityValidator only observes Array.length here. Keep the array
      // sparse so large repeating elements do not allocate a second payload.
      new Array(count),
      elementDef,
      validationPath,
      effectiveProfileUrl,
      resource,
      { parentExists: true, mustSupportSeverity },
    );
    issues.push(...cardinalityIssues.map(issue =>
      first.fullPath && first.fullPath !== elementDef.path && issue.path === elementDef.path
        ? retargetIssuePath(issue, elementDef.path, first.fullPath)
        : issue
    ));

    // getValidationTargets expands a proper repeating array into indexed
    // targets. An object supplied where max > 1 yields a non-indexed target;
    // retain that original shape long enough for CardinalityValidator to
    // report the JSON array violation.
    if (group.length === 1 && !/\[\d+\]$/.test(first.fullPath || '')) {
      issues.push(...deps.cardinalityValidator.validate(
        first.value,
        elementDef,
        validationPath,
        effectiveProfileUrl,
        resource,
        { parentExists: true, mustSupportSeverity },
      ).filter(issue => issue.code === 'structural-validation-error'));
    }
  }

  for (const target of validationTargets) {
    issues.push(...await validateSingleTarget(params, target));
  }

  return issues;
}

async function validateSingleTarget(params: SnapshotElementParams, target: ValidationTarget): Promise<ValidationIssue[]> {
  const { resource, elementDef, effectiveProfileUrl, structureDef, fhirVersion, deps } = params;
  const targetHasValue = target.value !== undefined && target.value !== null;
  const shouldValidate = shouldValidateResolvedTarget(resource, target);
  const shouldApplyChoiceElementRules =
    !shouldValidate &&
    targetHasValue &&
    elementDef.path.includes('[x]') &&
    hasElementDefinitionRules(elementDef);

  if (shouldApplyChoiceElementRules) {
    if (shouldSkipRulesForSiblingSliceTarget(elementDef, target.value, structureDef)) return [];
    return normalizeElementRuleIssues(
      deps.elementRulesValidator.validate(target.value, elementDef, target.fullPath, effectiveProfileUrl),
      target.value,
      elementDef,
      target.fullPath,
    );
  }

  if (!shouldValidate || !targetHasValue) {
    return [];
  }

  const skipSiblingSliceRules = shouldSkipRulesForSiblingSliceTarget(elementDef, target.value, structureDef);
  return validateExistingValue({
    value: target.value,
    resource,
    elementDef,
    path: target.fullPath,
    effectiveProfileUrl,
    structureDef,
    fhirVersion,
    deps,
    skipSiblingSliceRules,
  });
}

async function validateExistingValue(params: {
  value: unknown;
  resource: FhirResource;
  elementDef: ElementDefinition;
  path: string;
  effectiveProfileUrl?: string;
  structureDef: StructureDefinition;
  fhirVersion: FhirVersion;
  deps: StructuralSnapshotDeps;
  skipSiblingSliceRules: boolean;
}): Promise<ValidationIssue[]> {
  const { value, resource, elementDef, path, effectiveProfileUrl, structureDef, fhirVersion, deps, skipSiblingSliceRules } = params;
  const profileUrl = effectiveProfileUrl || '';
  const issues = validatePrimitiveValuePresence(value, elementDef, path, profileUrl);
  issues.push(...await deps.typeValidator.validate(value, elementDef.type || [], path, profileUrl, fhirVersion, resource));

  if (!skipSiblingSliceRules) {
    issues.push(...normalizeElementRuleIssues(
      deps.elementRulesValidator.validate(value, elementDef, path, profileUrl),
      value,
      elementDef,
      path,
    ));
  }

  issues.push(...await deps.complexTypeValidator.validateComplexTypeSubElements(
    value,
    elementDef,
    path,
    profileUrl,
    structureDef,
    fhirVersion,
    resource,
  ));

  return issues;
}

function normalizeElementRuleIssues(
  rawIssues: ValidationIssue[],
  value: unknown,
  elementDef: ElementDefinition,
  path: string,
): ValidationIssue[] {
  if (rawIssues.length === 0 || typeof value !== 'string') return rawIssues;
  const resourceType = path.split('.')[0] || 'Unknown';
  return rawIssues.map(issue => {
    if (issue.code === 'profile-max-length' && typeof elementDef.maxLength === 'number') {
      const message = `String length ${value.length} exceeds maximum ${elementDef.maxLength}`;
      return {
        ...issue,
        id: computeValidationIssueId({
          aspect: issue.aspect,
          severity: 'error',
          code: 'profile-max-length-exceeded',
          path,
          resourceType,
          message,
        }),
        code: 'profile-max-length-exceeded',
        severity: 'error',
        resourceType,
        message,
      };
    }
    if (issue.code === 'profile-min-length') {
      const minLength = extractMinLength(elementDef);
      if (typeof minLength === 'number') {
        const message = `Value length ${value.length} is shorter than permitted minimum length of ${minLength}`;
        return {
          ...issue,
          id: computeValidationIssueId({
            aspect: issue.aspect,
            severity: 'error',
            code: 'profile-min-length-violation',
            path,
            resourceType,
            message,
          }),
          code: 'profile-min-length-violation',
          severity: 'error',
          resourceType,
          message,
        };
      }
    }
    return issue;
  });
}

function shouldValidateResolvedTarget(resource: FhirResource, target: ValidationTarget): boolean {
  if (target.contextPath && target.contextPath !== resource.resourceType) {
    return true;
  }

  return shouldValidateRequired(resource, target.fullPath);
}

async function validateMissedMustSupportElements(
  resource: FhirResource,
  structureDef: StructureDefinition,
  effectiveProfileUrl: string | undefined,
  getValueAtPath: ValueAtPath,
  deps: StructuralSnapshotDeps,
  existingIssues: ValidationIssue[],
  mustSupportSeverity?: 'error' | 'warning' | 'information',
): Promise<ValidationIssue[]> {
  const checkedPaths = new Set<string>();
  for (const issue of existingIssues) {
    if (issue.code === 'mustsupport-missing' && issue.path) {
      checkedPaths.add(issue.path);
    }
  }

  return deps.mustSupportValidator.validateAllMustSupportElements(
    resource,
    structureDef,
    effectiveProfileUrl || '',
    getValueAtPath,
    checkedPaths,
    mustSupportSeverity,
  );
}

interface RequiredFieldsValidationInput {
  resource: Record<string, unknown>;
  structureDef: StructureDefinition;
  profileUrl: string;
  getValueAtPath: (resource: Record<string, unknown>, path: string) => unknown;
  fhirVersion: 'R4' | 'R5' | 'R6';
  complexTypeValidator: ComplexTypeValidator;
}

function buildMissingRequiredIssue(path: string, profileUrl: string): ValidationIssue {
  return {
    ...createValidationErrorIssue(
      'structural',
      'required-element-missing',
      `Required element '${path}' is missing`,
      undefined,
      path,
    ),
    profile: profileUrl,
  };
}

export async function validateRequiredSnapshotFields({
  resource,
  structureDef,
  profileUrl,
  getValueAtPath,
  fhirVersion,
  complexTypeValidator,
}: RequiredFieldsValidationInput): Promise<ValidationIssue[]> {
  const issues: ValidationIssue[] = [];

  try {
    const plan = getCompiledProfilePlan(structureDef);
    if (!plan.hasSnapshot) return issues;
    const resourceType = getResourceType(resource);

    for (const candidate of plan.requiredElements) {
      if (shouldSkipSnapshotElement(candidate, resourceType)) continue;
      try {
        issues.push(...await validateRequiredElement(
          resource,
          candidate,
          profileUrl,
          getValueAtPath,
          fhirVersion,
          structureDef,
          complexTypeValidator,
        ));
      } catch {
        logger.error('[StructuralExecutor] Required element validation failed', {
          ...sensitiveValueMetadata(candidate.path),
        });
        issues.push(createExecutorFailureIssue(
          'structural',
          'Required fields',
          candidate.path,
          { elementPath: candidate.path },
        ));
      }
    }

    return issues;
  } catch {
    logger.error('[StructuralExecutor] Required fields validation failed');
    return [
      ...issues,
      createExecutorFailureIssue('structural', 'Required fields'),
    ];
  }
}

async function validateRequiredElement(
  resource: Record<string, unknown>,
  elementDef: ElementDefinition,
  profileUrl: string,
  getValueAtPath: (
    resource: Record<string, unknown>,
    path: string,
  ) => unknown,
  fhirVersion: 'R4' | 'R5' | 'R6',
  structureDef: StructureDefinition,
  complexTypeValidator: ComplexTypeValidator,
): Promise<ValidationIssue[]> {
  const path = elementDef.path;
  const validationTargets = getValidationTargets(resource, path);
  if (validationTargets.length === 0) {
    const value = getValueAtPath(resource, path);
    const directValue = getDirectValue(resource, path);
    const isEmptyArray = Array.isArray(directValue) && directValue.length === 0;
    if (value === undefined || value === null || isEmptyArray) {
      return shouldValidateRequired(resource, path)
        ? [buildMissingRequiredIssue(path, profileUrl)]
        : [];
    }
    return complexTypeValidator.validateComplexTypeSubElements(
      value,
      elementDef,
      path,
      profileUrl,
      structureDef,
      fhirVersion,
      resource,
    );
  }

  const issues: ValidationIssue[] = [];
  for (const target of validationTargets) {
    if (target.value === undefined || target.value === null) {
      if (shouldValidateRequired(resource, target.contextPath)) {
        issues.push(buildMissingRequiredIssue(target.fullPath, profileUrl));
      }
      continue;
    }
    issues.push(...await complexTypeValidator.validateComplexTypeSubElements(
      target.value,
      elementDef,
      target.fullPath,
      profileUrl,
      structureDef,
      fhirVersion,
      resource,
    ));
  }
  return issues;
}

function getResourceType(resource: unknown): string {
  if (typeof resource !== 'object' || resource === null || Array.isArray(resource)) {
    return '';
  }
  const resourceType = (resource as Record<string, unknown>).resourceType;
  return typeof resourceType === 'string' ? resourceType : '';
}
