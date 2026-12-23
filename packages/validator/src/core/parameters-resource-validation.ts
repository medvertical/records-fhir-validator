import type { ValidationIssue } from '@records-fhir/validation-types';
import type { ElementDefinition, StructureDefinition } from './structure-definition-types.js';
import { getDeclaredProfiles, getPrimaryDeclaredProfile } from './validation-utils.js';
import type { FhirResourceRecord } from '../reference/bundle-reference-finder.js';
import { awaitAllDrained } from '../utils/sensitive-logging-metadata.js';

export interface ParametersEmbeddedResource {
  resource: FhirResourceRecord;
  /** Instance path of the embedded resource, e.g. "Parameters.parameter[0].resource". */
  pathPrefix: string;
  profileUrl: string;
  /** Required profile from the enclosing Parameters profile's parameter[:slice].resource type.profile. */
  requiredProfileUrl?: string;
}

/**
 * Parameters carries whole resources in parameter[].resource (and nested
 * part[].resource). The Parameters snapshot walk deliberately skips
 * "Parameters.parameter…resource." internals, so — like Bundle entries and
 * contained resources — each embedded resource must be validated as its own
 * resource tree or its primitives get no validation at all.
 */
export function collectParametersEmbeddedResources(
  resource: unknown,
  structureDef?: StructureDefinition,
): ParametersEmbeddedResource[] {
  if (
    !isRecord(resource)
    || resource.resourceType !== 'Parameters'
    || !Array.isArray(resource.parameter)
  ) {
    return [];
  }
  const elements = structureDef?.snapshot?.element ?? structureDef?.differential?.element ?? [];
  const collected: ParametersEmbeddedResource[] = [];
  collectFromParameterList(resource.parameter, 'Parameters.parameter', 'Parameters.parameter', undefined, elements, collected);
  return collected;
}

const MAX_PARAMETER_PART_DEPTH = 200;

function collectFromParameterList(
  parameters: unknown[],
  pathPrefix: string,
  elementPath: string,
  parentScopeId: string | undefined,
  elements: readonly ElementDefinition[],
  collected: ParametersEmbeddedResource[],
  visited = new WeakSet<object>(),
  depth = 0,
): void {
  if (depth >= MAX_PARAMETER_PART_DEPTH || visited.has(parameters)) return;
  visited.add(parameters);
  try {
    parameters.forEach((parameter, index) => {
      if (!isRecord(parameter) || visited.has(parameter)) return;
      visited.add(parameter);
      try {
        const matchedSliceId = findMatchingParameterSliceId(parameter, elementPath, parentScopeId, elements);
        const embedded = parameter.resource;
        if (isRecord(embedded) && typeof embedded.resourceType === 'string') {
          const declaredPrimary = getPrimaryDeclaredProfile(embedded);
          const requiredProfileUrl = resolveParameterResourceProfile(
            embedded.resourceType,
            elementPath,
            matchedSliceId,
            elements,
          );
          collected.push({
            resource: embedded,
            pathPrefix: `${pathPrefix}[${index}].resource`,
            profileUrl: declaredPrimary
              ?? requiredProfileUrl
              ?? `http://hl7.org/fhir/StructureDefinition/${embedded.resourceType}`,
            ...(requiredProfileUrl ? { requiredProfileUrl } : {}),
          });
        }
        if (Array.isArray(parameter.part)) {
          collectFromParameterList(
            parameter.part,
            `${pathPrefix}[${index}].part`,
            `${elementPath}.part`,
            matchedSliceId,
            elements,
            collected,
            visited,
            depth + 1,
          );
        }
      } finally {
        visited.delete(parameter);
      }
    });
  } finally {
    visited.delete(parameters);
  }
}

function findMatchingParameterSliceId(
  parameter: FhirResourceRecord,
  elementPath: string,
  parentScopeId: string | undefined,
  elements: readonly ElementDefinition[],
): string | undefined {
  const paramName = typeof parameter.name === 'string' ? parameter.name : undefined;
  if (!paramName || elements.length === 0) return undefined;
  for (const element of elements) {
    if (element.path !== elementPath || !element.sliceName) continue;
    const sliceId = element.id ?? `${parentScopeId ? `${parentScopeId}.part` : elementPath}:${element.sliceName}`;
    if (parentScopeId && !sliceId.startsWith(`${parentScopeId}.`)) continue;
    const nameElement = elements.find(candidate =>
      candidate.id === `${sliceId}.name` && candidate.path === `${elementPath}.name`,
    );
    const expectedName = extractExpectedName(nameElement);
    if (expectedName !== undefined && expectedName === paramName) {
      return sliceId;
    }
  }
  return undefined;
}

function extractExpectedName(element: ElementDefinition | undefined): string | undefined {
  if (!element) return undefined;
  const raw = element as unknown as Record<string, unknown>;
  for (const key of ['fixedString', 'patternString', 'fixedCode', 'patternCode']) {
    if (typeof raw[key] === 'string') return raw[key];
  }
  return undefined;
}

/**
 * Resolves a single unambiguous profile from `Parameters.parameter[:slice].resource`
 * `type[].profile`. Mirrors `getBundleEntryRequiredProfile`: multiple alternative
 * profiles on `type.profile` fail open here rather than forcing every alternative.
 */
function resolveParameterResourceProfile(
  resourceType: string,
  elementPath: string,
  matchedSliceId: string | undefined,
  elements: readonly ElementDefinition[],
): string | undefined {
  if (elements.length === 0) return undefined;
  const resourcePath = `${elementPath}.resource`;
  const sliceResourceElement = matchedSliceId
    ? elements.find(candidate => candidate.id === `${matchedSliceId}.resource` && candidate.path === resourcePath)
    : undefined;
  const targetElement = sliceResourceElement
    ?? elements.find(candidate => candidate.path === resourcePath && !candidate.sliceName && !candidate.id?.includes(':'));
  if (!targetElement?.type?.length) return undefined;

  const profiles = new Set<string>();
  for (const typeEntry of targetElement.type) {
    const code = typeof typeEntry?.code === 'string' ? typeEntry.code : undefined;
    if (code && code !== 'Resource' && code !== 'DomainResource' && code !== resourceType) continue;
    const typeProfiles = Array.isArray(typeEntry?.profile) ? typeEntry.profile : [];
    for (const profile of typeProfiles) {
      if (typeof profile === 'string' && profile.length > 0) profiles.add(profile);
    }
  }
  return profiles.size === 1 ? [...profiles][0] : undefined;
}

export function rebaseParametersEmbeddedIssue(
  issue: ValidationIssue,
  pathPrefix: string,
  embeddedResource: FhirResourceRecord,
): ValidationIssue {
  const embeddedResourceType = embeddedResource.resourceType as string;
  const originalPath = issue.path || '';
  const rebasedPath = originalPath === embeddedResourceType
    ? pathPrefix
    : originalPath.startsWith(`${embeddedResourceType}.`)
      ? `${pathPrefix}.${originalPath.slice(embeddedResourceType.length + 1)}`
      : originalPath ? `${pathPrefix}.${originalPath}` : pathPrefix;
  const existingDetails = issue.details && typeof issue.details === 'object' ? issue.details : {};

  return {
    ...issue,
    path: rebasedPath,
    resourceType: 'Parameters',
    details: {
      ...existingDetails,
      embeddedResourceType,
      ...(typeof embeddedResource.id === 'string' ? { embeddedResourceId: embeddedResource.id } : {}),
      originalPath,
    },
  };
}

interface ParametersValidationOptions {
  recursionDepth: number;
  maxDepth: number;
  structureDef?: StructureDefinition;
  validate(
    resource: FhirResourceRecord,
    profileUrl: string,
    recursionDepth: number,
    skipEmbeddedValidation?: boolean,
  ): Promise<ValidationIssue[]>;
}

export async function validateParametersResourceTree(
  resource: unknown,
  options: ParametersValidationOptions,
): Promise<ValidationIssue[]> {
  if (options.recursionDepth >= options.maxDepth) return [];
  const embeddedResources = collectParametersEmbeddedResources(resource, options.structureDef);
  if (embeddedResources.length === 0) return [];

  const nested = await awaitAllDrained(embeddedResources.map(async embedded => {
    const issues: ValidationIssue[] = [];
    const profiles = [...new Set([
      embedded.profileUrl,
      ...(embedded.requiredProfileUrl ? [embedded.requiredProfileUrl] : []),
      ...getDeclaredProfiles(embedded.resource),
    ])];
    for (const [index, profile] of profiles.entries()) {
      issues.push(...await options.validate(embedded.resource, profile, options.recursionDepth + 1, index > 0));
    }
    // Metadata expectations (missing-meta etc.) apply to the exchanged
    // Parameters envelope, not to each embedded payload resource.
    return issues
      .filter(issue => issue.aspect !== 'metadata')
      .map(issue => rebaseParametersEmbeddedIssue(issue, embedded.pathPrefix, embedded.resource));
  }));

  return nested.flat();
}

function isRecord(value: unknown): value is FhirResourceRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
