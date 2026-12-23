import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { collectCanonicalCandidates, compareVersions, detectVersionAlgorithm, extractOutgoingRefs, pinCanonicals, selectHighestVersion, treeShake, type CanonicalCandidate, type CanonicalGraph, type PinnedCanonical } from '../canonical-pinner';

describe("candidate-collector", () => {
  /**
   * Build a temporary directory mirroring the HL7 NPM package layout so
   * the collector exercises the real filesystem walk without relying on
   * any host-specific package cache.
   */
  function makeTempPackageRoot(): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'records-pkg-collector-'));

    // pkg-a: one StructureDefinition + one ValueSet
    const a = path.join(root, 'org.example.a#1.0.0', 'package');
    fs.mkdirSync(a, { recursive: true });
    fs.writeFileSync(path.join(a, 'package.json'), '{}');
    fs.writeFileSync(
      path.join(a, 'StructureDefinition-patient.json'),
      JSON.stringify({
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/Patient',
        version: '1.0.0',
        status: 'active',
      }),
    );
    fs.writeFileSync(
      path.join(a, 'ValueSet-shared.json'),
      JSON.stringify({
        resourceType: 'ValueSet',
        url: 'http://example.org/ValueSet/shared',
        version: '1.0.0',
        status: 'active',
      }),
    );

    // pkg-b: two competing versions of the same ValueSet, plus a non-canonical Patient instance
    const b = path.join(root, 'org.example.b#2.1.0', 'package');
    fs.mkdirSync(b, { recursive: true });
    fs.writeFileSync(path.join(b, 'package.json'), '{}');
    fs.writeFileSync(
      path.join(b, 'ValueSet-shared.json'),
      JSON.stringify({
        resourceType: 'ValueSet',
        url: 'http://example.org/ValueSet/shared',
        version: '2.0.0',
        status: 'active',
      }),
    );
    fs.writeFileSync(
      path.join(b, 'Patient-example.json'),
      JSON.stringify({
        resourceType: 'Patient',
        id: 'example',
        name: [{ family: 'Example' }],
      }),
    );
    fs.writeFileSync(
      path.join(b, 'CodeSystem-codes.json'),
      JSON.stringify({
        resourceType: 'CodeSystem',
        url: 'http://example.org/CodeSystem/codes',
        version: '2.1.0',
        status: 'active',
        content: 'complete',
      }),
    );

    // pkg-empty: package metadata only
    const e = path.join(root, 'org.example.empty#1.0.0', 'package');
    fs.mkdirSync(e, { recursive: true });
    fs.writeFileSync(path.join(e, 'package.json'), '{}');

    // pkg-broken-json: invalid file should be skipped silently
    fs.writeFileSync(path.join(b, 'broken.json'), '{ this is not json');

    return root;
  }

  describe('collectCanonicalCandidates', () => {
    it('pins dependencies through empty packages and cycles, recording missing dependencies', () => {
      const dependencyRoot = makeTempPackageRoot();
      const manifest = (pkg: string, dependencies: Record<string, string>) =>
        fs.writeFileSync(path.join(dependencyRoot, pkg, 'package/package.json'), JSON.stringify({ dependencies }));
      try {
        manifest('org.example.a#1.0.0', { 'org.example.empty': '1.0.0' });
        manifest('org.example.empty#1.0.0', { 'org.example.b': '2.1.0' });
        manifest('org.example.b#2.1.0', { 'org.example.a': '1.0.0', 'org.example.missing': '3.0.0' });
        const collected = collectCanonicalCandidates(['org.example.a#1.0.0'], {
          searchPaths: [dependencyRoot], includeDependencies: true,
        });
        expect(collected.totalCandidates).toBe(4);
        expect(collected.emptyPackages).toEqual(['org.example.empty#1.0.0']);
        expect(collected.missingPackages).toEqual(['org.example.missing#3.0.0']);
        expect(pinCanonicals(collected.candidatesByUrl).get('http://example.org/CodeSystem/codes|2.1.0'))
          .toMatchObject({ sourcePackage: 'org.example.b#2.1.0', version: '2.1.0' });
        expect(collectCanonicalCandidates(['org.example.a#1.0.0'], { searchPaths: [dependencyRoot] }).totalCandidates)
          .toBe(2);
      } finally {
        fs.rmSync(dependencyRoot, { recursive: true, force: true });
      }
    });

    let root: string;

    beforeAll(() => {
      root = makeTempPackageRoot();
    });

    afterAll(() => {
      fs.rmSync(root, { recursive: true, force: true });
    });

    it('walks each package and emits one candidate per canonical url', () => {
      const result = collectCanonicalCandidates(
        ['org.example.a#1.0.0', 'org.example.b#2.1.0'],
        { searchPaths: [root] },
      );

      expect(result.totalCandidates).toBe(4);
      expect(result.missingPackages).toEqual([]);
      expect(result.candidatesByUrl.get('http://example.org/StructureDefinition/Patient')).toHaveLength(1);
      expect(result.candidatesByUrl.get('http://example.org/CodeSystem/codes')).toHaveLength(1);

      // Same URL, two versions across packages
      const shared = result.candidatesByUrl.get('http://example.org/ValueSet/shared');
      expect(shared).toHaveLength(2);
      expect(shared!.map(c => c.version).sort()).toEqual(['1.0.0', '2.0.0']);
      expect(shared!.map(c => c.sourcePackage).sort()).toEqual([
        'org.example.a#1.0.0',
        'org.example.b#2.1.0',
      ]);
    });

    it('skips non-canonical resources (e.g. Patient instances)', () => {
      const result = collectCanonicalCandidates(
        ['org.example.b#2.1.0'],
        { searchPaths: [root] },
      );
      // ValueSet + CodeSystem only — Patient instance is filtered out.
      expect(result.totalCandidates).toBe(2);
      expect(result.candidatesByUrl.has('http://example.org/Patient/example')).toBe(false);
    });

    it('records empty packages without emitting candidates', () => {
      const result = collectCanonicalCandidates(
        ['org.example.empty#1.0.0'],
        { searchPaths: [root] },
      );
      expect(result.totalCandidates).toBe(0);
      expect(result.emptyPackages).toEqual(['org.example.empty#1.0.0']);
    });

    it('records missing packages and continues with the rest', () => {
      const result = collectCanonicalCandidates(
        ['org.example.a#1.0.0', 'does.not.exist#0.0.1'],
        { searchPaths: [root], skipMissing: true },
      );
      expect(result.missingPackages).toEqual(['does.not.exist#0.0.1']);
      expect(result.totalCandidates).toBe(2);
    });

    it('does not resolve package traversal outside a configured search root', () => {
      const outsideName = `${path.basename(root)}-outside`;
      const outside = path.join(path.dirname(root), outsideName, 'package');
      fs.mkdirSync(outside, { recursive: true });
      fs.writeFileSync(path.join(outside, 'package.json'), '{}');
      fs.writeFileSync(path.join(outside, 'ValueSet-secret.json'), JSON.stringify({
        resourceType: 'ValueSet',
        url: 'https://outside.example/ValueSet/secret',
        version: '1.0.0',
      }));

      try {
        const result = collectCanonicalCandidates(
          [`../${outsideName}`],
          { searchPaths: [root] },
        );

        expect(result.totalCandidates).toBe(0);
        expect(result.missingPackages).toEqual([`../${outsideName}`]);
      } finally {
        fs.rmSync(path.join(path.dirname(root), outsideName), { recursive: true, force: true });
      }
    });

    it('does not follow package-directory symlinks outside a search root', () => {
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'records-pkg-outside-'));
      const outsidePackage = path.join(outside, 'package');
      fs.mkdirSync(outsidePackage, { recursive: true });
      fs.writeFileSync(path.join(outsidePackage, 'package.json'), '{}');
      fs.writeFileSync(path.join(outsidePackage, 'CodeSystem-secret.json'), JSON.stringify({
        resourceType: 'CodeSystem',
        url: 'https://outside.example/CodeSystem/secret',
        version: '1.0.0',
      }));
      const link = path.join(root, 'org.example.link#1.0.0');
      fs.symlinkSync(outside, link, 'dir');

      try {
        const result = collectCanonicalCandidates(
          ['org.example.link#1.0.0'],
          { searchPaths: [root] },
        );

        expect(result.totalCandidates).toBe(0);
        expect(result.missingPackages).toEqual(['org.example.link#1.0.0']);
      } finally {
        fs.rmSync(link, { force: true });
        fs.rmSync(outside, { recursive: true, force: true });
      }
    });

    it('does not follow canonical JSON file symlinks outside a package', () => {
      const packageDir = path.join(root, 'org.example.file-link#1.0.0', 'package');
      fs.mkdirSync(packageDir, { recursive: true });
      fs.writeFileSync(path.join(packageDir, 'package.json'), '{}');
      const outsideFile = path.join(os.tmpdir(), `records-secret-${path.basename(root)}.json`);
      fs.writeFileSync(outsideFile, JSON.stringify({
        resourceType: 'ValueSet',
        url: 'https://outside.example/ValueSet/file-secret',
        version: '1.0.0',
      }));
      fs.symlinkSync(outsideFile, path.join(packageDir, 'ValueSet-secret.json'));

      try {
        const result = collectCanonicalCandidates(
          ['org.example.file-link#1.0.0'],
          { searchPaths: [root] },
        );

        expect(result.totalCandidates).toBe(0);
        expect(result.emptyPackages).toEqual(['org.example.file-link#1.0.0']);
      } finally {
        fs.rmSync(outsideFile, { force: true });
      }
    });

    it('feeds the result directly into pinCanonicals — duplicate URL collapses to one pin', () => {
      const collector = collectCanonicalCandidates(
        ['org.example.a#1.0.0', 'org.example.b#2.1.0'],
        { searchPaths: [root] },
      );
      const pinned = pinCanonicals(collector.candidatesByUrl);

      // Two ValueSet versions, but pinCanonicals selects one. Headcount of
      // distinct URLs in pinned (irrespective of version) must equal the
      // number of distinct URLs in the candidate map.
      const distinctPinnedUrls = new Set(Array.from(pinned.values()).map(p => p.url));
      expect(distinctPinnedUrls.size).toBe(collector.candidatesByUrl.size);

      // The chosen ValueSet/shared version is deterministic — both candidates
      // are 'active', neither is in a terminology or core package, so stage 4
      // (highest version) wins → 2.0.0.
      const chosen = Array.from(pinned.values()).find(
        p => p.url === 'http://example.org/ValueSet/shared',
      );
      expect(chosen?.version).toBe('2.0.0');
      expect(chosen?.resolvedBy).toBe('version-highest');
    });
  });
});

describe("canonical-pinner", () => {
  function candidate(overrides: Partial<CanonicalCandidate> = {}): CanonicalCandidate {
    return {
      url: 'http://example.org/SD/Test',
      version: '1.0.0',
      sourcePackage: 'test.pkg@1.0.0',
      status: 'active',
      ...overrides,
    };
  }

  function buildMap(entries: CanonicalCandidate[]): Map<string, CanonicalCandidate[]> {
    const map = new Map<string, CanonicalCandidate[]>();
    for (const e of entries) {
      const list = map.get(e.url) || [];
      list.push(e);
      map.set(e.url, list);
    }
    return map;
  }

  describe('pinCanonicals', () => {
    it('pins single candidate as only-candidate', () => {
      const map = buildMap([candidate()]);
      const pinned = pinCanonicals(map);
      expect(pinned.size).toBe(1);
      const entry = [...pinned.values()][0];
      expect(entry.resolvedBy).toBe('only-candidate');
      expect(entry.version).toBe('1.0.0');
    });

    it('stage 1: prefers active over draft', () => {
      const map = buildMap([
        candidate({ version: '2.0.0', status: 'draft' }),
        candidate({ version: '1.0.0', status: 'active' }),
      ]);
      const pinned = pinCanonicals(map);
      expect([...pinned.values()][0].version).toBe('1.0.0');
      expect([...pinned.values()][0].resolvedBy).toBe('status-active');
    });

    it('stage 2: prefers terminology package', () => {
      const map = buildMap([
        candidate({ version: '1.0.0', sourcePackage: 'some.pkg@1.0.0', status: 'active' }),
        candidate({ version: '1.0.0', sourcePackage: 'hl7.terminology.r4@5.0.0', status: 'active' }),
      ]);
      const pinned = pinCanonicals(map);
      expect([...pinned.values()][0].sourcePackage).toBe('hl7.terminology.r4@5.0.0');
      expect([...pinned.values()][0].resolvedBy).toBe('terminology-priority');
    });

    it('stage 3: prefers core package', () => {
      const map = buildMap([
        candidate({ version: '1.0.0', sourcePackage: 'some.pkg@1.0.0', status: 'active' }),
        candidate({ version: '1.0.0', sourcePackage: 'hl7.fhir.r4.core@4.0.1', status: 'active' }),
      ]);
      const pinned = pinCanonicals(map);
      expect([...pinned.values()][0].sourcePackage).toBe('hl7.fhir.r4.core@4.0.1');
      expect([...pinned.values()][0].resolvedBy).toBe('core-priority');
    });

    it('stage 4: selects highest version', () => {
      const map = buildMap([
        candidate({ version: '1.0.0', sourcePackage: 'a@1.0.0', status: 'active' }),
        candidate({ version: '3.0.0', sourcePackage: 'a@3.0.0', status: 'active' }),
        candidate({ version: '2.0.0', sourcePackage: 'a@2.0.0', status: 'active' }),
      ]);
      const pinned = pinCanonicals(map);
      expect([...pinned.values()][0].version).toBe('3.0.0');
      expect([...pinned.values()][0].resolvedBy).toBe('version-highest');
    });

    it('stage 4: uses package name as deterministic tie-breaker for equal versions', () => {
      const map = buildMap([
        candidate({ version: '1.0.0', sourcePackage: 'z.pkg@1.0.0', status: 'active' }),
        candidate({ version: '1.0.0', sourcePackage: 'a.pkg@1.0.0', status: 'active' }),
      ]);
      const pinned = pinCanonicals(map);
      expect([...pinned.values()][0].sourcePackage).toBe('a.pkg@1.0.0');
      expect([...pinned.values()][0].resolvedBy).toBe('version-highest');
    });

    it('excludes pre-expanded ValueSets', () => {
      const map = buildMap([
        candidate({ version: '1.0.0', hasExpansion: true }),
        candidate({ version: '2.0.0' }),
      ]);
      const pinned = pinCanonicals(map);
      expect([...pinned.values()][0].version).toBe('2.0.0');
    });

    it('excludes example packages', () => {
      const map = buildMap([
        candidate({ version: '2.0.0', sourcePackage: 'hl7.fhir.r4.examples@4.0.1' }),
        candidate({ version: '1.0.0', sourcePackage: 'hl7.fhir.r4.core@4.0.1' }),
      ]);
      const pinned = pinCanonicals(map);
      expect([...pinned.values()][0].sourcePackage).toBe('hl7.fhir.r4.core@4.0.1');
    });

    it('excludes CodeSystems where content != complete', () => {
      const map = buildMap([
        candidate({ version: '1.0.0', content: 'not-present' }),
        candidate({ version: '2.0.0', content: 'complete' }),
      ]);
      const pinned = pinCanonicals(map);
      expect([...pinned.values()][0].version).toBe('2.0.0');
    });

    it('override: skip removes package from candidates', () => {
      const map = buildMap([
        candidate({ version: '1.0.0', sourcePackage: 'bad-pkg@1.0.0' }),
        candidate({ version: '2.0.0', sourcePackage: 'good-pkg@2.0.0' }),
      ]);
      const pinned = pinCanonicals(map, [
        { action: 'skip', package: 'bad-pkg@1.0.0' },
      ]);
      expect([...pinned.values()][0].sourcePackage).toBe('good-pkg@2.0.0');
    });

    it('override: pin forces specific version', () => {
      const map = buildMap([
        candidate({ version: '1.0.0', sourcePackage: 'a@1.0.0' }),
        candidate({ version: '2.0.0', sourcePackage: 'a@2.0.0' }),
      ]);
      const pinned = pinCanonicals(map, [
        { action: 'pin', canonical: 'http://example.org/SD/Test', version: '1.0.0' },
      ]);
      expect([...pinned.values()][0].version).toBe('1.0.0');
      expect([...pinned.values()][0].resolvedBy).toBe('override-pin');
    });

    it('override: pin respects skip and exclusion filters', () => {
      const map = buildMap([
        candidate({ version: '1.0.0', sourcePackage: 'bad-pkg@1.0.0' }),
        candidate({ version: '1.0.0', sourcePackage: 'hl7.fhir.r4.examples@4.0.1' }),
        candidate({ version: '1.0.0', sourcePackage: 'pre-expanded@1.0.0', hasExpansion: true }),
        candidate({ version: '1.0.0', sourcePackage: 'partial-cs@1.0.0', content: 'fragment' }),
        candidate({ version: '2.0.0', sourcePackage: 'good-pkg@2.0.0' }),
      ]);
      const pinned = pinCanonicals(map, [
        { action: 'skip', package: 'bad-pkg@1.0.0' },
        { action: 'pin', canonical: 'http://example.org/SD/Test', version: '1.0.0' },
      ]);
      expect([...pinned.values()][0].version).toBe('2.0.0');
      expect([...pinned.values()][0].sourcePackage).toBe('good-pkg@2.0.0');
      expect([...pinned.values()][0].resolvedBy).toBe('only-candidate');
    });

    it('stage 4: selects deterministically across mixed integer and semver versions regardless of input order', () => {
      const a = candidate({ version: '20240101', sourcePackage: 'int.pkg@1.0.0' });
      const b = candidate({ version: '1.0.0', sourcePackage: 'sem.pkg@1.0.0' });
      const c = candidate({ version: '2.0.0', sourcePackage: 'sem.pkg@2.0.0' });

      const firstOrder = [...pinCanonicals(buildMap([a, b, c])).values()][0];
      const secondOrder = [...pinCanonicals(buildMap([b, c, a])).values()][0];
      const thirdOrder = [...pinCanonicals(buildMap([c, a, b])).values()][0];

      expect(firstOrder).toEqual(secondOrder);
      expect(secondOrder).toEqual(thirdOrder);
      expect(firstOrder.version).toBe('2.0.0');
    });

    it('handles multiple URLs independently', () => {
      const map = buildMap([
        candidate({ url: 'http://a', version: '1.0.0' }),
        candidate({ url: 'http://b', version: '2.0.0' }),
      ]);
      const pinned = pinCanonicals(map);
      expect(pinned.size).toBe(2);
    });

    it('returns empty map for empty input', () => {
      const pinned = pinCanonicals(new Map());
      expect(pinned.size).toBe(0);
    });
  });
});

describe("tree-shaker", () => {
  function pinned(url: string, version: string): PinnedCanonical {
    return { url, version, sourcePackage: 'test@1.0.0', resolvedBy: 'only-candidate' };
  }

  describe('treeShake', () => {
    it('retains root and its transitive dependencies', () => {
      const map = new Map<string, PinnedCanonical>([
        ['http://a|1.0', pinned('http://a', '1.0')],
        ['http://b|1.0', pinned('http://b', '1.0')],
        ['http://c|1.0', pinned('http://c', '1.0')],
        ['http://orphan|1.0', pinned('http://orphan', '1.0')],
      ]);
      const graph: CanonicalGraph = {
        outgoingRefs: new Map([
          ['http://a', new Set(['http://b'])],
          ['http://b', new Set(['http://c'])],
        ]),
      };

      const result = treeShake(map, ['http://a'], graph);
      expect(result.size).toBe(3);
      expect(result.has('http://orphan|1.0')).toBe(false);
    });

    it('handles cycles without infinite loop', () => {
      const map = new Map<string, PinnedCanonical>([
        ['http://a|1.0', pinned('http://a', '1.0')],
        ['http://b|1.0', pinned('http://b', '1.0')],
      ]);
      const graph: CanonicalGraph = {
        outgoingRefs: new Map([
          ['http://a', new Set(['http://b'])],
          ['http://b', new Set(['http://a'])],
        ]),
      };

      const result = treeShake(map, ['http://a'], graph);
      expect(result.size).toBe(2);
    });

    it('returns all if no roots provided', () => {
      const map = new Map<string, PinnedCanonical>([
        ['http://a|1.0', pinned('http://a', '1.0')],
      ]);
      const result = treeShake(map, [], { outgoingRefs: new Map() });
      expect(result.size).toBe(1);
    });

    it('drops unreferenced canonicals', () => {
      const map = new Map<string, PinnedCanonical>();
      for (let i = 0; i < 100; i++) {
        map.set(`http://term/${i}|1.0`, pinned(`http://term/${i}`, '1.0'));
      }
      map.set('http://root|1.0', pinned('http://root', '1.0'));

      const graph: CanonicalGraph = {
        outgoingRefs: new Map([
          ['http://root', new Set(['http://term/0', 'http://term/5'])],
        ]),
      };

      const result = treeShake(map, ['http://root'], graph);
      expect(result.size).toBe(3);
      expect(result.has('http://root|1.0')).toBe(true);
      expect(result.has('http://term/0|1.0')).toBe(true);
      expect(result.has('http://term/5|1.0')).toBe(true);
    });
  });

  describe('extractOutgoingRefs', () => {
    it('extracts baseDefinition', () => {
      const refs = extractOutgoingRefs({
        resourceType: 'StructureDefinition',
        baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Patient',
      });
      expect(refs).toContain('http://hl7.org/fhir/StructureDefinition/Patient');
    });

    it('strips version suffix', () => {
      const refs = extractOutgoingRefs({
        baseDefinition: 'http://example.org/SD/Test|4.0.1',
      });
      expect(refs).toContain('http://example.org/SD/Test');
      expect(refs).not.toContain('http://example.org/SD/Test|4.0.1');
    });

    it('extracts from nested element types', () => {
      const refs = extractOutgoingRefs({
        snapshot: {
          element: [
            {
              type: [
                { profile: ['http://hl7.org/fhir/StructureDefinition/HumanName'] },
              ],
            },
          ],
        },
      });
      expect(refs).toContain('http://hl7.org/fhir/StructureDefinition/HumanName');
    });

    it('extracts ValueSet binding from elements', () => {
      const refs = extractOutgoingRefs({
        differential: {
          element: [
            {
              binding: {
                valueSet: 'http://hl7.org/fhir/ValueSet/languages',
              },
            },
          ],
        },
      });
      expect(refs).toContain('http://hl7.org/fhir/ValueSet/languages');
    });

    it('deduplicates', () => {
      const refs = extractOutgoingRefs({
        baseDefinition: 'http://a',
        snapshot: { element: [{ type: [{ profile: ['http://a'] }] }] },
      });
      expect(refs.filter(r => r === 'http://a')).toHaveLength(1);
    });

    it('ignores non-URL strings', () => {
      const refs = extractOutgoingRefs({
        status: 'active',
        name: 'TestProfile',
      });
      expect(refs).toHaveLength(0);
    });
  });
});

describe("version-comparator", () => {
  describe('compareVersions', () => {
    it('compares semver major versions', () => {
      expect(compareVersions('1.0.0', '2.0.0')).toBeLessThan(0);
      expect(compareVersions('2.0.0', '1.0.0')).toBeGreaterThan(0);
    });

    it('compares semver minor versions', () => {
      expect(compareVersions('1.1.0', '1.0.0')).toBeGreaterThan(0);
      expect(compareVersions('1.0.0', '1.1.0')).toBeLessThan(0);
    });

    it('compares semver patch versions', () => {
      expect(compareVersions('1.0.1', '1.0.0')).toBeGreaterThan(0);
      expect(compareVersions('1.0.0', '1.0.1')).toBeLessThan(0);
    });

    it('ranks release above pre-release', () => {
      expect(compareVersions('1.0.0', '1.0.0-alpha')).toBeGreaterThan(0);
      expect(compareVersions('1.0.0-alpha', '1.0.0')).toBeLessThan(0);
    });

    it('compares dotted numeric prerelease identifiers numerically', () => {
      expect(compareVersions('1.0.0-beta.10', '1.0.0-beta.2')).toBeGreaterThan(0);
      expect(compareVersions('1.0.0-beta.2', '1.0.0-beta.10')).toBeLessThan(0);
    });

    it('ignores build metadata for precedence', () => {
      expect(compareVersions('1.0.0+build.2', '1.0.0+build.1')).toBe(0);
    });

    it('compares year-based semver versions (2024.1.0 < 2025.1.0)', () => {
      // Detected as semver since it matches X.Y.Z pattern
      expect(detectVersionAlgorithm('2024.1.0')).toBe('semver');
      expect(compareVersions('2024.1.0', '2025.1.0')).toBeLessThan(0);
      expect(compareVersions('2025.1.0', '2024.1.0')).toBeGreaterThan(0);
    });

    it('returns 0 for equal versions', () => {
      expect(compareVersions('1.0.0', '1.0.0')).toBe(0);
    });

    it('never returns NaN when comparing mixed version formats', () => {
      const pairs: Array<[string, string]> = [
        ['20240101', '1.0.0'],
        ['1.0.0', '20240101'],
        ['2024-01-01', '1.0.0'],
        ['2024-01-01', '20240101'],
        ['draft-v1', '20240101'],
      ];

      for (const [a, b] of pairs) {
        for (const algo of [undefined, 'semver', 'integer', 'date', 'alphabetic'] as const) {
          const ab = compareVersions(a, b, algo);
          const ba = compareVersions(b, a, algo);
          expect(Number.isNaN(ab)).toBe(false);
          expect(Number.isNaN(ba)).toBe(false);
          expect(Math.sign(ab)).toBe(-Math.sign(ba));
        }
      }
    });
  });

  describe('selectHighestVersion (descending sort)', () => {
    it('returns the highest version from a list', () => {
      expect(selectHighestVersion(['1.0.0', '3.0.0', '2.0.0'])).toBe('3.0.0');
    });

    it('is order-independent for mixed integer, date, and semver formats', () => {
      const expected = selectHighestVersion(['20240101', '1.0.0', '2024-05-01', '2.0.0']);
      expect(selectHighestVersion(['1.0.0', '20240101', '2.0.0', '2024-05-01'])).toBe(expected);
      expect(selectHighestVersion(['2024-05-01', '2.0.0', '20240101', '1.0.0'])).toBe(expected);
      expect(expected).toBe('2.0.0');
    });

    it('prefers release over pre-release at same version', () => {
      expect(selectHighestVersion(['1.0.0-beta', '1.0.0', '0.9.0'])).toBe('1.0.0');
    });

    it('returns undefined for empty array', () => {
      expect(selectHighestVersion([])).toBeUndefined();
    });

    it('returns the single element for a one-element array', () => {
      expect(selectHighestVersion(['4.0.1'])).toBe('4.0.1');
    });
  });
});
