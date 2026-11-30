import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { prepareInstalledProfileMetadata, readPreparedProfileMetadata } from './prepared-profile-artifact.js';
import { readProfileFileIdentityResult, readProfileFileResult, clearPackageProfileIdentityCache } from '../core/sd-loader-package-profile-reader.js';
import { withPackageCatalogPreparation } from '../core/package-catalog-preparation.js';
import { constrainedProfileElements } from '../core/prepared-profile-rules.js';
import { copyPreparedProfileDefinition } from '../core/prepared-profile-definitions.js';

const roots: string[] = [];
afterEach(async () => { clearPackageProfileIdentityCache(); await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'records-prepared-')); roots.push(root);
  const installed = path.join(root, 'example.profiles#1.0.0'); const content = path.join(installed, 'package');
  await mkdir(content, { recursive: true });
  await writeFile(path.join(content, 'package.json'), JSON.stringify({ name: 'example.profiles', version: '1.0.0', dependencies: { 'hl7.fhir.r4.core': '4.0.1' } }));
  const profile = { resourceType: 'StructureDefinition', url: 'https://example.test/Profile', version: '1', fhirVersion: '4.0.1',
    snapshot: { element: [{ path: 'Patient', constraint: [{ key: 'test-1', severity: 'error', human: 'A name exists', expression: 'name.exists()' }] },
      { path: 'Patient.name', min: 1, base: { min: 0 } }] } };
  const bytes = JSON.stringify(profile);
  await writeFile(path.join(content, 'profile.json'), bytes);
  return { root, installed, content, bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
}

describe('installed profile preparation', () => {
  it('consumes the persisted profile rule index in a new Node process', async () => {
    const f = await fixture(); await prepareInstalledProfileMetadata(f.installed);
    const script = `
      const {readProfileFileResult} = await import('./packages/validator/src/core/sd-loader-package-profile-reader.ts');
      const {withPackageCatalogPreparation} = await import('./packages/validator/src/core/package-catalog-preparation.ts');
      const {constrainedProfileElements} = await import('./packages/validator/src/core/prepared-profile-rules.ts');
      const result = await withPackageCatalogPreparation(async () => {
        const loaded = await readProfileFileResult(process.argv[1], 'profile.json');
        if (loaded.status !== 'read') throw new Error('Profile unavailable');
        const elements = loaded.profile.snapshot.element;
        return {url:loaded.profile.url, elements:elements.length, planned:constrainedProfileElements(elements).length};
      });
      process.stdout.write(JSON.stringify(result));
    `;
    const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script, f.content],
      { cwd: process.cwd(), timeout: 15_000, encoding: 'utf8' });
    expect(JSON.parse(stdout)).toEqual({ url: 'https://example.test/Profile', elements: 2, planned: 1 });
  });

  it('reuses only source-bound metadata and carries rule selection through owned copies', async () => {
    const f = await fixture(); expect(await prepareInstalledProfileMetadata(f.installed)).toBe(1);
    expect(await readPreparedProfileMetadata(f.content, 'profile.json', f.sha256)).toMatchObject({
      rules: { snapshot: [0], declaredMinimums: [['patient.name', 1]] },
    });
    await withPackageCatalogPreparation(async () => {
      const loaded = await readProfileFileResult(f.content, 'profile.json');
      expect(loaded.status).toBe('read'); if (loaded.status !== 'read') throw new Error('Profile unavailable');
      const elements = loaded.profile.snapshot!.element;
      expect(constrainedProfileElements(elements)).toEqual([elements[0]]);
      const copy = copyPreparedProfileDefinition(loaded.profile);
      expect(constrainedProfileElements(copy.snapshot!.element)).toEqual([copy.snapshot!.element[0]]);
    });
    expect(await readProfileFileIdentityResult(f.content, 'profile.json')).toMatchObject({ status: 'read', profile: { url: 'https://example.test/Profile' } });
    const artifact = await readFile(path.join(f.installed, '.records-prepared-profiles.json'), 'utf8');
    expect(artifact).not.toContain('name.exists()'); expect(artifact).not.toContain('A name exists');
  });

  it('falls back after artifact tampering, a changed source, or changed dependency manifest', async () => {
    const f = await fixture(); await prepareInstalledProfileMetadata(f.installed);
    const artifact = path.join(f.installed, '.records-prepared-profiles.json'); const original = await readFile(artifact, 'utf8');
    await writeFile(artifact, original.replace('example.test', 'attacker.test'));
    expect(await readPreparedProfileMetadata(f.content, 'profile.json', f.sha256)).toBeUndefined();
    await writeFile(artifact, original);
    expect(await readPreparedProfileMetadata(f.content, 'profile.json', '0'.repeat(64))).toBeUndefined();
    await writeFile(path.join(f.content, 'package.json'), JSON.stringify({ name: 'example.profiles', version: '1.0.0', dependencies: { 'hl7.fhir.r4.core': '4.0.2' } }));
    expect(await readPreparedProfileMetadata(f.content, 'profile.json', f.sha256)).toBeUndefined();
    clearPackageProfileIdentityCache();
    expect(await readProfileFileIdentityResult(f.content, 'profile.json')).toMatchObject({ status: 'read', profile: { url: 'https://example.test/Profile' } });
  });

  it('rejects moved artifacts from an independently installed store and unsafe artifact links', async () => {
    const f = await fixture(); const other = await fixture(); await prepareInstalledProfileMetadata(f.installed); await prepareInstalledProfileMetadata(other.installed);
    const artifact = '.records-prepared-profiles.json';
    await writeFile(path.join(other.installed, artifact), await readFile(path.join(f.installed, artifact)));
    expect(await readPreparedProfileMetadata(other.content, 'profile.json', other.sha256)).toBeUndefined();
    await rm(path.join(f.installed, artifact)); await symlink(path.join(other.installed, artifact), path.join(f.installed, artifact));
    expect(await readPreparedProfileMetadata(f.content, 'profile.json', f.sha256)).toBeUndefined();
    expect(await readPreparedProfileMetadata(f.content, '../profile.json', f.sha256)).toBeUndefined();
  });

  it('does not publish a canceled preparation or create artifacts while reading', async () => {
    const f = await fixture();
    expect(await readProfileFileIdentityResult(f.content, 'profile.json')).toMatchObject({ status: 'read' });
    await expect(readFile(path.join(f.root, '.records-profile-preparation-key'))).rejects.toMatchObject({ code: 'ENOENT' });
    const controller = new AbortController(); controller.abort();
    await expect(prepareInstalledProfileMetadata(f.installed, controller.signal)).rejects.toThrow();
    await expect(readFile(path.join(f.installed, '.records-prepared-profiles.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
