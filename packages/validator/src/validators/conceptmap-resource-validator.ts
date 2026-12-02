import type { ValidationIssue } from '@records-fhir/validation-types';
import { createValidationIssue } from '../issues/index.js';
import {
  codeSystemDisplayFor,
  codeSystemHasCode,
  getCachedCodeSystem,
  isTxOnlySystem,
  stripVersion,
} from './terminology-resource-utils.js';
import { ValueSetCache } from './valueset-cache.js';
import { ValueSetPackageLoader } from './valueset-package-loader.js';
import { ValueSetPackageResourceAccess } from './valueset-package-resource-access.js';
import type { CodeSystem, ValueSet } from './valueset-types.js';
import { validateConceptMapSemantics } from './conceptmap-semantic-rules.js';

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
