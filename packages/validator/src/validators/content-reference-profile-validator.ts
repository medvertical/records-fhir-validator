import type { ValidationIssue } from '@records-fhir/validation-types';
import { getValidationTargets } from '../business-rules/index.js';
import { getOrCreateSharedSnapshotGenerator, type SnapshotGenerator } from '../core/snapshot-generator.js';
import type { StructureDefinitionLoader } from '../core/structure-definition-loader.js';
import type { ElementDefinition, StructureDefinition } from '../core/structure-definition-types.js';
import { createValidationIssue } from '../issues/index.js';
import { describePatternMismatch, extractFixedConstraint, extractMaxValue, extractMinValue, extractPatternValue, formatProfileIssueValue } from './deep-profile-constraint-utils.js';
import { matchesPattern, valueMatchesFixedConstraint } from './slice-utils.js';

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
      customMessage: `Value does not match fixed value '${formatProfileIssueValue(fixed.value)}' in the profile ${profileLabel}#${elemId}`,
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
        customMessage: `Value is less than minimum allowed ${minValue}`,
        severityOverride: 'error',
      }));
    }
    const maxValue = extractMaxValue(childDef);
    if (maxValue !== undefined && value > maxValue) {
      issues.push(createValidationIssue({
        code: 'profile-value-above-max',
        path,
        resourceType,
        customMessage: `Value exceeds maximum allowed ${maxValue}`,
        severityOverride: 'error',
      }));
    }
  }
}

export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function validateSdContentReferenceProfiles(
  sd: StructureDefinition,
  fhirVersion: CrpFhirVersion,
  sdLoader: StructureDefinitionLoader,
  snapshotGeneratorOverride?: SnapshotGenerator,
): Promise<ValidationIssue[]> {
  const issues: ValidationIssue[] = [];
  const checked = new Set<string>();
  const snapshotGenerator = snapshotGeneratorOverride ?? getOrCreateSharedSnapshotGenerator(sdLoader);
  const containedIds = collectContainedIds(sd);

  const checkSection = async (section: 'differential' | 'snapshot', elements: ElementDefinition[]) => {
    for (let i = 0; i < elements.length; i++) {
      const el = elements[i];
      const exts = Array.isArray(el.extension) ? el.extension : [];
      const elId = el.id ?? el.path ?? '';
      for (let e = 0; e < exts.length; e++) {
        const ext = exts[e];
        if (!isRecord(ext) || ext.url !== CONTENT_REFERENCE_PROFILE_EXT_URL) continue;
        const raw = extractExtUri(ext);
        if (raw === undefined) continue;
        const dedupeKey = `${elId}|${raw}`;
        if (checked.has(dedupeKey)) continue;
        checked.add(dedupeKey);

        const extPath = `StructureDefinition.${section}.element[${i}].extension[${e}]`;
        const parsed = parseContentReferenceProfile(raw);
        if (parsed.isFragmentOnly && !containedIds.has(raw.slice(1))) {
          issues.push(createValidationIssue({
            code: 'structural-internal-uri-unresolved',
            path: `${extPath}.value.ofType(uri)`,
            resourceType: 'StructureDefinition',
            customMessage:
              `The URL value '${raw}' might be wrong because it appears to point to an internal target, ` +
              `but there is no matching target`,
            severityOverride: 'warning',
          }));
        }
        const issue = await checkReferenceTarget(
          parsed, el.path ?? elId, formatProfileLabel(sd), extPath, 'StructureDefinition',
          sd, fhirVersion, sdLoader, snapshotGenerator,
        );
        if (issue) issues.push(issue);
      }
    }
  };

  await checkSection('differential', getElementArray(sd.differential));
  await checkSection('snapshot', getElementArray(sd.snapshot));
  return issues;
}

export async function validateInstanceContentReferenceProfiles(
  resource: JsonRecord,
  structureDef: StructureDefinition,
  fhirVersion: CrpFhirVersion,
  loadProfile: (url: string, version: CrpFhirVersion) => Promise<StructureDefinition | null>,
  snapshotCache: Map<string, { sd: StructureDefinition; elements: ElementDefinition[] } | null>,
  sdLoader?: StructureDefinitionLoader,
  snapshotGeneratorOverride?: SnapshotGenerator,
): Promise<ValidationIssue[]> {
  const snapshot = structureDef.snapshot?.element ?? [];
  const crpElements = snapshot.filter(el => getCrpValues(el).length > 0);
  if (crpElements.length === 0) return [];

  const resourceType = typeof resource.resourceType === 'string' ? resource.resourceType : 'Resource';
  const issues: ValidationIssue[] = [];
  const snapshotGenerator = snapshotGeneratorOverride
    ?? (sdLoader ? getOrCreateSharedSnapshotGenerator(sdLoader) : undefined);
  const resolveProfile = async (url: string) => loadAndExpandProfile(
    url, structureDef, fhirVersion, loadProfile, snapshotGenerator, snapshotCache, sdLoader,
  );

  for (const elementDef of crpElements) {
    const targets = getValidationTargets(resource, elementDef.path);
    for (const target of targets) {
      if (!isRecord(target.value)) continue;
      const visited = new WeakMap<object, Set<string>>();
      crpVisited.mark(visited, target.value, `${stripVersion(structureDef.url)}#${elementDef.id ?? elementDef.path}`);
      await applyCrpExtensions(
        target.value, target.fullPath, elementDef, structureDef, resourceType, visited, resolveProfile, issues,
      );
    }
  }
  return issues;
}

async function applyCrpExtensions(
  node: JsonRecord,
  instancePath: string,
  sourceElement: ElementDefinition,
  sourceProfile: StructureDefinition,
  resourceType: string,
  visited: WeakMap<object, Set<string>>,
  resolveProfile: (url: string) => Promise<{ sd: StructureDefinition; elements: ElementDefinition[] } | null>,
  issues: ValidationIssue[],
): Promise<void> {
  const sourceLabel = formatProfileLabel(sourceProfile);
  for (const raw of getCrpValues(sourceElement)) {
    const parsed = parseContentReferenceProfile(raw);
    if (!parsed.valid) {
      issues.push(crpIssues.invalid(raw, sourceElement.path, sourceLabel, instancePath, resourceType));
      continue;
    }
    if (
      stripVersion(parsed.profileUrl) === stripVersion(sourceProfile.url)
      && sourceElement.contentReference === `#${parsed.elementId}`
    ) {
      continue;
    }
    const target = await resolveProfile(parsed.profileUrl);
    if (!target) {
      issues.push(crpIssues.missingProfile(raw, parsed.profileUrl, sourceElement.path, sourceLabel, instancePath, resourceType));
      continue;
    }
    const targetElem = findTargetElement(target.elements, parsed.elementId);
    if (!targetElem) {
      issues.push(crpIssues.missingElement(
        raw, parsed.elementId, sourceElement.path, sourceLabel, formatProfileLabel(target.sd), instancePath, resourceType,
      ));
      continue;
    }
    const visitKey = `${stripVersion(target.sd.url)}#${targetElem.id ?? targetElem.path}`;
    if (crpVisited.has(visited, node, visitKey)) continue;
    crpVisited.mark(visited, node, visitKey);

    await validateNodeAgainstSubtree(
      node, instancePath, targetElem, target.sd, target.elements, resourceType, visited, resolveProfile, issues,
    );
  }
}

async function validateNodeAgainstSubtree(
  node: JsonRecord,
  instancePath: string,
  rootElement: ElementDefinition,
  profile: StructureDefinition,
  elements: ElementDefinition[],
  resourceType: string,
  visited: WeakMap<object, Set<string>>,
  resolveProfile: (url: string) => Promise<{ sd: StructureDefinition; elements: ElementDefinition[] } | null>,
  issues: ValidationIssue[],
): Promise<void> {
  if (getCrpValues(rootElement).length > 0) {
    await applyCrpExtensions(node, instancePath, rootElement, profile, resourceType, visited, resolveProfile, issues);
  }

  const prefix = `${rootElement.path}.`;
  const directChildren = elements.filter(el =>
    el.path.startsWith(prefix) && !el.path.slice(prefix.length).includes('.') && !el.id?.includes(':'),
  );
  const profileLabel = formatProfileLabel(profile);

  for (const childDef of directChildren) {
    const propName = childDef.path.slice(prefix.length);
    const rawVal = node[propName];
    const items = rawVal === undefined || rawVal === null ? [] : Array.isArray(rawVal) ? rawVal : [rawVal];
    const count = items.length;

    if (typeof childDef.min === 'number' && count < childDef.min) {
      issues.push(createValidationIssue({
        code: 'structural-cardinality-min',
        path: instancePath,
        resourceType,
        customMessage: `${childDef.path}: minimum required = ${childDef.min}, but only found ${count} (from ${profileLabel})`,
        severityOverride: 'error',
      }));
    }
    const maxVal = parseFiniteMax(childDef.max);
    if (maxVal !== undefined && count > maxVal) {
      issues.push(createValidationIssue({
        code: 'structural-cardinality-max',
        path: instancePath,
        resourceType,
        customMessage: `${childDef.path}: max allowed = ${maxVal}, but found ${count} (from ${profileLabel})`,
        severityOverride: 'error',
      }));
    }

    for (let idx = 0; idx < items.length; idx++) {
      const childPath = Array.isArray(rawVal) ? `${instancePath}.${propName}[${idx}]` : `${instancePath}.${propName}`;
      validateCrpChildValueConstraints(items[idx], childPath, childDef, resourceType, profileLabel, issues);
    }

    const localRefTarget = childDef.contentReference?.startsWith('#')
      ? findTargetElement(elements, childDef.contentReference.slice(1))
      : undefined;
    const childHasSubtree = elements.some(el => el.path.startsWith(`${childDef.path}.`) && !el.id?.includes(':'));
    const childHasCrp = getCrpValues(childDef).length > 0;
    if (!childHasSubtree && !childHasCrp && !localRefTarget) continue;

    for (let idx = 0; idx < items.length; idx++) {
      const item = items[idx];
      if (!isRecord(item)) continue;
      const childPath = Array.isArray(rawVal) ? `${instancePath}.${propName}[${idx}]` : `${instancePath}.${propName}`;
      if (childHasSubtree) {
        await validateNodeAgainstSubtree(
          item, childPath, childDef, profile, elements, resourceType, visited, resolveProfile, issues,
        );
      } else if (localRefTarget) {
        const visitKey = `${stripVersion(profile.url)}#${localRefTarget.id ?? localRefTarget.path}`;
        if (!crpVisited.has(visited, item, visitKey)) {
          crpVisited.mark(visited, item, visitKey);
          await validateNodeAgainstSubtree(
            item, childPath, localRefTarget, profile, elements, resourceType, visited, resolveProfile, issues,
          );
        }
        if (childHasCrp) {
          await applyCrpExtensions(item, childPath, childDef, profile, resourceType, visited, resolveProfile, issues);
        }
      } else {
        await applyCrpExtensions(item, childPath, childDef, profile, resourceType, visited, resolveProfile, issues);
      }
    }
  }
}

async function checkReferenceTarget(
  parsed: ParsedCrp,
  elementPath: string,
  sourceLabel: string,
  issuePath: string,
  resourceType: string,
  selfSd: StructureDefinition,
  fhirVersion: CrpFhirVersion,
  sdLoader: StructureDefinitionLoader,
  snapshotGenerator: SnapshotGenerator,
): Promise<ValidationIssue | null> {
  if (!parsed.valid) {
    return crpIssues.invalid(parsed.raw, elementPath, sourceLabel, issuePath, resourceType);
  }
  const targetSd = stripVersion(parsed.profileUrl) === stripVersion(selfSd.url)
    ? selfSd
    : await loadSdSafe(sdLoader, parsed.profileUrl, fhirVersion, selfSd);
  if (!targetSd) {
    return crpIssues.missingProfile(parsed.raw, parsed.profileUrl, elementPath, sourceLabel, issuePath, resourceType);
  }
  const elements = targetSd.snapshot?.element?.length
    ? targetSd.snapshot.element
    : await snapshotGenerator.generateSnapshot(targetSd, { fhirVersion });
  if (!findTargetElement(elements, parsed.elementId)) {
    return crpIssues.missingElement(
      parsed.raw, parsed.elementId, elementPath, sourceLabel, formatProfileLabel(targetSd), issuePath, resourceType,
    );
  }
  return null;
}

async function loadAndExpandProfile(
  url: string,
  currentSd: StructureDefinition,
  fhirVersion: CrpFhirVersion,
  loadProfile: (url: string, version: CrpFhirVersion) => Promise<StructureDefinition | null>,
  snapshotGenerator: SnapshotGenerator | undefined,
  cache: Map<string, { sd: StructureDefinition; elements: ElementDefinition[] } | null>,
  sdLoader?: StructureDefinitionLoader,
): Promise<{ sd: StructureDefinition; elements: ElementDefinition[] } | null> {
  const key = url;
  if (cache.has(key)) return cache.get(key) ?? null;
  const isSameSelf = stripVersion(url) === stripVersion(currentSd.url)
    && (!url.includes('|') || url.slice(url.indexOf('|') + 1) === currentSd.version);
  const sd = isSameSelf
    ? currentSd
    : await (sdLoader?.loadReferencedProfile
      ? sdLoader.loadReferencedProfile(url, currentSd, fhirVersion)
      : loadProfile(url, fhirVersion)).catch(() => null);
  if (!sd) {
    cache.set(key, null);
    return null;
  }
  const elements = sd.snapshot?.element?.length
    ? sd.snapshot.element
    : snapshotGenerator
      ? await snapshotGenerator.generateSnapshot(sd, { fhirVersion })
      : (sd.differential?.element ?? []);
  const entry = { sd, elements };
  cache.set(key, entry);
  return entry;
}
