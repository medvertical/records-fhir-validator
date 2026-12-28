import { isErrorValidationSeverity, type ValidationIssue, type ValidationSeverity } from '@records-fhir/validation-types';
import { normalizeFhirReferenceKey } from '../core/fhir-primitive-sidecar.js';
import { isFhirResource, isRecord, type FhirResource } from '../core/profile-loader-utils.js';
import { createValidationIssue } from '../issues/index.js';
import { convertUcumValue } from './ucum-quantity-conversion.js';

export const MAX_CROSS_RESOURCE_ENTRIES = 2000;
export const PZN_CODE_SYSTEM = 'http://fhir.de/CodeSystem/ifa/pzn';
export const ATC_CODE_SYSTEM = 'http://fhir.de/CodeSystem/bfarm/atc';
export const LOINC_CODE_SYSTEM = 'http://loinc.org';
export const UCUM_CODE_SYSTEM = 'http://unitsofmeasure.org';

export interface CrossResourceConsistencyOptions {
  /** Escalate aut-idem PZN/ATC mismatches and LOINC method/convertible-unit discrepancies to errors. */
  strict?: boolean;
  /** Escalate PZN/ATC code mismatches to errors even when `strict` is false. */
  strictMedicationCodeMatch?: boolean;
  /** Cap on enclosed resources extracted from Bundle/Parameters (bounded by MAX_CROSS_RESOURCE_ENTRIES). */
  maxEntries?: number;
  /** Optional ISO-8601 reference timestamp; when set, clinical event dates strictly after it are flagged. */
  referenceNow?: string;
}

export interface CrossResourceConsistencySummary {
  resourcesAnalyzed: number;
  truncated: boolean;
  errorCount: number;
  warningCount: number;
  checksRun: { medicationTemporalOrder: number; medicationCodeConsistency: number; temporalConsistency: number; loincUnitAndMethodGroups: number };
}

export interface CrossResourceConsistencyResult { valid: boolean; issues: ValidationIssue[]; summary: CrossResourceConsistencySummary; }

interface IndexedResource { resource: FhirResource; basePath: string; fullUrl?: string; typeIdKey?: string; }

interface ResourceIndex {
  entries: IndexedResource[];
  truncated: boolean;
  byFullUrl: Map<string, IndexedResource>;
  byTypeId: Map<string, IndexedResource>;
  byIdentifier: Map<string, IndexedResource>;
  byType: Map<string, IndexedResource[]>;
}

interface ParsedFhirTemporal { precision: 'year' | 'month' | 'day' | 'instant'; year: string; month?: string; day?: string; epochMs?: number; }

const FHIR_DATE_RE = /^(\d{4})(?:-(\d{2})(?:-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?)?)?$/;

function emitIssue(
  issues: ValidationIssue[], code: string, path: string, resourceType: string,
  severity: ValidationSeverity, ruleId: string, customMessage: string, details: Record<string, unknown>,
): void {
  issues.push(createValidationIssue({ code, path, resourceType, severityOverride: severity, aspectOverride: 'custom_rule', ruleId, customMessage, details }));
}

function parseFhirTemporal(value: unknown): ParsedFhirTemporal | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const match = FHIR_DATE_RE.exec(trimmed);
  if (!match) return null;
  const [, year, month, day, hour, minute, second, tz] = match;
  if ((month && (Number(month) < 1 || Number(month) > 12)) || (day && (Number(day) < 1 || Number(day) > 31))) return null;
  if (!month) return { precision: 'year', year };
  if (!day) return { precision: 'month', year, month: `${year}-${month}` };
  const datePart = `${year}-${month}-${day}`;
  if (!hour || !minute) return { precision: 'day', year, month: `${year}-${month}`, day: datePart };
  const epochMs = Date.parse(tz ? trimmed : `${datePart}T${hour}:${minute}:${second ?? '00'}Z`);
  return Number.isFinite(epochMs) ? { precision: 'instant', year, month: `${year}-${month}`, day: datePart, epochMs } : null;
}

/** Precision-aware strict comparison: true iff `earlierRaw` is demonstrably later than `laterRaw`. */
function isStrictlyAfter(earlierRaw: unknown, laterRaw: unknown): boolean {
  const earlier = parseFhirTemporal(earlierRaw);
  const later = parseFhirTemporal(laterRaw);
  if (!earlier || !later) return false;
  if (earlier.precision === 'instant' && later.precision === 'instant') return (earlier.epochMs ?? 0) > (later.epochMs ?? 0);
  if (earlier.day && later.day) return earlier.day > later.day;
  if (earlier.month && later.month) return earlier.month > later.month;
  return earlier.year > later.year;
}

function buildResourceIndex(root: unknown, maxEntries: number): ResourceIndex {
  const entries: IndexedResource[] = [];
  const visited = new WeakSet<object>();
  let truncated = false;

  const registerLeaf = (resource: FhirResource, basePath: string, fullUrl?: string): void => {
    if (entries.length >= maxEntries) { truncated = true; return; }
    const typeIdKey = typeof resource.id === 'string' && resource.id.trim() ? `${resource.resourceType}/${resource.id.trim()}` : undefined;
    entries.push({ resource, basePath, fullUrl, typeIdKey });
  };
  const walkParameters = (params: readonly unknown[], prefix: string): void => {
    for (let i = 0; i < params.length; i++) {
      if (entries.length >= maxEntries) { truncated = true; break; }
      const param = params[i];
      if (!isRecord(param) || visited.has(param)) continue;
      visited.add(param);
      const paramPath = `${prefix}.parameter[${i}]`;
      if (isFhirResource(param.resource)) addResource(param.resource, `${paramPath}.resource`);
      if (Array.isArray(param.part)) walkParameters(param.part, paramPath);
    }
  };
  const addResource = (candidate: unknown, basePath: string, fullUrl?: string): void => {
    if (!isFhirResource(candidate) || visited.has(candidate)) return;
    if (entries.length >= maxEntries) { truncated = true; return; }
    visited.add(candidate);
    if (candidate.resourceType === 'Bundle' && Array.isArray(candidate.entry)) {
      for (let i = 0; i < candidate.entry.length; i++) {
        if (entries.length >= maxEntries) { truncated = true; break; }
        const entry = candidate.entry[i];
        if (!isRecord(entry) || !isFhirResource(entry.resource)) continue;
        const entryPath = `${basePath}.entry[${i}].resource`;
        const url = typeof entry.fullUrl === 'string' ? entry.fullUrl : undefined;
        if (entry.resource.resourceType === 'Bundle' || entry.resource.resourceType === 'Parameters') addResource(entry.resource, entryPath, url);
        else registerLeaf(entry.resource, entryPath, url);
      }
      return;
    }
    if (candidate.resourceType === 'Parameters' && Array.isArray(candidate.parameter)) { walkParameters(candidate.parameter, basePath); return; }
    registerLeaf(candidate, basePath, fullUrl);
  };

  if (isFhirResource(root)) addResource(root, root.resourceType);

  const byFullUrl = new Map<string, IndexedResource>();
  const byTypeId = new Map<string, IndexedResource>();
  const byIdentifier = new Map<string, IndexedResource>();
  const byType = new Map<string, IndexedResource[]>();
  for (const item of entries) {
    if (item.fullUrl && !byFullUrl.has(item.fullUrl)) byFullUrl.set(item.fullUrl, item);
    if (item.typeIdKey && !byTypeId.has(item.typeIdKey)) byTypeId.set(item.typeIdKey, item);
    const idList = Array.isArray(item.resource.identifier)
      ? item.resource.identifier : isRecord(item.resource.identifier) ? [item.resource.identifier] : [];
    for (const idObj of idList) {
      if (!isRecord(idObj) || typeof idObj.value !== 'string' || !idObj.value.trim()) continue;
      const key = `${item.resource.resourceType}|${typeof idObj.system === 'string' ? idObj.system.trim() : ''}|${idObj.value.trim()}`;
      if (!byIdentifier.has(key)) byIdentifier.set(key, item);
    }
    const list = byType.get(item.resource.resourceType) ?? [];
    list.push(item);
    byType.set(item.resource.resourceType, list);
  }
  return { entries, truncated, byFullUrl, byTypeId, byIdentifier, byType };
}

function resolveReference(refValue: unknown, source: FhirResource, index: ResourceIndex, expectedType?: string): IndexedResource | null {
  if (!isRecord(refValue)) return null;
  if (typeof refValue.reference === 'string' && refValue.reference.trim()) {
    const rawRef = refValue.reference.trim();
    if (rawRef.startsWith('#')) {
      const contained = Array.isArray(source.contained)
        ? source.contained.find((c): c is FhirResource => isFhirResource(c) && c.id === rawRef.slice(1)) : undefined;
      return contained && (!expectedType || contained.resourceType === expectedType)
        ? { resource: contained, basePath: `${source.resourceType}.contained` } : null;
    }
    const byUrl = index.byFullUrl.get(rawRef);
    if (byUrl && (!expectedType || byUrl.resource.resourceType === expectedType)) return byUrl;
    const normalized = normalizeFhirReferenceKey(rawRef);
    const byTypeId = normalized ? index.byTypeId.get(normalized) : undefined;
    if (byTypeId && (!expectedType || byTypeId.resource.resourceType === expectedType)) return byTypeId;
  }
  if (expectedType && isRecord(refValue.identifier) && typeof refValue.identifier.value === 'string') {
    const system = typeof refValue.identifier.system === 'string' ? refValue.identifier.system.trim() : '';
    return index.byIdentifier.get(`${expectedType}|${system}|${refValue.identifier.value.trim()}`) ?? null;
  }
  return null;
}

function resolveSubjectKey(resource: FhirResource, index: ResourceIndex): string {
  const ref = isRecord(resource.subject) ? resource.subject : isRecord(resource.patient) ? resource.patient : null;
  if (!ref) return '<bundle-subject>';
  const resolved = resolveReference(ref, resource, index);
  if (resolved?.typeIdKey) return resolved.typeIdKey;
  if (resolved?.fullUrl) return resolved.fullUrl;
  return typeof ref.reference === 'string' && ref.reference.trim()
    ? (normalizeFhirReferenceKey(ref.reference.trim()) ?? ref.reference.trim()) : '<bundle-subject>';
}

function extractCodes(container: unknown, systemUrl: string): string[] {
  if (!isRecord(container) || !Array.isArray(container.coding)) return [];
  return [...new Set(container.coding
    .filter((c): c is Record<string, unknown> => isRecord(c) && c.system === systemUrl && typeof c.code === 'string' && c.code.trim().length > 0)
    .map(c => (c.code as string).trim()))].sort();
}

function extractMedicationCodes(resource: FhirResource, index: ResourceIndex, systemUrl: string): string[] {
  const direct = extractCodes(resource.medicationCodeableConcept, systemUrl);
  if (direct.length > 0) return direct;
  const med = resolveReference(resource.medicationReference, resource, index, 'Medication');
  return med ? extractCodes(med.resource.code, systemUrl) : [];
}

function checkMedicationWorkflowConsistency(
  index: ResourceIndex,
  options: CrossResourceConsistencyOptions,
  issues: ValidationIssue[],
): { temporalChecks: number; codeChecks: number } {
  const strictMedCode = options.strict === true || options.strictMedicationCodeMatch === true;
  let temporalChecks = 0;
  let codeChecks = 0;

  for (const dispense of index.byType.get('MedicationDispense') ?? []) {
    const { whenPrepared, whenHandedOver } = dispense.resource;
    if (typeof whenPrepared === 'string' && typeof whenHandedOver === 'string') {
      temporalChecks++;
      if (isStrictlyAfter(whenPrepared, whenHandedOver)) {
        emitIssue(issues, 'cross-resource-temporal-order', `${dispense.basePath}.whenHandedOver`, 'MedicationDispense',
          'error', 'cross-resource:erp-temporal-order', 'MedicationDispense.whenHandedOver precedes MedicationDispense.whenPrepared',
          { whenPrepared, whenHandedOver });
      }
    }
    const rawLinks = Array.isArray(dispense.resource.authorizingPrescription) ? dispense.resource.authorizingPrescription : [];
    const explicitlyLinked = rawLinks.length > 0;
    const dispenseSubject = resolveSubjectKey(dispense.resource, index);
    const requests = explicitlyLinked
      ? rawLinks.map(ref => resolveReference(ref, dispense.resource, index, 'MedicationRequest')).filter((r): r is IndexedResource => r !== null)
      : (index.byType.get('MedicationRequest') ?? []).filter((req) => {
        const s = resolveSubjectKey(req.resource, index);
        return s === dispenseSubject || s === '<bundle-subject>' || dispenseSubject === '<bundle-subject>';
      });

    for (const request of requests) {
      const authoredOn = request.resource.authoredOn;
      if (typeof authoredOn === 'string') {
        for (const [field, val] of [['whenPrepared', whenPrepared], ['whenHandedOver', whenHandedOver]] as const) {
          if (typeof val !== 'string') continue;
          temporalChecks++;
          if (isStrictlyAfter(authoredOn, val)) {
            emitIssue(issues, 'cross-resource-temporal-order', `${dispense.basePath}.${field}`, 'MedicationDispense',
              'error', 'cross-resource:erp-temporal-order', `MedicationDispense.${field} precedes linked MedicationRequest.authoredOn`,
              { authoredOn, [field]: val, requestPath: request.basePath });
          }
        }
      }
      if (!explicitlyLinked && requests.length !== 1) continue;
      for (const [label, systemUrl] of [['PZN', PZN_CODE_SYSTEM], ['ATC', ATC_CODE_SYSTEM]] as const) {
        const reqCodes = extractMedicationCodes(request.resource, index, systemUrl);
        const dispCodes = extractMedicationCodes(dispense.resource, index, systemUrl);
        if (reqCodes.length === 0 || dispCodes.length === 0) continue;
        codeChecks++;
        if (!reqCodes.some(code => dispCodes.includes(code))) {
          emitIssue(issues, 'cross-resource-medication-code-mismatch', `${dispense.basePath}.medicationCodeableConcept`,
            'MedicationDispense', strictMedCode ? 'error' : 'warning', `cross-resource:erp-medication-${label.toLowerCase()}-consistency`,
            `${label} code on MedicationDispense (${dispCodes.join(', ')}) differs from linked MedicationRequest (${reqCodes.join(', ')})`,
            { system: systemUrl, codeSystemLabel: label, requestedCodes: reqCodes, dispensedCodes: dispCodes, requestPath: request.basePath, strict: strictMedCode });
        }
      }
    }
  }
  return { temporalChecks, codeChecks };
}

function collectReferencedImmunizations(entry: IndexedResource, index: ResourceIndex): IndexedResource[] {
  const seen = new Set<IndexedResource>();
  const addRef = (refValue: unknown) => {
    const resolved = resolveReference(refValue, entry.resource, index, 'Immunization');
    if (resolved) seen.add(resolved);
  };
  for (const field of ['partOf', 'focus', 'derivedFrom', 'basedOn', 'request'] as const) {
    if (Array.isArray(entry.resource[field])) (entry.resource[field] as unknown[]).forEach(addRef);
  }
  if (Array.isArray(entry.resource.extension)) {
    for (const ext of entry.resource.extension) if (isRecord(ext) && isRecord(ext.valueReference)) addRef(ext.valueReference);
  }
  return [...seen];
}

function extractPrimaryClinicalEvents(entry: IndexedResource): Array<{ field: string; value: string }> {
  const r = entry.resource;
  const events: Array<{ field: string; value: string }> = [];
  const add = (field: string, val: unknown) => { if (typeof val === 'string' && val.trim()) events.push({ field, value: val }); };
  if (r.resourceType === 'Immunization') add('occurrenceDateTime', r.occurrenceDateTime);
  else if (r.resourceType === 'Specimen') {
    if (isRecord(r.collection)) {
      add('collection.collectedDateTime', r.collection.collectedDateTime);
      if (isRecord(r.collection.collectedPeriod)) add('collection.collectedPeriod.start', r.collection.collectedPeriod.start);
    }
    add('receivedTime', r.receivedTime);
  } else if (r.resourceType === 'Observation') {
    add('effectiveDateTime', r.effectiveDateTime);
    if (isRecord(r.effectivePeriod)) add('effectivePeriod.start', r.effectivePeriod.start);
    add('issued', r.issued);
  } else if (r.resourceType === 'MedicationRequest') add('authoredOn', r.authoredOn);
  else if (r.resourceType === 'MedicationDispense') { add('whenPrepared', r.whenPrepared); add('whenHandedOver', r.whenHandedOver); }
  return events;
}

function checkTemporalConsistency(index: ResourceIndex, options: CrossResourceConsistencyOptions, issues: ValidationIssue[]): number {
  let checks = 0;
  const singlePatient = (index.byType.get('Patient') ?? []).length === 1 ? index.byType.get('Patient')![0] : null;
  const checkOrder = (a: unknown, b: unknown, path: string, type: string, ruleId: string, msg: string, details: Record<string, unknown>) => {
    if (typeof a !== 'string' || typeof b !== 'string') return;
    checks++;
    if (isStrictlyAfter(a, b)) emitIssue(issues, 'cross-resource-temporal-inconsistency', path, type, 'error', ruleId, msg, details);
  };

  for (const entry of index.entries) {
    const res = entry.resource;
    if (res.resourceType === 'Specimen') {
      const col = isRecord(res.collection) ? res.collection : undefined;
      checkOrder(col?.collectedDateTime, res.receivedTime, `${entry.basePath}.receivedTime`, 'Specimen',
        'cross-resource:specimen-temporal-order', 'Specimen.collection.collectedDateTime occurs after Specimen.receivedTime',
        { collectedDateTime: col?.collectedDateTime, receivedTime: res.receivedTime });
      if (col && isRecord(col.collectedPeriod)) {
        checkOrder(col.collectedPeriod.start, col.collectedPeriod.end, `${entry.basePath}.collection.collectedPeriod`, 'Specimen',
          'cross-resource:specimen-period-order', 'Specimen.collection.collectedPeriod.start occurs after end',
          { start: col.collectedPeriod.start, end: col.collectedPeriod.end });
      }
      for (const imm of collectReferencedImmunizations(entry, index)) {
        checkOrder(imm.resource.occurrenceDateTime, col?.collectedDateTime, `${entry.basePath}.collection.collectedDateTime`, 'Specimen',
          'cross-resource:immunization-specimen-order', 'Follow-up Specimen.collection.collectedDateTime precedes referenced Immunization.occurrenceDateTime',
          { collectedDateTime: col?.collectedDateTime, immunizationDate: imm.resource.occurrenceDateTime, immunizationPath: imm.basePath });
      }
    } else if (res.resourceType === 'Observation') {
      if (isRecord(res.effectivePeriod)) {
        checkOrder(res.effectivePeriod.start, res.effectivePeriod.end, `${entry.basePath}.effectivePeriod`, 'Observation',
          'cross-resource:observation-period-order', 'Observation.effectivePeriod.start occurs after Observation.effectivePeriod.end',
          { start: res.effectivePeriod.start, end: res.effectivePeriod.end });
      }
      checkOrder(res.effectiveDateTime, res.issued, `${entry.basePath}.issued`, 'Observation',
        'cross-resource:observation-issued-order', 'Observation.issued precedes Observation.effectiveDateTime',
        { effectiveDateTime: res.effectiveDateTime, issued: res.issued });
      for (const imm of collectReferencedImmunizations(entry, index)) {
        checkOrder(imm.resource.occurrenceDateTime, res.effectiveDateTime, `${entry.basePath}.effectiveDateTime`, 'Observation',
          'cross-resource:immunization-observation-order', 'Follow-up Observation.effectiveDateTime precedes referenced Immunization.occurrenceDateTime',
          { effectiveDateTime: res.effectiveDateTime, immunizationDate: imm.resource.occurrenceDateTime, immunizationPath: imm.basePath });
      }
      const spec = resolveReference(res.specimen, res, index, 'Specimen');
      const specCollected = spec && isRecord(spec.resource.collection) ? spec.resource.collection.collectedDateTime : undefined;
      checkOrder(specCollected, res.issued, `${entry.basePath}.issued`, 'Observation',
        'cross-resource:specimen-observation-issued-order', 'Observation.issued precedes referenced Specimen.collection.collectedDateTime',
        { specimenCollected: specCollected, issued: res.issued, specimenPath: spec?.basePath });
    }

    if (res.resourceType !== 'Patient') {
      const ref = isRecord(res.subject) ? res.subject : isRecord(res.patient) ? res.patient : null;
      const hasExplicitTarget = Boolean(ref && (
        (typeof ref.reference === 'string' && ref.reference.trim().length > 0)
        || (isRecord(ref.identifier) && typeof ref.identifier.value === 'string' && ref.identifier.value.trim().length > 0)
      ));
      const patient = ref
        ? (resolveReference(ref, res, index, 'Patient') ?? (hasExplicitTarget ? null : singlePatient))
        : singlePatient;
      const birthDate = patient && typeof patient.resource.birthDate === 'string' ? patient.resource.birthDate : undefined;
      for (const evt of extractPrimaryClinicalEvents(entry)) {
        checkOrder(birthDate, evt.value, `${entry.basePath}.${evt.field}`, res.resourceType,
          'cross-resource:pre-birth-clinical-event', `${res.resourceType}.${evt.field} precedes Patient.birthDate`,
          { birthDate, clinicalEventDate: evt.value, patientPath: patient?.basePath });
        if (options.referenceNow) {
          checkOrder(evt.value, options.referenceNow, `${entry.basePath}.${evt.field}`, res.resourceType,
            'cross-resource:future-clinical-event', `${res.resourceType}.${evt.field} occurs after reference timestamp`,
            { clinicalEventDate: evt.value, referenceNow: options.referenceNow });
        }
      }
    }
  }
  return checks;
}

function checkLoincObservationConsistency(index: ResourceIndex, options: CrossResourceConsistencyOptions, issues: ValidationIssue[]): number {
  const groups = new Map<string, { subject: string; loincCode: string; items: IndexedResource[] }>();
  for (const obs of index.byType.get('Observation') ?? []) {
    const subject = resolveSubjectKey(obs.resource, index);
    for (const loincCode of extractCodes(obs.resource.code, LOINC_CODE_SYSTEM)) {
      const key = `${subject}|${loincCode}`;
      const bucket = groups.get(key) ?? { subject, loincCode, items: [] };
      bucket.items.push(obs);
      groups.set(key, bucket);
    }
  }

  let groupsChecked = 0;
  for (const group of groups.values()) {
    if (group.items.length < 2) continue;
    groupsChecked++;
    const unitSet = new Set<string>();
    const unitPaths: string[] = [];
    const methodSet = new Set<string>();
    const methodPaths: string[] = [];
    for (const item of group.items) {
      if (isRecord(item.resource.valueQuantity)) {
        const { system, code, unit } = item.resource.valueQuantity;
        if (!system || (typeof system === 'string' && system.trim() === UCUM_CODE_SYSTEM)) {
          const resolvedUnit = typeof code === 'string' && code.trim() ? code.trim() : typeof unit === 'string' && unit.trim() ? unit.trim() : null;
          if (resolvedUnit) { unitSet.add(resolvedUnit); unitPaths.push(item.basePath); }
        }
      }
      if (isRecord(item.resource.method) && Array.isArray(item.resource.method.coding)) {
        const keys = item.resource.method.coding
          .filter((c): c is Record<string, unknown> => isRecord(c) && typeof c.code === 'string' && c.code.trim().length > 0)
          .map(c => `${typeof c.system === 'string' ? c.system.trim() : ''}|${(c.code as string).trim()}`)
          .sort();
        if (keys.length > 0) { methodSet.add([...new Set(keys)].join(',')); methodPaths.push(item.basePath); }
      }
    }

    if (unitSet.size > 1) {
      const units = [...unitSet].sort();
      const compatible = units.slice(1).every(u => convertUcumValue(1, units[0], u) !== null);
      if (!compatible || options.strict === true) {
        emitIssue(issues, 'cross-resource-unit-inconsistency', `${unitPaths[0]}.valueQuantity.code`, 'Observation',
          compatible ? 'warning' : 'error', 'cross-resource:loinc-ucum-unit-consistency',
          `Observations for LOINC '${group.loincCode}' mix ${compatible ? 'different' : 'incompatible'} UCUM units (${units.join(', ')})`,
          { loincCode: group.loincCode, subject: group.subject, units, compatible, observationPaths: unitPaths });
      }
    }
    if (methodSet.size > 1) {
      const methods = [...methodSet].sort();
      emitIssue(issues, 'cross-resource-method-inconsistency', `${methodPaths[0]}.method.coding`, 'Observation',
        options.strict === true ? 'error' : 'warning', 'cross-resource:loinc-method-consistency',
        `Observations for LOINC '${group.loincCode}' report conflicting methods (${methods.join(' vs ')})`,
        { loincCode: group.loincCode, subject: group.subject, methods, observationPaths: methodPaths });
    }
  }
  return groupsChecked;
}

/** Validate cross-resource ERP, Immunization/Specimen temporal, and LOINC/UCUM consistency. */
export function validateCrossResourceConsistency(
  resource: unknown,
  options: CrossResourceConsistencyOptions = {},
): CrossResourceConsistencyResult {
  const maxEntries = Math.max(1, Math.min(options.maxEntries ?? MAX_CROSS_RESOURCE_ENTRIES, MAX_CROSS_RESOURCE_ENTRIES));
  const index = buildResourceIndex(resource, maxEntries);
  const issues: ValidationIssue[] = [];
  const { temporalChecks, codeChecks } = checkMedicationWorkflowConsistency(index, options, issues);
  const temporalConsistencyChecks = checkTemporalConsistency(index, options, issues);
  const loincGroups = checkLoincObservationConsistency(index, options, issues);

  let errorCount = 0;
  let warningCount = 0;
  for (const issue of issues) {
    if (isErrorValidationSeverity(issue.severity)) errorCount++;
    else if (issue.severity === 'warning') warningCount++;
  }
  return {
    valid: errorCount === 0,
    issues,
    summary: {
      resourcesAnalyzed: index.entries.length,
      truncated: index.truncated,
      errorCount,
      warningCount,
      checksRun: { medicationTemporalOrder: temporalChecks, medicationCodeConsistency: codeChecks, temporalConsistency: temporalConsistencyChecks, loincUnitAndMethodGroups: loincGroups },
    },
  };
}
