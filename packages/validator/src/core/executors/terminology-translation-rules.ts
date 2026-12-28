import type { ValidationIssue } from '@records-fhir/validation-types';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { BoundedLruCache } from '../../cache/bounded-lru-cache.js';
import { isHl7CoreNamespaceUrl } from './terminology-code-system-result-issues.js';
import type { SupportingResourceRegistry } from '../implementation-guide-conformance.js';
import { createValidationIssue } from '../../issues/index.js';
import { createTerminologyIssue } from '../../terminology/terminology-provider.js';
import { isRejectedCodeSystemDisplayResult, isVerifiedCodeSystemResult, type CodeSystemValidationResult } from '../../validators/code-system-validation-evidence.js';
import { inInstalledHl7CodeSystemSpace } from '../../validators/hl7-registrar-packages.js';
import { isImportedNamedCodeRejection } from '../../validators/imported-terminology-inventory.js';
import { exampleCodeSystemUrls } from '../../validators/package-defined-urls.js';
import { hasAuthoritativeDisplayMismatch } from '../../validators/terminology-api-cache.js';
import { isAssertableCodeSystem } from '../../validators/terminology-api-client.js';
import { canDelegateCodeValidation, hasTerminologyServer, isTerminologyServerEligible } from '../../validators/terminology-valueset-validate-code-request.js';
import { ValueSetCache } from '../../validators/valueset-cache.js';
import { ValueSetPackageLoader } from '../../validators/valueset-package-loader.js';
import { knownDeclarationsDeclaringCanonical } from '../../validators/valueset-package-search.js';
import { isExternalCodeSystem, type CodeSystem } from '../../validators/valueset-types.js';
import type { TerminologyDefinitionLookup, ValueSetValidator } from '../../validators/valueset-validator.js';

export type TerminologyBindingValidationPort = Pick<
  ValueSetValidator,
  "validateBinding"
> & Partial<Pick<ValueSetValidator, "pinBindingToProfile" | "getResolutionConfig">>;

export type TerminologyCodeSystemValidationPort = Pick<
  ValueSetValidator,
  "validateCodeInCodeSystem" | "validateCodeInLocalCodeSystemOnly"
> & Partial<Pick<ValueSetValidator, "getDefinitionLookup" | "validateCodeInLocalCodeSystemWithLanguage">>;

export type TerminologyValidationPort = Pick<
  ValueSetValidator,
  | "setResolutionConfig"
  | "getResolutionConfig"
  | "clearCache"
  | "resolveCodeMembership"
  | "resolveSubsumption"
> &
  // Optional so a port without host packages (test doubles, embedders) needs no scope binding.
  Partial<Pick<ValueSetValidator, "setSourceContext" | "withSourceContext">> &
  TerminologyBindingValidationPort &
  TerminologyCodeSystemValidationPort;

export type { TerminologyDefinitionLookup } from "../../validators/valueset-validator.js";

export type TerminologyLocalCodeSystemValidationPort = Pick<
  TerminologyCodeSystemValidationPort, 'validateCodeInLocalCodeSystemOnly' | 'getDefinitionLookup' | 'validateCodeInLocalCodeSystemWithLanguage'
>;

type CodeSystemArguments = Parameters<TerminologyValidationPort['validateCodeInCodeSystem']>;
type LocalCodeSystemArguments = Parameters<TerminologyValidationPort['validateCodeInLocalCodeSystemOnly']>;
type LocalPort = TerminologyLocalCodeSystemValidationPort;
interface InvocationEvidence {
  actualLocal: LocalPort['validateCodeInLocalCodeSystemOnly'];
  actualLocalWithLanguage?: LocalPort['validateCodeInLocalCodeSystemWithLanguage'];
  requestCodeSystem: (...arguments_: CodeSystemArguments) => Promise<CodeSystemValidationResult | null>;
  attempted: Set<string>;
  exact: Map<string, CodeSystemValidationResult>;
  displayExact: Map<string, CodeSystemValidationResult>;
}
const invocationEvidence = new WeakMap<object, InvocationEvidence>();

export type TerminologyDisplayReconciler = (issues: ValidationIssue[]) => ValidationIssue[];

function exactKey(arguments_: CodeSystemArguments): string | undefined {
  const [code, system, display, fhirVersion, version, language] = arguments_;
  if (arguments_.length > 6 || !code || !system || typeof code !== 'string' || typeof system !== 'string'
    || [display, version, language].some(value => value !== undefined && typeof value !== 'string')
    || (fhirVersion !== undefined && !['R4', 'R5', 'R6'].includes(fhirVersion))) return undefined;
  return JSON.stringify([code, system, display, fhirVersion, version, language]);
}

/** One validation run owns the coding evidence; no result crosses its source scope. */
export function createTerminologyEvidencePort(port: TerminologyValidationPort): TerminologyValidationPort {
  const verified = new Map<string, CodeSystemValidationResult>();
  const attempted = new Set<string>();
  const exact = new Map<string, CodeSystemValidationResult>();
  const displayExact = new Map<string, CodeSystemValidationResult>();
  const key = (arguments_: CodeSystemArguments | LocalCodeSystemArguments) => JSON.stringify(arguments_);
  const actualLocal = invocationEvidence.get(port)?.actualLocal
    ?? ((...arguments_: LocalCodeSystemArguments) => port.validateCodeInLocalCodeSystemOnly(...arguments_));
  const actualLocalWithLanguage = invocationEvidence.get(port)?.actualLocalWithLanguage
    ?? port.validateCodeInLocalCodeSystemWithLanguage?.bind(port);
  const validateCodeInCodeSystem = async (...arguments_: CodeSystemArguments) => {
    const result = await port.validateCodeInCodeSystem(...arguments_);
    const exactQuery = exactKey(arguments_);
    if (exactQuery !== undefined) attempted.add(exactQuery);
    if (isVerifiedCodeSystemResult(result)) {
      verified.set(key(arguments_), result);
      if (exactQuery !== undefined) exact.set(exactQuery, result);
    }
    if (isVerifiedCodeSystemResult(result) || isRejectedCodeSystemDisplayResult(result)) {
      if (exactQuery !== undefined) displayExact.set(exactQuery, result);
    }
    return result;
  };
  const validateCodeInLocalCodeSystemOnly = async (...arguments_: LocalCodeSystemArguments) => {
    const result = await port.validateCodeInLocalCodeSystemOnly(...arguments_);
    return result ?? verified.get(key(arguments_)) ?? null;
  };

  // Host ports can be classes with private fields. Other methods must retain
  // their original receiver rather than being called on the run wrapper.
  const wrapper = new Proxy(port, {
    get(target, property) {
      if (property === 'validateCodeInCodeSystem') return validateCodeInCodeSystem;
      if (property === 'validateCodeInLocalCodeSystemOnly') return validateCodeInLocalCodeSystemOnly;
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const requestCodeSystem = async (...arguments_: CodeSystemArguments) => {
    const config = port.getResolutionConfig();
    const [, system, , fhirVersion] = arguments_;
    if (!canDelegateCodeValidation(config)) return null;
    const preferred = (config.servers ?? []).some(server =>
      isTerminologyServerEligible(server, fhirVersion) && server.preferredSystems?.includes(system));
    if (!preferred && !(isExternalCodeSystem(system) && hasTerminologyServer(config, undefined, fhirVersion))) return null;
    return validateCodeInCodeSystem(...arguments_);
  };
  invocationEvidence.set(wrapper, { actualLocal, actualLocalWithLanguage, requestCodeSystem, attempted, exact, displayExact });
  return wrapper;
}

/** Deep scanning may reuse evidence only for the owning resource's exact request. */
export async function validateLocalWithInvocationEvidence(
  port: LocalPort,
  arguments_: LocalCodeSystemArguments,
  displayLanguage?: string,
  rootOwned = true,
  delegateMissing = false,
): Promise<CodeSystemValidationResult | null> {
  const evidence = invocationEvidence.get(port);
  const [code, system, display, fhirVersion, version] = arguments_;
  const query = arguments_.length <= 5 ? exactKey([code, system, display, fhirVersion, version, displayLanguage]) : undefined;
  const actualLanguageLocal = evidence?.actualLocalWithLanguage ?? port.validateCodeInLocalCodeSystemWithLanguage?.bind(port);
  const local = actualLanguageLocal && query !== undefined
    ? await actualLanguageLocal(code, system, display, fhirVersion, version, displayLanguage)
    : evidence ? await evidence.actualLocal(...arguments_)
    : await port.validateCodeInLocalCodeSystemOnly(...arguments_);
  const unverifiedExternalRejection = Boolean(
    local
    && !local.valid
    && isExternalCodeSystem(system)
    && !isVerifiedCodeSystemResult(local)
    && !isImportedNamedCodeRejection(local, code, system, fhirVersion, version),
  );
  if (local !== null && !unverifiedExternalRejection) return local;
  if (!evidence || !rootOwned || arguments_.length > 5 || query === undefined) {
    return unverifiedExternalRejection ? null : local;
  }
  const receipt = evidence.exact.get(query);
  if (receipt || !delegateMissing || evidence.attempted.has(query)) return receipt ?? null;
  // A deep Coding needs its own request; another edition/display receipt is not authority.
  const result = await evidence.requestCodeSystem(code, system, display, fhirVersion, version, displayLanguage);
  return result && (isVerifiedCodeSystemResult(result) || isRejectedCodeSystemDisplayResult(result)) ? result : null;
}

/** Resolve only absent local display authority with this run's actual exact display response. */
export function reconcileInvocationDisplayUnknowns(
  port: TerminologyValidationPort,
  issues: ValidationIssue[],
  fhirVersion: 'R4' | 'R5' | 'R6',
  displayLanguage?: string,
): ValidationIssue[] {
  const evidence = invocationEvidence.get(port);
  if (!evidence) return issues;
  return issues.filter(issue => {
    const details = issue.details;
    if (issue.code !== 'terminology-display-unverified' || !details || typeof details !== 'object' || details.localDisplayAuthority !== false
      || typeof details.code !== 'string' || typeof details.system !== 'string' || typeof details.display !== 'string'
      || !Array.isArray(details.requestedCodeSystemVersions)) return true;
    const isPositiveDisplayReceipt = (result: CodeSystemValidationResult | undefined): boolean =>
      result !== undefined && isVerifiedCodeSystemResult(result)
      && result.valid && result.reason === undefined && !result.incompleteCodeSystem
      && !result.issues?.some(entry => entry.severity === 'error');
    const results = details.requestedCodeSystemVersions.map(version => {
      if (version !== null && typeof version !== 'string') return undefined;
      const query = exactKey([details.code as string, details.system as string, details.display as string,
        fhirVersion, version ?? undefined, displayLanguage]);
      const result = query === undefined ? undefined : evidence.displayExact.get(query);
      return result;
    });
    const barePositiveAccepted = details.codeSystemVersion === undefined
      && isExternalCodeSystem(details.system)
      && (() => {
        const bareQuery = exactKey([details.code as string, details.system as string, details.display as string,
          fhirVersion, undefined, displayLanguage]);
        return bareQuery !== undefined && isPositiveDisplayReceipt(evidence.displayExact.get(bareQuery));
      })();
    const accepted = results.some(isPositiveDisplayReceipt) || barePositiveAccepted;
    const rejected = results.length > 0 && results.every(result => result !== undefined && hasAuthoritativeDisplayMismatch(result));
    return !accepted && !rejected;
  });
}

/** Earlier datatype checks can name the same display; embedded resources own separate evidence. */
export function createResourceDisplayReconciler(
  port: TerminologyValidationPort,
  resource: unknown,
  fhirVersion: 'R4' | 'R5' | 'R6',
): TerminologyDisplayReconciler {
  const displays = new Map<string, Record<string, unknown>>();
  const visited = new WeakSet<object>();
  let indexed = false;
  const root = resource && typeof resource === 'object' && !Array.isArray(resource)
    ? resource as Record<string, unknown> : undefined;
  const language = typeof root?.language === 'string' && root.language ? root.language : undefined;
  const visit = (value: unknown, path: string): void => {
    if (!value || typeof value !== 'object' || visited.has(value)) return;
    visited.add(value);
    if (Array.isArray(value)) {
      value.forEach((child, index) => visit(child, `${path}[${index}]`));
      return;
    }
    const record = value as Record<string, unknown>;
    if (value !== resource && typeof record.resourceType === 'string') return;
    if (typeof record.system === 'string' && typeof record.code === 'string' && typeof record.display === 'string') {
      displays.set(`${path}.display`, record);
    }
    for (const [key, child] of Object.entries(record)) visit(child, `${path}.${key}`);
  };
  return issues => {
    if (!issues.some(issue => issue.code === 'terminology-display-unverified'
      && typeof issue.details === 'object' && issue.details?.localDisplayAuthority === false)) return issues;
    if (!indexed && typeof root?.resourceType === 'string') { visit(resource, root.resourceType); indexed = true; }
    return issues.filter(issue => {
      const coding = typeof issue.path === 'string' ? displays.get(issue.path) : undefined;
      const details = issue.details;
      if (!coding || !details || typeof details !== 'object' || details.code !== coding.code
        || details.system !== coding.system || details.display !== coding.display
        || (typeof coding.version === 'string' && (details.codeSystemVersion ?? details.version) !== coding.version)
        || details.displayLanguage !== language) return true;
      return reconcileInvocationDisplayUnknowns(port, [issue], fhirVersion, language).length > 0;
    });
  };
}

type FhirRecord = Record<string, unknown>;

interface ParsedCoding {
  index: number;
  system?: string;
  version?: string;
  code?: string;
}

const MAX_PACKAGE_CONCEPT_MAP_CACHE_ENTRIES = 32;
const MAX_CONCEPT_WALK_DEPTH = 200;
const MAX_CONCEPT_WALK_NODES = 100_000;
const packageConceptMapCache = new BoundedLruCache<string, FhirRecord[]>(MAX_PACKAGE_CONCEPT_MAP_CACHE_ENTRIES);

export function clearCorePackageConceptMapCache(): void { packageConceptMapCache.clear(); }

/**
 * Checks multi-coding `CodeableConcept`s for ConceptMap contradictions
 * (`not-related-to` / `noMap`) and warns on Codings with `system` but no `code`.
 */
export async function validateCodeableConceptTranslations(
  resource: unknown,
  existingIssues: ValidationIssue[],
  valueSetValidator: TerminologyValidationPort,
  fhirVersion: 'R4' | 'R5' | 'R6',
  supportingResources?: SupportingResourceRegistry,
): Promise<ValidationIssue[]> {
  const root = toRecord(resource);
  if (!root || typeof root.resourceType !== 'string') return [];

  const issues: ValidationIssue[] = [];
  const seen = new Set(existingIssues.map(i => `${i.code}|${i.path}`));
  const resourceType = root.resourceType;
  const conceptMaps = collectCandidateConceptMaps(fhirVersion, valueSetValidator, supportingResources);

  const ccNodes: Array<{ path: string; codings: ParsedCoding[] }> = [];
  walkForCodeableConcepts(root, resourceType, ccNodes);

  for (const node of ccNodes) {
    for (const coding of node.codings) {
      if (coding.system && !coding.code) {
        const codingPath = `${node.path}.coding[${coding.index}]`;
        const key = `terminology-coding-missing-code|${codingPath}`;
        if (!seen.has(key)) {
          seen.add(key);
          const versionSuffix = coding.version ? ` version '${coding.version}'` : '';
          issues.push(createValidationIssue({
            code: 'terminology-coding-missing-code',
            path: codingPath,
            resourceType,
            customMessage: `No code provided for CodeSystem '${coding.system}'${versionSuffix}`,
            severityOverride: 'warning',
            details: { system: coding.system },
          }));
        }
      }
    }

    const completeCodings = node.codings.filter((c): c is { index: number; system: string; code: string; version?: string } =>
      Boolean(c.system && c.code),
    );
    if (completeCodings.length < 2 || conceptMaps.length === 0) continue;

    const systems = new Set(completeCodings.map(c => c.system));
    if (systems.size < 2) continue;

    const pairIssues = await checkCodingPairsAgainstMaps(
      completeCodings, node.path, resourceType, conceptMaps, valueSetValidator, fhirVersion,
    );
    for (const issue of pairIssues) {
      const key = `${issue.code}|${issue.path}|${issue.message}`;
      if (!seen.has(key)) {
        seen.add(key);
        issues.push(issue);
      }
    }
  }
  return issues;
}

async function checkCodingPairsAgainstMaps(
  codings: Array<{ index: number; system: string; code: string }>,
  ccPath: string,
  resourceType: string,
  conceptMaps: FhirRecord[],
  valueSetValidator: TerminologyValidationPort,
  fhirVersion: 'R4' | 'R5' | 'R6',
): Promise<ValidationIssue[]> {
  const issues: ValidationIssue[] = [];
  const reported = new Set<string>();

  for (const src of codings) {
    for (const tgt of codings) {
      if (src.system === tgt.system) continue;
      const pairKey = `${src.system}#${src.code}->${tgt.system}#${tgt.code}`;
      if (reported.has(pairKey)) continue;

      const sameTargetSystemCodings = codings.filter(c => c.system === tgt.system);
      const unrelatedMaps: string[] = [];
      const noMapLabels: string[] = [];
      let anyPositiveMatch = false;

      for (const cm of conceptMaps) {
        const groups = Array.isArray(cm.group) ? cm.group : [];
        for (const rawGroup of groups) {
          const group = toRecord(rawGroup);
          if (!group) continue;
          if (stripVersion(getString(group.source)) !== src.system) continue;
          if (stripVersion(getString(group.target)) !== tgt.system) continue;

          const verdict = await evaluateGroupForCodings(
            group, src, tgt, sameTargetSystemCodings, valueSetValidator, fhirVersion,
          );
          if (verdict === 'positive') anyPositiveMatch = true;
          else if (verdict === 'unrelated') unrelatedMaps.push(formatMapLabel(cm));
          else if (verdict === 'nomap') noMapLabels.push(formatMapLabel(cm));
        }
      }

      if (anyPositiveMatch) continue;
      if (unrelatedMaps.length > 0) {
        reported.add(pairKey);
        const list = [...new Set(unrelatedMaps)].join(', ');
        issues.push(createValidationIssue({
          code: 'tx-codeableconcept-translation-unrelated',
          path: ccPath,
          resourceType,
          customMessage:
            `This CodeableConcept has the codes ${src.system}#${src.code} and ` +
            `${tgt.system}#${tgt.code}, but the ConceptMaps ${list} say that ` +
            `${src.system}#${src.code} is not related to ${tgt.system}#${tgt.code}`,
          severityOverride: 'warning',
        }));
      } else if (noMapLabels.length > 0) {
        reported.add(pairKey);
        const list = [...new Set(noMapLabels)].join(', ');
        issues.push(createValidationIssue({
          code: 'tx-codeableconcept-translation-nomap',
          path: ccPath,
          resourceType,
          customMessage:
            `This CodeableConcept has the codes ${src.system}#${src.code} and ` +
            `${tgt.system}#${tgt.code}, but the ConceptMap ${list} says that ` +
            `${src.system}#${src.code} has no mapping to ${tgt.system}`,
          severityOverride: 'warning',
        }));
      }
    }
  }
  return issues;
}

async function evaluateGroupForCodings(
  group: FhirRecord,
  src: { system: string; code: string },
  tgt: { system: string; code: string },
  allTargetCodings: Array<{ system: string; code: string }>,
  valueSetValidator: TerminologyValidationPort,
  fhirVersion: 'R4' | 'R5' | 'R6',
): Promise<'positive' | 'unrelated' | 'nomap' | 'none'> {
  const elements = Array.isArray(group.element) ? group.element : [];
  let matchedElement: FhirRecord | undefined;
  for (const rawEl of elements) {
    const el = toRecord(rawEl);
    if (!el) continue;
    if (getString(el.code) === src.code) {
      matchedElement = el;
      break;
    }
    const elVs = getString(el.valueSet);
    if (elVs && await codeInValueSet(src, elVs, valueSetValidator, fhirVersion)) {
      matchedElement = el;
      break;
    }
  }
  if (!matchedElement) return 'none';
  if (matchedElement.noMap === true) return 'nomap';

  const targets = Array.isArray(matchedElement.target) ? matchedElement.target : [];
  if (targets.length === 0) return 'none';

  let sawTargetAsUnrelated = false;
  let hasAnyPositiveInGroup = false;
  for (const rawTgt of targets) {
    const t = toRecord(rawTgt);
    if (!t) continue;
    const rel = getString(t.relationship) ?? getString(t.equivalence) ?? 'related-to';
    const isUnrelated = rel === 'not-related-to' || rel === 'unmatched' || rel === 'disjoint';
    const tCode = getString(t.code);
    const tVs = getString(t.valueSet);

    if (isUnrelated) {
      if (tCode === tgt.code || (tVs && await codeInValueSet(tgt, tVs, valueSetValidator, fhirVersion))) {
        sawTargetAsUnrelated = true;
      }
      continue;
    }
    for (const candidate of allTargetCodings) {
      if (tCode === candidate.code || (tVs && await codeInValueSet(candidate, tVs, valueSetValidator, fhirVersion))) {
        hasAnyPositiveInGroup = true;
        break;
      }
    }
  }
  if (hasAnyPositiveInGroup) return 'positive';
  return sawTargetAsUnrelated ? 'unrelated' : 'none';
}

async function codeInValueSet(
  coding: { system: string; code: string },
  vsUrl: string,
  valueSetValidator: TerminologyValidationPort,
  fhirVersion: 'R4' | 'R5' | 'R6',
): Promise<boolean> {
  try {
    const issues = await valueSetValidator.validateBinding(
      coding, { strength: 'required', valueSet: vsUrl }, 'CodeableConcept.coding', { fhirVersion },
    );
    return !issues.some(i => i.severity === 'error' || i.severity === 'fatal' || toRecord(i.details)?.validationComplete === false);
  } catch { return false; }
}

function collectCandidateConceptMaps(
  fhirVersion: 'R4' | 'R5' | 'R6',
  valueSetValidator: TerminologyValidationPort,
  supportingResources?: SupportingResourceRegistry,
): FhirRecord[] {
  const result: FhirRecord[] = [];
  const seen = new Set<string>();
  const add = (cm: FhirRecord) => {
    const key = `${getString(cm.url) ?? ''}|${getString(cm.version) ?? ''}|${getString(cm.id) ?? ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    result.push(cm);
  };
  for (const cm of supportingResources?.getAll('ConceptMap') ?? []) add(cm);
  for (const cm of loadCorePackageConceptMaps(fhirVersion, valueSetValidator)) add(cm);
  return result;
}

function safeReaddir(dirPath: string): string[] {
  try { return fs.existsSync(dirPath) ? fs.readdirSync(dirPath) : []; } catch { return []; }
}

function loadCorePackageConceptMaps(
  fhirVersion: 'R4' | 'R5' | 'R6',
  valueSetValidator: TerminologyValidationPort,
): FhirRecord[] {
  const pkgDirs = valueSetValidator.getDefinitionLookup?.()?.packageLoader.getPackageDirectories() ?? [];
  const cacheKey = `${fhirVersion}|${pkgDirs.join(',')}`;
  const cached = packageConceptMapCache.get(cacheKey);
  if (cached) return cached;

  const major = fhirVersion === 'R5' ? 'r5' : fhirVersion === 'R6' ? 'r6' : 'r4';
  const found: FhirRecord[] = [];
  for (const baseDir of pkgDirs) {
    for (const entry of safeReaddir(baseDir)) {
      if (!entry.startsWith(`hl7.fhir.${major}.core#`)) continue;
      const pkgDir = path.join(baseDir, entry, 'package');
      for (const file of safeReaddir(pkgDir)) {
        if (!file.startsWith('ConceptMap-') || !file.endsWith('.json')) continue;
        try {
          const parsed = JSON.parse(fs.readFileSync(path.join(pkgDir, file), 'utf8')) as FhirRecord;
          if (parsed?.resourceType === 'ConceptMap' && Array.isArray(parsed.group)) found.push(parsed);
        } catch { /* ignore malformed package artifacts */ }
      }
    }
  }
  packageConceptMapCache.set(cacheKey, found);
  return found;
}

function walkForCodeableConcepts(
  rootValue: unknown,
  rootPath: string,
  out: Array<{ path: string; codings: ParsedCoding[] }>,
): void {
  const visited = new WeakSet<object>();
  const stack: Array<{ value: unknown; curPath: string; depth: number }> = [{ value: rootValue, curPath: rootPath, depth: 0 }];
  let visitedNodes = 0;
  while (stack.length > 0) {
    const { value, curPath, depth } = stack.pop()!;
    if (!value || typeof value !== 'object' || depth > MAX_CONCEPT_WALK_DEPTH) continue;
    if (visited.has(value) || ++visitedNodes > MAX_CONCEPT_WALK_NODES) continue;
    visited.add(value);
    if (Array.isArray(value)) {
      for (let i = value.length - 1; i >= 0; i--) stack.push({ value: value[i], curPath: `${curPath}[${i}]`, depth: depth + 1 });
      continue;
    }
    const rec = value as FhirRecord;
    if (Array.isArray(rec.coding)) {
      const codings: ParsedCoding[] = [];
      for (let i = 0; i < rec.coding.length; i++) {
        const c = toRecord(rec.coding[i]);
        if (c) codings.push({ index: i, system: getString(c.system), version: getString(c.version), code: getString(c.code) });
      }
      if (codings.length > 0) out.push({ path: curPath, codings });
    }
    const entries = Object.entries(rec);
    for (let i = entries.length - 1; i >= 0; i--) {
      const [k, v] = entries[i];
      if (k === 'coding' || k === 'text') continue;
      if ((curPath === 'Bundle' || /^Bundle\.entry\[\d+\]$/.test(curPath)) && k === 'resource') continue;
      stack.push({ value: v, curPath: `${curPath}.${k}`, depth: depth + 1 });
    }
  }
}

function formatMapLabel(cm: FhirRecord): string {
  const url = getString(cm.url) ?? getString(cm.id) ?? 'ConceptMap';
  const ver = getString(cm.version);
  return ver ? `${url}|${ver}` : url;
}

function stripVersion(url: string | undefined): string | undefined {
  if (!url) return undefined;
  const idx = url.indexOf('|');
  return idx >= 0 ? url.slice(0, idx) : url;
}

function toRecord(value: unknown): FhirRecord | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as FhirRecord : undefined;
}

function getString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * A system in the core namespace that no loaded package defines — typically a
 * DSTU2/STU3 URL such as `http://hl7.org/fhir/v3/ParticipationMode`, or an R4
 * system R5 renamed. The reference validator never installs a package for it.
 *
 * The same holds in the CodeSystem space of an installed HL7 package — HL7
 * Terminology or an IG — for a URL no installed release defines
 * (`…/CodeSystem/participant-role`, `…/v2-0360%7C2.7`, a misspelt IG code
 * system). Every release counts: an IG pinning an older one brings it along
 * when it is installed.
 */
export async function isUndefinedCoreCodeSystem(
  system: string,
  fhirVersion: 'R4' | 'R5' | 'R6' | undefined,
  cache: ValueSetCache = new ValueSetCache(),
  definitionLookup?: TerminologyDefinitionLookup,
): Promise<boolean> {
  cache = definitionLookup?.cache ?? cache;
  const packageLoader = definitionLookup?.packageLoader ?? new ValueSetPackageLoader(cache);
  if (isHl7CoreNamespaceUrl(system)) {
    return !(await codeSystemDefinitionExists(system, fhirVersion, cache, packageLoader)) && !(await definedAmongExamples(system, packageLoader));
  }
  if (!(await inInstalledHl7CodeSystemSpace(system, packageLoader.getPackageDirectories()))) return false;
  return !(await codeSystemDefinitionExists(system, undefined, cache, packageLoader)) && !(await definedAmongExamples(system, packageLoader));
}

async function definedAmongExamples(system: string, packageLoader: TerminologyDefinitionLookup['packageLoader']): Promise<boolean> {
  return (await exampleCodeSystemUrls(packageLoader.getPackageDirectories()).catch(() => new Set<string>())).has(system);
}

export function undefinedCoreCodeSystemIssues(
  system: string,
  code: string | undefined,
  display: string | undefined,
  systemPath: string,
): ValidationIssue[] {
  const suggestedSystem = CURRENT_CODE_SYSTEM_CANONICALS[system];
  const fixHint = suggestedSystem
    ? `Review the intended CodeSystem edition and use '${suggestedSystem}' for the current FHIR release, then validate again.`
    : system === 'http://hl7.org/fhir/identifier-type'
      ? 'Identify the CodeSystem that defines the supplied identifier-type code. The R4 Identifier Type ValueSet uses '
        + 'http://terminology.hl7.org/CodeSystem/v2-0203; a ValueSet URL cannot replace Coding.system. Then validate again.'
      : 'Use the CodeSystem URL that the current FHIR release or HL7 Terminology defines; URLs such as '
        + 'http://hl7.org/fhir/v3/… belong to retired releases.';
  const guidance = { fixHint, ...(suggestedSystem ? { suggestedSystem } : {}) };
  return [
    createTerminologyIssue({
      severity: 'error',
      code: 'terminology-codesystem-undefined',
      message: `No definition could be found for URL value '${system}'`,
      path: systemPath,
      details: {
        ...(code ? { code } : {}),
        system,
        ...guidance,
      },
    }),
    // The reference validator reports the missing definition on the
    // terminology side as well, so the code itself stays unverified.
    createTerminologyIssue({
      severity: 'warning',
      code: 'terminology-codesystem-unresolvable',
      message: `A definition for CodeSystem '${system}' could not be found, so the code cannot be validated`,
      path: systemPath,
      details: {
        ...(code ? { code } : {}), system, ...(display ? { display } : {}),
        validationComplete: false,
        validationStatus: 'incomplete',
        ...guidance,
      },
    }),
  ];
}

const CURRENT_CODE_SYSTEM_CANONICALS: Readonly<Record<string, string>> = {
  'http://hl7.org/fhir/v2/0203': 'http://terminology.hl7.org/CodeSystem/v2-0203',
  'http://hl7.org/fhir/v3/MaritalStatus': 'http://terminology.hl7.org/CodeSystem/v3-MaritalStatus',
};

/** Any CodeSystem resource counts here, including content "not-present" definitions. */
async function codeSystemDefinitionExists(
  system: string,
  fhirVersion: 'R4' | 'R5' | 'R6' | undefined,
  cache: ValueSetCache,
  packageLoader: TerminologyDefinitionLookup['packageLoader'],
): Promise<boolean> {
  if (cache.getCodeSystem(system)) return true;
  const codeSystem = await packageLoader
    .loadCodeSystem(system, fhirVersionToPackageMajor(fhirVersion))
    .catch(() => null);
  return Boolean(codeSystem) || await declaredForRelease(system, fhirVersion, packageLoader);
}

/**
 * The loader skips a core-namespace copy whose version names another release,
 * but a package for this release may carry one on purpose: the R4 extensions
 * pack ships R5's `version-algorithm` (version 5.0.0) for R4 use.
 */
async function declaredForRelease(
  system: string,
  fhirVersion: 'R4' | 'R5' | 'R6' | undefined,
  packageLoader: TerminologyDefinitionLookup['packageLoader'],
): Promise<boolean> {
  const major = fhirVersionToPackageMajor(fhirVersion);
  if (!major) return false;
  const declarations = await knownDeclarationsDeclaringCanonical(packageLoader.getPackageDirectories(), 'CodeSystem', system)
    .catch(() => null);
  return (declarations ?? []).some(declaration => {
    const release = packageRelease(declaration.packageName);
    return release === undefined || release === major;
  });
}

/** `hl7.fhir.r4.core`, `hl7.fhir.r4b.examples` and `….r4` packages belong to release 4. */
function packageRelease(packageName: string): string | undefined {
  const name = packageName.split('#')[0];
  return name.match(/^hl7\.fhir\.r(\d+)b?\./)?.[1] ?? name.match(/\.r(\d+)$/)?.[1];
}

function fhirVersionToPackageMajor(fhirVersion?: 'R4' | 'R5' | 'R6'): string | undefined {
  if (fhirVersion === 'R4') return '4';
  if (fhirVersion === 'R5') return '5';
  if (fhirVersion === 'R6') return '6';
  return undefined;
}

/** The reference validator's test: the scheme alone decides (`http:example.org` passes). */
export function isAbsoluteCodeSystemUri(systemUrl: string): boolean {
  return systemUrl.startsWith('http:') || systemUrl.startsWith('https:') || systemUrl.startsWith('urn:');
}

/**
 * Tags and security labels name application namespaces, so their codes are
 * not looked up. Their system is still a Coding.system the reference
 * validator checks: absolute, and defined when it claims the core namespace.
 */
export async function metaCodingSystemIssues(
  coding: Record<string, unknown>,
  codingPath: string,
  fhirVersion: 'R4' | 'R5' | 'R6' | undefined,
  definitionLookup?: TerminologyDefinitionLookup,
): Promise<ValidationIssue[]> {
  const system = coding.system;
  if (typeof system !== 'string') return [];
  const code = typeof coding.code === 'string' ? coding.code : undefined;
  const display = typeof coding.display === 'string' ? coding.display : undefined;
  const relative = relativeCodingSystemIssue(coding, codingPath);
  if (relative) return [relative];
  return await isUndefinedCoreCodeSystem(system, fhirVersion, definitionLookup?.cache, definitionLookup)
    ? undefinedCoreCodeSystemIssues(system, code, display, `${codingPath}.system`)
    : [];
}

/** A Coding.system that is a local label rather than a URI, wherever the Coding sits. */
export function relativeCodingSystemIssue(
  coding: Record<string, unknown>,
  codingPath: string,
): ValidationIssue | null {
  const system = coding.system;
  if (typeof system !== 'string' || isAbsoluteCodeSystemUri(system)) return null;
  return createTerminologyIssue({
    severity: 'error',
    code: 'terminology-codesystem-url-not-absolute',
    message: `Coding.system must be an absolute reference, not a local reference ('${system}')`,
    path: `${codingPath}.system`,
    details: { system, expectedSystemType: 'absolute CodeSystem URI' },
  });
}

function matchesCodeSystemVersion(availableVersion: string, requestedVersion: string): boolean {
  return availableVersion === requestedVersion || requestedVersion.startsWith(`${availableVersion}.`);
}

export async function hasMissingRequestedCodeSystemVersion(params: {
  resolvedCodeSystem: CodeSystem | undefined;
  system: string;
  codeSystemVersion: string | undefined;
  fhirVersion: 'R4' | 'R5' | 'R6' | undefined;
  cache: ValueSetCache;
  packageLoader: TerminologyDefinitionLookup['packageLoader'];
}): Promise<boolean> {
  const { resolvedCodeSystem, system, codeSystemVersion, fhirVersion, cache, packageLoader } = params;
  if (!codeSystemVersion || !resolvedCodeSystem || !isAssertableCodeSystem(resolvedCodeSystem) || isExternalCodeSystem(system)) {
    return false;
  }
  const resolvedVersion = typeof resolvedCodeSystem.version === 'string' && resolvedCodeSystem.version.length > 0
    ? resolvedCodeSystem.version
    : undefined;
  if (!resolvedVersion || matchesCodeSystemVersion(resolvedVersion, codeSystemVersion)) {
    return false;
  }
  const versionKey = `${system}|${codeSystemVersion}`;
  const cachedVersioned = cache.getCodeSystem(versionKey) ?? cache.getCodeSystemFile(versionKey);
  if (cachedVersioned && isAssertableCodeSystem(cachedVersioned)
    && typeof cachedVersioned.version === 'string'
    && matchesCodeSystemVersion(cachedVersioned.version, codeSystemVersion)) {
    return false;
  }
  const loaded = await packageLoader.loadCodeSystem(
    system,
    fhirVersionToPackageMajor(fhirVersion),
    codeSystemVersion,
  ).catch(() => null);
  if (loaded && isAssertableCodeSystem(loaded)
    && typeof loaded.version === 'string'
    && matchesCodeSystemVersion(loaded.version, codeSystemVersion)) {
    return false;
  }
  return true;
}
