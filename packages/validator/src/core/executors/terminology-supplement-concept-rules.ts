import type { ValidationIssue } from '@records-fhir/validation-types';
import { createValidationIssue } from '../../issues/index.js';
import { extractReservedCodePatterns, resolveBaseCodeSystem } from '../../validators/codesystem-supplement-rules.js';
import type { TerminologyValidationPort } from './terminology-validation-port.js';

type FhirRecord = Record<string, unknown>;

/**
 * Validates that every concept declared in a CodeSystem supplement actually
 * exists in its base `supplements` CodeSystem (locally or via TX server),
 * skipping concepts that belong to a declared `reservedCodeSpace`.
 */
export async function validateCodeSystemSupplementConcepts(
  resource: unknown,
  valueSetValidator: TerminologyValidationPort,
  fhirVersion: 'R4' | 'R5' | 'R6',
): Promise<ValidationIssue[]> {
  const cs = toRecord(resource);
  if (cs?.resourceType !== 'CodeSystem') return [];
  const supplements = typeof cs.supplements === 'string' && cs.supplements ? cs.supplements : undefined;
  if (!supplements || !Array.isArray(cs.concept) || cs.concept.length === 0) return [];

  const [baseUrl, baseVersion] = splitCanonical(supplements);
  const selfUrl = typeof cs.url === 'string' ? splitCanonical(cs.url)[0] : undefined;
  if (selfUrl && selfUrl === baseUrl) return [];

  const lookup = valueSetValidator.getDefinitionLookup?.();
  const baseCs = lookup?.cache ? resolveBaseCodeSystem(supplements, lookup.cache) : undefined;
  const reservedPatterns = extractReservedCodePatterns(baseCs);

  const issues: ValidationIssue[] = [];
  for (const node of walkConcepts(cs.concept, 'CodeSystem.concept')) {
    const code = typeof node.concept.code === 'string' ? node.concept.code : undefined;
    if (!code) continue;
    if (reservedPatterns.some(regex => regex.test(code))) continue;
    const result = await valueSetValidator.validateCodeInCodeSystem(
      code, baseUrl, undefined, fhirVersion, baseVersion,
    );
    if (!result.valid && result.reason === 'code-unknown' && !result.incompleteCodeSystem) {
      issues.push(createValidationIssue({
        code: 'tx-codesystem-supplement-concept-unknown',
        path: node.path,
        resourceType: 'CodeSystem',
        customMessage:
          `The code '${code}' is not declared in the base CodeSystem ${supplements} ` +
          'so is not valid in the supplement',
        severityOverride: 'error',
        details: { code, system: baseUrl },
      }));
    }
  }
  return issues;
}

function walkConcepts(value: unknown, pathPrefix: string): Array<{ concept: FhirRecord; path: string }> {
  if (!Array.isArray(value)) return [];
  const out: Array<{ concept: FhirRecord; path: string }> = [];
  const stack: Array<{ value: unknown; path: string }> = [];
  for (let i = value.length - 1; i >= 0; i--) stack.push({ value: value[i], path: `${pathPrefix}[${i}]` });
  const seen = new WeakSet<object>();
  while (stack.length > 0) {
    const cur = stack.pop()!;
    const rec = toRecord(cur.value);
    if (!rec || seen.has(rec)) continue;
    seen.add(rec);
    out.push({ concept: rec, path: cur.path });
    const children = Array.isArray(rec.concept) ? rec.concept : [];
    for (let i = children.length - 1; i >= 0; i--) {
      stack.push({ value: children[i], path: `${cur.path}.concept[${i}]` });
    }
  }
  return out;
}

function splitCanonical(canonical: string): [string, string | undefined] {
  const idx = canonical.indexOf('|');
  return idx >= 0 ? [canonical.slice(0, idx), canonical.slice(idx + 1) || undefined] : [canonical, undefined];
}

function toRecord(value: unknown): FhirRecord | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as FhirRecord
    : undefined;
}
