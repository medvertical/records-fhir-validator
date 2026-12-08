/**
 * OperationDefinition Parameter vs Input/Output Profile Cross-Validator
 *
 * Cross-checks OperationDefinition.parameter[] declarations against the
 * Parameters slices defined in OperationDefinition.inputProfile and
 * OperationDefinition.outputProfile (presence, min/max, allowed types,
 * and targetProfile alignment).
 */

import type { ValidationIssue } from '@records-fhir/validation-types';
import { createValidationIssue } from '../issues/index.js';
import type { StructureDefinitionLoader } from '../core/structure-definition-loader.js';
import type { ElementDefinition, StructureDefinition } from '../core/structure-definition-types.js';

const ALLOWED_TYPE_EXTENSION = 'http://hl7.org/fhir/StructureDefinition/operationdefinition-allowed-type';

interface ProfileParameterSlice {
  name: string;
  min?: number;
  max?: string;
  allowedTypes: string[];
  targetProfiles: string[];
}

interface OpDefParameterEntry {
  index: number;
  name: string;
  use: string;
  min?: number;
  max?: string;
  type?: string;
  allowedTypes: string[];
  hasAllowedTypeExtension: boolean;
  targetProfiles: string[];
}

export async function validateOperationDefinition(
  resource: unknown,
  fhirVersion: 'R4' | 'R5' | 'R6',
  sdLoader: StructureDefinitionLoader,
): Promise<ValidationIssue[]> {
  if (!isRecord(resource) || resource.resourceType !== 'OperationDefinition') return [];

  const parameters = parseOpDefParameters(resource.parameter);
  const issues: ValidationIssue[] = [];

  if (typeof resource.inputProfile === 'string' && resource.inputProfile.length > 0) {
    issues.push(...await validateProfileParameters(
      resource.inputProfile,
      'in',
      'inputProfile',
      parameters,
      fhirVersion,
      sdLoader,
    ));
  }

  if (typeof resource.outputProfile === 'string' && resource.outputProfile.length > 0) {
    issues.push(...await validateProfileParameters(
      resource.outputProfile,
      'out',
      'outputProfile',
      parameters,
      fhirVersion,
      sdLoader,
    ));
  }

  return issues;
}

async function validateProfileParameters(
  profileUrl: string,
  use: 'in' | 'out',
  fieldName: 'inputProfile' | 'outputProfile',
  allParameters: OpDefParameterEntry[],
  fhirVersion: 'R4' | 'R5' | 'R6',
  sdLoader: StructureDefinitionLoader,
): Promise<ValidationIssue[]> {
  const profileSd = await loadProfileSafe(sdLoader, profileUrl, fhirVersion);
  if (!profileSd || profileSd.type !== 'Parameters') return [];

  const profileSlices = extractProfileParameterSlices(profileSd);
  if (profileSlices.length === 0) return [];

  const issues: ValidationIssue[] = [];
  const profileLabel = profileSd.version ? `${profileSd.url || profileUrl}|${profileSd.version}` : profileUrl;
  const opParams = allParameters.filter(p => p.use === use);
  const opParamsByName = new Map(opParams.map(p => [p.name, p]));
  const slicesByName = new Map(profileSlices.map(s => [s.name, s]));

  for (const slice of profileSlices) {
    if (!opParamsByName.has(slice.name)) {
      issues.push(createValidationIssue({
        code: 'opdef-param-profile-mismatch',
        path: `OperationDefinition.${fieldName}`,
        resourceType: 'OperationDefinition',
        customMessage:
          `The '${use}' profile ${profileLabel} defines a parameter '${slice.name}' ` +
          `but this is not in the parameters list in the operation definition`,
        severityOverride: 'warning',
      }));
    }
  }

  for (const param of opParams) {
    const slice = slicesByName.get(param.name);
    const paramPath = `OperationDefinition.${fieldName}.parameter[${param.index}]`;
    if (!slice) {
      issues.push(createValidationIssue({
        code: 'opdef-param-profile-mismatch',
        path: paramPath,
        resourceType: 'OperationDefinition',
        customMessage:
          `The '${use}' profile does not have a parameter '${param.name}' ` +
          `but it is in the parameters list in the operation definition`,
        severityOverride: 'warning',
      }));
      continue;
    }

    issues.push(...compareParameterWithSlice(param, slice, paramPath, use, profileLabel));
  }

  return issues;
}

function compareParameterWithSlice(
  param: OpDefParameterEntry,
  slice: ProfileParameterSlice,
  paramPath: string,
  use: 'in' | 'out',
  profileLabel: string,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];

  if (typeof param.min === 'number' && typeof slice.min === 'number' && slice.min !== param.min) {
    issues.push(createValidationIssue({
      code: 'opdef-param-min-mismatch',
      path: paramPath,
      resourceType: 'OperationDefinition',
      customMessage:
        `The parameter '${param.name}' has a value for 'min' of '${slice.min}' in the '${use}' profile ` +
        `${profileLabel} that is different to '${param.min}' which is the value in the parameter definition in the operation definition`,
      severityOverride: 'error',
    }));
  }

  if (typeof param.max === 'string' && typeof slice.max === 'string' && slice.max !== param.max) {
    issues.push(createValidationIssue({
      code: 'opdef-param-max-mismatch',
      path: paramPath,
      resourceType: 'OperationDefinition',
      customMessage:
        `The parameter '${param.name}' has a value for 'max' of '${slice.max}' in the '${use}' profile ` +
        `${profileLabel} that is different to '${param.max}' which is the value in the parameter definition in the operation definition`,
      severityOverride: 'error',
    }));
  }

  if (param.allowedTypes.length > 0 && slice.allowedTypes.length > 0) {
    for (const profileType of slice.allowedTypes) {
      if (!param.allowedTypes.includes(profileType)) {
        issues.push(createValidationIssue({
          code: 'opdef-param-profile-type-not-allowed',
          path: paramPath,
          resourceType: 'OperationDefinition',
          customMessage:
            `The type '${profileType}' is allowed for the parameter '${param.name}' in the '${use}' profile ` +
            `${profileLabel} but is not in the list of allowed types for the parameter in the operation definition: ${param.allowedTypes.join(', ')}`,
          severityOverride: 'error',
        }));
      }
    }
    for (const opType of param.allowedTypes) {
      if (!slice.allowedTypes.includes(opType)) {
        issues.push(createValidationIssue({
          code: 'opdef-param-type-not-allowed',
          path: paramPath,
          resourceType: 'OperationDefinition',
          customMessage:
            `The type '${opType}' is not allowed for the parameter '${param.name}' in the '${use}' profile ` +
            `${profileLabel} but is in the list of allowed types for the parameter in the operation definition (allowed types = ${slice.allowedTypes.join(', ')})`,
          severityOverride: 'error',
        }));
      }
    }
  }

  for (const opTarget of param.targetProfiles) {
    if (!slice.targetProfiles.includes(opTarget)) {
      const listed = slice.targetProfiles.length > 0 ? slice.targetProfiles.join(', ') : '(none)';
      issues.push(createValidationIssue({
        code: 'opdef-param-type-mismatch',
        path: paramPath,
        resourceType: 'OperationDefinition',
        customMessage:
          `The target profile '${opTarget}' is not allowed for the parameter '${param.name}' in the '${use}' profile ` +
          `but is in the list of target profiles for the parameter in the operation definition (profile target profiles = ${listed})`,
        severityOverride: 'error',
      }));
    }
  }

  if (!param.hasAllowedTypeExtension && (param.targetProfiles.length > 0 || param.type === 'Reference')) {
    for (const profileTarget of slice.targetProfiles) {
      if (!param.targetProfiles.includes(profileTarget)) {
        const listed = param.targetProfiles.length > 0 ? param.targetProfiles.join(', ') : '(none)';
        issues.push(createValidationIssue({
          code: 'opdef-param-type-mismatch',
          path: paramPath,
          resourceType: 'OperationDefinition',
          customMessage:
            `The target profile '${profileTarget}' is allowed for the parameter '${param.name}' in the '${use}' profile ` +
            `${profileLabel} but is not in the list of target profiles for the parameter in the operation definition: ${listed}`,
          severityOverride: 'error',
        }));
      }
    }
  }

  return issues;
}

function extractProfileParameterSlices(sd: StructureDefinition): ProfileParameterSlice[] {
  const elements = sd.snapshot?.element?.length ? sd.snapshot.element : (sd.differential?.element ?? []);
  const byId = new Map<string, ElementDefinition>();
  for (const el of elements) {
    if (el.id) byId.set(el.id, el);
  }

  const slices: ProfileParameterSlice[] = [];
  for (const el of elements) {
    if (el.path !== 'Parameters.parameter' || !el.sliceName || !el.id) continue;
    const sliceId = el.id;
    const nameEl = byId.get(`${sliceId}.name`);
    const paramName = (typeof nameEl?.fixedString === 'string' && nameEl.fixedString)
      || (typeof nameEl?.patternString === 'string' && nameEl.patternString)
      || el.sliceName;

    const allowedTypes = new Set<string>();
    const targetProfiles = new Set<string>();

    const collectFromChild = (childId: string): void => {
      const child = byId.get(childId);
      if (!child || String(child.max) === '0') return;
      for (const t of child.type ?? []) {
        if (typeof t.code === 'string' && t.code.length > 0) allowedTypes.add(t.code);
        for (const tp of t.targetProfile ?? []) {
          if (typeof tp === 'string' && tp.length > 0) targetProfiles.add(tp);
        }
      }
    };

    collectFromChild(`${sliceId}.value[x]`);
    collectFromChild(`${sliceId}.resource`);

    slices.push({
      name: paramName,
      min: typeof el.min === 'number' ? el.min : undefined,
      max: el.max !== undefined ? String(el.max) : undefined,
      allowedTypes: [...allowedTypes],
      targetProfiles: [...targetProfiles],
    });
  }

  return slices;
}

function parseOpDefParameters(raw: unknown): OpDefParameterEntry[] {
  if (!Array.isArray(raw)) return [];
  const result: OpDefParameterEntry[] = [];
  raw.forEach((entry, index) => {
    if (!isRecord(entry) || typeof entry.name !== 'string' || typeof entry.use !== 'string') return;
    const extTypes: string[] = [];
    if (Array.isArray(entry.extension)) {
      for (const ext of entry.extension) {
        if (!isRecord(ext) || ext.url !== ALLOWED_TYPE_EXTENSION) continue;
        const val = ext.valueUri ?? ext.valueCode ?? ext.valueString;
        if (typeof val === 'string' && val.length > 0) extTypes.push(val);
      }
    }
    const baseType = typeof entry.type === 'string' && entry.type.length > 0 ? entry.type : undefined;
    const allowedTypes = extTypes.length > 0 ? extTypes : (baseType ? [baseType] : []);
    const targetProfiles = Array.isArray(entry.targetProfile)
      ? entry.targetProfile.filter((t): t is string => typeof t === 'string' && t.length > 0)
      : [];

    result.push({
      index,
      name: entry.name,
      use: entry.use,
      min: typeof entry.min === 'number' ? entry.min : undefined,
      max: entry.max !== undefined ? String(entry.max) : undefined,
      type: baseType,
      allowedTypes,
      hasAllowedTypeExtension: extTypes.length > 0,
      targetProfiles,
    });
  });
  return result;
}

async function loadProfileSafe(
  sdLoader: StructureDefinitionLoader,
  url: string,
  fhirVersion: 'R4' | 'R5' | 'R6',
): Promise<StructureDefinition | null> {
  try {
    return await sdLoader.loadProfile(url, fhirVersion);
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
