import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TerminologyApiClient } from './terminology-api-client';
import { setTerminologyHttpTransport, type TerminologyHttpTransport } from './terminology-http-transport';
import { loadInlineValueSet } from './valueset-inline-definition';
import {
  validateCodeViaTerminologyServerResult,
  validateCodeViaTerminologyServerWithFilters,
} from './valueset-terminology-server-validation';
import type { ValueSet, TerminologyResolutionConfig } from './valueset-types';

const transport = { get: vi.fn(), post: vi.fn() };
const canonical = 'https://example.org/ValueSet/audit';
const system = 'https://example.org/CodeSystem/audit';
const response = (valid: boolean) => ({ data: {
  resourceType: 'Parameters', parameter: [{ name: 'result', valueBoolean: valid }],
} });
const definition = (code: string): ValueSet => ({
  resourceType: 'ValueSet', url: canonical, version: '1.0.0', status: 'active',
  compose: { include: [{ system, concept: [{ code }] }] },
});
const config: TerminologyResolutionConfig = {
  strategy: 'server-first', serverUrl: 'https://inline-terminology.example/fhir',
  auth: { type: 'bearer', token: 'fixture-token' },
};

describe('remote validation with a package ValueSet definition', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    transport.get.mockResolvedValue(response(true));
    transport.post.mockResolvedValue(response(true));
    setTerminologyHttpTransport(transport as unknown as TerminologyHttpTransport);
  });
  afterEach(() => {
    setTerminologyHttpTransport(undefined);
  });

  it('sends the ValueSet version separately from its canonical URL and CodeSystem version', async () => {
    const client = new TerminologyApiClient(config);
    await client.validateCodeOutcome('alpha', system, `${canonical}|1.0.0`, 'required', undefined, '2026');
    expect(transport.get).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ params: {
      url: canonical, valueSetVersion: '1.0.0', code: 'alpha', system, systemVersion: '2026', _format: 'json',
    } }));
  });

  it('asks the server to infer the code system for a binding without one', async () => {
    const client = new TerminologyApiClient(config);
    await client.validateCodeOutcome('MA', undefined, canonical, 'extensible');
    expect(transport.get).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ params: {
      url: canonical, code: 'MA', inferSystem: 'true', _format: 'json',
    } }));

    transport.get.mockResolvedValue({ data: { resourceType: 'OperationOutcome', issue: [{ code: 'not-found' }] } });
    const states: ValueSet = {
      resourceType: 'ValueSet', url: canonical, status: 'active',
      compose: { include: [{ system: 'https://www.usps.com/' }] },
    };
    expect(await client.validateCodeOutcome('MA', undefined, canonical, 'extensible', undefined, undefined, states)).toBe('valid');
    expect(transport.post).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      parameter: expect.arrayContaining([{ name: 'inferSystem', valueBoolean: true }]),
    }), expect.anything());
    const posted = transport.post.mock.calls[0][1] as { parameter: Array<{ name: string }> };
    expect(posted.parameter.map(entry => entry.name)).not.toContain('system');
  });

  it('isolates inline definitions from unresolved canonical lookups and from other definition contents', async () => {
    transport.get.mockResolvedValue({ data: { resourceType: 'OperationOutcome', issue: [{ code: 'not-found' }] } });
    const client = new TerminologyApiClient(config);
    expect(await client.validateCodeOutcome('alpha', system, canonical, 'required')).toBe('unverified');
    expect(await client.validateCodeOutcome('alpha', system, canonical, 'required', undefined, '2026', definition('alpha'))).toBe('valid');
    transport.post.mockResolvedValue(response(false));
    expect(await client.validateCodeOutcome('alpha', system, canonical, 'required', undefined, '2026', definition('beta'))).toBe('invalid');
    expect(transport.post).toHaveBeenCalledTimes(2);
    expect(transport.post).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      resourceType: 'Parameters', parameter: expect.arrayContaining([
        { name: 'valueSet', resource: definition('alpha') },
        { name: 'systemVersion', valueString: '2026' },
      ]),
    }), expect.objectContaining({ headers: expect.objectContaining({
      Authorization: 'Bearer fixture-token', 'Content-Type': 'application/fhir+json',
    }) }));
  });

  it('preserves exclusions when a code is subsumed by an include ancestor', async () => {
    transport.get.mockResolvedValue(response(false));
    const client = new TerminologyApiClient(config);
    const subsumes = vi.spyOn(client, 'subsumes').mockResolvedValue('subsumes');
    const local = { ...definition('alpha'), compose: {
      include: [{ system, filter: [{ property: 'concept', op: 'is-a', value: 'parent' }] }],
      exclude: [{ system, concept: [{ code: 'alpha' }] }],
    } };
    const packageLoader = { loadValueSetResource: vi.fn().mockResolvedValue(local) };
    const result = await validateCodeViaTerminologyServerWithFilters({
      apiClient: client, packageLoader: packageLoader as never, hasTerminologyServer: () => true,
      code: 'alpha', system, valueSetUrl: canonical, bindingStrength: 'required', override: undefined,
    });
    expect(result).toBe('invalid');
    expect(subsumes).not.toHaveBeenCalled();
  });

  it('carries nested definitions without mutating the loaded package or dropping intersections', async () => {
    const root = { ...definition('alpha'), compose: {
      include: [{ system, filter: [{ property: 'concept', op: 'is-a', value: 'parent' }], valueSet: ['https://example.org/nested'] }],
      exclude: [{ valueSet: ['https://example.org/nested'] }],
    } };
    const nested = { ...definition('beta'), url: 'https://example.org/nested' };
    const before = structuredClone(root);
    const loader = { loadValueSetResource: vi.fn(async (url: string) => url === `${canonical}|1.0.0` ? root : nested) };
    const inline = await loadInlineValueSet(loader, `${canonical}|1.0.0`, 'R4');
    expect(inline?.compose?.include?.[0]).toEqual({ ...root.compose.include[0], valueSet: ['#vs-1'] });
    expect(inline?.compose?.exclude?.[0].valueSet).toEqual(['#vs-1']);
    expect(inline?.contained).toEqual([{ ...nested, id: 'vs-1' }]);
    expect(root).toEqual(before);
  });

  it('does not substitute a different package ValueSet version for an explicit binding', async () => {
    const loader = { loadValueSetResource: vi.fn().mockResolvedValue(definition('alpha')) };
    expect(await loadInlineValueSet(loader, `${canonical}|1.1.0`, 'R4')).toBeUndefined();
  });

  it('omits unrelated CodeSystems from a lookup without broadening its intersection', async () => {
    const root: ValueSet = { ...definition('alpha'), compose: { include: [
      { system, concept: [{ code: 'alpha' }] },
      { system: 'https://unavailable.example/system' },
      { system, valueSet: ['https://example.org/unrelated'] },
    ] } };
    const nested: ValueSet = { ...definition('beta'), compose: { include: [{ system: 'https://unrelated.example/system' }] } };
    const loader = { loadValueSetResource: vi.fn(async (url: string) => url === canonical ? root : nested) };
    const inline = await loadInlineValueSet(loader, canonical, 'R4', system);
    expect(inline?.compose?.include).toEqual([{ system, concept: [{ code: 'alpha' }] }]);
    expect(inline?.contained).toBeUndefined();
    expect(root.compose?.include).toHaveLength(3);
  });

  it('retries with inline POST ValueSet/$validate-code across >3 Blaze HTTP 400 missing-ValueSet responses without opening the circuit', async () => {
    transport.get.mockRejectedValue({
      isAxiosError: true,
      response: {
        status: 400,
        data: {
          resourceType: 'OperationOutcome',
          issue: [{
            severity: 'error',
            code: 'not-found',
            details: {
              coding: [{ system: 'http://hl7.org/fhir/tools/CodeSystem/tx-issue-type', code: 'not-found' }],
              text: 'A definition for the value Set `http://hl7.org/fhir/uv/ips/ValueSet/results-laboratory-pathology-observations-uv-ips` could not be found.',
            },
          }],
        },
      },
    });
    transport.post.mockResolvedValue(response(true));

    const client = new TerminologyApiClient(config);
    const ipsVs: ValueSet = {
      resourceType: 'ValueSet',
      url: 'http://hl7.org/fhir/uv/ips/ValueSet/results-laboratory-pathology-observations-uv-ips',
      version: '2.0.1',
      status: 'active',
      compose: {
        include: [{ system: 'http://loinc.org', filter: [{ property: 'CLASSTYPE', op: '=', value: '1' }] }],
      },
    };
    const packageLoader = { loadValueSetResource: vi.fn().mockResolvedValue(ipsVs) };

    for (const loincCode of ['718-7', '4548-4', '2160-0', '2951-2']) {
      const outcome = await validateCodeViaTerminologyServerWithFilters({
        apiClient: client,
        packageLoader: packageLoader as never,
        hasTerminologyServer: () => true,
        code: loincCode,
        system: 'http://loinc.org',
        valueSetUrl: ipsVs.url!,
        bindingStrength: 'extensible',
        override: undefined,
        fhirVersion: 'R4',
      });
      expect(outcome).toBe('valid');
    }

    // Canonical GET ran once and cached not-resolvable; all 4 codes validated via inline POST without circuit opening
    expect(transport.get).toHaveBeenCalledTimes(1);
    expect(transport.post).toHaveBeenCalledTimes(4);
  });

  it('emits nested imported ValueSets as tx-resource parameters instead of contained fragment references on POST', async () => {
    transport.get.mockRejectedValue({
      isAxiosError: true,
      response: {
        status: 400,
        data: {
          resourceType: 'OperationOutcome',
          issue: [{ severity: 'error', code: 'not-found', diagnostics: 'ValueSet definition could not be found.' }],
        },
      },
    });
    transport.post.mockResolvedValue(response(true));

    const edqmUrl = 'http://ig.fhir.de/igs/medication/ValueSet/EDQMUnitOfPresentation';
    const dosageUrl = 'http://ig.fhir.de/igs/medication/ValueSet/DosageDoseQuantityDE';
    const edqmVs: ValueSet = {
      resourceType: 'ValueSet',
      url: edqmUrl,
      version: '1.0.7',
      status: 'active',
      compose: { include: [{ system: 'http://standardterms.edqm.eu', concept: [{ code: '15054000' }] }] },
    };
    const dosageVs: ValueSet = {
      resourceType: 'ValueSet',
      url: dosageUrl,
      version: '1.0.7',
      status: 'active',
      compose: { include: [{ system: 'http://unitsofmeasure.org' }, { valueSet: [edqmUrl] }] },
    };
    const packageLoader = {
      loadValueSetResource: vi.fn(async (url: string) => url.startsWith(dosageUrl) ? dosageVs : edqmVs),
    };
    const client = new TerminologyApiClient(config);

    const outcome = await validateCodeViaTerminologyServerWithFilters({
      apiClient: client,
      packageLoader: packageLoader as never,
      hasTerminologyServer: () => true,
      code: '15054000',
      system: 'http://standardterms.edqm.eu',
      valueSetUrl: dosageUrl,
      bindingStrength: 'required',
      override: undefined,
      fhirVersion: 'R4',
    });

    expect(outcome).toBe('valid');
    expect(transport.post).toHaveBeenCalledWith(
      expect.stringContaining('/ValueSet/$validate-code'),
      expect.objectContaining({
        resourceType: 'Parameters',
        parameter: expect.arrayContaining([
          { name: 'tx-resource', resource: edqmVs },
          {
            name: 'valueSet',
            resource: {
              resourceType: 'ValueSet',
              url: dosageUrl,
              version: '1.0.7',
              status: 'active',
              compose: { include: [{ valueSet: [`${edqmUrl}|1.0.7`] }] },
            },
          },
        ]),
      }),
      expect.anything(),
    );
  });

  it('falls back to CodeSystem/$validate-code for unfiltered whole-CodeSystem ValueSets when inline POST is unsupported', async () => {
    const atcSystem = 'http://fhir.de/CodeSystem/bfarm/atc';
    const ballotAtcVs: ValueSet = {
      resourceType: 'ValueSet',
      url: 'https://www.medizininformatik-initiative.de/fhir/core/modul-medikation/ValueSet/mii-vs-medikation-atc',
      version: '2027.0.0',
      status: 'active',
      compose: { include: [{ system: atcSystem, version: '2026' }, { system: 'http://www.whocc.no/atc' }] },
    };
    transport.get.mockImplementation(async (url: string, req?: { params?: Record<string, string> }) => {
      if (url.endsWith('/ValueSet/$validate-code')) {
        throw {
          isAxiosError: true,
          response: {
            status: 404,
            data: { resourceType: 'OperationOutcome', issue: [{ severity: 'error', code: 'not-found' }] },
          },
        };
      }
      const valid = req?.params?.code !== 'INVALID99';
      return {
        data: {
          resourceType: 'Parameters',
          parameter: [
            { name: 'result', valueBoolean: valid },
            { name: 'version', valueString: '2026' },
          ],
        },
      };
    });
    transport.post.mockRejectedValue({
      isAxiosError: true,
      response: {
        status: 400,
        data: {
          resourceType: 'OperationOutcome',
          issue: [{ severity: 'error', code: 'required', diagnostics: "Missing required parameter 'url'" }],
        },
      },
    });

    const client = new TerminologyApiClient(config);
    const packageLoader = { loadValueSetResource: vi.fn().mockResolvedValue(ballotAtcVs) };
    for (const atcCode of ['C09CA01', 'A10BA02', 'N02BE01', 'B01AC06']) {
      const res = await validateCodeViaTerminologyServerResult({
        apiClient: client, packageLoader: packageLoader as never, hasTerminologyServer: () => true,
        code: atcCode, system: atcSystem, valueSetUrl: ballotAtcVs.url!, bindingStrength: 'required',
        override: undefined, fhirVersion: 'R4',
      });
      expect(res).toMatchObject({
        outcome: 'valid', accepted: true, codeSystemUrl: atcSystem,
        requestedCodeSystemVersion: '2026', codeSystemVersion: '2026', valueSetVersion: '2027.0.0',
      });
    }
    const invalid = await validateCodeViaTerminologyServerResult({
      apiClient: client, packageLoader: packageLoader as never, hasTerminologyServer: () => true,
      code: 'INVALID99', system: atcSystem, valueSetUrl: ballotAtcVs.url!, bindingStrength: 'required',
      override: undefined, fhirVersion: 'R4',
    });
    expect(invalid).toMatchObject({ outcome: 'invalid', accepted: false, codeSystemUrl: atcSystem });
    // Canonical GET and inline POST each ran once and cached not-resolvable without opening the circuit
    expect(transport.post).toHaveBeenCalledTimes(1);
    expect(transport.get).toHaveBeenCalledTimes(6);
  });

  it('does not bypass ValueSet filters or excludes via CodeSystem/$validate-code when inline POST is unsupported', async () => {
    const filteredVs: ValueSet = {
      resourceType: 'ValueSet', url: 'https://example.org/ValueSet/filtered', version: '1.0.0', status: 'active',
      compose: { include: [{ system, filter: [{ property: 'concept', op: 'is-a', value: 'root' }] }] },
    };
    transport.get.mockRejectedValue({
      isAxiosError: true,
      response: { status: 404, data: { resourceType: 'OperationOutcome', issue: [{ severity: 'error', code: 'not-found' }] } },
    });
    transport.post.mockRejectedValue({
      isAxiosError: true,
      response: { status: 400, data: { resourceType: 'OperationOutcome', issue: [{ severity: 'error', code: 'required', diagnostics: 'Parameter url fehlt' }] } },
    });
    const client = new TerminologyApiClient(config);
    const csSpy = vi.spyOn(client, 'validateCodeInCodeSystem');
    const outcome = await validateCodeViaTerminologyServerWithFilters({
      apiClient: client, packageLoader: { loadValueSetResource: vi.fn().mockResolvedValue(filteredVs) } as never,
      hasTerminologyServer: () => true, code: 'alpha', system, valueSetUrl: filteredVs.url!,
      bindingStrength: 'required', override: undefined, fhirVersion: 'R4',
    });
    expect(outcome).toBe('unverified');
    expect(csSpy).not.toHaveBeenCalled();
  });
});
