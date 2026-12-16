import type { ValidationIssue } from '@records-fhir/validation-types';
import { createValidationIssue } from '../issues/index.js';
import type { ExtensionDefinition } from './extension-types.js';

export function checkExtensionPathCardinality(
  elementPath: string,
  definitionsByUrl: Map<string, ExtensionDefinition>,
  counts: Map<string, number>,
  profileUrl: string,
  resourceType = 'Unknown',
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];

  for (const [url, def] of definitionsByUrl.entries()) {
    const count = counts.get(url) ?? 0;

    if (def.min > 0 && count < def.min) {
      issues.push(createValidationIssue({
        code: 'profile-extension-min-cardinality',
        path: elementPath,
        resourceType,
        profile: profileUrl,
        messageParams: { url, found: count, min: def.min },
        target: {
          path: elementPath,
          elementId: elementPath,
          extensionUrl: url,
        },
      }));
    }

    if (def.max !== '*') {
      const maxNum = parseInt(def.max, 10);
      if (!Number.isNaN(maxNum) && count > maxNum) {
        issues.push(createValidationIssue({
          code: 'profile-extension-max-cardinality',
          path: elementPath,
          resourceType,
          profile: profileUrl,
          messageParams: { url, found: count, max: def.max },
          target: {
            path: elementPath,
            elementId: elementPath,
            extensionUrl: url,
          },
        }));
      }
    }
  }

  return issues;
}

/**
 * Multiple slices on the same extension path may share one canonical extension
 * URL (for example ISO 3166 vs. Anlage 8 codedString country extensions). Sum
 * their bounds for aggregate URL cardinality checks so sibling slices do not
 * trip a single slice's `max: 1` limit.
 */
export function mergeSameUrlExtensionCardinality(definitions: readonly ExtensionDefinition[]): ExtensionDefinition {
  if (definitions.length === 1) return definitions[0];
  let min = 0;
  let maxSum: number | '*' = 0;
  for (const def of definitions) {
    min += def.min;
    if (maxSum === '*') continue;
    if (def.max === '*') {
      maxSum = '*';
      continue;
    }
    const parsed = parseInt(def.max, 10);
    maxSum = Number.isNaN(parsed) ? '*' : maxSum + parsed;
  }
  return {
    ...definitions[0],
    min,
    max: maxSum === '*' ? '*' : String(maxSum),
  };
}
