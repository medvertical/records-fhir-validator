import { createHash } from 'node:crypto';
import { promises as fs, readFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createValidationCanonicalAliasContext, withValidationCanonicalAliases } from '../../core/structure-definition-types';
import { setProfileSource, type ProfileSourceContext } from '../../persistence';
import { ValueSetCache } from '../valueset-cache';
import { ValueSetPackageLoader } from '../valueset-package-loader';
import { ValueSetPackageResourceAccess } from '../valueset-package-resource-access';
import { clearPackageCanonicalIndex, packageMatchesMajor } from '../valueset-package-search';
import { versionedCacheKey, type CodeSystem, type ValueSet } from '../valueset-types.js';
import { ValueSetValidator } from '../valueset-validator';

describe("valueset-package-example-folders", () => {
  // CPG ships the code systems its examples use (chf-codes) in package/example
  // only; the reference validator loads that folder with the package.
  const CHF_CODES = 'http://hl7.org/fhir/uv/cpg/CodeSystem/chf-codes';
  const roots: string[] = [];

  async function storeWith(files: Record<string, unknown>): Promise<string> {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'records-example-folder-'));
    roots.push(root);
    for (const [file, content] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await fs.writeFile(path.join(root, file), JSON.stringify(content));
    }
    return root;
  }

  const chfCodes = {
    resourceType: 'CodeSystem', url: CHF_CODES, version: '1.0.0', content: 'complete',
    concept: [{ code: 'egfr', display: 'eGFR' }],
  };

  describe('terminology in a package example folder', () => {
    afterEach(async () => {
      await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
    });

    it('resolves a code system that only an example folder defines', async () => {
      const root = await storeWith({
        'hl7.fhir.uv.cpg#1.0.0/package/.index.json': { 'index-version': 2, files: [] },
        'hl7.fhir.uv.cpg#1.0.0/package/example/.index.json': {
          'index-version': 2,
          files: [{ filename: 'CodeSystem-chf-codes.json', resourceType: 'CodeSystem', id: 'chf-codes', url: CHF_CODES }],
        },
        'hl7.fhir.uv.cpg#1.0.0/package/example/CodeSystem-chf-codes.json': chfCodes,
      });
      const loader = new ValueSetPackageLoader(new ValueSetCache(), new ValueSetPackageResourceAccess([root]));

      await expect(loader.loadCodeSystem(CHF_CODES)).resolves.toMatchObject({ url: CHF_CODES, version: '1.0.0' });
    });

    it('prefers a package root that declares the canonical', async () => {
      const root = await storeWith({
        'hl7.fhir.uv.cpg#1.0.0/package/.index.json': {
          'index-version': 2,
          files: [{ filename: 'CodeSystem-chf-codes.json', resourceType: 'CodeSystem', id: 'chf-codes', url: CHF_CODES, version: '2.0.0' }],
        },
        'hl7.fhir.uv.cpg#1.0.0/package/CodeSystem-chf-codes.json': { ...chfCodes, version: '2.0.0' },
        'hl7.fhir.uv.cpg#1.0.0/package/example/.index.json': {
          'index-version': 2,
          files: [{ filename: 'CodeSystem-chf-codes.json', resourceType: 'CodeSystem', id: 'chf-codes', url: CHF_CODES }],
        },
        'hl7.fhir.uv.cpg#1.0.0/package/example/CodeSystem-chf-codes.json': chfCodes,
      });
      const loader = new ValueSetPackageLoader(new ValueSetCache(), new ValueSetPackageResourceAccess([root]));

      await expect(loader.loadCodeSystem(CHF_CODES)).resolves.toMatchObject({ version: '2.0.0' });
    });
  });
});

describe("valueset-package-loader-deep", () => {
  const examplePredecessorSystem = 'https://example.test/CodeSystem/predecessor';
  const exampleCurrentSystem = 'https://example.test/CodeSystem/current';

  const originalPackageCachePath = process.env.FHIR_PACKAGE_CACHE_PATH;

  afterEach(() => {
      if (originalPackageCachePath === undefined) {
          delete process.env.FHIR_PACKAGE_CACHE_PATH;
      } else {
          process.env.FHIR_PACKAGE_CACHE_PATH = originalPackageCachePath;
      }
  });

  function makeLoader(
      codeSystems: Record<string, CodeSystem>,
      valueSets: Record<string, ValueSet> = {},
  ): ValueSetPackageLoader {
      const loader = new ValueSetPackageLoader();
      // Replace package lookups with in-memory stubs
      (loader as any).loadCodeSystem = vi.fn(async (url: string) => codeSystems[url] ?? null);
      (loader as any).loadValueSetResource = vi.fn(async (url: string) =>
          valueSets[url] ?? null,
      );
      return loader;
  }

  function makePackageLoader(
      root: string,
      cache: ValueSetCache = new ValueSetCache(),
  ): ValueSetPackageLoader {
      return new ValueSetPackageLoader(cache, new ValueSetPackageResourceAccess([root]));
  }

  describe('ValueSetPackageLoader.extractCodesFromValueSet — deep expansion', () => {
      const baseSystem: CodeSystem = {
          resourceType: 'CodeSystem',
          url: 'http://example.org/cs',
          content: 'complete',
          concept: [
              {
                  code: 'animal',
                  concept: [
                      {
                          code: 'mammal',
                          concept: [
                              { code: 'cat' },
                              { code: 'dog' },
                          ],
                      },
                      { code: 'bird' },
                  ],
              },
              { code: 'plant' },
          ],
      };

      let loader: ValueSetPackageLoader;

      beforeEach(() => {
          loader = makeLoader({ [baseSystem.url]: baseSystem });
      });

      it('flattens pre-expanded expansion.contains (hierarchical)', async () => {
          const vs: ValueSet = {
              resourceType: 'ValueSet',
              url: 'http://example.org/vs/pre-expanded',
              status: 'active',
              expansion: {
                  contains: [
                      {
                          system: 'http://example.org/cs',
                          code: 'animal',
                          contains: [
                              { system: 'http://example.org/cs', code: 'mammal' },
                              { system: 'http://example.org/cs', code: 'bird' },
                          ],
                      },
                  ],
              },
          };

          const codes = await loader.extractCodesFromValueSet(vs);
          expect(codes).toContain('animal');
          expect(codes).toContain('mammal');
          expect(codes).toContain('bird');
          expect(codes).toContain('http://example.org/cs|animal');
      });

      it('includes every code from a system when only the system is listed', async () => {
          const vs: ValueSet = {
              resourceType: 'ValueSet',
              url: 'http://example.org/vs/all',
              status: 'active',
              compose: {
                  include: [{ system: 'http://example.org/cs' }],
              },
          };

          const codes = await loader.extractCodesFromValueSet(vs);
          expect(codes).toContain('cat');
          expect(codes).toContain('dog');
          expect(codes).toContain('mammal');
          expect(codes).toContain('animal');
          expect(codes).toContain('plant');
      });

      it('applies exclude to remove codes from the result', async () => {
          const vs: ValueSet = {
              resourceType: 'ValueSet',
              url: 'http://example.org/vs/no-plant',
              status: 'active',
              compose: {
                  include: [{ system: 'http://example.org/cs' }],
                  exclude: [
                      {
                          system: 'http://example.org/cs',
                          concept: [{ code: 'plant' }],
                      },
                  ],
              },
          };

          const codes = await loader.extractCodesFromValueSet(vs);
          expect(codes).toContain('animal');
          expect(codes).not.toContain('plant');
          expect(codes).not.toContain('http://example.org/cs|plant');
      });

      it('follows include.valueSet references recursively', async () => {
          const child: ValueSet = {
              resourceType: 'ValueSet',
              url: 'http://example.org/vs/mammals',
              status: 'active',
              compose: {
                  include: [
                      {
                          system: 'http://example.org/cs',
                          concept: [{ code: 'cat' }, { code: 'dog' }],
                      },
                  ],
              },
          };

          const parent: ValueSet = {
              resourceType: 'ValueSet',
              url: 'http://example.org/vs/animals',
              status: 'active',
              compose: {
                  include: [
                      {
                          valueSet: ['http://example.org/vs/mammals'],
                      },
                  ],
              },
          };

          const localLoader = makeLoader(
              { [baseSystem.url]: baseSystem },
              { 'http://example.org/vs/mammals': child },
          );
          const codes = await localLoader.extractCodesFromValueSet(parent);
          expect(codes).toContain('cat');
          expect(codes).toContain('dog');
      });

      it('stops on a composition cycle instead of looping forever', async () => {
          const vsA: ValueSet = {
              resourceType: 'ValueSet',
              url: 'http://example.org/vs/a',
              status: 'active',
              compose: {
                  include: [{ valueSet: ['http://example.org/vs/b'] }],
              },
          };
          const vsB: ValueSet = {
              resourceType: 'ValueSet',
              url: 'http://example.org/vs/b',
              status: 'active',
              compose: {
                  include: [
                      { valueSet: ['http://example.org/vs/a'] },
                      {
                          system: 'http://example.org/cs',
                          concept: [{ code: 'cat' }],
                      },
                  ],
              },
          };

          const localLoader = makeLoader(
              { [baseSystem.url]: baseSystem },
              {
                  'http://example.org/vs/a': vsA,
                  'http://example.org/vs/b': vsB,
              },
          );

          const codes = await localLoader.extractCodesFromValueSet(vsA);
          expect(codes).toContain('cat');
          // Cycle should be detected — does not crash
      });

      it('stops at MAX_COMPOSITION_DEPTH on deeply-nested non-cyclic trees', async () => {
          // Build a linear A → B → C → ... chain 25 levels deep. The depth
          // limit is 20 so the last 5 levels should be unreachable. The call
          // must still complete without blowing the stack, and codes from
          // levels 0..19 must be present.
          const vsList: ValueSet[] = [];
          for (let i = 0; i < 25; i++) {
              const next =
                  i < 24
                      ? { valueSet: [`http://example.org/vs/level-${i + 1}`] }
                      : {
                            system: 'http://example.org/cs',
                            concept: [{ code: 'leaf-deep' }],
                        };
              vsList.push({
                  resourceType: 'ValueSet',
                  url: `http://example.org/vs/level-${i}`,
                  status: 'active',
                  compose: { include: [next] },
              });
          }

          const byUrl: Record<string, ValueSet> = {};
          for (const vs of vsList) byUrl[vs.url] = vs;

          const localLoader = makeLoader(
              { [baseSystem.url]: baseSystem },
              byUrl,
          );

          // Must not throw — the depth limit guards stack overflow
          await expect(
              localLoader.extractCodesFromValueSet(vsList[0]),
          ).resolves.toBeDefined();
      });

      it('applies concept is-a filter to include descendants', async () => {
          const vs: ValueSet = {
              resourceType: 'ValueSet',
              url: 'http://example.org/vs/mammals-only',
              status: 'active',
              compose: {
                  include: [
                      {
                          system: 'http://example.org/cs',
                          filter: [
                              { property: 'concept', op: 'is-a', value: 'mammal' },
                          ],
                      },
                  ],
              },
          };

          const codes = await loader.extractCodesFromValueSet(vs);
          expect(codes).toContain('mammal');
          expect(codes).toContain('cat');
          expect(codes).toContain('dog');
          expect(codes).not.toContain('bird');
          expect(codes).not.toContain('plant');
      });

      it('applies concept = filter to include exactly one code', async () => {
          const vs: ValueSet = {
              resourceType: 'ValueSet',
              url: 'http://example.org/vs/cat-only',
              status: 'active',
              compose: {
                  include: [
                      {
                          system: 'http://example.org/cs',
                          filter: [
                              { property: 'concept', op: '=', value: 'cat' },
                          ],
                      },
                  ],
              },
          };

          const codes = await loader.extractCodesFromValueSet(vs);
          expect(codes).toContain('cat');
          expect(codes).not.toContain('dog');
          expect(codes).not.toContain('mammal');
      });

      it('applies concept descendent-of filter (excludes the root)', async () => {
          const vs: ValueSet = {
              resourceType: 'ValueSet',
              url: 'http://example.org/vs/under-mammal',
              status: 'active',
              compose: {
                  include: [
                      {
                          system: 'http://example.org/cs',
                          filter: [
                              { property: 'concept', op: 'descendent-of', value: 'mammal' },
                          ],
                      },
                  ],
              },
          };

          const codes = await loader.extractCodesFromValueSet(vs);
          expect(codes).toContain('cat');
          expect(codes).toContain('dog');
          expect(codes).not.toContain('mammal');
      });
  });

  describe('ValueSetPackageLoader.extractCodesFromCodeSystem — supplements', () => {
      it('returns an empty array for supplement CodeSystems', () => {
          const loader = new ValueSetPackageLoader();
          const supplement: CodeSystem = {
              resourceType: 'CodeSystem',
              url: 'http://example.org/cs-supplement',
              content: 'supplement',
              supplements: 'http://example.org/cs',
              concept: [{ code: 'dog' }],
          };

          const codes = loader.extractCodesFromCodeSystem(supplement);
          expect(codes).toEqual([]);
      });

      it('extracts hierarchical codes from a complete CodeSystem', () => {
          const loader = new ValueSetPackageLoader();
          const cs: CodeSystem = {
              resourceType: 'CodeSystem',
              url: 'http://example.org/cs',
              content: 'complete',
              concept: [
                  {
                      code: 'a',
                      concept: [
                          {
                              code: 'b',
                              concept: [{ code: 'c' }],
                          },
                      ],
                  },
              ],
          };
          const codes = loader.extractCodesFromCodeSystem(cs);
          expect(codes).toEqual(['a', 'b', 'c']);
      });
  });

  describe('ValueSetPackageLoader canonical package scan', () => {
      it('expands literal home placeholders in FHIR_PACKAGE_CACHE_PATH', () => {
          process.env.FHIR_PACKAGE_CACHE_PATH = '$HOME/.fhir/packages';

          const loader = new ValueSetPackageLoader();

          // The user cache is a supplemental fallback and must rank last so
          // resolution never depends on local download history.
          const directories = loader.getPackageDirectories();
          expect(directories[directories.length - 1]).toBe(path.join(os.homedir(), '.fhir', 'packages'));
      });

      it('loads ValueSets and CodeSystems whose filenames do not match the canonical suffix', async () => {
          const root = await fs.mkdtemp(path.join(os.tmpdir(), 'valueset-package-loader-'));
          const packageDir = path.join(root, 'example.fhir#1.0.0', 'package');
          await fs.mkdir(packageDir, { recursive: true });

          const codeSystem: CodeSystem = {
              resourceType: 'CodeSystem',
              url: 'urn:oid:1.2.3',
              content: 'complete',
              concept: [{ code: 'valid' }],
          };
          const valueSet: ValueSet = {
              resourceType: 'ValueSet',
              url: 'https://example.org/fhir/ValueSet/canonical-name',
              status: 'active',
              compose: {
                  include: [{ system: 'urn:oid:1.2.3' }],
              },
          };

          await fs.writeFile(
              path.join(packageDir, 'CodeSystem-FriendlyName.json'),
              JSON.stringify(codeSystem),
          );
          await fs.writeFile(
              path.join(packageDir, 'ValueSet-FriendlyName.json'),
              JSON.stringify(valueSet),
          );

          const loader = makePackageLoader(root);

          const codes = await loader.loadValueSet('https://example.org/fhir/ValueSet/canonical-name');

          expect(codes).toContain('urn:oid:1.2.3|valid');
          expect(codes).toContain('valid');
      });

      it('caches loaded CodeSystems under both FHIR-version and canonical keys', async () => {
          const root = await fs.mkdtemp(path.join(os.tmpdir(), 'valueset-package-loader-'));
          const packageDir = path.join(root, 'kbv.ita.eau#1.1.0', 'package');
          await fs.mkdir(packageDir, { recursive: true });

          const canonical = 'https://fhir.kbv.de/CodeSystem/KBV_CS_FOR_Section_Type';
          const codeSystem: CodeSystem & { status: 'active' } = {
              resourceType: 'CodeSystem',
              url: canonical,
              status: 'active',
              content: 'complete',
              concept: [{ code: 'Patient' }],
          };

          await fs.writeFile(
              path.join(packageDir, 'KBV_CS_FOR_Section_Type.json'),
              JSON.stringify(codeSystem),
          );

          const cache = new ValueSetCache();
          const loader = makePackageLoader(root, cache);

          await expect(loader.loadCodeSystem(canonical, '4')).resolves.toMatchObject({
              url: canonical,
          });
          expect(cache.sourceContexts.run('R4', () => cache.getCodeSystem(versionedCacheKey(canonical, undefined, 'R4')))).toMatchObject({ url: canonical });
          expect(cache.sourceContexts.run('R4', () => cache.getCodeSystem(canonical))).toMatchObject({ url: canonical });
          expect(cache.sourceContexts.run('R4', () => cache.getCodeSystemFile(canonical))).toMatchObject({ url: canonical });
      });

      it('loads a CodeSystem through an explicitly configured predecessor canonical', async () => withValidationCanonicalAliases(createValidationCanonicalAliasContext({
          codeSystems: { [examplePredecessorSystem]: exampleCurrentSystem },
      }), async () => {
          const root = await fs.mkdtemp(path.join(os.tmpdir(), 'valueset-package-loader-'));
          const packageDir = path.join(root, 'example.profiles.r4#1.0.0', 'package');
          await fs.mkdir(packageDir, { recursive: true });

          const predecessor =
              examplePredecessorSystem;
          const current =
              exampleCurrentSystem;
          await fs.writeFile(
              path.join(packageDir, 'CodeSystem-current.json'),
              JSON.stringify({
                  resourceType: 'CodeSystem',
                  url: current,
                  status: 'active',
                  content: 'complete',
                  concept: [{ code: 'N', display: 'neoadjuvant' }],
              } satisfies CodeSystem & { status: 'active' }),
          );

          const cache = new ValueSetCache();
          const loader = makePackageLoader(root, cache);

          await expect(loader.loadCodeSystem(predecessor, '4')).resolves.toMatchObject({
              url: current,
              concept: [{ code: 'N', display: 'neoadjuvant' }],
          });
          expect(cache.sourceContexts.run('R4', () => cache.getCodeSystem(predecessor))).toMatchObject({ url: current });
          expect(cache.sourceContexts.run('R4', () => cache.getCodeSystem(current))).toMatchObject({ url: current });
      }));

      it('does not let a negative CodeSystem cache entry hide a later package match', async () => {
          const root = await fs.mkdtemp(path.join(os.tmpdir(), 'valueset-package-loader-'));
          const packageDir = path.join(root, 'kbv.ita.eau#1.1.0', 'package');
          await fs.mkdir(packageDir, { recursive: true });

          const canonical = 'https://fhir.kbv.de/CodeSystem/KBV_CS_EAU_AU_Type';
          const codeSystem: CodeSystem & { status: 'active' } = {
              resourceType: 'CodeSystem',
              url: canonical,
              status: 'active',
              content: 'complete',
              concept: [{ code: 'ERST' }],
          };

          await fs.writeFile(
              path.join(packageDir, 'KBV_CS_EAU_AU_Type.json'),
              JSON.stringify(codeSystem),
          );

          const cache = new ValueSetCache();
          cache.setCodeSystemFile(`${canonical}|fhir4`, null);

          const loader = makePackageLoader(root, cache);

          await expect(loader.loadCodeSystem(canonical, '4')).resolves.toMatchObject({
              url: canonical,
              concept: [{ code: 'ERST' }],
          });
          expect(cache.sourceContexts.run('R4', () => cache.getCodeSystemFile(versionedCacheKey(canonical, undefined, 'R4')))).toMatchObject({ url: canonical });
      });

      it('single-flights concurrent misses and reuses its negative lookup', async () => {
          const cache = new ValueSetCache();
          const packageResources = new ValueSetPackageResourceAccess([]);
          const loader = new ValueSetPackageLoader(cache, packageResources);
          const findDirect = vi.spyOn(packageResources, 'findInPackages').mockResolvedValue(null);
          const findCanonical = vi.spyOn(packageResources, 'findByCanonicalScan').mockResolvedValue(null);
          const canonical = 'https://example.org/fhir/CodeSystem/missing';

          await Promise.all([
              loader.loadCodeSystem(canonical, '4'),
              loader.loadCodeSystem(canonical, '4'),
              loader.loadCodeSystem(canonical, '4'),
          ]);
          await loader.loadCodeSystem(canonical, '4');

          expect(findDirect).toHaveBeenCalledTimes(1);
          expect(findCanonical).toHaveBeenCalledTimes(1);
      });

      it('prefers the newest package version when multiple packages share a canonical URL', async () => {
          const root = await fs.mkdtemp(path.join(os.tmpdir(), 'valueset-package-loader-'));
          const canonical = 'https://example.org/fhir/ValueSet/shared';

          const olderPackage = path.join(root, 'example.fhir#2025.0.1', 'package');
          const newerPackage = path.join(root, 'example.fhir#2026.0.1', 'package');
          await fs.mkdir(olderPackage, { recursive: true });
          await fs.mkdir(newerPackage, { recursive: true });

          await fs.writeFile(
              path.join(olderPackage, 'ValueSet-shared.json'),
              JSON.stringify({
                  resourceType: 'ValueSet',
                  url: canonical,
                  status: 'active',
                  compose: {
                      include: [{
                          system: 'urn:oid:1.2.3',
                          concept: [{ code: 'old' }],
                      }],
                  },
              } satisfies ValueSet),
          );
          await fs.writeFile(
              path.join(newerPackage, 'ValueSet-shared.json'),
              JSON.stringify({
                  resourceType: 'ValueSet',
                  url: canonical,
                  status: 'active',
                  compose: {
                      include: [{
                          system: 'https://example.org/fhir/CodeSystem/current',
                          concept: [{ code: 'new' }],
                      }],
                  },
              } satisfies ValueSet),
          );

          const loader = makePackageLoader(root);

          const codes = await loader.loadValueSet(canonical);

          expect(codes).toContain('https://example.org/fhir/CodeSystem/current|new');
          expect(codes).toContain('new');
          expect(codes).not.toContain('urn:oid:1.2.3|old');
      });

      it('uses canonical scan for nested ValueSet includes whose filenames do not match the canonical suffix', async () => {
          const root = await fs.mkdtemp(path.join(os.tmpdir(), 'valueset-package-loader-'));
          const packageDir = path.join(root, 'example.fhir#1.0.0', 'package');
          await fs.mkdir(packageDir, { recursive: true });

          const nestedCanonical = 'https://example.org/fhir/ValueSet/nested-canonical-name';
          const parentCanonical = 'https://example.org/fhir/ValueSet/parent';

          await fs.writeFile(
              path.join(packageDir, 'ValueSet-parent.json'),
              JSON.stringify({
                  resourceType: 'ValueSet',
                  url: parentCanonical,
                  status: 'active',
                  compose: {
                      include: [{ valueSet: [nestedCanonical] }],
                  },
              } satisfies ValueSet),
          );
          await fs.writeFile(
              path.join(packageDir, 'ValueSet-FriendlyNestedName.json'),
              JSON.stringify({
                  resourceType: 'ValueSet',
                  url: nestedCanonical,
                  status: 'active',
                  compose: {
                      include: [{
                          system: 'http://loinc.org',
                          concept: [{ code: '77606-2' }],
                      }],
                  },
              } satisfies ValueSet),
          );

          const loader = makePackageLoader(root);

          const codes = await loader.loadValueSet(parentCanonical);

          expect(codes).toContain('http://loinc.org|77606-2');
          expect(codes).toContain('77606-2');
      });
  });
});

describe("valueset-package-loader-fhir-context", () => {
  const fixtureUrl = new URL('./fixtures/fhir-publication-context/', import.meta.url);
  const metadata = JSON.parse(readFileSync(new URL('metadata-manifest.json', fixtureUrl), 'utf8')) as {
    entries: Array<{ id: string; file: string; sha256: string; packageDirectory: string; packageVersion: string;
      fhirVersions: string[]; codeSystemBusinessVersion: string; conceptCodes: string[] }>;
  };
  const definitions = new Map(metadata.entries.map(entry => [entry.id,
    JSON.parse(readFileSync(new URL(entry.file, fixtureUrl), 'utf8')) as CodeSystem]));
  const canonical = 'https://example.test/ValueSet/publication-context';
  const system = 'http://hl7.org/fhir/encounter-status';
  const roots: string[] = [];
  const wrapper = (version = '2026.1.0', include: { system: string; version?: string } = { system }): ValueSet => ({
    resourceType: 'ValueSet', url: canonical, version, status: 'active', compose: { include: [include] },
  });

  async function put(root: string, packageDirectory: string, filename: string, resource: unknown): Promise<void> {
    const directory = path.join(root, packageDirectory, 'package');
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, filename), JSON.stringify(resource));
  }

  async function harness(valueSet: ValueSet = wrapper(), systems = ['r4', 'r5', 'tho']) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'records-fhir-context-'));
    roots.push(root);
    for (const id of systems) {
      const entry = metadata.entries.find(candidate => candidate.id === id)!;
      const resource = definitions.get(id)!;
      await put(root, entry.packageDirectory, `CodeSystem-${resource.url.split('/').pop()}.json`, resource);
    }
    await put(root, 'example.context#1.0.0', 'ValueSet-publication-context.json', valueSet);
    const cache = new ValueSetCache();
    const access = new ValueSetPackageResourceAccess([root]);
    const loader = new ValueSetPackageLoader(cache, access);
    return { root, cache, access, loader, valueSet };
  }

  const qualifiedCodes = (definition: CodeSystem) => (definition.concept ?? []).map(concept => `${definition.url}|${concept.code}`);
  const actualQualified = (codes: string[] | null) => (codes ?? []).filter(code => code.includes('|')).sort();
  const expectedQualified = (id: string) => qualifiedCodes(definitions.get(id)!).sort();

  afterEach(async () => {
    vi.restoreAllMocks();
    clearPackageCanonicalIndex();
    await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
  });

  describe('FHIR publication context is independent of terminology business versions', () => {
    it.each(metadata.entries)('pins original $id CodeSystem bytes and publication metadata', entry => {
      const bytes = readFileSync(new URL(entry.file, fixtureUrl));
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(entry.sha256);
      expect(definitions.get(entry.id)?.version).toBe(entry.codeSystemBusinessVersion);
      expect((definitions.get(entry.id)?.concept ?? []).map(concept => concept.code)).toEqual(entry.conceptCodes);
      expect(entry.fhirVersions).toEqual(entry.id === 'r5' ? ['5.0.0'] : ['4.0.1']);
      if (entry.id === 'tho') {
        expect(entry.packageVersion).toBe('7.2.0');
        expect(entry.codeSystemBusinessVersion).toBe('2.0.0');
      }
    });

    it.each(['4.0.1', '5.0.0', '2026.1.0'].flatMap(businessVersion =>
      (['R4', 'R5'] as const).flatMap(fhirVersion => ['codes', 'resource-first'].map(entry =>
        ({ businessVersion, fhirVersion, entry }))),
    ))('uses $fhirVersion context for business $businessVersion through $entry cold and warm paths', async row => {
      const { loader, access, cache } = await harness(wrapper(row.businessVersion));
      const requested = `${canonical}|${row.businessVersion}`;
      const resourceCalls = vi.spyOn(access, 'findResource');
      const codeCalls = vi.spyOn(loader, 'loadCodeSystem');
      if (row.entry === 'resource-first') {
        expect((await loader.loadValueSetResource(requested, row.fhirVersion))?.version).toBe(row.businessVersion);
      }
      for (let warm = 0; warm < 2; warm++) {
        expect(actualQualified(await loader.loadValueSet(requested, row.fhirVersion)))
          .toEqual(expectedQualified(row.fhirVersion === 'R4' ? 'r4' : 'r5'));
      }
      expect(resourceCalls.mock.calls.find(call => call[2] === 'ValueSet')?.slice(3))
        .toEqual([row.fhirVersion === 'R4' ? '4' : '5', row.businessVersion]);
      expect(codeCalls).toHaveBeenCalledWith(system, row.fhirVersion === 'R4' ? '4' : '5', undefined);
      expect(cache.sourceContexts.run(row.fhirVersion, () => cache.getValueSetFile(versionedCacheKey(canonical, row.businessVersion, row.fhirVersion))?.version)).toBe(row.businessVersion);
    });

    it.each(['4.0.1', '5.0.0', '2026.1.0'])('keeps publication preference unset without context for business %s', async version => {
      const { loader, access } = await harness(wrapper(version));
      const resourceCalls = vi.spyOn(access, 'findResource');
      const codeCalls = vi.spyOn(loader, 'loadCodeSystem');
      expect(actualQualified(await loader.loadValueSet(`${canonical}|${version}`))).toEqual(expectedQualified('r5'));
      expect(resourceCalls.mock.calls.find(call => call[2] === 'ValueSet')?.slice(3)).toEqual([undefined, version]);
      expect(codeCalls).toHaveBeenCalledWith(system, undefined, undefined);
    });

    it.each((['R4', 'R5'] as const).flatMap(sourceVersion => [false, true].map(explicit => ({ sourceVersion, explicit }))))(
      'uses native source $sourceVersion context, with explicit override $explicit', async ({ sourceVersion, explicit }) => {
        const { loader } = await harness();
        loader.setSourceContext({ organizationId: 73, fhirVersion: sourceVersion });
        const effective = explicit ? sourceVersion === 'R4' ? 'R5' : 'R4' : sourceVersion;
        const fhirVersion = explicit ? effective : undefined;
        const calls = vi.spyOn(loader, 'loadCodeSystem');
        expect(actualQualified(await loader.loadValueSet(`${canonical}|2026.1.0`, fhirVersion)))
          .toEqual(expectedQualified(effective === 'R4' ? 'r4' : 'r5'));
        expect(calls).toHaveBeenCalledWith(system, effective === 'R4' ? '4' : '5', undefined);
      },
    );

    it.each((['4.0.1', '5.0.0'] as const).flatMap(includeVersion => [false, true].map(piped => ({ includeVersion, piped }))))(
      'retains explicit CodeSystem $includeVersion with piped include $piped under opposite publication context', async ({ includeVersion, piped }) => {
        const fhirVersion = includeVersion === '4.0.1' ? 'R5' : 'R4';
        const include = piped ? { system: `${system}|${includeVersion}` } : { system, version: includeVersion };
        const { loader } = await harness(wrapper('2026.1.0', include));
        const calls = vi.spyOn(loader, 'loadCodeSystem');
        expect(actualQualified(await loader.loadValueSet(`${canonical}|2026.1.0`, fhirVersion)))
          .toEqual(expectedQualified(includeVersion === '4.0.1' ? 'r4' : 'r5'));
        expect(calls).toHaveBeenCalledWith(system, fhirVersion === 'R4' ? '4' : '5', includeVersion);
      },
    );

    it('uses genuine THO business version2.0.0 independently of its R4 publication and package7.2.0', async () => {
      const tho = definitions.get('tho')!;
      const { loader } = await harness(wrapper('2026.1.0', { system: tho.url, version: '2.0.0' }));
      const calls = vi.spyOn(loader, 'loadCodeSystem');
      expect(actualQualified(await loader.loadValueSet(`${canonical}|2026.1.0`, 'R4'))).toEqual(expectedQualified('tho'));
      expect(calls).toHaveBeenCalledWith(tho.url, '4', '2.0.0');
      expect((await loader.loadCodeSystem(tho.url, '4', '2.0.0'))?.version).toBe('2.0.0');
    });

    it.each([
      { code: 'finished', available: true, expected: 'valid' },
      { code: 'completed', available: true, expected: 'invalid' },
      { code: 'finished', available: false, expected: 'unverified' },
    ])('keeps required binding $code availability $available as $expected', async ({ code, available, expected }) => {
      const { root } = await harness(wrapper(), available ? ['r4'] : []);
      const validator = new ValueSetValidator(undefined, undefined, [root]);
      validator.setResolutionConfig({ strategy: 'local-only', serverDelegation: {
        expandValueSets: false, validateCodes: false, cacheResults: false, cacheTTLSeconds: 0,
      } });
      expect(await validator.resolveCodeMembership(code, system, `${canonical}|2026.1.0`, 'R4')).toBe(expected);
    });

    it('counts the declared expansion total using the supplied FHIR context', async () => {
      const valueSet = { ...wrapper(), expansion: { total: 9 } };
      const { loader } = await harness(valueSet, ['r4']);
      expect(await loader.hasIncompleteExpansion(`${canonical}|2026.1.0`, 'R4')).toBe(false);
    });

    it.each(['R4', 'R5'] as const)('preserves %s context across nested ValueSet composition', async fhirVersion => {
      const parent: ValueSet = { ...wrapper(), compose: { include: [{ valueSet: [`${canonical}-child|2040.1.0`] }] } };
      const { loader, root } = await harness(parent);
      await put(root, 'example.context#1.0.0', 'ValueSet-publication-context-child.json',
        { ...wrapper('2040.1.0'), url: `${canonical}-child` });
      const calls = vi.spyOn(loader, 'loadCodeSystem');
      expect(actualQualified(await loader.loadValueSet(`${canonical}|2026.1.0`, fhirVersion)))
        .toEqual(expectedQualified(fhirVersion === 'R4' ? 'r4' : 'r5'));
      expect(calls).toHaveBeenCalledWith(system, fhirVersion === 'R4' ? '4' : '5', undefined);
    });

    it('retains intentional same-business-major ValueSet and CodeSystem fallback', async () => {
      const { loader, cache } = await harness(wrapper(), ['r4']);
      const requested = `${canonical}|2026.1.9`;
      expect((await loader.loadValueSetResource(requested, 'R4'))?.version).toBe('2026.1.0');
      expect(cache.sourceContexts.run('R4', () => cache.getValueSetFile(versionedCacheKey(canonical, '2026.1.9', 'R4'))?.version)).toBe('2026.1.0');
      expect(actualQualified(await loader.loadValueSet(requested, 'R4'))).toEqual(expectedQualified('r4'));
      expect((await loader.loadCodeSystem(system, '4', '4.0.9'))?.version).toBe('4.0.1');
    });

    it('keeps cross-business-major absence unverified', async () => {
      const { loader, root } = await harness(wrapper(), ['r4']);
      expect(await loader.loadValueSetResource(`${canonical}|2027.1.0`, 'R4')).toBeNull();
      const validator = new ValueSetValidator(undefined, undefined, [root]);
      validator.setResolutionConfig({ strategy: 'local-only', serverDelegation: {
        expandValueSets: false, validateCodes: false, cacheResults: false, cacheTTLSeconds: 0,
      } });
      expect(await validator.resolveCodeMembership('finished', system, `${canonical}|2027.1.0`, 'R4')).toBe('unverified');
    });

    it('preserves the existing same-major R4/R4B neighbor policy with explicitly synthetic4.3 metadata', async () => {
      const { loader, root } = await harness(wrapper(), []);
      const syntheticNeighbor = { ...definitions.get('r4')!, version: '4.3.0' };
      await put(root, 'hl7.fhir.r4b.core#4.3.0', 'CodeSystem-encounter-status.json', syntheticNeighbor);
      expect((await loader.loadCodeSystem(system, '4', '4.0.1'))?.version).toBe('4.3.0');
    });
  });


  describe('publication context independent safety controls', () => {
    it.each(['R4', 'R5'] as const)('extracts direct business2026 metadata under explicit %s context', async fhirVersion => {
      const { loader, valueSet } = await harness();
      expect(actualQualified(await loader.extractCodesFromValueSet(valueSet, fhirVersion)))
        .toEqual(expectedQualified(fhirVersion === 'R4' ? 'r4' : 'r5'));
    });

    it.each(['R4', 'R5'] as const)('rejects the opposite publication-only code through cold and warm %s binding', async fhirVersion => {
      const { root } = await harness();
      const validator = new ValueSetValidator(undefined, undefined, [root]);
      validator.setResolutionConfig({ strategy: 'local-only', serverDelegation: {
        expandValueSets: false, validateCodes: false, cacheResults: false, cacheTTLSeconds: 0,
      } });
      const code = fhirVersion === 'R4' ? 'completed' : 'finished';
      for (let warm = 0; warm < 2; warm++) {
        expect(await validator.resolveCodeMembership(code, system, `${canonical}|2026.1.0`, fhirVersion))
          .toBe('invalid');
      }
    });

    it.each(['R4', 'R5'] as const)('preserves explicit publication context through %s to the other publication and back', async initial => {
      const { loader } = await harness();
      const other = initial === 'R4' ? 'R5' : 'R4';
      for (const fhirVersion of [initial, other, initial] as const) {
        expect(actualQualified(await loader.loadValueSet(`${canonical}|2026.1.0`, fhirVersion)))
          .toEqual(expectedQualified(fhirVersion === 'R4' ? 'r4' : 'r5'));
      }
    });

    it.each(['R4', 'R5'] as const)('keeps a wrong core publication unavailable under explicit %s context', async fhirVersion => {
      const available = fhirVersion === 'R4' ? 'r5' : 'r4';
      const { loader, root } = await harness(wrapper(), [available]);
      expect(actualQualified(await loader.loadValueSet(`${canonical}|2026.1.0`, fhirVersion))).toEqual([]);
      expect(await loader.getUnenumerableSystemIncludes(`${canonical}|2026.1.0`, fhirVersion)).toEqual([system]);
      const validator = new ValueSetValidator(undefined, undefined, [root]);
      validator.setResolutionConfig({ strategy: 'local-only', serverDelegation: {
        expandValueSets: false, validateCodes: false, cacheResults: false, cacheTTLSeconds: 0,
      } });
      expect(await validator.resolveCodeMembership('in-progress', system, `${canonical}|2026.1.0`, fhirVersion))
        .toBe('unverified');
    });
  });


  describe('unversioned ValueSet context changes use distinct release definitions', () => {
    it.each((['R4', 'R5'] as const).flatMap(initial => [false, true].map(explicit => ({ initial, explicit }))))(
      'keeps $initial to the other context and back with explicit override $explicit', async ({ initial, explicit }) => {
        const { loader, root } = await harness();
        await fs.rm(path.join(root, 'example.context#1.0.0/package/ValueSet-publication-context.json'));
        for (const release of ['r4', 'r5']) {
          const entry = metadata.entries.find(row => row.id === release)!;
          const code = release === 'r4' ? 'finished' : 'completed';
          await put(root, entry.packageDirectory, 'ValueSet-publication-context.json', {
            ...wrapper(release === 'r4' ? '4.0.1' : '5.0.0'),
            compose: { include: [{ system, concept: [{ code }] }] },
          });
        }
        const other = initial === 'R4' ? 'R5' : 'R4';
        for (const fhirVersion of [initial, other, initial] as const) {
          if (!explicit) loader.setSourceContext({ organizationId: 73, fhirVersion });
          expect(actualQualified(await loader.loadValueSet(canonical, explicit ? fhirVersion : undefined)))
            .toEqual([`${system}|${fhirVersion === 'R4' ? 'finished' : 'completed'}`]);
        }
      },
    );
  });
});

describe("valueset-package-loader-version-cache", () => {
  describe('versioned CodeSystem package caching', () => {
    it('does not replace the unversioned canonical with a version-specific load', async () => {
      const canonical = 'http://snomed.info/sct';
      const ukVersion = 'http://snomed.info/sct/999000041000000102/version/20250701';
      const internationalVersion = 'http://snomed.info/sct/900000000000207008/version/20250701';
      const codeSystem = (version: string, code: string): CodeSystem => ({
        resourceType: 'CodeSystem',
        url: canonical,
        version,
        content: 'complete',
        concept: [{ code }],
      });
      const findResource = vi.fn(async (
        _canonical: string,
        _names: string[],
        _resourceType: string,
        _preferredMajor?: string,
        requestedVersion?: string,
      ) => requestedVersion
        ? codeSystem(ukVersion, 'uk-only')
        : codeSystem(internationalVersion, 'international-only'));
      const cache = new ValueSetCache();
      const loader = new ValueSetPackageLoader(cache, {
        clear: vi.fn(),
        findResource,
        getPackageDirectories: vi.fn(() => []),
      } as never);

      await expect(loader.loadCodeSystem(canonical, '4', ukVersion))
        .resolves.toMatchObject({ version: ukVersion });
      expect(cache.getCodeSystem(canonical)).toBeUndefined();

      await expect(loader.loadCodeSystem(canonical, '4'))
        .resolves.toMatchObject({
          version: internationalVersion,
          concept: [{ code: 'international-only' }],
        });
      expect(findResource).toHaveBeenCalledTimes(2);
    });
  });
});

describe("valueset-package-publication-context", () => {
  const fixture = new URL('./fixtures/fhir-publication-context/', import.meta.url);
  const manifest = JSON.parse(readFileSync(new URL('device-source-manifest.json', fixture), 'utf8')) as {
    files: Array<{ id: string; file: string; originalPath: string; sha256: string; packageDirectory: string }>;
  };
  const roots: string[] = [];
  const canonical = 'http://hl7.org/fhir/ValueSet/device-nametype';
  const system = 'http://hl7.org/fhir/device-nametype';
  const read = (id: string) => readFileSync(new URL(manifest.files.find(row => row.id === id)!.file, fixture), 'utf8');
  const digest = (bytes: string) => createHash('sha256').update(bytes).digest('hex');

  async function harness() {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'records-publication-context-'));
    roots.push(root);
    for (const row of manifest.files.filter(row => row.id !== 'r4-bundled-manifest')) {
      const directory = path.join(root, row.packageDirectory, 'package');
      await fs.mkdir(directory, { recursive: true });
      const filename = row.id.endsWith('manifest') ? 'package.json'
        : row.id.endsWith('valueset') ? 'ValueSet-device-nametype.json' : 'CodeSystem-device-nametype.json';
      await fs.writeFile(path.join(directory, filename), read(row.id));
    }
    const access = new ValueSetPackageResourceAccess([root]);
    const loader = new ValueSetPackageLoader(new ValueSetCache(), access);
    return { root, access, loader };
  }

  const qualified = (codes: string[] | null) => (codes ?? []).filter(code => code.includes('|'));

  afterEach(async () => {
    setProfileSource({});
    clearPackageCanonicalIndex();
    await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
  });

  describe('selected package publication metadata', () => {
    it.each(manifest.files)('pins original $id definition or package manifest bytes', row => {
      expect(digest(read(row.id))).toBe(row.sha256);
    });

    it.each(['r4', 'r5'])('attests actual %s definition and package bytes on cold and warm paths', async release => {
      const { loader, access } = await harness();
      const version = release === 'r4' ? '4.0.1' : '5.0.0';
      const expected = release === 'r4' ? 'model-name' : 'registered-name';
      const opposite = release === 'r4' ? 'registered-name' : 'model-name';
      for (let warm = 0; warm < 2; warm++) {
        const valueSet = await loader.loadValueSetResource(`${canonical}|${version}`);
        expect(qualified(await loader.loadValueSet(`${canonical}|${version}`))).toContain(`${system}|${expected}`);
        expect(qualified(await loader.loadValueSet(`${canonical}|${version}`))).not.toContain(`${system}|${opposite}`);
        expect(await access.getPublicationContext(valueSet!)).toMatchObject({
          fhirVersion: release === 'r4' ? 'R4' : 'R5',
          definitionSha256: manifest.files.find(row => row.id === `${release}-valueset`)!.sha256,
          packageManifestSha256: manifest.files.find(row => row.id === `${release}-manifest`)!.sha256,
          packageVersion: version,
        });
      }
    });

    it.each([{ code: 'model-name', valid: true }, { code: 'registered-name', valid: false }])(
      'keeps the established no-context R4 primitive binding $code valid $valid', async ({ code, valid }) => {
        const { root } = await harness();
        const validator = new ValueSetValidator(undefined, undefined, [root]);
        validator.setResolutionConfig({ strategy: 'local-only', serverDelegation: {
          expandValueSets: false, validateCodes: false, cacheResults: false, cacheTTLSeconds: 0,
        } });
        for (let warm = 0; warm < 2; warm++) {
          const issues = await validator.validateBinding(code,
            { strength: 'required', valueSet: `${canonical}|4.0.1` }, 'Device.deviceName.type');
          if (valid) expect(issues).toEqual([]);
          else expect(issues).toContainEqual(expect.objectContaining({ code: 'terminology-binding-required-code' }));
        }
      },
    );

    it.each(['R4', 'R5'] as const)('prefers explicit %s context over a pinned R4 source publication', async fhirVersion => {
      const { loader } = await harness();
      const expected = fhirVersion === 'R4' ? 'model-name' : 'registered-name';
      expect(qualified(await loader.loadValueSet(`${canonical}|4.0.1`, fhirVersion))).toContain(`${system}|${expected}`);
    });

    it('does not share source evidence between resource-access instances', async () => {
      const { loader, access, root } = await harness();
      const valueSet = (await loader.loadValueSetResource(`${canonical}|4.0.1`))!;
      expect((await access.getPublicationContext(valueSet))?.fhirVersion).toBe('R4');
      expect(await new ValueSetPackageResourceAccess([root]).getPublicationContext(valueSet)).toBeUndefined();
      access.clear();
      expect((await access.getPublicationContext(valueSet))?.fhirVersion).toBe('R4');
    });

    it('does not attest a cached object after its selected definition file changes', async () => {
      const { loader, access } = await harness();
      const valueSet = (await loader.loadValueSetResource(`${canonical}|4.0.1`))!;
      const source = (await access.getPublicationContext(valueSet))!;
      await fs.writeFile(source.sourcePath, JSON.stringify({ ...valueSet, version: '2026.1.0' }));
      expect((await access.getPublicationContext(valueSet))?.fhirVersion).toBeUndefined();
      expect((await access.getPublicationContext(valueSet))?.definitionSha256).toBe(source.definitionSha256);
    });

    it.each([{}, { fhirVersions: ['2026.1.0'] }, { fhirVersions: ['4.0.1', '5.0.0'] }, { fhirVersions: ['4.0.1', null] },
      { fhirVersions: ['4.0.1'], 'fhir-version-list': ['5.0.0'] }])(
      'leaves absent, non-FHIR or mixed-publication source metadata unverified: %j', async fields => {
        const { loader, access, root } = await harness();
        await fs.writeFile(path.join(root, 'hl7.fhir.r4.core#4.0.1', 'package/package.json'), JSON.stringify(fields));
        const valueSet = (await loader.loadValueSetResource(`${canonical}|4.0.1`))!;
        expect((await access.getPublicationContext(valueSet))?.fhirVersion).toBeUndefined();
        expect(valueSet.version).toBe('4.0.1');
      },
    );

    it('keeps a direct unattested inline definition separate from a file-backed resource', async () => {
      const { access } = await harness();
      const inline: ValueSet = JSON.parse(read('r4-valueset')) as ValueSet;
      expect(await access.getPublicationContext(inline)).toBeUndefined();
    });
  });


  describe('publication origin readers and host neighbors', () => {
    it('accepts the genuine bundled manifest fhir-version-list metadata', async () => {
      const { loader, access, root } = await harness();
      await fs.writeFile(path.join(root, 'hl7.fhir.r4.core#4.0.1/package/package.json'), read('r4-bundled-manifest'));
      const valueSet = (await loader.loadValueSetResource(`${canonical}|4.0.1`))!;
      expect(await access.getPublicationContext(valueSet)).toMatchObject({
        fhirVersion: 'R4',
        packageManifestSha256: manifest.files.find(row => row.id === 'r4-bundled-manifest')!.sha256,
      });
      expect(qualified(await loader.loadValueSet(`${canonical}|4.0.1`))).toContain(`${system}|model-name`);
    });

    it.each(['named', 'declared', 'scan'] as const)('attests the actual source through the %s reader', async route => {
      const { root, access } = await harness();
      const directory = path.join(root, 'hl7.fhir.r4.core#4.0.1/package');
      let filename = 'ValueSet-device-nametype.json';
      if (route === 'scan') {
        filename = 'ValueSet-unconventional-device.json';
        await fs.rename(path.join(directory, 'ValueSet-device-nametype.json'), path.join(directory, filename));
      }
      if (route === 'declared') {
        await fs.writeFile(path.join(directory, '.index.json'), JSON.stringify({ files: [
          { filename, resourceType: 'ValueSet', url: canonical, version: '4.0.1' },
        ] }));
      }
      const valueSet = route === 'scan'
        ? await access.findByCanonicalScan<ValueSet>(canonical, 'ValueSet', undefined, '4.0.1')
        : route === 'named'
          ? await access.findInPackages<ValueSet>(canonical, [filename], undefined, '4.0.1')
          : await access.findResource<ValueSet>(canonical, [filename], 'ValueSet', undefined, '4.0.1');
      expect(await access.getPublicationContext(valueSet!)).toMatchObject({
        fhirVersion: 'R4', sourcePath: path.join(directory, filename),
        definitionSha256: manifest.files.find(row => row.id === 'r4-valueset')!.sha256,
      });
    });

    it.each(['R4', 'R5'] as const)('uses host context but keeps its unavailable file origin separate under explicit %s override', async fhirVersion => {
      const { loader, access } = await harness();
      const resource = JSON.parse(read('r4-valueset')) as Record<string, unknown>;
      setProfileSource({ findCanonicalResource: async (_url, resourceType) => resourceType === 'ValueSet' ? resource : null });
      loader.setSourceContext({ organizationId: 73, fhirVersion: 'R4' });
      const valueSet = (await loader.loadValueSetResource(`${canonical}|4.0.1`, fhirVersion))!;
      expect(await access.getPublicationContext(valueSet)).toBeUndefined();
      const expected = fhirVersion === 'R4' ? 'model-name' : 'registered-name';
      expect(qualified(await loader.loadValueSet(`${canonical}|4.0.1`, fhirVersion))).toContain(`${system}|${expected}`);
    });
  });


  describe('positive cached source publication survives unrelated lookup invalidation', () => {
    it('retains R4 Device membership when only package lookup indexes are invalidated', async () => {
      const { loader } = await harness();
      expect(qualified(await loader.loadValueSet(`${canonical}|4.0.1`))).toContain(`${system}|model-name`);
      expect(qualified(await loader.loadValueSet(`${canonical}|5.0.0`))).toContain(`${system}|registered-name`);
      loader.clearLookupState();
      expect(qualified(await loader.loadValueSet(`${canonical}|4.0.1`))).toContain(`${system}|model-name`);
    });

    it('retains R4 Device binding when an unrelated external CodeSystem is registered', async () => {
      const { root } = await harness();
      const validator = new ValueSetValidator(undefined, undefined, [root]);
      validator.setResolutionConfig({ strategy: 'local-only', serverDelegation: {
        expandValueSets: false, validateCodes: false, cacheResults: false, cacheTTLSeconds: 0,
      } });
      const binding = { strength: 'required' as const, valueSet: `${canonical}|4.0.1` };
      expect(await validator.validateBinding('model-name', binding, 'Device.deviceName.type')).toEqual([]);
      expect(validator.registerExternalTerminologyResource({ resourceType: 'CodeSystem',
        url: 'https://example.test/CodeSystem/unrelated', version: '2026.1.0', content: 'complete',
        concept: [{ code: 'unrelated' }] }, 'R4')).toBe(true);
      expect(await validator.validateBinding('model-name', binding, 'Device.deviceName.type')).toEqual([]);
    });
  });
});

describe("valueset-package-resource-access-host", () => {
  type HostValueSetFixture = ValueSet & Record<string, unknown>;

  const VS_URL = 'https://example.test/ValueSet/host-tier';

  function valueSet(version: string): HostValueSetFixture {
      return { resourceType: 'ValueSet', url: VS_URL, version, status: 'active' };
  }

  let storeDir: string;

  beforeEach(async () => {
      storeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'records-host-tier-'));
  });

  afterEach(async () => {
      setProfileSource({});
      await fs.rm(storeDir, { recursive: true, force: true });
  });

  async function writeStoreValueSet(version: string): Promise<void> {
      const packageDir = path.join(storeDir, `example.store#${version}`, 'package');
      await fs.mkdir(packageDir, { recursive: true });
      await fs.writeFile(
          path.join(packageDir, 'ValueSet-host-tier.json'),
          JSON.stringify(valueSet(version)),
      );
  }

  function hostAnswering(byVersion: Record<string, HostValueSetFixture | null>) {
      const findCanonicalResource = vi.fn(async (
          _url: string,
          _resourceType: string,
          version: string | undefined,
          _context?: ProfileSourceContext,
      ) => byVersion[version ?? 'any'] ?? null);
      setProfileSource({ findCanonicalResource });
      return findCanonicalResource;
  }

  function find(access: ValueSetPackageResourceAccess, requestedVersion?: string) {
      return access.findResource<ValueSet>(
          VS_URL, ['ValueSet-host-tier.json'], 'ValueSet', '4', requestedVersion,
      );
  }

  describe('host package tier of the ValueSet package resource access', () => {
      it('never asks the host without an organization scope', async () => {
          const host = hostAnswering({ any: valueSet('1.0.0') });
          const access = new ValueSetPackageResourceAccess([storeDir]);

          await expect(find(access)).resolves.toBeNull();
          access.setSourceContext({ fhirVersion: 'R4' });
          await expect(find(access)).resolves.toBeNull();
          expect(host).not.toHaveBeenCalled();
      });

      it('answers from the tenant packages before the filesystem stores', async () => {
          const host = hostAnswering({ any: valueSet('2.0.0') });
          await writeStoreValueSet('1.0.0');
          const access = new ValueSetPackageResourceAccess([storeDir]);
          access.setSourceContext({ organizationId: 3, fhirVersion: 'R4' });

          await expect(find(access)).resolves.toMatchObject({ version: '2.0.0' });
          expect(host).toHaveBeenCalledWith(
              VS_URL, 'ValueSet', undefined, { organizationId: 3, fhirVersion: 'R4' },
          );
      });

      it('ignores a host answer that identifies a different definition', async () => {
          hostAnswering({ any: { ...valueSet('2.0.0'), url: 'https://example.test/ValueSet/other' } });
          const access = new ValueSetPackageResourceAccess([storeDir]);
          access.setSourceContext({ organizationId: 3 });

          await expect(find(access)).resolves.toBeNull();
      });

      it('prefers an exact pin from either tier over a same-major fallback', async () => {
          const host = hostAnswering({ '1.2.0': null, any: valueSet('1.0.0') });
          await writeStoreValueSet('1.2.0');
          const access = new ValueSetPackageResourceAccess([storeDir]);
          access.setSourceContext({ organizationId: 3 });

          await expect(find(access, '1.2.0')).resolves.toMatchObject({ version: '1.2.0' });
          expect(host).toHaveBeenCalledTimes(1);
      });

      it('falls back to a same-major host version when no store has the pin', async () => {
          hostAnswering({ '1.2.0': null, any: valueSet('1.0.0') });
          const access = new ValueSetPackageResourceAccess([storeDir]);
          access.setSourceContext({ organizationId: 3 });

          await expect(find(access, '1.2.0')).resolves.toMatchObject({ version: '1.0.0' });
      });

      it('does not accept a cross-major host version as a fallback', async () => {
          hostAnswering({ '1.2.0': null, any: valueSet('2.0.0') });
          const access = new ValueSetPackageResourceAccess([storeDir]);
          access.setSourceContext({ organizationId: 3 });

          await expect(find(access, '1.2.0')).resolves.toBeNull();
      });

      it('treats a host failure as a miss', async () => {
          setProfileSource({ findCanonicalResource: vi.fn().mockRejectedValue(new Error('db down')) });
          const access = new ValueSetPackageResourceAccess([storeDir]);
          access.setSourceContext({ organizationId: 3 });

          await expect(find(access)).resolves.toBeNull();
      });

      it('reports changes to any source selection context', () => {
          const access = new ValueSetPackageResourceAccess([storeDir]);

          expect(access.setSourceContext({ fhirVersion: 'R4' })).toBe(true);
          expect(access.setSourceContext({ organizationId: 3 })).toBe(true);
          expect(access.setSourceContext({ organizationId: 3, serverId: 9 })).toBe(true);
          expect(access.setSourceContext({ organizationId: 4 })).toBe(true);
          expect(access.setSourceContext(undefined)).toBe(true);
          expect(access.getSourceContext()).toBeUndefined();
      });
  });
});

describe("valueset-package-search", () => {
  describe('packageMatchesMajor', () => {
      it('recognises the release marker in the middle of a package name', () => {
          expect(packageMatchesMajor('hl7.fhir.r4.core#4.0.1', '4')).toBe(true);
          expect(packageMatchesMajor('hl7.fhir.uv.extensions.r4#5.2.0', '4')).toBe(true);
      });

      it('recognises the release marker at the end of the bare name before #version', () => {
          expect(packageMatchesMajor('hl7.terminology.r4#6.5.0', '4')).toBe(true);
          expect(packageMatchesMajor('hl7.terminology.r5#7.1.0', '5')).toBe(true);
          expect(packageMatchesMajor('hl7.terminology.r4', '4')).toBe(true);
      });

      it('does not match a different major release', () => {
          expect(packageMatchesMajor('hl7.terminology.r4#6.5.0', '5')).toBe(false);
          expect(packageMatchesMajor('hl7.fhir.r5.core#5.0.0', '4')).toBe(false);
      });

      it('does not treat the version suffix as part of the name', () => {
          // The digit after '#' must never satisfy the marker (e.g. '...r4#4.0.1'
          // read as ending in '4' for major 4 is fine, but '#5...' must not flip
          // an r4 package into an r5 match).
          expect(packageMatchesMajor('hl7.terminology.r4#5.0.0', '5')).toBe(false);
      });

      it('does not match version-neutral package names', () => {
          expect(packageMatchesMajor('hl7.terminology#7.3.0', '4')).toBe(false);
          expect(packageMatchesMajor('de.basisprofil.r4#1.5.4', '5')).toBe(false);
          expect(packageMatchesMajor('ihe.iti.balp#1.1.0', '4')).toBe(false);
      });

      it('returns false without a preferred major', () => {
          expect(packageMatchesMajor('hl7.terminology.r4#6.5.0', undefined)).toBe(false);
      });
  });
});
