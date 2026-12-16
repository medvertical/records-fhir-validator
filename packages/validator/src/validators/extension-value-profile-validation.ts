import { resolveFhirSegmentValue } from '../core/fhir-primitive-sidecar.js';
import { resourceTypeOf } from '../core/fhir-resource.js';
import { pinBindingToDependencyPins } from '../core/executors/terminology-binding-dependency-pins.js';
import type { ElementDefinition, StructureDefinition } from '../core/structure-definition-types.js';
import type { StructureDefinitionLoader } from '../core/structure-definition-loader.js';
import { createValidationIssue } from '../issues/index.js';
import type { ValidationIssue } from '@records-fhir/validation-types';
import type { ElementRulesValidator } from './element-rules-validator.js';
import type { ExtensionValidationContext } from './extension-types.js';
import type { TypeValidator } from './type-validator.js';
import { resolveContainedValueSet } from './valueset-contained-resolver.js';
import type { ValueSetValidator } from './valueset-validator.js';
import { filterVersionSpecificStrings } from './version-specific-use.js';
import {
  canonicalBase,
  extractResourceTypeFromCanonical,
  extractTargetTypeFromReference,
  isProfiledCanonical,
  isUnrestrictedCanonical,
} from './reference-target-type-resolution.js';
import { snapshotTargetProfileSource } from '../core/snapshot-type-profile-authority.js';

/** Validate the concrete value[x] selected by an extension instance. */
export async function validateExtensionValueElements({
  extension,
  valueElements,
  path,
  profileUrl,
  context,
  typeValidator,
  valueSetValidator,
  elementRulesValidator,
  sdLoader,
  definition,
}: {
  extension: Record<string, unknown>;
  valueElements: ElementDefinition[];
  path: string;
  profileUrl: string;
  context: ExtensionValidationContext;
  typeValidator: TypeValidator;
  valueSetValidator: ValueSetValidator;
  elementRulesValidator: ElementRulesValidator;
  sdLoader?: StructureDefinitionLoader;
  /** The extension's definition, whose package release its value binding is read in. */
  definition?: Pick<StructureDefinition, 'url' | 'version'>;
}): Promise<ValidationIssue[]> {
  const issues: ValidationIssue[] = [];
  const valueKeys = Object.keys(extension).filter((key) => key.startsWith('value'));

  if (valueElements.length === 0) return issues;

  if (valueKeys.length === 0) {
    const sidecarValueKeys = Object.keys(extension).filter((key) => /^_value[A-Z]/.test(key));
    for (const sidecarKey of sidecarValueKeys) {
      const inferredType = sidecarKey.slice('_value'.length);
      const typedElement = valueElements.find(element => element.max !== '0'
        && (element.type ?? []).some(type => type.code.toLowerCase() === inferredType.toLowerCase()));
      if (!typedElement) {
        const wrongType = wrongValueTypeIssue(extension.url, valueElements, inferredType, path, profileUrl, context);
        if (wrongType) issues.push(wrongType);
      }
    }
    if (issues.length > 0) return issues;
    const requiredElement = valueElements.find((el) => (el.min ?? 0) > 0);
    // A primitive value[x] present only through its underscore sidecar
    // (e.g. `_valueString` carrying a cqf-expression) still satisfies min=1.
    const sidecarOnlyValue = resolveFhirSegmentValue(extension, 'value[x]');
    if (requiredElement && sidecarOnlyValue === undefined) {
      issues.push(createValidationIssue({
        code: 'profile-extension-missing-value',
        path,
        resourceType: resourceTypeOf(context.resource, 'Unknown'),
        profile: profileUrl,
        messageParams: { url: extension.url, requiredPath: requiredElement.path },
      }));
    }
    return issues;
  }

  for (const valueKey of valueKeys) {
    const value = extension[valueKey];
    const inferredType = valueKey.slice('value'.length);
    const typedElement = valueElements.find(element => element.max !== '0'
      && (element.type ?? []).some(type => type.code.toLowerCase() === inferredType.toLowerCase()));
    if (!typedElement) {
      const wrongType = wrongValueTypeIssue(extension.url, valueElements, inferredType, path, profileUrl, context);
      if (wrongType) {
        issues.push(wrongType);
        continue;
      }
    }
    const matchingElement = typedElement ?? valueElements[0];

    issues.push(...await typeValidator.validate(
      value,
      matchingElement.type || [],
      `${path}.${valueKey}`,
      profileUrl,
      context.fhirVersion,
      extension,
    ));
    issues.push(...elementRulesValidator.validate(
      value,
      matchingElement,
      `${path}.${valueKey}`,
      profileUrl,
    ));
    if (matchingElement.binding) {
      const pinBinding = valueSetValidator.pinBindingToProfile?.bind(valueSetValidator) ?? pinBindingToDependencyPins;
      const binding = definition
        ? await pinBinding(matchingElement.binding, definition, context.fhirVersion)
          .catch(() => matchingElement.binding)
        : matchingElement.binding;
      issues.push(...await valueSetValidator.validateBinding(
        value,
        binding,
        `${path}.${valueKey}`,
        {
          fhirVersion: context.fhirVersion,
          profileUrl,
          containedValueSet: resolveContainedValueSet(definition ?? undefined, binding?.valueSet) ?? undefined,
        },
      ));
    }
    if (valueKey === 'valueReference' && sdLoader) {
      issues.push(...await validateExtensionReferenceTargets(
        value, matchingElement, `${path}.value.ofType(Reference)`, profileUrl, context, sdLoader, definition,
      ));
    }
  }
  return issues;
}

async function validateExtensionReferenceTargets(
  value: unknown,
  element: ElementDefinition,
  refPath: string,
  profileUrl: string,
  context: ExtensionValidationContext,
  sdLoader: StructureDefinitionLoader,
  definition?: Pick<StructureDefinition, 'url' | 'version'>,
): Promise<ValidationIssue[]> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  const ref = (value as Record<string, unknown>).reference;
  if (typeof ref !== 'string' || !ref) return [];
  const targetType = extractTargetTypeFromReference(ref);
  if (!targetType) return [];

  const refTypes = (element.type ?? []).filter(t => t.code === 'Reference');
  if (refTypes.length === 0) return [];
  const allowed = new Set<string>();
  let hasTargetProfileConstraint = false;
  let hasVersionSpecificFilter = false;
  let unrestricted = false;
  const sourceSd = definition ?? context.profileSD;
  for (const t of refTypes) {
    if (!Array.isArray(t.targetProfile) || t.targetProfile.length === 0) {
      unrestricted = true;
      break;
    }
    hasTargetProfileConstraint = true;
    if (Array.isArray(t._targetProfile)) hasVersionSpecificFilter = true;
    const active = filterVersionSpecificStrings(t.targetProfile, t._targetProfile, context.fhirVersion);
    for (const canonical of active) {
      if (isUnrestrictedCanonical(canonical)) {
        unrestricted = true;
        break;
      }
      const resolvedType = await resolveExtensionTargetProfileType(canonical, t, sourceSd, context.fhirVersion, sdLoader);
      if (resolvedType === 'unrestricted' || resolvedType === null) {
        unrestricted = true;
        break;
      }
      allowed.add(resolvedType);
    }
    if (unrestricted) break;
  }
  if (!hasTargetProfileConstraint) return [];

  const targetSd = await sdLoader.loadProfile(
    `http://hl7.org/fhir/StructureDefinition/${targetType}`,
    context.fhirVersion,
  ).catch(() => null);
  const resourceType = resourceTypeOf(context.resource, 'Unknown');
  if (!targetSd) {
    if (!hasVersionSpecificFilter) return [];
    return [createValidationIssue({
      code: 'reference-syntax-suspicious',
      path: refPath,
      resourceType,
      profile: profileUrl,
      customMessage: `The syntax of the reference '${ref}' looks incorrect, and it should be checked`,
      severityOverride: 'warning',
    })];
  }
  if (!unrestricted && allowed.size > 0 && !allowed.has(targetType)) {
    const allowedTargets = [...allowed].sort();
    return [createValidationIssue({
      code: 'reference-target-type-invalid',
      path: refPath,
      resourceType,
      profile: profileUrl,
      customMessage: `The type '${targetType}' implied by the reference URL ${ref} is not a valid Target for this element (must be one of [${allowedTargets.join(', ')}])`,
      details: {
        actualTarget: targetType,
        allowedTargets,
        reference: ref,
      },
      severityOverride: 'error',
    })];
  }
  return [];
}

async function resolveExtensionTargetProfileType(
  canonical: string,
  type: NonNullable<ElementDefinition['type']>[number],
  sourceSd: Pick<StructureDefinition, 'url' | 'version'>,
  fhirVersion: 'R4' | 'R5' | 'R6',
  sdLoader: StructureDefinitionLoader,
): Promise<string | 'unrestricted' | null> {
  if (!isProfiledCanonical(canonical)) {
    return extractResourceTypeFromCanonical(canonical);
  }
  let profile: StructureDefinition | null = null;
  try {
    profile = typeof sdLoader.loadReferencedProfile === 'function'
      ? await sdLoader.loadReferencedProfile(canonical, snapshotTargetProfileSource(type, sourceSd), fhirVersion)
      : await sdLoader.loadProfile(canonical, fhirVersion);
  } catch {
    profile = null;
  }
  if (profile?.kind === 'resource' && typeof profile.type === 'string' && profile.type.length > 0) {
    if (profile.type === 'Resource' || profile.type === 'DomainResource') return 'unrestricted';
    return profile.type;
  }
  const cached = sdLoader.getBaseResourceType?.(canonicalBase(canonical));
  if (cached === 'Resource' || cached === 'DomainResource') return 'unrestricted';
  return cached || null;
}

const PRIMITIVE_VALUE_TYPES = new Set([
  'base64Binary', 'boolean', 'canonical', 'code', 'date', 'dateTime', 'decimal', 'id', 'instant', 'integer',
  'integer64', 'markdown', 'oid', 'positiveInt', 'string', 'time', 'unsignedInt', 'uri', 'url', 'uuid',
]);

/**
 * The value's JSON name fixes its type; the reference validator rejects a
 * type the extension's value[x] does not allow ("… definition allows for the
 * types [unsignedInt] but found type integer").
 */
function wrongValueTypeIssue(
  url: unknown,
  valueElements: ElementDefinition[],
  inferredType: string,
  path: string,
  profileUrl: string,
  context: ExtensionValidationContext,
): ValidationIssue | null {
  const declaring = valueElements.filter(element => /\.value(?:\[x\]|[A-Z]\w*)$/.test(element.path ?? ''));
  if (declaring.length === 0) return null;
  // A value[x] closed with max 0 allows no type at all: the extension is
  // complex, and the reference validator reports "allows for the types []".
  const open = declaring.filter(element => element.max !== '0');
  const allowed = [...new Set(open.flatMap(element => (element.type ?? []).map(type => type.code)))];
  if (open.length > 0 && allowed.length === 0) return null;
  const lowered = inferredType.charAt(0).toLowerCase() + inferredType.slice(1);
  const found = PRIMITIVE_VALUE_TYPES.has(lowered) ? lowered : inferredType;
  return createValidationIssue({
    code: 'profile-extension-wrong-value-type',
    path,
    resourceType: resourceTypeOf(context.resource, 'Unknown'),
    profile: profileUrl,
    customMessage: `The Extension '${String(url)}' definition allows for the types [${allowed.join(', ')}] but found type ${found}`,
    severityOverride: 'error',
    details: { url, allowed, found },
  });
}
