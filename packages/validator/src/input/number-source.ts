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

/**
 * Resolve the recorded raw numeric lexeme at a FHIRPath like
 * `Observation.component[5].valueQuantity.value` starting from `root`.
 * Falls back cleanly to `undefined` if the path or lexeme is absent.
 */
export function resolveNumberSourceAtPath(
  root: unknown,
  fhirPath: string,
  current: number,
): string | undefined {
  if (!root || typeof root !== 'object' || !fhirPath) return undefined;
  const rawSegments = fhirPath.trim().split('.').filter(Boolean);
  if (rawSegments.length === 0) return undefined;

  // Strip leading resourceType segment when it matches root.resourceType
  const rootType = Reflect.get(root, 'resourceType');
  const startIdx = typeof rootType === 'string' && rawSegments[0] === rootType ? 1 : 0;

  // Also support calling with a sub-object (e.g. an Extension) where only the
  // trailing key exists directly on `root`.
  const tryWalk = (segments: string[]): string | undefined => {
    const keys: string[] = [];
    for (const part of segments) {
      const clean = part.replace(/:[^[\].]+/g, '');
      const bracketMatch = /^([^[]+)((?:\[\d+\])+)$/.exec(clean);
      if (bracketMatch) {
        if (bracketMatch[1]) keys.push(bracketMatch[1]);
        const indices = bracketMatch[2].match(/\d+/g);
        if (indices) keys.push(...indices);
      } else {
        keys.push(clean);
      }
    }
    if (keys.length === 0) return undefined;
    let node: unknown = root;
    for (let i = 0; i < keys.length - 1; i++) {
      if (!node || typeof node !== 'object') return undefined;
      node = Reflect.get(node, keys[i]);
    }
    if (!node || typeof node !== 'object') return undefined;
    return numberSource(node, keys[keys.length - 1], current);
  };

  const direct = tryWalk(rawSegments.slice(startIdx));
  if (direct !== undefined) return direct;
  if (rawSegments.length > 1) {
    return tryWalk([rawSegments[rawSegments.length - 1]]);
  }
  return undefined;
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
