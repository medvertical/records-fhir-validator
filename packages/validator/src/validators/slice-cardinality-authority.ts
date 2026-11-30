import type { ValidationIssue } from '@records-fhir/validation-types';
import type { StructureDefinition } from '../core/structure-definition-types.js';
import { createValidationIssue } from '../issues/index.js';
import { resourceTypeFromPath } from './slicing-content-rules.js';

export function buildInvalidSliceCardinalityIssues(options: { slices: readonly { sliceName?: string; min?: number; max?: string }[]; profile?: StructureDefinition; elementPath: string }): ValidationIssue[] {
  return options.slices.filter(hasContradictorySliceCardinality).map(slice => createValidationIssue({
    code: 'profile-slice-validation-error',
    path: options.elementPath,
    profile: options.profile?.version ? `${options.profile.url}|${options.profile.version}` : options.profile?.url,
    resourceType: resourceTypeFromPath(options.elementPath),
    severityOverride: 'information',
    customMessage: `Slice '${slice.sliceName}' has an inconsistent profile definition: minimum ${slice.min} `
      + `exceeds maximum ${slice.max}. Its cardinality could not be verified.`,
    details: { reason: 'inconsistent-slice-cardinality', sliceName: slice.sliceName, min: slice.min, max: slice.max,
      checkOutcome: 'unverified', validationComplete: false, validationStatus: 'incomplete' },
  }));
}

export function hasContradictorySliceCardinality(slice: { min?: number; max?: string } | undefined): boolean {
  // An unsatisfiable profile bound cannot prove that the resource has too few or too many values.
  return typeof slice?.min === 'number' && typeof slice.max === 'string'
    && /^\d+$/.test(slice.max) && Number.isSafeInteger(Number(slice.max)) && slice.min > Number(slice.max);
}

/** Missing slicing declarations must not hide contradictory publisher metadata. */
export function buildOrphanSliceCardinalityIssues(profile: StructureDefinition, paths?: ReadonlySet<string>): ValidationIssue[] {
  const elements = profile.snapshot?.element ?? [];
  const declarations = new Set(elements.filter(element => element.slicing).map(element => element.path));
  return elements.filter(element => element.sliceName && hasContradictorySliceCardinality(element)
    && !declarations.has(element.path) && (!paths || paths.has(element.path)))
    .flatMap(element => buildInvalidSliceCardinalityIssues({ slices: [element], profile, elementPath: element.path }));
}
