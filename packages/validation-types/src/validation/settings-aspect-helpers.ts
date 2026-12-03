/**
 * Validation Aspect Helper Functions
 *
 * Low-level helper functions for working with validation aspects.
 * Typed structurally so both `EngineValidationSettings` (7 aspects) and
 * Records app `ValidationSettings` (8 aspects incl. anomaly) are accepted.
 */

import type { ValidationAspect, ValidationSeverity } from './enums.js';
import { VALIDATION_ASPECTS } from './settings-types.js';
import { normalizeValidationAspect, normalizeValidationAspects } from './aspect-aliases.js';

export interface ValidationAspectsContainer {
  aspects?: Partial<Record<ValidationAspect, { enabled?: boolean; severity?: ValidationSeverity }>>;
}

/**
 * Get all enabled validation aspects from settings
 */
export function getEnabledAspects(settings: ValidationAspectsContainer): ValidationAspect[] {
  if (!settings?.aspects) {
    return [];
  }

  const aspects = normalizeValidationAspects(settings.aspects);
  return VALIDATION_ASPECTS.filter((aspect: ValidationAspect) => {
    const aspectConfig = aspects[aspect];
    return aspectConfig?.enabled === true;
  });
}

/**
 * Check if a specific aspect is enabled
 */
export function isAspectEnabled(settings: ValidationAspectsContainer, aspect: ValidationAspect): boolean {
  if (!settings?.aspects) {
    return false;
  }

  const normalizedAspect = normalizeValidationAspect(aspect) as ValidationAspect;
  const aspectConfig = normalizeValidationAspects(settings.aspects)[normalizedAspect];
  return aspectConfig?.enabled === true;
}

/**
 * Get severity for a specific aspect
 */
export function getAspectSeverity(settings: ValidationAspectsContainer, aspect: ValidationAspect): ValidationSeverity {
  if (!settings?.aspects) {
    return 'warning';
  }

  const normalizedAspect = normalizeValidationAspect(aspect) as ValidationAspect;
  const aspectConfig = normalizeValidationAspects(settings.aspects)[normalizedAspect];
  return aspectConfig?.severity || 'warning';
}
