import { getValueAtPath as standardGetValueAtPath } from '../validation-utils.js';
import type { ValidationIssue } from '@records-fhir/validation-types';
import type { StructureDefinition, ElementDefinition } from '../structure-definition-types.js';
import type { ProfileReferenceSource } from '../profile-reference-authority.js';
import { prepareTargetProfileTypes } from '../../validators/reference-target-type-resolution.js';
import type { CardinalityValidator } from '../../validators/cardinality-validator.js';
import type { TypeValidator } from '../../validators/type-validator.js';
import type { ElementRulesValidator } from '../../validators/element-rules-validator.js';
import type { ComplexTypeValidator } from '../../validators/complex-type-validator.js';
import type { MustSupportValidator } from '../../validators/must-support-validator.js';
import type { ReferenceFormatValidator } from '../../validators/reference-format-validator.js';
import type { ReferenceTargetValidator } from '../../validators/reference-target-validator.js';
import type { BundleValidator } from '../../validators/bundle-validator.js';
import type { QuestionnaireValidator } from '../../validators/questionnaire-validator.js';
import { getValidationTargets, shouldValidateRequired } from '../../business-rules/index.js';
import { ContentReferenceElementsCache, expandContentReferenceElements, instanceElementPaths, loadContentReferenceSources } from '../content-reference-elements.js';
import { hasElementDefinitionRules, shouldSkipRulesForSiblingSliceTarget, shouldSkipSnapshotElement } from './structural-element-rules.js';
import { validateNarrativeProfileControls } from '../../validators/narrative-control-rules.js';
import { shouldSuppressServerManagedMetadataIssue } from '../server-managed-metadata-issue-filter.js';
import {
  elementActuallyExists,
  groupTargetsByContext,
  retargetIssuePath,
  shouldSkipAbsentPlainElement,
} from './structural-snapshot-targets.js';
import { validatePrimitiveValuePresence } from './primitive-value-presence-rules.js';
import { validateInstanceContentReferenceProfiles } from '../../validators/content-reference-profile-validator.js';
import type { StructureDefinitionLoader } from '../structure-definition-loader.js';
import { getCompiledProfilePlan } from '../compiled-profile-plan.js';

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
    return deps.elementRulesValidator.validate(target.value, elementDef, target.fullPath, effectiveProfileUrl);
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
    issues.push(...deps.elementRulesValidator.validate(value, elementDef, path, profileUrl));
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
