// ============================================================================
// Performance Limits
// ============================================================================

/**
 * Performance limits constants
 */
export const PERFORMANCE_LIMITS = {
  maxConcurrent: {
    min: 1,
    max: 20,
    default: 12
  },
  batchSize: {
    min: 10,
    max: 100,
    default: 100
  }
} as const;
