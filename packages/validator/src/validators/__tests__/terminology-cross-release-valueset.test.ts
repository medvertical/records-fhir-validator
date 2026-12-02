import { afterEach, describe, expect, it } from 'vitest';
import { TerminologyApiClient } from '../terminology-api-client.js';
import { setTerminologyHttpTransport } from '../terminology-http-transport.js';
import { clearTerminologyServerCapabilitiesCache } from '../terminology-server-capabilities-probe.js';
import { ValueSetCache } from '../valueset-cache.js';
import type { ValueSet } from '../valueset-types.js';
import { ValueSetValidator } from '../valueset-validator.js';

describe('Cross-release inline ValueSet protection', () => {
  afterEach(() => {
    setTerminologyHttpTransport(null);
    clearTerminologyServerCapabilitiesCache();
  });

  it('strips harmless R5 metadata on a copy before POSTing an inline ValueSet to a probed R4 server', async () => {
    const postedPayloads: any[] = [];
    const probedUrls: string[] = [];
    setTerminologyHttpTransport({
      async get(url) {
        probedUrls.push(url);
        if (url.endsWith('/metadata')) {
          return { status: 200, data: { resourceType: 'CapabilityStatement', fhirVersion: '4.0.1' } } as any;
        }
        throw new Error('No TerminologyCapabilities');
      },
      async post(_url, data) {
        postedPayloads.push(data);
        return {
          status: 200,
          data: {
            resourceType: 'Parameters',
            parameter: [{ name: 'result', valueBoolean: true }],
          },
        } as any;
      },
    });

    const r5ValueSet: ValueSet & Record<string, unknown> = {
      resourceType: 'ValueSet',
      url: 'http://example.org/fhir/ValueSet/r5-meta',
      version: '1.0.0',
      status: 'active',
      versionAlgorithmString: 'semver',
      copyrightLabel: '© Example 2026',
      approvalDate: '2026-01-01',
      lastReviewDate: '2026-06-01',
      compose: {
        include: [{ system: 'http://example.org/cs', concept: [{ code: 'abc' }] }],
      },
    };

    const cache = new ValueSetCache();
    const client = new TerminologyApiClient({
      strategy: 'server-first',
      serverUrl: 'https://r4-tx.example.org/fhir',
    }, cache);

    const result = await cache.sourceContexts.run('R5', () =>
      client.validateCodeAttempt(
        'abc',
        'http://example.org/cs',
        'http://example.org/fhir/ValueSet/r5-meta|1.0.0',
        'required',
        undefined,
        undefined,
        r5ValueSet,
      ),
    );

    expect(result.outcome).toBe('valid');
    expect(probedUrls).toContain('https://r4-tx.example.org/fhir/metadata');
    expect(postedPayloads).toHaveLength(1);
    const postedVs = postedPayloads[0].parameter.find((p: any) => p.name === 'valueSet').resource;
    expect(postedVs.versionAlgorithmString).toBeUndefined();
    expect(postedVs.copyrightLabel).toBeUndefined();
    expect(postedVs.approvalDate).toBeUndefined();
    expect(postedVs.lastReviewDate).toBeUndefined();
    // Original R5 ValueSet must remain unmutated.
    expect(r5ValueSet.versionAlgorithmString).toBe('semver');
    expect(r5ValueSet.copyrightLabel).toBe('© Example 2026');
  });

  it('returns deterministic release-incompatible-valueset without POSTing when R5-only compose features target an R4 server', async () => {
    let postCalls = 0;
    setTerminologyHttpTransport({
      get: () => { throw new Error('Should not probe when fhirVersions is explicit'); },
      async post() {
        postCalls++;
        return { status: 400, data: {} } as any;
      },
    });

    const r5ComposeValueSet = {
      resourceType: 'ValueSet',
      url: 'http://example.org/fhir/ValueSet/r5-compose',
      status: 'active',
      compose: {
        property: ['inactive'],
        include: [{
          system: 'http://example.org/cs',
          filter: [{ property: 'concept', op: 'child-of', value: 'root' }],
        }],
      },
    } as unknown as ValueSet;

    const cache = new ValueSetCache();
    const client = new TerminologyApiClient({
      strategy: 'server-first',
      serverUrl: 'https://r4-explicit.example.org/fhir',
      servers: [{
        id: 'r4-explicit',
        url: 'https://r4-explicit.example.org/fhir',
        enabled: true,
        fhirVersions: ['R4'],
      }],
    }, cache);

    const result = await cache.sourceContexts.run('R5', () =>
      client.validateCodeAttempt(
        'leaf',
        'http://example.org/cs',
        'http://example.org/fhir/ValueSet/r5-compose',
        'required',
        undefined,
        undefined,
        r5ComposeValueSet,
      ),
    );

    expect(postCalls).toBe(0);
    expect(result).toEqual({
      accepted: false,
      outcome: 'unverified',
      reason: 'release-incompatible-valueset',
      serverUrl: 'https://r4-explicit.example.org/fhir',
    });
  });

  it('preserves R5 metadata when targeting an R5 server', async () => {
    const postedPayloads: any[] = [];
    setTerminologyHttpTransport({
      get: () => { throw new Error('Should not probe when R5 is explicit'); },
      async post(_url, data) {
        postedPayloads.push(data);
        return {
          status: 200,
          data: { resourceType: 'Parameters', parameter: [{ name: 'result', valueBoolean: true }] },
        } as any;
      },
    });

    const r5ValueSet: ValueSet & Record<string, unknown> = {
      resourceType: 'ValueSet',
      url: 'http://example.org/fhir/ValueSet/r5-native',
      status: 'active',
      versionAlgorithmString: 'semver',
      compose: { include: [{ system: 'http://example.org/cs', concept: [{ code: 'abc' }] }] },
    };

    const cache = new ValueSetCache();
    const client = new TerminologyApiClient({
      strategy: 'server-first',
      serverUrl: 'https://r5-explicit.example.org/fhir',
      servers: [{
        id: 'r5-explicit',
        url: 'https://r5-explicit.example.org/fhir',
        enabled: true,
        fhirVersions: ['R5'],
      }],
    }, cache);

    const result = await cache.sourceContexts.run('R5', () =>
      client.validateCodeAttempt(
        'abc',
        'http://example.org/cs',
        'http://example.org/fhir/ValueSet/r5-native',
        'required',
        undefined,
        undefined,
        r5ValueSet,
      ),
    );

    expect(result.outcome).toBe('valid');
    const postedVs = postedPayloads[0].parameter.find((p: any) => p.name === 'valueSet').resource;
    expect(postedVs.versionAlgorithmString).toBe('semver');
  });

  it('routes ValueSetValidator R5 inline ValueSet checks to an R4-only configured server and strips R5 metadata', async () => {
    const postedPayloads: any[] = [];
    setTerminologyHttpTransport({
      async get() {
        return {
          status: 404,
          data: { resourceType: 'OperationOutcome', issue: [{ severity: 'error', code: 'not-found' }] },
        } as any;
      },
      async post(_url, data) {
        postedPayloads.push(data);
        return {
          status: 200,
          data: { resourceType: 'Parameters', parameter: [{ name: 'result', valueBoolean: true }] },
        } as any;
      },
    });

    const validator = new ValueSetValidator(undefined, undefined, []);
    validator.setResolutionConfig({
      strategy: 'server-first',
      serverUrl: 'https://r4-only-vs.example.org/fhir',
      servers: [{
        id: 'r4-only',
        url: 'https://r4-only-vs.example.org/fhir',
        enabled: true,
        fhirVersions: ['R4'],
      }],
    });
    const r5ValueSet: ValueSet & Record<string, unknown> = {
      resourceType: 'ValueSet',
      url: 'http://example.org/fhir/ValueSet/e2e-r5-inline',
      version: '1.0.0',
      status: 'active',
      versionAlgorithmString: 'semver',
      compose: {
        include: [{
          system: 'http://example.org/fhir/CodeSystem/remote-only',
          filter: [{ property: 'concept', op: 'is-a', value: 'root' }],
        }],
      },
    };
    validator.registerExternalTerminologyResource(r5ValueSet, 'R5');

    const outcome = await validator.resolveCodeBindingForBinding(
      'leaf',
      'http://example.org/fhir/CodeSystem/remote-only',
      'http://example.org/fhir/ValueSet/e2e-r5-inline|1.0.0',
      'required',
      'R5',
    );

    expect(outcome).toBe('valid');
    expect(postedPayloads).toHaveLength(1);
    const postedVs = postedPayloads[0].parameter.find((p: any) => p.name === 'valueSet').resource;
    expect(postedVs.versionAlgorithmString).toBeUndefined();
  });
});
