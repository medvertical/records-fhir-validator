import { normalizeFhirReferenceKey } from '../core/fhir-reference-key.js';
import { KNOWN_FHIR_RESOURCE_TYPES } from '../reference/reference-resource-types.js';
import { makeTypedResourceNode, unwrapFhirPathValue } from './fhirpath-node-unwrap.js';
import type { ReferenceResolver } from './slice-types.js';

export interface FHIRPathEvaluationContext {
  rootResource: unknown;
  bundle?: unknown;
  referenceResolver?: ReferenceResolver | null;
}

/**
 * Resolve contained and bundle-local FHIR references without remote I/O.
 *
 * The reference validator fetches an absolute http(s) reference it cannot
 * resolve locally, so an invariant such as `provider.all(resolve() is
 * Practitioner)` sees the target's type. Without I/O the type is taken from
 * the URL itself (`…/Practitioner/123`): the stub answers type tests, while
 * content predicates on it stay empty. Relative references that miss the
 * bundle and contained resources yield EMPTY, as they do in the reference
 * validator.
 */
export function resolveFunction(context: FHIRPathEvaluationContext) {
  return {
    // A regular function: fhirpath.js binds the evaluation context to `this`,
    // which the typed-node factory needs to wrap resolved resources.
    fn: function (this: unknown, inputs: unknown[]) {
      const results: unknown[] = [];
      for (const inputNode of inputs) {
        const resolved = resolveSingleReference(inputNode, context);
        if (resolved !== undefined) {
          results.push(makeTypedResourceNode(inputNode, this, resolved));
        }
      }
      return results;
    },
    arity: { 0: [] },
  };
}

function resolveSingleReference(
  inputNode: unknown,
  context: FHIRPathEvaluationContext,
): unknown {
  const reference = unwrapFhirPathValue(inputNode);
  const rawReference = isObjectRecord(reference) ? reference.reference : reference;
  if (typeof rawReference !== 'string' || rawReference.length === 0) return undefined;

  if (rawReference.startsWith('#') && isObjectRecord(context.rootResource)) {
    const containedId = rawReference.slice(1);
    const contained = findContainedById(context.rootResource, containedId);
    if (contained !== undefined) return contained;
    if (context.rootResource.resourceType === 'Bundle' && Array.isArray(context.rootResource.entry)) {
      return resolveContainedInBundleEntry(context.rootResource.entry, reference, containedId);
    }
    return undefined;
  }

  const normalizedReference = normalizeFhirReferenceKey(rawReference);
  // A Bundle's own invariants resolve against its entries, whatever batch it
  // came in (Da Vinci PCT's `Bundle.entry.descendants().reference
  // .all(resolve().exists())`).
  const ownEntries = isObjectRecord(context.rootResource) && context.rootResource.resourceType === 'Bundle'
    ? context.rootResource
    : undefined;
  for (const bundle of [context.bundle, ownEntries]) {
    const target = bundleEntryResource(bundle, rawReference, normalizedReference);
    if (target !== undefined) return target;
  }
  if (context.referenceResolver) {
    const target = resolveWithHost(rawReference, context.referenceResolver);
    if (target !== undefined) return target;
  }
  return absoluteReferenceStub(rawReference, normalizedReference);
}

export function resolveWithHost(reference: string, resolver: ReferenceResolver): unknown {
  const resolved = resolver(reference);
  if (resolved === null || resolved === undefined) return undefined;
  if (isObjectRecord(resolved) && typeof resolved.then === 'function') {
    void Promise.resolve(resolved).catch(() => {});
    throw new Error('FHIRPath reference resolution requires a synchronous resource');
  }
  if (!isObjectRecord(resolved) || typeof resolved.resourceType !== 'string') {
    throw new Error('FHIRPath reference resolver returned an invalid resource');
  }
  return resolved;
}

interface BundleEntryLookupCache {
  entries: readonly unknown[];
  length: number;
  byFullUrl: Map<string, unknown>;
  byTypeId: Map<string, unknown>;
}

const bundleEntryLookupCache = new WeakMap<object, BundleEntryLookupCache>();

function getBundleEntryLookup(bundle: Record<string, unknown>, entries: readonly unknown[]): BundleEntryLookupCache {
  const cached = bundleEntryLookupCache.get(bundle);
  if (cached && cached.entries === entries && cached.length === entries.length) return cached;
  const byFullUrl = new Map<string, unknown>();
  const byTypeId = new Map<string, unknown>();
  for (const entry of entries) {
    if (!isObjectRecord(entry) || !isObjectRecord(entry.resource)) continue;
    const resource = entry.resource;
    if (typeof entry.fullUrl === 'string' && !byFullUrl.has(entry.fullUrl)) {
      byFullUrl.set(entry.fullUrl, resource);
    }
    if (typeof resource.resourceType === 'string' && typeof resource.id === 'string') {
      const key = `${resource.resourceType}/${resource.id}`;
      if (!byTypeId.has(key)) byTypeId.set(key, resource);
    }
  }
  const built: BundleEntryLookupCache = { entries, length: entries.length, byFullUrl, byTypeId };
  bundleEntryLookupCache.set(bundle, built);
  return built;
}

function bundleEntryResource(bundle: unknown, rawReference: string, normalizedReference: string | null): unknown {
  if (!isObjectRecord(bundle) || !Array.isArray(bundle.entry)) return undefined;
  const lookup = getBundleEntryLookup(bundle, bundle.entry);
  const byFullUrl = lookup.byFullUrl.get(rawReference);
  if (byFullUrl !== undefined) return byFullUrl;
  return normalizedReference ? lookup.byTypeId.get(normalizedReference) : undefined;
}

function absoluteReferenceStub(rawReference: string, normalizedReference: string | null): unknown {
  if (!/^https?:\/\//i.test(rawReference) || !normalizedReference) return undefined;
  const [resourceType, id] = normalizedReference.split('/');
  if (!resourceType || !id || !KNOWN_FHIR_RESOURCE_TYPES.has(resourceType)) return undefined;
  return { resourceType, id };
}

function findContainedById(resource: Record<string, unknown>, containedId: string): unknown {
  if (!Array.isArray(resource.contained)) return undefined;
  return resource.contained.find(candidate =>
    isObjectRecord(candidate) && candidate.id === containedId,
  );
}

export function resolveContainedInBundleEntry(
  bundleEntries: readonly unknown[],
  referenceNode: unknown,
  containedId: string,
): unknown {
  if (isObjectRecord(referenceNode)) {
    for (const entry of bundleEntries) {
      if (!isObjectRecord(entry) || !isObjectRecord(entry.resource)) continue;
      if (containsObjectIdentity(entry.resource, referenceNode, new WeakSet())) {
        return findContainedById(entry.resource, containedId);
      }
    }
    return undefined;
  }
  const matches: unknown[] = [];
  for (const entry of bundleEntries) {
    if (!isObjectRecord(entry) || !isObjectRecord(entry.resource)) continue;
    const match = findContainedById(entry.resource, containedId);
    if (match !== undefined) matches.push(match);
  }
  return matches.length === 1 ? matches[0] : undefined;
}

function containsObjectIdentity(
  node: unknown,
  target: object,
  visited: WeakSet<object>,
): boolean {
  if (!node || typeof node !== 'object') return false;
  if (node === target) return true;
  if (visited.has(node)) return false;
  visited.add(node);
  if (Array.isArray(node)) {
    return node.some(item => containsObjectIdentity(item, target, visited));
  }
  return Object.values(node).some(value => containsObjectIdentity(value, target, visited));
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
