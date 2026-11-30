import { AsyncLocalStorage } from 'node:async_hooks';
import { hashDependencyEncoding, serializeDependency } from './validation-dependency-encoding.js';

type Kind = 'profile' | 'terminology';

/** Hash consumed definitions, excluding the cache-dependent reads that materialized them. */
export function createDependencyComparison() {
  const activeKinds = new AsyncLocalStorage<ReadonlySet<Kind>>();
  const contents = new Map<Kind, Set<string>>([['profile', new Set()], ['terminology', new Set()]]);
  function record(kind: Kind, value: unknown) {
    if (value && typeof value === 'object' && 'codeSystem' in value && 'blocked' in value && value.blocked === false) value = value.codeSystem;
    contents.get(kind)!.add(hashDependencyEncoding(serializeDependency(value) ?? 'null'));
  }
  return {
    capture<T>(kind: Kind, resolve: () => T): T {
      const parents = activeKinds.getStore() ?? new Set<Kind>();
      if (parents.has(kind)) return resolve();
      const result = activeKinds.run(new Set([...parents, kind]), resolve);
      if (result instanceof Promise) return result.then(value => { record(kind, value); return value; }) as T;
      record(kind, result);
      return result;
    },
    evidence() {
      const entries = [...contents].flatMap(([kind, hashes]) => [...hashes].map(hash => `${kind}:${hash}`)).sort();
      return { hash: hashDependencyEncoding(JSON.stringify(entries)), profileCount: contents.get('profile')!.size,
        terminologyCount: contents.get('terminology')!.size };
    },
  };
}
