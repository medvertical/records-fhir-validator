import type { ValidationIssue } from '@records-fhir/validation-types';
import { getValidationTargets } from '../business-rules/index.js';
import { getDirectValue, isValueEmpty } from '../core/executors/structural-primitive-sanity-rules.js';
import type { ElementDefinition, StructureDefinition } from '../core/structure-definition-types.js';
import { createValidationIssue } from '../issues/index.js';

export type ObligationActorMode = 'producer' | 'consumer' | 'all';

export interface ParsedElementObligation {
  code: string;
  actors: string[];
  sourceExtensionUrl: string;
}

export interface Art10ClosedSlicingFinding {
  path: string;
  sliceName?: string;
  reason: 'closed-slicing' | 'stricter-required-binding';
  detail: string;
}

export interface Art10CompatibilitySummary {
  compatible: boolean;
  closedSlicingBlockers: Art10ClosedSlicingFinding[];
  bindingConflicts: Art10ClosedSlicingFinding[];
}

const OBLIGATION_EXT_URLS = new Set([
  'http://hl7.org/fhir/StructureDefinition/obligation',
  'http://hl7.org/fhir/tools/StructureDefinition/obligation',
]);

const PRODUCER_POPULATE_CODES = new Set([
  'SHALL:populate',
  'SHALL:populate-if-known',
  'SHALL:able-to-populate',
]);

const CONSUMER_HANDLE_CODES = new Set([
  'SHALL:handle',
  'SHALL:display',
  'SHALL:persist',
]);

interface RawExtension {
  url?: string;
  valueCode?: string;
  valueCanonical?: string;
  extension?: RawExtension[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Extracts FHIR R4 (`hl7.org/fhir/tools`) and R5 (`hl7.org/fhir`) element obligations with actors. */
export function extractElementObligations(element: ElementDefinition): ParsedElementObligation[] {
  const extensions = Array.isArray((element as { extension?: unknown }).extension)
    ? ((element as { extension: unknown[] }).extension as RawExtension[])
    : [];
  const results: ParsedElementObligation[] = [];
  for (const ext of extensions) {
    if (!isRecord(ext) || typeof ext.url !== 'string' || !OBLIGATION_EXT_URLS.has(ext.url)) continue;
    if (!Array.isArray(ext.extension)) continue;
    const codes = ext.extension
      .filter(sub => isRecord(sub) && sub.url === 'code' && typeof sub.valueCode === 'string' && sub.valueCode)
      .map(sub => sub.valueCode!);
    const actors = ext.extension
      .filter(sub => isRecord(sub) && sub.url === 'actor' && typeof sub.valueCanonical === 'string' && sub.valueCanonical)
      .map(sub => sub.valueCanonical!);
    for (const code of codes) {
      results.push({ code, actors, sourceExtensionUrl: ext.url });
    }
  }
  return results;
}

function matchesActorMode(obligation: ParsedElementObligation, actorMode: ObligationActorMode): boolean {
  if (actorMode === 'all') {
    return PRODUCER_POPULATE_CODES.has(obligation.code) || CONSUMER_HANDLE_CODES.has(obligation.code);
  }
  if (actorMode === 'producer') {
    if (!PRODUCER_POPULATE_CODES.has(obligation.code)) return false;
    return obligation.actors.length === 0
      || obligation.actors.some(a => /creator|producer|author|sender|provider/i.test(a));
  }
  if (!CONSUMER_HANDLE_CODES.has(obligation.code)) return false;
  return obligation.actors.length === 0
    || obligation.actors.some(a => /consumer|viewer|reader|receiver/i.test(a));
}

function elementPathPopulated(resource: Record<string, unknown>, path: string): boolean {
  const targets = getValidationTargets(resource, path);
  if (targets.some(t => !isValueEmpty(t.value))) return true;
  return !isValueEmpty(getDirectValue(resource, path));
}

function parentPathPopulated(resource: Record<string, unknown>, resourceType: string, path: string): boolean {
  const parentPath = path.split('.').slice(0, -1).join('.');
  if (!parentPath || parentPath === resourceType) return true;
  return elementPathPopulated(resource, parentPath);
}

/**
 * Evaluates FHIR Actor Obligations (`SHALL:populate` / `SHALL:able-to-populate` for Producers,
 * `SHALL:handle` / `SHALL:display` for Consumers) on a clinical resource instance.
 * Bridges the gap where HL7 Europe IGs keep cardinality `0..1` and express mandatory Producer duties via Obligations.
 */
export function validateInstanceObligations(input: {
  resource: Record<string, unknown>;
  structureDef: StructureDefinition;
  profileUrl?: string;
  actorMode: ObligationActorMode;
  severity?: 'error' | 'warning' | 'info';
}): ValidationIssue[] {
  const { resource, structureDef, actorMode, severity = 'warning' } = input;
  const elements = structureDef.snapshot?.element ?? structureDef.differential?.element ?? [];
  const resourceType = typeof resource.resourceType === 'string' ? resource.resourceType : structureDef.type;
  const profile = input.profileUrl ?? structureDef.url;
  const issues: ValidationIssue[] = [];
  const reportedPaths = new Set<string>();

  for (const element of elements) {
    const path = element.path;
    if (!path || path === resourceType || reportedPaths.has(path)) continue;
    if (path.endsWith('.extension') && !element.sliceName) continue;

    const matching = extractElementObligations(element).filter(ob => matchesActorMode(ob, actorMode));
    if (matching.length === 0) continue;
    if (!parentPathPopulated(resource, resourceType, path)) continue;
    if (elementPathPopulated(resource, path)) continue;

    reportedPaths.add(path);
    const codes = [...new Set(matching.map(m => m.code))].join(', ');
    const actorLabels = [...new Set(matching.flatMap(m => m.actors).map(a => a.split('/').at(-1) ?? a))];
    const actorNote = actorLabels.length > 0 ? ` (${actorLabels.join(', ')})` : '';
    issues.push(createValidationIssue({
      code: 'profile-obligation-missing',
      path,
      resourceType,
      profile,
      customMessage: `Missing element '${path}' required by ${actorMode} obligation ${codes}${actorNote}`,
      severityOverride: severity,
    }));
  }

  return issues;
}

/**
 * EEHRxF Art. 10 compatibility check: detects closed slicing (`slicing.rules === 'closed'`)
 * or stricter incompatible `required` ValueSet bindings on a national profile compared to an EU target profile,
 * which would cause a national system to reject valid cross-border EU payloads.
 */
export function analyzeProfileArt10Compatibility(
  euProfile: StructureDefinition,
  nationalProfile: StructureDefinition,
): Art10CompatibilitySummary {
  const euElements = new Map<string, ElementDefinition>();
  for (const el of euProfile.snapshot?.element ?? euProfile.differential?.element ?? []) {
    if (el.path && !el.sliceName) euElements.set(el.path, el);
  }
  const closedSlicingBlockers: Art10ClosedSlicingFinding[] = [];
  const bindingConflicts: Art10ClosedSlicingFinding[] = [];

  for (const natEl of nationalProfile.snapshot?.element ?? nationalProfile.differential?.element ?? []) {
    if (!natEl.path) continue;
    if (natEl.slicing?.rules === 'closed') {
      const euEl = euElements.get(natEl.path);
      if (euEl?.slicing?.rules !== 'closed') {
        closedSlicingBlockers.push({
          path: natEl.path,
          sliceName: natEl.sliceName,
          reason: 'closed-slicing',
          detail: `National profile closes slicing on '${natEl.path}' (slicing.rules='closed'), which may reject valid EU slices under EEHRxF Art. 10.`,
        });
      }
    }
    const euEl = euElements.get(natEl.path);
    if (
      natEl.binding?.strength === 'required'
      && euEl?.binding?.valueSet
      && natEl.binding.valueSet
      && natEl.binding.valueSet.split('|')[0] !== euEl.binding.valueSet.split('|')[0]
    ) {
      bindingConflicts.push({
        path: natEl.path,
        sliceName: natEl.sliceName,
        reason: 'stricter-required-binding',
        detail: `National required ValueSet '${natEl.binding.valueSet}' conflicts with EU binding '${euEl.binding.valueSet}' on '${natEl.path}'.`,
      });
    }
  }

  return {
    compatible: closedSlicingBlockers.length === 0 && bindingConflicts.length === 0,
    closedSlicingBlockers,
    bindingConflicts,
  };
}
