import type { ValidationIssue } from '@records-fhir/validation-types';
import { createValidationIssue } from '../issues/index.js';
import { isSafeRegexPattern, MAX_SAFE_REGEX_INPUT_LENGTH } from '../utils/safe-regex.js';
import { codeSystemHasCode, getCachedCodeSystem, HL7_CONCEPT_PROPERTY_NAMESPACE } from './conceptmap-resource-validator.js';
import type { ValueSetCache } from './valueset-cache.js';

type FhirRecord = Record<string, unknown>;

const RESERVED_CODE_SPACE_EXT =
  'http://hl7.org/fhir/StructureDefinition/codesystem-reservedCodeSpace';

export function validateCodeSystemClassifiedWith(
  codeSystem: FhirRecord,
): ValidationIssue[] {
  if (codeSystem.hierarchyMeaning !== 'classified-with') return [];
  if (codeSystem.versionNeeded === true) return [];
  const path = codeSystem.versionNeeded === false
    ? 'CodeSystem.versionNeeded'
    : 'CodeSystem';
  return [createValidationIssue({
    code: 'tx-codesystem-classified-with-version-needed',
    path,
    resourceType: 'CodeSystem',
    customMessage:
      `When the hierarchyMeaning is 'classified-with', the classification is usually ` +
      'specific to a particular version of the code system, so versionNeeded should be true',
    severityOverride: 'warning',
  })];
}

export function validateCodeSystemSupplementRules(
  codeSystem: FhirRecord,
  cache: ValueSetCache,
): ValidationIssue[] {
  const supplements = getString(codeSystem.supplements);
  if (!supplements) return [];

  const issues: ValidationIssue[] = [];
  const url = getString(codeSystem.url);
  const version = getString(codeSystem.version);
  if (url && stripVersion(url) === stripVersion(supplements)) {
    const versioned = version ? `${url}|${version}` : url;
    issues.push(createValidationIssue({
      code: 'tx-codesystem-supplement-same-url',
      path: 'CodeSystem.url',
      resourceType: 'CodeSystem',
      customMessage:
        `The supplement '${versioned}' has the url of the code system it supplements, ` +
        'so it claims to be a version of that code system. A supplement needs a canonical url of its own',
      severityOverride: 'error',
    }));
  }

  if (!getString(codeSystem.language)) {
    const langlessCount = countLanguageLessDisplays(codeSystem.concept);
    if (langlessCount > 0) {
      issues.push(createValidationIssue({
        code: 'tx-codesystem-supplement-missing-language',
        path: 'CodeSystem',
        resourceType: 'CodeSystem',
        customMessage:
          `The supplement does not say what language it is in (CodeSystem.language), ` +
          `so the displays and designations in it that have no language (${langlessCount}) ` +
          'are considered correct displays in all languages',
        severityOverride: 'warning',
      }));
    }
  }

  issues.push(...validateReservedNestedConcepts(codeSystem, supplements, cache));
  return issues;
}

export function validateCodeSystemExtraPropertyRules(
  codeSystem: FhirRecord,
  cache: ValueSetCache,
  hl7: boolean,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const declaredProps = Array.isArray(codeSystem.property) ? codeSystem.property : [];
  const codeTypedProps = new Set<string>();

  for (let index = 0; index < declaredProps.length; index++) {
    const prop = toRecord(declaredProps[index]);
    if (!prop) continue;
    const code = getString(prop.code);
    const uri = getString(prop.uri);
    const propType = getString(prop.type);
    if (code && propType === 'code') codeTypedProps.add(code);
    if (!uri || !uri.includes('#')) continue;
    if (uri.startsWith(HL7_CONCEPT_PROPERTY_NAMESPACE)) continue;
    const baseUri = uri.slice(0, uri.indexOf('#'));
    if (!baseUri || getCachedCodeSystem(baseUri, cache)) continue;
    issues.push(createValidationIssue({
      code: 'tx-codesystem-property-base-uri-unknown',
      path: `CodeSystem.property[${index}]`,
      resourceType: 'CodeSystem',
      customMessage:
        `The base property uri '${baseUri}' is not known for the property ` +
        `'${code ?? uri}', so the property values can not be validated fully`,
      severityOverride: 'warning',
    }));
  }

  if (codeTypedProps.size > 0) {
    const ownCodes = collectOwnCodes(codeSystem.concept);
    const supplements = getString(codeSystem.supplements);
    const baseCs = supplements ? resolveBaseCodeSystem(supplements, cache) : undefined;
    const reportedInvalid = new Set<string>();
    for (const node of walkWithDepth(codeSystem.concept, 'CodeSystem.concept')) {
      const props = Array.isArray(node.concept.property) ? node.concept.property : [];
      for (let j = 0; j < props.length; j++) {
        const entry = toRecord(props[j]);
        const propCode = getString(entry?.code);
        const valueCode = getString(entry?.valueCode);
        if (!propCode || !valueCode || !codeTypedProps.has(propCode)) continue;
        if (ownCodes.has(valueCode)) continue;
        if (baseCs && codeSystemHasCode(baseCs, valueCode)) continue;
        const dedupeKey = `${propCode}|${valueCode}`;
        if (reportedInvalid.has(dedupeKey)) continue;
        reportedInvalid.add(dedupeKey);
        issues.push(createValidationIssue({
          code: 'tx-codesystem-property-code-not-in-system',
          path: `${node.path}.property[${j}]`,
          resourceType: 'CodeSystem',
          customMessage: `The code '${valueCode}' is not a valid code in this code system`,
          severityOverride: 'warning',
        }));
      }
    }
  }

  if (hl7 && codeSystem.content === 'supplement') {
    const noDisplay = walkWithDepth(codeSystem.concept, 'CodeSystem.concept')
      .find(node => !getString(node.concept.display));
    if (noDisplay) {
      issues.push(createValidationIssue({
        code: 'tx-codesystem-concept-no-display',
        path: noDisplay.path,
        resourceType: 'CodeSystem',
        customMessage: 'HL7 Defined CodeSystems should ensure that every concept has a display',
        severityOverride: 'warning',
      }));
    }
  }
  return issues;
}

function validateReservedNestedConcepts(
  codeSystem: FhirRecord,
  supplements: string,
  cache: ValueSetCache,
): ValidationIssue[] {
  const baseCs = resolveBaseCodeSystem(supplements, cache);
  const patterns = extractReservedCodePatterns(baseCs);
  if (patterns.length === 0) return [];

  const issues: ValidationIssue[] = [];
  for (const node of walkWithDepth(codeSystem.concept, 'CodeSystem.concept')) {
    const code = getString(node.concept.code);
    if (!code || code.length > MAX_SAFE_REGEX_INPUT_LENGTH || (!node.hasParent && !node.hasChildren)) continue;
    if (!patterns.some(regex => regex.test(code))) continue;
    issues.push(createValidationIssue({
      code: 'tx-codesystem-supplement-reserved-nested',
      path: node.path,
      resourceType: 'CodeSystem',
      customMessage:
        `The code '${code}' is in a code space that the CodeSystem ${supplements} ` +
        'reserves for users to define their own codes. No hierarchy (subsumption) ' +
        'is defined in reserved code spaces, so it should not be nested in another concept, ' +
        'or have concepts nested in it',
      severityOverride: 'warning',
    }));
  }
  return issues;
}

export function extractReservedCodePatterns(codeSystem: unknown): RegExp[] {
  const record = toRecord(codeSystem);
  const extensions = Array.isArray(record?.extension) ? record.extension : [];
  const patterns: RegExp[] = [];
  for (const ext of extensions) {
    const extRec = toRecord(ext);
    if (extRec?.url !== RESERVED_CODE_SPACE_EXT) continue;
    const subExts = Array.isArray(extRec.extension) ? extRec.extension : [];
    for (const sub of subExts) {
      const subRec = toRecord(sub);
      if (subRec?.url !== 'reservedCodeSpace') continue;
      const raw = getString(subRec.valueString);
      if (!raw || !isSafeRegexPattern(raw)) continue;
      try {
        patterns.push(new RegExp(`^(?:${raw})$`));
      } catch {
        // Ignore malformed regex extensions in untrusted CodeSystems
      }
    }
  }
  return patterns;
}

export function resolveBaseCodeSystem(
  supplements: string,
  cache: ValueSetCache,
) {
  return getCachedCodeSystem(supplements, cache)
    ?? getCachedCodeSystem(stripVersion(supplements), cache);
}

function countLanguageLessDisplays(concepts: unknown): number {
  let count = 0;
  for (const node of walkWithDepth(concepts, 'CodeSystem.concept')) {
    if (getString(node.concept.display)) count += 1;
    const designations = Array.isArray(node.concept.designation) ? node.concept.designation : [];
    for (const item of designations) {
      const des = toRecord(item);
      if (des && !getString(des.language) && getString(des.value)) count += 1;
    }
  }
  return count;
}

function collectOwnCodes(concepts: unknown): Set<string> {
  const codes = new Set<string>();
  for (const node of walkWithDepth(concepts, 'CodeSystem.concept')) {
    const code = getString(node.concept.code);
    if (code) codes.add(code);
  }
  return codes;
}

function walkWithDepth(
  value: unknown,
  pathPrefix: string,
): Array<{ concept: FhirRecord; path: string; hasParent: boolean; hasChildren: boolean }> {
  if (!Array.isArray(value)) return [];
  const nodes: Array<{ concept: FhirRecord; path: string; hasParent: boolean; hasChildren: boolean }> = [];
  const pending: Array<{ value: unknown; path: string; hasParent: boolean }> = [];
  for (let i = value.length - 1; i >= 0; i--) {
    pending.push({ value: value[i], path: `${pathPrefix}[${i}]`, hasParent: false });
  }
  const visited = new WeakSet<object>();
  while (pending.length > 0) {
    const current = pending.pop()!;
    const concept = toRecord(current.value);
    if (!concept || visited.has(concept)) continue;
    visited.add(concept);
    const children = Array.isArray(concept.concept) ? concept.concept : [];
    nodes.push({ concept, path: current.path, hasParent: current.hasParent, hasChildren: children.length > 0 });
    for (let i = children.length - 1; i >= 0; i--) {
      pending.push({ value: children[i], path: `${current.path}.concept[${i}]`, hasParent: true });
    }
  }
  return nodes;
}

function stripVersion(canonical: string): string {
  const idx = canonical.indexOf('|');
  return idx >= 0 ? canonical.slice(0, idx) : canonical;
}

function toRecord(value: unknown): FhirRecord | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as FhirRecord
    : undefined;
}

function getString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}
