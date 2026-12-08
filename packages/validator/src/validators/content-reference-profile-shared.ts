import type { ValidationIssue } from '@records-fhir/validation-types';
import { createValidationIssue } from '../issues/index.js';
import type { ElementDefinition, StructureDefinition } from '../core/structure-definition-types.js';
import type { StructureDefinitionLoader } from '../core/structure-definition-loader.js';
import { matchesPattern, valueMatchesFixedConstraint } from './slice-utils.js';
import {
  describePatternMismatch,
  extractFixedConstraint,
  extractMaxValue,
  extractMinValue,
  extractPatternValue,
  formatProfileIssueValue,
} from './deep-profile-constraint-utils.js';

export const CONTENT_REFERENCE_PROFILE_EXT_URL =
  'http://hl7.org/fhir/StructureDefinition/contentReferenceProfile';

export type CrpFhirVersion = 'R4' | 'R5' | 'R6';
export type JsonRecord = Record<string, unknown>;

export interface ParsedCrp {
  raw: string;
  valid: boolean;
  isFragmentOnly: boolean;
  profileUrl: string;
  elementId: string;
}

export function parseContentReferenceProfile(raw: string): ParsedCrp {
  const hashIdx = raw.indexOf('#');
  if (hashIdx < 0) {
    return { raw, valid: false, isFragmentOnly: false, profileUrl: '', elementId: '' };
  }
  const profileUrl = raw.slice(0, hashIdx);
  const elementId = raw.slice(hashIdx + 1);
  if (profileUrl.length === 0) {
    return { raw, valid: false, isFragmentOnly: true, profileUrl: '', elementId };
  }
  const valid = elementId.length > 0 && /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(profileUrl);
  return { raw, valid, isFragmentOnly: false, profileUrl, elementId };
}

export const crpIssues = {
  invalid(
    raw: string, elementPath: string, sourceLabel: string, path: string, resourceType: string,
  ): ValidationIssue {
    return createValidationIssue({
      code: 'sd-content-reference-profile-invalid',
      path,
      resourceType,
      customMessage:
        `The contentReferenceProfile '${raw}' on ${elementPath} in profile ${sourceLabel} ` +
        `is not a valid element reference: the value must be a canonical URL for the profile, followed by '#' and the element id`,
      severityOverride: 'error',
    });
  },
  missingProfile(
    raw: string, targetUrl: string, elementPath: string, sourceLabel: string, path: string, resourceType: string,
  ): ValidationIssue {
    return createValidationIssue({
      code: 'sd-content-reference-profile-not-found',
      path,
      resourceType,
      customMessage:
        `The contentReferenceProfile '${raw}' on ${elementPath} in profile ${sourceLabel} ` +
        `refers to the profile ${targetUrl}, which could not be found`,
      severityOverride: 'error',
    });
  },
  missingElement(
    raw: string, elementId: string, elementPath: string, sourceLabel: string, targetLabel: string, path: string, resourceType: string,
  ): ValidationIssue {
    return createValidationIssue({
      code: 'sd-content-reference-profile-not-found',
      path,
      resourceType,
      customMessage:
        `The contentReferenceProfile '${raw}' on ${elementPath} in profile ${sourceLabel} ` +
        `refers to the element ${elementId}, which does not exist in ${targetLabel}`,
      severityOverride: 'error',
    });
  },
};

export function findTargetElement(elements: ElementDefinition[], elementId: string): ElementDefinition | undefined {
  return elements.find(el => el.id === elementId || el.path === elementId);
}

export function getCrpValues(el: ElementDefinition): string[] {
  const exts = Array.isArray(el.extension) ? el.extension : [];
  const values: string[] = [];
  for (const ext of exts) {
    if (!isRecord(ext) || ext.url !== CONTENT_REFERENCE_PROFILE_EXT_URL) continue;
    const raw = extractExtUri(ext);
    if (raw !== undefined) values.push(raw);
  }
  return values;
}

export function extractExtUri(ext: JsonRecord): string | undefined {
  if (typeof ext.valueUri === 'string') return ext.valueUri;
  if (typeof ext.valueCanonical === 'string') return ext.valueCanonical;
  return undefined;
}

export function collectContainedIds(sd: StructureDefinition): Set<string> {
  const ids = new Set<string>();
  const contained = (sd as JsonRecord).contained;
  if (!Array.isArray(contained)) return ids;
  for (const entry of contained) {
    if (isRecord(entry) && typeof entry.id === 'string' && entry.id) ids.add(entry.id);
  }
  return ids;
}

export const crpVisited = {
  mark(map: WeakMap<object, Set<string>>, node: object, key: string): void {
    let set = map.get(node);
    if (!set) {
      set = new Set();
      map.set(node, set);
    }
    set.add(key);
  },
  has(map: WeakMap<object, Set<string>>, node: object, key: string): boolean {
    return map.get(node)?.has(key) ?? false;
  },
};

export function formatProfileLabel(sd: StructureDefinition): string {
  return sd.version ? `${sd.url}|${sd.version}` : (sd.url || sd.id || 'unknown');
}

export function stripVersion(url: string | undefined): string {
  return typeof url === 'string' ? url.split('|')[0] : '';
}

export function parseFiniteMax(max: string | undefined): number | undefined {
  if (typeof max !== 'string' || max === '*' || max.length === 0) return undefined;
  const parsed = Number.parseInt(max, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

export async function loadSdSafe(
  sdLoader: StructureDefinitionLoader,
  url: string,
  fhirVersion: CrpFhirVersion,
  referencingSd?: StructureDefinition,
): Promise<StructureDefinition | null> {
  try {
    return referencingSd && sdLoader.loadReferencedProfile
      ? await sdLoader.loadReferencedProfile(url, referencingSd, fhirVersion)
      : await sdLoader.loadProfile(url, fhirVersion);
  } catch {
    return null;
  }
}

export function getElementArray(section: unknown): ElementDefinition[] {
  if (!isRecord(section) || !Array.isArray(section.element)) return [];
  return section.element.filter(isRecord) as ElementDefinition[];
}

export function validateCrpChildValueConstraints(
  value: unknown,
  path: string,
  childDef: ElementDefinition,
  resourceType: string,
  profileLabel: string,
  issues: ValidationIssue[],
): void {
  const fixed = extractFixedConstraint(childDef);
  if (fixed && fixed.value !== undefined && !valueMatchesFixedConstraint(value, fixed.value, fixed.key)) {
    const elemId = childDef.id ?? childDef.path;
    issues.push(createValidationIssue({
      code: 'profile-fixed-value-mismatch',
      path,
      resourceType,
      customMessage: `Value is '${formatProfileIssueValue(value)}' but is fixed to '${formatProfileIssueValue(fixed.value)}' in the profile ${profileLabel}#${elemId}`,
      severityOverride: 'error',
    }));
  }

  const pattern = extractPatternValue(childDef);
  if (pattern !== undefined && !matchesPattern(value, pattern)) {
    const mismatch = describePatternMismatch(path, value, pattern);
    issues.push(createValidationIssue({
      code: 'profile-pattern-mismatch',
      path,
      resourceType,
      customMessage: mismatch.message,
      severityOverride: 'error',
      details: mismatch.details,
    }));
  }

  if (childDef.maxLength !== undefined && typeof value === 'string' && value.length > childDef.maxLength) {
    issues.push(createValidationIssue({
      code: 'profile-max-length-exceeded',
      path,
      resourceType,
      customMessage: `String length ${value.length} exceeds maximum ${childDef.maxLength}`,
      severityOverride: 'error',
    }));
  }

  if (typeof value === 'number') {
    const minValue = extractMinValue(childDef);
    if (minValue !== undefined && value < minValue) {
      issues.push(createValidationIssue({
        code: 'profile-value-below-min',
        path,
        resourceType,
        customMessage: `Value ${value} is less than minimum allowed ${minValue}`,
        severityOverride: 'error',
      }));
    }
    const maxValue = extractMaxValue(childDef);
    if (maxValue !== undefined && value > maxValue) {
      issues.push(createValidationIssue({
        code: 'profile-value-above-max',
        path,
        resourceType,
        customMessage: `Value ${value} exceeds maximum allowed ${maxValue}`,
        severityOverride: 'error',
      }));
    }
  }
}

export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
