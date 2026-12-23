import { computeValidationIssueId, type ProfileApplicationSource, type ValidationIssue, type EngineValidationSettings as ValidationSettings } from '@records-fhir/validation-types';
import type { AdvisorRule } from '../advisor/index.js';
import { BatchValidationAbortedError, type AppliedProfileBasis } from './batch-validator.js';
import { withoutSupersededSliceMinimums } from './bundle-document-context.js';
import { matchCodeInferredProfile, type CodeInferredProfileMatch } from './code-inferred-profiles.js';
import { withIssueSchemaVersion, type EngineFhirVersion } from './context-questionnaire-resolution.js';
import { MultiAspectResourcePreparation, type MultiAspectResourceContext } from './multi-aspect-resource-preparation.js';
import { getImplementationGuideGlobalProfiles, type SupportingResourceRegistry } from './implementation-guide-conformance.js';
import { appendContainedResourceValidationResults, createMultiAspectRunner, executeSelectedAspects } from './multi-aspect-aspect-execution.js';
import { appendBundleEntryValidationResults, appendUnresolvedDeclaredProfileWarnings, validateDeclaredProfiles, validateProfileSelection, type MultiAspectDeps } from './multi-aspect-bundle-entry-validation.js';
import { createOfflineProfileConformanceReuse, createProfileConformanceCheck, createProfileConformanceCycleTracker, projectSemanticAspectResult, resolveSemanticAspectPlan, runWithProfileConformanceCycle, type SemanticAspectPlan } from './multi-aspect-profile-conformance.js';
import { annotateIssueCausalEvidence, issueCausalBasis } from './multi-aspect-target-profile-conformance.js';
import { collectParametersEmbeddedResources, rebaseParametersEmbeddedIssue } from './parameters-resource-validation.js';
import type { StructureDefinition } from './structure-definition-types.js';
import { dedupeExactIssues } from './validation-issue-dedupe.js';
import { applyDeclaredProfileAttribution, computeIssueIdentity, getDeclaredProfiles, getPrimaryDeclaredProfile, isBestPracticeIssue, normalizeIssuesByAspect, relabelProfileImposedIssue, resolveDeclaredProfileSubstitution, withProfileProvenanceDetails, type AspectResult, type MultiAspectValidateResult, type ValidateOneFn } from './validation-utils.js';
import { isCustomRuleReleaseModelCoherent, type CustomRuleSelectedRelease } from '../custom-rules/applicability.js';
import { applyProfilePinToCanonical } from '../package/canonical-pin-context.js';
import { createReferenceResourceFetcher } from '../reference/reference-resource-fetcher.js';
import { governValidationIssues, isForPublication, resolveStrictnessConfig } from '../strictness/index.js';
import { awaitAllDrained } from '../utils/sensitive-logging-metadata.js';
import { withProfileReferenceInventorySnapshot } from '../validation-dependency-snapshot.js';
import type { ValidationPackPolicyConfig } from '../validation-pack/validation-pack-routing.js';
import { ReferenceTargetValidator } from '../validators/reference-target-validator.js';
import { SDFHIRPathExecutor } from '../validators/sd-fhirpath-executor.js';
import type { ReferenceResolver } from '../validators/slicing-validator.js';
import { resolveValueSetPackageDirectories } from '../validators/valueset-package-resource-access.js';

export const CODE_INFERRED_SIGNPOST_CODE = 'profile-code-inferred-signpost';

const CODE_SYSTEM_DISPLAY_NAMES: Record<string, string> = {
  'http://loinc.org': 'LOINC',
  'http://snomed.info/sct': 'SNOMED CT',
};

/**
 * Display names mirror the HL7 reference validator's signpost wording; the
 * fhir-test-cases java outcomes are the source of truth for the observed set
 * (vitalspanel and headcircum have no upstream fixture and follow the pattern).
 */
const INFERRED_PROFILE_DISPLAY_NAMES: Record<string, string> = {
  'http://hl7.org/fhir/StructureDefinition/vitalspanel': 'Vital Signs Panel',
  'http://hl7.org/fhir/StructureDefinition/resprate': 'Respiratory Rate',
  'http://hl7.org/fhir/StructureDefinition/heartrate': 'Heart rate',
  'http://hl7.org/fhir/StructureDefinition/oxygensat': 'Oxygen saturation',
  'http://hl7.org/fhir/StructureDefinition/bodytemp': 'Body temperature',
  'http://hl7.org/fhir/StructureDefinition/bodyheight': 'Body height',
  'http://hl7.org/fhir/StructureDefinition/headcircum': 'Head circumference',
  'http://hl7.org/fhir/StructureDefinition/bodyweight': 'Body weight',
  'http://hl7.org/fhir/StructureDefinition/bmi': 'Body mass index',
  'http://hl7.org/fhir/StructureDefinition/bp': 'Blood pressure systolic and diastolic',
};

/**
 * The applied profile counts as code-inferred only when nothing else selected
 * it: a declared meta.profile (or an explicit run profile, which callers must
 * exclude before the profile URL reaches this check) takes precedence.
 */
export function resolveCodeInferredProfileMatch(
  resource: unknown,
  appliedProfileUrl: string,
  profileSource?: ProfileApplicationSource,
): CodeInferredProfileMatch | null {
  if (profileSource !== undefined && profileSource !== 'code-inferred') return null;
  const match = matchCodeInferredProfile(resource);
  if (!match || match.profileUrl !== appliedProfileUrl.split('|')[0]) return null;
  if (profileSource === undefined && getPrimaryDeclaredProfile(resource)) return null;
  return { ...match, profileUrl: appliedProfileUrl };
}

export function createCodeInferredProfileSignpostIssue(
  match: CodeInferredProfileMatch,
): ValidationIssue {
  const profileName = INFERRED_PROFILE_DISPLAY_NAMES[match.profileUrl] ?? match.profileUrl;
  const systemName = CODE_SYSTEM_DISPLAY_NAMES[match.system] ?? match.system;
  const issue: ValidationIssue = {
    aspect: 'profile',
    severity: 'info',
    code: CODE_INFERRED_SIGNPOST_CODE,
    message: `Validate Observation against the ${profileName} profile (${match.profileUrl}) `
      + `which is required by the FHIR specification because the ${systemName} code ${match.code} was found`,
    path: 'Observation',
    profile: match.profileUrl,
    details: withProfileProvenanceDetails(undefined, codeInferredProvenance(match)),
    timestamp: new Date(),
  };
  return { ...issue, id: computeIssueIdentity(issue) };
}

/**
 * Re-home findings produced by validating against a code-inferred profile.
 * The base-SD substitution otherwise surfaces profile-imposed minimums as
 * "structural" claims that read as base-spec statements. Only the aspect
 * label and the attribution metadata change — never the finding or severity.
 */
export function applyCodeInferredProfileAttribution(
  issues: ValidationIssue[],
  match: CodeInferredProfileMatch,
): ValidationIssue[] {
  return issues.map(issue => attributeIssue(issue, match));
}

/**
 * Multi-aspect variant: relabels issues in place across the collected aspect
 * buckets and appends the signpost to the profile bucket. Result assembly
 * re-buckets by each issue's own aspect field, so no manual moves are needed.
 */
export function applyCodeInferredAttributionToAspectResults(
  collectedAspects: AspectResult[],
  match: CodeInferredProfileMatch,
  fhirVersion: EngineFhirVersion,
): void {
  const profileResult = collectedAspects.find(result => result.aspect === 'profile');
  if (!profileResult) return;
  for (const result of collectedAspects) {
    result.issues = applyCodeInferredProfileAttribution(result.issues, match);
    if (result.evidenceIssues) {
      result.evidenceIssues = applyCodeInferredProfileAttribution(result.evidenceIssues, match);
    }
  }
  const signpost = withIssueSchemaVersion(createCodeInferredProfileSignpostIssue(match), fhirVersion);
  profileResult.issues = [...profileResult.issues, signpost];
  if (profileResult.evidenceIssues) {
    profileResult.evidenceIssues = [...profileResult.evidenceIssues, signpost];
  }
}

function attributeIssue(issue: ValidationIssue, match: CodeInferredProfileMatch): ValidationIssue {
  if (issue.profile && issue.profile !== match.profileUrl) return issue;
  if (isBestPracticeIssue(issue)) return issue;
  return relabelProfileImposedIssue(issue, match.profileUrl, codeInferredProvenance(match));
}

function codeInferredProvenance(match: CodeInferredProfileMatch): Record<string, unknown> {
  return {
    profileSource: 'code-inferred',
    inferredProfileUrl: match.profileUrl,
    inferredFromSystem: match.system,
    inferredFromCode: match.code,
  };
}

const IMPOSE_PROFILE = 'http://hl7.org/fhir/StructureDefinition/structuredefinition-imposeProfile';

/**
 * R4 mandates a core Observation profile whenever a vital-sign code is
 * present, and the reference validator applies it *beside* whatever the
 * resource declares rather than instead of it — its expected outcome for
 * `obs-vs-1` carries the `bp` error although the resource declares
 * `average-smbp`. Applying only the declared profile hid every mandated
 * constraint behind one `meta.profile` line: an Observation carrying LOINC
 * 8480-6 and declaring `vitalsigns` never had `bp`'s required components
 * checked and reported nothing at all.
 *
 * The extra pass cannot recurse. Its own applied profile is the mandated one,
 * so the lookup below returns null the second time round.
 */
export function mandatedProfileBeside(
  resource: unknown,
  appliedProfileUrl: string | undefined,
): string | null {
  const mandated = matchCodeInferredProfile(resource);
  if (!mandated) return null;
  if (!appliedProfileUrl) return null;
  if (canonicalWithoutVersion(appliedProfileUrl) === canonicalWithoutVersion(mandated.profileUrl)) return null;
  // A pinned mandated profile in the prepared resource must not re-enter as an unpinned pass.
  return getDeclaredProfiles(resource).find(reference => reference.includes('|')
    && canonicalWithoutVersion(reference) === mandated.profileUrl) ?? mandated.profileUrl;
}

/**
 * A profile can impose others on every resource that conforms to it
 * (Finland's kanta-document-metadata-profile imposes the agent roles of
 * kanta-document-other-metadata-profile); the reference validator applies
 * them beside it, as it does a mandated profile.
 */
export function imposedProfilesBeside(
  structureDef: Pick<StructureDefinition, 'extension'> | undefined,
  appliedProfileUrl: string | undefined,
): string[] {
  return (structureDef?.extension ?? [])
    .filter(extension => extension.url === IMPOSE_PROFILE && typeof extension.valueCanonical === 'string')
    .map(extension => extension.valueCanonical as string)
    .filter(url => canonicalWithoutVersion(url) !== canonicalWithoutVersion(appliedProfileUrl ?? ''));
}

/**
 * What the mandated pass contributes: the conformance failures against the
 * mandated profile that the applied profile did not already report.
 *
 * Only structure and profile conformance that originally failed. Both
 * passes walk the whole resource, so the second one also re-reports every
 * code, reference and metadata observation — under a different profile, whose
 * bindings carry different strengths, so the repeat arrives at a different
 * severity and the two then compete in the resource-tree deduplication. What
 * the mandated profile adds over the declared one is its structure.
 */
export interface MandatedProfileAdditionsOptions {
  /**
   * True when the primary pass validated only against the base resource
   * StructureDefinition (for example after falling back from an unresolved
   * `meta.profile`). In that case no specialized profile supplied competing
   * bindings, so the mandated profile's ValueSet binding warnings/errors apply.
   */
  includeTerminologyBindings?: boolean;
}

export function isBaseResourceStructureDefinition(
  structureDef: Pick<StructureDefinition, 'url'> | undefined,
  resourceType: unknown,
): boolean {
  if (typeof resourceType !== 'string' || resourceType.length === 0 || !structureDef?.url) return false;
  return canonicalWithoutVersion(structureDef.url) === `http://hl7.org/fhir/StructureDefinition/${resourceType}`;
}

export function mandatedProfileAdditions(
  alreadyReported: readonly ValidationIssue[],
  mandatedIssues: readonly ValidationIssue[],
  mandatedProfileUrl: string,
  options: MandatedProfileAdditionsOptions = {},
): ValidationIssue[] {
  const reported = new Set(alreadyReported);
  const byDisposition = new Map<string, ValidationIssue[]>();
  const includeBindings = options.includeTerminologyBindings === true;
  const acceptedMandated = mandatedIssues.filter(issue =>
    isProfileConformanceFailure(issue)
    || (includeBindings && isMandatedTerminologyBindingIssue(issue)));
  for (const issue of [...alreadyReported, ...acceptedMandated]) {
    const disposition = issue.disposition ?? 'active';
    const group = byDisposition.get(disposition) ?? [];
    group.push(issue);
    byDisposition.set(disposition, group);
  }
  return [...byDisposition.values()].flatMap(dedupeExactIssues)
    .filter(issue => !reported.has(issue))
    .map(issue => issue.profile ? issue : { ...issue, profile: mandatedProfileUrl });
}

function isProfileConformanceFailure(issue: ValidationIssue): boolean {
  // Strictness and advisor policy have already run in a multi-aspect session.
  const severity = issue.rawSeverity ?? issue.severity;
  if (severity !== 'error' && severity !== 'fatal') return false;
  return issue.aspect === 'structural' || issue.aspect === 'profile';
}

function isMandatedTerminologyBindingIssue(issue: ValidationIssue): boolean {
  const severity = issue.rawSeverity ?? issue.severity;
  if (severity !== 'error' && severity !== 'fatal' && severity !== 'warning') return false;
  return issue.aspect === 'terminology'
    && typeof issue.code === 'string'
    && issue.code.startsWith('terminology-binding-');
}

function canonicalWithoutVersion(url: string): string {
  return url.split('|')[0];
}

/**
 * The multi-aspect side of the mandated-profile pass; see
 * `mandated-profile-pass.ts` for why a declared profile does not replace the
 * one the resource's code requires, nor the ones the applied profile imposes.
 */
export async function appendMandatedProfileValidationResults(
  resource: Record<string, unknown>,
  appliedProfileUrl: string | undefined,
  fhirVersion: 'R4' | 'R5' | 'R6',
  recursionDepth: number,
  validateOne: ValidateOneFn,
  collectedAspects: AspectResult[],
  enclosingBundle: Record<string, unknown> | undefined,
  shouldStop: (() => boolean) | undefined,
  containingResource?: Record<string, unknown>,
  appliedStructureDef?: Pick<StructureDefinition, 'url' | 'version' | 'extension'>,
  supportingResources?: SupportingResourceRegistry,
): Promise<void> {
  // An imposed canonical resolves as the imposing IG was published against
  // it: CH Lab Report imposes EU Laboratory's result profile in 0.1.1, whose
  // component value slicing is open, not in the newest installed release.
  const imposed = await Promise.all(imposedProfilesBeside(appliedStructureDef, appliedProfileUrl).map(url =>
    applyProfilePinToCanonical(resolveValueSetPackageDirectories(), appliedStructureDef ?? {}, url, fhirVersion)));
  const appliedBase = (appliedProfileUrl ?? '').split('|')[0];
  const igGlobals = typeof resource.resourceType === 'string'
    ? getImplementationGuideGlobalProfiles(resource.resourceType, supportingResources)
      .filter(url => url.split('|')[0] !== appliedBase)
    : [];
  const besideProfiles = new Set([mandatedProfileBeside(resource, appliedProfileUrl), ...imposed, ...igGlobals]
    .filter((url): url is string => Boolean(url)));
  const includeTerminologyBindings = isBaseResourceStructureDefinition(appliedStructureDef, resource.resourceType);
  for (const profileUrl of besideProfiles) {
    await appendBesideProfileResults(profileUrl, resource, fhirVersion, recursionDepth, validateOne,
      collectedAspects, enclosingBundle, shouldStop, containingResource, includeTerminologyBindings);
  }
}

async function appendBesideProfileResults(
  mandatedProfileUrl: string,
  resource: Record<string, unknown>,
  fhirVersion: 'R4' | 'R5' | 'R6',
  recursionDepth: number,
  validateOne: ValidateOneFn,
  collectedAspects: AspectResult[],
  enclosingBundle: Record<string, unknown> | undefined,
  shouldStop: (() => boolean) | undefined,
  containingResource?: Record<string, unknown>,
  includeTerminologyBindings = false,
): Promise<void> {
  if (shouldStop?.()) throw new BatchValidationAbortedError();
  const mandated = await validateOne(
    resource,
    mandatedProfileUrl,
    fhirVersion,
    recursionDepth,
    enclosingBundle,
    true,
    containingResource,
    true,
  );
  if (shouldStop?.()) throw new BatchValidationAbortedError();

  const alreadyReported = collectedAspects.flatMap(aspect => aspect.issues);
  const alreadyRecorded = collectedAspects.flatMap(aspect => aspect.evidenceIssues ?? aspect.issues);
  const additionOptions = includeTerminologyBindings ? { includeTerminologyBindings: true } : undefined;
  for (const aspect of mandated.aspects) {
    const additions = mandatedProfileAdditions(alreadyReported, withoutSupersededSliceMinimums(aspect.issues, alreadyReported), mandatedProfileUrl, additionOptions);
    const evidence = mandatedProfileAdditions(alreadyRecorded, withoutSupersededSliceMinimums(aspect.evidenceIssues ?? aspect.issues, alreadyRecorded), mandatedProfileUrl, additionOptions);
    if (additions.length === 0 && evidence.length === 0) continue;
    alreadyReported.push(...additions);
    alreadyRecorded.push(...evidence);
    mergeIntoAspect(collectedAspects, aspect, additions, evidence);
  }
}

function mergeIntoAspect(
  collectedAspects: AspectResult[],
  aspect: AspectResult,
  additions: ValidationIssue[],
  evidence: ValidationIssue[],
): void {
  const breaks = additions.some(issue => issue.severity === 'error' || issue.severity === 'fatal');
  const existing = collectedAspects.find(candidate => candidate.aspect === aspect.aspect);
  if (existing) {
    existing.evidenceIssues ??= [...existing.issues];
    existing.issues.push(...additions);
    existing.evidenceIssues.push(...evidence);
    existing.validationTime += aspect.validationTime;
    if (breaks) existing.isValid = false;
    return;
  }
  collectedAspects.push({ ...aspect, issues: additions, evidenceIssues: evidence, isValid: !breaks });
}

/**
 * Multi-aspect twin of validateParametersResourceTree: validates every
 * resource embedded in Parameters.parameter[].resource (including nested
 * part[].resource) and folds the rebased issues into the parent's aspect
 * buckets, mirroring the contained-resource handling.
 */
export async function appendParametersResourceValidationResults(
  parentResource: Record<string, unknown>,
  fhirVersion: 'R4' | 'R5' | 'R6',
  recursionDepth: number,
  validateOne: ValidateOneFn,
  parentAspects: AspectResult[],
  enclosingBundle: Record<string, unknown> | undefined,
  shouldStop: (() => boolean) | undefined,
  structureDef?: StructureDefinition,
): Promise<void> {
  const embeddedResources = collectParametersEmbeddedResources(parentResource, structureDef);
  if (embeddedResources.length === 0) return;

  const results = await awaitAllDrained(embeddedResources.map(async embedded => {
    if (shouldStop?.()) throw new BatchValidationAbortedError();
    const additionalProfiles = embedded.requiredProfileUrl
      ? [...new Set([...getDeclaredProfiles(embedded.resource), embedded.requiredProfileUrl])]
      : undefined;
    const result = additionalProfiles
      ? await validateProfileSelection(
        validateOne,
        shouldStop,
        additionalProfiles,
        embedded.resource,
        embedded.profileUrl,
        fhirVersion,
        recursionDepth + 1,
        enclosingBundle,
        false,
        parentResource,
      )
      : await validateDeclaredProfiles(
        validateOne,
        shouldStop,
        embedded.resource,
        embedded.profileUrl,
        fhirVersion,
        recursionDepth + 1,
        enclosingBundle,
        false,
        // The Parameters groups its resources; they resolve each other's references.
        parentResource,
      );
    if (shouldStop?.()) throw new BatchValidationAbortedError();
    return { ...embedded, result };
  }));

  for (const embedded of results) {
    for (const childAspect of embedded.result.aspects) {
      if (childAspect.aspect === 'metadata') continue;
      const rebase = (issues: ValidationIssue[]) => issues.map(issue => {
        const rebased = rebaseParametersEmbeddedIssue(issue, embedded.pathPrefix, embedded.resource);
        return { ...rebased, id: computeValidationIssueId(rebased) };
      });
      const rebasedIssues = rebase(childAspect.issues);
      const rebasedEvidence = rebase(childAspect.evidenceIssues ?? childAspect.issues);
      const embeddedType = typeof embedded.resource.resourceType === 'string' ? embedded.resource.resourceType : '';
      const rebasedBindings = (childAspect.bindingEvidence ?? []).map(entry => ({
        ...entry,
        path: embeddedType && entry.path.startsWith(`${embeddedType}.`)
          ? `${embedded.pathPrefix}.${entry.path.slice(embeddedType.length + 1)}`
          : `${embedded.pathPrefix}.${entry.path}`,
      }));
      if (rebasedIssues.length === 0 && rebasedEvidence.length === 0 && rebasedBindings.length === 0) continue;

      let parentAspect = parentAspects.find(aspect => aspect.aspect === childAspect.aspect);
      if (!parentAspect) {
        parentAspect = { aspect: childAspect.aspect, issues: [], evidenceIssues: [], validationTime: 0, isValid: true };
        parentAspects.push(parentAspect);
      }
      parentAspect.evidenceIssues ??= [...parentAspect.issues];
      parentAspect.issues.push(...rebasedIssues);
      parentAspect.evidenceIssues.push(...rebasedEvidence);
      if (rebasedBindings.length > 0) {
        parentAspect.bindingEvidence = [...(parentAspect.bindingEvidence ?? []), ...rebasedBindings];
      }
      parentAspect.validationTime += childAspect.validationTime;
      parentAspect.isValid = parentAspect.issues.every(issue =>
        issue.severity !== 'error' && issue.severity !== 'fatal'
      );
    }
  }
}

/**
 * Settings predicates that decide whether an optional validation pass runs.
 *
 * They live in a leaf module because every fan-out path has to agree on them:
 * a path that answers one of these differently produces different findings for
 * the same resource and the same settings.
 */

export function shouldValidateBundleEntryResources(settings?: ValidationSettings): boolean {
  return settings?.recursiveReferenceValidation?.validateBundleEntries !== false;
}

export function shouldValidateBestPractices(settings?: ValidationSettings): boolean {
  return settings?.enableBestPracticeChecks !== false;
}

/**
 * Tenant custom rules run only when the tenant switched them on. The setting
 * defaults to false in both the settings defaults and the database column, so
 * a path that skips this check applies tenant policy nobody enabled.
 */
export function shouldRunCustomRules(settings?: ValidationSettings): boolean {
  return settings?.autoApplyCustomRules === true;
}

interface MultiAspectSessionRunnerOptions {
  collectedAspects: AspectResult[];
  attributeIssues?: (issues: ValidationIssue[], executor: string) => ValidationIssue[];
  fhirVersion: 'R4' | 'R5' | 'R6';
  profileUrl: string;
  throwIfStopped: () => void;
}

/** Owns settings-derived execution and result policy for one validation session. */
export class MultiAspectSessionPolicy {
  private readonly strictnessConfig: ReturnType<typeof resolveStrictnessConfig>;
  private readonly advisorRules: AdvisorRule[];
  private readonly bestPracticeSeverity: ValidationSettings['bestPracticeSeverity'];
  private readonly forPublication: boolean;
  readonly validateBundleEntries: boolean;
  readonly runCustomRules: boolean;

  constructor(
    private readonly settings: ValidationSettings | undefined,
    private readonly validationPackPolicy?: ValidationPackPolicyConfig,
  ) {
    this.strictnessConfig = resolveStrictnessConfig(settings);
    this.advisorRules = settings?.advisorRules ?? [];
    this.bestPracticeSeverity = settings?.bestPracticeSeverity;
    this.forPublication = isForPublication(settings);
    this.validateBundleEntries = shouldValidateBundleEntryResources(settings);
    this.runCustomRules = shouldRunCustomRules(settings);
  }

  createRunner(options: MultiAspectSessionRunnerOptions): ReturnType<typeof createMultiAspectRunner> {
    return createMultiAspectRunner({
      advisorRules: this.advisorRules,
      attributeIssues: options.attributeIssues,
      aspectSeverityFor: this.strictnessConfig.aspectSeverityFor,
      bestPracticeSeverity: this.bestPracticeSeverity,
      collectedAspects: options.collectedAspects,
      fhirVersion: options.fhirVersion,
      forPublication: this.forPublication,
      profileUrl: options.profileUrl,
      strictness: this.strictnessConfig.strictness,
      throwIfStopped: options.throwIfStopped,
      validationPackPolicy: this.validationPackPolicy,
    });
  }

  buildResult(
    collectedAspects: AspectResult[],
    structureDef: StructureDefinition,
    profileFallbackIssue: ValidationIssue | null,
    fhirVersion?: 'R4' | 'R5' | 'R6',
    resource?: unknown,
  ): MultiAspectValidateResult {
    const aspects = normalizeIssuesByAspect(collectedAspects, structureDef, fhirVersion);
    if (profileFallbackIssue) {
      const profileAspect = aspects.find(aspect => aspect.aspect === 'profile');
      if (profileAspect) profileAspect.isValid = false;
    }
    const basis = fhirVersion && resource !== undefined
      ? issueCausalBasis(resource, structureDef, fhirVersion, this.settings)
      : undefined;
    return {
      isValid: aspects.every(aspect => aspect.isValid),
      aspects: basis ? aspects.map(aspect => ({
        ...aspect,
        issues: annotateIssueCausalEvidence(aspect.issues, basis),
        ...(aspect.evidenceIssues ? { evidenceIssues: annotateIssueCausalEvidence(aspect.evidenceIssues, basis) } : {}),
      })) : aspects,
      structureDef,
    };
  }

  applyProfileIssuePolicies(issues: ValidationIssue[]): {
    resultIssues: ValidationIssue[]; evidenceIssues: ValidationIssue[];
  } {
    return governValidationIssues(issues, {
      advisorRules: this.advisorRules,
      aspectSeverityFor: this.strictnessConfig.aspectSeverityFor,
      bestPracticeSeverity: this.bestPracticeSeverity,
      fallbackAspect: 'profile',
      forPublication: this.forPublication,
      strictness: this.strictnessConfig.strictness,
      validationPackPolicy: this.validationPackPolicy,
    });
  }
}

/** Resolve attribution before severity caps and aspect-scoped advisor rules. */
export function createAspectIssueAttribution(
  context: MultiAspectResourceContext,
  profileFallbackIssue: ValidationIssue | null,
  profileSource?: ProfileApplicationSource,
): (issues: ValidationIssue[], executor: string) => ValidationIssue[] {
  if (profileFallbackIssue) return issues => issues;
  const inferred = resolveCodeInferredProfileMatch(context.resource, context.profileUrl, profileSource);
  if (inferred) return (issues, executor) => [
    ...applyCodeInferredProfileAttribution(issues, inferred),
    ...(executor === 'profile' ? [createCodeInferredProfileSignpostIssue(inferred)] : []),
  ];
  if (resolveDeclaredProfileSubstitution(context.resource, context.profileUrl)) {
    return issues => applyDeclaredProfileAttribution(issues, context.profileUrl, context.structureDef);
  }
  return issues => issues;
}

const EMBEDDED_RESOURCE_MAX_DEPTH = 3;

interface MultiAspectValidationSessionOptions {
  deps: MultiAspectDeps;
  aspects: string[];
  settings: unknown;
  organizationId?: number;
  shouldStop?: () => boolean;
  onEmbeddedResourceValidated?: (
    resource: Record<string, unknown>,
    result: MultiAspectValidateResult,
  ) => void | Promise<void>;
  externalReferenceResolver?: ReferenceResolver;
  serverId?: number;
  profileSources?: ReadonlyMap<unknown, ProfileApplicationSource>;
  profileApplications?: ReadonlyMap<unknown, readonly AppliedProfileBasis[]>;
  selectedRelease?: CustomRuleSelectedRelease | null;
}

export class MultiAspectValidationSession {
  private readonly typedSettings: ValidationSettings | undefined;
  private readonly aspectPlan: SemanticAspectPlan;
  private readonly policy: MultiAspectSessionPolicy;
  private readonly targetProfileValidator = new ReferenceTargetValidator();
  private readonly sdFHIRPathExecutor: SDFHIRPathExecutor;
  private readonly resourcePreparation: MultiAspectResourcePreparation;
  private readonly referenceResourceFetcher;
  private readonly selectedRelease: CustomRuleSelectedRelease | null | undefined;
  private readonly conformanceReuse: ReturnType<typeof createOfflineProfileConformanceReuse>;
  private readonly conformanceCycleTracker = createProfileConformanceCycleTracker();

  constructor(private readonly options: MultiAspectValidationSessionOptions) {
    this.selectedRelease = options.selectedRelease;
    this.typedSettings = options.settings as ValidationSettings | undefined;
    this.aspectPlan = resolveSemanticAspectPlan(options.aspects);
    this.conformanceReuse = createOfflineProfileConformanceReuse({
      hasLiveInputs: false,
      executors: this.aspectPlan.executors,
    });
    this.policy = new MultiAspectSessionPolicy(this.typedSettings, options.deps.validationPackPolicy);
    this.sdFHIRPathExecutor = options.deps.sdFHIRPathExecutor ?? new SDFHIRPathExecutor();
    this.referenceResourceFetcher = createReferenceResourceFetcher(options.deps.fhirClient);
    this.resourcePreparation = new MultiAspectResourcePreparation({
      deps: options.deps,
      settings: options.settings,
      organizationId: options.organizationId,
      serverId: options.serverId,
      externalReferenceResolver: options.externalReferenceResolver,
      referenceResourceFetcher: this.referenceResourceFetcher,
      throwIfStopped: () => this.throwIfStopped(),
    });
  }

  /**
   * Like the reference validator, a resource is checked against every profile
   * it declares, not only the first: `meta.profile` often lists the base
   * resource before the IG profile that actually constrains it. A caller that
   * chose the profile basis itself (an explicit run, a pinned fallback) keeps
   * that basis.
   */
  validate = async (
    resource: unknown,
    profileUrl: string,
    fhirVersion: 'R4' | 'R5' | 'R6',
  ): Promise<MultiAspectValidateResult> => withProfileReferenceInventorySnapshot(async () => {
    if (!isCustomRuleReleaseModelCoherent(this.selectedRelease, fhirVersion)) {
      throw new Error('Selected validation release is incompatible with the validator model');
    }
    const source = this.options.profileSources?.get(resource);
    const applications = this.options.profileApplications?.get(resource);
    let result: MultiAspectValidateResult;
    if (applications?.length) {
      result = await validateProfileSelection(this.validateOne, this.options.shouldStop,
        applications.map(profile => profile.profileUrl), resource, applications[0].profileUrl, fhirVersion, 0);
    } else if (source === undefined || source === 'resource-meta') {
      result = await validateDeclaredProfiles(this.validateOne, this.options.shouldStop, resource, profileUrl, fhirVersion, 0);
    } else {
      result = await this.validateOne(resource, profileUrl, fhirVersion, 0);
      if (source === 'explicit-run' && this.aspectPlan.executors.has('profile')) {
        await appendUnresolvedDeclaredProfileWarnings({
          resource,
          explicitProfileUrl: profileUrl,
          fhirVersion,
          sdLoader: this.options.deps.sdLoader,
          result,
        });
      }
    }
    return projectSemanticAspectResult(result, this.aspectPlan);
  });

  createProfileConformanceCheck(
    scope: Omit<Parameters<typeof createProfileConformanceCheck>[0], 'sdLoader' | 'validateOne'>,
  ) {
    return createProfileConformanceCheck({
      ...scope, sdLoader: this.options.deps.sdLoader, validateOne: this.validateOne,
      reuse: this.conformanceReuse, cycleTracker: this.conformanceCycleTracker,
      settings: this.options.settings, throwIfStopped: () => this.throwIfStopped(),
      supportingResources: this.options.deps.supportingResources, valuesetValidator: this.options.deps.valuesetValidator,
    });
  }

  withActiveConformanceCheck<T>(
    resource: unknown,
    profileUrl: string | undefined,
    run: () => Promise<T>,
  ): Promise<T> {
    return runWithProfileConformanceCycle(this.conformanceCycleTracker, resource, profileUrl, run)
      .then(outcome => (outcome.shortCircuited ? run() : outcome.result));
  }

  private validateOne: ValidateOneFn = async (
    resource,
    profileUrl,
    fhirVersion,
    recursionDepth,
    enclosingBundle,
    skipTargetProfileConformance,
    containingResource,
    skipEmbeddedValidation,
  ) => {
    this.throwIfStopped();
    const prepared = await this.resourcePreparation.prepare(
      resource,
      profileUrl,
      fhirVersion,
      enclosingBundle,
      containingResource,
    );
    if (prepared.kind === 'missing-profile') {
      if (this.aspectPlan.executors.has('custom_rule')) {
        const runAspect = this.policy.createRunner({
          collectedAspects: prepared.result.aspects,
          fhirVersion,
          profileUrl,
          throwIfStopped: () => this.throwIfStopped(),
        });
        await runAspect('custom_rule', async () => this.policy.runCustomRules
          ? this.options.deps.customRuleExecutor.validate({
            resource,
            fhirVersion,
            selectedRelease: this.selectedRelease === undefined ? fhirVersion : this.selectedRelease,
            organizationId: this.options.organizationId,
          }) : []);
      }
      return prepared.result;
    }

    const { context, profileFallbackIssue, profileSourceContext, profileLoadIssue } = prepared;
    const collectedAspects: AspectResult[] = [];
    const runAspect = this.policy.createRunner({
      collectedAspects,
      fhirVersion,
      profileUrl,
      attributeIssues: createAspectIssueAttribution(
        context, profileFallbackIssue,
        this.options.profileApplications?.get(resource)?.find(profile => profile.profileUrl === profileUrl)?.source
          ?? this.options.profileSources?.get(resource),
      ),
      throwIfStopped: () => this.throwIfStopped(),
    });

    if (profileLoadIssue) await runAspect('profile', async () => [profileLoadIssue]);
    await this.withActiveConformanceCheck(context.resource, context.structureDef.url, () => executeSelectedAspects({
      deps: this.options.deps,
      selectedAspects: this.aspectPlan.executors,
      settings: this.typedSettings,
      organizationId: this.options.organizationId,
      profileSourceContext,
      selectedRelease: this.selectedRelease === undefined ? fhirVersion : this.selectedRelease,
      profileFallbackIssue,
      runCustomRules: this.policy.runCustomRules,
      context,
      collectedAspects,
      runAspect,
      validateOne: this.validateOne,
      conformanceReuse: this.conformanceReuse,
      conformanceCycleTracker: this.conformanceCycleTracker,
      targetProfileValidator: this.targetProfileValidator,
      recursionDepth,
      skipTargetProfileConformance,
      containingResource,
      throwIfStopped: () => this.throwIfStopped(),
      sdFHIRPathExecutor: this.sdFHIRPathExecutor,
      referenceResourceFetcher: this.referenceResourceFetcher,
    }));
    if (!skipEmbeddedValidation) await this.appendEmbeddedValidation(
      context.resource,
      fhirVersion,
      recursionDepth,
      enclosingBundle,
      context.structureDef,
      collectedAspects,
    );
    if (!skipEmbeddedValidation) {
      await appendMandatedProfileValidationResults(
        context.resource,
        context.profileUrl,
        fhirVersion,
        recursionDepth,
        this.validateOne,
        collectedAspects,
        enclosingBundle,
        this.options.shouldStop,
        containingResource,
        context.structureDef,
        this.options.deps.supportingResources,
      );
    }
    return this.policy.buildResult(collectedAspects, context.structureDef, profileFallbackIssue, fhirVersion, resource);
  };

  private async appendEmbeddedValidation(
    resource: Record<string, unknown>,
    fhirVersion: 'R4' | 'R5' | 'R6',
    recursionDepth: number,
    enclosingBundle: Record<string, unknown> | undefined,
    structureDef: StructureDefinition,
    collectedAspects: AspectResult[],
  ): Promise<void> {
    if (Array.isArray(resource.contained) && recursionDepth < EMBEDDED_RESOURCE_MAX_DEPTH) {
      await appendContainedResourceValidationResults(
        resource,
        fhirVersion,
        recursionDepth,
        this.validateOne,
        collectedAspects,
        enclosingBundle,
        this.options.shouldStop,
      );
      this.throwIfStopped();
    }
    if (resource.resourceType === 'Parameters' && recursionDepth < EMBEDDED_RESOURCE_MAX_DEPTH) {
      await appendParametersResourceValidationResults(
        resource,
        fhirVersion,
        recursionDepth,
        this.validateOne,
        collectedAspects,
        enclosingBundle,
        this.options.shouldStop,
        structureDef,
      );
      this.throwIfStopped();
    }
    if (
      !this.policy.validateBundleEntries
      || resource.resourceType !== 'Bundle'
      || recursionDepth >= EMBEDDED_RESOURCE_MAX_DEPTH
    ) return;

    await appendBundleEntryValidationResults(
      resource,
      fhirVersion,
      recursionDepth,
      this.validateOne,
      collectedAspects,
      structureDef,
      issues => this.policy.applyProfileIssuePolicies(issues),
      this.options.shouldStop,
      this.options.onEmbeddedResourceValidated && ((child, result) =>
        this.options.onEmbeddedResourceValidated!(child, projectSemanticAspectResult(result, this.aspectPlan))),
      this.options.deps.supportingResources,
      this.options.deps.sdLoader,
    );
    this.throwIfStopped();
  }

  private throwIfStopped(): void {
    if (this.options.shouldStop?.()) throw new BatchValidationAbortedError();
  }
}
