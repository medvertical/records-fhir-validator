import { afterEach, describe, expect, it, vi } from 'vitest';
import { captureProfileReferenceAuthority, captureProfileTransferAuthority, captureTerminologyResultAuthority, createTerminologyApiHost, restoreProfileReferenceAuthority, restoreProfileTransferAuthority, restoreTerminologyResultAuthority, withTerminologyApiHost } from './preparation.js';
import { elementTypeProfileSource, elementTypeTargetProfileSource, lookupProfilePackageProvenance, recordElementTypeProfileSource, recordElementTypeTargetProfileSource, recordProfilePackageProvenance, withPinnedCanonicalSource } from '../package/canonical-pin-context.js';
import { isVerifiedCodeSystemResult } from '../validators/code-system-validation-evidence.js';
import { TerminologyApiClient } from '../validators/terminology-api-client.js';
import { getTerminologyHttpTransport } from '../validators/terminology-http-transport.js';
import { ValueSetCache } from '../validators/valueset-cache.js';
import { DEFAULT_RESOLUTION_CONFIG } from '../validators/valueset-types.js';

describe("profile-transfer", () => {
  const profile = () => ({ resourceType: 'StructureDefinition', url: 'urn:profile:Patient', version: '1',
    snapshot: { element: [{ id: 'Patient.subject', path: 'Patient.subject', type: [{ code: 'Reference',
      profile: ['urn:profile:Reference'], targetProfile: ['urn:profile:Target'] }] }] } });

  describe('trusted profile authority transfer', () => {
    it('retains a parent identity origin and rejects mismatched or malformed reference sidecars', () => {
      const parent = { url: 'urn:profile:parent', version: '1' };
      recordProfilePackageProvenance(parent, 'fixture.parent#2.0.0');
      const authority = captureProfileReferenceAuthority(parent)!;
      const copied = structuredClone(parent);
      expect(lookupProfilePackageProvenance(copied)).toBeNull();
      restoreProfileReferenceAuthority(copied, authority);
      expect(lookupProfilePackageProvenance(copied)).toEqual({ name: 'fixture.parent', version: '2.0.0' });
      expect(() => restoreProfileReferenceAuthority({ ...parent, version: '2' }, authority)).toThrow('identity');
      expect(() => restoreProfileReferenceAuthority({}, '{}')).toThrow('origin');
      expect(() => restoreProfileReferenceAuthority(null, authority)).toThrow('authority');
      expect(captureProfileReferenceAuthority(undefined)).toBeUndefined();
    });
    it('retains issued root and inherited element origins across a structured clone without changing FHIR JSON', () => {
      const original = profile();
      recordProfilePackageProvenance(original, 'fixture.owner#1.0.0', '/fixture/owner');
      const inherited = { url: 'urn:profile:Base', version: '2' };
      recordProfilePackageProvenance(inherited, 'fixture.base#2.0.0', '/fixture/base');
      const type = original.snapshot.element[0].type[0];
      recordElementTypeProfileSource(type, inherited);
      recordElementTypeTargetProfileSource(type, original);
      const copied = structuredClone(original);
      expect(lookupProfilePackageProvenance(copied)).toBeNull();
      const authority = captureProfileTransferAuthority(original)!;
      restoreProfileTransferAuthority(copied, authority);
      expect(lookupProfilePackageProvenance(copied)).toEqual({ name: 'fixture.owner', version: '1.0.0' });
      const copiedType = copied.snapshot.element[0].type[0];
      expect(lookupProfilePackageProvenance(elementTypeProfileSource(copiedType)!))
        .toEqual({ name: 'fixture.base', version: '2.0.0' });
      expect(lookupProfilePackageProvenance(elementTypeTargetProfileSource(copiedType)!))
        .toEqual({ name: 'fixture.owner', version: '1.0.0' });
      expect(captureProfileTransferAuthority(copied)).toBe(authority);
      expect(JSON.stringify(copied)).toBe(JSON.stringify(original));
    });

    it('never infers package ownership from submitted JSON or a matching profile identity', () => {
      const owned = profile();
      recordProfilePackageProvenance(owned, 'fixture.owner#1.0.0');
      const unowned = structuredClone(owned);
      const authority = captureProfileTransferAuthority(unowned)!;
      restoreProfileTransferAuthority(unowned, authority);
      expect(lookupProfilePackageProvenance(unowned)).toBeNull();
      expect(elementTypeProfileSource(unowned.snapshot.element[0].type[0])).toBeUndefined();
      expect(captureProfileTransferAuthority({ resourceType: 'Patient' })).toBeUndefined();
    });

    it('rejects mismatched identities, malformed sidecars and misplaced reference origins', () => {
      const authority = captureProfileTransferAuthority(profile())!;
      expect(() => restoreProfileTransferAuthority({ ...profile(), version: '2' }, authority)).toThrow('identity');
      expect(() => restoreProfileTransferAuthority(profile(), '{}')).toThrow('authority');
      expect(() => restoreProfileTransferAuthority({ ...profile(), snapshot: { element: [] } }, authority)).toThrow('authority');
      expect(() => restoreProfileTransferAuthority({ resourceType: 'Patient' }, authority)).toThrow('authority');
    });
  });
});

describe("terminology", () => {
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
});
