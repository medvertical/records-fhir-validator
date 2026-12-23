import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setProfileSource } from '../../persistence';
import type { RemoteValueSetValidationResult } from '../code-system-validation-evidence';
import type { TerminologyApiClient } from '../terminology-api-client';
import { createEmptyTerminologyDiagnostics, resolveVersionedLocalBinding } from '../valueset-code-binding-subresolvers';
import { resolveBindingCodeSystemVersion, resolveValueSetCodeBinding } from '../valueset-compose-filter-validator';
import type { CodeBindingOutcome, CodeSystem, TerminologyResolutionConfig, ValueSet, ValueSetComposeInclude } from '../valueset-types.js';
import { ValueSetValidator } from '../valueset-validator';

describe("valueset-unverified-binding-diagnostics", () => {
  const VS_URL = 'https://example.test/ValueSet/unverified-diagnostics';
  const CS_URL = 'https://example.test/CodeSystem/unverified-diagnostics';
  const ROUTED = 'https://tx.example.test/r4';
  const FALLBACK = 'https://tx-fallback.example.test/r4';
  const coding = { coding: [{ system: CS_URL, code: 'A' }] };
  const binding = { strength: 'extensible' as const, valueSet: VS_URL };

  const originalPackageCachePath = process.env.FHIR_PACKAGE_CACHE_PATH;
  let emptyCacheDir: string;

  beforeEach(async () => {
    emptyCacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'records-empty-cache-'));
    process.env.FHIR_PACKAGE_CACHE_PATH = emptyCacheDir;
  });

  afterEach(async () => {
    setProfileSource({});
    if (originalPackageCachePath === undefined) delete process.env.FHIR_PACKAGE_CACHE_PATH;
    else process.env.FHIR_PACKAGE_CACHE_PATH = originalPackageCachePath;
    await fs.rm(emptyCacheDir, { recursive: true, force: true });
  });

  function serverAnswering(
    results: Record<string, Partial<RemoteValueSetValidationResult>>,
  ): ValueSetValidator {
    const validator = new ValueSetValidator();
    validator.setResolutionConfig({
      strategy: 'local-first',
      serverUrl: ROUTED,
      servers: [
        { id: 'routed', url: ROUTED, enabled: true, fhirVersions: ['R4'] },
        { id: 'fallback', url: FALLBACK, enabled: true, fhirVersions: ['R4'] },
      ],
      reportUnverifiedBindings: true,
    });
    const validateCodeAttempt = vi.fn(async (
      _code: string,
      _system: string | undefined,
      _valueSetUrl: string,
      _strength: unknown,
      override?: { url: string },
    ) => {
      const serverUrl = override?.url ?? ROUTED;
      return { outcome: 'unverified', accepted: false, serverUrl, ...results[serverUrl] };
    });
    const apiClient = (validator as unknown as { runtime: { apiClient: TerminologyApiClient } }).runtime.apiClient;
    Object.assign(apiClient, { validateCodeAttempt });
    return validator;
  }

  function localOnly(): ValueSetValidator {
    const validator = new ValueSetValidator();
    validator.setResolutionConfig({ strategy: 'local-only', serverUrl: undefined, reportUnverifiedBindings: true });
    return validator;
  }

  async function firstDetails(validator: ValueSetValidator): Promise<Record<string, unknown>> {
    const issues = await validator.validateBinding(coding, binding, 'Observation.code', { fhirVersion: 'R4' });
    expect(issues).toHaveLength(1);
    return { ...issues[0].details, issueCode: issues[0].code, severity: issues[0].severity };
  }

  describe('unverified binding diagnostics', () => {
    it('explains a missing definition when no server was asked', async () => {
      const details = await firstDetails(localOnly());

      expect(details).toMatchObject({
        issueCode: 'terminology-binding-unverified',
        reason: 'binding-unverified',
        terminologyDiagnostic: {
          kind: 'binding-unverified',
          cause: 'empty-expansion',
          localExpansion: 'none',
          serverAttempts: [],
          serverSkipped: 'delegation-disabled',
          packageScope: 'none',
        },
      });
      expect(details.recommendation).toContain('no terminology server was asked');
    });

    it('names every server that did not know the value set', async () => {
      const details = await firstDetails(serverAnswering({
        [ROUTED]: { reason: 'value-set-not-found' },
        [FALLBACK]: { reason: 'value-set-not-found' },
      }));

      expect(details).toMatchObject({
        issueCode: 'terminology-binding-unverified',
        terminologyDiagnostic: {
          cause: 'empty-expansion',
          serverAttempts: [
            { url: ROUTED, reason: 'value-set-not-found' },
            { url: FALLBACK, reason: 'value-set-not-found' },
          ],
        },
      });
      expect(details.recommendation).toContain('terminology servers do not know it');
    });

    it('reports an execution failure when every server failed instead of answering', async () => {
      const details = await firstDetails(serverAnswering({
        [ROUTED]: { reason: 'server-failure' },
        [FALLBACK]: { reason: 'circuit-open' },
      }));

      expect(details).toMatchObject({
        issueCode: 'terminology-server-failure',
        severity: 'information',
        reason: 'server-failure',
        terminologyDiagnostic: { kind: 'terminology-server-failure' },
      });
      expect(details.recommendation).toContain('did not return a usable validation result');
    });

    it('records that the tenant packages were part of the search', async () => {
      setProfileSource({ findCanonicalResource: vi.fn(async () => null) });
      const validator = localOnly();
      validator.setSourceContext({ organizationId: 7, fhirVersion: 'R4' });

      const details = await firstDetails(validator);

      expect(details.terminologyDiagnostic).toMatchObject({ packageScope: 'tenant' });
    });

    it('marks a found but locally unenumerable definition as incomplete', async () => {
      const valueSet: ValueSet = {
        resourceType: 'ValueSet',
        url: VS_URL,
        status: 'active',
        compose: { include: [{ system: CS_URL, filter: [{ property: 'concept', op: 'is-a', value: 'root' }] }] },
      };
      setProfileSource({
        findCanonicalResource: vi.fn(async (_url: string, resourceType: string) =>
          resourceType === 'ValueSet' ? valueSet : null),
      });
      const validator = localOnly();
      validator.setSourceContext({ organizationId: 7, fhirVersion: 'R4' });

      const details = await firstDetails(validator);

      expect(details.terminologyDiagnostic).toMatchObject({
        cause: 'unenumerable-system-include',
        localExpansion: 'none',
        packageScope: 'tenant',
      });
      expect(details.recommendation).toContain('compose rules cannot be evaluated locally');
    });
  });
});

describe("valueset-versioned-binding-resolution", () => {
  const SYSTEM = 'http://snomed.info/sct';
  const VERSION = 'http://snomed.info/sct/999000041000000102/version/20250701';
  const VALUE_SET = 'http://example.test/ValueSet/uk-codes';

  function createHarness(remoteResult: CodeBindingOutcome) {
    const getExpandedValueSet = vi.fn(async () => new Set([`${SYSTEM}|123`]));
    const lookup = vi.fn(async () => ({
      status: 'hit' as const,
      coverage: 'complete' as const,
      source: 'test',
    }));
    const validateViaServer = vi.fn(async () => remoteResult);
    const packageLoader = {
      loadCodeSystem: vi.fn(async (): Promise<CodeSystem | null> => null),
      loadValueSetResource: vi.fn(async (): Promise<ValueSet | null> => null),
    };
    const terminologyDiagnostics = createEmptyTerminologyDiagnostics();
    const resolutionConfig: TerminologyResolutionConfig = {
      strategy: 'server-first',
      serverDelegation: {
        cacheResults: false,
        cacheTTLSeconds: 0,
        expandValueSets: false,
        validateCodes: true,
      },
    };
    return {
      deps: {
        getExpandedValueSet,
        hasTerminologyServer: vi.fn(() => true),
        packageLoader: packageLoader as never,
        resolutionConfig,
        resolveServerForSystem: vi.fn(() => ({
          url: 'https://uk-snomed.example/fhir',
          authoritativeSnomedEdition: true,
        })),
        terminologyDiagnostics,
        twoPhaseShadow: {
          finish: vi.fn((_lookup: unknown, result: boolean) => result),
          getEnforcedResult: vi.fn(() => true),
          lookup,
        } as never,
        validateViaServer,
      },
      getExpandedValueSet,
      packageLoader,
      lookup,
      terminologyDiagnostics,
      validateViaServer,
    };
  }

  describe('versioned ValueSet binding resolution', () => {
    it.each(['local-first', 'local-only', 'server-first'] as const)('uses exact local evidence under %s without using versionless expansion shortcuts', async strategy => {
      const harness = createHarness('unverified');
      harness.deps.resolutionConfig.strategy = strategy;
      harness.packageLoader.loadCodeSystem.mockResolvedValue({ resourceType: 'CodeSystem', url: SYSTEM,
        version: VERSION, content: 'complete', concept: [{ code: '123' }] });
      harness.packageLoader.loadValueSetResource.mockResolvedValue({ resourceType: 'ValueSet', url: VALUE_SET,
        status: 'active', compose: { include: [{ system: SYSTEM }] } });
      await expect(resolveValueSetCodeBinding(harness.deps, '123', SYSTEM, VALUE_SET, 'required', 'R4', undefined, VERSION)).resolves.toBe('valid');
      expect(harness.validateViaServer).toHaveBeenCalledTimes(strategy === 'server-first' ? 1 : 0);
      expect(harness.getExpandedValueSet).not.toHaveBeenCalled();
      expect(harness.lookup).not.toHaveBeenCalled();
    });

    it('does not replace an authoritative server rejection with local membership under server-first', async () => {
      const harness = createHarness('invalid');
      harness.packageLoader.loadCodeSystem.mockResolvedValue({ resourceType: 'CodeSystem', url: SYSTEM,
        version: VERSION, content: 'complete', concept: [{ code: '123' }] });
      await expect(resolveValueSetCodeBinding(harness.deps, '123', SYSTEM, VALUE_SET, 'required', 'R4', undefined, VERSION)).resolves.toBe('invalid');
      expect(harness.packageLoader.loadCodeSystem).not.toHaveBeenCalled();
    });

    it('bypasses versionless local shortcuts and stays unverified without remote confirmation', async () => {
      const harness = createHarness('unverified');

      await expect(resolveValueSetCodeBinding(
        harness.deps,
        '123',
        SYSTEM,
        VALUE_SET,
        'required',
        'R4',
        'Observation.code',
        VERSION,
      )).resolves.toBe('unverified');

      expect(harness.lookup).not.toHaveBeenCalled();
      expect(harness.getExpandedValueSet).not.toHaveBeenCalled();
      expect(harness.validateViaServer).toHaveBeenCalledWith(
        '123',
        SYSTEM,
        VALUE_SET,
        'required',
        expect.objectContaining({ url: 'https://uk-snomed.example/fhir' }),
        'R4',
        VERSION,
        expect.any(Array),
      );
      expect(
        harness.terminologyDiagnostics.unverifiedBindings.byReason['versioned-binding-unverified'],
      ).toBe(1);
    });

    it.each(['required', 'extensible', 'preferred'] as const)(
      'preserves an authoritative remote rejection for a %s binding',
      async bindingStrength => {
        const harness = createHarness('invalid');

        await expect(resolveValueSetCodeBinding(
          harness.deps,
          '123',
          SYSTEM,
          VALUE_SET,
          bindingStrength,
          'R4',
          'Observation.code',
          VERSION,
        )).resolves.toBe('invalid');

        expect(
          harness.terminologyDiagnostics.unverifiedBindings.byReason['versioned-binding-unverified'],
        ).toBe(0);
      },
    );

    it('accepts a versioned binding only after authoritative remote confirmation', async () => {
      const harness = createHarness('valid');

      await expect(resolveValueSetCodeBinding(
        harness.deps,
        '123',
        SYSTEM,
        VALUE_SET,
        'required',
        'R4',
        'Observation.code',
        VERSION,
      )).resolves.toBe('valid');

      expect(harness.lookup).not.toHaveBeenCalled();
      expect(harness.getExpandedValueSet).not.toHaveBeenCalled();
      expect(harness.terminologyDiagnostics.delegatedBindings.total).toBe(1);
    });
  });


  describe('caller CodeSystem defaults preserve explicit binding editions', () => {
    it('keeps explicit Coding.version and compose.include.version ahead of the caller default', async () => {
      const harness = createHarness('unverified');
      const config: TerminologyResolutionConfig = { strategy: 'local-only', defaultCodeSystemVersions: { [SYSTEM]: 'edition-A' } };
      harness.packageLoader.loadValueSetResource.mockResolvedValue({ resourceType: 'ValueSet', url: VALUE_SET,
        status: 'active', compose: { include: [{ system: SYSTEM, version: 'edition-B' }] } });
      const select = (version?: string) => resolveBindingCodeSystemVersion(config, harness.packageLoader as never, SYSTEM, VALUE_SET, 'R4', version);
      await expect(select('edition-C')).resolves.toBe('edition-C');
      expect(harness.packageLoader.loadValueSetResource).not.toHaveBeenCalled();
      await expect(select()).resolves.toBe('edition-B');
      config.defaultCodeSystemVersions = undefined;
      harness.packageLoader.loadValueSetResource.mockClear();
      await expect(select()).resolves.toBeUndefined();
      expect(harness.packageLoader.loadValueSetResource).not.toHaveBeenCalled();
    });

    it.each([
      { include: [{ system: SYSTEM, version: 'edition-B' }, { system: SYSTEM, version: 'edition-C' }] },
      { include: [{ system: SYSTEM, version: 'edition-B' }, { system: SYSTEM }] },
      { include: [{ system: SYSTEM, version: '*' }] },
    ])('does not collapse compose edition alternatives into a caller default: %j', async ({ include }) => {
      const harness = createHarness('unverified');
      harness.packageLoader.loadValueSetResource.mockResolvedValue({ resourceType: 'ValueSet', url: VALUE_SET,
        status: 'active', compose: { include } });
      await expect(resolveBindingCodeSystemVersion({ strategy: 'local-only', defaultCodeSystemVersions: { [SYSTEM]: 'edition-A' } },
        harness.packageLoader as never, SYSTEM, VALUE_SET, 'R4')).resolves.toBeUndefined();
    });
  });
});

describe("valueset-versioned-local-binding", () => {
  const system = 'https://example.test/CodeSystem/coverage';
  const url = 'https://example.test/ValueSet/coverage';
  function harness(include: ValueSetComposeInclude[] = [{ system }], exclude?: ValueSetComposeInclude[]) {
    const codeSystem: CodeSystem = { resourceType: 'CodeSystem', url: system, version: '1.02', content: 'complete', concept: [{ code: '1' }, { code: '2' }] };
    const valueSet: ValueSet = { resourceType: 'ValueSet', url, version: '2.0.0', status: 'active', compose: { include, exclude } };
    const loader = {
      loadCodeSystem: vi.fn(async () => codeSystem as CodeSystem | null),
      loadValueSetResource: vi.fn(async (_reference: string) => valueSet as ValueSet | null),
    };
    return { codeSystem, valueSet, loader, resolve: (reference = url, code = '1') =>
      resolveVersionedLocalBinding(loader, code, system, '1.02', reference, 'R4') };
  }

  describe('exact local CodeSystem versions in ValueSet bindings', () => {
    it('verifies a code against the exact CodeSystem even when the ValueSet version differs', async () => {
      const check = harness();
      await expect(check.resolve(`${url}|2.0.0`)).resolves.toBe('valid');
      expect(check.loader.loadCodeSystem).toHaveBeenCalledWith(system, '4', '1.02');
    });
    it.each(['1.01', undefined])('does not confirm a code using CodeSystem version %s', async version => {
      const check = harness(); check.codeSystem.version = version;
      await expect(check.resolve()).resolves.toBe('unverified');
    });
    it.each(['not-present', 'supplement'] as const)('does not infer membership from %s content', async content => {
      const check = harness(); check.codeSystem.content = content;
      await expect(check.resolve()).resolves.toBe('unverified');
    });
    it('does not confuse CodeSystem membership with ValueSet membership', async () => {
      await expect(harness([{ system, concept: [{ code: '2' }] }]).resolve()).resolves.toBe('invalid');
      await expect(harness([{ system: 'https://example.test/other' }]).resolve()).resolves.toBe('invalid');
      await expect(harness([{ system, version: '1.01' }]).resolve()).resolves.toBe('invalid');
    });
    it('honors exclusions and intersections of imported ValueSets', async () => {
      await expect(harness([{ system }], [{ system, concept: [{ code: '1' }] }]).resolve()).resolves.toBe('invalid');
      const check = harness([{ system, valueSet: [`${url}-nested`] }]);
      check.loader.loadValueSetResource.mockImplementation(async reference => reference === url ? check.valueSet : {
        ...check.valueSet, url: `${url}-nested`, compose: { include: [{ system, concept: [{ code: '2' }] }] },
      });
      await expect(check.resolve()).resolves.toBe('invalid');
      await expect(check.resolve(url, '2')).resolves.toBe('valid');
    });
    it('keeps unresolved exclusions, imports, filters, cycles and mismatched ValueSet versions unverified', async () => {
      const excluded = harness([{ system }], [{ valueSet: [`${url}-missing`] }]);
      excluded.loader.loadValueSetResource.mockImplementation(async reference => reference === url ? excluded.valueSet : null);
      await expect(excluded.resolve()).resolves.toBe('unverified');
      await expect(harness([{ valueSet: [url] }]).resolve()).resolves.toBe('unverified');
      await expect(harness([{ system, filter: [{ property: 'opaque', op: '=', value: '1' }] }]).resolve()).resolves.toBe('unverified');
      await expect(harness().resolve(`${url}|1.0.0`)).resolves.toBe('unverified');
    });
    it('does not use a versionless expansion as proof', async () => {
      const check = harness(); check.valueSet.compose = undefined;
      check.valueSet.expansion = { contains: [{ system, code: '1' }] };
      await expect(check.resolve()).resolves.toBe('unverified');
    });
    it('rejects a code absent from a qualified complete exact CodeSystem', async () => {
      for (const include of [[{ system }], [{ system, version: '1.02' }, { system, version: '1.01' }]]) {
        await expect(harness(include).resolve(url, 'missing')).resolves.toBe('invalid');
      }
      const check = harness(), otherLookup = vi.fn(async () => { throw new Error('Unneeded lookup'); });
      await expect(resolveVersionedLocalBinding(check.loader, 'missing', system, '1.02', url, 'R4', otherLookup))
        .resolves.toBe('invalid');
      expect(otherLookup).not.toHaveBeenCalled();
    });
    it.each(['fragment', 'grammar', 'count', 'edition', 'modifier'])('keeps a missing code unverified with %s authority', async failure => {
      const check = harness();
      if (failure === 'fragment') check.codeSystem.content = 'fragment';
      if (failure === 'grammar') check.codeSystem.compositional = true;
      if (failure === 'count') check.codeSystem.count = 3;
      if (failure === 'edition') check.codeSystem.version = 'other';
      if (failure === 'modifier') Object.assign(check.codeSystem, { modifierExtension: [{ url: 'https://example.test/unknown' }] });
      await expect(check.resolve(url, 'missing')).resolves.toBe('unverified');
    });
    it('does not claim a binding result when its ValueSet definition is unavailable or modified', async () => {
      const check = harness(); check.loader.loadValueSetResource.mockResolvedValue(null);
      await expect(check.resolve(url, 'missing')).resolves.toBe('unverified');
      check.loader.loadValueSetResource.mockResolvedValue({ ...check.valueSet,
        modifierExtension: [{ url: 'https://example.test/unknown' }] } as ValueSet);
      await expect(check.resolve(url, 'missing')).resolves.toBe('unverified');
    });
    it('accepts a listed concept but leaves an unlisted one unverified without the exact CodeSystem release', async () => {
      const listed = harness([{ system, version: '1.00', concept: [{ code: '1' }] }]);
      listed.loader.loadCodeSystem.mockResolvedValue(null);
      await expect(listed.resolve()).resolves.toBe('valid');
      await expect(listed.resolve(url, '2')).resolves.toBe('unverified');
    });
    it('keeps a list without a pinned release unverified for a release that is not at hand', async () => {
      const unpinned = harness([{ system, concept: [{ code: '1' }] }]);
      unpinned.loader.loadCodeSystem.mockResolvedValue(null);
      await expect(unpinned.resolve()).resolves.toBe('unverified');
    });
    it('keeps whole-system and filtered includes unverified without the exact release', async () => {
      const whole = harness([{ system }]);
      whole.loader.loadCodeSystem.mockResolvedValue(null);
      await expect(whole.resolve()).resolves.toBe('unverified');
      await expect(whole.resolve(`${url}|2.0.0`, 'missing')).resolves.toBe('unverified');
      const filtered = harness([{ system, concept: [{ code: '1' }] }, { system, filter: [{ property: 'concept', op: 'is-a', value: '2' }] }]);
      filtered.loader.loadCodeSystem.mockResolvedValue(null);
      await expect(filtered.resolve(url, '3')).resolves.toBe('unverified');
      await expect(filtered.resolve(`${url}|2.0.0`, '3')).resolves.toBe('unverified');
    });
    it('rejects a code absent from a version-pinned enumerated ValueSet even without the exact CodeSystem release', async () => {
      const enumerated = harness([{ system, concept: [{ code: 'LA15920-4' }] }]);
      enumerated.loader.loadCodeSystem.mockResolvedValue(null);
      await expect(enumerated.resolve(`${url}|2.0.0`, '__not_in_valueset__')).resolves.toBe('invalid');
      // Listed codes and case variants stay unverified without the exact CodeSystem release.
      await expect(enumerated.resolve(`${url}|2.0.0`, 'LA15920-4')).resolves.toBe('unverified');
      await expect(enumerated.resolve(`${url}|2.0.0`, 'la15920-4')).resolves.toBe('unverified');
      // Unversioned ValueSet lookup still stays unverified for unlisted codes.
      await expect(enumerated.resolve(url, '__not_in_valueset__')).resolves.toBe('unverified');
    });

    it('rejects explicit versioned and multi-edition exclusions even without an exact local CodeSystem', async () => {
      const excluded = harness(
        [{ system }],
        [
          { system, version: '1.01', concept: [{ code: 'excluded-code' }] },
          { system, version: '1.02', concept: [{ code: 'excluded-code' }] },
        ],
      );
      excluded.loader.loadCodeSystem.mockResolvedValue(null);

      await expect(resolveVersionedLocalBinding(excluded.loader, 'excluded-code', system, '1.02', url, 'R4')).resolves.toBe('invalid');
      await expect(resolveVersionedLocalBinding(excluded.loader, 'excluded-code', system, '1.03', url, 'R4')).resolves.toBe('unverified');
      await expect(resolveVersionedLocalBinding(excluded.loader, 'other-code', system, '1.02', url, 'R4')).resolves.toBe('unverified');
    });
  });
});
