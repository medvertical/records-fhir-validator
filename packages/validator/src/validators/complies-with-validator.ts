import { stableStringify, type ValidationIssue } from '@records-fhir/validation-types';
import { profileMatchesCanonical } from '../core/sd-loader-filesystem.js';
import { SnapshotGenerator } from '../core/snapshot-generator.js';
import type { StructureDefinitionLoader } from '../core/structure-definition-loader.js';
import type { ElementDefinition, StructureDefinition } from '../core/structure-definition-types.js';
import { createValidationIssue } from '../issues/index.js';
import { createProfileUnreadable } from '../issues/issue-factory.js';
import { profileCanonicalMetadata } from '../utils/sensitive-logging-metadata.js';
import { bindingStrengthReasons, bindingValueSetReasons, cardinalityReasons, compareElementTypes, comparisonProfileLookup, fixedAndPatternEntries, hasProfileRestriction, maxLengthReasons, patternFixedReasons, readTypes, type DiffElement } from './complies-with-element-rules.js';
import { addSliceProjection, describeExtraSlice, describeMissingRequiredSlice, describeRulesMismatch, diffSlicing, elementAncestors, extractCompliesWithClaims, findElementAncestor, isLooserSlicingRule, projectSlicePaths, slicesMayOverlap, type ComplianceReason, type SliceRecord } from './complies-with-slicing.js';
import { complianceValueSetLookup, type ComplianceValueSetLookup, type ValueSetValidator } from './valueset-validator.js';

type Constraint = NonNullable<DiffElement['constraint']>[number];
const SIMPLE_EXISTS = /^(?:[A-Za-z][\w]*(?:\.[A-Za-z][\w]*)*|extension\('[^']+'\))\.exists\(\)$/;

export function constraintReasons(
  path: string, base: DiffElement, derived: DiffElement, derivedIndex: ReadonlyMap<string, DiffElement>,
): ComplianceReason[] {
  const claimed = Array.isArray(base.constraint) ? base.constraint : [];
  const actual = Array.isArray(derived.constraint) ? derived.constraint : [];
  const reasons: ComplianceReason[] = [];

  const conflicting = new Set([...conflictingConstraintKeys(claimed), ...conflictingConstraintKeys(actual)]);
  for (const key of conflicting) {
    reasons.push({ code: 'cw-constraint-key-conflict', status: 'unknown', path,
      message: `The constraint '${key}' at ${path} has multiple expressions or severities under one key` });
  }

  for (const rule of claimed) {
    if (!rule?.key || conflicting.has(rule.key)) continue;
    const sameKey = actual.find(candidate => candidate?.key === rule.key);
    const applicable = actual.filter(candidate => candidate && (!candidate.key || !conflicting.has(candidate.key))
      && (rule.severity !== 'error' || candidate.severity === 'error'));
    const expectedBranches = presenceBranches(rule.expression);
    if (applicable.some(candidate => rule.expression && (
      candidate.expression === rule.expression || impliesPresence(candidate, expectedBranches)
    ))) continue;
    if (expectedBranches?.some(branch => {
      const child = branch.slice(0, -'.exists()'.length);
      const element = derivedIndex.get(`${derived.id ?? derived.path}.${child}`);
      return /^[A-Za-z][\w]*$/.test(child) && (element?.min ?? 0) > 0 && element?.max !== '0';
    })) continue;

    if (!sameKey) {
      reasons.push({ code: 'cw-constraint-missing', status: 'fail', path,
        message: `The constraint '${rule.expression || rule.key}' is defined in the claimed profile, but missing` });
    } else if (rule.severity === 'error' && sameKey.severity === 'warning') {
      reasons.push({ code: 'cw-constraint-weakened', status: 'fail', path,
        message: `The constraint '${rule.key}' at ${path} was reduced from error to warning` });
    } else if (sameKey.expression !== rule.expression || !rule.expression) {
      const alternatives = presenceBranches(sameKey.expression);
      const broadened = Boolean(expectedBranches && alternatives
        && expectedBranches.every(branch => alternatives.includes(branch))
        && alternatives.some(branch => !expectedBranches.includes(branch)));
      reasons.push({ code: 'cw-constraint-expression-changed', status: broadened ? 'fail' : 'unknown', path,
        message: `The constraint '${rule.key}' at ${path} changed from '${rule.expression ?? ''}' to '${sameKey.expression ?? ''}'` });
    }
  }
  return reasons;
}

export function conflictingConstraintKeys(constraints: readonly Constraint[]): Set<string> {
  const signatures = new Map<string, string>();
  const conflicts = new Set<string>();
  for (const rule of constraints) {
    if (!rule?.key) continue;
    const signature = JSON.stringify([rule.expression, rule.severity]);
    const previous = signatures.get(rule.key);
    if (previous !== undefined && previous !== signature) conflicts.add(rule.key);
    signatures.set(rule.key, signature);
  }
  return conflicts;
}

export function hasAdditionalInvariant(element: DiffElement, comparable: DiffElement | undefined): boolean {
  const actual = Array.isArray(comparable?.constraint) ? comparable.constraint : [];
  return Array.isArray(element.constraint) && element.constraint.some(rule => rule?.key
    && rule.key !== 'ele-1' && rule.key !== 'ext-1'
    && !actual.some(candidate => candidate?.expression === rule.expression
      && Boolean(rule.expression) && (rule.severity !== 'error' || candidate.severity === 'error')));
}

function impliesPresence(candidate: Constraint, expected: string[] | undefined): boolean {
  const branches = presenceBranches(candidate.expression);
  return Boolean(expected && branches?.every(branch => expected.includes(branch)));
}

function presenceBranches(expression: string | undefined): string[] | undefined {
  const branches = expression?.trim().split(/\s+or\s+/);
  return branches?.every(branch => SIMPLE_EXISTS.test(branch)) ? branches : undefined;
}

type Family = 'R4' | 'R5' | 'R6';

export class CompliesWithValidator {
  private readonly snapshots: SnapshotGenerator;

  constructor(private readonly loader: StructureDefinitionLoader, private readonly terminology?: ValueSetValidator) {
    this.snapshots = new SnapshotGenerator(loader);
  }

  async validate(sd: unknown, family: Family = 'R4'): Promise<ValidationIssue[]> {
    const claims = extractCompliesWithClaims(sd);
    if (!claims.length) return [];
    const source = sd as StructureDefinition;
    const derived = await this.effectiveSnapshot(source, family);
    const valueSets = complianceValueSetLookup(this.terminology, family);

    const issues: ValidationIssue[] = [];
    for (const canonical of claims) {
      let target: StructureDefinition | null;
      try {
        target = await this.loader.loadReferencedProfile(canonical, source, family);
      } catch (error: unknown) {
        const issue = createProfileUnreadable({
          profileUrl: canonical, resourceType: 'StructureDefinition', reason: 'claimed-profile', error,
        });
        issue.details = { ...(isRecord(issue.details) ? issue.details : {}), complianceStatus: 'unresolved',
          reasons: [{ code: 'cw-target-unreadable', status: 'unresolved', path: 'StructureDefinition',
            message: 'The claimed profile could not be read' }] };
        issues.push(issue);
        continue;
      }
      if (!target || !profileMatchesCanonical(target, canonical, family)) {
        issues.push(claimIssue(canonical, [{
          code: 'cw-target-unresolved', status: 'unresolved', path: 'StructureDefinition',
          message: 'The claimed profile could not be resolved',
        }]));
        continue;
      }

      const base = await this.effectiveSnapshot(target, family);
      const reasons: ComplianceReason[] = [];
      if (source.type && target.type && source.type !== target.type) {
        reasons.push({ code: 'cw-base-type-mismatch', status: 'fail', path: 'StructureDefinition.type',
          message: `The type '${source.type}' does not comply with the claimed type '${target.type}'` });
      }
      for (const [side, basis] of [['derived', derived], ['claimed', base]] as const) {
        if (!basis) {
          reasons.push({ code: 'cw-snapshot-unverified', status: 'unknown', path: 'StructureDefinition.snapshot',
            message: `The ${side} profile has no verified effective snapshot` });
        } else if (basis.changed) {
          reasons.push({ code: 'cw-snapshot-differs', status: 'information', path: 'StructureDefinition.snapshot',
            message: `The rebuilt snapshot of the ${side} profile differs from its supplied snapshot` });
        }
      }
      for (const profile of [source, target]) {
        const elements = profile.differential?.element;
        if (!Array.isArray(elements)) continue;
        for (const element of elements) {
          if (!Array.isArray(element?.constraint)) continue;
          for (const key of conflictingConstraintKeys(element.constraint)) {
            reasons.push({ code: 'cw-constraint-key-conflict', status: 'unknown',
              path: element.id ?? element.path, message: `The differential contains conflicting definitions of constraint '${key}'` });
          }
        }
      }
      if (base && derived && !reasons.some(reason => reason.status === 'fail')) {
        reasons.push(...await this.compareSnapshots(target, source, base.elements, derived.elements, family, valueSets));
      }
      issues.push(claimIssue(canonical, reasons));
    }
    return issues;
  }

  private async effectiveSnapshot(sd: StructureDefinition, family: Family): Promise<{
    elements: ElementDefinition[]; changed: boolean;
  } | null> {
    try {
      const snapshot = sd.snapshot?.element;
      const elements = await this.snapshots.generateSnapshot(sd, { fhirVersion: family, requireComplete: true });
      if (!Array.isArray(elements) || !elements.length || elements.some(element => !element || typeof element.path !== 'string')) return null;
      return {
        elements,
        changed: Array.isArray(snapshot) && snapshot.length > 0 && elements !== snapshot
          && stableStringify(snapshot.map(comparisonFields)) !== stableStringify(elements.map(comparisonFields)),
      };
    } catch {
      return null;
    }
  }

  private async compareSnapshots(
    base: StructureDefinition, derived: StructureDefinition, baseElements: ElementDefinition[],
    derivedElements: ElementDefinition[], family: Family, valueSets: ComplianceValueSetLookup,
  ): Promise<ComplianceReason[]> {
    const baseById = indexById(baseElements);
    const derivedById = indexById(derivedElements);
    const reasons: ComplianceReason[] = [];
    const optional = new Map<string, { slice: SliceRecord; scopes: string[] }>();
    const unverifiedOptional = new Set<string>();
    const sliceMatches = new Map<string, string[]>();
    const partitionRoots = new Set<string>();
    const resolveProfile = comparisonProfileLookup(this.loader, family);
    const compareTypes: CompareTypes = (path, expected, actual) =>
      compareElementTypes(path, expected, actual, base, derived, resolveProfile);

    for (const diff of diffSlicing(baseElements, derivedElements)) {
      if (isProhibited(diff.derivedParentPath, derivedById)) continue;
      const parent = derivedById.get(diff.derivedParentPath);
      if (diff.rulesMismatchPath) reasons.push(failure('cw-slicing-rules-mismatch', diff.rulesMismatchPath, describeRulesMismatch(diff)));
      if (diff.orderingReason && parent?.max !== '1') reasons.push(diff.orderingReason);
      for (const slice of diff.missingRequiredSlices) {
        addSliceProjection(sliceMatches, slice.id, []);
        reasons.push(failure('cw-slice-required-missing', slice.id, describeMissingRequiredSlice(slice)));
      }
      for (const slice of diff.missingOptionalSlices) {
        addSliceProjection(sliceMatches, slice.id, []);
        if (excludesSliceType(slice, parent)) continue;
        const closed = parent?.slicing?.rules === 'closed';
        const reachable = closed ? diff.derivedSlices.filter(candidate =>
          !isProhibited(candidate.id, derivedById) && slicesMayOverlap(slice, candidate)) : [];
        if (closed && !reachable.length) continue;
        const scopes = closed ? reachable.map(candidate => candidate.id) : [diff.derivedParentPath];
        const existing = optional.get(slice.id);
        if (existing) existing.scopes.push(...scopes);
        else optional.set(slice.id, { slice, scopes });
        if (sliceMaximumUnverified(slice, parent, reachable)) unverifiedOptional.add(slice.id);
      }
      for (const slice of diff.changedOptionalSlices) {
        addSliceProjection(sliceMatches, slice.id, []);
        reasons.push({ code: 'cw-slice-discriminator-unverified', status: 'unknown', path: slice.id,
          message: `The derived slice at ${slice.id} no longer has verifiable membership for the claimed slice` });
      }
      for (const [path, matches] of diff.sliceMatches) {
        addSliceProjection(sliceMatches, path, matches);
        if (matches.length < 2) continue;
        for (const match of matches) partitionRoots.add(match);
        const branches = diff.derivedSlices.filter(slice => matches.includes(slice.id));
        const outside = diff.derivedSlices.filter(slice => slice.max !== '0' && !matches.includes(slice.id));
        const combined = partitionCardinality(parent, branches, outside);
        const expected = baseById.get(path);
        if (expected) reasons.push(...cardinalityComplianceReasons(path, expected, combined));
      }
      for (const slice of diff.extraInClosedSlices) {
        if (!isProhibited(slice.id, derivedById)) reasons.push(failure('cw-slice-extra-closed', slice.id, describeExtraSlice(diff.parentPath, slice)));
      }
    }

    for (const [path, expected] of baseById) {
      for (const omitted of elementAncestors(path)) {
        const scope = optional.get(omitted);
        if (scope && !unverifiedOptional.has(omitted)
          && await omittedSliceNeedsAssessment(path, expected, scope, derivedById, compareTypes)) {
          unverifiedOptional.add(omitted);
        }
      }
      for (const selectedPath of projectSlicePaths(path, sliceMatches)) {
        const actual = derivedById.get(selectedPath);
        if (isProhibited(selectedPath, derivedById, false)) continue;
        if (!actual) {
          if ((expected.min ?? 0) > 0 || hasAdditionalInvariant(expected, undefined)
            || expected.binding?.valueSet || fixedAndPatternEntries(expected).length
            || typeof expected.maxLength === 'number' || readTypes(expected.type).some(hasProfileRestriction)) {
            reasons.push({ code: 'cw-element-unverified', status: 'unknown', path,
              message: `The restrictions at ${path} could not be verified because the derived snapshot omits the element` });
          }
          continue;
        }
        if (!partitionRoots.has(selectedPath)) reasons.push(...cardinalityComplianceReasons(path, expected, actual));
        if (actual.max === '0') continue;
        reasons.push(...constraintReasons(path, expected, actual, derivedById));
        for (const message of bindingStrengthReasons(path, expected, actual)) reasons.push(failure('cw-binding-strength-weaker', path, message));
        reasons.push(...await bindingValueSetReasons(path, expected, actual, base, derived, valueSets));
        reasons.push(...patternFixedReasons(path, expected, actual));
        reasons.push(...maxLengthReasons(path, expected, actual));
        reasons.push(...await compareTypes(path, expected, actual));
      }
    }
    for (const path of unverifiedOptional) reasons.push({
      code: 'cw-slice-unverified', status: 'unknown', path,
      message: `Constraints on the omitted slice at ${path} could not be verified`,
    });
    return reasons;
  }
}

function excludesSliceType(slice: SliceRecord, parent: DiffElement | undefined): boolean {
  const discriminator = slice.discriminatorValues.find(value => value.type === 'type' && value.path === '$this');
  if (!discriminator || !Array.isArray(parent?.type) || !parent.type.length) return false;
  const sliceTypes = discriminator.value.split(',');
  return parent.type.every(type => type && typeof type.code === 'string' && !sliceTypes.includes(type.code));
}

function sliceMaximumUnverified(
  slice: SliceRecord, parent: DiffElement | undefined, reachable: SliceRecord[],
): boolean {
  if (reachable.length < 2 || !slice.max || slice.max === '*') return false;
  return Math.min(maximumCount(parent?.max), totalSliceMaximum(reachable)) > maximumCount(slice.max);
}

function partitionCardinality(
  parent: DiffElement | undefined, branches: SliceRecord[], outside: SliceRecord[],
): { min: number; max: string } {
  const minimum = Math.max(totalSliceMinimum(branches), (parent?.min ?? 0) - totalSliceMaximum(outside));
  const maximum = Math.min(totalSliceMaximum(branches), maximumCount(parent?.max) - totalSliceMinimum(outside));
  return { min: minimum, max: Number.isFinite(maximum) ? String(maximum) : '*' };
}

function totalSliceMinimum(slices: SliceRecord[]): number {
  return slices.reduce((sum, slice) => sum + (slice.min ?? 0), 0);
}

function totalSliceMaximum(slices: SliceRecord[]): number {
  return slices.reduce((sum, slice) => sum + maximumCount(slice.max), 0);
}

function cardinalityComplianceReasons(path: string, expected: DiffElement, actual: DiffElement): ComplianceReason[] {
  return cardinalityReasons(path, expected, actual).map(message =>
    failure(message.startsWith('The min') ? 'cw-cardinality-loosened-min' : 'cw-cardinality-widened-max', path, message));
}

function maximumCount(maximum: string | undefined): number {
  const count = Number(maximum);
  return Number.isFinite(count) ? count : Infinity;
}

type CompareTypes = (path: string, expected: DiffElement, actual: DiffElement) => Promise<ComplianceReason[]>;

async function omittedSliceNeedsAssessment(
  path: string, expected: DiffElement, { slice, scopes }: { slice: SliceRecord; scopes: string[] },
  derived: ReadonlyMap<string, DiffElement>, compareTypes: CompareTypes,
): Promise<boolean> {
  const suffix = path.slice(slice.id.length);
  for (const scope of scopes) {
    const projectedPath = scope + suffix;
    if (!isProhibited(projectedPath, derived)
      && await projectedSliceNeedsAssessment(path, suffix, slice, expected, derived.get(projectedPath), compareTypes)) {
      return true;
    }
  }
  return false;
}

async function projectedSliceNeedsAssessment(
  path: string, suffix: string, slice: SliceRecord, expected: DiffElement, generic: DiffElement | undefined,
  compareTypes: CompareTypes,
): Promise<boolean> {
  if (hasAdditionalInvariant(expected, generic)) return true;
  if (isLooserSlicingRule(expected.slicing?.rules, generic?.slicing?.rules ?? 'open')) return true;
  if (expected.slicing?.ordered && !generic?.slicing?.ordered && generic?.max !== '1') return true;
  const relativePath = suffix.slice(1) || '$this';
  const discriminators = slice.discriminatorValues.filter(value => value.path.replace(/^\$this\./, '') === relativePath);
  const bindingOnlyDefinesMembership = discriminators.some(value =>
    value.fhirType === 'ValueSet' && value.value === expected.binding?.valueSet);
  if (!bindingOnlyDefinesMembership && expected.binding?.valueSet && (expected.binding.valueSet !== generic?.binding?.valueSet
    || bindingStrengthReasons(path, expected, generic).length > 0)) return true;
  if (!discriminators.some(value => value.type === 'exists')
    && ((expected.min ?? 0) > (generic?.min ?? 0) || cardinalityReasons(path, expected, generic).length)) return true;
  const fixedDefinesMembership = discriminators.some(value =>
    value.fhirType !== 'ValueSet' && (value.type === 'value' || value.type === 'pattern'));
  if (!fixedDefinesMembership && patternFixedReasons(path, expected, generic ?? {}).length) return true;
  if (maxLengthReasons(path, expected, generic ?? {}).length) return true;

  const expectedTypes = readTypes(expected.type);
  if (!expectedTypes.length) return false;
  const genericTypes = readTypes(generic?.type);
  if (!generic || !genericTypes.length) return expectedTypes.some(hasProfileRestriction);
  // A type discriminator selects the relevant alternatives. Profiles on
  // those alternatives still constrain the instances selected by that type.
  const typeLocal = discriminators.some(value => value.type === 'type');
  const possibleTypes = typeLocal
    ? genericTypes.filter(type => expectedTypes.some(allowed => type.code === allowed.code))
    : genericTypes;
  return possibleTypes.length > 0 && (await compareTypes(path, expected, { ...generic, type: possibleTypes })).length > 0;
}

function claimIssue(canonical: string, reasons: ComplianceReason[]): ValidationIssue {
  const violations = reasons.filter(reason => reason.status === 'fail');
  const unresolved = reasons.some(reason => reason.status === 'unresolved');
  const unknown = reasons.some(reason => reason.status === 'unknown');
  const status = violations.length ? 'fail' : unresolved ? 'unresolved' : unknown ? 'unknown' : 'pass';
  let suffix = 'pass';
  let message = `The assessed rules comply with claimed profile '${canonical}'`;
  if (status === 'fail') {
    suffix = 'violation';
    message = `This profile does not comply with claimed profile '${canonical}' because: ${violations.map(reason => reason.message).join(' and ')}`;
  } else if (status !== 'pass') {
    suffix = unresolved ? 'unresolved' : 'unverified';
    const reason = reasons.find(item => item.status === status);
    message = `Compliance with '${canonical}' could not be verified: ${reason?.message}`;
  }
  return createValidationIssue({
    code: `sd-complies-with-${suffix}`, resourceType: 'StructureDefinition', path: 'StructureDefinition',
    customMessage: message, severityOverride: violations.length || unresolved ? 'error' : unknown ? 'warning' : 'information',
    details: {
      ...profileCanonicalMetadata(canonical), complianceStatus: status, reasons,
      ...(unresolved || unknown ? { validationStatus: 'incomplete' } : {}),
    },
  });
}

function failure(code: string, path: string, message: string): ComplianceReason {
  return { code, status: 'fail', path, message };
}

function indexById(elements: ElementDefinition[]): Map<string, DiffElement> {
  const map = new Map<string, DiffElement>();
  for (const element of elements) {
    const id = element.id ?? element.path;
    if (!map.has(id)) map.set(id, element);
  }
  return map;
}

function isProhibited(path: string, elements: ReadonlyMap<string, DiffElement>, includeSelf = true): boolean {
  return Boolean(findElementAncestor(path, id => (includeSelf || id !== path) && elements.get(id)?.max === '0'));
}

function comparisonFields(element: ElementDefinition): Record<string, unknown> {
  const { id, path, min, max, maxLength, type, constraint, binding, slicing, sliceName } = element;
  return { id, path, min, max, maxLength, type, constraint: constraint?.map(({ key, expression, severity }) => ({ key, expression, severity })),
    binding: binding && { strength: binding.strength, valueSet: binding.valueSet }, slicing, sliceName,
    ...Object.fromEntries(fixedAndPatternEntries(element)) };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
