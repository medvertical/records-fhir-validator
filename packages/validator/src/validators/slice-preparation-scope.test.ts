import { describe, expect, it, vi } from 'vitest';
import { clearSlicingPreparationScopes, resolvePreparedTypeProfile, withSlicingPreparation } from './slice-preparation-scope.js';
import { PreparedProfileDefinitions, leasePreparedProfileDefinition } from '../core/prepared-profile-definitions.js';
import { currentPreparedPackageBasis, withPackageCatalogPreparation } from '../core/package-catalog-preparation.js';
import type { StructureDefinition } from '../core/structure-definition-types.js';

const definition = (min = 1): StructureDefinition => ({ resourceType: 'StructureDefinition', url: 'https://example.test/Child',
  version: '1', type: 'Identifier', snapshot: { element: [{ path: 'Identifier', min, max: '*' }] } });
const parent = { url: 'https://example.test/Parent', version: '1' };

describe('slicing preparation scope', () => {
  it('keeps ordinary and unleased host lookups live', async () => {
    const definitions = new PreparedProfileDefinitions();
    const read = vi.fn().mockResolvedValueOnce(definition(1)).mockResolvedValueOnce(definition(2));
    await withPackageCatalogPreparation(() => withSlicingPreparation(async () => {
      const first = await resolvePreparedTypeProfile(read, definitions, 'https://example.test/Child', 'R4', parent);
      const second = await resolvePreparedTypeProfile(read, definitions, 'https://example.test/Child', 'R4', parent);
      expect(first!.snapshot!.element[0].min).toBe(1);
      expect(second!.snapshot!.element[0].min).toBe(2);
      expect(read).toHaveBeenCalledTimes(2);
    }));
  });

  it('shares successful selection only within the current explicit basis', async () => {
    const definitions = new PreparedProfileDefinitions();
    const prepared = definitions.prepare(definition());
    const read = vi.fn(async () => leasePreparedProfileDefinition(prepared, currentPreparedPackageBasis()!) as StructureDefinition);
    for (let repeat = 0; repeat < 2; repeat++) await withPackageCatalogPreparation(async () => {
      for (let resource = 0; resource < 3; resource++) await withSlicingPreparation(async () => {
        const first = await resolvePreparedTypeProfile(read, definitions, 'https://example.test/Child', 'R4', parent);
        expect(await resolvePreparedTypeProfile(read, definitions, 'https://example.test/Child', 'R4', parent)).toBe(first);
      });
    });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('does not reuse an active selection after explicit cache invalidation', async () => {
    const definitions = new PreparedProfileDefinitions();
    const prepared = definitions.prepare(definition());
    const read = vi.fn(async () => leasePreparedProfileDefinition(prepared, currentPreparedPackageBasis()!) as StructureDefinition);
    await withPackageCatalogPreparation(() => withSlicingPreparation(async () => {
      await resolvePreparedTypeProfile(read, definitions, 'https://example.test/Child', 'R4', parent);
      clearSlicingPreparationScopes(read);
      await resolvePreparedTypeProfile(read, definitions, 'https://example.test/Child', 'R4', parent);
      expect(read).toHaveBeenCalledTimes(2);
    }));
  });

  it('keeps a different validator\'s initialization and invalidation separate', async () => {
    const definitions = new PreparedProfileDefinitions();
    const prepared = definitions.prepare(definition());
    const read = vi.fn(async () => leasePreparedProfileDefinition(prepared, currentPreparedPackageBasis()!) as StructureDefinition);
    await withPackageCatalogPreparation(async () => {
      await withSlicingPreparation(() => resolvePreparedTypeProfile(read, definitions, 'https://example.test/Child', 'R4', parent));
      clearSlicingPreparationScopes(null);
      clearSlicingPreparationScopes(async () => null);
      await withSlicingPreparation(() => resolvePreparedTypeProfile(read, definitions, 'https://example.test/Child', 'R4', parent));
      expect(read).toHaveBeenCalledTimes(1);
    });
  });

  it('retains unavailable outcomes and separates model and parent contexts', async () => {
    const definitions = new PreparedProfileDefinitions();
    const prepared = definitions.prepare(definition());
    const read = vi.fn().mockResolvedValueOnce(null).mockImplementation(async () =>
      leasePreparedProfileDefinition(prepared, currentPreparedPackageBasis()!) as StructureDefinition);
    await withPackageCatalogPreparation(() => withSlicingPreparation(async () => {
      expect(await resolvePreparedTypeProfile(read, definitions, 'https://example.test/Child', 'R4', parent)).toBeNull();
      await resolvePreparedTypeProfile(read, definitions, 'https://example.test/Child', 'R4', parent);
      await resolvePreparedTypeProfile(read, definitions, 'https://example.test/Child', 'R5', parent);
      await resolvePreparedTypeProfile(read, definitions, 'https://example.test/Child', 'R4', { ...parent, version: '2' });
      expect(read).toHaveBeenCalledTimes(4);
    }));
  });
});
