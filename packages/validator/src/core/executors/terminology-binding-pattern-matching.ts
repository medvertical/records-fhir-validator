import type { ElementDefinition } from '../structure-definition-types.js';
import { matchesPattern } from '../../validators/slice-utils.js';

export function codingMatchesPattern(coding: unknown, pattern: Record<string, unknown>): boolean {
  if (!coding || typeof coding !== 'object' || Array.isArray(coding)) return false;
  const candidate = coding as Record<string, unknown>;
  return Object.entries(pattern).every(([key, value]) => candidate[key] === value);
}

export function codeableConceptMatchesPattern(value: unknown, pattern: Record<string, unknown>): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;

  return Object.entries(pattern).every(([key, expected]) => {
    if (key === 'coding' && Array.isArray(expected)) {
      const candidateCodings = Array.isArray(candidate.coding) ? candidate.coding : [];
      return expected.every(patternCoding =>
        candidateCodings.some(candidateCoding =>
          codingMatchesPattern(candidateCoding, patternCoding as Record<string, unknown>),
        ),
      );
    }
    return candidate[key] === expected;
  });
}

export function elementMatchesOwnPattern(elementDef: ElementDefinition, value: unknown): boolean {
  const patternOrFixed = getPatternOrFixedValue(elementDef);
  if (patternOrFixed !== undefined) return matchesPattern(value, patternOrFixed);

  const patternCoding = (elementDef as ElementDefinition & { patternCoding?: Record<string, unknown> }).patternCoding;
  if (patternCoding) return codingMatchesPattern(value, patternCoding);

  const patternCodeableConcept = (
    elementDef as ElementDefinition & { patternCodeableConcept?: Record<string, unknown> }
  ).patternCodeableConcept;
  return patternCodeableConcept
    ? codeableConceptMatchesPattern(value, patternCodeableConcept)
    : false;
}

export function getPatternOrFixedValue(elementDef: ElementDefinition): unknown {
  const candidate = elementDef as ElementDefinition & Record<string, unknown>;
  if (candidate.pattern !== undefined) return candidate.pattern;
  if (candidate.fixed !== undefined) return candidate.fixed;
  for (const key of Object.keys(candidate)) {
    if ((key.startsWith('pattern') || key.startsWith('fixed')) && key !== 'pattern' && key !== 'fixed') {
      return candidate[key];
    }
  }
  return undefined;
}

export function getValueAtRelativePath(value: unknown, path: string): unknown {
  if (!path || path === '$this') return value;
  if (!value || typeof value !== 'object') return undefined;

  let current: unknown = value;
  for (const part of path.split('.')) {
    if (!current || typeof current !== 'object') return undefined;
    const object = current as Record<string, unknown>;
    if (part.includes('[x]')) {
      const choicePrefix = part.replace('[x]', '');
      current = Object.entries(object).find(([key]) =>
        key.startsWith(choicePrefix) &&
        key.length > choicePrefix.length &&
        key.charAt(choicePrefix.length) === key.charAt(choicePrefix.length).toUpperCase()
      )?.[1];
    } else {
      current = object[part];
    }
  }
  return current;
}

export function elementMatchesSliceChildConstraints(
  value: unknown,
  elementDef: ElementDefinition,
  constraints: readonly ElementDefinition[],
): boolean {
  if (constraints.length === 0 || !elementDef.id) return false;

  const prefix = `${elementDef.id}.`;
  const direct: ElementDefinition[] = [];
  const byNestedSlice = new Map<string, { arrayRelPath: string; leafConstraints: Array<{ relPath: string; expected: unknown }> }>();

  for (const constraint of constraints) {
    const relativeId = constraint.id!.substring(prefix.length);
    const colonAt = relativeId.lastIndexOf(':');
    if (colonAt < 0) {
      direct.push(constraint);
      continue;
    }
    const dotAfterSlice = relativeId.indexOf('.', colonAt);
    const nestedSliceId = dotAfterSlice < 0 ? relativeId : relativeId.slice(0, dotAfterSlice);
    const arrayRelPath = nestedSliceId.split('.').map(seg => seg.split(':')[0]).join('.');
    const leafRelPath = dotAfterSlice < 0 ? '' : relativeId.slice(dotAfterSlice + 1).split('.').map(seg => seg.split(':')[0]).join('.');
    const bucket = byNestedSlice.get(nestedSliceId) ?? { arrayRelPath, leafConstraints: [] };
    bucket.leafConstraints.push({ relPath: leafRelPath, expected: getPatternOrFixedValue(constraint) });
    byNestedSlice.set(nestedSliceId, bucket);
  }

  const directOk = direct.every(constraint => {
    const relativePath = constraint.id!.substring(prefix.length);
    return matchesPattern(getValueAtRelativePath(value, relativePath), getPatternOrFixedValue(constraint));
  });
  if (!directOk) return false;

  for (const { arrayRelPath, leafConstraints } of byNestedSlice.values()) {
    const raw = getValueAtRelativePath(value, arrayRelPath);
    const items = Array.isArray(raw) ? raw : raw !== undefined ? [raw] : [];
    const matched = items.some(item => leafConstraints.every(({ relPath, expected }) =>
      matchesPattern(relPath ? getValueAtRelativePath(item, relPath) : item, expected)));
    if (!matched) return false;
  }
  return true;
}
