import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ValueSetCache } from '../valueset-cache.js';
import { ValueSetPackageLoader } from '../valueset-package-loader.js';
import { ValueSetPackageResourceAccess } from '../valueset-package-resource-access.js';
import { clearPackageCanonicalIndex } from '../valueset-package-search.js';
import {
  isBetterPackageCandidate,
  type PackageMatchCandidate,
} from '../valueset-package-utils.js';

describe('isBetterPackageCandidate', () => {
  it('prefers the higher resourceVersion across multi-year packages sharing a package version', () => {
    const edition2018: PackageMatchCandidate = {
      packageName: 'records.terminology.bfarm.atc-2018#2026.11.11',
      isPreferredFhirMajor: false,
      isCanonicalAuthority: false,
      storeRank: 5,
      resourceVersion: '2018',
    };
    const edition2025: PackageMatchCandidate = {
      packageName: 'records.terminology.bfarm.atc-2025#2026.11.11',
      isPreferredFhirMajor: false,
      isCanonicalAuthority: false,
      storeRank: 5,
      resourceVersion: '2025',
    };

    expect(isBetterPackageCandidate(edition2025, edition2018)).toBe(true);
    expect(isBetterPackageCandidate(edition2018, edition2025)).toBe(false);
  });

  it('prefers newer resourceVersion over older edition with higher package build version', () => {
    const olderFragment: PackageMatchCandidate = {
      packageName: 'records.terminology.bfarm.icd-10-gm-2021#2026.11.12',
      isPreferredFhirMajor: false,
      isCanonicalAuthority: false,
      storeRank: 5,
      resourceVersion: '2021',
    };
    const newerComplete: PackageMatchCandidate = {
      packageName: 'records.terminology.bfarm.icd-10-gm-2026#2026.11.11',
      isPreferredFhirMajor: false,
      isCanonicalAuthority: false,
      storeRank: 5,
      resourceVersion: '2026',
    };

    expect(isBetterPackageCandidate(newerComplete, olderFragment)).toBe(true);
    expect(isBetterPackageCandidate(olderFragment, newerComplete)).toBe(false);
  });

  it('prefers complete content over not-present stubs when versions tie or are absent', () => {
    const stub: PackageMatchCandidate = {
      packageName: 'de.basisprofil.r4#1.5.4',
      isPreferredFhirMajor: false,
      isCanonicalAuthority: false,
      storeRank: 1,
      resourceVersion: '2026',
      content: 'not-present',
    };
    const complete: PackageMatchCandidate = {
      packageName: 'records.terminology.bfarm.ops-2026#2026.11.11',
      isPreferredFhirMajor: false,
      isCanonicalAuthority: false,
      storeRank: 5,
      resourceVersion: '2026',
      content: 'complete',
    };

    expect(isBetterPackageCandidate(complete, stub)).toBe(true);
    expect(isBetterPackageCandidate(stub, complete)).toBe(false);
  });

  it('keeps canonical authority, preferred FHIR major, and storeRank precedence intact', () => {
    const thoStub: PackageMatchCandidate = {
      packageName: 'hl7.terminology.r4#6.5.0',
      isPreferredFhirMajor: true,
      isCanonicalAuthority: true,
      storeRank: 2,
      resourceVersion: '2.2.0',
      content: 'not-present',
    };
    const coreComplete: PackageMatchCandidate = {
      packageName: 'hl7.fhir.r4.core#4.0.1',
      isPreferredFhirMajor: true,
      isCanonicalAuthority: false,
      storeRank: 1,
      resourceVersion: '2.9.0',
      content: 'complete',
    };
    expect(isBetterPackageCandidate(coreComplete, thoStub)).toBe(false);
    expect(isBetterPackageCandidate(thoStub, coreComplete)).toBe(true);

    const bundledCopy: PackageMatchCandidate = {
      packageName: 'example.ig#1.0.0',
      isPreferredFhirMajor: false,
      isCanonicalAuthority: false,
      storeRank: 0,
      resourceVersion: '2025',
    };
    const userCacheCopy: PackageMatchCandidate = {
      packageName: 'example.ig#1.0.0',
      isPreferredFhirMajor: false,
      isCanonicalAuthority: false,
      storeRank: 3,
      resourceVersion: '2025',
    };
    expect(isBetterPackageCandidate(userCacheCopy, bundledCopy)).toBe(false);
    expect(isBetterPackageCandidate(bundledCopy, userCacheCopy)).toBe(true);
  });
});

describe('multi-year BfArM CodeSystem resolution', () => {
  const roots: string[] = [];

  beforeEach(() => clearPackageCanonicalIndex());

  afterEach(async () => {
    clearPackageCanonicalIndex();
    await Promise.all(roots.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
  });

  async function writeCodeSystemPackage(
    root: string,
    packageName: string,
    filename: string,
    codeSystem: { url: string; version?: string; content: string; codes?: string[] },
  ): Promise<void> {
    const pkgDir = path.join(root, packageName, 'package');
    await mkdir(pkgDir, { recursive: true });
    await writeFile(path.join(pkgDir, '.index.json'), JSON.stringify({
      files: [{
        filename,
        resourceType: 'CodeSystem',
        url: codeSystem.url,
        ...(codeSystem.version ? { version: codeSystem.version } : {}),
      }],
    }));
    await writeFile(path.join(pkgDir, filename), JSON.stringify({
      resourceType: 'CodeSystem',
      url: codeSystem.url,
      ...(codeSystem.version ? { version: codeSystem.version } : {}),
      status: 'active',
      content: codeSystem.content,
      ...(codeSystem.codes ? { concept: codeSystem.codes.map(code => ({ code })) } : {}),
    }));
  }

  it('loads the newest unversioned BfArM edition while keeping pinned version requests exact', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'bfarm-multi-year-'));
    roots.push(root);
    const atcUrl = 'http://fhir.de/CodeSystem/bfarm/atc';

    await writeCodeSystemPackage(root, 'de.basisprofil.r4#1.5.4', 'CodeSystem-atc.json', {
      url: atcUrl,
      content: 'not-present',
    });
    await writeCodeSystemPackage(root, 'records.terminology.bfarm.atc-2018#2026.11.11', 'CodeSystem-atc-2018.json', {
      url: atcUrl,
      version: '2018',
      content: 'complete',
      codes: ['A01AA01'],
    });
    await writeCodeSystemPackage(root, 'records.terminology.bfarm.atc-2025#2026.11.11', 'CodeSystem-atc-2025.json', {
      url: atcUrl,
      version: '2025',
      content: 'complete',
      codes: ['A01AA01', 'L01FX30'],
    });

    const loader = new ValueSetPackageLoader(new ValueSetCache(), new ValueSetPackageResourceAccess([root]));

    const unversioned = await loader.loadCodeSystem(atcUrl, '4');
    expect(unversioned).toMatchObject({ url: atcUrl, version: '2025', content: 'complete' });

    const pinned2018 = await loader.loadCodeSystem(atcUrl, '4', '2018');
    expect(pinned2018).toMatchObject({ url: atcUrl, version: '2018', content: 'complete' });
  });
});
