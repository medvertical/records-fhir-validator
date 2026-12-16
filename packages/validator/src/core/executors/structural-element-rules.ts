import type { ElementDefinition, StructureDefinition } from '../structure-definition-types.js';
import { getCompiledProfilePlan } from '../compiled-profile-plan.js';
import { extractMinLength } from '../../validators/deep-profile-constraint-utils.js';
import { extractFixedValue, extractPatternValue, matchesPattern, valuesMatch } from '../../validators/slice-utils.js';

function elementRuleMatchesValue(elementDef: ElementDefinition, value: unknown): boolean {
  const fixed = extractFixedValue(elementDef);
  if (fixed !== undefined && !valuesMatch(value, fixed)) return false;

  const pattern = extractPatternValue(elementDef);
  if (pattern !== undefined && !matchesPattern(value, pattern)) return false;

  return fixed !== undefined || pattern !== undefined;
}

export function shouldSkipRulesForSiblingSliceTarget(
  elementDef: ElementDefinition,
  value: unknown,
  structureDef: StructureDefinition,
): boolean {
  if (!elementDef.id?.includes(':')) return false;
  if (elementRuleMatchesValue(elementDef, value)) return false;

  const plan = getCompiledProfilePlan(structureDef);
  const pathElements = plan.hasSnapshot ? plan.elementsListByPath.get(elementDef.path) : undefined;
  if (!pathElements) return false;

  for (const candidate of pathElements) {
    if (
      candidate !== elementDef &&
      candidate.id?.includes(':') &&
      (extractFixedValue(candidate) !== undefined || extractPatternValue(candidate) !== undefined) &&
      elementRuleMatchesValue(candidate, value)
    ) {
      return true;
    }
  }
  return false;
}

export function hasElementDefinitionRules(elementDef: ElementDefinition): boolean {
  return extractMinLength(elementDef) !== undefined || Object.keys(elementDef).some((key) =>
    key.startsWith('fixed') ||
    key.startsWith('pattern') ||
    key.startsWith('minValue') ||
    key.startsWith('maxValue') ||
    key === 'maxLength'
  );
}

export function shouldSkipSnapshotElement(elementDef: ElementDefinition, resourceType: string): boolean {
  if (elementDef.sliceName) return true;
  if (typeof elementDef.id === 'string' && elementDef.id.includes(':')) return true;

  const path = typeof elementDef.path === 'string' ? elementDef.path : '';

  if (resourceType === 'StructureDefinition') {
    return (
      path.startsWith('StructureDefinition.snapshot.element.') ||
      path.startsWith('StructureDefinition.differential.element.')
    );
  }

  if (resourceType === 'Bundle') {
    return /^Bundle\.entry\.resource\./.test(path);
  }

  if (resourceType === 'Parameters') {
    return /^Parameters\.parameter(\.part)*\.resource\./.test(path);
  }

  return false;
}
