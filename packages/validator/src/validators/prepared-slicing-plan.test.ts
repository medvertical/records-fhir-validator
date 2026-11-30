import { describe, expect, it, vi } from 'vitest';
import { PreparedSlicingPlanCache } from './prepared-slicing-plan.js';
import type { extractSlicingInfo } from './slice-info-extractor.js';
import type { StructureDefinition } from '../core/structure-definition-types.js';
import { recordProfilePackageProvenance } from '../package/canonical-pin-provenance.js';
import { createValidationDependencySnapshot } from '../validation-dependency-snapshot.js';
import { PreparedProfileDefinitions, copyPreparedProfileDefinition } from '../core/prepared-profile-definitions.js';

type Extractor = typeof extractSlicingInfo;
const definition = (url = 'https://example.test/Parent', min = 0): StructureDefinition => ({
  resourceType: 'StructureDefinition', url, version: '1', type: 'Identifier',
  snapshot: { element: [{ id: 'Identifier', path: 'Identifier', min, max: '*' }] },
});
function setup() {
  const definitions = new PreparedProfileDefinitions();
  const root = copyPreparedProfileDefinition(definitions.prepare(definition()));
  const source = vi.fn(async () => definitions.prepare(definition('https://example.test/Child', 1)) as StructureDefinition | null);
  const extract = vi.fn<Extractor>(async (path, profile, resolve) => {
    const child = await resolve!('https://example.test/Child');
    return { slicing: { rules: 'open' }, slices: [{ sliceName: 'slice', path,
      min: (child?.snapshot?.element[0].min ?? -1) + (profile.snapshot?.element[0].min ?? 0), max: '*' }] };
  });
  const args: Parameters<Extractor> = ['Identifier', root, source, null];
  const prepared = new PreparedSlicingPlanCache();
  const cache = {
    extract: (...input: Parameters<PreparedSlicingPlanCache['extract']>) =>
      createValidationDependencySnapshot({ requireProfileLookup: false }).run(() => prepared.extract(...input)),
    clear: () => prepared.clear(),
  };
  return { root, source, extract, args, cache };
}

describe('prepared slicing plans', () => {
  it('reuses only derived metadata while refreshing its dependency reads', async () => {
    const { cache, args, extract, source } = setup();
    const first = await cache.extract(extract, args, 'R4');
    expect(await cache.extract(extract, args, 'R4')).toBe(first);
    expect(extract).toHaveBeenCalledTimes(1);
    expect(source).toHaveBeenCalledTimes(2);
  });

  it('rebuilds from the response that invalidated the plan without another lookup', async () => {
    const { cache, args, extract, source } = setup();
    await cache.extract(extract, args, 'R4');
    source.mockResolvedValue(definition('https://example.test/Child', 3));
    expect((await cache.extract(extract, args, 'R4'))?.slices[0].min).toBe(3);
    expect(source).toHaveBeenCalledTimes(2);
    expect(extract).toHaveBeenCalledTimes(2);
  });

  it('does not hide a transient unavailable result behind a retry', async () => {
    const { cache, args, extract, source } = setup();
    await cache.extract(extract, args, 'R4');
    source.mockResolvedValueOnce(null).mockResolvedValue(definition('https://example.test/Child', 3));
    expect((await cache.extract(extract, args, 'R4'))?.slices[0].min).toBe(-1);
    expect(source).toHaveBeenCalledTimes(2);
    expect((await cache.extract(extract, args, 'R4'))?.slices[0].min).toBe(3);
    expect(source).toHaveBeenCalledTimes(3);
  });

  it('preserves repeated binding reads, including changes within one extraction', async () => {
    const { cache, args, extract } = setup();
    const codes = vi.fn(async () => ['one']);
    args[3] = { loadValueSet: codes };
    extract.mockImplementation(async (path, _profile, _resolver, bindings) => {
      const first = await bindings!.loadValueSet('https://example.test/ValueSet');
      const second = await bindings!.loadValueSet('https://example.test/ValueSet');
      return { slicing: { rules: 'open' }, slices: [{ sliceName: 'slice', path, min: 0, max: '*', pattern: [first, second] }] };
    });
    await cache.extract(extract, args, 'R4');
    codes.mockResolvedValueOnce(['one']).mockResolvedValueOnce(['two']);
    expect((await cache.extract(extract, args, 'R4'))?.slices[0].pattern).toEqual([['one'], ['two']]);
    expect(codes).toHaveBeenCalledTimes(4);
    await cache.extract(extract, args, 'R4');
    expect(extract).toHaveBeenCalledTimes(3);
  });

  it('separates model families, slice scopes and issued package contexts', async () => {
    const { cache, args, extract } = setup();
    await cache.extract(extract, args, 'R4');
    await cache.extract(extract, args, 'R5');
    args[4] = 'Identifier:second';
    await cache.extract(extract, args, 'R4');
    recordProfilePackageProvenance(args[1], 'example.ig#2', '/packages/example.ig#2/package');
    await cache.extract(extract, args, 'R4');
    expect(extract).toHaveBeenCalledTimes(4);
  });

  it('rechecks mutable root metadata after awaiting dependent definitions', async () => {
    const { cache, args, root, extract, source } = setup();
    await cache.extract(extract, args, 'R4');
    const waiting = Promise.withResolvers<StructureDefinition>();
    source.mockReturnValueOnce(waiting.promise);
    const result = cache.extract(extract, args, 'R4');
    root.snapshot = { element: [{ ...root.snapshot!.element[0], min: 4 }] };
    waiting.resolve(definition('https://example.test/Child', 1));
    expect((await result)?.slices[0].min).toBe(5);
    expect(source).toHaveBeenCalledTimes(2);
  });

  it('keeps mutable root and dependency metadata out of retained plans', async () => {
    const { cache, args, extract, source } = setup();
    const mutable = definition('https://example.test/Child', 1);
    source.mockResolvedValue(mutable);
    await cache.extract(extract, args, 'R4');
    mutable.snapshot!.element[0].min = 3;
    expect((await cache.extract(extract, args, 'R4'))?.slices[0].min).toBe(3);
    expect(extract).toHaveBeenCalledTimes(2);
    args[1] = definition();
    await cache.extract(extract, args, 'R4');
    await cache.extract(extract, args, 'R4');
    expect(extract).toHaveBeenCalledTimes(4);
  });

  it('does not repopulate a cleared cache from an earlier preparation', async () => {
    const { cache, args, extract, source } = setup();
    const waiting = Promise.withResolvers<StructureDefinition>();
    source.mockReturnValueOnce(waiting.promise);
    const first = cache.extract(extract, args, 'R4');
    cache.clear();
    waiting.resolve(definition('https://example.test/Child', 1));
    await first;
    await cache.extract(extract, args, 'R4');
    expect(extract).toHaveBeenCalledTimes(2);
  });
});
