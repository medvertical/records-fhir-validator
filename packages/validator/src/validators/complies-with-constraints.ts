import type { DiffElement } from './complies-with-element-rules.js';
import type { ComplianceReason } from './complies-with-result.js';

type Constraint = NonNullable<DiffElement['constraint']>[number];
const SIMPLE_EXISTS = /^(?:[A-Za-z][\w]*(?:\.[A-Za-z][\w]*)*|extension\('[^']+'\))\.exists\(\)$/;

export function constraintReasons(
  path: string, base: DiffElement, derived: DiffElement, derivedIndex: ReadonlyMap<string, DiffElement>,
): ComplianceReason[] {
  const claimed = Array.isArray(base.constraint) ? base.constraint : [];
  const actual = Array.isArray(derived.constraint) ? derived.constraint : [];
  const reasons: ComplianceReason[] = [];

  const conflicting = new Set([...conflictingConstraintKeys(claimed), ...conflictingConstraintKeys(actual)]);
  for (const key of conflicting) {
    reasons.push({ code: 'cw-constraint-key-conflict', status: 'unknown', path,
      message: `The constraint '${key}' at ${path} has multiple expressions or severities under one key` });
  }

  for (const rule of claimed) {
    if (!rule?.key || conflicting.has(rule.key)) continue;
    const sameKey = actual.find(candidate => candidate?.key === rule.key);
    const applicable = actual.filter(candidate => candidate && (!candidate.key || !conflicting.has(candidate.key))
      && (rule.severity !== 'error' || candidate.severity === 'error'));
    const expectedBranches = presenceBranches(rule.expression);
    if (applicable.some(candidate => rule.expression && (
      candidate.expression === rule.expression || impliesPresence(candidate, expectedBranches)
    ))) continue;
    if (expectedBranches?.some(branch => {
      const child = branch.slice(0, -'.exists()'.length);
      const element = derivedIndex.get(`${derived.id ?? derived.path}.${child}`);
      return /^[A-Za-z][\w]*$/.test(child) && (element?.min ?? 0) > 0 && element?.max !== '0';
    })) continue;

    if (!sameKey) {
      reasons.push({ code: 'cw-constraint-missing', status: 'fail', path,
        message: `The constraint '${rule.expression || rule.key}' is defined in the claimed profile, but missing` });
    } else if (rule.severity === 'error' && sameKey.severity === 'warning') {
      reasons.push({ code: 'cw-constraint-weakened', status: 'fail', path,
        message: `The constraint '${rule.key}' at ${path} was reduced from error to warning` });
    } else if (sameKey.expression !== rule.expression || !rule.expression) {
      const alternatives = presenceBranches(sameKey.expression);
      const broadened = Boolean(expectedBranches && alternatives
        && expectedBranches.every(branch => alternatives.includes(branch))
        && alternatives.some(branch => !expectedBranches.includes(branch)));
      reasons.push({ code: 'cw-constraint-expression-changed', status: broadened ? 'fail' : 'unknown', path,
        message: `The constraint '${rule.key}' at ${path} changed from '${rule.expression ?? ''}' to '${sameKey.expression ?? ''}'` });
    }
  }
  return reasons;
}

export function conflictingConstraintKeys(constraints: readonly Constraint[]): Set<string> {
  const signatures = new Map<string, string>();
  const conflicts = new Set<string>();
  for (const rule of constraints) {
    if (!rule?.key) continue;
    const signature = JSON.stringify([rule.expression, rule.severity]);
    const previous = signatures.get(rule.key);
    if (previous !== undefined && previous !== signature) conflicts.add(rule.key);
    signatures.set(rule.key, signature);
  }
  return conflicts;
}

export function hasAdditionalInvariant(element: DiffElement, comparable: DiffElement | undefined): boolean {
  const actual = Array.isArray(comparable?.constraint) ? comparable.constraint : [];
  return Array.isArray(element.constraint) && element.constraint.some(rule => rule?.key
    && rule.key !== 'ele-1' && rule.key !== 'ext-1'
    && !actual.some(candidate => candidate?.expression === rule.expression
      && Boolean(rule.expression) && (rule.severity !== 'error' || candidate.severity === 'error')));
}

function impliesPresence(candidate: Constraint, expected: string[] | undefined): boolean {
  const branches = presenceBranches(candidate.expression);
  return Boolean(expected && branches?.every(branch => expected.includes(branch)));
}

function presenceBranches(expression: string | undefined): string[] | undefined {
  const branches = expression?.trim().split(/\s+or\s+/);
  return branches?.every(branch => SIMPLE_EXISTS.test(branch)) ? branches : undefined;
}
