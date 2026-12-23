import { getEffectiveIssueRuleId, getSpecificIssueRuleId, type ValidationIssue } from '@records-fhir/validation-types';
import { normalizeChoiceTypePath } from './choice-type-path.js';
import { getDetailsRecord, getIssuePath, isIndexedBundleEntryResourcePath, normalizeIndexedBundleEntryResourcePath } from './validation-issue-dedupe-terminology-utils.js';

export function isSliceSpecificMustSupportIssue(issue: ValidationIssue): boolean {
  if (issue.code !== 'profile-mustsupport-missing') return false;
  const sliceName = getDetailsRecord(issue)?.sliceName;
  return (typeof sliceName === 'string' && sliceName.length > 0) || getIssuePath(issue).includes(':');
}

export function getScopedMustSupportPath(issue: ValidationIssue): string {
  return [getMustSupportResourceScope(issue), normalizeRequiredElementPath(issue)].join(':');
}

function getMustSupportResourceScope(issue: ValidationIssue): string {
  const details = getDetailsRecord(issue);
  const bundleUnit = details?.bundleUnit && typeof details.bundleUnit === 'object'
    && !Array.isArray(details.bundleUnit)
    ? details.bundleUnit as Record<string, unknown>
    : undefined;
  const entryIndex = bundleUnit?.entryIndex;
  const resourceType = typeof issue.resourceType === 'string'
    ? issue.resourceType
    : typeof details?.resourceType === 'string'
      ? details.resourceType
      : typeof bundleUnit?.resourceType === 'string' ? bundleUnit.resourceType : '';
  const resourceId = typeof bundleUnit?.resourceId === 'string' ? bundleUnit.resourceId : '';
  const profile = typeof issue.profile === 'string'
    ? issue.profile
    : typeof details?.sourceProfile === 'string' ? details.sourceProfile : '';
  if (typeof entryIndex === 'number' || typeof entryIndex === 'string') {
    return `${profile}|entry:${entryIndex}|${resourceType}|${resourceId}`;
  }
  return `${profile}|${resourceType}|${resourceId}`;
}

export function normalizeRequiredElementPath(issue: ValidationIssue): string {
  return normalizeChoiceTypePath(getIssuePath(issue)
    .replace(/\[\d+\]/g, '')
    .replace(/:[^.]+/g, '')
    .replace(/^[A-Z][A-Za-z0-9]*\./, ''));
}

export function getQuestionnaireAnswerOptionDisallowedPath(issue: ValidationIssue): string | null {
  if (issue.code !== 'questionnaire-invariant-que-5') return null;
  const path = normalizeQuestionnairePathWithIndices(issue);
  return path.includes('.answeroption') ? null : path;
}

export function normalizeQuestionnairePathWithIndices(issue: ValidationIssue): string {
  return getIssuePath(issue)
    .trim()
    .replace(/^[A-Z][A-Za-z0-9]*\./, '')
    .replace(/:[^.]+/g, '')
    .replace(/\.+/g, '.')
    .replace(/\.$/, '')
    .toLowerCase();
}

export function normalizeInvalidUriDedupePath(issue: ValidationIssue): string {
  return normalizeChoiceTypePath(getIssuePath(issue)
    .replace(/\[\d+\]/g, '')
    .replace(/\[(?!x\])[^\]]+\]/gi, '')
    .replace(/:[^.]+/g, '')
    .replace(/^[A-Z][A-Za-z0-9]*\./, '')
    .trim()
    .toLowerCase());
}

export function getInvalidQuestionnaireCanonicalReferenceKey(issue: ValidationIssue): string | null {
  if (issue.code !== 'structural-invalid-uri') return null;
  if (normalizeInvalidUriDedupePath(issue) !== 'questionnaire') return null;
  const value = getDetailsRecord(issue)?.value;
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim().toLowerCase()
    : null;
}

export function getInvalidProfileCanonicalValue(issue: ValidationIssue): string | null {
  if (issue.code !== 'structural-invalid-uri') return null;
  if (normalizeInvalidUriDedupePath(issue) !== 'meta.profile') return null;
  const value = getDetailsRecord(issue)?.value;
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim().toLowerCase()
    : null;
}

export function isRedundantProfileNotResolvedWarning(
  issue: ValidationIssue,
  invalidProfileCanonicalValues: Set<string>,
): boolean {
  if (issue.code !== 'profile-not-resolved' || invalidProfileCanonicalValues.size === 0) return false;
  const profile = getDetailsRecord(issue)?.profile;
  return typeof profile === 'string'
    && invalidProfileCanonicalValues.has(profile.trim().toLowerCase());
}

export function isRedundantMetadataProfileInvalidUrlIssue(
  issue: ValidationIssue,
  invalidProfileCanonicalValues: Set<string>,
): boolean {
  if (issue.code !== 'metadata-profile-invalid-url' || invalidProfileCanonicalValues.size === 0) return false;
  const value = getDetailsRecord(issue)?.value;
  return typeof value === 'string'
    && invalidProfileCanonicalValues.has(value.trim().toLowerCase());
}

export function getQuestionnaireReferenceWarningKey(issue: ValidationIssue): string | null {
  if (issue.code !== 'questionnaire-reference-not-resolved') return null;
  // Reported at the response itself, or at its questionnaire element.
  if (normalizeRequiredElementPath(issue).includes('.')) return null;
  const questionnaire = getDetailsRecord(issue)?.questionnaire;
  return typeof questionnaire === 'string' && questionnaire.trim().length > 0
    ? questionnaire.trim().toLowerCase()
    : null;
}

export function normalizeNarrativeMissingDivPath(issue: ValidationIssue): string {
  const path = normalizeRequiredElementPath(issue);
  return path.endsWith('.div') ? path : `${path}.div`;
}

export function normalizeNarrativeTextPath(issue: ValidationIssue): string {
  const path = normalizeRequiredElementPath(issue);
  return path.endsWith('.div') ? path.slice(0, -'.div'.length) : path;
}

export function isBundleDuplicateFullUrlIssue(issue: ValidationIssue): boolean {
  return issue.code === 'reference-bundle-duplicate-fullurl' ||
    issue.code === 'structural-bundle-fullurl-duplicate';
}

export function normalizeIssuePathForDedupe(issue: ValidationIssue): string {
  const rawPath = normalizeIndexedBundleEntryResourcePath(issue.path || '');
  // Recursive validation annotates contained-resource navigation with a
  // `/*Type/id*/` segment. Strip contained annotations only on contained
  // paths; indexed Bundle entries can also drop theirs because the entry
  // index keeps separate resources scoped.
  const path = rawPath.includes('.contained[')
    ? rawPath.replace(/\/\*[^*]*\*\//g, '').replace(/\.{2,}/g, '.')
    : rawPath;
  if (isIndexedBundleEntryResourcePath(path)) {
    return normalizeChoiceTypePath(path.slice('Bundle.'.length), {
      stripIndices: false,
    });
  }
  const details = issue.details;
  const detailsResourceType = details && typeof details === 'object' && !Array.isArray(details)
    ? (details as Record<string, unknown>).resourceType
    : undefined;
  const resourceType = typeof issue.resourceType === 'string'
    ? issue.resourceType
    : typeof detailsResourceType === 'string'
      ? detailsResourceType
      : undefined;

  if (!resourceType) return normalizeChoiceTypePath(path, { stripIndices: false });

  const prefix = `${resourceType}.`.toLowerCase();
  const lowerPath = path.toLowerCase();
  if (lowerPath === resourceType.toLowerCase()) return '';
  const relativePath = lowerPath.startsWith(prefix) ? path.slice(prefix.length) : path;
  return normalizeChoiceTypePath(relativePath, { stripIndices: false });
}

export function getConstraintDedupeKeys(issue: ValidationIssue, constraintKey: string): string[] {
  return getConstraintPathHierarchy(normalizeIssuePathForDedupe(issue))
    .map(path => `${path}:${constraintKey.toLowerCase()}`);
}

function getConstraintPathHierarchy(path: string): string[] {
  const lowerPath = path
    .trim()
    .toLowerCase()
    .replace(/\.$/, '');
  const bundleEntryIndex = lowerPath.match(/^entry\[(\d+)\]\.resource(?:\.|$)/)?.[1];
  const indexlessPath = lowerPath.replace(/\[\d+\]/g, '');
  const normalized = bundleEntryIndex === undefined
    ? indexlessPath
    : indexlessPath.replace(
      /^entry\.resource/,
      `entry[${bundleEntryIndex}].resource`,
    );
  const paths = [normalized];

  let current = normalized;
  while (current.includes('.')) {
    current = current.slice(0, current.lastIndexOf('.')).replace(/\.$/, '');
    paths.push(current);
    if (isBundleEntryResourceRoot(current)) {
      return paths;
    }
  }

  if (!isBundleEntryResourcePath(normalized) && !paths.includes('')) {
    paths.push('');
  }

  return paths;
}

function isBundleEntryResourcePath(path: string): boolean {
  return /^entry(?:\[\d+\])?\.resource(?:\/\*[^*]*\*\/)?(?:\.|$)/.test(path);
}

function isBundleEntryResourceRoot(path: string): boolean {
  return /^entry(?:\[\d+\])?\.resource(?:\/\*[^*]*\*\/)?\/?$/.test(path);
}

export function buildExtensionPathUrlKey(issue: ValidationIssue): string | null {
  const details = issue.details;
  const rawUrl = details && typeof details === 'object' && !Array.isArray(details)
    ? (details as Record<string, unknown>).url
    : undefined;
  if (typeof rawUrl !== 'string') return null;
  const url = rawUrl.trim();
  const path = normalizeIssuePathForDedupe(issue);
  if (!url || !path) return null;
  return `${path}|${url}`;
}

export function getExtensionNotFoundKey(issue: ValidationIssue): string | null {
  if (issue.code !== 'profile-extension-not-found') return null;
  return buildExtensionPathUrlKey(issue);
}

export function isStructuralDateTimeMissingTimezoneIssue(issue: ValidationIssue): boolean {
  if (issue.code !== 'invalid' || issue.aspect !== 'structural') return false;
  const details = issue.details;
  const expectedType = details && typeof details === 'object' && !Array.isArray(details)
    ? (details as Record<string, unknown>).expectedType
    : undefined;
  if (expectedType !== 'dateTime' && expectedType !== 'instant') return false;
  const message = issue.message?.toLowerCase() ?? '';
  return message.includes('date has a time') && message.includes('timezone');
}

export function isSpecificNameInvariantIssue(issue: ValidationIssue): boolean {
  if (!issue.code?.startsWith('constraint-violation-') &&
      issue.code !== 'profile-constraint-warning' &&
      issue.code !== 'profile-constraint-violation') return false;
  return (issue.message?.toLowerCase() ?? '').includes('name should be usable as an identifier');
}

export function getSpecificConstraintKey(issue: ValidationIssue): string | null {
  return getSpecificIssueRuleId(issue);
}

export function getEffectiveRuleId(issue: ValidationIssue): string | null {
  return getEffectiveIssueRuleId(issue);
}

export function isInvariantSpecificConstraintIssue(issue: ValidationIssue): boolean {
  return Boolean(issue.code?.trim().toLowerCase().match(/^(?:[a-z][a-z0-9]*-)+invariant-(.+)$/));
}

export { getDetailsRecord, getIssuePath };
export {
  compareDisplayMismatchSpecificity,
  compareInvalidUriSpecificity,
  compareTerminologyCodeInvalidSpecificity,
  getInvalidUriIssueKey,
  getTerminologyCodeInvalidKey,
  getTerminologyDisplayMismatchKey,
} from './validation-issue-dedupe-terminology-utils.js';

export function getIssueReferenceValue(issue: ValidationIssue): string | null {
  const reference = getDetailsRecord(issue)?.reference;
  return typeof reference === 'string' && reference.trim().length > 0
    ? reference.trim().toLowerCase()
    : null;
}

export function getBundleReferenceIssueKey(issue: ValidationIssue): string | null {
  const reference = getIssueReferenceValue(issue);
  if (!reference) return null;
  const entryIndex = (getIssuePath(issue) || issue.path || '').match(/Bundle\.entry\[(\d+)\]/i)?.[1];
  return entryIndex ? `${entryIndex}:${reference}` : null;
}

export function normalizeBundleRequestPath(issue: ValidationIssue): string {
  return getIssuePath(issue)
    .trim()
    .toLowerCase()
    .replace(/^bundle\./, '')
    .replace(/\.$/, '');
}

export function isRedundantNameInvariantIssue(
  issue: ValidationIssue,
  specificNameInvariantRulesByPath: Map<string, Set<string>>,
): boolean {
  if (!isGenericNameInvariantIssue(issue)) return false;
  const specificRules = specificNameInvariantRulesByPath.get(normalizeRequiredElementPath(issue));
  if (!specificRules || specificRules.size === 0) return false;

  // A specialised and a profile-derived diagnostic for the same invariant
  // must not suppress each other. In that case the invariant-specific
  // diagnostic wins via `profile-specific-over-invariant-specific`.
  // Only a genuinely resource-specific name rule (for example msd-0 over
  // generic cnl-0) suppresses the generic canonical-resource diagnostic.
  const genericRule = getEffectiveRuleId(issue) ?? '';
  return Array.from(specificRules).some(specificRule => specificRule !== genericRule);
}

function isGenericNameInvariantIssue(issue: ValidationIssue): boolean {
  const code = issue.code?.trim().toLowerCase();
  if (code === 'questionnaire-invariant-que-0') return true;
  return Boolean(code?.startsWith('canonical-resource-invariant-')) &&
    (issue.message?.toLowerCase() ?? '').includes('name should be usable as an identifier');
}

export function isRedundantQuestionnaireQue1bIssue(
  issue: ValidationIssue,
  questionnaireQue1Paths: Set<string>,
): boolean {
  return questionnaireQue1Paths.size > 0 &&
    issue.code === 'constraint-violation-que-1b' &&
    questionnaireQue1Paths.has(normalizeRequiredElementPath(issue));
}

export function isRedundantMetadataMissingTimezoneIssue(
  issue: ValidationIssue,
  structuralDateTimeMissingTimezonePaths: Set<string>,
): boolean {
  if (structuralDateTimeMissingTimezonePaths.size === 0 || issue.code !== 'metadata-last-updated-missing-timezone') return false;
  const path = normalizeIssuePathForDedupe(issue);
  const lowerPath = path.toLowerCase();
  return (lowerPath === 'meta.lastupdated' || lowerPath.endsWith('.meta.lastupdated')) &&
    structuralDateTimeMissingTimezonePaths.has(path);
}

export function isRedundantRequiredElementIssue(
  issue: ValidationIssue,
  cardinalityMinPaths: Set<string>,
): boolean {
  if (cardinalityMinPaths.size === 0) return false;
  if (!['structural-required-element-missing', 'required-element-missing', 'profile-mustsupport-missing'].includes(issue.code ?? '')) return false;
  return cardinalityMinPaths.has(normalizeRequiredElementPath(issue));
}

/**
 * A pattern declared on an element is checked twice: the structural walk
 * reports the deepest property that failed, the profile walk reports the
 * element carrying the pattern. Both describe one violation, so keep the
 * deeper diagnostic — it names the property the author has to change.
 */
export function isRedundantParentPatternMismatchIssue(
  issue: ValidationIssue,
  patternMismatchPaths: Set<string>,
): boolean {
  if (
    (issue.code !== 'profile-pattern-mismatch' && issue.code !== 'profile-slice-pattern-mismatch')
    || patternMismatchPaths.size === 0
  ) {
    return false;
  }
  const path = normalizeIssuePathForDedupe(issue);
  if (!path) return false;
  const allowEqualPath = issue.code === 'profile-slice-pattern-mismatch';
  for (const candidate of patternMismatchPaths) {
    if (allowEqualPath && candidate === path) return true;
    if (candidate.length > path.length && candidate.startsWith(path)) {
      const boundary = candidate[path.length];
      if (boundary === '.' || boundary === '[') return true;
    }
  }
  return false;
}

export function isRedundantBundleInvariantPresenceIssue(
  issue: ValidationIssue,
  bundleInvariantPresencePaths: Set<string>,
): boolean {
  if (bundleInvariantPresencePaths.size === 0) return false;
  if (![
    'structural-cardinality-min',
    'structural-required-element-missing',
    'required-element-missing',
    'profile-mustsupport-missing',
  ].includes(issue.code ?? '')) return false;
  return bundleInvariantPresencePaths.has(normalizeRequiredElementPath(issue));
}

export function isRedundantGenericConstraintIssue(issue: ValidationIssue, specificKeys: Set<string>): boolean {
  if (!['profile-constraint-violation', 'profile-constraint-warning'].includes(issue.code ?? '') || specificKeys.size === 0) return false;
  const details = issue.details;
  const constraintKey = details && typeof details === 'object' && !Array.isArray(details)
    ? (details as Record<string, unknown>).constraintKey
    : undefined;
  return typeof constraintKey === 'string' && constraintKey.length > 0 &&
    getConstraintDedupeKeys(issue, constraintKey).some(key => specificKeys.has(key));
}

export function isRedundantProfileSpecificConstraintIssue(
  issue: ValidationIssue,
  invariantSpecificKeys: Set<string>,
): boolean {
  if (invariantSpecificKeys.size === 0 || !issue.code?.startsWith('constraint-violation-')) return false;
  const constraintKey = getSpecificConstraintKey(issue);
  return Boolean(constraintKey && getConstraintDedupeKeys(issue, constraintKey).some(key => invariantSpecificKeys.has(key)));
}

export function isRedundantBundleInvariantIssue(issue: ValidationIssue, specificKeys: Set<string>): boolean {
  if (!['profile-constraint-violation', 'profile-constraint-warning'].includes(issue.code ?? '') || specificKeys.size === 0) return false;
  const details = issue.details;
  const detailConstraint = details && typeof details === 'object' && !Array.isArray(details)
    ? (details as Record<string, unknown>).constraintKey
    : undefined;
  const message = issue.message ?? '';
  const constraintKey = typeof detailConstraint === 'string'
    ? detailConstraint
    : message.includes("Constraint 'bdl-7'") ? 'bdl-7'
      : message.includes("Constraint 'bdl-9'") ? 'bdl-9'
        : message.includes("Constraint 'bdl-10'") ? 'bdl-10' : undefined;
  return Boolean(constraintKey && specificKeys.has(constraintKey));
}

/**
 * When one pass confirms an extension definition is unavailable (`profile-extension-not-found`)
 * and another pass at the same path/URL falls back to `extension-resolution-undetermined`
 * under an incomplete embedded scope, keep only the definitive not-found error.
 */
export function isRedundantUndeterminedExtensionIssue(
  issue: ValidationIssue,
  extensionNotFoundKeys: Set<string>,
): boolean {
  if (extensionNotFoundKeys.size === 0 || issue.code !== 'profile-extension-validation-error') return false;
  const details = issue.details;
  const reason = details && typeof details === 'object' && !Array.isArray(details)
    ? (details as Record<string, unknown>).reason
    : undefined;
  if (reason !== 'extension-resolution-undetermined') return false;
  const key = buildExtensionPathUrlKey(issue);
  return Boolean(key && extensionNotFoundKeys.has(key));
}

export function getRequiredBindingViolationKey(issue: ValidationIssue): string | null {
  if (
    issue.code !== 'profile-required-binding-violation'
    && issue.code !== 'terminology-binding-required'
    && issue.code !== 'terminology-binding-required-code'
  ) return null;
  const details = issue.details;
  if (!details || typeof details !== 'object' || Array.isArray(details)) return null;
  const valueSet = (details as Record<string, unknown>).valueSet;
  if (typeof valueSet !== 'string' || valueSet.length === 0) return null;
  return `${normalizeRequiredElementPath(issue)}|${valueSet}`;
}

export function isRedundantProfileRequiredBindingIssue(
  issue: ValidationIssue,
  terminologyRequiredBindingKeys: Set<string>,
): boolean {
  if (issue.code !== 'profile-required-binding-violation') return false;
  const key = getRequiredBindingViolationKey(issue);
  return Boolean(key && terminologyRequiredBindingKeys.has(key));
}

export function isRedundantTerminologyNotFoundIssue(
  issue: ValidationIssue,
  invalidUriPaths: Set<string>,
  invalidTerminologySystemPaths: Set<string>,
): boolean {
  if (invalidUriPaths.size === 0 && invalidTerminologySystemPaths.size === 0) return false;
  if (issue.code !== 'not-found' && issue.code !== 'terminology-codesystem-unresolvable') return false;
  const path = normalizeRequiredElementPath(issue);
  return invalidUriPaths.has(path) || invalidTerminologySystemPaths.has(path);
}

export function isTerminologySystemInvalidIssue(issue: ValidationIssue): boolean {
  return issue.code === 'terminology-code-invalid'
    && normalizeRequiredElementPath(issue).endsWith('.system');
}

interface UnverifiedBindingRef {
  aspect: ValidationIssue['aspect'];
  schemaVersion: ValidationIssue['schemaVersion'];
  resourceType: ValidationIssue['resourceType'];
  bundleUnit: unknown;
  path: string;
  fieldPath: string;
  system: string;
  code: string;
  version?: string;
}

export function redundantLocalCodeSystemUnverifiedIssues(
  issues: ValidationIssue[],
  invalidUriPaths: Set<string>,
  invalidSystemPaths: Set<string>,
): Set<ValidationIssue> {
  const unresolved = new Set<string>();
  const unverifiedBindings: UnverifiedBindingRef[] = [];
  for (const issue of issues) {
    const details = getDetailsRecord(issue);
    if (
      issue.code === 'terminology-codesystem-unresolvable'
      && details?.validationComplete === false
      && details.validationStatus === 'incomplete'
      && !isRedundantTerminologyNotFoundIssue(issue, invalidUriPaths, invalidSystemPaths)
    ) {
      const key = codeSystemUncertaintyKey(issue, 'system');
      if (key) unresolved.add(key);
      continue;
    }
    const binding = toUnverifiedBindingRef(issue, details);
    if (binding) unverifiedBindings.push(binding);
  }
  return new Set(issues.filter(issue => {
    if (issue.code !== 'terminology-codesystem-unverified' || issue.severity !== 'information') return false;
    const details = getDetailsRecord(issue);
    if (details?.reason === 'local-code-system-unverified') {
      const key = codeSystemUncertaintyKey(issue, 'code');
      return key !== null && unresolved.has(key);
    }
    if (details?.reason === 'snapshot-unavailable') {
      return hasMatchingUnverifiedBinding(issue, details, unverifiedBindings);
    }
    return false;
  }));
}

function toUnverifiedBindingRef(
  issue: ValidationIssue,
  details: Record<string, unknown> | undefined,
): UnverifiedBindingRef | null {
  if (
    issue.code !== 'terminology-binding-unverified'
    || (details?.validationComplete !== false && details?.validationStatus !== 'incomplete')
    || typeof details?.system !== 'string' || !details.system
    || typeof details?.code !== 'string' || !details.code
  ) return null;
  return {
    aspect: issue.aspect,
    schemaVersion: issue.schemaVersion,
    resourceType: issue.resourceType,
    bundleUnit: details.bundleUnit,
    path: issue.path ?? '',
    fieldPath: getIssuePath(issue),
    system: details.system,
    code: details.code,
    version: typeof details.codeSystemVersion === 'string' ? details.codeSystemVersion : undefined,
  };
}

function hasMatchingUnverifiedBinding(
  issue: ValidationIssue,
  details: Record<string, unknown>,
  bindings: UnverifiedBindingRef[],
): boolean {
  const system = details.system, code = details.code, version = details.codeSystemVersion;
  const path = issue.path ?? '', fieldPath = getIssuePath(issue);
  if (
    typeof system !== 'string' || !system
    || typeof code !== 'string' || !code
    || (version !== undefined && typeof version !== 'string')
    || !path.endsWith('.code') || !fieldPath.endsWith('.code')
  ) return false;
  const codingPath = path.slice(0, -'.code'.length);
  const codingFieldPath = fieldPath.slice(0, -'.code'.length);
  const conceptPath = codingPath.replace(/\.coding(?:\[\d+\])?$/, '');
  const conceptFieldPath = codingFieldPath.replace(/\.coding(?:\[\d+\])?$/, '');
  return bindings.some(binding =>
    binding.aspect === issue.aspect
    && binding.schemaVersion === issue.schemaVersion
    && binding.resourceType === issue.resourceType
    && JSON.stringify(binding.bundleUnit) === JSON.stringify(details.bundleUnit)
    && binding.system === system
    && binding.code === code
    && (binding.version === undefined || version === undefined || binding.version === version)
    && (binding.path === codingPath || binding.path === conceptPath)
    && (binding.fieldPath === codingFieldPath || binding.fieldPath === conceptFieldPath));
}

function codeSystemUncertaintyKey(issue: ValidationIssue, leaf: 'system' | 'code'): string | null {
  const details = getDetailsRecord(issue);
  const system = details?.system, code = details?.code, version = details?.codeSystemVersion;
  const path = issue.path ?? '', fieldPath = getIssuePath(issue), suffix = `.${leaf}`;
  if (typeof system !== 'string' || !system || typeof code !== 'string' || !code
    || (version !== undefined && typeof version !== 'string')
    || !path.endsWith(suffix) || !fieldPath.endsWith(suffix)) return null;
  // Preserve indices, editions and both rebased and original paths: a missing
  // definition in one coding or resource is not evidence about another.
  return JSON.stringify([
    issue.aspect, issue.schemaVersion, issue.resourceType, issue.profile, issue.definitionProfile, details?.sourceProfile,
    path.slice(0, -suffix.length), fieldPath.slice(0, -suffix.length), details?.bundleUnit,
    system, code, version,
  ]);
}
