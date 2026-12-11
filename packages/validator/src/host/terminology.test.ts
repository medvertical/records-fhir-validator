import { getTerminologyHttpTransport } from '../validators/terminology-http-transport.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTerminologyApiHost, withTerminologyApiHost, captureTerminologyResultAuthority, restoreTerminologyResultAuthority } from './terminology.js';
import { TerminologyApiClient } from '../validators/terminology-api-client.js';
import { ValueSetCache } from '../validators/valueset-cache.js';
import { DEFAULT_RESOLUTION_CONFIG } from '../validators/valueset-types.js';
import { withPinnedCanonicalSource } from '../package/canonical-pin-scope.js';
import { isVerifiedCodeSystemResult } from '../validators/code-system-validation-evidence.js';

afterEach(() => vi.restoreAllMocks());

describe('shared host terminology operations', () => {
  it('retains parser-issued evidence through transfer without trusting an unverified success', async () => {
    vi.spyOn(getTerminologyHttpTransport(), 'get').mockResolvedValue({ status: 200, statusText: 'OK', headers: {}, data: { resourceType: 'Parameters',
      parameter: [{ name: 'result', valueBoolean: true }] } });
    const api = new TerminologyApiClient({ ...DEFAULT_RESOLUTION_CONFIG, serverUrl: 'https://terminology.example.test' });
    const result = await api.validateCodeInCodeSystem('code', 'urn:test:codes');
    const copied = structuredClone(result);
    expect(isVerifiedCodeSystemResult(copied)).toBe(false);
    restoreTerminologyResultAuthority(copied, captureTerminologyResultAuthority(result));
    expect(isVerifiedCodeSystemResult(copied)).toBe(true);
    const unverified = { valid: true };
    restoreTerminologyResultAuthority(unverified, captureTerminologyResultAuthority(unverified));
    expect(isVerifiedCodeSystemResult(unverified)).toBe(false);
  });

  it('keeps remote expansion caches within the binding package selection', async () => {
    const get = vi.spyOn(getTerminologyHttpTransport(), 'get').mockResolvedValue({ status: 200, statusText: 'OK', headers: {}, data: { resourceType: 'ValueSet',
      expansion: { contains: [{ code: 'one', system: 'urn:test:codes' }] } } });
    const host = createTerminologyApiHost();
    const api = new TerminologyApiClient({ ...DEFAULT_RESOLUTION_CONFIG, serverUrl: 'https://terminology.example.test' });
    const run = (packageDirName: string) => withPinnedCanonicalSource({ canonical: 'urn:test:values', version: '1', packageDirName },
      () => withTerminologyApiHost(host, () => api.expandValueSet('urn:test:values|1')));
    expect(await run('fixture.a#1.0.0')).toContain('one');
    expect(await run('fixture.b#1.0.0')).toContain('one');
    expect(await run('fixture.a#1.0.0')).toContain('one');
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('shares remote budgets between clients while preserving organization and settings scope', async () => {
    const get = vi.spyOn(getTerminologyHttpTransport(), 'get').mockResolvedValue({ status: 200, statusText: 'OK', headers: {}, data: { resourceType: 'Parameters',
      parameter: [{ name: 'result', valueBoolean: true }] } });
    const host = createTerminologyApiHost();
    const config = { ...DEFAULT_RESOLUTION_CONFIG, serverUrl: 'https://terminology.example.test',
      serverDelegation: { ...DEFAULT_RESOLUTION_CONFIG.serverDelegation!, validateCodes: true,
        cacheResults: true, maxRemoteCodeSystemValidations: 1 } };
    const validate = (code: string, organizationId = 7, requestConfig = config) => {
      const cache = new ValueSetCache();
      cache.sourceContexts.set({ organizationId, serverId: 11, fhirVersion: 'R4' });
      const api = new TerminologyApiClient(requestConfig, cache);
      return withTerminologyApiHost(host, () => api.validateCodeInCodeSystem(code, 'urn:test:codes'));
    };
    expect(await validate('one')).toMatchObject({ valid: true });
    expect(await validate('two')).toMatchObject({ reason: 'remote-budget-exhausted' });
    expect(get).toHaveBeenCalledTimes(1);
    expect(await validate('one', 8)).toMatchObject({ valid: true });
    expect(await validate('two', 7, { ...config, auth: { type: 'bearer', token: 'fixture-token' } })).toMatchObject({ valid: true });
    expect(get).toHaveBeenCalledTimes(3);
    host.clear(8);
    expect(await validate('three')).toMatchObject({ reason: 'remote-budget-exhausted' });
    expect(get).toHaveBeenCalledTimes(3);
    host.clear();
    expect(await validate('two')).toMatchObject({ valid: true });
    expect(get).toHaveBeenCalledTimes(4);
  });

  it('deduplicates concurrent identical operations across clients without losing display/version parameters', async () => {
    const get = vi.spyOn(getTerminologyHttpTransport(), 'get').mockResolvedValue({ status: 200, statusText: 'OK', headers: {}, data: { resourceType: 'Parameters',
      parameter: [{ name: 'result', valueBoolean: false }, { name: 'message', valueString: 'Invalid display' }] } });
    const host = createTerminologyApiHost();
    const config = { ...DEFAULT_RESOLUTION_CONFIG, serverUrl: 'https://terminology.example.test',
      serverDelegation: { ...DEFAULT_RESOLUTION_CONFIG.serverDelegation!, validateCodes: true } };
    const run = () => withTerminologyApiHost(host, () => new TerminologyApiClient(config)
      .validateCodeInCodeSystem('code', 'urn:test:codes', 'Wrong display', undefined, '2026', 'de'));
    const [first, second] = await Promise.all([run(), run()]);
    expect(first).toEqual(second);
    expect(first.valid).toBe(false);
    expect(get).toHaveBeenCalledTimes(1);
    expect(get.mock.calls[0][1]).toMatchObject({ params: { code: 'code', display: 'Wrong display',
      version: '2026', displayLanguage: 'de' } });
  });
});
