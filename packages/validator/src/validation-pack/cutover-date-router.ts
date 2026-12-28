import { isFhirResource, isRecord } from '../core/profile-loader-utils.js';
import { isCalendarDate, profileBusinessDate } from '../validators/fhirpath-sandbox.js';
import type { CompiledDependencyList, CompiledValidationPack } from './compiled-validation-pack-schema.js';

export type CutoverDateSource = 'explicit' | 'resource' | 'fallback';

export interface CutoverDateExtractionOptions { timeZone?: string; }

export interface CutoverRoutingOptions {
  /** Explicit `YYYY-MM-DD` cutover date override (e.g. CLI `--at-date 2027-01-15`). */
  atDate?: string;
  timeZone?: string;
}

export interface CutoverWindowSummary {
  id: string;
  rootPackage?: string;
  packages: readonly string[];
  validFrom?: string;
  validTo?: string;
  validTill?: string;
}

export interface CutoverResolutionResult {
  effectiveDate: string | null;
  dateSource: CutoverDateSource;
  dependencyList: CompiledDependencyList | null;
  outsideValidityWindow: boolean;
  alternateWindows: CutoverWindowSummary[];
  matchedProfile?: string;
}

export interface CutoverPackageChange {
  packageId: string;
  beforeVersion: string;
  afterVersion: string;
}

export interface CutoverSimulationPlan {
  packId: string;
  packVersion: string;
  beforeDate: string;
  afterDate: string;
  before: CutoverResolutionResult;
  after: CutoverResolutionResult;
  cutoverTriggered: boolean;
  dependencyListChanged: boolean;
  packageDiff: { added: string[]; removed: string[]; changed: CutoverPackageChange[]; unchanged: string[] };
}

const DEFAULT_TIME_ZONE = 'Europe/Berlin';
const MAX_SCAN_RESOURCES = 512;
const TZ_LESS_DATETIME_RE = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/;

function toBusinessCalendarDate(value: unknown, timeZone: string): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const resolved = profileBusinessDate(trimmed, timeZone);
  if (resolved) return resolved;
  const tzLess = TZ_LESS_DATETIME_RE.exec(trimmed);
  return tzLess && isCalendarDate(tzLess[1]) ? tzLess[1] : null;
}

function collectEmbeddedResources(
  root: unknown,
  out: Array<Record<string, unknown> & { resourceType: string }>,
  visited: WeakSet<object>,
): void {
  if (out.length >= MAX_SCAN_RESOURCES || !isFhirResource(root) || visited.has(root)) return;
  visited.add(root);
  out.push(root);
  if (root.resourceType === 'Bundle' && Array.isArray(root.entry)) {
    for (const entry of root.entry) {
      if (out.length >= MAX_SCAN_RESOURCES) break;
      if (isRecord(entry) && entry.resource !== undefined) collectEmbeddedResources(entry.resource, out, visited);
    }
  } else if (root.resourceType === 'Parameters' && Array.isArray(root.parameter)) {
    collectParameterResources(root.parameter, out, visited);
  }
}

function collectParameterResources(
  parameters: readonly unknown[],
  out: Array<Record<string, unknown> & { resourceType: string }>,
  visited: WeakSet<object>,
): void {
  for (const param of parameters) {
    if (out.length >= MAX_SCAN_RESOURCES || !isRecord(param) || visited.has(param)) continue;
    visited.add(param);
    if (param.resource !== undefined) collectEmbeddedResources(param.resource, out, visited);
    if (Array.isArray(param.part)) collectParameterResources(param.part, out, visited);
  }
}

function extractCandidates(
  resource: Record<string, unknown> & { resourceType: string },
  timeZone: string,
): Array<{ priority: number; date: string }> {
  const found: Array<{ priority: number; date: string }> = [];
  const push = (priority: number, raw: unknown) => {
    const date = toBusinessCalendarDate(raw, timeZone);
    if (date) found.push({ priority, date });
  };
  switch (resource.resourceType) {
    case 'MedicationRequest': push(1, resource.authoredOn); break;
    case 'MedicationDispense': push(2, resource.whenHandedOver); push(3, resource.whenPrepared); break;
    case 'Composition': push(4, resource.date); break;
    case 'Observation':
      push(5, resource.effectiveDateTime);
      if (isRecord(resource.effectivePeriod)) push(5, resource.effectivePeriod.start);
      push(6, resource.issued);
      break;
    case 'Bundle': push(7, resource.timestamp); break;
    default: break;
  }
  return found;
}

/**
 * Extract a deterministic `YYYY-MM-DD` clinical/document date in priority order:
 * MedicationRequest.authoredOn -> MedicationDispense.whenHandedOver -> whenPrepared
 * -> Composition.date -> Observation.effectiveDateTime -> Observation.issued -> Bundle.timestamp.
 */
export function extractResourceBusinessDate(resource: unknown, options?: CutoverDateExtractionOptions): string | null {
  const timeZone = options?.timeZone ?? DEFAULT_TIME_ZONE;
  const collected: Array<Record<string, unknown> & { resourceType: string }> = [];
  collectEmbeddedResources(resource, collected, new WeakSet<object>());
  let best: { priority: number; date: string } | null = null;
  for (const entry of collected) {
    for (const candidate of extractCandidates(entry, timeZone)) {
      if (!best || candidate.priority < best.priority) best = candidate;
    }
  }
  return best?.date ?? null;
}

const getValidEnd = (dep: CompiledDependencyList): string | undefined =>
  dep.validTill ?? (dep as CompiledDependencyList & { validTo?: string }).validTo;

function toWindowSummary(dep: CompiledDependencyList): CutoverWindowSummary {
  const validEnd = getValidEnd(dep);
  return {
    id: dep.id,
    ...(dep.rootPackage ? { rootPackage: dep.rootPackage } : {}),
    packages: [...dep.packages],
    ...(dep.validFrom ? { validFrom: dep.validFrom } : {}),
    ...(validEnd ? { validTo: validEnd, validTill: validEnd } : {}),
  };
}

function matchProfileDependencyIds(
  pack: CompiledValidationPack,
  resource: unknown,
): { matchedProfile: string; dependencyIds: string[] } | null {
  if (!isFhirResource(resource) || !isRecord(resource.meta) || !Array.isArray(resource.meta.profile)) return null;
  const supported = pack.supportedProfiles;
  if (!supported || Object.keys(supported).length === 0) return null;
  for (const declared of resource.meta.profile) {
    if (typeof declared !== 'string') continue;
    const [canonical, declaredVersion] = declared.split('|');
    const entry = Object.hasOwn(supported, canonical) ? supported[canonical] : undefined;
    if (!entry) continue;
    const versions = entry.profileVersions;
    if (declaredVersion) {
      if (Object.hasOwn(versions, declaredVersion)) {
        return { matchedProfile: declared, dependencyIds: versions[declaredVersion].dependencyLists };
      }
      const matched = Object.keys(versions).find(
        c => c !== '0.0.0' && (declaredVersion.startsWith(`${c}.`) || c.startsWith(`${declaredVersion}.`)),
      );
      if (matched) return { matchedProfile: declared, dependencyIds: versions[matched].dependencyLists };
      if (Object.keys(versions).some(c => c !== '0.0.0')) continue;
    }
    if (Object.hasOwn(versions, '0.0.0')) return { matchedProfile: declared, dependencyIds: versions['0.0.0'].dependencyLists };
    const keys = Object.keys(versions);
    if (keys.length === 1) return { matchedProfile: declared, dependencyIds: versions[keys[0]].dependencyLists };
  }
  return null;
}

function selectActiveDependencyList(
  candidates: readonly CompiledDependencyList[],
  effectiveDate: string,
): CompiledDependencyList | null {
  const matching = candidates.filter((dep) => {
    const validEnd = getValidEnd(dep);
    return (!dep.validFrom || effectiveDate >= dep.validFrom) && (!validEnd || effectiveDate <= validEnd);
  });
  if (matching.length <= 1) return matching[0] ?? null;
  // Prefer bounded & most recently activated window when transition periods overlap.
  return [...matching].sort((l, r) =>
    (Number(Boolean(r.validFrom || getValidEnd(r))) - Number(Boolean(l.validFrom || getValidEnd(l))))
    || (r.validFrom ?? '').localeCompare(l.validFrom ?? '')
    || (getValidEnd(l) ?? '9999-12-31').localeCompare(getValidEnd(r) ?? '9999-12-31')
    || l.id.localeCompare(r.id))[0];
}

/** Resolve the exact active `CompiledDependencyList` for `options.atDate` or extracted business date. */
export function resolveCutoverDependencyList(
  pack: CompiledValidationPack,
  resource: unknown,
  options?: CutoverRoutingOptions,
): CutoverResolutionResult {
  if (options?.atDate !== undefined && !isCalendarDate(options.atDate)) {
    throw new Error(`Invalid cutover date '${options.atDate}': expected YYYY-MM-DD`);
  }
  const depById = new Map(pack.dependencyLists.map(dep => [dep.id, dep]));
  const profileMatch = matchProfileDependencyIds(pack, resource);
  const candidates = profileMatch
    ? profileMatch.dependencyIds.map(id => depById.get(id)).filter((d): d is CompiledDependencyList => d !== undefined)
    : [...pack.dependencyLists];

  const timeZone = options?.timeZone ?? pack.timeZone ?? DEFAULT_TIME_ZONE;
  const extracted = options?.atDate === undefined ? extractResourceBusinessDate(resource, { timeZone }) : null;
  const effectiveDate = options?.atDate ?? extracted;
  const dateSource: CutoverDateSource = options?.atDate !== undefined ? 'explicit' : extracted ? 'resource' : 'fallback';
  const selected = effectiveDate !== null
    ? selectActiveDependencyList(candidates, effectiveDate)
    : (candidates.find(dep => !dep.validFrom && !getValidEnd(dep)) ?? candidates[0] ?? null);

  const alternateWindows = [...candidates]
    .filter(dep => dep.id !== selected?.id)
    .sort((l, r) => (l.validFrom ?? '').localeCompare(r.validFrom ?? '')
      || (getValidEnd(l) ?? '').localeCompare(getValidEnd(r) ?? '')
      || l.id.localeCompare(r.id))
    .map(toWindowSummary);

  return {
    effectiveDate,
    dateSource,
    dependencyList: selected,
    outsideValidityWindow: selected === null,
    alternateWindows,
    ...(profileMatch ? { matchedProfile: profileMatch.matchedProfile } : {}),
  };
}

function indexPackages(packages: readonly string[]): Map<string, string> {
  const byId = new Map<string, string>();
  for (const identity of packages) {
    const sep = identity.indexOf('#');
    if (sep > 0) byId.set(identity.slice(0, sep), identity.slice(sep + 1));
  }
  return byId;
}

/** Compare active dependency lists and package versions across two cutover dates (e.g. 2027-01-14 vs 2027-01-15). */
export function planCutoverSimulation(
  pack: CompiledValidationPack,
  resource: unknown,
  dates: readonly [string, string],
): CutoverSimulationPlan {
  const [beforeDate, afterDate] = dates;
  if (!isCalendarDate(beforeDate)) throw new Error(`Invalid beforeDate '${beforeDate}': expected YYYY-MM-DD`);
  if (!isCalendarDate(afterDate)) throw new Error(`Invalid afterDate '${afterDate}': expected YYYY-MM-DD`);
  const before = resolveCutoverDependencyList(pack, resource, { atDate: beforeDate });
  const after = resolveCutoverDependencyList(pack, resource, { atDate: afterDate });
  const beforePkgs = indexPackages(before.dependencyList?.packages ?? []);
  const afterPkgs = indexPackages(after.dependencyList?.packages ?? []);
  const added: string[] = [];
  const removed: string[] = [];
  const changed: CutoverPackageChange[] = [];
  const unchanged: string[] = [];

  for (const packageId of [...new Set([...beforePkgs.keys(), ...afterPkgs.keys()])].sort()) {
    const prev = beforePkgs.get(packageId);
    const next = afterPkgs.get(packageId);
    if (prev !== undefined && next === undefined) removed.push(`${packageId}#${prev}`);
    else if (prev === undefined && next !== undefined) added.push(`${packageId}#${next}`);
    else if (prev !== undefined && next !== undefined) {
      if (prev === next) unchanged.push(`${packageId}#${prev}`);
      else changed.push({ packageId, beforeVersion: prev, afterVersion: next });
    }
  }

  const dependencyListChanged = (before.dependencyList?.id ?? null) !== (after.dependencyList?.id ?? null);
  return {
    packId: pack.id,
    packVersion: pack.version,
    beforeDate,
    afterDate,
    before,
    after,
    cutoverTriggered: dependencyListChanged || added.length > 0 || removed.length > 0 || changed.length > 0,
    dependencyListChanged,
    packageDiff: { added, removed, changed, unchanged },
  };
}
