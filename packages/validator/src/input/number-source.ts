interface NumberSource {
  lexical: string;
  numeric: number;
}

// Object identity and property/index keep equal numbers with different source
// precision separate. Weak keys neither serialize nor retain clinical inputs.
const sources = new WeakMap<object, Map<string, NumberSource>>();

export function recordNumberSource(owner: object, key: string, lexical: string, numeric: number): void {
  if (!Number.isFinite(numeric) || !Object.is(Number(lexical), numeric)) return;
  let fields = sources.get(owner);
  if (!fields) { fields = new Map(); sources.set(owner, fields); }
  fields.set(key, { lexical, numeric });
}

export function numberSource(owner: object, key: string, current: number): string | undefined {
  const source = sources.get(owner)?.get(key);
  return source && Object.is(source.numeric, current) ? source.lexical : undefined;
}

export type SerializedNumberSource = readonly [path: readonly string[], lexical: string];

/** Extract lexical number sources into a structured-clone-safe list for worker/IPC transport. */
export function extractNumberSources(root: unknown): SerializedNumberSource[] {
  if (!root || typeof root !== 'object') return [];
  const extracted: SerializedNumberSource[] = [];
  const pending: Array<[object, readonly string[]]> = [[root, []]];
  const seen = new WeakSet<object>();
  while (pending.length) {
    const [node, segments] = pending.pop()!;
    if (seen.has(node)) continue;
    seen.add(node);
    const fields = sources.get(node);
    for (const [key, value] of Object.entries(node)) {
      if (key === '__path__') continue;
      if (typeof value === 'number') {
        const entry = fields?.get(key);
        if (entry && Object.is(entry.numeric, value)) {
          extracted.push([[...segments, key], entry.lexical]);
        }
      } else if (value && typeof value === 'object') {
        pending.push([value, [...segments, key]]);
      }
    }
  }
  return extracted;
}

/** Restore lexical number sources onto a structured-cloned or JSON-parsed resource tree. */
export function applyNumberSources<T>(root: T, entries: readonly SerializedNumberSource[] | undefined): T {
  if (!entries?.length || !root || typeof root !== 'object') return root;
  for (const [segments, lexical] of entries) {
    if (segments.length === 0) continue;
    let current: unknown = root;
    for (let i = 0; i < segments.length - 1; i++) {
      if (!current || typeof current !== 'object') { current = undefined; break; }
      current = Reflect.get(current, segments[i]);
    }
    if (!current || typeof current !== 'object') continue;
    const leafKey = segments[segments.length - 1];
    const value: unknown = Reflect.get(current, leafKey);
    if (typeof value === 'number') {
      recordNumberSource(current, leafKey, lexical, value);
    }
  }
  return root;
}

/** Preserve source context across the engine's own datatype/resource projections. */
export function copyNumberSources<T>(source: unknown, target: T): T {
  const pending: Array<[unknown, unknown]> = [[source, target]];
  const seen = new WeakSet<object>();
  while (pending.length) {
    const [from, to] = pending.pop()!;
    if (!from || !to || typeof from !== 'object' || typeof to !== 'object' || from === to || seen.has(to)) continue;
    seen.add(to);
    for (const [key, value] of Object.entries(from)) {
      if (key === '__path__' || !Object.hasOwn(to, key)) continue;
      const copied: unknown = Reflect.get(to, key);
      if (typeof value === 'number' && typeof copied === 'number' && Object.is(value, copied)) {
        const lexical = numberSource(from, key, value);
        if (lexical !== undefined) recordNumberSource(to, key, lexical, copied);
      } else if (value && copied && typeof value === 'object' && typeof copied === 'object') pending.push([value, copied]);
    }
  }
  return target;
}
