import type { ValidationIssue } from '@records-fhir/validation-types';
import { createValidationIssue } from '../issues/index.js';
import {
  ALLOWED_FILTER_OPS,
  codeSystemHasCode,
  getCachedCodeSystem,
  isTxOnlySystem,
  parseSystemVersionCode,
} from './terminology-resource-utils.js';
import { invalidSnomedCodingIdentifierReason } from './snomed-id-validator.js';
import { ValueSetPackageLoader } from './valueset-package-loader.js';
import { ValueSetPackageResourceAccess } from './valueset-package-resource-access.js';
import type { FhirVersion } from './valueset-expansion-cache-key.js';
import type {
  CodeSystem,
  CodeSystemFilterDefinition,
  CodeSystemPropertyDefinition,
} from './valueset-types.js';
import { ValueSetCache } from './valueset-cache.js';

type ObjectRecord = Record<string, unknown>;

const IMPLICIT_COMMON_FILTER_PROPS = new Set([
  'concept', 'code', 'status', 'inactive', 'effectiveDate',
  'deprecationDate', 'retirementDate', 'notSelectable', 'synonym', 'comment', 'itemWeight',
]);
const IMPLICIT_BOOLEAN_FILTER_PROPS = new Set(['inactive', 'notSelectable']);
const SNOMED_NAMED_FILTER_PROPS = new Set([
  'concept', 'constraint', 'expressions', 'inactive', 'sufficientlyDefined', 'moduleId',
  'parent', 'child', 'normalForm', 'normalFormTerse',
]);

/** Preload CodeSystems (and check whether a compose system URL is actually a ValueSet) into the cache. */
export async function loadValueSetFilterCodeSystems(
  resource: unknown,
  fhirVersion: FhirVersion,
  cache: ValueSetCache,
  terminologyPackageDirectories?: readonly string[],
): Promise<void> {
  if (!isObjectRecord(resource) || resource.resourceType !== 'ValueSet') return;
  const compose = isObjectRecord(resource.compose) ? resource.compose : undefined;
  if (!compose) return;
  const loader = new ValueSetPackageLoader(
    cache,
    terminologyPackageDirectories
      ? new ValueSetPackageResourceAccess([...terminologyPackageDirectories])
      : undefined,
  );
  const entries = [
    ...(Array.isArray(compose.include) ? compose.include : []),
    ...(Array.isArray(compose.exclude) ? compose.exclude : []),
  ];
  await cache.sourceContexts.run(fhirVersion, async () => {
    for (const entry of entries) {
      if (!isObjectRecord(entry)) continue;
      await preloadEntrySystem(entry, fhirVersion, cache, loader);
      if (!Array.isArray(entry.filter) || entry.filter.length === 0) continue;
      for (const filter of entry.filter) {
        if (!isObjectRecord(filter) || filter.op !== '=' || typeof filter.value !== 'string') continue;
        const parsed = parseSystemVersionCode(filter.value);
        if (!parsed || isTxOnlySystem(parsed.system)) continue;
        const subKey = parsed.version ? `${parsed.system}|${parsed.version}` : parsed.system;
        if (getCachedCodeSystem(subKey, cache)) continue;
        const subCs = await loader.loadCodeSystem(parsed.system, fhirVersion.slice(1), parsed.version).catch(() => null);
        if (subCs && (!parsed.version || subCs.version === parsed.version)) {
          cache.setCodeSystem(subKey, subCs);
          if (!getCachedCodeSystem(parsed.system, cache)) cache.setCodeSystem(parsed.system, subCs);
        }
      }
    }
  });
}

async function preloadEntrySystem(
  entry: ObjectRecord,
  fhirVersion: FhirVersion,
  cache: ValueSetCache,
  loader: ValueSetPackageLoader,
): Promise<void> {
  const rawSystem = typeof entry.system === 'string' ? entry.system : '';
  const [system, pipedVersion] = rawSystem.split('|');
  const requestedVersion = (typeof entry.version === 'string' && entry.version) ? entry.version : pipedVersion || undefined;
  if (!system || system.startsWith('#') || isTxOnlySystem(system)) return;

  const cacheKey = requestedVersion ? `${system}|${requestedVersion}` : system;
  let cs = getCachedCodeSystem(cacheKey, cache) ?? getCachedCodeSystem(system, cache);
  if (!cs) {
    const loaded = await loader.loadCodeSystem(system, fhirVersion.slice(1), requestedVersion).catch(() => null);
    if (loaded && (!requestedVersion || loaded.version === requestedVersion)) {
      cache.setCodeSystem(cacheKey, loaded);
      if (!getCachedCodeSystem(system, cache)) cache.setCodeSystem(system, loaded);
      cs = loaded;
    }
  }
  if (cs) return;

  const versionedUrl = requestedVersion ? `${system}|${requestedVersion}` : system;
  await loader.loadValueSetResource(versionedUrl, fhirVersion).catch(() => null)
    ?? (requestedVersion ? await loader.loadValueSetResource(system, fhirVersion).catch(() => null) : null);
}

/**
 * Validate the `filter[]` array on a compose.include or compose.exclude entry.
 */
export function validateValueSetComposeFilters(
  entry: unknown,
  pathPrefix: string,
  cache: ValueSetCache = new ValueSetCache(),
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  if (!isObjectRecord(entry) || !Array.isArray(entry.filter)) return issues;

  const rawSystem = typeof entry.system === 'string' ? entry.system : undefined;
  const [systemUrl, pipedVersion] = rawSystem ? rawSystem.split('|') : [undefined, undefined];
  const entryVersion = typeof entry.version === 'string' && entry.version ? entry.version : pipedVersion || undefined;
  const targetCs = (entryVersion && systemUrl ? getCachedCodeSystem(`${systemUrl}|${entryVersion}`, cache) : undefined)
    ?? getCachedCodeSystem(systemUrl, cache);

  for (let f = 0; f < entry.filter.length; f++) {
    const filter = entry.filter[f];
    if (!isObjectRecord(filter)) continue;

    const filterPath = `${pathPrefix}.filter[${f}]`;
    const op = typeof filter.op === 'string' ? filter.op : '';
    const property = typeof filter.property === 'string' ? filter.property : '';
    const value = typeof filter.value === 'string' ? filter.value : '';

    issues.push(...validateFilterOperator(op, filterPath));

    if (systemUrl === 'http://snomed.info/sct') {
      issues.push(...validateSnomedFilter(property, op, value, filterPath));
      continue;
    }

    const { propDef, filterDef, hasKnownDefs, isImplicit } = resolveCodeSystemFilterDefinitions(targetCs, property);
    if (
      targetCs &&
      property &&
      !isImplicit &&
      !propDef &&
      !filterDef &&
      !isTxOnlySystem(systemUrl ?? '')
    ) {
      issues.push(createValidationIssue({
        code: 'tx-valueset-filter-property-unknown',
        path: filterPath,
        resourceType: 'ValueSet',
        customMessage: hasKnownDefs
          ? `The property '${property}' is not defined on the CodeSystem '${systemUrl}'`
          : `The property '${property}' is not known for the system '${systemUrl}'`,
        severityOverride: hasKnownDefs ? 'error' : 'warning',
      }));
    }

    issues.push(...validateFilterValue(op, property, value, propDef, filterPath, cache));
  }

  return issues;
}

function validateFilterOperator(op: string, filterPath: string): ValidationIssue[] {
  if (!op || ALLOWED_FILTER_OPS.has(op)) return [];

  return [createValidationIssue({
    code: 'tx-valueset-filter-op-invalid',
    path: filterPath,
    resourceType: 'ValueSet',
    customMessage:
      `The filter operation '${op}' is not a valid operation ` +
      `(must be one of: ${Array.from(ALLOWED_FILTER_OPS).join(', ')})`,
    severityOverride: 'error',
  })];
}

function validateSnomedFilter(
  property: string,
  op: string,
  value: string,
  filterPath: string,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  if (!property) return issues;
  const isKnownSnomedAttr = /^\d+$/.test(property) && !invalidSnomedCodingIdentifierReason(property);
  if (!SNOMED_NAMED_FILTER_PROPS.has(property) && !isKnownSnomedAttr) {
    issues.push(createValidationIssue({
      code: 'tx-valueset-filter-property-unknown',
      path: filterPath,
      resourceType: 'ValueSet',
      customMessage: `The property '${property}' is not known for the system 'http://snomed.info/sct'`,
      severityOverride: 'warning',
    }));
  } else if (isKnownSnomedAttr && op && op !== '=' && op !== 'in') {
    issues.push(createValidationIssue({
      code: 'tx-valueset-filter-op-invalid',
      path: filterPath,
      resourceType: 'ValueSet',
      customMessage: `The operation '${op}' is not allowed for property '${property}' in system 'http://snomed.info/sct'. Allowed ops: =,in`,
      severityOverride: 'error',
    }));
  }
  if (property === 'concept' && op !== 'regex' && op !== 'exists' && value
    && (!/^[1-9][0-9]{5,17}$/.test(value) || invalidSnomedCodingIdentifierReason(value))) {
    issues.push(createValidationIssue({
      code: 'tx-valueset-filter-value-format',
      path: filterPath,
      resourceType: 'ValueSet',
      customMessage: `The value for a filter based on property 'concept' must be a valid code from the system 'http://snomed.info/sct', and '${value}' is not`,
      severityOverride: 'error',
    }));
  }
  return issues;
}

function resolveCodeSystemFilterDefinitions(
  targetCs: CodeSystem | undefined,
  property: string,
): {
  propDef: CodeSystemPropertyDefinition | undefined;
  filterDef: CodeSystemFilterDefinition | undefined;
  hasKnownDefs: boolean;
  isImplicit: boolean;
} {
  const csProperties = Array.isArray(targetCs?.property) ? targetCs.property : [];
  const csFilters = Array.isArray(targetCs?.filter) ? targetCs.filter : [];
  const hasHierarchy = Boolean((targetCs as Record<string, unknown> | undefined)?.hierarchyMeaning)
    || Boolean(targetCs?.concept?.some(c => Array.isArray(c.concept) && c.concept.length > 0));
  const isImplicit = IMPLICIT_COMMON_FILTER_PROPS.has(property)
    || (hasHierarchy && (property === 'parent' || property === 'child'));
  return {
    propDef: property ? csProperties.find(definition => definition?.code === property) : undefined,
    filterDef: property ? csFilters.find(definition => definition?.code === property) : undefined,
    hasKnownDefs: csProperties.length > 0 || csFilters.length > 0,
    isImplicit,
  };
}

function validateFilterValue(
  op: string,
  property: string,
  value: string,
  propDef: CodeSystemPropertyDefinition | undefined,
  filterPath: string,
  cache: ValueSetCache,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];

  if (op === 'regex' && value) {
    try {
      void new RegExp(value);
    } catch {
      issues.push(createValidationIssue({
        code: 'tx-valueset-filter-value-invalid-regex',
        path: filterPath,
        resourceType: 'ValueSet',
        customMessage:
          `The filter value '${value}' is not a valid regular expression`,
        severityOverride: 'error',
      }));
    }
  }

  if (op === '=' && propDef?.type === 'Coding' && value) {
    issues.push(...validateCodingFilterValue(property, value, filterPath, cache));
  }

  if ((propDef?.type === 'boolean' || IMPLICIT_BOOLEAN_FILTER_PROPS.has(property))
    && op !== 'exists' && value && value !== 'true' && value !== 'false') {
    issues.push(createValidationIssue({
      code: 'tx-valueset-filter-value-format',
      path: filterPath,
      resourceType: 'ValueSet',
      customMessage: `The value for a filter based on property '${property}' must be either 'true' or 'false', not '${value}'`,
      severityOverride: 'error',
    }));
  }

  return issues;
}

function validateCodingFilterValue(
  property: string,
  value: string,
  filterPath: string,
  cache: ValueSetCache,
): ValidationIssue[] {
  const parsed = parseSystemVersionCode(value);
  if (!parsed) {
    return [createValidationIssue({
      code: 'tx-valueset-filter-value-format',
      path: filterPath,
      resourceType: 'ValueSet',
      customMessage:
        `The value for a filter based on property '${property}' must be ` +
        `in the format system(|version)#code, not '${value}'`,
      severityOverride: 'error',
    })];
  }

  const subCs = (parsed.version ? getCachedCodeSystem(`${parsed.system}|${parsed.version}`, cache) : undefined)
    ?? getCachedCodeSystem(parsed.system, cache);
  if (!subCs || codeSystemHasCode(subCs, parsed.code)) return [];

  const subVersion = typeof subCs.version === 'string' ? subCs.version : 'null';
  return [createValidationIssue({
    code: 'tx-valueset-filter-value-unknown-code',
    path: filterPath,
    resourceType: 'ValueSet',
    customMessage:
      `The value for a filter based on property '${property}' is '${value}' ` +
      `which is not a valid code (Unknown code '${parsed.code}' in the CodeSystem ` +
      `'${parsed.system}' version '${subVersion}')`,
    severityOverride: 'error',
  })];
}

function isObjectRecord(value: unknown): value is ObjectRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
