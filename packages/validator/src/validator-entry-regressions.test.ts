import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StructureDefinitionLoader } from './core/structure-definition-loader';
import type { StructureDefinition } from './core/structure-definition-types';
import { lookupProfilePackageProvenance, recordProfilePackageProvenance } from './package/canonical-pin-context';
import { getProfileSource, setProfileSource } from './persistence/profile-source';
import { collectQuestionnaireAnswerValueSets, prewarmQuestionnaireAnswerValueSets } from './questionnaire-valueset-prewarm';
import { hashDependencyEncoding, preparedMetadataKey, serializedDependencyBytes, serializeDependency } from './validation-dependency-encoding.js';
import { capturedValidationDependencyBasis, captureValidationDependency, captureValidationDependencyCacheHit, createValidationDependencySnapshot, ImmutableProfileMetadataScope, markValidationDependencyUnattested, withBatchProfileMetadataCache, withProfileReferenceBatchSnapshot, withProfileReferenceInventorySnapshot } from './validation-dependency-snapshot.js';
import { ValidatorRuntimeRegistry } from './validator-singleton';
import { ComplexTypeDefinitionResolver } from './validators/complex-type-validator';
import { ValueSetCache } from './validators/valueset-cache';
import { ValueSetPackageLoader } from './validators/valueset-package-loader';

describe("immutable-profile-metadata", () => {
  describe('metadata reuse for an admitted immutable profile basis', () => {
    it('reuses package metadata across batches while returning independent values', async () => {
      const generation = new ImmutableProfileMetadataScope(), owner = {};
      const read = vi.fn(async () => ({ status: 'read', files: [{ filename: 'profile.json' }] }));
      const batch = () => generation.run(owner, () => withBatchProfileMetadataCache(() => withProfileReferenceInventorySnapshot(() =>
        captureValidationDependency('profile', 'profile-reference-package-index', '/synthetic/package', read, owner))));
      const first = await batch();
      first.files[0].filename = 'caller-mutation';
      expect((await batch()).files[0].filename).toBe('profile.json');
      expect(read).toHaveBeenCalledTimes(1);
    });

    it('keeps dynamic batches fresh without an immutable generation', async () => {
      let revision = 0;
      const read = vi.fn(async () => ({ generation: ++revision }));
      const batch = () => withBatchProfileMetadataCache(() => captureValidationDependency(
        'profile', 'profile-reference-package-index', '/synthetic/package', read));
      await batch(); await batch();
      expect(read).toHaveBeenCalledTimes(2);
    });

    it('refreshes metadata after an owner/settings/tenant generation change or explicit clear', async () => {
      const generation = new ImmutableProfileMetadataScope(), first = {}, second = {};
      const read = vi.fn(async () => ({ files: [] }));
      const batch = (owner: object) => generation.run(owner, () => captureValidationDependency(
        'profile', 'profile-reference-fallback-inventory', '/synthetic/package', read, owner));
      await batch(first); await batch(first); await batch(second);
      generation.clear(); await batch(second);
      expect(read).toHaveBeenCalledTimes(3);
    });

    it('does not reuse selected definition bytes or conformance decisions between resource captures', async () => {
      const generation = new ImmutableProfileMetadataScope(), owner = {};
      let revision = 0;
      const read = vi.fn(async () => ({ revision: ++revision }));
      const batch = () => generation.run(owner, () => withProfileReferenceInventorySnapshot(() => captureValidationDependency(
        'profile', 'profile-reference-fallback-definition', '/synthetic/profile', read, owner)));
      expect((await batch()).revision).toBe(1);
      expect((await batch()).revision).toBe(2);
      expect(read).toHaveBeenCalledTimes(2);
    });

    it('retries unavailable inventories instead of preserving a transient failure across batches', async () => {
      const generation = new ImmutableProfileMetadataScope(), owner = {};
      const read = vi.fn().mockResolvedValueOnce({ status: 'unavailable', cause: 'resource-unreadable' })
        .mockResolvedValue({ status: 'read', profiles: [] });
      const batch = () => generation.run(owner, () => captureValidationDependency(
        'profile', 'profile-reference-fallback-inventory', '/synthetic/package', read, owner));
      expect(await batch()).toMatchObject({ status: 'unavailable' });
      expect(await batch()).toMatchObject({ status: 'read' });
      expect(await batch()).toMatchObject({ status: 'read' });
      expect(read).toHaveBeenCalledTimes(2);
    });

    it('discards a failed operation generation before a retry', async () => {
      const generation = new ImmutableProfileMetadataScope(), owner = {};
      const read = vi.fn(async () => ({ files: [] }));
      const lookup = () => captureValidationDependency('profile', 'profile-reference-package-index', '/synthetic/package', read, owner);
      await expect(generation.run(owner, async () => { await lookup(); throw new Error('admission failed'); }))
        .rejects.toThrow('admission failed');
      await generation.run(owner, lookup);
      expect(read).toHaveBeenCalledTimes(2);
    });

    it('keeps two concurrent immutable owners isolated', async () => {
      const generation = new ImmutableProfileMetadataScope();
      const reads = [vi.fn(async () => 'first'), vi.fn(async () => 'second')];
      const batch = (owner: object, index: number) => generation.run(owner, async () => {
        await Promise.resolve();
        return captureValidationDependency('profile', 'profile-reference-package-index', '/synthetic/package', reads[index], owner);
      });
      expect(await Promise.all([batch({}, 0), batch({}, 1)])).toEqual(['first', 'second']);
      expect(reads.map(read => read.mock.calls.length)).toEqual([1, 1]);
    });
  });
});

describe("questionnaire-valueset-prewarm", () => {
  describe('Questionnaire answer ValueSet prewarm', () => {
    it('collects nested URLs once and ignores malformed or cyclic items', () => {
      const nested: unknown[] = [
        null,
        42,
        {
          answerValueSet: 'https://example.test/ValueSet/nested',
        },
      ];
      const rootItems: unknown[] = [
        { answerValueSet: 'https://example.test/ValueSet/root' },
        { answerValueSet: 'https://example.test/ValueSet/root' },
        { item: nested },
      ];
      nested.push({ item: rootItems });

      expect(collectQuestionnaireAnswerValueSets({
        resourceType: 'Questionnaire',
        item: rootItems,
      })).toEqual([
        'https://example.test/ValueSet/root',
        'https://example.test/ValueSet/nested',
      ]);
    });

    it('uses an iterative walk for deeply nested Questionnaire items', () => {
      const root: Record<string, unknown> = {};
      let current = root;
      for (let index = 0; index < 5_000; index++) {
        const child: Record<string, unknown> = {};
        current.item = [child];
        current = child;
      }
      current.answerValueSet = 'https://example.test/ValueSet/deep';

      expect(collectQuestionnaireAnswerValueSets({ item: [root] })).toEqual([
        'https://example.test/ValueSet/deep',
      ]);
    });

    it('continues prewarming after one ValueSet loader failure', async () => {
      const hostile = {
        toString() {
          throw new Error('must not escape');
        },
      };
      const loadValueSet = vi.fn(async (url: string) => {
        if (url.endsWith('/first')) throw hostile;
        return { resourceType: 'ValueSet', url };
      });
      const questionnaire = {
        item: [
          { answerValueSet: 'https://example.test/ValueSet/first' },
          { answerValueSet: 'https://example.test/ValueSet/second' },
        ],
      };

      await expect(prewarmQuestionnaireAnswerValueSets(
        questionnaire,
        loadValueSet,
      )).resolves.toBeUndefined();
      expect(loadValueSet).toHaveBeenCalledTimes(2);
      expect(loadValueSet).toHaveBeenLastCalledWith(
        'https://example.test/ValueSet/second',
      );
    });
  });
});

describe("validation-dependency-comparison", () => {
  const definition = (min = 0): StructureDefinition => ({ resourceType: 'StructureDefinition',
    name: 'Identifier', status: 'active', kind: 'complex-type', abstract: false,
    url: 'http://hl7.org/fhir/StructureDefinition/Identifier', version: '4.0.1', type: 'Identifier',
    snapshot: { element: [{ id: 'Identifier.value', path: 'Identifier.value', min }] } });

  describe('consumed dependency fingerprints', () => {
    it('keeps cold materialization and warm direct reads comparable while retaining their distinct traces', async () => {
      const cold = createValidationDependencySnapshot(), warm = createValidationDependencySnapshot();
      await cold.run(() => captureValidationDependency('profile', 'loadProfileForValidation', 'Identifier', async () => {
        await captureValidationDependency('profile', 'load-profile', 'materialization-input', async () => ({ base: 'Element' }));
        return definition();
      }));
      await warm.run(() => captureValidationDependency('profile', 'loadProfileForValidation', 'Identifier', async () => definition()));
      expect(cold.evidence().hash).not.toEqual(warm.evidence().hash);
      expect(cold.comparisonEvidence()).toEqual(warm.comparisonEvidence());
      const changed = createValidationDependencySnapshot();
      await changed.run(() => captureValidationDependency('profile', 'loadProfileForValidation', 'Identifier', async () => definition(1)));
      expect(changed.comparisonEvidence().hash).not.toEqual(warm.comparisonEvidence().hash);
    });

    it('captures cached datatype definitions and effective constraints on every comparison', async () => {
      const loadProfile = vi.fn(async () => definition());
      const resolver = new ComplexTypeDefinitionResolver({ loadProfile } as unknown as StructureDefinitionLoader);
      const cold = createValidationDependencySnapshot(), warm = createValidationDependencySnapshot();
      const read = async () => {
        await resolver.loadTypeDefinition('Identifier');
        return resolver.buildEffectiveElements('Identifier', 'Patient.identifier');
      };
      const first = await cold.run(read), second = await warm.run(read);
      expect(first).toEqual(second);
      expect(loadProfile).toHaveBeenCalledOnce();
      expect(cold.comparisonEvidence()).toEqual(warm.comparisonEvidence());
      const changed = second?.get('Identifier.value');
      if (changed) changed.min = 99;
      expect((await resolver.buildEffectiveElements('Identifier', 'Patient.identifier'))?.get('Identifier.value')?.min).toBe(0);
    });

    it('normalizes a terminology lookup and a direct cache hit, and keeps incomplete evidence blocked', async () => {
      const resource = { resourceType: 'CodeSystem', url: 'https://example.invalid/system', concept: [{ code: 'one' }] };
      const cold = createValidationDependencySnapshot({ requireProfileLookup: false });
      const warm = createValidationDependencySnapshot({ requireProfileLookup: false });
      await cold.run(() => captureValidationDependency('terminology', 'loadCodeSystem', 'system', async () => ({ codeSystem: resource, blocked: false })));
      await warm.run(async () => captureValidationDependencyCacheHit('codesystem-file', 'system', () => resource));
      expect(cold.comparisonEvidence()).toEqual(warm.comparisonEvidence());
      warm.markUnattested('Remote dataset cannot be attested');
      expect(warm.comparisonEvidence()).toMatchObject({ status: 'unattested' });
    });
  });
});

describe("validation-dependency-encoding", () => {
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
});

describe("validation-dependency-snapshot", () => {
  afterEach(() => setProfileSource({}));
  const profile = (min: number) => ({ resourceType: 'StructureDefinition', url: 'https://example.org/Patient',
    type: 'Patient', snapshot: { element: [{ id: 'Patient.active', path: 'Patient.active', min }] } }) as StructureDefinition;

  describe('captured validation dependencies', () => {
    it('shares actual package metadata within one batch and observes a fresh value in the next batch', async () => {
      let generation = 1;
      const read = vi.fn(async () => ({ generation }));
      const lookup = () => captureValidationDependency('profile', 'profile-reference-package-index', 'package', read);
      const first = await withProfileReferenceBatchSnapshot(async () => {
        const before = await withProfileReferenceInventorySnapshot(lookup);
        generation = 2;
        const after = await withProfileReferenceInventorySnapshot(lookup);
        return [before, after];
      });
      expect(first).toEqual([{ generation: 1 }, { generation: 1 }]);
      expect(await withProfileReferenceBatchSnapshot(lookup)).toEqual({ generation: 2 });
      expect(read).toHaveBeenCalledTimes(2);
    });

    it('retries outside the batch capture when its entry budget is exhausted', async () => {
      let attempts = 0;
      const result = await withProfileReferenceBatchSnapshot(async () => {
        attempts++;
        if (attempts === 2) return 'ordinary-resolution';
        for (let index = 0; index <= 4096; index++) {
          try {
            await captureValidationDependency('profile', 'profile-reference-package-index', index, async () => index);
          } catch {
            return 'incomplete-batch-resolution';
          }
        }
        return 'unexpected';
      });
      expect(result).toBe('ordinary-resolution');
      expect(attempts).toBe(2);
    });

    it('returns uncaptured lookups after the limit for an informational comparison', async () => {
      const snapshot = createValidationDependencySnapshot({ retainResultsOnLimit: true });
      let revision = 1;
      const readProfile = (index: number) => captureValidationDependency('profile', 'profile-lookup', index,
        async () => ({ revision }));
      await snapshot.run(async () => {
        for (let index = 0; index < 4096; index++) await readProfile(index);
        expect(capturedValidationDependencyBasis()).toBeDefined();
        revision = 2;
        expect(await readProfile(4096)).toEqual({ revision: 2 });
        expect(capturedValidationDependencyBasis()).toBeUndefined();
        expect(await readProfile(0)).toEqual({ revision: 2 });
      });
      expect(snapshot.evidence()).toMatchObject({
        status: 'unattested', profileCount: 4096, reason: expect.stringContaining('entry limit'),
      });
    });

    it('shares identical profile bodies across captured lookups while preserving package provenance and caller isolation', async () => {
      const snapshot = createValidationDependencySnapshot({ retainResultsOnLimit: true });
      const first = { ...profile(1), description: 'Content '.repeat(128 * 1024) };
      const second = structuredClone(first);
      recordProfilePackageProvenance(first, 'example.alpha#1.0.0', '/packages/alpha');
      recordProfilePackageProvenance(second, 'example.beta#1.0.0', '/packages/beta');
      await snapshot.run(async () => {
        for (let index = 0; index < 72; index++) {
          const definition = await captureValidationDependency('profile', 'test', index,
            async () => index === 71 ? second : first);
          expect(lookupProfilePackageProvenance(definition)?.name).toBe(index === 71 ? 'example.beta' : 'example.alpha');
          expect(definition.snapshot!.element[0].min).toBe(1);
          definition.snapshot!.element[0].min = 2;
        }
      });
      expect(snapshot.evidence()).toMatchObject({ status: 'captured', profileCount: 72 });
    });

    it('does not replace an explicit evidence snapshot or share concurrent batches', async () => {
      const outer = createValidationDependencySnapshot();
      let reads = 0;
      const lookup = () => captureValidationDependency('profile', 'profile-reference-package-index', 'same',
        async () => ++reads);
      expect(await outer.run(() => withProfileReferenceBatchSnapshot(lookup))).toBe(1);
      expect(await outer.run(() => withProfileReferenceBatchSnapshot(lookup))).toBe(1);
      expect(outer.evidence()).toMatchObject({ status: 'captured', profileCount: 1 });
      expect(await Promise.all([withProfileReferenceBatchSnapshot(lookup), withProfileReferenceBatchSnapshot(lookup)]))
        .toEqual([2, 3]);
    });

    it('shares bounded package metadata while each resource captures its own definitions', async () => {
      let generation = 1;
      let definitionVersion = 1;
      const readMetadata = vi.fn(async () => ({ generation }));
      const readDefinition = vi.fn(async () => ({ definitionVersion }));
      const lookupMetadata = () => captureValidationDependency('profile', 'profile-reference-package-index', 'package', readMetadata);
      const lookupDefinition = () => captureValidationDependency('profile', 'load-referenced-profile', 'definition', readDefinition);
      await withBatchProfileMetadataCache(async () => {
        await withProfileReferenceInventorySnapshot(async () => {
          const first = await lookupMetadata();
          first.generation = 99;
          expect(await lookupMetadata()).toEqual({ generation: 1 });
          expect(await lookupDefinition()).toEqual({ definitionVersion: 1 });
        });
        generation = 2; definitionVersion = 2;
        await withProfileReferenceInventorySnapshot(async () => {
          expect(await lookupMetadata()).toEqual({ generation: 1 });
          expect(await lookupDefinition()).toEqual({ definitionVersion: 2 });
        });
      });
      expect(await withBatchProfileMetadataCache(lookupMetadata)).toEqual({ generation: 2 });
      expect(readMetadata).toHaveBeenCalledTimes(2);
      expect(readDefinition).toHaveBeenCalledTimes(2);
    });

    it('evicts package metadata rather than exhausting a batch snapshot budget', async () => {
      const read = vi.fn(async (key: number) => ({ key, padding: 'x'.repeat(1_500_000) }));
      await withBatchProfileMetadataCache(async () => {
        for (let key = 0; key < 12; key++) {
          await withProfileReferenceInventorySnapshot(() => captureValidationDependency('profile',
            'profile-reference-fallback-inventory', key, () => read(key)));
        }
        await withProfileReferenceInventorySnapshot(async () => {
          expect((await captureValidationDependency('profile', 'profile-reference-fallback-inventory', 0,
            () => read(0))).key).toBe(0);
        });
      });
      expect(read).toHaveBeenCalledTimes(13);
    });

    it('isolates concurrent batch metadata and leaves explicit evidence captures untouched', async () => {
      let reads = 0;
      const lookup = () => captureValidationDependency('profile', 'profile-reference-installed-manifests', 'store',
        async () => ({ sequence: ++reads }));
      const results = await Promise.all([
        withBatchProfileMetadataCache(() => withProfileReferenceInventorySnapshot(lookup)),
        withBatchProfileMetadataCache(() => withProfileReferenceInventorySnapshot(lookup)),
      ]);
      expect(results.map(result => result.sequence).sort()).toEqual([1, 2]);
      const explicit = createValidationDependencySnapshot();
      expect(await explicit.run(() => withBatchProfileMetadataCache(lookup))).toEqual({ sequence: 3 });
      expect(await explicit.run(() => withBatchProfileMetadataCache(lookup))).toEqual({ sequence: 3 });
      expect(explicit.evidence()).toMatchObject({ status: 'captured', profileCount: 1 });
    });

    it('isolates nested package metadata in the bounded inventory snapshot', async () => {
      const manifests = [{ ref: { name: 'example.ig', version: '1.0.0' }, canonical: null,
        fhirVersions: ['4.0.1'], dependencies: [{ name: 'example.base', version: '2.0.0' }],
        storeRank: 0, packageDirectory: '/packages/example.ig/package' }];
      const index = { status: 'read' as const, boundary: '/packages/example.ig/package',
        files: [{ resourceType: 'StructureDefinition', url: 'https://example.org/Profile', filename: 'Profile.json' }] };
      const expectedManifests = structuredClone(manifests);
      const expectedIndex = structuredClone(index);
      const readManifests = vi.fn(async () => manifests);
      const readIndex = vi.fn(async () => index);
      await withProfileReferenceInventorySnapshot(async () => {
        const first = await captureValidationDependency('profile', 'profile-reference-installed-manifests', 'store', readManifests);
        first[0].ref.name = 'mutated'; first[0].fhirVersions[0] = '5.0.0'; first[0].dependencies[0].version = '9.0.0';
        const firstIndex = await captureValidationDependency('profile', 'profile-reference-package-index', 'package', readIndex);
        firstIndex.files[0].url = 'https://example.org/Mutated';
        manifests[0].dependencies[0].version = '3.0.0';
        index.files[0].filename = 'Changed.json';
        const second = await captureValidationDependency('profile', 'profile-reference-installed-manifests', 'store', readManifests);
        const secondIndex = await captureValidationDependency('profile', 'profile-reference-package-index', 'package', readIndex);
        expect(second).toEqual(expectedManifests);
        expect(secondIndex).toEqual(expectedIndex);
      });
      expect(readManifests).toHaveBeenCalledTimes(1);
      expect(readIndex).toHaveBeenCalledTimes(1);
      expect(manifests[0].ref.name).toBe('example.ig');
      expect(index.files[0].url).toBe('https://example.org/Profile');
    });

    it('freezes host profiles, detached from source changes and consumer mutations', async () => {
      let current = profile(0);
      const resolveProfile = vi.fn(async () => current);
      setProfileSource({ resolveProfile });
      const snapshot = createValidationDependencySnapshot();
      const read = () => getProfileSource().resolveProfile!('https://example.org/Patient', undefined, undefined);
      const first = await snapshot.run(read);
      first!.snapshot!.element[0].min = 9;
      current = profile(1);
      expect((await snapshot.run(read))!.snapshot!.element[0].min).toBe(0);
      expect(resolveProfile).toHaveBeenCalledTimes(1);
      expect(snapshot.evidence()).toMatchObject({ status: 'captured', profileCount: 1 });
      const fresh = createValidationDependencySnapshot();
      expect((await fresh.run(read))!.snapshot!.element[0].min).toBe(1);
      expect(fresh.evidence().hash).not.toBe(snapshot.evidence().hash);
    });

    it('captures cached terminology definitions and expansions before they change', async () => {
      const cache = new ValueSetCache();
      cache.setExpandedCodes('v', new Set(['a']));
      cache.setCodeSystemFile('s', { resourceType: 'CodeSystem', url: 's', content: 'complete', concept: [{ code: 'a' }] });
      const loader = new ValueSetPackageLoader(cache);
      const snapshot = createValidationDependencySnapshot();
      await snapshot.run(async () => {
        expect((await loader.loadCodeSystem('s'))?.concept?.map(concept => concept.code)).toEqual(['a']);
        cache.getExpandedCodes('v')!.add('consumer-mutation');
      });
      cache.setExpandedCodes('v', new Set(['b']));
      cache.setCodeSystemFile('s', { resourceType: 'CodeSystem', url: 's', content: 'complete', concept: [{ code: 'b' }] });
      await snapshot.run(async () => {
        expect([...cache.getExpandedCodes('v')!]).toEqual(['a']);
        expect((await loader.loadCodeSystem('s'))?.concept?.map(concept => concept.code)).toEqual(['a']);
      });
    });

    it('isolates simultaneous snapshots and shares only identical lookups within one snapshot', async () => {
      const left = createValidationDependencySnapshot(), right = createValidationDependencySnapshot();
      const read = vi.fn(async (tenant: string) => ({ tenant }));
      const query = (tenant: string) => captureValidationDependency('profile', 'test', 'same-key', () => read(tenant));
      const [a, b] = await Promise.all([
        left.run(() => Promise.all([query('left'), query('left')])), right.run(() => query('right')),
      ]);
      expect(a).toEqual([{ tenant: 'left' }, { tenant: 'left' }]);
      expect(b).toEqual({ tenant: 'right' });
      expect(read).toHaveBeenCalledTimes(2);
    });

    it('retains missing dependencies and refuses attestation after lookup failures or online terminology', async () => {
      const snapshot = createValidationDependencySnapshot();
      const read = vi.fn().mockResolvedValueOnce(null).mockResolvedValue(profile(1));
      await snapshot.run(async () => {
        expect(await captureValidationDependency('profile', 'missing', 'p', read)).toBeNull();
        expect(await captureValidationDependency('profile', 'missing', 'p', read)).toBeNull();
        markValidationDependencyUnattested('Online terminology has no immutable dataset.');
        await expect(captureValidationDependency('profile', 'failed', 'q', async () => { throw new Error('unavailable'); }))
          .rejects.toThrow('unavailable');
      });
      expect(read).toHaveBeenCalledTimes(1);
      expect(snapshot.evidence()).toMatchObject({ status: 'unattested', reason: expect.stringContaining('Online terminology') });
      expect(JSON.stringify(snapshot.evidence())).not.toContain('https://example.org/Patient');
    });
  });


  describe('captured issued profile origins', () => {
    it.each([false, true])('retains authentic origin through detached copies and nested captures (%s)', async nested => {
      const original = { ...profile(0), version: '7.0.0' };
      recordProfilePackageProvenance(original, 'example.owner#3.0.0');
      const origin = lookupProfilePackageProvenance(original);
      const snapshot = createValidationDependencySnapshot();
      const resolve = vi.fn(async () => original);
      const inner = () => captureValidationDependency('profile', 'inner', 'p', resolve);
      const read = () => nested ? captureValidationDependency('profile', 'outer', 'p', inner) : inner();
      const first = await snapshot.run(read);
      expect(lookupProfilePackageProvenance(first)).toBe(origin);
      expect(first).not.toBe(original);
      const hash = snapshot.evidence().hash;
      first.version = 'foreign'; first.snapshot!.element[0].min = 9;
      original.version = 'changed-source'; original.snapshot!.element[0].min = 8;
      const second = await snapshot.run(read);
      expect(second.version).toBe('7.0.0'); expect(second.snapshot!.element[0].min).toBe(0);
      expect(lookupProfilePackageProvenance(second)).toBe(origin);
      expect(lookupProfilePackageProvenance(first)).toBeNull();
      expect(snapshot.evidence().hash).toBe(hash); expect(resolve).toHaveBeenCalledTimes(1);
    });

    it('keeps versionless issued origin and FHIR-only lookup hashes unchanged', async () => {
      const original = profile(0);
      const host = structuredClone(original);
      recordProfilePackageProvenance(original, 'example.owner#3.0.0');
      const issued = createValidationDependencySnapshot(), ordinary = createValidationDependencySnapshot();
      const captured = await issued.run(() => captureValidationDependency('profile', 'identity', 'p', async () => original));
      const unscoped = await ordinary.run(() => captureValidationDependency('profile', 'identity', 'p', async () => host));
      expect(lookupProfilePackageProvenance(captured)).toEqual({ name: 'example.owner', version: '3.0.0' });
      expect(lookupProfilePackageProvenance(unscoped)).toBeNull();
      expect(JSON.stringify(captured)).toBe(JSON.stringify(host));
      expect(Object.keys(captured)).toEqual(Object.keys(host));
      expect(issued.evidence().hash).toBe(ordinary.evidence().hash);
    });
  });


  describe('private dependency reuse scopes and stable evidence', () => {
    it('separates owners without putting their identities or insertion order into evidence', async () => {
      const capture = async (order: number[]) => {
        const snapshot = createValidationDependencySnapshot(), owners = [{}, {}];
        const resolve = vi.fn(async (index: number) => profile(index));
        await snapshot.run(async () => {
          for (const index of order) {
            const loaded = await captureValidationDependency('profile', 'same', 'p', () => resolve(index), owners[index]);
            expect(loaded.snapshot!.element[0].min).toBe(index);
          }
        });
        expect(resolve).toHaveBeenCalledTimes(2);
        expect(snapshot.evidence()).toMatchObject({ status: 'captured', profileCount: 2 });
        return snapshot.evidence();
      };
      expect(await capture([0, 1, 0])).toEqual(await capture([1, 0, 1]));
    });

    it('reserves a lookup before invoking its resolver and contains synchronous failures', async () => {
      const snapshot = createValidationDependencySnapshot();
      const lookup = vi.fn(() => { throw new Error('sync-failure'); });
      await snapshot.run(async () => {
        await expect(captureValidationDependency('profile', 'sync', 'p', lookup)).rejects.toThrow('sync-failure');
        await expect(captureValidationDependency('profile', 'sync', 'p', lookup)).rejects.toThrow('sync-failure');
      });
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(snapshot.evidence()).toMatchObject({ status: 'unattested' });
    });
  });

  describe('terminology cache hit memoization and isolation', () => {
    const deepFreeze = <T>(value: T): T => {
      if (value && typeof value === 'object') {
        Object.freeze(value);
        for (const child of Object.values(value)) deepFreeze(child);
      }
      return value;
    };

    it('reuses deeply frozen terminology entries without cloning while preserving evidence and byte limits', async () => {
      const frozen = deepFreeze({
        resourceType: 'CodeSystem',
        url: 'https://example.org/cs',
        concept: [{ code: 'a', display: 'Alpha' }],
      });
      const mutable = structuredClone(frozen);
      const frozenSnapshot = createValidationDependencySnapshot({ requireProfileLookup: false });
      const mutableSnapshot = createValidationDependencySnapshot({ requireProfileLookup: false });
      const resolveFrozen = vi.fn(() => frozen);

      await frozenSnapshot.run(async () => {
        const first = captureValidationDependencyCacheHit('codesystem', 'cs', resolveFrozen);
        const second = captureValidationDependencyCacheHit('codesystem', 'cs', resolveFrozen);
        expect(first).toBe(frozen);
        expect(second).toBe(frozen);
      });
      await mutableSnapshot.run(async () => {
        const first = captureValidationDependencyCacheHit('codesystem', 'cs', () => mutable);
        expect(first).not.toBe(mutable);
        expect(first).toEqual(frozen);
      });

      expect(resolveFrozen).toHaveBeenCalledTimes(1);
      expect(frozenSnapshot.evidence()).toEqual(mutableSnapshot.evidence());
      expect(frozenSnapshot.comparisonEvidence()).toEqual(mutableSnapshot.comparisonEvidence());

      const oversized = deepFreeze({
        resourceType: 'CodeSystem',
        url: 'https://example.org/huge',
        description: 'x'.repeat(65 * 1024 * 1024),
      });
      const bounded = createValidationDependencySnapshot({ requireProfileLookup: false, retainResultsOnLimit: true });
      await bounded.run(async () => {
        expect(captureValidationDependencyCacheHit('codesystem', 'huge', () => oversized)).toBe(oversized);
      });
      expect(bounded.evidence()).toMatchObject({ status: 'unattested', reason: expect.stringContaining('memory or entry limit') });
    });

    it('isolates partially frozen and mutable terminology entries on repeated hits', async () => {
      const partiallyFrozen = Object.freeze({
        resourceType: 'CodeSystem',
        url: 'https://example.org/partial',
        concept: [{ code: 'original' }],
      });
      const snapshot = createValidationDependencySnapshot({ requireProfileLookup: false });
      await snapshot.run(async () => {
        const first = captureValidationDependencyCacheHit('codesystem', 'partial', () => partiallyFrozen);
        first.concept[0].code = 'consumer-mutated';
        partiallyFrozen.concept[0].code = 'source-mutated';
        const second = captureValidationDependencyCacheHit('codesystem', 'partial', () => partiallyFrozen);
        expect(second.concept[0].code).toBe('original');
      });
    });

    it('records comparison evidence when an earlier hit was nested inside an outer terminology capture', async () => {
      const resource = deepFreeze({ resourceType: 'CodeSystem', url: 'https://example.org/nested', concept: [{ code: 'one' }] });
      const snapshot = createValidationDependencySnapshot({ requireProfileLookup: false });
      const direct = createValidationDependencySnapshot({ requireProfileLookup: false });
      await snapshot.run(async () => {
        await captureValidationDependency('terminology', 'loadCodeSystem', 'nested', async () => {
          captureValidationDependencyCacheHit('codesystem-file', 'nested', () => resource);
          return { codeSystem: resource, blocked: false };
        });
        captureValidationDependencyCacheHit('codesystem-file', 'nested', () => resource);
      });
      await direct.run(async () => {
        captureValidationDependencyCacheHit('codesystem-file', 'nested', () => resource);
      });
      expect(snapshot.comparisonEvidence()).toEqual(direct.comparisonEvidence());
    });
  });
});

describe("validator-runtime-registry", () => {
  describe('ValidatorRuntimeRegistry', () => {
    it('retires only matching runtimes while active leases keep isolated old state', async () => {
      const factory = vi.fn(async () => ({ answer: 'initial' }));
      const registry = new ValidatorRuntimeRegistry(factory, 10);
      const oldLease = registry.acquire('31:server:settings');
      const old = await oldLease.promise;
      const other = await registry.get('131:server:settings');
      const deployment = await registry.get();
      other.answer = 'warm peer';
      registry.retireScopes('31:');
      const current = await registry.get('31:server:settings');
      old.answer = 'late old response';
      oldLease.release();

      expect(current.answer).toBe('initial');
      expect(await registry.get('131:server:settings')).toBe(other);
      expect(other.answer).toBe('warm peer');
      expect(await registry.get()).toBe(deployment);
      expect(factory).toHaveBeenCalledTimes(4);
    });

    it('retries a failed default initialization instead of caching its rejection', async () => {
      const factory = vi.fn()
        .mockRejectedValueOnce(new Error('cold start failed'))
        .mockResolvedValueOnce({ id: 'recovered' });
      const registry = new ValidatorRuntimeRegistry(factory, 2);

      await expect(registry.get()).rejects.toThrow('cold start failed');
      await expect(registry.get()).resolves.toEqual({ id: 'recovered' });
      expect(factory).toHaveBeenCalledTimes(2);
    });

    it('retries a failed scoped initialization instead of poisoning the scope', async () => {
      const factory = vi.fn()
        .mockRejectedValueOnce(new Error('scope failed'))
        .mockResolvedValueOnce({ id: 'recovered-scope' });
      const registry = new ValidatorRuntimeRegistry(factory, 2);

      await expect(registry.get('tenant:a')).rejects.toThrow('scope failed');
      await expect(registry.get('tenant:a')).resolves.toEqual({ id: 'recovered-scope' });
      expect(factory).toHaveBeenCalledTimes(2);
    });

    it('does not evict leased scopes until their lease is released', async () => {
      const factory = vi.fn(async () => ({ id: factory.mock.calls.length }));
      const registry = new ValidatorRuntimeRegistry(factory, 1);
      const leased = registry.acquire('tenant:leased');
      await leased.promise;
      await registry.get('tenant:other');

      expect(registry.currentScopedEntries()).toHaveLength(1);
      await expect(registry.get('tenant:leased')).resolves.toEqual({ id: 1 });
      expect(factory).toHaveBeenCalledTimes(2);
      leased.release();
      await registry.get('tenant:other');
      expect(registry.currentScopedEntries()).toHaveLength(1);
      expect(factory).toHaveBeenCalledTimes(3);
    });
  });
});
