import type { ValidationIssue } from '@records-fhir/validation-types';
import { getEffectiveRuleId, getIssuePath, isRedundantBundleInvariantIssue, isRedundantBundleInvariantPresenceIssue, isRedundantGenericConstraintIssue, isRedundantMetadataMissingTimezoneIssue, isRedundantMetadataProfileInvalidUrlIssue, isRedundantNameInvariantIssue, isRedundantParentPatternMismatchIssue, isRedundantProfileNotResolvedWarning, isRedundantProfileSpecificConstraintIssue, isRedundantQuestionnaireQue1bIssue, isRedundantRequiredElementIssue, isRedundantUndeterminedExtensionIssue, normalizeIssuePathForDedupe, normalizeRequiredElementPath } from './validation-issue-dedupe-profile-suppressions.js';
import { carryPatientNarrativeOrigins, collectDedupeContext, isRedundantBestPracticePresenceIssue, isRedundantBundleReferenceIssue, isRedundantBundleRequestRequiredElementIssue, isRedundantCardinalityMinIssue, isRedundantContainedUnreferencedIssue, isRedundantDom6Issue, isRedundantExtensionConstraintIssue, isRedundantExtensionSliceMaxIssue, isRedundantGenericInvalidReferenceIssue, isRedundantGenericMustSupportIssue, isRedundantInfoMissingSystemIssue, isRedundantInvalidUriIssue, isRedundantMetadataTagCodeWithoutSystemIssue, isRedundantMustSupportBestPracticeIssue, isRedundantNarrativeRequiredElementIssue, isRedundantPresenceInvariantIssue, isRedundantProfileDom3Issue, isRedundantProfileExtensionCardinalityIssue, isRedundantProfileMissingSystemIssue, isRedundantProfileRequiredBindingIssue, isRedundantProfileSliceCardinalityIssue, isRedundantQuestionnaireAnswerOptionValueCardinalityIssue, isRedundantQuestionnaireReferenceWarning, isRedundantReferenceFormatIssue, isRedundantReferenceTypeMismatchIssue, isRedundantRequiredBindingIssue, isRedundantTerminologyCodeInvalidIssue, isRedundantTerminologyDisplayMismatchIssue, isRedundantTerminologyNotFoundIssue, isRedundantUnresolvedInvalidReferenceIssue, patientNarrativeDedupeKey, type DedupeContext } from './validation-issue-dedupe-rule-predicates.js';
import { hasBundleEntryResourceIdentity, isIndexedBundleEntryResourcePath } from './validation-issue-dedupe-terminology-utils.js';

export interface DedupeSuppressionRule {
  readonly id: string;
  suppress(issue: ValidationIssue): boolean;
}

export function createDedupeSuppressionRules(context: DedupeContext): DedupeSuppressionRule[] {
  return [
    ...createConstraintRules(context),
    ...createCanonicalAndContentRules(context),
    ...createReferenceAndPreferenceRules(context),
  ];
}

export function getSuppressionRuleId(
  issue: ValidationIssue,
  rules: DedupeSuppressionRule[],
): string | null {
  for (const rule of rules) {
    if (rule.suppress(issue)) return rule.id;
  }
  return null;
}

function createConstraintRules(context: DedupeContext): DedupeSuppressionRule[] {
  return [
    rule('bundle-invariant-specific', issue =>
      isRedundantBundleInvariantIssue(issue, context.specificBundleInvariantKeys)),
    rule('bundle-invariant-presence', issue =>
      isRedundantBundleInvariantPresenceIssue(issue, context.bundleInvariantPresencePaths)),
    rule('constraint-specific-over-generic', issue =>
      isRedundantGenericConstraintIssue(issue, context.specificConstraintKeys)),
    rule('profile-specific-over-invariant-specific', issue =>
      isRedundantProfileSpecificConstraintIssue(issue, context.invariantSpecificConstraintKeys)),
    rule('specific-required-over-cardinality-min', issue =>
      isRedundantCardinalityMinIssue(issue, context.specificRequiredElementPaths)),
    rule('cardinality-min-over-required', issue =>
      isRedundantRequiredElementIssue(issue, context.cardinalityMinPaths)),
    rule('profile-extension-min-over-required', issue =>
      isRedundantRequiredElementIssue(issue, context.profileExtensionMinPaths)),
    rule('profile-slice-min-over-required', issue =>
      isRedundantRequiredElementIssue(issue, context.profileSliceMinPaths)),
    rule('cardinality-min-over-best-practice-presence', issue =>
      isRedundantBestPracticePresenceIssue(issue, context.cardinalityMinPaths)),
    rule('cardinality-min-over-required-binding', issue =>
      isRedundantRequiredBindingIssue(issue, context.cardinalityMinPaths)),
    rule('profile-extension-min-over-structural-cardinality', issue =>
      isRedundantProfileExtensionCardinalityIssue(issue, context.profileExtensionMinPaths)),
    rule('profile-slice-min-over-structural-cardinality', issue =>
      isRedundantProfileSliceCardinalityIssue(issue, context.profileSliceMinPaths, context.profileSliceMinCounts)),
    rule('extension-max-over-slice-max', issue =>
      isRedundantExtensionSliceMaxIssue(issue, context.profileExtensionMaxKeys)),
    rule('mustsupport-over-best-practice-presence', issue =>
      isRedundantMustSupportBestPracticeIssue(issue, context.mustSupportIssuesByPath)),
    rule('specific-pattern-mismatch-over-parent', issue =>
      isRedundantParentPatternMismatchIssue(issue, context.patternMismatchPaths)),
  ];
}

function createCanonicalAndContentRules(context: DedupeContext): DedupeSuppressionRule[] {
  return [
    rule('unresolved-system-over-local-unverified', issue =>
      context.redundantLocalCodeSystemUnverified.has(issue)),
    rule('ref1-over-reference-format', issue =>
      isRedundantReferenceFormatIssue(issue, context.ref1InvariantPaths)),
    rule('invalid-system-over-terminology-not-found', issue =>
      isRedundantTerminologyNotFoundIssue(
        issue,
        context.invalidUriPaths,
        context.invalidTerminologySystemPaths,
      )),
    rule('specific-canonical-over-structural-uri', issue =>
      issue.code === 'structural-invalid-uri' &&
      context.specificCanonicalInvalidPaths.has(normalizeRequiredElementPath(issue))),
    rule('invalid-questionnaire-canonical-over-reference-warning', issue =>
      isRedundantQuestionnaireReferenceWarning(
        issue,
        context.invalidQuestionnaireCanonicalReferences,
      )),
    rule('invalid-profile-canonical-over-profile-unresolved', issue =>
      isRedundantProfileNotResolvedWarning(issue, context.invalidProfileCanonicalValues)),
    rule('invalid-profile-canonical-over-metadata-profile-url', issue =>
      isRedundantMetadataProfileInvalidUrlIssue(issue, context.invalidProfileCanonicalValues)),
    rule('contained-invalid-over-unreferenced', issue =>
      isRedundantContainedUnreferencedIssue(issue, context.containedInvalidPaths)),
    rule('required-binding-over-presence-invariant', issue =>
      isRedundantPresenceInvariantIssue(issue, context.requiredBindingViolationPaths)),
    rule('specific-terminology-binding-over-profile-binding', issue =>
      isRedundantProfileRequiredBindingIssue(issue, context.terminologyRequiredBindingKeys)),
    rule('extension-no-value-over-ext1', issue =>
      isRedundantExtensionConstraintIssue(issue, context.extensionNoValuePaths)),
    rule('narrative-div-over-required', issue =>
      isRedundantNarrativeRequiredElementIssue(issue, context.narrativeMissingDivPaths)),
    rule('narrative-text-over-dom6', issue =>
      isRedundantDom6Issue(issue, context.redundantGeneratedNarrativeAdvice)),
    rule('contained-invalid-over-profile-dom3', issue =>
      isRedundantProfileDom3Issue(issue, context.structuralDom3ContainedKeys)),
  ];
}

function createReferenceAndPreferenceRules(context: DedupeContext): DedupeSuppressionRule[] {
  return [
    rule('structural-invalid-reference-over-generic', issue =>
      isRedundantGenericInvalidReferenceIssue(issue, context.structuralInvalidReferenceValues)),
    rule('structural-invalid-reference-over-unresolved', issue =>
      isRedundantUnresolvedInvalidReferenceIssue(issue, context.structuralInvalidReferenceValues)),
    rule('structural-reference-target-over-type-mismatch', issue =>
      isRedundantReferenceTypeMismatchIssue(issue, context.structuralReferenceTargetValues)),
    rule('bundle-request-url-over-required', issue =>
      isRedundantBundleRequestRequiredElementIssue(issue, context.bundleRequestMissingUrlPaths)),
    rule('bundle-cross-entry-over-unresolved', issue =>
      isRedundantBundleReferenceIssue(issue, context.bundleCrossEntryReferenceKeys)),
    rule('terminology-missing-system-over-profile-copy', issue =>
      isRedundantProfileMissingSystemIssue(issue, context.terminologyMissingSystemPaths)),
    rule('terminology-missing-system-warning-over-info', issue =>
      isRedundantInfoMissingSystemIssue(issue, context.terminologyWarningMissingSystemPaths)),
    rule('terminology-missing-code-over-sd-pattern-copy', issue => {
      if (issue.code !== 'sd-pattern-coding-missing-code') return false;
      const normalized = normalizeRequiredElementPath(issue);
      return normalized.endsWith('.code')
        && context.terminologyMissingCodePaths.has(normalized.slice(0, -'.code'.length));
    }),
    rule('terminology-missing-system-over-metadata-tag', issue =>
      isRedundantMetadataTagCodeWithoutSystemIssue(issue, context.terminologyMissingSystemPaths)),
    rule('specific-invalid-uri-preferred', issue =>
      isRedundantInvalidUriIssue(issue, context.preferredInvalidUriIssues)),
    rule('specific-display-mismatch-preferred', issue =>
      isRedundantTerminologyDisplayMismatchIssue(issue, context.preferredDisplayMismatchIssues)),
    rule('specific-terminology-code-invalid-preferred', issue =>
      isRedundantTerminologyCodeInvalidIssue(
        issue,
        context.preferredTerminologyCodeInvalidIssues,
      )),
    rule('structural-timezone-over-metadata-timezone', issue =>
      isRedundantMetadataMissingTimezoneIssue(
        issue,
        context.structuralDateTimeMissingTimezonePaths,
      )),
    rule('extension-not-found-over-undetermined', issue =>
      isRedundantUndeterminedExtensionIssue(issue, context.extensionNotFoundKeys)),
    rule('specific-name-invariant-over-generic', issue =>
      isRedundantNameInvariantIssue(issue, context.specificNameInvariantRulesByPath)),
    rule('que1-over-que1b', issue =>
      isRedundantQuestionnaireQue1bIssue(issue, context.questionnaireQue1Paths)),
    rule('answer-option-value-over-cardinality', issue =>
      isRedundantQuestionnaireAnswerOptionValueCardinalityIssue(
        issue,
        context.questionnaireAnswerOptionDisallowedPaths,
      )),
    rule('slice-specific-mustsupport-over-generic', issue =>
      isRedundantGenericMustSupportIssue(issue, context.sliceSpecificMustSupportPaths)),
  ];
}

function rule(
  id: string,
  suppress: (issue: ValidationIssue) => boolean,
): DedupeSuppressionRule {
  return { id, suppress };
}

export const INDEXED_EXTENSION_SELECTOR_RE = /(?:^|\.)(?:extension|modifierExtension)\[\d+\]/;
export const URL_EXTENSION_SELECTOR_RE = /(?:^|\.)(?:extension|modifierExtension)\[url=(?:'[^']*'|"[^"]*")\]/;
const ANY_EXTENSION_SELECTOR_RE = /((?:^|\.)(?:extension|modifierExtension))\[(?:\d+|url=(?:'[^']*'|"[^"]*"))\]/g;

export function hasExtensionSelectorPath(path: string): boolean {
  return INDEXED_EXTENSION_SELECTOR_RE.test(path) || URL_EXTENSION_SELECTOR_RE.test(path);
}

export function normalizeDeclaredExtensionPath(path: string): string {
  return path.replace(ANY_EXTENSION_SELECTOR_RE, '$1');
}

export function isCrossSelectorExtensionMatch(existingPath: string, incomingPath: string): boolean {
  return (INDEXED_EXTENSION_SELECTOR_RE.test(existingPath) && URL_EXTENSION_SELECTOR_RE.test(incomingPath))
    || (URL_EXTENSION_SELECTOR_RE.test(existingPath) && INDEXED_EXTENSION_SELECTOR_RE.test(incomingPath));
}

export function preferCrossSelectorExtensionIssue(
  candidate: ValidationIssue,
  existing: ValidationIssue,
  preferRebasedBundleEntryIssue: (candidate: ValidationIssue, existing: ValidationIssue) => boolean,
): boolean {
  if (preferRebasedBundleEntryIssue(candidate, existing)) return true;
  if (hasBundleEntryResourceIdentity(existing.path ?? '') && !hasBundleEntryResourceIdentity(candidate.path ?? '')) {
    return false;
  }
  return URL_EXTENSION_SELECTOR_RE.test(candidate.path ?? '') && INDEXED_EXTENSION_SELECTOR_RE.test(existing.path ?? '');
}

const SEVERITY_RANK: Record<string, number> = { information: 0, info: 0, warning: 1, error: 2, fatal: 3 };

/** Profile-independent findings can recur at different severities across declared profile passes. */
export function mergeDeclaredProfileIssues(existing: ValidationIssue[], incoming: ValidationIssue[]): void {
  const identity = (issue: ValidationIssue) => issue.code === 'dom-6'
    ? patientNarrativeDedupeKey(issue, issue.path ?? '')
    : [issue.aspect, issue.code, issue.path, issue.message].join('\u0000');
  const extensionIdentity = (issue: ValidationIssue) => [
    issue.aspect,
    issue.code,
    normalizeDeclaredExtensionPath(issue.path ?? ''),
    issue.message,
  ].join('\u0000');
  const positions = new Map(existing.map((issue, index) => [identity(issue), index]));
  const extensionPositions = new Map<string, number[]>();
  for (let index = 0; index < existing.length; index++) {
    const path = existing[index].path ?? '';
    if (!INDEXED_EXTENSION_SELECTOR_RE.test(path) && !URL_EXTENSION_SELECTOR_RE.test(path)) continue;
    const key = extensionIdentity(existing[index]);
    const list = extensionPositions.get(key);
    if (list) list.push(index);
    else extensionPositions.set(key, [index]);
  }
  for (const issue of incoming) {
    const key = identity(issue);
    let position = positions.get(key);
    let matchedByExtensionSelector = false;
    if (position === undefined && issue.code !== 'dom-6') {
      const incomingPath = issue.path ?? '';
      const candidates = extensionPositions.get(extensionIdentity(issue));
      if (candidates) {
        position = candidates.find(index => isCrossSelectorExtensionMatch(existing[index].path ?? '', incomingPath));
        matchedByExtensionSelector = position !== undefined;
      }
    }
    if (position === undefined) {
      const nextIndex = existing.length;
      positions.set(key, nextIndex);
      const path = issue.path ?? '';
      if (INDEXED_EXTENSION_SELECTOR_RE.test(path) || URL_EXTENSION_SELECTOR_RE.test(path)) {
        const extKey = extensionIdentity(issue);
        const list = extensionPositions.get(extKey);
        if (list) list.push(nextIndex);
        else extensionPositions.set(extKey, [nextIndex]);
      }
      existing.push(issue);
    } else {
      const current = existing[position];
      const incomingRank = SEVERITY_RANK[issue.severity] ?? 0;
      const currentRank = SEVERITY_RANK[current.severity] ?? 0;
      const preferIndexedPath = matchedByExtensionSelector
        && URL_EXTENSION_SELECTOR_RE.test(current.path ?? '')
        && INDEXED_EXTENSION_SELECTOR_RE.test(issue.path ?? '');
      if (incomingRank > currentRank || (incomingRank === currentRank && preferIndexedPath)) {
        existing[position] = issue;
        positions.set(key, position);
      }
    }
  }
}

/**
 * Dedupe issues by (code, path, severity, rule). Prevents reporting the same
 * constraint violation (e.g. dom-6) multiple times when several validators
 * independently re-check the same rule, while preserving distinct slice
 * cardinality failures that legitimately share one base path.
 */
export function dedupeIssues(issues: ValidationIssue[]): ValidationIssue[] {
  return dedupeIssuesWithTrace(issues).issues;
}

/**
 * Remove only logically identical diagnostics without applying cross-code
 * suppression. This is used when independently validated child resources are
 * appended after the parent's semantic suppression pass: re-running semantic
 * suppression over the combined list can create cycles where two legitimate
 * representations suppress each other.
 */
export function dedupeExactIssues(issues: ValidationIssue[]): ValidationIssue[] {
  const positions = new Map<string, number>();
  const extensionPositions = new Map<string, number[]>();
  const out: ValidationIssue[] = [];
  for (const issue of issues) {
    const ruleKey = getIssueRuleKey(issue);
    const key = getSemanticDedupeKey(issue, ruleKey);
    const existingPosition = positions.get(key);
    if (existingPosition !== undefined) {
      if (preferRebasedBundleEntryIssue(issue, out[existingPosition])) {
        out[existingPosition] = issue;
      }
      continue;
    }
    const rawPath = issue.path ?? '';
    if (hasExtensionSelectorPath(rawPath)) {
      const extKey = getSemanticDedupeKey(
        { ...issue, path: normalizeDeclaredExtensionPath(rawPath) },
        ruleKey,
      );
      const candidates = extensionPositions.get(extKey);
      const crossMatch = candidates?.find(index =>
        out[index].message === issue.message
        && isCrossSelectorExtensionMatch(out[index].path ?? '', rawPath));
      if (crossMatch !== undefined) {
        if (preferCrossSelectorExtensionIssue(issue, out[crossMatch], preferRebasedBundleEntryIssue)) {
          out[crossMatch] = issue;
          positions.set(key, crossMatch);
        }
        continue;
      }
      const nextIndex = out.length;
      if (candidates) candidates.push(nextIndex);
      else extensionPositions.set(extKey, [nextIndex]);
    }
    positions.set(key, out.length);
    out.push(issue);
  }
  return out;
}

function preferRebasedBundleEntryIssue(
  candidate: ValidationIssue,
  existing: ValidationIssue,
): boolean {
  return hasBundleEntryResourceIdentity(candidate.path ?? '')
    && !hasBundleEntryResourceIdentity(existing.path ?? '');
}

/**
 * Final resource-tree cleanup after recursively validated contained resources
 * have been appended. Keep this deliberately narrower than the normal
 * semantic suppression pass: only exact copies and the known parent/child
 * canonical-URI duplicate are removed.
 */
export function dedupeResourceTreeIssues(issues: ValidationIssue[]): ValidationIssue[] {
  const seen = new Set<string>();
  const exact = issues.filter(issue => {
    const key = issue.code === 'dom-6' ? patientNarrativeDedupeKey(issue, normalizeResourceTreePath(issue)) : [
      issue.code,
      normalizeResourceTreePath(issue),
      issue.severity,
      getResourceTreeRuleKey(issue),
      issue.message,
    ].join(':');
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const specificCanonicalPaths = new Set(
    exact
      .filter(issue => issue.code === 'tx-codesystem-url-not-absolute')
      .map(normalizeResourceTreePath),
  );
  return carryPatientNarrativeOrigins([issues], exact.filter(issue =>
    issue.code !== 'structural-invalid-uri' ||
    !specificCanonicalPaths.has(normalizeResourceTreePath(issue))
  ));
}

export interface DedupeSuppressionTrace {
  readonly ruleId: string;
  readonly issue: ValidationIssue;
}

export interface DedupeIssuesResult {
  readonly issues: ValidationIssue[];
  readonly suppressions: DedupeSuppressionTrace[];
}

export function dedupeIssuesWithTrace(issues: ValidationIssue[]): DedupeIssuesResult {
  const semanticResult = suppressSemanticIssuesWithTrace(issues);
  return {
    issues: dedupeExactIssues(semanticResult.issues),
    suppressions: semanticResult.suppressions,
  };
}

/**
 * Apply only cross-issue semantic suppression. Exact/logical identity remains
 * the responsibility of callers such as the persistence layer.
 */
export function suppressSemanticIssuesWithTrace(issues: ValidationIssue[]): DedupeIssuesResult {
  const rules = createDedupeSuppressionRules(collectDedupeContext(issues));
  const retained: ValidationIssue[] = [];
  const suppressions: DedupeSuppressionTrace[] = [];

  for (const issue of issues) {
    const ruleId = getSuppressionRuleId(issue, rules);
    if (ruleId) {
      suppressions.push({ ruleId, issue });
    } else {
      retained.push(issue);
    }
  }
  return { issues: retained, suppressions };
}

function getIssueRuleKey(issue: ValidationIssue): string {
  const details = getIssueDetails(issue);
  const detailRuleKey = details
    ? [
      details.constraintKey ?? details.sliceName,
      details.sourceProfile,
    ].filter(isNonEmptyString).join(':')
    : undefined;
  return [getEffectiveRuleId(issue), detailRuleKey]
    .filter(isNonEmptyString)
    .join(':');
}

function getResourceTreeRuleKey(issue: ValidationIssue): string {
  const details = getIssueDetails(issue);
  const detailRuleKey = details?.constraintKey ?? details?.sliceName;
  return [getEffectiveRuleId(issue), detailRuleKey]
    .filter(isNonEmptyString)
    .join(':');
}

function getIssueDetails(issue: ValidationIssue): Record<string, unknown> | undefined {
  const { details } = issue;
  return details && typeof details === 'object' && !Array.isArray(details)
    ? details as Record<string, unknown>
    : undefined;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function normalizeResourceTreePath(issue: ValidationIssue): string {
  return (issue.path || getIssuePath(issue))
    .trim()
    .replace(/\/\*[^*]*\*\//g, '')
    .replace(/\.+/g, '.')
    .replace(/\.$/, '')
    .toLowerCase();
}

function getSemanticDedupeKey(issue: ValidationIssue, ruleKey: string): string {
  const pathKey = issue.code === 'profile-mustsupport-missing'
    ? normalizeRequiredElementPath(issue)
    : normalizeIssuePathForDedupe(issue);
  const severityKey = issue.severity === 'information'
    ? 'info'
    : issue.severity;
  if (issue.code === 'dom-6') {
    return patientNarrativeDedupeKey(issue, pathKey);
  }
  // A single Narrative.div can contain several broken fragment links. They
  // share code, severity, and path but point at different targets, so each is
  // a distinct actionable finding rather than a duplicate validator report.
  if (issue.code === 'narrative-hyperlink-target-not-found' || issue.code === 'narrative-image-target-not-found') {
    const targetId = getIssueDetails(issue)?.targetId;
    return `${issue.code}:${pathKey}:${severityKey}:${String(targetId ?? issue.message)}`;
  }
  if (issue.code === 'narrative-url-invalid'
    || issue.code === 'narrative-forbidden-content'
    || issue.code === 'narrative-source-class-missing') {
    const details = getIssueDetails(issue);
    const identity = details?.occurrenceIndex !== undefined
      ? `${String(details.occurrenceIndex)}:${String(details.url ?? issue.message)}`
      : String(details?.url ?? details?.pattern ?? issue.message);
    return `${issue.code}:${pathKey}:${severityKey}:${identity}`;
  }
  // Reference target validation can legitimately produce two findings at the
  // same Reference element: the declared Reference.type may be disallowed,
  // and the resolved target may independently disagree with that declaration.
  if (issue.code === 'reference-target-type-invalid') {
    const details = getIssueDetails(issue);
    const allowedTargets = Array.isArray(details?.allowedTargets)
      ? details.allowedTargets.join('|')
      : '';
    const hasUrlExtensionPath = URL_EXTENSION_SELECTOR_RE.test(issue.path ?? '');
    return [
      issue.code,
      pathKey,
      severityKey,
      details?.reason ?? '',
      details?.actualTarget ?? '',
      details?.declaredTargetType ?? '',
      allowedTargets,
      ...(hasUrlExtensionPath && typeof details?.reference === 'string' ? [details.reference] : []),
    ].join(':');
  }
  // A required child can be discovered both by the structural snapshot walk
  // and by the matched-slice content walk. The latter adds `sliceName` to the
  // rule key, but both diagnostics still describe the same missing value at
  // the same concrete instance path. Keep one row while preserving distinct
  // cardinalities/messages at that path.
  if (issue.code === 'structural-cardinality-min') {
    return getCardinalityDedupeKey(issue, pathKey, severityKey);
  }
  if (issue.code === 'required') {
    const details = getIssueDetails(issue);
    if (typeof details?.ambiguityKind === 'string') {
      return `${issue.code}:${pathKey}:${severityKey}:${details.ambiguityKind}:${String(details.matchedEntryIndex ?? '')}`;
    }
  }
  // Generic HL7 issue codes (and other diagnostics without an explicit rule)
  // can legitimately describe multiple failures at the same element. The
  // message is their only rule identity; omitting it collapsed, for example,
  // a missing contained-resource id and an unreferenced-contained dom-3 error
  // into one `invalid` issue at the same normalized path.
  const effectiveRuleKey = ruleKey || issue.message;
  return `${issue.code}:${pathKey}:${severityKey}:${effectiveRuleKey}`;
}

function getCardinalityDedupeKey(
  issue: ValidationIssue,
  pathKey: string,
  severityKey: string,
): string {
  if (!isIndexedBundleEntryResourcePath(issue.path ?? '')) {
    return `${issue.code}:${pathKey}:${severityKey}:${issue.message}`;
  }
  const details = getIssueDetails(issue);
  const expectedMin = details?.expectedMin ?? details?.min ?? '';
  const actualCount = details?.actualCount ?? details?.actual ?? '';
  const alternativeProfile = typeof details?.alternativeProfile === 'string' ? `:${details.alternativeProfile}` : '';
  return `${issue.code}:${pathKey}:${severityKey}:${expectedMin}:${actualCount}${alternativeProfile}`;
}
