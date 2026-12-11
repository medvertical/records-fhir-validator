/**
 * Advisor Rule and Imposed Profile Policy Types
 *
 * Schema-backed types are derived via `z.infer` from `settings-core-schema.ts`.
 */

import type { z } from 'zod';
import type {
  AdvisorRuleSchema,
  ImposedProfilePolicySchema,
  ImposedProfilesConfigSchema,
} from './settings-core-schema.js';

export type AdvisorRule = z.infer<typeof AdvisorRuleSchema>;
export type AdvisorRuleMatch = AdvisorRule['match'];
export type AdvisorRuleTransform = NonNullable<AdvisorRule['transform']>;

export interface AdvisorRuleApplication {
  ruleId: string;
  action: AdvisorRule['action'];
  priority: number;
  reason?: string;
  before?: string;
  after?: string;
}

export type ProfileApplicationSource =
  | 'resource-meta'
  | 'explicit-run'
  | 'imposed-policy'
  | 'code-inferred'
  | 'structuredefinition-imposeProfile'
  | 'base-fallback';

export type ImposedProfilePolicy = z.infer<typeof ImposedProfilePolicySchema>;
export type ImposedProfilesConfig = z.infer<typeof ImposedProfilesConfigSchema>;
