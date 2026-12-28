import type { ValidationIssue } from '@records-fhir/validation-types';
import { getValidationTargets } from '../business-rules/index.js';
import { getDirectValue, isValueEmpty } from '../core/executors/structural-primitive-sanity-rules.js';
import type { ElementDefinition, FhirVersionFamily, StructureDefinition } from '../core/structure-definition-types.js';
import { createValidationIssue } from '../issues/index.js';

export type ObligationActorMode = 'producer' | 'consumer' | 'all';
export type ObligationActorSelector = ObligationActorMode | (string & {});
export type ObligationSeverity = 'error' | 'warning' | 'info';

export interface ParsedElementObligation {
  code: string;
  actors: string[];
  sourceExtensionUrl: string;
}

export interface ActorObligationSummary {
  actor: string;
  evaluated: number;
  satisfied: number;
  missing: number;
  prohibited: number;
}

export interface InstanceObligationEvaluation {
  issues: ValidationIssue[];
  summary: ActorObligationSummary;
}

export interface InstanceObligationAsyncEvaluation extends InstanceObligationEvaluation {
  resolvedInheritedProfiles: string[];
}

export interface ObligationProfileLoader {
  loadReferencedProfile(
    url: string,
    source: StructureDefinition | null | undefined,
    fhirVersion?: FhirVersionFamily,
  ): Promise<StructureDefinition | null>;
}

export interface ValidateInstanceObligationsInput {
  resource: Record<string, unknown>;
  structureDef: StructureDefinition;
  profileUrl?: string;
  /** Role mode (`'producer' | 'consumer' | 'all'`), exact `ActorDefinition` canonical URL (with optional `|version`), or short name. */
  actor?: ObligationActorSelector;
  /** Backward-compatible alias for `actor`. */
  actorMode?: ObligationActorSelector;
  severity?: ObligationSeverity;
  /** Pre-resolved StructureDefinitions referenced via `inherit-obligations`. */
  inheritedProfiles?: readonly StructureDefinition[];
}

export interface ValidateInstanceObligationsAsyncInput extends ValidateInstanceObligationsInput {
  profileLoader?: ObligationProfileLoader;
  fhirVersion?: FhirVersionFamily;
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

export const OBLIGATION_EXTENSION_URLS: ReadonlySet<string> = new Set([
  'http://hl7.org/fhir/StructureDefinition/obligation',
  'http://hl7.org/fhir/tools/StructureDefinition/obligation',
]);

export const INHERIT_OBLIGATIONS_EXTENSION_URLS: ReadonlySet<string> = new Set([
  'http://hl7.org/fhir/StructureDefinition/inherit-obligations',
  'http://hl7.org/fhir/tools/StructureDefinition/inherit-obligations',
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
  'SHALL:no-error',
]);

const NEGATIVE_OBLIGATION_CODES = new Set([
  'SHALL:not-populate',
  'SHALL:will-not-send',
]);

const ALL_POSITIVE_OBLIGATION_CODES = new Set([
  ...PRODUCER_POPULATE_CODES,
  ...CONSUMER_HANDLE_CODES,
]);

const ALL_ENFORCEABLE_OBLIGATION_CODES = new Set([
  ...ALL_POSITIVE_OBLIGATION_CODES,
  ...NEGATIVE_OBLIGATION_CODES,
]);

const PRODUCER_ACTOR_PATTERN = /creator|producer|author|sender|provider|server/i;
const CONSUMER_ACTOR_PATTERN = /consumer|viewer|reader|receiver|client/i;
const MAX_INHERIT_OBLIGATIONS_DEPTH = 8;
const MAX_INHERITED_PROFILES = 64;
const MAX_INHERITED_LOAD_ATTEMPTS = MAX_INHERITED_PROFILES * 2;

interface RawExtension {
  url?: string;
  valueCode?: string;
  valueCanonical?: string;
  valueUri?: string;
  extension?: RawExtension[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFullCanonicalReference(value: string): boolean {
  return /^https?:\/\//i.test(value) || value.startsWith('urn:');
}

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) {
    end--;
  }
  return end === value.length ? value : value.slice(0, end);
}

function splitCanonicalVersion(value: string): { canonical: string; version?: string } {
  const trimmed = value.trim();
  const pipeIndex = trimmed.indexOf('|');
  if (pipeIndex < 0) {
    return { canonical: stripTrailingSlashes(trimmed) };
  }
  const canonical = stripTrailingSlashes(trimmed.slice(0, pipeIndex).trim());
  const version = trimmed.slice(pipeIndex + 1).trim();
  return version ? { canonical, version } : { canonical };
}

function extractActorShortName(canonical: string): string {
  const base = splitCanonicalVersion(canonical).canonical;
  const lastSlash = base.lastIndexOf('/');
  return lastSlash >= 0 ? base.slice(lastSlash + 1) : base;
}

function actorCanonicalMatches(declaredActor: string, requestedActor: string): boolean {
  const req = splitCanonicalVersion(requestedActor);
  const decl = splitCanonicalVersion(declaredActor);
  if (!req.canonical || !decl.canonical) return false;
  if (req.version && decl.version && req.version !== decl.version) return false;
  if (req.canonical === decl.canonical) return true;
  if (!isFullCanonicalReference(req.canonical) || !isFullCanonicalReference(decl.canonical)) {
    return extractActorShortName(decl.canonical).toLowerCase() === extractActorShortName(req.canonical).toLowerCase();
  }
  return false;
}

/** Extracts FHIR R4 (`hl7.org/fhir/tools`) and R5 (`hl7.org/fhir`) element obligations with actors. */
export function extractElementObligations(element: ElementDefinition): ParsedElementObligation[] {
  const extensions = Array.isArray((element as { extension?: unknown }).extension)
    ? ((element as { extension: unknown[] }).extension as RawExtension[])
    : [];
  const results: ParsedElementObligation[] = [];
  for (const ext of extensions) {
    if (!isRecord(ext) || typeof ext.url !== 'string' || !OBLIGATION_EXTENSION_URLS.has(ext.url)) continue;
    if (!Array.isArray(ext.extension)) continue;
    const codes = ext.extension
      .filter(sub => isRecord(sub) && sub.url === 'code' && typeof sub.valueCode === 'string' && sub.valueCode)
      .map(sub => sub.valueCode!);
    const actors = ext.extension
      .map(sub => {
        if (!isRecord(sub) || sub.url !== 'actor') return undefined;
        if (typeof sub.valueCanonical === 'string' && sub.valueCanonical) return sub.valueCanonical;
        if (typeof sub.valueUri === 'string' && sub.valueUri) return sub.valueUri;
        return undefined;
      })
      .filter((actor): actor is string => typeof actor === 'string');
    for (const code of codes) {
      results.push({ code, actors, sourceExtensionUrl: ext.url });
    }
  }
  return results;
}

/** Extracts referenced obligation profile canonicals from root-level `inherit-obligations` extensions. */
export function extractInheritedObligationProfiles(structureDef: StructureDefinition): string[] {
  const extensions = Array.isArray(structureDef.extension) ? (structureDef.extension as RawExtension[]) : [];
  const urls: string[] = [];
  const seen = new Set<string>();
  for (const ext of extensions) {
    if (!isRecord(ext) || typeof ext.url !== 'string' || !INHERIT_OBLIGATIONS_EXTENSION_URLS.has(ext.url)) continue;
    const raw = typeof ext.valueCanonical === 'string'
      ? ext.valueCanonical
      : (typeof ext.valueUri === 'string' ? ext.valueUri : undefined);
    const canonical = raw?.trim();
    if (canonical && !seen.has(canonical)) {
      seen.add(canonical);
      urls.push(canonical);
    }
  }
  return urls;
}

/** Resolves transitive `inherit-obligations` profiles via `StructureDefinitionLoader.loadReferencedProfile`. */
export async function resolveInheritedObligationProfiles(
  structureDef: StructureDefinition,
  profileLoader: ObligationProfileLoader,
  fhirVersion: FhirVersionFamily = 'R4',
): Promise<StructureDefinition[]> {
  const resolved: StructureDefinition[] = [];
  const visited = new Set<string>();
  const rootCanonical = splitCanonicalVersion(structureDef.url || '').canonical;
  if (rootCanonical) visited.add(rootCanonical);

  const queue: Array<{ canonical: string; source: StructureDefinition; depth: number }> =
    extractInheritedObligationProfiles(structureDef).map(canonical => ({
      canonical,
      source: structureDef,
      depth: 1,
    }));

  let loadAttempts = 0;
  while (
    queue.length > 0
    && resolved.length < MAX_INHERITED_PROFILES
    && loadAttempts < MAX_INHERITED_LOAD_ATTEMPTS
  ) {
    const current = queue.shift()!;
    if (current.depth > MAX_INHERIT_OBLIGATIONS_DEPTH) continue;
    const visitKey = splitCanonicalVersion(current.canonical).canonical;
    if (!visitKey || visited.has(visitKey)) continue;
    visited.add(visitKey);
    loadAttempts++;

    let loaded: StructureDefinition | null = null;
    try {
      loaded = await profileLoader.loadReferencedProfile(current.canonical, current.source, fhirVersion);
    } catch {
      loaded = null;
    }
    if (!loaded) continue;

    const loadedKey = splitCanonicalVersion(loaded.url || '').canonical;
    if (loadedKey) visited.add(loadedKey);
    resolved.push(loaded);

    if (current.depth < MAX_INHERIT_OBLIGATIONS_DEPTH && resolved.length < MAX_INHERITED_PROFILES) {
      for (const nextCanonical of extractInheritedObligationProfiles(loaded)) {
        const nextKey = splitCanonicalVersion(nextCanonical).canonical;
        if (nextKey && !visited.has(nextKey)) {
          queue.push({ canonical: nextCanonical, source: loaded, depth: current.depth + 1 });
        }
      }
    }
  }

  return resolved;
}

/** Tests whether a parsed element obligation applies to a role mode or exact/short-name `ActorDefinition`. */
export function matchesObligationActor(
  obligation: ParsedElementObligation,
  actorSelector: ObligationActorSelector,
): boolean {
  const selector = actorSelector.trim();
  if (!selector) return false;

  if (selector === 'all') {
    return ALL_ENFORCEABLE_OBLIGATION_CODES.has(obligation.code);
  }
  if (selector === 'producer') {
    if (!PRODUCER_POPULATE_CODES.has(obligation.code) && !NEGATIVE_OBLIGATION_CODES.has(obligation.code)) {
      return false;
    }
    return obligation.actors.length === 0
      || obligation.actors.some(a => PRODUCER_ACTOR_PATTERN.test(a));
  }
  if (selector === 'consumer') {
    if (!CONSUMER_HANDLE_CODES.has(obligation.code)) return false;
    return obligation.actors.length === 0
      || obligation.actors.some(a => CONSUMER_ACTOR_PATTERN.test(a));
  }

  if (!ALL_ENFORCEABLE_OBLIGATION_CODES.has(obligation.code)) return false;
  return obligation.actors.length === 0
    || obligation.actors.some(a => actorCanonicalMatches(a, selector));
}

function resolveElementCheckPath(element: ElementDefinition): string {
  const path = element.path;
  if (path.endsWith('[x]') && element.sliceName) {
    const lastDot = path.lastIndexOf('.');
    const basePrefix = path.slice(lastDot + 1, -3);
    if (element.sliceName.startsWith(basePrefix) && element.sliceName.length > basePrefix.length) {
      return `${path.slice(0, lastDot + 1)}${element.sliceName}`;
    }
  }
  return path;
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
 * Evaluates FHIR Actor Obligations (positive and negative) on a clinical resource instance
 * and returns both deterministic `ValidationIssue` entries and a structured `ActorObligationSummary`.
 */
export function evaluateInstanceObligations(
  input: ValidateInstanceObligationsInput,
): InstanceObligationEvaluation {
  const { resource, structureDef, severity = 'warning', inheritedProfiles = [] } = input;
  const effectiveActor = (input.actor ?? input.actorMode ?? '').trim();
  const resourceType = typeof resource.resourceType === 'string' ? resource.resourceType : structureDef.type;
  const rootProfileUrl = input.profileUrl ?? structureDef.url;

  if (!effectiveActor) {
    return {
      issues: [],
      summary: { actor: '', evaluated: 0, satisfied: 0, missing: 0, prohibited: 0 },
    };
  }

  const issues: ValidationIssue[] = [];
  const evaluatedPositiveKeys = new Set<string>();
  const evaluatedNegativeKeys = new Set<string>();
  let evaluated = 0;
  let satisfied = 0;
  let missing = 0;
  let prohibited = 0;

  const profileSources: Array<{ sd: StructureDefinition; sourceProfile: string }> = [
    { sd: structureDef, sourceProfile: rootProfileUrl },
    ...inheritedProfiles.map(sd => ({ sd, sourceProfile: sd.url || rootProfileUrl })),
  ];

  for (const { sd, sourceProfile } of profileSources) {
    const elements = sd.snapshot?.element ?? sd.differential?.element ?? [];
    for (const element of elements) {
      const path = element.path;
      if (!path || path === resourceType) continue;
      if (path.endsWith('.extension') && !element.sliceName) continue;

      const matching = extractElementObligations(element).filter(ob => matchesObligationActor(ob, effectiveActor));
      if (matching.length === 0) continue;
      if (!parentPathPopulated(resource, resourceType, path)) continue;

      const checkPath = resolveElementCheckPath(element);
      const isPopulated = elementPathPopulated(resource, checkPath);
      const positive = matching.filter(ob => ALL_POSITIVE_OBLIGATION_CODES.has(ob.code));
      const negative = matching.filter(ob => NEGATIVE_OBLIGATION_CODES.has(ob.code));

      if (positive.length > 0 && !evaluatedPositiveKeys.has(checkPath)) {
        evaluatedPositiveKeys.add(checkPath);
        evaluated++;
        if (isPopulated) {
          satisfied++;
        } else {
          missing++;
          const obligationCode = [...new Set(positive.map(m => m.code))].join(', ');
          const declaredActors = [...new Set(positive.flatMap(m => m.actors))];
          const actorLabels = [...new Set(declaredActors.map(a => extractActorShortName(a)))];
          const actorNote = actorLabels.length > 0 ? ` (${actorLabels.join(', ')})` : '';
          issues.push(createValidationIssue({
            code: 'profile-obligation-missing',
            path,
            resourceType,
            profile: rootProfileUrl,
            aspectOverride: 'profile',
            customMessage: `Missing element '${path}' required by ${effectiveActor} obligation ${obligationCode}${actorNote}`,
            severityOverride: severity,
            details: {
              actor: effectiveActor,
              obligationCode,
              sourceProfile,
              ...(declaredActors.length > 0 ? { obligationActors: declaredActors } : {}),
            },
          }));
        }
      }

      if (negative.length > 0 && !evaluatedNegativeKeys.has(checkPath)) {
        evaluatedNegativeKeys.add(checkPath);
        evaluated++;
        if (!isPopulated) {
          satisfied++;
        } else {
          prohibited++;
          const obligationCode = [...new Set(negative.map(m => m.code))].join(', ');
          const declaredActors = [...new Set(negative.flatMap(m => m.actors))];
          const actorLabels = [...new Set(declaredActors.map(a => extractActorShortName(a)))];
          const actorNote = actorLabels.length > 0 ? ` (${actorLabels.join(', ')})` : '';
          issues.push(createValidationIssue({
            code: 'profile-obligation-prohibited',
            path,
            resourceType,
            profile: rootProfileUrl,
            aspectOverride: 'profile',
            customMessage: `Prohibited element '${path}' is populated despite ${effectiveActor} obligation ${obligationCode}${actorNote}`,
            severityOverride: severity,
            details: {
              actor: effectiveActor,
              obligationCode,
              sourceProfile,
              ...(declaredActors.length > 0 ? { obligationActors: declaredActors } : {}),
            },
          }));
        }
      }
    }
  }

  return {
    issues,
    summary: {
      actor: effectiveActor,
      evaluated,
      satisfied,
      missing,
      prohibited,
    },
  };
}

/**
 * Evaluates FHIR Actor Obligations (`SHALL:populate` / `SHALL:able-to-populate` for Producers,
 * `SHALL:handle` / `SHALL:display` / `SHALL:persist` / `SHALL:no-error` for Consumers,
 * plus negative `SHALL:not-populate` / `SHALL:will-not-send` obligations) on a clinical resource instance.
 * Bridges the gap where HL7 Europe IGs keep cardinality `0..1` and express mandatory duties via Obligations.
 */
export function validateInstanceObligations(
  input: ValidateInstanceObligationsInput,
): ValidationIssue[] {
  return evaluateInstanceObligations(input).issues;
}

/** Returns only the structured `ActorObligationSummary` for a resource/profile/actor pair. */
export function summarizeActorObligations(
  input: ValidateInstanceObligationsInput,
): ActorObligationSummary {
  return evaluateInstanceObligations(input).summary;
}

/**
 * Async variant that also resolves referenced `inherit-obligations` profiles via
 * `StructureDefinitionLoader.loadReferencedProfile` and returns issues + summary.
 */
export async function evaluateInstanceObligationsWithInheritance(
  input: ValidateInstanceObligationsAsyncInput,
): Promise<InstanceObligationAsyncEvaluation> {
  const inheritedFromLoader = input.profileLoader
    ? await resolveInheritedObligationProfiles(input.structureDef, input.profileLoader, input.fhirVersion ?? 'R4')
    : [];
  const mergedInherited: StructureDefinition[] = [];
  const seenUrls = new Set<string>();
  const rootCanonical = splitCanonicalVersion(input.structureDef.url || '').canonical;
  if (rootCanonical) seenUrls.add(rootCanonical);

  for (const sd of [...(input.inheritedProfiles ?? []), ...inheritedFromLoader]) {
    const key = splitCanonicalVersion(sd.url || '').canonical;
    if (key && seenUrls.has(key)) continue;
    if (key) seenUrls.add(key);
    mergedInherited.push(sd);
  }

  const evaluation = evaluateInstanceObligations({
    ...input,
    inheritedProfiles: mergedInherited,
  });

  return {
    ...evaluation,
    resolvedInheritedProfiles: mergedInherited.map(sd => sd.url).filter(Boolean),
  };
}

/** Async helper returning only `ValidationIssue[]` with `inherit-obligations` resolution. */
export async function validateInstanceObligationsWithInheritance(
  input: ValidateInstanceObligationsAsyncInput,
): Promise<ValidationIssue[]> {
  return (await evaluateInstanceObligationsWithInheritance(input)).issues;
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
