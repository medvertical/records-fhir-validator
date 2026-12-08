/**
 * Engine Validation Settings Defaults
 *
 * Default configurations and neutral FHIR core package constants for engine settings.
 */

export type { FhirPackagePin } from './defaults/ig-packages.js';
export {
  FHIR_CORE_PACKAGE_VERSIONS,
  FHIR_CORE_PACKAGE_SET,
  FHIR_CORE_EXTENSION_PACKAGE_VERSIONS,
  FHIR_CORE_EXTENSION_PACKAGE_SET,
  FHIR_CORE_TERMINOLOGY_PACKAGE_VERSIONS,
  FHIR_CORE_TERMINOLOGY_PACKAGE_SET,
} from './defaults/ig-packages.js';

export {
  DEFAULT_TERMINOLOGY_SERVERS,
  DEFAULT_CIRCUIT_BREAKER_CONFIG,
  DEFAULT_CACHE_CONFIG,
  DEFAULT_ADVANCED_TERMINOLOGY,
} from './defaults/terminology-defaults.js';

export {
  VALIDATION_CONFIGS,
  DEFAULT_ENGINE_VALIDATION_SETTINGS_R4,
  DEFAULT_ENGINE_VALIDATION_SETTINGS_R5,
} from './defaults/base-settings.js';
