import { copyNumberSources } from '../input/number-source.js';
import { copyProfilePackageProvenance } from '../package/canonical-pin-provenance.js';
import { extensionDefinitionCacheKey, loadExtensionProfile, rethrowUnavailableProfile } from './extension-profile-cache.js';
import type { ValidationIssue } from '@records-fhir/validation-types';
import { resourceTypeOf } from '../core/fhir-resource.js';
import type { StructureDefinition } from '../core/structure-definition-types.js';
import type {
  ProfileReferenceSource,
  StructureDefinitionLoader,
} from '../core/structure-definition-loader.js';
import { getOrCreateSharedSnapshotGenerator, type SnapshotGenerator } from '../core/snapshot-generator.js';
import { logger } from '../logger.js';
import type { TypeValidator } from './type-validator.js';
import type { ValueSetValidator } from './valueset-validator.js';
import type { ElementRulesValidator } from './element-rules-validator.js';
import type { ExtensionValidationContext } from './extension-types.js';
import type { SDFHIRPathExecutor } from './sd-fhirpath-executor.js';
import { validationFailureMetadata } from '../utils/validation-execution-failure.js';
import { profileCanonicalMetadata } from '../utils/sensitive-logging-metadata.js';
import type { ExtensionProfileCache } from './extension-profile-cache.js';
import { validateExtensionValueElements } from './extension-value-profile-validation.js';
import {
  createExtensionModifierMismatchIssue,
  createUnavailableExtensionDefinitionIssue,
  expectedHl7ExtensionPackPackage,
  isKnownHl7ExtensionPackUrl,
} from './extension-structure-rules.js';
import {
  expectedCrossVersionPackage,
  isKnownCrossVersionExtensionUrl,
  isKnownCrossVersionModifierExtensionUrl,
} from './extension-xver-urls.js';
import { focusResourceOf } from './sd-fhirpath-focus-resource.js';
import { validateExtensionValueSlicing } from './extension-value-slicing.js';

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
