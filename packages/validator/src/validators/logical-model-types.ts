import type { ValidationIssue } from '@records-fhir/validation-types';
import type { SupportingResourceRegistry } from '../core/implementation-guide-conformance.js';
import type { SnapshotGenerator } from '../core/snapshot-generator.js';
import type { StructureDefinitionLoader } from '../core/structure-definition-loader.js';
import type { ElementDefinition, FhirVersionFamily, StructureDefinition } from '../core/structure-definition-types.js';
import type { ValueSetValidator } from './valueset-validator.js';

export const MAX_LOGICAL_MODEL_DEPTH = 16;

export const XML_NAME_EXTENSION_URLS = new Set<string>([
  'http://hl7.org/fhir/tools/StructureDefinition/xml-name',
  'http://hl7.org/fhir/StructureDefinition/elementdefinition-xml-name',
]);

export const TYPE_CHARACTERISTICS_EXTENSION_URL =
  'http://hl7.org/fhir/StructureDefinition/structuredefinition-type-characteristics';

const FHIRPATH_SYSTEM_TYPE_MAP: Readonly<Record<string, string>> = {
  'http://hl7.org/fhirpath/System.String': 'string',
  'http://hl7.org/fhirpath/System.Boolean': 'boolean',
  'http://hl7.org/fhirpath/System.Integer': 'integer',
  'http://hl7.org/fhirpath/System.Decimal': 'decimal',
  'http://hl7.org/fhirpath/System.Date': 'date',
  'http://hl7.org/fhirpath/System.DateTime': 'dateTime',
  'http://hl7.org/fhirpath/System.Time': 'time',
};

export const LOGICAL_PRIMITIVE_TYPES = new Set<string>([
  'string',
  'code',
  'boolean',
  'integer',
  'integer64',
  'decimal',
  'date',
  'dateTime',
  'instant',
  'uri',
  'url',
  'canonical',
  'oid',
  'uuid',
  'id',
  'markdown',
  'base64Binary',
  'positiveInt',
  'unsignedInt',
  'time',
  'xhtml',
]);

export const ABSTRACT_LOGICAL_CONTAINER_TYPES = new Set<string>([
  'Base',
  'Element',
  'BackboneElement',
  'BackboneType',
  'DataType',
  'Resource',
  'DomainResource',
]);

export interface LogicalModelValidationOptions {
  fhirVersion?: FhirVersionFamily;
  profileUrl?: string;
  sdLoader?: Pick<StructureDefinitionLoader, 'loadReferencedProfile'>
    & Partial<Pick<StructureDefinitionLoader, 'getPackageSources'>>;
  snapshotGenerator?: Pick<SnapshotGenerator, 'generateSnapshot'>;
  valuesetValidator?: Pick<ValueSetValidator, 'validateBinding'>;
  supportingResources?: SupportingResourceRegistry;
  maxDepth?: number;
}

export interface LogicalModelValidationResult {
  isValid: boolean;
  issues: ValidationIssue[];
  rootType: string;
  profileUrl: string;
}

export interface LogicalModelRootIdentity {
  rootPath: string;
  typeSimpleName: string;
  typeCanonical?: string;
  xmlName?: string;
  canBeTarget: boolean;
  allowedRootNames: ReadonlySet<string>;
}

export interface LogicalSliceNode {
  sliceName: string;
  id: string;
  element: ElementDefinition;
  children: LogicalElementNode[];
  elementsBySubPath: ReadonlyMap<string, ElementDefinition>;
}

export interface LogicalElementNode {
  id: string;
  path: string;
  segment: string;
  element: ElementDefinition;
  isChoice: boolean;
  choiceBase?: string;
  xmlName?: string;
  children: LogicalElementNode[];
  slices: LogicalSliceNode[];
}

export interface LogicalElementTree {
  root: LogicalElementNode;
  nodesById: ReadonlyMap<string, LogicalElementNode>;
  nodesByPath: ReadonlyMap<string, LogicalElementNode>;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isLogicalModelStructureDefinition(
  sd: Pick<StructureDefinition, 'kind'> | null | undefined,
): sd is StructureDefinition & { kind: 'logical' } {
  return Boolean(sd && sd.kind === 'logical');
}

export function extractSimpleTypeName(typeCode: string): string {
  const mapped = FHIRPATH_SYSTEM_TYPE_MAP[typeCode];
  if (mapped) return mapped;
  const withoutVersion = typeCode.split('|', 1)[0];
  const slashIndex = withoutVersion.lastIndexOf('/');
  return slashIndex >= 0 ? withoutVersion.slice(slashIndex + 1) : withoutVersion;
}

export function normalizeLogicalTypeCode(typeCode: string): string {
  const mapped = FHIRPATH_SYSTEM_TYPE_MAP[typeCode];
  if (mapped) return mapped;
  const corePrefix = 'http://hl7.org/fhir/StructureDefinition/';
  if (typeCode.startsWith(corePrefix)) {
    return typeCode.slice(corePrefix.length).split('|', 1)[0];
  }
  return typeCode;
}

export function readXmlNameExtension(
  extensions: ReadonlyArray<Record<string, unknown>> | undefined,
): string | undefined {
  if (!Array.isArray(extensions)) return undefined;
  for (const ext of extensions) {
    if (!isPlainObject(ext) || typeof ext.url !== 'string') continue;
    if (!XML_NAME_EXTENSION_URLS.has(ext.url)) continue;
    const raw = ext.valueString ?? ext.valueCode;
    if (typeof raw === 'string' && raw.trim().length > 0) return raw.trim();
  }
  return undefined;
}

export function hasCanBeTargetCharacteristic(
  sd: Pick<StructureDefinition, 'extension'>,
): boolean {
  if (!Array.isArray(sd.extension)) return false;
  return sd.extension.some(ext =>
    isPlainObject(ext)
    && ext.url === TYPE_CHARACTERISTICS_EXTENSION_URL
    && ext.valueCode === 'can-be-target',
  );
}

export function resolveLogicalModelRootIdentity(
  sd: StructureDefinition,
): LogicalModelRootIdentity {
  const rawType = typeof sd.type === 'string' ? sd.type.trim() : '';
  const typeCanonical = rawType.includes('://') ? rawType : undefined;
  const typeSimpleName = rawType ? extractSimpleTypeName(rawType) : (sd.name || sd.id || 'LogicalModel');
  const firstElement = sd.snapshot?.element?.[0] ?? sd.differential?.element?.[0];
  const rootPath = typeof firstElement?.path === 'string' && firstElement.path.length > 0
    ? firstElement.path.split('.')[0]
    : typeSimpleName;
  const xmlName = readXmlNameExtension(firstElement?.extension)
    ?? readXmlNameExtension(sd.extension as ReadonlyArray<Record<string, unknown>> | undefined);

  const allowedRootNames = new Set<string>([rootPath, typeSimpleName]);
  if (rawType) allowedRootNames.add(rawType);
  if (xmlName) allowedRootNames.add(xmlName);
  if (typeof sd.name === 'string' && sd.name.length > 0) allowedRootNames.add(sd.name);
  if (typeof sd.id === 'string' && sd.id.length > 0) allowedRootNames.add(sd.id);

  return {
    rootPath,
    typeSimpleName,
    ...(typeCanonical ? { typeCanonical } : {}),
    ...(xmlName ? { xmlName } : {}),
    canBeTarget: hasCanBeTargetCharacteristic(sd),
    allowedRootNames,
  };
}

export async function resolveLogicalModelElements(
  sd: StructureDefinition,
  options: LogicalModelValidationOptions = {},
  visitedBases: ReadonlySet<string> = new Set(),
): Promise<ElementDefinition[]> {
  if (sd.snapshot?.element?.length) {
    return sd.snapshot.element;
  }

  const fhirVersion = options.fhirVersion ?? 'R4';
  if (options.snapshotGenerator && sd.baseDefinition) {
    try {
      const generated = await options.snapshotGenerator.generateSnapshot(sd, { fhirVersion });
      if (generated.length > 0) return generated;
    } catch {
      // Fall back to base-chain merge below when snapshot generation is unavailable.
    }
  }

  const differential = sd.differential?.element ?? [];
  const maxBaseDepth = Math.max(1, options.maxDepth ?? MAX_LOGICAL_MODEL_DEPTH);
  if (
    !sd.baseDefinition
    || !options.sdLoader
    || visitedBases.has(sd.baseDefinition)
    || visitedBases.size >= maxBaseDepth
  ) {
    return differential;
  }

  const nextVisited = new Set(visitedBases);
  if (sd.url) nextVisited.add(sd.url);
  nextVisited.add(sd.baseDefinition);

  let baseSd: StructureDefinition | null = null;
  try {
    baseSd = await options.sdLoader.loadReferencedProfile(sd.baseDefinition, sd, fhirVersion);
  } catch {
    baseSd = null;
  }
  if (!baseSd) return differential;

  const baseElements = await resolveLogicalModelElements(baseSd, options, nextVisited);
  if (baseElements.length === 0) return differential;
  if (differential.length === 0) return baseElements;

  return mergeDifferentialOntoBase(baseElements, differential, sd);
}

function mergeDifferentialOntoBase(
  baseElements: readonly ElementDefinition[],
  differential: readonly ElementDefinition[],
  sd: StructureDefinition,
): ElementDefinition[] {
  const baseRoot = baseElements[0]?.path?.split('.')[0] ?? '';
  const targetRoot = differential[0]?.path?.split('.')[0]
    || extractSimpleTypeName(sd.type || sd.name || baseRoot);
  const rebase = (value: string): string => {
    if (!baseRoot || !targetRoot || baseRoot === targetRoot) return value;
    if (value === baseRoot) return targetRoot;
    if (value.startsWith(`${baseRoot}.`) || value.startsWith(`${baseRoot}:`)) {
      return `${targetRoot}${value.slice(baseRoot.length)}`;
    }
    return value;
  };

  const merged: ElementDefinition[] = baseElements.map(el => ({
    ...el,
    path: rebase(el.path),
    ...(el.id ? { id: rebase(el.id) } : {}),
  }));
  const indexByKey = new Map<string, number>();
  merged.forEach((el, idx) => indexByKey.set(el.id ?? el.path, idx));

  for (const diffEl of differential) {
    const key = diffEl.id ?? diffEl.path;
    const existingIdx = indexByKey.get(key);
    if (existingIdx !== undefined) {
      const existing = merged[existingIdx];
      merged[existingIdx] = {
        ...existing,
        ...diffEl,
        ...(existing.constraint || diffEl.constraint
          ? { constraint: mergeConstraints(existing.constraint, diffEl.constraint) }
          : {}),
      };
    } else {
      indexByKey.set(key, merged.length);
      merged.push({ ...diffEl });
    }
  }
  return merged;
}

function mergeConstraints(
  base: ElementDefinition['constraint'],
  diff: ElementDefinition['constraint'],
): ElementDefinition['constraint'] {
  if (!base?.length) return diff;
  if (!diff?.length) return base;
  const seen = new Set(base.map(c => c.key));
  return [...base, ...diff.filter(c => !seen.has(c.key))];
}

export function buildLogicalElementTree(
  elements: readonly ElementDefinition[],
  fallbackRootPath: string,
): LogicalElementTree {
  const rootElement: ElementDefinition = elements[0] ?? { path: fallbackRootPath };
  const rootPath = rootElement.path.split('.')[0] || fallbackRootPath;
  const rootNode = createElementNode({ ...rootElement, path: rootPath }, rootPath);

  const nodesById = new Map<string, LogicalElementNode>([[rootNode.id, rootNode]]);
  const nodesByPath = new Map<string, LogicalElementNode>([[rootNode.path, rootNode]]);
  const sliceNodesById = new Map<string, LogicalSliceNode>();

  for (let i = 1; i < elements.length; i++) {
    const el = elements[i];
    if (!el || typeof el.path !== 'string' || !el.path) continue;
    const id = el.id ?? el.path;

    const sliceInfo = detectSliceOwner(id, el);
    if (sliceInfo) {
      attachSliceElement(el, id, sliceInfo, nodesById, nodesByPath, sliceNodesById);
      continue;
    }

    const parentPath = parentPathOf(el.path);
    const parentId = parentPathOf(id);
    const parentNode = nodesById.get(parentId) ?? nodesByPath.get(parentPath) ?? rootNode;
    const existing = nodesById.get(id) ?? nodesByPath.get(el.path);
    if (existing) {
      existing.element = { ...existing.element, ...el };
      continue;
    }
    const node = createElementNode(el, id);
    parentNode.children.push(node);
    nodesById.set(node.id, node);
    if (!nodesByPath.has(node.path)) {
      nodesByPath.set(node.path, node);
    }
  }

  return { root: rootNode, nodesById, nodesByPath };
}

function createElementNode(element: ElementDefinition, id: string): LogicalElementNode {
  const segment = element.path.includes('.')
    ? element.path.slice(element.path.lastIndexOf('.') + 1)
    : element.path;
  const isChoice = segment.endsWith('[x]');
  return {
    id,
    path: element.path,
    segment,
    element,
    isChoice,
    ...(isChoice ? { choiceBase: segment.slice(0, -3) } : {}),
    xmlName: readXmlNameExtension(element.extension),
    children: [],
    slices: [],
  };
}

function parentPathOf(path: string): string {
  const idx = path.lastIndexOf('.');
  return idx >= 0 ? path.slice(0, idx) : '';
}

interface SliceOwnership {
  ownerSliceId: string;
  parentElementId: string;
  sliceName: string;
  isSliceRoot: boolean;
  subPath: string;
}

function detectSliceOwner(id: string, element: ElementDefinition): SliceOwnership | null {
  const colonIdx = id.indexOf(':');
  if (colonIdx < 0) {
    if (!element.sliceName) return null;
    return {
      ownerSliceId: `${element.path}:${element.sliceName}`,
      parentElementId: element.path,
      sliceName: element.sliceName,
      isSliceRoot: true,
      subPath: '',
    };
  }
  const afterColon = id.slice(colonIdx + 1);
  const dotAfterSlice = afterColon.indexOf('.');
  if (dotAfterSlice < 0) {
    return {
      ownerSliceId: id,
      parentElementId: id.slice(0, colonIdx),
      sliceName: element.sliceName ?? afterColon,
      isSliceRoot: true,
      subPath: '',
    };
  }
  const sliceName = afterColon.slice(0, dotAfterSlice);
  return {
    ownerSliceId: id.slice(0, colonIdx + 1 + dotAfterSlice),
    parentElementId: id.slice(0, colonIdx),
    sliceName,
    isSliceRoot: false,
    subPath: afterColon.slice(dotAfterSlice + 1),
  };
}

function attachSliceElement(
  el: ElementDefinition,
  id: string,
  info: SliceOwnership,
  nodesById: Map<string, LogicalElementNode>,
  nodesByPath: Map<string, LogicalElementNode>,
  sliceNodesById: Map<string, LogicalSliceNode>,
): void {
  const parentNode = nodesById.get(info.parentElementId) ?? nodesByPath.get(info.parentElementId);
  if (!parentNode) return;

  let sliceNode = sliceNodesById.get(info.ownerSliceId);
  if (!sliceNode) {
    sliceNode = {
      sliceName: info.sliceName,
      id: info.ownerSliceId,
      element: info.isSliceRoot ? el : { path: parentNode.path, sliceName: info.sliceName },
      children: [],
      elementsBySubPath: new Map<string, ElementDefinition>(),
    };
    sliceNodesById.set(info.ownerSliceId, sliceNode);
    parentNode.slices.push(sliceNode);
  } else if (info.isSliceRoot) {
    sliceNode.element = { ...sliceNode.element, ...el };
  }

  if (!info.isSliceRoot && info.subPath) {
    (sliceNode.elementsBySubPath as Map<string, ElementDefinition>).set(info.subPath, el);
    const parts = info.subPath.split('.');
    if (parts.length === 1) {
      const child = createElementNode(el, id);
      sliceNode.children.push(child);
      nodesById.set(id, child);
    } else {
      const parentSliceChildId = `${info.ownerSliceId}.${parts.slice(0, -1).join('.')}`;
      const parentChild = nodesById.get(parentSliceChildId);
      const child = createElementNode(el, id);
      if (parentChild) {
        parentChild.children.push(child);
      } else {
        sliceNode.children.push(child);
      }
      nodesById.set(id, child);
    }
  }
}
