import { dedupeTerminologyBindingEvidence, type ValidationIssue } from '@records-fhir/validation-types';
import type { ProfileCache } from '../cache/profile-cache.js';
import { BatchValidationAbortedError } from './batch-validator.js';
import { buildBundleDocumentContextIssues, validateBundleCompositionTargets, withoutSupersededSliceMinimums, type BundleDocumentContextChildResult } from './bundle-document-context.js';
import { createPinnedBundleEntrySliceResolvers, getBundleEntryAlternativeProfiles, getBundleEntryRequiredProfile } from './bundle-entry-slice-definitions.js';
import { matchCodeInferredProfile } from './code-inferred-profiles.js';
import { getCompiledProfilePlan } from './compiled-profile-plan.js';
import type { CustomRuleExecutor, InvariantExecutor, MetadataExecutor, ProfileExecutor, ReferenceExecutor, StructuralExecutor, TerminologyExecutor } from './executors/index.js';
import { normalizeFhirReferenceKey } from './fhir-primitive-sidecar.js';
import { getImplementationGuideGlobalProfile, getImplementationGuideGlobalProfiles, type SupportingResourceRegistry } from './implementation-guide-conformance.js';
import {
  lookupRegisteredContainedSiblings,
  registerResolverContainedSiblings,
  resolveContainedSiblingTable,
} from './multi-aspect-target-profile-conformance.js';
import { collectParametersEmbeddedResources } from './parameters-resource-validation.js';
import { lookupBundleEntryConformanceResult } from './profile-conformance-reuse.js';
import { createProfileFallbackIssue, type FhirClientLike } from './profile-loader-utils.js';
import type { QuestionnaireContextRegistry } from './questionnaire-context-registry.js';
import type { SnapshotGenerator } from './snapshot-generator.js';
import type { StructureDefinitionLoader } from './structure-definition-loader.js';
import type { StructureDefinition } from './structure-definition-types.js';
import { mergeDeclaredProfileIssues } from './validation-issue-dedupe.js';
import { createValidationErrorIssue, getDeclaredProfiles, validateBundleEntryAlternativeProfiles, type AspectResult, type MultiAspectValidateResult, type ValidateOneFn } from './validation-utils.js';
import { logger } from '../logger.js';
import { awaitAllDrained, createSafeValidationFailureMessage } from '../utils/sensitive-logging-metadata.js';
import type { ValidationPackPolicyConfig } from '../validation-pack/validation-pack-routing.js';
import type { BestPracticeValidator } from '../validators/best-practice-validator.js';
import type { TerminologyResourceValidator } from '../validators/codesystem-resource-validator.js';
import type { SDFHIRPathExecutor } from '../validators/sd-fhirpath-executor.js';
import type { ReferenceResolver } from '../validators/slicing-validator.js';
import type { ValueSetValidator } from '../validators/valueset-validator.js';

const EMBEDDED_METADATA_COMPLETENESS_CODES = new Set([
  'required-metadata-missing-lastUpdated',
  'required-metadata-missing-versionId',
]);

function shouldSuppressBundleEntryIssue(issue: ValidationIssue): boolean {
  return issue.aspect === 'metadata' &&
    typeof issue.code === 'string' &&
    EMBEDDED_METADATA_COMPLETENESS_CODES.has(issue.code);
}

export interface BundleEntryIssueContext {
  entryIndex: number;
  resourceType: string;
  resourceId?: string;
  includeBundleUnitDetails?: boolean;
  includeSuppressed?: boolean;
}

export interface BundleEntryIssueMapping {
  childIssues: ValidationIssue[];
  parentIssues: ValidationIssue[];
}

export function mapBundleEntryIssues(
  issues: ValidationIssue[],
  context: BundleEntryIssueContext,
): BundleEntryIssueMapping {
  const visibleIssues = context.includeSuppressed
    ? issues
    : issues.filter((issue) => !shouldSuppressBundleEntryIssue(issue));
  const childIssues = dedupeEntryIssues(visibleIssues);
  const prefix = bundleEntryResourcePrefix(context);

  return {
    childIssues,
    parentIssues: childIssues.map((issue) =>
      rewriteEntryIssue(issue, prefix, context),
    ),
  };
}

export function createBundleEntryValidationFailureIssue(
  entryIndex: number,
  resourceType: string,
): ValidationIssue {
  logger.warn("[RecordsValidator] Bundle entry validation failed", {
    entryIndex,
    entryResourceType: resourceType,
  });

  return createValidationErrorIssue(
    "profile",
    "validation-error",
    createSafeValidationFailureMessage(
      `Bundle entry[${entryIndex}] validation`,
    ),
    {
      entryIndex,
      resourceType,
    },
    `Bundle.entry[${entryIndex}].resource`,
  );
}

function dedupeEntryIssues(issues: ValidationIssue[]): ValidationIssue[] {
  const seen = new Set<string>();
  const out: ValidationIssue[] = [];

  for (const issue of issues) {
    const key = `${issue.code}|${issue.path}|${issue.message}|${issue.profile ?? ''}|${issue.severity}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(issue);
  }

  return out;
}

function rewriteEntryIssue(
  issue: ValidationIssue,
  prefix: string,
  context: BundleEntryIssueContext,
): ValidationIssue {
  const rewritten: ValidationIssue = {
    ...issue,
    path: rewriteEntryPath(issue.path, prefix, context.resourceType),
  };
  if (context.includeBundleUnitDetails) {
    rewritten.details = attachBundleUnitDetails(issue.details, context);
  }
  if (issue.expression) {
    rewritten.expression = rewriteEntryPath(
      issue.expression,
      prefix,
      context.resourceType,
    );
  }
  return rewritten;
}

function attachBundleUnitDetails(
  details: ValidationIssue["details"],
  context: BundleEntryIssueContext,
): ValidationIssue["details"] {
  const bundleUnit = {
    entryIndex: context.entryIndex,
    resourceType: context.resourceType,
    ...(context.resourceId
      ? {
          resourceId: context.resourceId,
          reference: `${context.resourceType}/${context.resourceId}`,
        }
      : {}),
  };

  if (details && typeof details === "object" && !Array.isArray(details)) {
    return { ...details, bundleUnit };
  }
  if (details !== undefined && details !== null) {
    return { originalDetails: details, bundleUnit };
  }
  return { bundleUnit };
}

function rewriteEntryPath(
  path: string | undefined,
  prefix: string,
  resourceType: string,
): string | undefined {
  if (!path) return path;
  if (path === resourceType) return prefix;
  if (path.startsWith(`${resourceType}.`))
    return `${prefix}.${path.slice(resourceType.length + 1)}`;
  return `${prefix}.${path}`;
}

function bundleEntryResourcePrefix(context: BundleEntryIssueContext): string {
  const resourceIdentity =
    context.resourceId !== undefined
      ? `${context.resourceType}/${context.resourceId}`
      : context.resourceType;
  return `Bundle.entry[${context.entryIndex}].resource/*${resourceIdentity}*/`;
}

/** Every declared profile constrains the same resource; descendants are counted only once. */
export async function validateDeclaredProfiles(
  validateOne: ValidateOneFn,
  shouldStop: (() => boolean) | undefined,
  ...args: Parameters<ValidateOneFn>
): Promise<MultiAspectValidateResult> {
  return validateProfileSelection(validateOne, shouldStop, getDeclaredProfiles(args[0]), ...args);
}

/** Evaluate the complete selected basis in one session without repeating embedded resources. */
export async function validateProfileSelection(
  validateOne: ValidateOneFn, shouldStop: (() => boolean) | undefined, profiles: readonly string[],
  ...args: Parameters<ValidateOneFn>
): Promise<MultiAspectValidateResult> {
  const primary = await validateOne(...args);
  // Different versions are separate claims; an unversioned URL may resolve
  // to another installed release and cannot be assumed to be an alias.
  const covered = new Set([args[1]]);
  const additional = profiles.filter(profile => {
    if (covered.has(profile)) return false;
    covered.add(profile);
    return true;
  });
  if (additional.length === 0) return primary;
  const aspects: AspectResult[] = primary.aspects.map(aspect => ({
    ...aspect, issues: [...aspect.issues], evidenceIssues: [...(aspect.evidenceIssues ?? aspect.issues)],
  }));
  let isValid = primary.isValid;
  for (const profile of additional) {
    if (shouldStop?.()) throw new BatchValidationAbortedError();
    const result = await validateOne(args[0], profile, args[2], args[3], args[4], args[5], args[6], true);
    isValid &&= result.isValid;
    for (const aspect of result.aspects) {
      const existing = aspects.find(candidate => candidate.aspect === aspect.aspect);
      if (existing) {
        mergeDeclaredProfileIssues(existing.issues, aspect.issues);
        mergeDeclaredProfileIssues(existing.evidenceIssues!, aspect.evidenceIssues ?? aspect.issues);
        if (aspect.bindingEvidence?.length) {
          existing.bindingEvidence = dedupeTerminologyBindingEvidence([
            ...(existing.bindingEvidence ?? []),
            ...aspect.bindingEvidence,
          ]);
        }
        existing.validationTime += aspect.validationTime;
        existing.isValid &&= aspect.isValid;
      } else {
        aspects.push({
          ...aspect,
          issues: [...aspect.issues],
          evidenceIssues: [...(aspect.evidenceIssues ?? aspect.issues)],
          ...(aspect.bindingEvidence?.length ? { bindingEvidence: [...aspect.bindingEvidence] } : {}),
        });
      }
    }
  }
  return { ...primary, isValid, aspects };
}

/**
 * Collect `profile-not-resolved` warnings for declared `meta.profile[i]`
 * entries not already covered by `explicitProfileUrl` or the base resource SD.
 */
export async function collectUnresolvedDeclaredProfileWarnings(params: {
  resource: unknown;
  explicitProfileUrl: string;
  fhirVersion: 'R4' | 'R5' | 'R6';
  sdLoader: StructureDefinitionLoader;
}): Promise<ValidationIssue[]> {
  const { resource, explicitProfileUrl, fhirVersion, sdLoader } = params;
  if (typeof sdLoader?.loadProfile !== 'function') return [];
  if (!resource || typeof resource !== 'object' || Array.isArray(resource)) return [];
  const record = resource as Record<string, unknown>;
  const resourceType = typeof record.resourceType === 'string' && record.resourceType ? record.resourceType : null;
  if (!resourceType) return [];
  const rawProfiles = record.meta && typeof record.meta === 'object' && !Array.isArray(record.meta)
    ? (record.meta as Record<string, unknown>).profile : undefined;
  if (!Array.isArray(rawProfiles)) return [];
  const seen = new Set<string>([explicitProfileUrl, `http://hl7.org/fhir/StructureDefinition/${resourceType}`]);
  const warnings: ValidationIssue[] = [];
  for (let i = 0; i < rawProfiles.length; i++) {
    const raw = rawProfiles[i];
    if (typeof raw !== 'string') continue;
    const candidate = raw.trim();
    if (!candidate || seen.has(candidate) || !/^[a-zA-Z][a-zA-Z0-9+.-]*:\S+$/.test(candidate)) continue;
    seen.add(candidate);
    const resolved = await sdLoader.loadProfile(candidate, fhirVersion).catch(() => null);
    if (!resolved) {
      warnings.push({
        ...createProfileFallbackIssue(candidate, resourceType, sdLoader),
        path: `${resourceType}.meta.profile[${i}]`,
      });
    }
  }
  return warnings;
}

/**
 * In an explicit-profile run, secondary `meta.profile` constraints are not applied,
 * but unresolvable declared `meta.profile[i]` entries still surface a warning.
 */
export async function appendUnresolvedDeclaredProfileWarnings(params: {
  resource: unknown;
  explicitProfileUrl: string;
  fhirVersion: 'R4' | 'R5' | 'R6';
  sdLoader: StructureDefinitionLoader;
  result: MultiAspectValidateResult;
}): Promise<void> {
  const { result, ...collectParams } = params;
  const warnings = await collectUnresolvedDeclaredProfileWarnings(collectParams);
  if (warnings.length === 0) return;
  const profileAspect = result.aspects.find((aspect) => aspect.aspect === 'profile');
  if (profileAspect) {
    mergeDeclaredProfileIssues(profileAspect.issues, warnings);
    profileAspect.evidenceIssues ??= [...profileAspect.issues];
    mergeDeclaredProfileIssues(profileAspect.evidenceIssues, warnings);
    return;
  }
  result.aspects.push({
    aspect: 'profile', isValid: true, issues: warnings, evidenceIssues: [...warnings], validationTime: 0,
  });
}

export interface MultiAspectDeps {
  sdLoader: StructureDefinitionLoader;
  snapshotGenerator: SnapshotGenerator;
  profileCache?: ProfileCache;
  fhirClient?: FhirClientLike;
  structuralExecutor: StructuralExecutor;
  profileExecutor: ProfileExecutor;
  terminologyExecutor: TerminologyExecutor;
  referenceExecutor: ReferenceExecutor;
  invariantExecutor: InvariantExecutor;
  customRuleExecutor: CustomRuleExecutor;
  metadataExecutor: MetadataExecutor;
  bestPracticeValidator: BestPracticeValidator;
  questionnaireRegistry: QuestionnaireContextRegistry;
  supportingResources?: SupportingResourceRegistry;
  valuesetValidator?: ValueSetValidator;
  strictMode: boolean;
  sdFHIRPathExecutor?: SDFHIRPathExecutor;
  terminologyResourceValidator: TerminologyResourceValidator;
  validationPackPolicy?: ValidationPackPolicyConfig;
}

const DEFAULT_BUNDLE_ENTRY_VALIDATION_CONCURRENCY = 16;
const MAX_BUNDLE_ENTRY_VALIDATION_CONCURRENCY = 64;
const LARGE_BUNDLE_ENTRY_LOG_THRESHOLD = 100;

interface BundleChildValidationResult {
  index: number;
  entryResource: Record<string, unknown>;
  resourceType: string;
  profileUrl: string;
  result: MultiAspectValidateResult;
}

export async function appendBundleEntryValidationResults(
  bundle: Record<string, unknown>,
  fhirVersion: "R4" | "R5" | "R6",
  recursionDepth: number,
  validateOne: ValidateOneFn,
  parentAspects: AspectResult[],
  parentStructureDef: StructureDefinition | undefined,
  transformDocumentContextIssues: (
    issues: ValidationIssue[],
  ) => { resultIssues: ValidationIssue[]; evidenceIssues: ValidationIssue[] },
  shouldStop?: () => boolean,
  onEntryValidated?: (
    resource: Record<string, unknown>,
    result: MultiAspectValidateResult,
  ) => void | Promise<void>,
  supportingResources?: SupportingResourceRegistry,
  sdLoader?: MultiAspectDeps['sdLoader'],
): Promise<void> {
  throwIfStopped(shouldStop);
  const entries = Array.isArray(bundle.entry) ? bundle.entry : [];
  if (entries.length === 0) return;

  const validationTargets = parentStructureDef
    ? await collectBundleEntryTargets(
      entries, parentStructureDef, supportingResources,
      ...(await createPinnedBundleEntrySliceResolvers(parentStructureDef, sdLoader, fhirVersion).then(r => [r.resolveDiscriminatedSliceProfile, r.pinSliceProfile] as const)),
    )
    : collectPlainBundleEntryTargets(entries, supportingResources);

  const childResults: BundleChildValidationResult[] = [];
  const concurrency = resolveBundleEntryValidationConcurrency();
  const shouldLogLargeBundle =
    validationTargets.length >= LARGE_BUNDLE_ENTRY_LOG_THRESHOLD;
  const startTime = Date.now();

  if (shouldLogLargeBundle) {
    logger.info(
      `[RecordsValidator] Large Bundle entry validation: ${validationTargets.length} embedded resources ` +
        `(concurrency=${concurrency}, depth=${recursionDepth})`,
    );
  }

  for (let i = 0; i < validationTargets.length; i += concurrency) {
    throwIfStopped(shouldStop);
    const chunk = validationTargets.slice(i, i + concurrency);
    const chunkResults = await awaitAllDrained(
      chunk.map(async (target) => {
        const outcome = target.alternativeProfiles.length > 1
          ? await validateBundleEntryAlternativeProfiles({
            entryResource: target.entryResource,
            resourceType: target.resourceType,
            alternativeProfiles: target.alternativeProfiles,
            fhirVersion,
            recursionDepth,
            bundle,
            validateOne,
            shouldStop,
          })
          : {
            profileUrl: target.profileUrl,
            result: await validateBundleEntryTarget(
              target,
              (...args) => validateDeclaredProfiles(validateOne, shouldStop, ...args),
              fhirVersion, recursionDepth, bundle, shouldStop,
            ),
          };
        await onEntryValidated?.(target.entryResource, outcome.result);
        throwIfStopped(shouldStop);
        return {
          index: target.index,
          entryResource: target.entryResource,
          resourceType: target.resourceType,
          profileUrl: outcome.profileUrl,
          result: outcome.result,
        };
      }),
    );
    childResults.push(...chunkResults);
    throwIfStopped(shouldStop);
  }

  if (shouldLogLargeBundle) {
    logger.info(
      `[RecordsValidator] Large Bundle entry validation completed in ${Date.now() - startTime}ms ` +
        `(${validationTargets.length} embedded resources)`,
    );
  }

  childResults.sort((a, b) => a.index - b.index);
  for (const child of childResults) {
    mergeEntryAspects(
      parentAspects,
      child.result.aspects,
      child.index,
      child.entryResource,
      child.resourceType,
    );
  }

  throwIfStopped(shouldStop);
  const contextChildren = await appendCompositionTargetResults(
    bundle, childResults, parentAspects, validateOne,
    { fhirVersion, recursionDepth, shouldStop, sdLoader, supportingResources },
  );
  throwIfStopped(shouldStop);
  const contextIssues = buildBundleDocumentContextIssues(bundle, contextChildren, parentStructureDef);
  for (const aspect of parentAspects) {
    const issues = withoutSupersededSliceMinimums(aspect.issues, contextIssues);
    if (issues.length === aspect.issues.length) continue;
    aspect.issues = issues;
    if (aspect.evidenceIssues) aspect.evidenceIssues = withoutSupersededSliceMinimums(aspect.evidenceIssues, contextIssues);
    aspect.isValid = issues.every(issue => issue.severity !== 'error' && issue.severity !== 'fatal');
  }
  appendIssuesToAspect(parentAspects, "profile", transformDocumentContextIssues(contextIssues));
}

const IMPOSE_PROFILE_EXTENSION_URL = 'http://hl7.org/fhir/StructureDefinition/structuredefinition-imposeProfile';
const META_PROFILE_URI_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:\S+$/;
const sdConstrainsMetaProfileCache = new WeakMap<readonly unknown[], boolean>();

function structureDefConstrainsMetaProfile(structureDef: StructureDefinition, resourceType: string): boolean {
  const elements = structureDef.snapshot?.element;
  if (!elements?.length) return true;
  const frozen = Object.isFrozen(elements) && structureDef.type === resourceType;
  if (frozen) {
    const cached = sdConstrainsMetaProfileCache.get(elements);
    if (cached !== undefined) return cached;
  }
  const plan = getCompiledProfilePlan(structureDef, { verifyMutable: true });
  let constrains = plan.constrainedPaths.has(`${resourceType}.meta.profile`);
  if (!constrains) {
    const metaEl = plan.elementsByPath.get(`${resourceType}.meta`);
    if (metaEl && (
      metaEl.max === '0'
      || metaEl.type?.some(t => Boolean(t.profile?.length))
      || Object.keys(metaEl).some(k => (k.startsWith('fixed') || k.startsWith('pattern')) && metaEl[k] !== undefined)
    )) {
      constrains = true;
    }
  }
  if (!constrains) {
    for (const el of plan.elements) {
      if (el.constraint?.some(c => typeof c.expression === 'string' && (
        c.expression.includes('meta.profile')
        || (el.path === `${resourceType}.meta` && c.expression.includes('profile'))
      ))) {
        constrains = true;
        break;
      }
    }
  }
  if (frozen) sdConstrainsMetaProfileCache.set(elements, constrains);
  return constrains;
}

function canReuseConformanceResultForCompositionTarget(
  child: BundleDocumentContextChildResult,
  profileUrl: string,
  cached: MultiAspectValidateResult,
  supportingResources?: SupportingResourceRegistry,
): boolean {
  if (!META_PROFILE_URI_PATTERN.test(profileUrl)) return false;
  const resource = child.entryResource;
  const sd = cached.structureDef;
  if (!sd) return false;
  if (Array.isArray(resource.contained) && resource.contained.length > 0) return false;
  if (child.resourceType === 'Bundle' || child.resourceType === 'Parameters') return false;
  if (matchCodeInferredProfile(resource) !== null) return false;
  if (sd.extension?.some(ext => ext.url === IMPOSE_PROFILE_EXTENSION_URL && typeof ext.valueCanonical === 'string')) {
    return false;
  }
  if (getImplementationGuideGlobalProfiles(child.resourceType, supportingResources).length > 0) return false;
  const meta = resource.meta;
  if (!meta || typeof meta !== 'object' || Array.isArray(meta) || '_profile' in meta) return false;
  if ('profile' in meta) {
    const rawProfiles = (meta as Record<string, unknown>).profile;
    if (
      !Array.isArray(rawProfiles)
      || rawProfiles.length !== 1
      || typeof rawProfiles[0] !== 'string'
      || !META_PROFILE_URI_PATTERN.test(rawProfiles[0])
    ) {
      return false;
    }
  }
  if (structureDefConstrainsMetaProfile(sd, child.resourceType)) return false;
  for (const aspect of cached.aspects) {
    const allIssues = aspect.evidenceIssues ? [...aspect.issues, ...aspect.evidenceIssues] : aspect.issues;
    for (const issue of allIssues) {
      if (issue.code === 'structural-cardinality-min' || issue.code === 'profile-canonical-alias') return false;
      if (
        typeof issue.path === 'string'
        && (issue.path === 'meta.profile' || issue.path.startsWith('meta.profile[') || issue.path.includes('.meta.profile'))
      ) {
        return false;
      }
    }
  }
  return true;
}

async function appendCompositionTargetResults(
  bundle: Record<string, unknown>,
  children: BundleChildValidationResult[],
  parentAspects: AspectResult[],
  validateOne: ValidateOneFn,
  context: {
    fhirVersion: "R4" | "R5" | "R6";
    recursionDepth: number;
    shouldStop?: () => boolean;
    sdLoader?: MultiAspectDeps['sdLoader'];
    supportingResources?: SupportingResourceRegistry;
  },
): Promise<BundleDocumentContextChildResult[]> {
  const contextChildren = children.map(toDocumentContextChildResult);
  const owner = typeof context.sdLoader?.getDependencyCaptureScope === 'function'
    ? context.sdLoader.getDependencyCaptureScope()
    : undefined;
  const tryReuse = owner
    ? (child: BundleDocumentContextChildResult, profileUrl: string) => {
        const cached = lookupBundleEntryConformanceResult<MultiAspectValidateResult>({
          owner,
          bundle,
          resource: child.entryResource,
          fhirVersion: context.fhirVersion,
          profileUrl,
        });
        if (!cached || !canReuseConformanceResultForCompositionTarget(child, profileUrl, cached, context.supportingResources)) {
          return undefined;
        }
        const clonedAspects: AspectResult[] = cached.aspects.map(aspect => ({
          ...aspect,
          issues: [...aspect.issues],
          ...(aspect.evidenceIssues ? { evidenceIssues: [...aspect.evidenceIssues] } : {}),
          ...(aspect.bindingEvidence ? { bindingEvidence: [...aspect.bindingEvidence] } : {}),
        }));
        const clonedResult: MultiAspectValidateResult = { ...cached, aspects: clonedAspects };
        return {
          issues: clonedAspects.flatMap(aspect => aspect.issues),
          resourceType: clonedResult.structureDef?.type,
          value: clonedResult,
        };
      }
    : undefined;
  const additional = await validateBundleCompositionTargets(bundle, contextChildren, async (resource, profileUrl) => {
    const result = await validateBundleEntryTarget(
      { entryResource: resource, profileUrl }, validateOne, context.fhirVersion,
      context.recursionDepth, bundle, context.shouldStop,
    );
    return { issues: result.aspects.flatMap(aspect => aspect.issues),
      resourceType: result.structureDef?.type, value: result };
  }, tryReuse);
  for (const { child, assessment } of additional) {
    if (assessment.value) mergeEntryAspects(parentAspects, assessment.value.aspects, child.index, child.entryResource, child.resourceType);
  }
  return contextChildren;
}

async function validateBundleEntryTarget(
  target: {
    entryResource: Record<string, unknown>;
    profileUrl: string;
  },
  validateOne: ValidateOneFn,
  fhirVersion: "R4" | "R5" | "R6",
  recursionDepth: number,
  bundle: Record<string, unknown>,
  shouldStop?: () => boolean,
): Promise<MultiAspectValidateResult> {
  throwIfStopped(shouldStop);
  const result = await validateOne(
    target.entryResource,
    target.profileUrl,
    fhirVersion,
    recursionDepth + 1,
    bundle,
  );
  throwIfStopped(shouldStop);
  return result;
}

function collectPlainBundleEntryTargets(entries: unknown[], supportingResources?: SupportingResourceRegistry) {
  const targets = [];
  for (let index = 0; index < entries.length; index++) {
    const entryResource = (entries[index] as Record<string, unknown> | undefined)?.resource as Record<string, unknown> | undefined;
    const resourceType = entryResource && typeof entryResource === "object" && typeof entryResource.resourceType === "string" ? entryResource.resourceType : null;
    if (!entryResource || !resourceType) continue;
    const profileUrl = getDeclaredProfiles(entryResource)[0] || getImplementationGuideGlobalProfile(resourceType, supportingResources) || `http://hl7.org/fhir/StructureDefinition/${resourceType}`;
    targets.push({ index, entryResource, resourceType, profileUrl, alternativeProfiles: [] as string[] });
  }
  return targets;
}

async function collectBundleEntryTargets(
  entries: unknown[], parentStructureDef: StructureDefinition | undefined, supportingResources?: SupportingResourceRegistry,
  resolveDiscriminatedSliceProfile?: (entry: Record<string, unknown>, resourceType: string) => string | undefined,
  pinSliceProfile?: (url: string | undefined) => Promise<string | undefined>,
): Promise<Array<{ index: number; entryResource: Record<string, unknown>; resourceType: string; profileUrl: string; alternativeProfiles: string[] }>> {
  const targets = [];
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index] as Record<string, unknown> | undefined;
    const entryResource = entry?.resource as Record<string, unknown> | undefined;
    if (!entryResource || typeof entryResource !== "object") continue;
    const resourceType = typeof entryResource.resourceType === "string" ? entryResource.resourceType : null;
    if (!resourceType) continue;
    const declared = getDeclaredProfiles(entryResource);
    const alternativeProfiles = declared.length === 0
      ? await Promise.all(getBundleEntryAlternativeProfiles(resourceType, parentStructureDef).map(async url => (await pinSliceProfile?.(url)) ?? url))
      : [];
    const requiredSliceProfile = await pinSliceProfile?.(
      getBundleEntryRequiredProfile({ entryResource, resourceType }, parentStructureDef)
      || (entry ? resolveDiscriminatedSliceProfile?.(entry, resourceType) : undefined),
    );
    const profileUrl = declared[0] || requiredSliceProfile || alternativeProfiles[0]
      || getImplementationGuideGlobalProfile(resourceType, supportingResources)
      || `http://hl7.org/fhir/StructureDefinition/${resourceType}`;
    targets.push({ index, entryResource, resourceType, profileUrl, alternativeProfiles });
  }
  return targets;
}

function throwIfStopped(shouldStop?: () => boolean): void {
  if (shouldStop?.()) throw new BatchValidationAbortedError();
}

function resolveBundleEntryValidationConcurrency(): number {
  const rawValue = process.env.VALIDATION_BUNDLE_ENTRY_CONCURRENCY;
  const parsed = rawValue ? Number.parseInt(rawValue, 10) : NaN;
  return Number.isFinite(parsed) && parsed >= 1 ? Math.min(parsed, MAX_BUNDLE_ENTRY_VALIDATION_CONCURRENCY) : DEFAULT_BUNDLE_ENTRY_VALIDATION_CONCURRENCY;
}

function toDocumentContextChildResult(
  child: BundleChildValidationResult,
): BundleDocumentContextChildResult {
  return {
    index: child.index,
    entryResource: child.entryResource,
    resourceType: child.resourceType,
    issues: child.result.aspects.flatMap((aspect) => aspect.issues),
    structureDef: child.result.structureDef,
    validatedProfile: child.profileUrl,
  };
}

function mergeEntryAspects(
  parentAspects: AspectResult[],
  childAspects: AspectResult[],
  entryIndex: number,
  entryResource: Record<string, unknown>,
  resourceType: string,
): void {
  for (const childAspect of childAspects) {
    const context = {
      entryIndex,
      resourceType,
      resourceId:
        typeof entryResource.id === "string" ? entryResource.id : undefined,
      includeBundleUnitDetails: true,
    };
    const { parentIssues: rewrittenIssues } = mapBundleEntryIssues(
      childAspect.issues,
      context,
    );
    const { parentIssues: rewrittenEvidence } = mapBundleEntryIssues(
      childAspect.evidenceIssues ?? childAspect.issues,
      { ...context, includeSuppressed: true },
    );
    const entryType = typeof entryResource.resourceType === 'string' ? entryResource.resourceType : '';
    const rewrittenBindings = (childAspect.bindingEvidence ?? []).map(entry => ({
      ...entry,
      path: entryType && entry.path.startsWith(`${entryType}.`)
        ? `Bundle.entry[${entryIndex}].resource.${entry.path.slice(entryType.length + 1)}`
        : `Bundle.entry[${entryIndex}].resource.${entry.path}`,
    }));
    if (rewrittenIssues.length === 0 && rewrittenEvidence.length === 0 && rewrittenBindings.length === 0)
      continue;

    let parentAspect = parentAspects.find(aspect => aspect.aspect === childAspect.aspect);
    if (!parentAspect) {
      parentAspect = { aspect: childAspect.aspect, issues: [], evidenceIssues: [], validationTime: 0, isValid: true };
      parentAspects.push(parentAspect);
    }

    parentAspect.evidenceIssues ??= [...parentAspect.issues];
    parentAspect.issues.push(...rewrittenIssues);
    parentAspect.evidenceIssues.push(...rewrittenEvidence);
    if (rewrittenBindings.length > 0) {
      parentAspect.bindingEvidence = [...(parentAspect.bindingEvidence ?? []), ...rewrittenBindings];
    }
    parentAspect.validationTime += childAspect.validationTime;
    parentAspect.isValid = parentAspect.issues.every(issue => issue.severity !== "error" && issue.severity !== "fatal");
  }
}

function appendIssuesToAspect(
  parentAspects: AspectResult[],
  aspectName: string,
  governed: { resultIssues: ValidationIssue[]; evidenceIssues: ValidationIssue[] },
): void {
  if (governed.resultIssues.length === 0 && governed.evidenceIssues.length === 0) return;
  let parentAspect = parentAspects.find(aspect => aspect.aspect === aspectName);
  if (!parentAspect) {
    parentAspect = { aspect: aspectName, issues: [], evidenceIssues: [], validationTime: 0, isValid: true };
    parentAspects.push(parentAspect);
  }
  parentAspect.evidenceIssues ??= [...parentAspect.issues];
  appendUniqueIssues(parentAspect.issues, governed.resultIssues);
  appendUniqueIssues(parentAspect.evidenceIssues, governed.evidenceIssues);
  parentAspect.isValid = parentAspect.issues.every(issue => issue.severity !== "error" && issue.severity !== "fatal");
}

function appendUniqueIssues(target: ValidationIssue[], issues: ValidationIssue[]): void {
  const existing = new Set(target.map(issue => `${issue.code}|${issue.path}|${issue.message}`));
  for (const issue of issues) {
    const key = `${issue.code}|${issue.path}|${issue.message}`;
    if (existing.has(key)) continue;
    existing.add(key);
    target.push(issue);
  }
}

type FhirResource = Record<string, unknown>;

interface BundleReferenceIndex {
  fullUrl: Map<string, FhirResource>;
  relative: Map<string, FhirResource>;
  canonical: Map<string, FhirResource>;
  hasEntries: boolean;
}

export type BundleCanonicalResolver = (
  canonical: string,
  resourceType: string,
) => FhirResource | null;

export class BundleReferenceIndexCache {
  private readonly indexes = new WeakMap<Record<string, unknown>, BundleReferenceIndex>();

  get(bundle: Record<string, unknown>): BundleReferenceIndex {
    const cached = this.indexes.get(bundle);
    if (cached) return cached;
    const index = buildBundleReferenceIndex(bundle);
    this.indexes.set(bundle, index);
    return index;
  }
}

export { resolveContainedSiblingTable };

export function createBundleReferenceResolver(
  bundle: Record<string, unknown> | undefined,
  rootResource: Record<string, unknown>,
  indexCache: BundleReferenceIndexCache = new BundleReferenceIndexCache(),
): ReferenceResolver | null {
  const contained = Array.isArray(rootResource.contained)
    ? rootResource.contained
    : [];
  const group = bundle ?? (rootResource.resourceType === 'Parameters' ? rootResource : undefined);
  const bundleIndex = group ? indexCache.get(group) : null;

  if (contained.length === 0 && !bundleIndex?.hasEntries) return null;
  let containedById: Map<string, FhirResource> | null = null;
  if (contained.length > 0) {
    containedById = new Map<string, FhirResource>();
    for (const resource of contained) {
      if (isObjectRecord(resource) && typeof resource.id === 'string' && !containedById.has(resource.id)) {
        containedById.set(resource.id, resource);
      }
    }
  }

  const resolver: ReferenceResolver = (reference: string) => {
    if (!reference) return null;

    if (reference.startsWith('#')) {
      const id = reference.slice(1);
      if (id.length === 0) return rootResource;
      return containedById?.get(id) ?? null;
    }

    const relativeKey = normalizeFhirReferenceKey(reference);

    return bundleIndex?.fullUrl.get(reference)
      ?? bundleIndex?.relative.get(reference)
      ?? (relativeKey ? bundleIndex?.relative.get(relativeKey) : null)
      ?? null;
  };
  if (containedById && containedById.size > 0) {
    registerResolverContainedSiblings(resolver, containedById);
  }
  return resolver;
}

/**
 * A canonical (`QuestionnaireResponse.questionnaire`, …) resolves inside the
 * enclosing Bundle before any external lookup: a `urn:uuid:` canonical names
 * an entry's fullUrl, a literal canonical names an entry resource's `url`,
 * and a pinned `|version` has to match the resource's version.
 */
export function createBundleCanonicalResolver(
  bundle: Record<string, unknown> | undefined,
  indexCache: BundleReferenceIndexCache = new BundleReferenceIndexCache(),
): BundleCanonicalResolver | null {
  if (!bundle) return null;
  const index = indexCache.get(bundle);
  if (!index.hasEntries) return null;

  return (canonical, resourceType) => {
    const [base, version] = canonical.split('|');
    if (!base) return null;
    const candidate = index.fullUrl.get(base)
      ?? index.canonical.get(version ? canonical : base)
      ?? index.relative.get(base)
      ?? null;
    if (!candidate || candidate.resourceType !== resourceType) return null;
    return !version || candidate.version === version ? candidate : null;
  };
}

/** Bundle-local and contained lookups win; an external resolver answers what they cannot. */
export function combineReferenceResolvers(
  primary: ReferenceResolver | null,
  fallback?: ReferenceResolver | null,
): ReferenceResolver | null {
  if (!primary) return fallback ?? null;
  if (!fallback) return primary;
  const combined: ReferenceResolver = reference => primary(reference) ?? fallback(reference);
  const siblings = lookupRegisteredContainedSiblings(primary) ?? lookupRegisteredContainedSiblings(fallback);
  if (siblings) registerResolverContainedSiblings(combined, siblings);
  return combined;
}

/**
 * A Parameters groups the resources in its parameters the way a Bundle groups
 * its entries: the reference validator resolves references between them (Da
 * Vinci RA's submitted MeasureReport names the Patient beside it).
 */
function groupedEntries(group: Record<string, unknown>): unknown[] {
  if (group.resourceType === 'Parameters') {
    return collectParametersEmbeddedResources(group).map(embedded => ({ resource: embedded.resource }));
  }
  return Array.isArray(group.entry) ? group.entry : [];
}

function buildBundleReferenceIndex(bundle: Record<string, unknown>): BundleReferenceIndex {
  const fullUrl = new Map<string, FhirResource>();
  const relative = new Map<string, FhirResource>();
  const canonical = new Map<string, FhirResource>();
  const entries = groupedEntries(bundle);

  for (const entry of entries) {
    if (!isObjectRecord(entry) || !isObjectRecord(entry.resource)) continue;
    const resource = entry.resource;

    if (typeof entry.fullUrl === 'string' && !fullUrl.has(entry.fullUrl)) {
      fullUrl.set(entry.fullUrl, resource);
    }

    if (typeof resource.resourceType === 'string' && typeof resource.id === 'string') {
      const key = `${resource.resourceType}/${resource.id}`;
      if (!relative.has(key)) relative.set(key, resource);
    }

    if (typeof resource.url === 'string' && resource.url.length > 0) {
      if (!canonical.has(resource.url)) canonical.set(resource.url, resource);
      if (typeof resource.version === 'string' && resource.version.length > 0) {
        const versioned = `${resource.url}|${resource.version}`;
        if (!canonical.has(versioned)) canonical.set(versioned, resource);
      }
    }
  }

  return {
    fullUrl,
    relative,
    canonical,
    hasEntries: fullUrl.size > 0 || relative.size > 0 || canonical.size > 0,
  };
}

function isObjectRecord(value: unknown): value is FhirResource {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
