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
import { filterVersionSpecificStrings } from './version-specific-use.js';
import { packagedSearchParameter, type SearchParameterLookup } from './capability-statement-rules.js';
import {
  areSearchExpressionsCompatible,
  collectBaseProperties,
  extractReferencedExtensionUrls,
  findInvalidBaseProperty,
  findInvalidExpressionRoot,
} from './search-parameter-expression-rules.js';

const CORE_SD_BASE = 'http://hl7.org/fhir/StructureDefinition/';

export async function validateSearchParameter(
  resource: unknown,
  fhirVersion: 'R4' | 'R5' | 'R6',
  sdLoader: StructureDefinitionLoader,
  searchParameterLookup?: SearchParameterLookup,
): Promise<ValidationIssue[]> {
  if (!isRecord(resource) || resource.resourceType !== 'SearchParameter') return [];
  const expression = typeof resource.expression === 'string' ? resource.expression.trim() : '';

  const rawBase = Array.isArray(resource.base)
    ? resource.base.filter((b): b is string => typeof b === 'string' && b.length > 0)
    : [];
  if (rawBase.length === 0) return [];

  const activeBases = filterVersionSpecificStrings(rawBase, resource._base, fhirVersion);
  const issues: ValidationIssue[] = [];
  let hasExpressionError = false;

  if (expression) {
    const knownPropsByBase = new Map<string, Set<string>>();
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

      const knownProps = collectBaseProperties(baseType, baseSd.snapshot.element);
      knownPropsByBase.set(baseType, knownProps);
      const badSegment = findInvalidBaseProperty(expression, baseType, knownProps);
      if (badSegment) {
        hasExpressionError = true;
        issues.push(createValidationIssue({
          code: 'searchparam-expression-invalid',
          path: 'SearchParameter.expression',
          resourceType: 'SearchParameter',
          customMessage:
            `Error in search expression '${expression}': Error evaluating FHIRPath expression: ` +
            `The name '${badSegment}' is not valid for any of the possible types: [${CORE_SD_BASE}${baseType}]`,
          severityOverride: 'error',
        }));
      }
    }

    if (!hasExpressionError && knownPropsByBase.size > 0) {
      const badRoot = findInvalidExpressionRoot(expression, activeBases, knownPropsByBase);
      if (badRoot) {
        hasExpressionError = true;
        const allowedTypes = activeBases.map(b => `${CORE_SD_BASE}${b}`).join(', ');
        issues.push(createValidationIssue({
          code: 'searchparam-expression-invalid',
          path: 'SearchParameter.expression',
          resourceType: 'SearchParameter',
          customMessage:
            `Error in search expression '${expression}': Error evaluating FHIRPath expression: ` +
            `The name '${badRoot}' is not valid for any of the possible types: [${allowedTypes}]`,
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
  }

  issues.push(...await validateDerivedFrom(
    resource,
    activeBases,
    expression,
    fhirVersion,
    searchParameterLookup,
  ));

  return issues;
}

async function validateDerivedFrom(
  resource: Record<string, unknown>,
  activeBases: string[],
  expression: string,
  fhirVersion: 'R4' | 'R5' | 'R6',
  searchParameterLookup?: SearchParameterLookup,
): Promise<ValidationIssue[]> {
  const derivedFrom = typeof resource.derivedFrom === 'string' ? resource.derivedFrom.trim() : '';
  if (!derivedFrom) return [];

  const resolve = searchParameterLookup ?? packagedSearchParameter(fhirVersion);
  const derivedSp = await resolve(derivedFrom).catch(() => null);
  if (!derivedSp) return [];

  const issues: ValidationIssue[] = [];
  const derivedBases = Array.isArray(derivedSp.base)
    ? derivedSp.base.filter((b): b is string => typeof b === 'string' && b.length > 0)
    : [];

  if (
    derivedBases.length > 0
    && !derivedBases.includes('Resource')
    && !derivedBases.includes('DomainResource')
  ) {
    for (const baseType of activeBases) {
      if (!derivedBases.includes(baseType)) {
        issues.push(createValidationIssue({
          code: 'business-rule-searchparam-derived-base-mismatch',
          path: 'SearchParameter',
          resourceType: 'SearchParameter',
          customMessage:
            `The resource type ${baseType} is not listed as a base in the SearchParameter this is derived from (${derivedFrom})`,
          severityOverride: 'error',
        }));
      }
    }
  }

  const spType = typeof resource.type === 'string' ? resource.type.trim() : '';
  const derivedType = typeof derivedSp.type === 'string' ? derivedSp.type.trim() : '';
  if (spType && derivedType && spType !== derivedType) {
    issues.push(createValidationIssue({
      code: 'business-rule-searchparam-derived-type-mismatch',
      path: 'SearchParameter',
      resourceType: 'SearchParameter',
      customMessage:
        `The type ${spType} is different to the type ${derivedType} in the derivedFrom SearchParameter (${derivedFrom})`,
      severityOverride: 'error',
    }));
  }

  const derivedExpression = typeof derivedSp.expression === 'string' ? derivedSp.expression.trim() : '';
  if (
    expression
    && derivedExpression
    && !areSearchExpressionsCompatible(expression, derivedExpression, activeBases, derivedBases)
  ) {
    issues.push(createValidationIssue({
      code: 'business-rule-searchparam-derived-expression-incompatible',
      path: 'SearchParameter',
      resourceType: 'SearchParameter',
      customMessage:
        `The expression '${expression}' is not compatible with the expression '${derivedExpression}' ` +
        `in the derivedFrom SearchParameter ${derivedFrom}, and this likely indicates that the derivation relationship is not valid`,
      severityOverride: 'warning',
    }));
  }

  return issues;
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
