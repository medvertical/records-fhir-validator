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
  LOINC_PROPERTY_SPECS,
  QN_VALUE_TYPES,
  SCALE_NOM,
  SCALE_ORD,
  SCALE_QN,
  extractLoincCodes,
  formatLoincLabel,
  isLoincPanel,
  isUcumCompatible,
  loincWarn,
  toRecord,
  type FhirRecord,
} from './loinc-clinical-rules.js';
import { checkExampleUcumCompatibility } from './loinc-property-specs.js';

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
