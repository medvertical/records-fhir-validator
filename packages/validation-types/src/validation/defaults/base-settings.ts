// Baseline engine validation settings (R4/R5) and quick-setup config presets.

import type { EngineValidationSettings } from '../settings.js';
import { PERFORMANCE_LIMITS } from '../settings-performance.js';
import { R4_DEFAULT_INCLUDED_RESOURCE_TYPES, R5_DEFAULT_INCLUDED_RESOURCE_TYPES } from '../settings-types.js';
import {
  DEFAULT_TERMINOLOGY_SERVERS,
  DEFAULT_CIRCUIT_BREAKER_CONFIG,
  DEFAULT_CACHE_CONFIG,
  DEFAULT_ADVANCED_TERMINOLOGY,
} from './terminology-defaults.js';

// Common validation configurations for quick setup
export const VALIDATION_CONFIGS = {
  STRICT: {
    aspects: {
      structural: { enabled: true, severity: 'error' as const, engine: 'schema' },
      profile: { enabled: true, severity: 'error' as const, engine: 'hapi' },
      terminology: { enabled: true, severity: 'error' as const, engine: 'server' },
      reference: { enabled: true, severity: 'error' as const, engine: 'internal' },
      invariant: { enabled: true, severity: 'error' as const, engine: 'fhirpath' },
      custom_rule: { enabled: true, severity: 'error' as const, engine: 'custom' },
      metadata: { enabled: true, severity: 'error' as const, engine: 'schema' },
    },
    performance: {
      maxConcurrent: 3,
      batchSize: 25
    }
  },

  BALANCED: {
    aspects: {
      structural: { enabled: true, severity: 'error' as const, engine: 'schema' },
      profile: { enabled: true, severity: 'warning' as const, engine: 'hapi' },
      terminology: { enabled: true, severity: 'warning' as const, engine: 'server' },
      reference: { enabled: true, severity: 'error' as const, engine: 'internal' },
      invariant: { enabled: true, severity: 'warning' as const, engine: 'fhirpath' },
      custom_rule: { enabled: true, severity: 'warning' as const, engine: 'custom' },
      metadata: { enabled: true, severity: 'error' as const, engine: 'schema' },
    },
    performance: {
      maxConcurrent: 4,
      batchSize: 50
    }
  },

  FAST: {
    aspects: {
      structural: { enabled: true, severity: 'error' as const, engine: 'schema' },
      profile: { enabled: false, severity: 'warning' as const, engine: 'hapi' },
      terminology: { enabled: false, severity: 'warning' as const, engine: 'server' },
      reference: { enabled: true, severity: 'error' as const, engine: 'internal' },
      invariant: { enabled: false, severity: 'warning' as const, engine: 'fhirpath' },
      custom_rule: { enabled: true, severity: 'warning' as const, engine: 'custom' },
      metadata: { enabled: false, severity: 'info' as const, engine: 'schema' },
    },
    performance: {
      maxConcurrent: 10,
      batchSize: 100
    }
  }
} as const;

export const DEFAULT_ENGINE_VALIDATION_SETTINGS_R4: EngineValidationSettings = {
  fhirVersion: 'R4',
  aspects: {
    structural: { enabled: true, severity: 'inherit', engine: 'records' },
    profile: { enabled: true, severity: 'inherit', engine: 'records' },
    terminology: { enabled: true, severity: 'inherit', engine: 'records' },
    reference: { enabled: true, severity: 'inherit', engine: 'records' },
    invariant: { enabled: true, severity: 'inherit', engine: 'fhirpath' },
    custom_rule: { enabled: true, severity: 'inherit', engine: 'custom' },
    metadata: { enabled: true, severity: 'inherit', engine: 'records' },
  },
  performance: {
    maxConcurrent: PERFORMANCE_LIMITS.maxConcurrent.default,
    batchSize: PERFORMANCE_LIMITS.batchSize.default,
  },
  resourceTypes: {
    enabled: true,
    includedTypes: R4_DEFAULT_INCLUDED_RESOURCE_TYPES,
    excludedTypes: []
  },
  terminologyServers: DEFAULT_TERMINOLOGY_SERVERS,
  terminologyResolution: {
    strategy: 'local-first',
    reportUnverifiedBindings: true,
    strictUnverifiedRequiredBindings: true,
    twoPhaseExpansion: {
      enabled: false,
      mode: 'shadow',
      logMismatches: true,
    },
  },
  circuitBreaker: DEFAULT_CIRCUIT_BREAKER_CONFIG,
  mode: 'online',
  terminologyFallback: {
    local: 'n/a',
    remote: 'https://tx.fhir.org/r4'
  },
  offlineConfig: {
    ontoserverUrl: 'https://r4.ontoserver.csiro.au/fhir',
    profileCachePath: '/opt/fhir/igs/'
  },
  profileSources: {
    simplifier: true,
    packageRegistry: true
  },
  imposedProfiles: {
    enabled: false,
    policies: []
  },
  advancedTerminology: DEFAULT_ADVANCED_TERMINOLOGY,
  packageDownload: {
    versionPolicy: 'prefer-stable',
    pinnedVersions: {},
    approvedPackages: [
      'hl7.fhir.r4.core',
      'de.gematik.*',
      'de.medizininformatikinitiative.*',
      'de.medizininformatik-initiative.*',
      'de.einwilligungsmanagement',
      'kbv.*',
      'de.basisprofil.*',
      'de.fhir.*',
      'de.abda.*',
      'de.gkvsv.*',
      'dvmd.*',
      'rki.demis.*',
      'hl7.eu.*',
      'hl7.fhir.eu.*',
      'xtehr.eu.*',
      'myhealth.eu.*',
      'ch.fhir.*',
      'nictiz.fhir.*',
      'hl7.at.fhir.*',
      'hl7.fhir.at.*',
      'hl7.fhir.fr.*',
      'ans.fr.*',
      'hl7.fhir.us.*',
      'uk.nhsdigital.*',
      'fhir.r4.ukcore.*',
      'hl7.fhir.uk.*',
      'uk.core',
      'hl7.fhir.au.*',
      'jp-core.*',
      'jpfhir-*',
      'ihe.*',
      'hl7.fhir.uv.*',
      'nphies-fs'
    ],
    requireApproval: false,
    autoDownload: true
  },
  autoApplyCustomRules: false,
  enableBestPracticeChecks: true,
  bestPracticeSeverity: 'info',
  excludedPaths: [],
  recursiveReferenceValidation: {
    enabled: true,
    maxDepth: 3,
    validateExternal: false,
    validateContained: true,
    validateBundleEntries: true,
  },
  cacheConfig: DEFAULT_CACHE_CONFIG,
  validationStrictness: 'standard'
};

export const DEFAULT_ENGINE_VALIDATION_SETTINGS_R5: EngineValidationSettings = {
  fhirVersion: 'R5',
  aspects: {
    structural: { enabled: true, severity: 'inherit', engine: 'records' },
    profile: { enabled: true, severity: 'inherit', engine: 'records' },
    terminology: { enabled: true, severity: 'inherit', engine: 'records' },
    reference: { enabled: true, severity: 'inherit', engine: 'records' },
    invariant: { enabled: true, severity: 'inherit', engine: 'fhirpath' },
    custom_rule: { enabled: true, severity: 'inherit', engine: 'custom' },
    metadata: { enabled: true, severity: 'inherit', engine: 'records' },
  },
  performance: {
    maxConcurrent: PERFORMANCE_LIMITS.maxConcurrent.default,
    batchSize: PERFORMANCE_LIMITS.batchSize.default,
  },
  resourceTypes: {
    enabled: true,
    includedTypes: R5_DEFAULT_INCLUDED_RESOURCE_TYPES,
    excludedTypes: []
  },
  terminologyServers: DEFAULT_TERMINOLOGY_SERVERS,
  terminologyResolution: {
    strategy: 'local-first',
    reportUnverifiedBindings: true,
    strictUnverifiedRequiredBindings: true,
    twoPhaseExpansion: {
      enabled: false,
      mode: 'shadow',
      logMismatches: true,
    },
  },
  circuitBreaker: DEFAULT_CIRCUIT_BREAKER_CONFIG,
  mode: 'online',
  terminologyFallback: {
    local: 'n/a',
    remote: 'https://tx.fhir.org/r5'
  },
  offlineConfig: {
    ontoserverUrl: 'https://r4.ontoserver.csiro.au/fhir',
    profileCachePath: '/opt/fhir/igs/'
  },
  profileSources: {
    simplifier: true,
    packageRegistry: true
  },
  imposedProfiles: {
    enabled: false,
    policies: []
  },
  advancedTerminology: DEFAULT_ADVANCED_TERMINOLOGY,
  packageDownload: {
    versionPolicy: 'prefer-stable',
    pinnedVersions: {},
    approvedPackages: [
      'hl7.fhir.r5.core',
      'de.medizininformatikinitiative.*',
      'de.medizininformatik-initiative.*',
      'de.einwilligungsmanagement',
      'de.basisprofil.*',
      'de.fhir.*',
      'de.abda.*',
      'de.gkvsv.*',
      'kbv.*',
      'de.gematik.*',
      'hl7.eu.*',
      'hl7.fhir.eu.*',
      'xtehr.eu.*',
      'ch.fhir.*',
      'nictiz.fhir.*',
      'hl7.at.fhir.*',
      'hl7.fhir.at.*',
      'hl7.fhir.fr.*',
      'ans.fr.*',
      'hl7.fhir.us.*',
      'uk.nhsdigital.*',
      'hl7.fhir.uk.*',
      'uk.core',
      'ihe.*',
      'hl7.fhir.uv.*'
    ],
    requireApproval: false,
    autoDownload: true
  },
  autoApplyCustomRules: false,
  enableBestPracticeChecks: true,
  bestPracticeSeverity: 'info',
  excludedPaths: [],
  recursiveReferenceValidation: {
    enabled: true,
    maxDepth: 3,
    validateExternal: false,
    validateContained: true,
    validateBundleEntries: true,
  },
  cacheConfig: DEFAULT_CACHE_CONFIG,
  validationStrictness: 'standard',
};

/** @deprecated Use DEFAULT_ENGINE_VALIDATION_SETTINGS_R4. */
export const DEFAULT_VALIDATION_SETTINGS_R4 = DEFAULT_ENGINE_VALIDATION_SETTINGS_R4;
/** @deprecated Use DEFAULT_ENGINE_VALIDATION_SETTINGS_R5. */
export const DEFAULT_VALIDATION_SETTINGS_R5 = DEFAULT_ENGINE_VALIDATION_SETTINGS_R5;
