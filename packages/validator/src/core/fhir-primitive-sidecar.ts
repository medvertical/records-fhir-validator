const FHIR_CHOICE_TYPE_SUFFIXES = [
  'Address', 'Age', 'Annotation', 'Attachment', 'Availability',
  'Base64Binary', 'Boolean', 'Canonical', 'Code', 'CodeableConcept',
  'CodeableReference', 'Coding', 'ContactDetail', 'ContactPoint', 'Contributor',
  'Count', 'DataRequirement', 'Date', 'DateTime', 'Decimal', 'Distance',
  'Dosage', 'Duration', 'Expression', 'ExtendedContactDetail', 'Extension',
  'HumanName', 'Id', 'Identifier', 'Instant', 'Integer', 'Integer64',
  'Markdown', 'Meta', 'Money', 'Oid', 'ParameterDefinition', 'Period',
  'PositiveInt', 'Quantity', 'Range', 'Ratio', 'RatioRange', 'Reference',
  'RelatedArtifact', 'RelativeTime', 'SampledData', 'Signature', 'String',
  'Time', 'Timing', 'TriggerDefinition', 'UnsignedInt', 'Uri', 'Url',
  'UsageContext', 'Uuid', 'VirtualServiceDetail',
] as const;

const SORTED_FHIR_CHOICE_TYPE_SUFFIXES = [...FHIR_CHOICE_TYPE_SUFFIXES]
  .sort((left, right) => right.length - left.length);

export interface ConcreteChoiceProperty {
  baseName: string;
  typeSuffix: string;
}

export function splitConcreteChoiceProperty(key: string): ConcreteChoiceProperty | null {
  if (!/[A-Z]/.test(key)) return null;
  for (const typeSuffix of SORTED_FHIR_CHOICE_TYPE_SUFFIXES) {
    if (!key.endsWith(typeSuffix) || key.length === typeSuffix.length) continue;
    const baseName = key.slice(0, -typeSuffix.length);
    if (/^[A-Za-z][A-Za-z0-9]*$/.test(baseName)) {
      return { baseName, typeSuffix };
    }
  }
  return null;
}

export function isConcreteChoiceProperty(key: string, baseName: string): boolean {
  return key.startsWith(baseName) && splitConcreteChoiceProperty(key)?.baseName === baseName;
}

export function isChoiceSidecarProperty(key: string, baseName: string): boolean {
  return key.startsWith('_') && isConcreteChoiceProperty(key.slice(1), baseName);
}

export function findConcreteChoiceProperty(
  container: Record<string, unknown>,
  baseName: string,
): string | undefined {
  return Object.keys(container).find(key => isConcreteChoiceProperty(key, baseName));
}

export function findChoiceSidecarProperty(
  container: Record<string, unknown>,
  baseName: string,
): string | undefined {
  return Object.keys(container).find(key => isChoiceSidecarProperty(key, baseName));
}

const PRIMITIVE_SIDECAR_VALUE = Symbol.for('records.fhirPrimitiveSidecarValue');
const PRIMITIVE_SIDECAR_TYPE = Symbol.for('records.fhirPrimitiveSidecarType');

export function isResolvedPrimitiveSidecarValue(value: unknown): boolean {
  return Boolean(
    value &&
    typeof value === 'object' &&
    (value as Record<PropertyKey, unknown>)[PRIMITIVE_SIDECAR_VALUE] === true,
  );
}

export function getResolvedPrimitiveSidecarType(value: unknown): string | undefined {
  if (!isResolvedPrimitiveSidecarValue(value)) return undefined;
  if (!value || typeof value !== 'object') return undefined;
  const markedType = (value as Record<PropertyKey, unknown>)[PRIMITIVE_SIDECAR_TYPE];
  return typeof markedType === 'string' ? markedType : undefined;
}

export function getPrimitiveSidecar(container: unknown, key: string): unknown {
  if (!isObjectRecord(container)) return undefined;
  if (!key || key.startsWith('_')) return undefined;

  const sidecar = container[`_${key}`];
  return buildMeaningfulPrimitiveSidecarValue(sidecar);
}

export function resolveFhirSegmentValue(container: unknown, segment: string): unknown {
  if (!isObjectRecord(container)) return undefined;

  const direct = container[segment];
  if (Array.isArray(direct)) return mergePrimitiveArraySidecars(container, segment, direct);
  if (direct != null) return direct;

  if (segment.endsWith('[x]')) {
    return resolveChoiceSegmentValue(container, segment.slice(0, -3));
  }

  return getPrimitiveSidecar(container, segment) ?? direct;
}

/**
 * The element at `segment` as a node whose children are read next: a
 * primitive that carries a sidecar is represented by it, typed as the
 * primitive (KBV's doseNumberString keeps its data-absent-reason there).
 */
export function resolveFhirSegmentElement(container: unknown, segment: string): unknown {
  const value = resolveFhirSegmentValue(container, segment);
  if (!isObjectRecord(container) || (value !== null && typeof value === 'object')) return value;
  const choiceBase = segment.endsWith('[x]') ? segment.slice(0, -3) : undefined;
  const key = choiceBase ? findConcreteChoiceProperty(container, choiceBase) : segment;
  const sidecar = key ? container[`_${key}`] : undefined;
  if (!key || !isMeaningfulPrimitiveSidecar(sidecar)) return value;
  return markPrimitiveSidecarValue(sidecar, choiceBase ? primitiveTypeFromChoiceKey(key, choiceBase) : undefined);
}

function mergePrimitiveArraySidecars(
  container: Record<string, unknown>,
  segment: string,
  direct: unknown[],
): unknown[] {
  const sidecars = container[`_${segment}`];
  if (!Array.isArray(sidecars)) return direct;
  let changed = false;
  const resolved = direct.map((value, index) => {
    const sidecar = sidecars[index];
    if (value != null || !isMeaningfulPrimitiveSidecar(sidecar)) return value;
    changed = true;
    return markPrimitiveSidecarValue(sidecar);
  });
  return changed ? resolved : direct;
}

// The type a complex choice value was found under (`allowedMoney` holds a
// Money): its shape alone does not tell, and the value must stay the
// caller's own object for path lookups.
const CHOICE_VALUE_TYPES = new WeakMap<object, string>();

export function getChoiceValueType(value: unknown): string | undefined {
  return value && typeof value === 'object' ? CHOICE_VALUE_TYPES.get(value) : undefined;
}

/** Evaluation projections retain traversal metadata without exposing it in FHIR JSON. */
export function copyFhirPrimitiveContext(source: object, target: object): void {
  if (isResolvedPrimitiveSidecarValue(source)) {
    Object.defineProperty(target, PRIMITIVE_SIDECAR_VALUE, { value: true });
    const type = getResolvedPrimitiveSidecarType(source);
    if (type) Object.defineProperty(target, PRIMITIVE_SIDECAR_TYPE, { value: type });
  }
  const choiceType = CHOICE_VALUE_TYPES.get(source);
  if (choiceType) CHOICE_VALUE_TYPES.set(target, choiceType);
}

function resolveChoiceSegmentValue(container: Record<string, unknown>, baseName: string): unknown {
  const directChoiceKey = findConcreteChoiceProperty(container, baseName);
  if (directChoiceKey) {
    const value = container[directChoiceKey];
    const type = directChoiceKey.slice(baseName.length);
    if (isObjectRecord(value) && /^[A-Z]/.test(type)) CHOICE_VALUE_TYPES.set(value, type);
    return value;
  }

  const sidecarChoiceKey = findChoiceSidecarProperty(container, baseName);
  if (!sidecarChoiceKey) return undefined;

  const sidecar = container[sidecarChoiceKey];
  const concreteKey = sidecarChoiceKey.slice(1);
  const primitiveType = primitiveTypeFromChoiceKey(concreteKey, baseName);
  return isMeaningfulPrimitiveSidecar(sidecar) ? markPrimitiveSidecarValue(sidecar, primitiveType) : undefined;
}

function isMeaningfulPrimitiveSidecar(sidecar: unknown): boolean {
  if (!isObjectRecord(sidecar)) return false;
  if (typeof sidecar.id === 'string' && sidecar.id.length > 0) return true;
  return Array.isArray(sidecar.extension) && sidecar.extension.length > 0;
}

function buildMeaningfulPrimitiveSidecarValue(sidecar: unknown): unknown {
  if (Array.isArray(sidecar)) {
    const meaningfulItems = sidecar
      .filter(isMeaningfulPrimitiveSidecar)
      .map(item => markPrimitiveSidecarValue(item));
    return meaningfulItems.length > 0 ? markPrimitiveSidecarValue(meaningfulItems) : undefined;
  }

  return isMeaningfulPrimitiveSidecar(sidecar) ? markPrimitiveSidecarValue(sidecar) : undefined;
}

function primitiveTypeFromChoiceKey(concreteKey: string, baseName: string): string | undefined {
  const suffix = concreteKey.slice(baseName.length);
  if (!suffix) return undefined;
  return suffix.charAt(0).toLowerCase() + suffix.slice(1);
}

function markPrimitiveSidecarValue(sidecar: unknown, primitiveType?: string): unknown {
  if (!sidecar || typeof sidecar !== 'object') return sidecar;
  if (
    isResolvedPrimitiveSidecarValue(sidecar) &&
    (!primitiveType || getResolvedPrimitiveSidecarType(sidecar) === primitiveType)
  ) return sidecar;

  // Never mutate the caller's FHIR resource just to carry traversal metadata.
  // A shallow representation is sufficient: consumers need the sidecar's
  // `id`/`extension` values and the non-enumerable marker, not object identity.
  const marked = Array.isArray(sidecar) ? [...sidecar] : { ...sidecar };

  Object.defineProperty(marked, PRIMITIVE_SIDECAR_VALUE, {
    value: true,
    enumerable: false,
    configurable: false,
  });
  if (primitiveType) {
    Object.defineProperty(marked, PRIMITIVE_SIDECAR_TYPE, {
      value: primitiveType,
      enumerable: false,
      configurable: false,
    });
  }
  return marked;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function normalizeFhirReferenceKey(reference: string): string | null {
  if (!reference || reference.startsWith('#')) return null;

  const path = extractReferencePath(reference);
  if (!path) return null;

  const segments = path
    .split('/')
    .map(segment => segment.trim())
    .filter(Boolean);
  if (segments.length < 2) return null;

  const historyIndex = segments.indexOf('_history');
  if (historyIndex >= 2) {
    return `${segments[historyIndex - 2]}/${segments[historyIndex - 1]}`;
  }

  return `${segments[segments.length - 2]}/${segments[segments.length - 1]}`;
}

function extractReferencePath(reference: string): string | null {
  try {
    if (/^https?:\/\//i.test(reference)) {
      return new URL(reference).pathname;
    }
  } catch {
    return null;
  }

  const withoutQuery = reference.split('?')[0]?.split('#')[0] ?? '';
  return withoutQuery || null;
}
