import type { ValidationIssue } from '@records-fhir/validation-types';
import type { StructureDefinition } from './structure-definition-types.js';
import { compareDisplayMismatchSpecificity, compareInvalidUriSpecificity, compareTerminologyCodeInvalidSpecificity, getBundleReferenceIssueKey, getConstraintDedupeKeys, getEffectiveRuleId, getExtensionNotFoundKey, getInvalidProfileCanonicalValue, getInvalidQuestionnaireCanonicalReferenceKey, getInvalidUriIssueKey, getIssuePath, getIssueReferenceValue, getQuestionnaireAnswerOptionDisallowedPath, getQuestionnaireReferenceWarningKey, getRequiredBindingViolationKey, getScopedMustSupportPath, getSpecificConstraintKey, getTerminologyCodeInvalidKey, getTerminologyDisplayMismatchKey, isBundleDuplicateFullUrlIssue, isInvariantSpecificConstraintIssue, isSliceSpecificMustSupportIssue, isSpecificNameInvariantIssue, isStructuralDateTimeMissingTimezoneIssue, isTerminologySystemInvalidIssue, normalizeBundleRequestPath, normalizeIssuePathForDedupe, normalizeNarrativeMissingDivPath, normalizeQuestionnairePathWithIndices, normalizeRequiredElementPath, redundantLocalCodeSystemUnverifiedIssues } from './validation-issue-dedupe-profile-suppressions.js';
import { isIndexedBundleEntryResourcePath } from './validation-issue-dedupe-terminology-utils.js';

export function isRedundantReferenceFormatIssue(
  issue: ValidationIssue,
  ref1InvariantPaths: Set<string>,
): boolean {
  if (ref1InvariantPaths.size === 0) return false;
  if (issue.code !== 'reference-invalid-format') return false;
  return ref1InvariantPaths.has(normalizeRequiredElementPath(issue));
}

export function isRedundantQuestionnaireReferenceWarning(
  issue: ValidationIssue,
  invalidQuestionnaireCanonicalReferences: Set<string>,
): boolean {
  if (invalidQuestionnaireCanonicalReferences.size === 0) return false;
  const key = getQuestionnaireReferenceWarningKey(issue);
  return Boolean(key && invalidQuestionnaireCanonicalReferences.has(key));
}

export function isSpecificRequiredElementMissingIssue(issue: ValidationIssue): boolean {
  return issue.code === 'questionnaire-missing-status' || issue.code === 'qr-missing-status';
}

export function isRedundantGenericMustSupportIssue(issue: ValidationIssue, sliceSpecificMustSupportPaths: Set<string>): boolean {
  if (sliceSpecificMustSupportPaths.size === 0) return false;
  if (issue.code !== 'profile-mustsupport-missing') return false;
  if (isSliceSpecificMustSupportIssue(issue)) return false;
  return sliceSpecificMustSupportPaths.has(getScopedMustSupportPath(issue));
}

export function isRedundantCardinalityMinIssue(issue: ValidationIssue, specificRequiredElementPaths: Set<string>): boolean {
  if (specificRequiredElementPaths.size === 0) return false;
  if (issue.code !== 'structural-cardinality-min') return false;
  return specificRequiredElementPaths.has(normalizeRequiredElementPath(issue));
}

export function isRedundantQuestionnaireAnswerOptionValueCardinalityIssue(
  issue: ValidationIssue,
  disallowedAnswerOptionPaths: Set<string>,
): boolean {
  if (disallowedAnswerOptionPaths.size === 0) return false;
  if (issue.code !== 'structural-cardinality-min') return false;
  const path = normalizeQuestionnairePathWithIndices(issue);
  const match = path.match(/^(.*)\.answeroption\[\d+\]\.value\[x\]$/);
  return Boolean(match?.[1] && disallowedAnswerOptionPaths.has(match[1]));
}

export function isRedundantProfileMissingSystemIssue(issue: ValidationIssue, terminologyMissingSystemPaths: Set<string>): boolean {
  if (terminologyMissingSystemPaths.size === 0) return false;
  if (issue.aspect !== 'profile' || issue.code !== 'terminology-coding-missing-system') return false;
  return terminologyMissingSystemPaths.has(normalizeIssuePathForDedupe(issue));
}

export function isRedundantInfoMissingSystemIssue(
  issue: ValidationIssue,
  terminologyWarningMissingSystemPaths: Set<string>,
): boolean {
  if (terminologyWarningMissingSystemPaths.size === 0) return false;
  if (issue.aspect !== 'terminology' || issue.code !== 'terminology-coding-missing-system') return false;
  if (issue.severity !== 'information' && issue.severity !== 'info') return false;
  return terminologyWarningMissingSystemPaths.has(normalizeIssuePathForDedupe(issue));
}

export function isRedundantMetadataTagCodeWithoutSystemIssue(issue: ValidationIssue, terminologyMissingSystemPaths: Set<string>): boolean {
  if (terminologyMissingSystemPaths.size === 0) return false;
  if (issue.code !== 'metadata-tag-code-without-system') return false;
  return terminologyMissingSystemPaths.has(normalizeIssuePathForDedupe(issue));
}

export function isRedundantReferenceTypeMismatchIssue(issue: ValidationIssue, structuralReferenceTargetValues: Set<string>): boolean {
  if (structuralReferenceTargetValues.size === 0) return false;
  if (issue.code !== 'reference-type-mismatch') return false;
  const reference = getIssueReferenceValue(issue);
  return Boolean(reference && structuralReferenceTargetValues.has(reference));
}

export function isRedundantBundleRequestRequiredElementIssue(issue: ValidationIssue, bundleRequestMissingUrlPaths: Set<string>): boolean {
  if (bundleRequestMissingUrlPaths.size === 0) return false;
  if (issue.code !== 'structural-required-element-missing') return false;
  return bundleRequestMissingUrlPaths.has(normalizeBundleRequestPath(issue));
}

export function isRedundantBundleReferenceIssue(issue: ValidationIssue, bundleCrossEntryReferenceKeys: Set<string>): boolean {
  if (bundleCrossEntryReferenceKeys.size === 0) return false;
  if (issue.code !== 'reference-bundle-unresolved') return false;
  const key = getBundleReferenceIssueKey(issue);
  return Boolean(key && bundleCrossEntryReferenceKeys.has(key));
}

export function isRedundantGenericInvalidReferenceIssue(issue: ValidationIssue, structuralInvalidReferenceValues: Set<string>): boolean {
  if (structuralInvalidReferenceValues.size === 0) return false;
  if (issue.code !== 'invalid-reference-format') return false;
  const reference = getIssueReferenceValue(issue);
  return Boolean(reference && structuralInvalidReferenceValues.has(reference));
}

export function isRedundantUnresolvedInvalidReferenceIssue(issue: ValidationIssue, structuralInvalidReferenceValues: Set<string>): boolean {
  if (structuralInvalidReferenceValues.size === 0) return false;
  if (issue.code !== 'reference-bundle-unresolved' && issue.code !== 'bundle-cross-entry-reference-missing') {
    return false;
  }
  const reference = getIssueReferenceValue(issue);
  return Boolean(reference && structuralInvalidReferenceValues.has(reference));
}

export function isRedundantPresenceInvariantIssue(issue: ValidationIssue, requiredBindingViolationPaths: Set<string>): boolean {
  if (requiredBindingViolationPaths.size === 0) return false;
  if (issue.code !== 'ait-1-violation') return false;
  return requiredBindingViolationPaths.has(normalizeRequiredElementPath(issue));
}

export function isRedundantExtensionConstraintIssue(issue: ValidationIssue, extensionNoValuePaths: Set<string>): boolean {
  if (extensionNoValuePaths.size === 0) return false;
  if (issue.code !== 'profile-constraint-violation') return false;
  const details = issue.details;
  const constraintKey = details && typeof details === 'object' && !Array.isArray(details)
    ? (details as Record<string, unknown>).constraintKey
    : undefined;
  if (constraintKey !== 'ext-1') return false;
  return extensionNoValuePaths.has(normalizeRequiredElementPath(issue));
}

export function isRedundantContainedUnreferencedIssue(
  issue: ValidationIssue,
  containedInvalidPaths: Set<string>,
): boolean {
  if (containedInvalidPaths.size === 0) return false;
  if (issue.code !== 'contained-unreferenced') return false;
  return containedInvalidPaths.has(normalizeRequiredElementPath(issue));
}

export function isContainedUnreferencedInvalidIssue(issue: ValidationIssue): boolean {
  // 'invalid' still matches pass-through issues from engines that emit the
  // generic HL7 code; Records' own check now uses the specific code.
  if (issue.code !== 'invalid' && issue.code !== 'structural-contained-not-referenced') return false;
  const message = issue.message?.toLowerCase() ?? '';
  if (!message.includes('contained resource') || !message.includes('not referenced')) return false;
  return normalizeRequiredElementPath(issue).includes('contained');
}

export function isRedundantProfileDom3Issue(issue: ValidationIssue, structuralDom3ContainedKeys: Set<string>): boolean {
  if (structuralDom3ContainedKeys.size === 0) return false;
  const key = getProfileDom3ContainedIssueKey(issue);
  return Boolean(key && structuralDom3ContainedKeys.has(key));
}

export function getStructuralDom3ContainedIssueKey(issue: ValidationIssue): string | null {
  if (!isContainedUnreferencedInvalidIssue(issue)) return null;
  return getContainedUnreferencedIssueKey(issue);
}

function getProfileDom3ContainedIssueKey(issue: ValidationIssue): string | null {
  if (issue.code !== 'profile-constraint-violation' && issue.code !== 'profile-constraint-warning') return null;
  const details = issue.details;
  if (!details || typeof details !== 'object' || Array.isArray(details)) return null;
  if ((details as Record<string, unknown>).constraintKey !== 'dom-3') return null;
  return getContainedUnreferencedIssueKey(issue);
}

function getContainedUnreferencedIssueKey(issue: ValidationIssue): string | null {
  const containedId = getContainedResourceId(issue);
  if (!containedId) return null;
  return [getContainedIssueResourceScope(issue), normalizeContainedParentPath(issue), containedId.toLowerCase()].join(':');
}

function getContainedResourceId(issue: ValidationIssue): string | null {
  const details = issue.details;
  const detailContainedId = details && typeof details === 'object' && !Array.isArray(details)
    ? (details as Record<string, unknown>).containedId
    : undefined;
  if (typeof detailContainedId === 'string' && detailContainedId.trim().length > 0) {
    return detailContainedId.trim();
  }
  const containedId = issue.message?.match(/contained resource ['"]([^'"]+)['"]/i)?.[1]?.trim();
  return containedId && containedId.length > 0 ? containedId : null;
}

function getContainedIssueResourceScope(issue: ValidationIssue): string {
  const details = issue.details;
  const record = details && typeof details === 'object' && !Array.isArray(details)
    ? details as Record<string, unknown>
    : undefined;
  const resourceType = typeof issue.resourceType === 'string'
    ? issue.resourceType
    : typeof record?.resourceType === 'string' ? record.resourceType : '';
  return resourceType.trim().toLowerCase();
}

function normalizeContainedParentPath(issue: ValidationIssue): string {
  return getIssuePath(issue)
    .trim()
    .replace(/\.contained(?:\[\d+\])?(?:\..*)?$/i, '')
    .replace(/\.$/, '')
    .toLowerCase();
}

export function isRedundantBestPracticePresenceIssue(
  issue: ValidationIssue,
  cardinalityMinPaths: Set<string>,
): boolean {
  if (cardinalityMinPaths.size === 0) return false;
  if (!issue.code?.startsWith('best-practice-')) return false;
  return cardinalityMinPaths.has(normalizeRequiredElementPath(issue));
}

export function isRedundantRequiredBindingIssue(
  issue: ValidationIssue,
  cardinalityMinPaths: Set<string>,
): boolean {
  if (cardinalityMinPaths.size === 0) return false;
  if (issue.code !== 'binding-required-missing' && issue.code !== 'terminology-binding-missing') return false;
  return cardinalityMinPaths.has(normalizeRequiredElementPath(issue));
}

export function isRedundantProfileExtensionCardinalityIssue(
  issue: ValidationIssue,
  profileExtensionMinPaths: Set<string>,
): boolean {
  if (profileExtensionMinPaths.size === 0) return false;
  if (issue.code !== 'structural-cardinality-min') return false;
  return profileExtensionMinPaths.has(normalizeRequiredElementPath(issue));
}

export function isRedundantProfileSliceCardinalityIssue(
  issue: ValidationIssue,
  profileSliceMinPaths: Set<string>,
  profileSliceMinCounts?: ReadonlyMap<string, number>,
): boolean {
  if (profileSliceMinPaths.size === 0) return false;
  if (issue.code !== 'structural-cardinality-min') return false;
  const requiredPath = normalizeRequiredElementPath(issue);
  if (!profileSliceMinPaths.has(requiredPath)) return false;
  // When an element itself requires multiple occurrences (e.g. min=2 on
  // Observation.component) or multiple distinct required slices are missing,
  // the element-level minimum conveys an independent contract and is kept.
  if ((profileSliceMinCounts?.get(requiredPath) ?? 0) > 1) return false;
  if (extractExpectedCardinalityMin(issue) > 1) return false;
  return true;
}

function extractExpectedCardinalityMin(issue: ValidationIssue): number {
  const details = issue.details;
  if (details && typeof details === 'object' && !Array.isArray(details)) {
    const rawMin = (details as Record<string, unknown>).min;
    if (typeof rawMin === 'number' && Number.isFinite(rawMin)) return rawMin;
  }
  const match = issue.message?.match(/expected at least (\d+)|minimum required\s*=\s*(\d+)/i);
  const parsed = match ? Number.parseInt(match[1] ?? match[2] ?? '', 10) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : 1;
}

export function isRedundantExtensionSliceMaxIssue(
  issue: ValidationIssue,
  extensionMaxKeys: Set<string>,
): boolean {
  if (issue.code !== 'profile-slice-max-cardinality') return false;
  const key = getExtensionMaxCardinalityKey(issue);
  return Boolean(key && extensionMaxKeys.has(key));
}

export function getExtensionMaxCardinalityKey(issue: ValidationIssue): string | null {
  if (issue.code !== 'profile-extension-max-cardinality' && issue.code !== 'profile-slice-max-cardinality') return null;
  const details = issue.details;
  if (!details || typeof details !== 'object' || Array.isArray(details)) return null;
  const record = details as Record<string, unknown>;
  const rawName = issue.code === 'profile-extension-max-cardinality'
    ? record.url
    : (record.sliceName ?? record.slice);
  if (typeof rawName !== 'string' || rawName.trim().length === 0) return null;
  const normalizedName = rawName.split('/').filter(Boolean).pop()?.toLowerCase();
  if (!normalizedName) return null;
  const max = record.max;
  const found = record.found ?? record.actual;
  return [normalizeRequiredElementPath(issue), normalizedName, String(max ?? ''), String(found ?? '')].join('|');
}

export function isRedundantMustSupportBestPracticeIssue(
  issue: ValidationIssue,
  mustSupportIssuesByPath: ReadonlyMap<string, readonly ValidationIssue[]>,
): boolean {
  if (!issue.code?.startsWith('best-practice-')) return false;
  const severityRank: Record<string, number> = { info: 0, information: 0, warning: 1, error: 2, fatal: 3 };
  return mustSupportIssuesByPath.get(normalizeRequiredElementPath(issue))?.some(related =>
    (severityRank[related.severity] ?? 0) >= (severityRank[issue.severity] ?? 0)) ?? false;
}

export function isRedundantInvalidUriIssue(
  issue: ValidationIssue,
  preferredIssues: Map<string, ValidationIssue>,
): boolean {
  const key = getInvalidUriIssueKey(issue);
  if (!key) return false;
  const preferred = preferredIssues.get(key);
  return Boolean(preferred && preferred !== issue);
}

export function isRedundantTerminologyDisplayMismatchIssue(
  issue: ValidationIssue,
  preferredIssues: Map<string, ValidationIssue>,
): boolean {
  const key = getTerminologyDisplayMismatchKey(issue);
  if (!key) return false;
  const preferred = preferredIssues.get(key);
  return Boolean(preferred && preferred !== issue);
}

export function isRedundantTerminologyCodeInvalidIssue(
  issue: ValidationIssue,
  preferredIssues: Map<string, ValidationIssue>,
): boolean {
  const key = getTerminologyCodeInvalidKey(issue);
  if (!key) return false;
  const preferred = preferredIssues.get(key);
  return Boolean(preferred && preferred !== issue);
}
export * from './validation-issue-dedupe-profile-suppressions.js';

export function isRedundantNarrativeRequiredElementIssue(
  issue: ValidationIssue,
  narrativeMissingDivPaths: Set<string>,
): boolean {
  if (narrativeMissingDivPaths.size === 0) return false;
  if (issue.code !== 'structural-required-element-missing') return false;
  return narrativeMissingDivPaths.has(normalizeRequiredElementPath(issue));
}

export function isRedundantDom6Issue(
  issue: ValidationIssue,
  redundantGeneratedNarrativeAdvice: Set<ValidationIssue>,
): boolean {
  return redundantGeneratedNarrativeAdvice.has(issue);
}

const EXPRESSION = 'text.`div`.exists()';
const MESSAGE = 'A resource should have narrative for robust management';
const DOMAIN = 'http://hl7.org/fhir/StructureDefinition/DomainResource';
interface NarrativeOrigins { generated: Set<string>; canonical: Set<string> }
// Array-scoped ownership survives policy copies without changing public issues.
const origins = new WeakMap<ValidationIssue[], NarrativeOrigins>();

export function recordPatientNarrativeOrigins(
  issues: ValidationIssue[],
  selected: { generated?: ValidationIssue[]; canonical?: ValidationIssue[] },
): ValidationIssue[] {
  const known = origins.get(issues) ?? { generated: new Set<string>(), canonical: new Set<string>() };
  for (const kind of ['generated', 'canonical'] as const) {
    for (const issue of selected[kind] ?? []) {
      if (issue.code === 'dom-6' && typeof issue.id === 'string') known[kind].add(issue.id);
    }
  }
  origins.set(issues, known);
  return issues;
}

export function carryPatientNarrativeOrigins(
  sources: ValidationIssue[][],
  target: ValidationIssue[],
): ValidationIssue[] {
  const retainedIds = new Set(target.map(issue => issue.id));
  const known: NarrativeOrigins = { generated: new Set(), canonical: new Set() };
  for (const source of sources) {
    const previous = origins.get(source);
    if (!previous) continue;
    for (const kind of ['generated', 'canonical'] as const) {
      for (const id of previous[kind]) if (retainedIds.has(id)) known[kind].add(id);
    }
  }
  origins.set(target, known);
  return target;
}

export function reconcilePatientNarrativeIssues(
  issues: ValidationIssue[],
  definition: StructureDefinition | undefined,
  release?: 'R4' | 'R5' | 'R6',
): ValidationIssue[] {
  const known = origins.get(issues);
  const canReconcileBundle = definition?.type === 'Bundle' && (release === 'R4' || release === 'R5');
  if (!known || (!canReconcileBundle && !isCanonicalRootNarrative(definition, release))) return issues;
  const canonical = issues.filter(issue => known.canonical.has(issue.id ?? '')
    && isCanonicalFailure(issue));
  const reconciled = issues.filter(issue => !known.generated.has(issue.id ?? '')
    || !isGeneratedAdvice(issue)
    || !canonical.some(failure => sameOccurrenceAfterPolicy(failure, issue)));
  return carryPatientNarrativeOrigins([issues], reconciled);
}

/** Missing XHTML can replace only an advisory row recorded by its generator. */
export function redundantGeneratedPatientNarrativeAdvice(
  issues: ValidationIssue[],
): Set<ValidationIssue> {
  const redundant = new Set<ValidationIssue>();
  const known = origins.get(issues);
  if (!known) return redundant;
  const missingDiv = issues.filter(issue => issue.code === 'narrative-missing-div'
    && issue.aspect === 'structural' && issue.resourceType === 'Patient'
    && hasLiteralPatientNarrativePath(issue));
  for (const issue of issues) {
    const severity = advisorySeverity(issue.severity);
    const details = issueDetails(issue);
    if (!known.generated.has(issue.id ?? '') || known.canonical.has(issue.id ?? '')
      || !isGeneratedAdvice(issue) || !hasLiteralPatientNarrativePath(issue)
      || (severity !== 'information' && severity !== 'warning')
      || ['error', 'fatal'].includes(issue.rawSeverity ?? '')
      || ['error', 'fatal'].includes(String(details?.originalSeverity ?? ''))
      || issue.message !== MESSAGE || typeof issue.profile !== 'string' || !issue.profile
      || !missingDiv.some(missing => missing.profile === issue.profile)) continue;
    redundant.add(issue);
  }
  return redundant;
}

function hasLiteralPatientNarrativePath(issue: ValidationIssue): boolean {
  const details = issueDetails(issue);
  return issue.path === 'Patient.text'
    && ['fieldPath', 'element'].every(key => details?.[key] === undefined
      || details[key] === issue.path);
}

/** dom-6's historical code/path key erased custom expressions and profiles. */
export function patientNarrativeDedupeKey(issue: ValidationIssue, path: string): string {
  return JSON.stringify([
    issue.code, path, advisorySeverity(issue.severity), issue.resourceType, issue.profile,
    issue.aspect, issue.ruleId, narrativeIdentityDetails(issue), issue.message,
    issue.rawSeverity, issue.definitionProfile, issue.schemaVersion,
  ]);
}

function narrativeIdentityDetails(issue: ValidationIssue): ValidationIssue['details'] {
  const details = issueDetails(issue);
  if (!isIndexedBundleEntryResourcePath(issue.path ?? '') || issue.ruleId !== 'dom-6'
    || details?.constraintKey !== 'dom-6' || typeof details.expression !== 'string'
    || typeof details.source !== 'string') return issue.details;

  // The parent snapshot walk and recursive entry validation report the same
  // constraint with different navigation and execution receipts. The indexed
  // occurrence path scopes identity; retain the rule's semantic details.
  const navigation = new Set(['fieldPath', 'bundlePath', 'relativePath', 'resourceLabel',
    'bundleUnit', 'entryIndex', 'embeddedResourceType', 'embeddedResourceId']);
  return Object.fromEntries(Object.entries(details).filter(([key, value]) => {
    if (navigation.has(key)) return false;
    if (key !== 'causalEvidence') return true;
    return !value || typeof value !== 'object' || Array.isArray(value)
      || Reflect.get(value, 'version') !== 1 || Reflect.get(value, 'dependency') !== undefined;
  }).sort(([left], [right]) => left.localeCompare(right)));
}

function isCanonicalRootNarrative(
  definition: StructureDefinition | undefined,
  release: 'R4' | 'R5' | 'R6' | undefined,
): boolean {
  if (!definition || !['Patient', 'DomainResource'].includes(definition.type)) return false;
  const version = definition.fhirVersion;
  if (typeof version !== 'string' || !/^[45]\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) return false;
  if ((release !== 'R4' && release !== 'R5')
    || (release === 'R4' && !version.startsWith('4.'))
    || (release === 'R5' && !version.startsWith('5.'))) return false;
  const roots = definition.snapshot?.element.filter(element => element.path === definition.type) ?? [];
  if (roots.length !== 1) return false;
  const constraints = roots[0].constraint?.filter(constraint => constraint.key === 'dom-6') ?? [];
  if (constraints.length !== 1) return false;
  const constraint = constraints[0];
  return constraint.expression === EXPRESSION && constraint.human === MESSAGE
    && constraint.severity === 'warning'
    && (constraint.source === DOMAIN
      || (constraint.source === undefined && definition.url === DOMAIN));
}

const BUNDLE_ENTRY_NARRATIVE_PATH_RE = /^Bundle\.entry\[\d+\]\.resource(?:\/\*[^*]*\*\/)?\.text$/;

function isPatientNarrativePath(path: string | undefined): boolean {
  return path === 'Patient.text'
    || (typeof path === 'string' && BUNDLE_ENTRY_NARRATIVE_PATH_RE.test(path));
}

function isCanonicalFailure(issue: ValidationIssue): boolean {
  const details = issueDetails(issue);
  return issue.code === 'dom-6' && issue.ruleId === 'dom-6'
    && issue.resourceType === 'Patient' && isPatientNarrativePath(issue.path)
    && details?.constraintKey === 'dom-6' && details.expression === EXPRESSION
    && details.originalSeverity === 'warning' && details.escalated !== true
    && ['source', 'sourceProfile', 'constraintSource', 'definedIn', 'sourceCanonical']
      .every(key => details[key] === undefined || details[key] === DOMAIN);
}

function isGeneratedAdvice(issue: ValidationIssue): boolean {
  const details = issueDetails(issue);
  return issue.code === 'dom-6' && issue.resourceType === 'Patient'
    && isPatientNarrativePath(issue.path) && issue.ruleId === undefined
    && details?.bestPractice === true && details.constraintKey === undefined
    && details.expression === undefined
    && issue.tags?.includes('best-practice') === true && issue.tags.includes('narrative');
}

function sameOccurrenceAfterPolicy(canonical: ValidationIssue, generated: ValidationIssue): boolean {
  const severity = advisorySeverity(canonical.severity);
  return (severity === 'information' || severity === 'warning')
    && severity === advisorySeverity(generated.severity)
    && typeof canonical.profile === 'string' && canonical.profile.length > 0
    && canonical.profile === generated.profile && canonical.message === generated.message
    && canonical.path === generated.path && canonical.resourceType === generated.resourceType;
}

function advisorySeverity(severity: ValidationIssue['severity']): ValidationIssue['severity'] {
  return severity === 'info' ? 'information' : severity;
}

function issueDetails(issue: ValidationIssue): Record<string, unknown> | undefined {
  return issue.details !== null && typeof issue.details === 'object' && !Array.isArray(issue.details)
    ? issue.details as Record<string, unknown>
    : undefined;
}

export interface DedupeContext {
  specificBundleInvariantKeys: Set<string>;
  bundleInvariantPresencePaths: Set<string>;
  specificConstraintKeys: Set<string>;
  invariantSpecificConstraintKeys: Set<string>;
  cardinalityMinPaths: Set<string>;
  patternMismatchPaths: Set<string>;
  profileExtensionMinPaths: Set<string>;
  profileSliceMinPaths: Set<string>;
  profileSliceMinCounts: Map<string, number>;
  profileExtensionMaxKeys: Set<string>;
  mustSupportIssuesByPath: Map<string, ValidationIssue[]>;
  ref1InvariantPaths: Set<string>;
  invalidUriPaths: Set<string>;
  invalidTerminologySystemPaths: Set<string>;
  redundantLocalCodeSystemUnverified: Set<ValidationIssue>;
  invalidQuestionnaireCanonicalReferences: Set<string>;
  invalidProfileCanonicalValues: Set<string>;
  containedInvalidPaths: Set<string>;
  requiredBindingViolationPaths: Set<string>;
  terminologyRequiredBindingKeys: Set<string>;
  extensionNoValuePaths: Set<string>;
  narrativeMissingDivPaths: Set<string>;
  redundantGeneratedNarrativeAdvice: Set<ValidationIssue>;
  structuralDom3ContainedKeys: Set<string>;
  structuralInvalidReferenceValues: Set<string>;
  structuralReferenceTargetValues: Set<string>;
  bundleRequestMissingUrlPaths: Set<string>;
  bundleCrossEntryReferenceKeys: Set<string>;
  terminologyMissingSystemPaths: Set<string>;
  terminologyWarningMissingSystemPaths: Set<string>;
  terminologyMissingCodePaths: Set<string>;
  specificRequiredElementPaths: Set<string>;
  structuralDateTimeMissingTimezonePaths: Set<string>;
  specificCanonicalInvalidPaths: Set<string>;
  specificNameInvariantRulesByPath: Map<string, Set<string>>;
  questionnaireQue1Paths: Set<string>;
  questionnaireAnswerOptionDisallowedPaths: Set<string>;
  sliceSpecificMustSupportPaths: Set<string>;
  extensionNotFoundKeys: Set<string>;
  preferredInvalidUriIssues: Map<string, ValidationIssue>;
  preferredDisplayMismatchIssues: Map<string, ValidationIssue>;
  preferredTerminologyCodeInvalidIssues: Map<string, ValidationIssue>;
}

export function collectDedupeContext(issues: ValidationIssue[]): DedupeContext {
  const context = createDedupeContext(issues);
  for (const issue of issues) {
    indexPreferredIssues(context, issue);
    indexConstraintsAndCardinality(context, issue);
    indexCanonicalAndContentIssues(context, issue);
    indexReferenceAndProfileIssues(context, issue);
  }
  context.redundantLocalCodeSystemUnverified = redundantLocalCodeSystemUnverifiedIssues(
    issues, context.invalidUriPaths, context.invalidTerminologySystemPaths,
  );
  return context;
}

function createDedupeContext(issues: ValidationIssue[]): DedupeContext {
  return {
    specificBundleInvariantKeys: new Set(),
    bundleInvariantPresencePaths: new Set(),
    specificConstraintKeys: new Set(),
    invariantSpecificConstraintKeys: new Set(),
    cardinalityMinPaths: new Set(),
    patternMismatchPaths: new Set(),
    profileExtensionMinPaths: new Set(),
    profileSliceMinPaths: new Set(),
    profileSliceMinCounts: new Map(),
    profileExtensionMaxKeys: new Set(),
    mustSupportIssuesByPath: new Map(),
    ref1InvariantPaths: new Set(),
    invalidUriPaths: new Set(),
    invalidTerminologySystemPaths: new Set(),
    redundantLocalCodeSystemUnverified: new Set(),
    invalidQuestionnaireCanonicalReferences: new Set(),
    invalidProfileCanonicalValues: new Set(),
    containedInvalidPaths: new Set(),
    requiredBindingViolationPaths: new Set(),
    terminologyRequiredBindingKeys: new Set(),
    extensionNoValuePaths: new Set(),
    narrativeMissingDivPaths: new Set(),
    redundantGeneratedNarrativeAdvice: redundantGeneratedPatientNarrativeAdvice(issues),
    structuralDom3ContainedKeys: new Set(),
    structuralInvalidReferenceValues: new Set(),
    structuralReferenceTargetValues: new Set(),
    bundleRequestMissingUrlPaths: new Set(),
    bundleCrossEntryReferenceKeys: new Set(),
    terminologyMissingSystemPaths: new Set(),
    terminologyWarningMissingSystemPaths: new Set(),
    terminologyMissingCodePaths: new Set(),
    specificRequiredElementPaths: new Set(),
    structuralDateTimeMissingTimezonePaths: new Set(),
    specificCanonicalInvalidPaths: new Set(),
    specificNameInvariantRulesByPath: new Map(),
    questionnaireQue1Paths: new Set(),
    questionnaireAnswerOptionDisallowedPaths: new Set(),
    sliceSpecificMustSupportPaths: new Set(),
    extensionNotFoundKeys: new Set(),
    preferredInvalidUriIssues: new Map(),
    preferredDisplayMismatchIssues: new Map(),
    preferredTerminologyCodeInvalidIssues: new Map(),
  };
}

function indexPreferredIssues(context: DedupeContext, issue: ValidationIssue): void {
  updatePreferredIssue(
    context.preferredTerminologyCodeInvalidIssues,
    getTerminologyCodeInvalidKey(issue),
    issue,
    compareTerminologyCodeInvalidSpecificity,
  );
  updatePreferredIssue(
    context.preferredDisplayMismatchIssues,
    getTerminologyDisplayMismatchKey(issue),
    issue,
    compareDisplayMismatchSpecificity,
  );
  updatePreferredIssue(
    context.preferredInvalidUriIssues,
    getInvalidUriIssueKey(issue),
    issue,
    compareInvalidUriSpecificity,
  );
}

function updatePreferredIssue(
  preferredIssues: Map<string, ValidationIssue>,
  key: string | null,
  issue: ValidationIssue,
  compareSpecificity: (left: ValidationIssue, right: ValidationIssue) => number,
): void {
  if (!key) return;
  const existing = preferredIssues.get(key);
  if (!existing || compareSpecificity(issue, existing) > 0) {
    preferredIssues.set(key, issue);
  }
}

function indexConstraintsAndCardinality(context: DedupeContext, issue: ValidationIssue): void {
  if (issue.code === 'bdl-9-violation' || issue.code === 'bdl-10-violation') {
    context.specificBundleInvariantKeys.add(issue.code === 'bdl-9-violation' ? 'bdl-9' : 'bdl-10');
    context.bundleInvariantPresencePaths.add(normalizeRequiredElementPath(issue));
  }
  if (isBundleDuplicateFullUrlIssue(issue)) {
    context.specificBundleInvariantKeys.add('bdl-7');
  }

  const constraintKey = getSpecificConstraintKey(issue);
  if (constraintKey) {
    for (const key of getConstraintDedupeKeys(issue, constraintKey)) {
      context.specificConstraintKeys.add(key);
      if (isInvariantSpecificConstraintIssue(issue)) {
        context.invariantSpecificConstraintKeys.add(key);
      }
    }
  }

  const requiredPath = normalizeRequiredElementPath(issue);
  if (issue.code === 'structural-cardinality-min') context.cardinalityMinPaths.add(requiredPath);
  if (issue.code === 'profile-pattern-mismatch') {
    context.patternMismatchPaths.add(normalizeIssuePathForDedupe(issue));
  }
  if (issue.code === 'profile-extension-min-cardinality') context.profileExtensionMinPaths.add(requiredPath);
  if (issue.code === 'profile-slice-min-cardinality') {
    context.profileSliceMinPaths.add(requiredPath);
    context.profileSliceMinCounts.set(requiredPath, (context.profileSliceMinCounts.get(requiredPath) ?? 0) + 1);
  }
  if (issue.code === 'profile-mustsupport-missing') {
    const related = context.mustSupportIssuesByPath.get(requiredPath) ?? [];
    related.push(issue);
    context.mustSupportIssuesByPath.set(requiredPath, related);
  }
  if (issue.code === 'ref-1-violation') context.ref1InvariantPaths.add(requiredPath);

  const extensionMaxKey = getExtensionMaxCardinalityKey(issue);
  if (issue.code === 'profile-extension-max-cardinality' && extensionMaxKey) {
    context.profileExtensionMaxKeys.add(extensionMaxKey);
  }
}

function indexCanonicalAndContentIssues(context: DedupeContext, issue: ValidationIssue): void {
  const requiredPath = normalizeRequiredElementPath(issue);
  if (issue.code === 'structural-invalid-uri') {
    context.invalidUriPaths.add(requiredPath);
    const profileCanonical = getInvalidProfileCanonicalValue(issue);
    if (profileCanonical) context.invalidProfileCanonicalValues.add(profileCanonical);
    const questionnaireKey = getInvalidQuestionnaireCanonicalReferenceKey(issue);
    if (questionnaireKey) context.invalidQuestionnaireCanonicalReferences.add(questionnaireKey);
  }
  if (issue.code === 'tx-codesystem-url-not-absolute') {
    context.specificCanonicalInvalidPaths.add(requiredPath);
  }
  if (isTerminologySystemInvalidIssue(issue)) {
    context.invalidTerminologySystemPaths.add(requiredPath);
  }
  if (isContainedUnreferencedInvalidIssue(issue)) {
    context.containedInvalidPaths.add(requiredPath);
  }
  if (issue.code === 'profile-required-binding-violation') {
    context.requiredBindingViolationPaths.add(requiredPath);
  }
  if (
    issue.code === 'terminology-binding-required' ||
    issue.code === 'terminology-binding-required-code'
  ) {
    const key = getRequiredBindingViolationKey(issue);
    if (key) context.terminologyRequiredBindingKeys.add(key);
  }
  if (issue.code === 'profile-extension-no-value') {
    context.extensionNoValuePaths.add(requiredPath);
  }
  if (issue.code === 'narrative-missing-div') {
    context.narrativeMissingDivPaths.add(normalizeNarrativeMissingDivPath(issue));
  }
  const dom3Key = getStructuralDom3ContainedIssueKey(issue);
  if (dom3Key) context.structuralDom3ContainedKeys.add(dom3Key);
}

function indexReferenceAndProfileIssues(context: DedupeContext, issue: ValidationIssue): void {
  if (issue.code === 'reference-invalid-format') {
    const reference = getIssueReferenceValue(issue);
    if (reference) context.structuralInvalidReferenceValues.add(reference);
  }
  if (issue.code === 'reference-target-type-invalid') {
    const reference = getIssueReferenceValue(issue);
    if (reference) context.structuralReferenceTargetValues.add(reference);
  }
  if (issue.code === 'reference-bundle-request-missing-url') {
    context.bundleRequestMissingUrlPaths.add(normalizeBundleRequestPath(issue));
  }
  if (issue.code === 'bundle-cross-entry-reference-missing') {
    const key = getBundleReferenceIssueKey(issue);
    if (key) context.bundleCrossEntryReferenceKeys.add(key);
  }
  if (issue.aspect === 'terminology' && issue.code === 'terminology-coding-missing-system') {
    const path = normalizeIssuePathForDedupe(issue);
    context.terminologyMissingSystemPaths.add(path);
    if (issue.severity === 'warning' || issue.severity === 'error') {
      context.terminologyWarningMissingSystemPaths.add(path);
    }
  }
  if (issue.code === 'terminology-coding-missing-code') {
    context.terminologyMissingCodePaths.add(normalizeRequiredElementPath(issue));
  }
  if (isSpecificRequiredElementMissingIssue(issue)) {
    const path = normalizeRequiredElementPath(issue);
    context.specificRequiredElementPaths.add(path);
    context.cardinalityMinPaths.add(path);
  }
  if (isStructuralDateTimeMissingTimezoneIssue(issue)) {
    context.structuralDateTimeMissingTimezonePaths.add(normalizeIssuePathForDedupe(issue));
  }
  if (isSpecificNameInvariantIssue(issue)) {
    const path = normalizeRequiredElementPath(issue);
    const rules = context.specificNameInvariantRulesByPath.get(path) ?? new Set<string>();
    rules.add(getEffectiveRuleId(issue) ?? '');
    context.specificNameInvariantRulesByPath.set(path, rules);
  }
  if (issue.code === 'questionnaire-invariant-que-1') {
    context.questionnaireQue1Paths.add(normalizeRequiredElementPath(issue));
  }
  const answerOptionPath = getQuestionnaireAnswerOptionDisallowedPath(issue);
  if (answerOptionPath) context.questionnaireAnswerOptionDisallowedPaths.add(answerOptionPath);
  if (isSliceSpecificMustSupportIssue(issue)) {
    context.sliceSpecificMustSupportPaths.add(getScopedMustSupportPath(issue));
  }
  const extensionNotFoundKey = getExtensionNotFoundKey(issue);
  if (extensionNotFoundKey) {
    context.extensionNotFoundKeys.add(extensionNotFoundKey);
  }
}
