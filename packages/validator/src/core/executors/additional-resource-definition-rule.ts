import type { ValidationIssue } from '@records-fhir/validation-types';
import { createValidationIssue } from '../../issues/index.js';
import { KNOWN_FHIR_RESOURCE_TYPES } from '../../reference/reference-resource-types.js';
import type { StructureDefinition } from '../structure-definition-types.js';
import type { StructureDefinitionLoader } from '../structure-definition-loader.js';

/**
 * FHIR R5+ Additional Resources (e.g. SQL-on-FHIR `ViewDefinition`) declare a
 * `resourceDefinition` canonical naming the root additional resource
 * StructureDefinition (not a derived profile constraining it).
 */
export async function validateAdditionalResourceDefinition(
  resource: Record<string, unknown>,
  structureDef: StructureDefinition | undefined,
  resourceType: string,
  fhirVersion: 'R4' | 'R5' | 'R6',
  sdLoader: StructureDefinitionLoader,
): Promise<ValidationIssue[]> {
  if (!structureDef || structureDef.kind !== 'resource') return [];
  const actual = typeof resource.resourceDefinition === 'string' ? resource.resourceDefinition.trim() : '';
  if (KNOWN_FHIR_RESOURCE_TYPES.has(resourceType)) {
    if (!actual) return [];
    const expectedCore = `http://hl7.org/fhir/StructureDefinition/${resourceType}`;
    const [actualBase] = actual.split('|');
    if (actualBase === expectedCore) return [];
    return [createValidationIssue({
      code: 'structural-additional-resource-definition-invalid',
      path: resourceType,
      resourceType,
      customMessage: `The value for resourceDefinition of '${actual}' does not match the required value '${expectedCore}'`,
      severityOverride: 'error',
    })];
  }

  const rootSd = await resolveRootAdditionalResourceSd(structureDef, resourceType, fhirVersion, sdLoader);
  if (!rootSd?.url || !hasAdditionalResourceExtension(rootSd)) return [];

  const expectedVersioned = rootSd.version ? `${rootSd.url}|${rootSd.version}` : rootSd.url;

  if (!actual) {
    return [createValidationIssue({
      code: 'structural-additional-resource-definition-missing',
      path: resourceType,
      resourceType,
      customMessage: `This resource is an additional resource, so must have a resourceDefinition of '${expectedVersioned}'`,
      severityOverride: 'error',
    })];
  }

  const [actualBase, actualVersion] = actual.split('|');
  const matchesBase = actualBase === rootSd.url;
  const matchesVersion = !actualVersion || !rootSd.version || actualVersion === rootSd.version;
  if (!matchesBase || !matchesVersion) {
    return [createValidationIssue({
      code: 'structural-additional-resource-definition-invalid',
      path: resourceType,
      resourceType,
      customMessage: `The value for resourceDefinition of '${actual}' must be '${expectedVersioned}'`,
      severityOverride: 'error',
    })];
  }

  return [];
}

async function resolveRootAdditionalResourceSd(
  start: StructureDefinition,
  resourceType: string,
  fhirVersion: 'R4' | 'R5' | 'R6',
  sdLoader: StructureDefinitionLoader,
): Promise<StructureDefinition | null> {
  let current: StructureDefinition | null = start;
  const visited = new Set<string>();
  while (current) {
    if (current.derivation === 'specialization' && current.type === resourceType) {
      return current;
    }
    const baseUrl: string | undefined = typeof current.baseDefinition === 'string' ? current.baseDefinition : undefined;
    if (!baseUrl || visited.has(baseUrl)) break;
    visited.add(baseUrl);
    const parent: StructureDefinition | null =
      await sdLoader.loadProfile(baseUrl, fhirVersion).catch(() => null)
      ?? (baseUrl.includes('|')
        ? await sdLoader.loadProfile(baseUrl.split('|')[0], fhirVersion).catch(() => null)
        : null);
    if (!parent || parent.type !== resourceType) break;
    current = parent;
  }
  return current?.derivation === 'specialization' && current.type === resourceType ? current : null;
}

function hasAdditionalResourceExtension(sd: StructureDefinition): boolean {
  const extensions = (sd as unknown as { extension?: unknown }).extension;
  if (!Array.isArray(extensions)) return false;
  return extensions.some(ext => {
    if (!ext || typeof ext !== 'object' || Array.isArray(ext)) return false;
    const rec = ext as Record<string, unknown>;
    return rec.url === 'http://hl7.org/fhir/tools/StructureDefinition/additional-resource'
      && rec.valueBoolean !== false;
  });
}
