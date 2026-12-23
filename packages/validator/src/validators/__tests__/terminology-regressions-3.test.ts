import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildCodeSystemResultIssues } from '../../core/executors/terminology-code-system-result-issues.js';
import { projectSemanticAspectResult, resolveSemanticAspectPlan } from '../../core/multi-aspect-profile-conformance';
import type { StructureDefinition } from '../../core/structure-definition-types';
import type { CodeSystemValidationResult } from '../code-system-validation-evidence';
import { parseLanguageTag, validateResourceLanguage } from '../terminology-api-cache';
import { parseCodeSystemValidationParameters, resolveCodeSystemVersion, snapshotTerminologyConfig, terminologyConfigsEqual } from '../terminology-api-client-runtime.js';
import { isSnomedNationalExtensionCode, TerminologyApiClient } from '../terminology-api-client.js';
import { setTerminologyHttpTransport, type TerminologyHttpTransport } from '../terminology-http-transport.js';
import { getTerminologyServerScope } from '../terminology-server-capabilities-probe';
import { assessFiniteCodeSystem, assessStoredExpansion, expandFiniteValueSet, finiteTerminologyAuthorityFailure, type FiniteTerminologyResolver } from '../terminology-two-phase-expansion';
import { ValueSetCache } from '../valueset-cache.js';
import { mergeTerminologyResolutionConfig } from '../valueset-code-binding-subresolvers';
import { qualifiedExpansionMembership, validateCodeInLocalCodeSystem, ValueSetCodeSystemOperations } from '../valueset-code-system-operations.js';
import { validateCodeInCodeSystemWithFallbacks } from '../valueset-code-system-validator';
import type { ValueSetPackageLoader } from '../valueset-package-loader.js';
import { isImmutableTerminologyObject, prepareDecodedCodeSystem } from '../valueset-package-search';
import type { CodeSystem, TerminologyResolutionConfig, ValueSet, ValueSetComposeInclude } from '../valueset-types.js';

describe("codesystem-disabled-cache", () => {
  const config = (validateCodes: boolean): TerminologyResolutionConfig => ({
    strategy: validateCodes ? 'server-first' : 'local-only', serverUrl: 'https://tx.example.test/fhir',
    serverDelegation: { expandValueSets: false, validateCodes, cacheResults: true, cacheTTLSeconds: 3600 },
  });
  const response = { resourceType: 'Parameters', parameter: [{ name: 'result', valueBoolean: false }] };
  const get = vi.fn();
  beforeEach(() => {
    get.mockReset().mockResolvedValue({ data: response });
    setTerminologyHttpTransport({ get, post: vi.fn() } as unknown as TerminologyHttpTransport);
  });
  afterEach(() => {
    setTerminologyHttpTransport(undefined);
  });

  describe('disabled CodeSystem validation cache contract', () => {
    it('does not poison authoritative cache across disabled enabled disabled transitions', async () => {
      const client = new TerminologyApiClient(config(false));
      expect(await client.validateCodeInCodeSystem('synthetic-missing', 'http://loinc.org')).toMatchObject({ valid: true, reason: 'delegation-disabled' });
      expect(get).not.toHaveBeenCalled();
      client.setConfig(config(true));
      expect(await client.validateCodeInCodeSystem('synthetic-missing', 'http://loinc.org')).toMatchObject({ valid: false, reason: 'code-unknown' });
      expect(get).toHaveBeenCalledOnce();
      client.setConfig(config(false));
      expect(await client.validateCodeInCodeSystem('synthetic-missing', 'http://loinc.org')).toMatchObject({ valid: true, reason: 'delegation-disabled' });
      client.setConfig(config(true));
      expect(await client.validateCodeInCodeSystem('synthetic-missing', 'http://loinc.org')).toMatchObject({ valid: false, reason: 'code-unknown' });
      expect(get).toHaveBeenCalledOnce();
    });

    it('keeps real source scopes and requested versions isolated when validation resumes', async () => {
      const cache = new ValueSetCache(), client = new TerminologyApiClient(config(false), cache);
      const a = { organizationId: 11, serverId: 21, fhirVersion: 'R4' as const };
      const b = { organizationId: 12, serverId: 22, fhirVersion: 'R4' as const };
      const call = (scope: typeof a, version: string) => cache.sourceContexts.runWith(scope,
        () => client.validateCodeInCodeSystem('synthetic-missing', 'http://loinc.org', undefined, undefined, version));
      for (const scope of [a, b]) for (const version of ['2.0.0', '2.0.1']) {
        expect(await call(scope, version)).toMatchObject({ valid: true, reason: 'delegation-disabled' });
      }
      expect(get).not.toHaveBeenCalled();
      client.setConfig(config(true));
      for (const scope of [a, b]) for (const version of ['2.0.0', '2.0.1']) {
        expect(await call(scope, version)).toMatchObject({ valid: false, reason: 'code-unknown' });
        expect(await call(scope, version)).toMatchObject({ valid: false, reason: 'code-unknown' });
      }
      expect(get).toHaveBeenCalledTimes(4);
    });
  });
});

describe("codesystem-disabled-evidence", () => {
  const system = 'http://snomed.info/sct';
  const edition = 'http://snomed.info/sct/900000000000207008/version/20230731';
  const configs: TerminologyResolutionConfig[] = ['local-only', 'server-first'].map(strategy => ({
    strategy: strategy as 'local-only' | 'server-first', serverUrl: 'https://tx.example.test/fhir',
    serverDelegation: { validateCodes: false, expandValueSets: false, cacheResults: true, cacheTTLSeconds: 3600 },
  }));

  function operations(config: TerminologyResolutionConfig, cache = new ValueSetCache()) {
    const remote = vi.fn();
    const instance = new ValueSetCodeSystemOperations({
      cache, apiClient: { validateCodeInCodeSystem: remote } as never,
      getResolutionConfig: () => config, packageLoader: { loadCodeSystem: vi.fn(async () => null) } as never,
    });
    return { instance, remote, cache };
  }

  describe('explicitly disabled CodeSystem evidence', () => {
    it.each(configs)('direct API retains acceptance but attests the skip under $strategy', async config => {
      const client = new TerminologyApiClient(config);
      for (const version of [undefined, edition]) {
        const cold = await client.validateCodeInCodeSystem('100005', system, undefined, undefined, version);
        const warm = await client.validateCodeInCodeSystem('100005', system, undefined, undefined, version);
        expect(cold).toMatchObject({ valid: true, reason: 'delegation-disabled' });
        expect(warm).toEqual(cold);
      }
    });

    it.each(configs)('high-level API keeps disabled $strategy unknown', async config => {
      const { instance, remote, cache } = operations(config);
      for (const version of [undefined, edition]) {
        const cold = await instance.validate('100005', system, undefined, 'R4', version);
        expect(cold).toMatchObject({ valid: true, reason: 'delegation-disabled' });
        expect(await instance.validate('100005', system, undefined, 'R4', version)).toEqual(cold);
        cache.clear();
        expect(await instance.validate('100005', system, undefined, 'R4', version)).toEqual(cold);
      }
      expect(remote).not.toHaveBeenCalled();
    });

    it.each(['2.0.0', '2.0.1'])('does not discard complete local evidence version %s', async version => {
      const { instance, remote, cache } = operations(configs[0]);
      const localSystem = 'http://example.test/CodeSystem/complete';
      const resource = { resourceType: 'CodeSystem' as const, url: localSystem, version,
        content: 'complete' as const, concept: [{ code: 'known' }] };
      cache.setCodeSystem(`${localSystem}|${version}`, resource);
      expect(await instance.validate('known', localSystem, undefined, undefined, version)).toMatchObject({ valid: true });
      expect(await instance.validate('known', localSystem, undefined, undefined, version)).not.toHaveProperty('reason');
      expect(await instance.validate('missing', localSystem, undefined, undefined, version)).toMatchObject({ valid: false, reason: 'code-unknown' });
      expect(remote).not.toHaveBeenCalled();
    });

    it.each([undefined, edition])('maps skipped evidence separately from invalidity with version %s', version => {
      const issues = buildCodeSystemResultIssues({ code: '100005', system, version },
        { valid: true, reason: 'delegation-disabled' }, 'Observation.code.coding', 0, true);
      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({ code: 'terminology-codesystem-unverified', severity: 'information',
        path: 'Observation.code.coding[0].code', details: { reason: 'delegation-disabled', validationComplete: false, validationStatus: 'incomplete' } });
      expect(issues.some(issue => issue.severity === 'error' || issue.code === 'terminology-code-invalid')).toBe(false);
      if (version) expect(issues[0].details).toHaveProperty('codeSystemVersion', version);
      const suppressed = { ...issues[0], rawSeverity: 'information' as const, disposition: 'suppressed' as const };
      const result = projectSemanticAspectResult({ isValid: true,
        structureDef: { resourceType: 'StructureDefinition' } as unknown as StructureDefinition,
        aspects: [{ aspect: 'terminology', isValid: true, issues: [], evidenceIssues: [suppressed], validationTime: 0 }],
      }, resolveSemanticAspectPlan(['terminology']));
      expect(result.isValid).toBe(false);
      expect(result.aspects[0].evidenceIssues?.[0]).toMatchObject({ rawSeverity: 'information', details: { validationComplete: false } });
    });

    it('does not cache the disabled skip as a later enabled authoritative result', async () => {
      let config = configs[0];
      const remote = vi.fn(async () => ({ valid: false, reason: 'code-unknown' as const }));
      const instance = new ValueSetCodeSystemOperations({ cache: new ValueSetCache(),
        apiClient: { validateCodeInCodeSystem: remote } as never, getResolutionConfig: () => config,
        packageLoader: { loadCodeSystem: vi.fn(async () => null) } as never });
      expect(await instance.validate('unknown', 'http://loinc.org')).toMatchObject({ valid: true, reason: 'delegation-disabled' });
      config = { ...config, strategy: 'server-first', serverDelegation: { ...config.serverDelegation!, validateCodes: true } };
      expect(await instance.validate('unknown', 'http://loinc.org')).toMatchObject({ valid: false, reason: 'code-unknown' });
      expect(remote).toHaveBeenCalledOnce();
    });
  });
});

describe("codesystem-membership-display-fallback", () => {
  const mismatch: CodeSystemValidationResult = {
    valid: false, reason: 'display-mismatch',
    issues: [{ severity: 'error', code: 'invalid-display', message: 'Wrong display' }],
  };

  function validate(validateCodeInCodeSystem: ReturnType<typeof vi.fn>, fallbackCount = 1) {
    return validateCodeInCodeSystemWithFallbacks({
      apiClient: { validateCodeInCodeSystem } as never,
      code: '322236009', system: 'http://snomed.info/sct', display: 'Unrelated medicine',
      fhirVersion: 'R4', resolutionConfig: {
        strategy: 'server-first', serverUrl: 'https://primary.example/fhir',
        servers: [
          { id: 'primary', url: 'https://primary.example/fhir', enabled: true, fhirVersions: ['R4'] },
          ...Array.from({ length: fallbackCount }, (_, index) => ({
            id: `fallback-${index}`, url: `https://fallback-${index}.example/fhir`,
            enabled: true, fhirVersions: ['R4' as const],
          })),
        ],
      },
    });
  }

  describe('display validation after a CodeSystem coverage fallback', () => {
    it.each(['code-unknown', 'system-unresolvable'] as const)(
      'does not lose the submitted display when the primary returns %s', async reason => {
        const call = vi.fn().mockResolvedValueOnce({ valid: false, reason })
          .mockImplementation(async (_code, _system, display) => display ? mismatch : { valid: true });
        expect(await validate(call)).toMatchObject(mismatch);
        expect(call).toHaveBeenLastCalledWith(
          '322236009', 'http://snomed.info/sct', 'Unrelated medicine',
          { url: 'https://fallback-0.example/fhir', auth: undefined },
        );
      },
    );

    it('allows a later eligible server to confirm the submitted designation', async () => {
      const positive = parseCodeSystemValidationParameters({ resourceType: 'Parameters', parameter: [
        { name: 'result', valueBoolean: true },
      ] }, '322236009', 'http://snomed.info/sct');
      const call = vi.fn().mockResolvedValueOnce({ valid: false, reason: 'code-unknown' })
        .mockResolvedValueOnce(mismatch).mockResolvedValueOnce(positive);
      expect(await validate(call, 2)).toEqual(positive);
      expect(call).toHaveBeenCalledTimes(3);
    });

    it('keeps the display finding when no remaining server confirms it', async () => {
      const call = vi.fn().mockResolvedValueOnce({ valid: false, reason: 'code-unknown' })
        .mockResolvedValueOnce(mismatch).mockResolvedValueOnce({ valid: false, reason: 'system-unresolvable' });
      expect(await validate(call, 2)).toMatchObject(mismatch);
    });
  });
});

describe("finite-terminology-authority", () => {
  const system = 'https://example.test/codes';
  const cs = { resourceType: 'CodeSystem', url: system, content: 'complete', count: 1, concept: [{ code: 'a' }] } as CodeSystem;
  const vs = { resourceType: 'ValueSet', url: 'https://example.test/vs', status: 'active',
    compose: { include: [{ system, concept: [{ code: 'a' }] }] } } as ValueSet;
  const modifierExtension = [{ url: 'https://example.test/changes-membership', valueBoolean: true }];

  describe('finite terminology authority boundary', () => {
    it.each([
      { ...cs, modifierExtension }, { ...cs, implicitRules: 'https://example.test/rules' },
      { ...cs, concept: [{ code: 17 }] }, { ...cs, concept: { code: 'a' } },
      { ...cs, concept: [{ code: 'a', modifierExtension }] }, { ...cs, caseSensitive: 'false' },
      { ...cs, meta: { tag: { code: 'SUBSETTED' } } }, { ...cs, extension: [null] },
    ])('does not certify malformed or modified CodeSystem authority %#', input => {
      expect(assessFiniteCodeSystem(input as unknown as CodeSystem).coverage).toBe('partial');
    });

    it.each([
      { ...vs, modifierExtension }, { ...vs, implicitRules: 'https://example.test/rules' },
      { ...vs, compose: { include: [{ system, concept: [{ code: 17 }] }] } },
      { ...vs, compose: { include: [{ system, concept: [{ code: 'a' }], modifierExtension }] } },
      { ...vs, compose: { include: [{ system: `${system}|1`, version: '2', concept: [{ code: 'a' }] }] } },
    ])('does not certify malformed or modified ValueSet authority %#', async input => {
      expect((await expandFiniteValueSet(input as unknown as ValueSet, { valueSet: async () => null, codeSystem: async () => cs })).coverage).toBe('partial');
    });

    it.each([
      { total: 1, contains: [{ system, code: 17 }] }, { total: 0, contains: { system, code: 'a' } },
      { total: 1, contains: [{ system, code: 'a', modifierExtension }] },
      { total: 1, contains: [{ system, code: 'a' }], modifierExtension },
      { total: 1, contains: [{ system, code: 'a' }], parameter: { name: 'activeOnly', valueBoolean: true } },
      { total: 1, contains: [{ system, code: 'a' }], extension: [null] },
    ])('does not treat invalid expansion metadata as a closed set %#', expansion => {
      expect(assessStoredExpansion({ ...vs, expansion } as unknown as ValueSet)?.coverage).toBe('partial');
    });

    it('continues to accept closed finite positive and negative membership evidence', async () => {
      const expansion = await expandFiniteValueSet(vs, { valueSet: async () => null, codeSystem: async () => cs });
      expect(expansion.coverage).toBe('complete');
      expect(expansion.concepts.some(concept => concept.code === 'a')).toBe(true);
      expect(expansion.concepts.some(concept => concept.code === 'b')).toBe(false);
    });

    it('can derive a qualified finite compose when a stored expansion is unusable', async () => {
      const source = { ...vs, expansion: { total: 0, contains: { code: 'bad' } } } as unknown as ValueSet;
      expect((await expandFiniteValueSet(source, { valueSet: async () => null, codeSystem: async () => cs })).coverage).toBe('complete');
    });
  });
});

describe("finite-terminology-authority-cache", () => {
  describe('finiteTerminologyAuthorityFailure immutable memoization', () => {
    it('freezes decoded CodeSystem and ValueSet definitions and memoizes only prepared immutable objects', () => {
      const rawValueSet = {
        resourceType: 'ValueSet',
        url: 'http://example.org/ValueSet/prepared-cache',
        version: '1.0.0',
        compose: { include: [{ system: 'http://example.org/cs', concept: [{ code: 'a' }] }] },
        expansion: {
          contains: [{ system: 'http://example.org/cs', code: 'a' }],
        },
      };
      const prepared = prepareDecodedCodeSystem(rawValueSet);
      expect(isImmutableTerminologyObject(prepared)).toBe(true);
      expect(isImmutableTerminologyObject(prepared.expansion)).toBe(true);
      expect(Object.isFrozen(prepared)).toBe(true);
      expect(Object.isFrozen(prepared.expansion)).toBe(true);
      expect(finiteTerminologyAuthorityFailure(prepared, 'ValueSet', 100)).toBeUndefined();
      expect(finiteTerminologyAuthorityFailure(prepared, 'ValueSet', 100)).toBeUndefined();
      expect(finiteTerminologyAuthorityFailure(prepared.expansion, 'expansion', 100)).toBeUndefined();
      expect(finiteTerminologyAuthorityFailure(prepared, 'ValueSet', 0)).toBe('terminology-shape-budget');

      // Mutable caller-provided objects must never be cached across mutations.
      const mutableValueSet: Record<string, unknown> = {
        resourceType: 'ValueSet',
        url: 'http://example.org/ValueSet/mutable',
        compose: { include: [{ system: 'http://example.org/cs', concept: [{ code: 'x' }] }] },
      };
      expect(isImmutableTerminologyObject(mutableValueSet)).toBe(false);
      expect(finiteTerminologyAuthorityFailure(mutableValueSet, 'ValueSet', 100)).toBeUndefined();
      (mutableValueSet.compose as Record<string, unknown>).modifierExtension = [{ url: 'http://example.org/mod' }];
      expect(finiteTerminologyAuthorityFailure(mutableValueSet, 'ValueSet', 100)).toBe('terminology-modifiers-unsupported');
    });
  });
});

describe("finite-valueset-editions", () => {
  const system = 'https://example.test/annual-codes', url = 'https://example.test/all-editions';
  function fixture() {
    const systems: CodeSystem[] = ['2018', '2026'].map(version => ({ resourceType: 'CodeSystem', url: system,
      version, content: 'complete', caseSensitive: true, hierarchyMeaning: 'is-a', count: 2,
      concept: [{ code: 'COMMON', concept: [{ code: version === '2018' ? 'OLD' : 'NEW' }] }] }));
    const vs: ValueSet = { resourceType: 'ValueSet', url, compose: { include: [{ system, version: '*' }] } };
    const requested: Array<string | undefined> = [];
    const resolver: FiniteTerminologyResolver = {
      valueSet: async () => null, codeSystemVersions: async () => ['2018', '2026'],
      codeSystem: async (_canonical, version) => {
        requested.push(version);
        return systems.find(cs => cs.version === (version ?? '2026')) ?? null;
      },
    };
    return { systems, vs, resolver, requested };
  }

  describe('finite ValueSet all-version composition', () => {
    it('preserves historical and current editions instead of selecting the default', async () => {
      const { vs, resolver, requested } = fixture();
      expect(await expandFiniteValueSet(vs, resolver)).toMatchObject({ coverage: 'complete', reasons: [], concepts: [
        { system, version: '2018', code: 'COMMON' }, { system, version: '2018', code: 'OLD' },
        { system, version: '2026', code: 'COMMON' }, { system, version: '2026', code: 'NEW' },
      ] });
      expect(requested).toEqual(['2018', '2026']);
    });
    it.each([undefined, null, [], ['*'], [''], ['2018|2026'], Array.from({ length: 257 }, (_, i) => String(i))])(
      'does not substitute the default when the supported edition scope is unavailable (%j)', async versions => {
        const { vs, resolver, requested } = fixture();
        resolver.codeSystemVersions = versions === undefined ? undefined : async () => versions;
        expect(await expandFiniteValueSet(vs, resolver)).toMatchObject({ coverage: 'partial', concepts: [],
          reasons: [`codesystem-supported-versions-unavailable:${system}`] });
        expect(requested).toEqual([]);
      });
    it.each(['missing', 'wrong-edition', 'fragment', 'grammar', 'count', 'modifier'])('keeps %s editions partial', async mode => {
      const { vs, resolver, systems } = fixture();
      if (mode === 'missing') systems.pop();
      else if (mode === 'wrong-edition') systems[1].version = '2027';
      else if (mode === 'fragment') systems[1].content = 'fragment';
      else if (mode === 'grammar') systems[1].compositional = true;
      else if (mode === 'count') systems[1].count = 3;
      else Object.assign(systems[1], { modifierExtension: [{ url: 'https://example.test/unknown' }] });
      expect((await expandFiniteValueSet(vs, resolver)).coverage).toBe('partial');
    });
    it('applies filters in each edition and retains edition-specific exclusions', async () => {
      const { vs, resolver } = fixture();
      vs.compose!.include[0].filter = [{ property: 'concept', op: 'descendent-of', value: 'COMMON' }];
      vs.compose!.exclude = [{ system, version: '2026', concept: [{ code: 'NEW' }] }];
      expect(await expandFiniteValueSet(vs, resolver)).toMatchObject({ coverage: 'complete',
        concepts: [{ system, version: '2018', code: 'OLD' }] });
    });
    it('intersects nested sets per edition and excludes across all supported editions', async () => {
      const { vs, resolver } = fixture();
      vs.compose!.include[0].valueSet = ['https://example.test/nested'];
      resolver.valueSet = async () => ({ resourceType: 'ValueSet', url: 'https://example.test/nested',
        compose: { include: [{ system, concept: [{ code: 'COMMON' }, { code: 'OLD' }] }] } });
      vs.compose!.exclude = [{ system, version: '*', concept: [{ code: 'COMMON' }] }];
      expect(await expandFiniteValueSet(vs, resolver)).toMatchObject({ coverage: 'complete',
        concepts: [{ system, version: '2018', code: 'OLD' }] });
    });
    it('enforces the combined materialization budget', async () => {
      const { vs, resolver } = fixture();
      const result = await expandFiniteValueSet(vs, resolver, 3);
      expect(result).toMatchObject({ coverage: 'partial', reasons: ['expansion-size-limit'] });
      expect(result.concepts).toHaveLength(3);
    });
  });
});

describe("language-code-validator", () => {
  describe('parseLanguageTag (RFC 5646 with the IANA registry)', () => {
    it.each(['en', 'de', 'de-CH', 'en-US', 'en-AU', 'zh-Hans', 'sga', 'sr-Latn-RS',
      'EN', 'de-de', 'i-klingon', 'I-AMI', 'en-GB-oed', 'x-private', 'X-A-12345678',
      'de-DE-x-goethe', 'en-x-x', 'qaa-Qaaa-QM', 'qtz-Qabx-XZ', 'no-QQ',
      'sl-rozaj-biske-1994', 'en-u-ca-gregory', 'en-t-de-DE-u-ca-gregory', 'zh-cmn-Hans-CN',
      'sgn-ase', 'de-1901-1996', 'en-a-foobar', 'en-001', 'und', 'mul', 'zxx'])(
      'accepts the registered tag %s',
      tag => {
        expect(parseLanguageTag(tag)).toBeNull();
      },
    );

    it.each([
      ['zz', 'unregistered primary subtag'],
      ['zz-INVALID', 'unregistered primary subtag with region-ish rest'],
      ['not a lang!', 'free text'],
    ])('rejects %s on the primary subtag (%s)', tag => {
      expect(parseLanguageTag(tag)).not.toBeNull();
    });

    it.each([
      ['de-AB', 'unknown region'],
      ['en-US-INVALID', 'unknown variant'],
      ['en-xyz', 'x is a whole private-use singleton, not a prefix'],
      ['en-cmn', 'extlang has a different registered prefix'],
      ['en-123456789', 'subtag too long'],
      ['en-u', 'extension has no subtags'],
      ['en-u-a', 'extension subtag is too short'],
      ['en-u-ca-gregory-U-nu-latn', 'duplicate singleton ignoring case'],
      ['sl-rozaj-ROZAJ', 'duplicate variant ignoring case'],
      ['en-x', 'private-use sequence has no subtags'],
      ['x', 'private-use-only tag has no subtags'],
      ['en--US', 'empty subtag'],
      ['en-US-Latn', 'script occurs after region'],
      ['en_US', 'separator is not a hyphen'],
      ['en-12345678-', 'trailing separator'],
      ['en-İS', 'non-ASCII letter'],
      ['en-x-K', 'Unicode case folding must not turn a non-ASCII letter into a subtag'],
      ['qzz', 'outside the private-use language range'],
      ['en-Qaby', 'outside the private-use script range'],
    ])('rejects %s on a later part (%s)', tag => {
      expect(parseLanguageTag(tag)).not.toBeNull();
    });
  });

  describe('validateResourceLanguage', () => {
    it('warns on an invalid Resource.language', () => {
      const issues = validateResourceLanguage(
        { resourceType: 'Patient', language: 'zz-INVALID' },
        'Patient',
      );

      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({
        code: 'language-code-invalid',
        severity: 'warning',
        path: 'Patient.language',
      });
    });

    it('accepts a valid Resource.language', () => {
      expect(validateResourceLanguage({ resourceType: 'Patient', language: 'de-CH' }, 'Patient'))
        .toHaveLength(0);
    });

    it('ignores resources without a language', () => {
      expect(validateResourceLanguage({ resourceType: 'Patient' }, 'Patient')).toHaveLength(0);
      expect(validateResourceLanguage({ resourceType: 'Patient', language: '' }, 'Patient'))
        .toHaveLength(0);
    });

    it('never looks at nested language properties like Expression.language', () => {
      const resource = {
        resourceType: 'Measure',
        library: [{ language: 'text/cql' }],
      };
      expect(validateResourceLanguage(resource, 'Measure')).toHaveLength(0);
    });
  });
});

describe("local-code-system-authority-boundary", () => {
  const system = 'http://example.org/local-authority';
  const complete = { resourceType: 'CodeSystem', url: system, content: 'complete', count: 1,
    caseSensitive: true, concept: [{ code: 'known', display: 'Known' }] };
  function validateResource(resource: unknown, code = 'absent') {
    return validateCodeInLocalCodeSystem({ cache: new ValueSetCache(), packageLoader: {
      loadLocalTerminologyAuthority: async () => ({ kind: 'code-system', codeSystem: resource as CodeSystem }),
    } as unknown as ValueSetPackageLoader }, code, system, undefined, 'R4');
  }
  describe.each([false, true])('local CodeSystem assertion authority with immutable metadata: %s', immutable => {
    const validate = (resource: unknown, code = 'absent') =>
      validateResource(immutable ? prepareDecodedCodeSystem(structuredClone(resource)) : resource, code);
    it.each([false, undefined])('accepts case variants when CodeSystem.caseSensitive is %s', async caseSensitive => {
      expect(await validate({ ...complete, caseSensitive }, 'KNOWN')).toMatchObject({ valid: true });
    });
    it('keeps case-sensitive codes distinct', async () => {
      expect(await validate(complete, 'KNOWN')).toMatchObject({ valid: false, incompleteCodeSystem: false });
    });
    it('does not choose arbitrary case-insensitive duplicate concept definitions', async () => {
      expect(await validate({ ...complete, caseSensitive: false, count: 2,
        concept: [{ code: 'known', display: 'First' }, { code: 'KNOWN', display: 'Second' }] }, 'known')).toBeNull();
    });
    it.each([
      ['implicit rules', { ...complete, implicitRules: 'http://example.org/uninterpreted' }],
      ['modifier', { ...complete, modifierExtension: [{ url: 'http://example.org/modifier', valueBoolean: true }] }],
      ['count mismatch', { ...complete, count: 2 }],
      ['malformed compositional flag', { ...complete, compositional: 'true' }],
      ['malformed concept array', { ...complete, concept: { code: 'known' } }],
      ['modified concept', { ...complete, concept: [{ code: 'known', implicitRules: 'http://example.org/rules' }] }],
      ['malformed metadata', { ...complete, meta: { tag: ['SUBSETTED'] } }],
    ])('does not reject a code using %s', async (_name, resource) => {
      const result = await validate(resource);
      expect(result === null || result.incompleteCodeSystem === true).toBe(true);
    });
    it.each([
      { ...complete, implicitRules: 'http://example.org/uninterpreted' },
      { ...complete, concept: [{ code: 'known', modifierExtension: [{ url: 'http://example.org/modifier' }] }] },
      { ...complete, concept: [{ code: 'known', property: {} }] },
      { ...complete, concept: [{ code: 'known', property: [{ code: 'inactive', valueBoolean: true, valueCode: 'false' }] }] },
      { ...complete, count: 2, concept: [{ code: 'known', display: 'First' }, { code: 'known', display: 'Second' }] },
    ])('does not verify a concept whose consumed meaning is unavailable', async resource => {
      expect(await validate(resource, 'known')).toBeNull();
    });
    it('rejects an actually absent code from a complete qualified inventory', async () => {
      expect(await validate(complete)).toMatchObject({ valid: false, incompleteCodeSystem: false, reason: 'code-unknown' });
    });
    it('retains positive membership even when a fragment cannot establish absence', async () => {
      expect(await validate({ ...complete, content: 'fragment' }, 'known')).toMatchObject({ valid: true });
      expect(await validate({ ...complete, content: 'fragment' })).toMatchObject({ valid: false, incompleteCodeSystem: true });
    });
    it('retains rejection from an explicitly empty complete inventory with omitted optional concept array', async () => {
      expect(await validate({ ...complete, count: 0, concept: undefined })).toMatchObject({ valid: false, incompleteCodeSystem: false });
    });
    it('returns an incomplete result for cyclic non-JSON terminology instead of recursing without a bound', async () => {
      const concept: { code: string; concept?: unknown[] } = { code: 'known' }; concept.concept = [concept];
      const result = await validate({ ...complete, concept: [concept] });
      expect(result === null || result.incompleteCodeSystem === true).toBe(true);
    });
  });
});

describe("local-codesystem-completeness", () => {
  const system = 'https://records.test/CodeSystem/partial-content';
  const contents: CodeSystem['content'][] = ['complete', 'fragment', 'example'];
  function deps(content: CodeSystem['content']) {
    const cache = new ValueSetCache();
    cache.setCodeSystem(system, { resourceType: 'CodeSystem', url: system, version: '1.0.0',
      ...(content ? { content } : {}), concept: [{ code: 'known', display: 'Known' }] });
    return { cache, packageLoader: { loadCodeSystem: vi.fn(async () => null) } as unknown as ValueSetPackageLoader };
  }

  describe('local CodeSystem completeness', () => {
    it.each(contents)('preserves a listed positive member under %s', async content => {
      const result = await validateCodeInLocalCodeSystem(deps(content), 'known', system, 'Known');
      expect(result).toMatchObject({ valid: true });
      expect(buildCodeSystemResultIssues({ system, code: 'known' }, result!, 'Observation.code.coding', 0, true)).toEqual([]);
    });

    it.each(['fragment', 'example'] as const)('does not prove an absent concept invalid under %s', async content => {
      const result = await validateCodeInLocalCodeSystem(deps(content), 'not-listed', system);
      expect(result).toMatchObject({ valid: false, reason: 'code-unknown', incompleteCodeSystem: true });
      const issues = buildCodeSystemResultIssues({ system, code: 'not-listed' }, result!, 'Observation.code.coding', 0, true);
      expect(issues).toEqual([expect.objectContaining({ severity: 'information', code: 'terminology-codesystem-unverified',
        details: expect.objectContaining({ validationComplete: false, checkOutcome: 'unverified', reason: 'codesystem-incomplete' }) })]);
      expect(issues.some(issue => issue.severity === 'error' || issue.code === 'terminology-code-invalid')).toBe(false);
      expect(buildCodeSystemResultIssues({ system, code: 'not-listed' }, result!, 'Observation.code.coding', 0, true, false)).toEqual([]);
    });

    it.each(['known', 'not-listed'])('leaves %s unverified if CodeSystem.content is missing', async code => {
      await expect(validateCodeInLocalCodeSystem(deps(undefined), code, system)).resolves.toBeNull();
    });

    it('retains authoritative rejection from a complete definition', async () => {
      const result = await validateCodeInLocalCodeSystem(deps('complete'), 'not-listed', system);
      expect(result).toMatchObject({ valid: false, reason: 'code-unknown', incompleteCodeSystem: false });
      const issues = buildCodeSystemResultIssues({ system, code: 'not-listed' }, result!, 'Observation.code.coding', 0, true);
      expect(issues).toEqual([expect.objectContaining({ severity: 'error' })]);
      expect(issues[0].details).not.toHaveProperty('validationComplete');
    });

    it.each([['https://records.test/compositional', true], ['http://unitsofmeasure.org', false]] as const)(
      'does not reject unlisted grammar expressions for %s', async (url, compositional) => {
        const dependencies = deps('complete');
        dependencies.cache.setCodeSystem(url, { resourceType: 'CodeSystem', url, content: 'complete',
          compositional, count: 1, concept: [{ code: 'known', display: 'Known' }] });
        expect(await validateCodeInLocalCodeSystem(dependencies, 'known', url)).toMatchObject({ valid: true });
        const result = await validateCodeInLocalCodeSystem(dependencies, 'known+other', url);
        expect(result).toMatchObject({ valid: false, reason: 'code-unknown', incompleteCodeSystem: true });
        const issues = buildCodeSystemResultIssues({ system: url, code: 'known+other' }, result!, 'Observation.code', 0, false);
        expect(issues).toEqual([expect.objectContaining({ severity: 'information', code: 'terminology-codesystem-unverified',
          details: expect.objectContaining({ validationComplete: false }) })]);
      },
    );

    it('retains an independently invalid LOINC check digit beside incomplete membership', () => {
      const issues = buildCodeSystemResultIssues({ system: 'http://loinc.org', code: '718-8' },
        { valid: false, reason: 'code-unknown', incompleteCodeSystem: true }, 'Observation.code', 0, false);
      expect(issues).toContainEqual(expect.objectContaining({ code: 'terminology-code-invalid', severity: 'error',
        details: expect.objectContaining({ reason: 'loinc-check-digit', expectedCheckDigit: '7' }) }));
      expect(issues.find(issue => issue.code === 'terminology-code-invalid')?.details).not.toHaveProperty('validationComplete');
      expect(issues).toContainEqual(expect.objectContaining({ code: 'terminology-codesystem-unverified' }));
    });
  });
});

describe("snomed-expansion-closure", () => {
  const system = 'http://snomed.info/sct';
  const version = `${system}/900000000000207008/version/20260701`;
  const codeSystem: CodeSystem = { resourceType: 'CodeSystem', url: system, version,
    content: 'fragment', caseSensitive: true, concept: [{ code: '409822003' }] };
  const valueSet = (entry: ValueSetComposeInclude): ValueSet => ({
    resourceType: 'ValueSet', url: 'https://example.test/organisms', status: 'active',
    compose: { include: [entry] },
    expansion: { total: 1, contains: [{ system, version, code: '409822003' }] },
  });

  describe('SNOMED expansion semantic closure', () => {
    it.each<ValueSetComposeInclude>([
      { system, version },
      { system, version, filter: [{ property: 'concept', op: 'is-a', value: '409822003' }] },
      { system: `${system}|${version}`, filter: [{ property: 'concept', op: 'descendent-of', value: '410607006' }] },
      { system, version, filter: [{ property: 'constraint', op: '=', value: '<< 409822003' }] },
    ])('keeps a full named expansion partial when the definition also admits expressions %#', async entry => {
      const definition = valueSet(entry);
      expect(assessStoredExpansion(definition)).toMatchObject({ coverage: 'partial',
        reasons: ['codesystem-grammar-not-enumerable'], concepts: [{ system, version, code: '409822003' }] });
      expect(await expandFiniteValueSet(definition, { valueSet: async () => null, codeSystem: async () => codeSystem }))
        .toMatchObject({ coverage: 'partial', reasons: ['codesystem-grammar-not-enumerable'] });
    });

    it.each(['409822003 |Domain Bacteria|', '=== 409822003'])('does not reject an unlisted expression from named expansion absence: %s', code => {
      const definition = valueSet({ system, version, filter: [{ property: 'concept', op: 'is-a', value: '409822003' }] });
      expect(qualifiedExpansionMembership(definition, codeSystem, code, version)).toBeNull();
    });

    it('does not certify an empty named expansion as an empty expression space', () => {
      const definition = valueSet({ system, version });
      definition.expansion = { total: 0, contains: [] };
      expect(assessStoredExpansion(definition)).toMatchObject({ coverage: 'partial', reasons: ['codesystem-grammar-not-enumerable'] });
    });

    it('retains the finite contract for explicit concept lists', async () => {
      const definition = valueSet({ system, version, concept: [{ code: '409822003' }] });
      expect(assessStoredExpansion(definition)?.coverage).toBe('complete');
      expect(await expandFiniteValueSet(definition, { valueSet: async () => null, codeSystem: async () => codeSystem }))
        .toMatchObject({ coverage: 'complete', concepts: [{ system, version, code: '409822003' }] });
      expect(qualifiedExpansionMembership(definition, codeSystem, '409822003', version)).toBe(true);
      expect(qualifiedExpansionMembership(definition, codeSystem, '404684003', version)).toBe(false);
      expect(qualifiedExpansionMembership(definition, codeSystem, '409822003', 'wrong-edition')).toBeNull();
    });

    it('recognizes SNOMED grammar even when a loaded catalog omits compositional', () => {
      expect(assessFiniteCodeSystem({ ...codeSystem, content: 'complete', count: 1 }))
        .toMatchObject({ coverage: 'partial', reasons: ['codesystem-grammar-not-enumerable'] });
    });

    it('does not turn an unrestricted exclusion into a finite membership proof', () => {
      const definition = valueSet({ system: 'https://example.test/codes', concept: [{ code: 'local' }] });
      definition.compose!.exclude = [{ system, version }];
      expect(assessStoredExpansion(definition)?.coverage).toBe('partial');
    });
  });
});

describe("snomed-national-extension", () => {
  describe('isSnomedNationalExtensionCode', () => {
    it('detects UK Edition SCTIDs (namespace 1000000)', () => {
      expect(isSnomedNationalExtensionCode('196471000000108')).toBe(true);   // UK AllergyIntolerance
      expect(isSnomedNationalExtensionCode('826501000000100')).toBe(true);   // UK List code
      expect(isSnomedNationalExtensionCode('886921000000105')).toBe(true);   // UK List code
      expect(isSnomedNationalExtensionCode('858611000000102')).toBe(true);   // UK ServiceRequest
    });

    it('detects UK Drug Extension SCTIDs (namespace 1000001)', () => {
      expect(isSnomedNationalExtensionCode('17960711000001109')).toBe(true); // UK drug form
    });

    it('detects UK Clinical Extension SCTIDs (namespace 1000237)', () => {
      expect(isSnomedNationalExtensionCode('58571000237106')).toBe(true);    // UK lab code
      expect(isSnomedNationalExtensionCode('16181000237107')).toBe(true);    // UK lab code
    });

    it('detects US Extension SCTIDs (namespace 1000124)', () => {
      expect(isSnomedNationalExtensionCode('454711000124102')).toBe(true);
    });

    it('returns false for International Edition SCTIDs', () => {
      expect(isSnomedNationalExtensionCode('22298006')).toBe(false);         // Myocardial infarction
      expect(isSnomedNationalExtensionCode('386661006')).toBe(false);        // Fever
      expect(isSnomedNationalExtensionCode('271649006')).toBe(false);        // Systolic BP
      expect(isSnomedNationalExtensionCode('363698007')).toBe(false);        // Finding site
    });

    it('returns false for non-numeric or short strings', () => {
      expect(isSnomedNationalExtensionCode('')).toBe(false);
      expect(isSnomedNationalExtensionCode('abc')).toBe(false);
      expect(isSnomedNationalExtensionCode('12345')).toBe(false);
      expect(isSnomedNationalExtensionCode('123456789')).toBe(false);        // 9 digits — short format
    });
  });

  describe('national-extension terminology evidence', () => {
    it('keeps an unsupported national code fail-open but marks it unverified', () => {
      expect(parseCodeSystemValidationParameters({
        resourceType: 'Parameters',
        parameter: [
          { name: 'result', valueBoolean: false },
          {
            name: 'message',
            valueString: "Unknown code '35901911000001104' in the International Edition",
          },
        ],
      }, '35901911000001104', 'http://snomed.info/sct')).toMatchObject({
        valid: true,
        reason: 'national-extension-unverified',
      });
    });
  });
});

describe("terminology-api-expansion", () => {
  describe('TerminologyApiClient ValueSet expansion', () => {
    afterEach(() => {
      vi.doUnmock('../terminology-http-transport');
      vi.resetModules();
    });

    it('collects codes recursively from hierarchical server expansions', async () => {
      vi.resetModules();
      vi.doMock('../terminology-http-transport', async () => {
        const actual = await vi.importActual<typeof import('../terminology-http-transport')>('../terminology-http-transport');
        const transport = { ...actual.getTerminologyHttpTransport(),
            get: vi.fn().mockResolvedValue({
              data: {
                resourceType: 'ValueSet',
                expansion: {
                  contains: [{
                    system: 'http://hl7.org/fhir/item-type',
                    code: 'question',
                    contains: [{
                      system: 'http://hl7.org/fhir/item-type',
                      code: 'decimal',
                    }],
                  }],
                },
              },
            }),
           };
        return { ...actual, getTerminologyHttpTransport: () => transport };
      });

      const { TerminologyApiClient } = await import('../terminology-api-client');
      const client = new TerminologyApiClient({
        serverUrl: 'https://tx.example.com/r4',
        strategy: 'server-first',
      });

      const expansion = await client.expandValueSet('http://hl7.org/fhir/ValueSet/item-type');

      expect(expansion).toEqual(new Set([
        'question',
        'http://hl7.org/fhir/item-type|question',
        'decimal',
        'http://hl7.org/fhir/item-type|decimal',
      ]));
    });
  });
});

describe("terminology-config-snapshot", () => {
  describe('terminology configuration snapshots', () => {
    it('does not retain mutable auth, server, or policy references', () => {
      const input: TerminologyResolutionConfig = {
        strategy: 'server-first',
        defaultCodeSystemVersions: { 'http://snomed.info/sct': 'own-edition' },
        serverUrl: 'https://tx.example.test/r4',
        auth: { type: 'bearer', token: 'initial-token' },
        servers: [{
          id: 'primary',
          url: 'https://tx.example.test/r4',
          enabled: true,
          fhirVersions: ['R4'],
          preferredSystems: ['http://loinc.org'],
          snomedEditions: ['999000041000000102'],
          authConfig: { type: 'basic', username: 'user', password: 'initial-password' },
        }],
        serverDelegation: {
          expandValueSets: true,
          validateCodes: true,
          cacheResults: true,
          cacheTTLSeconds: 60,
          maxRemoteCodeSystemValidations: 2,
        },
      };
      const snapshot = snapshotTerminologyConfig(input);

      input.defaultCodeSystemVersions!['http://snomed.info/sct'] = 'another-edition';
      input.auth!.token = 'mutated-token';
      input.servers![0].preferredSystems!.push('http://snomed.info/sct');
      input.servers![0].snomedEditions!.push('900000000000207008');
      input.servers![0].authConfig!.password = 'mutated-password';
      input.serverDelegation!.maxRemoteCodeSystemValidations = 999;

      expect(snapshot.defaultCodeSystemVersions).toEqual({ 'http://snomed.info/sct': 'own-edition' });
      expect(Object.isFrozen(snapshot.defaultCodeSystemVersions)).toBe(true);
      expect(snapshot.auth?.token).toBe('initial-token');
      expect(snapshot.servers?.[0].preferredSystems).toEqual(['http://loinc.org']);
      expect(snapshot.servers?.[0].snomedEditions).toEqual(['999000041000000102']);
      expect(snapshot.servers?.[0].authConfig?.password).toBe('initial-password');
      expect(snapshot.serverDelegation?.maxRemoteCodeSystemValidations).toBe(2);
    });

    it('canonicalizes map order, clears omitted defaults and honors an explicit requested edition', () => {
      const first = snapshotTerminologyConfig({ strategy: 'local-only', defaultCodeSystemVersions: {
        'http://snomed.info/sct': 'edition-1', 'http://loinc.org': '2.82',
      } });
      const reordered = snapshotTerminologyConfig({ strategy: 'local-only', defaultCodeSystemVersions: {
        'http://loinc.org': '2.82', 'http://snomed.info/sct': 'edition-1',
      } });
      expect(terminologyConfigsEqual(first, reordered)).toBe(true);
      expect(resolveCodeSystemVersion(first, 'http://snomed.info/sct')).toBe('edition-1');
      expect(resolveCodeSystemVersion(first, 'http://snomed.info/sct', 'explicit-edition')).toBe('explicit-edition');
      expect(resolveCodeSystemVersion(first, 'http://other.example')).toBeUndefined();
      expect(mergeTerminologyResolutionConfig(first, { strategy: 'local-only' }).defaultCodeSystemVersions).toBeUndefined();
    });

    it.each([
      { 'relative': 'edition' }, { 'http://example.test': '' }, { 'http://example.test': ' edition' },
      { 'http://example.test|x': 'edition' }, { 'http://example.test': 'edition|other' },
      Object.create({ 'http://example.test': 'inherited-edition' }),
      Object.defineProperty({}, 'http://example.test', { get: () => { throw new Error('must not read'); } }),
      Object.fromEntries(Array.from({ length: 65 }, (_, index) => [`http://example.test/${index}`, 'edition'])),
    ])('refuses unsafe default maps without executing an accessor', defaults => {
      expect(() => snapshotTerminologyConfig({ strategy: 'local-only', defaultCodeSystemVersions: defaults })).toThrow(/CodeSystem default/);
    });

  });
});

describe("terminology-server-scope", () => {
  describe('terminology server cache scope', () => {
    it('is stable for equivalent auth and changes with credentials', () => {
      const serverUrl = 'https://tx.example.test/fhir';
      const first = getTerminologyServerScope(serverUrl, {
        type: 'oauth2',
        clientId: 'client',
        clientSecret: 'secret-a',
        tokenUrl: 'https://auth.example.test/token',
        scope: 'terminology.read',
      });
      const equivalent = getTerminologyServerScope(serverUrl, {
        type: 'oauth2',
        clientId: 'client',
        clientSecret: 'secret-a',
        tokenUrl: 'https://auth.example.test/token',
        scope: 'terminology.read',
      });
      const second = getTerminologyServerScope(serverUrl, {
        type: 'oauth2',
        clientId: 'client',
        clientSecret: 'secret-b',
        tokenUrl: 'https://auth.example.test/token',
        scope: 'terminology.read',
      });

      expect(equivalent).toBe(first);
      expect(second).not.toBe(first);
      expect(first).not.toContain('secret-a');
      expect(second).not.toContain('secret-b');
    });

    it('uses one explicit scope for absent and none authentication', () => {
      const serverUrl = 'https://tx.example.test/fhir';

      expect(getTerminologyServerScope(serverUrl, undefined)).toBe(
        getTerminologyServerScope(serverUrl, { type: 'none' }),
      );
    });
  });
});

describe("terminology-snomed-authority", () => {
  const SNOMED_SYSTEM = 'http://snomed.info/sct';
  const UK_VERSION = 'http://snomed.info/sct/999000041000000102/version/20250701';
  const UK_CODE = '35901911000001104';

  describe('authoritative SNOMED edition validation', () => {
    it('keeps a declared edition rejection invalid and isolates it from fail-open cache entries', async () => {
      vi.resetModules();
      const get = vi.fn().mockResolvedValue({
        data: {
          resourceType: 'Parameters',
          parameter: [
            { name: 'result', valueBoolean: false },
            { name: 'message', valueString: 'Unknown code in requested UK edition' },
          ],
        },
      });
      vi.doMock('../terminology-http-transport', async () => {
        const actual = await vi.importActual<typeof import('../terminology-http-transport')>('../terminology-http-transport');
        const transport = { ...actual.getTerminologyHttpTransport(), get  };
        return { ...actual, getTerminologyHttpTransport: () => transport };
      });
      const { TerminologyApiClient } = await import('../terminology-api-client');
      const url = 'https://uk-snomed.example/fhir';
      const client = new TerminologyApiClient({ strategy: 'server-first', serverUrl: url });

      const unverified = await client.validateCodeInCodeSystem(
        UK_CODE, SNOMED_SYSTEM, undefined, { url }, UK_VERSION,
      );
      const authoritative = await client.validateCodeInCodeSystem(
        UK_CODE,
        SNOMED_SYSTEM,
        undefined,
        { url, authoritativeSnomedEdition: true },
        UK_VERSION,
      );

      expect(unverified).toMatchObject({ valid: true, reason: 'national-extension-unverified' });
      expect(authoritative).toMatchObject({ valid: false, reason: 'code-unknown' });
      expect(get).toHaveBeenCalledTimes(2);
      vi.doUnmock('../terminology-http-transport');
    });

    it('keeps an authoritative HTTP 422 rejection invalid', async () => {
      vi.resetModules();
      const error = Object.assign(new Error('Unprocessable Entity'), {
        isAxiosError: true,
        response: {
          status: 422,
          data: {
            resourceType: 'OperationOutcome',
            issue: [{ severity: 'error', code: 'code-invalid', diagnostics: 'Unknown code' }],
          },
        },
      });
      const get = vi.fn().mockRejectedValue(error);
      vi.doMock('../terminology-http-transport', async () => {
        const actual = await vi.importActual<typeof import('../terminology-http-transport')>('../terminology-http-transport');
        const transport = { ...actual.getTerminologyHttpTransport(), get  };
        return { ...actual, getTerminologyHttpTransport: () => transport };
      });
      const { TerminologyApiClient } = await import('../terminology-api-client');
      const url = 'https://uk-snomed.example/fhir';
      const client = new TerminologyApiClient({ strategy: 'server-first', serverUrl: url });

      const result = await client.validateCodeInCodeSystem(
        UK_CODE,
        SNOMED_SYSTEM,
        undefined,
        { url, authoritativeSnomedEdition: true },
        UK_VERSION,
      );

      expect(result).toMatchObject({ valid: false, reason: 'code-unknown' });
      expect(get).toHaveBeenCalledTimes(1);
      vi.doUnmock('../terminology-http-transport');
    });
  });
});

describe("terminology-valueset-not-resolvable-200", () => {
  const get = vi.fn();

  describe('HTTP 200 unresolvable ValueSet caching', () => {
    beforeEach(() => {
      get.mockReset();
      setTerminologyHttpTransport({ get, post: vi.fn() } as unknown as TerminologyHttpTransport);
    });
    afterEach(() => {
      setTerminologyHttpTransport(undefined);
    });

    it('caches value-set-not-found from HTTP 200 Outcomes and skips repeat lookups across codes', async () => {
      const api = new TerminologyApiClient({
        strategy: 'server-first',
        serverUrl: 'https://synthetic.example/fhir',
      });
      const unresolvableParameters = {
        resourceType: 'Parameters',
        parameter: [
          { name: 'result', valueBoolean: false },
          {
            name: 'message',
            valueString: "Unable to resolve value set 'http://hl7.org/fhir/uv/ips/ValueSet/problems-uv-ips'",
          },
          {
            name: 'issues',
            resource: {
              resourceType: 'OperationOutcome',
              issue: [
                {
                  severity: 'error',
                  code: 'not-found',
                  details: {
                    text: "A definition for ValueSet 'http://hl7.org/fhir/uv/ips/ValueSet/problems-uv-ips' could not be found.",
                  },
                },
              ],
            },
          },
        ],
      };

      get.mockResolvedValue({ data: unresolvableParameters });
      const valueSet = 'http://hl7.org/fhir/uv/ips/ValueSet/problems-uv-ips';
      const system = 'http://snomed.info/sct';

      const first = await api.validateCodeAttempt('55822004', system, valueSet, 'required');
      expect(first).toMatchObject({ outcome: 'unverified', reason: 'value-set-not-found' });
      expect(api.isValueSetNotResolvable(valueSet, undefined, system)).toBe(true);

      // Second lookup for a different code against the same (server, ValueSet, system)
      // must hit the cached valueSetNotResolvable entry with 0 extra HTTP calls.
      const second = await api.validateCodeAttempt('185086009', system, valueSet, 'required');
      expect(second).toMatchObject({ accepted: true, outcome: 'unverified', reason: 'value-set-not-found' });
      expect(get).toHaveBeenCalledTimes(1);
    });
  });
});
