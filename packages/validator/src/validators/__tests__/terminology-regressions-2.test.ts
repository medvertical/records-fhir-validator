import hl7 from './fixtures/hl7-format-valueset.json';
import ihe from './fixtures/ihe-property-codesystem.json';
import ingredients from './fixtures/mii-ingredient-codesystem.json';
import ingredientValueSet from './fixtures/mii-ingredient-valueset.json';
import codeSystem from './fixtures/mii-nlp-codesystem.json';
import mii from './fixtures/mii-nlp-codesystem.json';
import valueSet from './fixtures/mii-nlp-valueset.json';
import miiValueSet from './fixtures/mii-nlp-valueset.json';
import type { ValidationIssue } from '@records-fhir/validation-types';
import { readFileSync } from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { SaxesParser } from 'saxes';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { validateCodingHygiene } from '../../core/executors/terminology-binding-dependency-pins.js';
import { buildInvalidUcumIssueDetails, buildInvalidUcumMessage } from '../../core/executors/terminology-binding-selection';
import { buildCodeSystemResultIssues } from '../../core/executors/terminology-code-system-result-issues.js';
import { getProfileSource, setProfileSource } from '../../persistence/index.js';
import { createValidationDependencySnapshot } from '../../validation-dependency-snapshot.js';
import { extractSubsumptionOutcome, isVerifiedCodeSystemResult, validateCodeSucceeded, valueSetValidationOutcome } from '../code-system-validation-evidence.js';
import { TerminologyResourceValidator, validateCodeSystemResource, validateContainedCodeSystemResource } from '../codesystem-resource-validator';
import { codeSystemHasCode, countCodeSystemConcepts } from '../conceptmap-resource-validator';
import type { ElementRulesValidator } from '../deep-profile-validator.js';
import { validateExtensionValueElements } from '../extension-value-profile-validation.js';
import { classifySnomedExpressionSyntax, SNOMED_EXPRESSION_SYNTAX_LIMITS } from '../snomed-expression-syntax';
import { parseCodeSystemValidationParameters } from '../terminology-api-client-runtime.js';
import { hasInvalidSnomedCheckDigit, invalidSnomedCodingIdentifierReason, TerminologyApiClient } from '../terminology-api-client';
import { RemoteCodeSystemValidationBudget } from '../terminology-api-remote-policy';
import { getTerminologyHttpTransport, setTerminologyHttpTransport, type TerminologyHttpResponse as AxiosResponse, type TerminologyHttpTransport } from '../terminology-http-transport.js';
import { TerminologyOperationCache } from '../terminology-operation-cache.js';
import { clearTerminologyServerCapabilitiesCache, getCachedTerminologyServerCapabilities, getTerminologyServerScope, isTerminologyServerBatchSupported, isTerminologyServerBatchUnsupported, markTerminologyServerBatchUnsupported, probeAndApplyServerCapabilities, probeTerminologyServerCapabilities } from '../terminology-server-capabilities-probe.js';
import { TerminologyCircuitBreakerRegistry, TerminologyRequestBroker } from '../terminology-subsumes-request.js';
import { assessFiniteCodeSystem, assessStoredExpansion, expandFiniteValueSet, TwoPhaseTerminologyExpansion, type FiniteTerminologyResolver } from '../terminology-two-phase-expansion.js';
import { isSnomedEditionRouteMissing, resolveTerminologyServerForSystem } from '../terminology-valueset-validate-code-request.js';
import type { TypeValidator } from '../type-validator.js';
import { getDefaultUcumCodeValidator, UcumCodeValidator } from '../ucum-validator.js';
import { ValueSetCache } from '../valueset-cache.js';
import { ValueSetCodeSystemOperations } from '../valueset-code-system-operations.js';
import { validateCodeInCodeSystemWithFallbacks } from '../valueset-code-system-validator.js';
import { isLanguageBinding, validateBCP47 } from '../valueset-compose-filter-validator.js';
import { ValueSetPackageLoader } from '../valueset-package-loader.js';
import { ValueSetPackageResourceAccess } from '../valueset-package-resource-access.js';
import { conceptFilterMembership } from '../valueset-package-search.js';
import { validateCodeViaTerminologyServerResult } from '../valueset-terminology-server-validation.js';
import type { CodeSystem, CodeSystemConcept, TerminologyResolutionConfig, ValueSet } from '../valueset-types.js';
import { validateComplexTypeSubElement, ValueSetValidator } from '../valueset-validator.js';

describe("codesystem-availability-evidence", () => {
  const get = vi.fn();
  beforeEach(() => {
    get.mockReset();
    setTerminologyHttpTransport({ get, post: vi.fn() } as unknown as TerminologyHttpTransport);
  });
  afterEach(() => {
    setTerminologyHttpTransport(undefined);
  });

  const system = 'http://loinc.org', code = '11369-6', url = 'https://tx.example.test/fhir';
  const config: TerminologyResolutionConfig = { strategy: 'server-first',
    serverDelegation: { validateCodes: true, expandValueSets: false, cacheResults: true, cacheTTLSeconds: 60 } };
  const coding = { system, code, version: '2.0.0' };

  describe('unavailable CodeSystem evidence remains explicitly undecided', () => {
    it('preserves compatibility acceptance with incomplete evidence when no server is configured', async () => {
      const client = new TerminologyApiClient(config);
      const result = await client.validateCodeInCodeSystem(code, system, undefined, undefined, coding.version);
      expect(result).toMatchObject({ valid: true, reason: 'no-server' });
      const issues = buildCodeSystemResultIssues(coding, result, 'Observation.code.coding', 0, true);
      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({ severity: 'information', code: 'terminology-codesystem-unverified',
        details: { reason: 'no-server', validationComplete: false, codeSystemVersion: '2.0.0' } });
      expect(get).not.toHaveBeenCalled();
    });

    it.each([true, false])('does not cache an open circuit as recovered membership=%s', async answer => {
      const breakers = new TerminologyCircuitBreakerRegistry();
      const breaker = breakers.get('codesystem-validate-code', getTerminologyServerScope(url, undefined));
      for (let n = 0; n < 3; n++) breaker.recordFailure();
      const client = new TerminologyApiClient({ ...config, serverUrl: url },
        new ValueSetCache(), new TerminologyOperationCache(), breakers);
      const call = () => client.validateCodeInCodeSystem(code, system, undefined, undefined, coding.version);
      const initial = await call();
      expect(initial).toMatchObject({ valid: true, reason: 'circuit-open' });
      expect(buildCodeSystemResultIssues(coding, initial, 'Observation.code', 0, false)[0])
        .toMatchObject({ severity: 'information', details: { validationComplete: false } });
      expect(get).not.toHaveBeenCalled();
      breaker.reset();
      get.mockResolvedValue({ data: { resourceType: 'Parameters', parameter: [{ name: 'result', valueBoolean: answer }] } });
      const recovered = await call();
      expect(recovered.valid).toBe(answer);
      expect(recovered.reason).toBe(answer ? undefined : 'code-unknown');
      expect(await call()).toEqual(recovered);
      expect(get).toHaveBeenCalledOnce();
    });

    it.each([
      { enabled: false, circuitOpen: false, fhirVersions: ['R4' as const] },
      { enabled: true, circuitOpen: true, fhirVersions: ['R4' as const] },
      { enabled: true, circuitOpen: false, fhirVersions: ['R5' as const] },
    ])('reports a selected-source skip when the configured descriptor is ineligible: %j', async descriptor => {
      const remote = vi.fn();
      const instance = new ValueSetCodeSystemOperations({ cache: new ValueSetCache(),
        apiClient: { validateCodeInCodeSystem: remote } as never,
        packageLoader: { loadCodeSystem: vi.fn(async () => null) } as never,
        getResolutionConfig: () => ({ ...config, serverUrl: url,
          servers: [{ id: 'selected', url, preferredSystems: [system], ...descriptor }] }) });
      expect(await instance.validate(code, system, undefined, 'R4', coding.version))
        .toMatchObject({ valid: true, reason: 'no-server' });
      expect(remote).not.toHaveBeenCalled();
    });

    it.each(['no-server', 'circuit-open'] as const)('does not turn %s into an invalid-code error', reason => {
      const issues = buildCodeSystemResultIssues(coding, { valid: true, reason }, 'Observation.code.coding', 0, true);
      expect(issues.every(issue => issue.severity === 'information')).toBe(true);
      expect(issues.some(issue => issue.code === 'terminology-code-invalid')).toBe(false);
      expect(issues[0].details).toMatchObject({ reason, validationComplete: false });
    });

    it('preserves a known invalid code beside separate unavailable evidence', () => {
      const unknown = buildCodeSystemResultIssues(coding, { valid: true, reason: 'no-server' }, 'Observation.code.coding', 0, true);
      const invalid = buildCodeSystemResultIssues({ ...coding, code: 'missing' },
        { valid: false, reason: 'code-unknown' }, 'Observation.code.coding', 1, true);
      expect(unknown).toHaveLength(1);
      expect(invalid).toHaveLength(1);
      expect(invalid[0]).toMatchObject({ severity: 'error', code: 'terminology-code-invalid',
        path: 'Observation.code.coding[1].code' });
    });
  });
});

describe("codesystem-edition-reconciliation", () => {
  const get = vi.fn();
  const system = 'http://snomed.info/sct', code = '123456';
  const current = `${system}/900000000000207008/version/20261001`;
  const older = `${system}/900000000000207008/version/20250201`;
  const primary = 'https://primary.example/fhir', fallback = 'https://fallback.example/fhir', third = 'https://third.example/fhir';
  const configuration = { strategy: 'server-first' as const, serverUrl: primary,
    servers: [primary, fallback, third].map((url, index) => ({ id: String(index), url, enabled: true,
      snomedEditions: ['900000000000207008'], fhirVersions: ['R4' as const] })) };
  function response(kind: 'positive' | 'display' | 'code' | 'inactive' | 'missing', version?: string) {
    return { resourceType: 'Parameters', parameter: [
      { name: 'result', valueBoolean: kind === 'positive' || kind === 'inactive' },
      ...(version ? [{ name: 'version', valueString: version }] : []),
      ...(kind === 'inactive' ? [{ name: 'inactive', valueBoolean: true }] : []),
      ...(['display', 'missing'].includes(kind) ? [{ name: 'issues', resource: { resourceType: 'OperationOutcome', issue: [{
        severity: 'error', code: kind === 'missing' ? 'not-found' : 'invalid', details: {
          coding: [{ system: 'http://hl7.org/fhir/tools/CodeSystem/tx-issue-type', code: kind === 'missing' ? 'not-found' : 'invalid-display' }],
          text: kind === 'missing' ? 'CodeSystem version not found' : "Wrong Display Name. Valid display is 'Current label'",
        },
      }] } }] : []),
    ] };
  }
  function run(requestedVersion?: string, display = 'Old label') {
    return validateCodeInCodeSystemWithFallbacks({ apiClient: new TerminologyApiClient(configuration),
      code, system, display, codeSystemVersion: requestedVersion, fhirVersion: 'R4', resolutionConfig: configuration });
  }
  beforeEach(() => {
    get.mockReset();
    setTerminologyHttpTransport({ get, post: vi.fn() } as unknown as TerminologyHttpTransport);
  });
  afterEach(() => {
    setTerminologyHttpTransport(undefined);
  });

  describe('CodeSystem reconciliation stays within the selected edition', () => {
    it.each(['display', 'code', 'inactive'] as const)('pins fallback requests after a %s response selects an edition', async kind => {
      get.mockResolvedValueOnce({ data: response(kind, current) })
        .mockResolvedValueOnce({ data: response('positive', older) })
        .mockResolvedValueOnce({ data: response('missing', current) });
      const result = await run();
      expect(result).toMatchObject({ codeSystemVersion: current, ...(kind === 'inactive' ? { inactive: true } : { valid: false }) });
      if (kind !== 'inactive') expect(result.reason).toBe(kind === 'display' ? 'display-mismatch' : 'code-unknown');
      expect(get).toHaveBeenNthCalledWith(2, fallback + '/CodeSystem/$validate-code', expect.objectContaining({ params: expect.objectContaining({ version: current }) }));
      expect(get).toHaveBeenNthCalledWith(3, third + '/CodeSystem/$validate-code', expect.objectContaining({ params: expect.objectContaining({ version: current }) }));
    });

    it.each(['display', 'code', 'inactive'] as const)('allows same-edition positive reconciliation for %s', async kind => {
      get.mockResolvedValueOnce({ data: response(kind, current) }).mockResolvedValueOnce({ data: response('positive', current) });
      const result = await run();
      expect(result).toMatchObject({ valid: true, codeSystemVersion: current });
      expect(result.inactive).not.toBe(true);
      expect(isVerifiedCodeSystemResult(result)).toBe(true);
      expect(get).toHaveBeenCalledTimes(2);
    });

    it('keeps an explicit requested edition when the first provider returns a different release', async () => {
      get.mockResolvedValueOnce({ data: response('positive', current) }).mockResolvedValueOnce({ data: response('positive', older) });
      expect(await run(older)).toMatchObject({ valid: true, codeSystemVersion: older });
      expect(get).toHaveBeenNthCalledWith(2, fallback + '/CodeSystem/$validate-code', expect.objectContaining({ params: expect.objectContaining({ version: older }) }));
    });

    it.each(['display', 'code'] as const)('pins later fallbacks after a missing primary and a %s response', async kind => {
      get.mockResolvedValueOnce({ data: response('missing') }).mockResolvedValueOnce({ data: response(kind, current) })
        .mockResolvedValueOnce({ data: response('positive', older) });
      expect(await run()).toMatchObject({ valid: false, reason: kind === 'display' ? 'display-mismatch' : 'code-unknown', codeSystemVersion: current });
      expect(get).toHaveBeenNthCalledWith(3, third + '/CodeSystem/$validate-code', expect.objectContaining({ params: expect.objectContaining({ version: current }) }));
    });

    it('does not treat a missing definition echo as a selected default edition', async () => {
      get.mockResolvedValueOnce({ data: response('missing', current) }).mockResolvedValueOnce({ data: response('positive', older) });
      expect(await run()).toMatchObject({ valid: true, codeSystemVersion: older });
      expect(get.mock.calls[1][1].params.version).toBeUndefined();
    });

    it('retains requested and resolved versions in display diagnostics', async () => {
      get.mockResolvedValue({ data: response('display', current) });
      const result = await run(current);
      expect(buildCodeSystemResultIssues({ code, system, display: 'Old label', version: current }, result, 'Observation.code', 0, false))
        .toContainEqual(expect.objectContaining({ code: 'terminology-display-mismatch',
          details: expect.objectContaining({ codeSystemVersion: current, resolvedCodeSystemVersion: current }) }));
    });

    it('does not pin server-specific snapshot versions across fallback servers for unversioned non-SNOMED systems', async () => {
      const rxnorm = 'http://www.nlm.nih.gov/research/umls/rxnorm';
      const rxConfig = {
        strategy: 'server-first' as const,
        serverUrl: primary,
        servers: [
          { id: 'termbox', url: primary, enabled: true, fhirVersions: ['R4' as const], capabilities: { notableSystems: [rxnorm], supportsValidateCode: true } },
          { id: 'tx', url: fallback, enabled: true, fhirVersions: ['R4' as const] },
        ],
      };
      get.mockResolvedValueOnce({ data: response('code', '12072026') })
        .mockResolvedValueOnce({ data: response('positive', '11022026') });

      const result = await validateCodeInCodeSystemWithFallbacks({
        apiClient: new TerminologyApiClient(rxConfig),
        code: '70618',
        system: rxnorm,
        display: 'Penicillin',
        fhirVersion: 'R4',
        primaryOverride: { url: primary, isGenericRoute: true },
        resolutionConfig: rxConfig,
      });

      expect(result).toMatchObject({ valid: true, codeSystemVersion: '11022026' });
      expect(get).toHaveBeenNthCalledWith(2, fallback + '/CodeSystem/$validate-code', expect.objectContaining({
        params: expect.not.objectContaining({ version: '12072026' }),
      }));
    });
  });

  describe('reported CodeSystem version is usable evidence', () => {
    it.each([
      ['wrong edition', [{ name: 'version', valueString: older }]],
      ['duplicate version', [{ name: 'version', valueString: current }, { name: 'version', valueString: current }]],
      ['conflicting versions', [{ name: 'version', valueString: current }, { name: 'version', valueString: older }]],
      ['wrong datatype', [{ name: 'version', valueUri: current }]],
      ['wrong runtime type', [{ name: 'version', valueString: 42 }]],
      ['empty version', [{ name: 'version', valueString: '' }]],
      ['multiple values', [{ name: 'version', valueString: current, valueCode: current }]],
      ['modified version', [{ name: 'version', valueString: current, modifierExtension: [{ url: 'https://example.test/rule' }] }]],
    ])('keeps %s unverified and retryable', async (_name, parameters) => {
      const api = new TerminologyApiClient(configuration);
      get.mockResolvedValueOnce({ data: { ...response('positive'), parameter: [...response('positive').parameter, ...parameters] } })
        .mockResolvedValueOnce({ data: response('positive', current) });
      const result = await api.validateCodeInCodeSystem(code, system, 'Current label', undefined, current);
      expect(result).toMatchObject({ valid: false, reason: 'server-failure' });
      expect(isVerifiedCodeSystemResult(result)).toBe(false);
      expect(await api.validateCodeInCodeSystem(code, system, 'Current label', undefined, current))
        .toMatchObject({ valid: true, codeSystemVersion: current });
      expect(get).toHaveBeenCalledTimes(2);
    });

    it('accepts a compliant R4 response without an optional returned version', async () => {
      get.mockResolvedValueOnce({ data: response('positive') });
      const result = await new TerminologyApiClient(configuration).validateCodeInCodeSystem(code, system, undefined, undefined, current);
      expect(result.valid).toBe(true);
      expect(isVerifiedCodeSystemResult(result)).toBe(true);
    });
  });
});

describe("codesystem-property-uri", () => {
  describe('TerminologyResourceValidator — HL7 concept-property URI allowlist', () => {
    const validator = new TerminologyResourceValidator();

    function cs(property: any[]) {
      return {
        resourceType: 'CodeSystem',
        url: 'http://example.org/cs',
        status: 'active',
        content: 'complete',
        caseSensitive: true,
        concept: [{ code: 'a', display: 'a' }],
        property,
      };
    }

    it('flags unknown URIs in the HL7 concept-properties namespace', () => {
      const issues = validator.validate(cs([
        { code: 'order', uri: 'http://hl7.org/fhir/concept-properties#order', type: 'decimal' },
      ]));
      const unknown = issues.filter(i => i.code === 'business-rule-cs-unknown-hl7-property');
      expect(unknown).toHaveLength(1);
      expect(unknown[0].severity).toBe('error');
      expect(unknown[0].path).toBe('CodeSystem.property[0]');
      expect(unknown[0].message).toContain("Unknown CodeSystem Property 'http://hl7.org/fhir/concept-properties#order'");
      expect(unknown[0].message).toContain('do not create it in the HL7 namespace');
    });

    it('also reports the unresolved property URI warning in R5', () => {
      const issues = validator.validate(cs([
        { code: 'order', uri: 'http://hl7.org/fhir/concept-properties#order', type: 'decimal' },
      ]), 'R5');

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'tx-codesystem-property-uri-unresolvable',
        severity: 'warning',
        path: 'CodeSystem.property[0]',
      }));
    });

    it('accepts the spec-listed property URIs', () => {
      const allowed = ['status', 'inactive', 'effectiveDate', 'deprecationDate', 'parent',
                       'child', 'partOf', 'synonym', 'comment', 'notSelectable', 'abstract-type', 'kind', 'interface'];
      for (const suffix of allowed) {
        const issues = validator.validate(cs([
          { code: suffix, uri: `http://hl7.org/fhir/concept-properties#${suffix}`, type: 'string' },
        ]));
        expect(
          issues.some(i => i.code === 'business-rule-cs-unknown-hl7-property'),
          `${suffix} should be accepted`,
        ).toBe(false);
      }
    });

    it('does not flag custom property URIs outside the HL7 namespace', () => {
      const issues = validator.validate(cs([
        { code: 'priority', uri: 'http://example.org/cs-properties#priority', type: 'integer' },
      ]));
      expect(issues.some(i => i.code === 'business-rule-cs-unknown-hl7-property')).toBe(false);
    });

    it('does not run on non-CodeSystem resources', () => {
      const issues = validator.validate({
        resourceType: 'ValueSet',
        url: 'http://example.org/vs',
        status: 'active',
      });
      expect(issues.some(i => i.code === 'business-rule-cs-unknown-hl7-property')).toBe(false);
    });

    it('warns when an HL7 not-present CodeSystem omits caseSensitive', () => {
      const issues = validator.validate({
        resourceType: 'CodeSystem',
        url: 'http://hl7.org/fhir/test/CodeSystem/example',
        status: 'draft',
        content: 'not-present',
      });

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'tx-codesystem-missing-casesensitive',
        severity: 'warning',
        path: 'CodeSystem',
      }));
    });

    it('warns once per invalid (property, valueCode) pair when a code-typed property value is not in the CodeSystem', () => {
      const issues = validator.validate({
        resourceType: 'CodeSystem',
        url: 'http://terminology.hl7.org/CodeSystem/v2-0066',
        status: 'active',
        content: 'complete',
        caseSensitive: true,
        property: [
          { code: 'status', uri: 'http://terminology.hl7.org/CodeSystem/utg-concept-properties#status', type: 'code' },
          { code: 'deprecated', uri: 'http://terminology.hl7.org/CodeSystem/utg-concept-properties#v2-table-deprecated', type: 'code' },
        ],
        concept: [
          { code: '1', display: 'One', property: [{ code: 'status', valueCode: 'A' }] },
          { code: 'F', display: 'Full', property: [{ code: 'deprecated', valueCode: '2.9' }, { code: 'status', valueCode: 'A' }] },
          { code: '2', display: 'Two', property: [{ code: 'deprecated', valueCode: '2.9' }, { code: 'status', valueCode: 'A' }] },
        ],
      }, 'R5');

      const propCodeIssues = issues.filter(i => i.code === 'tx-codesystem-property-code-not-in-system');
      expect(propCodeIssues).toHaveLength(2);
      expect(propCodeIssues).toEqual([
        expect.objectContaining({
          severity: 'warning',
          path: 'CodeSystem.concept[0].property[0]',
          message: "The code 'A' is not a valid code in this code system",
        }),
        expect.objectContaining({
          severity: 'warning',
          path: 'CodeSystem.concept[1].property[0]',
          message: "The code '2.9' is not a valid code in this code system",
        }),
      ]);
    });
  });
});

describe("codesystem-resource-validator-safety", () => {
  describe('CodeSystem resource validator safety', () => {
    it('returns no issues for malformed roots and property declarations', () => {
      expect(validateCodeSystemResource(null)).toEqual([]);
      expect(validateContainedCodeSystemResource(42, 0)).toEqual([]);

      expect(validateCodeSystemResource({
        resourceType: 'CodeSystem',
        property: [
          null,
          42,
          { code: Symbol('status'), uri: Symbol('uri') },
        ],
      })).toEqual([]);
    });

    // The remark is about the code system, not the one concept it points at, so
    // it is made once — the reference validator reports it once as well, and per
    // concept it would be 1 300 remarks on something the size of v3-ActCode.
    it('remarks once on missing HL7 concept definitions, at the first concept without one', () => {
      const issues = validateCodeSystemResource({
        resourceType: 'CodeSystem',
        url: 'http://hl7.org/fhir/test-system',
        caseSensitive: true,
        concept: [{
          code: 'parent',
          concept: [
            { code: 'child-1' },
            { code: 'child-2', definition: 'Defined' },
          ],
        }],
      });

      expect(issues.filter(issue => issue.code === 'tx-codesystem-concept-no-definition'))
        .toEqual([expect.objectContaining({ path: 'CodeSystem.concept[0]' })]);
    });

    it('anchors the remark on the first concept that lacks a definition', () => {
      const issues = validateCodeSystemResource({
        resourceType: 'CodeSystem',
        url: 'http://hl7.org/fhir/test-system',
        caseSensitive: true,
        concept: [
          { code: 'first', definition: 'Defined' },
          { code: 'second' },
          { code: 'third' },
        ],
      });

      expect(issues.filter(issue => issue.code === 'tx-codesystem-concept-no-definition'))
        .toEqual([expect.objectContaining({ path: 'CodeSystem.concept[1]' })]);
    });

    it('contains cyclic concept trees during validation, count, and lookup', () => {
      const concept: Record<string, unknown> = {
        code: 'root',
        definition: 'Root concept',
      };
      concept.concept = [concept];
      const concepts = [concept] as unknown as CodeSystemConcept[];
      const codeSystem = {
        resourceType: 'CodeSystem',
        url: 'https://example.test/CodeSystem/cyclic',
        content: 'complete',
        caseSensitive: true,
        count: 1,
        concept: concepts,
      };

      expect(validateCodeSystemResource(codeSystem))
        .not.toContainEqual(expect.objectContaining({
          code: 'tx-codesystem-count-mismatch',
        }));
      expect(countCodeSystemConcepts(concepts)).toBe(1);
      expect(codeSystemHasCode(codeSystem as CodeSystem, 'root')).toBe(true);
      expect(codeSystemHasCode(codeSystem as CodeSystem, 'missing')).toBe(false);
    });

    it('does not count malformed concept entries as defined concepts', () => {
      const concepts = [
        null,
        42,
        { code: 'valid' },
      ] as unknown as CodeSystemConcept[];

      expect(countCodeSystemConcepts(concepts)).toBe(1);
      expect(validateCodeSystemResource({
        resourceType: 'CodeSystem',
        content: 'complete',
        caseSensitive: true,
        count: 1,
        concept: concepts,
      })).not.toContainEqual(expect.objectContaining({
        code: 'tx-codesystem-count-mismatch',
      }));
    });

    it('uses precise nested paths for contained HL7 CodeSystem concepts', () => {
      const issues = validateContainedCodeSystemResource({
        resourceType: 'CodeSystem',
        url: 'http://hl7.org/fhir/contained-test',
        caseSensitive: true,
        concept: [{
          code: 'parent',
          definition: 'Defined',
          concept: [{ code: 'child' }],
        }],
      }, 3);

      expect(issues.filter(issue => issue.code === 'tx-codesystem-concept-no-definition'))
        .toEqual([
          expect.objectContaining({
            path: 'ValueSet.contained[3].concept[0].concept[0]',
          }),
        ]);
    });
  });
});

describe("display-binding-independence", () => {
  const originalSource = getProfileSource();
  const opaque = [{ property: 'unknown-property', op: '=' as const, value: 'opaque' }];
  const modifierExtension = [{ url: 'https://example.test/opaque', valueBoolean: true }];
  afterEach(() => { vi.restoreAllMocks(); setProfileSource(originalSource); });
  function validator(cs: unknown = mii, vs: unknown = miiValueSet) {
    setProfileSource({});
    vi.spyOn(ValueSetPackageResourceAccess.prototype, 'getPackageDirectories').mockReturnValue([]);
    const values = new ValueSetValidator(new ValueSetCache(), undefined, []);
    values.setResolutionConfig({ strategy: 'local-only', servers: [], reportUnverifiedBindings: true,
      serverDelegation: { validateCodes: false, expandValueSets: false } });
    if (cs) expect(values.registerExternalTerminologyResource(cs, 'R4')).toBe(true);
    expect(values.registerExternalTerminologyResource(vs, 'R4')).toBe(true);
    return values;
  }
  function derived(version?: string): ValueSet {
    return { ...miiValueSet, compose: { include: [{ system: mii.url, version, filter: opaque }] } };
  }
  function verify(issues: ValidationIssue[], display: 'P' | 'N' | 'U') {
    expect(issues).toContainEqual(expect.objectContaining({ code: 'terminology-binding-unverified',
      details: expect.objectContaining({ validationStatus: 'incomplete' }) }));
    expect(issues.filter(issue => issue.code === 'terminology-display-mismatch')).toHaveLength(display === 'N' ? 1 : 0);
    expect(issues.filter(issue => issue.code === 'terminology-display-unverified')).toHaveLength(display === 'U' ? 1 : 0);
  }
  describe('own display and unknown filter membership', () => {
    it.each([undefined, mii.version])('sole actual edition %s preserves display P/N/U cold/warm', async version => {
      const values = validator(mii, derived(version));
      const selected = vi.spyOn(ValueSetPackageLoader.prototype, 'loadLocalTerminologyAuthority');
      for (let round = 0; round < 2; round++) for (const [language, display, verdict] of [
        ['de-DE', 'Surrogiertes Dokument', 'P'], ['de-DE', 'Surrogated document', 'N'], ['fr-FR', 'Surrogated document', 'U'],
      ] as const) {
        const raw = { system: mii.url, code: 'surrogated', display }; const before = structuredClone(raw);
        const issues = await values.validateBinding(raw, { strength: 'required', valueSet: miiValueSet.url },
          'Observation.code', { fhirVersion: 'R4', displayLanguage: language });
        verify(issues, verdict); expect(raw).toEqual(before);
      }
      const results = await Promise.all(selected.mock.results.filter(result => result.type === 'return').map(result => result.value));
      expect(results.some(result => result?.kind === 'code-system' && JSON.stringify(result.codeSystem) === JSON.stringify(mii))).toBe(true);
    });
    it.each(['P', 'N', 'U'] as const)('unchanged IHE1.4.0 and THO2.1.0 have own display %s beside membership U', async verdict => {
      const values = validator(ihe, hl7);
      for (let round = 0; round < 2; round++) verify(await values.validateBinding({ system: ihe.url,
        code: 'urn:ihe:qrph:mch:2009', display: verdict === 'N' ? 'Wrong' : 'QRPH MCH' },
      { strength: 'required', valueSet: hl7.url }, 'DocumentReference.content.format',
      { fhirVersion: 'R4', displayLanguage: verdict === 'U' ? 'fr-FR' : undefined }), verdict);
    });
    it.each(['P', 'N', 'U'] as const)('actual UN-M49 provider own display %s beside membership U', async verdict => {
      const system = 'http://unstats.un.org/unsd/methods/m49/m49.htm';
      const vs = { ...miiValueSet, compose: { include: [{ system, filter: opaque }] } };
      const values = validator(null, vs); const selected = vi.spyOn(ValueSetPackageLoader.prototype, 'loadLocalTerminologyAuthority');
      for (let round = 0; round < 2; round++) verify(await values.validateBinding({ system, code: '001',
        display: verdict === 'N' ? 'Wrong' : 'World' }, { strength: 'required', valueSet: vs.url }, 'Patient.address.country',
      { fhirVersion: 'R4', displayLanguage: verdict === 'U' ? 'fr-FR' : 'en' }), verdict);
      const results = await Promise.all(selected.mock.results.filter(result => result.type === 'return').map(result => result.value));
      expect(results.some(result => result?.kind === 'provider')).toBe(true);
    });
    it.each(['datatype', 'extension'] as const)('%s binding owner preserves separate display N', async owner => {
      const values = validator(ihe, hl7); const raw = { system: ihe.url, code: 'urn:ihe:qrph:mch:2009', display: 'Wrong' };
      const binding = { strength: 'required' as const, valueSet: hl7.url };
      const issues = owner === 'datatype' ? await validateComplexTypeSubElement({ value: { type: { coding: [raw] } },
        elementPath: 'Identifier', typeCode: 'Identifier', basePath: 'Patient.identifier', profileUrl: 'https://example.test/Profile', fhirVersion: 'R4',
        subElementDef: { path: 'Identifier.type', type: [{ code: 'CodeableConcept' }], binding } },
      { valueSetValidator: values, validateNested: async () => [] }) : await validateExtensionValueElements({
        extension: { url: 'https://example.test/Extension', valueCoding: raw }, path: 'Patient.extension[0]', profileUrl: 'https://example.test/Profile',
        valueElements: [{ path: 'Extension.value[x]', type: [{ code: 'Coding' }], binding }],
        context: { resource: { resourceType: 'Patient' }, fhirVersion: 'R4', strictMode: false, profileUrl: 'https://example.test/Profile',
          profileSD: { resourceType: 'StructureDefinition', url: 'https://example.test/Profile', name: 'Synthetic', status: 'draft', kind: 'resource', abstract: false, type: 'Patient' },
          getValueAtPath: () => undefined }, valueSetValidator: values,
        typeValidator: { validate: async () => [] } as unknown as TypeValidator,
        elementRulesValidator: { validate: () => [] } as unknown as ElementRulesValidator,
      });
      verify(issues, 'N');
    });
  });
  describe('own selection cannot remove edition or label uncertainty', () => {
    const scopes: Array<[string, ValueSet]> = [
      ['wildcard', derived('*')],
      ['systemless imported alternative', { ...derived(mii.version), compose: { include: [...derived(mii.version).compose!.include!, { valueSet: ['https://example.test/missing'] }] } }],
      ['matching imported constraint', { ...derived(mii.version), compose: { include: [{ ...derived(mii.version).compose!.include![0], valueSet: ['https://example.test/missing'] }] } }],
      ['contradictory editions', { ...derived(mii.version), compose: { include: [{ system: `${mii.url}|different`, version: mii.version, filter: opaque }] } }],
      ['malformed pipe canonical', { ...derived(mii.version), compose: { include: [{ system: `${mii.url}|${mii.version}|foreign`, version: mii.version, filter: opaque }] } }],
      ['empty pipe edition', { ...derived(), compose: { include: [{ system: `${mii.url}|`, filter: opaque }] } }],
      ['root modifier', { ...derived(mii.version), modifierExtension } as ValueSet],
      ['compose modifier', { ...derived(mii.version), compose: { ...derived(mii.version).compose, modifierExtension } } as ValueSet],
      ['include modifier', { ...derived(mii.version), compose: { include: [{ ...derived(mii.version).compose!.include![0], modifierExtension }] } } as ValueSet],
      ['missing actual edition', derived('missing')],
    ];
    it.each(scopes)('%s keeps display U', async (_name, vs) => {
      const issues = await validator(mii, vs).validateBinding({ system: mii.url, code: 'surrogated', display: 'Surrogiertes Dokument' },
        { strength: 'required', valueSet: vs.url }, 'Observation.code', { fhirVersion: 'R4', displayLanguage: 'de-DE' });
      verify(issues, 'U');
    });
    it.each(['Surrogiertes Dokument', 'Surrogated document'])('unavailable ValueSet edition cannot borrow bare body labels=%s', async display => {
      const values = validator(mii, derived(mii.version));
      const issues = await values.validateBinding({ system: mii.url, code: 'surrogated', display },
        { strength: 'required', valueSet: `${miiValueSet.url}|missing-edition` }, 'Observation.code', { fhirVersion: 'R4', displayLanguage: 'de-DE' });
      verify(issues, 'U');
    });
    it.each([{}, 0, 'opaque'])('malformed imported selector %j cannot issue a display witness', async valueSet => {
      const vs = { ...derived(mii.version), compose: { include: [{ ...derived(mii.version).compose!.include![0], valueSet }] } };
      verify(await validator(mii, vs).validateBinding({ system: mii.url, code: 'surrogated', display: 'Surrogiertes Dokument' },
        { strength: 'required', valueSet: miiValueSet.url }, 'Observation.code', { fhirVersion: 'R4', displayLanguage: 'de-DE' }), 'U');
    });
    it.each(['Surrogiertes Dokument', 'Surrogated document'])('unknown imported exclusion keeps membership U beside own label=%s', async display => {
      const vs = derived(mii.version); vs.compose!.exclude = [{ valueSet: ['https://example.test/missing-exclusion'] }];
      verify(await validator(mii, vs).validateBinding({ system: mii.url, code: 'surrogated', display },
        { strength: 'required', valueSet: miiValueSet.url }, 'Observation.code', { fhirVersion: 'R4', displayLanguage: 'de-DE' }),
      display === 'Surrogiertes Dokument' ? 'P' : 'N');
    });
    it.each([`${mii.url}|${mii.version}|foreign`, `${mii.url}|other-edition`])('Coding.system=%s cannot invent own selection', async system => {
      verify(await validator(mii, derived(mii.version)).validateBinding({ system, code: 'surrogated', display: 'Surrogiertes Dokument' },
        { strength: 'required', valueSet: miiValueSet.url }, 'Observation.code', { fhirVersion: 'R4', displayLanguage: 'de-DE' }), 'U');
    });
    it('captured actual definitions keep separate own display and membership decisions', async () => {
      const values = validator(mii, derived(mii.version));
      const captured = createValidationDependencySnapshot({ requireProfileLookup: false });
      await captured.run(async () => {
        for (let round = 0; round < 2; round++) for (const [display, verdict] of [
          ['Surrogiertes Dokument', 'P'], ['Surrogated document', 'N'],
        ] as const) verify(await values.validateBinding({ system: mii.url, code: 'surrogated', display },
        { strength: 'required', valueSet: miiValueSet.url }, 'Observation.code', { fhirVersion: 'R4', displayLanguage: 'de-DE' }), verdict);
      });
      expect(captured.evidence().status).toBe('captured');
      expect(captured.evidence().terminologyCount).toBeGreaterThan(0);
    });
    it.each(['code-system', 'concept', 'ancestor', 'duplicate'] as const)('%s cannot issue a new independent label witness', async kind => {
      const cs = structuredClone(mii) as CodeSystem; const concept = cs.concept!.find(entry => entry.code === 'surrogated')!;
      if (kind === 'code-system') Object.assign(cs, { modifierExtension });
      if (kind === 'concept') Object.assign(concept, { modifierExtension });
      if (kind === 'ancestor') cs.concept = [{ code: 'opaque-parent', concept: [concept], ...{ modifierExtension } }];
      if (kind === 'duplicate') cs.concept!.push(structuredClone(concept));
      verify(await validator(cs, derived()).validateBinding({ system: mii.url, code: 'surrogated', display: 'Surrogiertes Dokument' },
        { strength: 'required', valueSet: miiValueSet.url }, 'Observation.code', { fhirVersion: 'R4', displayLanguage: 'de-DE' }), 'U');
    });
    it.each(['Surrogated document', 'Wrong', 'Surrogiertes Dokument'])('opaque designation cannot witness or erase own label=%s', async display => {
      const cs = structuredClone(mii); const concept = cs.concept.find(entry => entry.code === 'surrogated')!;
      Object.assign(concept.designation[0], { modifierExtension });
      const values = validator(cs, derived());
      const issues = await values.validateBinding({ system: mii.url, code: 'surrogated', display },
        { strength: 'required', valueSet: miiValueSet.url }, 'Observation.code', { fhirVersion: 'R4' });
      verify(issues, display === 'Surrogiertes Dokument' ? 'P' : 'U');
      const result = await values.validateCodeInLocalCodeSystemWithLanguage('surrogated', mii.url, display, 'R4', mii.version);
      expect(result?.reason).toBe(display === 'Surrogiertes Dokument' ? undefined : 'display-unverified');
    });
  });
});

describe("finite-valueset-expansion", () => {
  const system = 'https://example.test/codes';
  const valueSet = (update: Partial<ValueSet>): ValueSet => ({ resourceType: 'ValueSet', url: 'https://example.test/vs', status: 'active', ...update });
  const resolver = (sets: Record<string, ValueSet> = {}, systems: Record<string, CodeSystem> = {}): FiniteTerminologyResolver => ({
    valueSet: async url => sets[url] ?? null, codeSystem: async url => systems[url] ?? null,
  });

  describe('finite terminology coverage', () => {
    it('closes a hierarchy with the published external RIM classification annotation only', async () => {
      const kind = { url: 'http://terminology.hl7.org/StructureDefinition/ext-mif-relationship-relationshipKind', valueCode: 'Specializes' };
      const classification = { code: 'rim-ClassifiesClassCode', type: 'Coding',
        uri: 'http://terminology.hl7.org/CodeSystem/utg-concept-properties#rim-ClassifiesClassCode', extension: [kind] };
      const cs: CodeSystem = {
        resourceType: 'CodeSystem', url: system, content: 'complete', hierarchyMeaning: 'is-a', caseSensitive: true,
        property: [classification],
        concept: [{ code: 'root', concept: [{ code: 'member' }] }, { code: 'outside', property: [{
          code: classification.code, valueCoding: { system: 'http://terminology.hl7.org/CodeSystem/v3-ActClass', code: 'root' },
        }] }],
      };
      const filter = { property: 'concept', op: 'is-a', value: 'root' };
      const vs = valueSet({ compose: { include: [{ system, filter: [filter] }] } });
      expect(conceptFilterMembership(cs, 'member', filter)).toBe(true);
      expect(conceptFilterMembership(cs, 'outside', filter)).toBe(false);
      expect(await expandFiniteValueSet(vs, resolver({}, { [system]: cs }))).toMatchObject({ coverage: 'complete',
        concepts: [{ system, code: 'root' }, { system, code: 'member' }] });
      const unqualified = { ...cs, property: [{ ...classification, uri: 'https://example.test/unknown-relation' }] };
      expect(conceptFilterMembership(unqualified, 'outside', filter)).toBeNull();
      const modified = { ...cs, property: [{ ...classification, modifierExtension: [kind] }] };
      expect(conceptFilterMembership(modified, 'outside', filter)).toBeNull();
    });

    it('expands the declared ISO alpha-3 code filter without evaluating arbitrary regular expressions', async () => {
      const iso = 'urn:iso:std:iso:3166';
      const cs: CodeSystem = { resourceType: 'CodeSystem', url: iso, content: 'complete', caseSensitive: true,
        count: 3, concept: [{ code: 'DE' }, { code: 'DEU' }, { code: '276' }] };
      const vs = valueSet({ compose: { include: [{ system: iso, filter: [{ property: 'code', op: 'regex', value: '[A-Z]{3}' }] }] } });
      expect(await expandFiniteValueSet(vs, resolver({}, { [iso]: cs }))).toMatchObject({ coverage: 'complete', concepts: [{ system: iso, code: 'DEU' }] });
      expect(conceptFilterMembership(cs, 'ZZZ', vs.compose!.include[0].filter![0])).toBeNull();
      expect(conceptFilterMembership(cs, 'DE', vs.compose!.include[0].filter![0])).toBe(false);
      vs.compose!.include[0].filter![0].value = '(a+)+$';
      expect(await expandFiniteValueSet(vs, resolver({}, { [iso]: cs }))).toMatchObject({ coverage: 'partial', reasons: ['unsupported-filter'] });
    });
    it('does not mistake a named unit inventory for a complete grammar, while preserving explicit finite subsets', async () => {
      const ucum = 'http://unitsofmeasure.org';
      const cs: CodeSystem = { resourceType: 'CodeSystem', url: ucum, content: 'complete', count: 1, concept: [{ code: 'kg' }] };
      expect(assessFiniteCodeSystem(cs)).toMatchObject({ coverage: 'partial', reasons: ['codesystem-grammar-not-enumerable'] });
      expect(assessFiniteCodeSystem({ ...cs, url: system, compositional: true }).coverage).toBe('partial');
      const expanded = valueSet({ compose: { include: [{ system: ucum }] },
        expansion: { total: 1, contains: [{ system: ucum, code: 'kg' }] } });
      expect(await expandFiniteValueSet(expanded, resolver({}, { [ucum]: cs }))).toMatchObject({ coverage: 'partial' });
      expanded.compose!.include = [{ system: ucum, concept: [{ code: 'kg' }] }];
      expect(await expandFiniteValueSet(expanded, resolver({}, { [ucum]: cs }))).toMatchObject({ coverage: 'complete' });
    });
    it('rejects server-truncated CodeSystems despite content complete', () => {
      const cs: CodeSystem = { resourceType: 'CodeSystem', url: system, content: 'complete', count: 210513,
        concept: [{ code: 'a' }] };
      expect(assessFiniteCodeSystem(cs)).toMatchObject({ coverage: 'partial', reasons: ['codesystem-count-mismatch'] });
      cs.count = 1;
      cs.meta = { tag: [{ system: 'http://terminology.hl7.org/CodeSystem/v3-ObservationValue', code: 'SUBSETTED' }] };
      expect(assessFiniteCodeSystem(cs).coverage).toBe('partial');
      cs.meta = undefined; cs.extension = [{ url: 'http://health-samurai.io/extensions/excised-data' }];
      expect(assessFiniteCodeSystem(cs).coverage).toBe('partial');
      cs.extension = undefined;
      expect(assessFiniteCodeSystem(cs).coverage).toBe('complete');
    });
    it.each([
      { total: 2, contains: [{ system, code: 'a' }] },
      { total: 1, offset: 1, contains: [{ system, code: 'a' }] },
      { contains: [{ system, code: 'a' }] },
      { total: 1, contains: [{ system, code: 'a' }], extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/valueset-unclosed' }] },
      { total: 1, contains: [{ code: 'a' }] },
      { total: 2, contains: [{ system, code: 'a' }, { system, code: 'a' }] },
    ])('does not certify incomplete expansion %j', expansion => {
      expect(assessStoredExpansion(valueSet({ expansion }))?.coverage).toBe('partial');
    });

    it('proves a closed empty expansion and preserves system and version identities', () => {
      expect(assessStoredExpansion(valueSet({ expansion: { total: 0, contains: [] } })))
        .toMatchObject({ coverage: 'complete', concepts: [] });
      const result = assessStoredExpansion(valueSet({ expansion: { total: 3, contains: [
        { system, version: '1', code: 'a' }, { system, version: '2', code: 'a' }, { system: 'other', version: '1', code: 'a' },
      ] } }));
      expect(result?.coverage).toBe('complete');
      expect(result?.concepts).toHaveLength(3);
    });

    it('propagates missing and filtered exclusions instead of accepting a positive result', async () => {
      const vs = valueSet({ compose: { include: [{ system, concept: [{ code: 'a' }] }], exclude: [{ valueSet: ['missing'] }] } });
      expect(await expandFiniteValueSet(vs, resolver())).toMatchObject({ coverage: 'partial' });
      vs.compose!.exclude = [{ system, filter: [{ property: 'concept', op: 'is-a', value: 'root' }] }];
      expect((await expandFiniteValueSet(vs, resolver())).coverage).toBe('partial');
    });

    it('evaluates hierarchy inclusions and exclusions only with a closed local authority', async () => {
      const cs: CodeSystem = { resourceType: 'CodeSystem', url: system, version: '1', content: 'complete',
        hierarchyMeaning: 'is-a', caseSensitive: true, count: 4,
        concept: [{ code: 'root', concept: [{ code: 'child', concept: [{ code: 'leaf' }] }] }, { code: 'other' }] };
      const vs = valueSet({ compose: { include: [{ system, version: '1', filter: [{ property: 'concept', op: 'is-a', value: 'root' }] }],
        exclude: [{ system, version: '1', filter: [{ property: 'concept', op: 'descendent-of', value: 'child' }] }] } });
      expect(await expandFiniteValueSet(vs, resolver({}, { [system]: cs }))).toMatchObject({ coverage: 'complete',
        concepts: [{ system, version: '1', code: 'root' }, { system, version: '1', code: 'child' }] });
      cs.hierarchyMeaning = 'grouped-by';
      expect((await expandFiniteValueSet(vs, resolver({}, { [system]: cs }))).coverage).toBe('partial');
      cs.hierarchyMeaning = 'is-a'; cs.count = 5;
      expect((await expandFiniteValueSet(vs, resolver({}, { [system]: cs }))).coverage).toBe('partial');
    });

    it('does not turn unsupported or ambiguous filters into a closed empty expansion', async () => {
      const cs: CodeSystem = { resourceType: 'CodeSystem', url: system, content: 'complete',
        caseSensitive: true, concept: [{ code: 'a' }] };
      const vs = valueSet({ compose: { include: [{ system, filter: [{ property: 'unknown', op: '=', value: 'x' }] }] } });
      expect(await expandFiniteValueSet(vs, resolver({}, { [system]: cs }))).toMatchObject({ coverage: 'partial', reasons: ['unsupported-filter'] });
      vs.compose!.include[0].filter = [{ property: 'concept', op: 'is-a', value: 'absent' }];
      expect(await expandFiniteValueSet(vs, resolver({}, { [system]: cs }))).toMatchObject({ coverage: 'partial', reasons: ['filter-membership-unproven'] });
      vs.compose!.include[0].concept = [{ code: 'a' }];
      expect((await expandFiniteValueSet(vs, resolver({}, { [system]: cs }))).coverage).toBe('partial');
    });

    it('intersects nested constraints, unions includes, and subtracts exclusions', async () => {
      const nested = valueSet({ url: 'nested', compose: { include: [{ system, concept: [{ code: 'b' }] }] } });
      const vs = valueSet({ compose: { include: [{ system, concept: [{ code: 'a' }, { code: 'b' }], valueSet: ['nested'] },
        { system, concept: [{ code: 'c' }] }], exclude: [{ system, concept: [{ code: 'c' }] }] } });
      expect(await expandFiniteValueSet(vs, resolver({ nested }))).toMatchObject({ coverage: 'complete', concepts: [{ system, code: 'b' }] });
    });

    it('refuses wrong CodeSystem versions and fragment inventories', async () => {
      const vs = valueSet({ compose: { include: [{ system, version: '1' }] } });
      const cs: CodeSystem = { resourceType: 'CodeSystem', url: system, version: '2', content: 'complete', concept: [{ code: 'a' }] };
      expect((await expandFiniteValueSet(vs, resolver({}, { [system]: cs }))).coverage).toBe('partial');
      cs.version = '1'; cs.content = 'fragment';
      expect((await expandFiniteValueSet(vs, resolver({}, { [system]: cs }))).coverage).toBe('partial');
      cs.content = 'complete';
      expect((await expandFiniteValueSet(vs, resolver({}, { [system]: cs }))).coverage).toBe('complete');
    });

    it('bounds cycles and oversize expansions', async () => {
      const vs = valueSet({ compose: { include: [{ valueSet: ['cycle'] }] } });
      expect((await expandFiniteValueSet(vs, resolver({ cycle: vs }))).coverage).toBe('partial');
      const expanded = valueSet({ expansion: { total: 2, contains: [{ system, code: 'a' }, { system, code: 'b' }] } });
      expect(assessStoredExpansion(expanded, 1)?.reasons).toContain('expansion-size-limit');
    });
  });
});

describe("language-binding-authority", () => {
  const system = 'urn:ietf:bcp:47';
  const all = 'http://hl7.org/fhir/ValueSet/all-languages';
  function validator(valueSet: ValueSet) {
    vi.spyOn(ValueSetPackageResourceAccess.prototype, 'getPackageDirectories').mockReturnValue([]);
    const values = new ValueSetValidator(new ValueSetCache(), undefined, []);
    values.setResolutionConfig({ strategy: 'local-only', servers: [], serverDelegation: { validateCodes: false, expandValueSets: false } });
    expect(values.registerExternalTerminologyResource(valueSet, 'R4')).toBe(true);
    return values;
  }
  function definition(url = all): ValueSet {
    return { resourceType: 'ValueSet', url, version: '4.0.1', status: 'active', compose: { include: [{ system }] } };
  }
  afterEach(() => vi.restoreAllMocks());

  describe('BCP47 grammar and binding membership have separate authority', () => {
    it.each(['x-private', 'i-klingon', 'en-u-ca-gregory', 'qaa-Qaaa-QM', 'sl-rozaj-biske-1994'])(
      'accepts valid language %s under the exact unrestricted definition', async code => {
        expect(validateBCP47(code)).toBe(true);
        await expect(validator(definition()).resolveCodeBindingForBinding(code, system, `${all}|4.0.1`, 'required', 'R4'))
          .resolves.toBe('valid');
      });
    it.each(['en-123456789', 'en-u', 'en-xyz', 'en-u-ca-gregory-u-nu-latn', 'sl-rozaj-rozaj'])(
      'rejects malformed/unregistered %s', async code => {
        expect(validateBCP47(code)).toBe(false);
        await expect(validator(definition()).resolveCodeBindingForBinding(code, system, all, 'required', 'R4'))
          .resolves.toBe('invalid');
      });
    it.each(['https://example.test/ValueSet/german', 'https://example.test/ValueSet/not-all-languages',
      'http://hl7.org/fhir/ValueSet/languages', all])('respects restricted membership at %s', async url => {
      const values = validator({ ...definition(url), compose: { include: [{ system, concept: [{ code: 'de' }] }] } });
      for (let round = 0; round < 2; round++) {
        await expect(values.resolveCodeBindingForBinding('de', system, url, 'required', 'R4')).resolves.toBe('valid');
        await expect(values.resolveCodeBindingForBinding('fr', system, url, 'required', 'R4')).resolves.toBe('invalid');
        await expect(values.isCodeInValueSet('de', system, url, 'R4')).resolves.toBe(true);
        await expect(values.isCodeInValueSet('fr', system, url, 'R4')).resolves.toBe(false);
      }
    });
    it('does not apply the grammar under a foreign Coding.system', async () => {
      await expect(validator(definition()).resolveCodeBindingForBinding('de', 'https://other.test', all, 'required', 'R4'))
        .resolves.not.toBe('valid');
    });
    it('does not replace an unavailable ValueSet edition with the current grammar', async () => {
      await expect(validator(definition()).resolveCodeBindingForBinding('de', system, `${all}|missing`, 'required', 'R4'))
        .resolves.toBe('unverified');
    });
    it('does not replace an explicit Coding.version with the current registry', async () => {
      await expect(validator(definition()).resolveCodeBindingForBinding('de', system, all, 'required', 'R4', undefined, 'missing'))
        .resolves.toBe('unverified');
    });
    it.each([false, true])('compares language lists case-insensitively with exclusion=%s', async excluded => {
      const url = 'https://example.test/ValueSet/language-subset';
      const values = validator({ ...definition(url), compose: {
        include: [{ system, concept: [{ code: 'de' }, { code: 'en-US' }, { code: 'en-x-k' }] }],
        ...(excluded ? { exclude: [{ system, concept: [{ code: 'DE' }] }] } : {}),
      } });
      for (const code of ['de', 'DE']) {
        await expect(values.resolveCodeBindingForBinding(code, system, url, 'required', 'R4'))
          .resolves.toBe(excluded ? 'invalid' : 'valid');
        await expect(values.isCodeInValueSet(code, system, url, 'R4')).resolves.toBe(!excluded);
      }
      await expect(values.resolveCodeBindingForBinding('EN-us', system, url, 'required', 'R4')).resolves.toBe('valid');
      await expect(values.resolveCodeBindingForBinding('fr', system, url, 'required', 'R4')).resolves.toBe('invalid');
      await expect(values.resolveCodeBindingForBinding('en-x-K', system, url, 'required', 'R4')).resolves.toBe('invalid');
    });
    it('honors a configured registry edition instead of accepting against the current one', async () => {
      const values = validator(definition());
      values.setResolutionConfig({ strategy: 'local-only', servers: [], defaultCodeSystemVersions: { [system]: 'missing' },
        serverDelegation: { validateCodes: false, expandValueSets: false } });
      await expect(values.resolveCodeBindingForBinding('de', system, all, 'required', 'R4')).resolves.toBe('unverified');
    });
  });

  describe('selected language definition authority', () => {
    it.each(['missing', 'different-url', 'different-version', 'exclude', 'filter', 'nested', 'system-version',
      'locked-date', 'inactive-policy', 'modifier', 'compose-modifier', 'include-modifier', 'subsetted'])('does not bypass %s', async kind => {
      const valueSet = definition();
      if (kind === 'different-url') valueSet.url = 'https://other.test';
      if (kind === 'different-version') valueSet.version = 'other';
      if (kind === 'exclude') valueSet.compose!.exclude = [{ system, concept: [{ code: 'de' }] }];
      if (kind === 'filter') valueSet.compose!.include![0].filter = [{ property: 'code', op: 'regex', value: 'de' }];
      if (kind === 'nested') valueSet.compose!.include![0].valueSet = ['https://other.test'];
      if (kind === 'system-version') valueSet.compose!.include![0].version = 'old';
      if (kind === 'locked-date') Object.assign(valueSet.compose!, { lockedDate: '2000-01-01' });
      if (kind === 'inactive-policy') Object.assign(valueSet.compose!, { inactive: false });
      const modifierExtension = [{ url: 'https://unknown.test/meaning', valueBoolean: true }];
      if (kind === 'modifier') Object.assign(valueSet, { modifierExtension });
      if (kind === 'compose-modifier') Object.assign(valueSet.compose!, { modifierExtension });
      if (kind === 'include-modifier') Object.assign(valueSet.compose!.include![0], { modifierExtension });
      if (kind === 'subsetted') Object.assign(valueSet, { meta: { tag: [{ system: 'http://terminology.hl7.org/CodeSystem/v3-ObservationValue', code: 'SUBSETTED' }] } });
      const loader = { loadValueSetResource: vi.fn(async () => kind === 'missing' ? null : valueSet) };
      await expect(isLanguageBinding(`${all}|4.0.1`, system, loader, 'R4')).resolves.toBe(false);
      expect(loader.loadValueSetResource).toHaveBeenCalledWith(`${all}|4.0.1`, 'R4');
    });
    it('retains unavailable authority when the selected loader fails', async () => {
      await expect(isLanguageBinding(all, system, { loadValueSetResource: async () => { throw Error('unavailable'); } }, 'R4'))
        .resolves.toBe(false);
    });
  });
});

describe("local-display-language", () => {
  const system = codeSystem.url;
  const code = 'surrogated';
  const coding = (display?: string, version = codeSystem.version) => ({ system, code, display, version });
  const incomplete = (issues: ValidationIssue[]) => issues.some(issue => issue.details?.validationComplete === false);
  afterEach(() => vi.restoreAllMocks());
  function validator(cs: unknown = codeSystem, vs: unknown = valueSet) {
    vi.spyOn(ValueSetPackageResourceAccess.prototype, 'getPackageDirectories').mockReturnValue([]);
    const values = new ValueSetValidator(new ValueSetCache(), undefined, []);
    values.setResolutionConfig({ strategy: 'local-only', servers: [], serverDelegation: { validateCodes: false, expandValueSets: false } });
    expect(values.registerExternalTerminologyResource(cs, 'R4')).toBe(true);
    expect(values.registerExternalTerminologyResource(vs, 'R4')).toBe(true);
    return values;
  }
  const cases = [
    ['de-DE', 'Surrogiertes Dokument', 'P'], ['de-DE', 'Surrogated document', 'N'],
    ['en-NZ', 'Surrogated document', 'P'], ['en-NZ', 'Surrogiertes Dokument', 'N'],
    [undefined, 'Surrogiertes Dokument', 'P'], [undefined, 'Surrogated document', 'P'],
    ['fr-FR', 'Surrogiertes Dokument', 'U'], ['fr-FR', 'Surrogated document', 'U'],
  ] as const;
  async function owner(values: ValueSetValidator, route: string, display: string | undefined, language?: string, version = codeSystem.version) {
    if (route === 'binding') return values.validateBinding(coding(display, version),
      { strength: 'required', valueSet: valueSet.url }, 'Observation.code', { fhirVersion: 'R4', displayLanguage: language });
    const result = await values.validateCodeInCodeSystem(code, system, display, 'R4', version, language);
    return buildCodeSystemResultIssues(coding(display, version), result, 'Observation.code', 0, false, false);
  }
  for (const route of ['coding', 'binding']) {
    describe(`${route} genuine MII language authority`, () => {
      it.each(cases)('language=%s display=%s => %s cold/warm', async (language, display, verdict) => {
        const values = validator();
        for (let round = 0; round < 2; round++) {
          const issues = await owner(values, route, display, language);
          const mismatches = issues.filter(issue => issue.code === 'terminology-display-mismatch');
          expect(mismatches).toHaveLength(verdict === 'N' ? 1 : 0);
          expect(incomplete(issues)).toBe(verdict === 'U');
          if (verdict === 'U') expect(issues).toContainEqual(expect.objectContaining({
            code: 'terminology-display-unverified', path: 'Observation.code.display',
            details: expect.objectContaining({ validationStatus: 'incomplete' }),
          }));
          if (verdict === 'N') expect(mismatches[0]).toMatchObject({ severity: 'error', path: 'Observation.code.display' });
        }
      });
      it('does not require language authority when no display was supplied', async () => {
        expect(await owner(validator(), route, undefined, 'fr-FR')).toEqual([]);
      });
      it('does not reuse missing opaque edition2026.0 as2026.0.1', async () => {
        const values = validator();
        if (route === 'coding') {
          expect(await values.validateCodeInLocalCodeSystemOnly(code, system, 'Wrong', 'R4', '2026.0')).toBeNull();
        } else {
          const issues = await owner(values, route, 'Wrong', 'de-DE', '2026.0');
          expect(issues.some(issue => issue.code === 'terminology-display-mismatch')).toBe(false);
          expect(incomplete(issues)).toBe(true);
        }
      });
      it('does not erase a complete CodeSystem unknown-code N when language coverage is absent', async () => {
        const values = validator();
        const result = await values.validateCodeInCodeSystem('not-a-published-code', system, 'Anything', 'R4', codeSystem.version, 'fr-FR');
        expect(result).toMatchObject({ valid: false, reason: 'code-unknown', incompleteCodeSystem: false });
        expect(buildCodeSystemResultIssues({ system, code: 'not-a-published-code' }, result, 'Observation.code', 0, false))
          .toContainEqual(expect.objectContaining({ severity: 'error', code: 'terminology-code-invalid' }));
      });
      it('keeps actual unknown-language default distinct from a known requested designation', async () => {
        const values = validator(ingredients, ingredientValueSet);
        const raw = { system: ingredients.url, code: 'MIN', display: 'multiple ingredients', version: ingredients.version };
        const result = await values.validateCodeInCodeSystem(raw.code, raw.system, raw.display, 'R4', raw.version, 'de-DE');
        const issues = route === 'binding'
          ? await values.validateBinding(raw, { strength: 'required', valueSet: ingredientValueSet.url }, 'Medication.ingredient', { fhirVersion: 'R4', displayLanguage: 'de-DE' })
          : buildCodeSystemResultIssues(raw, result, 'Medication.ingredient', 0, false, false);
        expect(result.valid).toBe(true);
        expect(issues.some(issue => issue.code === 'terminology-display-mismatch')).toBe(false);
        expect(incomplete(issues)).toBe(true);
      });
    });
  }
  describe('versioned display lookup and label source boundaries', () => {
    it('uses Coding.version instead of a warmer bare neighboring edition', async () => {
      const values = validator({ ...codeSystem, version: 'edition-A', concept: [{ code, display: 'Edition A' }] });
      expect(values.registerExternalTerminologyResource({ ...codeSystem, version: 'edition-B', concept: [{ code, display: 'Edition B' }] }, 'R4')).toBe(true);
      for (const display of ['Edition A', 'Edition B']) {
        const issues = await owner(values, 'binding', display, 'de-DE', 'edition-A');
        expect(issues.filter(issue => issue.code === 'terminology-display-mismatch')).toHaveLength(display === 'Edition A' ? 0 : 1);
        if (display === 'Edition B') expect(issues.find(issue => issue.code === 'terminology-display-mismatch')?.details?.expectedDisplay).toBe('Edition A');
      }
    });
    it('inherits untagged designation language from the actual CodeSystem', async () => {
      const values = validator({ ...codeSystem, concept: [{ code, display: 'Primary', designation: [{ value: 'Untagged' }, { language: 'en', value: 'English' }] }] });
      for (const route of ['coding', 'binding']) {
        expect(await owner(values, route, 'Untagged', 'de-DE')).toEqual([]);
        expect((await owner(values, route, 'Untagged', 'en-NZ')).filter(issue => issue.code === 'terminology-display-mismatch')).toHaveLength(1);
      }
    });
    it('does not treat an en-prefix lookalike as English authority', async () => {
      const values = validator();
      for (const route of ['coding', 'binding']) expect(incomplete(await owner(values, route, 'Surrogated document', 'enochian'))).toBe(true);
    });
    it('does not pass an arbitrary supplied display when no label exists', async () => {
      const values = validator({ ...codeSystem, concept: [{ code }] });
      for (const route of ['coding', 'binding']) expect(incomplete(await owner(values, route, 'Arbitrary label'))).toBe(true);
    });
  });

  describe('alternative declared CodeSystem editions', () => {
    it.each(['P', 'U', 'N'] as const)('all includes participate; display decision=%s', async verdict => {
      const otherVersion = verdict === 'U' ? 'unavailable' : 'edition-B';
      const values = validator({ ...codeSystem, version: 'edition-A', concept: [{ code, display: 'Edition A' }] },
        { ...valueSet, compose: { include: [{ system, version: 'edition-A' }, { system, version: otherVersion }] } });
      if (verdict !== 'U') values.registerExternalTerminologyResource({ ...codeSystem, version: 'edition-B', concept: [{ code, display: 'Edition B' }] }, 'R4');
      const issues = await values.validateBinding({ system, code, display: verdict === 'P' ? 'Edition B' : 'Other' },
        { strength: 'required', valueSet: valueSet.url }, 'Observation.code', { fhirVersion: 'R4', displayLanguage: 'de-DE' });
      expect(issues.filter(issue => issue.code === 'terminology-display-mismatch')).toHaveLength(verdict === 'N' ? 1 : 0);
      expect(incomplete(issues)).toBe(verdict === 'U');
    });
  });

  describe('reviewed display authority branches', () => {
    it.each(['en-0', 'en-US-US', 'en-', 'english', 'EN-nz'])('malformed/canonical language %s cannot fabricate prefix P', async language => {
      const values = validator();
      for (const route of ['coding', 'binding']) {
        const issues = await owner(values, route, 'Surrogated document', language);
        expect(incomplete(issues)).toBe(language !== 'EN-nz');
        expect(issues.some(issue => issue.code === 'terminology-display-mismatch')).toBe(false);
      }
    });
    it.each([true, false])('only applicable include concepts can provide alternative P; member=%s', async applies => {
      const values = validator({ ...codeSystem, version: 'edition-A', concept: [{ code, display: 'Edition A' }] },
        { ...valueSet, compose: { include: [{ system, version: 'edition-A', concept: [{ code }] },
          { system, version: 'edition-B', concept: [{ code: applies ? code : 'other' }] }] } });
      values.registerExternalTerminologyResource({ ...codeSystem, version: 'edition-B', concept: [{ code, display: 'Edition B' }] }, 'R4');
      const issues = await values.validateBinding({ system, code, display: 'Edition B' },
        { strength: 'required', valueSet: valueSet.url }, 'Observation.code', { fhirVersion: 'R4', displayLanguage: 'de-DE' });
      expect(issues.filter(issue => issue.code === 'terminology-display-mismatch')).toHaveLength(applies ? 0 : 1);
      expect(incomplete(issues)).toBe(false);
    });
    it.each(['complete', 'fragment'] as const)('absent code in alternative %s definition has the right authority', async content => {
      const values = validator({ ...codeSystem, content, version: 'edition-A', concept: [{ code: 'other', display: 'Other' }] },
        { ...valueSet, compose: { include: [{ system, version: 'edition-A' }, { system, version: 'edition-B' }] } });
      values.registerExternalTerminologyResource({ ...codeSystem, version: 'edition-B', concept: [{ code, display: 'Edition B' }] }, 'R4');
      const issues = await values.validateBinding({ system, code, display: 'Wrong' },
        { strength: 'required', valueSet: valueSet.url }, 'Observation.code', { fhirVersion: 'R4', displayLanguage: 'de-DE' });
      expect(issues.filter(issue => issue.code === 'terminology-display-mismatch')).toHaveLength(content === 'complete' ? 1 : 0);
      expect(incomplete(issues)).toBe(content === 'fragment');
    });
    it('does not interpret an all-versions wildcard as a literal CS version', async () => {
      const values = validator(codeSystem, { ...valueSet, compose: { include: [{ system, version: '*' }] } });
      const issues = await values.validateBinding({ system, code, display: 'Surrogated document' },
        { strength: 'required', valueSet: valueSet.url }, 'Observation.code', { fhirVersion: 'R4', displayLanguage: 'en-NZ' });
      expect(issues.some(issue => issue.code === 'terminology-display-unverified' || issue.code === 'terminology-display-mismatch')).toBe(false);
    });
    it('retains known lifecycle N beside language U and display N', async () => {
      const values = validator({ ...codeSystem, concept: [{ code, display: 'German', designation: [{ language: 'en', value: 'English' }],
        property: [{ code: 'status', valueCode: 'retired' }, { code: 'deprecated', valueBoolean: true }] }] });
      for (const [language, verdict] of [['fr-FR', 'U'], ['en-NZ', 'N']] as const) {
        const issues = await owner(values, 'coding', 'German', language);
        expect(issues.map(issue => issue.code)).toEqual(expect.arrayContaining(['terminology-code-inactive', 'terminology-code-deprecated']));
        expect(incomplete(issues)).toBe(verdict === 'U');
        expect(issues.filter(issue => issue.code === 'terminology-display-mismatch')).toHaveLength(verdict === 'N' ? 1 : 0);
      }
    });
  });

  describe('display candidate membership belongs to its selected edition', () => {
    it.each([undefined, '*'] as const)('opaque %s branch cannot borrow allowed edition A membership', async version => {
      const values = validator({ ...codeSystem, version: 'edition-A', concept: [{ code, display: 'Edition A' }] },
        { ...valueSet, compose: { include: [{ system, version: 'edition-A' },
          { system, version, filter: [{ property: 'unknown-property', op: '=', value: 'opaque' }] }] } });
      values.registerExternalTerminologyResource({ ...codeSystem, version: 'edition-B', concept: [{ code, display: 'Edition B' }] }, 'R4');
      const issues = await values.validateBinding({ system, code, display: 'Edition B' },
        { strength: 'required', valueSet: valueSet.url }, 'Observation.code', { fhirVersion: 'R4', displayLanguage: 'de-DE' });
      expect(issues.filter(issue => issue.code === 'terminology-display-unverified')).toHaveLength(1);
      expect(issues.filter(issue => issue.code === 'terminology-display-mismatch')).toHaveLength(0);
    });
  });


  describe('caller CodeSystem defaults keep membership and labels in the same edition', () => {
    it.each([
      [undefined, undefined, 'Edition A', false],
      [undefined, undefined, 'Edition B', true],
      ['edition-B', undefined, 'Edition B', false],
      [undefined, 'edition-B', 'Edition B', false],
      [undefined, 'edition-B', 'Edition A', true],
    ] as const)('Coding.version=%s compose.version=%s display=%s', async (codingVersion, composeVersion, display, mismatch) => {
      const values = validator({ ...codeSystem, version: 'edition-A', concept: [{ code, display: 'Edition A' }] },
        { ...valueSet, compose: { include: [{ system, ...(composeVersion ? { version: composeVersion } : {}) }] } });
      expect(values.registerExternalTerminologyResource({ ...codeSystem, version: 'edition-B', concept: [{ code, display: 'Edition B' }] }, 'R4')).toBe(true);
      values.setResolutionConfig({ strategy: 'local-only', servers: [], defaultCodeSystemVersions: { [system]: 'edition-A' },
        serverDelegation: { validateCodes: false, expandValueSets: false } });
      const original = { system, code, display, ...(codingVersion ? { version: codingVersion } : {}) };
      const bytes = JSON.stringify(original);
      for (let round = 0; round < 2; round++) {
        const issues = await values.validateBinding(original, { strength: 'required', valueSet: valueSet.url },
          'Observation.code', { fhirVersion: 'R4', displayLanguage: 'de-DE' });
        expect(incomplete(issues)).toBe(false);
        expect(issues.filter(issue => issue.code === 'terminology-display-mismatch')).toHaveLength(mismatch ? 1 : 0);
        if (mismatch) expect(issues.find(issue => issue.code === 'terminology-display-mismatch')?.details?.expectedDisplay)
          .toBe((composeVersion ?? codingVersion) ? 'Edition B' : 'Edition A');
      }
      expect(JSON.stringify(original)).toBe(bytes);
    });
  });
});

describe("snomed-expression-syntax", () => {
  describe('SNOMED Compositional Grammar syntax', () => {
    it.each(['100005', '161511005', '123456789012345678'])(
      'classifies bare %s as a named identifier without claiming membership or checksum validity', input => {
        expect(classifySnomedExpressionSyntax(input)).toEqual({ kind: 'named-id', conceptId: input });
      },
    );

    it.each([
      ['expression whitespace', ' \t\r\n123456\n\r\t '],
      ['equivalent definition', '===123456'],
      ['subtype definition', '<<< 123456'],
      ['focus conjunction', '123456+234567+345678'],
      ['concept labels', '123456 | Clinical  term | + 234567 | 肺炎 😀 |'],
      ['label edge whitespace', '123456|\t\r\nClinical term\t\r\n|'],
      ['non-ASCII label whitespace', '123456|a\u00a0b\u2028c|'],
      ['label Unicode scalar endpoints', '123456|\u0080\u{10ffff}|'],
      ['label punctuation', '123456|"\\:{}()=#+-<>|'],
      ['ungrouped attributes', '123456:234567=345678,456789=567890'],
      ['named attribute label', '123456:234567|Attribute|=345678|Value|'],
      ['one group', '123456:{234567=345678}'],
      ['groups without comma', '123456:{234567=345678}{456789=567890}'],
      ['groups with comma', '123456:{234567=345678},{456789=567890}'],
      ['ungrouped then groups', '123456:234567=345678,456789=567890,{678901=789012}{890123=901234}'],
      ['ungrouped then group without comma', '123456:234567=345678{456789=567890}'],
      ['nested conjunction', '123456:234567=(345678+456789)'],
      ['nested refinement', '123456:234567=(345678:{456789=(567890:678901=789012)})'],
      ['nested whitespace', '123456 : { 234567 = ( \t345678\n ) }'],
      ['positive integer', '123456:234567=#123'],
      ['signed integers', '123456:234567=#+0,345678=#-0,456789=#-23'],
      ['signed decimals', '123456:234567=#+0.050,345678=#-23.4'],
      ['unbounded numeric magnitude within input budget', '123456:234567=#123456789012345678901234567890.1234567890'],
      ['boolean case combinations', '123456:234567=tRuE,345678=FaLsE'],
      ['concrete Unicode string', '123456:234567="Schmerz 肺炎 😀\u{10ffff}"'],
      ['literal concrete whitespace', '123456:234567=" \t\r\n "'],
      ['escaped quote and backslash', String.raw`123456:234567="quoted \"word\" and \\ slash"`],
    ])('P: accepts %s without a membership or semantic result', (_label, input) => {
      expect(classifySnomedExpressionSyntax(input)).toEqual({ kind: 'expression' });
    });

    it.each([
      ['empty input', ''],
      ['whitespace only', ' \t\r\n'],
      ['identifier shorter than six digits', '10000'],
      ['identifier longer than eighteen digits', '1234567890123456789'],
      ['zero initial digit', '0123456'],
      ['alphabetic identifier suffix', '276885007x'],
      ['non-ASCII identifier digits', '１２３４５６'],
      ['internal identifier whitespace', '123 456'],
      ['trailing tokens', '123456 234567'],
      ['non-grammar exterior whitespace', '\u00a0123456'],
      ['vertical tab exterior whitespace', '123456\u000b'],
      ['form feed exterior whitespace', '123456\u000c'],
      ['bad definition status', '==123456'],
      ['repeated definition status', '===<<<123456'],
      ['bare parentheses', '(123456)'],
      ['missing next focus', '123456+'],
      ['extra focus plus', '123456++234567'],
      ['empty label', '123456||'],
      ['whitespace-only label', '123456| \t\r\n |'],
      ['unclosed label', '123456|term'],
      ['internal label tab', '123456|first\tsecond|'],
      ['internal label CR', '123456|first\rsecond|'],
      ['internal label LF', '123456|first\nsecond|'],
      ['label ASCII control', '123456|a\u0000b|'],
      ['label DEL', '123456|a\u007fb|'],
      ['empty refinement', '123456:'],
      ['empty group', '123456:{}'],
      ['attribute without value', '123456:234567='],
      ['attribute without equals', '123456:234567 345678'],
      ['missing attribute comma', '123456:234567=345678 456789=567890'],
      ['attribute-set trailing comma', '123456:234567=345678,'],
      ['group trailing comma', '123456:{234567=345678,}'],
      ['refinement double comma', '123456:234567=345678,,{456789=567890}'],
      ['group followed by ungrouped attribute', '123456:{234567=345678},456789=567890'],
      ['nested group in group', '123456:{{234567=345678}}'],
      ['unclosed group', '123456:{234567=345678'],
      ['unclosed expression value', '123456:234567=(345678'],
      ['empty expression value', '123456:234567=()'],
      ['definition status in subexpression', '123456:234567=(===345678)'],
      ['unparenthesized conjunction value', '123456:234567=345678+456789'],
      ['unparenthesized refined value', '123456:234567=345678:456789=567890'],
      ['number without hash', '123456:234567=-1'],
      ['number without integer', '123456:234567=#.5'],
      ['number without digits', '123456:234567=#-'],
      ['leading integer zero', '123456:234567=#01'],
      ['leading decimal zero', '123456:234567=#00.5'],
      ['decimal without fraction', '123456:234567=#1.'],
      ['numeric exponent', '123456:234567=#1e3'],
      ['numeric embedded whitespace', '123456:234567=#- 1'],
      ['boolean suffix', '123456:234567=trueish'],
      ['Boolean alternative spelling', '123456:234567=yes'],
      ['empty concrete string', '123456:234567=""'],
      ['unclosed concrete string', '123456:234567="term'],
      ['escape n', String.raw`123456:234567="a\nb"`],
      ['escape t', String.raw`123456:234567="a\tb"`],
      ['escape u', String.raw`123456:234567="a\u0041b"`],
      ['string ASCII control', '123456:234567="a\u0000b"'],
      ['string DEL', '123456:234567="a\u007fb"'],
      ['unpaired high surrogate', '123456|\ud800|'],
      ['unpaired low surrogate', '123456:234567="\udc00"'],
      ['high surrogate followed by ASCII', '123456|\ud800a|'],
      ['reversed surrogate pair', '123456|\udc00\ud800|'],
    ])('N: rejects %s by syntax only', (_label, input) => {
      expect(classifySnomedExpressionSyntax(input)).toMatchObject({
        kind: 'invalid', offset: expect.any(Number), expected: expect.any(String),
      });
    });

    it('consumes the complete input and reports the first remaining token', () => {
      expect(classifySnomedExpressionSyntax('123456x')).toEqual({
        kind: 'invalid', offset: 6, expected: 'end of expression',
      });
    });

    it('accepts an expression exactly at the input budget', () => {
      const input = `123456|${'x'.repeat(SNOMED_EXPRESSION_SYNTAX_LIMITS.maxInputLength - 8)}|`;
      expect(classifySnomedExpressionSyntax(input)).toEqual({ kind: 'expression' });
    });

    it('U: leaves input beyond the length budget unverified, including a malformed suffix', () => {
      const limit = SNOMED_EXPRESSION_SYNTAX_LIMITS.maxInputLength;
      const input = `123456|${'x'.repeat(limit - 8)}|`;
      for (const suffix of ['x', '\ud800']) {
        expect(classifySnomedExpressionSyntax(input + suffix)).toEqual({
          kind: 'unverified', reason: 'input-length-limit', offset: limit, limit,
        });
      }
    });

    it('accepts exactly the bounded expression nesting depth', () => {
      expect(classifySnomedExpressionSyntax(nestedExpression(SNOMED_EXPRESSION_SYNTAX_LIMITS.maxNestingDepth)))
        .toEqual({ kind: 'expression' });
    });

    it('U: leaves greater nesting unverified without declaring the remaining syntax invalid', () => {
      const limit = SNOMED_EXPRESSION_SYNTAX_LIMITS.maxNestingDepth;
      const input = nestedExpression(limit + 1);
      for (const suffix of ['', 'x']) {
        expect(classifySnomedExpressionSyntax(input + suffix)).toMatchObject({
          kind: 'unverified', reason: 'nesting-depth-limit', limit,
        });
      }
    });

    it('retains a proven syntax error before entering nested expression values', () => {
      expect(classifySnomedExpressionSyntax(`?${nestedExpression(65)}`)).toMatchObject({ kind: 'invalid', offset: 0 });
    });
  });

  function nestedExpression(depth: number): string {
    return '123456:234567=('.repeat(depth) + '345678' + ')'.repeat(depth);
  }
});

describe("snomed-id-validator", () => {
  describe('SNOMED identifier check digits', () => {
    it.each(['100005', '322236009', '161765003', '429740004', '35901911000001104'])(
      'accepts the check digit of %s', code => {
        expect(hasInvalidSnomedCheckDigit(code)).toBe(false);
      },
    );

    it.each(['161511005', '161512003'])(
      'rejects %s locally even without an authoritative terminology edition', code => {
        const issues = validateCodingHygiene({
          resourceType: 'Condition', code: { coding: [{ system: 'http://snomed.info/sct', code }] },
        }, []);
        expect(issues).toContainEqual(expect.objectContaining({
          severity: 'error', code: 'terminology-code-invalid',
          path: 'Condition.code.coding[0].code',
          details: expect.objectContaining({ reason: 'snomed-check-digit' }),
        }));
        expect(issues[0].details).not.toHaveProperty('suggestedCode');
      },
    );

    it('does not interpret a post-coordinated expression as a numeric SCTID', () => {
      expect(validateCodingHygiene({ resourceType: 'Condition', code: { coding: [{
        system: 'http://snomed.info/sct', code: '128045006:{363698007=56459004}',
      }] } }, [])).toEqual([]);
    });

    it('does not impose SNOMED check digits on another code system', () => {
      expect(validateCodingHygiene({ resourceType: 'Condition', code: { coding: [{
        system: 'https://example.test/codes', code: '161511005',
      }] } }, [])).toEqual([]);
    });
  });

  describe('SNOMED identifier component partitions', () => {
    // Examples from the SNOMED CT Release File Specification §6.8.
    it.each(['100005', '1290023401004', '11000001102', '10989121108', '999999990989121104'])(
      'does not reject a well-formed concept identifier %s', code => {
        expect(invalidSnomedCodingIdentifierReason(code)).toBeUndefined();
      },
    );

    it.each(['100014', '100022', '1290023401015', '9940000001029', '1290000001117', '9940000001126'])(
      'rejects a description or relationship identifier %s in Coding.code', code => {
        expect(hasInvalidSnomedCheckDigit(code)).toBe(false);
        const issues = validateCodingHygiene({ resourceType: 'Observation', code: { coding: [{
          system: 'http://snomed.info/sct', code,
        }] } }, []);
        expect(issues).toHaveLength(1);
        expect(issues[0]).toMatchObject({
          code: 'terminology-code-invalid', severity: 'error', path: 'Observation.code.coding[0].code',
          details: { reason: 'snomed-component-kind' },
        });
        expect(issues[0].details).not.toHaveProperty('suggestedCode');
      },
    );

    it.each(['100545', '100033', '100993'])(
      'rejects reserved partitions even with a valid checksum: %s', code => {
        expect(hasInvalidSnomedCheckDigit(code)).toBe(false);
        expect(invalidSnomedCodingIdentifierReason(code)).toBe('snomed-partition');
      },
    );

    it('does not classify the assigned postcoordinated-expression partition as reserved', () => {
      expect(hasInvalidSnomedCheckDigit('11000001160')).toBe(false);
      expect(invalidSnomedCodingIdentifierReason('11000001160')).toBeUndefined();
    });

    it('reports one primary identifier defect when both the partition and check digit are invalid', () => {
      const issues = validateCodingHygiene({ resourceType: 'Observation', code: { coding: [{
        system: 'http://snomed.info/sct', code: '100540',
      }] } }, []);
      expect(issues).toHaveLength(1);
      expect(issues[0].details).toMatchObject({ reason: 'snomed-check-digit' });
    });

    it('does not treat the description-id extension value as a concept coding', () => {
      expect(validateCodingHygiene({ resourceType: 'Observation', code: { coding: [{
        system: 'http://snomed.info/sct', code: '100005',
        extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/coding-sctdescid', valueId: '100014' }],
      }] } }, [])).toEqual([]);
    });
  });
});

describe("terminology-api-remote-budget", () => {
  describe('remote CodeSystem budget', () => {
    const config: TerminologyResolutionConfig = { strategy: 'server-first' };
    it('keeps checking later resources in a warm runtime by default', () => {
      const budget = new RemoteCodeSystemValidationBudget();
      for (let index = 0; index < 100; index++) expect(budget.reserve('https://tx.example.test', config)).toBe(true);
    });
    it('honors an explicitly configured request quota', () => {
      const budget = new RemoteCodeSystemValidationBudget();
      const limited = { ...config, serverDelegation: { maxRemoteCodeSystemValidations: 1 } };
      expect(budget.reserve('https://tx.example.test', limited)).toBe(true);
      expect(budget.reserve('https://tx.example.test', limited)).toBe(false);
    });
  });
});

describe("terminology-batch-auto-activation", () => {
  describe('TerminologyBatchCoalescer auto-activation in default library mode', () => {
    let server: http.Server | null = null;

    afterEach(async () => {
      setTerminologyHttpTransport(null);
      clearTerminologyServerCapabilitiesCache();
      if (server) {
        await new Promise<void>(resolve => server!.close(() => resolve()));
        server = null;
      }
    });

    it('auto-discovers supportsBatch from /metadata on first request and coalesces subsequent waves into a batch POST', async () => {
      const metadataRequests: string[] = [];
      const batchPostCounts: number[] = [];
      let singleValidateRequests = 0;

      server = http.createServer((req, res) => {
        const url = req.url ?? '';
        if (req.method === 'GET' && url === '/fhir/metadata') {
          metadataRequests.push(url);
          res.writeHead(200, { 'Content-Type': 'application/fhir+json' });
          res.end(JSON.stringify({
            resourceType: 'CapabilityStatement',
            fhirVersion: '4.0.1',
            rest: [{ mode: 'server', interaction: [{ code: 'batch' }] }],
          }));
          return;
        }
        if (req.method === 'GET' && url === '/fhir/metadata?mode=terminology') {
          res.writeHead(200, { 'Content-Type': 'application/fhir+json' });
          res.end(JSON.stringify({ resourceType: 'TerminologyCapabilities', fhirVersion: '4.0.1' }));
          return;
        }
        if (req.method === 'GET' && url.startsWith('/fhir/ValueSet/$validate-code')) {
          singleValidateRequests++;
          res.writeHead(200, { 'Content-Type': 'application/fhir+json' });
          res.end(JSON.stringify({
            resourceType: 'Parameters',
            parameter: [{ name: 'result', valueBoolean: true }],
          }));
          return;
        }
        if (req.method === 'POST' && url === '/fhir') {
          const chunks: Buffer[] = [];
          req.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
          req.on('end', () => {
            const bundle = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
              resourceType: string;
              type: string;
              entry: unknown[];
            };
            batchPostCounts.push(bundle.entry.length);
            res.writeHead(200, { 'Content-Type': 'application/fhir+json' });
            res.end(JSON.stringify({
              resourceType: 'Bundle',
              type: 'batch-response',
              entry: bundle.entry.map(() => ({
                resource: {
                  resourceType: 'Parameters',
                  parameter: [{ name: 'result', valueBoolean: true }],
                },
                response: { status: '200 OK' },
              })),
            }));
          });
          return;
        }
        res.writeHead(404);
        res.end();
      });

      await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as AddressInfo;
      const serverUrl = `http://127.0.0.1:${port}/fhir`;

      // Default library mode: no custom transport, no manual probeTerminologyServerCapabilities() call
      setTerminologyHttpTransport(null);
      clearTerminologyServerCapabilitiesCache();

      const broker = new TerminologyRequestBroker({ batchOptions: { windowMs: 15, maxBatchSize: 20 } });
      const client = new TerminologyApiClient(
        { strategy: 'server-first', serverUrl },
        undefined,
        undefined,
        undefined,
        broker,
      );

      // Wave 1 triggers the background /metadata probe
      const wave1 = await client.validateCodeOutcome('c1', 'http://example.org/cs', 'http://example.org/vs', 'required');
      expect(wave1).toBe('valid');

      // Wait briefly for the fire-and-forget localhost probe to populate the cache
      for (let attempt = 0; attempt < 50 && !isTerminologyServerBatchSupported(serverUrl); attempt++) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(isTerminologyServerBatchSupported(serverUrl)).toBe(true);
      expect(metadataRequests).toEqual(['/fhir/metadata']);

      // Wave 2 automatically coalesces concurrent $validate-code calls into 1 FHIR batch POST
      const wave2 = await Promise.all([
        client.validateCodeOutcome('c2', 'http://example.org/cs', 'http://example.org/vs', 'required'),
        client.validateCodeOutcome('c3', 'http://example.org/cs', 'http://example.org/vs', 'required'),
        client.validateCodeOutcome('c4', 'http://example.org/cs', 'http://example.org/vs', 'required'),
      ]);
      expect(wave2).toEqual(['valid', 'valid', 'valid']);
      expect(singleValidateRequests).toBe(1);
      expect(batchPostCounts).toEqual([3]);
    });
  });
});

describe("terminology-http-transport", () => {
  describe('TerminologyHttpTransport', () => {
    afterEach(() => {
      setTerminologyHttpTransport(undefined);
      vi.restoreAllMocks();
    });

    it('routes TerminologyApiClient, OAuth2 token acquisition, and TerminologyHierarchyValidator through a custom transport', async () => {
      const get = vi.fn(async (url: string) => {
        if (url.endsWith('/ValueSet/$expand')) {
          return {
            status: 200,
            statusText: 'OK',
            headers: {},
            config: {},
            data: {
              resourceType: 'ValueSet',
              expansion: {
                contains: [{ system: 'http://loinc.org', code: '1234-5' }],
              },
            },
          };
        }
        if (url.endsWith('/CodeSystem/$subsumes')) {
          return {
            status: 200,
            statusText: 'OK',
            headers: {},
            config: {},
            data: {
              resourceType: 'Parameters',
              parameter: [{ name: 'outcome', valueCode: 'subsumes' }],
            },
          };
        }
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          config: {},
          data: {
            resourceType: 'Parameters',
            parameter: [{ name: 'result', valueBoolean: true }],
          },
        };
      });
      const post = vi.fn(async (url: string) => {
        if (url === 'https://auth.example.test/oauth/token') {
          return {
            status: 200,
            statusText: 'OK',
            headers: {},
            config: {},
            data: { access_token: 'transport-token', expires_in: 3600 },
          };
        }
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          config: {},
          data: {
            resourceType: 'Parameters',
            parameter: [{ name: 'result', valueBoolean: true }],
          },
        };
      });

      const customTransport: TerminologyHttpTransport = {
        get: get as unknown as TerminologyHttpTransport['get'],
        post: post as unknown as TerminologyHttpTransport['post'],
      };
      setTerminologyHttpTransport(customTransport);
      expect(getTerminologyHttpTransport()).toBe(customTransport);

      const client = new TerminologyApiClient({
        strategy: 'server-first',
        serverUrl: 'https://tx.example.test/r4',
        auth: {
          type: 'oauth2',
          clientId: 'client-id',
          clientSecret: 'client-secret',
          tokenUrl: 'https://auth.example.test/oauth/token',
        },
      });

      await expect(client.expandValueSet('http://example.test/ValueSet/vital-signs')).resolves.toEqual(
        new Set(['1234-5', 'http://loinc.org|1234-5']),
      );
      await expect(
        client.validateCode('1234-5', 'http://loinc.org', 'http://example.test/ValueSet/vital-signs', 'required'),
      ).resolves.toBe(true);
      await expect(client.validateCodeInCodeSystem('1234-5', 'http://loinc.org')).resolves.toMatchObject({
        valid: true,
      });
      await expect(client.subsumes('http://snomed.info/sct', '100', '200')).resolves.toBe('subsumes');

      expect(post).toHaveBeenCalledTimes(1);
      expect(post).toHaveBeenCalledWith(
        'https://auth.example.test/oauth/token',
        expect.any(String),
        expect.objectContaining({ headers: expect.any(Object) }),
      );
      expect(get.mock.calls.map(([calledUrl]) => calledUrl)).toEqual([
        'https://tx.example.test/r4/ValueSet/$expand',
        'https://tx.example.test/r4/ValueSet/$validate-code',
        'https://tx.example.test/r4/CodeSystem/$validate-code',
        'https://tx.example.test/r4/CodeSystem/$subsumes',
      ]);
    });

    it('restores default native fetch delegation when cleared with undefined', async () => {
      const customGet = vi.fn();
      setTerminologyHttpTransport({
        get: customGet as unknown as TerminologyHttpTransport['get'],
        post: vi.fn() as unknown as TerminologyHttpTransport['post'],
      });
      setTerminologyHttpTransport(undefined);

      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
        resourceType: 'Parameters',
        parameter: [{ name: 'outcome', valueCode: 'equivalent' }],
      }), {
        status: 200,
        headers: { 'content-type': 'application/fhir+json' },
      }));

      const client = new TerminologyApiClient({
        strategy: 'server-first',
        serverUrl: 'https://tx.example.test/r4',
      });
      await expect(client.subsumes('http://snomed.info/sct', '100', '100')).resolves.toBe('equivalent');
      expect(customGet).not.toHaveBeenCalled();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [calledUrl] = fetchSpy.mock.calls[0];
      expect(String(calledUrl)).toContain('https://tx.example.test/r4/CodeSystem/$subsumes');
    });

    it('supports OAuth2 password grant without clientSecret for public Keycloak clients', async () => {
      const get = vi.fn().mockResolvedValue({
        status: 200,
        data: {
          resourceType: 'Parameters',
          parameter: [{ name: 'result', valueBoolean: true }],
        },
      });
      const post = vi.fn().mockResolvedValue({
        status: 200,
        data: { access_token: 'keycloak-pw-token', expires_in: 300 },
      });

      setTerminologyHttpTransport({
        get: get as unknown as TerminologyHttpTransport['get'],
        post: post as unknown as TerminologyHttpTransport['post'],
      });

      const client = new TerminologyApiClient({
        strategy: 'server-first',
        serverUrl: 'https://tx.blaze.example/fhir',
        auth: {
          type: 'oauth2',
          clientId: 'admin-cli',
          username: 'demo',
          password: 'demo-password',
          tokenUrl: 'https://auth.blaze.example/realms/mii-blaze/protocol/openid-connect/token',
        },
      });

      await expect(client.validateCodeInCodeSystem('718-7', 'http://loinc.org')).resolves.toMatchObject({
        valid: true,
      });

      expect(post).toHaveBeenCalledWith(
        'https://auth.blaze.example/realms/mii-blaze/protocol/openid-connect/token',
        'grant_type=password&client_id=admin-cli&username=demo&password=demo-password',
        expect.objectContaining({ headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }),
      );
      expect(get).toHaveBeenCalledWith(
        'https://tx.blaze.example/fhir/CodeSystem/$validate-code',
        expect.objectContaining({
          headers: expect.objectContaining({ Authorization: 'Bearer keycloak-pw-token' }),
        }),
      );
    });
  });
});

describe("terminology-parameter-authority", () => {
  const coding = { code: '123456', system: 'http://snomed.info/sct', display: 'Synthetic display' };
  const parameters = (parameter: unknown[]) => ({ resourceType: 'Parameters', parameter });
  const rejectedDisplay = { name: 'issues', resource: { resourceType: 'OperationOutcome', issue: [{
    severity: 'error', code: 'invalid', details: { text: 'Synthetic display rejected', coding: [{
      system: 'http://hl7.org/fhir/tools/CodeSystem/tx-issue-type', code: 'invalid-display',
    }] },
  }] } };

  describe('terminology scalar response authority', () => {
    const ambiguous = [
      ['contradictory positive first', [{ name: 'result', valueBoolean: true }, { name: 'result', valueBoolean: false }]],
      ['contradictory negative first', [{ name: 'result', valueBoolean: false }, { name: 'result', valueBoolean: true }]],
      ['duplicate positive', [{ name: 'result', valueBoolean: true }, { name: 'result', valueBoolean: true }]],
      ['duplicate negative', [{ name: 'result', valueBoolean: false }, { name: 'result', valueBoolean: false }]],
      ['multiple value choices', [{ name: 'result', valueBoolean: true, valueString: 'false' }]],
      ['value beside a resource', [{ name: 'result', valueBoolean: false, resource: { resourceType: 'Patient' } }]],
      ['value beside parts', [{ name: 'result', valueBoolean: true, part: [] }]],
      ['malformed entry', [{ name: 'result', valueBoolean: true }, null]],
      ['unnamed entry', [{ name: 'result', valueBoolean: true }, {}]],
      ['modified result', [{ name: 'result', valueBoolean: true, modifierExtension: [{ url: 'https://example.org/unknown' }] }]],
    ] as const;

    it.each(ambiguous)('does not turn %s into code or binding authority', (_name, entries) => {
      const response = parameters([...entries, rejectedDisplay]);
      expect(valueSetValidationOutcome(response)).toBe('unverified');
      expect(validateCodeSucceeded(response)).toBe(false);
      const result = parseCodeSystemValidationParameters(response, coding.code, coding.system);
      expect(result).toMatchObject({ valid: false, reason: 'server-failure' });
      expect(isVerifiedCodeSystemResult(result)).toBe(false);
      const issues = buildCodeSystemResultIssues(coding, result, 'Observation.code.coding', 0, true);
      expect(issues.map(issue => issue.code)).toEqual(['terminology-server-failure']);
      expect(issues[0].details).toMatchObject({ validationComplete: false });
    });

    it.each([true, false])('preserves an unambiguous membership result %s', valid => {
      const response = parameters([{ name: 'result', valueBoolean: valid }]);
      expect(valueSetValidationOutcome(response)).toBe(valid ? 'valid' : 'invalid');
      expect(validateCodeSucceeded(response)).toBe(valid);
      const result = parseCodeSystemValidationParameters(response, coding.code, coding.system);
      expect(result.valid).toBe(valid);
      expect(isVerifiedCodeSystemResult(result)).toBe(true);
    });

    it('preserves an unambiguous independent display rejection', () => {
      const result = parseCodeSystemValidationParameters(parameters([
        { name: 'result', valueBoolean: false }, rejectedDisplay,
      ]), coding.code, coding.system);
      expect(buildCodeSystemResultIssues(coding, result, 'Observation.code.coding', 0, true))
        .toContainEqual(expect.objectContaining({ code: 'terminology-display-mismatch' }));
    });

    it.each([true, false])('does not publish semantic claims when the source is unresolved despite result %s', valid => {
      const response = parameters([
        { name: 'result', valueBoolean: valid },
        { name: 'message', valueString: 'CodeSystem could not be found in the requested edition' },
        rejectedDisplay,
      ]);
      expect(valueSetValidationOutcome(response)).toBe('unverified');
      expect(validateCodeSucceeded(response)).toBe(false);
      const result = parseCodeSystemValidationParameters(response, coding.code, coding.system);
      expect(result.reason).toBe('system-unresolvable');
      expect(buildCodeSystemResultIssues(coding, result, 'Observation.code.coding', 0, true).map(issue => issue.code))
        .toEqual(['terminology-codesystem-unresolvable']);
    });

    it.each(['implicitRules', 'modifierExtension'])('rejects unknown root interpretation through %s', key => {
      const response = { ...parameters([{ name: 'result', valueBoolean: true }]),
        [key]: key === 'implicitRules' ? 'https://example.org/unknown-rules' : [{ url: 'https://example.org/unknown' }] };
      expect(valueSetValidationOutcome(response)).toBe('unverified');
      expect(parseCodeSystemValidationParameters(response, coding.code, coding.system).reason).toBe('server-failure');
    });

    it.each(['system-unresolvable', 'server-failure'] as const)('keeps %s visible despite compatibility acceptance', reason => {
      const issues = buildCodeSystemResultIssues(coding, { valid: true, reason, inactive: true,
        issues: [{ code: 'invalid-display', severity: 'error', message: 'Unattested display claim' }],
      }, 'Observation.code.coding', 0, true);
      expect(issues.map(issue => issue.code)).toEqual([
        reason === 'server-failure' ? 'terminology-server-failure' : 'terminology-codesystem-unresolvable',
      ]);
      expect(issues[0].severity).toBe('warning');
    });

    it('does not choose a subsumption answer by parameter order', () => {
      for (const outcomes of [['subsumes', 'not-subsumed'], ['not-subsumed', 'subsumes']]) {
        expect(extractSubsumptionOutcome(parameters(outcomes.map(valueCode => ({ name: 'outcome', valueCode })))))
          .toBeUndefined();
      }
      expect(extractSubsumptionOutcome(parameters([{ name: 'outcome', valueCode: 'subsumes' }]))).toBe('subsumes');
    });
  });
});

describe("terminology-server-capabilities-probe", () => {
  describe('terminology-server-capabilities-probe', () => {
    afterEach(() => {
      setTerminologyHttpTransport(null);
      clearTerminologyServerCapabilitiesCache();
    });

    it('probes /metadata and /metadata?mode=terminology once per server scope and caches the result', async () => {
      const requestedUrls: string[] = [];
      setTerminologyHttpTransport({
        async get(url) {
          requestedUrls.push(url);
          if (url.endsWith('/metadata')) {
            return {
              status: 200,
              data: { resourceType: 'CapabilityStatement', fhirVersion: '4.0.1' },
            } as any;
          }
          if (url.endsWith('/metadata?mode=terminology')) {
            return {
              status: 200,
              data: {
                resourceType: 'TerminologyCapabilities',
                fhirVersion: '4.0.1',
                codeSystem: [
                  {
                    uri: 'http://snomed.info/sct',
                    version: [
                      { code: 'http://snomed.info/sct/900000000000207008/version/20250201' },
                      { code: 'http://snomed.info/sct/11000172109/version/20250301' },
                    ],
                  },
                  { uri: 'http://loinc.org' },
                ],
              },
            } as any;
          }
          throw new Error(`Unexpected URL: ${url}`);
        },
        post: () => { throw new Error('Unexpected POST'); },
      });

      const first = await probeTerminologyServerCapabilities({
        serverUrl: 'https://tx.example.org/fhir/',
      });
      expect(first.fhirVersions).toEqual(['R4']);
      expect(first.snomedEditions).toEqual(['900000000000207008', '11000172109']);
      expect(first.notableSystems).toEqual(['http://snomed.info/sct', 'http://loinc.org']);

      const second = await probeTerminologyServerCapabilities({
        serverUrl: 'https://tx.example.org/fhir',
      });
      expect(second).toBe(first);
      expect(getCachedTerminologyServerCapabilities('https://tx.example.org/fhir')).toBe(first);
      expect(requestedUrls).toEqual([
        'https://tx.example.org/fhir/metadata',
        'https://tx.example.org/fhir/metadata?mode=terminology',
      ]);
    });

    it('falls back gracefully when /metadata?mode=terminology fails', async () => {
      setTerminologyHttpTransport({
        async get(url) {
          if (url.endsWith('/metadata')) {
            return {
              status: 200,
              data: { resourceType: 'CapabilityStatement', fhirVersion: '5.0.0' },
            } as any;
          }
          throw new Error('404 Not Found');
        },
        post: () => { throw new Error('Unexpected POST'); },
      });

      const probed = await probeTerminologyServerCapabilities({
        serverUrl: 'https://r5-only.example.org/fhir',
      });
      expect(probed.fhirVersions).toEqual(['R5']);
      expect(probed.snomedEditions).toEqual([]);
    });

    it('skips probing when descriptor already declares fhirVersions, snomedEditions, and supportsBatch', async () => {
      let getCalls = 0;
      setTerminologyHttpTransport({
        async get() {
          getCalls++;
          return { status: 200, data: {} } as any;
        },
        post: () => { throw new Error('Unexpected POST'); },
      });

      const enriched = await probeAndApplyServerCapabilities({
        id: 'explicit',
        url: 'https://explicit.example.org/fhir',
        enabled: true,
        fhirVersions: ['R4'],
        snomedEditions: ['900000000000207008'],
        capabilities: { supportsBatch: false },
      });
      expect(getCalls).toBe(0);
      expect(enriched.fhirVersions).toEqual(['R4']);
      expect(enriched.snomedEditions).toEqual(['900000000000207008']);
      expect(enriched.capabilities?.supportsBatch).toBe(false);
    });

    it('probes and copies supportsBatch when fhirVersions and snomedEditions are set but supportsBatch is omitted', async () => {
      setTerminologyHttpTransport({
        async get(url) {
          if (url.endsWith('/metadata')) {
            return {
              status: 200,
              data: {
                resourceType: 'CapabilityStatement',
                fhirVersion: '4.0.1',
                rest: [{ mode: 'server', interaction: [{ code: 'batch' }] }],
              },
            } as any;
          }
          throw new Error('404 Not Found');
        },
        post: () => { throw new Error('Unexpected POST'); },
      });

      const enriched = await probeAndApplyServerCapabilities({
        id: 'preconfigured',
        url: 'https://preconfigured.example.org/fhir',
        enabled: true,
        fhirVersions: ['R4'],
        snomedEditions: ['900000000000207008'],
      });
      expect(enriched.fhirVersions).toEqual(['R4']);
      expect(enriched.snomedEditions).toEqual(['900000000000207008']);
      expect(enriched.capabilities?.supportsBatch).toBe(true);
    });

    it('wires probed SNOMED editions and notableSystems into runtime server routing', async () => {
      setTerminologyHttpTransport({
        async get(url) {
          if (url.endsWith('/metadata')) {
            return { status: 200, data: { resourceType: 'CapabilityStatement', fhirVersion: '4.0.1' } } as any;
          }
          if (url.endsWith('/metadata?mode=terminology')) {
            return {
              status: 200,
              data: {
                resourceType: 'TerminologyCapabilities',
                fhirVersion: '4.0.1',
                codeSystem: [
                  {
                    uri: 'http://snomed.info/sct',
                    version: [{ code: 'http://snomed.info/sct/11000172109/version/20250301' }],
                  },
                  { uri: 'http://loinc.org' },
                ],
              },
            } as any;
          }
          throw new Error(`Unexpected URL: ${url}`);
        },
        post: () => { throw new Error('Unexpected POST'); },
      });

      const serverUrl = 'https://probed-tx.example.org/fhir';
      await probeAndApplyServerCapabilities({ id: 'probed', url: serverUrl, enabled: true, fhirVersions: [] });

      const bareConfig = { strategy: 'local-first' as const, serverUrl };
      const snomedOverride = resolveTerminologyServerForSystem(
        bareConfig,
        'http://snomed.info/sct',
        'http://snomed.info/sct/11000172109/version/20250301',
        'R4',
      );
      expect(snomedOverride).toEqual({
        url: serverUrl,
        auth: undefined,
        authoritativeSnomedEdition: true,
      });
      expect(isSnomedEditionRouteMissing(
        'http://snomed.info/sct',
        'http://snomed.info/sct/11000172109/version/20250301',
        snomedOverride,
      )).toBe(false);

      const loincOverride = resolveTerminologyServerForSystem(
        bareConfig,
        'http://loinc.org',
        undefined,
        'R4',
      );
      expect(loincOverride).toEqual({ url: serverUrl, auth: undefined, isGenericRoute: true });
    });

    it('detects CapabilityStatement rest[mode=server].interaction[code=batch] and honors negative caching', async () => {
      setTerminologyHttpTransport({
        async get(url) {
          if (url === 'https://batch.example/fhir/metadata') {
            return {
              status: 200,
              data: {
                resourceType: 'CapabilityStatement',
                fhirVersion: '4.0.1',
                rest: [{ mode: 'server', interaction: [{ code: 'batch' }] }],
              },
            } as any;
          }
          if (url === 'https://client-only.example/fhir/metadata') {
            return {
              status: 200,
              data: {
                resourceType: 'CapabilityStatement',
                fhirVersion: '4.0.1',
                rest: [{ mode: 'client', interaction: [{ code: 'batch' }] }],
              },
            } as any;
          }
          throw new Error('404 Not Found');
        },
        post: () => { throw new Error('Unexpected POST'); },
      });

      const batchCaps = await probeTerminologyServerCapabilities({ serverUrl: 'https://batch.example/fhir' });
      expect(batchCaps.supportsBatch).toBe(true);
      expect(isTerminologyServerBatchSupported('https://batch.example/fhir')).toBe(true);

      const clientCaps = await probeTerminologyServerCapabilities({ serverUrl: 'https://client-only.example/fhir' });
      expect(clientCaps.supportsBatch).toBe(false);
      expect(isTerminologyServerBatchSupported('https://client-only.example/fhir')).toBe(false);

      markTerminologyServerBatchUnsupported('https://batch.example/fhir');
      expect(isTerminologyServerBatchUnsupported('https://batch.example/fhir')).toBe(true);
      expect(isTerminologyServerBatchSupported('https://batch.example/fhir')).toBe(false);
      expect(getCachedTerminologyServerCapabilities('https://batch.example/fhir')?.supportsBatch).toBe(false);
    });
  });
});

describe("terminology-two-phase-expansion", () => {
  function createExpansion(
    valueSets: Record<string, ValueSet>,
    codeSystems: Record<string, CodeSystem> = {},
    maxCacheEntries?: number,
  ) {
    return new TwoPhaseTerminologyExpansion({
      loadValueSetResource: async (url: string) => valueSets[url] ?? null,
      loadCodeSystem: async (url: string) => codeSystems[url] ?? null,
      extractCodesFromCodeSystem: (codeSystem: CodeSystem) => codeSystem.concept?.map(concept => concept.code) ?? [],
    } as any, maxCacheEntries);
  }

  describe('TwoPhaseTerminologyExpansion', () => {
    it('treats pre-expanded ValueSets as complete local coverage', async () => {
      const expansion = createExpansion({
        'http://example.test/vs': {
          resourceType: 'ValueSet',
          url: 'http://example.test/vs',
          status: 'active',
          expansion: {
            total: 1,
            contains: [{ system: 'http://example.test/cs', code: 'A' }],
          },
        },
      });

      await expect(expansion.lookup('A', 'http://example.test/cs', 'http://example.test/vs')).resolves.toMatchObject({
        status: 'hit',
        coverage: 'complete',
        source: 'expansion',
      });
      await expect(expansion.lookup('B', 'http://example.test/cs', 'http://example.test/vs')).resolves.toMatchObject({
        status: 'miss',
        coverage: 'complete',
      });
    });

    it('marks filter-based ValueSets as partial so callers keep the server fallback', async () => {
      const expansion = createExpansion({
        'http://example.test/filtered': {
          resourceType: 'ValueSet',
          url: 'http://example.test/filtered',
          status: 'active',
          compose: {
            include: [{
              system: 'http://snomed.info/sct',
              filter: [{ property: 'concept', op: 'is-a', value: '123' }],
            }],
          },
        },
      });

      await expect(expansion.lookup('456', 'http://snomed.info/sct', 'http://example.test/filtered')).resolves.toMatchObject({
        status: 'unknown',
        coverage: 'partial',
        source: 'none',
      });
    });

    it('can expand complete local CodeSystem inclusions', async () => {
      const expansion = createExpansion(
        {
          'http://example.test/all-local': {
            resourceType: 'ValueSet',
            url: 'http://example.test/all-local',
            status: 'active',
            compose: {
              include: [{ system: 'http://example.test/cs' }],
            },
          },
        },
        {
          'http://example.test/cs': {
            resourceType: 'CodeSystem',
            url: 'http://example.test/cs',
            status: 'active',
            content: 'complete',
            concept: [{ code: 'LOCAL' }],
          } as CodeSystem,
        },
      );

      await expect(expansion.lookup('LOCAL', 'http://example.test/cs', 'http://example.test/all-local')).resolves.toMatchObject({
        status: 'hit',
        coverage: 'complete',
        source: 'compose',
      });
    });

    it('bounds cached expansions and evicts the least recently used entry', async () => {
      const loadValueSetResource = vi.fn(async (url: string) => ({
        resourceType: 'ValueSet',
        url,
        status: 'active',
        expansion: { contains: [{ code: url.slice(-1) }] },
      }));
      const expansion = new TwoPhaseTerminologyExpansion({
        loadValueSetResource,
        loadCodeSystem: vi.fn(),
        extractCodesFromCodeSystem: vi.fn(),
      } as any, 2);

      await expansion.lookup('a', undefined, 'a');
      await expansion.lookup('b', undefined, 'b');
      await expansion.lookup('a', undefined, 'a');
      await expansion.lookup('c', undefined, 'c');
      await expansion.lookup('b', undefined, 'b');

      expect(loadValueSetResource).toHaveBeenCalledTimes(4);
    });

    it('coalesces concurrent expansion builds and does not repopulate after clear', async () => {
      let resolveLoad: ((value: ValueSet) => void) | undefined;
      const loadValueSetResource = vi.fn(() => new Promise<ValueSet>(resolve => {
        resolveLoad = resolve;
      }));
      const expansion = new TwoPhaseTerminologyExpansion({
        loadValueSetResource,
        loadCodeSystem: vi.fn(),
        extractCodesFromCodeSystem: vi.fn(),
      } as any, 2);

      const first = expansion.lookup('A', undefined, 'http://example.test/vs');
      const second = expansion.lookup('A', undefined, 'http://example.test/vs');
      expansion.clear();
      resolveLoad?.({
        resourceType: 'ValueSet',
        url: 'http://example.test/vs',
        status: 'active',
        expansion: { contains: [{ code: 'A' }] },
      });
      await Promise.all([first, second]);

      const third = expansion.lookup('A', undefined, 'http://example.test/vs');
      expect(loadValueSetResource).toHaveBeenCalledTimes(2);
      resolveLoad?.({
        resourceType: 'ValueSet',
        url: 'http://example.test/vs',
        status: 'active',
        expansion: { contains: [{ code: 'A' }] },
      });
      await third;
    });

    it('avoids collisions across delimiter characters, bare lookups, and canonical/v2 aliases', async () => {
      const expansion = createExpansion({
        'http://example.test/vs-edge': {
          resourceType: 'ValueSet',
          url: 'http://example.test/vs-edge',
          status: 'active',
          expansion: {
            total: 3,
            contains: [
              { system: 'http://example.test/cs', code: 'A|B' },
              { system: 'http://example.test/cs', code: 'a\u0000b' },
              { system: 'http://terminology.hl7.org/CodeSystem/v2-0136', code: 'Y' },
            ],
          },
        },
      });

      await expect(expansion.lookup('A|B', 'http://example.test/cs', 'http://example.test/vs-edge')).resolves.toMatchObject({
        status: 'hit',
        coverage: 'complete',
      });
      await expect(expansion.lookup('B', 'http://example.test/cs|A', 'http://example.test/vs-edge')).resolves.toMatchObject({
        status: 'miss',
        coverage: 'complete',
      });
      await expect(expansion.lookup('b', 'http://example.test/cs\u0000a', 'http://example.test/vs-edge')).resolves.toMatchObject({
        status: 'miss',
        coverage: 'complete',
      });
      await expect(expansion.lookup('A|B', undefined, 'http://example.test/vs-edge')).resolves.toMatchObject({
        status: 'hit',
        coverage: 'complete',
      });
      await expect(expansion.lookup('Y', 'http://terminology.hl7.org/CodeSystem/v2-0532', 'http://example.test/vs-edge', 'R4')).resolves.toMatchObject({
        status: 'hit',
        coverage: 'complete',
      });
    });

    it('never marks version-mismatched fallback or inactive-rule ValueSets as complete', async () => {
      const versionMismatch = new TwoPhaseTerminologyExpansion({
        loadValueSetResource: async () => ({
          resourceType: 'ValueSet',
          url: 'http://example.test/vs-versioned',
          version: '3.0.0',
          status: 'active',
          expansion: { total: 1, contains: [{ system: 'http://example.test/cs', code: 'A' }] },
        }),
        loadCodeSystem: async () => null,
      } as any);
      await expect(
        versionMismatch.lookup('A', 'http://example.test/cs', 'http://example.test/vs-versioned|2.0.0'),
      ).resolves.toMatchObject({ status: 'unknown', coverage: 'partial' });

      const inactiveExpansion = createExpansion({
        'http://example.test/vs-inactive': {
          resourceType: 'ValueSet',
          url: 'http://example.test/vs-inactive',
          status: 'active',
          compose: { inactive: false, include: [{ system: 'http://example.test/cs', concept: [{ code: 'OLD' }] }] },
          expansion: {
            total: 1,
            contains: [{ system: 'http://example.test/cs', code: 'OLD', inactive: true } as any],
          },
        },
      });
      await expect(
        inactiveExpansion.lookup('OLD', 'http://example.test/cs', 'http://example.test/vs-inactive'),
      ).resolves.toMatchObject({ coverage: 'partial' });
    });
  });
});

describe("terminology-valueset-probe-coalescing", () => {
  const stubPackageLoader = {
    loadValueSetResource: async () => null,
  } as unknown as ValueSetPackageLoader;

  describe('Terminology ValueSet probe coalescing', () => {
    afterEach(() => {
      setTerminologyHttpTransport(null);
    });

    it('coalesces concurrent codes behind a single probe when the ValueSet is unresolvable (HTTP 200)', async () => {
      const apiClient = new TerminologyApiClient({
        strategy: 'server-first',
        serverUrl: 'https://probe-coalesce.example/fhir',
        serverDelegation: { maxConcurrentRequests: 8 },
      });
      const valueSetUrl = 'http://example.org/ValueSet/unresolvable-ips';
      const system = 'http://snomed.info/sct';
      let calls = 0;

      setTerminologyHttpTransport({
        async get<T = unknown>(): Promise<AxiosResponse<T>> {
          calls++;
          await new Promise(resolve => setTimeout(resolve, 10));
          return {
            data: {
              resourceType: 'Parameters',
              parameter: [
                { name: 'result', valueBoolean: false },
                { name: 'message', valueString: `Unable to resolve value set '${valueSetUrl}'` },
              ],
            } as T,
          } as AxiosResponse<T>;
        },
        async post<T = unknown>(): Promise<AxiosResponse<T>> {
          throw new Error('unexpected POST');
        },
      });

      const attempts: Array<{ url: string; reason: string }> = [];
      const results = await Promise.all(
        ['1001', '1002', '1003', '1004', '1005'].map(code =>
          validateCodeViaTerminologyServerResult({
            apiClient,
            packageLoader: stubPackageLoader,
            hasTerminologyServer: () => true,
            code,
            system,
            valueSetUrl,
            bindingStrength: 'required',
            override: { url: 'https://probe-coalesce.example/fhir' },
            attempts,
          }),
        ),
      );

      expect(calls).toBe(1);
      expect(results.every(r => r.outcome === 'unverified')).toBe(true);
      expect(attempts).toHaveLength(5);
      expect(attempts.every(a => a.reason === 'value-set-not-found')).toBe(true);
    });

    it('runs remaining concurrent codes in parallel once the ValueSet probe confirms server support', async () => {
      const apiClient = new TerminologyApiClient({
        strategy: 'server-first',
        serverUrl: 'https://probe-coalesce-ok.example/fhir',
        serverDelegation: { maxConcurrentRequests: 8 },
      });
      const valueSetUrl = 'http://example.org/ValueSet/supported-vs';
      const system = 'http://loinc.org';
      let calls = 0;
      let inFlight = 0;
      let maxInFlight = 0;

      setTerminologyHttpTransport({
        async get<T = unknown>(): Promise<AxiosResponse<T>> {
          calls++;
          inFlight++;
          if (inFlight > maxInFlight) maxInFlight = inFlight;
          await new Promise(resolve => setTimeout(resolve, 15));
          inFlight--;
          return {
            data: {
              resourceType: 'Parameters',
              parameter: [{ name: 'result', valueBoolean: true }],
            } as T,
          } as AxiosResponse<T>;
        },
        async post<T = unknown>(): Promise<AxiosResponse<T>> {
          throw new Error('unexpected POST');
        },
      });

      const results = await Promise.all(
        ['2001', '2002', '2003', '2004', '2005'].map(code =>
          validateCodeViaTerminologyServerResult({
            apiClient,
            packageLoader: stubPackageLoader,
            hasTerminologyServer: () => true,
            code,
            system,
            valueSetUrl,
            bindingStrength: 'required',
            override: { url: 'https://probe-coalesce-ok.example/fhir' },
          }),
        ),
      );

      expect(calls).toBe(5);
      expect(maxInFlight).toBe(4); // 1 probe first, then remaining 4 concurrently
      expect(results.every(r => r.outcome === 'valid' && r.accepted === true)).toBe(true);
    });
  });
});

describe("ucum-validator-suggestion", () => {
  const ucumValidator = new UcumCodeValidator();

  describe('ucum-lhc suggestion engine (gap P-5)', () => {
    it.each([
      ['/HPF', '/[HPF]'],
      ['iU/L', '[iU]/L'],
      ['mIU/L', 'm[IU]/L'],
      ['/mcg', '/ug'],
      ['mcg/L', 'ug/L'],
      ['mIU/L/h', 'm[IU]/L/h'],
      ['mIU/dL', 'm[IU]/dL'],
      ['mmHg/s', 'mm[Hg]/s'],
      ['HPF/HPF', '[HPF]/[HPF]'],
    ])('preserves the entire unit expression when correcting %s', (code, expected) => {
      const result = ucumValidator.validate(code);
      expect(result.valid).toBe(false);
      expect(result.suggestion?.code).toBe(expected);
      expect(ucumValidator.validate(expected).valid).toBe(true);
      expect(buildInvalidUcumIssueDetails(code, 'Observation.valueQuantity.code', result.message, result.suggestion))
        .toMatchObject({ suggestedCode: expected });
    });

    it('keeps the denominator when a caller only has the parser diagnostic', () => {
      const message = 'iU is not a valid unit expression, but [iU] is.\nDid you mean [iU] (international unit - arbitrary)?';
      expect(buildInvalidUcumIssueDetails('iU/L', 'Observation.valueQuantity.code', message))
        .toMatchObject({ suggestedCode: '[iU]/L' });
    });

    it('does not offer a partial correction that leaves another invalid unit', () => {
      const result = ucumValidator.validate('iU/foo');
      expect(result.valid).toBe(false);
      expect(result.suggestion).toBeUndefined();
      expect(buildInvalidUcumIssueDetails('iU/foo', 'Observation.valueQuantity.code', result.message))
        .not.toHaveProperty('suggestedCode');
    });

    it('keeps human-readable annotations unchanged when correcting the unit', () => {
      expect(ucumValidator.validate('iU/L{assay unit}').suggestion?.code)
        .toBe('[iU]/L{assay unit}');
    });

    it('keeps the original error when the parser throws while checking a correction', () => {
      const validator = new UcumCodeValidator();
      Object.assign(validator, { ucumUtils: { validateUnitString: vi.fn()
        .mockReturnValueOnce({ status: 'invalid', ucumCode: '[HPF]', msg: ['Invalid unit'] })
        .mockImplementation(() => { throw new Error('correction parser failure'); }) } });
      expect(validator.validate('HPF')).toMatchObject({ valid: false, message: 'Invalid unit' });
    });

    it('valid codes carry no suggestion', () => {
      expect(ucumValidator.validate('mg/dL')).toEqual({ valid: true });
    });

    it('preserves revalidated advice for a common transcription', () => {
      const result = ucumValidator.validate('mmHg');
      expect(result.valid).toBe(false);
      expect(result.suggestion?.code).toBe('mm[Hg]');
    });

    it('threads the parser suggestion into issue details and message', () => {
      const result = ucumValidator.validate('mmHg');
      const path = 'Observation.valueQuantity.code';

      expect(buildInvalidUcumIssueDetails('mmHg', path, result.message, result.suggestion))
        .toEqual(expect.objectContaining({
          suggestedCode: 'mm[Hg]',
          fixHint: expect.stringContaining("'mm[Hg]'"),
        }));

      expect(buildInvalidUcumMessage('mmHg', path, result.message, result.suggestion))
        .toContain("Use 'mm[Hg]' in Quantity.code.");
    });

    it('still flags an unfixable invalid code without a suggestion', () => {
      const result = ucumValidator.validate('foobar');
      expect(result.valid).toBe(false);
      expect(result.suggestion).toBeUndefined();
    });
  });

  describe('annotations with spaces', () => {
    // The HL7 reference validator accepts spaces inside `{...}` and official
    // IG examples rely on it (hl7.fhir.eu.hdr `{keer per dag inhaleren}`);
    // ucum-lhc alone would reject them per the strict UCUM grammar.
    it('accepts a standalone annotation containing spaces', () => {
      expect(ucumValidator.validate('{keer per dag inhaleren}')).toEqual({ valid: true });
    });

    it('accepts a unit with a spaced annotation suffix', () => {
      expect(ucumValidator.validate('mL/{per dag}')).toEqual({ valid: true });
    });

    it('still rejects non-ASCII characters inside annotations', () => {
      expect(ucumValidator.validate('{häufigkeit}').valid).toBe(false);
    });
  });
});

describe("ucum22-authority", () => {
  function officialDefinitions() {
    const units: Array<{ code: string; metric: boolean }> = [];
    const prefixes: string[] = [];
    const parser = new SaxesParser();
    parser.on('opentag', node => {
      if (node.name === 'unit' || node.name === 'base-unit') {
        units.push({ code: String(node.attributes.Code),
          metric: node.name === 'base-unit' || node.attributes.isMetric === 'yes' });
      }
      if (node.name === 'prefix') prefixes.push(String(node.attributes.Code));
    });
    parser.write(readFileSync(new URL('../../../vendor/source/ucum-2.2-essence.xml', import.meta.url), 'utf8')).close();
    return { units, prefixes };
  }

  describe('pinned UCUM 2.2 syntax authority', () => {
    it('accepts every official atom and every prefix on a metric base unit', () => {
      const { units, prefixes } = officialDefinitions();
      expect(units).toHaveLength(312);
      expect(prefixes).toHaveLength(24);
      const validator = new UcumCodeValidator();
      for (const { code } of units) expect(validator.validate(code, '2.2'), code).toEqual({ valid: true });
      for (const prefix of prefixes) for (const { code } of units.filter(unit => unit.metric)) {
        expect(validator.validate(`${prefix}${code}`, '2.2'), `${prefix}${code}`).toEqual({ valid: true });
      }
    });

    it('does not prefix any nonmetric bracketed atom', () => {
      const { units, prefixes } = officialDefinitions();
      const nonmetric = units.filter(unit => !unit.metric && unit.code.startsWith('['));
      expect(nonmetric).toHaveLength(188);
      const validator = new UcumCodeValidator();
      for (const { code } of nonmetric) for (const prefix of prefixes) {
        expect(validator.validate(`${prefix}${code}`).valid, `${prefix}${code}`).toBe(false);
      }
    });

    it.each(['[NTU]', '[FNU]', '[NTU]/mL', '[FNU].m-1', '[NTU]{water sample}'])('accepts the new edition unit in %s', code => {
      expect(new UcumCodeValidator().validate(code, '2.2')).toEqual({ valid: true });
    });

    it.each(['m[NTU]', 'm[FNU]', '[ntu]', '[fnu]', 'mgDL', 'Torr', '__proto__', 'constructor', 'toString', 'hasOwnProperty',
      'm.__proto__', 'm.constructor'])('rejects %s without upstream console diagnostics', code => {
      const spies = (['log', 'warn', 'error', 'debug', 'info'] as const).map(method =>
        vi.spyOn(console, method).mockImplementation(() => undefined));
      try {
        expect(new UcumCodeValidator().validate(code)).toMatchObject({ valid: false });
        for (const spy of spies) expect(spy).not.toHaveBeenCalled();
      } finally { for (const spy of spies) spy.mockRestore(); }
    });

    it.each(['2.1', 'unknown', ''])('does not use cached 2.2 validity for requested edition %j', version => {
      const validator = new UcumCodeValidator();
      expect(validator.validate('[NTU]')).toEqual({ valid: true });
      expect(validator.validate('[NTU]', version)).toMatchObject({ validationComplete: false,
        reason: 'unsupported-edition', requestedVersion: version });
      expect(validator.validate('mgDL', version)).toMatchObject({ validationComplete: false });
      expect(validator.validate('µg', version)).toMatchObject({ valid: false });
      expect(validator.validate('[NTU]', '2.2')).toEqual({ valid: true });
      expect(validator.validate('mgDL', '2.2')).toMatchObject({ valid: false });
    });

    it('honours explicit editions on nested Coding datatypes and metadata, without treating Quantity.version as Coding.version', () => {
      const coding = { system: 'http://unitsofmeasure.org', code: 'mgDL', version: '2.1' };
      const resource = { resourceType: 'PlanDefinition', useContext: [{ code: { ...coding } }],
        meta: { security: [{ ...coding }] }, valueQuantity: { ...coding, value: 1 } };
      const issues = validateCodingHygiene(resource, [], new UcumCodeValidator(), '2.2');
      expect(issues.filter(issue => issue.code === 'terminology-ucum-unverified').map(issue => issue.path).sort())
        .toEqual(['PlanDefinition.meta.security[0].code', 'PlanDefinition.useContext[0].code.code']);
      expect(issues.filter(issue => issue.code === 'terminology-code-invalid').map(issue => issue.path))
        .toEqual(['PlanDefinition.valueQuantity.code']);
    });

    it('reuses a shared default singleton and LRU cache across calls', () => {
      const first = getDefaultUcumCodeValidator();
      const second = getDefaultUcumCodeValidator();
      expect(first).toBeInstanceOf(UcumCodeValidator);
      expect(first).toBe(second);

      const probeCode = 'mmol/L{singleton-cache-test}';
      expect(first.validate(probeCode)).toEqual({ valid: true });
      const internal = first as unknown as { ucumUtils: { validateUnitString: (code: string, suggestions: boolean) => unknown } };
      const parserSpy = vi.spyOn(internal.ucumUtils, 'validateUnitString');
      try {
        expect(second.validate(probeCode)).toEqual({ valid: true });
        const issues = validateCodingHygiene(
          { resourceType: 'Observation', valueQuantity: { system: 'http://unitsofmeasure.org', code: probeCode, value: 1 } },
          [],
        );
        expect(issues.filter(issue => issue.code === 'terminology-code-invalid')).toEqual([]);
        expect(parserSpy).not.toHaveBeenCalled();
      } finally {
        parserSpy.mockRestore();
      }
    });
  });
});
