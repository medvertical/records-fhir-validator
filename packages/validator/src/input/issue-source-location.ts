import type { ValidationIssueLocation } from '@records-fhir/validation-types';
import { buildJsonSourceMap, JsonSourceMap, visitJsonNumberTokens, type SourceRange } from '../core/json-source-map.js';
import { recordNumberSource, recordResourceRawFormat } from './fhir-xml-node-converter.js';
import type { FhirInputLimits, FhirInputLocation, ParsedFhirInput } from './fhir-xml-schema-cursor.js';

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
      const hit = Object.hasOwn(map, current) ? map[current] : undefined;
      if (hit) return { line: hit.line, column: hit.column };
      // Try stripping trailing [index] first (XML repeating elements may map with or without index)
      const withoutTrailingIndex = current.replace(/\[\d+\]$/, '');
      if (withoutTrailingIndex !== current && Object.hasOwn(map, withoutTrailingIndex)) {
        const idxHit = map[withoutTrailingIndex];
        return { line: idxHit.line, column: idxHit.column };
      }
      const lastDot = current.lastIndexOf('.');
      if (lastDot < 0) break;
      current = current.slice(0, lastDot);
    }
  }

  if (resourceType && Object.hasOwn(map, resourceType)) {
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

type JsonReviverContext = { source?: string };
const hasJsonReviverSource = JSON.parse('0', (_key, _value, context?: JsonReviverContext) => context?.source) === '0';

export function parseJsonWithNumberSources(source: string, limits?: FhirInputLimits): unknown {
  let parsed: unknown;
  if (!hasJsonReviverSource) {
    // Node 20 does not pass source text to the reviver.
    parsed = JSON.parse(source);
    if (parsed && typeof parsed === 'object' && limits) checkStructureLimits(parsed, limits);
    visitJsonNumberTokens(source, parsed, recordNumberSource);
  } else {
    parsed = JSON.parse(source, function (
      this: object, key: string, value: unknown, context?: JsonReviverContext,
    ): unknown {
      if (typeof value === 'number' && typeof context?.source === 'string') {
        recordNumberSource(this, key, context.source, value);
      }
      return value;
    });
  }
  recordResourceRawFormat(parsed, 'json');
  return parsed;
}

/** Keep raw JSON number tokens while exposing ordinary FHIR JSON numbers. */
export function parseFhirJson(source: string, limits: FhirInputLimits = {}): ParsedFhirInput {
  const maxBytes = limits.maxBytes ?? 20 * 1024 * 1024;
  if (typeof source !== 'string') throw new Error('FHIR JSON input must be a string');
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || Buffer.byteLength(source, 'utf8') > maxBytes) {
    throw new Error('FHIR JSON input exceeded byte limit');
  }
  const normalizedSource = source.replace(/^\uFEFF/, '');
  const resource = parseJsonWithNumberSources(normalizedSource, limits);
  if (!resource || typeof resource !== 'object' || Array.isArray(resource)
    || !('resourceType' in resource) || typeof resource.resourceType !== 'string' || !resource.resourceType.trim()) {
    throw new Error('FHIR JSON input must contain one resource object with resourceType');
  }
  checkStructureLimits(resource, limits);
  const jsonMap = buildJsonSourceMap(normalizedSource);
  const sourceMap = Object.create(null) as Record<string, FhirInputLocation>;
  sourceMap['resources[0]'] = { line: 1, column: 1 };
  for (const [pointer, range] of jsonMap.entries()) {
    const key = pointer ? `${resource.resourceType}.${pointer.replace(/\//g, '.')}` : resource.resourceType;
    sourceMap[key] = { line: range.start.line + 1, column: range.start.character + 1 };
  }
  return { format: 'json', resources: [resource as Record<string, unknown>], sourceMap };
}

export function checkStructureLimits(resource: object, limits: FhirInputLimits): number {
  const maxDepth = limits.maxDepth ?? 200;
  const maxNodes = limits.maxNodes ?? 1_000_000;
  if (![maxDepth, maxNodes].every(value => Number.isSafeInteger(value) && value > 0)) {
    throw new Error('FHIR JSON input limits must be positive integers');
  }
  const pending = [{ value: resource, depth: 0 }];
  let nodes = 0;
  while (pending.length) {
    const current = pending.pop()!;
    if (++nodes > maxNodes) throw new Error('FHIR JSON input exceeded node limit');
    if (current.depth >= maxDepth) throw new Error('FHIR JSON input exceeded depth limit');
    for (const value of Object.values(current.value)) {
      if (value && typeof value === 'object') pending.push({ value, depth: current.depth + 1 });
    }
  }
  return nodes;
}

const DEFAULT_MAX_BYTES = 100 * 1024 * 1024;
const DEFAULT_MAX_LINE_BYTES = 20 * 1024 * 1024;
const DEFAULT_MAX_RECORDS = 100_000;

function positiveLimit(value: number | undefined, fallback: number): number {
  return Number.isSafeInteger(value) && (value ?? 0) > 0 ? value as number : fallback;
}

export function parseFhirNdjson(
  source: string,
  limits: FhirInputLimits = {},
): ParsedFhirInput {
  const maxBytes = positiveLimit(limits.maxBytes, DEFAULT_MAX_BYTES);
  if (Buffer.byteLength(source, 'utf8') > maxBytes) {
    throw new Error('FHIR NDJSON input exceeded byte limit');
  }
  const maxLineBytes = positiveLimit(limits.maxLineBytes, DEFAULT_MAX_LINE_BYTES);
  const maxRecords = positiveLimit(limits.maxRecords, DEFAULT_MAX_RECORDS);
  const maxNodesTotal = limits.maxNodes !== undefined ? limits.maxNodes : 1_000_000;
  if (!Number.isSafeInteger(maxNodesTotal) || maxNodesTotal <= 0) {
    throw new Error('FHIR NDJSON input limits must be positive integers');
  }
  let remainingNodes = maxNodesTotal;
  const resources: Array<Record<string, unknown>> = [];
  const sourceMap = Object.create(null) as ParsedFhirInput['sourceMap'];
  const lines = source.replace(/^\uFEFF/, '').split(/\r?\n/);

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (!line.trim()) {
      if (index === lines.length - 1) continue;
      throw new Error(`FHIR NDJSON line ${index + 1} is empty`);
    }
    if (Buffer.byteLength(line, 'utf8') > maxLineBytes) {
      throw new Error(`FHIR NDJSON line ${index + 1} exceeded byte limit`);
    }
    if (resources.length >= maxRecords) {
      throw new Error('FHIR NDJSON input exceeded record limit');
    }
    let parsed: unknown;
    try {
      parsed = parseJsonWithNumberSources(line);
    } catch {
      throw new Error(`FHIR NDJSON line ${index + 1} is not valid JSON`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`FHIR NDJSON line ${index + 1} must contain a JSON object`);
    }
    const resource = parsed as Record<string, unknown>;
    if (typeof resource.resourceType !== 'string' || !resource.resourceType.trim()) {
      throw new Error(`FHIR NDJSON line ${index + 1} is missing resourceType`);
    }
    if (remainingNodes <= 0) {
      throw new Error('FHIR NDJSON input exceeded node limit');
    }
    const usedNodes = checkStructureLimits(resource, { ...limits, maxNodes: remainingNodes });
    remainingNodes -= usedNodes;
    const resourceIndex = resources.length;
    resources.push(resource);
    sourceMap[`resources[${resourceIndex}]`] = { line: index + 1, column: 1 };
  }

  if (resources.length === 0) {
    throw new Error('FHIR NDJSON input contains no resources');
  }
  return { format: 'ndjson', resources, sourceMap };
}
