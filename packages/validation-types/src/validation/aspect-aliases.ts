import type { ValidationAspect } from './enums.js';

export const CANONICAL_CUSTOM_RULE_ASPECT = 'custom_rule' as const;

const ASPECT_ALIASES: Record<string, ValidationAspect> = {
  structural: 'structural',
  profile: 'profile',
  terminology: 'terminology',
  reference: 'reference',
  invariant: 'invariant',
  custom_rule: 'custom_rule',
  metadata: 'metadata',
  anomaly: 'anomaly',
};

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toAspectLookupKey(aspect: string): string {
  return aspect.toLowerCase().replace(/[-\s]/g, '');
}

const UNSAFE_ASPECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function normalizeValidationAspect(aspect: string): ValidationAspect | string {
  const key = toAspectLookupKey(aspect);
  return Object.hasOwn(ASPECT_ALIASES, key) ? ASPECT_ALIASES[key] : aspect;
}

export function normalizeValidationAspects<T>(aspects: T): T {
  if (!isObjectRecord(aspects)) {
    return aspects;
  }

  const normalized: Record<string, unknown> = { ...aspects };
  for (const [key, value] of Object.entries(aspects)) {
    if (UNSAFE_ASPECT_KEYS.has(key)) continue;
    const normalizedKey = normalizeValidationAspect(key);
    if (normalizedKey === key || UNSAFE_ASPECT_KEYS.has(normalizedKey)) continue;

    if (!Object.hasOwn(normalized, normalizedKey) || normalized[normalizedKey] === undefined) {
      normalized[normalizedKey] = value;
    }
    delete normalized[key];
  }

  // Legacy 'schema' structural engine (@asymmetrik/fhir-json-schema-validator)
  // has been retired; map persisted 'schema' selections to 'records'.
  const structural = normalized.structural;
  if (isObjectRecord(structural) && structural.engine === 'schema') {
    normalized.structural = { ...structural, engine: 'records' };
  }

  return normalized as T;
}

export function normalizeValidationSettings<T>(settings: T): T {
  if (!isObjectRecord(settings)) {
    return settings;
  }

  const typedSettings = settings as Record<string, unknown> & {
    aspects?: unknown;
    fhirVersion?: unknown;
    resourceTypes?: unknown;
  };
  const resourceTypes = isObjectRecord(typedSettings.resourceTypes)
    ? typedSettings.resourceTypes
    : undefined;
  const topLevelFhirVersion = normalizeFhirVersion(typedSettings.fhirVersion);
  const legacyFhirVersion = normalizeFhirVersion(resourceTypes?.fhirVersion);
  const effectiveFhirVersion = topLevelFhirVersion ?? legacyFhirVersion;
  return {
    ...typedSettings,
    aspects: normalizeValidationAspects(typedSettings.aspects),
    ...(effectiveFhirVersion ? { fhirVersion: effectiveFhirVersion } : {}),
    ...(resourceTypes ? {
      resourceTypes: {
        ...resourceTypes,
        ...(effectiveFhirVersion ? { fhirVersion: effectiveFhirVersion } : {}),
      },
    } : {}),
  } as T;
}

function normalizeFhirVersion(value: unknown): 'R4' | 'R5' | 'R6' | undefined {
  return value === 'R4' || value === 'R5' || value === 'R6' ? value : undefined;
}
