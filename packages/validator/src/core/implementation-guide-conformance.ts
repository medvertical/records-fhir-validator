import type { ValidationIssue } from '@records-fhir/validation-types';
import { BoundedLruCache } from '../cache/bounded-lru-cache.js';
import type { ElementDefinition, StructureDefinition } from './structure-definition-types.js';
import { createValidationIssue } from '../issues/index.js';
import type { FhirResourceRecord } from '../reference/bundle-reference-finder.js';
import type { ValueSetCache } from '../validators/valueset-cache.js';

const DEFAULT_MAX_SUPPORTING_ENTRIES = 1024;

/**
 * In-memory registry for supporting canonical FHIR resources supplied alongside
 * a validation run (Library, Measure, ConceptMap, ImplementationGuide, StructureMap).
 */
export class SupportingResourceRegistry {
  private readonly entries: BoundedLruCache<string, FhirResourceRecord>;
  private readonly byType = new Map<string, FhirResourceRecord[]>();

  constructor(maxEntries = DEFAULT_MAX_SUPPORTING_ENTRIES) {
    this.entries = new BoundedLruCache(maxEntries);
  }

  register(resource: unknown): boolean {
    if (!isRecord(resource) || typeof resource.resourceType !== 'string' || resource.resourceType.length === 0) {
      return false;
    }
    const rt = resource.resourceType;
    const aliases: string[] = [];
    if (typeof resource.url === 'string' && resource.url.length > 0) {
      aliases.push(resource.url);
    }
    if (typeof resource.id === 'string' && resource.id.length > 0) {
      aliases.push(`${rt}/${resource.id}`, `#${resource.id}`);
    }
    if (aliases.length === 0) return false;

    for (const alias of aliases) {
      this.entries.set(`${rt}|${alias}`, resource);
      if (typeof resource.version === 'string' && resource.version.length > 0) {
        this.entries.set(`${rt}|${alias}|${resource.version}`, resource);
      }
    }

    const list = this.byType.get(rt) ?? [];
    const existingIdx = list.findIndex(item =>
      (typeof resource.url === 'string' && item.url === resource.url && item.version === resource.version)
      || (typeof resource.id === 'string' && item.id === resource.id && !resource.url),
    );
    if (existingIdx >= 0) {
      list[existingIdx] = resource;
    } else {
      list.push(resource);
    }
    this.byType.set(rt, list);
    return true;
  }

  get(resourceType: string, canonicalOrRef: string | undefined | null): FhirResourceRecord | null {
    if (!canonicalOrRef) return null;
    const exact = this.entries.get(`${resourceType}|${canonicalOrRef}`);
    if (exact) return exact;
    const [base, version] = canonicalOrRef.split('|');
    const found = this.entries.get(`${resourceType}|${base}`);
    if (!found || (version && found.version !== version)) return null;
    return found;
  }

  getAll(resourceType: string): FhirResourceRecord[] {
    return this.byType.get(resourceType) ?? [];
  }

  clear(): void {
    this.entries.clear();
    this.byType.clear();
  }
}

function isRecord(value: unknown): value is FhirResourceRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

type FhirRecord = Record<string, unknown>;

export interface IgConformanceDeps {
  supportingResources?: SupportingResourceRegistry;
  loadProfile: (url: string) => Promise<StructureDefinition | null>;
  evaluateProfile: (profileUrl: string, profile: StructureDefinition) => Promise<boolean | undefined>;
  valueSetCache?: ValueSetCache;
  prewarmValueSet?: (url: string) => Promise<void>;
}

/** Looks up a registered ImplementationGuide by canonical `url(|version)` or `packageId(#version)`. */
export function findImplementationGuide(
  identifier: string,
  supportingResources?: SupportingResourceRegistry,
): FhirRecord | undefined {
  if (!supportingResources || !identifier) return undefined;
  const allIgs = supportingResources.getAll('ImplementationGuide');
  for (const ig of allIgs) {
    const url = getString(ig.url);
    const version = getString(ig.version);
    const pkgId = getString(ig.packageId);

    if (url) {
      if (identifier === url || (version && identifier === `${url}|${version}`)) return ig;
    }
    if (pkgId) {
      if (identifier === pkgId || (version && identifier === `${pkgId}#${version}`)) return ig;
    }
  }
  return undefined;
}

/** Returns true if `identifier` looks like an IG package ID (e.g. `hl7.fhir.test.not-an-ig`) rather than a URI. */
export function looksLikePackageId(identifier: string): boolean {
  return !identifier.includes('://') && !identifier.startsWith('urn:')
    && /^[a-z0-9][a-z0-9._-]*(?:#[^\s]+)?$/i.test(identifier);
}

/** Returns all distinct global profiles declared by registered IGs for `resourceType`. */
export function getImplementationGuideGlobalProfiles(
  resourceType: string,
  supportingResources?: SupportingResourceRegistry,
): string[] {
  if (!supportingResources || !resourceType) return [];
  const profiles: string[] = [];
  const seen = new Set<string>();
  for (const ig of supportingResources.getAll('ImplementationGuide')) {
    const globals = Array.isArray(ig.global) ? ig.global : [];
    for (const raw of globals) {
      const entry = toRecord(raw);
      if (entry?.type === resourceType && typeof entry.profile === 'string' && entry.profile && !seen.has(entry.profile)) {
        seen.add(entry.profile);
        profiles.push(entry.profile);
      }
    }
  }
  return profiles;
}

/** Returns the first global profile declared by any registered IG for `resourceType`. */
export function getImplementationGuideGlobalProfile(
  resourceType: string,
  supportingResources?: SupportingResourceRegistry,
): string | undefined {
  return getImplementationGuideGlobalProfiles(resourceType, supportingResources)[0];
}

/**
 * Evaluates HL7's extended `conformsTo(<ig-url-or-package-id>)`:
 * collects every profile in the IG that applies to `resource` (its `global`
 * profiles for `resource.resourceType`, plus definition profiles whose code
 * pattern, required code.coding slice, or required code binding matches the
 * resource's `code`), and verifies that `resource` conforms to every one of them.
 */
export async function evaluateImplementationGuideConformance(
  resource: FhirRecord,
  ig: FhirRecord,
  deps: IgConformanceDeps,
): Promise<boolean | undefined> {
  const resourceType = getString(resource.resourceType);
  if (!resourceType) return undefined;

  const applicable = new Map<string, StructureDefinition>();

  const globals = Array.isArray(ig.global) ? ig.global : [];
  for (const raw of globals) {
    const entry = toRecord(raw);
    const url = getString(entry?.profile);
    if (entry?.type !== resourceType || !url) continue;
    const sd = await deps.loadProfile(url);
    if (sd) applicable.set(sd.url, sd);
  }

  const defResources = Array.isArray(toRecord(ig.definition)?.resource)
    ? (toRecord(ig.definition)!.resource as unknown[])
    : [];
  for (const raw of defResources) {
    const refStr = getString(toRecord(toRecord(raw)?.reference)?.reference);
    if (!refStr) continue;
    const sd = await resolveDefinitionProfile(refStr, ig, deps.loadProfile);
    if (!sd || sd.type !== resourceType || applicable.has(sd.url)) continue;
    if (await profileCodeSelectorMatches(resource, resourceType, sd, deps)) {
      applicable.set(sd.url, sd);
    }
  }

  if (applicable.size === 0) return true;

  for (const [profileUrl, sd] of applicable) {
    const verdict = await deps.evaluateProfile(profileUrl, sd);
    if (verdict !== true) return verdict;
  }
  return true;
}

async function resolveDefinitionProfile(
  refStr: string,
  ig: FhirRecord,
  loadProfile: (url: string) => Promise<StructureDefinition | null>,
): Promise<StructureDefinition | null> {
  const direct = await loadProfile(refStr);
  if (direct) return direct;
  const igUrl = getString(ig.url);
  if (igUrl && refStr.startsWith('StructureDefinition/')) {
    const base = igUrl.replace(/\/ImplementationGuide\/[^/]+$/, '');
    if (base !== igUrl) {
      return loadProfile(`${base}/${refStr}`);
    }
  }
  return null;
}

async function profileCodeSelectorMatches(
  resource: FhirRecord,
  resourceType: string,
  sd: StructureDefinition,
  deps: IgConformanceDeps,
): Promise<boolean> {
  const codings = extractResourceCodings(resource);
  if (codings.length === 0) return false;
  const elements = sd.differential?.element ?? sd.snapshot?.element ?? [];
  const codePath = `${resourceType}.code`;
  const codingPath = `${resourceType}.code.coding`;

  const codeEl = elements.find(el => el.path === codePath && !el.sliceName);
  if (codeEl && matchesCodeElementPattern(codings, codeEl)) return true;

  if (matchesRequiredCodingSlice(codings, codingPath, elements)) return true;

  const binding = codeEl?.binding;
  if (binding?.strength === 'required' && typeof binding.valueSet === 'string' && binding.valueSet) {
    if (deps.prewarmValueSet) await deps.prewarmValueSet(binding.valueSet).catch(() => undefined);
    const expanded = deps.valueSetCache?.getExpandedCodesForMembership(binding.valueSet);
    if (expanded && expanded.size > 0) {
      return codings.some(c =>
        expanded.has(c.system ? `${c.system}|${c.code}` : c.code) || expanded.has(c.code),
      );
    }
  }
  return false;
}

function matchesCodeElementPattern(
  codings: Array<{ system?: string; code: string }>,
  codeEl: ElementDefinition,
): boolean {
  const raw = codeEl as unknown as FhirRecord;
  const patternCc = toRecord(raw.patternCodeableConcept) ?? toRecord(raw.fixedCodeableConcept);
  const patternCodings = Array.isArray(patternCc?.coding) ? patternCc.coding : [];
  if (patternCodings.length === 0) return false;
  return patternCodings.every(reqRaw => {
    const req = toRecord(reqRaw);
    if (!req) return true;
    const reqSys = getString(req.system);
    const reqCode = getString(req.code);
    return codings.some(c => (!reqSys || c.system === reqSys) && (!reqCode || c.code === reqCode));
  });
}

function matchesRequiredCodingSlice(
  codings: Array<{ system?: string; code: string }>,
  codingPath: string,
  elements: ElementDefinition[],
): boolean {
  const requiredSlices = elements.filter(
    el => el.path === codingPath && Boolean(el.sliceName) && (el.min ?? 0) >= 1,
  );
  if (requiredSlices.length === 0) return false;

  for (const slice of requiredSlices) {
    const sliceId = slice.id ?? `${codingPath}:${slice.sliceName}`;
    let fixedSystem: string | undefined;
    let fixedCode: string | undefined;
    const sliceRec = slice as unknown as FhirRecord;
    const pat = toRecord(sliceRec.patternCoding) ?? toRecord(sliceRec.fixedCoding);
    if (pat) {
      fixedSystem = getString(pat.system);
      fixedCode = getString(pat.code);
    }
    for (const child of elements) {
      const childRec = child as unknown as FhirRecord;
      if (child.id === `${sliceId}.system`) {
        fixedSystem ??= getString(childRec.fixedUri) ?? getString(childRec.patternUri);
      } else if (child.id === `${sliceId}.code`) {
        fixedCode ??= getString(childRec.fixedCode) ?? getString(childRec.patternCode);
      }
    }
    if (!fixedSystem && !fixedCode) continue;
    const matched = codings.some(
      c => (!fixedSystem || c.system === fixedSystem) && (!fixedCode || c.code === fixedCode),
    );
    if (matched) return true;
  }
  return false;
}

function extractResourceCodings(resource: FhirRecord): Array<{ system?: string; code: string }> {
  const code = toRecord(resource.code);
  if (!code) return [];
  const codings = Array.isArray(code.coding) ? code.coding : [];
  const out: Array<{ system?: string; code: string }> = [];
  for (const raw of codings) {
    const c = toRecord(raw);
    const codeVal = getString(c?.code);
    if (codeVal) out.push({ system: getString(c?.system), code: codeVal });
  }
  return out;
}

/**
 * Validates `ImplementationGuide.dependsOn[].uri` canonical targets.
 * Emits a business-rule warning when a dependency canonical does not resolve
 * to a known ImplementationGuide resource in the current validation context.
 */
export function validateImplementationGuideDependsOn(
  resource: unknown,
  supportingResources?: SupportingResourceRegistry,
  profileUrl?: string,
): ValidationIssue[] {
  const ig = toRecord(resource);
  if (!ig || ig.resourceType !== 'ImplementationGuide' || !Array.isArray(ig.dependsOn)) return [];
  const selfUrl = getString(ig.url);
  const issues: ValidationIssue[] = [];
  for (let index = 0; index < ig.dependsOn.length; index++) {
    const dep = toRecord(ig.dependsOn[index]);
    const rawUri = getString(dep?.uri);
    if (!rawUri) continue;
    const baseUrl = rawUri.split('|')[0];
    if (!baseUrl || baseUrl === selfUrl) continue;
    const packageId = getString(dep?.packageId);
    if (findImplementationGuide(baseUrl, supportingResources)
      || (packageId && findImplementationGuide(packageId, supportingResources))) {
      continue;
    }
    issues.push(createValidationIssue({
      code: 'business-rule-ig-depends-on-unresolved',
      path: `ImplementationGuide.dependsOn[${index}]`,
      resourceType: 'ImplementationGuide',
      profile: profileUrl,
      severityOverride: 'warning',
      customMessage: `The canonical URL ${baseUrl} doesn't point to an actual ImplementationGuide resource`,
      details: { canonical: baseUrl, ...(packageId ? { packageId } : {}) },
    }));
  }
  return issues;
}

function toRecord(value: unknown): FhirRecord | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as FhirRecord : undefined;
}

function getString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}
