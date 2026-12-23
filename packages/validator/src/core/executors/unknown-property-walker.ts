import type { ValidationIssue } from '@records-fhir/validation-types';
import type { StructureDefinitionLoader } from '../structure-definition-loader.js';
import type { ElementDefinition, StructureDefinition } from '../structure-definition-types.js';
import { getResourceRawFormat } from '../../input/fhir-xml-node-converter.js';
import { createValidationIssue } from '../../issues/index.js';
import { createProfileUnreadable } from '../../issues/issue-factory.js';

const CHOICE_TYPE_SUFFIXES = [
  'String', 'Boolean', 'Integer', 'Decimal', 'DateTime', 'Date', 'Time',
  'Instant', 'Uri', 'Url', 'Canonical', 'Base64Binary', 'Code', 'Oid', 'Id',
  'Markdown', 'UnsignedInt', 'PositiveInt', 'Integer64', 'Uuid', 'Quantity', 'Range',
  'Ratio', 'RatioRange', 'Period', 'Coding', 'CodeableConcept', 'CodeableReference', 'Identifier', 'Reference',
  'Attachment', 'Address', 'Age', 'Annotation', 'ContactPoint', 'Count',
  'Distance', 'Duration', 'HumanName', 'Money', 'SampledData', 'Signature',
  'Timing', 'ContactDetail', 'Contributor', 'DataRequirement', 'Expression',
  'ParameterDefinition', 'RelatedArtifact', 'TriggerDefinition', 'UsageContext',
  'Dosage', 'Meta', 'Availability', 'ExtendedContactDetail', 'VirtualServiceDetail',
];

interface PathInfo {
  type?: string;
  /** The base specification allows at most one value, so JSON has no array. */
  singleValued?: boolean;
}

export interface SnapshotIndex {
  knownPaths: Set<string>;
  byPath: Map<string, PathInfo>;
}

export function buildSnapshotIndex(sd: StructureDefinition | undefined): SnapshotIndex {
  const knownPaths = new Set<string>();
  const byPath = new Map<string, PathInfo>();
  for (const element of sd?.snapshot?.element || []) {
    if (!element?.path || (typeof element.id === 'string' && element.id.includes(':'))) continue;
    const type = element.type?.[0]?.code;
    const singleValued = baseMax(element) === '1';
    byPath.set(element.path, { type, singleValued });
    if (!element.path.endsWith('[x]')) {
      knownPaths.add(element.path);
      continue;
    }
    const base = element.path.slice(0, -3);
    knownPaths.add(base);
    for (const suffix of choiceSuffixesForElement(element)) {
      knownPaths.add(base + suffix);
      byPath.set(base + suffix, { type: suffix, singleValued });
    }
  }
  return { knownPaths, byPath };
}

function baseMax(element: ElementDefinition): unknown {
  const base = element.base;
  return typeof base === 'object' && base !== null ? (base as { max?: unknown }).max : undefined;
}

function choiceSuffixesForElement(element: ElementDefinition): string[] {
  const suffixes = (Array.isArray(element.type) ? element.type : [])
    .map((type) => typeof type?.code === 'string' ? typeCodeToChoiceSuffix(type.code) : null)
    .filter((suffix): suffix is string => Boolean(suffix));
  return suffixes.length > 0 ? Array.from(new Set(suffixes)) : CHOICE_TYPE_SUFFIXES;
}

function typeCodeToChoiceSuffix(typeCode: string): string {
  const normalized = typeCode.includes('/') ? typeCode.slice(typeCode.lastIndexOf('/') + 1) : typeCode;
  return normalized.charAt(0).toUpperCase() + normalized.slice(1);
}

const PATTERN_PATH = /element(?:\[\d+\])?\.pattern/;

/**
 * A Reference that neither points at a resource nor names one by identifier
 * should at least say what it means; the reference validator warns when the
 * display is missing too. Pattern values in ElementDefinitions are exempt.
 */
export function referencesWithoutDisplay(value: unknown, path: string): ValidationIssue[] {
  if (PATTERN_PATH.test(path)) return [];
  const items = Array.isArray(value)
    ? value.map((item, index) => [item, `${path}[${index}]`] as const)
    : [[value, path] as const];
  return items
    .filter(([item]) => lacksTargetAndDisplay(item))
    .map(([, itemPath]) => createValidationIssue({
      code: 'reference-without-display',
      path: itemPath,
      resourceType: itemPath.split('.')[0] ?? 'Unknown',
    }));
}

function lacksTargetAndDisplay(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const reference = value as Record<string, unknown>;
  const identifier = typeof reference.identifier === 'object' && reference.identifier !== null
    ? reference.identifier as Record<string, unknown>
    : undefined;
  return !isNonEmptyString(reference.reference)
    && !isNonEmptyString(identifier?.system)
    && !isNonEmptyString(identifier?.value)
    && !isNonEmptyString(reference.display);
}

function isNonEmptyString(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * An element the base specification defines as single-valued must not be a
 * JSON array, even one holding a single item; the reference validator
 * reports "The property identifier must be an Object, not an Array". A
 * profile can only narrow a repeating element to one value, which stays an
 * array, so the base cardinality decides.
 */
export function singleValuedArrayIssue(path: string, primitive: boolean): ValidationIssue {
  const property = path.split('.').pop() ?? path;
  const expected = primitive ? 'a JSON primitive' : 'an Object';
  return createValidationIssue({
    code: 'structural-validation-error',
    path,
    resourceType: path.split('.')[0] ?? 'Unknown',
    customMessage: `The property ${property} must be ${expected}, not an Array (at ${path})`,
    severityOverride: 'error',
  });
}

/** Resource-level elements the walker exempts from the snapshot lookup. */
const SINGLE_VALUED_SPECIAL_KEYS = new Set(['id', 'meta', 'implicitRules', 'language', 'text']);

export function specialElementArrayIssue(key: string, value: unknown, path: string): ValidationIssue | null {
  if (!SINGLE_VALUED_SPECIAL_KEYS.has(key) || !Array.isArray(value)) return null;
  return singleValuedArrayIssue(path, key !== 'meta' && key !== 'text');
}

const NON_DOMAIN_RESOURCE_TYPES = new Set(['Bundle', 'Parameters', 'Binary']);
const SPECIAL_RESOURCE_KEYS = new Set([
  'resourceType', 'resourceDefinition', 'id', 'meta', 'implicitRules', 'language',
  'text', 'contained', 'extension', 'modifierExtension',
]);
const SPECIAL_BASE_RESOURCE_KEYS = new Set([
  'resourceType', 'resourceDefinition', 'id', 'meta', 'implicitRules', 'language',
]);
const SPECIAL_BACKBONE_KEYS = new Set(['id', 'extension', 'modifierExtension']);
const SPECIAL_DATATYPE_KEYS = new Set(['id', 'extension']);

const PRIMITIVE_SIDECAR_KEYS = new Set(['id', 'extension']);

const PRIMITIVE_TYPES = new Set([
  'boolean', 'integer', 'string', 'decimal', 'uri', 'url', 'canonical',
  'base64Binary', 'instant', 'date', 'dateTime', 'time', 'code', 'oid',
  'id', 'markdown', 'unsignedInt', 'positiveInt', 'uuid', 'xhtml', 'integer64',
]);

const RESOURCE_LIKE_TYPES = new Set([
  'Resource', 'DomainResource', 'CanonicalResource', 'MetadataResource',
]);

const BACKBONE_LIKE_TYPES = new Set([
  'BackboneElement', 'Element', 'BackboneType',
]);

const FHIR_DATATYPE_BASE_URL = 'http://hl7.org/fhir/StructureDefinition/';
type ObjectRecord = Record<string, unknown>;

export interface SnapshotIndexCache {
  has(key: string): boolean;
  get(key: string): SnapshotIndex | null | undefined;
  set(key: string, value: SnapshotIndex | null): void;
}

export interface WalkerDeps {
  sdLoader: StructureDefinitionLoader;
  fhirVersion: 'R4' | 'R5' | 'R6';
  typeIndexCache: SnapshotIndexCache;
}

export function makeWalkerDeps(
  sdLoader: StructureDefinitionLoader,
  fhirVersion: 'R4' | 'R5' | 'R6' = 'R4',
  typeIndexCache: SnapshotIndexCache = new Map(),
): WalkerDeps {
  return { sdLoader, fhirVersion, typeIndexCache };
}

/**
 * Walk `resource` recursively against `index` and return one issue per
 * unrecognised key, descending through BackboneElement children and —
 * when a `WalkerDeps` is provided — into complex datatype children too.
 */
export async function detectUnknownProperties(
  resource: unknown,
  index: SnapshotIndex,
  resourceType: string,
  sdUrl: string | undefined,
  deps?: WalkerDeps,
): Promise<ValidationIssue[]> {
  if (index.knownPaths.size <= 1 && index.knownPaths.has(resourceType)) {
    return [];
  }
  if (!deps && hasSparseTopLevelSnapshot(resource, index, resourceType)) {
    return [];
  }

  const issues: ValidationIssue[] = [];
  const isXmlSource = getResourceRawFormat(resource) === 'xml';
  await walk(resource, resourceType, index, sdUrl, issues, true, deps, new WeakSet(), resourceType, false, isXmlSource);
  return issues;
}

function hasSparseTopLevelSnapshot(resource: unknown, index: SnapshotIndex, resourceType: string): boolean {
  if (!isObjectRecord(resource)) return false;

  const prefix = `${resourceType}.`;
  let snapshotTopLevelPaths = 0;
  for (const path of index.knownPaths) {
    if (!path.startsWith(prefix)) continue;
    const remainder = path.slice(prefix.length);
    if (!remainder || remainder.includes('.')) continue;
    if (SPECIAL_RESOURCE_KEYS.has(remainder)) continue;
    snapshotTopLevelPaths += 1;
    // A full FHIR resource snapshot defines many top-level paths; never skip
    // unknown-property detection when the snapshot itself is populated.
    if (snapshotTopLevelPaths > 2) return false;
  }

  let knownNonSpecialKeys = 0;
  let missingNonSpecialKeys = 0;
  for (const key of Object.keys(resource)) {
    if (SPECIAL_RESOURCE_KEYS.has(key) || key.startsWith('_')) continue;
    const path = `${resourceType}.${key}`;
    if (index.knownPaths.has(path)) knownNonSpecialKeys += 1;
    else missingNonSpecialKeys += 1;
  }
  return missingNonSpecialKeys >= 3 && knownNonSpecialKeys <= 1;
}

async function walk(
  value: unknown,
  pathPrefix: string,
  index: SnapshotIndex,
  sdUrl: string | undefined,
  issues: ValidationIssue[],
  isRoot: boolean,
  deps: WalkerDeps | undefined,
  visited: WeakSet<object>,
  schemaPathPrefix = pathPrefix,
  isDatatype = false,
  isXmlSource = false,
): Promise<void> {
  if (typeof value !== 'object' || value === null || visited.has(value)) return;
  visited.add(value);
  if (Array.isArray(value)) {
    for (const [position, item] of value.entries()) {
      await walk(item, `${pathPrefix}[${position}]`, index, sdUrl, issues, false, deps, visited, schemaPathPrefix, isDatatype, isXmlSource);
    }
    return;
  }
  if (!isObjectRecord(value)) return;

  const allowedSpecial = isRoot
    ? (NON_DOMAIN_RESOURCE_TYPES.has(schemaPathPrefix) ? SPECIAL_BASE_RESOURCE_KEYS : SPECIAL_RESOURCE_KEYS)
    : (isDatatype ? SPECIAL_DATATYPE_KEYS : SPECIAL_BACKBONE_KEYS);

  for (const key of Object.keys(value)) {
    if (allowedSpecial.has(key)) {
      const shapeIssue = !isXmlSource ? specialElementArrayIssue(key, value[key], `${pathPrefix}.${key}`) : null;
      if (shapeIssue) issues.push(shapeIssue);
      continue;
    }
    if (key.startsWith('_')) {
      // The structural sanity pass already emits the canonical invalid
      // property diagnostic for an orphan primitive sidecar. Avoid adding a
      // second nested unknown-field error for the same malformed property.
      if (!Object.prototype.hasOwnProperty.call(value, key.slice(1))) continue;
      validatePrimitiveSidecarProperties(
        value[key],
        `${pathPrefix}.${key.slice(1)}`,
        sdUrl,
        issues,
      );
      continue;
    }

    const childPath = `${pathPrefix}.${key}`;
    const schemaPath = `${schemaPathPrefix}.${key}`;

    if (!index.knownPaths.has(schemaPath)) {
      if (isRoot && deps) {
        const knowledge = await classifyBaseResourcePath(childPath, pathPrefix, deps);
        if (knowledge === 'known') continue;
        if (knowledge === 'undetermined') {
          reportUndeterminedBaseDefinition(pathPrefix, issues);
          continue;
        }
      }

      issues.push(createValidationIssue({
        code: 'structural-unknown-element',
        path: childPath,
        resourceType: pathPrefix.split('.')[0],
        customMessage:
          `Unknown element '${key}' - not defined in ${sdUrl || 'StructureDefinition'}`,
        severityOverride: isRoot || key === 'modifierExtension' ? undefined : 'warning',
      }));
      continue;
    }

    const info = index.byPath.get(schemaPath);
    const childValue = value[key];

    if (info?.singleValued && Array.isArray(childValue) && !isXmlSource) {
      issues.push(singleValuedArrayIssue(childPath, isPrimitiveTypeInfo(info.type ?? '')));
    }
    if (info?.type === 'Reference') issues.push(...referencesWithoutDisplay(childValue, childPath));
    if (!info?.type) continue;
    if (isPrimitiveTypeInfo(info.type)) continue;
    if (RESOURCE_LIKE_TYPES.has(info.type)) continue;

    if (BACKBONE_LIKE_TYPES.has(info.type)) {
      await walk(childValue, childPath, index, sdUrl, issues, false, deps, visited, schemaPath, false, isXmlSource);
      continue;
    }

    // Complex datatype — try to load the type's SD and descend with that
    // sub-index. Without `deps`, complex types remain opaque (phase-1
    // behaviour).
    if (deps) {
      const subIndex = await loadTypeIndex(info.type, deps);
      if (subIndex) {
        await walk(childValue, childPath, subIndex, sdUrl, issues, false, deps, visited, info.type, true, isXmlSource);
      }
    }
  }
}

function isObjectRecord(value: unknown): value is ObjectRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Primitive extension sidecars (`_id`, `_given`, …) are Elements and may
 * contain only `id` and `extension`. Treating every underscore-prefixed key
 * as opaque allowed malformed JSON such as `_id.fhir_comments` to pass the
 * recursive unknown-property check.
 */
function validatePrimitiveSidecarProperties(
  sidecar: unknown,
  primitivePath: string,
  sdUrl: string | undefined,
  issues: ValidationIssue[],
): void {
  const entries = Array.isArray(sidecar) ? sidecar : [sidecar];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    for (const sidecarKey of Object.keys(entry)) {
      if (PRIMITIVE_SIDECAR_KEYS.has(sidecarKey)) continue;
      issues.push(createValidationIssue({
        code: 'structural-unknown-element',
        path: primitivePath,
        resourceType: primitivePath.split('.')[0],
        customMessage:
          `Unknown element '${sidecarKey}' in primitive extension sidecar - ` +
          `not defined in ${sdUrl || 'StructureDefinition'}`,
        severityOverride: undefined,
      }));
    }
  }
}

function isPrimitiveTypeInfo(type: string): boolean {
  if (PRIMITIVE_TYPES.has(type)) return true;
  if (!type) return false;

  const choicePrimitive = type.charAt(0).toLowerCase() + type.slice(1);
  return PRIMITIVE_TYPES.has(choicePrimitive);
}

async function loadTypeIndex(
  typeCode: string,
  deps: WalkerDeps,
): Promise<SnapshotIndex | null> {
  if (deps.typeIndexCache.has(typeCode)) {
    return deps.typeIndexCache.get(typeCode) ?? null;
  }
  try {
    const sd = await deps.sdLoader.loadProfile(
      `${FHIR_DATATYPE_BASE_URL}${typeCode}`,
      deps.fhirVersion,
    );
    if (sd?.kind === 'resource') {
      deps.typeIndexCache.set(typeCode, null);
      return null;
    }
    if (!sd?.snapshot?.element?.length) return null;
    const idx = buildSnapshotIndex(sd);
    deps.typeIndexCache.set(typeCode, idx);
    return idx;
  } catch {
    return null;
  }
}

/**
 * Whether a root property belongs to the resource's base definition.
 *
 * `undetermined` is not a formality. This runs only for a property the profile
 * itself does not list, and the caller reports `structural-unknown-element` at
 * error severity when the answer is no. Answering `false` because the base
 * definition could not be loaded therefore turns a transient loader failure
 * into an error on a valid resource.
 */
/**
 * One diagnostic per resource type, not one per property: an unloadable base
 * definition affects every property the profile does not list, and the reader
 * needs the fact once.
 */
function reportUndeterminedBaseDefinition(
  pathPrefix: string,
  issues: ValidationIssue[],
): void {
  const resourceType = pathPrefix.split('.')[0];
  const baseUrl = `${FHIR_DATATYPE_BASE_URL}${resourceType}`;
  const alreadyReported = issues.some(issue =>
    issue.code === 'profile-unreadable'
    && issue.resourceType === resourceType
    && typeof issue.details === 'object'
    && issue.details !== null
    && (issue.details as Record<string, unknown>).reason === 'base-definition');
  if (alreadyReported) return;
  issues.push(createProfileUnreadable({
    profileUrl: baseUrl,
    resourceType,
    reason: 'base-definition',
  }));
}

async function classifyBaseResourcePath(
  childPath: string,
  resourceType: string,
  deps: WalkerDeps,
): Promise<'known' | 'unknown' | 'undetermined'> {
  const cacheKey = `resource:${resourceType}`;
  const cached = deps.typeIndexCache.get(cacheKey);
  if (cached) return cached.knownPaths.has(childPath) ? 'known' : 'unknown';

  try {
    const sd = await deps.sdLoader.loadProfile(
      `${FHIR_DATATYPE_BASE_URL}${resourceType}`,
      deps.fhirVersion,
    );
    if (!sd?.snapshot?.element?.length) {
      return 'undetermined';
    }
    const idx = buildSnapshotIndex(sd);
    deps.typeIndexCache.set(cacheKey, idx);
    return idx.knownPaths.has(childPath) ? 'known' : 'unknown';
  } catch {
    return 'undetermined';
  }
}
