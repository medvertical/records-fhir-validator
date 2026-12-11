import { createHash } from 'node:crypto';
import { stableStringify, type ValidationIssue } from '@records-fhir/validation-types';
import type { StructureDefinition } from './structure-definition-types.js';
import { profileDefinitionSourceKey } from './profile-reference-authority.js';
import { isPreparedProfileDefinition } from './prepared-profile-definitions.js';

export interface IssueCauseWitness {
  assertionId: string;
  subjectSha256: string;
  basisSha256: string;
  code: string;
  path: string;
  profile?: string;
  ruleId?: string;
}

interface IssueCausalDependency {
  relation: 'target-profile' | 'bundle-entry-slice' | 'document-target' | 'document-composition';
  complete: boolean;
  causes: IssueCauseWitness[];
  alternatives?: Array<{ profile: string; assertionIds: string[] }>;
}

export interface IssueCausalEvidence extends IssueCauseWitness {
  version: 1;
  dependency?: IssueCausalDependency;
}

const projectedSubjects = new WeakMap<object, string>();
const frozenProfileDigests = new WeakMap<StructureDefinition, string>();
const pendingDependencies = new WeakMap<IssueCausalDependency, { issues: ValidationIssue[]; eligible: boolean }>();
const digest = (value: unknown): string => createHash('sha256').update(stableStringify(value)).digest('hex');

function profileDigest(profile: StructureDefinition): string {
  if (isPreparedProfileDefinition(profile) && Object.isFrozen(profile)) {
    let cached = frozenProfileDigests.get(profile);
    if (!cached) {
      cached = digest(profile);
      frozenProfileDigests.set(profile, cached);
    }
    return cached;
  }
  return digest(profile);
}

/** A target-profile alternative changes the asserted profile, not the captured source content. */
export function copyCausalResourceSubject(source: Record<string, unknown>, projected: Record<string, unknown>): void {
  projectedSubjects.set(projected, projectedSubjects.get(source) ?? digest(source));
}

export function issueCausalBasis(resource: unknown, profile: StructureDefinition, fhirVersion: string, settings?: unknown) {
  const subjectSha256 = resource && typeof resource === 'object' ? projectedSubjects.get(resource) ?? digest(resource) : digest(resource);
  return { subjectSha256, basisSha256: digest([fhirVersion, profile.url, profile.version ?? null,
    profileDefinitionSourceKey(profile) ?? profileDigest(profile), settings ?? null]) };
}

/** Fingerprints carry evidence identity only; clinical values never enter the serialized receipt. */
export function annotateIssueCausalEvidence(issues: ValidationIssue[], basis: ReturnType<typeof issueCausalBasis>, depth = 0): ValidationIssue[] {
  return issues.map(issue => {
    if (readIssueCausalEvidence(issue) || !issue.code || typeof issue.details === 'string') return issue;
    const { causalDependency: dependency, ...assertionDetails } = issue.details ?? {};
    let establishedDependency = isDependency(dependency) ? dependency : undefined;
    const pending = establishedDependency && pendingDependencies.get(establishedDependency);
    if (pending && depth < 32) {
      establishedDependency = causalDependency(establishedDependency!.relation,
        annotateIssueCausalEvidence(pending.issues, basis, depth + 1), establishedDependency!.alternatives);
      establishedDependency.complete &&= pending.eligible;
    }
    const witness: IssueCausalEvidence = { version: 1, ...basis,
      assertionId: digest([basis, issue.code, issue.ruleId ?? null, issue.path ?? '', issue.profile ?? null,
        issue.severity, assertionDetails]),
      code: issue.code, path: issue.path ?? '',
      ...(issue.profile ? { profile: issue.profile } : {}), ...(issue.ruleId ? { ruleId: issue.ruleId } : {}),
      ...(establishedDependency ? { dependency: establishedDependency } : {}),
    };
    return { ...issue, details: { ...assertionDetails, causalEvidence: witness } };
  });
}

export function readIssueCausalEvidence(issue: ValidationIssue): IssueCausalEvidence | undefined {
  const value = typeof issue.details === 'object' && issue.details !== null ? issue.details.causalEvidence : undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const candidate = value as Record<string, unknown>;
  return candidate.version === 1 && ['assertionId', 'subjectSha256', 'basisSha256'].every(key =>
    typeof candidate[key] === 'string' && /^[a-f0-9]{64}$/.test(candidate[key] as string))
    && typeof candidate.code === 'string' && typeof candidate.path === 'string' ? value as IssueCausalEvidence : undefined;
}

export function causalDependency(relation: IssueCausalDependency['relation'], issues: ValidationIssue[],
  alternatives?: IssueCausalDependency['alternatives']): IssueCausalDependency {
  const causes = new Map<string, IssueCauseWitness>();
  let complete = issues.length > 0;
  for (const issue of issues) {
    const evidence = readIssueCausalEvidence(issue);
    if (!evidence) { complete = false; continue; }
    if (evidence.dependency?.complete && evidence.dependency.causes.length) {
      for (const cause of evidence.dependency.causes) causes.set(cause.assertionId, cause);
      continue;
    }
    if (evidence.dependency) complete = false;
    const { assertionId, subjectSha256, basisSha256, code, path, profile, ruleId } = evidence;
    causes.set(assertionId, { assertionId, subjectSha256, basisSha256, code, path, profile, ruleId });
  }
  if (causes.size > 128) complete = false;
  const result = { relation, complete, causes: [...causes.values()].slice(0, 128), ...(alternatives ? { alternatives } : {}) };
  if (!complete) pendingDependencies.set(result, { issues, eligible: issues.length > 0 && issues.length <= 128
    && (!alternatives || alternatives.every(choice => choice.assertionIds.length > 0)) });
  return result;
}

function isDependency(value: unknown): value is IssueCausalDependency {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && typeof Reflect.get(value, 'relation') === 'string' && Array.isArray(Reflect.get(value, 'causes'));
}
