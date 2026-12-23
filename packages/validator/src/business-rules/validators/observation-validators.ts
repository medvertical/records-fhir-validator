import type { ValidationIssue, ValidationSeverity } from '@records-fhir/validation-types';
import { differenceInDays, differenceInYears, isBefore, isValid, parseISO } from 'date-fns';
import { createValidationIssue } from '../../issues/index.js';

export type UnknownRecord = Record<string, unknown>;

export interface BusinessRuleIssueInput {
  code: string;
  path: string;
  resourceType: string;
  ruleId: string;
  severity?: ValidationSeverity;
  messageParams?: Record<string, unknown>;
  details?: Record<string, unknown>;
  customMessage?: string;
}

export function asRecord(value: unknown): UnknownRecord | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as UnknownRecord
    : null;
}

export function getResourceType(
  resource: UnknownRecord,
  fallback: string,
): string {
  return typeof resource.resourceType === 'string' && resource.resourceType.length > 0
    ? resource.resourceType
    : fallback;
}

export function getPresentProperty(
  record: UnknownRecord,
  property: string,
): unknown | undefined {
  const value = record[property];
  return value !== undefined && value !== null && value !== '' ? value : undefined;
}

export function parseFhirDateTime(value: unknown): Date | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  const parsed = parseISO(value);
  return isValid(parsed) ? parsed : null;
}

export function displayValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'symbol') return value.description ?? 'symbol';
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return '[unserializable value]';
  }
}

export function createBusinessRuleIssue(
  input: BusinessRuleIssueInput,
): ValidationIssue {
  return createValidationIssue({
    code: input.code,
    path: input.path,
    resourceType: input.resourceType,
    ruleId: input.ruleId,
    severityOverride: input.severity,
    customMessage: input.customMessage,
    messageParams: input.messageParams,
    details: {
      businessRule: input.ruleId,
      ...input.details,
    },
  });
}

const RULE_ID = 'patient-age-validation';

export async function validatePatientAge(
  input: unknown,
  fallbackResourceType: string,
): Promise<ValidationIssue[]> {
  const resource = asRecord(input);
  if (!resource) return [];

  const birthDateValue = getPresentProperty(resource, 'birthDate');
  if (birthDateValue === undefined) return [];

  const resourceType = getResourceType(resource, fallbackResourceType);
  const birthDate = parseFhirDateTime(birthDateValue);
  if (!birthDate) {
    return [createBusinessRuleIssue({
      code: 'invalid-birth-date',
      path: 'birthDate',
      resourceType,
      ruleId: RULE_ID,
      severity: 'error',
      details: { valueType: typeof birthDateValue },
    })];
  }

  const now = new Date();
  const ageInYears = differenceInYears(now, birthDate);
  if (birthDate.getTime() > now.getTime()) {
    return [createBusinessRuleIssue({
      code: 'future-birth-date',
      path: 'birthDate',
      resourceType,
      ruleId: RULE_ID,
      severity: 'error',
      details: { ageInYears },
    })];
  }
  if (ageInYears > 150) {
    return [createBusinessRuleIssue({
      code: 'unreasonable-age',
      path: 'birthDate',
      resourceType,
      ruleId: RULE_ID,
      severity: 'warning',
      messageParams: { age: ageInYears },
      details: { ageInYears },
    })];
  }
  return [];
}

const ONSET_DATE_RULE = 'condition-onset-date-validation';

export async function validateConditionOnsetDate(
  input: unknown,
  fallbackResourceType: string,
): Promise<ValidationIssue[]> {
  const resource = asRecord(input);
  if (!resource) return [];

  const candidate = getOnsetDateCandidate(resource);
  if (!candidate) return [];

  const resourceType = getResourceType(resource, fallbackResourceType);
  const onsetDateTime = parseFhirDateTime(candidate.value);
  if (!onsetDateTime) {
    return [createBusinessRuleIssue({
      code: 'invalid-onset-date',
      path: candidate.path,
      resourceType,
      ruleId: ONSET_DATE_RULE,
      severity: 'error',
      details: { valueType: typeof candidate.value },
    })];
  }

  const daysDiff = differenceInDays(new Date(), onsetDateTime);
  return daysDiff < -1
    ? [createBusinessRuleIssue({
      code: 'future-onset-date',
      path: candidate.path,
      resourceType,
      ruleId: ONSET_DATE_RULE,
      severity: 'warning',
      details: { daysInFuture: Math.abs(daysDiff) },
    })]
    : [];
}

export async function validateConditionStatusDateConsistency(
  _resource: unknown,
  _resourceType: string,
): Promise<ValidationIssue[]> {
  return [];
}

function getOnsetDateCandidate(
  resource: UnknownRecord,
): { value: unknown; path: string } | null {
  const dateTime = getPresentProperty(resource, 'onsetDateTime');
  if (dateTime !== undefined) return { value: dateTime, path: 'onsetDateTime' };

  const period = asRecord(resource.onsetPeriod);
  const start = period ? getPresentProperty(period, 'start') : undefined;
  return start !== undefined ? { value: start, path: 'onsetPeriod.start' } : null;
}

const VALUE_RANGE_RULE = 'observation-value-range-validation';
const EFFECTIVE_DATE_RULE = 'observation-effective-date-validation';
const STATUS_VALUE_RULE = 'observation-status-value-consistency';
const VALUE_PROPERTIES = [
  'valueQuantity',
  'valueCodeableConcept',
  'valueString',
  'valueBoolean',
  'valueInteger',
  'valueRange',
  'valueRatio',
  'valueSampledData',
  'valueTime',
  'valueDateTime',
  'valuePeriod',
] as const;

export async function validateObservationValueRange(
  input: unknown,
  fallbackResourceType: string,
): Promise<ValidationIssue[]> {
  const resource = asRecord(input);
  const quantity = resource ? asRecord(resource.valueQuantity) : null;
  if (!resource || !quantity) return [];

  const value = quantity.value;
  if (typeof value !== 'number' || !Number.isFinite(value)) return [];

  const unit = typeof quantity.unit === 'string'
    ? quantity.unit
    : typeof quantity.code === 'string' ? quantity.code : undefined;
  const code = getFirstCodingCode(resource.code);
  const resourceType = getResourceType(resource, fallbackResourceType);
  const range = getExpectedRange(code, unit);

  if (range && (value < range.min || value > range.max)) {
    return [createRangeIssue({
      value,
      unit,
      code,
      resourceType,
      min: range.min,
      max: range.max,
      label: range.label,
    })];
  }
  if (!range && value < 0 && !isWeightUnit(unit)) {
    return [createBusinessRuleIssue({
      code: 'negative-value',
      path: 'valueQuantity.value',
      resourceType,
      ruleId: VALUE_RANGE_RULE,
      severity: 'warning',
      details: { unit, code },
    })];
  }
  return [];
}

export async function validateObservationEffectiveDate(
  input: unknown,
  fallbackResourceType: string,
): Promise<ValidationIssue[]> {
  const resource = asRecord(input);
  if (!resource) return [];

  const candidate = getEffectiveDateCandidate(resource);
  if (!candidate) return [];

  const resourceType = getResourceType(resource, fallbackResourceType);
  const effectiveDateTime = parseFhirDateTime(candidate.value);
  if (!effectiveDateTime) {
    return [createBusinessRuleIssue({
      code: 'invalid-effective-date',
      path: candidate.path,
      resourceType,
      ruleId: EFFECTIVE_DATE_RULE,
      severity: 'error',
      details: { valueType: typeof candidate.value },
    })];
  }

  const daysDiff = differenceInDays(new Date(), effectiveDateTime);
  return daysDiff < -1
    ? [createBusinessRuleIssue({
      code: 'future-effective-date',
      path: candidate.path,
      resourceType,
      ruleId: EFFECTIVE_DATE_RULE,
      severity: 'warning',
      details: { daysInFuture: Math.abs(daysDiff) },
    })]
    : [];
}

export async function validateObservationStatusValueConsistency(
  input: unknown,
  fallbackResourceType: string,
): Promise<ValidationIssue[]> {
  const resource = asRecord(input);
  if (!resource || resource.status !== 'final' || hasObservationValue(resource)) {
    return [];
  }

  return [createBusinessRuleIssue({
    code: 'final-status-no-value',
    path: 'status',
    resourceType: getResourceType(resource, fallbackResourceType),
    ruleId: STATUS_VALUE_RULE,
    severity: 'warning',
    details: { actualValue: resource.status },
  })];
}

function getEffectiveDateCandidate(
  resource: UnknownRecord,
): { value: unknown; path: string } | null {
  const dateTime = getPresentProperty(resource, 'effectiveDateTime');
  if (dateTime !== undefined) return { value: dateTime, path: 'effectiveDateTime' };

  const period = asRecord(resource.effectivePeriod);
  const start = period ? getPresentProperty(period, 'start') : undefined;
  return start !== undefined ? { value: start, path: 'effectivePeriod.start' } : null;
}

function getFirstCodingCode(value: unknown): string | undefined {
  const codeableConcept = asRecord(value);
  if (!codeableConcept || !Array.isArray(codeableConcept.coding)) return undefined;
  for (const candidate of codeableConcept.coding) {
    const coding = asRecord(candidate);
    if (coding && typeof coding.code === 'string' && coding.code.length > 0) {
      return coding.code;
    }
  }
  return undefined;
}

function getExpectedRange(
  code: string | undefined,
  unit: string | undefined,
): { min: number; max: number; label: string } | null {
  if (code === '85354-9' && unit === 'mm[Hg]') {
    return { min: 50, max: 300, label: 'blood pressure' };
  }
  if (code === '8867-4' && unit === '/min') {
    return { min: 30, max: 300, label: 'heart rate' };
  }
  if (unit === 'Cel' || unit === 'degC') {
    return { min: 25, max: 45, label: 'temperature' };
  }
  return null;
}

function createRangeIssue(input: {
  value: number;
  unit?: string;
  code?: string;
  resourceType: string;
  min: number;
  max: number;
  label: string;
}): ValidationIssue {
  const unitSuffix = input.unit ? ` ${input.unit}` : '';
  return createBusinessRuleIssue({
    code: 'value-out-of-range',
    path: 'valueQuantity.value',
    resourceType: input.resourceType,
    ruleId: VALUE_RANGE_RULE,
    severity: 'warning',
    customMessage:
      `${input.label} value is outside the expected range `
      + `(${input.min}-${input.max}${unitSuffix})`,
    messageParams: { min: input.min, max: input.max },
    details: {
      unit: input.unit,
      expectedRange: `${input.min}-${input.max}${unitSuffix}`,
      code: input.code,
    },
  });
}

function isWeightUnit(unit: string | undefined): boolean {
  return unit === 'kg' || unit === 'g' || unit === 'mg';
}

function hasObservationValue(observation: UnknownRecord): boolean {
  if (hasValueX(observation) || asRecord(observation.dataAbsentReason)) return true;
  if (!Array.isArray(observation.component)) return false;
  return observation.component.some(candidate => {
    const component = asRecord(candidate);
    return component !== null
      && (hasValueX(component) || asRecord(component.dataAbsentReason) !== null);
  });
}

function hasValueX(element: UnknownRecord): boolean {
  return VALUE_PROPERTIES.some(property =>
    element[property] !== undefined && element[property] !== null
  );
}

const PERIOD_RULE = 'encounter-period-validation';
const STATUS_PERIOD_RULE = 'encounter-status-period-consistency';

export async function validateEncounterPeriod(
  input: unknown,
  fallbackResourceType: string,
): Promise<ValidationIssue[]> {
  const resource = asRecord(input);
  const period = resource ? asRecord(resource.period) : null;
  if (!resource || !period) return [];

  const resourceType = getResourceType(resource, fallbackResourceType);
  const startValue = getPresentProperty(period, 'start');
  const endValue = getPresentProperty(period, 'end');
  const startDate = startValue === undefined ? null : parseFhirDateTime(startValue);
  const endDate = endValue === undefined ? null : parseFhirDateTime(endValue);
  const issues: ValidationIssue[] = [];

  if (startValue !== undefined && !startDate) {
    issues.push(createInvalidPeriodIssue(
      'start',
      startValue,
      resourceType,
    ));
  }
  if (endValue !== undefined && !endDate) {
    issues.push(createInvalidPeriodIssue(
      'end',
      endValue,
      resourceType,
    ));
  }
  if (startDate && endDate && isBefore(endDate, startDate)) {
    issues.push(createBusinessRuleIssue({
      code: 'end-before-start',
      path: 'period',
      resourceType,
      ruleId: PERIOD_RULE,
      severity: 'error',
    }));
  }
  return issues;
}

export async function validateEncounterStatusPeriodConsistency(
  input: unknown,
  fallbackResourceType: string,
): Promise<ValidationIssue[]> {
  const resource = asRecord(input);
  if (!resource || resource.status !== 'finished') return [];

  const period = asRecord(resource.period);
  if (period && getPresentProperty(period, 'end') !== undefined) return [];

  return [createBusinessRuleIssue({
    code: 'finished-status-no-end',
    path: 'status',
    resourceType: getResourceType(resource, fallbackResourceType),
    ruleId: STATUS_PERIOD_RULE,
    severity: 'warning',
    details: { actualValue: resource.status },
  })];
}

function createInvalidPeriodIssue(
  part: 'start' | 'end',
  value: unknown,
  resourceType: string,
): ValidationIssue {
  return createBusinessRuleIssue({
    code: `invalid-period-${part}`,
    path: `period.${part}`,
    resourceType,
    ruleId: PERIOD_RULE,
    severity: 'error',
    details: { valueType: typeof value },
  });
}
