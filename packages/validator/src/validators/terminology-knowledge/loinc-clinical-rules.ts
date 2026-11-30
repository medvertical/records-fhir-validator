import type { ValidationIssue } from '@records-fhir/validation-types';
import {
  LOINC_SYSTEM,
  UCUM_SYSTEM,
  type FhirRelease,
  type LoincConceptInfo,
  type TxKnowledgeLookupClient,
} from './tx-knowledge-lookup.js';
import type { TerminologyResolutionConfig } from '../valueset-types.js';
import {
  LOINC_PANEL_CLASS_PARTS,
  LOINC_PROPERTY_NONE,
  LOINC_PROPERTY_SPECS,
  LOINC_SCALE_NONE,
  areUcumUnitsCompatible,
  checkExampleUcumCompatibility,
  isConvertibleUcumUnit,
  isUcumCompatible,
  type LoincPropertySpec,
} from './loinc-property-specs.js';

export { LOINC_PROPERTY_SPECS, isUcumCompatible, type LoincPropertySpec };

export type FhirRecord = Record<string, unknown>;

export const SCALE_QN = 'LP7753-9';
export const SCALE_ORD = 'LP7751-3';
export const SCALE_NOM = 'LP7750-5';
const SCALE_NAR = 'LP7749-7';
const SCALE_DOC = 'LP32888-7';
export const QN_VALUE_TYPES = new Set(['Quantity', 'Range', 'Ratio', 'SampledData']);

const VALUE_FIELD_TO_TYPE: ReadonlyArray<[string, string]> = [
  ['valueQuantity', 'Quantity'],
  ['valueCodeableConcept', 'CodeableConcept'],
  ['valueString', 'string'],
  ['valueBoolean', 'boolean'],
  ['valueInteger', 'integer'],
  ['valueRange', 'Range'],
  ['valueRatio', 'Ratio'],
  ['valueSampledData', 'SampledData'],
  ['valueTime', 'time'],
  ['valueDateTime', 'dateTime'],
  ['valuePeriod', 'Period'],
  ['valueAttachment', 'Attachment'],
];

export async function validateLoincObservationInstance(
  resource: FhirRecord,
  lookup: TxKnowledgeLookupClient,
  config: TerminologyResolutionConfig | undefined,
  fhirVersion: FhirRelease,
): Promise<ValidationIssue[]> {
  if (resource.resourceType !== 'Observation') return [];
  const issues: ValidationIssue[] = [];
  const flaggedRefRangePaths = checkReferenceRangeValueCompatibility(resource, issues);

  for (const code of extractLoincCodes(resource.code)) {
    const info = await lookup.lookupLoinc(code, config, fhirVersion);
    if (info) checkObservationRoot(resource, info, flaggedRefRangePaths, issues);
  }

  const components = Array.isArray(resource.component) ? resource.component : [];
  for (let i = 0; i < components.length; i++) {
    const comp = toRecord(components[i]);
    if (!comp) continue;
    for (const code of extractLoincCodes(comp.code)) {
      const info = await lookup.lookupLoinc(code, config, fhirVersion);
      if (info) checkValueAndUnits(comp, info, `Observation.component[${i}]`, issues);
    }
  }
  return issues;
}

function checkObservationRoot(
  resource: FhirRecord,
  info: LoincConceptInfo,
  flaggedRefRangePaths: ReadonlySet<string>,
  issues: ValidationIssue[],
): void {
  const label = formatLoincLabel(info);
  const presentValue = findPresentValue(resource);
  const hasChildren = hasNonEmptyArray(resource.hasMember) || hasNonEmptyArray(resource.component);

  if (isLoincPanel(info)) {
    if (presentValue) {
      issues.push(loincWarn(
        'tx-knowledge-loinc-panel-value',
        `Observation.value.ofType(${presentValue.type})`,
        `The LOINC code ${label} is a panel (Panel): its results go in hasMember or component, not in a value`,
      ));
    } else if (!hasChildren) {
      issues.push(loincWarn(
        'tx-knowledge-loinc-panel-empty',
        'Observation.code',
        `The LOINC code ${label} is a panel (Panel), but the observation has no child observations: they go in hasMember or component`,
      ));
    }
    return;
  }

  if (info.orderObs === 'Order') {
    if (!presentValue && hasChildren && isLikelyPanelDisplayOrProperty(info)) {
      return;
    }
    issues.push(loincWarn(
      'tx-knowledge-loinc-order-only',
      'Observation.code',
      `The LOINC code ${label} is only for ordering a test (ORDER_OBS = Order), not for reporting a result: it belongs in ServiceRequest.code`,
    ));
    return;
  }

  checkValueAndUnits(resource, info, 'Observation', issues);
  checkReferenceRangeLoincUnits(resource, info, label, flaggedRefRangePaths, issues);
}

function checkValueAndUnits(
  container: FhirRecord,
  info: LoincConceptInfo,
  pathPrefix: string,
  issues: ValidationIssue[],
): void {
  const presentValue = findPresentValue(container);
  if (!presentValue) return;
  const label = formatLoincLabel(info);
  const valuePath = `${pathPrefix}.value.ofType(${presentValue.type})`;

  if (checkScaleMismatch(info.scale, presentValue.type, label, valuePath, issues)) return;

  if (presentValue.type === 'Quantity') {
    const qty = toRecord(presentValue.value);
    if (qty) checkQuantityUnits(qty, info, label, valuePath, true, issues);
  }
}

function checkScaleMismatch(
  scale: string | undefined,
  valueType: string,
  label: string,
  valuePath: string,
  issues: ValidationIssue[],
): boolean {
  if (scale === SCALE_QN && !QN_VALUE_TYPES.has(valueType)) {
    issues.push(loincWarn(
      'tx-knowledge-loinc-scale-mismatch',
      valuePath,
      `The LOINC code ${label} is for a quantitative result (scale Qn), so the value should be a Quantity (or a Range, Ratio or SampledData), not a ${valueType}`,
    ));
    return true;
  }
  if ((scale === SCALE_NOM || scale === SCALE_ORD) && valueType === 'Quantity') {
    const scaleName = scale === SCALE_NOM ? 'Nom' : 'Ord';
    issues.push(loincWarn(
      'tx-knowledge-loinc-scale-mismatch',
      valuePath,
      `The LOINC code ${label} is for a coded result (scale ${scaleName}), so the value should be a CodeableConcept, not a Quantity`,
    ));
    return true;
  }
  if (scale === SCALE_NAR && valueType === 'Quantity') {
    issues.push(loincWarn(
      'tx-knowledge-loinc-scale-mismatch',
      valuePath,
      `The LOINC code ${label} is for a narrative result (scale Nar), so the value should be a string, not a Quantity`,
    ));
    return true;
  }
  if (scale === SCALE_DOC) {
    issues.push(loincWarn(
      'tx-knowledge-loinc-scale-mismatch',
      valuePath,
      `The LOINC code ${label} is for a document (scale Doc): a document goes in a DocumentReference, not in the value of an Observation`,
    ));
    return true;
  }
  return false;
}

function checkQuantityUnits(
  qty: FhirRecord,
  info: LoincConceptInfo,
  label: string,
  valuePath: string,
  enforceUnitsRequired: boolean,
  issues: ValidationIssue[],
): void {
  const code = extractUcumCode(qty);
  if (!code) {
    if (enforceUnitsRequired && info.unitsRequired) {
      issues.push(loincWarn(
        'tx-knowledge-loinc-units-required',
        valuePath,
        `The LOINC code ${label} requires units, but the value has no UCUM unit (a system of ${UCUM_SYSTEM} and a code)`,
      ));
    }
    return;
  }

  const spec = info.property ? LOINC_PROPERTY_SPECS[info.property] : undefined;
  if (spec) {
    if (!isUcumCompatible(code, spec)) {
      const example = info.exampleUcumUnits?.split(';')[0]?.trim() || spec.canonicalUnit;
      issues.push(loincWarn(
        'tx-knowledge-loinc-unit-incompatible',
        valuePath,
        `The LOINC code ${label} measures ${spec.label} (${spec.abbrev}), in units such as '${example}', but '${code}' is not a unit of ${spec.label}: either the code or the unit is wrong`,
      ));
    }
    return;
  }

  const exampleCheck = checkExampleUcumCompatibility(code, info.exampleUcumUnits);
  if (exampleCheck && !exampleCheck.compatible) {
    issues.push(loincWarn(
      'tx-knowledge-loinc-unit-incompatible',
      valuePath,
      `The LOINC code ${label} uses units such as '${exampleCheck.firstExample}', but '${code}' is not dimensionally compatible with '${exampleCheck.firstExample}': either the code or the unit is wrong`,
    ));
  }
}

function checkReferenceRangeValueCompatibility(
  resource: FhirRecord,
  issues: ValidationIssue[],
): Set<string> {
  const flaggedPaths = new Set<string>();
  const valueCode = extractUcumCode(toRecord(resource.valueQuantity));
  if (!valueCode || !isConvertibleUcumUnit(valueCode)) return flaggedPaths;

  const ranges = Array.isArray(resource.referenceRange) ? resource.referenceRange : [];
  for (let i = 0; i < ranges.length; i++) {
    const range = toRecord(ranges[i]);
    if (!range) continue;
    for (const boundName of ['low', 'high'] as const) {
      const boundCode = extractUcumCode(toRecord(range[boundName]));
      if (!boundCode || boundCode === valueCode || !isConvertibleUcumUnit(boundCode)) continue;
      if (!areUcumUnitsCompatible(valueCode, boundCode)) {
        const path = `Observation.referenceRange[${i}].${boundName}`;
        flaggedPaths.add(path);
        issues.push(loincWarn(
          'tx-knowledge-loinc-refrange-unit-mismatch',
          path,
          `Observation.referenceRange[${i}].${boundName} unit '${boundCode}' is incompatible with Observation.valueQuantity unit '${valueCode}': reference range bounds must be comparable to the observed value`,
        ));
      }
    }
  }
  return flaggedPaths;
}

function checkReferenceRangeLoincUnits(
  resource: FhirRecord,
  info: LoincConceptInfo,
  label: string,
  flaggedRefRangePaths: ReadonlySet<string>,
  issues: ValidationIssue[],
): void {
  const valueCode = extractUcumCode(toRecord(resource.valueQuantity));
  const ranges = Array.isArray(resource.referenceRange) ? resource.referenceRange : [];
  for (let i = 0; i < ranges.length; i++) {
    const range = toRecord(ranges[i]);
    if (!range) continue;
    for (const boundName of ['low', 'high'] as const) {
      const boundQty = toRecord(range[boundName]);
      if (!boundQty) continue;
      const path = `Observation.referenceRange[${i}].${boundName}`;
      if (flaggedRefRangePaths.has(path)) continue;
      // When valueQuantity already carries the same UCUM unit, checkValueAndUnits
      // already evaluated that unit against the LOINC code; repeating it on each
      // referenceRange bound only cascades duplicate warnings.
      if (valueCode && extractUcumCode(boundQty) === valueCode) continue;
      checkQuantityUnits(boundQty, info, label, path, false, issues);
    }
  }
}

export function isLoincPanel(info: LoincConceptInfo): boolean {
  if (info.panelType === 'Panel') return true;
  const classes = info.loincClasses && info.loincClasses.length > 0
    ? info.loincClasses
    : info.loincClass ? [info.loincClass] : [];
  if (classes.some(cls => cls.startsWith('PANEL') || LOINC_PANEL_CLASS_PARTS.has(cls))) {
    return true;
  }
  if (info.property === LOINC_PROPERTY_NONE
    && (info.scale === LOINC_SCALE_NONE || info.orderObs === 'Order')) {
    return true;
  }
  return false;
}

function isLikelyPanelDisplayOrProperty(info: LoincConceptInfo): boolean {
  return info.property === LOINC_PROPERTY_NONE || /\bpanel\b/i.test(info.display ?? '');
}

export function formatLoincLabel(info: LoincConceptInfo): string {
  return info.display ? `${info.code} ('${info.display}')` : info.code;
}

export function extractLoincCodes(codeable: unknown): string[] {
  const cc = toRecord(codeable);
  const codings = Array.isArray(cc?.coding) ? cc.coding : [];
  const out: string[] = [];
  for (const raw of codings) {
    const c = toRecord(raw);
    if (c?.system === LOINC_SYSTEM && typeof c.code === 'string' && c.code.length > 0) {
      out.push(c.code);
    }
  }
  return out;
}

function extractUcumCode(qty: FhirRecord | undefined): string | undefined {
  if (!qty || qty.system !== UCUM_SYSTEM) return undefined;
  return typeof qty.code === 'string' && qty.code.length > 0 ? qty.code : undefined;
}

function findPresentValue(container: FhirRecord): { type: string; value: unknown } | null {
  for (const [field, type] of VALUE_FIELD_TO_TYPE) {
    if (container[field] !== undefined && container[field] !== null) {
      return { type, value: container[field] };
    }
  }
  return null;
}

function hasNonEmptyArray(value: unknown): boolean {
  return Array.isArray(value) && value.length > 0;
}

export function toRecord(value: unknown): FhirRecord | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as FhirRecord : undefined;
}

export function loincWarn(code: string, path: string, message: string): ValidationIssue {
  return { severity: 'warning', code, path, message, aspect: 'terminology' };
}
