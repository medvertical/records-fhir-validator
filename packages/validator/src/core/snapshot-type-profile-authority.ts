import { elementTypeProfileSource, recordElementTypeProfileSource, copyElementTypeProfileSource,
  elementTypeTargetProfileSource, recordElementTypeTargetProfileSource, copyElementTypeTargetProfileSource } from '../package/element-profile-reference-provenance.js';
import { lookupProfilePackageProvenance, lookupProfilePackageDirectory, copyProfilePackageProvenance } from '../package/canonical-pin-provenance.js';
import type { ProfileReferenceSource } from './profile-reference-authority.js';
import type { ElementDefinition, StructureDefinition } from './structure-definition-types.js';

type ElementType = NonNullable<ElementDefinition['type']>[number];
export function recordSnapshotTypeSources(elements: readonly ElementDefinition[], source: ProfileReferenceSource): void {
  const identity: ProfileReferenceSource = { url: source.url, version: source.version };
  copyProfilePackageProvenance(source, identity);
  Object.freeze(identity);
  if (!Array.isArray(elements)) return;
  for (const element of elements) {
    if (!element || !Array.isArray(element.type)) continue;
    for (const type of element.type) {
      if (type && typeof type === 'object' && !Array.isArray(type)) {
        recordElementTypeProfileSource(type, identity);
        recordElementTypeTargetProfileSource(type, identity);
      }
    }
  }
}
export function snapshotTypeSource(type: ElementType, fallback: ProfileReferenceSource): ProfileReferenceSource {
  return elementTypeProfileSource(type) ?? fallback;
}
export const copySnapshotTypeSource = copyElementTypeProfileSource;
export const copySnapshotTargetProfileSource = copyElementTypeTargetProfileSource;
export function snapshotTargetProfileSource(type: ElementType, fallback: ProfileReferenceSource): ProfileReferenceSource {
  return elementTypeTargetProfileSource(type) ?? fallback;
}
function cloneElementData<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    const out = new Array<unknown>(value.length);
    for (let i = 0; i < value.length; i++) {
      const item = value[i];
      if (item === null || typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean') {
        out[i] = item;
      } else if (item === undefined || typeof item === 'function' || typeof item === 'symbol') {
        out[i] = null;
      } else {
        out[i] = cloneElementData(item);
      }
    }
    return out as T;
  }
  const maybeJson = value as { toJSON?: unknown };
  if (typeof maybeJson.toJSON === 'function') {
    return JSON.parse(JSON.stringify(value)) as T;
  }
  const out: Record<string, unknown> = {};
  const keys = Object.keys(value);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const prop = (value as Record<string, unknown>)[key];
    if (prop === null || typeof prop === 'string' || typeof prop === 'number' || typeof prop === 'boolean') {
      out[key] = prop;
    } else if (prop !== undefined && typeof prop !== 'function' && typeof prop !== 'symbol') {
      out[key] = cloneElementData(prop);
    }
  }
  return out as T;
}

export function cloneSnapshotElements(elements: readonly ElementDefinition[]): ElementDefinition[] {
  const copies = cloneElementData(elements) as ElementDefinition[];
  for (let index = 0; index < copies.length; index++) {
    const originalTypes = elements[index].type;
    const copiedTypes = copies[index].type;
    if (!originalTypes || !copiedTypes) continue;
    for (let typeIndex = 0; typeIndex < copiedTypes.length; typeIndex++) {
      const original = originalTypes[typeIndex];
      const copy = copiedTypes[typeIndex];
      if (original && copy) {
        copySnapshotTypeSource(original, copy);
        copySnapshotTargetProfileSource(original, copy);
      }
    }
  }
  return copies;
}
export function snapshotTypeProfileKey(element: ElementDefinition): string | undefined {
  const reference = element.type?.length === 1 && element.type[0].profile?.length === 1 ? element.type[0].profile[0] : undefined;
  const id = element.id ?? element.path;
  return reference && id ? JSON.stringify([id, reference]) : undefined;
}

export function snapshotTypeRecursionKey(reference: string, source: ProfileReferenceSource, family: 'R4' | 'R5' | 'R6'): string {
  return JSON.stringify([reference, family, source.url, source.version,
    lookupProfilePackageProvenance(source), lookupProfilePackageDirectory(source)]);
}

/**
 * Copy root-level constraints from a datatype profile (`tp-root-string`,
 * `tp-root-cc`) onto the snapshot element that uses it, so violations are
 * checked once through the element definition without duplicating checks.
 */
export function mergeTypeProfileRootConstraints(
  element: ElementDefinition,
  root: ElementDefinition,
  profileUrl: string | undefined,
  hasExplicitDiffBinding: boolean,
): void {
  if (typeof root.maxLength === 'number') {
    element.maxLength = typeof element.maxLength === 'number'
      ? Math.min(element.maxLength, root.maxLength)
      : root.maxLength;
  }
  if (Array.isArray(root.constraint) && root.constraint.length > 0) {
    const existingKeys = new Set((element.constraint ?? []).map(c => c.key));
    const additions = root.constraint
      .filter(c => c.key && !existingKeys.has(c.key))
      .map(c => ({ ...c, source: c.source ?? profileUrl }));
    if (additions.length > 0) {
      element.constraint = [...(element.constraint ?? []), ...additions];
    }
  }
  if (root.binding && !hasExplicitDiffBinding) {
    element.binding = { ...root.binding };
  }
  for (const key of Object.keys(root)) {
    const isBoundRule = key.startsWith('fixed') || key.startsWith('pattern')
      || key.startsWith('minValue') || key.startsWith('maxValue');
    if (isBoundRule && element[key] === undefined && root[key] !== undefined) {
      element[key] = root[key];
    }
  }
}

/**
 * Local `#Type.path` contentReferences inherited from a base definition
 * (e.g. `Parameters.parameter.part` -> `#Parameters.parameter`) refer to the
 * base structure's content model, not the derived constraint profile's own
 * top-level constraints (such as `patternString` on `Parameters.parameter.name`).
 * Qualifying them with `baseProfileUrl` matches HL7 IG Publisher snapshots.
 */
export function qualifyInheritedContentReferences(
  baseElements: ElementDefinition[],
  baseProfileUrl: string | undefined,
  derivedProfile: StructureDefinition,
): ElementDefinition[] {
  if (!baseProfileUrl || derivedProfile.derivation === 'specialization') return baseElements;
  const baseCanonical = baseProfileUrl.split('|')[0];
  const derivedCanonical = derivedProfile.url?.split('|')[0];
  if (!baseCanonical || baseCanonical === derivedCanonical) return baseElements;
  let changed = false;
  const qualified = baseElements.map(element => {
    if (typeof element.contentReference === 'string' && element.contentReference.startsWith('#')) {
      changed = true;
      return { ...element, contentReference: `${baseCanonical}${element.contentReference}` };
    }
    return element;
  });
  return changed ? qualified : baseElements;
}
