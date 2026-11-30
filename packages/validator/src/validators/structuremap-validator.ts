/**
 * StructureMap Semantic Validator
 *
 * Enforces core StructureMap validation checks matching HL7's StructureMap validator:
 *  - `import` entries that are empty/null (with primitive extension only) or unresolvable
 *  - `group.input` parameters with missing/invalid `mode` or missing `type`
 *  - `group.rule.source.context` referencing an unknown/invalid source variable
 */

import type { ValidationIssue } from '@records-fhir/validation-types';
import { createValidationIssue } from '../issues/index.js';

type FhirRecord = Record<string, unknown>;
export type SupportingLookup = (resourceType: string, canonicalOrRef: string) => FhirRecord | null;

const VALID_INPUT_MODES = new Set(['source', 'target']);

export function validateStructureMap(
  resource: FhirRecord,
  lookupSupporting?: SupportingLookup,
): ValidationIssue[] {
  if (resource.resourceType !== 'StructureMap') return [];
  const issues: ValidationIssue[] = [];

  validateImports(resource, lookupSupporting, issues);
  validateGroups(resource, issues);
  return issues;
}

function validateImports(
  resource: FhirRecord,
  lookupSupporting: SupportingLookup | undefined,
  issues: ValidationIssue[],
): void {
  const imports = Array.isArray(resource.import) ? resource.import : [];
  for (let i = 0; i < imports.length; i++) {
    const entry = imports[i];
    if (entry === null || entry === undefined || entry === '') {
      issues.push(createValidationIssue({
        code: 'structuremap-import-empty',
        path: `StructureMap.import[${i}]`,
        resourceType: 'StructureMap',
        customMessage: `StructureMap.import[${i}] has no value, so it does not import any map`,
        severityOverride: 'warning',
      }));
      continue;
    }
    if (typeof entry === 'string') {
      const resolved = lookupSupporting?.('StructureMap', entry) ?? null;
      if (!resolved) {
        issues.push(createValidationIssue({
          code: 'structuremap-import-not-found',
          path: `StructureMap.import[${i}]`,
          resourceType: 'StructureMap',
          customMessage: `No maps were found to match ${entry} - validation may be wrong`,
          severityOverride: 'warning',
        }));
      }
    }
  }
}

function validateGroups(resource: FhirRecord, issues: ValidationIssue[]): void {
  const groups = records(resource.group);
  for (let gi = 0; gi < groups.length; gi++) {
    const group = groups[gi];
    const groupName = typeof group.name === 'string' ? group.name : '';
    const inputs = records(group.input);
    const validSourceNames = new Set<string>();

    for (let ii = 0; ii < inputs.length; ii++) {
      const input = inputs[ii];
      const inputName = typeof input.name === 'string' ? input.name : '';
      const mode = typeof input.mode === 'string' ? input.mode : undefined;
      const inputPath = `StructureMap.group[${gi}].input[${ii}]`;

      if (!mode || !VALID_INPUT_MODES.has(mode)) {
        issues.push(createValidationIssue({
          code: 'structuremap-input-mode-invalid',
          path: inputPath,
          resourceType: 'StructureMap',
          customMessage: `The group parameter ${inputName} mode ${mode ?? 'null'} isn't valid`,
          severityOverride: 'error',
        }));
        continue;
      }

      if (mode === 'source' && inputName) {
        validSourceNames.add(inputName);
      }

      if (typeof input.type !== 'string' || input.type.length === 0) {
        issues.push(createValidationIssue({
          code: 'structuremap-input-no-type',
          path: inputPath,
          resourceType: 'StructureMap',
          customMessage: `Group ${groupName} parameter ${inputName} has no type, so the paths cannot be validated`,
          severityOverride: 'warning',
        }));
      }
    }

    validateRules(records(group.rule), `StructureMap.group[${gi}]`, validSourceNames, issues);
  }
}

function validateRules(
  rules: FhirRecord[],
  parentPath: string,
  knownSources: ReadonlySet<string>,
  issues: ValidationIssue[],
): void {
  for (let ri = 0; ri < rules.length; ri++) {
    const rule = rules[ri];
    const rulePath = `${parentPath}.rule[${ri}]`;
    const ruleScope = new Set(knownSources);
    const sources = records(rule.source);
    for (let si = 0; si < sources.length; si++) {
      const src = sources[si];
      const ctx = typeof src.context === 'string' ? src.context : undefined;
      if (ctx && !ruleScope.has(ctx)) {
        issues.push(createValidationIssue({
          code: 'structuremap-source-context-unknown',
          path: `${rulePath}.source[${si}]`,
          resourceType: 'StructureMap',
          customMessage: `The source context ${ctx} is not known at this point`,
          severityOverride: 'error',
        }));
      }
      if (typeof src.variable === 'string' && src.variable) {
        ruleScope.add(src.variable);
      }
    }
    const nested = records(rule.rule);
    if (nested.length > 0) {
      validateRules(nested, rulePath, ruleScope, issues);
    }
  }
}

function records(value: unknown): FhirRecord[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function isRecord(value: unknown): value is FhirRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
