import type { ValidationIssue } from '@records-fhir/validation-types';

/**
 * Tracks active `(ResourceType/id, canonical)` frames on the current profile
 * conformance stack so circular reference chains do not blame valid
 * downstream targets for an ancestor resource's own errors.
 */
export interface ProfileConformanceCycleTracker {
  readonly active: Set<string>;
  hits: number;
}

export function createProfileConformanceCycleTracker(): ProfileConformanceCycleTracker {
  return { active: new Set<string>(), hits: 0 };
}

export function profileConformanceCycleKey(
  resource: unknown,
  profileUrl: string | undefined,
): string | undefined {
  if (!resource || typeof resource !== 'object' || Array.isArray(resource) || !profileUrl) return undefined;
  const record = resource as Record<string, unknown>;
  if (typeof record.resourceType !== 'string' || !record.resourceType) return undefined;
  if (typeof record.id !== 'string' || !record.id) return undefined;
  const baseCanonical = profileUrl.split('|')[0];
  return baseCanonical ? `${record.resourceType}/${record.id}|${baseCanonical}` : undefined;
}

export async function runWithProfileConformanceCycle<T>(
  tracker: ProfileConformanceCycleTracker | undefined,
  resource: unknown,
  profileUrl: string | undefined,
  run: () => Promise<T>,
): Promise<{ shortCircuited: true } | { shortCircuited: false; result: T; cycleHitOccurred: boolean }> {
  const key = profileConformanceCycleKey(resource, profileUrl);
  if (!tracker || !key) {
    return { shortCircuited: false, result: await run(), cycleHitOccurred: false };
  }
  if (tracker.active.has(key)) {
    tracker.hits++;
    return { shortCircuited: true };
  }
  const hitsBefore = tracker.hits;
  tracker.active.add(key);
  try {
    const result = await run();
    return { shortCircuited: false, result, cycleHitOccurred: tracker.hits > hitsBefore };
  } finally {
    tracker.active.delete(key);
  }
}

export function createConformanceFailureEvidence() {
  const failures = new WeakMap<object, Map<string, Map<object | undefined, ValidationIssue[]>>>();
  return {
    read: (resource: object, profile: string, source?: object) => failures.get(resource)?.get(profile)?.get(source),
    delete: (resource: object, profile: string, source?: object) => failures.get(resource)?.get(profile)?.delete(source),
    record(resource: object, profile: string, source: object | undefined, issues: ValidationIssue[]) {
      const profiles = failures.get(resource) ?? new Map();
      const sources = profiles.get(profile) ?? new Map();
      sources.set(source, issues); profiles.set(profile, sources); failures.set(resource, profiles);
    },
  };
}

export function conformanceRootCauses(issue: ValidationIssue): string[] {
  if (!issue.details || typeof issue.details !== 'object') return issue.code ? [issue.code] : [];
  const nested = issue.details?.rootCauses ?? issue.details?.causes;
  return Array.isArray(nested) ? nested.filter((cause): cause is string => typeof cause === 'string').slice(0, 32)
    : issue.code ? [issue.code] : [];
}
