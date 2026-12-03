import { createHash } from 'node:crypto';
import { isProxy } from 'node:util/types';
import { numberSource } from '../input/number-source.js';

const MAX_INPUT_NODES = 32_768;
const MAX_INPUT_CHARACTERS = 2_097_152;

/** Fingerprint only bounded JSON inputs, including the source spelling of decimals. */
export function profileConformanceInputKey(inputs: readonly unknown[]): string | undefined {
  const tokens: (string | number | boolean | null | undefined)[] = [];
  const active = new WeakSet<object>();
  const seen = new WeakMap<object, number>();
  let nextId = 0;
  let nodes = 0;
  let characters = 0;
  const append = (value: string | number | boolean | null | undefined) => {
    tokens.push(value);
    characters += typeof value === 'string' ? value.length : 1;
    return characters <= MAX_INPUT_CHARACTERS;
  };
  const visit = (value: unknown, depth: number, owner?: object, key?: string): boolean => {
    if (++nodes > MAX_INPUT_NODES || depth > 40) return false;
    if (typeof value === 'number') {
      const lexical = owner && key !== undefined ? numberSource(owner, key, value) : undefined;
      return Number.isFinite(value) && append('number')
        && append(Object.is(value, -0) ? '-0' : String(value)) && append(lexical ?? null);
    }
    if (value === null || value === undefined || typeof value === 'string' || typeof value === 'boolean') {
      return append(typeof value) && append(value);
    }
    if (typeof value !== 'object' || isProxy(value) || active.has(value)) return false;
    const seenId = seen.get(value);
    if (seenId !== undefined) return append('alias') && append(seenId);
    const array = Array.isArray(value);
    const prototype = Object.getPrototypeOf(value);
    if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) return false;
    const fields = Reflect.ownKeys(value);
    if (fields.length > MAX_INPUT_NODES || !append(array ? 'array' : prototype === null ? 'null-record' : 'record')) return false;
    active.add(value);
    seen.set(value, nextId++);
    for (const field of fields) {
      if (typeof field !== 'string') return false;
      const descriptor = Object.getOwnPropertyDescriptor(value, field);
      if (!descriptor || !Object.hasOwn(descriptor, 'value') || !append('field') || !append(field)
        || !append(descriptor.enumerable) || !visit(descriptor.value, depth + 1, value, field)) return false;
    }
    active.delete(value);
    return append('end');
  };
  try {
    if (!inputs.every(input => visit(input, 0))) return undefined;
    return createHash('sha256').update(JSON.stringify(tokens)).digest('hex');
  } catch {
    // Unsupported inputs still use the original validation path.
    return undefined;
  }
}
