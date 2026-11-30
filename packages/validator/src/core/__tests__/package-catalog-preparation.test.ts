import { describe, expect, it, vi } from 'vitest';
import { clearPreparedPackageDefinitions, currentPreparedPackageBasis, preparedPackageCatalog,
  onPreparedPackageBasisClosed, PreparedProfileBasisChangedError, withPackageCatalogPreparation } from '../package-catalog-preparation.js';

describe('verified local definition basis', () => {
  it('reads usable metadata once and checks it again before returning', async () => {
    const read = vi.fn(async () => ({ version: '1' }));
    const cleanup = vi.fn();
    await withPackageCatalogPreparation(async () => {
      onPreparedPackageBasisClosed(cleanup);
      expect(currentPreparedPackageBasis()).toBeDefined();
      expect(await preparedPackageCatalog('definition', read)).toEqual({ version: '1' });
      await preparedPackageCatalog('definition', read);
      expect(read).toHaveBeenCalledTimes(1);
    });
    expect(read).toHaveBeenCalledTimes(2);
    expect(currentPreparedPackageBasis()).toBeUndefined();
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it('preserves transient unknowns and errors without a hidden retry', async () => {
    const read = vi.fn<() => Promise<string | null>>().mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValue('ready');
    await withPackageCatalogPreparation(async () => {
      expect(await preparedPackageCatalog('definition', read)).toBeNull();
      await expect(preparedPackageCatalog('definition', read)).rejects.toThrow('unavailable');
      expect(await preparedPackageCatalog('definition', read)).toBe('ready');
      await preparedPackageCatalog('definition', read);
      expect(read).toHaveBeenCalledTimes(3);
    });
    expect(read).toHaveBeenCalledTimes(4);
  });

  it('rejects changed content, availability, owner and invalidation epochs', async () => {
    const read = vi.fn().mockResolvedValueOnce('first').mockResolvedValue('second');
    await expect(withPackageCatalogPreparation(() => preparedPackageCatalog('definition', read)))
      .rejects.toBeInstanceOf(PreparedProfileBasisChangedError);
    await expect(withPackageCatalogPreparation(async () => {
      await preparedPackageCatalog('definition', async () => 'first');
      clearPreparedPackageDefinitions();
    })).rejects.toBeInstanceOf(PreparedProfileBasisChangedError);
    const owner = {};
    let current = owner;
    await expect(withPackageCatalogPreparation(async () => {
      await preparedPackageCatalog('definition', async () => 'first', { scope: owner, currentScope: () => current });
      current = {};
    })).rejects.toBeInstanceOf(PreparedProfileBasisChangedError);
  });

  it('separates concurrent scopes, owners, and caller copies', async () => {
    const read = vi.fn(async () => ({ value: 1 }));
    await Promise.all([1, 2].map(() => withPackageCatalogPreparation(async () => {
      const first = await preparedPackageCatalog('same', read, { scope: {}, copy: value => ({ ...value }) });
      first.value = 9;
      const owner = {};
      const value = await preparedPackageCatalog('same', read, { scope: owner, copy: value => ({ ...value }) });
      value.value = 7;
      expect((await preparedPackageCatalog('same', read, { scope: owner, copy: value => ({ ...value }) })).value).toBe(1);
    })));
    expect(read).toHaveBeenCalledTimes(8);
  });

  it('aborts during verification and releases the scope while a local read drains', async () => {
    const controller = new AbortController();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<string>();
    let calls = 0;
    const task = withPackageCatalogPreparation(() => preparedPackageCatalog('definition', async () => {
      if (++calls === 1) return 'first';
      entered.resolve();
      return release.promise;
    }), controller.signal);
    await entered.promise;
    controller.abort(new Error('stopped'));
    await expect(task).rejects.toThrow('stopped');
    release.resolve('first');
    await withPackageCatalogPreparation(() => preparedPackageCatalog('definition', async () => 'new'));
  });

  it('encodes each prepared entry only once when computing byte size and default fingerprint', async () => {
    const toJsonSpy = vi.fn(() => ({ version: '1' }));
    const entry = { toJSON: toJsonSpy };
    await withPackageCatalogPreparation(async () => {
      await preparedPackageCatalog('single-encode', async () => entry);
      // 1 during admit/encode + 1 during end-of-preparation verify (not 2 during admit).
      expect(toJsonSpy).toHaveBeenCalledTimes(1);
    });
    expect(toJsonSpy).toHaveBeenCalledTimes(2);
  });
});
