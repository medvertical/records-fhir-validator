/**
 * Engine Validation Settings Utility Functions
 */

import type { EngineValidationSettings } from './settings.js';
import type { FHIRVersion } from './enums.js';
import { PERFORMANCE_LIMITS } from './settings.js';

export {
  COMMON_FHIR_RESOURCE_TYPES,
  CONFORMANCE_RESOURCE_TYPES,
  R4_ALL_RESOURCE_TYPES,
  R5_ALL_RESOURCE_TYPES,
  R4_DEFAULT_INCLUDED_RESOURCE_TYPES,
  R5_DEFAULT_INCLUDED_RESOURCE_TYPES,
  VALIDATION_ASPECTS,
  VALIDATION_ASPECT_LABELS,
  VALIDATION_ASPECT_DESCRIPTIONS,
  type CommonFhirResourceType
} from './settings-types.js';

export {
  VALIDATION_CONFIGS,
  DEFAULT_TERMINOLOGY_SERVERS,
  DEFAULT_CIRCUIT_BREAKER_CONFIG,
  DEFAULT_CACHE_CONFIG,
  DEFAULT_ENGINE_VALIDATION_SETTINGS_R4,
  DEFAULT_ENGINE_VALIDATION_SETTINGS_R5,
  DEFAULT_VALIDATION_SETTINGS_R4,
  DEFAULT_VALIDATION_SETTINGS_R5,
  DEFAULT_ADVANCED_TERMINOLOGY,
  createEhds2026ValidationSettings,
  createMii2026ValidationSettings,
  HL7_EU_EHDS_2026_PACKAGE_SET,
  HL7_EU_EHDS_2026_PACKAGE_VERSIONS,
  MII_2026_PACKAGE_SET,
  MII_2026_PACKAGE_VERSIONS,
  type FhirPackagePin,
  type Mii2026ValidationSettingsOverrides,
  type MiiTerminologyMode
} from './settings-defaults.js';

import {
  DEFAULT_ENGINE_VALIDATION_SETTINGS_R4,
  DEFAULT_ENGINE_VALIDATION_SETTINGS_R5
} from './settings-defaults.js';

export {
  CANONICAL_CUSTOM_RULE_ASPECT,
  normalizeValidationAspect,
  normalizeValidationAspects,
  normalizeValidationSettings
} from './aspect-aliases.js';

export {
  validatePerformanceSettings,
  validateResourceTypeSettings,
  validateResourceTypeSettingsForVersion,
  validateValidationSettings
} from './settings-validators.js';

export {
  getAllResourceTypesForVersion,
  getDefaultIncludedTypesForVersion,
  isResourceTypeAvailableInVersion,
  getUnavailableResourceTypes,
  getR5SpecificResourceTypes,
  migrateResourceTypesForVersion,
  getEffectiveResourceTypes,
  shouldValidateResourceType
} from './settings-transformers.js';

export function getDefaultPerformanceSettings(): EngineValidationSettings['performance'] {
  return {
    maxConcurrent: PERFORMANCE_LIMITS.maxConcurrent.default,
    batchSize: PERFORMANCE_LIMITS.batchSize.default,
  };
}

export {
  getEnabledAspects,
  isAspectEnabled,
  getAspectSeverity
} from './settings-aspect-helpers.js';

export function getDefaultResourceTypeSettings(): EngineValidationSettings['resourceTypes'] {
  return {
    enabled: true,
    includedTypes: [],
    excludedTypes: []
  };
}

export function getDefaultEngineValidationSettingsForVersion(version: FHIRVersion): EngineValidationSettings {
  const defaults = version === 'R4' ? DEFAULT_ENGINE_VALIDATION_SETTINGS_R4 : DEFAULT_ENGINE_VALIDATION_SETTINGS_R5;
  return defaults.fhirVersion === version ? defaults : { ...defaults, fhirVersion: version };
}

export function getDefaultEngineValidationSettings(): EngineValidationSettings {
  return DEFAULT_ENGINE_VALIDATION_SETTINGS_R4;
}

export function createDefaultEngineValidationSettings(version: FHIRVersion): EngineValidationSettings {
  const defaults = getDefaultEngineValidationSettingsForVersion(version);
  return structuredClone(defaults);
}

/** @deprecated Use getDefaultEngineValidationSettingsForVersion. */
export const getDefaultValidationSettingsForVersion = getDefaultEngineValidationSettingsForVersion;
/** @deprecated Use getDefaultEngineValidationSettings. */
export const getDefaultValidationSettings = getDefaultEngineValidationSettings;
/** @deprecated Use createDefaultEngineValidationSettings. */
export const createDefaultValidationSettings = createDefaultEngineValidationSettings;

export function resetToDefaultSettings(version: FHIRVersion): EngineValidationSettings {
  return createDefaultEngineValidationSettings(version);
}

export function isDefaultSettings(settings: EngineValidationSettings, version: FHIRVersion): boolean {
  const defaults = getDefaultEngineValidationSettingsForVersion(version);
  return JSON.stringify(settings) === JSON.stringify(defaults);
}
