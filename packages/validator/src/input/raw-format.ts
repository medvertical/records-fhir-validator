export type ResourceRawFormat = 'xml' | 'json';

const rawFormats = new WeakMap<object, ResourceRawFormat>();

/** Associate the original serialization format ('xml' | 'json') with a parsed resource and nested resources without mutating them. */
export function recordResourceRawFormat(resource: unknown, format: ResourceRawFormat): void {
  if (!resource || typeof resource !== 'object') return;
  rawFormats.set(resource, format);
  const visited = new WeakSet<object>([resource]);
  const stack: unknown[] = [resource];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || typeof current !== 'object') continue;
    if (Array.isArray(current)) {
      for (let i = current.length - 1; i >= 0; i--) {
        const item = current[i];
        if (item && typeof item === 'object' && !visited.has(item)) {
          visited.add(item);
          stack.push(item);
        }
      }
      continue;
    }
    const record = current as Record<string, unknown>;
    if (typeof record.resourceType === 'string') {
      rawFormats.set(record, format);
    }
    for (const value of Object.values(record)) {
      if (value && typeof value === 'object' && !visited.has(value)) {
        visited.add(value);
        stack.push(value);
      }
    }
  }
}

export function getResourceRawFormat(resource: unknown): ResourceRawFormat | undefined {
  if (!resource || typeof resource !== 'object') return undefined;
  return rawFormats.get(resource);
}

export function extractResourceRawFormat(resource: unknown): ResourceRawFormat | undefined {
  return getResourceRawFormat(resource);
}

export function applyResourceRawFormat<T>(resource: T, format: ResourceRawFormat | undefined): T {
  if (format) recordResourceRawFormat(resource, format);
  return resource;
}

export function copyResourceRawFormat<T>(source: unknown, target: T): T {
  const format = getResourceRawFormat(source);
  if (format) recordResourceRawFormat(target, format);
  return target;
}
