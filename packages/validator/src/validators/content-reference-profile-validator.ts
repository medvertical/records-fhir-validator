import type { ValidationIssue } from '@records-fhir/validation-types';
import { isDeepStrictEqual } from 'node:util';
import { getValidationTargets } from '../business-rules/index.js';
import { isConcreteChoiceProperty } from '../core/fhir-primitive-sidecar.js';
import { snapshotTypeSource, type ProfileReferenceSource } from '../core/profile-reference-package-inventory.js';
import { getOrCreateSharedSnapshotGenerator, type SnapshotGenerator } from '../core/snapshot-generator.js';
import type { StructureDefinitionLoader } from '../core/structure-definition-loader.js';
import type { Constraint, ElementDefinition, StructureDefinition } from '../core/structure-definition-types.js';
import { createValidationIssue } from '../issues/index.js';
import { describePatternMismatch, extractFixedConstraint, extractMaxSize, extractMaxValue, extractMinLength, extractMinValue, extractPatternValue, formatProfileIssueValue } from './deep-profile-constraint-utils.js';
import { ElementRulesValidator, extractRegexConstraint } from './deep-profile-validator.js';
import { InvariantRegistry } from './invariant-registry.js';
import { matchesPattern, valueMatchesFixedConstraint } from './slice-utils.js';
import { PRIMITIVE_TYPE_CODES } from './type-matching-helpers.js';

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

// ============================================================================
// Recursive Nested Complex Datatype Profile Validation (ElementDefinition.type[].profile)
// ============================================================================

export const MAX_DATATYPE_PROFILE_DEPTH = 12;

const QUANTITY_TYPE_SPECIALIZATIONS = new Set([
  'Age', 'Count', 'Distance', 'Duration', 'MoneyQuantity', 'SimpleQuantity',
]);

/**
 * Core base-datatype constraint keys already evaluated on every complex
 * datatype instance by `ComplexTypeValidator` (`DatatypeInvariantEvaluator` +
 * `validateCoreTypeInvariants`). Constraint profiles such as `SimpleQuantity`
 * (`sqty-1`) and `MoneyQuantity` (`mqty-1`) are intentionally NOT here.
 */
const CORE_BASE_DATATYPE_INVARIANT_KEYS = new Set([
  'age-1', 'att-1', 'cnt-1', 'cnt-2', 'cnt-3', 'ctc-1', 'dis-1', 'dos-1', 'drt-1',
  'ele-1', 'ext-1', 'per-1', 'qty-3', 'rat-1', 'ratrng-1', 'ratrng-2', 'ref-1',
  'rng-1', 'rng-2', 'tim-1', 'tim-2', 'tim-3', 'tim-4', 'tim-5', 'tim-6', 'tim-7',
  'tim-8', 'tim-9', 'tim-10', 'txt-1', 'txt-2',
]);

const datatypeElementRulesValidator = new ElementRulesValidator();

export interface DatatypeCandidateRef {
  url: string;
  source: ProfileReferenceSource;
  typeCode: string;
}

export interface ResolvedDatatypeOccurrence {
  value: unknown;
  relPath: string;
  leafKey: string;
  choiceSuffix?: string;
}

export function isEmbeddedResourceElementPath(path: string, sdRoot: string): boolean {
  if (path === `${sdRoot}.contained` || path.startsWith(`${sdRoot}.contained.`)) return true;
  if (sdRoot === 'Bundle' && /^Bundle\.entry\.resource(?:\.|$)/.test(path)) return true;
  if (sdRoot === 'Parameters' && /^Parameters\.parameter(?:\.part)*\.resource(?:\.|$)/.test(path)) return true;
  return false;
}

export function hasComplexDatatypeProfileDeclaration(types: ElementDefinition['type']): boolean {
  if (!Array.isArray(types) || types.length === 0) return false;
  return types.some(t =>
    Boolean(t?.code)
    && t.code !== 'Extension'
    && !t.code.startsWith('http://hl7.org/fhirpath/')
    && !PRIMITIVE_TYPE_CODES.has(t.code)
    && Array.isArray(t.profile)
    && t.profile.some(url => typeof url === 'string' && url.length > 0
      && stripVersion(url) !== `http://hl7.org/fhir/StructureDefinition/${t.code}`),
  );
}

export function selectCandidateDatatypeProfiles(
  el: ElementDefinition,
  currentSd: StructureDefinition,
  choiceSuffix: string | undefined,
):
  | { kind: 'none' }
  | { kind: 'unprofiled-allowed' }
  | { kind: 'candidates'; candidates: DatatypeCandidateRef[]; singleElementTypeChoice: boolean } {
  const allTypes = (el.type ?? []).filter(t =>
    Boolean(t?.code)
    && t.code !== 'Extension'
    && !t.code.startsWith('http://hl7.org/fhirpath/')
    && !PRIMITIVE_TYPE_CODES.has(t.code),
  );
  if (allTypes.length === 0) return { kind: 'none' };

  const matchingTypes = el.path.endsWith('[x]') && choiceSuffix
    ? allTypes.filter(t => choiceCodeMatchesConcreteSuffix(t.code, choiceSuffix))
    : allTypes;
  if (matchingTypes.length === 0) return { kind: 'none' };

  for (const t of matchingTypes) {
    const profiles = (t.profile ?? []).filter((u): u is string => typeof u === 'string' && u.length > 0);
    if (profiles.length === 0) return { kind: 'unprofiled-allowed' };
    if (profiles.some(u => stripVersion(u) === `http://hl7.org/fhir/StructureDefinition/${t.code}`)) {
      return { kind: 'unprofiled-allowed' };
    }
  }

  const seenUrls = new Set<string>();
  const candidates: DatatypeCandidateRef[] = [];
  for (const t of matchingTypes) {
    const source = snapshotTypeSource(t, currentSd);
    for (const url of t.profile ?? []) {
      if (typeof url !== 'string' || !url || seenUrls.has(url)) continue;
      seenUrls.add(url);
      candidates.push({ url, source, typeCode: t.code });
    }
  }
  if (candidates.length === 0) return { kind: 'none' };
  return {
    kind: 'candidates',
    candidates,
    singleElementTypeChoice: matchingTypes.length === 1 && (matchingTypes[0].profile?.length ?? 0) >= 2,
  };
}

export function choiceCodeMatchesConcreteSuffix(code: string, suffix: string): boolean {
  if (code.toLowerCase() === suffix.toLowerCase()) return true;
  return suffix === 'Quantity' && QUANTITY_TYPE_SPECIALIZATIONS.has(code);
}

export function candidatesRequireDeepEvaluation(sds: readonly StructureDefinition[]): boolean {
  for (const sd of sds) {
    const root = sd.snapshot?.element?.[0]?.path ?? sd.type ?? '';
    for (const el of sd.snapshot?.element ?? []) {
      if (el.path && el.path !== root && !el.sliceName && !el.id?.includes(':')
        && hasComplexDatatypeProfileDeclaration(el.type)) {
        return true;
      }
      for (const c of el.constraint ?? []) {
        if (typeof c.expression === 'string'
          && /%(?:resource|rootResource)\b|\b(?:memberOf|conformsTo|resolve)\s*\(/.test(c.expression)) {
          return true;
        }
      }
    }
  }
  return false;
}

export function cloneCheckedUnsliced(source: ReadonlyMap<string, ElementDefinition[]>): Map<string, ElementDefinition[]> {
  const copy = new Map<string, ElementDefinition[]>();
  for (const [k, v] of source) copy.set(k, [...v]);
  return copy;
}

export function validateDatatypeSubElementConstraints(params: {
  node: JsonRecord;
  elements: readonly ElementDefinition[];
  dtRoot: string;
  targetSd: StructureDefinition;
  profileUrl: string;
  instancePath: string;
  normalizedPath: string;
  rootResourceType: string;
  checkedUnsliced: ReadonlyMap<string, ElementDefinition[]>;
  branchUnsliced: Map<string, ElementDefinition[]>;
}): ValidationIssue[] {
  const {
    node, elements, dtRoot, targetSd, profileUrl, instancePath,
    normalizedPath, rootResourceType, checkedUnsliced, branchUnsliced,
  } = params;
  const issues: ValidationIssue[] = [];
  const prefix = `${dtRoot}.`;
  const profileLabel = formatProfileLabel(targetSd);

  for (const el of elements) {
    if (!el.path || el.sliceName || el.id?.includes(':')) continue;
    if (el.path === dtRoot) {
      const rootAncestors = checkedUnsliced.get(normalizedPath) ?? [];
      if (!rootAncestors.some(a => hasEquivalentElementRules(a, el))) {
        for (const issue of datatypeElementRulesValidator.validate(node, el, instancePath, profileUrl)) {
          issues.push({ ...issue, aspect: 'profile', resourceType: rootResourceType, profile: issue.profile || profileUrl });
        }
      }
      continue;
    }
    if (!el.path.startsWith(prefix)) continue;

    const relDefPath = el.path.slice(prefix.length);
    const mappedDefPath = `${normalizedPath}.${relDefPath}`;
    const ancestors = checkedUnsliced.get(mappedDefPath) ?? [];

    const lastDot = relDefPath.lastIndexOf('.');
    const parentRelPath = lastDot >= 0 ? relDefPath.slice(0, lastDot) : '';
    const leaf = lastDot >= 0 ? relDefPath.slice(lastDot + 1) : relDefPath;
    const parentContainers = parentRelPath
      ? resolveDatatypeParentContainers(node, parentRelPath)
      : [{ value: node, relPath: '' }];

    for (const parent of parentContainers) {
      const parentInstancePath = parent.relPath ? `${instancePath}.${parent.relPath}` : instancePath;
      const leafOccurrences = inspectDirectLeafOccurrences(parent.value, leaf);
      const count = leafOccurrences.length;
      const min = el.min ?? 0;
      const maxVal = parseFiniteMax(el.max);

      if (min > 0 && count < min && !ancestors.some(a => (a.min ?? 0) >= min)) {
        const missingPath = `${parentInstancePath}.${leaf}`;
        issues.push(createValidationIssue({
          code: 'structural-cardinality-min',
          path: missingPath,
          resourceType: rootResourceType,
          profile: profileUrl,
          aspectOverride: 'profile',
          customMessage: `${el.path}: minimum required = ${min}, but only found ${count} (from ${profileLabel})`,
          severityOverride: 'error',
        }));
      }

      if (maxVal !== undefined && count > maxVal && !ancestors.some(a => {
        const am = parseFiniteMax(a.max);
        return am !== undefined && am <= maxVal;
      })) {
        const maxPath = count === 1
          ? `${parentInstancePath}.${leafOccurrences[0].relSegment}`
          : `${parentInstancePath}.${leaf}`;
        issues.push(createValidationIssue({
          code: 'structural-cardinality-max',
          path: maxPath,
          resourceType: rootResourceType,
          profile: profileUrl,
          aspectOverride: 'profile',
          customMessage: `${el.path}: max allowed = ${maxVal}, but found ${count} (from ${profileLabel})`,
          severityOverride: 'error',
        }));
      }

      if (count === 0 || maxVal === 0) continue;

      if (leaf.endsWith('[x]') && Array.isArray(el.type) && el.type.length > 0) {
        const allowedCodes = el.type
          .map(t => t.code)
          .filter((c): c is string => typeof c === 'string' && c.length > 0);
        for (const occ of leafOccurrences) {
          if (!occ.choiceSuffix || allowedCodes.length === 0) continue;
          const allowed = allowedCodes.some(code => choiceCodeMatchesConcreteSuffix(code, occ.choiceSuffix!));
          if (!allowed && !ancestors.some(a =>
            Array.isArray(a.type) && a.type.length > 0
            && !a.type.some(at => typeof at.code === 'string' && choiceCodeMatchesConcreteSuffix(at.code, occ.choiceSuffix!)))) {
            const occPath = `${parentInstancePath}.${occ.relSegment}`;
            issues.push(createValidationIssue({
              code: 'invalid-choice-type',
              path: occPath,
              resourceType: rootResourceType,
              profile: profileUrl,
              aspectOverride: 'profile',
              customMessage:
                `The Profile '${profileLabel}' definition allows for the types [${allowedCodes.join(', ')}] ` +
                `on ${el.path} but found '${occ.leafKey}'`,
              severityOverride: 'error',
            }));
          }
        }
      }

      if (!ancestors.some(a => hasEquivalentElementRules(a, el))) {
        for (const occ of leafOccurrences) {
          if (occ.value === undefined || occ.value === null) continue;
          const occPath = `${parentInstancePath}.${occ.relSegment}`;
          for (const ruleIssue of datatypeElementRulesValidator.validate(occ.value, el, occPath, profileUrl)) {
            issues.push({ ...ruleIssue, aspect: 'profile', resourceType: rootResourceType, profile: ruleIssue.profile || profileUrl });
          }
        }
      }
    }
    const existing = branchUnsliced.get(mappedDefPath) ?? [];
    existing.push(el);
    branchUnsliced.set(mappedDefPath, existing);
  }
  return issues;
}

function hasEquivalentElementRules(ancestor: ElementDefinition, child: ElementDefinition): boolean {
  const childFixed = extractFixedConstraint(child);
  if (childFixed?.value !== undefined) {
    const ancFixed = extractFixedConstraint(ancestor);
    if (!ancFixed || !isDeepStrictEqual(ancFixed.value, childFixed.value)) return false;
  }
  const childPattern = extractPatternValue(child);
  if (childPattern !== undefined && !isDeepStrictEqual(extractPatternValue(ancestor), childPattern)) return false;
  const childMinLen = extractMinLength(child);
  if (childMinLen !== undefined && (extractMinLength(ancestor) ?? -1) < childMinLen) return false;
  if (typeof child.maxLength === 'number' && (ancestor.maxLength === undefined || ancestor.maxLength > child.maxLength)) return false;
  const childRegex = extractRegexConstraint(child);
  if (childRegex !== undefined && extractRegexConstraint(ancestor) !== childRegex) return false;
  const childMinVal = extractMinValue(child);
  if (childMinVal !== undefined && !isDeepStrictEqual(extractMinValue(ancestor), childMinVal)) return false;
  const childMaxVal = extractMaxValue(child);
  if (childMaxVal !== undefined && !isDeepStrictEqual(extractMaxValue(ancestor), childMaxVal)) return false;
  const childMaxSize = extractMaxSize(child);
  if (childMaxSize !== undefined && (extractMaxSize(ancestor) === undefined || extractMaxSize(ancestor)! > childMaxSize)) return false;
  return true;
}

export function collectUnshadowedDatatypeSlicingPaths(
  elements: readonly ElementDefinition[], dtRoot: string, normalizedPath: string,
  checkedSliced: ReadonlySet<string>, branchSliced: Set<string>,
): Set<string> {
  const unshadowed = new Set<string>();
  for (const el of elements) {
    if (!el.sliceName || !el.path?.startsWith(`${dtRoot}.`)) continue;
    const mappedPath = `${normalizedPath}.${el.path.slice(dtRoot.length + 1)}`;
    if (checkedSliced.has(mappedPath)) continue;
    unshadowed.add(el.path);
    branchSliced.add(mappedPath);
  }
  return unshadowed;
}

export function buildDatatypeSkipConstraints(
  elements: readonly ElementDefinition[], dtRoot: string, datatypeCode: string | undefined,
  normalizedPath: string, checkedUnsliced: ReadonlyMap<string, ElementDefinition[]>,
): Set<Constraint> {
  const skip = new Set<Constraint>();
  for (const el of elements) {
    if (!el.constraint?.length || !el.path) continue;
    const isSliced = Boolean(el.sliceName || el.id?.includes(':'));
    const mappedPath = el.path === dtRoot ? normalizedPath
      : el.path.startsWith(`${dtRoot}.`) ? `${normalizedPath}.${el.path.slice(dtRoot.length + 1)}` : undefined;
    const ancestorKeys = !isSliced && mappedPath
      ? new Set((checkedUnsliced.get(mappedPath) ?? []).flatMap(a => (a.constraint ?? []).map(c => c.key))) : undefined;
    for (const c of el.constraint) {
      if (ancestorKeys?.has(c.key) || isCoreBaseDatatypeConstraint(c, datatypeCode)) skip.add(c);
    }
  }
  return skip;
}

function isCoreBaseDatatypeConstraint(constraint: Constraint, datatypeCode: string | undefined): boolean {
  if (CORE_BASE_DATATYPE_INVARIANT_KEYS.has(constraint.key)) return true;
  const sourceBase = stripVersion(constraint.source);
  if (!sourceBase) return false;
  return sourceBase === 'http://hl7.org/fhir/StructureDefinition/Element'
    || sourceBase === 'http://hl7.org/fhir/StructureDefinition/BackboneElement'
    || sourceBase === 'http://hl7.org/fhir/StructureDefinition/Extension'
    || Boolean(datatypeCode && sourceBase === `http://hl7.org/fhir/StructureDefinition/${datatypeCode}`);
}

export function hasUncheckedDatatypeConstraints(
  elements: readonly ElementDefinition[], skipConstraints: ReadonlySet<Constraint>,
): boolean {
  return elements.some(el => el.constraint?.some(c =>
    Boolean(c.expression) && !skipConstraints.has(c) && !InvariantRegistry.isSpecialised(c.key)));
}

export function rebaseDatatypeProfileIssue(
  issue: ValidationIssue, dtRoot: string, instancePath: string, rootResourceType: string, profileUrl: string,
): ValidationIssue {
  const rebasedPath = rebaseSingleDatatypePath(issue.path || dtRoot, dtRoot, instancePath);
  const rebasedTarget = issue.target?.path
    ? { ...issue.target, path: rebaseSingleDatatypePath(issue.target.path, dtRoot, instancePath) } : issue.target;
  return {
    ...issue, aspect: 'profile', path: rebasedPath, resourceType: rootResourceType, profile: issue.profile || profileUrl,
    ...(rebasedTarget ? { target: rebasedTarget } : {}),
    ...(isRecord(issue.details) ? { details: { ...issue.details, fieldPath: rebasedPath, resourceType: rootResourceType } } : {}),
  };
}

function rebaseSingleDatatypePath(rawPath: string, dtRoot: string, instancePath: string): string {
  if (rawPath === instancePath || rawPath.startsWith(`${instancePath}.`) || rawPath.startsWith(`${instancePath}[`) || rawPath.startsWith(`${instancePath}:`)) {
    return rawPath;
  }
  if (rawPath === dtRoot) return instancePath;
  if (rawPath.startsWith(`${dtRoot}.`) || rawPath.startsWith(`${dtRoot}:`)) {
    return `${instancePath}${rawPath.slice(dtRoot.length)}`;
  }
  return instancePath;
}

interface LeafOccurrence {
  value: unknown;
  sidecar?: unknown;
  leafKey: string;
  relSegment: string;
  choiceSuffix?: string;
}

export function resolveDatatypeOccurrences(rootNode: JsonRecord, relDefPath: string): ResolvedDatatypeOccurrence[] {
  const segments = relDefPath.split('.').filter(Boolean);
  if (segments.length === 0) return [];
  const leaf = segments[segments.length - 1];
  const parentRelPath = segments.slice(0, -1).join('.');
  const parents = parentRelPath
    ? resolveDatatypeParentContainers(rootNode, parentRelPath)
    : [{ value: rootNode, relPath: '' }];
  const occurrences: ResolvedDatatypeOccurrence[] = [];
  for (const parent of parents) {
    for (const occ of inspectDirectLeafOccurrences(parent.value, leaf)) {
      occurrences.push({
        value: occ.value,
        relPath: parent.relPath ? `${parent.relPath}.${occ.relSegment}` : occ.relSegment,
        leafKey: occ.leafKey,
        ...(occ.choiceSuffix ? { choiceSuffix: occ.choiceSuffix } : {}),
      });
    }
  }
  return occurrences;
}

function resolveDatatypeParentContainers(
  rootNode: JsonRecord,
  parentRelPath: string,
): Array<{ value: JsonRecord; relPath: string }> {
  let current: Array<{ value: JsonRecord; relPath: string }> = [{ value: rootNode, relPath: '' }];
  for (const seg of parentRelPath.split('.').filter(Boolean)) {
    const next: Array<{ value: JsonRecord; relPath: string }> = [];
    for (const ctx of current) {
      for (const occ of inspectDirectLeafOccurrences(ctx.value, seg)) {
        const effectiveObj = isRecord(occ.value) ? occ.value : isRecord(occ.sidecar) ? occ.sidecar : undefined;
        if (!effectiveObj) continue;
        next.push({ value: effectiveObj, relPath: ctx.relPath ? `${ctx.relPath}.${occ.relSegment}` : occ.relSegment });
      }
    }
    current = next;
    if (current.length === 0) break;
  }
  return current;
}

function inspectDirectLeafOccurrences(parentObj: JsonRecord, leaf: string): LeafOccurrence[] {
  const results: LeafOccurrence[] = [];
  if (leaf.endsWith('[x]')) {
    const base = leaf.slice(0, -'[x]'.length);
    const seenConcreteKeys = new Set<string>();
    for (const key of Object.keys(parentObj)) {
      const concreteKey = key.startsWith('_') ? key.slice(1) : key;
      if (!isConcreteChoiceProperty(concreteKey, base) || seenConcreteKeys.has(concreteKey)) continue;
      seenConcreteKeys.add(concreteKey);
      appendPropertyOccurrences(parentObj, concreteKey, concreteKey.slice(base.length), results);
    }
    return results;
  }
  appendPropertyOccurrences(parentObj, leaf, undefined, results);
  return results;
}

function appendPropertyOccurrences(
  parentObj: JsonRecord,
  key: string,
  choiceSuffix: string | undefined,
  out: LeafOccurrence[],
): void {
  const direct = parentObj[key];
  const sidecar = parentObj[`_${key}`];
  const extra = choiceSuffix ? { choiceSuffix } : {};
  if (Array.isArray(direct) || Array.isArray(sidecar)) {
    const values = Array.isArray(direct) ? direct : [];
    const sidecars = Array.isArray(sidecar) ? sidecar : [];
    const len = Math.max(values.length, sidecars.length);
    for (let idx = 0; idx < len; idx++) {
      const v = values[idx];
      const sc = sidecars[idx];
      if ((v === undefined || v === null) && !isRecord(sc)) continue;
      out.push({ value: v !== undefined && v !== null ? v : sc, sidecar: sc, leafKey: key, relSegment: `${key}[${idx}]`, ...extra });
    }
    return;
  }
  if (direct !== undefined && direct !== null) {
    out.push({ value: direct, sidecar, leafKey: key, relSegment: key, ...extra });
  } else if (isRecord(sidecar)) {
    out.push({ value: sidecar, sidecar, leafKey: key, relSegment: key, ...extra });
  }
}
