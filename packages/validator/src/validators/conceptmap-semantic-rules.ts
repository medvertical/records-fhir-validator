import type { ValidationIssue } from '@records-fhir/validation-types';
import { createValidationIssue } from '../issues/index.js';
import type { CodeSystem, CodeSystemConcept } from './valueset-types.js';
import {
  checkReverseMaps,
  collectEntries,
  mapIdentity,
  parseGroup,
  scopeOf,
  toRecord,
  type FhirRecord,
  type MappingEntry,
} from './conceptmap-reverse-rules.js';

export function validateConceptMapSemantics(
  conceptMap: FhirRecord,
  codeSystemFor: (system: string | undefined, version: unknown) => CodeSystem | undefined,
  otherConceptMaps: readonly FhirRecord[] = [],
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const groups = Array.isArray(conceptMap.group) ? conceptMap.group : [];
  const selfIdentity = mapIdentity(conceptMap);
  const fwdSrcScope = scopeOf(conceptMap, 'source');
  const fwdTgtScope = scopeOf(conceptMap, 'target');

  for (let gi = 0; gi < groups.length; gi++) {
    const rawGroup = toRecord(groups[gi]);
    if (!rawGroup) continue;
    const group = parseGroup(rawGroup, gi);
    if (!group) continue;

    const sourceCs = codeSystemFor(group.sourceUrl, group.sourceVersion);
    const targetCs = codeSystemFor(group.targetUrl, group.targetVersion);

    issues.push(
      ...checkIncompleteSide(sourceCs, gi, 'source'),
      ...checkIncompleteSide(targetCs, gi, 'target'),
    );

    if (
      group.sourceUrl === group.targetUrl
      && (group.sourceVersion ?? '') === (group.targetVersion ?? '')
      && (fwdSrcScope ?? '') === (fwdTgtScope ?? '')
    ) {
      issues.push(createValidationIssue({
        code: 'tx-conceptmap-same-system-undirected',
        path: `ConceptMap.group[${gi}]`,
        resourceType: 'ConceptMap',
        customMessage:
          `This group maps the code system ${group.sourceUrl} to itself, but neither ` +
          'the versions nor the scopes differentiate the source from the target, so it is not a usable map',
        severityOverride: 'warning',
      }));
      continue;
    }

    const entries = collectEntries(group);
    issues.push(
      ...checkDuplicateEquivalences(entries),
      ...checkSourceSubsumption(entries, sourceCs),
      ...checkTargetSubsumption(entries, targetCs),
      ...checkReverseMaps(group, fwdSrcScope, fwdTgtScope, selfIdentity, otherConceptMaps),
    );
  }
  return issues;
}

function checkIncompleteSide(
  cs: CodeSystem | undefined,
  gi: number,
  side: 'source' | 'target',
): ValidationIssue[] {
  if (!cs || cs.content === 'complete' || !cs.content) return [];
  if (cs.content !== 'fragment' && cs.content !== 'example') return [];
  const label = side === 'source' ? 'Source' : 'Target';
  return [createValidationIssue({
    code: `tx-conceptmap-${side}-incomplete`,
    path: `ConceptMap.group[${gi}].${side}`,
    resourceType: 'ConceptMap',
    customMessage:
      `${label} Code System ${cs.url} doesn't have all content (content = ${cs.content}), ` +
      `so the ${side} codes cannot be checked`,
    severityOverride: 'warning',
  })];
}

function checkDuplicateEquivalences(entries: MappingEntry[]): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const firstSourceByTarget = new Map<string, string>();
  const firstTargetBySource = new Map<string, string>();

  for (const entry of entries) {
    if (entry.relationship !== 'equivalent' || entry.hasDependsOn || entry.hasProduct) continue;

    const prevSource = firstSourceByTarget.get(entry.targetCode);
    if (prevSource && prevSource !== entry.sourceCode) {
      issues.push(createValidationIssue({
        code: 'tx-conceptmap-duplicate-equiv-source',
        path: entry.targetPath,
        resourceType: 'ConceptMap',
        customMessage:
          `The codes ${prevSource} and ${entry.sourceCode} are both mapped to ${entry.targetCode} ` +
          `as 'equivalent', which means that they have the same meaning`,
        severityOverride: 'warning',
      }));
    } else if (!prevSource) {
      firstSourceByTarget.set(entry.targetCode, entry.sourceCode);
    }

    const prevTarget = firstTargetBySource.get(entry.sourceCode);
    if (prevTarget && prevTarget !== entry.targetCode) {
      issues.push(createValidationIssue({
        code: 'tx-conceptmap-duplicate-equiv-target',
        path: entry.targetPath,
        resourceType: 'ConceptMap',
        customMessage:
          `The code ${entry.sourceCode} is mapped as 'equivalent' to both ${prevTarget} and ` +
          `${entry.targetCode}, which means that they have the same meaning`,
        severityOverride: 'warning',
      }));
    } else if (!prevTarget) {
      firstTargetBySource.set(entry.sourceCode, entry.targetCode);
    }
  }
  return issues;
}

function checkSourceSubsumption(entries: MappingEntry[], sourceCs: CodeSystem | undefined): ValidationIssue[] {
  if (!canTestSubsumption(sourceCs)) return [];
  const ancestors = buildAncestorIndex(sourceCs);
  const equivByTarget = new Map<string, string[]>();
  for (const entry of entries) {
    if (entry.relationship === 'equivalent' && !entry.hasDependsOn && !entry.hasProduct) {
      const list = equivByTarget.get(entry.targetCode) ?? [];
      list.push(entry.sourceCode);
      equivByTarget.set(entry.targetCode, list);
    }
  }

  const issues: ValidationIssue[] = [];
  for (const entry of entries) {
    if (entry.hasDependsOn || entry.hasProduct) continue;
    for (const equivSrc of equivByTarget.get(entry.targetCode) ?? []) {
      if (equivSrc === entry.sourceCode) continue;
      if (entry.relationship === 'source-is-narrower-than-target' && !subsumes(ancestors, equivSrc, entry.sourceCode)) {
        issues.push(createValidationIssue({
          code: 'tx-conceptmap-src-subsumption-conflict',
          path: entry.targetPath,
          resourceType: 'ConceptMap',
          customMessage:
            `The code ${equivSrc} is mapped to ${entry.targetCode} as 'equivalent', and ` +
            `${entry.sourceCode} is mapped to ${entry.targetCode} as 'source-is-narrower-than-target', ` +
            `which means that ${equivSrc} should subsume ${entry.sourceCode}, but it does not`,
          severityOverride: 'warning',
        }));
      } else if (entry.relationship === 'source-is-broader-than-target' && !subsumes(ancestors, entry.sourceCode, equivSrc)) {
        issues.push(createValidationIssue({
          code: 'tx-conceptmap-src-subsumption-conflict',
          path: entry.targetPath,
          resourceType: 'ConceptMap',
          customMessage:
            `The code ${equivSrc} is mapped to ${entry.targetCode} as 'equivalent', and ` +
            `${entry.sourceCode} is mapped to ${entry.targetCode} as 'source-is-broader-than-target', ` +
            `which means that ${entry.sourceCode} should subsume ${equivSrc}, but it does not`,
          severityOverride: 'warning',
        }));
      }
    }
  }
  return issues;
}

function checkTargetSubsumption(entries: MappingEntry[], targetCs: CodeSystem | undefined): ValidationIssue[] {
  if (!canTestSubsumption(targetCs)) return [];
  const ancestors = buildAncestorIndex(targetCs);
  const equivBySource = new Map<string, string[]>();
  for (const entry of entries) {
    if (entry.relationship === 'equivalent' && !entry.hasDependsOn && !entry.hasProduct) {
      const list = equivBySource.get(entry.sourceCode) ?? [];
      list.push(entry.targetCode);
      equivBySource.set(entry.sourceCode, list);
    }
  }

  const issues: ValidationIssue[] = [];
  for (const entry of entries) {
    if (entry.hasDependsOn || entry.hasProduct) continue;
    for (const equivTgt of equivBySource.get(entry.sourceCode) ?? []) {
      if (equivTgt === entry.targetCode) continue;
      if (entry.relationship === 'source-is-narrower-than-target' && !subsumes(ancestors, entry.targetCode, equivTgt)) {
        issues.push(createValidationIssue({
          code: 'tx-conceptmap-tgt-subsumption-conflict',
          path: entry.targetPath,
          resourceType: 'ConceptMap',
          customMessage:
            `The code ${entry.sourceCode} is mapped to ${equivTgt} as 'equivalent', and to ` +
            `${entry.targetCode} as 'source-is-narrower-than-target', which means that ` +
            `${entry.targetCode} should subsume ${equivTgt}, but it does not`,
          severityOverride: 'warning',
        }));
      } else if (entry.relationship === 'source-is-broader-than-target' && !subsumes(ancestors, equivTgt, entry.targetCode)) {
        issues.push(createValidationIssue({
          code: 'tx-conceptmap-tgt-subsumption-conflict',
          path: entry.targetPath,
          resourceType: 'ConceptMap',
          customMessage:
            `The code ${entry.sourceCode} is mapped to ${equivTgt} as 'equivalent', and to ` +
            `${entry.targetCode} as 'source-is-broader-than-target', which means that ` +
            `${equivTgt} should subsume ${entry.targetCode}, but it does not`,
          severityOverride: 'warning',
        }));
      }
    }
  }
  return issues;
}

function canTestSubsumption(cs: CodeSystem | undefined): cs is CodeSystem {
  if (!cs || cs.content !== 'complete') return false;
  return cs.hierarchyMeaning !== 'grouped-by' && cs.hierarchyMeaning !== 'part-of';
}

function buildAncestorIndex(cs: CodeSystem): Map<string, Set<string>> {
  const parents = new Map<string, Set<string>>();
  const link = (child: string, parent: string) => {
    let set = parents.get(child);
    if (!set) { set = new Set(); parents.set(child, set); }
    set.add(parent);
  };
  const walk = (concepts: CodeSystemConcept[] | undefined, parentCode?: string) => {
    for (const c of concepts ?? []) {
      if (parentCode) link(c.code, parentCode);
      for (const p of c.property ?? []) {
        if (p.code === 'parent' && typeof p.valueCode === 'string') link(c.code, p.valueCode);
      }
      if (c.concept) walk(c.concept, c.code);
    }
  };
  walk(cs.concept);
  return parents;
}

function subsumes(parents: Map<string, Set<string>>, ancestor: string, descendant: string): boolean {
  if (ancestor === descendant) return true;
  const seen = new Set<string>([descendant]);
  const stack = [descendant];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    for (const p of parents.get(cur) ?? []) {
      if (p === ancestor) return true;
      if (!seen.has(p)) { seen.add(p); stack.push(p); }
    }
  }
  return false;
}
