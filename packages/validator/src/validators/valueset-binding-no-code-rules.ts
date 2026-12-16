import type { ValidationIssue } from '@records-fhir/validation-types';
import type { Binding } from '../core/structure-definition-types.js';
import { createValidationIssue } from '../issues/index.js';
import { resourceTypeFromElementPath } from './valueset-display-utils.js';
import type { ValueSetPackageLoader } from './valueset-package-loader.js';
import type { FhirVersion } from './valueset-expansion-cache-key.js';
import { fhirVersionToPackageMajor } from './valueset-code-system-rules.js';
import { findConceptInCodeSystem, isConceptInactive } from './valueset-concept-utils.js';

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
