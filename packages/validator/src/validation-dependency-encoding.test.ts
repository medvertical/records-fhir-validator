import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  hashDependencyEncoding,
  preparedMetadataKey,
  serializeDependency,
  serializedDependencyBytes,
} from './validation-dependency-encoding.js';

function referenceEncodeValue(value: unknown, canonical: boolean, seen = new Set<object>()): string | undefined {
  if (value === undefined || value === null) return 'null';
  const type = typeof value;
  if (type === 'string') return JSON.stringify(value);
  if (type === 'number') return Number.isFinite(value as number) ? String(value) : 'null';
  if (type === 'boolean') return (value as boolean) ? 'true' : 'false';
  if (type !== 'object') return undefined;

  const obj = value as object;
  const toJson = (obj as { toJSON?: unknown }).toJSON;
  if (typeof toJson === 'function') {
    return referenceEncodeValue((toJson as () => unknown).call(obj), canonical, seen);
  }
  if (seen.has(obj)) throw new TypeError('Converting circular structure to JSON');
  seen.add(obj);
  try {
    if (Array.isArray(obj)) {
      return `[${obj.map(item => referenceEncodeValue(item, canonical, seen) ?? 'null').join(',')}]`;
    }
    if (obj instanceof Set) {
      const items = [...obj];
      if (canonical) items.sort();
      return `[${items.map(item => referenceEncodeValue(item, canonical, seen) ?? 'null').join(',')}]`;
    }
    const record = obj as Record<string, unknown>;
    const keys = Object.keys(record);
    if (canonical && keys.length > 1) keys.sort((left, right) => left.localeCompare(right));
    const pairs: string[] = [];
    for (const key of keys) {
      const encoded = referenceEncodeValue(record[key], canonical, seen);
      if (encoded !== undefined) pairs.push(`${JSON.stringify(key)}:${encoded}`);
    }
    return `{${pairs.join(',')}}`;
  } finally {
    seen.delete(obj);
  }
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

describe('validation-dependency-encoding', () => {
  it('canonicalizes object keys, Sets, undefined values, and toJSON objects deterministically', () => {
    const first = serializeDependency({
      z: 1,
      a: undefined,
      nested: { b: true, a: 'x' },
      tags: new Set(['beta', 'alpha']),
      at: new Date('2026-01-01T00:00:00.000Z'),
    });
    const second = serializeDependency({
      nested: { a: 'x', b: true },
      tags: new Set(['alpha', 'beta']),
      at: '2026-01-01T00:00:00.000Z',
      a: undefined,
      z: 1,
    });

    expect(first).toBe(second);
    expect(first).toBe('{"a":null,"at":"2026-01-01T00:00:00.000Z","nested":{"a":"x","b":true},"tags":["alpha","beta"],"z":1}');
  });

  it('omits function/symbol object properties and throws on circular structures', () => {
    expect(serializeDependency({ keep: 1, skipFn: () => 2, list: [undefined, () => 3] }))
      .toBe('{"keep":1,"list":[null,null]}');

    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => serializeDependency(cyclic)).toThrow(TypeError);
  });

  it('computes UTF-8 byte lengths and fast-paths string-argument metadata keys', () => {
    const value = { label: 'äöü', items: new Set(['a', 'b']), missing: undefined };
    expect(serializedDependencyBytes(value)).toBe(Buffer.byteLength('{"label":"äöü","items":["a","b"],"missing":null}'));
    expect(preparedMetadataKey('profile-reference-package-index', '/tmp/pkg'))
      .toBe('dependency:["profile-reference-package-index","/tmp/pkg"]');
    expect(hashDependencyEncoding('abc')).toHaveLength(64);
  });

  it('matches Buffer.byteLength(JSON.stringify) for every BMP code unit and surrogate combination', () => {
    for (let code = 0; code <= 0xffff; code++) {
      const ch = String.fromCharCode(code);
      const expected = Buffer.byteLength(JSON.stringify(ch));
      expect(serializedDependencyBytes(ch)).toBe(expected);
      expect(serializeDependency(ch)).toBe(JSON.stringify(ch));
    }

    const surrogateCases = [
      '😀',
      '🚀🌍',
      '𝄞',
      '𠀀',
      '\ud800',
      '\udbff',
      '\udc00',
      '\udfff',
      '\ud83d\ud83d\ude00',
      '\ude00\ud83d',
      'prefix\ud83d',
      '\ud83d\ude00\ud83d',
      'quote"slash\\bs\bff\fnl\ncr\rtab\tvt\x0bnul\x00del\x7f',
      'x'.repeat(200) + 'äöü😀\\"\n\u0001',
    ];
    for (const text of surrogateCases) {
      expect(serializeDependency(text)).toBe(referenceEncodeValue(text, true));
      expect(serializedDependencyBytes(text)).toBe(Buffer.byteLength(referenceEncodeValue(text, false)!));
      const keyed = { [text]: text };
      expect(serializeDependency(keyed)).toBe(referenceEncodeValue(keyed, true));
      expect(serializedDependencyBytes(keyed)).toBe(Buffer.byteLength(referenceEncodeValue(keyed, false)!));
    }
  });

  it('matches reference encoding and byte length across primitives, numbers, Maps, Sets, toJSON, and null-proto objects', () => {
    const mapWithProps = Object.assign(new Map([['k', 'v']]), { extra: 1 });
    const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, { z: 2, a: 1 });
    const cases: unknown[] = [
      undefined,
      null,
      true,
      false,
      0,
      -0,
      1,
      -1,
      9,
      10,
      99,
      100,
      999_999_999,
      -999_999_999,
      1_000_000_000,
      -1_000_000_000,
      Number.MAX_SAFE_INTEGER,
      Number.MIN_SAFE_INTEGER,
      3.1415926535,
      1e25,
      1e-12,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      [],
      {},
      new Set(),
      new Set([3, 1, 2, 'a', 'B', undefined, null, () => 1, 10n]),
      new Map([['a', 1]]),
      mapWithProps,
      nullProto,
      new Date('2026-06-01T12:00:00.000Z'),
      new Date('invalid'),
      { toJSON: () => ({ nested: new Set(['b', 'a']), skip: () => 1 }) },
      { toJSON: () => undefined },
      { a: undefined, b: () => 1, c: Symbol('x'), d: 42n, e: null },
      [undefined, () => 1, Symbol('x'), 42n, Number.NaN, Number.POSITIVE_INFINITY],
      { skipOnly: () => 1, skipSym: Symbol('only') },
      { wrapper: { toJSON: () => () => 1 }, kept: 'yes' },
    ];

    for (const sample of cases) {
      const refCanonical = referenceEncodeValue(sample, true);
      const refRaw = referenceEncodeValue(sample, false);
      expect(serializeDependency(sample)).toBe(refCanonical);
      expect(serializedDependencyBytes(sample)).toBe(refRaw === undefined ? 0 : Buffer.byteLength(refRaw));
    }

    // Top-level omitted types return 0 bytes and undefined canonical output.
    for (const omitted of [() => 1, Symbol('top'), 99n]) {
      expect(serializedDependencyBytes(omitted)).toBe(0);
      expect(serializeDependency(omitted)).toBeUndefined();
    }
    // Set containing a Symbol cannot be canonically sorted, but non-canonical byte counting encodes it as null.
    const setWithSymbol = new Set<unknown>([Symbol('s'), 'a']);
    expect(serializedDependencyBytes(setWithSymbol)).toBe(Buffer.byteLength(referenceEncodeValue(setWithSymbol, false)!));
  });

  it('preserves exact localeCompare key ordering including special keys, null bytes, and >64 keys', () => {
    const specialKeys: Record<string, number> = {
      Z: 1, z: 2, A: 3, a: 4, 'a_b': 5, 'a-b': 6, ä: 7, ö: 8, ü: 9,
      '__proto__': 10, constructor: 11, toString: 12, valueOf: 13,
      'k\0a': 14, 'k\0b': 15, k: 16,
    };
    expect(serializeDependency(specialKeys)).toBe(referenceEncodeValue(specialKeys, true));
    expect(serializedDependencyBytes(specialKeys)).toBe(Buffer.byteLength(referenceEncodeValue(specialKeys, false)!));

    // >64 keys bypasses keyOrderCache while keeping exact ordering.
    const wide: Record<string, number> = {};
    for (let i = 70; i >= 0; i--) wide[`key_${String(i).padStart(2, '0')}`] = i;
    expect(serializeDependency(wide)).toBe(referenceEncodeValue(wide, true));
    expect(serializedDependencyBytes(wide)).toBe(Buffer.byteLength(referenceEncodeValue(wide, false)!));

    // Shared non-circular DAG references succeed.
    const shared = { b: 'two', a: 'one' };
    const dag = { second: shared, first: [shared, shared] };
    expect(serializeDependency(dag)).toBe(referenceEncodeValue(dag, true));
    expect(serializedDependencyBytes(dag)).toBe(Buffer.byteLength(referenceEncodeValue(dag, false)!));
  });

  it('throws TypeError on circular objects, arrays, Sets, frozen cycles, and toJSON cycles', () => {
    const cyclicObj: Record<string, unknown> = {};
    cyclicObj.self = cyclicObj;

    const cyclicArr: unknown[] = [];
    cyclicArr.push(cyclicArr);

    const cyclicSet = new Set<unknown>();
    cyclicSet.add(cyclicSet);

    const cyclicFrozen: Record<string, unknown> = {};
    cyclicFrozen.self = cyclicFrozen;
    Object.freeze(cyclicFrozen);

    const cyclicToJson: Record<string, unknown> = {};
    cyclicToJson.child = { toJSON: () => cyclicToJson };

    for (const cyclic of [cyclicObj, cyclicArr, cyclicSet, cyclicFrozen, cyclicToJson]) {
      expect(() => serializeDependency(cyclic)).toThrow(TypeError);
      expect(() => serializedDependencyBytes(cyclic)).toThrow(TypeError);
    }
  });

  it('safely memoizes deeply frozen plain trees without caching mutable, getter, Proxy, Set, Date, or toJSON subtrees', () => {
    const frozen = deepFreeze({
      z: 'last',
      a: [{ b: 2, a: 'äöü' }, null, true, undefined],
      empty: {},
      emptyArr: [],
    });
    const expectedStr = referenceEncodeValue(frozen, true)!;
    const expectedBytes = Buffer.byteLength(expectedStr);
    // Repeated calls in both orders hit WeakMap caches cleanly.
    expect(serializedDependencyBytes(frozen)).toBe(expectedBytes);
    expect(serializedDependencyBytes(frozen)).toBe(expectedBytes);
    expect(serializeDependency(frozen)).toBe(expectedStr);
    expect(serializeDependency(frozen)).toBe(expectedStr);
    expect(serializedDependencyBytes(frozen)).toBe(expectedBytes);

    // Shallowly frozen parent with mutable child MUST reflect mutations.
    const mutableChild = { count: 1 };
    const shallowFrozen = Object.freeze({ child: mutableChild });
    expect(serializeDependency(shallowFrozen)).toBe('{"child":{"count":1}}');
    expect(serializedDependencyBytes(shallowFrozen)).toBe(21);
    mutableChild.count = 12345;
    expect(serializeDependency(shallowFrozen)).toBe('{"child":{"count":12345}}');
    expect(serializedDependencyBytes(shallowFrozen)).toBe(25);

    // Frozen parent containing a mutable Set MUST reflect mutations.
    const mutableSet = new Set(['a']);
    const withSet = Object.freeze({ tags: mutableSet });
    expect(serializeDependency(withSet)).toBe('{"tags":["a"]}');
    expect(serializedDependencyBytes(withSet)).toBe(14);
    mutableSet.add('beta');
    expect(serializeDependency(withSet)).toBe('{"tags":["a","beta"]}');
    expect(serializedDependencyBytes(withSet)).toBe(21);

    // Frozen parent containing a mutable Date MUST reflect setTime mutations.
    const mutableDate = new Date('2026-01-01T00:00:00.000Z');
    const withDate = Object.freeze({ at: mutableDate });
    expect(serializeDependency(withDate)).toBe('{"at":"2026-01-01T00:00:00.000Z"}');
    mutableDate.setTime(0);
    expect(serializeDependency(withDate)).toBe('{"at":"1970-01-01T00:00:00.000Z"}');

    // Frozen object with stateful getter MUST NOT be cached.
    let getterValue = 'one';
    const withGetter = Object.freeze({
      get dynamic() {
        return getterValue;
      },
    });
    expect(serializeDependency(withGetter)).toBe('{"dynamic":"one"}');
    expect(serializedDependencyBytes(withGetter)).toBe(17);
    getterValue = 'longer-value';
    expect(serializeDependency(withGetter)).toBe('{"dynamic":"longer-value"}');
    expect(serializedDependencyBytes(withGetter)).toBe(26);

    // Frozen array with stateful getter index MUST NOT be cached.
    let elemValue = 1;
    const getterArr: unknown[] = [];
    Object.defineProperty(getterArr, 0, { enumerable: true, get: () => elemValue });
    Object.freeze(getterArr);
    expect(serializeDependency(getterArr)).toBe('[1]');
    expect(serializedDependencyBytes(getterArr)).toBe(3);
    elemValue = 9999;
    expect(serializeDependency(getterArr)).toBe('[9999]');
    expect(serializedDependencyBytes(getterArr)).toBe(6);

    // Frozen Proxy MUST NOT be cached (use accessor on frozen target to satisfy JS Proxy invariants).
    let proxyVal = 'v1';
    const proxy = new Proxy(Object.freeze({ get k() { return undefined; } }), {
      get(_target, prop) {
        return prop === 'k' ? proxyVal : undefined;
      },
    });
    expect(Object.isFrozen(proxy)).toBe(true);
    expect(serializeDependency(proxy)).toBe('{"k":"v1"}');
    expect(serializedDependencyBytes(proxy)).toBe(10);
    proxyVal = 'v2-longer';
    expect(serializeDependency(proxy)).toBe('{"k":"v2-longer"}');
    expect(serializedDependencyBytes(proxy)).toBe(17);

    // Monkey-patched Object.prototype.toJSON MUST bypass frozen cache.
    const protoTarget = Object.prototype as { toJSON?: () => unknown };
    try {
      protoTarget.toJSON = () => 'patched';
      expect(serializeDependency(frozen)).toBe('"patched"');
      expect(serializedDependencyBytes(frozen)).toBe(9);
    } finally {
      delete protoTarget.toJSON;
    }
    expect(serializeDependency(frozen)).toBe(expectedStr);
  });

  it('hashes short and long strings deterministically across hash cache eviction', () => {
    for (let i = 0; i < 600; i++) {
      const input = `lookup-key-${i}`;
      const expected = createHash('sha256').update(input).digest('hex');
      expect(hashDependencyEncoding(input)).toBe(expected);
    }
    const longInput = 'x'.repeat(1024);
    expect(hashDependencyEncoding(longInput)).toBe(createHash('sha256').update(longInput).digest('hex'));
  });
});
