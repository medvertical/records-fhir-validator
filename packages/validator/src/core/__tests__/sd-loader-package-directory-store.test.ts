import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  clearPersistedDirectoryCanonicalsCacheForTesting,
  flushPersistedDirectoryCanonicals,
  invalidatePersistedDirectoryCanonicals,
  readPersistedDirectoryCanonicals,
  recordPersistedDirectoryCanonicals,
} from '../sd-loader-package-directory-store';

describe('sd-loader-package-directory-store', () => {
  const dirs: string[] = [];

  afterEach(async () => {
    await flushPersistedDirectoryCanonicals();
    clearPersistedDirectoryCanonicalsCacheForTesting();
    await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
  });

  it('persists directory canonical maps across cold reloads and invalidates on signature change', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'sd-dir-store-'));
    dirs.push(tempDir);
    const cacheFile = path.join(tempDir, 'dir-cache.json');
    const pkgDir = path.join(tempDir, 'pkg#1.0.0', 'package');
    const canonicals = new Map<string, string[]>([
      ['http://example.org/StructureDefinition/A', ['SD-A.json']],
    ]);

    await recordPersistedDirectoryCanonicals(pkgDir, 'sig-v1', canonicals, cacheFile);
    await flushPersistedDirectoryCanonicals();
    clearPersistedDirectoryCanonicalsCacheForTesting();

    const loaded = await readPersistedDirectoryCanonicals(pkgDir, 'sig-v1', cacheFile);
    expect(loaded?.get('http://example.org/StructureDefinition/A')).toEqual(['SD-A.json']);

    // Mutated signature misses cleanly instead of serving stale filenames.
    await expect(readPersistedDirectoryCanonicals(pkgDir, 'sig-v2', cacheFile)).resolves.toBeNull();

    // Explicit invalidation deletes and persists removal.
    await invalidatePersistedDirectoryCanonicals(pkgDir, cacheFile);
    await flushPersistedDirectoryCanonicals();
    clearPersistedDirectoryCanonicalsCacheForTesting();
    await expect(readPersistedDirectoryCanonicals(pkgDir, 'sig-v1', cacheFile)).resolves.toBeNull();
  });
});
