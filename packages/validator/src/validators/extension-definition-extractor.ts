import type { ProfileReferenceSource } from '../core/profile-reference-pins.js';
import type { ElementDefinition, StructureDefinition } from '../core/structure-definition-types.js';
import { logger } from '../logger.js';
import type { ExtensionDefinition } from './extension-types.js';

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
