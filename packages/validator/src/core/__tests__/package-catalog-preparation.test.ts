import { describe, expect, it, vi } from 'vitest';
import { clearPreparedPackageDefinitions, currentPreparedPackageBasis, notifyPreparedPackageInstalled,
  onPreparedPackageBasisClosed, preparedPackageCatalog, PreparedProfileBasisChangedError,
  withPackageCatalogPreparation, withoutPackageCatalogPreparation } from '../package-catalog-preparation.js';
import { withOptionalPackageCatalogPreparation } from '../validator-batch-validation.js';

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

  it('distinguishes intentional package installation from external basis changes and bypasses stale entries inside withoutPackageCatalogPreparation', async () => {
    let entries = [] as string[];
    const readDir = vi.fn(async () => [...entries]);

    await expect(withPackageCatalogPreparation(async () => {
      expect(await preparedPackageCatalog('directory:/cache', readDir)).toEqual([]);
      entries = ['hl7.fhir.uv.phd#2.0.0'];
      notifyPreparedPackageInstalled();
      // Fresh read inside withoutPackageCatalogPreparation sees the newly installed package.
      expect(await withoutPackageCatalogPreparation(() => preparedPackageCatalog('directory:/cache', readDir)))
        .toEqual(['hl7.fhir.uv.phd#2.0.0']);
    })).rejects.toMatchObject({ name: 'PreparedProfileBasisChangedError', reason: 'package-installed' });

    const externalRead = vi.fn().mockResolvedValueOnce('before').mockResolvedValue('after');
    await expect(withPackageCatalogPreparation(() => preparedPackageCatalog('definition', externalRead)))
      .rejects.toMatchObject({ name: 'PreparedProfileBasisChangedError', reason: 'source-changed' });
  });

  it('retries withOptionalPackageCatalogPreparation on package-installed but never on external source-changed', async () => {
    const resource = {
      resourceType: 'Observation',
      meta: { profile: ['http://hl7.org/fhir/uv/phd/StructureDefinition/PhdNumericObservation|2.0.0'] },
    };
    let installed = false;
    let attempts = 0;
    const readDir = vi.fn(async () => (installed ? ['hl7.fhir.uv.phd#2.0.0'] : []));

    const result = await withOptionalPackageCatalogPreparation([resource], {}, async () => {
      attempts += 1;
      const dirs = await preparedPackageCatalog('directory:/cache', readDir);
      if (dirs.length === 0) {
        installed = true;
        notifyPreparedPackageInstalled();
        return 'stale-result';
      }
      return `verified:${dirs[0]}`;
    });

    expect(result).toBe('verified:hl7.fhir.uv.phd#2.0.0');
    expect(attempts).toBe(2);
    // Attempt 1 read once (0 dirs), skipped verify on package-installed; Attempt 2 read + verified (2 reads) = 3 total.
    expect(readDir).toHaveBeenCalledTimes(3);

    // External basis changes must still reject without silent retry.
    const externalRead = vi.fn().mockResolvedValueOnce('v1').mockResolvedValue('v2');
    await expect(withOptionalPackageCatalogPreparation([resource], {}, async () => {
      await preparedPackageCatalog('external-profile', externalRead);
      return 'should-not-escape';
    })).rejects.toMatchObject({ name: 'PreparedProfileBasisChangedError', reason: 'source-changed' });

    // Repeated package-installed notifications are bounded and reject instead of looping forever.
    let loopAttempts = 0;
    await expect(withOptionalPackageCatalogPreparation([resource], {}, async () => {
      loopAttempts += 1;
      notifyPreparedPackageInstalled();
      return 'never-stable';
    })).rejects.toMatchObject({ name: 'PreparedProfileBasisChangedError', reason: 'package-installed' });
    expect(loopAttempts).toBe(5);
  });
});
