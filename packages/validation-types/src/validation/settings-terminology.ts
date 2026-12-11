/**
 * Terminology Server and MII Configuration Types
 *
 * Derived directly from Zod schemas in `settings-terminology-schema.ts`
 * so runtime validation and TypeScript contracts stay in lockstep.
 */

import type { z } from 'zod';
import type {
  AdvancedTerminologyConfigSchema,
  CircuitBreakerConfigSchema,
  MiiTerminologyModeSchema,
  MiiValidationSettingsSchema,
  TerminologyAuthConfigSchema,
  TerminologyServerCapabilitiesSchema,
  TerminologyServerSchema,
} from './settings-terminology-schema.js';

export type TerminologyAuthConfig = z.infer<typeof TerminologyAuthConfigSchema>;
export type TerminologyServerCapabilities = z.infer<typeof TerminologyServerCapabilitiesSchema>;
export type TerminologyServer = z.infer<typeof TerminologyServerSchema>;
export type MiiTerminologyMode = z.infer<typeof MiiTerminologyModeSchema>;
export type MiiPreset = z.infer<typeof MiiValidationSettingsSchema.shape.preset>;
export type MiiValidationSettings = z.infer<typeof MiiValidationSettingsSchema>;
export type CircuitBreakerConfig = z.infer<typeof CircuitBreakerConfigSchema>;
export type AdvancedTerminologyConfig = z.infer<typeof AdvancedTerminologyConfigSchema>;
