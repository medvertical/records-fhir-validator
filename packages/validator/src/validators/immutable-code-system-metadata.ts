import { types } from 'node:util';
import type { CodeSystem } from './valueset-types.js';

const weights = new WeakMap<object, number>();
const uncached = new WeakSet<object>();
const immutableTerminologyObjects = new WeakSet<object>();
// Complete catalogs can exceed the small-definition budget (LOINC is about
// 40 MiB by this estimate). Bound admission separately from total retention.
const MAX_DEFINITION_BYTES = 48 * 1024 * 1024;
const MAX_CACHE_BYTES = 64 * 1024 * 1024;
const MAX_NODES = 250_000;
const MAX_ENTRIES = 64;

export function isImmutableTerminologyObject(value: object): boolean {
  return immutableTerminologyObjects.has(value);
}

/** A package decoder owns these JSON objects; callers' mutable definitions stay live. */
export function prepareDecodedCodeSystem<T>(value: T): T {
  if (!value || typeof value !== 'object' || types.isProxy(value)) return value;
  const rt = Object.getOwnPropertyDescriptor(value, 'resourceType')?.value;
  if (rt !== 'CodeSystem' && rt !== 'ValueSet') return value;
  const graph = inspectMetadata(value, false);
  if (!graph) return value;
  for (const object of graph.objects) Object.freeze(object);
  immutableTerminologyObjects.add(value);
  if (rt === 'ValueSet') {
    const expansion = (value as { expansion?: unknown }).expansion;
    if (expansion && typeof expansion === 'object' && !Array.isArray(expansion)) {
      immutableTerminologyObjects.add(expansion);
    }
  }
  weights.set(value, graph.weight);
  return value;
}

/** Cache derived catalog facts only, never code-validation verdicts or mutable inputs. */
export class ImmutableCodeSystemCache<T> {
  private readonly entries = new Map<CodeSystem, { value: T; weight: number }>();
  private bytes = 0;

  getOrCreate(codeSystem: CodeSystem, create: () => T): T | undefined {
    if (types.isProxy(codeSystem) || !Object.isFrozen(codeSystem) || uncached.has(codeSystem)) return undefined;
    let weight = weights.get(codeSystem);
    if (weight === undefined) {
      const graph = inspectMetadata(codeSystem, true);
      if (!graph) {
        // A rejected admission never caches a verdict. Even if nested data later changes,
        // ordinary validation stays live without repeatedly probing the same oversized graph.
        uncached.add(codeSystem);
        return undefined;
      }
      weight = graph.weight;
      weights.set(codeSystem, weight);
    }
    const known = this.entries.get(codeSystem);
    if (known) {
      this.entries.delete(codeSystem);
      this.entries.set(codeSystem, known);
      return known.value;
    }
    const value = create();
    while (this.entries.size >= MAX_ENTRIES || this.bytes + weight > MAX_CACHE_BYTES) {
      const oldest = this.entries.entries().next().value;
      if (!oldest) break;
      this.entries.delete(oldest[0]);
      this.bytes -= oldest[1].weight;
    }
    this.entries.set(codeSystem, { value, weight });
    this.bytes += weight;
    return value;
  }
}

function inspectMetadata(root: object, requireFrozen: boolean): { objects: object[]; weight: number } | undefined {
  const objects: object[] = [], seen = new Set<object>();
  const pending: Array<{ value: unknown; depth: number }> = [{ value: root, depth: 0 }];
  let weight = 0;
  while (pending.length) {
    const { value, depth } = pending.pop()!;
    if (typeof value === 'string') { weight += Buffer.byteLength(value); }
    else if (value !== null && typeof value === 'object') {
      if (types.isProxy(value) || seen.has(value) || depth > 128 || objects.length >= MAX_NODES
        || requireFrozen && !Object.isFrozen(value)) return undefined;
      const prototype: unknown = Object.getPrototypeOf(value);
      if (Array.isArray(value) ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) return undefined;
      seen.add(value); objects.push(value); weight += 128;
      for (const key of Reflect.ownKeys(value)) {
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (typeof key !== 'string' || !descriptor || !('value' in descriptor)
          || !descriptor.enumerable && !(Array.isArray(value) && key === 'length')) return undefined;
        weight += Buffer.byteLength(key) + 16;
        pending.push({ value: descriptor.value, depth: depth + 1 });
      }
    } else if (value !== null && value !== undefined && typeof value !== 'boolean'
      && (typeof value !== 'number' || !Number.isFinite(value))) return undefined;
    if (weight > MAX_DEFINITION_BYTES || pending.length > MAX_NODES) return undefined;
  }
  return { objects, weight };
}
