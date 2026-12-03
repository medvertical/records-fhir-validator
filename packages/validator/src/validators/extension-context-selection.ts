import type { ElementDefinition } from '../core/structure-definition-types.js';
import { getValidationTargets } from '../business-rules/element-validation-targets.js';
import { createSliceDefinitionMatcher } from './constraint-slice-targets.js';
import type { ExtensionDefinition } from './extension-types.js';

export function selectDefinitionsForResourceContext(
  candidatesByUrl: Map<string, ExtensionDefinition[]>,
  elements: ElementDefinition[],
  resource: unknown,
): Map<string, ExtensionDefinition> {
  const selected = new Map<string, ExtensionDefinition>();
  const sliceCandidates = elements.filter(candidate =>
    Boolean(candidate.sliceName) && typeof candidate.id === 'string');
  const matchesSlice = sliceCandidates.length > 0 ? createSliceDefinitionMatcher(elements) : null;

  for (const [url, candidates] of candidatesByUrl.entries()) {
    const matching = matchesSlice
      ? candidates.filter(candidate => definitionMatchesResourceContext(candidate, sliceCandidates, matchesSlice, resource))
      : candidates;
    const chosen = matching[matching.length - 1];
    if (chosen) selected.set(url, chosen);
  }

  return selected;
}

function definitionMatchesResourceContext(
  definition: ExtensionDefinition,
  sliceCandidates: ElementDefinition[],
  matchesSlice: ReturnType<typeof createSliceDefinitionMatcher>,
  resource: unknown,
): boolean {
  if (!definition.elementId) return true;

  const sliceAncestors = sliceCandidates.filter(candidate =>
    candidate.id !== definition.elementId &&
    definition.elementId!.startsWith(`${candidate.id}.`),
  );
  if (sliceAncestors.length === 0) return true;

  return sliceAncestors.every(slice => {
    const targets = getValidationTargets(resource, slice.path);
    return targets.some(target =>
      matchesSlice(target.value, slice, { resource, target }),
    );
  });
}
