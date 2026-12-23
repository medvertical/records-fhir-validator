import type { ValidationIssue } from '@records-fhir/validation-types';
import type { StructureDefinitionLoader } from '../core/structure-definition-loader.js';
import type { ElementDefinition } from '../core/structure-definition-types.js';
import { createValidationIssue } from '../issues/index.js';
import { fixedPackageFileLookup } from './valueset-package-search.js';
import { resolveValueSetPackageDirectories } from './valueset-package-resource-access.js';
import { filterVersionSpecificStrings } from './version-specific-use.js';

const BUILTIN_RESOURCE_PROPS = new Set([
  'id', 'meta', 'implicitRules', 'language', 'text', 'contained', 'extension', 'modifierExtension',
]);

export function splitTopLevelUnion(expression: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let inQuote = false;
  let start = 0;
  for (let i = 0; i < expression.length; i++) {
    const ch = expression[i];
    if (ch === "'" && expression[i - 1] !== '\\') {
      inQuote = !inQuote;
    } else if (!inQuote) {
      if (ch === '(') depth++;
      else if (ch === ')' && depth > 0) depth--;
      else if (ch === '|' && depth === 0) {
        const part = expression.slice(start, i).trim();
        if (part) parts.push(part);
        start = i + 1;
      }
    }
  }
  const tail = expression.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function normalizeBranch(branch: string): string {
  return branch.replace(/\s+/g, ' ').trim();
}

function branchMatchesDerived(branch: string, derived: string): boolean {
  if (branch === derived || branch.startsWith(`${derived}.`)) return true;
  if (derived.startsWith('Resource.') || derived.startsWith('DomainResource.')) {
    const derivedRest = derived.slice(derived.indexOf('.') + 1);
    const branchDot = branch.indexOf('.');
    if (branchDot > 0) {
      const branchRest = branch.slice(branchDot + 1);
      if (branchRest === derivedRest || branchRest.startsWith(`${derivedRest}.`)) return true;
    }
  }
  return false;
}

export function areSearchExpressionsCompatible(
  expression: string,
  derivedExpression: string,
  activeBases: string[],
  derivedBases: string[],
): boolean {
  const branches = splitTopLevelUnion(expression).map(normalizeBranch);
  const derivedBranches = splitTopLevelUnion(derivedExpression).map(normalizeBranch);
  if (branches.length === 0 || derivedBranches.length === 0) return true;
  if (branches.length === derivedBranches.length && branches.every((b, idx) => b === derivedBranches[idx])) {
    return true;
  }

  const derivedIsAbstract = derivedBases.includes('Resource') || derivedBases.includes('DomainResource');
  const activeSubsetOfDerived = derivedIsAbstract
    || (derivedBases.length > 0 && activeBases.every(b => derivedBases.includes(b)));

  const applicableDerived = activeSubsetOfDerived && !activeBases.includes('Resource') && !activeBases.includes('DomainResource')
    ? derivedBranches.filter(branch => {
        const rootMatch = branch.match(/^([A-Z][A-Za-z0-9]*)\./);
        if (!rootMatch) return true;
        const root = rootMatch[1];
        if (root === 'Resource' || root === 'DomainResource') return true;
        return activeBases.includes(root);
      })
    : derivedBranches;

  if (applicableDerived.length === 0) return false;

  const everyBranchFitsDerived = branches.every(branch =>
    applicableDerived.some(derived => branchMatchesDerived(branch, derived)),
  );
  const everyDerivedCovered = applicableDerived.every(derived =>
    branches.some(branch => branchMatchesDerived(branch, derived)),
  );
  return everyBranchFitsDerived && everyDerivedCovered;
}

export function collectBaseProperties(
  baseType: string,
  elements: ElementDefinition[],
): Set<string> {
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
  return knownProps;
}

export function findInvalidBaseProperty(
  expression: string,
  baseType: string,
  knownProps: Set<string>,
): string | undefined {
  const branches = splitTopLevelUnion(expression);
  for (const branch of branches) {
    const match = branch.match(new RegExp(`^${escapeRegExp(baseType)}\\.([A-Za-z_][A-Za-z0-9_]*)(?!\\s*\\()`));
    if (!match) continue;
    const prop = match[1];
    if (!knownProps.has(prop)) return prop;
  }
  return undefined;
}

export function findInvalidExpressionRoot(
  expression: string,
  activeBases: string[],
  knownPropsByBase: Map<string, Set<string>>,
): string | undefined {
  if (activeBases.includes('Resource') || activeBases.includes('DomainResource')) return undefined;
  const activeSet = new Set(activeBases);
  const branches = splitTopLevelUnion(expression);
  for (const rawBranch of branches) {
    const branch = rawBranch.replace(/^\(+/, '').trim();
    const match = branch.match(/^([A-Za-z_][A-Za-z0-9_]*)(?!\s*\()/);
    if (!match) continue;
    const root = match[1];
    if (root === 'Resource' || root === 'DomainResource' || activeSet.has(root)) continue;
    let knownProp = false;
    for (const props of knownPropsByBase.values()) {
      if (props.has(root)) {
        knownProp = true;
        break;
      }
    }
    if (!knownProp) return root;
  }
  return undefined;
}

export function extractReferencedExtensionUrls(expression: string): string[] {
  const urls = new Set<string>();
  const matches = expression.matchAll(/\.extension\(\s*'([^']+)'\s*\)/g);
  for (const match of matches) {
    if (match[1]) urls.add(match[1]);
  }
  return [...urls];
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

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

type SearchParameterDefinition = Record<string, unknown> & { url?: string; version?: string };
export type SearchParameterLookup = (canonical: string) => Promise<SearchParameterDefinition | null>;

/** The id names a file, so it must be a FHIR id and nothing that leaves the package. */
const FHIR_ID = /^[A-Za-z0-9\-.]{1,64}$/;

export async function validateCapabilityStatementSearchParams(
  statement: Record<string, unknown>,
  fhirVersion: 'R4' | 'R5' | 'R6',
  lookup?: SearchParameterLookup,
): Promise<ValidationIssue[]> {
  if (statement.resourceType !== 'CapabilityStatement') return [];
  const resolve = lookup ?? packagedSearchParameter(fhirVersion);
  const definitions = new Map<string, Promise<SearchParameterDefinition | null>>();
  const issues: ValidationIssue[] = [];
  for (const [restIndex, rest] of records(statement.rest).entries()) {
    for (const [resourceIndex, resource] of records(rest.resource).entries()) {
      for (const [index, searchParam] of records(resource.searchParam).entries()) {
        const { definition, type } = searchParam;
        if (typeof definition !== 'string' || definition.length === 0) continue;
        if (!definitions.has(definition)) definitions.set(definition, resolve(definition).catch(() => null));
        const parameter = await definitions.get(definition);
        if (!parameter || typeof parameter.type !== 'string' || parameter.type === type) continue;
        const versionedUrl = parameter.version ? `${parameter.url}|${parameter.version}` : String(parameter.url);
        issues.push(createValidationIssue({
          code: 'capabilitystatement-searchparam-type-mismatch',
          path: `CapabilityStatement.rest[${restIndex}].resource[${resourceIndex}].searchParam[${index}]`,
          resourceType: 'CapabilityStatement',
          customMessage: `Type mismatch - SearchParameter '${versionedUrl}' type is ${parameter.type}, `
            + `but type here is ${typeof type === 'string' ? type : 'missing'}`,
          severityOverride: 'error',
          details: { definition, expectedType: parameter.type, ...(typeof type === 'string' ? { actualType: type } : {}) },
        }));
      }
    }
  }
  return issues;
}

/** Packages name a SearchParameter's file after its id, as the core specification does. */
export function packagedSearchParameter(fhirVersion: 'R4' | 'R5' | 'R6'): SearchParameterLookup {
  const directories = resolveValueSetPackageDirectories();
  const major = fhirVersion.slice(1);
  // List installed package directories once per CapabilityStatement validation.
  let lookup: ReturnType<typeof fixedPackageFileLookup<SearchParameterDefinition>> | undefined;
  return async canonical => {
    const [url, version] = canonical.split('|');
    const id = url.slice(url.lastIndexOf('/') + 1);
    if (!FHIR_ID.test(id)) return null;
    const file = `SearchParameter-${id}.json`;
    return (await (lookup ??= fixedPackageFileLookup(directories, major)))(url, file, version || undefined);
  };
}

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}
