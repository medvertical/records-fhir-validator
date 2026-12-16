import type { ValidationIssue } from '@records-fhir/validation-types';
import { createValidationIssue } from '../issues/index.js';
import type { ElementDefinition, StructureDefinition } from '../core/structure-definition-types.js';
import type { StructureDefinitionLoader } from '../core/structure-definition-loader.js';
import { resolveContainedStructureDefinition } from './structure-definition-target-profile-rules.js';

const R4_DISCRIMINATOR_TYPES = new Set(['value', 'exists', 'pattern', 'type', 'profile']);
const R5_DISCRIMINATOR_TYPES = new Set(['value', 'exists', 'pattern', 'type', 'profile', 'position']);
const ABSTRACT_SUPER_TYPES = new Set([
  'Base',
  'Element',
  'DataType',
  'BackboneElement',
  'PrimitiveType',
  'Resource',
  'DomainResource',
  'CanonicalResource',
  'MetadataResource',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getTargetSection(
  sd: StructureDefinition,
): { section: 'differential' | 'snapshot'; elements: ElementDefinition[] } | null {
  if (Array.isArray(sd.differential?.element) && sd.differential.element.length > 0) {
    return { section: 'differential', elements: sd.differential.element.filter(isRecord) as ElementDefinition[] };
  }
  if (Array.isArray(sd.snapshot?.element) && sd.snapshot.element.length > 0) {
    return { section: 'snapshot', elements: sd.snapshot.element.filter(isRecord) as ElementDefinition[] };
  }
  return null;
}

/**
 * eld-13: Types must be unique by code on an ElementDefinition.
 */
export function validateSdUniqueElementTypes(sd: StructureDefinition): ValidationIssue[] {
  const target = getTargetSection(sd);
  if (!target) return [];
  const issues: ValidationIssue[] = [];

  for (let i = 0; i < target.elements.length; i++) {
    const elem = target.elements[i];
    const types = Array.isArray(elem.type) ? elem.type : [];
    if (types.length < 2) continue;

    const seen = new Set<string>();
    for (const typeSpec of types) {
      const code = isRecord(typeSpec) && typeof typeSpec.code === 'string' ? typeSpec.code.trim() : '';
      if (!code) continue;
      if (seen.has(code)) {
        issues.push(createValidationIssue({
          code: 'sd-eld-13-duplicate-type-code',
          path: `StructureDefinition.${target.section}.element[${i}]`,
          resourceType: 'StructureDefinition',
          customMessage: `Constraint failed: eld-13: 'Types must be unique by code' at ${elem.path ?? 'unknown'}`,
          severityOverride: 'error',
        }));
        break;
      }
      seen.add(code);
    }
  }

  return issues;
}

/**
 * Enforces ElementDefinition.slicing.discriminator required fields and DiscriminatorType binding.
 */
export function validateSdSlicingDiscriminators(
  sd: StructureDefinition,
  fhirVersion: 'R4' | 'R5' | 'R6',
): ValidationIssue[] {
  const target = getTargetSection(sd);
  if (!target) return [];
  const validTypes = fhirVersion === 'R4' ? R4_DISCRIMINATOR_TYPES : R5_DISCRIMINATOR_TYPES;
  const issues: ValidationIssue[] = [];

  for (let i = 0; i < target.elements.length; i++) {
    const elem = target.elements[i];
    if (!isRecord(elem.slicing) || !Array.isArray(elem.slicing.discriminator)) continue;
    const discriminators = elem.slicing.discriminator;

    for (let d = 0; d < discriminators.length; d++) {
      const disc = discriminators[d];
      if (!isRecord(disc)) continue;
      const basePath = `StructureDefinition.${target.section}.element[${i}].slicing.discriminator[${d}]`;

      const pathVal = typeof disc.path === 'string' ? disc.path.trim() : '';
      if (pathVal.length === 0) {
        issues.push(createValidationIssue({
          code: 'sd-slicing-discriminator-missing-path',
          path: basePath,
          resourceType: 'StructureDefinition',
          customMessage: 'ElementDefinition.slicing.discriminator.path: minimum required = 1, but only found 0',
          severityOverride: 'error',
        }));
      }

      const typeVal = typeof disc.type === 'string' ? disc.type.trim() : '';
      if (typeVal.length === 0) {
        issues.push(createValidationIssue({
          code: 'sd-slicing-discriminator-missing-type',
          path: basePath,
          resourceType: 'StructureDefinition',
          customMessage: 'ElementDefinition.slicing.discriminator.type: minimum required = 1, but only found 0',
          severityOverride: 'error',
        }));
      } else if (!validTypes.has(typeVal)) {
        issues.push(createValidationIssue({
          code: 'sd-slicing-discriminator-invalid-type',
          path: `${basePath}.type`,
          resourceType: 'StructureDefinition',
          customMessage:
            `The value provided ('${typeVal}') was not found in the value set 'DiscriminatorType' ` +
            '(http://hl7.org/fhir/ValueSet/discriminator-type)',
          severityOverride: 'error',
        }));
        if (target.section === 'differential' && (!Array.isArray(sd.snapshot?.element) || sd.snapshot.element.length === 0)) {
          issues.push(createValidationIssue({
            code: 'sd-snapshot-error-invalid-discriminator-type',
            path: 'StructureDefinition',
            resourceType: 'StructureDefinition',
            customMessage: `Error generating Snapshot: Unknown DiscriminatorType code '${typeVal}' (this usually arises from a problem in the differential)`,
            severityOverride: 'error',
          }));
        }
      } else if (fhirVersion !== 'R4' && typeVal === 'pattern') {
        issues.push(createValidationIssue({
          code: 'sd-slicing-discriminator-pattern-deprecated',
          path: `${basePath}.type`,
          resourceType: 'StructureDefinition',
          customMessage: "The concept 'pattern' is deprecated and its use should be reviewed",
          severityOverride: 'warning',
        }));
        issues.push(createValidationIssue({
          code: 'sd-slicing-discriminator-pattern-deprecated',
          path: basePath,
          resourceType: 'StructureDefinition',
          customMessage:
            "The discriminator type 'pattern' has been deprecated. " +
            'Use type=value with a pattern[x] instead (if this is not an inherited slicing)',
          severityOverride: 'warning',
        }));
      }
    }
  }

  return issues;
}

/**
 * Verifies that each ElementDefinition.type.profile matches the type code it constrains.
 */
function createCachedSdLoader(
  sd: StructureDefinition,
  fhirVersion: 'R4' | 'R5' | 'R6',
  sdLoader: StructureDefinitionLoader,
): (url: string) => Promise<StructureDefinition | null> {
  const sdCache = new Map<string, StructureDefinition | null>();
  return async (url: string): Promise<StructureDefinition | null> => {
    if (sdCache.has(url)) return sdCache.get(url) ?? null;
    let loaded: StructureDefinition | null = null;
    try {
      loaded = typeof sdLoader.loadReferencedProfile === 'function'
        ? await sdLoader.loadReferencedProfile(url, sd, fhirVersion)
        : await sdLoader.loadProfile(url, fhirVersion);
    } catch {
      loaded = null;
    }
    sdCache.set(url, loaded);
    return loaded;
  };
}

export async function validateSdTypeProfileCompatibility(
  sd: StructureDefinition,
  fhirVersion: 'R4' | 'R5' | 'R6',
  sdLoader: StructureDefinitionLoader,
): Promise<ValidationIssue[]> {
  const target = getTargetSection(sd);
  if (!target) return [];
  const loadSd = createCachedSdLoader(sd, fhirVersion, sdLoader);

  const issues: ValidationIssue[] = [];
  for (let i = 0; i < target.elements.length; i++) {
    const elem = target.elements[i];
    const types = Array.isArray(elem.type) ? elem.type : [];
    for (let t = 0; t < types.length; t++) {
      const typeSpec = types[t];
      if (
        !isRecord(typeSpec)
        || typeof typeSpec.code !== 'string'
        || !typeSpec.code
        || ABSTRACT_SUPER_TYPES.has(typeSpec.code)
        || !Array.isArray(typeSpec.profile)
        || typeSpec.profile.length === 0
      ) {
        continue;
      }

      for (let p = 0; p < typeSpec.profile.length; p++) {
        const profileUrl = typeSpec.profile[p];
        if (typeof profileUrl !== 'string' || !profileUrl) continue;
        const profileSd = await loadSd(profileUrl);
        if (!profileSd || typeof profileSd.type !== 'string' || !profileSd.type || profileSd.type === typeSpec.code) {
          continue;
        }

        const typeCodeSd = await loadSd(`http://hl7.org/fhir/StructureDefinition/${typeSpec.code}`);
        if (typeCodeSd?.abstract === true) continue;

        const profileId = profileSd.version ? `${profileSd.url}|${profileSd.version}` : (profileSd.url ?? profileUrl);
        issues.push(createValidationIssue({
          code: 'sd-type-profile-incompatible',
          path: `StructureDefinition.${target.section}.element[${i}].type[${t}].profile[${p}]`,
          resourceType: 'StructureDefinition',
          customMessage:
            `Profile ${profileUrl} is for type StructureDefinition[${profileId}], ` +
            `but the ${elem.path ?? 'unknown'} element has type ${typeSpec.code}`,
          severityOverride: 'error',
        }));
      }
    }
  }

  return issues;
}

/**
 * Warns when an ElementDefinition.type.targetProfile cannot be resolved and
 * when its base constraint check cannot therefore be verified.
 */
export async function validateSdTargetProfileResolution(
  sd: StructureDefinition,
  fhirVersion: 'R4' | 'R5' | 'R6',
  sdLoader: StructureDefinitionLoader,
): Promise<ValidationIssue[]> {
  const target = getTargetSection(sd);
  if (!target) return [];
  const loadSd = createCachedSdLoader(sd, fhirVersion, sdLoader);
  const isConstraint = sd.derivation === 'constraint' && typeof sd.baseDefinition === 'string' && sd.baseDefinition.length > 0;
  const issues: ValidationIssue[] = [];

  for (let i = 0; i < target.elements.length; i++) {
    const elem = target.elements[i];
    const types = Array.isArray(elem.type) ? elem.type : [];
    for (let t = 0; t < types.length; t++) {
      const typeSpec = types[t];
      if (!isRecord(typeSpec) || !Array.isArray(typeSpec.targetProfile) || typeSpec.targetProfile.length === 0) {
        continue;
      }
      const sidecars = Array.isArray(typeSpec._targetProfile) ? typeSpec._targetProfile : [];
      for (let p = 0; p < typeSpec.targetProfile.length; p++) {
        const targetUrl = typeSpec.targetProfile[p];
        const sidecar = sidecars[p];
        if (typeof targetUrl !== 'string' || !targetUrl) continue;
        // Version-specific _targetProfile extensions are already checked by validateCanonicalTargetProfiles.
        if (isRecord(sidecar) && Array.isArray(sidecar.extension) && sidecar.extension.length > 0) continue;
        if (targetUrl.startsWith('#') && resolveContainedStructureDefinition(targetUrl, sd)) continue;
        if (await loadSd(targetUrl)) continue;

        issues.push(createValidationIssue({
          code: 'sd-target-profile-unresolved',
          path: `StructureDefinition.${target.section}.element[${i}].type[${t}].targetProfile[${p}]`,
          resourceType: 'StructureDefinition',
          customMessage: `Unable to resolve profile ${targetUrl}`,
          severityOverride: 'warning',
        }));
        if (isConstraint) {
          issues.push(createValidationIssue({
            code: 'sd-target-profile-base-check-skipped',
            path: `StructureDefinition.${target.section}.element[${i}]`,
            resourceType: 'StructureDefinition',
            customMessage: `Cannot check whether the target profile ${targetUrl} on ${elem.path ?? 'unknown'} is valid constraint on the base because it is unavailable`,
            severityOverride: 'warning',
          }));
        }
      }
    }
  }

  return issues;
}
