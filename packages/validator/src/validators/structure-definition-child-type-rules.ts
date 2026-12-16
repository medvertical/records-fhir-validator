import type { ValidationIssue } from '@records-fhir/validation-types';
import { createValidationIssue } from '../issues/index.js';
import type { ElementDefinition, StructureDefinition } from '../core/structure-definition-types.js';
import type { StructureDefinitionLoader } from '../core/structure-definition-loader.js';

interface KnownChildren {
  names: Set<string>;
  choicePrefixes: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stripVersion(url: string): string {
  return url.split('|')[0] ?? url;
}

async function loadTypeSdCached(
  url: string,
  referencingSd: StructureDefinition,
  fhirVersion: 'R4' | 'R5' | 'R6',
  sdLoader: StructureDefinitionLoader,
  cache: Map<string, StructureDefinition | null>,
): Promise<StructureDefinition | null> {
  if (cache.has(url)) return cache.get(url) ?? null;
  let loaded: StructureDefinition | null = null;
  try {
    loaded = typeof sdLoader.loadReferencedProfile === 'function'
      ? await sdLoader.loadReferencedProfile(url, referencingSd, fhirVersion)
      : await sdLoader.loadProfile(url, fhirVersion);
  } catch {
    loaded = null;
  }
  cache.set(url, loaded);
  return loaded;
}

async function collectDirectChildNames(
  typeSd: StructureDefinition,
  fhirVersion: 'R4' | 'R5' | 'R6',
  sdLoader: StructureDefinitionLoader,
  sdCache: Map<string, StructureDefinition | null>,
  childCache: Map<string, KnownChildren>,
): Promise<KnownChildren> {
  const canonicalKey = stripVersion(typeSd.url || typeSd.name || '');
  const existing = canonicalKey ? childCache.get(canonicalKey) : undefined;
  if (existing) return existing;

  const names = new Set<string>();
  const choicePrefixes: string[] = [];
  const visited = new Set<string>();
  let current: StructureDefinition | null = typeSd;

  for (let depth = 0; depth < 10 && current; depth++) {
    const curCanon = stripVersion(current.url || '');
    if (curCanon && visited.has(curCanon)) break;
    if (curCanon) visited.add(curCanon);

    for (const elements of [current.snapshot?.element, current.differential?.element]) {
      if (!Array.isArray(elements) || elements.length === 0) continue;
      const rootPath = typeof elements[0]?.path === 'string' ? elements[0].path : '';
      if (!rootPath) continue;
      const prefix = `${rootPath}.`;
      for (const candidate of elements) {
        if (!isRecord(candidate) || typeof candidate.path !== 'string') continue;
        if (!candidate.path.startsWith(prefix)) continue;
        const remainder = candidate.path.slice(prefix.length);
        if (!remainder || remainder.includes('.')) continue;
        const baseName = remainder.split(':')[0];
        if (!baseName) continue;
        names.add(baseName);
        if (baseName.endsWith('[x]') && baseName.length > 3) {
          choicePrefixes.push(baseName.slice(0, -3));
        }
      }
    }

    const baseUrl = typeof current.baseDefinition === 'string' ? current.baseDefinition : '';
    if (!baseUrl) break;
    current = await loadTypeSdCached(baseUrl, current, fhirVersion, sdLoader, sdCache);
  }

  const result = { names, choicePrefixes };
  if (canonicalKey) childCache.set(canonicalKey, result);
  return result;
}

function matchesKnownChild(childSegment: string, known: KnownChildren): boolean {
  const cleanChild = childSegment.split(':')[0];
  if (!cleanChild) return false;
  if (known.names.has(cleanChild)) return true;
  return known.choicePrefixes.some(
    prefix => cleanChild.startsWith(prefix) && cleanChild.length > prefix.length && /[A-Z]/.test(cleanChild[prefix.length]),
  );
}

function formatTypeName(typeCode: string, typeSd: StructureDefinition): string {
  if (!/^https?:\/\//.test(typeCode)) return typeCode;
  if (typeof typeSd.name === 'string' && typeSd.name.length > 0) return typeSd.name;
  return typeCode.split('/').pop() || typeCode;
}

/**
 * Validate that in logical models and specializations, child elements declared
 * beneath an element with concrete type(s) only constrain elements defined by
 * every concrete parent type. Abstract parent types (e.g. `BackboneElement`)
 * may introduce new child elements freely.
 */
export async function validateSdChildElementTypes(
  sd: StructureDefinition,
  fhirVersion: 'R4' | 'R5' | 'R6',
  sdLoader: StructureDefinitionLoader,
): Promise<ValidationIssue[]> {
  if (sd.kind !== 'logical' && sd.derivation !== 'specialization') return [];
  const elements = sd.differential?.element;
  if (!Array.isArray(elements) || elements.length === 0) return [];

  const diffByPath = new Map<string, ElementDefinition>();
  for (const elem of elements) {
    if (!isRecord(elem) || typeof elem.path !== 'string') continue;
    if (!elem.sliceName && !diffByPath.has(elem.path)) {
      diffByPath.set(elem.path, elem);
    }
  }

  const sdCache = new Map<string, StructureDefinition | null>();
  const childCache = new Map<string, KnownChildren>();
  const issues: ValidationIssue[] = [];

  for (let i = 0; i < elements.length; i++) {
    const elem = elements[i];
    if (!isRecord(elem) || typeof elem.path !== 'string') continue;
    const dot = elem.path.lastIndexOf('.');
    if (dot <= 0) continue;
    const parentPath = elem.path.slice(0, dot);
    const childSegment = elem.path.slice(dot + 1);
    if (!parentPath.includes('.') || !childSegment) continue;

    const parentElem = diffByPath.get(parentPath);
    if (!parentElem || !Array.isArray(parentElem.type) || parentElem.type.length === 0) continue;

    for (const typeSpec of parentElem.type) {
      if (!isRecord(typeSpec) || typeof typeSpec.code !== 'string') continue;
      const typeCode = typeSpec.code.trim();
      if (!typeCode || typeCode.startsWith('http://hl7.org/fhirpath/System.')) continue;

      const typeUrl = /^https?:\/\//.test(typeCode)
        ? typeCode
        : `http://hl7.org/fhir/StructureDefinition/${typeCode}`;
      const typeSd = await loadTypeSdCached(typeUrl, sd, fhirVersion, sdLoader, sdCache);
      if (!typeSd || typeSd.abstract === true) continue;

      const knownChildren = await collectDirectChildNames(typeSd, fhirVersion, sdLoader, sdCache, childCache);
      if (knownChildren.names.size > 0 && !matchesKnownChild(childSegment, knownChildren)) {
        const typeName = formatTypeName(typeCode, typeSd);
        issues.push(createValidationIssue({
          code: 'sd-concrete-parent-unknown-child',
          path: `StructureDefinition.differential.element[${i}]`,
          resourceType: 'StructureDefinition',
          customMessage:
            `The element ${elem.path} is not defined by the type ${typeName} of its parent element ${parentPath}. ` +
            'New elements can only be defined inside an element with an abstract type (e.g. BackboneElement); ' +
            'inside an element with a concrete type, the children can only constrain elements that the type already defines',
          severityOverride: 'error',
        }));
        break;
      }
    }
  }

  return issues;
}
