import { createValidationIssue } from '../issues/index.js';
import type { ValidationIssue } from '@records-fhir/validation-types';
import {
  checkExtensionContextUsage,
  type ExtensionUsageSite,
  type ExtensionVersionRestriction,
  type NormalizedExtensionContext,
} from './extension-context-matching.js';
import { evaluateFhirPathContextExpression } from './extension-context-fhirpath.js';
import { evaluateExtensionContextInvariants } from './extension-context-invariant.js';
import { isAbsoluteExtensionUrl } from './extension-structure-rules.js';
import { unsupportedCrossVersionRelease } from './extension-xver-urls.js';
import type { FhirReleaseFamily } from './version-specific-use.js';

export interface ExtensionContextCheckInput {
  url: string;
  path: string;
  site: ExtensionUsageSite;
  resourceType: string;
  fhirVersion: FhirReleaseFamily;
  extension?: Record<string, unknown>;
  parentElement?: unknown;
  resource?: unknown;
  rootResource?: unknown;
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
  /** Names of the element the extension sits on; null when they cannot be resolved. */
  resolveLogicalPaths?: (site: ExtensionUsageSite) => Promise<readonly string[] | null>;
}

/**
 * Checks a resolved extension against the usage contexts its own
 * StructureDefinition declares. Unresolvable extensions and contexts the
 * matcher cannot evaluate produce no issue — the open-world severity rules
 * for unknown extensions already cover the former, and guessing on the
 * latter would fabricate violations.
 */
export async function validateExtensionContextUsage(
  input: ExtensionContextCheckInput,
): Promise<ValidationIssue[]> {
  if (!isAbsoluteExtensionUrl(input.url) || input.url.includes('|')) return [];

  const restriction = await input.getVersionRestriction?.(input.url, input.fhirVersion) ?? null;
  if (restriction) {
    const boundRole = restriction.kind === 'too-late' ? 'latest' : 'earliest';
    return [createValidationIssue({
      code: 'business-rule-violation',
      path: input.path,
      resourceType: input.resourceType,
      customMessage: `The definition of the extension '${input.url}' specifies that the ${boundRole} version it can be used with is ${restriction.bound}, but this context of use is version ${restriction.current}`,
      details: { url: input.url, kind: restriction.kind, bound: restriction.bound, current: restriction.current },
    })];
  }

  const declared = await input.getDeclaredContexts(input.url, input.fhirVersion);
  const crossVersion = declared ? null : crossVersionElementContext(input.url);
  const contexts = declared ?? (crossVersion ? [crossVersion.context] : null);
  if (!contexts || contexts.length === 0) return [];

  const wantsElementPaths = contexts.some(context => context.type === 'element');
  const logicalPaths = wantsElementPaths
    ? input.site.attachment === 'element'
      ? await input.resolveLogicalPaths?.(input.site) ?? null
      : input.site.attachment === 'nested-extension'
        ? ['Extension', 'Element', input.site.elementPath]
        : null
    : null;
  const site = logicalPaths ? { ...input.site, logicalPaths } : input.site;
  const engineVersion = input.fhirVersion === 'R4B' ? 'R4' : input.fhirVersion;
  const verdict = checkExtensionContextUsage(
    contexts,
    site,
    expression => evaluateFhirPathContextExpression({
      expression,
      resource: input.resource,
      rootResource: input.rootResource,
      parentElement: input.parentElement,
      fhirVersion: engineVersion,
    }),
  );
  if (verdict === 'violation') {
    return [createValidationIssue({
      code: 'profile-extension-context-wrong',
      path: input.path,
      resourceType: input.resourceType,
      customMessage: crossVersion
        ? `The extension ${input.url} from FHIR version ${crossVersion.release} is not allowed to be used at this point `
          + `(this element is [${input.site.elementPath}]; allowed for this version = ${formatDeclaredContexts(contexts)}; `
          + 'this is a warning since contexts may be renamed between FHIR versions)'
        : `The extension ${input.url} is not allowed to be used at this point `
          + `(this element is [${input.site.elementPath}]; `
          + `allowed = ${formatDeclaredContexts(contexts)})`,
      ...(crossVersion ? { severityOverride: 'warning' as const } : {}),
      details: {
        url: input.url,
        elementPath: input.site.elementPath,
        declaredContexts: formatDeclaredContexts(contexts),
      },
    })];
  }

  if (input.getContextInvariants && input.extension && input.parentElement !== undefined) {
    const invariants = await input.getContextInvariants(input.url, input.fhirVersion);
    if (invariants && invariants.length > 0) {
      return evaluateExtensionContextInvariants({
        url: input.url,
        path: input.path,
        elementPath: input.site.elementPath,
        resourceType: input.resourceType,
        fhirVersion: engineVersion,
        invariants,
        parentElement: input.parentElement,
        extension: input.extension,
        resource: input.resource,
        rootResource: input.rootResource,
      });
    }
  }
  return [];
}

const CROSS_VERSION_ELEMENT = /^https?:\/\/hl7\.org\/fhir\/(\d\.\d)\/StructureDefinition\/extension-([A-Z][A-Za-z0-9]*(?:\.[a-z][A-Za-z0-9]*(?:\[x\])?)+)$/;

/**
 * A cross-version extension stands for an element of another FHIR release
 * and belongs on that element's parent. Without a definition to say so, the
 * reference validator derives the context from the url, and only warns on a
 * mismatch since contexts may be renamed between releases.
 */
function crossVersionElementContext(url: string): { release: string; context: NormalizedExtensionContext } | null {
  if (unsupportedCrossVersionRelease(url)) return null;
  const match = url.match(CROSS_VERSION_ELEMENT);
  if (!match) return null;
  const parent = match[2].slice(0, match[2].lastIndexOf('.'));
  return { release: match[1], context: { type: 'element', expression: parent } };
}

const CONTEXT_TYPE_PREFIX: Record<NormalizedExtensionContext['type'], string> = {
  element: 'e',
  extension: 'x',
  fhirpath: 'p',
  unknown: '?',
};

function formatDeclaredContexts(contexts: NormalizedExtensionContext[]): string {
  return contexts
    .map(context => `${CONTEXT_TYPE_PREFIX[context.type]}:${context.expression}`)
    .join(', ');
}
