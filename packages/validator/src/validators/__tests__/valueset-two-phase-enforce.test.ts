import { afterEach, describe, expect, it, vi } from 'vitest';
import { validateValueSetMembership } from '../valueset-membership-validator.js';
import { resolveValueSetCodeBinding } from '../valueset-code-binding-resolver.js';
import { createEmptyTerminologyDiagnostics } from '../valueset-diagnostics.js';
import { TwoPhaseShadowEvaluator } from '../valueset-two-phase-shadow.js';
import { ValueSetValidator } from '../valueset-validator.js';
import { ValueSetCache } from '../valueset-cache.js';
import { ValueSetPackageResourceAccess } from '../valueset-package-resource-access.js';
import { TerminologyApiClient } from '../terminology-api-client.js';
import type { CodeSystem, ValueSet } from '../valueset-types.js';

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
});
