import type { ValidationIssue } from '@records-fhir/validation-types';
import { buildBundleEntrySliceConformanceIssues, bundleEntryResourcePrefix, type BundleDocumentContextChildResult } from './bundle-entry-slice-conformance.js';
import { getCompiledProfilePlan } from './compiled-profile-plan.js';
import { causalDependency, copyCausalResourceSubject } from './multi-aspect-target-profile-conformance.js';
import type { StructureDefinition } from './structure-definition-types.js';
import { getDeclaredProfiles } from './validation-utils.js';
import { copyNumberSources } from '../input/fhir-xml-node-converter.js';
import { createValidationIssue } from '../issues/index.js';
import { isIncompleteConformanceIssue } from '../issues/issue-factory.js';

interface CompositionTargetProfileIndex {
  readonly structureDefUrl: string | undefined;
  readonly nestedFollowsBase: boolean;
  readonly sectionSlices: ReadonlyArray<{
    readonly sliceName: string;
    readonly expectedCode: unknown;
    readonly targetProfiles: string[] | null;
  }>;
  readonly defaultTargetProfiles: string[] | null;
}

const compositionTargetIndexCache = new WeakMap<readonly unknown[], CompositionTargetProfileIndex>();

function getCompositionTargetProfileIndex(structureDef: StructureDefinition): CompositionTargetProfileIndex {
  const plan = getCompiledProfilePlan(structureDef, { verifyMutable: true });
  const elements = structureDef.snapshot?.element;
  const cacheable = Boolean(elements && Object.isFrozen(elements));
  if (cacheable) {
    const cached = compositionTargetIndexCache.get(elements!);
    if (cached && cached.structureDefUrl === structureDef.url) return cached;
  }
  const sectionSectionRef = plan.elementsById.get('Composition.section.section')?.contentReference;
  const nestedFollowsBase = typeof sectionSectionRef === 'string'
    && (() => {
      const url = sectionSectionRef.slice(0, Math.max(0, sectionSectionRef.indexOf('#')));
      return url.length > 0 && url.split('|')[0] !== structureDef.url?.split('|')[0];
    })();
  const sectionEntryElements = plan.elementsListByPath.get('Composition.section.entry') ?? [];
  const defaultTargetProfiles = collectTargetProfiles(sectionEntryElements, () => true);
  const sectionSlices: Array<{ sliceName: string; expectedCode: unknown; targetProfiles: string[] | null }> = [];
  for (const element of plan.slicesByPath.get('Composition.section') ?? []) {
    if (!element.sliceName) continue;
    const codeElement = plan.elementsById.get(`Composition.section:${element.sliceName}.code`);
    const expectedCode = codeElement && codeElement.path === 'Composition.section.code'
      ? getCodeableConceptConstraint(codeElement)
      : null;
    if (!expectedCode) continue;
    const slicePrefix = `Composition.section:${element.sliceName}.entry:`;
    const sliceProfiles = collectTargetProfiles(sectionEntryElements, candidate =>
      typeof candidate.id === 'string' && candidate.id.startsWith(slicePrefix));
    const exactEntry = !sliceProfiles?.length
      ? plan.elementsById.get(`Composition.section:${element.sliceName}.entry`)
      : undefined;
    const sectionEntryProfiles = exactEntry && exactEntry.path === 'Composition.section.entry'
      ? collectTargetProfiles([exactEntry], () => true)
      : null;
    sectionSlices.push({
      sliceName: element.sliceName,
      expectedCode,
      targetProfiles: sliceProfiles && sliceProfiles.length > 0 ? sliceProfiles : sectionEntryProfiles,
    });
  }
  const index: CompositionTargetProfileIndex = {
    structureDefUrl: structureDef.url,
    nestedFollowsBase,
    sectionSlices,
    defaultTargetProfiles,
  };
  if (cacheable && elements && elements.length > 0) compositionTargetIndexCache.set(elements, index);
  return index;
}

/**
 * `entryPath` locates the entry (`section[1].section[0].entry[0]`). A profile
 * whose `Composition.section.section` refers to the base definition leaves
 * nested sections to the base rules, as the reference validator reads that
 * contentReference: its section slices and their entry target profiles
 * apply to top-level sections only.
 */
export function getCompositionEntryTargetProfiles(
  structureDef: StructureDefinition | undefined,
  section: Record<string, unknown>,
  entryPath: string,
): string[] | null {
  if (!structureDef?.snapshot?.element?.length) return null;
  const index = getCompositionTargetProfileIndex(structureDef);
  if ((entryPath.match(/section\[/g) ?? []).length > 1 && index.nestedFollowsBase) return [];

  for (const slice of index.sectionSlices) {
    if (codeableConceptMatches(section.code, slice.expectedCode)) {
      if (slice.targetProfiles && slice.targetProfiles.length > 0) return slice.targetProfiles;
      break;
    }
  }

  return index.defaultTargetProfiles;
}

function collectTargetProfiles(
  elements: readonly NonNullable<StructureDefinition['snapshot']>['element'][number][],
  predicate: (element: NonNullable<StructureDefinition['snapshot']>['element'][number]) => boolean,
): string[] | null {
  const profiles = new Set<string>();
  for (const element of elements) {
    if (!predicate(element)) continue;
    const types = element.type;
    if (!Array.isArray(types)) continue;
    for (const type of types) {
      const targetProfiles = Array.isArray(type?.targetProfile) ? type.targetProfile : [];
      for (const profile of targetProfiles) {
        if (typeof profile === 'string') profiles.add(profile);
      }
    }
  }

  return profiles.size > 0 ? [...profiles] : null;
}

function getCodeableConceptConstraint(element: unknown): unknown {
  if (!element || typeof element !== 'object') return null;
  const record = element as Record<string, unknown>;
  return record.patternCodeableConcept ?? record.fixedCodeableConcept ?? null;
}

function codeableConceptMatches(actual: unknown, expected: unknown): boolean {
  if (!actual || !expected || typeof actual !== 'object' || typeof expected !== 'object') {
    return false;
  }

  const expectedRecord = expected as Record<string, unknown>;
  const expectedCodings = Array.isArray(expectedRecord.coding)
    ? expectedRecord.coding.filter(isRecord)
    : [];
  if (expectedCodings.length === 0) return false;

  const actualRecord = actual as Record<string, unknown>;
  const actualCodings = Array.isArray(actualRecord.coding)
    ? actualRecord.coding.filter(isRecord)
    : [];

  return expectedCodings.every(expectedCoding =>
    actualCodings.some(actualCoding => codingMatches(actualCoding, expectedCoding)),
  );
}

function codingMatches(
  actual: Record<string, unknown>,
  expected: Record<string, unknown>,
): boolean {
  return stringFieldMatches(actual, expected, 'system') &&
    stringFieldMatches(actual, expected, 'code') &&
    stringFieldMatches(actual, expected, 'display');
}

function stringFieldMatches(
  actual: Record<string, unknown>,
  expected: Record<string, unknown>,
  field: string,
): boolean {
  return typeof expected[field] !== 'string' || actual[field] === expected[field];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object';
}

export type { BundleDocumentContextChildResult } from './bundle-entry-slice-conformance.js';

const TARGET_PROFILE_BLOCKING_ASPECTS = new Set([
  'structural',
  'profile',
  'invariant',
]);

const TARGET_PROFILE_BLOCKING_TERMINOLOGY_CODES = new Set([
  'terminology-binding-required',
  'terminology-binding-required-code',
]);

const KNOWN_IMPOSED_BUNDLE_PROFILES: Record<string, string[]> = {
  'http://hl7.eu/fhir/eps/StructureDefinition/bundle-eu-eps': [
    'http://hl7.org/fhir/uv/ips/StructureDefinition/Bundle-uv-ips',
  ],
};

/**
 * Emit HAPI-compatible parent document-context consequences when a
 * Composition.section.entry points at an embedded resource that cannot
 * actually conform to its declared target profile.
 */
export function buildBundleDocumentContextIssues(
  bundle: Record<string, unknown>,
  childResults: BundleDocumentContextChildResult[],
  bundleStructureDef?: StructureDefinition,
): ValidationIssue[] {
  if (childResults.length === 0 || bundle.resourceType !== 'Bundle') return [];

  const entries = Array.isArray(bundle.entry) ? bundle.entry : [];
  const byReference = buildChildResultReferenceIndex(entries, childResults);
  const issues: ValidationIssue[] = [
    ...buildBundleEntrySliceConformanceIssues(bundle, childResults, bundleStructureDef),
  ];
  if (bundle.type !== 'document') return dedupeDocumentContextIssues(issues);

  const compositionFailures: ValidationIssue[] = [];

  for (const child of childResults) {
    if (child.resourceType !== 'Composition') continue;
    const compositionIssues = buildCompositionTargetProfileIssues(child, byReference);
    if (compositionIssues.length > 0) {
      compositionFailures.push(...compositionIssues);
      issues.push(...compositionIssues);
    }
  }

  if (compositionFailures.length) {
    const consequences = buildBundleCompositionSliceIssues(bundle, bundleStructureDef);
    for (const issue of consequences) issue.details = { ...(typeof issue.details === 'object' ? issue.details : {}),
      causalDependency: causalDependency('document-composition', compositionFailures) };
    issues.push(...consequences);
  }

  return dedupeDocumentContextIssues(issues);
}

export function buildChildResultReferenceIndex(
  entries: unknown[],
  childResults: BundleDocumentContextChildResult[],
): Map<string, BundleDocumentContextChildResult> {
  const byReference = new Map<string, BundleDocumentContextChildResult>();
  for (const child of childResults) {
    const entry = entries[child.index] as Record<string, unknown> | undefined;
    if (typeof entry?.fullUrl === 'string') {
      byReference.set(entry.fullUrl, child);
    }
    const id = child.entryResource.id;
    if (typeof id === 'string') {
      byReference.set(`${child.resourceType}/${id}`, child);
    }
  }
  return byReference;
}

function buildCompositionTargetProfileIssues(
  compositionChild: BundleDocumentContextChildResult,
  byReference: Map<string, BundleDocumentContextChildResult>,
): ValidationIssue[] {
  const composition = compositionChild.entryResource;
  const sections = Array.isArray(composition.section) ? composition.section : [];
  if (sections.length === 0) return [];
  if (!compositionChild.structureDef
    && compositionChild.issues.some(issue => issue.code === 'profile-not-resolved')) {
    return [];
  }

  const prefix = bundleEntryResourcePrefix(
    compositionChild.index,
    composition,
    compositionChild.resourceType,
  );
  const issues: ValidationIssue[] = [];
  visitCompositionSections(sections, 'section', (section, entry, entryPath) => {
    const reference = typeof entry.reference === 'string' ? entry.reference : null;
    if (!reference) return;

    const target = byReference.get(reference);
    if (!target) return;

    const blockingIssues = getTargetProfileBlockingIssues(compositionChild.targetProfileIssues?.[entryPath]
      ?? target.issues);
    if (blockingIssues.length === 0) return;

    const targetProfiles =
      getCompositionEntryTargetProfiles(compositionChild.structureDef, section, entryPath) ??
      getDeclaredProfiles(target.entryResource);
    if (targetProfiles.length === 0) return;
    if (targetProfilesAllowAnyResource(targetProfiles)) return;

    const targetLabel = formatBundleTargetLabel(target.resourceType, target.entryResource.id);
    const causeIssueCodes = [...new Set(blockingIssues.map(issue => issue.code))];
    const causeSummary = causeIssueCodes.length > 0
      ? ` Blocking child issues: ${causeIssueCodes.join(', ')}.`
      : '';

    issues.push(createValidationIssue({
      code: 'profile-constraint-violation',
      path: `${prefix}.${entryPath}`,
      resourceType: 'Composition',
      profile: getDeclaredProfiles(composition)[0],
      customMessage:
        `Composition.section.entry references ${targetLabel} (${reference}), but the target resource ` +
        `does not match any allowed targetProfile: ${targetProfiles.join(', ')}.${causeSummary}`,
      ruleId: 'profile-targetprofile-match-failed',
      severityOverride: 'error',
      aspectOverride: 'profile',
      details: {
        reference,
        targetProfiles,
        referencedResourceType: target.resourceType,
        referencedResourceId: target.entryResource.id,
        causeIssueCodes,
        causalDependency: causalDependency('document-target', compositionChild.targetProfileCauseIssues?.[entryPath] ?? blockingIssues),
        fixHint:
          `Fix ${targetLabel} so it conforms to one of the allowed targetProfiles, or update ` +
          'Composition.section.entry to reference a resource that does.',
      },
    }));
  });

  return issues;
}

function targetProfilesAllowAnyResource(targetProfiles: string[]): boolean {
  return targetProfiles.some(profile => {
    const canonical = profile.split('|')[0];
    return canonical === 'http://hl7.org/fhir/StructureDefinition/Resource';
  });
}

function formatBundleTargetLabel(resourceType: string, id: unknown): string {
  return typeof id === 'string' && id.length > 0 ? `${resourceType}/${id}` : resourceType;
}

const MAX_COMPOSITION_SECTION_DEPTH = 200;

export function visitCompositionSections(
  sections: unknown[],
  pathPrefix: string,
  onEntry: (
    section: Record<string, unknown>,
    entry: Record<string, unknown>,
    path: string,
  ) => void,
  visited = new WeakSet<object>(),
  depth = 0,
): void {
  if (depth >= MAX_COMPOSITION_SECTION_DEPTH || visited.has(sections)) return;
  visited.add(sections);
  try {
    for (let sectionIndex = 0; sectionIndex < sections.length; sectionIndex++) {
      const section = sections[sectionIndex] as Record<string, unknown> | undefined;
      if (!section || typeof section !== 'object' || visited.has(section)) continue;
      visited.add(section);
      try {
        const sectionPath = `${pathPrefix}[${sectionIndex}]`;
        const entries = Array.isArray(section.entry) ? section.entry : [];
        for (let entryIndex = 0; entryIndex < entries.length; entryIndex++) {
          const entry = entries[entryIndex] as Record<string, unknown> | undefined;
          if (!entry || typeof entry !== 'object') continue;
          onEntry(section, entry, `${sectionPath}.entry[${entryIndex}]`);
        }
        const childSections = Array.isArray(section.section) ? section.section : [];
        if (childSections.length > 0) {
          visitCompositionSections(childSections, `${sectionPath}.section`, onEntry, visited, depth + 1);
        }
      } finally {
        visited.delete(section);
      }
    }
  } finally {
    visited.delete(sections);
  }
}

export function getTargetProfileBlockingIssues(issues: ValidationIssue[]): ValidationIssue[] {
  return issues.filter(issue => {
    if (isIncompleteConformanceIssue(issue)) return false;
    if (issue.severity !== 'error' && issue.severity !== 'fatal') return false;
    if (issue.ruleId === 'profile-targetprofile-match-failed') return false;
    // Example-host policy findings stay on the offending element without
    // disqualifying the resource from target-profile or slice matching.
    if (issue.code === 'structural-example-url') return false;

    if (TARGET_PROFILE_BLOCKING_ASPECTS.has(issue.aspect)) return true;
    return issue.aspect === 'terminology' &&
      typeof issue.code === 'string' &&
      TARGET_PROFILE_BLOCKING_TERMINOLOGY_CODES.has(issue.code);
  });
}

/**
 * The slicing validator places entries by validating them, so a Composition
 * that fails its profile also leaves its slice short there. The document
 * context reports that missing slice with its causes; the slicer's bare
 * minimum for the same slice would count the one defect twice.
 */
export function withoutSupersededSliceMinimums(
  issues: ValidationIssue[],
  contextIssues: ValidationIssue[],
): ValidationIssue[] {
  const superseded = new Set(contextIssues
    .filter(issue => issue.ruleId === 'slice-min-composition-conformance')
    .map(issueSliceName));
  if (superseded.size === 0) return issues;
  return issues.filter(issue => !(
    issue.code === 'profile-slice-min-cardinality'
    && issue.path === 'Bundle.entry'
    && superseded.has(issueSliceName(issue))
  ));
}

function issueSliceName(issue: ValidationIssue): unknown {
  return typeof issue.details === 'object' && issue.details !== null
    ? (issue.details as Record<string, unknown>).sliceName
    : undefined;
}

function dedupeDocumentContextIssues(issues: ValidationIssue[]): ValidationIssue[] {
  const seen = new Set<string>();
  const out: ValidationIssue[] = [];

  for (const issue of issues) {
    const key = `${issue.ruleId ?? issue.code}|${issue.path}|${issue.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(issue);
  }

  return out;
}

function buildBundleCompositionSliceIssues(
  bundle: Record<string, unknown>,
  bundleStructureDef: StructureDefinition | undefined,
): ValidationIssue[] {
  const sources = getBundleCompositionSliceSources(bundle, bundleStructureDef);
  return sources.map(source => createValidationIssue({
    code: 'profile-slice-min-cardinality',
    path: 'Bundle',
    resourceType: 'Bundle',
    profile: source.profile,
    customMessage: source.label
      ? `Bundle requires a conformant Bundle.entry:composition slice, but none was found (from ${source.label}).`
      : 'Bundle requires a conformant Bundle.entry:composition slice, but none was found.',
    ruleId: 'slice-min-composition-conformance',
    severityOverride: 'error',
    aspectOverride: 'profile',
    details: {
      sliceName: 'composition',
      reason: 'composition-entry-target-profile-match-failed',
      sourceProfile: source.profile,
      targetResourceType: 'Composition',
      fixHint:
        'Ensure the document Bundle has a Composition entry that matches the required slice. ' +
        'If a Composition is present, fix its profile or child targetProfile failures first.',
    },
  }));
}

function getBundleCompositionSliceSources(
  bundle: Record<string, unknown>,
  bundleStructureDef: StructureDefinition | undefined,
): Array<{ profile?: string; label?: string }> {
  const sources: Array<{ profile?: string; label?: string }> = [];
  const seen = new Set<string>();
  const addSource = (profile: string | undefined, version?: string): void => {
    const canonical = profile?.split('|')[0];
    if (
      !profile ||
      canonical === 'http://hl7.org/fhir/StructureDefinition/Bundle' ||
      canonical === 'http://hl7.org/fhir/StructureDefinition/Resource'
    ) return;
    const label = version && !profile.includes('|') ? `${profile}|${version}` : profile;
    if (seen.has(label)) return;
    seen.add(label);
    sources.push({ profile, label });
  };

  const profiles = getDeclaredProfiles(bundle);
  addSource(
    profiles[0] ?? bundleStructureDef?.url,
    profiles[0] === bundleStructureDef?.url ? bundleStructureDef?.version : undefined,
  );
  for (const imposedProfile of getImposedProfiles(bundleStructureDef)) {
    addSource(imposedProfile);
  }
  for (const imposedProfile of getKnownImposedBundleProfiles(profiles[0] ?? bundleStructureDef?.url)) {
    addSource(imposedProfile);
  }
  addSource(bundleStructureDef?.baseDefinition);

  if (sources.length === 0) sources.push({});
  return sources;
}

function getImposedProfiles(
  structureDef: StructureDefinition | undefined,
): string[] {
  const extensions = structureDef?.extension ?? [];
  return extensions
    .filter((extension) =>
      extension.url === 'http://hl7.org/fhir/StructureDefinition/structuredefinition-imposeProfile' &&
      typeof extension.valueCanonical === 'string'
    )
    .map((extension) => extension.valueCanonical as string);
}

function getKnownImposedBundleProfiles(profile: string | undefined): string[] {
  if (!profile) return [];
  return KNOWN_IMPOSED_BUNDLE_PROFILES[profile.split('|')[0]] ?? [];
}

interface TargetAssessment<T> {
  issues: ValidationIssue[];
  resourceType?: string;
  value?: T;
}

export interface AdditionalTargetValidation<T> {
  child: BundleDocumentContextChildResult;
  assessment: TargetAssessment<T>;
}

const TARGET_CONCURRENCY = 16;

/** Assess reference alternatives independently of the target's declared profiles. */
export async function validateBundleCompositionTargets<T>(
  bundle: Record<string, unknown>,
  children: BundleDocumentContextChildResult[],
  validate: (resource: Record<string, unknown>, profile: string) => Promise<TargetAssessment<T>>,
  tryReuse?: (child: BundleDocumentContextChildResult, profile: string) => TargetAssessment<T> | undefined,
): Promise<AdditionalTargetValidation<T>[]> {
  if (bundle.type !== 'document') return [];
  const byReference = buildChildResultReferenceIndex(Array.isArray(bundle.entry) ? bundle.entry : [], children);
  const cache = new Map<string, Promise<TargetAssessment<T>>>();
  const additional = new Map<string, AdditionalTargetValidation<T>>();
  for (const composition of children.filter(child => child.resourceType === 'Composition')) {
    const targets: Array<{ child: BundleDocumentContextChildResult; profiles: string[]; path: string }> = [];
    const sections = composition.entryResource.section;
    visitCompositionSections(Array.isArray(sections) ? sections : [], 'section', (section, entry, entryPath) => {
      const child = typeof entry.reference === 'string' ? byReference.get(entry.reference) : undefined;
      if (!child) return;
      const profiles = getCompositionEntryTargetProfiles(composition.structureDef, section, entryPath)
        ?? getDeclaredProfiles(child.entryResource);
      targets.push({ child, profiles, path: entryPath });
    });
    composition.targetProfileIssues = {};
    composition.targetProfileCauseIssues = {};
    const outcomes: Array<{
      target: { child: BundleDocumentContextChildResult; profiles: string[]; path: string };
      selected?: { key: string; assessment: TargetAssessment<T>; blocking: ValidationIssue[] };
      causeIssues: ValidationIssue[];
    }> = [];
    for (let offset = 0; offset < targets.length; offset += TARGET_CONCURRENCY) {
      const chunk = targets.slice(offset, offset + TARGET_CONCURRENCY);
      const chunkOutcomes = await Promise.all(chunk.map(async target => {
        const { child, profiles } = target;
        if (profiles.length === 0 || profiles.some(profile =>
          profile.split('|')[0] === 'http://hl7.org/fhir/StructureDefinition/Resource',
        )) {
          return { target, causeIssues: [] as ValidationIssue[] };
        }
        const candidates: Array<{ key: string; assessment: TargetAssessment<T>; blocking: ValidationIssue[] }> = [];
        for (const profile of profiles) {
          const key = `${child.index}|${profile}`;
          let pending = cache.get(key);
          if (!pending) {
            pending = assessTarget(child, profile, validate, tryReuse);
            cache.set(key, pending);
          }
          const assessment = await pending;
          if ((assessment.resourceType && assessment.resourceType !== child.resourceType)
            || assessment.issues.some(issue => issue.code === 'structural-resource-type-mismatch')) continue;
          const blocking = getTargetProfileBlockingIssues(assessment.issues);
          candidates.push({ key, assessment, blocking });
          if (blocking.length === 0) break;
        }
        const selected = candidates.sort((left, right) => left.blocking.length - right.blocking.length)[0];
        return {
          target,
          selected,
          causeIssues: candidates.flatMap(candidate => candidate.blocking),
        };
      }));
      outcomes.push(...chunkOutcomes);
    }
    for (const outcome of outcomes) {
      const { target, selected, causeIssues } = outcome;
      composition.targetProfileIssues[target.path] = selected?.blocking ?? [];
      composition.targetProfileCauseIssues[target.path] = causeIssues;
      if (selected?.assessment.value !== undefined) {
        additional.set(selected.key, { child: target.child, assessment: selected.assessment });
      }
    }
  }
  return [...additional.values()];
}

async function assessTarget<T>(
  child: BundleDocumentContextChildResult,
  profile: string,
  validate: (resource: Record<string, unknown>, profile: string) => Promise<TargetAssessment<T>>,
  tryReuse?: (child: BundleDocumentContextChildResult, profile: string) => TargetAssessment<T> | undefined,
): Promise<TargetAssessment<T>> {
  const declared = getDeclaredProfiles(child.entryResource);
  if (declared.length <= 1 && child.validatedProfile === profile) {
    return { issues: child.issues, resourceType: child.resourceType };
  }
  if (profile.split('|')[0] === `http://hl7.org/fhir/StructureDefinition/${child.resourceType}`
    && getTargetProfileBlockingIssues(child.issues).length === 0) {
    return { issues: [], resourceType: child.resourceType };
  }
  const reused = tryReuse?.(child, profile);
  if (reused) return reused;
  const projected = copyNumberSources(child.entryResource, structuredClone(child.entryResource));
  const meta = projected.meta && typeof projected.meta === 'object' && !Array.isArray(projected.meta)
    ? projected.meta as Record<string, unknown> : {};
  // A failed declared profile must not invalidate an otherwise conformant alternative.
  projected.meta = { ...meta, profile: [profile] };
  copyCausalResourceSubject(child.entryResource, projected);
  return validate(projected, profile);
}
