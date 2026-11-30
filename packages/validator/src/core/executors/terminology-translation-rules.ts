import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ValidationIssue } from '@records-fhir/validation-types';
import { createValidationIssue } from '../../issues/index.js';
import type { SupportingResourceRegistry } from '../supporting-resource-registry.js';
import type { TerminologyValidationPort } from './terminology-validation-port.js';

type FhirRecord = Record<string, unknown>;

interface ParsedCoding {
  index: number;
  system?: string;
  version?: string;
  code?: string;
}

const packageConceptMapCache = new Map<string, FhirRecord[]>();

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
  const issues = await valueSetValidator.validateBinding(
    coding, { strength: 'required', valueSet: vsUrl }, 'CodeableConcept.coding', { fhirVersion },
  ).catch(() => []);
  return !issues.some(i => i.severity === 'error');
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
    if (!fs.existsSync(baseDir)) continue;
    for (const entry of fs.readdirSync(baseDir)) {
      if (!entry.startsWith(`hl7.fhir.${major}.core#`)) continue;
      const pkgDir = path.join(baseDir, entry, 'package');
      if (!fs.existsSync(pkgDir)) continue;
      for (const file of fs.readdirSync(pkgDir)) {
        if (!file.startsWith('ConceptMap-') || !file.endsWith('.json')) continue;
        try {
          const parsed = JSON.parse(fs.readFileSync(path.join(pkgDir, file), 'utf8')) as FhirRecord;
          if (parsed?.resourceType === 'ConceptMap' && Array.isArray(parsed.group)) found.push(parsed);
        } catch {
          // Ignore malformed package artifacts
        }
      }
    }
  }
  packageConceptMapCache.set(cacheKey, found);
  return found;
}

function walkForCodeableConcepts(
  value: unknown,
  curPath: string,
  out: Array<{ path: string; codings: ParsedCoding[] }>,
  visited = new WeakSet<object>(),
): void {
  if (!value || typeof value !== 'object') return;
  if (visited.has(value)) return;
  visited.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) walkForCodeableConcepts(value[i], `${curPath}[${i}]`, out, visited);
    return;
  }
  const rec = value as FhirRecord;
  if (Array.isArray(rec.coding)) {
    const codings: ParsedCoding[] = [];
    for (let i = 0; i < rec.coding.length; i++) {
      const c = toRecord(rec.coding[i]);
      if (!c) continue;
      codings.push({ index: i, system: getString(c.system), version: getString(c.version), code: getString(c.code) });
    }
    if (codings.length > 0) out.push({ path: curPath, codings });
  }
  for (const [k, v] of Object.entries(rec)) {
    if (k === 'coding' || k === 'text') continue;
    if (curPath === 'Bundle' || /^Bundle\.entry\[\d+\]$/.test(curPath)) {
      if (k === 'resource') continue;
    }
    walkForCodeableConcepts(v, `${curPath}.${k}`, out, visited);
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
