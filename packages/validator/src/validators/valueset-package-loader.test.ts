import { describe, expect, it, vi } from 'vitest';
import { ValueSetCache } from './valueset-cache.js';
import { ValueSetPackageLoader } from './valueset-package-loader.js';
import type { ValueSet } from './valueset-types.js';

const VS_URL = 'https://example.org/ValueSet/memoized-codes';
const CS_URL = 'https://example.org/CodeSystem/memoized-codes';

function makeValueSet(version: string, codes: string[]): ValueSet {
  return {
    resourceType: 'ValueSet',
    url: VS_URL,
    version,
    status: 'active',
    compose: {
      include: [{ system: CS_URL, concept: codes.map(code => ({ code })) }],
    },
  };
}

describe('ValueSetPackageLoader extracted code memoization', () => {
  it('memoizes extracted codes across repeated loadValueSet calls and returns defensive copies', async () => {
    const vs = makeValueSet('1.0.0', ['one', 'two']);
    const findResource = vi.fn(async () => vs);
    const cache = new ValueSetCache();
    const loader = new ValueSetPackageLoader(cache, {
      clear: vi.fn(),
      findResource,
      getPackageDirectories: vi.fn(() => []),
      getSourceContext: vi.fn(() => undefined),
      setSourceContext: vi.fn(() => false),
      getPublicationContext: vi.fn(async () => undefined),
    } as never);
    const extractSpy = vi.spyOn(loader, 'extractCodesFromValueSet');

    const first = await loader.loadValueSet(VS_URL, 'R4');
    expect(first).toEqual(expect.arrayContaining(['one', 'two', `${CS_URL}|one`, `${CS_URL}|two`]));
    expect(extractSpy).toHaveBeenCalledTimes(1);
    expect(findResource).toHaveBeenCalledTimes(1);

    // Mutate returned array to prove memoized entries are isolated.
    first!.push('mutated');

    const second = await loader.loadValueSet(VS_URL, 'R4');
    expect(second).not.toContain('mutated');
    expect(second).toEqual(expect.arrayContaining(['one', 'two', `${CS_URL}|one`, `${CS_URL}|two`]));
    expect(extractSpy).toHaveBeenCalledTimes(1);
    expect(findResource).toHaveBeenCalledTimes(1);
  });

  it('isolates memoized codes across FHIR versions, clearLookupState, and cache registrations', async () => {
    const r4Vs = makeValueSet('4.0.1', ['r4-only']);
    const r5Vs = makeValueSet('5.0.0', ['r5-only']);
    const findResource = vi.fn(async (_c: string, _n: string[], _t: string, preferredMajor?: string) =>
      preferredMajor === '5' ? r5Vs : r4Vs);
    const cache = new ValueSetCache();
    const loader = new ValueSetPackageLoader(cache, {
      clear: vi.fn(),
      findResource,
      getPackageDirectories: vi.fn(() => []),
      getSourceContext: vi.fn(() => undefined),
      setSourceContext: vi.fn(() => false),
      getPublicationContext: vi.fn(async () => undefined),
    } as never);
    const extractSpy = vi.spyOn(loader, 'extractCodesFromValueSet');

    expect(await loader.loadValueSet(VS_URL, 'R4')).toContain('r4-only');
    expect(await loader.loadValueSet(VS_URL, 'R5')).toContain('r5-only');
    expect(extractSpy).toHaveBeenCalledTimes(2);

    // Both versions hit the memoized cache.
    expect(await loader.loadValueSet(VS_URL, 'R4')).toContain('r4-only');
    expect(await loader.loadValueSet(VS_URL, 'R5')).toContain('r5-only');
    expect(extractSpy).toHaveBeenCalledTimes(2);

    // clearLookupState invalidates memoized extracted codes.
    loader.clearLookupState();
    expect(await loader.loadValueSet(VS_URL, 'R4')).toContain('r4-only');
    expect(extractSpy).toHaveBeenCalledTimes(3);

    // Registering a new external ValueSet advances resolutionRevision and yields fresh codes.
    cache.registerResource('ValueSet', VS_URL, '2.0.0', 'R4', makeValueSet('2.0.0', ['registered']));
    const afterRegister = await loader.loadValueSet(VS_URL, 'R4');
    expect(afterRegister).toContain('registered');
    expect(afterRegister).not.toContain('r4-only');
    expect(extractSpy).toHaveBeenCalledTimes(4);
  });
});
