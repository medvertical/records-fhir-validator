import { describe, expect, it, vi } from 'vitest';
import { ImmutableCodeSystemCache, prepareDecodedCodeSystem } from './immutable-code-system-metadata.js';
import { assessLocalCodeSystemAuthority } from './local-code-system-authority.js';
import { createConceptFilterEvaluator } from './valueset-concept-filter-membership.js';
import type { CodeSystem } from './valueset-types.js';

const definition = (): CodeSystem => ({ resourceType: 'CodeSystem', url: 'urn:test:immutable-codes',
  version: '1', content: 'complete', count: 2, caseSensitive: true, hierarchyMeaning: 'is-a',
  concept: [{ code: 'parent', concept: [{ code: 'child', display: 'Child' }] }],
});

describe('immutable CodeSystem metadata', () => {
  it('reuses catalog analysis while retaining every selected code assessment', () => {
    const source = prepareDecodedCodeSystem(definition());
    const cache = new ImmutableCodeSystemCache<object>(), build = vi.fn(() => ({}));
    expect(cache.getOrCreate(source, build)).toBe(cache.getOrCreate(source, build));
    expect(build).toHaveBeenCalledOnce();
    expect(Object.isFrozen(source.concept?.[0].concept?.[0])).toBe(true);
    expect(assessLocalCodeSystemAuthority(source, 'parent')).toMatchObject({ kind: 'present' });
    expect(assessLocalCodeSystemAuthority(source, 'child')).toMatchObject({ kind: 'present', concept: { display: 'Child' } });
    expect(assessLocalCodeSystemAuthority(source, 'missing')).toEqual({ kind: 'absent', complete: true });
    expect(assessLocalCodeSystemAuthority(source, 'CHILD')).toEqual({ kind: 'absent', complete: true });
  });

  it.each([false, true])('observes edits to mutable nested definitions even with a frozen root: %s', freezeRoot => {
    const source = definition();
    if (freezeRoot) Object.freeze(source);
    expect(assessLocalCodeSystemAuthority(source, 'child')).toMatchObject({ kind: 'present' });
    source.concept![0].concept![0].code = 'changed';
    expect(assessLocalCodeSystemAuthority(source, 'child')).toEqual({ kind: 'absent', complete: true });
    expect(assessLocalCodeSystemAuthority(source, 'changed')).toMatchObject({ kind: 'present' });
  });

  it('does not reuse metadata across changed versions or catalog objects', () => {
    const first = prepareDecodedCodeSystem(definition());
    const changed = definition();
    changed.version = '2'; changed.concept![0].concept![0].code = 'replacement';
    const second = prepareDecodedCodeSystem(changed);
    expect(assessLocalCodeSystemAuthority(first, 'child')).toMatchObject({ kind: 'present' });
    expect(assessLocalCodeSystemAuthority(second, 'child')).toEqual({ kind: 'absent', complete: true });
    expect(assessLocalCodeSystemAuthority(second, 'replacement')).toMatchObject({ kind: 'present' });
    const sameVersion = prepareDecodedCodeSystem({ ...definition(), concept: [{ code: 'different' }] });
    expect(assessLocalCodeSystemAuthority(sameVersion, 'child')).toEqual({ kind: 'absent', complete: false });
  });

  it('retains BCP-47 equality and ambiguity rules including non-language codes', () => {
    const source = prepareDecodedCodeSystem({ ...definition(), url: 'urn:ietf:bcp:47', count: 3,
      concept: [{ code: 'en-US' }, { code: 'x_ABC' }, { code: 'x_abc' }] });
    expect(assessLocalCodeSystemAuthority(source, 'EN-us')).toMatchObject({ kind: 'present', concept: { code: 'en-US' } });
    expect(assessLocalCodeSystemAuthority(source, 'x_ABC')).toMatchObject({ kind: 'present', concept: { code: 'x_ABC' } });
    const duplicate = prepareDecodedCodeSystem({ ...source, concept: [{ code: 'en-US' }, { code: 'EN-us' }] });
    expect(assessLocalCodeSystemAuthority(duplicate, 'en-us')).toEqual({ kind: 'unverified' });
  });

  it('keeps hierarchy results identical across evaluators and incomplete catalogs', () => {
    for (const content of ['complete', 'fragment'] as const) {
      const mutable = { ...definition(), content };
      const immutable = prepareDecodedCodeSystem(structuredClone(mutable));
      for (let repeat = 0; repeat < 2; repeat++) for (const code of ['parent', 'child', 'missing']) {
        for (const op of ['=', 'is-a', 'descendent-of', 'is-not-a']) {
          const filter = { property: 'concept', op, value: 'parent' };
          expect(createConceptFilterEvaluator()(immutable, code, filter))
            .toBe(createConceptFilterEvaluator()(mutable, code, filter));
        }
      }
    }
  });

  it('does not inspect accessors or proxies to admit metadata, or freeze unsupported inputs', () => {
    const accessor = vi.fn(() => []);
    const source = { ...definition(), get concept() { return accessor(); } };
    expect(prepareDecodedCodeSystem(source)).toBe(source);
    expect(Object.isFrozen(source)).toBe(false);
    const cache = new ImmutableCodeSystemCache<object>(), create = vi.fn(() => ({}));
    expect(cache.getOrCreate(Object.freeze(source), create)).toBeUndefined();
    const proxy = new Proxy(definition(), { ownKeys: () => { throw new Error('Unexpected proxy access'); } });
    expect(prepareDecodedCodeSystem(proxy)).toBe(proxy);
    expect(cache.getOrCreate(proxy, create)).toBeUndefined();
    expect(accessor).not.toHaveBeenCalled(); expect(create).not.toHaveBeenCalled();
  });

  it('bounds retained catalog analyses and re-evaluates evicted metadata', () => {
    const cache = new ImmutableCodeSystemCache<object>(), create = vi.fn(() => ({}));
    const first = prepareDecodedCodeSystem(definition());
    cache.getOrCreate(first, create);
    for (let index = 0; index < 64; index++) cache.getOrCreate(prepareDecodedCodeSystem(definition()), create);
    cache.getOrCreate(first, create);
    expect(create).toHaveBeenCalledTimes(66);
  });

  it('keeps oversized catalogs outside the cache and still checks changed nested codes', () => {
    const source = Object.freeze({ ...definition(), description: 'x'.repeat(49 * 1024 * 1024) });
    const create = vi.fn(() => ({}));
    for (let index = 0; index < 3; index++) {
      expect(new ImmutableCodeSystemCache().getOrCreate(source, create)).toBeUndefined();
    }
    expect(create).not.toHaveBeenCalled();
    expect(assessLocalCodeSystemAuthority(source, 'child')).toMatchObject({ kind: 'present' });
    source.concept![0].concept![0].code = 'replacement';
    expect(assessLocalCodeSystemAuthority(source, 'child')).toEqual({ kind: 'absent', complete: true });
    expect(assessLocalCodeSystemAuthority(source, 'replacement')).toMatchObject({ kind: 'present' });
  });

  it('indexes large decoded inventories without losing late concepts or absence evidence', () => {
    const source = prepareDecodedCodeSystem({ ...definition(), count: 120_000, concept: Array.from({ length: 120_000 },
      (_, index) => ({ code: String(index), display: `Concept ${index}` })) });
    const cache = new ImmutableCodeSystemCache<object>(), create = vi.fn(() => ({}));
    expect(Object.isFrozen(source.concept[119_999])).toBe(true);
    expect(cache.getOrCreate(source, create)).toBe(cache.getOrCreate(source, create));
    expect(create).toHaveBeenCalledTimes(1);
    expect(assessLocalCodeSystemAuthority(source, '119999')).toMatchObject({ kind: 'present', concept: { code: '119999' } });
    expect(assessLocalCodeSystemAuthority(source, 'missing')).toEqual({ kind: 'absent', complete: true });
  });

  it('evicts large inventories when their combined metadata weight exceeds the budget', () => {
    const description = 'x'.repeat(33 * 1024 * 1024);
    const first = prepareDecodedCodeSystem({ ...definition(), description });
    const second = prepareDecodedCodeSystem({ ...definition(), description });
    const cache = new ImmutableCodeSystemCache<object>(), create = vi.fn(() => ({}));
    cache.getOrCreate(first, create);
    cache.getOrCreate(second, create);
    cache.getOrCreate(first, create);
    expect(create).toHaveBeenCalledTimes(3);
  });
});
