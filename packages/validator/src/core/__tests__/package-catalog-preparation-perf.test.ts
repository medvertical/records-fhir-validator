import { describe, expect, it, vi } from 'vitest';
import {
  preparedPackageCatalog,
  withPackageCatalogPreparation,
} from '../package-catalog-preparation.js';

const MAX_ENTRY_BYTES = 2 * 1024 * 1024;

function referenceEncodedBytes(value: unknown): number | undefined {
  try {
    const raw = JSON.stringify(value, (_key, item: unknown) => item instanceof Map ? [...item] : item);
    return raw === undefined ? undefined : Buffer.byteLength(raw);
  } catch {
    return undefined;
  }
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

describe('package-catalog-preparation byte-counting and zero-stringify fast path', () => {
  it('never calls JSON.stringify when options.fingerprint is provided', async () => {
    const stringifySpy = vi.spyOn(JSON, 'stringify');
    try {
      const frozenProfile = deepFreeze({
        resourceType: 'StructureDefinition',
        url: 'https://example.org/fhir/StructureDefinition/PerfTest',
        snapshot: {
          element: Array.from({ length: 100 }, (_, i) => ({
            id: `Observation.el${i}`,
            path: `Observation.el${i}`,
            short: `Element ${i} with äöü and "quotes"`,
            min: 0,
            max: '1',
          })),
        },
      });
      const entry = { status: 'read' as const, sha256: 'abc123', profile: frozenProfile };
      const mapEntry = new Map<string, unknown>([['a', [1, 2, 'ä']], ['b', { nested: true }]]);
      const readProfile = vi.fn(async () => entry);
      const readMap = vi.fn(async () => mapEntry);

      await withPackageCatalogPreparation(async () => {
        const first = await preparedPackageCatalog('profile:perf', readProfile, {
          fingerprint: v => v.sha256,
          verifyFingerprint: async () => entry.sha256,
        });
        const second = await preparedPackageCatalog('profile:perf', readProfile, {
          fingerprint: v => v.sha256,
          verifyFingerprint: async () => entry.sha256,
        });
        expect(first).toBe(entry);
        expect(second).toBe(entry);

        await preparedPackageCatalog('map:perf', readMap, {
          fingerprint: () => 'map-fp',
          verifyFingerprint: async () => 'map-fp',
        });
        await preparedPackageCatalog('map:perf', readMap, {
          fingerprint: () => 'map-fp',
          verifyFingerprint: async () => 'map-fp',
        });
      });

      expect(readProfile).toHaveBeenCalledTimes(1);
      expect(readMap).toHaveBeenCalledTimes(1);
      expect(stringifySpy).not.toHaveBeenCalled();
    } finally {
      stringifySpy.mockRestore();
    }
  });

  it('enforces exact single-byte MAX_ENTRY_BYTES parity across unicode, escapes, Maps, toJSON, omitted values, and boxed primitives', async () => {
    const selfReturningToJson = { a: 1, toJSON() { return this; } };
    const mapToJson = { toJSON: () => new Map([['m', 'ä']]) };
    const keyAwareToJson = { toJSON(k: string) { return `key:${k}`; } };
    const complexPayload = {
      ascii: 'hello',
      escapes: 'quote"slash\\bs\bff\fnl\ncr\rtab\tvt\x0bnul\x00del\x7f',
      utf8: 'äöüß漢字😀🚀𝄞𠀀',
      loneSurrogates: '\ud800\udbff\udc00\udfff\ud83d\ud83d\ude00',
      nums: [0, -0, 1, -42, 999_999_999, 1_000_000_000, 3.14159, 1e22, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY],
      bools: [true, false, null],
      omittedObj: { a: undefined, b: () => 1, c: Symbol('s'), keep: 1 },
      omittedArr: [undefined, () => 1, Symbol('s')],
      emptyMap: new Map(),
      filledMap: new Map<unknown, unknown>([
        ['k1', 'v1'],
        [undefined, () => 1],
        ['nested', new Map([['inner', 'ä']])],
      ]),
      date: new Date('2026-01-01T00:00:00.000Z'),
      selfToJson: selfReturningToJson,
      mapToJson,
      keyAware: keyAwareToJson,
      keyAwareArr: [keyAwareToJson],
      omittedToJson: { toJSON: () => undefined },
      boxedNum: new Number(42),
      boxedStr: new String('ä"\\'),
      boxedBool: new Boolean(false),
    };

    const key = 'edge-key-äöü';
    const keyBytes = Buffer.byteLength(key);
    const basePayload = { pad: '', payload: complexPayload };
    const baseBytes = referenceEncodedBytes(basePayload)!;
    const exactPadLen = MAX_ENTRY_BYTES - keyBytes - baseBytes;
    expect(exactPadLen).toBeGreaterThan(0);

    const exactFit = { pad: 'x'.repeat(exactPadLen), payload: complexPayload };
    expect(referenceEncodedBytes(exactFit)! + keyBytes).toBe(MAX_ENTRY_BYTES);

    const oneByteOver = { pad: 'x'.repeat(exactPadLen + 1), payload: complexPayload };
    expect(referenceEncodedBytes(oneByteOver)! + keyBytes).toBe(MAX_ENTRY_BYTES + 1);

    // Exact MAX_ENTRY_BYTES MUST be admitted and cached (read called once).
    const readExact = vi.fn(async () => exactFit);
    await withPackageCatalogPreparation(async () => {
      await preparedPackageCatalog(key, readExact, {
        fingerprint: () => 'fp-exact',
        verifyFingerprint: async () => 'fp-exact',
      });
      await preparedPackageCatalog(key, readExact, {
        fingerprint: () => 'fp-exact',
        verifyFingerprint: async () => 'fp-exact',
      });
    });
    expect(readExact).toHaveBeenCalledTimes(1);

    // MAX_ENTRY_BYTES + 1 MUST NOT be cached (read called twice).
    const readOver = vi.fn(async () => oneByteOver);
    await withPackageCatalogPreparation(async () => {
      await preparedPackageCatalog(key, readOver, {
        fingerprint: () => 'fp-over',
        verifyFingerprint: async () => 'fp-over',
      });
      await preparedPackageCatalog(key, readOver, {
        fingerprint: () => 'fp-over',
        verifyFingerprint: async () => 'fp-over',
      });
    });
    expect(readOver).toHaveBeenCalledTimes(2);
  });

  it('rejects caching circular structures, BigInts, throwing getters/toJSON, and omitted roots when fingerprinted', async () => {
    const cyclicObj: Record<string, unknown> = {};
    cyclicObj.self = cyclicObj;

    const cyclicArr: unknown[] = [];
    cyclicArr.push(cyclicArr);

    const cyclicMap = new Map<unknown, unknown>();
    cyclicMap.set('self', cyclicMap);

    const throwingGetter = {
      get boom() {
        throw new Error('getter failed');
      },
    };
    const throwingToJson = {
      toJSON() {
        throw new Error('toJSON failed');
      },
    };

    const uncacheableCases: unknown[] = [
      cyclicObj,
      cyclicArr,
      cyclicMap,
      123n,
      { big: 123n },
      Object(123n),
      new Map<unknown, unknown>([[123n, 'x']]),
      () => 'fn',
      Symbol('sym'),
      { toJSON: () => undefined },
      throwingGetter,
      throwingToJson,
    ];

    for (let i = 0; i < uncacheableCases.length; i++) {
      const sample = uncacheableCases[i];
      const read = vi.fn(async () => sample);
      await withPackageCatalogPreparation(async () => {
        const a = await preparedPackageCatalog(`bad:${i}`, read, {
          admit: () => true,
          fingerprint: () => `fp-${i}`,
          verifyFingerprint: async () => `fp-${i}`,
        });
        const b = await preparedPackageCatalog(`bad:${i}`, read, {
          admit: () => true,
          fingerprint: () => `fp-${i}`,
          verifyFingerprint: async () => `fp-${i}`,
        });
        expect(a).toBe(sample);
        expect(b).toBe(sample);
      });
      // Because sample is unserializable, it is never stored in preparation.entries.
      expect(read).toHaveBeenCalledTimes(2);
    }
  });

  it('enforces the 32 MiB total MAX_BYTES budget across fingerprinted entries', async () => {
    const chunkPayload = { data: 'a'.repeat(2_000_000) }; // ~2,000,011 bytes (~1.91 MiB each; 16 fit in 32 MiB, 17th exceeds 32 MiB)
    const reads: Array<ReturnType<typeof vi.fn>> = [];
    await withPackageCatalogPreparation(async () => {
      for (let i = 0; i < 17; i++) {
        const read = vi.fn(async () => chunkPayload);
        reads.push(read);
        await preparedPackageCatalog(`chunk:${i}`, read, {
          fingerprint: () => `fp-${i}`,
          verifyFingerprint: async () => `fp-${i}`,
        });
        await preparedPackageCatalog(`chunk:${i}`, read, {
          fingerprint: () => `fp-${i}`,
          verifyFingerprint: async () => `fp-${i}`,
        });
      }
    });
    for (let i = 0; i < 16; i++) expect(reads[i]).toHaveBeenCalledTimes(1);
    expect(reads[16]).toHaveBeenCalledTimes(2);
  });

  it('never stale-caches mutable children, Proxies, getters, or Maps inside frozen wrappers', async () => {
    const key = 'mutable-in-frozen';
    const mutableChild = { pad: 'a' };
    const shallowFrozen = Object.freeze({ child: mutableChild });

    // First run fits comfortably -> cached (read called once).
    const readSmall = vi.fn(async () => shallowFrozen);
    await withPackageCatalogPreparation(async () => {
      await preparedPackageCatalog(key, readSmall, {
        fingerprint: () => 'fp-1',
        verifyFingerprint: async () => 'fp-1',
      });
      await preparedPackageCatalog(key, readSmall, {
        fingerprint: () => 'fp-1',
        verifyFingerprint: async () => 'fp-1',
      });
    });
    expect(readSmall).toHaveBeenCalledTimes(1);

    // Mutate child to exceed MAX_ENTRY_BYTES -> must NOT be cached in next preparation.
    mutableChild.pad = 'x'.repeat(MAX_ENTRY_BYTES);
    const readLarge = vi.fn(async () => shallowFrozen);
    await withPackageCatalogPreparation(async () => {
      await preparedPackageCatalog(key, readLarge, {
        fingerprint: () => 'fp-2',
        verifyFingerprint: async () => 'fp-2',
      });
      await preparedPackageCatalog(key, readLarge, {
        fingerprint: () => 'fp-2',
        verifyFingerprint: async () => 'fp-2',
      });
    });
    expect(readLarge).toHaveBeenCalledTimes(2);

    // Frozen Proxy whose trap grows past MAX_ENTRY_BYTES must also reflect new size.
    let proxyStr = 'small';
    const proxy = new Proxy(Object.freeze({ get data() { return undefined; } }), {
      get(_target, prop) {
        return prop === 'data' ? proxyStr : undefined;
      },
    });
    expect(Object.isFrozen(proxy)).toBe(true);
    const readProxy1 = vi.fn(async () => proxy);
    await withPackageCatalogPreparation(async () => {
      await preparedPackageCatalog('proxy-key', readProxy1, {
        fingerprint: () => 'p-1',
        verifyFingerprint: async () => 'p-1',
      });
      await preparedPackageCatalog('proxy-key', readProxy1, {
        fingerprint: () => 'p-1',
        verifyFingerprint: async () => 'p-1',
      });
    });
    expect(readProxy1).toHaveBeenCalledTimes(1);

    proxyStr = 'y'.repeat(MAX_ENTRY_BYTES);
    const readProxy2 = vi.fn(async () => proxy);
    await withPackageCatalogPreparation(async () => {
      await preparedPackageCatalog('proxy-key', readProxy2, {
        fingerprint: () => 'p-2',
        verifyFingerprint: async () => 'p-2',
      });
      await preparedPackageCatalog('proxy-key', readProxy2, {
        fingerprint: () => 'p-2',
        verifyFingerprint: async () => 'p-2',
      });
    });
    expect(readProxy2).toHaveBeenCalledTimes(2);
  });
});
