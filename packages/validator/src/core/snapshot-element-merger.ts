import { AsyncLocalStorage } from 'node:async_hooks';
import { cloneSnapshotElements, copySnapshotTargetProfileSource, copySnapshotTypeSource, mergeTypeProfileRootConstraints, snapshotTypeProfileKey } from './profile-reference-package-inventory.js';
import type { ElementDefinition, StructureDefinition } from './structure-definition-types.js';
import { recordProfilePackageProvenance } from '../package/canonical-pin-context.js';
import { getProfileSource, type ProfileSourceContext } from '../persistence/profile-source.js';

export class SnapshotElementMerger {
  merge(
    baseElements: ElementDefinition[], differentialElements: ElementDefinition[],
    applyConstraints: boolean, typeProfiles: ReadonlyMap<string, ElementDefinition[]> = new Map(),
  ): ElementDefinition[] {
    const differential = this.normalizeDifferential(differentialElements);
    const snapshot = this.mergeElements(baseElements, differential, typeProfiles);
    if (applyConstraints) this.applyConstraints(snapshot, differential);
    this.prepareChoiceTypeSlicing(snapshot);
    return snapshot;
  }

  /** Disjoint choice variants need a type discriminator without restricting omitted allowed types. */
  private prepareChoiceTypeSlicing(elements: ElementDefinition[]): void {
    const identities = new Map<string, number>();
    for (const element of elements) {
      if (typeof element.id === 'string') identities.set(element.id, (identities.get(element.id) ?? 0) + 1);
    }
    for (const base of elements) {
      if (typeof base.path !== 'string' || !base.path.endsWith('[x]') || base.sliceName || base.slicing !== undefined
        || typeof base.id !== 'string' || !base.id || identities.get(base.id) !== 1 || base.path.includes('xtension.value')) continue;
      if (!Array.isArray(base.type) || !base.type.length || !base.type.every(type =>
        type !== null && typeof type === 'object' && typeof type.code === 'string' && /^\S+$/.test(type.code))) continue;
      const allowed = new Set(base.type.map(type => type.code));
      if (allowed.size !== base.type.length) continue;
      const slices = elements.filter(element => element.path === base.path && typeof element.sliceName === 'string'
        && element.sliceName.length > 0 && typeof element.id === 'string' && this.sliceParentScope(element) === base.id);
      if (!slices.length) continue;
      const covered = new Set<string>();
      const disjoint = slices.every(slice => {
        const type = Array.isArray(slice.type) && slice.type.length === 1 ? slice.type[0] : undefined;
        const code = type !== null && typeof type === 'object' && typeof type.code === 'string' ? type.code : undefined;
        if (!code || !allowed.has(code) || covered.has(code) || identities.get(slice.id!) !== 1
          || slice.id !== `${base.id}:${slice.sliceName}`) return false;
        covered.add(code);
        return true;
      });
      if (disjoint) base.slicing = {
        discriminator: [{ type: 'type', path: '$this' }], ordered: false,
        rules: covered.size === allowed.size ? 'closed' : 'open',
      };
    }
  }

  /** Place added elements depth-first within their parent subtree instead of sorting by path. */
  private mergeElements(
    baseElements: ElementDefinition[], differentialElements: ElementDefinition[],
    typeProfiles: ReadonlyMap<string, ElementDefinition[]>,
  ): ElementDefinition[] {
    const mergedElements = cloneSnapshotElements(baseElements);
    const differentialIds = differentialElements.flatMap(element => (element.id ? [element.id] : []));
    const diffBindingIds = new Set(differentialElements.flatMap(e => (e.binding !== undefined && (e.id ?? e.path) ? [e.id ?? e.path!] : [])));
    for (let index = 0; index < mergedElements.length; index++)
      this.expandTypeProfile(mergedElements, index, typeProfiles, differentialIds, diffBindingIds);
    for (const diffElement of differentialElements) {
      if (!diffElement.path) continue;
      const isSliceInstance = Boolean(diffElement.sliceName);
      const isSliceScopedChild = this.isSliceScopedElement(diffElement);
      const existingIndex = isSliceInstance
        ? this.findExistingSliceIndex(mergedElements, diffElement)
        : isSliceScopedChild
          ? mergedElements.findIndex(element => element.id === diffElement.id)
          : this.findUnslicedIndex(mergedElements, diffElement.path);
      const index = existingIndex >= 0 ? existingIndex : this.insertionIndex(mergedElements, diffElement);
      if (existingIndex >= 0) mergedElements[existingIndex] = this.mergeElementProperties(mergedElements[existingIndex], diffElement);
      else mergedElements.splice(index, 0, this.seedAddedElement(mergedElements, diffElement, isSliceInstance, isSliceScopedChild));
      this.expandTypeProfile(mergedElements, index, typeProfiles, differentialIds, diffBindingIds);
    }
    return mergedElements;
  }

  private seedAddedElement(
    elements: ElementDefinition[], diffElement: ElementDefinition, isSliceInstance: boolean, isSliceScopedChild: boolean,
  ): ElementDefinition {
    if (!isSliceInstance && !isSliceScopedChild) return { ...diffElement };
    const baseIndex = this.findUnslicedIndex(elements, diffElement.path!);
    if (baseIndex < 0) return { ...diffElement };
    const seed = cloneSnapshotElements([elements[baseIndex]])[0];
    if (isSliceInstance) { delete seed.slicing; seed.min = 0; }
    seed.id = diffElement.id;
    if (diffElement.sliceName !== undefined) seed.sliceName = diffElement.sliceName;
    return this.mergeElementProperties(seed, diffElement);
  }

  /** Inherit root constraints and child elements from a profiled type once the differential walks into it. */
  private expandTypeProfile(
    elements: ElementDefinition[], index: number, typeProfiles: ReadonlyMap<string, ElementDefinition[]>,
    differentialIds: readonly string[], diffBindingIds: ReadonlySet<string>,
  ): void {
    const element = elements[index];
    const type = element.type?.length === 1 && element.type[0].profile?.length === 1 ? element.type[0] : undefined;
    const profile = type?.profile?.[0];
    if (hasProfileElementReference(type?._profile?.[0])) return;
    const profileKey = snapshotTypeProfileKey(element);
    const profileElements = profileKey ? typeProfiles.get(profileKey) ?? (profile ? typeProfiles.get(profile) : undefined) : undefined;
    const id = element.id ?? element.path;
    if (!profileElements?.length || !id || !element.path?.includes('.')) return;
    const root = profileElements[0];
    const rootId = root.id ?? root.path;
    if (!rootId || !root.path) return;
    mergeTypeProfileRootConstraints(element, root, profile, diffBindingIds.has(id));
    if (profileElements.length < 2 || !differentialIds.some(c => c.startsWith(`${id}.`)) || elements.some(c => c.id?.startsWith(`${id}.`))) return;
    const children = cloneSnapshotElements(profileElements.slice(1)).flatMap(child => {
      if (!child.path?.startsWith(`${root.path}.`)) return [];
      const childId = child.id ?? child.path;
      return [{ ...child, id: `${id}${childId.slice(rootId.length)}`, path: `${element.path}${child.path.slice(root.path.length)}` }];
    });
    elements.splice(index + 1, 0, ...children);
  }

  private findUnslicedIndex(elements: ElementDefinition[], path: string): number {
    return elements.findIndex(element =>
      element.path === path && !element.sliceName && !this.isSliceScopedElement(element));
  }

  private insertionIndex(elements: ElementDefinition[], diffElement: ElementDefinition): number {
    const path = diffElement.path!;
    if (diffElement.sliceName) {
      const scope = this.sliceParentScope(diffElement);
      if (scope.includes(':')) {
        const scopedIndex = elements.findIndex(element => element.id === scope);
        if (scopedIndex >= 0) return this.subtreeEnd(elements, scopedIndex, idMember(scope)) + 1;
        const parentId = scope.slice(0, scope.lastIndexOf('.'));
        const parentIndex = elements.findIndex(element => element.id === parentId);
        if (parentIndex >= 0) return this.subtreeEnd(elements, parentIndex, idMember(parentId)) + 1;
      } else {
        const slicedIndex = this.findUnslicedIndex(elements, path);
        if (slicedIndex >= 0) return this.subtreeEnd(elements, slicedIndex, pathMember(path)) + 1;
      }
    }
    if (this.isSliceScopedElement(diffElement) && diffElement.id) {
      const parentId = diffElement.id.slice(0, diffElement.id.lastIndexOf('.'));
      const parentIndex = elements.findIndex(element => element.id === parentId);
      if (parentIndex >= 0) return this.subtreeEnd(elements, parentIndex, idMember(parentId)) + 1;
    }
    const parentPath = path.slice(0, path.lastIndexOf('.'));
    const parentIndex = parentPath ? this.findUnslicedIndex(elements, parentPath) : -1;
    if (parentIndex >= 0) return this.subtreeEnd(elements, parentIndex, pathMember(parentPath)) + 1;
    return elements.length;
  }

  private subtreeEnd(
    elements: ElementDefinition[],
    start: number,
    isMember: (element: ElementDefinition) => boolean,
  ): number {
    let end = start;
    while (end + 1 < elements.length && isMember(elements[end + 1])) end += 1;
    return end;
  }

  normalizeDifferential(elements: ElementDefinition[]): ElementDefinition[] {
    const activeSlices: Array<{ path: string; id: string }> = [];
    return elements.map(source => {
      const element = { ...source };
      if (element.path) {
        while (activeSlices.length > 0 && !element.path.startsWith(`${activeSlices.at(-1)!.path}.`)) {
          activeSlices.pop();
        }
      }
      if (element.sliceName && element.path) {
        const parent = activeSlices.at(-1);
        const id = element.id || (parent
          ? `${parent.id}${element.path.slice(parent.path.length)}:${element.sliceName}`
          : `${element.path}:${element.sliceName}`);
        activeSlices.push({ path: element.path, id });
        element.id = id;
        return element;
      }
      if (activeSlices.length > 0 && element.path) {
        const parent = activeSlices.at(-1)!;
        if (!element.id || (element.id === parent.id && element.path.startsWith(`${parent.path}.`))) {
          element.id = `${parent.id}${element.path.slice(parent.path.length)}`;
        }
      }
      return element;
    });
  }

  private isSliceScopedElement(element: ElementDefinition): boolean {
    return typeof element.id === 'string' && element.id.includes(':');
  }

  private findExistingSliceIndex(
    elements: ElementDefinition[],
    diffElement: ElementDefinition,
  ): number {
    if (diffElement.id) {
      const exactIdIndex = elements.findIndex(element => element.id === diffElement.id);
      if (exactIdIndex >= 0) return exactIdIndex;
    }
    const diffScope = this.sliceParentScope(diffElement);
    return elements.findIndex(element =>
      element.path === diffElement.path
      && element.sliceName === diffElement.sliceName
      && this.sliceParentScope(element) === diffScope
    );
  }

  private sliceParentScope(element: ElementDefinition): string {
    if (!element.id || !element.sliceName) return '';
    const sliceStart = element.id.lastIndexOf(`:${element.sliceName}`);
    return sliceStart < 0 ? '' : element.id.slice(0, sliceStart);
  }

  private mergeElementProperties(
    baseElement: ElementDefinition,
    diffElement: ElementDefinition,
  ): ElementDefinition {
    const merged = { ...baseElement };
    if (diffElement.min !== undefined) merged.min = Math.max(baseElement.min || 0, diffElement.min);
    if (diffElement.max !== undefined) merged.max = restrictMax(baseElement.max, diffElement.max);
    if (diffElement.type) merged.type = mergeTypes(baseElement.type, diffElement.type);
    if (diffElement.constraint) {
      const constraints = new Map(baseElement.constraint?.map(rule => [rule.key, rule]));
      for (const rule of diffElement.constraint) {
        if (rule?.key) constraints.set(rule.key, { ...constraints.get(rule.key), ...rule });
      }
      merged.constraint = [...constraints.values()];
    }
    if (diffElement.extension) {
      merged.extension = mergeExtensions(baseElement.extension, diffElement.extension);
    }
    if (diffElement.binding) merged.binding = { ...baseElement.binding, ...diffElement.binding };
    if (diffElement.slicing) merged.slicing = { ...baseElement.slicing, ...diffElement.slicing };

    const propertiesToCopy = [
      'short', 'definition', 'comment', 'requirements',
      'mustSupport', 'isModifier', 'isSummary',
      'mustHaveValue', 'valueAlternatives',
      'meaningWhenMissing', 'fixed', 'pattern',
      'example', 'minValue', 'maxValue', 'maxLength',
      'condition', 'mapping',
    ];
    for (const property of propertiesToCopy) {
      if (diffElement[property] !== undefined) merged[property] = diffElement[property];
    }
    for (const key of Object.keys(diffElement)) {
      const isPolymorphicRule = key.startsWith('pattern')
        || key.startsWith('fixed')
        || key.startsWith('minValue')
        || key.startsWith('maxValue');
      if (isPolymorphicRule && !['pattern', 'fixed', 'minValue', 'maxValue'].includes(key)) {
        merged[key] = diffElement[key];
      }
    }
    return merged;
  }

  private applyConstraints(
    snapshot: ElementDefinition[],
    differential: ElementDefinition[],
  ): void {
    const constraintMap = new Map<string, ElementDefinition>();
    for (const element of differential) {
      if (!element.path || element.sliceName || this.isSliceScopedElement(element)) continue;
      constraintMap.set(element.path, element);
    }
    for (const element of snapshot) {
      if (!element.path || element.sliceName || this.isSliceScopedElement(element)) continue;
      const constraint = constraintMap.get(element.path);
      if (!constraint) continue;
      if (constraint.min !== undefined && element.min !== undefined) {
        element.min = Math.max(element.min, constraint.min);
      }
      if (constraint.max && element.max) element.max = restrictMax(element.max, constraint.max);
      if (constraint.mustSupport !== undefined) element.mustSupport = constraint.mustSupport;
      if (constraint.isModifier !== undefined) element.isModifier = constraint.isModifier;
    }
  }
}

function pathMember(rootPath: string): (element: ElementDefinition) => boolean {
  const prefix = `${rootPath}.`;
  return element => element.path === rootPath || Boolean(element.path?.startsWith(prefix));
}

// Children of a slice carry the slice id as prefix; nested slices use `:` and reslices use `/`.
function idMember(rootId: string): (element: ElementDefinition) => boolean {
  return element => typeof element.id === 'string'
    && (element.id.startsWith(`${rootId}.`) || element.id.startsWith(`${rootId}:`) || element.id.startsWith(`${rootId}/`));
}

function mergeExtensions(
  baseExtensions: Array<Record<string, unknown>> | undefined,
  differentialExtensions: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  const overriddenUrls = new Set(differentialExtensions.flatMap(extension =>
    typeof extension.url === 'string' ? [extension.url] : [],
  ));
  return [
    ...(baseExtensions ?? []).filter(extension =>
      typeof extension.url !== 'string' || !overriddenUrls.has(extension.url),
    ),
    ...differentialExtensions,
  ];
}

function restrictMax(baseMax?: string, diffMax?: string): string {
  if (!baseMax) return diffMax || '*';
  if (!diffMax) return baseMax;
  if (baseMax === '*') return diffMax;
  if (diffMax === '*') return baseMax;
  return Math.min(Number.parseInt(baseMax, 10), Number.parseInt(diffMax, 10)).toString();
}

const PROFILE_ELEMENT_EXTENSION_URL =
  'http://hl7.org/fhir/StructureDefinition/elementdefinition-profile-element';

function hasProfileElementReference(sidecar: unknown): boolean {
  if (!sidecar || typeof sidecar !== 'object' || Array.isArray(sidecar)) return false;
  const extensions = (sidecar as Record<string, unknown>).extension;
  if (!Array.isArray(extensions)) return false;
  return extensions.some(
    ext => Boolean(ext && typeof ext === 'object' && !Array.isArray(ext)
      && (ext as Record<string, unknown>).url === PROFILE_ELEMENT_EXTENSION_URL),
  );
}

type ElementType = {
  code: string;
  profile?: string[];
  _profile?: Array<Record<string, unknown> | null>;
  targetProfile?: string[];
  _targetProfile?: Array<Record<string, unknown> | null>;
  aggregation?: string[];
};

function mergeTypes(baseTypes?: ElementType[], diffTypes?: ElementType[]): ElementType[] {
  if (!baseTypes) return diffTypes || [];
  if (!diffTypes) return baseTypes;
  const merged = diffTypes.map(diffType => {
    const baseType = baseTypes.find(candidate => candidate.code === diffType.code);
    if (!baseType) return diffType;
    const mergedType: ElementType = {
      ...baseType,
      ...(diffType.profile ? { profile: diffType.profile } : {}),
      ...(diffType._profile ? { _profile: diffType._profile } : {}),
      ...(diffType.targetProfile ? { targetProfile: diffType.targetProfile } : {}),
      ...(diffType._targetProfile ? { _targetProfile: diffType._targetProfile } : {}),
      ...(diffType.aggregation ? { aggregation: diffType.aggregation } : {}),
    };
    if (diffType.profile && !diffType._profile && '_profile' in mergedType) {
      delete mergedType._profile;
    }
    copySnapshotTypeSource(diffType.profile ? diffType : baseType, mergedType);
    copySnapshotTargetProfileSource(diffType.targetProfile ? diffType : baseType, mergedType);
    return mergedType;
  });
  return merged.length > 0 ? merged : baseTypes;
}

const checks = new AsyncLocalStorage<{ sha256: string; failure?: Error }>();

/** A caught nested lookup failure cannot turn a changed immutable basis into completed evidence. */
export function recordSnapshotExecutionFailure(error: Error, context: ProfileSourceContext): void {
  const state = checks.getStore();
  if (context.terminologySnapshotSha256 && state?.sha256 === context.terminologySnapshotSha256) state.failure ??= error;
}

export async function withSnapshotProfileLookup(request: string, context: ProfileSourceContext | undefined,
  parent: { url?: string; version?: string } | undefined, load: (selectedRequest: string) => Promise<StructureDefinition | null>) {
  try {
    if (!context?.terminologySnapshotSha256) return load(request);
    const source = getProfileSource();
    const unavailable = await source.isSnapshotProfileUnavailable?.(request, context, parent);
    const captured = unavailable ? undefined : parent
      ? await source.findSnapshotReferencedProfile?.(request, context, parent)
      : await source.findSnapshotProfile?.(request, context);
    if (captured?.packageEdition) {
      const { name, version } = captured.packageEdition;
      recordProfilePackageProvenance(captured.profile, `${name}#${version}`);
    }
    const selectedRequest = !parent && !unavailable && !captured
      ? await source.pinSnapshotProfileRequest?.(request, context) ?? request : request;
    return await checkSnapshotProfile(request, unavailable ? null : captured?.profile ?? await load(selectedRequest), context, parent);
  } catch (error: unknown) {
    const state = checks.getStore();
    if (context?.terminologySnapshotSha256 && state?.sha256 === context.terminologySnapshotSha256) {
      state.failure ??= error instanceof Error ? error : new Error('Snapshot profile lookup failed');
    }
    throw error;
  }
}

/** Profile-load failures are sometimes converted to issues. A scope violation must still fail the whole operation. */
export async function withSnapshotProfileChecks<T>(context: ProfileSourceContext, operation: () => Promise<T>, resources?: readonly unknown[]): Promise<T> {
  const sha256 = context.terminologySnapshotSha256;
  if (!sha256) return operation();
  const previous = checks.getStore();
  const state = previous?.sha256 === sha256 ? previous : { sha256 };
  return checks.run(state, async () => {
    if (resources) {
      try {
        const source = getProfileSource();
        if (!source.assertSnapshotProfileClaims) throw new Error('The host does not support snapshot profile claim checks');
        await source.assertSnapshotProfileClaims(collectSnapshotProfileClaims(resources), context);
      } catch (error: unknown) {
        state.failure ??= error instanceof Error ? error : new Error('Snapshot profile claim check failed');
        throw state.failure;
      }
    }
    const result = await operation();
    if (state.failure) throw state.failure;
    return result;
  });
}

/** Only canonical identities leave the transient clinical input traversal. */
export function collectSnapshotProfileClaims(resources: readonly unknown[]): string[] {
  const claims = new Set<string>();
  let nodes = 0;
  const add = (value: unknown) => {
    if (typeof value !== 'string' || !value || value.length > 2560) throw new Error('Invalid snapshot profile claim');
    claims.add(value);
    if (claims.size > 5000) throw new Error('Snapshot profile claims exceed limit');
  };
  const visit = (value: unknown, depth: number): void => {
    if (!value || typeof value !== 'object') return;
    if (depth > 80 || ++nodes > 1_000_000) throw new Error('Snapshot profile claim traversal exceeds limit');
    if (Array.isArray(value)) { for (const entry of value) visit(entry, depth + 1); return; }
    const record = value as Record<string, unknown>;
    if (typeof record.resourceType === 'string') add(`http://hl7.org/fhir/StructureDefinition/${record.resourceType}`);
    if (record.meta && typeof record.meta === 'object' && !Array.isArray(record.meta)) {
      const profile = (record.meta as Record<string, unknown>).profile;
      if (Array.isArray(profile)) profile.forEach(add);
    }
    for (const key of ['extension', 'modifierExtension']) if (Array.isArray(record[key])) {
      for (const extension of record[key]) if (extension && typeof extension === 'object' && !Array.isArray(extension)) {
        const url = (extension as Record<string, unknown>).url;
        if (typeof url === 'string' && /^(?:https?:\/\/|urn:)/.test(url)) add(url);
      }
    }
    for (const entry of Object.values(record)) visit(entry, depth + 1);
  };
  for (const resource of resources) visit(resource, 0);
  return [...claims];
}

export async function checkSnapshotProfile(request: string, profile: StructureDefinition | null,
  context: ProfileSourceContext | undefined, parent?: { url?: string; version?: string }): Promise<StructureDefinition | null> {
  if (!context?.terminologySnapshotSha256) return profile;
  try {
    const source = getProfileSource();
    if (!source.assertSnapshotProfile) throw new Error('The host does not support snapshot profile scope checks');
    await source.assertSnapshotProfile(request, profile, context, parent);
    return profile;
  } catch (error: unknown) {
    const failure = error instanceof Error ? error : new Error('Snapshot profile scope check failed');
    const state = checks.getStore();
    if (state?.sha256 === context.terminologySnapshotSha256) state.failure ??= failure;
    throw failure;
  }
}
