import { stableStringify, type ValidationIssue, type EngineValidationSettings as ValidationSettings } from '@records-fhir/validation-types';
import { createHash } from 'node:crypto';
import { isPreparedProfileDefinition } from './prepared-profile-definitions.js';
import { profileDefinitionSourceKey, ProfileReferenceUnavailableError, profileReferenceUnavailableIssue, type ProfileReferenceSource } from './profile-reference-package-inventory.js';
import type { SnapshotGenerator } from './snapshot-generator.js';
import type { StructureDefinitionLoader } from './structure-definition-loader.js';
import type { StructureDefinition } from './structure-definition-types.js';
import { createValidationIssue } from '../issues/index.js';
import { copyProfilePackageProvenance, elementTypeTargetProfileSource } from '../package/canonical-pin-context.js';
import { extractExtensionDefinitions, loadExtensionProfile, normalizeExtensionUrlForMatching } from '../validators/extension-profile-validation.js';
import { isProfiledCanonical } from '../validators/extension-value-profile-validation.js';
import type { ProfileConformanceCheck, ProfileConformanceVerdict } from '../validators/fhirpath-as-operator-rewrite.js';
import type { ProfiledTargetHit, ReferenceResolver, ReferenceTargetValidator } from '../validators/reference-target-validator.js';
import { prepareReferenceTargetSliceSelections } from '../validators/slice-info-extractor.js';

export interface IssueCauseWitness {
  assertionId: string;
  subjectSha256: string;
  basisSha256: string;
  code: string;
  path: string;
  profile?: string;
  ruleId?: string;
}

interface IssueCausalDependency {
  relation: 'target-profile' | 'bundle-entry-slice' | 'document-target' | 'document-composition';
  complete: boolean;
  causes: IssueCauseWitness[];
  alternatives?: Array<{ profile: string; assertionIds: string[] }>;
}

export interface IssueCausalEvidence extends IssueCauseWitness {
  version: 1;
  dependency?: IssueCausalDependency;
}

const projectedSubjects = new WeakMap<object, string>();
const frozenProfileDigests = new WeakMap<StructureDefinition, string>();
const pendingDependencies = new WeakMap<IssueCausalDependency, { issues: ValidationIssue[]; eligible: boolean }>();
const resolverContainedSiblings = new WeakMap<ReferenceResolver, ReadonlyMap<string, Record<string, unknown>>>();
const digest = (value: unknown): string => createHash('sha256').update(stableStringify(value)).digest('hex');

export function registerResolverContainedSiblings(
  resolver: ReferenceResolver,
  siblings: ReadonlyMap<string, Record<string, unknown>>,
): void {
  resolverContainedSiblings.set(resolver, siblings);
}

export function lookupRegisteredContainedSiblings(
  resolver: ReferenceResolver,
): ReadonlyMap<string, Record<string, unknown>> | undefined {
  return resolverContainedSiblings.get(resolver);
}

export function resolveContainedSiblingTable(
  resolver?: ReferenceResolver | null,
  fallbackHost?: unknown,
): ReadonlyMap<string, Record<string, unknown>> | null {
  if (resolver) {
    const mapped = resolverContainedSiblings.get(resolver);
    if (mapped) return mapped;
  }
  let resolvedSelf: unknown;
  try {
    resolvedSelf = resolver?.('#');
  } catch {
    resolvedSelf = undefined;
  }
  const host = isRecord(resolvedSelf) && Array.isArray(resolvedSelf.contained)
    ? resolvedSelf
    : isRecord(fallbackHost) && Array.isArray(fallbackHost.contained)
      ? fallbackHost
      : null;
  if (!host || !Array.isArray(host.contained) || host.contained.length === 0) return null;
  const siblings = new Map<string, Record<string, unknown>>();
  for (const entry of host.contained) {
    if (isRecord(entry) && typeof entry.id === 'string' && entry.id.length > 0 && !siblings.has(entry.id)) {
      siblings.set(entry.id, entry);
    }
  }
  return siblings.size > 0 ? siblings : null;
}

function profileDigest(profile: StructureDefinition): string {
  if (isPreparedProfileDefinition(profile) && Object.isFrozen(profile)) {
    let cached = frozenProfileDigests.get(profile);
    if (!cached) {
      cached = digest(profile);
      frozenProfileDigests.set(profile, cached);
    }
    return cached;
  }
  return digest(profile);
}

/** A target-profile alternative changes the asserted profile, not the captured source content. */
export function copyCausalResourceSubject(source: Record<string, unknown>, projected: Record<string, unknown>): void {
  projectedSubjects.set(projected, projectedSubjects.get(source) ?? digest(source));
}

export function issueCausalBasis(resource: unknown, profile: StructureDefinition, fhirVersion: string, settings?: unknown) {
  const subjectSha256 = resource && typeof resource === 'object' ? projectedSubjects.get(resource) ?? digest(resource) : digest(resource);
  return { subjectSha256, basisSha256: digest([fhirVersion, profile.url, profile.version ?? null,
    profileDefinitionSourceKey(profile) ?? profileDigest(profile), settings ?? null]) };
}

/** Fingerprints carry evidence identity only; clinical values never enter the serialized receipt. */
export function annotateIssueCausalEvidence(issues: ValidationIssue[], basis: ReturnType<typeof issueCausalBasis>, depth = 0): ValidationIssue[] {
  return issues.map(issue => {
    if (readIssueCausalEvidence(issue) || !issue.code || typeof issue.details === 'string') return issue;
    const { causalDependency: dependency, ...assertionDetails } = issue.details ?? {};
    let establishedDependency = isDependency(dependency) ? dependency : undefined;
    const pending = establishedDependency && pendingDependencies.get(establishedDependency);
    if (pending && depth < 32) {
      establishedDependency = causalDependency(establishedDependency!.relation,
        annotateIssueCausalEvidence(pending.issues, basis, depth + 1), establishedDependency!.alternatives);
      establishedDependency.complete &&= pending.eligible;
    }
    const witness: IssueCausalEvidence = { version: 1, ...basis,
      assertionId: digest([basis, issue.code, issue.ruleId ?? null, issue.path ?? '', issue.profile ?? null,
        issue.severity, assertionDetails]),
      code: issue.code, path: issue.path ?? '',
      ...(issue.profile ? { profile: issue.profile } : {}), ...(issue.ruleId ? { ruleId: issue.ruleId } : {}),
      ...(establishedDependency ? { dependency: establishedDependency } : {}),
    };
    return { ...issue, details: { ...assertionDetails, causalEvidence: witness } };
  });
}

export function readIssueCausalEvidence(issue: ValidationIssue): IssueCausalEvidence | undefined {
  const value = typeof issue.details === 'object' && issue.details !== null ? issue.details.causalEvidence : undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const candidate = value as Record<string, unknown>;
  return candidate.version === 1 && ['assertionId', 'subjectSha256', 'basisSha256'].every(key =>
    typeof candidate[key] === 'string' && /^[a-f0-9]{64}$/.test(candidate[key] as string))
    && typeof candidate.code === 'string' && typeof candidate.path === 'string' ? value as IssueCausalEvidence : undefined;
}

export function causalDependency(relation: IssueCausalDependency['relation'], issues: ValidationIssue[],
  alternatives?: IssueCausalDependency['alternatives']): IssueCausalDependency {
  const causes = new Map<string, IssueCauseWitness>();
  let complete = issues.length > 0;
  for (const issue of issues) {
    const evidence = readIssueCausalEvidence(issue);
    if (!evidence) { complete = false; continue; }
    if (evidence.dependency?.complete && evidence.dependency.causes.length) {
      for (const cause of evidence.dependency.causes) causes.set(cause.assertionId, cause);
      continue;
    }
    if (evidence.dependency) complete = false;
    const { assertionId, subjectSha256, basisSha256, code, path, profile, ruleId } = evidence;
    causes.set(assertionId, { assertionId, subjectSha256, basisSha256, code, path, profile, ruleId });
  }
  if (causes.size > 128) complete = false;
  const result = { relation, complete, causes: [...causes.values()].slice(0, 128), ...(alternatives ? { alternatives } : {}) };
  if (!complete) pendingDependencies.set(result, { issues, eligible: issues.length > 0 && issues.length <= 128
    && (!alternatives || alternatives.every(choice => choice.assertionIds.length > 0)) });
  return result;
}

function isDependency(value: unknown): value is IssueCausalDependency {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && typeof Reflect.get(value, 'relation') === 'string' && Array.isArray(Reflect.get(value, 'causes'));
}

const CORE_DEFINITION = 'http://hl7.org/fhir/StructureDefinition/';

/**
 * Target-profile conformance as the reference validator checks it for the
 * targets it holds: where a Reference names profiled targetProfiles, a
 * resolved target must conform to one of the choices made for its type, the
 * type's core definition included, else one error names all the choices
 * ("Unable to find a profile match for Patient/p1 among choices: …"). Choices
 * that are all core definitions, or Resource, leave the target to its own
 * validation.
 *
 * The supplied check owns recursion bounds and session caching. An unavailable
 * alternative leaves the OR condition undecided; profiles made for another
 * resource type are excluded from it.
 */
export async function validateReferenceTargetProfileConformance(params: {
  resource: unknown;
  structureDef: StructureDefinition;
  referenceTargetValidator: ReferenceTargetValidator;
  resolveReference?: ReferenceResolver | null;
  /** Whether a target conforms, cannot be checked, or has an inapplicable resource type. */
  conformsTo?: ProfileConformanceCheck;
  /** Loads an extension's definition, whose value element may name targetProfiles of its own. */
  pinExtensionProfile?: (url: string, definition: StructureDefinition) => Promise<string>;
  onIncomplete?: (issue: ValidationIssue) => void;
  loadExtensionDefinition?: (url: string, parent?: StructureDefinition) => Promise<StructureDefinition | null | undefined>;
  loadReferenceTargetDefinition?: (url: string, source: ProfileReferenceSource) => Promise<StructureDefinition | null>;
}): Promise<ValidationIssue[]> {
  const { resource, structureDef, referenceTargetValidator, resolveReference, conformsTo } = params;
  if (!resolveReference || !conformsTo) return [];
  const resourceType = isRecord(resource) && typeof resource.resourceType === 'string'
    ? resource.resourceType
    : 'Unknown';

  const selectedSlices = isRecord(resource) && params.loadReferenceTargetDefinition
    ? await prepareReferenceTargetSliceSelections(resource, structureDef, resolveReference,
      params.loadReferenceTargetDefinition, params.onIncomplete) : undefined;
  const profiledHits = referenceTargetValidator.collectProfiledTargetHits(resource, structureDef, selectedSlices);
  const extensionHits = params.loadExtensionDefinition
    ? await collectExtensionTargetHits(resource, params.loadExtensionDefinition, params.pinExtensionProfile, params.onIncomplete)
    : [];
  const seen = new Set(profiledHits.map(hit => `${hit.path}|${hit.reference}`));
  const containedSiblings = resolveContainedSiblingTable(resolveReference, resource);
  const issues: ValidationIssue[] = [];
  for (const hit of [...profiledHits, ...extensionHits.filter(hit => !seen.has(`${hit.path}|${hit.reference}`))]) {
    const target = resolveTarget(resolveReference, hit.reference);
    if (!target || hit.choices.some(choice => choice.split('|')[0] === `${CORE_DEFINITION}Resource`)) continue;
    const coreChoices = hit.choices.filter(choice => choice.split('|')[0] === `${CORE_DEFINITION}${target.resourceType}`);
    const targetContainedSiblings = hit.reference.startsWith('#') && hit.reference.length > 1
      ? containedSiblings
      : null;
    const failedChoices = await matchesNoCandidate(
      target, hit.profiles, coreChoices, conformsTo, hit.referencingProfile, hit.profileCandidates, targetContainedSiblings,
    );
    if (!failedChoices) continue;
    const dependency = causalDependency('target-profile', failedChoices.flatMap(choice => choice.issues),
      failedChoices.map(choice => ({ profile: choice.profile, assertionIds: causalDependency('target-profile', choice.issues)
        .causes.map(cause => cause.assertionId) })));
    dependency.complete &&= failedChoices.every(choice => choice.issues.length > 0);
    issues.push(createValidationIssue({
      code: 'reference-target-profile-noncompliant',
      path: hit.path,
      resourceType,
      customMessage: `Unable to find a profile match for ${hit.reference} among choices: ${hit.choices.join(', ')}`,
      details: {
        reference: hit.reference,
        targetProfiles: hit.choices,
        targetResourceType: target.resourceType,
        causalDependency: dependency,
      },
    }));
  }
  return issues;
}

/**
 * Targets the validated content holds itself (Bundle entries, contained
 * resources) are held to their targetProfiles by default, as the reference
 * validator does; targets fetched from elsewhere only when
 * `validateTargetProfiles` asks for it.
 */
export function targetProfileResolver(
  settings: Pick<ValidationSettings, 'recursiveReferenceValidation'> | undefined,
  resolvers: { local?: ReferenceResolver | null; all?: ReferenceResolver | null },
): ReferenceResolver | null | undefined {
  const recursive = settings?.recursiveReferenceValidation;
  if (recursive?.validateTargetProfiles === true) return resolvers.all;
  if (recursive?.validateTargetProfiles === false || recursive?.enabled === false) return undefined;
  return resolvers.local;
}

/**
 * References in extension values are held to the targetProfiles of the
 * extension's own definition, which the resource's profile does not repeat
 * (VhDir's usage-restriction points at a contained vhdir-restriction Consent).
 * Contained resources and Bundle entries are validated on their own.
 */
export async function collectExtensionTargetHits(
  resource: unknown,
  loadDefinition: (url: string, parent?: StructureDefinition) => Promise<StructureDefinition | null | undefined>,
  _pinProfile?: (url: string, definition: StructureDefinition) => Promise<string>,
  onIncomplete?: (issue: ValidationIssue) => void,
): Promise<ProfiledTargetHit[]> {
  if (!isRecord(resource) || typeof resource.resourceType !== 'string') return [];
  const found: Array<{ url: string; path: string; reference: string; parents: string[] }> = [];
  collectExtensionReferences(resource, resource.resourceType, true, found);
  const hits: ProfiledTargetHit[] = [];
  for (const item of found) {
    let definition: StructureDefinition | null | undefined;
    try {
      for (const ancestor of item.parents) {
        definition = definition ? await loadDefinition(ancestor, definition) : await loadDefinition(ancestor);
        if (!definition) break;
      }
      if (item.parents.length && !definition) continue;
      definition = definition ? await loadDefinition(item.url, definition) : await loadDefinition(item.url);
    }
    catch (error: unknown) {
      if (error instanceof ProfileReferenceUnavailableError) onIncomplete?.(profileReferenceUnavailableIssue(error, item.path));
      continue;
    }
    const value = definition?.snapshot?.element?.find(element => element.path === 'Extension.value[x]');
    const declaredChoices = [...new Set((value?.type ?? [])
      .filter(type => type.code === 'Reference')
      .flatMap(type => (type.targetProfile ?? []).filter((profile): profile is string => typeof profile === 'string')))].sort();
    const choices = declaredChoices;
    const profiles = choices.filter(isProfiledCanonical);
    const candidates = (value?.type ?? []).filter(type => type.code === 'Reference')
      .flatMap(type => (type.targetProfile ?? []).filter((profile): profile is string => typeof profile === 'string' && isProfiledCanonical(profile))
        .map(profile => ({ profile, referencingProfile: elementTypeTargetProfileSource(type) })));
    const profileCandidates = candidates.some(candidate => candidate.referencingProfile) ? candidates : undefined;
    if (profiles.length > 0) hits.push({ path: item.path, reference: item.reference, profiles, choices,
      ...(definition ? { referencingProfile: definition } : {}), ...(profileCandidates ? { profileCandidates } : {}) });
  }
  return hits;
}

const MAX_EXTENSION_REF_DEPTH = 200;

function collectExtensionReferences(
  value: unknown,
  path: string,
  isRoot: boolean,
  found: Array<{ url: string; path: string; reference: string; parents: string[] }>,
  parents: string[] = [],
  isExtension = false,
  visited = new WeakSet<object>(),
  depth = 0,
): void {
  if (depth >= MAX_EXTENSION_REF_DEPTH) return;
  if (Array.isArray(value)) {
    if (visited.has(value)) return;
    visited.add(value);
    try {
      value.forEach((item, index) => collectExtensionReferences(
        item, `${path}[${index}]`, false, found, parents, isExtension, visited, depth + 1,
      ));
    } finally {
      visited.delete(value);
    }
    return;
  }
  if (!isRecord(value) || visited.has(value)) return;
  visited.add(value);
  try {
    const reference = isRecord(value.valueReference) ? value.valueReference.reference : undefined;
    const absoluteUrl = isExtension && typeof value.url === 'string' && /^[a-z][a-z0-9+.-]*:/i.test(value.url) ? value.url : undefined;
    if (absoluteUrl && typeof reference === 'string' && reference) {
      found.push({ url: absoluteUrl, path: `${path}.valueReference`, reference, parents });
    }
    const ancestors = absoluteUrl ? [...parents, absoluteUrl] : parents;
    for (const [key, child] of Object.entries(value)) {
      if (isRoot && (key === 'contained' || (value.resourceType === 'Bundle' && key === 'entry'))) continue;
      const extensionArray = key === 'extension' || key === 'modifierExtension';
      collectExtensionReferences(child, `${path}.${key.replace(/^_/, '')}`, false, found,
        extensionArray ? ancestors : parents, extensionArray, visited, depth + 1);
    }
  } finally {
    visited.delete(value);
  }
}

function resolveTarget(
  resolveReference: ReferenceResolver,
  reference: string,
): Record<string, unknown> & { resourceType: string } | undefined {
  let target: unknown;
  try {
    target = resolveReference(reference);
  } catch {
    return undefined;
  }
  return isRecord(target) && typeof target.resourceType === 'string'
    ? target as Record<string, unknown> & { resourceType: string }
    : undefined;
}

/** A profiled choice is made for the target's type, and neither it nor the core choices accept the target. */
async function matchesNoCandidate(
  target: Record<string, unknown>,
  profiles: string[],
  coreChoices: string[],
  conformsTo: ProfileConformanceCheck,
  referencingProfile?: ProfileReferenceSource,
  issuedCandidates?: ProfiledTargetHit['profileCandidates'],
  containedSiblings?: ReadonlyMap<string, Record<string, unknown>> | null,
): Promise<Array<{ profile: string; issues: ValidationIssue[] }> | false> {
  const candidates = profiles.flatMap(profile => {
    const issued = issuedCandidates?.filter(candidate => candidate.profile === profile);
    return issued?.length ? issued : [{ profile, referencingProfile }];
  });
  let profiledCandidates = 0;
  const failures: Array<{ profile: string; issues: ValidationIssue[] }> = [];
  for (const { profile, referencingProfile: source } of [...candidates, ...coreChoices.map(profile => ({ profile, referencingProfile }))]) {
    if (profiledCandidates === 0 && coreChoices.includes(profile)) return false;
    let verdict: ProfileConformanceVerdict;
    try {
      verdict = await conformsTo(target, profile, source ?? referencingProfile);
    } catch {
      return false;
    }
    if (verdict === undefined || verdict === true) return false;
    if (verdict === 'not-applicable') continue;
    const rawIssues = conformsTo.failureIssues?.(target, profile, source ?? referencingProfile);
    const filteredIssues = containedSiblings && rawIssues
      ? rawIssues.filter(issue => !isResolvedInContainedSiblings(issue, containedSiblings))
      : rawIssues ?? [];
    if (containedSiblings && rawIssues && rawIssues.length > 0 && filteredIssues.length === 0) {
      return false;
    }
    failures.push({ profile, issues: filteredIssues });
    if (!coreChoices.includes(profile)) profiledCandidates += 1;
  }
  return profiledCandidates > 0 ? failures : false;
}

function isResolvedInContainedSiblings(
  issue: ValidationIssue,
  siblings: ReadonlyMap<string, Record<string, unknown>>,
): boolean {
  if (/(?:^|\.)contained\[/.test(issue.path ?? '')) return false;
  const details = isRecord(issue.details) ? issue.details : undefined;
  const containedId = issue.code === 'contained-unresolved-canonical'
    ? String(details?.reference ?? '').replace(/^#/, '')
    : issue.code === 'reference-contained-unresolved' || issue.code === 'reference-ref1-invariant'
      ? details?.containedId
      : undefined;
  return typeof containedId === 'string' && containedId.length > 0 && siblings.has(containedId);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function loadExtensionTargetDefinition(
  loader: StructureDefinitionLoader, generator: SnapshotGenerator, url: string,
  source: StructureDefinition, family: 'R4' | 'R5' | 'R6',
): Promise<StructureDefinition | null> {
  const declaration = extractExtensionDefinitions(source).byUrl.get(normalizeExtensionUrlForMatching(url));
  const profile = await loadExtensionProfile(loader, declaration?.profileUrl ?? url,
    declaration?.profileUrl ? source : null, family);
  if (!profile || profile.snapshot?.element?.length || (!profile.differential?.element?.length && !profile.baseDefinition)) return profile;
  const element = await generator.generateSnapshot(profile, { fhirVersion: family, cacheResults: false });
  const materialized = { ...profile, snapshot: { element } };
  copyProfilePackageProvenance(profile, materialized);
  return materialized;
}
