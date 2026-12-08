import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadFromLocalCache } from '../sd-loader-filesystem';

const tempDirs: string[] = [];

function createPackageStore(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'sd-ext-pack-'));
  tempDirs.push(dir);
  return dir;
}

function writeExtensionPackage(
  storeDir: string,
  packageFolder: string,
  profiles: Array<{ file: string; url: string; version: string; fhirVersion: string }>,
): void {
  const pkgDir = path.join(storeDir, packageFolder, 'package');
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(path.join(pkgDir, '.index.json'), JSON.stringify({
    'index-version': 1,
    files: profiles.map(p => ({
      filename: p.file,
      resourceType: 'StructureDefinition',
      url: p.url,
      version: p.version,
    })),
  }));
  for (const p of profiles) {
    writeFileSync(path.join(pkgDir, p.file), JSON.stringify({
      resourceType: 'StructureDefinition',
      id: p.file.replace(/^StructureDefinition-|\.json$/g, ''),
      url: p.url,
      version: p.version,
      fhirVersion: p.fhirVersion,
      status: 'active',
      kind: 'complex-type',
      abstract: false,
      type: 'Extension',
    }));
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('loadFromLocalCache HL7 extensions pack version selection', () => {
  const retiredUrl = 'http://hl7.org/fhir/StructureDefinition/valueset-system';
  const activeUrl = 'http://hl7.org/fhir/StructureDefinition/valueset-systemName';

  it('ignores retired extensions from older unpinned hl7.fhir.uv.extensions.r5 versions across stores', async () => {
    const bundledStore = createPackageStore();
    const userStore = createPackageStore();

    writeExtensionPackage(bundledStore, 'hl7.fhir.uv.extensions.r5#5.3.0', [
      { file: 'StructureDefinition-valueset-systemName.json', url: activeUrl, version: '5.3.0', fhirVersion: '5.0.0' },
    ]);
    writeExtensionPackage(userStore, 'hl7.fhir.uv.extensions.r5#1.0.0', [
      { file: 'StructureDefinition-valueset-system.json', url: retiredUrl, version: '1.0.0', fhirVersion: '5.0.0' },
      { file: 'StructureDefinition-valueset-systemName.json', url: activeUrl, version: '1.0.0', fhirVersion: '5.0.0' },
    ]);

    const retired = await loadFromLocalCache(retiredUrl, [bundledStore, userStore], 'R5');
    expect(retired).toBeNull();

    const active = await loadFromLocalCache(activeUrl, [bundledStore, userStore], 'R5');
    expect(active?.version).toBe('5.3.0');

    // Explicit versioned canonical and explicit package pin still resolve 1.0.0.
    const explicitVersion = await loadFromLocalCache(`${retiredUrl}|1.0.0`, [bundledStore, userStore], 'R5');
    expect(explicitVersion?.version).toBe('1.0.0');

    const pinned = await loadFromLocalCache(retiredUrl, [bundledStore, userStore], 'R5', {
      'hl7.fhir.uv.extensions.r5': '1.0.0',
    });
    expect(pinned?.version).toBe('1.0.0');
  });
});
