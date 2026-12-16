import type { ValidationIssue } from '@records-fhir/validation-types';
import { createValidationIssue } from '../issues/index.js';
import type { ElementDefinition, StructureDefinition } from '../core/structure-definition-types.js';
import type { StructureDefinitionLoader } from '../core/structure-definition-loader.js';

const OBLIGATION_PROFILE_EXT = 'http://hl7.org/fhir/StructureDefinition/obligation-profile';
const INHERIT_OBLIGATIONS_EXT = 'http://hl7.org/fhir/StructureDefinition/inherit-obligations';
const ALLOWED_OBLIGATION_ELEMENT_EXTS = new Set([
  'http://hl7.org/fhir/tools/StructureDefinition/obligation',
  'http://hl7.org/fhir/StructureDefinition/obligation',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isObligationProfile(sd: StructureDefinition): boolean {
  const extensions = (sd as { extension?: unknown }).extension;
  if (!Array.isArray(extensions)) return false;
  return extensions.some(
    ext => isRecord(ext) && ext.url === OBLIGATION_PROFILE_EXT && ext.valueBoolean === true,
  );
}

async function loadProfileSafe(
  sdLoader: StructureDefinitionLoader,
  url: string,
  referencingSd: StructureDefinition,
  fhirVersion: 'R4' | 'R5' | 'R6',
): Promise<StructureDefinition | null> {
  try {
    return typeof sdLoader.loadReferencedProfile === 'function'
      ? await sdLoader.loadReferencedProfile(url, referencingSd, fhirVersion)
      : await sdLoader.loadProfile(url, fhirVersion);
  } catch {
    return null;
  }
}

async function resolveBaseBindingStrength(
  sd: StructureDefinition,
  elementPath: string,
  fhirVersion: 'R4' | 'R5' | 'R6',
  sdLoader: StructureDefinitionLoader,
): Promise<string | undefined> {
  const visited = new Set<string>();
  let currentUrl = typeof sd.baseDefinition === 'string' ? sd.baseDefinition : undefined;

  for (let depth = 0; depth < 10 && currentUrl; depth++) {
    const baseCanonical = currentUrl.split('|')[0];
    if (!baseCanonical || visited.has(baseCanonical)) break;
    visited.add(baseCanonical);

    const baseSd = await loadProfileSafe(sdLoader, currentUrl, sd, fhirVersion);
    if (!baseSd) break;

    const elements: ElementDefinition[] = [
      ...(Array.isArray(baseSd.snapshot?.element) ? baseSd.snapshot.element : []),
      ...(Array.isArray(baseSd.differential?.element) ? baseSd.differential.element : []),
    ];
    for (const candidate of elements) {
      if (isRecord(candidate) && candidate.path === elementPath && typeof candidate.binding?.strength === 'string') {
        return candidate.binding.strength;
      }
    }
    currentUrl = typeof baseSd.baseDefinition === 'string' ? baseSd.baseDefinition : undefined;
  }

  return undefined;
}

/**
 * Validates FHIR `obligation-profile` restrictions and `inherit-obligations`
 * extension targets on StructureDefinitions.
 */
export async function validateSdObligationProfiles(
  sd: StructureDefinition,
  fhirVersion: 'R4' | 'R5' | 'R6',
  sdLoader: StructureDefinitionLoader,
): Promise<ValidationIssue[]> {
  const issues: ValidationIssue[] = [];

  if (isObligationProfile(sd) && Array.isArray(sd.differential?.element)) {
    for (let i = 0; i < sd.differential.element.length; i++) {
      const elem = sd.differential.element[i];
      if (!isRecord(elem)) continue;
      const elemPath = typeof elem.path === 'string' ? elem.path : 'unknown';

      const exts = (elem as { extension?: unknown }).extension;
      if (Array.isArray(exts)) {
        for (let e = 0; e < exts.length; e++) {
          const ext = exts[e];
          if (!isRecord(ext) || typeof ext.url !== 'string') continue;
          if (ALLOWED_OBLIGATION_ELEMENT_EXTS.has(ext.url)) continue;
          issues.push(createValidationIssue({
            code: 'sd-obligation-disallowed-property',
            path: `StructureDefinition.differential.element[${i}].extension[${e}]`,
            resourceType: 'StructureDefinition',
            customMessage: `The element '${elemPath}' has a property 'extension#${ext.url}' which is not allowed in Obligation profiles`,
            severityOverride: 'error',
          }));
        }
      }

      if (isRecord(elem.binding)) {
        if (typeof elem.binding.strength === 'string' && typeof elem.path === 'string') {
          const baseStrength = await resolveBaseBindingStrength(sd, elem.path, fhirVersion, sdLoader);
          if (baseStrength && elem.binding.strength !== baseStrength) {
            issues.push(createValidationIssue({
              code: 'sd-obligation-binding-strength-changed',
              path: `StructureDefinition.differential.element[${i}].binding.strength`,
              resourceType: 'StructureDefinition',
              customMessage:
                `The element '${elem.path}' has a different binding strength ('${elem.binding.strength}') ` +
                `from the base ('${baseStrength}') which is not allowed in Obligation profiles`,
              severityOverride: 'error',
            }));
          }
        }
        for (const prop of Object.keys(elem.binding)) {
          if (prop === 'strength' || prop === 'extension' || prop === 'id' || prop.startsWith('_')) continue;
          issues.push(createValidationIssue({
            code: 'sd-obligation-disallowed-binding-property',
            path: `StructureDefinition.differential.element[${i}].binding.${prop}`,
            resourceType: 'StructureDefinition',
            customMessage: `The element '${elemPath}' has a binding property '${prop}' which is not allowed in Obligation profiles`,
            severityOverride: 'error',
          }));
        }
      }
    }
  }

  const rootExts = (sd as { extension?: unknown }).extension;
  if (Array.isArray(rootExts)) {
    for (let k = 0; k < rootExts.length; k++) {
      const ext = rootExts[k];
      if (!isRecord(ext) || ext.url !== INHERIT_OBLIGATIONS_EXT || typeof ext.valueCanonical !== 'string') continue;
      const targetSd = await loadProfileSafe(sdLoader, ext.valueCanonical, sd, fhirVersion);
      if (!targetSd) continue;

      if (!isObligationProfile(targetSd)) {
        issues.push(createValidationIssue({
          code: 'sd-inherit-obligations-not-obligation-profile',
          path: `StructureDefinition.extension[${k}]`,
          resourceType: 'StructureDefinition',
          customMessage: `The profile '${ext.valueCanonical}' is not marked as an obligation profile`,
          severityOverride: 'error',
        }));
      } else if (
        sd.baseDefinition
        && targetSd.baseDefinition
        && sd.baseDefinition.split('|')[0] !== targetSd.baseDefinition.split('|')[0]
      ) {
        issues.push(createValidationIssue({
          code: 'sd-inherit-obligations-different-base',
          path: `StructureDefinition.extension[${k}]`,
          resourceType: 'StructureDefinition',
          customMessage:
            `The profile '${ext.valueCanonical}' has a different base '${targetSd.baseDefinition}' from '${sd.baseDefinition}'`,
          severityOverride: 'error',
        }));
      }
    }
  }

  return issues;
}
