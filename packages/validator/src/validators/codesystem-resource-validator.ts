import type { ValidationIssue } from '@records-fhir/validation-types';
import { createValidationIssue } from '../issues/index.js';
import { validateCodeSystemClassifiedWith, validateCodeSystemExtraPropertyRules, validateCodeSystemSupplementRules } from './codesystem-supplement-rules.js';
import { codeSystemHasCode, countCodeSystemConcepts, getCachedCodeSystem, isAbsoluteUri, isHl7Url, stripVersion, validateCodeSystemPropertyAndDesignationRules, validateConceptMapResource, type ConceptMapValidationOptions } from './conceptmap-resource-validator.js';
import { ValueSetCache } from './valueset-cache.js';
import { validateValueSetComposeFilters } from './valueset-compose-filter-validator.js';
import { versionedCacheKey, type CodeSystem, type ValueSet } from './valueset-types.js';

type FhirRecord = Record<string, unknown>;

interface ConceptNode {
  concept: FhirRecord;
  path: string;
}

export function validateCodeSystemResource(
  value: unknown,
  fhirVersion: 'R4' | 'R5' | 'R6' = 'R4',
  cache: ValueSetCache = new ValueSetCache(),
): ValidationIssue[] {
  const codeSystem = toRecord(value);
  if (!codeSystem) return [];

  const url = getString(codeSystem.url) ?? '';
  const hl7 = isHl7Url(url);
  return [
    ...validateCodeSystemCaseSensitive(codeSystem, 'CodeSystem', 'CodeSystem', hl7),
    ...validateCodeSystemSupplementContent(codeSystem),
    ...validateCodeSystemClassifiedWith(codeSystem),
    ...validateCodeSystemSupplementRules(codeSystem, cache),
    ...validateCompleteCodeSystem(codeSystem),
    ...validateHl7ConceptDefinitions(
      codeSystem,
      'CodeSystem.concept',
      'CodeSystem',
      hl7,
    ),
    ...validateCodeSystemPropertyAndDesignationRules(
      codeSystem,
      walkConcepts(codeSystem.concept, 'CodeSystem.concept'),
      fhirVersion,
    ),
    ...validateCodeSystemExtraPropertyRules(codeSystem, cache, hl7),
    ...validateConceptPropertyValueCodes(codeSystem, 'CodeSystem.concept', cache),
  ];
}

export function validateContainedCodeSystemResource(
  value: unknown,
  index: number,
): ValidationIssue[] {
  const codeSystem = toRecord(value);
  if (!codeSystem) return [];

  const url = getString(codeSystem.url) ?? '';
  const pathPrefix = `ValueSet.contained[${index}]`;
  const hl7 = isHl7Url(url);
  const issues: ValidationIssue[] = [];

  if (url && !isAbsoluteUri(url)) {
    issues.push(createValidationIssue({
      code: 'tx-codesystem-url-not-absolute',
      path: `${pathPrefix}.url`,
      resourceType: 'ValueSet',
      customMessage:
        `Canonical URLs in contained resources must be absolute URLs if present (${url})`,
      severityOverride: 'error',
    }));
  }

  issues.push(
    ...validateCodeSystemCaseSensitive(codeSystem, pathPrefix, 'ValueSet', hl7),
    ...validateHl7ConceptDefinitions(
      codeSystem,
      `${pathPrefix}.concept`,
      'ValueSet',
      hl7,
    ),
  );
  return issues;
}

function validateCodeSystemCaseSensitive(
  codeSystem: FhirRecord,
  path: string,
  resourceType: string,
  hl7: boolean,
): ValidationIssue[] {
  if (codeSystem.content === 'supplement' || getString(codeSystem.supplements)) return [];
  const contentDefinesCodes =
    codeSystem.content === 'complete'
    || codeSystem.content === 'example';
  const caseSensitivePresent =
    codeSystem.caseSensitive !== undefined
    && codeSystem.caseSensitive !== null;
  if (caseSensitivePresent || (!hl7 && !contentDefinesCodes)) return [];

  return [createValidationIssue({
    code: 'tx-codesystem-missing-casesensitive',
    path,
    resourceType,
    customMessage:
      `${hl7 ? 'HL7 Defined ' : ''}CodeSystems SHOULD have a stated value ` +
      'for the caseSensitive element so that users know the status and meaning ' +
      'of the code system clearly',
    severityOverride: hl7 ? 'warning' : 'information',
  })];
}

function validateCodeSystemSupplementContent(
  codeSystem: FhirRecord,
): ValidationIssue[] {
  if (!getString(codeSystem.supplements) || codeSystem.content === 'supplement') {
    return [];
  }
  return [createValidationIssue({
    code: 'tx-codesystem-supplement-content',
    path: 'CodeSystem.content',
    resourceType: 'CodeSystem',
    customMessage: `CodeSystem Supplements SHALL have a content value of 'supplement'`,
    severityOverride: 'error',
  })];
}

function validateCompleteCodeSystem(
  codeSystem: FhirRecord,
): ValidationIssue[] {
  if (codeSystem.content !== 'complete') return [];

  const concepts = Array.isArray(codeSystem.concept) ? codeSystem.concept : [];
  const actualCount = countCodeSystemConcepts(concepts);
  const issues: ValidationIssue[] = [];
  if (actualCount === 0) {
    issues.push(createValidationIssue({
      code: 'tx-codesystem-complete-no-concepts',
      path: 'CodeSystem',
      resourceType: 'CodeSystem',
      customMessage:
        `When a CodeSystem has content = 'complete', it doesnt make sense ` +
        'for there to be no concepts defined',
      severityOverride: 'warning',
    }));
  }

  if (
    typeof codeSystem.count === 'number'
    && Number.isFinite(codeSystem.count)
    && actualCount > 0
    && codeSystem.count !== actualCount
  ) {
    issues.push(createValidationIssue({
      code: 'tx-codesystem-count-mismatch',
      path: 'CodeSystem.count',
      resourceType: 'CodeSystem',
      customMessage:
        `The code system is complete, but the number of concepts (${actualCount}) ` +
        `does not match the stated total number (${codeSystem.count})`,
      severityOverride: 'error',
    }));
  }
  return issues;
}

/**
 * The message is about the code system, not about the one concept it points
 * at — "should ensure that *every* concept has a definition" — so it is stated
 * once, against the first concept that lacks one. Repeating it per concept
 * turned a single remark into 1 300 of them on a code system the size of
 * v3-ActCode, and the reference validator reports it once.
 */
function validateHl7ConceptDefinitions(
  codeSystem: FhirRecord,
  conceptPathPrefix: string,
  resourceType: string,
  hl7: boolean,
): ValidationIssue[] {
  if (!hl7) return [];
  const undefinedConcept = walkConcepts(codeSystem.concept, conceptPathPrefix)
    .find(node => !getString(node.concept.definition));
  if (!undefinedConcept) return [];

  return [createValidationIssue({
    code: 'tx-codesystem-concept-no-definition',
    path: undefinedConcept.path,
    resourceType,
    customMessage:
      `HL7 Defined CodeSystems should ensure that every concept has a definition`,
    severityOverride: 'warning',
  })];
}

function validateConceptPropertyValueCodes(
  codeSystem: FhirRecord,
  conceptPathPrefix: string,
  cache: ValueSetCache,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];

  for (const node of walkConcepts(codeSystem.concept, conceptPathPrefix)) {
    const properties = Array.isArray(node.concept.property)
      ? node.concept.property
      : [];
    for (let index = 0; index < properties.length; index++) {
      const property = toRecord(properties[index]);
      const coding = toRecord(property?.valueCoding);
      const system = getString(coding?.system);
      const code = getString(coding?.code);
      if (!system || !code) continue;

      const targetCodeSystem = getCachedCodeSystem(system, cache);
      if (!targetCodeSystem || targetCodeSystem.content !== 'complete' || codeSystemHasCode(targetCodeSystem, code)) continue;

      const version = getString(targetCodeSystem.version) ?? 'null';
      const path = `${node.path}.property[${index}].value.ofType(Coding).code`;
      issues.push(createValidationIssue({
        code: 'tx-codesystem-concept-property-code-invalid',
        path,
        resourceType: 'CodeSystem',
        customMessage:
          `Unknown code '${code}' in the CodeSystem '${system}' version '${version}'`,
        severityOverride: 'error',
        details: { code, system },
      }));
    }
  }
  return issues;
}

function walkConcepts(
  value: unknown,
  pathPrefix: string,
): ConceptNode[] {
  if (!Array.isArray(value)) return [];
  const nodes: ConceptNode[] = [];
  const pending: Array<{ value: unknown; path: string }> = [];
  for (let index = value.length - 1; index >= 0; index--) {
    pending.push({ value: value[index], path: `${pathPrefix}[${index}]` });
  }
  const visited = new WeakSet<object>();

  while (pending.length > 0) {
    const current = pending.pop();
    const concept = toRecord(current?.value);
    if (!current || !concept || visited.has(concept)) continue;
    visited.add(concept);
    nodes.push({ concept, path: current.path });

    const children = Array.isArray(concept.concept) ? concept.concept : [];
    for (let index = children.length - 1; index >= 0; index--) {
      pending.push({
        value: children[index],
        path: `${current.path}.concept[${index}]`,
      });
    }
  }
  return nodes;
}

function toRecord(value: unknown): FhirRecord | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as FhirRecord
    : undefined;
}

function getString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

type ObjectRecord = Record<string, unknown>;

/**
 * Apply the best-practice rules Java raises against `ValueSet.expansion`.
 */
export function validateValueSetExpansion(expansion: unknown, compose?: unknown): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const expansionRecord = isObjectRecord(expansion) ? expansion : {};
  const params: unknown[] = Array.isArray(expansionRecord.parameter)
    ? expansionRecord.parameter
    : [];

  if (params.length === 0) {
    issues.push(createValidationIssue({
      code: 'tx-valueset-expansion-no-parameters',
      path: 'ValueSet.expansion',
      resourceType: 'ValueSet',
      customMessage:
        `This expansion has no parameters; in the absence of the parameters that ` +
        `controlled the expansion, systems may not be able to determine whether ` +
        `it is safe to use this expansion`,
      severityOverride: 'warning',
    }));
  }

  if (
    typeof expansionRecord.identifier !== 'string' ||
    expansionRecord.identifier.length === 0
  ) {
    issues.push(createValidationIssue({
      code: 'tx-valueset-expansion-no-identifier',
      path: 'ValueSet.expansion',
      resourceType: 'ValueSet',
      customMessage:
        `This expansion has no identifier. Identifiers are recommended to help ` +
        `with audit and traceability`,
      severityOverride: 'information',
    }));
  }

  const declaredUsedCodesystems = collectDeclaredUsedCodesystems(params);
  const contains = flattenContains(expansionRecord.contains);
  issues.push(...validateUnversionedExpansionSystems(contains, declaredUsedCodesystems));
  issues.push(...validateHierarchicalFilterExpansionConsistency(contains, compose));
  issues.push(...validateExpansionTotal(expansionRecord, contains.length));

  return issues;
}

/**
 * `total` counts every concept of the expansion, nested ones included; the
 * page starting at `offset` cannot hold more of them than remain.
 */
function validateExpansionTotal(expansion: ObjectRecord, count: number): ValidationIssue[] {
  const total = expansion.total;
  if (typeof total !== 'number') return [];
  const offset = typeof expansion.offset === 'number' ? expansion.offset : 0;
  if (offset + count <= total) return [];
  return [createValidationIssue({
    code: 'tx-valueset-expansion-total-exceeded',
    path: 'ValueSet.expansion',
    resourceType: 'ValueSet',
    customMessage: `The expansion offset (${offset}) + the count of items (${count}) is greater than the stated total (${total})`,
    severityOverride: 'warning',
    details: { offset, count, total },
  })];
}

/**
 * A `parent = X` include selects concepts whose parent is X; it does not
 * select X itself. This consistency check catches an expansion that includes
 * the filter anchor as an extra code without requiring a terminology server.
 */
function validateHierarchicalFilterExpansionConsistency(
  contains: ObjectRecord[],
  compose: unknown,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const seen = new Set<string>();
  const composeRecord = isObjectRecord(compose) ? compose : {};
  const includes = Array.isArray(composeRecord.include) ? composeRecord.include : [];

  for (const include of includes) {
    if (!isObjectRecord(include) || typeof include.system !== 'string' || !Array.isArray(include.filter)) continue;
    for (const filter of include.filter) {
      if (
        !isObjectRecord(filter) ||
        filter.property !== 'parent' ||
        filter.op !== '=' ||
        typeof filter.value !== 'string'
      ) continue;
      const extra = contains.find(item =>
        item.system === include.system && item.code === filter.value
      );
      if (!extra) continue;

      const key = `${include.system}|${filter.value}`;
      if (seen.has(key)) continue;
      seen.add(key);
      issues.push(createValidationIssue({
        code: 'tx-valueset-expansion-extra-code',
        path: 'ValueSet.expansion',
        resourceType: 'ValueSet',
        customMessage:
          `The expansion provided has an extra code ${filter.value} that is not ` +
          'selected by the compose parent filter',
        severityOverride: 'warning',
        details: {
          system: include.system,
          code: filter.value,
          filterProperty: filter.property,
          filterOperator: filter.op,
        },
      }));
    }
  }

  return issues;
}

function flattenContains(value: unknown): ObjectRecord[] {
  if (!Array.isArray(value)) return [];
  const out: ObjectRecord[] = [];
  const stack: unknown[] = [...value].reverse();
  const visited = new WeakSet<object>();
  while (stack.length > 0) {
    const item = stack.pop();
    if (!isObjectRecord(item) || visited.has(item)) continue;
    visited.add(item);
    out.push(item);
    if (Array.isArray(item.contains)) {
      for (let index = item.contains.length - 1; index >= 0; index--) {
        stack.push(item.contains[index]);
      }
    }
  }
  return out;
}

function collectDeclaredUsedCodesystems(params: unknown[]): Set<string> {
  const declaredUsedCodesystems = new Set<string>();
  for (const p of params) {
    if (
      isObjectRecord(p) &&
      p.name === 'used-codesystem' &&
      typeof p.valueUri === 'string'
    ) {
      declaredUsedCodesystems.add(stripVersion(p.valueUri));
    }
  }
  return declaredUsedCodesystems;
}

function validateUnversionedExpansionSystems(
  containsEntries: ObjectRecord[],
  declaredUsedCodesystems: Set<string>,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];

  const seen = new Set<string>();
  for (const contains of containsEntries) {
    const system = typeof contains.system === 'string' ? contains.system : undefined;
    if (!system) continue;
    if (system.includes('|') || (typeof contains.version === 'string' && contains.version.length > 0)) continue;
    if (declaredUsedCodesystems.has(system)) continue;
    if (seen.has(system)) continue;
    seen.add(system);
    issues.push(createValidationIssue({
      code: 'tx-valueset-expansion-system-no-version',
      path: 'ValueSet.expansion',
      resourceType: 'ValueSet',
      customMessage:
        `Because the expansion uses system '${system}' without a version, ` +
        `it should list the system using the expansion parameter 'used-codesystem'`,
      severityOverride: 'warning',
    }));
  }

  return issues;
}

function isObjectRecord(value: unknown): value is ObjectRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// ============================================================================
// Constants
// ============================================================================

// ============================================================================
// Validator
// ============================================================================

export class TerminologyResourceValidator {
  constructor(private readonly cache: ValueSetCache = new ValueSetCache()) {}

  getCache(): ValueSetCache {
    return this.cache;
  }
  /**
   * Validate terminology-specific business rules on a resource.
   * Returns empty array for non-CodeSystem/ValueSet resources.
   */
  validate(
    resource: unknown,
    fhirVersion: 'R4' | 'R5' | 'R6' = 'R4',
    /** CodeSystems read ahead for a ConceptMap (`loadConceptMapCodeSystems`). */
    codeSystems?: ReadonlyMap<string, CodeSystem>,
    options?: ConceptMapValidationOptions,
  ): ValidationIssue[] {
    return this.cache.sourceContexts.run(fhirVersion, () => this.validateScoped(resource, fhirVersion, codeSystems, options));
  }

  private validateScoped(
    resource: unknown,
    fhirVersion: 'R4' | 'R5' | 'R6',
    codeSystems?: ReadonlyMap<string, CodeSystem>,
    options?: ConceptMapValidationOptions,
  ): ValidationIssue[] {
    const resourceRecord = asRecord(resource);
    if (!resourceRecord) return [];

    switch (resourceRecord.resourceType) {
      case 'CodeSystem':
        return validateCodeSystemResource(resourceRecord, fhirVersion, this.cache);
      case 'ValueSet':
        return this.validateValueSet(resourceRecord, fhirVersion);
      case 'ConceptMap':
        return validateConceptMapResource(resourceRecord, this.cache, codeSystems, options);
      default:
        return [];
    }
  }

  // ==========================================================================
  // ValueSet
  // ==========================================================================

  private validateValueSet(
    vs: Record<string, unknown>,
    fhirVersion: 'R4' | 'R5' | 'R6',
  ): ValidationIssue[] {
    const issues: ValidationIssue[] = [];

    // NOTE: Top-level URL absoluteness and urn:uuid validity are already
    // checked by the structural executor's uri-format-validator, so we skip
    // them here to avoid duplicate errors in the OperationOutcome.

    // --- Contained CodeSystem checks ---
    if (Array.isArray(vs.contained)) {
      for (let i = 0; i < vs.contained.length; i++) {
        const contained = vs.contained[i];
        if (asRecord(contained)?.resourceType === 'CodeSystem') {
          issues.push(...validateContainedCodeSystemResource(contained, i));
        }
      }
    }

    // --- compose.include / compose.exclude system & filter checks ---
    const compose = asRecord(vs.compose);
    for (const part of ['include', 'exclude'] as const) {
      const entries = compose?.[part];
      if (!Array.isArray(entries)) continue;
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        const entryPath = `ValueSet.compose.${part}[${i}]`;
        const system = asRecord(entry)?.system;
        if (part === 'include' && typeof system === 'string' && system.startsWith('#')) {
          issues.push(createValidationIssue({
            code: 'tx-valueset-compose-system-fragment',
            path: entryPath,
            resourceType: 'ValueSet',
            customMessage:
              `URI values in ValueSet.compose.include.system must be absolute. ` +
              `To reference a contained code system, use the full CodeSystem URL ` +
              `and reference it using the http://hl7.org/fhir/StructureDefinition/valueset-system extension`,
            severityOverride: 'error',
          }));
        } else if (typeof system === 'string' && !system.startsWith('#')) {
          const wrongVsIssue = validateComposeSystemNotValueSet(entry, entryPath, fhirVersion, this.cache);
          if (wrongVsIssue) issues.push(wrongVsIssue);
        }

        issues.push(...validateValueSetComposeFilters(entry, entryPath, this.cache));
      }
    }

    // --- ValueSet.expansion best-practice checks ---
    if (vs.expansion && typeof vs.expansion === 'object') {
      issues.push(...validateValueSetExpansion(vs.expansion, compose));
    }

    return issues;
  }
}

function validateComposeSystemNotValueSet(
  entry: unknown,
  path: string,
  fhirVersion: 'R4' | 'R5' | 'R6',
  cache: ValueSetCache,
): ValidationIssue | null {
  const record = asRecord(entry);
  const rawSystem = typeof record?.system === 'string' ? record.system : '';
  const [baseSystem, pipedVersion] = rawSystem.split('|');
  if (!baseSystem) return null;
  const requestedVersion = (typeof record?.version === 'string' && record.version)
    ? record.version
    : pipedVersion || undefined;
  const cacheKey = requestedVersion ? `${baseSystem}|${requestedVersion}` : baseSystem;
  if (getCachedCodeSystem(cacheKey, cache) ?? getCachedCodeSystem(baseSystem, cache)) {
    return null;
  }

  const resolvedVs: ValueSet | null | undefined =
    (requestedVersion ? cache.getValueSetFile(versionedCacheKey(baseSystem, requestedVersion, fhirVersion)) : undefined)
    ?? cache.getValueSetFile(versionedCacheKey(baseSystem, undefined, fhirVersion))
    ?? cache.getValueSetFile(rawSystem)
    ?? cache.getValueSetFile(baseSystem);
  if (!resolvedVs || resolvedVs.resourceType !== 'ValueSet') return null;

  const firstInclude = resolvedVs.compose?.include?.[0];
  const refSystem = typeof firstInclude?.system === 'string' && firstInclude.system ? firstInclude.system : undefined;
  const refVersion = typeof firstInclude?.version === 'string' && firstInclude.version ? firstInclude.version : undefined;
  const referencedSystem = refSystem && refVersion ? `${refSystem}|${refVersion}` : refSystem;

  return createValidationIssue({
    code: 'tx-valueset-compose-system-is-valueset',
    path,
    resourceType: 'ValueSet',
    customMessage: referencedSystem
      ? `The system '${baseSystem}' is actually a value set, which itself refers to the system '${referencedSystem}' so that may be what is intended here`
      : `The system '${baseSystem}' is actually a value set, not a code system`,
    severityOverride: 'error',
    details: {
      system: baseSystem,
      ...(referencedSystem ? { referencedSystem } : {}),
    },
  });
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}
