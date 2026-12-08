import type { ValidationIssueLocation } from '@records-fhir/validation-types';
import { JsonSourceMap, type SourceRange } from '../core/json-source-map.js';
import type { FhirInputLocation } from './fhir-input-types.js';

export type IssueSourceMap = JsonSourceMap | Record<string, FhirInputLocation>;

/**
 * Convert a FHIR validation path (e.g. `Patient.name[0].given[1]` or
 * `Observation.component:systolic[0].valueQuantity`) into the slash-separated
 * JSON pointer path used by `JsonSourceMap` (e.g. `name/0/given/1`).
 */
export function fhirPathToJsonPointer(fhirPath: string, resourceType?: string): string {
  let normalized = fhirPath.trim();
  if (!normalized || normalized === '<resource>') return '';

  if (resourceType) {
    if (normalized === resourceType) return '';
    if (normalized.startsWith(`${resourceType}.`)) {
      normalized = normalized.slice(resourceType.length + 1);
    }
  } else {
    // Strip leading capitalized FHIR ResourceType segment when present.
    const dotIndex = normalized.indexOf('.');
    if (dotIndex > 0 && /^[A-Z][A-Za-z0-9]+$/.test(normalized.slice(0, dotIndex))) {
      normalized = normalized.slice(dotIndex + 1);
    } else if (/^[A-Z][A-Za-z0-9]+$/.test(normalized)) {
      return '';
    }
  }

  if (!normalized) return '';

  const segments: string[] = [];
  for (const rawPart of normalized.split('.')) {
    if (!rawPart) continue;
    // Strip slice qualifier like `component:systolic[0]` -> `component[0]`
    const withoutSlice = rawPart.replace(/:[^[\].]+/g, '');
    const bracketMatch = /^([^[]+)((?:\[\d+\])+)$/.exec(withoutSlice);
    if (bracketMatch) {
      const [, field, brackets] = bracketMatch;
      if (field) segments.push(field);
      const indexMatches = brackets.match(/\d+/g);
      if (indexMatches) segments.push(...indexMatches);
    } else {
      segments.push(withoutSlice);
    }
  }
  return segments.join('/');
}

function sourceRangeToLocation(range: SourceRange, lineOffset = 0): ValidationIssueLocation {
  return {
    line: range.start.line + 1 + lineOffset,
    column: range.start.character + 1,
    endLine: range.end.line + 1 + lineOffset,
    endColumn: range.end.character + 1,
  };
}

function lookupXmlLocation(
  fhirPath: string,
  resourceType: string | undefined,
  map: Record<string, FhirInputLocation>,
): ValidationIssueLocation | undefined {
  const trimmed = fhirPath.trim();
  const candidates: string[] = [];
  if (trimmed) {
    candidates.push(trimmed);
    const unsliced = trimmed.replace(/:[^[\].]+/g, '');
    if (unsliced !== trimmed) candidates.push(unsliced);
    if (resourceType && !trimmed.startsWith(`${resourceType}.`) && trimmed !== resourceType) {
      candidates.push(`${resourceType}.${unsliced}`);
    }
  }

  for (const candidate of candidates) {
    let current = candidate;
    while (current) {
      const hit = map[current];
      if (hit) return { line: hit.line, column: hit.column };
      // Try stripping trailing [index] first (XML repeating elements may map with or without index)
      const withoutTrailingIndex = current.replace(/\[\d+\]$/, '');
      if (withoutTrailingIndex !== current && map[withoutTrailingIndex]) {
        const idxHit = map[withoutTrailingIndex];
        return { line: idxHit.line, column: idxHit.column };
      }
      const lastDot = current.lastIndexOf('.');
      if (lastDot < 0) break;
      current = current.slice(0, lastDot);
    }
  }

  if (resourceType && map[resourceType]) {
    const rootHit = map[resourceType];
    return { line: rootHit.line, column: rootHit.column };
  }
  return undefined;
}

export function resolveIssueSourceLocation(
  path: string | undefined,
  resourceType: string | undefined,
  sourceMap: IssueSourceMap | undefined,
  lineOffset = 0,
): ValidationIssueLocation | undefined {
  if (!sourceMap) return undefined;
  const effectivePath = typeof path === 'string' ? path : '';

  if (sourceMap instanceof JsonSourceMap) {
    const pointer = fhirPathToJsonPointer(effectivePath, resourceType);
    const range = sourceMap.lookup(pointer);
    return range ? sourceRangeToLocation(range, lineOffset) : undefined;
  }

  return lookupXmlLocation(effectivePath, resourceType, sourceMap);
}

export function attachSourceLocationsToIssues<
  T extends { path?: unknown; sourceLocation?: ValidationIssueLocation },
>(
  issues: T[],
  resourceType: string | undefined,
  sourceMap: IssueSourceMap | undefined,
  lineOffset = 0,
): T[] {
  if (!sourceMap || issues.length === 0) return issues;
  return issues.map(issue => {
    if (issue.sourceLocation) return issue;
    const path = typeof issue.path === 'string' ? issue.path : undefined;
    const sourceLocation = resolveIssueSourceLocation(path, resourceType, sourceMap, lineOffset);
    return sourceLocation ? { ...issue, sourceLocation } : issue;
  });
}
