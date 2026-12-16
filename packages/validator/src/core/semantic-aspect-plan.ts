import type { ValidationIssue } from '@records-fhir/validation-types';
import type { MultiAspectValidateResult } from './multi-aspect-types.js';

/** True when an issue was suppressed by an intentional pack-level CodeSystem/ValueSet exclusion. */
export function isExcludedByModulePolicy(issue: ValidationIssue): boolean {
  return Boolean(issue.advisoryApplications?.some(app =>
    typeof app.ruleId === 'string'
    && app.ruleId.startsWith('pack:')
    && app.action === 'suppress'
    && typeof app.reason === 'string'
    && app.reason.startsWith('excluded-by-module-policy')));
}

/**
 * True when a pack policy suppressed or non-error-downgraded an issue in
 * evidenceIssues so it remains auditable without flipping aspect projection validity.
 */
export function isPackPolicyWaivedIssue(issue: ValidationIssue): boolean {
  return isExcludedByModulePolicy(issue) || Boolean(issue.advisoryApplications?.some(app =>
    typeof app.ruleId === 'string'
    && app.ruleId.startsWith('pack:')
    && (app.action === 'suppress'
      || (app.action === 'override-severity' && app.after !== 'error' && app.after !== 'fatal'))));
}

export interface SemanticAspectPlan {
  requested: ReadonlySet<string>;
  executors: ReadonlySet<string>;
}

/** Executor names describe implementation; emitted aspect labels describe findings. */
export function resolveSemanticAspectPlan(aspects: readonly string[]): SemanticAspectPlan {
  const requested = new Set(aspects);
  const executors = new Set(aspects);
  if (['structural', 'profile', 'reference', 'terminology', 'invariant'].some(aspect => requested.has(aspect))) {
    // Profile/invariant emit base and imposed-profile constraints. Structural
    // also emits reference/terminology findings; invariant consumes profile context.
    for (const dependency of ['structural', 'profile', 'invariant']) executors.add(dependency);
  }
  return { requested, executors };
}

/** Preserve partial findings without turning an incomplete dependency into a valid result. */
export function projectSemanticAspectResult(
  result: MultiAspectValidateResult,
  plan: SemanticAspectPlan,
): MultiAspectValidateResult {
  const missingBaseTypeEvidence = !result.structureDef ? result.aspects.flatMap(aspect =>
    (aspect.evidenceIssues ?? aspect.issues).filter(issue => issue.aspect === 'structural'
      && issue.code === 'structural-resource-type-mismatch' && typeof issue.details === 'object'
      && issue.details?.validatedAgainstBase === false
      && issue.details?.validationComplete === false)) : [];
  if (missingBaseTypeEvidence.length > 0) {
    // The type failure is already proved; missing base rules leave requested lanes unchecked.
    const available = new Set(result.aspects.map(aspect => aspect.aspect));
    const aspects: MultiAspectValidateResult['aspects'] = [
      ...result.aspects.filter(aspect => plan.requested.has(aspect.aspect))
        .map(aspect => ({ ...aspect, isValid: false })),
      ...[...plan.requested].filter(aspect => !available.has(aspect))
        .map(aspect => ({ aspect, issues: [], evidenceIssues: [], validationTime: 0, isValid: false })),
    ];
    if (!plan.requested.has('structural')) {
      // Dependency evidence keeps its owner without publishing an unrequested finding.
      for (const aspect of aspects) {
        aspect.evidenceIssues = [...(aspect.evidenceIssues ?? aspect.issues), ...missingBaseTypeEvidence];
      }
    }
    return { ...result, isValid: false, aspects };
  }
  const packGateEvidence = !result.structureDef ? result.aspects.flatMap(aspect =>
    (aspect.evidenceIssues ?? aspect.issues).filter(issue =>
      issue.code === 'validation-pack-unsupported-profile'
      || issue.code === 'validation-pack-profile-required'
      || issue.code === 'validation-pack-outside-validity'
      || issue.code === 'validation-pack-encoding-not-accepted')) : [];
  if (packGateEvidence.length > 0) {
    const available = new Set(result.aspects.map(aspect => aspect.aspect));
    const aspects: MultiAspectValidateResult['aspects'] = [
      ...result.aspects.filter(aspect => plan.requested.has(aspect.aspect))
        .map(aspect => ({ ...aspect, isValid: false })),
      ...[...plan.requested].filter(aspect => !available.has(aspect))
        .map(aspect => ({ aspect, issues: [], evidenceIssues: [], validationTime: 0, isValid: false })),
    ];
    return { ...result, isValid: false, aspects };
  }
  const incomplete = new Set<string>();
  const markDependentAspects = (dependency: string) => {
    for (const requested of plan.requested) {
      if (resolveSemanticAspectPlan([requested]).executors.has(dependency)) incomplete.add(requested);
    }
  };
  for (const aspect of result.aspects) {
    if (!plan.executors.has(aspect.aspect)) continue;
    if (aspect.isValid === false && !aspect.issues.some(issue => ['error', 'fatal'].includes(issue.severity))) {
      markDependentAspects(aspect.aspect);
    }
    for (const issue of aspect.evidenceIssues ?? aspect.issues) {
      if (isPackPolicyWaivedIssue(issue)) continue;
      if (['internal-error', 'validation-error', 'profile-not-found'].includes(issue.code ?? '')) {
        if (!plan.requested.has(aspect.aspect)) throw new Error('Required validation dependency could not be completed');
        markDependentAspects(aspect.aspect);
      }
      if (['profile-not-resolved', 'structural-resource-type-mismatch'].includes(issue.code ?? '')
        || (typeof issue.details === 'object' && issue.details?.validationComplete === false)) {
        if (!result.structureDef && aspect.aspect !== 'custom_rule') throw new Error('Required validation dependency could not be completed');
        markDependentAspects(aspect.aspect);
      }
    }
  }
  const aspects = result.aspects.filter(aspect => plan.requested.has(aspect.aspect))
    .map(aspect => incomplete.has(aspect.aspect) ? { ...aspect, isValid: false } : aspect);
  if ([...plan.requested].some(required => !aspects.some(aspect => aspect.aspect === required))) {
    throw new Error('Required validation aspect could not be completed');
  }
  return { ...result, aspects, isValid: aspects.every(aspect => aspect.isValid) };
}
