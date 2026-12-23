import type { ValidationIssue } from '@records-fhir/validation-types';
import { areUcumUnitsCompatible, checkExampleUcumCompatibility, isConvertibleUcumUnit, isUcumCompatible, LOINC_PANEL_CLASS_PARTS, LOINC_PROPERTY_NONE, LOINC_PROPERTY_SPECS, LOINC_SCALE_NONE, type LoincPropertySpec } from './loinc-property-specs.js';
import { LOINC_SYSTEM, UCUM_SYSTEM, type FhirRelease, type LoincConceptInfo, type TxKnowledgeLookupClient } from './tx-knowledge-lookup.js';
import type { TerminologyResolutionConfig } from '../valueset-types.js';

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

export async function validateLoincStructureDefinition(
  sd: FhirRecord,
  lookup: TxKnowledgeLookupClient,
  config: TerminologyResolutionConfig | undefined,
  fhirVersion: FhirRelease,
): Promise<ValidationIssue[]> {
  if (sd.resourceType !== 'StructureDefinition' || sd.type !== 'Observation') return [];
  const elements = getSdElements(sd);
  if (elements.length === 0) return [];
  const issues: ValidationIssue[] = [];

  for (const code of extractSdFixedLoincCodes(elements, 'Observation.code')) {
    const info = await lookup.lookupLoinc(code, config, fhirVersion);
    if (info) checkSdObservationProfile(elements, info, 'Observation', issues);
  }

  for (const prefix of findComponentSlicePrefixes(elements)) {
    for (const code of extractSdFixedLoincCodes(elements, `${prefix}.code`)) {
      const info = await lookup.lookupLoinc(code, config, fhirVersion);
      if (info) checkSdObservationProfile(elements, info, prefix, issues);
    }
  }
  return issues;
}

function checkSdObservationProfile(
  elements: FhirRecord[],
  info: LoincConceptInfo,
  prefix: string,
  issues: ValidationIssue[],
): void {
  const label = formatLoincLabel(info);
  const valueEl = findElementByIdOrPath(elements, `${prefix}.value[x]`)
    ?? findElementByIdOrPath(elements, `${prefix}.valueQuantity`);

  if (prefix === 'Observation' && isLoincPanel(info)) {
    if (typeof valueEl?.min === 'number' && valueEl.min >= 1) {
      issues.push(loincWarn(
        'tx-knowledge-loinc-panel-value',
        'StructureDefinition',
        `The profile fixes the LOINC code ${label}, which is a panel (Panel), but requires a value: a panel's results go in hasMember or component`,
      ));
    }
    const hmMax = findElementByIdOrPath(elements, 'Observation.hasMember')?.max;
    const compMax = findElementByIdOrPath(elements, 'Observation.component')?.max;
    if (hmMax === '0' && compMax === '0') {
      issues.push(loincWarn(
        'tx-knowledge-loinc-panel-empty',
        'StructureDefinition',
        `The profile fixes the LOINC code ${label}, which is a panel (Panel), but allows neither hasMember nor component, so the observation can't have any child observations`,
      ));
    }
    return;
  }

  if (prefix === 'Observation' && info.orderObs === 'Order') {
    issues.push(loincWarn(
      'tx-knowledge-loinc-order-only',
      'StructureDefinition',
      `The profile fixes the LOINC code ${label}, which is only for ordering a test (ORDER_OBS = Order), not for reporting a result: it belongs in ServiceRequest.code`,
    ));
    return;
  }

  if (!valueEl || valueEl.max === '0') return;
  const allowedTypes = extractAllowedTypes(valueEl);
  if (allowedTypes.length > 0 && checkSdScaleTypes(info.scale, allowedTypes, label, issues)) return;

  const fixedQty = extractSdFixedQuantity(elements, prefix, valueEl);
  if (!fixedQty) return;
  if (fixedQty.system && fixedQty.system !== UCUM_SYSTEM) {
    if (info.unitsRequired) {
      issues.push(loincWarn(
        'tx-knowledge-loinc-units-required',
        'StructureDefinition',
        `The profile fixes the LOINC code ${label}, which requires units, but it fixes the unit system to ${fixedQty.system}, not UCUM`,
      ));
    }
    return;
  }
  const spec = info.property ? LOINC_PROPERTY_SPECS[info.property] : undefined;
  if (spec && fixedQty.code && !isUcumCompatible(fixedQty.code, spec)) {
    const example = info.exampleUcumUnits?.split(';')[0]?.trim() || spec.canonicalUnit;
    issues.push(loincWarn(
      'tx-knowledge-loinc-unit-incompatible',
      'StructureDefinition',
      `The profile fixes the LOINC code ${label}, which measures ${spec.label} (${spec.abbrev}), in units such as '${example}', but it fixes the unit '${fixedQty.code}', which is not a unit of ${spec.label}`,
    ));
    return;
  }
  if (!spec && fixedQty.code) {
    const exampleCheck = checkExampleUcumCompatibility(fixedQty.code, info.exampleUcumUnits);
    if (exampleCheck && !exampleCheck.compatible) {
      issues.push(loincWarn(
        'tx-knowledge-loinc-unit-incompatible',
        'StructureDefinition',
        `The profile fixes the LOINC code ${label}, which uses units such as '${exampleCheck.firstExample}', but it fixes the unit '${fixedQty.code}', which is not dimensionally compatible with '${exampleCheck.firstExample}'`,
      ));
    }
  }
}

function checkSdScaleTypes(
  scale: string | undefined,
  allowedTypes: string[],
  label: string,
  issues: ValidationIssue[],
): boolean {
  if (scale === SCALE_QN && !allowedTypes.some(t => QN_VALUE_TYPES.has(t))) {
    issues.push(loincWarn(
      'tx-knowledge-loinc-scale-mismatch',
      'StructureDefinition',
      `The profile fixes the LOINC code ${label}, which is for a quantitative result (scale Qn), but only allows a value that is a ${allowedTypes.join('/')}, not a Quantity (or a Range, Ratio or SampledData)`,
    ));
    return true;
  }
  if ((scale === SCALE_NOM || scale === SCALE_ORD) && allowedTypes.every(t => t === 'Quantity')) {
    const scaleName = scale === SCALE_NOM ? 'Nom' : 'Ord';
    issues.push(loincWarn(
      'tx-knowledge-loinc-scale-mismatch',
      'StructureDefinition',
      `The profile fixes the LOINC code ${label}, which is for a coded result (scale ${scaleName}), but only allows a value that is a Quantity, not a CodeableConcept`,
    ));
    return true;
  }
  return false;
}

function getSdElements(sd: FhirRecord): FhirRecord[] {
  const diff = toRecord(sd.differential)?.element;
  const list = Array.isArray(diff) && diff.length > 0 ? diff : toRecord(sd.snapshot)?.element;
  return Array.isArray(list) ? list.map(toRecord).filter((e): e is FhirRecord => Boolean(e)) : [];
}

function findElementByIdOrPath(elements: FhirRecord[], target: string): FhirRecord | undefined {
  return elements.find(e => e.id === target) ?? elements.find(e => e.path === target);
}

function extractSdFixedLoincCodes(elements: FhirRecord[], codeId: string): string[] {
  const codes = new Set<string>();
  const codeEl = findElementByIdOrPath(elements, codeId);
  for (const cc of [codeEl?.patternCodeableConcept, codeEl?.fixedCodeableConcept]) {
    for (const c of extractLoincCodes(cc)) codes.add(c);
  }
  for (const el of elements) {
    const id = typeof el.id === 'string' ? el.id : '';
    if (!id.startsWith(`${codeId}.coding:`)) continue;
    if (typeof el.min === 'number' && el.min < 1) continue;
    for (const raw of [el.patternCoding, el.fixedCoding]) {
      const c = toRecord(raw);
      if (c?.system === LOINC_SYSTEM && typeof c.code === 'string') codes.add(c.code);
    }
  }
  return [...codes];
}

function findComponentSlicePrefixes(elements: FhirRecord[]): string[] {
  const prefixes = new Set<string>();
  for (const el of elements) {
    const id = typeof el.id === 'string' ? el.id : '';
    const match = id.match(/^(Observation\.component:[^.]+)\.code$/);
    if (match?.[1]) prefixes.add(match[1]);
  }
  return [...prefixes];
}

function extractAllowedTypes(el: FhirRecord): string[] {
  const types = Array.isArray(el.type) ? el.type : [];
  return types
    .map(t => toRecord(t)?.code)
    .filter((c): c is string => typeof c === 'string' && c.length > 0);
}

function extractSdFixedQuantity(
  elements: FhirRecord[],
  prefix: string,
  valueEl: FhirRecord,
): { system?: string; code?: string } | null {
  const pat = toRecord(valueEl.patternQuantity) ?? toRecord(valueEl.fixedQuantity);
  const sysFromPat = typeof pat?.system === 'string' ? pat.system : undefined;
  const codeFromPat = typeof pat?.code === 'string' ? pat.code : undefined;

  const sysEl = findElementByIdOrPath(elements, `${prefix}.value[x].system`)
    ?? findElementByIdOrPath(elements, `${prefix}.valueQuantity.system`);
  const codeEl = findElementByIdOrPath(elements, `${prefix}.value[x].code`)
    ?? findElementByIdOrPath(elements, `${prefix}.valueQuantity.code`);
  const sysFromChild = typeof sysEl?.fixedUri === 'string' ? sysEl.fixedUri
    : typeof sysEl?.patternUri === 'string' ? sysEl.patternUri : undefined;
  const codeFromChild = typeof codeEl?.fixedCode === 'string' ? codeEl.fixedCode
    : typeof codeEl?.patternCode === 'string' ? codeEl.patternCode : undefined;

  const system = sysFromPat ?? sysFromChild;
  const code = codeFromPat ?? codeFromChild;
  return system || code ? { system, code } : null;
}
