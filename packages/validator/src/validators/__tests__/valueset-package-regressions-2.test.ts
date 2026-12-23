import { promises as fs, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pinBindingToDependencyPins } from '../../core/executors/terminology-binding-dependency-pins';
import { withPackageCatalogPreparation } from '../../core/package-catalog-preparation.js';
import { logger } from '../../logger';
import { resetPackageStoreDiagnostics } from '../../package/canonical-pin-store';
import { ValueSetCache } from '../valueset-cache';
import * as indexStore from '../valueset-canonical-index-store';
import { PackageCanonicalIndex, preparePackageCanonicalIndex } from '../valueset-package-canonical-index';
import { ValueSetPackageLoader } from '../valueset-package-loader';
import { rankedDeclarationsForCanonical, readDeclaredResource, ValueSetPackageResourceAccess } from '../valueset-package-resource-access';
import { clearPackageCanonicalIndex, findResourceByCanonicalScan } from '../valueset-package-search';

describe("valueset-package-canonical-index", () => {
  const ACCOUNT_STATUS = 'http://hl7.org/fhir/ValueSet/account-status';

  describe('package canonical index', () => {
    const roots: string[] = [];

    afterEach(async () => {
      vi.unstubAllEnvs();
      await Promise.all(roots.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
    });

    async function store(): Promise<string> {
      const root = await mkdtemp(path.join(tmpdir(), 'canonical-index-'));
      roots.push(root);
      return root;
    }

    async function indexedPackage(root: string, name: string, files: unknown[]): Promise<string> {
      const packageDir = path.join(root, name, 'package');
      await mkdir(packageDir, { recursive: true });
      await writeFile(path.join(packageDir, '.index.json'), JSON.stringify({ files }));
      return packageDir;
    }

    it('names the package that declares a canonical and nothing else', async () => {
      const root = await store();
      await indexedPackage(root, 'holder#1.0.0', [
        { filename: 'ValueSet-account-status.json', resourceType: 'ValueSet', url: ACCOUNT_STATUS },
      ]);
      await indexedPackage(root, 'bystander#1.0.0', [
        { filename: 'ValueSet-other.json', resourceType: 'ValueSet', url: 'http://example.test/ValueSet/other' },
      ]);

      const index = new PackageCanonicalIndex();
      expect([...(await index.packagesFor([root], 'ValueSet', ACCOUNT_STATUS))!]).toEqual(['holder#1.0.0']);
      expect([...(await index.packagesFor([root], 'ValueSet', 'http://example.test/ValueSet/absent'))!]).toEqual([]);
    });

    it('resolves declarations without writing an index by default', async () => {
      vi.stubEnv('RECORDS_PERSIST_TERMINOLOGY_INDEX', undefined);
      const root = await store();
      await indexedPackage(root, 'holder#1.0.0', [
        { filename: 'ValueSet-account-status.json', resourceType: 'ValueSet', url: ACCOUNT_STATUS },
      ]);
      const index = new PackageCanonicalIndex();
      expect(await index.packagesFor([root], 'ValueSet', ACCOUNT_STATUS)).toEqual(new Set(['holder#1.0.0']));
      expect(await readdir(root)).toEqual(['holder#1.0.0']);
    });

    // Callers ask for `url|version`; the index keys on the bare canonical, and
    // missing that made every versioned lookup fall back to a full scan.
    it('answers a versioned canonical from the bare key', async () => {
      const root = await store();
      await indexedPackage(root, 'holder#1.0.0', [
        { filename: 'ValueSet-account-status.json', resourceType: 'ValueSet', url: ACCOUNT_STATUS },
      ]);

      const index = new PackageCanonicalIndex();
      expect([...(await index.packagesFor([root], 'ValueSet', `${ACCOUNT_STATUS}|4.0.1`))!]).toEqual(['holder#1.0.0']);
    });

    it('separates the resource types sharing one canonical', async () => {
      const root = await store();
      await indexedPackage(root, 'holder#1.0.0', [
        { filename: 'CodeSystem-x.json', resourceType: 'CodeSystem', url: 'http://example.test/x' },
      ]);

      const index = new PackageCanonicalIndex();
      expect([...(await index.packagesFor([root], 'CodeSystem', 'http://example.test/x'))!]).toEqual(['holder#1.0.0']);
      expect([...(await index.packagesFor([root], 'ValueSet', 'http://example.test/x'))!]).toEqual([]);
    });

    // A package without `.index.json` held 844 files and most of the cost of a
    // miss, so it is read once here rather than scanned on every lookup.
    it('reads a package that ships no index instead of leaving it opaque', async () => {
      const root = await store();
      await indexedPackage(root, 'indexed#1.0.0', [
        { filename: 'ValueSet-a.json', resourceType: 'ValueSet', url: 'http://example.test/ValueSet/a' },
      ]);
      const bare = path.join(root, 'bare#1.0.0', 'package');
      await mkdir(bare, { recursive: true });
      await writeFile(path.join(bare, 'ValueSet-b.json'), JSON.stringify({ resourceType: 'ValueSet', url: 'http://example.test/ValueSet/b' }));

      const index = new PackageCanonicalIndex();
      expect([...(await index.packagesFor([root], 'ValueSet', 'http://example.test/ValueSet/b'))!]).toEqual(['bare#1.0.0']);
      expect([...(await index.packagesFor([root], 'ValueSet', 'http://example.test/ValueSet/absent'))!]).toEqual([]);
    });

    it('leaves a resource type it does not index to the caller', async () => {
      const root = await store();
      await indexedPackage(root, 'holder#1.0.0', [
        { filename: 'StructureDefinition-p.json', resourceType: 'StructureDefinition', url: 'http://example.test/p' },
      ]);

      const index = new PackageCanonicalIndex();
      expect(await index.packagesFor([root], 'StructureDefinition', 'http://example.test/p')).toBeNull();
    });

    it('answers from the store as it is now, not as it was', async () => {
      const root = await store();
      await indexedPackage(root, 'holder#1.0.0', [
        { filename: 'ValueSet-a.json', resourceType: 'ValueSet', url: 'http://example.test/ValueSet/a' },
      ]);
      const index = new PackageCanonicalIndex();
      expect([...(await index.packagesFor([root], 'ValueSet', 'http://example.test/ValueSet/late'))!]).toEqual([]);

      await indexedPackage(root, 'later#1.0.0', [
        { filename: 'ValueSet-late.json', resourceType: 'ValueSet', url: 'http://example.test/ValueSet/late' },
      ]);
      expect([...(await index.packagesFor([root], 'ValueSet', 'http://example.test/ValueSet/late'))!]).toEqual(['later#1.0.0']);
    });

    // The caller opens the file the index names; without it, well-known filenames
    // were tried in every candidate package and `CodeSystem-v3-ActCode.json` was
    // read eight times, 1.45 MB each, only to compare its url.
    it('names the file and version a package declares', async () => {
      const root = await store();
      await indexedPackage(root, 'holder#1.0.0', [
        {
          filename: 'ValueSet-account-status.json',
          resourceType: 'ValueSet',
          url: ACCOUNT_STATUS,
          version: '4.0.1',
        },
      ]);

      const index = new PackageCanonicalIndex();
      expect(await index.declarationsFor([root], 'ValueSet', `${ACCOUNT_STATUS}|4.0.1`)).toEqual([
        { packageName: 'holder#1.0.0', filename: 'ValueSet-account-status.json', version: '4.0.1' },
      ]);
      expect(await index.declarationsFor([root], 'ValueSet', 'http://example.test/absent')).toEqual([]);
    });

    // The bundled store is reachable through a symlinked second root and the same
    // packages are installed in ~/.fhir/packages, so one declaration was recorded
    // three times — three times the stored file and the same file read three times.
    it('records one declaration per package however many roots reach it', async () => {
      const root = await store();
      await indexedPackage(root, 'holder#1.0.0', [
        { filename: 'ValueSet-a.json', resourceType: 'ValueSet', url: 'http://example.test/ValueSet/a' },
      ]);
      const mirror = path.join(await store(), 'mirror');
      await symlink(root, mirror);

      const index = new PackageCanonicalIndex();
      expect(await index.declarationsFor([root, mirror], 'ValueSet', 'http://example.test/ValueSet/a')).toEqual([
        { packageName: 'holder#1.0.0', filename: 'ValueSet-a.json' },
      ]);
    });

    // Storing the index inside a store used to change the signature that had just
    // been computed, so every process built the index, wrote it, and then rebuilt.
    it('does not invalidate itself by storing the index', async () => {
      vi.stubEnv('RECORDS_PERSIST_TERMINOLOGY_INDEX', 'true');
      const root = await store();
      await indexedPackage(root, 'holder#1.0.0', [
        { filename: 'ValueSet-a.json', resourceType: 'ValueSet', url: 'http://example.test/ValueSet/a' },
      ]);

      const index = new PackageCanonicalIndex();
      await index.packagesFor([root], 'ValueSet', 'http://example.test/ValueSet/a');
      const written = await storedIndexIdentity(root);

      const second = new PackageCanonicalIndex();
      await second.packagesFor([root], 'ValueSet', 'http://example.test/ValueSet/a');
      expect(await storedIndexIdentity(root)).toBe(written);
    });

    async function storedIndexIdentity(root: string): Promise<string> {
      return String((await stat(path.join(root, '.terminology-canonical-index.json'), { bigint: true })).ino);
    }

    // Two installed packages ship `"files": []` beside their resources. Reading
    // that as "declares nothing" hid them from every lookup; the profile walker
    // has always rejected such an index for the same reason.
    it('reads a package whose index leaves its files unnamed', async () => {
      const root = await store();
      const packageDir = path.join(root, 'empty-index#1.0.0', 'package');
      await mkdir(packageDir, { recursive: true });
      await writeFile(path.join(packageDir, '.index.json'), JSON.stringify({ 'index-version': 2, files: [] }));
      await writeFile(path.join(packageDir, 'ValueSet-only-here.json'), JSON.stringify({
        resourceType: 'ValueSet', url: 'http://example.test/ValueSet/only-here', version: '1.0.0',
      }));

      const index = new PackageCanonicalIndex();
      expect(await index.declarationsFor([root], 'ValueSet', 'http://example.test/ValueSet/only-here')).toEqual([
        { packageName: 'empty-index#1.0.0', filename: 'ValueSet-only-here.json', version: '1.0.0' },
      ]);
    });

    it('reports no index for a store that is not there', async () => {
      const index = new PackageCanonicalIndex();
      expect(await index.packagesFor([path.join(tmpdir(), 'canonical-index-absent')], 'ValueSet', ACCOUNT_STATUS)).toBeNull();
    });
  });
});

describe("valueset-package-canonical-index-race", () => {
  const roots: string[] = [], system = 'http://ihe-d.de/CodeSystems/IHEXDStypeCode';
  afterEach(async () => {
    vi.unstubAllEnvs(); vi.restoreAllMocks(); await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
  });
  const barrier = () => {
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; }); return { pending, release };
  };
  async function store(name: string, canonical: string) {
    const root = await fs.mkdtemp(join(tmpdir(), 'records-index-owner-')); roots.push(root);
    const folder = join(root, `${name}#1.0.0`, 'package'); await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(join(folder, 'package.json'), JSON.stringify({ name, version: '1.0.0', fhirVersions: ['4.0.1'] }));
    await fs.writeFile(join(folder, 'CodeSystem-path.json'), JSON.stringify({ resourceType: 'CodeSystem', url: canonical,
      version: '1.0.0', status: 'active', content: 'complete', concept: [{ code: 'PATH' }] }));
    await fs.writeFile(join(folder, '.index.json'), JSON.stringify({ files: [{ resourceType: 'CodeSystem', url: canonical,
      version: '1.0.0', filename: 'CodeSystem-path.json' }] }));
    return root;
  }

  describe('terminology index build ownership', () => {
    it.each([false, true])('persists a mixed-store catalog only with opt-in (%s)', async persist => {
      vi.stubEnv('RECORDS_PERSIST_TERMINOLOGY_INDEX', String(persist));
      const root = await store('image', system), writable = await fs.mkdtemp(join(tmpdir(), 'records-index-writable-')); roots.push(writable);
      const index = new PackageCanonicalIndex();
      expect(await index.declarationsFor([writable, root], 'CodeSystem', system)).toEqual([
        { packageName: 'image#1.0.0', filename: 'CodeSystem-path.json', version: '1.0.0' },
      ]);
      await expect(fs.access(join(root, '.terminology-canonical-index.json'))).rejects.toMatchObject({ code: 'ENOENT' });
      const written = fs.access(join(writable, '.terminology-canonical-index.json'));
      if (persist) await expect(written).resolves.toBeUndefined();
      else await expect(written).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('reuses a prepared immutable root beside a new writable cache without reading its package resources again', async () => {
      const root = await store('image', system), writable = await fs.mkdtemp(join(tmpdir(), 'records-index-writable-')); roots.push(writable);
      const local = join(writable, 'profiles.only#1.0.0', 'package'); await fs.mkdir(local, { recursive: true });
      await fs.writeFile(join(local, 'package.json'), JSON.stringify({ name: 'profiles.only', version: '1.0.0' }));
      expect(await preparePackageCanonicalIndex(root)).toBe(1);
      const read = vi.spyOn(fs, 'readFile');
      const index = new PackageCanonicalIndex();
      expect(await index.declarationsFor([writable, root], 'CodeSystem', system)).toEqual([
        { packageName: 'image#1.0.0', filename: 'CodeSystem-path.json', version: '1.0.0' },
      ]);
      expect(read.mock.calls.some(([file]) => String(file).endsWith('CodeSystem-path.json') || String(file).endsWith('.index.json'))).toBe(false);
      expect(await index.declarationsFor([writable, root], 'CodeSystem', 'https://example.test/missing')).toEqual([]);
    });

    it('invalidates a prepared root after package replacement and detects changes during a leased catalog read', async () => {
      const root = await store('image', system); await preparePackageCanonicalIndex(root);
      await fs.writeFile(join(root, 'image#1.0.0', 'package', 'package.json'), JSON.stringify({ name: 'image', version: '1.0.0', changed: true }));
      const other = 'https://example.test/updated';
      await fs.writeFile(join(root, 'image#1.0.0', 'package', 'CodeSystem-path.json'), JSON.stringify({ resourceType: 'CodeSystem', url: other }));
      await fs.rm(join(root, 'image#1.0.0', 'package', '.index.json'));
      const index = new PackageCanonicalIndex();
      expect(await index.declarationsFor([root], 'CodeSystem', system)).toEqual([]);
      expect(await index.declarationsFor([root], 'CodeSystem', other)).toEqual([
        { packageName: 'image#1.0.0', filename: 'CodeSystem-path.json' },
      ]);
      await expect(withPackageCatalogPreparation(async () => {
        await index.declarationsFor([root], 'CodeSystem', other);
        await fs.mkdir(join(root, 'new#1.0.0'));
      })).rejects.toThrow('profile basis changed');
      const abort = new AbortController(); abort.abort();
      await expect(preparePackageCanonicalIndex(root, abort.signal)).rejects.toThrow();
    });

    it.each(['packages', 'declarations'] as const)('%s does not publish a warm foreign index under a pending new signature', async api => {
      const a = await store('a', 'https://example.test/other'), b = await store('b', system);
      const index = new PackageCanonicalIndex(), entered = barrier(), gate = barrier(), secondSignature = barrier();
      const stat = fs.stat; let completed = 0;
      vi.spyOn(fs, 'stat').mockImplementation(async (...args) => {
        const result = await stat(...args);
        if (String(args[0]) === join(b, 'b#1.0.0') && ++completed === 2) secondSignature.release();
        return result;
      });
      const fingerprint = indexStore.canonicalIndexFingerprint;
      vi.spyOn(indexStore, 'canonicalIndexFingerprint').mockImplementation(async roots => {
        if (roots[0] === b) { entered.release(); await gate.pending; }
        return fingerprint(roots);
      });
      const read = (root: string) => api === 'packages'
        ? index.packagesFor([root], 'CodeSystem', system).then(result => result && [...result])
        : index.declarationsFor([root], 'CodeSystem', system).then(result => result?.map(item => item.packageName));
      expect(await read(a)).toEqual([]);
      const first = read(b); await entered.pending;
      const second = read(b);
      await secondSignature.pending;
      await new Promise<void>(resolve => setImmediate(resolve));
      gate.release();
      expect(await first).toEqual(['b#1.0.0']);
      expect(await second).toEqual(['b#1.0.0']);
    });

    it('orders an alias clear after an already submitted rename to the same physical index', async () => {
      vi.stubEnv('RECORDS_PERSIST_TERMINOLOGY_INDEX', 'true');
      const root = await store('a', system), index = new PackageCanonicalIndex();
      const aliasParent = await fs.mkdtemp(join(tmpdir(), 'records-index-alias-')); roots.push(aliasParent);
      const alias = join(aliasParent, 'mirror'); await fs.symlink(root, alias, 'dir');
      const entered = barrier(), gate = barrier(), rename = fs.rename;
      vi.spyOn(fs, 'rename').mockImplementation(async (source, destination) => {
        if (String(destination) === join(root, '.terminology-canonical-index.json')) { entered.release(); await gate.pending; }
        return rename(source, destination);
      });
      const old = index.packagesFor([root], 'CodeSystem', system); await entered.pending;
      const cleared = index.clearPersisted([alias]);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const state = await Promise.race([cleared.then(() => 'early'), new Promise<string>(resolve => {
          timer = setTimeout(() => resolve('pending'), 50);
        })]);
        gate.release(); await Promise.all([old, cleared]);
        expect(state).toBe('pending');
        await expect(fs.access(join(root, '.terminology-canonical-index.json'))).rejects.toThrow();
      } finally { if (timer) clearTimeout(timer); gate.release(); }
    });

    it('keeps clear authoritative when an earlier build finishes after a new same-signature generation', async () => {
      vi.stubEnv('RECORDS_PERSIST_TERMINOLOGY_INDEX', 'true');
      const root = await store('a', system), index = new PackageCanonicalIndex();
      const entered = barrier(), gate = barrier(), write = indexStore.writeCanonicalIndex;
      let calls = 0;
      vi.spyOn(indexStore, 'writeCanonicalIndex').mockImplementation(async (...args) => {
        if (++calls === 1) { entered.release(); await gate.pending; }
        return write(...args);
      });
      const old = index.packagesFor([root], 'CodeSystem', system); await entered.pending;
      index.clear();
      const folder = join(root, 'a#1.0.0', 'package');
      const other = 'https://example.test/other';
      await fs.writeFile(join(folder, 'CodeSystem-path.json'), JSON.stringify({ resourceType: 'CodeSystem', url: other,
        version: '1.0.0', content: 'complete', concept: [{ code: 'PATH' }] }));
      await fs.writeFile(join(folder, '.index.json'), JSON.stringify({ files: [{ resourceType: 'CodeSystem', url: other,
        version: '1.0.0', filename: 'CodeSystem-path.json' }] }));
      expect([...(await index.packagesFor([root], 'CodeSystem', system))!]).toEqual([]);
      gate.release(); expect([...(await old)!]).toEqual(['a#1.0.0']);
      expect([...(await index.packagesFor([root], 'CodeSystem', system))!]).toEqual([]);
      expect([...(await new PackageCanonicalIndex().packagesFor([root], 'CodeSystem', system))!]).toEqual([]);
    });
  });
});

describe("valueset-package-closure-pin", () => {
  const tempDirs: string[] = [];

  function writePkg(root: string, name: string, version: string, deps: Record<string, string>, files: Record<string, object>): void {
    const dir = join(root, `${name}#${version}`, 'package');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version, fhirVersions: ['4.0.1'], dependencies: deps }));
    for (const [file, content] of Object.entries(files)) {
      writeFileSync(join(dir, file), JSON.stringify(content));
    }
  }

  describe('ValueSetPackageLoader transitive closure resolution', () => {
    afterEach(() => {
      while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
    });

    it('resolves a ValueSet CodeSystem along a multi-hop package dependency closure', async () => {
      const store = mkdtempSync(join(tmpdir(), 'vs-closure-'));
      tempDirs.push(store);

      const csUrl = 'http://hl7.org/fhir/test/CodeSystem/transitive-cs';
      const vsUrl = 'http://hl7.org/fhir/test/ValueSet/transitive-vs';

      writePkg(store, 'example.base', '0.1.0', {}, {
        'CodeSystem-transitive-cs.json': {
          resourceType: 'CodeSystem', url: csUrl, version: '0.1.0', status: 'active', content: 'complete',
          concept: [{ code: 'v1-code' }],
        },
      });
      writePkg(store, 'example.base', '0.2.0', {}, {
        'CodeSystem-transitive-cs.json': {
          resourceType: 'CodeSystem', url: csUrl, version: '0.2.0', status: 'active', content: 'complete',
          concept: [{ code: 'v2-code' }],
        },
      });
      writePkg(store, 'example.mid', '0.1.0', { 'example.base': '0.1.0' }, {});
      writePkg(store, 'example.top', '0.1.0', { 'example.mid': '0.1.0' }, {
        'ValueSet-transitive-vs.json': {
          resourceType: 'ValueSet', url: vsUrl, version: '0.1.0', status: 'active',
          compose: { include: [{ system: csUrl }] },
        },
      });

      const loader = new ValueSetPackageLoader(new ValueSetCache(), new ValueSetPackageResourceAccess([store]));
      const codes = await loader.loadValueSet(vsUrl, 'R4');

      expect(codes).toContain('v1-code');
      expect(codes).not.toContain('v2-code');

      const unenumerable = await loader.getUnenumerableSystemIncludes(vsUrl, 'R4');
      expect(unenumerable).toEqual([]);
      const systems = await loader.getComposeSystems(vsUrl, 'R4');
      expect(systems).toEqual([csUrl]);
      const filters = await loader.getIncludeConceptFilters(vsUrl, 'R4');
      expect(filters).toEqual([]);
    });

    it('pins bindings for an unpackaged derived profile via its packaged baseDefinition provenance', async () => {
      const store = mkdtempSync(join(tmpdir(), 'vs-base-prov-'));
      tempDirs.push(store);

      const vsUrl = 'http://hl7.org/fhir/test/ValueSet/base-prov-vs';
      const baseProfileUrl = 'http://hl7.org/fhir/test/StructureDefinition/base-profile';

      writePkg(store, 'example.dep', '0.1.0', {}, {
        'ValueSet-base-prov-vs.json': {
          resourceType: 'ValueSet', url: vsUrl, version: '0.1.0', status: 'active',
        },
      });
      writePkg(store, 'example.dep', '0.2.0', {}, {
        'ValueSet-base-prov-vs.json': {
          resourceType: 'ValueSet', url: vsUrl, version: '0.2.0', status: 'active',
        },
      });
      writePkg(store, 'example.wrapper', '0.1.0', { 'example.dep': '0.1.0' }, {
        'StructureDefinition-base-profile.json': {
          resourceType: 'StructureDefinition', url: baseProfileUrl, version: '0.1.0', status: 'active',
          kind: 'resource', abstract: false, type: 'Observation',
        },
      });

      const externalChildProfile = {
        url: 'http://hl7.org/fhir/test/StructureDefinition/external-child',
        version: '0.1.0',
        baseDefinition: baseProfileUrl,
      };
      const pinned = await pinBindingToDependencyPins(
        { strength: 'required' as const, valueSet: vsUrl },
        externalChildProfile,
        'R4',
        [store],
      );
      expect(pinned?.valueSet).toBe(`${vsUrl}|0.1.0`);
    });
  });
});

describe("valueset-package-declaration-search", () => {
  const CANONICAL = 'http://terminology.hl7.org/CodeSystem/v3-ActCode';

  describe('resolving a canonical from what packages declare', () => {
    const roots: string[] = [];

    beforeEach(() => clearPackageCanonicalIndex());

    afterEach(async () => {
      clearPackageCanonicalIndex();
      await Promise.all(roots.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
    });

    async function store(): Promise<string> {
      const root = await mkdtemp(path.join(tmpdir(), 'declaration-search-'));
      roots.push(root);
      return root;
    }

    async function packageHolding(
      root: string,
      name: string,
      resource: { filename: string; version?: string; url?: string; content?: string },
    ): Promise<void> {
      const packageDir = path.join(root, name, 'package');
      await mkdir(packageDir, { recursive: true });
      const url = resource.url ?? CANONICAL;
      await writeFile(path.join(packageDir, '.index.json'), JSON.stringify({
        files: [{
          filename: resource.filename,
          resourceType: 'CodeSystem',
          url,
          ...(resource.version ? { version: resource.version } : {}),
        }],
      }));
      await writeFile(path.join(packageDir, resource.filename), JSON.stringify({
        resourceType: 'CodeSystem',
        url,
        ...(resource.version ? { version: resource.version } : {}),
        ...(resource.content ? { content: resource.content } : {}),
      }));
    }

    it('names the declaring file so only that one is opened', async () => {
      const root = await store();
      await packageHolding(root, 'hl7.terminology.r4#6.5.0', {
        filename: 'CodeSystem-v3-ActCode.json', version: '6.5.0',
      });
      await packageHolding(root, 'bystander#1.0.0', {
        filename: 'CodeSystem-other.json', url: 'http://example.test/other',
      });

      const ranked = await rankedDeclarationsForCanonical([root], 'CodeSystem', CANONICAL, '4', undefined);
      expect(ranked!.map(entry => entry.declaration.filename)).toEqual(['CodeSystem-v3-ActCode.json']);
      expect(await readDeclaredResource(ranked!, CANONICAL)).toMatchObject({ version: '6.5.0' });
    });

    it('puts the requested version first', async () => {
      const root = await store();
      await packageHolding(root, 'terminology.old#1.0.0', { filename: 'CodeSystem-a.json', version: '5.0.0' });
      await packageHolding(root, 'terminology.new#1.0.0', { filename: 'CodeSystem-b.json', version: '5.1.0' });

      const ranked = await rankedDeclarationsForCanonical([root], 'CodeSystem', CANONICAL, undefined, '5.1.0');
      expect(ranked![0].declaration.version).toBe('5.1.0');
      expect(await readDeclaredResource(ranked!, CANONICAL, '5.1.0')).toMatchObject({ version: '5.1.0' });
    });

    // A cross-major stand-in turns valid codes into errors; the index rules it
    // out before the file is opened rather than after.
    it('drops a version the request cannot accept', async () => {
      const root = await store();
      await packageHolding(root, 'terminology.r5#1.0.0', { filename: 'CodeSystem-a.json', version: '6.0.0' });

      const ranked = await rankedDeclarationsForCanonical([root], 'CodeSystem', CANONICAL, undefined, '5.0.0');
      expect(ranked).toEqual([]);
    });

    it('reports no answer when a store has no index to read', async () => {
      const absent = path.join(tmpdir(), 'declaration-search-absent');
      expect(await rankedDeclarationsForCanonical([absent], 'CodeSystem', CANONICAL, undefined, undefined)).toBeNull();
    });

    it('passes over a content stub for a newer copy that carries the content', async () => {
      const cdcrec = 'urn:oid:2.16.840.1.113883.6.238';
      const root = await store();
      await packageHolding(root, 'hl7.terminology.r4#6.5.0', {
        filename: 'CodeSystem-CDCREC.json', url: cdcrec, version: '3.0.2', content: 'not-present',
      });
      await packageHolding(root, 'hl7.fhir.us.core#3.1.1', {
        filename: 'CodeSystem-cdcrec.json', url: cdcrec, version: '3.1.1', content: 'complete',
      });
      await packageHolding(root, 'old.copy#1.0.0', {
        filename: 'CodeSystem-cdcrec.json', url: cdcrec, version: '1.2', content: 'complete',
      });

      const ranked = await rankedDeclarationsForCanonical([root], 'CodeSystem', cdcrec, '4', undefined);
      expect(ranked![0].declaration.packageName).toBe('hl7.terminology.r4#6.5.0');
      expect(await readDeclaredResource(ranked!, cdcrec)).toMatchObject({ version: '3.1.1', content: 'complete' });
    });

    it('keeps a stub from the canonical authority over an older complete copy elsewhere', async () => {
      const v2 = 'http://terminology.hl7.org/CodeSystem/v2-0350';
      const root = await store();
      await packageHolding(root, 'hl7.terminology.r4#6.5.0', {
        filename: 'CodeSystem-v2-0350.json', url: v2, version: '2.2.0', content: 'not-present',
      });
      await packageHolding(root, 'hl7.fhir.r4.core#4.0.1', {
        filename: 'CodeSystem-v2-0350.json', url: v2, version: '2.9', content: 'complete',
      });

      const ranked = await rankedDeclarationsForCanonical([root], 'CodeSystem', v2, '4', undefined);
      expect(await readDeclaredResource(ranked!, v2)).toMatchObject({ content: 'not-present' });
    });

    it('skips a declaration whose file no longer parses', async () => {
      const root = await store();
      await packageHolding(root, 'broken#1.0.0', { filename: 'CodeSystem-a.json' });
      await packageHolding(root, 'intact#1.0.0', { filename: 'CodeSystem-b.json', version: '2.0.0' });
      await writeFile(path.join(root, 'broken#1.0.0', 'package', 'CodeSystem-a.json'), '{ not json');

      const ranked = await rankedDeclarationsForCanonical([root], 'CodeSystem', CANONICAL, undefined, undefined);
      expect(await readDeclaredResource(ranked!, CANONICAL)).toMatchObject({ version: '2.0.0' });
    });
  });
});

describe("valueset-package-scan-unreadable", () => {
  describe('scanning a package that cannot be listed', () => {
    const roots: string[] = [];

    beforeEach(() => resetPackageStoreDiagnostics());

    afterEach(async () => {
      vi.restoreAllMocks();
      await Promise.all(roots.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
    });

    // Skipping silently makes a package that cannot be read look like one that
    // holds nothing, and the canonical then resolves from a lower-ranked store
    // or not at all. `package` is a plain file here, so listing it fails with
    // ENOTDIR while the store above it lists fine — no chmod, which a
    // root-owned CI container would not feel.
    it('names the package instead of treating it as empty', async () => {
      const root = await mkdtemp(path.join(tmpdir(), 'valueset-scan-unreadable-'));
      roots.push(root);
      await mkdir(path.join(root, 'broken#1.0.0'), { recursive: true });
      await writeFile(path.join(root, 'broken#1.0.0', 'package'), 'not a directory');
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined as never);

      await expect(findResourceByCanonicalScan(
        [root], 'http://example.test/ValueSet/anything', 'ValueSet',
      )).resolves.toBeNull();

      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('treated as empty'),
        expect.objectContaining({ failureCode: 'ENOTDIR' }),
      );
    });

    it('stays silent for a package directory that simply holds nothing', async () => {
      const root = await mkdtemp(path.join(tmpdir(), 'valueset-scan-empty-'));
      roots.push(root);
      await mkdir(path.join(root, 'empty#1.0.0', 'package'), { recursive: true });
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined as never);

      await expect(findResourceByCanonicalScan(
        [root], 'http://example.test/ValueSet/anything', 'ValueSet',
      )).resolves.toBeNull();

      expect(warn).not.toHaveBeenCalled();
    });
  });
});
