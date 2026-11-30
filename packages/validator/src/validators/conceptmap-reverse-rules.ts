import type { ValidationIssue } from '@records-fhir/validation-types';
import { createValidationIssue } from '../issues/index.js';

export type FhirRecord = Record<string, unknown>;

export interface MappingEntry {
  sourceCode: string;
  targetCode: string;
  relationship: string;
  targetPath: string;
  hasDependsOn: boolean;
  hasProduct: boolean;
}

export interface ParsedGroup {
  index: number;
  sourceUrl: string;
  sourceVersion?: string;
  targetUrl: string;
  targetVersion?: string;
  elements: FhirRecord[];
}

export function checkReverseMaps(
  fwd: ParsedGroup,
  fwdSrcScope: string | undefined,
  fwdTgtScope: string | undefined,
  selfIdentity: string,
  otherConceptMaps: readonly FhirRecord[],
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  for (const other of otherConceptMaps) {
    if (mapIdentity(other) === selfIdentity) continue;
    if ((fwdSrcScope ?? '') !== (scopeOf(other, 'target') ?? '')) continue;
    if ((fwdTgtScope ?? '') !== (scopeOf(other, 'source') ?? '')) continue;
    const otherGroups = Array.isArray(other.group) ? other.group : [];
    const revLabel = formatMapLabel(other);

    for (let rgi = 0; rgi < otherGroups.length; rgi++) {
      const revRaw = toRecord(otherGroups[rgi]);
      const rev = revRaw ? parseGroup(revRaw, rgi) : undefined;
      if (!rev || rev.sourceUrl !== fwd.targetUrl || rev.targetUrl !== fwd.sourceUrl) continue;
      if (!versionsCompatible(fwd.sourceVersion, rev.targetVersion)) continue;
      if (!versionsCompatible(fwd.targetVersion, rev.sourceVersion)) continue;
      issues.push(...compareForwardAgainstReverse(fwd, rev, revLabel));
    }
  }
  return issues;
}

function compareForwardAgainstReverse(
  fwd: ParsedGroup,
  rev: ParsedGroup,
  revLabel: string,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const revByPair = new Map<string, string>();
  const revByTarget = new Map<string, Array<{ source: string; rel: string }>>();
  for (const re of collectEntries(rev)) {
    if (re.hasDependsOn || re.hasProduct) continue;
    revByPair.set(`${re.sourceCode}|${re.targetCode}`, re.relationship);
    const list = revByTarget.get(re.targetCode) ?? [];
    list.push({ source: re.sourceCode, rel: re.relationship });
    revByTarget.set(re.targetCode, list);
  }

  for (let ei = 0; ei < fwd.elements.length; ei++) {
    const el = fwd.elements[ei];
    const sCode = getString(el.code);
    if (!sCode) continue;
    const elemPath = `ConceptMap.group[${fwd.index}].element[${ei}]`;

    if (el.noMap === true) {
      for (const revMatch of revByTarget.get(sCode) ?? []) {
        if (revMatch.rel !== 'equivalent' && revMatch.rel !== 'source-is-broader-than-target') continue;
        const implied = invertRelationship(revMatch.rel);
        issues.push(createValidationIssue({
          code: 'tx-conceptmap-nomap-reverse-conflict',
          path: elemPath,
          resourceType: 'ConceptMap',
          customMessage:
            `The code ${sCode} is marked as noMap, but the reverse map ${revLabel} maps ` +
            `${revMatch.source} to ${sCode} as '${revMatch.rel}', which means that ${sCode} ` +
            `could be mapped to ${revMatch.source} as '${implied}'`,
          severityOverride: 'warning',
        }));
      }
      continue;
    }

    const targets = Array.isArray(el.target) ? el.target : [];
    for (let ti = 0; ti < targets.length; ti++) {
      const tgt = toRecord(targets[ti]);
      const tCode = getString(tgt?.code);
      const rel = normalizeRelationship(getString(tgt?.relationship) ?? getString(tgt?.equivalence));
      if (!tCode || !rel) continue;
      if ((Array.isArray(tgt?.dependsOn) && tgt.dependsOn.length > 0)
        || (Array.isArray(tgt?.product) && tgt.product.length > 0)) continue;

      const revRel = revByPair.get(`${tCode}|${sCode}`);
      const expectedRev = invertRelationship(rel);
      if (!revRel || !expectedRev || revRel === expectedRev) continue;
      issues.push(createValidationIssue({
        code: 'tx-conceptmap-reverse-mismatch',
        path: `${elemPath}.target[${ti}]`,
        resourceType: 'ConceptMap',
        customMessage:
          `The mapping from ${sCode} to ${tCode} is '${rel}', so the reverse mapping from ` +
          `${tCode} to ${sCode} should be '${expectedRev}', but the reverse map ${revLabel} ` +
          `says '${revRel}'`,
        severityOverride: 'warning',
      }));
    }
  }
  return issues;
}

export function collectEntries(group: ParsedGroup): MappingEntry[] {
  const out: MappingEntry[] = [];
  for (let ei = 0; ei < group.elements.length; ei++) {
    const el = group.elements[ei];
    const sourceCode = getString(el.code);
    if (!sourceCode) continue;
    const targets = Array.isArray(el.target) ? el.target : [];
    for (let ti = 0; ti < targets.length; ti++) {
      const tgt = toRecord(targets[ti]);
      const targetCode = getString(tgt?.code);
      const rel = normalizeRelationship(getString(tgt?.relationship) ?? getString(tgt?.equivalence));
      if (!targetCode || !rel) continue;
      out.push({
        sourceCode,
        targetCode,
        relationship: rel,
        targetPath: `ConceptMap.group[${group.index}].element[${ei}].target[${ti}]`,
        hasDependsOn: Array.isArray(tgt?.dependsOn) && tgt.dependsOn.length > 0,
        hasProduct: Array.isArray(tgt?.product) && tgt.product.length > 0,
      });
    }
  }
  return out;
}

export function parseGroup(raw: FhirRecord, index: number): ParsedGroup | undefined {
  const src = splitCanonical(getString(raw.source), getString(raw.sourceVersion));
  const tgt = splitCanonical(getString(raw.target), getString(raw.targetVersion));
  if (!src || !tgt) return undefined;
  const elements = Array.isArray(raw.element)
    ? raw.element.map(toRecord).filter((x): x is FhirRecord => Boolean(x))
    : [];
  return {
    index,
    sourceUrl: src.url,
    sourceVersion: src.version,
    targetUrl: tgt.url,
    targetVersion: tgt.version,
    elements,
  };
}

export function normalizeRelationship(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  if (raw === 'equal') return 'equivalent';
  if (raw === 'wider') return 'source-is-narrower-than-target';
  if (raw === 'narrower') return 'source-is-broader-than-target';
  if (raw === 'disjoint' || raw === 'unmatched') return 'not-related-to';
  return raw;
}

export function scopeOf(cm: FhirRecord, side: 'source' | 'target'): string | undefined {
  return getString(cm[`${side}ScopeCanonical`])
    ?? getString(cm[`${side}ScopeUri`])
    ?? getString(cm[`${side}Canonical`])
    ?? getString(cm[`${side}Uri`]);
}

export function mapIdentity(cm: FhirRecord): string {
  return `${getString(cm.url) ?? ''}|${getString(cm.version) ?? ''}|${getString(cm.id) ?? ''}`;
}

export function toRecord(value: unknown): FhirRecord | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as FhirRecord : undefined;
}

export function getString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function invertRelationship(rel: string): string | undefined {
  if (rel === 'equivalent') return 'equivalent';
  if (rel === 'source-is-narrower-than-target') return 'source-is-broader-than-target';
  if (rel === 'source-is-broader-than-target') return 'source-is-narrower-than-target';
  if (rel === 'not-related-to') return 'not-related-to';
  return undefined;
}

function versionsCompatible(a?: string, b?: string): boolean {
  return !a || !b || a === b;
}

function formatMapLabel(cm: FhirRecord): string {
  const url = getString(cm.url) ?? getString(cm.id) ?? 'ConceptMap';
  const ver = getString(cm.version);
  return ver ? `${url}|${ver}` : url;
}

function splitCanonical(
  url: string | undefined,
  explicitVersion: string | undefined,
): { url: string; version?: string } | undefined {
  if (!url) return undefined;
  const idx = url.indexOf('|');
  const base = idx >= 0 ? url.slice(0, idx) : url;
  const ver = explicitVersion ?? (idx >= 0 ? url.slice(idx + 1) || undefined : undefined);
  return { url: base, version: ver };
}
