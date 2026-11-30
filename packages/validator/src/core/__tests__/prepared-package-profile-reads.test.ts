import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readProfileFileResult } from '../sd-loader-package-profile-reader.js';
import { PreparedProfileBasisChangedError, withPackageCatalogPreparation } from '../package-catalog-preparation.js';

let directory: string;
const bytes = (min = 1) => JSON.stringify({ resourceType: 'StructureDefinition', url: 'https://example.test/Patient',
  version: '1', type: 'Patient', snapshot: { element: [{ path: 'Patient', min, max: '*' }] } });
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), 'records-prepared-definitions-')); });
afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

describe('prepared package profile reads', () => {
  it('owns file templates independently from caller roots', async () => {
    await writeFile(join(directory, 'profile.json'), bytes());
    await withPackageCatalogPreparation(async () => {
      const first = await readProfileFileResult(directory, 'profile.json');
      if (first.status !== 'read') throw new Error('Expected profile');
      first.profile.url = 'https://changed.test/Patient';
      const second = await readProfileFileResult(directory, 'profile.json');
      if (second.status !== 'read') throw new Error('Expected profile');
      expect(second.profile.url).toBe('https://example.test/Patient');
      expect(Object.isFrozen(second.profile.snapshot!.element[0])).toBe(true);
    });
  });

  it.each(['replace', 'remove', 'outside-link'] as const)('refuses changed %s input before publication', async mutation => {
    const file = join(directory, 'profile.json');
    await writeFile(file, bytes());
    const outside = await mkdtemp(join(tmpdir(), 'records-outside-definition-'));
    try {
      await expect(withPackageCatalogPreparation(async () => {
        expect((await readProfileFileResult(directory, 'profile.json')).status).toBe('read');
        if (mutation === 'replace') await writeFile(file, bytes(2));
        else {
          await unlink(file);
          if (mutation === 'outside-link') {
            await writeFile(join(outside, 'profile.json'), bytes());
            await symlink(join(outside, 'profile.json'), file);
          }
        }
      })).rejects.toBeInstanceOf(PreparedProfileBasisChangedError);
    } finally { await rm(outside, { recursive: true, force: true }); }
  });

  it('refreshes missing definitions in the same operation', async () => {
    await withPackageCatalogPreparation(async () => {
      expect((await readProfileFileResult(directory, 'profile.json')).status).toBe('unavailable');
      await writeFile(join(directory, 'profile.json'), bytes());
      expect((await readProfileFileResult(directory, 'profile.json')).status).toBe('read');
    });
  });
});
