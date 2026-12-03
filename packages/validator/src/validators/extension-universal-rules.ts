import { ProfileReferenceUnavailableError, profileReferenceUnavailableIssue } from '../core/profile-reference-authority.js';
import type { ValidationIssue } from '@records-fhir/validation-types';
import { createValidationIssue } from '../issues/index.js';
import { isRecord, resourceTypeOf } from '../core/fhir-resource.js';
import type { ExtensionUsageSite, ExtensionVersionRestriction, NormalizedExtensionContext } from './extension-context-matching.js';
import { validateExtensionContextUsage } from './extension-context-usage.js';
import {
  createExtensionModifierMismatchIssue,
  createUnavailableExtensionDefinitionIssue,
  expectedHl7ExtensionPackPackage,
  isAbsoluteExtensionUrl,
  isKnownHl7ExtensionPackUrl,
  shouldReportUnresolvableExtensionUrl,
  validateExtensionStructure,
  validateKnownHl7ExtensionValueType,
} from './extension-structure-rules.js';
import { validateExampleUrl } from './example-url-rule.js';
import type { ExtensionValidationContext } from './extension-types.js';
import {
  expectedCrossVersionPackage,
  isKnownCrossVersionExtensionUrl,
  isKnownCrossVersionModifierExtensionUrl,
  unsupportedCrossVersionRelease,
} from './extension-xver-urls.js';
import type { FhirReleaseFamily } from './version-specific-use.js';

interface ValidateUniversalExtensionRulesParams {
  extension: unknown;
  extensionType: 'extension' | 'modifierExtension';
  path: string;
  knownUrls: Set<string>;
  context: ExtensionValidationContext;
  visited: Set<string>;
  depth: number;
  maxNestedExtensionDepth: number;
  isNested?: boolean;
  resolveExtensionUrl: (
    url: string,
    fhirVersion: FhirReleaseFamily,
  ) => Promise<'resolvable' | 'unresolvable' | 'undetermined'>;
  getDeclaredContexts: (
    url: string,
    fhirVersion: FhirReleaseFamily,
  ) => Promise<NormalizedExtensionContext[] | null>;
  getContextInvariants?: (
    url: string,
    fhirVersion: FhirReleaseFamily,
  ) => Promise<readonly string[] | null>;
  getVersionRestriction?: (
    url: string,
    fhirVersion: FhirReleaseFamily,
  ) => Promise<ExtensionVersionRestriction | null>;
  resolveLogicalPaths?: (site: ExtensionUsageSite) => Promise<readonly string[] | null>;
  parentElement?: unknown;
  isCoveredByProfileScope?: (
    url: string,
    site: ExtensionUsageSite,
    extensionType: 'extension' | 'modifierExtension',
  ) => Promise<boolean> | boolean;
  /**
   * Checks an extension the profile does not slice against its own
   * definition (value, bindings, invariants), as the reference validator does.
   */
  validateAgainstDefinition?: (
    extension: Record<string, unknown>,
    url: string,
    path: string,
    extensionType: 'extension' | 'modifierExtension',
  ) => Promise<ValidationIssue[]>;
  site: ExtensionUsageSite;
}

export async function validateUniversalExtensionRules({
  extension,
  extensionType,
  path,
  knownUrls,
  context,
  visited,
  depth,
  maxNestedExtensionDepth,
  isNested = false,
  resolveExtensionUrl,
  getDeclaredContexts,
  getContextInvariants,
  getVersionRestriction,
  resolveLogicalPaths,
  parentElement,
  isCoveredByProfileScope,
  validateAgainstDefinition,
  site,
}: ValidateUniversalExtensionRulesParams): Promise<ValidationIssue[]> {
  const issues: ValidationIssue[] = [];

  if (!isRecord(extension)) return issues;

  const url = typeof extension.url === 'string' ? extension.url : undefined;
  const isAbsoluteUrl = Boolean(url && isAbsoluteExtensionUrl(url));
  let coveredByProfileScope = false;
  if (isAbsoluteUrl && url) {
    try {
      coveredByProfileScope = isCoveredByProfileScope
        ? await isCoveredByProfileScope(url, site, extensionType)
        : (!isNested && knownUrls.has(url));
    } catch (error: unknown) {
      if (!(error instanceof ProfileReferenceUnavailableError)) throw error;
      issues.push(profileReferenceUnavailableIssue(error, path));
    }
  }
  issues.push(...await retainUnavailableExtensionIssues(() => validateExtensionUrlRules({
    url,
    extensionType,
    path,
    knownUrls,
    context,
    isNested,
    ownedByParent: isNested && coveredByProfileScope,
    resolveExtensionUrl,
  }), path));

  if (url) {
    issues.push(...validateExtensionStructure(
      extension,
      extensionType,
      path,
      resourceTypeOf(context.resource, 'Unknown'),
    ));
    issues.push(...await retainUnavailableExtensionIssues(() => validateExtensionContextUsage({
      url,
      path,
      site,
      resourceType: resourceTypeOf(context.resource, 'Unknown'),
      fhirVersion: context.selectedRelease ?? context.fhirVersion,
      extension,
      parentElement,
      resource: context.resource,
      rootResource: context.rootResource,
      getDeclaredContexts,
      getContextInvariants,
      getVersionRestriction,
      resolveLogicalPaths,
    }), path));
    if (validateAgainstDefinition && isAbsoluteUrl && !coveredByProfileScope && !url.includes('|')) {
      issues.push(...await retainUnavailableExtensionIssues(() => validateAgainstDefinition(extension, url, path, extensionType), path));
    }
  }

  issues.push(...validateKnownHl7ExtensionValueType(
    extension,
    path,
    resourceTypeOf(context.resource, 'Unknown'),
  ));

  if (Array.isArray(extension.extension) && depth < maxNestedExtensionDepth) {
    const nestedSite: ExtensionUsageSite = {
      resourceType: site.resourceType,
      elementPath: `${site.elementPath}.extension`,
      attachment: 'nested-extension',
      parentExtensionUrl: url,
    };
    for (let i = 0; i < extension.extension.length; i++) {
      const nested = extension.extension[i];
      const nestedPath = `${path}.extension[${i}]`;
      visited.add(nestedPath);
      const nestedIssues = await validateUniversalExtensionRules({
        extension: nested,
        extensionType: 'extension',
        path: nestedPath,
        knownUrls,
        context,
        visited,
        depth: depth + 1,
        maxNestedExtensionDepth,
        isNested: true,
        resolveExtensionUrl,
        getDeclaredContexts,
        getContextInvariants,
        getVersionRestriction,
        resolveLogicalPaths,
        parentElement: extension,
        isCoveredByProfileScope,
        validateAgainstDefinition,
        site: nestedSite,
      });
      issues.push(...nestedIssues);
    }
  }

  return issues;
}

async function validateExtensionUrlRules({
  url,
  extensionType,
  path,
  knownUrls,
  context,
  isNested,
  ownedByParent,
  resolveExtensionUrl,
}: Pick<ValidateUniversalExtensionRulesParams,
  'extensionType' | 'path' | 'knownUrls' | 'context' | 'resolveExtensionUrl'
> & {
  url: string | undefined;
  isNested: boolean;
  ownedByParent: boolean;
}): Promise<ValidationIssue[]> {
  const resourceType = resourceTypeOf(context.resource, 'Unknown');
  const issues: ValidationIssue[] = [];
  const checkAbsolute = !isNested || (Boolean(url && isAbsoluteExtensionUrl(url)) && !ownedByParent);

  if (!url || url === '') {
    issues.push(createValidationIssue({
      code: 'profile-extension-url-missing',
      path,
      resourceType,
      messageParams: { extensionType },
    }));
  } else if (!isNested && !isAbsoluteExtensionUrl(url)) {
    issues.push(createValidationIssue({
      code: 'profile-extension-url-not-absolute',
      path,
      resourceType,
      messageParams: { url, extensionType },
    }));
  } else if (checkAbsolute && url.includes('|')) {
    issues.push(...createVersionedUrlIssues(url, path, resourceType));
  } else if (checkAbsolute && (isNested || !knownUrls.has(url)) && shouldReportUnresolvableExtensionUrl(url)) {
    // A failed lookup establishes neither absence nor successful validation.
    const targetRelease = context.selectedRelease ?? context.fhirVersion;
    const resolution = await resolveExtensionUrl(url, targetRelease);
    const unsupportedRelease = resolution === 'unresolvable' ? unsupportedCrossVersionRelease(url) : undefined;
    const isCrossVersionKnown = resolution === 'unresolvable' && isKnownCrossVersionExtensionUrl(url, extensionType);
    const isKnownPack = resolution === 'unresolvable' && isKnownHl7ExtensionPackUrl(url);
    const resolvable = resolution === 'resolvable' || isCrossVersionKnown || isKnownPack;
    if (unsupportedRelease) {
      issues.push(createValidationIssue({
        code: 'profile-extension-url-version-invalid',
        path,
        resourceType,
        messageParams: { url, version: unsupportedRelease },
      }));
    } else if (!resolvable && resolution !== 'undetermined') {
      issues.push(createUnresolvedExtensionIssue(url, extensionType, path, resourceType));
    } else if (!resolvable) {
      issues.push(createValidationIssue({
        code: 'profile-extension-validation-error', path, resourceType,
        severityOverride: extensionType === 'modifierExtension' ? 'error' : 'information',
        customMessage: `The definition of ${extensionType} ${url} could not be checked because its loader failed. Extension conformance remains undetermined.`,
        details: { checkOutcome: 'execution-failure', validationComplete: false, validationStatus: 'incomplete',
          reason: 'extension-resolution-undetermined', extensionType, url },
      }));
    } else if (isCrossVersionKnown || isKnownPack) {
      if (isCrossVersionKnown && extensionType === 'extension' && isKnownCrossVersionModifierExtensionUrl(url)) {
        issues.push(createExtensionModifierMismatchIssue(url, extensionType, path, resourceType));
      }
      issues.push(createUnavailableExtensionDefinitionIssue(
        url,
        extensionType,
        path,
        resourceType,
        isCrossVersionKnown
          ? expectedCrossVersionPackage(url, targetRelease)
          : expectedHl7ExtensionPackPackage(url, targetRelease),
      ));
    }
  }
  if (url && !isNested) {
    const exampleUrlIssue = validateExampleUrl(url, 'uri', `${path}.url`, resourceType, context.profileUrl);
    if (exampleUrlIssue) issues.push(exampleUrlIssue);
  }

  return issues;
}

/**
 * The HL7 reference validator rejects any extension it cannot resolve ("could
 * not be found so is not allowed here"), whatever its domain, unless the
 * caller explicitly allows unknown extensions. A modifierExtension carries its
 * own message because it can never be safely ignored.
 */
function createUnresolvedExtensionIssue(
  url: string,
  extensionType: 'extension' | 'modifierExtension',
  path: string,
  resourceType: string,
): ValidationIssue {
  const isModifier = extensionType === 'modifierExtension';
  return createValidationIssue({
    code: 'profile-extension-not-found',
    path,
    resourceType,
    messageParams: { url },
    severityOverride: 'error',
    details: { checkOutcome: 'unverified', validationComplete: false, validationStatus: 'incomplete',
      reason: 'extension-definition-unavailable', extensionType, url },
    ...(!isModifier && {
      customMessage: `The definition of extension ${url} is unavailable in the selected profile sources; its conformance could not be determined. Verify its StructureDefinition or package availability.`,
    }),
    ...(isModifier && {
      customMessage: `The modifier extension ${url} could not be resolved; unrecognised modifier extensions cannot be safely ignored — verify its StructureDefinition or package availability`,
    }),
  });
}

function createVersionedUrlIssues(
  url: string,
  path: string,
  resourceType: string,
): ValidationIssue[] {
  return [
    createValidationIssue({
      code: 'profile-extension-url-versioned',
      path,
      resourceType,
      customMessage: `The extension URL must not contain a version. The versioned URL '${url}' is not a valid extension identifier — strip the '|<version>' suffix.`,
      severityOverride: 'error',
      details: { url },
    }),
    createValidationIssue({
      code: 'profile-extension-url-fixed-mismatch',
      path: `${path}.url`,
      resourceType,
      customMessage: `Extension.url value '${url}' must be the unversioned canonical URL (the version pipe '|<version>' is not permitted here).`,
      severityOverride: 'error',
      details: { url },
    }),
  ];
}

async function retainUnavailableExtensionIssues(run: () => Promise<ValidationIssue[]>, path: string): Promise<ValidationIssue[]> {
  try { return await run(); }
  catch (error: unknown) {
    if (!(error instanceof ProfileReferenceUnavailableError)) throw error;
    return [profileReferenceUnavailableIssue(error, path)];
  }
}
