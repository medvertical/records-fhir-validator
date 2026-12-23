import type { ValidationIssue } from '@records-fhir/validation-types';
import { createValidationIssue } from '../issues/index.js';
import { validateConceptMapSemantics } from './conceptmap-semantic-rules.js';
import { ValueSetCache } from './valueset-cache.js';
import { ValueSetPackageLoader } from './valueset-package-loader.js';
import { ValueSetPackageResourceAccess } from './valueset-package-resource-access.js';
import type { CodeSystem, CodeSystemConcept, ValueSet } from './valueset-types.js';

const HL7_URL_PATTERNS = [
  /^http:\/\/hl7\.org\/fhir\//,
  /^http:\/\/terminology\.hl7\.org\//,
  /^https?:\/\/.*\.hl7\.org\//,
];

export const HL7_CONCEPT_PROPERTY_NAMESPACE = 'http://hl7.org/fhir/concept-properties#';

export const HL7_KNOWN_CONCEPT_PROPERTIES = new Set<string>([
  'status',
  'inactive',
  'effectiveDate',
  'deprecationDate',
  'deprecated',
  'notSelectable',
  'parent',
  'child',
  'partOf',
  'synonym',
  'comment',
  'comments',
  'itemWeight',
  'abstract-type',
  'kind',
  'interface',
]);

export const ALLOWED_FILTER_OPS = new Set([
  '=',
  'is-a',
  'descendent-of',
  'is-not-a',
  'regex',
  'in',
  'not-in',
  'generalizes',
  'exists',
]);

const TX_ONLY_CODE_SYSTEMS = new Set<string>([
  'http://loinc.org',
  'http://snomed.info/sct',
  'http://www.nlm.nih.gov/research/umls/rxnorm',
  'http://hl7.org/fhir/sid/icd-10',
  'http://hl7.org/fhir/sid/icd-10-cm',
  'http://hl7.org/fhir/sid/icd-9-cm',
  'http://hl7.org/fhir/sid/icd-11',
  'http://hl7.org/fhir/sid/cvx',
  'http://www.ama-assn.org/go/cpt',
  'http://unitsofmeasure.org',
  'http://www.whocc.no/atc',
]);

export function parseSystemVersionCode(
  value: string,
): { system: string; version?: string; code: string } | null {
  const hashIdx = value.lastIndexOf('#');
  if (hashIdx <= 0) return null;
  const left = value.slice(0, hashIdx);
  const code = value.slice(hashIdx + 1);
  if (!code) return null;
  if (!/^https?:\/\//.test(left) && !/^urn:/.test(left)) return null;
  const pipeIdx = left.indexOf('|');
  if (pipeIdx >= 0) {
    return { system: left.slice(0, pipeIdx), version: left.slice(pipeIdx + 1), code };
  }
  return { system: left, code };
}

export function codeSystemHasCode(cs: CodeSystem | undefined, code: string): boolean {
  return findCodeSystemConcept(cs, code) !== undefined;
}

export function codeSystemDisplayFor(cs: CodeSystem | undefined, code: string): string | undefined {
  const concept = findCodeSystemConcept(cs, code);
  return typeof concept?.display === 'string' ? concept.display : undefined;
}

export function countCodeSystemConcepts(concepts: CodeSystemConcept[] | undefined): number {
  if (!Array.isArray(concepts)) return 0;
  let count = 0;
  const stack: unknown[] = [...concepts];
  const visited = new WeakSet<object>();
  while (stack.length > 0) {
    const concept = stack.pop();
    if (!isRecord(concept) || visited.has(concept)) continue;
    visited.add(concept);
    count++;
    if (Array.isArray(concept.concept)) stack.push(...concept.concept);
  }
  return count;
}

export function getCachedCodeSystem(
  systemUrl: string | undefined,
  cache: ValueSetCache = new ValueSetCache(),
): CodeSystem | undefined {
  if (!systemUrl) return undefined;
  return (
    cache.getCodeSystem(systemUrl) ??
    cache.getCodeSystemFile(systemUrl) ??
    undefined
  );
}

export function stripVersion(url: string): string {
  const idx = url.indexOf('|');
  return idx >= 0 ? url.slice(0, idx) : url;
}

export function isTxOnlySystem(url: string): boolean {
  return TX_ONLY_CODE_SYSTEMS.has(stripVersion(url));
}

export function isHl7Url(url: string): boolean {
  return HL7_URL_PATTERNS.some(p => p.test(url));
}

export function isAbsoluteUri(uri: string): boolean {
  return /^https?:\/\//.test(uri) || /^urn:/.test(uri);
}

function findCodeSystemConcept(
  cs: CodeSystem | undefined,
  code: string,
): CodeSystemConcept | undefined {
  if (!cs || !Array.isArray(cs.concept)) return undefined;
  const stack: unknown[] = [...cs.concept];
  const visited = new WeakSet<object>();
  while (stack.length > 0) {
    const concept = stack.pop();
    if (!isRecord(concept) || visited.has(concept)) continue;
    visited.add(concept);
    if (isCodeSystemConcept(concept) && concept.code === code) return concept;
    if (Array.isArray(concept.concept)) stack.push(...concept.concept);
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isCodeSystemConcept(
  value: Record<string, unknown>,
): value is Record<string, unknown> & CodeSystemConcept {
  return typeof value.code === 'string';
}

interface ResolvedConceptMapValueSet {
  url: string;
  codes: Set<string>;
}

const loadedValueSetsByRun = new WeakMap<
  ReadonlyMap<string, CodeSystem>,
  Map<string, ResolvedConceptMapValueSet>
>();

/**
 * Validate ConceptMap source and target codes and displays against their
 * CodeSystems, matching the diagnostics Java emits in `R5.cs-val-cm-base`.
 * Codes are only judged against a CodeSystem whose content is complete; the
 * reference validator leaves the others unchecked as well.
 */
export interface ConceptMapValidationOptions {
  /** True when running without a terminology server (e.g. `local-only` / `-tx n/a`). */
  noTerminologyServer?: boolean;
  /** Supporting ConceptMaps registered alongside this run (for reverse-map checks). */
  otherConceptMaps?: readonly Record<string, unknown>[];
}

export function validateConceptMapResource(
  cm: unknown,
  cache: ValueSetCache = new ValueSetCache(),
  codeSystems: ReadonlyMap<string, CodeSystem> = new Map(),
  options: ConceptMapValidationOptions = {},
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const conceptMap = asRecord(cm);
  const groups = Array.isArray(conceptMap?.group) ? conceptMap.group : [];
  const codeSystemFor = (system: string | undefined, version: unknown) => {
    const identity = systemIdentity(system, version);
    if (!identity) return undefined;
    const found = codeSystems.get(identity.key) ?? getCachedCodeSystem(identity.key, cache);
    return !identity.version || found?.version === identity.version ? found : undefined;
  };

  for (let gi = 0; gi < groups.length; gi++) {
    const group = asRecord(groups[gi]);
    const sourceSystem = typeof group?.source === 'string' ? group.source : undefined;
    const targetSystem = typeof group?.target === 'string' ? group.target : undefined;

    issues.push(
      ...describeUncheckedSide(sourceSystem, group?.sourceVersion, gi, 'source', options.noTerminologyServer === true),
      ...describeUncheckedSide(targetSystem, group?.targetVersion, gi, 'target', options.noTerminologyServer === true),
    );

    const sourceCs = sourceSystem && !isTxOnlySystem(sourceSystem) ? codeSystemFor(sourceSystem, group?.sourceVersion) : undefined;
    const targetCs = targetSystem && !isTxOnlySystem(targetSystem) ? codeSystemFor(targetSystem, group?.targetVersion) : undefined;
    const runValueSets = loadedValueSetsByRun.get(codeSystems);
    const sourceVs = conceptMap && !(sourceSystem && isTxOnlySystem(sourceSystem))
      ? resolveConceptMapValueSet(conceptMap, 'source', cache, runValueSets)
      : undefined;
    const targetVs = conceptMap && !(targetSystem && isTxOnlySystem(targetSystem))
      ? resolveConceptMapValueSet(conceptMap, 'target', cache, runValueSets)
      : undefined;
    const elements = Array.isArray(group?.element) ? group.element : [];
    for (let ei = 0; ei < elements.length; ei++) {
      const element = asRecord(elements[ei]);
      const elementPath = `ConceptMap.group[${gi}].element[${ei}]`;
      const sourceCsIssues = sourceCs && sourceSystem
        ? checkMappedCode(element, sourceCs, sourceSystem, elementPath, 'source')
        : [];
      issues.push(...sourceCsIssues);
      if (sourceVs && !sourceCsIssues.some(i => i.code === 'tx-conceptmap-source-code-invalid')) {
        issues.push(...checkMappedValueSetCode(element, sourceVs, sourceSystem, elementPath, 'source'));
      }
      const targets = Array.isArray(element?.target) ? element.target : [];
      for (let ti = 0; ti < targets.length; ti++) {
        const targetRecord = asRecord(targets[ti]);
        const targetPath = `${elementPath}.target[${ti}]`;
        const targetCsIssues = targetCs && targetSystem
          ? checkMappedCode(targetRecord, targetCs, targetSystem, targetPath, 'target')
          : [];
        issues.push(...targetCsIssues);
        if (targetVs && !targetCsIssues.some(i => i.code === 'tx-conceptmap-target-code-invalid')) {
          issues.push(...checkMappedValueSetCode(targetRecord, targetVs, targetSystem, targetPath, 'target'));
        }
      }
    }
  }

  if (conceptMap) {
    issues.push(...validateConceptMapSemantics(conceptMap, codeSystemFor, options.otherConceptMaps));
  }

  return issues;
}

/** Why the codes on one side of a group go unchecked, as the reference validator says it. */
function describeUncheckedSide(
  system: string | undefined,
  version: unknown,
  gi: number,
  side: 'source' | 'target',
  noTerminologyServer: boolean,
): ValidationIssue[] {
  const label = side === 'source' ? 'Source' : 'Target';
  if (!system) {
    return [createValidationIssue({
      code: `tx-conceptmap-${side}-missing`,
      path: `ConceptMap.group[${gi}]`,
      resourceType: 'ConceptMap',
      customMessage: `No ${label} Code System, so the ${side} codes cannot be checked`,
      severityOverride: 'warning',
    })];
  }
  if (!isTxOnlySystem(system)) return [];
  if (noTerminologyServer) {
    const identity = systemIdentity(system, version);
    const qualified = identity?.key ?? system;
    return [createValidationIssue({
      code: 'tx-conceptmap-no-tx-server',
      path: `ConceptMap.group[${gi}]`,
      resourceType: 'ConceptMap',
      customMessage:
        `The codes from the CodeSystem ${qualified} have not been validated because there is no terminology server`,
      severityOverride: 'warning',
    })];
  }
  return [createValidationIssue({
    code: `tx-conceptmap-${side}-tx-only`,
    path: `ConceptMap.group[${gi}].${side}`,
    resourceType: 'ConceptMap',
    customMessage:
      `${label} Code System ${system} is only supported on the terminology server, ` +
      `so the ${side} codes are not validated for performance reasons`,
    severityOverride: 'information',
  })];
}

/** The CodeSystems a ConceptMap maps between, read from the local packages. */
export async function loadConceptMapCodeSystems(
  cm: unknown,
  fhirVersion: 'R4' | 'R5' | 'R6',
  cache: ValueSetCache = new ValueSetCache(),
  terminologyPackageDirectories?: readonly string[],
): Promise<Map<string, CodeSystem>> {
  const codeSystems = new Map<string, CodeSystem>();
  const conceptMap = asRecord(cm);
  if (conceptMap?.resourceType !== 'ConceptMap') return codeSystems;
  const loader = new ValueSetPackageLoader(
    cache,
    terminologyPackageDirectories
      ? new ValueSetPackageResourceAccess([...terminologyPackageDirectories])
      : undefined,
  );
  const groups = Array.isArray(conceptMap.group) ? conceptMap.group : [];
  for (const group of groups.map(asRecord)) {
    for (const [system, version] of [[group?.source, group?.sourceVersion], [group?.target, group?.targetVersion]]) {
      const identity = systemIdentity(system, version);
      if (!identity || codeSystems.has(identity.key) || isTxOnlySystem(identity.url)) continue;
      const loaded = await loader.loadCodeSystem(
        identity.url, fhirVersion.slice(1), identity.version,
      ).catch(() => null);
      if (loaded && (!identity.version || loaded.version === identity.version)) codeSystems.set(identity.key, loaded);
    }
  }
  const runValueSets = new Map<string, ResolvedConceptMapValueSet>();
  for (const vsUrl of conceptMapValueSetUrls(conceptMap)) {
    const vs = await loader.loadValueSetResource(vsUrl, fhirVersion).catch(() => null);
    if (!vs) continue;
    const versioned = vs.version ? `${vs.url ?? stripVersion(vsUrl)}|${vs.version}` : vsUrl;
    const codes = await loader.loadValueSet(vsUrl, fhirVersion).catch(() => null);
    const incomplete = await loader.hasIncompleteExpansion(vsUrl, fhirVersion).catch(() => true);
    const unenumerable = await loader.getUnenumerableSystemIncludes(vsUrl, fhirVersion).catch(() => ['unknown']);
    if (codes && codes.length > 0 && !incomplete && unenumerable.length === 0) {
      runValueSets.set(vsUrl, { url: versioned, codes: new Set(codes) });
      continue;
    }
    const directCodes = extractDirectValueSetCodes(vs);
    if (directCodes && directCodes.size > 0) {
      runValueSets.set(vsUrl, { url: versioned, codes: directCodes });
    }
  }
  if (runValueSets.size > 0) loadedValueSetsByRun.set(codeSystems, runValueSets);
  return codeSystems;
}

function systemIdentity(system: unknown, version: unknown): { url: string; version?: string; key: string } | undefined {
  if (typeof system !== 'string' || !system) return undefined;
  const [url, canonicalVersion] = system.split('|');
  const resolvedVersion = typeof version === 'string' && version ? version : canonicalVersion || undefined;
  return { url, version: resolvedVersion, key: resolvedVersion ? `${url}|${resolvedVersion}` : url };
}

function checkMappedCode(
  mapped: Record<string, unknown> | undefined,
  cs: CodeSystem,
  system: string,
  path: string,
  side: 'source' | 'target',
): ValidationIssue[] {
  if (typeof mapped?.code !== 'string') return [];
  if (!codeSystemHasCode(cs, mapped.code)) {
    if (cs.content !== 'complete') return [];
    const versioned = typeof cs.version === 'string' ? `${cs.url ?? system}|${cs.version}` : cs.url ?? system;
    return [createValidationIssue({
      code: `tx-conceptmap-${side}-code-invalid`,
      path: `${path}.code`,
      resourceType: 'ConceptMap',
      customMessage: `The ${side} code '${mapped.code}' is not valid in the code system ${versioned}`,
      severityOverride: 'error',
    })];
  }
  const expected = codeSystemDisplayFor(cs, mapped.code);
  if (typeof mapped.display !== 'string' || !expected) return [];
  if (expected.toLowerCase() === mapped.display.toLowerCase()) return [];
  return [createValidationIssue({
    code: `tx-conceptmap-${side}-display-invalid`,
    path: `${path}.code`,
    resourceType: 'ConceptMap',
    customMessage:
      `The ${side} display '${mapped.display}' for the code '${system}#${mapped.code}' ` +
      `is not valid. Possible displays: '${expected}'`,
    severityOverride: 'warning',
  })];
}

function conceptMapValueSetUrls(conceptMap: Record<string, unknown>): string[] {
  const fields = [
    'sourceScopeCanonical', 'sourceScopeUri', 'sourceCanonical', 'sourceUri',
    'targetScopeCanonical', 'targetScopeUri', 'targetCanonical', 'targetUri',
  ];
  return [...new Set(fields.map(f => conceptMap[f]).filter((v): v is string => typeof v === 'string' && v.length > 0))];
}

function resolveConceptMapValueSet(
  conceptMap: Record<string, unknown>,
  side: 'source' | 'target',
  cache: ValueSetCache,
  runValueSets?: ReadonlyMap<string, ResolvedConceptMapValueSet>,
): ResolvedConceptMapValueSet | undefined {
  const fields = side === 'source'
    ? ['sourceScopeCanonical', 'sourceScopeUri', 'sourceCanonical', 'sourceUri']
    : ['targetScopeCanonical', 'targetScopeUri', 'targetCanonical', 'targetUri'];
  const vsUrl = fields.map(f => conceptMap[f]).find((v): v is string => typeof v === 'string' && v.length > 0);
  if (!vsUrl) return undefined;
  const runScoped = runValueSets?.get(vsUrl) ?? runValueSets?.get(stripVersion(vsUrl));
  if (runScoped) return runScoped;
  const vs = cache.getValueSetFile(vsUrl) ?? cache.getValueSetFile(stripVersion(vsUrl)) ?? undefined;
  if (vs && !hasExhaustiveLocalComposition(vs)) return undefined;
  const versioned = vs?.version ? `${vs.url ?? stripVersion(vsUrl)}|${vs.version}` : vsUrl;
  const cachedCodes = cache.getExpandedCodes(vsUrl) ?? cache.getExpandedCodes(stripVersion(vsUrl));
  if (cachedCodes && cachedCodes.size > 0) return { url: versioned, codes: cachedCodes };
  const directCodes = vs ? extractDirectValueSetCodes(vs) : undefined;
  return directCodes && directCodes.size > 0 ? { url: versioned, codes: directCodes } : undefined;
}

function hasExhaustiveLocalComposition(vs: ValueSet): boolean {
  if (vs.expansion?.contains?.length) return true;
  const includes = vs.compose?.include ?? [];
  return includes.length > 0 && !includes.some(inc => !inc.concept?.length || inc.filter?.length || inc.valueSet?.length);
}

function extractDirectValueSetCodes(vs: ValueSet): Set<string> | undefined {
  if (vs.expansion?.contains?.length) {
    const out = new Set<string>();
    const visit = (entries: NonNullable<ValueSet['expansion']>['contains']) => {
      for (const e of entries ?? []) {
        if (e.code) { out.add(e.code); if (e.system) out.add(`${e.system}|${e.code}`); }
        if (e.contains?.length) visit(e.contains);
      }
    };
    visit(vs.expansion.contains);
    return out;
  }
  const includes = vs.compose?.include ?? [];
  if (includes.length === 0 || includes.some(inc => !inc.concept?.length || inc.filter?.length || inc.valueSet?.length)) return undefined;
  const out = new Set<string>();
  for (const inc of includes) {
    const sys = inc.system?.split('|')[0];
    for (const c of inc.concept ?? []) {
      if (c.code) { out.add(c.code); if (sys) out.add(`${sys}|${c.code}`); }
    }
  }
  return out;
}

function checkMappedValueSetCode(
  mapped: Record<string, unknown> | undefined,
  vs: ResolvedConceptMapValueSet,
  system: string | undefined,
  path: string,
  side: 'source' | 'target',
): ValidationIssue[] {
  if (typeof mapped?.code !== 'string') return [];
  const baseSystem = system ? stripVersion(system) : undefined;
  const key = baseSystem ? `${baseSystem}|${mapped.code}` : mapped.code;
  if (vs.codes.has(key) || (!baseSystem && vs.codes.has(mapped.code))) return [];
  return [createValidationIssue({
    code: `tx-conceptmap-${side}-code-invalid`,
    path: `${path}.code`,
    resourceType: 'ConceptMap',
    customMessage: `The ${side} code '${mapped.code}' is not valid in the value set ${vs.url}`,
    severityOverride: 'error',
  })];
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

type FhirRecord = Record<string, unknown>;

export interface ConceptNode {
  concept: FhirRecord;
  path: string;
}

const HL7_STANDARD_PROPERTY_TYPES: Record<string, string> = {
  status: 'code',
  inactive: 'boolean',
  effectiveDate: 'dateTime',
  deprecationDate: 'dateTime',
  retirementDate: 'dateTime',
  notSelectable: 'boolean',
  parent: 'code',
  child: 'code',
  partOf: 'code',
  synonym: 'code',
  comment: 'string',
  comments: 'string',
  itemWeight: 'decimal',
};

const PROPERTY_VALUE_FIELDS: Array<[string, string]> = [
  ['valueCode', 'code'],
  ['valueCoding', 'Coding'],
  ['valueString', 'string'],
  ['valueInteger', 'integer'],
  ['valueBoolean', 'boolean'],
  ['valueDateTime', 'dateTime'],
  ['valueDecimal', 'decimal'],
];

/**
 * Validate `CodeSystem.property` declarations (duplicates, standard URI/code/type)
 * and `concept.property` / `concept.designation` semantics.
 */
export function validateCodeSystemPropertyAndDesignationRules(
  codeSystem: FhirRecord,
  conceptNodes: ConceptNode[],
  fhirVersion: 'R4' | 'R5' | 'R6',
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const declaredByCode = validateDeclaredCodeSystemProperties(codeSystem, fhirVersion, issues);
  validateConceptDesignationsAndProperties(codeSystem, conceptNodes, declaredByCode, issues);
  return issues;
}

function validateDeclaredCodeSystemProperties(
  codeSystem: FhirRecord,
  fhirVersion: 'R4' | 'R5' | 'R6',
  issues: ValidationIssue[],
): Map<string, { type?: string; uri?: string }> {
  const declaredProps = Array.isArray(codeSystem.property) ? codeSystem.property : [];
  const seenCodes = new Set<string>();
  const seenUris = new Set<string>();
  const declaredByCode = new Map<string, { type?: string; uri?: string }>();

  for (let index = 0; index < declaredProps.length; index++) {
    const property = toRecord(declaredProps[index]);
    if (!property) continue;
    const code = getString(property.code);
    const uri = getString(property.uri);
    const propType = getString(property.type);
    const path = `CodeSystem.property[${index}]`;

    if (code) {
      if (seenCodes.has(code)) {
        issues.push(createValidationIssue({
          code: 'business-rule-cs-property-duplicate-code', path, resourceType: 'CodeSystem',
          customMessage: `A property is already defined with the code '${code}'`, severityOverride: 'error',
        }));
      } else {
        seenCodes.add(code);
        declaredByCode.set(code, { type: propType, uri });
      }
    }

    if (code && !uri) {
      if (HL7_KNOWN_CONCEPT_PROPERTIES.has(code)) {
        issues.push(createValidationIssue({
          code: 'business-rule-cs-property-standard-uri',
          path,
          resourceType: 'CodeSystem',
          customMessage:
            `This property has only the standard code ('${code}') but not the standard URI ` +
            `'${HL7_CONCEPT_PROPERTY_NAMESPACE}${code}', so it has no clearly defined meaning in the terminology ecosystem`,
          severityOverride: 'warning',
        }));
        const expectedType = HL7_STANDARD_PROPERTY_TYPES[code];
        if (propType && expectedType && propType !== expectedType) {
          issues.push(createValidationIssue({
            code: 'business-rule-cs-property-type',
            path,
            resourceType: 'CodeSystem',
            customMessage: `Wrong type '${propType}': The code '${code}' identifies a property that has the type '${expectedType}'`,
            severityOverride: 'warning',
          }));
        }
      } else {
        issues.push(createValidationIssue({
          code: 'tx-codesystem-property-no-uri',
          path,
          resourceType: 'CodeSystem',
          customMessage:
            `This property has only a code ('${code}') and not a URI, ` +
            'so it has no clearly defined meaning in the terminology ecosystem',
          severityOverride: 'information',
        }));
      }
    }

    if (!uri) continue;
    if (seenUris.has(uri)) {
      issues.push(createValidationIssue({
        code: 'business-rule-cs-property-duplicate-uri', path, resourceType: 'CodeSystem',
        customMessage: `A property is already defined with the URI '${uri}'`, severityOverride: 'error',
      }));
      continue;
    }
    seenUris.add(uri);

    if (!uri.startsWith(HL7_CONCEPT_PROPERTY_NAMESPACE)) continue;
    const suffix = uri.slice(HL7_CONCEPT_PROPERTY_NAMESPACE.length);
    if (!HL7_KNOWN_CONCEPT_PROPERTIES.has(suffix)) {
      if (fhirVersion !== 'R4') {
        issues.push(createValidationIssue({
          code: 'tx-codesystem-property-uri-unresolvable',
          path,
          resourceType: 'CodeSystem',
          customMessage:
            `The uri '${uri}' for the property '${code ?? suffix}' implies ` +
            'a property exists in the referenced HL7 CodeSystem, but none was found',
          severityOverride: 'warning',
        }));
      }
      issues.push(createValidationIssue({
        code: 'business-rule-cs-unknown-hl7-property',
        path,
        resourceType: 'CodeSystem',
        customMessage:
          `Unknown CodeSystem Property '${uri}'. ` +
          'If you are creating your own property, do not create it in the HL7 namespace',
        severityOverride: 'error',
      }));
      continue;
    }

    if (code && code !== suffix) {
      issues.push(createValidationIssue({
        code: 'business-rule-cs-property-uri-code',
        path,
        resourceType: 'CodeSystem',
        customMessage:
          `The URI '${uri}' is normally assigned the code '${suffix}'. ` +
          `Using the code '${code}' will usually create confusion in ValueSet filters etc`,
        severityOverride: 'error',
      }));
    }
    const expectedType = HL7_STANDARD_PROPERTY_TYPES[suffix];
    if (propType && expectedType && propType !== expectedType) {
      issues.push(createValidationIssue({
        code: 'business-rule-cs-property-type',
        path,
        resourceType: 'CodeSystem',
        customMessage: `Wrong type '${propType}': The URI '${uri}' identifies a property that has the type '${expectedType}'`,
        severityOverride: 'error',
      }));
    }
  }
  return declaredByCode;
}

function validateConceptDesignationsAndProperties(
  codeSystem: FhirRecord,
  conceptNodes: ConceptNode[],
  declaredByCode: Map<string, { type?: string; uri?: string }>,
  issues: ValidationIssue[],
): void {
  const baseLang = getString(codeSystem.language);
  const allCodes = new Set(conceptNodes.map(n => getString(n.concept.code)).filter((c): c is string => Boolean(c)));
  const isComplete = codeSystem.content === 'complete';

  for (const node of conceptNodes) {
    const designations = Array.isArray(node.concept.designation) ? node.concept.designation : [];
    const baseDisplay = getString(node.concept.display) ?? '';
    const seenNoUseByLang = new Map<string, string>();
    for (let di = 0; di < designations.length; di++) {
      const des = toRecord(designations[di]);
      if (!des || des.use !== undefined) continue;
      const desLang = getString(des.language) ?? baseLang;
      const langKey = (desLang ?? '').toLowerCase();
      if (baseLang && desLang && langKey === baseLang.toLowerCase()) {
        issues.push(createValidationIssue({
          code: 'business-rule-cs-designation-use',
          path: `${node.path}.designation[${di}]`,
          resourceType: 'CodeSystem',
          customMessage:
            `The designation '${getString(des.value) ?? ''}' has no use and is in the same language ` +
            `('${desLang}'), so is not differentiated from the base display ('${baseDisplay}')`,
          severityOverride: 'warning',
        }));
      } else {
        const priorValue = seenNoUseByLang.get(langKey);
        if (priorValue !== undefined) {
          const langLabel = desLang ? ` ('${desLang}')` : '';
          issues.push(createValidationIssue({
            code: 'business-rule-cs-designation-use',
            path: `${node.path}.designation[${di}]`,
            resourceType: 'CodeSystem',
            customMessage:
              `The designation '${getString(des.value) ?? ''}' has no use and is in the same language` +
              `${langLabel} as another designation ('${priorValue}')`,
            severityOverride: 'warning',
          }));
        } else {
          seenNoUseByLang.set(langKey, getString(des.value) ?? '');
        }
      }
    }

    const props = Array.isArray(node.concept.property) ? node.concept.property : [];
    for (let pi = 0; pi < props.length; pi++) {
      const prop = toRecord(props[pi]);
      if (!prop) continue;
      const propCode = getString(prop.code);
      const propPath = `${node.path}.property[${pi}]`;
      const declared = propCode ? declaredByCode.get(propCode) : undefined;
      if (propCode && !declared) {
        issues.push(createValidationIssue({
          code: 'business-rule-cs-concept-property-definition',
          path: propPath,
          resourceType: 'CodeSystem',
          customMessage:
            `The property '${propCode}' has no definition in CodeSystem.property. ` +
            "Many terminology tools won't know what to do with it",
          severityOverride: 'warning',
        }));
      }

      const valueField = PROPERTY_VALUE_FIELDS.find(([field]) => prop[field] !== undefined);
      const actualType = valueField?.[1];
      const rawValue = valueField ? prop[valueField[0]] : undefined;
      if (declared?.type && actualType && actualType !== declared.type) {
        issues.push(createValidationIssue({
          code: 'business-rule-cs-concept-property-type',
          path: propPath,
          resourceType: 'CodeSystem',
          customMessage:
            `The property '${propCode}' has the invalid type '${actualType}', ` +
            `when it is defined to have the type '${declared.type}'`,
          severityOverride: 'error',
        }));
      }

      if (propCode === 'synonym' || declared?.uri === `${HL7_CONCEPT_PROPERTY_NAMESPACE}synonym`) {
        const synCode = rawValue !== undefined && rawValue !== null ? String(rawValue) : undefined;
        if (synCode && isComplete && !allCodes.has(synCode)) {
          issues.push(createValidationIssue({
            code: 'business-rule-cs-synonym-code',
            path: propPath,
            resourceType: 'CodeSystem',
            customMessage: `The synonym '${synCode}' is not also defined in the code system`,
            severityOverride: 'warning',
          }));
        }
      }
    }
  }
}

function toRecord(value: unknown): FhirRecord | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as FhirRecord
    : undefined;
}

function getString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}
