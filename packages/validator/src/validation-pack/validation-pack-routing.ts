import type { AdvisorRuleApplication, ValidationIssue } from '@records-fhir/validation-types';
import { resolveHapiMessageIdCodes } from '@records-fhir/validation-types/validation/hapi-message-id-map';
import fhirpath from 'fhirpath';
import { getFhirPathModel } from '../core/fhirpath-context.js';
import { isFhirResource, isRecord } from '../core/profile-loader-utils.js';
import { getResourceRawFormat } from '../input/fhir-xml-node-converter.js';
import { createValidationIssue } from '../issues/index.js';
import { testSafeRegex } from '../utils/safe-regex.js';
import type { CompiledDateScope, CompiledDependencyList, CompiledMessageTransform, CompiledPackPolicy, CompiledPackSelector, CompiledValidationPack } from './compiled-validation-pack-schema.js';
import { FhirPathDecimalInput } from '../validators/fhirpath-as-operator-rewrite.js';
import { checkFhirpathSandbox, isCalendarDate, profileBusinessDate } from '../validators/fhirpath-sandbox.js';

export {
  HAPI_MESSAGE_ID_TO_RECORDS_CODES,
  resolveHapiMessageIdCodes,
} from '@records-fhir/validation-types/validation/hapi-message-id-map';

export {
  extractResourceBusinessDate,
  planCutoverSimulation,
  resolveCutoverDependencyList,
  type CutoverDateExtractionOptions,
  type CutoverDateSource,
  type CutoverPackageChange,
  type CutoverResolutionResult,
  type CutoverRoutingOptions,
  type CutoverSimulationPlan,
  type CutoverWindowSummary,
} from './cutover-date-router.js';

export interface ValidationPackPolicyConfig {
  packId: string;
  packVersion: string;
  dependencyListId?: string;
  fhirVersion?: 'R4' | 'R5' | 'R6';
  policy: CompiledPackPolicy;
  supportedProfiles?: CompiledValidationPack['supportedProfiles'];
  dependencyListTransforms?: readonly CompiledMessageTransform[];
}

export interface ValidationPackIssuePolicyResult {
  resultIssues: ValidationIssue[];
  evidenceIssues: ValidationIssue[];
  excludedCount: number;
  transformedCount: number;
}

function normalizeUrlBase(url: string): string {
  return url.split('|', 1)[0].trim();
}

function collectIssueUrls(issue: ValidationIssue, detailKeys: readonly string[]): string[] {
  const urls = new Set<string>();
  const details = isRecord(issue.details) ? issue.details : undefined;
  if (details) {
    for (const key of detailKeys) {
      const value = details[key];
      if (typeof value === 'string' && value.trim()) urls.add(normalizeUrlBase(value));
    }
  }
  return [...urls];
}

function issueMatchesAnyUrl(
  issue: ValidationIssue,
  configuredUrls: ReadonlySet<string>,
  detailKeys: readonly string[],
): string | null {
  if (configuredUrls.size === 0) return null;
  for (const url of collectIssueUrls(issue, detailKeys)) {
    if (configuredUrls.has(url)) return url;
  }
  const message = issue.message;
  if (typeof message === 'string' && message.length > 0) {
    for (const target of configuredUrls) {
      if (target && message.includes(target)) return target;
    }
  }
  return null;
}

function isTerminologyRelatedIssue(issue: ValidationIssue): boolean {
  return issue.aspect === 'terminology'
    || (typeof issue.code === 'string' && issue.code.startsWith('terminology-'));
}

function isUcumIssue(issue: ValidationIssue): boolean {
  if (typeof issue.code === 'string' && issue.code.toLowerCase().includes('ucum')) return true;
  const details = isRecord(issue.details) ? issue.details : undefined;
  const system = typeof details?.system === 'string'
    ? details.system
    : typeof details?.codeSystem === 'string' ? details.codeSystem : undefined;
  return system === 'http://unitsofmeasure.org';
}

function appendPolicyApplication(
  issue: ValidationIssue,
  entry: AdvisorRuleApplication,
): ValidationIssue {
  return {
    ...issue,
    rawSeverity: issue.rawSeverity ?? issue.severity,
    rawMessage: issue.rawMessage ?? issue.message,
    disposition: issue.disposition ?? 'active',
    advisoryApplications: [...(issue.advisoryApplications ?? []), entry],
  };
}

function normalizeSeverityForMatch(severity: string): string {
  const lower = severity.trim().toLowerCase();
  return lower === 'info' ? 'information' : lower;
}

const EXTRA_REFV_MESSAGE_ID_CODES: Readonly<Record<string, readonly string[]>> = {
  Validation_VAL_Profile_MatchMultiple: ['profile-slice-multiple-match', 'profile-slice-not-matched'],
  REFV_WRONG_ENCODING: ['validation-pack-encoding-not-accepted'],
  REFV_UNSUPPORTED_PROFILE: ['validation-pack-unsupported-profile'],
};

function matchesTransform(issue: ValidationIssue, transform: CompiledMessageTransform): boolean {
  if (normalizeSeverityForMatch(issue.severity) !== normalizeSeverityForMatch(transform.severityLevelFrom)) return false;
  if (transform.messageId) {
    const extraCodes = Object.hasOwn(EXTRA_REFV_MESSAGE_ID_CODES, transform.messageId)
      ? EXTRA_REFV_MESSAGE_ID_CODES[transform.messageId]
      : [];
    const allowedCodes = [...resolveHapiMessageIdCodes(transform.messageId), ...extraCodes];
    if (!allowedCodes.some(code => issue.code === code || issue.code?.startsWith(code))) return false;
  }
  if (transform.locatorString) {
    // gematik RefV SeverityLevelTransformer evaluates locatorString via Pattern.compile(...).matcher(msg).find().
    const msg = issue.message ?? '';
    const matched = msg.includes(transform.locatorString) || testSafeRegex(transform.locatorString, msg) === true;
    if (!matched) return false;
  }
  if (transform.messageLocationRegex) {
    const details = isRecord(issue.details) ? issue.details : undefined;
    const candidatePaths = [issue.path ?? ''];
    if (typeof details?.originalPath === 'string' && details.originalPath) {
      candidatePaths.push(details.originalPath);
    }
    if (!candidatePaths.some(candidate => testSafeRegex(transform.messageLocationRegex!, candidate) === true)) {
      return false;
    }
  }
  return true;
}

function applyMessageTransforms(
  issue: ValidationIssue,
  transforms: readonly CompiledMessageTransform[],
  packId: string,
): { issue: ValidationIssue; suppressed: boolean; transformed: boolean } {
  for (let index = 0; index < transforms.length; index++) {
    const transform = transforms[index];
    if (!matchesTransform(issue, transform)) continue;
    const ruleId = transform.id ?? `pack:${packId}:transform-${index + 1}`;
    if (transform.severityLevelTo === 'ignore') {
      return {
        issue: appendPolicyApplication(issue, {
          ruleId,
          action: 'suppress',
          priority: 800,
          reason: 'module-message-transformation',
          before: issue.severity,
          after: 'suppressed',
        }),
        suppressed: true,
        transformed: false,
      };
    }
    return {
      issue: appendPolicyApplication({ ...issue, severity: transform.severityLevelTo }, {
        ruleId,
        action: 'override-severity',
        priority: 800,
        reason: 'module-message-transformation',
        before: issue.severity,
        after: transform.severityLevelTo,
      }),
      suppressed: false,
      transformed: true,
    };
  }
  return { issue, suppressed: false, transformed: false };
}

/**
 * Dual-Ledger policy pass for a compiled validation pack:
 * - `resultIssues` reflects the pack's parity decision (e.g. gematik RefV parity).
 * - `evidenceIssues` preserves every raw finding, policy exclusion, and severity change.
 */
export function applyValidationPackIssuePolicies(
  issues: readonly ValidationIssue[],
  config: ValidationPackPolicyConfig | undefined,
): ValidationPackIssuePolicyResult {
  if (!config || issues.length === 0) {
    return {
      resultIssues: [...issues],
      evidenceIssues: issues.map(issue => ({
        ...issue,
        rawSeverity: issue.rawSeverity ?? issue.severity,
        rawMessage: issue.rawMessage ?? issue.message,
        disposition: issue.disposition ?? 'active',
      })),
      excludedCount: 0,
      transformedCount: 0,
    };
  }

  const ignoredSystems = new Set(config.policy.ignoredCodeSystems.map(normalizeUrlBase).filter(Boolean));
  const ignoredValueSets = new Set(config.policy.ignoredValueSets.map(normalizeUrlBase).filter(Boolean));
  const transforms: CompiledMessageTransform[] = [
    ...(config.policy.messageTransforms ?? []),
    ...(config.dependencyListTransforms ?? []),
  ];

  const resultIssues: ValidationIssue[] = [];
  const evidenceIssues: ValidationIssue[] = [];
  let excludedCount = 0;
  let transformedCount = 0;

  for (const original of issues) {
    let current: ValidationIssue = {
      ...original,
      rawSeverity: original.rawSeverity ?? original.severity,
      rawMessage: original.rawMessage ?? original.message,
      disposition: original.disposition ?? 'active',
    };
    let suppressed = false;

    // 1. Ignored CodeSystems / ValueSets (Dual-Ledger exclusion)
    if (isTerminologyRelatedIssue(current)) {
      const matchedSystem = issueMatchesAnyUrl(current, ignoredSystems, ['system', 'codeSystem', 'codeSystemUrl']);
      const matchedValueSet = !matchedSystem
        ? issueMatchesAnyUrl(current, ignoredValueSets, ['valueSet', 'valueSetUrl', 'bindingValueSet'])
        : null;
      if (matchedSystem || matchedValueSet) {
        suppressed = true;
        excludedCount++;
        current = appendPolicyApplication(current, {
          ruleId: `pack:${config.packId}:${matchedSystem ? 'ignored-code-system' : 'ignored-value-set'}`,
          action: 'suppress',
          priority: 1000,
          reason: `excluded-by-module-policy (${matchedSystem ?? matchedValueSet})`,
          before: current.severity,
          after: 'suppressed',
        });
      }
    }

    // 1b. Example URLs allowed by module policy (gematik RefV sets allowExampleUrls=true)
    if (!suppressed
      && config.policy.allowExampleUrls
      && current.code === 'structural-example-url') {
      suppressed = true;
      excludedCount++;
      current = appendPolicyApplication(current, {
        ruleId: `pack:${config.packId}:allow-example-urls`,
        action: 'suppress',
        priority: 950,
        reason: 'example-urls-allowed-by-module-policy',
        before: current.severity,
        after: 'suppressed',
      });
    }

    // 2. Unknown non-modifier extension policy (`anyExtensionsAllowed: true`)
    if (!suppressed
      && config.policy.unknownExtensionPolicy === 'allow'
      && current.code === 'profile-extension-not-found'
      && (current.severity === 'error' || current.severity === 'fatal')) {
      const details = isRecord(current.details) ? current.details : undefined;
      if (details?.extensionType !== 'modifierExtension') {
        const before = current.severity;
        current = appendPolicyApplication({ ...current, severity: 'information' }, {
          ruleId: `pack:${config.packId}:any-extensions-allowed`,
          action: 'override-severity',
          priority: 900,
          reason: 'unknown-extension-allowed-by-module-policy',
          before,
          after: 'information',
        });
        transformedCount++;
      }
    }

    // 3. UCUM severity policy
    if (!suppressed
      && config.policy.ucumValidationSeverityLevel
      && isUcumIssue(current)
      && current.severity !== config.policy.ucumValidationSeverityLevel) {
      const before = current.severity;
      current = appendPolicyApplication({ ...current, severity: config.policy.ucumValidationSeverityLevel }, {
        ruleId: `pack:${config.packId}:ucum-severity`,
        action: 'override-severity',
        priority: 850,
        reason: `ucum-severity-level:${config.policy.ucumValidationSeverityLevel}`,
        before,
        after: config.policy.ucumValidationSeverityLevel,
      });
      transformedCount++;
    }

    // 4. Pack & dependencyList validationMessageTransformations
    if (!suppressed && transforms.length > 0) {
      const outcome = applyMessageTransforms(current, transforms, config.packId);
      current = outcome.issue;
      if (outcome.suppressed) {
        suppressed = true;
        excludedCount++;
      } else if (outcome.transformed) {
        transformedCount++;
      }
    }

    evidenceIssues.push({ ...current, disposition: suppressed ? 'suppressed' : 'active' });
    if (!suppressed) resultIssues.push(current);
  }

  return { resultIssues, evidenceIssues, excludedCount, transformedCount };
}

export function checkAcceptedEncoding(
  rawFormat: 'xml' | 'json' | undefined,
  config: ValidationPackPolicyConfig | undefined,
  resourceType = 'Resource',
): ValidationIssue | null {
  const accepted = config?.policy.acceptedEncodings;
  if (!config || !rawFormat || !accepted || accepted.length === 0) return null;
  if (accepted.includes(rawFormat)) return null;
  return createValidationIssue({
    code: 'validation-pack-encoding-not-accepted',
    path: resourceType,
    resourceType,
    severityOverride: 'error',
    aspectOverride: 'structural',
    ruleId: `pack:${config.packId}:accepted-encoding`,
    customMessage: `Encoding '${rawFormat}' is not accepted by validation module '${config.packId}' (accepted: ${accepted.join(', ')})`,
    details: {
      reason: 'encoding-not-accepted',
      encoding: rawFormat,
      acceptedEncodings: [...accepted],
      packId: config.packId,
      packVersion: config.packVersion,
    },
  });
}

export interface SupportedProfileMatch {
  canonical: string;
  matchedVersion: string;
  dependencyLists: string[];
  creationDateLocator?: string;
  dateScope?: CompiledDateScope;
}

export function matchSupportedProfileVersion(
  declaredProfile: string,
  supportedProfiles: CompiledValidationPack['supportedProfiles'],
  options?: { exactVersionMatch?: boolean },
): SupportedProfileMatch | null {
  const [canonical, declaredVersion] = declaredProfile.split('|');
  const entry = Object.hasOwn(supportedProfiles, canonical) ? supportedProfiles[canonical] : undefined;
  if (!entry) return null;
  const versions = entry.profileVersions;
  if (declaredVersion) {
    if (Object.hasOwn(versions, declaredVersion)) {
      return { canonical, matchedVersion: declaredVersion, ...versions[declaredVersion] };
    }
    if (!options?.exactVersionMatch) {
      const prefixMatch = Object.keys(versions).find(
        candidate => candidate !== '0.0.0' && declaredVersion.startsWith(`${candidate}.`),
      );
      if (prefixMatch) {
        return { canonical, matchedVersion: prefixMatch, ...versions[prefixMatch] };
      }
      const reverseMinorMatch = Object.keys(versions).find(
        candidate => candidate !== '0.0.0' && candidate.startsWith(`${declaredVersion}.`),
      );
      if (reverseMinorMatch) {
        return { canonical, matchedVersion: reverseMinorMatch, ...versions[reverseMinorMatch] };
      }
    }
    const explicitVersions = Object.keys(versions).filter(candidate => candidate !== '0.0.0');
    if (explicitVersions.length > 0 || options?.exactVersionMatch) return null;
  }
  if (Object.hasOwn(versions, '0.0.0')) {
    return { canonical, matchedVersion: '0.0.0', ...versions['0.0.0'] };
  }
  const availableVersions = Object.keys(versions);
  if (availableVersions.length === 1) {
    const only = availableVersions[0];
    return { canonical, matchedVersion: only, ...versions[only] };
  }
  return null;
}

export function evaluateSupportedProfilePolicy(
  resource: unknown,
  profileUrl: string,
  config: ValidationPackPolicyConfig | undefined,
): ValidationIssue | null {
  if (!config) return null;
  const resourceType = isFhirResource(resource) ? resource.resourceType : 'Unknown';
  const declared = extractDeclaredProfiles(resource);
  const baseProfileUrl = `http://hl7.org/fhir/StructureDefinition/${resourceType}`;

  if (config.policy.requireDeclaredProfile && declared.length === 0 && (!profileUrl || profileUrl === baseProfileUrl)) {
    return createValidationIssue({
      code: 'validation-pack-profile-required',
      path: `${resourceType}.meta.profile`,
      resourceType,
      profile: profileUrl,
      severityOverride: 'error',
      aspectOverride: 'profile',
      ruleId: `pack:${config.packId}:require-declared-profile`,
      customMessage: `FHIR resources without a referenced profile in meta.profile are unsupported by validation module '${config.packId}' (${config.packVersion})`,
      details: {
        reason: 'missing-declared-profile',
        state: 'incomplete',
        packId: config.packId,
        packVersion: config.packVersion,
      },
    });
  }

  if (config.policy.unknownProfilePolicy !== 'unsupported') return null;
  const supported = config.supportedProfiles;
  if (!supported || Object.keys(supported).length === 0) return null;
  const candidates = declared.length > 0 ? declared : [profileUrl];
  const exactVersionMatch = config.policy.supportedProfileVersionMatch === 'exact';
  if (candidates.some(candidate => matchSupportedProfileVersion(candidate, supported, { exactVersionMatch }) !== null)) {
    return null;
  }

  return createUnsupportedProfileIssue(resource, profileUrl, {
    packId: config.packId,
    packVersion: config.packVersion,
  });
}

export function createUnsupportedProfileIssue(
  resource: unknown,
  profileUrl: string,
  pack: { packId: string; packVersion: string },
): ValidationIssue {
  const resourceType = isFhirResource(resource) ? resource.resourceType : 'Unknown';
  const declared = extractDeclaredProfiles(resource);
  const effectiveProfile = profileUrl || declared[0] || `http://hl7.org/fhir/StructureDefinition/${resourceType}`;
  return createValidationIssue({
    code: 'validation-pack-unsupported-profile',
    path: `${resourceType}.meta.profile`,
    resourceType,
    profile: effectiveProfile,
    severityOverride: 'error',
    aspectOverride: 'profile',
    ruleId: `pack:${pack.packId}:supported-profile`,
    customMessage: `Profile '${effectiveProfile}' is not supported by validation module '${pack.packId}' (${pack.packVersion})`,
    details: {
      reason: 'unsupported-profile',
      state: 'unsupported',
      packId: pack.packId,
      packVersion: pack.packVersion,
      declaredProfiles: declared,
    },
  });
}

export function matchesPackSelector(
  selector: CompiledPackSelector | undefined,
  supportedProfiles: CompiledValidationPack['supportedProfiles'],
  resource: unknown,
): boolean {
  if (!isFhirResource(resource)) return false;
  const declared = extractDeclaredProfiles(resource);

  if (Object.keys(supportedProfiles).length > 0) {
    if (declared.some(profile => matchSupportedProfileVersion(profile, supportedProfiles) !== null)) {
      return true;
    }
  }
  if (!selector) return false;
  if (selector.matchAll) return true;

  if (selector.profileCanonicals?.length) {
    const allowed = new Set(selector.profileCanonicals);
    if (declared.some(profile => allowed.has(profile) || allowed.has(profile.split('|', 1)[0]))) {
      return true;
    }
  }
  if (selector.profilePrefixes?.length) {
    if (declared.some(profile => selector.profilePrefixes!.some(prefix => profile.startsWith(prefix)))) {
      return true;
    }
  }
  if (selector.resourceTypes?.length && selector.resourceTypes.includes(resource.resourceType)) {
    return true;
  }
  return false;
}

export interface PackRoutingOptions {
  /** Override business date (`YYYY-MM-DD`) for time-travel / effective-date simulation. */
  validationDateOverride?: string;
  /** Enclosing Bundle used when a supported profile declares `dateScope: 'enclosing-bundle'`. */
  enclosingBundle?: unknown;
}

/**
 * Resolve all eligible dependencyLists for a resource according to gematik RefV
 * semantics (supportedProfiles + creationDateLocator + validFrom/validTill).
 * Multiple eligible lists use OR semantics: valid if >= 1 list validates cleanly.
 */
export function resolveCandidateDependencyLists(
  pack: CompiledValidationPack,
  resource: unknown,
  options?: PackRoutingOptions,
): {
  status: 'matched' | 'unsupported' | 'outside-validity';
  dependencyLists: CompiledDependencyList[];
  businessDate?: string | null;
  matchedProfile?: string;
} {
  const overrideDate = options?.validationDateOverride;
  if (overrideDate !== undefined && !isCalendarDate(overrideDate)) {
    throw new Error(`Invalid validationDateOverride '${overrideDate}': expected YYYY-MM-DD`);
  }
  const ignoreValidityPeriod = pack.policy.profileValidityPeriodCheckStrategy === 'ignore';
  const filterByDate = (candidates: CompiledDependencyList[], businessDate: string) =>
    candidates.filter(dep => (!dep.validFrom || businessDate >= dep.validFrom) && (!dep.validTill || businessDate <= dep.validTill));

  const depById = new Map(pack.dependencyLists.map(dep => [dep.id, dep]));
  const supported = pack.supportedProfiles;
  if (Object.keys(supported).length === 0) {
    if (ignoreValidityPeriod || !overrideDate || !pack.dependencyLists.some(dep => dep.validFrom || dep.validTill)) {
      return { status: 'matched', dependencyLists: [...pack.dependencyLists] };
    }
    const inWindow = filterByDate([...pack.dependencyLists], overrideDate);
    return inWindow.length === 0
      ? { status: 'outside-validity', dependencyLists: [], businessDate: overrideDate }
      : { status: 'matched', dependencyLists: inWindow, businessDate: overrideDate };
  }

  const declared = extractDeclaredProfiles(resource);
  if (declared.length === 0 && pack.policy.requireDeclaredProfile) {
    return { status: 'matched', dependencyLists: pack.dependencyLists.slice(0, 1) };
  }

  const exactVersionMatch = pack.policy.supportedProfileVersionMatch === 'exact';
  for (const profile of declared) {
    const match = matchSupportedProfileVersion(profile, supported, { exactVersionMatch });
    if (!match) continue;
    const candidates = match.dependencyLists
      .map(id => depById.get(id))
      .filter((entry): entry is CompiledDependencyList => entry !== undefined);
    if (candidates.length === 0) {
      return { status: 'outside-validity', dependencyLists: [], businessDate: overrideDate ?? null, matchedProfile: profile };
    }
    if (ignoreValidityPeriod) {
      return { status: 'matched', dependencyLists: candidates, matchedProfile: profile };
    }
    const hasDatedLists = candidates.some(dep => dep.validFrom || dep.validTill);
    if (!match.creationDateLocator && (!overrideDate || !hasDatedLists)) {
      return { status: 'matched', dependencyLists: candidates, matchedProfile: profile };
    }
    const dateEvaluationRoot = match.dateScope === 'enclosing-bundle'
      && isFhirResource(resource)
      && resource.resourceType !== 'Bundle'
      ? options?.enclosingBundle
      : resource;
    const businessDate = overrideDate
      ?? (match.creationDateLocator
        ? evaluateCreationDateLocator(dateEvaluationRoot, match.creationDateLocator, pack.fhirVersion, pack.timeZone)
        : null);
    if (!businessDate) {
      return { status: 'matched', dependencyLists: candidates, businessDate: null, matchedProfile: profile };
    }
    const inWindow = filterByDate(candidates, businessDate);
    if (inWindow.length === 0) {
      return { status: 'outside-validity', dependencyLists: [], businessDate, matchedProfile: profile };
    }
    return { status: 'matched', dependencyLists: inWindow, businessDate, matchedProfile: profile };
  }

  return pack.policy.unknownProfilePolicy === 'unsupported' || (declared.length > 0 && pack.sourceFormat.startsWith('gematik-refv-'))
    ? { status: 'unsupported', dependencyLists: [] }
    : { status: 'matched', dependencyLists: [...pack.dependencyLists] };
}

function extractDeclaredProfiles(resource: unknown): string[] {
  if (!isFhirResource(resource) || !isRecord(resource.meta) || !Array.isArray(resource.meta.profile)) {
    return [];
  }
  return resource.meta.profile.filter((entry): entry is string => typeof entry === 'string');
}

function evaluateCreationDateLocator(
  resource: unknown,
  expression: string,
  fhirVersion: 'R4' | 'R5' | 'R6',
  timeZone: string,
): string | null {
  if (!isFhirResource(resource)) return null;
  if (!checkFhirpathSandbox(expression).ok) return null;
  try {
    const compiled = fhirpath.compile(expression, getFhirPathModel(fhirVersion), { async: false });
    const values = compiled(new FhirPathDecimalInput(fhirVersion).project(resource), {}, { traceFn() {} });
    if (!Array.isArray(values) || values.length !== 1) return null;
    return profileBusinessDate(values[0], timeZone);
  } catch {
    return null;
  }
}

/**
 * The business date is read from the resource (e.g. `authoredOn`, or `birthDate`
 * for some locators), so it is clinical content and stays out of issue output.
 */
export function formatOutsideValidityMessage(
  pack: { id: string; version: string },
  businessDate: string | null | undefined,
): string {
  const subject = businessDate ? 'Resource business date' : 'Resource business date (not determinable)';
  return `${subject} is outside all valid dependencyList periods of pack '${pack.id}' (${pack.version})`;
}

export function createOutsideValidityIssue(
  resource: unknown,
  pack: Pick<CompiledValidationPack, 'id' | 'version'>,
  businessDate: string | null | undefined,
): ValidationIssue {
  const resourceType = isFhirResource(resource) ? resource.resourceType : 'Resource';
  return createValidationIssue({
    code: 'validation-pack-outside-validity',
    path: `${resourceType}.meta.profile`,
    resourceType,
    severityOverride: 'error',
    aspectOverride: 'profile',
    ruleId: `pack:${pack.id}:validity-period`,
    customMessage: formatOutsideValidityMessage(pack, businessDate),
    details: {
      reason: 'outside-validity-period',
      state: 'outside-validity',
      packId: pack.id,
      packVersion: pack.version,
      businessDateResolved: Boolean(businessDate),
    },
  });
}

export function createPackRoutingRejectionIssue(
  status: 'outside-validity' | 'unsupported',
  resource: unknown,
  pack: Pick<CompiledValidationPack, 'id' | 'version' | 'fhirVersion' | 'policy' | 'supportedProfiles'>,
  options?: { businessDate?: string | null; profileUrl?: string },
): ValidationIssue {
  if (status === 'outside-validity') {
    return createOutsideValidityIssue(resource, pack, options?.businessDate);
  }
  const resourceType = isFhirResource(resource) ? resource.resourceType : 'Resource';
  const declared = extractDeclaredProfiles(resource);
  const effectiveProfile = options?.profileUrl ?? declared[0] ?? `http://hl7.org/fhir/StructureDefinition/${resourceType}`;
  const policyIssue = evaluateSupportedProfilePolicy(resource, effectiveProfile, {
    packId: pack.id,
    packVersion: pack.version,
    fhirVersion: pack.fhirVersion,
    policy: pack.policy,
    supportedProfiles: pack.supportedProfiles,
  });
  return policyIssue ?? createUnsupportedProfileIssue(resource, effectiveProfile, {
    packId: pack.id,
    packVersion: pack.version,
  });
}

export function evaluateTopLevelPackPrecheck(
  resource: Record<string, unknown> & { resourceType: string },
  effectiveProfileUrl: string,
  config: ValidationPackPolicyConfig,
): { issue: ValidationIssue; fallbackAspect: 'structural' | 'profile' } | null {
  const encodingIssue = checkAcceptedEncoding(getResourceRawFormat(resource), config, resource.resourceType);
  if (encodingIssue) return { issue: encodingIssue, fallbackAspect: 'structural' };
  const unsupported = evaluateSupportedProfilePolicy(resource, effectiveProfileUrl, config);
  if (unsupported) return { issue: unsupported, fallbackAspect: 'profile' };
  return null;
}
