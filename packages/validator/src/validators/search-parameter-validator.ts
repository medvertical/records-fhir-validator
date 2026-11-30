/**
 * SearchParameter Semantic Validator
 *
 * Validates SearchParameter.expression against the active version-specific
 * `SearchParameter.base` resource types (honoring `version-specific-use` on
 * `_base[]`) and checks referenced extension URLs inside `.extension('...')`.
 */

import type { ValidationIssue } from '@records-fhir/validation-types';
import { createValidationIssue } from '../issues/index.js';
import type { StructureDefinitionLoader } from '../core/structure-definition-loader.js';
import type { ElementDefinition } from '../core/structure-definition-types.js';
import { filterVersionSpecificStrings } from './version-specific-use.js';

const CORE_SD_BASE = 'http://hl7.org/fhir/StructureDefinition/';
const BUILTIN_RESOURCE_PROPS = new Set([
  'id', 'meta', 'implicitRules', 'language', 'text', 'contained', 'extension', 'modifierExtension',
]);

export async function validateSearchParameter(
  resource: unknown,
  fhirVersion: 'R4' | 'R5' | 'R6',
  sdLoader: StructureDefinitionLoader,
): Promise<ValidationIssue[]> {
  if (!isRecord(resource) || resource.resourceType !== 'SearchParameter') return [];
  const expression = typeof resource.expression === 'string' ? resource.expression.trim() : '';
  if (!expression) return [];

  const rawBase = Array.isArray(resource.base)
    ? resource.base.filter((b): b is string => typeof b === 'string' && b.length > 0)
    : [];
  if (rawBase.length === 0) return [];

  const activeBases = filterVersionSpecificStrings(rawBase, resource._base, fhirVersion);
  const issues: ValidationIssue[] = [];
  let hasExpressionError = false;

  for (const baseType of activeBases) {
    if (baseType === 'Resource' || baseType === 'DomainResource') continue;
    const baseSd = await loadSdSafe(sdLoader, `${CORE_SD_BASE}${baseType}`, fhirVersion);
    if (!baseSd?.snapshot?.element?.length) {
      hasExpressionError = true;
      issues.push(createValidationIssue({
        code: 'searchparam-expression-invalid',
        path: 'SearchParameter.expression',
        resourceType: 'SearchParameter',
        customMessage:
          `Error in search expression '${expression}': Unknown context evaluating FHIRPath expression: ${baseType}`,
        severityOverride: 'error',
      }));
      continue;
    }

    const badSegment = findInvalidRootSegment(expression, baseType, baseSd.snapshot.element);
    if (badSegment) {
      hasExpressionError = true;
      issues.push(createValidationIssue({
        code: 'searchparam-expression-invalid',
        path: 'SearchParameter.expression',
        resourceType: 'SearchParameter',
        customMessage:
          `Error in search expression '${expression}': Error evaluating FHIRPath expression: ` +
          `The name '${badSegment}' is not valid for any of the possible types: [${baseType}]`,
        severityOverride: 'error',
      }));
    }
  }

  if (!hasExpressionError) {
    for (const extUrl of extractReferencedExtensionUrls(expression)) {
      const extSd = await loadSdSafe(sdLoader, extUrl, fhirVersion);
      if (!extSd) {
        issues.push(createValidationIssue({
          code: 'searchparam-expression-unknown-extension',
          path: 'SearchParameter.expression',
          resourceType: 'SearchParameter',
          customMessage: `Reference to an unknown extension - double check that the URL '${extUrl}' is correct`,
          severityOverride: 'warning',
        }));
      }
    }
  }

  return issues;
}

function findInvalidRootSegment(
  expression: string,
  baseType: string,
  elements: ElementDefinition[],
): string | undefined {
  const knownProps = new Set<string>(BUILTIN_RESOURCE_PROPS);
  const prefix = `${baseType}.`;
  for (const el of elements) {
    if (!el.path?.startsWith(prefix)) continue;
    const rest = el.path.slice(prefix.length);
    if (rest.includes('.')) continue;
    if (rest.endsWith('[x]')) {
      const stem = rest.slice(0, -3);
      knownProps.add(stem);
      for (const type of el.type ?? []) {
        if (type.code) {
          knownProps.add(`${stem}${type.code[0].toUpperCase()}${type.code.slice(1)}`);
        }
      }
    } else {
      knownProps.add(rest);
    }
  }

  const branches = expression.split('|').map(part => part.trim());
  for (const branch of branches) {
    const match = branch.match(new RegExp(`^${escapeRegExp(baseType)}\\.([A-Za-z_][A-Za-z0-9_]*)(?!\\s*\\()`));
    if (!match) continue;
    const prop = match[1];
    if (!knownProps.has(prop)) return prop;
  }
  return undefined;
}

function extractReferencedExtensionUrls(expression: string): string[] {
  const urls = new Set<string>();
  const matches = expression.matchAll(/\.extension\(\s*'([^']+)'\s*\)/g);
  for (const match of matches) {
    if (match[1]) urls.add(match[1]);
  }
  return [...urls];
}

async function loadSdSafe(
  sdLoader: StructureDefinitionLoader,
  url: string,
  fhirVersion: 'R4' | 'R5' | 'R6',
) {
  try {
    return await sdLoader.loadProfile(url, fhirVersion);
  } catch {
    return null;
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
