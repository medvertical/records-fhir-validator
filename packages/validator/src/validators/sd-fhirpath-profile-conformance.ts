import { BoundedLruCache } from '../cache/bounded-lru-cache.js';
import type { ProfileReferenceSource } from '../core/profile-reference-pins.js';
import type { ElementDefinition } from '../core/structure-definition-types.js';
import { getValidationTargets } from '../business-rules/element-validation-targets.js';
import { copyNumberSources } from '../input/number-source.js';
import type { ValidationIssue } from '@records-fhir/validation-types';
import { ProfileConformanceUnavailableError, type ProfileConformanceLookup } from './fhirpath-conforms-to.js';
export { ProfileConformanceUnavailableError, type ProfileConformanceLookup } from './fhirpath-conforms-to.js';

export type ProfileConformanceVerdict = boolean | undefined | 'not-applicable';

/** Undefined means unavailable evidence; not-applicable identifies a different resource type. */
export type ProfileConformanceCheck = ((
  resource: Record<string, unknown>,
  profileUrl: string,
  referencingProfile?: ProfileReferenceSource,
) => Promise<ProfileConformanceVerdict>) & {
  failureIssues?(resource: Record<string, unknown>, profileUrl: string, referencingProfile?: ProfileReferenceSource): ValidationIssue[] | undefined;
  isApplicableTo?: (resourceType: string, profileUrl: string) => Promise<boolean | undefined>;
};


const CONFORMS_TO = /conformsTo\(\s*'([^']+)'\s*\)/g;
const MAX_CAPTURE_NODES = 10_000;
const MAX_CACHED_EXPRESSION_LENGTH = 8_192;
const profileReferencesByExpression = new BoundedLruCache<string, readonly string[]>(512);

/**
 * FHIRPath evaluates invariants synchronously, so the profiles they ask
 * conformsTo() about are checked beforehand: for the validated resource and
 * the resources it holds (Bundle entries, contained, Parameters). A resource
 * no check could decide remains unverified.
 */
export async function precomputeProfileConformance(
  elements: ElementDefinition[],
  resource: unknown,
  check: ProfileConformanceCheck,
  options: { strictUnknown?: boolean } = {},
): Promise<ProfileConformanceLookup | undefined> {
  const urls = new Set<string>();
  const datatypeTargets: { path: string; type: string; references: ReadonlySet<string> }[] = [];
  for (const element of elements) {
    const references = elementProfileReferences(element);
    if (!references) continue;
    for (const url of references) urls.add(url);
    const types = [...new Set((element.type ?? []).map(type => type.code))];
    if (types.length === 1 && types[0]) datatypeTargets.push({ path: element.path, type: types[0], references });
  }
  if (!urls.size) return undefined;

  const verdicts = new WeakMap<object, Map<string, boolean | undefined>>();
  const datatypes = new WeakSet<object>();
  const applicability = new Map<string, Map<string, boolean | undefined>>();
  const isApplicableTo = check.isApplicableTo?.bind(check);
  const captured = heldResources(resource);
  for (const held of captured.resources) {
    let byProfile: Map<string, boolean | undefined> | undefined;
    const type = String(held.resourceType);
    if (isApplicableTo) {
      byProfile = applicability.get(type);
      if (!byProfile) { byProfile = new Map(); applicability.set(type, byProfile); }
    }
    for (const url of urls) {
      if (isApplicableTo && byProfile && !byProfile.has(url)) byProfile.set(url, await isApplicableTo(type, url));
      const conforms = byProfile?.get(url) === false ? 'not-applicable' : await check(held, url);
      verdicts.set(held,
        (verdicts.get(held) ?? new Map()).set(url, conforms === undefined ? undefined : conforms === true));
    }
  }
  if (isRecord(resource)) for (const { path, type, references } of datatypeTargets) {
    for (const target of getValidationTargets(resource, path)) {
      const value = target.value;
      if (!isRecord(value) || typeof value.resourceType === 'string') continue;
      datatypes.add(value);
      const typed = copyNumberSources(value, { ...value, resourceType: type });
      for (const url of references) {
        const conforms = await check(typed, url);
        verdicts.set(value, (verdicts.get(value) ?? new Map()).set(url,
          conforms === undefined ? undefined : conforms === true));
      }
    }
  }
  return (node, url) => {
    const known = verdicts.get(node);
    if (captured.truncated && !known?.has(url)) throw new ProfileConformanceUnavailableError(
      'Profile conformance preparation reached its input capture limit',
    );
    if ((options.strictUnknown || datatypes.has(node)) && known?.has(url) && known.get(url) === undefined) throw new ProfileConformanceUnavailableError();
    return known?.get(url);
  };
}

/** The qualification operator captures exactly the literal profile requests the evaluator will prepare. */
export function conformanceProfileReferences(elements: ElementDefinition[]): string[] {
  const urls = new Set<string>();
  for (const element of elements) {
    for (const url of elementProfileReferences(element) ?? []) urls.add(url);
  }
  return [...urls];
}

/** Cache only immutable expression text, independent of profile and evaluation context. */
function elementProfileReferences(element: ElementDefinition): Set<string> | undefined {
  let urls: Set<string> | undefined;
  for (const constraint of element.constraint ?? []) {
    const expression = constraint.expression;
    if (!expression?.includes('conformsTo')) continue;
    let references = profileReferencesByExpression.get(expression);
    if (!references) {
      references = Array.from(expression.matchAll(CONFORMS_TO), match => match[1]);
      if (expression.length <= MAX_CACHED_EXPRESSION_LENGTH) profileReferencesByExpression.set(expression, references);
    }
    for (const url of references) (urls ??= new Set()).add(url);
  }
  return urls;
}

function heldResources(resource: unknown) {
  const found: Array<Record<string, unknown>> = [];
  const queue: object[] = [];
  const seen = new WeakSet<object>();
  let truncated = false;
  const enqueue = (value: unknown) => {
    if (!value || typeof value !== 'object' || seen.has(value)) return;
    if (queue.length >= MAX_CAPTURE_NODES) { truncated = true; return; }
    seen.add(value);
    queue.push(value);
  };
  enqueue(resource);
  for (let index = 0; index < queue.length; index++) {
    const value = queue[index];
    if (Array.isArray(value)) value.forEach(enqueue);
    else if (isRecord(value)) {
      if (typeof value.resourceType === 'string') found.push(value);
      for (const [key, child] of Object.entries(value)) if (key !== 'text') enqueue(child);
    }
  }
  return { resources: found, truncated };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
