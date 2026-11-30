import { createHash } from 'node:crypto';

export function serializeDependency(value: unknown): string {
  return encodeValue(value, true, new Set()) as string;
}

export function serializedDependencyBytes(value: unknown): number {
  const encoded = encodeValue(value, false, new Set());
  // Key and set order do not affect the byte budget; implicit inventory captures have no evidence reader.
  return encoded === undefined ? 0 : Buffer.byteLength(encoded);
}

export function preparedMetadataKey(operation: string, arguments_: unknown): string {
  return typeof arguments_ === 'string'
    ? `dependency:${JSON.stringify([operation, arguments_])}`
    : `dependency:${serializeDependency([operation, arguments_])}`;
}

export function hashDependencyEncoding(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function encodeValue(value: unknown, canonical: boolean, seen: Set<object>): string | undefined {
  if (value === undefined || value === null) return 'null';
  const type = typeof value;
  if (type === 'string') return JSON.stringify(value);
  if (type === 'number') return Number.isFinite(value as number) ? String(value) : 'null';
  if (type === 'boolean') return (value as boolean) ? 'true' : 'false';
  if (type !== 'object') return undefined;

  const obj = value as object;
  const toJson = (obj as { toJSON?: unknown }).toJSON;
  if (typeof toJson === 'function') {
    return encodeValue((toJson as () => unknown).call(obj), canonical, seen);
  }
  if (seen.has(obj)) throw new TypeError('Converting circular structure to JSON');
  seen.add(obj);
  try {
    if (Array.isArray(obj)) {
      const parts = new Array<string>(obj.length);
      for (let i = 0; i < obj.length; i++) {
        parts[i] = encodeValue(obj[i], canonical, seen) ?? 'null';
      }
      return `[${parts.join(',')}]`;
    }
    if (obj instanceof Set) {
      const items = [...obj];
      if (canonical) items.sort();
      const parts = new Array<string>(items.length);
      for (let i = 0; i < items.length; i++) {
        parts[i] = encodeValue(items[i], canonical, seen) ?? 'null';
      }
      return `[${parts.join(',')}]`;
    }
    const record = obj as Record<string, unknown>;
    const keys = Object.keys(record);
    if (keys.length === 0) return '{}';
    if (canonical && keys.length > 1) {
      let sorted = true;
      for (let i = 1; i < keys.length; i++) {
        if (keys[i - 1].localeCompare(keys[i]) > 0) {
          sorted = false;
          break;
        }
      }
      if (!sorted) keys.sort((left, right) => left.localeCompare(right));
    }
    const pairs: string[] = [];
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      const encoded = encodeValue(record[key], canonical, seen);
      if (encoded !== undefined) pairs.push(`${JSON.stringify(key)}:${encoded}`);
    }
    return `{${pairs.join(',')}}`;
  } finally {
    seen.delete(obj);
  }
}
