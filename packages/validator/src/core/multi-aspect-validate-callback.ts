import type { ProfileApplicationSource } from '@records-fhir/validation-types';
import type { AppliedProfileBasis } from './batch-validator.js';
import type { MultiAspectDeps } from './multi-aspect-bundle-entry-validation.js';
import { MultiAspectValidationSession } from './multi-aspect-validation-session.js';
import type { MultiAspectValidateResult } from './validation-utils.js';
import type { CustomRuleSelectedRelease } from '../custom-rules/applicability.js';
import type { ReferenceResolver } from '../validators/slicing-validator.js';

/** Compose one isolated validation session, including its profile cache and recursive context. */
export function buildMultiAspectValidateCallback(
  deps: MultiAspectDeps,
  aspects: string[],
  settings: unknown,
  organizationId?: number,
  shouldStop?: () => boolean,
  onEmbeddedResourceValidated?: (
    resource: Record<string, unknown>,
    result: MultiAspectValidateResult,
  ) => void | Promise<void>,
  externalReferenceResolver?: ReferenceResolver,
  serverId?: number,
  profileSources?: ReadonlyMap<unknown, ProfileApplicationSource>,
  selectedRelease?: CustomRuleSelectedRelease | null,
  profileApplications?: ReadonlyMap<unknown, readonly AppliedProfileBasis[]>,
): (
  resource: unknown,
  profileUrl: string,
  fhirVersion: 'R4' | 'R5' | 'R6',
) => Promise<MultiAspectValidateResult> {
  return new MultiAspectValidationSession({
    deps,
    aspects,
    settings,
    organizationId,
    shouldStop,
    onEmbeddedResourceValidated,
    externalReferenceResolver,
    serverId,
    profileSources,
    selectedRelease,
    profileApplications,
  }).validate;
}
