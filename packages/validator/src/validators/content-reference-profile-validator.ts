/**
 * FHIR R5+ `contentReferenceProfile` Extension Validator
 *
 * Handles both:
 *  1. StructureDefinition-level validation of `contentReferenceProfile` extension
 *     values (syntax, canonical URL + `#elementId` target resolution, deduplicating
 *     identical differential/snapshot references).
 *  2. Instance-level recursive subtree validation against referenced profile elements
 *     with cycle protection (`guide-cyclic` <-> `reusable-section-cyclic`).
 */

import type { ValidationIssue } from '@records-fhir/validation-types';
import { createValidationIssue } from '../issues/index.js';
import type { ElementDefinition, StructureDefinition } from '../core/structure-definition-types.js';
import type { StructureDefinitionLoader } from '../core/structure-definition-loader.js';
import { getOrCreateSharedSnapshotGenerator, type SnapshotGenerator } from '../core/snapshot-generator.js';
import { getValidationTargets } from '../business-rules/index.js';
import {
  CONTENT_REFERENCE_PROFILE_EXT_URL,
  collectContainedIds,
  crpIssues,
  crpVisited,
  extractExtUri,
  findTargetElement,
  formatProfileLabel,
  getCrpValues,
  getElementArray,
  isRecord,
  loadSdSafe,
  parseContentReferenceProfile,
  parseFiniteMax,
  stripVersion,
  validateCrpChildValueConstraints,
  type CrpFhirVersion,
  type JsonRecord,
  type ParsedCrp,
} from './content-reference-profile-shared.js';

export { CONTENT_REFERENCE_PROFILE_EXT_URL } from './content-reference-profile-shared.js';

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
