import { describe, expect, it } from 'vitest';
import {
  hashDependencyEncoding,
  preparedMetadataKey,
  serializeDependency,
  serializedDependencyBytes,
} from './validation-dependency-encoding.js';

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
});
