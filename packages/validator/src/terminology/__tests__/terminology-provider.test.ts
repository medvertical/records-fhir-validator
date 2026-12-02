import { afterEach, describe, expect, it } from 'vitest';
import {
  getRecordsValidatorClass,
  recordsValidator,
  setTerminologyHttpTransport,
  type TerminologyProvider,
} from '../../index.js';
import { TerminologyApiClient } from '../../validators/terminology-api-client.js';
import { isVerifiedCodeSystemResult } from '../../validators/code-system-validation-evidence.js';
import { ValueSetCache } from '../../validators/valueset-cache.js';

describe('TerminologyProvider embedder interface', () => {
  afterEach(async () => {
    setTerminologyHttpTransport(null);
    await recordsValidator.configureTerminologyResolution({
      strategy: 'local-only',
    });
  });

  it('routes TerminologyApiClient operations to provider with named request objects and zero HTTP calls', async () => {
    setTerminologyHttpTransport({
      get: () => { throw new Error('Unexpected HTTP GET'); },
      post: () => { throw new Error('Unexpected HTTP POST'); },
    });

    const calls: string[] = [];
    const provider: TerminologyProvider = {
      id: 'in-process-test',
      async validateCode(req) {
        calls.push(`validateCode:${req.valueSetUrl}|${req.valueSetVersion ?? ''}:${req.system ?? ''}:${req.code}:${req.fhirVersion ?? ''}`);
        return {
          accepted: req.code === 'valid-code',
          outcome: req.code === 'valid-code' ? 'valid' : 'invalid',
        };
      },
      async validateCodeInCodeSystem(req) {
        calls.push(`validateCodeInCodeSystem:${req.system}:${req.code}:${req.display ?? ''}`);
        if (req.code === 'bad-display') {
          return { valid: false, reason: 'display-mismatch', message: 'Wrong display' };
        }
        return { valid: req.code === 'ok', ...(req.code !== 'ok' ? { reason: 'code-unknown' as const } : {}) };
      },
      async expandValueSet(req) {
        calls.push(`expandValueSet:${req.valueSetUrl}`);
        return ['alpha', 'beta'];
      },
      async subsumes(req) {
        calls.push(`subsumes:${req.system}:${req.codeA}:${req.codeB}`);
        return 'subsumes';
      },
    };

    const cache = new ValueSetCache();
    const client = new TerminologyApiClient({ strategy: 'local-first', provider } as any, cache);

    const vsResult = await cache.sourceContexts.run('R5', () =>
      client.validateCodeAttempt('valid-code', 'http://example.org/cs', 'http://example.org/vs|1.0.0', 'required'),
    );
    expect(vsResult).toEqual({ accepted: true, outcome: 'valid' });

    const csOk = await client.validateCodeInCodeSystem('ok', 'http://example.org/cs', 'OK');
    expect(csOk.valid).toBe(true);
    expect(isVerifiedCodeSystemResult(csOk)).toBe(true);

    const csBadDisplay = await client.validateCodeInCodeSystem('bad-display', 'http://example.org/cs', 'Wrong');
    expect(csBadDisplay.valid).toBe(false);
    expect(csBadDisplay.reason).toBe('display-mismatch');
    expect(isVerifiedCodeSystemResult(csBadDisplay)).toBe(true);

    const expanded = await client.expandValueSet('http://example.org/vs');
    expect(expanded).toEqual(new Set(['alpha', 'beta']));

    const expandedResource = await client.expandValueSetResource('http://example.org/vs|1.0.0');
    expect(expandedResource?.resourceType).toBe('ValueSet');
    expect(expandedResource?.expansion?.contains?.map(c => c.code)).toEqual(['alpha', 'beta']);

    const subsumesOutcome = await client.subsumes('http://example.org/cs', 'parent', 'child');
    expect(subsumesOutcome).toBe('subsumes');

    expect(calls).toEqual([
      'validateCode:http://example.org/vs|1.0.0:http://example.org/cs:valid-code:R5',
      'validateCodeInCodeSystem:http://example.org/cs:ok:OK',
      'validateCodeInCodeSystem:http://example.org/cs:bad-display:Wrong',
      'expandValueSet:http://example.org/vs',
      'expandValueSet:http://example.org/vs',
      'subsumes:http://example.org/cs:parent:child',
    ]);
  });

  it('wires provider through RecordsValidator.configureTerminologyResolution without HTTP', async () => {
    setTerminologyHttpTransport({
      get: () => { throw new Error('Unexpected HTTP GET'); },
      post: () => { throw new Error('Unexpected HTTP POST'); },
    });

    const seenCodes: string[] = [];
    const RecordsValidator = await getRecordsValidatorClass();
    const validator = new RecordsValidator({
      packageCachePath: '/tmp/records-test-empty-fhir-cache',
      bundledProfilesPath: null,
      autoDownload: false,
      preloadPackageInventory: false,
      prewarmProfileSource: false,
      terminologyPackageDirectories: [],
      enableCaching: false,
    });
    await validator.waitForInitialization();
    validator.configureTerminologyResolution({
      strategy: 'server-first',
      provider: {
        async validateCode(req) {
          seenCodes.push(`${req.system ?? ''}|${req.code}`);
          return {
            accepted: req.code === 'custom-accepted',
            outcome: req.code === 'custom-accepted' ? 'valid' : 'invalid',
          };
        },
        async validateCodeInCodeSystem(req) {
          return { valid: req.code === 'custom-accepted' };
        },
      },
    });

    const profile = {
      resourceType: 'StructureDefinition',
      url: 'http://example.org/fhir/StructureDefinition/test-patient-binding',
      name: 'TestPatientBinding',
      status: 'active',
      kind: 'resource',
      type: 'Patient',
      baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Patient',
      derivation: 'constraint',
      snapshot: {
        element: [
          { id: 'Patient', path: 'Patient', min: 0, max: '*' },
          {
            id: 'Patient.maritalStatus',
            path: 'Patient.maritalStatus',
            min: 0,
            max: '1',
            type: [{ code: 'CodeableConcept' }],
            binding: {
              strength: 'required',
              valueSet: 'http://example.org/fhir/ValueSet/custom-marital',
            },
          },
        ],
      },
    };
    validator.getSdLoader().cacheProfile(profile.url, profile as any, 'R4');

    const issues = await validator.validate(
      {
        resourceType: 'Patient',
        id: 'p1',
        maritalStatus: {
          coding: [{ system: 'http://example.org/fhir/CodeSystem/custom', code: 'custom-rejected' }],
        },
      },
      profile.url,
      'R4',
    );

    expect(seenCodes).toContain('http://example.org/fhir/CodeSystem/custom|custom-rejected');
    expect(issues.some(i => i.severity === 'error')).toBe(true);
  }, 30_000);

  it('accepts terminologyProvider in RecordsValidator constructor and preserves it across applySettings', async () => {
    setTerminologyHttpTransport({
      get: () => { throw new Error('Unexpected HTTP GET'); },
      post: () => { throw new Error('Unexpected HTTP POST'); },
    });

    const seenCodes: string[] = [];
    const RecordsValidator = await getRecordsValidatorClass();
    const validator = new RecordsValidator({
      packageCachePath: '/tmp/records-test-empty-fhir-cache',
      bundledProfilesPath: null,
      autoDownload: false,
      preloadPackageInventory: false,
      prewarmProfileSource: false,
      terminologyPackageDirectories: [],
      enableCaching: false,
      terminologyResolution: { strategy: 'server-first' },
      terminologyProvider: {
        id: 'ctor-provider',
        async validateCode(req) {
          seenCodes.push(`${req.system ?? ''}|${req.code}`);
          return { accepted: false, outcome: 'invalid' };
        },
      },
    });
    await validator.waitForInitialization();

    const profile = {
      resourceType: 'StructureDefinition',
      url: 'http://example.org/fhir/StructureDefinition/test-ctor-provider',
      name: 'TestCtorProvider',
      status: 'active',
      kind: 'resource',
      type: 'Patient',
      baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Patient',
      derivation: 'constraint',
      snapshot: {
        element: [
          { id: 'Patient', path: 'Patient', min: 0, max: '*' },
          {
            id: 'Patient.maritalStatus',
            path: 'Patient.maritalStatus',
            min: 0,
            max: '1',
            type: [{ code: 'CodeableConcept' }],
            binding: {
              strength: 'required',
              valueSet: 'http://example.org/fhir/ValueSet/ctor-marital',
            },
          },
        ],
      },
    };
    validator.getSdLoader().cacheProfile(profile.url, profile as any, 'R4');

    const issues = await validator.validate(
      {
        resourceType: 'Patient',
        id: 'p-ctor',
        maritalStatus: {
          coding: [{ system: 'http://example.org/fhir/CodeSystem/ctor', code: 'bad-code' }],
        },
      },
      profile.url,
      'R4',
      { mode: 'online' } as any,
    );
    expect(seenCodes).toContain('http://example.org/fhir/CodeSystem/ctor|bad-code');
    expect(issues.some(i => i.severity === 'error')).toBe(true);
  }, 30_000);
});
