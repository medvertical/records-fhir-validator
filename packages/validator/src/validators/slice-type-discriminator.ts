import { findConcreteChoiceProperty, isConcreteChoiceProperty, splitConcreteChoiceProperty } from '../core/fhir-primitive-sidecar.js';
import { getFhirPathModel } from '../core/fhirpath-context.js';
import type { SliceDefinition } from './slice-preparation-scope.js';
import { isExtensionOnlyObject, isRecord, matchesComplexDatatypeShape, matchesQuantityTypeShape, PRIMITIVE_TYPE_CODES, splitResolveDiscriminatorPath } from './slice-type-shapes.js';
import { getValueAtPath, inferType } from './slice-utils.js';

export function matchResolvedTypeDiscriminator(
  resolvedElement: unknown,
  slice: SliceDefinition,
  remainder: string,
  allSlices?: SliceDefinition[],
  typeSpecPath = '$this',
): boolean {
  if (!isRecord(resolvedElement)) return false;

  if (remainder) {
    const ofTypeMatch = remainder.match(/^ofType\(([^)]+)\)$/);
    if (ofTypeMatch) return resolvedElement.resourceType === ofTypeMatch[1];
  }

  const typeSpecs = getTypeSpecsForDiscriminator(slice, typeSpecPath);
  if (typeSpecs.length === 0) return false;

  const targetProfiles = typeSpecs.flatMap(spec => spec.targetProfile ?? []);
  if (targetProfiles.length > 0) {
    const meta = isRecord(resolvedElement.meta) ? resolvedElement.meta : null;
    const profiles = toProfileArray(meta?.profile);
    if (profiles.some(profile => profileListContains(targetProfiles, profile))) return true;

    const baseTargetTypes = new Set(
      targetProfiles
        .map(stripCanonicalVersion)
        .filter(profile => /^http:\/\/hl7\.org\/fhir\/StructureDefinition\/[A-Z][A-Za-z0-9]*$/.test(profile))
        .map(profileToResourceType)
        .filter(Boolean),
    );
    if (typeof resolvedElement.resourceType === 'string' && baseTargetTypes.has(resolvedElement.resourceType)) {
      return true;
    }

    const allowedTargetTypes = new Set(targetProfiles.map(profileToResourceType).filter(Boolean));
    if (
      typeof resolvedElement.resourceType === 'string' &&
      allowedTargetTypes.has(resolvedElement.resourceType) &&
      targetProfilesAreDistinguishing(slice, allSlices, typeSpecPath)
    ) {
      return true;
    }
  }

  const allowedTypeCodes = typeSpecs.map(spec => spec.code).filter(Boolean);
  return typeof resolvedElement.resourceType === 'string' &&
    allowedTypeCodes.includes(resolvedElement.resourceType);
}

export function matchTypeDiscriminator(element: unknown, slice: SliceDefinition, path: string): boolean {
  const typeSpecs = getTypeSpecsForDiscriminator(slice, path);
  if (typeSpecs.length === 0) return false;

  const value = getValueAtPath(element, path);
  if (value !== null && value !== undefined) {
    const valueType = inferType(value);
    return typeSpecs.some(t => typeCodeMatchesValue(t.code, valueType, value));
  }

  if (!path || path === '$this' || path.endsWith('[x]') || !hasChoiceChildTypeSpec(slice, path)) {
    return false;
  }

  const resolvedChoice = resolveChoiceValueForTypeDiscriminator(element, path);
  if (!resolvedChoice || resolvedChoice.value === null || resolvedChoice.value === undefined) {
    return false;
  }

  if (resolvedChoice.concreteType) {
    return typeSpecs.some(t => concreteChoiceTypeMatchesExpected(
      t.code,
      resolvedChoice.concreteType!,
      resolvedChoice.value,
    ));
  }

  const choiceValueType = inferType(resolvedChoice.value);
  return typeSpecs.some(t => typeCodeMatchesValue(t.code, choiceValueType, resolvedChoice.value));
}

export function getTypeSpecsForDiscriminator(
  slice: SliceDefinition,
  path: string,
): Array<{ code: string; profile?: string[]; targetProfile?: string[] }> {
  // In real snapshots, sliced BackboneElements often carry the generic root
  // type on the slice itself while the discriminator-specific type/profile is
  // defined on a child, e.g. Bundle.entry:composition.resource. For
  // discriminator path "resource", that child constraint is authoritative.
  if (slice.childTypes && path && path !== '$this') {
    const childSpecs = slice.childTypes.get(path);
    if (childSpecs && childSpecs.length > 0) return childSpecs;
    // Polymorphic choice discriminators omit `[x]` (e.g. `content` for
    // `Communication.payload.content[x]`), while slice differentials/snapshots
    // often constrain concrete choice shortcuts (`contentString`, `contentAttachment`)
    // or `content[x]:contentString`.
    const choiceSpecs = getChoiceChildTypeSpecs(slice.childTypes, path);
    if (choiceSpecs.length > 0) return choiceSpecs;
    // `item.resolve()` discriminates on what the reference at `item` points
    // to, so the constraint lives on `item` itself. Looking up the literal
    // path with the call attached finds nothing and the discriminator counts
    // as unresolvable.
    const resolveStep = splitResolveDiscriminatorPath(path);
    if (resolveStep && resolveStep.referencePath !== '$this') {
      const referenceSpecs = slice.childTypes.get(resolveStep.referencePath);
      if (referenceSpecs && referenceSpecs.length > 0) return referenceSpecs;
    }
  }
  // A path below the slice names a child whose type the slice's own type
  // defines (`Reference.reference` is a string); the reference validator
  // tests that child's type, not the slice's (Radiation Dose Summary's
  // performer sliced by type at `reference`).
  if (path && path !== '$this' && !splitResolveDiscriminatorPath(path)) {
    const childSpecs = (slice.type ?? []).flatMap(spec => {
      const code = childTypeCode(spec.code, path);
      return code ? [{ code }] : [];
    });
    if (childSpecs.length > 0) return childSpecs;
  }
  return slice.type ?? [];
}

function splitPathParentAndLeaf(path: string): { parentPath: string; leaf: string } {
  const lastDot = path.lastIndexOf('.');
  return lastDot === -1
    ? { parentPath: '', leaf: path }
    : { parentPath: path.slice(0, lastDot), leaf: path.slice(lastDot + 1) };
}

function getChoiceChildTypeSpecs(
  childTypes: Map<string, Array<{ code: string; profile?: string[]; targetProfile?: string[] }>>,
  path: string,
): Array<{ code: string; profile?: string[]; targetProfile?: string[] }> {
  const basePath = path.endsWith('[x]') ? path.slice(0, -3) : path;
  const { parentPath, leaf } = splitPathParentAndLeaf(basePath);
  if (!leaf || leaf.includes('(') || leaf.includes(':')) return [];
  const parentPrefix = parentPath ? `${parentPath}.` : '';
  const slicePrefix = `${basePath}[x]:`;

  const concreteSpecs: Array<{ code: string; profile?: string[]; targetProfile?: string[] }> = [];
  for (const [key, specs] of childTypes.entries()) {
    if (specs.length === 0) continue;
    if (key.startsWith(slicePrefix)) {
      const sliceLeaf = key.slice(slicePrefix.length);
      if (!sliceLeaf.includes('.') && isConcreteChoiceProperty(sliceLeaf, leaf)) {
        concreteSpecs.push(...specs);
      }
      continue;
    }
    if (parentPrefix && !key.startsWith(parentPrefix)) continue;
    const candidateLeaf = parentPrefix ? key.slice(parentPrefix.length) : key;
    if (!candidateLeaf.includes('.') && !candidateLeaf.includes(':') && isConcreteChoiceProperty(candidateLeaf, leaf)) {
      concreteSpecs.push(...specs);
    }
  }
  if (concreteSpecs.length > 0) return concreteSpecs;

  const genericChoice = childTypes.get(`${basePath}[x]`);
  return genericChoice && genericChoice.length > 0 ? genericChoice : [];
}

function hasChoiceChildTypeSpec(slice: SliceDefinition, path: string): boolean {
  return Boolean(slice.childTypes && getChoiceChildTypeSpecs(slice.childTypes, path).length > 0);
}

function choiceSuffixToTypeCode(suffix: string): string {
  const lowerFirst = suffix.charAt(0).toLowerCase() + suffix.slice(1);
  return PRIMITIVE_TYPE_CODES.has(lowerFirst) ? lowerFirst : suffix;
}

function resolveChoiceValueForTypeDiscriminator(
  element: unknown,
  path: string,
): { value: unknown; concreteType?: string } | null {
  const basePath = path.endsWith('[x]') ? path.slice(0, -3) : path;
  const { parentPath, leaf } = splitPathParentAndLeaf(basePath);
  const parent = parentPath ? getValueAtPath(element, parentPath) : element;
  if (isRecord(parent)) {
    const concreteKey = findConcreteChoiceProperty(parent, leaf);
    if (concreteKey) {
      const value = parent[concreteKey];
      const split = splitConcreteChoiceProperty(concreteKey);
      return {
        value,
        ...(split ? { concreteType: choiceSuffixToTypeCode(split.typeSuffix) } : {}),
      };
    }
  }
  const fallbackValue = getValueAtPath(element, `${basePath}[x]`);
  return fallbackValue !== null && fallbackValue !== undefined ? { value: fallbackValue } : null;
}

function concreteChoiceTypeMatchesExpected(
  expectedType: string | undefined,
  concreteType: string,
  value: unknown,
): boolean {
  if (!expectedType) return false;
  if (expectedType === concreteType) return true;
  if (concreteType === 'Quantity' && matchesQuantityTypeShape(expectedType, value)) return true;
  if (expectedType === 'Resource' || expectedType === 'DomainResource') {
    return typeCodeMatchesValue(expectedType, concreteType, value);
  }
  return false;
}

function childTypeCode(typeCode: string, path: string): string | undefined {
  const types = getFhirPathModel('R4').path2Type as Record<string, string | undefined>;
  const code = path.split('.').reduce<string | undefined>((current, segment) => (current ? types[`${current}.${segment}`] : undefined), typeCode);
  // The model names a System-typed child (`Reference.reference`) by its System type.
  return code && SYSTEM_TYPES.has(code) ? code[0].toLowerCase() + code.slice(1) : code;
}

const SYSTEM_TYPES = new Set(['Boolean', 'Date', 'DateTime', 'Decimal', 'Integer', 'String', 'Time']);

export function stripCanonicalVersion(profile: string): string {
  return profile.split('|')[0] ?? profile;
}

export function typeCodeMatchesValue(expectedType: string | undefined, inferredType: string, value: unknown): boolean {
  if (!expectedType) return false;
  if (expectedType === 'Resource' || expectedType === 'DomainResource') {
    return isRecord(value) && value.resourceType === inferredType && isConcreteResourceType(inferredType, expectedType);
  }
  if (expectedType === inferredType) return true;

  if (matchesQuantityTypeShape(expectedType, value)) return true;

  if (isRecord(value) && typeof value.resourceType === 'string') {
    return expectedType === value.resourceType;
  }

  // Complex datatypes carry no runtime type marker, so closed value[x]
  // slicings must recognise them by shape.
  if (matchesComplexDatatypeShape(expectedType, value)) return true;

  if (isExtensionOnlyObject(value) && !PRIMITIVE_TYPE_CODES.has(expectedType)) {
    return true;
  }

  if (typeof value === 'number') return numericTypeCodeMatches(expectedType, value);

  if (typeof value !== 'string') return false;
  switch (expectedType) {
    case 'date':
      return /^\d{4}(-\d{2}(-\d{2})?)?$/.test(value);
    case 'dateTime':
      return /^\d{4}(-\d{2}(-\d{2}(T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d+)?(Z|[+-]([01]\d|2[0-3]):[0-5]\d)?)?)?)?$/.test(value);
    case 'instant':
      return /^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d+)?(Z|[+-]([01]\d|2[0-3]):[0-5]\d)$/.test(value);
    case 'time':
      return /^([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d+)?$/.test(value);
    case 'integer64':
      return /^(?:0|[-+]?[1-9]\d*)$/.test(value);
    case 'base64Binary':
    case 'string':
    case 'code':
    case 'markdown':
    case 'id':
    case 'uri':
    case 'url':
    case 'canonical':
    case 'oid':
    case 'uuid':
      return inferredType === 'string';
    default:
      return false;
  }
}

const ABSTRACT_RESOURCE_TYPES = new Set(['Resource', 'DomainResource', 'CanonicalResource', 'MetadataResource']);

function isConcreteResourceType(type: string, expectedBase: 'Resource' | 'DomainResource'): boolean {
  if (ABSTRACT_RESOURCE_TYPES.has(type)) return false;
  return (['R4', 'R5'] as const).some(version => {
    const parents = getFhirPathModel(version).type2Parent as Record<string, string | undefined>;
    for (let parent = parents[type]; parent; parent = parents[parent]) {
      if (parent === expectedBase) return true;
    }
    return false;
  });
}

// JSON numbers carry no FHIR type marker and inferType can only say
// integer/decimal, so the integer family (unsignedInt/positiveInt/integer64)
// must be recognised by value shape — otherwise closed value[x] slicings like
// PoCD operating-hours valueUnsignedInt are unmatchable.
function numericTypeCodeMatches(expectedType: string, value: number): boolean {
  switch (expectedType) {
    case 'decimal':
      return true;
    case 'integer':
    case 'integer64':
      return Number.isInteger(value);
    case 'unsignedInt':
      return Number.isInteger(value) && value >= 0;
    case 'positiveInt':
      return Number.isInteger(value) && value >= 1;
    default:
      return false;
  }
}

function targetProfilesAreDistinguishing(
  currentSlice: SliceDefinition,
  allSlices: SliceDefinition[] | undefined,
  typeSpecPath: string,
): boolean {
  if (!allSlices || allSlices.length <= 1) return false;

  const currentProfiles = collectTargetProfiles(currentSlice, typeSpecPath);
  if (currentProfiles.size === 0) return false;

  for (const otherSlice of allSlices) {
    if (otherSlice.sliceName === currentSlice.sliceName) continue;
    const otherProfiles = collectTargetProfiles(otherSlice, typeSpecPath);
    if (otherProfiles.size === 0) continue;
    for (const profile of currentProfiles) {
      if (otherProfiles.has(profile)) return false;
    }
  }

  return true;
}

function collectTargetProfiles(slice: SliceDefinition, typeSpecPath: string): Set<string> {
  const profiles = new Set<string>();
  for (const spec of getTypeSpecsForDiscriminator(slice, typeSpecPath)) {
    for (const profile of spec.targetProfile ?? []) profiles.add(stripCanonicalVersion(profile));
  }
  return profiles;
}

function profileToResourceType(profileUrl: string): string | null {
  const clean = stripCanonicalVersion(profileUrl);
  const tail = clean.split('/').pop();
  if (!tail) return null;
  return tail.includes('-') ? null : tail;
}

export function toProfileArray(profile: unknown): string[] {
  if (Array.isArray(profile)) return profile.filter((p): p is string => typeof p === 'string');
  if (typeof profile === 'string') return [profile];
  return [];
}

export function profileListContains(profiles: string[], requestedProfile: string): boolean {
  return profiles.some(profile => profilesMatch(profile, requestedProfile));
}

function profilesMatch(left: string, right: string): boolean {
  return left === right || stripCanonicalVersion(left) === stripCanonicalVersion(right);
}
