/**
 * Strictness Filter Boundary
 *
 * Re-exports the strictness-severity helpers. The implementation
 * lives next to this file (`./strictness-filter.ts`) — physical
 * extraction from `server/services/validation/utils/` happened during
 * the engine-extraction work; this index file is what other engine
 * modules import to keep import paths short.
 *
 * Server-side consumers outside the engine subtree (per-aspect
 * dispatcher, profile-validator, terminology fallback manager,
 * reference-validator) import from this same boundary.
 */

export {
    applyStrictnessSeverity,
    applyStrictnessByIssueAspect,
    resolveStrictnessConfig,
    countSeveritiesWithStrictness,
    getEffectiveSeverity,
    getStrictnessDescription,
} from './strictness-filter.js';

export {
    applyPublicationEscalation,
    isForPublication,
} from './publication-escalation.js';

export { applyBestPracticeSeverity } from './best-practice-severity.js';

export {
    governValidationIssues,
    type IssueGovernanceOptions,
    type IssueGovernanceResult,
} from './issue-governance.js';

export type { ValidationStrictness } from './strictness-filter.js';
