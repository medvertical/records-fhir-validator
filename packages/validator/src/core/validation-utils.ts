import { computeValidationIssueId, dedupeTerminologyBindingEvidence, type TerminologyBindingEvidence, type ValidationIssue } from '@records-fhir/validation-types';
import { normalizeChoiceTypePath } from './choice-type-path.js';
import { getPrimitiveSidecar, resolveFhirSegmentValue } from './fhir-primitive-sidecar.js';
import { declaredProfileMinimumIndex } from './prepared-profile-attribution.js';
import { isPreparedProfileDefinition } from './prepared-profile-definitions.js';
import type { ElementDefinition, StructureDefinition } from './structure-definition-types.js';
import { carryPatientNarrativeOrigins, reconcilePatientNarrativeIssues } from './validation-issue-dedupe-rule-predicates.js';
import { dedupeIssuesWithTrace } from './validation-issue-dedupe.js';
import { createValidationIssue } from '../issues/index.js';

export function createValidationErrorIssue(
  aspect: ValidationIssue['aspect'],
  code: string,
  message: string,
  details?: Record<string, unknown>,
  path?: string,
): ValidationIssue {
  return createCoreValidationIssue(aspect, 'error', code, message, details, path);
}

export function createValidationInfoIssue(
  aspect: ValidationIssue['aspect'],
  code: string,
  message: string,
  details?: Record<string, unknown>,
  path?: string,
): ValidationIssue {
  return createCoreValidationIssue(aspect, 'info', code, message, details, path);
}

export function createValidationWarningIssue(
  aspect: ValidationIssue['aspect'],
  code: string,
  message: string,
  details?: Record<string, unknown>,
  path?: string,
): ValidationIssue {
  return createCoreValidationIssue(aspect, 'warning', code, message, details, path);
}

function createCoreValidationIssue(
  aspect: ValidationIssue['aspect'],
  severity: 'error' | 'info' | 'warning',
  code: string,
  message: string,
  details?: Record<string, unknown>,
  path?: string,
): ValidationIssue {
  const normalizedPath = path ?? '';
  return {
    id: computeValidationIssueId({
      aspect,
      severity,
      code,
      message,
      path: normalizedPath,
      details,
    }),
    aspect,
    severity,
    code,
    message,
    path: normalizedPath,
    timestamp: new Date(),
    ...(details && { details }),
  };
}

const REPEAT_INDEX = /\[\d+\]/g;

/**
 * A slice-scoped binding check names the element (`Patient.identifier.type`),
 * not the repeat it judged. When the same finding also stands at a repeat's
 * own path (`Patient.identifier[0].type`), the element-level copy says it
 * twice; a finding of another value set keeps its own message and stays.
 */
export function withoutElementLevelBindingDuplicates(issues: ValidationIssue[]): ValidationIssue[] {
  const atRepeats = new Set(issues
    .filter(issue => isBindingFinding(issue) && isRepeatPath(issue.path))
    .map(issue => findingKey(issue, (issue.path ?? '').replace(REPEAT_INDEX, ''))));
  if (atRepeats.size === 0) return issues;
  return issues.filter(issue => !(isBindingFinding(issue) && issue.path && !isRepeatPath(issue.path)
    && atRepeats.has(findingKey(issue, issue.path))));
}

function isBindingFinding(issue: ValidationIssue): boolean {
  return (issue.code?.startsWith('terminology-binding-') ?? false) || issue.code === 'terminology-system-undetermined';
}

function isRepeatPath(path: string | undefined): boolean {
  return /\[\d+\]/.test(path ?? '');
}

function findingKey(issue: ValidationIssue, path: string): string {
  return `${issue.code}\u0000${issue.message}\u0000${path}`;
}

/**
 * Helper: Get value at FHIRPath-like path
 * Simplified path resolution (e.g., "Patient.name" -> resource.name)
 */
export function getValueAtPath(resource: unknown, path: string): unknown {
  const parts = path.split('.');

  if (isObjectRecord(resource) && parts[0] === resource.resourceType) {
    parts.shift();
  }

  let currentValues: unknown[] = [resource];

  for (let partIndex = 0; partIndex < parts.length; partIndex++) {
    const part = parts[partIndex];
    const hasRemainingPath = partIndex < parts.length - 1;
    const nextValues: unknown[] = [];

    for (const current of currentValues) {
      if (current === undefined || current === null) {
        continue;
      }

      if (Array.isArray(current)) {
        for (const item of current) {
          if (item === undefined || item === null) {
            continue;
          }
          const value = resolveSegmentForPath(item, part, hasRemainingPath);
          if (value !== undefined) {
            nextValues.push(value);
          }
        }
      } else {
        const value = resolveSegmentForPath(current, part, hasRemainingPath);

        if (value !== undefined) {
          nextValues.push(value);
        }
      }
    }

    if (nextValues.length === 0) {
      return undefined;
    }

    currentValues = nextValues.flatMap((value) =>
      Array.isArray(value) ? value : [value]
    );
  }

  if (currentValues.length === 0) {
    return undefined;
  }

  return currentValues.length === 1 ? currentValues[0] : currentValues;
}

function resolveSegmentForPath(container: unknown, segment: string, hasRemainingPath: boolean): unknown {
  if (
    hasRemainingPath &&
    isObjectRecord(container) &&
    isPrimitiveValueOrPrimitiveArray(container[segment])
  ) {
    const sidecar = getPrimitiveSidecar(container, segment);
    if (sidecar !== undefined) return sidecar;
  }

  return resolveFhirSegmentValue(container, segment);
}

function isPrimitiveValue(value: unknown): boolean {
  return value === null ||
    ['string', 'number', 'boolean'].includes(typeof value);
}

function isPrimitiveValueOrPrimitiveArray(value: unknown): boolean {
  return Array.isArray(value)
    ? value.every(isPrimitiveValue)
    : isPrimitiveValue(value);
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export {
  dedupeExactIssues,
  dedupeIssues,
  dedupeIssuesWithTrace,
  dedupeResourceTreeIssues,
  type DedupeIssuesResult,
  type DedupeSuppressionTrace,
} from './validation-issue-dedupe.js';

/**
 * Suppress terminology binding warnings on paths where a structural
 * type-mismatch error already fires. When the element value is the wrong
 * FHIR type entirely (e.g. `valueString` where a profile requires
 * `valueQuantity`), the code-in-valueset check on that same path is
 * noise — the value isn't even parseable as the expected type. The
 * reference Java validator likewise emits just the type error, not the
 * binding warning on a broken value. A system-inference error on that
 * same value is also a consequence of interpreting the wrong type as a code.
 *
 * Conservative: only suppresses extensible / preferred / example bindings
 * (i.e. non-required). A required binding that fires alongside a type
 * mismatch is still worth surfacing in case the user switches to the
 * correct type — the two errors describe independent problems.
 */
export function suppressRedundantBindingWarnings(
  reported: ValidationIssue[],
): ValidationIssue[] {
  const issues = withoutElementLevelBindingDuplicates(reported);
  const typeMismatchPaths = new Set<string>();
  const missingRequiredElementPaths = new Set<string>();
  const invalidCodeBindingParentPaths = new Set<string>();
  const invalidSystemBindingParentPaths = new Set<string>();
  for (const issue of issues) {
    if (issue.code === 'structural-type-mismatch' && issue.path) {
      typeMismatchPaths.add(normalizeChoiceTypePath(issue.path, { stripIndices: false }));
    }
    if (isRequiredElementPresenceIssue(issue) && issue.path) {
      missingRequiredElementPaths.add(normalizeChoiceTypePath(issue.path));
    }
    if (issue.code === 'terminology-code-invalid' && issue.path) {
      const parent = parentBindingPathForInvalidCode(issue.path);
      if (parent) {
        (parent.isSystem ? invalidSystemBindingParentPaths : invalidCodeBindingParentPaths).add(parent.path);
      }
    }
  }
  if (
    typeMismatchPaths.size === 0 &&
    missingRequiredElementPaths.size === 0 &&
    invalidCodeBindingParentPaths.size === 0 &&
    invalidSystemBindingParentPaths.size === 0
  ) return issues;

  return issues.filter(issue => {
    if (
      (issue.code === 'binding-required-missing' || issue.code === 'terminology-binding-missing') &&
      issue.path
    ) {
      return !missingRequiredElementPaths.has(normalizeChoiceTypePath(issue.path));
    }
    if (issue.code === 'terminology-system-undetermined' && issue.path) {
      return !typeMismatchPaths.has(normalizeChoiceTypePath(issue.path, { stripIndices: false }));
    }
    if (!isNonRequiredBindingIssue(issue) || !issue.path) return true;
    const normalizedPath = normalizeChoiceTypePath(issue.path, { stripIndices: false });
    if (invalidSystemBindingParentPaths.has(normalizedPath)) return false;
    // Extensible bindings are SHALL rules evaluated independently of CodeSystem membership;
    // preferred/example warnings remain suppressed on the repeat holding an invalid code.
    if (!isExtensibleBindingIssue(issue) && invalidCodeBindingParentPaths.has(normalizedPath)) return false;
    return !typeMismatchPaths.has(normalizedPath);
  });
}

function isRequiredElementPresenceIssue(issue: ValidationIssue): boolean {
  return issue.code === 'structural-cardinality-min' ||
    issue.code === 'questionnaire-missing-status' ||
    issue.code === 'qr-missing-status';
}

function isExtensibleBindingIssue(issue: ValidationIssue): boolean {
  return issue.code === 'terminology-binding-extensible' ||
    issue.code === 'terminology-binding-extensible-code';
}

function isNonRequiredBindingIssue(issue: ValidationIssue): boolean {
  return isExtensibleBindingIssue(issue) ||
    issue.code === 'terminology-binding-preferred' ||
    issue.code === 'terminology-binding-preferred-code' ||
    issue.code === 'terminology-binding-example' ||
    issue.code === 'terminology-binding-example-code';
}

function parentBindingPathForInvalidCode(path: string): { path: string; isSystem: boolean } | null {
  const ccCode = path.replace(/\.coding\[\d+\]\.code$/i, '');
  if (ccCode !== path) return { path: normalizeChoiceTypePath(ccCode, { stripIndices: false }), isSystem: false };
  const ccSys = path.replace(/\.coding\[\d+\]\.system$/i, '');
  if (ccSys !== path) return { path: normalizeChoiceTypePath(ccSys, { stripIndices: false }), isSystem: true };
  const codingCode = path.replace(/\.code$/i, '');
  if (codingCode !== path) return { path: normalizeChoiceTypePath(codingCode, { stripIndices: false }), isSystem: false };
  const codingSys = path.replace(/\.system$/i, '');
  if (codingSys !== path) return { path: normalizeChoiceTypePath(codingSys, { stripIndices: false }), isSystem: true };
  return null;
}

const REMOTE_BUDGET_AGGREGATION_THRESHOLD = 5;
const SNAPSHOT_UNAVAILABLE_AGGREGATION_THRESHOLD = 1;
const REMOTE_BUDGET_SAMPLE_LIMIT = 5;

function aggregationThresholdForReason(reason: string): number {
  return reason === 'snapshot-unavailable'
    ? SNAPSHOT_UNAVAILABLE_AGGREGATION_THRESHOLD
    : REMOTE_BUDGET_AGGREGATION_THRESHOLD;
}

export function aggregateRemoteCodeSystemBudgetIssues(
  issues: ValidationIssue[],
): ValidationIssue[] {
  const groups = new Map<string, ValidationIssue[]>();
  const groupedIssues = new Set<ValidationIssue>();

  for (const issue of issues) {
    if (!isAggregatableCodeSystemUnverifiedIssue(issue)) continue;
    const system = remoteBudgetIssueSystem(issue);
    const reason = remoteBudgetIssueReason(issue);
    if (!system || !reason) continue;
    const key = `${system}\u0000${reason}`;
    const group = groups.get(key) ?? [];
    group.push(issue);
    groups.set(key, group);
    groupedIssues.add(issue);
  }

  if (!Array.from(groups.entries()).some(([key, group]) => {
    const [, reason] = key.split('\u0000');
    return group.length > aggregationThresholdForReason(reason);
  })) {
    return issues;
  }

  const emittedGroups = new Set<string>();
  const out: ValidationIssue[] = [];
  for (const issue of issues) {
    if (!groupedIssues.has(issue)) {
      out.push(issue);
      continue;
    }

    const system = remoteBudgetIssueSystem(issue);
    const reason = remoteBudgetIssueReason(issue);
    const key = system && reason ? `${system}\u0000${reason}` : '';
    const group = key ? groups.get(key) : undefined;
    if (!group || !reason || group.length <= aggregationThresholdForReason(reason)) {
      out.push(issue);
      continue;
    }
    if (emittedGroups.has(key)) continue;

    emittedGroups.add(key);
    out.push(buildRemoteBudgetAggregateIssue(issue, group, system!, reason));
  }

  return out;
}

function isAggregatableCodeSystemUnverifiedIssue(issue: ValidationIssue): boolean {
  if (issue.aspect !== 'terminology' || issue.code !== 'terminology-codesystem-unverified' || issue.severity === 'error') {
    return false;
  }
  const reason = remoteBudgetIssueReason(issue);
  return reason === 'remote-budget-exhausted' || reason === 'snapshot-unavailable';
}

function remoteBudgetIssueSystem(issue: ValidationIssue): string | null {
  const details = issue.details;
  if (!details || typeof details !== 'object' || Array.isArray(details)) return null;
  const system = (details as Record<string, unknown>).system;
  return typeof system === 'string' && system.length > 0 ? system : null;
}

function remoteBudgetIssueReason(issue: ValidationIssue): string | null {
  const details = issue.details;
  if (!details || typeof details !== 'object' || Array.isArray(details)) return null;
  const reason = (details as Record<string, unknown>).reason;
  return typeof reason === 'string' && reason.length > 0 ? reason : null;
}

function remoteBudgetIssueCode(issue: ValidationIssue): string | null {
  const details = issue.details;
  if (!details || typeof details !== 'object' || Array.isArray(details)) return null;
  const code = (details as Record<string, unknown>).code;
  return typeof code === 'string' && code.length > 0 ? code : null;
}

function buildRemoteBudgetAggregateIssue(
  representative: ValidationIssue,
  group: ValidationIssue[],
  system: string,
  reason: string,
): ValidationIssue {
  const representativeDetails =
    representative.details && typeof representative.details === 'object' && !Array.isArray(representative.details)
      ? withoutRemoteBudgetSingleCodeDetails(representative.details)
      : {};
  const sampleCodes = uniqueStrings(group.map(remoteBudgetIssueCode)).slice(0, REMOTE_BUDGET_SAMPLE_LIMIT);
  const samplePaths = uniqueStrings(group.map(issue => issue.path ?? '')).slice(0, REMOTE_BUDGET_SAMPLE_LIMIT);
  const codeSample = sampleCodes.length > 0 ? ` (examples: ${sampleCodes.join(', ')})` : '';

  const snapshotUnavailable = reason === 'snapshot-unavailable';

  return {
    ...representative,
    id: `${representative.id}-aggregate`,
    message: snapshotUnavailable
      ? `The selected terminology snapshot has no complete authority for CodeSystem '${system}'; ${group.length} codes were not verified${codeSample}`
      : `Remote CodeSystem validation budget was exhausted; ${group.length} codes from ${system} ` +
        `were not verified against the terminology server${codeSample}`,
    path: samplePaths[0] ?? representative.path,
    details: {
      ...representativeDetails,
      system,
      reason,
      count: group.length,
      sampleCodes,
      samplePaths,
      fixHint: snapshotUnavailable
        ? 'Acquire the required terminology authority and qualify a new snapshot before validating again.'
        : 'Increase maxRemoteCodeSystemValidations for deeper remote terminology evidence, or provide a local CodeSystem package/cache.',
    },
  };
}

function uniqueStrings(values: Array<string | null | undefined>): string[] {
  return Array.from(new Set(values.filter((value): value is string => Boolean(value))));
}

function withoutRemoteBudgetSingleCodeDetails(details: Record<string, unknown>): Record<string, unknown> {
  const { code: _code, display: _display, ...aggregateDetails } = details;
  return aggregateDetails;
}

export interface AspectResult {
  aspect: string;
  issues: ValidationIssue[];
  evidenceIssues?: ValidationIssue[];
  bindingEvidence?: TerminologyBindingEvidence[];
  validationTime: number;
  isValid: boolean;
}

export interface MultiAspectValidateResult {
  isValid: boolean;
  aspects: AspectResult[];
  structureDef?: StructureDefinition;
}

export type ValidateOneFn = (
  resource: unknown,
  profileUrl: string,
  fhirVersion: 'R4' | 'R5' | 'R6',
  recursionDepth: number,
  enclosingBundle?: Record<string, unknown>,
  /** Suppress the reference target-profile-conformance pass to prevent cycles. */
  skipTargetProfileConformance?: boolean,
  /** Resource that owns the contained[] collection for sibling #reference resolution. */
  containingResource?: Record<string, unknown>,
  /** Additional profiles reuse the primary profile's descendant validation. */
  skipEmbeddedValidation?: boolean,
) => Promise<MultiAspectValidateResult>;

export function normalizeIssuesByAspect(
  aspects: AspectResult[], definition?: StructureDefinition, fhirVersion?: 'R4' | 'R5' | 'R6',
): AspectResult[] {
  const combined = carryPatientNarrativeOrigins(aspects.map(aspect => aspect.issues), aspects.flatMap(aspect => aspect.issues));
  const deduped = dedupeIssuesWithTrace(reconcilePatientNarrativeIssues(combined, definition, fhirVersion));
  const dedupeRules = new Map(deduped.suppressions.map(({ issue, ruleId }) => [evidenceIdentity(issue), ruleId]));
  const suppressedIssues = suppressRedundantBindingWarnings(deduped.issues);
  const keepIssues = new Set(suppressedIssues);

  const normalizedByAspect = new Map<string, AspectResult>();
  const ensureAspect = (aspect: AspectResult): AspectResult => {
    const existing = normalizedByAspect.get(aspect.aspect);
    if (existing) {
      if (aspect.bindingEvidence !== undefined) {
        existing.bindingEvidence = dedupeTerminologyBindingEvidence([
          ...(existing.bindingEvidence ?? []),
          ...aspect.bindingEvidence,
        ]);
      }
      return existing;
    }
    const next: AspectResult = {
      ...aspect,
      issues: [],
      evidenceIssues: [],
      ...(aspect.bindingEvidence !== undefined
        ? { bindingEvidence: dedupeTerminologyBindingEvidence(aspect.bindingEvidence) }
        : {}),
      isValid: true,
    };
    normalizedByAspect.set(aspect.aspect, next);
    return next;
  };

  for (const aspect of aspects) {
    ensureAspect(aspect);
  }

  for (const aspect of aspects) {
    for (const issue of aspect.evidenceIssues ?? aspect.issues) {
      const name = issue.aspect || aspect.aspect;
      const target = ensureAspect({
        ...aspect,
        aspect: name,
        ...(name === aspect.aspect ? {} : { bindingEvidence: undefined }),
      });
      target.evidenceIssues?.push(withDedupeEvidence(issue, dedupeRules.get(evidenceIdentity(issue))));
    }
  }

  for (const aspect of aspects) {
    for (const issue of aspect.issues) {
      if (!keepIssues.has(issue)) continue;
      const targetAspectName = typeof issue.aspect === 'string' && issue.aspect.length > 0
        ? issue.aspect
        : aspect.aspect;
      const targetAspect = normalizedByAspect.get(targetAspectName)
        ?? ensureAspect({
          aspect: targetAspectName,
          issues: [],
          validationTime: 0,
          isValid: true,
        });
      targetAspect.issues.push(issue);
    }
  }

  return Array.from(normalizedByAspect.values()).map(aspect => {
    const issues = aggregateRemoteCodeSystemBudgetIssues(aspect.issues);
    return {
      ...aspect,
      issues,
      isValid: issues.every(issue => issue.severity !== 'error' && issue.severity !== 'fatal'),
    };
  });
}

function evidenceIdentity(issue: ValidationIssue): string {
  // Advisor governance copies issues; object identity alone loses the link.
  // Exact paths and context keep unrelated Bundle/contained findings separate.
  return JSON.stringify([issue.id, issue.aspect, issue.code, issue.path, issue.profile,
    issue.definitionProfile, issue.resourceType, issue.schemaVersion, issue.details]);
}

function withDedupeEvidence(issue: ValidationIssue, ruleId: string | undefined): ValidationIssue {
  if (!ruleId) return issue;
  return {
    ...issue, rawSeverity: issue.rawSeverity ?? issue.severity, rawMessage: issue.rawMessage ?? issue.message,
    disposition: 'suppressed',
    advisoryApplications: [...(issue.advisoryApplications ?? []), {
      ruleId: `builtin-dedupe:${ruleId}`, action: 'suppress', priority: 0,
      reason: 'Redundant diagnostic; a more specific finding is retained.', before: issue.severity, after: 'suppressed',
    }],
  };
}

/**
 * Shared relabeling for findings produced by a silently substituted profile SD
 * (code-inferred or declared): structural findings move to the profile aspect,
 * provenance lands in details, and the identity hash is recomputed. The
 * finding itself — code, message, path, severity — never changes.
 */
export function relabelProfileImposedIssue(
  issue: ValidationIssue,
  profileUrl: string,
  provenance: Record<string, unknown>,
): ValidationIssue {
  const relabeled: ValidationIssue = {
    ...issue,
    aspect: issue.aspect === 'structural' ? 'profile' : issue.aspect,
    profile: issue.profile ?? profileUrl,
    details: withProfileProvenanceDetails(issue.details, { ...provenance, profileAttribution: 'rule' }),
  };
  return { ...relabeled, id: computeIssueIdentity(relabeled) };
}

/** Best-practice hints are labeled structural but do not stem from the profile. */
export function isBestPracticeIssue(issue: ValidationIssue): boolean {
  const structuredDetails = typeof issue.details === 'object' && issue.details !== null
    ? issue.details
    : undefined;
  return structuredDetails?.bestPractice === true
    || (Array.isArray(issue.tags) && issue.tags.includes('best-practice'));
}

export function withProfileProvenanceDetails(
  details: ValidationIssue['details'],
  provenance: Record<string, unknown>,
): Record<string, unknown> {
  const structuredDetails = typeof details === 'object' && details !== null
    ? details
    : typeof details === 'string' ? { text: details } : {};
  return { ...structuredDetails, ...provenance };
}

export function computeIssueIdentity(issue: ValidationIssue): string {
  return computeValidationIssueId({
    aspect: issue.aspect,
    severity: issue.severity,
    code: issue.code,
    path: issue.path,
    resourceType: issue.resourceType,
    message: issue.message,
    profile: issue.profile,
    ruleId: issue.ruleId,
    details: issue.details,
  });
}

export function getDeclaredProfiles(resource: unknown): string[] {
  if (!isRecord(resource) || !isRecord(resource.meta)) return [];
  const rawProfiles = resource.meta.profile;
  const profiles = typeof rawProfiles === 'string'
    ? [rawProfiles]
    : Array.isArray(rawProfiles)
      ? rawProfiles.filter((profile): profile is string => typeof profile === 'string')
      : [];

  return [...new Set(profiles.filter(profile => profile.trim().length > 0))];
}

export function getPrimaryDeclaredProfile(resource: unknown): string | undefined {
  return getDeclaredProfiles(resource)[0];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The applied profile counts as a declared substitution only when the resource
 * itself asked for it via meta.profile. Explicit run profiles that differ from
 * the declaration and code-inferred selections are attributed elsewhere.
 */
export function resolveDeclaredProfileSubstitution(
  resource: unknown,
  appliedProfileUrl: string,
): string | null {
  return getPrimaryDeclaredProfile(resource) === appliedProfileUrl ? appliedProfileUrl : null;
}

/**
 * Re-home constraint findings produced by validating against a declared
 * meta.profile SD. The silent base-SD substitution otherwise surfaces
 * profile-imposed minimums as "structural" claims that read as base-spec
 * statements. Only provably profile-tightened findings move — the snapshot's
 * ElementDefinition.base cardinality is the discriminator — so genuine
 * base-SD violations keep their structural label. No signpost is emitted:
 * the user declared the profile, so the selection needs no explanation.
 */
export function applyDeclaredProfileAttribution(
  issues: ValidationIssue[],
  profileUrl: string,
  structureDef: StructureDefinition,
): ValidationIssue[] {
  return relabelDeclaredProfileIssues(issues, profileUrl, buildElementIndex(structureDef));
}

/** Multi-aspect variant: relabels the collected aspect buckets in place. */
export function applyDeclaredProfileAttributionToAspectResults(
  collectedAspects: AspectResult[],
  profileUrl: string,
  structureDef: StructureDefinition,
): void {
  const elementIndex = buildElementIndex(structureDef);
  for (const result of collectedAspects) {
    result.issues = relabelDeclaredProfileIssues(result.issues, profileUrl, elementIndex);
    if (result.evidenceIssues) {
      result.evidenceIssues = relabelDeclaredProfileIssues(result.evidenceIssues, profileUrl, elementIndex);
    }
  }
}

type SnapshotElementIndex = ReadonlyMap<string, ElementDefinition>;

function relabelDeclaredProfileIssues(
  issues: ValidationIssue[],
  profileUrl: string,
  elementIndex: SnapshotElementIndex,
): ValidationIssue[] {
  return issues.map(issue => isDeclaredProfileImposedFinding(issue, profileUrl, elementIndex)
    ? relabelProfileImposedIssue(issue, profileUrl, {
      profileSource: 'declared',
      declaredProfileUrl: profileUrl,
    })
    : issue);
}

function isDeclaredProfileImposedFinding(
  issue: ValidationIssue,
  profileUrl: string,
  elementIndex: SnapshotElementIndex,
): boolean {
  if (issue.aspect !== 'structural' || issue.code !== 'structural-cardinality-min') return false;
  if (issue.profile !== undefined && issue.profile !== profileUrl) return false;
  if (isBestPracticeIssue(issue)) return false;
  if (hasSliceProvenance(issue)) return true;
  return isProfileTightenedMinimum(issue, elementIndex);
}

/** Slice minimums always stem from the profile's slicing definition. */
function hasSliceProvenance(issue: ValidationIssue): boolean {
  const structuredDetails = typeof issue.details === 'object' && issue.details !== null
    ? issue.details
    : undefined;
  return typeof structuredDetails?.sliceName === 'string'
    || typeof issue.target?.sliceName === 'string';
}

/**
 * A minimum is profile-imposed only when the snapshot element tightened the
 * inherited base cardinality. Unknown paths or missing base metadata stay
 * structural — under-attribution is safer than claiming base-spec findings.
 */
function isProfileTightenedMinimum(
  issue: ValidationIssue,
  elementIndex: SnapshotElementIndex,
): boolean {
  if (!issue.path) return false;
  const element = elementIndex.get(normalizeChoiceTypePath(issue.path));
  if (!element) return false;
  const baseMin = readBaseMin(element);
  return baseMin !== undefined && (element.min ?? 0) > baseMin;
}

function readBaseMin(element: ElementDefinition): number | undefined {
  const inheritedBase = element.base;
  if (typeof inheritedBase !== 'object' || inheritedBase === null) return undefined;
  const min = (inheritedBase as Record<string, unknown>).min;
  return typeof min === 'number' ? min : undefined;
}

function buildElementIndex(structureDef: StructureDefinition): SnapshotElementIndex {
  return declaredProfileMinimumIndex(structureDef.snapshot?.element ?? [], isPreparedProfileDefinition(structureDef));
}

export async function validateBundleEntryAlternativeProfiles(params: {
  entryResource: Record<string, unknown>;
  resourceType: string;
  alternativeProfiles: readonly string[];
  fhirVersion: 'R4' | 'R5' | 'R6';
  recursionDepth: number;
  bundle: Record<string, unknown>;
  validateOne: ValidateOneFn;
  shouldStop?: () => boolean;
}): Promise<{ profileUrl: string; result: MultiAspectValidateResult }> {
  const {
    entryResource, resourceType, alternativeProfiles, fhirVersion, recursionDepth, bundle, validateOne,
  } = params;
  const attempts: Array<{ profileUrl: string; result: MultiAspectValidateResult }> = [];

  for (const profileUrl of alternativeProfiles) {
    const result = await validateOne(entryResource, profileUrl, fhirVersion, recursionDepth + 1, bundle);
    if (result.isValid) {
      return { profileUrl, result };
    }
    attempts.push({ profileUrl, result });
  }

  const first = attempts[0];
  const combinedErrors: ValidationIssue[] = [];
  for (const attempt of attempts) {
    const label = formatAttemptLabel(attempt.profileUrl, attempt.result);
    for (const aspect of attempt.result.aspects) {
      for (const issue of aspect.issues) {
        if (issue.severity !== 'error' && issue.severity !== 'fatal') continue;
        combinedErrors.push({
          ...issue,
          message: `${issue.message} (validating against ${label})`,
          details: {
            ...(typeof issue.details === 'object' && issue.details !== null ? issue.details : {}),
            alternativeProfile: attempt.profileUrl,
          },
        });
      }
    }
  }

  const choiceList = alternativeProfiles.join(', ');
  const summaryIssues: ValidationIssue[] = [
    createValidationIssue({
      code: 'bundle-entry-no-profile-match',
      path: resourceType,
      resourceType,
      customMessage: `The entry resource did not match any of the allowed profiles (Type ${resourceType}: ${choiceList})`,
      severityOverride: 'error',
    }),
    createValidationIssue({
      code: 'bundle-entry-profile-choice-unmatched',
      path: resourceType,
      resourceType,
      customMessage: `Unable to find a match for the specified profile among choices: ${choiceList}`,
      severityOverride: 'error',
    }),
  ];

  const mergedAspect: AspectResult = {
    aspect: 'structural',
    issues: [...summaryIssues, ...combinedErrors],
    evidenceIssues: [...summaryIssues, ...combinedErrors],
    validationTime: attempts.reduce((sum, a) => sum + a.result.aspects.reduce((s, x) => s + x.validationTime, 0), 0),
    isValid: false,
  };

  return {
    profileUrl: first.profileUrl,
    result: {
      ...first.result,
      isValid: false,
      aspects: [mergedAspect],
    },
  };
}

export async function validateSingleEntryAlternativeProfiles(params: {
  resourceType: string;
  alternativeProfiles: readonly string[];
  validateProfile: (profileUrl: string) => Promise<ValidationIssue[]>;
}): Promise<{ profileUrl: string; issues: ValidationIssue[] }> {
  const { resourceType, alternativeProfiles, validateProfile } = params;
  const attempts: Array<{ profileUrl: string; issues: ValidationIssue[] }> = [];

  for (const profileUrl of alternativeProfiles) {
    const issues = await validateProfile(profileUrl);
    if (issues.every(i => i.severity !== 'error' && i.severity !== 'fatal')) {
      return { profileUrl, issues };
    }
    attempts.push({ profileUrl, issues });
  }

  const choiceList = alternativeProfiles.join(', ');
  const combined: ValidationIssue[] = [
    createValidationIssue({
      code: 'bundle-entry-no-profile-match',
      path: resourceType,
      resourceType,
      customMessage: `The entry resource did not match any of the allowed profiles (Type ${resourceType}: ${choiceList})`,
      severityOverride: 'error',
    }),
    createValidationIssue({
      code: 'bundle-entry-profile-choice-unmatched',
      path: resourceType,
      resourceType,
      customMessage: `Unable to find a match for the specified profile among choices: ${choiceList}`,
      severityOverride: 'error',
    }),
  ];
  for (const attempt of attempts) {
    for (const issue of attempt.issues) {
      if (issue.severity !== 'error' && issue.severity !== 'fatal') continue;
      combined.push({
        ...issue,
        message: `${issue.message} (validating against ${attempt.profileUrl})`,
        details: {
          ...(typeof issue.details === 'object' && issue.details !== null ? issue.details : {}),
          alternativeProfile: attempt.profileUrl,
        },
      });
    }
  }
  return { profileUrl: alternativeProfiles[0], issues: combined };
}

function formatAttemptLabel(profileUrl: string, result: MultiAspectValidateResult): string {
  const sd = result.structureDef;
  const ver = sd?.version ? `${profileUrl}|${sd.version}` : profileUrl;
  return sd?.name ? `${ver} [${sd.name}]` : ver;
}
