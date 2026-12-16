import type { ValidationIssue } from '@records-fhir/validation-types';
import { getNestedValue } from '../core/executors/structural-executor-helpers.js';
import { ProfileReferenceUnavailableError, profileReferenceUnavailableIssue } from '../core/profile-reference-authority.js';
import { getOrCreateSharedSnapshotGenerator } from '../core/snapshot-generator.js';
import type { StructureDefinitionLoader } from '../core/structure-definition-loader.js';
import type { ElementDefinition, StructureDefinition } from '../core/structure-definition-types.js';
import { createValidationIssue } from '../issues/index.js';
import { parentComplexElementAbsent } from './complex-type-path-rules.js';
import type { DatatypeInvariantEvaluator } from './datatype-invariant-evaluator.js';
import { ElementRulesValidator } from './element-rules-validator.js';
import { SlicingValidator } from './slicing-validator.js';

type FhirVersion = 'R4' | 'R5' | 'R6';

const SKIPPED_CHOICE_TYPES = new Set(['Extension', 'Resource', 'DomainResource']);
const elementRulesValidator = new ElementRulesValidator();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isMissingValue(value: unknown): boolean {
  return value === undefined
    || value === null
    || (Array.isArray(value) && value.length === 0)
    || (typeof value === 'string' && value.trim().length === 0);
}

function parseFiniteMax(max: string | undefined): number | undefined {
  if (typeof max !== 'string' || max === '*' || max.length === 0) return undefined;
  const parsed = Number.parseInt(max, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function formatCandidateLabel(url: string, sd: StructureDefinition): string {
  const versioned = sd.version ? `${url}|${sd.version}` : url;
  return sd.name ? `${versioned} [${sd.name}]` : versioned;
}

async function ensureSnapshot(
  sd: StructureDefinition | null,
  fhirVersion: FhirVersion,
  sdLoader: StructureDefinitionLoader,
): Promise<StructureDefinition | null> {
  if (!sd) return null;
  if (sd.snapshot?.element?.length) return sd;
  if (!sd.differential?.element?.length && !sd.baseDefinition) return null;
  try {
    const elements = await getOrCreateSharedSnapshotGenerator(sdLoader).generateSnapshot(sd, { fhirVersion });
    return elements.length > 0 ? { ...sd, snapshot: { element: elements } } : null;
  } catch {
    return null;
  }
}

function createChoiceSlicingValidator(
  sdLoader: StructureDefinitionLoader,
): SlicingValidator {
  const slicing = new SlicingValidator();
  slicing.setTypeProfileResolver(async (canonical, version, source) => {
    const targetVersion = version ?? 'R4';
    try {
      const loaded = typeof sdLoader.loadReferencedProfile === 'function'
        ? await sdLoader.loadReferencedProfile(canonical, source ?? ({} as StructureDefinition), targetVersion)
        : await sdLoader.loadProfile(canonical, targetVersion);
      return await ensureSnapshot(loaded, targetVersion, sdLoader);
    } catch {
      return null;
    }
  });
  return slicing;
}

function validateCandidateSubElements(
  value: Record<string, unknown>,
  sd: StructureDefinition,
  candidateUrl: string,
  typeCode: string,
  basePath: string,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const label = formatCandidateLabel(candidateUrl, sd);
  const resourceType = basePath.split('.')[0] || typeCode;
  const typePrefix = `${typeCode}.`;
  const pushCardIssue = (code: 'structural-required-element-missing' | 'structural-cardinality-violation', msg: string) =>
    issues.push(createValidationIssue({ code, path: basePath, resourceType, profile: candidateUrl, customMessage: msg, severityOverride: 'error' }));

  for (const el of sd.snapshot?.element ?? []) {
    if (!el.path || el.path === typeCode || !el.path.startsWith(typePrefix)) continue;
    if (el.sliceName || (typeof el.id === 'string' && el.id.includes(':'))) continue;

    const rel = el.path.slice(typePrefix.length);
    let subVal = getNestedValue(value, rel);
    if (subVal === undefined && !rel.includes('.') && rel in value) {
      subVal = value[rel];
    }

    const min = el.min ?? 0;
    if (isMissingValue(subVal)) {
      if (min > 0 && !parentComplexElementAbsent(value, rel)) {
        pushCardIssue('structural-required-element-missing', `${el.path}: minimum required = ${min}, but only found 0 (from ${label})`);
      }
      continue;
    }

    const maxVal = parseFiniteMax(el.max);
    if (Array.isArray(subVal)) {
      if (min > 0 && subVal.length < min) {
        pushCardIssue('structural-cardinality-violation', `${el.path}: minimum required = ${min}, but only found ${subVal.length} (from ${label})`);
      }
      if (maxVal !== undefined && subVal.length > maxVal) {
        pushCardIssue('structural-cardinality-violation', `${el.path}: max allowed = ${maxVal}, but found ${subVal.length} (from ${label})`);
      }
    } else if (el.max === '0') {
      pushCardIssue('structural-cardinality-violation', `${el.path}: max allowed = 0, but found 1 (from ${label})`);
    }

    issues.push(
      ...elementRulesValidator.validate(subVal, el, `${basePath}.${rel}`, candidateUrl)
        .filter(i => i.severity === 'error' || i.severity === 'fatal'),
    );
  }

  return issues;
}

async function validateCandidateSlicing(
  value: Record<string, unknown>,
  sd: StructureDefinition,
  candidateUrl: string,
  typeCode: string,
  basePath: string,
  fhirVersion: FhirVersion,
  sdLoader: StructureDefinitionLoader,
): Promise<ValidationIssue[]> {
  const slicedElements = (sd.snapshot?.element ?? [])
    .filter((el): el is ElementDefinition & { path: string } =>
      Boolean(el.slicing && el.path && el.path.startsWith(`${typeCode}.`)));
  if (slicedElements.length === 0) return [];

  const slicingValidator = createChoiceSlicingValidator(sdLoader);
  const preparedSd = slicingValidator.prepareProfileForSlicing(sd);
  const typePrefix = `${typeCode}.`;
  const issues: ValidationIssue[] = [];

  for (const slicedEl of slicedElements) {
    const rel = slicedEl.path.slice(typePrefix.length);
    let raw = getNestedValue(value, rel);
    if (raw === undefined && !rel.includes('.') && rel in value) raw = value[rel];
    const items = Array.isArray(raw) ? raw : (raw !== undefined && raw !== null ? [raw] : []);
    const sliceIssues = await slicingValidator.validateSlicing(
      items,
      slicedEl.path,
      preparedSd,
      undefined,
      slicedEl.id,
      fhirVersion,
      value,
      slicedEl.path,
    );

    for (const issue of sliceIssues) {
      if (issue.severity !== 'error' && issue.severity !== 'fatal') continue;
      let mappedPath = basePath;
      if (issue.path && issue.path !== slicedEl.path) {
        mappedPath = issue.path.startsWith(typePrefix)
          ? `${basePath}.${issue.path.slice(typePrefix.length)}`
          : basePath;
      }
      issues.push({
        ...issue,
        path: mappedPath,
        profile: candidateUrl,
      });
    }
  }

  return issues;
}

async function loadChoiceCandidates(
  uniqueUrls: readonly string[],
  typeCode: string,
  parentStructureDef: StructureDefinition | undefined,
  fhirVersion: FhirVersion,
  sdLoader: StructureDefinitionLoader,
): Promise<Array<{ url: string; sd: StructureDefinition }> | null> {
  const loadedCandidates: Array<{ url: string; sd: StructureDefinition }> = [];
  for (const url of uniqueUrls) {
    let loaded: StructureDefinition | null = null;
    try {
      loaded = typeof sdLoader.loadReferencedProfile === 'function' && parentStructureDef
        ? await sdLoader.loadReferencedProfile(url, parentStructureDef, fhirVersion)
        : await sdLoader.loadProfile(url, fhirVersion);
    } catch {
      loaded = null;
    }
    const sd = await ensureSnapshot(loaded, fhirVersion, sdLoader);
    if (!sd?.snapshot?.element?.length) return null;
    if (sd.type === typeCode) {
      loadedCandidates.push({ url, sd });
    }
  }
  return loadedCandidates.length >= 2 ? loadedCandidates : null;
}

/**
 * Validates a complex datatype value against multiple alternative `type.profile`
 * choices (`ElementDefinition.type[].profile` with `length >= 2`).
 *
 * Succeeds if one candidate conforms with zero errors, warns when multiple
 * candidates match, and reports choice-unmatched + candidate errors if none do.
 */
export async function validateComplexTypeProfileChoices(params: {
  value: Record<string, unknown>;
  typeCode: string;
  profileUrls: readonly string[];
  basePath: string;
  parentStructureDef?: StructureDefinition;
  fhirVersion: FhirVersion;
  sdLoader: StructureDefinitionLoader;
  datatypeInvariantEvaluator: DatatypeInvariantEvaluator;
}): Promise<ValidationIssue[]> {
  const {
    value, typeCode, profileUrls, basePath, parentStructureDef, fhirVersion, sdLoader, datatypeInvariantEvaluator,
  } = params;

  const uniqueUrls = [...new Set(profileUrls.filter((u): u is string => typeof u === 'string' && u.length > 0))];
  if (uniqueUrls.length < 2 || SKIPPED_CHOICE_TYPES.has(typeCode)) return [];

  const loadedCandidates = await loadChoiceCandidates(uniqueUrls, typeCode, parentStructureDef, fhirVersion, sdLoader);
  if (!loadedCandidates) return [];

  const matchedCandidates: Array<{ url: string; sd: StructureDefinition }> = [];
  const attempts: Array<{ url: string; sd: StructureDefinition; errors: ValidationIssue[] }> = [];
  for (const { url, sd } of loadedCandidates) {
    const errors: ValidationIssue[] = [
      ...validateCandidateSubElements(value, sd, url, typeCode, basePath),
      ...datatypeInvariantEvaluator.evaluate({
        value, structureDef: sd, basePath, profileUrl: url, fhirVersion,
      }).filter(i => i.severity === 'error' || i.severity === 'fatal'),
      ...await validateCandidateSlicing(value, sd, url, typeCode, basePath, fhirVersion, sdLoader),
    ];

    if (errors.length === 0) {
      matchedCandidates.push({ url, sd });
    } else {
      attempts.push({ url, sd, errors });
    }
  }

  const resourceType = basePath.split('.')[0] || typeCode;
  if (matchedCandidates.length === 1) return [];
  if (matchedCandidates.length > 1) {
    return [createValidationIssue({
      code: 'profile-type-profile-choice-multiple',
      path: basePath,
      resourceType,
      profile: parentStructureDef?.url,
      customMessage: `Found multiple matching profiles among ${loadedCandidates.length} choices: ${matchedCandidates.map(c => c.url).join(', ')}`,
      details: { choices: uniqueUrls, matchedProfiles: matchedCandidates.map(c => c.url) },
      severityOverride: 'warning',
    })];
  }

  const summary = createValidationIssue({
    code: 'profile-type-profile-choice-unmatched',
    path: basePath,
    resourceType,
    profile: parentStructureDef?.url,
    customMessage: `Unable to find a match for the specified profile among choices: ${uniqueUrls.join(', ')}`,
    details: { choices: uniqueUrls },
    severityOverride: 'error',
  });

  const candidateIssues: ValidationIssue[] = [];
  for (const attempt of attempts) {
    const label = formatCandidateLabel(attempt.url, attempt.sd);
    for (const err of attempt.errors) {
      candidateIssues.push({
        ...err,
        message: `${err.message} (validating against ${label})`,
        details: {
          ...(isRecord(err.details) ? err.details : {}),
          alternativeProfile: attempt.url,
        },
      });
    }
  }

  return [summary, ...candidateIssues];
}

/**
 * Validates that a single non-core `ElementDefinition.type.profile` reference
 * resolves against the package loader or its owning parent StructureDefinition.
 */
export async function validateSingleTypeProfileResolution(params: {
  profileUrl: unknown;
  basePath: string;
  parentStructureDef?: StructureDefinition;
  fhirVersion: FhirVersion;
  sdLoader: StructureDefinitionLoader;
}): Promise<ValidationIssue | null> {
  const { profileUrl, basePath, parentStructureDef, fhirVersion, sdLoader } = params;
  if (
    typeof profileUrl !== 'string'
    || !profileUrl
    || profileUrl.startsWith('http://hl7.org/fhir/StructureDefinition/')
  ) {
    return null;
  }
  let resolved: StructureDefinition | null = null;
  try {
    resolved = parentStructureDef && typeof sdLoader.loadReferencedProfile === 'function'
      ? await sdLoader.loadReferencedProfile(profileUrl, parentStructureDef, fhirVersion)
      : await sdLoader.loadProfile(profileUrl, fhirVersion);
  } catch (error: unknown) {
    if (error instanceof ProfileReferenceUnavailableError) {
      return profileReferenceUnavailableIssue(error, basePath);
    }
    resolved = null;
  }
  if (resolved) return null;
  return createValidationIssue({
    code: 'profile-type-profile-not-found',
    path: basePath,
    resourceType: basePath.split('.')[0],
    customMessage: `Unknown profile ${profileUrl}`,
    severityOverride: 'error',
  });
}
