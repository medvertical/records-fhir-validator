import { describe, expect, it, vi } from 'vitest';
import { TwoPhaseTerminologyExpansion } from '../terminology-two-phase-expansion';
import type { CodeSystem, ValueSet } from '../valueset-types';

function createExpansion(
  valueSets: Record<string, ValueSet>,
  codeSystems: Record<string, CodeSystem> = {},
  maxCacheEntries?: number,
) {
  return new TwoPhaseTerminologyExpansion({
    loadValueSetResource: async (url: string) => valueSets[url] ?? null,
    loadCodeSystem: async (url: string) => codeSystems[url] ?? null,
    extractCodesFromCodeSystem: (codeSystem: CodeSystem) => codeSystem.concept?.map(concept => concept.code) ?? [],
  } as any, maxCacheEntries);
}

describe('TwoPhaseTerminologyExpansion', () => {
  it('treats pre-expanded ValueSets as complete local coverage', async () => {
    const expansion = createExpansion({
      'http://example.test/vs': {
        resourceType: 'ValueSet',
        url: 'http://example.test/vs',
        status: 'active',
        expansion: {
          total: 1,
          contains: [{ system: 'http://example.test/cs', code: 'A' }],
        },
      },
    });

    await expect(expansion.lookup('A', 'http://example.test/cs', 'http://example.test/vs')).resolves.toMatchObject({
      status: 'hit',
      coverage: 'complete',
      source: 'expansion',
    });
    await expect(expansion.lookup('B', 'http://example.test/cs', 'http://example.test/vs')).resolves.toMatchObject({
      status: 'miss',
      coverage: 'complete',
    });
  });

  it('marks filter-based ValueSets as partial so callers keep the server fallback', async () => {
    const expansion = createExpansion({
      'http://example.test/filtered': {
        resourceType: 'ValueSet',
        url: 'http://example.test/filtered',
        status: 'active',
        compose: {
          include: [{
            system: 'http://snomed.info/sct',
            filter: [{ property: 'concept', op: 'is-a', value: '123' }],
          }],
        },
      },
    });

    await expect(expansion.lookup('456', 'http://snomed.info/sct', 'http://example.test/filtered')).resolves.toMatchObject({
      status: 'unknown',
      coverage: 'partial',
      source: 'none',
    });
  });

  it('can expand complete local CodeSystem inclusions', async () => {
    const expansion = createExpansion(
      {
        'http://example.test/all-local': {
          resourceType: 'ValueSet',
          url: 'http://example.test/all-local',
          status: 'active',
          compose: {
            include: [{ system: 'http://example.test/cs' }],
          },
        },
      },
      {
        'http://example.test/cs': {
          resourceType: 'CodeSystem',
          url: 'http://example.test/cs',
          status: 'active',
          content: 'complete',
          concept: [{ code: 'LOCAL' }],
        } as CodeSystem,
      },
    );

    await expect(expansion.lookup('LOCAL', 'http://example.test/cs', 'http://example.test/all-local')).resolves.toMatchObject({
      status: 'hit',
      coverage: 'complete',
      source: 'compose',
    });
  });

  it('bounds cached expansions and evicts the least recently used entry', async () => {
    const loadValueSetResource = vi.fn(async (url: string) => ({
      resourceType: 'ValueSet',
      url,
      status: 'active',
      expansion: { contains: [{ code: url.slice(-1) }] },
    }));
    const expansion = new TwoPhaseTerminologyExpansion({
      loadValueSetResource,
      loadCodeSystem: vi.fn(),
      extractCodesFromCodeSystem: vi.fn(),
    } as any, 2);

    await expansion.lookup('a', undefined, 'a');
    await expansion.lookup('b', undefined, 'b');
    await expansion.lookup('a', undefined, 'a');
    await expansion.lookup('c', undefined, 'c');
    await expansion.lookup('b', undefined, 'b');

    expect(loadValueSetResource).toHaveBeenCalledTimes(4);
  });

  it('coalesces concurrent expansion builds and does not repopulate after clear', async () => {
    let resolveLoad: ((value: ValueSet) => void) | undefined;
    const loadValueSetResource = vi.fn(() => new Promise<ValueSet>(resolve => {
      resolveLoad = resolve;
    }));
    const expansion = new TwoPhaseTerminologyExpansion({
      loadValueSetResource,
      loadCodeSystem: vi.fn(),
      extractCodesFromCodeSystem: vi.fn(),
    } as any, 2);

    const first = expansion.lookup('A', undefined, 'http://example.test/vs');
    const second = expansion.lookup('A', undefined, 'http://example.test/vs');
    expansion.clear();
    resolveLoad?.({
      resourceType: 'ValueSet',
      url: 'http://example.test/vs',
      status: 'active',
      expansion: { contains: [{ code: 'A' }] },
    });
    await Promise.all([first, second]);

    const third = expansion.lookup('A', undefined, 'http://example.test/vs');
    expect(loadValueSetResource).toHaveBeenCalledTimes(2);
    resolveLoad?.({
      resourceType: 'ValueSet',
      url: 'http://example.test/vs',
      status: 'active',
      expansion: { contains: [{ code: 'A' }] },
    });
    await third;
  });

  it('avoids collisions across delimiter characters, bare lookups, and canonical/v2 aliases', async () => {
    const expansion = createExpansion({
      'http://example.test/vs-edge': {
        resourceType: 'ValueSet',
        url: 'http://example.test/vs-edge',
        status: 'active',
        expansion: {
          total: 3,
          contains: [
            { system: 'http://example.test/cs', code: 'A|B' },
            { system: 'http://example.test/cs', code: 'a\u0000b' },
            { system: 'http://terminology.hl7.org/CodeSystem/v2-0136', code: 'Y' },
          ],
        },
      },
    });

    await expect(expansion.lookup('A|B', 'http://example.test/cs', 'http://example.test/vs-edge')).resolves.toMatchObject({
      status: 'hit',
      coverage: 'complete',
    });
    await expect(expansion.lookup('B', 'http://example.test/cs|A', 'http://example.test/vs-edge')).resolves.toMatchObject({
      status: 'miss',
      coverage: 'complete',
    });
    await expect(expansion.lookup('b', 'http://example.test/cs\u0000a', 'http://example.test/vs-edge')).resolves.toMatchObject({
      status: 'miss',
      coverage: 'complete',
    });
    await expect(expansion.lookup('A|B', undefined, 'http://example.test/vs-edge')).resolves.toMatchObject({
      status: 'hit',
      coverage: 'complete',
    });
    await expect(expansion.lookup('Y', 'http://terminology.hl7.org/CodeSystem/v2-0532', 'http://example.test/vs-edge', 'R4')).resolves.toMatchObject({
      status: 'hit',
      coverage: 'complete',
    });
  });

  it('never marks version-mismatched fallback or inactive-rule ValueSets as complete', async () => {
    const versionMismatch = new TwoPhaseTerminologyExpansion({
      loadValueSetResource: async () => ({
        resourceType: 'ValueSet',
        url: 'http://example.test/vs-versioned',
        version: '3.0.0',
        status: 'active',
        expansion: { total: 1, contains: [{ system: 'http://example.test/cs', code: 'A' }] },
      }),
      loadCodeSystem: async () => null,
    } as any);
    await expect(
      versionMismatch.lookup('A', 'http://example.test/cs', 'http://example.test/vs-versioned|2.0.0'),
    ).resolves.toMatchObject({ status: 'unknown', coverage: 'partial' });

    const inactiveExpansion = createExpansion({
      'http://example.test/vs-inactive': {
        resourceType: 'ValueSet',
        url: 'http://example.test/vs-inactive',
        status: 'active',
        compose: { inactive: false, include: [{ system: 'http://example.test/cs', concept: [{ code: 'OLD' }] }] },
        expansion: {
          total: 1,
          contains: [{ system: 'http://example.test/cs', code: 'OLD', inactive: true } as any],
        },
      },
    });
    await expect(
      inactiveExpansion.lookup('OLD', 'http://example.test/cs', 'http://example.test/vs-inactive'),
    ).resolves.toMatchObject({ coverage: 'partial' });
  });
});
