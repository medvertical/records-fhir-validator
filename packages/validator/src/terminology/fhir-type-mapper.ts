import { BoundedLruCache } from '../cache/bounded-lru-cache.js';
import { CircuitBreaker, type CircuitBreakerConfig, type CircuitBreakerStats } from './circuit-breaker-core.js';

const FHIRPATH_TYPE_SYSTEM = 'http://hl7.org/fhirpath/System.';

const FHIRPATH_TO_FHIR_MAP: Record<string, string[]> = {
  'http://hl7.org/fhirpath/System.String': [
    'string', 'id', 'code', 'uri', 'url', 'canonical',
    'oid', 'uuid', 'markdown', 'xhtml'
  ],
  'http://hl7.org/fhirpath/System.Integer': [
    'integer', 'unsignedInt', 'positiveInt'
  ],
  'http://hl7.org/fhirpath/System.Decimal': [
    'decimal'
  ],
  'http://hl7.org/fhirpath/System.Boolean': [
    'boolean'
  ],
  'http://hl7.org/fhirpath/System.DateTime': [
    'dateTime', 'instant'
  ],
  'http://hl7.org/fhirpath/System.Date': [
    'date'
  ],
  'http://hl7.org/fhirpath/System.Time': [
    'time'
  ]
};

const FHIR_PRIMITIVES = new Set([
  'string', 'id', 'code', 'uri', 'url', 'canonical', 'oid', 'uuid', 'markdown', 'xhtml',
  'integer', 'unsignedInt', 'positiveInt', 'decimal',
  'boolean',
  'date', 'dateTime', 'instant', 'time',
  'base64Binary'
]);

const TYPE_CATEGORIES: Record<string, string> = {
  'string': 'string',
  'id': 'string',
  'code': 'string',
  'uri': 'string',
  'url': 'string',
  'canonical': 'string',
  'oid': 'string',
  'uuid': 'string',
  'markdown': 'string',
  'xhtml': 'string',
  'integer': 'integer',
  'unsignedInt': 'integer',
  'positiveInt': 'integer',
  'decimal': 'decimal',
  'boolean': 'boolean',
  'dateTime': 'dateTime',
  'instant': 'dateTime',
  'date': 'date',
  'time': 'time',
  'base64Binary': 'binary'
};

export function isFhirPrimitive(typeCode: string): boolean {
  return FHIR_PRIMITIVES.has(typeCode);
}

export function isFhirPathTypeUrl(typeCode: string): boolean {
  return typeCode.startsWith(FHIRPATH_TYPE_SYSTEM);
}

export function fhirPathToFhirPrimitive(fhirPathUrl: string): string | null {
  const primitives = Object.hasOwn(FHIRPATH_TO_FHIR_MAP, fhirPathUrl)
    ? FHIRPATH_TO_FHIR_MAP[fhirPathUrl]
    : undefined;
  return primitives ? primitives[0] : null;
}

export function fhirPathToAllFhirPrimitives(fhirPathUrl: string): string[] {
  return Object.hasOwn(FHIRPATH_TO_FHIR_MAP, fhirPathUrl)
    ? FHIRPATH_TO_FHIR_MAP[fhirPathUrl]
    : [];
}

export function getTypeCategory(typeCode: string): string {
  return Object.hasOwn(TYPE_CATEGORIES, typeCode)
    ? TYPE_CATEGORIES[typeCode]
    : typeCode;
}

export function fhirToFhirPathType(fhirType: string): string | null {
  for (const [fhirPathUrl, fhirPrimitives] of Object.entries(FHIRPATH_TO_FHIR_MAP)) {
    if (fhirPrimitives.includes(fhirType)) {
      return fhirPathUrl;
    }
  }

  return null;
}

export class CircuitBreakerManager {
  private readonly breakers: BoundedLruCache<string, CircuitBreaker>;
  private defaultConfig: CircuitBreakerConfig;

  constructor(config?: Partial<CircuitBreakerConfig>, maxServers: number = 2_000) {
    this.breakers = new BoundedLruCache(maxServers);
    this.defaultConfig = {
      failureThreshold: config?.failureThreshold ?? 5,
      resetTimeout: config?.resetTimeout ?? 60000,
      halfOpenTimeout: config?.halfOpenTimeout ?? 30000,
      successThreshold: config?.successThreshold ?? 2,
    };
  }

  get size(): number {
    return this.breakers.size;
  }

  getBreaker(serverId: string): CircuitBreaker {
    const existing = this.breakers.get(serverId);
    if (existing) return existing;
    const breaker = new CircuitBreaker(serverId, this.defaultConfig);
    this.breakers.set(serverId, breaker);
    return breaker;
  }

  getAllStats(): CircuitBreakerStats[] {
    return Array.from(this.breakers.keys())
      .map(key => this.breakers.get(key))
      .filter((breaker): breaker is CircuitBreaker => breaker !== undefined)
      .map(breaker => breaker.getStats());
  }

  resetAll(): void {
    for (const key of Array.from(this.breakers.keys())) this.breakers.get(key)?.reset();
  }
}

export function getCircuitBreakerManager(config?: Partial<CircuitBreakerConfig>): CircuitBreakerManager {
  return new CircuitBreakerManager(config);
}

export function resetCircuitBreakerManager(): void {
  // Compatibility no-op: manager instances are caller-owned.
}

// ============================================================================
// Type Normalization Functions
// ============================================================================

/**
 * Normalize a type code to a canonical FHIR primitive
 * 
 * Handles:
 * - FHIR primitives (returned as-is)
 * - FHIRPath type URLs (mapped to FHIR primitive)
 * - Custom URLs (attempts to extract type from URL)
 * 
 * @param typeCode - Type code from StructureDefinition
 * @returns Normalized FHIR type, or null if cannot be normalized
 * 
 * @example
 * normalizeFhirType('string') // 'string'
 * normalizeFhirType('http://hl7.org/fhirpath/System.String') // 'string'
 * normalizeFhirType('http://hl7.org/fhirpath/System.Integer') // 'integer'
 * normalizeFhirType('CodeableConcept') // 'CodeableConcept' (complex type, unchanged)
 */
export function normalizeFhirType(typeCode: string): string | null {
  if (!typeCode) {
    return null;
  }
  
  // 1. If already a FHIR primitive, return as-is
  if (isFhirPrimitive(typeCode)) {
    return typeCode;
  }
  
  // 2. If FHIRPath URL, map to FHIR primitive
  if (isFhirPathTypeUrl(typeCode)) {
    return fhirPathToFhirPrimitive(typeCode);
  }
  
  // 3. If it's a URL but not FHIRPath, try to extract type from last segment
  if (typeCode.includes('://')) {
    const segments = typeCode.split('/');
    const lastName = segments[segments.length - 1];
    
    // Check if last segment is a FHIR primitive
    if (isFhirPrimitive(lastName)) {
      return lastName;
    }
    
    // Check if last segment is a complex type
    // Return it for complex type checking
    return lastName;
  }
  
  // 4. Not a URL - could be complex type or unknown
  // Return as-is for complex type validation
  return typeCode;
}

/**
 * Check if two type codes are equivalent
 * 
 * Handles equivalence across type systems:
 * - FHIR primitive vs FHIRPath type URL
 * - FHIR primitive vs FHIR primitive (same category)
 * - Complex types (exact match)
 * 
 * @param type1 - First type code
 * @param type2 - Second type code
 * @returns True if types are equivalent
 * 
 * @example
 * // FHIR vs FHIRPath equivalence
 * areTypesEquivalent('string', 'http://hl7.org/fhirpath/System.String') // true
 * areTypesEquivalent('id', 'http://hl7.org/fhirpath/System.String') // true
 * areTypesEquivalent('integer', 'http://hl7.org/fhirpath/System.Integer') // true
 * 
 * // FHIR primitive category equivalence
 * areTypesEquivalent('string', 'id') // true (both string-like)
 * areTypesEquivalent('integer', 'positiveInt') // true (both integer-like)
 * 
 * // Different types
 * areTypesEquivalent('string', 'integer') // false
 * areTypesEquivalent('string', 'http://hl7.org/fhirpath/System.Integer') // false
 * 
 * // Complex types (exact match required)
 * areTypesEquivalent('CodeableConcept', 'CodeableConcept') // true
 * areTypesEquivalent('CodeableConcept', 'Coding') // false
 */
export function areTypesEquivalent(type1: string, type2: string): boolean {
  if (!type1 || !type2) {
    return false;
  }
  
  // Exact match (fast path)
  if (type1 === type2) {
    return true;
  }
  
  // Normalize both types
  const norm1 = normalizeFhirType(type1);
  const norm2 = normalizeFhirType(type2);
  
  // If normalization failed for either, fall back to exact match
  if (!norm1 || !norm2) {
    return type1 === type2;
  }
  
  // Check if normalized types match
  if (norm1 === norm2) {
    return true;
  }
  
  // Check if both belong to same type category
  // This handles cases like 'id' vs 'string', both are string-like
  const category1 = getTypeCategory(norm1);
  const category2 = getTypeCategory(norm2);
  
  return category1 === category2;
}

/**
 * Check if a value matches any of the allowed types
 * 
 * Useful when an element can have multiple types (choice types like value[x]).
 * Normalizes all types before checking.
 * 
 * @param actualType - The actual type of the value
 * @param allowedTypes - Array of allowed type codes
 * @returns True if actualType matches any allowed type
 * 
 * @example
 * matchesAnyType('string', ['http://hl7.org/fhirpath/System.String', 'integer']) // true
 * matchesAnyType('id', ['string', 'Reference']) // true
 * matchesAnyType('integer', ['string', 'boolean']) // false
 */
export function matchesAnyType(actualType: string, allowedTypes: string[]): boolean {
  if (!actualType || !allowedTypes || allowedTypes.length === 0) {
    return false;
  }
  
  // Check equivalence against each allowed type
  for (const allowedType of allowedTypes) {
    if (areTypesEquivalent(actualType, allowedType)) {
      return true;
    }
  }
  
  return false;
}

/**
 * Get human-readable type description
 * 
 * Converts type codes to user-friendly descriptions for error messages.
 * 
 * @param typeCode - Type code (FHIR or FHIRPath)
 * @returns Human-readable type description
 * 
 * @example
 * getTypeDescription('string') // 'string'
 * getTypeDescription('http://hl7.org/fhirpath/System.String') // 'string (FHIRPath System.String)'
 * getTypeDescription('CodeableConcept') // 'CodeableConcept'
 */
export function getTypeDescription(typeCode: string): string {
  if (!typeCode) {
    return 'unknown';
  }
  
  // If it's a FHIRPath URL, include both URL type and FHIR equivalent
  if (isFhirPathTypeUrl(typeCode)) {
    const fhirEquivalent = fhirPathToFhirPrimitive(typeCode);
    const typeName = typeCode.split('.').pop(); // Extract 'String' from 'System.String'
    
    if (fhirEquivalent) {
      return `${fhirEquivalent} (FHIRPath System.${typeName})`;
    }
    
    return `FHIRPath System.${typeName}`;
  }
  
  // For regular FHIR types, return as-is
  return typeCode;
}

/**
 * Get normalized type list for error messages
 * 
 * Normalizes a list of type codes and removes duplicates.
 * Useful for displaying expected types in validation errors.
 * 
 * @param typeCodes - Array of type codes
 * @returns Normalized, deduplicated type list
 * 
 * @example
 * getNormalizedTypeList(['string', 'http://hl7.org/fhirpath/System.String', 'id'])
 * // Returns: ['string'] (all normalize to same category)
 */
export function getNormalizedTypeList(typeCodes: string[]): string[] {
  const normalized = new Set<string>();
  
  for (const typeCode of typeCodes) {
    const norm = normalizeFhirType(typeCode);
    if (norm) {
      normalized.add(norm);
    } else {
      // If can't normalize, keep original
      normalized.add(typeCode);
    }
  }
  
  return Array.from(normalized);
}

/**
 * Get detailed type information for debugging
 * 
 * @param typeCode - Type code to analyze
 * @returns Detailed type information
 */
export function getTypeInfo(typeCode: string): {
  original: string;
  normalized: string | null;
  category: string;
  isPrimitive: boolean;
  isFhirPathUrl: boolean;
  fhirEquivalents?: string[];
  fhirPathEquivalent?: string | null;
} {
  const normalized = normalizeFhirType(typeCode);
  const category = normalized ? getTypeCategory(normalized) : typeCode;
  
  return {
    original: typeCode,
    normalized,
    category,
    isPrimitive: isFhirPrimitive(typeCode),
    isFhirPathUrl: isFhirPathTypeUrl(typeCode),
    fhirEquivalents: isFhirPathTypeUrl(typeCode) 
      ? fhirPathToAllFhirPrimitives(typeCode) 
      : undefined,
    fhirPathEquivalent: isFhirPrimitive(typeCode) 
      ? fhirToFhirPathType(typeCode) 
      : undefined
  };
}

/**
 * Circuit Breaker for Terminology Server Resilience
 *
 * Public facade for the circuit breaker core, manager, and shared types.
 */

export { CircuitBreaker } from './circuit-breaker-core.js';
export type {
  CircuitBreakerConfig,
  CircuitBreakerState,
  CircuitBreakerStats,
  CircuitState,
} from './circuit-breaker-core.js';
