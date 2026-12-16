import type { ValidationIssue } from '@records-fhir/validation-types';
import type { StructureDefinition } from '../core/structure-definition-types.js';
import { codeSystemCanonicalsEquivalent } from './code-system-canonical-aliases.js';
import { hasUnknownTerminologyModifiers } from './valueset-concept-filter-membership.js';
import { assessTerminologyLabels } from './valueset-display-authority.js';
import type { CodeInfo } from './valueset-display-utils.js';
import type { ValueSet, ValueSetExpansionContains } from './valueset-types.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Resolves a `#id` canonical ValueSet reference from `StructureDefinition.contained`.
 */
export function resolveContainedValueSet(
  structureDef: (Pick<StructureDefinition, 'url'> & { contained?: unknown[] }) | undefined,
  valueSetRef: string | undefined,
): ValueSet | null {
  if (!structureDef || typeof valueSetRef !== 'string' || !valueSetRef.startsWith('#')) return null;
  const targetId = valueSetRef.slice(1).split('|')[0];
  if (!targetId) return null;

  const contained = (structureDef as { contained?: unknown[] }).contained;
  if (!Array.isArray(contained)) return null;

  for (const item of contained) {
    if (isRecord(item) && item.resourceType === 'ValueSet' && item.id === targetId) {
      return item as unknown as ValueSet;
    }
  }
  return null;
}

/**
 * Finds a code entry inside a `ValueSet.expansion.contains` tree.
 */
export function matchValueSetExpansionContains(
  valueSet: ValueSet,
  system: string | undefined,
  code: string,
  allowMissingSystem = false,
): ValueSetExpansionContains | null {
  const roots = valueSet.expansion?.contains;
  if (!Array.isArray(roots)) return null;

  const search = (entries: ValueSetExpansionContains[]): ValueSetExpansionContains | null => {
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue;
      if (entry.code === code) {
        if (!system) {
          if (allowMissingSystem || !entry.system) return entry;
        } else if (!entry.system || codeSystemCanonicalsEquivalent(entry.system, system)) {
          return entry;
        }
      }
      if (Array.isArray(entry.contains) && entry.contains.length > 0) {
        const nested = search(entry.contains);
        if (nested) return nested;
      }
    }
    return null;
  };

  return search(roots);
}

/**
 * Checks whether an explicit `ValueSet.expansion.contains` entry authorizes the
 * provided display via `contains.display` or `contains.designation[].value`.
 */
export function matchesValueSetExpansionDisplay(
  valueSet: ValueSet,
  codeInfo: CodeInfo,
  displayLanguage?: string,
): boolean {
  if (!codeInfo.display) return false;
  const expansion = valueSet.expansion;
  if (!expansion?.contains?.length || hasUnknownTerminologyModifiers(valueSet) || hasUnknownTerminologyModifiers(expansion)) {
    return false;
  }

  const entry = matchValueSetExpansionContains(valueSet, codeInfo.system, codeInfo.code, !codeInfo.system);
  if (!entry || hasUnknownTerminologyModifiers(entry)) return false;

  const labels: Array<{ value: string; language?: string }> = [];
  if (typeof entry.display === 'string' && entry.display.length > 0) {
    labels.push({ value: entry.display, language: valueSet.language });
  }
  if (Array.isArray(entry.designation)) {
    for (const designation of entry.designation) {
      if (
        designation
        && typeof designation.value === 'string'
        && designation.value.length > 0
        && !hasUnknownTerminologyModifiers(designation)
      ) {
        labels.push({
          value: designation.value,
          language: typeof designation.language === 'string' ? designation.language : valueSet.language,
        });
      }
    }
  }
  if (labels.length === 0) return false;

  return assessTerminologyLabels(codeInfo, labels, codeInfo.display, displayLanguage, entry.display).outcome === 'accepted';
}

/**
 * Validates code membership against a contained ValueSet's `expansion` or simple `compose`.
 */
export function validateContainedValueSetMembership(
  valueSet: ValueSet,
  codeInfo: { system?: string; code: string },
  allowMissingSystem = false,
): 'valid' | 'invalid' | 'unverified' {
  if (valueSet.expansion?.contains) {
    return matchValueSetExpansionContains(valueSet, codeInfo.system, codeInfo.code, allowMissingSystem)
      ? 'valid'
      : 'invalid';
  }
  const compose = valueSet.compose;
  if (!compose?.include?.length || compose.exclude?.length || hasUnknownTerminologyModifiers(valueSet) || hasUnknownTerminologyModifiers(compose)) {
    return 'unverified';
  }

  for (const include of compose.include) {
    if (!include || include.filter?.length || include.valueSet?.length || !Array.isArray(include.concept)) {
      return 'unverified';
    }
    const systemMatch = !codeInfo.system
      ? (allowMissingSystem || !include.system)
      : (!include.system || codeSystemCanonicalsEquivalent(include.system, codeInfo.system));
    if (systemMatch && include.concept.some(concept => concept?.code === codeInfo.code)) {
      return 'valid';
    }
  }
  return 'invalid';
}

/**
 * Drops standalone CodeSystem display mismatches/unverified warnings when a bound
 * ValueSet's explicit `expansion.contains` authorizes that display or designation.
 */
export function filterExpansionAuthorizedDisplayIssues(
  issues: ValidationIssue[],
  boundValueSet: ValueSet | null | undefined,
  displayLanguage?: string,
): ValidationIssue[] {
  if (!boundValueSet || !boundValueSet.expansion?.contains?.length || issues.length === 0) return issues;
  return issues.filter(issue => {
    if (issue.code !== 'terminology-display-mismatch' && issue.code !== 'terminology-display-unverified') {
      return true;
    }
    const details = issue.details;
    if (!details || typeof details !== 'object') return true;
    const code = typeof details.code === 'string' ? details.code : undefined;
    const system = typeof details.system === 'string' ? details.system : undefined;
    const display = typeof details.display === 'string' ? details.display : undefined;
    if (!code || !display) return true;
    return !matchesValueSetExpansionDisplay(boundValueSet, { code, system, display }, displayLanguage);
  });
}

function normalizeElementPathForBinding(path: string): string {
  return path.replace(/\[\d+\]/g, '');
}

/**
 * Filters standalone CodeSystem display mismatches anywhere under elements bound
 * to a contained ValueSet whose `expansion.contains` explicitly authorizes that label.
 */
export function filterStructureContainedDisplayIssues(
  issues: ValidationIssue[],
  structureDef: StructureDefinition | undefined,
  displayLanguage?: string,
): ValidationIssue[] {
  if (!structureDef || issues.length === 0) return issues;
  const elements = [
    ...(structureDef.snapshot?.element ?? []),
    ...(structureDef.differential?.element ?? []),
  ];
  const boundEntries: Array<{ path: string; valueSet: ValueSet }> = [];
  for (const elem of elements) {
    if (!elem?.path || !elem.binding?.valueSet?.startsWith('#')) continue;
    const vs = resolveContainedValueSet(structureDef, elem.binding.valueSet);
    if (vs?.expansion?.contains?.length) boundEntries.push({ path: elem.path, valueSet: vs });
  }
  if (boundEntries.length === 0) return issues;

  return issues.filter(issue => {
    if (issue.code !== 'terminology-display-mismatch' && issue.code !== 'terminology-display-unverified') {
      return true;
    }
    const details = issue.details;
    if (!details || typeof details !== 'object') return true;
    const code = typeof details.code === 'string' ? details.code : undefined;
    const system = typeof details.system === 'string' ? details.system : undefined;
    const display = typeof details.display === 'string' ? details.display : undefined;
    if (!code || !display || typeof issue.path !== 'string') return true;

    const normIssuePath = normalizeElementPathForBinding(issue.path);
    const matching = boundEntries.find(entry =>
      normIssuePath === `${entry.path}.display`
      || normIssuePath === `${entry.path}.coding.display`,
    );
    if (!matching) return true;
    return !matchesValueSetExpansionDisplay(matching.valueSet, { code, system, display }, displayLanguage);
  });
}
