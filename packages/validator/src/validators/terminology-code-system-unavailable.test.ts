import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TerminologyApiClient } from './terminology-api-client';
import { setTerminologyHttpTransport, type TerminologyHttpTransport } from './terminology-http-transport';
import { ValueSetValidator } from './valueset-validator';
import { isVerifiedCodeSystemResult } from './code-system-validation-evidence';
import { buildCodeSystemResultIssues } from '../core/executors/terminology-code-system-result-issues';

const get = vi.fn();

const system = 'http://snomed.info/sct';
const version = 'http://snomed.info/sct/900000000000207008/version/20260701';

describe('unavailable CodeSystem validation', () => {
  beforeEach(() => {
    get.mockReset();
    setTerminologyHttpTransport({ get, post: vi.fn() } as unknown as TerminologyHttpTransport);
  });
  afterEach(() => {
    setTerminologyHttpTransport(undefined);
    vi.restoreAllMocks();
  });

  it('reports a missing server without making a request', async () => {
    const client = new TerminologyApiClient({ strategy: 'server-first' });
    const result = await client.validateCodeInCodeSystem('53741008', system, undefined, undefined, version);
    expect(result).toMatchObject({ valid: true, reason: 'no-server' });
    expect(isVerifiedCodeSystemResult(result)).toBe(false);
    expect(buildCodeSystemResultIssues(
      { code: '53741008', system, version }, result, 'Observation.code.coding', 0, true,
    )).toEqual([expect.objectContaining({
      code: 'terminology-codesystem-unverified', severity: 'information',
      path: 'Observation.code.coding[0].code',
      details: expect.objectContaining({
        reason: 'no-server', validationComplete: false, validationStatus: 'incomplete',
        codeSystemVersion: version,
      }),
    })]);
    expect(get).not.toHaveBeenCalled();
  });

  it('reports timeouts and open circuits rather than successful validation', async () => {
    get.mockRejectedValue(new Error('timeout'));
    const client = new TerminologyApiClient({ strategy: 'server-first', serverUrl: 'https://timeouts.example/fhir' });
    for (const code of ['A', 'B', 'C']) {
      const result = await client.validateCodeInCodeSystem(code, system, undefined, undefined, version);
      expect(result).toMatchObject({ valid: false, reason: 'server-failure' });
      expect(isVerifiedCodeSystemResult(result)).toBe(false);
      expect(buildCodeSystemResultIssues(
        { code, system, version }, result, 'Observation.code.coding', 0, true,
      )).toEqual([expect.objectContaining({
        code: 'terminology-server-failure', severity: 'warning',
        path: 'Observation.code.coding[0].system',
        details: expect.objectContaining({
          reason: 'server-failure', checkOutcome: 'execution-failure', codeSystemVersion: version,
        }),
      })]);
    }
    const skipped = await client.validateCodeInCodeSystem('D', system, undefined, undefined, version);
    expect(skipped).toMatchObject({ valid: true, reason: 'circuit-open' });
    expect(isVerifiedCodeSystemResult(skipped)).toBe(false);
    expect(buildCodeSystemResultIssues(
      { code: 'D', system, version }, skipped, 'Observation.code.coding', 0, true,
    )).toEqual([expect.objectContaining({
      code: 'terminology-codesystem-unverified', severity: 'information',
      path: 'Observation.code.coding[0].code',
      details: expect.objectContaining({
        reason: 'circuit-open', validationComplete: false, validationStatus: 'incomplete',
        codeSystemVersion: version,
      }),
    })]);
    expect(get).toHaveBeenCalledTimes(3);
    expect(get.mock.calls.every(([, config]) => config.params.version === version)).toBe(true);
  });

  it('does not cache a transient failure as a passing result', async () => {
    get.mockRejectedValueOnce({ isAxiosError: true, response: { status: 503 } })
      .mockResolvedValueOnce({ data: { resourceType: 'Parameters', parameter: [{ name: 'result', valueBoolean: true }] } });
    const client = new TerminologyApiClient({ strategy: 'server-first', serverUrl: 'https://retry.example/fhir' });
    const failed = await client.validateCodeInCodeSystem('53741008', system, undefined, undefined, version);
    expect(failed).toMatchObject({ valid: false, reason: 'server-failure' });
    expect(isVerifiedCodeSystemResult(failed)).toBe(false);
    const recovered = await client.validateCodeInCodeSystem('53741008', system, undefined, undefined, version);
    expect(recovered).toMatchObject({ valid: true });
    expect(isVerifiedCodeSystemResult(recovered)).toBe(true);
    expect(get).toHaveBeenCalledTimes(2);
    expect(get).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({
      params: expect.objectContaining({ version }),
    }));
  });

  it('tries only configured fallback servers without dropping the requested edition', async () => {
    const validator = new ValueSetValidator();
    validator.setResolutionConfig({ strategy: 'server-first', serverUrl: 'https://primary.example/fhir', servers: [
      { id: 'primary', url: 'https://primary.example/fhir', enabled: true, fhirVersions: ['R4'], snomedEditions: ['900000000000207008'] },
      { id: 'fallback', url: 'https://fallback.example/fhir', enabled: true, fhirVersions: ['R4'], snomedEditions: ['900000000000207008'] },
    ] });
    get.mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce({ data: { resourceType: 'Parameters', parameter: [{ name: 'result', valueBoolean: true }] } });
    const recovered = await validator.validateCodeInCodeSystem('53741008', system, undefined, 'R4', version);
    expect(recovered).toMatchObject({ valid: true });
    expect(isVerifiedCodeSystemResult(recovered)).toBe(true);
    expect(get).toHaveBeenCalledTimes(2);
    expect(get).toHaveBeenNthCalledWith(2, 'https://fallback.example/fhir/CodeSystem/$validate-code', expect.objectContaining({
      params: expect.objectContaining({ version }),
    }));
  });

  it('splits a piped version out of system instead of duplicating version on $validate-code', async () => {
    get.mockResolvedValue({
      data: { resourceType: 'Parameters', parameter: [{ name: 'result', valueBoolean: true }] },
    });
    const client = new TerminologyApiClient({ strategy: 'server-first', serverUrl: 'https://tx.example/fhir' });
    await client.validateCodeInCodeSystem('410668003', `${system}|${version}`, undefined, undefined, version);
    expect(get).toHaveBeenCalledWith('https://tx.example/fhir/CodeSystem/$validate-code', expect.objectContaining({
      params: expect.objectContaining({ url: system, version, code: '410668003' }),
    }));
    await client.validateCode('410668003', `${system}|${version}`, 'http://example.org/ValueSet/test', 'required', undefined, version);
    expect(get).toHaveBeenLastCalledWith('https://tx.example/fhir/ValueSet/$validate-code', expect.objectContaining({
      params: expect.objectContaining({ system, systemVersion: version, code: '410668003' }),
    }));
  });

  it('does not leak primary server Authorization credentials to unauthenticated fallback servers', async () => {
    const validator = new ValueSetValidator();
    validator.setResolutionConfig({
      strategy: 'server-first',
      serverUrl: 'https://primary-auth.example/fhir',
      auth: { type: 'bearer', token: 'secret-primary-token' },
      servers: [
        {
          id: 'primary-auth',
          url: 'https://primary-auth.example/fhir',
          enabled: true,
          fhirVersions: ['R4'],
          authConfig: { type: 'bearer', token: 'secret-primary-token' },
        },
        {
          id: 'public-fallback',
          url: 'https://public-fallback.example/fhir',
          enabled: true,
          fhirVersions: ['R4'],
        },
      ],
    });
    get
      .mockResolvedValueOnce({
        data: {
          resourceType: 'Parameters',
          parameter: [
            { name: 'result', valueBoolean: false },
            { name: 'message', valueString: 'The code system `http://fhir.de/CodeSystem/bfarm/atc|2026` was not found.' },
          ],
        },
      })
      .mockResolvedValueOnce({
        data: { resourceType: 'Parameters', parameter: [{ name: 'result', valueBoolean: true }] },
      });

    const result = await validator.validateCodeInCodeSystem('C09CA01', 'http://fhir.de/CodeSystem/bfarm/atc', undefined, 'R4', '2026');
    expect(result).toMatchObject({ valid: true });
    expect(get).toHaveBeenCalledTimes(2);
    expect(get.mock.calls[0]?.[0]).toBe('https://primary-auth.example/fhir/CodeSystem/$validate-code');
    expect(get.mock.calls[0]?.[1]?.headers).toMatchObject({ Authorization: 'Bearer secret-primary-token' });
    expect(get.mock.calls[1]?.[0]).toBe('https://public-fallback.example/fhir/CodeSystem/$validate-code');
    expect(get.mock.calls[1]?.[1]?.headers?.Authorization).toBeUndefined();
  });
});
