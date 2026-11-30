// Default terminology servers, circuit-breaker, cache and advanced-terminology config.

import type { TerminologyServer, CircuitBreakerConfig } from '../settings.js';

/**
 * Ordered public development/evaluation services: Termbox for R4 LOINC/SNOMED,
 * HL7 as fallback and for R5/R6, then CSIRO. No production SLA is implied.
 * Version pins remain request-owned; providers are not interchangeable editions.
 */
// The editions tx.fhir.org advertises through /metadata?mode=terminology on
// both releases: International, Switzerland, Denmark, IPS, Netherlands, UK and
// US. A SNOMED CT request for an edition missing here is never routed to it.
const TX_FHIR_ORG_SNOMED_EDITIONS = [
  '900000000000207008',
  '2011000195101',
  '554471000005108',
  '827022005',
  '11000146104',
  '83821000000107',
  '731000124108',
];

export const DEFAULT_TERMINOLOGY_SERVERS: TerminologyServer[] = [
  {
    id: 'termbox-healthsamurai',
    name: 'Health Samurai Termbox',
    url: 'https://tx.health-samurai.io/fhir/r4',
    enabled: true,
    fhirVersions: ['R4'],
    status: 'unknown',
    failureCount: 0,
    lastFailureTime: null,
    circuitOpen: false,
    responseTimeAvg: 0,
    testScore: 0,
    preferredSystems: ['http://loinc.org', 'http://snomed.info/sct', 'urn:iso:std:iso:3166'],
    snomedEditions: ['900000000000207008']
  },
  {
    id: 'tx-fhir-org-r4',
    name: 'HL7 TX Server (R4)',
    url: 'https://tx.fhir.org/r4',
    enabled: true,
    fhirVersions: ['R4'],
    status: 'unknown',
    failureCount: 0,
    lastFailureTime: null,
    circuitOpen: false,
    responseTimeAvg: 0,
    testScore: 98,
    preferredSystems: ['http://www.whocc.no/atc'],
    snomedEditions: [...TX_FHIR_ORG_SNOMED_EDITIONS]
  },
  {
    id: 'tx-fhir-org-r5',
    name: 'HL7 TX Server (R5)',
    url: 'https://tx.fhir.org/r5',
    enabled: true,
    fhirVersions: ['R5', 'R6'],
    status: 'unknown',
    failureCount: 0,
    lastFailureTime: null,
    circuitOpen: false,
    responseTimeAvg: 0,
    testScore: 98,
    snomedEditions: [...TX_FHIR_ORG_SNOMED_EDITIONS]
  },
  {
    id: 'csiro-ontoserver-r4',
    name: 'CSIRO Ontoserver (R4)',
    url: 'https://r4.ontoserver.csiro.au/fhir',
    enabled: true,
    fhirVersions: ['R4'],
    status: 'unknown',
    failureCount: 0,
    lastFailureTime: null,
    circuitOpen: false,
    responseTimeAvg: 0,
    testScore: 96,
    // Advertised by /metadata?mode=terminology, including the 20230731 release.
    snomedEditions: ['900000000000207008']
  },
  {
    id: 'loinc-official',
    name: 'LOINC Official FHIR',
    url: 'https://fhir.loinc.org',
    enabled: false,
    fhirVersions: ['R4'],
    status: 'unknown',
    failureCount: 0,
    lastFailureTime: null,
    circuitOpen: false,
    responseTimeAvg: 0,
    testScore: 0,
    // Place an authenticated official service above public evaluation services.
    preferredSystems: ['http://loinc.org']
  },
  {
    id: 'snowstorm-snomedtools',
    name: 'SNOMED International Snowstorm',
    url: 'https://snowstorm.snomedtools.org/fhir',
    // Disabled until the server is validated end-to-end against Records
    // (testScore: 0 = never successfully queried). Operators can enable
    // via settings when they have a confirmed deployment.
    enabled: false,
    fhirVersions: ['R4'],
    status: 'unknown',
    failureCount: 0,
    lastFailureTime: null,
    circuitOpen: false,
    responseTimeAvg: 0,
    testScore: 0,
    // SNOMED-specialist — routes SNOMED lookups here first when enabled.
    preferredSystems: ['http://snomed.info/sct'],
    // SNOMED CT International Edition module identifier.
    snomedEditions: ['900000000000207008']
  },
  {
    id: 'hapi-public',
    name: 'HAPI FHIR Public',
    url: 'https://hapi.fhir.org/baseR4',
    enabled: false,
    fhirVersions: ['R4'],
    status: 'unknown',
    failureCount: 0,
    lastFailureTime: null,
    circuitOpen: false,
    responseTimeAvg: 0,
    testScore: 0
  },
  {
    id: 'nhs-ontology-uk',
    name: 'NHS England Terminology Server',
    url: 'https://ontology.nhs.uk/production1/fhir',
    enabled: Boolean(typeof process !== 'undefined' && process.env?.NHS_TERMINOLOGY_CLIENT_ID && process.env?.NHS_TERMINOLOGY_CLIENT_SECRET),
    fhirVersions: ['R4'],
    status: 'unknown',
    failureCount: 0,
    lastFailureTime: null,
    circuitOpen: false,
    responseTimeAvg: 0,
    testScore: 0,
    authConfig: {
      type: 'oauth2',
      clientId: (typeof process !== 'undefined' && process.env?.NHS_TERMINOLOGY_CLIENT_ID) || '',
      clientSecret: (typeof process !== 'undefined' && process.env?.NHS_TERMINOLOGY_CLIENT_SECRET) || '',
      tokenUrl: 'https://ontology.nhs.uk/authorisation/auth/realms/nhs-digital-terminology/protocol/openid-connect/token',
    }
  }
];

// ============================================================================
// Circuit Breaker Configuration
// ============================================================================

/**
 * Default circuit breaker configuration
 */
export const DEFAULT_CIRCUIT_BREAKER_CONFIG: CircuitBreakerConfig = {
  failureThreshold: 5,        // Open circuit after 5 consecutive failures
  resetTimeout: 1800000,      // 30 minutes before full reset
  halfOpenTimeout: 300000     // 5 minutes before trying one request
};

// ============================================================================
// Cache Configuration
// ============================================================================

/**
 * Default Cache Configuration
 * Task 7.12: Multi-layer cache settings
 */
export const DEFAULT_CACHE_CONFIG = {
  layers: {
    L1: 'enabled' as const,
    L2: 'disabled' as const,  // Disabled by default (requires database)
    L3: 'disabled' as const   // Disabled by default (requires filesystem)
  },
  l1MaxSizeMb: 100,  // 100 MB for in-memory cache
  l2MaxSizeGb: 1,    // 1 GB for database cache
  l3MaxSizeGb: 5,    // 5 GB for filesystem cache
  ttl: {
    validation: 5 * 60 * 1000,      // 5 minutes
    profile: 30 * 60 * 1000,        // 30 minutes
    terminology: 60 * 60 * 1000,    // 1 hour
    igPackage: 24 * 60 * 60 * 1000, // 24 hours
    default: 15 * 60 * 1000         // 15 minutes
  },
  warmupProfiles: [],   // Empty = use common FHIR core profiles
  warmupTerminologySystems: []  // Empty = use common terminology systems
};

// ============================================================================
// Advanced Terminology Defaults
// ============================================================================

/**
 * Default advanced terminology validation configuration.
 * All checks are disabled by default as they add latency (~100-500ms per code).
 */
export const DEFAULT_ADVANCED_TERMINOLOGY = {
  hierarchyValidation: {
    enabled: false,
    contextMappings: {
      // Common FHIR paths mapped to expected SNOMED CT parent concepts
      'Condition.code': '404684003',           // Clinical finding
      'Procedure.code': '71388002',            // Procedure
      'Observation.code': '363787002',         // Observable entity
      'MedicationStatement.medicationCodeableConcept': '373873005', // Pharmaceutical / biologic product
      'AllergyIntolerance.code': '105590001', // Substance
    }
  },
  eclValidation: {
    enabled: false,
    customExpressions: {
      // Example ECL expressions (users can add their own)
      // 'Condition.code': '<< 404684003' // Descendants of Clinical finding
    }
  },
  crossMappingValidation: {
    enabled: false,
    strictness: 'warn' as const,
    checkPairs: [
      {
        sourceSystem: 'http://hl7.org/fhir/sid/icd-10',
        targetSystem: 'http://snomed.info/sct'
      },
      {
        sourceSystem: 'http://hl7.org/fhir/sid/icd-10-cm',
        targetSystem: 'http://snomed.info/sct'
      }
    ]
  }
};
