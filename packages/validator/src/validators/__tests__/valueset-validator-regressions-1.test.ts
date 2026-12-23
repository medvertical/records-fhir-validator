import { createDefaultEngineValidationSettings as createDefaultValidationSettings, DEFAULT_TERMINOLOGY_SERVERS } from '@records-fhir/validation-types';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CodeSystemReferenceLookupCache, validateCodeSystemReference } from '../../core/executors/terminology-code-system-reference-rules.js';
import { buildCodeSystemResultIssues } from '../../core/executors/terminology-code-system-result-issues.js';
import { validateDeepLocalCodings } from '../../core/executors/terminology-validation-pipeline';
import { buildTerminologyResolutionConfig } from '../../core/validator-runtime-settings.js';
import type { TerminologyServerAttempt } from '../../issues/issue-factory';
import { getProfileSource, setProfileSource, type ProfileSourceContext } from '../../persistence/index.js';
import { recordsValidator } from '../../validator-singleton.js';
import { isVerifiedCodeSystemResult } from '../code-system-validation-evidence.js';
import { displaysEquivalent, displaysEquivalentForCodeInfo, filterExpansionAuthorizedDisplayIssues, matchesValueSetExpansionDisplay, resolveContainedValueSet, validateContainedValueSetMembership } from '../terminology-api-cache.js';
import { buildUnverifiableCodeSystemResult, TerminologyApiClient } from '../terminology-api-client.js';
import { getTerminologyHttpTransport } from '../terminology-http-transport.js';
import { assessFiniteCodeSystem, expandFiniteValueSet, TwoPhaseShadowEvaluator } from '../terminology-two-phase-expansion.js';
import { extractSnomedEditionIdentifier, getScopedExpansionCacheKey, hasTerminologyServer, listFallbackTerminologyServers, resolveTerminologyServerForSystem } from '../terminology-valueset-validate-code-request.js';
import { matchesBoundValueSetDisplay } from '../valueset-binding-validator.js';
import { ValueSetCache } from '../valueset-cache.js';
import { createEmptyTerminologyDiagnostics } from '../valueset-code-binding-subresolvers.js';
import { validateCodeInLocalCodeSystem, ValueSetCodeSystemOperations } from '../valueset-code-system-operations';
import { resolveValueSetCodeBinding } from '../valueset-compose-filter-validator.js';
import { canonicalIndexFingerprint, clearCanonicalIndexFile, readCanonicalIndex, writeCanonicalIndex } from '../valueset-canonical-index-store';
import { ValueSetPackageLoader } from '../valueset-package-loader.js';
import { ValueSetPackageResourceAccess } from '../valueset-package-resource-access.js';
import { clearPackageCanonicalIndex, conceptFilterMembership } from '../valueset-package-search.js';
import { validateCodeViaTerminologyServerWithFilters } from '../valueset-terminology-server-validation';
import type { CodeSystem, CodeSystemConceptProperty, TerminologyResolutionConfig, ValueSet, ValueSetComposeInclude } from '../valueset-types.js';
import { expandValueSet, validateValueSetMembership } from '../valueset-validation-pipeline';
import { ValueSetValidator } from '../valueset-validator.js';

describe("valueset-bound-display", () => {
  const system = 'http://snomed.info/sct';
  const edition = `${system}/11000274103/version/20240515`;
  const url = 'https://example.test/ValueSet/context-labels';
  const original = getProfileSource();
  afterEach(() => setProfileSource(original));
  function valueSet(): ValueSet {
    return { resourceType: 'ValueSet', url, version: '1.7.0', status: 'active', compose: { include: [{ system, version: edition,
      concept: [{ code: '763158003', display: 'Medicinal product (product)', designation: [{ language: 'de', value: 'Medizinprodukt' }] }] }] } };
  }
  function validator(selected = valueSet()) {
    setProfileSource({});
    const values = new ValueSetValidator(new ValueSetCache(), undefined, []);
    values.setResolutionConfig({ strategy: 'local-only', reportUnverifiedBindings: true });
    expect(values.registerExternalTerminologyResource(selected, 'R4')).toBe(true);
    return values;
  }
  async function displayIssues(values: ValueSetValidator, display = 'Medicinal product (product)', version?: string,
    displayLanguage?: string, reference = `${url}|1.7.0`) {
    return (await values.validateBinding({ system, code: '763158003', display, ...(version ? { version } : {}) },
      { strength: 'required', valueSet: reference }, 'Observation.code', { fhirVersion: 'R4', displayLanguage }))
      .filter(issue => issue.code.startsWith('terminology-display-'));
  }

  describe('explicit ValueSet-owned labels without CodeSystem authority', () => {
    it.each([undefined, edition])('accepts its declared label in binding edition %s cold/warm', async version => {
      const values = validator();
      for (let round = 0; round < 2; round++) expect(await displayIssues(values, undefined, version)).toEqual([]);
      expect(await values.validateCodeInLocalCodeSystemWithLanguage('763158003', system, undefined, 'R4', edition)).toBeNull();
    });
    it('accepts its explicit designation but retains an unavailable display language', async () => {
      const values = validator();
      expect(await displayIssues(values, 'Medizinprodukt', undefined, 'de')).toEqual([]);
      expect(await displayIssues(values, 'Medizinprodukt', undefined, 'fr')).toContainEqual(
        expect.objectContaining({ code: 'terminology-display-unverified' }));
    });
    it('does not turn an unlisted synonym into an authoritative mismatch or an acceptance', async () => {
      expect(await displayIssues(validator(), 'A possible external synonym')).toEqual([
        expect.objectContaining({ code: 'terminology-display-unverified' })]);
    });
    it.each([`${system}/11000274103/version/20250515`, `${system}/900000000000207008/version/20240501`])(
      'retains an unavailable Coding.version %s as unknown', async version => {
        expect(await displayIssues(validator(), undefined, version)).toContainEqual(expect.objectContaining({ code: 'terminology-display-unverified' }));
      });
    it('does not borrow another ValueSet version', async () => {
      expect(await displayIssues(validator(), undefined, undefined, undefined, `${url}|9.9.9`))
        .toContainEqual(expect.objectContaining({ code: 'terminology-display-unverified' }));
    });
    it.each(['filter', 'intersection', 'wildcard', 'modifier', 'exclude'] as const)('keeps unresolved %s context unverified', async kind => {
      const selected = valueSet(); const entry = selected.compose!.include![0];
      if (kind === 'filter') entry.filter = [{ property: 'unsupported', op: '=', value: 'x' }];
      if (kind === 'intersection') entry.valueSet = ['https://example.test/ValueSet/missing'];
      if (kind === 'wildcard') entry.version = '*';
      if (kind === 'exclude') selected.compose!.exclude = [{ system, filter: [{ property: 'unsupported', op: '=', value: 'x' }] }];
      if (kind === 'modifier') Object.assign(entry, { modifierExtension: [{ url: 'https://example.test/unknown', valueBoolean: true }] });
      expect(await displayIssues(validator(selected))).toContainEqual(expect.objectContaining({ code: 'terminology-display-unverified' }));
    });
    it('keeps a selected CodeSystem display mismatch authoritative', async () => {
      const values = validator();
      expect(values.registerExternalTerminologyResource({ resourceType: 'CodeSystem', url: system, version: edition,
        content: 'complete', language: 'en', concept: [{ code: '763158003', display: 'Selected source label' }] }, 'R4')).toBe(true);
      expect(await displayIssues(values)).toContainEqual(expect.objectContaining({ code: 'terminology-display-mismatch' }));
    });
    it('does not transfer a declared label to another code or CodeSystem', async () => {
      const selected = valueSet();
      const includes = selected.compose!.include as ValueSetComposeInclude[];
      includes[0].system = 'https://example.test/CodeSystem/other';
      const values = validator(selected);
      expect(await matchesBoundValueSetDisplay({ codeInfo: { system, code: '763158003', display: 'Medicinal product (product)' },
        reference: `${url}|1.7.0`, loader: values.getDefinitionLookup().packageLoader,
        fhirVersion: 'R4', resolveMembership: async () => 'valid' })).toBe(false);
      const issues = await values.validateBinding({ system, code: '763158003', display: 'Medicinal product (product)' },
        { strength: 'required', valueSet: `${url}|1.7.0` }, 'Observation.code', { fhirVersion: 'R4' });
      expect(issues.some(issue => issue.severity === 'error')).toBe(true);
    });
  });
});

describe("valueset-canonical-index-store", () => {
  const PAYLOAD = {
    byCanonical: new Map([['ValueSet|http://example.test/vs', [
      { packageName: 'pkg#1.0.0', filename: 'ValueSet-vs.json', version: '1.0.0' },
      { packageName: 'other#1.0.0', filename: 'vs.json' },
    ]]]),
    opaquePackages: new Set<string>(['bare#1.0.0']),
  };

  describe('persisted canonical index', () => {
    const roots: string[] = [];

    afterEach(async () => {
      await Promise.all(roots.splice(0).map(async dir => {
        await chmod(dir, 0o755).catch(() => undefined);
        await rm(dir, { recursive: true, force: true });
      }));
    });

    async function store(packageName = 'pkg#1.0.0', version = '1.0.0'): Promise<string> {
      const root = await mkdtemp(path.join(tmpdir(), 'canonical-store-'));
      roots.push(root);
      const packageDir = path.join(root, packageName, 'package');
      await mkdir(packageDir, { recursive: true });
      await writeFile(path.join(packageDir, 'package.json'), JSON.stringify({ name: packageName, version }));
      return root;
    }

    it('reads back what it wrote', async () => {
      const root = await store();
      const fingerprint = await canonicalIndexFingerprint([root]);
      await writeCanonicalIndex([root], fingerprint, PAYLOAD);

      const back = await readCanonicalIndex([root], fingerprint);
      expect(back!.byCanonical.get('ValueSet|http://example.test/vs')).toEqual([
        { packageName: 'other#1.0.0', filename: 'vs.json' },
        { packageName: 'pkg#1.0.0', filename: 'ValueSet-vs.json', version: '1.0.0' },
      ]);
      expect([...back!.opaquePackages]).toEqual(['bare#1.0.0']);
    });

    // A package name is written once and referenced by position: spelled out per
    // declaration it made the file three times larger than the index it carries.
    it('stores package names once', async () => {
      const root = await store();
      const fingerprint = await canonicalIndexFingerprint([root]);
      await writeCanonicalIndex([root], fingerprint, PAYLOAD);

      const written = (await readdir(root)).find(name => name.startsWith('.terminology-canonical-index'))!;
      const persisted = JSON.parse(await readFile(path.join(root, written), 'utf8'));
      expect(persisted.packages).toEqual(['other#1.0.0', 'pkg#1.0.0']);
      expect(persisted.canonicals['ValueSet|http://example.test/vs']).toEqual([
        [0, 'vs.json'],
        [1, 'ValueSet-vs.json', '1.0.0'],
      ]);
    });

    // Identity is the package manifest, not the directory mtime: a container
    // image COPY rewrites mtimes although the package content is immutable.
    it('ignores a file that describes different packages', async () => {
      const root = await store();
      await writeCanonicalIndex([root], await canonicalIndexFingerprint([root]), PAYLOAD);

      await writeFile(path.join(root, 'pkg#1.0.0', 'package', 'package.json'),
        JSON.stringify({ name: 'pkg#1.0.0', version: '2.0.0' }));

      expect(await readCanonicalIndex([root], await canonicalIndexFingerprint([root]))).toBeNull();
    });

    it('ignores a file written for a different set of stores', async () => {
      const first = await store();
      const second = await store('other#1.0.0');
      await writeCanonicalIndex([first], await canonicalIndexFingerprint([first]), PAYLOAD);

      expect(await readCanonicalIndex([first, second], await canonicalIndexFingerprint([first, second]))).toBeNull();
    });

    // The first store is regularly absent or read-only; any of them will do.
    it('falls through to a store it can write', async () => {
      const absent = path.join(tmpdir(), 'canonical-store-absent');
      const writable = await store();
      const roots = [absent, writable];
      const fingerprint = await canonicalIndexFingerprint(roots);

      await writeCanonicalIndex(roots, fingerprint, PAYLOAD);

      expect((await readdir(writable)).some(name => name.startsWith('.terminology-canonical-index'))).toBe(true);
      expect(await readCanonicalIndex(roots, fingerprint)).not.toBeNull();
    });

    it('removes the file it wrote', async () => {
      const root = await store();
      const fingerprint = await canonicalIndexFingerprint([root]);
      await writeCanonicalIndex([root], fingerprint, PAYLOAD);

      await clearCanonicalIndexFile([root]);

      expect(await readCanonicalIndex([root], fingerprint)).toBeNull();
    });

    // One file per store, not one per store set: a run of the suite left 56
    // digest-named files and 126 MB in the bundled store, none read again.
    it('replaces the digest-named files an earlier build left behind', async () => {
      const root = await store();
      await writeFile(path.join(root, '.terminology-canonical-index-0123456789abcdef.json'), '{}');
      await writeFile(path.join(root, '.terminology-canonical-index-fedcba9876543210.json'), '{}');

      await writeCanonicalIndex([root], await canonicalIndexFingerprint([root]), PAYLOAD);

      expect((await readdir(root)).filter(name => name.startsWith('.terminology-canonical-index')))
        .toEqual(['.terminology-canonical-index.json']);
    });

    // The temporary store is gone next start, so an index naming it can never be
    // read back — writing it into the lasting store would only replace the file
    // that store can still use.
    it('keeps an index that names a temporary store out of a lasting one', async () => {
      // Anywhere outside the OS temp directory; node_modules is ignored by git.
      const lasting = await mkdtemp(path.join(process.cwd(), 'node_modules', '.canonical-store-lasting-'));
      roots.push(lasting);
      const temporary = await store();
      const both = [lasting, temporary];

      await writeCanonicalIndex(both, await canonicalIndexFingerprint(both), PAYLOAD);

      expect((await readdir(lasting)).some(name => name.startsWith('.terminology-canonical-index'))).toBe(false);
      expect((await readdir(temporary)).some(name => name.startsWith('.terminology-canonical-index'))).toBe(true);
    });

    it('says nothing is stored when no store is given', async () => {
      expect(await readCanonicalIndex([], [])).toBeNull();
      await expect(writeCanonicalIndex([], [], PAYLOAD)).resolves.toBeUndefined();
    });
  });
});

describe("valueset-capability-routing", () => {
  const ICD10_GM = 'http://fhir.de/CodeSystem/bfarm/icd-10-gm';
  const BFARM_ICF = 'https://terminologien.bfarm.de/fhir/CodeSystem/icf';
  const LOINC = 'http://loinc.org';
  const SNOMED = 'http://snomed.info/sct';

  describe('capability-based zero-config terminology server routing', () => {
    it('routes BfArM and LOINC requests to a Blaze server declaring them in TerminologyCapabilities without manual preferredSystems', () => {
      const config: TerminologyResolutionConfig = {
        strategy: 'local-first',
        serverUrl: 'https://tx.fhir.org/r4',
        servers: [
          {
            id: 'tx-fhir',
            url: 'https://tx.fhir.org/r4',
            enabled: true,
            fhirVersions: ['R4'],
            capabilities: {
              notableSystems: [SNOMED],
              bfarmSystemCount: 0,
              supportsValidateCode: true,
              supportsExpansion: true,
            },
          },
          {
            id: 'blaze-local',
            url: 'http://127.0.0.1:8082/fhir',
            enabled: true,
            fhirVersions: ['R4'],
            capabilities: {
              notableSystems: [ICD10_GM, LOINC],
              bfarmSystemCount: 4,
              supportsValidateCode: true,
              supportsExpansion: true,
            },
          },
        ],
      };

      expect(resolveTerminologyServerForSystem(config, ICD10_GM, '2025', 'R4')?.url).toBe('http://127.0.0.1:8082/fhir');
      expect(resolveTerminologyServerForSystem(config, BFARM_ICF, undefined, 'R4')?.url).toBe('http://127.0.0.1:8082/fhir');
      expect(resolveTerminologyServerForSystem(config, LOINC, undefined, 'R4')?.url).toBe('http://127.0.0.1:8082/fhir');
    });

    it('keeps explicit preferredSystems ahead of discovered capabilities', () => {
      const config: TerminologyResolutionConfig = {
        strategy: 'local-first',
        servers: [
          {
            id: 'blaze-caps',
            url: 'http://127.0.0.1:8082/fhir',
            enabled: true,
            fhirVersions: ['R4'],
            capabilities: {
              notableSystems: [LOINC],
              supportsValidateCode: true,
            },
          },
          {
            id: 'loinc-official',
            url: 'https://fhir.loinc.org',
            enabled: true,
            fhirVersions: ['R4'],
            preferredSystems: [LOINC],
          },
        ],
      };

      expect(resolveTerminologyServerForSystem(config, LOINC, undefined, 'R4')?.url).toBe('https://fhir.loinc.org');
    });

    it('skips servers whose TerminologyCapabilities declare neither $validate-code nor $expand', () => {
      const config: TerminologyResolutionConfig = {
        strategy: 'local-first',
        servers: [
          {
            id: 'plain-blaze',
            url: 'http://127.0.0.1:8082/fhir',
            enabled: true,
            fhirVersions: ['R4'],
            capabilities: {
              notableSystems: [ICD10_GM],
              bfarmSystemCount: 4,
              supportsValidateCode: false,
              supportsExpansion: false,
            },
          },
          {
            id: 'tx-fallback',
            url: 'https://tx.example.test/fhir',
            enabled: true,
            fhirVersions: ['R4'],
          },
        ],
      };

      expect(resolveTerminologyServerForSystem(config, ICD10_GM, '2025', 'R4')?.url).toBe('https://tx.example.test/fhir');
    });

    it('still requires authoritative snomedEditions for edition-pinned SNOMED requests', () => {
      const config: TerminologyResolutionConfig = {
        strategy: 'local-first',
        servers: [
          {
            id: 'unpinned-sct',
            url: 'https://tx.example.test/fhir',
            enabled: true,
            fhirVersions: ['R4'],
            capabilities: {
              notableSystems: [SNOMED],
              supportsValidateCode: true,
            },
          },
        ],
      };

      expect(
        resolveTerminologyServerForSystem(
          config,
          SNOMED,
          'http://snomed.info/sct/11000274103/version/20261115',
          'R4',
        ),
      ).toBeUndefined();
    });

    it('includes discovered capability routing inputs in expansion cache keys', () => {
      const base: TerminologyResolutionConfig = {
        strategy: 'local-first',
        servers: [
          {
            id: 'blaze',
            url: 'http://127.0.0.1:8082/fhir',
            enabled: true,
            fhirVersions: ['R4'],
          },
        ],
      };
      const withCaps: TerminologyResolutionConfig = {
        ...base,
        servers: [
          {
            ...base.servers![0],
            capabilities: { notableSystems: [ICD10_GM], bfarmSystemCount: 4 },
          },
        ],
      };

      expect(getScopedExpansionCacheKey('http://example.org/vs', base, 'R4'))
        .not.toBe(getScopedExpansionCacheKey('http://example.org/vs', withCaps, 'R4'));
    });
  });
});

describe("valueset-case-semantics", () => {
  const system = 'https://example.test/CodeSystem/MixedCase';
  const url = 'https://example.test/ValueSet/case-policy';
  const codeSystem = (caseSensitive?: boolean, version = '1'): CodeSystem => ({ resourceType: 'CodeSystem', url: system,
    version, caseSensitive, content: 'complete', count: 3, hierarchyMeaning: 'is-a',
    concept: [{ code: 'root', concept: [{ code: 'alpha' }] }, { code: 'other' }] });
  const valueSet = (include: ValueSetComposeInclude[], exclude?: ValueSetComposeInclude[]): ValueSet => ({
    resourceType: 'ValueSet', url, version: '1', status: 'active', compose: { include, exclude },
  });
  afterEach(() => vi.restoreAllMocks());
  function validator(cs: CodeSystem | null, vs: ValueSet) {
    vi.spyOn(ValueSetPackageResourceAccess.prototype, 'getPackageDirectories').mockReturnValue([]);
    const values = new ValueSetValidator(new ValueSetCache(), undefined, []);
    values.setResolutionConfig({ strategy: 'local-only', servers: [], reportUnverifiedBindings: true,
      serverDelegation: { validateCodes: false, expandValueSets: false } });
    if (cs) expect(values.registerExternalTerminologyResource(cs, 'R4')).toBe(true);
    expect(values.registerExternalTerminologyResource(vs, 'R4')).toBe(true);
    return values;
  }
  const resolve = (values: ValueSetValidator, code: string, version?: string, codingSystem = system) =>
    values.resolveCodeBindingForBinding(code, codingSystem, url, 'required', 'R4', 'Observation.code', version);

  describe('CodeSystem case semantics through public binding and membership operations', () => {
    it.each([false, undefined, true])('qualifies whole-system membership using caseSensitive=%s', async sensitive => {
      const values = validator(codeSystem(sensitive), valueSet([{ system }]));
      for (let round = 0; round < 2; round++) {
        await expect(resolve(values, 'alpha')).resolves.toBe('valid');
        await expect(resolve(values, 'ALPHA')).resolves.toBe(sensitive ? 'invalid' : 'valid');
        await expect(resolve(values, 'not-a-code')).resolves.toBe('invalid');
        await expect(values.isCodeInValueSet('ALPHA', system, url, 'R4')).resolves.toBe(!sensitive);
      }
    });
    it.each([false, undefined, true])('handles explicit include/exclude spellings using caseSensitive=%s', async sensitive => {
      const values = validator(codeSystem(sensitive), valueSet([{ system, concept: [{ code: 'alpha' }, { code: 'other' }] }],
        [{ system, concept: [{ code: 'ALPHA' }] }]));
      await expect(resolve(values, 'alpha')).resolves.toBe(sensitive ? 'valid' : 'invalid');
      await expect(resolve(values, 'ALPHA')).resolves.toBe('invalid');
      await expect(resolve(values, 'other')).resolves.toBe('valid');
      await expect(resolve(values, 'not-a-code')).resolves.toBe('invalid');
    });
    it.each([false, undefined, true])('honors hierarchy input and root casing using caseSensitive=%s', async sensitive => {
      const cs = codeSystem(sensitive);
      expect(conceptFilterMembership(cs, 'ALPHA', { property: 'concept', op: 'is-a', value: 'ROOT' }))
        .toBe(sensitive ? null : true);
      expect(conceptFilterMembership(cs, 'other', { property: 'concept', op: 'is-a', value: 'root' })).toBe(false);
      const values = validator(cs, valueSet([{ system, filter: [{ property: 'concept', op: 'is-a', value: 'ROOT' }] }]));
      await expect(resolve(values, 'ALPHA')).resolves.toBe(sensitive ? 'unverified' : 'valid');
      await expect(resolve(values, 'other')).resolves.toBe(sensitive ? 'unverified' : 'invalid');
    });
    it.each([false, undefined, true])('resolves explicit Coding.version using caseSensitive=%s', async sensitive => {
      const values = validator(codeSystem(sensitive), valueSet([{ system, version: '1', concept: [{ code: 'ALPHA' }] }]));
      await expect(resolve(values, 'alpha', '1')).resolves.toBe(sensitive ? 'invalid' : 'valid');
      await expect(resolve(values, 'ALPHA', '1')).resolves.toBe(sensitive ? 'invalid' : 'valid');
      await expect(resolve(values, 'alpha', '2')).resolves.toBe('unverified');
    });
    it.each([false, undefined, true])('handles stored expansions without changing system URI case (%s)', async sensitive => {
      const vs: ValueSet = { resourceType: 'ValueSet', url, status: 'active', expansion: {
        total: 1, contains: [{ system, version: '1', code: 'alpha' }],
      } };
      const values = validator(codeSystem(sensitive), vs);
      await expect(resolve(values, 'ALPHA')).resolves.toBe(sensitive ? 'invalid' : 'valid');
      await expect(resolve(values, 'not-a-code')).resolves.toBe('invalid');
      await expect(resolve(values, 'ALPHA', undefined, system.toLowerCase())).resolves.toBe('invalid');
    });
    it('retains an unavailable case policy as unverified for a possible spelling variant', async () => {
      const values = validator(null, valueSet([{ system, concept: [{ code: 'alpha' }] }]));
      await expect(resolve(values, 'alpha')).resolves.toBe('valid');
      await expect(resolve(values, 'ALPHA')).resolves.toBe('unverified');
      await expect(resolve(values, 'different-code')).resolves.toBe('invalid');
    });
    it('keeps alternative editions and their exclusions separate', async () => {
      const values = validator(codeSystem(false), valueSet([{ system, version: '1' }, { system, version: '2' }],
        [{ system, version: '1', concept: [{ code: 'ALPHA' }] }]));
      values.registerExternalTerminologyResource(codeSystem(true, '2'), 'R4');
      await expect(resolve(values, 'alpha')).resolves.toBe('valid');
      await expect(resolve(values, 'ALPHA')).resolves.toBe('invalid');
    });
    it('does not enforce a case-sensitive flat-index miss over a qualified insensitive expansion', async () => {
      const cs = codeSystem(false), vs: ValueSet = { resourceType: 'ValueSet', url, status: 'active',
        expansion: { total: 1, contains: [{ system, code: 'alpha' }] } };
      const diagnostics = createEmptyTerminologyDiagnostics();
      const remote = vi.fn();
      await expect(validateValueSetMembership({ apiClient: { validateCodeAttempt: remote } as never,
        getExpandedValueSet: async () => new Set([`${system}|alpha`]),
        packageLoader: { loadValueSetResource: async () => vs, loadCodeSystemForValueSet: async () => cs,
          getIncludeConceptFilters: async () => [], hasIncompleteExpansion: async () => false } as never,
        resolutionConfig: { strategy: 'local-only' }, terminologyDiagnostics: diagnostics,
        twoPhaseShadow: { lookup: async () => null, getEnforcedResult: () => false,
          finish: (_lookup: unknown, result: boolean) => result } as never,
      }, 'ALPHA', system, url, 'R4')).resolves.toBe(true);
      expect(diagnostics.failOpenMembershipChecks.total).toBe(0);
      expect(remote).not.toHaveBeenCalled();
    });
    it('qualifies finite compose exclusions and intersections before claiming completeness', async () => {
      const cs = codeSystem(false);
      const resolver = { codeSystem: async () => cs, valueSet: async () => null };
      const result = await expandFiniteValueSet(valueSet([{ system, concept: [{ code: 'alpha' }, { code: 'other' }] }],
        [{ system, concept: [{ code: 'ALPHA' }] }]), resolver);
      expect(result.coverage).toBe('complete');
      expect(result.concepts.map(c => c.code)).toEqual(['other']);
      expect(assessFiniteCodeSystem({ ...cs, count: 2, concept: [{ code: 'alpha' }, { code: 'ALPHA' }] }).coverage).toBe('partial');
    });
  });
});

describe("valueset-code-system-operations", () => {
  const SNOMED_SYSTEM = 'http://snomed.info/sct';
  const INTERNATIONAL_VERSION =
    'http://snomed.info/sct/900000000000207008/version/20250701';
  const UK_VERSION =
    'http://snomed.info/sct/999000041000000102/version/20250701';

  describe('ValueSetCodeSystemOperations', () => {
    it.each([
      { enabled: true, fhirVersions: ['R4'], scoped: true, delegated: true },
      { enabled: false, fhirVersions: ['R4'], scoped: true, delegated: false },
      { enabled: true, fhirVersions: ['R5'], scoped: true, delegated: false },
      { enabled: true, fhirVersions: ['R4'], scoped: false, delegated: false },
    ])('validates additional CodeSystems only through an eligible explicit scope: %j', async entry => {
      const system = 'http://hl7.org/fhir/sid/icd-10';
      const validateCodeInCodeSystem = vi.fn().mockResolvedValue({ valid: false, reason: 'code-unknown' });
      const config: TerminologyResolutionConfig = { strategy: 'local-first', servers: [{
        id: 'icd', url: 'https://icd.example/fhir', enabled: entry.enabled,
        fhirVersions: entry.fhirVersions as ('R4' | 'R5')[], preferredSystems: entry.scoped ? [system] : [],
      }] };
      const operations = new ValueSetCodeSystemOperations({
        apiClient: { validateCodeInCodeSystem } as never, cache: new ValueSetCache(),
        getResolutionConfig: () => config, packageLoader: { loadCodeSystem: vi.fn().mockResolvedValue(null) } as never,
      });
      const result = await operations.validate('S02.40FA', system, undefined, 'R4');
      expect(validateCodeInCodeSystem).toHaveBeenCalledTimes(entry.delegated ? 1 : 0);
      expect(result.valid).toBe(!entry.delegated);
    });

    it('does not use an unversioned local SNOMED cache for another requested edition', async () => {
      const cache = new ValueSetCache();
      cache.setCodeSystem(SNOMED_SYSTEM, {
        resourceType: 'CodeSystem',
        url: SNOMED_SYSTEM,
        version: INTERNATIONAL_VERSION,
        content: 'complete',
        concept: [{ code: '123456', display: 'International concept' }],
      });
      const validateCodeInCodeSystem = vi.fn().mockResolvedValue({
        valid: false,
        reason: 'code-unknown',
        message: 'Unknown in UK edition',
      });
      const loadCodeSystem = vi.fn().mockResolvedValue(null);
      const config: TerminologyResolutionConfig = {
        strategy: 'server-first',
        serverUrl: 'https://default-tx.example/fhir',
        servers: [{
          id: 'uk-edition',
          url: 'https://uk-tx.example/fhir',
          enabled: true,
          fhirVersions: ['R4'],
          snomedEditions: ['999000041000000102'],
        }],
        serverDelegation: {
          cacheResults: false,
          cacheTTLSeconds: 0,
          expandValueSets: false,
          validateCodes: true,
        },
      };
      const operations = new ValueSetCodeSystemOperations({
        apiClient: { validateCodeInCodeSystem } as never,
        cache,
        getResolutionConfig: () => config,
        packageLoader: { loadCodeSystem } as never,
      });

      const result = await operations.validate(
        '123456',
        SNOMED_SYSTEM,
        undefined,
        'R4',
        UK_VERSION,
      );

      expect(loadCodeSystem).toHaveBeenCalledWith(SNOMED_SYSTEM, '4', UK_VERSION);
      expect(validateCodeInCodeSystem).toHaveBeenCalledWith(
        '123456',
        SNOMED_SYSTEM,
        undefined,
        {
          url: 'https://uk-tx.example/fhir',
          auth: undefined,
          authoritativeSnomedEdition: true,
        },
        UK_VERSION,
      );
      expect(result).toMatchObject({ valid: false, reason: 'code-unknown' });
    });

    it('does not call a matching edition server for another FHIR release', async () => {
      const validateCodeInCodeSystem = vi.fn();
      const loadCodeSystem = vi.fn().mockResolvedValue(null);
      const config: TerminologyResolutionConfig = {
        strategy: 'server-first',
        serverUrl: 'https://uk-r4.example/fhir',
        servers: [{
          id: 'uk-r4',
          url: 'https://uk-r4.example/fhir',
          enabled: true,
          fhirVersions: ['R4'],
          snomedEditions: ['999000041000000102'],
        }],
        serverDelegation: {
          cacheResults: false,
          cacheTTLSeconds: 0,
          expandValueSets: false,
          validateCodes: true,
        },
      };
      const operations = new ValueSetCodeSystemOperations({
        apiClient: { validateCodeInCodeSystem } as never,
        cache: new ValueSetCache(),
        getResolutionConfig: () => config,
        packageLoader: { loadCodeSystem } as never,
      });

      const result = await operations.validate(
        '123456',
        SNOMED_SYSTEM,
        undefined,
        'R5',
        UK_VERSION,
      );

      expect(validateCodeInCodeSystem).not.toHaveBeenCalled();
      expect(result).toMatchObject({ valid: false, reason: 'system-unresolvable' });
    });

    it('does not send an unmatched SNOMED edition to a generic preferred server', async () => {
      const validateCodeInCodeSystem = vi.fn().mockResolvedValue({ valid: true });
      const loadCodeSystem = vi.fn().mockResolvedValue(null);
      const config: TerminologyResolutionConfig = {
        strategy: 'server-first',
        serverUrl: 'https://generic-snomed.example/fhir',
        servers: [{
          id: 'generic-snomed',
          url: 'https://generic-snomed.example/fhir',
          enabled: true,
          fhirVersions: ['R4'],
          preferredSystems: [SNOMED_SYSTEM],
        }],
        serverDelegation: {
          cacheResults: false,
          cacheTTLSeconds: 0,
          expandValueSets: false,
          validateCodes: true,
        },
      };
      const operations = new ValueSetCodeSystemOperations({
        apiClient: { validateCodeInCodeSystem } as never,
        cache: new ValueSetCache(),
        getResolutionConfig: () => config,
        packageLoader: { loadCodeSystem } as never,
      });

      const result = await operations.validate(
        '35901911000001104',
        SNOMED_SYSTEM,
        undefined,
        'R4',
        UK_VERSION,
      );

      expect(validateCodeInCodeSystem).not.toHaveBeenCalled();
      expect(result).toMatchObject({ valid: false, reason: 'system-unresolvable' });
    });

    it('uses a compatible generic server when the configured default is for another release', async () => {
      const validateCodeInCodeSystem = vi.fn().mockResolvedValue({ valid: true });
      const loadCodeSystem = vi.fn().mockResolvedValue(null);
      const config: TerminologyResolutionConfig = {
        strategy: 'server-first',
        serverUrl: 'https://r4.example/fhir',
        servers: [
          {
            id: 'r4-default',
            url: 'https://r4.example/fhir',
            enabled: true,
            fhirVersions: ['R4'],
          },
          {
            id: 'r5-generic',
            url: 'https://r5.example/fhir',
            enabled: true,
            fhirVersions: ['R5'],
          },
        ],
        serverDelegation: {
          cacheResults: false,
          cacheTTLSeconds: 0,
          expandValueSets: false,
          validateCodes: true,
        },
      };
      const operations = new ValueSetCodeSystemOperations({
        apiClient: { validateCodeInCodeSystem } as never,
        cache: new ValueSetCache(),
        getResolutionConfig: () => config,
        packageLoader: { loadCodeSystem } as never,
      });

      await expect(operations.validate(
        'example-code',
        'http://loinc.org',
        undefined,
        'R5',
      )).resolves.toEqual({ valid: true });
      expect(validateCodeInCodeSystem).toHaveBeenCalledWith(
        'example-code',
        'http://loinc.org',
        undefined,
        { url: 'https://r5.example/fhir', auth: undefined, isGenericRoute: true },
      );
    });

    it('resolves one immutable default before awaiting local work and routes that exact edition', async () => {
      let resolve!: (value: null) => void;
      const pending = new Promise<null>(done => { resolve = done; });
      const loadCodeSystem = vi.fn().mockReturnValue(pending);
      const validateCodeInCodeSystem = vi.fn().mockResolvedValue({ valid: false, reason: 'code-unknown' });
      const config: TerminologyResolutionConfig = { strategy: 'server-first', defaultCodeSystemVersions: { [SNOMED_SYSTEM]: UK_VERSION },
        servers: [{ id: 'uk', url: 'https://uk.example/fhir', enabled: true, fhirVersions: ['R4'], snomedEditions: ['999000041000000102'] }] };
      const operations = new ValueSetCodeSystemOperations({ apiClient: { validateCodeInCodeSystem } as never,
        cache: new ValueSetCache(), getResolutionConfig: () => config, packageLoader: { loadCodeSystem } as never });
      const result = operations.validate('35901911000001104', SNOMED_SYSTEM, undefined, 'R4');
      config.defaultCodeSystemVersions![SNOMED_SYSTEM] = INTERNATIONAL_VERSION;
      config.servers![0].url = 'https://another.example/fhir';
      resolve(null);
      await result;
      expect(loadCodeSystem).toHaveBeenCalledWith(SNOMED_SYSTEM, '4', UK_VERSION);
      expect(validateCodeInCodeSystem).toHaveBeenCalledWith('35901911000001104', SNOMED_SYSTEM, undefined,
        { url: 'https://uk.example/fhir', auth: undefined, authoritativeSnomedEdition: true }, UK_VERSION);
    });

    it('does not claim a pinned subsumption answer from an unversioned transport', async () => {
      const subsumes = vi.fn().mockResolvedValue('subsumes');
      const config: TerminologyResolutionConfig = { strategy: 'server-first', serverUrl: 'https://tx.example/fhir',
        defaultCodeSystemVersions: { [SNOMED_SYSTEM]: INTERNATIONAL_VERSION } };
      const operations = new ValueSetCodeSystemOperations({ apiClient: { subsumes } as never,
        cache: new ValueSetCache(), getResolutionConfig: () => config, packageLoader: {} as never });
      await expect(operations.resolveSubsumption(SNOMED_SYSTEM, '123', '456')).resolves.toBe('unknown');
      expect(subsumes).not.toHaveBeenCalled();
      config.defaultCodeSystemVersions = undefined;
      await expect(operations.resolveSubsumption(SNOMED_SYSTEM, '123', '456')).resolves.toBe('subsumes');
      expect(subsumes).toHaveBeenCalledTimes(1);
    });

  });
});

describe("valueset-code-system-rules", () => {
  const CODE_UNKNOWN = { valid: false, reason: 'code-unknown' as const };

  describe('SNOMED CodeSystem unverifiable diagnostics', () => {
    it('treats a matching edition declaration as authoritative without preferredSystems', () => {
      const result = buildUnverifiableCodeSystemResult(
        '123456',
        'http://snomed.info/sct',
        CODE_UNKNOWN,
        {
          strategy: 'server-first',
          servers: [{
            id: 'uk-edition',
            url: 'https://snomed.example/fhir',
            enabled: true,
            snomedEditions: ['999000041000000102'],
          }],
        },
        'http://snomed.info/sct/999000041000000102/version/20250701',
      );

      expect(result).toBeNull();
    });

    it('names the requested national edition when no authoritative server matches it', () => {
      const result = buildUnverifiableCodeSystemResult(
        '123456',
        'http://snomed.info/sct',
        CODE_UNKNOWN,
        {
          strategy: 'server-first',
          servers: [{
            id: 'international',
            url: 'https://snomed.example/fhir',
            enabled: true,
            preferredSystems: ['http://snomed.info/sct'],
            snomedEditions: ['900000000000207008'],
          }],
        },
        'http://snomed.info/sct/999000041000000102/version/20250701',
      );

      expect(result).toMatchObject({
        valid: false,
        reason: 'system-unresolvable',
      });
      expect(result?.message).toContain("requested edition '999000041000000102'");
      expect(result?.message).not.toContain('unversioned');
    });

    it('does not treat a matching edition server for another FHIR release as authoritative', () => {
      const result = buildUnverifiableCodeSystemResult(
        '123456',
        'http://snomed.info/sct',
        CODE_UNKNOWN,
        {
          strategy: 'server-first',
          servers: [{
            id: 'uk-r4',
            url: 'https://snomed.example/fhir',
            enabled: true,
            fhirVersions: ['R4'],
            snomedEditions: ['999000041000000102'],
          }],
        },
        'http://snomed.info/sct/999000041000000102/version/20250701',
        'R5',
      );

      expect(result).toMatchObject({
        valid: false,
        reason: 'system-unresolvable',
      });
    });

    it('retains the unversioned guidance when Coding.version is absent', () => {
      const result = buildUnverifiableCodeSystemResult(
        '387517004',
        'http://snomed.info/sct',
        CODE_UNKNOWN,
        { strategy: 'server-first' },
      );

      expect(result?.message).toContain('authoritative unversioned SNOMED edition');
    });

    it('does not downgrade post-coordinated SNOMED expressions rejected by TX', () => {
      const result = buildUnverifiableCodeSystemResult(
        '69695003:272741003=7771000',
        'http://snomed.info/sct',
        CODE_UNKNOWN,
        { strategy: 'server-first' },
      );

      expect(result).toBeNull();
    });
  });
});

describe("valueset-contained-resolver", () => {
  const CONT_PROFILE_URL = 'http://example.test/StructureDefinition/patient-translated-codes-unit';
  const V2_0131 = 'http://terminology.hl7.org/CodeSystem/v2-0131';

  const containedVs = {
    resourceType: 'ValueSet' as const,
    id: 'relationships',
    url: 'http://example.test/ValueSet/contained-relationships',
    status: 'draft',
    expansion: {
      contains: [
        {
          system: V2_0131,
          code: 'C',
          display: 'alt-display',
        },
        {
          system: V2_0131,
          code: 'N',
          designation: [{ value: 'alt-designation' }],
        },
      ],
    },
  };

  const sdWithContained = {
    resourceType: 'StructureDefinition',
    id: 'patient-translated-codes-unit',
    url: CONT_PROFILE_URL,
    name: 'PatientTranslatedCodesUnit',
    status: 'draft',
    fhirVersion: '4.0.1',
    kind: 'resource',
    abstract: false,
    type: 'Patient',
    baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Patient',
    derivation: 'constraint',
    contained: [containedVs],
    differential: {
      element: [
        {
          id: 'Patient.contact.relationship',
          path: 'Patient.contact.relationship',
          binding: {
            strength: 'required',
            valueSet: '#relationships',
          },
        },
      ],
    },
  };

  describe('valueset-contained-resolver (Fix #50)', () => {
    const registeredProfiles: string[] = [];

    afterEach(async () => {
      const sdLoader = await recordsValidator.getSdLoader('R4');
      for (const url of registeredProfiles.splice(0)) {
        sdLoader?.evictProfile?.(url, 'R4');
      }
    });

    it('resolves #id contained ValueSets and authorizes expansion display and designation labels', () => {
      const resolved = resolveContainedValueSet(sdWithContained as never, '#relationships');
      expect(resolved?.id).toBe('relationships');
      expect(validateContainedValueSetMembership(resolved!, { system: V2_0131, code: 'C' })).toBe('valid');
      expect(validateContainedValueSetMembership(resolved!, { system: V2_0131, code: 'UNKNOWN' })).toBe('invalid');
      expect(matchesValueSetExpansionDisplay(resolved!, { system: V2_0131, code: 'C', display: 'alt-display' })).toBe(true);
      expect(matchesValueSetExpansionDisplay(resolved!, { system: V2_0131, code: 'N', display: 'alt-designation' })).toBe(true);
      expect(matchesValueSetExpansionDisplay(resolved!, { system: V2_0131, code: 'C', display: 'wrong-display' })).toBe(false);

      const remaining = filterExpansionAuthorizedDisplayIssues(
        [
          {
            id: '1',
            aspect: 'terminology',
            severity: 'error',
            code: 'terminology-display-mismatch',
            message: 'Wrong display',
            path: 'Patient.contact[0].relationship[0].coding[0].display',
            timestamp: new Date(),
            details: { system: V2_0131, code: 'C', display: 'alt-display' },
          },
          {
            id: '2',
            aspect: 'terminology',
            severity: 'error',
            code: 'terminology-display-mismatch',
            message: 'Wrong display',
            path: 'Patient.contact[0].relationship[0].coding[0].display',
            timestamp: new Date(),
            details: { system: V2_0131, code: 'C', display: 'completely-wrong' },
          },
        ],
        resolved,
      );
      expect(remaining).toHaveLength(1);
      expect(remaining[0].details?.display).toBe('completely-wrong');
    });

    it('validates a resource against a profile with a #id contained ValueSet without false display/binding errors', async () => {
      const sdLoader = await recordsValidator.getSdLoader('R4');
      sdLoader?.registerExternalProfile?.(sdWithContained as never, 'R4');
      registeredProfiles.push(CONT_PROFILE_URL);

      const validIssues = await recordsValidator.validateRequest({
        resource: {
          resourceType: 'Patient',
          id: 'ptc-ok',
          contact: [
            {
              relationship: [
                { coding: [{ system: V2_0131, code: 'C', display: 'alt-display' }] },
                { coding: [{ system: V2_0131, code: 'N', display: 'alt-designation' }] },
              ],
              name: { text: 'Someone' },
            },
          ],
        },
        profileUrl: CONT_PROFILE_URL,
        fhirVersion: 'R4',
      });

      expect(validIssues.filter(i => i.severity === 'error' || i.severity === 'warning')).toEqual([]);

      const invalidIssues = await recordsValidator.validateRequest({
        resource: {
          resourceType: 'Patient',
          id: 'ptc-bad',
          contact: [
            {
              relationship: [
                { coding: [{ system: V2_0131, code: 'NOT_IN_VS', display: 'alt-display' }] },
              ],
              name: { text: 'Someone' },
            },
          ],
        },
        profileUrl: CONT_PROFILE_URL,
        fhirVersion: 'R4',
      });
      expect(invalidIssues.some(i => i.severity === 'error' && i.code === 'terminology-binding-required')).toBe(true);
    });
  });
});

describe("valueset-delegation-policy", () => {
  const config: TerminologyResolutionConfig = {
    strategy: 'server-first',
    serverUrl: 'https://tx.example.test/fhir',
    serverDelegation: {
      cacheResults: false,
      cacheTTLSeconds: 0,
      expandValueSets: false,
      validateCodes: false,
    },
  };

  function createTwoPhaseShadow() {
    return {
      finish: vi.fn((_lookup: unknown, result: boolean) => result),
      getEnforcedResult: vi.fn(() => undefined),
      lookup: vi.fn(async () => null),
    };
  }

  describe('ValueSet delegation policy', () => {
    afterEach(() => vi.restoreAllMocks());
    it('does not call remote expansion when expansion delegation is disabled', async () => {
      const expandRemotely = vi.fn(async () => new Set(['remote-code']));
      const result = await expandValueSet({
        apiClient: { expandValueSet: expandRemotely } as never,
        cache: new ValueSetCache(),
        packageLoader: { loadValueSet: vi.fn(async () => []) } as never,
        resolutionConfig: config,
      }, 'http://example.test/ValueSet/local-only', 'R4');

      expect(result).toEqual(new Set());
      expect(expandRemotely).not.toHaveBeenCalled();
    });

    it.each([
      { strategy: 'server-first' as const, validateCodes: false },
      { strategy: 'local-only' as const, validateCodes: true },
      { strategy: 'local-only' as const, validateCodes: undefined },
    ])('keeps an unavailable binding Unknown without delegation (%j)', async ({ strategy, validateCodes }) => {
      const validateViaServer = vi.fn(async () => 'valid' as const);
      const outcome = await resolveValueSetCodeBinding({
        getExpandedValueSet: vi.fn(async () => new Set<string>()),
        hasTerminologyServer: vi.fn(() => true),
        packageLoader: {
          getIncludeConceptFilters: vi.fn(async () => []),
          getUnenumerableSystemIncludes: vi.fn(async () => []),
          hasIncompleteExpansion: vi.fn(async () => false),
          getComposeSystems: vi.fn(async () => null),
        } as never,
        resolutionConfig: { ...config, strategy, serverDelegation: validateCodes === undefined
          ? undefined : { ...config.serverDelegation!, validateCodes } },
        resolveServerForSystem: vi.fn(() => ({ url: config.serverUrl! })),
        terminologyDiagnostics: createEmptyTerminologyDiagnostics(),
        twoPhaseShadow: createTwoPhaseShadow() as never,
        validateViaServer,
      }, 'code', 'http://example.test/CodeSystem/x', 'http://example.test/ValueSet/x', 'required', 'R4');

      expect(outcome).toBe('unverified');
      expect(validateViaServer).not.toHaveBeenCalled();
    });

    it('does not call remote membership validation for an empty local expansion', async () => {
      const validateCodeAttempt = vi.fn(async () => ({ outcome: 'valid' as const, accepted: true }));
      const result = await validateValueSetMembership({
        apiClient: { validateCodeAttempt } as never,
        getExpandedValueSet: vi.fn(async () => new Set<string>()),
        packageLoader: {
          getIncludeConceptFilters: vi.fn(async () => []),
          hasIncompleteExpansion: vi.fn(async () => false),
          loadValueSetResource: vi.fn(async () => null),
        } as never,
        resolutionConfig: config,
        terminologyDiagnostics: createEmptyTerminologyDiagnostics(),
        twoPhaseShadow: createTwoPhaseShadow() as never,
      }, 'code', 'http://example.test/CodeSystem/x', 'http://example.test/ValueSet/x', 'R4');

      expect(result).toBe(false);
      expect(validateCodeAttempt).not.toHaveBeenCalled();
    });

    it('records an allowed remote membership validation', async () => {
      const validateCodeAttempt = vi.fn(async () => ({ outcome: 'valid' as const, accepted: true }));
      const terminologyDiagnostics = createEmptyTerminologyDiagnostics();
      const result = await validateValueSetMembership({
        apiClient: { validateCodeAttempt } as never,
        getExpandedValueSet: vi.fn(async () => new Set<string>()),
        packageLoader: {
          getIncludeConceptFilters: vi.fn(async () => []),
          hasIncompleteExpansion: vi.fn(async () => false),
          loadValueSetResource: vi.fn(async () => null),
        } as never,
        resolutionConfig: {
          ...config,
          serverDelegation: {
            ...config.serverDelegation!,
            validateCodes: true,
          },
        },
        terminologyDiagnostics,
        twoPhaseShadow: createTwoPhaseShadow() as never,
      }, 'code', 'http://example.test/CodeSystem/x', 'http://example.test/ValueSet/x', 'R4');

      expect(result).toBe(true);
      expect(validateCodeAttempt).toHaveBeenCalledOnce();
      expect(terminologyDiagnostics.delegatedBindings).toEqual({
        total: 1,
        byReason: { 'server-validate-code': 1 },
      });
    });

    it('does not call remote CodeSystem or subsumption operations', async () => {
      const validateCodeInCodeSystem = vi.fn();
      const subsumes = vi.fn();
      const operations = new ValueSetCodeSystemOperations({
        apiClient: { validateCodeInCodeSystem, subsumes } as never,
        cache: new ValueSetCache(),
        getResolutionConfig: () => config,
        packageLoader: {} as never,
      });
      vi.spyOn(operations, 'validateLocal').mockResolvedValue(null);

      await expect(operations.validate('123', 'http://loinc.org')).resolves.toMatchObject({ valid: true, reason: 'delegation-disabled' });
      await expect(operations.resolveSubsumption('http://snomed.info/sct', 'a', 'b'))
        .resolves.toBe('unknown');
      expect(validateCodeInCodeSystem).not.toHaveBeenCalled();
      expect(subsumes).not.toHaveBeenCalled();
    });

    it('enforces disabled delegation inside the low-level API client', async () => {
      const client = new TerminologyApiClient(config);

      await expect(client.expandValueSet('http://example.test/ValueSet/x')).resolves.toBeNull();
      await expect(client.validateCode(
        'code',
        'http://example.test/CodeSystem/x',
        'http://example.test/ValueSet/x',
      )).resolves.toBe(false);
      await expect(client.validateCodeInCodeSystem(
        'code',
        'http://loinc.org',
      )).resolves.toMatchObject({ valid: true, reason: 'delegation-disabled' });
      await expect(client.subsumes('http://snomed.info/sct', 'a', 'b'))
        .resolves.toBe('unknown');
    });
    it.each([
      { strategy: 'local-only' as const, validateCodes: true, allowed: false },
      { strategy: 'local-first' as const, validateCodes: false, allowed: false },
      { strategy: 'server-first' as const, validateCodes: false, allowed: false },
      { strategy: 'local-first' as const, validateCodes: true, allowed: true },
      { strategy: 'server-first' as const, validateCodes: true, allowed: true },
    ])('applies the delegation policy before the actual missing-ValueSet fallback (%j)', async ({ strategy, validateCodes, allowed }) => {
      const primary = `https://${strategy}-${validateCodes}.example.test/fhir`;
      const fallback = `https://fallback-${strategy}-${validateCodes}.example.test/fhir`;
      const get = vi.spyOn(getTerminologyHttpTransport(), 'get').mockImplementation(async url => ({ data: {
        resourceType: 'Parameters',
        parameter: url === `${fallback}/ValueSet/$validate-code` ? [{ name: 'result', valueBoolean: true }] : [],
      } }));
      const post = vi.spyOn(getTerminologyHttpTransport(), 'post').mockRejectedValue(new Error('unexpected inline definition request'));
      const validator = new ValueSetValidator(new ValueSetCache(), undefined, []);
      validator.setResolutionConfig({ ...config, strategy, serverUrl: primary,
        servers: [
          { id: 'primary', url: primary, enabled: true, fhirVersions: ['R4'] },
          { id: 'fallback', url: fallback, enabled: true, fhirVersions: ['R4'] },
        ],
        serverDelegation: { ...config.serverDelegation!, validateCodes },
        reportUnverifiedBindings: true,
      });
      const issues = await validator.validateBinding(
        { coding: [{ system: 'https://example.test/CodeSystem/missing-value-set', code: 'b' }] },
        { strength: 'required', valueSet: 'https://example.test/ValueSet/missing|2.3.0' },
        'Patient.identifier[0].type', { fhirVersion: 'R4' },
      );
      if (allowed) {
        expect(issues).toEqual([]);
        expect(get.mock.calls.map(call => call[0])).toEqual([
          `${primary}/ValueSet/$validate-code`, `${fallback}/ValueSet/$validate-code`,
        ]);
      } else {
        expect(issues).toEqual([expect.objectContaining({ code: 'terminology-binding-unverified',
          details: expect.objectContaining({ validationStatus: 'incomplete', terminologyDiagnostic: expect.objectContaining({ serverSkipped: 'delegation-disabled', serverAttempts: [] }) }) })]);
        expect(get).not.toHaveBeenCalled();
      }
      expect(post).not.toHaveBeenCalled();
    });

    it('blocks local-only direct API validation even with enabled delegation and a server override', async () => {
      const get = vi.spyOn(getTerminologyHttpTransport(), 'get').mockRejectedValue(new Error('unexpected remote request'));
      const post = vi.spyOn(getTerminologyHttpTransport(), 'post').mockRejectedValue(new Error('unexpected remote request'));
      const client = new TerminologyApiClient({ ...config, strategy: 'local-only',
        serverDelegation: { ...config.serverDelegation!, validateCodes: true } });
      await expect(client.validateCodeAttempt('code', 'https://example.test/CodeSystem/x',
        'https://example.test/ValueSet/missing', 'required', { url: 'https://fallback.example.test/fhir' }))
        .resolves.toMatchObject({ outcome: 'unverified', reason: 'delegation-disabled' });
      expect(get).not.toHaveBeenCalled();
      expect(post).not.toHaveBeenCalled();
    });

  });
});

describe("valueset-display-named-inventory", () => {
  const system = 'http://snomed.info/sct';
  const edition = `${system}/900000000000207008/version/20250201`;
  const absentCode = '429740004';
  const namedCode = '386661006';
  const detailCode = '271649006';
  const valueSetUrl = 'https://example.test/ValueSet/named-code-display';
  const prefix = 'https://records-fhir.dev/StructureDefinition/imported-terminology-';
  const scalar = (url: string, value: unknown, key = 'valueString') => ({ url, [key]: value });
  const hash = (value: string) => createHash('sha256').update(value).digest('hex');

  // These synthetic metadata fixtures exercise ownership, not primary terminology dataset acceptance.
  function projection(format: 'snomed' | 'loinc' = 'snomed') {
    const canonical = format === 'snomed' ? system : 'http://loinc.org';
    const version = format === 'snomed' ? edition : '2.82';
    return { resourceType: 'CodeSystem', url: canonical, version, content: 'fragment', count: 2,
      caseSensitive: true, language: format === 'loinc' ? 'en-US' : 'en', concept: [
        { code: namedCode },
        { code: detailCode, extension: [{ url: prefix + 'label-coverage', extension: [
          scalar('completeSourceDescriptions', true, 'valueBoolean'), scalar('sourceDescriptionCount', 0, 'valueInteger'),
        ] }] },
      ], extension: [{ url: prefix + 'source', extension: [
        scalar('contract', 'records.fhirsmith.terminology-projection.v2', 'valueCode'), scalar('format', format, 'valueCode'),
        scalar('displayLanguageMatch', 'base-language', 'valueCode'), scalar('sha256', hash('synthetic-metadata-only')),
        scalar('businessVersion', version), scalar('selection', 'all-named-codes', 'valueCode'),
        scalar('completeNamedCodeInventory', true, 'valueBoolean'), scalar('datasetNamedCodeCount', 2, 'valueInteger'),
        scalar('projectedNamedCodeCount', 2, 'valueInteger'), scalar('descriptionsCompleteForIncludedCodes', false, 'valueBoolean'),
        scalar('propertiesCompleteForIncludedCodes', false, 'valueBoolean'), scalar('relationshipsCompleteForIncludedCodes', false, 'valueBoolean'),
        scalar('detailSelection', 'code-list', 'valueCode'), scalar('detailCodeCount', 1, 'valueInteger'),
        scalar('detailCodesSha256', hash(JSON.stringify([detailCode]))), scalar('detailDescriptionsComplete', true, 'valueBoolean'),
        scalar('detailPropertiesComplete', format === 'loinc', 'valueBoolean'),
        scalar('detailRelationshipsComplete', format === 'loinc', 'valueBoolean'),
      ] }] };
  }

  afterEach(() => vi.restoreAllMocks());

  function validator(resource: ReturnType<typeof projection> = projection(), defaultVersion?: string, includeVersion?: string) {
    vi.spyOn(ValueSetPackageResourceAccess.prototype, 'getPackageDirectories').mockReturnValue([]);
    const values = new ValueSetValidator(new ValueSetCache(), undefined, []);
    values.setResolutionConfig({ strategy: 'local-only', servers: [], reportUnverifiedBindings: false,
      serverDelegation: { validateCodes: false, expandValueSets: false },
      ...(defaultVersion ? { defaultCodeSystemVersions: { [resource.url]: defaultVersion } } : {}),
    });
    expect(values.registerExternalTerminologyResource(resource, 'R4')).toBe(true);
    expect(values.registerExternalTerminologyResource({ resourceType: 'ValueSet', url: valueSetUrl,
      compose: { include: [{ system: resource.url, ...(includeVersion ? { version: includeVersion } : {}) }] } }, 'R4')).toBe(true);
    return values;
  }

  async function displayIssues(values: ValueSetValidator, code = absentCode, version?: string,
    canonical = system, family: 'R4' | 'R5' = 'R4') {
    const issues = await values.validateBinding({ system: canonical, code, display: 'Unowned display',
      ...(version !== undefined ? { version } : {}) }, { strength: 'required', valueSet: valueSetUrl },
    'Observation.code', { fhirVersion: family });
    return issues.filter(issue => issue.code === 'terminology-display-unverified' || issue.code === 'terminology-display-mismatch');
  }

  describe('display checks after exact imported named-code rejection', () => {
    it.each(['explicit', 'default'] as const)('does not add display U to own-edition named-code N (%s)', async mode => {
      const values = validator(projection(), mode === 'default' ? edition : undefined);
      const requestedVersion = mode === 'explicit' ? edition : undefined;
      const result = await values.validateCodeInCodeSystem(absentCode, system, 'Unowned display', 'R4', requestedVersion);
      expect(result).toMatchObject({ valid: false, reason: 'code-unknown', incompleteCodeSystem: false });
      expect(isVerifiedCodeSystemResult(result)).toBe(true);
      expect(await displayIssues(values, absentCode, requestedVersion)).toEqual([]);
    });

    it('retains U for unversioned SNOMED absence with no configured edition', async () => {
      expect(await displayIssues(validator())).toContainEqual(expect.objectContaining({ code: 'terminology-display-unverified' }));
    });

    it('does not borrow default-edition rejection for an unavailable Coding.version', async () => {
      expect(await displayIssues(validator(projection(), edition), absentCode, `${system}/999000041000000102/version/20250701`))
        .toContainEqual(expect.objectContaining({ code: 'terminology-display-unverified' }));
    });

    it('respects the independently explicit compose edition over the default display edition', async () => {
      expect(await displayIssues(validator(projection(), edition, `${system}/999000041000000102/version/20250701`)))
        .toContainEqual(expect.objectContaining({ code: 'terminology-display-unverified' }));
    });

    it('retains display U for a present named code whose labels are not projected', async () => {
      const values = validator(projection(), edition);
      expect(await values.validateCodeInCodeSystem(namedCode, system, undefined, 'R4')).toMatchObject({ valid: true });
      expect(await displayIssues(values, namedCode)).toContainEqual(expect.objectContaining({ code: 'terminology-display-unverified' }));
    });

    it('retains U for absent postcoordination expressions', async () => {
      expect(await displayIssues(validator(projection(), edition), '22298006:363698007=56459004'))
        .toContainEqual(expect.objectContaining({ code: 'terminology-display-unverified' }));
    });

    it('retains U for LOINC answer-list codes outside named-inventory authority', async () => {
      expect(await displayIssues(validator(projection('loinc'), '2.82'), 'LA6751-7', undefined, 'http://loinc.org'))
        .toContainEqual(expect.objectContaining({ code: 'terminology-display-unverified' }));
    });

    it('does not turn absence in an ordinary fragment into display rejection', async () => {
      expect(await displayIssues(validator({ ...projection(), extension: [] }, edition)))
        .toContainEqual(expect.objectContaining({ code: 'terminology-display-unverified' }));
    });

    it('does not use contradictory inventory declarations to suppress display U', async () => {
      expect(await displayIssues(validator({ ...projection(), count: 3 }, edition)))
        .toContainEqual(expect.objectContaining({ code: 'terminology-display-unverified' }));
    });

    it('does not transfer an R4 inventory rejection to an R5 request', async () => {
      expect(await displayIssues(validator(projection(), edition), absentCode, undefined, system, 'R5'))
        .toContainEqual(expect.objectContaining({ code: 'terminology-display-unverified' }));
    });
  });
});

describe("valueset-display-utils", () => {
  describe('valueset display equivalence', () => {
    it.each([
      ['Urine leukocyte test = +', 'Urine leukocyte test'],
      ['Urine leukocyte test +', 'Urine leukocyte test ++'],
      ['Urine test = -', 'Urine test'],
      ['Concentration >= 5', 'Concentration > 5'],
      ['Temperature -5', 'Temperature 5'],
    ])('preserves the meaning of %s versus %s', (expected, actual) => {
      expect(displaysEquivalent(expected, actual)).toBe(false);
      expect(displaysEquivalentForCodeInfo(expected, actual, { system: 'http://loinc.org' })).toBe(false);
    });

    it('accepts equivalent typography for grades and comparisons', () => {
      expect(displaysEquivalent('Urine test = +', 'Urine test +')).toBe(true);
      expect(displaysEquivalent('Concentration >= 5', 'Concentration ≥5')).toBe(true);
    });

    it('ignores punctuation-only display differences', () => {
      expect(displaysEquivalent('Encounter for check up', "Encounter for 'check-up'")).toBe(true);
    });

    it('ignores trailing SNOMED semantic tags', () => {
      expect(displaysEquivalent(
        'Speech and language therapy regime',
        'Speech and language therapy regime (regime/therapy',
      )).toBe(true);
      expect(displaysEquivalent('Severe anxiety (panic)', 'Severe anxiety (panic) (finding')).toBe(true);
    });

    it('keeps clinically different labels distinct', () => {
      expect(displaysEquivalent('Essential hypertension', 'Hypertension')).toBe(false);
      expect(displaysEquivalent('Driver license number', 'Driver License')).toBe(false);
    });

    it('accepts a SNOMED specimen name with its semantic tag without hiding different specimens', () => {
      const coding = { system: 'http://snomed.info/sct', code: '258603007' };
      expect(displaysEquivalentForCodeInfo('Respiratory specimen', 'Respiratory specimen (specimen)', coding)).toBe(true);
      expect(displaysEquivalentForCodeInfo('Respiratory specimen', 'Urine specimen (specimen)', coding)).toBe(false);
      expect(displaysEquivalentForCodeInfo('Respiratory specimen', 'Respiratory specimen (specimen)',
        { system: 'https://example.org/codes', code: 'example' })).toBe(false);
    });

    it('matches displays of fully known code systems ignoring case only, like the reference validator', () => {
      const v20203 = { system: 'http://terminology.hl7.org/CodeSystem/v2-0203' };
      const v20131 = { system: 'http://terminology.hl7.org/CodeSystem/v2-0131', code: 'N' };
      expect(displaysEquivalentForCodeInfo('Driver license number', 'DRIVER LICENSE NUMBER', v20203)).toBe(true);
      expect(displaysEquivalentForCodeInfo('Driver license number', "Driver's License", v20203)).toBe(false);
      expect(displaysEquivalentForCodeInfo('Next-of-Kin', 'Next of Kin', v20131)).toBe(false);
      expect(displaysEquivalentForCodeInfo('Home Health', '##@Home Health@#',
        { system: 'http://hl7.org/fhir/us/davinci-pdex-plan-net/CodeSystem/HealthcareServiceCategoryCS' })).toBe(false);
    });

    it('does not apply identifier display leniency to clinical code systems', () => {
      expect(displaysEquivalentForCodeInfo(
        'Driver license number',
        "Driver's License",
        { system: 'http://snomed.info/sct' },
      )).toBe(false);
    });

    it('accepts the SNOMED preferred display Moderate when a server returns Midgrade', () => {
      expect(displaysEquivalentForCodeInfo(
        'Midgrade',
        'moderate',
        { system: 'http://snomed.info/sct', code: '6736007' },
      )).toBe(true);
      expect(displaysEquivalentForCodeInfo(
        'Midgrade',
        'mild to moderate',
        { system: 'http://snomed.info/sct', code: '6736007' },
      )).toBe(false);
    });

    it('does not silently remove semantic text from HL7 v2 displays', () => {
      expect(displaysEquivalentForCodeInfo(
        'Routine appointment - default if not valued',
        'Routine appointment',
        { system: 'http://terminology.hl7.org/CodeSystem/v2-0276' },
      )).toBe(false);
    });

    it('allows concise LOINC common display names', () => {
      expect(displaysEquivalentForCodeInfo(
        'Blood pressure systolic and diastolic',
        'Blood Pressure',
        { system: 'http://loinc.org', code: '55284-4' },
      )).toBe(true);
      expect(displaysEquivalentForCodeInfo(
        'Cholesterol in HDL [Mass/volume] in Serum or Plasma',
        'High Density Lipoprotein Cholesterol',
        { system: 'http://loinc.org', code: '2085-9' },
      )).toBe(true);
      expect(displaysEquivalentForCodeInfo(
        'Tobacco smoking status',
        'Tobacco smoking status NHIS',
        { system: 'http://loinc.org', code: '72166-2' },
      )).toBe(true);
      expect(displaysEquivalentForCodeInfo(
        'Creatinine [Mass/volume] in Blood',
        'Creatinine',
        { system: 'http://loinc.org', code: '38483-4' },
      )).toBe(true);
      expect(displaysEquivalentForCodeInfo(
        'Glomerular filtration rate [Volume Rate/Area] in Serum or Plasma by Creatinine-based formula (MDRD)/1.73 sq M',
        'Estimated Glomerular Filtration Rate',
        { system: 'http://loinc.org', code: '33914-3' },
      )).toBe(true);
    });

    it('does not allow vague one-word LOINC labels for specific multi-token concepts', () => {
      expect(displaysEquivalentForCodeInfo(
        'Blood pressure systolic and diastolic',
        'Blood',
        { system: 'http://loinc.org', code: '55284-4' },
      )).toBe(false);
    });
  });
});

describe("valueset-local-code-system-deprecation", () => {
  const V2_0078 = 'http://terminology.hl7.org/CodeSystem/v2-0078';

  function depsHolding(codeSystem: CodeSystem) {
    const cache = new ValueSetCache();
    vi.spyOn(cache, 'getCodeSystem').mockReturnValue(codeSystem);
    vi.spyOn(cache, 'getCodeSystemFile').mockReturnValue(undefined);
    return {
      cache,
      packageLoader: { loadCodeSystem: vi.fn() } as unknown as ValueSetPackageLoader,
    };
  }

  describe('deprecated CodeSystem concepts', () => {
    const codeSystem: CodeSystem = {
      resourceType: 'CodeSystem',
      url: V2_0078,
      content: 'complete',
      concept: [
        { code: 'H', display: 'High', property: [{ code: 'status', valueCode: 'deprecated' }] },
        { code: 'L', display: 'Low', property: [{ code: 'deprecated', valueBoolean: true }] },
        { code: 'N', display: 'Normal', property: [{ code: 'status', valueCode: 'active' }] },
      ],
    } as CodeSystem;

    it('flags a concept whose status or legacy flag says deprecated', async () => {
      const deps = depsHolding(codeSystem);

      expect(await validateCodeInLocalCodeSystem(deps, 'H', V2_0078, 'High')).toMatchObject({
        valid: true,
        issues: [{ code: 'code-deprecated', message: "The concept 'H' is deprecated and its use should be reviewed" }],
      });
      expect((await validateCodeInLocalCodeSystem(deps, 'L', V2_0078))?.issues).toHaveLength(1);
      expect((await validateCodeInLocalCodeSystem(deps, 'N', V2_0078))?.issues).toBeUndefined();
      // A wrong display on a deprecated concept is reported alongside.
      expect((await validateCodeInLocalCodeSystem(deps, 'H', V2_0078, 'Hi'))?.issues?.map(issue => issue.code))
        .toEqual(['invalid-display', 'code-deprecated']);
    });

    it('reports it as a warning on the Coding', async () => {
      const validateCodeInLocalCodeSystemOnly = vi.fn((code: string, system: string, display?: string) =>
        validateCodeInLocalCodeSystem(depsHolding(codeSystem), code, system, display));
      const observation = {
        resourceType: 'Observation',
        interpretation: [{ coding: [{ system: V2_0078, code: 'H', display: 'High' }] }],
      };

      const issues = await validateDeepLocalCodings(observation, [], { validateCodeInLocalCodeSystemOnly }, 'R4');

      expect(issues).toEqual([expect.objectContaining({
        code: 'terminology-code-deprecated',
        severity: 'warning',
        path: 'Observation.interpretation[0].coding[0]',
        message: "The concept 'H' is deprecated and its use should be reviewed",
      })]);
    });
  });

  describe('local CodeSystem lifecycle evidence', () => {
    const system = 'https://example.test/CodeSystem/lifecycle';
    const cases: Array<{
      name: string;
      properties: CodeSystemConceptProperty[];
      issueCodes: string[];
      inactive?: true;
    }> = [
      { name: 'active', properties: [{ code: 'status', valueCode: 'active' }], issueCodes: [] },
      { name: 'unmarked', properties: [], issueCodes: [] },
      { name: 'retired', properties: [{ code: 'status', valueCode: 'retired' }], issueCodes: ['code-comment'], inactive: true },
      { name: 'explicitly inactive', properties: [{ code: 'inactive', valueBoolean: true }], issueCodes: ['code-comment'], inactive: true },
      { name: 'explicitly not inactive', properties: [{ code: 'inactive', valueBoolean: false }], issueCodes: [] },
      { name: 'deprecated status', properties: [{ code: 'status', valueCode: 'deprecated' }], issueCodes: ['code-deprecated'] },
      { name: 'legacy deprecated flag', properties: [{ code: 'deprecated', valueBoolean: true }], issueCodes: ['code-deprecated'] },
      { name: 'inactive status', properties: [{ code: 'status', valueCode: 'inactive' }], issueCodes: ['code-comment'], inactive: true },
      { name: 'string inactive status', properties: [{ code: 'status', valueString: 'inactive' }], issueCodes: ['code-comment'], inactive: true },
      { name: 'string retired status', properties: [{ code: 'status', valueString: 'retired' }], issueCodes: ['code-comment'], inactive: true },
      { name: 'code inactive true', properties: [{ code: 'inactive', valueCode: 'true' }], issueCodes: ['code-comment'], inactive: true },
      { name: 'code inactive false', properties: [{ code: 'inactive', valueCode: 'false' }], issueCodes: [] },
      { name: 'string inactive flag is unsupported', properties: [{ code: 'inactive', valueString: 'true' }], issueCodes: [] },
      { name: 'active before explicit true', properties: [{ code: 'status', valueCode: 'active' }, { code: 'inactive', valueBoolean: true }], issueCodes: [] },
      { name: 'explicit false before retired', properties: [{ code: 'inactive', valueBoolean: false }, { code: 'status', valueCode: 'retired' }], issueCodes: [] },
      { name: 'retired before explicit false', properties: [{ code: 'status', valueCode: 'retired' }, { code: 'inactive', valueBoolean: false }], issueCodes: ['code-comment'], inactive: true },
      { name: 'code false before inactive', properties: [{ code: 'inactive', valueCode: 'false' }, { code: 'status', valueCode: 'inactive' }], issueCodes: [] },
      { name: 'empty status before later true and retired', properties: [{ code: 'status', valueCode: '' }, { code: 'inactive', valueBoolean: true }, { code: 'status', valueCode: 'retired' }], issueCodes: [] },
      { name: 'empty string status before later true', properties: [{ code: 'status', valueString: '' }, { code: 'inactive', valueBoolean: true }], issueCodes: [] },
      { name: 'inactive before a later retired status', properties: [{ code: 'status', valueCode: 'inactive' }, { code: 'status', valueCode: 'retired' }], issueCodes: ['code-comment'], inactive: true },
      { name: 'unknown property before retired', properties: [{ code: 'unknown', valueBoolean: false }, { code: 'status', valueCode: 'retired' }], issueCodes: ['code-comment'], inactive: true },
    ];

    function conceptSystem(properties: CodeSystemConceptProperty[]): CodeSystem {
      return {
        resourceType: 'CodeSystem', url: system, content: 'complete',
        concept: [{ code: 'member', display: 'Member', property: properties }],
      };
    }

    it.each(cases)('preserves membership for $name evidence', async ({ properties, issueCodes, inactive }) => {
      const result = await validateCodeInLocalCodeSystem(depsHolding(conceptSystem(properties)), 'member', system, 'Member');

      expect(result).toMatchObject({ valid: true, display: 'Member' });
      expect(result?.issues?.map(issue => issue.code) ?? []).toEqual(issueCodes);
      expect(result?.inactive).toBe(inactive);
      expect(result?.issues?.every(issue => issue.source === 'local-code-system') ?? true).toBe(true);
    });

    it('keeps retired evidence alongside an independent display mismatch', async () => {
      const result = await validateCodeInLocalCodeSystem(
        depsHolding(conceptSystem([{ code: 'status', valueCode: 'retired' }])), 'member', system, 'Wrong',
      );

      expect(result).toMatchObject({ valid: false, reason: 'display-mismatch', display: 'Member' });
      expect(result?.issues?.map(issue => issue.code)).toEqual(['invalid-display', 'code-comment']);
      expect(result?.inactive).toBe(true);
    });

    it('consolidates inactive and retired status into a single retired-and-inactive warning', async () => {
      const result = await validateCodeInLocalCodeSystem(depsHolding(conceptSystem([
        { code: 'inactive', valueBoolean: true }, { code: 'status', valueCode: 'retired' },
      ])), 'member', system);

      expect(result?.issues).toEqual([
        expect.objectContaining({
          code: 'code-comment',
          message: "The concept 'member' has a status of retired and inactive and its use should be reviewed",
          expression: ['property[1].valueCode'],
        }),
      ]);
    });

    it('uses the declared standard status property for the separate retired finding', async () => {
      const codeSystem = conceptSystem([
        { code: 'status', valueCode: 'retired' }, { code: 'lifecycle', valueCode: 'active' },
      ]);
      codeSystem.property = [{ code: 'lifecycle', uri: 'http://hl7.org/fhir/concept-properties#status', type: 'code' }];
      const result = await validateCodeInLocalCodeSystem(depsHolding(codeSystem), 'member', system);

      expect(result?.inactive).toBe(true);
      expect(result?.issues?.map(issue => issue.code)).toEqual(['code-comment']);
    });

    it('preserves consolidated retired and inactive evidence', async () => {
      const result = await validateCodeInLocalCodeSystem(depsHolding(conceptSystem([
        { code: 'inactive', valueBoolean: true }, { code: 'status', valueCode: 'retired' },
      ])), 'member', system);

      expect(result?.valid).toBe(true);
      expect(result?.inactive).toBe(true);
      expect(result?.issues?.map(issue => issue.code)).toEqual(['code-comment']);
    });
  });
});

describe("valueset-local-resource-kind", () => {
  const originalSource = getProfileSource();
  const roots: string[] = [];
  const canonical = 'http://dicom.nema.org/medical/dicom/current/output/chtml/part16/sect_CID_29.html';
  const edition = 'ap88-kind-unit-control';
  // Whole constructed resources preserve CID29 identity for kind controls, not published authority.
  const valueSet = { resourceType: 'ValueSet', url: canonical, version: edition,
    name: 'Cid29KindUnitControl', status: 'active',
    compose: { include: [{ system: 'http://dicom.nema.org/resources/ontology/DCM', concept: [{ code: 'DX' }] }] } };
  const metadataCodeSystem = { resourceType: 'CodeSystem', url: canonical, version: edition,
    name: 'Cid29MetadataKindUnitControl', status: 'active', content: 'not-present' };
  const codingPath = 'ImagingStudy.series[0].modality';

  async function store(entries: Array<{ declaredType: string; body: Record<string, unknown> }>) {
    const root = await mkdtemp(join(tmpdir(), 'records-local-kind-'));
    roots.push(root);
    const packagePath = join(root, 'cid29-kind-control#1.0.0', 'package');
    await mkdir(packagePath, { recursive: true });
    await writeFile(join(packagePath, 'package.json'), JSON.stringify({
      name: 'cid29-kind-control', version: '1.0.0', fhirVersions: ['4.0.1'],
    }));
    const files = entries.map(entry => ({ filename: `${entry.declaredType}-cid29.json`,
      resourceType: entry.declaredType, url: canonical, version: edition }));
    await writeFile(join(packagePath, '.index.json'), JSON.stringify({ 'index-version': 1, files }));
    for (const [index, entry] of entries.entries())
      await writeFile(join(packagePath, files[index].filename), JSON.stringify(entry.body));
    return root;
  }

  function kindIssues(validator: ValueSetValidator, referenceCache = new CodeSystemReferenceLookupCache()) {
    const lookup = validator.getDefinitionLookup();
    return validateCodeSystemReference({ system: canonical, code: 'DX' }, codingPath, 0,
      false, 'syntax', 'R4', undefined, lookup.cache, referenceCache, lookup);
  }

  afterEach(async () => {
    setProfileSource(originalSource);
    clearPackageCanonicalIndex();
    await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
  });

  describe('local selected terminology resource kind', () => {
    it('blocks a declared ValueSet whose actual saved body is a CodeSystem', async () => {
      const root = await store([{ declaredType: 'ValueSet', body: metadataCodeSystem }]);
      const access = new ValueSetPackageResourceAccess([root]);
      await expect(access.findResourceWithStatus(canonical, [], 'ValueSet', '4'))
        .resolves.toEqual({ resource: null, blocked: true });
    });

    it('does not publish a VS-kind error for that contradictory body cold or warm', async () => {
      const root = await store([{ declaredType: 'ValueSet', body: metadataCodeSystem }]);
      const loader = new ValueSetPackageLoader(new ValueSetCache(), new ValueSetPackageResourceAccess([root]));
      const validator = new ValueSetValidator(new ValueSetCache(), undefined, [root]);
      const referenceCache = new CodeSystemReferenceLookupCache();
      for (let round = 0; round < 2; round++) {
        await expect(loader.loadValueSetResource(canonical, 'R4')).resolves.toBeNull();
        expect((await kindIssues(validator, referenceCache))
          .filter(issue => issue.code === 'terminology-coding-system-valueset')).toEqual([]);
      }
    });

    it('keeps a declared CodeSystem whose saved body is a ValueSet blocked and U', async () => {
      const root = await store([{ declaredType: 'ValueSet', body: valueSet },
        { declaredType: 'CodeSystem', body: valueSet }]);
      const validator = new ValueSetValidator(new ValueSetCache(), undefined, [root]);
      const lookup = validator.getDefinitionLookup();
      const referenceCache = new CodeSystemReferenceLookupCache();
      for (let round = 0; round < 2; round++) {
        await expect(lookup.packageLoader.loadValueSetResource(canonical, 'R4')).resolves.toEqual(valueSet);
        await expect(lookup.packageLoader.loadCodeSystemOutcome(canonical, '4'))
          .resolves.toEqual({ codeSystem: null, blocked: true });
        expect((await kindIssues(validator, referenceCache))
          .filter(issue => issue.code === 'terminology-coding-system-valueset')).toEqual([]);
      }
    });

    it('retains N when a genuine selected ValueSet has successful scoped CodeSystem absence', async () => {
      const root = await store([{ declaredType: 'ValueSet', body: valueSet }]);
      const validator = new ValueSetValidator(new ValueSetCache(), undefined, [root]);
      const lookup = validator.getDefinitionLookup();
      await expect(lookup.packageLoader.loadValueSetResource(canonical, 'R4')).resolves.toEqual(valueSet);
      await expect(lookup.packageLoader.loadCodeSystemOutcome(canonical, '4'))
        .resolves.toEqual({ codeSystem: null, blocked: false });
      expect((await kindIssues(validator)).filter(issue => issue.code === 'terminology-coding-system-valueset'))
        .toEqual([expect.objectContaining({ severity: 'error', path: `${codingPath}.system` })]);
    });

    it('retains metadata CodeSystem kind P independently of unavailable membership', async () => {
      const root = await store([{ declaredType: 'ValueSet', body: valueSet },
        { declaredType: 'CodeSystem', body: metadataCodeSystem }]);
      const validator = new ValueSetValidator(new ValueSetCache(), undefined, [root]);
      const lookup = validator.getDefinitionLookup();
      await expect(lookup.packageLoader.loadValueSetResource(canonical, 'R4')).resolves.toEqual(valueSet);
      await expect(lookup.packageLoader.loadCodeSystemOutcome(canonical, '4'))
        .resolves.toEqual({ codeSystem: metadataCodeSystem, blocked: false });
      expect((await kindIssues(validator)).filter(issue => issue.code === 'terminology-coding-system-valueset')).toEqual([]);
    });
  });
});

describe("valueset-server-routing-matrix", () => {
  describe('terminology server routing matrix', () => {
    it('keeps public Snowstorm opt-in while retaining an enabled R4 SNOMED-capable primary', () => {
      expect(DEFAULT_TERMINOLOGY_SERVERS).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: 'csiro-ontoserver-r4',
          enabled: true,
          fhirVersions: ['R4'],
          snomedEditions: ['900000000000207008'],
        }),
        expect.objectContaining({
          id: 'snowstorm-snomedtools',
          enabled: false,
          preferredSystems: ['http://snomed.info/sct'],
        }),
      ]));
    });

    it('routes the International SNOMED module to the preferred Termbox candidate', () => {
      expect(resolveTerminologyServerForSystem(
        { strategy: 'server-first', servers: DEFAULT_TERMINOLOGY_SERVERS },
        'http://snomed.info/sct',
        'http://snomed.info/sct/900000000000207008/version/20230731',
        'R4',
      )).toMatchObject({
        url: 'https://tx.health-samurai.io/fhir/r4', authoritativeSnomedEdition: true,
      });
    });

    it.each([
      ['R4', 'https://tx.fhir.org/r4'],
      ['R5', 'https://tx.fhir.org/r5'],
    ] as const)('routes a national SNOMED edition tx.fhir.org serves to its %s preset', (fhirVersion, url) => {
      expect(resolveTerminologyServerForSystem(
        { strategy: 'server-first', servers: DEFAULT_TERMINOLOGY_SERVERS },
        'http://snomed.info/sct',
        'http://snomed.info/sct/2011000195101/version/20230607',
        fhirVersion,
      )).toMatchObject({ url, authoritativeSnomedEdition: true });
    });

    it('keeps general-purpose presets eligible for other systems after declaring SNOMED editions', () => {
      expect(resolveTerminologyServerForSystem(
        { strategy: 'server-first', serverUrl: 'https://tx.fhir.org/r5', servers: DEFAULT_TERMINOLOGY_SERVERS },
        'http://loinc.org', undefined, 'R4',
      )).toMatchObject({ url: 'https://tx.health-samurai.io/fhir/r4' });
    });

    it('skips an open SNOMED specialist circuit and falls back to the generic server', () => {
      const config = {
        strategy: 'server-first' as const,
        serverUrl: 'https://generic.example/fhir',
        servers: [{
          id: 'snowstorm',
          url: 'https://snowstorm.example/fhir',
          enabled: true,
          circuitOpen: true,
          fhirVersions: ['R4' as const],
          preferredSystems: ['http://snomed.info/sct'],
        }],
      };

      expect(resolveTerminologyServerForSystem(config, 'http://snomed.info/sct')).toBeUndefined();
    });

    it('routes a versioned SNOMED coding to its declared national edition', () => {
      const config = {
        strategy: 'server-first' as const,
        serverUrl: 'https://generic.example/fhir',
        servers: [
          {
            id: 'generic-snomed',
            url: 'https://generic-snomed.example/fhir',
            enabled: true,
            fhirVersions: ['R4' as const],
            preferredSystems: ['http://snomed.info/sct'],
          },
          {
            id: 'uk-edition',
            url: 'https://uk-snomed.example/fhir',
            enabled: true,
            fhirVersions: ['R4' as const],
            preferredSystems: ['http://snomed.info/sct'],
            snomedEditions: ['999000041000000102'],
          },
        ],
      };

      expect(resolveTerminologyServerForSystem(
        config,
        'http://snomed.info/sct',
        'http://snomed.info/sct/999000041000000102/version/20250701',
      )).toEqual({
        url: 'https://uk-snomed.example/fhir',
        auth: undefined,
        authoritativeSnomedEdition: true,
      });
      expect(resolveTerminologyServerForSystem(config, 'http://snomed.info/sct'))
        .toEqual({ url: 'https://generic-snomed.example/fhir', auth: undefined });
    });

    it('routes a SNOMED edition only to a server for the requested FHIR release', () => {
      const config = {
        strategy: 'server-first' as const,
        serverUrl: 'https://r4-snomed.example/fhir',
        servers: [
          {
            id: 'uk-r4',
            url: 'https://r4-snomed.example/fhir',
            enabled: true,
            fhirVersions: ['R4' as const],
            snomedEditions: ['999000041000000102'],
          },
          {
            id: 'uk-r5',
            url: 'https://r5-snomed.example/fhir',
            enabled: true,
            fhirVersions: ['R5' as const],
            snomedEditions: ['999000041000000102'],
          },
        ],
      };
      const version = 'http://snomed.info/sct/999000041000000102/version/20250701';

      expect(resolveTerminologyServerForSystem(config, 'http://snomed.info/sct', version, 'R5'))
        .toEqual({
          url: 'https://r5-snomed.example/fhir',
          auth: undefined,
          authoritativeSnomedEdition: true,
        });
      expect(resolveTerminologyServerForSystem(config, 'http://snomed.info/sct', version, 'R6'))
        .toBeUndefined();
    });

    it('does not route an unmatched SNOMED edition to a preferred or generic server', () => {
      const config = {
        strategy: 'server-first' as const,
        serverUrl: 'https://generic-snomed.example/fhir',
        servers: [
          {
            id: 'generic-snomed',
            url: 'https://generic-snomed.example/fhir',
            enabled: true,
            fhirVersions: ['R4' as const],
            preferredSystems: ['http://snomed.info/sct'],
          },
          {
            id: 'generic',
            url: 'https://generic.example/fhir',
            enabled: true,
            fhirVersions: ['R4' as const],
          },
        ],
      };

      expect(resolveTerminologyServerForSystem(
        config,
        'http://snomed.info/sct',
        'http://snomed.info/sct/999000041000000102/version/20250701',
        'R4',
      )).toBeUndefined();
    });

    it('falls back to the first release-compatible generic server', () => {
      const config = {
        strategy: 'server-first' as const,
        serverUrl: 'https://r4.example/fhir',
        servers: [
          {
            id: 'r4-default',
            url: 'https://r4.example/fhir',
            enabled: true,
            fhirVersions: ['R4' as const],
          },
          {
            id: 'r5-loinc-specialist',
            url: 'https://r5-loinc.example/fhir',
            enabled: true,
            fhirVersions: ['R5' as const],
            preferredSystems: ['http://loinc.org'],
          },
          {
            id: 'r5-generic',
            url: 'https://r5.example/fhir',
            enabled: true,
            fhirVersions: ['R5' as const],
          },
        ],
      };

      const override = resolveTerminologyServerForSystem(
        config,
        'http://example.org/CodeSystem/example',
        undefined,
        'R5',
      );

      expect(override).toEqual({ url: 'https://r5.example/fhir', auth: undefined, isGenericRoute: true });
      expect(hasTerminologyServer(config, override, 'R5')).toBe(true);
      expect(hasTerminologyServer(config, undefined, 'R5')).toBe(true);
    });

    it('normalizes configured SNOMED module IDs and edition URIs', () => {
      expect(extractSnomedEditionIdentifier('999000041000000102'))
        .toBe('999000041000000102');
      expect(extractSnomedEditionIdentifier(
        'http://snomed.info/sct/999000041000000102/version/20250701',
      )).toBe('999000041000000102');
      expect(extractSnomedEditionIdentifier('http://example.org/not-snomed')).toBeUndefined();
    });

    it('isolates expansion caches by FHIR version and endpoint configuration', () => {
      const base = {
        strategy: 'server-first' as const,
        serverUrl: 'https://a.example/fhir',
      };
      expect(getScopedExpansionCacheKey('http://example.org/ValueSet/x', base, 'R4'))
        .not.toBe(getScopedExpansionCacheKey(
          'http://example.org/ValueSet/x',
          { ...base, serverUrl: 'https://b.example/fhir' },
          'R4',
        ));
      expect(getScopedExpansionCacheKey('http://example.org/ValueSet/x', base, 'R4'))
        .not.toBe(getScopedExpansionCacheKey('http://example.org/ValueSet/x', base, 'R5'));
    });

    it('isolates expansion caches when remote expansion policy changes', () => {
      const base = {
        strategy: 'server-first' as const,
        serverUrl: 'https://a.example/fhir',
        serverDelegation: {
          cacheResults: true,
          cacheTTLSeconds: 60,
          expandValueSets: true,
          validateCodes: true,
        },
      };

      expect(getScopedExpansionCacheKey('http://example.org/ValueSet/x', base, 'R4'))
        .not.toBe(getScopedExpansionCacheKey(
          'http://example.org/ValueSet/x',
          {
            ...base,
            serverDelegation: { ...base.serverDelegation, expandValueSets: false },
          },
          'R4',
        ));
    });

    it('isolates expansion caches when a server FHIR release route changes', () => {
      const server = {
        id: 'tx',
        url: 'https://tx.example/fhir',
        enabled: true,
        fhirVersions: ['R4' as const],
      };
      const r4 = {
        strategy: 'server-first' as const,
        serverUrl: server.url,
        servers: [server],
      };
      const r5 = {
        ...r4,
        servers: [{ ...server, fhirVersions: ['R5' as const] }],
      };

      expect(getScopedExpansionCacheKey('http://example.org/ValueSet/x', r4, 'R4'))
        .not.toBe(getScopedExpansionCacheKey('http://example.org/ValueSet/x', r5, 'R4'));
    });

    it('isolates expansion caches by credential scope without exposing credentials', () => {
      const base = {
        auth: { type: 'bearer' as const, token: 'tenant-a-secret' },
        serverUrl: 'https://shared.example/fhir',
        strategy: 'server-first' as const,
      };
      const firstKey = getScopedExpansionCacheKey('http://example.org/ValueSet/x', base, 'R4');
      const secondKey = getScopedExpansionCacheKey(
        'http://example.org/ValueSet/x',
        { ...base, auth: { type: 'bearer', token: 'tenant-b-secret' } },
        'R4',
      );

      expect(firstKey).not.toBe(secondKey);
      expect(firstKey).not.toContain('tenant-a-secret');
      expect(secondKey).not.toContain('tenant-b-secret');
    });
  });
});

describe("valueset-snapshot-isolation", () => {
  afterEach(() => { setProfileSource({}); vi.unstubAllGlobals(); });

  describe('snapshot terminology execution', () => {
    it('returns an unresolved result for a frozen unavailable required binding without provider fallback', async () => {
      const fetch = vi.fn(() => { throw new Error('Unexpected external request'); });
      vi.stubGlobal('fetch', fetch);
      setProfileSource({ findCanonicalResource: async () => null });
      const validator = new ValueSetValidator();
      const settings = createDefaultValidationSettings('R4');
      settings.terminologyResolution!.snapshot = { sha256: 'a'.repeat(64) };
      validator.setResolutionConfig(buildTerminologyResolutionConfig(settings));
      const result = await validator.withSourceContext({ organizationId: 1, serverId: 491, fhirVersion: 'R4', terminologySnapshotSha256: 'a'.repeat(64) },
        () => validator.resolveCodeBindingForBinding('example', 'https://www.meddra.org', 'https://example.test/required-vs', 'required', 'R4'));
      expect(result).not.toBe('valid');
      expect(result).not.toBe('invalid');
      const unavailable = await validator.withSourceContext({ organizationId: 1, serverId: 491, fhirVersion: 'R4', terminologySnapshotSha256: 'a'.repeat(64) },
        () => validator.validateCodeInCodeSystem('example', 'https://www.meddra.org', undefined, 'R4'));
      expect(unavailable.reason).toBe('snapshot-unavailable');
      expect(isVerifiedCodeSystemResult(unavailable)).toBe(false);
      expect(buildCodeSystemResultIssues({ system: 'https://www.meddra.org', code: 'example' }, unavailable, 'AdverseEvent.event.coding', 0, true))
        .toEqual([expect.objectContaining({ code: 'terminology-codesystem-unverified', details: expect.objectContaining({ validationComplete: false }) })]);
      expect(fetch).not.toHaveBeenCalled();
    });
    it('keeps overlapping snapshots separate and never falls through to mutable stores or external requests', async () => {
      const fetch = vi.fn(() => { throw new Error('Unexpected external request'); });
      vi.stubGlobal('fetch', fetch);
      const canonical = 'https://example.test/value-set';
      const system = 'https://example.test/code-system';
      const source = vi.fn(async (url: string, type: string, _version: string | undefined, context?: ProfileSourceContext) => {
        await Promise.resolve();
        if (url !== canonical || type !== 'ValueSet') return null;
        return { resourceType: 'ValueSet', url: canonical, status: 'active', compose: {
          include: [{ system, concept: [{ code: context?.terminologySnapshotSha256 === 'a'.repeat(64) ? 'A' : 'B' }] }],
        } };
      });
      setProfileSource({ findCanonicalResource: source });
      const validator = new ValueSetValidator();
      const settings = createDefaultValidationSettings('R4');
      settings.terminologyResolution!.snapshot = { sha256: 'a'.repeat(64) };
      validator.setResolutionConfig(buildTerminologyResolutionConfig(settings));
      const run = (hash: string, code: string) => validator.withSourceContext({ organizationId: 1, fhirVersion: 'R4',
        terminologySnapshotSha256: hash.repeat(64) }, () => validator.resolveCodeBindingForBinding(code, system, canonical, 'required', 'R4'));
      expect(await Promise.all([run('a', 'A'), run('b', 'A'), run('b', 'B'), run('a', 'B')]))
        .toEqual(['valid', 'invalid', 'valid', 'invalid']);
      const missing = await validator.withSourceContext({ organizationId: 1, fhirVersion: 'R4', terminologySnapshotSha256: 'a'.repeat(64) },
        () => validator.getDefinitionLookup().packageLoader.loadValueSetResource('http://hl7.org/fhir/ValueSet/administrative-gender', 'R4'));
      expect(missing).toBeNull();
      expect(fetch).not.toHaveBeenCalled();
      expect(validator.getResolutionConfig()).toMatchObject({ strategy: 'local-only', servers: [] });
    });
  });
});

describe("valueset-terminology-server-fallback", () => {
  const TERMBOX = 'https://tx.health-samurai.io/fhir/r4';
  const CSIRO = 'https://r4.ontoserver.csiro.au/fhir';
  const TX_R4 = 'https://tx.fhir.org/r4';
  const VSAC_RACE = 'http://cts.nlm.nih.gov/fhir/ValueSet/2.16.840.1.113883.4.642.2.575';
  const CDC_RACE = 'urn:oid:2.16.840.1.113883.6.238';

  const defaultConfig: TerminologyResolutionConfig = {
    strategy: 'local-first',
    serverUrl: CSIRO,
    servers: DEFAULT_TERMINOLOGY_SERVERS,
  };

  function apiClientAnswering(answers: Record<string, 'valid' | 'invalid' | 'unverified'>): {
    client: TerminologyApiClient;
    validateCodeAttempt: ReturnType<typeof vi.fn>;
  } {
    const validateCodeAttempt = vi.fn(async (
      _code: string,
      _system: string | undefined,
      _valueSetUrl: string,
      _strength: unknown,
      override?: { url: string },
    ) => {
      const serverUrl = override?.url ?? CSIRO;
      const outcome = answers[serverUrl] ?? 'unverified';
      return {
        outcome,
        accepted: outcome === 'valid',
        serverUrl,
        ...(outcome === 'unverified' ? { reason: 'value-set-not-found' } : {}),
      };
    });
    return { client: { validateCodeAttempt } as unknown as TerminologyApiClient, validateCodeAttempt };
  }

  function packageLoaderWith(valueSet?: ValueSet): ValueSetPackageLoader {
    return { loadValueSetResource: async () => valueSet } as unknown as ValueSetPackageLoader;
  }

  describe('fallback terminology servers for a release', () => {
    it('lists the other enabled servers of the release after the routed default, in settings order', () => {
      expect(listFallbackTerminologyServers(defaultConfig, undefined, CDC_RACE, undefined, 'R4'))
        .toEqual([{ url: TERMBOX, auth: undefined }, { url: TX_R4, auth: undefined }]);
      expect(listFallbackTerminologyServers(defaultConfig, { url: TX_R4 }, CDC_RACE, undefined, 'R4'))
        .toEqual([{ url: TERMBOX, auth: undefined }, { url: CSIRO, auth: undefined }]);
    });

    it('skips servers of another release and keeps SNOMED edition requests on edition servers', () => {
      expect(listFallbackTerminologyServers(defaultConfig, undefined, 'http://loinc.org', undefined, 'R5'))
        .toEqual([{ url: 'https://tx.fhir.org/r5', auth: undefined }]);
      expect(listFallbackTerminologyServers(
        defaultConfig, { url: TX_R4 }, 'http://snomed.info/sct', 'http://snomed.info/sct/900000000000207008', 'R4',
      )).toEqual([{ url: TERMBOX, auth: undefined, authoritativeSnomedEdition: true }, { url: CSIRO, auth: undefined, authoritativeSnomedEdition: true }]);
      expect(listFallbackTerminologyServers(
        defaultConfig, { url: CSIRO }, 'http://snomed.info/sct', 'http://snomed.info/sct/900000000000207008', 'R4',
      )).toEqual([{ url: TERMBOX, auth: undefined, authoritativeSnomedEdition: true }, { url: TX_R4, auth: undefined, authoritativeSnomedEdition: true }]);
      expect(listFallbackTerminologyServers(
        defaultConfig, { url: CSIRO }, 'http://snomed.info/sct', 'http://snomed.info/sct/11000274103', 'R4',
      )).toEqual([]);
    });
  });

  describe('value set validate-code delegation across servers', () => {
    const request = (client: TerminologyApiClient, extra: Partial<Parameters<typeof validateCodeViaTerminologyServerWithFilters>[0]> = {}) =>
      validateCodeViaTerminologyServerWithFilters({
        apiClient: client,
        packageLoader: packageLoaderWith(),
        hasTerminologyServer: () => true,
        code: '2106-3',
        system: CDC_RACE,
        valueSetUrl: VSAC_RACE,
        bindingStrength: 'required',
        override: undefined,
        fhirVersion: 'R4',
        fallbackServers: [{ url: TX_R4 }],
        ...extra,
      });

    it('asks the next server when the routed server cannot resolve the value set', async () => {
      const { client, validateCodeAttempt } = apiClientAnswering({ [CSIRO]: 'unverified', [TX_R4]: 'valid' });
      const attempts: TerminologyServerAttempt[] = [];

      await expect(request(client, { attempts })).resolves.toBe('valid');

      expect(validateCodeAttempt.mock.calls.map(call => call[4]?.url)).toEqual([undefined, TX_R4]);
      expect(attempts).toEqual([{ url: CSIRO, reason: 'value-set-not-found' }]);
    });

    it('keeps an authoritative answer of the routed server without asking further', async () => {
      const { client, validateCodeAttempt } = apiClientAnswering({ [CSIRO]: 'invalid', [TX_R4]: 'valid' });

      await expect(request(client)).resolves.toBe('invalid');

      expect(validateCodeAttempt).toHaveBeenCalledTimes(1);
    });

    it('stays unverified once every server has been asked, naming each attempt', async () => {
      const { client, validateCodeAttempt } = apiClientAnswering({});
      const attempts: TerminologyServerAttempt[] = [];

      await expect(request(client, { attempts })).resolves.toBe('unverified');

      expect(validateCodeAttempt).toHaveBeenCalledTimes(2);
      expect(attempts).toEqual([
        { url: CSIRO, reason: 'value-set-not-found' },
        { url: TX_R4, reason: 'value-set-not-found' },
      ]);
    });

    it('retries each server with the package definition before moving on', async () => {
      const definition: ValueSet = {
        resourceType: 'ValueSet',
        url: VSAC_RACE,
        status: 'active',
        compose: { include: [{ system: CDC_RACE, concept: [{ code: '2106-3' }] }] },
      };
      const validateCodeAttempt = vi.fn()
        .mockResolvedValueOnce({ outcome: 'unverified', accepted: false, reason: 'value-set-not-found' })
        .mockResolvedValueOnce({ outcome: 'unverified', accepted: false, reason: 'value-set-not-found' })
        .mockResolvedValueOnce({ outcome: 'valid', accepted: true });
      const client = { validateCodeAttempt } as unknown as TerminologyApiClient;

      await expect(request(client, { packageLoader: packageLoaderWith(definition) })).resolves.toBe('valid');

      expect(validateCodeAttempt.mock.calls.map(call => [call[4]?.url, call[6] !== undefined]))
        .toEqual([[undefined, false], [undefined, true], [TX_R4, false]]);
    });
  });

  describe('code system operations delegation', () => {
    it('hands the release fallbacks to the value set check', async () => {
      const { client, validateCodeAttempt } = apiClientAnswering({ [CSIRO]: 'unverified', [TX_R4]: 'valid' });
      const operations = new ValueSetCodeSystemOperations({
        apiClient: client,
        cache: {} as unknown as ValueSetCache,
        getResolutionConfig: () => defaultConfig,
        packageLoader: packageLoaderWith(),
      });

      await expect(operations.validateViaServer({
        code: 'MA',
        system: 'https://www.usps.com/',
        valueSetUrl: 'http://terminology.hl7.org/ValueSet/USPS-State',
        bindingStrength: 'extensible',
        fhirVersion: 'R4',
      })).resolves.toBe('valid');

      expect(validateCodeAttempt.mock.calls.map(call => call[4]?.url)).toEqual([undefined, TERMBOX, TX_R4]);
    });
  });
});

describe("valueset-two-phase-enforce", () => {
  const SYSTEM = 'https://example.test/CodeSystem/MixedCase';
  const VS_URL = 'https://example.test/ValueSet/case-policy';

  const makeValueSet = (): ValueSet => ({
    resourceType: 'ValueSet',
    url: VS_URL,
    version: '1',
    status: 'active',
    expansion: {
      total: 1,
      contains: [{ system: SYSTEM, code: 'alpha' }],
    },
  });

  const makeCodeSystem = (caseSensitive: boolean): CodeSystem => ({
    resourceType: 'CodeSystem',
    url: SYSTEM,
    version: '1',
    caseSensitive,
    content: 'complete',
    concept: [{ code: 'alpha' }],
  });

  afterEach(() => vi.restoreAllMocks());

  describe('validateValueSetMembership wrong CodeSystem rejection (#1.3)', () => {
    it('rejects a code from a different CodeSystem even when expandedCodes also stores bare codes', async () => {
      const diagnostics = createEmptyTerminologyDiagnostics();
      const expanded = new Set([
        'http://hl7.org/fhir/administrative-gender|male',
        'male',
      ]);
      const deps = {
        apiClient: {} as never,
        getExpandedValueSet: async () => expanded,
        packageLoader: {
          loadValueSetResource: async () => null,
          loadCodeSystemForValueSet: async () => null,
          getIncludeConceptFilters: async () => [],
          hasIncompleteExpansion: async () => false,
        } as never,
        resolutionConfig: { strategy: 'local-only' as const },
        terminologyDiagnostics: diagnostics,
        twoPhaseShadow: {
          lookup: async () => undefined,
          getEnforcedResult: () => undefined,
          finish: (_lookup: unknown, result: boolean) => result,
        } as never,
      };

      await expect(validateValueSetMembership(
        deps,
        'male',
        'http://wrong.example',
        'http://hl7.org/fhir/ValueSet/administrative-gender',
        'R4',
      )).resolves.toBe(false);

      await expect(validateValueSetMembership(
        deps,
        'male',
        'http://hl7.org/fhir/administrative-gender',
        'http://hl7.org/fhir/ValueSet/administrative-gender',
        'R4',
      )).resolves.toBe(true);

      await expect(validateValueSetMembership(
        deps,
        'male',
        undefined,
        'http://hl7.org/fhir/ValueSet/administrative-gender',
        'R4',
      )).resolves.toBe(true);
    });
  });

  describe('Two-Phase Terminology enforce mode casePolicy=unknown and server-first (#1.4)', () => {
    function createPackageLoader(vs: ValueSet, cs: CodeSystem | null) {
      return {
        loadValueSetResource: vi.fn(async () => vs),
        loadCodeSystem: vi.fn(async () => cs),
        loadCodeSystemForValueSet: vi.fn(async () => cs),
        getIncludeConceptFilters: vi.fn(async () => []),
        getUnenumerableSystemIncludes: vi.fn(async () => []),
        hasIncompleteExpansion: vi.fn(async () => false),
        getComposeSystems: vi.fn(async () => [SYSTEM]),
      };
    }

    it('defers case-variant miss in resolveValueSetCodeBinding when casePolicy is unknown', async () => {
      const loader = createPackageLoader(makeValueSet(), null);
      const twoPhaseShadow = new TwoPhaseShadowEvaluator(loader as never, {
        enabled: true,
        mode: 'enforce',
      });
      const diagnostics = createEmptyTerminologyDiagnostics();
      const validateViaServer = vi.fn(async () => 'unverified' as const);

      const deps = {
        getExpandedValueSet: vi.fn(async () => new Set([`${SYSTEM}|alpha`, 'alpha'])),
        hasTerminologyServer: () => false,
        packageLoader: loader as never,
        resolutionConfig: { strategy: 'local-only' as const },
        resolveServerForSystem: () => undefined,
        terminologyDiagnostics: diagnostics,
        twoPhaseShadow,
        validateViaServer,
      };

      await expect(resolveValueSetCodeBinding(deps, 'ALPHA', SYSTEM, VS_URL, 'required', 'R4'))
        .resolves.toBe('unverified');
      await expect(resolveValueSetCodeBinding(deps, 'alpha', SYSTEM, VS_URL, 'required', 'R4'))
        .resolves.toBe('valid');
      await expect(resolveValueSetCodeBinding(deps, 'other', SYSTEM, VS_URL, 'required', 'R4'))
        .resolves.toBe('invalid');
    });

    it('delegates case-variant miss to TX server in resolveValueSetCodeBinding when casePolicy is unknown', async () => {
      const loader = createPackageLoader(makeValueSet(), null);
      const twoPhaseShadow = new TwoPhaseShadowEvaluator(loader as never, {
        enabled: true,
        mode: 'enforce',
      });
      const validateViaServer = vi.fn(async () => 'valid' as const);

      const outcome = await resolveValueSetCodeBinding({
        getExpandedValueSet: vi.fn(async () => new Set([`${SYSTEM}|alpha`])),
        hasTerminologyServer: () => true,
        packageLoader: loader as never,
        resolutionConfig: {
          strategy: 'local-first',
          serverDelegation: { validateCodes: true, expandValueSets: true },
        },
        resolveServerForSystem: () => undefined,
        terminologyDiagnostics: createEmptyTerminologyDiagnostics(),
        twoPhaseShadow,
        validateViaServer,
      }, 'ALPHA', SYSTEM, VS_URL, 'required', 'R4');

      expect(outcome).toBe('valid');
      expect(validateViaServer).toHaveBeenCalledTimes(1);
    });

    it('defers case-variant miss in validateValueSetMembership when casePolicy is unknown, and still enforces when sensitive', async () => {
      const unknownLoader = createPackageLoader(makeValueSet(), null);
      const unknownDiagnostics = createEmptyTerminologyDiagnostics();
      const unknownShadow = new TwoPhaseShadowEvaluator(unknownLoader as never, {
        enabled: true,
        mode: 'enforce',
      });
      const unknownExpanded = vi.fn(async () => new Set([`${SYSTEM}|alpha`]));

      await expect(validateValueSetMembership({
        apiClient: {} as never,
        getExpandedValueSet: unknownExpanded,
        packageLoader: unknownLoader as never,
        resolutionConfig: { strategy: 'local-only' },
        terminologyDiagnostics: unknownDiagnostics,
        twoPhaseShadow: unknownShadow,
      }, 'ALPHA', SYSTEM, VS_URL, 'R4')).resolves.toBe(true);
      expect(unknownDiagnostics.failOpenMembershipChecks.byReason['incomplete-expansion']).toBe(1);

      const sensitiveLoader = createPackageLoader(makeValueSet(), makeCodeSystem(true));
      const sensitiveShadow = new TwoPhaseShadowEvaluator(sensitiveLoader as never, {
        enabled: true,
        mode: 'enforce',
      });
      const sensitiveExpanded = vi.fn(async () => new Set([`${SYSTEM}|alpha`]));

      await expect(validateValueSetMembership({
        apiClient: {} as never,
        getExpandedValueSet: sensitiveExpanded,
        packageLoader: sensitiveLoader as never,
        resolutionConfig: { strategy: 'local-only' },
        terminologyDiagnostics: createEmptyTerminologyDiagnostics(),
        twoPhaseShadow: sensitiveShadow,
      }, 'ALPHA', SYSTEM, VS_URL, 'R4')).resolves.toBe(false);
      expect(sensitiveExpanded).not.toHaveBeenCalled();
    });

    it('respects strategy=server-first in enforce mode instead of short-circuiting ahead of server expansion', async () => {
      vi.spyOn(ValueSetPackageResourceAccess.prototype, 'getPackageDirectories').mockReturnValue([]);
      const expandSpy = vi.spyOn(TerminologyApiClient.prototype, 'expandValueSetWithProvenance')
        .mockResolvedValue({
          codes: new Set([`${SYSTEM}|server-only`]),
          provenance: { origin: 'live-expand', serverUrl: 'https://tx.example.test/r4' },
        });

      const validator = new ValueSetValidator(new ValueSetCache(), undefined, []);
      validator.setResolutionConfig({
        strategy: 'server-first',
        serverUrl: 'https://tx.example.test/r4',
        serverDelegation: { expandValueSets: true, validateCodes: false },
        twoPhaseExpansion: { enabled: true, mode: 'enforce' },
      });
      validator.registerExternalTerminologyResource(makeCodeSystem(true), 'R4');
      validator.registerExternalTerminologyResource(makeValueSet(), 'R4');

      // Local two-phase expansion has 'alpha' (not 'server-only'), while server-first has 'server-only' (not 'alpha').
      await expect(validator.resolveCodeBindingForBinding(
        'server-only',
        SYSTEM,
        VS_URL,
        'required',
        'R4',
      )).resolves.toBe('valid');
      await expect(validator.resolveCodeBindingForBinding(
        'alpha',
        SYSTEM,
        VS_URL,
        'required',
        'R4',
      )).resolves.toBe('invalid');
      await expect(validator.isCodeInValueSet('server-only', SYSTEM, VS_URL, 'R4')).resolves.toBe(true);
      await expect(validator.isCodeInValueSet('alpha', SYSTEM, VS_URL, 'R4')).resolves.toBe(false);
      expect(expandSpy).toHaveBeenCalled();
    });

    it('never enforces partial expansions and does not count expected partial-coverage misses as shadow mismatches', async () => {
      const partialVs: ValueSet = {
        resourceType: 'ValueSet',
        url: 'https://example.test/ValueSet/partial-snomed',
        status: 'active',
        compose: {
          include: [{
            system: 'http://snomed.info/sct',
            filter: [{ property: 'concept', op: 'is-a', value: '404684003' }],
          }],
        },
      };
      const loader = createPackageLoader(partialVs, null);
      const shadow = new TwoPhaseShadowEvaluator(loader as never, {
        enabled: true,
        mode: 'enforce',
        logMismatches: true,
      });

      const lookup = await shadow.lookup('260385009', 'http://snomed.info/sct', partialVs.url, 'R4');
      expect(lookup).toMatchObject({ status: 'unknown', coverage: 'partial' });
      expect(shadow.getEnforcedResult(lookup)).toBeUndefined();
      expect(shadow.finish(lookup, true, {
        code: '260385009',
        system: 'http://snomed.info/sct',
        valueSetUrl: partialVs.url,
      })).toBe(true);
      expect(shadow.getStats()).toMatchObject({
        lookups: 1,
        misses: 0,
        unknown: 1,
        enforced: 0,
        mismatches: 0,
      });
    });

    it('graduates complete local closed ValueSets to fast-path by default while honoring off/shadow/enforce and preserving display/version/inactive checks', async () => {
      const loader = createPackageLoader(makeValueSet(), makeCodeSystem(true));
      const defaultShadow = new TwoPhaseShadowEvaluator(loader as never, undefined);
      const expandedSpy = vi.fn(async () => new Set([`${SYSTEM}|alpha`]));

      await expect(resolveValueSetCodeBinding({
        getExpandedValueSet: expandedSpy,
        hasTerminologyServer: () => false,
        packageLoader: loader as never,
        resolutionConfig: { strategy: 'local-only' },
        resolveServerForSystem: () => undefined,
        terminologyDiagnostics: createEmptyTerminologyDiagnostics(),
        twoPhaseShadow: defaultShadow,
        validateViaServer: async () => 'unverified' as const,
      }, 'alpha', SYSTEM, VS_URL, 'required', 'R4')).resolves.toBe('valid');
      expect(expandedSpy).not.toHaveBeenCalled();
      expect(defaultShadow.getStats()).toMatchObject({ lookups: 1, hits: 1, enforced: 1, mismatches: 0 });

      // Explicit off and shadow overrides remain intact
      const offShadow = new TwoPhaseShadowEvaluator(loader as never, { enabled: false, mode: 'shadow' });
      expect(await offShadow.lookup('alpha', SYSTEM, VS_URL, 'R4')).toBeUndefined();
      const shadowOnly = new TwoPhaseShadowEvaluator(loader as never, { enabled: true, mode: 'shadow' });
      const shadowLookup = await shadowOnly.lookup('alpha', SYSTEM, VS_URL, 'R4');
      expect(shadowLookup).toMatchObject({ status: 'hit', coverage: 'complete' });
      expect(shadowOnly.getEnforcedResult(shadowLookup)).toBeUndefined();

      // 0 parity drift on display, version, and inactive checks in ValueSetValidator.validateBinding
      const csWithDisplay: CodeSystem = {
        resourceType: 'CodeSystem', url: SYSTEM, version: '1.0.0', status: 'active',
        caseSensitive: true, content: 'complete',
        concept: [
          { code: 'alpha', display: 'Alpha Label' },
          { code: 'retired-code', display: 'Retired', property: [{ code: 'inactive', valueBoolean: true }] },
        ],
      };
      const vsActive: ValueSet = {
        resourceType: 'ValueSet', url: VS_URL, version: '1.0.0', status: 'active',
        compose: { include: [{ system: SYSTEM, concept: [{ code: 'alpha' }] }] },
      };
      const vsVersioned: ValueSet = {
        resourceType: 'ValueSet', url: `${VS_URL}-versioned`, version: '1.0.0', status: 'active',
        compose: { include: [{ system: SYSTEM, version: '1.0.0', concept: [{ code: 'alpha' }] }] },
      };
      const vsNoInactive: ValueSet = {
        resourceType: 'ValueSet', url: `${VS_URL}-no-inactive`, version: '1.0.0', status: 'active',
        compose: { inactive: false, include: [{ system: SYSTEM }] },
      };

      const runParityCheck = async (twoPhaseExpansion?: { enabled: boolean; mode: 'shadow' | 'enforce' }) => {
        const validator = new ValueSetValidator(new ValueSetCache(), undefined, []);
        validator.setResolutionConfig({ strategy: 'local-only', ...(twoPhaseExpansion ? { twoPhaseExpansion } : {}) });
        validator.registerExternalTerminologyResource(csWithDisplay, 'R4');
        validator.registerExternalTerminologyResource(vsActive, 'R4');
        validator.registerExternalTerminologyResource(vsVersioned, 'R4');
        validator.registerExternalTerminologyResource(vsNoInactive, 'R4');
        const displayIssues = await validator.validateBinding(
          { system: SYSTEM, code: 'alpha', display: 'Wrong Display' },
          { strength: 'required', valueSet: VS_URL },
          'Observation.code', { fhirVersion: 'R4' },
        );
        const versionIssues = await validator.validateBinding(
          { system: SYSTEM, version: '9.9.9', code: 'alpha' },
          { strength: 'required', valueSet: `${VS_URL}-versioned` },
          'Observation.code', { fhirVersion: 'R4' },
        );
        const inactiveIssues = await validator.validateBinding(
          { system: SYSTEM, code: 'retired-code' },
          { strength: 'required', valueSet: `${VS_URL}-no-inactive` },
          'Observation.status', { fhirVersion: 'R4' },
        );
        return {
          displayCodes: displayIssues.map(i => i.code).sort(),
          versionCodes: versionIssues.map(i => i.code).sort(),
          inactiveCodes: inactiveIssues.map(i => i.code).sort(),
        };
      };

      const withDefault = await runParityCheck(undefined);
      const withOff = await runParityCheck({ enabled: false, mode: 'shadow' });
      expect(withDefault).toEqual(withOff);
      expect(withDefault.displayCodes).toEqual(expect.arrayContaining(['terminology-display-mismatch']));
      expect(withDefault.versionCodes).toEqual(expect.arrayContaining(['terminology-code-system-version-mismatch']));
      expect(withDefault.inactiveCodes).toEqual(expect.arrayContaining(['terminology-code-inactive']));
    });
  });
});
