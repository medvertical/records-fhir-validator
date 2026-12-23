import type { ValidationIssue } from '@records-fhir/validation-types';
import { createHash } from 'node:crypto';
import type { BoundedLruCache } from '../cache/bounded-lru-cache.js';
import { ProfileSlicingValidation } from '../core/executors/profile-slicing-validation.js';
import { resourceTypeOf } from '../core/profile-loader-utils.js';
import { profileDefinitionSourceKey, ProfileReferenceUnavailableError, profileReferenceUnavailableIssue } from '../core/profile-reference-package-inventory.js';
import { getOrCreateSharedSnapshotGenerator, type SnapshotGenerator } from '../core/snapshot-generator.js';
import type { ProfileReferenceSource, StructureDefinitionLoader } from '../core/structure-definition-loader.js';
import type { ElementDefinition, StructureDefinition } from '../core/structure-definition-types.js';
import { copyNumberSources } from '../input/fhir-xml-node-converter.js';
import { createValidationIssue } from '../issues/index.js';
import { logger } from '../logger.js';
import { copyProfilePackageProvenance } from '../package/canonical-pin-context.js';
import { profileCanonicalMetadata, validationFailureMetadata } from '../utils/sensitive-logging-metadata.js';
import type { ElementRulesValidator } from './deep-profile-validator.js';
import { expectedCrossVersionPackage, isKnownCrossVersionExtensionUrl, isKnownCrossVersionModifierExtensionUrl } from './extension-context-matching.js';
import { createExtensionModifierMismatchIssue, createUnavailableExtensionDefinitionIssue, expectedHl7ExtensionPackPackage, isKnownHl7ExtensionPackUrl, validateExtensionStructure, validateExtensionValueType } from './extension-structure-rules.js';
import type { ExtensionDefinition, ExtensionValidationContext } from './extension-universal-rules.js';
import { validateExtensionValueElements } from './extension-value-profile-validation.js';
import { focusResourceOf } from './fhirpath-expression-fixer.js';
import type { SDFHIRPathExecutor } from './sd-fhirpath-executor.js';
import { SlicingValidator } from './slicing-validator.js';
import type { TypeValidator } from './type-validator.js';
import type { ValueSetValidator } from './valueset-validator.js';

/** The containing resource snapshot does not carry slices inside an extension's value. */
export async function validateExtensionValueSlicing(
  extension: Record<string, unknown>,
  definition: StructureDefinition,
  context: ExtensionValidationContext,
  loader: StructureDefinitionLoader,
): Promise<ValidationIssue[]> {
  const elementPaths = new Set((definition.snapshot?.element ?? [])
    .filter(element => element.slicing && /^Extension\.value(?:\[x\]|[A-Z]\w*)\./.test(element.path))
    .map(element => element.path));
  if (!elementPaths.size) return [];
  const slicing = new SlicingValidator();
  slicing.setTypeProfileResolver((url, version, source) =>
    loader.loadReferencedProfile(url, source ?? definition, version ?? context.fhirVersion));
  const validation = new ProfileSlicingValidation(slicing);
  return validation.validate({
    extensionIssues: [], resource: extension, structureDef: definition,
    getValueAtPath: context.getValueAtPath, fhirVersion: context.fhirVersion,
    referenceResolver: context.referenceResolver, profileConformance: context.profileConformance,
    elementPaths, mustSupportSeverity: context.strictMode ? 'warning' : 'information',
  });
}

export interface ExtensionProfileCache<Value> {
  get(key: string): Value | undefined;
  set(key: string, value: Value): void;
}

/** The selected content, including its issued source, owns derived extension caches. */
export function extensionDefinitionCacheKey(profile: StructureDefinition, family: string): string {
  const content = profileDefinitionSourceKey(profile) ?? createHash('sha256').update(JSON.stringify(profile)).digest('hex');
  return `${family}|${profile.url}|${content}`;
}

export async function loadExtensionProfile(
  loader: StructureDefinitionLoader, url: string, source: ProfileReferenceSource | null | undefined,
  family: 'R4' | 'R5' | 'R6',
): Promise<StructureDefinition | null> {
  if (!source) return loader.loadProfile(url, family);
  if (loader.loadReferencedProfile) return loader.loadReferencedProfile(url, source, family);
  const pinned = await loader.pinProfileReference?.(url, source, family) ?? url;
  return (pinned !== url ? await loader.loadProfile(pinned, family) : null) ?? loader.loadProfile(url, family);
}

export function rethrowUnavailableProfile(error: unknown): void {
  if (error instanceof ProfileReferenceUnavailableError) throw error;
}

interface ValidateExtensionProfileParams {
  extension: Record<string, unknown>;
  extensionType?: 'extension' | 'modifierExtension';
  skipModifierMismatchCheck?: boolean;
  profileUrl: string;
  path: string;
  context: ExtensionValidationContext;
  sdLoader: StructureDefinitionLoader;
  typeValidator: TypeValidator;
  valueSetValidator: ValueSetValidator;
  elementRulesValidator: ElementRulesValidator;
  profileCache: ExtensionProfileCache<StructureDefinition>;
  sdFHIRPathExecutor: SDFHIRPathExecutor;
  snapshotGenerator?: SnapshotGenerator;
  /** Already-loaded definition from the same validation walk to avoid duplicate sdLoader reads. */
  preloadedDefinition?: StructureDefinition | null;
  /** The profile naming `profileUrl`; the validated profile unless nested. */
  referencingProfile?: ProfileReferenceSource | null;
}

export async function validateAgainstExtensionProfile({
  extension,
  extensionType,
  skipModifierMismatchCheck = false,
  profileUrl,
  path,
  context,
  sdLoader,
  typeValidator,
  valueSetValidator,
  elementRulesValidator,
  profileCache,
  sdFHIRPathExecutor,
  snapshotGenerator,
  preloadedDefinition,
  referencingProfile = context.profileSD,
}: ValidateExtensionProfileParams): Promise<ValidationIssue[]> {
  const issues: ValidationIssue[] = [];
  const resourceType = resourceTypeOf(context.resource, 'Unknown');

  let selected: StructureDefinition | null;
  if (preloadedDefinition !== undefined) {
    selected = preloadedDefinition;
  } else {
    try { selected = await loadExtensionProfile(sdLoader, profileUrl, referencingProfile, context.fhirVersion); }
    catch (error: unknown) {
      rethrowUnavailableProfile(error);
      logger.warn('[ExtensionValidator] Failed to load extension profile', {
        ...profileCanonicalMetadata(profileUrl), ...validationFailureMetadata(error),
      });
      return issues;
    }
  }
  if (!selected) {
    return missingExtensionDefinitionIssues(
      extension,
      profileUrl,
      path,
      resourceType,
      context,
      extensionType,
      skipModifierMismatchCheck,
    );
  }
  let structureDef: StructureDefinition = selected;
  if (!structureDef.snapshot?.element?.length && (structureDef.differential?.element?.length || structureDef.baseDefinition)) {
    const profileCacheKey = extensionDefinitionCacheKey(selected, context.fhirVersion);
    const generator = snapshotGenerator ?? getOrCreateSharedSnapshotGenerator(sdLoader);
    const { elements, resultKey, ownerKey } = await generator.generateSnapshotWithKey(structureDef, {
      fhirVersion: context.fhirVersion,
    });
    const derivedKey = resultKey ? `${profileCacheKey}|${ownerKey}|${resultKey}` : undefined;
    const cachedDerived = derivedKey ? profileCache.get(derivedKey) : undefined;
    if (cachedDerived) {
      structureDef = cachedDerived;
    } else {
      const snapshotProfile = { ...structureDef, snapshot: { element: elements } };
      copyProfilePackageProvenance(structureDef, snapshotProfile);
      structureDef = snapshotProfile;
      if (derivedKey) profileCache.set(derivedKey, structureDef);
    }
  }

  if (!structureDef?.snapshot?.element) {
    return issues;
  }

  issues.push(...extensionModifierPlacementIssues(
    extension,
    structureDef,
    profileUrl,
    path,
    resourceType,
    extensionType,
    skipModifierMismatchCheck,
  ));

  // Extension profiles can declare invariants on their root element. Those
  // constraints are not copied into the containing resource profile's
  // snapshot, so they must be evaluated against the extension instance
  // itself (the same recursive profile step performed by the reference
  // validator). Keep only constraint diagnostics here; the element-level
  // fixed/type/binding rules are handled below and must not be duplicated.
  const extensionResource = copyNumberSources(extension, {
    resourceType: 'Extension',
    ...extension,
  });
  const constraintIssues = await sdFHIRPathExecutor.execute({
    resource: extensionResource,
    rootResource: context.rootResource ?? context.resource,
    focusResource: context.rootResource ? context.resource : focusResourceOf(context.resource, path),
    resourceType: 'Extension',
    structureDef,
    fhirVersion: context.fhirVersion,
  });
  issues.push(...constraintIssues
    .filter(issue => Boolean(issue.ruleId))
    .map(issue => rebaseExtensionConstraintIssue(
      issue,
      path,
      resourceTypeOf(context.resource, 'Unknown'),
    )));
  issues.push(...(await validateExtensionValueSlicing(extensionResource, structureDef, context, sdLoader))
    .map(issue => rebaseExtensionConstraintIssue(issue, path, resourceTypeOf(context.resource, 'Unknown'))));

  const valueElements = structureDef.snapshot.element.filter(
    (el) => el.path?.startsWith('Extension.value')
  );

  issues.push(...await validateExtensionValueElements({
    extension,
    valueElements,
    path,
    profileUrl,
    context,
    typeValidator,
    valueSetValidator,
    elementRulesValidator,
    sdLoader,
    definition: structureDef,
  }));
  return issues;
}

function rebaseExtensionConstraintIssue(
  issue: ValidationIssue,
  extensionPath: string,
  resourceType: string,
): ValidationIssue {
  const issuePath = issue.path || 'Extension';
  const rebasedPath = issuePath === 'Extension'
    ? extensionPath
    : issuePath.startsWith('Extension.')
      ? `${extensionPath}${issuePath.slice('Extension'.length)}`
      : extensionPath;
  return {
    ...issue,
    path: rebasedPath,
    ...(issue.target ? { target: { ...issue.target, path: rebasedPath } } : {}),
    resourceType,
    details: {
      ...(typeof issue.details === 'object' && issue.details !== null ? issue.details : {}),
      fieldPath: rebasedPath,
      resourceType,
    },
  };
}

function missingExtensionDefinitionIssues(
  extension: Record<string, unknown>,
  profileUrl: string,
  path: string,
  resourceType: string,
  context: ExtensionValidationContext,
  extensionType?: 'extension' | 'modifierExtension',
  skipModifierMismatchCheck = false,
): ValidationIssue[] {
  const canonicalUrl = profileUrl.split('|')[0] || profileUrl;
  const effectiveExtensionType = extensionType ?? 'extension';
  const targetRelease = context.selectedRelease ?? context.fhirVersion;
  const isCrossVersion = isKnownCrossVersionExtensionUrl(canonicalUrl, effectiveExtensionType);
  const isKnownPack = isKnownHl7ExtensionPackUrl(canonicalUrl);
  if (!isCrossVersion && !isKnownPack) return [];
  const issues: ValidationIssue[] = [];
  if (isCrossVersion && !skipModifierMismatchCheck && extensionType === 'extension' && isKnownCrossVersionModifierExtensionUrl(canonicalUrl)) {
    issues.push(createExtensionModifierMismatchIssue(
      typeof extension.url === 'string' ? extension.url : canonicalUrl,
      extensionType,
      path,
      resourceType,
    ));
  }
  issues.push(createUnavailableExtensionDefinitionIssue(
    canonicalUrl,
    effectiveExtensionType,
    path,
    resourceType,
    isCrossVersion
      ? expectedCrossVersionPackage(canonicalUrl, targetRelease)
      : expectedHl7ExtensionPackPackage(canonicalUrl, targetRelease),
  ));
  return issues;
}

function extensionModifierPlacementIssues(
  extension: Record<string, unknown>,
  structureDef: StructureDefinition,
  profileUrl: string,
  path: string,
  resourceType: string,
  extensionType?: 'extension' | 'modifierExtension',
  skipModifierMismatchCheck = false,
): ValidationIssue[] {
  if (!extensionType || skipModifierMismatchCheck) return [];
  const rootElement = structureDef.snapshot?.element?.find(el => el.path === 'Extension');
  if (!rootElement) return [];
  const declaredModifier = rootElement.isModifier === true;
  if ((extensionType === 'modifierExtension' && !declaredModifier)
    || (extensionType === 'extension' && declaredModifier)) {
    return [createExtensionModifierMismatchIssue(
      typeof extension.url === 'string' ? extension.url : profileUrl,
      extensionType,
      path,
      resourceType,
    )];
  }
  return [];
}

const nestedDefinitionOwners = new WeakMap<ExtensionDefinition, StructureDefinition>();

export interface ExtensionDefinitionContext {
  byUrl: Map<string, ExtensionDefinition>;
  byPath: Map<string, Map<string, ExtensionDefinition[]>>;
  elements: ElementDefinition[];
}

export function extractExtensionDefinitions(
  profileSD: StructureDefinition
): ExtensionDefinitionContext {
  const byUrl = new Map<string, ExtensionDefinition>();
  const byPath = new Map<string, Map<string, ExtensionDefinition[]>>();
  const elements = profileSD.snapshot?.element || profileSD.differential?.element || [];

  for (const element of elements) {
    if (!element.path || (!element.path.endsWith('.extension') && !element.path.endsWith('.modifierExtension'))) {
      continue;
    }

    const normalizedPath = normalizeElementPath(element.path);

    const extensionUrl = identifyExtensionUrl(element);
    if (!extensionUrl) {
      continue;
    }

    if (!byPath.has(normalizedPath)) {
      byPath.set(normalizedPath, new Map<string, ExtensionDefinition[]>());
    }

    const extDef: ExtensionDefinition = {
      url: extensionUrl,
      path: normalizedPath,
      ...(element.id ? { elementId: element.id } : {}),
      min: element.min ?? 0,
      max: element.max || '*',
      isModifier: element.isModifier || false,
      typeCodes: element.type?.map((t) => t.code) ?? [],
      profileUrl: extractExtensionProfileUrl(element),
      sliceName: element.sliceName
    };

    byUrl.set(extensionUrl, extDef);
    const definitionsForUrl = byPath.get(normalizedPath)!.get(extensionUrl) ?? [];
    definitionsForUrl.push(extDef);
    byPath.get(normalizedPath)!.set(extensionUrl, definitionsForUrl);
  }

  logger.debug(`[ExtensionValidator] Found ${byUrl.size} extension definitions across ${byPath.size} element paths`);
  return { byUrl, byPath, elements };
}

export function extractSubExtensionDefinitions(
  parentSD: StructureDefinition
): Map<string, ExtensionDefinition> {
  const result = new Map<string, ExtensionDefinition>();
  const elements = parentSD.snapshot?.element || parentSD.differential?.element || [];

  // Keep the first matching child, including when a supplied snapshot has duplicate IDs.
  const childrenById = new Map<string, ElementDefinition>();
  for (const child of elements) {
    if (typeof child.id === 'string' && (child.path === 'Extension.extension.url' || child.id.endsWith('.value[x]'))
      && !childrenById.has(child.id)) {
      childrenById.set(child.id, child);
    }
  }

  for (const element of elements) {
    if (!element.path?.endsWith('Extension.extension')) continue;
    const urlElement = element.id ? childrenById.get(`${element.id}.url`) : undefined;
    const url = identifyExtensionUrl(element) ?? (urlElement && identifyExtensionUrl(urlElement));
    if (!url) continue;

    const inlineValueElement = element.id ? childrenById.get(`${element.id}.value[x]`) : undefined;

    const definition: ExtensionDefinition = {
      url,
      path: element.path,
      ...(element.id ? { elementId: element.id } : {}),
      min: element.min ?? 0,
      max: element.max || '*',
      isModifier: element.isModifier || false,
      typeCodes: element.type?.map(t => t.code) ?? [],
      profileUrl: extractExtensionProfileUrl(element),
      ...(inlineValueElement ? { inlineValueElement } : {}),
      ...(parentSD.url ? { ownerProfileUrl: parentSD.url } : {}),
      ...(parentSD.url && parentSD.version ? { ownerProfileVersion: parentSD.version } : {}),
      sliceName: element.sliceName,
    };
    nestedDefinitionOwners.set(definition, parentSD);
    result.set(url, definition);
  }

  return result;
}

/** A nested slice keeps the actual definition that declared it. */
export function definitionReferencingProfile(
  definition: ExtensionDefinition | undefined,
  validatedProfile: ProfileReferenceSource,
): ProfileReferenceSource {
  return (definition && nestedDefinitionOwners.get(definition)) ?? validatedProfile;
}

export function normalizeElementPath(path: string): string {
  return path
    .split('.')
    .map(segment => segment.split(':')[0])
    .join('.');
}

export function identifyExtensionUrl(element: ElementDefinition): string | undefined {
  if (typeof element.fixedUri === 'string' && element.fixedUri.length > 0) {
    return normalizeExtensionUrlForMatching(element.fixedUri);
  }
  if (typeof element.patternUri === 'string' && element.patternUri.length > 0) {
    return normalizeExtensionUrlForMatching(element.patternUri);
  }

  const extensionType = element.type?.find(type => type.code === 'Extension');
  if (extensionType?.profile && extensionType.profile.length > 0) {
    return normalizeExtensionUrlForMatching(extensionType.profile[0]);
  }

  return undefined;
}

export function normalizeExtensionUrlForMatching(url: string): string {
  return url.split('|')[0] || url;
}

export function extractExtensionProfileUrl(element: ElementDefinition): string | undefined {
  const extensionType = element.type?.find(type => type.code === 'Extension');
  if (extensionType?.profile && extensionType.profile.length > 0) {
    return extensionType.profile[0];
  }
  return undefined;
}

export interface ExtensionInstanceRuleDependencies {
  elementRulesValidator: ElementRulesValidator;
  extensionProfileCache: BoundedLruCache<string, StructureDefinition>;
  sdFHIRPathExecutor: SDFHIRPathExecutor;
  sdLoader: StructureDefinitionLoader;
  snapshotGenerator?: SnapshotGenerator;
  typeValidator: TypeValidator;
  valueSetValidator: ValueSetValidator;
}

interface ExtensionInstanceRuleInput {
  context: ExtensionValidationContext;
  definition: ExtensionDefinition | undefined;
  extension: Record<string, unknown>;
  extensionPath: string;
  extensionType: 'extension' | 'modifierExtension';
  skipUniversalChecks: boolean;
  url: string;
}

export async function validateExtensionInstanceRules(
  dependencies: ExtensionInstanceRuleDependencies,
  input: ExtensionInstanceRuleInput,
): Promise<ValidationIssue[]> {
  const issues: ValidationIssue[] = [];
  const resourceType = resourceTypeOf(input.context.resource, 'Unknown');

  if (!input.definition && input.context.strictMode) {
    issues.push(createValidationIssue({
      code: 'profile-extension-not-in-profile',
      path: input.extensionPath,
      resourceType,
      messageParams: { url: input.url, profileUrl: input.context.profileSD.url },
    }));
  }
  if (!input.skipUniversalChecks) {
    issues.push(...validateExtensionStructure(
      input.extension,
      input.extensionType,
      input.extensionPath,
      resourceType,
    ));
  }
  if (input.definition) {
    issues.push(...await validateDefinedExtension(
      dependencies,
      input.extension,
      input.definition,
      input.extensionType,
      input.extensionPath,
      input.context,
    ));
  }

  return issues;
}

async function validateDefinedExtension(
  dependencies: ExtensionInstanceRuleDependencies,
  extension: Record<string, unknown>,
  definition: ExtensionDefinition,
  extensionType: 'extension' | 'modifierExtension',
  extensionPath: string,
  context: ExtensionValidationContext,
): Promise<ValidationIssue[]> {
  const issues: ValidationIssue[] = [];
  const resourceType = resourceTypeOf(context.resource, 'Unknown');
  const reportedModifierMismatch = extensionType === 'modifierExtension' && !definition.isModifier;
  if (reportedModifierMismatch) {
    issues.push(createExtensionModifierMismatchIssue(
      typeof extension.url === 'string' ? extension.url : definition.url,
      extensionType,
      extensionPath,
      resourceType,
    ));
  }
  const valueTypeCodes = definition.typeCodes?.filter(type => type !== 'Extension') ?? [];
  if (valueTypeCodes.length > 0) {
    issues.push(...validateExtensionValueType(
      extension,
      valueTypeCodes,
      extensionPath,
      resourceType,
    ));
  }
  if (definition.inlineValueElement) {
    issues.push(...await validateExtensionValueElements({
      extension,
      valueElements: [definition.inlineValueElement],
      path: extensionPath,
      profileUrl: definition.ownerProfileUrl ?? context.profileUrl,
      context,
      typeValidator: dependencies.typeValidator,
      valueSetValidator: dependencies.valueSetValidator,
      elementRulesValidator: dependencies.elementRulesValidator,
      sdLoader: dependencies.sdLoader,
    }));
  }
  if (definition.profileUrl) {
    try {
    issues.push(...await validateAgainstExtensionProfile({
      extension,
      extensionType,
      skipModifierMismatchCheck: reportedModifierMismatch,
      profileUrl: definition.profileUrl,
      path: extensionPath,
      context,
      sdLoader: dependencies.sdLoader,
      typeValidator: dependencies.typeValidator,
      valueSetValidator: dependencies.valueSetValidator,
      elementRulesValidator: dependencies.elementRulesValidator,
      profileCache: dependencies.extensionProfileCache,
      sdFHIRPathExecutor: dependencies.sdFHIRPathExecutor,
      snapshotGenerator: dependencies.snapshotGenerator,
      referencingProfile: definitionReferencingProfile(definition, context.profileSD),
    }));
    } catch (error: unknown) {
      if (!(error instanceof ProfileReferenceUnavailableError)) throw error;
      issues.push(profileReferenceUnavailableIssue(error, extensionPath));
    }
  }
  return issues;
}
